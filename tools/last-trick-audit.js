/**
 * tools/last-trick-audit.js —— 末墩审计：AI 闲家在真人庄面前是怎么丢末墩的。
 *
 * 对 replay-data/ 里真人当庄的完整局：用当前 AI 闲家重打（与 replay-attacker-swap 同口径：
 * 真人动作照录像，AI 第一次改变出牌后整局交给 AI），走到「末墩领出前」的快照停下，在
 * 快照上分析：
 *   - 末墩谁领出、领什么；底分；真人最终是否拿底、是否成庄、差多少分；
 *   - 上限估计（事后口径，看真实手牌）：逐个检查三种「换一种打法」——
 *       A. 若末墩由 AI 领出：换成任意其它合法领出，其后全 AI 打完末墩，闲家能否赢；
 *       B. 若末墩由真人领出：闲家各座位换成任意合法跟牌，其余照 AI，闲家能否赢；
 *     任一可行即记「末墩本可赢」。
 *   - 公开可判断的特征（末墩前闲家手里有没有比庄家领出更大的主、AI 是否缺门、
 *     剩余主牌张数），用来区分「有牌没赢」和「没牌可赢」。
 *
 * 用法：node tools/last-trick-audit.js [--dump <json>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay, legalMoves } = require('../miniprogram/engine/validate');
const { domainOf, parseCombo, pointsOf, strengthInDomain } = require('../miniprogram/engine/combo');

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
const ai = new (loadStrategy({}))('normal');
const SYM = { S: '♠', H: '♥', C: '♣', D: '♦' };
const cardOf = (id) => ({ id, suit: id[1] === 'J' ? 'JOKER' : id[1], rank: id.slice(2), isJoker: id[1] === 'J' });
const nm = (c) => (c.isJoker ? (c.rank === 'BJ' ? '大' : '小') : SYM[c.suit] + c.rank);
/** 末墩领出前：出牌阶段、尚无人领出，且领出者有一种合法领出能把四家手牌一次出空 */
const isLastTrickStart = (st) => {
  if (st.phase !== 'PLAYING' || st.currentTrick) return false;
  const left = st.players.map((p) => p.hand.length);
  const n = left[st.turnIdx];
  return n > 0 && legalMoves(st, st.turnIdx).some((mv) => mv.length === n) && left.every((x) => x === n);
};
const aiStep = (st, seat) => {
  const mine = ai.decidePlay(st, seat, null);
  if (!validatePlay(st, seat, mine).ok) throw new Error('AI 出牌不合法');
  return transition(st, { type: 'PLAY', playerIdx: seat, cards: mine });
};
/** 从快照打完末墩（全 AI），返回末墩赢家 */
const playOutLast = (st) => { let guard = 0; while (st.phase === 'PLAYING' && guard++ < 50) st = aiStep(st, st.turnIdx); return st.completedTricks[st.completedTricks.length - 1].winnerIdx; };

