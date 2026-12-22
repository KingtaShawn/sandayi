/**
 * tools/sure-top-eval.js —— S23（输墩不垫现成的必赢牌）的定点评估：开关前后改了哪些出牌、改了之后庄家终局分差多少。
 *
 * 真人当庄的录像沿录像重放，在 AI 闲家每个跟「庄家领的副牌单张 / 对子」的出牌点上比较两版策略的出牌（缺省：参照 = AI_S23=0，
 * 候选 = 开 S23；--variant 给候选别的开关，如 "AI_S23_SCOPE=any"）。出牌不同的，从同一局面分别出这两手、其余照候选这一版策略
 * 打到收局（真人庄家座位由产品路径的模仿庄家代打），比庄家终局分。庄家终局分差（候选 − 参照）：负 = 对闲家好。
 * 续打只有一份、策略是确定性的，所以数字是逐手确定的；但之后的出牌会跟着变（陪练庄家看到的手牌不同），单手的差有噪声，
 * 看的是合计和「变好 / 不变 / 变差」的个数。replay-data/ 不在本机时先跑 node tools/fetch-replays.js。
 *
 * 用法：node tools/sure-top-eval.js [--replay-dir replay-data] [--replay-dir replay-data/holdout] [--variant "AI_S23_SCOPE=any"]
 *          [--flags "AI_S21=0,…"] [--dump <json>] [--quiet]
 *   --replay-dir 可重复，每个目录顶层带结算、真人当庄的牌都算；--flags 是两版共有的其它开关。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'replay-data');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { pointsOf } = require('../miniprogram/engine/combo');
const { loadShared, imitationDealer } = require('./human-imitation');

const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const parse = (text) => {
  const out = {};
  String(text || '').split(',').map((x) => x.trim()).filter(Boolean).forEach((kv) => {
    const i = kv.indexOf('=');
    if (i > 0) out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  });
  return out;
};
const shared = parse(get('--flags', ''));
const reference = Object.assign({}, shared, { AI_S23: '0' });
const candidate = Object.assign({}, shared, parse(get('--variant', ''))); // 缺省就是开 S23 的线上默认
const dirs = [];
for (let i = 0; i < args.length; i++) if (args[i] === '--replay-dir' && args[i + 1]) dirs.push(path.resolve(args[i + 1]));
if (!dirs.length) dirs.push(DIR, path.join(DIR, 'holdout'));
const quiet = args.includes('--quiet');
const mean = (xs) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);
const se = (xs) => { const m = mean(xs); return xs.length > 1 ? Math.sqrt(xs.reduce((n, x) => n + (x - m) ** 2, 0) / (xs.length - 1) / xs.length) : NaN; };
const pm = (xs) => `${mean(xs) >= 0 ? '+' : ''}${mean(xs).toFixed(1)} ± ${se(xs).toFixed(1)}`;
const cardStr = (c) => (c.isJoker ? (c.rank === 'BJ' ? '大王' : '小王') : ({ S: '♠', H: '♥', C: '♣', D: '♦' })[c.suit] + c.rank);
const cardsStr = (cs) => cs.map(cardStr).join(' ');
const key = (cs) => cs.map((c) => c.suit + c.rank).sort().join('|');
const sym = (c) => ('♠♥♣♦'.includes(c[0]) ? c[0] : c);

/** 从局面出完这一墩起到收局：真人座位由模仿庄家代打，其余用这一版闲家 */
function rollout(st, seat, first, flags) {
  const attacker = new (loadShared(flags))('normal'), dealer = imitationDealer({ product: true, flags });
  let s = transition(st, { type: 'PLAY', playerIdx: seat, cards: first, ts: 0 });
  for (let step = 0; s.phase === 'PLAYING' && step < 600; step++) {
    const turn = s.turnIdx;
    s = transition(s, { type: 'PLAY', playerIdx: turn, cards: (s.players[turn].isHuman ? dealer : attacker).decidePlay(s, turn, null), ts: 0 });
  }
  if (s.phase !== 'SCORING') throw new Error(`牌局没有收局（${s.phase}）`);
  return s.lastSettle.dealerPoints;
}

