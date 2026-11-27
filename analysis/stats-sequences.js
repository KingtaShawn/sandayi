'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

// ========== 庄家领出的「牌型先后顺序」统计 ==========
console.log('=== 庄家领出顺序模式（每局前 6 次领出的类型序列） ===');
const seqStat = {};
for (const r of rounds) {
  const dealerLeads = r.tricks.filter(t => t.leadSeat === r.dealerIdx).slice(0, 6);
  const seq = dealerLeads.map(t => {
    const d = t.leadDomain === 'TRUMP' ? '主' : '副';
    const ty = t.leadType === 'single' ? '单' : t.leadType === 'pair' ? '对' : t.leadType === 'eight' ? '八' : '甩';
    return d + ty;
  }).join('→');
  seqStat[seq] = (seqStat[seq] || 0) + 1;
}
const top = Object.entries(seqStat).sort((a, b) => b[1] - a[1]).slice(0, 20);
for (const [seq, n] of top) {
  // 该序列的庄胜率
  const sub = rounds.filter(r => {
    const dl = r.tricks.filter(t => t.leadSeat === r.dealerIdx).slice(0, 6);
    return dl.map(t => (t.leadDomain === 'TRUMP' ? '主' : '副') + (t.leadType === 'single' ? '单' : t.leadType === 'pair' ? '对' : t.leadType === 'eight' ? '八' : '甩')).join('→') === seq;
  });
  const w = sub.filter(r => r.winner === 'dealer').length;
  const pts = sub.reduce((s, r) => s + r.dealerPoints, 0) / sub.length;
  console.log(`${seq}: ${n}局 庄胜率${pct(w, sub.length)} 庄均分${pts.toFixed(0)}`);
}

// ========== 庄家第一墩领出统计 ==========
console.log('\n=== 庄家第一墩领出与结局 ===');
const firstLead = {};
for (const r of rounds) {
  const t = r.tricks[0];
  const k = (t.leadDomain === 'TRUMP' ? '主' : '副') + (t.leadType === 'single' ? '单' : t.leadType === 'pair' ? '对' : '甩');
  firstLead[k] = firstLead[k] || { n: 0, win: 0, pts: 0, firstWin: 0 };
  firstLead[k].n++;
  firstLead[k].pts += r.dealerPoints;
  if (r.winner === 'dealer') firstLead[k].win++;
  if (t.winner === r.dealerIdx) firstLead[k].firstWin++;
}
for (const [k, s] of Object.entries(firstLead)) {
  console.log(`首墩${k}: ${s.n}局 首墩庄赢率${pct(s.firstWin, s.n)} 庄最终胜率${pct(s.win, s.n)} 庄均分${(s.pts / s.n).toFixed(0)}`);
}

// ========== 主牌甩牌（庄家清场收割）出现时机 ==========
console.log('\n=== 庄家主牌甩牌时机与收益 ===');
const trumpThrow = [];
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || !['throw', 'eight'].includes(t.leadType)) return;
    trumpThrow.push({ no: i, n: t.leadN, pts: t.points, won: t.winner === r.dealerIdx, id: r.id, cards: t.leadCards.join(' ') });
  });
}
const byPhase = { '0-7墩': { n: 0, pts: 0, win: 0 }, '8-11墩': { n: 0, pts: 0, win: 0 }, '12+墩': { n: 0, pts: 0, win: 0 } };
trumpThrow.forEach(t => {
  const k = t.no < 8 ? '0-7墩' : t.no < 12 ? '8-11墩' : '12+墩';
  byPhase[k].n++; byPhase[k].pts += t.pts;
  if (t.won) byPhase[k].win++;
});
for (const [k, s] of Object.entries(byPhase)) {
  if (s.n) console.log(`${k}: ${s.n}次 主甩 庄家收墩率${pct(s.win, s.n)} 墩均分${(s.pts / s.n).toFixed(1)}`);
}
console.log('主甩张数分布:', JSON.stringify(trumpThrow.reduce((h, t) => { h[t.n] = (h[t.n] || 0) + 1; return h; }, {})));

// ========== 闲家逼烧主的实际效果：庄家将吃后的主牌消耗 ==========
console.log('\n=== 逼烧主效果：庄家将吃用的主牌大小 ===');
// 看庄家将吃时用的主牌强度（从牌名解析）
let ruffCards = { '王/2': 0, 'A/K': 0, '其他主': 0 };
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.winner !== r.dealerIdx) continue;
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    if (!dp || !dp.allTrump || t.leadDomain === 'TRUMP') continue;
    for (const c of dp.cards) {
      if (c.includes('王')) ruffCards['王/2']++;
      else if (c.includes('2')) ruffCards['王/2']++;
      else if (c.includes('A') || c.includes('K')) ruffCards['A/K']++;
      else ruffCards['其他主']++;
    }
  }
}
console.log('庄家将吃消耗的主牌构成:', JSON.stringify(ruffCards));

// ========== 前期（前8墩）庄家副牌领出被将吃率 ==========
console.log('\n=== 庄家领副牌被闲家将吃 ===');
let dealerOffLead = 0, ruffedByAtt = 0, ruffedByAttPts = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain === 'TRUMP') continue;
    dealerOffLead++;
    if (t.winner !== r.dealerIdx) {
      const wp = t.plays.find(p => p.seat === t.winner);
      if (wp && wp.allTrump) { ruffedByAtt++; ruffedByAttPts += t.points; }
    }
  }
}
console.log('庄家领副牌墩:', dealerOffLead, '被闲家将吃', pct(ruffedByAtt, dealerOffLead), '丢失分值', ruffedByAttPts);
