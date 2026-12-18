/**
 * S19：AI 坐庄时按真人庄家牌路模型出牌和埋底（ai/dealer-imitation-model.js）。
 * 覆盖：只在庄家座位不是真人时生效、开关、埋底合法、不读闲家手牌、全 AI 整局、H5 bundle 一致。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { SharedAttackStrategy, isAiDealer, isAiDealerTeam, canShareHands } = require('../miniprogram/ai/strategy-shared');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');
const DM = require('../miniprogram/ai/dealer-imitation-model');
const { scenarios } = require('../tools/ai-arena');
const { validatePlay, legalMoves } = require('../miniprogram/engine/validate');
const { transition } = require('../miniprogram/core/statemachine');
const { createConfig } = require('../miniprogram/engine/config');
const { createInitialState } = require('../miniprogram/core/state');
const { scoreBidOptions } = require('../miniprogram/engine/bid');
const { createRng } = require('../miniprogram/utils/random');

const SHARED = require.resolve('../miniprogram/ai/strategy-shared.js');
const keyOf = (cs) => cs.map((c) => c.id).sort().join('+');
const greedyPlay = (ai, st, seat) => GreedyStrategy.prototype.decidePlay.call(ai, st, seat);
const greedyBury = (ai, st, seat) => GreedyStrategy.prototype.decideBury.call(ai, st, seat);

const deal47006 = () => scenarios(8, 47001).find((s) => s.seed === 47006);

/** 按场景发牌、叫分、选主（都走线上 AI），停在 phase（BURYING / PLAYING） */
function toPhase(scenario, phase) {
  assert.ok(scenario, '场景不存在');
  const cfg = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest', playDirection: scenario.direction });
  const rng = createRng(scenario.seed * 13 + 1), ai = new SharedAttackStrategy();
  let st = createInitialState(cfg, null, createRng(scenario.seed), { dealerIdx: scenario.firstBidder });
  for (let step = 0; step < 200; step++) {
    if (st.phase === phase) return st;
    if (st.phase === 'INIT_DEAL') st = transition(st, { type: 'DEAL', rng });
    else if (st.phase === 'BIDDING') {
      const seat = st.turnIdx, score = ai.decideScoreBid(st, seat, scoreBidOptions(st, seat, cfg), rng);
      st = transition(st, score === null ? { type: 'PASS_BID', playerIdx: seat, ts: 0 } : { type: 'SCORE_BID', playerIdx: seat, score, ts: 0 });
    } else if (st.phase === 'CHOOSE_TRUMP') st = transition(st, { type: 'CHOOSE_TRUMP', playerIdx: st.dealerIdx, suit: ai.decideTrumpSuit(st, st.dealerIdx), ts: 0 });
    else if (st.phase === 'BURYING') st = transition(st, { type: 'BURY', playerIdx: st.dealerIdx, cards: ai.decideBury(st, st.dealerIdx, rng), ts: 0 });
    else throw new Error(`准备阶段异常 ${st.phase}`);
  }
  throw new Error(`没走到 ${phase}`);
}

/** 按给定环境变量重新加载一份 SharedAttackStrategy（用完恢复环境和缓存） */
function loadWith(env) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  delete require.cache[SHARED];
  const S = require(SHARED).SharedAttackStrategy;
  delete require.cache[SHARED];
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  require(SHARED);
  return S;
}

