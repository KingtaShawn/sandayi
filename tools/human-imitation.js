/**
 * tools/human-imitation.js —— 牌级学习真人庄家的出牌选择（模仿学习）。
 *
 * 类型层面的规律（主对开局、早兑现副对…）拼不出真人的强度（见 human-style-calibrate.js）。
 * 真人的优势在「这个局面下具体出哪一张」。这里把真人当庄的每个决策拆成：
 *   局面（只含真人当时能知道的信息：自己的手牌、已打出的牌、各家示过的缺门、分数）
 *   + 当时的全部合法出法（每个候选一组特征，含 AI 庄家给这个候选的打分）
 *   + 真人选的那一手，
 * 训练一个「给每个候选打分、按 softmax 选」的小网络去模仿他。学到的权重可以读（weights 子命令），
 * 模型也可以直接当庄家去打，用来校准「像不像真人」（calibrate 子命令）——校准结果：模型自己当庄家
 * 对当前 AI 闲家场均 99~103 分、成庄 83~88 / 142，与真人（98.6 / 81）同级，远强于 AI 庄家（86.2 / 64）。
 * 所以它也当「真人级代理庄家」用（tools/human-like-bench.js），闲家的改动在无录像偏差的对手上做 A/B。
 * 特征提取在 tools/human-dealer-features.js。
 *
 * 注意：陪练庄家和被测闲家如果用了同一个数据训出来的两个模型（例如把这里的轻量模型放进闲家推演当对手，
 * 2026-12-17 试过的 S17），两者「脾气相通」会凭空造出效果；这类改动必须让两个模型用不重叠的牌局各训一个再验。
 *
 * 用法：
 *   node tools/human-imitation.js train     [--folds 5] [--hidden 24] [--epochs 200] [--noai] [--only A|B] [--split k/n] [--out tools/human-dealer-model.json]
 *     （--noai：不用「AI 打分 / AI 选择」两项特征，训练轻量模型；--only A|B 只学一位玩家；--split k/n 只学固定洗牌后的第 k 份牌局）
 *   node tools/human-imitation.js calibrate [--workers 6] [--model tools/human-dealer-model.json] [--dump <json>]
 *   node tools/human-imitation.js weights   [--model …]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'replay-data');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');
const { buildDeck } = require('../miniprogram/engine/deck');
const { createRng } = require('../miniprogram/utils/random');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');
const HM = require('./human-dealer-features');

const ENV_PATCH = /function envFlag\(name\) \{[\s\S]*?\n\}/;

/** 线上策略（SharedAttackStrategy 的基类也带上开关入口），不传 flags 即线上默认 */
function loadShared(flags) {
  const greedy = path.join(ROOT, 'miniprogram/ai/strategy-greedy.js');
  const shared = path.join(ROOT, 'miniprogram/ai/strategy-shared.js');
  const header = `'use strict';\nconst __flags = ${JSON.stringify(flags || {})};\n`;
  const patched = (file) => header + fs.readFileSync(file, 'utf8').replace(ENV_PATCH, 'function envFlag(name) { return __flags[name]; }');
  const gMod = new Module(greedy, module);
  gMod.filename = greedy; gMod.paths = Module._nodeModulePaths(path.dirname(greedy)); gMod.require = Module.createRequire(greedy);
  gMod._compile(patched(greedy), greedy);
  const sMod = new Module(shared, module);
  sMod.filename = shared; sMod.paths = Module._nodeModulePaths(path.dirname(shared));
  const real = Module.createRequire(shared);
  sMod.require = (name) => (name === './strategy-greedy' ? gMod.exports : real(name));
  sMod._compile(patched(shared), shared);
  return sMod.exports.SharedAttackStrategy;
}

/* =============================== 特征：实现在 tools/human-dealer-features.js（训练和校准共用；不进 bundle） =============================== */

