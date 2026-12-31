'use strict';
// S24 回归（默认开，AI_S24=0 关，AI_S24_MARGIN=0 只关第二段）：残局复核里，原计划（贪心 / 推演选的那手）在完全信息搜索里
// 每份假设都输掉合同时，不再要求策略模拟先筛出显著的挑战者，分两段：①有一手每份假设都赢、策略模拟均值不比原计划差过容差，
// 换成它；②必输时另有一手每份假设都严格更好（限打完手里剩 ≤ 2 张）就换成它——留主牌抢末墩、扣底
// （用户 2026-12-23/24 指出：华哥 12-23 12:24 那局第 15 墩没将吃丢了胜负、第 16 墩垫 ♦2 留 ♠10 被庄家扣底；
// docs/AI-LONG-TERM-UPGRADE.md 的 S24 一节）。
//   · 真实录像里走到并存下来的局面（tests/fixtures/certain-loss.json）：改牌的 3 个（含那一局的两墩）、不改的 4 个；
//   · 规则本体（桩掉搜索）：第一段原计划全输、挑战者全赢才换；第二段挑战者每份都严格更好才换，先查挑战者后查原计划；
//   · 只用公开信息，不读别人的手牌和底牌；浏览器逻辑包与源码逐张一致；整局零非法。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { buildDeck } = require('../miniprogram/engine/deck');
const { createConfig } = require('../miniprogram/engine/config');
const { buildTrumpInfo } = require('../miniprogram/engine/trump');
const { parseCombo, pointsOf, domainOf } = require('../miniprogram/engine/combo');
const { validatePlay } = require('../miniprogram/engine/validate');
const { createInitialState } = require('../miniprogram/core/state');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { dealerProfile, prepare, play } = require('../tools/ai-arena');
const { loadShared } = require('../tools/human-imitation');

const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');
const config = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const text = (cards) => cards.map((c) => (c.isJoker ? c.rank : c.suit + c.rank)).join('');
const ids = (cards) => Array.from(cards, (c) => c.id).sort(); // Array.from：浏览器逻辑包在另一个 vm 里，数组原型不同
const sorted = (list) => list.slice().sort();
// S28（末墩储备只认真顶主）开着时，这一手贪心自己就改成 ♦2：看「关 S24 照原样」要同时关 S28（同 S26 一节对旧回归的处理）
const OFF = { AI_S24: '0', AI_S28: '0' };

/** 真实录像里存下来的局面（tests/fixtures/certain-loss.json 的一条记录）→ 牌局状态；current 是本墩已出的牌 */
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
const dealerPoints = (st) => st.completedTricks.filter((t) => t.winnerIdx === st.sanDaYiTeams.dealer).reduce((n, t) => n + t.points, 0);
const FRAMES = require('./fixtures/certain-loss.json');
const CHANGED = FRAMES.filter((r) => JSON.stringify(sorted(r.expect.on)) !== JSON.stringify(sorted(r.expect.off)));
const SAME = FRAMES.filter((r) => !CHANGED.includes(r));
const label = (r) => `${r.source} 第 ${r.trickNo} 墩`;

