/**
 * tools/replay-attacker-swap.js —— 用现在的 AI 闲家重打真人牌谱，对照历史牌局。
 *
 * 对 replay-data/ 里每个有结算的完整局：叫分、定主、埋底、以及真人的每一步出牌都照录像
 * 原样执行；凡是录像里由 AI 闲家出的牌，改由「当前策略」重新决定（当前策略只用自己的
 * 手牌与公开信息，不偷看未来）。这样真人那一步面对的是更强的 AI 队友/对手，终局分的变化
 * 就是「当前 AI 闲家相对录像里那版 AI 闲家」的实际差距。
 *
 * 两类样本分开统计：
 *   真人当庄（human 是庄家）：三个闲家全是 AI —— AI 闲家整体 vs 真人庄家；
 *   真人当闲家：真人 + 2 个 AI 闲家 —— AI 当队友时真人闲家的胜率。
 *
 * 用法：
 *   node tools/replay-attacker-swap.js [--flags AI_S15=0,...] [--dump <json>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay } = require('../miniprogram/engine/validate');

const DIR = path.join(ROOT, 'replay-data');
const ENV_PATCH = /function envFlag\(name\) \{[\s\S]*?\n\}/;

/**
 * 用指定开关加载线上 AI 类（与 services/game-service.js 相同：SharedAttackStrategy）。
 * 开关只注入这一份策略副本，不碰 process.env，便于逐项消融。
 * 两个文件各自编译一份：envFlag 都替换成读副本开关；strategy-shared.js 对基类的
 * require 改由自定义 require 提供「同样带开关的基类副本」。
 */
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
  const Strategy = sMod.exports.SharedAttackStrategy;
  if (typeof Strategy !== 'function') throw new Error('strategy-shared.js 加载失败：' + Object.keys(sMod.exports));
  return Strategy;
}

const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const flags = {};
for (const kv of (get('--flags', '') || '').split(',')) { if (!kv) continue; const [k, v] = kv.split('='); flags[k.trim()] = v; }
const dump = get('--dump', null);
const Strategy = loadStrategy(flags);
const ai = new Strategy('normal');

/** 把当前局面用 AI 打到收局 */
function playOut(st0) {
  let st = st0, guard = 0;
  while (st.phase === 'PLAYING' && guard++ < 500) {
    const s = st.turnIdx, mine = ai.decidePlay(st, s, null);
    if (!validatePlay(st, s, mine).ok) throw new Error('AI 出牌不合法');
    st = transition(st, { type: 'PLAY', playerIdx: s, cards: mine });
  }
  return st;
}

function swapOne(file) {
  const rec = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
  if (!rec.settlement) return null;
  let st = deserializeState(rec.initial);
  const human = st.players.findIndex((p) => p.isHuman);
  const played = { human: 0, ai: 0, changed: 0, diffTrick: null };
  // 一旦 AI 改变了某次出牌，局面就与录像分叉：此墩之后谁领出、谁先跟都可能变，
  // 录像里「下一步轮到谁」不再可信。因此分叉后的所有出牌都由 AI 决定（真人座位也由
  // AI 代打，避免把真人的后续动作硬套到它没见过的局面）；真人的叫分/埋底与分叉前
  // 的出牌保持原样。
  for (const action of rec.actions) {
    if (action.type === 'PLAY') {
      const seat = action.playerIdx;
      if (st.turnIdx !== seat) throw new Error('录像座位对不上 ' + file);
      let cards = (action.cards || []).map((id) => st.players[seat].hand.find((c) => c.id === id));
      if (seat === human) { played.human++; } else {
        played.ai++;
        const mine = ai.decidePlay(st, seat, null);
        if (!validatePlay(st, seat, mine).ok) throw new Error('AI 出牌不合法 ' + file);
        const same = mine.length === cards.length && mine.every((c) => cards.some((o) => o.id === c.id));
        if (!same) {
          // 分叉：AI 改了这一步。本墩后面谁出几张、谁赢墩都可能变，录像剩余动作作废，
          // 从这里起整局交给 AI 打完（真人座位也由 AI 代打）
          played.changed++; played.diffTrick = st.completedTricks.length + 1;
          const diff = { old: cards.map((c) => c.id), now: mine.map((c) => c.id), trick: played.diffTrick, seat };
          st = transition(st, { type: 'PLAY', playerIdx: seat, cards: mine });
          st = playOut(st);
          return finish(rec, st, human, played, diff);
        }
        cards = mine;
      }
      st = transition(st, Object.assign({}, action, { cards }));
    } else if (action.type === 'BURY') {
      const cards = (action.cards || []).map((id) => st.players[action.playerIdx].hand.find((c) => c.id === id));
      st = transition(st, Object.assign({}, action, { cards }));
    } else {
      st = transition(st, action);
    }
  }
  return finish(rec, st, human, played, null);
}

