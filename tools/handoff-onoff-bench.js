/**
 * tools/handoff-onoff-bench.js —— S22 整局开关的同牌对照（上线前的常规把关）。
 * 同一副牌，闲家不带 / 带 S22 各打一整局，比庄家场均分和闲家胜局。庄家 = 产品路径 S19 模仿庄家，随机数两边逐手相同。
 *
 * 牌：--replay-dir <目录>（可重复）用录像牌，合同 / 主牌 / 埋底照录像，按「快照 / 样本外 × 真人当庄 / 真人当闲家」分开出数；
 *     --count N 加 N 副随机牌（参照；结论以录像为准）。--all-ai 时随机牌打全 AI 对局。
 * 两种带法：
 *   --variants "名:开关=值;…"   工具侧原型（tools/lead-handoff-prototype.js，AI_S22_* 见那个文件），每条都以 AI_S22=1 运行；
 *   --product "名:开关=值;…"    产品里的 S22（strategy-greedy.js，2026-12-21 起缺省开），只传开关、不挂原型——量上线的那一份。
 * 参照 = --flags 这一条线（量产品版时给 --flags AI_S22=0）。
 *
 * 用法：node tools/handoff-onoff-bench.js --replay-dir replay-data --replay-dir replay-data/holdout
 *        [--variants "原版:;直译:AI_S22_DIRECT=1"] [--product "S22:AI_S22=1"] [--flags AI_S22=0,…] [--workers 8] [--dump <json>]
 *        跑的过程中不要改策略文件。replay-data/ 不在本机时先跑 node tools/fetch-replays.js。
 * 结论：带不带 S22，庄家场均差都在 ±1 分以内、胜负在噪声里（12-19 原型版 626 副 250 → 253 / 248；12-21 含 S20 的底座上
 * 产品版 626 副 253 → 251、随机牌 1000 局 381 → 380）——只用公开信息时它二三十局才出手一次。
 * 产品版（2026-12-21 上线，照用户说的打法）和原型的直译版 AI_S22_DIRECT=1 逐局相同；数字见
 * docs/AI-LONG-TERM-UPGRADE.md 的 S22 一节第 9、10 节。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { transition } = require('../miniprogram/core/statemachine');
const { createRng } = require('../miniprogram/utils/random');
const { attachLeadHandoff } = require('./lead-handoff-prototype');
const arena = require('./ai-arena');
const { loadShared, imitationDealer } = require('./human-imitation');
const { recordedDeals } = require('./lead-handoff-probe');

const mean = (xs) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);
const se = (xs) => { const m = mean(xs); return xs.length > 1 ? Math.sqrt(xs.reduce((n, x) => n + (x - m) ** 2, 0) / (xs.length - 1) / xs.length) : NaN; };
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
const pm = (xs) => (xs.length ? `${mean(xs) >= 0 ? '+' : ''}${f1(mean(xs))} ± ${f1(se(xs))}` : '-');

/** 一局：deal 是录像牌（recordedDeals）或随机牌（{ scenario, allAI, seed, group }）。lines[i] = 第 i 条线的闲家 */
function playOne(deal, opts) {
  const recorded = !!deal.start, allAI = recorded ? deal.allAI : !!deal.allAI, flags = opts.flags || {};
  const prep = imitationDealer({ product: true, flags: { AI_R7: '0' } });
  const start = recorded ? deal.start : arena.prepare(deal.scenario, prep, prep);
  const dealer = imitationDealer({ product: true, flags });
  const out = { id: deal.id || `random-${deal.scenario.seed}`, group: deal.group, contract: start.contractScore, lines: [] };
  opts.variants.forEach((spec) => {
    const ai = new (loadShared({ ...flags, ...spec.flags }))('normal');
    const counts = { lead: 0, follow: 0 };
    if (spec.kind === 'mixin') attachLeadHandoff(ai, { AI_S22: '1', ...spec.flags });
    if (spec.kind !== 'ref') {
      // 数实际让了几次牌：原型和产品里这两个方法都是直接调用的，所以要包在这两个方法上
      for (const [name, key] of [['_handoffLead', 'lead'], ['_handoffFollow', 'follow']]) {
        const orig = ai[name];
        ai[name] = function (...a) { const r = orig.apply(this, a); if (r) counts[key]++; return r; };
      }
    }
    let st = structuredClone(start);
    st.players.forEach((p, s) => { p.isHuman = allAI ? false : s === st.dealerIdx; });
    for (let step = 0; step < 500 && st.phase === 'PLAYING'; step++) {
      const s = st.turnIdx;
      st = transition(st, { type: 'PLAY', playerIdx: s, cards: (s === st.dealerIdx ? dealer : ai).decidePlay(st, s, createRng(deal.seed * 8191 + step * 31 + s)), ts: 0 });
    }
    if (st.phase !== 'SCORING') throw new Error(`牌局未结束 ${st.phase}`);
    out.lines.push({ dealerEnd: st.lastSettle.dealerPoints, win: st.lastSettle.dealerPoints < start.contractScore, ...counts });
  });
  return out;
}

