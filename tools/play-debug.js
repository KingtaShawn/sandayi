/**
 * tools/play-debug.js —— 回放某局到指定动作，审计 AI 当时的候选打分与各阶段改选。
 *
 *   node tools/play-debug.js ai <gid> [step]      # step=日志中 PLAY 动作序号（缺省=当前待决/最后一次 AI 决策）
 *   node/tools 路径同 human-play：node tools/play-debug.js ai 1 6
 *   node tools/play-debug.js at <gid> <step>      # 只打印该决策点的局面（含全部手牌）
 *
 * 只读：不修改会话存档。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createInitialState, serializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { GreedyStrategy } = require('../miniprogram/ai/strategy-greedy');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { domainOf, pointsOf, parseCombo } = require('../miniprogram/engine/combo');
const { createRng } = require('../miniprogram/utils/random');
const H = require('./human-play');

const DIR = path.join(os.tmpdir(), 'sdy-human-play');
const SEATS = [0, 1, 2, 3];

function session(dir = DIR) { return JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')); }

/** 重放到日志第 step 个 PLAY 动作执行之前；返回 {st, action} */
function replayTo(g, step, useShared = true) {
  const cfg = H.cfg;
  const rng = createRng(g.seed);
  const first = rng.int(4);
  let st = createInitialState(cfg, null, rng, { dealerIdx: first });
  let cur = null;
  let n = -1;
  for (const a of g.log) {
    if (a.type === 'DEAL') { cur = transition(cur || st, { type: 'DEAL', rng }); continue; }
    const base = cur || st;
    if (a.type === 'PLAY') {
      n++;
      if (n === step) return { st: base, action: a };
    }
    cur = applyAction(base, a);
  }
  if (step === undefined || step === null || step < 0) return { st: cur, action: null };
  return null;
}

function applyAction(st, a) {
  const find = (ids) => ids.map((id) => {
    for (const p of st.players) { const c = p.hand.find((x) => x.id === id); if (c) return c; }
    throw Error(`找不到牌 ${id}`);
  });
  if (a.type === 'SCORE_BID') return transition(st, { type: 'SCORE_BID', playerIdx: a.playerIdx, score: a.score, ts: 0 });
  if (a.type === 'PASS_BID') return transition(st, { type: 'PASS_BID', playerIdx: a.playerIdx, ts: 0 });
  if (a.type === 'CHOOSE_TRUMP') return transition(st, { type: 'CHOOSE_TRUMP', playerIdx: a.playerIdx, suit: a.suit, ts: 0 });
  if (a.type === 'BURY') return transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: find(a.cards), ts: 0 });
  if (a.type === 'PLAY') return transition(st, { type: 'PLAY', playerIdx: a.playerIdx, cards: find(a.cards), ts: 0 });
  throw Error(`未知动作 ${a.type}`);
}

function handLine(st, seat) {
  const ti = st.trumpInfo;
  return H.handLine(st.players[seat].hand, ti);
}

function dumpState(st, me = 0) {
  const dealer = st.sanDaYiTeams ? st.sanDaYiTeams.dealer : st.dealerIdx;
  const L = [`庄=${H.SEAT_NAME[dealer]} 合同${st.contractScore} 主${H.SYM[st.trumpInfo.trumpSuit]} 轮到=${H.SEAT_NAME[st.turnIdx]} 第${st.completedTricks.length + 1}墩`];
  SEATS.forEach((s) => L.push(`  ${H.SEAT_NAME[s]}(${s === dealer ? '庄' : '闲'},${st.players[s].hand.length}): ${handLine(st, s)}`));
  L.push('  底牌: ' + H.handLine(st.bottomCards, st.trumpInfo));
  st.completedTricks.slice(-3).forEach((t, i, arr) => L.push(`  #${st.completedTricks.length - arr.length + i + 1} ` + trickText(st, t)));
  if (st.currentTrick) L.push(`  本墩: ` + trickText(st, st.currentTrick));
  let dp = 0, ap = 0;
  st.completedTricks.forEach((t) => { if (t.winnerIdx === dealer) dp += t.points; else ap += t.points; });
  L.push(`  分: 庄${dp} 闲${ap}`);
  void me;
  return L.join('\n');
}

