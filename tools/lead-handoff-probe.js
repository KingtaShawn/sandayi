/**
 * tools/lead-handoff-probe.js —— 闲家拿到牌权（领出权）时，这一手牌权落在哪个闲家手里更值钱；
 * 现状谁在领、队友手里的强牌能不能从公开信息预测出来。只做描述，不改策略。
 * （S22「让牌权给强牌队友」的前提调查；S22 不涨胜率，2026-12-21 起按用户的决定做进了产品——直译版，缺省开；
 * 这里量的「线上」默认不带它，见 docs/AI-LONG-TERM-UPGRADE.md 的 S22 一节。）
 *
 * 做法：取一个「闲家即将领出」的局面，记下当时各家手里的牌。对三个闲家座位各打一次——同样的牌、改由这家领出——
 * 照线上策略打到收局，比庄家终局分和之后几墩的得分。「谁牌强」用真实手牌算，只用于统计，不是策略能读到的信息；
 * S22 的公开估计（tools/lead-handoff-prototype.js 的牌权价值）另记一份，用来和真值对照。
 * 闲家每手决策平均零点几秒、单手可达 5 秒（PIMC / 残局搜索），所以默认只看手牌 8~22 张的领出局面、每 2 次取 1 次。
 *
 * 局面的来源（结论以录像为准）：
 *   默认：随机牌，整局用现在的 AI 打（产品路径：S19 庄家 + 线上闲家），局面取自这条 AI 打出来的线；
 *   --replay-dir <目录>（可重复）：录像牌——牌取自上传的网络牌局，合同 / 主牌 / 埋牌照录像，之后整局用现在的 AI 重打
 *     （真人当庄的牌按真人当庄模式，真人当闲家的牌把真人的座位换成 AI）；
 *   --replay-dir … --positions：局面直接取录像里真实走到的地方——牌和到那一刻为止的出牌都是上传牌局里的，
 *     只有余下的部分用 AI 模拟（--scenario-only 只取「领出的人 0 个、最强队友 ≥2 个」的局面）。replay-data/ 是模仿模型的样本内牌，replay-data/holdout/ 是样本外牌，分开出数。
 *   replay-data/ 不在本机时先跑 node tools/fetch-replays.js。
 *
 * 用法：node tools/lead-handoff-probe.js [--count 300] [--seed-start 600001] [--workers 14] [--all-ai]
 *        [--replay-dir replay-data --replay-dir replay-data/holdout [--positions]]
 *        [--flags AI_S21=0,…] [--min-h 8] [--max-h 22] [--stride 2] [--horizon 4] [--dump <json>] [--analyze <json>]
 *        [--human-duck | --human-leads] [--replay-dir …]：不模拟，只读录像里真人当闲家时实际怎么打的
 *        （让牌：队友在压、庄家夺不走的墩里能赢而不赢；领出：自己牌弱时领什么、这一墩谁赢）。
 *        配随机牌时关掉 R7（选主推演一局约 20 秒，和这里无关）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');
const { transition } = require('../miniprogram/core/statemachine');
const { deserializeState } = require('../miniprogram/core/state');
const { createRng } = require('../miniprogram/utils/random');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { handUnits, cashPlan, controlValue } = require('../miniprogram/ai/hand-plan');
const { attachLeadHandoff, leadUnits } = require('./lead-handoff-prototype');
const arena = require('./ai-arena');
const { loadShared, imitationDealer } = require('./human-imitation');

const mean = (xs) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);
const se = (xs) => { const m = mean(xs); return xs.length > 1 ? Math.sqrt(xs.reduce((n, x) => n + (x - m) ** 2, 0) / (xs.length - 1) / xs.length) : NaN; };
const pct = (n, d) => (d ? (n / d * 100).toFixed(1) + '%' : '-');
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
const pm = (xs) => `${mean(xs) >= 0 ? '+' : ''}${f1(mean(xs))} ± ${f1(se(xs))}`;

/** 这一组牌（单张或对子）领出去，others（每家一手牌）都压不住 */
function isSure(cs, others, ti, cfg) {
  const dom = domainOf(cs[0], ti), s = strengthInDomain(cs[0], ti), pair = cs.length === 2;
  const twins = (list, c) => list.some((o) => o !== c && o.suit === c.suit && o.rank === c.rank);
  for (const hand of others) {
    const same = hand.filter((c) => domainOf(c, ti) === dom);
    if (same.length) {
      if (same.some((c) => strengthInDomain(c, ti) > s && (!pair || twins(same, c)))) return false;
    } else if (dom !== 'TRUMP') {
      const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
      if (pair ? trumps.some((c) => twins(trumps, c)) : trumps.length) return false;
    }
  }
  return true;
}

/** 真实牌力（只用于统计）：主牌、大牌、必赢单元、手牌分 */
function truthStrength(hand, others, ti, cfg) {
  const units = handUnits(hand), sure = units.filter((cs) => isSure(cs, others, ti, cfg));
  const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
  return { trumps: trumps.length, big: trumps.filter((c) => strengthInDomain(c, ti) >= 950).length,
    top: trumps.length ? strengthInDomain(trumps.reduce((a, b) => (strengthInDomain(b, ti) > strengthInDomain(a, ti) ? b : a)), ti) : 0,
    units: units.length, sure: sure.length, surePts: sure.reduce((n, cs) => n + pointsOf(cs, cfg), 0),
    handPts: pointsOf(hand, cfg), control: Math.round(controlValue(hand, ti) * 100) / 100 };
}

