/**
 * functions/api/_lib/api.js —— 全部 API handler（框架无关：入参 Request + env，出参 Response）。
 *
 * EdgeOne 边缘函数入口（functions/api/**）与本地 serve.js 共用这一份逻辑，
 * 路由表见底部 ROUTES——两边各写一行转发即可，逻辑永不分叉。
 *
 * 端点一览：
 *   POST /api/auth/guest      建游客账号（无感登录）
 *   POST /api/auth/login      用户名+密码登录（捎带云端档案，省一次往返）
 *   POST /api/auth/bind       游客升级为正式账号（uid 不变，战绩不丢）
 *   POST /api/auth/wx         预留：小程序 code 换 openid 登录（需 AppSecret，未配置返回 501）
 *   GET  /api/sync            拉云端档案（老战绩顺手换到现行积分规则，见 rewards.js）
 *   PUT  /api/sync            推云端档案（last-write-wins）+ 顺带合并排行榜；换算过的战绩回传客户端
 *   GET  /api/leaderboard     排行榜 top100
 */

'use strict';

import { jsonResp, errResp, readJson, getBearer, corsPreflight } from './http.js';
import { signToken, verifyToken, newUid, randDigits4 } from './token.js';
import { kvOf } from './runtime.js';
import { handleReplays } from './replays.js';
import { migrateSave } from './rewards.js';
import Users from './users.js';

/** 云端档案体积上限（KV 单值限 1MB，这里给同步留个远小于它的护栏）。 */
const SAVE_MAX_BYTES = 200 * 1024;
/** 排行榜保留行数。 */
const LB_SIZE = 100;
const MAX_BIDS_KEY = 'tractor:maxBids';
/** 战绩记录键：后端只对这一个键破例解析，为了把老记录换到现行积分规则（rewards.js）。 */
const STATS_KEY = 'tractor:stats';

function countOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

