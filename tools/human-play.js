/**
 * tools/human-play.js —— 真人座位对战工具（AI 策略审计用）。
 *
 * 一个座位（0 号位·南，与线上真人同位）由操作者逐手决策，其余座位由线上同款 AI
 * （SharedAttackStrategy('normal')，与 GameService 装配一致）执掌。工具只向操作者
 * 展示本人手牌与公开信息（历史出牌、各家张数、示缺门、已出分），不读对手暗牌。
 * 每步落盘，牌谱可按种子复现（normal 难度 AI 不使用随机数，状态相同则决策相同）。
 *
 * 用法：
 *   node tools/human-play.js new --count 5 --seed 3001 --intent dealer|attacker|mix
 *   node tools/human-play.js step "1:pass" "2:bid 90" "3:play SA SK" "4:trump H" "5:bury S5 S9 DK ..."
 *   node tools/human-play.js show            # 所有未完局的待决局面
 *   node tools/human-play.js log <gid>       # 整局逐墩牌谱
 *   node tools/human-play.js hands <gid>     # 审计用：亮出各家手牌与底牌（当前局面）
 *   node tools/human-play.js note <gid> <text...>
 *   node tools/human-play.js summary
 *   node tools/human-play.js export          # 导出全部牌谱 JSON（审计脚本用）
 *
 * 牌面写法：SA/H10/D5/C3/BJ/RJ（也接受 ♠A ♥10 大 小）。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createConfig } = require('../miniprogram/engine/config');
const RULE_CONFIG_FILE = require('../miniprogram/rule-config');
const { createInitialState, serializeState, deserializeState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { stepAI } = require('../miniprogram/core/dealer-ai-loop');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { validatePlay, validateBury } = require('../miniprogram/engine/validate');
const { buildDeck } = require('../miniprogram/engine/deck');
const { domainOf, strengthInDomain, pointsOf, isPair, parseCombo } = require('../miniprogram/engine/combo');
const { resolveTrick } = require('../miniprogram/engine/trick');
const { pointValue } = require('../miniprogram/engine/card');
const { scoreBidOptions } = require('../miniprogram/engine/bid');
const { createRng } = require('../miniprogram/utils/random');

const ME = 0;
const SEAT_NAME = ['我', '东', '北', '西'];
const SYM = { S: '♠', H: '♥', C: '♣', D: '♦' };
const SUIT_OF = { '♠': 'S', '♥': 'H', '♣': 'C', '♦': 'D', S: 'S', H: 'H', C: 'C', D: 'D' };
const cfg = createConfig(RULE_CONFIG_FILE);

function sessionDir(args) {
  const i = args.indexOf('--dir');
  return i >= 0 ? path.resolve(args[i + 1]) : path.join(os.tmpdir(), 'sdy-human-play');
}
function load(dir) {
  const file = path.join(dir, 'session.json');
  if (!fs.existsSync(file)) return { nextId: 1, games: {} };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function save(dir, s) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(s));
}
function live(s, gid) {
  const g = s.games[gid];
  if (!g) throw Error(`没有对局 ${gid}`);
  return g;
}
function stateOf(g) { return deserializeState(g.state); }
function rngOf(g) {
  const rng = createRng(g.seed);
  for (let i = 0; i < g.rngCalls; i++) rng.next();
  return rng;
}
const countingRng = (g, rng) => ({
  next() { g.rngCalls++; return rng.next(); },
  int(n) { g.rngCalls++; return rng.int(n); },
  range(a, b) { g.rngCalls++; return rng.range(a, b); },
  pick(arr) { g.rngCalls++; return rng.pick(arr); },
  shuffle(arr) { g.rngCalls += Math.max(0, arr.length - 1); return rng.shuffle(arr); }
});

function cardStr(c) { return c.isJoker ? (c.rank === 'BJ' ? '大' : '小') : SYM[c.suit] + c.rank; }

/** 一门牌降序、同名相邻的紧凑串；主牌域=王 + 2 + 主花色 */
function fmtGroup(cards, ti, domain) {
  if (!cards.length) return '';
  const sorted = cards.slice().sort((a, b) => strengthInDomain(b, ti) - strengthInDomain(a, ti) || (a.id < b.id ? -1 : 1));
  if (domain !== 'TRUMP') return SYM[domain] + sorted.map((c) => c.rank).join('');
  let out = sorted.filter((c) => c.isJoker).map(cardStr).join('');
  const level = ti.levelRank;
  sorted.filter((c) => !c.isJoker && c.rank === level)
    .forEach((c) => { out += c.suit === ti.trumpSuit ? '2' : SYM[c.suit] + '2'; });
  const rest = sorted.filter((c) => !c.isJoker && c.rank !== level);
  if (rest.length) out += (out ? ' ' : '') + SYM[ti.trumpSuit] + rest.map((c) => c.rank).join('');
  return out;
}

