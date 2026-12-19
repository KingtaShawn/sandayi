'use strict';
// S21 回归（默认开，AI_S21=0 关）：真人独自坐庄时，闲家拿到牌权、手里有「到这一手为止一张都没出过」的副门的 A，就先出 A
// （docs/AI-LONG-TERM-UPGRADE.md「S21」）。用真实对局走到固定局面验证：
//   · 出 A 形态（缺省）：三个座位都在没出过的副门里有 A 就先出 A（两张都在一起出对 A）；AI_S21_SEAT 可以限座位；
//     不交给 S18 改回对子；出过的门、主牌、庄家已示缺的门、跟牌、庄家、easy 都不出；
//   · 换牌形态（AI_S21_MODE=probe，第一版）：贪心要领那门的对子/甩牌时改成同门最小的无分散单，其他领出不动；
//   · 加分形态（AI_S21_MODE=bonus）：单元上给探子加分；
//   · AI_S21=0 和原来逐牌相同；全 AI 对局要 AI_S21_ALL=1 才生效；普通贪心同样受开关控制；不读别人的手牌和底牌；
//   · 浏览器 bundle 与源码一致；整局零非法且分守恒。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');
const { SharedAttackStrategy, canShareHands, isAiDealerTeam, readingProgress } = require('../miniprogram/ai/strategy-shared');
const { GameService } = require('../miniprogram/services/game-service');
const { createConfig } = require('../miniprogram/engine/config');
const { buildTrumpInfo } = require('../miniprogram/engine/trump');
const { domainOf, parseCombo, pointsOf, strengthInDomain } = require('../miniprogram/engine/combo');
const { pointValue } = require('../miniprogram/engine/card');
const { validatePlay } = require('../miniprogram/engine/validate');
const { transition } = require('../miniprogram/core/statemachine');
const { prepare, dealerProfile, loadStrategy } = require('../tools/ai-arena');
const { loadShared, imitationDealer } = require('../tools/human-imitation');
const cal = require('../tools/human-style-calibrate');
const AM = require('../miniprogram/ai/attacker-imitation-model');
const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');
const SUITS = ['S', 'H', 'C', 'D'];
const OFF = { AI_S21: '0' };                                  // 关：原来的打法
const PROBE = { AI_S21_MODE: 'probe' };                       // 第一版：换成同门最小的无分散单
const keyOf = (cs) => cs.map((c) => c.id).sort().join('+');
const ids = (cs) => Array.from(cs, (c) => c.id);
const name = (c) => (c.isJoker ? c.rank : { S: '♠', H: '♥', C: '♣', D: '♦' }[c.suit] + c.rank);
const names = (cs) => cs.map(name).join('');

/** 真人当庄模式的一局开头（庄家座位标成真人） */
function position(seed) {
  const scenario = { seed, profile: 'normal', firstBidder: seed % 4, direction: 'counterclockwise' };
  const dealer = dealerProfile(FILE, scenario.profile), st = prepare(scenario, dealer, dealer);
  st.players.forEach((p, seat) => { p.isHuman = seat === st.dealerIdx; });
  return st;
}
/** 从 position(seed) 起全桌用普通贪心走 step 步（不经过 S18 / S21），停在那一帧 */
function frameAt(seed, step) {
  let st = position(seed);
  const plain = new GreedyStrategy();
  for (let i = 0; i < step && st.phase === 'PLAYING'; i++) st = transition(st, { type: 'PLAY', playerIdx: st.turnIdx, cards: plain.decidePlay(st, st.turnIdx), ts: 0 });
  assert.equal(st.phase, 'PLAYING', '牌局应还没结束');
  assert.equal(st.currentTrick, null, '这一帧是领出');
  assert.notEqual(st.turnIdx, st.dealerIdx, '轮到闲家出牌');
  return st;
}
/** 到这一帧为止一张都没出过的副门 */
function freshSuits(st) {
  const played = { S: 0, H: 0, C: 0, D: 0 };
  for (const t of st.completedTricks) for (const p of t.plays) for (const c of p.cards) {
    const d = domainOf(c, st.trumpInfo);
    if (d !== 'TRUMP') played[d]++;
  }
  return SUITS.filter((s) => !played[s] && s !== st.trumpInfo.trumpSuit);
}
/** 某一门里按换牌形态该领的那张：最小的无分散单（top 时最大的）；没有就返回 null */
function probeOf(st, seat, suit, top = false) {
  const hand = st.players[seat].hand, mine = hand.filter((h) => domainOf(h, st.trumpInfo) === suit);
  return mine.filter((h) => pointValue(h, st.config) === 0 && !mine.some((o) => o !== h && o.rank === h.rank))
    .reduce((a, h) => (!a || (top ? strengthInDomain(h, st.trumpInfo) > strengthInDomain(a, st.trumpInfo)
      : strengthInDomain(h, st.trumpInfo) < strengthInDomain(a, st.trumpInfo)) ? h : a), null);
}
/** 这个座位相对庄家的位置：按出牌顺序，庄家的下家（这一墩末家）是 3，上家（庄家第 2 个出）是 1，对家是 2 */
function seatOf(st, seat) {
  const order = st.playOrder || [0, 1, 2, 3];
  return (order.indexOf(st.dealerIdx) - order.indexOf(seat) + order.length) % order.length;
}
function seal(st, seats) {
  let reads = 0;
  seats.forEach((s) => Object.defineProperty(st.players[s], 'hand', { get() { reads++; throw Error('读取禁止的手牌'); } }));
  Object.defineProperty(st, 'bottomCards', { get() { reads++; throw Error('读取禁止的底牌'); } });
  return () => reads;
}
/** 按给定开关重新加载一份线上闲家（strategy-greedy.js 和 strategy-shared.js 都带上开关入口）；不传即默认 */
function withFlags(flags) {
  return new (loadShared(flags))('normal');
}

