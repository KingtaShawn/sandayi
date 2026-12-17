/**
 * tools/human-style-dealer.js —— 「真人风格」代理庄家：按 replay-data 里两位真人当庄的实测规律改造 AI 庄家。
 *
 * 现有四种代理庄家（normal/pressure/cash/low-bottom）都没有真人当庄的那套打法。用
 * tools/human-dealer-policy.js 量出来的 142 局规律（真人庄家 1261 次领出、142 次埋底）：
 *   1. 埋底留成对的分牌：真人埋副牌分 29.8、手里留 12.7（K 112 张、10 47 张、5 43 张，绝大多数成对留下）；
 *      AI 几乎全埋（埋 39.6、留 2.9）。两家都不埋主（留主 14.1 张）。
 *   2. 领出类型按第几次领出变化：前 3 次约一半主对、两成多副对、近一成副 A（AI 九成以上主对）；
 *      第 4~6 次起顶主单张（王）明显变多；第 7 次以后小主单、白门小单、主甩为主。
 *   3. 缺门时不一定毙：墩内 0 分只 52% 用主毙（AI 94%），1~9 分 60%，10~19 分 79%。
 *
 * 实现：牌怎么选仍用 AI 庄家自己的判断，只改「选哪一类」——
 *   领出：按上表的占比抽一个牌型类别，再在该类合法领出里取 AI 庄家打分最高的一手；
 *   缺门跟牌：AI 选了用主毙时，按上表的概率改成垫牌（非主牌里 AI 打分最高的一手）；
 *   埋底：AI 埋法的基础上，把成对的分牌换回手里，另埋同样张数的无分散牌。
 * 抽样用 decidePlay 收到的 rand（基准里每步一个固定种子），所以同一场景可复现；没给 rand 时用手牌哈希。
 *
 * 用法：const { humanStyleDealer } = require('./human-style-dealer'); const dealer = humanStyleDealer(ai);
 */
'use strict';

const { legalMoves } = require('../miniprogram/engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');
const { buildDeck } = require('../miniprogram/engine/deck');

/** 第 k 次领出各类牌型的占比（%）。类别见 leadClass。 */
const LEAD_MIX = [
  { k: [1, 1], mix: { 'TP-top': 15, TP: 37, 'SP-top': 6, SP: 18, A: 12, 'throw-S': 5, 'throw-T': 5, 'TS-big': 1, 'S-single': 1 } },
  { k: [2, 2], mix: { 'TP-top': 3, TP: 51, 'SP-top': 7, SP: 20, A: 4, 'TS-big': 7, 'TS-top': 1, TS: 3, 'S-single': 3, 'throw-S': 3, 'throw-T': 1 } },
  { k: [3, 3], mix: { 'TP-top': 6, TP: 46, 'SP-top': 1, SP: 15, A: 4, 'TS-top': 8, 'TS-big': 12, TS: 5, 'throw-T': 2, 'throw-S': 1, 'S-single': 1 } },
  { k: [4, 6], mix: { 'TP-top': 8, TP: 19, 'SP-top': 4, SP: 9, A: 5, 'TS-top': 18, 'TS-big': 18, TS: 11, 'throw-T': 4, 'throw-S': 1, 'S-single': 3 } },
  { k: [7, 10], mix: { 'TP-top': 2, TP: 2, 'SP-top': 5, SP: 6, A: 9, 'TS-top': 23, 'TS-big': 7, TS: 12, 'throw-T': 14, 'throw-S': 4, 'S-single': 15 } },
  { k: [11, 999], mix: { 'TP-top': 2, SP: 2, 'SP-top': 2, A: 19, 'TS-top': 19, 'S-single': 31, 'throw-T': 19, 'throw-S': 3, TS: 3 } },
];

/** 缺门且 AI 选了用主毙时，改成垫牌的概率（按墩内已有分）。= 1 − 真人毙的比例 ÷ AI 毙的比例 */
const NO_RUFF = [[0, 0, 0.45], [1, 9, 0.35], [10, 19, 0.11], [20, 999, 0.13]];

