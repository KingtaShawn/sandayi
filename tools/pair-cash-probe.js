/**
 * tools/pair-cash-probe.js —— 庄家的「带分最大对子」（对 K / 对 10 / 对 5，且别家没有比它更大的整对）：
 * 一局有多少、值多少分、最后怎么走的（整对出掉并赢墩 = 兑现 / 被拆开 / 没出全），以及闲家能不能靠压单张拦住它。
 * 起因：用户提出「闲家拿到牌权、某门副牌没出过时优先出单张，拆庄家保留的对子」。S21 第一版量的是「庄家这门是不是
 * 只剩对子」和「这一墩庄家拆没拆对」，两个口径都不对；这个探针按用户的机制重量（docs/AI-LONG-TERM-UPGRADE.md「S21」）。
 *
 * 牌的来源：--replay-dir 目录顶层带结算、真人当庄的录像牌（合同、主牌、埋底照录像，所以庄家的留牌是真人自己埋的）；
 * --count N 再加 N 副随机牌（叫牌、埋底由庄家模型）。重打时庄家 = 产品路径 S19 模型，闲家 = 线上策略。
 *
 * 三个来源对照：录像本身（真人庄家对当时的 AI 闲家）、默认重打、--policies 里的各种压对策略：
 *   all        开天眼：知道庄家哪门有这对牌，只要闲家拿到牌权就一直领那门最小的散单
 *   allCtl     开天眼 + 只有手里有压得住这对牌的单张的闲家才压，领比它小的散单（控制牌留着）
 *   allHi      开天眼，领最大的散单        fresh   开天眼，只在那门第一次出时压一次
 *   u1 / u2 / u3  用户规则的公开信息版：某个带分点数的两张都还没露面、而我手里有压得住它的单张时，这门领散单不领对子。
 *              u1 只在本来要领对子 / 甩牌时换；u2 再加「闲家在这门领过单张以后就一直压」；u3 只要条件满足就压。
 *              名字后加 :inc5=1 把对 5 也算进威胁。
 * 开天眼策略用了庄家的真实手牌，只用来量上限，不是能上线的写法。
 *
 * 用法：node tools/pair-cash-probe.js [--replay-dir replay-data|replay-data/holdout] [--count 0] [--seed-start 300001]
 *        [--workers 8] [--flags AI_S21=1,…] [--policies "all;allCtl;u1"] [--dump <json>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');
const { pointValue } = require('../miniprogram/engine/card');
const { createRng } = require('../miniprogram/utils/random');
const cal = require('./human-style-calibrate');
const arena = require('./ai-arena');
const { loadShared, imitationDealer } = require('./human-imitation');

const SUITS = ['S', 'H', 'C', 'D'];
const SIDE_RANKS = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];

/** 同花色同点数的对子组 */
function pairsOf(cards) {
  const m = new Map();
  for (const c of cards) {
    if (c.isJoker) continue;
    const k = `${c.suit}-${c.rank}`;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(c);
  }
  return [...m.values()].filter((l) => l.length >= 2);
}

/** hand 里的带分对子（副牌），且 others 里没有比它更大的整对 */
function topPointPairs(hand, others, ti, cfg) {
  const out = [];
  for (const p of pairsOf(hand)) {
    if (domainOf(p[0], ti) === 'TRUMP' || pointValue(p[0], cfg) === 0) continue;
    const suit = p[0].suit, mine = strengthInDomain(p[0], ti);
    const bigger = others.some((h) => pairsOf(h.filter((c) => !c.isJoker && c.suit === suit)).some((q) => strengthInDomain(q[0], ti) > mine));
    if (!bigger) out.push({ suit, rank: p[0].rank, pts: pointsOf(p, cfg), ids: p.map((c) => c.id) });
  }
  return out;
}

