/**
 * tools/replay-human-dealer.js —— AI 闲家 vs 真人庄家「全程」重打（真人锚定）。
 *
 * replay-attacker-swap.js 在 AI 闲家第一次改变出牌后，庄家座位也交给 AI 打，量到的是
 * 「真人开局 + AI 庄家收尾」。本工具让真人庄家全程留在庄家座位上：真人的第 k 次出牌
 * 就用录像里第 k 次出的牌——只要在当前局面下合法（领出必然合法；跟牌在闲家换了领出
 * 牌型时可能不合法）；不合法时该手才由 AI 代打，并记下是第几墩。三个闲家每一步都由
 * 当前线上策略（SharedAttackStrategy，真人当庄模式的受限共读）重新决定。
 *
 * 逐墩明细：每墩开始时四家手牌、领出、每一手、赢家与分；真人领出时同时记下 AI 庄家
 * 在同一局面会领什么（用来对照真人领出的合理性）。
 *
 * 注意：只能用来**描述**真人实际打的那条线，不能 A/B 闲家的改动——闲家一改牌，真人后面
 * 的录像出牌就对不上局面，庄家座位越多由 AI 代打。实测无意义的随机扰动比任何「有道理的」
 * 旋钮更能让庄家少拿分（见 docs/AI-LONG-TERM-UPGRADE.md 12-17 §5）。验证闲家改动用
 * tools/ai-shared-bench.js。
 *
 * 用法：
 *   node tools/replay-human-dealer.js [--workers 4] [--flags AI_S11=0,...] [--noshare]
 *     [--knob pair=4,single=-4,A=-4,trump=-6] [--dump <json>]
 *     （--noshare 关闭真人当庄模式的共读；--knob 给闲家某类领出加减固定分，用来做旋钮试验）
 *   node tools/replay-human-dealer.js --walk <dump.json> [--games <文件名前缀,…>] [--from 1] [--to 999]
 *     （--walk 把重打结果按整局逐墩打印成人能读的牌局；--noshare 关闭真人当庄模式的共读）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay } = require('../miniprogram/engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');
const { playKey } = require('../miniprogram/ai/hand-plan');

const DIR = path.join(ROOT, 'replay-data');
const ENV_PATCH = /function envFlag\(name\) \{[\s\S]*?\n\}/;
const SHARE_PATCH = /function canShareHands\(state, viewerIdx\) \{[\s\S]*?\n\}/;

/** 与 replay-attacker-swap.js 相同的按开关加载；noshare 时把共读开关函数替换成恒 false。 */
function loadStrategy(flags, noshare) {
  const greedy = path.join(ROOT, 'miniprogram/ai/strategy-greedy.js');
  const shared = path.join(ROOT, 'miniprogram/ai/strategy-shared.js');
  const header = `'use strict';\nconst __flags = ${JSON.stringify(flags)};\n`;
  const patched = (file) => {
    let src = fs.readFileSync(file, 'utf8').replace(ENV_PATCH, 'function envFlag(name) { return __flags[name]; }');
    if (noshare && file === shared) src = src.replace(SHARE_PATCH, 'function canShareHands(state, viewerIdx) { return false; }');
    return header + src;
  };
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

/** 试验旋钮：给闲家某类领出的打分加减一个固定值（只包住攻方领出打分 `_scoreLead`，不改策略源码）。 */
function applyKnobs(ai, knobs) {
  const lead = ai._scoreLead;
  ai._scoreLead = function (state, playerIdx, cards, ctx) {
    const base = lead.call(this, state, playerIdx, cards, ctx);
    if (!ctx || ctx.sdy.isDealer || state.config.gameMode !== 'san_da_yi') return base;
    const combo = parseCombo(cards, state.trumpInfo, state.config);
    if (!combo || combo.type === 'eight') return base;
    let add = 0;
    if (combo.isTrump) add += Number(knobs.trump || 0);
    else if (combo.type === 'pair') add += Number(knobs.pair || 0);
    else if (combo.type === 'single') add += Number(strengthInDomain(cards[0], state.trumpInfo) >= 14 ? knobs.A || 0 : knobs.single || 0);
    // 对照用：给每个候选加一个确定性的伪随机扰动（±noise），用来检验「随便改改是不是也会变好」
    if (knobs.noise) {
      const key = playKey(cards) + '#' + state.completedTricks.length + '#' + state.players[playerIdx].hand.length;
      let hsh = 2166136261;
      for (let i = 0; i < key.length; i++) { hsh ^= key.charCodeAt(i); hsh = Math.imul(hsh, 16777619) >>> 0; }
      add += (hsh % 1000) / 1000 * 2 * Number(knobs.noise) - Number(knobs.noise);
    }
    return base + add;
  };
}

function runRange(files, opts) {
  const ai = new (loadStrategy(opts.flags, opts.noshare))('normal');
  if (opts.knobs) applyKnobs(ai, opts.knobs);
  const out = [];
  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    if (!rec.settlement) continue;
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    if (human !== rec.settlement.dealerIdx) continue;
    const humanPlays = rec.actions.filter((a) => a.type === 'PLAY' && a.playerIdx === human);
    const g = { f, dealerIdx: human, tricks: [], verbatim: 0, fallback: 0, fallbackTricks: [], humanLeads: 0, aiLeadDiff: 0, firstAttDiffTrick: null,
      oldDealer: rec.settlement.dealerPoints, oldMade: rec.settlement.dealerPoints >= rec.settlement.contractScore };
    let i = 0, k = 0, guard = 0, aligned = true, started = false, cur = null;
    while (guard++ < 1500) {
      if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
      if (st.phase !== 'PLAYING') {
        const a = rec.actions[i++];
        if (!a) break;
        st = a.type === 'BURY' ? transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) }) : transition(st, a);
        if (st.phase === 'PLAYING' && !started) {
          started = true;
          g.contract = st.contractScore; g.trump = st.trumpInfo.trumpSuit;
          g.bottom = st.bottomCards.map((c) => c.id);
          g.hands0 = st.players.map((p) => p.hand.map((c) => c.id));
        }
        continue;
      }
      const ti = st.trumpInfo, seat = st.turnIdx;
      if (!st.currentTrick) {
        cur = { no: st.completedTricks.length + 1, hands: st.players.map((p) => p.hand.map((c) => c.id)),
          dealerPtsBefore: st.completedTricks.reduce((n, t) => n + (t.winnerIdx === human ? t.points : 0), 0),
          dealerTrumps: st.players[human].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length,
          attTrumps: st.players.reduce((n, p, s) => s === human ? n : n + p.hand.filter((c) => domainOf(c, ti) === 'TRUMP').length, 0),
          aiLead: null, plays: [] };
        g.tricks.push(cur);
      }
      const recA = aligned ? rec.actions[i] : null;
      let cards, how = 'A';
      if (seat === human) {
        const a = humanPlays[k++];
        if (a) {
          const cs = (a.cards || []).map((id) => st.players[seat].hand.find((c) => c.id === id));
          const v = cs.every(Boolean) ? validatePlay(st, seat, cs) : { ok: false };
          // E102 = 甩牌失败：录像里真人甩错的牌照原样交给引擎（引擎按规则替换并罚分）
          if (v.ok || v.errorCode === 'E102') {
            cards = cs; how = 'H'; g.verbatim++;
            if (aligned && recA && recA.type === 'PLAY' && recA.playerIdx === seat) i++; else aligned = false;
            if (!st.currentTrick) {
              g.humanLeads++;
              const mine = ai.decidePlay(st, seat, null);
              cur.aiLead = mine.map((c) => c.id);
              if (playKey(mine) !== playKey(cs)) g.aiLeadDiff++;
            }
          }
        }
        if (!cards) {
          cards = ai.decidePlay(st, seat, null); how = 'F'; g.fallback++; aligned = false;
          const no = st.completedTricks.length + 1;
          if (g.fallbackTricks[g.fallbackTricks.length - 1] !== no) g.fallbackTricks.push(no);
        }
      } else {
        cards = ai.decidePlay(st, seat, null);
        if (recA && recA.type === 'PLAY' && recA.playerIdx === seat) {
          i++;
          const same = cards.length === recA.cards.length && cards.every((c) => recA.cards.includes(c.id));
          if (!same) { aligned = false; g.firstAttDiffTrick = cur.no; }
        } else aligned = false;
        if (!validatePlay(st, seat, cards).ok) throw new Error(`AI 出牌不合法 ${f} 第 ${cur.no} 墩`);
      }
      const before = st.completedTricks.length;
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards });
      // 以引擎实际接受的牌为准（甩牌失败时会被替换）
      const played = (st.completedTricks.length > before ? st.completedTricks[before].plays : st.currentTrick.plays).slice(-1)[0].cards;
      const combo = parseCombo(played, ti, st.config);
      cur.plays.push({ seat, cards: played.map((c) => c.id), pts: pointsOf(played, st.config), trump: !!(combo && combo.isTrump), type: combo ? combo.type : 'mixed',
        n: played.length, str: Math.max(...played.map((c) => strengthInDomain(c, ti))), how });
      if (st.completedTricks.length > before) {
        const c = st.completedTricks[before];
        cur.winner = c.winnerIdx; cur.points = c.points;
      }
    }
    const s = st.lastSettle;
    if (!s) continue;
    g.dealerPts = s.dealerPoints; g.attPts = s.attackerPoints; g.made = s.dealerPoints >= s.contractScore;
    g.bottomPts = s.bottomPoints; g.bottomWon = st.completedTricks[st.completedTricks.length - 1].winnerIdx === human;
    g.humanTurns = k;
    out.push(g);
  }
  return out;
}

