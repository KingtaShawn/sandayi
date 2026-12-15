/**
 * tools/loose-trump-feed.js —— 「凑对跟主对时带分」的反事实：强制改出 0 分替代后重打到底。
 *
 * 在真人当庄的牌谱上（当前 AI 闲家重打，同 replay-attacker-trace 口径），对每一次
 * 「庄家领主对 → AI 闲家用两张主牌跟对且带分、同时存在 0 分的合法跟法」的决策：
 * 从该局面分两路重打——一路照 AI 的选择，一路强制出 0 分替代（其后全 AI 自由对局），
 * 终局分之差 = 这一个决策的实际代价。按「带几分 / 0 分替代丢了什么大牌 / 阶段」汇总。
 *
 * 用法：node tools/loose-trump-feed.js [--workers 4] [--dump <json>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay, legalMoves } = require('../miniprogram/engine/validate');
const { domainOf, pointsOf, strengthInDomain } = require('../miniprogram/engine/combo');

const DIR = path.join(ROOT, 'replay-data');
const ENV_PATCH = /function envFlag\(name\) \{[\s\S]*?\n\}/;
function loadStrategy(flags) {
  const greedy = path.join(ROOT, 'miniprogram/ai/strategy-greedy.js');
  const shared = path.join(ROOT, 'miniprogram/ai/strategy-shared.js');
  const header = `'use strict';\nconst __flags = ${JSON.stringify(flags)};\n`;
  const patched = (file) => header + fs.readFileSync(file, 'utf8').replace(ENV_PATCH, 'function envFlag(name) { return __flags[name]; }');
  const gMod = new Module(greedy, module);
  gMod.filename = greedy; gMod.paths = Module._nodeModulePaths(path.dirname(greedy)); gMod.require = Module.createRequire(greedy);
  gMod._compile(patched(greedy), greedy);
  const sMod = new Module(shared, module);
  sMod.filename = shared; sMod.paths = Module._nodeModulePaths(path.dirname(shared));
  const realRequire = Module.createRequire(shared);
  sMod.require = (name) => (name === './strategy-greedy' ? gMod.exports : realRequire(name));
  sMod._compile(patched(shared), shared);
  return sMod.exports.SharedAttackStrategy;
}
const ai = new (loadStrategy({}))('normal');

/** 把局面打到收局（全 AI），返回庄家终局分 */
function playOut(st0, seat, forced) {
  let st = transition(st0, { type: 'PLAY', playerIdx: seat, cards: forced }), guard = 0;
  while (st.phase === 'PLAYING' && guard++ < 500) {
    const s = st.turnIdx, mine = ai.decidePlay(st, s, null);
    if (!validatePlay(st, s, mine).ok) throw new Error('AI 出牌不合法');
    st = transition(st, { type: 'PLAY', playerIdx: s, cards: mine });
  }
  return st.lastSettle.dealerPoints;
}

function runRange(files) {
  const out = [];
  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    if (!rec.settlement) continue;
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    if (human !== rec.settlement.dealerIdx) continue;
    const dealerIdx = human;
    let i = 0, guard = 0, diverged = false;
    while (guard++ < 1200) {
      if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
      if (st.phase !== 'PLAYING') {
        const a = rec.actions[i++]; if (!a) break;
        st = a.type === 'BURY' ? transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) }) : transition(st, a);
        continue;
      }
      const seat = st.turnIdx, trick = st.currentTrick, ti = st.trumpInfo;
      let cards, byAi = true;
      const a = rec.actions[i];
      if (!diverged && a && a.type === 'PLAY' && a.playerIdx === seat) {
        if (seat === human) { cards = a.cards.map((id) => st.players[seat].hand.find((c) => c.id === id)); byAi = false; } else {
          cards = ai.decidePlay(st, seat, null);
          const same = cards.length === a.cards.length && cards.every((c) => a.cards.includes(c.id));
          if (!same) diverged = true;
        }
        i++;
      } else cards = ai.decidePlay(st, seat, null);
      // 目标决策：庄家领主对，AI 跟两张主牌且带分，存在 0 分合法跟法
      if (byAi && trick && trick.plays.length && trick.leadCombo.isTrump && trick.leadCombo.n === 2
          && cards.length === 2 && cards.every((c) => domainOf(c, ti) === 'TRUMP') && pointsOf(cards, st.config) > 0) {
        const zero = legalMoves(st, seat).filter((cs) => cs.length === 2 && pointsOf(cs, st.config) === 0);
        if (zero.length) {
          // 0 分替代里取「AI 自己打分最高」的那个（即它认为最不亏的 0 分跟法）
          const ctx = ai._buildCtx(st, seat);
          zero.sort((x, y) => ai._scoreFollow(st, seat, y, ctx) - ai._scoreFollow(st, seat, x, ctx));
          const alt = zero[0];
          const snap = st;
          const dpAi = playOut(snap, seat, cards), dpZero = playOut(snap, seat, alt);
          const bigOf = (cs) => Math.max(...cs.map((c) => strengthInDomain(c, ti)));
          out.push({ f, trickNo: st.completedTricks.length + 1, seat, pts: pointsOf(cards, st.config), dpAi, dpZero, gain: dpAi - dpZero, contract: st.contractScore,
            aiBig: bigOf(cards), zeroBig: bigOf(alt), zeroCards: alt.map((c) => c.id), aiCards: cards.map((c) => c.id),
            madeAi: dpAi >= st.contractScore, madeZero: dpZero >= st.contractScore, dealerTrumps: st.players[dealerIdx].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length });
        }
      }
      if (byAi && !validatePlay(st, seat, cards).ok) throw new Error('AI 出牌不合法');
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards });
    }
  }
  return out;
}

