/**
 * ai/dealer-imitation-model.js —— 真人「庄家」牌路模型（S19）：特征提取 + 小网络前向 + 选牌 / 埋底。
 *
 * 由 tools/human-imitation.js 用真人当庄的 142 个完整局的出牌决策训练（按局 5 折的交叉验证数字见该工具的
 * train 输出；留出局上真人选的那一手排第一位的比例约 62%，AI 庄家 49.7%），权重在 ai/dealer-imitation-weights.js。
 * 用法：AI 坐庄时每个出牌决策让模型给全部合法出法打分、取最高的一手（strategy-shared.js 的 decidePlay，
 * 庄家座位不是真人时启用）；埋底按逐张打分取最该埋的 8 张（decideBury）。
 *
 * 特征只用庄家自己能知道的信息：自己的手牌、自己埋的底、已打出的牌、各家示过的缺门、分数。
 * 合法出法在庄家的「公开决策视图」上枚举（架构铁律：甩牌是否成立不查闲家的真实手牌）。
 * 「AI 打分」用基线贪心（GreedyStrategy）给每个候选打分，和训练时一致。
 */
'use strict';

const { legalMoves, validatePlay } = require('../engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../engine/combo');
const { buildDeck } = require('../engine/deck');
const { GreedyStrategy } = require('./strategy-greedy');
const WEIGHTS = require('./dealer-imitation-weights');

/* =============================== 特征（站在庄家自己的视角：三个闲家是对手） =============================== */

/** 候选出法的特征（跟牌专用的几项在领出时为 0；「AI 打分 / AI 选择」两项在轻量模式下恒为 0） */
const CAND = ['单张', '对子', '拖拉机', '甩牌', '混门垫牌', '张数', '全是主', '含主', '带分', '有分', '该门原长', '出后该门长', '出后缺门', '短门',
  '域内更大的未见牌占比', '域内顶', '未见更大对', '王或级牌', '拆对', '出后同门对子', '出后主牌', '出后主对', '出后顶主', '出后手里的分主',
  '出后手里的副牌分', '出后必赢副牌', '闲家在该门示缺人数', '闲家示无主人数', 'AI 打分', 'AI 的选择',
  '能赢本墩', '墩内分', '第几家出', '末家', '庄家当前在压', '领的是主', '领的是对', '在领出门上缺门', '用主毙', '领出带的分', '赢不了还用主', '跟顶牌'];
/** 局面特征 */
const CTX = ['手牌数', '第几次领出', '已打墩数', '庄家已得分/合同', '距合同差', '底分', '闲家已得分', '手里主牌', '手里主对', '未见主牌', '手里分主',
  '示无主的闲家数', '合同分', '残局', '这次是领出', '闲家示缺门总数'];
/** 埋底逐张打分的特征 */
const BURY = ['带分', '与手里同牌成对', '三门以上同牌', '该门长度', '牌力', '该门顶张', '该门总分', '该门没有更大的未见牌'];
const CAND_DIM = CAND.length, CTX_DIM = CTX.length, D = CAND_DIM + CTX_DIM;

const BASE = new GreedyStrategy('normal');
const isTrumpCard = (c, ti) => domainOf(c, ti) === 'TRUMP';
const clip = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const cardKey = (cs) => cs.map((c) => c.id).sort().join(',');

/** 整副牌不变的账：各 (域, 牌力) 的总张数、各域的牌力集合、每张牌的键 */
let account = null;
function accountOf(cfg, ti) {
  if (account && account.cfg === cfg && account.ti === ti) return account;
  const total = new Map(), keys = new Map(), strengths = new Map();
  for (const c of buildDeck(cfg)) {
    const k = `${domainOf(c, ti)}:${strengthInDomain(c, ti)}`;
    total.set(k, (total.get(k) || 0) + 1);
    keys.set(c.id, k);
  }
  for (const k of total.keys()) {
    const [dom, s] = k.split(':');
    if (!strengths.has(dom)) strengths.set(dom, []);
    strengths.get(dom).push(Number(s));
  }
  account = { cfg, ti, total, keys, strengths };
  return account;
}

/** 各家示过的缺门（终身有效）和示无主 */
function voidsOf(state, ti) {
  const seat = [new Set(), new Set(), new Set(), new Set()], trump = [false, false, false, false];
  for (const t of state.completedTricks) {
    const lead = t.leadCombo;
    if (!lead) continue;
    if (lead.isTrump) {
      for (const p of t.plays) if (!p.cards.some((card) => domainOf(card, ti) === 'TRUMP')) trump[p.playerIdx] = true;
    } else {
      const dom = lead.suit;
      for (const p of t.plays) if (!p.cards.some((card) => domainOf(card, ti) === dom)) seat[p.playerIdx].add(dom);
    }
  }
  return { seat, trump };
}