function trickText(st, t) {
  const dealer = st.sanDaYiTeams ? st.sanDaYiTeams.dealer : st.dealerIdx;
  return t.plays.map((p) => `${H.SEAT_NAME[p.playerIdx]}${p.playerIdx === dealer ? '(庄)' : ''}→${p.cards.map(H.cardStr).join('')}`).join(' ')
    + (t.winnerIdx !== null && t.winnerIdx !== undefined ? ` ⇒ ${H.SEAT_NAME[t.winnerIdx]}${t.winnerIdx === dealer ? '(庄)' : ''} +${t.points}` : '');
}

const STAGES = ['_switchAfterFreeDiscard', '_solveEndgame', '_solvePIMC', '_chooseTeamFollow', '_solveEarlyPlan',
  '_chooseRuffProtection', '_chooseThrowSupport', '_cashBeforePair', '_finalizeAttackerPlay'];

function analyze(g, step, opts = {}) {
  const r = replayTo(g, step);
  if (!r) throw Error(`没有第 ${step} 个 PLAY 动作`);
  return analyzeState(r.st, r.action.playerIdx, r.action.cards, opts);
}

/** 回放 100 局脚本赛（%TEMP%\sdy-100-audit.json）的某局到第 trickNo 墩第 pi 手之前 */
function replayAuditTo(g, trickNo, pi) {
  const RC = require('./regret-critic');
  let hit = null;
  RC.replayGame(g, (st, tr, idx, pl) => {
    if (!hit && tr.no === trickNo && idx === pi) hit = { st, seat: pl.seat, ids: pl.cards };
  });
  return hit;
}

function analyzeState(st, seat, ids, opts = {}) {
  const useShared = opts.greedy ? false : true;
  const Proto = useShared ? Object.getPrototypeOf(new SharedAttackStrategy('normal')) : GreedyStrategy.prototype;
  const ai = useShared ? new SharedAttackStrategy('normal') : new GreedyStrategy('normal');
  const dealer = st.sanDaYiTeams ? st.sanDaYiTeams.dealer : st.dealerIdx;
  const out = [dumpState(st)];
  out.push(`  >> 实战 ${H.SEAT_NAME[seat]}(${seat === dealer ? '庄' : '闲'}) 出 ${ids.map((id) => H.cardStr(cardOf(st, seat, id))).join(' ')}`);
  const ctx = ai._buildCtx(st, seat);
  const view = ai._playView(st, seat, ctx);
  const cands = legalMoves(view, seat);
  const isLead = !st.currentTrick || st.currentTrick.plays.length === 0;
  const scoreFn = isLead ? '_scoreLead' : '_scoreFollow';
  const scored = cands.map((cs) => ({ cs, s: ai[scoreFn](st, seat, cs, ctx) }))
    .sort((a, b) => b.s - a.s);
  out.push(`  >> ${useShared ? 'SharedAttack' : 'Greedy'} 候选 ${scoreFn} 排名（前 12）：`);
  scored.slice(0, 12).forEach((e, i) => {
    const co = parseCombo(e.cs, st.trumpInfo, st.config) || { type: "混" };
    out.push(`     ${String(i + 1).padStart(2)}. ${e.cs.map(H.cardStr).join('').padEnd(14)} ${co.type.padEnd(7)} 分${String(pointsOf(e.cs, st.config)).padStart(2)}  score=${e.s.toFixed(2)}`);
  });
  // 各阶段改选追踪
  const changes = [];
  STAGES.forEach((name) => {
    const orig = Proto[name];
    if (!orig || Proto[name].__wrapped) return;
    const w = function (...args) {
      const res = orig.apply(this, args);
      const before = args[args.length - 1];
      if (changes.length < 200) changes.push({ stage: name, before, after: res });
      return res;
    };
    w.__wrapped = true;
    Proto[name] = w;
  });
  let pick, err = null;
  try { pick = ai.decidePlay(st, seat, null); } catch (e) { err = e; }
  STAGES.forEach((name) => { if (Proto[name].__wrapped) delete Proto[name]; });
  if (err) out.push('  !! decidePlay 异常: ' + err.stack.split('\n').slice(0, 3).join(' | '));
  if (pick) {
    const key = (cs) => cs.map((c) => c.id).sort().join(',');
    const same = (a, b) => key(a) === key(b);
    out.push(`  >> 贪心首选 ${scored[0].cs.map(H.cardStr).join('')} → 最终 ${pick.map(H.cardStr).join('')}${same(pick, ids.map((id) => cardOf(st, seat, id))) ? '（与实战一致）' : '（与实战不同！）'}`);
    let prev = scored[0].cs;
    const seen = new Set();
    for (const c of changes) {
      if (c.after === null || c.after === undefined || same(c.before, c.after) || same(prev, c.after)) continue;
      if (seen.has(c.stage + key(c.after))) continue;
      seen.add(c.stage + key(c.after));
      out.push(`     阶段 ${c.stage}: ${c.before.map(H.cardStr).join('')} → ${c.after.map(H.cardStr).join('')}`);
      prev = c.after;
    }
  }
  return out.join('\n');
}

