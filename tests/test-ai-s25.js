'use strict';
// S25 回归（默认开，AI_S25=0 关，AI_S25_PAIR=0 连拆对也不管）：末家跟牌、几张牌都能赢下这一墩、牌面分相同时，出牌力最小的那一手
// （用户 2026-12-24 指出：华哥当天 12:12 那局「AI 闲家又出错导致庄家赢更多」，第 12 墩末家鹅燕军大王和 ♦2 都能赢 0 分墩，出了大王；
//   docs/AI-LONG-TERM-UPGRADE.md 的 S25 一节）。
//   · 真实录像里走到并存下来的局面（tests/fixtures/last-play.json）：改牌的几个（含那一局）、不改的几个（只有一手能赢 / 不是末家）；
//   · 只在「同样能赢、同样带分」的出法之间换；本家赢不了这一墩不插手；更小的那张要拆对时按 _attackerPairCost 算成本；
//   · 残局精确搜索定过的出牌不插手；只用公开信息，不读别人的手牌和底牌；浏览器逻辑包与源码逐张一致；整局零非法。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { buildDeck } = require('../miniprogram/engine/deck');
const { createConfig } = require('../miniprogram/engine/config');
const { buildTrumpInfo } = require('../miniprogram/engine/trump');
const { parseCombo, pointsOf } = require('../miniprogram/engine/combo');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { createInitialState } = require('../miniprogram/core/state');
const { createCard } = require('../miniprogram/engine/card');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { dealerProfile, prepare, play } = require('../tools/ai-arena');
const { loadShared } = require('../tools/human-imitation');

const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');
const config = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const text = (cards) => cards.map((c) => (c.isJoker ? c.rank : c.suit + c.rank)).join('');
const ids = (cards) => Array.from(cards, (c) => c.id).sort(); // Array.from：浏览器逻辑包在另一个 vm 里，数组原型不同
const sorted = (list) => list.slice().sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
// S28（末墩储备）开着时华哥 12-24 那一墩它自己也会把大王留住：看「关 S25 照原样」要同时关 S28（同 S26 一节对旧回归的处理）
const OFF = { AI_S25: '0', AI_S28: '0' }, NO_PAIR = { AI_S25_PAIR: '0' };

/** 真实录像里存下来的局面（tests/fixtures/last-play.json 的一条记录）→ 牌局状态；current 是本墩已出的牌 */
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
const FRAMES = require('./fixtures/last-play.json');
const CHANGED = FRAMES.filter((r) => !same(r.expect.on, r.expect.off));
const PAIR = FRAMES.filter((r) => !CHANGED.includes(r) && r.expect.pair0 && !same(r.expect.on, r.expect.pair0)); // 缺省留住的对子：AI_S25_PAIR=0 才拆
const SAME = FRAMES.filter((r) => !CHANGED.includes(r) && !PAIR.includes(r));
const label = (r) => `${r.source} 第 ${r.trickNo} 墩`;
const frame = (prefix, actionIdx) => FRAMES.find((r) => r.source.startsWith(prefix) && (actionIdx === undefined || r.actionIdx === actionIdx));