const CAND = HM.CAND, CTX = HM.CTX, CAND_DIM = HM.CAND_DIM, CTX_DIM = HM.CTX_DIM, D = HM.D;
const BASE = new GreedyStrategy('normal');
const isTrumpCard = (c, ti) => domainOf(c, ti) === 'TRUMP';
const clip = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const cardKey = (cs) => cs.map((c) => c.id).sort().join(',');
const cardsOf = (st, seat, ids) => ids.map((id) => st.players[seat].hand.find((c) => c.id === id));
const decisionInfo = (state, seat) => HM.decisionInfo(BASE, state, seat);
const candidateFeatures = (state, seat, cs, info, aiScore, aiPick) => HM.candidateFeatures(BASE, state, seat, cs, info, aiScore, aiPick);
const contextFeatures = (state, seat, info) => HM.contextFeatures(state, seat, info);

/**
 * 某个局面下全部合法出法：候选特征、局面特征、AI 会选的下标。
 * opts.light：轻量模式——不算 AI 打分 / AI 选择（两项特征置 0），给推演里的庄家座位用（那里算不起 AI 打分）；
 * opts.legal：调用方已经枚举好的合法出法。
 */
function featurize(state, seat, opts = {}) {
  const info = decisionInfo(state, seat);
  const legal = opts.legal || legalMoves(state, seat);
  if (!legal.length) return null;
  const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
  let scores;
  if (opts.light) scores = legal.map(() => 0);
  else {
    const ctxAI = BASE._buildCtx(state, seat);
    scores = legal.map((cs) => (isLead ? BASE._scoreLeadSdy(state, seat, cs, ctxAI) : BASE._scoreFollow(state, seat, cs, ctxAI)));
  }
  const aiBest = opts.light ? -1 : scores.indexOf(Math.max(...scores));
  return { legal, aiBest, info, isLead, ctx: contextFeatures(state, seat, info),
    cand: legal.map((cs, j) => candidateFeatures(state, seat, cs, info, scores[j], j === aiBest)) };
}

/** 第 i 个候选的网络输入（候选特征 + 局面特征）写进 Z 的 off 位置 */
function inputOf(fts, i, Z, off) {
  Z.set(fts.cand[i], off);
  Z.set(fts.ctx, off + CAND_DIM);
}

/* =============================== 小网络（每个候选一个 logit，组内 softmax） =============================== */

function makeNet(hidden, rand) {
  const W1 = new Float64Array(hidden * D), b1 = new Float64Array(hidden), W2 = new Float64Array(hidden);
  for (let i = 0; i < W1.length; i++) W1[i] = (rand() - 0.5) * Math.sqrt(6 / D);
  for (let i = 0; i < hidden; i++) W2[i] = (rand() - 0.5) * Math.sqrt(6 / hidden);
  return { hidden, W1, b1, W2, b2: new Float64Array(1) };
}
const zeroNet = (hidden) => ({ hidden, W1: new Float64Array(hidden * D), b1: new Float64Array(hidden), W2: new Float64Array(hidden), b2: new Float64Array(1) });
const copyNet = (a) => ({ hidden: a.hidden, W1: a.W1.slice(), b1: a.b1.slice(), W2: a.W2.slice(), b2: a.b2.slice() });

/** Z：n 个候选的输入（每个 D 维，按候选连续存放）→ 隐层与 logit */
function netForward(net, Z, n) {
  const H = net.hidden, h = new Float64Array(n * H), u = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const off = i * D;
    for (let j = 0; j < H; j++) {
      let a = net.b1[j];
      const wo = j * D;
      for (let d = 0; d < D; d++) a += net.W1[wo + d] * Z[off + d];
      a = Math.tanh(a);
      h[i * H + j] = a;
      u[i] += net.W2[j] * a;
    }
    u[i] += net.b2[0];
  }
  return { h, u };
}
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

/** 在一组决策上评估：损失、首位命中、真人所选的分位、AI 的命中率、随机基线 */
function evaluate(net, set) {
  let loss = 0, acc = 0, pct = 0, ai = 0, rnd = 0;
  for (const ex of set) {
    const { u } = netForward(net, ex.Z, ex.n);
    const p = softmax(Array.from(u));
    loss += -Math.log(Math.max(1e-9, p[ex.y]));
    let bestI = 0;
    for (let i = 0; i < ex.n; i++) if (u[i] > u[bestI]) bestI = i;
    acc += bestI === ex.y ? 1 : 0;
    pct += 1 - u.filter((x) => x > u[ex.y]).length / Math.max(1, ex.n - 1);
    ai += ex.aiAgree ? 1 : 0;
    rnd += 1 / ex.n;
  }
  const n = set.length || 1;
  return { loss: loss / n, acc: acc / n, pct: pct / n, ai: ai / n, rand: rnd / n, n: set.length };
}

