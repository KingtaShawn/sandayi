'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

// ========== AI 庄的失败细节（AI 庄只有 45 局，但胜率仅 44.4%，比真人庄低 30pp） ==========
console.log('=== AI 庄失败模式 ===');
const aiDealer = rounds.filter(r => r.dealerIdx !== r.humanSeat);
const aiWin = aiDealer.filter(r => r.winner === 'dealer');
const aiLose = aiDealer.filter(r => r.winner !== 'dealer');
console.log('AI庄败局攻方均分:', (aiLose.reduce((s, r) => s + r.attackerPoints, 0) / aiLose.length).toFixed(1));

// AI 庄败局的分差
const gaps = aiLose.map(r => r.contract - r.dealerPoints);
console.log('AI庄败局分差分布:', JSON.stringify(gaps.sort((a, b) => a - b).slice(0, 20)));

// AI 庄的末墩收底率
const aiLast = aiDealer.filter(r => r.lastTrickWinner === r.dealerIdx).length;
console.log('AI庄末墩收底率:', pct(aiLast, aiDealer.length), '（真人庄:', pct(rounds.filter(r => r.dealerIdx === r.humanSeat && r.lastTrickWinner === r.dealerIdx).length, rounds.filter(r => r.dealerIdx === r.humanSeat).length), '）');

// ========== 真人闲家时 AI 庄被真人打崩的模式 ==========
console.log('\n=== 真人闲家在场时攻方表现 ===');
const humanAtt = rounds.filter(r => r.dealerIdx !== r.humanSeat);
// 这些局里真人闲家座位赢了多少墩、贡献多少分
let humanTrickWins = 0, humanPts = 0, aiMatePts = 0;
for (const r of humanAtt) {
  for (const t of r.tricks) {
    if (t.winner === r.humanSeat) { humanTrickWins++; humanPts += t.points; }
    else if (t.winner !== r.dealerIdx) aiMatePts += t.points;
  }
}
console.log('真人闲家赢墩总数:', humanTrickWins, '（场均', (humanTrickWins / humanAtt.length).toFixed(1), '墩），直接得分', humanPts);
console.log('AI 闲家队友得分:', aiMatePts);

// ========== 庄家赢墩里的分牌构成：庄家总分中「自己带分」vs「闲家喂分」vs「罚分」 ==========
console.log('\n=== 庄家得分的来源构成 ===');
let dealerSelfPts = 0, dealerFromFeed = 0, totalDealerPts = 0, dealerPenalty = 0;
for (const r of rounds) {
  totalDealerPts += r.dealerPoints;
  dealerPenalty += r.penalty?.dealer || 0;
  for (const t of r.tricks) {
    if (t.winner !== r.dealerIdx) continue;
    // 庄家自己出的分 + 闲家喂的分
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    dealerSelfPts += dp ? dp.pts : 0;
    for (const p of t.plays) if (p.seat !== r.dealerIdx) dealerFromFeed += p.pts;
  }
}
console.log('庄均总分:', (totalDealerPts / rounds.length).toFixed(1));
console.log('庄家自己出牌带分:', (dealerSelfPts / rounds.length).toFixed(1), '（', pct(dealerSelfPts, totalDealerPts), '）');
console.log('闲家喂给庄家的分:', (dealerFromFeed / rounds.length).toFixed(1), '（', pct(dealerFromFeed, totalDealerPts), '）');
console.log('攻方罚分给庄:', (dealerPenalty / rounds.length).toFixed(1));

// ========== 闲家喂分场景：庄家已毙/未出的状态 ==========
console.log('\n=== 闲家在庄家赢走的墩上垫出的分 ===');
// 分庄家将吃 vs 庄家跟牌赢
let feedOnRuff = 0, feedOnFollow = 0, feedOnTrumpLead = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.winner !== r.dealerIdx) continue;
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    const ruffed = dp && dp.allTrump && t.leadDomain !== 'TRUMP';
    for (const p of t.plays) {
      if (p.seat === r.dealerIdx || p.pts === 0) continue;
      if (ruffed) feedOnRuff += p.pts;
      else if (t.leadSeat === r.dealerIdx) feedOnTrumpLead += p.pts;
      else feedOnFollow += p.pts;
    }
  }
}
console.log('庄家将吃时闲家伴随丢分:', feedOnRuff, '（场均', (feedOnRuff / rounds.length).toFixed(1), '）');
console.log('庄家跟牌赢墩时闲家丢分:', feedOnFollow, '（场均', (feedOnFollow / rounds.length).toFixed(1), '）');
console.log('庄家领出墩（主牌多）闲家跟出分:', feedOnTrumpLead, '（场均', (feedOnTrumpLead / rounds.length).toFixed(1), '）');

// ========== 庄家将吃后下一墩的领出选择 ==========
console.log('\n=== 庄家将吃后的下一墩领出 ===');
const afterRuff = {};
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (i === r.tricks.length - 1) return;
    const next = r.tricks[i + 1];
    if (next.leadSeat !== r.dealerIdx) return;
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    const ruffed = dp && dp.allTrump && t.leadDomain !== 'TRUMP' && t.winner === r.dealerIdx;
    if (!ruffed) return;
    const key = next.leadDomain === 'TRUMP' ? '继续领主' + next.leadType : '换副牌' + (next.leadType === 'single' ? '单' : next.leadType === 'pair' ? '对' : '甩');
    afterRuff[key] = (afterRuff[key] || 0) + 1;
  });
}
console.log(JSON.stringify(afterRuff));

// ========== 闲家清主时机：庄家主牌耗尽的信号 ==========
console.log('\n=== 各家跟不出主牌（垫副牌）的时序 ===');
// 庄家领主牌时，闲家垫副牌（无主可跟）的首次出现墩号
const firstVoid = {};
for (const r of rounds) {
  const seen = new Set();
  r.tricks.forEach((t, i) => {
    if (t.leadDomain !== 'TRUMP' || t.leadSeat !== r.dealerIdx) return;
    for (const p of t.plays) {
      if (p.seat === t.leadSeat || p.allTrump) continue;
      if (!seen.has(p.seat)) {
        seen.add(p.seat);
        const bucket = i < 4 ? '0-3墩' : i < 8 ? '4-7墩' : i < 12 ? '8-11墩' : '12+墩';
        firstVoid[bucket] = (firstVoid[bucket] || 0) + 1;
      }
    }
  });
}
console.log('闲家首次无法跟主（垫副牌）的时机:', JSON.stringify(firstVoid));