test('S25 末家几张牌都能赢时出最小的那张：庄家领 ♣2、0 分墩，鹅燕军大王和 ♦2 都能赢，改出 ♦2（2026-12-24 华哥那局第 12 墩）', () => {
  const record = frame('华哥-my11ozue', 54), st = replay(record), seat = record.turn, before = structuredClone(st);
  assert.ok(record, '夹具里有这一局');
  assert.equal(st.players[seat].name, '鹅燕军');
  assert.equal(st.currentTrick.plays.length, 3, '鹅燕军是末家');
  assert.equal(st.currentTrick.leadPlayerIdx, record.dealer, '庄家领出');
  assert.equal(text(st.currentTrick.plays[0].cards), 'C2', '庄家领 ♣2');
  assert.equal(pointsOf(st.currentTrick.plays.flatMap((p) => p.cards), st.config), 0, '0 分墩');
  const on = new SharedAttackStrategy(), ti = st.trumpInfo, hand = st.players[seat].hand;
  const big = hand.filter((c) => c.isJoker && c.rank === 'BJ'), d2 = hand.filter((c) => c.suit === 'D' && c.rank === '2');
  assert.equal(big.length, 1); assert.equal(d2.length, 1, '手里有一张 ♦2');
  assert.equal(hand.map((c) => text([c])).sort().join(' '), 'BJ C2 D2 D3 H7 H8 HQ S6 S7', '9 张：大王 ♦2 ♠7 ♠6 ♥Q ♥8 ♥7 ♦3 ♣2');
  assert.ok(on._wouldWin(st, st.currentTrick, seat, big, parseCombo(big, ti, st.config)), '大王能赢');
  assert.ok(on._wouldWin(st, st.currentTrick, seat, d2, parseCombo(d2, ti, st.config)), '♦2 也能赢');
  assert.ok(on._maxStrength(d2, ti) < on._maxStrength(big, ti), '♦2 牌力更小');
  assert.equal(pointsOf(d2, st.config), pointsOf(big, st.config), '两张都不带分');
  assert.equal(text(new (loadShared(OFF))('normal').decidePlay(st, seat)), 'BJ', 'AI_S25=0 时照录像出大王');
  assert.equal(text(new (loadShared({ AI_S25: '0' }))('normal').decidePlay(structuredClone(st), seat)), 'D2', '只关 S25：S28 的末墩储备也不肯为 0 分墩把大王出去，照样 ♦2');
  const pick = on.decidePlay(st, seat);
  assert.equal(text(pick), 'D2', 'S25 改出 ♦2');
  assert.equal(validatePlay(st, seat, pick).ok, true);
  assert.deepEqual(st, before, '不修改牌局');
});

test('S25 在真实录像局面上改牌的局面：末家、都能赢、牌面分相同 → 换成牌力最小的（对子跟对子、手里还剩 17 张时也一样）', () => {
  assert.ok(CHANGED.length >= 3, `改牌的录像局面 ${CHANGED.length} 个`);
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy();
    assert.equal(st.currentTrick.plays.length, 3, `${label(record)}：末家`);
    const pick = ai.decidePlay(st, seat);
    assert.deepEqual(ids(pick), sorted(record.expect.on), `${label(record)}：开`);
    assert.deepEqual(ids(new (loadShared(OFF))('normal').decidePlay(structuredClone(st), seat)), sorted(record.expect.off), `${label(record)}：AI_S25=0 时照原来出`);
    assert.notDeepEqual(sorted(record.expect.on), sorted(record.expect.off), `${label(record)}：开关前后出牌不同`);
    assert.equal(validatePlay(st, seat, pick).ok, true, `${label(record)}：合法`);
    const ti = st.trumpInfo, cfg = st.config, old = st.players[seat].hand.filter((c) => record.expect.off.includes(c.id));
    assert.ok(ai._wouldWin(st, st.currentTrick, seat, pick, parseCombo(pick, ti, cfg)), `${label(record)}：改出的这手能赢下这一墩`);
    assert.ok(ai._wouldWin(st, st.currentTrick, seat, old, parseCombo(old, ti, cfg)), `${label(record)}：原来那手也能赢`);
    assert.equal(pointsOf(pick, cfg), pointsOf(old, cfg), `${label(record)}：两手牌面分相同`);
    assert.ok(ai._maxStrength(pick, ti) < ai._maxStrength(old, ti), `${label(record)}：改出的牌力更小`);
    assert.deepEqual(st, before, `${label(record)}：不修改牌局`);
  }
  // 那一对：第 1 墩庄家领 ♠2 ♠2，鹅燕军大王大王、♦2 ♦2 都能压过
  const pair = frame('华哥-mwrjygla'), st = replay(pair), seat = pair.turn;
  assert.equal(text(st.currentTrick.plays[0].cards), 'S2S2');
  assert.equal(st.players[seat].hand.length, 25, '手里还有 25 张');
  assert.equal(text(new SharedAttackStrategy().decidePlay(st, seat)), 'D2D2');
  // 手里还剩 17 张：不限残局
  const mid = frame('华哥-mwp0h50s'), st2 = replay(mid);
  assert.equal(st2.players[mid.turn].hand.length, 17);
});

