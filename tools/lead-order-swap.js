/**
 * tools/lead-order-swap.js —— 领出「换序」反事实实验（量「哪手牌先出后出」对得分的影响）。
 *
 * 对全 AI 自对弈的每一局：记下每次领出前的局面快照；对同一玩家相邻的两次领出 A、B
 * （两次领出不共用牌），从 A 之前的快照重打——强制先领 B、该玩家下一次领出时强制领 A，
 * 其余全部自由对局到底——与原局比较庄家终局分。gain = 领出者视角的对调增益
 * （庄家行取 Δ庄分，闲家行取 −Δ庄分）：gain > 0 ⇔「B 先 A 后」更好，gain < 0 ⇔ 原顺序更好。
 * 自检：原样重放（A=A、B=B）必须与原局逐分一致（状态不可变、策略无跨手记忆）。
 *
 * 只回答「相邻两次领出的先后」；不评价叫牌，不涉及跟牌/垫牌的顺序。
 *
 * 用法：
 *   node tools/lead-order-swap.js [--games 400] [--start 1] [--workers 5]
 */
'use strict';

const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const { createConfig } = require('../miniprogram/engine/config');
const { createInitialState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { createRng } = require('../miniprogram/utils/random');
const { validatePlay } = require('../miniprogram/engine/validate');
const { scoreBidOptions } = require('../miniprogram/engine/bid');
const { pointsOf, parseCombo, strengthInDomain, domainOf } = require('../miniprogram/engine/combo');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');

const cfg = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const isLeadSt = (st) => !st.currentTrick || !st.currentTrick.plays.length;

/** sure：其余三家手里没有同域更大的牌（对子只看能成对的更大牌）；副牌仍可能被将吃 */
function label(st, seat, cards) {
  const ti = st.trumpInfo;
  const co = parseCombo(cards, ti, cfg);
  const hand = st.players[seat].hand;
  const mine = cards.map((c) => strengthInDomain(c, ti));
  const dom = co ? co.suit : null;
  const others = [];
  st.players.forEach((p, i) => {
    if (i !== seat) p.hand.forEach((c) => { if (domainOf(c, ti) === dom) others.push(strengthInDomain(c, ti)); });
  });
  const hi = others.filter((s) => s > Math.min(...mine));
  const byS = {};
  hi.forEach((s) => { byS[s] = (byS[s] || 0) + 1; });
  const sure = !!co && (co.type === 'pair' ? !Object.values(byS).some((n) => n >= 2) : hi.length === 0);
  const rank = co && co.type === 'single' ? cards[0].rank : '';
  return { trump: !!(co && co.isTrump), type: co ? co.type : 'mixed', pts: pointsOf(cards, cfg), sure, rank,
    str: Math.max(...mine), hand: hand.length,
    domLen: hand.filter((c) => domainOf(c, ti) === dom).length,
    ids: cards.map((c) => c.id) };
}

/** 打完整局，记下每次领出前的快照 */
function record(seed) {
  const ai = new GreedyStrategy('normal');
  let st = createInitialState(cfg, null, createRng(seed)), guard = 0, deals = 0;
  const rec = { seed, leads: [], snaps: {}, tricks: [] };
  while (st.phase !== 'SCORING' && guard++ < 9000) {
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
      if (isLeadSt(st)) {
        const no = st.completedTricks.length + 1;
        rec.snaps[no] = st;
        rec.leads.push(Object.assign({ no, seat }, label(st, seat, cards)));
      }
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
      if (!st.currentTrick) {
        const c = st.completedTricks[st.completedTricks.length - 1];
        rec.tricks.push({ winner: c.winnerIdx, points: c.points });
      }
      continue;
    }
    throw new Error('phase ' + st.phase);
  }
  rec.dealerPts = st.lastSettle.dealerPoints;
  rec.bottomWon = rec.tricks[rec.tricks.length - 1].winner === rec.dealerIdx;
  return rec;
}