function train(trainSet, opts, validSet) {
  const H = opts.hidden, rand = createRng(opts.seed || 7);
  const net = makeNet(H, () => rand.next()), m = zeroNet(H), v = zeroNet(H), G = zeroNet(H);
  let step = 0, best = copyNet(net), bestLoss = Infinity, bestEpoch = 0;
  const order = trainSet.map((_, i) => i), B = 16;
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
  return validSet && validSet.length ? { net: best, bestEpoch, validLoss: bestLoss } : { net, bestEpoch: opts.epochs, validLoss: NaN };
}

/* =============================== 数据 =============================== */

function listFiles() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().filter((f) => {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      if (!rec.settlement) return false;
      return deserializeState(rec.initial).players.findIndex((p) => p.isHuman) === rec.settlement.dealerIdx;
    } catch (e) { return false; }
  });
}

/** 把一个决策点打包成训练样本 */
function example(fts, y, game) {
  const n = fts.legal.length, Z = new Float64Array(n * D);
  for (let i = 0; i < n; i++) inputOf(fts, i, Z, i * D);
  return { game, isLead: fts.isLead, n, Z, y, aiAgree: y === fts.aiBest };
}

/** 真人当庄的全部出牌决策（照录像原样重放） */
/** 录像里真人玩家的名字（文件名第一个「-」之前）按码点排序；--only A / B 选第一位 / 第二位。用来做跨玩家检验：推演模型只学一位，对手庄家只学另一位 */
function playerPrefixes() {
  return [...new Set(listFiles().map((name) => name.split('-')[0]))].sort();
}

/** --split k/n：只用固定洗牌后的第 k 份牌局训练（k 从 0 起）；两份模型各学一份，用来检验效果是否来自「两个模型同数据」 */
function trainingFiles(only, split) {
  const files = listFiles().filter((name) => !only || name.startsWith(only));
  if (!split) return files;
  const rand = createRng(3);
  for (let i = files.length - 1; i > 0; i--) {
    const j = Math.floor(rand.next() * (i + 1));
    [files[i], files[j]] = [files[j], files[i]];
  }
  return files.filter((_, i) => i % split.n === split.k);
}

function collectDecisions(light = false, only = null, split = null) {
  const out = [];
  for (const f of trainingFiles(only, split)) {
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
          const fts = featurize(st, human, { light });
          const y = fts.legal.findIndex((cs) => cardKey(cs) === cardKey(cards));
          if (y >= 0) out.push(example(fts, y, f));
        }
        if (v.ok || v.errorCode === 'E102') st = transition(st, { type: 'PLAY', playerIdx: human, cards });
        else break;
      } else if (a.cards) {
        // 其它座位（录像里是旧版 AI）的出牌和埋底：牌是 id，换回牌对象
        const cards = cardsOf(st, a.playerIdx, a.cards);
        if (!cards.every(Boolean)) break;
        st = transition(st, { ...a, cards });
      } else st = transition(st, a);
    }
  }
  return out;
}

/* =============================== 埋底模型（逐张逻辑回归） =============================== */

