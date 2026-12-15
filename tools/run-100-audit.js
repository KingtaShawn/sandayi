/**
 * tools/run-100-audit.js —— 我作为独立牌手（仅用公开信息+本家手牌）与当前线上 AI
 * （SharedAttackStrategy('normal')）进行 100 局三打一完整对局（50 局我庄 vs 3 AI 闲 +
 * 50 局我闲 vs 1 AI 庄 + 2 AI 闲），落盘全量牌谱并执行多维度策略缺陷审计。
 *
 * 铁律：
 *   - 独立牌手严禁读取任何对手手牌与未知底牌（仅用本家手牌 + 公开历史；当庄埋底后记住自己埋的底）；
 *   - AI 座位完全使用线上同款 SharedAttackStrategy('normal')，与 GameService 一致；
 *   - 全部规则参数来自 miniprogram/rule-config.js，零非法出牌、每局严格 200 分守恒。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createConfig } = require('../miniprogram/engine/config');
const RULE_CONFIG_FILE = require('../miniprogram/rule-config');
const { createInitialState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { stepAI } = require('../miniprogram/core/dealer-ai-loop');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { legalMoves, validatePlay, validateBury } = require('../miniprogram/engine/validate');
const { buildDeck } = require('../miniprogram/engine/deck');
const { parseCombo, domainOf, pointsOf, strengthInDomain, isPair, findEightOfKind } = require('../miniprogram/engine/combo');
const { pointValue, cardKey, rankValue } = require('../miniprogram/engine/card');
const { resolveTrick } = require('../miniprogram/engine/trick');
const { scoreBidOptions } = require('../miniprogram/engine/bid');
const { buildMemory } = require('../miniprogram/ai/memory');
const { buildPublicKnowledge } = require('../miniprogram/ai/public-knowledge');
const { publicPlayView } = require('../miniprogram/ai/hand-plan');
const { createRng } = require('../miniprogram/utils/random');

const ME = 0;
const SUITS = ['S', 'H', 'C', 'D'];
const SYM = { S: '♠', H: '♥', C: '♣', D: '♦', TRUMP: '主' };
const SEAT_NAME = ['我', '东', '北', '西'];
const cfg = createConfig(RULE_CONFIG_FILE);

function cardStr(c) {
  return c.isJoker ? (c.rank === 'BJ' ? '大' : '小') : SYM[c.suit] + c.rank;
}

/* ==================== 独立公开信息牌手（我） ==================== */

class ExpertHumanPlayer {
  constructor(roleTarget) {
    this.roleTarget = roleTarget; // 'dealer' | 'attacker'
    this.myBuried = null;
  }

  /** 评估 25 张手牌坐庄得分潜力（公开信息，仅看自己手牌） */
  evalHand(hand) {
    let bj = 0, rj = 0, twos = 0;
    const bySuit = { S: [], H: [], C: [], D: [] };
    const twoSuits = { S: 0, H: 0, C: 0, D: 0 };
    for (const c of hand) {
      if (c.isJoker) { if (c.rank === 'BJ') bj++; else rj++; }
      else if (c.rank === '2') { twos++; twoSuits[c.suit]++; }
      else bySuit[c.suit].push(c);
    }
    let bestSuit = 'S', bestSuitScore = -1, bestTrumpCount = 0;
    for (const s of SUITS) {
      const list = bySuit[s];
      const trCnt = bj + rj + twos + list.length;
      const byRank = new Map();
      list.forEach((c) => byRank.set(c.rank, (byRank.get(c.rank) || 0) + 1));
      let pairs = 0, high = 0;
      byRank.forEach((n, r) => {
        if (n >= 2) pairs++;
        if (r === 'A') high += n * 3;
        else if (r === 'K') high += n * 2;
        else if (r === 'Q') high += n * 1.2;
      });
      const sc = list.length * 4 + pairs * 3.5 + high + twoSuits[s] * 3.5;
      if (sc > bestSuitScore) { bestSuitScore = sc; bestSuit = s; bestTrumpCount = trCnt; }
    }
    const jokerPairs = (bj >= 2 ? 1 : 0) + (rj >= 2 ? 1 : 0);
    const twoPairs = SUITS.reduce((n, s) => n + (twoSuits[s] >= 2 ? 1 : 0), 0);
    const offAces = SUITS.filter((s) => s !== bestSuit)
      .reduce((n, s) => n + bySuit[s].filter((c) => c.rank === 'A').length, 0);
    const shortSuits = SUITS.filter((s) => s !== bestSuit && bySuit[s].length <= 3).length;
    const est = 12 + bestTrumpCount * 6.5 + bj * 5 + rj * 3 + jokerPairs * 10
      + twoPairs * 6 + offAces * 3.5 + shortSuits * 3;
    return { est, bestSuit, bestTrumpCount, bj, rj, twos };
  }

