/**
 * tools/regret-critic.js —— AI 决策悔值审计器（PIMC 口径，不做事后诸葛亮）。
 *
 * 对牌谱里的每一个 AI 决策：
 *   1) 站在该 AI 当刻视角，只用「本家手牌 + 公开历史（示缺门、各家张数、无对证据）」
 *      采样 W 个与公开信息一致的可能世界（其余席位手牌 + 未知底牌）；
 *   2) 在同一组世界里，分别以「AI 实战选择」和「其它合法选择」作为根出牌，
 *      其后全员用项目自带基线贪心 rollout（_r3RolloutMove，与 R3/R7 推演同款）打到收局；
 *   3) 悔值 = 最优替代的期望「庄家终局分 − 合同分」− 实战选择的期望（庄家取正、闲家取负），
 *      同世界配对给出 t 值；另统计合同胜率变化。
 * 第一遍是小样本筛查（对噪声乐观），显著项必须用 --recheck 大样本复核后才算数。
 *
 * 用法：
 *   node tools/regret-critic.js [--worlds 12] [--workers 5] [--maxalts 10] [--games 1,2,3]
 *   node tools/regret-critic.js --recheck [--worlds 64]      # 复核首遍悔值前 400 的决策
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { createConfig } = require('../miniprogram/engine/config');
const RULE_CONFIG_FILE = require('../miniprogram/rule-config');
const { createInitialState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { buildDeck } = require('../miniprogram/engine/deck');
const { parseCombo, domainOf, pointsOf, strengthInDomain } = require('../miniprogram/engine/combo');
const { cardKey, pointValue } = require('../miniprogram/engine/card');
const { resolveTrick } = require('../miniprogram/engine/trick');
const { legalMoves } = require('../miniprogram/engine/validate');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { createRng } = require('../miniprogram/utils/random');

const cfg = createConfig(RULE_CONFIG_FILE);
const ME = 0;
const SYM = { S: '♠', H: '♥', C: '♣', D: '♦', TRUMP: '主' };
const SEAT_NAME = ['我', '东', '北', '西'];
const cardStr = (c) => (c.isJoker ? (c.rank === 'BJ' ? '大' : '小') : SYM[c.suit] + c.rank);
const fmtCards = (cs) => cs.map(cardStr).join('');
const playKeyOf = (cs) => cs.map(cardKey).sort().join('|');
const DECK = buildDeck(cfg);
const baseline = new GreedyStrategy('normal');
const aiView = new SharedAttackStrategy('normal');

/* ---------------- 牌谱重放 ---------------- */
function findCards(anyHands, ids) {
  return ids.map((id) => {
    for (const h of anyHands) { const c = h.find((x) => x.id === id); if (c) return c; }
    throw new Error(`missing ${id}`);
  });
}

function replayGame(g, onDecision) {
  const rng = createRng(g.seed);
  let st = createInitialState(cfg, null, rng, { dealerIdx: g.firstBidder });
  for (let d = 0; d < g.deals; d++) {
    if (st.phase === 'INIT_DEAL') st = transition(st, { type: 'DEAL', rng });
    if (d < g.deals - 1) for (let k = 0; k < 4; k++) st = transition(st, { type: 'PASS_BID', playerIdx: st.turnIdx, ts: 0 });
  }
  for (const b of g.bidHistory) {
    st = transition(st, b.score === null
      ? { type: 'PASS_BID', playerIdx: b.seat, ts: 0 }
      : { type: 'SCORE_BID', playerIdx: b.seat, score: b.score, ts: 0 });
  }
  st = transition(st, { type: 'CHOOSE_TRUMP', playerIdx: g.dealerIdx, suit: g.trumpSuit, ts: 0 });
  st = transition(st, { type: 'BURY', playerIdx: g.dealerIdx, cards: findCards(st.players.map((p) => p.hand), g.buryCards.cards), ts: 0 });
  for (const tr of g.tricks) {
    for (let pi = 0; pi < tr.plays.length; pi++) {
      const pl = tr.plays[pi];
      if (onDecision) onDecision(st, tr, pi, pl);
      st = transition(st, { type: 'PLAY', playerIdx: pl.seat, cards: findCards(st.players.map((p) => p.hand), pl.cards), ts: 0 });
    }
  }
  return st;
}

