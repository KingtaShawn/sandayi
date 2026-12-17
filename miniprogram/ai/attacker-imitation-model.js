/**
 * ai/attacker-imitation-model.js —— 真人「闲家」牌路模型（S18）：特征提取 + 小网络前向 + 修正。
 *
 * 由 tools/attacker-imitation.js 用真人当闲家的 752 个出牌决策训练（按局 5 折：留出牌局上把真人选的
 * 那一手排第一位的比例 66.6%，和线上闲家的 66.0% 持平；但领出 49.4% 对 41.4%——模型的增量在领出），
 * 权重在 ai/attacker-imitation-weights.js。用法不是替掉线上闲家，而是叠在它上面：线上闲家先出自己的选择，
 * 模型给全部合法出法打分，分最高的不是线上选择且领先超过阈值时才改（strategy-shared.js 的 decidePlay，
 * 只在真人独自坐庄时启用）。
 *
 * 特征只用这家闲家当时能知道的信息：自己的手牌、已打出的牌、各家示过的缺门、分数；不看底牌。
 * 合法出法在线上闲家的「公开决策视图」上枚举（架构铁律：甩牌是否成立不查别人的真实手牌）。
 * 「贪心打分」用基线贪心（GreedyStrategy、无共读上下文）给每个候选打分，和训练时一致。
 */
'use strict';

const { legalMoves, validatePlay } = require('../engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../engine/combo');
const { buildDeck } = require('../engine/deck');
const { GreedyStrategy } = require('./strategy-greedy');
const WEIGHTS = require('./attacker-imitation-weights');

/* =============================== 特征（站在这家自己的视角：对手 / 队友） =============================== */

const CAND = ['单张', '对子', '拖拉机', '甩牌', '混门垫牌', '张数', '全是主', '含主', '带分', '有分', '该门原长', '出后该门长', '出后缺门', '短门',
  '域内更大的未见牌占比', '域内顶', '未见更大对', '王或级牌', '拆对', '出后同门对子', '出后主牌', '出后主对', '出后顶主', '出后手里的分主',
  '出后手里的副牌分', '出后必赢副牌', '对手在该门示缺', '对手示无主', '队友在该门示缺', '贪心打分', '线上选择',
  '能赢本墩', '墩内分', '第几家出', '末家', '对手当前在压', '领的是主', '领的是对', '在领出门上缺门', '用主毙', '领出带的分', '赢不了还用主', '跟顶牌', '队友当前在压'];
const CTX = ['手牌数', '第几次领出', '已打墩数', '庄家已得分/合同', '距合同差', '底分', '我方已得分', '手里主牌', '手里主对', '未见主牌', '手里分主',
  '对手示无主', '合同分', '残局', '这次是领出', '对手示缺门总数', '我是庄家'];
const CAND_DIM = CAND.length, CTX_DIM = CTX.length, D = CAND_DIM + CTX_DIM;

const BASE = new GreedyStrategy('normal');
const deckCache = new WeakMap();
const deckOf = (cfg) => (deckCache.has(cfg) ? deckCache.get(cfg) : (deckCache.set(cfg, buildDeck(cfg)), deckCache.get(cfg)));
const isTrumpCard = (c, ti) => domainOf(c, ti) === 'TRUMP';
const clip = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const cardKey = (cs) => cs.map((c) => c.id).sort().join(',');
const pairsOf = (cards) => {
  const g = new Map();
  for (const c of cards) {
    const k = `${c.suit}-${c.rank}`;
    g.set(k, (g.get(k) || 0) + 1);
  }
  return [...g.values()].filter((n) => n >= 2).length;
};
const dealerOf = (state) => (state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx);

