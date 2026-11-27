'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/rounds.json', 'utf8'));

const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';
const fmtDate = t => new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit' });

console.log('=== 总览 ===');
console.log('总局数:', rounds.length);
const byAccount = {};
for (const r of rounds) {
  byAccount[r.account] = byAccount[r.account] || { n: 0, dealerWin: 0, asDealer: 0, humanDealer: 0 };
  byAccount[r.account].n++;
  if (r.winner === 'dealer') byAccount[r.account].dealerWin++;
  if (r.dealerIdx === r.humanSeat) { byAccount[r.account].asDealer++; if (r.winner === 'dealer') byAccount[r.account].humanDealer++; }
}
for (const [a, s] of Object.entries(byAccount)) {
  console.log(`${a}: ${s.n} 局，真人当庄 ${s.asDealer} 局（庄胜 ${s.humanDealer}，${pct(s.humanDealer, s.asDealer)}），真人闲家 ${s.n - s.asDealer} 局`);
}

console.log('\n=== 庄家整体胜率 ===');
const dealerWin = rounds.filter(r => r.winner === 'dealer').length;
console.log('庄胜率:', pct(dealerWin, rounds.length), `(${dealerWin}/${rounds.length})`);

console.log('\n=== 真人视角胜率 ===');
const humanAsDealer = rounds.filter(r => r.dealerIdx === r.humanSeat);
const humanAsAttacker = rounds.filter(r => r.dealerIdx !== r.humanSeat);
const humanDealerWin = humanAsDealer.filter(r => r.winner === 'dealer').length;
const humanAttWin = humanAsAttacker.filter(r => r.winner !== 'dealer').length;
console.log(`真人当庄: ${humanAsDealer.length} 局 胜 ${humanDealerWin} (${pct(humanDealerWin, humanAsDealer.length)})`);
console.log(`真人闲家: ${humanAsAttacker.length} 局 胜 ${humanAttWin} (${pct(humanAttWin, humanAsAttacker.length)})`);

console.log('\n=== 合同分分布 ===');
const contractDist = {};
for (const r of rounds) contractDist[r.contract] = (contractDist[r.contract] || 0) + 1;
Object.entries(contractDist).sort((a, b) => a[0] - b[0]).forEach(([c, n]) => {
  const sub = rounds.filter(r => r.contract === Number(c));
  const dw = sub.filter(r => r.winner === 'dealer').length;
  console.log(`合同 ${c}: ${n} 局，庄胜率 ${pct(dw, n)}，庄均分 ${(sub.reduce((s, r) => s + r.dealerPoints, 0) / n).toFixed(1)}`);
});

console.log('\n=== 真人当庄时合同与胜率 ===');
const hContract = {};
for (const r of humanAsDealer) {
  const k = r.contract;
  hContract[k] = hContract[k] || { n: 0, win: 0, pts: 0 };
  hContract[k].n++; hContract[k].pts += r.dealerPoints;
  if (r.winner === 'dealer') hContract[k].win++;
}
Object.entries(hContract).sort((a, b) => a[0] - b[0]).forEach(([c, s]) => {
  console.log(`合同 ${c}: ${s.n} 局，胜 ${s.win} (${pct(s.win, s.n)})，均分 ${(s.pts / s.n).toFixed(1)}`);
});

console.log('\n=== 叫分行为（真人） ===');
// 真人首报分 vs 成交
let firstBid = { pass: 0 }, maxBid = {};
for (const r of rounds) {
  const myBids = r.bids.filter(b => b.seat === r.humanSeat);
  if (myBids.length && myBids[0].score === null) firstBid.pass++;
  for (const b of myBids) {
    if (b.score !== null) maxBid[b.score] = (maxBid[b.score] || 0) + 1;
  }
}
console.log('真人首报 pass 局数:', firstBid.pass);
console.log('真人叫分分布:', JSON.stringify(maxBid));

console.log('\n=== 主牌花色选择（真人当庄） ===');
const suitDist = {};
for (const r of humanAsDealer) suitDist[r.trumpSuit] = (suitDist[r.trumpSuit] || 0) + 1;
console.log(JSON.stringify(suitDist));

console.log('\n=== 底牌与末墩 ===');
const bottomAvg = rounds.reduce((s, r) => s + (r.bottomPoints || 0), 0) / rounds.length;
console.log('平均底分:', bottomAvg.toFixed(1));
const lastDealer = rounds.filter(r => r.lastTrickWinner === r.dealerIdx).length;
const lastAttackerWhoWon = rounds.filter(r => r.winner !== 'dealer' && r.lastTrickWinner !== r.dealerIdx).length;
console.log('庄家赢末墩（收底）:', pct(lastDealer, rounds.length));
const attTakeBottom = rounds.filter(r => r.lastTrickWinner !== r.dealerIdx);
console.log('闲家赢末墩（抠底）:', pct(attTakeBottom.length, rounds.length), '平均抠走', (attTakeBottom.reduce((s, r) => s + r.bottomGained, 0) / Math.max(1, attTakeBottom.length)).toFixed(1), '分');
// 抠底对胜负的影响
const kouDiWin = attTakeBottom.filter(r => r.winner !== 'dealer').length;
console.log('闲家抠底局中闲家最终胜:', pct(kouDiWin, attTakeBottom.length));

console.log('\n=== 甩牌罚分 ===');
const penRounds = rounds.filter(r => (r.penalty?.dealer || 0) + (r.penalty?.attackers || 0) > 0);
console.log('出现罚分局数:', penRounds.length, '平均罚分', (penRounds.reduce((s, r) => s + (r.penalty?.dealer || 0) + (r.penalty?.attackers || 0), 0) / Math.max(1, penRounds.length)).toFixed(1));
