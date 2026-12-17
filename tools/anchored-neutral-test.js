/**
 * tools/anchored-neutral-test.js —— 真人锚定重放下，「不改变本墩归属」的闲家改动的对照试验。
 *
 * 真人锚定重放（tools/replay-human-dealer.js）不能用来 A/B 闲家的领出改动：闲家一改牌，真人后面的录像
 * 出牌就对不上局面，庄家座位越多由 AI 代打，任何扰动看起来都像「改善」。但有一类改动不改变本墩归属
 * （庄家已赢定的墩里出什么、队友在压时垫什么），真人的下一手仍然对得上，锚定重放对它是有效的 A/B。
 * 本工具固定用这类改动做对照：
 *   base    不干预
 *   keep    庄家已出手且在赢、AI 的选择带分、另有 0 分的输墩跟法 → 改出 0 分跟法（把分留在手里）
 *   dump    同样的局面反过来：输墩跟法里挑分最大的
 *   feed+ / feed-   队友在压、庄家还没出手、我不改变归属 → 挑分最大 / 最小的跟法
 *   kN / k-N        同一局面给带分跟法加 N × 分（叠在原有喂分试探上；N 可负）
 *   randT   对照：队友在压、庄家还没出手时，在「不改变归属」的跟法里随机挑一个（不看分）
 *   rand0   对照：庄家已赢定的墩里，本可垫 0 分时随机挑一个 0 分跟法
 * 旋钮只作用于闲家座位（真人代打、推演里的庄家座位都不算）。判定一个旋钮是否有效看三样：
 * 对 base 的庄分差及其置信区间、反向旋钮、同局面的随机对照。
 *
 * 用法：node tools/anchored-neutral-test.js [--workers 6] [--policies base,k4,k-4,randT] [--flags AI_S16=0,…] [--dump <json>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'replay-data');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { pointsOf, parseCombo } = require('../miniprogram/engine/combo');
const { createRng } = require('../miniprogram/utils/random');

const ENV_PATCH = /function envFlag\(name\) \{[\s\S]*?\n\}/;

/** 带开关的线上策略（SharedAttackStrategy 的基类也带开关） */
function loadShared(flags) {
  const greedy = path.join(ROOT, 'miniprogram/ai/strategy-greedy.js');
  const shared = path.join(ROOT, 'miniprogram/ai/strategy-shared.js');
  const header = `'use strict';\nconst __flags = ${JSON.stringify(flags || {})};\n`;
  const patched = (file) => header + fs.readFileSync(file, 'utf8').replace(ENV_PATCH, 'function envFlag(name) { return __flags[name]; }');
  const gMod = new Module(greedy, module);
  gMod.filename = greedy; gMod.paths = Module._nodeModulePaths(path.dirname(greedy)); gMod.require = Module.createRequire(greedy);
  gMod._compile(patched(greedy), greedy);
  const sMod = new Module(shared, module);
  sMod.filename = shared; sMod.paths = Module._nodeModulePaths(path.dirname(shared));
  const real = Module.createRequire(shared);
  sMod.require = (name) => (name === './strategy-greedy' ? gMod.exports : real(name));
  sMod._compile(patched(shared), shared);
  return sMod.exports.SharedAttackStrategy;
}

function listFiles() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().filter((f) => {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      if (!rec.settlement) return false;
      return deserializeState(rec.initial).players.findIndex((p) => p.isHuman) === rec.settlement.dealerIdx;
    } catch (e) { return false; }
  });
}