/** 一个决策点的局面信息（只含这家当时能知道的；闲家不看底牌） */
function decisionInfo(state, seat) {
  const ti = state.trumpInfo, cfg = state.config, hand = state.players[seat].hand;
  const dealerIdx = dealerOf(state), isDealer = seat === dealerIdx;
  const foes = [0, 1, 2, 3].filter((s) => (isDealer ? s !== dealerIdx : s === dealerIdx));
  const mates = [0, 1, 2, 3].filter((s) => s !== seat && s !== dealerIdx);
  const total = new Map(), seen = new Map();
  const add = (m, cards) => { for (const c of cards) { const k = `${domainOf(c, ti)}:${strengthInDomain(c, ti)}`; m.set(k, (m.get(k) || 0) + 1); } };
  add(total, deckOf(cfg));
  add(seen, hand);
  state.completedTricks.forEach((t) => t.plays.forEach((p) => add(seen, p.cards)));
  if (state.currentTrick) state.currentTrick.plays.forEach((p) => add(seen, p.cards));
  if (isDealer) add(seen, state.bottomCards || []);
  const strengths = new Map();
  for (const k of total.keys()) {
    const [dom, s] = k.split(':');
    if (!strengths.has(dom)) strengths.set(dom, []);
    strengths.get(dom).push(Number(s));
  }
  const unseen = (dom, s) => (total.get(`${dom}:${s}`) || 0) - (seen.get(`${dom}:${s}`) || 0);
  const unseenHigher = (dom, str, pairs) => strengths.get(dom).reduce((n, s) => {
    if (s <= str) return n;
    const u = unseen(dom, s);
    return n + (pairs ? (u >= 2 ? 1 : 0) : u);
  }, 0);
  const unseenTotal = (dom) => strengths.get(dom).reduce((n, s) => n + unseen(dom, s), 0);
  const stat = (cards) => {
    const g = new Map();
    for (const c of cards) {
      const k = `${c.suit}-${c.rank}`;
      if (!g.has(k)) g.set(k, []);
      g.get(k).push(c);
    }
    let topT = 0, pointT = 0, sidePts = 0, sureSide = 0;
    for (const list of g.values()) {
      const c = list[0], dom = domainOf(c, ti), s = strengthInDomain(c, ti);
      if (dom === 'TRUMP') {
        if (unseenHigher('TRUMP', s) === 0) topT += list.length;
        pointT += list.reduce((n, x) => n + pointsOf([x], cfg), 0);
      } else {
        sidePts += list.reduce((n, x) => n + pointsOf([x], cfg), 0);
        if (list.length >= 2 ? unseenHigher(dom, s, true) === 0 : unseenHigher(dom, s) === 0) sureSide++;
      }
    }
    return { topT, pointT, sidePts, sureSide, trumps: cards.filter((c) => isTrumpCard(c, ti)).length };
  };
  const seatVoids = BASE._r5SeatVoids(state), trumpVoid = BASE._trumpVoidSeats(state);
  const sdy = BASE._sdyCtx(state, seat);
  const attPts = state.completedTricks.reduce((n, t) => n + (t.winnerIdx !== dealerIdx ? t.points : 0), 0);
  return {
    ti, cfg, hand, dealerIdx, isDealer, foes, mates, seatVoids, trumpVoid, unseenHigher, unseenTotal, stat,
    dealerPts: sdy.dealerPts, need: sdy.need, contract: state.contractScore || 80, attPts,
    bottomPts: isDealer ? (state.bottomCards || []).reduce((n, c) => n + pointsOf([c], cfg), 0) : 0,
    tricksDone: state.completedTricks.length,
    k: state.completedTricks.filter((t) => t.leadPlayerIdx === seat).length + 1,
    ctxAI: BASE._buildCtx(state, seat)
  };
}