function bidInfo(state) {
  const bids = (state.bids || []).filter((b) => b.type === 'score_bid');
  return [0, 1, 2, 3].map((seat) => {
    const mine = bids.filter((b) => b.playerIdx === seat);
    return { max: mine.length ? Math.max(...mine.map((b) => b.score)) : 0, first: mine.length ? mine[0].score : 0, n: mine.length };
  });
}

/** 真人当庄模式（庄家座位标成真人 → 闲家走线上的真人当庄模式）或全 AI 对局 */
function withFlags(state, allAI) {
  const st = structuredClone(state);
  st.players.forEach((p, seat) => { p.isHuman = allAI ? false : seat === st.dealerIdx; });
  return st;
}

/** 从某个局面照线上策略打到收局，逐墩记录 */
function playOut(start, seed, dealer, attacker, allAI) {
  let st = withFlags(start, allAI);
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

/** 一段墩日志 → 闲家的得分、领出次数、庄家赢的墩数；另按 horizon 墩一段记前两段和余下各段双方的墩内分（看收益是在哪一段还回去的） */
function windowOf(tricks, dealerIdx, horizon) {
  const seg = (list) => ({ att: list.filter((t) => t.winner !== dealerIdx).reduce((n, t) => n + t.points, 0),
    dealer: list.filter((t) => t.winner === dealerIdx).reduce((n, t) => n + t.points, 0), n: list.length });
  const w = tricks.slice(0, horizon), w2 = tricks.slice(horizon, 2 * horizon), rest = tricks.slice(2 * horizon);
  const s1 = seg(w), s2 = seg(w2), s3 = seg(rest);
  return { attPts: s1.att, attLeads: w.filter((t) => t.leader !== dealerIdx).length, dealerTricks: s1.n - w.filter((t) => t.winner !== dealerIdx).length,
    dealerPts: s1.dealer, seg2: s2, seg3: s3, all: tricks.length };
}

/**
 * 一个「闲家即将领出」的局面的统计：三家闲家的真实牌力和公开估计；三个闲家座位分别从这个局面领出、照线上策略打到收局。
 * real = 录像牌 / 随机牌整局重打时真实对局的逐墩日志（实际领出者的延续不必重打）；录像局面模式没有，三家都模拟。
 */
function leadRecord(deal, snap, attacker, dealerAi, opts, real) {
  const s0 = snap.state, hands = s0.players.map((p) => p.hand), dealerIdx = s0.dealerIdx;
  const ti = s0.trumpInfo, cfg = s0.config, contract = s0.contractScore, idx = snap.trickIdx;
  const bids = bidInfo(s0);
  const dealerPts = s0.completedTricks.filter((t) => t.winnerIdx === dealerIdx).reduce((n, t) => n + t.points, 0)
    + ((s0.penaltyPoints && s0.penaltyPoints.dealer) || 0);
  const truth = {}, pub = {};
  const attackers = [0, 1, 2, 3].filter((s) => s !== dealerIdx);
  attackers.forEach((a) => {
    truth[a] = truthStrength(hands[a], hands.filter((_, i) => i !== a), ti, cfg);
    // S22 的牌权价值口径（庄家压不住的单元数）：对真实庄家手牌算 = 真值
    truth[a].tp = leadUnits(hands[a]).filter((cs) => isSure(cs, [hands[dealerIdx]], ti, cfg)).length;
    // 本家自己能算的：公开知识下的安全兑现分
    const ctx = attacker._buildCtx(s0, a);
    pub[a] = { cash: attacker._cashPlan(s0, a, [], ctx).points };
  });
  const leaderCtx = attacker._buildCtx(s0, snap.seat);
  const mates = attackers.filter((a) => a !== snap.seat).map((a) => ({ seat: a, bid: bids[a].max,
    voids: leaderCtx.knowledge ? leaderCtx.knowledge.voids[a].length : NaN,
    tricksWon: s0.completedTricks.filter((t) => t.winnerIdx === a).length }));
  const lp = attacker._leadPower(s0, snap.seat, leaderCtx);
  const lpv = lp ? { me: lp.me, mates: lp.mates.map((a) => lp.value(a)), dealer: lp.value(dealerIdx) } : null;
  const cf = {};
  if (real) {
    const tail = real.tricks.slice(idx);
    cf[snap.seat] = { dealerEnd: real.dealerEnd, wonFirst: tail[0].winner === snap.seat, dealerWonFirst: tail[0].winner === dealerIdx,
      ...windowOf(tail, dealerIdx, opts.horizon) };
  }
  attackers.filter((a) => !real || a !== snap.seat).forEach((a) => {
    const cfState = withFlags(s0, deal.allAI);
    cfState.turnIdx = a;
    const out = playOut(cfState, deal.scenario ? 2 + a : deal.seed + 1 + a, dealerAi(), attacker, deal.allAI);
    cf[a] = { dealerEnd: out.dealerEnd, wonFirst: out.tricks[0].winner === a, dealerWonFirst: out.tricks[0].winner === dealerIdx,
      ...windowOf(out.tricks, dealerIdx, opts.horizon) };
  });
  return { id: deal.id, trick: idx + 1, h: hands[snap.seat].length, leader: snap.seat, dealerIdx, contract, bids, dealerPts,
    truth, pub, mates, lp: lpv, cf };
}

/** 随机牌或录像牌：整局用现在的 AI 打一遍，取途中闲家领出的局面 */
function playOne(deal, opts) {
  const recorded = !!deal.start, allAI = recorded ? deal.allAI : !!opts.allAI;
  // 选主的 R7 推演一局 20 秒，和这里要看的闲家行为无关，关掉
  const prep = imitationDealer({ product: true, flags: { AI_R7: '0', ...(opts.flags || {}) } });
  const start = recorded ? deal.start : arena.prepare(deal.scenario, prep, prep);
  const dealerIdx = start.dealerIdx;
  // probe 模式：S22 只记录、不出手，对局就是线上策略的对局；挂上它只为调用牌权价值的估计
  const attacker = attachLeadHandoff(new (loadShared(opts.flags || {}))('normal'), { AI_S22: 'probe' });
  const snapshots = [];
  const decide = attacker.decidePlay;
  attacker.decidePlay = function (state, seat, rng) {
    const cards = decide.call(this, state, seat, rng);
    const h = state.players[seat].hand.length;
    if (seat !== dealerIdx && !state.currentTrick && h >= opts.minH && h <= opts.maxH && snapshots.length % opts.stride === 0) {
      snapshots.push({ state: structuredClone(state), seat, trickIdx: state.completedTricks.length });
    }
    return cards;
  };
  const dealerAi = () => imitationDealer({ product: true, flags: opts.flags || {} });
  // 随机牌沿用原来的随机种子（主局 1、反事实 2 + 座位），和最早的数字可比
  const seed = recorded ? deal.seed : 1;
  const played = playOut(start, seed, dealerAi(), attacker, allAI);
  const d = { id: deal.id, seed, allAI, scenario: deal.scenario };
  const records = snapshots.map((snap) => leadRecord(d, snap, attacker, dealerAi, opts, played));
  return { id: deal.id, seed: deal.scenario ? deal.scenario.seed : seed, group: deal.group, dealerIdx, contract: start.contractScore,
    dealerEnd: played.dealerEnd, records };
}

/** 录像局面：局面来自录像里真实走到的地方，三个闲家分别从这里领出、之后模拟。
 * opts.scenarioOnly：只跑「领出的人 0 个、最强队友 ≥2 个」的局面（用户说的那种） */
function playPosition(pos, opts) {
  const attacker = attachLeadHandoff(new (loadShared(opts.flags || {}))('normal'), { AI_S22: 'probe' });
  const dealerAi = () => imitationDealer({ product: true, flags: opts.flags || {} });
  if (opts.scenarioOnly && !isScenario(pos.state, pos.seat)) return null;
  const rec = leadRecord({ id: pos.id, seed: pos.seed, allAI: pos.allAI }, pos, attacker, dealerAi, opts, null);
  return { id: pos.id, seed: pos.seed, group: pos.group, dealerIdx: pos.dealerIdx, contract: pos.contract,
    dealerEnd: rec.cf[pos.seat].dealerEnd, records: [rec] };
}

/** 领出的人没有庄家压不住的单元、某个队友有 ≥2 个（按真实手牌，只用于挑局面） */
function isScenario(state, seat) {
  const ti = state.trumpInfo, cfg = state.config, hands = state.players.map((p) => p.hand);
  const tpOf = (x) => leadUnits(hands[x]).filter((cs) => isSure(cs, [hands[state.dealerIdx]], ti, cfg)).length;
  return tpOf(seat) === 0 && [0, 1, 2, 3].some((x) => x !== state.dealerIdx && x !== seat && tpOf(x) >= 2);
}

/* ----------------------------- 读录像 ----------------------------- */

/** 一局已结算的录像：{ rec, human, dealerIdx, allAI }；打不到出牌阶段或没有真人的不算 */
function settledReplay(dir, f) {
  let rec;
  try { rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { return null; }
  if (!rec.settlement || !rec.initial || !Array.isArray(rec.initial.players) || !Array.isArray(rec.actions)) return null;
  const human = deserializeState(rec.initial).players.findIndex((p) => p.isHuman);
  if (human < 0) return null;
  return { rec, human, dealerIdx: rec.settlement.dealerIdx, allAI: human !== rec.settlement.dealerIdx };
}

/**
 * 照录像把动作重放一遍，每个出牌动作之前调一次 visit(state, action)。录像里真人甩错的牌照原样交给引擎
 * （E102 = 甩牌失败，引擎按规则替换并罚分）；放不进引擎的录像走到哪里算哪里。
 */
function walkRecording(rec, visit) {
  let st = deserializeState(rec.initial);
  for (const a of rec.actions) {
    if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
    if (st.phase === 'PLAYING' && a.type === 'PLAY') {
      const cards = (a.cards || []).map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id));
      if (!cards.length || !cards.every(Boolean)) break;
      const v = validatePlay(st, a.playerIdx, cards);
      if (!(v.ok || v.errorCode === 'E102')) break;
      if (visit(st, a, v.ok) === false) break;
      st = transition(st, { type: 'PLAY', playerIdx: a.playerIdx, cards });
    } else if (a.cards) {
      const cards = (a.cards || []).map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id));
      if (!cards.every(Boolean)) break;
      st = transition(st, { ...a, cards });
    } else st = transition(st, a);
  }
  return st;
}

