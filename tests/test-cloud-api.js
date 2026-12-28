/**
 * tests/test-cloud-api.js —— 云端 API 全链路测试。
 *
 * 直接驱动 h5/functions/api/_lib/api.js 的 handler（EdgeOne 边缘函数与 serve.js 共用同一份），
 * 内存 KV 注入，覆盖：游客建档 → 升级正式账号 → 登录 → 档案同步 LWW → 排行榜 → 鉴权异常。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');

let api, tokenLib;

test.before(async () => {
  api = await import('../h5/functions/api/_lib/api.js');
  tokenLib = await import('../h5/functions/api/_lib/token.js');
});

/* ---------- 测试环境 ---------- */
function memKv() {
  const m = new Map();
  return {
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, String(v)); },
    delete: async (k) => { m.delete(k); },
    // 游标 = 上一页最后一个键名（真实 KV 的游标不透明，这里只保证「接着往后翻」）
    list: async ({ prefix, limit, cursor }) => {
      const names = [...m.keys()].filter(k => k.startsWith(prefix) && (!cursor || k > cursor)).sort();
      const keys = names.slice(0, limit).map(name => ({ name }));
      return { keys, list_complete: names.length <= limit, cursor: keys.at(-1)?.name };
    },
    _m: m
  };
}

function freshEnv() {
  return { KV: memKv(), AUTH_SECRET: 'test-secret' };
}