function handLine(hand, ti) {
  if (!ti) {
    const parts = ['S', 'H', 'C', 'D'].map((d) => fmtGroup(hand.filter((c) => !c.isJoker && c.suit === d), null, d));
    const j = hand.filter((c) => c.isJoker).map(cardStr).join('');
    return parts.filter(Boolean).join(' | ') + (j ? ' | 王' + j : '');
  }
  const parts = ['S', 'H', 'C', 'D'].filter((d) => d !== ti.trumpSuit)
    .map((d) => fmtGroup(hand.filter((c) => domainOf(c, ti) === d), ti, d)).filter(Boolean);
  return parts.join(' | ') + ' | 主:' + fmtGroup(hand.filter((c) => domainOf(c, ti) === 'TRUMP'), ti, 'TRUMP');
}

/** 公开示缺门：领出某门时未跟满该门即此后缺该门 */
function seatVoids(st) {
  const voids = [new Set(), new Set(), new Set(), new Set()];
  const tricks = st.completedTricks.concat(st.currentTrick ? [st.currentTrick] : []);
  for (const t of tricks) {
    const lead = t.leadCombo;
    if (!lead || lead.type === 'eight') continue;
    for (const p of t.plays) {
      if (p.playerIdx === t.leadPlayerIdx) continue;
      if (p.cards.filter((c) => domainOf(c, st.trumpInfo) === lead.suit).length < lead.n) voids[p.playerIdx].add(lead.suit);
    }
  }
  return voids;
}

function seatLabel(st, seat, voids) {
  const dealer = st.sanDaYiTeams ? st.sanDaYiTeams.dealer : st.dealerIdx;
  const role = seat === dealer ? '庄' : '闲';
  const v = voids[seat];
  const tags = ['S', 'H', 'C', 'D'].filter((d) => v.has(d)).map((d) => SYM[d]).join('')
    + (v.has('TRUMP') ? '无主' : '');
  return `${SEAT_NAME[seat]}(${role},${st.players[seat].hand.length}${tags ? ',缺' + tags : ''})`;
}

function trickLine(st, t) {
  const dealer = st.sanDaYiTeams ? st.sanDaYiTeams.dealer : st.dealerIdx;
  const seq = t.plays.map((p) => `${SEAT_NAME[p.playerIdx]}${p.playerIdx === dealer ? '(庄)' : ''}→${p.cards.map(cardStr).join('')}`).join(' ');
  let tail = '';
  if (t.winnerIdx !== null && t.winnerIdx !== undefined) {
    const who = t.winnerIdx === dealer ? '庄' : '闲';
    tail = ` ⇒ ${SEAT_NAME[t.winnerIdx]}(${who}) +${t.points}`;
  }
  if (t.winnerIdx === null || t.winnerIdx === undefined) {
    const w = currentWinner(st, t);
    if (w !== null && w !== undefined) tail = ` ｜ 现赢 ${SEAT_NAME[w]}(${w === dealer ? '庄' : '闲'})`;
  }
  return seq + tail;
}

function parseCards(hand, tokens) {
  const used = new Set(), out = [];
  for (const tk of tokens) {
    let suit, rank;
    if (tk === 'BJ' || tk === '大') { suit = 'JOKER'; rank = 'BJ'; }
    else if (tk === 'RJ' || tk === '小') { suit = 'JOKER'; rank = 'RJ'; }
    else {
      suit = SUIT_OF[tk[0]];
      rank = tk.slice(1);
      if (!suit || !rank) throw Error(`看不懂的牌 ${tk}`);
    }
    const c = hand.find((x) => !used.has(x.id) && x.suit === suit && x.rank === rank);
    if (!c) throw Error(`手里没有 ${tk}`);
    used.add(c.id);
    out.push(c);
  }
  return out;
}

