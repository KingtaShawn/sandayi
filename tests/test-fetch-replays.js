'use strict';
// fetch-replays 的回归：云端牌谱怎么落盘（快照 / holdout 分目录、一局一个文件、文件名只收账号和局号、内容相同不重写）、
// 快照指纹怎么数、和台账对不上时要报错。不联网：接口返回的那一局在这里现造。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const F = require('../tools/fetch-replays');

/** 造一局接口原样返回的牌：humanSeat 是真人的座位（-1 没有真人），dealerIdx 是结算里的庄家 */
function round(id, startedAt, humanSeat, dealerIdx, points = 80, contract = 90, bottom = 0) {
  return { version: 1, id, startedAt, initial: { players: [0, 1, 2, 3].map((s) => ({ isHuman: s === humanSeat })) },
    actions: [], settlement: { dealerIdx, contractScore: contract, dealerPoints: points, bottomGained: bottom } };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sandayi-fetch-replays-'));
const files = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []);
const clean = (dir) => fs.rmSync(dir, { recursive: true, force: true });

test('一局一个文件，按开局时间分进快照或 holdout；内容相同不重写，变了才重写；文件名只收云端规则允许的账号名和局号', () => {
  const out = tmp();
  try {
    const before = F.SNAPSHOT_END - 1, after = F.SNAPSHOT_END;
    assert.equal(F.writeRound(out, '玩家甲', round('abc-def', before, 0, 0)), 'written');
    assert.equal(F.writeRound(out, '玩家甲', round('abc-def', before, 0, 0)), 'same', '内容相同不重写');
    assert.equal(F.writeRound(out, '玩家甲', round('abc-def', before, 0, 0, 100)), 'updated', '同一局内容变了才重写');
    assert.equal(F.writeRound(out, 'Guest_2', round('xyz', after, 1, 2)), 'written');
    assert.deepEqual(files(out), ['玩家甲-abc-def.json'], '快照边界之前上传的放顶层');
    assert.deepEqual(files(path.join(out, F.HOLDOUT)), ['Guest_2-xyz.json'], '边界之后上传的放 holdout/');
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, '玩家甲-abc-def.json'), 'utf8')).settlement.dealerPoints, 100, '重写后是新的那一局');
    assert.deepEqual(F.writeAll(out, [{ account: '玩家甲', round: round('abc-def', before, 0, 0, 100) },
      { account: '玩家甲', round: round('q-r-s', after, -1, 0) }]), { written: 1, same: 1, updated: 0 });
    assert.deepEqual(files(path.join(out, F.HOLDOUT)), ['Guest_2-xyz.json', '玩家甲-q-r-s.json'], '工具按文件名排序：账号名靠前的玩家排前面');
    for (const [account, id] of [['../x', 'abc'], ['玩家甲', '../../x'], ['玩家甲', 'a'], ['玩家甲', 'A B'], ['', 'abc'], ['x', 'abc']]) {
      assert.throws(() => F.fileName(account, { id }), /不能当文件名/, `${account} / ${id}`);
    }
  } finally { clean(out); }
});

test('快照指纹按真人的角色分「真人当庄 / 真人当闲家」数录像结果，没结算的和没有真人的不计；和台账对不上时报错', () => {
  const out = tmp();
  try {
    const t = F.SNAPSHOT_END - 1000;
    [round('dd1', t, 0, 0, 95), round('dd2', t + 1, 2, 2, 70), round('dd3', t + 2, 2, 2, 100, 90, 20), // 真人当庄
      round('aa1', t + 3, 1, 0, 85), round('aa2', t + 4, 3, 0, 110, 100), // 真人当闲家
      round('nn1', t + 5, -1, 1, 80)].forEach((r) => F.writeRound(out, '玩家甲', r)); // 没有真人
    fs.writeFileSync(path.join(out, '玩家甲-xu1.json'), JSON.stringify({ version: 1, id: 'xu1', initial: { players: [] }, actions: [] })); // 没结算
    fs.writeFileSync(path.join(out, 'notes.txt'), 'not a replay');
    assert.deepEqual(F.fingerprint(out), { files: 7, settled: 6,
      dealer: { rounds: 3, points: 265, made: 2, bottom: 1 }, defender: { rounds: 2, points: 195, made: 1, bottom: 0 } });
    assert.equal(F.fingerprint(path.join(out, 'nope')).settled, 0, '目录不存在时是空的');
    assert.match(F.describe('顶层', F.fingerprint(out)), /顶层：7 个文件，6 局有结算；真人当庄 3 局（录像合计 265 分、成庄 2、拿底 1）；真人当闲家 2 局/);
    assert.throws(() => F.checkSnapshot(out), (e) => /对不上/.test(e.message) && /实际：/.test(e.message) && /应为：/.test(e.message), '带着实际和应为的数字报错');
    assert.deepEqual(F.checkSnapshot(out, F.fingerprint(out)), F.fingerprint(out), '指纹可以换一份来核对');
  } finally { clean(out); }
  // 本机拉过牌谱的话，replay-data/ 顶层必须还是台账那一批；没拉过（CI 上没有录像牌、目录都不存在）就不查
  const dir = path.resolve(__dirname, '../replay-data');
  if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith('.json'))) {
    const fp = F.checkSnapshot();
    assert.equal(fp.dealer.rounds, 142);
    assert.equal(fp.defender.rounds, 45);
  }
});
