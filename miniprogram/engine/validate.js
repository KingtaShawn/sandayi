/**
 * engine/validate.js —— 出牌校验总入口 + 合法出牌集合枚举。
 *
 * validatePlay：AI 与真人共用的唯一合法性真值（AI 铁律二次校验点）。
 * legalMoves：当前玩家全部（代表性）合法出牌组合；每个候选均经 validatePlay
 *             过滤后返回，保证集合内 100% 合法（reject 模式下甩牌不合法组合不出现）。
 */

'use strict';

const { parseCombo, domainOf, decomposeDomain, isPair, pairAdjacent, pointsOf, findEightOfKind, strengthInDomain } = require('./combo');
const { cardKey, pointValue } = require('./card');
const { validateThrow } = require('./throw');
const { validateFollow, leadDomainCounts, countAllPairs: pairCount } = require('./follow');
const { result } = require('./errors');

/**
 * 牌是否全在手。
 */
function allInHand(hand, cards_) {
  const ids = new Set(hand.map((c) => c.id));
  return cards_.every((c) => ids.has(c.id));
}

/**
 * 领出校验（含甩牌成立性）。
 * @param {object} state
 * @param {number} playerIdx
 * @param {Array<object>} cards
 * @param {object} cfg
 */
function validateLead(state, playerIdx, cards_, cfg) {
  const combo = parseCombo(cards_, state.trumpInfo, cfg);
  if (!combo) {
    return result(false, '出牌必须同域（一门副牌或全主牌）', 'E112');
  }
  if (combo.type === 'throw') {
    const t = validateThrow(state, combo, playerIdx, cfg);
    if (!t.ok) return t;
  }
  return result(true, null, null, { combo });
}

/**
 * 出牌校验总入口。
 * @param {object} state GameState
 * @param {number} playerIdx
 * @param {Array<object>} cards
 * @returns {{ok: boolean, reason?: string, errorCode?: string, meta?: object}}
 */
function validatePlay(state, playerIdx, cards_) {
  const cfg = state.config;
  if (!cards_ || cards_.length === 0) {
    return result(false, '请选择要出的牌', 'E101');
  }
  const hand = state.players[playerIdx].hand;
  if (!allInHand(hand, cards_)) {
    return result(false, '所出牌不在手牌中', 'E105');
  }
  const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
  if (isLead) {
    return validateLead(state, playerIdx, cards_, cfg);
  }
  const lead = state.currentTrick.leadCombo;
  if (cards_.length !== lead.n) {
    return result(false, `本墩须出 ${lead.n} 张牌`, 'E106');
  }
  return validateFollow(state, playerIdx, cards_, cfg);
}

/**
 * 埋底校验。
 * @param {object} state
 * @param {number} playerIdx
 * @param {Array<object>} cards
 */
function validateBury(state, playerIdx, cards_) {
  const cfg = state.config;
  if (state.phase !== 'BURYING') {
    return result(false, '当前不在埋底阶段', 'E202');
  }
  if (playerIdx !== state.dealerIdx) {
    return result(false, '只有庄家可以埋底', 'E108');
  }
  if (!cards_ || cards_.length !== cfg.bottomCards) {
    return result(false, `埋底张数须为 ${cfg.bottomCards} 张`, 'E107');
  }
  if (!allInHand(state.players[playerIdx].hand, cards_)) {
    return result(false, '埋底牌不在手牌中', 'E105');
  }
  return result(true);
}

/* ===================== 合法集合枚举（AI / 提示 F-10 共用） ===================== */

/** 组合去重键：排序后的 cardKey 序列 */
function playKey(cards_) {
  return cards_.map((c) => cardKey(c)).sort().join('|');
}

/**
 * 手牌按域分组。
 */
function groupByDomain(hand, trumpInfo) {
  const groups = new Map();
  hand.forEach((c) => {
    const d = domainOf(c, trumpInfo);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(c);
  });
  return groups;
}

