/**
 * tools/human-dealer-regret.js —— 真人锚定重放下，AI 闲家每个决策的「全替代重放」。
 *
 * 对 replay-data 里真人当庄的每个完整局：先用当前 AI 闲家走一遍真人锚定重放
 * （口径同 replay-human-dealer.js：真人第 k 次出牌照录像，不合法时才由 AI 代打），
 * 记下这条实际牌路上闲家的每一个决策点；然后从每个决策点的局面出发，把每种不同的
 * 合法出牌分别强制打出去、其余照锚定口径打到底（真人后续仍照录像），记庄家终局分。
 *   增益 = 实选的庄家终局分 − 替代的庄家终局分（正数 = 这个替代对闲家更好）。
 * 这是事后口径（含不可知成分），用来定位「对这位真人庄家」闲家哪类决策亏分，
 * 并与「随机换一个候选」的基线对照，避免把运气当成失误。
 *
 * 注意：结果同样受真人锚定的偏差影响（闲家换一步，真人后面的录像出牌就对不上局面），
 * 「换一步就翻盘」不能当证据（见 docs/AI-LONG-TERM-UPGRADE.md 12-17 §4、§5）。
 *
 * 用法：node tools/human-dealer-regret.js [--workers 6] [--maxalts 8] [--kinds lead,follow]
 *         [--lost] [--limit N] [--role attacker|dealer] [--flags AI_S11=0,…] [--dump <json>]
 *   --lost  只看闲家输的局；--kinds 默认 lead,follow（跟牌只看带分/用主/张数有差别的决策，
 *          以及「出了级牌/王而另有更小的主可跟」的决策）；--role dealer 改为评估真人领出：
 *          真人每次与 AI 庄家选择不同的领出，换成 AI 的领出重放（真人后续仍照录像）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { validatePlay, legalMoves } = require('../miniprogram/engine/validate');
const { domainOf, pointsOf, parseCombo, strengthInDomain } = require('../miniprogram/engine/combo');
const { playKey } = require('../miniprogram/ai/hand-plan');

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

const toCards = (st, seat, ids) => ids.map((id) => st.players[seat].hand.find((c) => c.id === id));
const humanCards = (st, seat, a) => {
  const cs = (a.cards || []).map((id) => st.players[seat].hand.find((c) => c.id === id));
  if (!cs.every(Boolean)) return null;
  const v = validatePlay(st, seat, cs);
  return v.ok || v.errorCode === 'E102' ? cs : null;
};

/** AI 出牌；策略抛异常时记下来并用第一个合法走法续打，不让整批重放中断。 */
function decide(ai, st, seat, errs, f) {
  try {
    return ai.decidePlay(st, seat, null);
  } catch (e) {
    errs.push({ f, trickNo: st.completedTricks.length + 1, seat, msg: String(e.message) });
    return legalMoves(st, seat)[0];
  }
}

/** 真人锚定口径下打到底；forced 为本决策强制打出的牌。返回庄家终局分等。 */
function playOut(st, k, hp, ai, human, forcedSeat, forcedCards, errs, f) {
  st = transition(st, { type: 'PLAY', playerIdx: forcedSeat, cards: forcedCards });
  let guard = 0;
  while (st.phase === 'PLAYING' && guard++ < 600) {
    const seat = st.turnIdx;
    let cards = null;
    if (seat === human) {
      const a = hp[k++];
      if (a) cards = humanCards(st, seat, a);
    }
    if (!cards) cards = decide(ai, st, seat, errs, f);
    st = transition(st, { type: 'PLAY', playerIdx: seat, cards });
  }
  const s = st.lastSettle;
  return { dp: s.dealerPoints, made: s.dealerPoints >= s.contractScore, bottomWon: st.completedTricks[st.completedTricks.length - 1].winnerIdx === human };
}

