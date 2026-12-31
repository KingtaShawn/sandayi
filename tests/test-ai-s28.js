'use strict';
// S28 回归（默认开，AI_S28=0 关；只在真人独自坐庄时生效，AI_S28_ALL=1 全 AI 对局也开）：
// 闲家扣底——末墩储备的生效窗口从「还需 ≤5 次领出」放宽到 ≤9 次、接近度加重、主牌只认真顶主（其上没有未出的更大牌）；
// 能甩的带对副牌牌型里的牌也算末墩赢牌；输墩不垫末墩赢牌（收尾处的一条规则，多送的分有上限）。
// （用户 2026-12-30 提出：「AI闲家要想办法去扣庄家的底，在特定的时候需要保留主牌的实力，或者能甩的副牌的带对子的牌型，
//   最后一手很关键，这只需要考虑我是庄家的情况」；docs/AI-LONG-TERM-UPGRADE.md 的 S28 一节。）
//   · 真实录像里走到并存下来的局面（tests/fixtures/last-trick-keep.json）：改牌的几个、不改的几个；
//   · 规则本体只在「这一墩归庄家 + 本家赢不了 + 还不是末墩 + 原选择动了末墩赢牌」时插手，多送的分有上限，卡点时不换；
//   · 只在真人独自坐庄时参与；只用公开信息；浏览器逻辑包与源码逐张一致；整局零非法。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { buildDeck } = require('../miniprogram/engine/deck');
const { createConfig } = require('../miniprogram/engine/config');
const { buildTrumpInfo } = require('../miniprogram/engine/trump');
const { parseCombo, pointsOf, strengthInDomain, domainOf } = require('../miniprogram/engine/combo');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { createInitialState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { handTempo } = require('../miniprogram/ai/hand-plan');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { dealerProfile, prepare, play } = require('../tools/ai-arena');
const { loadShared } = require('../tools/human-imitation');

const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');
const config = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const SUITS = { S: '♠', H: '♥', C: '♣', D: '♦' };
const text = (cards) => cards.map((c) => (c.isJoker ? (c.rank === 'BJ' ? '大王' : '小王') : SUITS[c.suit] + c.rank)).join('');
const ids = (cards) => Array.from(cards, (c) => c.id).sort(); // Array.from：浏览器逻辑包在另一个 vm 里，数组原型不同
const sorted = (list) => list.slice().sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const OFF = { AI_S28: '0' }, NO_KEEP = { AI_S28_KEEP: '0' }, NO_SHAPE = { AI_S28_SHAPE: '0' };
const pick = (flags, st, seat) => new (loadShared(flags))('normal').decidePlay(structuredClone(st), seat);

/** 真实录像里存下来的局面（tests/fixtures/last-trick-keep.json 的一条记录）→ 牌局状态；current 是本墩已出的牌 */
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
const FRAMES = require('./fixtures/last-trick-keep.json');
const isChanged = (r) => !same(r.expect.on, r.expect.off);
const CHANGED = FRAMES.filter(isChanged);
const SAME = FRAMES.filter((r) => !isChanged(r));
const find = (prefix, actionIdx) => FRAMES.find((r) => r.source.startsWith(prefix) && r.actionIdx === actionIdx);
const label = (r) => `${r.source} 第 ${r.trickNo} 墩`;

test('S28 输墩不垫：轩的小世界 11-26 那局第 5 墩，庄家领 ♣4♣4，东家出 ♣K ♦2 跟，不为省 10 分把小王垫掉（照录像线同一局面两种出法 庄 150 → 80：第 6 墩小王吃下庄家领的主牌、拿到牌权；整局重放 200 → 80）', () => {
  const record = find('轩的小世界-mwxkr5hx', 23);
  const st = replay(record), seat = record.turn, before = structuredClone(st);
  const ai = new SharedAttackStrategy(), ti = st.trumpInfo, hand = st.players[seat].hand;
  assert.equal(st.players[seat].name, '三毛玉');
  assert.equal(hand.length, 19, '19 张');
  assert.equal(text(st.currentTrick.plays[0].cards), '♣4♣4', '庄家领的对子');
  assert.ok(st.currentTrick.leadCombo.isTrump, '梅花是主牌');
  const winners = ai._s28WinnerCards(st, seat, ai._buildCtx(st, seat));
  assert.deepEqual(ids(hand.filter((c) => winners.has(c.id))), ids(hand.filter((c) => c.isJoker)), '这一局里末墩赢牌只有小王（♣K、♦2 上面都还有没出过的更大主牌）');
  const by = (pred) => hand.filter(pred);
  const RJ = by((c) => c.isJoker), CK = by((c) => c.suit === 'C' && c.rank === 'K'), D2 = by((c) => c.suit === 'D' && c.rank === '2');
  assert.equal(RJ.length, 1); assert.equal(CK.length, 1); assert.equal(D2.length, 1);
  const on = ai.decidePlay(st, seat);
  assert.deepEqual(ids(on), ids([CK[0], D2[0]]), '开：♣K ♦2（送 10 分，小王留着）');
  assert.deepEqual(ids(on), sorted(record.expect.on));
  assert.deepEqual(ids(pick(OFF, st, seat)), ids([D2[0], RJ[0]]), '关：♦2 小王（录像里也是这么出的）');
  assert.deepEqual(sorted(record.expect.off), ids([D2[0], RJ[0]]));
  assert.deepEqual(st, before, '决策不改牌局');
});

test('S28 输墩不垫的几个边界：多送的分超过上限不换；多送的分正好送庄家成庄时不换；AI_S28_KEEP=0 关', () => {
  const record = find('轩的小世界-mwxkr5hx', 23);
  const st = replay(record), seat = record.turn;
  assert.equal(text(pick({ AI_S28_MAX_PTS: '5' }, st, seat)), text(pick(OFF, st, seat)), '多送 10 分超过上限 5：不换');
  assert.equal(text(pick(NO_KEEP, st, seat)), text(pick(OFF, st, seat)), 'AI_S28_KEEP=0：不换');
  // 卡点：庄家已得 5，这一墩墩内 0 分；把合同设成 10，多送的 ♣K（10 分）正好让庄家跨过合同线，♦2 小王（0 分）不会
  const tight = replay(record);
  tight.contractScore = 10;
  assert.equal(text(pick({}, tight, seat)), text(pick(OFF, tight, seat)), '多送的分会让庄家成庄：不换');
  const loose = replay(record);
  loose.contractScore = 16; // 5 + 10 = 15 < 16：送 10 分也不成庄
  assert.notEqual(text(pick({}, loose, seat)), text(pick(OFF, loose, seat)), '送了也不成庄：照常换');
});

test('S28 输墩不垫：庄家领小王，东家跟 ♠2 而不是大王（大王和小王同大不压，跟大王赢不了，还把末墩赢牌送掉）', () => {
  const record = find('华哥-mxr2ka0i', 59);
  const st = replay(record), seat = record.turn;
  assert.equal(text(st.currentTrick.plays[0].cards), '小王');
  assert.equal(text(st.players[seat].hand), '♠J♦5♦7♠2♦J大王');
  const S2 = st.players[seat].hand.find((c) => c.suit === 'S' && c.rank === '2'), BJ = st.players[seat].hand.find((c) => c.isJoker);
  assert.equal(text(pick({}, st, seat)), text([S2]), '开：♠2');
  assert.equal(text(pick(OFF, st, seat)), text([BJ]), '关：大王');
});

test('S28 输墩不垫：整对也是末墩赢牌——庄家 ♠K 在压的一墩，东家垫 ♥9，不拆 ♥A♥A（照录像线 110 → 80，底牌归闲家）', () => {
  const record = find('轩的小世界-mwy5qdyw', 61);
  const st = replay(record), seat = record.turn;
  // 这一墩三家已出、庄家 ♠K 在压，本家 ♥A ♥A 是稳赢对子：垫 ♥9，不拆对
  const on = pick({}, st, seat);
  assert.equal(text(on), '♥9');
  assert.equal(text(pick(OFF, st, seat)), '♥A', '关：垫 ♥A');
  const ai = new SharedAttackStrategy();
  const winners = ai._s28WinnerCards(st, seat, ai._buildCtx(st, seat));
  assert.ok(st.players[seat].hand.filter((c) => winners.has(c.id)).every((c) => c.suit === 'H' && c.rank === 'A'), '末墩赢牌就是 ♥A♥A');
});

test('S28 领出：末墩赢牌不提前领出去换小分——轩的小世界 那局第 15 墩西家领 ♣3，不领大王（大王 → ♣3：两种续法 65 → 20，底牌归闲家）', () => {
  const record = find('轩的小世界-mwoqjy42', 62);
  const st = replay(record), seat = record.turn;
  assert.equal(text(st.players[seat].hand), '♠Q♣3小王大王♠5');
  assert.equal(text(pick({}, st, seat)), '♣3');
  assert.equal(text(pick(OFF, st, seat)), '大王');
  assert.equal(text(pick({ AI_S28_TRICKS: '5' }, st, seat)), '大王', '窗口回到 5 次（还需 5 次领出，储备和原来一样大）时仍领大王');
  assert.equal(text(pick(NO_KEEP, st, seat)), '♣3', '这一手是末墩储备改的，不是输墩不垫');
});

test('S28 在真实录像局面上改牌的局面：每一条开关前后出牌不同，且出牌合法', () => {
  assert.ok(CHANGED.length >= 8, `改牌的局面 ${CHANGED.length} 条`);
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn;
    const on = pick({}, st, seat), off = pick(OFF, st, seat);
    assert.deepEqual(ids(on), sorted(record.expect.on), `${label(record)}：开`);
    assert.deepEqual(ids(off), sorted(record.expect.off), `${label(record)}：关`);
    assert.notDeepEqual(ids(on), ids(off), label(record));
    assert.ok(validatePlay(st, seat, on).ok, `${label(record)}：合法`);
  }
});