const isTrumpCard = (c, ti) => domainOf(c, ti) === 'TRUMP';
const isBigTrump = (c) => c.suit === 'JOKER' || c.rank === '2';

/** 没给 rand 时的确定性伪随机（手牌哈希） */
function stateRand(state, seat) {
  let h = 2166136261;
  for (const c of state.players[seat].hand) {
    for (let i = 0; i < c.id.length; i++) { h ^= c.id.charCodeAt(i); h = Math.imul(h, 16777619); }
  }
  const x = Math.sin(h >>> 0) * 10000;
  return x - Math.floor(x);
}

/** 站在出牌者视角：自己手里 + 已打出 + 底牌 都算「不会再出现」 */
function unseenByStrength(state, seat) {
  const ti = state.trumpInfo, deck = buildDeck(state.config);
  const total = new Map(), seen = new Map();
  const add = (m, cards) => { for (const c of cards) { const k = `${domainOf(c, ti)}:${strengthInDomain(c, ti)}`; m.set(k, (m.get(k) || 0) + 1); } };
  add(total, deck);
  add(seen, state.players[seat].hand);
  state.completedTricks.forEach((t) => t.plays.forEach((p) => add(seen, p.cards)));
  if (state.currentTrick) state.currentTrick.plays.forEach((p) => add(seen, p.cards));
  return (dom, str) => (total.get(`${dom}:${str}`) || 0) - (seen.get(`${dom}:${str}`) || 0);
}

/**
 * 给一手领出贴类别标签：
 *   TP-top / TP 顶主对、普通主对；SP-top / SP 该门顶副对、普通副对；
 *   A 副 A 单张；TS-top / TS-big / TS 顶主单、王或级牌单、小主单；
 *   S-single 其它副牌单张；TT / ST 主拖拉机、副拖拉机；throw-T / throw-S 其它主甩、副甩。
 * 「顶」只看本域内还有没有更大的牌（副牌仍可能被主毙）。
 */
function leadClass(cards, state, seat, unseen) {
  const ti = state.trumpInfo, cfg = state.config;
  const co = parseCombo(cards, ti, cfg);
  if (!co) return 'other';
  const u = unseen || unseenByStrength(state, seat);
  const dom = domainOf(cards[0], ti), str = Math.max(...cards.map((c) => strengthInDomain(c, ti)));
  const need = cards.length >= 2 ? 2 : 1;
  const strengths = new Set();
  for (const c of buildDeck(cfg)) if (domainOf(c, ti) === dom) strengths.add(strengthInDomain(c, ti));
  let top = true;
  for (const s of strengths) if (s > str && u(dom, s) >= need) { top = false; break; }
  const isT = !!co.isTrump;
  if (co.type === 'pair') return isT ? (top ? 'TP-top' : 'TP') : (top ? 'SP-top' : 'SP');
  if (co.type === 'single') {
    if (isT) return top ? 'TS-top' : (isBigTrump(cards[0]) ? 'TS-big' : 'TS');
    return cards[0].rank === 'A' ? 'A' : 'S-single';
  }
  if (co.type === 'tractor') return isT ? 'TT' : 'ST';
  return isT ? 'throw-T' : 'throw-S';
}