const groupOf = (dir, allAI) => `${path.basename(path.resolve(dir)) === 'holdout' ? '样本外' : '快照'}·${allAI ? '真人当闲家' : '真人当庄'}`;

/** 录像牌里能打到出牌阶段的牌：真人当庄的 → 真人当庄模式；真人当闲家的 → 真人座位换成 AI（全 AI 对局）。合同、主牌、埋牌照录像 */
function recordedDeals(dirs) {
  const cal = require('./human-style-calibrate');
  const out = [];
  dirs.forEach((dir) => {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
      const s = settledReplay(dir, f);
      if (!s) continue;
      const states = cal.toStates(s.rec);
      if (!states) continue;
      out.push({ id: `${path.basename(dir) === 'holdout' ? 'holdout-' : ''}${f}`, start: states.start, allAI: s.allAI,
        seed: 3000 + out.length, group: groupOf(dir, s.allAI) });
    }
  });
  return out;
}

/**
 * 录像里真实走到的闲家出牌局面（出牌之前的状态，真人的座位按「换成 AI」处理）。
 * opts.leadsOnly 只取领出；minH / maxH 限手牌数；stride 每几个取 1 个。
 */
function recordedPositions(dirs, opts = {}) {
  const out = [];
  dirs.forEach((dir) => {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
      const s = settledReplay(dir, f);
      if (!s) continue;
      let taken = 0;
      walkRecording(s.rec, (st, a) => {
        if (a.playerIdx === s.dealerIdx) return;
        if ((opts.leadsOnly && st.currentTrick) || (opts.followsOnly && !st.currentTrick)) return;
        const h = st.players[a.playerIdx].hand.length;
        if (h < (opts.minH || 0) || h > (opts.maxH || 99)) return;
        if (taken++ % (opts.stride || 1)) return;
        out.push({ id: `${path.basename(dir) === 'holdout' ? 'holdout-' : ''}${f}`, state: withFlags(st, s.allAI), seat: a.playerIdx,
          trickIdx: st.completedTricks.length, lead: !st.currentTrick, dealerIdx: st.dealerIdx, contract: st.contractScore,
          allAI: s.allAI, seed: 3000 + out.length, group: groupOf(dir, s.allAI) });
      });
    }
  });
  return out;
}

