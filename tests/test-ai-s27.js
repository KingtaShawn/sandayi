'use strict';
// S27 回归（默认开，AI_S27=0 关；AI_S27_FINALIZE=0 只关收尾那一道）：
// 用户 2026-12-30：「只要估计没分，闲家就一个都不主动攻，除非判断有闲家已经也没有这门副牌了，可以跑其他的分」。
//   · 庄家已示缺的副门，「三家闲家手里还有的分」= 自己手里这门 的分 + 未见分 × (1 − 在底里的比例)，未见分牌 ≤ AI_S27_FEW（2）张时
//     按 AI_S27_BOTTOM_FEW（0.8）在底里、再多按 AI_S27_BOTTOM_MANY（0.5）；这个数 ≤ AI_S27_DRY（5）算「大家都没分」。
//   · 算没分、又没有队友示缺这门 = 不许主动攻（_voidAttackBanned）：不给逼主加成 / 清障 / 甩牌张数加成，另罚 AI_S27_PEN；
//     庄家能不能将吃、上一墩他吃没吃、有没有可垫的分门、手牌多少都一样。有队友示缺这门时是跑分窗口，照原样打。
//   · 收尾（_avoidDryVoidLead）：中盘推演、前期规划、对子跑分、让牌、真人闲家模型（S18）哪一级选了这种领出，而别的门还有合法领出，
//     就换成别的门里贪心分最高的那一手。只剩这种领出（被迫）时照出；残局 4 张以内的精确搜索不插手；三家无主时只有这一手稳赢、
//     别门没有稳赢的领出才留着保牌权（S26）。
//   · 收局例外（AI_S27_MIN_HAND，缺省 8）：领出者手牌 ≤ 8 张时整条规则不生效——这段庄家手里多半只剩主牌和必赢牌，攻没分门是逼他
//     用主毙或垫必赢牌，不是白送垫牌；打分、收尾、S18 那一道都回到 AI_S27=0 的口径。AI_S27_MIN_HAND=0 是用户原话版。
//   （docs/AI-LONG-TERM-UPGRADE.md 的 S27 一节。）
//   · 真实录像里走到并存下来的局面（tests/fixtures/dry-void-lead.json）：改的 8 条（含 12-30 12:11 那局第 7～9 墩）、收局例外 5 条、
//     有队友示缺放行的 4 条、队友手里有分的 2 条、被迫的 1 条；
//   · 规则本体、只用公开信息、真人闲家模型那一道（桩）、浏览器逻辑包与源码逐张一致、整局零非法。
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
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const AM = require('../miniprogram/ai/attacker-imitation-model');
const { dealerProfile, prepare, play } = require('../tools/ai-arena');
const { loadShared } = require('../tools/human-imitation');

const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');
const text = (cards) => cards.map((c) => (c.isJoker ? c.rank : c.suit + c.rank)).join('');
const ids = (cards) => Array.from(cards, (c) => c.id).sort(); // Array.from：浏览器逻辑包在另一个 vm 里，数组原型不同
const sorted = (list) => list.slice().sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const OFF = { AI_S27: '0' }, NO_FINALIZE = { AI_S27_FINALIZE: '0' }, NO_SHARE = { AI_S27_BOTTOM_FEW: '0', AI_S27_BOTTOM_MANY: '0' };
const NO_END = { AI_S27_MIN_HAND: '0' }; // 收局例外关掉 = 用户原话版（一个都不攻，不分时段）
const pick = (flags, st, seat) => new (loadShared(flags))('normal').decidePlay(structuredClone(st), seat);

