/**
 * tools/take-lead-eval.js —— 「队友在压、庄家夺不走的墩，自己去赢、把下一墩的牌权拿过来」值不值。
 * S22（让牌权给强牌队友）的另一半：队友在压、庄家夺不走的墩里，线上闲家只有 9%~10% 会去赢，真人 52%
 * （tools/follow-take-calibrate.js、tools/lead-handoff-probe.js --human-duck）。这里量让牌是不是漏了分。
 * 结论（2026-12-19，录像局面 664 个）：不是漏分——牌权接得过来，到收局庄家终局分 +1.1 ± 1.0、胜负翻转 72 / 74，
 * 自己真比队友强的时候也一样（先多拿、后面还回去）。数字见 docs/AI-LONG-TERM-UPGRADE.md 的 S22 一节第 8 节。
 *
 * 做法：取录像里真实走到的一个闲家跟牌局面——在压的是队友、这一墩庄家夺不走、本家有赢法、线上实际让了牌——
 * 同一个局面分别出「线上那一手」和「去赢的那一手」，其余照线上策略打到收局，比庄家终局分和之后几墩的得分。
 * 庄家终局分差：负 = 去赢之后庄家少拿分，对闲家更好。
 *   「庄家夺不走」挑局面时按真实手牌判（庄家已出，或庄家压不住在压的牌）——不是策略能读到的信息；
 *   另记「公开看得出锁定」（庄家已出，或公开持牌范围里庄家压不住），那是策略真用得上的那一部分。
 *   去赢的那一手 = 赢法里按线上跟牌打分最高的那一手（策略决定去赢时会出的）。
 *   一个局面只打两条线；各种门槛版本（公开看得出锁定 / 真实牌权价值自己更高 / 公开估计自己更高 / 是否末家 …）都是同一批局面里的子集。
 *
 * 用法：node tools/take-lead-eval.js --replay-dir replay-data --replay-dir replay-data/holdout [--min-h 8] [--max-h 22] [--stride 2]
 *        [--workers 8] [--flags AI_S21=0,…] [--dump <json>] [--count-only]
 *        不给 --replay-dir --count N 改用随机牌：整局用线上 AI 打，取线路上闲家跟牌的局面（参照；结论以录像为准）。
 *        跑的过程中不要改策略文件：每个局面都会重新读它。replay-data/ 不在本机时先跑 node tools/fetch-replays.js。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { parseCombo, pointsOf, domainOf, strengthInDomain } = require('../miniprogram/engine/combo');
const { transition } = require('../miniprogram/core/statemachine');
const { createRng } = require('../miniprogram/utils/random');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { attachLeadHandoff, leadUnits } = require('./lead-handoff-prototype');
const arena = require('./ai-arena');
const { loadShared, imitationDealer } = require('./human-imitation');
const { isSure, recordedPositions, withFlags } = require('./lead-handoff-probe');

const mean = (xs) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);
const se = (xs) => { const m = mean(xs); return xs.length > 1 ? Math.sqrt(xs.reduce((n, x) => n + (x - m) ** 2, 0) / (xs.length - 1) / xs.length) : NaN; };
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
const pm = (xs) => (xs.length ? `${mean(xs) >= 0 ? '+' : ''}${f1(mean(xs))} ± ${f1(se(xs))}` : '-');
const pct = (n, d) => (d ? (n / d * 100).toFixed(0) + '%' : '-');
// 比牌看牌面不看 id：同点数的两张牌 id 不同，按 id 比会把「去赢了」算成「让牌」
const faceKey = (cs) => cs.map((c) => `${c.suit}-${c.rank}-${c.isJoker ? 1 : 0}`).sort().join('|');
const sameKey = (a, b) => faceKey(a) === faceKey(b);

/** 随机牌整局用线上 AI 打，取线路上每个闲家跟牌之前的局面（和录像局面同一口径） */
function randomPositions(count, seedStart, opts) {
  const prep = imitationDealer({ product: true, flags: { AI_R7: '0' } });
  const dealer = imitationDealer({ product: true, flags: opts.flags || {} });
  const attacker = new (loadShared(opts.flags || {}))('normal');
  const out = [];
  arena.scenarios(count, seedStart).forEach((sc) => {
    const start = arena.prepare(sc, prep, prep), allAI = !!opts.allAI, dealerIdx = start.dealerIdx;
    let st = withFlags(start, allAI), taken = 0;
    for (let step = 0; step < 500 && st.phase === 'PLAYING'; step++) {
      const seat = st.turnIdx, h = st.players[seat].hand.length;
      if (seat !== dealerIdx && st.currentTrick && h >= opts.minH && h <= opts.maxH && !(taken++ % opts.stride)) {
        out.push({ id: `rnd-${sc.seed}`, state: structuredClone(st), seat, trickIdx: st.completedTricks.length, lead: false, dealerIdx,
          contract: st.contractScore, allAI, seed: 9000 + out.length, group: allAI ? '随机·全 AI' : '随机·真人当庄' });
      }
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards: (seat === dealerIdx ? dealer : attacker).decidePlay(st, seat, createRng(step)), ts: 0 });
    }
  });
  return out;
}