function runRange(files, opts) {
  const ai = new (loadStrategy(opts.flags))('normal');
  const out = [], errs = [];
  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    if (!rec.settlement) continue;
    let st = deserializeState(rec.initial);
    const human = st.players.findIndex((p) => p.isHuman);
    if (human !== rec.settlement.dealerIdx) continue;
    const hp = rec.actions.filter((a) => a.type === 'PLAY' && a.playerIdx === human);
      let i = 0, guard = 0;
      while (st.phase !== 'PLAYING' && guard++ < 60) {
        const a = rec.actions[i++];
        if (!a) break;
        st = a.type === 'BURY' ? transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) }) : transition(st, a);
      }
      if (st.phase !== 'PLAYING') continue;
      const st0 = st, ti = st.trumpInfo, cfg = st.config, contract = st.contractScore, trump = ti.trumpSuit;
      const playedTrumps = (state) => state.completedTricks.reduce((n, t) => n + t.plays.reduce((m, p) => m + p.cards.filter((c) => domainOf(c, ti) === 'TRUMP').length, 0), 0)
        + (state.currentTrick ? state.currentTrick.plays.reduce((m, p) => m + p.cards.filter((c) => domainOf(c, ti) === 'TRUMP').length, 0) : 0);
      // 第一遍：实际牌路
      const plays = [], decisions = [];
      let k = 0, cur = null;
      while (st.phase === 'PLAYING' && guard++ < 1500) {
        const seat = st.turnIdx, isNew = !st.currentTrick;
        if (isNew) cur = { no: st.completedTricks.length + 1, dealerPts: st.completedTricks.reduce((n, t) => n + (t.winnerIdx === human ? t.points : 0), 0) };
      const kBefore = k;
      let cards, mine = null, humanLeadAlt = null;
      if (seat === human) {
        const a = hp[k++];
        if (a) cards = humanCards(st, seat, a);
        const verbatim = !!cards;
        if (!cards) cards = decide(ai, st, seat, errs, f);
        // --role dealer：真人这次领出与 AI 庄家的选择不同时，把 AI 的领出作为替代去重放，
        // 量「真人这一步领出相对 AI 庄家的选择」让庄家多拿/少拿多少（评估真人领出的合理性）
        if (opts.role === 'dealer' && isNew && verbatim) {
          const aiLead = decide(ai, st, seat, errs, f);
          if (playKey(aiLead) !== playKey(cards)) humanLeadAlt = aiLead;
        }
      } else {
        cards = decide(ai, st, seat, errs, f);
        mine = cards;
      }
      if (humanLeadAlt) {
        const hand = st.players[seat].hand;
        decisions.push({ idx: plays.length, k: kBefore + 1, seat, trickNo: cur.no, h: hand.length, isLead: true, spendTop: false, role: 'dealer',
          ctx: { dealerPts: cur.dealerPts, contract, bottomPts: st.bottomPoints, trump, dealerTrumps: hand.filter((c) => domainOf(c, ti) === 'TRUMP').length,
            myTrumps: hand.filter((c) => domainOf(c, ti) === 'TRUMP').length, myPts: hand.reduce((n, c) => n + pointsOf([c], cfg), 0), trickPts: 0, trickPlays: 0 },
          chosen: cards.map((c) => c.id), alts: [{ cards: humanLeadAlt.map((c) => c.id) }] });
      }
      if (mine) {
        const cands = [];
        const seen = new Set();
        for (const cs of legalMoves(st, seat)) { const key = playKey(cs); if (seen.has(key)) continue; seen.add(key); cands.push(cs); }
        const trick = st.currentTrick;
        const sig = (cs) => `${pointsOf(cs, cfg)}|${cs.some((c) => domainOf(c, ti) === 'TRUMP')}|${cs.length}`;
        const kinds = opts.kinds;
        const isLead = isNew;
        // 跟牌只看有实质差别的决策：带分/用主/张数不同，或实选出了级牌/王而另有更小的主可跟（「顶主现在花还是留」）
        const topTrump = (cs) => cs.some((c) => domainOf(c, ti) === 'TRUMP' && strengthInDomain(c, ti) >= 970);
        const spendTop = !isLead && topTrump(mine) && cands.some((cs) => playKey(cs) !== playKey(mine) && cs.every((c) => domainOf(c, ti) === 'TRUMP')
          && Math.max(...cs.map((c) => strengthInDomain(c, ti))) < 970 && cs.length === mine.length);
        const take = cands.length >= 2 && (isLead ? kinds.includes('lead') : kinds.includes('follow') && (spendTop || new Set(cands.map(sig)).size >= 2));
        if (take) {
          const chosen = playKey(mine);
          let alts = cands.filter((cs) => playKey(cs) !== chosen);
          if (alts.length > opts.maxalts) {
            const step = alts.length / opts.maxalts, picked = [];
            for (let j = 0; j < opts.maxalts; j++) picked.push(alts[Math.floor(j * step)]);
            alts = picked;
          }
          const lead = trick && trick.plays.length ? trick.plays[0] : null;
          const leadCombo = trick && trick.plays.length ? trick.leadCombo : null;
          const hand = st.players[seat].hand, myTrumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP').length;
          decisions.push({ idx: plays.length, k, seat, trickNo: cur.no, h: hand.length, isLead, spendTop,
            ctx: { dealerPts: cur.dealerPts, contract, bottomPts: st.bottomPoints, trump, dealerTrumps: st.players[human].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length,
              unseenTrumps: 36 - myTrumps - playedTrumps(st), myTrumps, myPts: hand.reduce((n, c) => n + pointsOf([c], cfg), 0),
              leadSeat: lead ? lead.playerIdx : null, leadIsDealer: lead ? lead.playerIdx === human : null,
              leadTrump: leadCombo ? leadCombo.isTrump : null, leadType: leadCombo ? leadCombo.type : null, leadN: leadCombo ? leadCombo.n : null,
              trickPts: trick ? trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0) : 0,
              trickPlays: trick ? trick.plays.length : 0,
              void: !!(leadCombo && !leadCombo.isTrump && !hand.some((c) => domainOf(c, ti) === leadCombo.suit)) },
            chosen: mine.map((c) => c.id),
            alts: alts.map((cs) => ({ cards: cs.map((c) => c.id) })) });
        }
      }
      const before = st.completedTricks.length;
      st = transition(st, { type: 'PLAY', playerIdx: seat, cards });
      const played = (st.completedTricks.length > before ? st.completedTricks[before].plays : st.currentTrick.plays).slice(-1)[0].cards;
      plays.push({ seat, ids: played.map((c) => c.id) });
    }
    const s = st.lastSettle;
    const made = s.dealerPoints >= s.contractScore;
    if (opts.lost && !made) continue;
    // 第二遍：逐决策点从开局局面重建到该决策，重放各替代
    const strOf = (id) => {
      if (id[1] === 'J') return id.endsWith('BJ') ? 1000 : 990;
      const v = { '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13, 'A': 14 }[id.slice(2)];
      return id[1] === trump ? 900 + v : v;
    };
    const rich = (cards) => {
      const tr = cards.every((id) => id[1] === 'J' || id.slice(2) === '2' || id[1] === trump);
      const same = cards.length === 2 && cards[0].slice(1) === cards[1].slice(1);
      return { pts: cards.reduce((n, id) => n + (id.endsWith('10') || id.endsWith('K') ? 10 : id.endsWith('5') ? 5 : 0), 0), n: cards.length,
        trump: tr, type: cards.length === 1 ? 'single' : same ? 'pair' : 'throw', str: Math.max(...cards.map(strOf)) };
    };
    st = st0;
    let cursor = 0;
    for (const d of decisions) {
      while (cursor < d.idx) { st = transition(st, { type: 'PLAY', playerIdx: plays[cursor].seat, cards: toCards(st, plays[cursor].seat, plays[cursor].ids) }); cursor++; }
      const base = { f, seat: d.seat, trickNo: d.trickNo, h: d.h, isLead: d.isLead, spendTop: !!d.spendTop, role: d.role || 'attacker', ctx: d.ctx, chosen: Object.assign({ cards: d.chosen }, rich(d.chosen)),
        final: { dp: s.dealerPoints, made } };
      const alts = [];
      for (const a of d.alts) {
        const cs = toCards(st, d.seat, a.cards);
        const r = playOut(st, d.k, hp, ai, human, d.seat, cs, errs, f);
        alts.push(Object.assign({ cards: a.cards }, rich(a.cards), { dp: r.dp, made: r.made, bottomWon: r.bottomWon }));
      }
      out.push(Object.assign(base, { alts }));
    }
  }
  return { rows: out, errs };
}