function mkReq(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  return new Request('http://localhost' + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function json(r) { return r.json(); }

/** 建游客并返回 {env, token, uid}。 */
async function mkGuest() {
  const env = freshEnv();
  return mkGuestIn(env);
}

/** 在指定 env 里建游客（同 env 多账号场景用）。 */
async function mkGuestIn(env) {
  const r = await api.handleGuest(mkReq('POST', '/api/auth/guest'), env);
  assert.strictEqual(r.status, 200);
  const { token, user } = await json(r);
  return { env, token, user };
}

/* ---------- 游客建档 ---------- */

test('游客建档：返回 token 与游客档案', async () => {
  const { env, token, user } = await mkGuest();
  assert.ok(user.uid.startsWith('u'));
  assert.ok(user.isGuest);
  assert.strictEqual(user.name, null);
  assert.ok(user.nick.startsWith('游客'));
  const uid = await tokenLib.verifyToken(env, token);
  assert.strictEqual(uid, user.uid);
});

/* ---------- 升级绑定 ---------- */

test('游客升级：bind 成功后 isGuest=false，登录索引生效', async () => {
  const { env, token, user } = await mkGuest();
  const r = await api.handleBind(mkReq('POST', '/api/auth/bind', { username: '老王', password: 'pass1234' }, token), env);
  assert.strictEqual(r.status, 200);
  const { user: u2 } = await json(r);
  assert.strictEqual(u2.isGuest, false);
  assert.strictEqual(u2.name, '老王');
  assert.strictEqual(u2.uid, user.uid); // uid 不变，战绩不丢
  assert.strictEqual(await env.KV.get('login:老王'), user.uid); // 中文用户名索引（原样键）
});

test('bind 重名被拒（409）；同名不同大小写视作同名', async () => {
  const env = freshEnv();
  const g1 = await mkGuestIn(env);
  assert.strictEqual((await api.handleBind(mkReq('POST', '/api/auth/bind', { username: 'OldWang', password: 'pass1234' }, g1.token), env)).status, 200);
  const g2 = await mkGuestIn(env); // 同一存储里的第二个游客
  const r2 = await api.handleBind(mkReq('POST', '/api/auth/bind', { username: 'oldwang', password: 'pass1234' }, g2.token), env);
  assert.strictEqual(r2.status, 409);
});

test('bind 参数校验：弱用户名/弱密码/两次不一致场景均 400', async () => {
  const { env, token } = await mkGuest();
  assert.strictEqual((await api.handleBind(mkReq('POST', '/api/auth/bind', { username: 'a', password: 'pass1234' }, token), env)).status, 400);
  assert.strictEqual((await api.handleBind(mkReq('POST', '/api/auth/bind', { username: 'goodname', password: '12' }, token), env)).status, 400);
});

test('bind 需登录态：伪造 token 401', async () => {
  const env = freshEnv();
  const r = await api.handleBind(mkReq('POST', '/api/auth/bind', { username: 'goodname', password: 'pass1234' }, 'x.y'), env);
  assert.strictEqual(r.status, 401);
});

/* ---------- 登录 ---------- */

test('登录：正确密码 200 且捎带云端档案；错误密码 401；不存在同文案', async () => {
  const { env, token } = await mkGuest();
  await api.handleBind(mkReq('POST', '/api/auth/bind', { username: 'Peter', password: 'pass1234' }, token), env);
  // 先推一份档案，登录应捎带返回
  await api.handleSyncPut(mkReq('PUT', '/api/sync', { save: { updatedAt: Date.now(), data: { 'tractor:stats': '"[]"' } } }, token), env);
  const ok = await api.handleLogin(mkReq('POST', '/api/auth/login', { username: 'peter', password: 'pass1234' }), env);
  assert.strictEqual(ok.status, 200);
  const { token: t2, user, save } = await json(ok);
  assert.strictEqual(user.name, 'Peter'); // 大小写保留展示
  assert.ok(save && save.data['tractor:stats']); // 档案捎带
  assert.strictEqual(await tokenLib.verifyToken(env, t2), user.uid);
  const bad = await api.handleLogin(mkReq('POST', '/api/auth/login', { username: 'peter', password: 'wrong!!!' }), env);
  assert.strictEqual(bad.status, 401);
  assert.strictEqual((await json(bad)).error, '用户名或密码错误');
  const none = await api.handleLogin(mkReq('POST', '/api/auth/login', { username: 'nobody', password: 'pass1234' }), env);
  assert.strictEqual(none.status, 401);
  assert.strictEqual((await json(none)).error, '用户名或密码错误'); // 不暴露账号存在性
});

/* ---------- 档案同步 LWW ---------- */

test('sync 往返：PUT 后 GET 拿回原样数据；老时间戳不覆盖新档案', async () => {
  const { env, token } = await mkGuest();
  const t1 = 1700000000000;
  const put1 = await api.handleSyncPut(mkReq('PUT', '/api/sync', { save: { updatedAt: t1, data: { 'tractor:stats': '"[1]"', 'tractor:settings': '"{\"sound\":true}"' } } }, token), env);
  assert.strictEqual((await json(put1)).kept, 'client');
  const got = await api.handleSyncGet(mkReq('GET', '/api/sync', undefined, token), env);
  const { save } = await json(got);
  assert.strictEqual(save.updatedAt, t1);
  assert.strictEqual(save.data['tractor:stats'], '"[1]"'); // 原始字符串保真
  // 更老的数据推送：服务端保留新档案
  const put2 = await api.handleSyncPut(mkReq('PUT', '/api/sync', { save: { updatedAt: t1 - 9999, data: { 'tractor:stats': '"[old]"' } } }, token), env);
  assert.strictEqual((await json(put2)).kept, 'server');
  const got2 = await api.handleSyncGet(mkReq('GET', '/api/sync', undefined, token), env);
  assert.strictEqual((await json(got2)).save.data['tractor:stats'], '"[1]"');
});

test('sync 防脏：未来时间戳 400；超大档案 413；无登录态 401', async () => {
  const { env, token } = await mkGuest();
  assert.strictEqual((await api.handleSyncPut(mkReq('PUT', '/api/sync', { save: { updatedAt: Date.now() + 999999, data: {} } }, token), env)).status, 400);
  const big = { save: { updatedAt: Date.now(), data: { blob: 'x'.repeat(210 * 1024) } } };
  assert.strictEqual((await api.handleSyncPut(mkReq('PUT', '/api/sync', big, token), env)).status, 413);
  assert.strictEqual((await api.handleSyncPut(mkReq('PUT', '/api/sync', { save: { updatedAt: Date.now(), data: {} } }, 'bad.token'), env)).status, 401);
});

test('token 篡改：改一个字符即 401', async () => {
  const { env, token } = await mkGuest();
  const evil = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa');
  const r = await api.handleSyncGet(mkReq('GET', '/api/sync', undefined, evil), env);
  assert.strictEqual(r.status, 401);
});

/* ---------- 排行榜 ---------- */

test('排行榜（满分庄家榜）：没满分坐庄不上榜；按次数排序；同 uid 整行替换', async () => {
  const env = freshEnv();
  const g1 = await mkGuestIn(env); // 打了 100 局但从未满分坐庄
  await api.handleSyncPut(mkReq('PUT', '/api/sync', { save: { updatedAt: Date.now(), data: {} }, lb: { rounds: 100, wins: 90, losses: 10, maxBids: 0 } }, g1.token), env);
  let lb = await json(await api.handleLeaderboard(mkReq('GET', '/api/leaderboard'), env));
  assert.strictEqual(lb.list.length, 0); // maxBids=0 不上榜

  const g2 = await mkGuestIn(env); // 满分 2 次
  await api.handleSyncPut(mkReq('PUT', '/api/sync', { save: { updatedAt: Date.now(), data: {} }, lb: { rounds: 30, wins: 15, losses: 15, maxBids: 2 } }, g2.token), env);
  const g3 = await mkGuestIn(env); // 满分 5 次
  await api.handleSyncPut(mkReq('PUT', '/api/sync', { save: { updatedAt: Date.now(), data: {} }, lb: { rounds: 10, wins: 3, losses: 7, maxBids: 5 } }, g3.token), env);
  lb = await json(await api.handleLeaderboard(mkReq('GET', '/api/leaderboard'), env));
  assert.strictEqual(lb.list.length, 2);
  assert.strictEqual(lb.list[0].maxBids, 5); // 满分多者居首（局数少也算）
  assert.strictEqual(lb.list[1].maxBids, 2);

  // 同 uid 再推：整行替换而不是重复插入
  await api.handleSyncPut(mkReq('PUT', '/api/sync', { save: { updatedAt: Date.now(), data: {} }, lb: { rounds: 40, wins: 20, losses: 20, maxBids: 7 } }, g2.token), env);
  lb = await json(await api.handleLeaderboard(mkReq('GET', '/api/leaderboard'), env));
  assert.strictEqual(lb.list.length, 2);
  assert.strictEqual(lb.list[0].maxBids, 7);
  assert.strictEqual(lb.list[0].rounds, 40);
});

/* ---------- 小程序登录占位 ---------- */

test('旧设备上传6次不能把已保存的7次满分成绩和榜单改回6次', async () => {
  const { env, token, user } = await mkGuest();
  const t = Date.now();
  const put = async (at, n, extra) => json(await api.handleSyncPut(mkReq('PUT', '/api/sync', {
    save: { updatedAt: at, data: { 'tractor:maxBids': String(n), marker: extra } },
    lb: { maxBids: n, rounds: 200 }
  }, token), env));
  await put(t, 7, 'new');
  const older = await put(t - 1000, 6, 'old');
  assert.strictEqual(older.kept, 'server');
  assert.strictEqual(older.maxBids, 7);
  let board = await json(await api.handleLeaderboard(mkReq('GET', '/api/leaderboard'), env));
  assert.strictEqual(board.list[0].maxBids, 7);
  const later = await put(t + 1000, 6, 'new-settings');
  assert.strictEqual(later.maxBids, 7);
  const save = JSON.parse(await env.KV.get('save:' + user.uid));
  assert.strictEqual(save.data['tractor:maxBids'], '7');
  assert.strictEqual(save.data.marker, 'new-settings', '其他档案字段仍遵循正常的时间戳合并');
});

test('较旧档案带来新增满分时，只合并累计次数，保留服务端较新的其他数据', async () => {
  const { env, token, user } = await mkGuest();
  const t = Date.now();
  await api.handleSyncPut(mkReq('PUT', '/api/sync', {
    save: { updatedAt: t, data: { 'tractor:maxBids': '6', marker: 'latest' } }, lb: { maxBids: 6, rounds: 200 }
  }, token), env);
  const result = await json(await api.handleSyncPut(mkReq('PUT', '/api/sync', {
    save: { updatedAt: t - 1000, data: { 'tractor:maxBids': '7', marker: 'stale' } }, lb: { maxBids: 7, rounds: 199 }
  }, token), env));
  assert.strictEqual(result.kept, 'server');
  assert.strictEqual(result.maxBids, 7);
  const save = JSON.parse(await env.KV.get('save:' + user.uid));
  assert.strictEqual(save.data['tractor:maxBids'], '7');
  assert.strictEqual(save.data.marker, 'latest');
  assert.strictEqual(save.updatedAt, t);
});

test('排行榜已有的较高计数也参与恢复，不因设备档案落后而丢失', async () => {
  const { env, token, user } = await mkGuest();
  await env.KV.put('lb:global', JSON.stringify([{ uid: user.uid, nick: user.nick, maxBids: 8, rounds: 200 }]));
  const result = await json(await api.handleSyncPut(mkReq('PUT', '/api/sync', {
    save: { updatedAt: Date.now(), data: { 'tractor:maxBids': '6' } }, lb: { maxBids: 6, rounds: 200 }
  }, token), env));
  assert.strictEqual(result.maxBids, 8);
  assert.strictEqual(JSON.parse(await env.KV.get('save:' + user.uid)).data['tractor:maxBids'], '8');
});

test('刚上传后立即看榜不重复写相同存档和榜单，避免KV单键写入频率限制', async () => {
  const { env, token } = await mkGuest();
  const writes = new Set(), put = env.KV.put;
  env.KV.put = async (key, value) => {
    assert.ok(!writes.has(key), '同一份同步不能再次重写 ' + key);
    writes.add(key);
    await put(key, value);
  };
  const body = { save: { updatedAt: Date.now(), data: { 'tractor:maxBids': '7' } }, lb: { maxBids: 7, rounds: 200 } };
  for (let i = 0; i < 2; i++) {
    const r = await api.handleSyncPut(mkReq('PUT', '/api/sync', body, token), env);
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await json(r)).leaderboardRow.maxBids, 7);
  }
  const board = await api.handleLeaderboard(mkReq('GET', '/api/leaderboard'), env);
  assert.strictEqual(board.headers.get('Cache-Control'), 'no-store');
});

