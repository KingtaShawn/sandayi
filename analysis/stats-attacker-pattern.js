'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

// ========== 真人闲家的领出选择（对比 AI 闲家） ==========
console.log('=== 真人 vs AI 闲家领出对比 ===');
const humanLead = { n: 0, byType: {} }, aiLead = { n: 0, byType: {} };
let humanLeadWin = 0, aiLeadWin = 0, humanLeadPts = 0, aiLeadPts = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat === r.dealerIdx) continue;
    const isHuman = t.leadSeat === r.humanSeat;
    const stat = isHuman ? humanLead : aiLead;
    const key = t.leadDomain === 'TRUMP' ? '主' + t.leadType : '副' + t.leadType;
    stat.n++;
    stat.byType[key] = (stat.byType[key] || 0) + 1;
    if (t.winner !== r.dealerIdx) {
      if (isHuman) { humanLeadWin++; humanLeadPts += t.points; }
      else { aiLeadWin++; aiLeadPts += t.points; }
    }
  }
}
console.log('真人闲家领出:', humanLead.n, '墩，攻方保墩率', pct(humanLeadWin, humanLead.n), '保住分', humanLeadPts);
console.log('  牌型:', JSON.stringify(humanLead.byType));
console.log('AI 闲家领出:', aiLead.n, '墩，攻方保墩率', pct(aiLeadWin, aiLead.n), '保住分', aiLeadPts);
console.log('  牌型:', JSON.stringify(aiLead.byType));

// ========== 喂分分析：闲家在庄家赢的墩上丢分的时机 ==========
console.log('\n=== 闲家丢分时机（庄家赢墩上闲家出分牌） ===');
// 分：庄家将吃局（闲家明知庄家缺门还出分？）/ 庄家跟牌赢
const feed = { earlyRuff: 0, lateRuff: 0, earlyFollow: 0, lateFollow: 0, trumpLead: 0 };
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (t.winner !== r.dealerIdx) return;
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    const ruffed = dp && dp.allTrump && t.leadDomain !== 'TRUMP';
    const late = i >= 8;
    for (const p of t.plays) {
      if (p.seat === r.dealerIdx) continue;
      const pts = p.pts;
      if (pts === 0) continue;
      if (ruffed) { if (late) feed.lateRuff += pts; else feed.earlyRuff += pts; }
      else if (t.leadSeat === r.dealerIdx) feed.trumpLead += pts;
      else { if (late) feed.lateFollow += pts; else feed.earlyFollow += pts; }
    }
  });
}
console.log(JSON.stringify(feed));

// ========== 庄家领主牌单张赢墩率低的原因 ==========
console.log('\n=== 庄家领主单张的输墩分析 ===');
let lostToBigger = 0, lostToPair = 0, total = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || t.leadType !== 'single') continue;
    total++;
    if (t.winner === r.dealerIdx) continue;
    // 输给谁出的什么
    const wp = t.plays.find(p => p.seat === t.winner);
    if (!wp) continue;
    if (wp.cards.length === 1 && wp.allTrump) lostToBigger++;
    else lostToPair++;
  }
}
console.log('庄领主单:', total, '墩；输墩中被更大单主压走', lostToBigger, '其他（对/甩跟等）', lostToPair);

// ========== 真人闲家抠底能力 ==========
console.log('\n=== 末墩赢家身份（真人闲家 vs AI 闲家） ===');
const lastWinner = { human: 0, ai: 0, dealer: 0 };
for (const r of rounds) {
  const last = r.tricks[r.tricks.length - 1];
  if (last.winner === r.dealerIdx) lastWinner.dealer++;
  else if (last.winner === r.humanSeat) lastWinner.human++;
  else lastWinner.ai++;
}
console.log(JSON.stringify(lastWinner));

// ========== 真人闲家的分牌管理 ==========
console.log('\n=== 闲家得分牌管理：真人 vs AI（10/K 的去处） ===');
// 闲家手上打出的分牌，进了己方墩 vs 进了庄家墩
let humanPtsToSelf = 0, humanPtsToDealer = 0, aiPtsToSelf = 0, aiPtsToDealer = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    for (const p of t.plays) {
      if (p.seat === r.dealerIdx) continue;
      const isHuman = p.seat === r.humanSeat;
      const toDealer = t.winner === r.dealerIdx;
      if (isHuman) { if (toDealer) humanPtsToDealer += p.pts; else humanPtsToSelf += p.pts; }
      else { if (toDealer) aiPtsToDealer += p.pts; else aiPtsToSelf += p.pts; }
    }
  }
}
console.log('真人闲家: 出分牌总量', humanPtsToSelf + humanPtsToDealer, '其中进己方', pct(humanPtsToSelf, humanPtsToSelf + humanPtsToDealer), '送庄家', pct(humanPtsToDealer, humanPtsToSelf + humanPtsToDealer));
console.log('AI 闲家: 出分牌总量', aiPtsToSelf + aiPtsToDealer, '其中进己方', pct(aiPtsToSelf, aiPtsToSelf + aiPtsToDealer), '送庄家', pct(aiPtsToDealer, aiPtsToSelf + aiPtsToDealer));
