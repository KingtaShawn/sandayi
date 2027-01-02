"use strict";
const E = require("../../mahjong/engine");
const storage = require("../../storage/adapter");
const KEY = "mahjong:table:v1";
const NUMERALS = "一二三四五六七八九", HONORS = "东南西北中发";
// 四方入座：我在下、下家（杀血佬）在右、对家（慢而稳）在上、上家（马老五）在左
const THINK = { draw: 500, discard: 900, claim: 500 };
// 牌面：引擎 face(t) 的传统图案转成 base64 图片（小程序不能内联 SVG），34 张放在页面数据里给一次，模板按 faces[t] 取；
// 图片盖在数字上，图片加载不了时露出的还是数字牌面
function base64Utf8(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  const table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
    out += table[(n >> 18) & 63] + table[(n >> 12) & 63] + (i + 1 < bytes.length ? table[(n >> 6) & 63] : "=") + (i + 2 < bytes.length ? table[n & 63] : "=");
  }
  return out;
}
const FACES = Array.from({ length: 34 }, (_, t) => "data:image/svg+xml;base64," + base64Utf8(E.face(t, "#f7f2e3")));
const RULES = "休闲麻将：136 张牌、无花牌，4 人（你 + 杀血佬、慢而稳、马老五）。\n摸牌后可以自摸、杠或打出一张；别人打出的牌可以胡、杠、碰，下家还可以吃；优先级 胡 > 杠 > 碰 > 吃。\n胡牌 = 4 组面子（顺子 / 刻子 / 杠）+ 1 对将，或者七对、十三幺。\n番型：平胡 1、碰碰胡 2、七对 3、混一色 3、清一色 6、十三幺 6、字一色 6；自摸 +1、门清 +1、每杠 +1，封顶 8 番。\n算分：分值 = 番数 × 10。点炮由放炮者付两份；自摸三家各付一份。\n庄家胡牌或流局连庄，否则下家坐庄。累计分保存在本机，重新开桌清零。";
function tileView(t, extra) { // 数字留着给图片兜底
  const cls = t < 27 ? "t-" + ["wan", "tiao", "tong"][E.suit(t)] : t === 33 ? "t-bai" : "t-honor t-h" + t;
  return { t, label: E.label(t), num: t < 27 ? NUMERALS[E.rank(t) - 1] : t === 33 ? "" : HONORS[t - 27], unit: t < 27 ? "万条筒"[E.suit(t)] : "", cls: cls + (extra ? " " + extra : "") };
}
function meldView(m) {
  const label = { chi: "吃", pong: "碰", kong: m.from === null ? "暗杠" : "杠" }[m.kind];
  return { kind: m.kind, label, aria: label + " " + m.tiles.map(E.label).join(""), tiles: m.tiles.map((t) => tileView(t, "mini" + (m.taken !== null && t === m.taken ? " taken" : ""))) };
}