test('wx 登录未配置时返回 501（占位可用）', async () => {
  const env = freshEnv();
  const r = await api.handleWx(mkReq('POST', '/api/auth/wx', { code: 'x' }), env);
  assert.strictEqual(r.status, 501);
});

/* ---------- dispatch 路由层 ---------- */

test('dispatch：OPTIONS 预检 2xx 放行（跨域 POST 必需）；未知路径 404', async () => {
  const env = freshEnv();
  const pre = await api.dispatch(mkReq('OPTIONS', '/api/auth/login'), env);
  assert.ok([200, 204].includes(pre.status), '预检必须 2xx，否则浏览器跨域请求全挂');
  assert.strictEqual(pre.headers.get('Access-Control-Allow-Origin'), '*');
  const miss = await api.dispatch(mkReq('GET', '/api/nope'), env);
  assert.strictEqual(miss.status, 404);
});

test('云牌谱按账号隔离，重试不重复，复盘链接只读且可撤销', async () => {
  const { env, token } = await mkGuest();
  const other = await mkGuestIn(env);
  env.KV.list = async ({ prefix, limit, cursor }) => {
    const names = [...env.KV._m.keys()].filter(k => k.startsWith(prefix) && (!cursor || k > cursor)).sort();
    const keys = names.slice(0, limit).map(name => ({ name }));
    return { keys, list_complete: names.length <= limit, cursor: keys.at(-1)?.name };
  };
  const call = (method, auth, body) => api.dispatch(mkReq(method, '/api/replays', body, auth), env);
  const round = { id: 'test-round', version: 1, initial: { config: { gameMode: 'san_da_yi' }, players: [{},{},{},{}] }, actions: [] };
  assert.equal((await call('PUT', null, round)).status, 401);
  assert.equal((await call('PUT', token, { ...round, id: '../invalid' })).status, 400);
  assert.equal((await call('PUT', token, { ...round, extra: 'x'.repeat(262145) })).status, 413);
  for (let i = 0; i < 11; i++) assert.equal((await call('PUT', token, { ...round, id: 'game-' + i })).status, 200);
  await call('PUT', token, { ...round, id: 'game-0' });
  await call('PUT', other.token, round);
  const { url } = await (await call('POST', token)).json();
  const read = u => api.dispatch(new Request(u), env);
  assert.equal((await read('http://localhost/api/replays')).status, 403);
  const page1 = await (await read(url)).json(), page2 = await (await read(page1.next)).json();
  assert.equal(page2.next, null);
  const ids = [...page1.rounds, ...page2.rounds].map(r => r.id);
  assert.equal(ids.length, 11); assert.equal(new Set(ids).size, 11); assert.ok(!ids.includes(round.id));
  assert.equal((await api.dispatch(new Request(url, { method: 'DELETE' }), env)).status, 401);
  await call('DELETE', token);
  assert.equal((await read(url)).status, 403);
});

