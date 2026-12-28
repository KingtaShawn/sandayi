/**
 * tests/run-tests.js —— 测试入口：把全部 test-*.js 交给 node --test，每个文件在各自的子进程里跑，多个文件并行。
 * 并行度：本机默认 2（跑测试时少占 CPU；赶时间用 SANDAYI_TEST_CONCURRENCY=8，设 1 为逐个串行），
 * CI 上默认 CPU 核数 − 1、最多 8（那边没人听风扇）。SANDAYI_TEST_CONCURRENCY 两边都管用。
 * 以前是全部文件 require 进同一个进程按顺序执行，总时长是各文件之和；现在取决于最慢的那一个。
 */

'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const files = fs.readdirSync(__dirname)
  .filter((f) => /^test-.*\.js$/.test(f))
  .sort()
  .map((f) => path.join(__dirname, f));
const defaultConcurrency = process.env.CI
  ? Math.min(8, Math.max(1, os.availableParallelism() - 1)) : 2;
const concurrency = Number(process.env.SANDAYI_TEST_CONCURRENCY) || defaultConcurrency;

const run = spawnSync(process.execPath,
  ['--test', '--test-reporter=spec', `--test-concurrency=${concurrency}`, ...files], { stdio: 'inherit' });
if (run.error) throw run.error;
process.exit(run.status === null ? 1 : run.status);
