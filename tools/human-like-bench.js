/**
 * tools/human-like-bench.js —— 以「模仿庄家」（tools/human-imitation.js 训练出来的真人级代理）为对手，
 * 同牌对照地评测 AI 闲家的改动。不依赖录像续打，没有锚定偏差；庄家每一手都由模仿模型自己决定。
 *
 * 牌局来源：
 *   录像里的 142 副真人当庄的牌（合同、主牌照录像；默认埋底也照录像，--own-bury 改由庄家策略埋）；
 *   --count N 再加 N 副随机牌（叫分、选主走 AI，埋底由庄家策略）。
 * 陪练庄家默认走产品路径（S19：AI 坐庄时按真人庄家模型出牌和埋底）；--model 给别的模型文件则外挂它。
 * 两种局面：默认「真人当庄模式」（庄家座位标成真人，闲家走线上的受限共读）；--all-ai「全 AI 对局」（四家都是 AI，
 * 闲家没有共读，S16 / S18 只在 AI_S16_ALL / AI_S18_ALL 开着时生效）——真人当闲家时 AI 队友面对的就是这种局面。
 * 参照 = 当前线上闲家；候选 = 改动后的闲家。
 *
 * 用法：
 *   node tools/human-like-bench.js --variants "名:AI_S9=0,AI_S8=0;名2:knob=pair=4,single=-4;名3:AI_WIN_OBJECTIVE=all" [--workers 6]
 *        [--count 0] [--seed-start 300001] [--own-bury] [--model tools/human-dealer-model.json] [--dealer-flags "AI_S19_BURY=0"]
 *        [--all-ai] [--attacker-model tools/human-attacker-model.json] [--replay-dir replay-data/holdout] [--dump <json>]
 *   要量庄家侧的改动（S19 开 / 关、埋底用不用模型）：跑两遍、只改 --dealer-flags，比较参照行；两遍的闲家和牌都相同。
 *   变体的值是逗号分隔的 开关=值；特殊键 knob=… 给闲家领出按类别加减固定分（pair / single / A / trump / tsingle / tpair）；
 *   特殊键 imit=M → 「真人闲家牌路」修正（S18，tools/attacker-imitation.js 用真人当闲家的 45 局训练）的阈值改成 M
 *   （走产品路径；参照自带 S18，默认阈值 4）；imit=-M → 对照：产品里的 S18 关掉，外挂在「模型领先超过 M」的
 *   同样干预点上随机换成另一手合法牌（看效果来自模型选的牌，还是来自「换一换」本身）；
 *   wrap=M → 产品里的 S18 关掉，外挂用 --attacker-model 指定的模型（默认 tools/human-attacker-model.json）按阈值 M 修正（比较不同权重）。
 *   不给 --variants 时做自比（结果应逐局相同，用来确认基准是确定的）。
 *   replay-data/ 不在本机时先跑 node tools/fetch-replays.js（从云端拉牌谱）。--replay-dir 换一个读录像牌的目录：
 *   replay-data/holdout 是 2026-11-26 之后上传的牌（没有模型拿它训练过），用来做样本外复核；它和顶层是两批牌，数字不要混着加。
 *
 * 读数注意：
 *   142 副录像牌是用来挑选变体的，挑出来的要在独立的随机牌上复核（按 id 前缀 random- 分开看）。
 *   2026-12-17 的两个教训：① AI_PUBLIC_THROW=0 在这里「有效」，但那是关掉保守甩牌视图后闲家直接在真实局面枚举候选，
 *   等于预知哪些甩牌会成立（引擎判甩牌看所有人真实手牌），是信息泄漏，不能落地。② 陪练庄家（human-dealer-model.json）
 *   和被测闲家里如果各有一个「同一批牌训练出来的模型」，两者脾气相通会凭空造出效果（S17：同数据 +3.5pp，各学一半牌局后消失）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'replay-data');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { createRng } = require('../miniprogram/utils/random');
const { loadShared, imitationDealer } = require('./human-imitation');
const { imitationAttacker } = require('./attacker-imitation');
const { leadClass } = require('./human-style-dealer');

const cal = require('./human-style-calibrate');
const arena = require('./ai-arena');

const KNOB_CLASS = {
  pair: ['SP', 'SP-top'], single: ['S-single'], A: ['A'], trump: ['TP', 'TP-top', 'TS', 'TS-top', 'TS-big'],
  tsingle: ['TS', 'TS-top', 'TS-big'], tpair: ['TP', 'TP-top']
};

/** 解析 --variants："a:AI_S9=0;b:knob=pair=4,single=-4" */
function parseVariants(text) {
  return String(text || '').split(';').map((s) => s.trim()).filter(Boolean).map((part) => {
    const i = part.indexOf(':'), name = i < 0 ? part : part.slice(0, i), body = i < 0 ? '' : part.slice(i + 1);
    const flags = {}, knob = {}, spec = {};
    body.split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
      const j = kv.indexOf('=');
      if (j < 0) return;
      const key = kv.slice(0, j), val = kv.slice(j + 1);
      if (key === 'imit') {
        // 正数走产品路径（S18 的阈值）；负数是随机对照（见 makeAttacker）
        if (Number(val) > 0) flags.AI_S18_MARGIN = val;
        else if (Number.isFinite(Number(val))) spec.imit = Number(val);
        return;
      }
      if (key === 'wrap') { if (Number.isFinite(Number(val))) spec.wrap = Number(val); return; }
      if (key === 'knob') {
        val.split(',').forEach((p) => { const [k, n] = p.split('='); if (k && n !== undefined && Number.isFinite(Number(n))) knob[k] = Number(n); });
      } else flags[key] = val;
    });
    return { name, flags, knob, ...spec };
  });
}