function candidateFeatures(state, seat, cs, info, greedyScore, aiPick) {
  const { ti, cfg, hand, foes, mates, seatVoids, trumpVoid, unseenHigher, unseenTotal } = info;
  const t = state.currentTrick, isLead = !t || t.plays.length === 0;
  const co = parseCombo(cs, ti, cfg);
  const allTrump = cs.every((c) => isTrumpCard(c, ti)), anyTrump = cs.some((c) => isTrumpCard(c, ti));
  const dom = co ? co.suit : (allTrump ? 'TRUMP' : domainOf(cs[0], ti));
  const str = Math.max(...cs.map((c) => strengthInDomain(c, ti)));
  const pts = pointsOf(cs, cfg);
  const ids = new Set(cs.map((c) => c.id));
  const after = hand.filter((c) => !ids.has(c.id));
  const inDom = after.filter((c) => domainOf(c, ti) === dom);
  const lenBefore = inDom.length + cs.filter((c) => domainOf(c, ti) === dom).length;
  const afterStats = info.stat(after);
  const tot = Math.max(1, unseenTotal(dom));
  const lead = t ? t.leadCombo : null;
  const voidInLed = !!lead && !lead.isTrump && !hand.some((c) => domainOf(c, ti) === lead.suit);
  const wouldWin = isLead ? false : BASE._wouldWin(state, t, seat, cs, co);
  const x = [
    co && co.type === 'single' ? 1 : 0,
    co && co.type === 'pair' ? 1 : 0,
    co && co.type === 'tractor' ? 1 : 0,
    co && (co.type === 'throw' || co.type === 'eight') ? 1 : 0,
    co ? 0 : 1,
    cs.length / 4,
    allTrump ? 1 : 0,
    anyTrump ? 1 : 0,
    pts / 20,
    pts > 0 ? 1 : 0,
    lenBefore / 12,
    inDom.length / 12,
    lenBefore > 0 && inDom.length === 0 ? 1 : 0,
    lenBefore > 0 && lenBefore <= 3 ? 1 : 0,
    clip(unseenHigher(dom, str) / tot, 0, 1),
    unseenHigher(dom, str) === 0 ? 1 : 0,
    unseenHigher(dom, str, true) / 6,
    dom === 'TRUMP' && str >= 990 ? 1 : 0,
    co && co.type === 'single' && hand.some((h) => h !== cs[0] && h.suit === cs[0].suit && h.rank === cs[0].rank) ? 1 : 0,
    pairsOf(inDom) / 5,
    afterStats.trumps / 16,
    pairsOf(after.filter((c) => isTrumpCard(c, ti))) / 5,
    afterStats.topT / 6,
    afterStats.pointT / 20,
    afterStats.sidePts / 30,
    afterStats.sureSide / 4,
    co && dom !== 'TRUMP' ? foes.filter((s) => seatVoids[s].has(dom)).length / Math.max(1, foes.length) : 0,
    foes.filter((s) => trumpVoid[s]).length / Math.max(1, foes.length),
    co && dom !== 'TRUMP' ? mates.filter((s) => seatVoids[s].has(dom)).length / Math.max(1, mates.length) : 0,
    clip(greedyScore / 20, -10, 10),
    aiPick ? 1 : 0,
    wouldWin ? 1 : 0,
    isLead ? 0 : t.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0) / 30,
    isLead ? 0 : t.plays.length / 3,
    isLead ? 0 : (t.plays.length === 3 ? 1 : 0),
    isLead ? 0 : (BASE._currentWinnerTeam(state, t, ti, cfg) === (info.isDealer ? 1 : 0) ? 1 : 0),
    isLead ? 0 : (lead.isTrump ? 1 : 0),
    isLead ? 0 : (lead.type === 'pair' ? 1 : 0),
    voidInLed ? 1 : 0,
    voidInLed && allTrump ? 1 : 0,
    isLead ? 0 : pointsOf(lead.cards, cfg) / 20,
    !isLead && !wouldWin && allTrump ? 1 : 0,
    !isLead && !voidInLed && !lead.isTrump && co && co.type === lead.type && unseenHigher(lead.suit, str) === 0 ? 1 : 0,
    isLead ? 0 : (BASE._currentWinnerTeam(state, t, ti, cfg) === (info.isDealer ? 0 : 1) ? 1 : 0)
  ];
  if (x.length !== CAND_DIM) throw new Error(`候选特征数 ${x.length} 与名单 ${CAND_DIM} 不符`);
  return Float64Array.from(x);
}

function contextFeatures(state, seat, info) {
  const { ti, cfg, hand, foes, seatVoids, trumpVoid } = info;
  const hs = info.stat(hand);
  const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
  const x = [
    hand.length / 25,
    info.k / 8,
    info.tricksDone / 20,
    info.dealerPts / info.contract,
    clip(info.need, 0, 80) / 80,
    info.bottomPts / 40,
    (info.isDealer ? info.dealerPts : info.attPts) / 100,
    hs.trumps / 16,
    pairsOf(hand.filter((c) => isTrumpCard(c, ti))) / 5,
    info.unseenTotal('TRUMP') / 24,
    hand.filter((c) => isTrumpCard(c, ti) && pointsOf([c], cfg) > 0).length / 4,
    foes.filter((s) => trumpVoid[s]).length / Math.max(1, foes.length),
    info.contract / 100,
    hand.length <= 6 ? 1 : 0,
    isLead ? 1 : 0,
    foes.reduce((n, s) => n + seatVoids[s].size, 0) / 3,
    info.isDealer ? 1 : 0
  ];
  if (x.length !== CTX_DIM) throw new Error(`局面特征数 ${x.length} 与名单 ${CTX_DIM} 不符`);
  return Float64Array.from(x);
}