Page({
  data: {
    faces: FACES,
    me: null, left: null, top: null, right: null, pools: [[], [], [], []], dense: [false, false, false, false], melds: [], hand: [], chooser: null,
    round: "", wall: "", status: "", error: "", log: [], corner: { title: "小提示", body: "点牌抬起，再点「打出」或再点一次这张牌" }, handStyle: "--hand-w:7.2vh",
    btn: { myTurn: false, discardHidden: true, discardDisabled: true, zimoHidden: true, zimoDisabled: true, kongHidden: true, kongDisabled: true, huHidden: true, huDisabled: true, pongHidden: true, pongDisabled: true, chiHidden: true, chiDisabled: true, passHidden: true, nextHidden: true, nextDisabled: true },
  },
  back() { wx.navigateBack(); },
  onLoad() {
    this.s = E.create();
    this.visible = true;
    this.selected = null; this.shown = []; this.chooser = null; this.settledHand = 0;
    this.restore();
    // 手牌每张 ≤ 视口宽的 3.9%（14 张不超过 55%），窄而宽的屏幕上不至于压到操作按钮
    try {
      const win = wx.getWindowInfo ? wx.getWindowInfo() : null;
      if (win && win.windowWidth && win.windowHeight) this.setData({ handStyle: "--hand-w:" + Math.min(7.2, (3.9 * win.windowWidth) / win.windowHeight).toFixed(2) + "vh" });
    } catch (e) { /* 拿不到窗口信息就用默认 7.2vh */ }
    this.render();
  },
  onShow() {
    this.visible = true;
    if (!this.s) return;
    if (this.s.phase === "idle") E.start(this.s);
    this.loop();
  },
  onHide() { this.visible = false; clearTimeout(this.timer); },
  onUnload() { this.visible = false; clearTimeout(this.timer); },

  lastAction(i) {
    const prefix = this.s.players[i].name + " ";
    for (let k = this.s.log.length - 1; k >= 0; k--) if (this.s.log[k].startsWith(prefix)) return this.s.log[k].slice(prefix.length);
    return "";
  },
  statusText() {
    const s = this.s;
    if (s.phase === "idle") return "点击下方「重新开桌」开始";
    if (s.phase === "over") {
      const r = s.result;
      if (!r) return "";
      if (r.type === "liuju") return "流局 · 庄家连庄";
      return s.players[r.winner].name + (r.type === "zimo" ? " 自摸 " : " 胡了 ") + r.items.join("·") + " " + r.fan + " 番";
    }
    if (s.phase === "draw") return s.players[s.turn].name + " 摸牌…";
    if (s.phase === "claim") {
      const l = E.legal(s, 0);
      if (s.candidates.includes(0)) return "可以 " + [l.hu && "胡", l.kong && "杠", l.pong && "碰", l.chi.length && "吃"].filter(Boolean).join(" / ") + " 这张 " + E.label(s.lastDiscard.tile);
      return s.players[s.lastDiscard.seat].name + " 打出 " + E.label(s.lastDiscard.tile);
    }
    if (s.turn === 0) return "轮到你打牌" + (E.legal(s, 0).kong.length ? " · 可以杠" : "");
    return s.players[s.turn].name + " 正在思考…";
  },
  render() {
    const s = this.s, l = E.legal(s, 0), myTurn = s.phase === "discard" && s.turn === 0, claiming = s.phase === "claim" && s.candidates.includes(0), over = s.phase === "over";
    // 名牌 + 牌背 + 副露；上/下家的牌转 90° 竖着摆
    const seatView = (i) => {
      const p = s.players[i], active = (s.phase === "discard" || s.phase === "draw") && s.turn === i, won = over && s.result && s.result.winner === i, side = i === 1 || i === 3;
      return {
        i, name: p.name, avatar: i === 0 ? "你" : p.name[0], wind: E.windLabel(s, i), dealer: s.dealer === i, score: (p.score > 0 ? "+" : "") + p.score, handCount: p.hand.length, active, won, vertical: side,
        action: won ? "胡了" : active ? (s.phase === "draw" ? "摸牌" : "思考中…") : this.lastAction(i),
        melds: p.melds.map((m) => Object.assign(meldView(m), { rotated: side })),
        backs: over && s.hand ? p.hand.slice().sort((a, b) => a - b).map((t) => tileView(t, "mini reveal")) : null, backCount: p.hand.length,
      };
    };
    const pools = s.players.map((p, i) => p.discards.map((t, k) => tileView(t, "pool" + (s.lastDiscard && s.lastDiscard.seat === i && k === p.discards.length - 1 && !over ? " last" : ""))));
    const dense = s.players.map((p, i) => i !== 1 && i !== 3 && p.discards.length > 21); // 牌河超过 21 张改 9 张一排
    const r = s.result, signed = (v) => (v > 0 ? "+" : "") + v;
    const corner = !over || !r ? { title: "小提示", body: "点牌抬起，再点「打出」或再点一次这张牌" } : { title: "本局结果", body: r.type === "liuju" ? "流局 · 庄家连庄" : s.players[r.winner].name + (r.type === "zimo" ? " 自摸 " : " 胡了 ") + r.items.join("·") + " " + r.fan + " 番\n" + s.players.map((p, i) => p.name + " " + signed(r.pays[i])).join("　") };
    // 手牌：摸的那张分开摆在最右
    const hand = s.players[0].hand.slice().sort((a, b) => a - b);
    let drawn = null;
    if (s.drawn !== null && s.phase === "discard" && s.turn === 0 && hand.includes(s.drawn)) { hand.splice(hand.indexOf(s.drawn), 1); drawn = s.drawn; hand.push(drawn); }
    this.shown = hand;
    this.setData({
      me: seatView(0), left: seatView(3), top: seatView(2), right: seatView(1), pools, dense,
      melds: s.players[0].melds.map(meldView),
      hand: hand.map((t, k) => tileView(t, (myTurn ? "" : "idle") + (this.selected === k ? " selected" : "") + (drawn !== null && k === hand.length - 1 ? " drawn" : ""))),
      chooser: this.chooser ? { kind: this.chooser.kind, options: this.chooser.options.map((o) => ({ tiles: (this.chooser.kind === "kong" ? [o, o, o, o] : o).map((t) => tileView(t, "mini")), text: (this.chooser.kind === "kong" ? [o] : o).map(E.label).join("") })) } : null,
      round: s.dealer < 0 ? "尚未开局" : "第 " + s.hand + " 局 · " + s.players[s.dealer].name + " 坐庄 · 你是" + E.windLabel(s, 0) + "风",
      wall: "余牌 " + E.wallLeft(s),
      status: this.statusText(),
      log: s.log.slice(-3).reverse(), // 最新在上
      corner,
      btn: {
        myTurn,
        discardHidden: claiming || over, discardDisabled: !myTurn || this.selected === null,
        zimoHidden: !myTurn, zimoDisabled: !myTurn || !l.hu,
        kongHidden: !myTurn && !claiming, kongDisabled: !(myTurn ? l.kong.length : claiming ? l.kong : false),
        huHidden: !claiming, huDisabled: !claiming || !l.hu,
        pongHidden: !claiming, pongDisabled: !claiming || !l.pong,
        chiHidden: !claiming, chiDisabled: !claiming || !l.chi.length,
        passHidden: !claiming, nextHidden: !over, nextDisabled: !over,
      },
    });
  },
  loop() {
    clearTimeout(this.timer);
    this.render();
    if (!this.visible) return;
    const s = this.s;
    if (s.phase === "over") {
      if (this.settledHand !== s.hand) { this.settledHand = s.hand; this.save(); this.showResult(); }
      return;
    }
    if (s.phase === "draw") {
      if (s.turn === 0) { E.draw(s); this.loop(); return; }
      this.timer = setTimeout(() => { E.draw(s); this.loop(); }, THINK.draw);
      return;
    }
    if (s.phase === "discard") {
      if (s.turn === 0) return; // 等玩家打牌
      this.timer = setTimeout(() => this.act(() => E.apply(s, s.turn, E.decide(E.observation(s, s.turn)))), THINK.discard);
      return;
    }
    if (s.candidates.includes(0)) return; // 等玩家决定是否副露
    this.timer = setTimeout(() => this.claim(null), THINK.claim);
  },
  act(fn) {
    try { fn(); this.setData({ error: "" }); } catch (err) { this.setData({ error: err.message }); }
    this.loop();
  },
  resolveClaims(human) {
    const choices = {};
    for (const j of this.s.candidates) choices[j] = j === 0 ? human : E.decide(E.observation(this.s, j));
    clearTimeout(this.timer);
    this.act(() => E.resolve(this.s, choices));
  },
  claim(action, tiles) { this.selected = null; this.chooser = null; this.resolveClaims(action ? { action, tiles } : { action: "pass" }); },
  kong(tile) { this.selected = null; this.chooser = null; clearTimeout(this.timer); this.act(() => E.apply(this.s, 0, { action: "kong", tile })); },
  onTileTap(e) {
    const s = this.s;
    if (s.phase !== "discard" || s.turn !== 0) return;
    const k = Number(e.currentTarget.dataset.index);
    if (!Number.isInteger(k)) return;
    if (this.selected === k) return this.discardSelected();
    this.selected = k; this.chooser = null; this.render();
  },
  discardSelected() {
    const s = this.s;
    if (s.phase !== "discard" || s.turn !== 0 || this.selected === null) return;
    const tile = this.shown[this.selected];
    this.selected = null; this.chooser = null;
    this.act(() => E.discard(s, tile));
  },
  onDiscard() { this.discardSelected(); },
  onZimo() { this.selected = null; clearTimeout(this.timer); this.act(() => E.apply(this.s, 0, { action: "hu" })); },
  onChoose(e) {
    const kind = e.currentTarget.dataset.kind, l = E.legal(this.s, 0);
    if (kind === "kong" && this.s.phase === "claim") return this.claim("kong");
    const options = kind === "kong" ? l.kong : l.chi;
    if (options.length === 1) return kind === "kong" ? this.kong(options[0]) : this.claim("chi", options[0]);
    this.chooser = { kind, options };
    this.render();
  },
  onChooserOption(e) {
    const kind = this.chooser && this.chooser.kind, o = this.chooser && this.chooser.options[Number(e.currentTarget.dataset.index)];
    if (o === undefined || o === null) return;
    if (kind === "kong") this.kong(o); else this.claim("chi", o);
  },
  onChooserCancel() { this.chooser = null; this.render(); },
  onPong() { this.claim("pong"); },
  onHu() { this.claim("hu"); },
  onPass() { this.claim(null); },
  next() { this.selected = null; this.chooser = null; this.act(() => E.start(this.s)); },
  onNext() { this.next(); },
  onRules() { wx.showModal({ title: "中国麻将 · 玩法", content: RULES, showCancel: false, confirmText: "明白了" }); },
  onReset() {
    wx.showModal({
      title: "重新开桌", content: "四人累计分清零，重新从你坐庄开始。", confirmText: "重新开桌", cancelText: "取消",
      success: (r) => {
        if (!r.confirm) return;
        this.s = E.create(); E.start(this.s); this.settledHand = 0; this.selected = null; this.chooser = null;
        storage.remove(KEY);
        this.loop();
      },
    });
  },
  showResult() {
    const r = this.s.result;
    if (!r) return;
    if (r.type === "liuju") return wx.showModal({ title: "流局", content: "牌墙摸完，无人胡牌。庄家连庄。", confirmText: "下一局", cancelText: "看牌桌", success: (x) => { if (x.confirm) this.next(); } });
    const signed = (v) => (v > 0 ? "+" : "") + v;
    const title = r.winner === 0 ? (r.type === "zimo" ? "你自摸了！" : "你胡了！") : this.s.players[r.winner].name + (r.type === "zimo" ? " 自摸" : " 胡了");
    const body = r.items.join(" · ") + " " + r.fan + " 番\n" + this.s.players.map((p, i) => p.name + " " + signed(r.pays[i])).join("　") + "\n累计 " + this.s.players.map((p) => p.name + " " + signed(p.score)).join("　");
    wx.showModal({ title, content: body, confirmText: "下一局", cancelText: "看牌桌", success: (x) => { if (x.confirm) this.next(); } });
  },
  save() { storage.set(KEY, { scores: this.s.players.map((p) => p.score), hands: this.s.hand, dealer: this.s.dealer, result: this.s.result }); },
  restore() {
    const saved = storage.get(KEY);
    if (!saved || !Array.isArray(saved.scores) || saved.scores.length !== 4 || !saved.hands || !saved.result) return;
    this.s.players.forEach((p, i) => (p.score = Number(saved.scores[i]) || 0));
    this.s.hand = saved.hands; this.s.dealer = saved.dealer; this.s.result = saved.result; this.s.phase = "over";
    this.settledHand = saved.hands;
  },
});