const SYM = { S: '♠', H: '♥', C: '♣', D: '♦' };
const nm = (id) => (id[1] === 'J' ? (id.endsWith('BJ') ? '大王' : '小王') : SYM[id[1]] + id.slice(2));
const hand = (ids, trump) => ids.map(nm).map((x) => (x[0] === SYM[trump] ? x + '主' : x)).join(' ');

/** 把一局按墩打印成可读牌局（给人工逐墩审阅用）。 */
function walk(g) {
  const L = [], D = g.dealerIdx, name = (s) => (s === D ? '庄' : `闲${((s - D + 4) % 4)}`);
  const rel = (s) => (s - D + 4) % 4; // 1=庄下家 2=对家 3=庄上家
  const tag = (s) => (s === D ? '庄 ' : `闲${rel(s)}`);
  let dp = 0;
  L.push(`\n════ ${g.f}  主=${g.trump}  合同 ${g.contract}  底牌 ${g.bottomPts} 分 [${g.bottom.map(nm).join(' ')}]`);
  L.push(`     重打结果：庄 ${g.dealerPts} / 闲 ${g.attPts} → ${g.made ? '庄成庄' : '闲家胜'}（${g.made ? '+' : '-'}${Math.abs(g.dealerPts - g.contract)}）；录像里庄 ${g.oldDealer}（${g.oldMade ? '成庄' : '闲家胜'}）`);
  L.push(`     真人出牌 ${g.humanTurns} 手，照录像 ${g.verbatim} 手，AI 代打 ${g.fallback} 手${g.fallbackTricks.length ? `（第 ${g.fallbackTricks.join('/')} 墩）` : ''}；真人领出 ${g.humanLeads} 次，AI 庄家会选别的 ${g.aiLeadDiff} 次；AI 闲家首次改牌：第 ${g.firstAttDiffTrick || '-'} 墩`);
  L.push(`     开局手牌：`);
  g.hands0.forEach((h, s) => L.push(`       ${tag(s)}  ${hand(h, g.trump)}`));
  for (const t of g.tricks) {
    const need = g.contract - dp;
    L.push(`  ── 第 ${t.no} 墩   庄已得 ${dp}（还差 ${Math.max(0, need)}）   庄主 ${t.dealerTrumps} 闲主合计 ${t.attTrumps}`);
    t.hands.forEach((h, s) => L.push(`       ${tag(s)}  ${hand(h, g.trump)}`));
    const lead = t.plays[0];
    const aiNote = lead.seat === D && t.aiLead && playKey(t.aiLead.map((id) => ({ id }))) !== playKey(lead.cards.map((id) => ({ id })))
      ? `   〔AI 庄家会领：${t.aiLead.map(nm).join(' ')}〕` : '';
    L.push(`     ${tag(lead.seat)}领 ${lead.cards.map(nm).join(' ')}${lead.trump ? '（主）' : ''}${lead.pts ? ` ${lead.pts}分` : ''}${lead.how === 'F' ? '〔AI代打〕' : ''}${aiNote}`);
    for (const p of t.plays.slice(1)) {
      const combo = p.trump ? (p.type === 'pair' ? '主对' : p.type === 'single' ? '主' : '主甩') : (p.type === 'single' ? '跟单' : p.type === 'pair' ? '跟对' : '垫/甩');
      L.push(`       ${tag(p.seat)} ${p.cards.map(nm).join(' ')}  ${combo}${p.pts ? ` 带${p.pts}分` : ''}${p.how === 'F' ? '〔AI代打〕' : ''}`);
    }
    dp = t.dealerPtsBefore + (t.winner === D ? t.points : 0);
    L.push(`     → ${tag(t.winner)}赢  本墩 ${t.points} 分${t.no === g.tricks.length ? `，底 ${g.bottomPts} 分归${tag(t.winner)}` : ''}`);
  }
  return L.join('\n');
}

