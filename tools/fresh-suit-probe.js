/**
 * tools/fresh-suit-probe.js —— 闲家拿到牌权、某门副牌还一张没出过时：线上闲家现在领什么，
 * 庄家（真人模型，产品路径 S19）在那门留了什么。只做描述，不改策略。
 *
 * 用法：node tools/fresh-suit-probe.js [--count 200] [--seed-start 400001] [--workers 20] [--all-ai] [--flags AI_S18=0,…]
 *        [--replay-dir replay-data/holdout] [--dump <json>]
 *
 * 「没出过」= 到这一手为止，全场没有出过这门副牌的任何一张（含垫牌）；放宽成「只是没人领过这门」试过，没有增益。
 * 庄家的真实持牌只用于统计，不是策略能读到的信息。
 * --replay-dir：不用随机牌，改用那个目录顶层带结算、真人当庄的录像牌（合同、主牌、埋底照录像，所以庄家的留牌是真人自己
 * 埋的），之后由陪练庄家（真人模型）接着打；replay-data/ 是台账那一批，replay-data/holdout 是之后上传的样本外牌。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');
const arena = require('./ai-arena');
const cal = require('./human-style-calibrate');
const { loadShared, imitationDealer } = require('./human-imitation');

const SUITS = ['S', 'H', 'C', 'D'];
const mean = (xs) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);
const pct = (n, d) => (d ? (n / d * 100).toFixed(1) + '%' : '-');

/** 一手牌的结构：对子组 / 散张组，各自的分 */
function structure(cards, cfg) {
  const g = new Map();
  for (const c of cards) {
    const k = `${c.suit}-${c.rank}`;
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(c);
  }
  const groups = [...g.values()], pairs = groups.filter((l) => l.length >= 2), singles = groups.filter((l) => l.length === 1);
  const pts = (cs) => cs.reduce((n, l) => n + pointsOf(l, cfg), 0);
  return { n: cards.length, pairs: pairs.length, singles: singles.length, pairPts: pts(pairs), singlePts: pts(singles),
    pairOnly: pairs.length > 0 && singles.length === 0 };
}

function playOne(scenario, seed, opts) {
  const dealer = imitationDealer({ product: true }), prep = imitationDealer({ product: true });
  const start = scenario.start || arena.prepare(scenario, prep, prep); // 录像牌（--replay-dir）直接从出牌阶段的开局打
  const attacker = new (loadShared(opts.flags || {}))('normal');
  const ti = start.trumpInfo, cfg = start.config, dealerIdx = start.dealerIdx;
  const first = structure(start.players[dealerIdx].hand.filter((c) => domainOf(c, ti) !== 'TRUMP'), cfg);
  const opening = { trumps: start.players[dealerIdx].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length,
    side: first.n, pairs: first.pairs, singles: first.singles, pairPts: first.pairPts, singlePts: first.singlePts,
    voids: SUITS.filter((s) => !start.players[dealerIdx].hand.some((c) => domainOf(c, ti) === s)).length,
    bottomPts: pointsOf(start.bottomCards, cfg), contract: start.contractScore };
  const leads = [], pending = [];
  const decide = attacker.decidePlay;
  /** 上一手领出的那一墩打完后记下结果：庄家跟了什么、有没有拆对、墩归谁 */
  const settle = (state) => {
    for (const p of pending) {
      const t = state.completedTricks.find((x) => x.plays.length && x.plays[0].playerIdx === p.seat
        && x.plays[0].cards.every((c) => p.ids.has(c.id)));
      if (!t) continue;
      const dp = t.plays.find((x) => x.playerIdx === dealerIdx);
      const followed = dp.cards.filter((c) => domainOf(c, state.trumpInfo) === p.suit);
      const fromPair = followed.some((c) => p.before.get(`${c.suit}-${c.rank}`) >= 2);
      Object.assign(p.lead, {
        dealerVoid: followed.length === 0, dealerBrokePair: fromPair,
        dealerForced: fromPair && p.loose === 0, dealerPts: pointsOf(followed, cfg),
        kept: t.winnerIdx !== dealerIdx, trickPts: t.points, dealerTookPts: t.winnerIdx === dealerIdx ? t.points : 0
      });
      pending.splice(pending.indexOf(p), 1);
    }
  };
  attacker.decidePlay = function (state, seat, rng) {
    settle(state);
    const cards = decide.call(this, state, seat, rng);
    if (seat !== dealerIdx && !state.currentTrick) {
      const played = { S: 0, H: 0, C: 0, D: 0 }, led = { S: 0, H: 0, C: 0, D: 0 };
      for (const t of state.completedTricks) {
        if (t.leadCombo && !t.leadCombo.isTrump && t.leadCombo.type !== 'eight') led[t.leadCombo.suit]++;
        for (const p of t.plays) for (const c of p.cards) {
          const d = domainOf(c, state.trumpInfo);
          if (d !== 'TRUMP') played[d]++;
        }
      }
      const hand = state.players[seat].hand, dealerHand = state.players[dealerIdx].hand;
      const combo = parseCombo(cards, state.trumpInfo, cfg);
      const fresh = SUITS.filter((s) => played[s] === 0 && hand.some((c) => domainOf(c, state.trumpInfo) === s));
      const rec = {
        trick: state.completedTricks.length + 1, h: hand.length,
        lead: { type: combo ? combo.type : 'mixed', trump: !!(combo && combo.isTrump), suit: combo ? combo.suit : '',
          fresh: !!(combo && !combo.isTrump && played[combo.suit] === 0), pts: pointsOf(cards, cfg),
          breaksPair: !!(combo && combo.type === 'single') && hand.some((h) => h !== cards[0] && h.suit === cards[0].suit && h.rank === cards[0].rank),
          n: cards.length },
        freshCount: fresh.length, neverLedCount: SUITS.filter((s) => led[s] === 0 && hand.some((c) => domainOf(c, state.trumpInfo) === s)).length,
        fresh: fresh.map((s) => {
          const mine = structure(hand.filter((c) => domainOf(c, state.trumpInfo) === s), cfg);
          const theirs = structure(dealerHand.filter((c) => domainOf(c, state.trumpInfo) === s), cfg);
          return { suit: s, mine, dealer: theirs, dealerVoid: theirs.n === 0, dealerPairs: theirs.pairs,
            dealerPairPts: theirs.pairPts, dealerPairOnly: theirs.pairOnly, dealerTop: theirs.n ? Math.max(...dealerHand.filter((c) => domainOf(c, state.trumpInfo) === s).map((c) => strengthInDomain(c, state.trumpInfo))) : 0 };
        })
      };
      leads.push(rec);
      if (rec.lead.fresh && rec.lead.type === 'single') {
        const before = new Map();
        dealerHand.filter((c) => domainOf(c, state.trumpInfo) === rec.lead.suit)
          .forEach((c) => before.set(`${c.suit}-${c.rank}`, (before.get(`${c.suit}-${c.rank}`) || 0) + 1));
        pending.push({ seat, suit: rec.lead.suit, ids: new Set(cards.map((c) => c.id)), before,
          loose: [...before.values()].filter((n) => n === 1).length, lead: rec.lead });
      }
    }
    return cards;
  };
  const res = cal.playGame(start, seed, dealer, attacker, { allAI: !!opts.allAI });
  return { seed: scenario.seed === undefined ? scenario.id : scenario.seed, opening, leads, res };
}

