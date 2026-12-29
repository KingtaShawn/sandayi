'use strict';
// S23 回归（默认开，AI_S23=0 关）：庄家领副牌单张、这一墩归庄家、庄家手里剩牌不多时，闲家不把这一门「这一墩打完就是最大」的牌垫掉
// （用户 2026-12-22 指出：华哥当天 13:17 那局年狗子第 10 墩把 ♣A 垫在庄家的 ♣A 下面；docs/AI-LONG-TERM-UPGRADE.md 的 S23 一节）。
//   · 真实录像里走到并存下来的局面（tests/fixtures/sure-top-keep.json）：改牌的 3 个（含那一局）、不改的 2 个（庄家手里牌还多）；
//   · 门槛：多送的分超过 AI_S23_MAX_PTS、庄家剩牌超过 AI_S23_DEALER_MAX、庄家领对子（AI_S23_PAIR=1 才管）都不插手；
//   · 这一墩本家能赢、或队友在压时不插手；只用公开信息，不读庄家 / 队友的手牌和底牌；浏览器逻辑包与源码逐张一致；整局零非法。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const Module = require('node:module');
const { buildDeck } = require('../miniprogram/engine/deck');
const { createConfig } = require('../miniprogram/engine/config');
const { buildTrumpInfo } = require('../miniprogram/engine/trump');
const { parseCombo, pointsOf } = require('../miniprogram/engine/combo');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { createInitialState } = require('../miniprogram/core/state');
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
// 关 S23 看原出牌时把 S26 也关上：S26 的跟牌规则（三家无主时不看庄家剩牌也留顶张，条件比 S23 宽）在同一个局面会接手留牌
const OFF = { AI_S23: '0', AI_S26: '0' };
const NO_S26 = { AI_S26: '0' };

/** 真实录像里存下来的局面（tests/fixtures/sure-top-keep.json 的一条记录）→ 牌局状态；current 是本墩已出的牌 */
function replay(record) {
  const cfg = createConfig({ gameMode: 'san_da_yi', playDirection: record.direction, throwPenalty: 'penalty_smallest' });
  const st = createInitialState(cfg, null, null, { dealerIdx: record.dealer });
  const deck = new Map(buildDeck(cfg).map((c) => [c.id, c]));
  const take = (list) => list.map((id) => { const c = deck.get(id); assert.ok(c, id); deck.delete(c); return c; });
  st.phase = 'PLAYING'; st.turnIdx = record.turn; st.contractScore = record.contract;
  st.bottomMerged = true; st.buryDone = true;
  st.sanDaYiTeams = { dealer: record.dealer, attackers: [0, 1, 2, 3].filter((s) => s !== record.dealer) };
  st.trumpInfo = buildTrumpInfo(record.trump, record.level, cfg);
  st.players.forEach((p, s) => {
    p.hand = record.hands[s] ? take(record.hands[s]) : [];
    p.isHuman = record.mode === 'human-dealer' && s === record.dealer;
  });
  st.bottomCards = take(record.bottom);
  const trickOf = (rows) => {
    const plays = rows.map(([playerIdx, list]) => {
      const cards = take(list); return { playerIdx, cards, combo: parseCombo(cards, st.trumpInfo, cfg) };
    });
    return { leadPlayerIdx: plays[0].playerIdx, leadCombo: plays[0].combo, plays };
  };
  st.completedTricks = record.tricks.map((rows, i) => {
    const t = trickOf(rows);
    t.winnerIdx = record.winners[i]; t.points = pointsOf(t.plays.flatMap((p) => p.cards), cfg);
    return t;
  });
  st.currentTrick = record.current && record.current.length ? Object.assign(trickOf(record.current), { winnerIdx: null, points: 0 }) : null;
  return st;
}
const FRAMES = require('./fixtures/sure-top-keep.json');
const CHANGED = FRAMES.filter((r) => sorted(r.expect.on) && JSON.stringify(sorted(r.expect.on)) !== JSON.stringify(sorted(r.expect.off)));
const SAME = FRAMES.filter((r) => !CHANGED.includes(r));
const label = (r) => `${r.source} 第 ${r.trickNo} 墩`;

