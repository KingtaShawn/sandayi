/**
 * tools/human-style-calibrate.js —— 校准「真人风格」代理庄家（tools/human-style-dealer.js）。
 *
 * 用 replay-data 里真人当庄的完整局（合同、主牌照录像），让代理庄家坐在庄家位上对当前 AI 闲家重打，
 * 和真人自己打出来的结果（真人锚定重放，tools/replay-human-dealer.js 的口径）对比：
 * 庄家场均分、成庄数、闲家胜、庄家拿末墩率、领出类型分布、庄家领出赢墩率。代理和真人对不上，调参就没了参照。
 *
 * 四种口径：
 *   ai     AI 庄家，埋底照录像（只看打牌的差别）
 *   hplay  真人风格的领出 + 缺门跟牌，埋底照录像
 *   aifull AI 庄家，埋底也由 AI 自己埋
 *   hfull  真人风格（领出 + 缺门跟牌 + 埋底留分对）
 *
 * 用法：node tools/human-style-calibrate.js [--workers 4] [--dump <json>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { createRng } = require('../miniprogram/utils/random');
const { domainOf, pointsOf } = require('../miniprogram/engine/combo');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { dealerProfile } = require('./ai-arena');
const { humanStyleDealer, leadClass } = require('./human-style-dealer');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'replay-data');
const FILE = path.join(ROOT, 'miniprogram/ai/strategy-greedy.js');
const VARIANTS = ['ai', 'hplay', 'aifull', 'hfull'];
const mean = (xs) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);
const pct = (n, d) => (d ? (n / d * 100).toFixed(0) + '%' : '-');

function listFiles() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().filter((f) => {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      if (!rec.settlement) return false;
      return deserializeState(rec.initial).players.findIndex((p) => p.isHuman) === rec.settlement.dealerIdx;
    } catch (e) { return false; }
  });
}

/** 照录像走到出牌开始，同时留下埋底前的局面 */
function toStates(rec) {
  let st = deserializeState(rec.initial);
  let atBury = null;
  for (const a of rec.actions) {
    if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') return null;
    if (st.phase === 'PLAYING') return atBury ? { atBury, start: st } : null;
    if (st.phase === 'BURYING' && !atBury) atBury = st;
    st = a.type === 'BURY'
      ? transition(st, { type: 'BURY', playerIdx: a.playerIdx, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) })
      : transition(st, a);
  }
  return null;
}

/** 打完一局。庄家座位标成真人 → 闲家走线上真人当庄模式（受限共读）；opts.allAI：四家都是 AI（全 AI 对局） */
function playGame(start, seed, dealer, attacker, opts = {}) {
  let st = structuredClone(start);
  st.players.forEach((p, seat) => { p.isHuman = opts.allAI ? false : seat === st.dealerIdx; });
  const decide = dealer.decidePlay, leadClasses = [];
  let dealerLeads = 0, dealerLeadWins = 0;
  // 庄家墩内分的来源：自己的主/副牌分，闲家喂的主/副牌分
  const src = { ownT: 0, ownS: 0, fedT: 0, fedS: 0, wonLed: 0, wonOther: 0 };
  dealer.decidePlay = function (state, seat, rng) {
    const cards = decide.call(this, state, seat, rng);
    if (!state.currentTrick) leadClasses.push(leadClass(cards, state, seat));
    return cards;
  };
  for (let step = 0; step < 500 && st.phase === 'PLAYING'; step++) {
    const seat = st.turnIdx, before = st.completedTricks.length;
    const cards = (seat === st.dealerIdx ? dealer : attacker).decidePlay(st, seat, createRng(seed * 8191 + step * 31 + seat));
    st = transition(st, { type: 'PLAY', playerIdx: seat, cards, ts: 0 });
    if (st.completedTricks.length > before) {
      const t = st.completedTricks[before];
      if (t.plays[0].playerIdx === st.dealerIdx) dealerLeads++;
      if (t.winnerIdx === st.dealerIdx) {
        if (t.plays[0].playerIdx === st.dealerIdx) { dealerLeadWins++; src.wonLed++; } else src.wonOther++;
        for (const p of t.plays) {
          const mine = p.playerIdx === st.dealerIdx;
          for (const c of p.cards) {
            const pts = pointsOf([c], st.config);
            if (!pts) continue;
            const key = (domainOf(c, st.trumpInfo) === 'TRUMP' ? 'T' : 'S');
            src[(mine ? 'own' : 'fed') + key] += pts;
          }
        }
      }
    }
  }
  dealer.decidePlay = decide;
  if (st.phase !== 'SCORING') throw new Error(`牌局未结束 ${st.phase}`);
  const s = st.lastSettle, last = st.completedTricks[st.completedTricks.length - 1];
  if (s.dealerPoints + s.attackerPoints !== 200) throw new Error('分不守恒');
  return { win: s.winnerTeam === 'attackers', dealerPts: s.dealerPoints, contract: st.contractScore,
    bottomWon: last.winnerIdx === st.dealerIdx, ...src,
    trickPts: st.completedTricks.filter((t) => t.winnerIdx === st.dealerIdx).reduce((n, t) => n + t.points, 0),
    dealerLeads, dealerLeadWins, leadClasses };
}