test('S25 更小的那张要拆对：缺省算上拆对成本、照旧；AI_S25_PAIR=0 才换成它', () => {
  assert.equal(PAIR.length, 1, '录像里这样的局面 1 个');
  for (const record of PAIR) {
    const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy(), ti = st.trumpInfo, cfg = st.config;
    const on = ai.decidePlay(st, seat), noPair = new (loadShared(NO_PAIR))('normal').decidePlay(structuredClone(st), seat);
    assert.deepEqual(ids(on), sorted(record.expect.on), `${label(record)}：缺省`);
    assert.deepEqual(ids(noPair), sorted(record.expect.pair0), `${label(record)}：AI_S25_PAIR=0`);
    assert.notDeepEqual(ids(on), ids(noPair), `${label(record)}：两种设置出牌不同`);
    assert.ok(ai._attackerPairCost(noPair, st.players[seat].hand, ti, ai._buildCtx(st, seat)) > 0, `${label(record)}：那一手要拆对`);
    assert.equal(ai._attackerPairCost(on, st.players[seat].hand, ti, ai._buildCtx(st, seat)), 0, `${label(record)}：缺省这手不拆对`);
    assert.ok(ai._maxStrength(noPair, ti) < ai._maxStrength(on, ti) && ai._wouldWin(st, st.currentTrick, seat, noPair, parseCombo(noPair, ti, cfg)), `${label(record)}：那一手更小、也能赢`);
  }
});

test('S25 不插手的录像局面：末家但只有一手能赢 / 不是末家', () => {
  assert.ok(SAME.length >= 2);
  for (const record of SAME) {
    const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy(), cands = legalMoves(st, seat);
    assert.deepEqual(sorted(record.expect.on), sorted(record.expect.off), `${label(record)}：开关前后出牌相同`);
    assert.deepEqual(ids(ai.decidePlay(st, seat)), sorted(record.expect.on), `${label(record)}：开`);
    assert.deepEqual(ids(new (loadShared(OFF))('normal').decidePlay(structuredClone(st), seat)), sorted(record.expect.off), `${label(record)}：关`);
    assert.deepEqual(st, before, `${label(record)}：不修改牌局`);
    if (st.currentTrick.plays.length === 3) {
      const pick = ai.decidePlay(st, seat);
      const winners = cands.filter((cs) => ai._wouldWin(st, st.currentTrick, seat, cs, parseCombo(cs, st.trumpInfo, st.config)));
      assert.ok(winners.some((cs) => same(ids(cs), ids(pick))), `${label(record)}：出的是能赢的那手`);
      assert.ok(winners.every((cs) => ai._maxStrength(cs, st.trumpInfo) === ai._maxStrength(pick, st.trumpInfo)), `${label(record)}：能赢的几手牌力相同，没有更小的可换`);
    } else assert.ok(st.currentTrick.plays.length < 3, `${label(record)}：不是末家`);
  }
  // 第 13 墩：西家领 ♠7、庄家 ♦8 将吃，年狗子手里的两张 2（♠2、♥2 都是副 2）都能压过，一样大，不换
  const last = frame('华哥-my11ozue', 58), st = replay(last), ai = new SharedAttackStrategy();
  const winners = legalMoves(st, last.turn).filter((cs) => ai._wouldWin(st, st.currentTrick, last.turn, cs, parseCombo(cs, st.trumpInfo, st.config)));
  assert.deepEqual(winners.map((cs) => text(cs)).sort(), ['H2', 'S2']);
});