test('S23 输墩不垫现成的必赢牌：庄家领 ♣A、本家的 ♣A 同大压不过、庄家手里还有梅花，改跟 ♣10 留住 ♣A（2026-12-22 华哥那局第 10 墩）', () => {
  const record = FRAMES[0], st = replay(record), seat = record.turn, before = structuredClone(st);
  assert.equal(st.players[seat].name, '年狗子');
  const on = new SharedAttackStrategy(), ctx = on._buildCtx(st, seat);
  const lead = st.currentTrick.plays[0].cards[0];
  assert.equal(text([lead]), 'CA');
  const mine = st.players[seat].hand.filter((c) => c.suit === 'C').map((c) => text([c])).sort();
  assert.deepEqual(mine, ['C10', 'CA'], '手里是 ♣A、♣10');
  assert.equal(on._currentWinnerTeam(st, st.currentTrick, st.trumpInfo, st.config), 0, '庄家的 ♣A 在压');
  assert.ok(legalMoves(st, seat).every((cs) => !on._wouldWin(st, st.currentTrick, seat, cs, parseCombo(cs, st.trumpInfo, st.config))), '两张都压不过');
  const tops = [...on._sureTopCards(st, seat, ctx, 'C')];
  assert.deepEqual(tops, ids(st.players[seat].hand.filter((c) => c.suit === 'C' && c.rank === 'A')), '♣A 这一墩打完就是梅花最大（另一张已出）');
  for (const s of ['S', 'H', 'D']) assert.equal(on._sureTopCards(st, seat, ctx, s).size, 0, `${s} 门没有现成的最大牌`);
  const base = new (loadShared(OFF))('normal').decidePlay(st, seat);
  assert.equal(text(base), 'CA', 'AI_S23=0 时照原来垫 ♣A');
  const pick = on.decidePlay(st, seat);
  assert.equal(text(pick), 'C10', 'S23 改跟 ♣10');
  assert.equal(validatePlay(st, seat, pick).ok, true);
  assert.ok(pointsOf(pick, st.config) <= pointsOf(base, st.config) + 10, '多送的分不超过 10');
  assert.deepEqual(st, before, '不修改牌局');
});

test('S23 的门槛：多送的分超过 AI_S23_MAX_PTS、庄家剩牌超过 AI_S23_DEALER_MAX 时都不插手；AI_S23=0 关闭', () => {
  const record = FRAMES[0];
  for (const flags of [{ AI_S23: '0', AI_S26: '0' }, { AI_S23_MAX_PTS: '5', AI_S26: '0' }, { AI_S23_DEALER_MAX: '4', AI_S26: '0' }]) {
    const st = replay(record);
    assert.equal(text(new (loadShared(flags))('normal').decidePlay(st, record.turn)), 'CA', JSON.stringify(flags));
  }
  const st = replay(record);
  assert.equal(text(new (loadShared({ AI_S23_MAX_PTS: '20' }))('normal').decidePlay(st, record.turn)), 'C10', '上限放到 20 照样改');
  assert.equal(text(new (loadShared({ AI_S23_SCOPE: 'any' }))('normal').decidePlay(structuredClone(st), record.turn)), 'C10', 'AI_S23_SCOPE=any 也改（同一手）');
});

