"use strict";
const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  E = require("../miniprogram/mahjong/engine");
const m = (r) => r - 1, s = (r) => 8 + r, p = (r) => 17 + r, h = (i) => 27 + i;
const tiles = (...a) => a.flat();
const shanten = (hand, melds = 0) => E.shanten(E.counts(hand), melds);
const seeded = (seed) => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
const total = (g) => g.players.reduce((a, q) => a + q.hand.length + q.discards.length + q.melds.reduce((b, x) => b + x.tiles.length, 0), 0) + E.wallLeft(g);

test("牌墙 136 张、每种 4 张；开局四家 13 张、你先坐庄", () => {
  const g = E.create();
  assert.deepEqual(g.players.map((q) => q.name), ["你", "杀血佬", "慢而稳", "马老五"]);
  assert.deepEqual(g.players.map((q) => q.style), ["human", "aggressive", "defensive", "balanced"]);
  E.start(g, seeded(1));
  assert.equal(g.dealer, 0);
  assert.equal(g.phase, "draw");
  assert.equal(g.turn, 0);
  assert.deepEqual(g.players.map((q) => q.hand.length), [13, 13, 13, 13]);
  assert.equal(total(g), 136);
  assert.equal(E.wallLeft(g), 84);
  const seen = new Array(34).fill(0);
  g.wall.forEach((t) => seen[t]++);
  assert.ok(seen.every((v) => v === 4));
  assert.equal(E.label(m(3)), "三万");
  assert.equal(E.label(s(9)), "九条");
  assert.equal(E.label(p(1)), "一筒");
  assert.equal(E.label(h(0)), "东");
  assert.equal(E.label(h(6)), "白");
});