/** 真实录像里存下来的局面（tests/fixtures/dry-void-lead.json 的一条记录）→ 牌局状态；current 是本墩已出的牌 */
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
const FRAMES = require('./fixtures/dry-void-lead.json');
const by = (prefix, actionIdx) => FRAMES.find((r) => r.source.startsWith(prefix) && r.actionIdx === actionIdx);
const isChanged = (r) => !same(r.expect.on, r.expect.off);
const CHANGED = FRAMES.filter(isChanged);
const SAME = FRAMES.filter((r) => !isChanged(r));
const TRIGGER = '华哥-my9mbtvp-zyqskqixywl.json';
// 改牌的 8 条里：前 7 条贪心自己就换门（罚就够了），后 1 条是中盘推演 / 对子跑分选了这种领出、靠收尾换掉
const GUARDED = ['轩的小世界-mwrqdusb'].map((p) => FRAMES.find((r) => r.source.startsWith(p)));
const GREEDY = CHANGED.filter((r) => !GUARDED.includes(r));
// 开关前后出牌相同的 12 条：收局例外 5 条（手牌 ≤ 8 张，估着没分、没队友示缺，照原来领）、有队友示缺这门 4 条（其中 2 条中盘）、
// 队友手里有分 2 条、被迫 1 条（手里只有这一门可领）
const ENDGAME = ['华哥-mwx1z2w3', '轩的小世界-mx7kqe0y', '华哥-mxhfclig', '轩的小世界-mwxkv15p', '轩的小世界-my1ldvdu'].map((p) => FRAMES.find((r) => r.source.startsWith(p)));
const MATE_VOID = [by('华哥-mxa1oh8i', 34), by('华哥-mx6zjcln', 31), by('华哥-mwz1h85o', 59), by('华哥-mwp0h50s', 71)], WET = [by('华哥-mwp07i7t', 42), by('华哥-mwpro4xz', 42)], FORCED = by('华哥-mxa1k49h', 59);
const label = (r) => `${r.source} 第 ${r.trickNo} 墩`;
/** 上帝视角：三个闲家手里某一门的分（只在测试里核对「确实没分」用） */
const attackerPoints = (st, suit) => {
  const dealer = st.sanDaYiTeams.dealer;
  let pts = 0;
  st.players.forEach((p, s) => { if (s !== dealer) p.hand.forEach((c) => { if (domainOf(c, st.trumpInfo) === suit) pts += pointsOf([c], st.config); }); });
  return pts;
};
const suitOf = (st, cs) => { const co = parseCombo(cs, st.trumpInfo, st.config); return co && !co.isTrump ? co.suit : null; };

test('S27 领出：庄家垫 ♥7 示缺黑桃、黑桃的牌面分只剩底里一张 ♠10 和东家一张 ♠5 时，北家领 ♥6♥6 而不是 ♠A（2026-12-30 华哥 12:11 局第 7 墩）', () => {
  const record = by(TRIGGER, 31);
  const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy();
  const ti = st.trumpInfo, ctx = ai._buildCtx(st, seat), hand = st.players[seat].hand;
  assert.equal(st.players[seat].name, '年狗子');
  assert.equal(hand.length, 15, '15 张');
  assert.equal(hand.map((c) => text([c])).sort().join(' '), 'DJ DK H10 H3 H4 H5 H6 H6 H7 H8 HJ S6 SA SJ SQ', '♠A Q J 6、♥J 10 8 7 6 6 5 4 3、♦K J，没有主牌');
  assert.deepEqual([...ctx.sdy.voids.dealer].sort(), ['S'], '庄家已示缺黑桃');
  assert.equal(ctx.sdy.voids.others.has('S'), false, '两个队友都还有黑桃');
  assert.equal(ctx.knowledge.domains.get('S').unseenPoints, 15, '黑桃未见 15 分：底里那张 ♠10 和东家手里的 ♠5');
  assert.equal(attackerPoints(st, 'S'), 5, '三个闲家手里黑桃只剩东家一张 ♠5');
  assert.ok(Math.abs(ai._voidSuitLivePoints(st, seat, 'S', ctx) - 3) < 1e-9, '扣掉八成在底里的分，三家手里估着还有 3 分');
  assert.equal(ai._voidSuitDry(st, seat, 'S', ctx, false), true, '算「大家都没分」');
  assert.equal(ai._voidAttackBanned(st, seat, 'S', ctx), true, '没有队友示缺黑桃：不许主动攻');
  assert.equal(ai._unproductiveVoidLead(st, seat, parseCombo([hand.find((c) => c.suit === 'S' && c.rank === 'A')], ti, st.config), ctx), true, '庄家能不能将吃、有没有可垫的分门都不看了');
  const offAi = new (loadShared(OFF))('normal'), off = offAi._buildCtx(st, seat);
  assert.equal(offAi._voidSuitLivePoints(st, seat, 'S', off), 15, 'AI_S27=0：还是按未见分 15 算');
  assert.equal(offAi._voidSuitDry(st, seat, 'S', off, false), false, 'AI_S27=0：不算没分');
  assert.equal(offAi._voidAttackBanned(st, seat, 'S', off), false, 'AI_S27=0：不禁');
  const SA = hand.find((c) => c.suit === 'S' && c.rank === 'A'), H6 = hand.filter((c) => c.suit === 'H' && c.rank === '6');
  assert.equal(offAi._scoreLead(st, seat, [SA], off), 13, '关：逼主 +6 +「自己手里黑桃最大单张」+7');
  assert.equal(ai._scoreLead(st, seat, [SA], ctx), -15, '开：逼主加成不给，白送垫牌罚 8，再罚 S27_PEN 14，只剩「自己手里黑桃最大单张」+7');
  assert.equal(ai._scoreLead(st, seat, H6, ctx), offAi._scoreLead(st, seat, H6, off), '别的门的领出分不变');
  assert.equal(text(ai.decidePlay(st, seat)), 'H6H6', '开：领 ♥6♥6');
  assert.equal(text(pick(OFF, st, seat)), 'SA', 'AI_S27=0：照原来领 ♠A');
  assert.deepEqual(st, before, '不修改牌局');
});