test('S21 单元（换牌 / 加分形态）：缺省的出 A 形态、关、只给辅助开关时都不认探子；probe 时只认「没出过的副门里最小的无分散单」——拆对、带分、出过的门、对子、庄家、末墩都不认', () => {
  const cfg = createConfig({ gameMode: 'san_da_yi', sanDaYiAllowTractor: false });
  const ti = buildTrumpInfo('C', '2', cfg);
  const C = (suit, rank) => ({ id: `0${suit}${rank}`, suit, rank, isJoker: false });
  // ♠ 有大有小、♥ 只有一组对子、♦ 两张散单里有一张带分
  const hand = [C('S', 'A'), C('S', 'K'), C('S', '9'), C('S', '4'), C('H', 'Q'), C('H', 'Q'), C('D', '7'), C('D', '5'), C('JOKER', 'BJ')];
  const state = { config: cfg, trumpInfo: ti, completedTricks: [], currentTrick: null, players: [{ hand: [] }, { hand }, { hand: [] }, { hand: [] }] };
  const played = (over) => ({ mem: { playedByDomain: { TRUMP: 6, S: 0, H: 0, C: 6, D: 0, ...over } }, knowledge: null, sdy: { isDealer: false, dealerIdx: 0 } });
  const ctx = played(); // ♠ ♥ ♦ 都一张没出过
  const variant = (a, cards, c = ctx, s = state) => a._freshSuitProbe(s, 1, cards, parseCombo(cards, ti, cfg), c);
  for (const a of [new GreedyStrategy('normal'), new SharedAttackStrategy('normal'), loadStrategy(FILE, OFF), loadStrategy(FILE, {}),
    loadStrategy(FILE, { AI_S21_TOP: '1' }), loadStrategy(FILE, { AI_S21_ALL: '1' }), loadStrategy(FILE, { AI_S21_SEAT: '3' })]) {
    for (const c of [hand[0], hand[3], hand[6], hand[4]]) assert.equal(variant(a, [c]), 0, '缺省（出 A 形态）、关、或只给辅助开关时不是探子');
  }
  const ai = loadStrategy(FILE, PROBE);
  assert.equal(variant(ai, [hand[3]]), 1, '♠4 是 ♠ 最小的无分散单（换牌形态下只作标记）');
  assert.equal(variant(ai, [hand[6]]), 1, '♦7 是 ♦ 最小的无分散单');
  for (const c of [hand[0], hand[1], hand[2]]) assert.equal(variant(ai, [c]), 0, `${c.rank} 不是 ♠ 最小的散单`);
  assert.equal(variant(ai, [hand[4]]), 0, '♥Q 要拆自己的对子');
  assert.equal(variant(ai, [hand[7]]), 0, '♦5 带分（♦7 才是探子）');
  assert.equal(variant(ai, [hand[8]]), 0, '主牌不算');
  assert.equal(variant(ai, [hand[4], hand[5]]), 0, '对子不算');
  assert.equal(variant(ai, [hand[3]], { ...ctx, sdy: { isDealer: true, dealerIdx: 1 } }), 0, '庄家领出不走这条');
  assert.equal(variant(ai, [hand[3]], ctx, { ...state, players: [{ hand: [] }, { hand: [hand[3]] }, { hand: [] }, { hand: [] }] }), 0, '末墩没有后续');
  assert.equal(variant(ai, [hand[3]], played({ S: 4 })), 0, '♠ 出过牌以后不再算');
  assert.equal(variant(ai, [hand[6]], played({ D: 9 })), 0, '♦ 出过牌以后不再算');
  assert.equal(variant(loadStrategy(FILE, { ...OFF, AI_S21_MODE: 'probe' }), [hand[3]]), 0, 'AI_S21=0 时换牌形态也不认探子');
  // 对照形态：AI_S21_TOP=1 改认最大的无分散单；AI_S21_MODE=bonus 给探子直接加分（按公开估计的庄家对子数微调）
  const top = loadStrategy(FILE, { ...PROBE, AI_S21_TOP: '1' });
  assert.equal(variant(top, [hand[0]]), 1, 'AI_S21_TOP=1：♠A');
  assert.equal(variant(top, [hand[3]]), 0, 'AI_S21_TOP=1：♠4 不再是探子');
  assert.equal(variant(top, [hand[4]]), 0, 'AI_S21_TOP=1：也不拆对');
  const bonus = loadStrategy(FILE, { AI_S21_MODE: 'bonus' });
  assert.equal(variant(bonus, [hand[3]]), 11, 'bonus 形态：10 + 2 × 0.5（没有公开记牌时按 0.5 组对子估）');
  const range = (pairs) => ({ pairs: { min: 0, max: 2, expected: pairs } });
  const k = { consistent: true, seats: [{ domains: new Map([['S', range(0.2)], ['D', range(1.1)]]) }] };
  assert.ok(Math.abs(variant(bonus, [hand[6]], { ...ctx, knowledge: k }) - 12.2) < 1e-9, 'bonus 形态：♦7 10 + 2 × 1.1，先探庄家更可能留对子的门');
  assert.ok(variant(bonus, [hand[6]], { ...ctx, knowledge: k }) > variant(bonus, [hand[3]], { ...ctx, knowledge: k }), '♦ 的加成应高于 ♠');
  assert.equal(variant(loadStrategy(FILE, { AI_S21_MODE: 'bonus', AI_S21_BONUS: '3' }), [hand[3]]), 4, 'AI_S21_BONUS 调加分形态的强度');
});

