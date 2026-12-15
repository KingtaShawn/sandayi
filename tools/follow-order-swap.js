/**
 * tools/follow-order-swap.js —— 跟牌/垫牌「同类相邻两次出牌换序」反事实实验。
 *
 * 换序实验（lead-order-swap.js）只覆盖领出；本工具覆盖跟牌：对全 AI 自对弈每一局，
 * 记下每次「单张领出下的跟牌场合」——必须跟门（follow，按门分）、缺门将吃（ruff）、
 * 缺门垫牌（discard）。对同一玩家相邻两次同类场合所出的牌 A、B，从 A 之前的快照重打：
 * 第一次场合强制出 B，其后该玩家下一次同类场合强制出 A，其余自由对局到底，与原局比较
 * 庄家终局分。gain = 出牌者视角的对调增益（庄家行取 Δ庄分，闲家行取 −Δ庄分）：
 * gain > 0 ⇔「B 先 A 后」更好，gain < 0 ⇔ 原顺序更好。
 * 缺门场合的「将吃/垫牌」由策略自己的选择决定——只有策略自己也会做同类出牌时才替换，
 * 因此原样重放（A=A、B=B）必然与原局逐分一致（自检）。
 *
 * 用法：
 *   node tools/follow-order-swap.js [--games 200] [--start 1] [--workers 5] [--impact]
 *     --impact  只重放「有关联影响」的换序：A 或 B 赢下所在墩，或带分（大幅减少重放量）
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
const { strengthInDomain, domainOf } = require('../miniprogram/engine/combo');
const { pointValue } = require('../miniprogram/engine/card');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');

const cfg = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const isLeadSt = (st) => !st.currentTrick || !st.currentTrick.plays.length;

/** 单张领出下的跟牌场合：mustFollow=必须跟门；否则缺门（将吃还是垫牌由实际出牌决定） */
function occasion(st, seat) {
  const trick = st.currentTrick;
  if (!trick || !trick.plays.length || !trick.leadCombo || trick.leadCombo.n !== 1) return null;
  const lead = trick.leadCombo, ti = st.trumpInfo;
  const dom = lead.isTrump ? 'TRUMP' : lead.suit;
  return { dom, mustFollow: st.players[seat].hand.some((c) => domainOf(c, ti) === dom) };
}
function classify(st, seat, cards) {
  const occ = occasion(st, seat);
  if (!occ || cards.length !== 1) return null;
  const trump = domainOf(cards[0], st.trumpInfo) === 'TRUMP';
  if (occ.mustFollow) return { kind: 'follow', suit: occ.dom };
  return { kind: trump ? 'ruff' : 'discard', suit: occ.dom };
}

function record(seed) {
  const ai = new GreedyStrategy('normal');
  let st = createInitialState(cfg, null, createRng(seed)), deals = 0;
  const rec = { seed, occ: [], snaps: [], tricks: [], dealerIdx: -1, contract: 0 };
  while (st.phase !== 'SCORING') {
    if (st.phase === 'INIT_DEAL') { st = transition(st, { type: 'DEAL', rng: createRng(seed * 13 + deals + 1) }); deals++; continue; }
    if (st.phase === 'BIDDING') {
      const seat = st.turnIdx, s = ai.decideScoreBid(st, seat, scoreBidOptions(st, seat, cfg), null);
      st = transition(st, s === null ? { type: 'PASS_BID', playerIdx: seat, ts: 0 }
        : { type: 'SCORE_BID', playerIdx: seat, score: s, ts: 0 });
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
      if (!isLeadSt(st)) {
        const k = classify(st, seat, cards);
        if (k) {
          rec.snaps[rec.occ.length] = st;
          rec.occ.push({ seat, kind: k.kind, suit: k.suit, id: cards[0].id, str: strengthInDomain(cards[0], st.trumpInfo),
            pts: pointValue(cards[0], cfg), hand: st.players[seat].hand.length, trickNo: st.completedTricks.length + 1 });
        }
      }
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
      if (!st.currentTrick) {
        const c = st.completedTricks[st.completedTricks.length - 1];
        rec.tricks.push({ winner: c.winnerIdx, points: c.points });
        for (const o of rec.occ) if (o.trickNo === rec.tricks.length && o.won === undefined) o.won = c.winnerIdx === o.seat;
      }
      continue;
    }
    throw new Error('phase ' + st.phase);
  }
  rec.dealerPts = st.lastSettle.dealerPoints;
  rec.bottomWon = rec.tricks[rec.tricks.length - 1].winner === rec.dealerIdx;
  return rec;
}