test('按名公开全部现有与新增牌局，匿名可发现；撤回和分页都按账号隔离', async () => {
  const { env, token, user } = await mkGuest();
  const other = await mkGuestIn(env);
  env.KV.list = async ({ prefix, limit, cursor }) => {
    const names = [...env.KV._m.keys()].filter(k => k.startsWith(prefix) && (!cursor || k > cursor)).sort();
    const keys = names.slice(0, limit).map(name => ({ name }));
    return { keys, list_complete: names.length <= limit, cursor: keys.at(-1)?.name };
  };
  const bind = (auth, username) => api.handleBind(mkReq('POST', '/api/auth/bind', { username, password: 'test-pass' }, auth), env);
  await bind(token, '华哥'); await bind(other.token, '其他账号');
  const path = '/api/replays';
  const read = query => api.dispatch(mkReq('GET', path + query), env);
  const manage = (method, auth) => api.dispatch(mkReq(method, path + '?visibility=1&name=华哥', undefined, auth), env);
  for (let i = 0; i < 11; i++) await env.KV.put('replay:' + user.uid + ':game-' + i, JSON.stringify({ id: i }));
  await env.KV.put('replay:' + other.user.uid + ':other', '{"id":"other"}');
  assert.equal((await manage('PUT')).status, 401);
  await manage('PUT', other.token);
  assert.equal((await read('?name=华哥')).status, 404);
  await manage('PUT', token);
  await env.KV.put('replay:' + user.uid + ':new', '{"id":"new"}');
  assert.deepEqual(new Set((await (await read('?accounts=1')).json()).names), new Set(['华哥','其他账号']));
  const first = await (await read('?name=华哥')).json();
  const second = await (await api.dispatch(new Request(first.next), env)).json();
  const ids = [...first.rounds, ...second.rounds].map(r => r.id);
  assert.equal(ids.length, 12); assert.ok(ids.includes('new')); assert.ok(!ids.includes('other'));
  await manage('DELETE', token);
  assert.equal((await read('?name=华哥')).status, 404);
  assert.equal((await api.dispatch(new Request(first.next), env)).status, 404);
  assert.deepEqual((await (await read('?accounts=1')).json()).names, ['其他账号']);
  assert.ok(await env.KV.get('replay:' + user.uid + ':new'));
});