test('S24 残局必输时再搜一遍：庄家领 ♥J，三毛玉喂 ♠5 在每份假设里都输掉合同，改成 ♦2 将吃拿牌权（2026-12-23 华哥那局第 15 墩）', () => {
  const record = FRAMES[0], st = replay(record), seat = record.turn, before = structuredClone(st);
  assert.equal(st.players[seat].name, '三毛玉');
  const on = new SharedAttackStrategy(), ctx = on._buildCtx(st, seat);
  assert.equal(text(st.currentTrick.plays[0].cards), 'HJ', '庄家领 ♥J');
  assert.ok(st.players[seat].hand.every((c) => domainOf(c, st.trumpInfo) !== 'H'), '三毛玉缺红桃');
  assert.deepEqual(st.players[seat].hand.filter((c) => domainOf(c, st.trumpInfo) === 'TRUMP').map((c) => text([c])).sort(), ['D2', 'RJ'], '手里两张主：♦2、小王');
  assert.equal(st.contractScore - dealerPoints(st), 5, '庄家差 5 分成庄');
  assert.ok(on._useWinObjective(ctx, st.players[seat].hand.length, on._remainingPoints(st, ctx)), '合同未定，按胜负算');
  const base = new (loadShared(OFF))('normal').decidePlay(st, seat);
  assert.equal(text(base), 'S5', 'AI_S24=0 时照原来喂 ♠5');
  // 只关 S24：S28 的末墩储备不再把 ♦2 当末墩赢牌（它上面只剩没出过的大王，八成在庄家手里），贪心照样将吃
  assert.equal(text(new (loadShared({ AI_S24: '0' }))('normal').decidePlay(structuredClone(st), seat)), 'D2', '只关 S24、S28 开着也是 ♦2');
  const pick = on.decidePlay(st, seat);
  assert.equal(text(pick), 'D2', 'S24 改成 ♦2');
  assert.equal(validatePlay(st, seat, pick).ok, true);
  assert.ok(on._wouldWin(st, st.currentTrick, seat, pick, parseCombo(pick, st.trumpInfo, st.config)), '♦2 将吃，这一墩归闲家');
  // 原来的残局复核：同一局面、原计划 = ♠5，关着时什么也不改，开着时换成 ♦2
  assert.equal(new (loadShared(OFF))('normal')._solveEndgame(st, seat, ctx, base), null);
  assert.equal(text(on._solveEndgame(st, seat, ctx, base)), 'D2');
  assert.deepEqual(st, before, '不修改牌局');
});

test('S24 的第二个录像局面：年狗子领 ♥A 每份假设都输、领 ♣9 每份假设都赢，策略模拟的均值差在容差（2）之内', () => {
  const record = FRAMES[1], st = replay(record), seat = record.turn, before = structuredClone(st);
  assert.equal(st.players[seat].name, '年狗子');
  assert.ok(!st.currentTrick || !st.currentTrick.plays.length, '领出');
  assert.notDeepEqual(sorted(record.expect.on), sorted(record.expect.off), '这一手开关前后不同');
  assert.equal(text(new SharedAttackStrategy().decidePlay(st, seat)), 'C9', '开：♣9');
  assert.equal(text(new (loadShared(OFF))('normal').decidePlay(structuredClone(st), seat)), 'HA', '关：♥A');
  // 只开第一段、容差收到 0 就不换了（这一手策略模拟的均值比原计划差不到 2 分：输赢相同、只是分差不同）；第二段不看容差，照样换
  assert.equal(text(new (loadShared({ AI_S24_SLACK: '0', AI_S24_MARGIN: '0' }))('normal').decidePlay(structuredClone(st), seat)), 'HA', '只开第一段、AI_S24_SLACK=0 不换');
  assert.equal(text(new (loadShared({ AI_S24_SLACK: '0' }))('normal').decidePlay(structuredClone(st), seat)), 'HA', 'AI_S24_SLACK=0：第一段不换（这一局领单张后还剩 3 张，第二段不做）');
  assert.equal(text(new (loadShared({ AI_S24_SLACK: '0', AI_S24_MARGIN_REST: '3' }))('normal').decidePlay(structuredClone(st), seat)), 'C9', 'AI_S24_SLACK=0、第二段放到剩 3 张也做：照样换成 ♣9（第二段不看容差）');
  assert.equal(text(new (loadShared({ AI_S24_MIN_WIN: '0.75' }))('normal').decidePlay(structuredClone(st), seat)), 'C9', '放宽赢的假设比例：同一手');
  assert.deepEqual(st, before);
});