let ATTACKER_MODEL = null, ATTACKER_MODEL_FILE = path.join(ROOT, 'tools/human-attacker-model.json');
/** 随机对照要在产品 S18 的干预点上：用产品里的那份权重 */
const PRODUCT_MODEL = require('../miniprogram/ai/attacker-imitation-weights');
function attackerModel() {
  if (!ATTACKER_MODEL) ATTACKER_MODEL = JSON.parse(fs.readFileSync(ATTACKER_MODEL_FILE, 'utf8'));
  return ATTACKER_MODEL;
}
/** 造一个闲家：带开关 + 可选的领出类别旋钮（只包 _scoreLead，攻方领出走它）；imit<0 → 随机对照（产品权重）、wrap → 指定模型（都是产品 S18 关掉后外挂） */
function makeAttacker(spec) {
  if (spec.imit !== undefined) return imitationAttacker(PRODUCT_MODEL, { margin: Math.abs(spec.imit), control: true, flags: { AI_S18: '0' } });
  if (spec.wrap !== undefined) return imitationAttacker(attackerModel(), { margin: spec.wrap, flags: { AI_S18: '0' } });
  const ai = new (loadShared(spec.flags))('normal');
  const keys = Object.keys(spec.knob || {});
  if (!keys.length) return ai;
  const base = ai._scoreLead.bind(ai);
  ai._scoreLead = (state, seat, cs, ctx) => {
    let s = base(state, seat, cs, ctx);
    const cls = leadClass(cs, state, seat);
    for (const k of keys) if (KNOB_CLASS[k] && KNOB_CLASS[k].includes(cls)) s += spec.knob[k];
    return s;
  };
  return ai;
}

/** 一局：参照闲家 + 各候选闲家，对同一个陪练庄家（确定性：取最大）。opts.allAI / opts.dealerFlags 见 runRange */
function playVariants(start, seed, model, specs, opts = {}) {
  const res = {};
  const mode = { allAI: !!opts.allAI, dealerFlags: opts.dealerFlags || {} };
  res.reference = cal.playGame(start, seed, imitationDealer(model, { flags: mode.dealerFlags }), makeAttacker({}), mode);
  specs.forEach((spec, i) => { res[`v${i}`] = cal.playGame(start, seed, imitationDealer(model, { flags: mode.dealerFlags }), makeAttacker(spec), mode); });
  return res;
}

function recordedStarts(replayDir = DIR) {
  const out = [];
  for (const f of fs.readdirSync(replayDir).filter((x) => x.endsWith('.json')).sort()) {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(replayDir, f), 'utf8')); } catch (e) { continue; }
    if (!rec.settlement) continue;
    if (deserializeState(rec.initial).players.findIndex((p) => p.isHuman) !== rec.settlement.dealerIdx) continue;
    const s = cal.toStates(rec);
    if (s) out.push({ id: f, ownBury: s.atBury, start: s.start });
  }
  return out;
}

function runRange(deals, model, specs, ownBury, opts = {}) {
  const mode = { allAI: !!opts.allAI, dealerFlags: opts.dealerFlags || {} };
  return deals.map((d) => {
    let st = d.start;
    if (!st) {
      // 随机牌：叫分 / 选主走 AI，埋底由庄家策略（模仿模型 / 产品的 S19）
      const prep = imitationDealer(model, { flags: mode.dealerFlags });
      st = arena.prepare(d.scenario, prep, prep);
    } else if (ownBury) {
      const dealer = imitationDealer(model, { flags: mode.dealerFlags });
      const cards = dealer.decideBury(d.ownBury, d.ownBury.dealerIdx, null);
      const hand = d.ownBury.players[d.ownBury.dealerIdx].hand;
      st = transition(d.ownBury, { type: 'BURY', playerIdx: d.ownBury.dealerIdx, cards: cards.map((c) => hand.find((x) => x.id === c.id)), ts: 0 });
    }
    return { id: d.id, contract: st.contractScore, res: playVariants(st, d.seed, model, specs, mode) };
  });
}