/** 庄家自己埋底后再打 */
function withOwnBury(atBury, seed, dealer, attacker) {
  const cards = dealer.decideBury(atBury, atBury.dealerIdx, null);
  const hand = atBury.players[atBury.dealerIdx].hand;
  const st = transition(atBury, { type: 'BURY', playerIdx: atBury.dealerIdx, cards: cards.map((c) => hand.find((x) => x.id === c.id)), ts: 0 });
  if (st.phase !== 'PLAYING') throw new Error(`埋底后未进入出牌 ${st.phase}`);
  return playGame(st, seed, dealer, attacker);
}

function runRange(files) {
  const rows = [];
  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    const s = toStates(rec);
    if (!s) continue;
    const seed = 1000 + rows.length, res = {};
    for (const v of VARIANTS) {
      const base = dealerProfile(FILE, 'normal');
      const dealer = v.startsWith('h') ? humanStyleDealer(base, { bury: v === 'hfull' }) : base;
      res[v] = v.endsWith('full') ? withOwnBury(s.atBury, seed, dealer, new SharedAttackStrategy('normal'))
        : playGame(s.start, seed, dealer, new SharedAttackStrategy('normal'));
    }
    rows.push({ f, res });
  }
  return rows;
}

function report(rows) {
  const lines = [`${rows.length} 局`];
  for (const v of VARIANTS) {
    const rs = rows.map((r) => r.res[v]);
    const leads = rs.flatMap((r) => r.leadClasses), byCls = new Map();
    for (const k of leads) byCls.set(k, (byCls.get(k) || 0) + 1);
    const top = [...byCls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 7).map(([k, n]) => `${k} ${pct(n, leads.length)}`).join(' | ');
    lines.push(`[${v}] 庄家场均 ${mean(rs.map((r) => r.dealerPts)).toFixed(1)} | 成庄 ${rs.filter((r) => r.dealerPts >= r.contract).length} | 闲家胜 ${rs.filter((r) => r.win).length} | 庄家拿末墩 ${rs.filter((r) => r.bottomWon).length} | 庄家墩内分均 ${mean(rs.map((r) => r.trickPts)).toFixed(1)} | 庄家场均领出 ${mean(rs.map((r) => r.dealerLeads)).toFixed(1)} 次、赢墩率 ${pct(rs.reduce((n, r) => n + r.dealerLeadWins, 0), rs.reduce((n, r) => n + r.dealerLeads, 0))}`);
    if (rs.every((r) => r.ownT !== undefined)) {
      lines.push(`      墩内分来源：自己的主牌分 ${mean(rs.map((r) => r.ownT)).toFixed(1)}、副牌分 ${mean(rs.map((r) => r.ownS)).toFixed(1)}；闲家喂的主牌分 ${mean(rs.map((r) => r.fedT)).toFixed(1)}、副牌分 ${mean(rs.map((r) => r.fedS)).toFixed(1)}；赢下自己领的墩 ${mean(rs.map((r) => r.wonLed)).toFixed(1)}、别人领的墩 ${mean(rs.map((r) => r.wonOther)).toFixed(1)}`);
    }
    lines.push(`      领出类别：${top}`);
  }
  return lines.join('\n');
}

// 只在本工具自己起的线程里跑（别的工具的线程 require 本文件只为拿 toStates / playGame）
if (!isMainThread && workerData && workerData.calibrate) {
  parentPort.postMessage(runRange(workerData.files));
} else if (require.main === module) {
  const args = process.argv.slice(2);
  const workers = Number(args.includes('--workers') ? args[args.indexOf('--workers') + 1] : 4);
  const files = listFiles(), t0 = Date.now();
  const chunks = Array.from({ length: workers }, () => []);
  files.forEach((f, i) => chunks[i % workers].push(f));
  Promise.all(chunks.map((part) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { files: part, calibrate: true } });
    w.on('message', resolve);
    w.on('error', reject);
  }))).then((parts) => {
    const rows = parts.flat();
    console.log(report(rows));
    console.log(`耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
    if (args.includes('--dump')) fs.writeFileSync(path.resolve(args[args.indexOf('--dump') + 1]), JSON.stringify(rows));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}

module.exports = { runRange, toStates, playGame, report };