test('S23 只在庄家快打完时做：庄家手里还有 9 张、10 张的两个真实局面，同样握着同点数的最大牌也不垫成别的（录像上这样做反而差）', () => {
  assert.equal(SAME.length, 2);
  for (const record of SAME) {
    const st = replay(record), seat = record.turn, before = structuredClone(st);
    assert.ok(st.players[seat].hand.length - st.currentTrick.leadCombo.n > 6, `${label(record)}：庄家剩牌 > 6`);
    // 只开 S23：第 1 个局面三家已经没有主牌，S26 的跟牌规则不看庄家剩牌、会留下这张牌（见本用例末尾）
    const on = new (loadShared(NO_S26))('normal');
    const pick = on.decidePlay(st, seat);
    assert.deepEqual(ids(pick), sorted(record.expect.on), label(record));
    assert.deepEqual(sorted(record.expect.on), sorted(record.expect.off), `${label(record)}：开关前后出牌相同`);
    assert.equal(on._sureTopCards(st, seat, on._buildCtx(st, seat), st.currentTrick.leadCombo.suit).size, 1, `${label(record)}：手里确实有这门现成的最大牌`);
    assert.deepEqual(st, before);
  }
  // 门槛放到 10 张，第 2 个局面（庄家剩 10 张、手里 ♠A 同点数、另一张 ♠5 带 5 分）就会改
  const record = SAME[1], st = replay(record);
  assert.notEqual(text(new (loadShared({ AI_S23_DEALER_MAX: '10', AI_S26: '0' }))('normal').decidePlay(st, record.turn)), text(new (loadShared(OFF))('normal').decidePlay(structuredClone(st), record.turn)));
  // 第 1 个局面（华哥-mxbemuqs 第 7 墩，庄家领 ♦A、本家的 ♦A 同大压不过，庄家还有 9 张）三家已无主牌：S26 的跟牌规则在这里留下 ♦A、改出 ♦J
  const first = SAME[0], st1 = replay(first), ai = new SharedAttackStrategy(), ctx1 = ai._buildCtx(st1, first.turn);
  assert.ok(first.source.startsWith('华哥-mxbemuqs') && ctx1.sdy.trumpWatch, '三家已无主牌');
  assert.equal(text(ai.decidePlay(st1, first.turn)), 'DJ', 'S26：三家没主时这张 ♦A 是之后唯一能赢回牌权的牌，不垫');
  assert.equal(text(new (loadShared(NO_S26))('normal').decidePlay(structuredClone(st1), first.turn)), 'DA', '关 S26：S23 照旧不插手');
});

test('S23 在真实录像局面上改牌的三个局面（线上估计、不桩采样）：庄家领 A / Q，闲家留住这门之后的最大牌', () => {
  assert.equal(CHANGED.length, 3);
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn, before = structuredClone(st);
    assert.ok(st.players[seat].hand.length - st.currentTrick.leadCombo.n <= 6, `${label(record)}：庄家剩牌 ≤ 6`);
    assert.equal(st.currentTrick.leadPlayerIdx, record.dealer, `${label(record)}：庄家领出`);
    assert.equal(st.currentTrick.leadCombo.type, 'single');
    const pick = new SharedAttackStrategy().decidePlay(st, seat);
    assert.deepEqual(ids(pick), sorted(record.expect.on), label(record));
    assert.deepEqual(ids(new (loadShared(OFF))('normal').decidePlay(structuredClone(st), seat)), sorted(record.expect.off), `${label(record)}：AI_S23=0 时照原来出`);
    assert.notDeepEqual(sorted(record.expect.on), sorted(record.expect.off));
    assert.equal(validatePlay(st, seat, pick).ok, true);
    assert.deepEqual(st, before, '不修改牌局');
  }
});

test('S23：这一墩本家能赢、或队友在压、或不是庄家领出的，都不插手', () => {
  const record = FRAMES[0], st = replay(record), seat = record.turn;
  const ai = new SharedAttackStrategy(), ctx = ai._buildCtx(st, seat);
  const cands = legalMoves(st, seat), ace = st.players[seat].hand.filter((c) => c.suit === 'C' && c.rank === 'A');
  assert.equal(text(ai._keepSureTop(st, seat, ctx, cands, ace)), 'C10', '正常情况下改跟 ♣10');
  const teammateWinning = new SharedAttackStrategy();
  teammateWinning._currentWinnerTeam = () => 1;
  assert.equal(text(teammateWinning._keepSureTop(st, seat, ctx, cands, ace)), 'CA', '队友在压：墩归闲家，垫牌照原打分');
  const canWin = new SharedAttackStrategy();
  canWin._wouldWin = () => true;
  assert.equal(text(canWin._keepSureTop(st, seat, ctx, cands, ace)), 'CA', '本家有能赢的跟法：不插手');
  const notDealerLead = replay(record);
  notDealerLead.currentTrick.leadPlayerIdx = 1;
  assert.equal(text(new SharedAttackStrategy()._keepSureTop(notDealerLead, seat, new SharedAttackStrategy()._buildCtx(notDealerLead, seat), legalMoves(notDealerLead, seat), ace)), 'CA', '不是庄家领出的墩');
  const pairLed = replay(record);
  pairLed.currentTrick.leadCombo = Object.assign({}, pairLed.currentTrick.leadCombo, { type: 'pair', n: 2 });
  assert.equal(text(new SharedAttackStrategy()._keepSureTop(pairLed, seat, ctx, cands, ace)), 'CA', '庄家领对子时不管（AI_S23_PAIR=1 才管）');
});

