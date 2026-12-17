/**
 * tools/human-dealer-policy.js —— 从 replay-data 里真人当庄的完整局，量化真人的埋底和领出规律。
 *
 * 逐局照录像原样重放（每手都按录像出），在庄家埋底前、每次庄家领出前记下手牌结构和当时合法可领的
 * 各类牌型各有多少种，统计：
 *   埋底：留几张主、埋多少副牌分、埋出几个缺门——并与 AI 庄家在同一手 33 张上的埋底对照；
 *   领出：第 k 次领出各类牌型的占比，以及「手里同时有主对和副对 / 副 A 时选哪样」的条件占比，
 *         同一批局面下 AI 庄家会领什么。
 * 用来给代理庄家（真人风格）定规则。
 *
 * 用法：node tools/human-dealer-policy.js [--dump <json>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay, legalMoves } = require('../miniprogram/engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');
const { buildDeck } = require('../miniprogram/engine/deck');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');

const DIR = path.join(__dirname, '..', 'replay-data');
const SIDE = ['S', 'H', 'C', 'D'];
const CLASSES = ['TP-top', 'TP', 'SP-top', 'SP', 'A', 'TS-top', 'TS-big', 'TS', 'ST', 'TT', 'throw-S', 'throw-T', 'S-single', 'other'];

const isTrumpCard = (c, ti) => domainOf(c, ti) === 'TRUMP';
const isBigTrump = (c) => c.suit === 'JOKER' || c.rank === '2';
const mean = (xs) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);

function handShape(hand, ti, cfg) {
  const shape = { trumps: 0, trumpPairs: 0, sidePts: 0, sidePairs: 0, side: {} };
  const g = new Map();
  for (const c of hand) {
    const key = isTrumpCard(c, ti) ? `T:${strengthInDomain(c, ti)}` : `${domainOf(c, ti)}:${c.rank}`;
    if (!g.has(key)) g.set(key, []);
    g.get(key).push(c);
  }
  for (const [key, list] of g) {
    if (key[0] === 'T') { shape.trumps += list.length; if (list.length >= 2) shape.trumpPairs++; }
    else {
      const suit = key.split(':')[0];
      shape.side[suit] = (shape.side[suit] || 0) + list.length;
      if (list.length >= 2) shape.sidePairs++;
    }
  }
  for (const c of hand) if (!isTrumpCard(c, ti)) shape.sidePts += pointsOf([c], cfg);
  const lens = SIDE.filter((s) => s !== ti.trumpSuit).map((s) => shape.side[s] || 0);
  shape.voids = lens.filter((n) => n === 0).length;
  shape.short = lens.filter((n) => n > 0 && n <= 2).length;
  return shape;
}

/** 站在庄家视角：自己手里 + 已打出 + 新底牌 都算「不会再出现」。返回 (域, 牌力) → 未现张数 */
function unseenByStrength(st, seat) {
  const ti = st.trumpInfo;
  const total = new Map(), seen = new Map();
  const add = (m, cards) => { for (const c of cards) { const k = `${domainOf(c, ti)}:${strengthInDomain(c, ti)}`; m.set(k, (m.get(k) || 0) + 1); } };
  add(total, buildDeck(st.config));
  add(seen, st.players[seat].hand);
  st.completedTricks.forEach((t) => t.plays.forEach((p) => add(seen, p.cards)));
  if (st.currentTrick) st.currentTrick.plays.forEach((p) => add(seen, p.cards));
  add(seen, st.bottomCards || []);
  return (key) => (total.get(key) || 0) - (seen.get(key) || 0);
}

/** 本域内是否已无人能压（副牌仍可能被主牌毙，这里只看域内） */
function topInDomain(cards, st, seat) {
  const ti = st.trumpInfo, unseen = unseenByStrength(st, seat);
  const dom = domainOf(cards[0], ti), str = Math.max(...cards.map((c) => strengthInDomain(c, ti)));
  const need = cards.length >= 2 ? 2 : 1;
  const strengths = new Set();
  for (const c of buildDeck(st.config)) if (domainOf(c, ti) === dom) strengths.add(strengthInDomain(c, ti));
  for (const s of strengths) if (s > str && unseen(`${dom}:${s}`) >= need) return false;
  return true;
}

/** 给一次领出贴类别标签 */
function leadClass(cards, st, seat) {
  const ti = st.trumpInfo, cfg = st.config;
  const co = parseCombo(cards, ti, cfg);
  if (!co) return 'other';
  const isT = !!co.isTrump;
  if (co.type === 'pair') return isT ? (topInDomain(cards, st, seat) ? 'TP-top' : 'TP') : (topInDomain(cards, st, seat) ? 'SP-top' : 'SP');
  if (co.type === 'single') {
    if (isT) return topInDomain(cards, st, seat) ? 'TS-top' : (isBigTrump(cards[0]) ? 'TS-big' : 'TS');
    return cards[0].rank === 'A' ? 'A' : 'S-single';
  }
  if (co.type === 'tractor') return isT ? 'TT' : 'ST';
  return isT ? 'throw-T' : 'throw-S';
}