test('S21 单元（出 A 形态）：闲家领出、且座位在 AI_S21_SEATS 里（缺省三个座位）时，从没出过的副门里按 ♠♥♣♦ 找第一门有 A 的出 A（两张都在出对 A）——出过的门、主牌的 A、庄家已示缺的门、跟牌、庄家、easy、关都不出', () => {
  const cfg = createConfig({ gameMode: 'san_da_yi', sanDaYiAllowTractor: false });
  const ti = buildTrumpInfo('C', '2', cfg);
  const C = (suit, rank) => ({ id: `0${suit}${rank}`, suit, rank, isJoker: false });
  // ♠ 一张 A、♥ 没有 A、♦ 两张 A、♣（主牌）的 A 不算
  const hand = [C('S', 'A'), C('S', '9'), C('H', 'K'), C('H', '5'), C('D', 'A'), C('D', 'A'), C('C', 'A'), C('JOKER', 'BJ')];
  const state = { config: cfg, trumpInfo: ti, completedTricks: [], currentTrick: null, dealerIdx: 0, playOrder: [0, 1, 2, 3],
    players: [{ hand: [] }, { hand }, { hand }, { hand }] };
  const ctxAt = (over = {}) => ({ mem: { playedByDomain: { TRUMP: 6, S: 0, H: 0, C: 6, D: 0, ...over.mem } }, knowledge: null,
    sdy: { isDealer: false, dealerIdx: 0, voids: { dealer: new Set(), others: new Set() }, ...over.sdy } });
  // 普通贪心只在 AI_S21_ALL=1 时参与（线上闲家另在真人独自坐庄时参与）
  const ace = loadStrategy(FILE, { AI_S21_ALL: '1' });
  const pick = (seat, ctx, st = state) => ace._s21AceLead(st, seat, ctx);
  for (const seat of [1, 2, 3]) assert.deepEqual(ids(pick(seat, ctxAt())), ids([hand[0]]), `座位 ${seat}：缺省三个座位都出，♠ 先于 ♥ ♦，出 ♠A`);
  assert.deepEqual(ids(pick(1, ctxAt({ mem: { S: 4 } }))), ids([hand[4], hand[5]]), '♠ 出过了：♥ 没有 A，出 ♦ 的对 A');
  assert.equal(pick(1, ctxAt({ mem: { S: 4, H: 3, D: 2 } })), null, '有 A 的门都出过了：不出');
  assert.deepEqual(ids(pick(1, ctxAt({ sdy: { voids: { dealer: new Set(['S']), others: new Set() } } }))), ids([hand[4], hand[5]]), '庄家已示缺 ♠：跳过，出 ♦A♦A');
  assert.equal(pick(1, ctxAt({ sdy: { isDealer: true } })), null, '庄家领出不走这条');
  assert.equal(pick(1, ctxAt(), { ...state, currentTrick: { plays: [{ playerIdx: 3, cards: [hand[1]] }] } }), null, '跟牌不走这条');
  assert.equal(new (loadShared({ AI_S21_ALL: '1' }))('easy')._s21AceLead(state, 1, ctxAt()), null, 'easy 难度不走这条');
  for (const a of [new GreedyStrategy('normal'), new SharedAttackStrategy('normal'), loadStrategy(FILE, OFF), loadStrategy(FILE, { ...OFF, AI_S21_ALL: '1' }),
    loadStrategy(FILE, PROBE), loadStrategy(FILE, { AI_S21_MODE: 'bonus' })]) {
    assert.equal(a._s21AceLead(state, 1, ctxAt()), null, '关（或只给辅助开关 / 其他形态 / 不带 AI_S21_ALL 的普通贪心和不在出牌阶段的线上闲家）时不出 A');
  }
  // 座位：按 playOrder 算相对庄家的位置。playOrder [0,1,2,3]、庄家 0：座位 1 是下家（3），座位 2 是对家（2），座位 3 是上家（1）
  const only3 = loadStrategy(FILE, { AI_S21_ALL: '1', AI_S21_SEAT: '3' });
  assert.deepEqual(ids(only3._s21AceLead(state, 1, ctxAt())), ids([hand[0]]), 'AI_S21_SEAT=3：只有下家出');
  assert.equal(only3._s21AceLead(state, 2, ctxAt()), null, 'AI_S21_SEAT=3：对家不出');
  assert.equal(only3._s21AceLead(state, 3, ctxAt()), null, 'AI_S21_SEAT=3：上家不出');
  const only2 = loadStrategy(FILE, { AI_S21_ALL: '1', AI_S21_SEAT: '2' });
  assert.deepEqual(ids(only2._s21AceLead(state, 2, ctxAt())), ids([hand[0]]), 'AI_S21_SEAT=2：只有对家出');
  assert.equal(only2._s21AceLead(state, 1, ctxAt()), null, 'AI_S21_SEAT=2：下家不出');
  // 出牌顺序转过的局：庄家 2、playOrder [2,3,0,1]，它的下家是座位 3、上家是座位 1
  const turned = { ...state, dealerIdx: 2, playOrder: [2, 3, 0, 1] }, turnedCtx = ctxAt({ sdy: { isDealer: false, dealerIdx: 2, voids: { dealer: new Set(), others: new Set() } } });
  assert.deepEqual(ids(only3._s21AceLead(turned, 3, turnedCtx)), ids([hand[0]]), '下家是按 playOrder 算的，不是按座位号 +1');
  assert.equal(only3._s21AceLead(turned, 1, turnedCtx), null, '庄家的上家不出');
});

