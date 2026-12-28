/**
 * tests/test-reward-migration.js —— 战绩记录换到现行积分规则（H5、小程序、云端 sync 共用的 migrateRewardRecords）。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const stats = require('../miniprogram/services/stats');

/** 第 1 版规则留下的记录：只有胜负、闲家得分和 ±1/±2，没存叫分。 */
function v1(settleId, myTeamWon, attackPoints) {
  const rewardPoints = myTeamWon ? 1 : -1;
  return { settleId, roundNo: 1, myTeamWon, rewardPoints, rewardMultiplier: 1, rewardTotal: 0, passedA: false, attackPoints, tricksCount: 16 };
}
/** 新客户端记的记录（带叫分），累计余额按顺序补齐。 */
function current(list, extra = {}) {
  let total = 0;
  return list.map((settle) => {
    const reward = stats.rewardForSettlement(settle);
    total += reward.points;
    return Object.assign({ settleId: settle.settleId, roundNo: 1, myTeamWon: reward.points > 0, attackPoints: settle.attackerPoints },
      stats.rewardRecordFields(settle), { rewardTotal: total }, extra);
  });
}
const settle = (settleId, dealerIdx, contractScore, dealerPoints) => ({ settleId, mode: 'san_da_yi', dealerIdx, contractScore, dealerPoints, attackerPoints: 200 - dealerPoints });

test('带叫分的记录重算结果与记下时一致：不改任何字段，原数组原样返回', () => {
  const records = [{ roundNo: 1, myTeamWon: true, attackPoints: 40 }].concat(current([
    settle('a', 0, 90, 110), settle('b', 1, 100, 60), settle('c', 2, 90, 200), settle('d', 0, 90, 80)
  ]));
  const before = structuredClone(records);
  const result = stats.migrateRewardRecords(records);
  assert.equal(result.changed, false);
  assert.equal(result.records, records);
  assert.deepEqual(result.unknown, []);
  assert.deepEqual(records, before);
});

test('老记录缺省按起叫分 90 估：标上现行规则版本，原积分留在 rewardPointsV1；再跑一遍不变', () => {
  const records = [
    { roundNo: 1, myTeamWon: true, attackPoints: 30, tricksCount: 16 }, // 2026-11-14 前的局，没记过积分
    Object.assign(v1('1:2', true, 60), { rewardTotal: 1 }),            // 庄家 140 ≥ 90，我方胜 → 我坐庄成庄 +60
    Object.assign(v1('1:3', false, 150), { rewardTotal: 0 })           // 庄家 50 < 90 垮庄，我方负 → 我是庄家 −50
  ];
  const before = structuredClone(records);
  const first = stats.migrateRewardRecords(records);
  assert.equal(first.changed, true);
  assert.deepEqual(records, before, '不改入参');
  assert.deepEqual(first.unknown, ['1:2', '1:3']);
  assert.deepEqual(first.records[0], records[0]);
  assert.deepEqual([first.records[1].rewardPoints, first.records[1].rewardTotal, first.records[1].rewardPointsV1,
    first.records[1].rewardRule, first.records[1].rewardBasis], [60, 60, 1, 2, 'start-bid']);
  assert.deepEqual([first.records[2].rewardPoints, first.records[2].rewardTotal], [-50, 10]);
  assert.equal(stats.summarize(first.records).rewardPoints, 10);
  const again = stats.migrateRewardRecords(first.records);
  assert.equal(again.changed, false);
  assert.equal(again.records, first.records);
  // keep 口径：原积分原样保留
  const kept = stats.migrateRewardRecords(records, { fallback: 'keep' }).records;
  assert.deepEqual(kept.map((r) => r.rewardPoints), [undefined, 1, -1]);
  assert.deepEqual(kept.map((r) => r.rewardTotal), [undefined, 1, 0]);
});

test('老记录：extra 里有同局号的牌谱结算就补成精确值，之后不再改动', () => {
  const records = [Object.assign(v1('7:1', true, 60), { rewardTotal: 1 }), v1('7:2', false, 150)];
  const first = stats.migrateRewardRecords(records, { extra: { '7:1': { contractScore: 90, dealerPoints: 140, dealerIdx: 0 } } });
  // 我坐庄叫 90 拿 140：+10 + 50
  assert.deepEqual([first.records[0].rewardPoints, first.records[0].rewardTotal, first.records[0].rewardBasis,
    first.records[0].contractScore, first.records[0].dealerPoints, first.records[0].dealerIdx], [60, 60, 'replay', 90, 140, 0]);
  assert.equal(first.records[0].rewardPointsV1, undefined, '补成精确值后原积分字段去掉');
  assert.deepEqual(first.unknown, ['7:2']);
  const again = stats.migrateRewardRecords(first.records, { extra: { '7:1': { contractScore: 100, dealerPoints: 140, dealerIdx: 0 } } });
  assert.equal(again.changed, false, '已补过的局以记录里存的为准');
});