/** 每一墩的摘要：谁领、领什么、庄家跟了什么、谁赢、几分 */
function analyzeTricks(tricks, dealerIdx, ti, cfg) {
  return tricks.map((t, i) => {
    const lead = t.plays[0], lc = parseCombo(lead.cards, ti, cfg);
    const dp = t.plays.find((p) => p.playerIdx === dealerIdx), dc = dp ? parseCombo(dp.cards, ti, cfg) : null;
    const r = { i, leadSeat: lead.playerIdx, dealerLeads: lead.playerIdx === dealerIdx, winner: t.winnerIdx, pts: t.points,
      leadType: lc ? lc.type : 'mixed', leadSuit: lc ? (lc.isTrump ? 'TRUMP' : lc.suit) : '',
      leadPts: pointsOf(lead.cards, cfg), dealerPts: dp ? pointsOf(dp.cards, cfg) : 0,
      dealerPairs: dp ? pairsOf(dp.cards).filter((l) => domainOf(l[0], ti) !== 'TRUMP').map((l) => ({ suit: l[0].suit, rank: l[0].rank, pts: pointsOf(l, cfg) })) : [] };
    r.dealerWon = t.winnerIdx === dealerIdx;
    r.covered = !!(lc && lc.type === 'pair' && !lc.isTrump && !r.dealerLeads && dc && dc.type === 'pair' && !dc.isTrump && dc.suit === lc.suit
      && strengthInDomain(dp.cards[0], ti) > strengthInDomain(lead.cards[0], ti) && r.dealerWon);
    return r;
  });
}

/** 一对牌的结局：together = 两张在同一墩出（整对出）；split = 分在两墩；unplayed = 没出全 */
function fate(pair, recs, tricks) {
  const where = new Map();
  recs.forEach((r) => tricks[r.i].plays.forEach((p) => p.cards.forEach((c) => { if (pair.ids.includes(c.id)) where.set(c.id, r.i); })));
  const a = where.get(pair.ids[0]), b = where.get(pair.ids[1]);
  if (a === undefined || b === undefined) return { status: 'unplayed', won: false, pts: 0, trick: 0, captured: 0 };
  if (a === b) return { status: 'together', won: recs[a].dealerWon, pts: recs[a].pts, trick: a + 1, captured: 0, led: recs[a].dealerLeads };
  return { status: 'split', won: false, pts: 0, trick: Math.min(a, b) + 1, captured: [a, b].filter((i) => !recs[i].dealerWon).length };
}

function summarize(recs, tricks, pairs, dealerIdx) {
  const covered = recs.filter((r) => r.covered), cashed = recs.filter((r) => r.dealerWon && r.dealerPairs.some((p) => p.pts > 0));
  return { tricks: recs.length,
    dealerPairCash: cashed.reduce((n, r) => n + r.pts, 0), // 庄家整对出带分对子并赢墩的墩分
    coverCount: covered.length, coverPts: covered.reduce((n, r) => n + r.pts, 0),
    coverPoint: covered.filter((r) => r.dealerPairs.some((p) => p.pts > 0)).reduce((n, r) => n + r.pts, 0), // 其中盖的是带分对
    defPairLeads: recs.filter((r) => !r.dealerLeads && r.leadType === 'pair' && r.leadSuit !== 'TRUMP').length,
    fates: pairs.map((p) => ({ suit: p.suit, rank: p.rank, pts: p.pts, ...fate(p, recs, tricks, dealerIdx) })) };
}

/** 录像本身：全部动作重放到底 */
function recorded(dir, f) {
  const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  if (!rec.settlement) return null;
  const s = cal.toStates(rec), st0 = deserializeState(rec.initial);
  if (!s || st0.players.findIndex((p) => p.isHuman) !== rec.settlement.dealerIdx) return null;
  let st = st0, kept = null;
  for (const a of rec.actions) {
    if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
    st = a.type === 'BURY' || a.type === 'PLAY'
      ? transition(st, { ...a, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) }) : transition(st, a);
    if (!kept && st.phase === 'PLAYING') kept = structuredClone(st);
  }
  if (st.phase !== 'SCORING') return null;
  const d = kept.dealerIdx, ti = kept.trumpInfo, cfg = kept.config;
  const pairs = topPointPairs(kept.players[d].hand, [0, 1, 2, 3].filter((x) => x !== d).map((x) => kept.players[x].hand), ti, cfg);
  const recs = analyzeTricks(st.completedTricks, d, ti, cfg);
  return { id: f, pairs: pairs.length, pairPts: pairs.reduce((n, p) => n + p.pts, 0), start: s.start,
    recorded: { ...summarize(recs, st.completedTricks, pairs, d), dealerPts: rec.settlement.dealerPoints, contract: rec.settlement.contractScore } };
}

