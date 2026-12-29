/**
 * tools/no-trump-eval.js —— S26（三家主牌打光、庄家手里还有主时闲家的领出 / 跟牌 / 垫牌）的定点评估：
 * 开关前后改了哪些出牌、改了之后庄家终局分差多少。
 *
 * 真人当庄的录像沿录像重放，在 AI 闲家每个「手里不止一种合法出法、且这一手三家已无主（trumpWatch）」的出牌点上比较两版策略
 * （缺省：参照 = AI_S26=0，候选 = 开 S26；--variant 给候选别的开关，如 "AI_S26_LEAD=0"）。出牌不同的，从同一局面分别出这两手、
 * 其余照候选这一版策略打到收局，比庄家终局分。真人座位两种续法各算一遍：
 *   代打 —— 产品路径的模仿庄家；
 *   照录像 —— 真人接下来在录像里的出牌只要还合法就照出（甩牌被压的那一手按引擎同样处理），不合法时改由模仿庄家代打。
 * 庄家终局分差（候选 − 参照）：负 = 对闲家好。续打是确定性的，但之后的出牌会跟着变，单手的差有噪声，看的是合计和
 * 「变好 / 不变 / 变差」的个数、满分（庄家 ≥ 200）手数的变化。replay-data/ 不在本机时先跑 node tools/fetch-replays.js。
 *
 * 用法：node tools/no-trump-eval.js [--replay-dir replay-data] [--replay-dir replay-data/holdout] [--variant "AI_S26_LEAD=0"]
 *          [--flags "AI_S21=0,…"] [--dump <json>] [--quiet] [--limit 60]
 *   --replay-dir 可重复，每个目录顶层带结算、真人当庄的牌都算；--flags 是两版共有的其它开关；--limit 只跑前 N 局。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'replay-data');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { pointsOf } = require('../miniprogram/engine/combo');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { loadShared, imitationDealer } = require('./human-imitation');

const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
/** "A=0,B=1" → { A: '0', B: '1' }（不带 = 的当成 =1） */
const parseFlags = (s) => Object.fromEntries(String(s || '').split(/[;,]/).map((kv) => kv.trim()).filter(Boolean)
  .map((kv) => { const i = kv.indexOf('='); return i < 0 ? [kv, '1'] : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]; }));
const shared = parseFlags(get('--flags', ''));
const reference = Object.assign({}, shared, { AI_S26: '0' });
const candidate = Object.assign({}, shared, parseFlags(get('--variant', '')));
const dirs = [];
for (let i = 0; i < args.length; i++) if (args[i] === '--replay-dir' && args[i + 1]) dirs.push(path.resolve(args[i + 1]));
if (!dirs.length) dirs.push(DIR, path.join(DIR, 'holdout'));
const quiet = args.includes('--quiet');
const limit = Number(get('--limit', 0)) || 0;
const mean = (xs) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);
const se = (xs) => { const m = mean(xs); return xs.length > 1 ? Math.sqrt(xs.reduce((n, x) => n + (x - m) ** 2, 0) / (xs.length - 1) / xs.length) : NaN; };
const pm = (xs) => (xs.length ? `${mean(xs) >= 0 ? '+' : ''}${mean(xs).toFixed(1)} ± ${se(xs).toFixed(1)}` : '-');
const cardStr = (c) => (c.isJoker ? (c.rank === 'BJ' ? '大王' : '小王') : ({ S: '♠', H: '♥', C: '♣', D: '♦' })[c.suit] + c.rank);
const cardsStr = (cs) => cs.map(cardStr).join(' ');
const key = (cs) => cs.map((c) => c.suit + c.rank).sort().join('|');

const classes = new Map();
const classOf = (flags) => {
  const k = JSON.stringify(flags);
  if (!classes.has(k)) classes.set(k, loadShared(flags));
  return classes.get(k);
};
const OnClass = classOf(candidate);

/** 从局面出完这一墩起到收局。humanMode='dealer'：真人座位由模仿庄家代打；'rec'：照录像（见文件头），recFrom 是录像里下一手的下标 */
function rollout(st, seat, first, flags, humanMode, rec, recFrom) {
  const attacker = new (classOf(flags))('normal'), dealer = imitationDealer({ product: true, flags });
  let s = transition(st, { type: 'PLAY', playerIdx: seat, cards: first, ts: 0 });
  let i = recFrom;
  for (let step = 0; s.phase === 'PLAYING' && step < 600; step++) {
    const turn = s.turnIdx;
    let cards = null;
    if (humanMode === 'rec' && s.players[turn].isHuman) {
      let j = i;
      while (rec && j < rec.actions.length && !(rec.actions[j].type === 'PLAY' && rec.actions[j].playerIdx === turn)) j++;
      const nx = rec && rec.actions[j];
      if (nx && nx.cards.every((id) => s.players[turn].hand.some((c) => c.id === id))) {
        const want = nx.cards.map((id) => s.players[turn].hand.find((c) => c.id === id));
        const v = validatePlay(s, turn, want);
        const played = (nx.played || []).map((id) => s.players[turn].hand.find((c) => c.id === id));
        if (v.ok || (!v.ok && v.errorCode === 'E102' && v.meta && v.meta.replacement && key(v.meta.replacement) === key(played))) { cards = want; i = j + 1; }
      }
    }
    if (!cards) cards = (s.players[turn].isHuman ? dealer : attacker).decidePlay(s, turn, null);
    s = transition(s, { type: 'PLAY', playerIdx: turn, cards, ts: 0 });
  }
  if (s.phase !== 'SCORING') throw new Error(`牌局没有收局（${s.phase}）`);
  return s.lastSettle;
}

