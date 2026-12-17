/**
 * tools/attacker-imitation.js —— 牌级学习真人「当闲家」的出牌选择，并在真人级代理庄家上检验。
 *
 * 做法同 human-imitation.js（庄家侧），换到闲家座位：真人当闲家的每个决策拆成
 *   局面（闲家当时能知道的信息：自己的手牌、已打出的牌、各家示过的缺门、分数；不看底牌）
 *   + 全部合法出法（每个候选一组特征，含线上闲家的贪心打分和线上闲家的最终选择）
 *   + 真人选的那一手。
 * 模型不是替掉线上闲家，而是叠在它上面做「真人会怎么改」的修正：线上闲家先出它的选择，
 * 模型给全部合法出法打分，分最高的不是线上选择且领先超过 margin 时才改。
 * 特征提取和前向在产品模块 miniprogram/ai/attacker-imitation-model.js（S18），训练和线上用同一份。
 *
 * 用法：
 *   node tools/attacker-imitation.js train           [--folds 5] [--hidden 16] [--epochs 300] [--out tools/human-attacker-model.json]
 *   node tools/attacker-imitation.js export-weights  [--model tools/human-attacker-model.json]
 *       （把模型写成 miniprogram/ai/attacker-imitation-weights.js）
 *   node tools/attacker-imitation.js bench           [--workers 6] [--margin 0] [--model …]
 *       （对真人级代理庄家，同牌对照：线上闲家 vs 外挂修正的闲家；常规验证用 tools/human-like-bench.js 的 imit=M / imit=-M 变体）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'replay-data');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay } = require('../miniprogram/engine/validate');
const { createRng } = require('../miniprogram/utils/random');
const { loadShared, imitationDealer } = require('./human-imitation');

/* =============================== 特征和前向：实现在产品模块 ai/attacker-imitation-model.js，训练和线上用同一份 =============================== */

const AM = require('../miniprogram/ai/attacker-imitation-model');
const CAND = AM.CAND, CTX = AM.CTX, CAND_DIM = AM.CAND_DIM, CTX_DIM = AM.CTX_DIM, D = AM.D;
const featurize = AM.featurize, inputOf = AM.inputOf, netForward = AM.netForward, cardKey = AM.cardKey, dealerOf = AM.dealerOf;
const cardsOf = (st, seat, ids) => ids.map((id) => st.players[seat].hand.find((c) => c.id === id));

/* =============================== 小网络 =============================== */

function makeNet(hidden, rand) {
  const W1 = new Float64Array(hidden * D), b1 = new Float64Array(hidden), W2 = new Float64Array(hidden);
  for (let i = 0; i < W1.length; i++) W1[i] = (rand() - 0.5) * Math.sqrt(6 / D);
  for (let i = 0; i < hidden; i++) W2[i] = (rand() - 0.5) * Math.sqrt(6 / hidden);
  return { hidden, W1, b1, W2, b2: new Float64Array(1) };
}
const zeroNet = (hidden) => ({ hidden, W1: new Float64Array(hidden * D), b1: new Float64Array(hidden), W2: new Float64Array(hidden), b2: new Float64Array(1) });
const copyNet = (a) => ({ hidden: a.hidden, W1: a.W1.slice(), b1: a.b1.slice(), W2: a.W2.slice(), b2: a.b2.slice() });
const toNet = (m) => ({ hidden: m.hidden, W1: Float64Array.from(m.W1), b1: Float64Array.from(m.b1), W2: Float64Array.from(m.W2), b2: Float64Array.of(m.b2) });
const saveNet = (n) => ({ hidden: n.hidden, W1: Array.from(n.W1), b1: Array.from(n.b1), W2: Array.from(n.W2), b2: n.b2[0] });