const rows = [];
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json'))) {
  const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  if (!rec.settlement) continue;
  const human = deserializeState(rec.initial).players.findIndex((p) => p.isHuman);
  if (human !== rec.settlement.dealerIdx) continue;
  let st = deserializeState(rec.initial);
  const dealerIdx = human;
  const actions = [...rec.actions];
  let i = 0, guard = 0, snap = null;
  // 先照录像走过叫牌/定主/埋底（全由真人或录像动作驱动），再进出牌；循环条件不能依赖
  // phase==='PLAYING'，否则起始的 BIDDING 阶段会让循环一次都不执行
  while (guard++ < 900) {
    if (st.phase !== 'PLAYING') {
      if (i >= actions.length) break;
      const action = actions[i++];
      if (action.type === 'BURY') { st = transition(st, { type: 'BURY', playerIdx: action.playerIdx, cards: action.cards.map((id) => st.players[action.playerIdx].hand.find((c) => c.id === id)) }); continue; }
      st = transition(st, action);
      continue;
    }
    if (isLastTrickStart(st)) { snap = st; break; }
    if (i < actions.length) {
      const action = actions[i];
      if (action.type === 'BURY') { i++; st = transition(st, { type: 'BURY', playerIdx: action.playerIdx, cards: action.cards.map((id) => st.players[action.playerIdx].hand.find((c) => c.id === id)) }); continue; }
      if (action.type !== 'PLAY') { i++; st = transition(st, action); continue; }
      const seat = action.playerIdx;
      if (seat === human) {
        const cards = action.cards.map((id) => st.players[seat].hand.find((c) => c.id === id));
        i++; st = transition(st, { type: 'PLAY', playerIdx: seat, cards }); continue;
      }
      // AI 座位：与录像一致则继续照走，否则分叉
      const mine = ai.decidePlay(st, seat, null);
      if (!validatePlay(st, seat, mine).ok) throw new Error('AI 出牌不合法');
      const same = mine.length === action.cards.length && mine.every((c) => action.cards.includes(c.id));
      i++;
      if (!same) actions.length = 0; // 分叉：之后全 AI
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards: mine });
      continue;
    }
    st = aiStep(st, st.turnIdx);
  }
  if (!snap) continue;
  const s0 = snap, ti = s0.trumpInfo;
  const bottomPts = s0.bottomCards.reduce((a, c) => a + (c.rank === '5' ? 5 : (c.rank === '10' || c.rank === 'K') ? 10 : 0), 0);
  const actualWinner = playOutLast(s0);
  const actualDealerWon = actualWinner === dealerIdx;
  const leadSeat = s0.turnIdx;
  const actualLead = ai.decidePlay(s0, leadSeat, null);
  const leadCombo = parseCombo(actualLead, ti, s0.config);
  // 上限估计（事后口径）：换一种末墩打法闲家能否赢
  let couldWin = false, how = null;
  if (actualDealerWon) {
    if (leadSeat !== dealerIdx) {
      for (const mv of legalMoves(s0, leadSeat)) {
        if (!validatePlay(s0, leadSeat, mv).ok) continue;
        let s2 = transition(s0, { type: 'PLAY', playerIdx: leadSeat, cards: mv });
        if (playOutLast(s2) !== dealerIdx) { couldWin = true; how = `闲家${leadSeat}改领 ${mv.map((c) => nm(c)).join('')}`; break; }
      }
    } else {
      // 真人领出：按真人实际会领的牌无从得知（快照时真人还没出），用 AI 代理庄家的领出近似
      for (let seat = 0; seat < 4 && !couldWin; seat++) {
        if (seat === dealerIdx) continue;
        // 该座位在末墩的出牌位置：枚举其合法跟牌，其余照 AI
        let s2 = s0, guard2 = 0, replaced = false, ok = true;
        while (s2.phase === 'PLAYING' && guard2++ < 50) {
          const s = s2.turnIdx;
          let cards;
          if (s === seat && !replaced) {
            const moves = legalMoves(s2, s);
            let found = null;
            for (const mv of moves) {
              const s3 = transition(s2, { type: 'PLAY', playerIdx: s, cards: mv });
              if (playOutLast(s3) !== dealerIdx) { found = mv; break; }
            }
            if (!found) { ok = false; break; }
            cards = found; replaced = true;
          } else cards = ai.decidePlay(s2, s, null);
          s2 = transition(s2, { type: 'PLAY', playerIdx: s, cards });
        }
        if (ok && replaced && s2.completedTricks[s2.completedTricks.length - 1].winnerIdx !== dealerIdx) { couldWin = true; how = `闲家${seat}改跟牌`; }
      }
    }
  }
  // 公开可判断的特征
  const attackers = [0, 1, 2, 3].filter((s) => s !== dealerIdx);
  const leadIsTrump = leadCombo.isTrump, leadStr = Math.max(...actualLead.map((c) => strengthInDomain(c, ti)));
  const anyAttackerBeats = attackers.some((s) => s0.players[s].hand.some((c) => domainOf(c, ti) === 'TRUMP' && strengthInDomain(c, ti) > leadStr));
  const dealerTrumps = s0.players[dealerIdx].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length;
  const attackerTrumps = attackers.map((s) => s0.players[s].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length);
  const final = playOutLast(s0);
  rows.push({ f, contract: s0.contractScore, bottomPts, leadSeat, dealerLeads: leadSeat === dealerIdx, leadTrump: leadIsTrump, leadType: leadCombo.type, leadN: actualLead.length,
    dealerWon: actualDealerWon, couldWin, how, leadIsTrump, anyAttackerBeats, dealerTrumps, attackerTrumps,
    hands: s0.players.map((p) => p.hand.map((c) => c.id)), trump: ti.trumpSuit, dealerIdx });
}
const N = rows.length;
const mean = (rs, f) => (rs.reduce((a, r) => a + f(r), 0) / Math.max(1, rs.length)).toFixed(1);
console.log(`真人当庄：${N} 局走到末墩（当前 AI 闲家重打）`);
const lost = rows.filter((r) => r.dealerWon), kept = rows.filter((r) => !r.dealerWon);
console.log(`  真人拿底 ${lost.length} 局（底分均 ${mean(lost, (r) => r.bottomPts)}），AI 闲家抢到末墩 ${kept.length} 局`);
console.log(`  真人拿底的 ${lost.length} 局里，事后口径「换一种末墩打法闲家本可赢」${lost.filter((r) => r.couldWin).length} 局`);
const T = {};
for (const r of rows) {
  const k = `${r.dealerLeads ? '真人庄领' : 'AI闲家领'} · ${r.leadTrump ? '主' : '副'}${r.leadType}${r.leadN > 1 ? '×' + r.leadN : ''}`;
  const o = T[k] = T[k] || { n: 0, won: 0, could: 0, bot: 0 };
  o.n++; if (r.dealerWon) o.won++; if (r.dealerWon && r.couldWin) o.could++; o.bot += r.bottomPts;
}
console.log('\n末墩领出 × 牌型 → 局数 / 真人拿底率 / 其中本可赢 / 底分均');
for (const [k, o] of Object.entries(T).sort((a, b) => b[1].n - a[1].n)) console.log(`  ${k.padEnd(20)} ${String(o.n).padStart(3)} 局  真人拿底 ${(100 * o.won / o.n).toFixed(0).padStart(3)}%  本可赢 ${o.could}  底分均 ${(o.bot / o.n).toFixed(1)}`);
console.log('\n「本可赢却丢了」的局（事后口径）：');
const SYM2 = { S: '♠', H: '♥', C: '♣', D: '♦' };
const show = (ids) => ids.map((id) => (id[1] === 'J' ? (id.slice(2) === 'BJ' ? '大' : '小') : SYM2[id[1]] + id.slice(2))).join(' ');
for (const r of lost.filter((r) => r.couldWin)) console.log(`  ${r.f.slice(0, 10)} 主=${r.trump} 底${r.bottomPts} ${r.dealerLeads ? '庄领' : '闲' + r.leadSeat + '领'} | 庄[${show(r.hands[r.dealerIdx])}] 闲[${attackersOf(r).map((s) => show(r.hands[s])).join(' | ')}] → ${r.how}`);
function attackersOf(r) { return [0, 1, 2, 3].filter((s) => s !== r.dealerIdx); }
const dumpIdx = process.argv.indexOf('--dump');
if (dumpIdx > 0) fs.writeFileSync(process.argv[dumpIdx + 1], JSON.stringify(rows));
