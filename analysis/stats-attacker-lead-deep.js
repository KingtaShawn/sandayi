'use strict';
const fs = require('fs');
const rounds = JSON.parse(fs.readFileSync('D:/sandayi/analysis/complete-rounds.json', 'utf8'));
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + '%' : '-';

// ========== 真人闲家甩牌为什么失败：被庄家将吃的具体分析 ==========
console.log('=== 真人闲家甩牌失败复盘（前 5 个） ===');
const humanThrows = [];
for (const r of rounds) {
  r.tricks.forEach((t, i) => {
    if (t.leadSeat !== r.humanSeat || t.leadDomain === 'TRUMP' || t.leadType !== 'throw') return;
    const dp = t.plays.find(p => p.seat === r.dealerIdx);
    humanThrows.push({
      no: i + 1, n: t.leadN, pts: t.points, won: t.winner !== r.dealerIdx,
      cards: t.leadCards.join(' '),
      dealerResp: dp ? (dp.allTrump ? '将吃' + dp.cards.join(' ') : dp.cards.join(' ')) : '-',
      trickPts: t.points,
    });
  });
}
for (const t of humanThrows.slice(0, 12)) {
  console.log(`第${t.no}墩 甩${t.n}张 [${t.cards}] 墩分${t.pts} → 庄家${t.dealerResp} → ${t.won ? '攻方收' : '庄家收'}`);
}
console.log('真人甩牌总次数:', humanThrows.length, '成功（攻方收）:', humanThrows.filter(t => t.won).length);
const ruffedCount = humanThrows.filter(t => t.dealerResp.includes('将吃')).length;
console.log('被庄家将吃:', ruffedCount, pct(ruffedCount, humanThrows.length));

// ========== AI 闲家跟主牌单张时的主牌消耗 ==========
console.log('SECTION');
let followStrength = { '王/2': 0, 'A/K': 0, '小主': 0 };
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || t.leadType !== 'single') continue;
    for (const p of t.plays) {
      if (p.seat === t.leadSeat || !p.allTrump) continue;
      for (const c of p.cards) {
        if (c.includes('王') || c.includes('2')) followStrength['王/2']++;
        else if (c.includes('A') || c.includes('K')) followStrength['A/K']++;
        else followStrength['小主']++;
      }
    }
  }
}
console.log('闲家跟主单牌构成:', JSON.stringify(followStrength));

// ========== 关键：庄家领主对，闲家散跟主的代价 ==========
console.log('SECTION');
let scatterCards = { '王/2': 0, 'A/K': 0, '小主': 0 };
for (const r of rounds) {
  for (const t of r.tricks) {
    if (t.leadSeat !== r.dealerIdx || t.leadDomain !== 'TRUMP' || t.leadType !== 'pair') continue;
    for (const p of t.plays) {
      if (p.seat === t.leadSeat || !p.allTrump) continue;
      if (p.cards.length === 2 && p.cards[0] === p.cards[1]) continue; // 跟了对子
      for (const c of p.cards) {
        if (c.includes('王') || c.includes('2')) scatterCards['王/2']++;
        else if (c.includes('A') || c.includes('K')) scatterCards['A/K']++;
        else scatterCards['小主']++;
      }
    }
  }
}
console.log('闲家散跟主牌构成:', JSON.stringify(scatterCards));

// ========== 真人庄 vs AI 庄的领出结构对比 ==========
console.log('\n=== 真人庄 vs AI 庄领出结构 ===');
function leadProfile(filterFn) {
  const sub = rounds.filter(filterFn);
  const total = sub.length;
  const prof = { 主对: 0, 主单: 0, 主甩: 0, 副单: 0, 副对: 0, 副甩: 0 };
  for (const r of sub) {
    for (const t of r.tricks) {
      if (t.leadSeat !== r.dealerIdx) continue;
      const key = (t.leadDomain === 'TRUMP' ? '主' : '副') + (t.leadType === 'single' ? '单' : t.leadType === 'pair' ? '对' : '甩');
      prof[key]++;
    }
  }
  const n = sub.reduce((s, r) => s + r.tricks.filter(t => t.leadSeat === r.dealerIdx).length, 0);
  return { rounds: total, leads: n, prof };
}
const hp = leadProfile(r => r.dealerIdx === r.humanSeat);
const ap = leadProfile(r => r.dealerIdx !== r.humanSeat);
console.log('真人庄:', hp.rounds, '局', hp.leads, '次领出，占比', JSON.stringify(Object.fromEntries(Object.entries(hp.prof).map(([k, v]) => [k, (100 * v / hp.leads).toFixed(1) + '%']))));
console.log('AI 庄:', ap.rounds, '局', ap.leads, '次领出，占比', JSON.stringify(Object.fromEntries(Object.entries(ap.prof).map(([k, v]) => [k, (100 * v / ap.leads).toFixed(1) + '%']))));

// ========== 前段领出：真人庄前6次领出主牌比例 ==========
console.log('\n=== 前6次领出的主/副比例 ===');
function earlyProfile(filterFn) {
  const sub = rounds.filter(filterFn);
  let trump = 0, off = 0;
  for (const r of sub) {
    const leads = r.tricks.filter(t => t.leadSeat === r.dealerIdx).slice(0, 6);
    for (const t of leads) { if (t.leadDomain === 'TRUMP') trump++; else off++; }
  }
  return { trump, off };
}
const he = earlyProfile(r => r.dealerIdx === r.humanSeat);
const ae = earlyProfile(r => r.dealerIdx !== r.humanSeat);
console.log('真人庄前6领出: 主', he.trump, '副', he.off, `主占比 ${pct(he.trump, he.trump + he.off)}`);
console.log('AI 庄前6领出: 主', ae.trump, '副', ae.off, `主占比 ${pct(ae.trump, ae.trump + ae.off)}`);