/* ---------------- 公开信息视图 + 一致世界采样 ---------------- */
function publicView(st, seat) {
  const ti = st.trumpInfo;
  const dealerIdx = st.sanDaYiTeams ? st.sanDaYiTeams.dealer : st.dealerIdx;
  const isDealer = seat === dealerIdx;
  const known = new Set(st.players[seat].hand.map((c) => c.id));
  const voids = [new Set(), new Set(), new Set(), new Set()];
  const noPairs = [new Set(), new Set(), new Set(), new Set()];
  let dealerBank = (st.penaltyPoints && st.penaltyPoints.dealer) || 0;
  st.completedTricks.forEach((t) => {
    t.plays.forEach((p) => p.cards.forEach((c) => known.add(c.id)));
    if (t.winnerIdx === dealerIdx) dealerBank += t.points;
  });
  const all = st.completedTricks.concat(st.currentTrick ? [st.currentTrick] : []);
  for (const t of all) {
    const lead = t.leadCombo;
    if (!lead || lead.type === 'eight') continue;
    for (const p of t.plays) {
      if (p.playerIdx === t.leadPlayerIdx) continue;
      const fol = p.cards.filter((c) => domainOf(c, ti) === lead.suit).length;
      if (fol < lead.n) voids[p.playerIdx].add(lead.suit);
      if (cfg.mustFollowPairAsPair && lead.type === 'pair') {
        const co = parseCombo(p.cards, ti, cfg);
        if (fol < 2 || !co || co.type !== 'pair') noPairs[p.playerIdx].add(lead.suit);
      }
    }
  }
  if (st.currentTrick) st.currentTrick.plays.forEach((p) => p.cards.forEach((c) => known.add(c.id)));
  if (isDealer) st.bottomCards.forEach((c) => known.add(c.id));
  return { ti, dealerIdx, isDealer, voids, noPairs, unseen: DECK.filter((c) => !known.has(c.id)), dealerBank };
}

function sampleWorlds(view, st, seat, W, rng) {
  const ti = view.ti;
  const others = [0, 1, 2, 3].filter((s) => s !== seat);
  const sizes = others.map((s) => st.players[s].hand.length);
  const bottomSize = view.isDealer ? 0 : cfg.bottomCards;
  if (sizes.reduce((a, b) => a + b, 0) + bottomSize !== view.unseen.length) return [];
  const worlds = [];
  for (let t = 0; t < 600 && worlds.length < W; t++) {
    const pool = rng.shuffle(view.unseen);
    const used = new Set(), hands = [];
    let fail = false;
    for (let k = 0; k < others.length && !fail; k++) {
      const take = [];
      for (const c of pool) {
        if (take.length >= sizes[k]) break;
        if (used.has(c.id) || view.voids[others[k]].has(domainOf(c, ti))) continue;
        used.add(c.id);
        take.push(c);
      }
      if (take.length < sizes[k]) fail = true;
      else hands.push(take);
    }
    if (fail) continue;
    for (let k = 0; k < others.length && !fail; k++) {
      for (const suit of view.noPairs[others[k]]) {
        const cnt = new Map();
        hands[k].filter((c) => domainOf(c, ti) === suit).forEach((c) => cnt.set(cardKey(c), (cnt.get(cardKey(c)) || 0) + 1));
        if ([...cnt.values()].some((n) => n >= 2)) fail = true;
      }
    }
    if (fail) continue;
    worlds.push({ hands, bottom: view.isDealer ? st.bottomCards.slice() : pool.filter((c) => !used.has(c.id)) });
  }
  return worlds;
}

