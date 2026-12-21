/**
 * tools/handoff-eval.js —— S22 让牌权的定点评估（原型在 tools/lead-handoff-prototype.js；结论是不涨胜率，2026-12-21
 * 起产品里按用户的决定有直译版，这里的「线上那一手」默认指不带它的打法）。
 * 线上对局里凡是 S22 想让牌的局面，记下「线上原来出什么」和「S22 想改出什么」，打完后从那个局面分别出这两手、
 * 其余照线上策略打到收局，比较庄家终局分。S22 以 AI_S22=probe 运行（只记录、不出手），对局路径和不带 S22 时完全相同；
 * 每个干预各自和真实对局比（一次只改一手）。庄家终局分差：负 = 改了之后庄家少拿分，对闲家更好。
 *
 * 用法：node tools/handoff-eval.js --variants "默认:;只跟牌:AI_S22_LEAD=0;上帝视角:oracle=1,AI_S22_GAP=1.5"
 *        [--count 200] [--seed-start 800001] [--workers 14] [--all-ai] [--flags AI_S21=0,…] [--dump <json>]
 *        [--replay-dir replay-data --replay-dir replay-data/holdout [--positions]]
 *        牌：默认随机牌；给 --replay-dir（可重复）改用录像牌，按「快照 / 样本外 × 真人当庄 / 真人当闲家」分开出数。
 *        再加 --positions：不让 AI 重打整局，局面直接取录像里真实走到的地方——牌和到那一刻为止的出牌都是上传牌局里的，
 *        在每个闲家出牌的局面上让 S22 决一次，想改出就从这里分别出「线上那一手」和「S22 那手」、其余照线上策略打到收局。
 *        --min-h / --max-h / --stride 限定取哪些局面（手牌数、每几个取 1 个）；--leads-only 只取领出的局面。
 *        变体里的 AI_S22_DIRECT=1 是用户原话的直译版（自己没实力就领进强队友接得住的那一门），见 lead-handoff-prototype.js。
 *        结论以录像牌为准；replay-data/ 不在本机时先跑 node tools/fetch-replays.js。
 *        变体 = 名字:逗号分隔的 开关=值（AI_S22_* 见 lead-handoff-prototype.js）；oracle=1 是上帝视角诊断：
 *        牌权价值的采样换成真实手牌，只用来区分「估计不准」和「机制本身不行」，不是策略能用的信息。
 *        --flags 是所有变体共有的其它产品开关。配随机牌时关掉 R7（选主推演一局约 20 秒，和这里无关）。
 *        跑的过程中不要改策略文件：每个局面都会重新读它。变体的序号进了随机种子，对比两次运行时变体列表要一样。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { parseCombo } = require('../miniprogram/engine/combo');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay } = require('../miniprogram/engine/validate');
const { createRng } = require('../miniprogram/utils/random');
const { playKey } = require('../miniprogram/ai/hand-plan');
const { attachLeadHandoff, leadUnits } = require('./lead-handoff-prototype');
const arena = require('./ai-arena');
const { loadShared, imitationDealer } = require('./human-imitation');
const { isSure, recordedDeals, recordedPositions, withFlags } = require('./lead-handoff-probe');

const mean = (xs) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);
const sd = (xs) => (xs.length > 1 ? Math.sqrt(xs.reduce((n, x) => n + (x - mean(xs)) ** 2, 0) / (xs.length - 1)) : NaN);
const median = (xs) => { const s = xs.slice().sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const f = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
const pct = (n, d) => (d ? (n / d * 100).toFixed(0) + '%' : '-');
const leadText = (cards, st) => {
  const co = parseCombo(cards, st.trumpInfo, st.config);
  if (!co) return 'mixed';
  return co.isTrump ? `主·${co.type}` : `${co.suit}·${co.type}`;
};

/**
 * 上帝视角：牌权价值的采样（_leadPower 用的 S22_SAMPLES 份）换成真实手牌，队友强不强、这一墩谁赢都变成确切的。
 * 只在 _leadPower 执行期间生效——它用完就复位；别的组件（PIMC 在手牌 ≤6 张时也采 16 份）仍然走公开采样。
 */