/** 唯一合法出牌（无选择权）时直接代出 */
function forcedMove(st, seat) {
  const hand = st.players[seat].hand, ti = st.trumpInfo;
  if (hand.length === 1) return hand.slice();
  const t = st.currentTrick;
  if (!t || !t.plays.length) return null;
  const n = t.leadCombo.n, domain = t.leadCombo.suit;
  if (t.leadCombo.type === 'eight') return hand.length === n ? hand.slice() : null;
  const mine = hand.filter((c) => domainOf(c, ti) === domain);
  if (n === 1) return mine.length === 1 ? mine.slice() : null;
  if (mine.length === n) return mine.slice();
  if (mine.length > n) {
    if (t.leadCombo.type === 'pair') {
      const pairs = [];
      const byKey = new Map();
      mine.forEach((c) => byKey.set(c.suit + c.rank, (byKey.get(c.suit + c.rank) || []).concat(c)));
      byKey.forEach((list) => { if (list.length >= 2) pairs.push(list.slice(0, 2)); });
      return pairs.length === 1 ? pairs[0] : null;
    }
    return null;
  }
  return hand.length === n ? hand.slice() : null;
}

/** 按 resolveTrick 裁决：这样出现在能否赢下本墩（只看桌面公开牌） */
function wouldWin(st, seat, cards) {
  const t = st.currentTrick;
  const probe = {
    leadPlayerIdx: t.leadPlayerIdx, leadCombo: t.leadCombo,
    plays: t.plays.concat([{ playerIdx: seat, cards, combo: parseCombo(cards, st.trumpInfo, st.config), isDiscard: false, isEffectiveTrump: false }]),
    winnerIdx: null, points: 0
  };
  try { resolveTrick(probe, st.trumpInfo, st.config); return probe.winnerIdx === seat; } catch (e) { return false; }
}

function currentWinner(st, t) {
  const probe = { leadPlayerIdx: t.leadPlayerIdx, leadCombo: t.leadCombo,
    plays: t.plays.map((p) => Object.assign({}, p, { cards: p.cards.slice() })), winnerIdx: null, points: 0 };
  try { resolveTrick(probe, st.trumpInfo, st.config); return probe.winnerIdx; } catch (e) { return null; }
}

function legalHint(st, seat) {
  const hand = st.players[seat].hand, ti = st.trumpInfo, t = st.currentTrick;
  if (!t || !t.plays.length) return '领出：任意一门（同域单/对/多张）';
  const lead = t.leadCombo, n = lead.n, domain = lead.suit;
  if (lead.type === 'eight') return '八张同点：任意 8 张（有对须跟对）';
  const mine = hand.filter((c) => domainOf(c, ti) === domain);
  const name = domain === 'TRUMP' ? '主' : SYM[domain];
  const label = (c) => (domain === 'TRUMP' ? cardStr(c) : c.rank);
  const mark = (c) => label(c) + (wouldWin(st, seat, [c]) ? '*' : '');
  const byKey = new Map();
  const group = (cards) => {
    byKey.clear();
    cards.forEach((c) => byKey.set(c.suit + c.rank, (byKey.get(c.suit + c.rank) || []).concat(c)));
    return [...byKey.values()].filter((l) => l.length >= 2);
  };
  if (mine.length >= n) {
    if (lead.type === 'single') return '须跟' + name + '（*现在能赢）：' + mine.map(mark).join(' ');
    const pairs = group(mine);
    if (lead.type === 'pair') {
      return pairs.length
        ? '须跟' + name + '对（*现在能赢）：' + pairs.map((l) => l[0].rank + l[0].rank + (wouldWin(st, seat, l.slice(0, 2)) ? '*' : '')).join(' ')
        : '须出 ' + n + ' 张' + name + '（无对任选）：' + mine.map((c) => c.rank).join(' ');
    }
    const leadPairs = lead.units.filter((u) => u.type === 'pair').length;
    return '须跟 ' + n + ' 张' + name + '（' + (leadPairs ? '须含对子' : '甩牌') + '）：' + mine.map((c) => c.rank).join(' ');
  }
  const fill = mine.length ? name + '只剩须全出，再任补 ' + (n - mine.length) + ' 张' : '缺' + name + '：任意 ' + n + ' 张';
  const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
  if (n === 1) {
    const win = trumps.filter((c) => wouldWin(st, seat, [c]));
    return win.length ? fill + '｜将吃可赢：' + win.map(cardStr).join(' ') : fill + '｜主牌赢不了当前最大';
  }
  if (lead.type === 'pair') {
    const win = group(trumps).filter((l) => wouldWin(st, seat, l.slice(0, 2)));
    return win.length ? fill + '｜主对将吃可赢：' + win.map((l) => l[0].rank + l[0].rank).join(' ') : fill + '｜没有能赢的主对';
  }
  return fill;
}