test("牌面：34 张各不相同的传统图案 SVG——万子写「一～九 / 萬」、风牌「東南西北」、筒子索子按点数递增、白板蓝框", () => {
  const faces = Array.from({ length: 34 }, (_, t) => E.face(t));
  const count = (t, tag) => (faces[t].match(new RegExp("<" + tag, "g")) || []).length;
  assert.equal(new Set(faces).size, 34);
  for (const f of faces) {
    assert.match(f, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 100 132" width="100" height="132">/);
    assert.ok(f.endsWith("</svg>") && !f.includes("id=") && !f.includes("<script") && !f.includes("href"), "不带 id 和脚本，同一页可以内联几十张");
  }
  assert.ok(faces[0].includes(">一<") && faces[0].includes(">萬<") && faces[8].includes(">九<"), "万子：上写数字、下写「萬」");
  assert.ok(!faces.slice(0, 9).join("").includes(">万<"), "牌面用繁体「萬」");
  assert.deepEqual([27, 28, 29, 30].map((t) => faces[t].match(/>(.)<\/text>/)[1]), ["東", "南", "西", "北"], "风牌用繁体「東」");
  assert.match(faces[31], /fill="#c0392b">中<\/text>/, "中是红的");
  assert.match(faces[32], /fill="#2e8b57">發<\/text>/, "發是绿的、写繁体");
  assert.ok(!faces[33].includes("<text") && count(33, "rect") === 2, "白板：只有蓝框没有字");
  assert.ok(count(18, "circle") > 8, "一筒：多层同心圆");
  for (let n = 2; n <= 9; n++) assert.equal(count(17 + n, "circle"), 3 * n, `${n}筒有 ${n} 枚`);
  assert.ok(faces[9].includes("<ellipse") && count(9, "rect") === 2, "一条：鸟栖在一根竹上");
  for (let n = 2; n <= 9; n++) assert.equal(count(8 + n, "rect"), 3 * n, `${n}条有 ${n} 节竹`);
  assert.ok(E.face(5, "#fff").includes('<rect width="100" height="132" fill="#fff"/>'), "传 bg 画不透明底（小程序当图片盖在数字上）");
  assert.ok(!E.face(5).includes('<rect width'), "不传 bg 是透明的（H5 内联在骨牌上）");
  assert.throws(() => E.face(34), /没有这种牌/);
  assert.throws(() => E.face(1.5), /没有这种牌/);
});

test("胡牌判定与向听：平胡、碰碰胡、七对（四张算两对）、十三幺", () => {
  const cases = [
    ["四顺一对", tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), s(2), s(3), s(4), p(5), p(5)), 0, -1, true],
    ["顺子用掉一张后剩余两张做将", tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), m(1), m(1), s(2), s(3), s(4)), 0, -1, true],
    ["两面听 13 张", tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), m(1), m(1), p(5), p(6)), 0, 0, false],
    ["单骑听 13 张", tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), s(2), s(3), s(4), p(5)), 0, 0, false],
    ["一听", tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), m(1), m(1), p(5), p(8)), 0, 1, false],
    ["14 张多一张孤张仍是听牌", tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), m(1), m(1), p(5), p(6), h(0)), 0, 0, false],
    ["十三幺听牌", tiles(m(1), m(9), s(1), s(9), p(1), p(9), h(0), h(1), h(2), h(3), h(4), h(5), h(6)), 0, 0, false],
    ["十三幺差一张", tiles(m(1), m(9), s(1), s(9), p(1), p(9), h(0), h(1), h(2), h(3), h(4), h(5), m(5)), 0, 1, false],
    ["七对", tiles(m(1), m(1), m(3), m(3), s(2), s(2), s(7), s(7), p(4), p(4), h(0), h(0), p(9), p(9)), 0, -1, true],
    ["七对带四张", tiles(m(1), m(1), m(1), m(1), s(2), s(2), s(7), s(7), p(4), p(4), h(0), h(0), p(9), p(9)), 0, -1, true],
    ["碰碰胡", tiles(m(1), m(1), m(1), s(2), s(2), s(2), p(4), p(4), p(4), h(0), h(0), h(0), p(9), p(9)), 0, -1, true],
    ["十三幺", tiles(m(1), m(9), s(1), s(9), p(1), p(9), h(0), h(1), h(2), h(3), h(4), h(5), h(6), h(3)), 0, -1, true],
    ["孤张 13 张", tiles(m(1), m(9), s(3), s(7), p(2), p(8), h(0), h(2), h(4), h(6), m(5), s(5), p(5)), 0, 6, false],
  ];
  for (const [name, hand, melds, sh, win] of cases) {
    assert.equal(shanten(hand, melds), sh, name + " 向听");
    assert.equal(E.isWin(E.counts(hand), melds), win, name + " 胡牌");
  }
  // 副露一组后手里 11 张：三面子 + 将即胡；碰碰胡只认刻子，顺子不算
  const meld = [{ kind: "pong", tiles: [h(0), h(0), h(0)], from: 1 }];
  assert.equal(E.isWin(E.counts(tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), p(5), p(5))), 1), true);
  assert.equal(E.score(E.counts(tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), p(5), p(5))), meld, "dianpao").items.includes("碰碰胡"), false);
  assert.deepEqual(E.handGroups(E.counts(tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), m(1), m(1), s(2), s(3), s(4))), 0), [[0, 1, 2], [3, 4, 5], [6, 7, 8], [10, 11, 12], [0, 0]]);
});