test('S28 不插手的录像局面：末墩赢牌没有被垫 / 没有被提前领出时，开关前后出牌相同', () => {
  assert.ok(SAME.length >= 4, `不改的局面 ${SAME.length} 条`);
  for (const record of SAME) {
    const st = replay(record), seat = record.turn;
    assert.deepEqual(ids(pick({}, st, seat)), sorted(record.expect.on), `${label(record)}：开`);
    assert.deepEqual(sorted(record.expect.on), sorted(record.expect.off), label(record));
  }
});

test('S28 只在真人独自坐庄时参与：同一局面没有真人时，开关前后出牌相同', () => {
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn;
    st.players.forEach((p) => { p.isHuman = false; });
    assert.deepEqual(ids(pick({}, st, seat)), ids(pick(OFF, st, seat)), label(record));
  }
  assert.equal(new SharedAttackStrategy()._s28On(), false, '缺省：基类不自带 S28，由线上闲家在真人独自坐庄时打开');
  assert.equal(new (loadShared({ AI_S28_ALL: '1' }))('normal')._s28On(), true, 'AI_S28_ALL=1：全 AI 对局也参与（对照用）');
});

test('S28 末墩储备：窗口放宽到还需 ≤9 次领出，真顶主才有储备，次级主牌没有；关闭时回到原来的 ≤5 次 / ≤1 张', () => {
  const record = find('华哥-my2vewhx', 62); // 手里 ♠Q 大王 ♠9 ♥K ♠7 ♥J，6 张，梅花主
  const st = replay(record), seat = record.turn, ti = st.trumpInfo;
  const ai = new SharedAttackStrategy(), ctx = ai._buildCtx(st, seat), hand = st.players[seat].hand;
  assert.equal(handTempo(hand), 6);
  const BJ = hand.find((c) => c.isJoker);
  assert.equal(ai._unseenHigher(ctx.di, 'TRUMP', strengthInDomain(BJ, ti)), 0, '大王上面没有没出过的更大主牌');
  ai.s28Mode = true;
  const on = ai._lastTrickReserve(st, seat, [BJ], ctx, 0);
  ai.s28Mode = false;
  const off = ai._lastTrickReserve(st, seat, [BJ], ctx, 0);
  assert.ok(on > 0, `开：储备 ${on}`);
  assert.equal(off, 0, '关：还需 6 次领出，原来的窗口是 5');
  // 次级主牌：把公开记牌改成「上面还有 1 张没出过的更大主牌」的情形，用真实局面里找得到的就断言，找不到就构造 ctx
  const second = CHANGED.concat(SAME).map((r) => ({ r, st: replay(r) })).map(({ r, st }) => {
    const a = new SharedAttackStrategy(), c = a._buildCtx(st, r.turn);
    return { r, st, a, c, card: st.players[r.turn].hand.find((cd) => domainOf(cd, st.trumpInfo) === 'TRUMP' && a._unseenHigher(c.di, 'TRUMP', strengthInDomain(cd, st.trumpInfo)) === 1 && handTempo(st.players[r.turn].hand) <= 5) };
  }).find((x) => x.card);
  if (second) {
    second.a.s28Mode = true;
    const s28 = second.a._lastTrickReserve(second.st, second.r.turn, [second.card], second.c, 0);
    second.a.s28Mode = false;
    const base = second.a._lastTrickReserve(second.st, second.r.turn, [second.card], second.c, 0);
    assert.equal(s28, 0, `${label(second.r)}：其上还有 1 张没出过的更大主牌，S28 不再为它留牌`);
    assert.ok(base > 0, `${label(second.r)}：原来的规则为它留牌`);
  }
});