function report(rows, specs) {
  const mean = (xs) => xs.reduce((n, x) => n + x, 0) / (xs.length || 1);
  const ref = rows.map((r) => r.res.reference);
  const lines = [`${rows.length} 局   参照（线上闲家）：庄家场均 ${mean(ref.map((r) => r.dealerPts)).toFixed(1)} | 成庄 ${ref.filter((r) => r.dealerPts >= r.contract).length} | 闲家胜 ${ref.filter((r) => r.win).length} | 庄家拿末墩 ${ref.filter((r) => r.bottomWon).length} | 喂分 主 ${mean(ref.map((r) => r.fedT)).toFixed(1)} 副 ${mean(ref.map((r) => r.fedS)).toFixed(1)}`];
  specs.forEach((spec, i) => {
    const rs = rows.map((r) => r.res[`v${i}`]), d = rs.map((r, j) => r.dealerPts - ref[j].dealerPts), m = mean(d);
    const se = Math.sqrt(d.reduce((n, x, j) => n + (x - m) ** 2, 0) / Math.max(1, d.length - 1) / Math.max(1, d.length)) * 1.96;
    const changed = d.filter((x) => x !== 0).length;
    lines.push(`[${spec.name}] 庄家场均 ${mean(rs.map((r) => r.dealerPts)).toFixed(1)} | 成庄 ${rs.filter((r) => r.dealerPts >= r.contract).length} | 闲家胜 ${rs.filter((r) => r.win).length} | 庄分差 ${m >= 0 ? '+' : ''}${m.toFixed(2)} ± ${se.toFixed(2)} | 新赢 ${rows.filter((r, j) => rs[j].win && !ref[j].win).length} / 新输 ${rows.filter((r, j) => !rs[j].win && ref[j].win).length} | 改变了 ${changed} 局 | 拿末墩 ${rs.filter((r) => r.bottomWon).length} | 喂分 主 ${mean(rs.map((r) => r.fedT)).toFixed(1)} 副 ${mean(rs.map((r) => r.fedS)).toFixed(1)}`);
  });
  return lines.join('\n');
}

if (!isMainThread && workerData && workerData.task === 'bench') {
  ATTACKER_MODEL_FILE = workerData.attackerModelFile || ATTACKER_MODEL_FILE; // 线程里看不到主线程改过的模块变量
  parentPort.postMessage(runRange(workerData.deals, workerData.model, workerData.specs, workerData.ownBury, workerData.opts));
} else if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const specs = parseVariants(get('--variants', ''));
  // 不给 --model：陪练庄家走产品路径（S19）；--dealer-flags "AI_S19_BURY=0,…" 给庄家策略带开关
  const modelFile = get('--model', '');
  const dealerFlags = {};
  String(get('--dealer-flags', '')).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
    const j = kv.indexOf('='); if (j > 0) dealerFlags[kv.slice(0, j)] = kv.slice(j + 1);
  });
  const model = modelFile ? JSON.parse(fs.readFileSync(path.resolve(modelFile), 'utf8')) : { product: true };
  const opts = { allAI: args.includes('--all-ai'), dealerFlags };
  ATTACKER_MODEL_FILE = path.resolve(get('--attacker-model', ATTACKER_MODEL_FILE));
  const workers = Number(get('--workers', 6)), count = Number(get('--count', 0)), seedStart = Number(get('--seed-start', 300001)), ownBury = args.includes('--own-bury');
  const deals = recordedStarts(path.resolve(get('--replay-dir', DIR))).map((d, i) => ({ ...d, seed: 1000 + i }));
  arena.scenarios(count, seedStart).forEach((sc, i) => deals.push({ id: `random-${sc.seed}`, scenario: sc, seed: 5000 + i, start: null }));
  const chunks = Array.from({ length: workers }, () => []);
  deals.forEach((d, i) => chunks[i % workers].push(d));
  const t0 = Date.now();
  Promise.all(chunks.map((part) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'bench', deals: part, model, specs, ownBury, attackerModelFile: ATTACKER_MODEL_FILE, opts } });
    w.on('message', resolve);
    w.on('error', reject);
  }))).then((parts) => {
    const rows = parts.flat();
    console.log(`陪练庄家 = ${modelFile ? path.basename(modelFile) : '产品路径（S19）'}${Object.keys(dealerFlags).length ? '，开关 ' + JSON.stringify(dealerFlags) : ''}；${opts.allAI ? '全 AI 对局' : '真人当庄模式'}；${deals.length - count} 副录像牌 + ${count} 副随机牌；${ownBury ? '埋底由庄家策略' : '录像牌埋底照录像'}；耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
    console.log(report(rows, specs));
    if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify({ specs, rows }));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { parseVariants, makeAttacker, report };