function netBackward(net, Z, n, h, g, G) {
  const H = net.hidden;
  for (let i = 0; i < n; i++) {
    const gi = g[i], off = i * D;
    for (let j = 0; j < H; j++) {
      const hv = h[i * H + j];
      G.W2[j] += gi * hv;
      const da = gi * net.W2[j] * (1 - hv * hv), wo = j * D;
      G.b1[j] += da;
      for (let d = 0; d < D; d++) G.W1[wo + d] += da * Z[off + d];
    }
    G.b2[0] += gi;
  }
}
function softmax(u) {
  let m = -Infinity;
  for (let i = 0; i < u.length; i++) if (u[i] > m) m = u[i];
  const e = u.map((x) => Math.exp(x - m)), s = e.reduce((a, b) => a + b, 0) || 1;
  return e.map((x) => x / s);
}
function adam(p, g, m, v, step, lr, n, l2) {
  for (let i = 0; i < p.length; i++) {
    const gi = g[i] / n + l2 * p[i];
    m[i] = 0.9 * m[i] + 0.1 * gi;
    v[i] = 0.999 * v[i] + 0.001 * gi * gi;
    p[i] -= lr * (m[i] / (1 - Math.pow(0.9, step))) / (Math.sqrt(v[i] / (1 - Math.pow(0.999, step))) + 1e-8);
  }
}
function evaluate(net, set) {
  let loss = 0, acc = 0, pct = 0, ai = 0, greedy = 0, rnd = 0;
  for (const ex of set) {
    const { u } = netForward(net, ex.Z, ex.n);
    const p = softmax(Array.from(u));
    loss += -Math.log(Math.max(1e-9, p[ex.y]));
    let bestI = 0;
    for (let i = 0; i < ex.n; i++) if (u[i] > u[bestI]) bestI = i;
    acc += bestI === ex.y ? 1 : 0;
    pct += 1 - u.filter((x) => x > u[ex.y]).length / Math.max(1, ex.n - 1);
    ai += ex.aiAgree ? 1 : 0;
    greedy += ex.greedyAgree ? 1 : 0;
    rnd += 1 / ex.n;
  }
  const n = set.length || 1;
  return { loss: loss / n, acc: acc / n, pct: pct / n, ai: ai / n, greedy: greedy / n, rand: rnd / n, n: set.length };
}
function train(trainSet, opts, validSet) {
  const H = opts.hidden, rand = createRng(opts.seed || 7);
  const net = makeNet(H, () => rand.next()), m = zeroNet(H), v = zeroNet(H), G = zeroNet(H);
  let step = 0, best = copyNet(net), bestLoss = Infinity, bestEpoch = 0;
  const order = trainSet.map((_, i) => i), B = 8;
  for (let epoch = 1; epoch <= opts.epochs; epoch++) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rand.next() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const lr = opts.lr / (1 + epoch / 60);
    for (let b = 0; b < order.length; b += B) {
      G.W1.fill(0); G.b1.fill(0); G.W2.fill(0); G.b2[0] = 0;
      const end = Math.min(order.length, b + B);
      for (let q = b; q < end; q++) {
        const ex = trainSet[order[q]];
        const { h, u } = netForward(net, ex.Z, ex.n);
        const p = softmax(Array.from(u)), g = new Float64Array(ex.n);
        for (let i = 0; i < ex.n; i++) g[i] = p[i] - (i === ex.y ? 1 : 0);
        netBackward(net, ex.Z, ex.n, h, g, G);
      }
      step++;
      const n = end - b;
      adam(net.W1, G.W1, m.W1, v.W1, step, lr, n, opts.l2);
      adam(net.b1, G.b1, m.b1, v.b1, step, lr, n, opts.l2);
      adam(net.W2, G.W2, m.W2, v.W2, step, lr, n, opts.l2);
      adam(net.b2, G.b2, m.b2, v.b2, step, lr, n, 0);
    }
    if (validSet && validSet.length && epoch % 2 === 0) {
      const e = evaluate(net, validSet);
      if (e.loss < bestLoss) { bestLoss = e.loss; best = copyNet(net); bestEpoch = epoch; }
    }
  }
  return validSet && validSet.length ? { net: best, bestEpoch } : { net, bestEpoch: opts.epochs };
}

/* =============================== 数据：真人当闲家的决策 =============================== */

function attackerGames() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().filter((f) => {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      if (!rec.settlement) return false;
      const human = deserializeState(rec.initial).players.findIndex((p) => p.isHuman);
      return human >= 0 && human !== rec.settlement.dealerIdx;
    } catch (e) { return false; }
  });
}

/** 照录像原样重放，在真人（闲家）每次出牌前记一个样本。
 *  out.dropped：真人出的那一手不在公开决策视图的候选里（按公开信息不保证成立的甩牌等）——学不了，跳过 */
