'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

// ========== 1. 庄家主牌领出顺序：主对→主对 连打的收益 ==========
console.log('=== 1. 庄家连续领主对（清主节奏） ===');
let pairLeadStreaks = [];
for (const r of rounds) {
  let cur = 0;
  r.tricks.forEach(t => {
    if (t.leadSeat === r.dealerIdx && t.leadDomain === 'TRUMP' && t.leadType === 'pair') cur++;
    else { if (cur) pairLeadStreaks.push(cur); cur = 0; }
  });
  if (cur) pairLeadStreaks.push(cur);
}
const ps = {};
pairLeadStreaks.forEach(s => { ps[s] = (ps[s] || 0) + 1; });
console.log('连续主对墩分布:', JSON.stringify(ps));

// ========== 2. 庄家何时把王/2 领出去（浪费模式） ==========
console.log('\n=== 2. 庄家领主单用王/2 的时机（输墩率） ===');
const jokerLead = { early: { n: 0, lost: 0, pts: 0 }, late: { n: 0, lost: 0, pts: 0 } };
const smallLead = { early: { n: 0, lost: 0, pts: 0 }, late: { n: 0, lost: 0, pts: 0 } };
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || t.leadType !== 'single') return;
    const isBig = t.leadCards[0].includes('王') || t.leadCards[0].includes('2');
    const phase = i < 10 ? 'early' : 'late';
    const stat = isBig ? jokerLead : smallLead;
    stat[phase].n++; stat[phase].pts += t.points;
    if (t.winner !== r.dealerIdx) stat[phase].lost++;
  });
}
for (const [name, stat] of [['王/2领主单', jokerLead], ['小主领主单', smallLead]]) {
  console.log(`${name} 前10墩: ${stat.early.n}墩 输墩率${pct(stat.early.lost, stat.early.n)} | 10墩后: ${stat.late.n}墩 输墩率${pct(stat.late.lost, stat.late.n)}`);
}

// ========== 3. 闲家主牌接力（AI 互相压庄） vs 真人 ==========
console.log('\n=== 3. 压掉庄家领出主单的人用的牌 ==========');
let overrideByHuman = { '王': 0, '2': 0, '主A/K': 0, '小主': 0 };
let overrideByAI = { '王': 0, '2': 0, '主A/K': 0, '小主': 0 };
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || t.leadType !== 'single') continue;
    if (t.winner === r.dealerIdx || t.winner === t.leadSeat) continue;
    const wp = t.plays.find(p => p.seat === t.winner);
    if (!wp || !wp.cards.length) continue;
    const c = wp.cards[0];
    const isHuman = t.winner === r.humanSeat;
    const stat = isHuman ? overrideByHuman : overrideByAI;
    if (c.includes('王')) stat['王']++;
    else if (c.includes('2')) stat['2']++;
    else if (c.includes('A') || c.includes('K')) stat['主A/K']++;
    else stat['小主']++;
  }
}
console.log('真人反压用牌:', JSON.stringify(overrideByHuman));
console.log('AI 反压用牌:', JSON.stringify(overrideByAI));

// ========== 4. 庄家将吃后的持续得分能力（将吃→赢墩链） ==========
console.log('\n=== 4. 庄家将吃后是否连续得分（连庄链） ===');
let ruffThenWinNext = 0, ruffThenLoseNext = 0, ruffLast = 0;
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (i === r.tricks.length - 1) { return; }
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    const ruffed = dp && dp.allTrump && t.leadDomain !== 'TRUMP' && t.winner === r.dealerIdx;
    if (!ruffed) return;
    // 之后连续庄家赢墩数
    let streak = 0;
    for (let j = i + 1; j < r.tricks.length; j++) {
      if (r.tricks[j].winner === r.dealerIdx) streak++;
      else break;
    }
    if (streak >= 2) ruffThenWinNext++;
    else ruffThenLoseNext++;
  });
}
console.log(`庄家将吃后连赢≥2墩: ${ruffThenWinNext}，未连赢: ${ruffThenLoseNext}`);

// ========== 5. 大分牌（10/K）在谁手里被将吃掉 ==========
console.log('\n=== 5. 闲家分牌被将吃收走的场景 ==========');
let ruffEatPts = 0, ruffEatN = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    if (!dp || !dp.allTrump || t.leadDomain === 'TRUMP') continue;
    if (t.winner !== r.dealerIdx) continue;
    ruffEatN++;
    ruffEatPts += t.points;
  }
}
console.log('庄家将吃收分: 总', ruffEatPts, '分 /', ruffEatN, '墩（场均', (ruffEatPts / rounds.length).toFixed(1), '分）');

// ========== 6. 庄家合同达成的分差节奏（领先 vs 逆转） ==========
console.log('\n=== 6. 庄家过线时刻（第一次庄分≥合同） ===');
const crossHist = { never: 0 };
for (const r of rounds) {
  let cum = 0, crossed = null;
  r.tricks.forEach((t, i) => {
    if (t.winner === r.dealerIdx) cum += t.points;
    if (crossed === null && cum >= r.contract) crossed = i;
  });
  if (crossed === null) crossHist.never++;
  else {
    const k = crossed < 6 ? '前6墩过线' : crossed < 10 ? '7-10墩过线' : crossed < 14 ? '11-14墩过线' : '15墩后过线';
    crossHist[k] = (crossHist[k] || 0) + 1;
  }
}
console.log(JSON.stringify(crossHist));

// ========== 7. 主花色长度 vs 庄胜率（从叫分/选主推断） ==========
console.log('\n=== 7. 庄家总主牌张数与胜率（从领出+跟牌+埋底重建） ===');
// 用主牌领出次数做粗略代理
const trumpLeadBuckets = { '0-4': { n: 0, w: 0 }, '5-7': { n: 0, w: 0 }, '8+': { n: 0, w: 0 } };
for (const r of rounds) {
  const tl = r.tricks.filter(t => t.leadSeat === r.dealerIdx && t.leadDomain === 'TRUMP').length;
  const k = tl <= 4 ? '0-4' : tl <= 7 ? '5-7' : '8+';
  trumpLeadBuckets[k].n++;
  if (r.winner === 'dealer') trumpLeadBuckets[k].w++;
}
for (const [k, s] of Object.entries(trumpLeadBuckets)) {
  console.log(`庄家主牌领出${k}次: ${s.n}局 庄胜率${pct(s.w, s.n)}`);
}

// ========== 8. 真人庄的埋底分与庄胜率 ==========
console.log('\n=== 8. 真人庄埋底分档位与胜率 ==========');
const bury = JSON.parse(fs.readFileSync('D:/sandayi/analysis/bury-stats.json', 'utf8'));
const humanBury = bury.filter(b => {
  const r = rounds.find(x => x.file === b.file);
  return r && r.dealerIdx === r.humanSeat;
});
const buckets8 = { '0分': [0, 0], '5-20': [0, 0], '25-40': [0, 0], '45+': [0, 0] };
for (const b of humanBury) {
  const k = b.buryPts === 0 ? '0分' : b.buryPts <= 20 ? '5-20' : b.buryPts <= 40 ? '25-40' : '45+';
  buckets8[k][0]++;
  if (b.winner === 'dealer') buckets8[k][1]++;
}
for (const [k, [n, w]] of Object.entries(buckets8)) console.log(`埋${k}: ${n}局 庄胜率${pct(w, n)}`);