/** 用给定闲家策略从出牌阶段的开局打完（和 human-style-calibrate.playGame 同种子、同流程）。policy：闲家领出后的改牌钩子 */
function simulate(start, seed, dealer, attacker, policy) {
  let st = structuredClone(start);
  st.players.forEach((p, seat) => { p.isHuman = seat === st.dealerIdx; });
  const d = st.dealerIdx, ti = st.trumpInfo, cfg = st.config;
  const pairs = topPointPairs(st.players[d].hand, [0, 1, 2, 3].filter((x) => x !== d).map((x) => st.players[x].hand), ti, cfg);
  const decide = attacker.decidePlay, forced = [];
  attacker.decidePlay = function (state, seat, rng) {
    const cards = decide.call(this, state, seat, rng);
    if (policy && seat !== d && !state.currentTrick) {
      const alt = policy(state, seat, cards, pairs, attacker);
      if (alt && alt !== cards) forced.push(alt.map((c) => (c.isJoker ? c.rank : c.suit + c.rank)).join(''));
      if (alt) return alt;
    }
    return cards;
  };
  let step = 0;
  for (; step < 500 && st.phase === 'PLAYING'; step++) {
    const seat = st.turnIdx;
    st = transition(st, { type: 'PLAY', playerIdx: seat, cards: (seat === d ? dealer : attacker).decidePlay(st, seat, createRng(seed * 8191 + step * 31 + seat)), ts: 0 });
  }
  attacker.decidePlay = decide;
  if (st.phase !== 'SCORING') throw new Error(`牌局未结束 ${st.phase}`);
  const s = st.lastSettle, recs = analyzeTricks(st.completedTricks, d, ti, cfg);
  return { ...summarize(recs, st.completedTricks, pairs, d), win: s.winnerTeam === 'attackers', dealerPts: s.dealerPoints, contract: st.contractScore, forced: forced.length };
}

/** 开天眼策略：庄家的带分最大对子还在手里时，闲家领出改成领那门的散单。名字决定什么时候压、谁压、领哪张 */
function makeOraclePolicy(name) {
  const fresh = name.includes('fresh'), hi = name.includes('Hi'), ctl = name.includes('Ctl');
  return (state, seat, cards, pairs) => {
    const d = state.dealerIdx, hand = state.players[seat].hand, ti = state.trumpInfo;
    const live = pairs.filter((p) => p.ids.every((id) => state.players[d].hand.some((c) => c.id === id)));
    if (!live.length) return null;
    const p = live.slice().sort((a, b) => b.pts - a.pts)[0], suit = p.suit, pStr = strengthInDomain({ suit, rank: p.rank }, ti);
    const mine = hand.filter((c) => !c.isJoker && c.suit === suit);
    if (!mine.length) return null;
    if (ctl && Math.max(...mine.map((c) => strengthInDomain(c, ti))) <= pStr) return null; // 手里要有压得住这对牌的单张
    if (fresh && state.completedTricks.some((t) => t.plays.some((q) => q.cards.some((c) => !c.isJoker && c.suit === suit)))) return null;
    const pick = parseCombo(cards, ti, state.config);
    const isSingleHere = pick && !pick.isTrump && pick.suit === suit && pick.type === 'single' && (!ctl || strengthInDomain(cards[0], ti) < pStr);
    if (isSingleHere) return null; // 本来就领这门单张
    const cnt = new Map();
    mine.forEach((c) => cnt.set(c.rank, (cnt.get(c.rank) || 0) + 1));
    const loose = mine.filter((c) => cnt.get(c.rank) === 1).sort((a, b) => strengthInDomain(a, ti) - strengthInDomain(b, ti));
    if (!loose.length) return null; // 这门只有对子：不拆自己的对
    if (hi) return [loose[loose.length - 1]];
    if (ctl) return strengthInDomain(loose[0], ti) < pStr ? [loose[0]] : null; // 领比它小的散单，控制牌留着（loose 已按从小到大排）
    return [loose[0]];
  };
}

