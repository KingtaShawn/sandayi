'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

// ========== A. 庄家领主牌单张 vs 对子的时机分析 ==========
console.log('=== A. 庄家主牌领出：单张 vs 对子的阶段效果 ===');
// 按前8墩/后段分
const leadTrumpPhase = { early: { single: { n: 0, dw: 0, pts: 0 }, pair: { n: 0, dw: 0, pts: 0 }, throw: { n: 0, dw: 0, pts: 0 } }, late: { single: { n: 0, dw: 0, pts: 0 }, pair: { n: 0, dw: 0, pts: 0 }, throw: { n: 0, dw: 0, pts: 0 } } };
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP') return;
    const phase = i < 8 ? 'early' : 'late';
    const type = ['single', 'pair', 'throw'].includes(t.leadType) ? t.leadType : 'throw';
    const s = leadTrumpPhase[phase][type];
    s.n++; s.pts += t.points;
    if (t.winner === r.dealerIdx) s.dw++;
  });
}
for (const [phase, types] of Object.entries(leadTrumpPhase)) {
  for (const [type, s] of Object.entries(types)) {
    if (s.n) console.log(`${phase === 'early' ? '前8墩' : '第9墩起'} 庄领主${type}: ${s.n}墩 庄赢墩率 ${pct(s.dw, s.n)} 墩均分 ${(s.pts / s.n).toFixed(1)}`);
  }
}

// ========== B. 闲家跟牌行为分析：庄家领主单张时闲家垫什么 ==========
console.log('\n=== B. 庄家领主牌单张时，闲家的应对与丢分 ===');
const followOnTrumpSingle = { followTrump: 0, followTrumpPts: 0, discardOff: 0, discardOffPts: 0, dealerWinWhenAllFollow: 0, n: 0 };
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || t.leadType !== 'single') continue;
    followOnTrumpSingle.n++;
    let allFollowed = true;
    for (const p of t.plays) {
      if (p.seat === t.leadSeat) continue;
      if (p.allTrump) { followOnTrumpSingle.followTrump++; followOnTrumpSingle.followTrumpPts += p.pts; }
      else { followOnTrumpSingle.discardOff++; followOnTrumpSingle.discardOffPts += p.pts; allFollowed = false; }
    }
    if (allFollowed && t.winner === r.dealerIdx) followOnTrumpSingle.dealerWinWhenAllFollow++;
  }
}
console.log('庄领主单张墩数:', followOnTrumpSingle.n);
console.log('闲家跟主（张数）:', followOnTrumpSingle.followTrump, '平均分', (followOnTrumpSingle.followTrumpPts / Math.max(1, followOnTrumpSingle.followTrump)).toFixed(2));
console.log('闲家垫副牌（张数）:', followOnTrumpSingle.discardOff, '垫出平均分', (followOnTrumpSingle.discardOffPts / Math.max(1, followOnTrumpSingle.discardOff)).toFixed(2));

// ========== C. 闲家领副牌单张：庄家将吃率（逼烧主效果） ==========
console.log('\n=== C. 闲家领副牌单张/对子：庄家将吃（烧主）频率 ===');
let offLeadN = 0, dealerRuffed = 0, dealerRuffedPts = 0, dealerFollowed = 0, dealerFollowedWin = 0;
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat === r.dealerIdx || t.leadDomain === 'TRUMP') continue;
    offLeadN++;
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    if (!dp) continue;
    if (dp.allTrump) { dealerRuffed++; dealerRuffedPts += t.points; }
    else {
      dealerFollowed++;
      if (t.winner === r.dealerIdx) dealerFollowedWin++;
    }
  }
}
console.log('闲家领副牌墩数:', offLeadN);
console.log('庄家将吃（烧主）:', pct(dealerRuffed, offLeadN), `将吃墩平均分值 ${(dealerRuffedPts / Math.max(1, dealerRuffed)).toFixed(1)}`);
console.log('庄家跟副牌:', pct(dealerFollowed, offLeadN), '跟牌时庄家仍赢墩率', pct(dealerFollowedWin, dealerFollowed));

// ========== D. 大分墩（≥20分）是谁收走的 ==========
console.log('\n=== D. 大分墩（≥20分）归属 ===');
let bigTricks = 0, bigDealer = 0, bigByLead = {};
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.points < 20) continue;
    bigTricks++;
    const role = t.leadSeat === r.dealerIdx ? '庄家领' : '闲家领';
    bigByLead[role] = bigByLead[role] || { n: 0, dw: 0 };
    bigByLead[role].n++;
    if (t.winner === r.dealerIdx) { bigDealer++; bigByLead[role].dw++; }
  }
}
console.log('大分墩总数:', bigTricks, '庄家收走:', pct(bigDealer, bigTricks));
for (const [k, s] of Object.entries(bigByLead)) console.log(`${k}: ${s.n}墩，庄家收走 ${pct(s.dw, s.n)}`);