test('S19：AI 坐庄时按真人庄家模型出牌和埋底；庄家是真人、关闭开关时都是原来的选择', () => {
  const ai = new SharedAttackStrategy();
  // 47006 这副牌：AI 庄家第一手，模型领方块 A 对，贪心领黑桃 Q 对
  const st = toPhase(deal47006(), 'PLAYING');
  st.players.forEach((p) => { p.isHuman = false; });
  const greedy = greedyPlay(ai, st, st.dealerIdx), model = DM.dealerImitation(st, st.dealerIdx);
  assert.equal(keyOf(model), '0DA+1DA', '模型领方块 A 对');
  assert.equal(keyOf(greedy), '0SQ+1SQ', '贪心领黑桃 Q 对');
  assert.equal(validatePlay(st, st.dealerIdx, model).ok, true);
  assert.equal(isAiDealer(st, st.dealerIdx), true);
  assert.equal(isAiDealerTeam(st, (st.dealerIdx + 1) % 4), true, 'AI 坐庄、这家是 AI 闲家');
  assert.deepEqual(ai.decidePlay(st, st.dealerIdx), model, '全 AI 对局：AI 庄家出模型的牌');
  assert.equal(ai.humanDealerMode, undefined, '庄家分支不碰闲家的状态');

  // 庄家是真人（真人坐庄时轮不到 AI 出庄家的牌；提示等路径也不会用模型）
  const humanDealer = structuredClone(st);
  humanDealer.players[st.dealerIdx].isHuman = true;
  assert.equal(isAiDealer(humanDealer, st.dealerIdx), false);
  assert.deepEqual(ai.decidePlay(humanDealer, st.dealerIdx), greedy, '庄家是真人时还是原来的选择');
  // 真人当闲家：AI 庄家照常走模型；真人那一家的队友判定是 false，AI 队友是 true
  const humanAttacker = structuredClone(st);
  humanAttacker.players[(st.dealerIdx + 1) % 4].isHuman = true;
  assert.deepEqual(ai.decidePlay(humanAttacker, st.dealerIdx), model, '真人当闲家时 AI 庄家出模型的牌');
  assert.equal(isAiDealerTeam(humanAttacker, (st.dealerIdx + 1) % 4), false);
  assert.equal(isAiDealerTeam(humanAttacker, (st.dealerIdx + 2) % 4), true);
  assert.equal(canShareHands(humanAttacker, (st.dealerIdx + 2) % 4), false, '真人当闲家时不开放共读');

  assert.deepEqual(new (loadWith({ AI_S19: '0' }))().decidePlay(st, st.dealerIdx), greedy, 'AI_S19=0 关闭');

  // 埋底：同一副牌，模型埋黑桃 6（留梅花 7 对），贪心埋梅花 7
  const bury = toPhase(deal47006(), 'BURYING');
  bury.players.forEach((p) => { p.isHuman = false; });
  const bGreedy = greedyBury(ai, bury, bury.dealerIdx), bModel = DM.dealerBuryImitation(bury, bury.dealerIdx);
  assert.notEqual(keyOf(bModel), keyOf(bGreedy), '模型埋底和贪心不同');
  assert.deepEqual(ai.decideBury(bury, bury.dealerIdx), bModel, 'AI 坐庄：按模型埋底');
  assert.equal(bModel.length, bury.config.bottomCards);
  assert.ok(bModel.every((c) => bury.players[bury.dealerIdx].hand.includes(c)), '埋的都是自己手里的牌');
  assert.equal(transition(bury, { type: 'BURY', playerIdx: bury.dealerIdx, cards: bModel, ts: 0 }).phase, 'PLAYING', '规则引擎接受这手埋底');
  const humanBury = structuredClone(bury);
  humanBury.players[bury.dealerIdx].isHuman = true;
  assert.deepEqual(ai.decideBury(humanBury, humanBury.dealerIdx), bGreedy, '庄家是真人：还是原来的埋法');
  assert.deepEqual(new (loadWith({ AI_S19_BURY: '0' }))().decideBury(bury, bury.dealerIdx), bGreedy, 'AI_S19_BURY=0 只换出牌');
  assert.deepEqual(new (loadWith({ AI_S19: '0' }))().decideBury(bury, bury.dealerIdx), bGreedy, 'AI_S19=0 连埋底一起关');
});

test('S19：庄家模型只看庄家自己能知道的信息；闲家手牌藏起来特征逐项不变、一次不读', () => {
  assert.equal(DM.CAND.length, 42);
  assert.equal(DM.CTX.length, 16);
  assert.equal(DM.D, DM.CAND_DIM + DM.CTX_DIM);
  const ai = new SharedAttackStrategy();
  const open = toPhase(deal47006(), 'PLAYING');
  open.players.forEach((p) => { p.isHuman = false; });
  // 开局 + 走 9 手以后（墩里已经有别人的牌）
  let mid = open;
  for (let i = 0; i < 9; i++) mid = transition(mid, { type: 'PLAY', playerIdx: mid.turnIdx, cards: ai.decidePlay(mid, mid.turnIdx), ts: 0 });
  for (const st of [open, mid]) {
    const seat = st.dealerIdx, before = JSON.stringify(st);
    const a = DM.featurize(st, seat);
    assert.equal(JSON.stringify(st), before, '不改局面');
    assert.equal(a.cand.length, a.legal.length);
    assert.ok(a.cand.every((v) => v.length === DM.CAND_DIM) && a.ctx.length === DM.CTX_DIM);
    const truth = legalMoves(st, seat).map(keyOf);
    assert.ok(a.legal.length >= 1 && a.legal.every((cs) => truth.includes(keyOf(cs))), '候选是引擎合法出法的子集（公开视图下不保证成立的甩牌不进候选）');
    // 把三个闲家的真实手牌换成「一读就报错」：公开决策视图用的是未见牌，不该碰它们
    const sealed = structuredClone(st);
    let reads = 0;
    sealed.players.forEach((p, i) => {
      if (i === seat) return;
      Object.defineProperty(p, 'hand', { get() { reads++; throw Error('读取禁止的手牌'); } });
    });
    const b = DM.featurize(sealed, seat);
    assert.equal(reads, 0, '不读闲家的手牌');
    assert.deepEqual({ aiBest: b.aiBest, ctx: Array.from(b.ctx), cand: b.cand.map((v) => Array.from(v)), legal: b.legal.map(keyOf) },
      { aiBest: a.aiBest, ctx: Array.from(a.ctx), cand: a.cand.map((v) => Array.from(v)), legal: a.legal.map(keyOf) });
    const u = DM.logits(a);
    assert.equal(u.length, a.legal.length);
    assert.ok(u.every(Number.isFinite));
    assert.deepEqual(Array.from(DM.logits(b)), Array.from(u));
  }
});