/**
 * 一个决策点的局面信息（只含庄家当时能知道的，含自己埋的底）。手牌按「同花色同点数」分组，各组的牌力、
 * 是否域内顶、是否还能被更大的对子压只算一次；之后任一出法「出后」的手牌结构按组增量得到。
 */
function decisionInfo(state, seat) {
  const ti = state.trumpInfo, cfg = state.config, hand = state.players[seat].hand;
  const dealerIdx = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  const acc = accountOf(cfg, ti);
  const keyOf = (c) => acc.keys.get(c.id) || `${domainOf(c, ti)}:${strengthInDomain(c, ti)}`;
  const seen = new Map();
  const bump = (cards) => { for (const c of cards) { const k = keyOf(c); seen.set(k, (seen.get(k) || 0) + 1); } };
  state.completedTricks.forEach((t) => t.plays.forEach((p) => bump(p.cards)));
  if (state.currentTrick) state.currentTrick.plays.forEach((p) => bump(p.cards));
  bump(hand);
  bump(state.bottomCards || []);
  const unseen = (dom, s) => (acc.total.get(`${dom}:${s}`) || 0) - (seen.get(`${dom}:${s}`) || 0);
  const unseenHigher = (dom, str, pairs) => acc.strengths.get(dom).reduce((n, s) => {
    if (s <= str) return n;
    const u = unseen(dom, s);
    return n + (pairs ? (u >= 2 ? 1 : 0) : u);
  }, 0);
  const unseenTotal = (dom) => acc.strengths.get(dom).reduce((n, s) => n + unseen(dom, s), 0);
  const groups = [], byKey = new Map();
  for (const c of hand) {
    const key = `${c.suit}-${c.rank}`;
    let g = byKey.get(key);
    if (!g) {
      g = { key, dom: domainOf(c, ti), s: strengthInDomain(c, ti), count: 0, pt: pointsOf([c], cfg) };
      g.isTrump = g.dom === 'TRUMP';
      g.top = unseenHigher(g.dom, g.s) === 0;
      g.topPair = unseenHigher(g.dom, g.s, true) === 0;
      byKey.set(key, g);
      groups.push(g);
    }
    g.count++;
  }
  /** 去掉 removed（键 → 张数）之后的手牌结构：主牌数、顶主张数、分主分值、副牌分、必赢副牌组数 */
  const statOf = (removed) => {
    let topT = 0, pointT = 0, sidePts = 0, sureSide = 0, trumps = 0;
    for (const g of groups) {
      const left = g.count - (removed ? (removed.get(g.key) || 0) : 0);
      if (left <= 0) continue;
      if (g.isTrump) {
        if (g.top) topT += left;
        pointT += g.pt * left;
        trumps += left;
      } else {
        sidePts += g.pt * left;
        if (left >= 2 ? g.topPair : g.top) sureSide++;
      }
    }
    return { topT, pointT, sidePts, sureSide, trumps };
  };
  /** 去掉 removed 之后仍成对的组数（只数满足 match 的组） */
  const pairsOf = (removed, match) => groups.reduce((n, g) => n + (match(g) && g.count - (removed ? (removed.get(g.key) || 0) : 0) >= 2 ? 1 : 0), 0);
  const voids = voidsOf(state, ti);
  const attackers = [0, 1, 2, 3].filter((s) => s !== dealerIdx);
  const sdy = BASE._sdyCtx(state, seat);
  const t = state.currentTrick;
  return {
    ti, cfg, hand, dealerIdx, attackers, unseenHigher, unseenTotal, statOf, pairsOf,
    seatVoids: voids.seat, trumpVoid: voids.trump,
    dealerPts: sdy.dealerPts, need: sdy.need, contract: state.contractScore || 80,
    attPts: state.completedTricks.reduce((n, x) => n + (x.winnerIdx !== dealerIdx ? x.points : 0), 0),
    bottomPts: (state.bottomCards || []).reduce((n, c) => n + pointsOf([c], cfg), 0),
    tricksDone: state.completedTricks.length,
    k: state.completedTricks.filter((x) => x.leadPlayerIdx === seat).length + 1,
    trickPts: t && t.plays.length ? t.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0) : 0,
    winnerTeam: t && t.plays.length ? BASE._currentWinnerTeam(state, t, ti, cfg) : -1
  };
}