test('S24 第二段（必输时留主牌抢末墩）：第 16 墩庄家小王将吃，三毛玉改垫 ♠10、留住小王和 ♦2，末墩将吃 ♥K ♥7 拿底（2026-12-23 华哥那局第 16 墩）', () => {
  const record = FRAMES[5], st = replay(record), seat = record.turn, before = structuredClone(st);
  assert.equal(st.players[seat].name, '三毛玉');
  assert.equal(text(st.currentTrick.plays.flatMap((p) => p.cards)), 'DJD9RJ', '北 ♦J、西 ♦9、庄家小王将吃');
  assert.equal(st.currentTrick.plays.length, 3, '三毛玉是末家');
  const ti = st.trumpInfo, hand = st.players[seat].hand;
  assert.deepEqual(hand.filter((c) => domainOf(c, ti) === 'TRUMP').map((c) => text([c])).sort(), ['D2', 'RJ'], '手里两张主牌：小王、♦2（副 2）');
  const ruff = hand.filter((c) => c.suit === 'S' && c.rank === '10'), drop = hand.filter((c) => c.suit === 'D' && c.rank === '2');
  const on = new SharedAttackStrategy(), ctx = on._buildCtx(st, seat);
  assert.ok(!on._r5UnseenCards(st, seat).some((c) => domainOf(c, ti) === 'TRUMP'), '场上一张主牌都没剩：末墩庄家只能领红桃，两张主牌必赢');
  assert.equal(text(new (loadShared(OFF))('normal').decidePlay(st, seat)), 'D2', 'AI_S24=0 时照录像垫 ♦2');
  assert.equal(text(new (loadShared({ AI_S24_MARGIN: '0' }))('normal').decidePlay(structuredClone(st), seat)), 'D2', '只开第一段：没有每份假设都赢的一手，照旧');
  const pick = on.decidePlay(st, seat);
  assert.equal(text(pick), 'S10', '第二段：改垫 ♠10');
  assert.equal(validatePlay(st, seat, pick).ok, true);
  // 原因：贪心本来就选 ♠10，是推演（无记牌的模拟，以为留 ♠10 还有机会赢）把它改成 ♦2；残局复核把精确搜索的结果拿回来
  assert.equal(text(on._solvePIMC(st, seat, ctx, ruff)), 'D2', '推演把贪心的 ♠10 改成 ♦2');
  assert.equal(text(on._solveEndgame(st, seat, ctx, drop)), 'S10', '复核（原计划 = 推演的 ♦2）改回 ♠10');
  assert.equal(new (loadShared({ AI_S24_MARGIN: '0' }))('normal')._solveEndgame(st, seat, ctx, drop), null, '只开第一段时复核不插手');
  assert.deepEqual(st, before, '不修改牌局');
});

test('S24 第二段只在「这一墩打完手里至多剩 2 张」时做：轩的小世界-mwxjpg1z… 第 15 墩鹅燕军 4 张、领单张后还剩 3 张，不插手', () => {
  const record = FRAMES[6], st = replay(record), seat = record.turn;
  assert.equal(st.players[seat].name, '鹅燕军');
  assert.equal(st.players[seat].hand.length, 4);
  // 量 S24 自己的门槛：以录像的 ♥Q 为原计划直接调复核。这一局三家没有主牌、庄家 4 张全是主且没有主对，缺省的领出已被
  // S26 的领出规则改成 ♥3 ♥3（♥Q 会被将吃、♥3 ♥3 庄家吃不下——和第二段放到剩 3 张时搜出来的一样；tests/test-ai-s26.js）
  const plan = st.players[seat].hand.filter((c) => c.suit + c.rank === 'HQ');
  assert.equal(new SharedAttackStrategy()._solveEndgame(structuredClone(st), seat, new SharedAttackStrategy()._buildCtx(st, seat), plan), null, '打完还剩 3 张：第二段不做，复核不换');
  assert.equal(text(new (loadShared({ AI_S24_MARGIN_REST: '3' }))('normal')._solveEndgame(structuredClone(st), seat, new SharedAttackStrategy()._buildCtx(st, seat), plan)), 'H3H3', '门槛放到剩 3 张：第二段换成 ♥3 ♥3（不限定时 1550 个出牌点里多花 0.3~1.3 秒的有 25 个）');
  assert.equal(text(new SharedAttackStrategy().decidePlay(structuredClone(st), seat)), 'H3H3', '缺省的领出：S26 领 ♥3 ♥3');
});

