'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

// ========== 真人闲家副牌甩牌(17次)的效果 ==========
console.log('=== 真人闲家副甩效果 ===');
const humanThrows = [];
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (t.leadSeat !== r.humanSeat || t.leadDomain === 'TRUMP') return;
    humanThrows.push({ no: i, n: t.leadN, pts: t.points, won: t.winner !== r.dealerIdx, dealerPts: r.dealerPoints, cards: t.leadCards.join(' '), winner: r.winner });
  });
}
humanThrows.filter(t => ['甩'].some(x => true)).forEach(t => {}); // noop

// 真人闲家甩牌特指 leadType=throw
const realThrows = [];
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (t.leadSeat !== r.humanSeat || t.leadDomain === 'TRUMP' || t.leadType !== 'throw') return;
    realThrows.push({ no: i, n: t.leadN, pts: t.points, won: t.winner !== r.dealerIdx, cards: t.leadCards.join(' ') });
  });
}
console.log('真人闲家甩牌次数:', realThrows.length, '攻方收墩率', pct(realThrows.filter(t => t.won).length, realThrows.length));
realThrows.slice(0, 10).forEach(t => console.log(`  第${t.no + 1}墩 ${t.n}张 [${t.cards}] 墩分${t.pts} ${t.won ? '攻方收' : '庄家收'}`));

// ========== AI 闲家副甩效果 ==========
console.log('\n=== AI 闲家副甩效果 ===');
const aiThrows = [];
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (t.leadSeat === r.humanSeat || t.leadSeat === r.dealerIdx || t.leadDomain === 'TRUMP' || t.leadType !== 'throw') return;
    aiThrows.push({ no: i, n: t.leadN, pts: t.points, won: t.winner !== r.dealerIdx });
  });
}
console.log('AI 闲家甩牌次数:', aiThrows.length, '攻方收墩率', pct(aiThrows.filter(t => t.won).length, aiThrows.length), '墩均分', (aiThrows.reduce((s, t) => s + t.pts, 0) / Math.max(1, aiThrows.length)).toFixed(1));

// ========== 庄家领主单 vs 主对的真实收益差 ==========
console.log('\n=== 庄家主牌领出：单张被反压用掉的牌 ===');
// 被压走时庄家自己用的主牌强度
let lostSingles = [];
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || t.leadType !== 'single') continue;
    if (t.winner === r.dealerIdx) continue;
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    if (dp) lostSingles.push(dp.cards[0]);
  }
}
const bigLoss = lostSingles.filter(c => c.includes('王') || c.includes('2')).length;
console.log('庄家主单输墩数:', lostSingles.length, '其中庄家出的单牌为王/2:', bigLoss, `(${pct(bigLoss, lostSingles.length)})`);

// ========== 主牌领出被反压的座位 ==========
console.log('\n=== 压掉庄家主牌单张的人是谁（真人/AI） ===');
let byHuman = 0, byAI = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || t.leadType !== 'single') continue;
    if (t.winner === r.dealerIdx) continue;
    if (t.winner === r.humanSeat) byHuman++; else byAI++;
  }
}
console.log('真人压掉:', byHuman, 'AI 压掉:', byAI);

// ========== 庄家首墩主对 vs 副单 的最终差异 ==========
console.log('\n=== 首墩领出与庄家总分（细化） ===');
for (const k of ['主对', '副对', '副单', '主甩', '副甩']) {
  const sub = rounds.filter(r => {
    const t = r.tricks[0];
    if (t.leadSeat !== r.dealerIdx) return false;
    const key = (t.leadDomain === 'TRUMP' ? '主' : '副') + (t.leadType === 'single' ? '单' : t.leadType === 'pair' ? '对' : '甩');
    return key === k;
  });
  if (!sub.length) continue;
  // 前4墩庄家赢墩率
  const first4 = sub.map(r => r.tricks.slice(0, 4).filter(t => t.winner === r.dealerIdx).length);
  console.log(`${k}: ${sub.length}局，前4墩庄均赢墩 ${(first4.reduce((s, x) => s + x, 0) / sub.length).toFixed(1)}，庄均分 ${(sub.reduce((s, r) => s + r.dealerPoints, 0) / sub.length).toFixed(0)}，胜率 ${pct(sub.filter(r => r.winner === 'dealer').length, sub.length)}`);
}

// ========== 闲家首攻门与庄家缺门关系 ==========
console.log('\n=== 闲家首攻（第一墩闲家领出）选择 ===');
// 首墩庄家领出居多，看第2-5墩闲家首次领出的门
const firstAttLead = {};
for (const r of rounds) {
  const t = r.tricks.find(x => x.leadSeat !== r.dealerIdx);
  if (!t) continue;
  const k = t.leadDomain === 'TRUMP' ? '主' + t.leadType : t.leadDomain + t.leadType;
  firstAttLead[k] = (firstAttLead[k] || 0) + 1;
}
console.log(JSON.stringify(firstAttLead));