test('S21 出 A 形态：AI_S21=0 和原来逐牌相同；缺省时真人独自坐庄，闲家在没出过的副门里有 A 就先出 A（三个座位都是），S18 不把它改回对子；AI_S21_SEAT 可以限座位', () => {
  const on = new SharedAttackStrategy(), off = withFlags(OFF);
  // 47001 第 8 步（第 3 墩）：♠♥♣ 都没出过，领出的是庄家（座位 0）的下家，手里 ♣ 有 ♣A；原来领 ♣6♣6
  const st = frameAt(47001, 8);
  assert.equal(canShareHands(st, st.turnIdx), true);
  assert.equal(seatOf(st, st.turnIdx), 3, '领出的是庄家的下家');
  assert.deepEqual(freshSuits(st), ['S', 'H', 'C']);
  const ace = st.players[st.turnIdx].hand.filter((c) => !c.isJoker && c.suit === 'C' && c.rank === 'A');
  assert.equal(ace.length, 1, '手里有一张 ♣A');
  const old = off.decidePlay(structuredClone(st), st.turnIdx);
  assert.equal(names(old), '♣6♣6', 'AI_S21=0：原来的领出是对子');
  assert.deepEqual(ids(new GreedyStrategy().decidePlay(structuredClone(st), st.turnIdx)), ids(old), '关掉时线上闲家和普通贪心是同一手');
  const first = on.decidePlay(st, st.turnIdx);
  assert.equal(keyOf(first), keyOf(ace), `缺省：应领 ♣A，实际 ${names(first)}`);
  assert.equal(parseCombo(first, st.trumpInfo, st.config).type, 'single', '是单张');
  assert.equal(validatePlay(st, st.turnIdx, first).ok, true, '是合法出法');
  assert.deepEqual(withFlags({}).decidePlay(structuredClone(st), st.turnIdx), first, '不带开关 = 缺省');
  assert.deepEqual(withFlags({ AI_S21: '1', AI_S21_SEAT: '123' }).decidePlay(structuredClone(st), st.turnIdx), first, '显式 AI_S21=1、AI_S21_SEAT=123 = 缺省');
  assert.equal(names(withFlags({ AI_S21_SEAT: '3' }).decidePlay(structuredClone(st), st.turnIdx)), '♣A', 'AI_S21_SEAT=3：下家照出');
  assert.equal(names(withFlags({ AI_S21_SEAT: '12' }).decidePlay(structuredClone(st), st.turnIdx)), '♣6♣6', 'AI_S21_SEAT=12：下家不出');
  // 换牌形态在同一帧是另一手：probe 把 ♣6♣6 换成 ♣ 最小的无分散单
  assert.equal(names(withFlags(PROBE).decidePlay(structuredClone(st), st.turnIdx)), names([probeOf(st, st.turnIdx, 'C')]), '换牌形态：出 ♣ 最小的无分散单');

  // 47003 第 52 步（第 14 墩）：只剩 ♥ 没出过，下家手里有 ♥A；原来领 ♥10♥10（S18 把贪心的 ♥10 改成的对子）。
  // 真人闲家模型（S18）也会把 ♥A 改回 ♥10♥10——这条规则自己定的领出不交给它
  const late = frameAt(47003, 52);
  assert.equal(seatOf(late, late.turnIdx), 3, '领出的是庄家的下家');
  assert.deepEqual(freshSuits(late), ['H']);
  assert.equal(names(off.decidePlay(structuredClone(late), late.turnIdx)), '♥10♥10', 'AI_S21=0：原来的领出是对子');
  const pick = on.decidePlay(late, late.turnIdx);
  assert.equal(names(pick), '♥A', '缺省：出 ♥A');
  const rewritten = AM.attackerImitation(late, late.turnIdx, pick, 4);
  assert.ok(rewritten && names(rewritten) === '♥10♥10', 'S18 确实会把它改回对子');
  assert.equal(names(withFlags({ AI_S21_S18: '0' }).decidePlay(late, late.turnIdx)), names(rewritten), 'AI_S21_S18=0：又会被 S18 改回对子');
  assert.equal(names(withFlags({ AI_S18: '0' }).decidePlay(late, late.turnIdx)), '♥A', 'S18 关掉时同样是 ♥A');
  assert.equal(names(withFlags({ ...OFF, AI_S18: '0' }).decidePlay(structuredClone(late), late.turnIdx)), '♥10', 'AI_S21=0 且 S18 关掉：贪心原来的单张');

  // 上家、对家：47000 第 16 步是对家（♥ 没出过、手里有 ♥A，原来领 ♥Q♥Q），47010 第 4 步是上家（♥ 没出过、手里有 ♥A，
  // 原来领 ♦4♦4）。缺省都出 A；AI_S21_SEAT 不含这个座位时照旧
  for (const [seed, step, k, oldLead, fresh] of [[47000, 16, 2, '♥Q♥Q', ['H', 'C']], [47010, 4, 1, '♦4♦4', ['S', 'H', 'D']]]) {
    const at = frameAt(seed, step);
    assert.equal(seatOf(at, at.turnIdx), k, `${seed} 第 ${step} 步：领出的是庄家的${k === 1 ? '上家' : '对家'}`);
    assert.deepEqual(freshSuits(at), fresh);
    const held = at.players[at.turnIdx].hand.filter((c) => !c.isJoker && c.suit === 'H' && c.rank === 'A');
    assert.equal(held.length, 1, '手里有一张 ♥A');
    const base = off.decidePlay(structuredClone(at), at.turnIdx);
    assert.equal(names(base), oldLead, 'AI_S21=0：原来的领出');
    assert.equal(names(on.decidePlay(structuredClone(at), at.turnIdx)), '♥A', '缺省：这个座位也出 ♥A');
    assert.equal(names(withFlags({ AI_S21_SEAT: String(k) }).decidePlay(structuredClone(at), at.turnIdx)), '♥A', `AI_S21_SEAT=${k}：出 ♥A`);
    assert.equal(names(withFlags({ AI_S21_SEAT: k === 1 ? '23' : '13' }).decidePlay(structuredClone(at), at.turnIdx)), oldLead, '座位不在列表里：照旧');
  }
  // 本来就领 A 的不动：47004 第 12 步（对家）原来就领 ♥A；47021 第 4 步（下家）原来就领对 A ♥A♥A
  assert.equal(names(on.decidePlay(structuredClone(frameAt(47004, 12)), frameAt(47004, 12).turnIdx)), '♥A', '对家本来就是 ♥A');
  const pairAces = frameAt(47021, 4);
  assert.equal(seatOf(pairAces, pairAces.turnIdx), 3, '领出的是庄家的下家');
  assert.equal(names(off.decidePlay(structuredClone(pairAces), pairAces.turnIdx)), '♥A♥A', 'AI_S21=0：原来的领出就是对 A');
  assert.equal(names(on.decidePlay(pairAces, pairAces.turnIdx)), '♥A♥A', '两张 A 都在手里：出对 A');

  // 全 AI 对局（真人当闲家时的 AI 队友）和普通贪心：缺省不生效，要再加 AI_S21_ALL=1
  const allAI = structuredClone(st);
  allAI.players.forEach((p) => { p.isHuman = false; });
  assert.equal(isAiDealerTeam(allAI, allAI.turnIdx), true);
  const plain = on.decidePlay(structuredClone(allAI), allAI.turnIdx);
  assert.equal(names(plain), '♣6♣6', '全 AI 对局：缺省照旧领对子');
  assert.deepEqual(plain, off.decidePlay(structuredClone(allAI), allAI.turnIdx), '全 AI 对局：和关掉是同一手');
  assert.equal(names(withFlags({ AI_S21_ALL: '1', AI_S21_SEAT: '123' }).decidePlay(structuredClone(allAI), allAI.turnIdx)), '♣A', 'AI_S21_ALL=1：全 AI 对局也出 A，S18 不改');
  const byModel = AM.attackerImitation(allAI, allAI.turnIdx, ace, 4);
  assert.ok(['♣A', names(byModel || ace)].includes(names(withFlags({ AI_S21_ALL: '1', AI_S21_S18: '0' }).decidePlay(structuredClone(allAI), allAI.turnIdx))),
    'AI_S21_ALL=1 且 AI_S21_S18=0：交给 S18');
  assert.equal(names(withFlags({ ...OFF, AI_S21_ALL: '1' }).decidePlay(structuredClone(allAI), allAI.turnIdx)), '♣6♣6', 'AI_S21=0 时 AI_S21_ALL=1 也不生效');
  assert.equal(names(new GreedyStrategy().decidePlay(structuredClone(st), st.turnIdx)), '♣6♣6', '普通贪心（基准用的 GreedyStrategy）缺省不换牌');
  assert.equal(names(loadStrategy(FILE, { AI_S21_ALL: '1' }).decidePlay(structuredClone(st), st.turnIdx)), '♣A', 'AI_S21_ALL=1：普通贪心也出 A');
  assert.equal(names(loadStrategy(FILE, OFF).decidePlay(structuredClone(st), st.turnIdx)), '♣6♣6', '普通贪心关掉：不换牌');

  // 只用公开信息：藏起庄家手牌和底牌（共读还没开放的早期，另外两家的手牌也藏起），选择不变、一次都不读
  for (const at of [st, late, frameAt(47000, 16), frameAt(47010, 4), frameAt(47021, 4)]) {
    const expected = on.decidePlay(structuredClone(at), at.turnIdx), hidden = structuredClone(at);
    const reads = seal(hidden, readingProgress(at).stage ? [at.dealerIdx] : [0, 1, 2, 3].filter((s) => s !== at.turnIdx));
    assert.deepEqual(ids(on.decidePlay(hidden, hidden.turnIdx)), ids(expected), '选择不依赖别人的手牌和底牌');
    assert.equal(reads(), 0, '不该读别人的手牌或底牌');
  }
});