function cardOf(st, seat, id) {
  // 决策前该牌在 seat 手里
  const c = st.players[seat].hand.find((x) => x.id === id);
  return c || { suit: '?', rank: '?' };
}

function main() {
  const [cmd, gid, step] = process.argv.slice(2);
  // x <gid> <trickNo> <playIdx> [--greedy]：审计 100 局脚本赛里的某个 AI 决策
  if (cmd === 'x') {
    const fs = require('fs');
    const data = JSON.parse(fs.readFileSync(require('path').join(require('os').tmpdir(), 'sdy-100-audit.json'), 'utf8'));
    const gg = data.games.find((x) => x.gid === Number(gid));
    if (!gg) throw Error(`脚本赛里没有对局 ${gid}`);
    const r = replayAuditTo(gg, Number(step), Number(process.argv[5] || 0));
    if (!r) throw Error('找不到该墩/手');
    console.log(analyzeState(r.st, r.seat, r.ids, { greedy: process.argv.includes('--greedy') }));
    return;
  }
  const s = session();
  if (cmd === 'verify') {
    const { serializeState: ser } = require('../miniprogram/core/state');
    for (const gg of Object.values(s.games)) {
      try {
        const r = replayTo(gg, -1);
        const norm = (x) => JSON.stringify(JSON.parse(JSON.stringify(x), (k, v) => (k === 'ts' ? undefined : v)));
        const a = norm(ser(r.st)), b = norm(gg.state);
        console.log('G' + gg.gid, gg.status, a === b ? 'OK' : 'MISMATCH');
      } catch (e) { console.log('G' + gg.gid, 'ERR', e.message); }
    }
    return;
  }
  const g = s.games[Number(gid)];
  if (!g) throw Error(`没有对局 ${gid}`);
  if (cmd === 'at') {
    const r = replayTo(g, Number(step));
    console.log(dumpState(r.st));
  } else if (cmd === 'ai') {
    const n = Number(step);
    const idx = Number.isFinite(n) && step !== undefined ? n : g.log.filter((a) => a.type === 'PLAY').length - 1;
    console.log(analyze(g, idx, { greedy: process.argv.includes('--greedy') }));
  } else if (cmd === 'final' || cmd === 'hands') {
    console.log(dumpState(deserialize(g.state)));
  } else console.log('用法: ai <gid> [step] [--greedy] | at <gid> <step> | verify');
}

function deserialize(json) {
  const { deserializeState } = require('../miniprogram/core/state');
  return deserializeState(json);
}

if (require.main === module) main();
module.exports = { replayTo, applyAction, dumpState, analyze, session };