function availCounts(st, seat) {
  const out = Object.fromEntries(CLASSES.map((k) => [k, 0]));
  for (const cs of legalMoves(st, seat)) out[leadClass(cs, st, seat)]++;
  return out;
}

function dist(rows, keyOf) {
  const m = new Map();
  for (const r of rows) { const k = keyOf(r); m.set(k, (m.get(k) || 0) + 1); }
  const total = rows.length || 1;
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${(n / total * 100).toFixed(0)}%`).join(' | ');
}

function hist(rows, keyOf, max = 20) {
  const bins = new Array(max + 1).fill(0);
  for (const r of rows) { const k = Math.min(keyOf(r), max); bins[k]++; }
  const n = rows.length || 1;
  return bins.map((c, i) => `${i}:${(c / n * 100).toFixed(0)}%`).join(' ');
}

function run() {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
  const ai = new SharedAttackStrategy('normal');
  const buries = [], leads = [];
  for (const f of files) {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch (e) { continue; }
    if (!rec.settlement) continue;
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    if (human !== rec.settlement.dealerIdx) continue;
    let leadIdx = 0;
    for (const a of rec.actions) {
      if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
      if (a.type === 'BURY' && st.phase === 'BURYING' && a.playerIdx === human) {
        const before = st.players[human].hand.slice();
        const cards = a.cards.map((id) => before.find((c) => c.id === id));
        if (cards.every(Boolean)) {
          const aiCards = ai.decideBury(st, human, null);
          const pack = (out) => ({ trumps: out.filter((c) => isTrumpCard(c, st.trumpInfo)).length,
            sidePts: pointsOf(out.filter((c) => !isTrumpCard(c, st.trumpInfo)), st.config),
            after: handShape(before.filter((c) => !out.includes(c)), st.trumpInfo, st.config) });
          buries.push({ f, before: handShape(before, st.trumpInfo, st.config), human: pack(cards), ai: pack(aiCards) });
        }
      }
      if (st.phase === 'PLAYING' && st.turnIdx === human && !st.currentTrick && a.type === 'PLAY' && a.playerIdx === human) {
        leadIdx++;
        const ti = st.trumpInfo, hand = st.players[human].hand;
        const cards = a.cards.map((id) => hand.find((c) => c.id === id));
        if (cards.every(Boolean)) {
          const aiCards = ai.decidePlay(st, human, null);
          leads.push({ f, k: leadIdx, trick: st.completedTricks.length + 1, cls: leadClass(cards, st, human),
            aiCls: leadClass(aiCards, st, human), same: aiCards.map((c) => c.id).sort().join(',') === cards.map((c) => c.id).sort().join(','),
            avail: availCounts(st, human), trumps: hand.filter((c) => isTrumpCard(c, ti)).length, hand: hand.length,
            attTrumps: st.players.reduce((n, p, s) => s !== human ? n + p.hand.filter((c) => isTrumpCard(c, ti)).length : n, 0),
            dealerPts: st.completedTricks.reduce((n, t) => n + (t.winnerIdx === human ? t.points : 0), 0),
            attPts: st.completedTricks.reduce((n, t) => n + (t.winnerIdx !== human ? t.points : 0), 0),
            contract: st.contractScore, bottomPts: pointsOf(st.bottomCards, st.config) });
        }
      }
      if (a.type === 'BURY') {
        st = transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) });
      } else if (a.type === 'PLAY') {
        const cs = a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id));
        if (!cs.every(Boolean)) break;
        const v = validatePlay(st, a.playerIdx, cs);
        if (!v.ok && v.errorCode !== 'E102') break;
        st = transition(st, { type: 'PLAY', playerIdx: a.playerIdx, cards: cs });
      } else st = transition(st, a);
    }
  }
  return { buries, leads };
}

if (require.main === module) {
  const t0 = Date.now();
  const { buries, leads } = run();
  const out = `human-dealer-policy.json`;
  console.log(`埋底 ${buries.length} 局，庄家领出 ${leads.length} 次，耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒\n`);

  const sideAll = buries.map((b) => b.before.sidePts);
  console.log('== 埋底（33 张）==');
  console.log(`  33 张里副牌分：均值 ${mean(sideAll).toFixed(1)}`);
  for (const who of ['human', 'ai']) {
    const kept = buries.map((b) => b[who].after);
    console.log(`  ${who === 'human' ? '真人' : 'AI '}：埋主 ${mean(buries.map((b) => b[who].trumps)).toFixed(2)} 张 | 埋副牌分 ${mean(buries.map((b) => b[who].sidePts)).toFixed(1)} | 留主 ${mean(kept.map((s) => s.trumps)).toFixed(2)}（主对 ${mean(kept.map((s) => s.trumpPairs)).toFixed(2)}）| 手里留副牌分 ${mean(kept.map((s) => s.sidePts)).toFixed(1)} | 缺门数 ${mean(kept.map((s) => s.voids)).toFixed(2)}`);
    console.log(`      留主分布 ${hist(kept, (s) => s.trumps, 20)}`);
    console.log(`      缺门分布 ${hist(kept, (s) => s.voids, 3)}   埋主张数分布 ${hist(buries, (b) => b[who].trumps, 6)}`);
  }

  console.log('\n== 领出：按第几次领出 ==');
  const buckets = [[1, 1], [2, 2], [3, 3], [4, 6], [7, 10], [11, 99]];
  for (const [lo, hi] of buckets) {
    const rows = leads.filter((l) => l.k >= lo && l.k <= hi);
    if (!rows.length) continue;
    console.log(`  第 ${lo === hi ? lo : `${lo}~${hi}`} 次（${rows.length} 次）`);
    console.log(`    真人：${dist(rows, (l) => l.cls)}`);
    console.log(`    AI ：${dist(rows, (l) => l.aiCls)}   与真人同一手：${(rows.filter((l) => l.same).length / rows.length * 100).toFixed(0)}%`);
  }

  console.log('\n== 领出：条件占比 ==');
  const cond = (label, rows) => {
    if (!rows.length) return;
    console.log(`  ${label}（${rows.length} 次）`);
    console.log(`    真人：${dist(rows, (l) => l.cls)}`);
    console.log(`    AI ：${dist(rows, (l) => l.aiCls)}`);
  };
  cond('手里同时有主对和副对', leads.filter((l) => l.avail.TP + l.avail['TP-top'] > 0 && l.avail.SP + l.avail['SP-top'] > 0));
  cond('  …且是第 1~3 次', leads.filter((l) => l.k <= 3 && l.avail.TP + l.avail['TP-top'] > 0 && l.avail.SP + l.avail['SP-top'] > 0));
  cond('  …且是第 4 次以后', leads.filter((l) => l.k >= 4 && l.avail.TP + l.avail['TP-top'] > 0 && l.avail.SP + l.avail['SP-top'] > 0));
  cond('手里同时有主对和副 A', leads.filter((l) => l.avail.TP + l.avail['TP-top'] > 0 && l.avail.A > 0));
  cond('有顶主对', leads.filter((l) => l.avail['TP-top'] > 0));
  cond('有顶副对（该门顶对）', leads.filter((l) => l.avail['SP-top'] > 0));
  cond('有顶副对且是第 1~5 次', leads.filter((l) => l.k <= 5 && l.avail['SP-top'] > 0));
  cond('没有主对', leads.filter((l) => l.avail.TP + l.avail['TP-top'] === 0));
  cond('庄家墩内分已够合同', leads.filter((l) => l.dealerPts + l.bottomPts >= l.contract));
  cond('庄家墩内分 + 底分 还差 ≤ 20', leads.filter((l) => l.contract - l.dealerPts - l.bottomPts > 0 && l.contract - l.dealerPts - l.bottomPts <= 20));

  if (process.argv.includes('--dump')) {
    fs.writeFileSync(process.argv[process.argv.indexOf('--dump') + 1], JSON.stringify({ buries, leads }));
  }
}

/** 埋底后手里留着的副牌分都是些什么牌；以及真人跟牌/垫牌与 AI 的一致率 */
function followStats() {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
  const ai = new SharedAttackStrategy('normal');
  const keptRanks = { human: {}, ai: {} }, keptStruct = { human: { pair: 0, single: 0 }, ai: { pair: 0, single: 0 } };
  const fol = [];
  for (const f of files) {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch (e) { continue; }
    if (!rec.settlement) continue;
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    if (human !== rec.settlement.dealerIdx) continue;
    for (const a of rec.actions) {
      if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
      const ti = st.trumpInfo, cfg = st.config;
      if (a.type === 'BURY' && st.phase === 'BURYING' && a.playerIdx === human) {
        const before = st.players[human].hand.slice();
        const cards = a.cards.map((id) => before.find((c) => c.id === id));
        if (cards.every(Boolean)) {
          const aiCards = ai.decideBury(st, human, null);
          for (const [who, out] of [['human', cards], ['ai', aiCards]]) {
            const kept = before.filter((c) => !out.includes(c) && !isTrumpCard(c, ti) && pointsOf([c], cfg) > 0);
            for (const c of kept) {
              keptRanks[who][c.rank] = (keptRanks[who][c.rank] || 0) + 1;
              const twin = kept.filter((x) => x.suit === c.suit && x.rank === c.rank).length + out.filter((x) => x.suit === c.suit && x.rank === c.rank).length;
              keptStruct[who][twin >= 2 ? 'pair' : 'single']++;
            }
          }
        }
      }
      if (st.phase === 'PLAYING' && a.type === 'PLAY' && a.playerIdx === human && st.currentTrick) {
        const hand = st.players[human].hand;
        const cards = a.cards.map((id) => hand.find((c) => c.id === id));
        if (cards.every(Boolean)) {
          const aiCards = ai.decidePlay(st, human, null);
          const led = st.currentTrick.leadCombo;
          const voidInSuit = led && !led.isTrump && !hand.some((c) => domainOf(c, ti) === led.suit);
          const ruff = (cs) => cs.length > 0 && isTrumpCard(cs[0], ti);
          fol.push({ f, trick: st.completedTricks.length + 1, lead: led ? (led.isTrump ? 'T' : 'S') + ':' + led.type : '?', void: !!voidInSuit,
            same: aiCards.map((c) => c.id).sort().join(',') === cards.map((c) => c.id).sort().join(','),
            hRuff: ruff(cards), aRuff: ruff(aiCards), hPts: pointsOf(cards, cfg), aPts: pointsOf(aiCards, cfg),
            trickPts: st.currentTrick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0) });
        }
      }
      if (a.type === 'BURY') {
        st = transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) });
      } else if (a.type === 'PLAY') {
        const cs = a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id));
        if (!cs.every(Boolean)) break;
        const v = validatePlay(st, a.playerIdx, cs);
        if (!v.ok && v.errorCode !== 'E102') break;
        st = transition(st, { type: 'PLAY', playerIdx: a.playerIdx, cards: cs });
      } else st = transition(st, a);
    }
  }
  return { keptRanks, keptStruct, fol };
}

if (process.argv.includes('--follow')) {
  const { keptRanks, keptStruct, fol } = followStats();
  const n = fol.length;
  console.log(`\n== 埋底后留着的副牌分（张）==`);
  for (const who of ['human', 'ai']) {
    const r = keptRanks[who];
    console.log(`  ${who === 'human' ? '真人' : 'AI '}：K ${r.K || 0} | 10 ${r['10'] || 0} | 5 ${r['5'] || 0}   成对留下 ${keptStruct[who].pair} 张，单张留下 ${keptStruct[who].single} 张`);
  }
  const pct = (rows, pred) => (rows.length ? rows.filter(pred).length / rows.length * 100 : NaN).toFixed(0);
  console.log(`\n== 庄家跟牌/垫牌 ${n} 手 ==`);
  console.log(`  与 AI 同一手：${pct(fol, (x) => x.same)}%   其中缺门垫牌 ${fol.filter((x) => x.void).length} 手一致 ${pct(fol.filter((x) => x.void), (x) => x.same)}%，跟牌 ${fol.filter((x) => !x.void).length} 手一致 ${pct(fol.filter((x) => !x.void), (x) => x.same)}%`);
  for (const lead of ['S:single', 'S:pair', 'T:single', 'T:pair']) {
    const rows = fol.filter((x) => x.lead === lead);
    if (!rows.length) continue;
    console.log(`  对方领 ${lead}（${rows.length} 手）：一致 ${pct(rows, (x) => x.same)}% | 真人垫分均值 ${(rows.reduce((n, x) => n + x.hPts, 0) / rows.length).toFixed(1)}，AI ${(rows.reduce((n, x) => n + x.aPts, 0) / rows.length).toFixed(1)}`);
  }
  const voidRows = fol.filter((x) => x.void);
  console.log(`  缺门时（${voidRows.length} 手）：真人毙 ${pct(voidRows, (x) => x.hRuff)}% / AI 毙 ${pct(voidRows, (x) => x.aRuff)}%`);
  for (const [lo, hi] of [[0, 0], [1, 9], [10, 19], [20, 99]]) {
    const rows = voidRows.filter((x) => x.trickPts >= lo && x.trickPts <= hi);
    if (rows.length) console.log(`    墩内已有分 ${lo}~${hi}（${rows.length} 手）：真人毙 ${pct(rows, (x) => x.hRuff)}% / AI 毙 ${pct(rows, (x) => x.aRuff)}% | 真人垫分 ${(rows.reduce((n, x) => n + x.hPts, 0) / rows.length).toFixed(1)} / AI ${(rows.reduce((n, x) => n + x.aPts, 0) / rows.length).toFixed(1)}`);
  }
}

module.exports = { run, handShape, leadClass, topInDomain };