/**
 * 录像里真人当闲家时的每个跟牌（不是领出）：队友在不在压、这一墩庄家夺不夺不走、真人能不能赢、实际赢没赢、带了几分，
 * 以及真人和在压队友手里各自的必赢单元数（录像里各家手牌是已知的）。只用来看真人怎么打，不是策略能读到的信息。
 */
function humanDuckRows(dirs) {
  const ai = new (loadShared({}))('normal');
  const rows = [];
  dirs.forEach((dir) => {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
      const s = settledReplay(dir, f);
      if (!s || !s.allAI) continue; // 只看真人当闲家的牌
      const mine = [];
      const st = walkRecording(s.rec, (st, a, ok) => {
        if (a.playerIdx !== s.human || !ok || !st.currentTrick || !st.currentTrick.plays.length) return;
        const trick = st.currentTrick;
        if (trick.plays.some((p) => p.playerIdx === s.human)) return;
        mine.push(duckRow(st, s.human, a.cards.map((id) => st.players[s.human].hand.find((c) => c.id === id)), ai));
      });
      // 让牌之后下一墩谁赢、闲家得几分（录像里实际发生的）
      for (const r of mine) {
        const next = st.completedTricks[r.trickIdx + 1];
        r.nextWin = next ? (next.winnerIdx === r.dealerIdx ? '庄' : '闲') : null;
        r.nextPts = next && next.winnerIdx !== r.dealerIdx ? next.points : 0;
        r.set = groupOf(dir, s.allAI).split('·')[0];
      }
      rows.push(...mine);
    }
  });
  return rows;
}

function duckRow(st, human, cards, ai) {
  const ti = st.trumpInfo, cfg = st.config, trick = st.currentTrick, dealerIdx = st.dealerIdx;
  const cur = ai._currentWinnerPlay(st, trick, ti, cfg);
  const win = legalMoves(st, human).filter((cs) => ai._wouldWin(st, trick, human, cs, parseCombo(cs, ti, cfg)));
  const playedWin = win.some((cs) => cs.length === cards.length && cs.every((c) => cards.includes(c)));
  const ctx = ai._buildCtx(st, human);
  const dealerOut = trick.plays.some((p) => p.playerIdx === dealerIdx);
  const locked = dealerOut || !!(ctx.knowledge && ctx.knowledge.consistent && cur
    && !ai._dealerCanBeat(cur.combo || parseCombo(cur.cards, ti, cfg), ctx));
  const hands = st.players.map((p) => p.hand);
  const sureOf = (seat) => leadUnits(hands[seat]).filter((cs) => isSure(cs, [hands[dealerIdx]], ti, cfg)).length;
  return { trickIdx: st.completedTricks.length, dealerIdx,
    mateWinning: !!cur && cur.playerIdx !== dealerIdx && cur.playerIdx !== human, last: trick.plays.length === 3,
    locked, canWin: win.length > 0, playedWin, pts: pointsOf(cards, cfg),
    trickPts: trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0),
    mine: sureOf(human), mate: cur ? sureOf(cur.playerIdx) : 0, h: hands[human].length };
}

/** 真人让牌的统计：队友在压、庄家夺不走的墩里，真人能赢时赢不赢 */
function duckReport(rows) {
  const pct0 = (n, d) => (d ? (n / d * 100).toFixed(0) + '%' : '-');
  const avg = (xs) => (xs.length ? (xs.reduce((n, x) => n + x, 0) / xs.length).toFixed(1) : '-');
  const base = rows.filter((r) => r.mateWinning && r.locked && r.canWin);
  const out = [`${rows.length} 个真人当闲家的跟牌；其中队友在压、庄家夺不走、真人能赢的 ${base.length} 个（快照 ${base.filter((r) => r.set === '快照').length}、样本外 ${base.filter((r) => r.set === '样本外').length}）`];
  const line = (label, l) => {
    const duck = l.filter((r) => !r.playedWin), took = l.filter((r) => r.playedWin);
    out.push(`   ${label}（${l.length}）：真人让牌 ${pct0(duck.length, l.length)}｜让牌时不带分 ${pct0(duck.filter((r) => r.pts === 0).length, duck.length)}｜让牌后下一墩闲家赢 ${pct0(duck.filter((r) => r.nextWin === '闲').length, duck.length)}、得 ${avg(duck.map((r) => r.nextPts))} 分；去赢后下一墩闲家赢 ${pct0(took.filter((r) => r.nextWin === '闲').length, took.length)}、得 ${avg(took.map((r) => r.nextPts))} 分`);
  };
  line('全部', base);
  for (const last of [false, true]) line(last ? '真人 是末家' : '真人 不是末家', base.filter((r) => r.last === last));
  for (const [lo, hi, name] of [[0, 0, '真人必赢 0 个'], [1, 1, '真人必赢 1 个'], [2, 99, '真人必赢 ≥2 个']]) line(name, base.filter((r) => r.mine >= lo && r.mine <= hi));
  for (const [lo, hi, name] of [[0, 1, '在压的队友必赢 ≤1 个'], [2, 99, '在压的队友必赢 ≥2 个']]) line(name, base.filter((r) => r.mate >= lo && r.mate <= hi));
  line('真人必赢 0、队友必赢 ≥2', base.filter((r) => r.mine === 0 && r.mate >= 2));
  line('墩内 ≥10 分', base.filter((r) => r.trickPts >= 10));
  return out.join('\n');
}

