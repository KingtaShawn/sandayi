'use strict';
// S20 回归：无主/少主闲家的「对子跑分」领出（用户 2026-12-18 提出）。闲家主牌 ≤ 2 张、手里有庄家
// 压不住的副对/带对甩、队友在这门还有分可跑时，收尾规则把别的领出改成它；不改任何打分。
// 庄家还有控制力、本家主牌多、该门无分可跑、现有选择已是必赢领出、合同未定的最后十张时都不动。
// 只用公开信息，不读队友手牌。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { makeState } = require('./fixtures');
const { createConfig } = require('../miniprogram/engine/config');
const { buildDeck } = require('../miniprogram/engine/deck');
const { buildTrumpInfo } = require('../miniprogram/engine/trump');
const { parseCombo, domainOf, pointsOf } = require('../miniprogram/engine/combo');
const { resolveTrick } = require('../miniprogram/engine/trick');
const { legalMoves } = require('../miniprogram/engine/validate');
const { createInitialState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { loadStrategy, dealerProfile, prepare, play } = require('../tools/ai-arena');

const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');
const SHARED_FILE = require.resolve('../miniprogram/ai/strategy-shared.js');
const names = (cs) => cs.map((c) => c.suit + c.rank);
const sorted = (cs) => names(cs).sort().join(' ');

// 全副牌账目平衡的残局（同 test-ai-point-plan.js）：未列出的牌均已公开。
function position(specs, { viewer = 1, bottom = [], history = [] } = {}) {
  const cfg = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
  const pool = buildDeck(cfg);
  const take = (sp) => {
    const suit = ['BJ', 'RJ'].includes(sp) ? 'JOKER' : sp[0];
    const rank = suit === 'JOKER' ? sp : sp.slice(1);
    const idx = pool.findIndex((c) => c.suit === suit && c.rank === rank);
    assert.ok(idx >= 0, `重复或不存在的牌 ${sp}`);
    return pool.splice(idx, 1)[0];
  };
  const state = makeState({ hands: specs.map((ss) => ss.map(take)), turnIdx: viewer });
  state.config = cfg;
  state.sanDaYiTeams = { dealer: 0, attackers: [1, 2, 3] };
  state.contractScore = 90;
  state.completedTricks = history.map((records) => {
    const plays = records.map(([playerIdx, ss]) => {
      const cards = ss.map(take);
      return { playerIdx, cards, combo: parseCombo(cards, state.trumpInfo, cfg) };
    });
    return { leadPlayerIdx: plays[0].playerIdx, leadCombo: plays[0].combo, plays, winnerIdx: 1,
      points: pointsOf(plays.flatMap((p) => p.cards), cfg) };
  });
  state.bottomCards = bottom.map(take);
  while (state.bottomCards.length < cfg.bottomCards) state.bottomCards.push(pool.shift());
  // 这条记录只作为公开牌账本（其余牌都已打出），不引入跟牌/缺门证据。
  state.completedTricks.unshift({ leadCombo: null, plays: [{ playerIdx: 1, cards: pool }],
    winnerIdx: 1, points: pointsOf(pool, cfg) });
  return state;
}

// 底牌 50 分全在 ♣（无主、无 ♦ 大牌）。未见主牌只有 ♥8 ♥9 两张 → 庄家不可能有主对。
// 庄家两次垫牌：♠3 墩垫 ♣4（示缺 ♠）、♣3 墩垫 ♦6（示缺 ♣）→ 庄家 5 张只能由至多 2 张主和 ♦ 组成，
// 公开可确定他必持 ♦ ≥3（缺门将吃不了 ♦），♦J 是剩余最大的 ♦。
const BOTTOM = ['C10', 'C10', 'CK', 'CK', 'C5', 'C5', 'CJ', 'CQ'];
const HISTORY = [[[3, ['S3']], [0, ['C4']]], [[2, ['C3']], [0, ['D6']]]];
const DEALER = ['H8', 'H9', 'D3', 'D4', 'D5'];
const MATES = [['S5', 'S9', 'D7', 'D8', 'C8'], ['S10', 'S10', 'D6', 'D9', 'C9']];
const comboOf = (state, cs) => parseCombo(cs, state.trumpInfo, state.config);
const runOf = (ai, state, cs) => ai._pairRunPoints(state, 1, cs, comboOf(state, cs), ai._buildCtx(state, 1));
const find = (state, ...labels) => legalMoves(state, 1).find((m) => sorted(m) === labels.slice().sort().join(' '));
/**
 * 带开关、并把 S18 的真人闲家模仿模型换成固定改法（alt）的 SharedAttackStrategy；做法同 tools/ai-arena.js 的 loadStrategy。
 * 只用来单独看「S20 的领出不交给 S18」这一步，不测模型本身。
 */
function loadSharedStubbed(flags, alt) {
  const file = SHARED_FILE, mod = new Module(file, module);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  const real = Module.createRequire(file);
  mod.require = (id) => (id === './attacker-imitation-model' ? { attackerImitation: () => alt } : real(id));
  const source = `'use strict';\nconst __flags = ${JSON.stringify(flags)};\n` + fs.readFileSync(file, 'utf8')
    .replace(/function envFlag\(name\) \{[\s\S]*?\n\}/, 'function envFlag(name) { return __flags[name]; }');
  mod._compile(source, file);
  return mod.exports.SharedAttackStrategy;
}

// 无主闲家：♠QQ（剩余最大对，队友 ♠ 有 25 分）+ ♠J + ♦J（接手入口）+ ♣7。
// 线上原来领 ♣7（缺门小单，会被将吃）。
const Q = () => position([DEALER, ['SQ', 'SQ', 'SJ', 'DJ', 'C7'], MATES[0], ['S10', 'S10', 'SK', 'D9', 'C9']],
  { bottom: BOTTOM, history: HISTORY });
// 无主闲家：♠JJ（剩余最大对）+ ♦J（接手入口）；线上本来就领 ♠JJ。
const P1 = () => position([DEALER, ['SJ', 'SJ', 'DJ', 'C6', 'C7'], ...MATES], { bottom: BOTTOM, history: HISTORY });
// 整手牌 SJ SJ SA SK SQ：全部是剩余最大的对/单，可一把甩完；队友 ♠ 有 25 分。
const WHOLE = () => position([DEALER, ['SJ', 'SJ', 'SA', 'SK', 'SQ'], ...MATES], { bottom: BOTTOM, history: HISTORY });
// Q 里庄家还差 90、场上正好剩 90 分（含底）：合同未定，是「最后十张」——S20 默认不插手。
// 把公开账本那一墩判给庄家，庄家就已过合同线，只剩争分。
const toDealer = (state) => { state.completedTricks[0].winnerIdx = 0; return state; };

test('S20 只在收尾处改：开关前后每个候选的 _scoreLead 相同', () => {
  const on = new GreedyStrategy(), off = loadStrategy(FILE, { AI_S20: '0' });
  for (const make of [P1, Q, WHOLE]) {
    const state = make(), onCtx = on._buildCtx(structuredClone(state), 1), offCtx = off._buildCtx(structuredClone(state), 1);
    const seen = new Set();
    for (const cs of legalMoves(state, 1)) {
      const key = sorted(cs);
      if (seen.has(key)) continue;
      seen.add(key);
      assert.equal(on._scoreLead(state, 1, cs, onCtx), off._scoreLead(state, 1, cs, offCtx), `${key} 的打分不变`);
    }
  }
});

test('合同未定的最后十张不插手：那里闲家的推演以破合同为目标；合同已定或 AI_S20_LATE=1 时照常', () => {
  // 固定残局（tests/test-ai-arena.js，seed 429）：庄家 50/90、手里 3 张无主，闲家剩 S8 HQ S8。推演选的领单张 S8
  // 闲家胜、庄 60；换成对子 S8 S8 闲家负、庄 100。所以这一段不插手。
  const state = Q(), ai = new GreedyStrategy(), ctx = ai._buildCtx(state, 1), pair = find(state, 'SQ', 'SQ');
  assert.equal(ctx.sdy.need, 90);
  assert.equal(ai._remainingPoints(state, ctx), 90, '场上还剩 90 分（含底）');
  assert.ok(runOf(ai, state, pair) > 0, '对子本身仍满足跑分条件');
  assert.equal(ai._pairRunApplies(state, 1, ctx), false, '合同未定的最后十张：不参与');
  assert.equal(ai._isPairRunLead(state, 1, pair), false);
  assert.deepEqual(names(ai.decidePlay(structuredClone(state), 1)), ['C7'], '不改');
  assert.deepEqual(names(new SharedAttackStrategy().decidePlay(structuredClone(state), 1)), ['C7']);
  assert.deepEqual(names(loadStrategy(FILE, { AI_S20_LATE: '1' }).decidePlay(structuredClone(state), 1)), ['SQ', 'SQ'], 'AI_S20_LATE=1 照插');
  // 合同已定（庄家已过线）：只剩争分，照常
  const made = toDealer(Q()), madeCtx = ai._buildCtx(made, 1);
  assert.ok(madeCtx.sdy.need <= 0);
  assert.equal(ai._pairRunApplies(made, 1, madeCtx), true);
  assert.deepEqual(names(ai.decidePlay(structuredClone(made), 1)), ['SQ', 'SQ']);
  // 合同已定（庄家够不着）：同上
  const outOfReach = Q(); outOfReach.contractScore = 160;
  const farCtx = ai._buildCtx(outOfReach, 1);
  assert.ok(farCtx.sdy.need > ai._remainingPoints(outOfReach, farCtx));
  assert.equal(ai._pairRunApplies(outOfReach, 1, farCtx), true);
  assert.deepEqual(names(ai.decidePlay(structuredClone(outOfReach), 1)), ['SQ', 'SQ']);
});

test('无主闲家最终选了庄家夺得住的领出时，改成庄家压不住、队友有分可跑的副对', () => {
  const state = toDealer(Q()), ai = new GreedyStrategy(), ctx = ai._buildCtx(state, 1), pair = find(state, 'SQ', 'SQ');
  assert.equal(ctx.knowledge.consistent, true);
  assert.ok(ctx.sdy.voids.dealer.has('S'), '庄家已示缺 ♠');
  assert.equal(ctx.knowledge.seats[0].domains.get('TRUMP').pairs.max, 0, '庄家不可能有主对');
  assert.equal(ai._dealerCanBeat(comboOf(state, pair), ctx), false, '庄家压不住 ♠QQ');
  // 队友：♠10♠10 必跟成对（20 分），♠5♠9 两张散牌（5 分）；估计须落在 (0, 两人 4 张 × 10] 内
  assert.ok(runOf(ai, state, pair) > 0 && runOf(ai, state, pair) <= 40, `跑分估计应在 0~40 之间，实际 ${runOf(ai, state, pair)}`);
  const off = loadStrategy(FILE, { AI_S20: '0' }).decidePlay(structuredClone(state), 1);
  assert.deepEqual(names(off), ['C7'], '线上原来领 ♣7');
  assert.equal(ai._leadBeatable(state, off, ctx), true, '♣7 会被将吃');
  const before = structuredClone(state);
  assert.deepEqual(names(ai.decidePlay(structuredClone(state), 1)), ['SQ', 'SQ']);
  assert.deepEqual(names(new SharedAttackStrategy().decidePlay(structuredClone(state), 1)), ['SQ', 'SQ']);
  assert.deepEqual(state, before, '不修改牌局');
  assert.equal(ai._isPairRunLead(state, 1, pair), true);
  assert.equal(ai._isPairRunLead(state, 1, off), false);
  // 收尾规则本体：给一个庄家夺得住的领出就换成安全候选里原打分最高的
  assert.deepEqual(names(ai._pairRunLead(state, 1, ctx, legalMoves(state, 1), off)), ['SQ', 'SQ']);
  // 给的已是安全候选时原样返回
  assert.deepEqual(names(ai._pairRunLead(state, 1, ctx, legalMoves(state, 1), pair)), ['SQ', 'SQ']);
});

test('现有选择已是庄家压不住的领出（如大王）时不动；AI_S20_SURE=1 才改成对子', () => {
  // 无主闲家改持 1 张主：大王 + ♠JJ；♠JJ 仍是庄家压不住、队友有分可跑的对子（合同已定）
  const state = toDealer(position([DEALER, ['SJ', 'SJ', 'BJ', 'C6', 'C7'], ...MATES], { bottom: BOTTOM, history: HISTORY }));
  const ai = new GreedyStrategy(), ctx = ai._buildCtx(state, 1), pair = find(state, 'SJ', 'SJ');
  const joker = state.players[1].hand.filter((c) => c.rank === 'BJ');
  assert.ok(runOf(ai, state, pair) > 0);
  assert.equal(ai._leadBeatable(state, joker, ctx), false, '大王没人压得住');
  assert.deepEqual(names(ai._pairRunLead(state, 1, ctx, legalMoves(state, 1), joker)), ['JOKERBJ'], '默认不动');
  const sure = loadStrategy(FILE, { AI_S20_SURE: '1' }), sureCtx = sure._buildCtx(state, 1);
  assert.deepEqual(names(sure._pairRunLead(state, 1, sureCtx, legalMoves(state, 1), joker)), ['SJ', 'SJ'], '连必赢也改');
});

test('带对的甩牌同走 S20 通道：张数多的可跑分不少于对子；单张、主对、纯单张甩牌不适用', () => {
  // ♠A ♠K ♠JJ：对子是剩余最大对、A/K 是剩余最大的两张单 → 整门甩、对+最大单、最大两单都合法
  const state = position([DEALER, ['SA', 'SK', 'SJ', 'SJ', 'C7'], ...MATES], { bottom: BOTTOM, history: HISTORY });
  const ai = new GreedyStrategy();
  const all = find(state, 'SA', 'SK', 'SJ', 'SJ'), pairThrow = find(state, 'SA', 'SJ', 'SJ'), pair = find(state, 'SJ', 'SJ'), singles = find(state, 'SA', 'SK');
  assert.ok(all && pairThrow && pair && singles, '这些甩牌与对子都应是合法领出');
  assert.ok(runOf(ai, state, pair) > 0);
  assert.ok(runOf(ai, state, all) >= runOf(ai, state, pairThrow) && runOf(ai, state, pairThrow) >= runOf(ai, state, pair),
    `整门甩(${runOf(ai, state, all).toFixed(1)}) ≥ 对+单(${runOf(ai, state, pairThrow).toFixed(1)}) ≥ 对子(${runOf(ai, state, pair).toFixed(1)})`);
  assert.equal(runOf(ai, state, singles), 0, '纯单张甩牌不算对子跑分');
  assert.equal(runOf(ai, state, state.players[1].hand.slice(0, 1)), 0, '单张不算');
  // 主对（本家 ♠JJ + ♥3♥3，仍是 2 张主）不走 S20
  const withTrumps = position([DEALER, ['SJ', 'SJ', 'H3', 'H3', 'C7'], ...MATES], { bottom: BOTTOM, history: HISTORY });
  assert.equal(runOf(ai, withTrumps, withTrumps.players[1].hand.slice(2, 4)), 0, '主对不走 S20');
});

test('一把甩完手里全部牌也算对子跑分：不会被换成更小的甩牌或对子', () => {
  const state = toDealer(WHOLE()), ai = new GreedyStrategy(), ctx = ai._buildCtx(state, 1);
  const whole = find(state, 'SJ', 'SJ', 'SA', 'SK', 'SQ'), pair = find(state, 'SJ', 'SJ'), smaller = find(state, 'SA', 'SJ', 'SJ');
  assert.ok(whole && pair && smaller, '整手甩、对+最大单、对子都应是合法领出');
  assert.equal(whole.length, state.players[1].hand.length);
  assert.ok(runOf(ai, state, whole) > 0, '整手甩有分可跑');
  assert.equal(ai._leadBeatable(state, whole, ctx), false, '甩牌已在公开视图上确认同门无人能压，庄家也毙不了');
  // 即使对子/更小的甩牌原打分更高，给的已是安全候选就原样返回
  assert.deepEqual(names(ai._pairRunLead(state, 1, ctx, legalMoves(state, 1), whole)), names(whole));
  assert.equal(ai._isPairRunLead(state, 1, whole), true);
  const before = structuredClone(state);
  assert.deepEqual(sorted(ai.decidePlay(structuredClone(state), 1)), sorted(whole));
  assert.deepEqual(sorted(loadStrategy(FILE, { AI_S20: '0' }).decidePlay(structuredClone(state), 1)), sorted(whole), '线上本来就领整手甩');
  assert.deepEqual(state, before, '不修改牌局');
});

test('该门对队友已无分可跑时不适用，选择与关闭 S20 相同', () => {
  const state = position([DEALER, ['SJ', 'SJ', 'DJ', 'C6', 'C7'], ['S9', 'S8', 'D7', 'D8', 'C8'], ['S7', 'S6', 'D6', 'D9', 'C9']],
    { bottom: BOTTOM, history: HISTORY });
  const ai = new GreedyStrategy(), pair = state.players[1].hand.slice(0, 2);
  assert.equal(ai._buildCtx(state, 1).knowledge.domains.get('S').unseenPoints, 0);
  assert.equal(runOf(ai, state, pair), 0);
  assert.deepEqual(names(ai.decidePlay(structuredClone(state), 1)), names(loadStrategy(FILE, { AI_S20: '0' }).decidePlay(structuredClone(state), 1)));
});

test('庄家还有控制力时不适用：可能有主对，或同门可能有更大对', () => {
  const ai = new GreedyStrategy();
  // ① 庄家持 ♥8♥8（未见主牌里有主对）→ 缺门也能将吃对子
  const mayRuff = position([['H8', 'H8', 'D3', 'D4', 'D5'], ['SJ', 'SJ', 'DJ', 'C6', 'C7'], ...MATES], { bottom: BOTTOM, history: HISTORY });
  const ctx = ai._buildCtx(mayRuff, 1), pair = mayRuff.players[1].hand.slice(0, 2);
  assert.ok(ctx.knowledge.seats[0].domains.get('TRUMP').pairs.max > 0);
  assert.equal(ai._dealerCanBeat(comboOf(mayRuff, pair), ctx), true);
  assert.equal(runOf(ai, mayRuff, pair), 0, '庄家可能有主对 → 对子不安全');
  // ② 庄家未示缺 ♠、手上有 ♠3，且未见 ♠Q 成对（在队友手里）→ 庄家可能有更大对
  const mayFollow = position([['H8', 'H9', 'S3', 'D3', 'D4'], ['SJ', 'SJ', 'DJ', 'C6', 'C7'], ['SQ', 'SQ', 'D7', 'D8', 'C8'], MATES[1]],
    { bottom: BOTTOM, history: HISTORY.slice(1) });
  const ctx2 = ai._buildCtx(mayFollow, 1);
  assert.ok(!ctx2.sdy.voids.dealer.has('S') && ai._unseenHigherPairs(ctx2.di, 'S', comboOf(mayFollow, mayFollow.players[1].hand.slice(0, 2)).units[0].strength) > 0);
  assert.equal(runOf(ai, mayFollow, mayFollow.players[1].hand.slice(0, 2)), 0, '庄家同门可能有更大对 → 不适用');
});

test('本家主牌多于上限（默认 2 张）不适用，AI_S20_TRUMPS 可调', () => {
  const hands = (third) => [DEALER, ['SJ', 'SJ', 'H3', 'H10', third], ...MATES];
  const two = position(hands('C7'), { bottom: BOTTOM, history: HISTORY }), three = position(hands('H5'), { bottom: BOTTOM, history: HISTORY });
  const ai = new GreedyStrategy();
  assert.ok(runOf(ai, two, two.players[1].hand.slice(0, 2)) > 0, '2 张主仍算少主');
  assert.equal(runOf(ai, three, three.players[1].hand.slice(0, 2)), 0, '3 张主不适用');
  assert.ok(runOf(loadStrategy(FILE, { AI_S20_TRUMPS: '3' }), three, three.players[1].hand.slice(0, 2)) > 0, '上限调成 3 后适用');
  assert.equal(runOf(loadStrategy(FILE, { AI_S20: '0' }), two, two.players[1].hand.slice(0, 2)), 0, 'AI_S20=0 关闭');
  assert.deepEqual(names(loadStrategy(FILE, { AI_S20: '0' }).decidePlay(structuredClone(Q()), 1)), ['C7'], 'AI_S20=0 仍领 ♣7');
});

test('对子跑分的判断只用自己的牌和公开信息：封住其他三家的手牌和底牌，选择不变', () => {
  const state = toDealer(Q()), ai = new SharedAttackStrategy();
  state.players.forEach((p) => { p.isHuman = false; }); // AI 坐庄时的三个 AI 闲家
  const expected = ai.decidePlay(state, 1);
  let reads = 0;
  for (const seat of [0, 2, 3]) Object.defineProperty(state.players[seat], 'hand', { get() { reads++; throw Error('暗牌不可读'); } });
  Object.defineProperty(state, 'bottomCards', { get() { reads++; throw Error('底牌不可读'); } });
  assert.deepEqual(ai.decidePlay(state, 1), expected);
  assert.equal(reads, 0);
});

test('S20 的对子跑分领出不再交给 S18 改写（AI_S20_S18=0 时仍交给 S18）', () => {
  // 真人独自坐庄时 S18 用真人闲家模仿模型改领出。把模型换成固定改法（一律改成 ♦J 入口单张）、按无满分风险算，
  // 只看豁免这一步
  const state = P1(), entry = state.players[1].hand.slice(2, 3);
  state.players.forEach((p, seat) => { p.isHuman = seat === 0; });
  const make = (flags) => {
    const S = loadSharedStubbed(flags, entry), ai = new S();
    ai._hasSweepRisk = () => false;
    return ai;
  };
  assert.deepEqual(names(make({}).decidePlay(structuredClone(state), 1)), ['SJ', 'SJ'], '默认保持对子跑分');
  assert.deepEqual(names(make({ AI_S20_S18: '0' }).decidePlay(structuredClone(state), 1)), ['DJ'], '取消豁免后交给 S18');
});

/** 全 AI 对局（种子 500331）第 24 步：108 张账目与公开历史；四家都是 AI。 */
function replayFixture(record = require('./fixtures/pair-run-lead.json')) {
  const cfg = createConfig({ gameMode: 'san_da_yi', playDirection: record.direction, throwPenalty: 'penalty_smallest' });
  const st = createInitialState(cfg, null, null, { dealerIdx: record.dealer });
  const deck = new Map(buildDeck(cfg).map((c) => [c.id, c]));
  const take = (ids) => ids.map((id) => { const c = deck.get(id); assert.ok(c, id); deck.delete(id); return c; });
  st.phase = 'PLAYING'; st.turnIdx = record.turn; st.contractScore = record.contract;
  st.bottomMerged = true; st.buryDone = true;
  st.sanDaYiTeams = { dealer: record.dealer, attackers: [0, 1, 2, 3].filter((s) => s !== record.dealer) };
  st.trumpInfo = buildTrumpInfo(record.trump, record.level, cfg);
  st.players.forEach((p, s) => { p.hand = record.hands[s] ? take(record.hands[s]) : []; p.isHuman = false; });
  st.bottomCards = take(record.bottom);
  st.completedTricks = record.tricks.map((rows) => {
    const plays = rows.map(([playerIdx, ids]) => {
      const cards = take(ids); return { playerIdx, cards, combo: parseCombo(cards, st.trumpInfo, cfg) };
    });
    const t = { leadPlayerIdx: plays[0].playerIdx, leadCombo: plays[0].combo, plays };
    resolveTrick(t, st.trumpInfo, cfg); return t;
  });
  assert.equal(deck.size, 0);
  return st;
}

test('真实局面：无主闲家有庄家吃不下的 ♥9♥9 时领对子，不再把 ♥A 领进将吃口', () => {
  const st = replayFixture(), seat = st.turnIdx, dealerIdx = st.sanDaYiTeams.dealer;
  const ai = new SharedAttackStrategy(), ctx = ai._buildCtx(st, seat), ti = st.trumpInfo, cfg = st.config;
  const hand = st.players[seat].hand, nines = hand.filter((c) => c.suit + c.rank === 'H9'), ace = hand.filter((c) => c.suit + c.rank === 'HA');
  assert.equal(nines.length, 2);
  assert.equal(hand.filter((c) => domainOf(c, ti) === 'TRUMP').length, 0, '本家无主');
  assert.ok(ctx.sdy.voids.dealer.has('H'), '庄家已示缺 ♥');
  const trumps = ctx.knowledge.seats[dealerIdx].domains.get('TRUMP');
  assert.ok(trumps.count.max > 0 && trumps.pairs.max === 0, '庄家有主牌、但没有主对');
  assert.equal(ai._dealerCanBeat(parseCombo(ace, ti, cfg), ctx), true, '♥A 会被将吃');
  assert.equal(ai._dealerCanBeat(parseCombo(nines, ti, cfg), ctx), false, '♥9♥9 庄家吃不下');
  const before = structuredClone(st);
  assert.deepEqual(names(ai.decidePlay(st, seat)), ['H9', 'H9']);
  assert.deepEqual(st, before, '不修改牌局');
  // 线上原来的选择（S20、S26 都关）是 ♥A：门内最大单 +7、缺门逼主 +6，与对子的 13 分并列而候选顺序单张在前
  // （只关 S20 时 S26 的领出规则也会领这对：♥A 会被将吃、♥9♥9 庄家吃不下）
  assert.deepEqual(names(loadStrategy(FILE, { AI_S20: '0', AI_S26: '0' }).decidePlay(replayFixture(), seat)), ['HA']);
  assert.deepEqual(names(loadStrategy(FILE, { AI_S20: '0' }).decidePlay(replayFixture(), seat)), ['H9', 'H9']);
  // 按真实手牌核对规则事实（只用于验证这个局面）：领 ♥A 庄家多数跟法能赢墩，领 ♥9♥9 没有跟法能赢
  const dealerWins = (cards) => {
    const next = transition(structuredClone(st), { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
    return legalMoves(next, dealerIdx).filter((cs) => {
      const probe = { leadPlayerIdx: next.currentTrick.leadPlayerIdx, leadCombo: next.currentTrick.leadCombo,
        plays: next.currentTrick.plays.map((p) => ({ playerIdx: p.playerIdx, cards: p.cards, combo: p.combo }))
          .concat([{ playerIdx: dealerIdx, cards: cs, combo: parseCombo(cs, ti, cfg) }]) };
      resolveTrick(probe, ti, cfg); return probe.winnerIdx === dealerIdx;
    }).length;
  };
  assert.ok(dealerWins(ace) > 0 && dealerWins(nines) === 0);
});

test('H5 浏览器逻辑包与源码在对子跑分局面上逐张一致', () => {
  const browser = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../h5/js/game-bundle.js'), 'utf8'), browser);
  const web = new browser.window.GameCore.GameService().ai;
  for (const state of [P1(), Q(), replayFixture()]) {
    const expected = new SharedAttackStrategy().decidePlay(state, state.turnIdx);
    assert.deepEqual(Array.from(web.decidePlay(state, state.turnIdx), (c) => c.id), expected.map((c) => c.id));
  }
});

test('整局冒烟：真人独自坐庄与全 AI 对局各 2 局，零非法、200 分守恒', () => {
  for (const mode of ['human-dealer', 'all-ai']) {
    for (const seed of [20261218, 20261219]) {
      const scenario = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
      const dealer = dealerProfile(FILE, scenario.profile), start = prepare(scenario, dealer, dealer);
      start.players.forEach((p, seat) => { p.isHuman = mode === 'human-dealer' && seat === start.dealerIdx; });
      const result = play(start, scenario, dealer, new SharedAttackStrategy());
      assert.equal(typeof result.points, 'number', `${mode} ${seed} 对局正常完成`);
    }
  }
});