function view(gid, g) {
  const st = stateOf(g);
  const head = `◆G${gid} seed=${g.seed}[${g.intent === 'dealer' ? '争庄' : '打闲'}] ${g.deals > 1 ? `第${g.deals}副 ` : ''}`;
  if (st.phase === 'BIDDING') {
    const L = [head + '叫分 | 先报:' + SEAT_NAME[st.sanDaYiFirstBidder]];
    L.push('  手牌(25): ' + handLine(st.players[ME].hand, null));
    const bids = st.bids.filter((b) => b.type === 'score_bid').map((b) => `${SEAT_NAME[b.playerIdx]}${b.score}`).join(' ');
    const passed = st.passedBidders.map((i) => SEAT_NAME[i]).join(' ');
    const opts = scoreBidOptions(st, ME, st.config);
    L.push(`  已叫: ${bids || '无人'} | 已弃: ${passed || '无'} | 轮到我 · 可报 ${opts.join('/') || '无'} 或 pass`);
    return L.join('\n');
  }
  if (st.phase === 'CHOOSE_TRUMP') {
    const hand = st.players[ME].hand;
    const jokers = hand.filter((c) => c.isJoker).length, twos = hand.filter((c) => !c.isJoker && c.rank === '2').length;
    const per = ['S', 'H', 'C', 'D'].map((d) => SYM[d] + (jokers + twos + hand.filter((c) => !c.isJoker && c.suit === d && c.rank !== '2').length)).join(' ');
    return head + `我坐庄 合同${st.contractScore} · 选主（做主后的主牌数 ${per}）\n  手牌(33): ` + handLine(hand, null);
  }
  const voids = seatVoids(st), ti = st.trumpInfo;
  const dealer = st.sanDaYiTeams ? st.sanDaYiTeams.dealer : st.dealerIdx;
  const L = [];
  L.push(head + `庄=${SEAT_NAME[dealer]} 合同${st.contractScore} 主${SYM[ti.trumpSuit]} | `
    + [0, 1, 2, 3].map((s) => seatLabel(st, s, voids)).join(' '));
  if (st.phase === 'BURYING') {
    L.push(`  我是庄家·选主 ${SYM[ti.trumpSuit]} 已定，埋 8 张 | 手牌(${st.players[ME].hand.length}): ` + handLine(st.players[ME].hand, ti));
    return L.join('\n');
  }
  L.push(`  手牌(${st.players[ME].hand.length}): ` + handLine(st.players[ME].hand, ti));
  // 未见牌 = 全副 − 我的手牌 − 已出（− 我坐庄时的底牌）
  const known = new Set(st.players[ME].hand.map((c) => c.id));
  st.completedTricks.forEach((t) => t.plays.forEach((p) => p.cards.forEach((c) => known.add(c.id))));
  if (st.currentTrick) st.currentTrick.plays.forEach((p) => p.cards.forEach((c) => known.add(c.id)));
  if (dealer === ME) st.bottomCards.forEach((c) => known.add(c.id));
  const unseen = buildDeck(cfg).filter((c) => !known.has(c.id));
  const doms = ['S', 'H', 'C', 'D'].filter((d) => d !== ti.trumpSuit).concat('TRUMP');
  L.push('  未见: ' + doms.map((d) => {
    const cs = unseen.filter((c) => domainOf(c, ti) === d);
    return cs.length ? fmtGroup(cs, ti, d) : SYM[d] + '无';
  }).join(' | '));
  let dp = 0, ap = 0;
  st.completedTricks.forEach((t) => { if (t.winnerIdx === dealer) dp += t.points; else ap += t.points; });
  const pen = st.penaltyPoints || { dealer: 0, attackers: 0 };
  dp += pen.dealer; ap += pen.attackers;
  const bottomPts = st.bottomCards.reduce((n, c) => n + pointValue(c, cfg), 0);
  const unseenPts = doms.map((d) => (d === 'TRUMP' ? '主' : SYM[d]) + unseen.filter((c) => domainOf(c, ti) === d)
    .reduce((n, c) => n + pointValue(c, cfg), 0)).join(' ');
  const myRole = dealer === ME ? '庄' : '闲';
  L.push(`  分: 庄${dp} 闲${ap} | 庄还差${st.contractScore - dp} | 底牌${dealer === ME ? bottomPts + '分' : '未知(~35)'} | 未见分 ${unseenPts}`);
  void myRole;
  const n = st.completedTricks.length;
  for (let i = Math.max(0, (g.seen || 1) - 1); i < n - 1; i++) L.push(`  近墩#${i + 1}: ` + trickLine(st, st.completedTricks[i]));
  if (n) L.push(`  上墩#${n}: ` + trickLine(st, st.completedTricks[n - 1]));
  if (st.currentTrick) {
    L.push(`  本墩#${n + 1}: ` + trickLine(st, st.currentTrick) + ` | 桌面${st.currentTrick.plays.reduce((s, p) => s + pointsOf(p.cards, cfg), 0)}分`);
  }
  L.push('  可出: ' + legalHint(st, ME));
  return L.join('\n');
}