  decideScoreBid(state, seat, opts) {
    if (!opts || !opts.length) return null;
    if (this.roleTarget === 'attacker') return null; // 打闲局：让 AI 真实竞价坐庄
    const { est, bestTrumpCount } = this.evalHand(state.players[seat].hand);
    const level = opts[0];
    const opened = (state.bids || []).some((b) => b.type === 'score_bid');
    // 争庄局：稳健且积极地争合理合同（90 需 decent 牌，100 需强牌，110 仅极强牌）
    if (!opened && level === 90) return (est >= 82 || bestTrumpCount >= 10) ? 90 : null;
    if (level === 90) return (est >= 85 || bestTrumpCount >= 10) ? 90 : null;
    if (level === 100) return (est >= 105 && bestTrumpCount >= 11) ? 100 : null;
    if (level === 110) return (est >= 122 && bestTrumpCount >= 13) ? 110 : null;
    return null;
  }

  decideTrumpSuit(state, seat) {
    const hand = state.players[seat].hand; // 33 张含底
    let best = 'S', bestSc = -Infinity;
    for (const s of SUITS) {
      const tr = hand.filter((c) => c.isJoker || c.rank === '2' || c.suit === s);
      const off = hand.filter((c) => !c.isJoker && c.rank !== '2' && c.suit !== s);
      const byRank = new Map();
      tr.forEach((c) => byRank.set(cardKey(c), (byRank.get(cardKey(c)) || 0) + 1));
      let trPairs = 0, trHigh = 0;
      byRank.forEach((n, k) => {
        if (n >= 2) trPairs++;
        if (k.endsWith('-A')) trHigh += n * 3;
        else if (k.endsWith('-K')) trHigh += n * 2;
        else if (k.endsWith('-Q')) trHigh += n * 1.2;
        else if (k === `${s}-2`) trHigh += n * 4;
      });
      // 检查埋 8 张副牌后能造几门缺门+能埋多少分
      const offBySuit = SUITS.filter((u) => u !== s).map((u) => {
        const cs = off.filter((c) => c.suit === u);
        return { suit: u, len: cs.length, pts: pointsOf(cs, cfg), aces: cs.filter((c) => c.rank === 'A').length };
      }).sort((a, b) => a.len - b.len);
      let voidBonus = 0, rem = 8;
      for (const o of offBySuit) {
        if (o.len === 0) voidBonus += 7;
        else if (o.len <= rem && o.aces === 0) { voidBonus += 6; rem -= o.len; }
      }
      const offPts = pointsOf(off, cfg);
      const sc = tr.length * 5.2 + trPairs * 4.5 + trHigh + voidBonus + Math.min(offPts, 45) * 0.25;
      if (sc > bestSc) { bestSc = sc; best = s; }
    }
    return best;
  }

  decideBury(state, seat) {
    const hand = state.players[seat].hand, ti = state.trumpInfo;
    const off = hand.filter((c) => domainOf(c, ti) !== 'TRUMP');
    const tr = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
    const bySuit = new Map();
    off.forEach((c) => {
      if (!bySuit.has(c.suit)) bySuit.set(c.suit, []);
      bySuit.get(c.suit).push(c);
    });
    const byKey = new Map();
    off.forEach((c) => byKey.set(cardKey(c), (byKey.get(cardKey(c)) || 0) + 1));

    // 优先埋副牌分牌 + 造缺门（整门 ≤5 张且无 A 对）
    const voidable = new Set();
    const sortedSuits = [...bySuit.entries()].sort((a, b) => a[1].length - b[1].length);
    let budget = cfg.bottomCards;
    for (const [su, list] of sortedSuits) {
      const hasAcePair = list.filter((c) => c.rank === 'A').length >= 2;
      if (!hasAcePair && list.length <= Math.min(5, budget)) {
        voidable.add(su);
        budget -= list.length;
      }
    }
    const keepVal = (c) => {
      const pv = pointValue(c, cfg);
      const isPairCard = (byKey.get(cardKey(c)) || 0) >= 2;
      const len = (bySuit.get(c.suit) || []).length;
      let v = len * 1.4 + rankValue(c.rank) * 0.5;
      if (pv > 0) v -= pv * 2.2; // 副牌 10/K/5 强烈优先埋底
      if (voidable.has(c.suit)) v -= 9; // 顺手造缺门
      if (c.rank === 'A') v += isPairCard ? 18 : 10;
      if (isPairCard && pv === 0) v += 5;
      return v;
    };
    const picked = off.slice().sort((a, b) => keepVal(a) - keepVal(b)).slice(0, cfg.bottomCards);
    if (picked.length < cfg.bottomCards) {
      const restTr = tr.slice().sort((a, b) =>
        (a.isJoker ? 100 : 0) - (b.isJoker ? 100 : 0)
        || (a.rank === ti.levelRank ? 50 : 0) - (b.rank === ti.levelRank ? 50 : 0)
        || pointValue(a, cfg) - pointValue(b, cfg)
        || strengthInDomain(a, ti) - strengthInDomain(b, ti));
      for (const c of restTr) {
        if (picked.length >= cfg.bottomCards) break;
        picked.push(c);
      }
    }
    this.myBuried = picked.slice();
    return picked;
  }

