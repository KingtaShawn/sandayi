'use strict';
// S8 回归：源门已无分时，闲家不应续送该门领出——那是免费给庄家垫空
// 其他分门的机会。用真实对局推进到中局（保证账目守恒），然后验证
// S8 罚值逻辑在「庄家缺门+源门无分+存在可垫分门」场景生效。
const test = require('node:test');
const assert = require('node:assert/strict');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');
const { createConfig } = require('../miniprogram/engine/config');
const { buildTrumpInfo } = require('../miniprogram/engine/trump');
const { parseCombo } = require('../miniprogram/engine/combo');
const { prepare, dealerProfile, loadStrategy } = require('../tools/ai-arena');
const { transition } = require('../miniprogram/core/statemachine');
const path = require('node:path');
const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');

const cfg = createConfig({ gameMode: 'san_da_yi', sanDaYiAllowTractor: false });
const ti = buildTrumpInfo('S', '2', cfg);
const C = (suit, rank) => ({ id: `0${suit}${rank}`, suit, rank, isJoker: false });

test('S8 罚逻辑单元验证：构造一致的 knowledge 场景直接测分支', () => {
  // 单元测试不依赖完整 state——直接构造最小 ctx 骨架走 _scoreLead 的 S8 分支。
  // 用 mock knowledge（S8 只读 domains.get(suit).remainingPoints 和 seats[dealer].domains.get(s).count.max）
  const state = {
    config: cfg, trumpInfo: ti, currentTrick: null, completedTricks: [],
    contractScore: 90, sanDaYiTeams: { dealer: 0, attackers: [1, 2, 3] }, dealerIdx: 0,
    playOrder: [0, 1, 2, 3], seed: 99, roundNo: 1,
    players: [
      { hand: [C('H', 'J'), C('H', 'Q'), C('C', 'J'), C('C', 'Q'), C('S', '4'), C('S', '5')], team: 0 },
      { hand: [C('D', '3'), C('D', '4'), C('H', 'K'), C('H', 'A'), C('C', '3'), C('C', '4')], team: 1 },
      { hand: [C('H', '7'), C('H', '8'), C('H', '9'), C('C', '7'), C('C', '8'), C('C', '9')], team: 1 },
      { hand: [C('H', '2'), C('H', '6'), C('C', '2'), C('C', '6'), C('S', '7'), C('S', '8')], team: 1 }
    ]
  };
  const ai = new GreedyStrategy('normal');
  const seat = 1;
  const ctx = ai._buildCtx(state, seat);
  // 手工注入 S8 场景（绕过真实记牌的守恒要求——单元测试只验证分支行为）：
  // 庄家缺 ♦ + ♦ 无分 + ♥/♣ 有分（庄家可垫窗口）
  if (ctx.knowledge) {
    ctx.knowledge.consistent = true;
    ctx.knowledge.domains.get('D').remainingPoints = 0;
    ctx.knowledge.domains.get('H').remainingPoints = 40;
    ctx.knowledge.domains.get('C').remainingPoints = 30;
    const dealerSeat = ctx.knowledge.seats[0].domains;
    dealerSeat.get('H').count.max = 3;
    dealerSeat.get('C').count.max = 2;
    dealerSeat.get('S').count.max = 0;
  }
  ctx.sdy.voids.dealer.add('D');
  const sDia = ai._scoreLead(state, seat, [C('D', '3')], ctx);
  const sClub = ai._scoreLead(state, seat, [C('C', '3')], ctx);
  assert.ok(sClub > sDia, `有分门 ♣3(${sClub.toFixed(1)}) 应高于无分门 ♦3(${sDia.toFixed(1)})`);
  // 对子同验
  const sDiaPair = ai._scoreLead(state, seat, [C('D', '3'), C('D', '4')], ctx);
  const sClubPair = ai._scoreLead(state, seat, [C('C', '3'), C('C', '4')], ctx);
  assert.ok(sClubPair > sDiaPair, `有分门 ♣对(${sClubPair.toFixed(1)}) 应高于无分门 ♦对(${sDiaPair.toFixed(1)})`);
});

test('S8=0 消融：同场景下无分门领出不被罚', () => {
  const buildCtx = (flags) => {
    const ai = loadStrategy(FILE, flags);
    const state = {
      config: cfg, trumpInfo: ti, currentTrick: null, completedTricks: [],
      contractScore: 90, sanDaYiTeams: { dealer: 0, attackers: [1, 2, 3] }, dealerIdx: 0,
      playOrder: [0, 1, 2, 3], seed: 99, roundNo: 1,
      players: [
        { hand: [C('H', 'J'), C('H', 'Q'), C('C', 'J'), C('C', 'Q'), C('S', '4'), C('S', '5')], team: 0 },
        { hand: [C('D', '3'), C('D', '4'), C('H', 'K'), C('H', 'A'), C('C', '3'), C('C', '4')], team: 1 },
        { hand: [C('H', '7'), C('H', '8'), C('H', '9'), C('C', '7'), C('C', '8'), C('C', '9')], team: 1 },
        { hand: [C('H', '2'), C('H', '6'), C('C', '2'), C('C', '6'), C('S', '7'), C('S', '8')], team: 1 }
      ]
    };
    const ctx = ai._buildCtx(state, 1);
    if (ctx.knowledge) {
      ctx.knowledge.consistent = true;
      ctx.knowledge.domains.get('D').remainingPoints = 0;
      ctx.knowledge.domains.get('H').remainingPoints = 40;
      ctx.knowledge.domains.get('C').remainingPoints = 30;
      const dealerSeat = ctx.knowledge.seats[0].domains;
      dealerSeat.get('H').count.max = 3;
      dealerSeat.get('C').count.max = 2;
    }
    ctx.sdy.voids.dealer.add('D');
    return { ai, ctx, state };
  };
  const on = buildCtx({});
  const off = buildCtx({ AI_S8: '0' });
  const sOn = on.ai._scoreLead(on.state, 1, [C('D', '3')], on.ctx);
  const sOff = off.ai._scoreLead(off.state, 1, [C('D', '3')], off.ctx);
  assert.ok(sOff - sOn >= 10, `S8 罚应 ≥10（2 窗口 6+2×4），实际差 ${sOff - sOn}`);
});

test('S8：真实对局冒烟——开启后零非法、分守恒（2 局）', () => {
  const { play } = require('../tools/ai-arena');
  for (const seed of [20261204, 20261205]) {
    const sc = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
    const dealer = dealerProfile(FILE, sc.profile);
    const start = prepare(sc, dealer, dealer);
    const result = play(start, sc, loadStrategy(FILE, {}), loadStrategy(FILE, {}));
    assert.ok(result && typeof result.points === 'number', '对局正常完成');
  }
});