/* ---------- 战绩积分规则升级（rewards.js） ---------- */

const statsLib = require('../miniprogram/services/stats.js');
const fs = require('node:fs');
const path = require('node:path');

/** 第 1 版规则留下的记录：±1/±2，没存叫分。 */
function v1Record(settleId, myTeamWon, attackPoints) {
  return { settleId, roundNo: 1, myTeamWon, rewardPoints: myTeamWon ? 1 : -1, rewardMultiplier: 1, rewardTotal: 0, passedA: false, attackPoints, tricksCount: 16 };
}
/** 一份打完的牌谱原文：局号/种子在开头的 initial 里，结算在文末。 */
function replayRaw(seed, roundNo, dealerIdx, contractScore, dealerPoints) {
  return JSON.stringify({ version: 1, id: 'g' + seed + '-' + roundNo, startedAt: 1, fromDeal: true,
    initial: { schemaVersion: 1, config: { gameMode: 'san_da_yi' }, roundNo, players: [{ isHuman: true, name: '我' }], seed },
    actions: [{ type: 'PLAY', playerIdx: 0, played: [1, 2] }],
    phase: 'SCORING', settlement: { mode: 'san_da_yi', dealerIdx, contractScore, dealerPoints, attackerPoints: 200 - dealerPoints,
      winnerTeam: dealerPoints >= contractScore ? 'dealer' : 'attackers' } });
}
const decodeStats = (raw) => JSON.parse(JSON.parse(raw)); // H5 存的是数组的 JSON 再 stringify 一层
const putStats = (env, token, stats, at = Date.now(), extra) => api.handleSyncPut(mkReq('PUT', '/api/sync', {
  save: { updatedAt: at, data: Object.assign({ 'tractor:stats': JSON.stringify(JSON.stringify(stats)) }, extra) }
}, token), env);