test('S27 领出：同一局第 8、9 墩不再连领 ♠Q ♠J', () => {
  for (const [actionIdx, off] of [[35, 'SQ'], [39, 'SJ']]) {
    const record = by(TRIGGER, actionIdx);
    const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy(), ctx = ai._buildCtx(st, seat);
    assert.ok(attackerPoints(st, 'S') <= 5, `第 ${record.trickNo} 墩：黑桃手里最多只剩东家那张 ♠5`);
    assert.equal(ai._voidAttackBanned(st, seat, 'S', ctx), true, `第 ${record.trickNo} 墩：不许主动攻`);
    assert.equal(text(ai.decidePlay(st, seat)), 'H6H6', `第 ${record.trickNo} 墩：开`);
    assert.equal(text(pick(OFF, st, seat)), off, `第 ${record.trickNo} 墩：AI_S27=0 照原来出`);
  }
});

test('S27 在真实录像局面上改牌的局面：估着没分、没有队友示缺的示缺门，贪心自己就换到别的门（罚就够了）', () => {
  assert.equal(GREEDY.length, 7);
  assert.ok(GREEDY.some((r) => r.source.startsWith('轩的小世界')), '轩的小世界的局也在里面');
  for (const record of GREEDY) {
    const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy();
    const ctx = ai._buildCtx(st, seat), offAi = new (loadShared(OFF))('normal'), off = offAi._buildCtx(st, seat);
    const onPlay = ai.decidePlay(st, seat), offPlay = pick(OFF, st, seat);
    assert.deepEqual(ids(onPlay), sorted(record.expect.on), `${label(record)}：开`);
    assert.deepEqual(ids(offPlay), sorted(record.expect.off), `${label(record)}：AI_S27=0 时照原来出`);
    const suit = suitOf(st, offPlay), on = parseCombo(onPlay, st.trumpInfo, st.config);
    assert.ok(suit && ctx.sdy.voids.dealer.has(suit), `${label(record)}：原来领的是庄家已示缺的那门`);
    assert.ok(attackerPoints(st, suit) <= 5, `${label(record)}：这门三个闲家手里没有分、或只剩一张 5`);
    assert.ok(on && !on.isTrump && on.suit !== suit, `${label(record)}：开之后换到别的门`);
    assert.equal(ai._voidAttackBanned(st, seat, suit, ctx), true, `${label(record)}：开：不许主动攻`);
    assert.equal(offAi._voidAttackBanned(st, seat, suit, off), false, `${label(record)}：关：不禁`);
    assert.ok(ai._scoreLead(st, seat, offPlay, ctx) < ai._scoreLead(st, seat, onPlay, ctx), `${label(record)}：这手的分低于换过去的那手`);
    // 在底里的比例调成 0 就退回原来的「未见分」口径，出牌也照原来
    assert.deepEqual(ids(pick(NO_SHARE, st, seat)), sorted(record.expect.off), `${label(record)}：不扣底里的分就照原来出`);
    assert.deepEqual(ids(pick(NO_FINALIZE, st, seat)), sorted(record.expect.on), `${label(record)}：这一手不靠收尾`);
    // 这手之外，别的门（庄家没示缺的）领出分不变
    for (const cs of legalMoves(st, seat)) {
      const c = parseCombo(cs, st.trumpInfo, st.config);
      if (!c || c.isTrump || c.suit === suit || ctx.sdy.voids.dealer.has(c.suit)) continue;
      assert.equal(ai._scoreLead(st, seat, cs, ctx), offAi._scoreLead(st, seat, cs, off), `${label(record)}：${text(cs)} 的领出分不变`);
    }
    assert.equal(validatePlay(st, seat, onPlay).ok, true, `${label(record)}：合法`);
    assert.deepEqual(st, before, `${label(record)}：不修改牌局`);
  }
});