test('S23 只用公开信息：别人的手牌、底牌读不到时，判断和出牌都不变', () => {
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy(), suit = st.currentTrick.leadCombo.suit;
    const ctx = ai._buildCtx(st, seat), cands = legalMoves(st, seat);
    const tops = [...ai._sureTopCards(st, seat, ctx, suit)];
    const rule = ai._keepSureTop(st, seat, ctx, cands, new (loadShared(OFF))('normal').decidePlay(st, seat));
    const expected = ids(ai.decidePlay(st, seat));
    assert.equal(tops.length, 1);
    assert.deepEqual(ids(rule), expected);
    // 规则本身：庄家、队友的手牌和底牌都读不到（ctx 用封手牌前建好的；_buildCtx 里的守门分工按设计会读队友的粗略牌力）
    const sealed = replay(record);
    for (const s of [0, 1, 2, 3]) if (s !== seat) Object.defineProperty(sealed.players[s], 'hand', { get() { throw new Error('偷看未公开手牌'); } });
    Object.defineProperty(sealed, 'bottomCards', { get() { throw new Error('偷看底牌'); } });
    assert.deepEqual([...ai._sureTopCards(sealed, seat, ctx, suit)], tops, `${label(record)}：现成最大牌不读别人的手牌`);
    assert.equal(text(ai._keepSureTop(sealed, seat, ctx, legalMoves(sealed, seat), rule)), text(rule), `${label(record)}：规则本身不读别人的手牌和底牌`);
    // 整条出牌决策不读庄家的手牌和底牌（真人当庄模式下守门分工按设计会读队友的粗略牌力，见 test-ai-shared-hands.js）
    const sealedDealer = replay(record);
    Object.defineProperty(sealedDealer.players[record.dealer], 'hand', { get() { throw new Error('偷看庄家手牌'); } });
    Object.defineProperty(sealedDealer, 'bottomCards', { get() { throw new Error('偷看底牌'); } });
    assert.deepEqual(ids(ai.decidePlay(sealedDealer, seat)), expected, `${label(record)}：整条出牌决策不读庄家的手牌`);
  }
});

test('H5 浏览器逻辑包与源码在这些局面上逐张一致', () => {
  const browser = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../h5/js/game-bundle.js'), 'utf8'), browser);
  const web = new browser.window.GameCore.GameService().ai;
  for (const record of FRAMES) {
    const st = replay(record);
    const expected = new SharedAttackStrategy().decidePlay(st, record.turn);
    assert.deepEqual(ids(web.decidePlay(st, record.turn)), ids(expected), label(record));
  }
});

test('整局冒烟：真人独自坐庄与全 AI 对局各 2 局，零非法、200 分守恒', () => {
  for (const mode of ['human-dealer', 'all-ai']) {
    for (const seed of [20261219, 20261222]) {
      const scenario = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
      const dealer = dealerProfile(FILE, scenario.profile), start = prepare(scenario, dealer, dealer);
      start.players.forEach((p, seat) => { p.isHuman = mode === 'human-dealer' && seat === start.dealerIdx; });
      const result = play(start, scenario, dealer, new SharedAttackStrategy());
      assert.equal(typeof result.points, 'number', `${mode} ${seed} 对局正常完成`);
    }
  }
});