  /** 构建仅依赖公开信息+本家手牌的上下文 */
  _ctx(state, seat) {
    const ti = state.trumpInfo;
    const dealerIdx = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
    const isDealer = seat === dealerIdx;
    const mem = buildMemory(state, seat);
    // 庄家额外知道自己埋的底牌
    const knownIds = new Set(state.players[seat].hand.map((c) => c.id));
    state.completedTricks.forEach((t) => t.plays.forEach((p) => p.cards.forEach((c) => knownIds.add(c.id))));
    if (state.currentTrick) state.currentTrick.plays.forEach((p) => p.cards.forEach((c) => knownIds.add(c.id)));
    if (isDealer && this.myBuried) this.myBuried.forEach((c) => knownIds.add(c.id));

    const deck = buildDeck(cfg);
    const unseen = deck.filter((c) => !knownIds.has(c.id));
    const unseenByDom = { TRUMP: [], S: [], H: [], C: [], D: [] };
    unseen.forEach((c) => unseenByDom[domainOf(c, ti)].push(c));

    const voids = [new Set(), new Set(), new Set(), new Set()];
    const noPairs = [new Set(), new Set(), new Set(), new Set()];
    const allTricks = state.completedTricks.concat(state.currentTrick ? [state.currentTrick] : []);
    for (const t of allTricks) {
      const lead = t.leadCombo;
      if (!lead || lead.type === 'eight') continue;
      for (const p of t.plays) {
        if (p.playerIdx === t.leadPlayerIdx) continue;
        const fol = p.cards.filter((c) => domainOf(c, ti) === lead.suit);
        if (fol.length < lead.n) voids[p.playerIdx].add(lead.suit);
        if (cfg.mustFollowPairAsPair && lead.type === 'pair') {
          const co = parseCombo(p.cards, ti, cfg);
          if (fol.length < 2 || !co || co.type !== 'pair') noPairs[p.playerIdx].add(lead.suit);
        }
      }
    }
    const knowledge = !isDealer ? buildPublicKnowledge(state, seat, mem) : null;
    let dealerPts = (state.penaltyPoints && state.penaltyPoints.dealer) || 0;
    let attackerPts = (state.penaltyPoints && state.penaltyPoints.attackers) || 0;
    state.completedTricks.forEach((t) => {
      if (t.winnerIdx === dealerIdx) dealerPts += t.points;
      else attackerPts += t.points;
    });
    const unseenPairsIn = (dom, minStr) => {
      const cnt = new Map();
      unseenByDom[dom].forEach((c) => {
        if (strengthInDomain(c, ti) > minStr) cnt.set(cardKey(c), (cnt.get(cardKey(c)) || 0) + 1);
      });
      let p = 0;
      cnt.forEach((n) => { if (n >= 2) p++; });
      return p;
    };
    const unseenHigher = (dom, str) => unseenByDom[dom].filter((c) => strengthInDomain(c, ti) > str).length;
    const attackersVoidIn = (dom) => [0, 1, 2, 3].filter((s) => s !== dealerIdx && voids[s].has(dom)).length;
    const anyAttackerHasTrump = [0, 1, 2, 3].some((s) => s !== dealerIdx && !voids[s].has('TRUMP'))
      && unseenByDom.TRUMP.length > 0;
    const dealerMaxTrump = knowledge ? knowledge.seats[dealerIdx].domains.get('TRUMP').count.max : unseenByDom.TRUMP.length;
    const dealerMaxTrumpPairs = knowledge ? knowledge.seats[dealerIdx].domains.get('TRUMP').pairs.max : unseenPairsIn('TRUMP', -Infinity);
    return {
      ti, dealerIdx, isDealer, mem, knowledge, unseen, unseenByDom, voids, noPairs,
      dealerPts, attackerPts, need: state.contractScore - dealerPts,
      unseenHigher, unseenPairsIn, attackersVoidIn, anyAttackerHasTrump,
      dealerMaxTrump, dealerMaxTrumpPairs,
      hand: state.players[seat].hand
    };
  }

  _wouldWin(state, trick, seat, cards) {
    const probe = {
      leadPlayerIdx: trick.leadPlayerIdx,
      leadCombo: trick.leadCombo,
      plays: trick.plays.concat([{
        playerIdx: seat, cards, combo: parseCombo(cards, state.trumpInfo, cfg),
        isDiscard: false, isEffectiveTrump: false
      }]),
      winnerIdx: null, points: 0
    };
    try { resolveTrick(probe, state.trumpInfo, cfg); return probe.winnerIdx === seat; }
    catch (e) { return false; }
  }

  _curWinner(state, trick) {
    const probe = {
      leadPlayerIdx: trick.leadPlayerIdx,
      leadCombo: trick.leadCombo,
      plays: trick.plays.map((p) => ({ ...p, cards: p.cards.slice() })),
      winnerIdx: null, points: 0
    };
    resolveTrick(probe, state.trumpInfo, cfg);
    return probe.plays.find((p) => p.playerIdx === probe.winnerIdx);
  }

  decidePlay(state, seat) {
    const ctx = this._ctx(state, seat);
    const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
    // 严格公开视图枚举合法候选（不偷看对手手牌校验甩牌）
    const view = isLead ? publicPlayView(state, seat, ctx.unseen, ctx.knowledge) : state;
    const cands = legalMoves(view, seat);
    if (cands.length === 1) return cands[0];

    let best = cands[0], bestScore = -Infinity;
    for (const cs of cands) {
      const sc = isLead ? this._scoreLead(state, seat, cs, ctx) : this._scoreFollow(state, seat, cs, ctx);
      if (sc > bestScore) { bestScore = sc; best = cs; }
    }
    const v = validatePlay(view, seat, best);
    return v.ok ? best : cands[0];
  }

