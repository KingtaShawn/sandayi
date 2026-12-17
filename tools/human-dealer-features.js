/**
 * tools/human-dealer-features.js —— 真人庄家「牌路」模型的特征实现（模仿学习用，不进 bundle）。
 *
 * tools/human-imitation.js 用它把真人当庄的每个出牌决策拆成特征：
 *   局面（只含这家当时能知道的信息：自己的手牌、已打出的牌、各家示过的缺门、分数；庄家另加自己埋的底）
 *   + 全部合法出法各一组候选特征（含 AI 庄家给这个候选的打分和 AI 的选择两项；轻量模式置 0）。
 * 训练和校准共用这一份实现。ai 参数是一个 GreedyStrategy 实例（借它的公开缺门推断、阵营判断和赢墩探针）。
 *
 * 学到的模型（tools/human-dealer-model.json）当庄家打能达到真人级强度，是 tools/human-like-bench.js 的陪练庄家。
 * 2026-12-17 试过把它放进闲家推演里当对手模型（S17）：两个模型同数据训练时看着有效（+3.5pp），
 * 但各学一半牌局后效果消失甚至偏负（115 对 124）——是「两个模型脾气相通」的假象，没有落地。
 */
'use strict';

const { legalMoves } = require('../miniprogram/engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');
const { buildDeck } = require('../miniprogram/engine/deck');

/** 候选出法的特征（跟牌专用的几项在领出时为 0；「AI 打分 / AI 选择」两项在轻量模式下恒为 0） */
const CAND = ['单张', '对子', '拖拉机', '甩牌', '混门垫牌', '张数', '全是主', '含主', '带分', '有分', '该门原长', '出后该门长', '出后缺门', '短门',
  '域内更大的未见牌占比', '域内顶', '未见更大对', '王或级牌', '拆对', '出后同门对子', '出后主牌', '出后主对', '出后顶主', '出后手里的分主',
  '出后手里的副牌分', '出后必赢副牌', '闲家在该门示缺人数', '闲家示无主人数', 'AI 打分', 'AI 的选择',
  '能赢本墩', '墩内分', '第几家出', '末家', '庄家当前在压', '领的是主', '领的是对', '在领出门上缺门', '用主毙', '领出带的分', '赢不了还用主', '跟顶牌'];
/** 局面特征 */
const CTX = ['手牌数', '第几次领出', '已打墩数', '庄家已得分/合同', '距合同差', '底分', '闲家已得分', '手里主牌', '手里主对', '未见主牌', '手里分主',
  '示无主的闲家数', '合同分', '残局', '这次是领出', '闲家示缺门总数'];
const CAND_DIM = CAND.length, CTX_DIM = CTX.length, D = CAND_DIM + CTX_DIM;

const isTrumpCard = (c, ti) => domainOf(c, ti) === 'TRUMP';
const clip = (x, lo, hi) => Math.max(lo, Math.min(hi, x));


/** 整副牌不变的账（同一份配置和主牌信息复用）：各 (域, 牌力) 的总张数、各域的牌力集合、每张牌的键 */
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

/** 已打出的牌在各键上的张数。模拟局面（带 tricks 数组）把累计结果挂在局面本身上、按墩序增量；真实局面每次现算。 */
function playedCounts(state, acc, ti) {
  const tricks = state.completedTricks, cur = state.currentTrick;
  const keyOf = (c) => acc.keys.get(c.id) || `${domainOf(c, ti)}:${strengthInDomain(c, ti)}`;
  const bump = (m, cards) => { for (const c of cards) { const k = keyOf(c); m.set(k, (m.get(k) || 0) + 1); } };
  if (!Array.isArray(state.tricks)) {
    const m = new Map();
    tricks.forEach((t) => t.plays.forEach((p) => bump(m, p.cards)));
    if (cur) cur.plays.forEach((p) => bump(m, p.cards));
    return m;
  }
  const n = tricks.length * 4 + (cur ? cur.plays.length : 0);
  let c = state.__humanModelPlayed;
  if (!c || c.n > n) c = state.__humanModelPlayed = { n: 0, m: new Map() }; // 回退（撤销）过就重算
  while (c.n < n) {
    const i = c.n >> 2, k = c.n & 3;
    bump(c.m, (i < tricks.length ? tricks[i] : cur).plays[k].cards);
    c.n++;
  }
  return c.m;
}

/** 各家示过的缺门（终身有效）和示无主；模拟局面上按墩序增量。口径同 GreedyStrategy 的 _r5SeatVoids / _trumpVoidSeats。 */
function voidsOf(state, ti) {
  const tricks = state.completedTricks;
  const canCache = Array.isArray(state.tricks);
  let c = canCache ? state.__humanModelVoids : null;
  if (!c || c.n > tricks.length) {
    c = { n: 0, seat: [new Set(), new Set(), new Set(), new Set()], trump: [false, false, false, false] };
    if (canCache) state.__humanModelVoids = c;
  }
  for (let i = c.n; i < tricks.length; i++) {
    const t = tricks[i], lead = t.leadCombo;
    if (!lead) continue;
    if (lead.isTrump) {
      for (const p of t.plays) if (!p.cards.some((card) => domainOf(card, ti) === 'TRUMP')) c.trump[p.playerIdx] = true;
    } else {
      const dom = lead.suit;
      for (const p of t.plays) if (!p.cards.some((card) => domainOf(card, ti) === dom)) c.seat[p.playerIdx].add(dom);
    }
  }
  c.n = tricks.length;
  return c;
}

/**
 * 一个决策点的局面信息（只含这家当时能知道的）。手牌按「同花色同点数」分组，各组的牌力、是否域内顶、
 * 是否还能被更大的对子压只算一次；之后任一出法「出后」的手牌结构按组增量得到。
 */
function decisionInfo(ai, state, seat) {
  const ti = state.trumpInfo, cfg = state.config, hand = state.players[seat].hand;
  const dealerIdx = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  const acc = accountOf(cfg, ti);
  const keyOf = (c) => acc.keys.get(c.id) || `${domainOf(c, ti)}:${strengthInDomain(c, ti)}`;
  const seen = new Map(playedCounts(state, acc, ti));
  for (const c of hand) { const k = keyOf(c); seen.set(k, (seen.get(k) || 0) + 1); }
  for (const c of state.bottomCards || []) { const k = keyOf(c); seen.set(k, (seen.get(k) || 0) + 1); }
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
  const sdy = ai._sdyCtx(state, seat);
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
    winnerTeam: t && t.plays.length ? ai._currentWinnerTeam(state, t, ti, cfg) : -1
  };
}

/** 候选出法的特征 */
function candidateFeatures(ai, state, seat, cs, info, aiScore, aiPick) {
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
  const wouldWin = isLead ? false : ai._wouldWin(state, t, seat, cs, co);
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

/** 某个局面下全部合法出法的特征（不算 AI 打分那两项；AI 打分 / AI 选择置 0，aiBest 记 -1） */
function featurizeLight(ai, state, seat, legal) {
  const info = decisionInfo(ai, state, seat);
  const cands = legal || legalMoves(state, seat);
  const ctx = contextFeatures(state, seat, info);
  return { legal: cands, ctx, aiBest: -1, isLead: !state.currentTrick || state.currentTrick.plays.length === 0,
    cand: cands.map((cs) => candidateFeatures(ai, state, seat, cs, info, 0, false)) };
}

module.exports = { CAND, CTX, CAND_DIM, CTX_DIM, D, decisionInfo, candidateFeatures, contextFeatures, featurizeLight };