test('S21 换牌形态：AI_S21_MODE=probe 时真人独自坐庄，闲家本来要领没出过的副门的对子就改成同门最小的无分散单，其他领出不动，S18 不把它改回对子', () => {
  const on = withFlags(PROBE), off = withFlags(OFF);
  // 47003 第 8 步（第 3 墩）：♠♥♣ 都没出过，原来领 ♣J♣J；probe 改成 ♣7（♣ 最小的无分散单，♣J♣J 和 ♣9 都不是）
  const early = frameAt(47003, 8);
  assert.equal(canShareHands(early, early.turnIdx), true);
  assert.deepEqual(freshSuits(early), ['S', 'H', 'C']);
  const old = off.decidePlay(structuredClone(early), early.turnIdx);
  assert.equal(parseCombo(old, early.trumpInfo, early.config).type, 'pair', 'AI_S21=0：原来的领出是对子');
  const first = on.decidePlay(early, early.turnIdx);
  assert.equal(keyOf(first), keyOf([probeOf(early, early.turnIdx, 'C')]), `probe：应领 ♣7，实际 ${names(first)}`);
  assert.equal(pointsOf(first, early.config), 0, '不带分');
  assert.equal(validatePlay(early, early.turnIdx, first).ok, true, '是合法出法');
  assert.equal(keyOf(withFlags({ ...PROBE, AI_S21_TOP: '1' }).decidePlay(structuredClone(early), early.turnIdx)), keyOf([probeOf(early, early.turnIdx, 'C', true)]), 'AI_S21_TOP=1：换成同门最大的无分散单 ♣Q');

  // 47005 第 12 步（第 4 墩）：♠♥♦ 没出过，原来领 ♦A♦A；probe 改成 ♦4。真人闲家模型（S18）会把它改回 ♦A♦A——探子不交给它
  const st = frameAt(47005, 12);
  assert.deepEqual(freshSuits(st), ['S', 'H', 'D']);
  const probe = [probeOf(st, st.turnIdx, 'D')];
  assert.equal(names(probe), '♦4', '♦ 最小的无分散单是 ♦4');
  const old2 = off.decidePlay(structuredClone(st), st.turnIdx);
  assert.equal(names(old2), '♦A♦A', 'AI_S21=0：原来的领出是对子');
  const pick = on.decidePlay(st, st.turnIdx);
  assert.equal(keyOf(pick), keyOf(probe), 'probe：出 ♦4');
  const rewritten = AM.attackerImitation(st, st.turnIdx, pick, 4);
  assert.ok(rewritten && keyOf(rewritten) !== keyOf(pick) && parseCombo(rewritten, st.trumpInfo, st.config).type === 'pair', '模型确实更愿意领对子');
  assert.equal(keyOf(withFlags({ ...PROBE, AI_S21_S18: '0' }).decidePlay(st, st.turnIdx)), keyOf(rewritten), 'AI_S21_S18=0：探子又会被 S18 改回对子');
  assert.equal(keyOf(withFlags({ ...PROBE, AI_S18: '0' }).decidePlay(st, st.turnIdx)), keyOf(pick), 'S18 关掉时同样是探子');
  assert.equal(names(withFlags({ ...OFF, AI_S21_S18: '0' }).decidePlay(structuredClone(st), st.turnIdx)), '♦A♦A', 'AI_S21=0 时 AI_S21_S18=0 也不换牌');
  const bonusTop = withFlags({ AI_S21_MODE: 'bonus', AI_S21_TOP: '1' }).decidePlay(structuredClone(st), st.turnIdx);
  assert.ok(['S', 'H', 'D'].some((s) => keyOf(bonusTop) === keyOf([probeOf(st, st.turnIdx, s, true)])), `加分形态 + 领最大散单：领某一门最大的无分散单，实际 ${names(bonusTop)}`);

  // 这条规则只管「没出过的副门」的对子/甩牌：47003 第 24 步只剩 ♥ 没出过，原来要领的 ♠7♠7 是出过的门的对子，原样出；
  // 47004 第 12 步原来本来就领单张 ♥A（♥ 没出过），也不动——不把它改成最小的散单
  const playedPair = frameAt(47003, 24);
  assert.deepEqual(freshSuits(playedPair), ['H']);
  const kept = on.decidePlay(playedPair, playedPair.turnIdx);
  assert.equal(keyOf(kept), keyOf(off.decidePlay(structuredClone(playedPair), playedPair.turnIdx)), '出过的门的对子照旧领');
  assert.equal(parseCombo(kept, playedPair.trumpInfo, playedPair.config).type, 'pair', '仍是那手对子');
  const ownSingle = frameAt(47004, 12);
  assert.deepEqual(freshSuits(ownSingle), ['H', 'D']);
  const single = on.decidePlay(ownSingle, ownSingle.turnIdx);
  assert.equal(keyOf(single), keyOf(off.decidePlay(structuredClone(ownSingle), ownSingle.turnIdx)), '本来就领单张的不动');
  assert.equal(single.length, 1, '仍是单张');

  // 全 AI 对局（真人当闲家时的 AI 队友）和普通贪心：要再加 AI_S21_ALL=1
  const allAI = structuredClone(st);
  allAI.players.forEach((p) => { p.isHuman = false; });
  assert.equal(isAiDealerTeam(allAI, allAI.turnIdx), true);
  const plain = on.decidePlay(structuredClone(allAI), allAI.turnIdx);
  assert.equal(parseCombo(plain, allAI.trumpInfo, allAI.config).type, 'pair', '全 AI 对局：probe 也照旧领对子');
  assert.equal(keyOf(plain), keyOf(off.decidePlay(structuredClone(allAI), allAI.turnIdx)), '全 AI 对局：和关掉是同一手');
  assert.equal(keyOf(withFlags({ AI_S21_ALL: '1', AI_S21_MODE: 'probe' }).decidePlay(structuredClone(allAI), allAI.turnIdx)), keyOf(probe), 'AI_S21_ALL=1：全 AI 对局也换牌，S18 不改');
  assert.equal(keyOf(withFlags({ AI_S21_ALL: '1', AI_S21_MODE: 'probe', AI_S21_S18: '0' }).decidePlay(structuredClone(allAI), allAI.turnIdx)),
    keyOf(AM.attackerImitation(allAI, allAI.turnIdx, probe, 4) || probe), 'AI_S21_ALL=1 且 AI_S21_S18=0：交给 S18');
  const plainPick = new GreedyStrategy().decidePlay(structuredClone(st), st.turnIdx);
  assert.equal(parseCombo(plainPick, st.trumpInfo, st.config).type, 'pair', '普通贪心（基准用的 GreedyStrategy）缺省不换牌');
  assert.equal(keyOf(loadStrategy(FILE, { AI_S21_ALL: '1', AI_S21_MODE: 'probe' }).decidePlay(structuredClone(st), st.turnIdx)), keyOf(probe), 'probe 且 AI_S21_ALL=1：普通贪心也换牌');
  assert.equal(parseCombo(loadStrategy(FILE, PROBE).decidePlay(structuredClone(st), st.turnIdx), st.trumpInfo, st.config).type, 'pair', '普通贪心只选 probe：不换牌');

  // 只用公开信息：藏起庄家手牌和底牌（共读还没开放的早期，另外两家的手牌也藏起），打开时的选择不变、一次都不读
  for (const at of [early, st, playedPair, ownSingle]) {
    const expected = on.decidePlay(structuredClone(at), at.turnIdx), hidden = structuredClone(at);
    const reads = seal(hidden, readingProgress(at).stage ? [at.dealerIdx] : [0, 1, 2, 3].filter((s) => s !== at.turnIdx));
    assert.deepEqual(ids(on.decidePlay(hidden, hidden.turnIdx)), ids(expected), '选择不依赖别人的手牌和底牌');
    assert.equal(reads(), 0, '不该读别人的手牌或底牌');
  }
});