  _pairBreakPenalty(cards, hand, ti) {
    const ids = new Set(cards.map((c) => c.id));
    const handCnt = new Map(), playCnt = new Map();
    hand.forEach((c) => handCnt.set(cardKey(c), (handCnt.get(cardKey(c)) || 0) + 1));
    cards.forEach((c) => playCnt.set(cardKey(c), (playCnt.get(cardKey(c)) || 0) + 1));
    let pen = 0;
    playCnt.forEach((n, k) => {
      const tot = handCnt.get(k) || 0;
      if (tot >= 2 && n === 1) pen += 7; // 拆对重罚
      else if (tot >= 2 && n === 2) pen += 3; // 整对垫走也损结构
    });
    void ids; void ti;
    return pen;
  }

  _scoreLead(state, seat, cards, ctx) {
    const { ti, isDealer, unseenHigher, unseenPairsIn, voids, unseenByDom, hand } = ctx;
    const co = parseCombo(cards, ti, cfg);
    if (!co) return -1e6;
    if (co.type === 'eight') return 500;
    const pts = pointsOf(cards, cfg);
    const maxS = Math.max(...cards.map((c) => strengthInDomain(c, ti)));
    const dom = co.suit;
    const handLen = hand.length;
    const trickNo = state.completedTricks.length + 1;
    const isLast = cards.length === handLen;
    let sc = 0;

    if (isLast) return 100 + pts;

    if (isDealer) {
      const hiSingle = unseenHigher(dom, maxS);
      const hiPair = unseenPairsIn(dom, maxS);
      const noAttTrump = !ctx.anyAttackerHasTrump;

      if (co.isTrump) {
        if (co.type === 'throw') {
          // 闲家已无主或残局甩主清场极强
          sc += noAttTrump ? (45 + cards.length * 4 + pts) : (trickNo >= 10 ? 22 + cards.length * 2 : 5);
        } else if (co.type === 'pair') {
          // 主对是庄家核心武器（赢墩率近 80%）
          if (hiPair === 0) {
            // 顶主对（如对大王）：保留到末墩守底或后段收割，早期先打次大主对
            sc += (handLen <= 6 || trickNo >= 12) ? 30 : (maxS >= 990 ? 14 : 26);
          } else {
            sc += 20 - hiPair * 2.5 - (maxS >= 970 ? 3 : 0);
          }
          if (noAttTrump) sc += 8;
        } else {
          // 庄家领单主：前段只宜用小主试探清主，绝不白送王/2
          const breaksPair = this._pairBreakPenalty(cards, hand, ti) > 0;
          if (breaksPair) sc -= 12;
          if (hiSingle === 0) {
            // 顶主单张（如单大王）：留作末墩守底/后手压分
            sc += (handLen <= 4 && ctx.need <= 35) ? 18 : (noAttTrump ? 15 : -12);
          } else if (maxS >= 970) {
            sc -= 14; // 前中段不拿单2/小王领单送控制
          } else {
            // 小主清主：主牌够多且闲家还有主时有用
            const myTr = hand.filter((c) => domainOf(c, ti) === 'TRUMP').length;
            sc += (myTr >= 7 && !noAttTrump) ? (10 - (maxS - 900) * 0.4 - pts * 0.6) : (2 - pts);
          }
        }
      } else {
        // 庄家领副牌
        const attVoid = ctx.attackersVoidIn(dom);
        const ruffRisk = noAttTrump ? 0 : (attVoid > 0 ? 18 : (unseenByDom[dom].length <= 6 ? 8 : 0));
        if (co.type === 'throw') {
          sc += (noAttTrump ? 34 + cards.length * 3 + pts : 8 - ruffRisk - pts * 0.8);
        } else if (co.type === 'pair') {
          if (hiPair === 0) {
            sc += 24 + pts * 0.8 - ruffRisk; // 副顶对（如 AA/KK）无将吃风险时强力走墩
          } else {
            // 非最大副对：小心送分给闲家大对！
            sc += 4 - hiPair * 4 - pts * 1.5 - ruffRisk;
          }
        } else {
          const breaksPair = this._pairBreakPenalty(cards, hand, ti) > 0;
          if (breaksPair) sc -= 10;
          if (hiSingle === 0) {
            sc += 18 + pts * 0.6 - ruffRisk; // 副牌顶单（A 或最大牌）
          } else {
            // 小副单：短门造缺门将吃（只出无分小牌）
            const mySuitLen = hand.filter((c) => domainOf(c, ti) === dom).length;
            sc += (pts === 0 && mySuitLen <= 3 && !noAttTrump) ? (8 - maxS * 0.3) : (1 - pts * 1.5 - maxS * 0.2);
          }
        }
      }
      return sc;
    }

    // ---- 闲家领出 ----
    const dealerVoid = voids[ctx.dealerIdx].has(dom);
    const domRemPts = (unseenByDom[dom].reduce((n, c) => n + pointValue(c, cfg), 0))
      + hand.filter((c) => domainOf(c, ti) === dom).reduce((n, c) => n + pointValue(c, cfg), 0);
    const dealerCanRuffSingle = !voids[ctx.dealerIdx].has('TRUMP') && ctx.dealerMaxTrump > 0;
    const dealerCanRuffPair = !ctx.noPairs[ctx.dealerIdx].has('TRUMP') && ctx.dealerMaxTrumpPairs > 0;
    const hiSingle = unseenHigher(dom, maxS);
    const hiPair = unseenPairsIn(dom, maxS);

    if (co.isTrump) {
      // 闲家领主：一般不如逼庄烧主或打强副对；单大王绝对留守末墩/压庄
      if (co.type === 'single' && maxS >= 990 && handLen > 3) sc -= 18;
      else if (co.type === 'pair' && hiPair === 0 && handLen <= 5) sc += 20;
      else if (co.type === 'single' && maxS < 970 && pts === 0 && !dealerCanRuffSingle) sc += 6;
      else sc -= 4 + pts * 1.2;
      if (this._pairBreakPenalty(cards, hand, ti) > 0 && co.type === 'single') sc -= 8;
      return sc;
    }

    // 闲家领副牌
    if (co.type === 'throw') {
      const leadPairs = co.units.filter((u) => u.type === 'pair').length;
      const canDealerRuff = leadPairs > 0
        ? (ctx.dealerMaxTrumpPairs >= leadPairs && ctx.dealerMaxTrump >= cards.length)
        : (ctx.dealerMaxTrump >= cards.length);
      if (dealerVoid && !canDealerRuff) {
        return 42 + pts * 1.8 + cards.length * 4; // 庄家缺门且无结构将吃能力：稳收跑分！
      }
      if (!dealerVoid) return 6 - pts * 1.5; // 庄家未示缺别瞎甩送将吃
      return (domRemPts <= 5 && pts === 0) ? -8 : (pts === 0 ? 4 : -pts * 2);
    }

    if (co.type === 'pair') {
      if (dealerVoid) {
        if (!dealerCanRuffPair) return 36 + pts * 1.6; // 庄无主对，副对稳走+接队友喂分！
        // 庄有主对：带分副对送将吃，无分无分门白给庄家垫两张
        if (pts > 0) return -12 - pts * 1.5;
        return domRemPts <= 5 ? -10 : 2;
      }
      // 庄未示缺：大副对是闲家最强开局；小副对（如 33/44）极易被庄家压死并诱导队友送分！
      if (hiPair === 0) return 28 + pts * 1.2;
      if (hiPair === 1 && maxS >= 12) return 20 + pts * 0.5;
      if (hiPair <= 2 && maxS >= 10 && pts === 0) return 12;
      return 3 - hiPair * 2.5 - pts * 1.2;
    }

    // 闲家领副单
    const breaksPair = this._pairBreakPenalty(cards, hand, ti) > 0;
    if (breaksPair) sc -= 9;
    if (dealerVoid) {
      if (!dealerCanRuffSingle) return sc + (hiSingle === 0 ? 30 + pts * 1.6 : 16 + pts);
      // 庄有主：逼烧主仅限无分小牌且该门仍有价值（或庄家还有分门怕免费垫牌）
      if (pts > 0) return sc - 14 - pts * 1.5;
      if (domRemPts <= 5) {
        // 无分门检查上墩是否刚送过且庄家垫副牌（没耗主）
        const lastT = state.completedTricks[state.completedTricks.length - 1];
        const dealerDiscardedOff = lastT && lastT.leadCombo.suit === dom
          && lastT.plays.some((p) => p.playerIdx === ctx.dealerIdx
            && p.cards.every((c) => domainOf(c, ti) !== 'TRUMP' && domainOf(c, ti) !== dom));
        if (dealerDiscardedOff) return sc - 14;
        return sc - 4;
      }
      return sc + 16 - maxS * 0.3; // 经典逼庄烧主！
    }
    if (hiSingle === 0) return sc + 22 + pts * 0.8; // 副牌顶单（A）试探/抢分
    return sc + (pts === 0 ? (9 - maxS * 0.25) : (-6 - pts * 1.2));
  }