test("算番：各番型番数、叠加与封顶", () => {
  const none = [];
  const sc = (hand, melds, type) => E.score(E.counts(hand), melds, type);
  assert.deepEqual(sc(tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), s(2), s(3), s(4), p(5), p(5)), none, "dianpao"), { fan: 2, items: ["平胡", "门清"] });
  assert.deepEqual(sc(tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), s(2), s(3), s(4), p(5), p(5)), none, "zimo"), { fan: 3, items: ["平胡", "自摸", "门清"] });
  assert.deepEqual(sc(tiles(m(1), m(1), m(1), s(2), s(2), s(2), p(4), p(4), p(4), h(0), h(0), h(0), p(9), p(9)), none, "dianpao"), { fan: 3, items: ["碰碰胡", "门清"] });
  assert.deepEqual(sc(tiles(m(1), m(1), m(3), m(3), s(2), s(2), s(7), s(7), p(4), p(4), h(0), h(0), p(9), p(9)), none, "dianpao"), { fan: 4, items: ["七对", "门清"] });
  const pure = tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), m(3), m(3), m(4), m(4));
  assert.deepEqual(sc(pure, none, "dianpao"), { fan: 8, items: ["平胡", "清一色", "门清"] });
  assert.deepEqual(sc(pure, none, "zimo"), { fan: 8, items: ["平胡", "清一色", "自摸", "门清", "封顶 8 番"] });
  assert.deepEqual(sc(tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), h(0), h(0), h(1), h(1)), [{ kind: "pong", tiles: [h(2), h(2), h(2)], from: 1 }], "dianpao"), { fan: 4, items: ["平胡", "混一色"] });
  assert.deepEqual(sc(tiles(m(1), m(9), s(1), s(9), p(1), p(9), h(0), h(1), h(2), h(3), h(4), h(5), h(6), h(3)), none, "dianpao"), { fan: 7, items: ["十三幺", "门清"] });
  const kongs = [{ kind: "kong", tiles: [h(2), h(2), h(2), h(2)], from: null }, { kind: "kong", tiles: [h(3), h(3), h(3), h(3)], from: 2 }, { kind: "pong", tiles: [h(4), h(4), h(4)], from: 3 }];
  assert.deepEqual(sc(tiles(m(1), m(1), m(1), p(5), p(5)), kongs, "dianpao"), { fan: 4, items: ["碰碰胡", "杠×2"] });
  assert.deepEqual(sc(tiles(m(1), m(2), m(3), p(5), p(5)), kongs, "dianpao"), { fan: 3, items: ["平胡", "杠×2"] });
  assert.deepEqual(sc(tiles(h(0), h(0), h(1), h(1), h(2), h(2), h(3), h(3), h(4), h(4), h(5), h(5), h(6), h(6)), none, "dianpao"), { fan: 8, items: ["七对", "字一色", "门清", "封顶 8 番"] });
});

test("付款：自摸三家各付一份，点炮放炮者付两份，四人分数和为零", () => {
  const g = E.create();
  E.start(g, seeded(3));
  E.draw(g);
  g.players[0].hand = tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), s(2), s(3), s(4), p(5), p(5));
  g.drawn = p(5);
  g.phase = "discard";
  g.turn = 0;
  E.apply(g, 0, { action: "hu" });
  assert.equal(g.phase, "over");
  assert.equal(g.result.type, "zimo");
  assert.equal(g.result.fan, 3);
  assert.deepEqual(g.result.pays, [90, -30, -30, -30]);
  assert.deepEqual(g.players.map((q) => q.score), [90, -30, -30, -30]);
  assert.equal(g.players.reduce((a, q) => a + q.score, 0), 0);
  assert.deepEqual(g.result.groups, [[0, 1, 2], [3, 4, 5], [6, 7, 8], [10, 11, 12], [22, 22]]);

  const d = E.create();
  E.start(d, seeded(4));
  d.players[0].hand = filler(13, 0);
  d.players[1].hand = tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), s(2), s(3), s(4), s(9));
  d.players[2].hand = tiles(s(7), s(8), p(1), p(2), p(3), p(4), p(5), p(6), p(7), p(8), p(9), h(1), h(1));
  d.players[3].hand = filler(13, 0);
  d.phase = "discard";
  d.turn = 1;
  d.players[1].hand.push(s(9));
  E.discard(d, s(9));
  assert.equal(d.phase, "claim");
  assert.deepEqual(d.candidates, [2]);
  assert.equal(E.legal(d, 2).hu, true);
  assert.equal(E.legal(d, 3).hu, false);
  E.resolve(d, { 2: { action: "hu" }, 3: { action: "pass" } });
  assert.equal(d.result.type, "dianpao");
  assert.equal(d.result.from, 1);
  assert.equal(d.result.winTile, s(9));
  assert.deepEqual(d.result.items, ["平胡", "门清"]);
  assert.deepEqual(d.result.pays, [0, -40, 40, 0]);
  assert.deepEqual(d.result.hand, tiles(s(7), s(8), s(9), p(1), p(2), p(3), p(4), p(5), p(6), p(7), p(8), p(9), h(1), h(1)));
  assert.equal(d.players.reduce((a, q) => a + q.score, 0), 0);
});