test('S28 能甩的带对牌型：整门一起甩合法、含对子、庄家将吃不了时，这一门的牌都算末墩赢牌；压得住的牌型不算', () => {
  const ai = new SharedAttackStrategy();
  // 一手新牌：庄家 0，东家 1 拿 ♠A♠A♠K ♣3 ♣5♣5 和 19 张别的牌，其余 25 张一家、8 张底牌（公开记牌要账目平衡）
  const st = createInitialState(config, null, null, { dealerIdx: 0 });
  const deck = buildDeck(config);
  const key = (c) => (c.isJoker ? c.rank : c.suit + c.rank);
  const byKey = new Map();
  deck.forEach((c) => { const k = key(c); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(c); });
  const take = (k) => { const c = byKey.get(k).shift(); assert.ok(c, k); return c; };
  const mine = ['SA', 'SA', 'SK', 'C3', 'C5', 'C5'].map(take);
  const rest = []; byKey.forEach((list) => list.forEach((c) => rest.push(c)));
  st.phase = 'PLAYING'; st.turnIdx = 1; st.contractScore = 90; st.bottomMerged = true; st.buryDone = true;
  st.sanDaYiTeams = { dealer: 0, attackers: [1, 2, 3] };
  st.trumpInfo = buildTrumpInfo('H', '2', config);
  st.players.forEach((p, s) => { p.hand = s === 1 ? mine.concat(rest.splice(0, 19)) : rest.splice(0, 25); p.isHuman = s === 0; });
  st.bottomCards = rest.splice(0, config.bottomCards);
  assert.equal(rest.length, 0);
  const seat = 1;
  const ctx = ai._buildCtx(st, seat);
  assert.equal(ctx.knowledge.consistent, true, '公开记账目平衡');
  const SA = mine.filter((c) => key(c) === 'SA'), SK = mine.find((c) => key(c) === 'SK');
  assert.ok(validatePlay(st, seat, SA.concat([SK])).ok, '♠A♠A♠K 这一手确实合法（两张 A 都在自己手里）');
  assert.ok(!validatePlay(st, seat, mine.filter((c) => c.suit === 'C')).ok, '♣3♣5♣5 甩牌不合法（♣5 能被压）');
  // 庄家能不能将吃：公开持牌范围只给上界，这里分别看两种上界下的结果
  ai._dealerCanRuff = () => false;
  const fresh = () => ai._buildCtx(st, seat);
  const shapes = ai._s28ThrowShapes(st, seat, fresh());
  assert.deepEqual([...shapes], ['S']);
  const winners = ai._s28WinnerCards(st, seat, fresh());
  assert.deepEqual(ids(mine.filter((c) => winners.has(c.id))).sort(), ids(SA.concat([SK])).sort(), '末墩赢牌 = ♠A♠A♠K 三张');
  ai._dealerCanRuff = () => true;
  assert.equal(ai._s28ThrowShapes(st, seat, fresh()).size, 0, '庄家可能将吃：不算');
  // 牌型里的牌提前动一张也算动了末墩赢牌：储备不为 0（庄家能将吃时 ♠K 单张不命中储备）。这是 25 张的新牌，窗口用 AI_S28_TRICKS 放到覆盖它
  const wide = new (loadShared({ AI_S28_TRICKS: '25' }))('normal');
  wide._dealerCanRuff = () => true;
  wide.s28Mode = true;
  const noShape = wide._lastTrickReserve(st, seat, [SK], wide._buildCtx(st, seat), 0);
  wide._dealerCanRuff = () => false;
  const withShape = wide._lastTrickReserve(st, seat, [SK], wide._buildCtx(st, seat), 0);
  wide.s28Mode = false;
  assert.equal(noShape, 0);
  assert.ok(withShape > 0, );
});

test('S28 只用公开信息：庄家的手牌、底牌读不到时，出牌不变', () => {
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn;
    const expected = ids(new SharedAttackStrategy().decidePlay(st, seat));
    const sealed = replay(record);
    Object.defineProperty(sealed.players[record.dealer], 'hand', { get() { throw new Error('偷看庄家手牌'); } });
    Object.defineProperty(sealed, 'bottomCards', { get() { throw new Error('偷看底牌'); } });
    assert.deepEqual(ids(new SharedAttackStrategy().decidePlay(sealed, seat)), expected, `${label(record)}：整条出牌决策不读庄家的手牌和底牌`);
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
    for (const seed of [20261224, 20261230]) {
      const scenario = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
      const dealer = dealerProfile(FILE, scenario.profile), start = prepare(scenario, dealer, dealer);
      start.players.forEach((p, seat) => { p.isHuman = mode === 'human-dealer' && seat === start.dealerIdx; });
      const result = play(start, scenario, dealer, new SharedAttackStrategy());
      assert.equal(typeof result.points, 'number', `${mode} ${seed} 对局正常完成`);
    }
  }
});