/* ---------------- 候选枚举（单/对全量，甩牌用引擎代表集） ---------------- */
function enumerateAlternatives(st, seat) {
  const hand = st.players[seat].hand, ti = st.trumpInfo;
  const out = new Map();
  const add = (cs) => { const k = playKeyOf(cs); if (!out.has(k)) out.set(k, cs); };
  const group = (cards) => {
    const byKey = new Map();
    cards.forEach((c) => { const k = cardKey(c); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(c); });
    return byKey;
  };
  const lead = st.currentTrick && st.currentTrick.plays.length ? st.currentTrick.leadCombo : null;
  if (!lead) {
    group(hand).forEach((l) => { add([l[0]]); if (l.length >= 2) add([l[0], l[1]]); });
    for (const cs of legalMoves(st, seat)) if (parseCombo(cs, ti, cfg).type === 'throw') add(cs);
    return [...out.values()];
  }
  const n = lead.n, dom = lead.suit;
  if (lead.type === 'eight') return legalMoves(st, seat);
  const mine = hand.filter((c) => domainOf(c, ti) === dom), rest = hand.filter((c) => domainOf(c, ti) !== dom);
  if (mine.length >= n) {
    if (lead.type === 'single') { mine.forEach((c) => add([c])); return [...out.values()]; }
    if (lead.type === 'pair') {
      const pairs = [];
      group(mine).forEach((l) => { if (l.length >= 2) pairs.push([l[0], l[1]]); });
      if (pairs.length) pairs.forEach(add);
      else for (let i = 0; i < mine.length; i++) for (let j = i + 1; j < mine.length; j++) add([mine[i], mine[j]]);
      return [...out.values()];
    }
    for (const cs of legalMoves(st, seat)) add(cs);
    return [...out.values()];
  }
  const need = n - mine.length;
  if (need === 1) rest.forEach((c) => add(mine.concat([c])));
  else if (need === 2) { for (let i = 0; i < rest.length; i++) for (let j = i + 1; j < rest.length; j++) add(mine.concat([rest[i], rest[j]])); }
  else for (const cs of legalMoves(st, seat)) add(cs);
  return [...out.values()];
}

function capAlternatives(alts, chosen, maxAlts, ti) {
  const chosenKey = playKeyOf(chosen);
  const others = alts.filter((cs) => playKeyOf(cs) !== chosenKey);
  if (others.length + 1 <= maxAlts) return alts.slice();
  const rank = (cs) => pointsOf(cs, cfg) * 3 + Math.max(...cs.map((c) => strengthInDomain(c, ti))) / 100;
  others.sort((a, b) => rank(b) - rank(a));
  const picked = [chosen], step = others.length / (maxAlts - 1);
  for (let i = 0; i < maxAlts - 1; i++) picked.push(others[Math.min(others.length - 1, Math.floor(i * step))]);
  return [...new Map(picked.map((cs) => [playKeyOf(cs), cs])).values()];
}

/* ---------------- 快速模拟（基线贪心 rollout） ---------------- */
function makeSim(st, view, world, seat) {
  const others = [0, 1, 2, 3].filter((s) => s !== seat);
  const cur = st.currentTrick ? {
    leadPlayerIdx: st.currentTrick.leadPlayerIdx, leadCombo: st.currentTrick.leadCombo,
    plays: st.currentTrick.plays.map((p) => ({ playerIdx: p.playerIdx, cards: p.cards.slice(), combo: p.combo })),
    winnerIdx: null, points: 0
  } : null;
  return {
    config: cfg, trumpInfo: view.ti, playOrder: st.playOrder.slice(),
    players: [0, 1, 2, 3].map((s) => ({ hand: s === seat ? st.players[s].hand.slice() : world.hands[others.indexOf(s)].slice() })),
    completedTricks: [], currentTrick: cur, dealerIdx: view.dealerIdx, sanDaYiTeams: st.sanDaYiTeams,
    emptyVoidSuits: new Set(), fullRollout: true, dPts: view.dealerBank,
    bottomPts: world.bottom.reduce((x, c) => x + pointValue(c, cfg), 0), contract: st.contractScore
  };
}

function applyMove(sim, seat, cards) {
  const ids = new Set(cards.map((c) => c.id));
  sim.players[seat].hand = sim.players[seat].hand.filter((c) => !ids.has(c.id));
  const combo = parseCombo(cards, sim.trumpInfo, cfg);
  if (!sim.currentTrick) sim.currentTrick = { leadPlayerIdx: seat, leadCombo: combo, plays: [{ playerIdx: seat, cards, combo }], winnerIdx: null, points: 0 };
  else sim.currentTrick.plays.push({ playerIdx: seat, cards, combo });
  if (sim.currentTrick.plays.length === 4) {
    const t = sim.currentTrick;
    resolveTrick(t, sim.trumpInfo, cfg);
    if (t.winnerIdx === sim.dealerIdx) sim.dPts += t.points;
    sim.completedTricks.push(t);
    sim.currentTrick = null;
    return t.winnerIdx;
  }
  return sim.playOrder[(sim.playOrder.indexOf(seat) + 1) % 4];
}

