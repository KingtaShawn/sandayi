"use strict";
// Shared casual Chinese mahjong engine. Tiles are type indices; bots receive only public information.
(function (root) {
  const NAMES = ["你", "杀血佬", "慢而稳", "马老五"];
  const STYLES = ["human", "aggressive", "defensive", "balanced"];
  const WINDS = ["东", "南", "西", "北"];
  const NUMERALS = ["一", "二", "三", "四", "五", "六", "七", "八", "九"];
  const HONORS = ["东", "南", "西", "北", "中", "发", "白"];
  const SUIT_NAMES = "万条筒";
  const BASE = 10, FAN_CAP = 8, SEATS = 4, TYPES = 34;
  const ORPHANS = [0, 8, 9, 17, 18, 26, 27, 28, 29, 30, 31, 32, 33];
  const suit = (t) => (t < 27 ? Math.floor(t / 9) : 3);
  const rank = (t) => (t < 27 ? t % 9 + 1 : t - 26);
  const isHonor = (t) => t >= 27;
  function label(t) {
    return t < 27 ? NUMERALS[t % 9] + SUIT_NAMES[Math.floor(t / 9)] : HONORS[t - 27];
  }
  const next = (i) => (i + 1) % SEATS;
  function counts(tiles) {
    const c = new Array(TYPES).fill(0);
    for (const t of tiles) c[t]++;
    return c;
  }
  function take(hand, tiles) {
    for (const t of tiles) {
      const i = hand.indexOf(t);
      if (i < 0) throw Error("手里没有这张牌");
      hand.splice(i, 1);
    }
  }
  function wall(rng) {
    const w = [];
    for (let t = 0; t < TYPES; t++) for (let k = 0; k < 4; k++) w.push(t);
    for (let i = w.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [w[i], w[j]] = [w[j], w[i]];
    }
    return w;
  }

  /* ---------- 胡牌与向听 ---------- */
  // Standard form: 2n − 2×面子 − 搭子 − 将，n = 还要在手里凑的面子数（已副露的不算）。
  function stdShanten(c, n) {
    const memo = Object.create(null);
    function best(cap, pair) {
      let i = 0;
      while (i < TYPES && c[i] === 0) i++;
      if (i === TYPES) return 0;
      const key = cap + ":" + pair + ":" + c.join("");
      const hit = memo[key];
      if (hit !== undefined) return hit;
      let v = 0;
      const saved = c[i];
      c[i] = 0;
      v = best(cap, pair); // 这一种全部当孤张
      c[i] = saved;
      if (c[i] >= 3 && cap > 0) {
        c[i] -= 3;
        v = Math.max(v, 2 + best(cap - 1, pair));
        c[i] += 3;
      }
      if (i < 27 && i % 9 <= 7 && c[i + 1] > 0 && cap > 0) {
        c[i]--; c[i + 1]--; // 两面 / 边张搭子
        v = Math.max(v, 1 + best(cap - 1, pair));
        c[i]++; c[i + 1]++;
      }
      if (i < 27 && i % 9 <= 6 && c[i + 1] > 0 && c[i + 2] > 0 && cap > 0) {
        c[i]--; c[i + 1]--; c[i + 2]--; // 顺子
        v = Math.max(v, 2 + best(cap - 1, pair));
        c[i]++; c[i + 1]++; c[i + 2]++;
      }
      if (i < 27 && i % 9 <= 5 && c[i + 2] > 0 && cap > 0) {
        c[i]--; c[i + 2]--;
        v = Math.max(v, 1 + best(cap - 1, pair));
        c[i]++; c[i + 2]++;
      }
      if (c[i] >= 2) {
        if (!pair) {
          c[i] -= 2;
          v = Math.max(v, 1 + best(cap, 1));
          c[i] += 2;
        }
        if (cap > 0) {
          c[i] -= 2;
          v = Math.max(v, 1 + best(cap - 1, pair));
          c[i] += 2;
        }
      }
      memo[key] = v;
      return v;
    }
    return 2 * n - best(n, 0);
  }
  const pairsOf = (c) => c.reduce((a, v) => a + (v >= 2 ? 1 : 0), 0);
  function isSevenPairs(c) {
    let pairs = 0;
    for (let i = 0; i < TYPES; i++) {
      if (c[i] % 2) return false;
      if (c[i]) pairs += c[i] / 2;
    }
    return pairs === 7;
  }
  function isOrphans(c) {
    let kinds = 0, dup = 0;
    for (let i = 0; i < TYPES; i++) {
      if (!c[i]) continue;
      if (!ORPHANS.includes(i)) return false;
      kinds++;
      if (c[i] >= 2) dup = 1;
    }
    return kinds === 13 && dup === 1;
  }
  function orphanShanten(c) {
    let kinds = 0, dup = 0;
    for (const i of ORPHANS) {
      if (c[i]) kinds++;
      if (c[i] >= 2) dup = 1;
    }
    return 13 - kinds - dup;
  }
  function shanten(c, m) {
    const s = stdShanten(c, 4 - m);
    if (m) return s;
    let pairs = 0;
    for (let i = 0; i < TYPES; i++) pairs += c[i] >> 1; // 四张同牌算两对
    return Math.min(s, 6 - pairs, orphanShanten(c));
  }
  function isWin(c, m) {
    return isOrphans(c) || (m === 0 && isSevenPairs(c)) || stdShanten(c, 4 - m) === -1;
  }
  function canWinWith(c, m, t) {
    c[t]++;
    const ok = isWin(c, m);
    c[t]--;
    return ok;
  }
  // 把胡牌拆成面子/将，给结算画面分组高亮；七对按对子，十三幺整手一组。
  function handGroups(c, m) {
    if (isOrphans(c)) return [c.flatMap((v, t) => Array(v).fill(t))];
    if (m === 0 && isSevenPairs(c)) {
      return c.flatMap((v, t) => (v ? Array(v / 2).fill([t, t]) : []));
    }
    const n = 4 - m;
    function sets(left) {
      let i = 0;
      while (i < TYPES && c[i] === 0) i++;
      if (i === TYPES) return left === 0 ? [] : null;
      if (!left) return null;
      let r;
      if (c[i] >= 3) {
        c[i] -= 3;
        r = sets(left - 1);
        c[i] += 3;
        if (r) return [[i, i, i]].concat(r);
      }
      if (i < 27 && i % 9 <= 6 && c[i + 1] > 0 && c[i + 2] > 0) {
        c[i]--; c[i + 1]--; c[i + 2]--;
        r = sets(left - 1);
        c[i]++; c[i + 1]++; c[i + 2]++;
        if (r) return [[i, i + 1, i + 2]].concat(r);
      }
      return null;
    }
    for (let p = 0; p < TYPES; p++) {
      if (c[p] < 2) continue;
      c[p] -= 2;
      const r = sets(n);
      c[p] += 2;
      if (r) return r.concat([[p, p]]);
    }
    return c.flatMap((v, t) => Array(v).fill([t]));
  }
  function allTriplets(c, m) {
    let sets = 0, pair = 0;
    for (let i = 0; i < TYPES; i++) {
      if (c[i] % 3 === 1) return false;
      if (c[i] % 3 === 2 && ++pair > 1) return false;
      sets += Math.floor(c[i] / 3);
    }
    return sets === 4 - m && pair === 1;
  }

  /* ---------- 算番 ---------- */
  function score(c, melds, type) {
    const items = [];
    let fan = 0;
    const m = melds.length;
    if (isOrphans(c)) { fan += 6; items.push("十三幺"); }
    else if (m === 0 && isSevenPairs(c)) { fan += 3; items.push("七对"); }
    else if (melds.every((x) => x.kind !== "chi") && allTriplets(c, m)) { fan += 2; items.push("碰碰胡"); }
    else { fan += 1; items.push("平胡"); }
    const suits = [0, 0, 0, 0];
    c.forEach((v, t) => (suits[suit(t)] += v));
    for (const x of melds) suits[suit(x.tiles[0])] += x.tiles.length;
    const used = suits.filter((v, i) => i < 3 && v > 0).length;
    if (!used) { fan += 6; items.push("字一色"); }
    else if (used === 1) {
      if (suits[3]) { fan += 3; items.push("混一色"); }
      else { fan += 6; items.push("清一色"); }
    }
    const kongs = melds.filter((x) => x.kind === "kong").length;
    if (kongs) { fan += kongs; items.push(kongs > 1 ? "杠×" + kongs : "杠"); }
    if (type === "zimo") { fan += 1; items.push("自摸"); }
    if (!m) { fan += 1; items.push("门清"); }
    if (fan > FAN_CAP) { fan = FAN_CAP; items.push("封顶 " + FAN_CAP + " 番"); }
    return { fan, items };
  }

  /* ---------- 牌局流程 ---------- */
  function create() {
    return {
      players: NAMES.map((name, i) => ({ name, style: STYLES[i], hand: [], melds: [], discards: [], score: 0 })),
      dealer: -1, hand: 0, wall: [], head: 0, tail: 0,
      phase: "idle", turn: -1, drawn: null, kongDraw: false, lastDiscard: null, candidates: [],
      result: null, log: [],
    };
  }
  function start(s, rng = Math.random) {
    if (s.phase !== "idle" && s.phase !== "over") throw Error("本局尚未结束");
    // 庄家胡牌或流局连庄，否则下家坐庄。
    const stays = s.result && (s.result.type === "liuju" || s.result.winner === s.dealer);
    s.dealer = s.dealer < 0 ? 0 : stays ? s.dealer : next(s.dealer);
    s.hand++;
    s.wall = wall(rng);
    s.head = SEATS * 13;
    s.tail = s.wall.length;
    s.players.forEach((p, i) => {
      p.hand = sortedCopy(s.wall.slice(i * 13, i * 13 + 13));
      p.melds = [];
      p.discards = [];
    });
    s.phase = "draw";
    s.turn = s.dealer;
    s.drawn = null;
    s.kongDraw = false;
    s.lastDiscard = null;
    s.candidates = [];
    s.result = null;
    s.log = ["第 " + s.hand + " 局 · " + s.players[s.dealer].name + " 坐庄"];
    return s;
  }
  function sortedCopy(a) { return a.slice().sort((x, y) => x - y); }
  const wallLeft = (s) => s.tail - s.head;
  const seatWind = (s, seat) => (seat - s.dealer + SEATS) % SEATS;
  function windLabel(s, seat) { return WINDS[seatWind(s, seat)]; }

  function endHand(s, result) {
    s.phase = "over";
    s.turn = -1;
    s.result = result;
  }
  function draw(s) {
    if (s.phase !== "draw") throw Error("现在不能摸牌");
    if (s.head >= s.tail) {
      s.log.push("牌墙摸完，流局");
      endHand(s, { type: "liuju", winner: -1, fan: 0, items: [], pays: [0, 0, 0, 0], winTile: null, hand: [], melds: [] });
      return s;
    }
    const tile = s.kongDraw ? s.wall[--s.tail] : s.wall[s.head++];
    s.kongDraw = false;
    const p = s.players[s.turn];
    p.hand.push(tile);
    p.hand.sort((a, b) => a - b);
    s.drawn = tile;
    s.phase = "discard";
    return s;
  }
  function kongOptions(s, seat) {
    const p = s.players[seat], c = counts(p.hand), out = [];
    for (let t = 0; t < TYPES; t++) {
      if (c[t] === 4) out.push(t);
      else if (c[t] === 1 && p.melds.some((x) => x.kind === "pong" && x.tiles[0] === t)) out.push(t);
    }
    return out;
  }
  function chiOptions(c, t) {
    if (isHonor(t)) return [];
    const r = t % 9, out = [];
    if (r <= 6 && c[t + 1] > 0 && c[t + 2] > 0) out.push([t + 1, t + 2]);
    if (r >= 2 && c[t - 2] > 0 && c[t - 1] > 0) out.push([t - 2, t - 1]);
    if (r >= 1 && r <= 7 && c[t - 1] > 0 && c[t + 1] > 0) out.push([t - 1, t + 1]);
    return out;
  }
  function legal(s, seat) {
    if (s.phase === "discard" && s.turn === seat) {
      const p = s.players[seat], c = counts(p.hand);
      return { discard: true, hu: isWin(c, p.melds.length), kong: kongOptions(s, seat) };
    }
    if (s.phase === "claim" && s.lastDiscard && s.lastDiscard.seat !== seat) {
      const t = s.lastDiscard.tile, p = s.players[seat], c = counts(p.hand);
      return {
        hu: canWinWith(c, p.melds.length, t),
        kong: c[t] === 3,
        pong: c[t] === 2,
        chi: next(s.lastDiscard.seat) === seat ? chiOptions(c, t) : [],
        pass: true,
      };
    }
    return {};
  }
  function anyClaim(l) {
    return !!(l.hu || l.kong || l.pong || (l.chi && l.chi.length));
  }
  function discard(s, tile) {
    if (s.phase !== "discard") throw Error("现在不能打牌");
    const seat = s.turn, p = s.players[seat];
    take(p.hand, [tile]);
    p.discards.push(tile);
    s.log.push(p.name + " 打 " + label(tile));
    s.lastDiscard = { seat, tile };
    s.drawn = null;
    s.phase = "claim";
    s.candidates = [];
    for (let j = next(seat); j !== seat; j = next(j)) if (anyClaim(legal(s, j))) s.candidates.push(j);
    if (!s.candidates.length) passAll(s);
    return s;
  }
  function passAll(s) {
    s.turn = next(s.lastDiscard.seat);
    s.phase = "draw";
  }
  function doKong(s, seat, t) {
    const p = s.players[seat], c = counts(p.hand);
    if (c[t] === 4) {
      take(p.hand, [t, t, t, t]);
      p.melds.push({ kind: "kong", tiles: [t, t, t, t], from: null, taken: null });
      s.log.push(p.name + " 暗杠 " + label(t));
    } else {
      const meld = p.melds.find((x) => x.kind === "pong" && x.tiles[0] === t);
      if (!meld || c[t] !== 1) throw Error("不能杠");
      take(p.hand, [t]);
      meld.kind = "kong";
      meld.tiles.push(t);
      s.log.push(p.name + " 补杠 " + label(t));
    }
    s.drawn = null;
    s.phase = "draw";
    s.kongDraw = true;
    return s;
  }
  // 所有候选者的选择到齐后按 胡 > 杠 > 碰 > 吃 裁决；同为一炮多响取离放炮者最近的下家。
  function resolve(s, choices) {
    if (s.phase !== "claim" || !s.lastDiscard) throw Error("现在没有可副露的牌");
    const from = s.lastDiscard.seat, t = s.lastDiscard.tile;
    const order = [];
    for (let j = next(from); j !== from; j = next(j)) if (s.candidates.includes(j)) order.push(j);
    const picked = {};
    for (const j of order) {
      const d = choices[j];
      if (!d) throw Error(NAMES[j] + " 还没有决定");
      const l = legal(s, j);
      if (d.action !== "pass") {
        if (d.action === "hu" && !l.hu) throw Error("不能胡");
        if (d.action === "kong" && !l.kong) throw Error("不能杠");
        if (d.action === "pong" && !l.pong) throw Error("不能碰");
        if (d.action === "chi" && !(l.chi || []).some((o) => o[0] === d.tiles[0] && o[1] === d.tiles[1])) throw Error("不能吃");
        if (!["hu", "kong", "pong", "chi"].includes(d.action)) throw Error("非法行动");
        // order 按离放炮者由近到远排列，同为一炮多响时最近的下家优先
        if (picked[d.action] === undefined) picked[d.action] = j;
      }
    }
    const winner = picked.hu;
    if (winner !== undefined) return settle(s, winner, "dianpao", from);
    if (picked.kong === undefined && picked.pong === undefined && picked.chi === undefined) {
      passAll(s);
      return s;
    }
    const d = s.players[from].discards;
    d.pop(); // 被副露的牌离开牌河
    if (picked.kong !== undefined) {
      const p = s.players[picked.kong];
      take(p.hand, [t, t, t]);
      p.melds.push({ kind: "kong", tiles: [t, t, t, t], from, taken: t });
      s.log.push(p.name + " 杠 " + label(t));
      s.turn = picked.kong;
      s.lastDiscard = null;
      s.phase = "draw";
      s.kongDraw = true;
      return s;
    }
    if (picked.pong !== undefined) {
      const p = s.players[picked.pong];
      take(p.hand, [t, t]);
      p.melds.push({ kind: "pong", tiles: [t, t, t], from, taken: t });
      s.log.push(p.name + " 碰 " + label(t));
      s.turn = picked.pong;
      s.lastDiscard = null;
      s.phase = "discard";
      return s;
    }
    if (picked.chi !== undefined) {
      const p = s.players[picked.chi], a = choices[picked.chi].tiles;
      take(p.hand, [a[0], a[1]]);
      p.melds.push({ kind: "chi", tiles: [t, a[0], a[1]].sort((x, y) => x - y), from, taken: t });
      s.log.push(p.name + " 吃 " + [t, a[0], a[1]].sort((x, y) => x - y).map(label).join(""));
      s.turn = picked.chi;
      s.lastDiscard = null;
      s.phase = "discard";
      return s;
    }
    throw Error("unreachable");
  }
  function settle(s, winner, type, from) {
    const p = s.players[winner];
    const winTile = type === "zimo" ? s.drawn : s.lastDiscard.tile;
    const c = counts(p.hand);
    if (type === "dianpao") c[winTile]++;
    const sc = score(c, p.melds, type);
    const value = sc.fan * BASE, pays = [0, 0, 0, 0];
    if (type === "zimo") {
      for (let j = 0; j < SEATS; j++) pays[j] = j === winner ? 3 * value : -value;
    } else {
      for (let j = 0; j < SEATS; j++) pays[j] = j === winner ? 2 * value : j === from ? -2 * value : 0;
    }
    s.players.forEach((q, j) => (q.score += pays[j]));
    const hand = type === "dianpao" ? sortedCopy(p.hand.concat([winTile])) : sortedCopy(p.hand);
    s.log.push(p.name + (type === "zimo" ? " 自摸 " : " 胡了 ") + sc.items.join("·") + " " + sc.fan + " 番 " + (pays[winner] > 0 ? "+" : "") + pays[winner]);
    endHand(s, { type, winner, from: from == null ? -1 : from, fan: sc.fan, items: sc.items, pays, winTile, hand, melds: p.melds, groups: handGroups(counts(hand), p.melds.length) });
    return s;
  }
  function apply(s, seat, d) {
    if (s.phase !== "discard" || s.turn !== seat) throw Error("尚未轮到行动");
    const l = legal(s, seat);
    if (d.action === "hu" && l.hu) return settle(s, seat, "zimo");
    if (d.action === "kong" && l.kong.includes(d.tile)) return doKong(s, seat, d.tile);
    if (d.action === "discard") return discard(s, d.tile);
    throw Error("非法行动");
  }

  /* ---------- 信息权限 + AI ---------- */
  function observation(s, seat) {
    return {
      seat, style: s.players[seat].style, phase: s.phase, turn: s.turn, dealer: s.dealer,
      hand: sortedCopy(s.players[seat].hand), melds: s.players[seat].melds, drawn: s.drawn,
      wallLeft: wallLeft(s), lastDiscard: s.lastDiscard, candidates: s.candidates.slice(),
      table: s.players.map((p) => ({ melds: p.melds, discards: p.discards.slice(), handCount: p.hand.length })),
      legal: legal(s, seat),
    };
  }
  function publicCounts(o) {
    const v = counts(o.hand);
    for (const t of o.table) {
      for (const x of t.melds) for (const k of x.tiles) v[k]++;
      for (const k of t.discards) v[k]++;
    }
    return v;
  }
  // 能进张的未见张数：只有手里有的牌及其同门邻张可能降向听。
  function useful(c, m, visible) {
    const base = shanten(c, m);
    let sum = 0;
    for (let t = 0; t < TYPES; t++) {
      const left = 4 - visible[t];
      if (left <= 0) continue;
      let near = c[t] > 0;
      if (!near && !isHonor(t)) {
        for (let d = -2; d <= 2; d++) {
          const u = t + d;
          if (u >= 0 && u < 27 && Math.floor(u / 9) === Math.floor(t / 9) && c[u] > 0) { near = true; break; }
        }
      }
      if (!near) continue;
      c[t]++;
      if (shanten(c, m) < base) sum += left;
      c[t]--;
    }
    return sum;
  }
  function tenpaiOdds(o, j) {
    const t = o.table[j], melds = t.melds.length;
    return Math.min(0.95, [0.07, 0.22, 0.45, 0.7, 0.9][melds] + 0.25 * Math.min(1, t.discards.length / 18) * (melds ? 1 : 0.6));
  }
  function focusedSuit(t) {
    const meldSuits = t.melds.map((x) => suit(x.tiles[0]));
    if (meldSuits.length >= 2 && meldSuits.every((v) => v === meldSuits[0]) && meldSuits[0] < 3) return meldSuits[0];
    const bySuit = [0, 0, 0, 0];
    for (const k of t.discards) bySuit[suit(k)]++;
    const max = Math.max(bySuit[0], bySuit[1], bySuit[2]);
    if (t.discards.length >= 6 && max >= 4) {
      const zero = [0, 1, 2].find((v) => bySuit[v] === 0);
      if (zero !== undefined) return zero;
    }
    return -1;
  }
  function tileDanger(t, unseen, discarded, focus) {
    if (discarded.includes(t)) return 0;
    if (isHonor(t)) return unseen[t] >= 2 ? 0.3 : 0;
    const r = rank(t);
    let d = r === 2 || r === 8 ? 0.45 : r === 1 || r === 9 ? 0.3 : 0.55;
    const left = r > 1 ? unseen[t - 1] : -1, right = r < 9 ? unseen[t + 1] : -1;
    if (left === 0 && right === 0) d *= 0.4;
    else if (left === 0 || right === 0) d *= 0.75;
    if (unseen[t] === 0) d *= 0.6;
    if (focus >= 0 && (suit(t) === focus || isHonor(t))) d *= 1.6;
    return d;
  }
  function danger(o, t, visible) {
    const unseen = visible.map((x) => 4 - x);
    let sum = 0;
    for (let j = 0; j < SEATS; j++) {
      if (j === o.seat) continue;
      const tb = o.table[j];
      sum += tenpaiOdds(o, j) * tileDanger(t, unseen, tb.discards, focusedSuit(tb));
    }
    return sum;
  }
  const DEFENSE = { aggressive: 0.25, defensive: 1.6, balanced: 0.8 };
  function chooseDiscard(o, c, m, visible, style, rng) {
    const distinct = [];
    for (let t = 0; t < TYPES; t++) if (c[t]) distinct.push(t);
    let bestS = 99, cand = [];
    for (const t of distinct) {
      c[t]--;
      const sh = shanten(c, m);
      c[t]++;
      if (sh < bestS) { bestS = sh; cand = [t]; }
      else if (sh === bestS) cand.push(t);
    }
    const total = c.reduce((a, v) => a + v, 0);
    const bySuit = [0, 0, 0, 0];
    c.forEach((v, t) => (bySuit[suit(t)] += v));
    const dom = [0, 1, 2].indexOf(Math.max(bySuit[0], bySuit[1], bySuit[2]));
    const oneSuit = bySuit[dom] + bySuit[3] >= total - 4;
    const late = o.wallLeft < 16;
    let best = null, bestScore = -Infinity;
    for (const t of cand) {
      c[t]--;
      const u = useful(c, m, visible);
      c[t]++;
      const isolated = c[t] === 1 && (isHonor(t) || ![t - 2, t - 1, t + 1, t + 2].some((x) => x >= 0 && x < 27 && Math.floor(x / 9) === Math.floor(t / 9) && c[x] > 0));
      let sc = u;
      sc -= DEFENSE[style] * (bestS >= 2 ? 1 : 0.3) * (late ? 1.3 : 1) * danger(o, t, visible) * 10;
      if (style === "aggressive" && oneSuit && !isHonor(t) && suit(t) !== dom) sc += 5;
      if (isolated) sc += isHonor(t) ? 0.9 : rank(t) === 1 || rank(t) === 9 ? 0.7 : rank(t) === 2 || rank(t) === 8 ? 0.5 : 0.3;
      sc += rng() * 0.2;
      if (sc > bestScore) { bestScore = sc; best = t; }
    }
    return best;
  }
  function wantClaim(c, m, s0, u0, visible, style) {
    const s1 = shanten(c, m);
    if (s1 > s0) return false;
    if (s1 < s0) return true;
    const u1 = useful(c, m, visible);
    if (style === "defensive") return false;
    if (style === "aggressive") return u1 >= u0 * 0.5 || s1 <= 1;
    return u1 >= u0 || (s1 <= 1 && u1 >= u0 * 0.7);
  }
  function decide(o, rng = Math.random) {
    const style = DEFENSE[o.style] ? o.style : "balanced", l = o.legal || {};
    const c = counts(o.hand), m = o.melds.length, visible = publicCounts(o);
    if (o.phase === "discard" && o.turn === o.seat) {
      if (l.hu) return { action: "hu" };
      const s0 = shanten(c, m);
      for (const t of l.kong || []) {
        const c2 = c.slice();
        c2[t] -= c2[t] === 4 ? 4 : 1;
        if (shanten(c2, m + 1) <= s0) return { action: "kong", tile: t };
      }
      return { action: "discard", tile: chooseDiscard(o, c, m, visible, style, rng) };
    }
    if (o.phase === "claim" && o.lastDiscard && l.pass) {
      if (l.hu) return { action: "hu" };
      const t = o.lastDiscard.tile, s0 = shanten(c, m), u0 = useful(c, m, visible);
      if (l.kong) {
        const c2 = c.slice();
        c2[t] -= 3;
        if (shanten(c2, m + 1) <= s0) return { action: "kong" };
      }
      if (l.pong) {
        const c2 = c.slice();
        c2[t] -= 2;
        if (wantClaim(c2, m + 1, s0, u0, visible, style)) return { action: "pong" };
      }
      let best = null;
      for (const pair of l.chi || []) {
        const c2 = c.slice();
        c2[t]--; c2[pair[0]]--; c2[pair[1]]--;
        if (!wantClaim(c2, m + 1, s0, u0, visible, style)) continue;
        const u1 = useful(c2, m + 1, visible);
        if (!best || u1 > best.u1) best = { u1, pair };
      }
      if (best) return { action: "chi", tiles: best.pair };
      return { action: "pass" };
    }
    return { action: "pass" };
  }
  // 推进一步：摸牌、AI 打牌或全员裁决，供测试和快进用。
  function step(s, rng = Math.random) {
    if (s.phase === "draw") return draw(s);
    if (s.phase === "discard") return apply(s, s.turn, decide(observation(s, s.turn), rng));
    if (s.phase === "claim") {
      const choices = {};
      for (const j of s.candidates) choices[j] = decide(observation(s, j), rng);
      return resolve(s, choices);
    }
    throw Error("牌局已结束");
  }

  const api = {
    NAMES, STYLES, WINDS, BASE, FAN_CAP, SEATS,
    create, start, draw, legal, discard, resolve, apply, step, settle,
    observation, decide, label, suit, rank, isHonor, counts, isWin, shanten, score, handGroups,
    wallLeft, seatWind, windLabel, chiOptions, kongOptions,
  };
  if (typeof module !== "undefined") module.exports = api;
  else root.Mahjong = api;
})(typeof window !== "undefined" ? window : globalThis);