function record(g, action, what) { g.log.push({ ...action, cards: action.cards ? action.cards.map((c) => c.id) : undefined, what }); }

/** 推进到下一个需要真人决策的位置（唯一合法出牌自动代出） */
function advance(g) {
  const st = stateOf(g), ai = new SharedAttackStrategy('normal'), rng = countingRng(g, rngOf(g));
  let cur = st, guard = 0;
  try {
  while (guard++ < 6000) {
    if (cur.phase === 'SCORING') {
      g.state = serializeState(cur);
      const s = cur.lastSettle, dealer = s.dealerIdx;
      const myTeam = dealer === ME ? 'dealer' : 'attackers';
      g.status = 'done';
      g.result = { dealerSeat: dealer, myRole: dealer === ME ? '庄' : '闲', contract: s.contractScore, trump: cur.trumpInfo.trumpSuit,
        dealerPoints: s.dealerPoints, attackerPoints: s.attackerPoints, bottomPoints: s.bottomPoints,
        dealerWonBottom: cur.completedTricks[cur.completedTricks.length - 1].winnerIdx === dealer,
        iWon: s.winnerTeam === myTeam, iAmDealer: dealer === ME, tricks: cur.completedTricks.length };
      g.state = serializeState(cur);
      return;
    }
    if (cur.phase === 'INIT_DEAL') {
      cur = transition(cur, { type: 'DEAL', rng });
      g.deals++;
      record(g, { type: 'DEAL', deal: g.deals });
      continue;
    }
    if (cur.phase === 'BIDDING' && cur.turnIdx === ME) break;
    if ((cur.phase === 'CHOOSE_TRUMP' || cur.phase === 'BURYING') && cur.dealerIdx === ME) break;
    if (cur.phase === 'PLAYING' && cur.turnIdx === ME) {
      const forced = forcedMove(cur, ME);
      if (!forced) break;
      const v = validatePlay(cur, ME, forced);
      if (!v.ok) break;
      record(g, { type: 'PLAY', playerIdx: ME, cards: forced }, 'forced');
      cur = transition(cur, { type: 'PLAY', playerIdx: ME, cards: forced, ts: 0 });
      continue;
    }
    const r = stepAI(cur, ai, rng);
    if (!r.acted) break;
    record(g, r.action, r.what);
    cur = r.state;
  }
  } finally { g.state = serializeState(cur); }
}