function report(games, specs) {
  const out = [];
  for (const group of [...new Set(games.map((g) => g.group))]) {
    const G = games.filter((g) => g.group === group), ref = G.map((g) => g.lines[0]);
    out.push(`[${group}] ${G.length} 局；参照（${specs[0].name}）庄家场均 ${f1(mean(ref.map((r) => r.dealerEnd)))} | 成庄 ${ref.filter((r) => !r.win).length} | 闲家胜 ${ref.filter((r) => r.win).length}`);
    specs.slice(1).forEach((spec, i) => {
      const V = G.map((g) => g.lines[i + 1]), d = G.map((g) => g.lines[i + 1].dealerEnd - g.lines[0].dealerEnd);
      out.push(`   ${spec.name}：庄家场均 ${f1(mean(V.map((r) => r.dealerEnd)))}（同牌差 ${pm(d)}，负 = 对闲家更好）| 闲家胜 ${V.filter((r) => r.win).length}（新赢 ${G.filter((g) => g.lines[i + 1].win && !g.lines[0].win).length} / 新输 ${G.filter((g) => !g.lines[i + 1].win && g.lines[0].win).length}）`
        + `｜让牌合计 领出 ${V.reduce((n, r) => n + r.lead, 0)} 次、跟牌 ${V.reduce((n, r) => n + r.follow, 0)} 次`);
    });
  }
  return out.join('\n');
}

/** "名:开关=值,开关=值;…" → [{ name, flags }] */
function parseVariants(text, kind) {
  return String(text || '').split(';').map((s) => s.trim()).filter(Boolean).map((part) => {
    const i = part.indexOf(':'), f = {};
    (i < 0 ? '' : part.slice(i + 1)).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
      const j = kv.indexOf('='); if (j > 0) f[kv.slice(0, j)] = kv.slice(j + 1);
    });
    return { name: i < 0 ? part : part.slice(0, i), flags: f, kind };
  });
}

if (!isMainThread && workerData && workerData.task === 'handoff-onoff') {
  try { parentPort.postMessage(workerData.jobs.map((d) => playOne(d, workerData.opts))); }
  catch (e) { parentPort.postMessage({ error: String(e && e.stack || e) }); }
} else if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const flags = {};
  String(get('--flags', '')).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
    const j = kv.indexOf('='); if (j > 0) flags[kv.slice(0, j)] = kv.slice(j + 1);
  });
  const product = args.includes('--product');
  const variants = [{ name: '不带 S22', flags: {}, kind: 'ref' }]
    .concat(parseVariants(get('--variants', product ? '' : '原版:;直译:AI_S22_DIRECT=1'), 'mixin'))
    .concat(parseVariants(get('--product', ''), 'product'));
  const replayDirs = args.map((x, i) => (x === '--replay-dir' ? args[i + 1] : null)).filter(Boolean).map((d) => path.resolve(d));
  const count = Number(get('--count', 0)), seedStart = Number(get('--seed-start', 950001)), workers = Number(get('--workers', 8));
  const allAI = args.includes('--all-ai');
  const jobs = replayDirs.length ? recordedDeals(replayDirs) : [];
  arena.scenarios(count, seedStart).forEach((sc, i) => jobs.push({ id: `random-${sc.seed}`, scenario: sc, seed: seedStart + i, allAI, group: allAI ? '随机·全 AI' : '随机·真人当庄' }));
  const chunks = Array.from({ length: Math.min(workers, jobs.length) }, () => []);
  jobs.forEach((d, i) => chunks[i % chunks.length].push(d));
  const opts = { flags, variants }, t0 = Date.now();
  let done = 0;
  Promise.all(chunks.map((part) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'handoff-onoff', jobs: part, opts } });
    w.on('message', (m) => { done += part.length; console.log(`  ${done} / ${jobs.length} 局，${((Date.now() - t0) / 1000).toFixed(0)} 秒`); resolve(m); });
    w.on('error', reject);
  }))).then((parts) => {
    const bad = parts.filter((p) => !Array.isArray(p));
    if (bad.length) { console.error('出错：', bad.map((b) => b.error).join('\n').slice(0, 2000)); process.exitCode = 1; if (bad.length === parts.length) return; }
    const games = parts.filter((p) => Array.isArray(p)).flat();
    console.log(`${jobs.length} 局；耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
    console.log(report(games, variants));
    if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify({ opts, names: variants.map((v) => v.name), games }));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { playOne, report };