async function readLeaderboard(kv) {
  const raw = await kv.get('lb:global');
  try {
    const list = JSON.parse(raw || '[]');
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}

/**
 * 排行榜合并（满分庄家榜）：累计次数取较大值，更新昵称后重新排序。
 * 满分坐庄 = 我坐庄独揽全部 200 分（客户端判 dealerPoints ≥ 200）；计数来自客户端单机局，
 * 天然可刷，休闲榜不做反作弊。
 */
async function updateLeaderboard(kv, uid, nick, lb, list) {
  if (!lb || typeof lb !== 'object') return;
  const i = list.findIndex((r) => r && r.uid === uid);
  const previous = i >= 0 ? list[i] : null;
  const maxBids = Math.max(countOf(lb.maxBids), countOf(previous && previous.maxBids));
  if (maxBids < 1) return; // 没满分坐庄过不上榜
  const rounds = Math.max(countOf(lb.rounds), countOf(previous && previous.rounds));
  // 普通设置同步不反复重写全局榜，减少同一KV键的写入冲突。
  if (previous && previous.nick === nick && previous.maxBids === maxBids && previous.rounds === rounds) return;
  const row = { uid, nick, maxBids, rounds, updatedAt: Date.now() };
  if (i >= 0) list[i] = row; else list.push(row);
  list.sort((a, b) => (b.maxBids - a.maxBids) || (b.rounds - a.rounds));
  await kv.put('lb:global', JSON.stringify(list.slice(0, LB_SIZE)));
}

/* ---------- auth ---------- */

/** POST /api/auth/guest {nick?} */
export async function handleGuest(request, env) {
  const body = (request.method === 'POST') ? (await readJson(request) || {}) : {};
  const nick = (typeof body.nick === 'string' && body.nick.trim()) ? body.nick.trim().slice(0, 16) : '游客' + randDigits4();
  const user = { uid: newUid(), nick, created: Date.now(), wxOpenid: null };
  await Users.putUser(env, user);
  return jsonResp({ token: await signToken(env, user.uid), user: Users.publicUser(user) });
}

/** POST /api/auth/login {username, password} */
export async function handleLogin(request, env) {
  const body = await readJson(request);
  if (!body || Users.validateName(body.username) || Users.validatePass(body.password)) {
    return errResp(400, '用户名或密码格式不对');
  }
  const uid = await Users.getUidByName(env, body.username);
  // 用户不存在与密码错误同文案，不暴露账号是否注册过
  if (!uid) return errResp(401, '用户名或密码错误');
  const user = await Users.getUser(env, uid);
  if (!user || !user.login || !(await Users.verifyPass(body.password, user.login))) {
    return errResp(401, '用户名或密码错误');
  }
  const saveRaw = await kvOf(env).get('save:' + uid);
  let save = null;
  try { save = saveRaw ? JSON.parse(saveRaw) : null; } catch (e) { save = null; }
  return jsonResp({ token: await signToken(env, uid), user: Users.publicUser(user), save });
}

/** POST /api/auth/bind {username, password}（Bearer 游客 token） */
export async function handleBind(request, env) {
  const uid = await verifyToken(env, getBearer(request));
  if (!uid) return errResp(401, '登录态失效，请刷新页面重试');
  const user = await Users.getUser(env, uid);
  if (!user) return errResp(401, '账号不存在');
  if (user.login) return errResp(409, '已经是正式账号，直接登录即可');
  const body = await readJson(request);
  if (!body) return errResp(400, '请求格式不对');
  const e1 = Users.validateName(body.username);
  if (e1) return errResp(400, e1);
  const e2 = Users.validatePass(body.password);
  if (e2) return errResp(400, e2);
  if (await Users.getUidByName(env, body.username)) return errResp(409, '这个名字已被占用了，换一个吧');
  user.login = await Users.makeLogin(body.username, body.password);
  user.nick = user.login.name; // 正式账号昵称默认取用户名
  await Users.putUser(env, user);
  await Users.putNameIndex(env, body.username, user.uid);
  return jsonResp({ user: Users.publicUser(user) });
}

/** POST /api/auth/wx {code} —— 小程序登录预留（需在环境变量配 WX_APPID/WX_SECRET）。 */
export async function handleWx(request, env) {
  if (!env || !(env.WX_APPID && env.WX_SECRET)) {
    return errResp(501, '小程序登录未开通（需配置 WX_APPID/WX_SECRET）');
  }
  const body = await readJson(request);
  if (!body || typeof body.code !== 'string') return errResp(400, '缺少 code');
  let openid = null;
  try {
    const r = await fetch(`https://api.weixin.qq.com/sns/jscode2session?appid=${encodeURIComponent(env.WX_APPID)}&secret=${encodeURIComponent(env.WX_SECRET)}&js_code=${encodeURIComponent(body.code)}&grant_type=authorization_code`);
    const j = await r.json();
    if (!j.openid) return errResp(502, '微信登录失败(' + (j.errcode || '') + ')');
    openid = j.openid;
  } catch (e) {
    return errResp(502, '微信登录失败');
  }
  const kv = kvOf(env);
  let uid = await kv.get('wx:' + openid);
  let user = uid ? await Users.getUser(env, uid) : null;
  if (!user) {
    user = { uid: newUid(), nick: '微信玩家' + randDigits4(), created: Date.now(), wxOpenid: openid };
    await Users.putUser(env, user);
    await kv.put('wx:' + openid, user.uid);
  }
  return jsonResp({ token: await signToken(env, user.uid), user: Users.publicUser(user) });
}

/* ---------- sync / leaderboard ---------- */

/** 读云端档案（没有或解析失败都当不存在）。 */
async function readSave(kv, uid) {
  try { return JSON.parse((await kv.get('save:' + uid)) || 'null'); } catch (e) { return null; }
}

/**
 * 战绩换到现行积分规则（见 rewards.js）。换算出错不影响同步本身：档案照常收发，下次再试。
 * @returns {Promise<{save: object, stats: ?string, pending: boolean, changed: boolean}>} 出错时原样返回
 */
async function migrateRewards(kv, uid, save, server) {
  const raw = save && save.data && save.data[STATS_KEY];
  try { return await migrateSave(kv, uid, save, server); } catch (e) {
    return { save, stats: raw === undefined ? null : raw, pending: false, changed: false };
  }
}

/** GET /api/sync（Bearer） */
export async function handleSyncGet(request, env) {
  const uid = await verifyToken(env, getBearer(request));
  if (!uid) return errResp(401, '登录态失效');
  const kv = kvOf(env);
  const save = await readSave(kv, uid);
  if (!save) return jsonResp({ save: null });
  // 老记录换到现行积分规则，顺带往后翻一批牌谱找叫分；换过就写回，下次不必重算
  const migrated = await migrateRewards(kv, uid, save, null);
  if (migrated.changed) await kv.put('save:' + uid, JSON.stringify(migrated.save));
  return jsonResp({ save: migrated.save, scanPending: migrated.pending });
}

/** PUT /api/sync {save:{updatedAt,data}, lb?}（Bearer） */
export async function handleSyncPut(request, env) {
  const uid = await verifyToken(env, getBearer(request));
  if (!uid) return errResp(401, '登录态失效');
  const body = await readJson(request);
  const save = body && body.save;
  if (!save || typeof save !== 'object' || typeof save.updatedAt !== 'number'
    || !save.data || typeof save.data !== 'object' || Array.isArray(save.data)) {
    return errResp(400, '档案格式不对');
  }
  // 时间戳防脏：不接受来自"未来"的数据（客户端时钟错乱会让 LWW 永远赢）
  if (save.updatedAt > Date.now() + 60000) return errResp(400, '时间戳异常');
  const bytes = JSON.stringify(save.data).length;
  if (bytes > SAVE_MAX_BYTES) return errResp(413, '档案太大(' + bytes + 'B)');
  const kv = kvOf(env);
  const key = 'save:' + uid;
  const prev = await readSave(kv, uid);
  const list = await readLeaderboard(kv);
  const ranked = list.find((r) => r && r.uid === uid);
  // 满分次数是累计成绩：与普通设置的LWW分开合并，迟到上传不能倒扣。
  const maxBids = Math.max(countOf(save.data[MAX_BIDS_KEY]), countOf(prev && prev.data && prev.data[MAX_BIDS_KEY]),
    countOf(body.lb && body.lb.maxBids), countOf(ranked && ranked.maxBids));
  let kept = 'none';
  if (!prev || save.updatedAt >= prev.updatedAt) {
    kept = 'client';
  } else {
    kept = 'server'; // 服务端更新，客户端该来拉取
  }
  // 积分规则升级：老记录按现行规则换算，能从牌谱找回叫分的改成精确值；服务端副本里补过的接着用
  const migrated = await migrateRewards(kv, uid, kept === 'client' ? save : prev, prev);
  const accepted = migrated.save;
  if (kept === 'client' || maxBids > countOf(prev && prev.data && prev.data[MAX_BIDS_KEY]) || migrated.changed) {
    const stored = maxBids > 0 ? { ...accepted, data: { ...accepted.data, [MAX_BIDS_KEY]: String(maxBids) } } : accepted;
    const raw = JSON.stringify(stored);
    if (raw !== JSON.stringify(prev)) await kv.put(key, raw);
  }
  // 排行榜与档案独立合并：即使档案输了 LWW，最新战绩也进榜
  const user = await Users.getUser(env, uid);
  if (user) await updateLeaderboard(kv, uid, user.nick, { ...body.lb, maxBids }, list);
  // 返回本次已确认的榜单行，客户端可立即展示，不必等KV跨机房缓存传播。
  const leaderboardRow = list.slice(0, LB_SIZE).find((r) => r && r.uid === uid) || null;
  const resp = { ok: true, kept, maxBids, leaderboardRow };
  // 云端把战绩换算过时回传，客户端据此修正本地显示；牌谱没翻完时客户端会再来同步把它推完
  if (kept === 'client' && migrated.stats !== save.data[STATS_KEY]) resp.stats = migrated.stats;
  if (migrated.pending) resp.scanPending = true;
  return jsonResp(resp);
}

/** GET /api/leaderboard */
export async function handleLeaderboard(request, env) {
  let list = [];
  try { list = JSON.parse((await kvOf(env).get('lb:global')) || '[]'); } catch (e) { list = []; }
  return jsonResp({ list: Array.isArray(list) ? list.slice(0, LB_SIZE) : [] });
}

/** 路由表：serve.js 与边缘函数入口共用。键为 'METHOD /path'。 */
export const ROUTES = {
  'GET /api/replays': handleReplays,
  'PUT /api/replays': handleReplays,
  'POST /api/replays': handleReplays,
  'DELETE /api/replays': handleReplays,
  'POST /api/auth/guest': handleGuest,
  'POST /api/auth/login': handleLogin,
  'POST /api/auth/bind': handleBind,
  'POST /api/auth/wx': handleWx,
  'GET /api/sync': handleSyncGet,
  'PUT /api/sync': handleSyncPut,
  'GET /api/leaderboard': handleLeaderboard
};

/** 统一分发（serve.js 用；边缘函数入口直接引具体 handler）。 */
export async function dispatch(request, env) {
  // 跨域 POST/PUT（github.io → pages.dev）会先发 OPTIONS 预检，必须 2xx 放行
  if (request.method === 'OPTIONS') return corsPreflight();
  const hit = ROUTES[request.method + ' ' + new URL(request.url).pathname];
  if (hit) return hit(request, env);
  return errResp(404, '接口不存在');
}
