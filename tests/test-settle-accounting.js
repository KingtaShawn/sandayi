'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const stats = require('../miniprogram/services/stats');

const source = fs.readFileSync(path.join(__dirname, '../h5/js/app.js'), 'utf8');
const accountSource = source.slice(source.indexOf('  function accountSettle()'), source.indexOf('  function backfillMaxBids()'));
const resultSource = source.slice(source.indexOf('  function renderResult('), source.indexOf('  function render()'));

function settled({ seed = 101, roundNo = 1, dealerIdx = 0, dealerPoints = 200, contractScore = 90 } = {}) {
  return { seed, roundNo, phase: 'SCORING', completedTricks: [], bottomCards: [],
    lastSettle: { mode: 'san_da_yi', dealerIdx, dealerPoints, attackPoints: 200 - dealerPoints,
      attackerPoints: 200 - dealerPoints, contractScore,
      winnerTeam: dealerPoints >= contractScore ? 'dealer' : 'attackers' } };
}

/** 第 1 版规则（±1/±2）留下的记录：没存叫分，也没存真人是不是庄家。 */
const v1Record = { settleId: '9:1', roundNo: 1, myTeamWon: true, rewardPoints: 1, rewardMultiplier: 1, rewardTotal: 1,
  passedA: false, attackPoints: 60, tricksCount: 16 };

function presenter(state, persisted = new Map()) {
  const records = persisted;
  const counters = new Map();
  const nodes = new Map();
  const cloud = { notifyLocal() { counters.set('notify', (counters.get('notify') || 0) + 1); },
    flush() { counters.set('flush', (counters.get('flush') || 0) + 1); return Promise.resolve(); } };
  const g = { service: { getState: () => state }, accountedRoundNo: -1, settlePause: false };
  const ctx = { G: g, stats, STORAGE_KEYS: { STATS: 'stats' },
    storage: { get: k => records.get(k), set: (k, v) => records.set(k, v) },
    localStorage: { getItem: k => records.get(k) ?? null, setItem: (k, v) => records.set(k, String(v)) },
    window: { Cloud: cloud }, Cloud: cloud, toast() {}, Sfx: { play() {} },
    $: id => { if (!nodes.has(id)) nodes.set(id, { hidden: true, appendChild() {} }); return nodes.get(id); },
    el: () => ({}) };
  vm.createContext(ctx);
  vm.runInContext(accountSource + '\n' + resultSource, ctx);
  return { ctx, records, counters, show: () => ctx.renderResult(state, { settle: state.lastSettle, settleIsWin: true, settleBanner: '胜利' }) };
}

test('满分结算面板出现即落账并上传：庄家 +400，记录连叫分一起存', () => {
  const { show, records, counters } = presenter(settled());
  show();
  assert.equal(records.get('tractor:maxBids'), '1');
  const [record] = records.get('stats');
  assert.equal(records.get('stats').length, 1);
  assert.equal(record.rewardPoints, 400);
  assert.equal(stats.summarize(records.get('stats')).rewardPoints, 400);
  assert.deepEqual([record.contractScore, record.dealerPoints, record.dealerIdx, record.rewardRule, record.rewardBasis], [90, 200, 0, 2, 'exact']);
  assert.equal(counters.get('flush'), 1);
});

test('结算重复渲染、出口再记账、恢复已结算局都不能重复加满分次数', () => {
  const state = settled();
  const first = presenter(state);
  first.show(); first.show(); first.ctx.accountSettle();
  assert.equal(first.records.get('tractor:maxBids'), '1');
  const resumed = presenter(structuredClone(state), first.records);
  resumed.show(); resumed.ctx.accountSettle();
  assert.equal(first.records.get('tractor:maxBids'), '1');
  assert.equal(first.records.get('stats').length, 1);
  assert.equal(stats.summarize(first.records.get('stats')).rewardPoints, 400);
  const next = presenter(settled({ roundNo: 2 }), first.records);
  next.show();
  assert.equal(first.records.get('tractor:maxBids'), '2');
  assert.equal(stats.summarize(first.records.get('stats')).rewardPoints, 800);
});

test('真人闲家遇庄家满分只扣一次 400 积分，恢复结算不会重复惩罚', () => {
  const state = settled({ dealerIdx: 1 }), first = presenter(state);
  first.show(); first.show();
  const resumed = presenter(structuredClone(state), first.records); resumed.show();
  assert.equal(stats.summarize(first.records.get('stats')).rewardPoints, -400);
  assert.equal(first.records.get('tractor:maxBids'), undefined);
});

test('小程序与H5同口径记积分，重复结算和恢复都不重复落账', () => {
  const miniSource = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/table/table.js'), 'utf8');
  const method = miniSource.slice(miniSource.indexOf('  accountSettle() {'), miniSource.indexOf('  onNextRound() {'));
  // [庄家座位, 庄家得分, 真人积分]：叫分都是 90
  for (const [dealerIdx, dealerPoints, expected] of [[0, 200, 400], [1, 200, -400], [0, 195, 115], [0, 80, -20], [0, 0, -400], [1, 0, 400]]) {
    const state = settled({ dealerIdx, dealerPoints }), records = new Map();
    const ctx = { summarize: stats.summarize, appendRecord: stats.appendRecord,
      rewardForSettlement: stats.rewardForSettlement, rewardRecordFields: stats.rewardRecordFields,
      migrateRewardRecords: stats.migrateRewardRecords, STORAGE_KEYS: { STATS: 'stats' },
      storage: { get: k => records.get(k), set: (k, value) => records.set(k, value) },
      wx: { getStorageSync: k => records.get(k), setStorageSync: (k, value) => records.set(k, value), showToast() {} },
      Cloud: { notifyLocal() {}, flush() {} } };
    vm.createContext(ctx); vm.runInContext('var page = ({' + method + '});', ctx);
    const page = ctx.page; page.service = { getState: () => state }; page.accountedRoundNo = -1;
    page.accountSettle(); page.accountSettle(); page.accountedRoundNo = -1; page.accountSettle();
    assert.equal(records.get('stats').length, 1);
    assert.equal(stats.summarize(records.get('stats')).rewardPoints, expected);
    assert.equal(records.get('stats')[0].contractScore, 90);
    assert.equal(Number(records.get('tractor:maxBids') || 0), dealerIdx === 0 && dealerPoints >= 200 ? 1 : 0);
  }
});

test('记新一局之前先把老规则的记录换成现行口径，累计余额接得上', () => {
  const persisted = new Map([['stats', [v1Record]]]);
  const p = presenter(settled({ seed: 7, roundNo: 2 }), persisted);
  p.show();
  const [old, fresh] = persisted.get('stats');
  // 兜底口径 start-bid：闲家 60 → 庄家 140 ≥ 起叫 90，我方胜 → 当我坐庄成庄，+10 + 50
  assert.deepEqual([old.rewardPoints, old.rewardPointsV1, old.rewardRule, old.rewardBasis, old.rewardTotal], [60, 1, 2, 'start-bid', 60]);
  assert.equal(fresh.rewardPoints, 400);
  assert.equal(fresh.rewardTotal, 460);
  assert.deepEqual([fresh.contractScore, fresh.dealerIdx], [90, 0]);
});

test('庄家不足200分、或者真人不是庄家时都不增加满分坐庄次数', () => {
  for (const state of [settled({ dealerPoints: 195 }), settled({ dealerIdx: 1 })]) {
    const p = presenter(state); p.show();
    assert.equal(p.records.get('tractor:maxBids'), undefined);
    assert.equal(p.records.get('stats').length, 1);
  }
});