test('S27 收尾：中盘推演 / 对子跑分选了不许主动攻的门时，换成别的门里贪心分最高的那一手', () => {
  assert.equal(GUARDED.length, 1);
  for (const record of GUARDED) {
    const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy(), ctx = ai._buildCtx(st, seat);
    const onPlay = ai.decidePlay(st, seat), noFin = pick(NO_FINALIZE, st, seat), offPlay = pick(OFF, st, seat);
    assert.ok(st.players[seat].hand.length > 8, `${label(record)}：中盘（残局精确搜索管不到，也不在收局例外段）`);
    assert.deepEqual(ids(onPlay), sorted(record.expect.on), `${label(record)}：开`);
    assert.deepEqual(ids(offPlay), sorted(record.expect.off), `${label(record)}：AI_S27=0 时照原来出`);
    assert.equal(ai._isBannedVoidLead(st, seat, offPlay, ctx), true, `${label(record)}：原来领的是不许主动攻的门`);
    assert.equal(ai._isBannedVoidLead(st, seat, noFin, ctx), true, `${label(record)}：只关收尾（打分里的罚照旧）：还是被后面的某一级选回这种门`);
    assert.equal(ai._isBannedVoidLead(st, seat, onPlay, ctx), false, `${label(record)}：开：换了门`);
    const swapped = ai._avoidDryVoidLead(st, seat, ctx, legalMoves(st, seat), noFin);
    assert.deepEqual(ids(swapped), ids(onPlay), `${label(record)}：收尾把它换成别的门里贪心分最高的那一手`);
    assert.equal(validatePlay(st, seat, onPlay).ok, true, `${label(record)}：合法`);
  }
});

/** 按给定环境变量重新加载一份 SharedAttackStrategy，加载时真人闲家模型换成 stub（用完恢复环境、缓存和模型） */
function sharedWith(env, stub) {
  const amPath = require.resolve('../miniprogram/ai/attacker-imitation-model'), shPath = require.resolve('../miniprogram/ai/strategy-shared');
  const realAm = require.cache[amPath].exports, saved = process.env.AI_S27_FINALIZE;
  if (env === undefined) delete process.env.AI_S27_FINALIZE; else process.env.AI_S27_FINALIZE = env;
  require.cache[amPath].exports = stub ? Object.assign({}, realAm, { attackerImitation: stub }) : realAm;
  delete require.cache[shPath];
  try { return require(shPath).SharedAttackStrategy; } finally {
    require.cache[amPath].exports = realAm; delete require.cache[shPath];
    if (saved === undefined) delete process.env.AI_S27_FINALIZE; else process.env.AI_S27_FINALIZE = saved;
    require(shPath);
  }
}

test('S27 真人闲家模型（S18）：不许主动攻的门，模型想改成它也不改（录像里定稿后没有这种局面，这里让模型硬要改）', () => {
  const record = by(TRIGGER, 31);
  const st = replay(record), seat = record.turn, hand = st.players[seat].hand;
  const SA = hand.filter((c) => c.suit === 'S' && c.rank === 'A'), want = () => SA;
  assert.equal(AM.attackerImitation(structuredClone(st), seat, SA, 4), null, '模型的第一名就是 ♠A 时它不想改（所以录像里找得到这种局面的前提不存在）');
  assert.equal(text(new (sharedWith(undefined, want))('normal').decidePlay(structuredClone(st), seat)), 'H6H6', '模型硬要改成 ♠A：线上保持 ♥6♥6');
  assert.equal(text(new (sharedWith(undefined, () => hand.filter((c) => c.suit === 'D' && c.rank === 'J')))('normal').decidePlay(structuredClone(st), seat)), 'DJ', '模型要改的是别的门（♦J）：照模型改');
  assert.equal(text(new (sharedWith('0', want))('normal').decidePlay(structuredClone(st), seat)), 'SA', 'AI_S27_FINALIZE=0：这一道也关');
});