// ========== E. 零分墩比例 ==========
console.log('\n=== E. 零分墩 ===');
let zeroTricks = 0, totalT = 0, zeroByLead = {};
for (const r of rounds) {
  for (const t of r.tricks) {
    totalT++;
    if (t.points > 0) continue;
    zeroTricks++;
    const role = t.leadSeat === r.dealerIdx ? '庄家领' : '闲家领';
    zeroByLead[role] = (zeroByLead[role] || 0) + 1;
  }
}
console.log('零分墩:', pct(zeroTricks, totalT), JSON.stringify(zeroByLead));

// ========== F. 末墩赢家 vs 收底价值 ==========
console.log('\n=== F. 末墩与底分 ===');
const lastStats = { dealer: { n: 0, bottom: 0, win: 0 }, attacker: { n: 0, bottom: 0, win: 0 } };
for (const r of rounds) {
  const last = r.tricks[r.tricks.length - 1];
  const who = last.winner === r.dealerIdx ? 'dealer' : 'attacker';
  lastStats[who].n++;
  lastStats[who].bottom += r.bottomGained || 0;
  if (r.winner === 'dealer') lastStats[who].win++;
}
console.log('庄家收末墩:', lastStats.dealer.n, '局（其中庄胜', lastStats.dealer.win, '局），收底分均值', (lastStats.dealer.bottom / Math.max(1, lastStats.dealer.n)).toFixed(1));
console.log('闲家抠底:', lastStats.attacker.n, '局（其中庄胜', lastStats.attacker.win, '局），抠底均值', (lastStats.attacker.bottom / Math.max(1, lastStats.attacker.n)).toFixed(1));

// ========== G. 中断局：真人做庄时弃局模式 ==========
console.log('\n=== G. 中断局（打到一半）分析 ===');
const allRounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/rounds.json', 'utf8'));
const partial = allRounds.filter(r => r.winner === null && r.tricks.length > 0);
let humanDealerPartial = 0;
for (const r of partial) if (r.dealerIdx === r.humanSeat) humanDealerPartial++;
console.log('中断局:', partial.length, '其中真人当庄:', humanDealerPartial);

// ========== H. 埋底分析：庄家埋了多少分 ==========
console.log('\n=== H. 埋底分与结局 ===');
// 从原始牌谱拿 bottomCards 实际内容
const buryStats = [];
for (const r of allRounds) {
  if (!r.tricks.length) continue;
  const rec = JSON.parse(fs.readFileSync('D:/sandayi/replay-data/' + r.file, 'utf8'));
  // BURY 动作牌
  const buryAct = rec.actions.find(a => a.type === 'BURY');
  if (!buryAct) continue;
  const { pointValue } = require('D:/sandayi/miniprogram/engine/card');
  const pts = buryAct.cards.reduce((s, id) => {
    const parts = id.length === 4 ? { suit: id[1], rank: id.slice(2) } : null;
    // id 格式: deckIndex + suit + rank，rank 可能两位
    const suit = id[1];
    const rank = id.slice(2);
    return s + ({ '5': 5, '10': 10, 'K': 10 }[rank] || 0);
  }, 0);
  buryStats.push({ file: r.file, buryPts: pts, winner: r.winner, dealerIdx: r.dealerIdx, bottomPoints: r.bottomPoints });
}
const avgBury = buryStats.reduce((s, b) => s + b.buryPts, 0) / Math.max(1, buryStats.length);
console.log('可分析埋底局:', buryStats.length, '平均埋分:', avgBury.toFixed(1));
const highBury = buryStats.filter(b => b.buryPts >= 20);
const lowBury = buryStats.filter(b => b.buryPts < 20);
console.log('埋≥20分:', highBury.length, '局，庄胜率', pct(highBury.filter(b => b.winner === 'dealer').length, highBury.length));
console.log('埋<20分:', lowBury.length, '局，庄胜率', pct(lowBury.filter(b => b.winner === 'dealer').length, lowBury.length));
// 埋分与实际底分（被抠）
const buried = buryStats.filter(b => b.winner !== null);
const gouBottom = buried.filter(b => b.bottomPoints > 0);
console.log('有底分局:', gouBottom.length, '平均底分', (gouBottom.reduce((s, b) => s + b.bottomPoints, 0) / Math.max(1, gouBottom.length)).toFixed(1));
fs.writeFileSync('D:/sandayi/analysis/bury-stats.json', JSON.stringify(buryStats));
