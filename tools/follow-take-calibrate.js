/**
 * tools/follow-take-calibrate.js —— 量「能赢的墩，实际去不去赢」，按角色 / 墩内分 / 是否末家分桶；另量闲家超压队友的墩里
 * 带分和不带分各多少。S22 让牌权的单墩模拟假设「能赢必赢」，这个工具量出它和真实出牌差多少
 * （结论见 docs/AI-LONG-TERM-UPGRADE.md 的 S22 一节）。
 *
 * 用法：node tools/follow-take-calibrate.js [--count 150] [--seed-start 1000001] [--workers 12] [--all-ai] [--flags AI_S21=0,…]
 *        [--replay-dir replay-data --replay-dir replay-data/holdout]
 * 庄家 = 产品路径 S19 模仿庄家，闲家 = 线上策略。默认随机牌；给 --replay-dir（可重复）改用录像牌（合同、主牌、埋底
 * 照录像，整局用现在的 AI 重打），按真人当庄 / 全 AI 对局分开出数。配随机牌时关掉 R7（和这里无关）。
 * 这里量的是 AI 的跟牌；录像里真人自己让不让牌见 tools/lead-handoff-probe.js 的 --human-duck。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { parseCombo, pointsOf } = require('../miniprogram/engine/combo');
const { legalMoves } = require('../miniprogram/engine/validate');
const { transition } = require('../miniprogram/core/statemachine');
const { createRng } = require('../miniprogram/utils/random');
const arena = require('./ai-arena');
const { loadShared, imitationDealer } = require('./human-imitation');
const { recordedDeals } = require('./lead-handoff-probe');

if (!isMainThread && workerData && workerData.task === 'take-calibrate') {
  const rows = [];
  for (const sc of workerData.jobs) {
    const allAI = sc.allAI !== undefined ? !!sc.allAI : !!workerData.allAI; // 录像牌：真人当闲家的牌换成 AI 打
    const prep = imitationDealer({ product: true, flags: { AI_R7: '0' } });
    const start = sc.start || arena.prepare(sc, prep, prep);
    const dealerIdx = start.dealerIdx, ti = start.trumpInfo, cfg = start.config;
    const dealer = imitationDealer({ product: true }), attacker = new (loadShared(workerData.flags || {}))('normal');
    let st = structuredClone(start);
    st.players.forEach((p, s) => { p.isHuman = allAI ? false : s === dealerIdx; });
    for (let step = 0; step < 500 && st.phase === 'PLAYING'; step++) {
      const seat = st.turnIdx, trick = st.currentTrick, ai = seat === dealerIdx ? dealer : attacker;
      const chosen = ai.decidePlay(st, seat, createRng(step));
      if (trick && trick.plays.length && !trick.plays.some((p) => p.playerIdx === seat)) {
        const legal = legalMoves(st, seat);
        const win = legal.filter((cs) => ai._wouldWin(st, trick, seat, cs, parseCombo(cs, ti, cfg)));
        const cur = ai._currentWinnerPlay(st, trick, ti, cfg);
        const playedWin = win.some((cs) => cs.length === chosen.length && cs.every((c) => chosen.includes(c)));
        const trickPts = trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
        const dealerOut = trick.plays.some((p) => p.playerIdx === dealerIdx);
        // 庄家已出，或按公开持牌范围庄家压不住在压的牌（_dealerCanBeat 只认单张 / 对子，其余组合保守地算压得住）
        const ctx = seat === dealerIdx ? null : ai._buildCtx(st, seat);
        const dealerLocked = dealerOut || !!(ctx && ctx.knowledge && ctx.knowledge.consistent && cur
          && !ai._dealerCanBeat(cur.combo || parseCombo(cur.cards, ti, cfg), ctx));
        rows.push({
          mode: allAI ? '全 AI' : '真人当庄',
          seat, dealerIdx, role: seat === dealerIdx ? '庄' : '闲',
          // 当前在压的是谁（相对跟牌者）：压庄家 / 压队友
          cur: !cur ? '-' : seat === dealerIdx ? (cur.playerIdx === dealerIdx ? '自己' : '闲家')
            : cur.playerIdx === seat ? '自己' : cur.playerIdx === dealerIdx ? '庄家' : '队友',
          last: trick.plays.length === 3, trickPts, canWin: win.length > 0, allWin: win.length === legal.length,
          playedWin, playedPts: pointsOf(chosen, cfg), winPts: win.map((cs) => pointsOf(cs, cfg)),
          dealerLocked,
          type: trick.leadCombo.type
        });
      }
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards: chosen, ts: 0 });
    }
  }
  parentPort.postMessage(rows);
} else if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const flags = {};
  String(get('--flags', '')).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
    const j = kv.indexOf('='); if (j > 0) flags[kv.slice(0, j)] = kv.slice(j + 1);
  });
  const allAI = args.includes('--all-ai'), count = Number(get('--count', 150)), workers = Number(get('--workers', 12));
  const seedStart = Number(get('--seed-start', 1000001));
  const replayDirs = args.map((x, i) => (x === '--replay-dir' ? args[i + 1] : null)).filter(Boolean).map((d) => path.resolve(d));
  const jobs = replayDirs.length ? recordedDeals(replayDirs) : arena.scenarios(count, seedStart);
  const chunks = Array.from({ length: Math.min(workers, jobs.length) }, () => []);
  jobs.forEach((sc, i) => chunks[i % chunks.length].push(sc));
  Promise.all(chunks.map((part) => new Promise((res) => new Worker(__filename, { workerData: { task: 'take-calibrate', jobs: part, allAI, flags } }).on('message', res)))).then((parts) => {
    const R = parts.flat();
    for (const mode of replayDirs.length ? ['真人当庄', '全 AI'] : [allAI ? '全 AI' : '真人当庄']) report(mode, R.filter((r) => r.mode === mode), replayDirs.length ? jobs.filter((j) => (mode === '全 AI') === !!j.allAI).length : count);
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

function report(mode, R, games) {
  if (!R.length) return;
  const pct = (n, d) => (d ? (n / d * 100).toFixed(0) + '%' : '-');
  // 只看「能赢也可能不赢」的跟牌：有赢法，也有不赢的走法
  const C = R.filter((r) => r.canWin && !r.allWin);
  console.log(`${mode} ${games} 局，跟牌 ${R.length} 次，其中能赢也可能不赢的 ${C.length} 次`);
  for (const role of ['庄', '闲']) for (const cur of (role === '庄' ? ['闲家'] : ['庄家', '队友'])) {
    for (const last of [false, true]) {
      const cells = ['0', '1~9', '10+'].map((tp) => {
        const l = C.filter((r) => r.role === role && r.cur === cur && r.last === last
          && (tp === '0' ? r.trickPts === 0 : tp === '1~9' ? r.trickPts < 10 : r.trickPts >= 10));
        return `${tp} 分：${l.length ? pct(l.filter((r) => r.playedWin).length, l.length) + '（' + l.length + '）' : '-'}`;
      });
      console.log(`  ${role} 跟牌，当前在压 ${cur}，${last ? '末家' : '非末家'}：去赢 ${cells.join(' | ')}`);
    }
  }
  // 闲家超压队友（自己这手会赢、原本队友在压）
  const O = R.filter((r) => r.role === '闲' && r.cur === '队友' && r.playedWin);
  console.log(`闲家超压在压的队友 ${O.length} 次（场均 ${(O.length / games).toFixed(1)}）：带分 ${O.filter((r) => r.playedPts > 0).length}、不带分 ${O.filter((r) => r.playedPts === 0).length}；`);
  const l = O.filter((r) => r.dealerLocked);
  console.log(`  其中庄家已出（这一墩庄家夺不走）${l.length} 次：带分 ${l.filter((r) => r.playedPts > 0).length}、不带分 ${l.filter((r) => r.playedPts === 0).length}；墩内 ≥10 分的 ${l.filter((r) => r.trickPts >= 10).length}`);
  const N = R.filter((r) => r.role === '闲' && r.cur === '队友' && r.dealerLocked && !r.last);
  console.log(`对照：庄家已出或压不住、队友在压、本家不是末家的跟牌 ${N.length} 次，其中去赢 ${pct(N.filter((r) => r.playedWin).length, N.length)}`);
  console.log('');
}