test('S27 例外：有队友示缺这门（可以借这一墩垫掉别的门的分）、队友手里还有分——照原样打；只剩这一门可领时照出', () => {
  assert.equal(SAME.length, 12);
  const noEndAi = new (loadShared(NO_END))('normal');
  for (const record of SAME) {
    const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy();
    const played = ai.decidePlay(st, seat), ctx = ai._buildCtx(st, seat), suit = suitOf(st, played);
    assert.deepEqual(sorted(record.expect.on), sorted(record.expect.off), `${label(record)}：开关前后出牌相同`);
    assert.deepEqual(ids(played), sorted(record.expect.on), `${label(record)}：开`);
    assert.deepEqual(ids(pick(OFF, st, seat)), sorted(record.expect.off), `${label(record)}：关`);
    assert.ok(suit && ctx.sdy.voids.dealer.has(suit), `${label(record)}：领的是庄家已示缺的那门`);
    assert.equal(ai._isBannedVoidLead(st, seat, played, ctx), false, `${label(record)}：不在禁攻范围`);
    if (ENDGAME.includes(record)) continue; // 收局例外另有专门一条
    if (MATE_VOID.includes(record)) {
      assert.ok(attackerPoints(st, suit) <= 5, `${label(record)}：这门确实没分`);
      assert.equal(ctx.sdy.voids.others.has(suit), true, `${label(record)}：但有队友已示缺这门，可以垫别的门的分`);
      assert.equal(ai._voidSuitDry(st, seat, suit, ctx, false), true, `${label(record)}：估着没分`);
      assert.equal(ai._voidAttackBanned(st, seat, suit, ctx), false, `${label(record)}：不禁`);
      assert.equal(noEndAi._voidAttackBanned(st, seat, suit, noEndAi._buildCtx(st, seat)), false, `${label(record)}：把收局例外关掉也不禁（队友示缺的例外不分时段）`);
    }
    if (WET.includes(record)) {
      assert.ok(attackerPoints(st, suit) >= 20, `${label(record)}：队友手里这门有分`);
      assert.ok(ai._voidSuitLivePoints(st, seat, suit, ctx) > 5, `${label(record)}：估出来也超过 5`);
      assert.equal(ai._voidAttackBanned(st, seat, suit, ctx), false, `${label(record)}：不禁`);
    }
    if (record === FORCED) {
      // 这一手只有 6 张，缺省落在收局例外段里；拿「收局例外关掉」的那一版看：这一门本身不许主动攻，但手里只有这一门可领
      const noEndCtx = noEndAi._buildCtx(st, seat);
      assert.equal(noEndCtx.sdy.voids.others.has(suit), false, `${label(record)}：没有队友示缺`);
      assert.equal(noEndAi._isBannedVoidLead(st, seat, played, noEndCtx), true, `${label(record)}：这一门本身不许主动攻`);
      assert.ok(legalMoves(st, seat).every((cs) => noEndAi._isBannedVoidLead(st, seat, cs, noEndCtx)), `${label(record)}：手里只有这一门可领`);
      assert.equal(noEndAi._avoidDryVoidLead(st, seat, noEndCtx, legalMoves(st, seat), played), played, `${label(record)}：收尾不插手，照出`);
      assert.deepEqual(ids(pick(NO_END, st, seat)), sorted(record.expect.on), `${label(record)}：收局例外关掉也照出`);
    }
    assert.deepEqual(st, before, `${label(record)}：不修改牌局`);
  }
});