  _scoreFollow(state, seat, cards, ctx) {
    const { ti, isDealer, dealerIdx, unseenHigher, unseenPairsIn, voids, hand } = ctx;
    const trick = state.currentTrick, lead = trick.leadCombo;
    const isLast = trick.plays.length === 3;
    const pts = pointsOf(cards, cfg);
    const trickPts = trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
    const totPts = trickPts + pts;
    const canWin = this._wouldWin(state, trick, seat, cards);
    const curWin = this._curWinner(state, trick);
    const teamWinning = isDealer ? (curWin.playerIdx === dealerIdx) : (curWin.playerIdx !== dealerIdx);
    const dealerPlayed = trick.plays.some((p) => p.playerIdx === dealerIdx);
    const allTrump = cards.every((c) => domainOf(c, ti) === 'TRUMP');
    const maxS = Math.max(...cards.map((c) => strengthInDomain(c, ti)));
    const isLastTrick = hand.length === cards.length;

    if (isLastTrick) return (canWin ? 100 : 0) + (canWin ? pts : -pts);

    let sc = 0;
    if (isDealer) {
      const seal = ctx.need > 0 && totPts >= ctx.need;
      if (canWin) {
        if (isLast) {
          sc += 35 + totPts * 1.8;
        } else {
          // 中位能赢：分墩用够大的牌锁墩，白墩用最小能赢牌
          sc += 22 + totPts * 0.9 - (totPts >= 10 ? 0 : maxS / 120);
          if (totPts >= 10) {
            const dom = allTrump ? 'TRUMP' : lead.suit;
            const hi = lead.type === 'pair' ? unseenPairsIn(dom, maxS) : unseenHigher(dom, maxS);
            sc += hi === 0 ? 10 : Math.min(6, maxS / 180);
          }
        }
        if (seal) sc += 20;
        // 末段留大主守底
        if (allTrump && maxS >= 990 && hand.length <= 6 && totPts < 15 && !seal) sc -= 12;
      } else {
        if (allTrump && !lead.isTrump) sc -= 25;
        sc -= pts * 2.2 + maxS / 40 + this._pairBreakPenalty(cards, hand, ti);
      }
      return sc;
    }

    // ---- 闲家跟牌 ----
    const deny = ctx.need > 0 && totPts >= ctx.need && (!dealerPlayed || !teamWinning);
    // 精确锁墩判断：庄家已出且队友在压；或庄家未出但队友牌庄家压不住
    let locked = false;
    if (teamWinning) {
      if (dealerPlayed) locked = true;
      else {
        const wAllTrump = curWin.cards.every((c) => domainOf(c, ti) === 'TRUMP');
        const wMaxS = Math.max(...curWin.cards.map((c) => strengthInDomain(c, ti)));
        if (wAllTrump) {
          const hi = lead.type === 'pair' ? unseenPairsIn('TRUMP', wMaxS) : unseenHigher('TRUMP', wMaxS);
          if (hi === 0 || ctx.dealerMaxTrump < lead.n || (lead.type === 'pair' && ctx.dealerMaxTrumpPairs === 0)) {
            locked = true;
          }
        } else if (['single', 'pair'].includes(lead.type)) {
          const canRuff = lead.type === 'pair' ? ctx.dealerMaxTrumpPairs > 0 : ctx.dealerMaxTrump > 0;
          const dVoid = voids[dealerIdx].has(lead.suit);
          const hi = lead.type === 'pair' ? unseenPairsIn(lead.suit, wMaxS) : unseenHigher(lead.suit, wMaxS);
          if (dVoid ? !canRuff : (hi === 0 && !canRuff)) locked = true;
        }
      }
    }

    if (locked) {
      // 锁墩：全力喂分，绝不超压浪费大牌/主牌，保对
      sc += pts * 5 - (allTrump && !lead.isTrump ? 30 : 0) - maxS / 50 - this._pairBreakPenalty(cards, hand, ti) * 0.6;
      if (canWin && !isLast) sc -= 5; // 不白超压队友
      return sc;
    }

    if (canWin) {
      if (isLast) {
        sc += 36 + totPts * 2.0;
      } else {
        sc += 24 + totPts * 1.1;
        // 避免无意义超压已经很强的队友（例如队友出王/主2或副A）
        if (teamWinning) {
          const wAllTrump = curWin.cards.every((c) => domainOf(c, ti) === 'TRUMP');
          const wMaxS = Math.max(...curWin.cards.map((c) => strengthInDomain(c, ti)));
          if (wAllTrump && wMaxS >= 970) sc -= 16;
          else if (!wAllTrump && wMaxS >= 14 && !voids[dealerIdx].has(lead.suit)) sc -= 12;
          else if (pts === 0 && trickPts === 0) sc -= 8;
        }
        // 省主牌：无分墩不随便将吃
        if (allTrump && !lead.isTrump && totPts < 10 && !deny) sc -= (16 - totPts);
        // 末段留大王/顶主抠底
        if (allTrump && maxS >= 990 && hand.length <= 6 && totPts < 15 && !deny) sc -= 14;
        // 非末家能赢尽量用够大但不过度浪费的牌
        sc -= maxS / 180;
      }
      if (deny) sc += 22;
      return sc;
    }

    // 赢不了（跟小或垫牌）
    if (allTrump && !lead.isTrump) sc -= 28;
    if (teamWinning) {
      // 关键纪律：庄家还没出！队友当前牌弱或庄家缺门可将吃时，绝不喂分（负分惩罚，而非正分地板）！
      const wAllTrump = curWin.cards.every((c) => domainOf(c, ti) === 'TRUMP');
      const wMaxS = Math.max(...curWin.cards.map((c) => strengthInDomain(c, ti)));
      const dVoid = !wAllTrump && voids[dealerIdx].has(lead.suit);
      const hi = lead.type === 'pair'
        ? unseenPairsIn(wAllTrump ? 'TRUMP' : lead.suit, wMaxS)
        : unseenHigher(wAllTrump ? 'TRUMP' : lead.suit, wMaxS);
      if (dVoid && (lead.type === 'pair' ? ctx.dealerMaxTrumpPairs > 0 : ctx.dealerMaxTrump > 0)) {
        sc -= pts * 1.8; // 将吃口绝不喂分
      } else if (hi === 0) {
        sc += pts * 2.5; // 队友牌无敌（仅可能被隐性缺门将吃），适度喂分
      } else if (hi <= 2 && wMaxS >= 12) {
        sc += pts * 0.8; // 队友大牌较稳，小幅试探
      } else {
        sc -= pts * 1.4; // 队友牌弱（如小副对 ♣3♣3 或 J 以下单张），严禁庄前送分！
      }
    } else {
      // 庄家在压：绝不送分！
      sc -= pts * (deny ? 4 : 2.5);
    }
    sc -= maxS / 40 + this._pairBreakPenalty(cards, hand, ti);
    // 副牌无敌大单（如 A）尽量保留反压
    if (!allTrump && cards.some((c) => domainOf(c, ti) !== 'TRUMP' && unseenHigher(domainOf(c, ti), strengthInDomain(c, ti)) === 0)) {
      sc -= 6;
    }
    return sc;
  }
}