/**
 * 用户规则的公开信息版（只用闲家自己的手牌、出过的牌、公开记牌）：某个带分点数的两张都还没露面（也不在我手里）、
 * 而我手里有压得住它的单张时，这门领散单不领对子，领的散单比它小（控制牌留着）。
 */
function makeUserPolicy(mode, knobs = {}) {
  const ranks = knobs.inc5 ? ['K', '10', '5'] : ['K', '10'];
  return (state, seat, cards, pairs, ai) => {
    const d = state.dealerIdx, hand = state.players[seat].hand, ti = state.trumpInfo, cfg = state.config;
    const ctx = ai._buildCtx(state, seat);
    const str = (suit, rank) => strengthInDomain({ suit, rank }, ti);
    const seen = new Map(), bump = (c) => { if (!c.isJoker) seen.set(`${c.suit}-${c.rank}`, (seen.get(`${c.suit}-${c.rank}`) || 0) + 1); };
    const pressed = new Set(); // 闲家已经领过单张的门
    hand.forEach(bump);
    for (const t of state.completedTricks) {
      if (t.plays[0].playerIdx !== d && t.leadCombo && !t.leadCombo.isTrump && t.leadCombo.type === 'single') pressed.add(t.leadCombo.suit);
      for (const p of t.plays) p.cards.forEach(bump);
    }
    const pick = parseCombo(cards, ti, cfg), pickSuit = pick && !pick.isTrump ? pick.suit : null;
    let best = null;
    for (const suit of SUITS) {
      if (suit === ti.trumpSuit || (ctx.sdy.voids && ctx.sdy.voids.dealer.has(suit))) continue;
      const my = hand.filter((c) => !c.isJoker && c.suit === suit);
      const cnt = new Map();
      my.forEach((c) => cnt.set(c.rank, (cnt.get(c.rank) || 0) + 1));
      const loose = my.filter((c) => cnt.get(c.rank) === 1).sort((a, b) => str(suit, a.rank) - str(suit, b.rank));
      if (!loose.length) continue;
      const top = Math.max(...my.map((c) => str(suit, c.rank)));
      const threats = ranks.filter((r) => !seen.get(`${suit}-${r}`) && pointValue({ suit, rank: r }, cfg) > 0 && str(suit, r) < top);
      if (!threats.length) continue;
      const low = loose.filter((c) => str(suit, c.rank) < str(suit, threats[threats.length - 1]));
      if (!low.length) continue;
      const score = threats.length + (pickSuit === suit ? 100 : 0) + (pressed.has(suit) ? 50 : 0);
      if (!best || score > best.score) best = { suit, lead: [low[0]], score };
    }
    if (!best) return null;
    if (pickSuit === best.suit && pick && pick.type === 'single') return null; // 本来就领这门单张
    const pairHere = pickSuit === best.suit && ['pair', 'throw'].includes(pick.type);
    if (mode === 'u1') return pairHere ? best.lead : null;
    if (mode === 'u2') return pairHere || pressed.has(best.suit) ? best.lead : null;
    return best.lead;
  };
}

function policyFor(name) {
  if (/^u[123]/.test(name)) {
    const knobs = {};
    name.slice(2).replace(/^:/, '').split('|').filter(Boolean).forEach((kv) => { const i = kv.indexOf('='); if (i > 0) knobs[kv.slice(0, i)] = Number(kv.slice(i + 1)); });
    return makeUserPolicy(name.slice(0, 2), knobs);
  }
  return makeOraclePolicy(name);
}

function one(job, opts) {
  const out = { id: job.id, pairs: job.pairs, pairPts: job.pairPts, recorded: job.recorded || null, sim: {} };
  const dealer = () => imitationDealer({ product: true }), prep = imitationDealer({ product: true });
  const start = job.start || arena.prepare(job.scenario, prep, prep);
  if (out.pairs === undefined || out.pairs === null) {
    const d = start.dealerIdx;
    const ps = topPointPairs(start.players[d].hand, [0, 1, 2, 3].filter((x) => x !== d).map((x) => start.players[x].hand), start.trumpInfo, start.config);
    out.pairs = ps.length; out.pairPts = ps.reduce((n, p) => n + p.pts, 0);
  }
  for (const name of ['default', ...opts.policies]) {
    try { out.sim[name] = simulate(start, job.seed, dealer(), new (loadShared(opts.flags || {}))('normal'), name === 'default' ? null : policyFor(name)); } catch (e) { out.sim[name] = { error: e.message }; }
  }
  return out;
}