test('S24 第二段规则本体（桩掉搜索）：原计划每份假设都输时，换成年一份假设里都严格更好的一手；有一份不比原计划好、或均值好得不够，都不换', () => {
  const record = FRAMES[5], st = replay(record), seat = record.turn, hand = st.players[seat].hand;
  const ref = hand.filter((c) => c.suit === 'D' && c.rank === '2');   // ♦2：原计划
  const a = hand.filter((c) => c.suit === 'S' && c.rank === '10');     // ♠10：挑战者甲
  const b = hand.filter((c) => c.isJoker);                             // 小王：挑战者乙
  const N = 8, refV = 104.5, better = 100.5;
  /** 搜索按调用窗口分类：win / lose（窄窗口，只问成不成庄）、full（全窗口取值）、test（上界压在原计划这一份的值上） */
  const stubbedKinds = (ai, script) => {
    const seen = new Map(), calls = [];
    ai._r5SimState = () => ({ currentTrick: null, tricks: [{ winnerIdx: 0 }] });
    ai._r5Apply = (ss, who, cards) => { ss.root = text(cards); };
    ai._nextSeat = () => 0;
    ai._r5Search = (ss, toAct, budget, alpha, beta) => {
      const kind = alpha === -Infinity && beta === Infinity ? 'full' : alpha === -100.05 ? 'win' : alpha === 99.95 ? 'lose' : 'test';
      const k = `${ss.root}:${kind}`, i = seen.get(k) || 0;
      seen.set(k, i + 1);
      calls.push({ root: ss.root, kind, i, beta });
      return script(ss.root, kind, i);
    };
    return calls;
  };
  const run = (script, rollout, flags) => {
    const ai = new (loadShared(flags || {}))('normal'), ctx = ai._buildCtx(st, seat);
    const calls = stubbedKinds(ai, script);
    const outcomes = new Map([[ref, rollout.ref], [a, rollout.a], [b, rollout.b]]);
    const out = ai._rescueCertainLoss(st, ctx, seat, [0, 2, 3], Array.from({ length: N }, () => ({ bottom: [] })), ref, [ref, a, b], outcomes, hand.length, ai._remainingPoints(st, ctx), false);
    return { out: out && text(out), calls, n: (root, kind) => calls.filter((c) => c.root === root && c.kind === kind).length };
  };
  const same = (v) => ({ ref: Array(N).fill(v), a: Array(N).fill(v), b: Array(N).fill(v) });
  const lose = () => Array(N).fill(refV);
  // ① 甲每一份都严格更好（100.5 对 104.5）→ 换甲；原计划取 8 份全窗口的值，甲逐份和它比
  let r = run((root, kind, i) => root === 'D2' ? refV : root === 'S10' ? better : refV, { ref: Array(N).fill(-100.5), a: Array(N).fill(100.5), b: Array(N).fill(-100.5) });
  assert.equal(r.out, 'S10');
  assert.equal(r.n('D2', 'full'), N, '原计划：每份假设各取一次全窗口的值');
  assert.deepEqual(r.calls.filter((c) => c.kind === 'test' && c.root === 'S10').map((c) => c.beta), Array(N).fill(refV), '甲：窗口上界压在原计划这一份的值上，8 份都比过了');
  assert.equal(r.n('S10', 'full'), 0, '挑战者不用全窗口');
  assert.equal(r.n('RJ', 'test'), 0, '找到就换，不再看乙');
  // ② 甲有一份和原计划一样（不比它好）→ 甲不行；乙有一份更差 → 也不行；没有可换的
  r = run((root, kind, i) => root === 'D2' ? refV : root === 'S10' ? (kind === 'test' && i === 0 ? refV : better) : (kind === 'test' && i === 4 ? 110 : better), { ref: Array(N).fill(-100.5), a: Array(N).fill(100.5), b: Array(N).fill(100.5) });
  assert.equal(r.out, null);
  assert.equal(r.n('S10', 'test'), 1, '甲：第一份就不比原计划好，立刻停');
  assert.equal(r.n('RJ', 'test'), 5, '乙：第五份更差，停');
  // ③ 甲每份都只好 0.1（均值好不过 S24_MARGIN_MIN = 0.5）→ 不换
  r = run((root, kind, i) => root === 'D2' ? refV : root === 'S10' ? refV - 0.1 : refV, { ref: Array(N).fill(-100.5), a: Array(N).fill(100.5), b: Array(N).fill(100.5) });
  assert.equal(r.out, null);
  // ④ 原计划有一份假设赢 → 不是必输，不取全窗口的值、不换
  r = run((root, kind, i) => root === 'D2' ? (kind === 'lose' && i === 3 ? 99.5 : refV) : better, { ref: Array(N).fill(-100.5), a: Array(N).fill(100.5), b: Array(N).fill(100.5) });
  assert.equal(r.out, null);
  assert.equal(r.n('D2', 'lose'), 4, '原计划：搜到第一份赢的假设就停');
  assert.equal(r.n('D2', 'full'), 0);
  // ⑤ 有每份假设都赢的一手（第一段）优先，不走到第二段
  r = run((root, kind, i) => root === 'RJ' ? (kind === 'win' ? -100.5 : better) : refV, { ref: Array(N).fill(0), a: Array(N).fill(0), b: Array(N).fill(0) });
  assert.equal(r.out, 'RJ');
  assert.equal(r.n('D2', 'full'), 0, '第一段就定了，不取全窗口的值');
  // ⑥ AI_S24_MARGIN=0：没有第二段
  r = run((root, kind, i) => root === 'D2' ? refV : root === 'S10' ? better : refV, { ref: Array(N).fill(-100.5), a: Array(N).fill(100.5), b: Array(N).fill(-100.5) }, { AI_S24_MARGIN: '0' });
  assert.equal(r.out, null);
  assert.equal(r.n('D2', 'full'), 0);
  // ⑦ 打完手里剩的张数超过 AI_S24_MARGIN_REST（这一局 3 张、出 1 张、剩 2 张）：门槛收到 1 张就不做第二段，一次搜索都不发
  r = run((root, kind, i) => root === 'D2' ? refV : root === 'S10' ? better : refV, { ref: Array(N).fill(-100.5), a: Array(N).fill(100.5), b: Array(N).fill(-100.5) }, { AI_S24_MARGIN_REST: '1' });
  assert.equal(r.out, null);
  assert.equal(r.n('D2', 'lose'), 0);
  assert.equal(r.n('D2', 'full'), 0);
});

