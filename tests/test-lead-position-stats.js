'use strict';
// lead-position-stats 的回归：汇总（纯函数）怎么数位置、门有没有出过、单张里几张是 A；本机有录像牌的话，台账 S21 一节
// 引用的那几个数（真人在没出过的副门里：下家 14 张单张里 A 10 张）要能原样算出来。不联网。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { collect, summarize } = require('../tools/lead-position-stats');

test('summarize：按谁领的、相对庄家的位置、门出没出过、是不是 A 分开数，赢墩率和每次拿的分分开报', () => {
  const row = (who, k, kind, fresh, isAce, won, pts, deal = 'a') => ({ who, k, kind, fresh, isAce, heldAce: isAce, won, pts, deal });
  const rows = [
    row('真人闲家', 3, 'single', true, true, true, 15, 'a'), row('真人闲家', 3, 'single', true, true, false, 0, 'b'),
    row('真人闲家', 3, 'single', false, false, true, 5, 'b'), row('真人闲家', 3, 'pair', true, false, true, 10, 'b'),
    row('真人闲家', 1, 'single', true, false, false, 0, 'a'), row('真人闲家', 0, 'trump', false, false, true, 20, 'a'),
    row('同局的 AI 闲家', 2, 'pair', false, false, true, 20, 'a'), row('AI 闲家（真人坐庄）', 3, 'throw', true, false, false, 0, 'c'),
  ];
  const text = summarize(rows);
  assert.match(text, /=== 真人闲家：2 副牌，领出 6 次（场均 3\.0）/);
  assert.match(text, /单张　\s+4 次 占比\s+66\.7% 闲家赢\s+50\.0% 每次 5\.0 分 闲家从这类领出场均拿 5\.00 分/, '单张：4 次，赢 2 次（15 + 5），场均 (15 + 5) / 4');
  assert.match(text, /主牌　\s+1 次 占比\s+16\.7% 闲家赢\s+100\.0% 每次 20\.0 分/, '位置 0（不该出现）的单张不计入任何座位，但计入类型统计');
  assert.match(text, /=== 同局的 AI 闲家：1 副牌，领出 1 次（场均 1\.0）/);
  assert.match(text, /=== AI 闲家（真人坐庄）：1 副牌，领出 1 次（场均 1\.0）/);
  const human = text.split('=== 真人闲家')[1].split('===')[0];
  assert.match(human, /没出过的门的副牌领出 4 次/);
  assert.match(human, /下家（庄家末家）：单张\s+2 次（手里有 A 的 2 次，出了 A 2 次，A 赢 1 次） 闲家赢\s+50\.0% 每次 7\.5 分 \| 对子\s+1 次 闲家赢\s+100\.0% 每次 10\.0 分 \| 单张占比\s+66\.7%/);
  assert.match(human, /上家（庄家第 2 个出）：单张\s+1 次（手里有 A 的 0 次，出了 A 0 次，A 赢 0 次） 闲家赢\s+0\.0% 每次 0\.0 分 \| 对子\s+0 次 闲家赢\s+-\s+每次 0\.0 分 \| 单张占比\s+100\.0%/);
  assert.match(human, /出过的门的副牌领出 1 次/);
  assert.doesNotMatch(human, /出过的门的副牌领出 1 次[\s\S]*手里有 A 的/, 'A 的计数只在没出过的门里报');
  assert.match(human, /主牌领出 1 次：上家 0 次 闲家赢\s+-\s+每次 0\.0 分；对家 0 次[\s\S]*；下家 0 次/, '位置 0 的主牌领出不摊到任何座位');
});

test('本机有录像牌时，台账 S21 一节引用的数能原样算出来（下家在没出过的副门里 14 张单张里 A 10 张、都赢）', () => {
  const top = path.resolve(__dirname, '../replay-data'), hold = path.join(top, 'holdout');
  const has = (dir) => fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith('.json'));
  if (!has(top) || !has(hold)) return; // 没拉过牌谱（CI 上没有录像牌）就不查
  // 台账里的数是 2026-12-18 那次拉取的快照（开局时间不晚于当天 13:00 的牌）；之后拉的牌不计，否则本机重新拉过以后对不上
  const rows = collect([top, hold], Date.UTC(2026, 11, 18, 5));
  const human = rows.filter((r) => r.who === '真人闲家'), fresh = human.filter((r) => r.kind !== 'trump' && r.fresh);
  assert.equal(human.length, 428, '真人闲家领出 428 次');
  assert.equal(new Set(human.map((r) => r.deal)).size, 140, '来自 140 副牌');
  for (const [k, singles, aces] of [[1, 4, 2], [2, 8, 2], [3, 14, 10]]) {
    const s = fresh.filter((r) => r.k === k && r.kind === 'single');
    assert.equal(s.length, singles, `位置 ${k} 的单张数`);
    assert.equal(s.filter((r) => r.isAce).length, aces, `位置 ${k} 的 A 数`);
  }
  assert.equal(fresh.filter((r) => r.k === 3 && r.kind === 'single' && r.isAce && r.won).length, 10, '下家出的 10 张 A 都赢了墩');
  assert.equal(fresh.filter((r) => r.kind === 'single' && r.heldAce).length, 16, '真人在没出过的副门领单张时手里有 A 的 16 次');
  assert.equal(fresh.filter((r) => r.kind === 'single' && r.heldAce && !r.isAce).length, 2, '其中没出 A 的 2 次');
  assert.equal(fresh.filter((r) => r.k === 3 && r.kind === 'single' && r.heldAce).length, 10, '其中下家 10 次，都出了 A');
  assert.equal(fresh.filter((r) => r.k === 3 && r.kind === 'single' && r.heldAce && !r.isAce).length, 0, '下家手里有 A 没有一次不出');
  assert.equal(rows.filter((r) => r.who === 'AI 闲家（真人坐庄）').length, 3782, '真人坐庄时 AI 闲家领出 3782 次');
});