if (!isMainThread) {
  parentPort.postMessage(runRange(workerData.files, workerData.opts));
} else {
  const get = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const flags = {};
  for (const kv of (get('--flags', '') || '').split(',')) { if (!kv) continue; const [k, v] = kv.split('='); flags[k.trim()] = v; }
  const opts = { flags, maxalts: Number(get('--maxalts', 8)), kinds: (get('--kinds', 'lead,follow') || '').split(','), lost: process.argv.includes('--lost'), role: get('--role', 'attacker') };
  const workers = Number(get('--workers', 6)), dump = get('--dump', null), limit = Number(get('--limit', 0));
  let all = fs.readdirSync(DIR).filter((x) => x.endsWith('.json')).sort();
  if (limit) all = all.slice(0, limit);
  const t0 = Date.now(), rows = [], errors = [];
  let live = 0, next = 0, done = 0;
  const spawn = () => {
    const per = Math.ceil(all.length / workers);
    const w = new Worker(__filename, { workerData: { files: all.slice(next, next + per), opts } });
    next += per; live++;
    w.on('message', (res) => { rows.push(...res.rows); errors.push(...res.errs); });
    w.on('error', (e) => { console.error('worker error', e); process.exitCode = 1; });
    w.on('exit', () => { live--; if (live === 0) finish(); });
  };
  const finish = () => {
    if (errors.length) console.log('AI 出牌异常 ' + errors.length + ' 次（已用合法走法续打）：' + errors.slice(0, 5).map((e) => e.f.slice(3, 11) + ' 第' + e.trickNo + '墩 ' + e.msg).join('；'));
    const n = rows.length, g = rows.map((r) => Math.max(...r.alts.map((a) => r.final.dp - a.dp)));
    console.log(`决策 ${n} 个（${new Set(rows.map((r) => r.f)).size} 局），替代 ${rows.reduce((a, r) => a + r.alts.length, 0)} 次重放，耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
    console.log(`  事后最好替代的平均增益 ${(g.reduce((a, b) => a + b, 0) / n).toFixed(2)}；有更好替代的决策 ${g.filter((x) => x > 0).length} 个`);
    if (dump) fs.writeFileSync(dump, JSON.stringify(rows));
  };
  for (let i = 0; i < workers; i++) if (next < all.length) spawn();
}