function cmdNew(args, s, dir) {
  const get = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const count = Number(get('--count', 4)), seedStart = Number(get('--seed', 3001)), intent = get('--intent', 'mix');
  for (let i = 0; i < count; i++) {
    const gid = s.nextId++, seed = seedStart + i;
    const rng = createRng(seed);
    const g = { gid, seed, intent: intent === 'mix' ? (gid % 2 ? 'dealer' : 'attacker') : intent,
      rngCalls: 0, deals: 0, log: [], status: 'playing', result: null };
    const first = rng.int(4); g.rngCalls++;
    let st = createInitialState(cfg, null, rng, { dealerIdx: first });
    st = transition(st, { type: 'DEAL', rng }); g.deals++; g.rngCalls += 107;
    g.state = serializeState(st);
    record(g, { type: 'DEAL', deal: 1, firstBidder: first });
    s.games[gid] = g;
    advance(g);
  }
  save(dir, s);
  return get('--quiet') ? '' : Object.values(s.games).filter((g) => g.status === 'playing').map((g) => view(g.gid, g)).join('\n') + '\n';
}

function applyOne(g, cmd, rest, out) {
  const st = stateOf(g);
  let action;
  if (cmd === 'pass') action = { type: 'PASS_BID', playerIdx: ME };
  else if (cmd === 'bid') action = { type: 'SCORE_BID', playerIdx: ME, score: Number(rest[0]) };
  else if (cmd === 'trump') action = { type: 'CHOOSE_TRUMP', playerIdx: ME, suit: SUIT_OF[rest[0]].toUpperCase() };
  else if (cmd === 'bury' || cmd === 'play') {
    const cards = parseCards(st.players[ME].hand, rest);
    const v = cmd === 'bury' ? validateBury(st, ME, cards) : validatePlay(st, ME, cards);
    if (!v.ok) { out.push(`!! G${g.gid} ${cmd} 不合法：${v.reason}`); return false; }
    action = { type: cmd === 'bury' ? 'BURY' : 'PLAY', playerIdx: ME, cards };
  } else { out.push(`!! 未知命令 ${cmd}`); return false; }
  g.seen = action.type === 'PLAY' ? st.completedTricks.length + 1 : 0;
  const next = transition(st, { ...action, ts: 0 });
  record(g, action, 'human');
  g.state = serializeState(next);
  advance(g);
  return true;
}

function cmdStep(args, s, dir) {
  const out = [];
  for (const spec of args) {
    const m = spec.match(/^(\d+):(.+)$/);
    if (!m) { out.push(`!! 格式错 ${spec}`); continue; }
    const gid = Number(m[1]), g = live(s, gid);
    if (g.status === 'done') { out.push(`!! G${gid} 已结束`); continue; }
    let ok = true;
    for (const part of m[2].split(';')) {
      const t = part.trim().split(/\s+/), cmd = t[0], rest = t.slice(1);
      try { if (!applyOne(g, cmd, rest, out)) { ok = false; break; } }
      catch (e) { out.push(`!! G${gid} ${cmd} 失败：${e.message}`); ok = false; break; }
    }
    if (ok) out.push(view(gid, g));
  }
  save(dir, s);
  return out.join('\n') + '\n';
}

function cmdLog(args, s) {
  const g = live(s, Number(args[0])), st = stateOf(g);
  const L = [`G${g.gid} seed=${g.seed} intent=${g.intent} deals=${g.deals}`
    + (st.trumpInfo ? ` 主${SYM[st.trumpInfo.trumpSuit]}` : '')];
  const bids = g.log.filter((a) => a.type === 'SCORE_BID' || a.type === 'PASS_BID')
    .map((a) => (a.type === 'SCORE_BID' ? `${SEAT_NAME[a.playerIdx]}${a.score}` : `${SEAT_NAME[a.playerIdx]}弃`)).join(' ');
  const bury = g.log.find((a) => a.type === 'BURY');
  L.push(`  竞价: ${bids}` + (st.contractScore ? ` | 合同${st.contractScore}` : ''));
  if (bury) L.push(`  埋底(${SEAT_NAME[bury.playerIdx]}): ${bury.cards.map((id) => { const c = st.bottomCards.find((x) => x.id === id); return c ? cardStr(c) : id; }).join(' ')}`);
  st.completedTricks.forEach((t, i) => L.push(`  #${i + 1} ` + trickLine(st, t)));
  if (st.currentTrick && st.currentTrick.plays.length) L.push(`  #${st.completedTricks.length + 1} ` + trickLine(st, st.currentTrick) + ' …');
  if (g.result) { const r = g.result; L.push(`  结果: 庄${r.dealerPoints} 闲${r.attackerPoints} 底${r.bottomPoints} → 我${r.iWon ? '胜' : '负'}`); }
  return L.join('\n') + '\n';
}

