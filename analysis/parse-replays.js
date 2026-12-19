'use strict';
// 解析云端牌谱 → 每局结构化数据
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { deserializeState } = require(path.join(ROOT, 'miniprogram/core/state'));
const { transition } = require(path.join(ROOT, 'miniprogram/core/statemachine'));
const { domainOf, parseCombo, pointsOf } = require(path.join(ROOT, 'miniprogram/engine/combo'));
const { pointValue } = require(path.join(ROOT, 'miniprogram/engine/card'));

// replay-data/ 不在本机时先 node tools/fetch-replays.js 从云端拉
const dir = path.join(ROOT, 'replay-data');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));

function fmtCard(c) {
  if (c.isJoker) return c.rank === 'BJ' ? '大王' : '小王';
  const sym = { S: '♠', H: '♥', C: '♣', D: '♦' }[c.suit];
  return sym + c.rank;
}

const rounds = [];
let failed = 0;
const failFiles = [];

for (const f of files) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    let state = deserializeState(rec.initial);
    const settle = rec.settlement;
    const dealerIdx = settle ? settle.dealerIdx : state.dealerIdx;
    const contract = settle ? settle.contractScore : state.contractScore;

    const bids = [];
    let trumpSuitFinal = null;
    let buryCards = null;
    const tricks = [];
    let cur = null;
    const humanSeat = rec.initial.players.findIndex(p => p.isHuman);

    for (const action of rec.actions) {
      // 需要 Card 对象的动作：从当前手牌中解析
      let cards = null;
      if (action.type === 'PLAY' || action.type === 'BURY') {
        cards = (action.cards || []).map(id => state.players[action.playerIdx].hand.find(c => c.id === id)).filter(Boolean);
        if (cards.length !== (action.cards || []).length) throw new Error('找不到手牌 ' + JSON.stringify(action.cards));
      }
      if (action.type === 'SCORE_BID') bids.push({ seat: action.playerIdx, score: action.score });
      else if (action.type === 'PASS_BID') bids.push({ seat: action.playerIdx, score: null });
      else if (action.type === 'CHOOSE_TRUMP') trumpSuitFinal = action.suit;
      else if (action.type === 'BURY') buryCards = cards.map(fmtCard);

      if (action.type === 'PLAY') {
        const combo = parseCombo(cards, state.trumpInfo, state.config);
        const isLead = !cur;
        if (isLead) {
          cur = { trickNo: tricks.length, leadSeat: action.playerIdx, leadDomain: combo.isTrump ? 'TRUMP' : combo.suit, leadType: combo.type, leadN: combo.n, leadCards: cards.map(fmtCard), plays: [] };
        }
        const pts = pointsOf(cards, state.config);
        const doms = [...new Set(cards.map(c => domainOf(c, state.trumpInfo)))];
        cur.plays.push({
          seat: action.playerIdx, cards: cards.map(fmtCard), pts,
          allTrump: doms.length === 1 && doms[0] === 'TRUMP',
          mixed: doms.length > 1,
          followedLead: doms.length === 1 && doms[0] === cur.leadDomain,
        });
      }
      state = transition(state, { ...action, cards: cards || action.cards });
      if (action.type === 'PLAY' && !state.currentTrick) {
        const done = state.completedTricks[state.completedTricks.length - 1];
        cur.winner = done.winnerIdx; cur.points = done.points;
        tricks.push(cur); cur = null;
      }
    }
    rounds.push({
      file: f, account: f.split('-')[0],
      id: rec.id, startedAt: rec.startedAt,
      dealerIdx, humanSeat, contract, trumpSuit: trumpSuitFinal, buryCards,
      bids, tricksCount: tricks.length,
      dealerPoints: settle ? settle.dealerPoints : null,
      attackerPoints: settle ? settle.attackerPoints : null,
      winner: settle ? settle.winnerTeam : null,
      bottomPoints: settle ? settle.bottomPoints : null,
      bottomGained: settle ? settle.bottomGained : null,
      lastTrickWinner: tricks.length ? tricks[tricks.length - 1].winner : null,
      penalty: settle ? settle.penaltyPoints : null,
      tricks,
    });
  } catch (e) {
    failed++;
    failFiles.push(f + ': ' + e.message);
  }
}
console.log('解析成功', rounds.length, '局，失败', failed);
if (failFiles.length) console.log(failFiles.slice(0, 10).join('\n'));
fs.writeFileSync(path.join(__dirname, 'rounds.json'), JSON.stringify(rounds));
console.log('已写入 rounds.json，大小', (fs.statSync(path.join(__dirname, 'rounds.json')).size / 1024 / 1024).toFixed(1), 'MB');