if (!isMainThread && workerData && workerData.task === 'pairs') {
  parentPort.postMessage(workerData.jobs.map((j) => { try { return one(j, workerData.opts); } catch (e) { return { id: j.id, error: e.message }; } }));
} else if (require.main === module) {
  const args = process.argv.slice(2), get = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const flags = {};
  String(get('--flags', '')).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => { const i = kv.indexOf('='); if (i > 0) flags[kv.slice(0, i)] = kv.slice(i + 1); });
  const dir = path.resolve(get('--replay-dir', path.join(ROOT, 'replay-data'))), count = Number(get('--count', 0)), seedStart = Number(get('--seed-start', 300001));
  const policies = String(get('--policies', '')).split(';').map((x) => x.trim()).filter(Boolean);
  const jobs = fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort().map((f) => recorded(dir, f)).filter(Boolean)
    .map((r, i) => ({ id: r.id, pairs: r.pairs, pairPts: r.pairPts, recorded: r.recorded, start: r.start, seed: 1000 + i }));
  arena.scenarios(count, seedStart).forEach((sc, i) => jobs.push({ id: `random-${sc.seed}`, scenario: sc, seed: 5000 + i }));
  if (!jobs.length) { console.error(`${dir} 下没有可用的录像牌。先跑 node tools/fetch-replays.js，或用 --replay-dir 指向别的目录`); process.exit(1); }
  const workers = Number(get('--workers', 8)), chunks = Array.from({ length: Math.min(workers, jobs.length) }, () => []);
  jobs.forEach((j, i) => chunks[i % chunks.length].push(j));
  const t0 = Date.now();
  Promise.all(chunks.map((part) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'pairs', jobs: part, opts: { flags, policies } } });
    w.on('message', resolve); w.on('error', reject);
  }))).then((parts) => {
    const rows = parts.flat(), bad = rows.filter((r) => r.error || !r.sim.default || r.sim.default.error);
    if (bad.length) console.log(`默认重打出错 ${bad.length} 局：` + bad.slice(0, 3).map((r) => `${r.id} ${r.error || r.sim.default.error}`).join('；'));
    const ok = rows.filter((r) => !bad.includes(r));
    const mean = (xs) => xs.reduce((x, y) => x + y, 0) / (xs.length || 1);
    const sd = (xs) => { const m = mean(xs); return Math.sqrt(xs.reduce((n, x) => n + (x - m) ** 2, 0) / Math.max(1, xs.length - 1)); };
    const signP = (gw, gl) => {
      const n = gw + gl;
      if (!n) return '-';
      const z = Math.abs(gw - gl) / Math.sqrt(n), t = 1 / (1 + 0.2316419 * z), d = 0.3989423 * Math.exp(-z * z / 2);
      return (2 * d * t * (0.3193815 + t * (-0.3565644 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))).toFixed(3);
    };
    const made = (s) => s.dealerPts >= s.contract;
    const describe = (label, sums) => {
      const n = sums.length, all = sums.flatMap((s) => s.fates), per = (f) => mean(sums.map(f));
      const together = all.filter((p) => p.status === 'together'), won = together.filter((p) => p.won), split = all.filter((p) => p.status === 'split');
      console.log(`${label}：${n} 局；带分最大对子 ${all.length} 个（${sums.filter((s) => s.fates.length).length} 局有；场均 ${(all.length / n).toFixed(3)} 个、${per((s) => s.fates.reduce((m, p) => m + p.pts, 0)).toFixed(2)} 分）`);
      console.log(`  对子结局：整对出 ${together.length}（赢墩 ${won.length}，其中庄家自己领 ${together.filter((p) => p.led).length}，兑现墩号 T1 ${won.filter((p) => p.trick === 1).length} / T2 ${won.filter((p) => p.trick === 2).length} / T3~5 ${won.filter((p) => p.trick >= 3 && p.trick <= 5).length} / T6 以后 ${won.filter((p) => p.trick >= 6).length}；这些赢墩场均给庄家 ${per((s) => s.fates.filter((p) => p.status === 'together' && p.won).reduce((m, p) => m + p.pts, 0)).toFixed(2)} 分）| 拆开 ${split.length}（拆出来的牌被闲家吃住 ${split.reduce((m, p) => m + p.captured, 0)} 张）| 没出全 ${all.filter((p) => p.status === 'unplayed').length}`);
      console.log(`  闲家领副牌对子场均 ${per((s) => s.defPairLeads).toFixed(2)} 次；被庄家更大的对子盖走 场均 ${per((s) => s.coverCount).toFixed(3)} 次、${per((s) => s.coverPts).toFixed(2)} 分（其中盖的是带分对：场均 ${per((s) => s.coverPoint).toFixed(2)} 分）| 庄家整对出带分对子并赢墩 场均 ${per((s) => s.dealerPairCash).toFixed(2)} 分`);
    };
    if (ok.some((r) => r.recorded)) describe('录像（真人庄家对当时的 AI 闲家）', ok.map((r) => r.recorded));
    const base = ok.map((r) => r.sim.default);
    describe(`重打·默认（开关 ${JSON.stringify(flags)}）`, base);
    console.log(`  默认结果：庄家场均 ${mean(base.map((s) => s.dealerPts)).toFixed(1)}，成庄 ${base.filter(made).length}，闲家胜 ${base.filter((s) => s.win).length}`);
    for (const name of policies) {
      const sel = ok.filter((r) => r.sim[name] && !r.sim[name].error);
      if (sel.length !== ok.length) console.log(`  [${name}] 有 ${ok.length - sel.length} 局出错：` + ok.filter((r) => !sel.includes(r)).slice(0, 2).map((r) => r.sim[name] && r.sim[name].error).join('；'));
      const cmp = (label, idx) => {
        const a = idx.map((i) => sel[i].sim[name]), b = idx.map((i) => sel[i].sim.default), d = a.map((x, i) => x.dealerPts - b[i].dealerPts);
        const gw = a.filter((x, i) => x.win && !b[i].win).length, gl = a.filter((x, i) => !x.win && b[i].win).length;
        const cash = (xs) => mean(xs.map((x) => x.fates.filter((p) => p.status === 'together' && p.won).reduce((m, p) => m + p.pts, 0)));
        console.log(`  [${name}] ${label} ${a.length} 局：庄分差 ${mean(d) >= 0 ? '+' : ''}${mean(d).toFixed(2)} ± ${(1.96 * sd(d) / Math.sqrt(d.length)).toFixed(2)} | 闲家胜 ${a.filter((x) => x.win).length}（默认 ${b.filter((x) => x.win).length}；新赢/新输 ${gw}/${gl}，p=${signP(gw, gl)}）| 成庄 ${a.filter(made).length}（${b.filter(made).length}）| 对子拆开 ${a.flatMap((x) => x.fates).filter((p) => p.status === 'split').length}、兑现 ${a.flatMap((x) => x.fates).filter((p) => p.status === 'together' && p.won).length}（默认 ${b.flatMap((x) => x.fates).filter((p) => p.status === 'together' && p.won).length}）| 从这些对子赢的分 场均 ${cash(a).toFixed(2)}（默认 ${cash(b).toFixed(2)}）| 改了领出 ${mean(a.map((x) => x.forced)).toFixed(2)} 次/局`);
      };
      const idx = sel.map((_, i) => i);
      cmp('全部', idx);
      cmp('有带分最大对子的牌', idx.filter((i) => sel[i].pairs > 0));
      cmp('没有的牌', idx.filter((i) => sel[i].pairs === 0));
    }
    console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
    if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify(rows));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { pairsOf, topPointPairs, analyzeTricks, fate, summarize, recorded, simulate, makeOraclePolicy, makeUserPolicy };
