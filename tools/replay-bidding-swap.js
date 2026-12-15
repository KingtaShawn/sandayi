/**
 * tools/replay-bidding-swap.js —— 真人牌谱里的叫牌过程换成当前 AI 重新决定。
 *
 * 对 replay-data/ 里真人是庄家以外角色（或真人开叫后）的完整局：回放到真人第一次
 * 叫分，此后其余座位的每一次叫/过都交给当前 AI 重新决定（真人自己的动作照录像）。
 * 统计：录像里 AI 加价到真人之上、最终当庄的局数与成庄率；换成当前 AI 后还会不会
 * 加价。用来回答「当前 AI 还会不会被真人『先叫 90 逼抬价』的打法打崩」。
 *
 * 用法：node tools/replay-bidding-swap.js [--flags AI_S4=0,...]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { scoreBidOptions } = require('../miniprogram/engine/bid');

const DIR = path.join(ROOT, 'replay-data');
const ENV_PATCH = /function envFlag\(name\) \{[\s\S]*?\n\}/;
function loadStrategy(flags) {
  const file = path.join(ROOT, 'miniprogram/ai/strategy-greedy.js');
  const mod = new Module(file, module);
  mod.filename = file; mod.paths = Module._nodeModulePaths(path.dirname(file)); mod.require = Module.createRequire(file);
  mod._compile(`'use strict';\nconst __flags = ${JSON.stringify(flags)};\n`
    + fs.readFileSync(file, 'utf8').replace(ENV_PATCH, 'function envFlag(name) { return __flags[name]; }'), file);
  return mod.exports.GreedyStrategy;
}
const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const flags = {};
for (const kv of (get('--flags', '') || '').split(',')) { if (!kv) continue; const [k, v] = kv.split('='); flags[k.trim()] = v; }
const ai = new (loadStrategy(flags))('normal');

const T = { games: 0, humanBidFirst: 0, oldAiDealer: 0, oldAiRaisedOverHuman: 0, oldAiDealerMade: 0, oldAiRaisedMade: 0,
  newAiRaise: 0, newAiDealer: 0, humanDealerNew: 0 };
const rows = [];
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json'))) {
  const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  if (!rec.settlement) continue;
  T.games++;
  const st0 = deserializeState(rec.initial);
  const human = st0.players.findIndex((p) => p.isHuman);
  const was = rec.settlement;
  const acts = rec.actions;
  // 找真人第一次有效叫分的动作下标
  let st = st0, i = 0, humanBid = null;
  for (; i < acts.length; i++) {
    const a = acts[i];
    if (a.type !== 'SCORE_BID' && a.type !== 'PASS_BID') break;
    if (a.type === 'SCORE_BID' && a.playerIdx === human) { humanBid = a.score; st = transition(st, a); i++; break; }
    st = transition(st, a);
  }
  if (humanBid === null) continue;
  T.humanBidFirst++;
  const oldAiDealer = was.dealerIdx !== human;
  if (oldAiDealer) { T.oldAiDealer++; if (was.dealerPoints >= was.contractScore) T.oldAiDealerMade++; }
  if (oldAiDealer && was.contractScore > humanBid) { T.oldAiRaisedOverHuman++; if (was.dealerPoints >= was.contractScore) T.oldAiRaisedMade++; }
  // 此后 AI 座位的叫牌全部重新决定；真人座位照录像
  let st2 = st, newRaised = false, newContract = null, newDealer = human;
  for (let j = i; j < acts.length; j++) {
    const a = acts[j];
    if (a.type !== 'SCORE_BID' && a.type !== 'PASS_BID') break;
    if (st2.phase !== 'BIDDING') break; // 叫牌已结束（真人叫到顶或三家都过）
    if (a.playerIdx === human) { st2 = transition(st2, a); if (a.type === 'SCORE_BID') { newContract = a.score; newDealer = human; } continue; }
    const seat = a.playerIdx, opts = scoreBidOptions(st2, seat, st2.config);
    const s = opts.length ? ai.decideScoreBid(st2, seat, opts, null) : null;
    if (s !== null && st2.phase === 'BIDDING') { newRaised = true; newContract = s; newDealer = seat; }
    if (st2.phase !== 'BIDDING') break;
    st2 = transition(st2, s === null ? { type: 'PASS_BID', playerIdx: seat, ts: 0 } : { type: 'SCORE_BID', playerIdx: seat, score: s, ts: 0 });
  }
  if (newRaised) { T.newAiRaise++; T.newAiDealer++; } else T.humanDealerNew++;
  rows.push({ f, humanBid, oldContract: was.contractScore, oldDealerAi: oldAiDealer, oldMade: was.dealerPoints >= was.contractScore,
    oldRaised: oldAiDealer && was.contractScore > humanBid, newRaised, newContract, newDealerAi: newDealer !== human });
}
console.log(`开关 ${JSON.stringify(flags)}；完整局 ${T.games}，真人叫过分的 ${T.humanBidFirst} 局`);
console.log(`录像：AI 最终当庄 ${T.oldAiDealer} 局（成庄 ${T.oldAiDealerMade}），其中 AI 在真人之上加价 ${T.oldAiRaisedOverHuman} 局（成庄 ${T.oldAiRaisedMade}）`);
console.log(`当前 AI 重新决定叫牌：AI 还会加价 ${T.newAiRaise} 局（占 ${T.humanBidFirst} 局的 ${(100 * T.newAiRaise / T.humanBidFirst).toFixed(1)}%），真人拿庄 ${T.humanDealerNew} 局`);
const byBid = {};
for (const r of rows) { const k = `真人叫 ${r.humanBid}`; const o = byBid[k] = byBid[k] || { n: 0, oldRaised: 0, newRaised: 0 }; o.n++; if (r.oldRaised) o.oldRaised++; if (r.newRaised) o.newRaised++; }
for (const [k, o] of Object.entries(byBid)) console.log(`  ${k.padEnd(10)} ${o.n} 局：录像 AI 加价 ${o.oldRaised} 局 → 当前 AI 加价 ${o.newRaised} 局`);