/** 从局面出 first 这一手，其余照线上策略打到收局；按墩记赢家和分，另按 4 墩一段记双方的得分 */
function line(state, first, seed, dealer, attacker, allAI) {
  let st = withFlags(state, allAI);
  const seat = st.turnIdx, from = st.completedTricks.length;
  if (!validatePlay(st, seat, first).ok) return null;
  st = transition(st, { type: 'PLAY', playerIdx: seat, cards: first, ts: 0 });
  for (let step = 1; step < 500 && st.phase === 'PLAYING'; step++) {
    const s = st.turnIdx;
    st = transition(st, { type: 'PLAY', playerIdx: s, cards: (s === st.dealerIdx ? dealer : attacker).decidePlay(st, s, createRng(seed * 8191 + step * 31 + s)), ts: 0 });
  }
  if (st.phase !== 'SCORING') return null;
  const T = st.completedTricks, dealerIdx = st.dealerIdx;
  const seg = (a, b) => {
    const l = T.slice(a, b);
    return { att: l.filter((t) => t.winnerIdx !== dealerIdx).reduce((n, t) => n + t.points, 0),
      dealer: l.filter((t) => t.winnerIdx === dealerIdx).reduce((n, t) => n + t.points, 0), n: l.length };
  };
  return { dealerEnd: st.lastSettle.dealerPoints, winner: T[from].winnerIdx, firstPts: T[from].points,
    nextLeader: T[from + 1] ? T[from + 1].leadPlayerIdx : null, seg1: seg(from, from + 4), seg2: seg(from + 4, from + 8), seg3: seg(from + 8, T.length) };
}

/** 一个闲家跟牌局面：先过筛（计入 stats），是「队友在压、锁定、能赢、线上让了」的局面就打两条线 */
function evalPosition(pos, opts, stats) {
  const allAI = pos.allAI, state = withFlags(pos.state, allAI), seat = pos.seat, dealerIdx = pos.dealerIdx;
  const ti = state.trumpInfo, cfg = state.config, trick = state.currentTrick, g = pos.group;
  const s = stats[g] = stats[g] || { follows: 0, mateWinning: 0, locked: 0, canWin: 0, onlineTook: 0, onlineDucked: 0 };
  s.follows++;
  if (!trick || !trick.plays.length || state.turnIdx !== seat) return null;
  const flags = opts.flags || {};
  const ai = attachLeadHandoff(new (loadShared(flags))('normal'), { AI_S22: 'probe', ...flags });
  const cur = ai._currentWinnerPlay(state, trick, ti, cfg);
  if (!cur || cur.playerIdx === dealerIdx || cur.playerIdx === seat) return null;
  s.mateWinning++;
  const winCombo = cur.combo || parseCombo(cur.cards, ti, cfg);
  const dealerHand = state.players[dealerIdx].hand;
  const dealerOut = trick.plays.some((p) => p.playerIdx === dealerIdx);
  if (!dealerOut && (!winCombo || !['single', 'pair'].includes(winCombo.type) || !isSure(cur.cards, [dealerHand], ti, cfg))) return null;
  s.locked++;
  const legal = legalMoves(state, seat);
  const wins = legal.filter((cs) => ai._wouldWin(state, trick, seat, cs, parseCombo(cs, ti, cfg)));
  if (!wins.length || wins.length === legal.length) return null;
  s.canWin++;
  // 线上这一手（真人当庄模式下照线上策略的原样）
  const online = new (loadShared(flags))('normal').decidePlay(withFlags(pos.state, allAI), seat, createRng(pos.seed * 8191 + pos.trickIdx * 31 + seat));
  if (wins.some((cs) => sameKey(cs, online))) { s.onlineTook++; return null; }
  s.onlineDucked++;
  if (opts.countOnly) return null;
  // 去赢的那一手：赢法里按线上跟牌打分最高的；另记最省牌的那一手（主牌算更贵）
  const ctx = ai._buildCtx(state, seat);
  const spend = (cs) => Math.max(...cs.map((c) => strengthInDomain(c, ti) + (domainOf(c, ti) === 'TRUMP' ? 1000 : 0)));
  const cheap = wins.slice().sort((a, b) => spend(a) - spend(b) || pointsOf(a, cfg) - pointsOf(b, cfg))[0];
  let take = cheap;
  try { take = wins.reduce((best, cs) => ai._scoreFollow(state, seat, cs, ctx) > ai._scoreFollow(state, seat, best, ctx) + 1e-9 ? cs : best); } catch (e) { /* 打分不可用就用最省的 */ }
  if (!validatePlay(state, seat, take).ok) take = cheap;
  // 公开信息：看不看得出锁定；牌权价值的公开估计（S22 原型的 _leadPower）
  const pubLocked = dealerOut || !!(ctx.knowledge && ctx.knowledge.consistent && !ai._dealerCanBeat(winCombo, ctx));
  let power = null;
  try { const p = ai._leadPower(state, seat, ctx); if (p) power = { me: p.me, win: p.value(cur.playerIdx), afterTake: p.after(take), afterOnline: p.after(online) }; } catch (e) { /* 没有估计 */ }
  // 真实牌权价值（只用于分组）
  const sureOf = (h) => leadUnits(h).filter((cs) => isSure(cs, [dealerHand], ti, cfg)).length;
  const sureMe = sureOf(state.players[seat].hand), sureWin = sureOf(state.players[cur.playerIdx].hand);
  const dealer = imitationDealer({ product: true, flags }), attacker = new (loadShared(flags))('normal');
  const base = line(state, online, pos.seed, dealer, attacker, allAI), alt = line(state, take, pos.seed, dealer, attacker, allAI);
  if (!base || !alt) return null;
  return { id: pos.id, group: g, seed: pos.seed, trickIdx: pos.trickIdx, dealerIdx, seat, contract: pos.contract, h: state.players[seat].hand.length,
    winSeat: cur.playerIdx, last: trick.plays.length === 3, dealerOut, pubLocked, trickPts: trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0),
    onlinePts: pointsOf(online, cfg), takePts: pointsOf(take, cfg), takeTrump: take.every((c) => domainOf(c, ti) === 'TRUMP'),
    takeIsCheap: sameKey(take, cheap), winType: winCombo.type, sureMe, sureWin, power, base, alt };
}