function collectDecisions() {
  const out = [];
  out.dropped = 0;
  const ai = new (loadShared({}))('normal');
  for (const f of attackerGames()) {
    const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    for (const a of rec.actions) {
      if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
      if (st.phase === 'PLAYING' && a.type === 'PLAY' && a.playerIdx === human) {
        const cards = cardsOf(st, human, a.cards || []);
        if (!cards.every(Boolean)) break;
        const v = validatePlay(st, human, cards);
        if (v.ok) {
          const aiCards = ai.decidePlay(st, human, null);
          const fts = featurize(st, human, aiCards);
          const y = fts.legal.findIndex((cs) => cardKey(cs) === cardKey(cards));
          if (y >= 0) {
            const n = fts.legal.length, Z = new Float64Array(n * D);
            for (let i = 0; i < n; i++) inputOf(fts, i, Z, i * D);
            out.push({ game: f, isLead: fts.isLead, n, Z, y, aiAgree: y === fts.aiBest, greedyAgree: y === fts.greedyBest });
          } else out.dropped++;
        }
        if (!(v.ok || v.errorCode === 'E102')) break;
      }
      if (a.cards) {
        const cards = cardsOf(st, a.playerIdx, a.cards);
        if (!cards.every(Boolean)) break;
        st = transition(st, { ...a, cards });
      } else st = transition(st, a);
    }
  }
  return out;
}

/* =============================== 叠加在闲家策略上的修正 =============================== */

/**
 * 线上闲家先出它的选择；模型分最高的不是它、且领先超过 margin 时改成模型的选择。
 * opts.control：对照——在完全相同的干预点随机换成另一手合法牌（按手牌哈希取，结果确定），不看模型选的是什么。
 */
function imitationAttacker(model, opts = {}) {
  const ai = new (loadShared(opts.flags || {}))('normal');
  const net = toNet(model), margin = opts.margin || 0;
  const prod = Object.getPrototypeOf(ai).decidePlay;
  ai.decidePlay = function (state, seat, rng) {
    const pick = prod.call(this, state, seat, rng);
    const trick = state.currentTrick;
    if (seat === dealerOf(state) || (trick && trick.plays.length)) return pick; // 和产品一致：只在领出时
    try {
      const fts = featurize(state, seat, pick);
      if (!fts || fts.legal.length <= 2 || fts.aiBest < 0) return pick;
      const n = fts.legal.length, Z = new Float64Array(n * D);
      for (let i = 0; i < n; i++) inputOf(fts, i, Z, i * D);
      const { u } = netForward(net, Z, n);
      let best = 0;
      for (let i = 1; i < n; i++) if (u[i] > u[best]) best = i;
      if (best === fts.aiBest || u[best] - u[fts.aiBest] <= margin) return pick;
      let cards = fts.legal[best];
      if (opts.control) {
        const others = fts.legal.filter((cs, i) => i !== fts.aiBest);
        let h = 2166136261;
        for (const c of state.players[seat].hand) {
          for (let i = 0; i < c.id.length; i++) { h ^= c.id.charCodeAt(i); h = Math.imul(h, 16777619); }
        }
        cards = others[(h >>> 0) % others.length];
      }
      // 和产品一致：庄家还有满分风险时不插手
      if (this._hasSweepRisk(state, this._buildCtx(state, seat))) return pick;
      if (!validatePlay(fts.view, seat, cards).ok) return pick;
      if (opts.stats) opts.stats.changed = (opts.stats.changed || 0) + 1;
      return cards;
    } catch (e) {
      return pick;
    }
  };
  return ai;
}

/* =============================== 子命令 =============================== */

function runFold(data, testGames, opts) {
  const test = new Set(testGames), trainGames = [...new Set(data.map((e) => e.game))].filter((g) => !test.has(g));
  const valid = new Set(trainGames.filter((_, i) => i % 6 === 0));
  const r = train(data.filter((e) => !test.has(e.game) && !valid.has(e.game)), opts, data.filter((e) => valid.has(e.game)));
  const testSet = data.filter((e) => test.has(e.game));
  const pick = (e) => ({ acc: e.acc, loss: e.loss, pct: e.pct, ai: e.ai, greedy: e.greedy, rand: e.rand, n: e.n });
  return { all: pick(evaluate(r.net, testSet)), lead: pick(evaluate(r.net, testSet.filter((e) => e.isLead))),
    follow: pick(evaluate(r.net, testSet.filter((e) => !e.isLead))), bestEpoch: r.bestEpoch };
}