test('S21：整局冒烟——缺省和显式 AI_S21=1、AI_S21_SEAT=123 逐局相同；不生效的范围里和 AI_S21=0 逐局相同；各形态真人独自坐庄和全 AI 对局都正常打完、分守恒', () => {
  assert.ok(new GameService().ai instanceof SharedAttackStrategy);
  const modes = [{}, { AI_S21: '1' }, { AI_S21_SEAT: '123' }, { AI_S21_SEAT: '3' }, PROBE, { AI_S21_MODE: 'bonus' }, { ...PROBE, AI_S21_TOP: '1' }, { AI_S21_ALL: '1' }];
  for (const flags of [OFF, ...modes, ...modes.filter((m) => !m.AI_S21_ALL && m.AI_S21_MODE !== 'bonus').map((m) => ({ ...m, AI_S21_ALL: '1' }))]) {
    for (const allAI of [false, true]) {
      const scenario = { seed: 47005, profile: 'normal', firstBidder: 47005 % 4, direction: 'counterclockwise' };
      const prep = imitationDealer({ product: true }), start = prepare(scenario, prep, prep);
      const play = (f) => cal.playGame(start, 4242, imitationDealer({ product: true }), withFlags(f), { allAI });
      const res = play(flags);
      assert.equal(typeof res.dealerPts, 'number', `对局正常完成 ${JSON.stringify(flags)} allAI=${allAI}`);
      const bonus = flags.AI_S21_MODE === 'bonus', inactive = flags.AI_S21 === '0' || (allAI && !bonus && !flags.AI_S21_ALL);
      if (inactive) {
        assert.deepEqual(res, play(OFF), `不生效的范围里逐局相同 ${JSON.stringify(flags)} allAI=${allAI}`);
      } else if (!flags.AI_S21_ALL && [undefined, '1'].includes(flags.AI_S21) && !flags.AI_S21_MODE && [undefined, '123'].includes(flags.AI_S21_SEAT)) {
        assert.deepEqual(res, play({ AI_S21: '1', AI_S21_SEAT: '123' }), `缺省 = 显式打开、三个座位 ${JSON.stringify(flags)} allAI=${allAI}`);
      }
    }
  }
});

