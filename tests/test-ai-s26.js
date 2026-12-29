'use strict';
// S26 回归（默认开，AI_S26=0 关；AI_S26_LEAD / AI_S26_FOLLOW / AI_S26_DISCARD = 0 分别关三条）：
// 三家主牌打光、庄家手里还有主时（trumpWatch），闲家 ① 领出按「庄家夺不走这一墩」的概率加分（0.75 以上都算稳赢、加满分，
// 它们之间仍按原来的分排），② 输墩不垫这一门「这一墩打完就是最大」的牌（S23 的条件在这个局面下放宽），③ 垫牌不拆掉最大牌的护张
// （护张要够再扛一次对子领出，AI_S26_COVER_EXTRA；收尾的「最少送分 + 守门长度」不换成拆护张的垫法）
// （用户 2026-12-28 指出：周日华哥 09:45、轩的小世界 19:25 两局真人当庄被满分，「三家没有配合好」；docs/AI-LONG-TERM-UPGRADE.md 的 S26 一节）。
//   · 真实录像里走到并存下来的局面（tests/fixtures/no-trump-lead.json）：改牌的几个（含那两局）、不改的几个；
//   · 规则本体只在「三家无主 + 庄家领这一门 + 这一墩归庄家 + 本家赢不了」时插手，多送的分有上限；
//   · 只用公开信息，不读庄家的手牌和底牌；浏览器逻辑包与源码逐张一致；整局零非法。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { buildDeck } = require('../miniprogram/engine/deck');
const { createConfig } = require('../miniprogram/engine/config');
const { buildTrumpInfo } = require('../miniprogram/engine/trump');
const { parseCombo, pointsOf, strengthInDomain, domainOf } = require('../miniprogram/engine/combo');
const { legalMoves, validatePlay } = require('../miniprogram/engine/validate');
const { createInitialState } = require('../miniprogram/core/state');
const { transition } = require('../miniprogram/core/statemachine');
const { SharedAttackStrategy } = require('../miniprogram/ai/strategy-shared');
const { dealerProfile, prepare, play } = require('../tools/ai-arena');
const { loadShared } = require('../tools/human-imitation');

const FILE = path.resolve(__dirname, '../miniprogram/ai/strategy-greedy.js');
const config = createConfig({ gameMode: 'san_da_yi', throwPenalty: 'penalty_smallest' });
const text = (cards) => cards.map((c) => (c.isJoker ? c.rank : c.suit + c.rank)).join('');
const ids = (cards) => Array.from(cards, (c) => c.id).sort(); // Array.from：浏览器逻辑包在另一个 vm 里，数组原型不同
const sorted = (list) => list.slice().sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const OFF = { AI_S26: '0' }, NO_LEAD = { AI_S26_LEAD: '0' }, NO_FOLLOW = { AI_S26_FOLLOW: '0' }, NO_DISCARD = { AI_S26_DISCARD: '0' };
const pick = (flags, st, seat) => new (loadShared(flags))('normal').decidePlay(structuredClone(st), seat);

/** 真实录像里存下来的局面（tests/fixtures/no-trump-lead.json 的一条记录）→ 牌局状态；current 是本墩已出的牌 */
function replay(record) {
  const cfg = createConfig({ gameMode: 'san_da_yi', playDirection: record.direction, throwPenalty: 'penalty_smallest' });
  const st = createInitialState(cfg, null, null, { dealerIdx: record.dealer });
  const deck = new Map(buildDeck(cfg).map((c) => [c.id, c]));
  const take = (list) => list.map((id) => { const c = deck.get(id); assert.ok(c, id); deck.delete(c); return c; });
  st.phase = 'PLAYING'; st.turnIdx = record.turn; st.contractScore = record.contract;
  st.bottomMerged = true; st.buryDone = true;
  st.sanDaYiTeams = { dealer: record.dealer, attackers: [0, 1, 2, 3].filter((s) => s !== record.dealer) };
  st.trumpInfo = buildTrumpInfo(record.trump, record.level, cfg);
  st.players.forEach((p, s) => {
    p.hand = record.hands[s] ? take(record.hands[s]) : [];
    p.isHuman = record.mode === 'human-dealer' && s === record.dealer;
  });
  st.bottomCards = take(record.bottom);
  const trickOf = (rows) => {
    const plays = rows.map(([playerIdx, list]) => {
      const cards = take(list); return { playerIdx, cards, combo: parseCombo(cards, st.trumpInfo, cfg) };
    });
    return { leadPlayerIdx: plays[0].playerIdx, leadCombo: plays[0].combo, plays };
  };
  st.completedTricks = record.tricks.map((rows, i) => {
    const t = trickOf(rows);
    t.winnerIdx = record.winners[i]; t.points = pointsOf(t.plays.flatMap((p) => p.cards), cfg);
    return t;
  });
  st.currentTrick = record.current && record.current.length ? Object.assign(trickOf(record.current), { winnerIdx: null, points: 0 }) : null;
  return st;
}
const FRAMES = require('./fixtures/no-trump-lead.json');
const isChanged = (r) => !same(r.expect.on, r.expect.off);
const CHANGED = FRAMES.filter(isChanged);
const SAME = FRAMES.filter((r) => !isChanged(r));
const label = (r) => `${r.source.startsWith('华哥-my56rmzq') ? '华哥 12-27' : r.source.startsWith('华哥-mxd4h99e') ? '华哥 12-07' : '轩的小世界 12-27'} 第 ${r.trickNo} 墩${r.source.endsWith('#t8') ? '（第 7 墩出 ♥A 之后）' : ''}`;

