'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

// ========== 闲家视角：真人闲家 vs AI 闲家的表现 ==========
console.log('=== 庄家身份 vs 结局 ===');
const humanDealer = rounds.filter(r => r.dealerIdx === r.humanSeat);
const aiDealer = rounds.filter(r => r.dealerIdx !== r.humanSeat);
console.log('真人庄:', humanDealer.length, '局 庄胜率', pct(humanDealer.filter(r => r.winner === 'dealer').length, humanDealer.length));
console.log('AI 庄:', aiDealer.length, '局 庄胜率', pct(aiDealer.filter(r => r.winner === 'dealer').length, aiDealer.length));
console.log('AI庄平均庄分:', (aiDealer.reduce((s, r) => s + r.dealerPoints, 0) / aiDealer.length).toFixed(1));
console.log('真人庄平均庄分:', (humanDealer.reduce((s, r) => s + r.dealerPoints, 0) / humanDealer.length).toFixed(1));

// ========== 闲家领出单张 vs 对子：丢墩分析 ==========
console.log('\n=== 闲家领副牌对子（383墩）被庄家夺走的情况 ===');
let pairLead = 0, pairLeadDealerWin = 0, pairLeadDealerWinByRuff = 0, pairLeadPts = 0, pairLeadDealerPts = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat === r.dealerIdx || t.leadDomain === 'TRUMP' || t.leadType !== 'pair') continue;
    pairLead++; pairLeadPts += t.points;
    if (t.winner === r.dealerIdx) {
      pairLeadDealerWin++; pairLeadDealerPts += t.points;
      const dp = t.plays.find(p => p.seat === r.dealerIdx);
      if (dp && dp.allTrump) pairLeadDealerWinByRuff++;
    }
  }
}
console.log('闲家领副对:', pairLead, '墩，庄家夺墩', pct(pairLeadDealerWin, pairLead), '其中将吃夺走', pairLeadDealerWinByRuff, '墩（', pct(pairLeadDealerWinByRuff, pairLead), '）；墩均分', (pairLeadPts / pairLead).toFixed(1));

// ========== 墩权转换：庄家连续领出能力 ==========
console.log('\n=== 庄家连续赢墩（领出权保持） ===');
let streaks = [];
for (const r of rounds) {
  let cur = 0;
  r.tricks.forEach(t => {
    if (t.winner === r.dealerIdx) { cur++; }
    else { if (cur) streaks.push(cur); cur = 0; }
  });
  if (cur) streaks.push(cur);
}
const avgStreak = streaks.reduce((s, x) => s + x, 0) / streaks.length;
console.log('庄家最长连赢墩分布: 均值', avgStreak.toFixed(2), '最大', Math.max(...streaks));
const hist = {};
streaks.forEach(s => { const k = s >= 5 ? '5+' : String(s); hist[k] = (hist[k] || 0) + 1; });
console.log(JSON.stringify(hist));

// ========== 前期分差轨迹：胜负分水岭 ==========
console.log('\n=== 前 N 墩庄家累计分与最终胜负 ===');
for (const N of [4, 8, 12]) {
  let winHi = 0, nHi = 0, winLo = 0, nLo = 0;
  for (const r of rounds) {
    const cum = r.tricks.slice(0, N).filter(t => t.winner === r.dealerIdx).reduce((s, t) => s + t.points, 0);
    // 前 N 墩总分的期望占比：N/总墩数 * 200 分
    const expectedShare = (N / r.tricks.length) * 200;
    const ratio = cum / expectedShare;
    if (ratio >= 0.55) { nHi++; if (r.winner === 'dealer') winHi++; }
    else { nLo++; if (r.winner === 'dealer') winLo++; }
  }
  console.log(`前${N}墩庄分≥期望55%: ${nHi}局 庄胜率${pct(winHi, nHi)}；<55%: ${nLo}局 庄胜率${pct(winLo, nLo)}`);
}

// ========== 庄家失败局复盘：差多少分 ==========
console.log('\n=== 庄家失败局的分差 ===');
const failedDealer = rounds.filter(r => r.winner !== 'dealer');
const gaps = failedDealer.map(r => r.contract - r.dealerPoints);
const gapHist = { '≤10': 0, '11-20': 0, '21-30': 0, '31-40': 0, '>40': 0 };
gaps.forEach(g => { const k = g <= 10 ? '≤10' : g <= 20 ? '11-20' : g <= 30 ? '21-30' : g <= 40 ? '31-40' : '>40'; gapHist[k]++; });
console.log('庄败局数:', failedDealer.length, '平均差', (gaps.reduce((s, g) => s + g, 0) / gaps.length).toFixed(1), '分');
console.log(JSON.stringify(gapHist));

// ========== 攻方分数来源 ==========
console.log('\n=== 攻方得分来源（庄家领出墩 vs 闲家领出墩） ===');
let attPtsOnDealerLead = 0, attPtsOnAttLead = 0, attTricksOnDealerLead = 0, attTricksOnAttLead = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.winner === r.dealerIdx) continue;
    if (t.leadSeat === r.dealerIdx) { attPtsOnDealerLead += t.points; attTricksOnDealerLead++; }
    else { attPtsOnAttLead += t.points; attTricksOnAttLead++; }
  }
}
console.log('庄家领出墩被攻方夺走:', attTricksOnDealerLead, '墩，得分', attPtsOnDealerLead, '（攻方总分的', pct(attPtsOnDealerLead, attPtsOnDealerLead + attPtsOnAttLead), '）');
console.log('闲家领出墩攻方保住:', attTricksOnAttLead, '墩，得分', attPtsOnAttLead, '（攻方总分的', pct(attPtsOnAttLead, attPtsOnDealerLead + attPtsOnAttLead), '）');

// ========== 主牌对子领出的收益细节 ==========
console.log('\n=== 庄家领主对：闲家有主对可跟吗 ===');
let tp = 0, followPair = 0, scatter = 0, voidDiscard = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || t.leadType !== 'pair') continue;
    tp++;
    for (const p of t.plays) {
      if (p.seat === t.leadSeat) continue;
      if (p.cards.length === 2 && p.cards[0] === p.cards[1]) followPair++;
      else if (p.allTrump) scatter++;
      else voidDiscard++;
    }
  }
}
console.log('庄领主对墩:', tp, '闲家跟出对子', followPair, '次，散跟主', scatter, '次，垫副', voidDiscard, '次');
