'use strict';
// S7 回归：庄家领出 PIMC 推演——庄家领出不再纯贪心，中局关键领出
// 经公开采样+rollout 复核。用真实场景验证触发、账目与决策路径完整性。
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadStrategy, dealerProfile, prepare, play } = require('../tools/ai-arena');
const path = require('node:path');
const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');

function scenario() { return { seed: 20261205, profile: 'normal', firstBidder: 1, direction: 'clockwise' }; }

test('S7：庄家领出推演真实触发——中局庄家领出位会调用 PIMC 且不非法', () => {
  const sc = scenario();
  const baseDealer = dealerProfile(FILE, sc.profile);
  const start = prepare(sc, baseDealer, baseDealer);
  const ai = loadStrategy(FILE, {});
  let triggered = 0, overridden = 0;
  const orig = ai._solvePIMC;
  ai._solvePIMC = function (state, playerIdx, ctx, pick) {
    const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
    if (isLead && ctx.sdy.isDealer) {
      triggered++;
      const r = orig.call(this, state, playerIdx, ctx, pick);
      if (r) overridden++;
      return r;
    }
    return orig.call(this, state, playerIdx, ctx, pick);
  };
  const result = play(start, sc, ai, loadStrategy(FILE, {}));
  assert.ok(triggered >= 3, `庄家领出推演应实际触发（>=3 次），实际 ${triggered}`);
  // 覆盖不强制（推演结论可能是贪心已最优），但必须完成了推演流程
  const r = play(structuredClone(start), sc, ai, loadStrategy(FILE, {}));
  assert.equal(r.illegal ?? 0, 0, '零非法');
});

test('S7：AI_S7=0 时庄家领出位直接早退（消融开关有效）', () => {
  const aiOff = loadStrategy(FILE, { AI_S7: '0' });
  const sc = scenario();
  const baseDealer = dealerProfile(FILE, sc.profile);
  const start = prepare(sc, baseDealer, baseDealer);
  let sawDealerLead = false;
  const orig = aiOff._solvePIMC;
  aiOff._solvePIMC = function (state, playerIdx, ctx, pick) {
    const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
    if (isLead && ctx.sdy.isDealer) {
      sawDealerLead = true;
      const r = orig.call(this, state, playerIdx, ctx, pick);
      // S7=0：此分支应直接 return null（原禁用位早退），不会进入采样
      assert.equal(r, null, 'S7=0 时庄家领出推演必须早退');
      return r;
    }
    return orig.call(this, state, playerIdx, ctx, pick);
  };
  play(start, sc, aiOff, loadStrategy(FILE, {}));
  assert.ok(sawDealerLead, '测试局应包含庄家领出位');
});

test('S7：庄家视角 rollout 全程不抛异常、分守恒（3 局快测）', () => {
  for (const seed of [20261205, 20261206, 20261207]) {
    const sc = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
    const baseDealer = dealerProfile(FILE, sc.profile);
    const start = prepare(sc, baseDealer, baseDealer);
    const ai = loadStrategy(FILE, {});
    const result = play(start, sc, ai, loadStrategy(FILE, {}));
    // play() 正常返回即零非法+分守恒（arena 内部断言失败会抛错）
    assert.ok(result && typeof result.points === 'number', '对局正常完成');
  }
});
