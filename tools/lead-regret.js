/**
 * tools/lead-regret.js —— 小手牌领出的「全替代重放」悔值测量（事后口径）。
 *
 * 对全 AI 自对弈的每一局、每一次手牌数在 [hmin, hmax] 的领出决策：枚举该决策的全部合法
 * 领出（与策略同一候选集：策略自己的公开视角 legalMoves，按 playKey 去重），从决策前的
 * 局面快照分别强制每种领出、其余全部自由对局到底，记录终局庄分。
 *   庄家视角悔值 = max(替代的庄分) − 实选庄分；闲家视角 = 实选庄分 − min(替代的庄分)。
 * 这是「实际牌局里换一种领出能多拿多少」的事后口径，含不可知的隐藏信息成分，只用来
 * 估计某个手牌区间的领出盲区价值上限，并看悔值是否集中在可识别的牌型上。
 *
 * 用法：
 *   node tools/lead-regret.js [--games 400] [--start 1] [--workers 5] [--hmin 3] [--hmax 5]
 *     [--role dealer|attacker|both] [--maxalts 12] [--dump <json 文件>]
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
const { validatePlay, legalMoves } = require('../miniprogram/engine/validate');
const { scoreBidOptions } = require('../miniprogram/engine/bid');
const { pointsOf, parseCombo, strengthInDomain, domainOf } = require('../miniprogram/engine/combo');
const { pointValue } = require('../miniprogram/engine/card');
const { playKey } = require('../miniprogram/ai/hand-plan');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');

const cfg = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const isLeadSt = (st) => !st.currentTrick || !st.currentTrick.plays.length;
const OPTS = workerData || {};
const HMIN = OPTS.hmin || 3, HMAX = OPTS.hmax || 5, ROLE = OPTS.role || 'dealer', MAXALTS = OPTS.maxalts || 12;

function feat(ai, st, seat, cards, ctx) {
  const ti = st.trumpInfo, co = parseCombo(cards, ti, cfg);
  const rank = co && co.type === 'single' ? cards[0].rank : '';
  return { key: playKey(cards), n: cards.length, type: co ? co.type : 'mixed', trump: !!(co && co.isTrump), pts: pointsOf(cards, cfg),
    sure: co ? ai._isSureCombo(co, ctx.di) : false, rank, str: Math.max(...cards.map((c) => strengthInDomain(c, ti))),
    pairBreak: co && co.type === 'single' && st.players[seat].hand.some((h) => h.id !== cards[0].id && h.suit === cards[0].suit && h.rank === cards[0].rank) };
}

/** 打完整局，记下符合条件的领出决策快照与候选 */
function record(seed, ai) {
  let st = createInitialState(cfg, null, createRng(seed)), deals = 0;
  const rec = { seed, decisions: [] };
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
      const h = st.players[seat].hand.length;
      const isDealer = seat === st.dealerIdx;
      if (isLeadSt(st) && h >= HMIN && h <= HMAX && (ROLE === 'both' || (ROLE === 'dealer') === isDealer)) {
        const ctx = ai._buildCtx(st, seat);
        const view = ai._playView(st, seat, ctx);
        const seen = new Map();
        for (const cs of legalMoves(view, seat)) { const f = feat(ai, st, seat, cs, ctx); if (!seen.has(f.key)) seen.set(f.key, { cards: cs.map((c) => c.id), f }); }
        const chosenKey = playKey(cards);
        if (seen.has(chosenKey) && seen.size > 1) {
          // 实选排在首位，保证截断候选时实选一定在其中
          const alts = [seen.get(chosenKey), ...[...seen.values()].filter((a) => a.f.key !== chosenKey)];
          // 局面上下文（均为出牌者可知）：已得分、底分、手里必赢牌数
          const dIdx = st.dealerIdx, ti = st.trumpInfo, hand = st.players[seat].hand;
          let mine = 0, theirs = 0;
          for (const t of st.completedTricks) {
            if (isDealer ? t.winnerIdx === dIdx : t.winnerIdx !== dIdx) mine += t.points; else theirs += t.points;
          }
          const ctxInfo = { mine, theirs, bp: (st.bottomCards || []).reduce((s, c) => s + pointValue(c, cfg), 0),
            trumps: hand.filter((c) => domainOf(c, ti) === 'TRUMP').length,
            sure: alts.filter((a) => a.f.sure).length, sureTrump: alts.filter((a) => a.f.sure && a.f.trump).length };
          rec.decisions.push({ seat, h, st, chosenKey, alts, ctxInfo, hand: hand.map((c) => c.id),
            trickNo: st.completedTricks.length + 1, leadWon: undefined });
        }
      }
      const trickNo = st.completedTricks.length + 1;
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
      if (!st.currentTrick) {
        const c = st.completedTricks[st.completedTricks.length - 1];
        for (const d of rec.decisions) if (d.trickNo === trickNo && d.leadWon === undefined) d.leadWon = c.winnerIdx === d.seat;
      }
      continue;
    }
    throw new Error('phase ' + st.phase);
  }
  rec.dealerPts = st.lastSettle.dealerPoints;
  return rec;
}