const rows = [];
let games = 0, checked = 0;
const t0 = Date.now();
for (const dir of dirs) {
  if (!fs.existsSync(dir)) { console.log(`跳过不存在的目录 ${dir}`); continue; }
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
    if (!rec.settlement) continue;
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    if (human !== rec.settlement.dealerIdx) continue;
    games++;
    const off = new (loadShared(reference))('normal'), on = new (loadShared(candidate))('normal');
    for (const a of rec.actions) {
      if (a.type === 'DEAL') continue;
      if (a.type !== 'PLAY') {
        st = a.type === 'BURY'
          ? transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) })
          : transition(st, a);
        continue;
      }
      const seat = a.playerIdx, cards = a.cards.map((id) => st.players[seat].hand.find((c) => c.id === id));
      const trick = st.currentTrick;
      // 粗筛：跟庄家领的副牌单张 / 对子、庄家剩牌不多（规则门槛之外再留余量，免得换个门槛就漏）
      if (seat !== human && trick && trick.plays.length && trick.leadPlayerIdx === rec.settlement.dealerIdx
          && !trick.leadCombo.isTrump && ['single', 'pair'].includes(trick.leadCombo.type)
          && st.players[seat].hand.length - trick.leadCombo.n <= 12) {
        checked++;
        const pOff = off.decidePlay(st, seat, null), pOn = on.decidePlay(st, seat, null);
        if (key(pOff) !== key(pOn)) {
          const row = { file: f, trick: st.completedTricks.length + 1, seat, lead: cardsStr(trick.plays[0].cards), leadType: trick.leadCombo.type,
            hand: st.players[seat].hand.map(cardStr).join(' '), handLen: st.players[seat].hand.length,
            dealerLen: st.players[seat].hand.length - trick.leadCombo.n,
            reference: cardsStr(pOff), referencePts: pointsOf(pOff, st.config), candidate: cardsStr(pOn), candidatePts: pointsOf(pOn, st.config) };
          row.referenceFinal = rollout(st, seat, pOff, candidate);
          row.candidateFinal = rollout(st, seat, pOn, candidate);
          row.delta = row.candidateFinal - row.referenceFinal;
          rows.push(row);
          if (!quiet) console.log(`${f} 第 ${row.trick} 墩 座位 ${seat} 领 ${row.lead} 手牌 ${row.handLen} 庄家剩 ${row.dealerLen} 手[${row.hand}]：参照 ${row.reference}(${row.referencePts} 分) → ${row.referenceFinal}${row.referenceFinal >= 200 ? '(满分)' : ''}；候选 ${row.candidate}(${row.candidatePts} 分) → ${row.candidateFinal}${row.candidateFinal >= 200 ? '(满分)' : ''}；差 ${row.delta}`);
        }
      }
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards });
    }
  }
}
const d = rows.map((x) => x.delta), sum = d.reduce((n, x) => n + x, 0);
console.log(`${dirs.map((x) => path.basename(x)).join(' + ')}：${games} 局真人当庄，比较了 ${checked} 手（${((Date.now() - t0) / 1000).toFixed(0)} 秒）；出牌不同的 ${rows.length} 手，涉及 ${new Set(rows.map((x) => x.file)).size} 局`);
console.log(`  庄家终局分差（候选 − 参照）：${pm(d)}；变好 ${d.filter((x) => x < 0).length} / 不变 ${d.filter((x) => x === 0).length} / 变差 ${d.filter((x) => x > 0).length}；摊到每局 ${(sum / Math.max(1, games)).toFixed(2)} 分；满分 ${rows.filter((x) => x.referenceFinal >= 200).length} → ${rows.filter((x) => x.candidateFinal >= 200).length}`);
const rep = (label, fn) => { const xs = rows.filter(fn); if (xs.length) console.log(`  ${label}：${xs.length} 手，${pm(xs.map((x) => x.delta))}`); };
rep('候选比参照多送分的', (x) => x.candidatePts > x.referencePts);
rep('跟的就是庄家领的那一门', (x) => sym(x.lead) && x.reference.split(' ').every((c) => sym(c) === sym(x.lead)));
rep('庄家剩 ≤ 3 张', (x) => x.dealerLen <= 3);
rep('庄家剩 4~6 张', (x) => x.dealerLen >= 4 && x.dealerLen <= 6);
if (args.includes('--dump')) fs.writeFileSync(path.resolve(get('--dump', '')), JSON.stringify({ reference, candidate, rows }, null, 1));
