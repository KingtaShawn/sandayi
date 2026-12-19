/**
 * tools/fetch-replays.js —— 把云端已公开的牌谱拉到 replay-data/（replay-data/ 不进版本库，换一台机器用这个再生）。
 *
 * 牌谱存在 Cloudflare KV，按「账号 + 局号」一局一条；玩家在设置里打开「公开牌谱」后，只读接口可以分页读到：
 *   GET /api/replays?accounts[&cursor=…]      已公开牌谱的账号名（每页 25 个）
 *   GET /api/replays?name=<账号>[&cursor=…]   该账号的牌谱（每页 10 局；响应里的 next 是下一页，null 表示到底）
 * 不需要登录，也不往云端写任何东西。用 Node 的 fetch 而不是 curl：Windows 命令行里的中文账号名会被 curl 按本地编码
 * 百分号编码，服务端判成「无效账号名」。
 *
 * 落盘：一局一个文件 <账号>-<局号>.json，内容就是接口返回的那一局。各工具按「文件名第一个 - 之前」分账号，
 * 只读目录顶层的 .json、只认带结算（rec.settlement）的完整局。
 *   replay-data/           2026-11-26 12:42（UTC）之前上传的 467 局，其中 187 局有结算——docs/AI-LONG-TERM-UPGRADE.md 里
 *                          所有录像牌的数字（142 局真人当庄、45 局真人当闲家）都基于这一批，所以固定成快照，不随云端增长
 *   replay-data/holdout/   之后上传的牌。没有任何模型拿它训练过，只用来做样本外复核
 *                          （tools/human-like-bench.js --replay-dir replay-data/holdout）
 * 拉完核对快照指纹：真人当庄 142 局的录像结果合计 15990 分、成庄 106、拿底 128；真人当闲家 45 局合计 4155 分、成庄 20、拿底 34。
 *
 * 用法：node tools/fetch-replays.js [--out replay-data] [--base https://sandayi.pages.dev] [--quiet]
 * 每次都从头翻一遍账号和分页（云端没有增量接口）；本地已有一模一样的文件不重写。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'replay-data');
/** 快照边界：2026-11-26 12:42:51.715 UTC，是第 188 局有结算的牌的开局时间。开局时间在它之前的归快照，之后的归 holdout */
const SNAPSHOT_END = Date.UTC(2026, 10, 26, 12, 42, 51, 715);
const NAME_RE = /^[a-zA-Z0-9_一-龥]{2,16}$/; // 与云端 h5/functions/api/_lib/users.js 的 validateName 一致
const ID_RE = /^[a-z0-9-]{3,64}$/; // 与云端 h5/functions/api/_lib/replays.js 的牌谱校验一致
const FINGERPRINT = {
  files: 467, settled: 187,
  dealer: { rounds: 142, points: 15990, made: 106, bottom: 128 },
  defender: { rounds: 45, points: 4155, made: 20, bottom: 34 }
};
const HOLDOUT = 'holdout';

function humanSeat(round) {
  return round.initial && Array.isArray(round.initial.players) ? round.initial.players.findIndex((p) => p.isHuman) : -1;
}

/** 这一局该写到哪个目录：快照之内 → out；之后 → out/holdout */
function targetDir(out, round) {
  return round.startedAt < SNAPSHOT_END ? out : path.join(out, HOLDOUT);
}

function fileName(account, round) {
  if (!NAME_RE.test(account)) throw new Error(`账号名不能当文件名：${account}`);
  if (!ID_RE.test(round.id)) throw new Error(`局号不能当文件名：${round.id}`);
  return `${account}-${round.id}.json`;
}

/** 写一局；已有且内容相同就不动。返回 'written' / 'same' / 'updated' */
function writeRound(out, account, round) {
  const file = path.join(targetDir(out, round), fileName(account, round)), raw = JSON.stringify(round);
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file, 'utf8') === raw) return 'same';
    fs.writeFileSync(file, raw);
    return 'updated';
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, raw);
  return 'written';
}

/** rounds：[{ account, round }]（接口原样返回的那一局） */
function writeAll(out, rounds) {
  const n = { written: 0, same: 0, updated: 0 };
  for (const { account, round } of rounds) n[writeRound(out, account, round)]++;
  return n;
}