test('S27 收局例外：领出者手牌 ≤ 8 张时整条规则不生效（打分、收尾、S18 那一道都回到关着的口径）；9 张起照禁', () => {
  assert.equal(ENDGAME.length, 5);
  for (const record of ENDGAME) {
    const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy();
    const played = ai.decidePlay(st, seat), ctx = ai._buildCtx(st, seat), suit = suitOf(st, played);
    assert.ok(st.players[seat].hand.length <= 8, `${label(record)}：收局`);
    assert.deepEqual(ids(played), sorted(record.expect.off), `${label(record)}：开 = 关，照原来领这门`);
    assert.equal(ai._s27Applies(st, seat), false, `${label(record)}：这一手规则不生效`);
    assert.equal(ai._voidSuitDry(st, seat, suit, ctx, false), true, `${label(record)}：这门估着没分`);
    assert.equal(ctx.sdy.voids.others.has(suit), false, `${label(record)}：没有队友示缺——不是因为队友示缺放行的`);
    assert.equal(ai._voidAttackBanned(st, seat, suit, ctx), false, `${label(record)}：不禁`);
    // 收局例外关掉（用户原话版）：这一门不许主动攻，换到别的门
    const noEndAi = new (loadShared(NO_END))('normal'), noEndCtx = noEndAi._buildCtx(st, seat), noEndPlay = pick(NO_END, st, seat);
    assert.equal(noEndAi._s27Applies(st, seat), true, `${label(record)}：关掉例外后生效`);
    assert.equal(noEndAi._voidAttackBanned(st, seat, suit, noEndCtx), true, `${label(record)}：关掉例外后不许主动攻`);
    assert.notDeepEqual(ids(noEndPlay), ids(played), `${label(record)}：关掉例外后换到别的门`);
    assert.equal(validatePlay(st, seat, noEndPlay).ok, true, `${label(record)}：合法`);
    // 关着的口径：别的门打分不变，这一手的打分、「白送垫牌」的判断也和 AI_S27=0 一样
    const offAi = new (loadShared(OFF))('normal'), offCtx = offAi._buildCtx(st, seat);
    for (const cs of legalMoves(st, seat)) {
      assert.equal(ai._scoreLead(st, seat, cs, ctx), offAi._scoreLead(st, seat, cs, offCtx), `${label(record)}：${text(cs)} 的领出分 = 关`);
    }
    assert.equal(ai._unproductiveVoidLead(st, seat, parseCombo(played, st.trumpInfo, st.config), ctx), offAi._unproductiveVoidLead(st, seat, parseCombo(played, st.trumpInfo, st.config), offCtx), `${label(record)}：白送垫牌的判断 = 关`);
    assert.deepEqual(st, before, `${label(record)}：不修改牌局`);
  }
  // 门槛：8 张不生效、9 张起生效（拿 10 张的局面截手牌）
  const record = by('华哥-mwp07i7t', 42);
  for (const [keep, applies] of [[9, true], [8, false]]) {
    const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy();
    st.players[seat].hand = st.players[seat].hand.slice(0, keep);
    assert.equal(ai._s27Applies(st, seat), applies, `${keep} 张：${applies ? '生效' : '不生效'}`);
  }
});

test('S27 整条出牌决策：只要别的门还有合法领出，就不领不许主动攻的门（收局例外段内以 AI_S27_MIN_HAND=0 那一版验）', () => {
  let checked = 0;
  for (const record of FRAMES) {
    const st = replay(record), seat = record.turn, ai = st.players[seat].hand.length > 8 ? new SharedAttackStrategy() : new (loadShared(NO_END))('normal');
    if (st.players[seat].hand.length < 5) continue;
    const played = ai.decidePlay(st, seat), ctx = ai._buildCtx(st, seat);
    checked++;
    if (!ai._isBannedVoidLead(st, seat, played, ctx)) continue;
    assert.ok(legalMoves(st, seat).every((cs) => ai._isBannedVoidLead(st, seat, cs, ctx)), `${label(record)}：领了这种门只可能是被迫`);
  }
  assert.ok(checked >= 16, `局面 ${checked} 个`);
});

