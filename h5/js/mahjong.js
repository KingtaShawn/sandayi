"use strict";
// 中国麻将 H5 页面：复用 window.Mahjong 引擎（镜像自 miniprogram/mahjong/engine.js）。
window.createMahjongUI = function ({ navigate, storage }) {
  const E = window.Mahjong, $ = (id) => document.getElementById("mahjong-" + id);
  const KEY = "mahjong:table:v1", NUMERALS = "一二三四五六七八九", HONORS = "东南西北中发";
  // 四方入座：我在下、下家（杀血佬）在右、对家（慢而稳）在上、上家（马老五）在左
  const THINK = { draw: 500, discard: 900, claim: 500 };
  const RULES = "休闲麻将：136 张牌、无花牌，4 人（你 + 杀血佬、慢而稳、马老五）。\n摸牌后可以自摸、杠或打出一张；别人打出的牌可以胡、杠、碰，下家还可以吃；优先级 胡 > 杠 > 碰 > 吃。\n胡牌 = 4 组面子（顺子 / 刻子 / 杠）+ 1 对将，或者七对、十三幺。\n番型：平胡 1、碰碰胡 2、七对 3、混一色 3、清一色 6、十三幺 6、字一色 6；自摸 +1、门清 +1、每杠 +1，封顶 8 番。\n算分：分值 = 番数 × 10。点炮由放炮者付两份；自摸三家各付一份。\n庄家胡牌或流局连庄，否则下家坐庄。累计分保存在本机，重新开桌清零。";
  let s = E.create(), timer = null, visible = false, selected = null, shown = [], chooser = null, dialogAction = null, dialogFocus = null, settledHand = 0;

  function el(tag, cls) { const d = document.createElement(tag); if (cls) d.className = cls; return d; }
  function tileEl(t, cls, index) {
    const d = el("span", "mj-tile " + (t < 27 ? ["t-wan", "t-tiao", "t-tong"][E.suit(t)] : t === 33 ? "t-bai" : "t-honor t-h" + t) + (cls ? " " + cls : ""));
    d.setAttribute("aria-label", E.label(t));
    if (index !== undefined) d.dataset.index = index;
    if (t < 27) {
      d.innerHTML = "<i></i><em></em>";
      d.firstChild.textContent = NUMERALS[E.rank(t) - 1];
      d.lastChild.textContent = "万条筒"[E.suit(t)];
    } else if (t !== 33) {
      d.innerHTML = "<i></i>";
      d.firstChild.textContent = HONORS[t - 27];
    } else {
      d.innerHTML = "<i></i>"; // 白板：空框
    }
    return d;
  }
  function meldEl(m, rotated) {
    const box = el("div", "mj-meld");
    box.setAttribute("aria-label", meldLabel(m) + " " + m.tiles.map(E.label).join(""));
    m.tiles.forEach((t) => box.append(tileEl(t, "mini" + (m.taken !== null && m.taken !== undefined && t === m.taken ? " taken" : ""))));
    if (rotated) return box;
    const wrap = el("div", "mj-meld-box");
    wrap.append(box, Object.assign(el("span", "mj-meld-kind"), { textContent: meldLabel(m) }));
    return wrap;
  }
  function meldLabel(m) { return ({ chi: "吃", pong: "碰", kong: m.from === null || m.from === undefined ? "暗杠" : "杠" })[m.kind]; }
  function lastAction(i) {
    const prefix = s.players[i].name + " ";
    for (let k = s.log.length - 1; k >= 0; k--) if (s.log[k].startsWith(prefix)) return s.log[k].slice(prefix.length);
    return "";
  }
  // 名牌：头像、风位、庄、累计分、手牌数、最近动作；轮到时金框、胡牌时红底
  function plateEl(i, active, won) {
    const p = s.players[i], plate = el("div", "mj-plate" + (active ? " active" : "") + (won ? " winner" : ""));
    const avatar = el("div", "mj-avatar"); avatar.textContent = i === 0 ? "你" : p.name[0];
    const info = el("div", "mj-seat-info");
    const name = el("strong", "mj-seat-name");
    const wind = el("span", "mj-wind"); wind.textContent = E.windLabel(s, i); wind.title = "风位";
    name.append(wind, p.name);
    if (s.dealer === i) { const d = el("span", "mj-dealer"); d.textContent = "庄"; name.append(d); }
    const sub = el("span", "mj-seat-sub"); sub.textContent = (p.score > 0 ? "+" : "") + p.score + " 分 · " + p.hand.length + " 张";
    const action = el("span", "mj-seat-action");
    action.textContent = won ? "胡了" : active ? (s.phase === "draw" ? "摸牌" : "思考中…") : lastAction(i);
    info.append(name, sub, action);
    plate.append(avatar, info);
    return plate;
  }
  // 牌背：对家横着排一排，上/下家竖着摞一列；一局结束翻开（侧面转 90°）
  function backsEl(i) {
    const p = s.players[i], box = el("div", "mj-backs" + (i === 2 ? "" : " mj-backs--vertical"));
    box.setAttribute("aria-hidden", "true");
    if (s.phase === "over" && s.hand) p.hand.slice().sort((a, b) => a - b).forEach((t) => box.append(tileEl(t, "mini reveal")));
    else for (let k = 0; k < p.hand.length; k++) box.append(el("span", "mj-back"));
    return box;
  }
  function meldsEl(i, rotated) {
    const box = el("div", "mj-melds" + (rotated ? " mj-melds--rot" : ""));
    s.players[i].melds.forEach((m) => box.append(meldEl(m, rotated)));
    return box;
  }
  function renderSeat(i) {
    const node = $("seat-" + i);
    const active = (s.phase === "discard" || s.phase === "draw") && s.turn === i;
    const won = s.phase === "over" && s.result && s.result.winner === i;
    node.replaceChildren();
    if (i === 0) { node.append(plateEl(i, active, won)); return; }
    if (i === 2) { node.append(plateEl(i, active, won), meldsEl(i, false), backsEl(i)); return; } // 对家：名牌 · 副露 · 牌背
    const rack = el("div", "mj-rack"); // 上/下家：牌背贴边竖摞，副露靠内侧
    rack.append(backsEl(i), meldsEl(i, true));
    node.append(plateEl(i, active, won), rack);
  }
  function renderHand() {
    const p = s.players[0], myTurn = s.phase === "discard" && s.turn === 0;
    shown = p.hand.slice().sort((a, b) => a - b);
    let drawn = null;
    if (s.drawn !== null && s.phase === "discard" && s.turn === 0 && shown.includes(s.drawn)) {
      shown.splice(shown.indexOf(s.drawn), 1);
      drawn = s.drawn;
      shown.push(drawn);
    }
    const frag = document.createDocumentFragment();
    shown.forEach((t, k) => frag.append(tileEl(t, (myTurn ? "" : "idle") + (selected === k ? " selected" : "") + (drawn !== null && k === shown.length - 1 ? " drawn" : ""), k)));
    $("hand").replaceChildren(frag);
    $("hand").setAttribute("aria-label", "我的手牌，" + shown.length + " 张：" + shown.map(E.label).join(" "));
  }
  function renderChooser() {
    const box = $("chooser");
    box.hidden = !chooser;
    if (!chooser) { box.replaceChildren(); return; }
    box.replaceChildren(...chooser.options.map((o) => {
      const b = el("button", "mj-option"); b.type = "button";
      const tiles = chooser.kind === "kong" ? [o, o, o, o] : o;
      tiles.forEach((t) => b.append(tileEl(t, "mini")));
      b.onclick = () => (chooser.kind === "kong" ? kong(o) : chi(o));
      return b;
    }), Object.assign(el("button", "mj-option mj-option--text"), { type: "button", textContent: "取消", onclick: () => { chooser = null; render(); } }));
  }
  function statusText() {
    if (s.phase === "idle") return "正在开局…";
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
  }
  // 右上角：局中放操作提示，一局结束放本局结果文字
  function renderCorner() {
    const r = s.result, over = s.phase === "over";
    if (!over || !r) {
      $("corner-title").textContent = "小提示";
      $("corner-body").textContent = "点牌抬起，再点「打出」或再点一次这张牌";
      return;
    }
    const signed = (v) => (v > 0 ? "+" : "") + v;
    $("corner-title").textContent = "本局结果";
    $("corner-body").textContent = r.type === "liuju"
      ? "流局 · 庄家连庄"
      : s.players[r.winner].name + (r.type === "zimo" ? " 自摸 " : " 胡了 ") + r.items.join("·") + " " + r.fan + " 番\n" + s.players.map((p, i) => p.name + " " + signed(r.pays[i])).join("　");
  }
  function render() {
    const l = E.legal(s, 0), myTurn = s.phase === "discard" && s.turn === 0, claiming = s.phase === "claim" && s.candidates.includes(0), over = s.phase === "over";
    for (let i = 0; i < 4; i++) renderSeat(i);
    for (let i = 0; i < 4; i++) {
      const d = s.players[i].discards, pool = $("pool-" + i);
      pool.classList.toggle("dense", i !== 1 && i !== 3 && d.length > 21); // 牌河超过 21 张改 9 张一排
      pool.replaceChildren(...d.map((t, k) => tileEl(t, "pool" + (s.lastDiscard && s.lastDiscard.seat === i && k === d.length - 1 && !over ? " last" : ""))));
    }
    $("melds").replaceChildren(...s.players[0].melds.map((m) => meldEl(m, false)));
    renderHand();
    renderChooser();
    $("discard").hidden = claiming || over;
    $("discard").disabled = !myTurn || selected === null;
    $("zimo").hidden = !myTurn; $("zimo").disabled = !myTurn || !l.hu;
    $("kong").hidden = !myTurn && !claiming; $("kong").disabled = !(myTurn ? l.kong.length : claiming ? l.kong : false);
    $("hu").hidden = !claiming; $("hu").disabled = !claiming || !l.hu;
    $("pong").hidden = !claiming; $("pong").disabled = !claiming || !l.pong;
    $("chi").hidden = !claiming; $("chi").disabled = !claiming || !l.chi.length;
    $("pass").hidden = !claiming;
    $("next").hidden = !over;
    $("next").disabled = !over;
    $("round").textContent = s.dealer < 0 ? "尚未开局" : "第 " + s.hand + " 局 · " + s.players[s.dealer].name + " 坐庄 · 你是" + E.windLabel(s, 0) + "风";
    $("wall").textContent = "余牌 " + E.wallLeft(s);
    $("status").textContent = statusText();
    renderCorner();
    $("log").replaceChildren(...s.log.slice(-3).reverse().map((v) => Object.assign(el("li", ""), { textContent: v }))); // 最新在上
  }

  /* ---------- 推进 ---------- */
  function loop() {
    clearTimeout(timer);
    render();
    if (!visible) return;
    if (s.phase === "over") {
      if (settledHand !== s.hand) { settledHand = s.hand; save(); showResult(); }
      return;
    }
    if (s.phase === "draw") {
      if (s.turn === 0) { E.draw(s); loop(); return; }
      timer = setTimeout(() => { E.draw(s); loop(); }, THINK.draw);
      return;
    }
    if (s.phase === "discard") {
      if (s.turn === 0) return; // 等玩家打牌
      timer = setTimeout(() => { act(() => E.apply(s, s.turn, E.decide(E.observation(s, s.turn)))); }, THINK.discard);
      return;
    }
    if (s.candidates.includes(0)) return; // 等玩家决定是否副露
    timer = setTimeout(() => claim(null), THINK.claim);
  }
  function act(fn) {
    try { fn(); $("error").textContent = ""; } catch (e) { $("error").textContent = e.message; }
    loop();
  }
  function resolveClaims(human) {
    const choices = {};
    for (const j of s.candidates) choices[j] = j === 0 ? human : E.decide(E.observation(s, j));
    clearTimeout(timer);
    act(() => E.resolve(s, choices));
  }
  function claim(action, tiles) { selected = null; chooser = null; resolveClaims(action ? { action, tiles } : { action: "pass" }); }
  function kong(tile) { selected = null; chooser = null; clearTimeout(timer); act(() => E.apply(s, 0, { action: "kong", tile })); }
  function discardSelected() {
    if (s.phase !== "discard" || s.turn !== 0 || selected === null) return;
    const tile = shown[selected];
    selected = null; chooser = null;
    act(() => E.discard(s, tile));
  }
  function next() { selected = null; chooser = null; act(() => E.start(s)); }
  function choose(kind) {
    const l = E.legal(s, 0);
    if (kind === "kong" && s.phase === "claim") return claim("kong");
    const options = kind === "kong" ? l.kong : l.chi;
    if (options.length === 1) return kind === "kong" ? kong(options[0]) : claim("chi", options[0]);
    chooser = { kind, options };
    render();
  }

  /* ---------- 弹层 ---------- */
  function openDialog(title, body, label, action, secondary) {
    dialogFocus = document.activeElement;
    $("dialog-title").textContent = title; $("dialog-body").textContent = body;
    $("dialog-primary").textContent = label; dialogAction = action;
    $("dialog-secondary").hidden = !secondary; $("dialog-secondary").textContent = secondary || "";
    $("dialog").hidden = false; $("dialog-primary").focus();
  }
  function closeDialog() {
    if ($("dialog").hidden) return;
    $("dialog").hidden = true; dialogAction = null;
    if (dialogFocus && dialogFocus.isConnected && visible) dialogFocus.focus({ preventScroll: true });
  }
  function showResult() {
    const r = s.result;
    if (!r) return;
    if (r.type === "liuju") return openDialog("流局", "牌墙摸完，无人胡牌。\n庄家连庄，点击「下一局」继续。", "下一局", next, "看牌桌");
    const title = r.winner === 0 ? (r.type === "zimo" ? "你自摸了！" : "你胡了！") : s.players[r.winner].name + (r.type === "zimo" ? " 自摸" : " 胡了");
    const signed = (v) => (v > 0 ? "+" : "") + v;
    const body = r.items.join(" · ") + "　" + r.fan + " 番\n" + s.players.map((p, i) => p.name + " " + signed(r.pays[i])).join("　") + "\n累计　" + s.players.map((p) => p.name + " " + signed(p.score)).join("　");
    openDialog(title, body, "下一局", next, "看牌桌");
  }

  /* ---------- 存档 ---------- */
  function save() {
    if (!storage) return;
    storage.set(KEY, { scores: s.players.map((p) => p.score), hands: s.hand, dealer: s.dealer, result: s.result });
  }
  function restore() {
    const saved = storage && storage.get(KEY);
    if (!saved || !Array.isArray(saved.scores) || saved.scores.length !== 4 || !saved.hands || !saved.result) return;
    s.players.forEach((p, i) => (p.score = Number(saved.scores[i]) || 0));
    s.hand = saved.hands; s.dealer = saved.dealer; s.result = saved.result; s.phase = "over";
    settledHand = s.hand;
  }

  $("hand").addEventListener("click", (e) => {
    const tile = e.target.closest(".mj-tile");
    if (!tile || !visible || s.phase !== "discard" || s.turn !== 0) return;
    const k = Number(tile.dataset.index);
    if (selected === k) return discardSelected();
    selected = k; chooser = null; render();
  });
  $("discard").onclick = discardSelected;
  $("zimo").onclick = () => { selected = null; clearTimeout(timer); act(() => E.apply(s, 0, { action: "hu" })); };
  $("kong").onclick = () => choose("kong");
  $("chi").onclick = () => choose("chi");
  $("pong").onclick = () => claim("pong");
  $("hu").onclick = () => claim("hu");
  $("pass").onclick = () => claim(null);
  $("next").onclick = next;
  $("reset").onclick = () => openDialog("重新开桌？", "四人累计分清零，重新从你坐庄开始。", "重新开桌", () => {
    s = E.create(); E.start(s); settledHand = 0; selected = null; chooser = null;
    if (storage) storage.remove(KEY);
    loop();
  }, "取消");
  $("dialog-primary").onclick = () => { const fn = dialogAction; closeDialog(); if (fn) fn(); };
  $("dialog-secondary").onclick = closeDialog;
  $("dialog").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); closeDialog(); return; }
    if (e.key !== "Tab" || $("dialog-secondary").hidden) { if (e.key === "Tab") e.preventDefault(); return; }
    e.preventDefault();
    (document.activeElement === $("dialog-primary") ? $("dialog-secondary") : $("dialog-primary")).focus();
  });
  $("home").onclick = () => navigate("lobby");
  $("rules").onclick = () => openDialog("中国麻将 · 玩法", RULES, "明白了", null);
  restore();
  return {
    open() {
      visible = true;
      if (s.phase === "idle") E.start(s);
      loop();
    },
    close() {
      visible = false; clearTimeout(timer); closeDialog(); chooser = null;
    },
  };
};