const BURY = ['带分', '与手里同牌成对', '三门以上同牌', '该门长度', '牌力', '该门顶张', '该门总分', '该门没有更大的未见牌'];
function buryFeatures(hand, c, ti, cfg) {
  const dom = domainOf(c, ti), s = strengthInDomain(c, ti);
  const same = hand.filter((h) => h.suit === c.suit && h.rank === c.rank).length;
  const inSuit = hand.filter((h) => domainOf(h, ti) === dom);
  return [
    pointsOf([c], cfg) / 10,
    same >= 2 ? 1 : 0,
    same >= 3 ? 1 : 0,
    inSuit.length / 12,
    clip((s - 3) / 12, 0, 1),
    inSuit.every((h) => strengthInDomain(h, ti) <= s) ? 1 : 0,
    inSuit.reduce((n, h) => n + pointsOf([h], cfg), 0) / 30,
    inSuit.some((h) => strengthInDomain(h, ti) > s) ? 0 : 1
  ];
}
function collectBury() {
  const out = [];
  for (const f of listFiles()) {
    const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    for (const a of rec.actions) {
      if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
      if (a.type === 'BURY' && st.phase === 'BURYING' && a.playerIdx === human) {
        const hand = st.players[human].hand.slice(), buried = new Set(a.cards);
        for (const c of hand) {
          if (isTrumpCard(c, st.trumpInfo)) continue; // 两家都从不埋主
          out.push({ game: f, x: buryFeatures(hand, c, st.trumpInfo, st.config), y: buried.has(c.id) ? 1 : 0 });
        }
      }
      st = a.cards ? transition(st, { ...a, cards: cardsOf(st, a.playerIdx, a.cards) }) : transition(st, a);
    }
  }
  return out;
}
function buryScore(model, x) {
  let z = model.b;
  for (let i = 0; i < x.length; i++) z += model.w[i] * x[i];
  return z;
}
function trainBury(set) {
  const w = new Float64Array(BURY.length), m = new Float64Array(BURY.length), v = new Float64Array(BURY.length);
  let b = 0, mb = 0, vb = 0, step = 0;
  const rand = createRng(11), order = set.map((_, i) => i);
  for (let epoch = 1; epoch <= 300; epoch++) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rand.next() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (const q of order) {
      const e = set[q], z = buryScore({ w, b }, e.x), g = 1 / (1 + Math.exp(-z)) - e.y;
      step++;
      for (let i = 0; i < w.length; i++) {
        const gi = g * e.x[i] + 1e-4 * w[i];
        m[i] = 0.9 * m[i] + 0.1 * gi; v[i] = 0.999 * v[i] + 0.001 * gi * gi;
        w[i] -= 0.05 * (m[i] / (1 - Math.pow(0.9, step))) / (Math.sqrt(v[i] / (1 - Math.pow(0.999, step))) + 1e-8);
      }
      mb = 0.9 * mb + 0.1 * g; vb = 0.999 * vb + 0.001 * g * g;
      b -= 0.05 * (mb / (1 - Math.pow(0.9, step))) / (Math.sqrt(vb / (1 - Math.pow(0.999, step))) + 1e-8);
    }
  }
  return { w: Array.from(w).map((x) => Math.round(x * 1000) / 1000), b: Math.round(b * 1000) / 1000 };
}
/** 按埋底模型埋 8 张：副牌里最该埋的优先；副牌不够时补最小的主 */
function buryByModel(state, seat, model) {
  const hand = state.players[seat].hand, ti = state.trumpInfo, cfg = state.config, need = cfg.bottomCards;
  const side = hand.filter((c) => !isTrumpCard(c, ti))
    .map((c) => ({ c, z: buryScore(model, buryFeatures(hand, c, ti, cfg)) })).sort((a, b) => b.z - a.z).map((e) => e.c);
  const out = side.slice(0, need);
  if (out.length < need) {
    const tr = hand.filter((c) => isTrumpCard(c, ti)).sort((a, b) => strengthInDomain(a, ti) - strengthInDomain(b, ti));
    for (const c of tr) { if (out.length >= need) break; out.push(c); }
  }
  return out;
}

/* =============================== 模仿庄家 =============================== */

function modelToNet(model) {
  return { hidden: model.hidden, W1: Float64Array.from(model.W1), b1: Float64Array.from(model.b1), W2: Float64Array.from(model.W2), b2: Float64Array.of(model.b2) };
}
const saveNet = (net) => ({ hidden: net.hidden, W1: Array.from(net.W1), b1: Array.from(net.b1), W2: Array.from(net.W2), b2: net.b2[0] });