function report(rows, stats) {
  const out = [];
  const groups = Object.keys(stats);
  out.push(`闲家跟牌局面 ${groups.reduce((n, g) => n + stats[g].follows, 0)} 个：` + groups.map((g) => {
    const s = stats[g];
    return `${g} ${s.follows}（队友在压 ${s.mateWinning} → 庄家夺不走 ${s.locked} → 本家有赢法 ${s.canWin} → 线上去赢 ${s.onlineTook} / 让牌 ${s.onlineDucked}）`;
  }).join('；'));
  const rate = groups.map((g) => stats[g]).reduce((a, s) => ({ took: a.took + s.onlineTook, n: a.n + s.onlineTook + s.onlineDucked }), { took: 0, n: 0 });
  out.push(`线上在「队友在压、庄家夺不走、本家有赢法」的墩上去赢 ${rate.took} / ${rate.n} = ${pct(rate.took, rate.n)}（真人 52%）`);
  const sub = (label, R) => {
    if (!R.length) return `   ${label}：0`;
    const d = R.map((r) => r.alt.dealerEnd - r.base.dealerEnd);
    const moved = R.filter((r) => r.alt.nextLeader === r.seat && r.base.nextLeader !== r.seat);
    const seg = (k, who) => R.map((r) => r.alt[k][who] - r.base[k][who]);
    const newWin = R.filter((r) => r.alt.dealerEnd < r.contract && !(r.base.dealerEnd < r.contract)).length;
    const newLoss = R.filter((r) => !(r.alt.dealerEnd < r.contract) && r.base.dealerEnd < r.contract).length;
    return `   ${label}（${R.length}）：庄家终局分差 ${pm(d)}｜之后 1~4 墩闲家得分差 ${pm(seg('seg1', 'att'))}、5~8 墩 ${pm(seg('seg2', 'att'))}、再往后 ${pm(seg('seg3', 'att'))}`
      + `｜下一墩实际改由本家领出 ${moved.length}｜闲家新赢 ${newWin} / 新输 ${newLoss}`;
  };
  for (const g of [...groups, '合计']) {
    const R = g === '合计' ? rows : rows.filter((r) => r.group === g);
    if (!R.length) continue;
    out.push(`[${g}] ${R.length} 个局面（手牌均 ${f1(mean(R.map((r) => r.h)))} 张；去赢那一手带分 ${R.filter((r) => r.takePts > 0).length}、用主牌 ${R.filter((r) => r.takeTrump).length}；打分最高的赢法 = 最省的赢法 ${R.filter((r) => r.takeIsCheap).length}）`);
    out.push(sub('全部', R));
    out.push(sub('公开看得出锁定（庄家已出或公开范围里庄家压不住）', R.filter((r) => r.pubLocked)));
    out.push(sub('公开看不出来（靠真实手牌才知道庄家夺不走）', R.filter((r) => !r.pubLocked)));
    out.push(sub('真实牌权价值：自己 > 在压的队友', R.filter((r) => r.sureMe > r.sureWin)));
    out.push(sub('真实牌权价值：自己 ≤ 在压的队友', R.filter((r) => r.sureMe <= r.sureWin)));
    out.push(sub('真实牌权价值：自己比在压的队友多 2 个以上', R.filter((r) => r.sureMe - r.sureWin >= 2)));
    out.push(sub('去赢用副牌', R.filter((r) => !r.takeTrump)));
    out.push(sub('去赢用主牌', R.filter((r) => r.takeTrump)));
    const P = R.filter((r) => r.power);
    out.push(sub(`公开估计牌权价值：出完去赢那手后仍比队友高 1.5 以上（有估计的 ${P.length}）`, P.filter((r) => r.power.afterTake > r.power.win + 1.5)));
    out.push(sub('公开估计牌权价值：出完去赢那手后比队友高 0.5 以上', P.filter((r) => r.power.afterTake > r.power.win + 0.5)));
    out.push(sub('公开估计牌权价值：出完去赢那手后不比队友高', P.filter((r) => r.power.afterTake <= r.power.win + 0.5)));
    out.push(sub('公开估计 + 公开看得出锁定 + 估计高 1.5 以上', P.filter((r) => r.pubLocked && r.power.afterTake > r.power.win + 1.5)));
    out.push(sub('末家', R.filter((r) => r.last)));
    out.push(sub('不是末家', R.filter((r) => !r.last)));
    out.push(sub('手牌 ≥12 张', R.filter((r) => r.h >= 12)));
    out.push(sub('手牌 <12 张', R.filter((r) => r.h < 12)));
    out.push(sub('墩内已有 ≥10 分', R.filter((r) => r.trickPts >= 10)));
    out.push(sub('墩内没有分', R.filter((r) => r.trickPts === 0)));
  }
  return out.join('\n');
}

