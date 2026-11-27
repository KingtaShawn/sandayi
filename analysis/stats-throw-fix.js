'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

console.log('=== 甩牌按角色重新统计 ===');
const buckets = { humanAttThrow: [], humanDealerThrow: [], aiAttThrow: [], aiDealerThrow: [] };
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadType !== 'throw' && t.leadType !== 'eight') continue;
    const leadIsHuman = t.leadSeat === r.humanSeat;
    const leadIsDealer = t.leadSeat === r.dealerIdx;
    let key = null;
    if (leadIsHuman && leadIsDealer) key = 'humanDealerThrow';
    else if (leadIsHuman && !leadIsDealer) key = 'humanAttThrow';
    else if (!leadIsHuman && leadIsDealer) key = 'aiDealerThrow';
    else key = 'aiAttThrow';
    const dom = t.leadDomain === 'TRUMP' ? '主' : '副';
    buckets[key].push({ dom, n: t.leadN, pts: t.points, won: t.winner === t.leadSeat, teamWon: (t.winner === r.dealerIdx) === leadIsDealer });
  }
}
for (const [k, list] of Object.entries(buckets)) {
  if (!list.length) { console.log(k, ': 0'); continue; }
  const won = list.filter(t => t.won).length;
  const teamWon = list.filter(t => t.teamWon).length;
  const off = list.filter(t => t.dom === '副');
  console.log(`${k}: ${list.length}次（副甩${off.length}） 领出者收墩率${pct(won, list.length)} 本阵营收墩率${pct(teamWon, list.length)} 墩均分${(list.reduce((s, t) => s + t.pts, 0) / list.length).toFixed(1)}`);
}

// 真人闲家副甩细节
console.log('\n=== 真人闲家（真人非庄）甩牌细节 ===');
for (const r of rounds) {
  if (r.dealerIdx === r.humanSeat) continue;
  for (const t of r.tricks) {
    if (t.leadSeat !== r.humanSeat || t.leadType !== 'throw') continue;
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    const attWon = t.winner !== r.dealerIdx;
    console.log(`第${r.tricks.indexOf(t) + 1}墩 ${t.leadDomain === 'TRUMP' ? '主' : '副'}甩${t.leadN} [${t.leadCards.join(' ')}] 墩分${t.points} → 庄家${dp ? (dp.allTrump ? '将吃:' + dp.cards.join(' ') : dp.cards.join(' ')) : '-'} → ${attWon ? '攻方收' : '庄家收'}`);
  }
}