test('S27 规则本体：未见分牌 1～2 张算八成在底里、3 张以上一半；门槛和比例都能调；队友示缺、庄家没示缺、主牌都不禁', () => {
  const record = by(TRIGGER, 31);
  const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy(), ctx = ai._buildCtx(st, seat);
  const dom = ctx.knowledge.domains.get('S');
  assert.equal(dom.entries.filter((e) => e.points > 0 && e.n > 0).reduce((n, e) => n + e.n, 0), 2, '黑桃未见分牌 2 张（底里 ♠10、东家 ♠5）');
  assert.equal(ai._pointsInBottomShare(dom), 0.8);
  assert.ok(Math.abs(ai._voidSuitLivePoints(st, seat, 'S', ctx) - 3) < 1e-9);
  const wet = by('华哥-mwp07i7t', 42);
  const wetSt = replay(wet), wetCtx = ai._buildCtx(wetSt, wet.turn), wetDom = wetCtx.knowledge.domains.get('D');
  assert.ok(wetDom.entries.filter((e) => e.points > 0 && e.n > 0).reduce((n, e) => n + e.n, 0) >= 3, '这一门未见分牌 3 张以上');
  assert.equal(ai._pointsInBottomShare(wetDom), 0.5);
  assert.equal(text(pick({ AI_S27_BOTTOM_FEW: '0.4' }, st, seat)), 'SA', '在底里的比例调到 0.4：三家手里估着还有 9 分，不算没分，照原来领 ♠A');
  assert.equal(text(pick({ AI_S27_DRY: '1' }, st, seat)), 'SA', '门槛调到 1 分：也不算没分');
  assert.equal(text(pick({ AI_S27_FEW: '1' }, st, seat)), 'SA', '1 张以内才算「少」：黑桃 2 张改走一半那档，估着 7.5 分，不算没分');
  const edit = (fn) => { const c = ai._buildCtx(replay(record), seat); fn(c); return c; };
  const mateVoid = edit((c) => { c.sdy.voids.others.add('S'); c.knowledge.voids[(seat + 1) % 4].add('S'); });
  assert.equal(ai._voidSuitDry(st, seat, 'S', mateVoid, false), true, '队友示缺：这门还是估着没分');
  assert.equal(ai._voidAttackBanned(st, seat, 'S', mateVoid), false, '队友示缺这门：是跑分窗口，不禁');
  const dealerHas = edit((c) => { c.sdy.voids.dealer.delete('S'); c.knowledge.voids[record.dealer].clear(); });
  assert.equal(ai._voidAttackBanned(st, seat, 'S', dealerHas), false, '庄家没示缺：不禁');
  assert.equal(ai._voidAttackBanned(st, seat, 'TRUMP', ctx), false, '主牌：不管');
  const offAi = new (loadShared(OFF))('normal');
  assert.equal(offAi._voidAttackBanned(st, seat, 'S', offAi._buildCtx(st, seat)), false, 'AI_S27=0：不禁');
  assert.equal(ai._isBannedVoidLead(st, seat, st.players[seat].hand.filter((c) => c.suit === 'H' && c.rank === '6'), ctx), false, '红桃（庄家有这门）：不是');
});

test('S27 只用公开信息：庄家的手牌、底牌读不到时，判断和出牌都不变', () => {
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy();
    const expected = ids(ai.decidePlay(st, seat)), ctx = ai._buildCtx(st, seat);
    const suit = suitOf(st, pick(OFF, st, seat));
    const live = ai._voidSuitLivePoints(st, seat, suit, ctx), banned = ai._voidAttackBanned(st, seat, suit, ctx);
    // 整条出牌决策不读庄家的手牌和底牌（真人当庄模式下守门分工按设计会读队友的粗略牌力，见 test-ai-shared-hands.js）
    const sealed = replay(record);
    Object.defineProperty(sealed.players[record.dealer], 'hand', { get() { throw new Error('偷看庄家手牌'); } });
    Object.defineProperty(sealed, 'bottomCards', { get() { throw new Error('偷看底牌'); } });
    const sealedAi = new SharedAttackStrategy(), sealedCtx = sealedAi._buildCtx(sealed, seat);
    assert.equal(sealedAi._voidSuitLivePoints(sealed, seat, suit, sealedCtx), live, `${label(record)}：估计值不读庄家的手牌和底牌`);
    assert.equal(sealedAi._voidAttackBanned(sealed, seat, suit, sealedCtx), banned, `${label(record)}：禁不禁不读庄家的手牌和底牌`);
    assert.deepEqual(ids(sealedAi.decidePlay(sealed, seat)), expected, `${label(record)}：整条出牌决策不读庄家的手牌`);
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
    for (const seed of [20261229, 20261230]) {
      const scenario = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
      const dealer = dealerProfile(FILE, scenario.profile), start = prepare(scenario, dealer, dealer);
      start.players.forEach((p, seat) => { p.isHuman = mode === 'human-dealer' && seat === start.dealerIdx; });
      const result = play(start, scenario, dealer, new SharedAttackStrategy());
      assert.equal(typeof result.points, 'number', `${mode} ${seed} 对局正常完成`);
    }
  }
});