/** 把 AI 实例改造成真人风格代理庄家并返回（原地修改）。 */
function humanStyleDealer(ai, opts = {}) {
  const o = { lead: true, follow: true, bury: true, ...opts };
  const baseDecide = ai.decidePlay.bind(ai);
  const baseBury = ai.decideBury.bind(ai);
  let leadIdx = 0;

  ai.decideBury = (state, seat, rng) => {
    const out = baseBury(state, seat, rng);
    if (!o.bury) return out;
    const hand = state.players[seat].hand, ti = state.trumpInfo, cfg = state.config;
    const isPoint = (c) => !isTrumpCard(c, ti) && pointsOf([c], cfg) > 0;
    const twin = (a, b) => a.suit === b.suit && a.rank === b.rank;
    // 埋掉的牌里，凡是手里还留着一张同花色同点数的分牌 → 这张也留下（真人不拆分对）
    const restore = out.filter((c) => isPoint(c)
      && hand.some((h) => h !== c && twin(h, c) && !out.some((x) => x === h)));
    if (!restore.length) return out;
    // 另埋：手里的无分副牌散牌（不成对），短门优先、小牌优先
    const suitLen = new Map();
    hand.filter((c) => !isTrumpCard(c, ti)).forEach((c) => suitLen.set(c.suit, (suitLen.get(c.suit) || 0) + 1));
    const spare = hand.filter((c) => !out.includes(c) && !isTrumpCard(c, ti) && !isPoint(c)
      && !hand.some((h) => h !== c && twin(h, c)));
    spare.sort((a, b) => (suitLen.get(a.suit) - suitLen.get(b.suit)) || (a.rank < b.rank ? -1 : 1));
    const n = Math.min(restore.length, spare.length);
    if (!n) return out;
    return out.filter((c) => !restore.slice(0, n).includes(c)).concat(spare.slice(0, n));
  };

  ai.decidePlay = function (state, seat, rng) {
    const ti = state.trumpInfo, cfg = state.config;
    const hand = state.players[seat].hand;
    const pick = baseDecide(state, seat, rng);
    const tricksLeft = () => Math.floor(hand.length / Math.min(...legalMoves(state, seat).map((cs) => cs.length)));
    const t = state.currentTrick;
    if (t && t.plays.length && o.follow) {
      // 缺门跟牌：AI 用主毙 → 按真人的比例改成垫牌
      const lead = t.leadCombo;
      if (lead && !lead.isTrump && !hand.some((c) => c.suit === lead.suit) && pick.length && isTrumpCard(pick[0], ti)) {
        const pts = t.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
        const row = NO_RUFF.find(([lo, hi]) => pts >= lo && pts <= hi);
        const r = rng && rng.next ? rng.next() : stateRand(state, seat);
        if (row && r < row[2]) {
          const ctx = state.config.gameMode === 'san_da_yi' ? this._buildCtx(state, seat) : null;
          const off = legalMoves(state, seat).filter((cs) => !isTrumpCard(cs[0], ti));
          if (off.length) {
            off.sort((a, b) => this._scoreFollow(state, seat, b, ctx) - this._scoreFollow(state, seat, a, ctx));
            return off[0];
          }
        }
      }
      return pick;
    }
    // 领出：每领一次推进一格；新一局（还没有打完的墩）从头数
    if (state.completedTricks.length === 0) leadIdx = 0;
    leadIdx++;
    if (!o.lead || tricksLeft() <= 3) return pick;
    const ctx = state.config.gameMode === 'san_da_yi' ? this._buildCtx(state, seat) : null;
    const unseen = unseenByStrength(state, seat);
    const row = LEAD_MIX.find((r) => leadIdx >= r.k[0] && leadIdx <= r.k[1]) || LEAD_MIX[LEAD_MIX.length - 1];
    const byClass = new Map();
    for (const cs of legalMoves(state, seat)) {
      const k = leadClass(cs, state, seat, unseen);
      if (!byClass.has(k)) byClass.set(k, []);
      byClass.get(k).push(cs);
    }
    const avail = Object.keys(row.mix).filter((k) => byClass.has(k));
    if (!avail.length) return pick;
    const total = avail.reduce((n, k) => n + row.mix[k], 0);
    const r = rng && rng.next ? rng.next() : stateRand(state, seat);
    let x = r * total, cls = avail[avail.length - 1];
    for (const k of avail) { x -= row.mix[k]; if (x < 0) { cls = k; break; } }
    const best = byClass.get(cls).slice().sort((a, b) =>
      this._scoreLeadSdy(state, seat, b, ctx) - this._scoreLeadSdy(state, seat, a, ctx))[0];
    return best;
  };
  return ai;
}

module.exports = { humanStyleDealer, leadClass, LEAD_MIX, NO_RUFF };
