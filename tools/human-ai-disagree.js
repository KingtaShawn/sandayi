/**
 * tools/human-ai-disagree.js —— 真人闲家 vs 当前 AI：逐决策分歧统计。
 *
 * 对 replay-data/ 里「真人是闲家」的完整局：在真人闲家每一次出牌的当口，让当前 AI
 * （与线上相同的 SharedAttackStrategy）基于同一局面给出它的选择；比较两者。分歧按
 *   场合（领出 / 跟门 / 将吃 / 缺门垫牌）、阶段、双方是否带分、牌力大小
 * 分类，并回看该墩谁赢、该局结果——真人做法明显优于 AI 的类别就是 AI 的候选弱点。
 *
 * 注意：这是观察性对照（真人选择与结果之间有混杂，且 AI 的一步不改变录像后续），
 * 只用来定位候选，结论要靠反事实重放 / 同种子基准。
 *
 * 用法：node tools/human-ai-disagree.js [--dump <json>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay } = require('../miniprogram/engine/validate');
const { domainOf, parseCombo, pointsOf, strengthInDomain } = require('../miniprogram/engine/combo');
const { pointValue } = require('../miniprogram/engine/card');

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

const kindOf = (st, seat, cards) => {
  const trick = st.currentTrick, ti = st.trumpInfo;
  if (!trick || !trick.plays.length) return { kind: 'lead', n: cards.length };
  const lead = trick.leadCombo, dom = lead.isTrump ? 'TRUMP' : lead.suit;
  const mustFollow = st.players[seat].hand.some((c) => domainOf(c, ti) === dom);
  if (mustFollow) return { kind: lead.isTrump ? '跟主' : '跟副', n: cards.length };
  const trump = cards.every((c) => domainOf(c, ti) === 'TRUMP');
  return { kind: trump ? '将吃' : '垫牌', n: cards.length };
};
const phaseOf = (h) => (h >= 16 ? '前段' : h >= 9 ? '中段' : '后段');
const maxStr = (cards, ti) => Math.max(...cards.map((c) => strengthInDomain(c, ti)));

const rows = [];
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json'))) {
  const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  if (!rec.settlement) continue;
  let st = deserializeState(rec.initial);
  const human = st.players.findIndex((p) => p.isHuman);
  if (human === rec.settlement.dealerIdx) continue; // 只看真人当闲家的局
  const pending = [];
  for (const action of rec.actions) {
    if (action.type === 'PLAY') {
      const seat = action.playerIdx;
      const cards = (action.cards || []).map((id) => st.players[seat].hand.find((c) => c.id === id));
      if (seat === human) {
        const mine = ai.decidePlay(st, seat, null);
        const legal = validatePlay(st, seat, mine).ok;
        const k = kindOf(st, seat, cards);
        const h = st.players[seat].hand.length;
        // 庄家是否已出、庄家是否缺门（公开）
        const trick = st.currentTrick;
        const dealerPlayed = !!(trick && trick.plays.some((p) => p.playerIdx === st.dealerIdx));
        const row = { file: f, human, dealerIdx: st.dealerIdx, kind: k.kind, leadN: k.n, h, phase: phaseOf(h), legal,
          humanPts: pointsOf(cards, st.config), aiPts: legal ? pointsOf(mine, st.config) : null,
          humanCards: cards.map((c) => c.id), aiCards: legal ? mine.map((c) => c.id) : null,
          humanStr: maxStr(cards, st.trumpInfo), aiStr: legal ? maxStr(mine, st.trumpInfo) : null,
          trickNo: st.completedTricks.length + 1, dealerPlayed,
          same: legal && mine.length === cards.length && mine.every((c) => cards.some((o) => o.id === c.id)) };
        if (!trick || !trick.plays.length) row.leadTrump = parseCombo(cards, st.trumpInfo, st.config).isTrump;
        pending.push(row);
      }
      const trickNo = st.completedTricks.length + 1;
      st = transition(st, Object.assign({}, action, { cards }));
      if (!st.currentTrick) {
        const c = st.completedTricks[st.completedTricks.length - 1];
        for (const r of pending) if (r.trickNo === trickNo) { r.trickWon = c.winnerIdx !== st.dealerIdx; r.trickPts = c.points; }
      }
    } else if (action.type === 'BURY') {
      const cards = (action.cards || []).map((id) => st.players[action.playerIdx].hand.find((c) => c.id === id));
      st = transition(st, Object.assign({}, action, { cards }));
    } else st = transition(st, action);
  }
  const made = rec.settlement.dealerPoints >= rec.settlement.contractScore;
  for (const r of pending) { r.made = made; r.dealerPts = rec.settlement.dealerPoints; }
  rows.push(...pending);
}

const stat = (rs) => {
  const n = rs.length; if (!n) return null;
  const won = rs.filter((r) => r.trickWon).length;
  return { n, wonRate: 100 * won / n, pts: rs.reduce((a, r) => a + (r.trickWon ? r.trickPts : 0), 0) / n, made: 100 * rs.filter((r) => r.made).length / n };
};
const fmt = (s) => s ? `${String(s.n).padStart(4)}  攻方赢墩 ${s.wonRate.toFixed(1).padStart(5)}%  赢时均分 ${s.pts.toFixed(1).padStart(5)}  所在局庄成庄率 ${s.made.toFixed(1).padStart(5)}%` : '   —';
console.log(`真人当闲家的局：${new Set(rows.map((r) => r.file)).size} 局，真人出牌 ${rows.length} 次；AI 选择合法 ${rows.filter((r) => r.legal).length} 次`);
console.log(`一致 ${rows.filter((r) => r.same).length} 次（${(100 * rows.filter((r) => r.same).length / rows.length).toFixed(1)}%），分歧 ${rows.filter((r) => !r.same).length} 次`);
console.log('\n【按场合：真人做法 → 该墩结果 | AI 的不同选择】');
for (const k of ['lead', '跟主', '跟副', '将吃', '垫牌']) {
  const all = rows.filter((r) => r.kind === k), diff = all.filter((r) => !r.same && r.legal);
  console.log(`  ${k.padEnd(4)} 全部 ${fmt(stat(all))}`);
  console.log(`  ${''.padEnd(4)} 分歧 ${fmt(stat(diff))}  （分歧占 ${(100 * diff.length / Math.max(1, all.length)).toFixed(0)}%）`);
}
const show = (title, keyFn, base) => {
  console.log(`\n【${title}】`);
  const g = new Map();
  for (const r of base) { const k = keyFn(r); if (!k) continue; if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
  for (const [k, rs] of [...g.entries()].sort((a, b) => b[1].length - a[1].length)) if (rs.length >= 8) console.log(`  ${String(k).padEnd(36)} ${fmt(stat(rs))}`);
};
const diff = rows.filter((r) => !r.same && r.legal);
show('分歧 × 阶段', (r) => `${r.kind} ${r.phase}`, diff);
show('分歧 × 带分：真人出 / AI 出', (r) => `${r.kind}  真人${r.humanPts ? '带分' : '白牌'} → AI${r.aiPts ? '带分' : '白牌'}`, diff);
show('分歧 × 庄家是否已出（跟牌场合）', (r) => (r.kind === 'lead' ? null : `${r.kind} 庄家${r.dealerPlayed ? '已出' : '未出'}`), diff);
show('跟牌分歧 × 牌力：真人牌力 / AI 牌力', (r) => (r.kind === 'lead' ? null : `真人${r.humanStr > r.aiStr ? '更大' : r.humanStr < r.aiStr ? '更小' : '相同'}力  ${r.humanPts ? '真人带分' : ''}${r.aiPts ? ' AI带分' : ''}`.trim()), diff);
show('领出分歧 × 真人领的是什么', (r) => (r.kind !== 'lead' ? null : `${r.leadN > 1 ? '多张' : '单张'}${r.leadTrump ? '主' : '副'}${r.humanPts ? '带分' : ''} → AI ${r.aiCards && r.aiCards.length > 1 ? '多张' : '单张'}`), diff);
const dumpIdx = process.argv.indexOf('--dump');
if (dumpIdx > 0) fs.writeFileSync(process.argv[dumpIdx + 1], JSON.stringify(rows));