/** 从快照重打：同类场合先强制出 idFirst，其后该 seat 的下一次同类场合强制出 idSecond */
function runFrom(st0, seat, kind, suit, idFirst, idSecond) {
  let st = st0, guard = 0, forcedFirst = false, forcedSecond = false;
  const ai = new GreedyStrategy('normal');
  while (st.phase !== 'SCORING' && guard++ < 9000) {
    if (st.phase !== 'PLAYING') return { invalid: true };
    const s = st.turnIdx;
    let cards = null;
    if (s === seat) {
      const occ = occasion(st, s);
      const want = forcedFirst ? (forcedSecond ? null : idSecond) : idFirst;
      if (occ && want) {
        const card = st.players[s].hand.find((c) => c.id === want);
        if (!card) return { invalid: true };
        const cs = [card];
        if (occ.mustFollow) {
          if (!validatePlay(st, s, cs).ok) return { invalid: true };
          cards = cs;
        } else {
          const own = ai.decidePlay(st, s, null);
          const k = classify(st, s, own);
          cards = k && k.kind === kind && validatePlay(st, s, cs).ok ? cs : own;
        }
        if (cards[0].id === want) { if (forcedFirst) forcedSecond = true; else forcedFirst = true; }
      }
    }
    if (!cards) cards = ai.decidePlay(st, s, null);
    if (!validatePlay(st, s, cards).ok) throw new Error('illegal');
    st = transition(st, { type: 'PLAY', playerIdx: s, cards, ts: 0 });
  }
  if (st.phase !== 'SCORING') return { invalid: true };
  const last = st.completedTricks[st.completedTricks.length - 1];
  return { dealerPts: st.lastSettle.dealerPoints, bottomWon: last.winnerIdx === st0.dealerIdx };
}

function runRange(start, count, impact) {
  const rows = []; const tally = { pairs: 0, invalid: 0, noopChecked: 0, noopMismatch: 0 };
  const bySeat = new Map();
  for (let seed = start; seed < start + count; seed++) {
    const rec = record(seed);
    bySeat.clear();
    for (let i = 0; i < rec.occ.length; i++) {
      const o = rec.occ[i];
      const key = `${o.kind}:${o.suit}`;
      const prev = bySeat.get(o.seat);
      if (prev && prev.key === key && prev.idx !== undefined) {
        const a = rec.occ[prev.idx], b = o;
        if (a.id !== b.id && (!impact || a.won || b.won || a.pts || b.pts)) {
          const swap = runFrom(rec.snaps[prev.idx], a.seat, a.kind, a.suit, b.id, a.id);
          tally.pairs++;
          if (swap.invalid) { tally.invalid++; } else {
            if (prev.counted < 2) {
              const noop = runFrom(rec.snaps[prev.idx], a.seat, a.kind, a.suit, a.id, b.id);
              tally.noopChecked++;
              if (noop.invalid || noop.dealerPts !== rec.dealerPts || noop.bottomWon !== rec.bottomWon) tally.noopMismatch++;
            }
            rows.push({ seed, role: a.seat === rec.dealerIdx ? 'D' : 'A', kind: a.kind, suit: a.suit, t1: a.trickNo, t2: b.trickNo,
              a, b, d: swap.dealerPts - rec.dealerPts, win0: rec.dealerPts >= rec.contract, win1: swap.dealerPts >= rec.contract,
              bw0: rec.bottomWon, bw1: swap.bottomWon, contract: rec.contract });
            prev.counted = (prev.counted || 0) + 1;
          }
        }
      }
      bySeat.set(o.seat, { key, idx: i, counted: prev && prev.key === key ? prev.counted : 0 });
    }
  }
  return { rows, tally };
}