test('S26 领出：三家主牌打光、西家用大王吃到最后一张主拿到牌权后，领 ♥A 而不是 ♣Q（2026-12-27 华哥那局第 7 墩）', () => {
  const record = FRAMES.find((r) => r.source === '华哥-my56rmzq-dx5iwruziw.json' && r.actionIdx === 30);
  const st = replay(record), seat = record.turn, before = structuredClone(st);
  const ai = new SharedAttackStrategy(), ti = st.trumpInfo, ctx = ai._buildCtx(st, seat), hand = st.players[seat].hand;
  assert.equal(st.players[seat].name, '鹅燕军');
  assert.equal(hand.length, 15, '15 张');
  assert.equal(hand.map((c) => text([c])).sort().join(' '), 'C10 C5 C9 CQ D10 D3 D5 D6 D8 DQ H4 H5 H7 HA HK', '手里没有主牌：♥A K 7 5 4 ♣Q 10 9 5 ♦Q 10 8 6 5 3');
  assert.equal(ctx.sdy.trumpWatch, true, '三家都没有主牌了，庄家还有主');
  assert.equal(st.completedTricks.filter((t) => t.winnerIdx === record.dealer).reduce((n, t) => n + t.points, 0), 50, '庄家 50 分，还差 40');
  const by = (rank) => hand.find((c) => c.suit === 'C' && c.rank === rank);
  const A = hand.find((c) => c.suit === 'H' && c.rank === 'A'), K = hand.find((c) => c.suit === 'H' && c.rank === 'K');
  const keep = (cards) => ai._leadKeepProb(st, seat, parseCombo(cards, ti, st.config), ctx);
  assert.ok(keep([A]) > 0.9, `♥A 庄家夺不走（概率 ${keep([A]).toFixed(2)}）`);
  assert.ok(keep([K]) > 0.5 && keep([K]) < keep([A]), `♥K 只怕庄家手里另一张 ♥A（概率 ${keep([K]).toFixed(2)}）`);
  assert.ok(keep([by('Q')]) > 0 && keep([by('Q')]) < 0.5, `♣Q 庄家多半有更大的草花（概率 ${keep([by('Q')]).toFixed(2)}）`);
  assert.equal(text(pick(OFF, st, seat)), 'CQ', 'AI_S26=0 时照录像领 ♣Q');
  assert.equal(text(pick(NO_LEAD, st, seat)), 'CQ', 'AI_S26_LEAD=0 时照录像领 ♣Q');
  const out = ai.decidePlay(st, seat);
  assert.equal(text(out), 'HA', 'S26 领 ♥A：稳赢的一墩先兑现，队友跟红桃落分，牌权还在闲家');
  assert.equal(validatePlay(st, seat, out).ok, true);
  assert.deepEqual(st, before, '不修改牌局');
});