if (!isMainThread && workerData && workerData.task === 'take-lead-eval') {
  const stats = {};
  parentPort.postMessage({ rows: workerData.jobs.map((p) => evalPosition(p, workerData.opts, stats)).filter(Boolean), stats });
} else if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const flags = {};
  String(get('--flags', '')).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
    const j = kv.indexOf('='); if (j > 0) flags[kv.slice(0, j)] = kv.slice(j + 1);
  });
  const replayDirs = args.map((x, i) => (x === '--replay-dir' ? args[i + 1] : null)).filter(Boolean).map((d) => path.resolve(d));
  const opts = { flags, countOnly: args.includes('--count-only'), minH: Number(get('--min-h', 8)), maxH: Number(get('--max-h', 22)),
    stride: Number(get('--stride', 2)), allAI: args.includes('--all-ai') };
  const jobs = replayDirs.length ? recordedPositions(replayDirs, { followsOnly: true, minH: opts.minH, maxH: opts.maxH, stride: opts.stride })
    : randomPositions(Number(get('--count', 100)), Number(get('--seed-start', 900001)), opts);
  const workers = Number(get('--workers', 8));
  const chunks = Array.from({ length: Math.min(workers, jobs.length) }, () => []);
  jobs.forEach((p, i) => chunks[i % chunks.length].push(p));
  const t0 = Date.now();
  let done = 0;
  Promise.all(chunks.map((part) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'take-lead-eval', jobs: part, opts } });
    w.on('message', (m) => { done += part.length; console.log(`  ${done} / ${jobs.length} 个局面，${((Date.now() - t0) / 1000).toFixed(0)} 秒`); resolve(m); });
    w.on('error', reject);
  }))).then((parts) => {
    const rows = parts.flatMap((p) => p.rows), stats = {};
    for (const p of parts) for (const [g, s] of Object.entries(p.stats)) {
      stats[g] = stats[g] || { follows: 0, mateWinning: 0, locked: 0, canWin: 0, onlineTook: 0, onlineDucked: 0 };
      for (const k of Object.keys(s)) stats[g][k] += s[k];
    }
    console.log(`${jobs.length} 个局面；${rows.length} 个打了两条线；耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
    console.log(report(rows, stats));
    if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify({ opts, stats, rows }));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { line, evalPosition, randomPositions };