function oracleSampling(ai) {
  const leadPower = ai._leadPower, assignments = ai._r5Assignments, samples = ai.s22Opt.S22_SAMPLES;
  ai._leadPower = function (state, playerIdx, ctx) {
    this.s22OracleState = state;
    try { return leadPower.call(this, state, playerIdx, ctx); } finally { this.s22OracleState = null; }
  };
  ai._r5Assignments = function (unseen, groups, ti, n, spec) {
    const st = this.s22OracleState;
    if (st && n === samples) return [{ hands: groups.map((g) => st.players[g.seat].hand.slice()), bottom: st.bottomCards.slice() }];
    return assignments.call(this, unseen, groups, ti, n, spec);
  };
}

/** 配置出牌顺序（照 human-style-calibrate.js 的 playGame），逐墩记录 */
function playLoop(start, seed, dealer, attacker, allAI) {
  let st = structuredClone(start);
  st.players.forEach((p, s) => { p.isHuman = allAI ? false : s === st.dealerIdx; });
  const tricks = [];
  for (let step = 0; step < 500 && st.phase === 'PLAYING'; step++) {
    const seat = st.turnIdx, before = st.completedTricks.length;
    const cards = (seat === st.dealerIdx ? dealer : attacker).decidePlay(st, seat, createRng(seed * 8191 + step * 31 + seat));
    st = transition(st, { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
    if (st.completedTricks.length > before) {
      const t = st.completedTricks[before];
      tricks.push({ leader: t.leadPlayerIdx, winner: t.winnerIdx, points: t.points });
    }
  }
  if (st.phase !== 'SCORING') throw new Error(`牌局未结束 ${st.phase}`);
  return { tricks, dealerEnd: st.lastSettle.dealerPoints };
}

/** 从记录的局面出指定的一手，之后照线上策略打到收局 */
function forcedOutcomes(mark, seed, dealer, attacker, allAI, forced) {
  let st = structuredClone(mark.state);
  st.players.forEach((p, s) => { p.isHuman = allAI ? false : s === st.dealerIdx; });
  if (!validatePlay(st, mark.seat, forced).ok) return null;
  st = transition(st, { type: 'PLAY', playerIdx: mark.seat, cards: forced, ts: 0 });
  for (let step = 0; step < 500 && st.phase === 'PLAYING'; step++) {
    const seat = st.turnIdx;
    const cards = (seat === st.dealerIdx ? dealer : attacker).decidePlay(st, seat, createRng(seed * 8191 + step * 31 + seat));
    st = transition(st, { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
  }
  if (st.phase !== 'SCORING') return null;
  const t = st.completedTricks[mark.trickIdx];
  return { dealerEnd: st.lastSettle.dealerPoints, firstWinner: t ? t.winnerIdx : null, firstPoints: t ? t.points : 0,
    nextLeader: st.completedTricks[mark.trickIdx + 1] ? st.completedTricks[mark.trickIdx + 1].leadPlayerIdx : null };
}

/** 一次让牌建议 → 评估用的记录：局面、线上原来那手、S22 想改的那手、各家真实的必赢单元数（只用于分组统计） */
function probeMark(m, state, seat, dealerIdx, ti, cfg) {
  const hands = state.players.map((p) => p.hand);
  const sure = (hand) => leadUnits(hand).filter((cs) => isSure(cs, [hands[dealerIdx]], ti, cfg)).length;
  const mates = [0, 1, 2, 3].filter((s) => s !== dealerIdx && s !== seat);
  return { dealerIdx, trickIdx: state.completedTricks.length, seat, h: hands[seat].length, state: structuredClone(state), pick: m.pick,
    alt: m.alt, kind: m.kind, pickText: leadText(m.pick, state), altText: leadText(m.alt, state), info: m.info || null,
    sureMine: sure(hands[seat]), sureMates: mates.map((s) => sure(hands[s])) };
}

/** 一局：deal 是随机牌（{ scenario }）或录像牌（{ id, start, allAI, group, seed }，见 lead-handoff-probe.js 的 recordedDeals） */
function playOne(deal, opts) {
  const recorded = !!deal.start, allAI = recorded ? deal.allAI : !!opts.allAI;
  const prep = imitationDealer({ product: true, flags: { AI_R7: '0' } });
  const start = recorded ? deal.start : arena.prepare(deal.scenario, prep, prep);
  const dealerIdx = start.dealerIdx, ti = start.trumpInfo, cfg = start.config;
  const dealer = imitationDealer({ product: true, flags: opts.flags || {} });
  const res = { id: deal.id, seed: deal.scenario ? deal.scenario.seed : deal.seed, group: deal.group, dealerIdx, contract: start.contractScore, variants: {} };
  opts.variants.forEach((spec) => {
    const attacker = attachLeadHandoff(new (loadShared({ ...opts.flags, ...spec.flags }))('normal'),
      { AI_S22: 'probe', ...spec.flags });
    if (spec.oracle) oracleSampling(attacker);
    const marks = [];
    const decide = attacker.decidePlay;
    attacker.decidePlay = function (state, seat, rng) {
      const cards = decide.call(this, state, seat, rng);
      if (attacker.s22Probe && attacker.s22Probe.length) {
        for (const m of attacker.s22Probe) marks.push(probeMark(m, state, seat, dealerIdx, ti, cfg));
        attacker.s22Probe.length = 0;
      }
      return cards;
    };
    // 录像牌每个变体重打的是同一局，用同一个种子（probe 不改出牌，各变体的真实对局完全一样）；随机牌沿用 11 + 序号
    const played = playLoop(start, recorded ? deal.seed : 11 + spec.index, dealer, attacker, allAI);
    attacker.decidePlay = decide;
    // 每个干预：改出 S22 的那一手，其余照线上；参照 = 真实对局
    const line = new (loadShared(opts.flags))('normal');
    const cache = new Map();
    for (const k of marks) {
      const key = `${k.trickIdx}:${k.seat}:${k.alt.map((c) => c.id).sort().join('|')}`;
      if (!cache.has(key)) cache.set(key, forcedOutcomes(k, 5, dealer, line, allAI, k.alt));
      k.altOut = cache.get(key);
      const real = played.tricks[k.trickIdx];
      k.realWinner = real ? real.winner : null; // 这一墩在真实对局里谁赢（= 下一墩谁领）
      k.realNext = played.tricks[k.trickIdx + 1] ? played.tricks[k.trickIdx + 1].leader : null;
    }
    res.variants[spec.name] = { dealerEnd: played.dealerEnd, win: played.dealerEnd < start.contractScore, contract: start.contractScore,
      marks: marks.map((k) => ({ ...k, state: undefined, pick: undefined })) };
  });
  return res;
}

/**
 * 录像里真实走到的一个闲家出牌局面：S22 在这个局面上决一次。想改出就从这里分别出「线上那一手」和「S22 那手」，
 * 其余照线上策略打到收局；这个局面按「照线上那一手打下去」的结果记成一局（参照）。
 */
function playPosition(pos, opts) {
  const allAI = pos.allAI, ti = pos.state.trumpInfo, cfg = pos.state.config, dealerIdx = pos.dealerIdx;
  const dealer = imitationDealer({ product: true, flags: opts.flags || {} });
  const line = new (loadShared(opts.flags))('normal');
  const rng = () => createRng(pos.seed * 8191 + pos.trickIdx * 31 + pos.seat);
  // 参照 = 线上最终会出的那一手（真人当庄模式下领出还会被 S18 改写一次，S22 记下的 pick 是改写之前的）
  const online = new (loadShared(opts.flags))('normal').decidePlay(withFlags(pos.state, allAI), pos.seat, rng());
  const res = { id: pos.id, seed: pos.seed, group: pos.group, dealerIdx, contract: pos.contract, variants: {} };
  opts.variants.forEach((spec) => {
    const attacker = attachLeadHandoff(new (loadShared({ ...opts.flags, ...spec.flags }))('normal'), { AI_S22: 'probe', ...spec.flags });
    if (spec.oracle) oracleSampling(attacker);
    attacker.decidePlay(withFlags(pos.state, allAI), pos.seat, rng());
    if (!attacker.s22Probe || !attacker.s22Probe.length) return;
    // 改出来的那手和线上最终出的相同（比如 S18 本来就改成它了）就不算干预
    const marks = attacker.s22Probe.filter((m) => playKey(m.alt) !== playKey(online)).map((m) => probeMark(m, pos.state, pos.seat, dealerIdx, ti, cfg));
    const cache = new Map();
    for (const k of marks) {
      for (const [name, cards] of [['altOut', k.alt], ['baseOut', online]]) {
        const key = `${k.trickIdx}:${k.seat}:${cards.map((c) => c.id).sort().join('|')}`;
        if (!cache.has(key)) cache.set(key, forcedOutcomes(k, pos.seed, dealer, line, allAI, cards));
        k[name] = cache.get(key);
      }
      k.realWinner = k.baseOut ? k.baseOut.firstWinner : null;
      k.realNext = k.baseOut ? k.baseOut.nextLeader : null;
    }
    const base = marks.find((k) => k.baseOut);
    if (!base) return;
    res.variants[spec.name] = { dealerEnd: base.baseOut.dealerEnd, win: base.baseOut.dealerEnd < pos.contract, contract: pos.contract,
      marks: marks.map((k) => ({ ...k, state: undefined, pick: undefined })) };
  });
  return res;
}

function report(games, specs, unit) {
  // 录像牌按批分开看（快照 / 样本外 × 真人当庄 / 真人当闲家）；随机牌只有一批
  const byGroup = [...new Set(games.map((g) => g.group || '随机牌'))];
  return byGroup.map((group) => reportGroup(games.filter((g) => (g.group || '随机牌') === group), specs, unit || '局')
    .split('\n').map((l, i) => (i ? '  ' : '') + l).join('\n')).join('\n\n');
}

function reportGroup(games, specs, unit) {
  const out = [];
  const isMate = (x, k) => x !== null && x !== undefined && x !== k.dealerIdx && x !== k.seat;
  specs.forEach((spec) => {
    const vs = games.map((g) => g.variants[spec.name]).filter(Boolean);
    const M = vs.flatMap((v, gi) => v.marks.map((k) => ({ ...k, gi, realEnd: v.dealerEnd, realWin: v.win, contract: v.contract })));
    const ok = M.filter((k) => k.altOut);
    out.push(`[${spec.name}] ${games.length} ${unit} ${M.length} 次让牌（每${unit} ${f(M.length / games.length)}；领出 ${M.filter((k) => k.kind === 'lead').length}、跟牌 ${M.filter((k) => k.kind === 'follow').length}），涉及 ${vs.length} ${unit}`);
    if (!ok.length) return;
    const d = ok.map((k) => k.altOut.dealerEnd - k.realEnd);
    out.push(`   庄家终局分差 ${d.reduce((n, x) => n + x, 0) >= 0 ? '+' : ''}${f(mean(d))} ± ${f(sd(d) / Math.sqrt(d.length))}，中位 ${f(median(d))}；≤−10 分 ${pct(d.filter((x) => x <= -10).length, d.length)}、≥+10 分 ${pct(d.filter((x) => x >= 10).length, d.length)}；闲家新赢 ${ok.filter((k) => k.altOut.dealerEnd < k.contract && !k.realWin).length} / 新输 ${ok.filter((k) => k.altOut.dealerEnd >= k.contract && k.realWin).length}`);
    for (const kind of ['lead', 'follow']) {
      const K = ok.filter((k) => k.kind === kind);
      if (!K.length) continue;
      const dk = K.map((k) => k.altOut.dealerEnd - k.realEnd);
      const mate = (x, k) => x !== null && x !== undefined && x !== k.dealerIdx && x !== k.seat;
      out.push(`   ${kind === 'lead' ? '领出' : '跟牌'}（${K.length}）：分差 ${f(mean(dk))} ± ${f(sd(dk) / Math.sqrt(K.length))}｜这一墩赢家居：原来 庄 ${pct(K.filter((k) => k.realWinner === k.dealerIdx).length, K.length)} 己 ${pct(K.filter((k) => k.realWinner === k.seat).length, K.length)} 友 ${pct(K.filter((k) => mate(k.realWinner, k)).length, K.length)} → 改后 庄 ${pct(K.filter((k) => k.altOut.firstWinner === k.dealerIdx).length, K.length)} 己 ${pct(K.filter((k) => k.altOut.firstWinner === k.seat).length, K.length)} 友 ${pct(K.filter((k) => mate(k.altOut.firstWinner, k)).length, K.length)}`);
    }
    const truth = ok.filter((k) => k.sureMine === 0 && Math.max(...k.sureMates) >= 3);
    const truthD = truth.map((k) => k.altOut.dealerEnd - k.realEnd);
    out.push(`   其中「自己 0 个必赢、队友 ≥3 个必赢」${truth.length} 次：分差 ${f(mean(truthD))} ± ${f(sd(truthD) / Math.sqrt(truthD.length))}｜其余 ${ok.length - truth.length} 次：${f(mean(ok.filter((k) => !truth.includes(k)).map((k) => k.altOut.dealerEnd - k.realEnd)))}`);
    const leadInfo = ok.filter((k) => k.kind === 'lead' && k.info && k.info.base);
    // 直译版（AI_S22_DIRECT=1）：按自己估计的牌权价值、估计「送得到」的比例分开看
    const direct = ok.filter((k) => k.info && k.info.direct);
    for (const [lo, hi, name] of [[-1, 0.5, '自己牌权价值 ≈0'], [0.5, 99, '自己牌权价值 >0.5']]) {
      const l = direct.filter((k) => k.info.me > lo && k.info.me < hi);
      if (l.length) out.push(`   直译版·${name}（${l.length}）：分差 ${f(mean(l.map((k) => k.altOut.dealerEnd - k.realEnd)))} ± ${f(sd(l.map((k) => k.altOut.dealerEnd - k.realEnd)) / Math.sqrt(l.length))}｜估计「强队友接得住」的比例均 ${f(mean(l.map((k) => k.info.p)) * 100)}%，实际这一墩队友赢 ${pct(l.filter((k) => isMate(k.altOut.firstWinner, k)).length, l.length)}（原来 ${pct(l.filter((k) => isMate(k.realWinner, k)).length, l.length)}）`);
    }
    if (leadInfo.length) {
      const cls = (pWin, k) => (pWin[k.dealerIdx] >= 0.5 ? '庄' : pWin[k.seat] >= 0.5 ? '己' : '友');
      const real = (x, k) => (x === k.dealerIdx ? '庄' : x === k.seat ? '己' : '友');
      const count = (fn) => ['庄', '己', '友'].map((c) => `${c} ${leadInfo.filter((k) => fn(k) === c).length}`).join(' ');
      out.push(`   模拟的原领出赢家：${count((k) => cls(k.info.base.pWin, k))}｜实际原领出赢家：${count((k) => real(k.realWinner, k))}（一致 ${leadInfo.filter((k) => cls(k.info.base.pWin, k) === real(k.realWinner, k)).length}/${leadInfo.length}）`);
      out.push(`   模拟的改后赢家：${count((k) => (k.info.alt ? cls(k.info.alt.pWin, k) : '无'))}｜实际改后赢家：${count((k) => real(k.altOut.firstWinner, k))}（一致 ${leadInfo.filter((k) => k.info.alt && cls(k.info.alt.pWin, k) === real(k.altOut.firstWinner, k)).length}/${leadInfo.filter((k) => k.info.alt).length}）`);
      const by = (pred, label) => { const l = leadInfo.filter(pred); if (l.length) out.push(`   ${label}（${l.length}）：分差 ${f(mean(l.map((k) => k.altOut.dealerEnd - k.realEnd)))} ± ${f(sd(l.map((k) => k.altOut.dealerEnd - k.realEnd)) / Math.sqrt(l.length))}`); };
      by((k) => real(k.realWinner, k) === '庄', '其中原领出实际被庄家赢');
      by((k) => real(k.realWinner, k) === '友', '其中原领出实际被队友赢');
      by((k) => real(k.realWinner, k) === '己', '其中原领出实际被自己赢');
      by((k) => real(k.altOut.firstWinner, k) !== real(k.realWinner, k), '其中改了之后赢家换了人');
      by((k) => real(k.altOut.firstWinner, k) === real(k.realWinner, k), '其中赢家没变');
    }
    const swap = ok.filter((k) => k.altOut.firstWinner !== k.realWinner);
    const same = ok.filter((k) => k.altOut.firstWinner === k.realWinner);
    out.push(`   改了之后这一墩归属变了 ${swap.length} 次：分差 ${f(mean(swap.map((k) => k.altOut.dealerEnd - k.realEnd)))}；没变 ${same.length} 次：${f(mean(same.map((k) => k.altOut.dealerEnd - k.realEnd)))}`);
    const top = new Map();
    M.forEach((k) => { const key = `${k.pickText}→${k.altText}`; top.set(key, (top.get(key) || 0) + 1); });
    out.push(`   常见改法：${[...top.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k} ${n}`).join(' | ')}`);
  });
  return out.join('\n');
}

if (!isMainThread && workerData && workerData.task === 'handoff-eval') {
  parentPort.postMessage(workerData.positions ? workerData.jobs.map((p) => playPosition(p, workerData.opts))
    : workerData.jobs.map((d) => playOne(d, workerData.opts)));
} else if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const flags = {};
  String(get('--flags', '')).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
    const j = kv.indexOf('='); if (j > 0) flags[kv.slice(0, j)] = kv.slice(j + 1);
  });
  // 产品里 2026-12-21 起有 S22（缺省开）：参照「线上那一手」指不带它的打法，要量带 S22 的线上就显式给 --flags AI_S22=1
  if (flags.AI_S22 === undefined) flags.AI_S22 = '0';
  const variants = String(get('--variants', '默认:')).split(';').map((s, index) => {
    const i = s.indexOf(':'), f = {};
    (i < 0 ? '' : s.slice(i + 1)).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
      const j = kv.indexOf('='); if (j > 0) f[kv.slice(0, j)] = kv.slice(j + 1);
    });
    const oracle = f.oracle === '1';
    delete f.oracle;
    return { index, name: i < 0 ? s : s.slice(0, i), flags: f, oracle };
  });
  const count = Number(get('--count', 200)), seedStart = Number(get('--seed-start', 800001)), workers = Number(get('--workers', 14));
  const opts = { allAI: args.includes('--all-ai'), flags, variants };
  const replayDirs = args.map((x, i) => (x === '--replay-dir' ? args[i + 1] : null)).filter(Boolean).map((d) => path.resolve(d));
  const positions = replayDirs.length > 0 && args.includes('--positions');
  const jobs = positions ? recordedPositions(replayDirs, { leadsOnly: args.includes('--leads-only'), minH: Number(get('--min-h', 8)), maxH: Number(get('--max-h', 22)), stride: Number(get('--stride', 2)) })
    : replayDirs.length ? recordedDeals(replayDirs) : arena.scenarios(count, seedStart).map((sc) => ({ scenario: sc }));
  const chunks = Array.from({ length: Math.min(workers, jobs.length) }, () => []);
  jobs.forEach((sc, i) => chunks[i % chunks.length].push(sc));
  const t0 = Date.now();
  Promise.all(chunks.map((part) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { task: 'handoff-eval', jobs: part, opts, positions } });
    w.on('message', resolve);
    w.on('error', reject);
  }))).then((parts) => {
    const games = parts.flat();
    const label = (g) => g.group || (opts.allAI ? '全 AI 对局' : '真人当庄模式');
    for (const group of [...new Set(games.map(label))]) {
      const G = games.filter((g) => label(g) === group);
      if (positions) { console.log(`${group}；${G.length} 个局面；耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`); continue; }
      const ref = G.map((g) => g.variants[variants[0].name]);
      console.log(`${group}；${ref.length} 局；庄家场均 ${f(mean(ref.map((r) => r.dealerEnd)))} | 成庄 ${ref.filter((r) => !r.win).length} | 闲家胜 ${ref.filter((r) => r.win).length}；耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
    }
    console.log(report(games, variants, positions ? '个局面' : '局'));
    if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify({ opts, games }));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { playOne, report };