/** 返回庄家终局分；异常返回 null */
function rollout(st, view, world, seat, rootCards) {
  try {
    const sim = makeSim(st, view, world, seat);
    let toAct = applyMove(sim, seat, rootCards);
    const budget = { n: 0, limit: 4000 };
    let guard = 0;
    while (sim.currentTrick || sim.players.some((p) => p.hand.length > 0)) {
      if (guard++ > 400) return null;
      toAct = applyMove(sim, toAct, baseline._r3RolloutMove(sim, toAct, budget));
    }
    if (sim.completedTricks[sim.completedTricks.length - 1].winnerIdx === sim.dealerIdx) sim.dPts += sim.bottomPts;
    return sim.dPts;
  } catch (e) { return null; }
}

/* ---------------- 单决策审计 ---------------- */
function typeOf(cards, ti) {
  const co = parseCombo(cards, ti, cfg);
  const allTrump = cards.every((c) => domainOf(c, ti) === 'TRUMP');
  const dom = !co ? (allTrump ? '主混' : '混') : co.type === 'eight' ? '八甩' : (co.isTrump ? '主' : SYM[co.suit]) + co.type;
  return { dom, pts: pointsOf(cards, cfg), type: co ? co.type : 'mixed', trump: co ? co.isTrump : allTrump };
}

function describeTrick(st) {
  const t = st.currentTrick;
  if (!t || !t.plays.length) return null;
  const probe = { leadPlayerIdx: t.leadPlayerIdx, leadCombo: t.leadCombo, plays: t.plays.map((p) => ({ ...p, cards: p.cards.slice() })), winnerIdx: null, points: 0 };
  resolveTrick(probe, st.trumpInfo, cfg);
  return { winner: probe.winnerIdx, pts: t.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0) };
}

function auditDecision(st, g, tr, pi, pl, opts) {
  const seat = pl.seat, ti = st.trumpInfo;
  const chosen = findCards([st.players[seat].hand], pl.cards);
  const isLead = !st.currentTrick || !st.currentTrick.plays.length;
  const chosenCo = parseCombo(chosen, ti, cfg) || { type: 'mixed' };
  if (chosenCo.type === 'eight' || (st.currentTrick && st.currentTrick.leadCombo.type === 'eight')) return null;
  const alts = enumerateAlternatives(st, seat);
  if (alts.length <= 1) return null;
  if (isLead) for (const cs of alts) if (parseCombo(cs, ti, cfg).type === 'throw' && cs.length !== st.players[seat].hand.length) { /* 甩牌领出合法性依赖暗牌：剔除 */ }
  const movesAll = capAlternatives(alts, chosen, opts.maxAlts, ti);
  const moves = movesAll.filter((cs) => !(isLead && parseCombo(cs, ti, cfg).type === 'throw'));
  if (moves.length <= 1 || !moves.some((cs) => playKeyOf(cs) === playKeyOf(chosen))) return null;
  const view = publicView(st, seat);
  const worlds = sampleWorlds(view, st, seat, opts.worlds, createRng((((g.seed * 7919 + tr.no * 131 + pi * 17 + seat * 3) >>> 0) + (opts.wseed || 0)) || 1));
  if (worlds.length < 4) return null;
  const D = [];
  for (let w = 0; w < worlds.length; w++) {
    const row = [];
    for (const mv of moves) row.push(rollout(st, view, worlds[w], seat, mv));
    D.push(row);
  }
  const valid = D.filter((row) => row.every((x) => x !== null));
  const W = valid.length;
  if (W < 4) return null;
  const isDealer = seat === view.dealerIdx, sign = isDealer ? 1 : -1, contract = st.contractScore;
  const mean = (m) => valid.reduce((s, row) => s + row[m], 0) / W;
  const winRate = (m) => valid.reduce((s, row) => s + ((row[m] >= contract) === isDealer ? 1 : 0), 0) / W;
  const cIdx = moves.findIndex((cs) => playKeyOf(cs) === playKeyOf(chosen));
  let best = -1, bestScore = -Infinity;
  for (let m = 0; m < moves.length; m++) {
    if (m === cIdx) continue;
    const score = sign * (mean(m) - mean(cIdx)) + 30 * (winRate(m) - winRate(cIdx));
    if (score > bestScore) { bestScore = score; best = m; }
  }
  const diffs = valid.map((row) => sign * (row[best] - row[cIdx]));
  const meanD = diffs.reduce((a, b) => a + b, 0) / W;
  const sd = Math.sqrt(diffs.reduce((s, d) => s + (d - meanD) ** 2, 0) / Math.max(1, W - 1));
  const se = sd / Math.sqrt(W);
  // AI 自己的候选集里有没有这个更优选择
  let inAICands = true;
  try {
    const ctx = aiView._buildCtx(st, seat);
    const keys = new Set(legalMoves(aiView._playView(st, seat, ctx), seat).map(playKeyOf));
    inAICands = keys.has(playKeyOf(moves[best]));
  } catch (e) { inAICands = true; }
  const tk = describeTrick(st);
  const dealerIdx = view.dealerIdx;
  const c = typeOf(chosen, ti), b = typeOf(moves[best], ti);
  return {
    gid: g.gid, seed: g.seed, trick: tr.no, seat, isDealer, meDealer: g.iAmDealer,
    kind: isLead ? 'lead' : 'follow',
    leadDom: isLead ? '' : (st.currentTrick.leadCombo.isTrump ? '主' : SYM[st.currentTrick.leadCombo.suit]) + st.currentTrick.leadCombo.type,
    handLen: st.players[seat].hand.length, playsBefore: isLead ? 0 : st.currentTrick.plays.length,
    trickPts: tk ? tk.pts : 0, winnerIsDealer: tk ? tk.winner === dealerIdx : null,
    chosen: fmtCards(chosen), chosenDom: c.dom, chosenPts: c.pts,
    best: fmtCards(moves[best]), bestDom: b.dom, bestPts: b.pts,
    regret: +meanD.toFixed(1), se: +se.toFixed(1), t: se > 0 ? +(meanD / se).toFixed(2) : 0,
    winDelta: +(winRate(best) - winRate(cIdx)).toFixed(3),
    chosenMean: +(mean(cIdx)).toFixed(1), bestMean: +(mean(best)).toFixed(1),
    inAICands, W, nMoves: moves.length,
    table: moves.map((mv, m) => `${fmtCards(mv)}:${mean(m).toFixed(0)}`).join(' ')
  };
}