/** 真人锚定重打一局；policy 只作用于闲家在「不改变本墩归属」时的出牌 */
function playGame(rec, policy, flags) {
  const ai = new (loadShared(flags))('normal');
  const knob = /^k-?[0-9]+$/.test(policy) ? Number(policy.slice(1)) : 0;
  if (knob) {
    const base = ai._scoreFollow.bind(ai);
    ai._scoreFollow = (state, seat, cs, ctx) => {
      const score = base(state, seat, cs, ctx), t = state.currentTrick;
      if (seat !== state.dealerIdx && t && t.plays.length && !t.plays.some((p) => p.playerIdx === state.dealerIdx)
          && ai._currentWinnerTeam(state, t, state.trumpInfo, state.config) === 1
          && !ai._wouldWin(state, t, seat, cs, parseCombo(cs, state.trumpInfo, state.config))) return score + knob * pointsOf(cs, state.config);
      return score;
    };
  }
  let st = deserializeState(rec.initial);
  const human = st.players.findIndex((p) => p.isHuman);
  const humanPlays = rec.actions.filter((a) => a.type === 'PLAY' && a.playerIdx === human);
  let i = 0, k = 0, step = 0, verbatim = 0, fallback = 0, interventions = 0;
  const rng = () => createRng(7919 + step * 31 + st.turnIdx);
  while (step < 1500) {
    if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
    if (st.phase !== 'PLAYING') {
      const a = rec.actions[i++];
      if (!a) break;
      st = a.type === 'BURY'
        ? transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) })
        : transition(st, a);
      continue;
    }
    const seat = st.turnIdx;
    let cards;
    if (seat === human) {
      const a = humanPlays[k++];
      if (a) {
        const cs = (a.cards || []).map((id) => st.players[seat].hand.find((c) => c.id === id));
        const v = cs.every(Boolean) ? validatePlay(st, seat, cs) : { ok: false };
        if (v.ok || v.errorCode === 'E102') { cards = cs; verbatim++; }
      }
      if (!cards) { fallback++; cards = ai.decidePlay(st, seat, rng()); }
    } else {
      cards = ai.decidePlay(st, seat, rng());
      const t = st.currentTrick, ti = st.trumpInfo, cfg = st.config;
      const ptsOf = (cs) => pointsOf(cs, cfg);
      const loses = (cs) => !ai._wouldWin(st, t, seat, cs, parseCombo(cs, ti, cfg));
      if (t && t.plays.length) {
        const dealerPlayed = t.plays.some((p) => p.playerIdx === human);
        const ctx = ai._buildCtx(st, seat);
        const best = (list) => list.slice().sort((a, b) => ai._scoreFollow(st, seat, b, ctx) - ai._scoreFollow(st, seat, a, ctx))[0];
        if (!dealerPlayed && ai._currentWinnerTeam(st, t, ti, cfg) === 1 && !loses(cards)) {
          // 队友在压、庄家还没出手：我不改变归属
          const quiet = legalMoves(st, seat).filter(loses);
          if (quiet.length) {
            const target = policy === 'feed+' ? Math.max(...quiet.map(ptsOf)) : policy === 'feed-' ? Math.min(...quiet.map(ptsOf)) : null;
            if (policy === 'randT' && quiet.length > 1) { interventions++; cards = quiet[Math.floor(rng().next() * quiet.length)]; }
            else if (target !== null && ptsOf(cards) !== target) { interventions++; cards = best(quiet.filter((cs) => ptsOf(cs) === target)); }
          }
        } else if (dealerPlayed && ai._currentWinnerTeam(st, t, ti, cfg) === 0 && !loses(cards)) {
          // 庄家已出手且在赢：墩已归庄
          const losing = legalMoves(st, seat).filter(loses), zero = losing.filter((cs) => ptsOf(cs) === 0);
          if (policy === 'keep' && ptsOf(cards) > 0 && zero.length) { interventions++; cards = best(zero); }
          else if (policy === 'rand0' && ptsOf(cards) > 0 && zero.length) { interventions++; cards = zero[Math.floor(rng().next() * zero.length)]; }
          else if (policy === 'dump') {
            const maxP = Math.max(...losing.map(ptsOf));
            if (maxP > ptsOf(cards)) { interventions++; cards = best(losing.filter((cs) => ptsOf(cs) === maxP)); }
          }
        }
      }
      if (!validatePlay(st, seat, cards).ok) throw new Error(`AI 出牌不合法 ${rec.id || ''}`);
    }
    step++;
    st = transition(st, { type: 'PLAY', playerIdx: seat, cards });
  }
  const s = st.lastSettle;
  if (!s) return null;
  return { dealerPts: s.dealerPoints, contract: st.contractScore, made: s.dealerPoints >= st.contractScore, verbatim, fallback, interventions };
}

function runRange(files, policies, flags) {
  const out = [];
  for (const f of files) {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch (e) { continue; }
    const res = {};
    for (const p of policies) res[p] = playGame(rec, p, flags);
    out.push({ f, res });
  }
  return out;
}

function report(rows, policies) {
  const mean = (xs) => xs.reduce((n, x) => n + x, 0) / xs.length;
  const base = rows.map((r) => r.res.base.dealerPts);
  const lines = [`${rows.length} 局`];
  for (const p of policies) {
    const rs = rows.map((r) => r.res[p]);
    const d = rs.map((r, i) => r.dealerPts - base[i]);
    const se = Math.sqrt(d.reduce((n, x, i) => n + (x - mean(d)) ** 2, 0) / (d.length - 1) / d.length);
    lines.push(`[${p}] 真人场均 ${mean(rs.map((r) => r.dealerPts)).toFixed(1)} | 成庄 ${rs.filter((r) => r.made).length} | 闲家胜 ${rs.filter((r) => !r.made).length} | 照录像 ${rs.reduce((n, r) => n + r.verbatim, 0)} 手、代打 ${rs.reduce((n, r) => n + r.fallback, 0)} 手 | 干预 ${rs.reduce((n, r) => n + r.interventions, 0)} 次 | 对 base 的庄分差 ${p === 'base' ? '-' : `${mean(d).toFixed(2)} ± ${(1.96 * se).toFixed(2)}`}`);
  }
  return lines.join('\n');
}

if (!isMainThread) {
  parentPort.postMessage(runRange(workerData.files, workerData.policies, workerData.flags));
} else if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const policies = String(get('--policies', 'base,keep,feed+,k4,randT')).split(',');
  if (!policies.includes('base')) policies.unshift('base');
  const flags = Object.fromEntries(String(get('--flags', '')).split(',').filter(Boolean).map((kv) => kv.split('=')));
  const workers = Number(get('--workers', 6)), files = listFiles(), t0 = Date.now();
  const chunks = Array.from({ length: workers }, () => []);
  files.forEach((f, i) => chunks[i % workers].push(f));
  Promise.all(chunks.map((part) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { files: part, policies, flags } });
    w.on('message', resolve);
    w.on('error', reject);
  }))).then((parts) => {
    const rows = parts.flat();
    console.log(report(rows, policies));
    console.log(`耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
    if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify(rows));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { playGame, runRange, report, loadShared };