/**
 * 某个局面下全部合法出法。aiCards：线上策略的最终选择（给了就把「线上选择」标成它；不给就用贪心第一）
 * 线上闲家的最终选择直接给：调用方先调 decidePlay 再把它传进来。
 */
function featurize(state, seat, aiCards) {
  const info = decisionInfo(state, seat);
  // 候选在线上闲家的公开决策视图上枚举：甩牌只留公开信息下必定成立的，不读别人的真实手牌
  const view = BASE._playView(state, seat, info.ctxAI);
  const legal = legalMoves(view, seat);
  if (!legal.length) return null;
  const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
  const scores = legal.map((cs) => (isLead ? BASE._scoreLead(state, seat, cs, info.ctxAI) : BASE._scoreFollow(state, seat, cs, info.ctxAI)));
  const greedyBest = scores.indexOf(Math.max(...scores));
  let aiBest = aiCards ? legal.findIndex((cs) => cardKey(cs) === cardKey(aiCards)) : greedyBest;
  if (aiBest < 0) aiBest = greedyBest;
  return { legal, view, aiBest, greedyBest, info, isLead, ctx: contextFeatures(state, seat, info),
    cand: legal.map((cs, j) => candidateFeatures(state, seat, cs, info, scores[j], j === aiBest)) };
}

function inputOf(fts, i, Z, off) {
  Z.set(fts.cand[i], off);
  Z.set(fts.ctx, off + CAND_DIM);
}
function netForward(net, Z, n) {
  const H = net.hidden, h = new Float64Array(n * H), u = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const off = i * D;
    for (let j = 0; j < H; j++) {
      let a = net.b1[j];
      const wo = j * D;
      for (let d = 0; d < D; d++) a += net.W1[wo + d] * Z[off + d];
      a = Math.tanh(a);
      h[i * H + j] = a;
      u[i] += net.W2[j] * a;
    }
    u[i] += net.b2[0];
  }
  return { h, u };
}

const NET = { hidden: WEIGHTS.hidden, W1: Float64Array.from(WEIGHTS.W1), b1: Float64Array.from(WEIGHTS.b1),
  W2: Float64Array.from(WEIGHTS.W2), b2: Float64Array.of(WEIGHTS.b2) };
if (NET.W1.length !== NET.hidden * D || NET.b1.length !== NET.hidden || NET.W2.length !== NET.hidden) {
  throw new Error(`真人闲家模型权重维度不符：期望 W1 ${NET.hidden * D} / b1 ${NET.hidden} / W2 ${NET.hidden}`);
}

/** 每个候选一个 logit（越大越像真人的选择） */
function logits(fts) {
  const n = fts.legal.length, Z = new Float64Array(n * D);
  for (let i = 0; i < n; i++) inputOf(fts, i, Z, i * D);
  return netForward(NET, Z, n).u;
}

/**
 * 真人闲家牌路修正：线上闲家出了 pick 之后调用。模型分最高的合法出法不是 pick、且领先超过 margin 时
 * 返回那一手；其余情况（含任何异常）返回 null——增强件，任何情况不干扰线上选择。
 */
function attackerImitation(state, seat, pick, margin) {
  try {
    const fts = featurize(state, seat, pick);
    if (!fts || fts.legal.length <= 2 || fts.aiBest < 0) return null;
    const u = logits(fts);
    let best = 0;
    for (let i = 1; i < fts.legal.length; i++) if (u[i] > u[best]) best = i;
    if (best === fts.aiBest || u[best] - u[fts.aiBest] <= margin) return null;
    const cards = fts.legal[best];
    return validatePlay(fts.view, seat, cards).ok ? cards : null;
  } catch (e) {
    return null;
  }
}

module.exports = { CAND, CTX, CAND_DIM, CTX_DIM, D, cardKey, dealerOf, decisionInfo, candidateFeatures, contextFeatures,
  featurize, inputOf, netForward, logits, attackerImitation };