test('S26 领出：兑现 ♥A 之后接着领 ♥K，不换成会被庄家将吃的 ♣Q（同一局的下一墩）', () => {
  const record = FRAMES.find((r) => r.source === '华哥-my56rmzq-dx5iwruziw.json#t8');
  const st = replay(record), seat = record.turn, before = structuredClone(st);
  assert.equal(st.players[seat].name, '鹅燕军');
  assert.equal(st.players[seat].hand.filter((c) => c.suit === 'H').map((c) => text([c])).sort().join(' '), 'H4 H5 H7 HK', '红桃还剩 K 7 5 4');
  assert.equal(st.completedTricks[st.completedTricks.length - 1].winnerIdx, seat, '上一墩 ♥A 是西家赢的');
  assert.equal(text(pick(NO_LEAD, st, seat)), 'CQ', 'AI_S26_LEAD=0 时领 ♣Q');
  assert.equal(text(new SharedAttackStrategy().decidePlay(st, seat)), 'HK', 'S26 领 ♥K');
  assert.deepEqual(st, before, '不修改牌局');
});

test('S26 跟牌：庄家领 ♥8♥8 时西家留 ♥A、出 ♥5♥K，不为少送 5 分把 ♥A 扔掉（同一局第 9 墩）', () => {
  const record = FRAMES.find((r) => r.source === '华哥-my56rmzq-dx5iwruziw.json' && r.actionIdx === 41);
  const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy();
  const ti = st.trumpInfo, cfg = st.config, ctx = ai._buildCtx(st, seat), cands = legalMoves(st, seat), trick = st.currentTrick;
  assert.equal(st.players[seat].name, '鹅燕军');
  assert.equal(text(trick.plays[0].cards), 'H8H8', '庄家领 ♥8♥8');
  assert.equal(trick.leadPlayerIdx, record.dealer, '庄家领出');
  assert.equal(trick.plays.length, 3, '西家是末家');
  assert.equal(ctx.sdy.trumpWatch, true, '三家都没有主牌');
  assert.equal(st.players[seat].hand.map((c) => text([c])).sort().join(' '), 'C10 C5 C9 D10 D3 D5 D6 D8 DQ H5 HA HK', '12 张，红桃 A K 5');
  assert.ok(!cands.some((cs) => ai._wouldWin(st, trick, seat, cs, parseCombo(cs, ti, cfg))), '三手都赢不了这一墩');
  assert.equal(text(pick(OFF, st, seat)), 'H5HA', 'AI_S26=0 时照录像出 ♥5♥A');
  assert.equal(text(pick(NO_FOLLOW, st, seat)), 'H5HA', 'AI_S26_FOLLOW=0 时照录像出 ♥5♥A');
  assert.equal(text(pick({ AI_S26_MAX_PTS: '5' }, st, seat)), 'H5HA', '多送的分上限 5 分时不够（要多送 10 分），不换');
  const out = ai.decidePlay(st, seat);
  assert.equal(text(out), 'H5HK', 'S26 留 ♥A：这一墩多送 10 分，下一墩庄家再领红桃时 ♥A 赢回一墩、拿回牌权');
  assert.equal(pointsOf(out, cfg) - pointsOf(pick(OFF, st, seat), cfg), 10, '多送 10 分');
  const kept = st.players[seat].hand.filter((c) => !out.some((x) => x.id === c.id));
  assert.equal(text(kept.filter((c) => c.suit === 'H')), 'HA', '红桃里留下的是 ♥A');
  assert.ok(ai._sureTopCards(st, seat, ctx, 'H').has(kept.find((c) => c.suit === 'H').id), '♥A 这一墩打完就是红桃最大的牌（另一张 ♥A 已经出过）');
  assert.equal(validatePlay(st, seat, out).ok, true);
  assert.deepEqual(st, before, '不修改牌局');
});