/** 从快照重打：seat 首次领出强制 idsA，其后 seat 的下一次领出强制 idsB（不合法即判无效） */
function runFrom(st0, seat, idsA, idsB) {
  let st = st0, guard = 0, forcedA = false, forcedB = false, noB = -1;
  const ai = new GreedyStrategy('normal');
  while (st.phase !== 'SCORING' && guard++ < 9000) {
    if (st.phase !== 'PLAYING') return { invalid: true };
    const s = st.turnIdx;
    let cards = null;
    if (s === seat && isLeadSt(st)) {
      const want = forcedA ? (forcedB ? null : idsB) : idsA;
      if (want) {
        const byId = new Map(st.players[s].hand.map((c) => [c.id, c]));
        const cs = want.map((id) => byId.get(id));
        if (!cs.every(Boolean) || !validatePlay(st, s, cs).ok) return { invalid: true };
        cards = cs;
        if (forcedA) { forcedB = true; noB = st.completedTricks.length + 1; } else forcedA = true;
      }
    }
    if (!cards) cards = ai.decidePlay(st, s, null);
    if (!validatePlay(st, s, cards).ok) throw new Error('illegal');
    st = transition(st, { type: 'PLAY', playerIdx: s, cards, ts: 0 });
  }
  if (st.phase !== 'SCORING') return { invalid: true };
  const last = st.completedTricks[st.completedTricks.length - 1];
  return { dealerPts: st.lastSettle.dealerPoints, noB, bottomWon: last.winnerIdx === st0.dealerIdx };
}

function runRange(start, count) {
  const rows = []; const tally = { pairs: 0, invalid: 0, noopChecked: 0, noopMismatch: 0 };
  for (let seed = start; seed < start + count; seed++) {
    const rec = record(seed);
    for (let i = 0; i + 1 < rec.leads.length; i++) {
      const a = rec.leads[i], b = rec.leads[i + 1];
      if (a.seat !== b.seat || a.ids.some((id) => b.ids.includes(id))) continue;
      const swap = runFrom(rec.snaps[a.no], a.seat, b.ids, a.ids);
      tally.pairs++;
      if (swap.invalid) { tally.invalid++; continue; }
      if (i < 2) {
        const noop = runFrom(rec.snaps[a.no], a.seat, a.ids, b.ids);
        tally.noopChecked++;
        if (noop.invalid || noop.dealerPts !== rec.dealerPts || noop.bottomWon !== rec.bottomWon) tally.noopMismatch++;
      }
      const won = (t) => { const x = rec.tricks[t - 1]; return x ? (rec.dealerIdx === a.seat ? x.winner === a.seat : x.winner !== rec.dealerIdx) : null; };
      rows.push({ seed, role: a.seat === rec.dealerIdx ? 'D' : 'A', t1: a.no, t2: b.no, noB: swap.noB, a, b,
        winA: won(a.no), winB: won(b.no), d: swap.dealerPts - rec.dealerPts,
        win0: rec.dealerPts >= rec.contract, win1: swap.dealerPts >= rec.contract, bw0: rec.bottomWon, bw1: swap.bottomWon });
    }
  }
  return { rows, tally };
}

// ---------------- 汇总 ----------------
const coarse = (x) => {
  if (x.trump) {
    if (x.type === 'pair') return '主对';
    if (x.type !== 'single') return '主甩';
    return x.rank === 'BJ' ? '大王' : x.rank === 'RJ' ? '小王' : x.rank === '2' ? '主2' : ['A', 'K', 'Q'].includes(x.rank) ? `主${x.rank}` : '小主单';
  }
  if (x.type === 'pair') return '副对';
  if (x.type !== 'single') return '副甩';
  return x.rank === 'A' ? '副A' : ['K', 'Q'].includes(x.rank) ? `副${x.rank}` : ['10', '5'].includes(x.rank) ? '副分单' : '副小单';
};
const phase = (x) => (x.hand >= 16 ? '前段 ≥16张' : x.hand >= 9 ? '中段 9-15张' : '后段 ≤8张');

