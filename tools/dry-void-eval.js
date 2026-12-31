/**
 * tools/dry-void-eval.js —— S27（庄家已示缺的副门「大家都没分」就不攻）的定点评估：开关前后改了哪些领出、改了之后庄家终局分差多少。
 *
 * 真人当庄的录像沿录像重放，在 AI 闲家每个「领出、手里不止一种合法领出、且手里有庄家已示缺那门的牌」的决策点上比较两版策略
 * （缺省：参照 = AI_S27=0，候选 = 开 S27；--variant 给候选别的开关，如 "AI_S27_BOTTOM_FEW=0.6"；--oracle 把候选判「这门有没有分」
 * 换成上帝视角——三个闲家手里这门真实的分，量用户这条规则的上界，只是分析用，不是能上线的版本）。
 * 两版领出不同的，从同一局面分别出这两手、其余照候选这一版策略打到收局，比庄家终局分。真人座位两种续法各算一遍：
 *   代打 —— 产品路径的模仿庄家；
 *   照录像 —— 真人接下来在录像里的出牌只要还合法就照出，不合法时改由模仿庄家代打。
 * 庄家终局分差（候选 − 参照）：负 = 对闲家好。单手的差有噪声，看的是合计和「变好 / 不变 / 变差」的个数、满分手数的变化。
 * 另外统计两版最终领出里「往庄家示缺门领出」的手数（按上帝视角这门到底有没有分拆开），和这些领出是不是贪心首选（不是的话是
 * 后面的模仿 / 让牌 / 推演改出来的）。replay-data/ 不在本机时先跑 node tools/fetch-replays.js。
 *
 * 用法：node tools/dry-void-eval.js [--replay-dir replay-data] [--variant "AI_S27_BOTTOM_FEW=0.6"] [--oracle] [--flags "AI_S21=0,…"]
 *          [--dump <json>] [--quiet] [--limit 60] [--shard 0/2]
 *   --replay-dir 可重复，每个目录顶层带结算、真人当庄的牌都算；--flags 是两版共有的其它开关；--limit 只跑前 N 局；
 *   --shard i/n 只跑按文件名哈希落到第 i 份的牌（多开进程用，最后把 dump 合并看）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'replay-data');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { domainOf, pointsOf, parseCombo } = require('../miniprogram/engine/combo');
const { pointValue } = require('../miniprogram/engine/card');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { loadShared, imitationDealer } = require('./human-imitation');

const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
/** "A=0,B=1" → { A: '0', B: '1' }（不带 = 的当成 =1） */
const parseFlags = (s) => Object.fromEntries(String(s || '').split(/[;,]/).map((kv) => kv.trim()).filter(Boolean)
  .map((kv) => { const i = kv.indexOf('='); return i < 0 ? [kv, '1'] : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]; }));
const shared = parseFlags(get('--flags', ''));
const reference = Object.assign({}, shared, { AI_S27: '0' });
const candidate = Object.assign({}, shared, parseFlags(get('--variant', '')), { AI_S27: '1' });
const oracle = args.includes('--oracle');
const dirs = [];
for (let i = 0; i < args.length; i++) if (args[i] === '--replay-dir' && args[i + 1]) dirs.push(path.resolve(args[i + 1]));
if (!dirs.length) dirs.push(DIR, path.join(DIR, 'holdout'));
const quiet = args.includes('--quiet');
const limit = Number(get('--limit', 0)) || 0;
const shard = String(get('--shard', '')).split('/').map(Number);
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
if (oracle) {
  // 上帝视角：三个闲家手里这门真实的分（含领出者自己的）
  OnClass.prototype._voidSuitLivePoints = function (state, playerIdx, suit) {
    let pts = 0;
    for (let s = 0; s < 4; s++) {
      if (s === state.sanDaYiTeams.dealer) continue;
      for (const c of state.players[s].hand) if (domainOf(c, state.trumpInfo) === suit) pts += pointValue(c, state.config);
    }
    return pts;
  };
}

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