// 让 seat 打出 tile，其余三家手牌按需布置，然后进入副露裁决。
function tableWithDiscard(seat, tile, hands) {
  const g = E.create();
  E.start(g, seeded(5));
  E.draw(g); // 庄家先摸过，桌上才是 53 张
  hands.forEach((hand, i) => (g.players[i].hand = hand.slice()));
  g.players[seat].hand.push(tile);
  g.players[seat].hand.sort((a, b) => a - b);
  g.turn = seat;
  g.drawn = tile;
  E.discard(g, tile);
  return g;
}
const filler = (n, from) => Array.from({ length: n }, (_, i) => (from + i) % 27);

test("副露优先级：胡 > 杠 > 碰 > 吃，吃只有下家，全过则下家摸牌", () => {
  const hand1 = tiles(m(3), m(4), m(6), m(7), p(1), p(2), p(3), p(4), p(5), p(6), p(7), p(8), p(9)); // 下家可吃 345/456/567
  const hand2 = tiles(m(5), m(5), s(1), s(2), s(3), s(4), s(5), s(6), s(7), s(8), s(9), h(0), h(1));
  const hand3 = tiles(m(5), m(5), m(5), s(1), s(2), s(3), s(4), s(5), s(6), s(7), s(8), h(0), h(0));
  let g = tableWithDiscard(0, m(5), [filler(13, 0), hand1, hand2, hand3]);
  assert.deepEqual(g.candidates, [1, 2, 3]);
  assert.deepEqual(E.legal(g, 1).chi, [[m(6), m(7)], [m(3), m(4)], [m(4), m(6)]]);
  assert.equal(E.legal(g, 2).pong, true);
  assert.equal(E.legal(g, 3).kong, true);
  assert.equal(E.legal(g, 3).chi.length, 0, "上家不能吃");
  assert.equal(E.legal(g, 0).pass, undefined, "打牌的人自己不能副露");
  // 碰压过吃
  E.resolve(g, { 1: { action: "chi", tiles: [m(3), m(4)] }, 2: { action: "pong" }, 3: { action: "pass" } });
  assert.equal(g.turn, 2);
  assert.equal(g.phase, "discard");
  assert.deepEqual(g.players[2].melds, [{ kind: "pong", tiles: [m(5), m(5), m(5)], from: 0, taken: m(5) }]);
  assert.equal(g.players[2].hand.length, 11);
  assert.equal(g.players[0].discards.length, 0, "被碰的牌离开牌河");
  assert.equal(total(g), 136);
  // 杠压过碰、吃：杠后从墙尾补牌
  g = tableWithDiscard(0, m(5), [filler(13, 0), hand1, hand2, hand3]);
  const tailTile = g.wall[g.tail - 1], tail = g.tail, head = g.head;
  E.resolve(g, { 1: { action: "chi", tiles: [m(3), m(4)] }, 2: { action: "pong" }, 3: { action: "kong" } });
  assert.equal(g.turn, 3);
  assert.equal(g.phase, "draw");
  assert.deepEqual(g.players[3].melds, [{ kind: "kong", tiles: [m(5), m(5), m(5), m(5)], from: 0, taken: m(5) }]);
  E.draw(g);
  assert.equal(g.drawn, tailTile);
  assert.equal(g.tail, tail - 1);
  assert.equal(g.head, head, "补杠不摸牌墙头部");
  assert.equal(g.players[3].hand.length, 11);
  assert.equal(g.phase, "discard");
  assert.equal(total(g), 136);
  // 胡压过一切：下家吃、对家胡 → 对家胡
  const winHand = tiles(m(5), m(5), s(1), s(2), s(3), s(4), s(5), s(6), s(7), s(8), s(9), h(0), h(0));
  g = tableWithDiscard(0, m(5), [filler(13, 0), hand1, winHand, hand3]);
  E.resolve(g, { 1: { action: "chi", tiles: [m(3), m(4)] }, 2: { action: "hu" }, 3: { action: "kong" } });
  assert.equal(g.phase, "over");
  assert.equal(g.result.winner, 2);
  assert.equal(g.result.type, "dianpao");
  // 一炮多响取离放炮者最近的下家
  const winOnSouth = tiles(m(5), m(5), s(1), s(2), s(3), s(4), s(5), s(6), s(7), s(8), s(9), h(1), h(1));
  g = tableWithDiscard(0, m(5), [filler(13, 0), winHand, winOnSouth, filler(13, 0)]);
  assert.deepEqual(g.candidates, [1, 2]);
  E.resolve(g, { 1: { action: "hu" }, 2: { action: "hu" } });
  assert.equal(g.result.winner, 1);
  // 全过：下家摸牌，牌河保留那张牌
  g = tableWithDiscard(0, h(6), [filler(13, 0), filler(13, 0), filler(13, 0), filler(13, 0)]);
  assert.equal(g.phase, "draw");
  assert.equal(g.turn, 1);
  assert.deepEqual(g.players[0].discards, [h(6)]);
  // 吃：三种组合都合法，非法组合被拒绝
  g = tableWithDiscard(0, m(5), [filler(13, 0), hand1, filler(13, 0), filler(13, 0)]);
  assert.throws(() => E.resolve(g, { 1: { action: "chi", tiles: [m(8), m(9)] } }), /不能吃/);
  E.resolve(g, { 1: { action: "chi", tiles: [m(4), m(6)] } });
  assert.deepEqual(g.players[1].melds, [{ kind: "chi", tiles: [m(4), m(5), m(6)], from: 0, taken: m(5) }]);
  assert.equal(g.players[1].hand.length, 11);
  assert.equal(g.turn, 1);
  assert.equal(g.phase, "discard");
  assert.equal(total(g), 136);
});