/** 从快照重放：强制 seat 领出 ids，其后自由对局到底 */
function runFrom(st0, seat, ids, ai) {
  let st = st0, guard = 0;
  while (st.phase !== 'SCORING' && guard++ < 9000) {
    if (st.phase !== 'PLAYING') return null;
    const s = st.turnIdx;
    let cards = null;
    if (s === seat && st === st0) {
      cards = ids.map((id) => st.players[s].hand.find((c) => c.id === id));
      if (!cards.every(Boolean) || !validatePlay(st, s, cards).ok) return null;
    }
    if (!cards) cards = ai.decidePlay(st, s, null);
    if (!validatePlay(st, s, cards).ok) throw new Error('illegal');
    st = transition(st, { type: 'PLAY', playerIdx: s, cards, ts: 0 });
  }
  return st.phase === 'SCORING' ? st.lastSettle.dealerPoints : null;
}

function runRange(start, count) {
  const ai = new GreedyStrategy('normal');
  const out = [];
  for (let seed = start; seed < start + count; seed++) {
    const rec = record(seed, ai);
    for (const d of rec.decisions) {
      const alts = d.alts.slice(0, MAXALTS).map((a) => Object.assign({}, a.f, { dp: runFrom(d.st, d.seat, a.cards, ai) }));
      if (alts.some((a) => a.dp === null)) continue;
      const isDealer = d.seat === rec.dealerIdx;
      const chosen = alts.find((a) => a.key === d.chosenKey);
      const vals = alts.map((a) => a.dp);
      const best = isDealer ? Math.max(...vals) : Math.min(...vals);
      out.push({ seed, role: isDealer ? 'D' : 'A', h: d.h, trickNo: d.trickNo, leadWon: d.leadWon, contract: rec.contract,
        dealerPts: rec.dealerPts, regret: isDealer ? best - chosen.dp : chosen.dp - best, chosen,
        alts, hand: d.hand, ctx: d.ctxInfo });
    }
  }
  return out;
}