if (!isMainThread) {
  parentPort.postMessage(runRange(workerData.files, workerData.opts));
} else {
  const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const walkFile = get('--walk', null);
  if (walkFile) {
    const games = JSON.parse(fs.readFileSync(walkFile, 'utf8'));
    const pick = (get('--games', '') || '').split(',').filter(Boolean);
    const lo = Number(get('--from', 1)), hi = Number(get('--to', 999));
    for (const g of games) {
      if (pick.length && !pick.some((p) => g.f.includes(p))) continue;
      if (g.tricks.length < lo || g.tricks.length > hi) continue;
      console.log(walk(g));
    }
  } else {
    const flags = {};
    for (const kv of (get('--flags', '') || '').split(',')) { if (!kv) continue; const [k, v] = kv.split('='); flags[k.trim()] = v; }
    const knobs = {};
    for (const kv of (get('--knob', '') || '').split(',')) { if (!kv) continue; const [k, v] = kv.split('='); knobs[k.trim()] = Number(v); }
    const opts = { flags, noshare: process.argv.includes('--noshare'), knobs: Object.keys(knobs).length ? knobs : null };
    const workers = Number(get('--workers', 4)), dump = get('--dump', null);
    const all = fs.readdirSync(DIR).filter((x) => x.endsWith('.json')).sort();
    const t0 = Date.now(), rows = [];
    let live = 0, next = 0;
    const finish = () => {
      const n = rows.length, made = rows.filter((g) => g.made).length;
      const avg = (f) => (rows.reduce((a, g) => a + f(g), 0) / n).toFixed(2);
      console.log(`真人锚定重打 ${n} 局，开关 ${JSON.stringify(flags)}${opts.noshare ? ' +noshare' : ''}${opts.knobs ? ' 旋钮 ' + JSON.stringify(opts.knobs) : ''}，耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      console.log(`  真人庄场均 ${avg((g) => g.dealerPts)}（录像 ${avg((g) => g.oldDealer)}）  成庄 ${made}（录像 ${rows.filter((g) => g.oldMade).length}）  闲家胜 ${n - made}  拿底 ${rows.filter((g) => g.bottomWon).length}`);
      console.log(`  真人出牌 ${rows.reduce((a, g) => a + g.humanTurns, 0)} 手，照录像 ${rows.reduce((a, g) => a + g.verbatim, 0)}（${(100 * rows.reduce((a, g) => a + g.verbatim, 0) / rows.reduce((a, g) => a + g.humanTurns, 0)).toFixed(1)}%），AI 代打 ${rows.reduce((a, g) => a + g.fallback, 0)} 手；涉及 ${rows.filter((g) => g.fallback).length} 局`);
      console.log(`  真人领出 ${rows.reduce((a, g) => a + g.humanLeads, 0)} 次，AI 庄家会领别的 ${rows.reduce((a, g) => a + g.aiLeadDiff, 0)} 次；AI 闲家首次改牌墩号均 ${avg((g) => g.firstAttDiffTrick || 0)}`);
      if (dump) fs.writeFileSync(dump, JSON.stringify(rows));
    };
    const spawn = () => {
      const per = Math.ceil(all.length / workers);
      const w = new Worker(__filename, { workerData: { files: all.slice(next, next + per), opts } });
      next += per; live++;
      w.on('message', (res) => rows.push(...res));
      w.on('error', (e) => { console.error('worker error', e); process.exitCode = 1; });
      w.on('exit', () => { live--; if (live === 0) finish(); });
    };
    for (let i = 0; i < workers; i++) if (next < all.length) spawn();
  }
}