// ---------------- 汇总 ----------------
const phase = (x) => (x.hand >= 16 ? '前段 ≥16张' : x.hand >= 9 ? '中段 9-15张' : '后段 ≤8张');
function stat(rs) {
  const n = rs.length; if (!n) return null;
  const m = rs.reduce((a, r) => a + r.gain, 0) / n;
  const sd = Math.sqrt(rs.reduce((a, r) => a + (r.gain - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, m, se: sd / Math.sqrt(n), pos: rs.filter((r) => r.gain > 0).length, neg: rs.filter((r) => r.gain < 0).length,
    flip: rs.reduce((a, r) => a + r.flip, 0), bflip: rs.reduce((a, r) => a + r.bflip, 0) };
}
const line = (k, s) => `${String(k).padEnd(30)} ${String(s.n).padStart(5)}  ${s.m.toFixed(2).padStart(7)} ±${s.se.toFixed(2).padStart(5)}   +${String(s.pos).padStart(4)}/-${String(s.neg).padStart(4)}   成庄翻转净 ${String(s.flip).padStart(3)}   拿底翻转净 ${String(s.bflip).padStart(3)}`;
function show(title, rows, keyFn) {
  const g = new Map();
  for (const r of rows) { const k = keyFn(r); if (!k) continue; if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
  console.log(`\n【${title}】`);
  const es = [...g.entries()].map(([k, rs]) => [k, stat(rs)]).sort((a, b) => b[1].n - a[1].n);
  for (const [k, s] of es) console.log(line(k, s));
  const all = stat(rows);
  if (all) console.log(line('（合计）', all));
}
function summarize(rows) {
  for (const r of rows) {
    r.gain = r.role === 'D' ? r.d : -r.d;
    r.flip = r.role === 'D' ? Number(r.win1) - Number(r.win0) : Number(r.win0) - Number(r.win1);
    r.bflip = r.role === 'D' ? Number(r.bw1) - Number(r.bw0) : Number(r.bw0) - Number(r.bw1);
  }
  for (const role of ['D', 'A']) {
    const rs = rows.filter((r) => r.role === role);
    const nm = role === 'D' ? '庄家' : '闲家';
    const nz = rs.filter((r) => r.d !== 0);
    console.log(`\n========== ${nm}跟牌：${rs.length} 对换序，${(100 * nz.length / Math.max(1, rs.length)).toFixed(1)}% 改变结果 ==========`);
    console.log('（gain>0：对调即「B 先 A 后」对出牌者更好；gain<0：原顺序更好）');
    show(`${nm} 场合类型`, rs, (r) => (r.kind === 'follow' ? (r.suit === 'TRUMP' ? '主牌跟单' : '副牌跟单') : r.kind === 'ruff' ? '将吃' : '缺门垫牌'));
    for (const [label, f] of [['主牌跟单', (r) => r.kind === 'follow' && r.suit === 'TRUMP'], ['副牌跟单', (r) => r.kind === 'follow' && r.suit !== 'TRUMP'],
      ['将吃', (r) => r.kind === 'ruff'], ['缺门垫牌', (r) => r.kind === 'discard']]) {
      const sub = rs.filter((r) => f(r) && r.a.str !== r.b.str);
      if (sub.length < 5) continue;
      show(`${label}：大小先后（原顺序 A 先）`, sub, (r) => (r.a.str > r.b.str ? '大牌先/小牌后（对调=小牌先）' : '小牌先/大牌后（对调=大牌先）'));
      show(`${label}：输赢 × 大小先后（原顺序 A 先）`, sub, (r) => `A${r.a.won ? '赢' : '输'} B${r.b.won ? '赢' : '输'} · ${r.a.str > r.b.str ? '大牌先' : '小牌先'}`);
      show(`${label}：带分先后（原顺序 A 先）`, rs.filter((r) => f(r) && (r.a.pts > 0) !== (r.b.pts > 0)), (r) => (r.a.pts ? '带分先/白牌后（对调=白牌先）' : '白牌先/带分后（对调=带分先）'));
      show(`${label}：两次所在墩的输赢`, rs.filter((r) => f(r)), (r) => `A${r.a.won ? '赢' : '输'} B${r.b.won ? '赢' : '输'}`);
      show(`${label}：阶段（A 时手牌数）`, rs.filter((r) => f(r)), (r) => phase(r.a));
    }
  }
}

if (!isMainThread) {
  parentPort.postMessage(runRange(workerData.start, workerData.count, workerData.impact));
} else {
  const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const games = Number(get('--games', 200)), start = Number(get('--start', 1)), workers = Number(get('--workers', 5));
  const impact = process.argv.includes('--impact');
  const dump = get('--dump', null);
  const t0 = Date.now(); const rows = []; const tally = { pairs: 0, invalid: 0, noopChecked: 0, noopMismatch: 0 };
  let live = 0, next = start;
  const spawn = () => {
    const count = Math.max(1, Math.round((start + games - next) / Math.max(1, workers - live)));
    const w = new Worker(__filename, { workerData: { start: next, count, impact } });
    next += count; live++;
    w.on('message', (res) => { rows.push(...res.rows); for (const k of Object.keys(tally)) tally[k] += res.tally[k]; });
    w.on('error', (e) => { console.error('worker error', e); process.exitCode = 1; });
    w.on('exit', () => { live--; if (next < start + games) spawn(); else if (live === 0) { console.log(`跟牌换序 ${tally.pairs} 对，无效 ${tally.invalid}，有效 ${rows.length}；原样重放自检 ${tally.noopChecked} 次、偏差 ${tally.noopMismatch} 次；耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`); summarize(rows); if (dump) fs.writeFileSync(dump, JSON.stringify(rows)); } });
  };
  for (let i = 0; i < workers; i++) if (next < start + games) spawn();
}