/**
 * 录像里闲家领出的每一墩（真人当庄的牌三家闲家都是 AI；真人当闲家的牌里真人领的和两个 AI 领的分开看）：
 * 领出者真实的牌权价值（庄家压不住的单元数）、必赢单元、领的是什么、这一墩实际谁赢、下一墩谁赢。
 */
function leadRows(dirs) {
  const rows = [];
  dirs.forEach((dir) => {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
      const s = settledReplay(dir, f);
      if (!s) continue;
      const mine = [];
      const st = walkRecording(s.rec, (st, a, ok) => {
        if (st.currentTrick || a.playerIdx === s.dealerIdx) return;
        const ti = st.trumpInfo, cfg = st.config, hands = st.players.map((p) => p.hand), seat = a.playerIdx;
        const tpOf = (x) => leadUnits(hands[x]).filter((cs) => isSure(cs, [hands[s.dealerIdx]], ti, cfg)).length;
        const t = truthStrength(hands[seat], hands.filter((_, i) => i !== seat), ti, cfg);
        const cards = a.cards.map((id) => st.players[seat].hand.find((c) => c.id === id));
        const co = parseCombo(cards, ti, cfg), dom = co ? domainOf(cards[0], ti) : null;
        // 领进的是不是某个队友「庄家压不住」的那门牌（他出这门就稳赢这一墩）；接牌的是 AI 队友还是真人队友
        const catcherSeats = co ? [0, 1, 2, 3].filter((x) => x !== s.dealerIdx && x !== seat
          && leadUnits(hands[x]).some((cs) => domainOf(cs[0], ti) === dom && isSure(cs, [hands[s.dealerIdx]], ti, cfg))) : [];
        mine.push({ trickIdx: st.completedTricks.length, leader: seat, who: seat === s.human ? '真人' : 'AI', legal: ok,
          intoAI: catcherSeats.some((x) => x !== s.human), intoHuman: catcherSeats.includes(s.human), intoStrong: catcherSeats.length > 0,
          type: co ? (co.isTrump ? '主' : '副') + '·' + co.type : '甩牌', tp: tpOf(seat), sure: t.sure, handPts: t.handPts,
          bestMateTp: Math.max(...[0, 1, 2, 3].filter((x) => x !== s.dealerIdx && x !== seat).map(tpOf)), h: hands[seat].length,
          set: groupOf(dir, s.allAI).split('·')[0] });
      });
      for (const r of mine) {
        const t = st.completedTricks[r.trickIdx], next = st.completedTricks[r.trickIdx + 1];
        r.won = !t ? null : t.winnerIdx === s.dealerIdx ? '庄' : t.winnerIdx === r.leader ? '己' : '友';
        r.pts = t && t.winnerIdx !== s.dealerIdx ? t.points : 0;
        r.nextWon = !next ? null : next.winnerIdx !== s.dealerIdx;
        r.nextPts = next && next.winnerIdx !== s.dealerIdx ? next.points : 0;
        // 从这一墩到收局闲家一共得了几分、这局闲家赢没赢（录像里的实际结果）
        const rest = st.completedTricks.slice(r.trickIdx);
        r.restPts = rest.filter((t) => t.winnerIdx !== s.dealerIdx).reduce((n, t) => n + t.points, 0);
        r.restN = rest.length;
        r.recWin = s.rec.settlement.dealerPoints < s.rec.settlement.contractScore;
      }
      rows.push(...mine);
    }
  });
  return rows;
}