/** 候选出法的特征 */
function candidateFeatures(state, seat, cs, info, aiScore, aiPick) {
  const { ti, cfg, hand, attackers, seatVoids, trumpVoid, unseenHigher, unseenTotal } = info;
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
  const removed = new Map();
  for (const c of cs) { const k = `${c.suit}-${c.rank}`; removed.set(k, (removed.get(k) || 0) + 1); }
  const afterStats = info.statOf(removed);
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
    info.pairsOf(removed, (g) => g.dom === dom) / 5,
    afterStats.trumps / 16,
    info.pairsOf(removed, (g) => g.isTrump) / 5,
    afterStats.topT / 6,
    afterStats.pointT / 20,
    afterStats.sidePts / 30,
    afterStats.sureSide / 4,
    co && dom !== 'TRUMP' ? attackers.filter((s) => seatVoids[s].has(dom)).length / 3 : 0,
    attackers.filter((s) => trumpVoid[s]).length / 3,
    clip(aiScore / 20, -10, 10),
    aiPick ? 1 : 0,
    wouldWin ? 1 : 0,
    info.trickPts / 30,
    isLead ? 0 : t.plays.length / 3,
    isLead ? 0 : (t.plays.length === 3 ? 1 : 0),
    isLead ? 0 : (info.winnerTeam === 0 ? 1 : 0),
    isLead ? 0 : (lead.isTrump ? 1 : 0),
    isLead ? 0 : (lead.type === 'pair' ? 1 : 0),
    voidInLed ? 1 : 0,
    voidInLed && allTrump ? 1 : 0,
    isLead ? 0 : pointsOf(lead.cards, cfg) / 20,
    !isLead && !wouldWin && allTrump ? 1 : 0,
    !isLead && !voidInLed && !lead.isTrump && co && co.type === lead.type && unseenHigher(lead.suit, str) === 0 ? 1 : 0
  ];
  if (x.length !== CAND_DIM) throw new Error(`候选特征数 ${x.length} 与名单 ${CAND_DIM} 不符`);
  return Float64Array.from(x);
}

/** 局面特征 */
function contextFeatures(state, seat, info) {
  const { ti, cfg, hand, attackers, seatVoids, trumpVoid } = info;
  const hs = info.statOf(null);
  const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
  const x = [
    hand.length / 25,
    info.k / 8,
    info.tricksDone / 20,
    info.dealerPts / info.contract,
    clip(info.need, 0, 80) / 80,
    info.bottomPts / 40,
    info.attPts / 100,
    hs.trumps / 16,
    info.pairsOf(null, (g) => g.isTrump) / 5,
    info.unseenTotal('TRUMP') / 24,
    hand.filter((c) => isTrumpCard(c, ti) && pointsOf([c], cfg) > 0).length / 4,
    attackers.filter((s) => trumpVoid[s]).length / 3,
    info.contract / 100,
    hand.length <= 6 ? 1 : 0,
    isLead ? 1 : 0,
    attackers.reduce((n, s) => n + seatVoids[s].size, 0) / 9
  ];
  if (x.length !== CTX_DIM) throw new Error(`局面特征数 ${x.length} 与名单 ${CTX_DIM} 不符`);
  return Float64Array.from(x);
}

/**
 * 某个局面下全部合法出法：候选特征、局面特征、AI 会选的下标。
 * 不给 opts.legal 时在庄家的公开决策视图上枚举（线上）；opts.light：不算 AI 打分 / AI 选择（两项置 0，给训练轻量模型用）。
 */
function featurize(state, seat, opts = {}) {
  const info = decisionInfo(state, seat);
  const ctxAI = BASE._buildCtx(state, seat);
  const view = opts.legal ? state : BASE._playView(state, seat, ctxAI);
  const legal = opts.legal || legalMoves(view, seat);
  if (!legal.length) return null;
  const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
  const scores = opts.light ? legal.map(() => 0)
    : legal.map((cs) => (isLead ? BASE._scoreLeadSdy(state, seat, cs, ctxAI) : BASE._scoreFollow(state, seat, cs, ctxAI)));
  const aiBest = opts.light ? -1 : scores.indexOf(Math.max(...scores));
  return { legal, view, aiBest, info, isLead, ctx: contextFeatures(state, seat, info),
    cand: legal.map((cs, j) => candidateFeatures(state, seat, cs, info, scores[j], j === aiBest)) };
}