test('S21：H5 bundle（无 process 环境）缺省和源码一样出 A；沙箱里 AI_S21=0、限座位、换牌形态都和源码出同一张牌', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../h5/js/game-bundle.js'), 'utf8'), st = frameAt(47001, 8), across = frameAt(47000, 16), probeAt = frameAt(47005, 12);
  const browser = (env) => { const sandbox = { console, window: {}, ...(env ? { process: { env } } : {}) }; vm.runInNewContext(src, sandbox); return new sandbox.window.GameCore.GameService().ai; };
  const byDefault = new GameService().ai.decidePlay(st, st.turnIdx);
  assert.equal(names(byDefault), '♣A', '源码缺省出 A');
  assert.deepEqual(ids(browser().decidePlay(st, st.turnIdx)), ids(byDefault), 'bundle 缺省与源码一致');
  assert.equal(names(browser().decidePlay(across, across.turnIdx)), '♥A', 'bundle 缺省：对家也出 A');
  const off = withFlags(OFF).decidePlay(st, st.turnIdx);
  assert.equal(names(off), '♣6♣6', '源码 AI_S21=0 出对子');
  assert.deepEqual(ids(browser({ AI_S21: '0' }).decidePlay(st, st.turnIdx)), ids(off), 'bundle 带 AI_S21=0 时与源码一致');
  assert.deepEqual(ids(browser({ AI_S21_SEAT: '3' }).decidePlay(across, across.turnIdx)), ids(withFlags({ AI_S21_SEAT: '3' }).decidePlay(across, across.turnIdx)),
    'bundle 带 AI_S21_SEAT=3 时与源码一致');
  const probe = withFlags(PROBE).decidePlay(probeAt, probeAt.turnIdx);
  assert.equal(names(probe), '♦4', '源码换牌形态出探子');
  assert.deepEqual(ids(browser({ AI_S21_MODE: 'probe' }).decidePlay(probeAt, probeAt.turnIdx)), ids(probe), 'bundle 换牌形态与源码一致');
});