if (!isMainThread) {
  parentPort.postMessage(runRange(workerData.files));
} else {
  const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const workers = Number(get('--workers', 4)), dump = get('--dump', null);
  const all = fs.readdirSync(DIR).filter((x) => x.endsWith('.json')).sort();
  const t0 = Date.now(), rows = [];
  let live = 0, next = 0;
  const stat = (rs) => {
    const n = rs.length; if (!n) return '   —';
    const m = rs.reduce((a, r) => a + r.gain, 0) / n;
    const sd = Math.sqrt(rs.reduce((a, r) => a + (r.gain - m) ** 2, 0) / Math.max(1, n - 1));
    return `${String(n).padStart(4)}  Δ庄分(带分−0分) ${m.toFixed(2).padStart(7)} ±${(sd / Math.sqrt(n)).toFixed(2).padStart(5)}   0分更好 ${rs.filter((r) => r.gain > 0).length} / 带分更好 ${rs.filter((r) => r.gain < 0).length}   庄成庄 带分 ${rs.filter((r) => r.madeAi).length} → 0分 ${rs.filter((r) => r.madeZero).length}`;
  };
  const show = (title, keyFn) => {
    console.log(`\n【${title}】`);
    const g = new Map();
    for (const r of rows) { const k = keyFn(r); if (!k) continue; if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
    for (const [k, rs] of [...g.entries()].sort((a, b) => b[1].length - a[1].length)) if (rs.length >= 4) console.log(`  ${String(k).padEnd(30)} ${stat(rs)}`);
  };
  const finish = () => {
    console.log(`凑对跟主对带分的决策（存在 0 分替代）：${rows.length} 个（${new Set(rows.map((r) => r.f)).size} 局），耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    console.log('Δ庄分 = 照 AI（带分）的庄家终局分 − 改出 0 分的庄家终局分；正数 = 改出 0 分对闲家更好');
    console.log(`\n全部 ${stat(rows)}`);
    show('按带几分', (r) => `带 ${r.pts} 分`);
    show('按阶段', (r) => (r.trickNo <= 6 ? '第 1-6 墩' : r.trickNo <= 12 ? '第 7-12 墩' : '第 13 墩后'));
    show('按 0 分替代里最大的主牌（即要「舍出去」的大牌）', (r) => { const b = r.zeroBig; return b >= 990 ? '小王' : b >= 1000 ? '大王' : b >= 970 ? '级牌2' : b >= 900 ? '主花色牌' : '其它'; });
    show('按阶段 × 0 分替代的大牌', (r) => `${r.trickNo <= 6 ? '1-6' : r.trickNo <= 12 ? '7-12' : '13+'} · ${r.zeroBig >= 990 ? '王' : r.zeroBig >= 970 ? '2' : '主花色'}`);
    if (dump) fs.writeFileSync(dump, JSON.stringify(rows));
  };
  const spawn = () => {
    const per = Math.ceil(all.length / workers);
    const w = new Worker(__filename, { workerData: { files: all.slice(next, next + per) } });
    next += per; live++;
    w.on('message', (res) => rows.push(...res));
    w.on('error', (e) => { console.error('worker error', e); process.exitCode = 1; });
    w.on('exit', () => { live--; if (live === 0) finish(); });
  };
  for (let i = 0; i < workers; i++) if (next < all.length) spawn();
}