/**
 * 域内全部对（cardKey → 两张牌）。
 */
function pairsOf(domainCards_, trumpInfo) {
  const byKey = new Map();
  domainCards_.forEach((c) => {
    const k = cardKey(c);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(c);
  });
  const pairs = [];
  byKey.forEach((list) => {
    for (let i = 0; i + 1 < list.length; i += 2) pairs.push([list[i], list[i + 1]]);
  });
  return pairs;
}

/**
 * 域内全部相邻对链（窗口长度 ≥2 的所有连续拖拉机）。
 * @returns {Array<Array<object>>} 每项为 2k 张牌的拖拉机
 */
function tractorWindowsOf(domainCards_, trumpInfo, cfg) {
  const units = pairsOf(domainCards_, trumpInfo)
    .map((p) => ({ cards: p, head: p[0] }))
    .sort((a, b) => strengthSortKey(a.head, trumpInfo) - strengthSortKey(b.head, trumpInfo));
  const windows = [];
  let chain = [];
  const flush = () => {
    for (let len = 2; len <= chain.length; len++) {
      for (let s = 0; s + len <= chain.length; s++) {
        windows.push(chain.slice(s, s + len).reduce((acc, u) => acc.concat(u.cards), []));
      }
    }
    chain = [];
  };
  units.forEach((u, i) => {
    if (i === 0 || pairAdjacent({ cards: units[i - 1].cards }, { cards: u.cards }, trumpInfo, cfg)) {
      chain.push(u);
    } else {
      flush();
      chain = [u];
    }
  });
  flush();
  return windows;
}

/** 域内强度（复用 combo.strengthInDomain 语义）：升序排序 → 小牌在前 */
function strengthSortKey(card, trumpInfo) {
  return strengthInDomain(card, trumpInfo);
}

/**
 * 领出候选枚举。
 */
function leadCandidates(state, playerIdx) {
  const cfg = state.config;
  const hand = state.players[playerIdx].hand;
  const ti = state.trumpInfo;
  const groups = groupByDomain(hand, ti);
  const out = [];
  const push = (cards_) => out.push(cards_);

  groups.forEach((domainCards_, domain) => {
    // 单张（同名去重，取一张代表）
    const seenKey = new Set();
    domainCards_.forEach((c) => {
      const k = cardKey(c);
      if (!seenKey.has(k)) {
        seenKey.add(k);
        push([c]);
      }
    });
    // 对子
    pairsOf(domainCards_, ti).forEach((p) => push(p));
    // 拖拉机（全部连续窗口）
    tractorWindowsOf(domainCards_, ti, cfg).forEach((t) => push(t));
    // 甩牌候选（有分/有结构的常见组合）：整域最大单元组合、对+单、最大两单
    const units = decomposeDomain(domainCards_, ti, cfg);
    if (units.length >= 2) {
      push(units.reduce((acc, u) => acc.concat(u.cards), [])); // 全单元甩
      const pairU = units.find((u) => u.type === 'pair');
      const singleU = units.filter((u) => u.type === 'single');
      if (pairU && singleU.length) push(pairU.cards.concat(singleU[0].cards)); // 对+最大单
      if (singleU.length >= 2) push(singleU[0].cards.concat(singleU[1].cards)); // 双单甩
    }
  });
  // 八张同点甩（跨门，域循环覆盖不到）：握有同一点数全部 8 张即可整甩
  const eight = findEightOfKind(hand, ti, cfg);
  if (eight) push(eight);
  return out;
}

/**
 * 跟牌候选枚举。
 */