test('后端用的积分规则是 miniprogram/services/stats.js 的原样副本（build:h5 会重新拷贝）', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(read('h5/functions/api/_lib/stats.js'), read('miniprogram/services/stats.js'),
    '两份不一致：跑一次 npm run build:h5（或 node tools/build-h5.js）再提交');
});

test('老规则战绩上云即换算：保住 H5 双重字符串格式，其他键不动，换算结果回传客户端', async () => {
  const { env, token, user } = await mkGuest();
  const records = [Object.assign(v1Record('1:1', true, 60), { rewardTotal: 1 }), v1Record('1:2', false, 150)];
  const at = 1700000000000;
  const first = await json(await putStats(env, token, records, at, { 'tractor:settings': '"{}"' }));
  const stored = JSON.parse(await env.KV.get('save:' + user.uid));
  assert.equal(stored.updatedAt, at);
  assert.equal(stored.data['tractor:settings'], '"{}"');
  assert.deepEqual(stored.scan, { cursor: null, done: true }, '没有牌谱：翻一遍就完');
  const expected = statsLib.migrateRewardRecords(records).records;
  const actual = decodeStats(stored.data['tractor:stats']);
  assert.deepEqual(actual, expected);
  assert.deepEqual([actual[0].rewardRule, actual[0].rewardBasis, actual[0].rewardPointsV1], [2, 'start-bid', 1],
    '没牌谱的老局按缺省口径（起叫 90）估，原积分留在 rewardPointsV1');
  assert.equal(typeof JSON.parse(stored.data['tractor:stats']), 'string');
  assert.equal(first.stats, stored.data['tractor:stats'], '与客户端送来的不同才回传');
  assert.equal(first.scanPending, undefined);
  // 客户端把回传的战绩再送上来：字节不变，不再回传
  const again = await json(await api.handleSyncPut(mkReq('PUT', '/api/sync', {
    save: { updatedAt: at + 1, data: { 'tractor:stats': first.stats } } }, token), env));
  assert.equal(again.stats, undefined);
  assert.equal(decodeStats((await json(await api.handleSyncGet(mkReq('GET', '/api/sync', undefined, token), env))).save.data['tractor:stats']).length, 2);
});

test('认不出的战绩内容原样保存，不回传', async () => {
  const { env, token, user } = await mkGuest();
  for (const raw of ['"[1]"', 'not json', '[{"x":1}]', '42']) {
    const r = await json(await putStats(env, token, null, Date.now(), { 'tractor:stats': raw }));
    assert.equal(r.stats, undefined);
    assert.equal(JSON.parse(await env.KV.get('save:' + user.uid)).data['tractor:stats'], raw);
  }
});