function auditGame(g, opts) {
  const recs = [];
  const only = opts.onlyKeys ? new Set(opts.onlyKeys) : null;
  replayGame(g, (st, tr, pi, pl) => {
    if (pl.seat === ME) return;
    if (only && !only.has(`${g.gid}:${tr.no}:${pl.seat}`)) return;
    try {
      const r = auditDecision(st, g, tr, pi, pl, opts);
      if (r) recs.push(r);
    } catch (e) { /* 单点异常不拖垮全局 */ }
  });
  return recs;
}

/* ---------------- 汇总 ---------------- */
function summarize(recs) {
  const out = { n: recs.length };
  const bucket = (label, list) => {
    const big = list.filter((r) => r.regret >= 10 && r.t >= 2);
    return { n: list.length, big: big.length, lostPts: +big.reduce((s, r) => s + r.regret, 0).toFixed(0) };
  };
  out.byRoleKind = {};
  for (const k of ['meDealer', 'meAttacker']) {
    for (const role of ['dealer', 'attacker']) {
      for (const kind of ['lead', 'follow']) {
        const list = recs.filter((r) => (k === 'meDealer') === r.meDealer && r.isDealer === (role === 'dealer') && r.kind === kind);
        out.byRoleKind[`${k}/${role}/${kind}`] = bucket(k, list);
      }
    }
  }
  out.byChosenType = {};
  for (const r of recs) {
    const key = `${r.kind === 'lead' ? '领' : '跟'}:${r.chosenDom}`;
    if (!out.byChosenType[key]) out.byChosenType[key] = { n: 0, big: 0, lost: 0 };
    out.byChosenType[key].n++;
    if (r.regret >= 10 && r.t >= 2) { out.byChosenType[key].big++; out.byChosenType[key].lost += r.regret; }
  }
  Object.values(out.byChosenType).forEach((v) => { v.lost = +v.lost.toFixed(0); });
  out.notInAICands = recs.filter((r) => !r.inAICands).length;
  out.top = recs.filter((r) => r.regret >= 10 && r.t >= 2).length;
  return out;
}

