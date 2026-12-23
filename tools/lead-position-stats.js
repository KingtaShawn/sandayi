/**
 * tools/lead-position-stats.js —— 描述性统计：录像里闲家拿到牌权以后领了什么，按领出的人相对庄家的位置拆开。
 * 只读录像、不改策略；用来看「真人在什么局面领什么」，给策略改动找依据（S21 就是据此改成「庄家的下家先出 A」）。
 *
 * 分三组：真人当闲家时的真人领出、同一局里 AI 闲家的领出、真人坐庄时 AI 闲家的领出。
 * 每次领出记：相对庄家的位置（上家 = 庄家第 2 个出，对家 = 第 3 个，下家 = 庄家末家）、单张 / 对子 / 甩牌 / 主牌、
 * 那一门到这一墩为止出没出过、单张是不是 A、这一墩闲家赢没赢、赢了多少分。
 *
 * 用法：node tools/lead-position-stats.js [--replay-dir "replay-data;replay-data/holdout"] [--out <txt>]
 *   没有结算的录像不计。replay-data/ 不在本机时先跑 node tools/fetch-replays.js。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { domainOf, parseCombo } = require('../miniprogram/engine/combo');

const ROOT = path.join(__dirname, '..');
const GROUPS = ['真人闲家', '同局的 AI 闲家', 'AI 闲家（真人坐庄）'];
const SEAT_NAME = ['', '上家（庄家第 2 个出）', '对家（庄家第 3 个出）', '下家（庄家末家）'];
const TYPE_NAME = { single: '单张', pair: '对子', throw: '甩牌', trump: '主牌' };

/** 重放一个录像文件，返回里面闲家的每一次领出；没有结算的、开局时间晚于 before 的返回 [] */
function leadRows(dir, file, before) {
  const rec = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  if (!rec.settlement) return [];
  if (before !== undefined && rec.startedAt > before) return [];
  let st = deserializeState(rec.initial);
  const human = st.players.findIndex((p) => p.isHuman), d = rec.settlement.dealerIdx;
  for (const a of rec.actions) {
    if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') break;
    st = a.type === 'BURY' || a.type === 'PLAY'
      ? transition(st, { ...a, cards: a.cards.map((id) => st.players[a.playerIdx].hand.find((c) => c.id === id)) }) : transition(st, a);
  }
  if (st.phase !== 'SCORING') return [];
  const ti = st.trumpInfo, order = st.playOrder || [0, 1, 2, 3], played = { S: 0, H: 0, C: 0, D: 0 };
  const who = human >= 0 && human !== d ? '真人坐庄的局' : 'AI 坐庄的局';
  const tricks = st.completedTricks;
  // 整局重放完手牌已经空了：领出第 i 墩时手里有没有某门的 A，用「从第 i 墩起（含）这家还会打出的这门 A」倒着数
  const aceAhead = Array.from({ length: tricks.length + 1 }, () => st.players.map(() => ({ S: 0, H: 0, C: 0, D: 0 })));
  for (let i = tricks.length - 1; i >= 0; i--) {
    st.players.forEach((_, seat) => Object.assign(aceAhead[i][seat], aceAhead[i + 1][seat]));
    for (const p of tricks[i].plays) for (const c of p.cards) {
      if (!c.isJoker && c.rank === 'A' && aceAhead[i][p.playerIdx][c.suit] !== undefined) aceAhead[i][p.playerIdx][c.suit]++;
    }
  }
  const rows = [];
  tricks.forEach((t, i) => {
    const lead = t.plays[0];
    if (lead.playerIdx !== d) {
      const combo = parseCombo(lead.cards, ti, st.config), trump = !combo || combo.isTrump;
      const kind = trump ? 'trump' : combo.type === 'single' ? 'single' : combo.type === 'pair' ? 'pair' : 'throw';
      const won = t.winnerIdx !== d;
      rows.push({
        who: who === 'AI 坐庄的局' ? 'AI 闲家（真人坐庄）' : lead.playerIdx === human ? '真人闲家' : '同局的 AI 闲家',
        k: (order.indexOf(d) - order.indexOf(lead.playerIdx) + order.length) % order.length,
        kind, fresh: !trump && played[combo.suit] === 0,
        isAce: kind === 'single' && !lead.cards[0].isJoker && lead.cards[0].rank === 'A',
        heldAce: !trump && aceAhead[i][lead.playerIdx][combo.suit] > 0,
        won, pts: won ? t.points : 0, deal: file,
      });
    }
    for (const p of t.plays) for (const c of p.cards) {
      const dom = domainOf(c, ti);
      if (dom !== 'TRUMP') played[dom]++;
    }
  });
  return rows;
}