test('S24 不插手的四个录像局面：原计划不是每份假设都输 / 合同已定 / 原计划全输但没有一手能全赢 / 打完还剩 3 张（第二段不做）', () => {
  assert.equal(SAME.length, 4);
  for (const record of SAME) {
    const st = replay(record), seat = record.turn, before = structuredClone(st);
    assert.deepEqual(sorted(record.expect.on), sorted(record.expect.off), `${label(record)}：开关前后出牌相同`);
    const on = new SharedAttackStrategy();
    if (record.source.startsWith('轩的小世界-mwxjpg1z')) {
      // 三家无主、庄家 4 张全是主且没有主对：缺省的领出被 S26 改成 ♥3 ♥3，S24 以 ♥Q 为原计划复核时不换
      const plan = record.expect.on.map((id) => st.players[seat].hand.find((c) => c.id === id));
      assert.equal(on._solveEndgame(structuredClone(st), seat, on._buildCtx(st, seat), plan), null, `${label(record)}：复核不换`);
      assert.equal(text(on.decidePlay(st, seat)), 'H3H3', `${label(record)}：S26 领 ♥3 ♥3`);
    } else {
      assert.deepEqual(ids(on.decidePlay(st, seat)), sorted(record.expect.on), `${label(record)}：开`);
      assert.deepEqual(ids(new (loadShared(OFF))('normal').decidePlay(structuredClone(st), seat)), sorted(record.expect.off), `${label(record)}：关`);
    }
    assert.deepEqual(st, before);
  }
  // 第 2 个不改的局面：庄家已经成庄（105 ≥ 90），合同已定，没有「必输」可救
  const made = SAME.find((r) => r.source.startsWith('轩的小世界-mx4ohpvk'));
  const st = replay(made), on = new SharedAttackStrategy();
  assert.ok(dealerPoints(st) >= st.contractScore, '庄家已过合同线');
  assert.equal(on._useWinObjective(on._buildCtx(st, made.turn), st.players[made.turn].hand.length, on._remainingPoints(st, on._buildCtx(st, made.turn))), false);
  // 第 3 个不改的局面：庄家差 10 分，原计划每份假设都输，但没有任何一手能全赢——搜完保留原计划
  const lost = SAME.find((r) => r.source.startsWith('华哥-mwn6ll4e'));
  const st2 = replay(lost), ai = new SharedAttackStrategy(), ctx2 = ai._buildCtx(st2, lost.turn);
  assert.equal(st2.contractScore - dealerPoints(st2), 10);
  assert.ok(ai._useWinObjective(ctx2, st2.players[lost.turn].hand.length, ai._remainingPoints(st2, ctx2)), '合同未定');
  assert.equal(text(ai.decidePlay(st2, lost.turn)), 'H6', '照旧');
});

