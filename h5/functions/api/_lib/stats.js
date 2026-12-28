/**
 * services/stats.js —— 战绩统计（F-14，P1）：局数/胜率/最快过A 的纯计算 + 积分规则。
 * 纯函数、不碰存储：H5、小程序和云端 sync 接口（h5/functions/api/_lib/stats.js 是本文件的构建副本）共用。
 */

'use strict';

/** 现行积分规则版本：第 2 版（2026-12-28）。记录里的 rewardRule 等于它才算按现行规则算过。 */
const REWARD_RULE = 2;
/**
 * 老局（第 1 版 ±1/±2）没存叫分，重算时的兜底口径（2026-12-28 用户选定 start-bid）：
 *   keep       保留原来的 ±1/±2，只把能定下来的（牌谱、庄家满分）改成精确值
 *   base       只按胜负 ±10，超出/不足叫分的部分不知道，记 0
 *   start-bid  按起叫分 90 估：庄家得分 ≥ 90 视作成庄，否则垮庄
 * 公开牌谱回测（676 局，用本函数逐局换算）：start-bid 逐局算对 465 局，合计 16375 对精确 15165；base 5640；keep 3444。
 */
const REWARD_FALLBACK = 'start-bid';

/**
 * 汇总战绩。
 * @param {Array<object>} records [{roundNo, myTeamWon, passedA, attackPoints, tricksCount, durationMs}]
 * @returns {object} 统计视图
 */
function summarize(records) {
  const list = Array.isArray(records) ? records : [];
  const total = list.length;
  const wins = list.filter((r) => r.myTeamWon).length;
  const passARecords = list.filter((r) => r.passedA);
  const fastestPassA = passARecords.length
    ? Math.min(...passARecords.map((r) => r.roundNo || 0))
    : null;
  const totalTricks = list.reduce((s, r) => s + (r.tricksCount || 0), 0);
  const lastReward = list.slice().reverse().find((r) => Number.isSafeInteger(r.rewardTotal));
  return {
    totalRounds: total,
    wins,
    losses: total - wins,
    winRate: total ? +(wins / total).toFixed(3) : 0,
    passACount: passARecords.length,
    fastestPassA,
    avgTricks: total ? +(totalTricks / total).toFixed(1) : 0,
    // 累计余额随每局记录保存，历史裁剪到200局时也不会丢掉以前的积分。
    rewardPoints: lastReward ? lastReward.rewardTotal : 0
  };
}

/**
 * 追加一局记录（增量）。
 * @param {Array<object>} records
 * @param {object} record
 * @param {number} [cap=200] 上限
 * @returns {Array<object>}
 */
function appendRecord(records, record, cap) {
  const list = (records || []).slice();
  list.push(record);
  const limit = cap || 200;
  if (list.length > limit) list.splice(0, list.length - limit);
  return list;
}

/** 满分 / 零分一局的积分（2026-12-28 用户定：满分 +400、零分 −400，「所以非常重要」）。 */
const SWEEP_POINTS = 400;

/** 庄家本局积分：成庄 +10、垮庄 −10，再加上（庄家得分 − 叫分）；拿满 200 分一律 +400、拿 0 分一律 −400，都与叫分无关。 */
function dealerRewardPoints(dealerPoints, contractScore) {
  if (dealerPoints >= 200) return SWEEP_POINTS;
  if (dealerPoints === 0) return -SWEEP_POINTS;
  return (dealerPoints >= contractScore ? 10 : -10) + (dealerPoints - contractScore);
}

/**
 * 本局积分（与牌面 200 分分开）。庄家成庄 +10、垮庄 −10，再加（庄家得分 − 叫分）：
 * 叫 90 拿 110 → +30，拿 90 → +10，拿 80 → −20；拿满 200 分一律 +400，拿 0 分一律 −400。
 * 闲家与庄家互为相反数。@returns {{points: number, fullScore: boolean, zeroScore: boolean, rule: number}}
 * rule 为 0 表示该局模式不计积分
 */
function rewardForSettlement(settle, playerIdx = 0) {
  if (!settle || settle.mode !== 'san_da_yi') return { points: 0, fullScore: false, zeroScore: false, rule: 0 };
  const dealerPoints = Number(settle.dealerPoints);
  const fullScore = dealerPoints >= 200;
  const zeroScore = dealerPoints === 0;
  const points = dealerRewardPoints(dealerPoints, Number(settle.contractScore));
  return { points: settle.dealerIdx === playerIdx ? points : -points, fullScore, zeroScore, rule: REWARD_RULE };
}

/**
 * 记一局战绩时要存的积分字段。三打一连叫分、庄家得分、庄家座位一起存，以后规则再变能按原局重算
 * （第 1 版没存叫分，老局只能靠牌谱或估）。累计余额 rewardTotal 由调用方按已有记录补。
 */
function rewardRecordFields(settle, playerIdx = 0) {
  const reward = rewardForSettlement(settle, playerIdx);
  const fields = { rewardPoints: reward.points };
  if (reward.rule) {
    Object.assign(fields, {
      rewardRule: reward.rule, rewardBasis: 'exact',
      contractScore: settle.contractScore, dealerPoints: settle.dealerPoints, dealerIdx: settle.dealerIdx
    });
  }
  return fields;
}

