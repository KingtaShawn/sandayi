'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const KEY = 'mahjong:table:v1';
function mount() {
  const filename = path.resolve(__dirname, '../miniprogram/pages/mahjong/mahjong.js'), load = createRequire(filename);
  let page, modal, nextTimer = 0; const timers = new Map(), values = new Map(), navigated = [];
  const storage = { get: (k) => (values.has(k) ? JSON.parse(values.get(k)) : null), set: (k, v) => values.set(k, JSON.stringify(v)), remove: (k) => values.delete(k) };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page: (p) => { page = p; }, require: (id) => (id.includes('storage/adapter') ? storage : load(id)),
    setTimeout: (fn) => { timers.set(++nextTimer, fn); return nextTimer; }, clearTimeout: (id) => timers.delete(id),
    wx: { showModal: (options) => { modal = options; }, navigateBack() { navigated.push(true); } }
  });
  page.setData = (patch) => Object.assign(page.data, patch);
  page.onLoad(); page.onShow();
  return { page, timers, storage, navigated, modal: () => modal, confirm(value) { modal.success({ confirm: value }); },
    run() { const pending = [...timers.values()]; timers.clear(); pending.forEach((fn) => fn()); },
    close() { page.onUnload(); assert.equal(timers.size, 0); } };
}
const needsHuman = (page) => page.data.btn.myTurn || !page.data.btn.passHidden || !page.data.btn.nextHidden;
function untilHuman(t) {
  for (let i = 0; i < 3000 && !needsHuman(t.page) && !t.modal(); i++) t.run();
  assert.ok(needsHuman(t.page) || t.modal(), '没有轮到玩家');
}
const tap = (index) => ({ currentTarget: { dataset: { index: String(index) } } });

