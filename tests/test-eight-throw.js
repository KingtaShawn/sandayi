/**
 * tests/test-eight-throw.js —— 八张同点甩牌（R26 sanDaYiEightThrow）。
 *
 * 规则：握有同一点数全部 8 张可整甩；跟牌按门对应（sanDaYiEightThrowFollow='by_suit'，2027-01-02 起）——
 * 领出的每个门有对出对、没对出该门单张，缺门、少的张数随便垫；级牌八张全在主门，有主必须跟主。
 * 2027-01-02 之前的录像没存这一项，照旧按全手对子合计跟 min(4,m) 对（total）回放。
 * 任何跟牌都压不过（含主牌对王），唯有更大的八张同点（级牌八张最高）能压。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createConfig } = require('../miniprogram/engine/config');
const { parseCombo } = require('../miniprogram/engine/combo');
const { buildDeck } = require('../miniprogram/engine/deck');
const { resolveTrick } = require('../miniprogram/engine/trick');
const { validatePlay, legalMoves } = require('../miniprogram/engine/validate');
const { transition } = require('../miniprogram/core/statemachine');
const { C, cards, cardsD, trump, makeState } = require('./fixtures');

const CFG = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const TOTAL_CFG = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest', sanDaYiEightThrowFollow: 'total' });
/** 2027-01-02 之前的录像里存的配置：没有 sanDaYiEightThrowFollow 这一项 */
const LEGACY_CFG = (() => {
  const c = Object.assign({}, CFG);
  delete c.sanDaYiEightThrowFollow;
  return Object.freeze(c);
})();

function state(hands, cfg) {
  const st = makeState({ hands });
  st.config = cfg || CFG;
  st.sanDaYiTeams = { dealer: 0, attackers: [1, 2, 3] };
  st.roundHistory = [];
  return st;
}

/** 同点全 8 张（四门 × 两副） */
function eightOf(rank) {
  return cardsD(`S${rank}`, `H${rank}`, `C${rank}`, `D${rank}`);
}

function ids(hand) {
  return hand.map(c => c.id).sort();
}

const keyOf = (c) => (c.isJoker ? c.rank : c.suit + c.rank);

/** 手牌里按 'D9x2'（一对）/ 'S5'（一张）取牌 */
function pick(hand, specs) {
  return specs.flatMap((sp) => {
    const [key, n] = sp.endsWith('x2') ? [sp.slice(0, -2), 2] : [sp, 1];
    const found = hand.filter((c) => keyOf(c) === key).slice(0, n);
    assert.equal(found.length, n, `手里没有 ${sp}`);
    return found;
  });
}

/**
 * 按座位发牌：同一张牌第几次出现就用第几副，省去手工指定副号。
 * @returns {{hands: Array<Array<object>>, used: Set<string>}}
 */
function deal(...seatSpecs) {
  const used = new Set();
  const hands = seatSpecs.map((specs) => {
    const hand = [];
    for (const sp of specs) {
      const [key, n] = sp.endsWith('x2') ? [sp.slice(0, -2), 2] : [sp, 1];
      for (let k = 0; k < n; k++) {
        const suit = key === 'BJ' || key === 'RJ' ? 'JOKER' : key[0];
        const rank = suit === 'JOKER' ? key : key.slice(1);
        const card = C(suit, rank, [...used].filter((id) => id.slice(1) === suit + rank).length);
        used.add(card.id);
        hand.push(card);
      }
    }
    return hand;
  });
  return { hands, used };
}

/** 整副牌里去掉已发出的牌，取前 n 张（给庄家凑手牌） */
function restCards(used, n) {
  return buildDeck(CFG).filter((c) => !used.has(c.id)).slice(0, n);
}