/** --replay-dir：目录顶层带结算、真人当庄的录像牌，走到出牌阶段的开局（埋底照录像）。和 tools/human-like-bench.js 的录像牌同口径 */
function recordedDeals(dir) {
  const { deserializeState } = require('../miniprogram/core/state');
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
    if (!rec.settlement || deserializeState(rec.initial).players.findIndex((p) => p.isHuman) !== rec.settlement.dealerIdx) continue;
    const s = cal.toStates(rec);
    if (s) out.push({ id: f, start: s.start });
  }
  return out;
}

function report(games) {
  const L = games.flatMap((g) => g.leads.map((l) => ({ ...l, seed: g.seed })));
  const withFresh = L.filter((l) => l.freshCount > 0);
  const by = (xs, fn) => { const m = new Map(); xs.forEach((x) => { const k = fn(x); m.set(k, (m.get(k) || 0) + 1); }); return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}（${pct(n, xs.length)}）`).join(' | '); };
  const out = [];
  out.push(`${games.length} 局；庄家开局：主 ${mean(games.map((g) => g.opening.trumps)).toFixed(1)} 张、副 ${mean(games.map((g) => g.opening.side)).toFixed(1)} 张` +
    `（对子 ${mean(games.map((g) => g.opening.pairs)).toFixed(2)} 组带 ${mean(games.map((g) => g.opening.pairPts)).toFixed(1)} 分，散 ${mean(games.map((g) => g.opening.singles)).toFixed(2)} 张带 ${mean(games.map((g) => g.opening.singlePts)).toFixed(1)} 分），` +
    `开局缺门 ${mean(games.map((g) => g.opening.voids)).toFixed(2)} 个，底分 ${mean(games.map((g) => g.opening.bottomPts)).toFixed(1)}，合同均 ${mean(games.map((g) => g.opening.contract)).toFixed(1)}`);
  out.push(`闲家领出共 ${L.length} 次（场均 ${(L.length / games.length).toFixed(2)}），其中手里有没出过的副门 ${withFresh.length} 次（场均 ${(withFresh.length / games.length).toFixed(2)}，涉及 ${games.filter((g) => g.leads.some((l) => l.freshCount > 0)).length} 局）；` +
    `按没领过口径 ${L.filter((l) => l.neverLedCount > 0).length} 次`);
  out.push(`  这些时候线上领的：${by(withFresh, (l) => l.lead.trump ? '主牌' : l.lead.fresh ? `没出过的门·${l.lead.type}` : `出过的门·${l.lead.type}`)}`);
  out.push(`  没出过的门里单张：拆自己的对 ${withFresh.filter((l) => l.lead.fresh && l.lead.type === 'single' && l.lead.breaksPair).length}、带分 ${withFresh.filter((l) => l.lead.fresh && l.lead.type === 'single' && l.lead.pts > 0).length}`);
  out.push(`  第几墩：${by(withFresh, (l) => `第${l.trick}墩`)}`);
  const F = withFresh.flatMap((l) => l.fresh);
  out.push(`手里有的没出过的门共 ${F.length} 门次：庄家在这门 缺门 ${pct(F.filter((f) => f.dealerVoid).length, F.length)} | 只有对子 ${pct(F.filter((f) => f.dealerPairOnly).length, F.length)} | 有对有散 ${pct(F.filter((f) => !f.dealerVoid && f.dealerPairs > 0 && !f.dealerPairOnly).length, F.length)} | 只有散牌 ${pct(F.filter((f) => !f.dealerVoid && f.dealerPairs === 0).length, F.length)}；` +
    `庄家对子组均 ${mean(F.map((f) => f.dealerPairs)).toFixed(2)}、对子分均 ${mean(F.map((f) => f.dealerPairPts)).toFixed(1)}`);
  out.push(`  我在这门：只有对子 ${pct(F.filter((f) => f.mine.pairOnly).length, F.length)} | 有散有对 ${pct(F.filter((f) => !f.mine.pairOnly && f.mine.pairs > 0).length, F.length)} | 只有散牌 ${pct(F.filter((f) => f.mine.pairs === 0).length, F.length)}`);
  const first = games.map((g) => g.leads.find((l) => l.freshCount > 0)).filter(Boolean);
  out.push(`每局第一次遇到这种局面 ${first.length} 次：线上领 ${by(first, (l) => l.lead.trump ? '主牌' : l.lead.fresh ? `没出过的门·${l.lead.type}` : `出过的门·${l.lead.type}`)}`);
  // 没出过的门里领出去的那一墩：庄家跟了什么、有没有拆对、墩归谁
  const S = withFresh.filter((l) => l.lead.fresh && l.lead.type === 'single' && l.lead.dealerVoid !== undefined);
  if (S.length) {
    out.push(`没出过的门里领单张 ${S.length} 墩：庄家缺门（将吃或垫牌）${pct(S.filter((l) => l.lead.dealerVoid).length, S.length)} | 庄家跟牌时拆了自己的对子 ${pct(S.filter((l) => l.lead.dealerBrokePair).length, S.length)}` +
      `（其中手里只剩对子、不得不拆 ${S.filter((l) => l.lead.dealerForced).length} 墩）| 庄家这张带分 ${pct(S.filter((l) => l.lead.dealerPts > 0).length, S.length)}、场均送出 ${mean(S.map((l) => l.lead.dealerPts)).toFixed(2)} 分`);
    out.push(`  墩的归属：闲家留下牌权 ${pct(S.filter((l) => l.lead.kept).length, S.length)} | 庄家赢回 ${pct(S.filter((l) => !l.lead.kept).length, S.length)}（其中吃到分的 ${S.filter((l) => !l.lead.kept && l.lead.dealerTookPts > 0).length} 墩、场均 ${mean(S.filter((l) => !l.lead.kept).map((l) => l.lead.dealerTookPts)).toFixed(1)} 分）| 这一墩闲家得分场均 ${mean(S.map((l) => (l.lead.kept ? l.lead.trickPts : 0))).toFixed(2)}`);
  }
  return out.join('\n');
}

if (!isMainThread && workerData && workerData.task === 'fresh-probe') {
  parentPort.postMessage(workerData.scenarios.map((sc, i) => playOne(sc, 7000 + workerData.offset + i, workerData.opts)));
} else if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const flags = {};
  String(get('--flags', '')).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
    const j = kv.indexOf('='); if (j > 0) flags[kv.slice(0, j)] = kv.slice(j + 1);
  });
  const count = Number(get('--count', 200)), seedStart = Number(get('--seed-start', 400001)), workers = Number(get('--workers', 20));
  const opts = { allAI: args.includes('--all-ai'), flags };
  const replayDir = get('--replay-dir', '');
  const jobs = replayDir ? recordedDeals(path.resolve(replayDir)) : arena.scenarios(count, seedStart);
  const chunks = Array.from({ length: Math.min(workers, jobs.length) }, () => []);
  jobs.forEach((sc, i) => chunks[i % chunks.length].push(sc));
  const t0 = Date.now();
  Promise.all(chunks.map((part, i) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'fresh-probe', scenarios: part, offset: i * 100000, opts } });
    w.on('message', resolve);
    w.on('error', reject);
  }))).then((parts) => {
    const games = parts.flat();
    const ref = games.map((g) => g.res);
    console.log(`${opts.allAI ? '全 AI 对局' : '真人当庄模式'}；${replayDir ? `录像牌 ${path.basename(path.resolve(replayDir))}（埋底照录像）` : `随机牌 ${count} 副`}；开关 ${JSON.stringify(flags)}；庄家场均 ${mean(ref.map((r) => r.dealerPts)).toFixed(1)} | 成庄 ${ref.filter((r) => r.dealerPts >= r.contract).length} | 闲家胜 ${ref.filter((r) => r.win).length}；耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
    console.log(report(games));
    if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify(games));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { structure, playOne, report };