test('全 AI 对局：整局合法、不改局面、分数守恒，AI 庄家确实在走模型', () => {
  const ai = new SharedAttackStrategy();
  let modelLeads = 0;
  for (const scenario of scenarios(3, 47101)) {
    let st = toPhase(scenario, 'PLAYING');
    st.players.forEach((p) => { p.isHuman = false; });
    let dealerTurns = 0;
    for (let step = 0; step < 200 && st.phase === 'PLAYING'; step++) {
      const seat = st.turnIdx, before = JSON.stringify(st), pick = ai.decidePlay(st, seat);
      assert.equal(JSON.stringify(st), before);
      assert.equal(validatePlay(st, seat, pick).ok, true);
      // 只在庄家前三次领出上和贪心比（贪心的推演慢）：至少有一次走的是模型的牌
      if (seat === st.dealerIdx && !st.currentTrick && dealerTurns++ < 3 && keyOf(pick) !== keyOf(greedyPlay(ai, st, seat))) modelLeads++;
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards: pick, ts: 0 });
    }
    assert.equal(st.phase, 'SCORING');
    assert.equal(st.lastSettle.dealerPoints + st.lastSettle.attackerPoints, 200);
  }
  assert.ok(modelLeads > 0, 'AI 庄家有的领出和贪心不同（走的是模型）');
});

test('AI 坐庄时闲家默认不带 S16 的喂分加分（AI_S16_ALL=1 才开）', () => {
  const probe = (S) => {
    const ai = new S(), seen = [], orig = ai._scoreFollow;
    ai._scoreFollow = function (st, seat, cs, ctx) { seen.push(!!this.humanDealerMode); return orig.call(this, st, seat, cs, ctx); };
    // 全 AI 对局第一墩：AI 庄家领出后，下一个 AI 闲家跟牌
    let st = toPhase(deal47006(), 'PLAYING');
    st.players.forEach((p) => { p.isHuman = false; });
    st = transition(st, { type: 'PLAY', playerIdx: st.dealerIdx, cards: ai.decidePlay(st, st.dealerIdx), ts: 0 });
    assert.notEqual(st.turnIdx, st.dealerIdx);
    ai.decidePlay(st, st.turnIdx);
    assert.ok(seen.length > 0, '跟牌决策应经过 _scoreFollow');
    return seen;
  };
  assert.ok(probe(SharedAttackStrategy).every((v) => v === false), '默认：AI 坐庄时 S16 不生效');
  assert.ok(probe(loadWith({ AI_S16_ALL: '1' })).every((v) => v === true), 'AI_S16_ALL=1：生效');
});

test('H5 无 process 环境：全 AI 对局下 AI 庄家的出牌和埋底与 Node 侧一致', () => {
  const sandbox = { console, window: {} };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../h5/js/game-bundle.js'), 'utf8'), sandbox);
  const ai = new SharedAttackStrategy(), browserAI = new sandbox.window.GameCore.GameService().ai;
  const st = toPhase(deal47006(), 'PLAYING');
  st.players.forEach((p) => { p.isHuman = false; });
  assert.deepEqual(Array.from(browserAI.decidePlay(st, st.dealerIdx), (c) => c.id), ai.decidePlay(st, st.dealerIdx).map((c) => c.id));
  const bury = toPhase(deal47006(), 'BURYING');
  bury.players.forEach((p) => { p.isHuman = false; });
  assert.deepEqual(Array.from(browserAI.decideBury(bury, bury.dealerIdx), (c) => c.id), ai.decideBury(bury, bury.dealerIdx).map((c) => c.id));
});