test('小程序：路由、页面 JSON 和模板事件完整，大厅入口指向麻将', () => {
  const app = require('../miniprogram/app.json');
  assert.ok(app.pages.includes('pages/mahjong/mahjong'));
  const json = require('../miniprogram/pages/mahjong/mahjong.json');
  assert.equal(json.pageOrientation, 'landscape');
  assert.equal(json.navigationStyle, 'custom');
  assert.ok(json.usingComponents);
  const lobby = fs.readFileSync(path.resolve(__dirname, '../miniprogram/pages/lobby/lobby.wxml'), 'utf8');
  assert.match(lobby, /bindtap="onMahjong"[^>]*>[^<]*<text class="icon"[^>]*>[^<]*<\/text><text class="name">中国麻将</);
  const t = mount();
  try {
    const template = fs.readFileSync(path.resolve(__dirname, '../miniprogram/pages/mahjong/mahjong.wxml'), 'utf8');
    const handlers = new Set(Array.from(template.matchAll(/bindtap="([^"]+)"/g), (m) => m[1]));
    for (const h of handlers) assert.equal(typeof t.page[h], 'function', h);
    assert.match(fs.readFileSync(path.resolve(__dirname, '../miniprogram/pages/lobby/lobby.js'), 'utf8'), /onMahjong\(\) \{ wx\.navigateTo\(\{ url: '\/pages\/mahjong\/mahjong' \}\); \}/);
    // 牌面：34 张传统图案转成 base64 图片放在页面数据里给一次；模板里每处出牌的地方都把 faces 传进去，图片盖在数字上
    const faces = t.page.data.faces;
    assert.equal(faces.length, 34);
    assert.ok(faces.every((f) => f.startsWith('data:image/svg+xml;base64,')));
    assert.ok(Buffer.from(faces[0].split(',')[1], 'base64').toString('utf8').includes('>萬<'), '万子牌面解码回来是繁体「萬」的 SVG');
    const uses = Array.from(template.matchAll(/<template is="mj-(?:tile|meld|backs)" data="([^"]*)"/g), (m) => m[1]);
    assert.equal(uses.length, 14, '牌河 4 + 副露 4 + 牌背 3 + 选择面板 1 + 模板内 2');
    assert.ok(uses.every((d) => d.includes('faces: faces')), '每处都把 faces 传进模板');
    assert.match(template, /<image wx:if="\{\{faces\[t\]\}\}" class="face" src="\{\{faces\[t\]\}\}" mode="aspectFit"/);
    assert.match(template, /<image wx:if="\{\{faces\[tv\.t\]\}\}" class="face" src="\{\{faces\[tv\.t\]\}\}" mode="aspectFit"/);
    assert.match(fs.readFileSync(path.resolve(__dirname, '../miniprogram/pages/mahjong/mahjong.wxss'), 'utf8'), /\.mj-tile \.face \{ position: absolute;/);
  } finally { t.close(); }
});

test('小程序：你坐庄先摸 14 张，三家 AI 按上家左/对家上/下家右入座，点牌打出后 AI 接着走', () => {
  const t = mount(), g = t.page;
  try {
    assert.equal(g.data.hand.length, 14);
    assert.ok(g.data.hand.every((tv) => !tv.cls.includes('idle') && tv.label), '轮到玩家时手牌可点');
    assert.equal(g.data.btn.myTurn, true);
    // 四方入座：上家马老五在左、对家慢而稳在上、下家杀血佬在右，我在下方
    assert.deepEqual([g.data.left.name, g.data.top.name, g.data.right.name], ['马老五', '慢而稳', '杀血佬']);
    assert.deepEqual([g.data.left.wind, g.data.top.wind, g.data.right.wind], ['北', '西', '南']);
    assert.deepEqual([g.data.left.vertical, g.data.top.vertical, g.data.right.vertical], [true, false, true], '上/下家的牌背竖摞、副露转 90°');
    assert.ok([g.data.left, g.data.top, g.data.right].every((s) => s.backCount === 13 && s.backs === null));
    assert.equal(g.data.me.name, '你');
    assert.equal(g.data.me.dealer, true);
    assert.match(fs.readFileSync(path.resolve(__dirname, '../miniprogram/pages/mahjong/mahjong.wxml'), 'utf8'), /seat--left[\s\S]*?data="\{\{\.\.\.left\}\}"[\s\S]*seat--right[\s\S]*?data="\{\{\.\.\.right\}\}"/);
    assert.match(g.data.round, /^第 1 局 · 你 坐庄 · 你是东风$/);
    assert.equal(g.data.wall, '余牌 83');
    assert.equal(g.data.btn.discardDisabled, true, '没选牌不能打出');
    g.onTileTap(tap(3));
    assert.ok(g.data.hand[3].cls.includes('selected'));
    assert.equal(g.data.btn.discardDisabled, false);
    g.onDiscard();
    assert.equal(g.data.pools[0].length, 1);
    assert.equal(g.data.hand.length, 13);
    assert.ok(g.data.hand.every((tv) => tv.cls.includes('idle')), '不是自己的回合手牌变灰');
    assert.equal(g.data.btn.myTurn, false);
    assert.equal(t.timers.size, 1, 'AI 摸牌已排定');
    untilHuman(t);
    assert.ok(g.data.log.length >= 2, 'AI 已经打过牌');
    assert.ok(g.data.pools.slice(1).some((p) => p.length > 0));
  } finally { t.close(); }
});

test('小程序：完整一局到结算弹窗，下一局、玩法说明、重新开桌清存档，隐藏时清定时器', () => {
  const t = mount(), g = t.page;
  try {
    for (let guard = 0; guard < 300 && !t.modal(); guard++) {
      untilHuman(t);
      if (t.modal()) break;
      if (!g.data.btn.passHidden) g.onPass();
      else if (!g.data.btn.discardHidden) { g.onTileTap(tap(0)); g.onDiscard(); }
      else break;
    }
    assert.ok(t.modal(), '一局结束应弹出结算');
    assert.match(t.modal().title, /胡了|自摸|流局/);
    assert.equal(t.modal().confirmText, '下一局');
    const saved = t.storage.get(KEY);
    assert.equal(saved.hands, 1);
    assert.equal(saved.scores.reduce((a, b) => a + b, 0), 0);
    assert.equal(g.data.btn.nextDisabled, false, '「下一局」可点');
    t.confirm(false);
    assert.match(g.data.round, /^第 1 局/, '看牌桌不开下一局');
    g.onNext();
    assert.match(g.data.round, /^第 2 局/);
    g.onRules();
    assert.match(t.modal().content, /番型：平胡 1/);
    assert.equal(t.modal().showCancel, false);
    g.onReset(); t.confirm(false);
    assert.ok(t.storage.get(KEY), '取消后存档保留');
    g.onHide();
    assert.equal(t.timers.size, 0, '隐藏时清定时器');
    const before = JSON.stringify(g.data.hand);
    t.run();
    assert.equal(JSON.stringify(g.data.hand), before, '隐藏后 AI 不走牌');
    g.onShow();
    g.onReset(); t.confirm(true);
    assert.equal(t.storage.get(KEY), null, '重新开桌清存档');
    assert.match(g.data.round, /^第 1 局/);
    assert.equal(g.data.hand.length, 14);
    g.back();
    assert.equal(t.navigated.length, 1);
  } finally { t.close(); }
});