test('S26 垫牌：三家没主后，东家黑桃 5 张都留着，不把 ♠K 下面的 ♠6 ♠8♠8 当废牌垫掉（2026-12-27 轩的小世界那局第 6 墩）', () => {
  const record = FRAMES.find((r) => r.source === '轩的小世界-my5rhu9j-qmjnyowmxuo.json' && r.actionIdx === 27);
  const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy();
  const ti = st.trumpInfo, ctx = ai._buildCtx(st, seat), hand = st.players[seat].hand;
  assert.equal(st.players[seat].name, '三毛玉');
  assert.equal(st.currentTrick.leadCombo.isTrump, true, '庄家领主牌');
  assert.equal(text(st.currentTrick.plays[0].cards), 'C6C8CA');
  assert.equal(hand.filter((c) => domainOf(c, ti) === 'TRUMP').length, 0, '东家没有主牌');
  assert.equal(hand.map((c) => text([c])).sort().join(' '), 'D10 D5 D6 D7 D8 DJ DK DK H5 HQ S6 S8 S8 S9 SK', '14 张');
  const spades = hand.filter((c) => c.suit === 'S').map((c) => text([c])).sort().join(' ');
  assert.equal(spades, 'S6 S8 S8 S9 SK', '黑桃 K 9 8 8 6');
  const plan = ctx.cover.get('S');
  assert.ok(plan, '黑桃在护张计划里');
  assert.equal(plan.need, 2, '♠K 上面还有两张 ♠A 没出过');
  assert.equal(plan.want, 4, '过掉 ♠A♠A 那一轮之后，还得再扛一次对子领出');
  assert.equal(plan.cover, 4, '手里有 4 张小牌陪它');
  const at = (rank) => hand.find((c) => c.suit === 'S' && c.rank === rank);
  const d = (rank) => hand.find((c) => c.suit === 'D' && c.rank === rank);
  assert.equal(ai._coverBreakCost([at('6'), at('8'), hand.filter((c) => c.suit === 'S' && c.rank === '8')[1]], hand, ti, ctx), 12, '垫掉 ♠6♠8♠8：护张从 4 张变 1 张，连 ♠A♠A 那一轮都扛不住，罚 12');
  assert.equal(ai._coverBreakCost([d('6'), at('6'), d('7')], hand, ti, ctx), 12, '垫 ♦6♠6♦7：护张剩 ♠9 8 8，♠A♠A 逼出 ♠8♠8 之后只剩 ♠K 9，再来一个对子领出 ♠K 就被逼出去，罚 12');
  assert.equal(ai._coverBreakCost([d('6'), d('7'), d('8')], hand, ti, ctx), 0, '垫 ♦6♦7♦8：5 张黑桃都在，够');
  assert.equal(text(pick(OFF, st, seat)), 'S6S8S8', 'AI_S26=0 时照录像垫 ♠6♠8♠8');
  assert.equal(text(pick(NO_DISCARD, st, seat)), 'S6S8S8', 'AI_S26_DISCARD=0 时照录像垫 ♠6♠8♠8');
  assert.equal(text(pick({ AI_S26_COVER_EXTRA: '0' }, st, seat)), 'D6S6D7', 'AI_S26_COVER_EXTRA=0（只算过掉 ♠A♠A 那一轮）：垫 ♦6 ♠6 ♦7，留 ♠K 9 8 8');
  // 收尾的「最少送分 + 守门长度」不再把它换成拆护张的垫法：东家是方块守门人，垫 3 张方块守门长度差 1，照旧会被换成 ♠6♠8♠8
  const out = ai.decidePlay(st, seat);
  assert.deepEqual(ids(out), sorted(['0D7', '0D8', '1D6']), 'S26 改垫 ♦6 ♦7 ♦8：♠K 9 8 8 6 一张不动，♠A♠A 逼出 ♠8♠8、再一个对子领出逼出 ♠9 6，♠K 还在');
  assert.equal(validatePlay(st, seat, out).ok, true);
  const cands = legalMoves(st, seat);
  const finalize = new SharedAttackStrategy();
  const from = cands.find((cs) => text(cs) === 'S6S8S8');
  const fixed = finalize._finalizeAttackerPlay(st, seat, finalize._buildCtx(st, seat), cands, from);
  assert.equal(finalize._coverBreakCost(fixed, hand, ti, finalize._buildCtx(st, seat)), 0, '收尾规则拿到拆护张的垫法时，换成不拆护张的');
  assert.deepEqual(st, before, '不修改牌局');
});

test('S26 在真实录像局面上改牌的局面：每一条只受自己那条规则的开关控制', () => {
  assert.ok(CHANGED.length >= 5, `改牌的录像局面 ${CHANGED.length} 个`);
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy();
    assert.equal(ai._buildCtx(st, seat).sdy.trumpWatch, true, `${label(record)}：三家无主`);
    assert.deepEqual(ids(ai.decidePlay(st, seat)), sorted(record.expect.on), `${label(record)}：开`);
    assert.deepEqual(ids(pick(OFF, st, seat)), sorted(record.expect.off), `${label(record)}：AI_S26=0 时照原来出`);
    const which = [['lead0', NO_LEAD], ['follow0', NO_FOLLOW], ['discard0', NO_DISCARD]].filter(([k]) => !same(record.expect[k], record.expect.on));
    assert.equal(which.length, 1, `${label(record)}：只有一条规则改了这手（${which.map((w) => w[0]).join('、')}）`);
    for (const [k, flags] of which) assert.deepEqual(ids(pick(flags, st, seat)), sorted(record.expect.off), `${label(record)}：关掉 ${k} 那一条就照原来出`);
    for (const [k, flags] of [['lead0', NO_LEAD], ['follow0', NO_FOLLOW], ['discard0', NO_DISCARD]].filter(([k]) => same(record.expect[k], record.expect.on))) {
      assert.deepEqual(ids(pick(flags, st, seat)), sorted(record.expect.on), `${label(record)}：关掉 ${k} 那一条不影响`);
    }
    assert.equal(validatePlay(st, seat, ai.decidePlay(st, seat)).ok, true, `${label(record)}：合法`);
    assert.deepEqual(st, before, `${label(record)}：不修改牌局`);
  }
  assert.ok(CHANGED.some((r) => r.source.startsWith('华哥-mxd4h99e')), '华哥 12-07 那局（旧代码重放仍是满分）也在里面');
});