/** 录像里闲家领出的墩：按领出者的真实牌力，这一墩实际谁赢 */
function leadReport(rows) {
  const out = [];
  for (const who of ['真人', 'AI']) {
    const W = rows.filter((r) => r.who === who);
    if (!W.length) continue;
    out.push(`领出者是${who}：${W.length} 墩（快照 ${W.filter((r) => r.set === '快照').length}、样本外 ${W.filter((r) => r.set === '样本外').length}）`);
    const show = (label, l) => {
      if (!l.length) return;
      const types = new Map();
      l.forEach((r) => types.set(r.type, (types.get(r.type) || 0) + 1));
      out.push(`   ${label}（${l.length}）：领 ${[...types.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => `${k} ${pct(n, l.length)}`).join(' / ')}｜这一墩 己赢 ${pct(l.filter((r) => r.won === '己').length, l.length)} 友赢 ${pct(l.filter((r) => r.won === '友').length, l.length)} 庄赢 ${pct(l.filter((r) => r.won === '庄').length, l.length)}，闲家得 ${f1(mean(l.map((r) => r.pts)))} 分｜下一墩闲家赢 ${pct(l.filter((r) => r.nextWon).length, l.filter((r) => r.nextWon !== null).length)}、得 ${f1(mean(l.filter((r) => r.nextWon !== null).map((r) => r.nextPts)))} 分`);
    };
    const line = show;
    // 之后到收局闲家实际得了多少分、这局赢没赢
    const rest = (label, l) => {
      if (!l.length) return;
      out.push(`      ${label}：从这一墩到收局闲家得 ${f1(mean(l.map((r) => r.restPts)))} 分（余 ${f1(mean(l.map((r) => r.restN)))} 墩），这局闲家胜 ${pct(l.filter((r) => r.recWin).length, l.length)}`);
    };
    for (const [label0, pred0] of [['领出者牌权价值 0 个', (r) => r.tp === 0], ['领出者牌权价值 ≥1 个', (r) => r.tp >= 1]]) {
      const B = W.filter(pred0);
      line(`${label0}·领进了某个队友压不住的那门`, B.filter((r) => r.intoStrong));
      line(`${label0}·没领进队友压不住的那门`, B.filter((r) => !r.intoStrong));
      if (pred0({ tp: 0 })) out.push('      以上两行之后到收局的实际结果：');
      rest(`${label0}·领进了 AI 队友压不住的那门`, B.filter((r) => r.intoAI));
      rest(`${label0}·领进了真人队友压不住的那门`, B.filter((r) => r.intoHuman));
      rest(`${label0}·没领进队友压不住的那门`, B.filter((r) => !r.intoStrong));
    }
    // 接牌的是 AI 还是真人：领进他压不住的那门之后，他实际接住了没有
    for (const [label0, pred0] of [['领进 AI 队友压不住的那门', (r) => r.intoAI], ['领进真人队友压不住的那门', (r) => r.intoHuman]]) {
      const B = W.filter(pred0);
      if (B.length) out.push(`   ${label0}（${B.length}）：这一墩友赢 ${pct(B.filter((r) => r.won === '友').length, B.length)} 己赢 ${pct(B.filter((r) => r.won === '己').length, B.length)} 庄赢 ${pct(B.filter((r) => r.won === '庄').length, B.length)}｜下一墩闲家赢 ${pct(B.filter((r) => r.nextWon).length, B.filter((r) => r.nextWon !== null).length)}、得 ${f1(mean(B.filter((r) => r.nextWon !== null).map((r) => r.nextPts)))} 分`);
    }
    for (const [lo, hi, name] of [[0, 0, '牌权价值 0 个（庄家压不住的单元）'], [1, 1, '牌权价值 1 个'], [2, 2, '牌权价值 2 个'], [3, 99, '牌权价值 ≥3 个']]) {
      line(name, W.filter((r) => r.tp >= lo && r.tp <= hi));
    }
    line('自己 0 个、最强队友 ≥2 个', W.filter((r) => r.tp === 0 && r.bestMateTp >= 2));
    line('自己 0 个、最强队友 ≤1 个', W.filter((r) => r.tp === 0 && r.bestMateTp <= 1));
    line('自己 ≥3 个、最强队友比自己少 ≥2 个', W.filter((r) => r.tp >= 3 && r.tp - r.bestMateTp >= 2));
    line('手牌分 ≥25', W.filter((r) => r.handPts >= 25));
    line('手牌分 ≤5', W.filter((r) => r.handPts <= 5));
  }
  return out.join('\n');
}

/* ----------------------------- 分析 ----------------------------- */

function report(games, horizon, unit) {
  // 录像牌按批分开看（快照 / 样本外 × 真人当庄 / 真人当闲家）；随机牌只有一批
  const byGroup = [...new Set(games.map((g) => g.group || '随机牌'))];
  return byGroup.map((group) => reportGroup(games.filter((g) => (g.group || '随机牌') === group), horizon, unit || '局')
    .split('\n').map((l, i) => (i ? '  ' : '') + l).join('\n')).join('\n\n');
}

