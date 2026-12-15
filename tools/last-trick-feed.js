/**
 * tools/last-trick-feed.js —— 「末墩烂分」反事实：闲家在最后一墩才出、且被庄家吃掉的分牌，
 * 如果在此前的一次跟牌场合提前出掉（与那次出的白牌对调），终局分变化多少。
 *
 * 对每一局：找到闲家在末墩出的分牌 X（该墩庄家赢）。对该玩家此前最近的一次「同类跟牌场合」
 * （同门跟单 / 缺门将吃 / 缺门垫牌；所出为不带分或带分更少的牌 Y，且 X 在该场合合法），
 * 从那次场合之前的快照重打：那次场合强制出 X，末墩该玩家原出 X 的位置改出 Y（不合法则放弃），
 * 其余自由对局到底。Δ = 重打后的庄分 − 原庄分（负数 = 提前喂分对闲家有利）。
 *
 * 用法：node tools/last-trick-feed.js [--games 400] [--start 1] [--workers 5] [--dump <json>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const { createConfig } = require('../miniprogram/engine/config');
const { createInitialState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { createRng } = require('../miniprogram/utils/random');
const { validatePlay } = require('../miniprogram/engine/validate');
const { scoreBidOptions } = require('../miniprogram/engine/bid');
const { domainOf } = require('../miniprogram/engine/combo');
const { pointValue } = require('../miniprogram/engine/card');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');

const cfg = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const isLeadSt = (st) => !st.currentTrick || !st.currentTrick.plays.length;

/** 单张领出下的跟牌场合（与 follow-order-swap 同口径） */
function occasion(st, seat) {
  const trick = st.currentTrick;
  if (!trick || !trick.plays.length || !trick.leadCombo || trick.leadCombo.n !== 1) return null;
  const lead = trick.leadCombo, ti = st.trumpInfo;
  return { dom: lead.isTrump ? 'TRUMP' : lead.suit, mustFollow: st.players[seat].hand.some((c) => domainOf(c, ti) === (lead.isTrump ? 'TRUMP' : lead.suit)) };
}
function kindOf(occ, card, ti) {
  if (occ.mustFollow) return { kind: 'follow', suit: occ.dom };
  return { kind: domainOf(card, ti) === 'TRUMP' ? 'ruff' : 'discard', suit: occ.dom };
}

function record(seed) {
  const ai = new GreedyStrategy('normal');
  let st = createInitialState(cfg, null, createRng(seed)), deals = 0;
  const rec = { seed, plays: [], snaps: [], tricks: [] };
  while (st.phase !== 'SCORING') {
    if (st.phase === 'INIT_DEAL') { st = transition(st, { type: 'DEAL', rng: createRng(seed * 13 + deals + 1) }); deals++; continue; }
    if (st.phase === 'BIDDING') {
      const seat = st.turnIdx, s = ai.decideScoreBid(st, seat, scoreBidOptions(st, seat, cfg), null);
      st = transition(st, s === null ? { type: 'PASS_BID', playerIdx: seat, ts: 0 } : { type: 'SCORE_BID', playerIdx: seat, score: s, ts: 0 });
      continue;
    }
    if (st.phase === 'CHOOSE_TRUMP') { const d = st.dealerIdx; st = transition(st, { type: 'CHOOSE_TRUMP', playerIdx: d, suit: ai.decideTrumpSuit(st, d), ts: 0 }); continue; }
    if (st.phase === 'BURYING') {
      const d = st.dealerIdx;
      st = transition(st, { type: 'BURY', playerIdx: d, cards: ai.decideBury(st, d, null), ts: 0 });
      rec.dealerIdx = d; rec.contract = st.contractScore;
      continue;
    }
    if (st.phase === 'PLAYING') {
      const seat = st.turnIdx, cards = ai.decidePlay(st, seat, null);
      if (!validatePlay(st, seat, cards).ok) throw new Error('illegal');
      rec.plays.push({ seat, st, cards: cards.map((c) => c.id), trickNo: st.completedTricks.length + 1, lead: isLeadSt(st) });
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
      if (!st.currentTrick) { const c = st.completedTricks[st.completedTricks.length - 1]; rec.tricks.push({ winner: c.winnerIdx, points: c.points }); }
      continue;
    }
    throw new Error('phase ' + st.phase);
  }
  rec.dealerPts = st.lastSettle.dealerPoints;
  return rec;
}

/** 从快照重打：第 firstIdx 步（plays 下标）强制出 firstId；到原局第 lastIdx 步（若该玩家在该步轮到出牌）强制出 lastId */
function runFrom(rec, firstIdx, seat, firstId, lastIdx, lastId) {
  let st = rec.plays[firstIdx].st, guard = 0, forcedFirst = false, forcedLast = false;
  const ai = new GreedyStrategy('normal');
  while (st.phase !== 'SCORING' && guard++ < 9000) {
    const s = st.turnIdx;
    let cards = null;
    if (s === seat) {
      if (!forcedFirst && st === rec.plays[firstIdx].st) {
        cards = [st.players[s].hand.find((c) => c.id === firstId)];
        if (!cards[0] || !validatePlay(st, s, cards).ok) return null;
        forcedFirst = true;
      } else if (!forcedLast && st === rec.plays[lastIdx].st) {
        // 原局此处该玩家出的是分牌；重放中手牌已变（少了 firstId、多了原白牌），改出该白牌
        cards = st.players[s].hand.filter((c) => rec.plays[lastIdx].cards.includes(c.id) || c.id === lastId);
        if (!cards.length || !validatePlay(st, s, cards).ok) return null;
        forcedLast = true;
      }
    }
    if (!cards) cards = ai.decidePlay(st, s, null);
    if (!validatePlay(st, s, cards).ok) throw new Error('illegal');
    st = transition(st, { type: 'PLAY', playerIdx: s, cards, ts: 0 });
  }
  return st.phase === 'SCORING' ? st.lastSettle.dealerPoints : null;
}

