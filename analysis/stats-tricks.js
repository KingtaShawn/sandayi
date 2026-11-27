'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

console.log('=== 墩型分布（庄家 vs 闲家领出） ===');
let dealerLeads = 0, attackerLeads = 0, totalTricks = 0;
const leadTypeByRole = { dealer: {}, attacker: {} };
const domainLeadByRole = { dealer: {}, attacker: {} };
for (const r of rounds) {
  for (const t of r.tricks) {
    totalTricks++;
    const role = t.leadSeat === r.dealerIdx ? 'dealer' : 'attacker';
    if (role === 'dealer') dealerLeads++; else attackerLeads++;
    const key = t.leadType + (t.leadDomain === 'TRUMP' ? '(主)' : '');
    leadTypeByRole[role][key] = (leadTypeByRole[role][key] || 0) + 1;
    domainLeadByRole[role][t.leadDomain] = (domainLeadByRole[role][t.leadDomain] || 0) + 1;
  }
}
console.log('总墩数:', totalTricks, '庄家领出:', dealerLeads, '闲家领出:', attackerLeads);
console.log('庄家领出牌型:', JSON.stringify(leadTypeByRole.dealer));
console.log('闲家领出牌型:', JSON.stringify(leadTypeByRole.attacker));
console.log('庄家领出域:', JSON.stringify(domainLeadByRole.dealer));
console.log('闲家领出域:', JSON.stringify(domainLeadByRole.attacker));

console.log('\n=== 领出域的墩胜率（谁赢走该墩） ===');
// 分庄家领出/闲家领出 × 主牌/副牌，统计庄家赢墩率与墩均分
const stats = {};
function keyOf(role, domain) { return role + '领' + (domain === 'TRUMP' ? '主' : domain); }
for (const r of rounds) {
  for (const t of r.tricks) {
    const role = t.leadSeat === r.dealerIdx ? 'dealer' : 'attacker';
    const k = keyOf(role, t.leadDomain);
    stats[k] = stats[k] || { n: 0, dealerWin: 0, pts: 0, dealerPts: 0 };
    stats[k].n++; stats[k].pts += t.points;
    if (t.winner === r.dealerIdx) { stats[k].dealerWin++; stats[k].dealerPts += t.points; }
  }
}
for (const [k, s] of Object.entries(stats)) {
  console.log(`${k}: ${s.n}墩，庄家赢墩率 ${pct(s.dealerWin, s.n)}，墩均分 ${(s.pts / s.n).toFixed(1)}，庄家收分占比 ${pct(s.dealerPts, s.pts)}`);
}

console.log('\n=== 领出牌型的墩胜率 ===');
const stats2 = {};
for (const r of rounds) {
  for (const t of r.tricks) {
    const role = t.leadSeat === r.dealerIdx ? 'dealer' : 'attacker';
    const k = role + '领' + t.leadType + (t.leadDomain === 'TRUMP' ? '主' : '副');
    stats2[k] = stats2[k] || { n: 0, dealerWin: 0, pts: 0 };
    stats2[k].n++; stats2[k].pts += t.points;
    if (t.winner === r.dealerIdx) stats2[k].dealerWin++;
  }
}
for (const [k, s] of Object.entries(stats2).sort((a, b) => b[1].n - a[1].n)) {
  console.log(`${k}: ${s.n}墩，庄家赢墩率 ${pct(s.dealerWin, s.n)}，墩均分 ${(s.pts / s.n).toFixed(1)}`);
}

console.log('\n=== 按墩序的庄家赢墩率与分值 ===');
const byNo = {};
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    byNo[i] = byNo[i] || { n: 0, dw: 0, pts: 0, dpts: 0 };
    byNo[i].n++; byNo[i].pts += t.points;
    if (t.winner === r.dealerIdx) { byNo[i].dw++; byNo[i].dpts += t.points; }
  });
}
Object.entries(byNo).sort((a, b) => a[0] - b[0]).forEach(([i, s]) => {
  console.log(`第${Number(i) + 1}墩: ${s.n}局，庄赢墩率 ${pct(s.dw, s.n)}，墩均分 ${(s.pts / s.n).toFixed(1)}，庄收分占比 ${pct(s.dpts, s.pts)}`);
});

console.log('\n=== 末墩（第14~25墩）归属 ===');
const lastTrickStats = { dealer: 0, attacker: 0, pts: 0 };
for (const r of rounds) {
  const t = r.tricks[r.tricks.length - 1];
  if (t.winner === r.dealerIdx) lastTrickStats.dealer++; else lastTrickStats.attacker++;
  lastTrickStats.pts += t.points + (r.bottomPoints || 0);
}
console.log('庄家收末墩:', lastTrickStats.dealer, '闲家抠底:', lastTrickStats.attacker);

console.log('\n=== 墩分分布 ===');
const trickPtsDist = {};
for (const r of rounds) for (const t of r.tricks) {
  const k = t.points === 0 ? '0' : t.points <= 5 ? '1-5' : t.points <= 10 ? '6-10' : t.points <= 20 ? '11-20' : t.points <= 30 ? '21-30' : '30+';
  trickPtsDist[k] = (trickPtsDist[k] || 0) + 1;
}
console.log(JSON.stringify(trickPtsDist));
