/* 自动生成：node tools/build-bundle.js —— 请勿手改；引擎更新后重跑 */
(function () {
'use strict';
var __defs = {};
var __cache = {};
function __req(from, id) {
  var key = id.charAt(0) === "." ? __resolve(from, id) : id;
  if (__cache[key]) return __cache[key].exports;
  var def = __defs[key];
  if (!def) throw new Error('module not found: ' + key + ' (from ' + from + ')');
  var mod = { exports: {} };
  __cache[key] = mod;
  def(mod.exports, function (i) { return __req(key, i); }, mod);
  return mod.exports;
}
function __resolve(from, id) {
  var base = id.charAt(0) === "." ? id : "./" + id;
  return base.replace(/^\.\//, "").replace(/^\.\//, "");
}
function __def(id, factory) { __defs[id] = factory; }
__def("engine/bid", function (exports, __require, module) {
/**
 * engine/bid.js —— 亮主 / 反主规则（R8/R13/R17/R20/R21）。
 *
 * 优先级（高 → 低）：
 *   joker_pair 对王反主（无主局，需 R8）  priority 3
 *   pair_rank  两张同花色级牌反主          priority 2
 *   single_rank 一张级牌亮主               priority 1
 *   single_joker 单王反主（需 R21，默认关） priority 1（同 single_rank，不可反已亮同级）
 *
 * 约束：
 *   - 后亮优先级必须 > 当前最高；同级只允许出现一次；
 *   - 反主后原亮主者不可再反回（由优先级单调性自然保证）；
 *   - 单张级牌亮主只能在没有更高级亮主时进行；
 *   - 同优先级 pair_rank 可反 pair_rank？——否：同一优先级只能出现一次。
 */

'use strict';

const { cardKey } = __require('engine/card');
const { result } = __require('engine/errors');

/** 亮/反主类型优先级 */
const BID_PRIORITY = {
  single_rank: 1,
  single_joker: 1,
  pair_rank: 2,
  joker_pair: 3
};

/**
 * 亮主类型优先级数值。
 * @param {string} bidType
 * @returns {number}
 */
function bidPriority(bidType) {
  return BID_PRIORITY[bidType] || 0;
}

/**
 * 当前最高亮主优先级。
 * @param {Array<object>} bids BidRecord[]
 * @returns {number} 无亮主返回 0
 */
function currentPriority(bids) {
  return bids.reduce((m, b) => Math.max(m, bidPriority(b.type)), 0);
}

/**
 * 识别一组牌的亮主类型。
 * @param {Array<object>} cards
 * @param {string} levelRank
 * @param {object} cfg
 * @returns {{type: string, trumpSuit: string|null, isNoTrump: boolean}|null}
 */
function classifyBidCards(cards_, levelRank, cfg) {
  if (!cards_ || cards_.length === 0 || cards_.length > 2) return null;
  if (cards_.length === 1) {
    const c = cards_[0];
    if (c.isJoker) {
      if (!cfg.allowSingleJokerOverride) return null; // R21 默认关
      return { type: 'single_joker', trumpSuit: null, isNoTrump: true };
    }
    if (c.rank === levelRank) {
      return { type: 'single_rank', trumpSuit: c.suit, isNoTrump: false };
    }
    return null;
  }
  // 两张
  const [a, b] = cards_;
  if (a.isJoker && b.isJoker && a.rank === b.rank) {
    if (!cfg.allowNoTrump) return null; // R8 关 → 王不可反主
    return { type: 'joker_pair', trumpSuit: null, isNoTrump: true };
  }
  if (!a.isJoker && !b.isJoker && a.rank === levelRank && b.rank === levelRank
      && a.suit === b.suit) {
    return { type: 'pair_rank', trumpSuit: a.suit, isNoTrump: false };
  }
  return null;
}

/**
 * 亮主/反主总校验。
 * @param {object} state GameState（phase=BIDDING、bids、players）
 * @param {number} playerIdx
 * @param {Array<object>} cards 亮出的牌（1~2 张）
 * @param {object} cfg
 * @returns {{ok: boolean, reason?: string, errorCode?: string, meta?: object}}
 */
function canBid(state, playerIdx, cards_, cfg) {
  if (state.phase !== 'BIDDING') {
    return result(false, '亮主窗口已关闭（已进入下一阶段）', 'E111');
  }
  const hand = state.players[playerIdx].hand;
  // 牌必须在手
  const handIds = new Set(hand.map((c) => c.id));
  for (const c of cards_) {
    if (!handIds.has(c.id)) return result(false, '亮主牌不在手牌中', 'E105');
  }
  const level = state.levels[`team${state.players[playerIdx].team}`];
  const cls = classifyBidCards(cards_, level, cfg);
  if (!cls) {
    return result(false, '亮主牌型不合法（需一张级牌 / 对级牌 / 对王）', 'E109');
  }
  const cur = currentPriority(state.bids);
  const pri = bidPriority(cls.type);
  if (pri <= cur) {
    return result(false, '反主优先级不足（已被更高级亮/反主占据）', 'E110');
  }
  return result(true, null, null, cls);
}

/**
 * 亮主截止判定（R17：before_bottom_flip / after_deal）。
 * @param {object} state
 * @param {object} cfg
 * @returns {boolean} 是否仍可亮主
 */
function bidWindowOpen(state, cfg) {
  if (state.phase !== 'BIDDING') return false;
  if (cfg.bidDeadLine === 'before_bottom_flip') {
    return !state.bottomRevealed;
  }
  // after_deal：发完牌即止（由状态机在发完时立即关闭，这里兜底）
  return state.deck.length === 0 && !state.bottomRevealed;
}

module.exports = {
  BID_PRIORITY,
  bidPriority,
  currentPriority,
  classifyBidCards,
  canBid,
  bidWindowOpen,
  // —— 三打一（san_da_yi）——
  canScoreBid,
  scoreBidOptions
};

/* ==================== 三打一：叫分竞价（R26） ==================== */

/**
 * 叫分可选项（用户规则：90 起，步长 10，到 200 封顶）。
 * 放弃者出局；未放弃者可循环加价（已被超过者轮回来仍可再加）。
 * 加价必须高于当前最高，步长为最小单位（可跳档，如 90→130）。
 * @param {object} state GameState（bids 中 score_bid 记录）
 * @param {number} playerIdx
 * @param {object} cfg
 * @returns {Array<number>} 可叫的分值（升序）；无可叫（已封顶）返回 []
 */
function scoreBidOptions(state, playerIdx, cfg) {
  const start = cfg.sanDaYiBidStart;
  const step = cfg.sanDaYiBidStep;
  const cap = cfg.sanDaYiBidCap;
  let cur = 0;
  (state.bids || []).forEach((b) => {
    if (b.type === 'score_bid' && b.score > cur) cur = b.score;
  });
  const opts = [];
  const from = cur === 0 ? start : cur + step;
  // 无人叫分：全部档位可选；有人叫过：全部更高档位可选（可跳档）
  for (let v = from; v <= cap; v += step) opts.push(v);
  return opts;
}

/**
 * 报分校验（未放弃者可循环加价）。
 * @param {object} state
 * @param {number} playerIdx
 * @param {number} score 报的分值
 * @param {object} cfg
 * @returns {{ok: boolean, reason?: string, errorCode?: string, meta?: {type: 'score_bid', score: number}}}
 */
function canScoreBid(state, playerIdx, score, cfg) {
  if (state.phase !== 'BIDDING') {
    return result(false, '报分窗口已关闭', 'E111');
  }
  // 已 pass 者失去本局叫分资格（放弃后不可再叫）
  if ((state.passedBidders || []).includes(playerIdx)) {
    return result(false, '已放弃叫分，本局不可再报', 'E114');
  }
  const opts = scoreBidOptions(state, playerIdx, cfg);
  if (!opts.includes(score)) {
    return result(false, `叫分不合法（当前可选：${opts.length ? opts.join('/') : '无（已封顶）'}）`, 'E113');
  }
  return result(true, null, null, { type: 'score_bid', score });
}

});
__def("engine/card", function (exports, __require, module) {
/**
 * engine/card.js —— 牌的表示与基础运算。
 *
 * Card: { id, suit, rank, isJoker }
 *   id  全局唯一：`${deckIndex}${suit}${rank}`，如 '0H10'、'1BJ'
 *   suit 'S'|'H'|'C'|'D'|'JOKER'（王为 JOKER）
 *   rank '2'..'10','J','Q','K','A'，王专用 'BJ'(大王)/'RJ'(小王)
 *
 * 排序键设计（架构 §8.4）：
 *   主牌域  999 大王 / 998 小王 / 997 主花色级牌 / 996 副级牌（先出为大由比较器处理）
 *          / 900+牌面值 主花色其余牌
 *   副牌域  100×花色序 + 牌面值（S=1,H=2,C=3,D=4；级牌不在副牌域）
 */

'use strict';

/** 花色编码（§8.1） */
const SUITS = ['S', 'H', 'C', 'D'];
/** 花色展示符号 */
const SUIT_SYMBOLS = { S: '♠', H: '♥', C: '♣', D: '♦', JOKER: '🃏' };
/** 花色排序序（副牌分组展示用） */
const SUIT_ORDER = { S: 1, H: 2, C: 3, D: 4 };

/** 牌面大小值：2..10 数字面，J=11 Q=12 K=13 A=14，小王 15 大王 16 */
const RANK_VALUES = {
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10,
  J: 11, Q: 12, K: 13, A: 14, RJ: 15, BJ: 16
};

/**
 * 创建一张牌。
 * @param {number} deckIndex 副序（0 起）
 * @param {string} suit
 * @param {string} rank
 * @returns {{id: string, suit: string, rank: string, isJoker: boolean}}
 */
function createCard(deckIndex, suit, rank) {
  return {
    id: `${deckIndex}${suit}${rank}`,
    suit,
    rank,
    isJoker: suit === 'JOKER'
  };
}

/**
 * 牌的领域键（同名同花色视为相同牌，对子判定依据）。
 * @param {{suit: string, rank: string}} card
 * @returns {string} 如 'H-10'、'JOKER-BJ'
 */
function cardKey(card) {
  return `${card.suit}-${card.rank}`;
}

/**
 * 牌面大小值。
 * @param {string} rank
 * @returns {number}
 */
function rankValue(rank) {
  return RANK_VALUES[rank] || 0;
}

/**
 * 分牌分值（5/10/K，数值来自 RuleConfig.pointValues）。
 * @param {{rank: string}} card
 * @param {object} cfg
 * @returns {number}
 */
function pointValue(card, cfg) {
  const map = (cfg && cfg.pointValues) || {};
  return map[card.rank] || 0;
}

/**
 * 是否王。
 * @param {{isJoker: boolean}} card
 * @returns {boolean}
 */
function isJokerCard(card) {
  return !!card.isJoker;
}

/**
 * 是否主牌（需已定主）。trumpInfo.trumpIds 存的是 cardKey 集合（架构字段名沿用）。
 * @param {{suit: string, rank: string}} card
 * @param {{trumpIds: Set<string>}} trumpInfo
 * @returns {boolean}
 */
function isTrump(card, trumpInfo) {
  if (!trumpInfo) return false;
  if (card.isJoker) return true;
  return trumpInfo.trumpIds.has(cardKey(card));
}

/**
 * 全局排序键（升序排列时主牌自然靠右：副牌 < 900 ≤ 主牌）。
 * @param {{suit: string, rank: string, isJoker: boolean}} card
 * @param {object|null} trumpInfo 未定主时按自然序（花色+牌面）
 * @returns {number}
 */
function sortKey(card, trumpInfo) {
  if (card.isJoker) {
    return card.rank === 'BJ' ? 999 : 998;
  }
  if (trumpInfo) {
    const key = cardKey(card);
    if (trumpInfo.trumpIds.has(key)) {
      if (trumpInfo.isNoTrump) return 996; // 无主局：所有级牌同级（先出为大）
      if (card.suit === trumpInfo.trumpSuit && card.rank === trumpInfo.levelRank) return 997; // 主花色级牌
      if (card.rank === trumpInfo.levelRank) return 996; // 副级牌
      return 900 + rankValue(card.rank); // 主花色其余 A~3（级牌已排除）
    }
    return SUIT_ORDER[card.suit] * 100 + rankValue(card.rank);
  }
  return SUIT_ORDER[card.suit] * 100 + rankValue(card.rank);
}

/**
 * 手牌排序（升序：副牌按花色分组在左，主牌域在右）。
 * @param {Array} hand
 * @param {object|null} trumpInfo
 * @returns {Array} 新数组（不改原数组）
 */
function sortHand(hand, trumpInfo) {
  return hand.slice().sort((a, b) => {
    const ka = sortKey(a, trumpInfo);
    const kb = sortKey(b, trumpInfo);
    if (ka !== kb) return ka - kb;
    return a.id < b.id ? -1 : 1;
  });
}

/**
 * 两张牌是否同名同花色（等价牌）。
 * @param {{suit:string, rank:string}} a
 * @param {{suit:string, rank:string}} b
 * @returns {boolean}
 */
function sameCard(a, b) {
  return a.suit === b.suit && a.rank === b.rank;
}

/**
 * 按 id 查找手牌中的牌（输入可能来自 UI 的选中副本）。
 * @param {Array} hand
 * @param {{id:string}} card
 * @returns {object|null}
 */
function findInHand(hand, card) {
  return hand.find((c) => c.id === card.id) || null;
}

module.exports = {
  SUITS,
  SUIT_SYMBOLS,
  SUIT_ORDER,
  createCard,
  cardKey,
  rankValue,
  pointValue,
  isJokerCard,
  isTrump,
  sortKey,
  sortHand,
  sameCard,
  findInHand
};

});
__def("engine/combo", function (exports, __require, module) {
/**
 * engine/combo.js —— 牌型识别（单/对/拖/甩/八张同点甩）+ 大小比较 + 拖拉机相邻判定。
 *
 * 域（domain）概念：
 *   'TRUMP' 主牌域（含王/级牌/主花色）；'S'/'H'/'C'/'D' 各副牌花色域。
 *   一次合法出牌的所有牌必须同域（甩牌亦然）。
 *
 * 拖拉机相邻：
 *   副牌域：牌面值相邻（级牌被抽走后，如打5时 44 与 66 不相邻）；
 *   主牌域：逻辑 step 相邻（对王+对主X / 对主X+对同花色副X / 对副X+对主A / …）；
 *   R22=false（默认）：不同花色副级牌对互不相邻（同级 tie，非相邻）；
 *   R22=true：视为相邻可成拖。
 */

'use strict';

const { cardKey, rankValue, pointValue } = __require('engine/card');
const { trumpStrength, trumpStep, isOffRankCard, inTrumpIds } = __require('engine/trump');
const { RuleError } = __require('engine/errors');

/**
 * 牌所属域。
 * @param {{suit:string,isJoker:boolean}} card
 * @param {object} trumpInfo
 * @returns {'TRUMP'|string}
 */
function domainOf(card, trumpInfo) {
  if (card.isJoker) return 'TRUMP';
  if (trumpInfo && inTrumpIds(card, trumpInfo)) return 'TRUMP';
  return card.suit;
}

/**
 * 域内强度值（同域才可比较；副牌域 = 牌面值，主牌域 = trumpStrength）。
 */
function strengthInDomain(card, trumpInfo) {
  if (domainOf(card, trumpInfo) === 'TRUMP') return trumpStrength(card, trumpInfo);
  return rankValue(card.rank);
}

/**
 * 构造牌型单元。
 * @param {'single'|'pair'|'tractor'} type
 * @param {Array<object>} cards
 * @param {object} trumpInfo
 * @returns {{type:string, cards:Array, size:number, isTrumpUnit:boolean, head:object, strength:number}}
 */
function makeUnit(type, cards_, trumpInfo) {
  const head = cards_.reduce((m, c) => (strengthInDomain(c, trumpInfo) > strengthInDomain(m, trumpInfo) ? c : m), cards_[0]);
  return {
    type,
    cards: cards_.slice(),
    size: cards_.length,
    isTrumpUnit: domainOf(cards_[0], trumpInfo) === 'TRUMP',
    head,
    strength: strengthInDomain(head, trumpInfo)
  };
}

/**
 * 两对是否相邻（拖拉机判定核心）。
 * @param {{cards:Array}} pairA
 * @param {{cards:Array}} pairB
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {boolean}
 */
function pairAdjacent(pairA, pairB, trumpInfo, cfg) {
  const a = pairA.cards[0];
  const b = pairB.cards[0];
  const domA = domainOf(a, trumpInfo);
  const domB = domainOf(b, trumpInfo);
  if (domA !== domB) return false;
  if (domA === 'TRUMP') {
    const sa = trumpStep(a, trumpInfo);
    const sb = trumpStep(b, trumpInfo);
    if (sa === sb) {
      // 同为副级牌 tie 域：默认不相邻（R22）；开启 R22 则不同花色副级牌对相邻
      if (!cfg.offSuitRankPairAsTractor) return false;
      return a.suit !== b.suit;
    }
    return Math.abs(sa - sb) === 1;
  }
  // 副牌域：牌面相邻（级牌已抽走，天然跳过）
  return Math.abs(rankValue(a.rank) - rankValue(b.rank)) === 1;
}

/** 是否合法对子（同名同花色两张；注意不同花色副级牌不是对子——域键不同） */
function isPair(cards_, trumpInfo) {
  if (cards_.length !== 2) return false;
  return cardKey(cards_[0]) === cardKey(cards_[1]);
}

/**
 * 八张同点甩牌（R26 sanDaYiEightThrow）：双副牌同一非王牌点数恰 8 张（四门×两副），
 * 凑齐可整甩。压不过任何跟牌；唯有更大的八张同点（级牌八张最高，其余按点数）能压。
 * @param {Array<object>} cards_
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {number|null} 八甩强度（级牌=200，其余=rankValue）；非八甩返回 null
 */
function eightStrength(cards_, trumpInfo, cfg) {
  if (!cfg || cfg.gameMode !== 'san_da_yi' || cfg.sanDaYiEightThrow === false) return null;
  if (!cards_ || cards_.length !== 8) return null;
  if (cards_.some((c) => c.isJoker)) return null;
  const rank = cards_[0].rank;
  if (cards_.some((c) => c.rank !== rank)) return null;
  return rank === trumpInfo.levelRank ? 200 : rankValue(rank);
}

/**
 * 手牌中的八张同点（领出/跟牌候选枚举用）。
 * @param {Array<object>} hand
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {Array<object>|null} 该点数全部 8 张；无则 null
 */
function findEightOfKind(hand, trumpInfo, cfg) {
  const groups = new Map();
  (hand || []).forEach((c) => {
    if (c.isJoker) return;
    if (!groups.has(c.rank)) groups.set(c.rank, []);
    groups.get(c.rank).push(c);
  });
  for (const list of groups.values()) {
    if (list.length >= 8 && eightStrength(list.slice(0, 8), trumpInfo, cfg) !== null) {
      return list.slice(0, 8);
    }
  }
  return null;
}

/**
 * 将同域牌集合拆解为最大单元组合。
 * 三打一默认不合并拖拉机：连对作为多副对子逐对检查甩牌；其他模式优先合并。
 * @param {Array<object>} cards 同域牌
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {Array<object>} ComboUnit[] 降序
 */
function decomposeDomain(cards_, trumpInfo, cfg) {
  // 按域键分组计数（deckCount=2 时每键至多 2 张；3 副时 3 张拆为对+单）
  const groups = new Map();
  cards_.forEach((c) => {
    const k = cardKey(c);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  });
  const pairs = [];
  const singles = [];
  groups.forEach((list) => {
    while (list.length >= 2) {
      pairs.push(makeUnit('pair', [list.shift(), list.shift()], trumpInfo));
    }
    while (list.length > 0) {
      singles.push(makeUnit('single', [list.shift()], trumpInfo));
    }
  });
  // 旧三打一存档未携带此配置时也按默认无拖拉机处理。
  if (cfg && cfg.gameMode === 'san_da_yi' && cfg.sanDaYiAllowTractor !== true) {
    return pairs.concat(singles).sort((a, b) => (b.size - a.size) || (b.strength - a.strength));
  }
  // 对子按域内强度降序，贪心合并最长相邻链 → 拖拉机
  pairs.sort((x, y) => y.strength - x.strength);
  const used = new Array(pairs.length).fill(false);
  const units = [];
  for (let i = 0; i < pairs.length; i++) {
    if (used[i]) continue;
    // 向下延伸相邻对链
    const chain = [pairs[i]];
    used[i] = true;
    for (let j = i + 1; j < pairs.length; j++) {
      if (used[j]) continue;
      if (pairAdjacent(chain[chain.length - 1], pairs[j], trumpInfo, cfg)) {
        chain.push(pairs[j]);
        used[j] = true;
      }
    }
    if (chain.length >= 2) {
      const tCards = chain.reduce((acc, u) => acc.concat(u.cards), []);
      units.push(makeUnit('tractor', tCards, trumpInfo));
    } else {
      units.push(chain[0]);
    }
  }
  singles.forEach((s) => units.push(s));
  // 降序：张数多优先，其次强度
  units.sort((a, b) => (b.size - a.size) || (b.strength - a.strength));
  return units;
}

/**
 * 解析一次出牌的牌型。
 * @param {Array<object>} cards
 * @param {object} trumpInfo
 * @param {object} [cfg] 缺省用 DEFAULT_CONFIG（R22）
 * @returns {{type:'single'|'pair'|'tractor'|'throw', units:Array, cards:Array,
 *           n:number, suit:string, isTrump:boolean, points:number}|null}
 *   跨域混合返回 null（E112）
 */
function parseCombo(cards_, trumpInfo, cfg) {
  const config = cfg || __require('engine/config').DEFAULT_CONFIG;
  if (!cards_ || cards_.length === 0) return null;
  const n = cards_.length;
  // 八张同点甩牌：必跨四门（级牌除外全主），先于同域约束识别
  const es = eightStrength(cards_, trumpInfo, config);
  if (es !== null) {
    const unit = makeUnit('eight', cards_, trumpInfo);
    unit.strength = es; // 覆盖为八甩序（级牌 200 / 其余 rankValue）
    return {
      type: 'eight', units: [unit], cards: cards_.slice(),
      n, suit: 'EIGHT', isTrump: cards_[0].rank === trumpInfo.levelRank,
      points: pointsOf(cards_, config), strength: es
    };
  }
  const domains = new Set(cards_.map((c) => domainOf(c, trumpInfo)));
  if (domains.size > 1) return null; // 跨域（主+副混合 / 两门副牌）非法
  const domain = [...domains][0];
  const isTrump = domain === 'TRUMP';

  if (n === 1) {
    return {
      type: 'single', units: [makeUnit('single', cards_, trumpInfo)], cards: cards_.slice(),
      n, suit: isTrump ? 'TRUMP' : domain, isTrump, points: pointsOf(cards_, config)
    };
  }
  if (n === 2 && isPair(cards_, trumpInfo)) {
    return {
      type: 'pair', units: [makeUnit('pair', cards_, trumpInfo)], cards: cards_.slice(),
      n, suit: isTrump ? 'TRUMP' : domain, isTrump, points: pointsOf(cards_, config)
    };
  }
  // 多张：同域拆解
  const units = decomposeDomain(cards_, trumpInfo, config);
  if (units.length === 1 && units[0].type === 'tractor') {
    return {
      type: 'tractor', units, cards: cards_.slice(),
      n, suit: isTrump ? 'TRUMP' : domain, isTrump, points: pointsOf(cards_, config)
    };
  }
  // 其他多单元组合 → 甩牌（两对不相连 / 对+单 / 多单等同域组合）
  return {
    type: 'throw', units, cards: cards_.slice(),
    n, suit: isTrump ? 'TRUMP' : domain, isTrump, points: pointsOf(cards_, config)
  };
}

/** 牌组分值合计 */
function pointsOf(cards_, cfg) {
  return cards_.reduce((s, c) => s + pointValue(c, cfg), 0);
}

/**
 * 单元比较（同域同型）：a > b 返回正数。
 * 不同型不同张：张数大者胜（甩牌逐单元比较的确定性约定）。
 * @param {object} a ComboUnit
 * @param {object} b ComboUnit
 * @returns {number}
 */
function compareUnit(a, b) {
  if (a.size !== b.size) return a.size - b.size;
  return a.strength - b.strength;
}

/**
 * 组合比较（同域同 n，用于墩内争胜）：
 *   单元按（张数降序，强度降序）对齐后逐对比较，首个分差决定；
 *   全部相等 → 0（tie，由调用方按 R13 先出为大 / 花色序裁决）。
 * @param {object} a Combo
 * @param {object} b Combo
 * @returns {number}
 */
function compareCombo(a, b) {
  const ua = a.units.slice().sort((x, y) => (y.size - x.size) || (y.strength - x.strength));
  const ub = b.units.slice().sort((x, y) => (y.size - x.size) || (y.strength - x.strength));
  const len = Math.min(ua.length, ub.length);
  for (let i = 0; i < len; i++) {
    const d = compareUnit(ua[i], ub[i]);
    if (d !== 0) return d;
  }
  return ua.length - ub.length;
}

/**
 * 跟牌组合能否压过领出组合（同域、同 n）。
 * - 单张：比单张
 * - 对子：须含更大的对单元
 * - 拖拉机（k 对）：须含 k 对拖且拖头更大
 * - 甩牌：每个领出单元须被跟牌对应单元压过（逐单元，张数对齐比较）
 * @param {object} leadCombo 领出组合
 * @param {object} followCombo 跟牌组合（已确认同域同 n）
 * @returns {boolean}
 */
function canBeat(leadCombo, followCombo) {
  if (leadCombo.type === 'eight') {
    // 八张同点甩：只有更大的八张同点能压（主牌对子/将吃一律不行）
    return followCombo.type === 'eight' && followCombo.strength > leadCombo.strength;
  }
  if (leadCombo.type === 'single') {
    const u = followCombo.units.find((x) => x.type === 'single');
    return !!u && u.strength > leadCombo.units[0].strength;
  }
  if (leadCombo.type === 'pair') {
    const u = followCombo.units.find((x) => x.type === 'pair');
    return !!u && u.strength > leadCombo.units[0].strength;
  }
  if (leadCombo.type === 'tractor') {
    const k = leadCombo.units[0].cards.length / 2; // 对数
    const t = followCombo.units.find((x) => x.type === 'tractor' && x.cards.length === k * 2);
    return !!t && t.strength > leadCombo.units[0].strength;
  }
  // 甩牌：逐单元压过（领出单元降序 vs 跟牌单元降序，张数对齐）
  const lu = leadCombo.units.slice().sort((x, y) => (y.size - x.size) || (y.strength - x.strength));
  const fu = followCombo.units.slice().sort((x, y) => (y.size - x.size) || (y.strength - x.strength));
  if (fu.length < lu.length) return false;
  for (let i = 0; i < lu.length; i++) {
    if (compareUnit(fu[i], lu[i]) <= 0) return false;
  }
  return true;
}

module.exports = {
  domainOf,
  strengthInDomain,
  makeUnit,
  pairAdjacent,
  isPair,
  eightStrength,
  findEightOfKind,
  decomposeDomain,
  parseCombo,
  compareUnit,
  compareCombo,
  canBeat,
  pointsOf
};

});
__def("engine/config", function (exports, __require, module) {
/**
 * engine/config.js —— RuleConfig 唯一来源（架构 D8）。
 *
 * 全项目所有规则数值（80/40/×2/8/108 等）只能来自本模块：
 *   const { DEFAULT_CONFIG, createConfig, validateConfig } = __require('engine/config');
 * 任何模块禁止字面量硬编码规则数值（UI 展示文案亦由本配置渲染）。
 *
 * 参数编号 R1~R26 为内部规则编号（R26=三打一扩展）。
 */

'use strict';

/** 级牌完整序列（rankStart → rankEnd 的取值域，传统 2→A） */
const FULL_RANK_SEQUENCE = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];

/** 分牌面值（5→5 分、10→10 分、K→10 分；总分 200 由双副牌自然得出） */
const DEFAULT_POINT_VALUES = { '5': 5, '10': 10, 'K': 10 };

/**
 * 默认规则配置（传统拖拉机规则）。
 * @type {Record<string, string|number|boolean|number[]|Object>}
 */
const DEFAULT_CONFIG = {
  // —— 玩法模式 ——
  gameMode: 'shengji',               // R25 玩法模式（shengji=升级2v2 | san_da_yi=三打一）

  // —— 牌与发牌 ——
  deckCount: 2,                      // R1 牌副数（2 副 = 108 张含大小王）
  bottomCards: 8,                    // R2 底牌张数
  pointValues: { ...DEFAULT_POINT_VALUES }, // 分牌面值（扩展可调点，属 R1 配套）

  // —— 级数 ——
  rankStart: '2',                    // R3 起始级牌（兼容传数字 2，createConfig 归一化）
  rankEnd: 'A',                      // R4 终局级牌

  // —— 计分与升级 ——
  pointsToTake: 80,                  // R5 上台分
  pointsPerLevel: 40,                // R6 每级分数
  cleanSweepBonusLevels: 1,          // R7 大光（0 分）额外升级数
  levelUpTable: 'standard',          // R18 升级幅度表（standard / custom）
  passACondition: 'small_light',     // R15 过A条件（small_light | win | big_light）
  roundGoal: 'first_pass_A',         // R24 整轮目标（first_pass_A | loop）

  // —— 主牌 ——
  allowNoTrump: true,                // R8 是否允许无主局（对王反主）
  offSuitRankTieFirstWin: true,      // R13 副级牌先出为大

  // —— 抠底 ——
  bottomMultiplier: 2,               // R9 抠底分数倍数（统一倍数）
  bottomMultiplierByType: false,     // R10 是否按牌型加倍
  bottomMultiplierTable: {           // R10 开启时的牌型倍数表（单2/对4/拖8，甩牌取最大单元）
    single: 2,
    pair: 4,
    tractor: 8,
    throw: 8,
    eight: 8
  },

  // —— 跟牌 ——
  mustFollowPairAsPair: true,        // R11 有对必跟对（不可拆）
  mustFollowTractorAsTractor: true,  // R12 有拖必跟拖

  // —— 甩牌 ——
  throwPenalty: 'reject',            // R14 甩牌不成立罚则（reject | smallest | penalty_smallest=罚10分/张+强制出小）

  // —— 流程 ——
  dealerPassRule: 'winner_stays',    // R16 庄家传递（winner_stays | rotate | bidder_always）
  bidDeadLine: 'before_bottom_flip', // R17 亮主截止（before_bottom_flip | after_deal）
  playDirection: 'counterclockwise', // R19 出牌方向（counterclockwise | clockwise）
  noBidFallback: 'flip_bottom',      // R20 无人亮主处理（flip_bottom | redeal）

  // —— 反主 ——
  allowSingleJokerOverride: false,   // R21 单王反无主

  // —— 牌型 ——
  offSuitRankPairAsTractor: false,   // R22 不同花色副级牌对是否构成拖拉机

  // —— 三打一（R26，gameMode='san_da_yi' 时生效） ——
  sanDaYiAllowTractor: false,        // 默认不打拖拉机：连对视为多副对子甩牌，逐对检查成立性
  sanDaYiBidStart: 90,               // 起叫分（用户规则：90 起）
  sanDaYiBidStep: 10,                // 叫分最小步长（加价可跳档，如 90→130）
  sanDaYiBidCap: 160,                // 叫分上限（报满即成交坐庄）
  sanDaYiNoBidAction: 'redeal',      // 全员不叫（重发，首报者轮到原首报者下家；force_lowest=首位强制打最低分）
  sanDaYiPeekBottomMaxBid: -1,       // 成交分 ≤ 此值时闲家可看底牌（-1=不公开；本玩法不适用看底规则）
  sanDaYiEightThrow: true,           // 八张同点甩牌：握有同一点数全部 8 张可整甩，唯有更大的八张同点能压（主牌对子也不行）
  // 八张同点甩牌的跟法：by_suit=按门对应（领出的每个门有对出对、没对出该门单张，缺门随便垫）；
  // total=按全手对子合计跟 min(4, 对数) 对。2027-01-02 之前的录像没存这一项，按 total 回放
  sanDaYiEightThrowFollow: 'by_suit',

  // —— 体验 ——
  aiPaceSeconds: [0.8, 1.5]          // R23 AI 出牌节奏区间（秒）
};

/** 各参数可选范围（供 validateConfig 与规则速查页渲染） */
const PARAM_RANGES = {
  gameMode: ['shengji', 'san_da_yi'],
  deckCount: [1, 2, 3],
  throwPenalty: ['reject', 'smallest', 'penalty_smallest'],
  passACondition: ['small_light', 'win', 'big_light'],
  dealerPassRule: ['winner_stays', 'rotate', 'bidder_always'],
  bidDeadLine: ['before_bottom_flip', 'after_deal'],
  playDirection: ['counterclockwise', 'clockwise'],
  noBidFallback: ['flip_bottom', 'redeal'],
  levelUpTable: ['standard', 'custom'],
  roundGoal: ['first_pass_A', 'loop'],
  sanDaYiNoBidAction: ['redeal', 'force_lowest'],
  sanDaYiEightThrowFollow: ['by_suit', 'total']
};

/**
 * 深冻结对象（配置只读，防止运行期被篡改）。
 * @param {*} obj
 * @returns {*} 冻结后的同一引用
 */
function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.keys(obj).forEach((k) => deepFreeze(obj[k]));
    Object.freeze(obj);
  }
  return obj;
}

/**
 * 级牌数字面量归一化：2 → '2'（rule-config 允许数字，内部统一字符串）。
 * @param {string|number} rank
 * @returns {string}
 */
function normalizeRank(rank) {
  return typeof rank === 'number' ? String(rank) : rank;
}

/**
 * 取当前规则下的级牌序列（rankStart → rankEnd）。
 * @param {object} cfg
 * @returns {string[]}
 */
function rankSequence(cfg) {
  const start = normalizeRank(cfg.rankStart);
  const end = normalizeRank(cfg.rankEnd);
  const i0 = FULL_RANK_SEQUENCE.indexOf(start);
  const i1 = FULL_RANK_SEQUENCE.indexOf(end);
  if (i0 < 0 || i1 < 0 || i1 < i0) {
    return FULL_RANK_SEQUENCE.slice();
  }
  return FULL_RANK_SEQUENCE.slice(i0, i1 + 1);
}

/**
 * 校验配置合法性与兼容性。
 * @param {object} cfg
 * @returns {{ok: boolean, errors: string[], warnings: string[]}}
 */
function validateConfig(cfg) {
  const errors = [];
  const warnings = [];
  if (!cfg || typeof cfg !== 'object') {
    return { ok: false, errors: ['config 必须是对象'], warnings };
  }
  // R1 / R2：牌数与整除约束
  if (![1, 2, 3].includes(cfg.deckCount)) errors.push('R1 deckCount 只能取 1/2/3');
  if (!Number.isInteger(cfg.bottomCards) || cfg.bottomCards < 0 || cfg.bottomCards > 12) {
    errors.push('R2 bottomCards 取值 4~12（允许 0 用于调试）');
  }
  const totalCards = 54 * cfg.deckCount;
  if ((totalCards - cfg.bottomCards) % 4 !== 0) {
    errors.push(`R2 底牌张数不满足发牌整除：(${totalCards}-${cfg.bottomCards}) % 4 !== 0`);
  }
  // R3 / R4：级牌序列
  const seq = rankSequence(cfg);
  if (seq.length < 2) errors.push('R3/R4 级牌序列至少 2 级');
  // R5 / R6：计分
  if (!Number.isFinite(cfg.pointsToTake) || cfg.pointsToTake <= 0) errors.push('R5 pointsToTake 必须为正数');
  if (!Number.isFinite(cfg.pointsPerLevel) || cfg.pointsPerLevel <= 0) errors.push('R6 pointsPerLevel 必须为正数');
  if (cfg.pointsToTake % cfg.pointsPerLevel !== 0) {
    warnings.push('R5 上台分不能被 R6 每级分数整除，升级表档位将不均匀（允许但不建议）');
  }
  const maxPoints = totalCards / 54 * 100; // 每副牌 100 分
  if (cfg.pointsToTake >= maxPoints) warnings.push('R5 上台分 ≥ 总分，攻方永远无法上台');
  // R7
  if (!Number.isInteger(cfg.cleanSweepBonusLevels) || cfg.cleanSweepBonusLevels < 0) {
    errors.push('R7 cleanSweepBonusLevels 必须为非负整数');
  }
  // R9 / R10
  if (![1, 2, 4, 8].includes(cfg.bottomMultiplier)) errors.push('R9 bottomMultiplier 只能取 ×1/×2/×4/×8');
  if (typeof cfg.bottomMultiplierByType !== 'boolean') errors.push('R10 bottomMultiplierByType 必须为布尔');
  // 枚举参数
  Object.keys(PARAM_RANGES).forEach((key) => {
    if (!PARAM_RANGES[key].includes(cfg[key])) {
      errors.push(`${key} 只能取 ${PARAM_RANGES[key].join(' / ')}`);
    }
  });
  // R23
  if (!Array.isArray(cfg.aiPaceSeconds) || cfg.aiPaceSeconds.length !== 2
      || cfg.aiPaceSeconds[0] < 0.3 || cfg.aiPaceSeconds[1] > 3
      || cfg.aiPaceSeconds[0] > cfg.aiPaceSeconds[1]) {
    errors.push('R23 aiPaceSeconds 必须为 [min,max] 且在 0.3~3 内');
  }
  // R26 三打一
  if (cfg.gameMode === 'san_da_yi') {
    if (typeof cfg.sanDaYiAllowTractor !== 'boolean') {
      errors.push('R26 sanDaYiAllowTractor 必须为布尔');
    }
    if (typeof cfg.sanDaYiEightThrow !== 'boolean') {
      errors.push('R26 sanDaYiEightThrow 必须为布尔');
    }
    const start = cfg.sanDaYiBidStart;
    const step = cfg.sanDaYiBidStep;
    if (!Number.isFinite(start) || start <= 0) errors.push('R26 sanDaYiBidStart 必须为正数');
    if (!Number.isFinite(step) || step <= 0) errors.push('R26 sanDaYiBidStep 必须为正数');
    if (!Number.isFinite(cfg.sanDaYiBidCap) || cfg.sanDaYiBidCap < start) {
      errors.push('R26 sanDaYiBidCap 必须 ≥ sanDaYiBidStart');
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

/**
 * 合并用户覆盖并生成冻结配置实例。
 * @param {object} [overrides]
 * @param {object} [base] 基配置（默认 DEFAULT_CONFIG）
 * @returns {object} 深冻结后的配置
 * @throws {Error} 配置非法时抛出（含全部错误明细）
 */
function createConfig(overrides, base) {
  const merged = Object.assign({}, base || DEFAULT_CONFIG, overrides || {});
  // 归一化与子表合并
  merged.rankStart = normalizeRank(merged.rankStart);
  merged.rankEnd = normalizeRank(merged.rankEnd);
  merged.pointValues = Object.assign({}, DEFAULT_CONFIG.pointValues, merged.pointValues || {});
  merged.bottomMultiplierTable = Object.assign(
    {}, DEFAULT_CONFIG.bottomMultiplierTable, merged.bottomMultiplierTable || {}
  );
  merged.aiPaceSeconds = (merged.aiPaceSeconds || DEFAULT_CONFIG.aiPaceSeconds).slice();
  const { ok, errors } = validateConfig(merged);
  if (!ok) {
    throw new Error(`RuleConfig 校验失败：${errors.join('；')}`);
  }
  return deepFreeze(merged);
}

module.exports = {
  FULL_RANK_SEQUENCE,
  DEFAULT_CONFIG: deepFreeze(Object.assign({}, DEFAULT_CONFIG)),
  PARAM_RANGES,
  createConfig,
  validateConfig,
  rankSequence,
  deepFreeze
};

});
__def("engine/deck", function (exports, __require, module) {
/**
 * engine/deck.js —— 牌堆构建 / 洗牌 / 发牌切分（纯函数）。
 */

'use strict';

const { createCard, SUITS } = __require('engine/card');
const { rankSequence } = __require('engine/config');

/**
 * 按 RuleConfig 构建整副牌（deckCount 副 × 54 张，含大小王）。
 * @param {object} cfg
 * @returns {Array<object>} Card[]
 */
function buildDeck(cfg) {
  const deck = [];
  const ranks = rankSequence(cfg).length === 13
    ? rankSequence(cfg)
    : ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
  for (let d = 0; d < cfg.deckCount; d++) {
    SUITS.forEach((suit) => {
      ranks.forEach((rank) => {
        deck.push(createCard(d, suit, rank));
      });
    });
    deck.push(createCard(d, 'JOKER', 'RJ')); // 小王
    deck.push(createCard(d, 'JOKER', 'BJ')); // 大王
  }
  return deck;
}

/**
 * Fisher-Yates 洗牌（返回新数组，不修改入参；随机性全部走注入 rng，§8.7）。
 * @param {Array} cards
 * @param {{next: function(): number}} rng
 * @returns {Array}
 */
function shuffle(cards, rng) {
  const arr = cards.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    const t = arr[i];
    arr[i] = arr[j];
    arr[j] = t;
  }
  return arr;
}

/**
 * 发牌切分：每人 (总数-底牌)/4 张，余下为底牌（R2）。
 * @param {Array} deck 已洗牌堆
 * @param {object} cfg
 * @returns {{hands: Array<Array<object>>, bottom: Array<object>, perPlayer: number}}
 * @throws {Error} 牌数与配置不符
 */
function dealInitial(deck, cfg) {
  const total = 54 * cfg.deckCount;
  if (deck.length !== total) {
    throw new Error(`发牌失败：牌堆 ${deck.length} 张 ≠ 配置 ${total} 张`);
  }
  const perPlayer = (total - cfg.bottomCards) / 4;
  if (!Number.isInteger(perPlayer) || perPlayer <= 0) {
    throw new Error('发牌失败：底牌张数配置不能整除');
  }
  const hands = [[], [], [], []];
  let i = 0;
  for (let round = 0; round < perPlayer; round++) {
    for (let p = 0; p < 4; p++) {
      hands[p].push(deck[i++]);
    }
  }
  const bottom = deck.slice(i);
  return { hands, bottom, perPlayer };
}

module.exports = { buildDeck, shuffle, dealInitial };

});
__def("engine/errors", function (exports, __require, module) {
/**
 * engine/errors.js —— 统一错误码 + RuleError。
 *
 * 错误码分段（架构 §8.6）：
 *   E1xx 规则引擎（出牌/亮主/甩牌/跟牌校验）
 *   E2xx 状态机（非法 action / phase 不允许 / 状态损坏）
 *   E3xx 持久化（版本不兼容 / 数据损坏）
 */

'use strict';

/** 错误码常量 */
const ERROR_CODES = {
  // —— E1xx 规则引擎 ——
  E101: '非法出牌',
  E102: '甩牌不成立',
  E103: '跟牌结构不符',
  E104: '非轮到该玩家',
  E105: '所出牌不在手牌中',
  E106: '出牌张数不符',
  E107: '埋底张数错误',
  E108: '非庄家不能埋底',
  E109: '亮主牌型不合法',
  E110: '反主优先级不足',
  E111: '亮主窗口已关闭',
  E112: '牌型无法识别（跨花色等）',
  E113: '配置非法',
  // —— E2xx 状态机 ——
  E201: '非法 action',
  E202: '当前阶段不允许该操作',
  E203: '状态损坏',
  // —— E3xx 持久化 ——
  E301: '存档版本不兼容',
  E302: '存档数据损坏'
};

/**
 * 规则/流程错误。所有 ValidateResult 的 reason 使用 message（用户可读，供 F-08 提示）。
 */
class RuleError extends Error {
  /**
   * @param {string} code ERROR_CODES 键（如 'E101'）
   * @param {string} [detail] 补充说明
   */
  constructor(code, detail) {
    const base = ERROR_CODES[code] || '未知错误';
    super(detail ? `${base}：${detail}` : base);
    this.name = 'RuleError';
    this.code = code;
    this.errorCode = code;
  }
}

/**
 * 构造校验结果。
 * @param {boolean} ok
 * @param {string} [reason]
 * @param {string} [errorCode]
 * @param {object} [meta] 附加信息（如甩牌罚则替换牌）
 * @returns {{ok: boolean, reason?: string, errorCode?: string, meta?: object}}
 */
function result(ok, reason, errorCode, meta) {
  const r = { ok };
  if (reason) r.reason = reason;
  if (errorCode) r.errorCode = errorCode;
  if (meta) r.meta = meta;
  return r;
}

module.exports = { ERROR_CODES, RuleError, result };

});
__def("engine/follow", function (exports, __require, module) {
/**
 * engine/follow.js —— 跟牌校验（R11/R12 严格结构 + 缺门将吃结构对应）。
 *
 * 跟牌者视角（领出组合 leadCombo、跟牌 cards）：
 *   1. 计算跟牌域分布：领出域牌数 / 主牌数 / 其他副牌数；
 *   2. 有领出域（够 n 张或不足全出）：
 *      - 领出单张：任意 1 张该域牌；
 *      - 领出对子（R11）：有该域对必跟对；无对出 2 单（不足全出）；
 *      - 领出 k 对拖（R12）：优先同域 k 对拖 → 同域对子补（不足单补）→ 全单；
 *      - 领出甩牌：有对必逐对跟（R11 延伸）——领出含 k 对、该门有 m 对须跟 min(k,m) 对，
 *        其余张自由；无对则该域任意 n 张。
 *   3. 无领出域（缺门）：任意 n 张（垫牌或将吃）；
 *      将吃争胜需结构对应（对→主对 / k对拖→主k对拖 / 甩→全压），不对应视为垫牌（合法但不争胜）。
 *   4. 八张同点甩牌跨门：每个门各按 2 跟（有对出对、没对出该门单张，缺门随便垫）；旧录像按全手对子合计跟。
 *
 * 返回 ValidateResult，meta: { followKind: 'full'|'partial'|'discard'|'trump', structureOk }。
 */

'use strict';

const { parseCombo, domainOf, decomposeDomain, isPair } = __require('engine/combo');
const { SUIT_SYMBOLS } = __require('engine/card');
const { result } = __require('engine/errors');

/**
 * 领出的牌按门数张数：八张同点甩牌跨门，跟牌按门对应时要知道每个门跟几张。
 * @param {object} leadCombo
 * @param {object} trumpInfo
 * @returns {Map<string, number>} 域 → 张数
 */
function leadDomainCounts(leadCombo, trumpInfo) {
  const counts = new Map();
  leadCombo.cards.forEach((c) => {
    const d = domainOf(c, trumpInfo);
    counts.set(d, (counts.get(d) || 0) + 1);
  });
  return counts;
}

/** 一组牌里的对子数（跨门时按门拆开数） */
function pairCount(cards_, trumpInfo, cfg) {
  const byDomain = new Map();
  (cards_ || []).forEach((c) => {
    const d = domainOf(c, trumpInfo);
    if (!byDomain.has(d)) byDomain.set(d, []);
    byDomain.get(d).push(c);
  });
  let pairs = 0;
  byDomain.forEach((list) => {
    decomposeDomain(list, trumpInfo, cfg).forEach((u) => {
      if (u.type !== 'single') pairs += u.cards.length / 2;
    });
  });
  return pairs;
}

const domainName = (d) => (d === 'TRUMP' ? '主牌' : `${SUIT_SYMBOLS[d]}门`);

/**
 * 全手（跨门）对子总数：八张同点甩牌领出时无花色门可跟，
 * 「有对必逐对跟」按全手合计折算（拖拉机按其所含对数计）。
 * @param {Array<object>} cards_
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {number}
 */
function countAllPairs(cards_, trumpInfo, cfg) {
  return pairCount(cards_, trumpInfo, cfg);
}

/**
 * 手牌中某域的牌。
 * @param {Array<object>} hand
 * @param {string} domain
 * @param {object} trumpInfo
 */
function domainCards(hand, domain, trumpInfo) {
  return hand.filter((c) => domainOf(c, trumpInfo) === domain);
}

/**
 * 手牌中某域的最大单元拆解。
 */
function handUnits(hand, domain, trumpInfo, cfg) {
  const dc = domainCards(hand, domain, trumpInfo);
  return dc.length ? decomposeDomain(dc, trumpInfo, cfg) : [];
}

/**
 * 跟牌结构校验核心（是否"尽力结构跟牌"：有对必跟对/有拖必跟拖）。
 * @param {object} leadCombo
 * @param {Array<object>} playedCards 跟牌者实际打出的该域牌
 * @param {Array<object>} handBefore 跟牌者打牌前手牌
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {{ok: boolean, reason?: string}}
 */
function checkFollowStructure(leadCombo, playedCards, handBefore, trumpInfo, cfg) {
  const domain = leadCombo.suit;
  const n = leadCombo.n;
  const available = domainCards(handBefore, domain, trumpInfo);

  // 该域牌不足 n 张：全部给出即可（防御条款）
  if (available.length <= n) {
    return { ok: playedCards.length === available.length };
  }
  // 该域牌充足但打出的不全在该域 → 非法（有该门必须跟该门）
  if (playedCards.length > 0 && playedCards.some((c) => domainOf(c, trumpInfo) !== domain)) {
    return { ok: false, reason: `有${domain === 'TRUMP' ? '主牌' : '该花色'}必须跟该门` };
  }

  if (leadCombo.type === 'single') {
    return { ok: playedCards.length === n };
  }
  if (leadCombo.type === 'pair') {
    if (!cfg.mustFollowPairAsPair) {
      return { ok: playedCards.length === n };
    }
    const hasPair = handUnits(handBefore, domain, trumpInfo, cfg).some((u) => u.type === 'pair' || u.type === 'tractor');
    if (!hasPair) return { ok: playedCards.length === n };
    const playedPair = isPair(playedCards, trumpInfo);
    return playedPair
      ? { ok: true }
      : { ok: false, reason: '有对必跟对（R11），不可拆对垫单' };
  }
  if (leadCombo.type === 'tractor') {
    const k = leadCombo.units[0].cards.length / 2;
    if (!cfg.mustFollowTractorAsTractor) {
      return { ok: playedCards.length === n };
    }
    const myUnits = handUnits(handBefore, domain, trumpInfo, cfg);
    const myTractor = myUnits.find((u) => u.type === 'tractor' && u.cards.length >= k * 2);
    if (!myTractor) return { ok: playedCards.length === n };
    // 打出的牌须含 k 对拖拉机
    const playedCombo = parseCombo(playedCards, trumpInfo, cfg);
    const playedTractor = playedCombo && playedCombo.units.find(
      (u) => u.type === 'tractor' && u.cards.length === k * 2
    );
    return playedTractor
      ? { ok: true }
      : { ok: false, reason: `有拖必跟拖（R12）：领出 ${k} 对拖拉机时须跟出同长拖拉机（允许拆更长）` };
  }
  // 甩牌跟牌：有对必逐对跟（R11 延伸到甩牌）——
  // 领出含 k 个对子（含拖拉机拆出的对子）、该门手上有 m 对 → 须跟出 min(k,m) 个对子，其余张自由
  if (!cfg.mustFollowPairAsPair) {
    return { ok: playedCards.length === n };
  }
  const pairsOfUnits = (units) => units.reduce(
    (cnt, u) => cnt + (u.type === 'single' ? 0 : u.cards.length / 2), 0
  );
  const leadPairs = pairsOfUnits(leadCombo.units);
  if (leadPairs === 0) {
    return { ok: playedCards.length === n };
  }
  const myPairs = pairsOfUnits(handUnits(handBefore, domain, trumpInfo, cfg));
  const required = Math.min(leadPairs, myPairs);
  if (required === 0) {
    return { ok: playedCards.length === n };
  }
  const playedPairs = pairsOfUnits(decomposeDomain(playedCards, trumpInfo, cfg));
  return playedPairs >= required
    ? { ok: true }
    : { ok: false, reason: `跟甩牌有对必逐对跟：领出含 ${leadPairs} 对，须至少跟 ${required} 个对子` };
}

/**
 * 缺门将吃结构对应判定。
 * @param {object} leadCombo
 * @param {Array<object>} playedCards 全部为主牌时
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {boolean} true = 有效将吃（争胜）
 */
function isEffectiveTrumpFollow(leadCombo, playedCards, trumpInfo, cfg) {
  const allTrump = playedCards.every((c) => domainOf(c, trumpInfo) === 'TRUMP');
  if (!allTrump) return false;
  // 八张同点甩牌：主牌将吃不争胜，唯有更大的八张同点（playContendInfo 判定）
  if (leadCombo.type === 'eight') return false;
  if (leadCombo.type === 'single') return playedCards.length === 1;
  if (leadCombo.type === 'pair') {
    return isPair(playedCards, trumpInfo);
  }
  if (leadCombo.type === 'tractor') {
    const k = leadCombo.units[0].cards.length / 2;
    const combo = parseCombo(playedCards, trumpInfo, cfg);
    const t = combo && combo.units.find((u) => u.type === 'tractor' && u.cards.length === k * 2);
    return !!t;
  }
  // 甩牌将吃（领出为副牌甩，主牌恒大于副牌免比强度，免比大小）：领出对子须逐一
  // 被主对覆盖，单张由剩余任意主牌覆盖（主对可拆计两张）——主对毙「对+单」「多单」
  // 甩牌均有效将吃（甩→全压）。三打一无拖拉机（sanDaYiAllowTractor=false）：
  // 连对甩即多副对子，按对数计，主牌不要求连对；下方拖拉机结构对应仅为升级模式
  // （或三打一开启拖拉机）兜底，三打一默认不触发。
  const combo = parseCombo(playedCards, trumpInfo, cfg);
  if (!combo) return false;
  const fu = combo.units
    .filter((u) => u.type !== 'single')
    .sort((a, b) => b.cards.length - a.cards.length);
  for (const u of leadCombo.units) {
    if (u.type === 'tractor') {
      const i = fu.findIndex((x) => x.type === 'tractor' && x.cards.length >= u.cards.length);
      if (i < 0) return false;
      fu.splice(i, 1);
    }
  }
  const leadPairs = leadCombo.units.filter((u) => u.type === 'pair').length;
  const followPairs = fu.reduce((s, u) => s + u.cards.length / 2, 0);
  return followPairs >= leadPairs;
}

/**
 * 八张同点甩牌按门跟（sanDaYiEightThrowFollow='by_suit'）：领出的 8 张按门拆开（副点八张 = 三门副牌各一对
 * 加主门一对，级牌八张 = 主门 4 对），每一门照甩牌跟牌规则——有这门必须跟这门、有对必出对；跟够了以后
 * 缺的门、少的张数随便垫。跟出更大的八张同点（反压）不受此限。
 * 用户 2027-01-02：「应该是需要出对应的门的对子，没有对子就出对应门的单张」。
 * @param {object} leadCombo 领出组合（type='eight'）
 * @param {Array<object>} playedCards 跟牌者打出的 n 张
 * @param {Array<object>} hand 跟牌者打牌前手牌
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {{ok: boolean, reason?: string}}
 */
function checkEightFollowBySuit(leadCombo, playedCards, hand, trumpInfo, cfg) {
  const mine = parseCombo(playedCards, trumpInfo, cfg);
  if (mine && mine.type === 'eight' && mine.strength > leadCombo.strength) return { ok: true };
  for (const [domain, need] of leadDomainCounts(leadCombo, trumpInfo)) {
    const available = domainCards(hand, domain, trumpInfo);
    if (!available.length) continue; // 缺门：随便垫
    const played = playedCards.filter((c) => domainOf(c, trumpInfo) === domain);
    if (played.length < Math.min(need, available.length)) {
      return { ok: false, reason: `跟八张同点要按门跟：有${domainName(domain)}必须跟${domainName(domain)}` };
    }
    if (!cfg.mustFollowPairAsPair || available.length <= need) continue; // 该门全出即尽
    const required = Math.min(pairCount(leadCombo.cards.filter((c) => domainOf(c, trumpInfo) === domain), trumpInfo, cfg),
      pairCount(available, trumpInfo, cfg));
    if (pairCount(played, trumpInfo, cfg) < required) {
      return { ok: false, reason: `跟八张同点有对必出对：${domainName(domain)}有对要出${domainName(domain)}的对子` };
    }
  }
  return { ok: true };
}

/**
 * 跟牌总校验。
 * @param {object} state GameState
 * @param {number} playerIdx
 * @param {Array<object>} cards
 * @param {object} cfg
 * @returns {object} ValidateResult + meta
 */
function validateFollow(state, playerIdx, cards_, cfg) {
  const trick = state.currentTrick;
  const leadCombo = trick.leadCombo;
  const n = leadCombo.n;
  const hand = state.players[playerIdx].hand;
  if (cards_.length !== n) {
    return result(false, `跟牌张数须为 ${n} 张`, 'E106');
  }
  // 八张同点甩牌领出：领出者握有该点全部 8 张，别家无门可跟 → 任意 8 张合法，但跟法看 sanDaYiEightThrowFollow：
  //   by_suit：按门对应——每个门有对出对、没对出该门单张（checkEightFollowBySuit）；
  //   total（旧录像没存这一项）：「有对必逐对跟」跨门延伸——领出 4 对、全手 m 对须跟 min(4,m) 对
  if (leadCombo.type === 'eight') {
    if (hand.length <= n) {
      return result(true, null, null, { followKind: 'full' }); // 剩牌整手出（防御）
    }
    if (cfg.sanDaYiEightThrowFollow === 'by_suit') {
      const bySuit = checkEightFollowBySuit(leadCombo, cards_, hand, state.trumpInfo, cfg);
      if (!bySuit.ok) return result(false, bySuit.reason, 'E103');
      return result(true, null, null, { followKind: 'discard', isEffectiveTrump: false });
    }
    if (cfg.mustFollowPairAsPair) {
      const required = Math.min(4, countAllPairs(hand, state.trumpInfo, cfg));
      const played = countAllPairs(cards_, state.trumpInfo, cfg);
      if (played < required) {
        return result(false, `跟八张甩牌有对必逐对跟：手中 ${countAllPairs(hand, state.trumpInfo, cfg)} 对，须至少跟出 ${required} 个对子`, 'E103');
      }
    }
    return result(true, null, null, { followKind: 'discard', isEffectiveTrump: false });
  }
  const domain = leadCombo.suit;
  const available = domainCards(hand, domain, state.trumpInfo);
  const playedInDomain = cards_.filter((c) => domainOf(c, state.trumpInfo) === domain);

  if (available.length > 0) {
    // 有该门：必须跟该门
    if (playedInDomain.length < Math.min(n, available.length)) {
      return result(false, `有${domain === 'TRUMP' ? '主牌' : '该花色牌'}，必须优先跟出（可出 ${Math.min(n, available.length)} 张）`, 'E103');
    }
    const struct = checkFollowStructure(leadCombo, playedInDomain, hand, state.trumpInfo, cfg);
    if (!struct.ok) {
      return result(false, struct.reason || '跟牌结构不符', 'E103', { followKind: 'full' });
    }
    return result(true, null, null, { followKind: available.length >= n ? 'full' : 'partial' });
  }

  // 缺门：任意 n 张合法；主牌将吃判定结构对应（不对应=垫牌，合法）
  const effective = isEffectiveTrumpFollow(leadCombo, cards_, state.trumpInfo, cfg);
  return result(true, null, null, {
    followKind: cards_.every((c) => domainOf(c, state.trumpInfo) === 'TRUMP') ? (effective ? 'trump' : 'discard') : 'discard',
    isEffectiveTrump: effective
  });
}

module.exports = {
  domainCards,
  handUnits,
  countAllPairs,
  leadDomainCounts,
  checkFollowStructure,
  checkEightFollowBySuit,
  isEffectiveTrumpFollow,
  validateFollow
};

});
__def("engine/settle", function (exports, __require, module) {
/**
 * engine/settle.js —— 一局结算：攻方分汇总 / 抠底加倍(R9/R10) / 升级表(R18) / 过A(R15) / 庄传递(R16) / 终局(R24)。
 */

'use strict';

const { pointValue, rankValue } = __require('engine/card');
const { rankSequence } = __require('engine/config');
const { lastTrickShape } = __require('engine/trick');

/**
 * 底牌分合计。
 * @param {Array<object>} bottomCards
 * @param {object} cfg
 * @returns {number}
 */
function bottomPoints(bottomCards, cfg) {
  return (bottomCards || []).reduce((s, c) => s + pointValue(c, cfg), 0);
}

/**
 * 抠底倍数（R9 统一 / R10 牌型）。
 * @param {object} lastTrick
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {number}
 */
function bottomMultiplier(lastTrick, trumpInfo, cfg) {
  if (!cfg.bottomMultiplierByType) {
    return cfg.bottomMultiplier; // R9
  }
  const shape = lastTrickShape(lastTrick, trumpInfo, cfg); // R10
  const table = cfg.bottomMultiplierTable;
  return table[shape] || cfg.bottomMultiplier;
}

/**
 * 升级数计算（R18 standard 表，公式化）。
 * @param {number} s 攻方得分
 * @param {object} cfg
 * @returns {{winnerTeam: 'defense'|'attack', levels: number}}
 *   winnerTeam 以阵营角色表达（defense=庄家方胜, attack=攻方胜）
 */
function computeLevelGain(s, cfg) {
  const P = cfg.pointsPerLevel;
  const T = cfg.pointsToTake;
  if (s >= T) {
    // 攻方上台：1 + floor((S-T)/P)，200 分封顶按公式自然得 4
    return { winnerTeam: 'attack', levels: 1 + Math.floor((s - T) / P) };
  }
  if (s === 0) {
    return { winnerTeam: 'defense', levels: 2 + cfg.cleanSweepBonusLevels };
  }
  if (s < P) {
    return { winnerTeam: 'defense', levels: 2 }; // 小光 1~P-1 → 2 级
  }
  return { winnerTeam: 'defense', levels: 2 - Math.floor(s / P) }; // 40-79 → 1
}

/**
 * 级数推进（跳过序不存在，2→A 顺序；封顶 A）。
 * @param {string} rank 当前级
 * @param {number} levels 升级数
 * @param {object} cfg
 * @returns {string} 新级
 */
function advanceRank(rank, levels, cfg) {
  const seq = rankSequence(cfg);
  let i = seq.indexOf(rank);
  if (i < 0) i = 0;
  i = Math.min(i + levels, seq.length - 1);
  return seq[i];
}

/**
 * 过 A 判定（R15）。
 * @param {object} params {winnerTeamIsDealer, attackPoints, dealerRank, cfg}
 * @returns {{passedA: boolean, levelsGained: number}}
 *   未过A：按小光升 2 级但封顶停在 A
 */
function checkPassA(params) {
  const { winnerIsDealer, attackPoints, dealerRank, cfg } = params;
  const P = cfg.pointsPerLevel;
  if (dealerRank !== cfg.rankEnd) {
    return { passedA: false, levelsGained: null };
  }
  // 庄家方正在打 A
  if (!winnerIsDealer) {
    // 攻方上台 → 庄家方（打A者）下台，过A失败
    return { passedA: false, levelsGained: null };
  }
  const cond = cfg.passACondition;
  let passOk = false;
  if (cond === 'small_light') passOk = attackPoints < P;
  else if (cond === 'big_light') passOk = attackPoints === 0;
  else if (cond === 'win') passOk = true;
  if (passOk) return { passedA: true, levelsGained: null };
  // 未过A：庄家方按小光升 2 级但封顶 A（继续打A）
  return { passedA: false, levelsGained: 2, cappedAtA: true };
}

/**
 * 下局庄家（R16）。
 * @param {object} params {dealerTeam, attackTeam, dealerIdx, bidWinnerIdx, winnerTeam, players, dealerPassRule, lastDealerIdx}
 * @returns {number} nextDealerIdx
 */
function nextDealer(params) {
  const {
    dealerTeam, winnerTeam, dealerIdx, bidWinnerIdx, players,
    dealerPassRule, lastDealerIdx
  } = params;
  const attackWon = winnerTeam !== dealerTeam;
  if (dealerPassRule === 'bidder_always') {
    return bidWinnerIdx !== null && bidWinnerIdx !== undefined ? bidWinnerIdx : dealerIdx;
  }
  if (!attackWon) {
    if (dealerPassRule === 'rotate') {
      // 庄家方队友坐庄
      return (dealerIdx + 2) % 4;
    }
    return dealerIdx; // winner_stays
  }
  // 攻方上台：攻方成员当庄
  if (dealerPassRule === 'rotate') {
    return (dealerIdx + 2) % 4; // 对面（攻方成员，因 2v2 对面为队友关系相反）
  }
  // winner_stays：定主者当庄；翻底定主（无人亮主）→ 上局庄家的下家
  if (bidWinnerIdx !== null && bidWinnerIdx !== undefined) {
    return bidWinnerIdx;
  }
  const base = lastDealerIdx === undefined ? dealerIdx : lastDealerIdx;
  return nextSeatOfOpponentTeam(base, players);
}

/**
 * 上局庄家的下家中属于攻方的成员（对面即上局庄家的对家=上局庄家方；下家属攻方）。
 * 座位顺序 0S→1E→2N→3W 逆时针；下家 = (idx+1)%4。
 */
function nextSeatOfOpponentTeam(baseIdx, players) {
  return (baseIdx + 1) % 4;
}

/**
 * 三打一结算（R26）。
 * 庄家最终得分 = 庄家赢墩分 + （庄家赢末墩时）底牌分×1；
 * 庄家得分 ≥ 合同分（contractScore）→ 庄家胜；否则三家胜。
 * 甩牌失败罚分（每张 10 分给对方阵营）由状态机在出牌时记入 penaltyPoints。
 * @param {object} state
 * @returns {object} SettleResult（三打一形态）
 */
function settleRoundSanDaYi(state) {
  const cfg = state.config;
  const teams = state.sanDaYiTeams;
  const dealerIdx = teams ? teams.dealer : state.dealerIdx;
  const attackerSet = new Set(teams ? teams.attackers : [0, 1, 2, 3].filter((i) => i !== dealerIdx));

  // 场上分
  let dealerPointsOnTable = 0;
  let attackerPointsOnTable = 0;
  state.completedTricks.forEach((t) => {
    if (attackerSet.has(t.winnerIdx)) attackerPointsOnTable += t.points;
    else dealerPointsOnTable += t.points;
  });

  // 甩牌罚分（罚给对方阵营）
  const pen = state.penaltyPoints || { dealer: 0, attackers: 0 };
  dealerPointsOnTable += 0; // 罚分从对方扣还是加给己方？——采用"加给对方"模型：
  attackerPointsOnTable += pen.attackers; // 攻方被罚 → 分加给庄家；庄家被罚 → 分加给攻方
  dealerPointsOnTable += pen.dealer;

  // 底牌：末墩赢家收底 ×1（不翻倍）
  const lastTrick = state.completedTricks[state.completedTricks.length - 1];
  const bp = bottomPoints(state.bottomCards, cfg);
  const dealerTookBottom = !attackerSet.has(lastTrick.winnerIdx);
  const bottomGained = dealerTookBottom ? bp : 0;
  const attackerBottomGained = dealerTookBottom ? 0 : bp;

  const dealerPoints = dealerPointsOnTable + bottomGained;
  const attackerPoints = attackerPointsOnTable + attackerBottomGained;
  const contract = state.contractScore;
  const dealerWon = dealerPoints >= contract;

  // 下局首报者：上局赢家先报（庄家赢→庄家；三家赢→庄家下家）
  const nextFirstBidder = dealerWon ? dealerIdx : (dealerIdx + 1) % 4;
  // 下局庄家占位（三打一庄家由报分产生，doDeal 用 sanDaYiFirstBidder 定首报）
  const nextDealerIdx = nextFirstBidder;

  return {
    mode: 'san_da_yi',
    dealerIdx,
    contractScore: contract,
    dealerPoints,
    attackerPoints,
    bottomPoints: bp,
    bottomMultiplierUsed: 1,
    bottomGained,
    penaltyPoints: pen,
    winnerTeam: dealerWon ? 'dealer' : 'attackers',
    levelsGained: 0,
    passedA: false,
    nextDealerIdx,
    nextFirstBidder,
    nextLevels: { team0: state.levels.team0, team1: state.levels.team1 },
    gameOver: false, // 三打一无过A概念，连续对局；胜负统计记入战绩
    attackPoints: attackerPoints // 兼容字段（历史/统计展示攻方分）
  };
}

/**
 * 一局结算总入口。
 * @param {object} state GameState（completedTricks 已全部完成、bottomCards、attackTeam、players…）
 * @returns {object} SettleResult
 */
function settleRound(state) {
  if (state.config.gameMode === 'san_da_yi') {
    return settleRoundSanDaYi(state);
  }
  const cfg = state.config;
  const attackTeam = state.attackTeam;
  const dealerTeam = state.players[state.dealerIdx].team;
  const defenseTeam = dealerTeam;

  // 场上分（按赢墩阵营累计；scores 由状态机维护，这里重算校验用 completedTricks）
  const attackPointsOnTable = state.completedTricks
    .filter((t) => state.players[t.winnerIdx].team === attackTeam)
    .reduce((s, t) => s + t.points, 0);

  // 抠底：最后一墩赢家
  const lastTrick = state.completedTricks[state.completedTricks.length - 1];
  const lastWinnerTeam = state.players[lastTrick.winnerIdx].team;
  const bp = bottomPoints(state.bottomCards, cfg);
  let mult = 1;
  let bottomGained = 0;
  if (lastWinnerTeam === attackTeam && bp > 0) {
    mult = bottomMultiplier(lastTrick, state.trumpInfo, cfg);
    bottomGained = bp * mult;
  }
  const attackPoints = attackPointsOnTable + bottomGained;

  // 升级数与胜方
  const gain = computeLevelGain(attackPoints, cfg);
  const winnerTeam = gain.winnerTeam === 'attack' ? attackTeam : defenseTeam;
  let levelsGained = gain.levels;

  // 过 A（R15）：庄家方打 A
  const dealerRank = state.levels[`team${dealerTeam}`];
  let passedA = false;
  if (dealerRank === cfg.rankEnd) {
    const pa = checkPassA({
      winnerIsDealer: winnerTeam === dealerTeam,
      attackPoints,
      dealerRank,
      cfg
    });
    passedA = pa.passedA;
    if (pa.cappedAtA) levelsGained = pa.levelsGained; // 停在 A 按小光 2 级（封顶 A）
    if (passedA) levelsGained = gain.levels;
  }

  // 攻方上台且攻方打A获胜（攻方当庄打A过A情形也需处理）
  const attackRank = state.levels[`team${attackTeam}`];
  if (!passedA && attackRank === cfg.rankEnd && winnerTeam === attackTeam) {
    // 攻方打 A 上台：本局以庄家队级数（dealer 的对家同队）为准——
    // 注意：本局级牌 = 庄家队级数；攻方过A判定发生在其当庄的下一局，这里不动。
  }

  // 级数推进（胜方升级；未过A封顶 A 由 advanceRank 天然保证）
  const nextLevels = { team0: state.levels.team0, team1: state.levels.team1 };
  if (levelsGained > 0) {
    const key = `team${winnerTeam}`;
    nextLevels[key] = advanceRank(nextLevels[key], levelsGained, cfg);
  }

  // 下局庄家（R16）
  const nextDealerIdx = nextDealer({
    dealerTeam,
    winnerTeam,
    dealerIdx: state.dealerIdx,
    bidWinnerIdx: state.bidWinnerIdx,
    players: state.players,
    dealerPassRule: cfg.dealerPassRule,
    lastDealerIdx: state.lastDealerIdx === undefined ? state.dealerIdx : state.lastDealerIdx
  });

  // 终局（R24）：过A 且 roundGoal=first_pass_A
  const gameOver = passedA && cfg.roundGoal === 'first_pass_A';

  return {
    attackPoints,
    attackPointsOnTable,
    bottomPoints: bp,
    bottomMultiplierUsed: mult,
    bottomGained,
    winnerTeam,
    levelsGained,
    passedA,
    nextDealerIdx,
    nextLevels,
    gameOver
  };
}

module.exports = {
  bottomPoints,
  bottomMultiplier,
  computeLevelGain,
  advanceRank,
  checkPassA,
  nextDealer,
  settleRound,
  settleRoundSanDaYi
};

});
__def("engine/throw", function (exports, __require, module) {
/**
 * engine/throw.js —— 甩牌成立性校验（R14）。
 *
 * 领出甩牌成立条件：其他三家没有同门、同结构且严格更大的单元。
 * 相同大小不能压住先出的牌；对子、拖拉机中的牌也必须参与拆分比较。
 *
 * R14：
 *   reject  → 返回 E102（UI/AI 直接禁止，不出现该组合）；
 *   smallest → 只出本次甩牌中被压住的最小单元，其余牌收回。
 *   penalty_smallest → 在 smallest 基础上按原甩牌张数罚分。
 */

'use strict';

const { decomposeDomain, domainOf } = __require('engine/combo');
const { SUIT_SYMBOLS } = __require('engine/card');
const { result } = __require('engine/errors');

/**
 * 计算一家手牌中该门的最大单元集合。
 * @param {Array<object>} hand
 * @param {string} domain 'TRUMP' 或花色
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {Array<object>} ComboUnit[]
 */
function maxUnitsOfHand(hand, domain, trumpInfo, cfg) {
  const domainCards = hand.filter((c) => domainOf(c, trumpInfo) === domain);
  if (domainCards.length === 0) return [];
  return decomposeDomain(domainCards, trumpInfo, cfg);
}

/**
 * 单元组比较：跟牌方最大单元是否能压过甩牌单元。
 * 单张可被对子/拖拉机中的单牌压；对子可被拖拉机拆出的对子压。
 * 必须检查全部单元，不能因已有较小的同型单元而漏掉较大的组合。
 * @param {object} throwUnit 甩牌单元
 * @param {Array<object>} defenseUnits 防客单元集合
 * @returns {boolean} true = 防守可压（甩牌不成立）
 */
function unitCovered(throwUnit, defenseUnits) {
  return defenseUnits.some((u) => {
    if (u.strength <= throwUnit.strength) return false;
    if (throwUnit.type === 'single') return true;
    if (throwUnit.type === 'pair') return u.type === 'pair' || u.type === 'tractor';
    return u.type === 'tractor' && u.size >= throwUnit.size;
  });
}

/**
 * 甩牌成立性校验。
 * @param {object} state GameState（PLAYING、players 手牌可见性=全可见，单机 AI 与校验共用引擎真值）
 * @param {object} combo 已解析的甩牌组合（parseCombo 产物，type='throw'）
 * @param {number} leaderIdx 领出者
 * @param {object} cfg
 * @returns {{ok: boolean, reason?: string, errorCode?: string, meta?: object}}
 *   meta: { failUnit, coverBy, replacement?, penaltyPoints? }
 */
function validateThrow(state, combo, leaderIdx, cfg) {
  const domain = combo.suit; // 'TRUMP' 或花色
  const opponents = state.players.map((p, i) => ({
    idx: i,
    units: i === leaderIdx ? [] : maxUnitsOfHand(p.hand, domain, state.trumpInfo, cfg)
  })).filter((p) => p.idx !== leaderIdx);
  // 先找被压住的最小单张，再找最小对子/拖拉机，保持原单元完整。
  const unitsAsc = combo.units.slice().sort((a, b) => (a.size - b.size) || (a.strength - b.strength));
  for (const u of unitsAsc) {
    for (const opponent of opponents) {
      if (unitCovered(u, opponent.units)) {
        const oi = opponent.idx;
        const byName = `第${oi + 1}位玩家`;
        if (cfg.throwPenalty === 'smallest' || cfg.throwPenalty === 'penalty_smallest') {
          const replacement = u.cards.slice();
          const shownCards = replacement.map((c) => c.isJoker
            ? (c.rank === 'BJ' ? '大王' : '小王')
            : `${SUIT_SYMBOLS[c.suit]}${c.rank}`).join(' ');
          const isPenalty = cfg.throwPenalty === 'penalty_smallest';
          const penaltyPoints = isPenalty ? combo.n * 10 : 0;
          return result(false,
            `甩牌失败：改出 ${shownCards}，其余收回${penaltyPoints ? `，罚 ${penaltyPoints} 分` : ''}`, 'E102', {
            failUnit: u,
            coverBy: oi,
            replacement,
            // penalty_smallest：罚 10 分/张（对方阵营），由状态机出牌时记入 penaltyPoints
            penaltyPoints
          });
        }
        return result(false, `甩牌不成立（${byName}有更大的牌可压）`, 'E102', { failUnit: u, coverBy: oi });
      }
    }
  }
  return result(true);
}

module.exports = { validateThrow, maxUnitsOfHand, unitCovered };

});
__def("engine/trick", function (exports, __require, module) {
/**
 * engine/trick.js —— 墩结算：争胜资格 / 逐家比较 / 赢墩 / 分牌收集。
 *
 * 争胜资格：
 *   1. 有效将吃的主牌 > 一切副牌；主牌之间按主牌序比；
 *      双将吃（两家皆有效毙甩牌）按领出结构对齐：对子槽比主对对头、
 *      单张槽逐张比强度（多余主对拆两张计），全同先出为大（R13）；
 *   2. 同为领出花色：按领出结构比较（拖头/对/甩逐单元）；
 *   3. 后压过者胜（逐家滚动比较，最终最大者赢墩）；
 *   4. 垫牌（缺门非主 / 主牌结构不对应 / 非领出花色）永远不争胜。
 */

'use strict';

const { parseCombo, canBeat, pointsOf, domainOf, strengthInDomain } = __require('engine/combo');
const { pointValue, cardKey } = __require('engine/card');
const { isEffectiveTrumpFollow } = __require('engine/follow');

/**
 * 计算一次跟牌的争胜资格与比较组合。
 * @param {object} play PlayRecord（playerIdx/cards/combo/isDiscard/isEffectiveTrump）
 * @param {object} leadCombo
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {{contending: boolean, combo: object|null, kind: 'lead'|'trump'|'follow'|'discard'}}
 */
function playContendInfo(play, leadCombo, trumpInfo, cfg) {
  if (play.playerIdx === leadCombo.leadPlayerIdx) {
    return { contending: true, combo: play.combo, kind: 'lead' };
  }
  // 八张同点甩牌：跟牌唯有「更大的八张同点」争胜，其余（含主牌对子/将吃）一律垫牌
  if (leadCombo.type === 'eight') {
    const combo = parseCombo(play.cards, trumpInfo, cfg);
    if (combo && combo.type === 'eight' && combo.strength > leadCombo.strength) {
      return { contending: true, combo, kind: 'follow' };
    }
    return { contending: false, combo, kind: 'discard' };
  }
  const combo = parseCombo(play.cards, trumpInfo, cfg);
  if (!combo) return { contending: false, combo: null, kind: 'discard' };
  // 全主牌且领出非主 → 有效将吃判定重算（不信任序列化标志）
  const allTrump = play.cards.every((c) => domainOf(c, trumpInfo) === 'TRUMP');
  if (allTrump && !leadCombo.isTrump) {
    if (isEffectiveTrumpFollow(leadCombo, play.cards, trumpInfo, cfg)) {
      return { contending: true, combo, kind: 'trump' };
    }
    return { contending: false, combo: null, kind: 'discard' };
  }
  // 同为领出域副牌 → 正常争胜比较
  if (combo.suit === leadCombo.suit && !leadCombo.isTrump) {
    return { contending: true, combo, kind: 'follow' };
  }
  // 领出是主牌域：跟牌全主才争胜
  if (leadCombo.isTrump && allTrump) {
    return { contending: true, combo, kind: 'follow' };
  }
  return { contending: false, combo: null, kind: 'discard' };
}

/**
 * 判定 challenger 是否压过 incumbent。
 * @param {object} chInc playContendInfo(挑战者)
 * @param {object} incInc playContendInfo(当前最大者)
 * @param {object} leadCombo
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {boolean}
 */
function beats(chInc, incInc, leadCombo, trumpInfo, cfg) {
  // 八张同点甩：比八甩序（级牌八张最高，其余按点数），严格更大才压过
  if (leadCombo.type === 'eight') {
    return chInc.combo.strength > incInc.combo.strength;
  }
  // 副牌 vs 主牌（将吃）：主赢
  if (chInc.kind === 'trump' && incInc.kind !== 'trump') return true;
  if (chInc.kind !== 'trump' && incInc.kind === 'trump') return false;
  // 双将吃（甩牌领出、两家缺门皆有效毙）：按领出结构对齐比大小——领出的每个
  // 对子槽比双方主对对头（降序取前 L 个，L=领出对子数），余牌无论是否成对、
  // 逐张强度降序比单张槽（多余主对拆计两张）；首个分差定胜负，全同 → 先出为大（R13）。
  // 两家毙牌形状可不同（主对+主单 vs 全主单），canBeat 的形状对齐比不齐，须按槽位对齐。
  if (chInc.kind === 'trump' && incInc.kind === 'trump' && leadCombo.type === 'throw') {
    const L = leadCombo.units.filter((u) => u.type === 'pair').length;
    const profile = (combo) => {
      const byKey = new Map();
      combo.cards.forEach((c) => {
        const k = cardKey(c);
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(c);
      });
      const heads = [];
      const rest = [];
      byKey.forEach((cs) => {
        const s = strengthInDomain(cs[0], trumpInfo);
        while (cs.length >= 2) {
          heads.push(s);
          cs.splice(0, 2);
        }
        cs.forEach(() => rest.push(s));
      });
      heads.sort((a, b) => b - a);
      const slots = heads.slice(0, L);
      for (let i = L; i < heads.length; i++) {
        rest.push(heads[i], heads[i]); // 多余主对拆两张计
      }
      rest.sort((a, b) => b - a);
      return slots.concat(rest);
    };
    const ch = profile(chInc.combo);
    const inc = profile(incInc.combo);
    for (let i = 0; i < ch.length; i++) {
      if (ch[i] !== inc[i]) return ch[i] > inc[i];
    }
    return false; // 全同 → 先出为大
  }
  // 同类：组合比较（canBeat 语义=结构压过；tie 时返回 false → 先出为大）
  if (leadCombo.type === 'single' || leadCombo.type === 'pair' || leadCombo.type === 'tractor') {
    return canBeat(incInc.combo, chInc.combo);
  }
  // 甩牌：逐单元压过
  return canBeat(incInc.combo, chInc.combo);
}

/**
 * 墩结算。
 * @param {object} trick TrickData（plays 已含 4 家）
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {{winnerIdx: number, points: number, detail: Array}}
 */
function resolveTrick(trick, trumpInfo, cfg) {
  const leadCombo = trick.leadCombo;
  const infos = trick.plays.map((p) => playContendInfo(p, leadCombo, trumpInfo, cfg));
  let bestIdx = 0;
  for (let i = 1; i < trick.plays.length; i++) {
    const ch = infos[i];
    if (!ch.contending) continue;
    const inc = infos[bestIdx];
    if (beats(ch, inc, leadCombo, trumpInfo, cfg)) bestIdx = i;
  }
  const points = trick.plays.reduce(
    (s, p) => s + p.cards.reduce((x, c) => x + pointValue(c, cfg), 0), 0
  );
  trick.winnerIdx = trick.plays[bestIdx].playerIdx;
  trick.points = points;
  return {
    winnerIdx: trick.winnerIdx,
    points,
    detail: infos.map((info, i) => ({
      playerIdx: trick.plays[i].playerIdx,
      kind: info.kind,
      contending: info.contending
    }))
  };
}

/**
 * 最后一墩牌型（R10 按牌型加倍抠底用）。
 * @param {object} lastTrick
 * @param {object} trumpInfo
 * @param {object} cfg
 * @returns {string} single|pair|tractor|throw（取赢家牌型；甩牌取最大单元）
 */
function lastTrickShape(lastTrick, trumpInfo, cfg) {
  const leadCombo = lastTrick.leadCombo;
  if (leadCombo.type !== 'throw') return leadCombo.type;
  // 甩牌取最大单元牌型
  const biggest = leadCombo.units.reduce((m, u) => (u.size > m.size ? u : m), leadCombo.units[0]);
  return biggest.type;
}

module.exports = { resolveTrick, playContendInfo, beats, lastTrickShape };

});
__def("engine/trump", function (exports, __require, module) {
/**
 * engine/trump.js —— 主牌域构建（有主 / 无主局）。
 *
 * TrumpInfo 是 (trumpSuit, levelRank, cfg) 的纯函数：序列化时只需存三元组，
 * 反序列化时重建（core/state.js 依赖此特性）。
 *
 * 主牌大小（有主局，主花色 S、级牌 X）：
 *   大王 > 小王 > S-X > 副X（三门同级，先出为大 R13）> S-A > S-K > … > S-3
 * 无主局（R8）：仅 大王 > 小王 > 8 张级牌（四门同级，先出为大）。
 *
 * 主牌逻辑序（供拖拉机相邻判定，step 越小越大）：
 *   有主：BJ=0, RJ=1, 主X=2, 副X=3(tie), 主A=4, 主K=5, …
 *   无主：BJ=0, RJ=1, 级X=2(tie)
 */

'use strict';

const { cardKey, rankValue, SUITS } = __require('engine/card');

/** 主牌强度值（越大越强；副级牌 970 三门同级 → R13 先出为大） */
const TRUMP_STRENGTH = {
  BJ: 1000,
  RJ: 990,
  TRUMP_SUIT_RANK: 980,
  OFF_SUIT_RANK: 970
};

/**
 * 构建主牌域信息。
 * @param {string|null} trumpSuit 主花色；null = 无主局
 * @param {string} levelRank 本局级牌（打几）
 * @param {object} cfg RuleConfig
 * @returns {{levelRank: string, trumpSuit: string|null, isNoTrump: boolean,
 *           trumpIds: Set<string>, order: Array<object>, offRankStep: number}}
 */
function buildTrumpInfo(trumpSuit, levelRank, cfg) {
  const isNoTrump = trumpSuit === null || trumpSuit === undefined;
  if (!isNoTrump && !SUITS.includes(trumpSuit)) {
    throw new Error(`非法主花色：${trumpSuit}`);
  }
  const level = typeof levelRank === 'number' ? String(levelRank) : levelRank;

  /** @type {Set<string>} 主牌 cardKey 集合（大小王 + 全部级牌 + 主花色整门） */
  const trumpIds = new Set();
  /** @type {Array<{step:number,key:string,suit:string,rank:string,tie:boolean}>} 降序逻辑序 */
  const order = [];

  // 大小王
  trumpIds.add('JOKER-BJ');
  trumpIds.add('JOKER-RJ');
  order.push({ step: 0, key: 'JOKER-BJ', suit: 'JOKER', rank: 'BJ', tie: false });
  order.push({ step: 1, key: 'JOKER-RJ', suit: 'JOKER', rank: 'RJ', tie: false });

  let offRankStep;
  if (isNoTrump) {
    // 无主局：4 门级牌同级（8 张），step=2
    offRankStep = 2;
    SUITS.forEach((s) => trumpIds.add(`${s}-${level}`));
    order.push({ step: 2, key: `OFF-${level}`, suit: 'OFF', rank: level, tie: true });
  } else {
    // 有主局：主花色级牌 > 副级牌（3 门同级 tie）
    trumpIds.add(`${trumpSuit}-${level}`);
    order.push({ step: 2, key: `${trumpSuit}-${level}`, suit: trumpSuit, rank: level, tie: false });
    offRankStep = 3;
    SUITS.filter((s) => s !== trumpSuit).forEach((s) => trumpIds.add(`${s}-${level}`));
    order.push({ step: 3, key: `OFF-${level}`, suit: 'OFF', rank: level, tie: true });
    // 主花色 A~3（跳过级牌）
    for (let v = 14; v >= 2; v--) {
      const r = Object.keys({ 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1, J: 1, Q: 1, K: 1, A: 1 })
        .find((k) => rankValue(k) === v);
      if (r === level) continue;
      trumpIds.add(`${trumpSuit}-${r}`);
      order.push({ step: 4 + (14 - v), key: `${trumpSuit}-${r}`, suit: trumpSuit, rank: r, tie: false });
    }
  }

  return {
    levelRank: level,
    trumpSuit: isNoTrump ? null : trumpSuit,
    isNoTrump,
    trumpIds,
    order,
    offRankStep
  };
}

/**
 * 牌在不在主牌集合里（trumpIds：大小王 + 全部级牌 + 主花色整门；王另判）。
 * 直接比花色和点数，不为每张牌拼 cardKey 字符串——这是引擎里调用最多的判断之一。
 * 点数不是字符串时（个别夹具给数字）退回原来的字符串查法，结果不变。
 * @param {{suit:string,rank:string}} card
 * @param {object} trumpInfo
 * @returns {boolean}
 */
function inTrumpIds(card, trumpInfo) {
  if (card.suit === trumpInfo.trumpSuit || card.rank === trumpInfo.levelRank) return true;
  return typeof card.rank !== 'string' && trumpInfo.trumpIds.has(cardKey(card));
}

/**
 * 主牌强度值（非主牌返回 -1）。
 * @param {{suit:string,rank:string,isJoker:boolean}} card
 * @param {object} trumpInfo
 * @returns {number}
 */
function trumpStrength(card, trumpInfo) {
  if (!trumpInfo) return -1;
  if (card.isJoker) {
    return card.rank === 'BJ' ? TRUMP_STRENGTH.BJ : TRUMP_STRENGTH.RJ;
  }
  if (!inTrumpIds(card, trumpInfo)) return -1;
  if (trumpInfo.isNoTrump) return TRUMP_STRENGTH.OFF_SUIT_RANK;
  if (card.suit === trumpInfo.trumpSuit) {
    if (card.rank === trumpInfo.levelRank) return TRUMP_STRENGTH.TRUMP_SUIT_RANK;
    return 900 + rankValue(card.rank);
  }
  return TRUMP_STRENGTH.OFF_SUIT_RANK; // 副级牌
}

/**
 * 主牌域逻辑 step（越小越大；非主牌返回 -1）。
 * 副级牌多门共享同一 step（tie），相邻判定见 combo.pairAdjacent。
 * @param {{suit:string,rank:string,isJoker:boolean}} card
 * @param {object} trumpInfo
 * @returns {number}
 */
function trumpStep(card, trumpInfo) {
  if (!trumpInfo) return -1;
  if (card.isJoker) return card.rank === 'BJ' ? 0 : 1;
  if (card.isJoker) return -1;
  if (!inTrumpIds(card, trumpInfo)) return -1;
  if (!trumpInfo.isNoTrump && card.suit === trumpInfo.trumpSuit) {
    if (card.rank === trumpInfo.levelRank) return 2;
    return 4 + (14 - rankValue(card.rank));
  }
  return trumpInfo.offRankStep; // 副级牌（有主 3 / 无主 2）
}

/**
 * 是否副级牌（tie 域，多门同级）。
 * @param {{suit:string,rank:string,isJoker:boolean}} card
 * @param {object} trumpInfo
 * @returns {boolean}
 */
function isOffRankCard(card, trumpInfo) {
  return trumpStep(card, trumpInfo) === trumpInfo.offRankStep && !card.isJoker;
}

module.exports = { buildTrumpInfo, trumpStrength, trumpStep, isOffRankCard, inTrumpIds, TRUMP_STRENGTH };

});
__def("engine/validate", function (exports, __require, module) {
/**
 * engine/validate.js —— 出牌校验总入口 + 合法出牌集合枚举。
 *
 * validatePlay：AI 与真人共用的唯一合法性真值（AI 铁律二次校验点）。
 * legalMoves：当前玩家全部（代表性）合法出牌组合；每个候选均经 validatePlay
 *             过滤后返回，保证集合内 100% 合法（reject 模式下甩牌不合法组合不出现）。
 */

'use strict';

const { parseCombo, domainOf, decomposeDomain, isPair, pairAdjacent, pointsOf, findEightOfKind, strengthInDomain } = __require('engine/combo');
const { cardKey, pointValue } = __require('engine/card');
const { validateThrow } = __require('engine/throw');
const { validateFollow, leadDomainCounts, countAllPairs: pairCount } = __require('engine/follow');
const { result } = __require('engine/errors');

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

});
__def("core/actions", function (exports, __require, module) {
/**
 * core/actions.js —— Action 类型常量 + 工厂函数（状态机唯一输入）。
 */

'use strict';

const ACTION_TYPES = {
  START_GAME: 'START_GAME',       // 开始整轮（建初始局）
  DEAL: 'DEAL',                   // 一次性完成发牌 → BIDDING
  BID: 'BID',                     // 亮主/反主（playerIdx + cards）
  PASS_BID: 'PASS_BID',           // 放弃亮主（playerIdx）
  FLIP_BOTTOM: 'FLIP_BOTTOM',     // 翻底定主（无人亮主 R20）
  BURY: 'BURY',                   // 埋底（庄家 cards）
  PLAY: 'PLAY',                   // 出牌（playerIdx + cards）
  NEXT_ROUND: 'NEXT_ROUND',       // 下一局（SCORING → INIT_DEAL/GAME_OVER）
  RESUME: 'RESUME'                // 恢复存档（payload=serialized state）
};

/**
 * 工厂：亮主。
 * @param {number} playerIdx
 * @param {Array<object>} cards
 */
function bidAction(playerIdx, cards_) {
  return { type: ACTION_TYPES.BID, playerIdx, cards: cards_, ts: Date.now() };
}

/**
 * 工厂：放弃亮主。
 * @param {number} playerIdx
 */
function passBidAction(playerIdx) {
  return { type: ACTION_TYPES.PASS_BID, playerIdx, ts: Date.now() };
}

/**
 * 工厂：翻底定主。
 */
function flipBottomAction() {
  return { type: ACTION_TYPES.FLIP_BOTTOM, ts: Date.now() };
}

/**
 * 工厂：埋底。
 * @param {number} playerIdx
 * @param {Array<object>} cards
 */
function buryAction(playerIdx, cards_) {
  return { type: ACTION_TYPES.BURY, playerIdx, cards: cards_, ts: Date.now() };
}

/**
 * 工厂：出牌。
 * @param {number} playerIdx
 * @param {Array<object>} cards
 */
function playAction(playerIdx, cards_) {
  return { type: ACTION_TYPES.PLAY, playerIdx, cards: cards_, ts: Date.now() };
}

/**
 * 工厂：下一局。
 */
function nextRoundAction() {
  return { type: ACTION_TYPES.NEXT_ROUND, ts: Date.now() };
}

/**
 * 工厂：恢复存档。
 * @param {object} savedState
 */
function resumeAction(savedState) {
  return { type: ACTION_TYPES.RESUME, payload: savedState, ts: Date.now() };
}

module.exports = { ACTION_TYPES, bidAction, passBidAction, flipBottomAction, buryAction, playAction, nextRoundAction, resumeAction };

});
__def("core/dealer-ai-loop", function (exports, __require, module) {
/**
 * core/dealer-ai-loop.js —— 对局循环驱动器（纯逻辑）。
 *
 * 职责（架构 §2.2）：驱动非真人行动——
 *   BIDDING：为每个 AI 询问亮/反主决策；无人亮主时执行 R20 翻底定主；
 *   BURYING：庄家 AI 埋底；
 *   PLAYING：AI 轮流出牌。
 *
 * 由 GameService.tick() 调用 stepAI(state)；每 tick 至多推进一个 AI 动作，
 * 节奏（R23 setTimeout）由 Presenter 控制。
 */

'use strict';

const { transition, enterBurying } = __require('core/statemachine');
const { Logger } = __require('core/logger');
const { createRng } = __require('utils/random');
const { RuleError } = __require('engine/errors');
const { legalMoves, validatePlay } = __require('engine/validate');

/**
 * 单步 AI 推进。
 * @param {object} state 当前状态（会被 transition 产出新状态）
 * @param {object} ai AIStrategy 实例
 * @param {object} [rng]
 * @returns {{state: object, acted: boolean, what: string|null, fallback?: string}}
 *   acted=false 表示当前无 AI 行动需求（等待真人）；
 *   fallback 非空表示这一手 AI 出错、由兜底代出（值是出错原因）
 */
function stepAI(state, ai, rng) {
  const rand = rng || createRng();
  // 三打一：庄家 AI 选主花色
  if (state.phase === 'CHOOSE_TRUMP') {
    const dealer = state.players[state.dealerIdx];
    if (dealer.isHuman) return { state, acted: false, what: null };
    const suit = ai.decideTrumpSuit ? ai.decideTrumpSuit(state, state.dealerIdx) : 'S';
    const action = { type: 'CHOOSE_TRUMP', playerIdx: state.dealerIdx, suit, ts: Date.now() };
    const next = transition(state, action);
    return { state: next, acted: true, action, what: `CHOOSE_TRUMP:${suit}` };
  }
  // BIDDING：三打一 → 报分竞价
  if (state.phase === 'BIDDING' && state.config.gameMode === 'san_da_yi') {
    return stepSanDaYiBid(state, ai, rand);
  }
  // BIDDING：轮询 AI 亮主（升级模式）
  if (state.phase === 'BIDDING') {
    for (let i = 0; i < 4; i++) {
      const p = state.players[i];
      if (p.isHuman) continue;
      const decided = state.bids.some((b) => b.playerIdx === i) || (state.passedBidders || []).includes(i);
      if (decided) continue;
      const opts = aiBidOptions(state, i);
      const decision = opts.length ? ai.decideBid(state, i, opts, rand) : null;
      if (decision) {
        const next = transition(state, { type: 'BID', playerIdx: i, cards: decision.cards, ts: Date.now() });
        return { state: next, acted: true, what: `BID:${i}` };
      }
      // 不亮 → 放弃表态（全员放弃且无人亮 → 真人是否表态由 Presenter 判断；
      // stepAI 语义：AI 全放弃且无人亮主时交还 acted=false 等真人，或翻底）
      const action = { type: 'PASS_BID', playerIdx: i, ts: Date.now() };
      const next = transition(state, action);
      // 放弃后若全员已表态且有亮主 → PASS_BID 内部自动进入 BURYING
      return { state: next, acted: true, action, what: `PASS_BID:${i}` };
    }
    // 全部 AI 已表态：若真人也未亮且无人亮主 → 翻底定主（R20）
    const humanDecided = state.bids.some((b) => b.playerIdx === 0) || (state.passedBidders || []).includes(0);
    if (state.bids.length === 0 && !humanDecided) {
      // 真人尚未表态：仅当真人也放弃后翻底——由 Presenter 在真人 pass 后触发；
      // 压测循环（runRoundToScoring）直接翻底
      return { state, acted: false, what: null };
    }
    if (state.bids.length === 0) {
      const next = transition(state, { type: 'FLIP_BOTTOM', rng: rand, ts: Date.now() });
      return { state: next, acted: true, what: 'FLIP_BOTTOM' };
    }
    return { state: finishBidding(state), acted: true, what: 'TO_BURY' };
  }
  // BURYING：AI 庄家埋底
  if (state.phase === 'BURYING') {
    const dealer = state.players[state.dealerIdx];
    if (dealer.isHuman) {
      return { state, acted: false, what: null };
    }
    const cards = ai.decideBury(state, state.dealerIdx, rand);
    const action = { type: 'BURY', playerIdx: state.dealerIdx, cards, ts: Date.now() };
    const next = transition(state, action);
    return { state: next, acted: true, action, what: `BURY:${state.dealerIdx}` };
  }
  // PLAYING：AI 出牌
  if (state.phase === 'PLAYING') {
    const cur = state.players[state.turnIdx];
    if (cur.isHuman) {
      return { state, acted: false, what: null };
    }
    const picked = aiPlay(state, ai, state.turnIdx, rand);
    const action = { type: 'PLAY', playerIdx: state.turnIdx, cards: picked.cards, ts: Date.now() };
    const next = transition(state, action);
    return { state: next, acted: true, action, what: `PLAY:${state.turnIdx}`, fallback: picked.fallback };
  }
  return { state, acted: false, what: null };
}

/**
 * AI 出牌 + 兜底。策略抛异常、或给出的牌不合法时，改出第一个合法牌——
 * 出错也不能让牌局停在 AI 的回合上（铁律：实际出手必过 validatePlay）。
 * @param {object} state
 * @param {object} ai AIStrategy 实例
 * @param {number} playerIdx
 * @param {object} rand
 * @returns {{cards: Array<object>, fallback?: string}} fallback 为空表示用的是 AI 自己的选择
 */
function aiPlay(state, ai, playerIdx, rand) {
  try {
    const cards = ai.decidePlay(state, playerIdx, rand);
    const check = validatePlay(state, playerIdx, cards);
    if (check.ok) return { cards };
    return playFallback(state, playerIdx, `AI 选择不合法：${check.reason}`);
  } catch (e) {
    return playFallback(state, playerIdx, `AI 出牌异常：${e && e.message}`);
  }
}

/**
 * 兜底出牌：第一个合法牌。连合法牌都没有说明状态已损坏，照旧抛规则错误。
 */
function playFallback(state, playerIdx, reason) {
  const moves = legalMoves(state, playerIdx);
  if (!moves.length) throw new RuleError('E101', `玩家 ${playerIdx} 无合法出牌，AI 兜底失败`);
  return { cards: moves[0], fallback: reason };
}

/**
 * 三打一 BIDDING 推进：当前 turnIdx 为 AI 时报分或 pass。
 * 顺位轮转由状态机维护；真人回合返回 acted=false 等待。
 */
function stepSanDaYiBid(state, ai, rand) {
  const cur = state.turnIdx;
  const p = state.players[cur];
  if (p.isHuman) return { state, acted: false, what: null };
  const { scoreBidOptions } = __require('engine/bid');
  const opts = scoreBidOptions(state, cur, state.config);
  const decision = ai.decideScoreBid ? ai.decideScoreBid(state, cur, opts, rand) : null;
  if (decision) {
    const action = { type: 'SCORE_BID', playerIdx: cur, score: decision, ts: Date.now() };
    const next = transition(state, action);
    return { state: next, acted: true, action, what: `SCORE_BID:${cur}:${decision}` };
  }
  const action = { type: 'PASS_BID', playerIdx: cur, ts: Date.now() };
  const next = transition(state, action);
  return { state: next, acted: true, action, what: `PASS_BID:${cur}` };
}

/**
 * 亮主后进入 BURYING（状态机 BID/FLIP_BOTTOM 已内置 enterBurying；此处兜底旧状态）。
 * @param {object} state
 */
function finishBidding(state) {
  if (state.phase === 'BIDDING' && state.trumpInfo) {
    try {
      return enterBurying(Object.assign({}, state));
    } catch (e) {
      return state;
    }
  }
  return state;
}

/**
 * AI 的亮主可选项。
 * @param {object} state
 * @param {number} playerIdx
 * @returns {Array<object>} BidOption[] {type, cards, trumpSuit, isNoTrump, priority}
 */
function aiBidOptions(state, playerIdx) {
  const { classifyBidCards, bidPriority } = __require('engine/bid');
  const hand = state.players[playerIdx].hand;
  const level = state.levels[`team${state.players[playerIdx].team}`];
  const cfg = state.config;
  const opts = [];
  // 单级牌 / 对级牌 / 对王候选
  const byKey = new Map();
  hand.forEach((c) => {
    const k = `${c.suit}-${c.rank}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(c);
  });
  byKey.forEach((list) => {
    if (list.length >= 2) {
      const cls = classifyBidCards([list[0], list[1]], level, cfg);
      if (cls) opts.push({ type: cls.type, cards: [list[0], list[1]], trumpSuit: cls.trumpSuit, isNoTrump: cls.isNoTrump });
    }
  });
  hand.forEach((c) => {
    const cls = classifyBidCards([c], level, cfg);
    if (cls) opts.push({ type: cls.type, cards: [c], trumpSuit: cls.trumpSuit, isNoTrump: cls.isNoTrump });
  });
  // 过滤被现有更高优先级压制的
  const cur = state.bids.reduce((m, b) => Math.max(m, bidPriority(b.type)), 0);
  return opts.filter((o) => bidPriority(o.type) > cur);
}

/**
 * 完整跑完一局到 SCORING（压测/测试用，跳过节奏等待；真人位由 AI 代打）。
 * @param {object} state0 初始状态（INIT_DEAL）
 * @param {object} ai AIStrategy
 * @param {object} [rng]
 * @param {object} [logger]
 * @returns {{state: object, steps: number, illegalCount: number}}
 */
function runRoundToScoring(state0, ai, rng, logger) {
  const rand = rng || createRng();
  const log = logger || new Logger();
  let state = state0;
  let steps = 0;
  let illegalCount = 0;
  const MAX_STEPS = 5000;
  // 发牌
  state = transition(state, { type: 'DEAL', rng: rand });
  log.log('DEAL', { roundNo: state.roundNo });
  steps++;
  while (state.phase !== 'SCORING' && state.phase !== 'GAME_OVER' && steps < MAX_STEPS) {
    try {
      if (state.phase === 'BIDDING' && state.config.gameMode === 'san_da_yi') {
        // 三打一报分（真人代理：AI 决策）
        const cur = state.turnIdx;
        const { scoreBidOptions } = __require('engine/bid');
        const opts = scoreBidOptions(state, cur, state.config);
        const decision = ai.decideScoreBid ? ai.decideScoreBid(state, cur, opts, rand) : null;
        if (decision) {
          state = transition(state, { type: 'SCORE_BID', playerIdx: cur, score: decision, ts: Date.now() });
        } else {
          state = transition(state, { type: 'PASS_BID', playerIdx: cur, ts: Date.now() });
        }
        steps++;
        continue;
      }
      if (state.phase === 'CHOOSE_TRUMP') {
        // AI 庄家选主（压测循环，真人代理）
        const suit = ai.decideTrumpSuit ? ai.decideTrumpSuit(state, state.dealerIdx) : 'S';
        state = transition(state, { type: 'CHOOSE_TRUMP', playerIdx: state.dealerIdx, suit, ts: Date.now() });
        steps++;
        continue;
      }
      if (state.phase === 'INIT_DEAL') {
        // 三打一重发（全员不报 redeal 回到 INIT_DEAL）
        state = transition(state, { type: 'DEAL', rng: rand });
        log.log('DEAL', { roundNo: state.roundNo, redeal: true });
        steps++;
        continue;
      }
      if (state.phase === 'BIDDING') {
        // 逐玩家表态（AI 决策 + 真人代理：有高优先级亮则亮，否则 PASS）
        const decided = (i) => state.bids.some((b) => b.playerIdx === i) || (state.passedBidders || []).includes(i);
        let advanced = false;
        for (let i = 0; i < 4 && !advanced; i++) {
          if (decided(i)) continue;
          const opts = aiBidOptions(state, i);
          const decision = opts.length ? ai.decideBid(state, i, opts, rand) : null;
          if (decision) {
            state = transition(state, { type: 'BID', playerIdx: i, cards: decision.cards, ts: Date.now() });
          } else {
            state = transition(state, { type: 'PASS_BID', playerIdx: i, ts: Date.now() });
          }
          steps++;
          advanced = true;
        }
        if (advanced) continue;
        // 全员已表态：无人亮 → 翻底；有亮 → PASS_BID 已自动进 BURYING
        if (state.bids.length === 0) {
          state = transition(state, { type: 'FLIP_BOTTOM', rng: rand, ts: Date.now() });
          steps++;
        } else {
          state = finishBidding(state);
        }
        steps++;
        continue;
      }
      if (state.phase === 'BURYING') {
        // 庄家手牌已在 enterBurying 并底（33 张）
        const buryCards = ai.decideBury(state, state.dealerIdx, rand);
        state = transition(state, { type: 'BURY', playerIdx: state.dealerIdx, cards: buryCards, ts: Date.now() });
        steps++;
        continue;
      }
      if (state.phase === 'PLAYING') {
        // 真人位由 AI 代打（压测语义：全部走 legalMoves→validatePlay 铁律）
        const cards = ai.decidePlay(state, state.turnIdx, rand);
        state = transition(state, { type: 'PLAY', playerIdx: state.turnIdx, cards, ts: Date.now() });
        steps++;
        continue;
      }
      break;
    } catch (e) {
      illegalCount++;
      log.log('ILLEGAL', { step: steps, phase: state.phase, turn: state.turnIdx, err: e.message });
      throw e;
    }
  }
  return { state, steps, illegalCount };
}

module.exports = { stepAI, aiBidOptions, finishBidding, runRoundToScoring, aiPlay };

});
__def("core/logger", function (exports, __require, module) {
/**
 * core/logger.js —— 事件日志（复盘 F-18 与调试用，纯逻辑）。
 */

'use strict';

/**
 * 环形日志（容量限制防内存膨胀）。
 */
class Logger {
  /**
   * @param {number} [capacity=2000]
   */
  constructor(capacity) {
    this.capacity = capacity || 2000;
    /** @type {Array<object>} */
    this.entries = [];
  }

  /**
   * 追加日志。
   * @param {string} type 事件类型（action type / 'SYS'）
   * @param {object} data 摘要数据（小对象）
   */
  log(type, data) {
    this.entries.push({ ts: Date.now(), type, data: data || {} });
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
  }

  /**
   * 查询。
   * @param {object} [filter] {type?, playerIdx?}
   * @returns {Array<object>}
   */
  query(filter) {
    const f = filter || {};
    return this.entries.filter((e) => {
      if (f.type && e.type !== f.type) return false;
      if (f.playerIdx !== undefined && e.data.playerIdx !== f.playerIdx) return false;
      return true;
    });
  }

  /**
   * 导出（序列化）。
   * @returns {Array<object>}
   */
  export() {
    return this.entries.slice();
  }

  /**
   * 清空。
   */
  clear() {
    this.entries = [];
  }
}

module.exports = { Logger };

});
__def("core/state", function (exports, __require, module) {
/**
 * core/state.js —— GameState 创建 / clone / 序列化与反序列化（断线续玩 F-09）。
 *
 * GameState 全量可序列化：JSON.stringify 后可完整恢复。
 * 序列化特殊处理（§8.8）：
 *   - trumpInfo：trumpIds(Set) → 数组；order 含 Card 引用 → 存三元组重建；
 *   - logger 不入 state（服务层独立）。
 */

'use strict';

const { DEFAULT_CONFIG, createConfig } = __require('engine/config');
const { buildDeck, shuffle, dealInitial } = __require('engine/deck');
const { buildTrumpInfo } = __require('engine/trump');
const { createRng } = __require('utils/random');
const { RuleError } = __require('engine/errors');

/** 当前结构版本 */
const SCHEMA_VERSION = 1;

/** 默认玩家表（§8.2：0=S 南真人，1=E 东，2=N 北，3=W 西）
 *  team 仅升级模式（2v2）有意义；三打一阵营由 sanDaYiTeams 动态决定（庄 vs 三家） */
const DEFAULT_PLAYERS = [
  { seat: 'S', team: 0, isHuman: true, name: '你' },
  { seat: 'E', team: 1, isHuman: false, name: '三毛玉' },
  { seat: 'N', team: 0, isHuman: false, name: '年狗子' },
  { seat: 'W', team: 1, isHuman: false, name: '鹅燕军' }
];

/**
 * 创建初始状态。
 * @param {object} [config] RuleConfig（缺省 DEFAULT_CONFIG）
 * @param {Array<object>} [players] 4 人（缺省默认表）
 * @param {object} [rng] 随机源（缺省自建）
 * @param {object} [opts] {seed, dealerIdx, levels}
 * @returns {object} GameState
 */
function createInitialState(config, players, rng, opts) {
  const cfg = config || DEFAULT_CONFIG;
  const o = opts || {};
  const rand = rng || createRng(o.seed);
  const state = {
    schemaVersion: SCHEMA_VERSION,
    config: cfg,
    roundNo: 1,
    phase: 'INIT_DEAL',
    players: (players || DEFAULT_PLAYERS).map((p) => ({
      seat: p.seat,
      team: p.team,
      isHuman: p.isHuman,
      name: p.name,
      hand: []
    })),
    turnIdx: o.dealerIdx !== undefined ? o.dealerIdx : 0,
    playOrder: cfg.playDirection === 'clockwise' ? [0, 3, 2, 1] : [0, 1, 2, 3],
    deck: [],
    bottomCards: [],
    bottomRevealed: false,
    bids: [],
    trumpInfo: null,
    dealerIdx: o.dealerIdx !== undefined ? o.dealerIdx : 0,
    bidWinnerIdx: null,
    passedBidders: [],
    bottomMerged: false,
    buryDone: false,
    currentTrick: null,
    completedTricks: [],
    scores: { team0: 0, team1: 0 },
    levels: o.levels || { team0: cfg.rankStart, team1: cfg.rankStart },
    attackTeam: 1,
    lastSettle: null,
    lastDealerIdx: o.dealerIdx !== undefined ? o.dealerIdx : 0,
    seed: rand.seed,
    gameOver: false,
    roundHistory: []
  };
  return state;
}

/**
 * 洗牌并把整副牌放入 deck（发牌动作由 statemachine DEAL 执行）。
 * @param {object} state
 * @param {object} [rng]
 */
function prepareDeck(state, rng) {
  const rand = rng || createRng();
  const base = buildDeck(state.config);
  state.deck = shuffle(base, rand);
  state.seed = rand.seed;
}

/**
 * 执行发牌切分（DEAL action 内部使用）。
 * @param {object} state
 */
function dealHands(state) {
  const { hands, bottom } = dealInitial(state.deck, state.config);
  state.players.forEach((p, i) => {
    p.hand = hands[i];
  });
  state.bottomCards = bottom;
  state.deck = [];
}

/**
 * 浅 clone state（结构共享：reducer 返回新引用，深层字段按需替换）。
 * @param {object} state
 * @returns {object}
 */
function cloneState(state) {
  return Object.assign({}, state, {
    players: state.players.map((p) => Object.assign({}, p, { hand: p.hand.slice() })),
    playOrder: state.playOrder.slice(),
    deck: state.deck.slice(),
    bottomCards: state.bottomCards.slice(),
    bids: state.bids.map((b) => Object.assign({}, b, { cards: b.cards.slice() })),
    passedBidders: (state.passedBidders || []).slice(),
    completedTricks: state.completedTricks.map((t) => cloneTrick(t)),
    currentTrick: state.currentTrick ? cloneTrick(state.currentTrick) : null,
    scores: Object.assign({}, state.scores),
    levels: Object.assign({}, state.levels),
    lastSettle: state.lastSettle ? Object.assign({}, state.lastSettle) : null,
    roundHistory: state.roundHistory.slice(),
    config: state.config
  });
}

/** clone 一墩 */
function cloneTrick(trick) {
  return Object.assign({}, trick, {
    plays: trick.plays.map((p) => Object.assign({}, p, {
      cards: p.cards.slice(),
      combo: p.combo ? Object.assign({}, p.combo) : null
    })),
    leadCombo: Object.assign({}, trick.leadCombo)
  });
}

/**
 * 序列化（JSON 安全）。
 * @param {object} state
 * @returns {object} 可 JSON.stringify 的普通对象
 */
function serializeState(state) {
  const plain = cloneState(state);
  // trumpInfo：Set → 数组；order 重建材料 = (levelRank, trumpSuit, isNoTrump)
  plain.trumpInfo = state.trumpInfo ? {
    levelRank: state.trumpInfo.levelRank,
    trumpSuit: state.trumpInfo.trumpSuit,
    isNoTrump: state.trumpInfo.isNoTrump
  } : null;
  return plain;
}

/**
 * 反序列化（版本兼容检查 E301）。
 * @param {object|string} json
 * @returns {object} GameState（trumpInfo.trumpIds/order 重建）
 * @throws {RuleError} E301 版本过新 / E302 数据损坏
 */
function deserializeState(json) {
  let obj = json;
  if (typeof json === 'string') {
    try {
      obj = JSON.parse(json);
    } catch (e) {
      throw new RuleError('E302', '存档 JSON 解析失败');
    }
  }
  if (!obj || typeof obj !== 'object' || !obj.phase) {
    throw new RuleError('E302', '存档缺少 phase 字段');
  }
  if (obj.schemaVersion > SCHEMA_VERSION) {
    throw new RuleError('E301', `存档版本 ${obj.schemaVersion} 高于当前 ${SCHEMA_VERSION}`);
  }
  const state = Object.assign({}, obj);
  // 重建 trumpInfo
  if (state.trumpInfo && state.trumpInfo.levelRank) {
    const ti = state.trumpInfo;
    state.trumpInfo = buildTrumpInfo(ti.trumpSuit, ti.levelRank, state.config || DEFAULT_CONFIG);
  } else {
    state.trumpInfo = null;
  }
  return state;
}

/**
 * 校验 state 完整可恢复（QA 工具）。
 * @param {object} state
 * @returns {boolean}
 */
function roundTripOk(state) {
  const restored = deserializeState(serializeState(state));
  return restored.phase === state.phase
    && restored.players.length === state.players.length
    && restored.players.every((p, i) => p.hand.length === state.players[i].hand.length)
    && (!state.trumpInfo || (
      restored.trumpInfo.levelRank === state.trumpInfo.levelRank
      && restored.trumpInfo.trumpSuit === state.trumpInfo.trumpSuit
      && restored.trumpInfo.isNoTrump === state.trumpInfo.isNoTrump
    ));
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_PLAYERS,
  createInitialState,
  prepareDeck,
  dealHands,
  cloneState,
  serializeState,
  deserializeState,
  roundTripOk
};

});
__def("core/statemachine", function (exports, __require, module) {
/**
 * core/statemachine.js —— 状态机主体：transition(state, action) → newState。
 *
 * phase 路由（架构 §5.2）：
 *   INIT_DEAL : DEAL → BIDDING
 *   BIDDING   : BID → 定主（首次亮主暂定庄；反主换定主者）
 *               FLIP_BOTTOM → R20 翻底定主 + 随机庄
 *   BURYING   : BURY → PLAYING（庄家领出）
 *   PLAYING   : PLAY → 4 家齐 resolveTrick → 下一墩 / 最后一墩 → SCORING(settleRound)
 *   SCORING   : NEXT_ROUND → INIT_DEAL（新庄/新级数）或 GAME_OVER
 *
 * 纯函数约定：返回新 state（结构共享浅拷贝）；非法 action 抛 RuleError 并返回原 state。
 * 每次成功变更写 logger（由服务层注入 onTransition 回调，保持本模块纯逻辑）。
 */

'use strict';

const { canBid, classifyBidCards, bidPriority, currentPriority, bidWindowOpen, canScoreBid } = __require('engine/bid');
const { validatePlay, validateBury } = __require('engine/validate');
const { parseCombo, domainOf } = __require('engine/combo');
const { isEffectiveTrumpFollow } = __require('engine/follow');
const { resolveTrick } = __require('engine/trick');
const { settleRound } = __require('engine/settle');
const { buildTrumpInfo } = __require('engine/trump');
const { RuleError } = __require('engine/errors');
const { prepareDeck, dealHands, cloneState } = __require('core/state');
const { createRng } = __require('utils/random');

const PHASES = ['INIT_DEAL', 'BIDDING', 'CHOOSE_TRUMP', 'BURYING', 'PLAYING', 'SCORING', 'GAME_OVER'];

/**
 * 出牌顺序下一个座位（R19）。
 * @param {object} state
 * @param {number} idx
 * @returns {number}
 */
function nextSeat(state, idx) {
  const order = state.playOrder;
  const pos = order.indexOf(idx);
  return order[(pos + 1) % order.length];
}

/**
 * 状态机转移（纯函数）。
 * @param {object} state
 * @param {object} action {type, playerIdx?, cards?, payload?, ts?}
 * @returns {object} 新 state（失败时原样返回）
 * @throws {RuleError} 非法 action（E2xx/E1xx）
 */
function transition(state, action) {
  if (!action || !action.type) {
    throw new RuleError('E201', 'action 缺少 type');
  }
  const s = cloneState(state);
  try {
    switch (action.type) {
      case 'DEAL':
        return doDeal(s, action);
      case 'BID':
        return doBid(s, action);
      case 'SCORE_BID':
        return doScoreBid(s, action);
      case 'CHOOSE_TRUMP':
        return doChooseTrump(s, action);
      case 'PASS_BID':
        return doPassBid(s, action);
      case 'FLIP_BOTTOM':
        return doFlipBottom(s, action);
      case 'BURY':
        return doBury(s, action);
      case 'PLAY':
        return doPlay(s, action);
      case 'NEXT_ROUND':
        return doNextRound(s, action);
      default:
        throw new RuleError('E201', `未知 action 类型：${action.type}`);
    }
  } catch (e) {
    if (e instanceof RuleError) throw e;
    throw new RuleError('E203', e.message);
  }
}

/**
 * 校验 action 可否派发（不执行）。
 * @param {object} state
 * @param {object} action
 * @returns {boolean}
 */
function canDispatch(state, action) {
  try {
    transition(state, action);
    return true;
  } catch (e) {
    return false;
  }
}

/* ============================ handlers ============================ */

/** INIT_DEAL → 发牌 → BIDDING */
function doDeal(s, action) {
  if (s.phase !== 'INIT_DEAL') {
    throw new RuleError('E202', `阶段 ${s.phase} 不允许 DEAL`);
  }
  const rng = action && action.rng ? action.rng : createRng(action && action.seed);
  prepareDeck(s, rng);
  dealHands(s);
  s.phase = 'BIDDING';
  if (s.config.gameMode === 'san_da_yi') {
    // 三打一：上局赢家先报（sanDaYiFirstBidder 由上局结算写入；首局/重发从庄家位开始）
    const first = s.sanDaYiFirstBidder !== undefined ? s.sanDaYiFirstBidder : s.dealerIdx;
    s.sanDaYiFirstBidder = first;
    s.turnIdx = first;
    s.scoreBidHighest = null;
    s.contractScore = null;
    s.sanDaYiTeams = null;
  } else {
    s.turnIdx = nextSeat(s, s.dealerIdx); // 亮主窗口从庄家下家开始轮询（任意持牌者可亮）
  }
  return s;
}

/** BIDDING：亮主/反主 */
function doBid(s, action) {
  if (s.phase !== 'BIDDING') {
    throw new RuleError('E202', `阶段 ${s.phase} 不允许 BID`);
  }
  const cfg = s.config;
  const idx = action.playerIdx;
  if (idx === undefined || idx === null || idx < 0 || idx > 3) {
    throw new RuleError('E201', 'BID 缺少 playerIdx');
  }
  if (!bidWindowOpen(s, cfg)) {
    throw new RuleError('E111', '亮主窗口已关闭');
  }
  const r = canBid(s, idx, action.cards, cfg);
  if (!r.ok) {
    throw new RuleError(r.errorCode || 'E109', r.reason);
  }
  const cls = r.meta;
  // 每次有效亮主/反主 → 最终定主者坐庄（最终定主者坐庄，含反主后 dealer 更新）
  s.dealerIdx = idx;
  s.attackTeam = s.players[idx].team === 0 ? 1 : 0;
  s.bids.push({
    playerIdx: idx,
    type: cls.type,
    cards: action.cards.slice(),
    trumpSuit: cls.trumpSuit,
    isNoTrump: cls.isNoTrump,
    ts: action.ts || Date.now()
  });
  s.bidWinnerIdx = idx;
  // 定主（暂定）：更高优先级 BID 仍可反（phase 保持 BIDDING）
  const finalBid = s.bids[s.bids.length - 1];
  s.trumpInfo = buildTrumpInfo(finalBid.trumpSuit, s.levels[`team${s.players[s.dealerIdx].team}`], cfg);
  s.turnIdx = idx;
  // 新更高亮主出现 → 其他人重新获得表态机会（清空 pass）
  s.passedBidders = [];
  return s;
}

/** BIDDING（三打一）：报分加价（SCORE_BID）—— QQ 规则：放弃者出局，其余人可反复加价 */
function doScoreBid(s, action) {
  if (s.phase !== 'BIDDING') {
    throw new RuleError('E202', `阶段 ${s.phase} 不允许 SCORE_BID`);
  }
  if (s.config.gameMode !== 'san_da_yi') {
    throw new RuleError('E202', 'SCORE_BID 仅三打一模式可用');
  }
  const idx = action.playerIdx;
  if (idx === undefined || idx === null || idx < 0 || idx > 3) {
    throw new RuleError('E201', 'SCORE_BID 缺少 playerIdx');
  }
  // 轮转顺位校验：当前应轮到 turnIdx（跳过已 pass 者）
  if (idx !== s.turnIdx) {
    throw new RuleError('E104', `轮到第 ${s.turnIdx + 1} 位报分`);
  }
  const r = canScoreBid(s, idx, action.score, s.config);
  if (!r.ok) {
    throw new RuleError(r.errorCode || 'E113', r.reason);
  }
  s.bids.push({
    playerIdx: idx,
    type: 'score_bid',
    score: action.score,
    cards: [],
    ts: action.ts || Date.now()
  });
  s.scoreBidHighest = { playerIdx: idx, score: action.score };
  // 报满上限 → 直接成交
  if (action.score >= s.config.sanDaYiBidCap) {
    return enterSanDaYiPlay(s);
  }
  // 循环加价：放弃者出局；未放弃者（含已被超过者）轮回来仍可再加。
  // 有资格者 = 未 pass 且不是当前最高报价者
  const eligible = [0, 1, 2, 3].filter((i) =>
    i !== idx && !(s.passedBidders || []).includes(i));
  if (eligible.length === 0) {
    return enterSanDaYiPlay(s); // 其他人全出局 → 成交
  }
  // 轮转到下一位有资格者
  let next = nextSeat(s, idx);
  let guard = 0;
  while (!eligible.includes(next) && guard++ < 4) {
    next = nextSeat(s, next);
  }
  s.turnIdx = next;
  return s;
}

/** 三打一：下一位未放弃叫分者 */
function nextActiveBidder(s, fromIdx) {
  let next = nextSeat(s, fromIdx);
  let guard = 0;
  while ((s.passedBidders || []).includes(next) && guard++ < 4) {
    next = nextSeat(s, next);
  }
  return next;
}

/** BIDDING：放弃亮主（升级模式全员表态后进埋底；三打一 pass 逻辑独立走 sanDaYiPass） */
function doPassBid(s, action) {
  if (s.phase !== 'BIDDING') {
    throw new RuleError('E202', `阶段 ${s.phase} 不允许 PASS_BID`);
  }
  const idx = action.playerIdx;
  if (idx === undefined || idx === null || idx < 0 || idx > 3) {
    throw new RuleError('E201', 'PASS_BID 缺少 playerIdx');
  }
  if (s.config.gameMode === 'san_da_yi') {
    return doPassScoreBid(s, idx);
  }
  if (!s.passedBidders.includes(idx)) {
    s.passedBidders.push(idx);
  }
  // 全员已表态（亮过或放弃）：有亮主 → 埋底；无人亮 → 保持 BIDDING 待 FLIP_BOTTOM（R20）
  const allDecided = s.players.every((p, i) => s.bids.some((b) => b.playerIdx === i) || s.passedBidders.includes(i));
  if (allDecided && s.bids.length > 0) {
    return enterBurying(s);
  }
  return s;
}

/** 三打一：pass（放弃叫分，本局出局）——全员放弃则重发（或 force_lowest 强制打最低分） */
function doPassScoreBid(s, idx) {
  if (!s.passedBidders.includes(idx)) {
    s.passedBidders.push(idx);
  }
  const hasBid = (s.bids || []).some((b) => b.type === 'score_bid');
  if (!hasBid && s.passedBidders.length >= 4) {
    // 全员放弃：redeal = 重发（首报者轮到原首报者的下家）；force_lowest = 首位强制打最低分
    if (s.config.sanDaYiNoBidAction === 'redeal') {
      s.phase = 'INIT_DEAL';
      const first = s.sanDaYiFirstBidder !== undefined ? s.sanDaYiFirstBidder : 0;
      s.sanDaYiFirstBidder = nextSeat(s, first);
      s.turnIdx = s.sanDaYiFirstBidder;
      s.bids = [];
      s.passedBidders = [];
      s.scoreBidHighest = null;
      s.redEalCount = (s.redEalCount || 0) + 1;
      return s;
    }
    const forced = s.sanDaYiFirstBidder !== undefined ? s.sanDaYiFirstBidder : 0;
    s.bids.push({ playerIdx: forced, type: 'score_bid', score: s.config.sanDaYiBidStart, cards: [], ts: Date.now() });
    s.scoreBidHighest = { playerIdx: forced, score: s.config.sanDaYiBidStart };
    return enterSanDaYiPlay(s);
  }
  if (hasBid) {
    // 成交判定：除最高报价者外，其余人全部 pass（循环加价下"叫过"≠出局）
    const highest = s.scoreBidHighest;
    const allOut = [0, 1, 2, 3].every((i) =>
      i === highest.playerIdx || s.passedBidders.includes(i));
    if (allOut) {
      return enterSanDaYiPlay(s);
    }
    // 轮到下一位有资格者（未 pass 且非当前最高者）
    let next = nextSeat(s, idx);
    let guard = 0;
    while (guard++ < 4 && (next === highest.playerIdx || s.passedBidders.includes(next))) {
      next = nextSeat(s, next);
    }
    s.turnIdx = next;
    return s;
  }
  // 无人叫分：轮到下一位未 pass 者
  s.turnIdx = nextActiveBidder(s, idx);
  return s;
}

/** 三打一：竞价成交 → CHOOSE_TRUMP（庄家选主花色，不受手牌限制） */
function enterSanDaYiPlay(s) {
  const cfg = s.config;
  const highest = s.scoreBidHighest;
  if (!highest) {
    throw new RuleError('E203', '三打一成交失败：无最高报价');
  }
  // 庄家 = 最高报价者；合同分 = 报分
  s.dealerIdx = highest.playerIdx;
  s.bidWinnerIdx = highest.playerIdx;
  s.contractScore = highest.score;
  // 底牌查看权：成交分 ≤ peek 阈值（QQ：60/65）闲家可看
  const peekMax = cfg.sanDaYiPeekBottomMaxBid;
  s.bottomPeekable = typeof peekMax === 'number' && peekMax >= 0 && highest.score <= peekMax;
  // 阵营动态化：庄家单独一队 vs 三家
  s.sanDaYiTeams = {
    dealer: s.dealerIdx,
    attackers: [0, 1, 2, 3].filter((i) => i !== s.dealerIdx)
  };
  s.attackTeam = -1;
  // 三打一：成交后庄家立即拿到底牌（并入手牌 25+8=33），先看底再报主
  // （顺序约定：必须先拿底、看过底牌，才允许 CHOOSE_TRUMP 报主花色）
  if (!s.bottomMerged) {
    s.players[s.dealerIdx].hand = s.players[s.dealerIdx].hand.concat(s.bottomCards);
    s.bottomMerged = true;
  }
  // 进入选主阶段（庄家此时已持底牌，自由选花色，不需持有该花色的 2）
  s.phase = 'CHOOSE_TRUMP';
  s.turnIdx = s.dealerIdx;
  return s;
}

/** 三打一：庄家选主花色（S/H/C/D 任选，主牌=王+全部2+所选花色） */
function doChooseTrump(s, action) {
  if (s.phase !== 'CHOOSE_TRUMP') {
    throw new RuleError('E202', `阶段 ${s.phase} 不允许 CHOOSE_TRUMP`);
  }
  if (s.config.gameMode !== 'san_da_yi') {
    throw new RuleError('E202', 'CHOOSE_TRUMP 仅三打一模式可用');
  }
  const idx = action.playerIdx === undefined ? s.dealerIdx : action.playerIdx;
  if (idx !== s.dealerIdx) {
    throw new RuleError('E104', '只有庄家可以决定主牌花色');
  }
  const suit = action.suit;
  if (!['S', 'H', 'C', 'D'].includes(suit)) {
    throw new RuleError('E201', `非法主花色：${suit}`);
  }
  // 主牌 = 大小王 + 全部 2 + 所选花色（buildTrumpInfo 用有主局构造：级牌=2）
  s.trumpInfo = buildTrumpInfo(suit, '2', s.config);
  return enterBurying(s);
}

/** BIDDING：无人亮主 → 翻底定主（R20 flip_bottom）*/
function doFlipBottom(s, action) {
  if (s.phase !== 'BIDDING') {
    throw new RuleError('E202', `阶段 ${s.phase} 不允许 FLIP_BOTTOM`);
  }
  if (s.bids.length > 0) {
    throw new RuleError('E202', '已有亮主，无需翻底定主');
  }
  const cfg = s.config;
  if (cfg.noBidFallback !== 'flip_bottom') {
    throw new RuleError('E202', `R20=${cfg.noBidFallback} 不支持翻底定主`);
  }
  const rng = action && action.rng ? action.rng : createRng(action && action.seed);
  // 翻底牌第一张非王牌的花色为主花色（若为王继续翻）
  let i = 0;
  while (i < s.bottomCards.length && s.bottomCards[i].isJoker) i++;
  if (i >= s.bottomCards.length) {
    // 全为王（理论不可能，8 张底含 4 王最多）——退化：随机主花色
    const flipSuit = ['S', 'H', 'C', 'D'][rng.int(4)];
    s.trumpInfo = buildTrumpInfo(flipSuit, s.levels[`team${s.players[s.dealerIdx].team}`], cfg);
  } else {
    s.trumpInfo = buildTrumpInfo(s.bottomCards[i].suit, s.levels[`team${s.players[s.dealerIdx].team}`], cfg);
  }
  s.bottomRevealed = true;
  s.bidWinnerIdx = null;
  s.dealerIdx = rng.int(4); // 随机庄家（R20/Q11）
  s.attackTeam = s.players[s.dealerIdx].team === 0 ? 1 : 0;
  return enterBurying(s);
}

/**
 * 进入埋底阶段（定主后统一入口）：切换到 BURYING 阶段，庄家从 33 张手牌中埋回 8 张。
 * 注：三打一已在成交时（enterSanDaYiPlay）把底牌并入手牌（bottomMerged=true），
 * 此处兜底并底仅用于升级模式「无人亮主翻底定主」路径。
 * @param {object} s 当前 state（就地修改）
 * @returns {object} s
 */
function enterBurying(s) {
  if (s.phase !== 'BIDDING' && s.phase !== 'CHOOSE_TRUMP') {
    throw new RuleError('E202', `阶段 ${s.phase} 不能进入埋底`);
  }
  if (!s.trumpInfo) {
    throw new RuleError('E203', '定主后才能埋底');
  }
  if (!s.bottomMerged) {
    s.players[s.dealerIdx].hand = s.players[s.dealerIdx].hand.concat(s.bottomCards);
    s.bottomMerged = true;
  }
  s.phase = 'BURYING';
  s.turnIdx = s.dealerIdx;
  return s;
}

/** BURYING：庄家埋底 → PLAYING */
function doBury(s, action) {
  if (s.phase !== 'BURYING') {
    throw new RuleError('E202', `阶段 ${s.phase} 不允许 BURY`);
  }
  // 防御：确保已并底（跳过 enterBurying 的调用路径兜底）
  if (!s.bottomMerged) {
    s.players[s.dealerIdx].hand = s.players[s.dealerIdx].hand.concat(s.bottomCards);
    s.bottomMerged = true;
  }
  const idx = action.playerIdx === undefined ? s.dealerIdx : action.playerIdx;
  const r = validateBury(s, idx, action.cards);
  if (!r.ok) {
    throw new RuleError(r.errorCode || 'E107', r.reason);
  }
  const hand = s.players[idx].hand;
  const buryIds = new Set(action.cards.map((c) => c.id));
  s.players[idx].hand = hand.filter((c) => !buryIds.has(c.id));
  s.bottomCards = action.cards.slice();
  s.buryDone = true;
  s.phase = 'PLAYING';
  s.turnIdx = s.dealerIdx; // 庄家领出第一墩
  s.currentTrick = null;
  return s;
}

/** 三打一罚分记账：出牌者被罚 → 分加给对方阵营 */
function addPenaltyPoints(s, payerIdx, points) {
  s.penaltyPoints = Object.assign({ dealer: 0, attackers: 0 }, s.penaltyPoints);
  const teams = s.sanDaYiTeams;
  if (teams) {
    // 三打一：payer 是庄家 → 罚分给攻方；否则给庄家
    if (payerIdx === teams.dealer) s.penaltyPoints.attackers += points;
    else s.penaltyPoints.dealer += points;
  } else {
    // 升级模式（若启用 penalty_smallest）：记入攻守语义（attacker=非庄方）
    const dealerTeam = s.players[s.dealerIdx].team;
    if (s.players[payerIdx].team === dealerTeam) s.penaltyPoints.attackers += points;
    else s.penaltyPoints.dealer += points;
  }
}

/** BIDDING → BURYING 的推进由 Bid 后自动判定（无显式 action，见 advanceAfterBid） */
function advanceToBuryIfReady(s) {
  if (s.phase === 'BIDDING' && s.trumpInfo && s.bids.length > 0) {
    // 简化模型：亮主即定主（AI/真人可反主窗口由 Presenter 控制节奏；
    // 一旦有更高优先级 bid 到来即换主）。定主后直接进入埋底。
    s.phase = 'BURYING';
    s.turnIdx = s.dealerIdx;
    return true;
  }
  return false;
}

/** PLAYING：出牌 */
function doPlay(s, action) {
  if (s.phase !== 'PLAYING') {
    throw new RuleError('E202', `阶段 ${s.phase} 不允许 PLAY`);
  }
  const idx = action.playerIdx;
  if (idx !== s.turnIdx) {
    throw new RuleError('E104', `轮到第 ${s.turnIdx + 1} 位玩家出牌`);
  }
  const cfg = s.config;
  let cards_ = action.cards;
  // 先校验原选牌，只有成立性失败才允许替换；不在手中/跨域等错误不能被罚则掩盖。
  let v = validatePlay(s, idx, cards_);
  let penaltyPoints = 0;
  if (!v.ok && v.errorCode === 'E102' && cfg.throwPenalty !== 'reject' && v.meta && v.meta.replacement) {
    cards_ = v.meta.replacement;
    penaltyPoints = v.meta.penaltyPoints || 0;
    // 替换牌是原甩牌中的一个完整单元，正常校验即可，不再绕过甩牌检查。
    v = validatePlay(s, idx, cards_);
  }
  if (!v.ok) {
    throw new RuleError(v.errorCode || 'E101', v.reason);
  }
  if (penaltyPoints > 0) addPenaltyPoints(s, idx, penaltyPoints);
  // 从手牌移除
  const ids = new Set(cards_.map((c) => c.id));
  s.players[idx].hand = s.players[idx].hand.filter((c) => !ids.has(c.id));

  const isLead = !s.currentTrick || s.currentTrick.plays.length === 0;
  if (isLead) {
    const combo = v.meta && v.meta.combo ? v.meta.combo : parseCombo(cards_, s.trumpInfo, cfg);
    s.currentTrick = {
      leadPlayerIdx: idx,
      leadCombo: combo,
      plays: [{
        playerIdx: idx,
        cards: cards_.slice(),
        combo,
        isDiscard: false,
        isEffectiveTrump: false
      }],
      winnerIdx: null,
      points: 0
    };
  } else {
    const lead = s.currentTrick.leadCombo;
    const combo = parseCombo(cards_, s.trumpInfo, cfg);
    const isTrumpPlay = cards_.every((c) => domainOf(c, s.trumpInfo) === 'TRUMP');
    const effective = isTrumpPlay && !lead.isTrump
      ? isEffectiveTrumpFollow(lead, cards_, s.trumpInfo, cfg) : false;
    s.currentTrick.plays.push({
      playerIdx: idx,
      cards: cards_.slice(),
      combo,
      isDiscard: !effective && combo && combo.suit !== lead.suit,
      isEffectiveTrump: effective
    });
  }

  if (s.currentTrick.plays.length === 4) {
    // 墩结算
    const result = resolveTrick(s.currentTrick, s.trumpInfo, cfg);
    const winnerTeam = s.players[result.winnerIdx].team;
    s.scores[`team${winnerTeam}`] += result.points;
    s.completedTricks.push(s.currentTrick);
    const wasLastTrick = s.players.every((p) => p.hand.length === 0);
    s.currentTrick = null;
    if (wasLastTrick) {
      // 一局结束 → 结算
      s.lastSettle = settleRound(s);
      s.phase = 'SCORING';
      s.turnIdx = -1;
    } else {
      s.turnIdx = result.winnerIdx; // 赢家领出下一墩
    }
  } else {
    s.turnIdx = nextSeat(s, idx);
  }
  return s;
}

/** SCORING → 下一局 / GAME_OVER */
function doNextRound(s, action) {
  if (s.phase !== 'SCORING') {
    throw new RuleError('E202', `阶段 ${s.phase} 不允许 NEXT_ROUND`);
  }
  void action;
  const settle = s.lastSettle;
  if (!settle) {
    throw new RuleError('E203', '缺少结算结果');
  }
  if (settle.gameOver) {
    s.phase = 'GAME_OVER';
    s.gameOver = true;
    s.roundHistory.push({
      roundNo: s.roundNo,
      levels: Object.assign({}, s.levels),
      settle: { attackPoints: settle.attackPoints, winnerTeam: settle.winnerTeam, passedA: settle.passedA }
    });
    return s;
  }
  // 推进级数、庄家、roundNo
  s.levels = settle.nextLevels;
  s.lastDealerIdx = s.dealerIdx;
  s.dealerIdx = settle.nextDealerIdx;
  if (s.config.gameMode === 'san_da_yi') {
    // 三打一：下局首报者 = 上局赢家（settle.nextFirstBidder）；级数不动（恒打2）；阵营重置
    s.sanDaYiFirstBidder = settle.nextFirstBidder !== undefined ? settle.nextFirstBidder : settle.nextDealerIdx;
    s.attackTeam = -1;
    s.sanDaYiTeams = null;
    s.contractScore = null;
    s.scoreBidHighest = null;
    s.penaltyPoints = null;
  } else {
    s.attackTeam = s.players[s.dealerIdx].team === 0 ? 1 : 0;
  }
  s.roundNo += 1;
  s.roundHistory.push({
    roundNo: s.roundNo - 1,
    levels: Object.assign({}, s.levels),
    settle: { attackPoints: settle.attackPoints, winnerTeam: settle.winnerTeam, passedA: settle.passedA }
  });
  // 重置一局字段
  s.phase = 'INIT_DEAL';
  s.bids = [];
  s.trumpInfo = null;
  s.bidWinnerIdx = null;
  s.passedBidders = [];
  s.bottomRevealed = false;
  s.bottomMerged = false;
  s.buryDone = false;
  s.currentTrick = null;
  s.completedTricks = [];
  s.scores = { team0: 0, team1: 0 };
  s.lastSettle = null;
  s.players.forEach((p) => { p.hand = []; });
  s.deck = [];
  s.bottomCards = [];
  return s;
}

module.exports = { transition, canDispatch, nextSeat, PHASES, advanceToBuryIfReady, enterBurying };

});
__def("ai/attacker-imitation-model", function (exports, __require, module) {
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

const { legalMoves, validatePlay } = __require('engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = __require('engine/combo');
const { buildDeck } = __require('engine/deck');
const { GreedyStrategy } = __require('ai/strategy-greedy');
const WEIGHTS = __require('ai/attacker-imitation-weights');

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

});
__def("ai/attacker-imitation-weights", function (exports, __require, module) {
/**
 * ai/attacker-imitation-weights.js —— 真人闲家牌路模型的权重（自动生成，请勿手改）。
 * 重新生成：node tools/attacker-imitation.js train，再 export-weights
 * 训练数据：replay-data 里真人当闲家的 45 个完整局（44 项候选特征 + 17 项局面特征，隐层 16）。
 * 被 ai/attacker-imitation-model.js（S18）使用。
 */
'use strict';

module.exports = {
  hidden: 16,
  W1: [-0.2721987140043504,-0.029611180423056858,1.2858019297004903e-64,0.02961498141722778,0.32192927466161025,-0.012802873600552456,-0.06869609427149445,-0.08526433549426429,-0.309004471259915,0.32215871171637533,0.36658868265317474,0.417508633304487,0.12882587801913772,-0.38652145522260734,-0.8578039621570867,0.39237664805928185,-0.15128908430791266,0.5810761869443074,0.04408071897828626,-0.27876896219445113,0.36146265119359744,-0.06037065208504921,0.3280822033023915,-0.17547067761711146,0.01624363755885155,-0.09867043863420667,-0.5786663872094298,-0.025002349854773388,0.040081732496172556,-0.09249806313420829,-0.681988480202057,0.23226887434951793,-0.39264314369930736,0.5103070040404343,0.2567376128841059,0.35220445962590535,-0.1565461824185998,0.22385652353260563,-0.36734705300466164,0.10006073688045052,-0.36607957351153586,0.1521955091563916,-0.07851666961195851,-0.09573139244709605,-0.058236742912057646,-0.15748507026607056,0.06462287435104086,0.2796169968424422,-0.27337597293245747,-3.248306012916719e-65,-0.15139770272801203,0.3224419285532019,0.029156341862168006,-0.4789809680245269,-0.23275743949922742,-0.025002161280965742,-0.22228451783697212,0.09664128827745376,-0.5641741541440984,0.1844599211664513,2.022951010118038e-65,-0.1554029732420309,0.18494253424401094,7.217057149665619e-65,-0.03732827563992233,-0.0303170790097424,-0.033260233881320524,-0.0532175300988503,-0.0890830514021984,0.6098903235665402,0.5807848188049745,-0.32719084161007905,-0.3502646816970756,0.22610776264441,0.23741215680299832,0.005161750697183571,0.35138810156881595,-0.15766393478804472,-0.30520457248333227,-0.188772255723811,0.1920685641292888,0.07957145575409263,0.06772537449632465,0.19280195866162225,0.05137228216717622,-0.06717468374678717,0.10486936452569619,0.515312914886512,-0.08221319109084894,0.06664933775483055,-0.08968402232271103,0.40493757111958184,0.09954906803226414,0.09128065520406403,0.24917388261774445,0.04071101715322992,0.3156599045475346,-0.2591263886287767,0.2751982479535972,0.19082910901788955,-0.06829328482492447,0.2833587439556778,-0.19684937921432175,0.10058818805216004,-0.39009206673772767,0.01903974124534525,-0.037943546982692575,-0.20706142400863872,-0.31376822524569287,0.049740951750752035,-1.2254435518753924e-19,0.21025780665648655,0.10454381788406425,0.04554824342185655,0.3155865399496807,0.15201532802186427,-0.08221318645456971,-0.007518490071039816,-0.12148656850172995,-0.04867965568093976,0.14629824916622033,3.019635166564971e-66,0.26417386033298085,0.1385651428422485,3.726129472083108e-65,-0.15046336780071554,-0.17979041893777914,0.035139592692988206,0.034706382267395954,0.09047932629076903,0.5026976824884465,0.2435623894258387,-0.41506215338934027,-0.4432313139718096,0.012094630407327731,0.2725741694891377,0.2378163821896926,-0.024649923937812415,-0.059643155979332126,-0.37241025324835714,-0.13335901510015455,-0.04536598300727373,-0.030714074140798516,0.005830369266780142,0.0391639055908084,0.06069509802532934,0.13549534894212398,0.0878391145980033,0.2440466716903252,-0.011606965449263457,-0.006729437014737455,0.11459519067186572,0.8039388692659128,0.24360715171402209,0.06487778045791856,-0.04964485225835966,0.006126191445389086,0.05462149057295061,-0.10937967261950389,-0.01980298042307949,0.21760681369302404,0.06780516848175869,0.22633091126591626,-0.1344066780228997,0.1343975554612857,-0.017142888927833347,0.10105657215840634,0.20437739214538153,-0.05446579921383002,0.04778340384472203,0.11072559079491984,4.795765392966602e-65,0.08596189379620138,-0.009060213828200301,-0.037947493181606916,0.43568711931353016,0.09514239480530319,-0.011607084986392367,0.13890703343961464,-0.15089202808584162,0.15872287364059945,-0.08742941751754586,-8.354211969018392e-66,-0.10888441825574217,0.22224056744885842,-3.2418843515341186e-65,0.10109632309304786,-0.18400833932922306,0.08552586308563465,0.0007429633269273602,0.044007510409733996,0.4946681395929576,0.21767172776177068,-0.44775371932298713,-0.5468513329735344,0.04197460244285579,0.2823804425223535,0.18641612766725577,0.4937304644210496,-0.09169721934403109,-0.3812802124757753,-0.25425818998084976,0.05926753378781836,-0.004615706941782094,0.032272103499685484,0.03769984182732401,0.10110230258925176,0.11291843930563053,-0.10904024767671042,0.5265865061190951,0.0019093183095630398,0.00515856211989562,0.00866039458788258,0.862794794436873,0.17596409251260958,0.03415409403029878,-0.18575763807781448,-0.1431681996425505,0.13534642330506708,-0.03729081864861841,0.05159437342811891,0.4774625870914263,0.10782618948737248,0.2966923125457812,-0.22927256427344958,0.15710261147646148,-0.1438591448990908,0.03158980036831354,0.2324326420472662,-0.1348231627679004,-0.024167695493300535,0.04923873414412012,1.337361272056949e-66,0.12430854680954716,0.00709026717005474,-0.035359971569711095,0.3679516537804419,0.13150597729792676,0.001909322646855664,0.0797632839020858,-0.15912864653669032,0.039692432526581875,-0.07141721334183211,-1.002496188636079e-65,0.16313310960281166,0.1796333903236757,-4.09006731096688e-65,-0.24453118772251684,0.008828697898480415,0.01834239221536667,-0.05274875757479794,-0.027191311969005434,0.455019785529625,-0.04145436216183252,-0.0032807278349363212,-0.017442666236963972,0.1539223162029821,-0.2198047507998937,0.22156377815810238,-0.1392666043408725,0.1686229806889717,-0.13210480908594288,-0.04633747777574623,0.11209217803409328,0.12415644095022309,0.008555764535160593,0.036139260190166174,0.09254248315306596,-0.023692198525963867,0.12813438071808964,0.2265765118540031,0.003646040781294102,0.018540330498945976,0.1873554456674324,-0.5709658740017255,0.16797191011418894,-0.1429232640899429,-0.007163040975467609,-0.36871126198587956,-0.0815589694918813,-0.25905978984534905,-0.24407278873462657,0.09258330401267956,0.036753221433018145,0.13576661303282408,-0.18903873186377068,-0.01821281308335465,0.18678824621262202,0.29554134082539013,-0.10050305337753607,-0.17553716424874136,-0.16688713763712182,0.1449163528268076,-9.671579110041989e-66,-0.22202527939706296,0.14500221480556258,0.04349128698596764,0.35559576827457245,0.04811787781345871,0.003647109680557592,0.08625038267512225,-0.18151956947103123,0.011763545215779206,-0.10266887287871578,9.175975801330404e-65,-0.3056059352402403,0.038239356799510106,3.2331012179474295e-65,0.40395700277015834,-0.30476143775974085,0.04026858546747856,-0.06366135289276748,-0.0796983533610714,-0.2787652285027017,-0.797222463330325,-0.35345052545500644,-0.4292228568916172,0.3001977903149908,0.034294077840198126,-0.1133093966055157,0.18476388459506635,-0.13566612932369554,0.3117447511406374,0.02535516685045133,0.2622206528164464,0.13125416842975945,-0.021209468190775467,0.3620028560476139,0.4517730631646614,0.06463983366910722,-0.020909042209596263,-0.08538631491761597,-0.1459651042134898,0.07115240765444686,0.27192769596780036,-0.2579692213999798,-0.5574232559075567,0.3819627856204661,0.23425045949349524,0.3015113798276547,-0.06620224246900336,-0.5030551844179557,0.5164450961515241,0.03923000973215088,-0.10247252606923944,0.2988108952931116,-0.11067257031732272,0.34083328934394813,-0.26325504341910316,0.09251535255268449,-0.16095502898454864,-0.08275062145072679,-0.25578775655412456,-0.0499178632995123,1.2275615777348085e-65,-0.09475971816448565,0.14446999171580802,0.06221609966694328,0.3990851743925003,-0.08997984170482372,-0.1459649591157206,-0.11204227213238459,-0.056994830508609345,0.08455630182758701,0.16567045711453945,-4.565825690970011e-15,-0.4327840003846225,0.2554520991528465,1.1000682043697435e-65,0.151990662888803,-0.0734843162072112,0.08000663865880207,-0.10092899793574084,-0.1160511047206986,0.09124146438171458,-0.12067209791933038,-0.017232974814927318,-0.06014426767181501,0.06534697975455253,-0.13921739742594505,0.21880925864125575,-0.3986256819411202,0.017659820223129567,-0.038686714358781155,-0.09298369570113792,0.19754697556519607,0.05931642746621537,0.017977737210825778,0.08066488661906232,0.19966269382384408,-0.5047364079814062,-0.016775507173714874,-0.012969897271923101,0.0163592057131962,0.3499772026669487,0.13442921559005303,0.03681302091329623,-0.03411628865610949,-0.011911499080985133,0.13157464990601966,-0.08516871429207395,-0.13545269359900627,-0.0032988847722715915,0.3302144557393683,0.045710175915019725,0.029530672176687593,0.028939050140585124,0.011024627278426602,0.09302064520953533,0.2767283973965216,-0.027014958500477103,0.08042858686473273,-0.014790944234683696,-0.13634936114031487,-0.026033658658968926,-1.2427931642387097e-64,-0.056321362884688704,0.05513412851270178,0.018920922981528792,0.03859918584718389,-0.01774014749343759,0.016359207224859926,-0.0600178336209993,0.16270925199454256,-0.24913045798677247,-0.035674024705724866,2.2160891054608334e-65,0.1722959416091814,0.3568586893523112,-7.65984572807106e-65,-0.33513828883442404,-0.04888918294297714,-0.06511287783480627,-0.038826060916415266,-0.13116430956827502,0.7329434582116636,0.47656862103984665,-0.30161351762116256,-0.33946124906814357,-0.08249381633233788,0.4105822508155092,0.518290361370623,-0.343241808426523,0.05898451451264164,-0.23264861159400554,-0.2663356470990247,0.26224768057736914,-0.023548506100408033,0.024726090398756815,0.04286591094307725,0.08839018180939184,0.07057040643856531,0.3917371870689303,-0.001426656218712125,-0.11030075964958116,0.11776671855905817,-0.02976684823588858,0.45454713907036076,0.5641642581896938,0.351880807568141,0.15394194988626722,0.4756209521713633,0.27905184633211344,-0.5801305671466807,0.10125068145674893,0.13910062983794133,0.08925485494889139,0.47520022848330046,-0.4393808597467143,0.08533812827476031,-0.5256374840945659,0.09909153158298643,-0.08725100325220717,-0.11278597686622421,-0.053108647607425806,0.0831036565208739,5.330850277451428e-65,-0.12684451874451333,-0.0024599078426173313,-0.011123999981311757,0.49933127159947427,0.18279099150478884,-0.11030045378063615,0.1826772757302171,-0.32210708827584034,0.4346385098887334,-0.22852194082672994,3.999750106731006e-65,0.3481109271131524,0.32500906072158986,-3.873438581209147e-65,-0.29310317418067394,-0.209734570880036,0.04401440857102704,0.0037373808531157714,0.029893158452274495,0.1200889381435478,-0.324654819987494,-0.12658392436857327,-0.1719483304074598,-0.2774873348710415,-0.027871823127894352,0.38034077532305177,-0.34675804679654426,-0.1250534718573944,0.025558265875783,-0.2394307949678068,0.1869027167455886,-0.11368447110897871,0.01573355416637751,-0.1339755875975022,0.4051417314669461,0.2361925553146905,-0.16956518193243972,0.1624824729589454,0.012032407508027795,0.27564872753390934,0.5669524520410428,0.03501639403787339,0.6181148459667524,0.14333939867801213,-0.4774480263982847,-0.4139123762963142,0.5555662359567338,0.10201270646086007,-0.17221353891334035,-0.024081990654075486,0.03108015358509655,0.0008424483639720721,0.01729841059966894,0.027113706316687972,-0.5066615463758113,0.10436668538286406,0.21564327379324574,0.04902204984190284,0.2518111416304201,0.025091367232893444,-4.220312735401502e-65,-0.22818172885087712,-0.10899475364677934,0.013861315688755585,0.28880803711397784,0.049374403504586654,0.012032291458870742,0.1632533177260541,0.10906034044504981,0.2246961235276791,-0.009747756617028085,-9.389140744365888e-65,-0.12737024640257166,0.06076596240105036,-5.385885692839833e-65,-0.005471553398710441,-0.02976619305722098,-0.035634941774866286,-0.007742126969775111,-0.004477999052363398,-0.026700536225613268,0.18200692911011038,0.0506776507031478,0.06007013712973479,-0.13628469920528835,-0.03399815031008414,-0.3110693158086795,0.08190050617904257,-0.18953118133774946,0.10426157149676044,0.05209427618005473,-0.10084290092110726,0.007233022081804795,-0.005674320339430951,0.058664734844731906,-0.05748504128793855,0.0019853387479279944,0.012753394357413622,-0.18314370052385334,-0.008249683508448099,-0.04494224774059495,0.2684192787993705,0.1754137307366167,0.13824615055493256,-0.01917853020470754,-0.06700919257221176,-0.17249767968354504,0.23696834000819378,0.015827949902642153,0.10740425196195719,0.06222362471971934,0.020758686531168923,-0.0028192133332995547,0.1429840496851469,0.042594084072689935,-0.10402612616674844,-0.12335625179396315,0.08158810497051222,0.012940084487020422,0.07318300835779645,-0.16300334175247666,-4.5286283411184857e-66,-0.019745838043717878,-0.00010548363989066299,-0.014981026720894821,-0.1870911314664836,-0.054873102303710224,-0.008249670568791077,-0.07703170288525082,0.04383848153777368,-0.22222181941222194,-0.025624847306002507,8.345714713630236e-65,0.04351621163784117,-0.2851411354822394,-1.4489931133348657e-65,0.12976104865183521,0.0304240504070019,-0.044250107316693196,0.07704414266336733,0.08035083212984952,-0.5373581204269717,-0.4920222172210593,-0.0012834449056690323,-0.004442908320768951,-0.19486067838010965,0.09353635831251327,-0.3320431846004386,0.2720270236267329,-0.08951862634235622,0.2318967356996678,0.11589386333872882,-0.4358945708917031,0.03269062439613398,-0.06653888314411438,-0.2567199298024966,0.05523174648793482,-0.03769848802687136,-0.6497151361957764,-0.10139477883191174,0.12362627766130112,0.019606610763921395,0.2746238733470506,0.13711261395145713,-0.1254988181068008,-0.3168951123968095,-0.3267681071880796,-0.43312874581630934,0.045877178681552035,0.7405382994528941,-0.23026219876387213,0.5080817834307066,0.043864276156326515,-0.19655067925534342,0.38214441741000793,-0.02892129911161855,0.33888794713152565,-0.20871085857344618,0.30323889577906393,-0.008461909530131366,0.30641424377499293,-0.229824223047852,-8.704346371766362e-66,-0.13021502817471028,0.011429990926892496,-0.049842919683150945,-0.30612115184047267,0.019919668196721117,0.12362625477806952,-0.11908633720713578,-0.10572692194359143,-0.500565006833319,0.05881413282609768,-5.5493017081820525e-65,-0.14940089203284274,0.12442005681125803,8.360010084310492e-65,0.13907448514511986,-0.3051302659419723,0.05651172911686957,-0.06213261298910796,-0.06297905095151435,0.3473550636220188,0.12829414658453547,-0.23038734352797113,-0.2838834310873824,0.0818245985229656,0.04458680934658208,0.016733880689816415,0.2848960573560284,-0.14065980893183222,0.18376257926668746,-0.2128485793132955,0.06759592729133809,-0.09994192930566441,-0.12170150963513691,-0.17542633529641213,0.2262405971339502,-0.3606811929098017,-0.2538432965722898,-0.106846016522767,0.0401286551107023,0.14950915758271877,0.24636708008964023,-0.505440073413789,-0.5398762337620447,0.40164271768814824,-0.1946173256213477,0.23568102972772614,-0.2700942079690092,0.24532905517466994,-0.055333880138083186,0.17024233173728057,-0.018889289102197705,0.39127226270330223,-0.07127133882543794,0.19537579254772272,-0.2104515138484679,0.03819164013029594,-0.03906689432782013,-0.07943955501017866,-0.15517172644993865,0.09941485567227254,-1.880326586164527e-65,-0.11586538579347158,-0.0923449252455206,-0.0917136141856514,0.1035119208563045,-0.007053721194158457,0.040129355375989516,0.02846862251440457,-0.20398277231459735,0.4715509926414955,-0.3053872308305961,3.226716281720886e-65,-0.37903082143644246,-0.2988440504910624,5.422049714401352e-65,0.6116628721129316,-0.019575212097367744,0.08346375824448661,-0.17582196300619418,-0.2543977584530223,-0.4028266961615441,-1.009429944110074,-0.2846592716018568,-0.3362582257334868,0.26753667638653733,-0.1769060340612015,-0.20392412752255484,0.5735418309417908,0.08444325698825735,0.3029062093760561,-0.07121979298491676,0.17049935691768395,-0.056017100068245125,-0.058145878004861797,0.28375843601924716,0.3536413739570793,0.2047269450690329,0.1192653700622502,-0.3865439370495293,-0.15009208250229059,-0.12891438145806497,0.3175843552192935,0.016575855838272865,-0.5565355261595999,0.3032168723366786,0.2041674421245856,0.22600368100923918,-0.13162877512764998,-0.5665197322409872,0.5798972089688348,-0.3852429922202182,-0.058236082173355914,0.2375654731526036,-0.18970255226360602,0.19693798594474096,-0.1418659837996466,0.19106770533209105,-0.360264600028778,-0.14966259125305742,-0.40625058885596,0.1292610054888798,3.7976730658842553e-65,-0.2146986068140845,-0.0578620913909323,0.03879305390789782,0.3536497388404838,-0.2257817129170533,-0.15009214763289058,-0.047656591108530245,0.07692621502990253,0.1255102002114784,-0.05096762465267026,-2.47148128783732e-65,0.2423510750920878,-0.31954282941542306,1.902499672577721e-65,0.12695630425250545,0.05105408554022849,-0.06171366301883624,-0.05004887624710028,-0.057797050198667474,-0.47780093609251517,-0.16673722045185044,-0.02216164759936569,-0.017372747259586097,-0.07706246485997822,0.26544132236733786,-0.14863614863988936,-0.14818182152823653,-0.24588190991632614,-0.05568133053549017,0.20895864908998413,-0.38163018575637897,-0.06076113319255938,-0.07679276468387855,0.0795359691924304,-0.0867027751855739,0.48328238076986746,-0.25465168078014566,0.4065555447381778,-0.04484921322340169,-0.24098687387898893,-0.04670197576769175,-0.16800311512949376,-0.029347951122171888,0.018468391231046016,0.2711677793024842,0.33395986506112485,0.2521600465531981,0.03198742459888687,-0.054086830961611924,0.24198313520290815,0.02422420070994499,-0.0017530107887319072,0.12233006599821797,0.13911840732706954,-0.10641276008196349,-0.17723133592707485,0.03845238468934066,0.1559024572225277,0.14039178311165743,-0.11607865094646705,4.3288045486951214e-65,0.2642268816469539,-0.073385186445436,-0.11968978732731304,-0.16776331449311857,-0.14589136273314784,-0.04484947603618672,-0.10190030907149784,0.12238837768656693,-0.15612753160728937,0.3222729219748449,-1.5076189833378536e-65,-0.4722408614318314,0.6384607456041048,-7.68061504614049e-65,0.03490721442119778,-0.12474077319928582,0.24076420403705165,-0.1544867311287199,-0.12099104986712106,0.4679192112707887,-0.157561027248827,-0.13072998113819817,-0.21409437424908823,0.038652332124972,-0.10421296425140873,-0.2666950213672466,0.6269899407029227,0.09993880130459278,0.17346713219602403,-0.16970518667926118,0.23923694105654775,0.09404839214304048,0.07362679885965635,0.03832271134379834,0.4131445741576548,-0.29867027179517286,0.007851905547953397,-0.4417945535440004,0.03913966988256814,-0.13974251542375157,0.6042430414077816,-0.1222656247700212,-0.5531955034963256,0.4482680215199042,0.15524752004661127,0.4661180777759753,-0.3023307397032498,-0.27026364318578844,0.24330409943694362,-0.10146749014293155,-0.04446620656817356,0.06100990915543986,-0.12375609534494812,0.09294712698770771,-0.3508568499865758,0.1581579129768504,-0.411658045356542,-0.10955568821714542,-0.2911894930090289,0.1368927023092056,6.169443830933616e-66,-0.32801870036634234,0.09011956597511991,0.13279745958085895,0.14299192331772367,-0.1176860894065461,0.039139678676267685,0.014501919326304397,-0.028563536600882584,0.5680594890871947,-0.33090791421813437,-3.697977315171813e-65,0.3120197555125464,-0.20345237349616604,2.2238848355641923e-66,-0.1654169943608229,0.16209808931025346,-0.02595776823573232,-0.22785538787862225,-0.11536328951890347,-0.5150045929005534,-0.47903443503472815,0.284555779862407,0.3446125524854853,0.05302600198079685,0.1054890039815154,0.07092127476026143,-0.12337795340586413,0.3529409711642695,0.15729061725212498,0.3592516107216399,-0.3927222543023058,0.008990187644066982,-0.05350771446758247,0.22151286987960708,0.04539097681963026,0.48972338057879333,-0.34319071908923365,0.45176257146428705,-0.11535555304894232,-0.33713896419380873,0.07621594976347602,-0.4020427653976764,-0.00550472812223387,0.023435561666924166,-0.033032751158919085,0.11986763135034649,-0.01290391932952507,-0.18341872901230913,-0.4550837993809366,0.32693538883915124,0.06373030701647805,0.046644831714758556,0.1732223586240149,-0.04060381490685222,0.044159055556993024,-0.27239929828555237,0.11535317953186101,0.24999972494206785,0.3811595371477968,-0.1110821294244392,-1.1166536138055583e-65,0.2409148648726134,-0.04160520909515599,-0.0754179788259771,-0.5598165654549324,-0.09680519723229679,-0.11535554415496733,-0.03565863455650396,0.08618264332616365,0.04001573552813906,0.3073993061906971,3.857386793179599e-65],
  b1: [-0.14513037544544202,-0.021515216708244307,0.17558246382222087,0.07394007386090326,0.12755813814030115,-0.13950854791640926,-0.13436700654712444,0.13425046497224163,0.19550717854181626,-0.09752978264754308,-0.11982307536235974,-0.03801972958905924,-0.11039965898597158,-0.021163424400898013,-0.08322619815778083,0.022849122870486585],
  W2: [-1.35120911943927,0.8702832885114518,0.9196707031545165,0.9077078054574733,0.7695435359794656,1.283848588003016,0.4972726614011156,1.3437769411785536,0.915112895012802,-0.41887727098848,-1.207152185542313,0.9286097523986865,1.2517582460760763,-0.6296148668916144,1.240053740677631,-0.9384809679697506],
  b2: 5.187143142925453e-10,
};

});
__def("ai/dealer-imitation-model", function (exports, __require, module) {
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

const { legalMoves, validatePlay } = __require('engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = __require('engine/combo');
const { buildDeck } = __require('engine/deck');
const { GreedyStrategy } = __require('ai/strategy-greedy');
const WEIGHTS = __require('ai/dealer-imitation-weights');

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

});
__def("ai/dealer-imitation-weights", function (exports, __require, module) {
/**
 * ai/dealer-imitation-weights.js —— 真人庄家牌路模型的权重（自动生成，请勿手改）。
 * 重新生成：node tools/human-imitation.js train，再 export-weights
 * 训练数据：replay-data 里真人当庄的 142 个完整局（42 项候选特征 + 16 项局面特征，隐层 24；埋底是逐张打分的 8 项权重）。
 * 被 ai/dealer-imitation-model.js（S19）使用。
 */
'use strict';

module.exports = {
  hidden: 24,
  W1: [-0.4876592412976801,0.09821128407823321,-2.5916273785971135e-90,0.5571784623316168,-0.005422723693092596,0.5573361928927999,0.12196983174691774,0.16604880229919583,-0.04682220000360834,0.25302207433278834,-0.2587150997215453,-0.39534268829310354,-0.007705244979676019,0.17115680401134378,-0.095253910531455,0.44416897085095725,-0.2546184319729952,-0.06621539801731795,-0.9027883368222412,0.7260378072430369,-0.28470425226380086,-0.22044306457552934,-0.03526431483989189,-0.16864527620918374,0.19712206910395025,-0.054832590073075914,-0.29355985169917126,-0.23563885585698116,0.2858254723907268,0.45302595835676623,0.2793834005601705,-0.1267390268491433,-0.03225447551734917,0.5170383709804411,-4.29024767733727e-91,0.2315271985874314,-0.19873736388033597,-0.6939077369291519,-0.21569075157959033,-0.12189318716759825,-0.19347994361105358,-0.21842155492028792,-0.21037862146066683,0.6658092470060093,0.6747980817917352,0.8918172683234179,-0.28444373714098065,0.3861062302077937,0.41540336567117825,-0.10496554491564787,-0.31426428491913716,-0.02666252403997549,-0.25158196748246087,-0.2812469778405114,0.04824987531819768,0.019361408457754466,0.6576083733282095,0.20838224744165976,-0.05931326736713295,-0.16562266467969952,3.072630450637721e-92,-0.0008387701526568424,0.34812543205955276,-0.26961403370499537,-0.10962167849992069,-0.08950294408429982,-0.48047166907256805,-0.20064680670034596,-0.2540336211744721,-0.13025377195852325,0.06775433898937637,0.45290766282767914,0.5884340895827734,-0.6047340973862096,0.3734781822421744,-0.4673502828528908,0.7338589074850859,-0.36677475871559556,-0.027321990627949936,0.045679854304720664,1.1258410059168915,-0.171114543270265,-0.22472195430509548,-0.13622717992055183,-0.2594141216486744,0.33417778520217156,-0.03606747811110521,-0.12212207383705816,-0.4182395631850199,0.8687219112789534,-0.34727852144305177,-0.4103974069870708,1.8618402156194112e-90,0.03919434327443083,-0.16612269375324284,-0.06143199981957979,-0.234630395001638,0.28557973956597743,0.22199651942881732,0.0007803990275274856,-0.10753055930940375,0.16660441187959948,-0.23642997437049248,0.0900693434167271,-0.0339429226467922,0.152714739849213,-0.3338189319822396,-0.06540166232498945,0.20564599121958319,-0.6879078722758705,0.015056885528529103,0.3275688860725675,0.07754980487661864,0.1855619617052141,0.025511077521530083,0.3167877100532034,-0.27704676085030366,0.40720682375143896,3.5475837692287797e-91,0.5689178515661029,-0.2777161748437311,0.4435681302924138,0.18828433595836241,0.05968617363400153,0.4243645876486044,0.49710963710689493,-0.07798213137159524,-0.14010696068544687,0.13426511455850093,-0.1962565267087453,-0.3314985238249925,0.4696564892254671,-0.39381386773311344,-0.07245324412731727,0.0006750179445762943,0.3175637813287073,-0.10752620717663465,-0.11596147559490821,0.47926039828664707,-0.1502004212358423,-0.11209730719113051,0.013726758687948768,-0.32069270179148757,0.07399009260211696,-0.09039330163404571,-0.39659821574551973,0.07078925617257169,-0.5508745173945249,0.6654621490230694,0.6144908752560725,1.3771276546989293e-91,0.09351803584061828,0.03756105526339074,-0.28190358071947413,0.15743543087569128,-0.27733790809654124,0.1720931545373739,-0.03246303792240691,-0.1314867554695086,0.49006329811398097,0.5105459727960423,0.7519903575138968,-0.20540001981471456,0.07152545919947272,1.128933932694874,0.02121231751351656,0.11104902520788687,0.5252714450481072,-0.15226723692500374,0.1078470813946428,-0.015240813533352455,0.35608443383184624,-0.2456623790467611,-0.149855788065783,-0.45562387758606177,0.2279760080913693,7.53611486605553e-92,-0.13511415799264612,-0.04332713159224117,-0.04427611431931245,0.040297810901917155,0.2037054480319602,0.3824714728058077,0.2953814699958838,-0.20169671023295238,-0.12449097291926381,-0.14728140947571705,0.17344336293560375,0.43134646911253194,-0.6194884382129382,-0.36772056756143034,-0.6454316726261653,-0.6887205362738545,0.8278255105823878,-0.1251697854557486,0.15807125225470844,-0.10713631711937505,-0.08848730186226854,0.09962145291572502,0.7522260213726212,-0.26626659374205164,-0.05548039562589259,-0.01863704961622893,0.33799797200977244,0.29247107585005455,-0.8604867288137021,0.4455261883221164,0.27653379377554804,-5.958521791169128e-91,0.446697625989324,0.4388117018085448,0.7159139963045805,0.3054959452277119,-0.2209995243381401,0.09499652918075187,-0.12067423802440166,-0.2952802947407992,-0.23207641894255118,-0.19752480972173755,-0.8866680457466092,0.20891380400777443,-0.49587839633702824,0.20234880381308928,-0.12959518945226423,-0.05884349201908944,-0.40964529404163325,0.3230070130417855,0.0066444498712272745,-0.0933254849847019,0.31956004009002564,-0.7738412650866766,0.4067973896579557,-0.8060843198858788,0.2731276848070155,6.153894457944832e-91,0.4908408244667701,-0.2852304350390556,0.3507945882396837,-0.6130213479192173,-0.5925267370849504,0.39896847199146246,-0.07269681736071523,0.012264759285771674,-0.1696511909598102,0.5227542952243018,-0.10429066356064855,0.43069552327490457,-0.21631026769119724,-0.2664102171156241,-0.24875298969980572,0.012002849901135629,0.2043110778887527,-0.04580587990284831,-0.24176813418907125,-0.40115340801402255,-0.12625987858371984,-0.3353155148120935,-0.2429052926623461,0.2101374293173185,0.26146870936873395,1.017886366216259,-0.5289526103229224,-0.2766244535226924,0.13334976390495892,0.7525354850458289,0.5656789112697025,8.414474188856216e-91,-0.12311931557159994,-0.13592378440441194,0.05140485021293012,-0.3170317835310553,-0.475810275271473,-0.08586121422855932,0.18869320650304455,-0.18777766128728696,0.080532695430754,-0.1635709603034331,-0.24878234797663665,-0.19471541404330842,0.048526109151442814,-0.40360403311463855,-0.2419931933067447,-0.3428737745940882,0.48669868198525806,0.03431772261241116,0.20783814609378595,-0.2575499284597658,0.24413384872455166,-0.35304180973421495,0.19743096555133535,-0.23807763623140346,-0.8145663635652517,1.7596553553019646e-47,0.6214314913130722,0.34943444485909825,0.07877016480718459,-0.22728617828288947,-0.012654862034402557,-0.8701892647865659,-1.6031278728882188,-0.14252130388640813,-0.3596974109242546,-0.008917145946136833,0.4024716207451993,0.32377382064269805,-0.642638978635841,0.4304114252542579,-0.23269103207164324,0.10427124689938264,0.5559244326800776,-0.11746915411565956,-0.17062046184289706,-0.2137987490677271,0.20511441315998827,-0.03464086689004523,0.42768068873492365,-0.018709115517583627,-0.3471929527754494,-0.32254271943129265,0.14835030501180058,-1.001142944003793,-1.946864144223674,0.6247855404080582,0.252748612679457,-7.992122085763289e-91,0.3134693831947034,0.3376534139145556,0.2516336063055039,-0.5035420314448698,-0.042410480173511185,0.22779430817556787,-0.2629675466804922,-0.15821801631593063,-0.13799460640753872,0.0181868687394904,0.20055943296405607,-0.424602697459453,0.050344462766921366,0.3721274666187093,-0.03184092132534346,-0.3605200768398742,0.08551510113372067,-0.2318441500335421,-0.22668716105150222,-0.1736663914620476,-0.14234318890399625,-1.2383785509104346,-0.24703884579199542,0.007869455449996218,-0.07067026949905576,-1.4009177620923792e-91,-0.21381274676334855,-0.055292821471438325,-0.3880916213321504,0.02858275522833596,0.0320862464138739,0.3583980758751448,0.4699293300429162,0.33201733677020273,0.338927107408706,0.09525553560036093,-0.7546497628445875,-0.3053934233742617,-0.19026462776087663,0.1870983400548569,-0.21893927880370473,0.32198709526948194,0.3785762376064599,0.13563591993043475,0.3681427936986821,0.5326433888493988,-0.20545415065219672,-0.42364902388964426,-0.3246448530475054,0.032045713123164885,0.08237077362487423,-0.45523232459118107,-0.04522440362040333,-0.9300835213139884,0.6780201016024029,0.1855348728941967,0.3078951279568984,1.3355266510218472e-91,0.07367836636028385,0.47309289120968234,-0.14705195172067773,-0.38555226579738416,0.061243001524871415,0.41277624403089525,0.45577694167612526,-0.04032384804446653,-0.42060751340462277,-0.4468729382739771,-0.13683597611069,-0.14934746083179387,-0.1556684197819337,-0.4901450492547987,0.06937159041800067,0.3864725991861026,0.6545042366339299,-0.08829035676161166,0.07962484508994791,-0.43350170234034313,0.05496182261419245,-0.3465239937545684,0.24870177233495958,-0.25414708838664746,0.33739160075613883,-6.327620828245915e-91,0.1035109802843471,0.15746468276371073,-0.08686741721001245,0.5283821326419115,0.41532380033553173,0.0651578738973271,-0.5048356457817142,-0.2351213786523019,-0.28599454092642357,0.6762250214410435,0.38574011997740776,-0.32546494180623525,0.2347730568193209,0.21146823763606762,0.17928514999798348,-0.4363792719296743,-0.45950898143141317,-0.6468911920341247,-0.1388630708674086,0.2634152421137012,-0.38071564106481426,0.3538892789646474,0.6579280920158564,-0.027209367623488745,0.5027093416701823,-0.16029709522535907,0.18003880940575503,0.10446920882921541,0.1641305581244069,0.5195005961909915,0.7295392151045622,-8.590754181211524e-91,0.23185588481902983,-0.16147568846363572,0.201177606590969,0.035623929008699026,0.007305887103661362,-0.27192202815516603,-0.0898751242308007,-0.10804902030584619,0.4472459179818501,0.014229506331465667,0.4446963042699069,-0.3920956261473072,0.05193855200324086,-0.268632100612469,-0.5777859429011262,-0.23474373653886663,-0.3660351190419621,-0.34547303565518955,0.5166229537039227,-0.021834416385053814,0.46897971482870054,0.0023118053553224356,0.3426875843232441,-0.5466731706276072,-0.04580877063603251,2.9895412093746154e-91,0.6694909016706637,-0.19567392590473281,0.46485663706360947,-0.0669143657160222,-0.2512870870841854,-0.07540145189176231,0.4194743414806566,0.17605987850219426,0.05430297592750471,-0.625185647905071,0.04180600283442865,-0.27948482108637696,0.4229718548654355,0.4903414647186537,0.26902458810917224,0.03539334402781677,-0.04967489364808704,-0.18778561318087228,-0.20097075770102224,-0.3367974465532663,-0.09268787991525691,0.49631382509001437,0.28337305046077255,-0.28005198045593566,-0.24527960761178563,-0.46776859180408925,-0.3192739167530133,-0.38518589637652156,0.5641552397416656,-0.3645282619650019,-0.12864307355986607,-2.1053989691268165e-91,-0.1115104599944997,0.13335767444851546,-0.3512189776663807,-0.14190258630492109,-0.19366947462464926,-0.01719633034044656,0.20727592209256324,-0.008112467175731091,-0.3827609446113429,-0.22580513245158507,-0.3060645986865935,0.03827689292779727,0.20343033942877925,-0.21331260665862506,0.024675118061611965,-0.3614074720941364,0.19455726308125199,0.04387089905934136,-0.1902832148613189,-0.0731495824856116,-0.67963011916319,0.27427280839016044,0.1036075712506439,0.032584694104344294,0.13738216968132558,1.1537266701181828e-90,0.28073147244990426,-0.41871351862174516,-0.17200645743072912,0.5340462886147825,0.5722257427738198,0.3889055812921687,-0.3303434605100346,0.45904786026166117,0.48632922524652855,0.6200324245897877,0.17084912576719805,-0.5991038125636424,0.18113079668169907,-0.8171282180423061,0.27497754154723675,0.7349917864683274,-0.7755036540727824,0.12465564749160146,-0.5813528354572531,-0.777095754269724,0.11033632253155844,0.2711499080041799,0.7720297849635499,-0.5742394177827986,-0.07608816780470229,-0.13562267726476745,-0.34927718308377015,-0.18999678447078386,-0.06959153487510593,-0.2804810694055074,0.10942043749615603,6.150888725017126e-91,-0.34004269426357814,-0.4978714506881734,-0.8995861873672695,-0.1306575294399269,0.31771047971862937,0.0490660791435469,0.12209354328425594,0.3378958056425724,-0.3977516460276869,0.05219780127463833,-0.05947912619476372,0.10345718119722819,0.0849965329917015,-0.03905969492469606,0.31239977771691496,-0.21861041944776677,-0.13053703220456414,-0.018683033691113158,0.009897422726242668,-0.0034918105789947806,0.4500367655271499,0.7431620269860508,-0.1613686596419379,-0.15896437451784237,0.07746355237269696,-9.789251302703495e-91,0.019647245280844643,0.1780588461718239,-0.04898484537805107,-0.49382758902152646,-0.5368243865816136,0.08011304641888722,0.37326525874513367,0.2018355657093184,0.26765791405201084,-0.02472943826599256,-0.05801557953330593,0.7920711094613087,-0.6178054286592813,0.47780203662656995,0.17253279026789867,0.17955831137840061,-0.025179665274356885,0.5091211724607174,-0.41325221942592566,-0.39143073249742727,-0.15949426378279935,-0.19902956196994417,0.24691264271666946,0.12003446885580765,-0.34695939762344535,0.7264469145723246,0.6929480005794183,0.31137066001731845,-0.5866437853568003,-0.8907426851408744,-1.257024992250815,8.326020719903575e-91,-0.01832089456088448,-0.44403757384846476,-0.2164528254793431,-0.23830547278881323,0.1890274545802998,-0.2685780970674963,-0.3163867020640412,0.08696786243154264,-0.1887206204966159,-0.1730121886258523,-0.2456124999313907,-0.08227154765281577,-0.19763083882150376,-0.4606216068645968,0.3719473891151118,-0.2889979131420804,-0.40816146499329653,0.3339773361043172,-0.33621403319086696,-0.27572853907027345,0.5074038254527028,0.38579549251824613,0.43959593648031503,0.1845611056337634,0.3536776606166742,9.642436993289917e-91,-0.37454397661883587,-0.032457512436121466,-0.06851512507913157,0.08428608804249807,0.16638649662734015,-0.36440224865223814,-0.8417445770638814,-0.24596652727716245,-0.21757088985458908,0.0575079124726009,-0.21349865578390817,-0.6267736429864336,0.5699576345377294,-0.7131393076135104,0.17621790197446385,0.05977927709515889,-0.015942288834250192,-0.137088267846352,0.5025145304918521,0.41799076248802847,0.6781764601602897,0.10677234600026275,-0.12982001931757156,0.06171713838628208,0.16627994260773143,-0.5395721098841043,-0.4160039998147002,-0.24212990169490747,0.5683806819590183,0.9022411260107204,1.1078803720559556,-4.415006097670612e-92,-0.00527574921219638,0.7557845929359774,0.882551435382789,0.8668395287229894,-0.07293222280030003,0.23966670963999737,-0.02706240136685564,-0.14800771131519577,0.5360677875670041,0.3723921039085167,0.7548889448221299,-0.10207266758078512,-0.11902609336846448,0.5318341083926335,-0.33341546268638717,0.33515918694859054,0.3783540592867009,0.08348553056905385,0.1266993760881261,0.2269621679020979,0.13395882437453088,-0.6158500092799241,0.11809642647802171,-0.1375668152747973,0.1882644742030341,-1.9777679701738885e-91,-0.11849559761731132,0.25952127799688723,0.019674210221392312,-0.7532947111512118,-0.669866791225807,0.5490304272444257,0.8117902116805695,0.01657371606644915,-0.10237618056304704,0.08619245380537677,0.24868109868344188,0.4726567778626102,-0.03065842316359284,-0.04457371147844926,0.5071779603462738,0.029296424010419823,0.6187388045503796,-0.12015909548731997,0.06615378204225604,0.6854635995959732,-0.027117328917855812,-0.27382963900956686,-0.018391070233768896,0.5048625830471756,0.06019207723736924,0.46226926141429947,0.6687131266625606,0.4049107867762025,-0.8526868419569349,0.4205256442571833,0.2143268451757014,-9.95587505721185e-91,0.8398930575500363,-0.17241501746056986,0.35904671943825556,-0.11969796769139514,-0.007969076988937061,0.23459571394281287,-0.3232294261810873,-0.26949185717771795,0.13169576980575703,0.0516788918852792,-0.2732719312693744,0.0021281999267104825,-0.34354572880758777,0.36444356246041903,-0.23599419717468972,-0.012522650421142425,0.4009861039929961,0.29997341324427534,-0.0398380992126753,0.1991931601052446,0.17749342174470067,-0.7599759231831827,0.720284563721362,0.2036859593059498,0.007865329768608148,-9.51079603566715e-92,-0.20736307622741337,0.2285539381173723,-0.1485290608488537,0.5355185553841862,0.6026909908879177,-0.47829855314487185,-0.5895023518675937,0.19313708597549697,0.20763330105904101,0.3883923377800432,-0.06100119270381668,-0.38844864049954997,0.1358608316754095,0.12103258373993651,0.02849750508873765,-0.11486572061783237,-0.421360808656398,0.2492279730823612,-0.26243753325275754,-0.8688119865322527,-0.06159820190020747,0.29822386815237784,0.023717541811338047,-0.5467892483649988,-0.12126029980161107,-0.4793935586554694,-0.23565204489315836,-0.39995794535889917,0.48444166645201786,0.07400181577094563,0.518115742955572,-1.2028353968772102e-91,0.015974030038719573,-0.20921897130528455,-0.36374878107998604,-0.23800751170786488,0.1667684279889082,-0.02073688948430457,0.08455552854683696,0.4143269355254252,-0.22085563005338124,-0.023292242391474687,0.11628927401573645,-0.0035226913594167465,0.23793852979813962,-0.3017593429959184,0.31742365965788977,-0.11915926021638018,-0.19660165308252545,-0.17641476562656053,-0.12494132248273584,-0.06929567879499973,0.14494324794490168,0.602003796285288,-0.32595867061478395,-0.3249488152122694,0.17487016136837572,1.0635073831375935e-90,0.23715203980188704,0.09743929240273104,0.06391419293864686,-0.003948882188586153,0.1087869308662655,-0.15727358624646798,-0.26235165372407715,0.05072119416735977,0.06824728326940431,0.303676015861339,0.3736467954367075,0.2681584958226948,-0.29593408885696265,-0.20624006226610375,0.15938602563046556,0.039300922120280614,0.01301065015898095,0.19683374041945378,-0.008800819475785256,0.4013003014082283,0.15877677964688078,-0.043914437906364436,0.2550358753779478,-0.06734947628347365,-0.1884426097247518,-0.12728616844660323,0.3183518080098837,-0.08686498258858778,-0.2932360480570364,0.02107494121776456,-0.025311226878481387,9.757139109718514e-91,0.08165819290658269,0.10815666397228624,0.05107344295647181,0.031585386734442195,-0.07733294662577964,0.1801483801285159,-0.025564989355242648,0.16354881682018552,-0.06913031647357322,-0.0920666867106601,0.04908643404713821,0.19750807589615715,0.2512262411413178,0.00822782768315089,0.2674863556689995,0.13239013512155265,0.05342540744618764,0.27813514092777886,-0.18937826947455233,0.15903663584051936,-0.14369570156809863,0.01178725306534428,0.13346726567057413,0.5493833159667088,-0.27330043902473244,-2.1941553460854144e-91,-0.5871538838073773,0.20388039354379825,-0.23185982642413935,0.45921680347669286,0.7009819993141578,0.3979465536675238,-0.07498984817762241,0.1878030839864452,0.30925055351204456,0.9813604110277329,0.11143332650106928,0.5397163243582069,-0.6258354909809056,0.45668727427016953,0.512529201767097,0.529668856948167,1.003876749058716,-0.02923284263585524,0.15927092942042526,0.6376648204040043,-0.07962739879590361,-0.07467980470154928,-0.6816813512491954,0.2492117744378723,0.4840158939079062,-0.02717899102656945,-0.22530902514818463,0.10400923910761965,-0.9340641627622038,-0.1891786699999905,0.3563067868094114,1.0030057114083516e-90,0.005711793962463843,0.387545130793074,-0.1874023536750367,-0.2666131354882032,0.5236977652304889,-0.2351520042668929,-0.23312216662683655,0.1178144703361466,-0.2138540009247749,-0.3466720196992538,-0.01359681729976783,-0.10212676392181162,-0.43277393383644686,-0.024599500474415274,-0.05276301592803243,0.19669052629604072,0.4876540883797753,-0.005937806599399728,0.48392830155640904,0.01560157818589734,0.9233863745302774,0.5290222395822723,-0.17741846008073456,0.2513746800369154,0.019881476379187534,1.8024968385659556e-90,0.0026660820679811925,0.08110203467313236,-0.022467862077452945,-0.7621905652422991,-0.8570314398708584,-0.0017862406252876846,0.013753112221231035,-0.10748651550938686,0.002620352656696832,-0.06314952909179562,-0.14728451752784227,0.10105115301654287,0.06645963619580256,0.466953307393601,0.4068176627241894,0.6648611501215581,0.05709242952010422,0.4830947490490453,0.22484740994654223,-0.8124261520366437,-0.2266702862833405,0.18245775051265525,-0.27769125716289284,-0.37045566717277495,-0.39197865974783574,0.48836108463889594,-0.21918447694119025,0.02643223832004623,0.007560216259820794,1.0269320172145786,0.6204695305232667,1.1917163951785883e-90,-0.35417586471925194,0.2749557029471911,0.3132498172222695,-0.033348182617894524,-0.07036327577120442,-0.0571363699098714,0.05952136646865567,0.3811155250914833,-0.1882489773891194,0.12304861341403683,-0.010208842014633004,0.010874904441709302,-0.3081166811491837,0.04651951899740737,0.36027540767316335,-0.06679912203030908,1.1665395004581054,0.00296260470822603,-0.3416410052697489,0.009510218049666218,0.17911429370695942,-0.20688641865010782,-0.5814024721043662,-0.6216005702637769,0.39784752260614786,1.263853708896103e-91,0.020834354705789013,-0.019201284927272192,-0.04788187587811122,0.37689602581047627,0.30045811127464384,0.2871583226033984,-0.5329267540226623,0.19814303161756222,0.301526509061147,-0.2685442693813275,-0.6131999624309128,-0.24909919486777313,-0.1983580949393275,0.4263083408933322,-0.22395102337546974,0.8537545561513447,-0.6988529000055638,-0.12786335086691936,-0.5931833646199249,-0.7903301401155045,-0.08686505770635006,0.4610455380465536,-0.797557045972782,-0.1624462372048905,0.15136346887527735,-0.0085874080858079,-0.18152328237424134,0.22722110760745418,-0.5446350151905742,0.6381594659983901,0.39747981258806725,4.4884904779585526e-91,-0.33627487936594036,0.13448257420824153,0.3142366531240515,0.6552078338425912,0.1585690396572679,0.23512991918331438,-0.4501401266874601,0.09432209666177024,-0.43659484563280665,-0.32676548887803186,-0.5598482606560047,-0.34088348714387295,-0.12878432902450482,0.2248701539834208,-0.034725127956726214,-0.11320884288307656,0.9717442916352491,-0.13295580752281563,0.11654979432904626,-0.5673283774061058,-0.3780811078713681,-0.5483765494916503,-0.7869745557176984,-0.766274513042571,0.25886641625389556,2.3076790983929666e-91,0.654580518745271,0.07184875434710093,0.5677359906666212,0.4720134954846798,0.4969550464282053,-0.1713222618169069,-0.05657405213085231,-0.4275201617018624,-0.5064180626018816,0.028980555737044753,0.10759068476223013,-0.30189130902294753,0.6820405705645158,-0.16215282457165295,-0.2708278174869859,-0.2635960765860127,0.23118666521215106,-0.2485556471999468,0.05003216385130148,0.756868948528893,-0.04302030553953185,0.552605137005571,-0.4773836382491078,-0.17249878584494382,-0.03897873902065813,0.2712717931335488,0.18606388667053866,-0.0594339528492102,0.2546344683763776,-0.6289192602504557,-0.26259573773482126,-2.3015168842871923e-90,0.3589100423524364,-0.058496134133108564,-0.2809804387763758,-0.1438348252565477,-0.15855574377602152,0.09919203435231597,-0.22077326891037372,-0.10546754430935955,0.25353394264988843,0.3992176711980099,0.11192316390104248,-0.0452939473722979,0.2374580215028302,0.2994347712848485,-0.16675570828549943,0.08992969263902499,0.2697259754657083,-0.23606153313382547,0.018391552101271136,-0.036192470110880365,-0.10563037734426203,0.5744067784439361,-0.05845377133928971,-0.24204908345695908,0.6911592561765009,8.8004157115302e-91,0.033400185524729294,-0.22252687792545678,0.351129385945148,-0.30348891138612416,-0.05571631089752014,-0.3367872701503407,-1.0152458306567997,-0.23791142844632085,-0.4680780495405164,-0.21110082775855182,0.2776233648904033,-0.5952553374362196,0.26715058316447265,-0.08024504642662864,-0.8461096969815187,-0.16505331280472704,-0.24071491499497566,0.1629172645473304,-0.17082207394525348,0.03042780811096498,0.3148131343766281,0.07053512416753574,0.978953411721151,-0.08815736899749624,0.5067662848753524,-0.19690001464406512,0.21033926514392498,-0.30138918872898335,-1.2939272516601594,0.10902108131221497,0.3003486241242379,-1.238290223932719e-90,0.6302893907967811,-0.2808736288334574,-0.7517649458423042,-0.8576882097013921,0.01054493561060435,-0.26712313098136575,0.4467509501927122,0.5059758423877925,0.10530069577697915,0.012248385421916719,0.29984717029911073,-0.006367457945062845,0.11963842168456855,0.11703761290825956,0.06159746917328973,-0.015837706925235142,-0.38643336609938816,0.0053457369416173555,0.5552713053401547,0.19831644993264486,-0.13687516666299399,0.4607686584433037,-1.236974301308826,0.20696983354098974,-0.022305068289499574,3.329500843750087e-91,-0.5232941360871712,0.12219761021537288,-0.3745953257181762,-0.48704647322406724,-0.6263102070972048,-0.25704517632584567,0.3380369637820191,0.2894685889842754,0.41292512543349225,-0.5029233455368926,-0.25773100442805724,-0.14800538022148743,-0.5791847002222409,-0.17438381415025622,-0.17386944963754694,0.05662152139368762,-0.058759345184595836,0.0832065915694677,0.23056896866168577,-0.6877646229874318,-0.05295599353743195,0.20712597024432106,0.6136447317200461,0.12751613804546721,0.07041745659029787,-0.3730789555987903,-0.6764126725806205,-0.8466950118752509,1.0043411153635728,-0.2075216809756946,-0.44783628592139807,5.172486224292649e-91,-0.1437883940466162,0.5385547208174021,-0.062409512886557446,-0.2697988578302048,0.057493212672162036,0.49015647624978537,0.3017037786475433,0.11747452183311918,-0.19180168697232985,-0.15870038385969673,-0.1864564925164429,0.1759645283443076,0.09990443908351423,-0.5257638009559712,0.08921169662578396,0.16273630967586572,-0.003970959365034978,0.02187184918894842,0.038474060840639646,-0.06257873084775617,0.5078700946133827,-0.1307449334330125,0.4691741740035473,-0.9937460892349522,0.7424516351539849,-4.767762681394234e-91,-0.03125705800569676,0.17062072012014412,0.4461163829687297,0.07607093619545281,0.21857046286585813,0.3103950155274109,0.11689021047523619,0.2500044946387606,0.17791471410478246,0.25684638238832147,-0.006468603382618206,-0.33019619135378403,-0.6794331150536055,0.22271810724608795,-0.8306123235988009,-0.439377978679793,0.7192234778296055,-0.5525717882755982,-0.21677236265344363,-0.42538258530536555,0.05442718029454145,-0.2629824400695562,-0.005148184097453679,0.33368284707874646,-0.22970303706044626,1.193090050277695,0.9002015035555616,0.34753875430942466,-0.8897830697070515,0.32433500138983434,-0.12891236664858272,-7.310092169566683e-91,0.5141607420406777,0.07329949770349861,0.4988291825790951,0.09248766979097008,0.11125752079358749,-0.02778336237461543,-0.20942668444808296,-0.4044036800310293,-0.0032166561825938767,0.3205363435748413,-0.3074449936482411,0.023580771859122607,-0.15204510968543053,0.6378453429315302,-0.4115677970018648,0.004209322554397984,0.8178486854646575,0.2842721741637622,-0.20461863442609526,-0.02721331353545517,0.2126530517584159,-0.6897595482056453,-0.17256755061880324,-0.3977415473654898,0.19104770562893988,-1.2182727776420906e-91,0.20498595728291288,-0.18487654339786294,0.014555612478918194,-0.34263536794391874,-0.2699009773625862,0.3740189659615058,0.4734444394352517,-0.39239844406218877,-0.2420604999427245,0.2512253906873432,-0.12777119481549823,0.8801059193586936,-0.6693738915610018,-0.3878804680077453,-0.17952982835932338,-0.741897309418722,0.42447059821411215,0.04224115866056776,-0.1012087299224523,-0.22059407782788754,-0.31236485338366665,0.02570014648603566,0.12391955348033674,-0.46495145254040604,0.0168322571603097,0.33090454741202857,-0.3355881652389302,-0.17034498443447474,-0.3269772232230153,0.6833452291633249,0.08010855182526691,9.882795593495057e-91,0.07716103806091994,-0.5514150882041599,0.5511500779530948,0.06267588150768856,-0.4224338975626532,-0.06856900386487184,-0.035971701617184534,-0.15829345153680377,-0.06705333077046753,-0.24391812030455137,-0.6293327546283247,0.03953618260728449,0.16728774799157223,-0.3644695168950434,-0.06513776675525987,-0.36115978476491734,0.3112228126003273,-0.005570248077968949,0.014652565644209973,-0.006437734707471331,-0.6088399315148963,-0.6809722472433607,-0.06580705027680066,0.4093431063968148,-0.19950672285739807,-1.9988580959284214e-90,-0.15333747404488754,-0.8709364469681588,0.05625298635401639,0.023089014800188417,-0.15830834976996516,0.0593083681472258,0.2742570106602344,0.1305822775791639,0.1265825398530058,-0.19725888973894531,-0.2987205906678571,1.0776054053252042,-0.632777555947092,0.8845739391697063,-0.2005464402364351,-0.6754560101057621,0.3182766461852534,0.19119215405397216,0.5256674999549721,-1.2103901581556162,-0.07273933180758392,-0.8351586714097677,0.8055950291904821,0.09255608001915924,0.7162207646305881,0.12621868906628753,-0.3738105369544923,-0.21370308054417889,-0.0824324413107443,-0.6482828475711215,-0.08335381837443241,2.0636038807803546e-91,0.11136774265828069,-0.11678804833835744,-0.3510404815172115,-0.5194344824195172,-0.8351924243043991,-0.3519814072451497,-0.16661286134015357,0.1745751337629906,-0.4161531934616716,-0.1990216281887164,-0.336586707713151,-0.013753480352948606,-0.028131433803615727,-0.4781380577749959,0.15515715124575394,0.423729790802209,-0.03930462382980015,-0.36891973771306913,0.6876209076603764,0.10255234574202804,0.6208384115437264,0.7503138470519336,0.32788268061624126],
  b1: [0.22695656439279357,-0.07262329991421462,0.14267089830398094,-0.3071574901495968,-0.18473565096311212,-0.16059853111752434,-0.2945415080544183,0.005445756800708218,-0.10787810088437373,0.14464387439986578,-0.07819165623466001,0.17091135474117913,-0.1191753408457309,0.13998207700166673,0.09734861583536722,-0.03256783776571334,0.09790666608853599,-0.30075603764119374,0.027795140973965512,0.2590894815780962,-0.023777108533645657,-0.2129308540178355,-0.23690696251983928,-0.021289513374422513],
  W2: [1.039374820691119,-0.9019761598154565,1.211864647511723,1.1408475336793313,1.325010450087626,2.4024962946101454,-1.2200196313053888,1.1048294388704045,-0.9682505160563514,-1.5880500927138002,-1.470552790604585,1.510284616047632,1.125451337289876,-0.767193957559257,-0.4879877325130846,1.485933860768174,-1.4121773094483099,-1.5978125239752428,1.0706873949472406,1.6833292908764466,-1.2063028654158199,1.2868398317457352,1.2530739256563939,1.5640110108805152],
  b2: -4.4804628818027667e-10,
  bury: { w: [4.727,-3.746,0,-9.381,-3.342,-0.375,-0.415,-0.375], b: 6.514 },
};

});
__def("ai/hand-plan", function (exports, __require, module) {
/** 自己剩余手牌的兑现路线。只接收自己的牌和公开威胁判断，不接收对手手牌。 */
'use strict';

const { parseCombo, pointsOf, domainOf, strengthInDomain } = __require('engine/combo');

const playKey = (cards) => cards.map((c) => c.id).sort().join('|');

function handUnits(hand) {
  const groups = new Map();
  for (const c of hand) {
    const key = `${c.suit}-${c.rank}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const units = hand.map((c) => [c]);
  for (const cards of groups.values()) {
    for (let i = 0; i + 1 < cards.length; i += 2) units.push(cards.slice(i, i + 2));
  }
  return units;
}

/** 同一张牌只计一次；先兑现安全分对，再计算未被占用的安全单张。 */
function cashPlan(hand, ti, cfg, canBeat) {
  const safe = handUnits(hand).filter((cs) => !canBeat(parseCombo(cs, ti, cfg)));
  const used = new Set();
  let points = 0;
  const runs = [];
  safe.sort((a, b) => b.length - a.length || pointsOf(b, cfg) - pointsOf(a, cfg));
  for (const cs of safe) {
    if (cs.some((c) => used.has(c.id))) continue;
    cs.forEach((c) => used.add(c.id));
    points += pointsOf(cs, cfg);
    runs.push(cs);
  }
  return { points, runs, safe };
}

/** 按手中单/对结构估计需要几次出牌，不随当前候选张数跳变。 */
function handTempo(hand) {
  return hand.length - handUnits(hand).filter((cs) => cs.length === 2).length;
}

/** 保守甩牌视图：每家只放公开信息仍允许它持有的牌，未知底牌不冒充已知。 */
function publicPlayView(state, viewerIdx, unseen, knowledge) {
  const ti = state.trumpInfo;
  return {
    config: state.config,
    trumpInfo: ti,
    currentTrick: state.currentTrick,
    players: state.players.map((p, seat) => {
      if (seat === viewerIdx) return { hand: p.hand };
      const seen = new Set();
      const ranges = knowledge && knowledge.seats[seat].domains;
      const hand = unseen.filter((c) => {
        if (!ranges) return true;
        const range = ranges.get(domainOf(c, ti));
        if (range.count.max === 0) return false;
        const key = `${c.suit}-${c.rank}`;
        if (range.pairs.max === 0 && seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return { hand };
    })
  };
}

/** 模拟中的末墩牌力：单张与对子分开比较，副对必须有领出入口。 */
function controlValue(hand, ti) {
  let value = 0;
  for (const cs of handUnits(hand)) {
    const c = cs[0], trump = domainOf(c, ti) === 'TRUMP';
    const strength = strengthInDomain(c, ti);
    const v = trump ? Math.max(0, (strength - 910) / 30) + (cs.length === 2 ? 3 : 0)
      : cs.length === 2 ? 1.5 + strength / 14 : strength >= 14 ? 1 : 0;
    value = Math.max(value, v);
  }
  return value;
}

module.exports = { playKey, handUnits, cashPlan, handTempo, publicPlayView, controlValue };

});
__def("ai/memory", function (exports, __require, module) {
/**
 * ai/memory.js —— 记牌器：已出牌 / 剩余牌 / 分牌统计跟踪（P1 困难难度用，结构先行）。
 *
 * 事件订阅 logger 或直接从 GameState 派生（纯函数）：
 *   - 已出牌（completedTricks + currentTrick）
 *   - 各域剩余张数（108 - 已出 - 自己手牌）
 *   - 分牌已出统计
 */

'use strict';

const { pointValue } = __require('engine/card');
const { domainOf } = __require('engine/combo');

/**
 * 从状态构建记牌视图。
 * @param {object} state GameState
 * @param {number} viewerIdx 观察者（AI）视角
 * @returns {object} memory view
 */
function buildMemory(state, viewerIdx) {
  const cfg = state.config;
  const played = [];
  state.completedTricks.forEach((t) => {
    t.plays.forEach((p) => played.push(...p.cards));
  });
  if (state.currentTrick) {
    state.currentTrick.plays.forEach((p) => played.push(...p.cards));
  }
  const myHand = state.players[viewerIdx].hand;

  // 剩余牌 = 全副牌 - 已出 - 我的手牌（对其他三家可见性=概率分布）
  const total = 54 * cfg.deckCount;
  const playedKeys = new Map();
  played.forEach((c) => {
    const k = `${c.suit}-${c.rank}`;
    playedKeys.set(k, (playedKeys.get(k) || 0) + 1);
  });
  const myKeys = new Map();
  myHand.forEach((c) => {
    const k = `${c.suit}-${c.rank}`;
    myKeys.set(k, (myKeys.get(k) || 0) + 1);
  });

  // 分牌统计
  const pointsPlayed = played.reduce((s, c) => s + pointValue(c, cfg), 0);
  const pointsInHand = myHand.reduce((s, c) => s + pointValue(c, cfg), 0);

  // 按域统计已出
  const playedByDomain = { TRUMP: 0, S: 0, H: 0, C: 0, D: 0 };
  played.forEach((c) => {
    if (state.trumpInfo) playedByDomain[domainOf(c, state.trumpInfo)]++;
  });

  return {
    playedCount: played.length,
    played,
    pointsPlayed,
    pointsInHand,
    totalPoints: total / 54 * 100, // 每副 100 分
    playedByDomain,
    remainingCount: total - played.length - myHand.length,
    isKeyPlayed: (key) => (playedKeys.get(key) || 0) >= cfg.deckCount,
    remainingOfKey: (key) => Math.max(0, cfg.deckCount - (playedKeys.get(key) || 0) - (myKeys.get(key) || 0))
  };
}

module.exports = { buildMemory };

});
__def("ai/public-knowledge", function (exports, __require, module) {
/** 闲家公开记牌：各门剩余分、各席位持牌/对子范围。未知底牌始终占一个独立牌仓。 */
'use strict';

const { buildDeck } = __require('engine/deck');
const { domainOf, parseCombo, strengthInDomain } = __require('engine/combo');
const { pointValue } = __require('engine/card');

const DOMAINS = ['TRUMP', 'S', 'H', 'C', 'D'];
const sum = (xs, fn) => xs.reduce((n, x) => n + fn(x), 0);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function project(cells, total) {
  for (let pass = 0; pass <= cells.length; pass++) {
    const delta = total - sum(cells, (b) => b.expected);
    if (Math.abs(delta) < 1e-8) break;
    const free = cells.filter((b) => delta > 0 ? b.expected < b.max - 1e-9 : b.expected > b.min + 1e-9);
    const weight = sum(free, (b) => Math.max(0.01, b.expected));
    if (!weight) break;
    free.forEach((b) => { b.expected = clamp(b.expected + delta * Math.max(0.01, b.expected) / weight, b.min, b.max); });
  }
}

function bottomPointBound(domains, row, size, descending) {
  let total = 0, used = 0;
  const extra = [];
  DOMAINS.forEach((d, j) => {
    const values = [];
    for (const e of domains.get(d).entries) for (let i = 0; i < e.n; i++) values.push(e.points);
    values.sort((a, b) => descending ? b - a : a - b);
    const b = row[j];
    total += values.slice(0, b.min).reduce((n, p) => n + p, 0);
    used += b.min;
    extra.push(...values.slice(b.min, b.max));
  });
  extra.sort((a, b) => descending ? b - a : a - b);
  return total + extra.slice(0, Math.max(0, size - used)).reduce((n, p) => n + p, 0);
}

function buildPublicKnowledge(state, viewerIdx, mem) {
  const cfg = state.config, ti = state.trumpInfo;
  const hand = state.players[viewerIdx].hand;
  const domains = new Map(DOMAINS.map((d) => [d, {
    entries: [], unseen: 0, unseenPoints: 0, remainingPoints: 0, remainingPointCards: 0
  }]));
  const keys = new Set();
  for (const c of buildDeck(cfg)) {
    const key = `${c.suit}-${c.rank}`;
    if (keys.has(key)) continue;
    keys.add(key);
    const n = mem.remainingOfKey(key), pts = pointValue(c, cfg);
    const dom = domains.get(domainOf(c, ti));
    dom.entries.push({ key, n, points: pts, strength: strengthInDomain(c, ti) });
    dom.unseen += n;
    dom.unseenPoints += n * pts;
    dom.remainingPoints += n * pts;
    if (pts > 0) dom.remainingPointCards += n;
  }
  for (const c of hand) {
    const dom = domains.get(domainOf(c, ti)), pts = pointValue(c, cfg);
    dom.remainingPoints += pts;
    if (pts > 0) dom.remainingPointCards++;
  }

  const voids = Array.from({ length: 4 }, () => new Set());
  const noPairs = Array.from({ length: 4 }, () => new Set());
  const tricks = (state.completedTricks || []).concat(state.currentTrick ? [state.currentTrick] : []);
  for (const t of tricks) {
    const lead = t.leadCombo;
    if (!lead || lead.type === 'eight') continue; // 八张同点甩有独立跟牌规则
    for (const p of t.plays) {
      if (p.playerIdx === t.leadPlayerIdx) continue;
      const followed = p.cards.filter((c) => domainOf(c, ti) === lead.suit);
      // 半跟说明该家当时已经出尽该门，此后不会再摸牌。
      if (followed.length < lead.n) voids[p.playerIdx].add(lead.suit);
      if (cfg.mustFollowPairAsPair && lead.type === 'pair') {
        const combo = parseCombo(p.cards, ti, cfg);
        if (followed.length < 2 || !combo || combo.type !== 'pair') noPairs[p.playerIdx].add(lead.suit);
      }
    }
  }

  const current = state.currentTrick ? state.currentTrick.plays : [];
  const playedNow = (seat) => sum(current.filter((p) => p.playerIdx === seat), (p) => p.cards.length);
  const beforeTrick = hand.length + playedNow(viewerIdx);
  const seats = Array.from({ length: 4 }, (_, seat) => ({
    handCount: Math.max(0, beforeTrick - playedNow(seat)), domains: new Map()
  }));
  const groups = [];
  for (let seat = 0; seat < 4; seat++) {
    if (seat !== viewerIdx) groups.push({ seat, size: seats[seat].handCount });
  }
  groups.push({ seat: 4, size: cfg.bottomCards }); // 不读取 state.bottomCards
  const balanced = sum(groups, (g) => g.size) === mem.remainingCount;
  const bounds = groups.map((g) => DOMAINS.map((d) => {
    const dom = domains.get(d);
    let max = Math.min(g.size, dom.unseen);
    if (g.seat < 4 && voids[g.seat].has(d)) max = 0;
    if (g.seat < 4 && noPairs[g.seat].has(d)) {
      max = Math.min(max, dom.entries.filter((e) => e.n > 0).length);
    }
    return { min: 0, max };
  }));
  // 行和=每家剩余张数，列和=全副未见张数。反复收紧，底牌容量也必须参与。
  let consistent = balanced;
  if (balanced) {
    for (let pass = 0; pass < 32; pass++) {
      let changed = false;
      const tighten = (cells, total) => {
        const lo = sum(cells, (b) => b.min), hi = sum(cells, (b) => b.max);
        for (const b of cells) {
          const min = Math.max(b.min, total - hi + b.max);
          const max = Math.min(b.max, total - lo + b.min);
          if (min > max) { consistent = false; return; }
          if (min !== b.min || max !== b.max) changed = true;
          b.min = min; b.max = max;
        }
      };
      bounds.forEach((row, i) => tighten(row, groups[i].size));
      DOMAINS.forEach((d, j) => tighten(bounds.map((row) => row[j]), domains.get(d).unseen));
      if (!consistent || !changed) break;
    }
  }
  const dealerIdx = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  // 软估计也须遵守每家容量和全副牌守恒；不把独立持主份额当成联合概率。
  groups.forEach((g, i) => DOMAINS.forEach((d, j) => {
    const share = d === 'TRUMP' && g.seat === dealerIdx
      ? Math.min(0.8, 0.57 + Math.max(0, (state.contractScore || 90) - 90) * 0.02)
      : g.size / Math.max(1, mem.remainingCount) * (g.seat === 4 && d === 'TRUMP' ? 0.2 : 1);
    const b = bounds[i][j];
    b.expected = clamp(domains.get(d).unseen * share, b.min, b.max);
  }));
  if (consistent) {
    // 残局多家缺门、底牌接近强制分配时收敛较慢，仍须满足各家容量；收敛即停。
    for (let pass = 0; pass < 4096; pass++) {
      bounds.forEach((row, i) => project(row, groups[i].size));
      DOMAINS.forEach((d, j) => project(bounds.map((row) => row[j]), domains.get(d).unseen));
      if (bounds.every((row, i) => Math.abs(sum(row, (b) => b.expected) - groups[i].size) < 1e-7)) break;
    }
  }
  groups.forEach((g, i) => {
    if (g.seat === 4) return;
    DOMAINS.forEach((d, j) => {
      const dom = domains.get(d);
      const b = consistent ? bounds[i][j] : {
        min: 0, max: voids[g.seat].has(d) ? 0 : Math.min(g.size, dom.unseen)
      };
      const possiblePairs = sum(dom.entries, (e) => Math.floor(e.n / 2));
      const pairMax = noPairs[g.seat].has(d) ? 0 : Math.min(possiblePairs, Math.floor(b.max / 2));
      const keyCount = dom.entries.filter((e) => e.n > 0).length;
      const pairMin = pairMax === 0 ? 0 : Math.max(0,
        Math.ceil((b.min - keyCount) / Math.max(1, cfg.deckCount - 1)));
      // 仅为估计：庄家选主的持主富集先验；所有判断「不能毙」都只用严格上界。
      const expected = consistent ? bounds[i][j].expected
        : clamp(dom.unseen * g.size / Math.max(1, mem.remainingCount), b.min, b.max);
      const pairExpected = possiblePairs * expected * Math.max(0, expected - 1)
        / Math.max(1, dom.unseen * (dom.unseen - 1));
      seats[g.seat].domains.set(d, {
        count: { min: b.min, max: b.max, expected },
        pairs: { min: pairMin, max: pairMax, expected: clamp(pairExpected, pairMin, pairMax) }
      });
    });
  });
  for (const d of DOMAINS) {
    const mine = hand.filter((c) => domainOf(c, ti) === d), byKey = new Map();
    mine.forEach((c) => { const k = `${c.suit}-${c.rank}`; byKey.set(k, (byKey.get(k) || 0) + 1); });
    const pairs = sum([...byKey.values()], (n) => Math.floor(n / 2));
    seats[viewerIdx].domains.set(d, {
      count: { min: mine.length, max: mine.length, expected: mine.length },
      pairs: { min: pairs, max: pairs, expected: pairs }
    });
  }
  const bottomRow = bounds[bounds.length - 1];
  const pointMin = bottomPointBound(domains, bottomRow, cfg.bottomCards, false);
  const pointMax = bottomPointBound(domains, bottomRow, cfg.bottomCards, true);
  const bottom = { size: cfg.bottomCards,
    domains: new Map(DOMAINS.map((d, j) => [d, { ...bottomRow[j] }])),
    points: { min: pointMin, max: pointMax, expected: clamp(35 * cfg.deckCount / 2, pointMin, pointMax) } };
  return { domains, seats, voids, noPairs, consistent, dealerIdx, viewerIdx, bottom };
}

module.exports = { buildPublicKnowledge };

});
__def("ai/strategy-greedy", function (exports, __require, module) {
/**
 * ai/strategy-greedy.js —— 公开记牌、策略推演与限预算残局搜索。
 *
 * 铁律（架构 §8.9）：
 *   1. 出牌候选 = engine.validate.legalMoves(公开决策视图, idx)，甩牌不查询真实暗牌；
 *   2. 选定后在同一视图 validatePlay 二次校验；规则引擎执行时仍作最终裁决；
 *   3. 绝不手改 GameState。
 *
 * 策略要点：
 *   - 亮主：对级牌/对王必抢；单级牌首局倾向早亮；
 *   - 埋底：主强（≥1/3 手牌为主或有大拖）→ 分牌埋底藏分；主弱 → 埋短门废牌；
 *   - 出牌（贪心打分）：
 *     · 领出：庄家/主多 → 大拖/大对清主；顶主守底（非末墩不领「剩余牌
 *       无敌」的顶主——单大王换不来分，留作后手压分墩与末墩抠底）；
 *       攻方末墩意识（剩 1 墩且能赢 → 最大牌抠底）+ 末墩储备
 *       （剩 ≤5 墩不把无敌大主花在小分墩上，留力抠底）
 *       + 配合领出（往庄家示缺门领空牌逼烧主——三家主牌碾压一家）；
 *     · 跟牌：末家必赢 → 甩分牌收分；能小赢 → 最小能赢牌；赢不了 → 垫最小/喂分给稳赢队友；
 *       结构防守：闲家垫单、整对垫牌、领单与前期接力统一计对子成本
 *       （AI_ATTACKER_PAIR）；庄家垫牌/领出拆对罚 + JQKA 大单保护（AI_PAIR）、
 *       主牌战已输（三家主牌耗尽/庄家仍持主）即刻满分防守——垫牌保
 *       副牌无敌大牌、抢分豁免省牌罚（AI_SWEEP）；
 *     · 缺门：主牌将吃时，若庄家已缺门且尚未出牌，比较各档主牌防超毙，
 *       同时考虑桌面分和后位队友可能跟出的分牌。
 */

'use strict';

const { legalMoves, validatePlay } = __require('engine/validate');
const { parseCombo, domainOf, pointsOf, strengthInDomain } = __require('engine/combo');
const { resolveTrick } = __require('engine/trick');
const { pointValue, sortHand } = __require('engine/card');
const { buildMemory } = __require('ai/memory');
const { buildPublicKnowledge } = __require('ai/public-knowledge');
const { buildThrowCooperation, clearanceValue } = __require('ai/throw-cooperation');
const { buildSuitControl, suitControlCost } = __require('ai/suit-control');
const { playKey, handUnits, cashPlan, handTempo, publicPlayView, controlValue } = __require('ai/hand-plan');
const { createRng } = __require('utils/random');

/** 将吃意愿门槛（墩内已有分） */
const TRUMP_IN_THRESHOLD = 10;

/** R5 残局求解预算（确定性：枚举上限 / 固定种子采样数 / 节点上限 / 剪枝宽度） */
const R5_ENUM_CAP = 240;
const R5_ENUM_NODE_CAP = 300000; // 枚举递归节点预算（缺门剪枝致结果稀产时的裸搜护栏）
const R5_SAMPLE_N = 48;
const R5_NODE_CAP = 120000;
const R5_K_ROOT = 6;
const R5_K_NODE = 3;
const R5_RNG_SEED = 20261024;

/** R3 PIMC 推演预算（确定性：固定种子采样 / 根候选宽度 / rollout 候选宽度 / rollout 步数总预算）
 * 采样数随手牌（≈rollout 长度）递减：实测 h≤6 时单决策 ~6ms、h≤10 约 ~100ms，
 * 每局触发 ~2.7 次，真机预算藏在 AI 思考延时内。 */
const R3_SAMPLES = { 4: 24, 6: 16, 8: 12, 10: 10 }; // h 上限 → 采样数
const R3_K_ROOT = 4;
const R3_TAU = Number(envFlag('AI_R3_TAU') !== undefined ? envFlag('AI_R3_TAU') : 8); // 覆盖阈值：最优候选期望 V 须优于贪心选择这么多分（v1 跟牌扫 τ∈{0,3,5,8,10,12} 定 10；v2 加领出覆盖后重标定 8：τ=8 攻方 −0.3pp 且庄家不动，τ=5 跟牌噪声覆盖伤庄家 −0.5pp）
const R3_ROLLOUT_K = 8;
const R3_EVENT_CAP = 2400;
const R3_RNG_SEED = 20261025;

/** R4 情报先验：庄家自选主花色 → 持主天然富集——400 局实测（h=5/8/12 稳定）
 * 合同 90 庄家占未见主牌 ~57%、合同 100 ~75%（均匀采样只给 ~25%）。
 * 重要性重采样：采 3× 候选，按「庄家持主数偏离目标」升序罚取前 N。 */
const R4_SHARE_BASE = 0.57;
const R4_SHARE_SLOPE = 0.02; // 合同每高 1 分 +2pp
const R4_SHARE_CAP = 0.8;

/** R7 选主 rollout 预算（确定性：固定种子采样数 / 单局 transition 上限） */
const R7_ROLLOUTS = 5;
const R7_STEP_CAP = 800;
const R7_RNG_SEED = 20261026;

/** 末墩储备：攻方看不见底牌，按庄家「全埋副牌分」实测平均埋底 ~36 分估 */
const BOTTOM_POINTS_EXP = 35;

/** Node 侧消融开关读取（浏览器/小程序无 process，恒返回 undefined → 默认开） */
function envFlag(name) {
  try {
    return typeof process !== 'undefined' && process.env ? process.env[name] : undefined;
  } catch (e) {
    return undefined;
  }
}

/** 数值型开关：未设置或不是有限数时取默认值（0 是合法值） */
function envNumber(name, dflt) {
  const v = Number(envFlag(name));
  return Number.isFinite(v) ? v : dflt;
}

/** R1 合同意识 / R2 甩牌风险管理 / R5 残局精确求解 消融开关（默认开；
 *  Node 下 AI_R1=0、AI_R2=0、AI_R5=0 单独关闭跑基准归因；
 *  R1 再分庄家侧 R1D（成庄墩）与攻方侧 R1A（卡点否决），可独立消融） */
const FEAT_R1 = envFlag('AI_R1') !== '0';
const FEAT_R1D = FEAT_R1 && envFlag('AI_R1D') !== '0';
const FEAT_R1A = FEAT_R1 && envFlag('AI_R1A') !== '0';
const FEAT_R2 = envFlag('AI_R2') !== '0';
const FEAT_R5 = envFlag('AI_R5') !== '0';
const FEAT_R3 = envFlag('AI_R3') !== '0';
const FEAT_R4 = envFlag('AI_R4') !== '0';
const FEAT_R6B = envFlag('AI_R6B') !== '0';
/** R3 v2：攻方领出推演（AI_R3_LEAD，默认开） */
const FEAT_R3_LEAD = envFlag('AI_R3_LEAD') !== '0';
const FEAT_R7 = envFlag('AI_R7') !== '0';
/** v6 结构防守（消融开关，默认开）：PAIR=庄家拆对/大单保护，SWEEP=满分破光 */
const FEAT_PAIR = envFlag('AI_PAIR') !== '0';
/** 闲家对子是后续走墩、接分和扣底的资产，拆一张或整对垫掉都计结构成本。 */
const FEAT_ATTACKER_PAIR = envFlag('AI_ATTACKER_PAIR') !== '0';
const FEAT_SWEEP = envFlag('AI_SWEEP') !== '0';
/** R12 送分风险（消融开关，默认开）：庄家未出、队友在压的副牌真的很弱
 *  （暗处更大 ≥4 张）或庄家已示缺门（将吃口）时，喂分收益按风险折减 */
const FEAT_FEEDRISK = envFlag('AI_FEEDRISK') !== '0';
// 攻方关键墩接力与甩牌候选保留，分别消融。
const FEAT_RELAY = envFlag('AI_RELAY') !== '0';
const FEAT_THROW_CHOICE = envFlag('AI_THROW_CHOICE') !== '0';
// 前期单墩接力判断：11~25张也评估；3~10张继续由R3整局推演接管。
const FEAT_TEAM_FOLLOW = envFlag('AI_TEAM_FOLLOW') !== '0';
const FEAT_TEAM_PROTECT = envFlag('AI_TEAM_PROTECT') !== '0';
const FEAT_TEAM_HANDOFF = envFlag('AI_TEAM_HANDOFF') !== '0';
// 已决定将吃时，按庄家超毙风险选择主牌档位，不局限于候选自身是否带分。
const FEAT_RUFF_PROTECT = envFlag('AI_RUFF_PROTECT') !== '0';
// 按庄家剩余主牌/主对范围、各门剩余分值安排跑分、逼主和末墩储备。
const FEAT_POINT_PLAN = envFlag('AI_POINT_PLAN') !== '0';
const FEAT_ENTRY_PLAN = envFlag('AI_ENTRY_PLAN') !== '0';
const FEAT_PUBLIC_THROW = envFlag('AI_PUBLIC_THROW') !== '0';
const FEAT_BOTTOM_BELIEF = envFlag('AI_BOTTOM_BELIEF') !== '0';
const FEAT_LONG_PLAN = envFlag('AI_LONG_PLAN') !== '0';
const FEAT_JOKER_RESERVE = envFlag('AI_JOKER_RESERVE') !== '0';
const FEAT_THROW_DEFENSE = envFlag('AI_THROW_DEFENSE') !== '0';
// 真人牌谱驱动（2026-11-26，467 局实测，见 docs/REPLAY-STRATEGY-ANALYSIS-2026-11-26.md）：
// S1 庄家主单领出强度惩罚（前段领大牌单主=送控制，主单赢墩率仅 36.8%）；
// S2 庄家主对领出优先级提升（79.2% 赢墩率，是主单的 2.15 倍）；
// S4 AI 竞价 100/110 档门槛收紧（AI 庄叫 100 实际胜率 27.8%，估价在 100 档高估）；
// S5 庄领主墩闲家跟分惩罚（庄领主墩闲家跟分是攻方第一大泄漏，场均 34.9 分）；
// S6 带对副甩的「无主对保护」加成（用户 2026-11-27 指出+牌谱实证：将吃带对
//    甩牌须结构对应——庄家无主对则对子槽压不住、整墩必失；真人 KKQQ 类带对
//    甩在庄家无主对时 100% 收墩，纯单张甩则被两张小主廉价将吃）。
// [S3 负结果存档] 将吃赢墩后继续领主加成：真人牌路直觉（427 次将吃仅 107 次连赢）
// 在 AI 基准中实测 d-new 40.0%（-7.8pp vs base 47.8%），单关回退后恢复 48.3%——
// AI 庄将吃后的手牌结构与真人不同（rollout 视角），机械续领主送出领出权，已整体移除。
const FEAT_S1 = envFlag('AI_S1') !== '0';
const FEAT_S2 = envFlag('AI_S2') !== '0';
const FEAT_S4 = envFlag('AI_S4') !== '0';
const FEAT_S5 = envFlag('AI_S5') !== '0';
const FEAT_S6 = envFlag('AI_S6') !== '0';
// S7（2026-12-04 用户批评驱动）：庄家领出 PIMC 推演——R3 v2 只开了攻方
// 领出（AI_R3_LEAD），庄家领出至今纯贪心零推演（台账 §5 第一条自认）。
// 庄家每局领出约 8-9 墩、决定全部节奏，是决策权重最大的位置。移除
// `isLeadDec && isDealerView` 早退，让庄家领出也走完整 PIMC：公开缺门
// 过滤采样 + 共同随机数 + rollout 到收局 + V=庄家终局分−合同分。
// 采样预算沿用 R3_SAMPLES；τ 覆盖阈值对庄家侧放大（maximize 方向，
// 噪声同源），无胜率提升即回退。
const FEAT_S7 = envFlag('AI_S7') !== '0';
// S8（2026-12-04 用户指正）：源门已无分的闲家领出惩罚——无分门续送领出权
// = 免费给庄家垫空其他分门的机会，垫空后攻方分牌再无窗口（庄家散主即可毙）。
// 单/对/甩全覆盖，罚值按庄家可垫的分门数加权。
const FEAT_S8 = envFlag('AI_S8') !== '0';
// S9（2026-12-05 用户指正「更重要的是提升闲家能力」）：攻方关键领出推演增强。
// a-new 基准 47.3%（攻方原地踏步）——闲家推演体系虽全（R3 跟牌/R5 残局/清障/
// 接力），但领出决策有三缺口：①中局 h=7~10 拿不到合同效用（WIN_OBJECTIVE
// 'late' 仅 h≤6），「破合同」与「多捞分」在卡点局是不同目标；②无关键节奏点
// 识别——刚从庄家手里抢回领出权（庄家丢权）时的领出选择直接决定收割窗口；
// ③缺 S7 式的每局推演预算，重要领出与白牌领出同权重。
const FEAT_S9 = envFlag('AI_S9') !== '0';
// S10（2026-12-15 百局审计）：庄家领出局部修正。实测 50 个 AI 庄家局里主单领出
// 153 次仅赢 10 次、副小单 92 次赢 16 次；但「有必赢牌就先兑现」的同种子重放
// 是负结果（24 胜→17~20 胜，赢底 34→20~29）——庄家靠把赢牌留到终局抢末墩
// （底牌场均 38 分），全局重排不可取。只修有牌谱实证的局部缺陷，各自可消融：
//   PAIR_BREAK  拆对领单：主单拆对原先无罚，副单拆对仅 −3，被「小单保控制」盖过
//   POINT_PROBE 非必赢带分主牌领出（♣10/♠5 试探被反杀）
// 400 局同种子 ai-bench（baseline=HEAD 796734f）：d-new 庄胜 51.2%→52.8%
//（配对翻转 +17/−11），场均庄分 +2.1；消融 去PAIR_BREAK −1.0pp、去POINT_PROBE 场均 −1.1。
// 同批否决（同种子基准无增益或为负，均已回退，勿再提）：
//   CASH_SURE  必赢带分领出撤回送分罚（去掉后反而 +0.3pp）
//   ENDGAME    庄家领出推演下探到 3 张（+0.2pp 噪声内，且对动机牌谱 G71 第 18 墩无效）
//   S12        白墩不用带分主牌将吃（d-new 51.2%→50.2%：带分主牌赢白墩实为安全落袋）
const FEAT_S10 = envFlag('AI_S10') !== '0';
const S10_PAIR_BREAK = envFlag('AI_S10_PAIR_BREAK') !== '0';
const S10_POINT_PROBE = envFlag('AI_S10_POINT_PROBE') !== '0';
// S11（2026-12-15 百局审计）：攻方必输墩垫牌的「垫最小」量纲。原式
// (20-strength)/20*6 对含主牌的垫牌恒为 −267~−294（主牌强度 900+），等于一份隐式的
// 「含主即废」重罚：攻方宁可送分手牌也不肯垫小主。映射到副牌量纲（主3≈副3，斜率
// 不变）后把这份价值写成显式固定罚（与「缺门垫主 −20」同量级）。
// 400 局同种子 ai-bench（baseline=HEAD 796734f）：a-new 庄胜 51.2%→46.5%（配对翻转
// +9/−28，p=0.003），平均攻分 112.6→115.0，闲扣底率 24.3%→28.2%。
// 真人当庄模式（代理庄 + 3 个 SharedAttackStrategy 闲家，300 局）庄胜 68→56。
// 曾试 KEEP_CAP（多张跟牌结构成本封顶）：两种模式均无变化（51.5% / 68→68），已回退。
// strategy-shared.js 的 _finalizeAttackerPlay 另修「必输墩先少送分」（AI_S11_FINALIZE）。
const FEAT_S11 = envFlag('AI_S11') !== '0';
// S15（2026-12-15 全局牌路换序实验）：庄家必赢副牌单张（多为 A）晚点兑现。
// 分牌流向（400 局全 AI 自对弈）：庄家场均 1.71 张副 A，0.96 张用于领出（前 6 墩就领
// 0.46 张），领出虽 100% 赢墩却只收 0.8 分（攻方对必赢墩不喂分）；同一张 A 留着跟牌
// 压墩 0.30 次、墩均 6.2 分，且攻方领该门时庄家可借此夺回领出权。原打分给到
// +7（门内最大）+4×rf（必赢），压过非必赢主对/主单等更有价值的先手。
// 同种子基准（ai-bench，d-new）：400 局 52.8%→55.5%（配对 +23/−12）；样本外种子
// 401–1198 共 798 局 47.4%→50.4%（配对 +52/−28，符号检验 p=0.010，闲家拿底 267→247）。
// 闲家也用最新策略的全自对弈（all-new）样本外 800 局 47.9%→50.4%（+48/−28，p=0.029）。
// 剂量：−3 → +1.8pp，−8 → +0.75pp（拖太久闲家拿底反增），−5 居中。只动庄家领出，
// a-new 按构造不变。
// 同批否决的顺序旋钮（均同种子 400 局为负，勿再提）：主多清主加成取消 42.0% / 加倍
// 40.8% / 下探到主占 40~50% 46.3%；顶主囤积罚 ×1.5 42.8%；非必赢主单领出加罚（主多区
// 48.8%、主少区 49.0%）；S1 罚 ×2 51.8%。相邻两次领出换序 1251 对整体 −1.56±0.48，
// 即庄家现有领出顺序在这些方向上都已在对的一侧。
const FEAT_S15 = envFlag('AI_S15') !== '0';
const S15_ACE_DELAY = 5;
// S20（2026-12-18 用户提出）：无主/少主闲家的「对子跑分」领出。用户指正：闲家已经没有主牌或
// 主牌很少时，对某一门庄家已无可控制力的副牌，应尽量领对子或带对的甩牌，让另两家闲家把分
// 跑掉——跑分才是关键。
// 规则机制：对子领出下庄家缺门将吃必须用主对（isEffectiveTrumpFollow 结构对应），带对甩牌每个
// 对子槽都要主对压；庄家没有主对（或主牌不够、同门没有更大对子）时这墩庄家夺不走，两个队友
// 各能出 n 张分牌；单张领出则任意一张主就能将吃。
// 录像牌（上传的网络牌局；± 为 95% 置信区间；详见 docs/AI-LONG-TERM-UPGRADE.md 的 S20 节）：
//   · 5207 个闲家领出局面里，「主牌 ≤2、手里有庄家压不住的副对/带对甩、这门队友还有分可跑」的
//     真实局面 240 个。录像里领了对子/带对甩的 171 个 171/171 赢墩、墩内均 18.4 分；领别的 69 个
//     只赢 32 个、均 10.1 分（57 次领的是单张）。线上 74% 已领对子，没领的多是把 A 或小单领进将吃口。
//   · 开了以后改了其中 16 个领出（15 个单张、1 个庄家压得住的对子 → 对子/带对甩）：这一墩闲家
//     赢 16（原 4）、得 17.8 分（原 10.3），之后 4 墩多 10.9 分——用户说的跑分是真的。
//   · 到收局小赚：录像局面庄家终局 −8.8 ± 9.5（改了的）/ −0.6 ± 0.7（全部摊平）；整局重放 626 副
//     庄家场均 100.6 → 100.3（关−开 +0.34 ± 0.26）、闲家胜 250 → 253；随机牌 1800 副 +0.22 ± 0.18、
//     闲家胜持平。折合每副零点几分，不是涨胜率的改动；缺省开是照用户说的打法。
//   · 这一墩多拿的分，后面会还回去一部分（改了的局面第 5 墩起少 4 分），连「队友按真实手牌垫分」
//     的上限也只有 −1.0 ± 1.9。
// 只在手牌 >10 张或合同已定时生效（_pairRunApplies）。合同未定的最后十张里，闲家的推演以破合同
// 为目标（R5 残局求解；R3 在 3~10 张运行，闲家领出走胜率目标或 S9 关键领出），不插手：不设这个
// 范围时（AI_S20_LATE=1）改 54 个，其中合同未定的最后十张里 74% 是推演定的领出，这一墩同样多拿、到收局全部还回去
// （录像局面 −0.5 ± 1.2，整局 +0.3 ± 0.6），固定残局 seed 429（tests/test-ai-arena.js）由胜转负。
// 落地是一条收尾规则 _pairRunLead：局部打分、两墩规划、中盘推演全部走完之后，最终选了别的领出、
// 且那一手庄家夺得住时，改成庄家压不住、队友有分可跑的副对/带对甩；几个都满足时按原打分选；
// 现有选择本身已是庄家压不住的领出（如大王）时不动。只在收尾处改，是为了不扰动前面的打分和规划
// （早先试过在 _scoreLead 里加固定分：加成会把领大王改成对子、还会把两墩规划带偏；连必赢的
// 大王也改成对子量过，不如不动）。S21 要出的 A 在这之前就返回了，两者重叠时 S21 先。
// AI_S20=0 关闭；AI_S20_TRUMPS 本家主牌张数上限（默认 2）；AI_S20_SURE=1 现有选择已是必赢
// 领出（如大王）时也改成对子；AI_S20_LATE=1 合同未定的最后十张也插手（对照用）。
const FEAT_S20 = envFlag('AI_S20') !== '0';
const S20_TRUMPS = envNumber('AI_S20_TRUMPS', 2);
const S20_SURE = envFlag('AI_S20_SURE') === '1';
const S20_LATE = envFlag('AI_S20_LATE') === '1';
const S20_LATE_HANDS = envNumber('AI_S20_LATE_HANDS', 10);
const TEAM_FOLLOW_SAMPLES = 24;
const EARLY_PLAN_SAMPLES = 6;
const EARLY_PLAN_EVENT_CAP = 220;
const EARLY_PLAN_MARGIN = 8;
// 合同未定且手牌≤6时优先合同胜率；其他阶段及胜负已定后继续优化总分。
const WIN_OBJECTIVE = envFlag('AI_WIN_OBJECTIVE') || 'late';
const WIN_SAMPLE_SCALE = envFlag('AI_WIN_SAMPLE_SCALE') === '2' ? 2 : 1;
// 闲家3~4张残局复核；2/3张门槛用于配对消融，非法配置不能扩大搜索预算。
const ENDGAME_DEPTH = ['2', '3'].includes(envFlag('AI_ENDGAME_DEPTH')) ? Number(envFlag('AI_ENDGAME_DEPTH')) : 4;
const FEAT_ROLLOUT_FULL = envFlag('AI_ROLLOUT_FULL') !== '0';
// S21（2026-12-18 用户提出）：真人独自坐庄时，闲家拿到牌权、手里有「到这一手为止一张都没出过」的副门的 A，就先出 A
// （两张都在出对 A）——用意是不让庄家把带分的最大对子（对 K 这类）整对兑现。缺省开，AI_S21=0 关。
// 同牌对照（陪练 = 产品路径 S19 模仿庄家；tools/human-like-bench.js 量胜负，tools/pair-cash-probe.js 量对子的结局，
// 详见 docs/AI-LONG-TERM-UPGRADE.md「S21」一节）：
//   · 前提成立：20%~25% 的牌庄家手里有带分的最大对子，场均 6~7 分，几乎 100% 整对兑现；其中约 45% 是庄家第一、二墩
//     自己领出去的（庄家先手，闲家还没出过牌）；
//   · 开天眼（知道庄家哪门有、每次有牌权都领那门最小散单）：467 副录像牌只拆开约 13%，庄家场均 −0.42 分（±1）——
//     每压一次就放弃一次本来更有价值的领出（主要是清主），省下的和让掉的相抵；
//   · 实战里闲家认不出那门：K 两张都没露面时庄家真有对 K 的只有 8%~9%，加上「我手里有 A 能压」也才 9%~16%；
//     按这条规则写的公开信息版在录像牌上庄家场均反而多 1~3 分；
//   · 第一版（AI_S21_MODE=probe，贪心要领「没出过的副门」的对子时换成同门最小散单）：录像牌 467 副闲家胜 177 对 178，
//     庄家场均多 0.5 分；随机牌 1600 副 607 对 617，庄家场均多 0.55 分；「有就领最小散单」是明确的负结果
//     （随机牌 1650 局少赢 50 局，p=0.005；录像牌 467 副少赢 18 局）；
//   · 这一条（出 A 形态）：照真人的做法。录像里真人在没出过的副门领单张，手里有 A 的 16 次里 14 次直接出 A，
//     其中庄家的下家 10 次都赢了墩。按座位拆开量不出哪个座位更好（每改一次领出，各座位都是庄家少拿 1~1.4 分），
//     所以三个座位都出。正式基准：随机牌 5200 副庄家场均 −0.83 ± 0.43，闲家胜 1994 → 2041（新赢 / 新输 261 / 214）；
//     录像牌 467 副 178 → 187、庄家场均 −0.81，其中主基准 142 副是 59 → 55（43 局受影响）。得的是趁队友手里还有分时
//     用 A 拿一墩，失的是庄家将吃；带分最大对子一个也没拆开。
// 只在真人独自坐庄时生效（AI_S21_ALL=1 全 AI 对局也开），自己定的领出不交给 S18 改写（strategy-shared.js）。
// AI_S21=0 关；AI_S21_MODE 选形态（ace 缺省 / probe 第一版 / bonus 加分对照）；AI_S21_SEAT 限定出 A 的座位
// （按出牌顺序相对庄家：3 = 下家，庄家这一墩末家；1 = 上家；2 = 对家；缺省 123 三个座位都出）；AI_S21_TOP=1 探子换成
// 同门最大的无分散单（对照）；AI_S21_BONUS 调加分形态的强度；AI_S21_S18=0 自己定的领出仍交给 S18（strategy-shared.js）。
const FEAT_S21 = envFlag('AI_S21') !== '0';
const S21_MODE = envFlag('AI_S21_MODE') || 'ace';
const S21_ACE = S21_MODE === 'ace';
const S21_SWAP = S21_MODE === 'probe';
const S21_SEATS = envFlag('AI_S21_SEAT') || '123';
const S21_BONUS = envFlag('AI_S21_BONUS') !== undefined ? Number(envFlag('AI_S21_BONUS')) : 10;
const S21_TOP = envFlag('AI_S21_TOP') === '1';
const S21_ALL = envFlag('AI_S21_ALL') === '1';
// S22（2026-12-18 用户提出；2026-12-21 用户决定做进产品）：闲家自己没实力的时候，要想到其他闲家有没有实力的牌——
// 能判断出某位队友有强牌却拿不到牌权，就想办法让他拿到下一墩的牌权。
// 规则机制（用户原话的直译版；tools/lead-handoff-prototype.js 里的 AI_S22_DIRECT=1）：
//   · 牌权价值（_leadPower）：同一组符合公开约束的采样里，各家手里的单元（对子整组、散单各一组，同一张牌只算一次）
//     庄家压不住的个数，对采样取平均（带分的单元每分再加 S22_PTS_W）。自己用真实手牌、队友和庄家用采样，量纲一致；
//     只用公开信息，不读队友手牌和底牌。
//   · 领出让牌（_handoffLead）：自己的牌权价值 ≤ S22_WEAK、某个队友高出的差 ≥ S22_GAP 时，在合法领出里挑一手这个队友
//     接得住的（同一组采样里，他在这一门有庄家压不住、又比这手大的单元，这样的采样占 S22_P 以上；几手都接得住取原打分
//     最高的，不能比原领出多带分、打分低过 S22_TOL）。原领出本来就送得到就不动。
//   · 跟牌让牌（_handoffFollow）：本墩已锁定归闲家、队友在压，本家这手不带分的超压会把牌权抢过来，而队友的牌权价值
//     比自己出完这手后高 ≥ S22_GAP 时，改成不赢的跟法里打分最高的。
//   · 残局精确搜索 / R3 推演已经改过出牌的位置不插手；领出让牌只在手牌 > S22_MIN_HAND 张时做，排在 S20 之后——
//     S20 刚改了领出就不动（S20 有实测收益，优先）。S21 要出的 A 在这之前就返回了，两者重叠时 S21 先。
// 录像牌上的结论（上传的网络牌局；± 为标准误；详见 docs/AI-LONG-TERM-UPGRADE.md 的 S22 一节）：用户说的那件事是真的——
// 同一个局面把牌权交给强队友，之后 4 墩闲家多拿 5.8 ± 1.4 分；但大半会在后面还回去，到收局几乎不剩。
//   · 整局开关的同牌对照（陪练 = 产品路径 S19 模仿庄家，两边随机数逐手相同）：2026-12-19 的底座上 626 副闲家胜 250 → 248
//     （新赢 / 新输 2 / 4），庄家场均差 −0.6 ~ +0.9；含 S20 的底座（c812a58，上线前）上 253 → 251（2 / 4），庄家场均差 −0.6 ~ +0.9，
//     随机牌 500 + 500 局 381 → 380（2 / 3）。产品版和当初测的原型（直译版）逐局相同：关掉 S20 复核 626 副，626 / 626。
//   · 只用公开信息时它二三十局才出手一次（626 副里 17 次）：真开了也几乎不改出牌，出手也不改变胜负。
// 缺省开是照用户说的打法（让 AI 想得到队友的强牌），不是为了涨胜率（用户 2026-12-21 看过上面的数字后定的）。
// 代价：手牌 > S22_MIN_HAND 张的闲家领出每手多一次采样（这台机器上中位 3 ms → 13 ms），一局四五手；按公开持牌范围能确定
// 「自己不是没实力」、可以跳过采样的局面只有 6%，所以没有加前置过滤。
// AI_S22=0 关闭；AI_S22_LEAD=0 / AI_S22_FOLLOW=0 分别关闭领出让牌 / 跟牌让牌；AI_S22_WEAK 自己牌权价值的上限（默认 1）；
// AI_S22_GAP 队友高出多少才让（默认 2.5）；AI_S22_P「队友接得住」的采样比例（默认 0.5）；AI_S22_TOL 允许比原领出低多少打分
// （默认 10）；AI_S22_SAMPLES 采样数（默认 16）；AI_S22_PTS_W 带分的必赢单元每分加多少（默认 0.05）；
// AI_S22_S18=0 让牌领出仍交给 S18 改写（strategy-shared.js）。
const FEAT_S22 = envFlag('AI_S22') !== '0';
const S22_LEAD = envFlag('AI_S22_LEAD') !== '0';
const S22_FOLLOW = envFlag('AI_S22_FOLLOW') !== '0';
const S22_WEAK = envNumber('AI_S22_WEAK', 1);
const S22_GAP = envNumber('AI_S22_GAP', 2.5);
const S22_P = envNumber('AI_S22_P', 0.5);
const S22_TOL = envNumber('AI_S22_TOL', 10);
const S22_SAMPLES = envNumber('AI_S22_SAMPLES', 16);
const S22_PTS_W = envNumber('AI_S22_PTS_W', 0.05);
const S22_MIN_HAND = 10;
// S23（2026-12-22 用户指出：华哥当天 13:17 那局年狗子第 10 墩把 ♣A 垫在庄家的 ♣A 下面，庄家拿了满分）：输墩不垫现成的必赢牌。
// 那一墩庄家领 ♣A，年狗子手里是 ♣A、♣10：♣A 和领出的牌同大压不过，但这一墩打完它就是梅花剩下的最大牌，庄家手里还有
// 5 张梅花。贪心打分只算「这一手送几分」（♣A −6.2 对 ♣10 −47.0，满分风险和卡点两种状态下垫 10 分要罚 −50），没算 ♣A 下一墩
// 必赢；R3 推演算对了方向（♣10 46.7 对 ♣A 50.0）但差 3.3 分够不上 8 分的改判门槛。垫 ♣10 送 10 分、下一墩用 ♣A 压住 ♣K
// 赢回 20 分并拿到牌权，庄家终局 200 → 155（庄家照录像往下出则是 140）。
// 规则（_keepSureTop，收尾处的一条规则）：庄家领出副牌单张、这一墩归庄家（庄家在压，本家任何一手都赢不了）、庄家手里还剩
// ≤ S23_DEALER_MAX 张时，本家手里这一门「这一墩打完就是最大」的牌不垫——没出过的牌里既没有比它大的、也没有和它同点数的
// 另一张（同大不压先出），且庄家没示缺这门、公开还可能有。改成不垫它的合法跟法里贪心分最高的一手，多送的分不超过 S23_MAX_PTS。
// 只在庄家快打完时做：庄家领一门的花色是在兑现这门，下一墩多半还领它；庄家牌还多的时候留着它换不回来。
// 录像局面（真人当庄 505 局沿录像走到 AI 闲家每个出牌点，开关前后出牌不同的，从同一局面分别出这两手、其余照线上策略打到收局）：
// 改了 7 手，庄家终局分差（开 − 关）平均 −12.9 ± 8.2，变好 3 / 不变 3 / 变差 1（−45、−40、−15、0、0、0、+10）；摊到每局 −0.18 分，
// 不是涨胜率的改动，是补这一类明显的误着。放宽都不如它：垫牌时任何一门都算 11 手 −8.6 ± 5.4（4 / 6 / 1）；庄家领对子时也算
// 9 手 −8.9 ± 6.8（3 / 4 / 2）；庄家剩 ≤ 8 张 8 手 −11.3 ± 7.2；多送分上限 5 分就把今天这局漏掉了（3 手 −18.3）。
// 残局精确搜索（手牌 ≤4 张）改过的出牌不插手；R3 推演照常跑，这一条排在它之后。
// AI_S23=0 关闭；AI_S23_SCOPE=any 垫牌时任何一门都算（缺省 led：只管庄家领出的这一门）；AI_S23_PAIR=1 庄家领对子时也生效；
// AI_S23_DEALER_MAX / AI_S23_MAX_PTS 调门槛。
const FEAT_S23 = envFlag('AI_S23') !== '0';
const S23_DEALER_MAX = envNumber('AI_S23_DEALER_MAX', 6);
const S23_MAX_PTS = envNumber('AI_S23_MAX_PTS', 10);
const S23_SCOPE = envFlag('AI_S23_SCOPE') || 'led';
const S23_PAIR = envFlag('AI_S23_PAIR') === '1';
// S24（2026-12-23 用户指出：华哥当天 12:24 那局「AI 闲家又打错了不舍得出分，导致最后一手给庄家扣底」）：残局复核（_solveEndgame，
// 闲家手牌 3~4 张）里，原计划在完全信息搜索里每份假设都输掉合同时，不再要求策略模拟先筛出显著的挑战者。
// 那一局庄家 105 / 110，底牌 20 分，输在相邻的两手：
//   第 15 墩庄家领 ♥J，三毛玉喂 ♠5，没用 ♦2 将吃拿牌权、下一墩领小王逼掉庄家唯一的主——将吃则庄家 105（闲家胜），喂则 155。
//     精确搜索 32 份假设里 ♦2 全赢、♠5 全输；策略模拟（无记牌的贪心）赢了这墩后不会去领小王，四种出法均值几乎一样（101.0 对 100.5），
//     过不了「rollout 上先显著」这道门，精确搜索根本没跑，回到贪心分（送 5 分的 ♠5 −10.5，也高于将吃 −21.7：赢墩 +20 − 牌力 9.7 −
//     末墩储备 14 − 无分墩不烧主 18，两项罚的都是「把主花在没分的墩上」，没算拿到牌权之后领小王清主）。
//   第 16 墩（用户 2026-12-24 说明的那一手：「走到最后一手的时候，几乎就能判断出底牌有多少分，这时候保留实力扣底是更划算的，
//     前一手给庄家丢一些分更合理」）庄家小王将吃，三毛玉 小王 ♦2 ♠10 垫了主牌 ♦2、留住 ♠10，末墩没有两张主牌压不住 ♥K ♥7，
//     10 分连底牌 20 分归庄家；垫 ♠10 则闲家拿底，庄家 155 → 115（庄家只差 5 分，这一手不改变胜负，改变的是底牌归谁、40 分）。
//     贪心本来选的就是 ♠10，是 R3 推演把它改成 ♦2 的：模拟以为留 ♠10 还有机会赢（-100.5 对 +100.5），精确搜索 32 份全是输
//     （104.5 对 100.5），且按胜负算时两手的差被压成 4 分，够不上复核的门槛。
// 这道门实战里几乎不放行：录像上 1550 个手牌 3~4 张的出牌点，它只放行 5 次。
// 规则（_rescueCertainLoss，两段）：
//   ① 原计划每份假设都输、另一手在 ≥ S24_MIN_WIN 的假设里赢、策略模拟均值不比原计划差过 S24_SLACK → 换成它（能赢就赢）。
//   ② 没有每份都赢的一手：另有一手在每一份假设里都严格好于原计划、均值好过 S24_MARGIN_MIN → 换成它。末墩赢家收底，这一条做的
//      就是「留主牌抢末墩、扣底，前一手把分垫给庄家」。只在打完手里至多剩 S24_MARGIN_REST 张时做。
// 先找「每份假设都赢 / 都更好」的那一手（多数出法第一份假设就排除，便宜），找到后再证实原计划确实全输。
// 录像局面（真人当庄 507 局沿录像走到 AI 闲家每个手牌 3~4 张的出牌点，tools/certain-loss-eval.js）：换了 3 手——上面两手，加
// 华哥-mxx463u2… 第 15 墩领 ♥A → ♣9（照录像 100 → 70）；其余 1547 手开关前后相同。整局重放（507 副）真人当庄模式逐局相同，
// 全 AI 模式改 1 副（闲家 85 → 95，由赢变输）。不限定「剩 ≤ 2 张」时，4 张的出牌点里第二段多花 0.3~1.3 秒的有 25 个；限定后
// 平均耗时和只开第一段一样。
// AI_S24=0 关；AI_S24_MIN_WIN（缺省 1：每份假设都赢）；AI_S24_SLACK（缺省 2：策略模拟均值按 ±100 + 0.1×分差计，一份假设的
// 输赢翻转至少差 200/32 = 6.25，容差 2 只放过「输赢相同、分差不同」的噪声）；AI_S24_MARGIN=0 关第二段；
// AI_S24_MARGIN_MIN（缺省 0.5 = 5 分）；AI_S24_MARGIN_REST（缺省 2）。
const FEAT_S24 = envFlag('AI_S24') !== '0';
const S24_MIN_WIN = envNumber('AI_S24_MIN_WIN', 1);
const S24_SLACK = envNumber('AI_S24_SLACK', 2);
const S24_MARGIN = envNumber('AI_S24_MARGIN', 1);
const S24_MARGIN_MIN = envNumber('AI_S24_MARGIN_MIN', 0.5);
const S24_MARGIN_REST = envNumber('AI_S24_MARGIN_REST', 2); // 这一墩打完手里至多剩几张才做第二段
// S25（2026-12-24 用户指出：华哥当天 12:12 那局「AI 闲家又出错导致庄家赢更多」）：末家跟牌、几张牌都能赢下这一墩时，出最小的那张。
// 那一局第 12 墩庄家领 ♣2、0 分墩，鹅燕军（末家）大王和 ♦2 都能赢，两种出法打分相同（末家这一支只有固定收益，没有「省大牌」项），
// 同分按候选顺序出了排在前面的大王。完全信息搜索（双方都不出错）：出 ♦2 庄家终局 45，出大王 85。
// 末墩储备罚（_lastTrickReserve）只在剩墩 ≤5 时生效，管不到这里。
// 规则（_cheapestWinner，收尾处的一条规则，不动打分）：本家是末家、最终选的这手能赢下这一墩、另有牌面分相同、也能赢、牌力更小的
// 合法跟法时，换成牌力最小的那一手。只在「同样能赢、同样带分」的出法之间挑，不改变「赢不赢这一墩」「出不出分牌」。
// 更小的那张要拆对（或拆拖拉机）时按 _attackerPairCost 算成本，拆对的仍照旧。残局精确搜索定下的出牌不插手。
// （直接往末家那一支的打分里加「− 牌力/100」不行：幅度 9.5 分，会把「将吃 0 分墩拿牌权」压到垫牌之下，那一局第 13 墩北家
// 就因此不再超将吃。）
// AI_S25=0 关；AI_S25_PAIR=0 时连拆对也不管，一律出最小的能赢牌。
const FEAT_S25 = envFlag('AI_S25') !== '0';
const S25_PAIR = envFlag('AI_S25_PAIR') !== '0';
// S26（2026-12-28 用户指出：周日真人当庄被满分，「显然是三家没有配合好导致的」，「尤其是华哥的那局，必须优化」；
// 满分一局 ±400 分）：三家主牌打光、庄家手里还有主（trumpWatch，原有的满分防守触发器）时，闲家再也将不回来，
// 牌权和手里还能赢墩的牌就是全部本钱，原有的满分防守只管跟牌抢分和垫牌不垫大牌，领出这一环是空的。
//   华哥 09:45 局（♠ 主，合同 90）：第 5 墩后庄家 50 分、手里 7 张主 + 9 张红桃，三家还有 120 分、主牌只剩西家一张大王。
//   第 6 墩庄家领最后一张主，西家被逼用大王吃下、拿到牌权。第 7 墩领出 ♣Q、♦Q、♥A 贪心分并列 7.00（「自己手里这门的最大
//   单张」+7，只跟自己手牌比），同分按候选顺序出了 ♣Q，庄家用最小的 ♠6 将吃，之后连领红桃把三家抽干，200 分。
//   那一手 15 种领出逐一试掉（之后照现在的代码打到收局）：领 ♣/♦ 的 10 种 195～200，领 ♥ 的 5 种 75～80。
//   轩的小世界 19:25 局（♣ 主，合同 90）：第 4 墩后三家没主，东家第 5、6 墩把 ♠4、♠6、♠8♠8 当废牌垫掉，只剩 ♠K♠9，
//   第 9 墩庄家 ♠A♠A 抽对两张被迫全出，此后三家没有一张大过庄家剩下的 ♠Q 7 5 5 4，再拿不到牌权。护住 ♠K 则 105 分。
// 规则三条（开关 AI_S26_LEAD / AI_S26_FOLLOW / AI_S26_DISCARD）：
//   ① 领出（_scoreLead 末尾）：按「庄家夺不走这一墩」的概率（_leadKeepProb）加 S26_W 分。庄家要夺墩只有两条路——缺门将吃、
//      同门有更大的同型单元，都按公开持牌范围和未见牌估计；甩牌候选已在公开视图上过 validateThrow，同门没人压得住。
//      概率 S26_HI（缺省 0.75）以上算稳赢、加满分，S26_LO（缺省 0.5）以下不加，中间线性：稳赢的几种领出之间仍按原来的分排
//      （带分的稳对子、稳甩不被单张 A 反超）；概率不到一半的（♣Q）让位给稳赢的（♥A）和七八成的（下一墩 ♥K）。
//   ② 跟牌（_keepTopNoTrump，收尾处的一条规则，接在 S23 后面）：S23 的条件在这个局面下放宽——庄家领副牌单张或对子、这一墩归庄家、
//      本家任何一手都赢不了时，这一门「这一墩打完就是最大」的牌不垫（_sureTopCards 的口径），不看庄家还剩几张。多送的分不超过
//      S26_MAX_PTS。（那一局第 9 墩西家跟 ♥8♥8 出了 ♥5♥A：为少送 5 分扔掉 ♥A，下一墩庄家领 ♥K 时西家只剩 ♥K，白送 20 分。）
//   ③ 垫牌（_discardKeep）：手里某门最大的牌上面还有 h 张没出过的更大牌时，它要等那 h 张出完才轮到最大，手里得留够 h 张小牌
//      陪它过掉庄家的领出；本来够、这一手垫完不够的，罚 S26_COVER。过掉那一轮之后还得再扛一次对子领出（有门必跟，只剩
//      K 加一张时对子一来 K 就被逼出去），所以护张要 h + S26_COVER_EXTRA 张才算够。（轩的小世界那局第 6 墩东家 ♠K 9 8 8 6：
//      留 ♠K 9 8 8 时第 9 墩 ♠A♠A 逼出 ♠8♠8、第 10 墩 ♠5♠5 逼出 ♠K，完全信息下仍是 200；留 5 张则 175。）
// AI_S26=0 关；AI_S26_LEAD / AI_S26_FOLLOW / AI_S26_DISCARD = 0 分别关三条；AI_S26_W、AI_S26_LO、AI_S26_HI、AI_S26_MAX_PTS、
// AI_S26_COVER 调权重，AI_S26_COVER_MAX 是还差几张到顶才管（缺省 4），AI_S26_COVER_EXTRA 是过掉那一轮之后还要多留几张（缺省 2）。
const FEAT_S26 = envFlag('AI_S26') !== '0';
const S26_LEAD = envFlag('AI_S26_LEAD') !== '0';
const S26_FOLLOW = envFlag('AI_S26_FOLLOW') !== '0';
const S26_DISCARD = envFlag('AI_S26_DISCARD') !== '0';
const S26_W = envNumber('AI_S26_W', 32);
const S26_LO = envNumber('AI_S26_LO', 0.5);
const S26_HI = envNumber('AI_S26_HI', 0.75);
const S26_MAX_PTS = envNumber('AI_S26_MAX_PTS', 10);
const S26_COVER = envNumber('AI_S26_COVER', 12);
const S26_COVER_MAX = envNumber('AI_S26_COVER_MAX', 4);
const S26_COVER_EXTRA = envNumber('AI_S26_COVER_EXTRA', 2);
// S27（2026-12-30 用户指出：「不知道你一直为什么执着于让 AI 闲家朝着一门庄家没有的副牌猛攻，如果这门副牌大家都没分，
// 这样只会让庄家跑掉其他的无用副牌」）。庄家示缺的副门，领空牌逼主的加成（v4）和 S8 / _unproductiveVoidLead 的罚，判「这门有没有分」
// 用的都是「未见分」，而未见分把底牌算在内。庄家示缺的那一门，分多半正是他埋底时埋掉的——真人当庄 605 局里闲家往示缺门领出时，
// 这门未见分牌 1 张的 83% 在底里、2 张 78%、3 张 64%、4 张以上 43%（两个账号、各手牌数段都差不多）。所以 S8 的「≤5 分算没分」
// 和「白送庄家垫牌」的罚在真实牌局里几乎不触发（1547 次里 9 次），逼主的 +6 照加。华哥 12-30 12:11 局（♣ 主，合同 100）：
// 第 6 墩庄家垫 ♥7 示缺黑桃后黑桃只剩东家一张 ♠5，北家第 7、8、9 墩连领 ♠A ♠Q ♠J（贪心分 13 / 17 / 15，
// = 逼主 +6 +「自己手里这门的最大单张」+7），庄家垫掉 ♦3 ♦7 之后将吃收 15 分。
// 规则（用户定稿：「只要估计没分，闲家就一个都不主动攻，除非判断有闲家已经也没有这门副牌了，可以跑其他的分」）：
//   · 庄家示缺的这一门，「三家闲家手里还有的分」= 自己手里这门 的分 + 未见分 × (1 − 在底里的比例)，未见分牌 ≤ S27_FEW 张时
//     比例取 S27_BOTTOM_FEW，再多取 S27_BOTTOM_MANY；这个数 ≤ S27_DRY 就算「大家都没分」（_voidSuitDry）。
//   · 算没分、又没有队友示缺这门（没人能借这一墩垫掉别的门的分）的门，一个都不主动攻（_voidAttackBanned）：不给逼主加成和
//     清障 / 甩牌张数加成，罚 S27_PEN + 每多一张 4（最多再加 8）；庄家能不能将吃、上一墩他吃没吃、有没有可垫的分门都一样。
//     有队友示缺这门时是跑分窗口，照原样打。
//   · 收尾（_avoidDryVoidLead）：中盘推演、前期规划、让牌哪一级选了这种领出，而别的门还有合法领出，就换成别的门里贪心分最高的
//     那一手；真人闲家模型（S18）也不把领出改成这种门。残局精确搜索定的不插手；三家无主时只有这一手稳赢、别门没有稳赢的
//     领出才留着保牌权（S26）。
//   只有禁攻门自己的分变了：_unproductiveVoidLead 对它一律算白送（_switchAfterFreeDiscard 的源门随之按 0 分算）；别的领出
//   （包括有队友示缺的例外门）的 S8、清障、S20 跑分估计都还是 main 的口径，不变。
//   · 收局例外（S27_MIN_HAND，缺省 8）：领出者手牌 ≤ 8 张时整条规则不生效，打分、收尾、S18 那一道都回到 AI_S27=0 的口径。
//     用户说的是「垫更多的副牌」——那得庄家手里还有废副牌可垫。真人当庄 605 局里桌上 0 分的示缺门领出 1556 次（上帝视角看
//     庄家的手牌）：他手里没废副牌的占比，领出时手牌 1～4 张 85%、5～8 张 51%、9～12 张 25%、13 张以上 5%；没废副牌时他
//     85%～91% 用主毙（垫的也全是必赢牌），有废副牌时只 32%～41%，其余都在垫废牌。收局再禁攻，闲家的稳赢张空吃一墩，
//     庄家的主牌和必赢牌留到最后吃末墩（底牌 30～45 分）。整局重放 605 副：整条规则闲家 226 胜，全关 239，只在 9 张以上
//     执行 237（对全关 8 胜 10 负）。AI_S27_MIN_HAND=0 是用户原话版（一个都不攻，不分时段）。
// AI_S27=0 关；关着时就是原来的「未见分 + 自己的分」和原来的几条附加条件。AI_S27_FINALIZE=0 只关收尾那一道（打分里的罚照旧）。
const FEAT_S27 = envFlag('AI_S27') !== '0';
const S27_FINALIZE = envFlag('AI_S27_FINALIZE') !== '0';
const S27_DRY = envNumber('AI_S27_DRY', 5);
const S27_FEW = envNumber('AI_S27_FEW', 2);
const S27_BOTTOM_FEW = envNumber('AI_S27_BOTTOM_FEW', 0.8);
const S27_BOTTOM_MANY = envNumber('AI_S27_BOTTOM_MANY', 0.5);
const S27_PEN = envNumber('AI_S27_PEN', 14);
const S27_MIN_HAND = envNumber('AI_S27_MIN_HAND', 8); // 收局例外：领出者手牌 ≤ 这个数时整条规则不生效（见文件头 S27）
// S28（2026-12-30 用户提出：「AI闲家要想办法去扣庄家的底，在特定的时候需要保留主牌的实力，或者能甩的副牌的带对子的牌型，
// 最后一手很关键，这只需要考虑我是庄家的情况」）：末墩赢家收底牌分（×1），录像里底牌平均 30 分、37% 的局底牌直接决定胜负，
// AI 闲家整局重放只扣到约 25%。两处改动都只认「末墩赢牌」：其上未见更大主牌的真顶主（S28_HI=0；其上只剩 1 张未见更大的时，
// 那张更大的 76–85% 在庄家手里，不算）、庄家压不住的整对、能甩的带对副牌牌型（_s28ThrowShapes：整门一起甩合法、含对子、庄家将吃不了）。
//   · 末墩储备（_lastTrickReserve）：窗口从手里还需 ≤5 次领出放宽到 ≤ S28_TRICKS 次，接近度 = (窗口 + 1 − 剩几次) / 窗口；
//     提前动了牌型里的牌也算动了末墩赢牌。罚 = max(0, 期望底分 − 本墩分) × 接近度，卡点否决（deny）和破满分（sweep）时豁免。
//   · 输墩不垫（_keepWinnerOnLoss，收尾处的一条规则，不限窗口）：这一墩归庄家、本家赢不了、还不是末墩时，原选择垫了末墩赢牌，
//     就换成不垫的合法跟法里贪心分最高的一手，多送的分不超过 S28_MAX_PTS；满分风险时不多送分，多送的分会让庄家跨过合同线时不换。
// 605 局真人当庄整局重放（叠在 S27 上，对只开 S27）：闲家胜 244 对 237、庄家场均 99.6 对 100.3（−0.69 ± 0.76）、成庄 361 对 368、
// 庄家拿末墩 453 对 455；定点评估（改 152 手）照录像续打 −3.3 ± 1.6、代打 −0.8 ± 1.4。不涨胜率（噪声内），扣底只多 2 局：
// 完美信息下丢底的 460 局里 93 局最后 8 张仍能扣，按公开信息采样的原型 32 局只扣回 1 局——闲家不知道哪张主才是真正的主大。
// 只在真人独自坐庄时启用（strategy-shared.js 的 canShareHands；AI_S28_ALL=1 全 AI 对局也开）。
// AI_S28=0 关；AI_S28_TRICKS 调窗口；AI_S28_SHAPE=0 关牌型；AI_S28_KEEP=0 关输墩不垫；AI_S28_MAX_PTS 调多送分的上限；AI_S28_HI 调主牌的档
// （AI_S28_RES_HI=0 时储备里的主牌仍按原来的 ≤1）。
const FEAT_S28 = envFlag('AI_S28') !== '0';
const S28_TRICKS = envNumber('AI_S28_TRICKS', 9);
const S28_SHAPE = envFlag('AI_S28_SHAPE') !== '0';
const S28_KEEP = envFlag('AI_S28_KEEP') !== '0';
const S28_MAX_PTS = envNumber('AI_S28_MAX_PTS', 10);
const S28_HI = envNumber('AI_S28_HI', 0);
const S28_RES_HI = envFlag('AI_S28_RES_HI') !== '0'; // 末墩储备里主牌的档也按 S28_HI 算（对照用：=0 则储备仍按原来的 ≤1）
const S28_ALL = envFlag('AI_S28_ALL') === '1';

/** S22：手里的对子整组、余下的散单各一组，同一张牌只算一次（handUnits 把对子和拆开的单张都列出，会重复计） */
function leadUnits(hand) {
  const groups = new Map();
  hand.forEach((c) => {
    const k = `${c.suit}-${c.rank}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  });
  const out = [];
  groups.forEach((list) => {
    for (let i = 0; i + 1 < list.length; i += 2) out.push(list.slice(i, i + 2));
    if (list.length % 2) out.push([list[list.length - 1]]);
  });
  return out;
}

class GreedyStrategy {
  /**
   * @param {string} [difficulty='normal'] easy 时打分加随机扰动
   */
  constructor(difficulty) {
    this.difficulty = difficulty || 'normal';
  }

  /* ------------------------- 亮主/反主 ------------------------- */

  /**
   * 亮主决策（升级模式）。
   * @param {object} state
   * @param {number} playerIdx
   * @param {Array<object>} options aiBidOptions 产物
   * @param {object} rng
   * @returns {object|null} BidOption
   */
  decideBid(state, playerIdx, options, rng) {
    if (!options || options.length === 0) return null;
    // 优先级排序：对王 > 对级牌 > 单级牌
    const byPri = { joker_pair: 3, pair_rank: 2, single_rank: 1, single_joker: 1 };
    options.sort((a, b) => (byPri[b.type] || 0) - (byPri[a.type] || 0));
    const best = options[0];
    // 对王/对级牌必抢
    if (best.type === 'joker_pair' || best.type === 'pair_rank') return best;
    // 单级牌：非首局且我方已坐庄 → 不抢（保持己方底）；否则 70% 早亮
    const myTeam = state.players[playerIdx].team;
    const dealerTeam = state.players[state.dealerIdx].team;
    if (state.roundNo > 1 && myTeam === dealerTeam && rng) {
      return rng.next() < 0.7 ? best : null;
    }
    return best;
  }

  /* ------------------------- 三打一：庄家选主 ------------------------- */

  /**
   * 庄家选主花色（不受手牌限制，自由选）：
   * 启发式 = 选"加权牌力最强"的花色（长门 + 大牌 + 该门 2/王可配合）；
   * normal 难度再用 R7 小样本 rollout 复核（打表实测启发式仅 51% 命中最优
   * 花色、平均每局差 16.7 分）。
   * @param {object} state CHOOSE_TRUMP 阶段
   * @param {number} playerIdx 庄家
   * @returns {string} 'S'|'H'|'C'|'D'
   */
  decideTrumpSuit(state, playerIdx) {
    const suits = ['S', 'H', 'C', 'D'];
    const scores = suits.map((su) => this._trumpSuitScore(state, playerIdx, su));
    let best = suits[0];
    let bestScore = -1;
    suits.forEach((su, i) => { if (scores[i] > bestScore) { bestScore = scores[i]; best = su; } });
    if (FEAT_R7 && this.difficulty !== 'easy') {
      const r7 = this._solveTrumpSuit(state, playerIdx, suits, scores);
      if (r7) return r7;
    }
    return best;
  }

  /** 启发式花色打分（rollout 失败回退 / tie-break 用） */
  _trumpSuitScore(state, playerIdx, su) {
    const hand = state.players[playerIdx].hand;
    const cards = hand.filter((c) => !c.isJoker && c.rank !== '2' && c.suit === su);
    let sc = cards.length * 4; // 长门基础分
    cards.forEach((c) => {
      const v = { A: 6, K: 4, Q: 3, J: 2 }[c.rank] || 0;
      sc += v + (pointValue(c, state.config) > 0 ? 2 : 0); // 大牌+分牌
    });
    // 大牌对子（AA/KK/QQ/JJ）控制力翻倍
    const byRank = new Map();
    cards.forEach((c) => byRank.set(c.rank, (byRank.get(c.rank) || 0) + 1));
    byRank.forEach((n, r) => { if (n >= 2 && { A: 1, K: 1, Q: 1, J: 1 }[r]) sc += 4; });
    // 同门有 2（配合级牌控制）
    const twos = hand.filter((c) => !c.isJoker && c.rank === '2' && c.suit === su).length;
    sc += twos * 5;
    return sc;
  }

  /* --------------------- R7 选主花色：小样本 rollout 复核 --------------------- */

  /**
   * 选主 rollout（打表实测启发式仅 51% 命中最优、平均差 16.7 分/局）：
   * CHOOSE_TRUMP 态庄家已并底持 33 张（底牌已知），未知=三家 25×3 →
   * 固定种子采样 R7_ROLLOUT 组三家手牌（共同随机数：同组采样评全部 4 花色），
   * 每花色逐组用基线贪心快打到 SCORING，取庄家得分均值 argmax；启发式分
   * 千分位做确定性 tie-break。确定性：固定种子+无时钟截断，bench 可复现。
   * @returns {string|null} 花色；null=异常/账目不平 → 回退启发式
   */
  _solveTrumpSuit(state, dealerIdx, suits, heurScores) {
    try {
      const unseen = this._r7Unseen(state, dealerIdx);
      if (unseen.length !== 3 * 25) return null; // 账目不平（防御）
      const rng = createRng(R7_RNG_SEED);
      const samples = [];
      for (let m = 0; m < R7_ROLLOUTS; m++) {
        const pool = rng.shuffle(unseen);
        samples.push([pool.slice(0, 25), pool.slice(25, 50), pool.slice(50, 75)]);
      }
      let best = null;
      let bestV = -Infinity;
      for (let si = 0; si < suits.length; si++) {
        let sum = 0;
        for (const hands3 of samples) {
          const ss = JSON.parse(JSON.stringify(state));
          let k = 0;
          for (let s = 0; s < 4; s++) {
            if (s === dealerIdx) continue;
            ss.players[s].hand = hands3[k++].slice();
          }
          const pts = this._r7Playout(ss, suits[si], dealerIdx);
          if (pts === null) return null; // 局内异常 → 整体回退启发式
          sum += pts;
        }
        const v = sum / samples.length + heurScores[si] / 1000; // 启发式分千分位 tie-break
        if (v > bestV) { bestV = v; best = suits[si]; }
      }
      return best;
    } catch (e) {
      return null; // 求解器是增强件，异常静默回退
    }
  }

  /** 庄家视角未见牌（全副 − 我 33 张；底牌已并入手，已知不采） */
  _r7Unseen(state, dealerIdx) {
    const RANKS = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2'];
    const cnt = new Map();
    state.players[dealerIdx].hand.forEach((c) => {
      const k = `${c.suit}-${c.rank}`;
      cnt.set(k, (cnt.get(k) || 0) + 1);
    });
    const out = [];
    let uid = 0;
    const push = (n, suit, rank, isJoker) => {
      for (let i = 0; i < n; i++) out.push({ id: `r7${uid++}`, suit, rank, isJoker });
    };
    ['S', 'H', 'C', 'D'].forEach((su) => RANKS.forEach((r) => {
      push(state.config.deckCount - (cnt.get(`${su}-${r}`) || 0), su, r, false);
    }));
    push(state.config.deckCount - (cnt.get('JOKER-BJ') || 0), 'JOKER', 'BJ', true);
    push(state.config.deckCount - (cnt.get('JOKER-RJ') || 0), 'JOKER', 'RJ', true);
    return out;
  }

  /** 从 CHOOSE_TRUMP 态打到 SCORING（埋底=本策略规则、出牌=基线贪心 rollout） */
  _r7Playout(ss, suit, dealerIdx) {
    const { transition } = __require('core/statemachine');
    let st = transition(ss, { type: 'CHOOSE_TRUMP', playerIdx: dealerIdx, suit, ts: 0 });
    let steps = 0;
    while (steps++ < R7_STEP_CAP) {
      if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') {
        return st.lastSettle ? st.lastSettle.dealerPoints : null;
      }
      if (st.phase === 'BURYING') {
        const cards = this.decideBury(st, dealerIdx, null);
        st = transition(st, { type: 'BURY', playerIdx: dealerIdx, cards, ts: 0 });
        continue;
      }
      if (st.phase === 'PLAYING') {
        const mv = this._r3RolloutMove(st, st.turnIdx, { n: 0 }); // 基线贪心（复用 R3）
        st = transition(st, { type: 'PLAY', playerIdx: st.turnIdx, cards: mv, ts: 0 });
        continue;
      }
      return null; // 未知相位（防御）
    }
    return null; // 超步数（防御）
  }

  /* ------------------------- 三打一：报分 ------------------------- */

  /**
   * 三打一报分决策（可反复加价）——英式拍卖：从低往高小步抬价。
   * 首报一律最低档（90，强牌不跳档，防一上来就报高分）；加价每次只抬
   * 最小步长（options[0] = 当前最高 + step），且实打实（估算 ≥ 叫分 + 2）；
   * 估算不足门槛 → 不报（返回 null，由调用方 PASS）。
   * 合同价由多家竞价自然抬出（≈ 次强估价 + 步长），而非直接拍出自己的估价。
   * @param {object} state
   * @param {number} playerIdx
   * @param {Array<number>} options 可报分值（升序）
   * @param {object} [rng]
   * @returns {number|null} 报的分值；null=不报
   */
  decideScoreBid(state, playerIdx, options, rng) {
    if (!options || options.length === 0) return null;
    const estimate = this.estimateSanDaYiPoints(state, playerIdx);
    // 估价已标定 ≈ 当庄期望得分（含全埋副牌分埋底）：
    //   首报 90 放宽 15 分门槛（估算≥75）——单家约 43% 开叫、全 AI 桌
    //   90% 有人开叫（防弃叫重发拖节奏）；
    //   加价必须实打实（估算≥叫分+2），只有真强牌才抬价
    // S4（2026-11-26 真人牌谱）：100 分档估价系统性高估——AI 庄叫 100 实际
    //   胜率仅 27.8%（真人同档 77.1%），100/110 的加价门槛再收紧 10 分
    //   （估算须 ≥112 / ≥125 才叫），未过线估算则不抬价。
    const opened = (state.bids || []).some((b) => b.type === 'score_bid');
    const floorNeed = options[0] - 15;
    const level = options[0];
    let needEst;
    if (!opened) needEst = floorNeed;
    else if (FEAT_S4 && level >= 110) needEst = level + 15;
    else if (FEAT_S4 && level >= 100) needEst = level + 12;
    else needEst = level + 2;
    if (estimate < needEst) return null;
    if (rng && this.difficulty === 'easy' && rng.next() < 0.2) return null;
    return options[0];
  }

  /**
   * 三打一竞价手牌估价（0~200，标定≈新 AI 自对弈当庄期望得分）。
   * 数据：1000 局随机手牌强制当庄（报 90，含「全埋副牌分」埋底策略）回归拟合，
   * r≈0.49、分位严格单调；旧模型（主牌数×6+长门档位）r 仅 0.15 且低估 14 分。
   */
  estimateSanDaYiPoints(state, playerIdx) {
    const hand = state.players[playerIdx].hand;
    // 竞价阶段 trumpInfo 未建：固定主牌 = 王 + 2，最长门 ≈ 未来主花色
    let bj = 0, rj = 0;
    const twoBySuit = new Map();
    const bySuit = { S: [], H: [], C: [], D: [] };
    hand.forEach((c) => {
      if (c.isJoker) { if (c.rank === 'BJ') bj++; else rj++; return; }
      if (c.rank === '2') { twoBySuit.set(c.suit, (twoBySuit.get(c.suit) || 0) + 1); return; }
      bySuit[c.suit].push(c.rank);
    });
    let trumps = bj + rj;
    twoBySuit.forEach((n) => { trumps += n; });
    // 最长门（并列取 AKQ 多者，贴近选主逻辑）：长度/AKQ/对子都是主门控制力
    let L1 = null;
    Object.keys(bySuit).forEach((su) => {
      const rs = bySuit[su];
      const akq = rs.filter((r) => r === 'A' || r === 'K' || r === 'Q').length;
      if (!L1 || rs.length > L1.len || (rs.length === L1.len && akq > L1.akq)) {
        L1 = { suit: su, len: rs.length, akq, pairs: rs.length - new Set(rs).size };
      }
    });
    const lens = Object.keys(bySuit).map((su) => bySuit[su].length).sort((a, b) => b - a);
    const L2 = lens[1] || 0;
    let offA = 0;
    Object.keys(bySuit).forEach((su) => {
      if (su === L1.suit) return;
      offA += bySuit[su].filter((r) => r === 'A').length;
    });
    const jokerPair = (bj >= 2 ? 1 : 0) + (rj >= 2 ? 1 : 0);
    const pts = -60 + trumps * 13.5 + jokerPair * 11
      + L1.len * 7.5 + L1.akq * 3.8 + L1.pairs * 3.7
      + L2 * 3.3 + offA * 3;
    return Math.max(0, Math.min(200, Math.round(pts)));
  }

  /* ------------------------- 埋底 ------------------------- */

  /**
   * 埋底决策。
   * @param {object} state
   * @param {number} playerIdx
   * @param {object} [rng]
   * @returns {Array<object>} bottomCards 张
   */
  decideBury(state, playerIdx, rng) {
    const cfg = state.config;
    const hand = state.players[playerIdx].hand;
    const ti = state.trumpInfo;
    const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
    const offSuit = hand.filter((c) => domainOf(c, ti) !== 'TRUMP');

    // 三打一：底分归末墩赢家 ×1。实测（400 局同种子 A/B）：
    //   副牌分牌 1v3 下几乎护不住（攻方 A/将吃抢墩），埋底只承担末墩被抠的
    //   ~49% 风险——全埋副牌分比只埋废牌：庄分 +8.4、达标率 +14.8pp、
    //   赢末墩率 40%→49%（手上全留小垫牌，主牌更留得住）。
    //   保留价值：短门 < 长门、小牌 < 大牌、分牌一律优先埋。
    if (cfg.gameMode === 'san_da_yi') {
      const suitLen = new Map();
      offSuit.forEach((c) => suitLen.set(c.suit, (suitLen.get(c.suit) || 0) + 1));
      const keepVal = (c) => (suitLen.get(c.suit) || 0) * 2 + rankNum(c) / 2
        - (pointValue(c, cfg) > 0 ? 10 : 0);
      const picked = offSuit.slice()
        .sort((a, b) => keepVal(a) - keepVal(b))
        .slice(0, cfg.bottomCards);
      // 副牌不足 8 张 → 最小非分主牌（保王与 2）
      if (picked.length < cfg.bottomCards) {
        for (const c of sortHand(trumps, ti)) {
          if (picked.length >= cfg.bottomCards) break;
          if (c.isJoker || c.rank === ti.levelRank || pointValue(c, cfg) > 0) continue;
          picked.push(c);
        }
      }
      // 还不足 → 任何最小牌
      if (picked.length < cfg.bottomCards) {
        const rest = sortHand(hand, ti).filter((c) => !picked.some((p) => p.id === c.id));
        for (const c of rest) {
          if (picked.length >= cfg.bottomCards) break;
          picked.push(c);
        }
      }
      return picked;
    }

    const strongTrump = trumps.length >= Math.ceil(hand.length / 3);

    const picked = [];
    const ids = new Set();

    if (strongTrump) {
      // 主强：埋短门副牌（废牌优先）+ 部分分牌藏分
      const bySuit = new Map();
      offSuit.forEach((c) => {
        if (!bySuit.has(c.suit)) bySuit.set(c.suit, []);
        bySuit.get(c.suit).push(c);
      });
      // 短门先埋，门内小牌先埋
      const suits = [...bySuit.entries()].sort((a, b) => a[1].length - b[1].length);
      for (const [, list] of suits) {
        list.sort((a, b) => rankNum(a) - rankNum(b));
        for (const c of list) {
          if (picked.length >= cfg.bottomCards) break;
          picked.push(c);
          ids.add(c.id);
        }
        if (picked.length >= cfg.bottomCards) break;
      }
      // 仍不足 → 埋最小主牌（保大王/级牌）
      if (picked.length < cfg.bottomCards) {
        const spareTrumps = sortHand(trumps, ti);
        for (const c of spareTrumps) {
          if (picked.length >= cfg.bottomCards) break;
          if (ids.has(c.id)) continue;
          // 保留大牌：只埋主牌域尾部小牌
          if (pointValue(c, cfg) === 0 && !c.isJoker && c.rank !== ti.levelRank) {
            picked.push(c);
            ids.add(c.id);
          }
        }
      }
    } else {
      // 主弱：埋废牌（非分小牌优先，保护手上灵活）
      const all = sortHand(hand, ti);
      const noPoint = all.filter((c) => pointValue(c, cfg) === 0 && !c.isJoker);
      const points = all.filter((c) => pointValue(c, cfg) > 0);
      // 先埋非分小牌（副牌最小者）
      const offs = noPoint.filter((c) => domainOf(c, ti) !== 'TRUMP')
        .sort((a, b) => rankNum(a) - rankNum(b));
      for (const c of offs) {
        if (picked.length >= cfg.bottomCards) break;
        picked.push(c);
        ids.add(c.id);
      }
      // 不足 → 埋最小分牌（避免被抠大分）
      const pts = points.filter((c) => domainOf(c, ti) !== 'TRUMP')
        .sort((a, b) => pointValue(a, cfg) - pointValue(b, cfg));
      for (const c of pts) {
        if (picked.length >= cfg.bottomCards) break;
        picked.push(c);
        ids.add(c.id);
      }
      // 还不足 → 最小主牌
      if (picked.length < cfg.bottomCards) {
        for (const c of sortHand(trumps, ti)) {
          if (picked.length >= cfg.bottomCards) break;
          if (ids.has(c.id)) continue;
          picked.push(c);
          ids.add(c.id);
        }
      }
    }
    return picked.slice(0, cfg.bottomCards);
  }

  /* ------------------------- 出牌 ------------------------- */

  /**
   * 出牌决策（legalMoves 枚举 + 贪心打分）。
   * @param {object} state
   * @param {number} playerIdx
   * @param {object} [rng] easy 难度扰动
   * @returns {Array<object>} Card[]
   */
  decidePlay(state, playerIdx, rng) {
    this.s22HandoffLead = null; // S22：只对这一次决策有效
    const ctx = state.config.gameMode === 'san_da_yi' ? this._buildCtx(state, playerIdx) : null;
    // S21（出 A 形态）：没出过的副门里有 A 就先出 A，不走下面的打分
    const ace = this._s21AceLead(state, playerIdx, ctx);
    if (ace) return ace;
    const view = this._playView(state, playerIdx, ctx);
    const candidates = legalMoves(view, playerIdx);
    if (candidates.length === 0) {
      throw new Error(`AI 无合法出牌（player ${playerIdx}，phase ${state.phase}）`);
    }
    const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
    const scored = candidates.map((cards_) => ({
      cards: cards_,
      score: isLead
        ? this._scoreLead(state, playerIdx, cards_, ctx)
        : this._scoreFollow(state, playerIdx, cards_, ctx)
    }));
    scored.sort((a, b) => b.score - a.score);
    let pick = scored[0].cards;
    // S21（换牌形态）：贪心选了「没出过的副门」的对子/甩牌时，换成同门的探子单张；其他领出一律不动
    if (this._s21SwapDecides(state, playerIdx, ctx, isLead)) {
      const led = parseCombo(pick, state.trumpInfo, state.config);
      if (led && !led.isTrump && ['pair', 'throw'].includes(led.type) && ctx.mem.playedByDomain[led.suit] === 0) {
        const alt = candidates.find((cs) => cs.length === 1 && domainOf(cs[0], state.trumpInfo) === led.suit
          && this._freshSuitProbe(state, playerIdx, cs, parseCombo(cs, state.trumpInfo, state.config), ctx) > 0);
        if (alt) pick = alt;
      }
    }
    if (this.difficulty === 'easy' && rng && scored.length > 1 && rng.next() < 0.25) {
      pick = scored[Math.min(1, scored.length - 1)].cards; // 25% 次优
    }
    if (isLead && ctx && !ctx.sdy.isDealer && this.difficulty !== 'easy') {
      const switchSuit = this._switchAfterFreeDiscard(state, playerIdx, ctx, candidates, pick);
      if (switchSuit) {
        const remaining = this._remainingPoints(state, ctx), need = ctx.sdy.need;
        // 有公开锁分证据，或及时拿10分便能否决合同，才直接抢窗口。
        // 其余短门迹象只补进原推演的候选，保留对底牌与后续控牌的比较。
        if (pointsOf(switchSuit, state.config) > 0 || (need > 0 && remaining >= need && remaining < need + 10)) {
          pick = switchSuit;
        } else ctx.freeDiscardLead = switchSuit;
      }
    }
    // R5 原有两张残局求解；3~4张在R3之后复核，保留原规划作为比较基准。
    let endgameSolved = false, searched = false, exactSolved = false; // searched：残局精确搜索 / R3 推演已经改过出牌（S22 不插手这些位置）；exactSolved：残局精确搜索改过（S23 不插手）
    if (ctx && FEAT_R5 && this.difficulty !== 'easy') {
      const r5 = this._solveEndgame(state, playerIdx, ctx);
      if (r5) { pick = r5; endgameSolved = true; searched = true; exactSolved = true; }
    }
    // R3 中盘 PIMC 推演：大分墩/卡点墩的跟牌决策，仅当 rollout 期望值显著
    // 优于贪心选择（τ 阈值，小样本 EV 有噪声、贪心是大量基准校准的先验）
    // 才覆盖（R5 求解位手牌=2 与 R3 门互斥；超预算/异常同样静默回退）
    if (ctx && FEAT_R3 && !endgameSolved && this.difficulty !== 'easy') {
      const r3 = this._solvePIMC(state, playerIdx, ctx, pick);
      if (r3) { pick = r3; searched = true; }
    }
    if (ctx && FEAT_R5 && !endgameSolved && !ctx.sdy.isDealer && this.difficulty !== 'easy') {
      const verified = this._solveEndgame(state, playerIdx, ctx, pick);
      if (verified) { pick = verified; searched = true; exactSolved = true; }
    }
    if (ctx && FEAT_TEAM_FOLLOW && !ctx.sdy.isDealer && !isLead
        && this.difficulty !== 'easy') {
      const teamPick = this._chooseTeamFollow(state, playerIdx, ctx, candidates, pick);
      if (teamPick) pick = teamPick;
    }
    if (ctx && FEAT_LONG_PLAN && !ctx.sdy.isDealer && this.difficulty !== 'easy') {
      const planned = this._solveEarlyPlan(state, playerIdx, ctx, candidates, pick);
      if (planned) pick = planned;
    }
    if (ctx && FEAT_RUFF_PROTECT && !ctx.sdy.isDealer && !isLead && this.difficulty !== 'easy') {
      const protectedRuff = this._chooseRuffProtection(state, playerIdx, ctx, candidates, pick);
      if (protectedRuff) pick = protectedRuff;
    }
    if (ctx && !ctx.sdy.isDealer && !isLead && this.difficulty !== 'easy') {
      pick = this._chooseThrowSupport(state, playerIdx, ctx, candidates, pick);
    }
    if (ctx && !ctx.sdy.isDealer && isLead && this.difficulty !== 'easy'
        && this._unproductiveVoidLead(state, playerIdx, parseCombo(pick, state.trumpInfo, state.config), ctx)) {
      // 小样本推演可能把未知主对当成庄家必毙，重新选回白门；有受约束的跑分窗口时再核对一次。
      pick = this._switchAfterFreeDiscard(state, playerIdx, ctx, candidates, pick) || pick;
    }
    if (ctx && !ctx.sdy.isDealer && this.difficulty !== 'easy') {
      if (isLead) {
        pick = this._cashBeforePair(state, playerIdx, ctx, candidates, pick);
        const settled = pick;
        pick = this._pairRunLead(state, playerIdx, ctx, candidates, pick); // S20：对子跑分领出收尾
        // S22：领出让牌。S20 刚改了领出就不动（S20 有实测收益，优先）；让出去的领出记下来，strategy-shared.js 不再交给 S18 改写。
        const handoff = pick === settled && !searched && this._handoffLead(state, playerIdx, ctx, candidates, pick);
        if (handoff) { pick = handoff; this.s22HandoffLead = handoff; }
      } else if (!searched) {
        pick = this._handoffFollow(state, playerIdx, ctx, candidates, pick) || pick; // S22：跟牌让牌
      }
      pick = this._finalizeAttackerPlay(state, playerIdx, ctx, candidates, pick);
      if (this.s22HandoffLead && pick !== this.s22HandoffLead) this.s22HandoffLead = null; // 破满分的收尾改掉了这手
      if (!isLead && !exactSolved) pick = this._keepSureTop(state, playerIdx, ctx, candidates, pick); // S23：输墩不垫现成的必赢牌
      if (!isLead && !exactSolved) pick = this._cheapestWinner(state, playerIdx, ctx, candidates, pick); // S25：末家几张牌都能赢时出最小的
      if (!isLead && !exactSolved) pick = this._keepTopNoTrump(state, playerIdx, ctx, candidates, pick); // S26：三家主牌打光时输墩不垫必赢的顶张
      // S27 收尾：庄家示缺、估着没分、没有队友示缺的门一个都不主动攻——前面哪一级（中盘推演、前期规划、让牌）选了它，
      // 而别的门还有合法领出时，换成别的门里贪心分最高的那一手。残局精确搜索定的不插手；三家无主时只有这一手稳赢、别门没有
      // 稳赢的领出才留着保牌权（S26）。
      if (isLead && this._s27Applies(state, playerIdx) && S27_FINALIZE && !exactSolved) {
        pick = this._avoidDryVoidLead(state, playerIdx, ctx, candidates, pick);
      }
      if (!isLead && !exactSolved) pick = this._keepWinnerOnLoss(state, playerIdx, ctx, candidates, pick); // S28：输墩不垫末墩赢牌
    }
    // 铁律：二次校验；失败回退首个候选
    const check = validatePlay(view, playerIdx, pick);
    if (!check.ok) {
      pick = candidates[0];
    }
    return pick;
  }

  _finalizeAttackerPlay(state, playerIdx, ctx, candidates, pick) {
    return pick;
  }

  /** 只在不降低夺墩概率、不减少本墩预期得分时清障；被庄家毙住也不追加分牌。 */
  _chooseThrowSupport(state, playerIdx, ctx, candidates, pick) {
    if (!ctx.throwCooperation || !ctx.throwCooperation.size) return pick;
    const hand = state.players[playerIdx].hand, ti = state.trumpInfo;
    const value = (cards) => clearanceValue(cards, hand, ti, ctx.throwCooperation);
    const baseValue = value(pick);
    const baseIds = new Set(pick.map((c) => c.id));
    // 只替换清障门里的牌，不借清障之名额外花掉其他门的控制牌或大主。
    const alternatives = candidates.filter((cards) => value(cards) > baseValue
      && cards.every((c) => ctx.throwCooperation.has(domainOf(c, ti)) || baseIds.has(c.id)));
    if (!alternatives.length) return pick;
    const extra = alternatives.slice().sort((a, b) => value(b) - value(a)).slice(0, 4);
    const estimates = this._teamFollowEstimates(state, playerIdx, ctx, alternatives.concat([pick]), pick, extra);
    if (!estimates) return pick;
    const current = estimates.find((e) => playKey(e.cards) === playKey(pick));
    if (!current) return pick;
    let best = current;
    for (const e of estimates) {
      if (e.teamWin + 1e-9 < current.teamWin || e.signedPoints + 1e-9 < current.signedPoints) continue;
      if (e.teamWin < 0.95 && pointsOf(e.cards, state.config) > pointsOf(pick, state.config)) continue;
      if (value(e.cards) > value(best.cards)) best = e;
    }
    return best.cards;
  }

  _playView(state, playerIdx, ctx) {
    if (!FEAT_PUBLIC_THROW || !ctx || (state.currentTrick && state.currentTrick.plays.length)) return state;
    return publicPlayView(state, playerIdx, this._r5UnseenCards(state, playerIdx), ctx.knowledge);
  }

  _legalPlays(state, playerIdx, ctx) {
    return legalMoves(this._playView(state, playerIdx, ctx), playerIdx);
  }

  /** 白副对可能给庄家两个垫牌位。庄家近期出过的短门还有分可收时，优先兑现独立顶单。 */
  _cashBeforePair(state, playerIdx, ctx, candidates, pick) {
    const { trumpInfo: ti, config: cfg } = state;
    const hand = state.players[playerIdx].hand;
    const k = ctx.knowledge;
    if (pick.length !== 2 || hand.length < 5 || hand.length > 10 || !k || !k.consistent) return pick;
    const pair = parseCombo(pick, ti, cfg);
    if (pair.type !== 'pair' || pair.isTrump || pointsOf(pick, cfg) > 0) return pick;

    const dealer = k.seats[ctx.sdy.dealerIdx].domains;
    const pairSuit = dealer.get(pair.suit).count;
    // 已知庄家断门时，已有策略会权衡逼主与垫牌；只补尚未证实的短门风险。
    if (pairSuit.max === 0 || pairSuit.expected >= 2 || dealer.get('TRUMP').count.max === 0) return pick;
    // 最近跟足或领过该门才有兑现依据；部分跟牌已由公开张数上界排除。
    for (const trick of state.completedTricks.slice(-2).reverse()) {
      const lead = trick.leadCombo;
      if (!lead || lead.type === 'eight' || lead.isTrump || lead.suit === pair.suit) continue;
      const suit = lead.suit, range = dealer.get(suit).count;
      if (range.max === 0 || range.expected > 2 || k.domains.get(suit).unseenPoints < 10) continue;
      const shown = trick.plays.find(p => p.playerIdx === ctx.sdy.dealerIdx);
      if (!shown || !shown.cards.every(c => domainOf(c, ti) === suit)) continue;

      // 只用独立的无分顶张抢窗口；保留本家的对子、主牌和有分组合。
      const cash = candidates.find(cards => cards.length === 1 && domainOf(cards[0], ti) === suit
        && pointValue(cards[0], cfg) === 0 && this._unseenHigher(ctx.di, suit, strengthInDomain(cards[0], ti)) === 0
        && !hand.some(c => c.id !== cards[0].id && c.suit === cards[0].suit && c.rank === cards[0].rank));
      if (cash) return cash;
    }
    return pick;
  }

  /** S27：庄家示缺的那一门，未见分在底里的比例——未见分牌 ≤ S27_FEW 张时 S27_BOTTOM_FEW，再多 S27_BOTTOM_MANY。 */
  _pointsInBottomShare(dom) {
    let cards = 0;
    for (const e of dom.entries) if (e.points > 0) cards += e.n;
    return cards <= S27_FEW ? S27_BOTTOM_FEW : S27_BOTTOM_MANY;
  }

  /** S27：庄家示缺的这一门，三家闲家手里还有多少分（估计值，见文件头 S27）。AI_S27 关着时就是原来的「未见分 + 自己的分」。 */
  _voidSuitLivePoints(state, playerIdx, suit, ctx) {
    const dom = ctx.knowledge.domains.get(suit);
    if (!FEAT_S27) return dom.remainingPoints;
    return dom.remainingPoints - dom.unseenPoints * this._pointsInBottomShare(dom);
  }

  /** S27：庄家示缺的这一门算不算「大家都没分」。关着时沿用原口径：严格档要未见分恰好 0，宽松档 ≤5（开着时两档同义）。 */
  _voidSuitDry(state, playerIdx, suit, ctx, strict) {
    const pts = this._voidSuitLivePoints(state, playerIdx, suit, ctx);
    return FEAT_S27 ? pts <= S27_DRY : (strict ? pts === 0 : pts <= 5);
  }

  /** S27 在这一手是否生效：开关开着，且不在收局例外段（领出者手牌 ≤ S27_MIN_HAND 张时整条规则不生效，0 = 没有例外段）。打分、收尾、
   *  _unproductiveVoidLead、S18 那一道都先问它。 */
  _s27Applies(state, playerIdx) {
    return FEAT_S27 && !(S27_MIN_HAND && state.players[playerIdx].hand.length <= S27_MIN_HAND);
  }

  /**
   * S27：这一门是不是「不许主动攻」的门——庄家已示缺、估着大家都没分，而且没有队友示缺这门。
   * 用户 2026-12-30：「只要估计没分，闲家就一个都不主动攻，除非判断有闲家已经也没有这门副牌了，可以跑其他的分」。
   * 有队友示缺这门时是跑分窗口：他可以借这一墩垫掉别的门的分，照原样打。只用公开信息。
   */
  _voidAttackBanned(state, playerIdx, suit, ctx) {
    return !!(this._s27Applies(state, playerIdx) && ctx && ctx.sdy && !ctx.sdy.isDealer && ctx.knowledge && ctx.knowledge.consistent
      && suit !== 'TRUMP' && ctx.sdy.voids && ctx.sdy.voids.dealer.has(suit)
      && !ctx.sdy.voids.others.has(suit) && this._voidSuitDry(state, playerIdx, suit, ctx, false));
  }

  /** S27：这一手领出是不是不许主动攻的那种（庄家示缺、估着没分、没有队友示缺的副门；八张同点甩不算） */
  _isBannedVoidLead(state, playerIdx, cards, ctx) {
    const combo = parseCombo(cards, state.trumpInfo, state.config);
    return !!(combo && !combo.isTrump && combo.type !== 'eight' && this._voidAttackBanned(state, playerIdx, combo.suit, ctx));
  }

  /** S27 收尾：前面哪一级选了不许主动攻的那种领出（中盘推演、前期规划、让牌、真人闲家模型），而别的门还有合法领出时，
   *  换成别的门里贪心分最高的那一手；只剩这种领出时照出。 */
  _avoidDryVoidLead(state, playerIdx, ctx, candidates, pick) {
    if (!this._isBannedVoidLead(state, playerIdx, pick, ctx)) return pick;
    const alts = candidates.filter((cs) => !this._isBannedVoidLead(state, playerIdx, cs, ctx));
    if (!alts.length) return pick;
    // 三家无主时（S26）牌权交出去就回不来：只有这一手稳赢、别门没有稳赢的领出时，宁可送庄家一张垫牌也留住牌权
    if (ctx.sdy.trumpWatch) {
      const sure = (cs) => this._leadSure(this._leadKeepProb(state, playerIdx, parseCombo(cs, state.trumpInfo, state.config), ctx));
      if (sure(pick) >= 1 && !alts.some((cs) => sure(cs) >= 1)) return pick;
    }
    let best = alts[0], bestScore = -Infinity;
    for (const cs of alts) {
      const s = this._scoreLead(state, playerIdx, cs, ctx);
      if (s > bestScore) { bestScore = s; best = cs; }
    }
    return best;
  }

  /** 已无分的绝门不是天然逼主口；庄家还能垫其他分门时，应计入跑分窗口损失。
   *  S27 开着时：庄家示缺、估着没分、没有队友示缺的门（不许主动攻的那些）一律算，不再看庄家能不能将吃、有没有可垫的分门、
   *  上一墩他吃没吃、手牌多少；有队友示缺的门是例外，照原样打，仍走下面的原口径（AI_S27=0 也走原口径）。 */
  _unproductiveVoidLead(state, playerIdx, combo, ctx) {
    const k = ctx && ctx.knowledge;
    if (!k || !k.consistent || ctx.sdy.isDealer || combo.isTrump || combo.type === 'eight'
        || !ctx.sdy.voids.dealer.has(combo.suit)) return false;
    if (this._s27Applies(state, playerIdx) && !ctx.sdy.voids.others.has(combo.suit)) return this._voidSuitDry(state, playerIdx, combo.suit, ctx, false);
    if (k.domains.get(combo.suit).remainingPoints !== 0
        || state.players[playerIdx].hand.length <= Math.max(2, combo.n) || !this._dealerCanRuff(combo, ctx)) return false;
    const dealer = ctx.sdy.dealerIdx;
    const window = ['S', 'H', 'C', 'D'].some((s) => s !== combo.suit
      && k.domains.get(s).remainingPoints > 0 && k.seats[dealer].domains.get(s).count.max > 0);
    if (!window) return false;
    const last = (state.completedTricks || []).slice(-6).reverse().find((t) => t.leadCombo
      && t.leadCombo.suit === combo.suit && t.leadPlayerIdx !== dealer);
    const spent = last && last.plays.find((p) => p.playerIdx === dealer);
    // 只有同结构白墩实际消耗主牌才保留逼主收益；对子/带分墩的将吃不能外推到白单。
    return !(last && last.points === 0 && last.leadCombo.type === combo.type && last.leadCombo.n === combo.n
      && spent && spent.cards.some((c) => domainOf(c, state.trumpInfo) === 'TRUMP'));
  }

  /** 空单上次没有换到庄家的主，且续出还可能让他垫短分门时，比较换门窗口。 */
  _switchAfterFreeDiscard(state, playerIdx, ctx, candidates, pick) {
    if (!ctx.knowledge || !ctx.knowledge.consistent || state.players[playerIdx].hand.length <= 2) return null;
    const { config: cfg, trumpInfo: ti } = state;
    const lead = parseCombo(pick, ti, cfg);
    if (!lead) return null;
    const dry = this._unproductiveVoidLead(state, playerIdx, lead, ctx);
    if (lead.isTrump || (!dry && lead.type !== 'single') || pointsOf(pick, cfg) > 0
        || !ctx.sdy.voids.dealer.has(lead.suit) || !this._dealerCanRuff(lead, ctx)) return null;
    const dealer = ctx.sdy.dealerIdx;
    const recent = (state.completedTricks || []).slice(-6).reverse().filter((t) => t.leadCombo
      && t.leadCombo.type !== 'eight' && t.leadCombo.suit === lead.suit && t.leadPlayerIdx !== dealer);
    const offSuits = (t) => {
      const play = t && t.plays.find((p) => p.playerIdx === dealer);
      const cards = play && play.cards;
      if (!cards || !cards.length) return [];
      const domains = cards.map((c) => domainOf(c, ti));
      return domains.every((d) => d !== 'TRUMP' && d !== lead.suit) ? domains : [];
    };
    const single = recent.find((t) => t.leadCombo.type === 'single');
    // 对子能兑现分不等于白单也能逼主；同门最近已消耗庄家主牌时保留原攻法。
    if (!dry && (!single || single.points !== 0 || !offSuits(single).length || !offSuits(recent[0]).length)) return null;
    const drops = new Map();
    for (const t of recent) for (const suit of new Set(offSuits(t))) drops.set(suit, (drops.get(suit) || 0) + 1);

    let best = null, bestValue = -Infinity;
    const sourcePoints = FEAT_S27 && dry ? 0 : ctx.knowledge.domains.get(lead.suit).remainingPoints;
    for (const cards of candidates) {
      const combo = parseCombo(cards, ti, cfg);
      if (!combo || combo.isTrump || combo.suit === lead.suit || !['single', 'pair'].includes(combo.type)) continue;
      const pts = pointsOf(cards, cfg);
      const safe = pts > 0 && !this._dealerCanBeat(combo, ctx);
      const target = ctx.knowledge.domains.get(combo.suit);
      const range = ctx.knowledge.seats[dealer].domains.get(combo.suit).count;
      const strength = combo.units[0].strength;
      const higher = this._unseenHigher(ctx.di, combo.suit, strength);
      const shown = (state.completedTricks || []).slice(-6).some((t) => t.plays.some((p) => p.playerIdx === dealer
        && p.cards.some((c) => domainOf(c, ti) === combo.suit)));
      // 未见分包含底牌。软判断只用无分控制单抢窗口，不把估计的短门当成确定持牌，
      // 更不因为看见庄家垫了某门，就直接把自己的10/K领进去。
      const soft = combo.type === 'single' && pts === 0 && strength >= 11 && higher <= 2
        && ((drops.get(combo.suit) || 0) >= 2 || (dry && (range.min > 0 || shown)))
        && range.max > 0 && range.expected <= 2.5
        && target.remainingPoints >= sourcePoints + 10;
      if (!safe && !soft) continue;
      const value = (safe ? 30 + pts : strength - 2 * higher) + this._scoreLead(state, playerIdx, cards, ctx) / 4;
      if (value > bestValue) { bestValue = value; best = cards; }
    }
    return best;
  }

  /**
   * 前期单/对接力，以及甩牌被庄家毙后的保分：只模拟本墩后续席位，
   * 不模拟整局，不读取真实队友手牌；末家直接使用确定的结墩结果。
   * 同一组公开信息约束的假设分布比较跑分、小垫、最小压庄/最大压庄。
   * 庄家未出时，未接稳的分牌另按失手概率计价，避免 10/K 一味吃喂分加成。
   */
  _chooseTeamFollow(state, playerIdx, ctx, candidates, pick) {
    const trick = state.currentTrick;
    const ruffedThrow = FEAT_THROW_DEFENSE && this._dealerRuffedThrow(state, ctx);
    if (!trick || trick.plays.length === 0 || (trick.plays.length === 3 && !ruffedThrow)
        || state.players[playerIdx].hand.length <= 2 || candidates.length < 2
        || (!ruffedThrow && (state.players[playerIdx].hand.length <= 10
          || !['single', 'pair'].includes(trick.leadCombo.type)))) return null;
    if (this._currentWinnerTeam(state, trick, state.trumpInfo, state.config) === 1
        && this._teamLocked(state, playerIdx, ctx, trick)) return null;
    const estimates = this._teamFollowEstimates(state, playerIdx, ctx, candidates, pick);
    if (!estimates || estimates.length < 2) return null;
    const key = (cards) => cards.map((c) => c.id).sort().join('|');
    const current = estimates.find((e) => key(e.cards) === key(pick));
    if (!current) return null;
    const dealerPending = !trick.plays.some((p) => p.playerIdx === ctx.sdy.dealerIdx);
    const winner = this._currentWinnerPlay(state, trick, state.trumpInfo, state.config);
    const winnerDomain = winner && domainOf(winner.cards[0], state.trumpInfo);
    const higher = winner ? this._unseenHigher(ctx.di, winnerDomain,
      this._maxStrength(winner.cards, state.trumpInfo)) : 0;
    const exposedRuff = winnerDomain !== 'TRUMP' && ctx.sdy.voids.dealer.has(trick.leadCombo.suit);
    const utility = (e) => this._teamFollowUtility(state, playerIdx, ctx, e, dealerPending);
    let best = current;
    for (const e of estimates) {
      // 单墩评估只覆盖有证据的配合调整，不推翻所有全局控牌先验：
      // ① 庄家未出，当前正准备暴露10/K；② 庄家已出，后位队友高概率接手。
      const protectPoints = FEAT_TEAM_PROTECT && dealerPending && pointsOf(current.cards, state.config) >= 10
        && (higher >= 4 || exposedRuff) && e.teamWin >= current.teamWin - 0.25
        && pointsOf(e.cards, state.config) <= pointsOf(current.cards, state.config);
      const handOff = FEAT_TEAM_HANDOFF && !dealerPending && e.mateWin === 1 && e.teamWin >= current.teamWin;
      // 庄家已经毙甩牌时，必须按剩余席位的公开持牌范围比较保分与接力。
      // 不能沿用“庄家未出才防送分”或“复杂甩牌不评估”的门槛。
      if ((protectPoints || handOff || ruffedThrow) && utility(e) > utility(best) + 1e-9) best = e;
    }
    return best !== current && utility(best) >= utility(current) + (dealerPending ? 4 : 2) ? best.cards : null;
  }

  _teamFollowUtility(state, playerIdx, ctx, estimate, dealerPending) {
    // 顶主/副牌控制牌消耗需计价，不能只为本墩多收一分就拆光后手。
    let cost = 0;
    for (const c of estimate.cards) {
      const dom = domainOf(c, state.trumpInfo);
      const strength = strengthInDomain(c, state.trumpInfo);
      cost += dom === 'TRUMP' ? 2 + Math.max(0, strength - 914) / 15
        : Math.max(0, strength - 10) * 0.75;
    }
    const ruffedThrow = FEAT_THROW_DEFENSE && this._dealerRuffedThrow(state, ctx);
    if (ruffedThrow) cost = this._throwDiscardControlCost(state, playerIdx, estimate.cards, ctx);
    const exposure = pointsOf(estimate.cards, state.config) * (1 - estimate.teamWin)
      * (dealerPending ? 2 : ruffedThrow ? 1 : 0);
    let critical = 0;
    if (ruffedThrow) {
      const pts = pointsOf(estimate.cards, state.config);
      const trickPts = state.currentTrick.plays.reduce((n, p) => n + pointsOf(p.cards, state.config), 0);
      const { sdy } = ctx;
      if (FEAT_R1A && sdy.need > 0 && trickPts + pts >= sdy.need) {
        critical += (10 + Math.min(sdy.need, 15)) * (1 - estimate.teamWin);
      }
      if (FEAT_SWEEP && ((sdy.need <= 0 && sdy.dealerPts >= 180) || sdy.trumpWatch)) {
        critical += pts * 2 * (1 - estimate.teamWin);
      }
    }
    return estimate.signedPoints - cost - exposure - critical
      - (estimate.teamWin === 1 && estimate.signedPoints > 0 ? 0
        : suitControlCost(estimate.cards, state.players[playerIdx].hand, state.trumpInfo, ctx))
      - this._attackerPairCost(estimate.cards, state.players[playerIdx].hand, state.trumpInfo, ctx);
  }

  /** 当前最大确为庄家有效毙掉的副牌甩牌；以引擎争胜结果为准。 */
  _dealerRuffedThrow(state, ctx) {
    const trick = state.currentTrick;
    if (!trick || !trick.leadCombo || trick.leadCombo.type !== 'throw' || trick.leadCombo.isTrump) return false;
    if (ctx.ruffedThrow !== undefined) return ctx.ruffedThrow;
    const winner = this._currentWinnerPlay(state, trick, state.trumpInfo, state.config);
    ctx.ruffedThrow = !!winner && winner.playerIdx === ctx.sdy.dealerIdx
      && winner.cards.every((c) => domainOf(c, state.trumpInfo) === 'TRUMP');
    return ctx.ruffedThrow;
  }

  /**
   * 已输甩牌时逐张计控制成本，主牌强度900不能直接和副牌牌面3~14作差。
   * 小主可用于保分；最后一手控制主仍须考虑自己待跑的分和队友剩余接手能力。
   * 队友仅用公开张数、缺主证据及联合持主估计，不读取真实手牌。
   */
  _throwDiscardControlCost(state, playerIdx, cards, ctx) {
    const ti = state.trumpInfo, hand = state.players[playerIdx].hand;
    const played = new Set(cards.map((c) => c.id));
    const rest = hand.filter((c) => !played.has(c.id));
    let cost = 0;
    const trumps = cards.filter((c) => domainOf(c, ti) === 'TRUMP');
    for (const c of cards) {
      const strength = strengthInDomain(c, ti);
      cost += domainOf(c, ti) === 'TRUMP' ? 1.5 + Math.max(0, strength - 914) / 6
        : Math.max(0, strength - 10) * 0.75;
    }
    if (trumps.length && !rest.some((c) => domainOf(c, ti) === 'TRUMP') && rest.length) {
      const k = ctx.knowledge;
      let support = 0;
      if (k) {
        for (let seat = 0; seat < 4; seat++) {
          if (seat === playerIdx || seat === ctx.sdy.dealerIdx) continue;
          const mate = k.seats[seat];
          support += mate.domains.get('TRUMP').count.expected / Math.max(1, mate.handCount)
            * Math.min(1, mate.handCount / rest.length);
        }
      }
      const strength = this._maxStrength(trumps, ti);
      const control = 1 / (1 + this._unseenHigher(ctx.di, 'TRUMP', strength) / 2);
      const pointsToSave = pointsOf(rest, state.config);
      cost += Math.min(16, pointsToSave * 0.4) * control * (1 - Math.min(1, support) * 0.75);
    }
    return cost;
  }

  /** 庄家已缺门且尚未出：比较小毙和各档大主，连后位队友可能跟出的分一起保。 */
  _chooseRuffProtection(state, playerIdx, ctx, candidates, pick) {
    const trick = state.currentTrick, ti = state.trumpInfo, cfg = state.config;
    const pickedCombo = parseCombo(pick, ti, cfg);
    // 两张残局交给精确求解；复杂甩牌仍按原策略处理。
    if (state.players[playerIdx].hand.length <= 2 || candidates.length < 2
        || !pickedCombo || !pickedCombo.isTrump || !this._wouldWin(state, trick, playerIdx, pick, pickedCombo)
        || trick.leadCombo.isTrump || !['single', 'pair'].includes(trick.leadCombo.type)
        || trick.plays.some((p) => p.playerIdx === ctx.sdy.dealerIdx)
        || !ctx.sdy.voids.dealer.has(trick.leadCombo.suit)
        || !this._dealerCanRuff(trick.leadCombo, ctx)) return null;
    // 只调整已决定将吃的主牌档位；不为假设中的后位分牌打乱垫牌/留底规划。
    if (this._currentWinnerTeam(state, trick, ti, cfg) === 1
        && this._teamLocked(state, playerIdx, ctx, trick)) return null;
    const ruffs = candidates.filter((cs) => cs.every((c) => domainOf(c, ti) === 'TRUMP')
      && this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)));
    if (!ruffs.length) return null;
    const estimates = this._teamFollowEstimates(state, playerIdx, ctx, candidates, pick);
    if (!estimates) return null;
    const current = estimates.find((e) => playKey(e.cards) === playKey(pick));
    if (!current) return null;
    const ruffKeys = new Set(ruffs.map(playKey));
    const trickPts = trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
    const utility = (e) => this._teamFollowUtility(state, playerIdx, ctx, e, true)
      - this._lastTrickReserve(state, playerIdx, e.cards, ctx,
        Math.max(trickPts + pointsOf(e.cards, cfg), e.signedPoints));
    let best = current;
    for (const e of estimates) {
      // 公开记牌已证明小一档也封得住时，允许把规划选中的大王换回副2。
      const safeSaving = e.teamWin >= current.teamWin
        && !this._dealerCanBeat(parseCombo(e.cards, ti, cfg), ctx);
      if (ruffKeys.has(playKey(e.cards)) && (e.teamWin > current.teamWin || safeSaving)
          && utility(e) > utility(best) + 1e-9) best = e;
    }
    return best !== current && utility(best) >= utility(current) + 2 - 1e-9 ? best.cards : null;
  }

  /** 单墩接力概率（含后位队友接手率），只使用自己手牌、已出牌和各席位缺门。 */
  _teamFollowEstimates(state, playerIdx, ctx, candidates, pick, extraCandidates) {
    const ti = state.trumpInfo;
    const cfg = state.config;
    const trick = state.currentTrick;
    const n = trick.leadCombo.n;
    const h = state.players[playerIdx].hand.length;
    // 末家无需猜暗牌，本墩归属和分值可直接由引擎精确裁决。
    if (trick.plays.length === 3) {
      return candidates.map((cards) => {
        const probe = { ...trick, plays: trick.plays.concat([{ playerIdx, cards,
          combo: parseCombo(cards, ti, cfg) }]) };
        const result = resolveTrick(probe, ti, cfg);
        const teamWin = result.winnerIdx === ctx.sdy.dealerIdx ? 0 : 1;
        return { cards, teamWin, mateWin: teamWin && result.winnerIdx !== playerIdx ? 1 : 0,
          signedPoints: result.points * (teamWin ? 1 : -1) };
      });
    }
    const seatVoids = this._r5SeatVoids(state);
    const trumpVoids = this._trumpVoidSeats(state);
    const groups = [];
    for (let seat = 0; seat < 4; seat++) {
      if (seat === playerIdx) continue;
      const voids = new Set(seatVoids[seat]);
      if (trumpVoids[seat]) voids.add('TRUMP');
      groups.push({ seat, size: h - (trick.plays.some((p) => p.playerIdx === seat) ? n : 0), voids });
    }
    this._constrainPublicGroups(ctx, groups);
    // 半跟已出尽该门；跟对子出散牌说明当时没有可跟对子。
    // 按时间倒推补回该家此后公开打出的牌，交给引擎校验每个假设是否可能。
    const later = [[], [], [], []];
    const observations = [];
    for (const t of (state.completedTricks || []).concat([trick]).slice().reverse()) {
      if (!t.leadCombo) continue;
      for (const p of t.plays.slice().reverse()) {
        const groupIdx = groups.findIndex((g) => g.seat === p.playerIdx);
        const followed = p.cards.filter((c) => domainOf(c, ti) === t.leadCombo.suit);
        if (groupIdx >= 0 && p.playerIdx !== t.leadPlayerIdx) {
          if (t.leadCombo.type !== 'eight' && followed.length < t.leadCombo.n) {
            groups[groupIdx].voids.add(t.leadCombo.suit);
          }
          const combo = parseCombo(p.cards, ti, cfg);
          if (t.leadCombo.n > 1 && !(t.leadCombo.type === 'pair'
              && followed.length === 2 && combo && combo.type === 'pair')) {
            observations.push({ groupIdx, seat: p.playerIdx, cards: p.cards,
              leadCombo: t.leadCombo, suffix: p.cards.concat(later[p.playerIdx]) });
          }
        }
        later[p.playerIdx].push(...p.cards);
      }
    }
    const unseen = this._r5UnseenCards(state, playerIdx);
    if (unseen.length !== groups.reduce((sum, g) => sum + g.size, 0) + cfg.bottomCards) return null;
    const { validateFollow } = __require('engine/follow');
    const assignments = this._r5Assignments(unseen, groups, ti,
      TEAM_FOLLOW_SAMPLES * (observations.length ? 4 : 1)).filter((asg) => observations.every((o) => {
      const players = [0, 1, 2, 3].map(() => ({ hand: [] }));
      players[o.seat].hand = asg.hands[o.groupIdx].concat(o.suffix);
      return validateFollow({ players, trumpInfo: ti, currentTrick: { leadCombo: o.leadCombo } },
        o.seat, o.cards, cfg).ok;
    })).slice(0, TEAM_FOLLOW_SAMPLES);
    if (assignments.length === 0) return null;
    const key = (cards) => cards.map((c) => c.id).sort().join('|');
    const evalSet = [];
    const add = (cards) => {
      if (cards && !evalSet.some((e) => key(e) === key(cards))) evalSet.push(cards);
    };
    add(pick);
    (extraCandidates || []).forEach(add);
    if (FEAT_THROW_DEFENSE && this._dealerRuffedThrow(state, ctx)) {
      add(candidates.slice().sort((a, b) => this._scoreFollowSdy(state, playerIdx, b, ctx)
        - this._scoreFollowSdy(state, playerIdx, a, ctx))[0]);
    }
    const cheap = candidates.slice().sort((a, b) => pointsOf(a, cfg) - pointsOf(b, cfg)
      || this._maxStrength(a, ti) - this._maxStrength(b, ti));
    add(cheap[0]);
    if (FEAT_ATTACKER_PAIR) {
      // 保对的散牌可能既不是最小牌，也不是分最多的牌，必须进入比较集。
      add(cheap.slice().sort((a, b) =>
        this._attackerPairCost(a, state.players[playerIdx].hand, ti, ctx)
          - this._attackerPairCost(b, state.players[playerIdx].hand, ti, ctx)
        || pointsOf(a, cfg) - pointsOf(b, cfg) || this._maxStrength(a, ti) - this._maxStrength(b, ti))[0]);
    }
    const winning = cheap.filter((cards) => this._wouldWin(state, trick, playerIdx, cards, parseCombo(cards, ti, cfg)))
      .sort((a, b) => this._maxStrength(a, ti) - this._maxStrength(b, ti)
        || pointsOf(a, cfg) - pointsOf(b, cfg));
    // 单/对的合法压牌均保留，尤其是够压庄、但不必烧大王的中间主牌。
    winning.forEach(add);
    add(cheap.slice().sort((a, b) => pointsOf(b, cfg) - pointsOf(a, cfg))[0]);
    const seats = groups.map((g) => g.seat);
    return evalSet.map((cards) => {
      let wins = 0, mateWins = 0, signedPoints = 0;
      for (const asg of assignments) {
        const ss = this._r5SimState(state, ctx, playerIdx, seats, asg, 0);
        this._r5Apply(ss, playerIdx, cards, parseCombo(cards, ti, cfg));
        let seat = this._nextSeat(state, playerIdx);
        while (ss.currentTrick) {
          const legal = legalMoves(ss, seat);
          if (!legal.length) return null;
          // 后续玩家只按其假设手牌及当前公开墩面选牌；不递归调用接力推演。
          let next = legal[0], bestScore = -Infinity;
          for (const c of legal) {
            const score = this._scoreFollow(ss, seat, c, null);
            if (score > bestScore) { bestScore = score; next = c; }
          }
          this._r5Apply(ss, seat, next, parseCombo(next, ti, cfg));
          seat = this._nextSeat(state, seat);
        }
        const result = ss.tricks[0];
        const attackWon = result.winnerIdx !== ctx.sdy.dealerIdx;
        if (attackWon) wins++;
        if (attackWon && result.winnerIdx !== playerIdx) mateWins++;
        signedPoints += result.points * (attackWon ? 1 : -1);
      }
      return { cards, teamWin: wins / assignments.length, mateWin: mateWins / assignments.length,
        signedPoints: signedPoints / assignments.length };
    }).filter(Boolean);
  }

  /**
   * 领出打分。
   * @param {object} state
   * @param {number} playerIdx
   * @param {Array<object>} cards
   * @returns {number}
   */
  _scoreLead(state, playerIdx, cards_, ctx) {
    // 三打一：庄家用增强领出；攻方保留基线节奏，并计入领单拆对的成本。
    if (ctx && ctx.sdy.isDealer) return this._scoreLeadSdy(state, playerIdx, cards_, ctx);
    const cfg = state.config;
    const ti = state.trumpInfo;
    const combo = parseCombo(cards_, ti, cfg);
    // 八张同点甩：整墩必赢（无人能压），自带分一锅端（8 个 10 = 80 分）——压倒性优先
    if (combo && combo.type === 'eight') return 80 + combo.points * 2;
    const myTeam = this._camp(state, playerIdx);
    const isDealerTeam = myTeam === 0;
    const hand = state.players[playerIdx].hand;
    const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
    let score = 0;
    let reserve = 0;

    // 末墩抠底意识：剩最后一墩（手牌=领出张数）且攻方 → 最大牌
    const isLastTrick = hand.length === cards_.length;
    const freeDiscard = ctx && this._unproductiveVoidLead(state, playerIdx, combo, ctx);
    // S27：庄家示缺、估着大家都没分、又没有队友示缺的门——不许主动攻（见文件头 S27）
    const banned = !!(FEAT_S27 && ctx && !ctx.sdy.isDealer && combo.type !== 'eight'
      && this._voidAttackBanned(state, playerIdx, combo.suit, ctx));
    if (isLastTrick && !isDealerTeam) {
      score += 50 + this._maxStrength(cards_, ti) / 100;
    }

    // 三打一攻方领出：末墩储备——剩墩 ≤5 时别把「剩余牌无敌」的大主领出去送墩，
    // 留着末墩将吃抠底（升级模式无记牌上下文，维持基线）
    if (ctx && !ctx.sdy.isDealer) {
      reserve = this._lastTrickReserve(state, playerIdx, cards_, ctx, pointsOf(cards_, cfg));
      score -= reserve;
      if (combo.type === 'single') score -= this._attackerPairCost(cards_, hand, ti, ctx);
      // 配合领出（v4，实测校准）：庄家示缺门的副牌 → 领空牌逼庄烧主
      // （三家主牌总量碾压一家，庄主耗尽即攻方收割；400 局同种子 A/B
      // 对比「避让缺门 58.8% → 逼烧主 43.0% 庄胜率」，方向相反收益巨大）；
      // 领分仍罚——被将吃等于白送庄家分。
      // 已无分且庄家能垫其他分门时撤去逼主加成；能杀不等于愿意杀。
      // S8（2026-12-04 用户指正）：源门已无分（remainingPoints=0）且庄家缺门
      // （将吃口）时，续出该门=白送庄家垫其他分门的短牌——庄家把短分门
      // 垫空后，攻方剩余分牌再无领出窗口，庄家用散主就能逐墩毙掉。
      // 对子/甩牌同样适用（不是只有单张）：无分门的结构领出只消耗自己
      // 的牌型资产，换不回任何东西。罚值按「其他门剩余分密度」加权——
      // 庄家可垫的分门越多，白送窗口越贵。
      if (!combo.isTrump && ctx.sdy.voids && ctx.sdy.voids.dealer.has(combo.suit)
          && (!FEAT_S6 || !['throw'].includes(combo.type)
            || !this._protectedThrow(combo, ctx))
          && !banned
          && (!FEAT_POINT_PLAN || this._dealerCanRuff(combo, ctx))) {
        score += (freeDiscard ? 0 : 6) - pointsOf(cards_, cfg) * 1.5;
        // S8：源门无分的结构续出惩罚（单/对/甩全覆盖）
        // v2（2026-12-07 用户二次指正）：阈值从 ===0 放宽到 ≤5——剩 0~5 分
        // 实质等价无分（攻方拿不满且 5 分内必有庄家将吃拦路）；并加
        // 连续性加重：上一墩同门刚无分领出过 → 「一直出」正是给庄家制造
        // 安全甩牌环境（庄家清短门/垫分门后攻方窗口全关），再罚 6。
        if (FEAT_S8 && ctx.knowledge && ctx.knowledge.consistent
            && ctx.knowledge.domains.get(combo.suit).remainingPoints <= 5) {
          const dealerSeat = ctx.sdy.dealerIdx;
          const feedWindows = ['S', 'H', 'C', 'D'].filter((s) => s !== combo.suit
            && ctx.knowledge.domains.get(s).remainingPoints > 0
            && ctx.knowledge.seats[dealerSeat].domains.get(s).count.max > 0).length;
          if (feedWindows > 0) {
            score -= 6 + feedWindows * 4; // 每个可被垫空的分门 +4；≥2 窗口时 14 分罚
            const last = (state.completedTricks || [])[(state.completedTricks || []).length - 1];
            if (last && last.leadPlayerIdx === playerIdx && last.leadCombo
                && last.leadCombo.suit === combo.suit && last.points === 0) {
              score -= 6; // 连续无分续送：庄家正在获得安全甩牌环境
            }
          }
        }
      }
      // （v6.3 负结果存档：主牌战已输时「大牌走墩」领出加成 +8 实测
      // a-new 40.0→41.8——大牌对子自带 10~20 分进隐性缺门将吃白送庄家，
      // 且挤掉实证 +8.8pp 的逼烧主节奏（烧庄主的将吃额度优于自己走墩）。
      // 大牌的正确用法是留着跟牌反压庄家的控牌领出，不是领出去送检。）
      // R2 甩牌风险管理：legalMoves 经 validateThrow 引擎真值校验，AI 甩牌
      // 永不罚分，唯一败法=缺门家结构将吃整墩夺走（实测 400 局攻方副牌甩牌
      // 36% 被庄家将吃夺墩、全是缺门将吃；但总暴露仅 ~0.25 分/局，整体期望
      // 仍为正——庄家已示缺门的甩牌按上方「领分仍罚」计价已够）。此处只
      // 补隐性缺门：按该门未见牌密度估（3 家共需 3n 张才能全跟），只罚带分
      // 甩牌。主牌域甩牌不可能被将吃（validateThrow 已保证无更大主牌单元）。
      if (FEAT_R2 && combo.type === 'throw' && !combo.isTrump
          && !(ctx.sdy.voids && ctx.sdy.voids.dealer.has(combo.suit))) {
        const ptsT = pointsOf(cards_, cfg);
        const list = ctx.di.byDomain.get(combo.suit);
        const unseenSuit = list ? list.reduce((s, e) => s + e.unseen, 0) : 0;
        const risk = Math.max(0, Math.min(1, 1 - unseenSuit / (3 * combo.n)));
        score -= ptsT * 1.5 * risk;
      }
      // S6（2026-11-27 用户指正+牌谱实证）：带对副甩的「无主对保护」。引擎
      // isEffectiveTrumpFollow 规定将吃甩牌须结构对应——对子槽要用主对压，庄家
      // 没有主对就压不住（单王/大主散张不能毙对子）。庄家已示缺门+公开证据
      // 表明其主对不足本甩的对子数（trumpPairThreats 或 _dealerCanRuff 上界）
      // → 带对甩牌的「领分仍罚」与 R2 将吃风险都应撤销，反而按对子数加成：
      // 牌谱里 ♠KKQQ/♥6644 类带对甩在庄家无主对时 100% 收墩（庄家垫大牌都
      // 没用），纯单张甩则被两张小主廉价将吃全灭——带对是闲家甩牌的护甲。
      if (FEAT_S6 && combo.type === 'throw' && !combo.isTrump && combo.units.length && !banned
          && ctx.sdy.voids && ctx.sdy.voids.dealer.has(combo.suit)) {
        const pairs = combo.units.reduce((n, u) => n + (u.type === 'single' ? 0 : u.cards.length / 2), 0);
        if (pairs > 0 && !this._dealerCanRuff(combo, ctx)) {
          score += pointsOf(cards_, cfg) * 1.5 + pairs * 6 + (combo.n >= 3 ? 4 : 0);
        }
      }
    }

    if (combo.isTrump) {
      // 主牌领出
      if (trumps.length > hand.length / 2) {
        score += 15; // 主多清主
      }
      if (combo.type === 'tractor') score += 12;
      if (combo.type === 'pair') score += 6;
      if (combo.type === 'pair' && cards_[0].rank === 'BJ') score += 12; // 对大王整对必赢：别拆成两单送墩
      if (combo.type === 'single' && cards_[0].rank === 'BJ') {
        if (FEAT_JOKER_RESERVE && cfg.gameMode === 'san_da_yi' && !isDealerTeam) {
          // 已有领出权，领大王是在花控制牌；与近末墩储备取较大成本，避免重复罚。
          const cost = this._jokerLeadCost(state, playerIdx, cards_);
          if (cost > 0) score -= Math.max(0, cost - reserve);
          else score += 8; // 主力不足时，保留原有大王锁墩用途。
        } else score += 8;
      }
      if (FEAT_JOKER_RESERVE && ctx && !isDealerTeam && combo.type === 'single'
          && hand.some((c) => c.rank === 'BJ')
          && !this._dealerCanBeat(combo, ctx)) score += this._trumpFeedValue(ctx) * 0.75;
    } else {
      // 副牌领出
      const domainCards_ = hand.filter((c) => domainOf(c, ti) === combo.suit);
      if (combo.type === 'tractor' && this._isBiggestInDomain(cards_, domainCards_, ti, cfg)) {
        score += 14; // 大拖几乎必赢
      }
      if (combo.type === 'pair' && this._isBiggestPair(cards_, domainCards_, ti)) {
        score += 10;
      }
      if (combo.type === 'single' && this._isBiggestSingle(cards_, domainCards_, ti)) {
        score += 7;
      }
      // 庄家方副牌领出倾向小牌（保控制）
      if (isDealerTeam && combo.type === 'single') {
        score += (14 - this._maxStrength(cards_, ti)) / 14 * 5;
      }
      // 分牌不领出（送分风险）；S6 保护成立的带对甩牌例外（不受将吃威胁）
      if (!(FEAT_S6 && !isDealerTeam && ctx && this._protectedThrow(combo, ctx))) {
        score -= pointsOf(cards_, cfg) / 2;
      }
    }
    if (ctx && !ctx.sdy.isDealer && FEAT_POINT_PLAN) {
      score += this._attackerLeadPlan(state, playerIdx, cards_, combo, ctx);
      if (!combo.isTrump && ctx.sdy.voids.dealer.has(combo.suit) && !freeDiscard && !banned) {
        // 风险/送分成本仍由上方计入；短门先清大牌，长门的合法甩牌按消耗张数加权。
        score += clearanceValue(cards_, hand, ti, ctx.throwCooperation);
        if (combo.type === 'throw' && hand.filter((c) => domainOf(c, ti) === combo.suit).length >= 4) {
          score += Math.min(12, (combo.n - 1) * 2);
        }
      }
      if (freeDiscard) score -= 8 + Math.min(8, (combo.n - 1) * 4);
    }
    // S27：不许主动攻的门，逼主加成、清障、甩牌张数加成都不给，另罚 S27_PEN（每多一张再加 4，最多 8）
    if (banned) score -= S27_PEN + Math.min(8, (combo.n - 1) * 4);
    // S26 领出：三家主牌打光、庄家手里还有主（trumpWatch）时，牌权让出去就再也将不回来——
    // 按「庄家夺不走这一墩」的概率加分：稳赢的先兑现，不把牌权领进庄家的将吃口。
    // 概率过 S26_HI 的都算稳赢、加满分，它们之间仍按原来的分排（带分的稳对子、稳甩不被单张 A 反超）；S26_LO 以下不加。
    if (FEAT_S26 && S26_LEAD && ctx && !ctx.sdy.isDealer && ctx.sdy.trumpWatch && ctx.knowledge
        && ctx.knowledge.consistent && !combo.isTrump && combo.type !== 'eight') {
      score += S26_W * this._leadSure(this._leadKeepProb(state, playerIdx, combo, ctx));
    }
    // S21 加分形态：没出过的副门优先领单张（攻方；庄家领出走 _scoreLeadSdy）
    if (FEAT_S21 && S21_MODE === 'bonus' && ctx && !ctx.sdy.isDealer && !isLastTrick) {
      score += this._freshSuitProbe(state, playerIdx, cards_, combo, ctx);
    }
    return score;
  }

  /**
   * S26：闲家这手领出庄家夺不走的概率。只用公开持牌范围和未见牌，不读庄家手牌和底牌。
   * 庄家夺墩只有两条路：缺门将吃（没有对应的主牌结构就吃不了）、同门有更大的同型单元；
   * 概率按「庄家手里 n 张是从未见牌里按比例抽的」估。甩牌候选已在公开视图上过 validateThrow，同门没人压得住。
   * @returns {number} 0~1
   */
  _leadKeepProb(state, playerIdx, combo, ctx) {
    const k = ctx.knowledge;
    const dealer = k.seats[ctx.sdy.dealerIdx].domains;
    const range = dealer.get(combo.suit);
    const pool = ctx.di.total, n = k.seats[ctx.sdy.dealerIdx].handCount; // 庄家剩几张是公开信息
    if (!(pool > 0) || !(n > 0) || n > pool) return 0;
    // 庄家这 n 张里，指定的 bad 张一张都没有的概率
    const noneOf = (bad) => {
      if (bad <= 0) return 1;
      if (pool - n < bad) return 0;
      let p = 1;
      for (let i = 0; i < bad; i++) p *= (pool - n - i) / (pool - i);
      return p;
    };
    let pVoid;
    if (range.count.min > 0) pVoid = 0;
    else if (range.count.max === 0) pVoid = 1;
    else pVoid = noneOf((ctx.di.byDomain.get(combo.suit) || []).reduce((s, e) => s + e.unseen, 0));
    let notBeaten = 1;
    if (combo.type === 'pair' || combo.type === 'tractor') {
      // 更大的对子要同一个牌键的两张都在庄家手里
      const keys = (ctx.di.byDomain.get(combo.suit) || [])
        .filter((e) => e.unseen >= 2 && e.s > combo.units[0].strength).length;
      notBeaten = Math.max(0, 1 - keys * (n / pool) * ((n - 1) / Math.max(1, pool - 1)));
    } else if (combo.type === 'single') {
      notBeaten = noneOf(this._unseenHigher(ctx.di, combo.suit, combo.units[0].strength));
    }
    const beatsIfVoid = this._dealerCanRuff(combo, ctx) ? 1 : 0;
    return Math.max(0, Math.min(1, 1 - (pVoid * beatsIfVoid + (1 - pVoid) * (1 - notBeaten))));
  }

  /** S26：留权概率折成「稳赢程度」——S26_LO 以下 0，S26_HI 以上 1，中间线性。 */
  _leadSure(keep) {
    return Math.max(0, Math.min(1, (keep - S26_LO) / (S26_HI - S26_LO)));
  }

  /** 单大王的后手/扣底机会成本。仅用自己的余牌，rollout也遵守同一储备原则。 */
  _jokerLeadCost(state, playerIdx, cards_) {
    const hand = state.players[playerIdx].hand;
    if (hand.length === 1) return 0;
    const ti = state.trumpInfo;
    const other = hand.filter((c) => c.id !== cards_[0].id && domainOf(c, ti) === 'TRUMP');
    const strong = other.length >= 3 && handUnits(other).some((cs) => cs.length === 2
      || strengthInDomain(cs[0], ti) >= 950);
    return strong ? 14 : 0;
  }

  /** 队友已公开无主时，估计其本墩能跑的最高分；估计不是保证，不读取队友手牌。 */
  _trumpFeedValue(ctx) {
    if (ctx.trumpFeedValue !== undefined) return ctx.trumpFeedValue;
    const k = ctx.knowledge;
    if (!k) return 0;
    const levels = [...new Set([...k.domains.values()].reduce((xs, d) =>
      xs.concat(d.entries.filter((e) => e.n > 0 && e.points > 0).map((e) => e.points)), []))].sort((a, b) => a - b);
    let feed = 0;
    for (let seat = 0; seat < 4; seat++) {
      if (seat === k.dealerIdx || k.seats[seat].domains.get('TRUMP').count.max > 0) continue;
      if (seat === k.viewerIdx) continue;
      let previous = 0;
      for (const points of levels) {
        let none = 1;
        for (const [dom, d] of k.domains) {
          if (dom === 'TRUMP' || !d.unseen) continue;
          const count = k.seats[seat].domains.get(dom).count.expected;
          const scoring = d.entries.reduce((n, e) => n + (e.points >= points ? e.n : 0), 0);
          none *= Math.pow(Math.max(0, 1 - scoring / d.unseen), count);
        }
        feed += (points - previous) * (1 - none);
        previous = points;
      }
    }
    ctx.trumpFeedValue = feed;
    return feed;
  }

  /**
   * 跟牌打分。
   * @param {object} state
   * @param {number} playerIdx
   * @param {Array<object>} cards
   * @returns {number}
   */
  _scoreFollow(state, playerIdx, cards_, ctx) {
    if (ctx) return this._scoreFollowSdy(state, playerIdx, cards_, ctx);
    const cfg = state.config;
    const ti = state.trumpInfo;
    const trick = state.currentTrick;
    const lead = trick.leadCombo;
    const myTeam = this._camp(state, playerIdx);
    const isLast = trick.plays.length === 3; // 我是末家

    const combo = parseCombo(cards_, ti, cfg);
    const pts = pointsOf(cards_, cfg);
    const trickPts = trick.plays.reduce((s, p) => s + pointsOf(p.cards, cfg), 0);
    const curWinnerTeam = this._currentWinnerTeam(state, trick, ti, cfg);
    const teamWinning = curWinnerTeam === myTeam;

    const canWin = this._wouldWin(state, trick, playerIdx, cards_, combo);

    let score = 0;
    if (canWin) {
      // 末家必赢 → 最大分收益
      if (isLast) {
        score += 30 + pts * 2 + trickPts;
      } else {
        // 非末家能赢：用最小能赢牌（省大牌）
        const strength = this._maxStrength(cards_, ti);
        score += 20 - strength / 100 + Math.min(pts, 10);
        // 中家已方领先且墩分高 → 大概率保留控制
        if (teamWinning && trickPts >= TRUMP_IN_THRESHOLD) score += 8;
      }
      // 攻方收分意识
      if (myTeam !== 0) {
        score += trickPts / 2 + pts;
      }
    } else {
      // 赢不了：垫牌策略
      const isTrumpPlay = cards_.every((c) => domainOf(c, ti) === 'TRUMP');
      if (isTrumpPlay) {
        score -= 20; // 浪费主牌
      }
      // 队友稳赢 → 喂分
      if (teamWinning) {
        score += pts * 1.5;
      } else {
        score -= pts; // 对手可能赢 → 不送分
      }
      // 垫最小
      score += (20 - this._maxStrength(cards_, ti)) / 20 * 6;
    }
    return score;
  }

  /* --------------------- 三打一增强：记牌 + 合同意识 --------------------- */

  /**
   * 决策上下文（每手牌构建一次）：记牌器 + 各域未见牌强度表 + 庄家得分形势。
   * 未见牌 = 全副牌 - 已出 - 我手牌（含底牌，视为在对手处，略保守但诚实——不偷看）。
   */
  _buildCtx(state, playerIdx) {
    const ti = state.trumpInfo;
    const mem = buildMemory(state, playerIdx);
    const di = { byDomain: new Map(), total: mem.remainingCount };
    const RANKS = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2'];
    const keys = [];
    ['S', 'H', 'C', 'D'].forEach((su) => RANKS.forEach((r) => keys.push({ suit: su, rank: r, isJoker: false })));
    keys.push({ suit: 'JOKER', rank: 'BJ', isJoker: true });
    keys.push({ suit: 'JOKER', rank: 'RJ', isJoker: true });
    keys.forEach((k) => {
      const unseen = mem.remainingOfKey(`${k.suit}-${k.rank}`);
      if (unseen <= 0) return;
      const fake = { suit: k.suit, rank: k.rank, isJoker: k.isJoker };
      const d = domainOf(fake, ti);
      if (!di.byDomain.has(d)) di.byDomain.set(d, []);
      di.byDomain.get(d).push({ s: strengthInDomain(fake, ti), unseen });
    });
    const sdy = this._sdyCtx(state, playerIdx);
    const knowledge = !sdy.isDealer && FEAT_POINT_PLAN ? buildPublicKnowledge(state, playerIdx, mem) : null;
    // 庄家沿用缺门视图；闲家采用含当前墩、半跟出尽证据的公开记牌。
    sdy.voids = this._voidsFromSeats(this._r5SeatVoids(state), sdy.dealerIdx);
    if (knowledge) sdy.voids = this._voidsFromSeats(knowledge.voids, sdy.dealerIdx);
    // 主牌战已输侦查（v6.3 满分防守触发器）：我无主 + 两队友都已示主牌
    // 缺门 + 庄家仍可能持主（其余主牌也可能在底牌）→ 提前防守庄家扫分。
    // 不等 180 分：抢回每一分，1 分破满分、need 分否决合同。
    const tv = this._trumpVoidSeats(state);
    const myTr = state.players[playerIdx].hand
      .filter((c) => domainOf(c, ti) === 'TRUMP').length;
    const mates = [0, 1, 2, 3].filter((s) => s !== playerIdx && s !== sdy.dealerIdx);
    const unseenTr = (di.byDomain.get('TRUMP') || []).reduce((s, e) => s + e.unseen, 0);
    // 主牌还有大单不等于还能毙对子；每个牌键分别计数，不能把不同花色的2凑成对。
    // 有对必跟对时，庄家在主对墩散跟过一次，就已证明此后没有主对。
    const dealerNoTrumpPair = tv[sdy.dealerIdx] || (state.config.mustFollowPairAsPair
      && (state.completedTricks || []).concat(state.currentTrick ? [state.currentTrick] : []).some((t) => {
        if (!t.leadCombo || t.leadCombo.type !== 'pair' || !t.leadCombo.isTrump
            || t.leadPlayerIdx === sdy.dealerIdx) return false;
        const p = t.plays.find((p) => p.playerIdx === sdy.dealerIdx);
        const combo = p && parseCombo(p.cards, ti, state.config);
        return p && (!combo || combo.type !== 'pair' || !combo.isTrump);
      }));
    sdy.trumpPairThreats = dealerNoTrumpPair ? 0 : this._unseenHigherPairs(di, 'TRUMP', -Infinity);
    if (knowledge) sdy.trumpPairThreats = knowledge.seats[sdy.dealerIdx].domains.get('TRUMP').pairs.max;
    sdy.trumpWatch = FEAT_SWEEP && !sdy.isDealer && myTr === 0 && unseenTr > 0
      && (knowledge
        ? knowledge.seats[sdy.dealerIdx].domains.get('TRUMP').count.max > 0
          && mates.every((s) => knowledge.seats[s].domains.get('TRUMP').count.max === 0)
        : mates.every((s) => tv[s]));
    const ctx = { mem, di, sdy, knowledge, pointValues: state.config.pointValues };
    // S26 护张：三家主牌打光时，记下手里每门「上面还有几张没出过的更大牌」的最大牌和它现有的护张数
    if (FEAT_S26 && S26_DISCARD && sdy.trumpWatch && knowledge) ctx.cover = this._coverPlan(state, playerIdx, ctx);
    ctx.throwCooperation = buildThrowCooperation(state, playerIdx, ctx);
    ctx.suitControl = buildSuitControl(state, playerIdx, ctx);
    ctx.suitControlSafeFeed = !!(state.currentTrick && state.currentTrick.plays.length
      && !sdy.isDealer && this._currentWinnerTeam(state, state.currentTrick, ti, state.config) === 1
      && this._teamLocked(state, playerIdx, ctx, state.currentTrick));
    return ctx;
  }

  /**
   * 已示主牌缺门（终身有效）：主牌领出墩上一张主都没跟 = 主牌缺门。
   * 与 _r5SeatVoids 的「整墩同门才算跟」判定不同：主牌墩只要含任意主牌
   * 即非缺门（半跟=手里有主），避开部分跟误判；独立成集不进 R3/R5 采样。
   */
  _trumpVoidSeats(state) {
    const ti = state.trumpInfo;
    const res = [false, false, false, false];
    (state.completedTricks || []).forEach((t) => {
      if (!t.leadCombo || !t.leadCombo.isTrump) return;
      t.plays.forEach((p) => {
        if (!p.cards.some((c) => domainOf(c, ti) === 'TRUMP')) res[p.playerIdx] = true;
      });
    });
    return res;
  }

  /**
   * 按席位缺门集 → 庄家/任意攻方两个聚合视图。
   * 缺门信息一经示出终身有效（三打一配合核心情报，见 _r5SeatVoids）。
   * @returns {{dealer:Set<string>, others:Set<string>}} 庄家缺门 / 任意攻方缺门
   */
  _voidsFromSeats(seatVoids, dealerIdx) {
    const res = { dealer: seatVoids[dealerIdx], others: new Set() };
    for (let s = 0; s < seatVoids.length; s++) {
      if (s !== dealerIdx) seatVoids[s].forEach((v) => res.others.add(v));
    }
    return res;
  }

  /** 庄家形势：dealerIdx / 已得分 / 距合同差 / 剩余手牌 */
  _sdyCtx(state, playerIdx) {
    const dealerIdx = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
    let dealerPts = (state.penaltyPoints && state.penaltyPoints.dealer) || 0;
    (state.completedTricks || []).forEach((t) => {
      if (t.winnerIdx === dealerIdx) dealerPts += t.points;
    });
    return {
      dealerIdx,
      isDealer: playerIdx === dealerIdx,
      dealerPts,
      need: (state.contractScore || 0) - dealerPts,
      handLen: state.players[playerIdx].hand.length
    };
  }

  /** 域内未见更强牌的张数（0 = 我这单元在剩余牌里已无对手） */
  _unseenHigher(di, domain, strength) {
    const list = di.byDomain.get(domain);
    if (!list) return 0;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      if (list[i].s > strength) n += list[i].unseen;
    }
    return n;
  }

  /** 未见牌中仍可能成对的更大牌键数；单张不能压对子。仅作保守威胁上界。 */
  _unseenHigherPairs(di, domain, strength) {
    return (di.byDomain.get(domain) || []).filter((e) => e.unseen >= 2 && e.s > strength).length;
  }

  /**
   * 闲家失去完整对子的机会成本：所有点数均保留基础价值；公开主对减少、
   * 同门更大潜在对子减少和临近末墩时更值得留。只看公开牌和自己的手牌，
   * 「可能还有主对」不等于断言庄家握有主对，未知底牌也保守算作未见牌。
   */
  _attackerPairCost(cards_, hand, ti, ctx) {
    if (!FEAT_ATTACKER_PAIR || !ctx || ctx.sdy.isDealer || cards_.length === hand.length) return 0;
    const played = new Set(cards_.map((c) => c.id));
    const groups = new Map();
    hand.forEach((c) => {
      const key = `${c.suit}-${c.rank}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    });
    let cost = 0;
    groups.forEach((list) => {
      const left = list.filter((c) => !played.has(c.id)).length;
      const lostPairs = Math.floor(list.length / 2) - Math.floor(left / 2);
      if (!lostPairs) return;
      const c = list[0], dom = domainOf(c, ti);
      let value = 7;
      value += Math.max(0, 3 - this._unseenHigherPairs(ctx.di, dom, strengthInDomain(c, ti)));
      if (dom !== 'TRUMP') value += Math.max(0, 4 - ctx.sdy.trumpPairThreats);
      if (hand.length <= 6) value += 3;
      cost += lostPairs * value;
    });
    return cost;
  }

  /** 组合的每个单元在剩余牌里都无更大者（副牌仍可能被将吃，配 _ruffFactor 折减） */
  _isSureCombo(combo, di) {
    if (!combo) return false;
    return combo.units.every((u) => this._unseenHigher(di, combo.suit, u.strength) === 0);
  }

  /** 副牌被将吃风险折减（0.4~1）：该门占剩余牌比例越低，缺门将吃概率越高 */
  _ruffFactor(di, domain) {
    const list = di.byDomain.get(domain);
    const inDom = list ? list.reduce((s, e) => s + e.unseen, 0) : 0;
    if (inDom === 0 || di.total === 0) return 1;
    return Math.max(0.4, Math.min(1, (inDom / di.total) * 3));
  }

  /** 只有上界确认为0/不足结构，才断言庄家不能毙；估计值不作为锁墩证据。 */
  _dealerCanRuff(combo, ctx) {
    if (!ctx.knowledge) return true;
    const dealer = ctx.knowledge.seats[ctx.sdy.dealerIdx].domains;
    const tr = dealer.get('TRUMP');
    if (combo.isTrump || dealer.get(combo.suit).count.min > 0 || tr.count.max < combo.n) return false;
    const pairsNeeded = combo.units.reduce((n, u) => n + (u.type === 'single' ? 0 : u.cards.length / 2), 0);
    return tr.pairs.max >= pairsNeeded;
  }

  /**
   * S6：本甩牌是否受「无主对保护」——含对子、庄家已示缺门、且庄家主对
   * 上界不足以覆盖甩牌对子数（isEffectiveTrumpFollow 的结构对应要求对子槽
   * 必须主对压）。满足时庄家唯一将吃通道被规则封死，整墩攻方必收。
   */
  _protectedThrow(combo, ctx) {
    if (!combo.units || !combo.units.length) return false;
    const pairs = combo.units.reduce((n, u) => n + (u.type === 'single' ? 0 : u.cards.length / 2), 0);
    return pairs > 0 && !this._dealerCanRuff(combo, ctx);
  }

  /** 保守判断庄家是否仍可能压住单张/对子；甩牌等复杂结构不作额外锁墩承诺。
   *  跨域混垫（主+副、两门副牌）没有牌型（parseCombo 为 null），同样按「可能被压」处理——
   *  接力比较集里的混垫候选曾让这里直接读 null.type 抛错，AI 该手出不了牌。 */
  _dealerCanBeat(combo, ctx) {
    if (!combo || !ctx.knowledge || !['single', 'pair'].includes(combo.type)) return true;
    const dom = ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get(combo.suit);
    const enough = combo.type === 'pair' ? dom.pairs.max > 0 : dom.count.max > 0;
    const higher = combo.type === 'pair'
      ? this._unseenHigherPairs(ctx.di, combo.suit, combo.units[0].strength)
      : this._unseenHigher(ctx.di, combo.suit, combo.units[0].strength);
    return (enough && higher > 0) || (!combo.isTrump && this._dealerCanRuff(combo, ctx));
  }

  _constrainPublicGroups(ctx, groups) {
    if (!ctx.knowledge) return;
    for (const g of groups) {
      g.voids = new Set([...g.voids, ...ctx.knowledge.voids[g.seat]]);
      if (ctx.knowledge.consistent) g.domains = ctx.knowledge.seats[g.seat].domains;
    }
  }

  _attackerLeadPlan(state, playerIdx, cards_, combo, ctx) {
    if (!ctx.knowledge || combo.isTrump) return 0;
    const pts = pointsOf(cards_, state.config);
    // S6：受无主对保护的带对甩牌（庄家缺门+主对不足）整墩攻方必收，
    // 与「确认庄家压不住的单/对」同属安全跑分通道。
    if (FEAT_S6 && combo.type === 'throw' && this._protectedThrow(combo, ctx)) {
      const dom = ctx.knowledge.domains.get(combo.suit);
      return pts * 1.25 + (dom.remainingPoints > 0 ? 3 : 0);
    }
    if (!['single', 'pair'].includes(combo.type)) return 0;
    const dom = ctx.knowledge.domains.get(combo.suit);
    if (!this._dealerCanBeat(combo, ctx)) {
      // 确认主牌/主对不足时及时跑分；未见分含未知底牌，不能当作队友必有分。
      return pts * 1.25 + (dom.remainingPoints > 0 ? 3 : 0);
    }
    return 0;
  }

  /** S21 在这一局是否生效：加分形态处处生效；换牌 / 出 A 形态看 _freshSuitSwapOn */
  _s21AppliesToGame(state, playerIdx) {
    return FEAT_S21 && (S21_MODE === 'bonus' || this._freshSuitSwapOn(state, playerIdx));
  }

  /**
   * S21 出 A 形态：闲家在领出、座位在 AI_S21_SEATS 里（缺省三个座位都出）、手里有「到这一手为止一张都没出过」的副门的 A，
   * 就先出 A（两张 A 都在手里就出对 A）。返回要出的牌，不适用返回 null。
   * 只用记牌器和自己的手牌；庄家已示缺的那门不出（A 会被将吃）。
   * 座位按出牌顺序算：庄家的下家（庄家这一墩末家）是 3，上家（庄家第 2 个出）是 1，对家是 2。
   */
  _s21AceLead(state, playerIdx, ctx) {
    if (!(FEAT_S21 && S21_ACE) || !ctx || ctx.sdy.isDealer || this.difficulty === 'easy') return null;
    const trick = state.currentTrick;
    if ((trick && trick.plays.length) || !this._freshSuitSwapOn(state, playerIdx)) return null;
    const order = state.playOrder || [0, 1, 2, 3];
    const k = (order.indexOf(state.dealerIdx) - order.indexOf(playerIdx) + order.length) % order.length;
    if (!S21_SEATS.includes(String(k))) return null;
    const ti = state.trumpInfo, hand = state.players[playerIdx].hand;
    for (const suit of ['S', 'H', 'C', 'D']) {
      if (suit === ti.trumpSuit || ctx.mem.playedByDomain[suit] !== 0) continue;
      if (ctx.sdy.voids && ctx.sdy.voids.dealer.has(suit)) continue;
      const aces = hand.filter((c) => !c.isJoker && c.suit === suit && c.rank === 'A');
      if (aces.length) return aces.slice(0, 2);
    }
    return null;
  }

  /** S21 自己定的领出：出 A 形态下这张就是 _s21AceLead 要出的牌；换牌 / 加分形态下这张单张是探子 */
  _s21OwnLead(state, playerIdx, pick, ctx) {
    const key = (cs) => cs.map((c) => c.id).sort().join('+');
    const ace = this._s21AceLead(state, playerIdx, ctx);
    if (ace && key(ace) === key(pick)) return true;
    return this._freshSuitProbe(state, playerIdx, pick, parseCombo(pick, state.trumpInfo, state.config), ctx) > 0;
  }

  /** S21 换牌形态在这一手是否参与：这一局生效、是换牌形态、闲家在领出 */
  _s21SwapDecides(state, playerIdx, ctx, isLead) {
    return !!(FEAT_S21 && S21_SWAP && isLead && ctx && !ctx.sdy.isDealer && this.difficulty !== 'easy'
      && this._freshSuitSwapOn(state, playerIdx));
  }

  /** S21（换牌 / 出 A 形态）在哪些局生效：这里只有 AI_S21_ALL=1 才开；线上闲家（strategy-shared.js）另在真人独自坐庄时开（都要 AI_S21 没关） */
  _freshSuitSwapOn(state, playerIdx) {
    return S21_ALL;
  }

  /**
   * S21：没出过的副门里，这张单张是不是该门的「探子」。是则返回正数（加分形态下是加的分，换牌形态下只作标记），其余返回 0。
   * 探子 = 该门手里最小的无分散单（AI_S21_TOP 时是最大的；不拆自己的对、不带分）。
   * 「没出过」= 到这一手为止全场没出过这门副牌的任何一张（含垫牌）。
   * 只用记牌器和自己的手牌；加分形态另按公开估计的庄家对子数决定先探哪一门。
   */
  _freshSuitProbe(state, playerIdx, cards_, combo, ctx) {
    if (!FEAT_S21 || S21_ACE || !ctx || !combo || ctx.sdy.isDealer || combo.isTrump || combo.type !== 'single') return 0;
    const hand = state.players[playerIdx].hand;
    if (hand.length <= 1 || ctx.mem.playedByDomain[combo.suit] !== 0) return 0;
    const ti = state.trumpInfo;
    const mine = hand.filter((h) => domainOf(h, ti) === combo.suit);
    const probe = mine.filter((h) => pointValue(h, state.config) === 0 && !mine.some((o) => o !== h && o.rank === h.rank))
      .reduce((a, h) => (!a || (S21_TOP ? strengthInDomain(h, ti) > strengthInDomain(a, ti)
        : strengthInDomain(h, ti) < strengthInDomain(a, ti)) ? h : a), null);
    if (!probe || probe !== cards_[0]) return 0;
    if (S21_SWAP) return 1;
    const range = ctx.knowledge && ctx.knowledge.consistent
      ? ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get(combo.suit) : null;
    return S21_BONUS + 2 * (range ? range.pairs.expected : 0.5);
  }

  /**
   * S20：这手领出下两个队友有没有分可跑（估计值；0 = 不适用或无分可跑）。须同时满足：
   *  ① 本家主牌 ≤ S20_TRUMPS——已没法靠主牌控场/毙牌，领出的价值就是给队友开跑分墩；
   *  ② 副牌对子或含对的甩牌，且庄家夺不走：对子看 _dealerCanBeat（同门更大对与主对
   *     将吃的上界都不够）；甩牌候选已在公开视图上过 validateThrow（同门无人能压），
   *     只须排除将吃（_dealerCanRuff）；
   *  ③ 该门对队友还有分可跑。
   * 只用公开持牌范围估计，不读队友手牌；估计值只作门槛，不用来给候选排序。
   */
  _pairRunPoints(state, playerIdx, cards_, combo, ctx) {
    const k = ctx && ctx.knowledge, ti = state.trumpInfo;
    if (!FEAT_S20 || !k || !k.consistent || combo.isTrump) return 0;
    if (state.players[playerIdx].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length > S20_TRUMPS) return 0;
    const leadPairs = combo.units.reduce((n, u) => n + (u.type === 'single' ? 0 : u.cards.length / 2), 0);
    if (combo.type === 'pair') {
      if (this._dealerCanBeat(combo, ctx)) return 0;
    } else if (combo.type === 'throw') {
      if (!leadPairs || this._dealerCanRuff(combo, ctx)) return 0;
    } else return 0;
    if (!ctx.pairRun) ctx.pairRun = new Map();
    const key = `${combo.suit}:${combo.n}`;
    if (!ctx.pairRun.has(key)) ctx.pairRun.set(key, this._mateRunEstimate(k, playerIdx, ctx.sdy.dealerIdx, combo.suit, combo.n));
    return ctx.pairRun.get(key);
  }

  /**
   * 两个队友在一墩 n 张的领出上能跑的分（上界性质的估计）：有该门须跟该门，按他在该门
   * 未见牌里的期望份额折算该门未见分；已示缺的可自由垫，按其余各门未见分的期望份额估他
   * 手里的分。每家最多 min(n, 持牌数) 张分牌；随 n 不减。
   */
  _mateRunEstimate(k, viewerIdx, dealerIdx, suit, n) {
    const dom = k.domains.get(suit);
    let total = 0;
    for (let seat = 0; seat < 4; seat++) {
      if (seat === viewerIdx || seat === dealerIdx) continue;
      const ranges = k.seats[seat].domains, range = ranges.get(suit);
      if (range.count.max === 0) {
        let held = 0;
        for (const [d, dm] of k.domains) {
          if (d !== suit && dm.unseen) held += dm.unseenPoints * ranges.get(d).count.expected / dm.unseen;
        }
        total += Math.min(n * 10, held);
      } else {
        const expected = range.count.expected;
        const held = dom.unseen ? dom.unseenPoints * expected / dom.unseen : 0;
        total += Math.min(Math.min(n, expected) * 10, held);
      }
    }
    return total;
  }

  /** 这手领出庄家是否夺得住：对子/单张看 _dealerCanBeat；甩牌已在公开视图上确认同门无人能压，只看将吃。 */
  _leadBeatable(state, cards, ctx) {
    const combo = parseCombo(cards, state.trumpInfo, state.config);
    return combo.type === 'throw' ? this._dealerCanRuff(combo, ctx) : this._dealerCanBeat(combo, ctx);
  }

  /**
   * S20 在这一手是否参与：闲家领出，且不在「合同未定的最后 S20_LATE_HANDS 张」里。那一段闲家的推演以
   * 破合同为目标（R5 残局求解；R3 在 3~10 张运行，闲家领出走胜率目标或 S9 关键领出），这一墩多跑
   * 几分不是关键。固定残局（tests/fixtures/ai-contract-replays.json seed 429）：推演选的单张被换成
   * 对子，闲家由胜转负。AI_S20_LATE=1 照插（对照用）。
   */
  _pairRunApplies(state, playerIdx, ctx) {
    if (!FEAT_S20 || !ctx || ctx.sdy.isDealer) return false;
    if (S20_LATE) return true;
    return !(ctx.sdy.need > 0 && ctx.sdy.need <= this._remainingPoints(state, ctx)
      && state.players[playerIdx].hand.length <= S20_LATE_HANDS);
  }

  /**
   * S20 收尾：局面适用（有 _pairRunPoints > 0 的候选）而前面的打分/推演最终选了别的领出时，改成这些
   * 候选里原打分最高的一手——只在对子/带对甩与别的领出之间分先后，同类内部仍按原打分（含末墩
   * 储备），不按跑分估计重排。现有选择本身已是庄家压不住的领出（如大王）时默认不插手。
   */
  _pairRunLead(state, playerIdx, ctx, candidates, pick) {
    if (!this._pairRunApplies(state, playerIdx, ctx)) return pick;
    const ti = state.trumpInfo, cfg = state.config;
    const safe = candidates.filter((cs) => this._pairRunPoints(state, playerIdx, cs, parseCombo(cs, ti, cfg), ctx) > 0);
    if (!safe.length || safe.some((cs) => playKey(cs) === playKey(pick))) return pick;
    if (!S20_SURE && !this._leadBeatable(state, pick, ctx)) return pick;
    const score = (cs) => this._scoreLead(state, playerIdx, cs, ctx);
    return safe.reduce((best, cs) => (score(cs) > score(best) ? cs : best));
  }

  /** 这手领出是否属于 S20 的对子跑分（局面适用、庄家压不住、队友有分可跑的副对/带对甩）；只用于让 S18 不再改写它。 */
  _isPairRunLead(state, playerIdx, cards) {
    try {
      const ctx = this._buildCtx(state, playerIdx);
      return this._pairRunApplies(state, playerIdx, ctx)
        && this._pairRunPoints(state, playerIdx, cards, parseCombo(cards, state.trumpInfo, state.config), ctx) > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * S22：牌权价值。同一组符合公开约束的采样里，各家手里的单元（对子整组、散单各一组，同一张牌只算一次）庄家压不住的个数，
   * 对采样取平均；庄家一侧对称地算三家闲家都压不住的单元。自己用真实手牌、队友和庄家用采样，量纲一致。
   * 只用公开信息：别人的张数由自己的手牌和本墩已出张数推，不读队友手牌和底牌。每次决策只算一次（缓存在 ctx 上）。
   * @returns {{seats: Map<number, number>, value: Function, me: number, mates: number[], dealerIdx: number,
   *            assignments: Array, groups: Array, after: Function}|null} after(cards)：自己出掉这手后的牌权价值
   */
  _leadPower(state, playerIdx, ctx) {
    if (ctx.leadPower !== undefined) return ctx.leadPower;
    ctx.leadPower = null; // 先置空：下面任何一步不成立都不重算
    try {
      const cfg = state.config, ti = state.trumpInfo, hand = state.players[playerIdx].hand;
      const dealerIdx = ctx.sdy.dealerIdx, trick = state.currentTrick;
      if (!ctx.knowledge || !ctx.knowledge.consistent || hand.length < 3) return null;
      const seatVoids = this._r5SeatVoids(state), trumpVoids = this._trumpVoidSeats(state);
      const groups = [];
      for (let seat = 0; seat < 4; seat++) {
        if (seat === playerIdx) continue;
        const voids = new Set(seatVoids[seat]);
        if (trumpVoids[seat]) voids.add('TRUMP');
        groups.push({ seat, size: hand.length - (trick && trick.plays.some((p) => p.playerIdx === seat) ? trick.leadCombo.n : 0), voids });
      }
      this._constrainPublicGroups(ctx, groups);
      const unseen = this._r5UnseenCards(state, playerIdx);
      if (unseen.length !== groups.reduce((n, g) => n + g.size, 0) + cfg.bottomCards) return null;
      const assignments = this._r5Assignments(unseen, groups, ti, S22_SAMPLES, this._beliefSpec(ctx, groups));
      if (!assignments.length) return null;
      const mates = groups.filter((g) => g.seat !== dealerIdx).map((g) => g.seat);
      const gi = groups.findIndex((g) => g.seat === dealerIdx);
      const sums = new Map([[playerIdx, 0], [dealerIdx, 0], ...mates.map((m) => [m, 0])]);
      const dealers = assignments.map((asg) => asg.hands[gi]);
      assignments.forEach((asg) => {
        const bySeat = new Map(groups.map((g, i) => [g.seat, asg.hands[i]]));
        const dealerHand = bySeat.get(dealerIdx);
        sums.set(playerIdx, sums.get(playerIdx) + this._s22Value(hand, [dealerHand], ti, cfg));
        mates.forEach((m) => sums.set(m, sums.get(m) + this._s22Value(bySeat.get(m), [dealerHand], ti, cfg)));
        sums.set(dealerIdx, sums.get(dealerIdx) + this._s22Value(dealerHand, [hand, ...mates.map((m) => bySeat.get(m))], ti, cfg));
      });
      const seats = new Map([...sums].map(([seat, v]) => [seat, v / assignments.length]));
      const after = (cards) => {
        const ids = new Set(cards.map((c) => c.id)), rest = hand.filter((c) => !ids.has(c.id));
        return dealers.reduce((n, d) => n + this._s22Value(rest, [d], ti, cfg), 0) / dealers.length;
      };
      ctx.leadPower = { seats, value: (seat) => seats.get(seat), me: seats.get(playerIdx), mates, dealerIdx,
        assignments, groups, after };
      return ctx.leadPower;
    } catch (e) {
      return null;
    }
  }

  /** S22：一手牌的牌权价值 = 庄家（threats）压不住的单元数 + 带分的那些单元再按分加一点（S22_PTS_W） */
  _s22Value(hand, threats, ti, cfg) {
    let v = 0;
    for (const cs of leadUnits(hand)) if (this._unitUnbeatable(cs, threats, ti)) v += 1 + S22_PTS_W * pointsOf(cs, cfg);
    return v;
  }

  /** 这组牌（单张或对子）领出去，threats（每家一手牌）都压不住：同门没有更大的同型单元，缺门的也没有对应的主牌可毙。 */
  _unitUnbeatable(cs, threats, ti) {
    const dom = domainOf(cs[0], ti), s = strengthInDomain(cs[0], ti), pair = cs.length === 2;
    const twins = (list, c) => list.some((o) => o !== c && o.suit === c.suit && o.rank === c.rank);
    for (const hand of threats) {
      const same = hand.filter((c) => domainOf(c, ti) === dom);
      if (same.length) {
        if (same.some((c) => strengthInDomain(c, ti) > s && (!pair || twins(same, c)))) return false;
      } else if (dom !== 'TRUMP') {
        const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
        if (pair ? trumps.some((c) => twins(trumps, c)) : trumps.length) return false;
      }
    }
    return true;
  }

  /**
   * S22 领出让牌（用户原话的直译）：「自己没实力的时候，想到某个队友有强牌但拿不到牌权，就想办法让他拿到下一轮的牌权」。
   * 自己的牌权价值不超过 S22_WEAK、某个队友高出的差 ≥ S22_GAP 时，在合法领出里挑一手这个队友接得住的——按 _leadPower 的
   * 同一组采样，他在这一门有庄家压不住、又比这手大的单元，这样的采样占到 S22_P 以上；几手都接得住就取原打分最高的，
   * 且不能比原领出多带分、打分低过 S22_TOL。原领出本来就送得到（同样口径）就不动。
   * 只在手牌 > S22_MIN_HAND 张时做：之后的领出有 R3 推演和 R5 搜索。返回改出的牌；不改变出牌时返回 null。
   */
  _handoffLead(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S22 || !S22_LEAD) return null;
    const hand = state.players[playerIdx].hand, ti = state.trumpInfo, cfg = state.config;
    if (hand.length <= S22_MIN_HAND || candidates.length < 2) return null;
    const power = this._leadPower(state, playerIdx, ctx);
    if (!power || power.me > S22_WEAK) return null;
    const strong = power.mates.filter((m) => power.value(m) >= power.me + S22_GAP);
    if (!strong.length) return null;
    const gi = power.groups.findIndex((g) => g.seat === power.dealerIdx);
    const dom = (cs) => domainOf(cs[0], ti), str = (cs) => strengthInDomain(cs[0], ti);
    // 每个采样里，强队友手里「庄家压不住」的单元
    const catchers = power.assignments.map((asg) => strong.map((m) => leadUnits(asg.hands[power.groups.findIndex((g) => g.seat === m)])
      .filter((cs) => this._unitUnbeatable(cs, [asg.hands[gi]], ti))).filter((units) => units.length));
    const canCatch = (cs) => catchers.filter((list) => list.some((units) => units.some((u) => u.length === cs.length
      && dom(u) === dom(cs) && str(u) > str(cs)))).length / catchers.length;
    if (canCatch(pick) >= S22_P) return null; // 原领出本来就送得到
    const baseScore = this._scoreLead(state, playerIdx, pick, ctx), basePts = pointsOf(pick, cfg);
    let best = null, bestScore = baseScore - S22_TOL;
    for (const cs of candidates) {
      const co = parseCombo(cs, ti, cfg);
      if (!co || !['single', 'pair'].includes(co.type) || pointsOf(cs, cfg) > basePts || canCatch(cs) < S22_P) continue;
      const s = this._scoreLead(state, playerIdx, cs, ctx);
      if (s > bestScore) { bestScore = s; best = cs; }
    }
    return best;
  }

  /**
   * S22 跟牌让牌：本墩已锁定归闲家、队友在压，本家这手（不带分的超压）会把牌权抢过来，而队友的牌权价值比自己出完这手后
   * 高 ≥ S22_GAP 时，改成不赢这墩的跟法里打分最高的。队友的牌力只能估计，自己的是确切的。
   * 只管不带分的超压：带分的那手本意在落袋，拿确定的分换牌权不在这里做。返回改出的牌；不改变出牌时返回 null。
   */
  _handoffFollow(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S22 || !S22_FOLLOW) return null;
    const trick = state.currentTrick, ti = state.trumpInfo, cfg = state.config;
    if (!trick || !trick.plays.length) return null;
    const winner = this._currentWinnerPlay(state, trick, ti, cfg), hand = state.players[playerIdx].hand;
    if (!winner || winner.playerIdx === playerIdx || winner.playerIdx === ctx.sdy.dealerIdx
        || hand.length <= trick.leadCombo.n || pointsOf(pick, cfg) > 0
        || !this._teamLocked(state, playerIdx, ctx, trick)
        || !this._wouldWin(state, trick, playerIdx, pick, parseCombo(pick, ti, cfg))) return null;
    const power = this._leadPower(state, playerIdx, ctx);
    if (!power || power.value(winner.playerIdx) < power.after(pick) + S22_GAP) return null;
    const ducks = candidates.filter((cs) => !this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)));
    if (!ducks.length) return null;
    return ducks.reduce((best, cs) => this._scoreFollow(state, playerIdx, cs, ctx) > this._scoreFollow(state, playerIdx, best, ctx) + 1e-9 ? cs : best);
  }

  /**
   * S23：本家手里「这一墩打完就是这门最大」的副牌，返回 id 集合。没出过的牌里既没有比它大的，也没有和它同点数的另一张
   * （同大不压先出）；只算庄家没示缺、公开还可能持有的门。只用记牌器和公开持牌范围。
   */
  _sureTopCards(state, playerIdx, ctx, suit) {
    const ids = new Set(), ti = state.trumpInfo, hand = state.players[playerIdx].hand;
    if (!ctx.knowledge || !ctx.knowledge.consistent || ctx.sdy.voids.dealer.has(suit)) return ids;
    if (ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get(suit).count.max <= 0) return ids;
    hand.forEach((c) => {
      if (domainOf(c, ti) === 'TRUMP' || c.suit !== suit) return;
      // 同点数的另一张不在场上了（已出，或两张都在我手里）：之后没人能用「先出」压我
      if (ctx.mem.remainingOfKey(`${c.suit}-${c.rank}`) !== 0) return;
      if (this._unseenHigher(ctx.di, suit, strengthInDomain(c, ti)) > 0) return;
      ids.add(c.id);
    });
    return ids;
  }

  /**
   * S25 末家几张牌都能赢下这一墩时出最小的那张：本家是末家、pick 能赢这一墩、另有牌面分相同、也能赢、牌力更小
   * （要拆对的按 _attackerPairCost 折成牌力比较）的合法跟法时，换成牌力最小的那一手。
   * 只在「同样能赢、同样带分」的出法之间挑，不改变「赢不赢这一墩」「出不出分牌」。返回改出的牌；不改变时返回原选择。
   */
  _cheapestWinner(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S25) return pick;
    const ti = state.trumpInfo, cfg = state.config, trick = state.currentTrick;
    if (!trick || trick.plays.length !== 3) return pick;
    if (!this._wouldWin(state, trick, playerIdx, pick, parseCombo(pick, ti, cfg))) return pick;
    const hand = state.players[playerIdx].hand;
    const power = (cards_) => this._maxStrength(cards_, ti) + (S25_PAIR ? this._attackerPairCost(cards_, hand, ti, ctx) * 100 : 0);
    const pickPts = pointsOf(pick, cfg);
    let best = null, bestPower = power(pick);
    for (const cs of candidates) {
      if (pointsOf(cs, cfg) !== pickPts) continue;
      const p = power(cs);
      if (p >= bestPower || !this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg))) continue;
      best = cs; bestPower = p;
    }
    return best || pick;
  }

  /**
   * S23 输墩不垫现成的必赢牌：庄家领副牌单张、这一墩归庄家且本家赢不了、庄家手里还剩 ≤ S23_DEALER_MAX 张时，
   * 原选择垫掉了 _sureTopCards 里的牌，就改成不垫的合法跟法里贪心分最高的一手，多送的分不超过 S23_MAX_PTS。返回改出的牌；不改变时返回原选择。
   */
  _keepSureTop(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S23) return pick;
    const ti = state.trumpInfo, cfg = state.config, trick = state.currentTrick;
    if (!trick || !trick.plays.length || trick.leadPlayerIdx !== ctx.sdy.dealerIdx) return pick;
    if (trick.leadCombo.isTrump || !(trick.leadCombo.type === 'single' || (S23_PAIR && trick.leadCombo.type === 'pair'))) return pick;
    // 庄家剩牌数按公开信息算：本家还没出这一墩，各家墩前张数相同，庄家已经出了领出的 n 张（不读庄家的手牌对象）
    if (state.players[playerIdx].hand.length - trick.leadCombo.n > S23_DEALER_MAX) return pick;
    // 队友在压、或本家自己能赢：这一墩不归庄家，垫牌照原打分
    if (this._currentWinnerTeam(state, trick, ti, cfg) !== 0) return pick;
    if (candidates.some((cs) => this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)))) return pick;
    const suits = S23_SCOPE === 'led' ? [trick.leadCombo.suit] : ['S', 'H', 'C', 'D'];
    const tops = new Set();
    suits.forEach((s) => this._sureTopCards(state, playerIdx, ctx, s).forEach((id) => tops.add(id)));
    if (!tops.size || !pick.some((c) => tops.has(c.id))) return pick;
    const pickPts = pointsOf(pick, cfg);
    const keep = candidates.filter((cs) => !cs.some((c) => tops.has(c.id)) && pointsOf(cs, cfg) <= pickPts + S23_MAX_PTS);
    if (!keep.length) return pick;
    return keep.reduce((best, cs) => this._scoreFollow(state, playerIdx, cs, ctx) > this._scoreFollow(state, playerIdx, best, ctx) + 1e-9 ? cs : best);
  }

  /**
   * S26 跟牌（接在 S23 后面）：三家主牌打光、庄家手里还有主（trumpWatch）时，S23 的条件放宽——庄家领副牌单张或对子（不看庄家还剩
   * 几张）、这一墩归庄家且本家赢不了，原选择垫掉了 _sureTopCards 里这一门的牌，就改成不垫的合法跟法里贪心分最高的一手，
   * 多送的分不超过 S26_MAX_PTS。三家都没主，这张顶张是之后唯一还能从庄家手里赢回一墩、拿回牌权的牌。
   * 返回改出的牌；不改变时返回原选择。
   */
  _keepTopNoTrump(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S26 || !S26_FOLLOW) return pick;
    const ti = state.trumpInfo, cfg = state.config, trick = state.currentTrick;
    if (!trick || !trick.plays.length || !ctx.sdy.trumpWatch) return pick;
    if (trick.leadPlayerIdx !== ctx.sdy.dealerIdx || trick.leadCombo.isTrump) return pick;
    if (!(trick.leadCombo.type === 'single' || trick.leadCombo.type === 'pair')) return pick;
    if (this._currentWinnerTeam(state, trick, ti, cfg) !== 0) return pick;
    if (candidates.some((cs) => this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)))) return pick;
    const tops = this._sureTopCards(state, playerIdx, ctx, trick.leadCombo.suit);
    if (!tops.size || !pick.some((c) => tops.has(c.id))) return pick;
    const pickPts = pointsOf(pick, cfg);
    const keep = candidates.filter((cs) => !cs.some((c) => tops.has(c.id)) && pointsOf(cs, cfg) <= pickPts + S26_MAX_PTS);
    if (!keep.length) return pick;
    return keep.reduce((best, cs) => this._scoreFollow(state, playerIdx, cs, ctx) > this._scoreFollow(state, playerIdx, best, ctx) + 1e-9 ? cs : best);
  }

  _cashPlan(state, playerIdx, cards_, ctx) {
    if (!FEAT_ENTRY_PLAN || !ctx.knowledge) return { points: 0, runs: [], safe: [] };
    const key = playKey(cards_);
    if (!ctx.cashPlans) ctx.cashPlans = new Map();
    if (!ctx.cashPlans.has(key)) {
      const ids = new Set(cards_.map((c) => c.id));
      ctx.cashPlans.set(key, cashPlan(state.players[playerIdx].hand.filter((c) => !ids.has(c.id)),
        state.trumpInfo, state.config, (combo) => this._dealerCanBeat(combo, ctx)));
    }
    return ctx.cashPlans.get(key);
  }

  /** 总剩余分包括自己手牌、当前墩和未知底牌；已完成墩才永久离开牌池。 */
  _remainingPoints(state, ctx) {
    return Math.max(0, ctx.mem.totalPoints
      - (state.completedTricks || []).reduce((n, t) => n + t.points, 0));
  }

  _beliefSpec(ctx, groups) {
    if (!FEAT_BOTTOM_BELIEF || !ctx.knowledge || !ctx.knowledge.consistent) return null;
    const groupIdx = groups.findIndex((g) => g.seat === ctx.sdy.dealerIdx);
    return { groupIdx,
      target: FEAT_R4 ? ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get('TRUMP').count.expected : null,
      bottomTarget: ctx.knowledge.bottom.points.expected,
      bottomTrumpTarget: ctx.knowledge.bottom.domains.get('TRUMP').expected,
      pointValues: ctx.pointValues };
  }

  /** 无分的副牌门不再拼大控制；夺回领出权能立即跑分、或已到末墩时仍值得争。 */
  _drySuitControlCost(state, playerIdx, cards_, ctx) {
    if (!ctx.knowledge) return 0;
    const lead = state.currentTrick.leadCombo, hand = state.players[playerIdx].hand;
    if (lead.isTrump || hand.length <= lead.n
        || ctx.knowledge.domains.get(lead.suit).remainingPoints > 0) return 0;
    let cashable = this._cashPlan(state, playerIdx, cards_, ctx).points;
    if (!FEAT_ENTRY_PLAN) for (const c of hand) {
      if (cards_.some((p) => p.id === c.id) || domainOf(c, state.trumpInfo) === 'TRUMP') continue;
      const pts = pointValue(c, state.config);
      if (pts && !this._dealerCanBeat(parseCombo([c], state.trumpInfo, state.config), ctx)) cashable += pts;
    }
    const cost = cards_.some((c) => domainOf(c, state.trumpInfo) === 'TRUMP') ? 24 : 18;
    return Math.max(0, cost - cashable);
  }

  /**
   * 末墩储备惩罚（三打一攻方）：底分归末墩赢家 ×1，庄家埋底几乎必埋分，
   * 攻方为末墩留住大主、顶主对，以及庄家无更大副对/无主对可毙的副牌对。
   * 按自己单/对结构估计剩余出牌次数；副对还须保有接手入口。
   * 罚 = max(0, 期望底分 - 本墩分) × 接近度；领出时也计入候选自带分。
   * 底分先验受未知底牌容量、各门范围和剩余分约束；末墩本身不省牌。
   * S28：生效窗口放宽到 S28_TRICKS 次领出，主牌只认真顶主（S28_HI），能甩的带对副牌牌型也算末墩赢牌（_s28On）。
   */
  _lastTrickReserve(state, playerIdx, cards_, ctx, trickValue) {
    if (!ctx) return 0;
    const s28 = FEAT_S28 && this._s28On();
    const win = s28 ? S28_TRICKS : 5;
    const ti = state.trumpInfo;
    const hand = state.players[playerIdx].hand;
    const tricksLeft = FEAT_ENTRY_PLAN ? handTempo(hand) : hand.length / cards_.length;
    if (tricksLeft > win || tricksLeft <= 1) return 0;
    const { di } = ctx;
    const topN = s28 && S28_RES_HI ? S28_HI : 1;
    let hitsReserve = cards_.some((c) => domainOf(c, ti) === 'TRUMP'
      && this._unseenHigher(di, 'TRUMP', strengthInDomain(c, ti)) <= topN);
    if (FEAT_POINT_PLAN && ctx.knowledge) {
      const combo = parseCombo(cards_, ti, state.config);
      if (combo.type === 'pair') {
        hitsReserve = combo.isTrump
          ? this._unseenHigherPairs(di, 'TRUMP', combo.units[0].strength) === 0
          : hand.length >= 2 * combo.n && !this._dealerCanBeat(combo, ctx);
      }
      // S28：动了能甩的带对副牌牌型里的牌
      if (!hitsReserve && s28 && S28_SHAPE && cards_.some((c) => this._s28ThrowShapes(state, playerIdx, ctx).has(c.suit))) hitsReserve = true;
    }
    if (!hitsReserve) return 0;
    if (FEAT_ENTRY_PLAN && ctx.knowledge) {
      const combo = parseCombo(cards_, ti, state.config);
      // 副对需要主动领出。剩余牌没有接手入口时，不能为虚构的末墩路线拒绝兑现。
      if (!combo.isTrump && !this._cashPlan(state, playerIdx, cards_, ctx).safe.length) return 0;
    }
    const bottomExp = FEAT_POINT_PLAN && ctx.knowledge
      ? (FEAT_BOTTOM_BELIEF ? ctx.knowledge.bottom.points.expected
        : Math.min(BOTTOM_POINTS_EXP, [...ctx.knowledge.domains.values()].reduce((n, d) => n + d.unseenPoints, 0)))
      : BOTTOM_POINTS_EXP;
    const ramp = s28 ? Math.max(0, Math.min(1, (win + 1 - tricksLeft) / win)) : (6 - tricksLeft) / 5;
    return Math.max(0, bottomExp - trickValue) * ramp;
  }

  /** S28 在这一手是否参与：基类只看 AI_S28_ALL；线上闲家（strategy-shared.js）另在真人独自坐庄时开 */
  _s28On() {
    return S28_ALL || !!this.s28Mode;
  }

  /**
   * S28：手里「能甩的带对副牌牌型」所在的门——这一门整门一起甩合法（公开视图上同门没人压得住）、含对子、庄家将吃不了。
   * 每次决策只算一次（缓存在 ctx 上）。只用自己手牌和公开持牌范围，不读庄家手牌和底牌。
   * @returns {Set<string>}
   */
  _s28ThrowShapes(state, playerIdx, ctx) {
    if (ctx.s28Shapes) return ctx.s28Shapes;
    const shapes = new Set();
    ctx.s28Shapes = shapes;
    try {
      const k = ctx.knowledge;
      if (!k || !k.consistent || !FEAT_PUBLIC_THROW || ctx.sdy.isDealer) return shapes;
      const ti = state.trumpInfo, cfg = state.config, hand = state.players[playerIdx].hand;
      // 只带公开视图要的四个字段：整份状态拷贝会把底牌属性读一遍
      const view = publicPlayView({ config: state.config, trumpInfo: ti, currentTrick: null, players: state.players },
        playerIdx, this._r5UnseenCards(state, playerIdx), k);
      for (const suit of ['S', 'H', 'C', 'D']) {
        if (suit === ti.trumpSuit) continue;
        const mine = hand.filter((c) => !c.isJoker && c.suit === suit);
        // 整手就是这一门时甩出去就是末墩，不必保护；没有对子的散牌不算
        if (mine.length < 3 || mine.length >= hand.length) continue;
        if (new Set(mine.map((c) => c.rank)).size === mine.length) continue;
        if (!validatePlay(view, playerIdx, mine).ok) continue;
        const combo = parseCombo(mine, ti, cfg);
        if (combo && combo.type === 'throw' && !this._dealerCanRuff(combo, ctx)) shapes.add(suit);
      }
    } catch (e) { /* 甩牌视图不成立时不保护 */ }
    return shapes;
  }

  /**
   * S28：手里的「末墩赢牌」——其上没出过的更大主牌 ≤ S28_HI 张的主牌、庄家压不住的整对、能甩的带对牌型里的牌。返回 id 集合
   * （缓存在 ctx 上）。只用记牌器、自己手牌和公开持牌范围。
   */
  _s28WinnerCards(state, playerIdx, ctx) {
    if (ctx.s28Winners) return ctx.s28Winners;
    const ids = new Set();
    ctx.s28Winners = ids;
    const k = ctx.knowledge;
    if (!k || !k.consistent) return ids;
    const ti = state.trumpInfo, cfg = state.config, hand = state.players[playerIdx].hand;
    const shapes = S28_SHAPE ? this._s28ThrowShapes(state, playerIdx, ctx) : null;
    const byKey = new Map();
    hand.forEach((c) => {
      const dom = domainOf(c, ti);
      if (dom === 'TRUMP') {
        if (this._unseenHigher(ctx.di, 'TRUMP', strengthInDomain(c, ti)) <= S28_HI) ids.add(c.id);
        return;
      }
      if (shapes && shapes.has(c.suit)) { ids.add(c.id); return; }
      const key = `${c.suit}-${c.rank}`;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(c);
    });
    byKey.forEach((list) => {
      if (list.length < 2) return;
      const combo = parseCombo(list.slice(0, 2), ti, cfg);
      if (combo && combo.type === 'pair' && !this._dealerCanBeat(combo, ctx)) list.slice(0, 2).forEach((c) => ids.add(c.id));
    });
    return ids;
  }

  /**
   * S28 输墩不垫末墩赢牌（收尾处的一条规则，接在 S26 后面）：这一墩归庄家、本家任何一手都赢不了、还不是末墩时，
   * 原选择垫掉了 _s28WinnerCards 里的牌，就改成不垫这些牌的合法跟法里贪心分最高的一手，多送的分不超过 S28_MAX_PTS。
   * 庄家有满分风险时不多送分；这一墩的分会让庄家跨过合同线（卡点）时，换的那一手不许比原选择多送分。
   * 用户 2026-12-24 说明过同一原则：「走到最后一手的时候…保留实力扣底是更划算的，前一手给庄家丢一些分更合理」。
   * 返回改出的牌；不改变时返回原选择。
   */
  _keepWinnerOnLoss(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S28 || !S28_KEEP || !this._s28On()) return pick;
    const ti = state.trumpInfo, cfg = state.config, trick = state.currentTrick;
    if (!trick || !trick.plays.length || !ctx.knowledge || !ctx.knowledge.consistent) return pick;
    if (state.players[playerIdx].hand.length <= trick.leadCombo.n) return pick; // 末墩本身
    if (this._currentWinnerTeam(state, trick, ti, cfg) !== 0) return pick;
    if (candidates.some((cs) => this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)))) return pick;
    const winners = this._s28WinnerCards(state, playerIdx, ctx);
    if (!winners.size || !pick.some((c) => winners.has(c.id))) return pick;
    const pickPts = pointsOf(pick, cfg), trickPts = trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
    const { sdy } = ctx;
    const sweep = (sdy.need <= 0 && sdy.dealerPts >= 180) || sdy.trumpWatch;
    const keep = candidates.filter((cs) => {
      const pts = pointsOf(cs, cfg);
      if (cs.some((c) => winners.has(c.id)) || pts > pickPts + (sweep ? 0 : S28_MAX_PTS)) return false;
      if (sdy.need > 0 && pts > pickPts && trickPts + pts >= sdy.need) return false; // 多送的分正好送庄家成庄
      return true;
    });
    if (!keep.length) return pick;
    return keep.reduce((best, cs) => this._scoreFollow(state, playerIdx, cs, ctx) > this._scoreFollow(state, playerIdx, best, ctx) + 1e-9 ? cs : best);
  }

  /**
   * 三打一庄家领出打分（v3，基准实测校准）：
   * 基线骨架不动（领出手里大单/大对逼对手消耗拦牌——实测有效，保留其
   * 「手牌内最大」判定），在其上叠加真·稳赢（记牌器未见更大牌）加成、
   * 1/3 手牌主牌控制阈值（三打一主牌池 36 张，庄家常拿长门）、
   * 短门小单加成（制造缺门后续将吃）。攻方领出走基线原逻辑。
   */
  _scoreLeadSdy(state, playerIdx, cards_, ctx) {
    const cfg = state.config;
    const ti = state.trumpInfo;
    const { di } = ctx;
    const combo = parseCombo(cards_, ti, cfg);
    if (!combo) return 0;
    // 八张同点甩：整墩必赢 + 自带分收走 + 逼三家跟对（跟牌对子分也进囊中）
    if (combo.type === 'eight') return 80 + combo.points * 2;
    const hand = state.players[playerIdx].hand;
    const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
    const sure = this._isSureCombo(combo, di);
    const strength = this._maxStrength(cards_, ti);
    const domainCards_ = hand.filter((c) => domainOf(c, ti) === combo.suit);
    let score = 0;

    // 末墩抠底意识（庄家）：攻方有（基线），庄家此前没有——底牌是自己
    // 埋的、分值门儿清，≥10 分就值得用最大牌抢末墩（末墩赢家收底分 ×1）
    if (hand.length === cards_.length) {
      const bp = (state.bottomCards || []).reduce((s, c) => s + pointValue(c, cfg), 0);
      if (bp >= 10) score += 50 + strength / 100;
    }

    if (combo.isTrump) {
      if (trumps.length > hand.length / 2) score += 15; // 主极多：清主消耗攻方
      else if (trumps.length > hand.length / 3) score += 8;
      if (combo.type === 'tractor') score += 12;
      // S2（牌谱 2026-11-26）：主对领出赢墩率 79.2%（主单仅 36.8%），优先级 +6→+9
      if (combo.type === 'pair') score += FEAT_S2 ? 9 : 6;
      if (combo.type === 'pair' && cards_[0].rank === 'BJ') score += 12; // 对大王整对必赢：别拆成两单送墩
      // 顶主守底（v4，替代旧「单大王控场 +8」）：领出单大王/顶级主，
      // 攻方压不过只会全垫小牌——白墩一张，得分≈0，还失去后手压制与
      // 末墩守底/抠底资本。非末墩领出「剩余牌无敌」顶主按底分罚；
      // 末墩本身不罚（该抠底就抠底）。
      // 注：曾试 R1「差≤20 分就解除囤顶主罚」（近败局直觉：顶主=成庄手段），
      // 实测 d-new 54.3%→50.0%（−4.3pp）——庄家提前烧顶主后攻方垫空牌，
      // 控制与底分双失，囤主罚不能动。
      const tricksLeft = hand.length / cards_.length;
      if (tricksLeft > 1 && this._unseenHigher(di, 'TRUMP', combo.units[0].strength) === 0) {
        const bp = (state.bottomCards || []).reduce((s2, c) => s2 + pointValue(c, cfg), 0);
        score -= (8 + Math.min(16, bp / 2)) * (tricksLeft >= 4 ? 1 : 0.6);
      }
      score += strength / 200; // 同型先出大主（小主清主仍可选）
      if (FEAT_S10 && combo.type !== 'eight' && tricksLeft > 1) {
        // 无更大对可压即视为安全（单张压不了对子）；其余按「未见更大牌」判定
        const safe = combo.type === 'pair'
          ? this._unseenHigherPairs(di, 'TRUMP', strength) === 0 : this._unseenHigher(di, 'TRUMP', strength) === 0;
        if (S10_PAIR_BREAK && combo.type === 'single'
            && hand.some((h) => h !== cards_[0] && h.suit === cards_[0].suit && h.rank === cards_[0].rank)) {
          score -= 6; // S10：主单拆对——主对领出赢墩 81%，拆成单张领出仅 13%
        }
        if (S10_POINT_PROBE && !safe) score -= pointsOf(cards_, cfg) / 2; // S10：非必赢带分主牌不试探
      }
      // S1（牌谱 2026-11-26）：主单领出是最差牌型（赢墩率 36.8%，63% 被一张
      // 更大单主压走）；前段（剩余墩 ≥5）领单牌面越强罚越重——小主试探性
      // 清主输墩廉价（闲家要用 2/王 压 = 帮庄消耗攻方控制牌），王/2 领单
      // 输墩是丢控制（真人牌谱前 10 墩王/2 领单 198 墩次为最大泄漏）。
      // 末墩/近末墩（该抠底/守底）与主极多（清主节奏）不罚。
      if (FEAT_S1 && combo.type === 'single' && tricksLeft > 1 && trumps.length <= hand.length / 2) {
        const bigLead = strength >= 990; // 王/2 级
        const mid = (strength - 900) / 100; // 主花色 3..A → 0..1.4
        score -= bigLead ? 10 : mid * 3;
      }
    } else {
      // 基线：手牌内最大（逼近顶部，逼对手用真大牌压、消耗拦牌）
      if (combo.type === 'tractor' && this._isBiggestInDomain(cards_, domainCards_, ti, cfg)) score += 14;
      if (combo.type === 'pair' && this._isBiggestPair(cards_, domainCards_, ti)) score += 10;
      if (combo.type === 'single' && this._isBiggestSingle(cards_, domainCards_, ti)) score += 7;
      // 叠加：真·稳赢（剩余牌无更大单元）确定性加成，副牌按被将吃风险折减
      const rf = this._ruffFactor(di, combo.suit);
      if (sure) {
        if (combo.type === 'tractor') score += 6 * rf;
        else if (combo.type === 'pair') score += 5 * rf;
        else if (combo.type === 'single') score += 4 * rf;
      }
      // S15：必赢副牌单张（多为 A）晚点兑现——领出赢的是白墩，留着当拦牌更值钱
      if (FEAT_S15 && sure && combo.type === 'single') score -= S15_ACE_DELAY;
      // 甩牌在三打一合法即同门无更大单元，小额 + 风险折减
      if (combo.type === 'throw') score += (sure ? 8 : 4) * rf;
      // 庄家小单领出保控制 + 短门加成（制造缺门后续将吃）
      if (combo.type === 'single') {
        score += (14 - strength) / 14 * 5 + (5 - Math.min(5, domainCards_.length)) * 1.2;
        // 拆对罚（v6 AI_PAIR）：清场甩牌收割靠对子结构，小单优先领真散单
        if (FEAT_PAIR && hand.some((h) => h !== cards_[0] && h.suit === cards_[0].suit && h.rank === cards_[0].rank)) {
          score -= FEAT_S10 && S10_PAIR_BREAK ? 6 : 3; // S10：原 −3 被「小单+短门」加成（最多 7.2）盖过
        }
      }
      // 攻方已示缺门 → 该门领出易被将吃/白送，轻罚
      if (ctx.sdy.voids && ctx.sdy.voids.others.has(combo.suit)) score -= 4;
      score -= pointsOf(cards_, cfg) / 2; // 不送分
    }
    return score;
  }

  /**
   * 三打一跟牌打分（v4，基准实测校准）：
   * 攻方 = 贪心基线 + 团队配合：
   *   锁墩（庄家夺不走的墩）→ 全力喂分、垫废牌、绝不超压队友——
   *   攻分是三家团队总分，谁赢墩无所谓（_teamLocked）；
   *   队友领先未锁墩时 0 分超压小罚（赢牌留着防庄家）；R6 让路——
   *   队友在压王/2 级主（≥950）时超压重罚（烧顶级主抢已近乎到手的墩）；
   *   末墩储备——剩 ≤5 墩不把「剩余牌无敌」大主花在小分墩（_lastTrickReserve）；
   * 庄家 = 合同意识版：有分墩锁墩但省力（记牌器稳赢时最小稳赢即可），
   *   白墩仍最小赢；输墩绝不送分。
   */
  _scoreFollowSdy(state, playerIdx, cards_, ctx) {
    const cfg = state.config;
    const ti = state.trumpInfo;
    const trick = state.currentTrick;
    const lead = trick.leadCombo;
    const { sdy, di } = ctx;
    const hand = state.players[playerIdx].hand;
    const combo = parseCombo(cards_, ti, cfg);
    const pts = pointsOf(cards_, cfg);
    const trickPts = trick.plays.reduce((s, p) => s + pointsOf(p.cards, cfg), 0);
    const isLast = trick.plays.length === 3;
    const strength = this._maxStrength(cards_, ti);
    const canWin = this._wouldWin(state, trick, playerIdx, cards_, combo);
    const curWinnerTeam = this._currentWinnerTeam(state, trick, ti, cfg);
    const teamWinning = curWinnerTeam === this._camp(state, playerIdx);
    const allTrump = cards_.every((c) => domainOf(c, ti) === 'TRUMP');
    // 满分破光（AI_SWEEP，v6.3 触发重设计）：
    //   ① 主牌战已输（trumpWatch）：三家主牌耗尽、庄家仍持主——满分在望，
    //      此刻即防守，不等 180 分：抢回每一分（1 分破满分、need 分否决合同）。
    //   ② 庄家已成庄且 ≥180 分（攻方 ≤20）：终局抢分模式，拿一分即破光
    //      （app.js 满分坐庄全网榜计数）。
    // 两种触发下抢分都优先于省牌：豁免主牌经济/末墩储备罚，垫分加倍罚。
    const sweep = FEAT_SWEEP
      && ((sdy.need <= 0 && sdy.dealerPts >= 180) || sdy.trumpWatch);
    // S11：「垫最小」项原式对含主牌的垫牌恒为 −267~−294，会把 1:1 的送分罚淹没；
    // 映射到副牌量纲（主3≈副3，斜率不变）后，把这份价值写成显式固定罚。
    const trumpInPlay = strength >= 900;
    const smallRank = FEAT_S11 && trumpInPlay ? strength - 897 : strength;
    const least = (20 - smallRank) / 20 * 6
      - (FEAT_S11 && trumpInPlay && !allTrump ? 20 : 0);
    const keep = this._discardKeep(cards_, hand, ti, ctx);
    let score = 0;

    if (sdy.isDealer) {
      // R1D 合同意识（庄家侧）：落后时的「成庄墩」——赢下这墩即跨过
      // 合同线。阶跃胜负制下这一墩的边际价值=整场胜负（400 局实测：
      // need≤墩分时刻 121 次，庄家仅 42% 真赢下该墩）。
      const seal = FEAT_R1D && sdy.need > 0 && trickPts + pts >= sdy.need;
      if (canWin) {
        if (isLast) {
          score += 30 + pts * 2 + trickPts; // 末家稳收：连自己分一起算
        } else if (trickPts + pts >= 10) {
          // 有分墩：锁墩但省力——记牌器稳赢（剩余牌无更大）时最小稳赢即可，
          // 未必稳赢才上大牌防身后攻方压过（大牌留着换后面的分）
          score += 24 + Math.min(pts, 10) + trickPts / 2;
          if (this._isSureCombo(combo, di)) score += 6 - strength / 150; // 后手也压不过
          else score += strength / 150; // 有被压风险 → 大牌锁墩
        } else {
          score += 20 - strength / 100; // 白墩最小赢（庄家将吃抢节奏，不罚）
        }
        if (seal) {
          // 成庄墩：非末家还要防身后攻方超压——稳赢组合确定性大幅上调，
          // 未必稳赢就直接上最大牌（这一墩丢了=后面全白搭）
          score += 10;
          if (!isLast) score += this._isSureCombo(combo, di) ? 8 : strength / 80;
        }
      } else {
        if (allTrump) score -= 20; // 输墩浪费主牌
        score -= pts; // 输墩绝不送分
        if (sweep) score -= pts * 2; // 破光期：垫分=亲手送庄家满分榜
        score += least + keep; // 垫最小（+结构保护）
      }
    } else {
      // 攻方：贪心基线 + 团队配合（v4）
      // R1A 卡点防守（攻方侧）：庄家 need ≤ 墩内潜在分 → 这墩若归庄即
      // 成庄，攻方夺墩=直接否决合同（阶跃胜负制，95 场/400 局胜负差
      // ≤15 分）。否决价值高于末墩抠底期望与省牌 → 豁免储备/经济罚、
      // 全力夺墩；垫分重罚（分进庄家兜里）。庄家已出且未在压 → 墩已
      // 否决，无需烧资本。
      const dealerPlayed = trick.plays.some((p) => p.playerIdx === sdy.dealerIdx);
      const deny = FEAT_R1A && sdy.need > 0 && trickPts + pts >= sdy.need
        && (!dealerPlayed || curWinnerTeam === 0);
      // S5（牌谱 2026-11-26）：庄家领主牌墩是攻方第一大分泄漏（庄领主单/
      // 对赢墩率 36.8%/79.2%，真人数据场均 34.9 分进场）。庄家领主时我
      // 还未表态（后位）、墩内有分或我的候选带分 → 带分候选按「庄家赢墩
      // 概率 × 分值」加罚，无分小牌与分牌拉开差距。庄家已出且被压（锁墩/
      // 否决路径）不受影响；末墩/卡点否决豁免。
      if (FEAT_S5 && !sdy.isDealer && lead.isTrump && !dealerPlayed && !deny && !sweep
          && ['single', 'pair'].includes(lead.type) && pts > 0) {
        score -= pts * 1.5;
      }
      // 锁墩：这墩已稳进我方（庄家出过且队友在压；或庄家未出但队友顶主
      // 且剩余牌无更大主）→ 归属与我出什么无关
      const lock = teamWinning && this._teamLocked(state, playerIdx, ctx, trick);
      if (lock) {
        // 配合核心：三打一攻分是团队总分，谁赢墩无所谓——全力喂分、
        // 垫最废牌；绝不超压队友（赢牌留着对付庄家），(20-strength) 项
        // 天然压制烧主牌（主留着后手将吃/末墩抠底）
        score += pts * 4 + (20 - strength) / 20 * 6 + this._discardKeep(cards_, hand, ti, ctx);
        if (FEAT_ENTRY_PLAN && canWin) {
          score += Math.min(30, this._cashPlan(state, playerIdx, cards_, ctx).points) * 0.8;
        }
      } else if (canWin) {
        if (isLast) {
          score += 30 + pts * 2 + trickPts;
        } else {
          score += 20 - strength / 100 + Math.min(pts, 10);
          if (teamWinning && trickPts >= TRUMP_IN_THRESHOLD) score += 8;
          // 队友领先但未锁墩：0 分超压小罚——我的赢牌留着防庄家更有价值
          if (teamWinning && pts === 0) score -= 6;
          // [R12 负结果归档] 非无敌副牌不超压队友（K 压队友 J 而 A 在暗处）：
          // 单开 a-new 37.5→37.0 有效、探针风险超压 89→42 减半，但与
          // FEEDRISK 叠加攻方在未锁墩上全面不敢接盘（严苛版合体 38.3、
          // 软化版合体 37.0，均劣于 FEEDRISK 单开 36.0）——已回退勿再叠。
          // R6 高主让路（走到这分支时庄家必未出，否则已锁墩）：队友在压的
          // 是王/2 级主（强度 ≥950）——能反压的只剩更大的王，大概率不在庄家
          // 手里；超压=再烧一张顶级主去抢一个已近乎到手的墩（攻分是团队
          // 总分，谁赢墩无所谓），留给对付庄家更有价值
          if (FEAT_R6B && teamWinning && !dealerPlayed
              && this._mateTopTrump(state, trick, ti, cfg)) score -= 12;
        }
        score += trickPts / 2 + pts; // 攻方收分意识
        // 破光期：墩内每一分都是庄家满分榜的丧钟，抢分优先于省牌
        if (sweep) score += trickPts * 2 + pts;
        if (deny) score += 10 + Math.min(sdy.need, 15);
        // 末墩储备：剩墩 ≤5 时，花无敌大主只赢回小分 → 罚，留着抠底
        // （deny/sweep 时豁免——否决成庄、破光 > 抠底期望）
        if (!deny && !sweep) score -= this._lastTrickReserve(state, playerIdx, cards_, ctx, trickPts + pts);
        // 主牌经济：赢墩要花主牌时按墩内分值「付费」——
        // 无分墩不烧主（主牌留着后手将吃大分墩），小分墩少烧（deny/sweep 豁免）
        if (!deny && !sweep) {
          if (allTrump && !lead.isTrump) {
            score -= Math.max(0, 18 - trickPts - pts);
          } else if (allTrump && lead.isTrump && !isLast && trickPts + pts < 10) {
            // 庄家清主小分墩：能输就输，留大主后手夺分
            score -= Math.max(0, 16 - trickPts - pts);
          }
          if (FEAT_POINT_PLAN && trickPts + pts === 0) {
            score -= this._drySuitControlCost(state, playerIdx, cards_, ctx);
          }
        }
      } else {
        if (FEAT_THROW_DEFENSE && !teamWinning && this._dealerRuffedThrow(state, ctx)) {
          // 本墩已由庄家毙住：少送分与保留后手逐张权衡，混垫小主也只计一次成本。
          // 后位队友的接手概率由_chooseTeamFollow继续比较；不因“闲家领出”误喂分。
          return -pts * (2 + (deny ? 2 : 0) + (sweep ? 2 : 0))
            - this._throwDiscardControlCost(state, playerIdx, cards_, ctx)
            + keep;
        }
        // 缺门垫主 = 纯浪费（跟主牌领出被迫出主不算）
        if (allTrump && !lead.isTrump) score -= 20;
        if (teamWinning) {
          // R12 喂分风险折减（走到本分支庄家必未出）：仅压「队友在压牌真的很
          // 弱」的极端情形（暗处比它大的 ≥4 张：如全门未出 J 在压，Q/K/A×2
          // =6 张暗牌，喂 10 ≈ 白送）；≤3 张视为正常试探全额喂。庄家已示
          // 缺门的副牌墩=将吃口，分牌折到两成（R0c 逼烧主的墩只送空牌）。
          // 调参档案：无门槛 hi*0.3 全折版单开 37.0、与超压罚合体 38.3
          //（vs HEAD 37.5）双双否；本版（≥4 起折、地板 0.1）单开 36.0 落地。
          let feedF = 1;
          if (FEAT_FEEDRISK) {
            const wp = this._currentWinnerPlay(state, trick, ti, cfg);
            if (wp) {
              const wpTrump = wp.cards.every((c) => domainOf(c, ti) === 'TRUMP');
              const hi = this._unseenHigher(
                di, wpTrump ? 'TRUMP' : lead.suit, this._maxStrength(wp.cards, ti));
              feedF = Math.max(0.1, 1 - Math.max(0, hi - 3) * 0.3);
              if (!wpTrump && ctx.sdy.voids && ctx.sdy.voids.dealer.has(lead.suit)
                  && (!FEAT_POINT_PLAN || this._dealerCanRuff(lead, ctx))) feedF = 0.2;
            }
          }
          score += pts * 1.5 * feedF; // 折减后的喂分试探
        } else {
          score -= pts; // 庄家在压 → 绝不送分
        }
        if (deny) score -= pts * 2; // 垫分=亲手送庄家跨合同线
        if (sweep) score -= pts * 2; // 破光期垫分=送庄家满分榜
        score += least + keep;
      }
    }
    return score;
  }

  /**
   * 墩是否已锁进攻方（庄家无论如何夺不走）。前提：当前最大是队友。
   * 庄家已出且队友在压 → 必锁；庄家未出 → 单/对分别检查同门压牌与
   * 主牌将吃能力的上界。不能把大主散张当成主对，也不把低估计值当成无主。
   * 复杂甩牌沿用保守判断，不能因在压组合恰好是对子就忽略原领出结构。
   */
  _teamLocked(state, playerIdx, ctx, trick) {
    const ti = state.trumpInfo;
    const cfg = state.config;
    const { sdy, di } = ctx;
    if (trick.plays.some((p) => p.playerIdx === sdy.dealerIdx)) return true;
    const wp = this._currentWinnerPlay(state, trick, ti, cfg);
    if (!wp) return false;
    if (FEAT_POINT_PLAN && ctx.knowledge && ['single', 'pair'].includes(trick.leadCombo.type)) {
      return !this._dealerCanBeat(wp.combo || parseCombo(wp.cards, ti, cfg), ctx);
    }
    if (!wp.cards.every((c) => domainOf(c, ti) === 'TRUMP')) return false;
    return this._unseenHigher(di, 'TRUMP', this._maxStrength(wp.cards, ti)) === 0;
  }

  /** 墩内当前在压的牌是否王/2 级顶级主（强度 ≥950：BJ/RJ/主2/副2；主花色 A 顶格 914 不算） */
  _mateTopTrump(state, trick, ti, cfg) {
    const wp = this._currentWinnerPlay(state, trick, ti, cfg);
    if (!wp) return false;
    return wp.cards.every((c) => domainOf(c, ti) === 'TRUMP')
      && this._maxStrength(wp.cards, ti) >= 950;
  }

  /**
   * 垫牌结构保护（AI_PAIR 庄家侧 + AI_ATTACKER_PAIR 闲家对子 + SWEEP）：
   *   - 庄家（PAIR）：拆对罚 4（清场甩牌收割靠对子结构，足以让「拆小对」
   *     劣于「垫 JQKA 大单」）+ JQKA 大单保护 1.2（控制牌）。
   *   - 攻方（SWEEP，仅 trumpWatch 触发时）：副牌「剩余牌无敌」大牌
   *     垫牌罚 8——主牌战已输后这是唯一能走墩抢分的资产（庄家领非
   *     最大牌时反压赢墩、队友喂分），庄家已示缺门的死牌除外。
   *   - 闲家：拆对/整对垫掉均计一次失去结构的成本，主对减少后副对更值钱。
   * 早先「养结构等甩牌」实验为负，不能据此否定对子本身走墩与扣底价值；
   * 本次还补齐保对垫散候选，并把成本纳入前期接力，避免只修改贪心一处。
   * 用对子赢墩的分支不加保对罚；合法跟牌、夺关键墩与锁墩稳跑分仍优先。
   */
  _discardKeep(cards_, hand, ti, ctx) {
    const isDealer = ctx && ctx.sdy.isDealer;
    // 攻方主牌战已输（trumpWatch）：垫牌别垫「剩余牌无敌」的副牌大牌
    // （庄家已示缺门=死门除外，被将吃救不回）——那是唯一还能走墩抢分
    // 的资产（seed 374 墩16 把 D/C 两门 A 当垃圾垫掉即典型失误）：庄家
    // 领非最大牌时反压赢墩、队友喂分入袋；垫掉=亲手拆自己的桥。
    const sweepKeep = FEAT_SWEEP && ctx && !isDealer && ctx.sdy.trumpWatch;
    if (!FEAT_PAIR && !sweepKeep && !FEAT_ATTACKER_PAIR) return 0;
    if (isDealer) {
      if (!FEAT_PAIR) return 0;
      let s = 0;
      cards_.forEach((c) => {
        const mate = hand.some((h) => h !== c && h.suit === c.suit && h.rank === c.rank);
        const bigSingle = !c.isJoker && c.rank !== ti.levelRank && !mate && rankNum(c) >= 11;
        if (mate) s -= 4;
        else if (bigSingle) s -= 1.2;
      });
      return s;
    }
    let s = -this._attackerPairCost(cards_, hand, ti, ctx) - suitControlCost(cards_, hand, ti, ctx);
    // 沿用既有 AI_PAIR 下的副牌大单保护，避免把单张价值调整混入本次保对改动。
    if (!FEAT_PAIR && !sweepKeep) return s;
    cards_.forEach((c) => {
      const dom = domainOf(c, ti);
      if (dom !== 'TRUMP'
          && !(ctx.sdy.voids && ctx.sdy.voids.dealer.has(dom))
          && this._unseenHigher(ctx.di, dom, strengthInDomain(c, ti)) === 0) {
        s -= 8;
      }
    });
    // S26 护张：手里最大的牌还没轮到最大时，垫掉陪它过庄家领出的小牌——本来够、垫完不够——罚
    if (sweepKeep && ctx.cover && ctx.cover.size) s -= this._coverBreakCost(cards_, hand, ti, ctx);
    return s;
  }

  /**
   * S26 护张计划：每门副牌（庄家没示缺、公开还可能有）手里最大的牌上面还有 higher 张没出过的更大牌（这一墩桌上已打出的不算），
   * 且没出过的牌里还有比它小的（庄家之后领得出它能压的牌），higher ≤ S26_COVER_MAX 时，记 { strength, cover, need, want }：
   * cover = 本家这门里除它以外的张数（同点数的另一张也算护张），need = higher（陪它过掉更大牌的那一轮领出），
   * want = higher + S26_COVER_EXTRA（过掉那一轮之后还得再扛一次对子领出：有门必跟，只剩 K 加一张时对子一来 K 就被逼出去）。
   */
  _coverPlan(state, playerIdx, ctx) {
    const plan = new Map();
    const k = ctx.knowledge;
    if (!k || !k.consistent) return plan;
    const ti = state.trumpInfo, hand = state.players[playerIdx].hand;
    const dealer = k.seats[ctx.sdy.dealerIdx].domains;
    for (const suit of ['S', 'H', 'C', 'D']) {
      if (suit === ti.trumpSuit || ctx.sdy.voids.dealer.has(suit) || dealer.get(suit).count.max === 0) continue;
      const mine = hand.filter((c) => domainOf(c, ti) === suit);
      if (mine.length < 2) continue;
      const strength = Math.max(...mine.map((c) => strengthInDomain(c, ti)));
      let higher = 0, lower = 0;
      // 记牌器的「没出过」不含这一墩桌上已打出的牌
      for (const e of ctx.di.byDomain.get(suit) || []) {
        if (e.s > strength) higher += e.unseen;
        else if (e.s < strength) lower += e.unseen;
      }
      if (higher <= 0 || higher > S26_COVER_MAX || lower <= 0) continue;
      plan.set(suit, { strength, cover: mine.length - 1, need: higher, want: higher + S26_COVER_EXTRA });
    }
    return plan;
  }

  /**
   * S26：这一手垫完，某门最大牌的护张从够变成不够时返回 S26_COVER，其余 0。最大牌本身被垫掉不算。
   * 「够」有两档：本来够陪它过掉更大牌的那一轮领出、垫完不够；或者本来还够再扛一次对子领出、垫完不够。
   */
  _coverBreakCost(cards_, hand, ti, ctx) {
    let cost = 0;
    const played = new Set(cards_.map((c) => c.id));
    ctx.cover.forEach((info, suit) => {
      const rest = hand.filter((c) => !played.has(c.id) && domainOf(c, ti) === suit);
      if (!rest.some((c) => strengthInDomain(c, ti) >= info.strength)) return; // 最大牌一起垫掉了，护张无所谓
      const after = rest.length - 1;
      if ((info.cover >= info.need && after < info.need) || (info.cover >= info.want && after < info.want)) cost += S26_COVER;
    });
    return cost;
  }

  /* --------------------- R5 残局搜索与规划复核 --------------------- */

  /**
   * 两张残局沿用原求解；闲家3~4张时，先用策略模拟筛选挑战者，再对相同
   * 假设下的原规划和挑战者完整搜索。两种模型均有足够配对优势才覆盖。
   * 枚举/采样未见牌分布 →
   * 每个候选出牌按「庄家方最大化、攻方最小化 V=庄家终局分−合同分」的
   * 完全信息minimax（α-β剪枝）求值到全场打空，取期望效用最优。
   * 闲家末盘合同未定时提高合同胜负权重，其他情况仍比较终局分。
   * 价值集中在末墩底分归属（末墩赢家整包收底）与合同卡点（胜负本身）。
   * 选择权只在「手牌>本墩张数」（跟牌留牌）或「领出可拆/可整」（拆单
   * vs 整对）时存在；手牌=本墩张数时合法出牌唯一，自动跳过。
   * 确定性保证：分布按牌序全枚举（超上限改固定种子采样）、候选次序稳定、
   * 节点超限整体回退贪心（不按时钟截断）→ bench 同种子可复现。
   * 完整搜索仅表示每份假设内不截断合法走法，不代表知道真实暗牌或全局最优。
   * @returns {Array<object>|null} 最优出牌；null=不适用/超预算，走贪心
   */
  _solveEndgame(state, playerIdx, ctx, prior) {
    try {
      const cfg = state.config;
      const ti = state.trumpInfo;
      const trick = state.currentTrick;
      const h = state.players[playerIdx].hand.length;
      if (h < 2 || h > (ctx.sdy.isDealer ? 2 : ENDGAME_DEPTH)) return null;
      if ((h > 2 && !prior) || (h === 2 && prior)) return null;

      // 闲家在合同确定后仍继续争分/扣底；庄家保留合同已定时的快路径。
      const need = ctx.sdy.need;
      const remainingPts = this._remainingPoints(state, ctx);
      if (remainingPts <= 0 || (ctx.sdy.isDealer && (need <= 0 || need > remainingPts))) return null;

      const rootCands = h > 2 ? this._endgameMoves(this._playView(state, playerIdx, ctx), playerIdx)
        : this._legalPlays(state, playerIdx, ctx);
      if (rootCands.length <= 1) return null; // 无选择权（如跟牌且手牌=本墩张数）

      const isLead = !trick || trick.plays.length === 0;
      const isDealerView = playerIdx === ctx.sdy.dealerIdx;

      // 各对手剩余手牌张数（墩内已出者少 n 张——手牌按墩同步缩减）
      const n = isLead ? null : trick.leadCombo.n;
      const groups = [];
      for (let s = 0; s < 4; s++) {
        if (s === playerIdx) continue;
        const playedIn = !isLead && trick.plays.some((p) => p.playerIdx === s);
        groups.push({ seat: s, size: h - (playedIn ? n : 0), voids: null });
      }
      const seatVoids = this._r5SeatVoids(state);
      groups.forEach((g) => { g.voids = seatVoids[g.seat]; });
      this._constrainPublicGroups(ctx, groups);

      // 未见牌（我视角）：全副 − 已出 − 我手牌；庄家再剔除真底牌
      const unseen = this._r5UnseenCards(state, playerIdx);
      const needCnt = groups.reduce((s, g) => s + g.size, 0) + (isDealerView ? 0 : cfg.bottomCards);
      if (unseen.length !== needCnt) return null; // 账目不平（防御），不求解
      // （R4 先验只喂 R3：h=2 池太小实测加权反而失真 40.0→40.3，勿接到此处）

      const belief = this._beliefSpec(ctx, groups);
      const assignments = this._r5Assignments(unseen, groups, ti, h > 2 ? 32 : belief ? R5_SAMPLE_N : undefined, belief);
      if (assignments.length === 0) return null;

      const bottomPtsReal = isDealerView
        ? (state.bottomCards || []).reduce((s, c) => s + pointValue(c, cfg), 0) : 0;
      const seats = groups.map((g) => g.seat);
      let rootPruned = this._r5Prune(state, playerIdx, rootCands, isLead ? null : trick,
        h > 2 ? rootCands.length : R5_K_ROOT);
      const reference = prior && rootPruned.find((cs) => playKey(cs) === playKey(prior));
      if (prior && !reference) return null;
      // 有公开证据的跑分窗口不能被少量暗牌假设替换成等待。
      if (h > 2 && isLead && pointsOf(prior, cfg) > 0
          && !this._dealerCanBeat(parseCombo(prior, ti, cfg), ctx)) return null;
      if (reference) {
        // 先用策略模拟筛出有收益的挑战者，再花完整搜索预算复核两条路线。
        const rolloutBudget = { n: 0, limit: R3_EVENT_CAP * 2 }, outcomes = new Map();
        let challenger = reference, bestMean = Infinity;
        for (const cards of rootPruned) {
          const values = assignments.map((asg) => {
            const ss = this._r5SimState(state, ctx, playerIdx, seats, asg, pointsOf(asg.bottom, cfg));
            ss.winObjective = this._useWinObjective(ctx, h, remainingPts);
            ss.fullRollout = FEAT_ROLLOUT_FULL;
            this._r5Apply(ss, playerIdx, cards, parseCombo(cards, ti, cfg));
            const next = ss.currentTrick ? this._nextSeat(ss, playerIdx) : ss.tricks[ss.tricks.length - 1].winnerIdx;
            return this._r3Rollout(ss, next, rolloutBudget);
          });
          outcomes.set(cards, values);
          const mean = values.reduce((n, v) => n + v, 0) / values.length;
          if (mean < bestMean) { challenger = cards; bestMean = mean; }
        }
        if (challenger === reference || !this._endgameEvidence(outcomes.get(reference)
            .map((v, i) => v - outcomes.get(challenger)[i]))) {
          // S24：策略模拟没筛出挑战者，但原计划在完全信息搜索里可能每份假设都输——这时再搜一遍（_rescueCertainLoss）
          return this._rescueCertainLoss(state, ctx, playerIdx, seats, assignments, reference, rootPruned, outcomes, h, remainingPts, isDealerView);
        }
        rootPruned = [reference, challenger];
      }
      const budget = { n: 0 };
      const caches = assignments.map(() => ({ positions: new Map(), moves: new Map() }));
      const values = new Map();
      const maximize = isDealerView;
      let best = null;
      let bestV = maximize ? -Infinity : Infinity;
      for (const cards of rootPruned) {
        const combo = parseCombo(cards, ti, cfg);
        let sum = 0;
        const outcomes = [];
        for (const [i, asg] of assignments.entries()) {
          const ss = this._r5SimState(state, ctx, playerIdx, seats, asg,
            isDealerView ? bottomPtsReal
              : asg.bottom.reduce((s, c) => s + pointValue(c, cfg), 0));
          ss.winObjective = this._useWinObjective(ctx, h, remainingPts);
          ss.exactEndgame = h > 2;
          ss.endgameCache = caches[i].positions;
          ss.endgameMoveCache = caches[i].moves;
          this._r5Apply(ss, playerIdx, cards, combo);
          let next;
          if (ss.currentTrick) next = this._nextSeat(ss, playerIdx);
          else next = ss.tricks[ss.tricks.length - 1].winnerIdx;
          const value = this._r5Search(ss, next, budget, -Infinity, Infinity);
          sum += value;
          outcomes.push(value);
        }
        values.set(cards, outcomes);
        const ev = sum / assignments.length;
        if (maximize ? ev > bestV + 1e-9 : ev < bestV - 1e-9) {
          bestV = ev;
          best = cards;
        }
      }
      if (reference) {
        if (best === reference) return null;
        const gains = values.get(reference).map((v, i) => v - values.get(best)[i]);
        if (!this._endgameEvidence(gains)) return null;
      }
      return best;
    } catch (e) {
      if (e && e.r5Abort) return null; // 节点超限 → 回退贪心
      return null; // 其余异常同样静默回退（求解器是增强件，不挡出牌）
    }
  }

  /**
   * S24 必输时再搜一遍：原计划（贪心 / 推演选的那手）在策略模拟上没有显著的挑战者，但在完全信息搜索里每一份假设都输掉合同。
   * 原计划已经无路可走，策略模拟这道稳定性过滤在这里没有保护对象。只对闲家、合同未定（按胜负算）时做。
   *   ① 另有一手在 ≥ S24_MIN_WIN 的假设里赢下合同、策略模拟的均值又不比原计划差过 S24_SLACK → 换成它。
   *   ②（S24_MARGIN）没有每份都赢的一手：输也挑输得最少的——另有一手在每一份假设里都严格好于原计划、均值好过 S24_MARGIN_MIN
   *      就换成它。末墩赢家收底，所以这一条做的就是「留主牌抢末墩、扣底，前一手把分垫给庄家」。
   * 先找「每份假设都赢 / 都更好」的那一手（多数出法在第一份假设里就排除，便宜），找到后再证实原计划确实每份假设都输。
   * 同一份假设的搜索缓存各手共用；总节点预算照旧，超限整体放弃。
   * @returns {Array<object>|null} 改出的牌；不改变时返回 null
   */
  _rescueCertainLoss(state, ctx, playerIdx, seats, assignments, reference, cands, outcomes, h, remainingPts, isDealerView) {
    if (!FEAT_S24 || isDealerView || !this._useWinObjective(ctx, h, remainingPts)) return null;
    const cfg = state.config, ti = state.trumpInfo;
    const budget = { n: 0 };
    const caches = assignments.map(() => ({ positions: new Map(), moves: new Map() }));
    const need = Math.min(assignments.length, Math.ceil(S24_MIN_WIN * assignments.length));
    const mean = (values) => values.reduce((n, v) => n + v, 0) / values.length;
    /** 这一手在第 i 份假设里搜到底的值（窗口 alpha~beta）。winObjective 下 V ≥ 100 ⇔ 庄家成庄 */
    const valueIn = (cards, i, alpha, beta) => {
      const asg = assignments[i];
      const ss = this._r5SimState(state, ctx, playerIdx, seats, asg,
        asg.bottom.reduce((s, c) => s + pointValue(c, cfg), 0));
      ss.winObjective = true;
      ss.exactEndgame = h > 2;
      ss.endgameCache = caches[i].positions;
      ss.endgameMoveCache = caches[i].moves;
      this._r5Apply(ss, playerIdx, cards, parseCombo(cards, ti, cfg));
      let next;
      if (ss.currentTrick) next = this._nextSeat(ss, playerIdx);
      else next = ss.tricks[ss.tricks.length - 1].winnerIdx;
      return this._r5Search(ss, next, budget, alpha, beta);
    };
    /**
     * wantWin：这一手在 ≥ need 份假设里赢下合同；否则：在 ≥ need 份假设里输掉合同。不够数的假设一多就提前停，返回 false。
     * 这里只问「庄家成不成庄」这一个比特：搜索窗口收到 100 分两侧（V 的步长是 0.1），fail-soft 返回的仍是真实子节点的值，
     * 按 ≥ 100 / < 100 分类；缓存里存的是上下界，换窗口复用不受影响。
     */
    const worlds = (cards, wantWin) => {
      let off = 0;
      for (let i = 0; i < assignments.length; i++) {
        const v = valueIn(cards, i, wantWin ? -100.05 : 99.95, 100.05);
        if (wantWin ? v >= 100 : v < 100) { if (++off > assignments.length - need) return false; }
      }
      return true;
    };
    const refRollout = mean(outcomes.get(reference));
    const byRollout = cands.filter((cards) => cards !== reference)
      .sort((a, b) => mean(outcomes.get(a)) - mean(outcomes.get(b)) || cands.indexOf(a) - cands.indexOf(b));
    // ① 能赢就赢
    const winner = byRollout.find((cards) => mean(outcomes.get(cards)) <= refRollout + S24_SLACK && worlds(cards, true));
    if (winner) return worlds(reference, false) ? winner : null;
    // ② 只在「这一墩打完手里至多剩 S24_MARGIN_REST 张」时做（最后一墩就在下一墩）。剩 3 张的搜索树大一个量级：
    //    录像上 4 张的出牌点里它多花 0.3~1.3 秒的有 25 个，3 张的最多 0.1 秒。
    if (!S24_MARGIN || state.players[playerIdx].hand.length - reference.length > S24_MARGIN_REST) return null;
    if (!worlds(reference, false)) return null; // 原计划不是每份假设都输：没有可救的，保留原计划
    // ② 必输：挑每一份假设里都严格好于原计划的一手（按贪心分从高往低找，找到就换）
    const refValues = assignments.map((_, i) => valueIn(reference, i, -Infinity, Infinity));
    const isLead = !state.currentTrick || !state.currentTrick.plays.length;
    const better = cands.filter((cards) => cards !== reference)
      .sort((a, b) => (isLead ? this._scoreLead(state, playerIdx, b, ctx) - this._scoreLead(state, playerIdx, a, ctx)
        : this._scoreFollow(state, playerIdx, b, ctx) - this._scoreFollow(state, playerIdx, a, ctx)) || cands.indexOf(a) - cands.indexOf(b))
      .find((cards) => {
        let sum = 0;
        for (let i = 0; i < assignments.length; i++) {
          // 窗口上界压在原计划这一份的值上：不比它好就立刻停
          const v = valueIn(cards, i, -Infinity, refValues[i]);
          if (v >= refValues[i]) return false;
          sum += v;
        }
        return refValues.length && sum / refValues.length <= mean(refValues) - S24_MARGIN_MIN;
      });
    return better || null;
  }

  /**
   * 我视角的未见牌列表（合成 Card：id 唯一即可，引擎只用 suit/rank/isJoker）。
   * 庄家额外剔除真底牌（底牌不在任何手牌里，也永不入局）。
   */
  _r5UnseenCards(state, viewerIdx) {
    const mem = buildMemory(state, viewerIdx);
    const unseen = [];
    let uid = 0;
    const RANKS = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2'];
    const push = (n, suit, rank, isJoker) => {
      for (let i = 0; i < n; i++) unseen.push({ id: `u${uid++}`, suit, rank, isJoker });
    };
    ['S', 'H', 'C', 'D'].forEach((su) => RANKS.forEach((r) => {
      push(mem.remainingOfKey(`${su}-${r}`), su, r, false);
    }));
    push(mem.remainingOfKey('JOKER-BJ'), 'JOKER', 'BJ', true);
    push(mem.remainingOfKey('JOKER-RJ'), 'JOKER', 'RJ', true);
    const dealerIdx = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
    if (viewerIdx === dealerIdx && Array.isArray(state.bottomCards) && state.bottomCards.length) {
      const drop = new Map();
      state.bottomCards.forEach((c) => {
        const k = `${c.suit}-${c.rank}`;
        drop.set(k, (drop.get(k) || 0) + 1);
      });
      const kept = [];
      for (const c of unseen) {
        const k = `${c.suit}-${c.rank}`;
        const d = drop.get(k) || 0;
        if (d > 0) drop.set(k, d - 1);
        else kept.push(c);
      }
      return kept;
    }
    return unseen;
  }

  /** 按席位的已示缺门（缺门情报一经示出终身有效；分配假设不得违反） */
  _r5SeatVoids(state) {
    const ti = state.trumpInfo;
    const res = [new Set(), new Set(), new Set(), new Set()];
    (state.completedTricks || []).forEach((t) => {
      if (!t.leadCombo || t.leadCombo.isTrump) return;
      const dom = t.leadCombo.suit;
      t.plays.forEach((p) => {
        // 零张该门才算缺门：跟甩牌半跟（给出部分该门牌+垫牌）说明手里
        // 还有该门——按「整墩同门才算跟」会把半跟者误标缺门（2026-10-28
        // 修复，此前误判令逼烧主打空门、R3/R5 采样排除真持牌分配）。
        const hasDom = p.cards.some((c) => domainOf(c, ti) === dom);
        if (!hasDom) res[p.playerIdx].add(dom);
      });
    });
    return res;
  }

  /**
   * 未见牌 → (各席位按其剩余张数) + (攻方视角余下=假设底牌) 的分布集合。
   * 组合数 ≤ 上限全枚举（带缺门剪枝），否则固定种子采样（拒绝缺门冲突）。
   * 枚举同时受节点预算约束：缺门剪枝可让深层组几乎填不满 → 结果数长期不涨、
   * 上限永不触发，组合树裸搜（实测 R3 尺寸池 35 张时单次 222s）——超节点
   * 预算即视为溢出转采样。sampleNOverride 给定时跳过枚举直接采样（R3 大池
   * 池枚举必溢出，纯浪费）。
   */
  _r5Assignments(unseen, groups, ti, sampleNOverride, weightSpec) {
    const enumCap = R5_ENUM_CAP;
    const sampleN = sampleNOverride || R5_SAMPLE_N;
    const ok = (c, g) => !g.voids.has(domainOf(c, ti));
    const fits = (hand, g) => {
      if (!g.domains) return true;
      for (const [d, b] of g.domains) {
        const cards = hand.filter((c) => domainOf(c, ti) === d), keys = new Map();
        if (cards.length < b.count.min || cards.length > b.count.max) return false;
        cards.forEach((c) => { const k = `${c.suit}-${c.rank}`; keys.set(k, (keys.get(k) || 0) + 1); });
        const pairs = [...keys.values()].reduce((s, n) => s + Math.floor(n / 2), 0);
        if (pairs < b.pairs.min || pairs > b.pairs.max) return false;
      }
      return true;
    };
    const out = [];
    let overflow = false;
    // 全枚举：按组递归，组内组合选取（chosen 引用比较足够：pool 无重复对象）
    const rec = (gi, pool, acc) => {
      if (overflow) return;
      if (out.length > enumCap) { overflow = true; return; }
      if (gi === groups.length) {
        out.push({ hands: acc.slice(), bottom: pool.slice() });
        return;
      }
      const g = groups[gi];
      const comboRec = (start, chosen) => {
        if (overflow) return;
        if (chosen.length === g.size) {
          if (!fits(chosen, g)) return;
          const chosenSet = new Set(chosen);
          const restPool = pool.filter((c) => !chosenSet.has(c));
          acc.push(chosen.slice());
          rec(gi + 1, restPool, acc);
          acc.pop();
          return;
        }
        for (let i = start; i < pool.length; i++) {
          if (++enumNodes > R5_ENUM_NODE_CAP) { overflow = true; return; } // 防裸搜
          if (!ok(pool[i], g)) continue;
          chosen.push(pool[i]);
          comboRec(i + 1, chosen);
          chosen.pop();
        }
      };
      comboRec(0, []);
    };
    let enumNodes = 0;
    if (!sampleNOverride) rec(0, unseen, []);
    else overflow = true; // 显式采样模式（R3 大池）：跳过枚举
    if (!overflow) return out;
    // 采样：固定种子洗牌后按序给各组取不冲突的牌，剩余即假设底牌。
    // weightSpec（R4）时超采 3× 按「庄家持主数偏离目标」重要性排序取前 N。
    out.length = 0;
    const rng = createRng(R5_RNG_SEED);
    const wantN = sampleN * (weightSpec ? 3 : 1);
    for (let t = 0; t < wantN * 4 && out.length < wantN; t++) {
      let pool = rng.shuffle(unseen);
      if (weightSpec && weightSpec.bottomTarget !== undefined && t % 5 !== 0) {
        // 庄家主动埋分、少埋主的软先验；保留20%均匀提案，硬约束仍逐份检查。
        pool = pool.map((c, i) => {
          const keep = (pointValue(c, { pointValues: weightSpec.pointValues }) > 0 ? 0.6 : 1)
            * (domainOf(c, ti) === 'TRUMP' ? 1.35 : 1);
          return { c, i, key: -Math.log(Math.max(1e-12, rng.next())) / keep };
        }).sort((a, b) => a.key - b.key || a.i - b.i).map((e) => e.c);
      }
      const taken = new Set();
      const hands = [];
      let fail = false;
      for (const g of groups) {
        const take = [];
        for (const c of pool) {
          if (take.length >= g.size) break;
          if (taken.has(c.id) || !ok(c, g)) continue;
          taken.add(c.id);
          take.push(c);
        }
        if (take.length < g.size || !fits(take, g)) { fail = true; break; }
        hands.push(take);
      }
      if (fail) continue;
      out.push({ hands, bottom: pool.filter((c) => !taken.has(c.id)) });
    }
    if (weightSpec && out.length > sampleN) {
      const scored = out.map((asg, i) => {
        const dT = asg.hands[weightSpec.groupIdx]
          .filter((c) => domainOf(c, ti) === 'TRUMP').length;
        const bottomCost = weightSpec.bottomTarget === undefined ? 0
          : Math.abs(asg.bottom.reduce((n, c) => n + pointValue(c, { pointValues: weightSpec.pointValues }), 0)
            - weightSpec.bottomTarget) / 10
            + Math.abs(asg.bottom.filter((c) => domainOf(c, ti) === 'TRUMP').length
              - weightSpec.bottomTrumpTarget);
        const trumpCost = weightSpec.target === null ? 0 : Math.abs(dT - weightSpec.target) * 2;
        return { asg, key: -trumpCost - bottomCost, i };
      });
      scored.sort((a, b) => b.key - a.key || a.i - b.i);
      return scored.slice(0, sampleN).map((e) => e.asg);
    }
    return out;
  }

  /** 轻量模拟态：只含引擎校验/结算所需字段，手牌=假设分布 */
  _r5SimState(state, ctx, myIdx, remainingSeats, asg, bottomPts) {
    const players = [0, 1, 2, 3].map(() => ({ hand: [] }));
    players[myIdx].hand = state.players[myIdx].hand.slice();
    asg.hands.forEach((cards, k) => { players[remainingSeats[k]].hand = cards.slice(); });
    const cur = state.currentTrick;
    return {
      config: state.config,
      trumpInfo: state.trumpInfo,
      playOrder: state.playOrder ? state.playOrder.slice()
        : (state.config.playDirection === 'clockwise' ? [0, 3, 2, 1] : [0, 1, 2, 3]),
      players,
      completedTricks: (state.completedTricks || []).slice(),
      currentTrick: cur ? {
        leadPlayerIdx: cur.leadPlayerIdx,
        leadCombo: cur.leadCombo,
        plays: cur.plays.map((p) => ({
          playerIdx: p.playerIdx, cards: p.cards, combo: p.combo,
          isDiscard: false, isEffectiveTrump: false
        }))
      } : null,
      tricks: [],
      dealerIdx: ctx.sdy.dealerIdx,
      sanDaYiTeams: state.sanDaYiTeams || null, // rollout 贪心打分需判阵营
      bankDealerPts: ctx.sdy.dealerPts,
      emptyVoidSuits: new Set(ctx.knowledge && ctx.knowledge.consistent
        ? [...ctx.sdy.voids.dealer].filter((d) => d !== 'TRUMP' && ctx.knowledge.domains.get(d).remainingPoints === 0) : []),
      bottomPts,
      contractScore: state.contractScore
    };
  }

  /** 模拟态上出一手牌（应用；返回撤销函数）。墩满即结算，轮到赢家。 */
  _r5Apply(ss, seat, cards, combo) {
    const hand = ss.players[seat].hand;
    const ids = new Set(cards.map((c) => c.id));
    const removed = [];
    for (let i = hand.length - 1; i >= 0; i--) {
      if (ids.has(hand[i].id)) removed.push({ card: hand.splice(i, 1)[0], index: i });
    }
    const wasLead = !ss.currentTrick;
    if (wasLead) ss.currentTrick = { leadPlayerIdx: seat, leadCombo: combo, plays: [] };
    const play = { playerIdx: seat, cards, combo, isDiscard: false, isEffectiveTrump: false };
    ss.currentTrick.plays.push(play);
    let snapshot = null;
    let done = null;
    if (ss.currentTrick.plays.length === 4) {
      snapshot = ss.currentTrick;
      resolveTrick(ss.currentTrick, ss.trumpInfo, ss.config);
      done = { winnerIdx: snapshot.winnerIdx, points: snapshot.points };
      ss.tricks.push(done);
      ss.completedTricks.push(snapshot);
      ss.currentTrick = null;
    }
    return () => { // 撤销（resolveTrick 残留的 winnerIdx/points 会被下次结算覆盖）
      if (done) {
        ss.tricks.pop();
        ss.completedTricks.pop();
        ss.currentTrick = snapshot;
      }
      const idx = ss.currentTrick.plays.indexOf(play);
      if (idx >= 0) ss.currentTrick.plays.splice(idx, 1);
      if (wasLead && ss.currentTrick.plays.length === 0) ss.currentTrick = null;
      // 按原索引恢复，不能改变兄弟分支的候选枚举/截断顺序。
      for (let i = removed.length - 1; i >= 0; i--) hand.splice(removed[i].index, 0, removed[i].card);
    };
  }

  /**
   * 完全信息 minimax（fail-soft α-β）：庄家席位最大化、攻方席位最小化
   * 终局=手牌全空：庄家得分=已入账+模拟墩分+末墩赢家收底。
   * winObjective由根节点固定；合同胜负效用对分数仍严格单调，供各假设内搜索。
   */
  _r5Search(ss, toAct, budget, alpha, beta) {
    budget.n++;
    if (budget.n > R5_NODE_CAP) throw { r5Abort: true };
    if (ss.players[toAct].hand.length === 0 && !ss.currentTrick) {
      return this._r5TerminalOf(ss);
    }
    // 最后一张已无选择，直接按真实方向结墩，避免展开四层单分支。
    if (ss.exactEndgame && ss.players.every((p) => p.hand.length <= 1)) {
      const t = ss.currentTrick;
      const plays = t ? t.plays.slice() : [];
      let seat = toAct;
      while (plays.length < 4) {
        const cards = ss.players[seat].hand;
        plays.push({ playerIdx: seat, cards, combo: parseCombo(cards, ss.trumpInfo, ss.config) });
        seat = this._nextSeat(ss, seat);
      }
      const trick = { leadPlayerIdx: plays[0].playerIdx, leadCombo: plays[0].combo, plays };
      const result = resolveTrick(trick, ss.trumpInfo, ss.config);
      return this._r5TerminalOf({ ...ss, tricks: ss.tricks.concat(result) });
    }
    const alphaStart = alpha, betaStart = beta;
    const cache = ss.exactEndgame && !ss.currentTrick && ss.endgameCache;
    const key = cache ? `${toAct}:${ss.tricks.reduce((n, t) => n + (t.winnerIdx === ss.dealerIdx ? t.points : 0), 0)}:`
      + ss.players.map((p) => playKey(p.hand)).join('/') : null;
    const saved = cache && cache.get(key);
    if (saved) {
      if (saved.bound === 'exact') return saved.value;
      if (saved.bound === 'lower') alpha = Math.max(alpha, saved.value);
      else beta = Math.min(beta, saved.value);
      if (alpha >= beta) return saved.value;
    }
    const cands = ss.exactEndgame ? this._endgameMoves(ss, toAct) : legalMoves(ss, toAct);
    if (cands.length === 0) throw { r5Abort: true }; // 模拟异常，整体回退
    const pruned = this._r5Prune(ss, toAct, cands, ss.currentTrick, ss.exactEndgame ? cands.length : R5_K_NODE);
    const maximize = toAct === ss.dealerIdx;
    let best = maximize ? -Infinity : Infinity;
    for (const cards of pruned) {
      const combo = parseCombo(cards, ss.trumpInfo, ss.config);
      const undo = this._r5Apply(ss, toAct, cards, combo);
      let next;
      if (ss.currentTrick) next = this._nextSeat(ss, toAct);
      else next = ss.tricks[ss.tricks.length - 1].winnerIdx;
      let v;
      try { v = this._r5Search(ss, next, budget, alpha, beta); }
      finally { undo(); }
      if (maximize) {
        if (v > best) best = v;
        if (best >= beta) break; // 剪枝
        if (best > alpha) alpha = best;
      } else {
        if (v < best) best = v;
        if (best <= alpha) break; // 剪枝
        if (best < beta) beta = best;
      }
    }
    if (cache) cache.set(key, { value: best,
      bound: best <= alphaStart ? 'upper' : best >= betaStart ? 'lower' : 'exact' });
    return best;
  }

  _r5TerminalOf(ss) {
    let dPts = ss.bankDealerPts;
    for (const t of ss.tricks) if (t.winnerIdx === ss.dealerIdx) dPts += t.points;
    const last = ss.tricks[ss.tricks.length - 1];
    if (last && last.winnerIdx === ss.dealerIdx) dPts += ss.bottomPts;
    const margin = dPts - ss.contractScore;
    const doubleReward = dPts >= 200 ? 100 : dPts === 0 ? -100 : 0;
    return (ss.winObjective ? (margin >= 0 ? 100 : -100) + margin * 0.1 : margin) + doubleReward;
  }

  /** 小残局枚举全部实质不同的合法组合，避免代表候选遗漏让牌/保留末墩的路线。 */
  _endgameMoves(state, seat) {
    const hand = state.players[seat].hand, trick = state.currentTrick;
    if (hand.length > 4) return legalMoves(state, seat);
    const n = trick && trick.plays.length ? trick.leadCombo.n : 0;
    // 跟牌合法性只依赖自己的余牌和领出组合；甩牌则还依赖所有假设手牌。
    const cache = state.endgameMoveCache;
    const cacheKey = cache && (n ? `${seat}:${playKey(hand)}:${playKey(trick.plays[0].cards)}`
      : `${seat}:${state.players.map((p) => playKey(p.hand)).join('/')}`);
    if (cache && cache.has(cacheKey)) return cache.get(cacheKey);
    const out = [], seen = new Set();
    for (let mask = 1; mask < (1 << hand.length); mask++) {
      const cards = hand.filter((c, i) => mask & (1 << i));
      if (n && cards.length !== n) continue;
      const key = cards.map((c) => `${c.suit}-${c.rank}`).sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      if (validatePlay(state, seat, cards).ok) out.push(cards);
    }
    if (cache) cache.set(cacheKey, out);
    return out;
  }

  /** 共同假设的配对优势；收益不足或只由少数极端分布撑起时保留原规划。 */
  _endgameEvidence(gains) {
    if (gains.length < 16) return false;
    const mean = gains.reduce((n, v) => n + v, 0) / gains.length;
    const se = Math.sqrt(gains.reduce((n, v) => n + (v - mean) ** 2, 0)
      / (gains.length - 1) / gains.length);
    return mean >= Math.max(5, 1.64 * se);
  }

  _useWinObjective(ctx, h, remainingPts) {
    if (ctx.sdy.isDealer || ctx.sdy.need <= 0 || ctx.sdy.need > remainingPts) return false;
    return WIN_OBJECTIVE === 'all' || (WIN_OBJECTIVE === 'late' && h <= 6)
      || (WIN_OBJECTIVE === 'critical' && ctx.sdy.need <= 20)
      || (WIN_OBJECTIVE === 'endgame' && h === 2);
  }

  /**
   * 候选战术剪枝：跟牌按（能否赢墩、吃分、省牌力），领出按（分、大牌、结构）
   * 排序取前 K；R3另补贪心选择和战术替代候选。
   */
  _r5Prune(stateOrSs, seat, cands, trick, k) {
    const cfg = stateOrSs.config;
    const ti = stateOrSs.trumpInfo;
    const keyed = cands.map((cards, i) => {
      const pts = pointsOf(cards, cfg);
      const strength = this._maxStrength(cards, ti);
      let key;
      if (trick) {
        const trickPts = trick.plays.reduce((s, p) => s + pointsOf(p.cards, cfg), 0);
        const combo = parseCombo(cards, ti, cfg);
        const canWin = this._wouldWin(stateOrSs, trick, seat, cards, combo) ? 100 : 0;
        key = canWin + pts * 2 + trickPts * 0.5 - strength / 50;
      } else {
        const combo = parseCombo(cards, ti, cfg);
        key = pts * 2 + strength / 300
          + (combo && (combo.type === 'pair') ? 4 : 0)
          + (combo && (combo.type === 'tractor' || combo.type === 'throw') ? 4 : 0)
          + (combo && combo.isTrump ? 2 : 0);
      }
      return { cards, key, i };
    });
    keyed.sort((a, b) => b.key - a.key || a.i - b.i);
    const out = keyed.slice(0, k).map((e) => e.cards);
    if (out.length === 0) out.push(cands[0]);
    return out;
  }

  /* ------------------- R3 PIMC 蒙特卡洛推演（中盘） ------------------- */

  /** 前期关键决策推进两墩：比较逼主、接手后兑现和让队友领出，固定6份共同假设。 */
  _solveEarlyPlan(state, playerIdx, ctx, candidates, pick) {
    try {
      const hand = state.players[playerIdx].hand;
      if (hand.length <= 10 || candidates.length < 2 || !ctx.knowledge || !ctx.knowledge.consistent) return null;
      const trick = state.currentTrick, isLead = !trick || !trick.plays.length;
      const entry = this._cashPlan(state, playerIdx, [], ctx).points >= 10;
      // 无明确兑现路线的全量前期两墩推演在400局中损害扣底；只评估已有安全分牌路线。
      if (!entry) return null;
      const ti = state.trumpInfo, cfg = state.config;
      const n = isLead ? 0 : trick.leadCombo.n;
      const groups = [0, 1, 2, 3].filter((s) => s !== playerIdx).map((seat) => ({ seat,
        size: hand.length - (!isLead && trick.plays.some((p) => p.playerIdx === seat) ? n : 0), voids: new Set() }));
      this._constrainPublicGroups(ctx, groups);
      const unseen = this._r5UnseenCards(state, playerIdx);
      if (unseen.length !== groups.reduce((s, g) => s + g.size, 0) + cfg.bottomCards) return null;
      const assignments = this._r5Assignments(unseen, groups, ti, EARLY_PLAN_SAMPLES, this._beliefSpec(ctx, groups));
      if (assignments.length < 3) return null;
      const score = (cs) => isLead ? this._scoreLead(state, playerIdx, cs, ctx)
        : this._scoreFollow(state, playerIdx, cs, ctx);
      const set = new Map([[playKey(pick), pick]]);
      const dealerPending = !isLead && !trick.plays.some((p) => p.playerIdx === ctx.sdy.dealerIdx);
      const add = (cs) => {
        if (!cs || set.size >= 4) return;
        // 两墩小样本不能推翻庄家未出时的分牌保护，额外暴露分须有公开锁墩证据。
        if (dealerPending && pointsOf(cs, cfg) > pointsOf(pick, cfg)
            && this._dealerCanBeat(parseCombo(cs, ti, cfg), ctx)) return;
        set.set(playKey(cs), cs);
      };
      const ordered = candidates.slice().sort((a, b) => score(b) - score(a));
      if (isLead) {
        add(ordered.find((cs) => !this._dealerCanBeat(parseCombo(cs, ti, cfg), ctx) && pointsOf(cs, cfg) > 0));
        add(ctx.freeDiscardLead);
        add(ordered.find((cs) => {
          const co = parseCombo(cs, ti, cfg);
          return !co.isTrump && pointsOf(cs, cfg) === 0 && ctx.sdy.voids.dealer.has(co.suit);
        }));
      } else {
        add(ordered.find((cs) => this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg))));
      }
      add(candidates.slice().sort((a, b) => pointsOf(a, cfg) - pointsOf(b, cfg)
        || this._attackerPairCost(a, hand, ti, ctx) - this._attackerPairCost(b, hand, ti, ctx)
        || this._maxStrength(a, ti) - this._maxStrength(b, ti))[0]);
      ordered.forEach(add);
      if (set.size < 2) return null;
      const seats = groups.map((g) => g.seat), budget = { n: 0 };
      let best = pick, bestValue = -Infinity, baseValue = 0;
      for (const cs of set.values()) {
        let value = 0;
        for (const asg of assignments) {
          const ss = this._r5SimState(state, ctx, playerIdx, seats, asg, pointsOf(asg.bottom, cfg));
          ss.bottomCards = asg.bottom;
          this._r5Apply(ss, playerIdx, cs, parseCombo(cs, ti, cfg));
          let seat = ss.currentTrick ? this._nextSeat(ss, playerIdx) : ss.tricks[ss.tricks.length - 1].winnerIdx;
          while (ss.tricks.length < 2 && ss.players.some((p) => p.hand.length)) {
            if (++budget.n > EARLY_PLAN_EVENT_CAP) return null;
            const local = this._buildCtx(ss, seat);
            const legal = this._legalPlays(ss, seat, local);
            if (!legal.length) return null;
            let move = legal[0], max = -Infinity;
            for (const c of legal) {
              const s = ss.currentTrick ? this._scoreFollow(ss, seat, c, local) : this._scoreLead(ss, seat, c, local);
              if (s > max) { max = s; move = c; }
            }
            move = this._freeDiscardInSimulation(ss, seat, legal) || move;
            this._r5Apply(ss, seat, move, parseCombo(move, ti, cfg));
            seat = ss.currentTrick ? this._nextSeat(ss, seat) : ss.tricks[ss.tricks.length - 1].winnerIdx;
          }
          value += this._planValue(ss);
        }
        value /= assignments.length;
        if (cs === pick) baseValue = value;
        if (value > bestValue + 1e-9) { best = cs; bestValue = value; }
      }
      return best !== pick && bestValue >= baseValue + EARLY_PLAN_MARGIN ? best : null;
    } catch (e) {
      return null;
    }
  }

  _planValue(ss) {
    let value = ss.tricks.reduce((n, t) => n + (t.winnerIdx === ss.dealerIdx ? -t.points : t.points), 0);
    const last = ss.tricks[ss.tricks.length - 1];
    if (ss.players.every((p) => !p.hand.length)) return value + (last.winnerIdx === ss.dealerIdx ? -ss.bottomPts : ss.bottomPts);
    let attackControl = 0;
    for (let seat = 0; seat < 4; seat++) {
      if (seat === ss.dealerIdx) continue;
      const local = this._buildCtx(ss, seat);
      const cash = this._cashPlan(ss, seat, [], local);
      value += cash.points * (last.winnerIdx === seat ? 0.55 : 0.15);
      const control = controlValue(ss.players[seat].hand, ss.trumpInfo);
      attackControl = Math.max(attackControl, control * (last.winnerIdx === seat || cash.safe.length ? 1 : 0.5));
    }
    const dealerControl = controlValue(ss.players[ss.dealerIdx].hand, ss.trumpInfo);
    const proximity = Math.min(1, 5 / Math.max(1, handTempo(ss.players[ss.dealerIdx].hand)));
    value += ss.bottomPts * proximity * (attackControl - dealerControl) / Math.max(4, attackControl + dealerControl);
    return value;
  }

  /**
   * 中盘关键决策的 PIMC 推演：按记牌器采样三家手牌分布（同一组分布评所有
   * 根候选 = 共同随机数，差分方差远小于独立采样）→ 每候选在模拟态上用基线
   * 贪心快走打到收局，比较合同胜负/终局分效用；安全兑现入口保留分值目标。
   * 范围：手牌3~10张的闲家领出、关键分墩，以及有后续兑现路线或手牌≤4张
   * 的牌权决策。闲家在合同确定后仍争分；庄家保留合同已定时的快路径。
   * 手牌=2归R5；3~4张之后还有双模型复核；>10张由前期两墩规划接管。
   * rollout策略=无上下文贪心基线
   * （_scoreLead/_scoreFollow 基线路径：无记牌、快，且所有候选面对同一策略，
   * 策略偏差在候选间近似抵消）。
   * 确定性：固定种子采样 + 稳定次序 + 步数上限（非时钟截断），bench 可复现。
   * 只在最优候选的期望 V 比贪心选择高出/低出 R3_TAU 分时才覆盖——小样本
   * EV 有噪声，贪心本身是大量基准校准过的先验（消融开关 AI_R3_CAMP=att/dealer
   * 可只对单阵营启用）。
   * @param {Array<object>} greedyPick 贪心已选的出牌（作为对照先验）
   * @returns {Array<object>|null} 覆盖的出牌；null=不适用/超预算/证据不足，走贪心
   */
  _solvePIMC(state, playerIdx, ctx, greedyPick) {
    try {
      const cfg = state.config;
      const ti = state.trumpInfo;
      const trick = state.currentTrick;
      const h = state.players[playerIdx].hand.length;
      if (h < 3 || h > 10) return null; // R5 管 h=2；>10 rollout 超预算
      const isLeadDec = !trick || trick.plays.length === 0;
      const n = isLeadDec ? 1 : trick.leadCombo.n;
      const need = ctx.sdy.need;
      const remainingPts = this._remainingPoints(state, ctx);
      if (remainingPts <= 0 || (ctx.sdy.isDealer && (need <= 0 || need > remainingPts))) return null;
      const trickPts = isLeadDec ? 0 : trick.plays.reduce((s, p) => s + pointsOf(p.cards, cfg), 0);
      const entry = FEAT_ENTRY_PLAN && !ctx.sdy.isDealer && this._cashPlan(state, playerIdx, [], ctx).points >= 10;
      if (!isLeadDec && trickPts < 10 && (need <= 0 || trickPts < need) && !entry && h > 4) return null;
      const rootCands = this._legalPlays(state, playerIdx, ctx);
      if (rootCands.length <= 1) return null;
      const isDealerView = playerIdx === ctx.sdy.dealerIdx;
      const pendingMate = !isLeadDec && !isDealerView && [0, 1, 2, 3].some((seat) =>
        seat !== playerIdx && seat !== ctx.sdy.dealerIdx
          && !trick.plays.some((p) => p.playerIdx === seat));
      const relayDecision = FEAT_RELAY && pendingMate;
      // 阵营消融：AI_R3_CAMP=att/dealer 只对单侧启用（缺省 both）
      const camp = envFlag('AI_R3_CAMP') || 'both';
      if (camp === 'att' && isDealerView) return null;
      if (camp === 'dealer' && !isDealerView) return null;
      if (isLeadDec && isDealerView && !FEAT_S7) return null; // S7：庄家领出推演（原禁用位）
      if (isLeadDec && !isDealerView && !FEAT_R3_LEAD) return null; // 攻方领出推演（v2 原逻辑）
      // S9：攻方关键领出——扩展 winObjective 到中局关键位（庄家刚丢权或攻方
      // 卡点），让推演在这些位置直接以「破合同」为目标而非纯分差；并给这些
      // 位置与 S7 同构的每局预算（AI_S9_BUDGET=4，攻方三人共享——按座位分桶）。
      let s9KeyLead = false;
      if (FEAT_S9 && isLeadDec && !isDealerView && h >= 5 && h <= 10) {
        const last = (state.completedTricks || [])[(state.completedTricks || []).length - 1];
        const wonLast = last && last.winnerIdx !== ctx.sdy.dealerIdx; // 攻方刚赢墩（庄家丢权）
        const critical = need > 0 && need <= remainingPts && remainingPts - need <= 40;
        s9KeyLead = !!(wonLast || critical);
      }
      // S7 限流（2026-12-04 bench 实测：无门槛全推演把 400 局基准拖到 2.5h+ 不可用）。
      // 庄家每局领出 ~10 次，全推演成本爆炸且多数白牌局推演无增益。只在
      // 【关键节奏点】推演，每局全局预算 3 次（AI_S7_BUDGET 可调）：
      //   ① 庄家刚丢权（上一墩输给闲家，此刻领出选择决定能否夺回节奏）；
      //   ② need 与暗处分接近（卡点领出差一分可能定胜负）；
      //   ③ 手牌 6~10 张（再晚 R5 已覆盖，再早信息太少）。
      if (FEAT_S7 && isLeadDec && isDealerView) {
        // 每局预算 3 次：以 (seed, roundNo, 庄家) 为局指纹（手牌数会随墩变，不能入指纹）
        const fp = `${state.seed}-${state.roundNo}-${ctx.sdy.dealerIdx}`;
        if (!this._s7Budget || this._s7Budget.fp !== fp) {
          this._s7Budget = { fp, n: Number(envFlag('AI_S7_BUDGET')) || 3 };
        }
        if (this._s7Budget.n <= 0) return null;
        const last = (state.completedTricks || [])[(state.completedTricks || []).length - 1];
        const lostLast = last && last.winnerIdx !== ctx.sdy.dealerIdx;
        const critical = need > 0 && need <= remainingPts && remainingPts - need <= 30;
        if (!(h >= 6 && h <= 10 && (lostLast || critical))) return null;
        this._s7Budget.n--;
      }

      // 对手分组（墩内已出者少 n 张）+ 未见牌账目校验（同 R5）
      const groups = [];
      for (let s = 0; s < 4; s++) {
        if (s === playerIdx) continue;
        const playedIn = !isLeadDec && trick.plays.some((p) => p.playerIdx === s);
        groups.push({ seat: s, size: h - (playedIn ? n : 0), voids: null });
      }
      const seatVoids = this._r5SeatVoids(state);
      groups.forEach((g) => { g.voids = seatVoids[g.seat]; });
      this._constrainPublicGroups(ctx, groups);
      const unseen = this._r5UnseenCards(state, playerIdx);
      const needCnt = groups.reduce((s, g) => s + g.size, 0) + (isDealerView ? 0 : cfg.bottomCards);
      if (unseen.length !== needCnt) return null;
      // 已能接回牌权并兑现安全分牌时，沿用整局分值目标；低保真rollout不能为
      // 少数假设中的合同概率增益切断确定兑现路线（白墩A接手后走分对的回归）。
      const preserveEntry = FEAT_ENTRY_PLAN && !isLeadDec && !isDealerView
        && this._wouldWin(state, trick, playerIdx, greedyPick, parseCombo(greedyPick, ti, cfg))
        && this._cashPlan(state, playerIdx, greedyPick, ctx).points >= 10;
      // S7：庄家视角的合同效用只在【庄家领出根决策】启用（庄家跟牌推演
      // 沿用原语义）；闲家推演中的庄家模拟保持原基线对手模型不变。
      // S9：攻方【关键领出】同样启用合同效用（中局庄家丢权/卡点位）——
      // 此时「破合同」与「多捞分」目标分化，纯分差 rollout 会错过最优路线。
      const winObjective = isDealerView && isLeadDec
        ? (FEAT_S7 && ctx.sdy.need > 0 && ctx.sdy.need <= remainingPts
          && (WIN_OBJECTIVE === 'all' || (WIN_OBJECTIVE === 'late' && h <= 6)
            || (WIN_OBJECTIVE === 'critical' && ctx.sdy.need <= 20)
            || (WIN_OBJECTIVE === 'endgame' && h === 2)))
        : (s9KeyLead
          || (this._useWinObjective(ctx, h, remainingPts) && !preserveEntry));
      const sampleScale = winObjective ? WIN_SAMPLE_SCALE : 1;
      const sampleN = (h <= 4 ? R3_SAMPLES[4] : h <= 6 ? R3_SAMPLES[6]
        : h <= 8 ? R3_SAMPLES[8] : R3_SAMPLES[10]) * sampleScale;
      // R4 情报先验（攻方视角）：庄家自选主花色 → 采样分布按持主富集加权
      let weightSpec = null;
      if (FEAT_R4 && !isDealerView) {
        const gi = groups.findIndex((g) => g.seat === ctx.sdy.dealerIdx);
        if (gi >= 0) {
          const unseenTrumps = unseen.filter((c) => domainOf(c, ti) === 'TRUMP').length;
          const share = Math.min(R4_SHARE_CAP,
            R4_SHARE_BASE + Math.max(0, state.contractScore - 90) * R4_SHARE_SLOPE);
          const target = ctx.knowledge
            ? ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get('TRUMP').count.expected : share * unseenTrumps;
          weightSpec = { groupIdx: gi, target };
        }
      }
      const belief = this._beliefSpec(ctx, groups);
      if (belief) weightSpec = belief;
      const assignments = this._r5Assignments(unseen, groups, ti, sampleN, weightSpec);
      if (assignments.length === 0) return null;

      const bottomPtsReal = isDealerView
        ? (state.bottomCards || []).reduce((s, c) => s + pointValue(c, cfg), 0) : 0;
      const seats = groups.map((g) => g.seat);
      const rootPruned = this._r5Prune(state, playerIdx, rootCands, isLeadDec ? null : trick, R3_K_ROOT);
      // 固定预算内替换末位：避免高分牌排序挤掉零分甩牌/小牌接力选项。
      if (!isDealerView) {
        let alternative = isLeadDec ? ctx.freeDiscardLead : null;
        if (!alternative && isLeadDec && FEAT_THROW_CHOICE) {
          alternative = rootCands.filter((cards) => {
            const combo = parseCombo(cards, ti, cfg);
            return combo && combo.type === 'throw' && !combo.isTrump;
          }).sort((a, b) => pointsOf(a, cfg) - pointsOf(b, cfg) || b.length - a.length)[0];
        } else if (relayDecision) {
          alternative = rootCands.slice().sort((a, b) =>
            pointsOf(a, cfg) - pointsOf(b, cfg)
              || this._maxStrength(a, ti) - this._maxStrength(b, ti))[0];
        }
        if (alternative && !rootPruned.includes(alternative)) rootPruned[rootPruned.length - 1] = alternative;
      }
      // 贪心选择必须在评估集内（对照先验；剪枝可能把它挤掉）
      const unique = new Map(rootPruned.map((c) => [playKey(c), c]));
      unique.set(playKey(greedyPick), greedyPick);
      const evalSet = [...unique.values()];
      const budget = { n: 0, limit: R3_EVENT_CAP * sampleScale };
      const maximize = isDealerView;
      const evOf = (cards) => {
        const combo = parseCombo(cards, ti, cfg);
        let sum = 0;
        for (const asg of assignments) {
          const ss = this._r5SimState(state, ctx, playerIdx, seats, asg,
            isDealerView ? bottomPtsReal
              : asg.bottom.reduce((s, c) => s + pointValue(c, cfg), 0));
          ss.winObjective = winObjective;
          ss.fullRollout = FEAT_ROLLOUT_FULL && !isDealerView;
          this._r5Apply(ss, playerIdx, cards, combo);
          let next;
          if (ss.currentTrick) next = this._nextSeat(ss, playerIdx);
          else next = ss.tricks[ss.tricks.length - 1].winnerIdx;
          sum += this._r3Rollout(ss, next, budget);
        }
        return sum / assignments.length;
      };
      let best = null;
      let bestV = maximize ? -Infinity : Infinity;
      let greedyV = null;
      for (const cards of evalSet) {
        const ev = evOf(cards);
        if (cards === greedyPick) greedyV = ev; // 对照先验的期望（同组分布，公平比较）
        if (maximize ? ev > bestV + 1e-9 : ev < bestV - 1e-9) {
          bestV = ev;
          best = cards;
        }
      }
      if (best === greedyPick) return null; // rollout 没推翻贪心
      if (greedyV === null) greedyV = evOf(greedyPick); // 防御（理论到不了）
      if (maximize ? bestV - greedyV < R3_TAU : greedyV - bestV < R3_TAU) return null; // 优势不显著
      return best;
    } catch (e) {
      if (e && e.r3Abort) return null; // rollout 步数超限 → 回退贪心
      return null; // 求解器是增强件，其余异常同样静默回退
    }
  }

  /**
   * 单分布 rollout：从「我已出根候选」的模拟态起，全员基线贪心打到收局，
   * 返回 V=庄家终局分−合同分（复用 _r5Apply 推进、_r5TerminalOf 终局估值）。
   */
  _r3Rollout(ss, toAct, budget) {
    let guard = 0;
    while (guard++ < 200) {
      if (ss.players[toAct].hand.length === 0 && !ss.currentTrick) {
        return this._r5TerminalOf(ss); // 全场打空
      }
      const mv = this._r3RolloutMove(ss, toAct, budget);
      const combo = parseCombo(mv, ss.trumpInfo, ss.config);
      this._r5Apply(ss, toAct, mv, combo);
      toAct = ss.currentTrick ? this._nextSeat(ss, toAct) : ss.tricks[ss.tricks.length - 1].winnerIdx;
    }
    throw { r3Abort: true }; // 异常长局，防御性放弃
  }

  /** rollout 单步：基线贪心打分（无上下文，快）；闲家中后盘评完全部代表候选，
   * 不因引擎枚举顺序漏看唯一将吃牌；庄家及选主模拟保留原预算与行为。
   *  （rollout 增强策略已试删 2026-10-28：全员增强高估对手 a-new +0.8pp、
   *  阵营感知增强 τ∈{5,8,10} 无差异——R3 覆盖 45 次/1600 局太稀，保真度无边际） */
  _r3RolloutMove(ss, seat, budget) {
    if (++budget.n > (budget.limit || R3_EVENT_CAP)) throw { r3Abort: true };
    const cands = legalMoves(ss, seat);
    if (cands.length === 0) throw { r3Abort: true };
    if (cands.length <= 1) return cands[0];
    const freeDiscard = this._freeDiscardInSimulation(ss, seat, cands);
    if (freeDiscard) return freeDiscard;
    const capped = !ss.fullRollout && cands.length > R3_ROLLOUT_K ? cands.slice(0, R3_ROLLOUT_K) : cands;
    const isLead = !ss.currentTrick || ss.currentTrick.plays.length === 0;
    let best = capped[0];
    let bestS = -Infinity;
    for (const c of capped) {
      const s = isLead ? this._scoreLead(ss, seat, c, null) : this._scoreFollow(ss, seat, c, null);
      if (s > bestS) { bestS = s; best = c; }
    }
    return best;
  }

  /** 在假设牌局中模拟庄家白墩垫短门，避免推演把“能毙”误算成“必定耗主”。 */
  _freeDiscardInSimulation(ss, seat, candidates) {
    const t = ss.currentTrick, ti = ss.trumpInfo;
    if (seat !== ss.dealerIdx || !t || !ss.emptyVoidSuits || !ss.emptyVoidSuits.has(t.leadCombo.suit)
        || t.plays.some((p) => pointsOf(p.cards, ss.config) > 0)) return null;
    const hand = ss.players[seat].hand;
    if (hand.length <= t.leadCombo.n || hand.some((c) => domainOf(c, ti) === t.leadCombo.suit)) return null;
    const off = candidates.filter((cs) => pointsOf(cs, ss.config) === 0
      && cs.every((c) => domainOf(c, ti) !== 'TRUMP'));
    const lengths = new Map();
    hand.forEach((c) => { const d = domainOf(c, ti); lengths.set(d, (lengths.get(d) || 0) + 1); });
    const shed = (cs) => cs.reduce((n, c) => n + 1 / lengths.get(domainOf(c, ti)), 0);
    off.sort((a, b) => shed(b) - shed(a));
    return off[0] || null;
  }

  /* ------------------------- 辅助 ------------------------- */

  /** 所有模拟共用真实出牌方向；避免顺时针局面重复已出者、漏掉庄家。 */
  _nextSeat(state, seat) {
    const order = state.playOrder
      || (state.config.playDirection === 'clockwise' ? [0, 3, 2, 1] : [0, 1, 2, 3]);
    return order[(order.indexOf(seat) + 1) % order.length];
  }

  /**
   * 阵营归属（双模式统一）：
   * 升级模式 → team 0/1；三打一 → dealer 单阵营 vs attackers（记 dealer=0/attacker=1）。
   * @returns {number} 0=庄家方 / 1=攻方
   */
  _camp(state, playerIdx) {
    if (state.config.gameMode === 'san_da_yi' && state.sanDaYiTeams) {
      return playerIdx === state.sanDaYiTeams.dealer ? 0 : 1;
    }
    return state.players[playerIdx].team === state.players[state.dealerIdx].team ? 0 : 1;
  }

  /** 我这样出能否赢下当前墩（resolveTrick 探针，精确到引擎规则） */
  _wouldWin(state, trick, playerIdx, cards_, combo) {
    try {
      const probe = {
        leadPlayerIdx: trick.leadPlayerIdx,
        leadCombo: trick.leadCombo,
        plays: trick.plays.concat([{
          playerIdx, cards: cards_, combo, isDiscard: false, isEffectiveTrump: false
        }]),
        winnerIdx: null,
        points: 0
      };
      resolveTrick(probe, state.trumpInfo, state.config);
      return probe.winnerIdx === playerIdx;
    } catch (e) {
      return false;
    }
  }

  _maxStrength(cards_, ti) {
    return Math.max(...cards_.map((c) => strengthInDomain(c, ti)));
  }

  _isBiggestSingle(cards_, domainCards_, ti) {
    const s = strengthInDomain(cards_[0], ti);
    return domainCards_.every((c) => strengthInDomain(c, ti) <= s);
  }

  _isBiggestPair(cards_, domainCards_, ti) {
    const s = strengthInDomain(cards_[0], ti);
    const higher = domainCards_.filter((c) => strengthInDomain(c, ti) > s);
    if (higher.length === 0) return true;
    // 高牌不成对（仅一张）→ 仍是最大对
    const byKey = new Map();
    domainCards_.forEach((c) => {
      const k = `${c.suit}-${c.rank}`;
      byKey.set(k, (byKey.get(k) || 0) + 1);
    });
    return higher.every((c) => byKey.get(`${c.suit}-${c.rank}`) < 2);
  }

  _isBiggestInDomain(cards_, domainCards_, ti, cfg) {
    // 拖拉机头是该门最大对 → 近似最大拖
    return this._isBiggestPair(cards_.slice(0, 2), domainCards_, ti);
  }

  _currentWinnerTeam(state, trick, ti, cfg) {
    const wp = this._currentWinnerPlay(state, trick, ti, cfg);
    return wp ? this._camp(state, wp.playerIdx) : -1;
  }

  /** 墩内当前最大者的出牌记录（PlayRecord|null），resolveTrick 探针裁决 */
  _currentWinnerPlay(state, trick, ti, cfg) {
    const probe = {
      leadPlayerIdx: trick.leadPlayerIdx,
      leadCombo: trick.leadCombo,
      plays: trick.plays.slice(),
      winnerIdx: null,
      points: 0
    };
    try {
      resolveTrick(probe, ti, cfg);
    } catch (e) {
      return null;
    }
    return probe.plays.find((p) => p.playerIdx === probe.winnerIdx) || null;
  }
}

/** 牌面数值辅助（非规则数值，排序用） */
function rankNum(card) {
  const v = { J: 11, Q: 12, K: 13, A: 14 };
  return v[card.rank] || (card.isJoker ? 16 : parseInt(card.rank, 10));
}

module.exports = { GreedyStrategy, rankNum };

});
__def("ai/strategy-shared", function (exports, __require, module) {
/** 庄家训练：随公开出牌逐步开放队友的粗略牌力，模拟高手算牌；不开放完整手牌。 */
'use strict';

const { GreedyStrategy } = __require('ai/strategy-greedy');
const { domainOf, pointsOf, strengthInDomain, parseCombo } = __require('engine/combo');
const { buildSuitDefense, suitDiscardCost } = __require('ai/suit-defense');
const { playKey } = __require('ai/hand-plan');

/** Node 侧消融开关（浏览器/小程序无 process，恒为默认开） */
function envFlag(name) {
  try {
    return typeof process !== 'undefined' && process.env ? process.env[name] : undefined;
  } catch (e) {
    return undefined;
  }
}
// S11（2026-12-15 百局审计）：守门收尾里「必输墩先少送分」。庄家（真人）领出必赢
// 甩牌时，原逻辑先按守门长度筛候选、再看分：牌谱 G23 第 5 墩 10 张主甩下，东为
// 保住 6 张♠一次送出 25 分（含两张♥10），庄家 40→105 直接成庄。
// 真人当庄模式 300 局（代理庄 + 3 个 SharedAttackStrategy 闲家）：单独开 68→64，
// 与 strategy-greedy.js 的 S11（垫牌量纲）合计 68→56。
// AI_S11_FINALIZE=0 关闭。
const FEAT_S11_FINALIZE = envFlag('AI_S11_FINALIZE') !== '0';
// S16（2026-12-17 真人锚定对照，142 局）：真人当庄时，队友在压、庄家还没出手的墩，原有的
// 喂分试探偏保守——真人缺门时并不见牌就毙（墩内 0 分只 52% 用主毙，AI 庄家 94%）。给
// 「不改变归属」的带分跟法再加 S16_FEED × 分（推演里的模拟局面同样生效）。
//   真人锚定重放（这类改动不改变本墩归属，真人的录像出牌对得上，可以 A/B）：
//     真人场均 98.6 → 95.4、成庄 81 → 76、闲家胜 61 → 66；反向旋钮 +0.1 ± 3.9、
//     同局面随机打 −0.5 ± 3.9（都无效）。
//   无偏基准 ai-shared-bench 128 场景（AI 庄家四种风格）：75.0% → 75.0%（新赢 5 / 丢 5）。
//   全 AI 模式不启用（实测庄分 +2.7 ± 3.6，偏亏），所以只在真人独自坐庄时生效。
// AI_S16=0 关闭，AI_S16_FEED 调强度。
const FEAT_S16 = envFlag('AI_S16') !== '0';
const S16_FEED = Number(envFlag('AI_S16_FEED')) || 6;
// S18（2026-12-17 真人闲家牌路模仿）：真人的优势在具体出哪一张。用真人当闲家的 45 局、752 个出牌
// 决策训练的小网络（ai/attacker-imitation-model.js）给全部合法出法打「像不像真人出的」分；线上闲家
// 先出自己的选择，模型分最高的不是它、且领先超过 S18_MARGIN 时才改成那一手。只在真人独自坐庄时启用。
//   陪练 = 模仿庄家（真人当庄 142 局训练，与本模型的数据不重叠），同牌对照，三组各 426 局：
//     闲家胜 156 → 165、152 → 164、156 → 160（新赢/新输 15/6、17/5、11/7），
//     庄分 −1.07 ± 0.95、−0.83 ± 0.83、−0.31 ± 0.87；只看随机牌（852 局）：302 → 315（25/12）。
//     对照：在同样的干预点上随机换一手，闲家胜 159、158、156；阈值 2.5 是 165、161、167（来回换牌，没有净收益）。
//   学到的牌路很集中：线上闲家要领副牌单张时改成领对子（100 局里改 31 手，30 手是这一种）。
// AI_S18=0 关闭，AI_S18_MARGIN 调阈值。
const FEAT_S18 = envFlag('AI_S18') !== '0';
const S18_MARGIN = Number(envFlag('AI_S18_MARGIN')) || 4;
const { attackerImitation } = __require('ai/attacker-imitation-model');
// S19（2026-12-18 真人庄家牌路模仿）：AI 坐庄时按真人庄家模型出牌和埋底（ai/dealer-imitation-model.js，
// 真人当庄 142 局、2347 个出牌决策训练：留出局上真人选的那一手排第一 62.7%，AI 庄家 49.9%）。
// 庄家座位不是真人时启用——真人当闲家时的 AI 庄家、全 AI 对局都算；简单难度的 AI 不走这个类，不变。
//   对当前 AI 闲家（真人当庄模式，同一批 142 副牌）：庄家场均 102.7、成庄 83（埋底照录像），
//   101.2、成庄 86（模型自己埋底）；原 AI 庄家 86.2、成庄 64；真人 98.6、成庄 81。
//   全 AI 对局（tools/human-like-bench.js --all-ai，426 局 = 142 录像 + 284 随机，同样的闲家）：
//     庄家场均 87.4 → 101.8（+14.45 ± 3.41），成庄 202 → 265，闲家胜 224 → 161；只看随机牌 136 → 181 成庄。
//     埋底：模型埋底比原来的多 3.1 ± 3.5 分，成庄 181 对 185（打平），取模型——和出牌模型同一批数据学的。
// AI_S19=0 关闭；AI_S19_BURY=0 只换出牌、埋底仍用原来的。
const FEAT_S19 = envFlag('AI_S19') !== '0';
const FEAT_S19_BURY = envFlag('AI_S19_BURY') !== '0';
const { dealerImitation, dealerBuryImitation } = __require('ai/dealer-imitation-model');
// AI 坐庄时（真人当闲家的 AI 队友、全 AI 对局）闲家也用 S18：对 S19 庄家，随机牌 568 局闲家胜 213 → 221
// （新赢/新输 14/6），录像牌 58 → 62。默认开，AI_S18_ALL=0 关闭。
// S16 在 AI 坐庄时不启用（AI_S16_ALL=1 才开）：对 S19 庄家随机牌 213 → 193（40/60），对 AI 庄家四种风格也偏亏。
// S20（strategy-greedy.js 的 _pairRunLead）：对子跑分领出不再交给 S18 改写。AI_S20_S18=0 时仍交给 S18。
const FEAT_S20_S18 = envFlag('AI_S20_S18') !== '0';
const FEAT_S16_ALL = envFlag('AI_S16_ALL') === '1';
const FEAT_S18_ALL = envFlag('AI_S18_ALL') !== '0';
// S21（默认开，AI_S21=0 关）：它自己定的领出（出 A 形态的 A、换牌形态的探子单张，见 strategy-greedy.js）不交给 S18 改写。
const FEAT_S21_S18 = envFlag('AI_S21_S18') !== '0';
// S22（默认开，AI_S22=0 关；strategy-greedy.js 的 _handoffLead）：让牌权给强牌队友的领出不再交给 S18 改写——
// S18 学的是真人闲家的领出习惯，会把这一手改回自己认为最好的领出，让牌就落空了。AI_S22_S18=0 时仍交给 S18。
const FEAT_S22_S18 = envFlag('AI_S22_S18') !== '0';
// S27（默认开，AI_S27=0 关；strategy-greedy.js 的 _voidAttackBanned）：庄家示缺、估着没分、没有队友示缺的门不许主动攻，
// S18 也不把领出改成这种门；收局 8 张以内（AI_S27_MIN_HAND）整条规则不生效，这一道跟着不生效（_isBannedVoidLead 里判）。
const FEAT_S27_S18 = envFlag('AI_S27') !== '0' && envFlag('AI_S27_FINALIZE') !== '0';

function canShareHands(state, viewerIdx) {
  if (state.config.gameMode !== 'san_da_yi' || state.phase !== 'PLAYING') return false;
  const dealer = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  return !!state.players[dealer].isHuman && viewerIdx !== dealer
    && state.players.every((p, seat) => seat === dealer || p.isHuman === false);
}

/** 三打一里这手牌是不是 AI 在坐庄（庄家座位不是真人） */
function isAiDealer(state, seat) {
  if (state.config.gameMode !== 'san_da_yi') return false;
  const dealer = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  return seat === dealer && !state.players[dealer].isHuman;
}

/** 三打一里是不是「AI 坐庄、这一家是 AI 闲家」——全 AI 对局和真人当闲家时的 AI 队友 */
function isAiDealerTeam(state, seat) {
  if (state.config.gameMode !== 'san_da_yi' || state.phase !== 'PLAYING') return false;
  const dealer = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  return seat !== dealer && !state.players[dealer].isHuman && !state.players[seat].isHuman;
}

/** 仅由公开历史决定开启时机、可读的门及精度；大甩牌也不能一墩解锁全部信息。 */
function readingProgress(state) {
  const tricks = state.completedTricks || [], exposure = new Map();
  let played = 0;
  for (const t of tricks) {
    played += t.plays.reduce((n, p) => n + p.cards.length, 0);
    if (t.leadCombo && t.leadCombo.type !== 'eight') {
      const d = t.leadCombo.suit;
      exposure.set(d, (exposure.get(d) || 0) + 1);
    }
  }
  const stage = tricks.length < 3 || played < 16 ? 0
    : tricks.length >= 8 && played >= 48 ? 3
      : tricks.length >= 6 && played >= 32 ? 2 : 1;
  return { stage, exposure, width: stage === 3 ? 2 : stage === 2 ? 3 : 4 };
}

class SharedAttackStrategy extends GreedyStrategy {
  _buildCtx(state, playerIdx) {
    const ctx = super._buildCtx(state, playerIdx);
    if (!canShareHands(state, playerIdx)) return ctx;
    const progress = readingProgress(state);
    if (!progress.stage || !ctx.knowledge || !ctx.knowledge.consistent) return ctx;
    ctx.trumpTail = this._readTrumpTail(state, playerIdx, ctx, progress);
    if (this.suitDefenseEnabled !== false) ctx.suitDefense = buildSuitDefense(state, playerIdx, ctx);
    const domains = [...progress.exposure].filter(([d, times]) => times >= 2).map(([d]) => d);
    if (!domains.length) return ctx;
    ctx.teamReadings = new Map();
    ctx.readingStage = progress.stage;
    state.players.forEach((p, seat) => {
      if (seat === playerIdx || seat === ctx.sdy.dealerIdx) return;
      const readings = new Map();
      for (const d of domains) {
        const publicRange = ctx.knowledge.seats[seat].domains.get(d);
        // 公开信息已经足够精确时，不再读取暗牌；范围只作采样偏好，不当作锁墩证据。
        if (publicRange.count.max - publicRange.count.min < progress.width) continue;
        const count = p.hand.filter((c) => domainOf(c, state.trumpInfo) === d).length;
        const low = Math.floor(count / progress.width) * progress.width;
        readings.set(d, { min: low, max: low + progress.width - 1 });
      }
      if (readings.size) ctx.teamReadings.set(seat, readings);
    });
    return ctx;
  }

  /** S21（换牌 / 出 A 形态）：真人独自坐庄时生效（全 AI 对局没有增益，AI_S21_ALL=1 才开） */
  _freshSuitSwapOn(state, playerIdx) {
    return super._freshSuitSwapOn(state, playerIdx) || canShareHands(state, playerIdx);
  }

  decidePlay(state, playerIdx, rng) {
    // S19：AI 坐庄，按真人庄家牌路模型出牌；模型不接手（只剩一手 / 异常）再走原来的贪心。
    // this.imitateDealer：基准工具把庄家座位标成真人时用的实例开关（为了让闲家走真人当庄模式）
    if (FEAT_S19 && (this.imitateDealer || isAiDealer(state, playerIdx))) {
      const pick = dealerImitation(state, playerIdx);
      if (pick) return pick;
    }
    // S16 / S18 的适用范围按真实局面判一次（推演用的模拟局面里没有 isHuman 标记，判不出来）
    const humanDealer = canShareHands(state, playerIdx), aiDealerTeam = !humanDealer && isAiDealerTeam(state, playerIdx);
    const prev = this.humanDealerMode;
    this.humanDealerMode = (FEAT_S16 && humanDealer) || (FEAT_S16_ALL && aiDealerTeam);
    // S28（strategy-greedy.js 的末墩储备）：只在真人独自坐庄时参与（「这只需要考虑我是庄家的情况」）
    const prevS28 = this.s28Mode;
    this.s28Mode = humanDealer;
    try {
      const pick = super.decidePlay(state, playerIdx, rng);
      // S22：让牌权给强牌队友的领出（strategy-greedy.js 记在 this.s22HandoffLead 上，只对这一次决策有效）
      const handoff = this.s22HandoffLead;
      this.s22HandoffLead = null;
      // S18：真人闲家牌路修正。模型只在领出上比线上准（跟牌 69.7% 对 70.7%），所以只在领出时用；
      // 庄家还有满分风险时不插手（线上的防满分收尾是一整套配合，tests/test-ai-suit-defense.js）。
      // 增强件：模型不接手时原样返回线上选择。
      const trick = state.currentTrick;
      // S21（strategy-greedy.js，默认开）：它自己定的领出（闲家在没出过的副门里出的 A；换牌形态的探子单张）不再交给 S18。
      // S18 学的是真人闲家「宁领对、不拆对领单」，和这条规则相反：不拦的话约两成探子被它改成对子
      // （200 局探针里 176 张探子，S18 想改 36 张）。拦不拦对胜负没差别（随机牌 1200 局 467 对 466，录像牌 467 副 177 对 180），
      // 拦是为了让这条规则按用户说的执行。
      // AI_S21_S18=0 时仍交给 S18；S21 不生效的局（全 AI 对局）也不拦。
      if (FEAT_S21_S18 && !(trick && trick.plays.length) && this._s21AppliesToGame(state, playerIdx)
        && this._s21OwnLead(state, playerIdx, pick, this._buildCtx(state, playerIdx))) return pick;
      if (!(FEAT_S18 && humanDealer || FEAT_S18_ALL && aiDealerTeam) || (trick && trick.plays.length)) return pick;
      // S22 / S20：收尾规则选定的领出（让牌权、对子跑分）保持原样。
      if (FEAT_S22_S18 && handoff && pick === handoff) return pick;
      if (FEAT_S20_S18 && this._isPairRunLead(state, playerIdx, pick)) return pick;
      const alt = attackerImitation(state, playerIdx, pick, S18_MARGIN);
      if (!alt) return pick;
      let risky = true; // 判不出满分风险就当有，不改
      let ctx = null;
      try { ctx = this._buildCtx(state, playerIdx); risky = this._hasSweepRisk(state, ctx); } catch (e) { /* 保持不改 */ }
      if (risky) return pick;
      // S27（strategy-greedy.js）：庄家示缺、估着没分、没有队友示缺的门不许主动攻——真人闲家模型也不把领出改成这种门。
      if (FEAT_S27_S18 && ctx && alt !== pick && !this._isBannedVoidLead(state, playerIdx, pick, ctx)
          && this._isBannedVoidLead(state, playerIdx, alt, ctx)) return pick;
      return alt;
    } finally {
      this.humanDealerMode = prev;
      this.s28Mode = prevS28;
    }
  }

  _scoreFollow(state, playerIdx, cards_, ctx) {
    return super._scoreFollow(state, playerIdx, cards_, ctx) + this._humanDealerFeedBonus(state, playerIdx, cards_);
  }

  /** S16：真人当庄、队友在压、庄家还没出手，且这手不改变归属时，带分跟法的加成（分 × S16_FEED）。 */
  _humanDealerFeedBonus(state, playerIdx, cards_) {
    if (!FEAT_S16 || !this.humanDealerMode) return 0;
    const pts = pointsOf(cards_, state.config);
    if (!pts) return 0;
    const trick = state.currentTrick;
    if (!trick || !trick.plays.length) return 0;
    if (trick.plays.some((p) => p.playerIdx === state.dealerIdx)) return 0;
    if (this._currentWinnerTeam(state, trick, state.trumpInfo, state.config) !== 1) return 0;
    if (this._wouldWin(state, trick, playerIdx, cards_, parseCombo(cards_, state.trumpInfo, state.config))) return 0;
    return S16_FEED * pts;
  }

  /** S19：AI 坐庄时按真人庄家模型埋底；张数或来源不对、任何异常，都用原来的埋法 */
  decideBury(state, playerIdx, rng) {
    const pick = super.decideBury(state, playerIdx, rng);
    if (!FEAT_S19 || !FEAT_S19_BURY || !(this.imitateDealer || isAiDealer(state, playerIdx))) return pick;
    const cards = dealerBuryImitation(state, playerIdx), hand = state.players[playerIdx].hand;
    return cards && cards.length === pick.length && cards.every((c) => hand.includes(c)) ? cards : pick;
  }

  /**
   * 清主至少三轮、公开未见主牌至多六张时，只开放“后位能否接当前单主”这一位信息。
   * 不给出王的种类、牌面或真手牌；张数已公开为0的队友也不再读取暗牌。
   */
  _readTrumpTail(state, playerIdx, ctx, progress) {
    const trick = state.currentTrick, ti = state.trumpInfo;
    if (this.trumpTailEnabled === false || state.turnIdx !== playerIdx
        || !trick || trick.leadPlayerIdx !== ctx.sdy.dealerIdx
        || !trick.leadCombo.isTrump || trick.leadCombo.type !== 'single'
        || (progress.exposure.get('TRUMP') || 0) < 3
        || ctx.knowledge.domains.get('TRUMP').unseen > 6
        || state.players[playerIdx].hand.some((c) => domainOf(c, ti) === 'TRUMP')) return null;
    const winner = this._currentWinnerPlay(state, trick, ti, state.config);
    if (!winner || winner.playerIdx !== ctx.sdy.dealerIdx) return null;
    const threshold = strengthInDomain(winner.cards[0], ti);
    const pending = state.players.map((p, seat) => seat).filter((seat) => seat !== playerIdx
      && seat !== ctx.sdy.dealerIdx && !trick.plays.some((p) => p.playerIdx === seat));
    if (!pending.length) return null;
    const readings = pending.map((seat) => {
      if (ctx.knowledge.seats[seat].domains.get('TRUMP').count.max === 0) return false;
      const trumps = state.players[seat].hand.filter((c) => domainOf(c, ti) === 'TRUMP');
      if (trumps.length > 2) return null; // 主力还多，不据此提前开放大牌情报。
      return trumps.some((c) => strengthInDomain(c, ti) > threshold);
    });
    if (readings.some((canBeat) => canBeat === true)) return { canCash: true };
    return readings.every((canBeat) => canBeat === false) ? { canCash: false } : null;
  }

  _chooseTeamFollow(state, playerIdx, ctx, candidates, pick) {
    if (ctx.suitDefense && this._hasSweepRisk(state, ctx)) {
      const score = (cards) => this._scoreFollow(state, playerIdx, cards, ctx);
      return candidates.reduce((best, cards) => score(cards) > score(best) + 1e-9 ? cards : best, pick);
    }
    if (!ctx.trumpTail) return super._chooseTeamFollow(state, playerIdx, ctx, candidates, pick);
    // 庄家已先出单主，后续只剩同阵营；若有后位可反压，本家垫分不会改变赢墩归属。
    const sign = ctx.trumpTail.canCash ? 1 : -1;
    const hand = state.players[playerIdx].hand, ti = state.trumpInfo;
    const score = (cards) => sign * pointsOf(cards, state.config) * 4
      + (20 - this._maxStrength(cards, ti)) / 20 * 6 + this._discardKeep(cards, hand, ti, ctx);
    return candidates.reduce((best, cards) => score(cards) > score(best) + 1e-9 ? cards : best, pick);
  }

  _solveEarlyPlan(state, playerIdx, ctx, candidates, pick) {
    // 两墩采样不能把已获得的接手情报丢掉，再用随机假设改成送分或错过跑分。
    if (ctx.trumpTail || (ctx.suitDefense && this._hasSweepRisk(state, ctx))) return null;
    return super._solveEarlyPlan(state, playerIdx, ctx, candidates, pick);
  }

  _hasSweepRisk(state, ctx) {
    return ctx.sdy.dealerPts + this._remainingPoints(state, ctx) >= ctx.mem.totalPoints;
  }

  /** 所有局部打分/推演之后执行：实际跑分优先；跑不了分时，守门底线高于囤分。 */
  _finalizeAttackerPlay(state, playerIdx, ctx, candidates, pick) {
    const trick = state.currentTrick, role = ctx.suitDefense;
    if (!role || !trick || !trick.plays.length || !this._hasSweepRisk(state, ctx)) return pick;
    const ti = state.trumpInfo, cfg = state.config, hand = state.players[playerIdx].hand;
    const pts = trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
    const dealerPlayed = trick.plays.some((p) => p.playerIdx === ctx.sdy.dealerIdx);
    const teamLocked = this._currentWinnerTeam(state, trick, ti, cfg) === 1
      && this._teamLocked(state, playerIdx, ctx, trick);
    const cash = candidates.filter((cards) => {
      if (pts + pointsOf(cards, cfg) === 0) return false;
      if (teamLocked) return true;
      const combo = parseCombo(cards, ti, cfg);
      return this._wouldWin(state, trick, playerIdx, cards, combo)
        && (dealerPlayed || (['single', 'pair'].includes(trick.leadCombo.type) && !this._dealerCanBeat(combo, ctx)));
    });
    const score = (cards) => this._scoreFollow(state, playerIdx, cards, ctx);
    if (cash.length) return cash.reduce((best, cards) => pointsOf(cards, cfg) > pointsOf(best, cfg)
      || (pointsOf(cards, cfg) === pointsOf(best, cfg) && score(cards) > score(best)) ? cards : best);
    // 必须跟门/反压时沿用跟牌决策；这里只约束真正可以自由垫牌的选择。
    if (hand.some((c) => domainOf(c, ti) === trick.leadCombo.suit)) return pick;
    const before = hand.filter((c) => domainOf(c, ti) === role.suit).length;
    const pairs = ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get(role.suit).pairs.max;
    const target = Math.min(before, pairs >= 2 ? 6 : pairs > 0 ? 4 : 3);
    const loss = (cards) => Math.max(0, target - before
      + cards.filter((c) => domainOf(c, ti) === role.suit).length);
    // 必输墩（庄家已出且在压）多张垫牌送出的分是净损失：只在「最少送分」的跟牌之间
    // 按守门长度裁决，不拿送分换守门长度。单张垫牌沿用原逻辑（保大牌/保对仍有价值）。
    if (FEAT_S11_FINALIZE && dealerPlayed && trick.leadCombo.n >= 2
        && this._currentWinnerTeam(state, trick, ti, cfg) === 0) {
      const minPts = Math.min(...candidates.map((cards) => pointsOf(cards, cfg)));
      let floor = candidates.filter((cards) => pointsOf(cards, cfg) === minPts);
      // S26：三家没主时，把某门最大牌的护张垫不够的垫法不进「最少送分」这一档（都垫不够时照旧），免得守门长度把贪心选好的垫法换成拆护张的
      if (ctx.cover && ctx.cover.size) {
        const kept = floor.filter((cards) => !this._coverBreakCost(cards, hand, ti, ctx));
        if (kept.length) floor = kept;
      }
      const inFloor = floor.some((cards) => playKey(cards) === playKey(pick));
      return floor.reduce((best, cards) => loss(cards) < loss(best)
        || (loss(cards) === loss(best) && !inFloor && score(cards) > score(best) + 1e-9) ? cards : best,
      inFloor ? pick : floor[0]);
    }
    const minLoss = Math.min(...candidates.map(loss));
    const protectedMoves = candidates.filter((cards) => loss(cards) === minLoss);
    // 同样保住守门长度时，再按赢墩、控牌、分牌成本选择；没有可避开的消耗就合法跟出。
    return protectedMoves.reduce((best, cards) => score(cards) > score(best) + 1e-9 ? cards : best,
      loss(pick) === minLoss ? pick : protectedMoves[0]);
  }

  _discardKeep(cards, hand, ti, ctx) {
    const keep = super._discardKeep(cards, hand, ti, ctx);
    const cashing = ctx && ctx.suitControlSafeFeed && pointsOf(cards, { pointValues: ctx.pointValues }) > 0;
    return ctx && ctx.suitDefense && !cashing ? keep - suitDiscardCost(cards, hand, ti, ctx.suitDefense.suit) : keep;
  }

  _constrainPublicGroups(ctx, groups) {
    super._constrainPublicGroups(ctx, groups);
    if (ctx.teamReadings) for (const g of groups) g.teamReading = ctx.teamReadings.get(g.seat);
  }

  // 队友仍采样多种可能手牌，只对符合粗略长短判断的分布提高权重。
  // 保留四分之一原分布，避免把模拟读牌当成确定事实。庄家和底牌没有读取通道。
  _r5Assignments(unseen, groups, ti, sampleN, weightSpec) {
    if (!groups.some((g) => g.teamReading && g.teamReading.size)) {
      return super._r5Assignments(unseen, groups, ti, sampleN, weightSpec);
    }
    const count = sampleN || 48;
    const assignments = super._r5Assignments(unseen, groups, ti, count * 3, weightSpec);
    if (assignments.length <= count) return assignments;
    const ranked = assignments.map((asg, index) => {
      let cost = 0;
      groups.forEach((g, i) => {
        if (!g.teamReading) return;
        for (const [d, range] of g.teamReading) {
          const n = asg.hands[i].filter((c) => domainOf(c, ti) === d).length;
          cost += Math.max(0, range.min - n, n - range.max);
        }
      });
      return { asg, cost, index };
    }).sort((a, b) => a.cost - b.cost || a.index - b.index).map((e) => e.asg);
    const picked = [], used = new Set();
    let biased = 0, neutral = 0;
    for (let i = 0; i < count; i++) {
      const source = i % 4 === 3 ? assignments : ranked;
      let cursor = i % 4 === 3 ? neutral : biased;
      while (cursor < source.length && used.has(source[cursor])) cursor++;
      if (cursor >= source.length) break;
      const asg = source[cursor++];
      picked.push(asg); used.add(asg);
      if (i % 4 === 3) neutral = cursor;
      else biased = cursor;
    }
    return picked;
  }
}

module.exports = { SharedAttackStrategy, canShareHands, readingProgress, isAiDealer, isAiDealerTeam };

});
__def("ai/strategy", function (exports, __require, module) {
/**
 * ai/strategy.js —— AIStrategy 接口定义 + createAI 工厂。
 *
 * 接口契约（架构 §4.4）：
 *   decideBid(state, playerIdx, options, rng) → BidOption | null
 *   decideBury(state, playerIdx, rng) → Card[]（bottomCards 张）
 *   decidePlay(state, playerIdx, rng) → Card[]（内部经 legalMoves + validatePlay 双保险）
 *
 * 实现可替换：greedy（P0）/ hard（P1）/ mcts（P2）。
 */

'use strict';

const { GreedyStrategy } = __require('ai/strategy-greedy');

/** 难度 → 实现映射 */
const STRATEGY_REGISTRY = {
  easy: GreedyStrategy,
  normal: GreedyStrategy,
  hard: GreedyStrategy // P1 扩展（当前同 normal，strategy-greedy 内有难度分支）
};

/**
 * 创建 AI 实例。
 * @param {string} [difficulty='normal'] easy|normal|hard
 * @returns {object} AIStrategy
 */
function createAI(difficulty) {
  const Ctor = STRATEGY_REGISTRY[difficulty || 'normal'] || GreedyStrategy;
  return new Ctor(difficulty || 'normal');
}

module.exports = { createAI, STRATEGY_REGISTRY };

});
__def("ai/suit-control", function (exports, __require, module) {
/** 有公开持牌证据的副牌门：保留反压牌及承受庄家对子消耗所需的长度。 */
'use strict';
const { domainOf, strengthInDomain, pointsOf } = __require('engine/combo');

function buildSuitControl(state, playerIdx, ctx) {
  const roles = new Map(), k = ctx.knowledge;
  if (ctx.sdy.isDealer || !k || !k.consistent) return roles;
  const ti = state.trumpInfo, hand = state.players[playerIdx].hand;
  const tricks = (state.completedTricks || []).concat(state.currentTrick ? [state.currentTrick] : []);
  for (const suit of ['S', 'H', 'C', 'D']) {
    if (ctx.sdy.voids.dealer.has(suit)) continue;
    const range = k.seats[ctx.sdy.dealerIdx].domains.get(suit);
    const domain = k.domains.get(suit);
    if (!range.count.max || !domain.remainingPoints) continue;
    // 曾经出过不等于现在必有；作为保牌线索，确凿缺门与容量上界始终优先。
    const shown = tricks.some((t) => t.plays.some((p) => p.playerIdx === ctx.sdy.dealerIdx
      && p.cards.some((c) => domainOf(c, ti) === suit)));
    if (!shown && range.count.min === 0) continue;
    const mine = hand.filter((c) => domainOf(c, ti) === suit);
    if (!mine.length) continue;
    const top = Math.max(...mine.map((c) => strengthInDomain(c, ti)));
    const higher = domain.entries.reduce((n, e) => n + (e.strength > top ? e.n : 0), 0);
    if (top < 12 || higher > 2) continue;
    roles.set(suit, { target: range.pairs.max > 0 ? 5 : 3, top });
  }
  return roles;
}

function suitControlCost(cards, hand, ti, ctx) {
  if (!ctx || !ctx.suitControl || !ctx.suitControl.size || ctx.suitDefense) return 0;
  // 已锁进我方的分先入袋，不为了虚构的后续机会拒绝跑分。
  if (ctx.suitControlSafeFeed && pointsOf(cards, { pointValues: ctx.pointValues }) > 0) return 0;
  let cost = 0;
  for (const [suit, role] of ctx.suitControl) {
    const mine = hand.filter((c) => domainOf(c, ti) === suit);
    const spent = cards.filter((c) => domainOf(c, ti) === suit);
    for (let n = mine.length; n > mine.length - spent.length; n--) {
      cost += n > role.target ? 2 : n >= 3 ? 16 : 20;
    }
    if (spent.some((c) => strengthInDomain(c, ti) === role.top)) cost += 8;
  }
  return cost;
}

module.exports = { buildSuitControl, suitControlCost };

});
__def("ai/suit-defense", function (exports, __require, module) {
/** 三家公开无主后交换守门意向；清主和副牌展开期间均保留守门长度。 */
'use strict';
const { domainOf, strengthInDomain } = __require('engine/combo');

function anchorOf(state, attackers) {
  const voids = new Set();
  let anchor = -1;
  (state.completedTricks || []).forEach((t, i) => {
    const lead = t.leadCombo;
    if (!lead || lead.type === 'eight') return;
    if (lead.isTrump) for (const p of t.plays) {
      if (p.playerIdx !== t.leadPlayerIdx && attackers.includes(p.playerIdx)
          && p.cards.filter((c) => domainOf(c, state.trumpInfo) === 'TRUMP').length < lead.n) voids.add(p.playerIdx);
    }
    if (anchor < 0 && attackers.every((s) => voids.has(s))) anchor = i + 1;
    // 副牌已实际展开过时重新协商；连续清主期间恢复同一个起点，避免逐张换门。
    if (anchor >= 0 && !lead.isTrump) anchor = i + 1;
  });
  return anchor;
}

function buildSuitDefense(state, playerIdx, ctx) {
  const trick = state.currentTrick, ti = state.trumpInfo;
  if (!trick || state.players[playerIdx].hand.length < 4) return null;
  const attackers = state.playOrder.filter((s) => s !== ctx.sdy.dealerIdx);
  // 庄家最后一张主已经亮在桌上时，未见主=0，仍须保住接下来抵抗副牌的长度。
  if (!attackers.every((s) => ctx.knowledge.seats[s].domains.get('TRUMP').count.max === 0)) return null;
  const anchor = anchorOf(state, attackers);
  if (anchor < 0) return null;
  const offers = attackers.map((seat) => {
    const hand = state.players[seat].hand;
    const original = hand.slice();
    for (const t of state.completedTricks.slice(anchor).concat([trick])) {
      for (const p of t.plays) if (p.playerIdx === seat) original.push(...p.cards);
    }
    // 各家用自己的牌产生粗略守门意向。外部只拿到最终角色，不获得张数、大牌或对子。
    return ['S', 'H', 'C', 'D'].map((suit) => {
      if (ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get(suit).count.max === 0) return null;
      const cards = original.filter((c) => domainOf(c, ti) === suit);
      if (!cards.length || !hand.some((c) => domainOf(c, ti) === suit)) return null;
      const length = cards.length >= 7 ? 4 : cards.length >= 5 ? 3 : cards.length >= 3 ? 2 : cards.length >= 2 ? 1 : 0;
      const top = Math.max(...cards.map((c) => strengthInDomain(c, ti)));
      const control = top >= 13 ? 2 : top >= 11 ? 1 : 0;
      const groups = new Map();
      cards.forEach((c) => groups.set(c.rank, (groups.get(c.rank) || 0) + 1));
      const pairs = [...groups.values()].reduce((n, count) => n + Math.floor(count / 2), 0);
      return { suit, score: length * 4 + control * 2 + Math.min(2, pairs) * 3, long: cards.length >= 3 };
    }).filter(Boolean);
  });
  // 某家已无可守的活门时不拖垮另外两家的分工。
  offers.forEach((list) => { if (!list.length) list.push({ suit: null, score: 0, long: false }); });
  let best = null, bestScore = -Infinity;
  const choose = (i, selected, score) => {
    if (i === attackers.length) {
      const coverage = new Set(selected.filter((o) => o.long).map((o) => o.suit)).size;
      const value = score + coverage * 100;
      if (value > bestScore) { bestScore = value; best = selected.slice(); }
      return;
    }
    for (const offer of offers[i]) { selected.push(offer); choose(i + 1, selected, score + offer.score); selected.pop(); }
  };
  choose(0, [], 0);
  const roles = new Map(attackers.map((seat, i) => [seat, best[i].suit]));
  const suit = roles.get(playerIdx);
  if (state.players[playerIdx].hand.filter((c) => domainOf(c, ti) === suit).length < 2) return null;
  return { suit, roles };
}

/** 小牌也有缓冲价值：先保住3～4张主守门，长度充裕时仍可正常垫其小牌。 */
function suitDiscardCost(cards, hand, ti, suit) {
  const before = hand.filter((c) => domainOf(c, ti) === suit).length;
  const spent = cards.filter((c) => domainOf(c, ti) === suit).length;
  let cost = 0;
  for (let n = before; n > before - spent; n--) cost += n >= 6 ? 6 : n === 5 ? 12 : n === 4 ? 22 : n === 3 ? 32 : 28;
  return cost;
}

module.exports = { buildSuitDefense, suitDiscardCost };

});
__def("ai/throw-cooperation", function (exports, __require, module) {
/** 庄家公开绝门后，短门闲家清理拦牌，为长门队友准备甩牌。只用本家牌和公开范围。 */
'use strict';

const { domainOf, strengthInDomain } = __require('engine/combo');

function buildThrowCooperation(state, playerIdx, ctx) {
  const roles = new Map(), k = ctx.knowledge;
  if (ctx.sdy.isDealer || !k || !k.consistent) return roles;
  const hand = state.players[playerIdx].hand, ti = state.trumpInfo;
  for (const suit of ['S', 'H', 'C', 'D']) {
    if (!ctx.sdy.voids.dealer.has(suit)) continue;
    const mine = hand.filter((c) => domainOf(c, ti) === suit);
    // 只有公开估计显示队友比自己更长时才让路；不把可能持牌上界当成真实长度。
    if (!mine.length || hand.length <= 4
        || !mine.some((c) => strengthInDomain(c, ti) >= 11)) continue;
    const mates = [0, 1, 2, 3].filter((s) => s !== playerIdx && s !== ctx.sdy.dealerIdx)
      .map((seat) => ({ seat, range: k.seats[seat].domains.get(suit) }))
      .filter(({ range }) => range.count.expected >= Math.max(3, mine.length + 1))
      .sort((a, b) => (b.range.count.expected + 2 * b.range.pairs.expected)
        - (a.range.count.expected + 2 * a.range.pairs.expected) || a.seat - b.seat);
    if (mates.length) roles.set(suit, mates[0].seat);
  }
  return roles;
}

function clearanceValue(cards, hand, ti, roles) {
  if (!roles || !roles.size) return 0;
  const played = new Set(cards.map((c) => c.id));
  let value = 0;
  for (const c of cards) {
    if (!roles.has(domainOf(c, ti))) continue;
    const strength = strengthInDomain(c, ti);
    if (strength < 11) continue;
    value += (strength - 10) * 2;
    // 拆开大对仍留下拦牌；整对清掉才真正腾出同门对子甩牌的空间。
    if (hand.some((h) => h.suit === c.suit && h.rank === c.rank && !played.has(h.id))) value -= 10;
  }
  return Math.max(0, Math.min(16, value));
}

module.exports = { buildThrowCooperation, clearanceValue };

});
__def("services/game-service", function (exports, __require, module) {
/**
 * services/game-service.js —— 对局门面：组装状态机 + AI + 日志（纯逻辑，禁 wx.*）。
 */

'use strict';

const { createInitialState, serializeState, deserializeState, cloneState } = __require('core/state');
const { transition } = __require('core/statemachine');
const { stepAI, aiBidOptions } = __require('core/dealer-ai-loop');
const { beginReplay, recordAction } = __require('services/round-replay');
const { Logger } = __require('core/logger');
const { createAI } = __require('ai/strategy');
const { SharedAttackStrategy } = __require('ai/strategy-shared');
const { validatePlay, validateBury } = __require('engine/validate');
const { canBid } = __require('engine/bid');
const { RuleError } = __require('engine/errors');
const { createRng } = __require('utils/random');
const { DEFAULT_CONFIG } = __require('engine/config');

class GameService {
  /**
   * @param {object} [options] {config, difficulty, rng, players, dealerIdx, levels}
   */
  constructor(options) {
    const o = options || {};
    this.config = o.config || DEFAULT_CONFIG;
    this.difficulty = o.difficulty || 'normal';
    this.ai = this.difficulty === 'easy' ? createAI(this.difficulty) : new SharedAttackStrategy(this.difficulty);
    this.logger = new Logger();
    this.rng = o.rng || createRng(o.seed);
    this.state = null;
    this.saveReplay = o.saveReplay;
    this.replay = null;
  }

  /**
   * 开始整轮（第一局）。
   * @returns {object} GameState
   */
  startGame() {
    this.state = createInitialState(this.config, null, this.rng, {
      dealerIdx: this.rng.int(4),
      levels: { team0: this.config.rankStart, team1: this.config.rankStart }
    });
    this.logger.clear();
    this.logger.log('START_GAME', { dealerIdx: this.state.dealerIdx });
    this.dispatch({ type: 'DEAL', rng: this.rng });
    return this.state;
  }

  /**
   * 派发 action（带日志）。
   * @param {object} action
   * @returns {object} 新 state
   */
  dispatch(action) {
    const next = transition(this.state, action);
    this.state = next;
    this.archive(action);
    this.logger.log(action.type, {
      playerIdx: action.playerIdx,
      phase: next.phase,
      n: action.cards ? action.cards.length : undefined
    });
    return next;
  }

  archive(action) {
    if (!this.saveReplay || this.state.config.gameMode !== 'san_da_yi' || !action) return;
    if (action.type === 'DEAL') this.replay = beginReplay(this.state, true);
    else if (action.type === 'NEXT_ROUND' || !this.replay) return;
    else recordAction(this.replay, action, this.state);
    this.saveReplay(this.replay);
  }

  /**
   * 真人亮主/反主。
   * @param {number} playerIdx
   * @param {Array<object>} cards
   * @returns {{ok: boolean, reason?: string, errorCode?: string}}
   */
  bid(playerIdx, cards_) {
    const r = canBid(this.state, playerIdx, cards_, this.state.config);
    if (!r.ok) return r;
    try {
      this.dispatch({ type: 'BID', playerIdx, cards: cards_, ts: Date.now() });
      // 亮主后若 AI 有更高优先级反主，由 tick 推进
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message, errorCode: e.code };
    }
  }

  /**
   * 三打一：真人报分。
   * @param {number} playerIdx
   * @param {number} score
   * @returns {{ok: boolean, reason?: string, errorCode?: string}}
   */
  scoreBid(playerIdx, score) {
    try {
      this.dispatch({ type: 'SCORE_BID', playerIdx, score, ts: Date.now() });
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message, errorCode: e.code };
    }
  }

  /**
   * 三打一：庄家选主花色。
   * @param {string} suit 'S'|'H'|'C'|'D'
   * @returns {{ok: boolean, reason?: string, errorCode?: string}}
   */
  chooseTrump(suit) {
    try {
      this.dispatch({ type: 'CHOOSE_TRUMP', playerIdx: this.state.dealerIdx, suit, ts: Date.now() });
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message, errorCode: e.code };
    }
  }

  /**
   * 真人庄家埋底。
   * @param {Array<object>} cards
   * @returns {{ok: boolean, reason?: string, errorCode?: string}}
   */
  bury(cards_) {
    const idx = this.state.dealerIdx;
    const r = validateBury(this.state, idx, cards_);
    if (!r.ok) return r;
    try {
      this.dispatch({ type: 'BURY', playerIdx: idx, cards: cards_, ts: Date.now() });
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message, errorCode: e.code };
    }
  }

  /**
   * 真人出牌。
   * @param {number} playerIdx
   * @param {Array<object>} cards
   * @returns {{ok: boolean, reason?: string, errorCode?: string}}
   */
  play(playerIdx, cards_) {
    const v = validatePlay(this.state, playerIdx, cards_);
    // R14 罚则模式（smallest/penalty_smallest）：甩牌不成立（E102）不拦截——
    // 引擎 doPlay 将只出本次甩牌中被压住的最小单元（+罚分记账）；
    // 其余错误（跨域 E112/张数不符 E106/不在手牌 E105 等）仍直接拒绝
    if (!v.ok && v.errorCode !== 'E102') return v;
    if (!v.ok && v.errorCode === 'E102' && this.state.config.throwPenalty === 'reject') return v;
    try {
      this.dispatch({ type: 'PLAY', playerIdx, cards: cards_, ts: Date.now() });
      // 罚则触达提示：实际出牌与所选不一致（被替换为最小牌）
      const st = this.state;
      if (st.currentTrick && st.currentTrick.plays.length) {
        const last = st.currentTrick.plays[st.currentTrick.plays.length - 1];
        if (last.playerIdx === playerIdx) {
          const chosenIds = cards_.map((c) => c.id).sort().join(',');
          const playedIds = last.cards.map((c) => c.id).sort().join(',');
          if (chosenIds !== playedIds) {
            return {
              ok: true, replaced: true, playedCards: last.cards,
              penaltyPoints: v.meta.penaltyPoints || 0, reason: v.reason
            };
          }
        }
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message, errorCode: e.code };
    }
  }

  /**
   * AI 心跳：推进一个 AI 动作（BIDDING 亮主 / BURYING 埋底 / PLAYING 出牌）。
   * @returns {{acted: boolean, what: string|null}}
   */
  tick() {
    const r = stepAI(this.state, this.ai, this.rng);
    if (r.acted) {
      this.state = r.state;
      this.archive(r.action);
      this.logger.log('AI_' + (r.what || ''), { phase: this.state.phase, turnIdx: this.state.turnIdx });
      // AI 出牌出错、由兜底代出：记下原因，复盘时能查到是哪一手
      if (r.fallback) {
        this.logger.log('AI_PLAY_FALLBACK', { playerIdx: r.action.playerIdx, reason: r.fallback });
      }
    }
    return { acted: r.acted, what: r.what };
  }

  /**
   * 连续 tick 直到轮到真人或阶段推进稳定（BIDDING 全 AI 决策完→BURYING AI 埋完）。
   * 用于界面一次刷新到位（跳过逐个 AI 节奏的调试模式）。
   * @param {number} [maxTicks=32]
   */
  tickUntilHuman(maxTicks) {
    const limit = maxTicks || 32;
    for (let i = 0; i < limit; i++) {
      const before = this.state;
      const r = this.tick();
      if (!r.acted) break;
      // 停止条件：轮到真人出牌 / SCORING / GAME_OVER
      if (this.state.phase === 'SCORING' || this.state.phase === 'GAME_OVER') break;
      if (this.state.phase === 'PLAYING' && this.state.players[this.state.turnIdx].isHuman) break;
      if (this.state.phase === 'BURYING' && this.state.players[this.state.dealerIdx].isHuman) break;
      if (this.state === before && !r.acted) break;
    }
  }

  /**
   * 下一局。
   */
  nextRound() {
    this.dispatch({ type: 'NEXT_ROUND', ts: Date.now() });
    if (this.state.phase === 'INIT_DEAL') {
      this.dispatch({ type: 'DEAL', rng: this.rng });
    }
  }

  /**
   * 当前状态（只读视图）。
   * @returns {object}
   */
  getState() {
    return this.state;
  }

  /**
   * 真人可用亮主选项（UI 渲染）。
   * @param {number} playerIdx
   */
  bidOptions(playerIdx) {
    return aiBidOptions(this.state, playerIdx);
  }

  /**
   * 序列化（断线续玩存档）。
   * @returns {object}
   */
  serialize() {
    const saved = serializeState(this.state);
    if (this.replay) saved.roundReplay = this.replay;
    return saved;
  }

  /**
   * 恢复。
   * @param {object|string} saved
   */
  resume(saved) {
    this.state = deserializeState(saved);
    const replay = this.state.roundReplay;
    delete this.state.roundReplay;
    if (this.saveReplay && this.state.config.gameMode === 'san_da_yi') {
      this.replay = replay || beginReplay(this.state, false);
      this.saveReplay(this.replay);
    }
    this.logger.log('RESUME', { phase: this.state.phase, roundNo: this.state.roundNo });
  }
}

module.exports = { GameService };

});
__def("services/hint", function (exports, __require, module) {
/**
 * services/hint.js —— 出牌提示生成（F-10，P1）：合法集合中选较优组合。
 *
 * 复用 AI 的贪心打分（同一 legalMoves 真值源），取 Top1 作为提示。
 */

'use strict';

const { legalMoves } = __require('engine/validate');
const { createAI } = __require('ai/strategy');

/**
 * 生成提示。
 * @param {object} state GameState
 * @param {number} playerIdx
 * @returns {{cards: Array<object>|null, reason: string}} 提示牌与理由文案
 */
function getHint(state, playerIdx) {
  const moves = legalMoves(state, playerIdx);
  if (moves.length === 0) {
    return { cards: null, reason: '当前无合法出牌' };
  }
  if (moves.length === 1) {
    return { cards: moves[0], reason: '唯一合法选择' };
  }
  const ai = createAI('normal');
  const pick = ai.decidePlay(state, playerIdx, null);
  const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
  return {
    cards: pick,
    reason: isLead ? '建议领出该组合' : '建议跟出该组合'
  };
}

module.exports = { getHint };

});
__def("services/round-replay", function (exports, __require, module) {
// 逐副记录起点和引擎接受的动作。牌 ID 区分两副牌中的同花同点。
'use strict';

const { serializeState } = __require('core/state');

function beginReplay(state, fromDeal) {
  const startedAt = Date.now();
  return {
    version: 1, id: startedAt.toString(36) + '-' + Math.random().toString(36).slice(2),
    startedAt, fromDeal, initial: serializeState(state), actions: [],
    phase: state.phase, settlement: state.lastSettle
  };
}

function recordAction(replay, action, state) {
  const entry = { type: action.type, playerIdx: action.playerIdx };
  if (action.score !== undefined) entry.score = action.score;
  if (action.suit !== undefined) entry.suit = action.suit;
  if (action.cards) entry.cards = action.cards.map(card => card.id);
  if (action.type === 'PLAY') {
    const trick = state.currentTrick || state.completedTricks[state.completedTricks.length - 1];
    const play = trick.plays[trick.plays.length - 1];
    entry.played = play.cards.map(card => card.id);
    if (!state.currentTrick) {
      entry.winnerIdx = trick.winnerIdx;
      entry.points = trick.points;
    }
  }
  replay.actions.push(entry);
  replay.phase = state.phase;
  replay.settlement = state.lastSettle;
}

module.exports = { beginReplay, recordAction };

});
__def("services/stats", function (exports, __require, module) {
/**
 * services/stats.js —— 战绩统计（F-14，P1）：局数/胜率/最快过A 的纯计算 + 积分规则。
 * 纯函数、不碰存储：H5、小程序和云端 sync 接口（h5/functions/api/_lib/stats.js 是本文件的构建副本）共用。
 */

'use strict';

/** 现行积分规则版本：第 2 版（2026-12-28）。记录里的 rewardRule 等于它才算按现行规则算过。 */
const REWARD_RULE = 2;
/**
 * 老局（第 1 版 ±1/±2）没存叫分，重算时的兜底口径（2026-12-28 用户选定 start-bid）：
 *   keep       保留原来的 ±1/±2，只把能定下来的（牌谱、庄家满分）改成精确值
 *   base       只按胜负 ±10，超出/不足叫分的部分不知道，记 0
 *   start-bid  按起叫分 90 估：庄家得分 ≥ 90 视作成庄，否则垮庄
 * 公开牌谱回测（676 局，用本函数逐局换算）：start-bid 逐局算对 465 局，合计 16375 对精确 15165；base 5640；keep 3444。
 */
const REWARD_FALLBACK = 'start-bid';

/**
 * 汇总战绩。
 * @param {Array<object>} records [{roundNo, myTeamWon, passedA, attackPoints, tricksCount, durationMs}]
 * @returns {object} 统计视图
 */
function summarize(records) {
  const list = Array.isArray(records) ? records : [];
  const total = list.length;
  const wins = list.filter((r) => r.myTeamWon).length;
  const passARecords = list.filter((r) => r.passedA);
  const fastestPassA = passARecords.length
    ? Math.min(...passARecords.map((r) => r.roundNo || 0))
    : null;
  const totalTricks = list.reduce((s, r) => s + (r.tricksCount || 0), 0);
  const lastReward = list.slice().reverse().find((r) => Number.isSafeInteger(r.rewardTotal));
  return {
    totalRounds: total,
    wins,
    losses: total - wins,
    winRate: total ? +(wins / total).toFixed(3) : 0,
    passACount: passARecords.length,
    fastestPassA,
    avgTricks: total ? +(totalTricks / total).toFixed(1) : 0,
    // 累计余额随每局记录保存，历史裁剪到200局时也不会丢掉以前的积分。
    rewardPoints: lastReward ? lastReward.rewardTotal : 0
  };
}

/**
 * 追加一局记录（增量）。
 * @param {Array<object>} records
 * @param {object} record
 * @param {number} [cap=200] 上限
 * @returns {Array<object>}
 */
function appendRecord(records, record, cap) {
  const list = (records || []).slice();
  list.push(record);
  const limit = cap || 200;
  if (list.length > limit) list.splice(0, list.length - limit);
  return list;
}

/** 满分 / 零分一局的积分（2026-12-28 用户定：满分 +400、零分 −400，「所以非常重要」）。 */
const SWEEP_POINTS = 400;

/** 庄家本局积分：成庄 +10、垮庄 −10，再加上（庄家得分 − 叫分）；拿满 200 分一律 +400、拿 0 分一律 −400，都与叫分无关。 */
function dealerRewardPoints(dealerPoints, contractScore) {
  if (dealerPoints >= 200) return SWEEP_POINTS;
  if (dealerPoints === 0) return -SWEEP_POINTS;
  return (dealerPoints >= contractScore ? 10 : -10) + (dealerPoints - contractScore);
}

/**
 * 本局积分（与牌面 200 分分开）。庄家成庄 +10、垮庄 −10，再加（庄家得分 − 叫分）：
 * 叫 90 拿 110 → +30，拿 90 → +10，拿 80 → −20；拿满 200 分一律 +400，拿 0 分一律 −400。
 * 闲家与庄家互为相反数。@returns {{points: number, fullScore: boolean, zeroScore: boolean, rule: number}}
 * rule 为 0 表示该局模式不计积分
 */
function rewardForSettlement(settle, playerIdx = 0) {
  if (!settle || settle.mode !== 'san_da_yi') return { points: 0, fullScore: false, zeroScore: false, rule: 0 };
  const dealerPoints = Number(settle.dealerPoints);
  const fullScore = dealerPoints >= 200;
  const zeroScore = dealerPoints === 0;
  const points = dealerRewardPoints(dealerPoints, Number(settle.contractScore));
  return { points: settle.dealerIdx === playerIdx ? points : -points, fullScore, zeroScore, rule: REWARD_RULE };
}

/**
 * 记一局战绩时要存的积分字段。三打一连叫分、庄家得分、庄家座位一起存，以后规则再变能按原局重算
 * （第 1 版没存叫分，老局只能靠牌谱或估）。累计余额 rewardTotal 由调用方按已有记录补。
 */
function rewardRecordFields(settle, playerIdx = 0) {
  const reward = rewardForSettlement(settle, playerIdx);
  const fields = { rewardPoints: reward.points };
  if (reward.rule) {
    Object.assign(fields, {
      rewardRule: reward.rule, rewardBasis: 'exact',
      contractScore: settle.contractScore, dealerPoints: settle.dealerPoints, dealerIdx: settle.dealerIdx
    });
  }
  return fields;
}

/** 老局没存叫分：按兜底口径估。闲家得分反推庄家得分（庄家被罚时偏小），我方胜负定不了身份时按口径假设。 */
function estimatedPoints(record, fallback, assumedBid) {
  if (fallback === 'keep') return Number.isFinite(record.rewardPointsV1) ? record.rewardPointsV1 : record.rewardPoints;
  const won = !!record.myTeamWon;
  const attackPoints = Number(record.attackPoints);
  if (!Number.isFinite(attackPoints)) return record.rewardPoints;
  if (fallback === 'base') return won ? 10 : -10;
  // start-bid：我方胜且按起叫分庄家成庄 → 我是庄家；胜且庄家垮 → 我是闲家；负局同理
  const dealerPoints = Math.max(0, 200 - attackPoints);
  return (won === (dealerPoints >= assumedBid) ? 1 : -1) * dealerRewardPoints(dealerPoints, assumedBid);
}

/**
 * 不用叫分就能定的老局：满分或零分，一律 ±400。第 1 版给这类局记了 rewardMultiplier 2
 * （我方满 200 分获胜、或我方 0 分落败），所以倍数是 2 时我方胜 → +400、我方负 → −400；
 * 没存倍数的记录按闲家得分判：闲家 0 分即庄家拿满，闲家 ≥ 200 即庄家 0 分。
 */
function decidedPoints(record) {
  if (record.rewardMultiplier === 2) return record.myTeamWon ? SWEEP_POINTS : -SWEEP_POINTS;
  const attackPoints = Number(record.attackPoints);
  if (!Number.isFinite(attackPoints) || (attackPoints > 0 && attackPoints < 200)) return null;
  return record.myTeamWon ? SWEEP_POINTS : -SWEEP_POINTS;
}

/**
 * 把战绩记录统一到现行积分规则（不改入参）：
 *   · 带叫分的（新客户端记的）→ 按规则重算，应与记下时一致；
 *   · 没叫分的老局 → 先用 extra（同局号的牌谱结算）补成精确值；满分 / 零分的不用叫分，直接定 ±400；
 *     其余按 fallback 估，原积分留在 rewardPointsV1；
 *   · 2026-11-14 前没记过积分的局、升级模式的局（积分为 0）→ 原样。
 * 可重复执行：估过的局换口径再跑一遍即可，已补成精确值的不会再动。
 * @param {Array<object>} records
 * @param {{extra?: Object<string, object>, fallback?: string, assumedBid?: number}} [options]
 *   extra: 局号 → {contractScore, dealerPoints, dealerIdx}
 * @returns {{records: Array<object>, changed: boolean, unknown: Array<string>}} unknown = 这一轮过后还得去牌谱里找叫分的局号
 */
function migrateRewardRecords(records, options) {
  const o = options || {};
  const extra = o.extra || {};
  const fallback = o.fallback || REWARD_FALLBACK;
  const assumedBid = o.assumedBid || 90;
  if (!Array.isArray(records)) return { records, changed: false, unknown: [] };
  const out = records.slice();
  const unknown = [];
  let changed = false;
  let total = 0;
  records.forEach((record, i) => {
    if (!record || typeof record !== 'object' || !Number.isFinite(record.rewardPoints)) return;
    let next = record;
    if (record.rewardPoints !== 0 && !Number.isFinite(record.contractScore)) {
      const found = extra[record.settleId];
      if (found && Number.isFinite(found.contractScore) && Number.isFinite(found.dealerPoints)
        && Number.isInteger(found.dealerIdx) && found.dealerIdx >= 0 && found.dealerIdx <= 3) {
        // 原积分只在兜底时有用：补成精确值就去掉；版本字段先删后加，字段顺序与新客户端直接记的一致
        next = Object.assign({}, record);
        delete next.rewardPointsV1;
        delete next.rewardRule;
        delete next.rewardBasis;
        Object.assign(next, {
          contractScore: found.contractScore, dealerPoints: found.dealerPoints, dealerIdx: found.dealerIdx,
          rewardRule: REWARD_RULE, rewardBasis: 'replay'
        });
      } else if (record.rewardRule !== REWARD_RULE || (record.rewardBasis !== fallback && record.rewardBasis !== 'decided')) {
        const decided = decidedPoints(record);
        next = Object.assign({}, record, decided === null ? {
          rewardPointsV1: Number.isFinite(record.rewardPointsV1) ? record.rewardPointsV1 : record.rewardPoints,
          rewardPoints: estimatedPoints(record, fallback, assumedBid),
          rewardRule: REWARD_RULE, rewardBasis: fallback
        } : { rewardPoints: decided, rewardRule: REWARD_RULE, rewardBasis: 'decided' });
      }
    }
    if (next !== record && Number.isFinite(next.contractScore)) {
      next.rewardPoints = rewardForSettlement(Object.assign({ mode: 'san_da_yi' }, next), 0).points;
    }
    if (next.rewardRule === REWARD_RULE && next.rewardBasis === fallback && !Number.isFinite(next.contractScore)) unknown.push(next.settleId);
    total += next.rewardPoints;
    if (next.rewardTotal !== total) next = Object.assign({}, next, { rewardTotal: total });
    if (next !== record) {
      out[i] = next;
      changed = true;
    }
  });
  return { records: changed ? out : records, changed, unknown };
}

module.exports = {
  summarize, appendRecord, rewardForSettlement, rewardRecordFields, migrateRewardRecords,
  dealerRewardPoints, REWARD_RULE, REWARD_FALLBACK, SWEEP_POINTS
};

});
__def("utils/cloud", function (exports, __require, module) {
/**
 * utils/cloud.js —— 小程序端云端账号与档案同步（与 h5/js/cloud.js 同协议）。
 *
 * 登录链：wx.login code → /api/auth/wx（需后台配 WX_APPID/WX_SECRET）→ 失败降级游客建档。
 * 档案同步搬 wx storage 原始字符串（与 H5 localStorage 同键同值，两端账号绑定后战绩互通）。
 * 一切网络失败静默：云端不可用 = 单机，游戏不受影响。
 *
 * 注意：CLOUD_BASE 指向 Cloudflare Pages（未备案域名）。微信开发者工具里勾选
 * "不校验合法域名"即可调试；正式发布需在小程序后台配 request 合法域名（要备案域名）。
 */

'use strict';

/** 云端 API 基址（Cloudflare Pages，与 h5/js/cloud.js 同一后端）。 */
var CLOUD_BASE = 'https://sandayi.pages.dev';

var LS_TOKEN = 'cloud:token';
var LS_USER = 'cloud:user';
var LS_LOCAL_AT = 'cloud:localAt';
/** 参与云同步的存档键（与 h5/js/cloud.js SYNC_KEYS 完全一致，值互通）。 */
var SYNC_KEYS = ['tractor:stats', 'tractor:settings', 'tractor:ruleOverrides', 'tractor:maxBids'];

var listeners = { state: [], sync: [] };
var user = null;
var token = null;
var pushTimer = null;
var pushing = false;
var pushPending = false;
var pushPromise = null;
var pushingPayload = null;
var inited = false;

/* ---------- wx storage 薄封装（惰性取 global wx，Node 测试可注入） ---------- */
function W() { return typeof wx !== 'undefined' ? wx : null; }
function lsGet(k) { try { var w = W(); return w ? w.getStorageSync(k) : null; } catch (e) { return null; } }
function lsSet(k, v) { try { var w = W(); if (w) w.setStorageSync(k, v); } catch (e) { /* 满/异常静默 */ } }
function lsDel(k) { try { var w = W(); if (w) w.removeStorageSync(k); } catch (e) { /* 忽略 */ } }

function emit(evt) {
  (listeners[evt] || []).forEach(function (fn) {
    try { fn(); } catch (e) { /* UI 回调异常不进云层 */ }
  });
}

function setState(u, t) {
  user = u;
  token = t || null;
  if (u) lsSet(LS_USER, JSON.stringify(u)); else lsDel(LS_USER);
  if (t) lsSet(LS_TOKEN, t); else lsDel(LS_TOKEN);
  emit('state');
}

/* ---------- 档案打包/落地（原始字符串，零解析） ---------- */
function collectData() {
  var data = {};
  SYNC_KEYS.forEach(function (k) {
    var v = lsGet(k);
    if (v !== null && v !== undefined && v !== '') data[k] = v;
  });
  return data;
}

function applyData(data) {
  if (!data) return;
  SYNC_KEYS.forEach(function (k) {
    if (Object.prototype.hasOwnProperty.call(data, k)) {
      if (k === 'tractor:maxBids') mergeMaxBids(data[k]);
      else lsSet(k, data[k]);
    }
  });
}

function mergeMaxBids(value) {
  var n = Number(value);
  if (isFinite(n) && n > (Number(lsGet('tractor:maxBids')) || 0)) lsSet('tractor:maxBids', String(Math.floor(n)));
}

function localAt() { return Number(lsGet(LS_LOCAL_AT)) || 0; }

/** 战绩汇总（排行榜数据源：满分坐庄次数为主，局数为辅）。 */
function summarize() {
  try {
    var stats = __require('services/stats');
    var storage = __require('storage/adapter');
    var keys = __require('storage/keys');
    var records = storage.get(keys.STORAGE_KEYS.STATS) || [];
    var s = stats.summarize(records);
    return {
      rounds: s.totalRounds, wins: s.wins, losses: s.losses,
      maxBids: Number(lsGet('tractor:maxBids')) || 0
    };
  } catch (e) { return null; }
}

/* ---------- 请求（wx.request → Promise） ---------- */
function request(method, path, body, useAuth) {
  return new Promise(function (resolve, reject) {
    var w = W();
    if (!w || !w.request) { reject(new Error('no wx.request')); return; }
    var header = { 'Content-Type': 'application/json' };
    if (useAuth && token) header.Authorization = 'Bearer ' + token;
    w.request({
      url: CLOUD_BASE + '/api/' + path,
      method: method,
      header: header,
      data: body || undefined,
      success: function (res) {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.data);
        else { var e = new Error('http ' + res.statusCode); e.status = res.statusCode; reject(e); }
      },
      fail: reject
    });
  });
}

/* ---------- 登录链 ---------- */
/** 微信登录：wx.login 拿 code 换 openid 建档；不可用（501/网络/未配域名）降级游客。 */
function loginWx() {
  return new Promise(function (resolve, reject) {
    var w = W();
    if (!w || !w.login) { reject(new Error('no wx.login')); return; }
    w.login({
      success: function (res) { (res && res.code) ? resolve(res.code) : reject(new Error('no code')); },
      fail: reject
    });
  }).then(function (code) {
    return request('POST', 'auth/wx', { code: code }, false);
  }).catch(function (e) {
    return request('POST', 'auth/guest', {}, false); // 降级：openid 通道没开也能玩+同步
  });
}

/* ---------- 同步核心（与 h5 版同构） ---------- */
function mergeRemote(save) {
  if (!save || !save.data) {
    if (collectData() && localAt()) schedulePush();
    return;
  }
  if (save.updatedAt > localAt()) {
    applyData(save.data);
    lsSet(LS_LOCAL_AT, String(save.updatedAt));
    emit('sync');
  } else {
    schedulePush();
  }
}

function schedulePush() {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(push, 2500);
}

var scanRounds = 0;

/** 云端还在分批翻牌谱给老局找叫分：稍后再同步一次把它推完。有轮数上限，后端异常时不会死循环。 */
function continueScan(pending) {
  scanRounds = pending ? scanRounds + 1 : 0;
  if (pending && scanRounds <= 150) setTimeout(function () { if (token) flush(); }, 300);
}

/**
 * 云端把战绩换到现行积分规则（或用牌谱补了叫分）后回传的 tractor:stats。
 * 只在这期间本地没动过时采纳——请求在途时可能又记了一局，那局的记录不能被盖掉。
 */
function adoptStats(r, sent) {
  if (!r || typeof r.stats !== 'string' || r.stats === sent || lsGet('tractor:stats') !== sent) return;
  lsSet('tractor:stats', r.stats);
  emit('sync');
}

function push() {
  if (!token) return Promise.resolve();
  var body = { save: { updatedAt: localAt() || Date.now(), data: collectData() }, lb: summarize() };
  var sentStats = body.save.data['tractor:stats'];
  var payload = JSON.stringify(body);
  if (pushing) { if (payload !== pushingPayload) pushPending = true; return pushPromise; }
  if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
  pushing = true;
  pushingPayload = payload;
  pushPromise = request('PUT', 'sync', body, true).then(function (r) {
    mergeMaxBids(r && r.maxBids);
    if (r && r.kept === 'server') return pull().then(function () { return r; });
    adoptStats(r, sentStats);
    continueScan(r && r.scanPending);
    return r;
  }).catch(function (e) {
    if (e && e.status === 401) reLogin();
  }).then(function (r) {
    pushing = false;
    pushPromise = null;
    pushingPayload = null;
    if (pushPending) { pushPending = false; return push(); }
    return r;
  });
  return pushPromise;
}

function flush() {
  if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
  return push();
}

function confirmedLeaderboard(list, row) {
  list = Array.isArray(list) ? list.slice() : [];
  if (!row || !user || row.uid !== user.uid) return list;
  var i = list.findIndex(function (r) { return r && r.uid === row.uid; });
  if (i < 0) list.push(row);
  else if (Number(row.maxBids) >= Number(list[i].maxBids)) list[i] = row;
  list.sort(function (a, b) { return (b.maxBids - a.maxBids) || (b.rounds - a.rounds); });
  return list.slice(0, 100);
}

function pull() {
  return request('GET', 'sync', undefined, true)
    .then(function (r) {
      mergeRemote(r.save);
      continueScan(r && r.scanPending);
    })
    .catch(function (e) { if (e && e.status === 401) reLogin(); });
}

/** 登录态失效/无：微信登录优先，降级游客；本地数据随后自动推上去。 */
function reLogin() {
  return loginWx().then(function (r) {
    setState(r.user, r.token);
    schedulePush();
  }).catch(function (e) { /* 离线：保持现状，下次再试 */ });
}

/* ---------- 对外 API（与 h5/js/cloud.js 同面） ---------- */
module.exports = {
  /** 启动（app.js onLaunch 调一次）：恢复登录态并拉取合并。onSync 在远端档案落地后回调。 */
  init: function (opts) {
    if (inited) return;
    inited = true;
    if (opts && opts.onSync) listeners.sync.push(opts.onSync);
    token = lsGet(LS_TOKEN) || null;
    try { user = JSON.parse(lsGet(LS_USER) || 'null'); } catch (e) { user = null; }
    if (token && user) {
      emit('state'); // 恢复登录态要立刻通知 UI：首次渲染先于 init 跑时，状态行还停在"未连接"
      pull();
    } else {
      setState(null, null);
      reLogin();
    }
  },

  state: function () {
    if (!user) return 'off';
    return user.isGuest ? 'guest' : 'user';
  },
  nick: function () { return user ? user.nick : ''; },
  name: function () { return (user && user.name) || ''; },
  uid: function () { return (user && user.uid) || ''; },

  /** 本地数据有变（战绩/设置/房规写入后调）：更新时间戳 + 防抖推送。 */
  notifyLocal: function () {
    lsSet(LS_LOCAL_AT, String(Date.now()));
    if (token) schedulePush();
  },

  /** 立即推送（onHide 等收尾时机）。 */
  flush: flush,

  /** 游客升级为正式账号（uid 不变，战绩不丢；可与 H5 绑同名账号互通）。 */
  bind: function (name, pass) {
    return request('POST', 'auth/bind', { username: name, password: pass }, true)
      .then(function (r) { setState(r.user, token); return r.user; });
  },

  /** 登录已有账号（换设备找回）。 */
  login: function (name, pass) {
    return request('POST', 'auth/login', { username: name, password: pass }, false)
      .then(function (r) {
        setState(r.user, r.token);
        return mergeRemote(r.save);
      });
  },

  /** 拉排行榜（满分庄家榜，公开接口）。 */
  leaderboard: function () {
    return flush().then(function (ack) {
      return request('GET', 'leaderboard', undefined, false)
        .then(function (r) { return confirmedLeaderboard(r && r.list, ack && ack.leaderboardRow); });
    });
  },

  on: function (evt, fn) { if (listeners[evt]) listeners[evt].push(fn); },

  /** 测试专用：换 API 基址 / 重置模块态。 */
  _test: {
    setBase: function (b) { CLOUD_BASE = b; },
    reset: function () {
      inited = false; user = null; token = null; scanRounds = 0;
      pushing = false; pushPending = false; pushPromise = null; pushingPayload = null;
      if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    }
  }
};

});
__def("utils/format", function (exports, __require, module) {
/**
 * utils/format.js —— 展示格式化（纯函数，无 wx.*）。
 *
 * 状态栏 / 结算页 / 规则速查页的文案拼装集中在此，UI 层不得散落规则数值
 * （数值一律取自 RuleConfig 快照）。
 */

'use strict';

const { SUIT_SYMBOLS } = __require('engine/card');

/** 方位中文名（players 下标 0..3 = S,E,N,W）；三打一模式北家是对手非队友 */
const SEAT_NAMES = ['南(你)', '东', '北(队友)', '西'];
const SEAT_NAMES_SDY = ['南(你)', '东', '北', '西'];

/**
 * 方位名。
 * @param {number|string} seatOrIdx
 * @param {string} [gameMode] 'shengji'（默认）| 'san_da_yi'
 * @returns {string}
 */
function seatName(seatOrIdx, gameMode) {
  const names = gameMode === 'san_da_yi' ? SEAT_NAMES_SDY : SEAT_NAMES;
  if (typeof seatOrIdx === 'number') return names[seatOrIdx] || String(seatOrIdx);
  const idx = { S: 0, E: 1, N: 2, W: 3 }[seatOrIdx];
  return idx !== undefined ? names[idx] : String(seatOrIdx);
}

/**
 * 花色符号。
 * @param {string} suit
 * @returns {string}
 */
function suitSymbol(suit) {
  return SUIT_SYMBOLS[suit] || '?';
}

/**
 * 主牌标签：如 '♥(打5)' / '无主(打A)'。
 * @param {object} trumpInfo
 * @returns {string}
 */
function trumpLabel(trumpInfo) {
  if (!trumpInfo) return '定主中…';
  const lv = `打${trumpInfo.levelRank}`;
  if (trumpInfo.isNoTrump) return `无主(${lv})`;
  return `${SUIT_SYMBOLS[trumpInfo.trumpSuit]}(${lv})`;
}

/**
 * 阵营名。
 * @param {number} team 0=我方 1=敌方
 * @returns {string}
 */
function teamName(team) {
  return team === 0 ? '我方' : '敌方';
}

/**
 * 牌型名。
 * @param {string} type single|pair|tractor|throw
 * @returns {string}
 */
function comboTypeName(type) {
  return { single: '单张', pair: '对子', tractor: '拖拉机', throw: '甩牌' }[type] || type;
}

/**
 * 亮主类型名。
 * @param {string} type single_rank|pair_rank|joker_pair|single_joker
 * @returns {string}
 */
function bidTypeName(type) {
  return {
    single_rank: '亮级牌',
    pair_rank: '对级牌反主',
    joker_pair: '对王反主(无主)',
    single_joker: '单王反主(无主)'
  }[type] || type;
}

/**
 * 结算横幅文案。
 * @param {object} settle SettleResult
 * @param {number} dealerTeam 庄家方阵营
 * @param {object} cfg
 * @returns {string} 如「我方守住！升 2 级」/「敌方上台！升 1 级」
 */
function settleBanner(settle, dealerTeam, cfg) {
  if (!settle) return '';
  // 三打一：庄家 vs 合同分
  if (cfg.gameMode === 'san_da_yi' || settle.mode === 'san_da_yi') {
    const dealerWon = settle.winnerTeam === 'dealer';
    const head = dealerWon ? '庄家达成！' : '三家防守成功！';
    const score = `庄家 ${settle.dealerPoints} / 合同 ${settle.contractScore} 分`;
    const pen = settle.penaltyPoints && (settle.penaltyPoints.dealer || settle.penaltyPoints.attackers)
      ? ` · 罚分 庄${settle.penaltyPoints.dealer}/攻${settle.penaltyPoints.attackers}` : '';
    return `${head} · ${score}${pen}`;
  }
  const winner = settle.winnerTeam;
  const isDefenseWin = winner === dealerTeam;
  const head = isDefenseWin ? `${teamName(dealerTeam)}守住！` : `${teamName(winner)}上台！`;
  const levels = settle.passedA ? '过A！' : `升 ${settle.levelsGained} 级`;
  const score = `攻方得分 ${settle.attackPoints}/${cfg.pointsToTake}`;
  return `${head}${levels} · ${score}`;
}

/**
 * 升级幅度表文案（规则速查页用，由配置动态渲染，验收标准 2）。
 * @param {object} cfg
 * @returns {Array<{range: string, result: string, levels: string}>}
 */
function levelUpTableText(cfg) {
  const P = cfg.pointsPerLevel;
  const T = cfg.pointsToTake;
  const rows = [
    { range: '0 分（大光）', result: '庄家方升', levels: `${2 + cfg.cleanSweepBonusLevels} 级` },
    { range: `1 ~ ${P - 1} 分（小光）`, result: '庄家方升', levels: '2 级' },
    { range: `${P} ~ ${T - 1} 分`, result: '庄家方升', levels: '1 级' }
  ];
  for (let s = T, n = 1; s < T + 5 * P; s += P, n++) {
    rows.push({ range: `${s} ~ ${s + P - 1} 分`, result: '攻方上台，升', levels: `${n} 级` });
  }
  return rows;
}

/**
 * 过 A 条件文案。
 * @param {object} cfg
 * @returns {string}
 */
function passAText(cfg) {
  return {
    small_light: `当庄打A时需让对方得分 < ${cfg.pointsPerLevel} 分（小光）方可过A`,
    win: '当庄打A时赢局即可过A',
    big_light: '当庄打A时需让对方 0 分（大光）方可过A'
  }[cfg.passACondition] || cfg.passACondition;
}

module.exports = {
  SEAT_NAMES,
  seatName,
  suitSymbol,
  trumpLabel,
  teamName,
  comboTypeName,
  bidTypeName,
  settleBanner,
  levelUpTableText,
  passAText
};

});
__def("utils/random", function (exports, __require, module) {
/**
 * utils/random.js —— 随机源（mulberry32 种子随机，§8.7）。
 *
 * 所有随机（洗牌 / 翻底定主 / AI 扰动）必须走注入的 rng：
 *   测试注入固定种子可复现；线上默认 Math.random。
 */

'use strict';

/**
 * 创建可复现随机源。
 * @param {number} [seed] 种子（缺省用 Math.random 派生）
 * @returns {{seed: number, next: function(): number, int: function(number): number,
 *           range: function(number, number): number, pick: function(Array): *,
 *           shuffle: function(Array): Array}}
 */
function createRng(seed) {
  let s = (seed === undefined || seed === null)
    ? (Math.floor(Math.random() * 0xffffffff) >>> 0)
    : (seed >>> 0);
  const api = {
    seed: s,
    /** [0,1) 均匀随机 */
    next() {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    /** [0, n) 整数 */
    int(n) {
      return Math.floor(api.next() * n);
    },
    /** [min, max] 闭区间整数 */
    range(min, max) {
      return min + Math.floor(api.next() * (max - min + 1));
    },
    /** 数组随机取一 */
    pick(arr) {
      return arr[Math.floor(api.next() * arr.length)];
    },
    /** Fisher-Yates 洗牌（返回新数组） */
    shuffle(arr) {
      const a = arr.slice();
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(api.next() * (i + 1));
        const t = a[i];
        a[i] = a[j];
        a[j] = t;
      }
      return a;
    }
  };
  return api;
}

module.exports = { createRng };

});
__def("storage/adapter", function (exports, __require, module) {
/**
 * storage/adapter.js —— wx 同步存储封装（项目内唯一允许 wx.setStorageSync 的模块）。
 *
 * Node 环境直跑时自动降级为内存 Map（tests 可注入），小程序环境走 wx.*。
 * 版本迁移钩子：migrate(json) 按 SCHEMA_VERSION 升级旧存档。
 */

'use strict';

const { SCHEMA_VERSION } = __require('storage/keys');

/** Node/测试环境的内存后备存储 */
const memoryStore = new Map();

/**
 * 当前是否小程序环境（判断 wx 同步存储可用）。
 * @returns {boolean}
 */
function hasWX() {
  return typeof wx !== 'undefined' && !!wx.setStorageSync;
}

/**
 * 原始取值。
 * @param {string} key
 * @returns {any}
 */
function rawGet(key) {
  if (hasWX()) {
    try {
      const v = wx.getStorageSync(key);
      return v === '' ? null : v;
    } catch (e) {
      return null;
    }
  }
  return memoryStore.has(key) ? memoryStore.get(key) : null;
}

/**
 * 原始设值。
 * @param {string} key
 * @param {any} value
 */
function rawSet(key, value) {
  if (hasWX()) {
    try {
      wx.setStorageSync(key, value);
    } catch (e) {
      // 存储满等异常静默（对局继续，仅断线续玩失效）
    }
    return;
  }
  memoryStore.set(key, value);
}

/**
 * 原始删除。
 * @param {string} key
 */
function rawRemove(key) {
  if (hasWX()) {
    try {
      wx.removeStorageSync(key);
    } catch (e) { /* 忽略 */ }
    return;
  }
  memoryStore.delete(key);
}

/**
 * JSON 读取 + 版本迁移。
 * @param {string} key
 * @returns {any|null}
 */
function getJSON(key) {
  const raw = rawGet(key);
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return raw; // 兼容直接存对象
  try {
    const json = JSON.parse(raw);
    return migrate(json);
  } catch (e) {
    return null;
  }
}

/**
 * JSON 写入（附带结构版本）。
 * @param {string} key
 * @param {any} value
 */
function setJSON(key, value) {
  const payload = value && typeof value === 'object' && !Array.isArray(value)
    ? Object.assign({ __schemaVersion: SCHEMA_VERSION }, value)
    : value;
  rawSet(key, JSON.stringify(payload));
}

/**
 * 删除键。
 * @param {string} key
 */
function remove(key) {
  rawRemove(key);
}

/**
 * 存档版本迁移（SCHEMA_VERSION 升级时在此追加迁移步骤）。
 * @param {object} json
 * @returns {object|null} 版本过新无法降级时返回 null（由上层提示 E301）
 */
function migrate(json) {
  if (!json || typeof json !== 'object') return null;
  const v = json.__schemaVersion || 0;
  if (v > SCHEMA_VERSION) return null; // 存档来自更新版本，拒绝加载
  // v0 → v1：无结构变化（首版）
  return json;
}

module.exports = {
  get: getJSON,
  set: setJSON,
  remove,
  migrate,
  _memoryStore: memoryStore // 测试专用
};

});
__def("storage/keys", function (exports, __require, module) {
/**
 * storage/keys.js —— 存储键常量 + 序列化版本号（断线续玩恢复兼容，§8.8）。
 */

'use strict';

/** 当前 GameState 序列化结构版本（字段结构变化时 +1 并在 adapter 写迁移） */
const SCHEMA_VERSION = 1;

/** 存储键 */
const STORAGE_KEYS = {
  /** 进行中对局（GameState 序列化 JSON） */
  CURRENT_GAME: 'tractor:currentGame',
  /** 本地规则覆盖（房规） */
  RULE_OVERRIDES: 'tractor:ruleOverrides',
  /** 战绩统计 */
  STATS: 'tractor:stats',
  /** 设置（音效/动画/出牌方式） */
  SETTINGS: 'tractor:settings'
};

module.exports = { SCHEMA_VERSION, STORAGE_KEYS };

});
__def("match3/engine", function (exports, __require, module) {
'use strict';

const SIZE = 8;
const TYPES = 6;
const FRUITS = ['🍎', '🍊', '🍋', '🍇', '🫐', '🥝'];
const NAMES = ['苹果', '橙子', '柠檬', '葡萄', '蓝莓', '猕猴桃'];
const LEVELS = Array.from({ length: 12 }, (_, i) => Object.freeze({
  level: i + 1, target: 900 + i * 250, moves: 30 - Math.floor(i / 3) * 2
}));

function adjacent(a, b) {
  return Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b >= 0
    && a < SIZE * SIZE && b < SIZE * SIZE
    && Math.abs(Math.floor(a / SIZE) - Math.floor(b / SIZE)) + Math.abs(a % SIZE - b % SIZE) === 1;
}

function findMatches(board) {
  const matched = new Set();
  for (let axis = 0; axis < 2; axis++) {
    for (let line = 0; line < SIZE; line++) {
      const at = (p) => axis === 0 ? line * SIZE + p : p * SIZE + line;
      let start = 0;
      while (start < SIZE) {
        let end = start + 1;
        const fruit = board[at(start)];
        while (end < SIZE && board[at(end)] === fruit) end++;
        if (fruit !== null && fruit !== undefined && end - start >= 3) {
          for (let p = start; p < end; p++) matched.add(at(p));
        }
        start = end;
      }
    }
  }
  return Array.from(matched).sort((a, b) => a - b);
}

function swapped(board, a, b) {
  const next = board.slice();
  [next[a], next[b]] = [next[b], next[a]];
  return next;
}

function findMove(board) {
  for (let a = 0; a < board.length; a++) {
    for (const b of [a + 1, a + SIZE]) {
      if (!adjacent(a, b) || board[a] === board[b]) continue;
      const hits = findMatches(swapped(board, a, b));
      if (hits.includes(a) || hits.includes(b)) return [a, b];
    }
  }
  return null;
}

function pick(n, rng) {
  const value = rng();
  return Number.isFinite(value) ? Math.min(n - 1, Math.max(0, Math.floor(value * n))) : 0;
}

function createBoard(rng = Math.random) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const board = [];
    for (let i = 0; i < SIZE * SIZE; i++) {
      const options = [];
      for (let fruit = 0; fruit < TYPES; fruit++) {
        if (i % SIZE >= 2 && board[i - 1] === fruit && board[i - 2] === fruit) continue;
        if (i >= SIZE * 2 && board[i - SIZE] === fruit && board[i - SIZE * 2] === fruit) continue;
        options.push(fruit);
      }
      board.push(options[pick(options.length, rng)]);
    }
    if (findMove(board)) return board;
  }
  // Bounded fallback also works with a constant/broken random source.
  const board = Array.from({ length: SIZE * SIZE }, (_, i) => (Math.floor(i / SIZE) * 2 + i % SIZE) % TYPES);
  board[0] = 0; board[1] = 1; board[2] = 0; board[9] = 0;
  return board;
}

function shuffleBoard(board, rng = Math.random) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const next = board.slice();
    for (let i = next.length - 1; i > 0; i--) {
      const j = pick(i + 1, rng);
      [next[i], next[j]] = [next[j], next[i]];
    }
    if (!findMatches(next).length && findMove(next)) return next;
  }
  return createBoard(rng);
}

function collapse(board, matched, rng = Math.random) {
  const next = board.slice();
  const removed = new Set(matched);
  for (let col = 0; col < SIZE; col++) {
    let write = SIZE - 1;
    for (let row = SIZE - 1; row >= 0; row--) {
      const i = row * SIZE + col;
      if (!removed.has(i)) next[write-- * SIZE + col] = board[i];
    }
    while (write >= 0) next[write-- * SIZE + col] = pick(TYPES, rng);
  }
  return next;
}

// Destination -> source index, including virtual rows above the board for new fruit.
function fallSources(matched) {
  const sources = Array(64);
  const removed = new Set(matched);
  for (let col = 0; col < SIZE; col++) {
    let write = SIZE - 1;
    for (let row = SIZE - 1; row >= 0; row--) {
      if (!removed.has(row * SIZE + col)) sources[write-- * SIZE + col] = row * SIZE + col;
    }
    const count = write + 1;
    while (write >= 0) { sources[write * SIZE + col] = (write - count) * SIZE + col; write--; }
  }
  return sources;
}

function createGame(level = 1, rng = Math.random) {
  const config = LEVELS[level - 1];
  if (!config) throw new RangeError('未知关卡');
  return { level, board: createBoard(rng), score: 0, moves: config.moves, status: 'playing' };
}

function trySwap(state, a, b, rng = Math.random) {
  if (state.status !== 'playing' || !adjacent(a, b)) return { accepted: false, state, frames: [] };
  let board = swapped(state.board, a, b);
  let matched = findMatches(board);
  if (!matched.includes(a) && !matched.includes(b)) return { accepted: false, state, frames: [] };
  let score = state.score;
  const frames = [];
  while (matched.length && frames.length < 40) {
    const combo = frames.length + 1;
    const gained = matched.length * 10 * Math.min(combo, 5);
    score += gained;
    const after = collapse(board, matched, rng);
    frames.push({ board, matched, after, sources: fallSources(matched), gained, combo, score });
    board = after;
    matched = findMatches(board);
  }
  const reshuffled = matched.length > 0 || !findMove(board);
  if (reshuffled) board = matched.length ? createBoard(rng) : shuffleBoard(board, rng);
  const moves = state.moves - 1;
  const status = score >= LEVELS[state.level - 1].target ? 'won' : moves === 0 ? 'lost' : 'playing';
  return { accepted: true, frames, reshuffled, state: { level: state.level, board, score, moves, status } };
}

function restoreGame(value, rng = Math.random) {
  if (!value || !Number.isInteger(value.level) || !LEVELS[value.level - 1]
    || !Array.isArray(value.board) || value.board.length !== SIZE * SIZE
    || !value.board.every((v) => Number.isInteger(v) && v >= 0 && v < TYPES)
    || !Number.isSafeInteger(value.score) || value.score < 0
    || !Number.isInteger(value.moves) || value.moves < 0 || value.moves > LEVELS[value.level - 1].moves
    || findMatches(value.board).length) return null;
  const state = { level: value.level, board: value.board.slice(), score: value.score, moves: value.moves };
  state.status = state.score >= LEVELS[state.level - 1].target ? 'won' : state.moves === 0 ? 'lost' : 'playing';
  if (state.status === 'playing' && !findMove(state.board)) state.board = shuffleBoard(state.board, rng);
  return state;
}

module.exports = { SIZE, TYPES, FRUITS, NAMES, LEVELS, adjacent, findMatches, findMove, createBoard, shuffleBoard, collapse, fallSources, createGame, trySwap, restoreGame };

});
__def("match3/session", function (exports, __require, module) {
'use strict';

const Engine = __require('match3/engine');
const KEY = 'match3:progress:v1';

class Match3Session {
  constructor(storage, rng = Math.random) {
    this.storage = storage;
    this.rng = rng;
    let saved;
    try { saved = storage.get(KEY); } catch (e) { /* Offline storage is optional. */ }
    saved = saved && saved.version === 1 ? saved : {};
    this.best = {};
    for (const config of Engine.LEVELS) {
      const score = saved.best && saved.best[config.level];
      if (Number.isSafeInteger(score) && score >= 0) this.best[config.level] = score;
    }
    this.highest = 1;
    while (this.highest < Engine.LEVELS.length && this.best[this.highest] >= Engine.LEVELS[this.highest - 1].target) this.highest++;
    const restored = Engine.restoreGame(saved.current, rng);
    this.state = restored && restored.level <= this.highest ? restored : Engine.createGame(this.highest, rng);
    this.save();
  }

  save() {
    this.best[this.state.level] = Math.max(this.best[this.state.level] || 0, this.state.score);
    if (this.state.status === 'won') this.highest = Math.max(this.highest, Math.min(Engine.LEVELS.length, this.state.level + 1));
    try { this.storage.set(KEY, { version: 1, current: this.state, best: this.best }); } catch (e) { /* Keep playing if quota is exhausted. */ }
  }

  move(a, b) {
    const result = Engine.trySwap(this.state, a, b, this.rng);
    if (result.accepted) { this.state = result.state; this.save(); }
    return result;
  }

  restart() { this.state = Engine.createGame(this.state.level, this.rng); this.save(); }

  next() {
    if (this.state.status !== 'won' || this.state.level >= Engine.LEVELS.length) return false;
    this.state = Engine.createGame(this.state.level + 1, this.rng);
    this.save();
    return true;
  }
}

module.exports = { Match3Session, KEY };

});
__def("popstar/engine", function (exports, __require, module) {
'use strict';
const SIZE = 10, TYPES = 5;
const NAMES = ['红色', '金色', '绿色', '蓝色', '紫色'];
const target = (level) => 1000 + (level - 1) * 2000;
function group(board, index) {
  if (!Number.isInteger(index) || index < 0 || index >= 100 || board[index] === null) return [];
  const color = board[index], seen = new Set([index]), queue = [index];
  for (let p = 0; p < queue.length; p++) {
    const i = queue[p];
    for (const j of [i - 10, i + 10, ...(i % 10 > 0 ? [i - 1] : []), ...(i % 10 < 9 ? [i + 1] : [])]) {
      if (j >= 0 && j < 100 && board[j] === color && !seen.has(j)) { seen.add(j); queue.push(j); }
    }
  }
  return queue;
}
function hint(board) {
  const visited = new Set(); let best = [];
  for (let i = 0; i < 100; i++) {
    if (board[i] === null || visited.has(i)) continue;
    const found = group(board, i); found.forEach((j) => visited.add(j));
    if (found.length >= 2 && found.length > best.length) best = found;
  }
  return best;
}
function compact(board, removed) {
  const gone = new Set(removed), next = Array(100).fill(null), sources = Array(100).fill(null);
  let writeCol = 0;
  for (let col = 0; col < 10; col++) {
    const survivors = [];
    for (let row = 9; row >= 0; row--) {
      const i = row * 10 + col;
      if (board[i] !== null && !gone.has(i)) survivors.push(i);
    }
    if (!survivors.length) continue;
    survivors.forEach((from, n) => { const to = (9 - n) * 10 + writeCol; next[to] = board[from]; sources[to] = from; });
    writeCol++;
  }
  return { board: next, sources };
}
function createGame(level = 1, score = 0, rng = Math.random) {
  const board = Array.from({ length: 100 }, () => Math.min(4, Math.max(0, Math.floor((rng() || 0) * 5))));
  if (!hint(board).length) board[1] = board[0];
  return { level, score, startScore: score, board, bonus: 0, status: 'playing' };
}
function remove(state, index) {
  const matched = group(state.board, index);
  if (state.status !== 'playing' || matched.length < 2) return { accepted: false, state };
  const packed = compact(state.board, matched);
  const gained = 5 * matched.length * matched.length;
  const remaining = packed.board.filter((v) => v !== null).length;
  const ended = !hint(packed.board).length;
  const bonus = ended ? Math.max(0, 2000 - 20 * remaining * remaining) : 0;
  const score = state.score + gained + bonus;
  return { accepted: true, matched, sources: packed.sources, gained, remaining,
    state: { ...state, board: packed.board, score, bonus, status: ended ? (score >= target(state.level) ? 'won' : 'lost') : 'playing' } };
}
function restore(value) {
  if (!value || !Number.isInteger(value.level) || value.level < 1 || value.level > 1000
    || !Number.isSafeInteger(value.score) || value.score < 0
    || !Number.isSafeInteger(value.startScore) || value.startScore < 0 || value.startScore > value.score
    || !Number.isSafeInteger(value.bonus) || value.bonus < 0 || value.bonus > 2000
    || !Array.isArray(value.board) || value.board.length !== 100
    || !value.board.every((v) => v === null || (Number.isInteger(v) && v >= 0 && v < 5))) return null;
  // Reject floating pieces/empty gaps; saves always contain a compact stable board.
  if (JSON.stringify(compact(value.board, []).board) !== JSON.stringify(value.board)) return null;
  const playing = hint(value.board).length > 0;
  if (playing && value.bonus !== 0) return null;
  return { level: value.level, score: value.score, startScore: value.startScore, bonus: value.bonus,
    board: value.board.slice(), status: playing ? 'playing' : value.score >= target(value.level) ? 'won' : 'lost' };
}
module.exports = { SIZE, TYPES, NAMES, target, group, hint, compact, createGame, remove, restore };

});
__def("popstar/session", function (exports, __require, module) {
'use strict';
const E = __require('popstar/engine');
const KEY = 'popstar:progress:v1';
class PopstarSession {
  constructor(storage, rng = Math.random) {
    this.storage = storage; this.rng = rng;
    let saved; try { saved = storage.get(KEY); } catch (e) { /* optional persistence */ }
    saved = saved && saved.version === 1 ? saved : {};
    this.state = E.restore(saved.current) || E.createGame(1, 0, rng);
    this.best = Number.isSafeInteger(saved.best) && saved.best >= 0 ? saved.best : 0;
    this.save();
  }
  save() {
    this.best = Math.max(this.best, this.state.score);
    try { this.storage.set(KEY, { version: 1, current: this.state, best: this.best }); } catch (e) { /* keep playing */ }
  }
  move(index) { const result = E.remove(this.state, index); if (result.accepted) { this.state = result.state; this.save(); } return result; }
  restart() { this.state = E.createGame(this.state.level, this.state.startScore, this.rng); this.save(); }
  next() {
    if (this.state.status !== 'won' || this.state.level >= 1000) return false;
    this.state = E.createGame(this.state.level + 1, this.state.score, this.rng); this.save(); return true;
  }
}
module.exports = { PopstarSession, KEY };

});
__def("breakout/draw", function (exports, __require, module) {
'use strict';
const E = __require('breakout/engine');
const COLORS = ['#f2b88b', '#efd08c', '#9fceb3', '#9cc8df', '#c5b2e3'];
// Shared Canvas 2D renderer for browsers and the WeChat canvas node.
function draw(ctx, s) {
  ctx.clearRect(0, 0, E.WIDTH, E.HEIGHT);
  ctx.fillStyle = '#132e33'; ctx.fillRect(0, 0, E.WIDTH, E.HEIGHT);
  ctx.fillStyle = '#ffffff08';
  for (let x = 18; x < E.WIDTH; x += 24) for (let y = 18; y < E.HEIGHT; y += 24) ctx.fillRect(x, y, 2, 2);
  for (const brick of s.bricks) {
    if (!brick.hp) continue;
    ctx.fillStyle = COLORS[brick.color]; ctx.fillRect(brick.x, brick.y, brick.w, brick.h);
    ctx.fillStyle = '#ffffff45'; ctx.fillRect(brick.x, brick.y, brick.w, 3);
    if (brick.hp > 1) { ctx.fillStyle = '#193a41'; ctx.fillRect(brick.x + 15, brick.y + 7, 8, 4); }
  }
  ctx.fillStyle = '#9fceb3'; ctx.fillRect(s.paddle - E.PADDLE_WIDTH / 2, E.PADDLE_Y, E.PADDLE_WIDTH, 10);
  ctx.fillStyle = '#eef8d5'; ctx.fillRect(s.paddle - E.PADDLE_WIDTH / 2, E.PADDLE_Y, E.PADDLE_WIDTH, 3);
  ctx.beginPath(); ctx.arc(s.ball.x, s.ball.y, E.RADIUS, 0, Math.PI * 2); ctx.fillStyle = '#fff7da'; ctx.fill();
  if (s.status !== 'playing' || s.paused) {
    ctx.fillStyle = '#132e33b8'; ctx.fillRect(0, 210, E.WIDTH, 80);
    ctx.fillStyle = '#fff1cb'; ctx.font = 'bold 22px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(s.paused ? '已暂停' : s.status === 'ready' ? '准备好了吗？' : s.status === 'won' ? '漂亮，全部击破！' : '再试一次吧', E.WIDTH / 2, 246);
    ctx.font = '13px sans-serif'; ctx.fillText(E.actionLabel(s), E.WIDTH / 2, 272);
  }
}
module.exports = { draw };

});
__def("breakout/engine", function (exports, __require, module) {
'use strict';
const WIDTH = 360, HEIGHT = 480, RADIUS = 7, PADDLE_Y = 440, PADDLE_WIDTH = 76, LEVELS = 6;
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
function bricksFor(level) {
  const bricks = [];
  for (let row = 0; row < Math.min(3 + level, 7); row++) for (let col = 0; col < 8; col++) {
    bricks.push({ x: 12 + col * 42, y: 48 + row * 25, w: 38, h: 18, hp: level >= 4 && row % 2 === 0 ? 2 : 1, color: row % 5 });
  }
  return bricks;
}
function dock(s) { s.ball = { x: s.paddle, y: PADDLE_Y - RADIUS - 1, vx: 0, vy: 0 }; }
function createGame() {
  const s = { level: 1, score: 0, lives: 3, paddle: WIDTH / 2, bricks: bricksFor(1), status: 'ready', paused: false };
  dock(s); return s;
}
function movePaddle(s, x) {
  if (!Number.isFinite(x) || s.paused || !['ready', 'playing'].includes(s.status)) return;
  s.paddle = clamp(x, PADDLE_WIDTH / 2, WIDTH - PADDLE_WIDTH / 2);
  if (s.status === 'ready') dock(s);
}
function launch(s) {
  if (s.status !== 'ready' || s.paused) return false;
  const speed = 270 + s.level * 24;
  s.ball.vx = speed * .35; s.ball.vy = -speed * Math.sqrt(1 - .35 * .35); s.status = 'playing'; return true;
}
function next(s) {
  if (s.status !== 'won' || s.level >= LEVELS) return false;
  s.level++; s.bricks = bricksFor(s.level); s.status = 'ready'; s.paused = false; dock(s); return true;
}
function pause(s) { if (s.status === 'playing') s.paused = true; }
function resume(s) { s.paused = false; }
// Substeps keep travel below the radius, including at the maximum speed.
function step(s, seconds) {
  if (s.status !== 'playing' || s.paused || !Number.isFinite(seconds) || seconds <= 0) return;
  const dt = Math.min(seconds, .05), steps = Math.ceil(dt * 240), delta = dt / steps;
  for (let n = 0; n < steps && s.status === 'playing'; n++) {
    const b = s.ball, previousY = b.y;
    b.x += b.vx * delta; b.y += b.vy * delta;
    if (b.x < RADIUS) { b.x = RADIUS; b.vx = Math.abs(b.vx); }
    if (b.x > WIDTH - RADIUS) { b.x = WIDTH - RADIUS; b.vx = -Math.abs(b.vx); }
    if (b.y < RADIUS) { b.y = RADIUS; b.vy = Math.abs(b.vy); }
    if (b.vy > 0 && previousY + RADIUS <= PADDLE_Y && b.y + RADIUS >= PADDLE_Y && Math.abs(b.x - s.paddle) <= PADDLE_WIDTH / 2 + RADIUS) {
      const speed = Math.hypot(b.vx, b.vy), angle = clamp((b.x - s.paddle) / (PADDLE_WIDTH / 2), -.95, .95) * Math.PI / 3;
      b.vx = speed * Math.sin(angle); b.vy = -speed * Math.cos(angle); b.y = PADDLE_Y - RADIUS;
    }
    for (const brick of s.bricks) {
      if (!brick.hp) continue;
      const nearX = clamp(b.x, brick.x, brick.x + brick.w), nearY = clamp(b.y, brick.y, brick.y + brick.h);
      const dx = b.x - nearX, dy = b.y - nearY, distance = Math.hypot(dx, dy);
      if (distance > RADIUS) continue;
      if (distance > 0) {
        const nx = dx / distance, ny = dy / distance, dot = b.vx * nx + b.vy * ny;
        if (dot >= 0) continue;
        b.vx -= 2 * dot * nx; b.vy -= 2 * dot * ny;
        b.x = nearX + nx * (RADIUS + .01); b.y = nearY + ny * (RADIUS + .01);
      } else { b.vy *= -1; b.y = previousY; }
      // Avoid an almost horizontal trajectory after a corner bounce.
      const speed = Math.hypot(b.vx, b.vy);
      if (Math.abs(b.vy) < speed * .25) { b.vy = (b.vy < 0 ? -1 : 1) * speed * .25; b.vx = (b.vx < 0 ? -1 : 1) * Math.sqrt(speed * speed - b.vy * b.vy); }
      brick.hp--; s.score += 10;
      if (s.bricks.every((v) => v.hp === 0)) s.status = 'won';
      break;
    }
    if (s.status === 'playing' && b.y - RADIUS > HEIGHT) {
      s.lives--; s.status = s.lives ? 'ready' : 'lost'; s.paused = false; dock(s);
    }
  }
}
function message(s) {
  if (s.status === 'won') return s.level === LEVELS ? '六关全部完成！再来挑战最高分吧' : '本关完成！点击下一关继续';
  if (s.status === 'lost') return '本局结束，重新挑战吧';
  if (s.paused) return '已暂停，点击继续游戏';
  return s.status === 'ready' ? '移动挡板，点击发球开始' : '接住小球，清空所有砖块';
}
function actionLabel(s) { return s.status === 'won' ? (s.level < LEVELS ? '下一关' : '再来一局') : s.status === 'lost' ? '再来一局' : s.status === 'ready' ? '发球' : s.paused ? '继续游戏' : '暂停'; }
module.exports = { WIDTH, HEIGHT, RADIUS, PADDLE_Y, PADDLE_WIDTH, LEVELS, createGame, movePaddle, launch, next, pause, resume, step, message, actionLabel };

});
__def("breakout/session", function (exports, __require, module) {
'use strict';
const E = __require('breakout/engine');
const KEY = 'breakout:best:v1';
class BreakoutSession {
  constructor(storage) {
    this.storage = storage; this.state = E.createGame();
    let saved; try { saved = storage.get(KEY); } catch (e) { /* optional storage */ }
    this.best = saved && Number.isSafeInteger(saved.best) && saved.best >= 0 ? saved.best : 0;
  }
  save() {
    if (this.state.score <= this.best) return;
    this.best = this.state.score;
    try { this.storage.set(KEY, { version: 1, best: this.best }); } catch (e) { /* keep playing */ }
  }
  step(seconds) { E.step(this.state, seconds); this.save(); }
  action() {
    const s = this.state;
    if (s.status === 'ready') E.launch(s);
    else if (s.status === 'won') { if (!E.next(s)) this.restart(); }
    else if (s.status === 'lost') this.restart();
    else if (s.paused) E.resume(s); else E.pause(s);
  }
  restart() { this.save(); this.state = E.createGame(); }
}
module.exports = { BreakoutSession, KEY };

});
__def("sudoku/engine", function (exports, __require, module) {
'use strict';

const DIFFICULTIES = { easy: { name: '简单', clues: 42 }, medium: { name: '中等', clues: 34 }, hard: { name: '困难', clues: 28 } };
const box = (i) => Math.floor(i / 27) * 3 + Math.floor(i % 9 / 3);
const peers = (a, b) => a !== b && (Math.floor(a / 9) === Math.floor(b / 9) || a % 9 === b % 9 || box(a) === box(b));
const validBoard = (board) => Array.isArray(board) && board.length === 81 && board.every((n) => Number.isInteger(n) && n >= 0 && n <= 9);
function conflicts(board) {
  return board.map((n, i) => !!n && board.some((v, j) => v === n && peers(i, j)));
}
function complete(board) { return validBoard(board) && board.every(Boolean) && !conflicts(board).some(Boolean); }

// MRV search stops after two solutions: removing a clue must preserve a unique answer.
function countSolutions(input, limit = 2) {
  if (!validBoard(input) || conflicts(input).some(Boolean)) return 0;
  const board = input.slice(); let count = 0;
  function visit() {
    let chosen = -1, options;
    for (let i = 0; i < 81; i++) {
      if (board[i]) continue;
      const used = new Set();
      for (let j = 0; j < 81; j++) if (peers(i, j) && board[j]) used.add(board[j]);
      const available = [1, 2, 3, 4, 5, 6, 7, 8, 9].filter((n) => !used.has(n));
      if (!available.length) return;
      if (!options || available.length < options.length) { chosen = i; options = available; }
      if (available.length === 1) break;
    }
    if (chosen < 0) { count++; return; }
    for (const n of options) {
      board[chosen] = n; visit(); board[chosen] = 0;
      if (count >= limit) return;
    }
  }
  visit(); return count;
}
function shuffle(values, rng) {
  const a = values.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function createGame(difficulty = 'easy', rng = Math.random) {
  if (!Object.prototype.hasOwnProperty.call(DIFFICULTIES, difficulty)) difficulty = 'easy';
  const order = () => shuffle([0, 1, 2], rng).flatMap((band) => shuffle([0, 1, 2], rng).map((row) => band * 3 + row));
  const rows = order(), cols = order(), digits = shuffle([1, 2, 3, 4, 5, 6, 7, 8, 9], rng);
  const solution = rows.flatMap((r) => cols.map((c) => digits[(r * 3 + Math.floor(r / 3) + c) % 9]));
  const givens = solution.slice(); let clues = 81;
  for (const i of shuffle(Array.from({ length: 81 }, (_, n) => n), rng)) {
    if (clues <= DIFFICULTIES[difficulty].clues) break;
    const n = givens[i]; givens[i] = 0;
    if (countSolutions(givens) === 1) clues--; else givens[i] = n;
  }
  return { difficulty, givens, solution, board: givens.slice(), notes: Array(81).fill(0), elapsedMs: 0, hints: 0, status: 'playing' };
}
function enter(state, index, value, pencil = false) {
  if (state.status !== 'playing' || !Number.isInteger(index) || index < 0 || index >= 81 || state.givens[index] || !Number.isInteger(value) || value < 0 || value > 9) return false;
  if (pencil && value) {
    if (state.board[index]) return false;
    state.notes[index] ^= 1 << (value - 1);
  } else {
    if (state.board[index] === value && !state.notes[index]) return false;
    state.board[index] = value; state.notes[index] = 0;
    if (value) state.notes.forEach((mask, i) => { if (peers(index, i)) state.notes[i] = mask & ~(1 << (value - 1)); });
  }
  state.status = complete(state.board) ? 'won' : 'playing'; return true;
}
function hintIndex(state, selected) {
  if (state.status !== 'playing') return -1;
  if (Number.isInteger(selected) && selected >= 0 && selected < 81 && state.board[selected] !== state.solution[selected]) return selected;
  return state.board.findIndex((n, i) => n !== state.solution[i]);
}
function restore(s) {
  if (!s || !Object.prototype.hasOwnProperty.call(DIFFICULTIES, s.difficulty) || !validBoard(s.givens) || !validBoard(s.board) || !complete(s.solution)) return null;
  if (s.givens.some((n, i) => n && (n !== s.solution[i] || n !== s.board[i])) || countSolutions(s.givens) !== 1) return null;
  if (!Array.isArray(s.notes) || s.notes.length !== 81 || s.notes.some((n) => !Number.isInteger(n) || n < 0 || n > 511)) return null;
  if (!Number.isSafeInteger(s.elapsedMs) || s.elapsedMs < 0 || !Number.isSafeInteger(s.hints) || s.hints < 0) return null;
  return { difficulty: s.difficulty, givens: s.givens.slice(), solution: s.solution.slice(), board: s.board.slice(), notes: s.notes.map((n, i) => s.board[i] ? 0 : n), elapsedMs: s.elapsedMs, hints: s.hints, status: complete(s.board) ? 'won' : 'playing' };
}
function timeLabel(ms) { const seconds = Math.floor(ms / 1000); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; }
function cells(state, selected) {
  const errors = conflicts(state.board);
  return state.board.map((value, i) => ({
    id: i, value: value || '', given: !!state.givens[i], selected: i === selected,
    related: selected >= 0 && peers(i, selected), same: !!value && value === state.board[selected], conflict: errors[i],
    right: i % 9 === 2 || i % 9 === 5, bottom: Math.floor(i / 9) === 2 || Math.floor(i / 9) === 5,
    notes: Array.from({ length: 9 }, (_, n) => state.notes[i] & (1 << n) ? n + 1 : '')
  }));
}
module.exports = { DIFFICULTIES, peers, conflicts, complete, countSolutions, createGame, enter, hintIndex, restore, timeLabel, cells };

});
__def("sudoku/session", function (exports, __require, module) {
'use strict';
const E = __require('sudoku/engine');
const KEY = 'sudoku:progress:v1';
class SudokuSession {
  constructor(storage, rng = Math.random) {
    this.storage = storage; this.rng = rng; this.history = [];
    let saved; try { saved = storage.get(KEY); } catch (e) { /* persistence is optional */ }
    this.state = (saved && saved.version === 1 && E.restore(saved.current)) || E.createGame('easy', rng);
  }
  save() { try { this.storage.set(KEY, { version: 1, current: this.state }); } catch (e) { /* keep playing */ } }
  move(index, value, pencil = false) {
    const before = { board: this.state.board.slice(), notes: this.state.notes.slice() };
    if (!E.enter(this.state, index, value, pencil)) return false;
    this.history.push(before); if (this.history.length > 100) this.history.shift();
    this.save(); return true;
  }
  undo() {
    if (!this.history.length || this.state.status !== 'playing') return false;
    const last = this.history.pop(); this.state.board = last.board; this.state.notes = last.notes;
    this.save(); return true;
  }
  hint(selected) {
    const index = E.hintIndex(this.state, selected);
    if (index < 0) return -1;
    this.state.hints++; this.move(index, this.state.solution[index]); return index;
  }
  addTime(ms) { if (this.state.status === 'playing' && Number.isFinite(ms) && ms > 0) this.state.elapsedMs += Math.round(ms); }
  restart(difficulty = this.state.difficulty) { this.state = E.createGame(difficulty, this.rng); this.history = []; this.save(); }
}
module.exports = { SudokuSession, KEY };

});
__def("rule-config", function (exports, __require, module) {
/**
 * rule-config.js —— 【三打一规则后台配置】
 *
 * 使用方法：改完保存 → 开发者工具点「编译」→ 开新一局生效。
 * 改错的值会自动回退默认，不会崩。
 * 每个参数上方的中文注释就是说明，直接改注释不影响程序。
 */

module.exports = {

  /* ══════════ 玩法模式 ══════════ */

  // shengji=升级（2v2，打2到A） | san_da_yi=三打一（1v3，报分定庄，恒打2，主牌=王+2）
  gameMode: 'san_da_yi',

  /* ══════════ 三打一参数（gameMode='san_da_yi' 时生效） ══════════ */

  // 默认不打拖拉机：连对也按多副对子甩牌；必须每个对子都不被更大的同门对子压住
  sanDaYiAllowTractor: false,

  // 起叫分（90 起）
  sanDaYiBidStart: 90,

  // 叫分最小步长（90→100→110…→160；加价可跳档，如 90→130）
  sanDaYiBidStep: 10,

  // 叫分上限（160，报满即成交坐庄）
  sanDaYiBidCap: 160,

  // 全员不叫时：redeal=重新发牌（首报者轮到原首报者下家） | force_lowest=首位强制打最低分
  sanDaYiNoBidAction: 'redeal',

  // 成交分 ≤ 此值时闲家可看底牌（-1=不公开看底）
  sanDaYiPeekBottomMaxBid: -1,

  // 八张同点甩牌：握有同一点数全部 8 张（如 8 个 6）可整甩，只有更大的八张同点能压
  sanDaYiEightThrow: true,

  // 八张同点甩牌的跟法：by_suit=按门对应（领出的每个门有对出对、没对出该门单张，缺门随便垫）
  //                  | total=按全手对子合计跟 min(4, 对数) 对（2027-01-02 之前的老规矩，老录像照这个回放）
  sanDaYiEightThrowFollow: 'by_suit',

  /* ══════════ 牌与发牌 ══════════ */

  // R1 牌副数（1/2/3）：2=双副牌108张（传统80分玩法）
  deckCount: 2,

  // R2 底牌张数（4~12）：埋底阶段庄家扣下的牌数，传统为 8
  bottomCards: 8,

  // 分牌面值：哪个点数算几分（可自定义，如把 J 也算 10 分就加 J: 10）
  pointValues: { '5': 5, '10': 10, 'K': 10 },

  /* ══════════ 级数（升级模式） ══════════ */

  // R3 起始级牌：两队最初打几（2~A 任选）
  rankStart: '2',

  // R4 终局级牌：打到这张牌且满足过A条件就获胜（默认 A）
  rankEnd: 'A',

  /* ══════════ 计分与升级（升级模式） ══════════ */

  // R5 上台分：攻方拿到这个分数就上台（默认 80）
  pointsToTake: 80,

  // R6 每级分数：上台后每多拿这么多分多升 1 级（默认 40）
  pointsPerLevel: 40,

  // R7 大光奖励：守方 0 分时额外升几级（默认 1）
  cleanSweepBonusLevels: 1,

  // R18 升级幅度表：standard=标准公式（0分升3/小光升2/40-79升1/80起每40分+1级）
  levelUpTable: 'standard',

  // R15 过A条件：small_light=小光(对方<40分)才过A | win=赢局即过 | big_light=大光(对方0分)才过
  passACondition: 'small_light',

  // R24 整轮目标：first_pass_A=先过A者胜 | loop=打过A后循环继续
  roundGoal: 'first_pass_A',

  /* ══════════ 主牌 ══════════ */

  // R8 是否允许无主局：true=对王可反成无主（主牌只剩王和级牌共12张）
  allowNoTrump: true,

  // R13 副级牌同为大时：true=先出为大（传统）| false=按花色固定序
  offSuitRankTieFirstWin: true,

  /* ══════════ 抠底 ══════════ */

  // R9 抠底倍数（×1/×2/×4/×8）：最后一墩赢家收底牌分×此倍数。注意：R10 开启后本项失效
  bottomMultiplier: 2,

  // R10 抠底按牌型加倍：false=统一用上面的倍数 | true=单张×2、对子×4、拖拉机×8（用下面明细）
  bottomMultiplierByType: false,

  // R10 明细：抠底所用最后牌型对应的倍数（甩牌取其中最大单元）
  bottomMultiplierTable: { single: 2, pair: 4, tractor: 8, throw: 8 },

  /* ══════════ 跟牌 ══════════ */

  // R11 有对必跟对：true=手上有领出花色的对子时必须跟对子（严格）| false=可拆对垫牌
  mustFollowPairAsPair: true,

  // R12 有拖必跟拖：true=手上有拖拉机时必须跟拖拉机 | false=可拆
  mustFollowTractorAsTractor: true,

  /* ══════════ 甩牌 ══════════ */

  // R14 甩牌不成立时：reject=禁止出 | smallest=只出被压住的最小单元 | penalty_smallest=再罚10分/原甩牌张
  // 失败只出本次甩牌中被压住的最小单张/对子，其余收回；不会抽取未选手牌或拆散对子。
  // 混花色（跨域）不属于甩牌范畴，仍走 E112「出牌必须同域」直接禁止
  throwPenalty: 'penalty_smallest',

  /* ══════════ 流程 ══════════ */

  // R16 下局谁坐庄（升级模式）：winner_stays=胜方定主者坐庄 | rotate=轮流 | bidder_always=本局定主者优先
  dealerPassRule: 'winner_stays',

  // R17 亮主截止：before_bottom_flip=埋底前都可亮反 | after_deal=发牌结束即截止
  bidDeadLine: 'before_bottom_flip',

  // R19 出牌方向：counterclockwise=逆时针（传统）| clockwise=顺时针
  playDirection: 'counterclockwise',

  // R20 无人亮主时（升级模式）：flip_bottom=翻底牌定主 | redeal=重新发牌
  noBidFallback: 'flip_bottom',

  /* ══════════ 反主 ══════════ */

  // R21 单王反无主：true=亮一张王即可反成无主（激进地方玩法）
  allowSingleJokerOverride: false,

  /* ══════════ 牌型 ══════════ */

  // R22 不同花色的两张副级牌对是否构成拖拉机：true=算（地方玩法）| false=不算（严格）
  offSuitRankPairAsTractor: false,

  /* ══════════ 体验 ══════════ */

  // R23 AI 出牌节奏（秒）：[最短, 最长] 区间随机。想更快改 [0.4, 0.8]
  aiPaceSeconds: [0.8, 1.5]
};

});

var out = {
  Breakout: __req('root', 'breakout/engine'),
  BreakoutSession: __req('root', 'breakout/session').BreakoutSession,
  drawBreakout: __req('root', 'breakout/draw').draw,
  Sudoku: __req('root', 'sudoku/engine'),
  SudokuSession: __req('root', 'sudoku/session').SudokuSession,
  Popstar: __req('root', 'popstar/engine'),
  PopstarSession: __req('root', 'popstar/session').PopstarSession,
  Match3: __req('root', 'match3/engine'),
  Match3Session: __req('root', 'match3/session').Match3Session,
  GameService: __req('root', 'services/game-service').GameService,
  createConfig: __req('root', 'engine/config').createConfig,
  DEFAULT_CONFIG: __req('root', 'engine/config').DEFAULT_CONFIG,
  validateConfig: __req('root', 'engine/config').validateConfig,
  getHint: __req('root', 'services/hint').getHint,
  fmt: __req('root', 'utils/format'),
  storage: __req('root', 'storage/adapter'),
  STORAGE_KEYS: __req('root', 'storage/keys').STORAGE_KEYS,
  stats: __req('root', 'services/stats'),
  createRng: __req('root', 'utils/random').createRng,
  ruleConfig: __req('root', 'rule-config'),
  scoreBidOptions: __req('root', 'engine/bid').scoreBidOptions
};
if (typeof window !== 'undefined') window.GameCore = out;
if (typeof module !== 'undefined' && module.exports) module.exports = out;
})();