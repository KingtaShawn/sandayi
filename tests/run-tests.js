/**
 * tests/run-tests.js —— 测试入口：注册全部 test-*.js（node --test 或直接 node 执行均可）。
 */

'use strict';

const path = require('path');
const fs = require('fs');

const TEST_FILES = [
  'test-breakout.js',
  'test-sudoku.js',
  'test-mini-games-mp.js',
  'test-poker.js',
  'test-poker-motion.js',
  'test-poker-mp.js',
  'test-match3.js',
  'test-popstar.js',
  'test-match3-mp.js',
  'test-config.js',
  'test-deck.js',
  'test-trump.js',
  'test-combo.js',
  'test-bid.js',
  'test-validate-play.js',
  'test-throw-regressions.js',
  'test-trick.js',
  'test-settle.js',
  'test-statemachine.js',
  'test-ai-legal.js',
  'test-ai-team-follow.js',
  'test-ai-throw-cooperation.js',
  'test-ai-ruff-protect.js',
  'test-ai-trump-discard.js',
  'test-ai-throw-defense.js',
  'test-h5-bundle-throw-kill.js',
  'test-ai-pair-keep.js',
  'test-ai-point-plan.js',
  'test-ai-long-plan.js',
  'test-ai-s21.js',
  'test-ai-arena.js',
  'test-ai-endgame-search.js',
  'test-ai-protected-throw.js',
  'test-ai-dealer-pimc.js',
  'test-ai-dry-suit-lead.js',
  'test-ai-joker-reserve.js',
  'test-ai-shared-hands.js',
  'test-ai-pair-run.js',
  'test-ai-s22.js',
  'test-ai-s23.js',
  'test-ai-dealer-imitation.js',
  'test-ai-trump-tail-feed.js',
  'test-ai-suit-defense.js',
  'test-ai-suit-control.js',
  'test-ai-free-void-discard.js',
  'test-qa-tractor.js',
  'test-qa-follow-trump.js',
  'test-qa-settle-koudi.js',
  'test-qa-bid-resume-seed.js',
  'test-qa-e2e-rounds.js',
  'test-san-da-yi.js',
  'test-round-replay.js',
  'test-eight-throw.js',
  'test-fetch-replays.js',
  'test-lead-position-stats.js',
  'test-cloud-api.js',
  'test-cloud-h5.js',
  'test-settle-accounting.js',
  'test-reward-points.js',
  'test-cloud-mp.js'
];

const dir = __dirname;
const missing = [];
TEST_FILES.forEach((f) => {
  const p = path.join(dir, f);
  if (fs.existsSync(p)) {
    require(p);
  } else {
    missing.push(f);
  }
});

if (missing.length) {
  console.warn(`[run-tests] 缺少测试文件（跳过）：${missing.join(', ')}`);
}
