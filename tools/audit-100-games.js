/**
 * tools/audit-100-games.js —— 对 100 局完整牌谱 (%TEMP%/sdy-100-audit.json) 做全维度策略缺陷扫描。
 *
 * 严格区分「公开信息下可判定的策略失误」与「事后诸葛亮」：
 * 每一项扫描都完整重放每一局的 GameState，站在该 AI 决策当刻的公开视图+本家手牌计算指标。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createConfig } = require('../miniprogram/engine/config');
const RULE_CONFIG_FILE = require('../miniprogram/rule-config');
const { createInitialState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { buildDeck } = require('../miniprogram/engine/deck');
const { parseCombo, domainOf, pointsOf, strengthInDomain, isPair } = require('../miniprogram/engine/combo');
const { pointValue, cardKey, rankValue } = require('../miniprogram/engine/card');
const { resolveTrick } = require('../miniprogram/engine/trick');
const { legalMoves } = require('../miniprogram/engine/validate');
const { buildMemory } = require('../miniprogram/ai/memory');
const { buildPublicKnowledge } = require('../miniprogram/ai/public-knowledge');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { createRng } = require('../miniprogram/utils/random');

const cfg = createConfig(RULE_CONFIG_FILE);
const SYM = { S: '♠', H: '♥', C: '♣', D: '♦', TRUMP: '主' };
const SEAT_NAME = ['我', '东', '北', '西'];
const cardStr = (c) => (c.isJoker ? (c.rank === 'BJ' ? '大' : '小') : SYM[c.suit] + c.rank);
const fmtCards = (cs) => cs.map(cardStr).join('');

function findCards(hand, ids) {
  return ids.map((id) => {
    const c = hand.find((x) => x.id === id);
    if (!c) throw new Error(`hand missing ${id}`);
    return c;
  });
}

function curWinner(st, t) {
  const probe = {
    leadPlayerIdx: t.leadPlayerIdx, leadCombo: t.leadCombo,
    plays: t.plays.map((p) => ({ ...p, cards: p.cards.slice() })),
    winnerIdx: null, points: 0
  };
  resolveTrick(probe, st.trumpInfo, cfg);
  return probe.plays.find((p) => p.playerIdx === probe.winnerIdx);
}

function wouldWin(st, t, seat, cards) {
  const probe = {
    leadPlayerIdx: t.leadPlayerIdx, leadCombo: t.leadCombo,
    plays: t.plays.concat([{
      playerIdx: seat, cards, combo: parseCombo(cards, st.trumpInfo, cfg),
      isDiscard: false, isEffectiveTrump: false
    }]),
    winnerIdx: null, points: 0
  };
  try { resolveTrick(probe, st.trumpInfo, cfg); return probe.winnerIdx === seat; }
  catch (e) { return false; }
}

function main() {
  const data = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'sdy-100-audit.json'), 'utf8'));
  const games = data.games;
  const ai = new SharedAttackStrategy('normal');
  const deck = buildDeck(cfg);

  const stats = {
    // 1. 竞价统计（含 skippedBids）
    aiBidOpens: 0, aiBid100Plus: 0, aiDealerBidEsts: [],
    // 2. 选主（50 AI 庄局）
    r7Overrides: [], trumpChoiceSuboptimal: [],
    // 3. 埋底（50 AI 庄局）
    buryBuriedAces: [], buryBuriedAcePairs: [], buryLeftK10Buried5Or0: [], buryMissedVoid: [],
    // 4. 庄家领出（50 AI 庄局）
    dealerWeakOffPairLeads: [],
    dealerOffLeadWhenAttTrumpZero: [],
    dealerEarlyHighSingleTrump: [],
    dealerLeadStatsByType: {},
    // 5. 庄家跟牌/守底（50 AI 庄局）
    dealerMissRuffHighPts: [],
    dealerWastedTopTrumpEarly: [],
    dealerLostBottomDetails: [],
    dealerVoidBlindnessCount: 0, // _r5SeatVoids 漏掉的缺主/半跟缺门次数
    dealerVoidBlindExamples: [],
    // 6. 闲家庄前弱牌喂分（全部 100 局的 AI 闲家）
    attFeedBeforeDealerWeak: [],
    attFeedBeforeDealerDealerVoid: [],
    // 7. 闲家领弱副对（全部 100 局的 AI 闲家）
    attWeakOffPairLeads: [],
    // 8. 闲家锁墩漏喂分
    attLockedMissedFeed: [],
    // 9. 闲家超压已强队友/浪费大主
    attOvertookStrongMate: [],
    // 10. 闲家对庄家领主/副时白送分（非被迫垫分给庄家）
    attVoluntaryPointDumpToDealer: [],
    // 11. 闲家无分门/死门续送
    attDryVoidRepeatLead: [],
    // 12. 闲家白放高分墩不将吃（有主/主对能吃≥15分却不吃）
    attRefusedRuffHighPts: [],
    // 13. 闲家残局提前丢大王/顶主
    attWastedJokerBeforeLast: [],
    // 14. 闲家牌型领出统计
    attLeadStatsByType: {}
  };

  // ---- 竞价汇总 ----
  const allAuctions = games.concat(data.skippedBids || []);
  for (const g of allAuctions) {
    if (!g.bidHistory) continue;
    for (const b of g.bidHistory) {
      if (b.seat === 0) continue;
      if (b.score !== null) {
        stats.aiBidOpens++;
        if (b.score >= 100) stats.aiBid100Plus++;
      }
    }
  }

  for (const g of games) {
    // 竞价校准（AI 庄家局）
    if (!g.iAmDealer) {
      const winBid = g.bidHistory.filter((b) => b.seat === g.dealerIdx && b.score !== null).pop();
      stats.aiDealerBidEsts.push({
        gid: g.gid, seed: g.seed, contract: g.contract,
        est: winBid ? winBid.est : null, actual: g.dealerPoints, won: g.dealerWon
      });
    }

    // 重放整局以精确拿到每步前的完整 GameState
    const rng = createRng(g.seed);
    let st = createInitialState(cfg, null, rng, { dealerIdx: g.firstBidder });
    for (let d = 0; d < g.deals; d++) {
      if (st.phase === 'INIT_DEAL') st = transition(st, { type: 'DEAL', rng });
      if (d < g.deals - 1) {
        // 之前几副是全 pass 重发
        for (let k = 0; k < 4; k++) st = transition(st, { type: 'PASS_BID', playerIdx: st.turnIdx, ts: 0 });
      }
    }
    // 校验发牌一致
    if (st.players[0].hand.map((c) => c.id).join(',') !== g.initialHands[0].join(',')) {
      throw new Error(`重放发牌不一致 G${g.gid} seed=${g.seed}`);
    }
    for (const b of g.bidHistory) {
      st = transition(st, b.score === null
        ? { type: 'PASS_BID', playerIdx: b.seat, ts: 0 }
        : { type: 'SCORE_BID', playerIdx: b.seat, score: b.score, ts: 0 });
    }

    // ---- 选主审计（AI 庄） ----
    if (!g.iAmDealer && g.trumpChoice) {
      const d = g.dealerIdx;
      const scs = g.trumpChoice.suitScores;
      const bestHeurSuit = Object.entries(scs).sort((a, b) => b[1] - a[1])[0][0];
      const hand33 = st.players[d].hand;
      const suitLen = (su) => hand33.filter((c) => !c.isJoker && c.rank !== '2' && c.suit === su).length;
      const suitPairs = (su) => {
        const m = new Map();
        hand33.filter((c) => !c.isJoker && c.rank !== '2' && c.suit === su)
          .forEach((c) => m.set(c.rank, (m.get(c.rank) || 0) + 1));
        return [...m.values()].reduce((n, v) => n + Math.floor(v / 2), 0);
      };
      if (g.trumpSuit !== bestHeurSuit) {
        stats.r7Overrides.push({
          gid: g.gid, seed: g.seed, chosen: g.trumpSuit, heurBest: bestHeurSuit,
          chosenScore: scs[g.trumpSuit], heurScore: scs[bestHeurSuit],
          chosenLen: suitLen(g.trumpSuit), heurLen: suitLen(bestHeurSuit),
          chosenPairs: suitPairs(g.trumpSuit), heurPairs: suitPairs(bestHeurSuit),
          dealerPoints: g.dealerPoints, won: g.dealerWon
        });
      }
    }
    st = transition(st, { type: 'CHOOSE_TRUMP', playerIdx: g.dealerIdx, suit: g.trumpSuit, ts: 0 });

    // ---- 埋底审计（AI 庄） ----
    const buryObj = findCards(st.players[g.dealerIdx].hand, g.buryCards.cards);
    if (!g.iAmDealer) {
      const hand33 = st.players[g.dealerIdx].hand;
      const ti = st.trumpInfo;
      const buryIds = new Set(buryObj.map((c) => c.id));
      const kept = hand33.filter((c) => !buryIds.has(c.id));
      const buriedOffAces = buryObj.filter((c) => domainOf(c, ti) !== 'TRUMP' && c.rank === 'A');
      if (buriedOffAces.length > 0) {
        const nonAceOffKept = kept.filter((c) => domainOf(c, ti) !== 'TRUMP' && c.rank !== 'A' && pointValue(c, cfg) === 0);
        if (nonAceOffKept.length > 0) {
          stats.buryBuriedAces.push({
            gid: g.gid, seed: g.seed, buried: fmtCards(buryObj),
            acesBuried: fmtCards(buriedOffAces),
            keptTrashSample: fmtCards(nonAceOffKept.slice(0, 6)),
            dealerPoints: g.dealerPoints, won: g.dealerWon
          });
        }
        // 是否埋了一对 A？
        const aceBySuit = new Map();
        buriedOffAces.forEach((c) => aceBySuit.set(c.suit, (aceBySuit.get(c.suit) || 0) + 1));
        if ([...aceBySuit.values()].some((n) => n >= 2)) {
          stats.buryBuriedAcePairs.push({ gid: g.gid, seed: g.seed, buried: fmtCards(buryObj), won: g.dealerWon });
        }
      }
      // 是否留下副牌 K/10（10分），却埋了 5 分或 0 分牌？
      const keptOff10K = kept.filter((c) => domainOf(c, ti) !== 'TRUMP' && pointValue(c, cfg) === 10);
      const buriedLowPts = buryObj.filter((c) => domainOf(c, ti) !== 'TRUMP' && pointValue(c, cfg) < 10);
      if (keptOff10K.length > 0 && buriedLowPts.length > 0) {
        stats.buryLeftK10Buried5Or0.push({
          gid: g.gid, seed: g.seed,
          keptOff10K: fmtCards(keptOff10K),
          buriedLowPts: fmtCards(buriedLowPts),
          buriedPts: g.buryCards.points,
          dealerPoints: g.dealerPoints, won: g.dealerWon
        });
      }
      // 埋完后某副门只剩 1 张非 A 废牌，却埋了另一长门的 0 分牌（错失造缺门）
      const keptBySuit = { S: [], H: [], C: [], D: [] };
      kept.filter((c) => domainOf(c, ti) !== 'TRUMP').forEach((c) => keptBySuit[c.suit].push(c));
      const stubSuits = Object.entries(keptBySuit).filter(([, l]) => l.length === 1 && l[0].rank !== 'A' && pointValue(l[0], cfg) === 0);
      const buried0 = buryObj.filter((c) => domainOf(c, ti) !== 'TRUMP' && pointValue(c, cfg) === 0
        && (keptBySuit[c.suit] || []).length >= 2);
      if (stubSuits.length > 0 && buried0.length > 0) {
        stats.buryMissedVoid.push({
          gid: g.gid, seed: g.seed,
          stub: stubSuits.map(([s, l]) => `${SYM[s]}(留${fmtCards(l)})`).join(','),
          buriedFromLong: fmtCards(buried0),
          won: g.dealerWon
        });
      }
    }
    st = transition(st, { type: 'BURY', playerIdx: g.dealerIdx, cards: buryObj, ts: 0 });

    // ---- 逐墩逐手审计 ----
    const ti = st.trumpInfo;
    const dealerIdx = g.dealerIdx;
    const realVoids = [new Set(), new Set(), new Set(), new Set()]; // 精确公开缺门（含主+半跟）
    const realNoPairs = [new Set(), new Set(), new Set(), new Set()];

    for (const tr of g.tricks) {
      for (let pi = 0; pi < tr.plays.length; pi++) {
        const pl = tr.plays[pi];
        const seat = pl.seat;
        const cards = findCards(st.players[seat].hand, pl.cards);
        const isAI = seat !== 0;
        const isDealer = seat === dealerIdx;
        const isLead = pi === 0;
        const hand = st.players[seat].hand;

        if (isAI) {
          const mem = buildMemory(st, seat);
          const knownIds = new Set(hand.map((c) => c.id));
          st.completedTricks.forEach((t) => t.plays.forEach((p) => p.cards.forEach((c) => knownIds.add(c.id))));
          if (st.currentTrick) st.currentTrick.plays.forEach((p) => p.cards.forEach((c) => knownIds.add(c.id)));
          if (isDealer) st.bottomCards.forEach((c) => knownIds.add(c.id));
          const unseen = deck.filter((c) => !knownIds.has(c.id));
          const unseenByDom = { TRUMP: [], S: [], H: [], C: [], D: [] };
          unseen.forEach((c) => unseenByDom[domainOf(c, ti)].push(c));
          const unseenHigher = (d, s) => unseenByDom[d].filter((c) => strengthInDomain(c, ti) > s).length;
          const unseenPairsHigher = (d, s) => {
            const m = new Map();
            unseenByDom[d].forEach((c) => {
              if (strengthInDomain(c, ti) > s) m.set(cardKey(c), (m.get(cardKey(c)) || 0) + 1);
            });
            let cnt = 0; m.forEach((v) => { if (v >= 2) cnt++; }); return cnt;
          };

          // 检查庄家 _r5SeatVoids 盲区
          if (isDealer) {
            const aiVoids = ai._r5SeatVoids(st);
            let missed = [];
            for (let s = 0; s < 4; s++) {
              if (s === dealerIdx) continue;
              for (const d of realVoids[s]) {
                if (!aiVoids[s].has(d)) missed.push(`${SEAT_NAME[s]}缺${SYM[d]}`);
              }
            }
            if (missed.length > 0) {
              stats.dealerVoidBlindnessCount++;
              if (stats.dealerVoidBlindExamples.length < 15 && isLead) {
                stats.dealerVoidBlindExamples.push({
                  gid: g.gid, seed: g.seed, trick: tr.no, missed: missed.join(','),
                  played: fmtCards(cards), trickWinnerIsDealer: tr.winnerIdx === dealerIdx, trickPts: tr.points
                });
              }
            }
          }

          const co = parseCombo(cards, ti, cfg);
          const pts = pointsOf(cards, cfg);

          if (isLead) {
            // 领出牌型胜率统计
            const bucket = isDealer ? stats.dealerLeadStatsByType : stats.attLeadStatsByType;
            const key = (co.isTrump ? '主' : '副') + co.type;
            if (!bucket[key]) bucket[key] = { n: 0, won: 0, pts: 0, dealerPts: 0 };
            bucket[key].n++;
            const wonByMyTeam = isDealer ? (tr.winnerIdx === dealerIdx) : (tr.winnerIdx !== dealerIdx);
            if (wonByMyTeam) bucket[key].won++;
            bucket[key].pts += tr.points;
            if (tr.winnerIdx === dealerIdx) bucket[key].dealerPts += tr.points;

            const maxS = Math.max(...cards.map((c) => strengthInDomain(c, ti)));
            const hiPair = co.type === 'pair' ? unseenPairsHigher(co.suit, maxS) : 0;

            if (isDealer) {
              // 4A. 庄家领小副对（≥2 对更大未见）
              if (!co.isTrump && co.type === 'pair' && hiPair >= 2) {
                stats.dealerWeakOffPairLeads.push({
                  gid: g.gid, seed: g.seed, trick: tr.no, handLen: hand.length,
                  cards: fmtCards(cards), hiPair, unseenTr: unseenByDom.TRUMP.length,
                  myTr: hand.filter((c) => domainOf(c, ti) === 'TRUMP').length,
                  won: tr.winnerIdx === dealerIdx, trickPts: tr.points,
                  plays: tr.plays.map((p) => `${SEAT_NAME[p.seat]}:${p.cards.length}`).join(' ')
                });
              }
              // 4B. 全部未见主牌=0（三家全无主！），庄家手握多张主牌却去领易输副牌
              const myTr = hand.filter((c) => domainOf(c, ti) === 'TRUMP').length;
              if (!co.isTrump && unseenByDom.TRUMP.length === 0 && myTr >= 2
                  && ((co.type === 'pair' && hiPair > 0) || (co.type === 'single' && unseenHigher(co.suit, maxS) > 0))) {
                stats.dealerOffLeadWhenAttTrumpZero.push({
                  gid: g.gid, seed: g.seed, trick: tr.no, handLen: hand.length,
                  cards: fmtCards(cards), myTr, won: tr.winnerIdx === dealerIdx, trickPts: tr.points
                });
              }
              // 4C. 庄家前 10 墩领单王/单2
              if (co.isTrump && co.type === 'single' && maxS >= 970 && tr.no <= 10 && hand.length > 2) {
                stats.dealerEarlyHighSingleTrump.push({
                  gid: g.gid, seed: g.seed, trick: tr.no, cards: fmtCards(cards),
                  won: tr.winnerIdx === dealerIdx, trickPts: tr.points
                });
              }
            } else {
              // 闲家领出
              const dVoid = realVoids[dealerIdx].has(co.suit);
              // 7. 闲家领弱副对（庄未示缺且 ≥3 更大副对未见，且非对子本身≤8点）
              if (!co.isTrump && co.type === 'pair' && !dVoid && hiPair >= 3 && maxS <= 8) {
                stats.attWeakOffPairLeads.push({
                  gid: g.gid, seed: g.seed, trick: tr.no, seat: SEAT_NAME[seat],
                  cards: fmtCards(cards), hiPair,
                  dealerWon: tr.winnerIdx === dealerIdx, trickPts: tr.points,
                  gameDealer: SEAT_NAME[dealerIdx]
                });
              }
              // 11. 闲家无分门（剩分≤5）且庄家已示缺门续送（且上一墩同门庄已垫副牌）
              const domRemPts = unseenByDom[co.suit].reduce((n, c) => n + pointValue(c, cfg), 0)
                + hand.filter((c) => domainOf(c, ti) === co.suit).reduce((n, c) => n + pointValue(c, cfg), 0);
              if (!co.isTrump && dVoid && domRemPts <= 5 && hand.length > 3) {
                const prevT = st.completedTricks[st.completedTricks.length - 1];
                if (prevT && prevT.leadCombo.suit === co.suit) {
                  const dPlay = prevT.plays.find((p) => p.playerIdx === dealerIdx);
                  const dDiscOff = dPlay && dPlay.cards.every((c) => domainOf(c, ti) !== 'TRUMP' && domainOf(c, ti) !== co.suit);
                  if (dDiscOff) {
                    stats.attDryVoidRepeatLead.push({
                      gid: g.gid, seed: g.seed, trick: tr.no, seat: SEAT_NAME[seat],
                      cards: fmtCards(cards), domRemPts
                    });
                  }
                }
              }
            }
          } else {
            // 跟牌审计
            const t = st.currentTrick;
            const lead = t.leadCombo;
            const cands = legalMoves(st, seat);
            const curWin = curWinner(st, t);
            const dealerPlayed = t.plays.some((p) => p.playerIdx === dealerIdx);
            const wonNow = wouldWin(st, t, seat, cards);
            const trickPtsNow = t.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);

            if (!isDealer) {
              const mateWinning = curWin.playerIdx !== dealerIdx;
              const knowledge = buildPublicKnowledge(st, seat, mem);
              const dMaxTr = knowledge.seats[dealerIdx].domains.get('TRUMP').count.max;
              const dMaxTrP = knowledge.seats[dealerIdx].domains.get('TRUMP').pairs.max;

              // 6. 闲家在庄家未出、队友牌不稳（未锁墩）时主动喂分（存在 0 分合法跟牌却出带分牌！）
              if (!dealerPlayed && mateWinning && !wonNow && pts > 0) {
                const zeroCand = cands.find((cs) => pointsOf(cs, cfg) === 0);
                if (zeroCand) {
                  const wAllTr = curWin.cards.every((c) => domainOf(c, ti) === 'TRUMP');
                  const wMaxS = Math.max(...curWin.cards.map((c) => strengthInDomain(c, ti)));
                  const wDom = wAllTr ? 'TRUMP' : lead.suit;
                  const hi = lead.type === 'pair' ? unseenPairsHigher(wDom, wMaxS) : unseenHigher(wDom, wMaxS);
                  const dVoid = !wAllTr && realVoids[dealerIdx].has(lead.suit);
                  const dCanRuff = dVoid && (lead.type === 'pair' ? dMaxTrP > 0 : dMaxTr > 0);
                  if (dCanRuff) {
                    stats.attFeedBeforeDealerDealerVoid.push({
                      gid: g.gid, seed: g.seed, trick: tr.no, seat: SEAT_NAME[seat],
                      mateCards: fmtCards(curWin.cards), aiCards: fmtCards(cards), ptsFed: pts,
                      dealerWon: tr.winnerIdx === dealerIdx, trickPts: tr.points,
                      iAmDealer: g.iAmDealer
                    });
                  } else if ((lead.type === 'pair' && hi >= 2) || (lead.type === 'single' && hi >= 4)) {
                    stats.attFeedBeforeDealerWeak.push({
                      gid: g.gid, seed: g.seed, trick: tr.no, seat: SEAT_NAME[seat],
                      leadType: lead.type, mateCards: fmtCards(curWin.cards), hi,
                      aiCards: fmtCards(cards), alt0: fmtCards(zeroCand), ptsFed: pts,
                      dealerWon: tr.winnerIdx === dealerIdx, trickPts: tr.points,
                      iAmDealer: g.iAmDealer
                    });
                  }
                }
              }

              // 8. 闲家锁墩（庄已出且队友在压）却漏喂分（手里有≥10分合法可喂却出了 0 分）
              if (dealerPlayed && mateWinning && pts === 0 && hand.length > cards.length) {
                const bigFeed = cands.filter((cs) => pointsOf(cs, cfg) >= 10 && !cs.every((c) => domainOf(c, ti) === 'TRUMP'));
                if (bigFeed.length > 0) {
                  stats.attLockedMissedFeed.push({
                    gid: g.gid, seed: g.seed, trick: tr.no, seat: SEAT_NAME[seat],
                    handLen: hand.length, aiCards: fmtCards(cards),
                    bestFeed: fmtCards(bigFeed.sort((a, b) => pointsOf(b, cfg) - pointsOf(a, cfg))[0]),
                    bestFeedPts: Math.max(...bigFeed.map((cs) => pointsOf(cs, cfg))),
                    iAmDealer: g.iAmDealer
                  });
                }
              }

              // 10. 庄家已在压且我赢不了（或已输给庄家）却主动垫分（明明有 0 分合法垫牌）
              if (!mateWinning && !wonNow && pts > 0) {
                const zeroCand = cands.find((cs) => pointsOf(cs, cfg) === 0
                  && !(cs.every((c) => domainOf(c, ti) === 'TRUMP') && !lead.isTrump));
                if (zeroCand) {
                  stats.attVoluntaryPointDumpToDealer.push({
                    gid: g.gid, seed: g.seed, trick: tr.no, seat: SEAT_NAME[seat],
                    handLen: hand.length, leadType: lead.type, leadSuit: SYM[lead.suit],
                    dealerCards: fmtCards(curWin.cards), aiCards: fmtCards(cards),
                    alt0: fmtCards(zeroCand), ptsDumped: pts, dealerWon: tr.winnerIdx === dealerIdx,
                    iAmDealer: g.iAmDealer
                  });
                }
              }

              // 12. 庄家在压且桌面已有≥15分，闲家缺门有主/主对能将吃赢墩却放掉！
              if (!mateWinning && !wonNow && trickPtsNow >= 15 && !lead.isTrump) {
                const winRuff = cands.find((cs) => cs.every((c) => domainOf(c, ti) === 'TRUMP')
                  && wouldWin(st, t, seat, cs));
                if (winRuff) {
                  stats.attRefusedRuffHighPts.push({
                    gid: g.gid, seed: g.seed, trick: tr.no, seat: SEAT_NAME[seat],
                    trickPtsNow, aiCards: fmtCards(cards), altRuff: fmtCards(winRuff),
                    dealerWon: tr.winnerIdx === dealerIdx, trickPts: tr.points,
                    iAmDealer: g.iAmDealer
                  });
                }
              }

              // 9. 队友在压且庄已出，AI 却用大牌/大主超压队友（浪费控制牌）
              if (dealerPlayed && mateWinning && wonNow && cards.every((c) => domainOf(c, ti) === 'TRUMP')) {
                const maxS = Math.max(...cards.map((c) => strengthInDomain(c, ti)));
                const nonWin = cands.find((cs) => !wouldWin(st, t, seat, cs) && pointsOf(cs, cfg) >= pts);
                if (maxS >= 970 && nonWin && hand.length > cards.length) {
                  stats.attOvertookStrongMate.push({
                    gid: g.gid, seed: g.seed, trick: tr.no, seat: SEAT_NAME[seat],
                    mateCards: fmtCards(curWin.cards), aiCards: fmtCards(cards), alt: fmtCards(nonWin),
                    iAmDealer: g.iAmDealer
                  });
                }
              }

              // 13. 残局（手牌 3-5）在 0 分墩上浪费单大王（非被迫）
              if (hand.length >= 2 && hand.length <= 5 && cards.length === 1 && cards[0].rank === 'BJ'
                  && trickPtsNow === 0 && cands.length > 1) {
                stats.attWastedJokerBeforeLast.push({
                  gid: g.gid, seed: g.seed, trick: tr.no, seat: SEAT_NAME[seat],
                  handLen: hand.length, dealerWon: tr.winnerIdx === dealerIdx, iAmDealer: g.iAmDealer
                });
              }
            } else {
              // 庄家跟牌审计
              const attWinning = curWin.playerIdx !== dealerIdx;
              // 5A. 庄家放掉≥15分高分墩，明明有合法赢牌（含小主将吃）却不赢
              if (attWinning && !wonNow && trickPtsNow >= 15) {
                const winMove = cands.find((cs) => wouldWin(st, t, seat, cs));
                if (winMove) {
                  stats.dealerMissRuffHighPts.push({
                    gid: g.gid, seed: g.seed, trick: tr.no, handLen: hand.length,
                    trickPtsNow, aiCards: fmtCards(cards), altWin: fmtCards(winMove),
                    trickPts: tr.points, dealerWon: g.dealerWon
                  });
                }
              }
              // 5B. 庄家在 0 分白墩上用单大王/小王赢墩（非被迫且非末墩）
              if (wonNow && trickPtsNow === 0 && pts === 0 && cards.length === 1
                  && (cards[0].rank === 'BJ' || cards[0].rank === 'RJ') && hand.length > 2) {
                const cheaperWin = cands.find((cs) => wouldWin(st, t, seat, cs)
                  && Math.max(...cs.map((c) => strengthInDomain(c, ti))) < strengthInDomain(cards[0], ti));
                if (cheaperWin) {
                  stats.dealerWastedTopTrumpEarly.push({
                    gid: g.gid, seed: g.seed, trick: tr.no, handLen: hand.length,
                    aiCards: fmtCards(cards), alt: fmtCards(cheaperWin), dealerWon: g.dealerWon
                  });
                }
              }
            }
          }
        }

        // 更新精确公开缺门（跟牌阶段）
        if (!isLead && st.currentTrick.leadCombo.type !== 'eight') {
          const lead = st.currentTrick.leadCombo;
          const fol = cards.filter((c) => domainOf(c, ti) === lead.suit);
          if (fol.length < lead.n) realVoids[seat].add(lead.suit);
          if (cfg.mustFollowPairAsPair && lead.type === 'pair') {
            const c = parseCombo(cards, ti, cfg);
            if (fol.length < 2 || !c || c.type !== 'pair') realNoPairs[seat].add(lead.suit);
          }
        }
        st = transition(st, { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
      }
    }

    // 末墩丢底记录（AI 庄）
    if (!g.iAmDealer && !g.dealerWonBottom) {
      const last = g.tricks[g.tricks.length - 1];
      const prev = g.tricks[g.tricks.length - 2];
      stats.dealerLostBottomDetails.push({
        gid: g.gid, seed: g.seed, contract: g.contract, dealerPts: g.dealerPoints,
        bottomPts: g.bottomPoints, won: g.dealerWon,
        prevTrick: prev ? `#${prev.no}(lead=${SEAT_NAME[prev.leadIdx]},${prev.leadType},${SYM[prev.leadSuit]},win=${SEAT_NAME[prev.winnerIdx]})` : '',
        lastTrick: `#${last.no}(lead=${SEAT_NAME[last.leadIdx]},${last.leadType},${SYM[last.leadSuit]},win=${SEAT_NAME[last.winnerIdx]},pts=${last.points})`
      });
    }
  }

  // ==================== 输出审计报告 ====================
  console.log('==================== 100 局 AI 策略全维度审计报告 ====================');

  console.log(`\n【1. 竞价】全部 ${allAuctions.length} 副牌局中 AI 叫分次数=${stats.aiBidOpens}，其中叫到 ≥100 分仅 ${stats.aiBid100Plus} 次！`);
  const dEst = stats.aiDealerBidEsts;
  const meanEst = dEst.reduce((s, e) => s + (e.est || 0), 0) / dEst.length;
  const meanAct = dEst.reduce((s, e) => s + e.actual, 0) / dEst.length;
  const lowEst = dEst.filter((e) => e.est !== null && e.est < 85);
  const lowEstWins = lowEst.filter((e) => e.won).length;
  const hiEst = dEst.filter((e) => e.est !== null && e.est >= 95);
  const hiEstWins = hiEst.filter((e) => e.won).length;
  console.log(`  AI 庄 50 局：平均估价=${meanEst.toFixed(1)} vs 实际庄分=${meanAct.toFixed(1)}；合同分布=${JSON.stringify(dEst.reduce((m, e) => (m[e.contract] = (m[e.contract] || 0) + 1, m), {}))}`);
  console.log(`  估价<85 硬开叫90: ${lowEst.length} 局，胜率 ${(lowEstWins / Math.max(1, lowEst.length) * 100).toFixed(1)}% (均分 ${(lowEst.reduce((s, e) => s + e.actual, 0) / Math.max(1, lowEst.length)).toFixed(1)})`);
  console.log(`  估价≥95 坐庄: ${hiEst.length} 局，胜率 ${(hiEstWins / Math.max(1, hiEst.length) * 100).toFixed(1)}% (均分 ${(hiEst.reduce((s, e) => s + e.actual, 0) / Math.max(1, hiEst.length)).toFixed(1)})`);

  console.log(`\n【2. 选主 R7】50 局 AI 庄中 R7 推翻启发式选主 ${stats.r7Overrides.length} 次：`);
  stats.r7Overrides.forEach((x) => console.log(`  G${x.gid}(seed=${x.seed}): R7选${SYM[x.chosen]}(长${x.chosenLen}/对${x.chosenPairs}/启发${x.chosenScore}) 推翻启发最优${SYM[x.heurBest]}(长${x.heurLen}/对${x.heurPairs}/启发${x.heurScore}) → 庄${x.dealerPoints}分(${x.won ? '胜' : '负'})`));

  console.log(`\n【3. 埋底（50 局 AI 庄）】`);
  console.log(`  埋掉副牌 A（手留非分非 A 废牌）: ${stats.buryBuriedAces.length}/50 局 (${(stats.buryBuriedAces.length * 2).toFixed(0)}%)，其中埋掉副牌对 A: ${stats.buryBuriedAcePairs.length} 局`);
  stats.buryBuriedAces.slice(0, 6).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed}): 埋[${x.buried}] 埋A=${x.acesBuried} 留废牌=${x.keptTrashSample} → 庄${x.dealerPoints}(${x.won ? '胜' : '负'})`));
  console.log(`  手留副牌 10/K 却把 5 分或 0 分牌埋底: ${stats.buryLeftK10Buried5Or0.length}/50 局`);
  stats.buryLeftK10Buried5Or0.slice(0, 6).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed}): 手留10/K=[${x.keptOff10K}] 却埋了[${x.buriedLowPts}] 底分=${x.buriedPts} → 庄${x.dealerPoints}(${x.won ? '胜' : '负'})`));
  console.log(`  留 1 张非 A 废牌没造缺门却埋长门 0 分牌: ${stats.buryMissedVoid.length}/50 局`);
  stats.buryMissedVoid.slice(0, 5).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed}): 残留单废牌=${x.stub} 埋了长门=${x.buriedFromLong}`));

  console.log(`\n【4. 庄家领出 & 记牌盲区（50 局 AI 庄）】`);
  console.log('  AI 庄领出牌型统计:', JSON.stringify(stats.dealerLeadStatsByType));
  console.log(`  庄家领小副对(≥2更大对未见): ${stats.dealerWeakOffPairLeads.length} 次，庄仅赢 ${stats.dealerWeakOffPairLeads.filter((x) => x.won).length} 次，丢给闲家总分=${stats.dealerWeakOffPairLeads.filter((x) => !x.won).reduce((s, x) => s + x.trickPts, 0)}`);
  stats.dealerWeakOffPairLeads.filter((x) => !x.won && x.trickPts >= 10).slice(0, 6).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed}) #${x.trick}: 庄领${x.cards}(未见更大对=${x.hiPair},未见主=${x.unseenTr},自持主=${x.myTr}) 输给闲家 -${x.trickPts}分`));
  console.log(`  全桌未见主=0(三家全无主)时庄家握主却领易输副牌: ${stats.dealerOffLeadWhenAttTrumpZero.length} 次，输墩=${stats.dealerOffLeadWhenAttTrumpZero.filter((x) => !x.won).length} 次，丢分=${stats.dealerOffLeadWhenAttTrumpZero.filter((x) => !x.won).reduce((s, x) => s + x.trickPts, 0)}`);
  stats.dealerOffLeadWhenAttTrumpZero.slice(0, 6).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed}) #${x.trick}: 庄持主${x.myTr}张且闲全无主，却领${x.cards} → ${x.won ? '赢' : '输'}${x.trickPts}分`));
  console.log(`  前10墩领单王/单2: ${stats.dealerEarlyHighSingleTrump.length} 次，庄赢 ${stats.dealerEarlyHighSingleTrump.filter((x) => x.won).length} 次`);
  console.log(`  庄家 _r5SeatVoids 缺门盲区（漏掉公开缺主或半跟缺门）触发决策次数: ${stats.dealerVoidBlindnessCount} 次！`);
  stats.dealerVoidBlindExamples.slice(0, 5).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed}) #${x.trick}: 漏记[${x.missed}] 领出${x.played} → ${x.trickWinnerIsDealer ? '庄赢' : '闲赢'}${x.trickPts}分`));

  console.log(`\n【5. 庄家跟牌与丢底（50 局 AI 庄）】`);
  console.log(`  庄家放掉≥15分高分墩(有合法赢牌却不赢): ${stats.dealerMissRuffHighPts.length} 次`);
  stats.dealerMissRuffHighPts.slice(0, 5).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed}) #${x.trick}: 桌面${x.trickPtsNow}分，出${x.aiCards}放走${x.trickPts}分(可出${x.altWin})`));
  console.log(`  庄家 0 分白墩浪费王(有更小赢牌): ${stats.dealerWastedTopTrumpEarly.length} 次`);
  console.log(`  庄家丢底 ${stats.dealerLostBottomDetails.length}/50 局，其中因丢底导致输掉合同: ${stats.dealerLostBottomDetails.filter((x) => !x.won && x.dealerPts + x.bottomPts >= x.contract).length} 局`);
  stats.dealerLostBottomDetails.filter((x) => !x.won && x.dealerPts + x.bottomPts >= x.contract).slice(0, 6).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed}): 庄${x.dealerPts}/合同${x.contract} 丢底${x.bottomPts}分 | 倒数第二:${x.prevTrick} | 末墩:${x.lastTrick}`));

  console.log(`\n【6. 闲家庄前弱牌喂分（100 局中全部 AI 闲家）】`);
  const feedWeak = stats.attFeedBeforeDealerWeak;
  const feedWeakLost = feedWeak.filter((x) => x.dealerWon);
  console.log(`  队友牌弱(对子≥2更大对未见 / 单张≥4更大牌未见)且庄未出时 AI 主动喂分: ${feedWeak.length} 次（共喂 ${feedWeak.reduce((s, x) => s + x.ptsFed, 0)} 分）`);
  console.log(`    其中直接被庄家吃走: ${feedWeakLost.length}/${feedWeak.length} 次 (${(feedWeakLost.length / Math.max(1, feedWeak.length) * 100).toFixed(1)}%)，直接送庄 ${feedWeakLost.reduce((s, x) => s + x.ptsFed, 0)} 分（整墩庄拿 ${feedWeakLost.reduce((s, x) => s + x.trickPts, 0)} 分）！`);
  feedWeakLost.slice(0, 8).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed},${x.iAmDealer ? '我庄' : 'AI庄'}) #${x.trick} ${x.seat}: 队友出${x.mateCards}(未见更大=${x.hi}) 庄未出，AI喂${x.aiCards}(可出${x.alt0}) → 庄吃+${x.trickPts}分`));
  console.log(`  庄家已示缺门可将吃口仍庄前喂分: ${stats.attFeedBeforeDealerDealerVoid.length} 次，被庄吃 ${stats.attFeedBeforeDealerDealerVoid.filter((x) => x.dealerWon).length} 次`);
  stats.attFeedBeforeDealerDealerVoid.slice(0, 6).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed},${x.iAmDealer ? '我庄' : 'AI庄'}) #${x.trick} ${x.seat}: 队友${x.mateCards} 庄缺门未出，AI喂${x.aiCards} → ${x.dealerWon ? '庄吃+' + x.trickPts : '闲保'}`));

  console.log(`\n【7. 闲家领出 & 弱副对领出（100 局全部 AI 闲家）】`);
  console.log('  AI 闲领出牌型统计:', JSON.stringify(stats.attLeadStatsByType));
  const wPair = stats.attWeakOffPairLeads;
  console.log(`  AI 闲在庄未示缺时领≤88小副对(≥3更大对未见): ${wPair.length} 次，被庄家夺走 ${wPair.filter((x) => x.dealerWon).length} 次，庄吃 ${wPair.filter((x) => x.dealerWon).reduce((s, x) => s + x.trickPts, 0)} 分`);
  wPair.filter((x) => x.dealerWon && x.trickPts >= 10).slice(0, 6).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed}) #${x.trick} ${x.seat}: 领${x.cards}(未见更大对=${x.hiPair}) → 庄(${x.gameDealer})吃+${x.trickPts}分`));

  console.log(`\n【8. 闲家锁墩漏喂分（庄已出且队友在压，有≥10分副牌可喂却出 0 分）】: ${stats.attLockedMissedFeed.length} 次`);
  stats.attLockedMissedFeed.slice(0, 8).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed},${x.iAmDealer ? '我庄' : 'AI庄'}) #${x.trick} ${x.seat}(剩${x.handLen}): 出${x.aiCards} 漏喂${x.bestFeed}(${x.bestFeedPts}分)`));

  console.log(`\n【9. 闲家在庄家领先且赢不了时主动垫分给庄（有合法 0 分垫牌）】: ${stats.attVoluntaryPointDumpToDealer.length} 次，送庄 ${stats.attVoluntaryPointDumpToDealer.filter((x) => x.dealerWon).reduce((s, x) => s + x.ptsDumped, 0)} 分`);
  stats.attVoluntaryPointDumpToDealer.filter((x) => x.dealerWon).slice(0, 8).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed},${x.iAmDealer ? '我庄' : 'AI庄'}) #${x.trick} ${x.seat}(剩${x.handLen}): 庄压${x.dealerCards} AI垫${x.aiCards}(可出${x.alt0}) 送${x.ptsDumped}分`));

  console.log(`\n【10. 闲家放掉≥15分高分墩不将吃】: ${stats.attRefusedRuffHighPts.length} 次，被庄收 ${stats.attRefusedRuffHighPts.filter((x) => x.dealerWon).length} 次`);
  stats.attRefusedRuffHighPts.filter((x) => x.dealerWon).slice(0, 6).forEach((x) => console.log(`    G${x.gid}(seed=${x.seed},${x.iAmDealer ? '我庄' : 'AI庄'}) #${x.trick} ${x.seat}: 桌面${x.trickPtsNow}分 出${x.aiCards}(可${x.altRuff}将吃) → 庄收${x.trickPts}分`));

  console.log(`\n【11. 其他异常】锁墩高主超压队友=${stats.attOvertookStrongMate.length} | 无分门续送=${stats.attDryVoidRepeatLead.length} | 残局白墩烧大王=${stats.attWastedJokerBeforeLast.length}`);
  stats.attOvertookStrongMate.slice(0, 5).forEach((x) => console.log(`    超压 G${x.gid} #${x.trick} ${x.seat}: 队友${x.mateCards} AI出${x.aiCards}(可${x.alt})`));
  stats.attDryVoidRepeatLead.slice(0, 5).forEach((x) => console.log(`    无分续送 G${x.gid} #${x.trick} ${x.seat}: 出${x.cards} 门剩分=${x.domRemPts}`));
}

main();