function stat(rs) {
  const n = rs.length; if (!n) return null;
  const m = rs.reduce((a, r) => a + r.gain, 0) / n;
  const sd = Math.sqrt(rs.reduce((a, r) => a + (r.gain - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, m, se: sd / Math.sqrt(n), pos: rs.filter((r) => r.gain > 0).length, neg: rs.filter((r) => r.gain < 0).length,
    flip: rs.reduce((a, r) => a + r.flip, 0), bflip: rs.reduce((a, r) => a + r.bflip, 0), noB: rs.filter((r) => r.noB < 0).length };
}
function show(title, rows, keyFn, minN) {
  const g = new Map();
  for (const r of rows) { const k = keyFn(r); if (!k) continue; if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
  console.log(`\n【${title}】`);
  const es = [...g.entries()].map(([k, rs]) => [k, stat(rs)]).filter((e) => e[1].n >= minN);
  es.sort((a, b) => Math.abs(b[1].m) * Math.sqrt(b[1].n) - Math.abs(a[1].m) * Math.sqrt(a[1].n));
  for (const [k, s] of es.slice(0, 18)) console.log(line(k, s));
  const all = stat(rows);
  if (all) console.log(line('（合计）', all));
}
const line = (k, s) => `${String(k).padEnd(22)} ${String(s.n).padStart(5)}  ${s.m.toFixed(2).padStart(7)} ±${s.se.toFixed(2).padStart(5)}   +${String(s.pos).padStart(4)}/-${String(s.neg).padStart(4)}   成庄翻转净 ${String(s.flip).padStart(3)}   拿底翻转净 ${String(s.bflip).padStart(3)}   B未再领出 ${s.noB}`;

function summarize(rows) {
  for (const r of rows) {
    r.gain = r.role === 'D' ? r.d : -r.d;
    r.flip = r.role === 'D' ? Number(r.win1) - Number(r.win0) : Number(r.win0) - Number(r.win1);
    r.bflip = r.role === 'D' ? Number(r.bw1) - Number(r.bw0) : Number(r.bw0) - Number(r.bw1);
  }
  for (const role of ['D', 'A']) {
    const rs = rows.filter((r) => r.role === role);
    const nz = rs.filter((r) => r.d !== 0);
    const nm = role === 'D' ? '庄家' : '闲家';
    const abs = nz.length ? nz.reduce((a, r) => a + Math.abs(r.d), 0) / nz.length : 0;
    console.log(`\n========== ${nm}领出：${rs.length} 对换序，${(100 * nz.length / Math.max(1, rs.length)).toFixed(1)}% 改变结果，改变时平均 |Δ庄分| ${abs.toFixed(1)} ==========`);
    console.log('（gain>0：对调即「B 先 A 后」对领出者更好；gain<0：原顺序更好）');
    show(`${nm} 粗类 A(先)→B(后)`, rs, (r) => `${coarse(r.a)} → ${coarse(r.b)}`, 15);
    show(`${nm} 必赢关系`, rs, (r) => `${r.a.sure ? '必赢' : '非必赢'}A → ${r.b.sure ? '必赢' : '非必赢'}B`, 1);
    show(`${nm} 主副关系`, rs, (r) => `${r.a.trump ? '主' : '副'}A → ${r.b.trump ? '主' : '副'}B`, 1);
    show(`${nm} 带分关系`, rs, (r) => `${r.a.pts ? '带分' : '0分'}A → ${r.b.pts ? '带分' : '0分'}B`, 1);
    show(`${nm} 阶段（A 领出时手牌数）`, rs, (r) => phase(r.a), 1);
    show(`${nm} 原局两次领出的输赢`, rs, (r) => `A${r.winA ? '赢' : '输'} B${r.winB ? '赢' : '输'}`, 1);
    show(`${nm} 副牌单张 大小/长短（原顺序 A 先）`, rs, (r) => (!r.a.trump && !r.b.trump && r.a.type === 'single' && r.b.type === 'single')
      ? (r.a.str > r.b.str ? '大牌先/小牌后' : r.a.str < r.b.str ? '小牌先/大牌后' : null) : null, 1);
    show(`${nm} 副牌单张 长短门（原顺序 A 先）`, rs, (r) => (!r.a.trump && !r.b.trump && r.a.type === 'single' && r.b.type === 'single')
      ? (r.a.domLen > r.b.domLen ? '长门先/短门后' : r.a.domLen < r.b.domLen ? '短门先/长门后' : null) : null, 1);
  }
}

if (!isMainThread) {
  parentPort.postMessage(runRange(workerData.start, workerData.count));
} else {
  const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
  const games = get('--games', 400), start = get('--start', 1), workers = get('--workers', 5);
  const t0 = Date.now(); const rows = []; const tally = { pairs: 0, invalid: 0, noopChecked: 0, noopMismatch: 0 };
  let live = 0, next = start;
  const spawn = () => {
    const count = Math.max(1, Math.ceil((start + games - next) / Math.max(1, workers - live)));
    const w = new Worker(__filename, { workerData: { start: next, count } });
    next += count; live++;
    w.on('message', (res) => { rows.push(...res.rows); for (const k of Object.keys(tally)) tally[k] += res.tally[k]; });
    w.on('exit', () => { live--; if (next < start + games) spawn(); else if (live === 0) { console.log(`换序 ${tally.pairs} 对，无效 ${tally.invalid}，有效 ${rows.length}；原样重放自检 ${tally.noopChecked} 次、偏差 ${tally.noopMismatch} 次；耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`); summarize(rows); } });
  };
  for (let i = 0; i < workers; i++) if (next < start + games) spawn();
}