function reportGroup(games, horizon, unit) {
  const R = games.flatMap((g) => g.records);
  const out = [];
  const atk = (r) => Object.keys(r.cf).map(Number);
  const matesOf = (r) => atk(r).filter((s) => s !== r.leader);
  // 换 a 领出：庄家终局分变化（负 = 对闲家更好），和 tools/handoff-eval.js 同一个约定
  const gain = (r, a) => r.cf[a].dealerEnd - r.cf[r.leader].dealerEnd;
  const best = (r, cands, key) => cands.reduce((b, a) => (key(r, a) > key(r, b) ? a : b), cands[0]);
  const tp = (r, a) => r.truth[a].tp; // 牌权价值的真值：庄家压不住的单元数
  const surePts = (r, a) => r.truth[a].sure * 100 + r.truth[a].surePts;
  const line = (label, rows, pick) => {
    if (!rows.length) return;
    const d = rows.map((r) => gain(r, pick(r)));
    const won = rows.filter((r) => r.cf[pick(r)].wonFirst).length;
    out.push(`   ${label}（${rows.length}）：${pm(d)}｜换过去之后这一墩他赢回 ${pct(won, rows.length)}`);
  };
  out.push(`${games.length} ${unit}、${R.length} 个闲家领出局面（手牌 ${f1(mean(R.map((r) => r.h)))} 张上下；庄家此刻 ${f1(mean(R.map((r) => r.dealerPts)))} 分）`);
  // 1. 牌权落在谁手里，差别有多大
  const spread = R.map((r) => Math.max(...atk(r).map((a) => r.cf[a].dealerEnd)) - Math.min(...atk(r).map((a) => r.cf[a].dealerEnd)));
  out.push(`1. 同一局面换闲家领出、打到收局：庄家终局分最大差 场均 ${f1(mean(spread))}，差 ≥10 分 ${pct(spread.filter((x) => x >= 10).length, spread.length)}、≥20 分 ${pct(spread.filter((x) => x >= 20).length, spread.length)}`);
  out.push(`   实际领出者就是「真实必赢单元最多」那家的 ${pct(R.filter((r) => best(r, atk(r), surePts) === r.leader).length, R.length)}；按叫分最高选 ${pct(R.filter((r) => best(r, atk(r), (x, a) => x.bids[a].max) === r.leader).length, R.length)}`);
  // 2. 让牌的收益上限：零成本、上帝视角
  out.push('2. 让牌的收益上限（零成本、上帝视角）：把领出权直接交给「真实最强」的队友，庄家终局分变化（负 = 对闲家更好）');
  const bestMateTp = (r) => best(r, matesOf(r), tp);
  line('交给牌权价值（庄家压不住的单元）最高的队友·全部局面', R, bestMateTp);
  for (const [lo, hi, name] of [[0, 0, '领出者牌权价值 0 个'], [1, 1, '领出者牌权价值 1 个'], [2, 2, '领出者牌权价值 2 个'], [3, 99, '领出者牌权价值 ≥3 个']]) {
    line(name, R.filter((r) => r.truth[r.leader].tp >= lo && r.truth[r.leader].tp <= hi), bestMateTp);
  }
  for (const [lo, hi, name] of [[0, 1, '最强队友只比领出者多 ≤1 个'], [2, 2, '最强队友比领出者多 2 个'], [3, 99, '最强队友比领出者多 ≥3 个']]) {
    line(name, R.filter((r) => { const g = tp(r, bestMateTp(r)) - tp(r, r.leader); return g >= lo && g <= hi; }), bestMateTp);
  }
  line('领出者 0 个、最强队友 ≥2 个', R.filter((r) => r.truth[r.leader].tp === 0 && tp(r, bestMateTp(r)) >= 2), bestMateTp);
  line('领出者 0 个、最强队友 ≤1 个', R.filter((r) => r.truth[r.leader].tp === 0 && tp(r, bestMateTp(r)) <= 1), bestMateTp);
  line('交给「必赢单元最多」的队友·全部局面', R, (r) => best(r, matesOf(r), surePts));
  line('交给主牌最多的队友·全部局面', R, (r) => best(r, matesOf(r), (x, a) => x.truth[a].trumps * 100 + x.truth[a].handPts));
  // 3. 领出者的真实牌力 → 这一墩牌权的产出
  const buckets = (xs, fn, label) => {
    const m = new Map();
    xs.forEach((x) => { const k = fn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); });
    [...m.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]))).forEach(([k, list]) => out.push(`   ${label} ${k}（${list.length}）：自己赢回这墩 ${pct(list.filter((x) => x.cf[x.leader].wonFirst).length, list.length)} | 后 ${horizon} 墩闲家得 ${f1(mean(list.map((x) => x.cf[x.leader].attPts)))} 分、庄家赢 ${f1(mean(list.map((x) => x.cf[x.leader].dealerTricks)))} 墩 | 庄终局 ${f1(mean(list.map((x) => x.cf[x.leader].dealerEnd)))}`));
  };
  out.push(`3. 按实际领出者的真实牌力（模拟里他领出去的结果）：`);
  buckets(R, (r) => `牌权价值 ${Math.min(3, r.truth[r.leader].tp)} 个`, '  ');
  buckets(R, (r) => `必赢 ${Math.min(3, r.truth[r.leader].sure)} 单元`, '  ');
  // 4. 叫分能不能预测牌力
  const seats = R.flatMap((r) => atk(r).map((a) => ({ r, a })));
  out.push(`4. 闲家的叫分 → 他此刻的真实牌力（同一局面三家内部比较）：`);
  [0, 90, 100, 110, 130].forEach((lo, i, arr) => {
    const hi = arr[i + 1] || 999;
    const list = seats.filter(({ r, a }) => r.bids[a].max >= lo && r.bids[a].max < hi);
    if (!list.length) return;
    const rank = list.map(({ r, a }) => atk(r).filter((o) => surePts(r, o) > surePts(r, a)).length);
    out.push(`   叫分 ${lo}${hi === 999 ? '+' : '~' + (hi - 1)}（${list.length} 席次）：真实牌力排三家第 ${['一', '二', '三'].map((_, k) => pct(rank.filter((x) => x === k).length, rank.length)).join('/')} | 主牌均 ${f1(mean(list.map(({ r, a }) => r.truth[a].trumps)))} 张、大牌 ${f1(mean(list.map(({ r, a }) => r.truth[a].big)))} 张、必赢 ${f1(mean(list.map(({ r, a }) => r.truth[a].sure)))} 单元`);
  });
  // 5. 公开估计的牌权价值：准不准、按估计让牌值不值
  const both = R.filter((r) => r.lp);
  if (both.length) {
    const est = (r, a) => (a === r.leader ? r.lp.me : r.lp.mates[matesOf(r).indexOf(a)]);
    const pairs = both.flatMap((r) => atk(r).map((a) => [est(r, a), tp(r, a)]));
    const xs = pairs.map((p) => p[0]), ys = pairs.map((p) => p[1]);
    const mx = mean(xs), my = mean(ys);
    const corr = pairs.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / Math.sqrt(pairs.reduce((s, p) => s + (p[0] - mx) ** 2, 0) * pairs.reduce((s, p) => s + (p[1] - my) ** 2, 0));
    out.push(`5. 公开估计的牌权价值（${both.length} 个局面有估计）：和真值的相关 ${corr.toFixed(2)}，估计均 ${f1(mean(xs))}、真值均 ${f1(mean(ys))}`);
    const bestEst = (r) => best(r, matesOf(r), (x, a) => est(x, a));
    const rows = both.map((r) => ({ r, a: bestEst(r), dEst: est(r, bestEst(r)) - r.lp.me }));
    out.push(`   同局面换「公开估计最高」的队友领出（${rows.length} 对）：全部 ${pm(rows.map((x) => gain(x.r, x.a)))}`);
    for (const [lo, hi] of [[-99, -1], [-1, 0.5], [0.5, 1.5], [1.5, 2.5], [2.5, 99]]) {
      const s = rows.filter((x) => x.dEst >= lo && x.dEst < hi);
      if (s.length) out.push(`     估计比领出者高 ${lo === -99 ? '<1' : lo + '~' + hi}（${s.length}）：${pm(s.map((x) => gain(x.r, x.a)))}｜这一墩队友赢回 ${pct(s.filter((x) => x.r.cf[x.a].wonFirst).length, s.length)}`);
    }
    // 估计的差距和真实的差距对不上的那部分，是让牌亏在哪
    const rows2 = both.map((r) => ({ r, a: bestEst(r), dEst: est(r, bestEst(r)) - r.lp.me, dTrue: tp(r, bestEst(r)) - tp(r, r.leader) }));
    for (const [label, pred] of [['估计高 ≥2.5、真的也高 ≥2', (x) => x.dEst >= 2.5 && x.dTrue >= 2], ['估计高 ≥2.5、其实没那么强', (x) => x.dEst >= 2.5 && x.dTrue < 2]]) {
      const s = rows2.filter(pred);
      if (s.length) out.push(`     ${label}（${s.length}）：${pm(s.map((x) => gain(x.r, x.a)))}`);
    }
  }
  return out.join('\n');
}

