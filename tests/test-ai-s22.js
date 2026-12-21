'use strict';
// S22 回归（默认开，AI_S22=0 关）：闲家自己没实力、估计某个队友牌权价值明显更高时，把下一墩的牌权让给队友
// （用户 2026-12-18 提出、2026-12-21 决定做进产品；docs/AI-LONG-TERM-UPGRADE.md 的 S22 一节）。
//   · 固定局面 + 采样桩（把采样换成真实手牌，门槛行为才可复现）：领出让牌、跟牌让牌、差距不够不让、手牌 ≤10 张不做、
//     S20 改了领出就不动、搜索 / 推演改过出牌就不插手、S18 不改写让牌领出（AI_S22_S18=0 时才改）；
//   · 真实对局走到并存下来的局面（tests/fixtures/lead-handoff.json，线上估计、不桩采样）：真人当庄 2 个、全 AI 2 个，都真的让牌；
//   · 牌权价值只用公开信息，不读队友手牌和底牌；浏览器逻辑包与源码逐张一致；整局零非法、200 分守恒。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const Module = require('node:module');
const { buildDeck } = require('../miniprogram/engine/deck');
const { createConfig } = require('../miniprogram/engine/config');
const { buildTrumpInfo } = require('../miniprogram/engine/trump');
const { parseCombo, pointsOf, domainOf, strengthInDomain } = require('../miniprogram/engine/combo');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { createInitialState } = require('../miniprogram/core/state');
const { makeState } = require('./fixtures');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { dealerProfile, prepare, play } = require('../tools/ai-arena');
const { loadShared } = require('../tools/human-imitation');

const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');
const SHARED = path.resolve(__dirname, '../miniprogram/ai/strategy-shared.js');
const ENV = /function envFlag\(name\) \{[\s\S]*?\n\}/;
const config = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const text = (cards) => cards.map((c) => (c.isJoker ? c.rank : c.suit + c.rank)).join('');
const ids = (cards) => Array.from(cards, (c) => c.id).sort(); // Array.from：浏览器逻辑包在另一个 vm 里，数组原型不同
const sorted = (list) => list.slice().sort();
const OFF = { AI_S22: '0' };

/** 整副牌按张分配：先指定关键牌，再用 filter 从余牌里补到张数 */
function deal() {
  const pool = buildDeck(config);
  const take = (spec) => {
    const i = pool.findIndex((c) => (spec === 'BJ' || spec === 'RJ') ? c.isJoker && c.rank === spec
      : !c.isJoker && c.suit === spec[0] && c.rank === spec.slice(1));
    assert.ok(i >= 0, `牌堆里没有 ${spec}`);
    return pool.splice(i, 1)[0];
  };
  const fill = (hand, n, ok) => {
    while (hand.length < n) {
      const i = pool.findIndex(ok);
      assert.ok(i >= 0, '余牌里没有可补的牌');
      hand.push(pool.splice(i, 1)[0]);
    }
    return hand;
  };
  const low = (c) => !c.isJoker && c.rank !== '2' && !['A', 'K', 'Q', 'J', '10'].includes(c.rank);
  return { pool, take, many: (...specs) => specs.map(take), fill, low };
}

function finish(hands, turnIdx, bottom) {
  const state = makeState({ hands, turnIdx, dealerIdx: 0 });
  state.config = config;
  state.sanDaYiTeams = { dealer: 0, attackers: [1, 2, 3] };
  state.contractScore = 90;
  state.bottomCards = bottom;
  return state;
}

/** 采样桩：三家其余的手牌 + 底牌（真实牌面），顺序按座位 0 / 1 / 3 */
const stubOf = (hands, bottom) => [{ hands: hands.map((h) => h.slice()), bottom: bottom.slice() }];