/** 2027-01-01 11:07 华哥那局第 1 墩：主 ♥，庄家开局甩 8 张 Q，三家闲家开局的 25 张 */
function jan01() {
  const { hands, used } = deal(
    ['DJx2', 'D10', 'D8', 'D5', 'D4', 'D3', 'RJx2', 'BJ', 'H2', 'D2', 'HK', 'HJ', 'H10', 'H6', 'H5', 'C4x2', 'CK', 'C5', 'SJ', 'S9', 'S8', 'S5'],
    ['HAx2', 'H4x2', 'S2', 'D2', 'C2', 'H10', 'H9', 'S10', 'S9', 'S8', 'S6', 'S5', 'S3', 'C9x2', 'CA', 'CJ', 'C6', 'D9x2', 'DA', 'D8', 'D6'],
    ['C7x2', 'CK', 'C10', 'C8', 'C6', 'C5', 'C3', 'S4x2', 'SJ', 'S7', 'S3', 'H2', 'S2', 'HK', 'H7', 'H6', 'DA', 'DK', 'D10', 'D7', 'D6', 'D5', 'D4']
  );
  const taken = new Set([...used].map((id) => id.slice(1)));
  const dealerRest = buildDeck(CFG).filter((c) => !taken.has(keyOf(c)) && c.rank !== 'Q').slice(0, 17);
  return [ [...eightOf('Q'), ...dealerRest], ...hands ];
}

/** 庄家甩牌后、轮到闲家跟牌的局面 */
function afterLead(hands, lead, cfg) {
  const st = state(hands, cfg);
  return transition(st, { type: 'PLAY', playerIdx: 0, cards: lead });
}

/* ─────────────────────── 牌型识别 ─────────────────────── */

test('八张同点：识别为 eight 牌型，级牌八张为主牌且强度最高', () => {
  const ti = trump(); // 打 2、♥主
  const sixes = parseCombo(eightOf('6'), ti, CFG);
  assert.equal(sixes.type, 'eight');
  assert.equal(sixes.n, 8);
  assert.equal(sixes.strength, 6);
  assert.equal(sixes.isTrump, false); // 副点八张（含 ♥6 两张主门）整体非主

  const twos = parseCombo(eightOf('2'), ti, CFG);
  assert.equal(twos.type, 'eight');
  assert.equal(twos.isTrump, true);
  assert.equal(twos.strength, 200); // 级牌八张压一切八甩
});

test('八张同点：跨域普通组合仍非法；配置关闭或升级模式不识别', () => {
  const ti = trump();
  assert.equal(parseCombo(eightOf('6').slice(0, 7), ti, CFG), null); // 7 张跨门非法
  assert.equal(parseCombo(eightOf('6'), ti, createConfig({ gameMode: 'san_da_yi', sanDaYiEightThrow: false })), null);
  assert.equal(parseCombo(eightOf('6'), ti, createConfig({ gameMode: 'shengji' })), null);
});

test('八张同点的跟法是新开的规则项：默认按门对应，可选回合计，不在可选范围外', () => {
  assert.equal(CFG.sanDaYiEightThrowFollow, 'by_suit');
  assert.equal(TOTAL_CFG.sanDaYiEightThrowFollow, 'total');
  assert.throws(() => createConfig({ gameMode: 'san_da_yi', sanDaYiEightThrowFollow: 'whatever' }), /sanDaYiEightThrowFollow/);
});

/* ─────────────────────── 领出 ─────────────────────── */