/* ==================== 单局运行 + 全量日志记录 ==================== */

function playMatchGame(seed, firstBidder, roleTarget) {
  const ai = new SharedAttackStrategy('normal');
  const me = new ExpertHumanPlayer(roleTarget);
  const rng = createRng(seed);
  let st = createInitialState(cfg, null, rng, { dealerIdx: firstBidder });
  let deals = 0, guard = 0;
  let bidHistory = [], trumpChoice = null, buryCards = null, initialHands = null, initialBottom = null;

  while (st.phase !== 'SCORING' && guard++ < 6000) {
    if (st.phase === 'INIT_DEAL') {
      st = transition(st, { type: 'DEAL', rng });
      deals++;
      bidHistory = [];
      initialHands = st.players.map((p) => p.hand.map((c) => c.id));
      initialBottom = st.bottomCards.map((c) => c.id);
      if (deals > 12) return { skipped: true, reason: 'too-many-redeals', seed, deals };
      continue;
    }
    if (st.phase === 'BIDDING') {
      const seat = st.turnIdx;
      const opts = scoreBidOptions(st, seat, cfg);
      const score = seat === ME
        ? me.decideScoreBid(st, seat, opts)
        : ai.decideScoreBid(st, seat, opts, rng);
      const est = seat === ME ? me.evalHand(st.players[seat].hand).est : ai.estimateSanDaYiPoints(st, seat);
      bidHistory.push({ seat, score, est, opts0: opts[0] || null });
      st = transition(st, score === null
        ? { type: 'PASS_BID', playerIdx: seat, ts: 0 }
        : { type: 'SCORE_BID', playerIdx: seat, score, ts: 0 });
      continue;
    }
    if (st.phase === 'CHOOSE_TRUMP') {
      const d = st.dealerIdx;
      // 若抢庄结果与目标角色不符，记录竞价后跳过（用于凑齐 50 庄 + 50 闲）
      if ((roleTarget === 'dealer' && d !== ME) || (roleTarget === 'attacker' && d === ME)) {
        return { skipped: true, reason: 'role-mismatch', seed, dealerIdx: d, contract: st.contractScore, bidHistory };
      }
      const suit = d === ME ? me.decideTrumpSuit(st, d) : ai.decideTrumpSuit(st, d);
      // 同步记录启发式各花色评分供审计
      const suitScores = d !== ME ? Object.fromEntries(SUITS.map((s) => [s, ai._trumpSuitScore(st, d, s)])) : null;
      const hand33 = st.players[d].hand.map((c) => c.id);
      trumpChoice = { dealerIdx: d, suit, suitScores, hand33 };
      st = transition(st, { type: 'CHOOSE_TRUMP', playerIdx: d, suit, ts: 0 });
      continue;
    }
    if (st.phase === 'BURYING') {
      const d = st.dealerIdx;
      const cards = d === ME ? me.decideBury(st, d) : ai.decideBury(st, d, rng);
      buryCards = { dealerIdx: d, cards: cards.map((c) => c.id), points: pointsOf(cards, cfg) };
      st = transition(st, { type: 'BURY', playerIdx: d, cards, ts: 0 });
      continue;
    }
    if (st.phase === 'PLAYING') {
      const seat = st.turnIdx;
      const cards = seat === ME ? me.decidePlay(st, seat) : ai.decidePlay(st, seat, rng);
      const v = validatePlay(st, seat, cards);
      if (!v.ok) throw new Error(`非法出牌 seed=${seed} seat=${seat}: ${v.reason}`);
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
      continue;
    }
    throw new Error(`异常阶段 ${st.phase}`);
  }
  if (st.phase !== 'SCORING') throw new Error(`未完成 seed=${seed}`);
  const s = st.lastSettle;
  if (s.dealerPoints + s.attackerPoints !== 200) throw new Error(`分不守恒 seed=${seed}`);
  const lastTrick = st.completedTricks[st.completedTricks.length - 1];
  return {
    skipped: false,
    seed,
    firstBidder,
    deals,
    roleTarget,
    dealerIdx: s.dealerIdx,
    iAmDealer: s.dealerIdx === ME,
    contract: s.contractScore,
    trumpSuit: st.trumpInfo.trumpSuit,
    dealerPoints: s.dealerPoints,
    attackerPoints: s.attackerPoints,
    bottomPoints: s.bottomPoints,
    penaltyPoints: s.penaltyPoints,
    dealerWon: s.winnerTeam === 'dealer',
    iWon: (s.dealerIdx === ME) ? (s.winnerTeam === 'dealer') : (s.winnerTeam === 'attackers'),
    dealerWonBottom: lastTrick.winnerIdx === s.dealerIdx,
    trickCount: st.completedTricks.length,
    bidHistory,
    trumpChoice,
    buryCards,
    initialHands,
    initialBottom,
    tricks: st.completedTricks.map((t, idx) => ({
      no: idx + 1,
      leadIdx: t.leadPlayerIdx,
      leadType: t.leadCombo.type,
      leadSuit: t.leadCombo.suit,
      leadN: t.leadCombo.n,
      winnerIdx: t.winnerIdx,
      points: t.points,
      plays: t.plays.map((p) => ({
        seat: p.playerIdx,
        cards: p.cards.map((c) => c.id),
        pts: pointsOf(p.cards, cfg),
        isDiscard: p.isDiscard,
        isEffectiveTrump: p.isEffectiveTrump
      }))
    }))
  };
}