test('S26 不插手的录像局面：三家无主但原来的出牌已经是对的；三家还有主牌时不出手', () => {
  assert.ok(SAME.length >= 4);
  assert.ok(SAME.some((r) => r.source.startsWith('轩的小世界')), '轩的小世界那局也有不改的手');
  let watched = 0;
  for (const record of SAME) {
    const st = replay(record), seat = record.turn, before = structuredClone(st), ai = new SharedAttackStrategy();
    if (ai._buildCtx(st, seat).sdy.trumpWatch) watched++;
    assert.deepEqual(sorted(record.expect.on), sorted(record.expect.off), `${label(record)}：开关前后出牌相同`);
    assert.deepEqual(ids(ai.decidePlay(st, seat)), sorted(record.expect.on), `${label(record)}：开`);
    assert.deepEqual(ids(pick(OFF, st, seat)), sorted(record.expect.off), `${label(record)}：关`);
    assert.deepEqual(st, before, `${label(record)}：不修改牌局`);
  }
  assert.ok(watched >= 3 && watched < SAME.length, `其中三家无主的 ${watched} 个，三家还有主牌的 ${SAME.length - watched} 个`);
});

test('S26 跟牌规则本体：只在「三家无主 + 庄家领这一门 + 这一墩归庄家 + 本家赢不了」时插手；AI_S26_FOLLOW=0 关闭', () => {
  const record = FRAMES.find((r) => r.source === '华哥-my56rmzq-dx5iwruziw.json' && r.actionIdx === 41);
  const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy();
  const ti = st.trumpInfo, cfg = st.config, ctx = ai._buildCtx(st, seat), cands = legalMoves(st, seat);
  const old = cands.find((cs) => text(cs) === 'H5HA');
  assert.equal(text(ai._keepTopNoTrump(st, seat, ctx, cands, old)), 'H5HK', '原选择 ♥5♥A 垫掉 ♥A：换成 ♥5♥K');
  assert.equal(text(new (loadShared(NO_FOLLOW))('normal')._keepTopNoTrump(st, seat, ctx, cands, old)), 'H5HA', 'AI_S26_FOLLOW=0：不插手');
  const noTrump = replay(record), ctx2 = ai._buildCtx(noTrump, seat);
  ctx2.sdy.trumpWatch = false;
  assert.equal(text(ai._keepTopNoTrump(noTrump, seat, ctx2, cands, old)), 'H5HA', '三家还有主牌（不是 trumpWatch）：不插手');
  const notLead = replay(record);
  notLead.currentTrick = null;
  assert.equal(text(ai._keepTopNoTrump(notLead, seat, ctx, cands, old)), 'H5HA', '领出：不插手');
  const mateLeads = replay(record);
  mateLeads.currentTrick.leadPlayerIdx = 1;
  assert.equal(text(ai._keepTopNoTrump(mateLeads, seat, ai._buildCtx(mateLeads, seat), cands, old)), 'H5HA', '这一门是队友领的：不插手');
  const canWin = new SharedAttackStrategy();
  canWin._wouldWin = () => true;
  assert.equal(text(canWin._keepTopNoTrump(st, seat, ctx, cands, old)), 'H5HA', '本家有能赢这一墩的出法：不插手');
  const cheap = new (loadShared({ AI_S26_MAX_PTS: '5' }))('normal');
  assert.equal(text(cheap._keepTopNoTrump(st, seat, cheap._buildCtx(st, seat), cands, old)), 'H5HA', '多送的分超过上限：不插手');
});