function cmdShow(args, s) {
  const only = args.filter((a) => /^\d+$/.test(a)).map(Number);
  return Object.values(s.games).filter((g) => g.status === 'playing' && (!only.length || only.includes(g.gid)))
    .map((g) => view(g.gid, g)).join('\n') + '\n';
}

function cmdSummary(s) {
  const done = Object.values(s.games).filter((g) => g.status === 'done');
  const rows = done.map((g) => { const r = g.result;
    return `G${g.gid} seed=${g.seed} 我${r.myRole} 合同${r.contract} 主${SYM[r.trump]} 庄${r.dealerPoints}:闲${r.attackerPoints} `
      + `底${r.bottomPoints}${r.dealerWonBottom ? '归庄' : '被扣'} → 我${r.iWon ? '胜' : '负'}`; });
  const stat = (role) => { const x = done.filter((g) => g.result.myRole === role);
    return `${role}:${x.filter((g) => g.result.iWon).length}胜${x.filter((g) => !g.result.iWon).length}负`; };
  return rows.join('\n') + `\n合计 ${done.length}/${Object.keys(s.games).length} 局完赛 · ${stat('庄')} · ${stat('闲')}\n`;
}

function cmdHands(args, s) {
  const g = live(s, Number(args[0])), st = stateOf(g), ti = st.trumpInfo;
  const L = [`G${g.gid} seed=${g.seed}`];
  [0, 1, 2, 3].forEach((i) => L.push(`  ${SEAT_NAME[i]}(${st.players[i].hand.length}): ` + handLine(st.players[i].hand, ti)));
  if (st.bottomCards.length) L.push('  底牌: ' + handLine(st.bottomCards, ti));
  return L.join('\n') + '\n';
}

function cmdNote(args, s, dir) {
  const gid = Number(args[0]), g = live(s, gid), st = stateOf(g);
  fs.appendFileSync(path.join(dir, 'notes.jsonl'),
    JSON.stringify({ gid, seed: g.seed, trick: st.completedTricks.length + 1, note: args.slice(1).join(' ') }) + '\n');
  return `已记录 G${gid}\n`;
}

function main() {
  const args = process.argv.slice(2), cmd = args[0] || 'show';
  const dir = sessionDir(args), s = load(dir);
  let out = '';
  if (cmd === 'new') out = cmdNew(args, s, dir);
  else if (cmd === 'step') out = cmdStep(args.slice(1).filter((a) => a !== '--quiet'), s, dir);
  else if (cmd === 'go') { for (const id of args.slice(1)) advance(live(s, Number(id))); save(dir, s); out = cmdShow(args.slice(1), s); }
  else if (cmd === 'show') out = cmdShow(args.slice(1), s);
  else if (cmd === 'log') out = cmdLog(args.slice(1), s);
  else if (cmd === 'summary') out = cmdSummary(s);
  else if (cmd === 'hands') out = cmdHands(args.slice(1), s);
  else if (cmd === 'note') out = cmdNote(args.slice(1), s, dir);
  else if (cmd === 'export') {
    const file = path.join(dir, 'export.json');
    fs.writeFileSync(file, JSON.stringify({ config: RULE_CONFIG_FILE, games: Object.values(s.games) }));
    out = file + '\n';
  } else out = '未知命令\n';
  process.stdout.write(out);
}

if (require.main === module) main();
module.exports = { view, advance, seatVoids, forcedMove, handLine, fmtGroup, cardStr, SYM, SEAT_NAME, ME, cfg };