/** 按模型出牌的庄家：每个合法出法算一遍 logit，取最大（或按 softmax 抽样） */
function imitationDealer(model, opts = {}) {
  const ai = new (loadShared())('normal');
  const net = modelToNet(model), basePlay = ai.decidePlay.bind(ai);
  ai.decidePlay = (state, seat, rng) => {
    try {
      const legal = legalMoves(state, seat);
      if (legal.length <= 1) return legal[0];
      const fts = featurize(state, seat, { light: !!model.light }), n = fts.legal.length, Z = new Float64Array(n * D);
      for (let i = 0; i < n; i++) inputOf(fts, i, Z, i * D);
      const { u } = netForward(net, Z, n);
      let pick = 0;
      if (opts.sample) {
        const p = softmax(Array.from(u).map((x) => x / (opts.temperature || 1)));
        const r = rng && rng.next ? rng.next() : Math.random();
        let acc = 0;
        for (let i = 0; i < n; i++) { acc += p[i]; if (r < acc) { pick = i; break; } }
      } else {
        for (let i = 1; i < n; i++) if (u[i] > u[pick]) pick = i;
      }
      const cards = fts.legal[pick];
      return validatePlay(state, seat, cards).ok ? cards : basePlay(state, seat, rng);
    } catch (e) {
      return basePlay(state, seat, rng);
    }
  };
  if (model.bury) ai.decideBury = (state, seat) => buryByModel(state, seat, model.bury);
  return ai;
}

/* =============================== 校准 =============================== */

const VARIANTS = { '模仿·取最大': (m) => imitationDealer(m), '模仿·抽样': (m) => imitationDealer(m, { sample: true, temperature: 1 }) };

/** 在录像牌上让模仿庄家对当前 AI 闲家打一遍（录像埋底 / 模型自己埋底两种口径） */
function calibrateRange(files, model) {
  const cal = require('./human-style-calibrate'), out = [];
  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    const s = cal.toStates(rec);
    if (!s) continue;
    const seed = 1000 + out.length, res = {};
    for (const [name, make] of Object.entries(VARIANTS)) {
      for (const ownBury of [false, true]) {
        const dealer = make(model);
        let st = s.start;
        if (ownBury) {
          const cards = dealer.decideBury(s.atBury, s.atBury.dealerIdx, null);
          const hand = s.atBury.players[s.atBury.dealerIdx].hand;
          st = transition(s.atBury, { type: 'BURY', playerIdx: s.atBury.dealerIdx, cards: cards.map((c) => hand.find((x) => x.id === c.id)), ts: 0 });
        }
        res[`${name}｜${ownBury ? '模型埋底' : '录像埋底'}`] = cal.playGame(st, seed, dealer, new (loadShared())('normal'));
      }
    }
    out.push({ f, res });
  }
  return out;
}
function reportCalibrate(rows) {
  const mean = (xs) => xs.reduce((n, x) => n + x, 0) / xs.length;
  const lines = [`${rows.length} 局   （参照：真人 98.6 / 成庄 81 / 闲家胜 61 / 墩内 74.6；AI 庄家 86.2 / 64 / 78 / 57.3）`];
  for (const key of Object.keys(rows[0].res)) {
    const rs = rows.map((r) => r.res[key]);
    lines.push(`[${key}] 庄家场均 ${mean(rs.map((r) => r.dealerPts)).toFixed(1)} | 成庄 ${rs.filter((r) => r.dealerPts >= r.contract).length} | 闲家胜 ${rs.filter((r) => r.win).length} | 拿末墩 ${rs.filter((r) => r.bottomWon).length} | 墩内 ${mean(rs.map((r) => r.trickPts)).toFixed(1)}（自己主 ${mean(rs.map((r) => r.ownT)).toFixed(1)} 自己副 ${mean(rs.map((r) => r.ownS)).toFixed(1)} 喂主 ${mean(rs.map((r) => r.fedT)).toFixed(1)} 喂副 ${mean(rs.map((r) => r.fedS)).toFixed(1)}）`);
  }
  return lines.join('\n');
}

/* =============================== 训练与子命令 =============================== */

const TRAIN_OPTS = (args) => {
  const get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  return { hidden: Number(get('--hidden', 24)), epochs: Number(get('--epochs', 200)), lr: Number(get('--lr', 0.004)), l2: Number(get('--l2', 0.0005)), seed: 7,
    light: get('--noai', '') === '' ? false : true,
    only: { A: playerPrefixes()[0], B: playerPrefixes()[1] }[get('--only', '')] || null,
    split: (() => { const p = get('--split', '').split('/'); return p.length === 2 && p.every((x) => /^\d+$/.test(x)) ? { k: Number(p[0]), n: Number(p[1]) } : null; })() };
};