/** 一个目录顶层带结算的牌，按真人的角色分成「真人当庄 / 真人当闲家」两组后的录像结果 */
function fingerprint(dir) {
  const fp = { files: 0, settled: 0, dealer: { rounds: 0, points: 0, made: 0, bottom: 0 }, defender: { rounds: 0, points: 0, made: 0, bottom: 0 } };
  if (!fs.existsSync(dir)) return fp;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
    fp.files++;
    const s = rec.settlement;
    if (!s) continue;
    fp.settled++;
    const h = humanSeat(rec), g = h === s.dealerIdx ? fp.dealer : h >= 0 ? fp.defender : null;
    if (!g) continue;
    g.rounds++; g.points += s.dealerPoints;
    if (s.dealerPoints >= s.contractScore) g.made++;
    if (s.bottomGained > 0) g.bottom++;
  }
  return fp;
}

function sameFingerprint(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function describe(label, fp) {
  const one = (name, g) => `${name} ${g.rounds} 局（录像合计 ${g.points} 分、成庄 ${g.made}、拿底 ${g.bottom}）`;
  return `${label}：${fp.files} 个文件，${fp.settled} 局有结算；${one('真人当庄', fp.dealer)}；${one('真人当闲家', fp.defender)}`;
}

/** replay-data/ 顶层是不是台账那一批牌；不是就抛错（带着实际数字）。expected 换一份指纹可以用来核对别的目录 */
function checkSnapshot(dir = DIR, expected = FINGERPRINT) {
  const fp = fingerprint(dir);
  if (!sameFingerprint(fp, expected)) {
    throw new Error(`replay-data/ 和台账的录像牌快照对不上，先别拿它跑基准。\n  实际：${describe('顶层', fp)}\n  应为：${describe('顶层', expected)}\n  重新拉：node tools/fetch-replays.js`);
  }
  return fp;
}

async function getJson(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(90000), headers: { accept: 'application/json' } });
      const text = await r.text();
      if (r.status !== 200) throw new Error(`http ${r.status} ${text.slice(0, 200)}`);
      return JSON.parse(text);
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1)));
    }
  }
}

/** 翻完所有账号的所有页，返回 [{ account, round }]（按账号、按时间先后） */
async function fetchAll(base, log) {
  const accounts = [];
  let cursor = null;
  do {
    const page = await getJson(`${base}/api/replays?accounts${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`);
    if (!Array.isArray(page.names)) throw new Error(`账号列表格式不对：${JSON.stringify(page).slice(0, 200)}`);
    accounts.push(...page.names);
    cursor = page.cursor || null;
  } while (cursor);
  const out = [], seen = new Set();
  for (const account of accounts) {
    let url = `${base}/api/replays?name=${encodeURIComponent(account)}`, pages = 0, count = 0;
    while (url) {
      if (!url.startsWith(`${base}/api/replays?`)) throw new Error(`下一页不在预期地址上：${url}`);
      const page = await getJson(url);
      pages++;
      if (!Array.isArray(page.rounds)) throw new Error(`牌谱格式不对：${JSON.stringify(page).slice(0, 200)}`);
      for (const round of page.rounds) {
        const key = `${account}/${round.id}`;
        if (seen.has(key)) continue; // 翻页期间云端在变时同一局可能出现在两页里
        seen.add(key);
        out.push({ account, round });
        count++;
      }
      if (log) log(`${account}：${pages} 页，${count} 局`);
      url = page.next || null;
    }
  }
  return out;
}

module.exports = { SNAPSHOT_END, FINGERPRINT, HOLDOUT, humanSeat, targetDir, fileName, writeRound, writeAll, fingerprint, sameFingerprint, describe, checkSnapshot };

if (require.main === module) {
  const args = process.argv.slice(2), get = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const out = path.resolve(get('--out', DIR)), base = String(get('--base', 'https://sandayi.pages.dev')).replace(/\/+$/, '');
  const log = args.includes('--quiet') ? null : (m) => console.log(m);
  const t0 = Date.now();
  fetchAll(base, log).then((rounds) => {
    const n = writeAll(out, rounds);
    console.log(`云端 ${rounds.length} 局，写入 ${out}：新写 ${n.written}、内容变了重写 ${n.updated}、已有相同 ${n.same}；耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
    console.log(describe('快照（顶层）', fingerprint(out)));
    console.log(describe('holdout/', fingerprint(path.join(out, HOLDOUT))));
    if (out === path.resolve(DIR)) {
      checkSnapshot();
      console.log('快照指纹和台账一致（真人当庄 142 局、真人当闲家 45 局）');
    }
  }).catch((e) => { console.error(e.message || e); process.exitCode = 1; });
}
