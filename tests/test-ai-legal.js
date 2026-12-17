/**
 * tests/test-ai-legal.js —— AI 合法性压测（验收 3：≥100 局零非法出牌）。
 *
 * 每局完整流程：发牌 → 亮主/反主（或翻底）→ 埋底 → 逐墩 → 结算升级；
 * 断言：零非法出牌（RuleError）、零空 legalMoves、分守恒（总 200）、结算合法。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_CONFIG, createConfig } = require('../miniprogram/engine/config');
const { createInitialState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { runRoundToScoring, stepAI } = require('../miniprogram/core/dealer-ai-loop');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');
const { createRng } = require('../miniprogram/utils/random');
const { computeLevelGain } = require('../miniprogram/engine/settle');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { GameService } = require('../miniprogram/services/game-service');

const ROUNDS = 100;

test(`AI 压测：${ROUNDS} 局完整模拟，零非法出牌`, () => {
  const ai = new GreedyStrategy('normal');
  let totalTricks = 0;
  let attackWins = 0;
  let defenseWins = 0;
  let bigLights = 0;      // 大光局数
  let noTrumpRounds = 0;  // 无主局数
  let throwRounds = 0;    // 出现甩牌领出的局数

  for (let seed = 1; seed <= ROUNDS; seed++) {
    const rng = createRng(seed);
    const st0 = createInitialState(DEFAULT_CONFIG, null, rng);
    // runRoundToScoring 内部：任何非法（validatePlay/transition 抛 RuleError）都会 throw
    const { state, illegalCount } = runRoundToScoring(st0, ai, rng);
    assert.equal(illegalCount, 0, `seed=${seed} 出现非法出牌`);

    // 终态合法
    assert.equal(state.phase, 'SCORING', `seed=${seed} 未到 SCORING`);
    state.players.forEach((p, i) => assert.equal(p.hand.length, 0, `seed=${seed} 玩家${i}手牌未清空`));

    // 墩完整性：每墩 4 家、同张数、有赢家、有分
    state.completedTricks.forEach((t, ti) => {
      assert.equal(t.plays.length, 4, `seed=${seed} trick${ti} 不足 4 家`);
      const n = t.leadCombo.n;
      t.plays.forEach((p) => assert.equal(p.cards.length, n));
      assert.ok(t.winnerIdx !== null && t.winnerIdx >= 0 && t.winnerIdx <= 3);
      if (t.leadCombo.type === 'throw') throwRounds++;
    });
    totalTricks += state.completedTricks.length;

    // 分守恒：场上分 + 底牌分 = 200；攻方得分 = 场上攻方分 +（攻方赢末墩时）底牌分×倍数
    const cfg = state.config;
    const onTable = state.completedTricks.reduce((s, t) => s + t.points, 0);
    const bottomPts = state.bottomCards.reduce((s, c) => s + (cfg.pointValues[c.rank] || 0), 0);
    assert.equal(onTable + bottomPts, 200, `seed=${seed} 分不守恒`);
    const settle = state.lastSettle;
    assert.ok(settle);
    const attackOnTable = state.completedTricks
      .filter((t) => state.players[t.winnerIdx].team === state.attackTeam)
      .reduce((s, t) => s + t.points, 0);
    const expectAttack = attackOnTable + (settle.bottomGained || 0);
    assert.equal(settle.attackPoints, expectAttack, `seed=${seed} 攻方分不一致`);
    assert.equal(settle.bottomPoints, bottomPts);

    // 结算合法：升级数符合 R18 表
    const gain = computeLevelGain(settle.attackPoints, cfg);
    if (!settle.passedA) {
      assert.equal(gain.levels, settle.levelsGained, `seed=${seed} 升级数与 R18 不符`);
    }
    if (settle.winnerTeam === state.attackTeam) attackWins++;
    else defenseWins++;
    if (settle.attackPoints === 0) bigLights++;
    if (state.trumpInfo.isNoTrump) noTrumpRounds++;

    // 序列化健壮（每 20 局抽查）
    if (seed % 20 === 0) {
      const json = JSON.stringify(state);
      assert.ok(json.length > 1000);
    }
  }

  console.log(`[压测] ${ROUNDS}局 | 平均墩数 ${(totalTricks / ROUNDS).toFixed(1)} | 攻方胜 ${attackWins} 守方胜 ${defenseWins} | 大光 ${bigLights} | 无主局 ${noTrumpRounds} | 含甩牌局 ${throwRounds}`);
  // 覆盖面合理性：100 局应至少出现若干攻/守胜利（随机性下几乎必然）
  assert.ok(attackWins > 0 && defenseWins > 0, '胜负分布异常');
});

test('AI 压测：R11/R12 严格模式下零非法（含跟牌结构）', () => {
  const ai = new GreedyStrategy('normal');
  for (let seed = 1000; seed < 1010; seed++) {
    const rng = createRng(seed);
    const st0 = createInitialState(DEFAULT_CONFIG, null, rng);
    const { state, illegalCount } = runRoundToScoring(st0, ai, rng);
    assert.equal(illegalCount, 0);
    assert.equal(state.phase, 'SCORING');
  }
});

test('AI 压测：R14=smallest 罚则模式下也零非法', () => {
  const cfg = createConfig({ throwPenalty: 'smallest' });
  const ai = new GreedyStrategy('normal');
  for (let seed = 2000; seed < 2010; seed++) {
    const rng = createRng(seed);
    const st0 = createInitialState(cfg, null, rng);
    const { state, illegalCount } = runRoundToScoring(st0, ai, rng);
    assert.equal(illegalCount, 0);
    assert.equal(state.phase, 'SCORING');
  }
});

test('AI 压测：连续多局（NEXT_ROUND 链路）升级正确', () => {
  const ai = new GreedyStrategy('normal');
  const rng = createRng(77);
  let state = createInitialState(DEFAULT_CONFIG, null, rng); // INIT_DEAL
  let rounds = 0;
  while (rounds < 5) {
    const r = runRoundToScoring(state, ai, rng); // 内部完成 DEAL
    state = r.state;
    assert.equal(state.phase, 'SCORING');
    rounds++;
    state = transition(state, { type: 'NEXT_ROUND' });
    if (state.phase === 'GAME_OVER') break;
    assert.equal(state.phase, 'INIT_DEAL');
    assert.equal(state.roundNo, rounds + 1);
  }
  assert.ok(rounds >= 1);
});

/* ========== AI 出牌兜底（stepAI）：策略抛异常 / 给出不合法牌，牌局不能停在 AI 的回合上 ========== */