const rows = [];
const stat = { points: 0, lead: 0, follow: 0, changedLead: 0, changedFollow: 0 };
let games = 0, msOff = 0, msOn = 0;
const t0 = Date.now();
for (const dir of dirs) {
  if (!fs.existsSync(dir)) { console.log(`跳过不存在的目录 ${dir}`); continue; }
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    if (limit && games >= limit) break;
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
    if (!rec.settlement) continue;
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    if (human !== rec.settlement.dealerIdx) continue;
    games++;
    const off = new (classOf(reference))('normal'), on = new OnClass('normal');
    for (let ai = 0; ai < rec.actions.length; ai++) {
      const a = rec.actions[ai];
      if (a.type === 'DEAL') continue;
      if (a.type !== 'PLAY') {
        st = a.type === 'BURY'
          ? transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) })
          : transition(st, a);
        continue;
      }
      const seat = a.playerIdx, cards = a.cards.map((id) => st.players[seat].hand.find((c) => c.id === id));
      const trick = st.currentTrick;
      if (seat !== human && legalMoves(st, seat).length > 1) {
        const ctx = on._buildCtx(st, seat);
        if (ctx.sdy.trumpWatch) { // 三条规则都只在三家无主时生效，别处开关前后必然相同
          const isLead = !trick || trick.plays.length === 0;
          stat.points++; if (isLead) stat.lead++; else stat.follow++;
          let t = Date.now(); const pOff = off.decidePlay(st, seat, null); msOff += Date.now() - t;
          t = Date.now(); const pOn = on.decidePlay(st, seat, null); msOn += Date.now() - t;
          if (key(pOff) !== key(pOn)) {
            let rule = isLead ? 'lead' : 'cover';
            if (!isLead && key(on._keepTopNoTrump(st, seat, ctx, legalMoves(st, seat), pOff)) !== key(pOff)) rule = 'top';
            const row = { file: f, actionIdx: ai, trick: st.completedTricks.length + 1, seat, rule,
              played: trick ? trick.plays.map((p) => `${p.playerIdx}:${cardsStr(p.cards)}`).join(' ') : '',
              contract: st.contractScore, dealerPts: st.completedTricks.filter((x) => x.winnerIdx === human).reduce((n, x) => n + x.points, 0),
              hand: st.players[seat].hand.map(cardStr).join(' '),
              reference: cardsStr(pOff), candidate: cardsStr(pOn) };
            for (const mode of ['dealer', 'rec']) {
              const r = rollout(st, seat, pOff, candidate, mode, rec, ai + 1), c = rollout(st, seat, pOn, candidate, mode, rec, ai + 1);
              row[`${mode}Reference`] = r.dealerPoints; row[`${mode}Candidate`] = c.dealerPoints;
              row[`${mode}Delta`] = c.dealerPoints - r.dealerPoints;
              row[`${mode}Attacker`] = r.attackerPoints; row[`${mode}AttackerC`] = c.attackerPoints;
            }
            rows.push(row);
            if (isLead) stat.changedLead++; else stat.changedFollow++;
            if (!quiet) console.log(`${f} 第 ${row.trick} 墩 座位 ${seat}${isLead ? ' 领出' : ` 跟[${row.played}]`} [${rule}] 庄家 ${row.dealerPts}/${row.contract} 手[${row.hand}]：参照 ${row.reference} → 代打 ${row.dealerReference} / 照录像 ${row.recReference}；候选 ${row.candidate} → 代打 ${row.dealerCandidate} / 照录像 ${row.recCandidate}`);
          }
        }
      }
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards });
    }
  }
}
const report = (label, d) => `${pm(d)}；变好 ${d.filter((x) => x < 0).length} / 不变 ${d.filter((x) => x === 0).length} / 变差 ${d.filter((x) => x > 0).length}；合计 ${d.reduce((n, x) => n + x, 0)}`;
console.log(`${dirs.map((x) => path.basename(x)).join(' + ')}：${games} 局真人当庄，三家无主的出牌点 ${stat.points} 个（领出 ${stat.lead}，跟牌 ${stat.follow}；${((Date.now() - t0) / 1000).toFixed(0)} 秒；参照共 ${(msOff / 1000).toFixed(1)} 秒，候选共 ${(msOn / 1000).toFixed(1)} 秒）；出牌不同的 ${rows.length} 手（领出 ${stat.changedLead}，跟牌 ${stat.changedFollow}），涉及 ${new Set(rows.map((x) => x.file)).size} 局`);
console.log(`  庄家终局分差（候选 − 参照）：代打 ${report('', rows.map((x) => x.dealerDelta))}`);
console.log(`                            照录像 ${report('', rows.map((x) => x.recDelta))}`);
for (const [rule, name] of [['lead', '领出'], ['top', '跟牌留顶张'], ['cover', '垫牌护张']]) {
  const rs = rows.filter((x) => x.rule === rule);
  if (!rs.length) continue;
  console.log(`  ${name} ${rs.length} 手：代打 ${report('', rs.map((x) => x.dealerDelta))}；照录像 ${report('', rs.map((x) => x.recDelta))}`);
}
for (const [m, name] of [['dealer', '代打'], ['rec', '照录像']]) {
  const val = (x, cand) => x[cand ? `${m}Candidate` : `${m}Reference`];
  const count = (pred) => (cand) => rows.filter((x) => pred(val(x, cand), x)).length;
  const sweeps = count((v) => v >= 200), made = count((v, x) => v >= x.contract);
  console.log(`  ${name}：满分 ${sweeps(false)} → ${sweeps(true)} 手；成庄 ${made(false)} → ${made(true)} 手`);
}
if (args.includes('--dump')) fs.writeFileSync(path.resolve(get('--dump', '')), JSON.stringify({ reference, candidate, stat, rows }, null, 1));