function finish(rec, st, human, played, diff) {
  if (st.phase !== 'SCORING' && st.phase !== 'GAME_OVER') return null;
  const was = rec.settlement, now = st.lastSettle;
  return { file: rec.id, humanIsDealer: human === was.dealerIdx, contract: was.contractScore,
    oldDealer: was.dealerPoints, newDealer: now.dealerPoints, oldAtt: was.attackerPoints, newAtt: now.attackerPoints,
    oldMade: was.dealerPoints >= was.contractScore, newMade: now.dealerPoints >= now.contractScore,
    oldBottom: was.bottomGained, newBottom: now.bottomGained, played, diff };
}

const rows = [];
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json'))) { const r = swapOne(f); if (r) rows.push(r); }

function summarize(label, rs) {
  if (!rs.length) { console.log(`${label}: 无样本`); return; }
  const n = rs.length;
  const mean = (f) => rs.reduce((a, r) => a + f(r), 0) / n;
  const d = rs.map((r) => r.newDealer - r.oldDealer);
  const m = d.reduce((a, x) => a + x, 0) / n;
  const se = Math.sqrt(d.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, n - 1) / n);
  const oldMade = rs.filter((r) => r.oldMade).length, newMade = rs.filter((r) => r.newMade).length;
  const up = rs.filter((r) => r.newMade && !r.oldMade).length, dn = rs.filter((r) => !r.newMade && r.oldMade).length;
  console.log(`\n${label}（${n} 局）`);
  console.log(`  庄家得分 录像 ${mean((r) => r.oldDealer).toFixed(1)} → 现在 ${mean((r) => r.newDealer).toFixed(1)}   配对差 ${m >= 0 ? '+' : ''}${m.toFixed(2)} ±${se.toFixed(2)}`);
  console.log(`  庄家成庄 录像 ${oldMade} 局 → 现在 ${newMade} 局（翻转：庄新成 ${up} / 庄丢成 ${dn}）`);
  console.log(`  庄家拿底 录像 ${rs.filter((r) => r.oldBottom > 0).length} 局 → 现在 ${rs.filter((r) => r.newBottom > 0).length} 局`);
  console.log(`  AI 闲家出牌 ${mean((r) => r.played.ai).toFixed(0)} 次/局，其中与录像不同 ${mean((r) => r.played.changed).toFixed(1)} 次/局`);
}
const t0 = Date.now();
console.log(`真人牌谱重打：${rows.length} 个完整局，开关 ${JSON.stringify(flags)}，耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
summarize('A. 真人当庄（三个闲家全是 AI）——现在的 AI 闲家 vs 录像里的 AI 闲家，对手是同一个真人庄家', rows.filter((r) => r.humanIsDealer));
summarize('B. 真人当闲家（真人 + 两个 AI 闲家）——现在的 AI 当队友', rows.filter((r) => !r.humanIsDealer));
summarize('合计', rows);
if (dump) fs.writeFileSync(dump, JSON.stringify(rows));
