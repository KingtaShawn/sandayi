/**
 * tools/replay-attacker-trace.js —— 真人当庄的牌谱用当前 AI 闲家重打，落逐墩明细。
 *
 * 与 replay-attacker-swap.js 同口径（真人动作照录像；AI 第一次改变出牌后整局交给 AI），
 * 但把重打后的每一墩、每一手都记下来：领出者、牌、是否主、分、赢墩者、以及该墩开始时
 * 庄家与闲家的主牌存量。供后续各类「AI 闲家在真人庄面前怎么应对」的查询使用。
 *
 * 用法：node tools/replay-attacker-trace.js --out <json> [--flags AI_S11=0,...]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay } = require('../miniprogram/engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');

const DIR = path.join(ROOT, 'replay-data');
const ENV_PATCH = /function envFlag\(name\) \{[\s\S]*?\n\}/;
function loadStrategy(flags) {
  const greedy = path.join(ROOT, 'miniprogram/ai/strategy-greedy.js');
  const shared = path.join(ROOT, 'miniprogram/ai/strategy-shared.js');
  const header = `'use strict';\nconst __flags = ${JSON.stringify(flags)};\n`;
  const patched = (file) => header + fs.readFileSync(file, 'utf8').replace(ENV_PATCH, 'function envFlag(name) { return __flags[name]; }');
  const gMod = new Module(greedy, module);
  gMod.filename = greedy; gMod.paths = Module._nodeModulePaths(path.dirname(greedy)); gMod.require = Module.createRequire(greedy);
  gMod._compile(patched(greedy), greedy);
  const sMod = new Module(shared, module);
  sMod.filename = shared; sMod.paths = Module._nodeModulePaths(path.dirname(shared));
  const realRequire = Module.createRequire(shared);
  sMod.require = (name) => (name === './strategy-greedy' ? gMod.exports : realRequire(name));
  sMod._compile(patched(shared), shared);
  return sMod.exports.SharedAttackStrategy;
}
const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const flags = {};
for (const kv of (get('--flags', '') || '').split(',')) { if (!kv) continue; const [k, v] = kv.split('='); flags[k.trim()] = v; }
const ai = new (loadStrategy(flags))('normal');

const games = [];
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json'))) {
  const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  if (!rec.settlement) continue;
  let st = deserializeState(rec.initial);
  const human = st.players.findIndex((p) => p.isHuman);
  const dealerIdx = rec.settlement.dealerIdx;
  let i = 0, guard = 0, diverged = false, diffTrick = null;
  const tricks = [];
  while (guard++ < 1200) {
    if (st.phase !== 'PLAYING' && st.phase !== 'SCORING' && st.phase !== 'GAME_OVER') {
      const a = rec.actions[i++];
      st = a.type === 'BURY' ? transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) }) : transition(st, a);
      continue;
    }
    if (st.phase !== 'PLAYING') break;
    const seat = st.turnIdx, ti = st.trumpInfo;
    const isLead = !st.currentTrick;
    if (isLead) {
      tricks.push({ no: tricks.length + 1, plays: [], dealerTrumps: st.players[dealerIdx].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length,
        attTrumps: [0, 1, 2, 3].filter((s) => s !== dealerIdx).reduce((n, s) => n + st.players[s].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length, 0),
        hands: st.players.map((p) => p.hand.length) });
    }
    let cards, byAi = true;
    const a = rec.actions[i];
    if (!diverged && a && a.type === 'PLAY' && a.playerIdx === seat) {
      if (seat === human) { cards = a.cards.map((id) => st.players[seat].hand.find((c) => c.id === id)); byAi = false; } else {
        cards = ai.decidePlay(st, seat, null);
        const same = cards.length === a.cards.length && cards.every((c) => a.cards.includes(c.id));
        if (!same) { diverged = true; diffTrick = tricks.length; }
      }
      i++;
    } else cards = ai.decidePlay(st, seat, null);
    // 只校验 AI 出的牌；真人动作照录像交给引擎（录像里的规则版本可能与当前略有差异）
    if (byAi && !validatePlay(st, seat, cards).ok) throw new Error('AI 出牌不合法');
    const combo = parseCombo(cards, ti, st.config);
    tricks[tricks.length - 1].plays.push({ seat, cards: cards.map((c) => c.id), pts: pointsOf(cards, st.config), trump: !!(combo && combo.isTrump), type: combo ? combo.type : 'mixed',
      n: cards.length, str: Math.max(...cards.map((c) => strengthInDomain(c, ti))) });
    st = transition(st, { type: 'PLAY', playerIdx: seat, cards });
    if (!st.currentTrick) {
      const c = st.completedTricks[st.completedTricks.length - 1], t = tricks[tricks.length - 1];
      t.winner = c.winnerIdx; t.points = c.points;
    }
  }
  const s = st.lastSettle;
  games.push({ f, humanIsDealer: human === dealerIdx, dealerIdx, contract: s.contractScore, dealerPts: s.dealerPoints, attPts: s.attackerPoints, made: s.dealerPoints >= s.contractScore,
    bottomPts: s.bottomPoints, bottomWon: st.completedTricks[st.completedTricks.length - 1].winnerIdx === dealerIdx, trump: st.trumpInfo.trumpSuit, diffTrick, tricks,
    oldDealer: rec.settlement.dealerPoints, oldMade: rec.settlement.dealerPoints >= rec.settlement.contractScore });
}
const out = get('--out', null);
if (out) fs.writeFileSync(out, JSON.stringify(games));
const hd = games.filter((g) => g.humanIsDealer);
console.log(`重打 ${games.length} 局（真人当庄 ${hd.length}）：真人庄场均 ${ (hd.reduce((a, g) => a + g.dealerPts, 0) / hd.length).toFixed(1) }，成庄 ${hd.filter((g) => g.made).length}，拿底 ${hd.filter((g) => g.bottomWon).length}；输出 ${out || '(无)'}`);