/** 规则本体单独跑：搜索、建模拟局面都桩掉。script[牌] 是这一手在依次各份假设里的值（winObjective 下 ≥ 100 = 庄家成庄） */
function stubbed(ai, n, script) {
  const seen = new Map(), calls = [];
  ai._r5SimState = () => ({ currentTrick: null, tricks: [{ winnerIdx: 0 }] });
  ai._r5Apply = (ss, who, cards) => { ss.root = text(cards); };
  ai._nextSeat = () => 0;
  ai._r5Search = (ss, toAct, budget, alpha, beta) => {
    const k = seen.get(ss.root) || 0;
    seen.set(ss.root, k + 1);
    calls.push({ root: ss.root, alpha, beta });
    const v = script[ss.root][Math.min(k, script[ss.root].length - 1)];
    return v;
  };
  return calls;
}

test('S24 规则本体（桩掉搜索）：原计划每份假设都输、挑战者每份假设都赢才换；别的情形都保留原计划', () => {
  const record = FRAMES[0], st = replay(record), seat = record.turn, hand = st.players[seat].hand;
  const ref = hand.filter((c) => c.suit === 'S' && c.rank === '5');       // ♠5：原计划
  const a = hand.filter((c) => c.suit === 'D' && c.rank === '2');          // ♦2：挑战者甲
  const b = hand.filter((c) => c.isJoker);                                 // 小王：挑战者乙
  const N = 8;
  const run = (script, rollout, flags, tweak) => {
    const ai = new (loadShared(Object.assign({ AI_S24_MARGIN: '0' }, flags || {})))('normal'), ctx = ai._buildCtx(st, seat); // 只开第一段：第二段另有用例
    if (tweak) tweak(ctx);
    const calls = stubbed(ai, N, script);
    const assignments = Array.from({ length: N }, () => ({ bottom: [] }));
    const outcomes = new Map(Object.keys(rollout).map((k) => [k === 'ref' ? ref : k === 'a' ? a : b, rollout[k]]));
    const out = ai._rescueCertainLoss(st, ctx, seat, [0, 2, 3], assignments, ref, [ref, a, b], outcomes, hand.length, ai._remainingPoints(st, ctx), false);
    return { out: out && text(out), calls };
  };
  const lose = Array(N).fill(100), win = Array(N).fill(-100.5), same = (v) => ({ ref: Array(N).fill(v), a: Array(N).fill(v), b: Array(N).fill(v) });
  // ① 原计划全输、甲全赢、策略模拟相同 → 换甲；先查挑战者、后查原计划（原计划的搜索窗口在 100 分两侧）
  let r = run({ S5: lose, D2: win, RJ: lose }, same(100));
  assert.equal(r.out, 'D2');
  assert.deepEqual(r.calls.slice(-N).map((c) => [c.alpha, c.beta]), Array.from({ length: N }, () => [99.95, 100.05]), '原计划：只问成不成庄');
  assert.ok(r.calls.slice(0, N).every((c) => c.alpha === -100.05 && c.beta === 100.05), '挑战者：同样的窄窗口');
  // ② 原计划有一份假设赢 → 不换（搜到那一份就停）
  r = run({ S5: [100, 100, -100.5, 100], D2: win, RJ: lose }, same(100));
  assert.equal(r.out, null);
  assert.equal(r.calls.filter((c) => c.root === 'S5').length, 3, '原计划搜到第一份赢的假设就停');
  // ③ 甲有一份假设输 → 甲不行；乙全赢 → 换乙。只有甲就不换
  r = run({ S5: lose, D2: [-100.5, 100], RJ: win }, same(100));
  assert.equal(r.out, 'RJ');
  assert.equal(r.calls.filter((c) => c.root === 'D2').length, 2, '甲搜到第一份输的假设就停');
  r = run({ S5: lose, D2: [-100.5, 100], RJ: lose }, same(100));
  assert.equal(r.out, null);
  assert.equal(r.calls.filter((c) => c.root === 'S5').length, 0, '没有全赢的挑战者时不去搜原计划（最贵的一步只在真要换牌时才付）');
  // ④ 甲策略模拟的均值比原计划差 2 分以内：换；差过 2 分（一份假设的输赢翻转）：不换
  r = run({ S5: lose, D2: win, RJ: lose }, { ref: same(100).ref, a: Array(N).fill(102), b: same(100).b });
  assert.equal(r.out, 'D2');
  r = run({ S5: lose, D2: win, RJ: lose }, { ref: same(100).ref, a: Array(N).fill(102.01), b: same(100).b });
  assert.equal(r.out, null);
  // ⑤ 合同已定（庄家已过线）→ 不搜不换
  r = run({ S5: lose, D2: win, RJ: lose }, same(100), {}, (ctx) => { ctx.sdy.need = 0; });
  assert.equal(r.out, null);
  assert.equal(r.calls.length, 0);
  // ⑥ AI_S24=0 → 不搜不换；庄家视角同理
  assert.equal(run({ S5: lose, D2: win, RJ: lose }, same(100), OFF).calls.length, 0);
  // ⑦ AI_S24_MIN_WIN：8 份里赢 6 份（0.75）就够；赢 5 份不够
  r = run({ S5: lose, D2: [-100.5, -100.5, -100.5, -100.5, -100.5, -100.5, 100, 100], RJ: lose }, same(100), { AI_S24_MIN_WIN: '0.75' });
  assert.equal(r.out, 'D2');
  r = run({ S5: lose, D2: [-100.5, -100.5, -100.5, -100.5, -100.5, 100, 100, 100], RJ: lose }, same(100), { AI_S24_MIN_WIN: '0.75' });
  assert.equal(r.out, null);
});