function main() {
  const t0 = Date.now();
  const targetEach = Number(process.argv[2] || 50);
  const games = [];
  const skippedBids = [];

  // 1) 50 局：我坐庄 vs 3 个线上同款 AI 闲家（SharedAttackStrategy 启用渐进读牌）
  let seed = 10001;
  let dealerDone = 0;
  while (dealerDone < targetEach) {
    const res = playMatchGame(seed, (seed - 10001) % 4, 'dealer');
    if (res.skipped) skippedBids.push(res);
    else { dealerDone++; res.gid = games.length + 1; games.push(res); }
    seed++;
    if (dealerDone % 10 === 0 && !res.skipped) {
      process.stderr.write(`[我庄] ${dealerDone}/${targetEach} (elapsed ${((Date.now() - t0) / 1000).toFixed(1)}s)\n`);
    }
  }

  // 2) 50 局：我打闲（+ 2 个 AI 闲家）vs 1 个线上同款 AI 庄家
  seed = 20001;
  let attackerDone = 0;
  while (attackerDone < targetEach) {
    const res = playMatchGame(seed, (seed - 20001) % 4, 'attacker');
    if (res.skipped) skippedBids.push(res);
    else { attackerDone++; res.gid = games.length + 1; games.push(res); }
    seed++;
    if (attackerDone % 10 === 0 && !res.skipped) {
      process.stderr.write(`[我闲] ${attackerDone}/${targetEach} (elapsed ${((Date.now() - t0) / 1000).toFixed(1)}s)\n`);
    }
  }

  const outPath = path.join(os.tmpdir(), 'sdy-100-audit.json');
  fs.writeFileSync(outPath, JSON.stringify({ elapsedSec: (Date.now() - t0) / 1000, games, skippedBids }));

  const summarize = (list, label) => {
    const n = list.length;
    const myWins = list.filter((g) => g.iWon).length;
    const dWins = list.filter((g) => g.dealerWon).length;
    const avgD = list.reduce((s, g) => s + g.dealerPoints, 0) / n;
    const avgA = list.reduce((s, g) => s + g.attackerPoints, 0) / n;
    const avgC = list.reduce((s, g) => s + g.contract, 0) / n;
    const avgB = list.reduce((s, g) => s + g.bottomPoints, 0) / n;
    const dBot = list.filter((g) => g.dealerWonBottom).length;
    const sweeps = list.filter((g) => g.dealerPoints === 200).length;
    const zeros = list.filter((g) => g.dealerPoints === 0).length;
    const contracts = {};
    list.forEach((g) => { contracts[g.contract] = (contracts[g.contract] || 0) + 1; });
    console.log(`\n=== ${label} (${n} 局) ===`);
    console.log(`我胜率: ${(myWins / n * 100).toFixed(1)}% (${myWins}/${n}) | 庄胜率: ${(dWins / n * 100).toFixed(1)}% (${dWins}/${n})`);
    console.log(`平均庄分: ${avgD.toFixed(1)} | 平均闲分: ${avgA.toFixed(1)} | 平均合同: ${avgC.toFixed(1)} | 平均底分: ${avgB.toFixed(1)}`);
    console.log(`庄保底率: ${(dBot / n * 100).toFixed(1)}% (${dBot}/${n}) | 庄满分: ${sweeps} | 庄零分: ${zeros}`);
    console.log(`合同分布: ${JSON.stringify(contracts)}`);
  };

  summarize(games.filter((g) => g.iAmDealer), '我坐庄 vs 3 AI 闲家 (SharedAttackStrategy)');
  summarize(games.filter((g) => !g.iAmDealer), '我打闲 + 2 AI 闲家 vs 1 AI 庄家');
  console.log(`\n总耗时: ${((Date.now() - t0) / 1000).toFixed(1)}s | 全量牌谱已保存至: ${outPath}`);
}

if (require.main === module) main();
module.exports = { ExpertHumanPlayer, playMatchGame };