test('兜底口径 base / start-bid：只用胜负和闲家得分估，换口径可重跑，keep 能回到原积分', () => {
  const wonDealer = v1('a', true, 60);    // 闲家 60 → 庄家 140，我方胜：大概率我坐庄成庄
  const lostDealer = v1('b', false, 150); // 庄家 50，我方负
  const wonAttacker = v1('c', true, 150); // 庄家 50，我方胜：庄家垮了
  const base = stats.migrateRewardRecords([wonDealer, lostDealer, wonAttacker], { fallback: 'base' }).records;
  assert.deepEqual(base.map((r) => r.rewardPoints), [10, -10, 10]);
  assert.deepEqual(base.map((r) => r.rewardTotal), [10, 0, 10]);
  const bid = stats.migrateRewardRecords(base, { fallback: 'start-bid' }).records;
  assert.deepEqual(bid.map((r) => r.rewardPoints), [60, -50, 50]);
  assert.deepEqual(bid.map((r) => r.rewardBasis), ['start-bid', 'start-bid', 'start-bid']);
  const kept = stats.migrateRewardRecords(bid, { fallback: 'keep' }).records;
  assert.deepEqual(kept.map((r) => r.rewardPoints), [1, -1, 1], 'keep 口径取回 rewardPointsV1');
  assert.equal(stats.summarize(kept).rewardPoints, 1);
});

test('满分 / 零分的老局不用叫分：第 1 版倍数 2 的记录我方胜 +400、我方负 −400；不进待查名单，重跑不变', () => {
  // 我坐庄满分（胜、闲家 0）；我是闲家、庄家满分（负、闲家 0）；我坐庄零分（负、闲家 200）；我是闲家、庄家零分（胜、闲家 210 含罚分）
  const records = [
    Object.assign(v1('f', true, 0), { rewardPoints: 2, rewardMultiplier: 2 }),
    Object.assign(v1('g', false, 0), { rewardPoints: -2, rewardMultiplier: 2 }),
    Object.assign(v1('h', false, 200), { rewardPoints: -2, rewardMultiplier: 2 }),
    Object.assign(v1('i', true, 210), { rewardPoints: 2, rewardMultiplier: 2 })
  ];
  const first = stats.migrateRewardRecords(records);
  assert.deepEqual(first.records.map((r) => [r.rewardPoints, r.rewardBasis, r.rewardTotal]),
    [[400, 'decided', 400], [-400, 'decided', 0], [-400, 'decided', -400], [400, 'decided', 0]]);
  assert.deepEqual(first.unknown, []);
  for (const fallback of ['base', 'start-bid', 'keep']) {
    assert.deepEqual(stats.migrateRewardRecords(records, { fallback }).records.map((r) => r.rewardPoints), [400, -400, -400, 400]);
  }
  const again = stats.migrateRewardRecords(first.records);
  assert.equal(again.changed, false);
  // 没存倍数的记录按闲家得分判
  const noMultiplier = records.map((r) => Object.assign({}, r, { rewardMultiplier: 1 }));
  assert.deepEqual(stats.migrateRewardRecords(noMultiplier).records.map((r) => r.rewardPoints), [400, -400, -400, 400]);
});

test('升级模式的局（积分为 0）不换算，但累计余额跟着前面的记录改', () => {
  const records = [v1('a', true, 60), { settleId: 'b', roundNo: 2, myTeamWon: true, rewardPoints: 0, rewardTotal: 1, passedA: true, attackPoints: 40 }];
  const result = stats.migrateRewardRecords(records, { fallback: 'base' }).records;
  assert.deepEqual([result[0].rewardPoints, result[0].rewardTotal], [10, 10]);
  assert.deepEqual([result[1].rewardPoints, result[1].rewardTotal, result[1].rewardRule], [0, 10, undefined]);
});

test('extra 里不是完整的结算就不采用；认不出的输入原样返回', () => {
  const bad = { a: { contractScore: '90', dealerPoints: 140, dealerIdx: 0 }, b: { contractScore: 90, dealerPoints: NaN, dealerIdx: 0 },
    c: { contractScore: 90, dealerPoints: 140, dealerIdx: 7 } };
  const result = stats.migrateRewardRecords([v1('a', true, 60), v1('b', true, 60), v1('c', true, 60), null, 'x', { roundNo: 1 }], { extra: bad });
  assert.deepEqual(result.unknown, ['a', 'b', 'c']);
  assert.equal(result.records[3], null);
  assert.equal(result.records[4], 'x');
  assert.equal(stats.migrateRewardRecords(null).changed, false);
  assert.equal(stats.migrateRewardRecords({}).changed, false);
});