const fmtRec = (r) => `G${r.gid}(s${r.seed},${r.meDealer ? '我庄局' : 'AI庄局'}) #${r.trick} ${SEAT_NAME[r.seat]}(${r.isDealer ? '庄' : '闲'},剩${r.handLen}) ${r.kind === 'lead' ? '领' : '跟' + r.leadDom + '(墩内' + r.trickPts + '分,' + r.playsBefore + '手已出)'}`
  + ` 出${r.chosen}[${r.chosenDom}] 更优=${r.best}[${r.bestDom}] 悔值=${r.regret}±${r.se} (t=${r.t}) 胜率差=${(r.winDelta * 100).toFixed(0)}pp${r.inAICands ? '' : ' ⚠不在AI候选集'}\n      ${r.table}`;

if (!isMainThread) {
  const o = workerData;
  const data = JSON.parse(fs.readFileSync(o.file, 'utf8'));
  const recs = [];
  for (const gid of o.gids) {
    const g = data.games.find((x) => x.gid === gid);
    if (!g) continue;
    recs.push(...auditGame(g, { worlds: o.worlds, maxAlts: o.maxAlts, wseed: o.wseed, onlyKeys: o.onlyKeys }));
    parentPort.postMessage({ progress: 1 });
  }
  parentPort.postMessage({ recs });
} else if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const opts = { worlds: Number(get('--worlds', 12)), maxAlts: Number(get('--maxalts', 10)), workers: Number(get('--workers', 5)), wseed: Number(get('--wseed', 0)) };
  const file = get('--file', path.join(os.tmpdir(), 'sdy-100-audit.json'));
  const outFile = path.join(os.tmpdir(), 'sdy-regret.json');
  if (args.includes('--recheck')) {
    // 复核模式：只重算首遍标记的决策；--wseed>0 时换一套全新世界，避免选择偏差
    const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    opts.onlyKeys = prev.recs.filter((r) => r.regret >= 10 && r.t >= 2).map((r) => `${r.gid}:${r.trick}:${r.seat}`);
    console.error(`recheck ${opts.onlyKeys.length} decisions, worlds=${opts.worlds}, wseed=${opts.wseed}`);
  }
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  let gids = data.games.map((g) => g.gid);
  if (args.includes('--games')) gids = gids.filter((id) => get('--games', '').split(',').map(Number).includes(id));
  const chunks = Array.from({ length: Math.min(opts.workers, gids.length) }, () => []);
  gids.forEach((id, i) => chunks[i % chunks.length].push(id));
  const t0 = Date.now();
  let done = 0;
  Promise.all(chunks.map((jobs) => new Promise((resolve, reject) => {
    if (!jobs.length) return resolve([]);
    const worker = new Worker(__filename, { workerData: { ...opts, file, gids: jobs } });
    worker.on('message', (m) => {
      if (m.recs) return resolve(m.recs);
      done++;
      if (done % 10 === 0) console.error(`progress ${done}/${gids.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    });
    worker.on('error', reject);
    worker.on('exit', (code) => { if (code) reject(new Error(`worker exit ${code}`)); });
  }))).then((parts) => {
    let recs = parts.flat();
    if (args.includes('--recheck')) {
      // 复核模式：只对首遍（悔值≥10 且 t≥2）的决策用大样本重算
      const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      const keep = new Set(prev.recs.filter((r) => r.regret >= 10 && r.t >= 2).map((r) => `${r.gid}:${r.trick}:${r.seat}`));
      recs = recs.filter((r) => keep.has(`${r.gid}:${r.trick}:${r.seat}`));
      const file2 = path.join(os.tmpdir(), 'sdy-regret-recheck.json');
      fs.writeFileSync(file2, JSON.stringify({ opts, summary: summarize(recs), recs }));
      console.log(JSON.stringify(summarize(recs), null, 2));
      recs.sort((a, b) => b.regret - a.regret);
      recs.slice(0, 80).forEach((r) => console.log(fmtRec(r)));
      console.log('saved', file2);
      return;
    }
    recs.sort((a, b) => b.regret - a.regret);
    fs.writeFileSync(outFile, JSON.stringify({ opts, summary: summarize(recs), recs }));
    console.log(JSON.stringify(summarize(recs), null, 2));
    console.log('saved', outFile, 'elapsed', ((Date.now() - t0) / 1000).toFixed(0) + 's');
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { replayGame, publicView, sampleWorlds, enumerateAlternatives, rollout, auditDecision };