/** 读一个或多个录像目录（分号分隔）；before 给了就只算开局时间不晚于它的录像（台账里的数是某一次拉取的快照） */
function collect(dirs, before) {
  const rows = [];
  for (const dir of dirs) {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) rows.push(...leadRows(dir, f, before));
  }
  return rows;
}

const pct = (n, d) => (d ? (100 * n / d).toFixed(1) + '%' : '-');
const mean = (xs) => xs.reduce((sum, x) => sum + x, 0) / (xs.length || 1);
const stat = (xs) => `闲家赢 ${pct(xs.filter((r) => r.won).length, xs.length).padStart(6)} 每次 ${mean(xs.map((r) => r.pts)).toFixed(1)} 分`;

/** 把领出记录汇总成文字（纯函数，rows 来自 collect） */
function summarize(rows) {
  const out = [];
  for (const who of GROUPS) {
    const R = rows.filter((r) => r.who === who), deals = new Set(R.map((r) => r.deal)).size;
    out.push(`=== ${who}：${deals} 副牌，领出 ${R.length} 次（场均 ${(R.length / (deals || 1)).toFixed(1)}）`);
    for (const k of ['single', 'pair', 'throw', 'trump']) {
      const X = R.filter((r) => r.kind === k);
      out.push(`  ${TYPE_NAME[k].padEnd(3, '　')} ${String(X.length).padStart(5)} 次 占比 ${pct(X.length, R.length).padStart(6)} ${stat(X)} 闲家从这类领出场均拿 ${mean(X.map((r) => r.pts)).toFixed(2)} 分`);
    }
    const side = R.filter((r) => r.kind !== 'trump');
    out.push(`  副牌领出里：单张 ${pct(side.filter((r) => r.kind === 'single').length, side.length)}，对子 ${pct(side.filter((r) => r.kind === 'pair').length, side.length)}`);
    for (const scope of ['没出过的门', '出过的门']) {
      const S = side.filter((r) => (scope === '没出过的门') === r.fresh);
      out.push(`  ${scope}的副牌领出 ${S.length} 次`);
      for (let k = 1; k <= 3; k++) {
        const s = S.filter((r) => r.k === k && r.kind === 'single'), p = S.filter((r) => r.k === k && r.kind === 'pair');
        const aces = s.filter((r) => r.isAce).length, held = s.filter((r) => r.heldAce).length;
        out.push(`    ${SEAT_NAME[k]}：单张 ${String(s.length).padStart(4)} 次${scope === '没出过的门' ? `（手里有 A 的 ${held} 次，出了 A ${aces} 次，A 赢 ${s.filter((r) => r.isAce && r.won).length} 次）` : ''} ${stat(s)} | 对子 ${String(p.length).padStart(4)} 次 ${stat(p)} | 单张占比 ${pct(s.length, s.length + p.length)}`);
      }
    }
    const T = R.filter((r) => r.kind === 'trump');
    out.push(`  主牌领出 ${T.length} 次：` + [1, 2, 3].map((k) => { const X = T.filter((r) => r.k === k); return `${SEAT_NAME[k].slice(0, 2)} ${X.length} 次 ${stat(X)}`; }).join('；'));
  }
  return out.join('\n') + '\n';
}

if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const dirs = String(get('--replay-dir', 'replay-data;replay-data/holdout')).split(';').map((d) => path.resolve(ROOT, d));
  const text = summarize(collect(dirs));
  const out = get('--out', '');
  if (out) fs.writeFileSync(path.resolve(out), text); else process.stdout.write(text);
}

module.exports = { leadRows, collect, summarize };
