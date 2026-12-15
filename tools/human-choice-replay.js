/**
 * tools/human-choice-replay.js —— 「真人选法 vs AI 选法」的反事实对照（真人当闲家的局）。
 *
 * 对 replay-data/ 里真人是闲家的完整局：回放到真人某次出牌的当口，从同一局面分两路
 * 重打到底——一路强制出真人实际出的牌，一路强制出 AI 的选择；其后全部由当前 AI
 * （SharedAttackStrategy）自由对局。两路的终局分之差 = 这一个决策上「真人选法 − AI 选法」
 * 的实际价值。只看两者不同的决策；按场合/类型汇总。
 *
 * 这是逐决策配对的反事实（同局面、同后续策略），比观察性统计干净；但后续全由 AI 打，
 * 衡量的是「在 AI 的对手/队友模型下」的价值。
 *
 * 用法：node tools/human-choice-replay.js [--kind lead|跟主|跟副|垫牌|all] [--workers 5] [--dump <json>]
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
const { domainOf, parseCombo, pointsOf, strengthInDomain } = require('../miniprogram/engine/combo');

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
const Strategy = loadStrategy({});
const ai = new Strategy('normal');

function kindOf(st, seat, cards) {
  const trick = st.currentTrick, ti = st.trumpInfo;
  if (!trick || !trick.plays.length) return { kind: 'lead' };
  const lead = trick.leadCombo, dom = lead.isTrump ? 'TRUMP' : lead.suit;
  const mustFollow = st.players[seat].hand.some((c) => domainOf(c, ti) === dom);
  if (mustFollow) return { kind: lead.isTrump ? '跟主' : '跟副' };
  return { kind: cards.every((c) => domainOf(c, ti) === 'TRUMP') ? '将吃' : '垫牌' };
}

/** 从快照打完：首步强制出 forced，其后全部由 AI 自由对局；返回庄家终局分 */
function playOut(st0, seat, forced) {
  let st = st0, guard = 0;
  if (!validatePlay(st, seat, forced).ok) return null;
  st = transition(st, { type: 'PLAY', playerIdx: seat, cards: forced });
  while (st.phase === 'PLAYING' && guard++ < 500) {
    const s = st.turnIdx, mine = ai.decidePlay(st, s, null);
    if (!validatePlay(st, s, mine).ok) throw new Error('AI 出牌不合法');
    st = transition(st, { type: 'PLAY', playerIdx: s, cards: mine });
  }
  return st.phase === 'SCORING' || st.phase === 'GAME_OVER' ? st.lastSettle.dealerPoints : null;
}

function runRange(files) {
  const out = [];
  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    if (!rec.settlement) continue;
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    if (human === rec.settlement.dealerIdx) continue;
    for (const action of rec.actions) {
      if (action.type === 'PLAY') {
        const seat = action.playerIdx;
        const cards = (action.cards || []).map((id) => st.players[seat].hand.find((c) => c.id === id));
        if (seat === human) {
          const mine = ai.decidePlay(st, seat, null);
          const legal = validatePlay(st, seat, mine).ok;
          const same = legal && mine.length === cards.length && mine.every((c) => cards.some((o) => o.id === c.id));
          if (legal && !same) {
            const k = kindOf(st, seat, cards), kAi = kindOf(st, seat, mine);
            // 规则口径不同导致的「假分歧」排除：真人出的牌在当前引擎下不合法（如主对配副牌）
            if (validatePlay(st, seat, cards).ok) {
              const humanDp = playOut(st, seat, cards), aiDp = playOut(st, seat, mine);
              if (humanDp !== null && aiDp !== null) {
                out.push({ file: f, kind: k.kind, aiKind: kAi.kind, h: st.players[seat].hand.length, trickNo: st.completedTricks.length + 1,
                  humanPts: pointsOf(cards, st.config), aiPts: pointsOf(mine, st.config),
                  humanStr: Math.max(...cards.map((c) => strengthInDomain(c, st.trumpInfo))), aiStr: Math.max(...mine.map((c) => strengthInDomain(c, st.trumpInfo))),
                  humanCards: cards.map((c) => c.id), aiCards: mine.map((c) => c.id),
                  dealerPlayed: !!(st.currentTrick && st.currentTrick.plays.some((p) => p.playerIdx === st.dealerIdx)),
                  humanDp, aiDp, contract: st.contractScore, gain: aiDp - humanDp });
              }
            }
          }
        }
        st = transition(st, Object.assign({}, action, { cards }));
      } else if (action.type === 'BURY') {
        const cards = (action.cards || []).map((id) => st.players[action.playerIdx].hand.find((c) => c.id === id));
        st = transition(st, Object.assign({}, action, { cards }));
      } else st = transition(st, action);
    }
  }
  return out;
}

if (!isMainThread) {
  parentPort.postMessage(runRange(workerData.files));
} else {
  const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const workers = Number(get('--workers', 5)), dump = get('--dump', null);
  const all = fs.readdirSync(DIR).filter((x) => x.endsWith('.json')).sort();
  const t0 = Date.now(), rows = [];
  let live = 0, next = 0;
  const stat = (rs) => {
    const n = rs.length; if (!n) return '   —';
    const m = rs.reduce((a, r) => a + r.gain, 0) / n;
    const sd = Math.sqrt(rs.reduce((a, r) => a + (r.gain - m) ** 2, 0) / Math.max(1, n - 1));
    const made = (f) => rs.filter((r) => (f(r) >= r.contract)).length;
    return `${String(n).padStart(4)}  Δ庄分(AI−真人) ${m.toFixed(2).padStart(7)} ±${(sd / Math.sqrt(n)).toFixed(2).padStart(5)}   AI更好 ${rs.filter((r) => r.gain < 0).length} / 真人更好 ${rs.filter((r) => r.gain > 0).length}   庄成庄 真人路线 ${made((r) => r.humanDp)} → AI路线 ${made((r) => r.aiDp)}`;
  };
  const show = (title, keyFn) => {
    console.log(`\n【${title}】`);
    const g = new Map();
    for (const r of rows) { const k = keyFn(r); if (!k) continue; if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
    for (const [k, rs] of [...g.entries()].sort((a, b) => b[1].length - a[1].length)) if (rs.length >= 5) console.log(`  ${String(k).padEnd(34)} ${stat(rs)}`);
  };
  const finish = () => {
    console.log(`真人当闲家：${new Set(rows.map((r) => r.file)).size} 局，${rows.length} 个「真人选法 ≠ AI 选法 且两者在当前规则下都合法」的决策，各做两路重放；耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    console.log('Δ庄分 = AI 路线的庄家终局分 − 真人路线的庄家终局分；正数 = 真人选法更好（庄家少拿）');
    console.log(`\n全部 ${stat(rows)}`);
    show('按场合', (r) => r.kind);
    show('按场合 × 牌力（真人 vs AI）', (r) => (r.kind === 'lead' ? null : `${r.kind}  真人${r.humanStr > r.aiStr ? '更大' : r.humanStr < r.aiStr ? '更小' : '相同'}`));
    show('按场合 × 带分', (r) => `${r.kind}  真人${r.humanPts ? '带分' : '白牌'} → AI${r.aiPts ? '带分' : '白牌'}`);
    show('按场合 × 庄家是否已出', (r) => (r.kind === 'lead' ? null : `${r.kind}  庄家${r.dealerPlayed ? '已出' : '未出'}`));
    show('按阶段', (r) => `${r.kind}  ${r.h >= 16 ? '前段' : r.h >= 9 ? '中段' : '后段'}`);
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