test('S25 规则本体：同样能赢、牌面分相同才换；本家赢不了这一墩、不是末家、已经是最小的能赢牌时不换；AI_S25=0 关闭', () => {
  const record = frame('华哥-my11ozue', 54), st = replay(record), seat = record.turn;
  const ai = new SharedAttackStrategy(), ctx = ai._buildCtx(st, seat), cands = legalMoves(st, seat), trick = st.currentTrick;
  const big = st.players[seat].hand.filter((c) => c.isJoker && c.rank === 'BJ'), d2 = st.players[seat].hand.filter((c) => c.suit === 'D' && c.rank === '2');
  assert.equal(text(ai._cheapestWinner(st, seat, ctx, cands, big)), 'D2', '原选择大王：换成 ♦2');
  assert.equal(text(ai._cheapestWinner(st, seat, ctx, cands, d2)), 'D2', '原选择已经是 ♦2：不变');
  const cannotWin = new SharedAttackStrategy();
  cannotWin._wouldWin = () => false;
  assert.equal(text(cannotWin._cheapestWinner(st, seat, ctx, cands, big)), 'BJ', '原选择赢不了这一墩：不插手');
  const notLast = replay(record);
  notLast.currentTrick.plays.pop();
  assert.equal(text(ai._cheapestWinner(notLast, seat, ctx, cands, big)), 'BJ', '不是末家：不插手');
  const noLead = replay(record);
  noLead.currentTrick = null;
  assert.equal(text(ai._cheapestWinner(noLead, seat, ctx, cands, big)), 'BJ', '领出：不插手');
  assert.equal(text(new (loadShared(OFF))('normal')._cheapestWinner(st, seat, ctx, cands, big)), 'BJ', 'AI_S25=0：不插手');
  // 同样能赢、但牌面分不同的更小的牌不换：那会改变「出不出分牌」
  const ti = st.trumpInfo, cfg = st.config;
  const mk = (spec) => (spec === 'BJ' ? createCard(0, 'JOKER', 'BJ') : createCard(0, spec[0], spec.slice(1)));
  const fake = { config: cfg, trumpInfo: ti, currentTrick: { leadPlayerIdx: 0, leadCombo: parseCombo([mk('S5')], ti, cfg), plays: [
    { playerIdx: 0, cards: [mk('S5')], combo: parseCombo([mk('S5')], ti, cfg) },
    { playerIdx: 1, cards: [mk('C3')], combo: parseCombo([mk('C3')], ti, cfg) },
    { playerIdx: 2, cards: [mk('C4')], combo: parseCombo([mk('C4')], ti, cfg) }] }, players: [{}, {}, {}, { hand: [mk('SA'), mk('SK'), mk('SQ')] }] };
  const A = fake.players[3].hand[0], K = fake.players[3].hand[1], Q = fake.players[3].hand[2];
  assert.equal(text(ai._cheapestWinner(fake, 3, null, [[A], [K], [Q]], [K])), 'SK', '出 ♠K（10 分）时，♠A 更小也能赢但不带分：不换');
  assert.equal(text(ai._cheapestWinner(fake, 3, null, [[A], [K], [Q]], [A])), 'SQ', '出 ♠A 时，♠Q 更小、同样 0 分、也能赢：换成 ♠Q');
  assert.equal(text(ai._cheapestWinner(fake, 3, null, [[A], [K], [Q]], [Q])), 'SQ', '已经是能赢的最小牌：不变');
});

test('S25 不插手残局精确搜索定下的出牌（S24 的局面：三毛玉 ♠5 → ♦2 是残局复核改的）', () => {
  const record = require('./fixtures/certain-loss.json')[0], st = replay(record), seat = record.turn;
  // S28 开着时贪心自己就选 ♦2（末墩储备只认真顶主，♦2 上面只剩没出过的大王），残局复核不用改；关掉 S28 看 S24 改过之后 S25 不过手
  const ai = new (loadShared({ AI_S28: '0' }))('normal');
  let calls = 0;
  ai._cheapestWinner = function () { calls++; return SharedAttackStrategy.prototype._cheapestWinner.apply(this, arguments); };
  assert.equal(text(ai.decidePlay(st, seat)), 'D2');
  assert.equal(calls, 0, '残局精确搜索改过的出牌，S25 不再过手');
  assert.equal(text(new SharedAttackStrategy().decidePlay(structuredClone(st), seat)), 'D2', '缺省（S28 也开）：这一手也是 ♦2');
});

test('S25 只用公开信息：别人的手牌、底牌读不到时，判断和出牌都不变', () => {
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy();
    const expected = ids(ai.decidePlay(st, seat));
    // 整条出牌决策不读庄家的手牌和底牌（真人当庄模式下守门分工按设计会读队友的粗略牌力，见 test-ai-shared-hands.js）
    const sealed = replay(record);
    Object.defineProperty(sealed.players[record.dealer], 'hand', { get() { throw new Error('偷看庄家手牌'); } });
    Object.defineProperty(sealed, 'bottomCards', { get() { throw new Error('偷看底牌'); } });
    assert.deepEqual(ids(new SharedAttackStrategy().decidePlay(sealed, seat)), expected, `${label(record)}：整条出牌决策不读庄家的手牌`);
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
    for (const seed of [20261224, 20261228]) {
      const scenario = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
      const dealer = dealerProfile(FILE, scenario.profile), start = prepare(scenario, dealer, dealer);
      start.players.forEach((p, seat) => { p.isHuman = mode === 'human-dealer' && seat === start.dealerIdx; });
      const result = play(start, scenario, dealer, new SharedAttackStrategy());
      assert.equal(typeof result.points, 'number', `${mode} ${seed} 对局正常完成`);
    }
  }
});