test('牌谱分批找回叫分：每批 30 份，scanPending 让客户端接着同步；翻完后不再列牌谱', async () => {
  const { env, token, user } = await mkGuest();
  for (let i = 0; i < 45; i++) await env.KV.put('replay:' + user.uid + ':g' + String(i).padStart(3, '0'), replayRaw(1000 + i, 1, 0, 90, 110));
  await env.KV.put('replay:' + user.uid + ':zzz-unfinished', replayRaw(2000, 1, 0, 90, 110).replace(/"settlement":\{.*\}\}$/, '"settlement":null}'));
  await env.KV.put('replay:other-user:g000', replayRaw(1044, 1, 0, 90, 110)); // 别人的牌谱不碰
  const records = [v1Record('1000:1', true, 90), v1Record('1044:1', true, 90), v1Record('9999:1', true, 90)];
  const listed = [];
  const list = env.KV.list;
  env.KV.list = async (opts) => { listed.push(opts); return list(opts); };

  const first = await json(await putStats(env, token, records));
  assert.equal(first.scanPending, true);
  let save = JSON.parse(await env.KV.get('save:' + user.uid));
  assert.equal(save.scan.done, false);
  assert.equal(save.scan.cursor, 'replay:' + user.uid + ':g029');
  let rows = decodeStats(save.data['tractor:stats']);
  assert.deepEqual([rows[0].rewardPoints, rows[0].rewardBasis, rows[0].contractScore], [30, 'replay', 90], '第一批翻到 1000:1：坐庄叫 90 拿 110 → +10 + 20');
  assert.equal(rows[1].rewardBasis, 'start-bid', '1044:1 在第二批，这一轮先按缺省口径估');
  assert.equal(rows[0].rewardTotal, 30, '累计余额从这条起按新积分重排');

  const second = await json(await putStats(env, token, records));
  assert.equal(second.scanPending, undefined);
  save = JSON.parse(await env.KV.get('save:' + user.uid));
  assert.deepEqual(save.scan, { cursor: null, done: true });
  rows = decodeStats(save.data['tractor:stats']);
  assert.deepEqual([rows[1].rewardPoints, rows[1].rewardBasis], [30, 'replay']);
  assert.deepEqual([rows[2].rewardPoints, rows[2].rewardBasis], [30, 'start-bid'], '没有牌谱的局保持缺省口径的估值');
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map(o => o.cursor), [undefined, 'replay:' + user.uid + ':g029']);

  const third = await json(await putStats(env, token, records));
  assert.equal(listed.length, 2, '翻完以后不再列牌谱');
  assert.equal(third.scanPending, undefined);
  assert.equal(third.stats, second.stats, '同一份老记录每次换算结果相同');
  const got = await json(await api.handleSyncGet(mkReq('GET', '/api/sync', undefined, token), env));
  assert.equal(got.scanPending, false);
  assert.equal(got.save.scan.done, true);
});

test('GET 也会翻一批牌谱并把换算结果写回；换算出错不影响档案收发', async () => {
  const { env, token, user } = await mkGuest();
  for (let i = 0; i < 35; i++) await env.KV.put('replay:' + user.uid + ':g' + String(i).padStart(3, '0'), replayRaw(1000 + i, 1, 1, 100, 60));
  await putStats(env, token, [v1Record('1034:1', true, 140)], 1700000000000, { marker: 'x' });
  // 上面这一次 PUT 已翻第一批（30 份）；GET 翻第二批并写回
  let got = await json(await api.handleSyncGet(mkReq('GET', '/api/sync', undefined, token), env));
  assert.equal(got.scanPending, false);
  const rows = decodeStats(JSON.parse(await env.KV.get('save:' + user.uid)).data['tractor:stats']);
  assert.deepEqual([rows[0].rewardPoints, rows[0].rewardBasis, rows[0].dealerIdx], [50, 'replay', 1], '庄家（1 号位）叫 100 拿 60 垮庄 −50，我是闲家 +50');
  assert.equal(JSON.parse(await env.KV.get('save:' + user.uid)).data.marker, 'x');

  const broken = await mkGuest();
  broken.env.KV.list = async () => { throw new Error('KV list 不可用'); };
  const r = await putStats(broken.env, broken.token, [v1Record('1:1', true, 60)]);
  assert.equal(r.status, 200);
  assert.equal((await json(r)).kept, 'client');
  assert.ok(await broken.env.KV.get('save:' + broken.user.uid));
});

test('旧客户端重传没叫分的旧记录时，服务端已从牌谱补过的精确值不丢', async () => {
  const { env, token, user } = await mkGuest();
  await env.KV.put('replay:' + user.uid + ':g1', replayRaw(5, 2, 0, 90, 110));
  const records = [v1Record('5:2', true, 90)];
  const at = 1700000000000;
  await putStats(env, token, records, at);
  // 旧版页面（还在用 ±1/±2）又打了一局后整体重传：老记录没有叫分字段
  const stale = records.concat([v1Record('5:3', false, 30)]);
  const r = await json(await putStats(env, token, stale, at + 1000));
  assert.equal(r.kept, 'client');
  const rows = decodeStats(r.stats);
  assert.deepEqual([rows[0].rewardPoints, rows[0].rewardBasis], [30, 'replay']);
  // 第二局我方负、闲家 30 分 → 庄家 170 成庄 → 我是闲家：−(10 + 80)
  assert.deepEqual([rows[1].rewardPoints, rows[1].rewardBasis, rows[1].rewardTotal], [-90, 'start-bid', -60]);
  assert.deepEqual(decodeStats(JSON.parse(await env.KV.get('save:' + user.uid)).data['tractor:stats']), rows);
});