/** 老局没存叫分：按兜底口径估。闲家得分反推庄家得分（庄家被罚时偏小），我方胜负定不了身份时按口径假设。 */
function estimatedPoints(record, fallback, assumedBid) {
  if (fallback === 'keep') return Number.isFinite(record.rewardPointsV1) ? record.rewardPointsV1 : record.rewardPoints;
  const won = !!record.myTeamWon;
  const attackPoints = Number(record.attackPoints);
  if (!Number.isFinite(attackPoints)) return record.rewardPoints;
  if (fallback === 'base') return won ? 10 : -10;
  // start-bid：我方胜且按起叫分庄家成庄 → 我是庄家；胜且庄家垮 → 我是闲家；负局同理
  const dealerPoints = Math.max(0, 200 - attackPoints);
  return (won === (dealerPoints >= assumedBid) ? 1 : -1) * dealerRewardPoints(dealerPoints, assumedBid);
}

/**
 * 不用叫分就能定的老局：满分或零分，一律 ±400。第 1 版给这类局记了 rewardMultiplier 2
 * （我方满 200 分获胜、或我方 0 分落败），所以倍数是 2 时我方胜 → +400、我方负 → −400；
 * 没存倍数的记录按闲家得分判：闲家 0 分即庄家拿满，闲家 ≥ 200 即庄家 0 分。
 */
function decidedPoints(record) {
  if (record.rewardMultiplier === 2) return record.myTeamWon ? SWEEP_POINTS : -SWEEP_POINTS;
  const attackPoints = Number(record.attackPoints);
  if (!Number.isFinite(attackPoints) || (attackPoints > 0 && attackPoints < 200)) return null;
  return record.myTeamWon ? SWEEP_POINTS : -SWEEP_POINTS;
}

/**
 * 把战绩记录统一到现行积分规则（不改入参）：
 *   · 带叫分的（新客户端记的）→ 按规则重算，应与记下时一致；
 *   · 没叫分的老局 → 先用 extra（同局号的牌谱结算）补成精确值；满分 / 零分的不用叫分，直接定 ±400；
 *     其余按 fallback 估，原积分留在 rewardPointsV1；
 *   · 2026-11-14 前没记过积分的局、升级模式的局（积分为 0）→ 原样。
 * 可重复执行：估过的局换口径再跑一遍即可，已补成精确值的不会再动。
 * @param {Array<object>} records
 * @param {{extra?: Object<string, object>, fallback?: string, assumedBid?: number}} [options]
 *   extra: 局号 → {contractScore, dealerPoints, dealerIdx}
 * @returns {{records: Array<object>, changed: boolean, unknown: Array<string>}} unknown = 这一轮过后还得去牌谱里找叫分的局号
 */
function migrateRewardRecords(records, options) {
  const o = options || {};
  const extra = o.extra || {};
  const fallback = o.fallback || REWARD_FALLBACK;
  const assumedBid = o.assumedBid || 90;
  if (!Array.isArray(records)) return { records, changed: false, unknown: [] };
  const out = records.slice();
  const unknown = [];
  let changed = false;
  let total = 0;
  records.forEach((record, i) => {
    if (!record || typeof record !== 'object' || !Number.isFinite(record.rewardPoints)) return;
    let next = record;
    if (record.rewardPoints !== 0 && !Number.isFinite(record.contractScore)) {
      const found = extra[record.settleId];
      if (found && Number.isFinite(found.contractScore) && Number.isFinite(found.dealerPoints)
        && Number.isInteger(found.dealerIdx) && found.dealerIdx >= 0 && found.dealerIdx <= 3) {
        // 原积分只在兜底时有用：补成精确值就去掉；版本字段先删后加，字段顺序与新客户端直接记的一致
        next = Object.assign({}, record);
        delete next.rewardPointsV1;
        delete next.rewardRule;
        delete next.rewardBasis;
        Object.assign(next, {
          contractScore: found.contractScore, dealerPoints: found.dealerPoints, dealerIdx: found.dealerIdx,
          rewardRule: REWARD_RULE, rewardBasis: 'replay'
        });
      } else if (record.rewardRule !== REWARD_RULE || (record.rewardBasis !== fallback && record.rewardBasis !== 'decided')) {
        const decided = decidedPoints(record);
        next = Object.assign({}, record, decided === null ? {
          rewardPointsV1: Number.isFinite(record.rewardPointsV1) ? record.rewardPointsV1 : record.rewardPoints,
          rewardPoints: estimatedPoints(record, fallback, assumedBid),
          rewardRule: REWARD_RULE, rewardBasis: fallback
        } : { rewardPoints: decided, rewardRule: REWARD_RULE, rewardBasis: 'decided' });
      }
    }
    if (next !== record && Number.isFinite(next.contractScore)) {
      next.rewardPoints = rewardForSettlement(Object.assign({ mode: 'san_da_yi' }, next), 0).points;
    }
    if (next.rewardRule === REWARD_RULE && next.rewardBasis === fallback && !Number.isFinite(next.contractScore)) unknown.push(next.settleId);
    total += next.rewardPoints;
    if (next.rewardTotal !== total) next = Object.assign({}, next, { rewardTotal: total });
    if (next !== record) {
      out[i] = next;
      changed = true;
    }
  });
  return { records: changed ? out : records, changed, unknown };
}

module.exports = {
  summarize, appendRecord, rewardForSettlement, rewardRecordFields, migrateRewardRecords,
  dealerRewardPoints, REWARD_RULE, REWARD_FALLBACK, SWEEP_POINTS
};