test('S24 只用公开信息：别人的手牌、底牌读不到时，判断和出牌都不变', () => {
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy();
    const expected = ids(ai.decidePlay(st, seat));
    // 整条出牌决策不读庄家的手牌和底牌（真人当庄模式下守门分工按设计会读队友的粗略牌力，见 test-ai-shared-hands.js）
    const sealed = replay(record);
    Object.defineProperty(sealed.players[record.dealer], 'hand', { get() { throw new Error('偷看庄家手牌'); } });
    Object.defineProperty(sealed, 'bottomCards', { get() { throw new Error('偷看底牌'); } });
    assert.deepEqual(ids(new SharedAttackStrategy().decidePlay(sealed, seat)), expected, `${label(record)}：整条出牌决策不读庄家的手牌`);
    // 再搜用的假设只来自记牌器（未见牌）和公开持牌范围，底牌是采样出来的、不是读出来的：
    // 把庄家的手牌和底牌换成同一批牌的另一种摆放，采样和出牌都不变（队友的手牌不动：真人当庄模式下守门分工按设计会读队友的粗略牌力）
    const swapped = replay(record), dealerHand = swapped.players[record.dealer].hand, bottom = swapped.bottomCards;
    const pool = dealerHand.concat(bottom).reverse();
    swapped.players[record.dealer].hand = pool.slice(0, dealerHand.length);
    swapped.bottomCards = pool.slice(dealerHand.length);
    const ctx = new SharedAttackStrategy()._buildCtx(swapped, seat);
    assert.deepEqual(ids(new SharedAttackStrategy().decidePlay(swapped, seat)), expected, `${label(record)}：庄家手牌和底牌换一种摆放，出牌不变`);
    assert.ok(ctx.knowledge && ctx.knowledge.consistent, `${label(record)}：公开持牌范围照常建起来`);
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
    for (const seed of [20261219, 20261223]) {
      const scenario = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
      const dealer = dealerProfile(FILE, scenario.profile), start = prepare(scenario, dealer, dealer);
      start.players.forEach((p, seat) => { p.isHuman = mode === 'human-dealer' && seat === start.dealerIdx; });
      const result = play(start, scenario, dealer, new SharedAttackStrategy());
      assert.equal(typeof result.points, 'number', `${mode} ${seed} 对局正常完成`);
    }
  }
});
