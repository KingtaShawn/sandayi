// functions/api/_lib/rewards.js —— 战绩积分规则升级：云端档案里 tractor:stats 的保守规范化。
//
// 档案各键本是客户端存储的原始字符串，后端从不解析；这是唯一的例外——老记录（2026-11-14 起的 ±1/±2）
// 没存叫分，要按现行规则换算只能在同步时做。规则与换算都来自 stats.js（miniprogram/services/stats.js
// 的构建副本，H5、小程序、云端同一份）；没记过积分的局、升级模式的局、认不出的内容一律原样。
import stats from './stats.js';

const STATS = 'tractor:stats';
/** 每次同步最多翻多少份牌谱：Workers 免费档单个请求的子请求上限是 50，这里留足余量。 */
const SCAN_CHUNK = 30;

/** 原始字符串 → 记录数组。H5 存的是数组的 JSON 再 stringify 一层，小程序只有一层；认不出返回 null。 */
export function decodeStats(raw) {
  if (typeof raw !== 'string') return null;
  let value;
  let double = false;
  try { value = JSON.parse(raw); } catch (e) { return null; }
  if (typeof value === 'string') {
    try { value = JSON.parse(value); double = true; } catch (e) { return null; }
  }
  return Array.isArray(value) ? { records: value, double } : null;
}

export function encodeStats(records, double) {
  return double ? JSON.stringify(JSON.stringify(records)) : JSON.stringify(records);
}

function numberAfter(text, key) {
  const at = text.indexOf(key);
  if (at < 0) return NaN;
  const m = /^\d+/.exec(text.slice(at + key.length));
  return m ? Number(m[0]) : NaN;
}

/** 牌谱原文里取一局的结算：局号/种子在开头的 initial 里，结算对象在文末。不解析整份 JSON，省 CPU。 */
export function replayBid(raw) {
  if (typeof raw !== 'string') return null;
  const key = '"settlement":';
  const at = raw.lastIndexOf(key + '{');
  if (at < 0) return null; // 没打完的牌谱
  let settlement;
  try { settlement = JSON.parse(raw.slice(at + key.length, -1)); } catch (e) { return null; }
  const head = raw.slice(0, at);
  const seed = numberAfter(head, '"seed":');
  const roundNo = numberAfter(head, '"roundNo":');
  if (!Number.isInteger(seed) || !Number.isInteger(roundNo) || !settlement || settlement.mode !== 'san_da_yi') return null;
  return { settleId: seed + ':' + roundNo, contractScore: settlement.contractScore,
    dealerPoints: settlement.dealerPoints, dealerIdx: settlement.dealerIdx };
}

/** 往后翻一批牌谱：found 是这几份里打了完的局（按局号），scan 是新的进度。 */
async function scanReplays(kv, uid, cursor) {
  const page = await kv.list({ prefix: 'replay:' + uid + ':', limit: SCAN_CHUNK, cursor: cursor || undefined });
  const values = await Promise.all(page.keys.map((item) => kv.get(item.name)));
  const found = {};
  values.forEach((raw) => {
    const bid = replayBid(raw);
    if (bid) found[bid.settleId] = bid;
  });
  return { found, scan: { cursor: page.list_complete ? null : page.cursor, done: !!page.list_complete } };
}

/** 记录里已有的叫分（新客户端记的、或服务端已从牌谱补过的），按局号收进 extra。 */
function knownBids(records, extra) {
  (Array.isArray(records) ? records : []).forEach((r) => {
    if (r && typeof r.settleId === 'string' && Number.isFinite(r.contractScore) && Number.isFinite(r.dealerPoints)) {
      extra[r.settleId] = { contractScore: r.contractScore, dealerPoints: r.dealerPoints, dealerIdx: r.dealerIdx };
    }
  });
  return extra;
}

/**
 * 把一份云端档案的战绩换到现行积分规则，还有不知道叫分的老局时就往后翻一批牌谱。
 * @param {object} kv
 * @param {string} uid
 * @param {object} save {updatedAt, data, scan?}
 * @param {object} [server] 服务端现存档案（同 uid）：里面已补过的叫分和翻牌谱进度接着用
 * @returns {Promise<{save: object, stats: ?string, pending: boolean, changed: boolean}>}
 *   save 换算后的档案（没变化就是入参）；stats 是其中 tractor:stats 的原始串；pending = 牌谱还没翻完
 */
export async function migrateSave(kv, uid, save, server) {
  const raw = save && save.data && save.data[STATS];
  const untouched = { save, stats: raw === undefined ? null : raw, pending: false, changed: false };
  const decoded = decodeStats(raw);
  if (!decoded) return untouched;
  const extra = knownBids(decoded.records, {});
  const serverDecoded = server ? decodeStats(server.data && server.data[STATS]) : null;
  if (serverDecoded) knownBids(serverDecoded.records, extra);
  let result = stats.migrateRewardRecords(decoded.records, { extra });
  let scan = (server && server.scan) || save.scan || null;
  let pending = false;
  if (result.unknown.length && !(scan && scan.done)) {
    const step = await scanReplays(kv, uid, scan && scan.cursor);
    scan = step.scan;
    pending = !step.scan.done;
    if (Object.keys(step.found).length) result = stats.migrateRewardRecords(result.records, { extra: Object.assign(extra, step.found) });
  }
  const scanChanged = JSON.stringify(scan) !== JSON.stringify(save.scan === undefined ? null : save.scan);
  if (!result.changed && !scanChanged) return untouched;
  const next = Object.assign({}, save, {
    scan,
    data: Object.assign({}, save.data, { [STATS]: encodeStats(result.records, decoded.double) })
  });
  return { save: next, stats: next.data[STATS], pending, changed: true };
}