const FB_PLAYERS = ['S', 'E', 'N', 'W'].map((seat, i) => ({ seat, team: i % 2 === 0 ? 0 : 1, isHuman: false, name: `AI${i}` }));
const fbIds = (cards) => cards.map((c) => c.id).sort().join(',');

/** 全 AI 的三打一局，发牌并推进到 PLAYING（庄家埋完底、轮到 AI 出牌） */
function fbPlayingState(seed) {
  const cfg = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
  const rng = createRng(seed);
  let st = createInitialState(cfg, FB_PLAYERS, rng);
  const ai = new GreedyStrategy('normal');
  st = transition(st, { type: 'DEAL', rng });
  for (let i = 0; i < 200 && st.phase !== 'PLAYING'; i++) {
    if (st.phase === 'INIT_DEAL') { st = transition(st, { type: 'DEAL', rng }); continue; }
    const r = stepAI(st, ai, rng);
    assert.ok(r.acted, `seed=${seed} 阶段 ${st.phase} 未推进`);
    assert.equal(r.fallback, undefined, `seed=${seed} 正常策略不应走兜底：${r.fallback}`);
    st = r.state;
  }
  assert.equal(st.phase, 'PLAYING', `seed=${seed} 应进入 PLAYING`);
  assert.equal(st.players[st.turnIdx].isHuman, false);
  return { st, rng };
}

test('AI 出牌兜底：策略抛异常时改出第一个合法牌，牌局继续', () => {
  const { st, rng } = fbPlayingState(1);
  const seat = st.turnIdx, before = st.players[seat].hand.length;
  const throwing = { decidePlay() { throw new TypeError("Cannot read properties of null (reading 'type')"); } };
  const r = stepAI(st, throwing, rng);
  assert.equal(r.acted, true);
  assert.equal(r.what, `PLAY:${seat}`);
  assert.match(r.fallback, /AI 出牌异常.*reading 'type'/);
  assert.equal(fbIds(r.action.cards), fbIds(legalMoves(st, seat)[0]), '兜底出的是第一个合法牌');
  assert.equal(validatePlay(st, seat, r.action.cards).ok, true);
  assert.equal(r.state.players[seat].hand.length, before - r.action.cards.length, '牌已出手，回合推进');
});

test('AI 出牌兜底：策略给出的牌不合法时同样回退', () => {
  const { st, rng } = fbPlayingState(2);
  const seat = st.turnIdx;
  const ghost = Object.assign({}, st.players[seat].hand[0], { id: '9ZZ9' });
  const r = stepAI(st, { decidePlay: () => [ghost] }, rng);
  assert.equal(r.acted, true);
  assert.match(r.fallback, /AI 选择不合法/);
  assert.equal(fbIds(r.action.cards), fbIds(legalMoves(st, seat)[0]));
  assert.equal(validatePlay(st, seat, r.action.cards).ok, true);
});

test('AI 出牌兜底：正常策略的选择原样落盘，不打兜底标记', () => {
  const { st } = fbPlayingState(3);
  const seat = st.turnIdx;
  const want = new GreedyStrategy('normal').decidePlay(st, seat, createRng(4242));
  const r = stepAI(st, new GreedyStrategy('normal'), createRng(4242));
  assert.equal(r.fallback, undefined);
  assert.equal(fbIds(r.action.cards), fbIds(want));
});

test('AI 出牌兜底：GameService.tick 记 AI_PLAY_FALLBACK 日志，后续 tick 照常推进', () => {
  const cfg = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
  const svc = new GameService({ config: cfg, seed: 11 });
  svc.startGame();
  svc.state.players.forEach((p) => { p.isHuman = false; });
  for (let i = 0; i < 200 && svc.state.phase !== 'PLAYING'; i++) svc.tick();
  assert.equal(svc.state.phase, 'PLAYING');
  const seat = svc.state.turnIdx;
  const normal = svc.ai;
  svc.ai = { decidePlay() { throw new Error('boom'); } };
  const r = svc.tick();
  assert.equal(r.acted, true);
  const logged = svc.logger.query({ type: 'AI_PLAY_FALLBACK' });
  assert.equal(logged.length, 1);
  assert.equal(logged[0].data.playerIdx, seat);
  assert.match(logged[0].data.reason, /boom/);
  // 换回正常策略后继续往下打，不再有兜底
  svc.ai = normal;
  for (let i = 0; i < 30; i++) svc.tick();
  assert.equal(svc.logger.query({ type: 'AI_PLAY_FALLBACK' }).length, 1);
  assert.ok(svc.state.phase === 'PLAYING' || svc.state.phase === 'SCORING');
});