if (!isMainThread && workerData && workerData.task === 'lead-probe') {
  parentPort.postMessage((workerData.positions ? workerData.jobs.map((p) => playPosition(p, workerData.opts))
    : workerData.jobs.map((d) => playOne(d, workerData.opts))).filter(Boolean));
} else if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const replayDirs = args.map((x, i) => (x === '--replay-dir' ? args[i + 1] : null)).filter(Boolean).map((d) => path.resolve(d));
  if (args.includes('--analyze')) {
    const dump = JSON.parse(fs.readFileSync(path.resolve(args[args.indexOf('--analyze') + 1]), 'utf8'));
    console.log(report(dump.games, dump.horizon, dump.unit));
  } else if (args.includes('--human-duck')) {
    console.log(duckReport(humanDuckRows(replayDirs)));
  } else if (args.includes('--human-leads')) {
    console.log(leadReport(leadRows(replayDirs)));
  } else {
    const flags = {};
    String(get('--flags', '')).split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
      const j = kv.indexOf('='); if (j > 0) flags[kv.slice(0, j)] = kv.slice(j + 1);
    });
    // 产品里 2026-12-21 起有 S22（缺省开）：这里的「线上」指不带它的那条线，要量带 S22 的线上就显式给 --flags AI_S22=1
    if (flags.AI_S22 === undefined) flags.AI_S22 = '0';
    const count = Number(get('--count', 300)), seedStart = Number(get('--seed-start', 600001)), workers = Number(get('--workers', 14));
    const opts = { allAI: args.includes('--all-ai'), flags, minH: Number(get('--min-h', 8)), maxH: Number(get('--max-h', 22)),
      stride: Number(get('--stride', 2)), horizon: Number(get('--horizon', 4)), scenarioOnly: args.includes('--scenario-only') };
    const positions = replayDirs.length && args.includes('--positions');
    const jobs = positions ? recordedPositions(replayDirs, { leadsOnly: true, minH: opts.minH, maxH: opts.maxH, stride: opts.stride })
      : replayDirs.length ? recordedDeals(replayDirs) : arena.scenarios(count, seedStart).map((sc) => ({ scenario: sc }));
    const chunks = Array.from({ length: Math.min(workers, jobs.length) }, () => []);
    jobs.forEach((sc, i) => chunks[i % chunks.length].push(sc));
    const t0 = Date.now();
    Promise.all(chunks.map((part) => new Promise((resolve, reject) => {
      const w = new Worker(__filename, { workerData: { task: 'lead-probe', jobs: part, opts, positions } });
      w.on('message', resolve);
      w.on('error', reject);
    }))).then((parts) => {
      const games = parts.flat();
      const src = replayDirs.length ? `录像牌 ${replayDirs.map((d) => path.basename(d)).join(' + ')}` : opts.allAI ? '全 AI 对局' : '真人当庄模式';
      console.log(`${src}${positions ? '·录像局面' : ''}；开关 ${JSON.stringify(flags)}；${positions ? games.length + ' 个局面' : games.length + ' 局，庄家场均 ' + f1(mean(games.map((g) => g.dealerEnd))) + ' | 成庄 ' + games.filter((g) => g.dealerEnd >= g.contract).length + ' | 闲家胜 ' + games.filter((g) => g.dealerEnd < g.contract).length}；耗时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
      console.log(report(games, opts.horizon, positions ? '个局面' : '局'));
      if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify({ horizon: opts.horizon, unit: positions ? '个局面' : '局', opts, games }));
    }).catch((e) => { console.error(e); process.exitCode = 1; });
  }
}

module.exports = { isSure, truthStrength, bidInfo, playOne, report, withFlags, recordedDeals, recordedPositions, humanDuckRows, duckReport, leadRows, leadReport };