function followCandidates(state, playerIdx) {
  const cfg = state.config;
  const hand = state.players[playerIdx].hand;
  const ti = state.trumpInfo;
  const lead = state.currentTrick.leadCombo;
  const n = lead.n;
  const domain = lead.suit;
  const avail = hand.filter((c) => domainOf(c, ti) === domain);
  const out = [];
  const push = (cards_) => {
    if (cards_.length === n) out.push(cards_);
  };

  // 缺门/半跟时既保留少送分的组合，也保留省主的组合，交给AI按局面取舍。
  // 单按域内强度排序会把所有主牌排在10/K之后；保对候选也不能替代保分候选。
  const pushPointSaving = (required, pool) => {
    const k = n - required.length;
    push(required.concat(pool.slice().sort((a, b) => pointValue(a, cfg) - pointValue(b, cfg)
      || strengthSortKey(a, ti) - strengthSortKey(b, ti)).slice(0, k)));
  };

  // 垫散牌保留完整对子；补一个代表候选，避免低牌截断/半跟补牌只给出拆对选项。
  // 这是候选覆盖，不改变跟牌规则；最终仍统一经过 validatePlay 过滤。
  const pushKeepingPairs = (required, pool) => {
    const byKey = new Map();
    pool.forEach((c) => {
      const key = cardKey(c);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(c);
    });
    const units = [];
    byKey.forEach((list) => {
      if (list.length % 2) units.push([list.pop()]);
      while (list.length) units.push(list.splice(0, 2));
    });
    units.sort((a, b) => a.length - b.length
      || pointsOf(a, cfg) - pointsOf(b, cfg) || strengthSortKey(a[0], ti) - strengthSortKey(b[0], ti));
    const chosen = required.slice(), rest = [];
    for (const unit of units) {
      if (chosen.length + unit.length <= n) chosen.push(...unit);
      else rest.push(...unit);
    }
    if (chosen.length < n) chosen.push(...rest.slice(0, n - chosen.length));
    push(chosen);
  };

  // 八张同点甩牌领出：无门可跟，任意 8 张合法，跟法看 sanDaYiEightThrowFollow——
  //   by_suit：每个门有对出对、没对出该门单张，缺的门、少的张数随便补（buildBySuit）
  //   total（旧录像没存这一项）：全手对子合计跟 min(4, 对数) 对（build）
  // 候选：自家更大的八甩（若握有）/ 最小垫 / 喂分（领出者是队友时由 scorer 选用）
  if (lead.type === 'eight') {
    if (hand.length <= n) {
      push(hand.slice());
      return out;
    }
    const mine = findEightOfKind(hand, ti, cfg);
    if (mine) push(mine); // 更大的八张同点 → 反压夺墩
    // 按门对应：每个门先出必跟的（最小的一对，或最小的几张单张），缺的门、少的张数用剩下的最小散牌补，不拆对
    const buildBySuit = (feed) => {
      const order = (a, b) => (feed ? pointsOf([b], cfg) - pointsOf([a], cfg) : pointsOf([a], cfg) - pointsOf([b], cfg))
        || strengthSortKey(a, ti) - strengthSortKey(b, ti);
      const chosen = [];
      const usedIds = new Set();
      const take = (cards_) => cards_.forEach((c) => { chosen.push(c); usedIds.add(c.id); });
      leadDomainCounts(lead, ti).forEach((need, domain) => {
        const mine = hand.filter((c) => domainOf(c, ti) === domain);
        if (!mine.length) return;
        const units = decomposeDomain(mine, ti, cfg);
        const pairs = units.filter((u) => u.type !== 'single');
        const singles = units.filter((u) => u.type === 'single').map((u) => u.cards[0]);
        const required = cfg.mustFollowPairAsPair && mine.length > need
          ? Math.min(pairCount(lead.cards.filter((c) => domainOf(c, ti) === domain), ti, cfg), pairs.length) : 0;
        pairs.slice().sort((a, b) => order(a.head, b.head)).slice(0, required).forEach((u) => take(u.cards));
        singles.slice().sort(order).slice(0, Math.min(need, mine.length) - required * 2).forEach((c) => take([c]));
      });
      const rest = hand.filter((c) => !usedIds.has(c.id));
      const byKey = new Map();
      rest.forEach((c) => {
        const k = cardKey(c);
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(c);
      });
      const loose = [], tied = [];
      byKey.forEach((list) => (list.length >= 2 ? tied : loose).push(list.length >= 2 ? list : list[0]));
      loose.sort(order).forEach((c) => { if (chosen.length < n) take([c]); });
      tied.sort((a, b) => order(a[0], b[0])).forEach((list) => {
        if (chosen.length + 2 <= n) take(list);
        else if (chosen.length < n) take([list[0]]);
      });
      if (chosen.length === n) push(chosen);
    };
    if (cfg.sanDaYiEightThrowFollow === 'by_suit') {
      buildBySuit(false); // 最小垫：每门最小的一对/两张单，尽量不带分
      buildBySuit(true);  // 喂分：分对分单优先
      return out;
    }
    const pairs = [];
    const byKey = new Map();
    hand.forEach((c) => {
      const k = cardKey(c);
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(c);
    });
    byKey.forEach((list) => {
      for (let i = 0; i + 1 < list.length; i += 2) pairs.push([list[i], list[i + 1]]);
    });
    const build = (pairPtsFirst) => {
      const chosen = [];
      const usedIds = new Set();
      const ps = pairs.slice().sort((a, b) => {
        const d = pairPtsFirst
          ? pointsOf(b, cfg) - pointsOf(a, cfg) || strengthSortKey(a[0], ti) - strengthSortKey(b[0], ti)
          : pointsOf(a, cfg) - pointsOf(b, cfg) || strengthSortKey(a[0], ti) - strengthSortKey(b[0], ti);
        return d;
      });
      for (const pr of ps) {
        if (chosen.length >= n) break;
        chosen.push(...pr);
        pr.forEach((c) => usedIds.add(c.id));
      }
      const pool = hand.slice().sort((a, b) => (pairPtsFirst
        ? pointsOf([b], cfg) - pointsOf([a], cfg) || strengthSortKey(b, ti) - strengthSortKey(a, ti)
        : pointsOf([a], cfg) - pointsOf([b], cfg) || strengthSortKey(a, ti) - strengthSortKey(b, ti)));
      for (const c of pool) {
        if (chosen.length >= n) break;
        if (!usedIds.has(c.id)) { chosen.push(c); usedIds.add(c.id); }
      }
      if (chosen.length === n) push(chosen);
    };
    build(false); // 最小垫：小对小单、尽量不带分
    build(true);  // 喂分：分对分单优先（领出者是队友时由 scorer 选用）
    return out;
  }

  if (avail.length > 0) {
    // 该门不足 n 张：全部给出 + 最小垫牌补齐（防御条款）
    if (avail.length < n) {
      const rest = hand.filter((c) => domainOf(c, ti) !== domain)
        .sort((a, b) => strengthSortKey(a, ti) - strengthSortKey(b, ti));
      const k = n - avail.length;
      push(avail.concat(rest.slice(0, k))); // 最小垫牌
      // 分牌垫：队友稳赢时喂分（是否值得由 scorer 权衡）
      push(avail.concat(rest.slice().sort(
        (a, b) => pointsOf([b], cfg) - pointsOf([a], cfg) || strengthSortKey(a, ti) - strengthSortKey(b, ti)
      ).slice(0, k)));
      pushKeepingPairs(avail, rest);
      pushPointSaving(avail, rest);
      return out;
    }
    if (n === 1) {
      const seen = new Set();
      avail.forEach((c) => {
        const k = cardKey(c);
        if (!seen.has(k)) { seen.add(k); push([c]); }
      });
      return out;
    }
    if (lead.type === 'pair') {
      const pairs = pairsOf(avail, ti);
      pairs.forEach((p) => push(p));
      // 无对（或 R11 关）时的单+单组合（限量：最小单与其他单组合）
      const singles = avail.slice().sort((a, b) => strengthSortKey(a, ti) - strengthSortKey(b, ti));
      if (pairs.length === 0 || !cfg.mustFollowPairAsPair) {
        for (let i = 0; i < singles.length && i < 6; i++) {
          for (let j = i + 1; j < singles.length && j < 8; j++) {
            push([singles[i], singles[j]]);
          }
        }
      }
      return out;
    }
    if (lead.type === 'tractor') {
      const k = lead.units[0].cards.length / 2;
      // 全部 k 对连续窗口拖拉机
      tractorWindowsOf(avail, ti, cfg).forEach((t) => push(t));
      // 对子 + 最小单补齐（j 对 + 2(k-j) 单）
      const pairs = pairsOf(avail, ti)
        .sort((a, b) => strengthSortKey(a[0], ti) - strengthSortKey(b[0], ti));
      const singles = avail.slice().sort((a, b) => strengthSortKey(a, ti) - strengthSortKey(b, ti));
      const usedKeys = new Set();
      for (let j = k; j >= 0; j--) {
        const chosen = [];
        usedKeys.clear();
        for (let x = 0; x < j && x < pairs.length; x++) {
          chosen.push(...pairs[x]);
          pairs[x].forEach((c) => usedKeys.add(cardKey(c)));
        }
        const fill = [];
        for (const s of singles) {
          if (fill.length >= (n - chosen.length)) break;
          const cnt = chosen.filter((c) => c.id === s.id).length;
          const sameKeyUsed = chosen.filter((c) => cardKey(c) === cardKey(s)).length;
          const availCnt = avail.filter((c) => cardKey(c) === cardKey(s)).length;
          if (sameKeyUsed < availCnt && cnt === 0) fill.push(s);
        }
        if (chosen.length + fill.length === n) push(chosen.concat(fill));
      }
      return out;
    }
    // 甩牌领出：最小垫牌也须满足有对逐对跟，不能让小散牌挤掉必跟对子。
    const sorted = avail.slice().sort((a, b) => strengthSortKey(a, ti) - strengthSortKey(b, ti));
    push(sorted.slice(0, n)); // 最小垫
    const pairs = pairsOf(avail, ti)
      .sort((a, b) => strengthSortKey(a[0], ti) - strengthSortKey(b[0], ti));
    const leadPairs = lead.units.reduce(
      (count, u) => count + (u.type === 'single' ? 0 : u.cards.length / 2), 0
    );
    const requiredPairs = cfg.mustFollowPairAsPair ? Math.min(leadPairs, pairs.length) : 0;
    const smallest = pairs.slice(0, requiredPairs).reduce((all, pair) => all.concat(pair), []);
    const usedIds = new Set(smallest.map((c) => c.id));
    push(smallest.concat(sorted.filter((c) => !usedIds.has(c.id)).slice(0, n - smallest.length)));
    // 小牌候选先入列：必跟的大对子相同时，评分相同也优先用小散牌补齐。
    push(sorted.slice(-n).reverse()); // 最大
    const units = decomposeDomain(avail, ti, cfg);
    const keep = [];
    const singlesLeft = [];
    units.forEach((u) => {
      if (u.type === 'single') singlesLeft.push(...u.cards);
    });
    let take = 0;
    for (const u of units) {
      if (u.type === 'single') continue;
      if (take + u.size > n) continue;
      take += u.size;
      keep.push(...u.cards);
    }
    for (const s of singlesLeft) {
      if (take >= n) break;
      take++;
      keep.push(s);
    }
    if (keep.length === n) push(keep);
    pushKeepingPairs([], avail);
    // 同门甩牌也可能已经被毙：有对必跟对，剩余散牌优先少带分。
    const pointPairs = pairs.slice().sort((a, b) => pointsOf(a, cfg) - pointsOf(b, cfg)
      || strengthSortKey(a[0], ti) - strengthSortKey(b[0], ti)).slice(0, requiredPairs)
      .reduce((all, pair) => all.concat(pair), []);
    const pointIds = new Set(pointPairs.map((c) => c.id));
    pushPointSaving(pointPairs, avail.filter((c) => !pointIds.has(c.id)));
    return out;
  }

  // 缺门：任意 n 张合法。代表集：主牌结构对应（将吃）、最小垫、分牌垫
  // 三家已公开无主、庄家仍清多张主时，各副牌门各保留一个长度候选。
  // 普通跟牌不扩展，避免改变与这一防守场景无关的候选分布。
  const dealer = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  const noTrumpRound = domain === 'TRUMP' && n > 1 && cfg.gameMode === 'san_da_yi'
    && state.currentTrick.leadPlayerIdx === dealer && (state.completedTricks || []).some((t) =>
      t.leadCombo && t.leadCombo.isTrump && t.leadCombo.type !== 'eight' && t.plays.length === 4
      && t.plays.filter((p) => p.playerIdx !== dealer).every((p) =>
        p.cards.filter((c) => domainOf(c, ti) === 'TRUMP').length < t.leadCombo.n));
  if (noTrumpRound) {
    for (const suit of new Set(hand.map((c) => domainOf(c, ti)))) {
      push(hand.slice().sort((a, b) => Number(domainOf(a, ti) === suit) - Number(domainOf(b, ti) === suit)
        || pointValue(a, cfg) - pointValue(b, cfg) || strengthSortKey(a, ti) - strengthSortKey(b, ti)).slice(0, n));
    }
  }
  const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
  if (n === 1) {
    const seen = new Set();
    hand.forEach((c) => {
      const k = cardKey(c);
      if (!seen.has(k)) { seen.add(k); push([c]); }
    });
    return out;
  }
  if (lead.type === 'pair') {
    pairsOf(trumps, ti).forEach((p) => push(p)); // 主对将吃
    pairsOf(hand, ti).forEach((p) => push(p)); // 副对垫
    const singles = hand.slice().sort((a, b) => strengthSortKey(a, ti) - strengthSortKey(b, ti));
    for (let i = 0; i < singles.length && i < 6; i++) {
      for (let j = i + 1; j < singles.length && j < 8; j++) push([singles[i], singles[j]]);
    }
    // 分牌垫：队友稳赢时喂分（是否值得由 scorer 权衡）
    push(hand.slice().sort(
      (a, b) => pointsOf([b], cfg) - pointsOf([a], cfg) || strengthSortKey(a, ti) - strengthSortKey(b, ti)
    ).slice(0, n));
    pushKeepingPairs([], hand);
    return out;
  }
  if (lead.type === 'tractor') {
    tractorWindowsOf(trumps, ti, cfg).forEach((t) => push(t)); // 主拖将吃
    tractorWindowsOf(hand, ti, cfg).forEach((t) => push(t));
    const k = lead.units[0].cards.length / 2;
    const pairs = pairsOf(hand, ti)
      .sort((a, b) => strengthSortKey(a[0], ti) - strengthSortKey(b[0], ti));
    const singles = hand.slice().sort((a, b) => strengthSortKey(a, ti) - strengthSortKey(b, ti));
    const chosen = [];
    for (let x = 0; x < k && x < pairs.length; x++) chosen.push(...pairs[x]);
    const usedIds = new Set(chosen.map((c) => c.id));
    for (const s of singles) {
      if (chosen.length >= n) break;
      if (!usedIds.has(s.id)) { chosen.push(s); usedIds.add(s.id); }
    }
    if (chosen.length === n) push(chosen);
    push(singles.slice(0, n));
    // 分牌垫：队友稳赢时喂分（是否值得由 scorer 权衡）
    push(hand.slice().sort(
      (a, b) => pointsOf([b], cfg) - pointsOf([a], cfg) || strengthSortKey(a, ti) - strengthSortKey(b, ti)
    ).slice(0, n));
    pushKeepingPairs([], hand);
    return out;
  }
  // 甩牌缺门：主牌全压组合 / 最小垫
  const tSorted = trumps.slice().sort((a, b) => strengthSortKey(a, ti) - strengthSortKey(b, ti));
  const tUnits = decomposeDomain(trumps, ti, cfg);
  const trumpKeep = [];
  let tk = 0;
  for (const u of tUnits) {
    if (u.type === 'single') continue;
    if (tk + u.size > n) continue;
    tk += u.size;
    trumpKeep.push(...u.cards);
  }
  for (const s of tSorted) {
    if (tk >= n) break;
    if (!trumpKeep.find((c) => c.id === s.id)) { tk++; trumpKeep.push(s); }
  }
  if (trumpKeep.length === n) push(trumpKeep);
  // 保留各档将吃结构。只枚举最小主牌会漏掉本可超毙庄家的大主组合。
  const leadPairs = lead.units.reduce((count, u) => count + (u.type === 'single' ? 0 : u.cards.length / 2), 0);
  const trumpPairs = pairsOf(trumps, ti).sort((a, b) => strengthSortKey(a[0], ti) - strengthSortKey(b[0], ti));
  const addRuff = (pairs, singles) => {
    const chosen = pairs.slice(0, leadPairs).reduce((all, pair) => all.concat(pair), []);
    const ids = new Set(chosen.map((c) => c.id));
    push(chosen.concat(singles.filter((c) => !ids.has(c.id)).slice(0, n - chosen.length)));
  };
  if (trumpPairs.length >= leadPairs) {
    addRuff(trumpPairs, tSorted);
    addRuff(trumpPairs.slice().reverse(), tSorted.slice().reverse());
    if (leadPairs === 0) {
      for (let i = 0; i + n <= tSorted.length; i++) push(tSorted.slice(i, i + n));
    } else {
      // 对子槽优先比较；够大的主对仍可搭最小散主，不必一起烧最大主单。
      for (let i = 0; i + leadPairs <= trumpPairs.length; i++) addRuff(trumpPairs.slice(i), tSorted);
    }
  }
  const all = hand.slice().sort((a, b) => strengthSortKey(a, ti) - strengthSortKey(b, ti));
  push(all.slice(0, n));
  const pointFirst = hand.slice().sort((a, b) => pointsOf([b], cfg) - pointsOf([a], cfg));
  const pf = [];
  const pfIds = new Set();
  for (const c of pointFirst) {
    if (pf.length >= n) break;
    if (pointsOf([c], cfg) > 0 && !pfIds.has(c.id)) { pf.push(c); pfIds.add(c.id); }
  }
  for (const c of all) {
    if (pf.length >= n) break;
    if (!pfIds.has(c.id)) { pf.push(c); pfIds.add(c.id); }
  }
  if (pf.length === n) push(pf);
  pushKeepingPairs([], hand);
  pushPointSaving([], hand);
  return out;
}

/**
 * 枚举当前玩家全部合法出牌（去重后逐个经 validatePlay 过滤）。
 * @param {object} state
 * @param {number} playerIdx
 * @returns {Array<Array<object>>} 合法 Card[][]
 */
function legalMoves(state, playerIdx) {
  const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
  const raw = isLead ? leadCandidates(state, playerIdx) : followCandidates(state, playerIdx);
  const seen = new Set();
  const out = [];
  raw.forEach((cards_) => {
    const key = playKey(cards_);
    if (seen.has(key)) return;
    seen.add(key);
    const v = validatePlay(state, playerIdx, cards_);
    if (v.ok) out.push(cards_);
  });
  return out;
}

module.exports = {
  validatePlay,
  validateLead,
  validateBury,
  legalMoves,
  _internals: { leadCandidates, followCandidates, pairsOf, tractorWindowsOf, groupByDomain, playKey }
};