test("自己回合：暗杠、补杠从墙尾补牌，不能打出手里没有的牌", () => {
  const g = E.create();
  E.start(g, seeded(6));
  E.draw(g);
  g.players[0].hand = tiles(m(2), m(2), m(2), m(2), s(3), s(4), s(5), p(1), p(2), p(3), h(0), h(0), h(5), h(5));
  g.drawn = m(2);
  const l = E.legal(g, 0);
  assert.equal(l.discard, true);
  assert.equal(l.hu, false);
  assert.deepEqual(l.kong, [m(2)]);
  const tailTile = g.wall[g.tail - 1], tail = g.tail;
  E.apply(g, 0, { action: "kong", tile: m(2) });
  assert.deepEqual(g.players[0].melds, [{ kind: "kong", tiles: [m(2), m(2), m(2), m(2)], from: null, taken: null }]);
  assert.equal(g.players[0].hand.length, 10);
  assert.equal(g.phase, "draw");
  E.draw(g);
  assert.equal(g.drawn, tailTile);
  assert.equal(g.tail, tail - 1);
  assert.equal(g.players[0].hand.length, 11);
  assert.equal(total(g), 136);
  // 补杠：手里一张 + 自己的碰
  g.players[0].hand = tiles(m(2), s(3), s(4), s(5), p(1), p(2), p(3), h(0), h(0), h(5), h(5));
  g.players[0].melds = [{ kind: "pong", tiles: [m(2), m(2), m(2)], from: 1, taken: m(2) }];
  g.phase = "discard";
  g.turn = 0;
  assert.deepEqual(E.legal(g, 0).kong, [m(2)]);
  assert.throws(() => E.apply(g, 1, { action: "discard", tile: m(1) }), /尚未轮到行动/);
  assert.throws(() => E.discard(g, m(9)), /手里没有这张牌/);
  E.apply(g, 0, { action: "kong", tile: m(2) });
  assert.deepEqual(g.players[0].melds, [{ kind: "kong", tiles: [m(2), m(2), m(2), m(2)], from: 1, taken: m(2) }]);
  assert.equal(g.players[0].hand.length, 10);
  assert.equal(g.phase, "draw");
  assert.throws(() => E.apply(g, 0, { action: "hu" }), /尚未轮到行动/);
  assert.throws(() => E.discard(g, h(3)), /现在不能打牌/);
  E.draw(g);
  assert.equal(g.players[0].hand.length, 11);
});