function runRange(start, count) {
  const rows = [];
  for (let seed = start; seed < start + count; seed++) {
    const rec = record(seed);
    const nT = rec.tricks.length, d = rec.dealerIdx;
    if (rec.tricks[nT - 1].winner !== d) continue; // 末墩闲家赢：分牌已落袋
    for (const last of rec.plays.filter((p) => p.trickNo === nT && p.seat !== d && p.cards.length === 1 && pointValue({ rank: p.cards[0].slice(2) }, cfg) > 0)) {
      const seat = last.seat, x = last.cards[0], lastIdx = rec.plays.indexOf(last);
      // 此前最近的一次同玩家、单张、跟牌场合（非领出）
      let pick = null;
      for (let i = lastIdx - 1; i >= 0 && !pick; i--) {
        const p = rec.plays[i];
        if (p.seat !== seat || p.lead || p.cards.length !== 1) continue;
        const occ = occasion(p.st, seat);
        if (!occ) continue;
        const y = p.cards[0];
        const xv = pointValue({ rank: x.slice(2) }, cfg), yv = pointValue({ rank: y.slice(2) }, cfg);
        if (yv >= xv) continue;
        const xCard = p.st.players[seat].hand.find((c) => c.id === x);
        if (!xCard || !validatePlay(p.st, seat, [xCard]).ok) continue;
        const k = kindOf(occ, xCard, p.st.trumpInfo), kLast = occasion(last.st, seat);
        if (kLast && kindOf(kLast, last.st.players[seat].hand.find((c) => c.id === x), last.st.trumpInfo).kind !== k.kind) continue;
        pick = { i, y, yv, xv, kind: k.kind, occ: k };
      }
      if (!pick) continue;
      const dp = runFrom(rec, pick.i, seat, x, lastIdx, pick.y);
      if (dp === null) continue;
      rows.push({ seed, gap: lastIdx - pick.i, gapTricks: last.trickNo - rec.plays[pick.i].trickNo, kind: pick.kind, xv: pick.xv, yv: pick.yv,
        d: dp - rec.dealerPts, made0: rec.dealerPts >= rec.contract, made1: dp >= rec.contract, bottom0: true, bottom1: true });
    }
  }
  return rows;
}

if (!isMainThread) {
  parentPort.postMessage(runRange(workerData.start, workerData.count));
} else {
  const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const games = Number(get('--games', 400)), start = Number(get('--start', 1)), workers = Number(get('--workers', 5)), dump = get('--dump', null);
  const t0 = Date.now(); const rows = [];
  let live = 0, next = start;
  const finish = () => {
    const stat = (rs) => { const n = rs.length; if (!n) return '   —'; const m = rs.reduce((a, r) => a + r.d, 0) / n; const sd = Math.sqrt(rs.reduce((a, r) => a + (r.d - m) ** 2, 0) / Math.max(1, n - 1)); return `${String(n).padStart(5)}  Δ庄分 ${m.toFixed(2).padStart(7)} ±${(sd / Math.sqrt(n)).toFixed(2).padStart(5)}   提前喂更优 ${rs.filter((r) => r.d < 0).length} / 更差 ${rs.filter((r) => r.d > 0).length}   成庄翻转净 ${rs.reduce((a, r) => a + Number(r.made1) - Number(r.made0), 0)}`; };
    console.log(`末墩烂分反事实：${rows.length} 例（${games} 局，场均 ${(rows.length / games).toFixed(2)} 例），耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    console.log('Δ庄分 = 提前喂分后的庄分 − 原庄分；负数 = 提前喂分对闲家有利');
    console.log(`  全部          ${stat(rows)}`);
    for (const k of ['follow', 'ruff', 'discard']) console.log(`  ${k.padEnd(12)} ${stat(rows.filter((r) => r.kind === k))}`);
    for (const [a, b] of [[1, 4], [5, 10], [11, 20], [21, 60]]) { const rs = rows.filter((r) => r.gap >= a && r.gap <= b); if (rs.length) console.log(`  间隔 ${String(a + '-' + b).padEnd(8)} ${stat(rs)}`); }
    for (const v of [5, 10]) console.log(`  分牌 ${v}      ${stat(rows.filter((r) => r.xv === v))}`);
    if (dump) fs.writeFileSync(dump, JSON.stringify(rows));
  };
  const spawn = () => {
    const count = Math.max(1, Math.round((start + games - next) / Math.max(1, workers - live)));
    const w = new Worker(__filename, { workerData: { start: next, count } });
    next += count; live++;
    w.on('message', (res) => rows.push(...res));
    w.on('error', (e) => { console.error('worker error', e); process.exitCode = 1; });
    w.on('exit', () => { live--; if (next < start + games) spawn(); else if (live === 0) finish(); });
  };
  for (let i = 0; i < workers; i++) if (next < start + games) spawn();
}
