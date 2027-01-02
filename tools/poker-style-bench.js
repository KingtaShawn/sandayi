'use strict';
// Fixed-seed seven-handed self-play style report: how loose and how aggressive each seat plays,
// plus table-wide action (hands ending preflop, pot sizes, all-ins, showdowns).
// Usage: node tools/poker-style-bench.js [engine.js] [hands] [seed] [trials]
const E = require(process.argv[2] || '../miniprogram/poker/engine');
const hands = Number(process.argv[3] || 1000), seed0 = Number(process.argv[4] || 392117) >>> 0;
const trials = Number(process.argv[5] || 160);
let seed = seed0;
const rng = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
const s = E.create(6);
const blank = () => ({vpip:0,pfr:0,limp:0,threeOpp:0,three:0,foldRaiseOpp:0,foldRaise:0,allinPre:0,
  betOpp:0,bet:0,faceBet:0,foldBet:0,callBet:0,raiseBet:0,agg:0,passive:0,allinPost:0,flopSeen:0,showdown:0,wonSD:0,net:0});
const st = s.players.map(p => Object.assign({name:p.name}, blank()));
const table = {endedPreflop:0,flopPlayers:0,potBB:0,allinHands:0,showdownHands:0,bigPots:0,decisions:0,
  allinStreet:[0,0,0,0],allinRaise:0,allinCall:0,raises:0,raiseWars:0};
const pct = (a, b) => (b ? +(100 * a / b).toFixed(1) : 0);
const started = Date.now();
for (let h = 0; h < hands; h++) {
  s.players.forEach(p => { p.chips = 2000; });
  E.start(s, rng);
  let steps = 0, flopReached = false, allin = false, streetRaises = 0, lastStreet = 0;
  while (!s.done) {
    if (++steps > 300) throw Error('牌局未能结束');
    const i = s.turn, p = s.players[i], t = st[i], street = s.street;
    if (street !== lastStreet) { lastStreet = street; streetRaises = 0; }
    const cost = Math.min(p.chips, s.current - p.bet), faced = s.current > (street === 0 ? 20 : 0);
    const m = E.decide(E.observation(s, i), rng, trials); table.decisions++;
    if (m.type === 'raise') { table.raises++; if (++streetRaises === 3) table.raiseWars++; }
    if (street === 0) {
      if (m.type === 'raise') { t.vpip++; t.pfr++; if (faced) t.three++; }
      else if (m.type === 'call' && cost > 0) { t.vpip++; if (!faced) t.limp++; }
      if (faced) { t.threeOpp++; t.foldRaiseOpp++; if (m.type === 'fold') t.foldRaise++; }
    } else {
      if (cost > 0) {
        t.faceBet++;
        if (m.type === 'fold') t.foldBet++; else if (m.type === 'call') { t.callBet++; t.passive++; } else { t.raiseBet++; t.agg++; }
      } else { t.betOpp++; if (m.type === 'raise') { t.bet++; t.agg++; } }
    }
    E.action(s, m.type, m.target);
    if (!p.folded && p.chips === 0) { allin = true; table.allinStreet[street]++; if (m.type === 'raise') table.allinRaise++; else table.allinCall++; if (street === 0) t.allinPre++; else t.allinPost++; }
    if (!flopReached && s.board.length >= 3) { flopReached = true; table.flopPlayers += s.players.filter(q => !q.folded).length; }
  }
  const potBB = s.players.reduce((a, p) => a + p.total, 0) / 20, showdown = s.board.length === 5 && s.players.filter(p => !p.folded).length > 1;
  if (!flopReached) table.endedPreflop++;
  if (allin) table.allinHands++;
  if (showdown) table.showdownHands++;
  if (potBB >= 50) table.bigPots++;
  table.potBB += potBB;
  s.players.forEach((p, i) => {
    const t = st[i];
    if (flopReached && !p.folded) t.flopSeen++;
    if (showdown && !p.folded) { t.showdown++; if (p.chips > 2000) t.wonSD++; }
    t.net += p.chips - 2000;
  });
}
const players = st.map(t => ({name:t.name, vpipPct:pct(t.vpip,hands), pfrPct:pct(t.pfr,hands), limpPct:pct(t.limp,hands),
  threeBetPct:pct(t.three,t.threeOpp), foldToRaisePct:pct(t.foldRaise,t.foldRaiseOpp), preAllin:t.allinPre,
  betWhenCheckedToPct:pct(t.bet,t.betOpp), foldToBetPct:pct(t.foldBet,t.faceBet), raiseVsBetPct:pct(t.raiseBet,t.faceBet),
  aggressionFactor:+(t.agg/(t.passive||1)).toFixed(2), aggressivePerHand:+(t.agg/hands).toFixed(2), callsPerHand:+(t.passive/hands).toFixed(2), postAllin:t.allinPost,
  wtsdPct:pct(t.showdown,t.flopSeen), wonAtShowdownPct:pct(t.wonSD,t.showdown), bbPer100:+(t.net/20/hands*100).toFixed(1)}));
console.log(JSON.stringify({hands, seed:seed0, trials, seconds:+((Date.now()-started)/1000).toFixed(1), decisions:table.decisions,
  table:{endedPreflopPct:pct(table.endedPreflop,hands), playersPerFlop:+(table.flopPlayers/(hands-table.endedPreflop||1)).toFixed(2),
    avgPotBB:+(table.potBB/hands).toFixed(1), allinHandsPct:pct(table.allinHands,hands), showdownPct:pct(table.showdownHands,hands),
    potsOver50bbPct:pct(table.bigPots,hands), allinByStreet:table.allinStreet, allinRaise:table.allinRaise, allinCall:table.allinCall,
    raisesPerHand:+(table.raises/hands).toFixed(2), streetsWith3plusRaisesPct:pct(table.raiseWars,hands)},
  players}, null, 1));