const rows = [], leads = { reference: [], candidate: [] };
const stat = { points: 0, changed: 0 };
let games = 0, msOff = 0, msOn = 0;
const t0 = Date.now();
for (const dir of dirs) {
  if (!fs.existsSync(dir)) { console.log(`跳过不存在的目录 ${dir}`); continue; }
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    if (limit && games >= limit) break;
    if (shard.length === 2 && shard[1] > 1) {
      let h = 0; for (let i = 0; i < f.length; i++) h = (h * 31 + f.charCodeAt(i)) >>> 0;
      if (h % shard[1] !== shard[0]) continue;
    }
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
      const trick = st.currentTrick, ti = st.trumpInfo;
      const isLead = !trick || trick.plays.length === 0;
      const cands = isLead && seat !== human ? legalMoves(st, seat) : null;
      if (cands && cands.length > 1) {
        const ctx = on._buildCtx(st, seat);
        const voidSuits = [...ctx.sdy.voids.dealer].filter((s) => s !== 'TRUMP');
        const holdsVoid = voidSuits.some((s) => st.players[seat].hand.some((c) => domainOf(c, ti) === s));
        if (holdsVoid) { // S27 只改庄家示缺那门的领出分，别处开关前后必然相同
          stat.points++;
          let t = Date.now(); const pOff = off.decidePlay(st, seat, null); msOff += Date.now() - t;
          t = Date.now(); const pOn = on.decidePlay(st, seat, null); msOn += Date.now() - t;
          const dealerIdx = ctx.sdy.dealerIdx;
          const suitOf = (cs) => { const co = parseCombo(cs, ti, st.config); return co && !co.isTrump ? co.suit : null; };
          // 上帝视角：三个闲家手里这一门真实的分
          const truePts = (suit) => {
            let pts = 0;
            for (let s = 0; s < 4; s++) {
              if (s === dealerIdx) continue;
              for (const c of st.players[s].hand) if (domainOf(c, ti) === suit) pts += pointValue(c, st.config);
            }
            return pts;
          };
          const info = (cs, who, c) => {
            const suit = suitOf(cs);
            if (!suit || !voidSuits.includes(suit)) return null;
            const gTop = legalMoves(st, seat).map((x) => ({ x, s: who._scoreLead(st, seat, x, c) })).sort((p, q) => q.s - p.s)[0].x;
            return { suit, played: cardsStr(cs), truePts: truePts(suit), live: who._voidSuitLivePoints(st, seat, suit, c),
              unseen: c.knowledge ? c.knowledge.domains.get(suit).unseenPoints : null, greedyTop: key(gTop) === key(cs), trick: st.completedTricks.length + 1, file: f, actionIdx: ai,
              banned: who._voidAttackBanned(st, seat, suit, c), hand: st.players[seat].hand.length, canRuff: who._dealerCanRuff(parseCombo(cs, st.trumpInfo, st.config), c) };
          };
          const rInfo = info(pOff, off, off._buildCtx(st, seat)), cInfo = info(pOn, on, ctx);
          if (rInfo) leads.reference.push(rInfo);
          if (cInfo) leads.candidate.push(cInfo);
          if (key(pOff) !== key(pOn)) {
            stat.changed++;
            const row = { file: f, actionIdx: ai, trick: st.completedTricks.length + 1, seat, hand: st.players[seat].hand.length,
              contract: st.contractScore, dealerPts: st.completedTricks.filter((x) => x.winnerIdx === human).reduce((n, x) => n + x.points, 0),
              handCards: st.players[seat].hand.map(cardStr).join(' '), reference: cardsStr(pOff), candidate: cardsStr(pOn),
              referenceVoid: !!rInfo, candidateVoid: !!cInfo, referencePts: rInfo ? rInfo.truePts : null, candidatePts: cInfo ? cInfo.truePts : null,
              referenceGreedy: rInfo ? rInfo.greedyTop : null, candidateGreedy: cInfo ? cInfo.greedyTop : null,
              referenceLive: rInfo ? rInfo.live : null, referenceUnseen: rInfo ? rInfo.unseen : null };
            for (const mode of ['dealer', 'rec']) {
              const r = rollout(st, seat, pOff, candidate, mode, rec, ai + 1), c = rollout(st, seat, pOn, candidate, mode, rec, ai + 1);
              row[`${mode}Reference`] = r.dealerPoints; row[`${mode}Candidate`] = c.dealerPoints;
              row[`${mode}Delta`] = c.dealerPoints - r.dealerPoints;
            }
            rows.push(row);
            if (!quiet) console.log(`${f} 第 ${row.trick} 墩 座位 ${seat} ${row.hand} 张 庄家 ${row.dealerPts}/${row.contract}：参照 ${row.reference}${rInfo ? `[示缺门，闲家手里这门的分 ${rInfo.truePts}，估 ${rInfo.live.toFixed(1)}，未见 ${rInfo.unseen}${rInfo.greedyTop ? '' : '，非贪心首选'}]` : ''} → 代打 ${row.dealerReference} / 照录像 ${row.recReference}；候选 ${row.candidate}${cInfo ? '[示缺门]' : ''} → 代打 ${row.dealerCandidate} / 照录像 ${row.recCandidate}`);
          }
        }
      }
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards });
    }
  }
}
const report = (label, d) => `${pm(d)}；变好 ${d.filter((x) => x < 0).length} / 不变 ${d.filter((x) => x === 0).length} / 变差 ${d.filter((x) => x > 0).length}；合计 ${d.reduce((n, x) => n + x, 0)}`;
console.log(`${dirs.map((x) => path.basename(x)).join(' + ')}${shard.length === 2 ? `（第 ${shard[0] + 1}/${shard[1]} 份）` : ''}：${games} 局真人当庄，手里有庄家示缺门牌的领出点 ${stat.points} 个（${((Date.now() - t0) / 1000).toFixed(0)} 秒；参照共 ${(msOff / 1000).toFixed(0)} 秒，候选共 ${(msOn / 1000).toFixed(0)} 秒）；领出不同的 ${rows.length} 手，涉及 ${new Set(rows.map((x) => x.file)).size} 局`);
for (const [name, ls] of [['参照', leads.reference], ['候选', leads.candidate]]) {
  const dry = ls.filter((x) => x.truePts === 0), wet = ls.filter((x) => x.truePts > 0);
  console.log(`  ${name}往庄家示缺门领出 ${ls.length} 手：闲家手里这门没分的 ${dry.length}（贪心首选 ${dry.filter((x) => x.greedyTop).length}），有分的 ${wet.length}（贪心首选 ${wet.filter((x) => x.greedyTop).length}）`);
  if (name === '候选') {
    const banned = dry.filter((x) => x.banned), allowed = dry.filter((x) => !x.banned);
    console.log(`    候选没分还领的 ${dry.length} 手里：按规则不该领的（估着没分、没队友示缺）${banned.length}，例外放行的（有队友示缺这门 / 估着还有分）${allowed.length}`);
    console.log(`    不该领的 ${banned.length} 手：贪心首选 ${banned.filter((x) => x.greedyTop).length}，后级改出来的 ${banned.filter((x) => !x.greedyTop).length}；手牌 ≤2 张 ${banned.filter((x) => x.hand <= 2).length}，3～4 张 ${banned.filter((x) => x.hand >= 3 && x.hand <= 4).length}，5～10 张 ${banned.filter((x) => x.hand >= 5 && x.hand <= 10).length}，11 张以上 ${banned.filter((x) => x.hand >= 11).length}；庄家能将吃 ${banned.filter((x) => x.canRuff).length}`);
  }
}
console.log(`  庄家终局分差（候选 − 参照）：代打 ${report('', rows.map((x) => x.dealerDelta))}`);
console.log(`                            照录像 ${report('', rows.map((x) => x.recDelta))}`);
for (const [pred, name] of [[(x) => x.referenceVoid && x.referencePts === 0, '参照领的是没人有分的示缺门'], [(x) => x.referenceVoid && x.referencePts > 0, '参照领的是有人有分的示缺门'], [(x) => !x.referenceVoid, '参照领的不是示缺门（贪心首选原来是被禁的那一手，S18 / 中盘推演的起点跟着变）']]) {
  const rs = rows.filter(pred);
  if (!rs.length) continue;
  console.log(`  ${name} ${rs.length} 手：代打 ${report('', rs.map((x) => x.dealerDelta))}；照录像 ${report('', rs.map((x) => x.recDelta))}`);
}
for (const [m, name] of [['dealer', '代打'], ['rec', '照录像']]) {
  const val = (x, cand) => x[cand ? `${m}Candidate` : `${m}Reference`];
  const count = (pred) => (cand) => rows.filter((x) => pred(val(x, cand), x)).length;
  const sweeps = count((v) => v >= 200), made = count((v, x) => v >= x.contract);
  console.log(`  ${name}：满分 ${sweeps(false)} → ${sweeps(true)} 手；成庄 ${made(false)} → ${made(true)} 手`);
}
if (args.includes('--dump')) fs.writeFileSync(path.resolve(get('--dump', '')), JSON.stringify({ reference, candidate, oracle, stat, leads, rows }, null, 1));