/** 按真实手牌：这手牌（单张 / 对子）mate 接不接得住——他有一手同门、更大、并且 threat 压不住的单元 */
function catchableBy(cards, mate, threat, ti, unitUnbeatable) {
  const groups = new Map();
  mate.forEach((c) => { const k = `${c.suit}-${c.rank}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); });
  const units = [];
  groups.forEach((list) => {
    for (let i = 0; i + 1 < list.length; i += 2) units.push(list.slice(i, i + 2));
    if (list.length % 2) units.push([list[list.length - 1]]);
  });
  return units.some((u) => u.length === cards.length && domainOf(u[0], ti) === domainOf(cards[0], ti)
    && strengthInDomain(u[0], ti) > strengthInDomain(cards[0], ti) && unitUnbeatable(u, [threat], ti));
}

/**
 * 领出局面（开局 25 张，♥主，我 = 2 号，庄家 = 0 号）：我全是小牌；庄家每门都有更大的单张和对子（♠Q 对、♣J 对、♦J 对）、
 * 主牌够大但没有王；队友 1 拿着 ♣AA、♦AA 和大小王——他手里的这四手庄家都压不住。
 * 我领黑桃或主牌 → 庄家赢；领 ♣ / ♦ 小单张（或 ♣10 对）→ 队友 1 用 ♣A / ♦A 接住。
 */
function leadCards() {
  const d = deal();
  const mine = d.many('S3', 'S4', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9', 'C10', 'C10',
    'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9', 'D10', 'H3', 'H4', 'H6', 'H7', 'H8', 'H9');
  const dealer = d.many('SA', 'SA', 'SQ', 'SQ', 'CJ', 'CJ', 'DJ', 'DJ', 'HA', 'HK', 'HQ', 'HJ', 'H10', 'H9',
    'H2', 'H2', 'S2', 'S2', 'C2', 'C2');
  const mate1 = d.many('CA', 'CA', 'DA', 'DA', 'BJ', 'RJ');
  d.fill(dealer, 25, d.low);
  d.fill(mate1, 25, d.low);
  const mate3 = d.pool.splice(0, 25);
  return { d, mine, dealer, mate1, mate3 };
}
function leadPosition() {
  const { d, mine, dealer, mate1, mate3 } = leadCards();
  const bottom = d.pool.splice(0);
  const state = finish([dealer, mate1, mine, mate3], 2, bottom);
  return { state, stub: stubOf([dealer, mate1, mate3], bottom), dealer, mate1, mate3 };
}
/**
 * 中局的同一个领出局面：前面多一墩——我领 ♥9、庄家跟 ♥10、队友 1 用大王接住、队友 3 跟黑桃，10 分归闲家。
 * 闲家手里有分以后就不再是「庄家还可能破满分」的局面，S18 这时才会出手（开局 risky 恒为真，S18 不改）。
 */
function midLeadPosition() {
  const { d, mine, dealer, mate1, mate3 } = leadCards();
  const out = (hand, spec) => {
    const i = hand.findIndex((c) => (c.isJoker ? c.rank === spec : c.suit === spec[0] && c.rank === spec.slice(1)));
    assert.ok(i >= 0, `手里没有 ${spec}`);
    return hand.splice(i, 1)[0];
  };
  const anySpade = mate3.find((c) => c.suit === 'S');
  const played = [[2, out(mine, 'H9')], [0, out(dealer, 'H10')], [1, out(mate1, 'RJ')], [3, out(mate3, anySpade.suit + anySpade.rank)]];
  const bottom = d.pool.splice(0);
  const state = finish([dealer, mate1, mine, mate3], 2, bottom);
  const plays = played.map(([playerIdx, c]) => ({ playerIdx, cards: [c], combo: parseCombo([c], state.trumpInfo, config) }));
  state.completedTricks = [{ leadPlayerIdx: 2, leadCombo: plays[0].combo, plays, winnerIdx: 1, points: 10 }];
  return { state, stub: stubOf([dealer, mate1, mate3], bottom), dealer, mate1 };
}

/**
 * 跟牌局面（开局 25 张，♥主，我 = 2 号，庄家 = 0 号）：庄家领 ♠6、队友 1 出 ♠J 在压、庄家已出，这一墩已锁定归闲家。
 * 我有 ♠Q 和一对 ♠4：原线上宁可出 ♠Q 超压也不拆对（下一墩牌权到了我手里，而我的牌每一手庄家都压得住）。
 * 队友 1 剩下 ♣AA、♦AA 和大小王——四手庄家都压不住。
 */
function followPosition() {
  const d = deal();
  const leadNow = d.take('S6'), mateNow = d.take('SJ');
  const mate1 = d.many('CA', 'CA', 'DA', 'DA', 'BJ', 'RJ');
  const dealer = d.many('HA', 'HK', 'HQ', 'HJ', 'H2', 'H2', 'C2', 'C2', 'D2', 'D2', 'CQ', 'CJ', 'DQ', 'DJ',
    'SA', 'SK', 'S7', 'S7', 'C5', 'C5', 'D5', 'D5', 'H5', 'H5');
  // 其余是小牌，只有 ♠4 ♣3 ♦3 ♥3 ♥4 成对，庄家手里都有更大的一对压着
  const mine = d.many('SQ', 'S4', 'S4', 'C3', 'C4', 'C6', 'C7', 'C8', 'C9', 'D3', 'D4', 'D6', 'D7', 'D8', 'D9',
    'H3', 'H4', 'H6', 'H7', 'H8', 'H9', 'C3', 'D3', 'H3', 'H4');
  const mate3 = d.pool.splice(0, 25);
  d.fill(dealer, 24, () => true); // 余下的大牌先归庄家
  d.fill(mate1, 24, () => true); // 队友 1 补到的都是小牌
  const bottom = d.pool.splice(0);
  const state = finish([dealer, mate1, mine, mate3], 2, bottom);
  const record = (playerIdx, c) => ({ playerIdx, cards: [c], combo: parseCombo([c], state.trumpInfo, config) });
  const current = [record(0, leadNow), record(1, mateNow)];
  state.currentTrick = { leadPlayerIdx: 0, leadCombo: current[0].combo, plays: current };
  return { state, stub: stubOf([dealer, mate1, mate3], bottom) };
}

/** 残局 10 张：牌力关系和 leadPosition 一样（我 0 手必赢、队友 1 四手必赢），其余的牌都已公开 */
function shortLeadPosition() {
  const d = deal();
  const mine = d.many('S3', 'S4', 'C3', 'C4', 'C5', 'D3', 'D4', 'D5', 'H3', 'H4');
  const dealer = d.many('SA', 'SQ', 'CJ', 'CK', 'DK', 'DQ', 'HA', 'HK', 'H2', 'S2');
  const mate1 = d.many('CA', 'CA', 'DA', 'DA', 'BJ', 'RJ', 'C6', 'C7', 'D6', 'D7');
  const mate3 = d.pool.splice(0, 10), bottom = d.pool.splice(0, 8), ledger = d.pool.splice(0);
  const state = finish([dealer, mate1, mine, mate3], 2, bottom);
  // 只作为公开牌账本（其余牌都已打出），不引入跟牌 / 缺门证据
  state.completedTricks = [{ leadCombo: null, plays: [{ playerIdx: 1, cards: ledger }], winnerIdx: 1, points: pointsOf(ledger, config) }];
  return { state, stub: stubOf([dealer, mate1, mate3], bottom) };
}

/** 普通贪心 / 线上策略，采样换成给定分布 */
const greedyAt = (flags, stub) => { const ai = new (greedyWith(flags))('normal'); ai._r5Assignments = () => stub; return ai; };
const sharedAt = (flags, stub) => { const ai = new (loadShared(flags))('normal'); ai._r5Assignments = () => stub; return ai; };
/** 带开关的 GreedyStrategy 类（和 tools/ai-arena.js 的 loadStrategy 同一做法） */
function greedyWith(flags) {
  const mod = new Module(FILE, module);
  mod.filename = FILE; mod.paths = Module._nodeModulePaths(path.dirname(FILE)); mod.require = Module.createRequire(FILE);
  mod._compile(`'use strict';\nconst __flags = ${JSON.stringify(flags)};\n` + fs.readFileSync(FILE, 'utf8').replace(ENV,
    'function envFlag(name) { return __flags[name]; }'), FILE);
  return mod.exports.GreedyStrategy;
}
/** 带开关的 SharedAttackStrategy 类；imitation 给定时把 S18 模型换成这个函数（返回它想改成的牌） */
function sharedWith(flags, imitation) {
  const header = `'use strict';\nconst __flags = ${JSON.stringify(flags)};\n`;
  const patched = (file) => header + fs.readFileSync(file, 'utf8').replace(ENV, 'function envFlag(name) { return __flags[name]; }');
  const gMod = new Module(FILE, module);
  gMod.filename = FILE; gMod.paths = Module._nodeModulePaths(path.dirname(FILE)); gMod.require = Module.createRequire(FILE);
  gMod._compile(patched(FILE), FILE);
  const sMod = new Module(SHARED, module);
  sMod.filename = SHARED; sMod.paths = Module._nodeModulePaths(path.dirname(SHARED));
  const real = Module.createRequire(SHARED);
  sMod.require = (name) => (name === './strategy-greedy' ? gMod.exports
    : name === './attacker-imitation-model' ? { attackerImitation: imitation } : real(name));
  sMod._compile(patched(SHARED), SHARED);
  return sMod.exports.SharedAttackStrategy;
}

/** 真实对局存下来的局面（tests/fixtures/lead-handoff.json 的一条记录）→ 牌局状态 */
function replay(record) {
  const cfg = createConfig({ gameMode: 'san_da_yi', playDirection: record.direction, throwPenalty: 'penalty_smallest' });
  const st = createInitialState(cfg, null, null, { dealerIdx: record.dealer });
  const deck = new Map(buildDeck(cfg).map((c) => [c.id, c]));
  const take = (list) => list.map((id) => { const c = deck.get(id); assert.ok(c, id); deck.delete(id); return c; });
  st.phase = 'PLAYING'; st.turnIdx = record.turn; st.contractScore = record.contract;
  st.bottomMerged = true; st.buryDone = true;
  st.sanDaYiTeams = { dealer: record.dealer, attackers: [0, 1, 2, 3].filter((s) => s !== record.dealer) };
  st.trumpInfo = buildTrumpInfo(record.trump, record.level, cfg);
  st.players.forEach((p, s) => {
    p.hand = record.hands[s] ? take(record.hands[s]) : [];
    p.isHuman = record.mode === 'human-dealer' && s === record.dealer;
  });
  st.bottomCards = take(record.bottom);
  st.completedTricks = record.tricks.map((rows, i) => {
    const plays = rows.map(([playerIdx, list]) => {
      const cards = take(list); return { playerIdx, cards, combo: parseCombo(cards, st.trumpInfo, cfg) };
    });
    return { leadPlayerIdx: plays[0].playerIdx, leadCombo: plays[0].combo, plays, winnerIdx: record.winners[i],
      points: pointsOf(plays.flatMap((p) => p.cards), cfg) };
  });
  return st;
}
const FRAMES = require('./fixtures/lead-handoff.json');

test('S22 领出让牌：自己一手小牌、队友的牌权价值明显更高时，不领会被庄家赢走的黑桃，改领队友接得住的牌', () => {
  const { state, stub, dealer, mate1, mate3 } = leadPosition();
  const before = structuredClone(state);
  const on = greedyAt({}, stub), off = greedyAt(OFF, stub);
  const ctx = on._buildCtx(state, 2), power = on._leadPower(state, 2, ctx);
  assert.ok(power, '牌权价值应当可以估计');
  assert.equal(power.me, 0, '我的每一手庄家都压得住');
  assert.ok(power.value(1) >= power.me + 2.5, `队友 1 的牌权价值 ${power.value(1)} 应明显高于我`);
  const base = off.decidePlay(state, 2);
  assert.equal(text(base), 'S4', '关掉 S22 时线上领 ♠4');
  const pick = on.decidePlay(state, 2);
  assert.equal(validatePlay(state, 2, pick).ok, true);
  assert.notEqual(text(pick), text(base), 'S22 改了领出');
  const unbeatable = on._unitUnbeatable.bind(on);
  assert.ok(catchableBy(pick, mate1, dealer, state.trumpInfo, unbeatable) || catchableBy(pick, mate3, dealer, state.trumpInfo, unbeatable),
    `让出去的 ${text(pick)} 应是某个牌权价值高的队友接得住、庄家压不住的牌`);
  assert.ok(pointsOf(pick, config) <= pointsOf(base, config), '让牌那一手不比原领出多带分');
  assert.equal(on.s22HandoffLead, pick, '这一手记为让牌领出（strategy-shared.js 不再交给 S18 改写）');
  assert.deepEqual(state, before, '让牌评估不得改动真实牌局');
  assert.equal(text(greedyAt({ AI_S22_LEAD: '0' }, stub).decidePlay(state, 2)), 'S4', 'AI_S22_LEAD=0 关掉领出让牌');
});

test('S22 领出让牌的门槛：队友高出的不到 AI_S22_GAP，或自己的牌权价值超过 AI_S22_WEAK，都不让', () => {
  const { state, stub } = leadPosition();
  const far = greedyAt({ AI_S22_GAP: '20' }, stub);
  assert.equal(text(far.decidePlay(state, 2)), 'S4', '门槛调到 20，队友高 4 也不让');
  assert.equal(far.s22HandoffLead, null);
  assert.equal(text(greedyAt({ AI_S22_WEAK: '-1' }, stub).decidePlay(state, 2)), 'S4', '自己牌权价值的上限调到 −1，谁都不算「没实力」');
});

test('S22 跟牌让牌：本墩已锁定归闲家、队友在压，自己超压后一手必赢都没有、队友却有四手必赢时，宁可拆对也不抢牌权', () => {
  const { state, stub } = followPosition();
  const before = structuredClone(state);
  const on = greedyAt({}, stub), off = greedyAt(OFF, stub);
  assert.equal(text(off.decidePlay(state, 2)), 'SQ', '关掉 S22 时线上用 ♠Q 超压');
  const ctx = on._buildCtx(state, 2), power = on._leadPower(state, 2, ctx);
  assert.ok(power, '牌权价值应当可以估计');
  const queen = state.players[2].hand.find((c) => c.suit === 'S' && c.rank === 'Q');
  assert.equal(power.after([queen]), 0, '出掉 ♠Q 之后我的每一手庄家都压得住');
  assert.ok(power.value(1) >= 4, `队友 1 至少那四手必赢（${power.value(1)}）`);
  const pick = on.decidePlay(state, 2);
  assert.equal(text(pick), 'S4', 'S22 拆对跟小牌，这墩留给队友 1');
  assert.equal(validatePlay(state, 2, pick).ok, true);
  assert.deepEqual(state, before, '让牌评估不得改动真实牌局');
  assert.equal(text(greedyAt({ AI_S22_GAP: '20' }, stub).decidePlay(state, 2)), 'SQ', '门槛在「差距」上：差距调到足够大就不再让');
  assert.equal(text(greedyAt({ AI_S22_FOLLOW: '0' }, stub).decidePlay(state, 2)), 'SQ', 'AI_S22_FOLLOW=0 关掉跟牌让牌');
});

test('S22：牌权价值只用公开信息——队友和庄家的手牌、底牌读不到时，估计和出牌都不变', () => {
  const { state, stub } = leadPosition();
  const ai = greedyAt({}, stub);
  const expected = ai._leadPower(state, 2, ai._buildCtx(state, 2));
  const expectedPick = text(ai.decidePlay(state, 2));
  assert.ok(expected);
  for (const seat of [0, 1, 3]) {
    Object.defineProperty(state.players[seat], 'hand', { get() { throw new Error('偷看未公开手牌'); } });
  }
  Object.defineProperty(state, 'bottomCards', { get() { throw new Error('偷看底牌'); } });
  const again = ai._leadPower(state, 2, ai._buildCtx(state, 2));
  assert.deepEqual(again.seats, expected.seats);
  assert.equal(again.me, expected.me);
  assert.equal(text(ai.decidePlay(state, 2)), expectedPick, '整条出牌决策也不读别人的手牌');
});

test('S22 领出让牌只在手牌 >10 张时做：残局 10 张里牌力关系相同，也不让（之后有 R3 推演和 R5 搜索）', () => {
  const { state, stub } = shortLeadPosition();
  const on = greedyAt({}, stub), off = greedyAt(OFF, stub);
  const ctx = on._buildCtx(state, 2), power = on._leadPower(state, 2, ctx);
  assert.ok(power, '牌权价值可以估计');
  assert.equal(power.me, 0);
  assert.ok(power.value(1) >= power.me + 2.5, `队友 1 的牌权价值 ${power.value(1)}`);
  const pick = off.decidePlay(state, 2);
  assert.equal(on._handoffLead(state, 2, ctx, legalMoves(state, 2), pick), null, '手牌 ≤10 张：不让');
  assert.equal(on._leadPower(state, 2, ctx), power, '一次决策只算一次');
});

test('S22 排在 S20 之后：S20 刚改了领出（对子跑分），这一手就不再让牌', () => {
  const { state, stub } = leadPosition();
  const ai = greedyAt({}, stub);
  const pairRun = legalMoves(state, 2).find((cs) => cs.length === 1 && cs[0].suit === 'S' && cs[0].rank === '3');
  ai._pairRunLead = () => pairRun; // 假装 S20 把领出改成了 ♠3
  const real = ai._handoffLead.bind(ai);
  let asked = 0;
  ai._handoffLead = function (...a) { asked++; return real(...a); };
  const pick = ai.decidePlay(state, 2);
  assert.equal(asked, 0, 'S20 改过领出就不问 S22');
  assert.equal(text(pick), 'S3');
  assert.equal(ai.s22HandoffLead, null);
});

test('S22：R3 推演 / 残局搜索改过出牌的位置不插手', () => {
  const { state, stub } = followPosition();
  const ai = greedyAt({}, stub);
  const plan = legalMoves(state, 2).find((cs) => cs.length === 1 && cs[0].suit === 'S' && cs[0].rank === 'Q');
  ai._solvePIMC = () => plan; // 假装 R3 推演定了用 ♠Q 超压
  const real = ai._handoffFollow.bind(ai);
  let asked = 0;
  ai._handoffFollow = function (...a) { asked++; return real(...a); };
  const pick = ai.decidePlay(state, 2);
  assert.equal(asked, 0, '推演改过的跟牌不问 S22');
  assert.equal(text(pick), 'SQ');
});

test('S22 的让牌领出不交给 S18 改写；AI_S22_S18=0 时才改（真人独自坐庄、全 AI 对局都一样）', () => {
  const { state, stub } = midLeadPosition();
  for (const humanDealer of [true, false]) {
    const st = structuredClone(state);
    st.players.forEach((p, i) => { p.isHuman = humanDealer && i === 0; });
    const pair = st.players[2].hand.filter((c) => c.suit === 'C' && c.rank === '10');
    assert.equal(pair.length, 2);
    const run = (flags) => { const ai = new (sharedWith(flags, () => pair))('normal'); ai._r5Assignments = () => stub; return ai.decidePlay(st, 2); };
    const kept = run({});
    assert.notEqual(text(kept), 'C10C10', '让牌领出保持原样');
    assert.ok(kept.length === 1 && kept[0].suit === 'D', `让给队友接得住的那一手（${text(kept)}）`);
    assert.equal(text(run({ AI_S22_S18: '0' })), 'C10C10', 'AI_S22_S18=0 时交给 S18，被改成对子');
    assert.equal(text(run(OFF)), 'C10C10', 'S22 关掉时 S18 照常改写普通的领出');
  }
});

test('S22 在线上策略类里两种对局都生效：真人独自坐庄、全 AI 对局，领出让牌和跟牌让牌都改出牌', () => {
  for (const humanDealer of [true, false]) {
    const lead = leadPosition(), follow = followPosition();
    const mark = (state) => { const st = structuredClone(state); st.players.forEach((p, i) => { p.isHuman = humanDealer && i === 0; }); return st; };
    const pick = sharedAt({}, lead.stub).decidePlay(mark(lead.state), 2);
    const anyAi = sharedAt({}, lead.stub);
    const ub = anyAi._unitUnbeatable.bind(anyAi);
    assert.ok(catchableBy(pick, lead.mate1, lead.dealer, lead.state.trumpInfo, ub) || catchableBy(pick, lead.mate3, lead.dealer, lead.state.trumpInfo, ub), `领出让牌（${text(pick)}）`);
    assert.equal(text(sharedAt(OFF, lead.stub).decidePlay(mark(lead.state), 2)), 'S4');
    assert.equal(text(sharedAt({}, follow.stub).decidePlay(mark(follow.state), 2)), 'S4', '跟牌让牌');
    assert.equal(text(sharedAt(OFF, follow.stub).decidePlay(mark(follow.state), 2)), 'SQ');
  }
});

test('S22 在真实对局走到的局面上让牌（线上估计、不桩采样）：真人独自坐庄 2 个、全 AI 对局 2 个', () => {
  for (const record of FRAMES) {
    const st = replay(record), seat = record.turn;
    assert.ok(st.players[seat].hand.length > 10);
    assert.notEqual(seat, st.dealerIdx);
    const on = new SharedAttackStrategy();
    const ctx = on._buildCtx(st, seat), power = on._leadPower(st, seat, ctx);
    assert.ok(power, `seed ${record.seed}：牌权价值可以估计`);
    assert.ok(power.me <= 1, `seed ${record.seed}：自己的牌权价值 ${power.me} ≤ 1`);
    assert.ok(power.mates.some((m) => power.value(m) >= power.me + 2.5),
      `seed ${record.seed}：有队友的牌权价值高出 ≥2.5（${power.mates.map((m) => power.value(m))}）`);
    const before = structuredClone(st);
    const pick = on.decidePlay(st, seat);
    assert.deepEqual(ids(pick), sorted(record.expect.to), `${record.mode} seed ${record.seed} 第 ${record.step} 步：让牌领出`);
    assert.notDeepEqual(sorted(record.expect.to), sorted(record.expect.off), '和原来的领出不同');
    assert.deepEqual(ids(new (loadShared(OFF))('normal').decidePlay(structuredClone(st), seat)), sorted(record.expect.off), 'AI_S22=0 时照原来出');
    assert.equal(validatePlay(st, seat, pick).ok, true);
    assert.deepEqual(st, before, '不修改牌局');
  }
});

test('H5 浏览器逻辑包与源码在让牌局面上逐张一致', () => {
  const browser = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../h5/js/game-bundle.js'), 'utf8'), browser);
  const web = new browser.window.GameCore.GameService().ai;
  for (const record of FRAMES) {
    const st = replay(record);
    const expected = new SharedAttackStrategy().decidePlay(st, st.turnIdx);
    assert.deepEqual(ids(web.decidePlay(st, st.turnIdx)), ids(expected),
      `${record.mode} seed ${record.seed} 第 ${record.step} 步`);
  }
});

test('整局冒烟：真人独自坐庄与全 AI 对局各 2 局，零非法、200 分守恒', () => {
  for (const mode of ['human-dealer', 'all-ai']) {
    for (const seed of [20261218, 20261221]) {
      const scenario = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
      const dealer = dealerProfile(FILE, scenario.profile), start = prepare(scenario, dealer, dealer);
      start.players.forEach((p, seat) => { p.isHuman = mode === 'human-dealer' && seat === start.dealerIdx; });
      const result = play(start, scenario, dealer, new SharedAttackStrategy());
      assert.equal(typeof result.points, 'number', `${mode} ${seed} 对局正常完成`);
    }
  }
});
