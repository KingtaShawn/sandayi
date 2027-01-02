"use strict";
// Shared no-limit hold'em engine. Chips are integers; bots receive only public information.
(function (root) {
  const names = ["你", "小扁豆", "儿颠颠", "三老蛤", "滴滴佬", "马老五", "小腊顺", "霜刃", "逐浪"];
  const labels = [
    "高牌",
    "一对",
    "两对",
    "三条",
    "顺子",
    "同花",
    "葫芦",
    "四条",
    "同花顺",
  ];
  function deck(rng = Math.random) {
    const d = Array.from({ length: 52 }, (_, i) => i);
    for (let i = 51; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [d[i], d[j]] = [d[j], d[i]];
    }
    return d;
  }
  const rank = (c) => (c % 13) + 2;
  function five(cards) {
    const rs = cards.map(rank).sort((a, b) => b - a),
      counts = {};
    rs.forEach((r) => (counts[r] = (counts[r] || 0) + 1));
    const groups = Object.keys(counts)
      .map(Number)
      .sort((a, b) => counts[b] - counts[a] || b - a);
    const flush = cards.every(
      (c) => Math.floor(c / 13) === Math.floor(cards[0] / 13),
    );
    let u = [...new Set(rs)];
    if (u.includes(14)) u.push(1);
    let straight = 0;
    for (let i = 0; i <= u.length - 5; i++)
      if (u[i] - u[i + 4] === 4) {
        straight = u[i];
        break;
      }
    let v;
    if (flush && straight) v = [8, straight];
    else if (counts[groups[0]] === 4) v = [7, ...groups];
    else if (counts[groups[0]] === 3 && counts[groups[1]] === 2)
      v = [6, ...groups];
    else if (flush) v = [5, ...rs];
    else if (straight) v = [4, straight];
    else if (counts[groups[0]] === 3) v = [3, ...groups];
    else if (counts[groups[0]] === 2 && counts[groups[1]] === 2)
      v = [2, ...groups];
    else if (counts[groups[0]] === 2) v = [1, ...groups];
    else v = [0, ...rs];
    while (v.length < 6) v.push(0);
    return v.reduce((a, b) => a * 15 + b, 0);
  }
  function evaluate(cards) {
    let best = 0;
    for (let a = 0; a < cards.length - 4; a++)
      for (let b = a + 1; b < cards.length - 3; b++)
        for (let c = b + 1; c < cards.length - 2; c++)
          for (let d = c + 1; d < cards.length - 1; d++)
            for (let e = d + 1; e < cards.length; e++)
              best = Math.max(
                best,
                five([cards[a], cards[b], cards[c], cards[d], cards[e]]),
              );
    return best;
  }
  // Keep the exact cards as well as the rank, for showdown presentation.
  function bestFive(cards) {
    if (!cards || cards.length < 5) return null;
    let best = -1, selected = null;
    for (let a = 0; a < cards.length - 4; a++)
      for (let b = a + 1; b < cards.length - 3; b++)
        for (let c = b + 1; c < cards.length - 2; c++)
          for (let d = c + 1; d < cards.length - 1; d++)
            for (let e = d + 1; e < cards.length; e++) {
              const choice = [cards[a], cards[b], cards[c], cards[d], cards[e]];
              const score = five(choice);
              if (score > best) { best = score; selected = choice; }
            }
    const category = Math.floor(best / Math.pow(15, 5));
    const high = Math.floor(best / Math.pow(15, 4)) % 15;
    return {score: best, cards: selected, name: category === 8 && high === 14 ? '皇家同花顺' : labels[category]};
  }
  function winningHands(s) {
    if (!s.done || !Array.isArray(s.winners)) return [];
    return s.winners.map(i => {
      const p = s.players[i];
      const hand = s.board && s.board.length === 5 && p.hole && p.hole.length === 2 ? bestFive(p.hole.concat(s.board)) : null;
      return {seat:i, player:p.name, name:hand ? hand.name : '无人跟注获胜', cards:hand ? hand.cards : []};
    });
  }
  function card(c) {
    return (
      ["♠", "♥", "♣", "♦"][Math.floor(c / 13)] +
      ({ 11: "J", 12: "Q", 13: "K", 14: "A" }[rank(c)] || rank(c))
    );
  }
  function create(n = 6) {
    if (!Number.isInteger(n) || n < 2 || n > 8) throw Error("AI 数量需为 2～8");
    return {
      players: names.slice(0, n + 1).map((name) => ({ name, chips: 2000 })),
      dealer: -1,
      hand: 0,
      done: true,
      log: [],
    };
  }
  function next(s, i, predicate) {
    for (let k = 1; k <= s.players.length; k++) {
      let j = (i + k) % s.players.length;
      if (predicate(s.players[j], j)) return j;
    }
    return -1;
  }
  function pay(s, i, amount) {
    const p = s.players[i],
      v = Math.min(p.chips, amount);
    p.chips -= v;
    p.bet += v;
    p.total += v;
  }
  function start(s, rng = Math.random) {
    if (!s.done) throw Error("本手尚未结束");
    // Rebuy only between hands, after settlement and before posting blinds.
    const rebuys = s.players.map((p, i) => p.chips === 0 ? i : -1).filter(i => i >= 0);
    rebuys.forEach(i => { s.players[i].chips += 2000; });
    s.rebuys = rebuys;
    s.winners = [];
    s.hand++;
    s.done = false;
    s.board = [];
    s.deck = deck(rng);
    s.street = 0;
    s.current = 20;
    s.minRaise = 20;
    s.log = rebuys.map(i => s.players[i].name + "：补码 2000");
    s.players.forEach((p, i) =>
      Object.assign(p, {
        hole: [],
        bet: 0,
        total: 0,
        folded: p.chips === 0,
        action: rebuys.includes(i) ? "补码 2000" : "",
        position: "",
      }),
    );
    s.dealer = next(s, s.dealer, (p) => p.chips > 0);
    s.players
      .filter((p) => !p.folded)
      .forEach((p) => (p.hole = [s.deck.pop(), s.deck.pop()]));
    let sb =
        s.players.filter((p) => !p.folded).length === 2
          ? s.dealer
          : next(s, s.dealer, (p) => !p.folded),
      bb = next(s, sb, (p) => !p.folded);
    // Position belongs to a hand, so retain it after folding or going all-in.
    s.players[s.dealer].position = sb === s.dealer ? "庄家/小盲" : "庄家";
    if (sb !== s.dealer) s.players[sb].position = "小盲";
    s.players[bb].position = "大盲";
    const earlyPositions = {
      2: [], 3: [], 4: ["枪口"], 5: ["枪口", "关煞"],
      6: ["枪口", "劫位", "关煞"],
      7: ["枪口", "中位", "劫位", "关煞"],
      8: ["枪口", "枪口+1", "中位", "劫位", "关煞"],
      9: ["枪口", "枪口+1", "枪口+2", "中位", "劫位", "关煞"],
    };
    let seat = bb;
    const count = s.players.filter(p => !p.folded).length;
    earlyPositions[count].forEach(position => {
      seat = next(s, seat, p => !p.folded);
      s.players[seat].position = position;
    });
    pay(s, sb, 10);
    pay(s, bb, 20);
    s.pending = s.players
      .map((p, i) => (p.chips && !p.folded ? i : -1))
      .filter((i) => i >= 0);
    s.rights = s.pending.slice();
    s.turn = next(s, bb, (p, i) => s.pending.includes(i));
    advance(s);
    return s;
  }
  function legal(s) {
    if (s.done || s.turn < 0) return {};
    const p = s.players[s.turn],
      call = Math.min(p.chips, s.current - p.bet);
    return {
      call,
      min: s.current + s.minRaise,
      max: p.bet + p.chips,
      raise:
        s.rights.includes(s.turn) &&
        p.bet + p.chips > s.current &&
        s.players.some((q, i) => i !== s.turn && !q.folded && q.chips > 0),
    };
  }
  // Presets return the player's total contribution on this betting round.
  // All displayed sizes use the pot after calling; result is the round total.
  function raiseTarget(s, preset) {
    const l = legal(s);
    if (!l.raise) return null;
    const pot = s.players.reduce((sum, p) => sum + (p.total || 0), 0);
    let desired;
    const fractions = {quarter: 1 / 4, third: 1 / 3, half: 1 / 2, twoThirds: 2 / 3, threeQuarters: 3 / 4, pot: 1, double: 2, triple: 3};
    if (Object.prototype.hasOwnProperty.call(fractions, preset)) {
      desired = s.current + Math.round((pot + l.call) * fractions[preset]);
    } else if (preset === "quad") {
      desired = s.current * 4;
    } else { throw Error("未知下注选项"); }
    return Math.min(l.max, Math.max(l.min, desired));
  }
  function action(s, type, target) {
    const i = s.turn,
      p = s.players[i],
      l = legal(s);
    if (s.done || !p || !s.pending.includes(i)) throw Error("尚未轮到行动");
    if (!["fold", "call", "raise"].includes(type)) throw Error("非法行动");
    if (
      type === "raise" &&
      (!l.raise ||
        !Number.isInteger(target) ||
        target <= s.current ||
        target > l.max ||
        (target < l.min && target !== l.max))
    )
      throw Error("加注金额无效");
    s.pending = s.pending.filter((j) => j !== i);
    s.rights = s.rights.filter((j) => j !== i);
    if (type === "fold") {
      p.folded = true;
      p.action = "弃牌";
    } else if (type === "call") {
      pay(s, i, l.call);
      p.action = l.call ? "跟注 " + l.call : "过牌";
    } else {
      const increase = target - s.current;
      pay(s, i, target - p.bet);
      s.current = target;
      p.action = "加注至 " + target;
      if (increase >= s.minRaise) {
        s.minRaise = increase;
        s.pending = s.players
          .map((q, j) => (j !== i && !q.folded && q.chips > 0 ? j : -1))
          .filter((j) => j >= 0);
        s.rights = s.pending.slice();
      } else
        s.players.forEach((q, j) => {
          if (
            j !== i &&
            !q.folded &&
            q.chips > 0 &&
            q.bet < s.current &&
            !s.pending.includes(j)
          )
            s.pending.push(j);
        });
    }
    s.log.push(p.name + "：" + p.action);
    s.turn = next(
      s,
      i,
      (q, j) => s.pending.includes(j) && !q.folded && q.chips > 0,
    );
    advance(s);
    return s;
  }
  function settle(s) {
    const ps = s.players,
      live = ps.filter((p) => !p.folded);
    s.awards = ps.map(() => 0);
    s.winners = [];
    const levels = [...new Set(ps.map((p) => p.total).filter(Boolean))].sort(
      (a, b) => a - b,
    );
    let prev = 0;
    levels.forEach((level) => {
      const contributors = ps.filter((p) => p.total >= level),
        pot = (level - prev) * contributors.length;
      prev = level;
      let eligible = ps
        .map((p, i) => (!p.folded && p.total >= level ? i : -1))
        .filter((i) => i >= 0);
      if (!eligible.length) {
        contributors.forEach((p) => {
          const i = ps.indexOf(p);
          s.awards[i] += level - (levels[levels.indexOf(level) - 1] || 0);
        });
        return;
      }
      let winners = eligible;
      if (live.length > 1) {
        let best = Math.max(
          ...eligible.map((i) => evaluate(ps[i].hole.concat(s.board))),
        );
        winners = eligible.filter(
          (i) => evaluate(ps[i].hole.concat(s.board)) === best,
        );
      }
      winners.sort(
        (a, b) =>
          ((a - s.dealer + ps.length - 1) % ps.length) -
          ((b - s.dealer + ps.length - 1) % ps.length),
      );
      winners.forEach((i, k) => {
        const amount = Math.floor(pot / winners.length) + (k < pot % winners.length ? 1 : 0);
        s.awards[i] += amount;
        // A one-contributor layer is an uncalled bet returned, not a won pot.
        if (contributors.length > 1 && amount > 0 && !s.winners.includes(i)) s.winners.push(i);
      });
    });
    ps.forEach((p, i) => (p.chips += s.awards[i]));
    s.done = true;
    s.turn = -1;
    s.result = s.awards
      .map((v, i) => (v ? ps[i].name + " 收获 " + v : ""))
      .filter(Boolean)
      .join(" · ");
  }
  function advance(s) {
    if (s.players.filter((p) => !p.folded).length === 1) {
      settle(s);
      return;
    }
    s.pending = s.pending.filter(
      (i) => !s.players[i].folded && s.players[i].chips > 0,
    );
    const active = s.players.filter((p) => !p.folded && p.chips > 0);
    if (active.length === 1 && active[0].bet >= s.current) s.pending = [];
    if (s.pending.length) return;
    if (s.street === 3) {
      settle(s);
      return;
    }
    s.street++;
    s.deck.pop();
    const count = s.street === 1 ? 3 : 1;
    for (let k = 0; k < count; k++) s.board.push(s.deck.pop());
    s.players.forEach((p) => {
      p.bet = 0;
      p.action = "";
    });
    s.current = 0;
    s.minRaise = 20;
    s.pending = s.players
      .map((p, i) => (!p.folded && p.chips > 0 ? i : -1))
      .filter((i) => i >= 0);
    s.rights = s.pending.slice();
    s.turn = next(s, s.dealer, (p, i) => s.pending.includes(i));
    if (s.pending.length <= 1) {
      s.pending = [];
      advance(s);
    }
  }
  // A zero stack during a hand may be an all-in, which remains eligible to win.
  function seatStatus(s, i) {
    const p = s.players[i];
    if (p.chips === 0 && (s.done || !p.hole || p.hole.length === 0)) return "eliminated";
    if (!s.hand) return "ready";
    if (s.done) return "survived";
    if (p.folded) return "folded";
    if (p.chips === 0) return "all-in";
    return "in-hand";
  }
  function observation(s, i) {
    return {
      hole: s.players[i].hole.slice(),
      board: s.board.slice(),
      street: s.street,
      dealer: s.dealer,
      seat: i,
      current: s.current,
      minRaise: s.minRaise,
      players: s.players.map((p) => ({
        chips: p.chips,
        bet: p.bet,
        total: p.total,
        folded: p.folded,
      })),
      canRaise: s.rights.includes(i),
    };
  }
  // Seat styles: looseness widens preflop ranges, aggression scales stabs,
  // bluff raises and bluff 3-bets. Seat 0 is the human and never asks the bot.
  const looseness = [0, 4, 0, 0, 5, 0, 4, 0, 0],
    aggression = [0.38, 0.55, 0.4, 0.33, 0.6, 0.47, 0.38, 0.42, 0.46];
  // Made-hand level on a board: 0 high card, 1 bottom pair or underpair, 2 middle
  // pair, 3 top pair weak kicker, 4 top pair good kicker, 5 overpair, then two
  // pair, trips, straight, flush, full house, quads, straight flush (6–12).
  function made(hole, board) {
    const cat = Math.floor(evaluate(hole.concat(board)) / 759375),
      hr = hole.map(rank),
      br = [...new Set(board.map(rank))].sort((a, b) => b - a);
    if (cat !== 1) return cat < 1 ? 0 : cat + 4;
    const paired = hr.filter((r) => br.includes(r));
    if (!paired.length) return hr[0] === hr[1] && hr[0] > br[0] ? 5 : 1;
    if (paired[0] !== br[0]) return paired[0] === br[br.length - 1] ? 1 : 2;
    return hr.find((r) => r !== br[0]) >= br[1] ? 4 : 3;
  }
  // What each level is worth against a first bettor and against a raiser, heads-up.
  const vsBettor = [0.28, 0.4, 0.5, 0.6, 0.66, 0.74, 0.82, 0.88, 0.9, 0.93, 0.97, 0.99, 0.99],
    vsRaiser = [0.12, 0.2, 0.3, 0.42, 0.48, 0.58, 0.68, 0.78, 0.82, 0.86, 0.93, 0.98, 0.98];
  function decide(o, rng = Math.random, trials = 160) {
    const p = o.players[o.seat],
      opponents = o.players.filter((q, i) => i !== o.seat && !q.folded).length,
      stack = p.bet + p.chips,
      pot = o.players.reduce((v, q) => v + q.total, 0),
      canRaise =
        o.canRaise &&
        stack > o.current &&
        o.players.some((q, i) => i !== o.seat && !q.folded && q.chips > 0),
      loose = looseness[o.seat] * 0.5,
      brave = aggression[o.seat] || 0.38;
    const known = new Set(o.hole.concat(o.board)),
      unknown = Array.from({ length: 52 }, (_, i) => i).filter(
        (c) => !known.has(c),
      );
    // Raises are clamped to the legal range; a short all-in is still a raise.
    const raiseTo = (target) => ({
      type: "raise",
      target: Math.min(stack, Math.max(o.current + o.minRaise, target)),
    });
    if (o.street === 0) {
      const r = o.hole.map(rank).sort((a, b) => b - a);
      const suited = Math.floor(o.hole[0] / 13) === Math.floor(o.hole[1] / 13);
      const pair = r[0] === r[1];
      let strength = pair ? 45 + r[0] * 3 : r[0] * 2 + r[1];
      if (!pair && suited) strength += 5;
      if (!pair && r[0] - r[1] <= 2) strength += 3;
      const n = o.players.length,
        pos = (o.seat - o.dealer + n) % n,
        late = pos === 0 || pos >= n - 2,
        early = pos >= 3 && pos <= n - 3;
      const cost = Math.max(0, o.current - p.bet),
        price = cost / stack;
      if (o.current <= 20) {
        // Open roughly 15% under the gun, 21% from the small blind and 32% on
        // the button, looser seats wider. Raise or fold, limping only the band
        // just below the raising range.
        const open = (n === 2 ? 30 : late || pos === 2 ? 34 : early ? 39 : 37) - loose;
        // Short stacks shove instead of min-raising or limping.
        if (canRaise && strength >= open - 3 && stack <= 200) return raiseTo(stack);
        if (canRaise && strength >= open) return raiseTo(late ? 50 : 60);
        // The big blind checks for free.
        if (cost === 0 || (cost <= 20 && strength >= open - 3 && rng() < 0.3 + loose * 0.12))
          return { type: "call" };
        return { type: "fold" };
      }
      const premium = (pair && r[0] >= 11) || (r[0] === 14 && r[1] === 13),
        strong = (pair && r[0] >= 5) || (r[0] === 14 && r[1] >= 12) || (suited && r[0] >= 12 && r[1] >= 11),
        playable = premium || strong || pair || (r[0] - r[1] <= 2 && (suited || r[1] >= 8)) || strength >= 34 - loose;
      const three = Math.round((o.current * 3) / 10) * 10;
      // Jacks up and ace-king never fold: reraise until that would commit a
      // third of the stack, then shove queens up (and half the jacks and
      // ace-king) or call.
      if (premium) {
        if (!canRaise) return { type: "call" };
        if (three - p.bet > stack * 0.3)
          return (pair && r[0] >= 12) || rng() < 0.5 ? { type: "raise", target: stack } : { type: "call" };
        return raiseTo(three);
      }
      // A reraise costing more than 12% of the stack only gets called by the premiums above.
      if (o.current >= 120 && price > 0.12) return { type: "fold" };
      if (canRaise && o.current < 120) {
        if (strong && rng() < 0.8) return raiseTo(three);
        if (price <= 0.06 && rng() < brave * 0.5 && suited && (r[0] === 14 || r[1] >= 10 || r[0] - r[1] <= 2))
          return raiseTo(three);
      }
      // Junk calls up to 7% of the stack, decent hands 12%, pairs sevens up and
      // ace-jack up 25%.
      const cap = strong || (pair && r[0] >= 7) || (r[0] === 14 && r[1] >= 11) ? 0.25 : pair || strength >= 40 ? 0.12 : 0.07;
      return playable && price <= cap ? { type: "call" } : { type: "fold" };
    }
    let equity = 0;
    for (let t = 0; t < trials; t++) {
      let pool = unknown.slice();
      const draw = () => pool.splice(Math.floor(rng() * pool.length), 1)[0];
      let board = o.board.slice();
      while (board.length < 5) board.push(draw());
      const hero = evaluate(o.hole.concat(board));
      let wins = true,
        ties = 1;
      for (let j = 0; j < opponents; j++) {
        const score = evaluate([draw(), draw()].concat(board));
        if (score > hero) wins = false;
        else if (score === hero) ties++;
      }
      if (wins) equity += 1 / ties;
    }
    equity /= trials;
    const cost = Math.max(0, o.current - p.bet),
      paid = Math.min(cost, p.chips),
      odds = paid / (pot + paid || 1);
    // Stabs are most frequent in position and heads-up, and on the river.
    const order = (i) => (i - o.dealer - 1 + o.players.length) % o.players.length;
    const inPosition = o.players.every((q, i) => i === o.seat || q.folded || order(i) < order(o.seat));
    const cards = o.hole.concat(o.board),
      ranks = new Set(cards.map(rank)),
      boardRanks = new Set(o.board.map(rank));
    if (ranks.has(14)) ranks.add(1);
    const flushDraw = o.hole.some((h) => cards.filter((c) => Math.floor(c / 13) === Math.floor(h / 13)).length === 4);
    let openEnd = false;
    const straightDraw = Array.from({ length: 10 }, (_, i) => i + 1).some((low) => {
      const sequence = [low, low + 1, low + 2, low + 3, low + 4],
        have = sequence.filter((r) => ranks.has(r));
      if (have.length !== 4 || !o.hole.some((h) => !boardRanks.has(rank(h)) && (sequence.includes(rank(h)) || (rank(h) === 14 && low === 1))))
        return false;
      openEnd = have[3] - have[0] === 3;
      return true;
    });
    const draw = o.board.length < 5 && (flushDraw || straightDraw);
    // Heat: 0 nobody has bet this street, 1 facing its first bet, 2 facing a
    // raise (chips of ours are already in on this street). Bettors hold better
    // than random cards, so the sampled equity is capped by what the made hand
    // is worth against their range.
    const level = made(o.hole, o.board),
      heat = cost === 0 ? 0 : p.bet > 0 ? 2 : 1,
      worth =
        (heat === 1 ? vsBettor[level] : vsRaiser[level]) +
        (draw && level < 6 ? (flushDraw ? 0.2 : openEnd ? 0.18 : 0.08) : 0) -
        0.07 * (opponents - 1),
      adj = heat === 0 ? equity : Math.min(equity, Math.max(worth, equity * (heat === 1 ? 0.7 : 0.45)));
    // Value is any pair heads-up and top pair in a multiway pot (a bit more on
    // the river), stronger against a bet and stronger still against a raise.
    // Raising a bet for value takes top pair on the flop, less on later streets.
    const river = o.street === 3,
      value = adj > (river ? 0.54 : 0.5) + 0.06 * (opponents - 1) + 0.08 * heat,
      strongValue = adj > 0.5 + 0.06 * (opponents - 1) + 0.08 + (river ? 0.16 : o.street === 2 ? 0.08 : 0),
      nuts = adj > 0.85,
      // One pair in a pot already worth most of the stack is a calling hand.
      cautious = level < 6 && pot + cost > stack * 0.9;
    const frequency = brave * (opponents === 1 ? 1 : opponents === 2 ? 0.85 : 0.7) * (inPosition ? 1.2 : 1) * (river ? 1.3 : 1);
    const size = (fraction) => o.current + Math.round(((pot + cost) * fraction) / 10) * 10;
    let target = null;
    if (canRaise) {
      if (heat === 0) {
        // Bet strong hands (trapping now and then), semi-bluff draws, stab by style.
        // One pair in a big pot checks behind unless it is a strong overpair.
        if (value && (!cautious || level >= 6 || (level === 5 && adj >= 0.8)) && rng() > (adj < 0.6 ? 0.2 : 0.08))
          target = size(nuts ? 0.9 : adj > 0.7 ? 0.66 : 0.5);
        else if (draw && rng() < (opponents === 1 ? 0.7 : 0.5)) target = size(0.7);
        else if (!value && rng() < frequency) target = size(0.6);
      } else if (heat === 1) {
        // Raising a bet: value most of the time, draws and air only while it stays cheap.
        const affordable = cost <= pot * 0.5 && cost <= p.chips * 0.25;
        if (strongValue && !cautious && rng() < (nuts ? 1 : 0.75)) target = size(nuts ? 1 : adj > 0.75 ? 0.8 : 0.6);
        else if (draw && cost <= pot * 0.6 && cost <= p.chips * 0.3 && rng() < brave * 0.75) target = size(0.8);
        else if (!value && affordable && rng() < frequency * 0.45) target = size(0.75);
      } else if (strongValue && !cautious && rng() < 0.5) target = size(nuts ? 1 : 0.8);
      // A bluff never commits more than 40% of the stack; value may go all the way.
      if (target && !strongValue && target - p.bet > p.chips * 0.4) target = null;
    }
    if (target) return raiseTo(target);
    // Chase a strong draw up to nearly pot odds on the flop and less on the
    // turn, never fold two pair or better against a single bet; otherwise
    // call a little lighter than the pot odds.
    const drawOdds = flushDraw || openEnd ? (o.board.length === 3 ? 0.45 : 0.28) : o.board.length === 3 ? 0.3 : 0.15;
    if (
      cost === 0 ||
      (level >= 6 && heat < 2) ||
      (draw && odds <= drawOdds) ||
      (paid === cost ? adj >= odds + 0.015 + 0.03 * heat : adj > odds + 0.04 + 0.03 * heat)
    )
      return { type: "call" };
    return { type: "fold" };
  }
  const api = {
    create,
    start,
    action,
    legal,
    evaluate,
    bestFive,
    winningHands,
    card,
    observation,
    seatStatus,
    raiseTarget,
    decide,
    made,
    labels,
  };
  if (typeof module !== "undefined") module.exports = api;
  else root.Poker = api;
})(typeof window !== "undefined" ? window : globalThis);