/** 第 i 个候选的网络输入（候选特征 + 局面特征）写进 Z 的 off 位置 */
function inputOf(fts, i, Z, off) {
  Z.set(fts.cand[i], off);
  Z.set(fts.ctx, off + CAND_DIM);
}

/** Z：n 个候选的输入（每个 D 维，按候选连续存放）→ 隐层与 logit */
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

/* =============================== 模型 =============================== */

const NET = { hidden: WEIGHTS.hidden, W1: Float64Array.from(WEIGHTS.W1), b1: Float64Array.from(WEIGHTS.b1),
  W2: Float64Array.from(WEIGHTS.W2), b2: Float64Array.of(WEIGHTS.b2) };
if (NET.W1.length !== NET.hidden * D || NET.b1.length !== NET.hidden || NET.W2.length !== NET.hidden) {
  throw new Error(`真人庄家模型权重维度不符：期望 W1 ${NET.hidden * D} / b1 ${NET.hidden} / W2 ${NET.hidden}`);
}

/** 每个候选一个 logit（越大越像真人的选择） */
function logits(fts) {
  const n = fts.legal.length, Z = new Float64Array(n * D);
  for (let i = 0; i < n; i++) inputOf(fts, i, Z, i * D);
  return netForward(NET, Z, n).u;
}

/**
 * 真人庄家牌路选牌：返回模型分最高的合法出法；没有可选的（只剩一手或任何异常）返回 null，
 * 调用方用自己的选择——增强件，任何情况不干扰线上选择。
 */
function dealerImitation(state, seat) {
  try {
    const fts = featurize(state, seat);
    if (!fts || fts.legal.length <= 1) return null;
    const u = logits(fts);
    let best = 0;
    for (let i = 1; i < fts.legal.length; i++) if (u[i] > u[best]) best = i;
    const cards = fts.legal[best];
    return validatePlay(fts.view, seat, cards).ok ? cards : null;
  } catch (e) {
    return null;
  }
}

/** 埋底逐张打分的特征 */
function buryFeatures(hand, c, ti, cfg) {
  const dom = domainOf(c, ti), s = strengthInDomain(c, ti);
  const same = hand.filter((h) => h.suit === c.suit && h.rank === c.rank).length;
  const inSuit = hand.filter((h) => domainOf(h, ti) === dom);
  return [
    pointsOf([c], cfg) / 10,
    same >= 2 ? 1 : 0,
    same >= 3 ? 1 : 0,
    inSuit.length / 12,
    clip((s - 3) / 12, 0, 1),
    inSuit.every((h) => strengthInDomain(h, ti) <= s) ? 1 : 0,
    inSuit.reduce((n, h) => n + pointsOf([h], cfg), 0) / 30,
    inSuit.some((h) => strengthInDomain(h, ti) > s) ? 0 : 1
  ];
}

/** 按埋底模型埋 bottomCards 张：副牌里最该埋的优先；副牌不够时补最小的主。bury 缺省用产品权重 */
function buryByModel(state, seat, bury) {
  const model = bury || WEIGHTS.bury;
  const hand = state.players[seat].hand, ti = state.trumpInfo, cfg = state.config, need = cfg.bottomCards;
  const side = hand.filter((c) => !isTrumpCard(c, ti))
    .map((c) => { const x = buryFeatures(hand, c, ti, cfg); return { c, z: model.b + model.w.reduce((n, w, i) => n + w * x[i], 0) }; })
    .sort((a, b) => b.z - a.z).map((e) => e.c);
  const out = side.slice(0, need);
  if (out.length < need) {
    const tr = hand.filter((c) => isTrumpCard(c, ti)).sort((a, b) => strengthInDomain(a, ti) - strengthInDomain(b, ti));
    for (const c of tr) { if (out.length >= need) break; out.push(c); }
  }
  return out;
}

/** 真人庄家牌路埋底：返回要埋的牌；任何异常返回 null（调用方用自己的埋法） */
function dealerBuryImitation(state, seat) {
  try {
    return buryByModel(state, seat);
  } catch (e) {
    return null;
  }
}

module.exports = { CAND, CTX, BURY, CAND_DIM, CTX_DIM, D, cardKey, decisionInfo, candidateFeatures, contextFeatures, featurize,
  inputOf, netForward, logits, dealerImitation, buryFeatures, buryByModel, dealerBuryImitation };