function cmdTrain(args) {
  const get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const opts = { hidden: Number(get('--hidden', 16)), epochs: Number(get('--epochs', 300)), lr: Number(get('--lr', 0.004)), l2: Number(get('--l2', 0.002)), seed: 7 };
  const folds = Number(get('--folds', 5)), t0 = Date.now();
  const data = collectDecisions(), games = [...new Set(data.map((e) => e.game))];
  const pc = (x) => (x * 100).toFixed(1);
  const whole = evaluate(makeNet(opts.hidden, createRng(1).next.bind(createRng(1))), data);
  console.log(`真人当闲家的出牌决策 ${data.length} 个（领出 ${data.filter((e) => e.isLead).length}、跟牌 ${data.filter((e) => !e.isLead).length}；另有 ${data.dropped} 个真人出的牌在公开决策视图里不是候选，跳过），${games.length} 局；线上闲家与真人同一手 ${pc(whole.ai)}%（领出 ${pc(evaluate(makeNet(opts.hidden, createRng(1).next.bind(createRng(1))), data.filter((e) => e.isLead)).ai)}%、跟牌 ${pc(evaluate(makeNet(opts.hidden, createRng(1).next.bind(createRng(1))), data.filter((e) => !e.isLead)).ai)}%）；特征 候选 ${CAND_DIM} + 局面 ${CTX_DIM}；收集耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
  const rand = createRng(3), shuffled = games.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rand.next() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const parts = Array.from({ length: folds }, (_, i) => shuffled.filter((_, j) => j % folds === i));
  Promise.all(parts.map((test) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'afold', testGames: test, opts } });
    w.on('message', resolve);
    w.on('error', reject);
  }))).then((rs) => {
    const avg = (f) => rs.reduce((n, r) => n + f(r), 0) / rs.length;
    console.log(`\n${folds} 折交叉验证（按局划分；留出局里真人选的那一手能不能被排在第一位）：`);
    console.log(`  全部：模型 ${pc(avg((r) => r.all.acc))}%  线上闲家 ${pc(avg((r) => r.all.ai))}%  贪心 ${pc(avg((r) => r.all.greedy))}%  随机 ${pc(avg((r) => r.all.rand))}%  | 分位 ${avg((r) => r.all.pct).toFixed(3)} | 损失 ${avg((r) => r.all.loss).toFixed(3)}`);
    console.log(`  领出：模型 ${pc(avg((r) => r.lead.acc))}%  线上 ${pc(avg((r) => r.lead.ai))}%  贪心 ${pc(avg((r) => r.lead.greedy))}%  随机 ${pc(avg((r) => r.lead.rand))}%  | 分位 ${avg((r) => r.lead.pct).toFixed(3)}`);
    console.log(`  跟牌：模型 ${pc(avg((r) => r.follow.acc))}%  线上 ${pc(avg((r) => r.follow.ai))}%  贪心 ${pc(avg((r) => r.follow.greedy))}%  随机 ${pc(avg((r) => r.follow.rand))}%  | 分位 ${avg((r) => r.follow.pct).toFixed(3)}`);
    console.log(`  早停轮次 ${rs.map((r) => r.bestEpoch).join('/')}；耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
    const valid = new Set(games.filter((_, i) => i % 6 === 0));
    const epochs = Math.max(40, Math.round(avg((r) => r.bestEpoch) * 1.25));
    const final = train(data.filter((e) => !valid.has(e.game)), { ...opts, epochs }, data.filter((e) => valid.has(e.game)));
    const model = { ...saveNet(final.net), CAND, CTX };
    const out = path.resolve(get('--out', path.join(ROOT, 'tools/human-attacker-model.json')));
    fs.writeFileSync(out, JSON.stringify(model));
    console.log(`模型已存 ${path.relative(ROOT, out)}（全量训练 ${epochs} 轮）`);
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

function cmdBench(args) {
  const get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const model = JSON.parse(fs.readFileSync(path.resolve(get('--model', path.join(ROOT, 'tools/human-attacker-model.json'))), 'utf8'));
  const dealerModel = JSON.parse(fs.readFileSync(path.resolve(get('--dealer-model', path.join(ROOT, 'tools/human-dealer-model.json'))), 'utf8'));
  const margins = String(get('--margin', '0')).split(',').map(Number);
  const workers = Number(get('--workers', 6));
  const deals = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort()
    .map((f) => { try { return { f, rec: JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')) }; } catch (e) { return null; } })
    .filter((d) => d && d.rec.settlement && deserializeState(d.rec.initial).players.findIndex((p) => p.isHuman) === d.rec.settlement.dealerIdx)
    .map((d, i) => ({ f: d.f, seed: 1000 + i }));
  const chunks = Array.from({ length: workers }, () => []);
  deals.forEach((d, i) => chunks[i % workers].push(d));
  const t0 = Date.now();
  const work = (part) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'abench', deals: part, model, dealerModel, margins } });
    w.on('message', resolve);
    w.on('error', reject);
  });
  Promise.all(chunks.map(work)).then((parts) => {
    const rows = parts.flat(), mean = (xs) => xs.reduce((n, x) => n + x, 0) / (xs.length || 1);
    const ref = rows.map((r) => r.res.reference);
    console.log(`${rows.length} 局（对真人级代理庄家，埋底照录像），耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
    console.log(`参照（线上闲家）：庄家场均 ${mean(ref.map((r) => r.dealerPts)).toFixed(1)} | 成庄 ${ref.filter((r) => r.dealerPts >= r.contract).length} | 闲家胜 ${ref.filter((r) => r.win).length}`);
    margins.forEach((mg, i) => {
      const rs = rows.map((r) => r.res[`m${i}`]), d = rs.map((r, j) => r.dealerPts - ref[j].dealerPts), m = mean(d);
      const se = Math.sqrt(d.reduce((n, x, j) => n + (x - m) ** 2, 0) / Math.max(1, d.length - 1) / Math.max(1, d.length)) * 1.96;
      console.log(`[margin ${mg}] 庄家场均 ${mean(rs.map((r) => r.dealerPts)).toFixed(1)} | 成庄 ${rs.filter((r) => r.dealerPts >= r.contract).length} | 闲家胜 ${rs.filter((r) => r.win).length} | 庄分差 ${m >= 0 ? '+' : ''}${m.toFixed(2)} ± ${se.toFixed(2)} | 新赢 ${rows.filter((r, j) => rs[j].win && !ref[j].win).length} / 新输 ${rows.filter((r, j) => !rs[j].win && ref[j].win).length} | 改变 ${d.filter((x) => x !== 0).length} 局`);
    });
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

/** 把模型写成产品权重文件。数字用 JS 的往返表示写出（不取整），和 JSON 里逐位相同。 */
function cmdExportWeights(args) {
  const get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const modelFile = path.resolve(get('--model', path.join(ROOT, 'tools/human-attacker-model.json')));
  const m = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
  if (m.CAND.join() !== CAND.join() || m.CTX.join() !== CTX.join()) throw new Error('模型的特征名单和产品模块不一致，需要先重新训练');
  const text = [
    '/**',
    ' * ai/attacker-imitation-weights.js —— 真人闲家牌路模型的权重（自动生成，请勿手改）。',
    ' * 重新生成：node tools/attacker-imitation.js train，再 export-weights',
    ` * 训练数据：replay-data 里真人当闲家的 45 个完整局（${CAND_DIM} 项候选特征 + ${CTX_DIM} 项局面特征，隐层 ${m.hidden}）。`,
    ' * 被 ai/attacker-imitation-model.js（S18）使用。',
    ' */',
    "'use strict';",
    '',
    'module.exports = {',
    `  hidden: ${m.hidden},`,
    `  W1: ${JSON.stringify(m.W1)},`,
    `  b1: ${JSON.stringify(m.b1)},`,
    `  W2: ${JSON.stringify(m.W2)},`,
    `  b2: ${JSON.stringify(m.b2)},`,
    '};',
    ''
  ].join('\n');
  const out = path.join(ROOT, 'miniprogram/ai/attacker-imitation-weights.js');
  fs.writeFileSync(out, text);
  console.log(`已写 ${path.relative(ROOT, out)}（${Buffer.byteLength(text)} 字节；来自 ${path.relative(ROOT, modelFile)}）`);
}

if (!isMainThread && workerData && workerData.task === 'afold') {
  parentPort.postMessage(runFold(collectDecisions(), workerData.testGames, workerData.opts));
} else if (!isMainThread && workerData && workerData.task === 'abench') {
  const cal = require('./human-style-calibrate');
  const out = [];
  for (const d of workerData.deals) {
    const rec = JSON.parse(fs.readFileSync(path.join(DIR, d.f), 'utf8'));
    const s = cal.toStates(rec);
    if (!s) continue;
    const seed = 1000 + out.length, res = {};
    res.reference = cal.playGame(s.start, seed, imitationDealer(workerData.dealerModel), new (loadShared({}))('normal'));
    workerData.margins.forEach((mg, i) => {
      // 外挂测的是「阈值 mg」本身，所以把产品里的 S18 关掉，不叠在默认阈值上
      res[`m${i}`] = cal.playGame(s.start, seed, imitationDealer(workerData.dealerModel), imitationAttacker(workerData.model, { margin: mg, flags: { AI_S18: '0' } }));
    });
    out.push({ f: d.f, res });
  }
  parentPort.postMessage(out);
}

module.exports = { CAND, CTX, CAND_DIM, CTX_DIM, featurize, netForward, softmax, attackerGames, collectDecisions, evaluate, train, imitationAttacker };

if (require.main === module && isMainThread) {
  const args = process.argv.slice(2);
  if (args[0] === 'train') cmdTrain(args);
  else if (args[0] === 'export-weights') cmdExportWeights(args);
  else if (args[0] === 'bench') cmdBench(args);
  else console.log('用法：train | export-weights | bench（见文件头）');
}
