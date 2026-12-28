'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { rewardForSettlement, rewardRecordFields, summarize, appendRecord } = require('../miniprogram/services/stats');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');

// [叫分, 庄家得分, 庄家积分, 闲家积分]：成庄 +10、垮庄 −10，再加（得分 − 叫分）；满分一律 +400、零分一律 −400；闲家与庄家相反
for (const [contractScore, dealerPoints, dealerReward, attackerReward] of [
  [90, 110, 30, -30], [90, 90, 10, -10], [90, 80, -20, 20], [100, 95, -15, 15], [90, 5, -95, 95],
  [90, 200, 400, -400], [200, 200, 400, -400], [90, 0, -400, 400], [160, 0, -400, 400], [200, 195, -15, 15]
]) test(`积分：叫${contractScore}拿${dealerPoints}分，庄家${dealerReward}、闲家${attackerReward}`, () => {
  const s = { mode: 'san_da_yi', dealerIdx: 2, contractScore, dealerPoints, attackerPoints: 200 - dealerPoints };
  assert.equal(rewardForSettlement(s, 2).points, dealerReward);
  for (const seat of [0, 1, 3]) assert.equal(rewardForSettlement(s, seat).points, attackerReward);
  assert.deepEqual([rewardForSettlement(s, 2).fullScore, rewardForSettlement(s, 2).zeroScore], [dealerPoints >= 200, dealerPoints === 0]);
});

test('积分与牌面得分分开：不算改结算对象，升级模式不计分', () => {
  const s = { mode: 'san_da_yi', dealerIdx: 0, contractScore: 90, dealerPoints: 200, attackerPoints: 0 };
  const before = structuredClone(s); rewardForSettlement(s);
  assert.deepEqual(s, before);
  assert.deepEqual(rewardForSettlement({ mode: 'shengji' }), { points: 0, fullScore: false, zeroScore: false, rule: 0 });
  assert.equal(summarize([{ myTeamWon: true, attackPoints: 0 }]).rewardPoints, 0);
});

test('记战绩时连叫分、庄家得分、庄家座位一起存，规则再变能按原局重算', () => {
  const fields = rewardRecordFields({ mode: 'san_da_yi', dealerIdx: 1, contractScore: 100, dealerPoints: 60, attackerPoints: 140 });
  assert.deepEqual(fields, { rewardPoints: 50, rewardRule: 2, rewardBasis: 'exact',
    contractScore: 100, dealerPoints: 60, dealerIdx: 1 });
  assert.deepEqual(rewardRecordFields({ mode: 'shengji' }), { rewardPoints: 0 });
});

test('累计积分允许为负，超过200局裁剪历史后仍保留之前的余额', () => {
  let records = [];
  for (let roundNo = 1; roundNo <= 250; roundNo++) records = appendRecord(records, {
    roundNo, rewardPoints: -20, rewardTotal: summarize(records).rewardPoints - 20
  });
  assert.equal(records.length, 200);
  assert.equal(summarize(records).rewardPoints, -5000);
  const cloudCopy = JSON.parse(JSON.stringify(records));
  assert.equal(summarize(cloudCopy).rewardPoints, -5000);
});

test('残局推演在合同已定后仍区分满分/零分的额外价值', () => {
  const ai = new GreedyStrategy();
  const value = (points, winObjective) => ai._r5TerminalOf({ dealerIdx: 0, bankDealerPts: points,
    bottomPts: 0, tricks: [], contractScore: 90, winObjective });
  for (const objective of [true, false]) {
    assert.ok(value(200, objective) - value(195, objective) > 50);
    assert.ok(value(5, objective) - value(0, objective) > 50);
    assert.ok(value(90, objective) > value(85, objective));
  }
});