test("流局与庄家：庄家胡牌或流局连庄，否则下家坐庄", () => {
  const g = E.create();
  E.start(g, seeded(7));
  assert.equal(g.dealer, 0);
  assert.throws(() => E.start(g, seeded(7)), /本局尚未结束/);
  E.draw(g);
  g.head = g.tail;
  g.phase = "draw";
  E.draw(g);
  assert.equal(g.phase, "over");
  assert.equal(g.result.type, "liuju");
  assert.deepEqual(g.players.map((q) => q.score), [0, 0, 0, 0]);
  E.start(g, seeded(7));
  assert.equal(g.dealer, 0, "流局连庄");
  assert.equal(g.hand, 2);
  // 庄家（你）自摸 → 连庄
  g.players[0].hand = tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), s(2), s(3), s(4), p(5), p(5));
  g.phase = "discard";
  g.turn = 0;
  E.apply(g, 0, { action: "hu" });
  assert.equal(g.result.winner, 0);
  E.start(g, seeded(7));
  assert.equal(g.dealer, 0, "庄家胡牌连庄");
  assert.deepEqual(g.players.map((q) => q.score), [90, -30, -30, -30], "换局不清累计分");
  assert.equal(total(g), 136);
  // 闲家胡 → 下家坐庄
  g.players[0].hand = tiles(m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8), m(9), s(2), s(3), s(4), h(0));
  g.players[1].hand = filler(13, 0);
  g.players[2].hand = tiles(m(5), m(5), s(1), s(2), s(3), s(4), s(5), s(6), s(7), s(8), s(9), h(0), h(0));
  g.players[3].hand = filler(13, 0);
  g.phase = "discard";
  g.turn = 0;
  E.discard(g, h(0));
  assert.deepEqual(g.candidates, [2]);
  E.resolve(g, { 2: { action: "hu" } });
  E.start(g, seeded(7));
  assert.equal(g.dealer, 1);
  assert.equal(E.windLabel(g, 1), "东");
  assert.equal(E.windLabel(g, 0), "北");
});

test("AI 只看得到自己的手牌和公开信息，决策始终合法", () => {
  const g = E.create();
  E.start(g, seeded(8));
  for (let k = 0; k < 60 && g.phase !== "over"; k++) {
    const o = E.observation(g, g.turn);
    assert.ok(!("wall" in o));
    assert.ok(!("players" in o));
    assert.ok(o.table.every((t) => !("hand" in t)));
    assert.deepEqual(o.table.map((t) => t.handCount), g.players.map((q) => q.hand.length));
    assert.equal(o.hand.length, g.players[g.turn].hand.length);
    E.step(g, seeded(k + 100));
    assert.equal(total(g), 136);
  }
  assert.notEqual(g.phase, "idle");
});

test("随机整局 ×40：必终止、牌数守恒、分数和为零，三种风格都赢过且慢而稳最少副露", () => {
  const rng = seeded(2027);
  const stat = E.NAMES.map(() => ({ wins: 0, melds: 0, dealIn: 0 }));
  let hu = 0, liuju = 0;
  for (let n = 0; n < 40; n++) {
    const g = E.create();
    E.start(g, rng);
    let steps = 0;
    while (g.phase !== "over") {
      E.step(g, rng);
      assert.ok(++steps < 600, "牌局必须结束");
      assert.equal(total(g), 136, "牌数守恒");
      g.players.forEach((q) => {
        assert.ok(q.hand.length <= 14 - 3 * q.melds.length, "手牌张数与副露相符");
        q.melds.forEach((x) => assert.equal(x.tiles.length, x.kind === "kong" ? 4 : 3));
      });
      assert.equal(g.players.reduce((a, q) => a + q.score, 0), 0, "分数和为零");
    }
    if (g.result.type === "liuju") liuju++;
    else {
      hu++;
      stat[g.result.winner].wins++;
      if (g.result.from >= 0) stat[g.result.from].dealIn++;
      assert.ok(g.result.fan >= 1 && g.result.fan <= E.FAN_CAP);
      assert.ok(g.result.items.length >= 1);
      assert.equal(E.isWin(E.counts(g.result.hand), g.result.melds.length), true, "赢家的手牌确实是胡牌");
    }
    g.players.forEach((q, i) => (stat[i].melds += q.melds.length));
  }
  assert.equal(hu + liuju, 40);
  assert.ok(stat.every((x) => x.wins > 0), "三家 AI 和代打的真人都赢过局");
  assert.ok(stat[2].melds < stat[1].melds && stat[2].melds < stat[3].melds, `慢而稳副露最少：${JSON.stringify(stat.map((x) => x.melds))}`);
});