// ---------------- 汇总 ----------------
const label = (x) => `${x.trump ? '主' : '副'}${x.type}${x.rank ? '(' + x.rank + ')' : ''}${x.sure ? '·必赢' : ''}${x.pts ? '·' + x.pts + '分' : ''}`;
function summarize(rows, games) {
  console.log(`\n决策 ${rows.length} 次（${games} 局，场均 ${(rows.length / games).toFixed(2)} 次）；悔值 = 出牌者视角「最佳替代 − 实选」的终局分差（事后口径，含不可知成分）`);
  for (const role of ['D', 'A']) {
    for (const h of [HMIN, HMIN + 1, HMIN + 2, HMIN + 3, HMIN + 4, HMIN + 5]) {
      if (h > HMAX) break;
      const rs = rows.filter((r) => r.role === role && r.h === h);
      if (!rs.length) continue;
      const reg = rs.map((r) => r.regret);
      const m = reg.reduce((a, x) => a + x, 0) / reg.length, se = Math.sqrt(reg.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, reg.length - 1) / reg.length);
      console.log(`  ${role === 'D' ? '庄家' : '闲家'} 剩 ${h} 张: ${String(rs.length).padStart(4)} 次  平均悔值 ${m.toFixed(2).padStart(6)} ±${se.toFixed(2)}  悔值>0 ${(100 * reg.filter((x) => x > 0).length / reg.length).toFixed(1).padStart(5)}%  ≥10 分 ${(100 * reg.filter((x) => x >= 10).length / reg.length).toFixed(1).padStart(5)}%  场均悔值 ${(reg.reduce((a, x) => a + x, 0) / games).toFixed(2)}`);
    }
  }
  const show = (title, rs, keyFn) => {
    const g = new Map();
    for (const r of rs) { const k = keyFn(r); if (!k) continue; if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
    console.log(`\n【${title}】`);
    const es = [...g.entries()].map(([k, x]) => [k, { n: x.length, m: x.reduce((a, r) => a + r.regret, 0) / x.length, tot: x.reduce((a, r) => a + r.regret, 0) }])
      .sort((a, b) => b[1].tot - a[1].tot);
    for (const [k, s] of es.slice(0, 22)) console.log(`  ${String(k).padEnd(34)} ${String(s.n).padStart(4)} 次  平均悔值 ${s.m.toFixed(2).padStart(6)}  合计 ${s.tot.toFixed(0).padStart(5)}`);
  };
  for (const role of ['D', 'A']) {
    const rs = rows.filter((r) => r.role === role);
    if (!rs.length) continue;
    const nm = role === 'D' ? '庄家' : '闲家';
    show(`${nm}：实选领出的输赢`, rs, (r) => `实选${r.leadWon ? '赢墩' : '输墩'}`);
    show(`${nm}：实选牌型（悔值>0 的决策）`, rs.filter((r) => r.regret > 0), (r) => `实选 ${label(r.chosen)}`);
    show(`${nm}：实选 → 最佳替代（悔值>0 的决策）`, rs.filter((r) => r.regret > 0), (r) => {
      const best = r.alts.filter((a) => role === 'D' ? a.dp === Math.max(...r.alts.map((x) => x.dp)) : a.dp === Math.min(...r.alts.map((x) => x.dp)));
      const pick = best[0];
      return `实选 ${label(r.chosen)} → 改 ${label(pick)}`;
    });
    show(`${nm}：实选 → 最佳替代（仅主/副 + 单/对/甩 粗类，悔值>0）`, rs.filter((r) => r.regret > 0), (r) => {
      const best = r.alts.filter((a) => role === 'D' ? a.dp === Math.max(...r.alts.map((x) => x.dp)) : a.dp === Math.min(...r.alts.map((x) => x.dp)));
      const c = (x) => `${x.trump ? '主' : '副'}${x.type}${x.sure ? '·必赢' : ''}`;
      return `${c(r.chosen)} → ${c(best[0])}`;
    });
    // 局面上下文（出牌者可知）分桶：悔值是否集中在可识别的情形
    const dealerSoFar = (r) => (role === 'D' ? r.ctx.mine : r.ctx.theirs);
    const need = (r) => r.contract - dealerSoFar(r); // 庄家距成庄还差的分（不计底牌）
    const bucket = (v, edges, names) => { let i = 0; while (i < edges.length && v >= edges[i]) i++; return names[i]; };
    const table = (title, keyFn) => {
      const g = new Map();
      for (const r of rs) { const k = keyFn(r); if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
      console.log(`\n【${title}】`);
      for (const [k, x] of g) {
        const reg = x.map((r) => r.regret), m = reg.reduce((a, v) => a + v, 0) / reg.length;
        console.log(`  ${String(k).padEnd(24)} ${String(x.length).padStart(4)} 次  平均悔值 ${m.toFixed(2).padStart(6)}  悔值>0 ${(100 * reg.filter((v) => v > 0).length / reg.length).toFixed(1).padStart(5)}%  合计 ${reg.reduce((a, v) => a + v, 0).toFixed(0).padStart(5)}`);
      }
    };
    table(`${nm}：距成庄还差（不含底牌）`, (r) => bucket(need(r), [1, 21, 41], ['已够分', '差 1~20', '差 21~40', '差 40 以上']));
    table(`${nm}：底分`, (r) => bucket(r.ctx.bp, [15, 31], ['<15', '15~30', '>30']));
    table(`${nm}：手里必赢领出数`, (r) => bucket(r.ctx.sure, [1, 2], ['0', '1', '≥2']));
    table(`${nm}：手里主牌必赢数`, (r) => bucket(r.ctx.sureTrump, [1, 2], ['0', '1', '≥2']));
    table(`${nm}：手里主牌张数`, (r) => bucket(r.ctx.trumps, [2, 4], ['0~1', '2~3', '≥4']));
    // 简单规则的事后评估：规则改选后的终局分合计（同一批决策、同一后续策略）
    if (role === 'D') {
      const prefer = (r, filter) => { const s = r.alts.filter((a) => a.sure && filter(a)); if (!s.length) return null; s.sort((x, y) => (y.trump - x.trump) || (y.n - x.n)); return s[0]; };
      const rules = [
        ['必赢优先（无条件）', (r) => prefer(r, () => true)],
        ['仅实选非必赢时换必赢', (r) => (r.chosen.sure ? null : prefer(r, () => true))],
        ['仅实选非必赢时换主牌必赢', (r) => (r.chosen.sure ? null : prefer(r, (a) => a.trump))],
        ['仅实选非必赢时换副牌必赢', (r) => (r.chosen.sure ? null : prefer(r, (a) => !a.trump))],
        ['已够分时必赢优先', (r) => (need(r) <= 0 ? prefer(r, () => true) : null)],
        ['底分<15 时必赢优先', (r) => (r.ctx.bp < 15 ? prefer(r, () => true) : null)],
        ['手里主牌必赢≥2 时领主牌必赢', (r) => (r.ctx.sureTrump >= 2 ? prefer(r, (a) => a.trump) : null)],
        ['手里必赢≥2 时必赢优先', (r) => (r.ctx.sure >= 2 ? prefer(r, () => true) : null)],
        ['差 1~20 分且实选非必赢时换必赢', (r) => (need(r) >= 1 && need(r) <= 20 && !r.chosen.sure ? prefer(r, () => true) : null)],
        ['差 20 以上且实选非必赢时换必赢', (r) => (need(r) > 20 && !r.chosen.sure ? prefer(r, () => true) : null)],
        ['剩 3 张时必赢优先', (r) => (r.h === 3 ? prefer(r, () => true) : null)],
      ];
      console.log(`\n【${nm}：简单规则的事后评估（改选后终局分 − 实选，逐决策合计；负数 = 规则更差）】`);
      for (const [name, fn] of rules) {
        let gain = 0, n = 0, up = 0, dn = 0;
        for (const r of rs) { const p = fn(r); if (!p || p.key === r.chosen.key) continue; const g = p.dp - r.chosen.dp; gain += g; n++; if (g > 0) up++; else if (g < 0) dn++; }
        console.log(`  ${name.padEnd(30)} 改选 ${String(n).padStart(3)} 次  +${String(up).padStart(3)}/-${String(dn).padStart(3)}  合计 ${gain.toFixed(0).padStart(6)}  场均 ${(gain / games).toFixed(2)}`);
      }
    }
  }
}

if (!isMainThread) {
  parentPort.postMessage(runRange(workerData.start, workerData.count));
} else {
  const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const games = Number(get('--games', 400)), start = Number(get('--start', 1)), workers = Number(get('--workers', 5));
  const opts = { hmin: Number(get('--hmin', 3)), hmax: Number(get('--hmax', 5)), role: get('--role', 'dealer'), maxalts: Number(get('--maxalts', 12)) };
  const dump = get('--dump', null);
  const t0 = Date.now(); const rows = [];
  let live = 0, next = start;
  const finish = () => {
    console.log(`领出悔值测量：手牌 ${opts.hmin}~${opts.hmax} 张，角色 ${opts.role}，${games} 局，耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    summarize(rows, games);
    if (dump) { fs.writeFileSync(dump, JSON.stringify(rows)); console.log('逐决策明细已写入', dump); }
  };
  const spawn = () => {
    const count = Math.max(1, Math.round((start + games - next) / Math.max(1, workers - live)));
    const w = new Worker(__filename, { workerData: Object.assign({ start: next, count }, opts) });
    next += count; live++;
    w.on('message', (res) => rows.push(...res));
    w.on('error', (e) => { console.error('worker error', e); process.exitCode = 1; });
    w.on('exit', () => { live--; if (next < start + games) spawn(); else if (live === 0) finish(); });
  };
  for (let i = 0; i < workers; i++) if (next < start + games) spawn();
}