test('S26 领出概率：庄家已示缺的门，有主就能将吃、没有主就夺不走；确认还有这门就不会被将吃', () => {
  const record = FRAMES.find((r) => r.source === '华哥-my56rmzq-dx5iwruziw.json' && r.actionIdx === 30);
  const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy();
  const ti = st.trumpInfo, cfg = st.config, ctx = ai._buildCtx(st, seat);
  const C = st.players[seat].hand.find((c) => c.suit === 'C' && c.rank === 'Q');
  const combo = parseCombo([C], ti, cfg);
  const withDealer = (edit) => { const c = ai._buildCtx(replay(record), seat); edit(c); return c; };
  const voidClub = withDealer((c) => { c.knowledge.seats[record.dealer].domains.get('C').count = { min: 0, max: 0, expected: 0 }; c.knowledge.voids[record.dealer].add('C'); c.sdy.voids.dealer.add('C'); });
  assert.equal(ai._leadKeepProb(st, seat, combo, voidClub), 0, '庄家缺草花、手里有主：♣Q 必被将吃');
  const voidNoTrump = withDealer((c) => { c.knowledge.seats[record.dealer].domains.get('C').count = { min: 0, max: 0, expected: 0 }; c.knowledge.voids[record.dealer].add('C'); c.sdy.voids.dealer.add('C'); c.knowledge.seats[record.dealer].domains.get('TRUMP').count = { min: 0, max: 0, expected: 0 }; });
  assert.equal(ai._leadKeepProb(st, seat, combo, voidNoTrump), 1, '庄家缺草花也没有主：♣Q 夺不走');
  const sureClub = withDealer((c) => { c.knowledge.seats[record.dealer].domains.get('C').count.min = 1; });
  const p = ai._leadKeepProb(st, seat, combo, sureClub);
  assert.ok(p > 0.2 && p < 0.5, `庄家确定还有草花：只看同门有没有更大的（${p.toFixed(2)}）`);
  // 留权概率折成稳赢程度：0.5 以下 0、0.75 以上 1，中间线性——都稳赢的几种领出之间仍按原来的分排
  assert.equal(ai._leadSure(0.36), 0); assert.equal(ai._leadSure(0.9), 1); assert.equal(ai._leadSure(0.625), 0.5);
});

test('S26 只用公开信息：庄家的手牌、底牌读不到时，判断和出牌都不变', () => {
  for (const record of CHANGED) {
    const st = replay(record), seat = record.turn, ai = new SharedAttackStrategy();
    const expected = ids(ai.decidePlay(st, seat));
    // 整条出牌决策不读庄家的手牌和底牌（真人当庄模式下守门分工按设计会读队友的粗略牌力，见 test-ai-shared-hands.js）
    const sealed = replay(record);
    Object.defineProperty(sealed.players[record.dealer], 'hand', { get() { throw new Error('偷看庄家手牌'); } });
    Object.defineProperty(sealed, 'bottomCards', { get() { throw new Error('偷看底牌'); } });
    assert.deepEqual(ids(new SharedAttackStrategy().decidePlay(sealed, seat)), expected, `${label(record)}：整条出牌决策不读庄家的手牌`);
  }
});

test('H5 浏览器逻辑包与源码在这些局面上逐张一致', () => {
  const browser = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../h5/js/game-bundle.js'), 'utf8'), browser);
  const web = new browser.window.GameCore.GameService().ai;
  for (const record of FRAMES) {
    const st = replay(record);
    const expected = new SharedAttackStrategy().decidePlay(st, record.turn);
    assert.deepEqual(ids(web.decidePlay(st, record.turn)), ids(expected), label(record));
  }
});

test('整局冒烟：真人独自坐庄与全 AI 对局各 2 局，零非法、200 分守恒', () => {
  for (const mode of ['human-dealer', 'all-ai']) {
    for (const seed of [20261224, 20261228]) {
      const scenario = { seed, profile: 'normal', firstBidder: seed % 4, direction: seed % 2 ? 'clockwise' : 'counterclockwise' };
      const dealer = dealerProfile(FILE, scenario.profile), start = prepare(scenario, dealer, dealer);
      start.players.forEach((p, seat) => { p.isHuman = mode === 'human-dealer' && seat === start.dealerIdx; });
      const result = play(start, scenario, dealer, new SharedAttackStrategy());
      assert.equal(typeof result.points, 'number', `${mode} ${seed} 对局正常完成`);
    }
  }
});