test('八张同点领出成立：对手有对王也压不住（不触发甩牌罚则）', () => {
  const selected = eightOf('6');
  const st = state([
    [...selected, ...cards('SA', 'SK')],
    [...cardsD('BJ'), ...cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9')], // 对大王
    [...cardsD('SK'), ...cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10')],
    [...eightOf('5'), ...cards('H8', 'H9')]
  ]);
  const r = validatePlay(st, 0, selected);
  assert.equal(r.ok, true);
  assert.equal(r.meta.combo.type, 'eight');
});

test('八张同点出现在合法领出候选中', () => {
  const st = state([[...eightOf('10'), ...cards('SA', 'SK')], cards('S3'), cards('D4'), cards('C5')]);
  const moves = legalMoves(st, 0);
  const key = ids(eightOf('10')).join(',');
  assert.ok(moves.some(m => ids(m).join(',') === key));
});

/* ─────────────────────── 跟牌：按门对应 ─────────────────────── */

test('跟八甩按门对应：2027-01-01 华哥那局第 1 墩，录像里三手在新规则下非法，按门跟法合法', () => {
  const next = afterLead(jan01(), eightOf('Q'));
  assert.equal(next.currentTrick.leadCombo.type, 'eight');
  const h = (seat) => next.players[seat].hand;
  const ok = (seat, specs) => validatePlay(next, seat, pick(h(seat), specs));
  // 座 1：♦(JJ) ♣(44) 小王对，♠ 四张单——录像出 ♣44 ♦JJ 小王小王 ♦3♦4（♠ 一张没跟）
  assert.equal(ok(1, ['C4x2', 'DJx2', 'RJx2', 'D3', 'D4']).ok, false);
  assert.match(ok(1, ['C4x2', 'DJx2', 'RJx2', 'D3', 'D4']).reason, /按门跟/);
  assert.equal(ok(1, ['DJx2', 'C4x2', 'S5', 'S8', 'RJx2']).ok, true);
  assert.equal(ok(1, ['DJx2', 'C4x2', 'S5', 'S8', 'HK', 'HJ']).ok, false); // 主门有小王对却出两张主单
  assert.equal(ok(1, ['DJ', 'D10', 'C4x2', 'S5', 'S8', 'RJx2']).ok, false); // 拆 ♦ 对
  assert.match(ok(1, ['DJ', 'D10', 'C4x2', 'S5', 'S8', 'RJx2']).reason, /♦门有对要出♦门的对子/);
  // 座 2：♦(99) ♣(99) ♥(AA)(44)，♠ 六张单——录像把 ♥AA 也跟了出去
  assert.equal(ok(2, ['C9x2', 'D9x2', 'H4x2', 'HAx2']).ok, false);
  assert.equal(ok(2, ['D9x2', 'C9x2', 'S3', 'S5', 'H4x2']).ok, true);
  assert.equal(ok(2, ['D9x2', 'C9x2', 'S3', 'S5', 'HAx2']).ok, true); // 主门两对任跟一对
  // 座 3：♣(77) ♠(44)，♦ 无对、主无对——录像 ♠44 ♣77 ♠3 ♣3 ♦4 ♣6（♦ 只跟一张、主没跟）
  assert.equal(ok(3, ['S4x2', 'C7x2', 'S3', 'C3', 'D4', 'C6']).ok, false);
  assert.equal(ok(3, ['D4', 'D5', 'C7x2', 'S4x2', 'H6', 'H7']).ok, true);
  assert.equal(ok(3, ['D4', 'C7x2', 'S4x2', 'H6', 'H7', 'C3', 'C6']).ok, false); // ♦ 有 7 张只跟 1 张
});

test('跟八甩按门对应：缺门的张数随便补（一对也行），该门只剩 1 张必须出', () => {
  const { hands, used } = deal(
    ['DJx2', 'C4x2', 'BJx2', 'HA', 'HK', 'D8', 'D7'], // ♠ 缺门
    ['D9x2', 'C6x2', 'RJx2', 'S5', 'H9', 'H10', 'D7'] // ♠ 只剩 1 张
  );
  const next = afterLead([[...eightOf('Q'), ...restCards(used, 17)], ...hands, restCards(used, 8)], eightOf('Q'));
  const at = (seat, specs) => validatePlay(next, seat, pick(next.players[seat].hand, specs));
  assert.equal(at(1, ['DJx2', 'C4x2', 'BJx2', 'HA', 'HK']).ok, true); // 补两张主单
  assert.equal(at(1, ['DJx2', 'C4x2', 'BJx2', 'D8', 'D7']).ok, true); // 补两张 ♦ 单
  assert.equal(at(1, ['DJx2', 'C4x2', 'HA', 'HK', 'D8', 'D7']).ok, false); // 主门有对王没出
  assert.equal(at(2, ['D9x2', 'C6x2', 'RJx2', 'S5', 'H9']).ok, true);
  assert.equal(at(2, ['D9x2', 'C6x2', 'RJx2', 'H9', 'H10']).ok, false); // ♠ 那 1 张没出
  assert.match(at(2, ['D9x2', 'C6x2', 'RJx2', 'H9', 'H10']).reason, /有♠门必须跟♠门/);
});

test('跟八甩按门对应：级牌八张（8 个 2）全在主门，有主必须全跟主牌、有对出对、不够才补', () => {
  const { hands, used } = deal(
    ['BJx2', 'HA', 'HK', 'HQ', 'HJ', 'H10', 'H9', 'H8', 'S5', 'S6', 'S7', 'S8'], // 主 9 张：对王 + 7 张 ♥ 单
    ['RJx2', 'HA', 'HK', 'HQ', 'S3', 'S4', 'S5', 'S6'] // 主 5 张不够 8 张
  );
  const next = afterLead([eightOf('2'), ...hands, restCards(used, 8)], eightOf('2'));
  const at = (seat, specs) => validatePlay(next, seat, pick(next.players[seat].hand, specs));
  assert.equal(at(1, ['BJx2', 'HA', 'HK', 'HQ', 'HJ', 'H10', 'H9']).ok, true); // 对王 + 6 张主单
  assert.equal(at(1, ['BJ', 'HA', 'HK', 'HQ', 'HJ', 'H10', 'H9', 'H8']).ok, false); // 拆了对王
  assert.equal(at(1, ['BJx2', 'HA', 'HK', 'HQ', 'HJ', 'H10', 'S5']).ok, false); // 主牌够却垫了副牌
  assert.equal(at(2, ['RJx2', 'HA', 'HK', 'HQ', 'S3', 'S4', 'S5']).ok, true); // 主牌不够：全出 + 补
  assert.equal(at(2, ['RJx2', 'HA', 'HK', 'S3', 'S4', 'S5', 'S6']).ok, false); // 主牌不够也必须全出
});

test('跟八甩：更大的八张同点反压不受按门限制（8 个 2 全是主牌也压得住 8 个 Q）', () => {
  const { hands, used } = deal(
    ['S5', 'S6', 'S7', 'S8', 'H9', 'H10'],
    ['C5', 'C6', 'C7', 'C8', 'D9', 'D10']
  );
  // 座 1 握有 8 个 2：♠♣♦ 一张没跟，靠反压
  const h1 = [...eightOf('2'), ...cards('SJ', 'SK', 'SA', 'HJ', 'HK', 'HA')];
  const next = afterLead([[...eightOf('Q'), ...restCards(used, 17)], h1, ...hands], eightOf('Q'));
  assert.equal(validatePlay(next, 1, pick(next.players[1].hand, ['S2x2', 'H2x2', 'C2x2', 'D2x2'])).ok, true);
});

/* ─────────────────────── 跟牌：旧录像（合计跟对） ─────────────────────── */

test('跟八甩（旧录像没存跟法）：有对必逐对跟（跨门合计），1 对须跟 1 对，8 单非法', () => {
  const lead = [...eightOf('6')];
  const followHand = [...cardsD('BJ'), ...cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9', 'H8', 'S8')];
  for (const cfg of [LEGACY_CFG, TOTAL_CFG]) {
    const st = state([
      [...lead, ...cards('SA')],
      followHand,
      cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10', 'S9', 'D8'), // 无对
      [...eightOf('7')]
    ], cfg);
    const next = transition(st, { type: 'PLAY', playerIdx: 0, cards: lead });
    // 拆对出 8 单（拆一张大王 + 7 小单）→ 非法
    const eightSingles = [followHand.find(c => c.rank === 'BJ'),
      ...cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9', 'H8')];
    assert.equal(eightSingles.length, 8);
    assert.equal(validatePlay(next, 1, eightSingles).ok, false);
    // 对王 + 6 单 → 合法
    const withPair = [...cardsD('BJ'), ...cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9')];
    assert.equal(validatePlay(next, 1, withPair).ok, true);
    // 无对者任意 8 张合法
    assert.equal(validatePlay(next, 2, cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10', 'S9', 'D8')).ok, true);
  }
});

test('跟八甩（旧录像没存跟法）：多对须按 min(4, 对数) 跟足，少跟非法', () => {
  const lead = [...eightOf('6')];
  const hand1 = [...cardsD('S7', 'D8'), ...cards('S3', 'H4', 'C5', 'H9', 'H8', 'S8')]; // 2 对 + 6 单
  for (const cfg of [LEGACY_CFG, TOTAL_CFG]) {
    const st = state([
      [...lead, ...cards('SA')],
      hand1,
      cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10', 'S8', 'S9'),
      [...eightOf('5')]
    ], cfg);
    const next = transition(st, { type: 'PLAY', playerIdx: 0, cards: lead });
    // 手中 2 对只跟 1 对（S7 对 + 6 单）→ 非法：须至少跟 2 对
    const bad = [...cardsD('S7'), ...cards('S3', 'H4', 'C5', 'H9', 'H8', 'S8')];
    assert.equal(bad.length, 8);
    assert.equal(validatePlay(next, 1, bad).ok, false);
    // 2 对 + 4 单 → 合法
    const good = [...cardsD('S7', 'D8'), ...cards('S3', 'H4', 'C5', 'H9')];
    assert.equal(validatePlay(next, 1, good).ok, true);
  }
});

test('旧录像回放不变：2027-01-01 那局录像里的三手跟牌在没有跟法项的配置下照旧合法', () => {
  const next = afterLead(jan01(), eightOf('Q'), LEGACY_CFG);
  const h = (seat) => next.players[seat].hand;
  assert.equal(validatePlay(next, 1, pick(h(1), ['C4x2', 'DJx2', 'RJx2', 'D3', 'D4'])).ok, true);
  assert.equal(validatePlay(next, 2, pick(h(2), ['C9x2', 'D9x2', 'H4x2', 'HAx2'])).ok, true);
  assert.equal(validatePlay(next, 3, pick(h(3), ['S4x2', 'C7x2', 'S3', 'C3', 'D4', 'C6'])).ok, true);
});

/* ─────────────────────── 压制与结墩 ─────────────────────── */

function trickOf(leadCards, follows, trumpInfo) {
  const leadCombo = parseCombo(leadCards, trumpInfo, CFG);
  return {
    leadPlayerIdx: 0,
    leadCombo,
    plays: [
      { playerIdx: 0, cards: leadCards, combo: leadCombo, isDiscard: false, isEffectiveTrump: false },
      ...follows.map((f, i) => ({
        playerIdx: i + 1,
        cards: f,
        combo: parseCombo(f, trumpInfo, CFG),
        isDiscard: false,
        isEffectiveTrump: false
      }))
    ],
    winnerIdx: null,
    points: 0
  };
}

test('八甩结墩：对大王 + 主牌也压不住，领出者赢', () => {
  const ti = trump();
  const followers = [
    [...cardsD('BJ'), ...cardsD('H3'), ...cards('S3', 'S4', 'C5', 'C8')], // 全主牌垫
    [...cardsD('SK'), ...cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10')].slice(0, 8),
    cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10', 'S8', 'S9')
  ];
  // 第二家保证 8 张
  followers[1] = [...cardsD('SK'), ...cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10')];
  const t = trickOf(eightOf('6'), followers, ti);
  const r = resolveTrick(t, ti, CFG);
  assert.equal(r.winnerIdx, 0);
  assert.ok(r.points > 0); // 跟牌分照收
});

test('八甩结墩：更大的八张同点可压（8 个 7 压 8 个 6），级牌八张封顶', () => {
  const ti = trump();
  const t1 = trickOf(eightOf('6'), [eightOf('7'), cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10', 'S8', 'S9'), cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9', 'H8', 'H9')], ti);
  assert.equal(resolveTrick(t1, ti, CFG).winnerIdx, 1);

  // 8 个 5 压不过 8 个 6
  const t2 = trickOf(eightOf('6'), [eightOf('5'), cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10', 'S8', 'S9'), cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9', 'H8', 'H9')], ti);
  assert.equal(resolveTrick(t2, ti, CFG).winnerIdx, 0);

  // 8 个 A 压不过级牌 8 个 2
  const t3 = trickOf(eightOf('2'), [eightOf('A'), cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10', 'S8', 'S9'), cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9', 'H8', 'H9')], ti);
  assert.equal(resolveTrick(t3, ti, CFG).winnerIdx, 0);
});

test('整墩流转：八甩领出 → 三家按门跟牌 → 更大八甩者收墩收分', () => {
  const st = state([
    [...eightOf('6'), ...cards('SA')],
    [...cardsD('BJ'), ...cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9')],
    [...cardsD('SK'), ...cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10')],
    [...eightOf('10')]
  ]);
  let s = transition(st, { type: 'PLAY', playerIdx: 0, cards: eightOf('6') });
  s = transition(s, { type: 'PLAY', playerIdx: 1, cards: [...cardsD('BJ'), ...cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9')] });
  s = transition(s, { type: 'PLAY', playerIdx: 2, cards: [...cardsD('SK'), ...cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10')] });
  s = transition(s, { type: 'PLAY', playerIdx: 3, cards: eightOf('10') });
  const done = s.completedTricks[s.completedTricks.length - 1];
  assert.equal(done.winnerIdx, 3); // 8 个 10 > 8 个 6
  assert.equal(done.points, 80 + 5 + 40); // 八个 10 自带 80 + P1 垫 D5 5 分 + P2 垫 SK 对/H5/C5/D10 40 分
});

/* ─────────────────────── 候选 ─────────────────────── */

test('跟八甩候选（按门）：全部合法，每门最小的一对或两张单，主门多对时用小对', () => {
  const next = afterLead(jan01(), eightOf('Q'));
  const keys = (m) => m.map(keyOf).sort().join(',');
  [1, 2, 3].forEach((i) => {
    const moves = legalMoves(next, i);
    assert.ok(moves.length > 0, `P${i} 无合法候选`);
    moves.forEach((m) => {
      assert.equal(m.length, 8);
      assert.equal(validatePlay(next, i, m).ok, true);
    });
  });
  // 座 1：最小垫 ♦JJ ♣44 小王小王 + ♠ 里不带分的最小两张 ♠8♠9；带分的一手是 ♠5♠8
  const m1 = legalMoves(next, 1).map(keys);
  assert.ok(m1.includes('C4,C4,DJ,DJ,RJ,RJ,S8,S9'), m1.join(' | '));
  assert.ok(m1.includes('C4,C4,DJ,DJ,RJ,RJ,S5,S8'), m1.join(' | '));
  // 座 2：主门有 ♥44 ♥AA 两对，候选只用小对，一张 ♥A 都不塞进去
  const m2 = legalMoves(next, 2);
  assert.ok(m2.length > 0);
  m2.forEach((m) => assert.equal(m.some((c) => keyOf(c) === 'HA'), false, `座 2 候选不该出 ♥A：${keys(m)}`));
  assert.ok(m2.map(keys).includes('C9,C9,D9,D9,H4,H4,S3,S6'), m2.map(keys).join(' | '));
  // 座 3：♦ 无对出 ♦4♦6（♦5 是分不垫）、♣77 ♠44、主无对出 ♥6♥7
  const m3 = legalMoves(next, 3).map(keys);
  assert.ok(m3.includes('C7,C7,D4,D6,H6,H7,S4,S4'), m3.join(' | '));
});

test('跟八甩候选：全部合法且非空（AI/提示不卡死）；握有更大八张的候选含整八反压', () => {
  const st = state([
    [...eightOf('6'), ...cards('SA')],
    [...cardsD('BJ'), ...cards('S3', 'S4', 'D5', 'D7', 'C8', 'C9')],
    cards('H4', 'H5', 'C5', 'C8', 'D9', 'D10', 'S8', 'S9'),
    [...eightOf('7'), ...cards('H8', 'H9')]
  ]);
  const next = transition(st, { type: 'PLAY', playerIdx: 0, cards: eightOf('6') });
  [1, 2, 3].forEach((i) => {
    const moves = legalMoves(next, i);
    assert.ok(moves.length > 0, `P${i} 无合法候选`);
    moves.forEach((m) => assert.equal(validatePlay(next, i, m).ok, true));
  });
  // 握有更大八张的 P3：候选应包含整八反压
  const hasEight = legalMoves(next, 3).some(m => ids(m).join(',') === ids(eightOf('7')).join(','));
  assert.ok(hasEight);
});

test('跟八甩候选（旧配置）：还是合计跟对那一手——座 2 的 4 对全跟，只有这一手；新规则下不止一手', () => {
  const legacy = afterLead(jan01(), eightOf('Q'), LEGACY_CFG);
  const m2 = legalMoves(legacy, 2).map((m) => m.map(keyOf).sort().join(','));
  assert.deepEqual(m2, ['C9,C9,D9,D9,H4,H4,HA,HA']);
  const fresh = afterLead(jan01(), eightOf('Q'));
  assert.ok(legalMoves(fresh, 2).length >= 2);
});