/** 一折：留出 testGames，训练集里再留 1/8 做早停 */
function runFold(data, games, testGames, opts) {
  const test = new Set(testGames), trainGames = games.filter((g) => !test.has(g));
  const valid = new Set(trainGames.filter((_, i) => i % 8 === 0));
  const r = train(data.filter((e) => !test.has(e.game) && !valid.has(e.game)), opts, data.filter((e) => valid.has(e.game)));
  const testSet = data.filter((e) => test.has(e.game));
  const pick = (e) => ({ acc: e.acc, loss: e.loss, pct: e.pct, ai: e.ai, rand: e.rand, n: e.n });
  return { all: pick(evaluate(r.net, testSet)), lead: pick(evaluate(r.net, testSet.filter((e) => e.isLead))),
    follow: pick(evaluate(r.net, testSet.filter((e) => !e.isLead))), bestEpoch: r.bestEpoch };
}

function cmdTrain(args) {
  const get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const opts = TRAIN_OPTS(args), folds = Number(get('--folds', 5)), t0 = Date.now();
  const data = collectDecisions(opts.light, opts.only, opts.split), games = [...new Set(data.map((e) => e.game))];
  console.log(`出牌决策 ${data.length} 个（领出 ${data.filter((e) => e.isLead).length}、跟牌 ${data.filter((e) => !e.isLead).length}），${games.length} 局；特征 候选 ${CAND_DIM} + 局面 ${CTX_DIM}，隐层 ${opts.hidden}；收集耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
  const rand = createRng(3), shuffled = games.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rand.next() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const parts = Array.from({ length: folds }, (_, i) => shuffled.filter((_, j) => j % folds === i));
  const results = parts.map((test) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'fold', testGames: test, opts } });
    w.on('message', resolve);
    w.on('error', reject);
  }));
  Promise.all(results).then((rs) => {
    const avg = (f) => rs.reduce((n, r) => n + f(r), 0) / rs.length, pc = (x) => (x * 100).toFixed(1);
    console.log(`\n${folds} 折交叉验证（按局划分；留出局里真人选的那一手能不能被排在第一位）：`);
    console.log(`  全部：模型 ${pc(avg((r) => r.all.acc))}%  AI 庄家 ${pc(avg((r) => r.all.ai))}%  随机 ${pc(avg((r) => r.all.rand))}%  | 真人所选的平均分位 ${avg((r) => r.all.pct).toFixed(3)} | 每决策损失 ${avg((r) => r.all.loss).toFixed(3)}`);
    console.log(`  领出：模型 ${pc(avg((r) => r.lead.acc))}%  AI ${pc(avg((r) => r.lead.ai))}%  随机 ${pc(avg((r) => r.lead.rand))}%  | 分位 ${avg((r) => r.lead.pct).toFixed(3)}`);
    console.log(`  跟牌：模型 ${pc(avg((r) => r.follow.acc))}%  AI ${pc(avg((r) => r.follow.ai))}%  随机 ${pc(avg((r) => r.follow.rand))}%  | 分位 ${avg((r) => r.follow.pct).toFixed(3)}`);
    console.log(`  早停轮次 ${rs.map((r) => r.bestEpoch).join('/')}；耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
    // 全量训练最终模型
    const valid = new Set(games.filter((_, i) => i % 8 === 0));
    const epochs = Math.max(40, Math.round(avg((r) => r.bestEpoch) * 1.25));
    const final = train(data.filter((e) => !valid.has(e.game)), { ...opts, epochs }, data.filter((e) => valid.has(e.game)));
    const buryData = collectBury(), buryModel = trainBury(buryData);
    let hit = 0, buriedP = 0, nBuried = 0, keptP = 0, nKept = 0;
    for (const e of buryData) {
      const p = 1 / (1 + Math.exp(-buryScore(buryModel, e.x)));
      if ((p >= 0.5) === (e.y === 1)) hit++;
      if (e.y === 1) { buriedP += p; nBuried++; } else { keptP += p; nKept++; }
    }
    console.log(`\n埋底逐张模型：${buryData.length} 张副牌，埋/留判对 ${(hit / buryData.length * 100).toFixed(1)}%；真人埋掉的牌平均得分 ${(buriedP / nBuried).toFixed(2)}，留下的 ${(keptP / nKept).toFixed(2)}`);
    console.log('  埋底权重：' + BURY.map((n, i) => `${n} ${buryModel.w[i].toFixed(2)}`).join(' | '));
    const model = { ...saveNet(final.net), CAND, CTX, bury: buryModel, light: !!opts.light };
    const out = path.resolve(get('--out', path.join(ROOT, 'tools/human-dealer-model.json')));
    fs.writeFileSync(out, JSON.stringify(model));
    console.log(`模型已存 ${path.relative(ROOT, out)}（全量训练 ${epochs} 轮）；总耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

/** 各特征把 logit 推向哪边：从 0 拨到 1（其余不变）时 logit 的平均变化，只在它有变化的候选上算 */
function cmdWeights(args) {
  const file = args.includes('--model') ? path.resolve(args[args.indexOf('--model') + 1]) : path.join(ROOT, 'tools/human-dealer-model.json');
  const net = modelToNet(JSON.parse(fs.readFileSync(file, 'utf8')));
  const data = collectDecisions();
  const sum = new Float64Array(D), cnt = new Float64Array(D);
  for (const e of data) {
    for (let i = 0; i < e.n; i++) {
      const Z = e.Z.slice(i * D, i * D + D), base = netForward(net, Z, 1).u[0];
      for (let d = 0; d < D; d++) {
        if (Z[d] >= 1) continue;
        const Z2 = Z.slice();
        Z2[d] = 1;
        sum[d] += netForward(net, Z2, 1).u[0] - base;
        cnt[d]++;
      }
    }
  }
  const rows = [...CAND.map((n, i) => ({ n, kind: '候选', v: sum[i] / (cnt[i] || 1), c: cnt[i] })), ...CTX.map((n, i) => ({ n, kind: '局面', v: sum[CAND_DIM + i] / (cnt[CAND_DIM + i] || 1), c: cnt[CAND_DIM + i] }))]
    .filter((r) => r.c > 0).sort((a, b) => Math.abs(b.v) - Math.abs(a.v));
  console.log('特征从 0 拨到 1 时 logit 的平均变化（正 = 真人更爱选，负 = 更不爱选）：');
  for (const r of rows) console.log(`  ${r.kind} ${r.n.padEnd(14, '　')} ${r.v >= 0 ? '+' : ''}${r.v.toFixed(2)}   （样本 ${r.c}）`);
}

function cmdCalibrate(args) {
  const get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const model = JSON.parse(fs.readFileSync(path.resolve(get('--model', path.join(ROOT, 'tools/human-dealer-model.json'))), 'utf8'));
  const workers = Number(get('--workers', 6)), files = listFiles(), t0 = Date.now();
  const chunks = Array.from({ length: workers }, () => []);
  files.forEach((f, i) => chunks[i % workers].push(f));
  Promise.all(chunks.map((part) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'calibrate', files: part, model } });
    w.on('message', resolve);
    w.on('error', reject);
  }))).then((parts) => {
    const rows = parts.flat();
    console.log(reportCalibrate(rows));
    console.log(`耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
    if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify(rows));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

// 线程入口（只在带 task 标记时才干活；被别的工具 require 时不触发）
if (!isMainThread && workerData && workerData.task === 'fold') {
  const data = collectDecisions(!!(workerData.opts && workerData.opts.light), workerData.opts && workerData.opts.only, workerData.opts && workerData.opts.split);
  parentPort.postMessage(runFold(data, [...new Set(data.map((e) => e.game))], workerData.testGames, workerData.opts));
} else if (!isMainThread && workerData && workerData.task === 'calibrate') {
  parentPort.postMessage(calibrateRange(workerData.files, workerData.model));
}

module.exports = { D, inputOf, CAND, CTX, CAND_DIM, CTX_DIM, decisionInfo, candidateFeatures, contextFeatures, featurize, netForward, softmax, collectDecisions, evaluate, train, imitationDealer, buryByModel, loadShared };

if (require.main === module && isMainThread) {
  const args = process.argv.slice(2);
  if (args[0] === 'train') cmdTrain(args);
  else if (args[0] === 'weights') cmdWeights(args);
  else if (args[0] === 'calibrate') cmdCalibrate(args);
  else console.log('用法：train | calibrate | weights（见文件头）');
}
