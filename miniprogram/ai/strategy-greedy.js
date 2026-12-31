/**
 * ai/strategy-greedy.js —— 公开记牌、策略推演与限预算残局搜索。
 *
 * 铁律（架构 §8.9）：
 *   1. 出牌候选 = engine.validate.legalMoves(公开决策视图, idx)，甩牌不查询真实暗牌；
 *   2. 选定后在同一视图 validatePlay 二次校验；规则引擎执行时仍作最终裁决；
 *   3. 绝不手改 GameState。
 *
 * 策略要点：
 *   - 亮主：对级牌/对王必抢；单级牌首局倾向早亮；
 *   - 埋底：主强（≥1/3 手牌为主或有大拖）→ 分牌埋底藏分；主弱 → 埋短门废牌；
 *   - 出牌（贪心打分）：
 *     · 领出：庄家/主多 → 大拖/大对清主；顶主守底（非末墩不领「剩余牌
 *       无敌」的顶主——单大王换不来分，留作后手压分墩与末墩抠底）；
 *       攻方末墩意识（剩 1 墩且能赢 → 最大牌抠底）+ 末墩储备
 *       （剩 ≤5 墩不把无敌大主花在小分墩上，留力抠底）
 *       + 配合领出（往庄家示缺门领空牌逼烧主——三家主牌碾压一家）；
 *     · 跟牌：末家必赢 → 甩分牌收分；能小赢 → 最小能赢牌；赢不了 → 垫最小/喂分给稳赢队友；
 *       结构防守：闲家垫单、整对垫牌、领单与前期接力统一计对子成本
 *       （AI_ATTACKER_PAIR）；庄家垫牌/领出拆对罚 + JQKA 大单保护（AI_PAIR）、
 *       主牌战已输（三家主牌耗尽/庄家仍持主）即刻满分防守——垫牌保
 *       副牌无敌大牌、抢分豁免省牌罚（AI_SWEEP）；
 *     · 缺门：主牌将吃时，若庄家已缺门且尚未出牌，比较各档主牌防超毙，
 *       同时考虑桌面分和后位队友可能跟出的分牌。
 */

'use strict';

const { legalMoves, validatePlay } = require('../engine/validate');
const { parseCombo, domainOf, pointsOf, strengthInDomain } = require('../engine/combo');
const { resolveTrick } = require('../engine/trick');
const { pointValue, sortHand } = require('../engine/card');
const { buildMemory } = require('./memory');
const { buildPublicKnowledge } = require('./public-knowledge');
const { buildThrowCooperation, clearanceValue } = require('./throw-cooperation');
const { buildSuitControl, suitControlCost } = require('./suit-control');
const { playKey, handUnits, cashPlan, handTempo, publicPlayView, controlValue } = require('./hand-plan');
const { createRng } = require('../utils/random');

/** 将吃意愿门槛（墩内已有分） */
const TRUMP_IN_THRESHOLD = 10;

/** R5 残局求解预算（确定性：枚举上限 / 固定种子采样数 / 节点上限 / 剪枝宽度） */
const R5_ENUM_CAP = 240;
const R5_ENUM_NODE_CAP = 300000; // 枚举递归节点预算（缺门剪枝致结果稀产时的裸搜护栏）
const R5_SAMPLE_N = 48;
const R5_NODE_CAP = 120000;
const R5_K_ROOT = 6;
const R5_K_NODE = 3;
const R5_RNG_SEED = 20261024;

/** R3 PIMC 推演预算（确定性：固定种子采样 / 根候选宽度 / rollout 候选宽度 / rollout 步数总预算）
 * 采样数随手牌（≈rollout 长度）递减：实测 h≤6 时单决策 ~6ms、h≤10 约 ~100ms，
 * 每局触发 ~2.7 次，真机预算藏在 AI 思考延时内。 */
const R3_SAMPLES = { 4: 24, 6: 16, 8: 12, 10: 10 }; // h 上限 → 采样数
const R3_K_ROOT = 4;
const R3_TAU = Number(envFlag('AI_R3_TAU') !== undefined ? envFlag('AI_R3_TAU') : 8); // 覆盖阈值：最优候选期望 V 须优于贪心选择这么多分（v1 跟牌扫 τ∈{0,3,5,8,10,12} 定 10；v2 加领出覆盖后重标定 8：τ=8 攻方 −0.3pp 且庄家不动，τ=5 跟牌噪声覆盖伤庄家 −0.5pp）
const R3_ROLLOUT_K = 8;
const R3_EVENT_CAP = 2400;
const R3_RNG_SEED = 20261025;

/** R4 情报先验：庄家自选主花色 → 持主天然富集——400 局实测（h=5/8/12 稳定）
 * 合同 90 庄家占未见主牌 ~57%、合同 100 ~75%（均匀采样只给 ~25%）。
 * 重要性重采样：采 3× 候选，按「庄家持主数偏离目标」升序罚取前 N。 */
const R4_SHARE_BASE = 0.57;
const R4_SHARE_SLOPE = 0.02; // 合同每高 1 分 +2pp
const R4_SHARE_CAP = 0.8;

/** R7 选主 rollout 预算（确定性：固定种子采样数 / 单局 transition 上限） */
const R7_ROLLOUTS = 5;
const R7_STEP_CAP = 800;
const R7_RNG_SEED = 20261026;

/** 末墩储备：攻方看不见底牌，按庄家「全埋副牌分」实测平均埋底 ~36 分估 */
const BOTTOM_POINTS_EXP = 35;

/** Node 侧消融开关读取（浏览器/小程序无 process，恒返回 undefined → 默认开） */
function envFlag(name) {
  try {
    return typeof process !== 'undefined' && process.env ? process.env[name] : undefined;
  } catch (e) {
    return undefined;
  }
}

/** 数值型开关：未设置或不是有限数时取默认值（0 是合法值） */
function envNumber(name, dflt) {
  const v = Number(envFlag(name));
  return Number.isFinite(v) ? v : dflt;
}

/** R1 合同意识 / R2 甩牌风险管理 / R5 残局精确求解 消融开关（默认开；
 *  Node 下 AI_R1=0、AI_R2=0、AI_R5=0 单独关闭跑基准归因；
 *  R1 再分庄家侧 R1D（成庄墩）与攻方侧 R1A（卡点否决），可独立消融） */
const FEAT_R1 = envFlag('AI_R1') !== '0';
const FEAT_R1D = FEAT_R1 && envFlag('AI_R1D') !== '0';
const FEAT_R1A = FEAT_R1 && envFlag('AI_R1A') !== '0';
const FEAT_R2 = envFlag('AI_R2') !== '0';
const FEAT_R5 = envFlag('AI_R5') !== '0';
const FEAT_R3 = envFlag('AI_R3') !== '0';
const FEAT_R4 = envFlag('AI_R4') !== '0';
const FEAT_R6B = envFlag('AI_R6B') !== '0';
/** R3 v2：攻方领出推演（AI_R3_LEAD，默认开） */
const FEAT_R3_LEAD = envFlag('AI_R3_LEAD') !== '0';
const FEAT_R7 = envFlag('AI_R7') !== '0';
/** v6 结构防守（消融开关，默认开）：PAIR=庄家拆对/大单保护，SWEEP=满分破光 */
const FEAT_PAIR = envFlag('AI_PAIR') !== '0';
/** 闲家对子是后续走墩、接分和扣底的资产，拆一张或整对垫掉都计结构成本。 */
const FEAT_ATTACKER_PAIR = envFlag('AI_ATTACKER_PAIR') !== '0';
const FEAT_SWEEP = envFlag('AI_SWEEP') !== '0';
/** R12 送分风险（消融开关，默认开）：庄家未出、队友在压的副牌真的很弱
 *  （暗处更大 ≥4 张）或庄家已示缺门（将吃口）时，喂分收益按风险折减 */
const FEAT_FEEDRISK = envFlag('AI_FEEDRISK') !== '0';
// 攻方关键墩接力与甩牌候选保留，分别消融。
const FEAT_RELAY = envFlag('AI_RELAY') !== '0';
const FEAT_THROW_CHOICE = envFlag('AI_THROW_CHOICE') !== '0';
// 前期单墩接力判断：11~25张也评估；3~10张继续由R3整局推演接管。
const FEAT_TEAM_FOLLOW = envFlag('AI_TEAM_FOLLOW') !== '0';
const FEAT_TEAM_PROTECT = envFlag('AI_TEAM_PROTECT') !== '0';
const FEAT_TEAM_HANDOFF = envFlag('AI_TEAM_HANDOFF') !== '0';
// 已决定将吃时，按庄家超毙风险选择主牌档位，不局限于候选自身是否带分。
const FEAT_RUFF_PROTECT = envFlag('AI_RUFF_PROTECT') !== '0';
// 按庄家剩余主牌/主对范围、各门剩余分值安排跑分、逼主和末墩储备。
const FEAT_POINT_PLAN = envFlag('AI_POINT_PLAN') !== '0';
const FEAT_ENTRY_PLAN = envFlag('AI_ENTRY_PLAN') !== '0';
const FEAT_PUBLIC_THROW = envFlag('AI_PUBLIC_THROW') !== '0';
const FEAT_BOTTOM_BELIEF = envFlag('AI_BOTTOM_BELIEF') !== '0';
const FEAT_LONG_PLAN = envFlag('AI_LONG_PLAN') !== '0';
const FEAT_JOKER_RESERVE = envFlag('AI_JOKER_RESERVE') !== '0';
const FEAT_THROW_DEFENSE = envFlag('AI_THROW_DEFENSE') !== '0';
// 真人牌谱驱动（2026-11-26，467 局实测，见 docs/REPLAY-STRATEGY-ANALYSIS-2026-11-26.md）：
// S1 庄家主单领出强度惩罚（前段领大牌单主=送控制，主单赢墩率仅 36.8%）；
// S2 庄家主对领出优先级提升（79.2% 赢墩率，是主单的 2.15 倍）；
// S4 AI 竞价 100/110 档门槛收紧（AI 庄叫 100 实际胜率 27.8%，估价在 100 档高估）；
// S5 庄领主墩闲家跟分惩罚（庄领主墩闲家跟分是攻方第一大泄漏，场均 34.9 分）；
// S6 带对副甩的「无主对保护」加成（用户 2026-11-27 指出+牌谱实证：将吃带对
//    甩牌须结构对应——庄家无主对则对子槽压不住、整墩必失；真人 KKQQ 类带对
//    甩在庄家无主对时 100% 收墩，纯单张甩则被两张小主廉价将吃）。
// [S3 负结果存档] 将吃赢墩后继续领主加成：真人牌路直觉（427 次将吃仅 107 次连赢）
// 在 AI 基准中实测 d-new 40.0%（-7.8pp vs base 47.8%），单关回退后恢复 48.3%——
// AI 庄将吃后的手牌结构与真人不同（rollout 视角），机械续领主送出领出权，已整体移除。
const FEAT_S1 = envFlag('AI_S1') !== '0';
const FEAT_S2 = envFlag('AI_S2') !== '0';
const FEAT_S4 = envFlag('AI_S4') !== '0';
const FEAT_S5 = envFlag('AI_S5') !== '0';
const FEAT_S6 = envFlag('AI_S6') !== '0';
// S7（2026-12-04 用户批评驱动）：庄家领出 PIMC 推演——R3 v2 只开了攻方
// 领出（AI_R3_LEAD），庄家领出至今纯贪心零推演（台账 §5 第一条自认）。
// 庄家每局领出约 8-9 墩、决定全部节奏，是决策权重最大的位置。移除
// `isLeadDec && isDealerView` 早退，让庄家领出也走完整 PIMC：公开缺门
// 过滤采样 + 共同随机数 + rollout 到收局 + V=庄家终局分−合同分。
// 采样预算沿用 R3_SAMPLES；τ 覆盖阈值对庄家侧放大（maximize 方向，
// 噪声同源），无胜率提升即回退。
const FEAT_S7 = envFlag('AI_S7') !== '0';
// S8（2026-12-04 用户指正）：源门已无分的闲家领出惩罚——无分门续送领出权
// = 免费给庄家垫空其他分门的机会，垫空后攻方分牌再无窗口（庄家散主即可毙）。
// 单/对/甩全覆盖，罚值按庄家可垫的分门数加权。
const FEAT_S8 = envFlag('AI_S8') !== '0';
// S9（2026-12-05 用户指正「更重要的是提升闲家能力」）：攻方关键领出推演增强。
// a-new 基准 47.3%（攻方原地踏步）——闲家推演体系虽全（R3 跟牌/R5 残局/清障/
// 接力），但领出决策有三缺口：①中局 h=7~10 拿不到合同效用（WIN_OBJECTIVE
// 'late' 仅 h≤6），「破合同」与「多捞分」在卡点局是不同目标；②无关键节奏点
// 识别——刚从庄家手里抢回领出权（庄家丢权）时的领出选择直接决定收割窗口；
// ③缺 S7 式的每局推演预算，重要领出与白牌领出同权重。
const FEAT_S9 = envFlag('AI_S9') !== '0';
// S10（2026-12-15 百局审计）：庄家领出局部修正。实测 50 个 AI 庄家局里主单领出
// 153 次仅赢 10 次、副小单 92 次赢 16 次；但「有必赢牌就先兑现」的同种子重放
// 是负结果（24 胜→17~20 胜，赢底 34→20~29）——庄家靠把赢牌留到终局抢末墩
// （底牌场均 38 分），全局重排不可取。只修有牌谱实证的局部缺陷，各自可消融：
//   PAIR_BREAK  拆对领单：主单拆对原先无罚，副单拆对仅 −3，被「小单保控制」盖过
//   POINT_PROBE 非必赢带分主牌领出（♣10/♠5 试探被反杀）
// 400 局同种子 ai-bench（baseline=HEAD 796734f）：d-new 庄胜 51.2%→52.8%
//（配对翻转 +17/−11），场均庄分 +2.1；消融 去PAIR_BREAK −1.0pp、去POINT_PROBE 场均 −1.1。
// 同批否决（同种子基准无增益或为负，均已回退，勿再提）：
//   CASH_SURE  必赢带分领出撤回送分罚（去掉后反而 +0.3pp）
//   ENDGAME    庄家领出推演下探到 3 张（+0.2pp 噪声内，且对动机牌谱 G71 第 18 墩无效）
//   S12        白墩不用带分主牌将吃（d-new 51.2%→50.2%：带分主牌赢白墩实为安全落袋）
const FEAT_S10 = envFlag('AI_S10') !== '0';
const S10_PAIR_BREAK = envFlag('AI_S10_PAIR_BREAK') !== '0';
const S10_POINT_PROBE = envFlag('AI_S10_POINT_PROBE') !== '0';
// S11（2026-12-15 百局审计）：攻方必输墩垫牌的「垫最小」量纲。原式
// (20-strength)/20*6 对含主牌的垫牌恒为 −267~−294（主牌强度 900+），等于一份隐式的
// 「含主即废」重罚：攻方宁可送分手牌也不肯垫小主。映射到副牌量纲（主3≈副3，斜率
// 不变）后把这份价值写成显式固定罚（与「缺门垫主 −20」同量级）。
// 400 局同种子 ai-bench（baseline=HEAD 796734f）：a-new 庄胜 51.2%→46.5%（配对翻转
// +9/−28，p=0.003），平均攻分 112.6→115.0，闲扣底率 24.3%→28.2%。
// 真人当庄模式（代理庄 + 3 个 SharedAttackStrategy 闲家，300 局）庄胜 68→56。
// 曾试 KEEP_CAP（多张跟牌结构成本封顶）：两种模式均无变化（51.5% / 68→68），已回退。
// strategy-shared.js 的 _finalizeAttackerPlay 另修「必输墩先少送分」（AI_S11_FINALIZE）。
const FEAT_S11 = envFlag('AI_S11') !== '0';
// S15（2026-12-15 全局牌路换序实验）：庄家必赢副牌单张（多为 A）晚点兑现。
// 分牌流向（400 局全 AI 自对弈）：庄家场均 1.71 张副 A，0.96 张用于领出（前 6 墩就领
// 0.46 张），领出虽 100% 赢墩却只收 0.8 分（攻方对必赢墩不喂分）；同一张 A 留着跟牌
// 压墩 0.30 次、墩均 6.2 分，且攻方领该门时庄家可借此夺回领出权。原打分给到
// +7（门内最大）+4×rf（必赢），压过非必赢主对/主单等更有价值的先手。
// 同种子基准（ai-bench，d-new）：400 局 52.8%→55.5%（配对 +23/−12）；样本外种子
// 401–1198 共 798 局 47.4%→50.4%（配对 +52/−28，符号检验 p=0.010，闲家拿底 267→247）。
// 闲家也用最新策略的全自对弈（all-new）样本外 800 局 47.9%→50.4%（+48/−28，p=0.029）。
// 剂量：−3 → +1.8pp，−8 → +0.75pp（拖太久闲家拿底反增），−5 居中。只动庄家领出，
// a-new 按构造不变。
// 同批否决的顺序旋钮（均同种子 400 局为负，勿再提）：主多清主加成取消 42.0% / 加倍
// 40.8% / 下探到主占 40~50% 46.3%；顶主囤积罚 ×1.5 42.8%；非必赢主单领出加罚（主多区
// 48.8%、主少区 49.0%）；S1 罚 ×2 51.8%。相邻两次领出换序 1251 对整体 −1.56±0.48，
// 即庄家现有领出顺序在这些方向上都已在对的一侧。
const FEAT_S15 = envFlag('AI_S15') !== '0';
const S15_ACE_DELAY = 5;
// S20（2026-12-18 用户提出）：无主/少主闲家的「对子跑分」领出。用户指正：闲家已经没有主牌或
// 主牌很少时，对某一门庄家已无可控制力的副牌，应尽量领对子或带对的甩牌，让另两家闲家把分
// 跑掉——跑分才是关键。
// 规则机制：对子领出下庄家缺门将吃必须用主对（isEffectiveTrumpFollow 结构对应），带对甩牌每个
// 对子槽都要主对压；庄家没有主对（或主牌不够、同门没有更大对子）时这墩庄家夺不走，两个队友
// 各能出 n 张分牌；单张领出则任意一张主就能将吃。
// 录像牌（上传的网络牌局；± 为 95% 置信区间；详见 docs/AI-LONG-TERM-UPGRADE.md 的 S20 节）：
//   · 5207 个闲家领出局面里，「主牌 ≤2、手里有庄家压不住的副对/带对甩、这门队友还有分可跑」的
//     真实局面 240 个。录像里领了对子/带对甩的 171 个 171/171 赢墩、墩内均 18.4 分；领别的 69 个
//     只赢 32 个、均 10.1 分（57 次领的是单张）。线上 74% 已领对子，没领的多是把 A 或小单领进将吃口。
//   · 开了以后改了其中 16 个领出（15 个单张、1 个庄家压得住的对子 → 对子/带对甩）：这一墩闲家
//     赢 16（原 4）、得 17.8 分（原 10.3），之后 4 墩多 10.9 分——用户说的跑分是真的。
//   · 到收局小赚：录像局面庄家终局 −8.8 ± 9.5（改了的）/ −0.6 ± 0.7（全部摊平）；整局重放 626 副
//     庄家场均 100.6 → 100.3（关−开 +0.34 ± 0.26）、闲家胜 250 → 253；随机牌 1800 副 +0.22 ± 0.18、
//     闲家胜持平。折合每副零点几分，不是涨胜率的改动；缺省开是照用户说的打法。
//   · 这一墩多拿的分，后面会还回去一部分（改了的局面第 5 墩起少 4 分），连「队友按真实手牌垫分」
//     的上限也只有 −1.0 ± 1.9。
// 只在手牌 >10 张或合同已定时生效（_pairRunApplies）。合同未定的最后十张里，闲家的推演以破合同
// 为目标（R5 残局求解；R3 在 3~10 张运行，闲家领出走胜率目标或 S9 关键领出），不插手：不设这个
// 范围时（AI_S20_LATE=1）改 54 个，其中合同未定的最后十张里 74% 是推演定的领出，这一墩同样多拿、到收局全部还回去
// （录像局面 −0.5 ± 1.2，整局 +0.3 ± 0.6），固定残局 seed 429（tests/test-ai-arena.js）由胜转负。
// 落地是一条收尾规则 _pairRunLead：局部打分、两墩规划、中盘推演全部走完之后，最终选了别的领出、
// 且那一手庄家夺得住时，改成庄家压不住、队友有分可跑的副对/带对甩；几个都满足时按原打分选；
// 现有选择本身已是庄家压不住的领出（如大王）时不动。只在收尾处改，是为了不扰动前面的打分和规划
// （早先试过在 _scoreLead 里加固定分：加成会把领大王改成对子、还会把两墩规划带偏；连必赢的
// 大王也改成对子量过，不如不动）。S21 要出的 A 在这之前就返回了，两者重叠时 S21 先。
// AI_S20=0 关闭；AI_S20_TRUMPS 本家主牌张数上限（默认 2）；AI_S20_SURE=1 现有选择已是必赢
// 领出（如大王）时也改成对子；AI_S20_LATE=1 合同未定的最后十张也插手（对照用）。
const FEAT_S20 = envFlag('AI_S20') !== '0';
const S20_TRUMPS = envNumber('AI_S20_TRUMPS', 2);
const S20_SURE = envFlag('AI_S20_SURE') === '1';
const S20_LATE = envFlag('AI_S20_LATE') === '1';
const S20_LATE_HANDS = envNumber('AI_S20_LATE_HANDS', 10);
const TEAM_FOLLOW_SAMPLES = 24;
const EARLY_PLAN_SAMPLES = 6;
const EARLY_PLAN_EVENT_CAP = 220;
const EARLY_PLAN_MARGIN = 8;
// 合同未定且手牌≤6时优先合同胜率；其他阶段及胜负已定后继续优化总分。
const WIN_OBJECTIVE = envFlag('AI_WIN_OBJECTIVE') || 'late';
const WIN_SAMPLE_SCALE = envFlag('AI_WIN_SAMPLE_SCALE') === '2' ? 2 : 1;
// 闲家3~4张残局复核；2/3张门槛用于配对消融，非法配置不能扩大搜索预算。
const ENDGAME_DEPTH = ['2', '3'].includes(envFlag('AI_ENDGAME_DEPTH')) ? Number(envFlag('AI_ENDGAME_DEPTH')) : 4;
const FEAT_ROLLOUT_FULL = envFlag('AI_ROLLOUT_FULL') !== '0';
// S21（2026-12-18 用户提出）：真人独自坐庄时，闲家拿到牌权、手里有「到这一手为止一张都没出过」的副门的 A，就先出 A
// （两张都在出对 A）——用意是不让庄家把带分的最大对子（对 K 这类）整对兑现。缺省开，AI_S21=0 关。
// 同牌对照（陪练 = 产品路径 S19 模仿庄家；tools/human-like-bench.js 量胜负，tools/pair-cash-probe.js 量对子的结局，
// 详见 docs/AI-LONG-TERM-UPGRADE.md「S21」一节）：
//   · 前提成立：20%~25% 的牌庄家手里有带分的最大对子，场均 6~7 分，几乎 100% 整对兑现；其中约 45% 是庄家第一、二墩
//     自己领出去的（庄家先手，闲家还没出过牌）；
//   · 开天眼（知道庄家哪门有、每次有牌权都领那门最小散单）：467 副录像牌只拆开约 13%，庄家场均 −0.42 分（±1）——
//     每压一次就放弃一次本来更有价值的领出（主要是清主），省下的和让掉的相抵；
//   · 实战里闲家认不出那门：K 两张都没露面时庄家真有对 K 的只有 8%~9%，加上「我手里有 A 能压」也才 9%~16%；
//     按这条规则写的公开信息版在录像牌上庄家场均反而多 1~3 分；
//   · 第一版（AI_S21_MODE=probe，贪心要领「没出过的副门」的对子时换成同门最小散单）：录像牌 467 副闲家胜 177 对 178，
//     庄家场均多 0.5 分；随机牌 1600 副 607 对 617，庄家场均多 0.55 分；「有就领最小散单」是明确的负结果
//     （随机牌 1650 局少赢 50 局，p=0.005；录像牌 467 副少赢 18 局）；
//   · 这一条（出 A 形态）：照真人的做法。录像里真人在没出过的副门领单张，手里有 A 的 16 次里 14 次直接出 A，
//     其中庄家的下家 10 次都赢了墩。按座位拆开量不出哪个座位更好（每改一次领出，各座位都是庄家少拿 1~1.4 分），
//     所以三个座位都出。正式基准：随机牌 5200 副庄家场均 −0.83 ± 0.43，闲家胜 1994 → 2041（新赢 / 新输 261 / 214）；
//     录像牌 467 副 178 → 187、庄家场均 −0.81，其中主基准 142 副是 59 → 55（43 局受影响）。得的是趁队友手里还有分时
//     用 A 拿一墩，失的是庄家将吃；带分最大对子一个也没拆开。
// 只在真人独自坐庄时生效（AI_S21_ALL=1 全 AI 对局也开），自己定的领出不交给 S18 改写（strategy-shared.js）。
// AI_S21=0 关；AI_S21_MODE 选形态（ace 缺省 / probe 第一版 / bonus 加分对照）；AI_S21_SEAT 限定出 A 的座位
// （按出牌顺序相对庄家：3 = 下家，庄家这一墩末家；1 = 上家；2 = 对家；缺省 123 三个座位都出）；AI_S21_TOP=1 探子换成
// 同门最大的无分散单（对照）；AI_S21_BONUS 调加分形态的强度；AI_S21_S18=0 自己定的领出仍交给 S18（strategy-shared.js）。
const FEAT_S21 = envFlag('AI_S21') !== '0';
const S21_MODE = envFlag('AI_S21_MODE') || 'ace';
const S21_ACE = S21_MODE === 'ace';
const S21_SWAP = S21_MODE === 'probe';
const S21_SEATS = envFlag('AI_S21_SEAT') || '123';
const S21_BONUS = envFlag('AI_S21_BONUS') !== undefined ? Number(envFlag('AI_S21_BONUS')) : 10;
const S21_TOP = envFlag('AI_S21_TOP') === '1';
const S21_ALL = envFlag('AI_S21_ALL') === '1';
// S22（2026-12-18 用户提出；2026-12-21 用户决定做进产品）：闲家自己没实力的时候，要想到其他闲家有没有实力的牌——
// 能判断出某位队友有强牌却拿不到牌权，就想办法让他拿到下一墩的牌权。
// 规则机制（用户原话的直译版；tools/lead-handoff-prototype.js 里的 AI_S22_DIRECT=1）：
//   · 牌权价值（_leadPower）：同一组符合公开约束的采样里，各家手里的单元（对子整组、散单各一组，同一张牌只算一次）
//     庄家压不住的个数，对采样取平均（带分的单元每分再加 S22_PTS_W）。自己用真实手牌、队友和庄家用采样，量纲一致；
//     只用公开信息，不读队友手牌和底牌。
//   · 领出让牌（_handoffLead）：自己的牌权价值 ≤ S22_WEAK、某个队友高出的差 ≥ S22_GAP 时，在合法领出里挑一手这个队友
//     接得住的（同一组采样里，他在这一门有庄家压不住、又比这手大的单元，这样的采样占 S22_P 以上；几手都接得住取原打分
//     最高的，不能比原领出多带分、打分低过 S22_TOL）。原领出本来就送得到就不动。
//   · 跟牌让牌（_handoffFollow）：本墩已锁定归闲家、队友在压，本家这手不带分的超压会把牌权抢过来，而队友的牌权价值
//     比自己出完这手后高 ≥ S22_GAP 时，改成不赢的跟法里打分最高的。
//   · 残局精确搜索 / R3 推演已经改过出牌的位置不插手；领出让牌只在手牌 > S22_MIN_HAND 张时做，排在 S20 之后——
//     S20 刚改了领出就不动（S20 有实测收益，优先）。S21 要出的 A 在这之前就返回了，两者重叠时 S21 先。
// 录像牌上的结论（上传的网络牌局；± 为标准误；详见 docs/AI-LONG-TERM-UPGRADE.md 的 S22 一节）：用户说的那件事是真的——
// 同一个局面把牌权交给强队友，之后 4 墩闲家多拿 5.8 ± 1.4 分；但大半会在后面还回去，到收局几乎不剩。
//   · 整局开关的同牌对照（陪练 = 产品路径 S19 模仿庄家，两边随机数逐手相同）：2026-12-19 的底座上 626 副闲家胜 250 → 248
//     （新赢 / 新输 2 / 4），庄家场均差 −0.6 ~ +0.9；含 S20 的底座（c812a58，上线前）上 253 → 251（2 / 4），庄家场均差 −0.6 ~ +0.9，
//     随机牌 500 + 500 局 381 → 380（2 / 3）。产品版和当初测的原型（直译版）逐局相同：关掉 S20 复核 626 副，626 / 626。
//   · 只用公开信息时它二三十局才出手一次（626 副里 17 次）：真开了也几乎不改出牌，出手也不改变胜负。
// 缺省开是照用户说的打法（让 AI 想得到队友的强牌），不是为了涨胜率（用户 2026-12-21 看过上面的数字后定的）。
// 代价：手牌 > S22_MIN_HAND 张的闲家领出每手多一次采样（这台机器上中位 3 ms → 13 ms），一局四五手；按公开持牌范围能确定
// 「自己不是没实力」、可以跳过采样的局面只有 6%，所以没有加前置过滤。
// AI_S22=0 关闭；AI_S22_LEAD=0 / AI_S22_FOLLOW=0 分别关闭领出让牌 / 跟牌让牌；AI_S22_WEAK 自己牌权价值的上限（默认 1）；
// AI_S22_GAP 队友高出多少才让（默认 2.5）；AI_S22_P「队友接得住」的采样比例（默认 0.5）；AI_S22_TOL 允许比原领出低多少打分
// （默认 10）；AI_S22_SAMPLES 采样数（默认 16）；AI_S22_PTS_W 带分的必赢单元每分加多少（默认 0.05）；
// AI_S22_S18=0 让牌领出仍交给 S18 改写（strategy-shared.js）。
const FEAT_S22 = envFlag('AI_S22') !== '0';
const S22_LEAD = envFlag('AI_S22_LEAD') !== '0';
const S22_FOLLOW = envFlag('AI_S22_FOLLOW') !== '0';
const S22_WEAK = envNumber('AI_S22_WEAK', 1);
const S22_GAP = envNumber('AI_S22_GAP', 2.5);
const S22_P = envNumber('AI_S22_P', 0.5);
const S22_TOL = envNumber('AI_S22_TOL', 10);
const S22_SAMPLES = envNumber('AI_S22_SAMPLES', 16);
const S22_PTS_W = envNumber('AI_S22_PTS_W', 0.05);
const S22_MIN_HAND = 10;
// S23（2026-12-22 用户指出：华哥当天 13:17 那局年狗子第 10 墩把 ♣A 垫在庄家的 ♣A 下面，庄家拿了满分）：输墩不垫现成的必赢牌。
// 那一墩庄家领 ♣A，年狗子手里是 ♣A、♣10：♣A 和领出的牌同大压不过，但这一墩打完它就是梅花剩下的最大牌，庄家手里还有
// 5 张梅花。贪心打分只算「这一手送几分」（♣A −6.2 对 ♣10 −47.0，满分风险和卡点两种状态下垫 10 分要罚 −50），没算 ♣A 下一墩
// 必赢；R3 推演算对了方向（♣10 46.7 对 ♣A 50.0）但差 3.3 分够不上 8 分的改判门槛。垫 ♣10 送 10 分、下一墩用 ♣A 压住 ♣K
// 赢回 20 分并拿到牌权，庄家终局 200 → 155（庄家照录像往下出则是 140）。
// 规则（_keepSureTop，收尾处的一条规则）：庄家领出副牌单张、这一墩归庄家（庄家在压，本家任何一手都赢不了）、庄家手里还剩
// ≤ S23_DEALER_MAX 张时，本家手里这一门「这一墩打完就是最大」的牌不垫——没出过的牌里既没有比它大的、也没有和它同点数的
// 另一张（同大不压先出），且庄家没示缺这门、公开还可能有。改成不垫它的合法跟法里贪心分最高的一手，多送的分不超过 S23_MAX_PTS。
// 只在庄家快打完时做：庄家领一门的花色是在兑现这门，下一墩多半还领它；庄家牌还多的时候留着它换不回来。
// 录像局面（真人当庄 505 局沿录像走到 AI 闲家每个出牌点，开关前后出牌不同的，从同一局面分别出这两手、其余照线上策略打到收局）：
// 改了 7 手，庄家终局分差（开 − 关）平均 −12.9 ± 8.2，变好 3 / 不变 3 / 变差 1（−45、−40、−15、0、0、0、+10）；摊到每局 −0.18 分，
// 不是涨胜率的改动，是补这一类明显的误着。放宽都不如它：垫牌时任何一门都算 11 手 −8.6 ± 5.4（4 / 6 / 1）；庄家领对子时也算
// 9 手 −8.9 ± 6.8（3 / 4 / 2）；庄家剩 ≤ 8 张 8 手 −11.3 ± 7.2；多送分上限 5 分就把今天这局漏掉了（3 手 −18.3）。
// 残局精确搜索（手牌 ≤4 张）改过的出牌不插手；R3 推演照常跑，这一条排在它之后。
// AI_S23=0 关闭；AI_S23_SCOPE=any 垫牌时任何一门都算（缺省 led：只管庄家领出的这一门）；AI_S23_PAIR=1 庄家领对子时也生效；
// AI_S23_DEALER_MAX / AI_S23_MAX_PTS 调门槛。
const FEAT_S23 = envFlag('AI_S23') !== '0';
const S23_DEALER_MAX = envNumber('AI_S23_DEALER_MAX', 6);
const S23_MAX_PTS = envNumber('AI_S23_MAX_PTS', 10);
const S23_SCOPE = envFlag('AI_S23_SCOPE') || 'led';
const S23_PAIR = envFlag('AI_S23_PAIR') === '1';
// S24（2026-12-23 用户指出：华哥当天 12:24 那局「AI 闲家又打错了不舍得出分，导致最后一手给庄家扣底」）：残局复核（_solveEndgame，
// 闲家手牌 3~4 张）里，原计划在完全信息搜索里每份假设都输掉合同时，不再要求策略模拟先筛出显著的挑战者。
// 那一局庄家 105 / 110，底牌 20 分，输在相邻的两手：
//   第 15 墩庄家领 ♥J，三毛玉喂 ♠5，没用 ♦2 将吃拿牌权、下一墩领小王逼掉庄家唯一的主——将吃则庄家 105（闲家胜），喂则 155。
//     精确搜索 32 份假设里 ♦2 全赢、♠5 全输；策略模拟（无记牌的贪心）赢了这墩后不会去领小王，四种出法均值几乎一样（101.0 对 100.5），
//     过不了「rollout 上先显著」这道门，精确搜索根本没跑，回到贪心分（送 5 分的 ♠5 −10.5，也高于将吃 −21.7：赢墩 +20 − 牌力 9.7 −
//     末墩储备 14 − 无分墩不烧主 18，两项罚的都是「把主花在没分的墩上」，没算拿到牌权之后领小王清主）。
//   第 16 墩（用户 2026-12-24 说明的那一手：「走到最后一手的时候，几乎就能判断出底牌有多少分，这时候保留实力扣底是更划算的，
//     前一手给庄家丢一些分更合理」）庄家小王将吃，三毛玉 小王 ♦2 ♠10 垫了主牌 ♦2、留住 ♠10，末墩没有两张主牌压不住 ♥K ♥7，
//     10 分连底牌 20 分归庄家；垫 ♠10 则闲家拿底，庄家 155 → 115（庄家只差 5 分，这一手不改变胜负，改变的是底牌归谁、40 分）。
//     贪心本来选的就是 ♠10，是 R3 推演把它改成 ♦2 的：模拟以为留 ♠10 还有机会赢（-100.5 对 +100.5），精确搜索 32 份全是输
//     （104.5 对 100.5），且按胜负算时两手的差被压成 4 分，够不上复核的门槛。
// 这道门实战里几乎不放行：录像上 1550 个手牌 3~4 张的出牌点，它只放行 5 次。
// 规则（_rescueCertainLoss，两段）：
//   ① 原计划每份假设都输、另一手在 ≥ S24_MIN_WIN 的假设里赢、策略模拟均值不比原计划差过 S24_SLACK → 换成它（能赢就赢）。
//   ② 没有每份都赢的一手：另有一手在每一份假设里都严格好于原计划、均值好过 S24_MARGIN_MIN → 换成它。末墩赢家收底，这一条做的
//      就是「留主牌抢末墩、扣底，前一手把分垫给庄家」。只在打完手里至多剩 S24_MARGIN_REST 张时做。
// 先找「每份假设都赢 / 都更好」的那一手（多数出法第一份假设就排除，便宜），找到后再证实原计划确实全输。
// 录像局面（真人当庄 507 局沿录像走到 AI 闲家每个手牌 3~4 张的出牌点，tools/certain-loss-eval.js）：换了 3 手——上面两手，加
// 华哥-mxx463u2… 第 15 墩领 ♥A → ♣9（照录像 100 → 70）；其余 1547 手开关前后相同。整局重放（507 副）真人当庄模式逐局相同，
// 全 AI 模式改 1 副（闲家 85 → 95，由赢变输）。不限定「剩 ≤ 2 张」时，4 张的出牌点里第二段多花 0.3~1.3 秒的有 25 个；限定后
// 平均耗时和只开第一段一样。
// AI_S24=0 关；AI_S24_MIN_WIN（缺省 1：每份假设都赢）；AI_S24_SLACK（缺省 2：策略模拟均值按 ±100 + 0.1×分差计，一份假设的
// 输赢翻转至少差 200/32 = 6.25，容差 2 只放过「输赢相同、分差不同」的噪声）；AI_S24_MARGIN=0 关第二段；
// AI_S24_MARGIN_MIN（缺省 0.5 = 5 分）；AI_S24_MARGIN_REST（缺省 2）。
const FEAT_S24 = envFlag('AI_S24') !== '0';
const S24_MIN_WIN = envNumber('AI_S24_MIN_WIN', 1);
const S24_SLACK = envNumber('AI_S24_SLACK', 2);
const S24_MARGIN = envNumber('AI_S24_MARGIN', 1);
const S24_MARGIN_MIN = envNumber('AI_S24_MARGIN_MIN', 0.5);
const S24_MARGIN_REST = envNumber('AI_S24_MARGIN_REST', 2); // 这一墩打完手里至多剩几张才做第二段
// S25（2026-12-24 用户指出：华哥当天 12:12 那局「AI 闲家又出错导致庄家赢更多」）：末家跟牌、几张牌都能赢下这一墩时，出最小的那张。
// 那一局第 12 墩庄家领 ♣2、0 分墩，鹅燕军（末家）大王和 ♦2 都能赢，两种出法打分相同（末家这一支只有固定收益，没有「省大牌」项），
// 同分按候选顺序出了排在前面的大王。完全信息搜索（双方都不出错）：出 ♦2 庄家终局 45，出大王 85。
// 末墩储备罚（_lastTrickReserve）只在剩墩 ≤5 时生效，管不到这里。
// 规则（_cheapestWinner，收尾处的一条规则，不动打分）：本家是末家、最终选的这手能赢下这一墩、另有牌面分相同、也能赢、牌力更小的
// 合法跟法时，换成牌力最小的那一手。只在「同样能赢、同样带分」的出法之间挑，不改变「赢不赢这一墩」「出不出分牌」。
// 更小的那张要拆对（或拆拖拉机）时按 _attackerPairCost 算成本，拆对的仍照旧。残局精确搜索定下的出牌不插手。
// （直接往末家那一支的打分里加「− 牌力/100」不行：幅度 9.5 分，会把「将吃 0 分墩拿牌权」压到垫牌之下，那一局第 13 墩北家
// 就因此不再超将吃。）
// AI_S25=0 关；AI_S25_PAIR=0 时连拆对也不管，一律出最小的能赢牌。
const FEAT_S25 = envFlag('AI_S25') !== '0';
const S25_PAIR = envFlag('AI_S25_PAIR') !== '0';
// S26（2026-12-28 用户指出：周日真人当庄被满分，「显然是三家没有配合好导致的」，「尤其是华哥的那局，必须优化」；
// 满分一局 ±400 分）：三家主牌打光、庄家手里还有主（trumpWatch，原有的满分防守触发器）时，闲家再也将不回来，
// 牌权和手里还能赢墩的牌就是全部本钱，原有的满分防守只管跟牌抢分和垫牌不垫大牌，领出这一环是空的。
//   华哥 09:45 局（♠ 主，合同 90）：第 5 墩后庄家 50 分、手里 7 张主 + 9 张红桃，三家还有 120 分、主牌只剩西家一张大王。
//   第 6 墩庄家领最后一张主，西家被逼用大王吃下、拿到牌权。第 7 墩领出 ♣Q、♦Q、♥A 贪心分并列 7.00（「自己手里这门的最大
//   单张」+7，只跟自己手牌比），同分按候选顺序出了 ♣Q，庄家用最小的 ♠6 将吃，之后连领红桃把三家抽干，200 分。
//   那一手 15 种领出逐一试掉（之后照现在的代码打到收局）：领 ♣/♦ 的 10 种 195～200，领 ♥ 的 5 种 75～80。
//   轩的小世界 19:25 局（♣ 主，合同 90）：第 4 墩后三家没主，东家第 5、6 墩把 ♠4、♠6、♠8♠8 当废牌垫掉，只剩 ♠K♠9，
//   第 9 墩庄家 ♠A♠A 抽对两张被迫全出，此后三家没有一张大过庄家剩下的 ♠Q 7 5 5 4，再拿不到牌权。护住 ♠K 则 105 分。
// 规则三条（开关 AI_S26_LEAD / AI_S26_FOLLOW / AI_S26_DISCARD）：
//   ① 领出（_scoreLead 末尾）：按「庄家夺不走这一墩」的概率（_leadKeepProb）加 S26_W 分。庄家要夺墩只有两条路——缺门将吃、
//      同门有更大的同型单元，都按公开持牌范围和未见牌估计；甩牌候选已在公开视图上过 validateThrow，同门没人压得住。
//      概率 S26_HI（缺省 0.75）以上算稳赢、加满分，S26_LO（缺省 0.5）以下不加，中间线性：稳赢的几种领出之间仍按原来的分排
//      （带分的稳对子、稳甩不被单张 A 反超）；概率不到一半的（♣Q）让位给稳赢的（♥A）和七八成的（下一墩 ♥K）。
//   ② 跟牌（_keepTopNoTrump，收尾处的一条规则，接在 S23 后面）：S23 的条件在这个局面下放宽——庄家领副牌单张或对子、这一墩归庄家、
//      本家任何一手都赢不了时，这一门「这一墩打完就是最大」的牌不垫（_sureTopCards 的口径），不看庄家还剩几张。多送的分不超过
//      S26_MAX_PTS。（那一局第 9 墩西家跟 ♥8♥8 出了 ♥5♥A：为少送 5 分扔掉 ♥A，下一墩庄家领 ♥K 时西家只剩 ♥K，白送 20 分。）
//   ③ 垫牌（_discardKeep）：手里某门最大的牌上面还有 h 张没出过的更大牌时，它要等那 h 张出完才轮到最大，手里得留够 h 张小牌
//      陪它过掉庄家的领出；本来够、这一手垫完不够的，罚 S26_COVER。过掉那一轮之后还得再扛一次对子领出（有门必跟，只剩
//      K 加一张时对子一来 K 就被逼出去），所以护张要 h + S26_COVER_EXTRA 张才算够。（轩的小世界那局第 6 墩东家 ♠K 9 8 8 6：
//      留 ♠K 9 8 8 时第 9 墩 ♠A♠A 逼出 ♠8♠8、第 10 墩 ♠5♠5 逼出 ♠K，完全信息下仍是 200；留 5 张则 175。）
// AI_S26=0 关；AI_S26_LEAD / AI_S26_FOLLOW / AI_S26_DISCARD = 0 分别关三条；AI_S26_W、AI_S26_LO、AI_S26_HI、AI_S26_MAX_PTS、
// AI_S26_COVER 调权重，AI_S26_COVER_MAX 是还差几张到顶才管（缺省 4），AI_S26_COVER_EXTRA 是过掉那一轮之后还要多留几张（缺省 2）。
const FEAT_S26 = envFlag('AI_S26') !== '0';
const S26_LEAD = envFlag('AI_S26_LEAD') !== '0';
const S26_FOLLOW = envFlag('AI_S26_FOLLOW') !== '0';
const S26_DISCARD = envFlag('AI_S26_DISCARD') !== '0';
const S26_W = envNumber('AI_S26_W', 32);
const S26_LO = envNumber('AI_S26_LO', 0.5);
const S26_HI = envNumber('AI_S26_HI', 0.75);
const S26_MAX_PTS = envNumber('AI_S26_MAX_PTS', 10);
const S26_COVER = envNumber('AI_S26_COVER', 12);
const S26_COVER_MAX = envNumber('AI_S26_COVER_MAX', 4);
const S26_COVER_EXTRA = envNumber('AI_S26_COVER_EXTRA', 2);
// S27（2026-12-30 用户指出：「不知道你一直为什么执着于让 AI 闲家朝着一门庄家没有的副牌猛攻，如果这门副牌大家都没分，
// 这样只会让庄家跑掉其他的无用副牌」）。庄家示缺的副门，领空牌逼主的加成（v4）和 S8 / _unproductiveVoidLead 的罚，判「这门有没有分」
// 用的都是「未见分」，而未见分把底牌算在内。庄家示缺的那一门，分多半正是他埋底时埋掉的——真人当庄 605 局里闲家往示缺门领出时，
// 这门未见分牌 1 张的 83% 在底里、2 张 78%、3 张 64%、4 张以上 43%（两个账号、各手牌数段都差不多）。所以 S8 的「≤5 分算没分」
// 和「白送庄家垫牌」的罚在真实牌局里几乎不触发（1547 次里 9 次），逼主的 +6 照加。华哥 12-30 12:11 局（♣ 主，合同 100）：
// 第 6 墩庄家垫 ♥7 示缺黑桃后黑桃只剩东家一张 ♠5，北家第 7、8、9 墩连领 ♠A ♠Q ♠J（贪心分 13 / 17 / 15，
// = 逼主 +6 +「自己手里这门的最大单张」+7），庄家垫掉 ♦3 ♦7 之后将吃收 15 分。
// 规则（用户定稿：「只要估计没分，闲家就一个都不主动攻，除非判断有闲家已经也没有这门副牌了，可以跑其他的分」）：
//   · 庄家示缺的这一门，「三家闲家手里还有的分」= 自己手里这门 的分 + 未见分 × (1 − 在底里的比例)，未见分牌 ≤ S27_FEW 张时
//     比例取 S27_BOTTOM_FEW，再多取 S27_BOTTOM_MANY；这个数 ≤ S27_DRY 就算「大家都没分」（_voidSuitDry）。
//   · 算没分、又没有队友示缺这门（没人能借这一墩垫掉别的门的分）的门，一个都不主动攻（_voidAttackBanned）：不给逼主加成和
//     清障 / 甩牌张数加成，罚 S27_PEN + 每多一张 4（最多再加 8）；庄家能不能将吃、上一墩他吃没吃、有没有可垫的分门都一样。
//     有队友示缺这门时是跑分窗口，照原样打。
//   · 收尾（_avoidDryVoidLead）：中盘推演、前期规划、让牌哪一级选了这种领出，而别的门还有合法领出，就换成别的门里贪心分最高的
//     那一手；真人闲家模型（S18）也不把领出改成这种门。残局精确搜索定的不插手；三家无主时只有这一手稳赢、别门没有稳赢的
//     领出才留着保牌权（S26）。
//   只有禁攻门自己的分变了：_unproductiveVoidLead 对它一律算白送（_switchAfterFreeDiscard 的源门随之按 0 分算）；别的领出
//   （包括有队友示缺的例外门）的 S8、清障、S20 跑分估计都还是 main 的口径，不变。
//   · 收局例外（S27_MIN_HAND，缺省 8）：领出者手牌 ≤ 8 张时整条规则不生效，打分、收尾、S18 那一道都回到 AI_S27=0 的口径。
//     用户说的是「垫更多的副牌」——那得庄家手里还有废副牌可垫。真人当庄 605 局里桌上 0 分的示缺门领出 1556 次（上帝视角看
//     庄家的手牌）：他手里没废副牌的占比，领出时手牌 1～4 张 85%、5～8 张 51%、9～12 张 25%、13 张以上 5%；没废副牌时他
//     85%～91% 用主毙（垫的也全是必赢牌），有废副牌时只 32%～41%，其余都在垫废牌。收局再禁攻，闲家的稳赢张空吃一墩，
//     庄家的主牌和必赢牌留到最后吃末墩（底牌 30～45 分）。整局重放 605 副：整条规则闲家 226 胜，全关 239，只在 9 张以上
//     执行 237（对全关 8 胜 10 负）。AI_S27_MIN_HAND=0 是用户原话版（一个都不攻，不分时段）。
// AI_S27=0 关；关着时就是原来的「未见分 + 自己的分」和原来的几条附加条件。AI_S27_FINALIZE=0 只关收尾那一道（打分里的罚照旧）。
const FEAT_S27 = envFlag('AI_S27') !== '0';
const S27_FINALIZE = envFlag('AI_S27_FINALIZE') !== '0';
const S27_DRY = envNumber('AI_S27_DRY', 5);
const S27_FEW = envNumber('AI_S27_FEW', 2);
const S27_BOTTOM_FEW = envNumber('AI_S27_BOTTOM_FEW', 0.8);
const S27_BOTTOM_MANY = envNumber('AI_S27_BOTTOM_MANY', 0.5);
const S27_PEN = envNumber('AI_S27_PEN', 14);
const S27_MIN_HAND = envNumber('AI_S27_MIN_HAND', 8); // 收局例外：领出者手牌 ≤ 这个数时整条规则不生效（见文件头 S27）
// S28（2026-12-30 用户提出：「AI闲家要想办法去扣庄家的底，在特定的时候需要保留主牌的实力，或者能甩的副牌的带对子的牌型，
// 最后一手很关键，这只需要考虑我是庄家的情况」）：末墩赢家收底牌分（×1），录像里底牌平均 30 分、37% 的局底牌直接决定胜负，
// AI 闲家整局重放只扣到约 25%。两处改动都只认「末墩赢牌」：其上未见更大主牌的真顶主（S28_HI=0；其上只剩 1 张未见更大的时，
// 那张更大的 76–85% 在庄家手里，不算）、庄家压不住的整对、能甩的带对副牌牌型（_s28ThrowShapes：整门一起甩合法、含对子、庄家将吃不了）。
//   · 末墩储备（_lastTrickReserve）：窗口从手里还需 ≤5 次领出放宽到 ≤ S28_TRICKS 次，接近度 = (窗口 + 1 − 剩几次) / 窗口；
//     提前动了牌型里的牌也算动了末墩赢牌。罚 = max(0, 期望底分 − 本墩分) × 接近度，卡点否决（deny）和破满分（sweep）时豁免。
//   · 输墩不垫（_keepWinnerOnLoss，收尾处的一条规则，不限窗口）：这一墩归庄家、本家赢不了、还不是末墩时，原选择垫了末墩赢牌，
//     就换成不垫的合法跟法里贪心分最高的一手，多送的分不超过 S28_MAX_PTS；满分风险时不多送分，多送的分会让庄家跨过合同线时不换。
// 605 局真人当庄整局重放（叠在 S27 上，对只开 S27）：闲家胜 244 对 237、庄家场均 99.6 对 100.3（−0.69 ± 0.76）、成庄 361 对 368、
// 庄家拿末墩 453 对 455；定点评估（改 152 手）照录像续打 −3.3 ± 1.6、代打 −0.8 ± 1.4。不涨胜率（噪声内），扣底只多 2 局：
// 完美信息下丢底的 460 局里 93 局最后 8 张仍能扣，按公开信息采样的原型 32 局只扣回 1 局——闲家不知道哪张主才是真正的主大。
// 只在真人独自坐庄时启用（strategy-shared.js 的 canShareHands；AI_S28_ALL=1 全 AI 对局也开）。
// AI_S28=0 关；AI_S28_TRICKS 调窗口；AI_S28_SHAPE=0 关牌型；AI_S28_KEEP=0 关输墩不垫；AI_S28_MAX_PTS 调多送分的上限；AI_S28_HI 调主牌的档
// （AI_S28_RES_HI=0 时储备里的主牌仍按原来的 ≤1）。
const FEAT_S28 = envFlag('AI_S28') !== '0';
const S28_TRICKS = envNumber('AI_S28_TRICKS', 9);
const S28_SHAPE = envFlag('AI_S28_SHAPE') !== '0';
const S28_KEEP = envFlag('AI_S28_KEEP') !== '0';
const S28_MAX_PTS = envNumber('AI_S28_MAX_PTS', 10);
const S28_HI = envNumber('AI_S28_HI', 0);
const S28_RES_HI = envFlag('AI_S28_RES_HI') !== '0'; // 末墩储备里主牌的档也按 S28_HI 算（对照用：=0 则储备仍按原来的 ≤1）
const S28_ALL = envFlag('AI_S28_ALL') === '1';

/** S22：手里的对子整组、余下的散单各一组，同一张牌只算一次（handUnits 把对子和拆开的单张都列出，会重复计） */
function leadUnits(hand) {
  const groups = new Map();
  hand.forEach((c) => {
    const k = `${c.suit}-${c.rank}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  });
  const out = [];
  groups.forEach((list) => {
    for (let i = 0; i + 1 < list.length; i += 2) out.push(list.slice(i, i + 2));
    if (list.length % 2) out.push([list[list.length - 1]]);
  });
  return out;
}

class GreedyStrategy {
  /**
   * @param {string} [difficulty='normal'] easy 时打分加随机扰动
   */
  constructor(difficulty) {
    this.difficulty = difficulty || 'normal';
  }

  /* ------------------------- 亮主/反主 ------------------------- */

  /**
   * 亮主决策（升级模式）。
   * @param {object} state
   * @param {number} playerIdx
   * @param {Array<object>} options aiBidOptions 产物
   * @param {object} rng
   * @returns {object|null} BidOption
   */
  decideBid(state, playerIdx, options, rng) {
    if (!options || options.length === 0) return null;
    // 优先级排序：对王 > 对级牌 > 单级牌
    const byPri = { joker_pair: 3, pair_rank: 2, single_rank: 1, single_joker: 1 };
    options.sort((a, b) => (byPri[b.type] || 0) - (byPri[a.type] || 0));
    const best = options[0];
    // 对王/对级牌必抢
    if (best.type === 'joker_pair' || best.type === 'pair_rank') return best;
    // 单级牌：非首局且我方已坐庄 → 不抢（保持己方底）；否则 70% 早亮
    const myTeam = state.players[playerIdx].team;
    const dealerTeam = state.players[state.dealerIdx].team;
    if (state.roundNo > 1 && myTeam === dealerTeam && rng) {
      return rng.next() < 0.7 ? best : null;
    }
    return best;
  }

  /* ------------------------- 三打一：庄家选主 ------------------------- */

  /**
   * 庄家选主花色（不受手牌限制，自由选）：
   * 启发式 = 选"加权牌力最强"的花色（长门 + 大牌 + 该门 2/王可配合）；
   * normal 难度再用 R7 小样本 rollout 复核（打表实测启发式仅 51% 命中最优
   * 花色、平均每局差 16.7 分）。
   * @param {object} state CHOOSE_TRUMP 阶段
   * @param {number} playerIdx 庄家
   * @returns {string} 'S'|'H'|'C'|'D'
   */
  decideTrumpSuit(state, playerIdx) {
    const suits = ['S', 'H', 'C', 'D'];
    const scores = suits.map((su) => this._trumpSuitScore(state, playerIdx, su));
    let best = suits[0];
    let bestScore = -1;
    suits.forEach((su, i) => { if (scores[i] > bestScore) { bestScore = scores[i]; best = su; } });
    if (FEAT_R7 && this.difficulty !== 'easy') {
      const r7 = this._solveTrumpSuit(state, playerIdx, suits, scores);
      if (r7) return r7;
    }
    return best;
  }

  /** 启发式花色打分（rollout 失败回退 / tie-break 用） */
  _trumpSuitScore(state, playerIdx, su) {
    const hand = state.players[playerIdx].hand;
    const cards = hand.filter((c) => !c.isJoker && c.rank !== '2' && c.suit === su);
    let sc = cards.length * 4; // 长门基础分
    cards.forEach((c) => {
      const v = { A: 6, K: 4, Q: 3, J: 2 }[c.rank] || 0;
      sc += v + (pointValue(c, state.config) > 0 ? 2 : 0); // 大牌+分牌
    });
    // 大牌对子（AA/KK/QQ/JJ）控制力翻倍
    const byRank = new Map();
    cards.forEach((c) => byRank.set(c.rank, (byRank.get(c.rank) || 0) + 1));
    byRank.forEach((n, r) => { if (n >= 2 && { A: 1, K: 1, Q: 1, J: 1 }[r]) sc += 4; });
    // 同门有 2（配合级牌控制）
    const twos = hand.filter((c) => !c.isJoker && c.rank === '2' && c.suit === su).length;
    sc += twos * 5;
    return sc;
  }

  /* --------------------- R7 选主花色：小样本 rollout 复核 --------------------- */

  /**
   * 选主 rollout（打表实测启发式仅 51% 命中最优、平均差 16.7 分/局）：
   * CHOOSE_TRUMP 态庄家已并底持 33 张（底牌已知），未知=三家 25×3 →
   * 固定种子采样 R7_ROLLOUT 组三家手牌（共同随机数：同组采样评全部 4 花色），
   * 每花色逐组用基线贪心快打到 SCORING，取庄家得分均值 argmax；启发式分
   * 千分位做确定性 tie-break。确定性：固定种子+无时钟截断，bench 可复现。
   * @returns {string|null} 花色；null=异常/账目不平 → 回退启发式
   */
  _solveTrumpSuit(state, dealerIdx, suits, heurScores) {
    try {
      const unseen = this._r7Unseen(state, dealerIdx);
      if (unseen.length !== 3 * 25) return null; // 账目不平（防御）
      const rng = createRng(R7_RNG_SEED);
      const samples = [];
      for (let m = 0; m < R7_ROLLOUTS; m++) {
        const pool = rng.shuffle(unseen);
        samples.push([pool.slice(0, 25), pool.slice(25, 50), pool.slice(50, 75)]);
      }
      let best = null;
      let bestV = -Infinity;
      for (let si = 0; si < suits.length; si++) {
        let sum = 0;
        for (const hands3 of samples) {
          const ss = JSON.parse(JSON.stringify(state));
          let k = 0;
          for (let s = 0; s < 4; s++) {
            if (s === dealerIdx) continue;
            ss.players[s].hand = hands3[k++].slice();
          }
          const pts = this._r7Playout(ss, suits[si], dealerIdx);
          if (pts === null) return null; // 局内异常 → 整体回退启发式
          sum += pts;
        }
        const v = sum / samples.length + heurScores[si] / 1000; // 启发式分千分位 tie-break
        if (v > bestV) { bestV = v; best = suits[si]; }
      }
      return best;
    } catch (e) {
      return null; // 求解器是增强件，异常静默回退
    }
  }

  /** 庄家视角未见牌（全副 − 我 33 张；底牌已并入手，已知不采） */
  _r7Unseen(state, dealerIdx) {
    const RANKS = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2'];
    const cnt = new Map();
    state.players[dealerIdx].hand.forEach((c) => {
      const k = `${c.suit}-${c.rank}`;
      cnt.set(k, (cnt.get(k) || 0) + 1);
    });
    const out = [];
    let uid = 0;
    const push = (n, suit, rank, isJoker) => {
      for (let i = 0; i < n; i++) out.push({ id: `r7${uid++}`, suit, rank, isJoker });
    };
    ['S', 'H', 'C', 'D'].forEach((su) => RANKS.forEach((r) => {
      push(state.config.deckCount - (cnt.get(`${su}-${r}`) || 0), su, r, false);
    }));
    push(state.config.deckCount - (cnt.get('JOKER-BJ') || 0), 'JOKER', 'BJ', true);
    push(state.config.deckCount - (cnt.get('JOKER-RJ') || 0), 'JOKER', 'RJ', true);
    return out;
  }

  /** 从 CHOOSE_TRUMP 态打到 SCORING（埋底=本策略规则、出牌=基线贪心 rollout） */
  _r7Playout(ss, suit, dealerIdx) {
    const { transition } = require('../core/statemachine');
    let st = transition(ss, { type: 'CHOOSE_TRUMP', playerIdx: dealerIdx, suit, ts: 0 });
    let steps = 0;
    while (steps++ < R7_STEP_CAP) {
      if (st.phase === 'SCORING' || st.phase === 'GAME_OVER') {
        return st.lastSettle ? st.lastSettle.dealerPoints : null;
      }
      if (st.phase === 'BURYING') {
        const cards = this.decideBury(st, dealerIdx, null);
        st = transition(st, { type: 'BURY', playerIdx: dealerIdx, cards, ts: 0 });
        continue;
      }
      if (st.phase === 'PLAYING') {
        const mv = this._r3RolloutMove(st, st.turnIdx, { n: 0 }); // 基线贪心（复用 R3）
        st = transition(st, { type: 'PLAY', playerIdx: st.turnIdx, cards: mv, ts: 0 });
        continue;
      }
      return null; // 未知相位（防御）
    }
    return null; // 超步数（防御）
  }

  /* ------------------------- 三打一：报分 ------------------------- */

  /**
   * 三打一报分决策（可反复加价）——英式拍卖：从低往高小步抬价。
   * 首报一律最低档（90，强牌不跳档，防一上来就报高分）；加价每次只抬
   * 最小步长（options[0] = 当前最高 + step），且实打实（估算 ≥ 叫分 + 2）；
   * 估算不足门槛 → 不报（返回 null，由调用方 PASS）。
   * 合同价由多家竞价自然抬出（≈ 次强估价 + 步长），而非直接拍出自己的估价。
   * @param {object} state
   * @param {number} playerIdx
   * @param {Array<number>} options 可报分值（升序）
   * @param {object} [rng]
   * @returns {number|null} 报的分值；null=不报
   */
  decideScoreBid(state, playerIdx, options, rng) {
    if (!options || options.length === 0) return null;
    const estimate = this.estimateSanDaYiPoints(state, playerIdx);
    // 估价已标定 ≈ 当庄期望得分（含全埋副牌分埋底）：
    //   首报 90 放宽 15 分门槛（估算≥75）——单家约 43% 开叫、全 AI 桌
    //   90% 有人开叫（防弃叫重发拖节奏）；
    //   加价必须实打实（估算≥叫分+2），只有真强牌才抬价
    // S4（2026-11-26 真人牌谱）：100 分档估价系统性高估——AI 庄叫 100 实际
    //   胜率仅 27.8%（真人同档 77.1%），100/110 的加价门槛再收紧 10 分
    //   （估算须 ≥112 / ≥125 才叫），未过线估算则不抬价。
    const opened = (state.bids || []).some((b) => b.type === 'score_bid');
    const floorNeed = options[0] - 15;
    const level = options[0];
    let needEst;
    if (!opened) needEst = floorNeed;
    else if (FEAT_S4 && level >= 110) needEst = level + 15;
    else if (FEAT_S4 && level >= 100) needEst = level + 12;
    else needEst = level + 2;
    if (estimate < needEst) return null;
    if (rng && this.difficulty === 'easy' && rng.next() < 0.2) return null;
    return options[0];
  }

  /**
   * 三打一竞价手牌估价（0~200，标定≈新 AI 自对弈当庄期望得分）。
   * 数据：1000 局随机手牌强制当庄（报 90，含「全埋副牌分」埋底策略）回归拟合，
   * r≈0.49、分位严格单调；旧模型（主牌数×6+长门档位）r 仅 0.15 且低估 14 分。
   */
  estimateSanDaYiPoints(state, playerIdx) {
    const hand = state.players[playerIdx].hand;
    // 竞价阶段 trumpInfo 未建：固定主牌 = 王 + 2，最长门 ≈ 未来主花色
    let bj = 0, rj = 0;
    const twoBySuit = new Map();
    const bySuit = { S: [], H: [], C: [], D: [] };
    hand.forEach((c) => {
      if (c.isJoker) { if (c.rank === 'BJ') bj++; else rj++; return; }
      if (c.rank === '2') { twoBySuit.set(c.suit, (twoBySuit.get(c.suit) || 0) + 1); return; }
      bySuit[c.suit].push(c.rank);
    });
    let trumps = bj + rj;
    twoBySuit.forEach((n) => { trumps += n; });
    // 最长门（并列取 AKQ 多者，贴近选主逻辑）：长度/AKQ/对子都是主门控制力
    let L1 = null;
    Object.keys(bySuit).forEach((su) => {
      const rs = bySuit[su];
      const akq = rs.filter((r) => r === 'A' || r === 'K' || r === 'Q').length;
      if (!L1 || rs.length > L1.len || (rs.length === L1.len && akq > L1.akq)) {
        L1 = { suit: su, len: rs.length, akq, pairs: rs.length - new Set(rs).size };
      }
    });
    const lens = Object.keys(bySuit).map((su) => bySuit[su].length).sort((a, b) => b - a);
    const L2 = lens[1] || 0;
    let offA = 0;
    Object.keys(bySuit).forEach((su) => {
      if (su === L1.suit) return;
      offA += bySuit[su].filter((r) => r === 'A').length;
    });
    const jokerPair = (bj >= 2 ? 1 : 0) + (rj >= 2 ? 1 : 0);
    const pts = -60 + trumps * 13.5 + jokerPair * 11
      + L1.len * 7.5 + L1.akq * 3.8 + L1.pairs * 3.7
      + L2 * 3.3 + offA * 3;
    return Math.max(0, Math.min(200, Math.round(pts)));
  }

  /* ------------------------- 埋底 ------------------------- */

  /**
   * 埋底决策。
   * @param {object} state
   * @param {number} playerIdx
   * @param {object} [rng]
   * @returns {Array<object>} bottomCards 张
   */
  decideBury(state, playerIdx, rng) {
    const cfg = state.config;
    const hand = state.players[playerIdx].hand;
    const ti = state.trumpInfo;
    const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
    const offSuit = hand.filter((c) => domainOf(c, ti) !== 'TRUMP');

    // 三打一：底分归末墩赢家 ×1。实测（400 局同种子 A/B）：
    //   副牌分牌 1v3 下几乎护不住（攻方 A/将吃抢墩），埋底只承担末墩被抠的
    //   ~49% 风险——全埋副牌分比只埋废牌：庄分 +8.4、达标率 +14.8pp、
    //   赢末墩率 40%→49%（手上全留小垫牌，主牌更留得住）。
    //   保留价值：短门 < 长门、小牌 < 大牌、分牌一律优先埋。
    if (cfg.gameMode === 'san_da_yi') {
      const suitLen = new Map();
      offSuit.forEach((c) => suitLen.set(c.suit, (suitLen.get(c.suit) || 0) + 1));
      const keepVal = (c) => (suitLen.get(c.suit) || 0) * 2 + rankNum(c) / 2
        - (pointValue(c, cfg) > 0 ? 10 : 0);
      const picked = offSuit.slice()
        .sort((a, b) => keepVal(a) - keepVal(b))
        .slice(0, cfg.bottomCards);
      // 副牌不足 8 张 → 最小非分主牌（保王与 2）
      if (picked.length < cfg.bottomCards) {
        for (const c of sortHand(trumps, ti)) {
          if (picked.length >= cfg.bottomCards) break;
          if (c.isJoker || c.rank === ti.levelRank || pointValue(c, cfg) > 0) continue;
          picked.push(c);
        }
      }
      // 还不足 → 任何最小牌
      if (picked.length < cfg.bottomCards) {
        const rest = sortHand(hand, ti).filter((c) => !picked.some((p) => p.id === c.id));
        for (const c of rest) {
          if (picked.length >= cfg.bottomCards) break;
          picked.push(c);
        }
      }
      return picked;
    }

    const strongTrump = trumps.length >= Math.ceil(hand.length / 3);

    const picked = [];
    const ids = new Set();

    if (strongTrump) {
      // 主强：埋短门副牌（废牌优先）+ 部分分牌藏分
      const bySuit = new Map();
      offSuit.forEach((c) => {
        if (!bySuit.has(c.suit)) bySuit.set(c.suit, []);
        bySuit.get(c.suit).push(c);
      });
      // 短门先埋，门内小牌先埋
      const suits = [...bySuit.entries()].sort((a, b) => a[1].length - b[1].length);
      for (const [, list] of suits) {
        list.sort((a, b) => rankNum(a) - rankNum(b));
        for (const c of list) {
          if (picked.length >= cfg.bottomCards) break;
          picked.push(c);
          ids.add(c.id);
        }
        if (picked.length >= cfg.bottomCards) break;
      }
      // 仍不足 → 埋最小主牌（保大王/级牌）
      if (picked.length < cfg.bottomCards) {
        const spareTrumps = sortHand(trumps, ti);
        for (const c of spareTrumps) {
          if (picked.length >= cfg.bottomCards) break;
          if (ids.has(c.id)) continue;
          // 保留大牌：只埋主牌域尾部小牌
          if (pointValue(c, cfg) === 0 && !c.isJoker && c.rank !== ti.levelRank) {
            picked.push(c);
            ids.add(c.id);
          }
        }
      }
    } else {
      // 主弱：埋废牌（非分小牌优先，保护手上灵活）
      const all = sortHand(hand, ti);
      const noPoint = all.filter((c) => pointValue(c, cfg) === 0 && !c.isJoker);
      const points = all.filter((c) => pointValue(c, cfg) > 0);
      // 先埋非分小牌（副牌最小者）
      const offs = noPoint.filter((c) => domainOf(c, ti) !== 'TRUMP')
        .sort((a, b) => rankNum(a) - rankNum(b));
      for (const c of offs) {
        if (picked.length >= cfg.bottomCards) break;
        picked.push(c);
        ids.add(c.id);
      }
      // 不足 → 埋最小分牌（避免被抠大分）
      const pts = points.filter((c) => domainOf(c, ti) !== 'TRUMP')
        .sort((a, b) => pointValue(a, cfg) - pointValue(b, cfg));
      for (const c of pts) {
        if (picked.length >= cfg.bottomCards) break;
        picked.push(c);
        ids.add(c.id);
      }
      // 还不足 → 最小主牌
      if (picked.length < cfg.bottomCards) {
        for (const c of sortHand(trumps, ti)) {
          if (picked.length >= cfg.bottomCards) break;
          if (ids.has(c.id)) continue;
          picked.push(c);
          ids.add(c.id);
        }
      }
    }
    return picked.slice(0, cfg.bottomCards);
  }

  /* ------------------------- 出牌 ------------------------- */

  /**
   * 出牌决策（legalMoves 枚举 + 贪心打分）。
   * @param {object} state
   * @param {number} playerIdx
   * @param {object} [rng] easy 难度扰动
   * @returns {Array<object>} Card[]
   */
  decidePlay(state, playerIdx, rng) {
    this.s22HandoffLead = null; // S22：只对这一次决策有效
    const ctx = state.config.gameMode === 'san_da_yi' ? this._buildCtx(state, playerIdx) : null;
    // S21（出 A 形态）：没出过的副门里有 A 就先出 A，不走下面的打分
    const ace = this._s21AceLead(state, playerIdx, ctx);
    if (ace) return ace;
    const view = this._playView(state, playerIdx, ctx);
    const candidates = legalMoves(view, playerIdx);
    if (candidates.length === 0) {
      throw new Error(`AI 无合法出牌（player ${playerIdx}，phase ${state.phase}）`);
    }
    const isLead = !state.currentTrick || state.currentTrick.plays.length === 0;
    const scored = candidates.map((cards_) => ({
      cards: cards_,
      score: isLead
        ? this._scoreLead(state, playerIdx, cards_, ctx)
        : this._scoreFollow(state, playerIdx, cards_, ctx)
    }));
    scored.sort((a, b) => b.score - a.score);
    let pick = scored[0].cards;
    // S21（换牌形态）：贪心选了「没出过的副门」的对子/甩牌时，换成同门的探子单张；其他领出一律不动
    if (this._s21SwapDecides(state, playerIdx, ctx, isLead)) {
      const led = parseCombo(pick, state.trumpInfo, state.config);
      if (led && !led.isTrump && ['pair', 'throw'].includes(led.type) && ctx.mem.playedByDomain[led.suit] === 0) {
        const alt = candidates.find((cs) => cs.length === 1 && domainOf(cs[0], state.trumpInfo) === led.suit
          && this._freshSuitProbe(state, playerIdx, cs, parseCombo(cs, state.trumpInfo, state.config), ctx) > 0);
        if (alt) pick = alt;
      }
    }
    if (this.difficulty === 'easy' && rng && scored.length > 1 && rng.next() < 0.25) {
      pick = scored[Math.min(1, scored.length - 1)].cards; // 25% 次优
    }
    if (isLead && ctx && !ctx.sdy.isDealer && this.difficulty !== 'easy') {
      const switchSuit = this._switchAfterFreeDiscard(state, playerIdx, ctx, candidates, pick);
      if (switchSuit) {
        const remaining = this._remainingPoints(state, ctx), need = ctx.sdy.need;
        // 有公开锁分证据，或及时拿10分便能否决合同，才直接抢窗口。
        // 其余短门迹象只补进原推演的候选，保留对底牌与后续控牌的比较。
        if (pointsOf(switchSuit, state.config) > 0 || (need > 0 && remaining >= need && remaining < need + 10)) {
          pick = switchSuit;
        } else ctx.freeDiscardLead = switchSuit;
      }
    }
    // R5 原有两张残局求解；3~4张在R3之后复核，保留原规划作为比较基准。
    let endgameSolved = false, searched = false, exactSolved = false; // searched：残局精确搜索 / R3 推演已经改过出牌（S22 不插手这些位置）；exactSolved：残局精确搜索改过（S23 不插手）
    if (ctx && FEAT_R5 && this.difficulty !== 'easy') {
      const r5 = this._solveEndgame(state, playerIdx, ctx);
      if (r5) { pick = r5; endgameSolved = true; searched = true; exactSolved = true; }
    }
    // R3 中盘 PIMC 推演：大分墩/卡点墩的跟牌决策，仅当 rollout 期望值显著
    // 优于贪心选择（τ 阈值，小样本 EV 有噪声、贪心是大量基准校准的先验）
    // 才覆盖（R5 求解位手牌=2 与 R3 门互斥；超预算/异常同样静默回退）
    if (ctx && FEAT_R3 && !endgameSolved && this.difficulty !== 'easy') {
      const r3 = this._solvePIMC(state, playerIdx, ctx, pick);
      if (r3) { pick = r3; searched = true; }
    }
    if (ctx && FEAT_R5 && !endgameSolved && !ctx.sdy.isDealer && this.difficulty !== 'easy') {
      const verified = this._solveEndgame(state, playerIdx, ctx, pick);
      if (verified) { pick = verified; searched = true; exactSolved = true; }
    }
    if (ctx && FEAT_TEAM_FOLLOW && !ctx.sdy.isDealer && !isLead
        && this.difficulty !== 'easy') {
      const teamPick = this._chooseTeamFollow(state, playerIdx, ctx, candidates, pick);
      if (teamPick) pick = teamPick;
    }
    if (ctx && FEAT_LONG_PLAN && !ctx.sdy.isDealer && this.difficulty !== 'easy') {
      const planned = this._solveEarlyPlan(state, playerIdx, ctx, candidates, pick);
      if (planned) pick = planned;
    }
    if (ctx && FEAT_RUFF_PROTECT && !ctx.sdy.isDealer && !isLead && this.difficulty !== 'easy') {
      const protectedRuff = this._chooseRuffProtection(state, playerIdx, ctx, candidates, pick);
      if (protectedRuff) pick = protectedRuff;
    }
    if (ctx && !ctx.sdy.isDealer && !isLead && this.difficulty !== 'easy') {
      pick = this._chooseThrowSupport(state, playerIdx, ctx, candidates, pick);
    }
    if (ctx && !ctx.sdy.isDealer && isLead && this.difficulty !== 'easy'
        && this._unproductiveVoidLead(state, playerIdx, parseCombo(pick, state.trumpInfo, state.config), ctx)) {
      // 小样本推演可能把未知主对当成庄家必毙，重新选回白门；有受约束的跑分窗口时再核对一次。
      pick = this._switchAfterFreeDiscard(state, playerIdx, ctx, candidates, pick) || pick;
    }
    if (ctx && !ctx.sdy.isDealer && this.difficulty !== 'easy') {
      if (isLead) {
        pick = this._cashBeforePair(state, playerIdx, ctx, candidates, pick);
        const settled = pick;
        pick = this._pairRunLead(state, playerIdx, ctx, candidates, pick); // S20：对子跑分领出收尾
        // S22：领出让牌。S20 刚改了领出就不动（S20 有实测收益，优先）；让出去的领出记下来，strategy-shared.js 不再交给 S18 改写。
        const handoff = pick === settled && !searched && this._handoffLead(state, playerIdx, ctx, candidates, pick);
        if (handoff) { pick = handoff; this.s22HandoffLead = handoff; }
      } else if (!searched) {
        pick = this._handoffFollow(state, playerIdx, ctx, candidates, pick) || pick; // S22：跟牌让牌
      }
      pick = this._finalizeAttackerPlay(state, playerIdx, ctx, candidates, pick);
      if (this.s22HandoffLead && pick !== this.s22HandoffLead) this.s22HandoffLead = null; // 破满分的收尾改掉了这手
      if (!isLead && !exactSolved) pick = this._keepSureTop(state, playerIdx, ctx, candidates, pick); // S23：输墩不垫现成的必赢牌
      if (!isLead && !exactSolved) pick = this._cheapestWinner(state, playerIdx, ctx, candidates, pick); // S25：末家几张牌都能赢时出最小的
      if (!isLead && !exactSolved) pick = this._keepTopNoTrump(state, playerIdx, ctx, candidates, pick); // S26：三家主牌打光时输墩不垫必赢的顶张
      // S27 收尾：庄家示缺、估着没分、没有队友示缺的门一个都不主动攻——前面哪一级（中盘推演、前期规划、让牌）选了它，
      // 而别的门还有合法领出时，换成别的门里贪心分最高的那一手。残局精确搜索定的不插手；三家无主时只有这一手稳赢、别门没有
      // 稳赢的领出才留着保牌权（S26）。
      if (isLead && this._s27Applies(state, playerIdx) && S27_FINALIZE && !exactSolved) {
        pick = this._avoidDryVoidLead(state, playerIdx, ctx, candidates, pick);
      }
      if (!isLead && !exactSolved) pick = this._keepWinnerOnLoss(state, playerIdx, ctx, candidates, pick); // S28：输墩不垫末墩赢牌
    }
    // 铁律：二次校验；失败回退首个候选
    const check = validatePlay(view, playerIdx, pick);
    if (!check.ok) {
      pick = candidates[0];
    }
    return pick;
  }

  _finalizeAttackerPlay(state, playerIdx, ctx, candidates, pick) {
    return pick;
  }

  /** 只在不降低夺墩概率、不减少本墩预期得分时清障；被庄家毙住也不追加分牌。 */
  _chooseThrowSupport(state, playerIdx, ctx, candidates, pick) {
    if (!ctx.throwCooperation || !ctx.throwCooperation.size) return pick;
    const hand = state.players[playerIdx].hand, ti = state.trumpInfo;
    const value = (cards) => clearanceValue(cards, hand, ti, ctx.throwCooperation);
    const baseValue = value(pick);
    const baseIds = new Set(pick.map((c) => c.id));
    // 只替换清障门里的牌，不借清障之名额外花掉其他门的控制牌或大主。
    const alternatives = candidates.filter((cards) => value(cards) > baseValue
      && cards.every((c) => ctx.throwCooperation.has(domainOf(c, ti)) || baseIds.has(c.id)));
    if (!alternatives.length) return pick;
    const extra = alternatives.slice().sort((a, b) => value(b) - value(a)).slice(0, 4);
    const estimates = this._teamFollowEstimates(state, playerIdx, ctx, alternatives.concat([pick]), pick, extra);
    if (!estimates) return pick;
    const current = estimates.find((e) => playKey(e.cards) === playKey(pick));
    if (!current) return pick;
    let best = current;
    for (const e of estimates) {
      if (e.teamWin + 1e-9 < current.teamWin || e.signedPoints + 1e-9 < current.signedPoints) continue;
      if (e.teamWin < 0.95 && pointsOf(e.cards, state.config) > pointsOf(pick, state.config)) continue;
      if (value(e.cards) > value(best.cards)) best = e;
    }
    return best.cards;
  }

  _playView(state, playerIdx, ctx) {
    if (!FEAT_PUBLIC_THROW || !ctx || (state.currentTrick && state.currentTrick.plays.length)) return state;
    return publicPlayView(state, playerIdx, this._r5UnseenCards(state, playerIdx), ctx.knowledge);
  }

  _legalPlays(state, playerIdx, ctx) {
    return legalMoves(this._playView(state, playerIdx, ctx), playerIdx);
  }

  /** 白副对可能给庄家两个垫牌位。庄家近期出过的短门还有分可收时，优先兑现独立顶单。 */
  _cashBeforePair(state, playerIdx, ctx, candidates, pick) {
    const { trumpInfo: ti, config: cfg } = state;
    const hand = state.players[playerIdx].hand;
    const k = ctx.knowledge;
    if (pick.length !== 2 || hand.length < 5 || hand.length > 10 || !k || !k.consistent) return pick;
    const pair = parseCombo(pick, ti, cfg);
    if (pair.type !== 'pair' || pair.isTrump || pointsOf(pick, cfg) > 0) return pick;

    const dealer = k.seats[ctx.sdy.dealerIdx].domains;
    const pairSuit = dealer.get(pair.suit).count;
    // 已知庄家断门时，已有策略会权衡逼主与垫牌；只补尚未证实的短门风险。
    if (pairSuit.max === 0 || pairSuit.expected >= 2 || dealer.get('TRUMP').count.max === 0) return pick;
    // 最近跟足或领过该门才有兑现依据；部分跟牌已由公开张数上界排除。
    for (const trick of state.completedTricks.slice(-2).reverse()) {
      const lead = trick.leadCombo;
      if (!lead || lead.type === 'eight' || lead.isTrump || lead.suit === pair.suit) continue;
      const suit = lead.suit, range = dealer.get(suit).count;
      if (range.max === 0 || range.expected > 2 || k.domains.get(suit).unseenPoints < 10) continue;
      const shown = trick.plays.find(p => p.playerIdx === ctx.sdy.dealerIdx);
      if (!shown || !shown.cards.every(c => domainOf(c, ti) === suit)) continue;

      // 只用独立的无分顶张抢窗口；保留本家的对子、主牌和有分组合。
      const cash = candidates.find(cards => cards.length === 1 && domainOf(cards[0], ti) === suit
        && pointValue(cards[0], cfg) === 0 && this._unseenHigher(ctx.di, suit, strengthInDomain(cards[0], ti)) === 0
        && !hand.some(c => c.id !== cards[0].id && c.suit === cards[0].suit && c.rank === cards[0].rank));
      if (cash) return cash;
    }
    return pick;
  }

  /** S27：庄家示缺的那一门，未见分在底里的比例——未见分牌 ≤ S27_FEW 张时 S27_BOTTOM_FEW，再多 S27_BOTTOM_MANY。 */
  _pointsInBottomShare(dom) {
    let cards = 0;
    for (const e of dom.entries) if (e.points > 0) cards += e.n;
    return cards <= S27_FEW ? S27_BOTTOM_FEW : S27_BOTTOM_MANY;
  }

  /** S27：庄家示缺的这一门，三家闲家手里还有多少分（估计值，见文件头 S27）。AI_S27 关着时就是原来的「未见分 + 自己的分」。 */
  _voidSuitLivePoints(state, playerIdx, suit, ctx) {
    const dom = ctx.knowledge.domains.get(suit);
    if (!FEAT_S27) return dom.remainingPoints;
    return dom.remainingPoints - dom.unseenPoints * this._pointsInBottomShare(dom);
  }

  /** S27：庄家示缺的这一门算不算「大家都没分」。关着时沿用原口径：严格档要未见分恰好 0，宽松档 ≤5（开着时两档同义）。 */
  _voidSuitDry(state, playerIdx, suit, ctx, strict) {
    const pts = this._voidSuitLivePoints(state, playerIdx, suit, ctx);
    return FEAT_S27 ? pts <= S27_DRY : (strict ? pts === 0 : pts <= 5);
  }

  /** S27 在这一手是否生效：开关开着，且不在收局例外段（领出者手牌 ≤ S27_MIN_HAND 张时整条规则不生效，0 = 没有例外段）。打分、收尾、
   *  _unproductiveVoidLead、S18 那一道都先问它。 */
  _s27Applies(state, playerIdx) {
    return FEAT_S27 && !(S27_MIN_HAND && state.players[playerIdx].hand.length <= S27_MIN_HAND);
  }

  /**
   * S27：这一门是不是「不许主动攻」的门——庄家已示缺、估着大家都没分，而且没有队友示缺这门。
   * 用户 2026-12-30：「只要估计没分，闲家就一个都不主动攻，除非判断有闲家已经也没有这门副牌了，可以跑其他的分」。
   * 有队友示缺这门时是跑分窗口：他可以借这一墩垫掉别的门的分，照原样打。只用公开信息。
   */
  _voidAttackBanned(state, playerIdx, suit, ctx) {
    return !!(this._s27Applies(state, playerIdx) && ctx && ctx.sdy && !ctx.sdy.isDealer && ctx.knowledge && ctx.knowledge.consistent
      && suit !== 'TRUMP' && ctx.sdy.voids && ctx.sdy.voids.dealer.has(suit)
      && !ctx.sdy.voids.others.has(suit) && this._voidSuitDry(state, playerIdx, suit, ctx, false));
  }

  /** S27：这一手领出是不是不许主动攻的那种（庄家示缺、估着没分、没有队友示缺的副门；八张同点甩不算） */
  _isBannedVoidLead(state, playerIdx, cards, ctx) {
    const combo = parseCombo(cards, state.trumpInfo, state.config);
    return !!(combo && !combo.isTrump && combo.type !== 'eight' && this._voidAttackBanned(state, playerIdx, combo.suit, ctx));
  }

  /** S27 收尾：前面哪一级选了不许主动攻的那种领出（中盘推演、前期规划、让牌、真人闲家模型），而别的门还有合法领出时，
   *  换成别的门里贪心分最高的那一手；只剩这种领出时照出。 */
  _avoidDryVoidLead(state, playerIdx, ctx, candidates, pick) {
    if (!this._isBannedVoidLead(state, playerIdx, pick, ctx)) return pick;
    const alts = candidates.filter((cs) => !this._isBannedVoidLead(state, playerIdx, cs, ctx));
    if (!alts.length) return pick;
    // 三家无主时（S26）牌权交出去就回不来：只有这一手稳赢、别门没有稳赢的领出时，宁可送庄家一张垫牌也留住牌权
    if (ctx.sdy.trumpWatch) {
      const sure = (cs) => this._leadSure(this._leadKeepProb(state, playerIdx, parseCombo(cs, state.trumpInfo, state.config), ctx));
      if (sure(pick) >= 1 && !alts.some((cs) => sure(cs) >= 1)) return pick;
    }
    let best = alts[0], bestScore = -Infinity;
    for (const cs of alts) {
      const s = this._scoreLead(state, playerIdx, cs, ctx);
      if (s > bestScore) { bestScore = s; best = cs; }
    }
    return best;
  }

  /** 已无分的绝门不是天然逼主口；庄家还能垫其他分门时，应计入跑分窗口损失。
   *  S27 开着时：庄家示缺、估着没分、没有队友示缺的门（不许主动攻的那些）一律算，不再看庄家能不能将吃、有没有可垫的分门、
   *  上一墩他吃没吃、手牌多少；有队友示缺的门是例外，照原样打，仍走下面的原口径（AI_S27=0 也走原口径）。 */
  _unproductiveVoidLead(state, playerIdx, combo, ctx) {
    const k = ctx && ctx.knowledge;
    if (!k || !k.consistent || ctx.sdy.isDealer || combo.isTrump || combo.type === 'eight'
        || !ctx.sdy.voids.dealer.has(combo.suit)) return false;
    if (this._s27Applies(state, playerIdx) && !ctx.sdy.voids.others.has(combo.suit)) return this._voidSuitDry(state, playerIdx, combo.suit, ctx, false);
    if (k.domains.get(combo.suit).remainingPoints !== 0
        || state.players[playerIdx].hand.length <= Math.max(2, combo.n) || !this._dealerCanRuff(combo, ctx)) return false;
    const dealer = ctx.sdy.dealerIdx;
    const window = ['S', 'H', 'C', 'D'].some((s) => s !== combo.suit
      && k.domains.get(s).remainingPoints > 0 && k.seats[dealer].domains.get(s).count.max > 0);
    if (!window) return false;
    const last = (state.completedTricks || []).slice(-6).reverse().find((t) => t.leadCombo
      && t.leadCombo.suit === combo.suit && t.leadPlayerIdx !== dealer);
    const spent = last && last.plays.find((p) => p.playerIdx === dealer);
    // 只有同结构白墩实际消耗主牌才保留逼主收益；对子/带分墩的将吃不能外推到白单。
    return !(last && last.points === 0 && last.leadCombo.type === combo.type && last.leadCombo.n === combo.n
      && spent && spent.cards.some((c) => domainOf(c, state.trumpInfo) === 'TRUMP'));
  }

  /** 空单上次没有换到庄家的主，且续出还可能让他垫短分门时，比较换门窗口。 */
  _switchAfterFreeDiscard(state, playerIdx, ctx, candidates, pick) {
    if (!ctx.knowledge || !ctx.knowledge.consistent || state.players[playerIdx].hand.length <= 2) return null;
    const { config: cfg, trumpInfo: ti } = state;
    const lead = parseCombo(pick, ti, cfg);
    if (!lead) return null;
    const dry = this._unproductiveVoidLead(state, playerIdx, lead, ctx);
    if (lead.isTrump || (!dry && lead.type !== 'single') || pointsOf(pick, cfg) > 0
        || !ctx.sdy.voids.dealer.has(lead.suit) || !this._dealerCanRuff(lead, ctx)) return null;
    const dealer = ctx.sdy.dealerIdx;
    const recent = (state.completedTricks || []).slice(-6).reverse().filter((t) => t.leadCombo
      && t.leadCombo.type !== 'eight' && t.leadCombo.suit === lead.suit && t.leadPlayerIdx !== dealer);
    const offSuits = (t) => {
      const play = t && t.plays.find((p) => p.playerIdx === dealer);
      const cards = play && play.cards;
      if (!cards || !cards.length) return [];
      const domains = cards.map((c) => domainOf(c, ti));
      return domains.every((d) => d !== 'TRUMP' && d !== lead.suit) ? domains : [];
    };
    const single = recent.find((t) => t.leadCombo.type === 'single');
    // 对子能兑现分不等于白单也能逼主；同门最近已消耗庄家主牌时保留原攻法。
    if (!dry && (!single || single.points !== 0 || !offSuits(single).length || !offSuits(recent[0]).length)) return null;
    const drops = new Map();
    for (const t of recent) for (const suit of new Set(offSuits(t))) drops.set(suit, (drops.get(suit) || 0) + 1);

    let best = null, bestValue = -Infinity;
    const sourcePoints = FEAT_S27 && dry ? 0 : ctx.knowledge.domains.get(lead.suit).remainingPoints;
    for (const cards of candidates) {
      const combo = parseCombo(cards, ti, cfg);
      if (!combo || combo.isTrump || combo.suit === lead.suit || !['single', 'pair'].includes(combo.type)) continue;
      const pts = pointsOf(cards, cfg);
      const safe = pts > 0 && !this._dealerCanBeat(combo, ctx);
      const target = ctx.knowledge.domains.get(combo.suit);
      const range = ctx.knowledge.seats[dealer].domains.get(combo.suit).count;
      const strength = combo.units[0].strength;
      const higher = this._unseenHigher(ctx.di, combo.suit, strength);
      const shown = (state.completedTricks || []).slice(-6).some((t) => t.plays.some((p) => p.playerIdx === dealer
        && p.cards.some((c) => domainOf(c, ti) === combo.suit)));
      // 未见分包含底牌。软判断只用无分控制单抢窗口，不把估计的短门当成确定持牌，
      // 更不因为看见庄家垫了某门，就直接把自己的10/K领进去。
      const soft = combo.type === 'single' && pts === 0 && strength >= 11 && higher <= 2
        && ((drops.get(combo.suit) || 0) >= 2 || (dry && (range.min > 0 || shown)))
        && range.max > 0 && range.expected <= 2.5
        && target.remainingPoints >= sourcePoints + 10;
      if (!safe && !soft) continue;
      const value = (safe ? 30 + pts : strength - 2 * higher) + this._scoreLead(state, playerIdx, cards, ctx) / 4;
      if (value > bestValue) { bestValue = value; best = cards; }
    }
    return best;
  }

  /**
   * 前期单/对接力，以及甩牌被庄家毙后的保分：只模拟本墩后续席位，
   * 不模拟整局，不读取真实队友手牌；末家直接使用确定的结墩结果。
   * 同一组公开信息约束的假设分布比较跑分、小垫、最小压庄/最大压庄。
   * 庄家未出时，未接稳的分牌另按失手概率计价，避免 10/K 一味吃喂分加成。
   */
  _chooseTeamFollow(state, playerIdx, ctx, candidates, pick) {
    const trick = state.currentTrick;
    const ruffedThrow = FEAT_THROW_DEFENSE && this._dealerRuffedThrow(state, ctx);
    if (!trick || trick.plays.length === 0 || (trick.plays.length === 3 && !ruffedThrow)
        || state.players[playerIdx].hand.length <= 2 || candidates.length < 2
        || (!ruffedThrow && (state.players[playerIdx].hand.length <= 10
          || !['single', 'pair'].includes(trick.leadCombo.type)))) return null;
    if (this._currentWinnerTeam(state, trick, state.trumpInfo, state.config) === 1
        && this._teamLocked(state, playerIdx, ctx, trick)) return null;
    const estimates = this._teamFollowEstimates(state, playerIdx, ctx, candidates, pick);
    if (!estimates || estimates.length < 2) return null;
    const key = (cards) => cards.map((c) => c.id).sort().join('|');
    const current = estimates.find((e) => key(e.cards) === key(pick));
    if (!current) return null;
    const dealerPending = !trick.plays.some((p) => p.playerIdx === ctx.sdy.dealerIdx);
    const winner = this._currentWinnerPlay(state, trick, state.trumpInfo, state.config);
    const winnerDomain = winner && domainOf(winner.cards[0], state.trumpInfo);
    const higher = winner ? this._unseenHigher(ctx.di, winnerDomain,
      this._maxStrength(winner.cards, state.trumpInfo)) : 0;
    const exposedRuff = winnerDomain !== 'TRUMP' && ctx.sdy.voids.dealer.has(trick.leadCombo.suit);
    const utility = (e) => this._teamFollowUtility(state, playerIdx, ctx, e, dealerPending);
    let best = current;
    for (const e of estimates) {
      // 单墩评估只覆盖有证据的配合调整，不推翻所有全局控牌先验：
      // ① 庄家未出，当前正准备暴露10/K；② 庄家已出，后位队友高概率接手。
      const protectPoints = FEAT_TEAM_PROTECT && dealerPending && pointsOf(current.cards, state.config) >= 10
        && (higher >= 4 || exposedRuff) && e.teamWin >= current.teamWin - 0.25
        && pointsOf(e.cards, state.config) <= pointsOf(current.cards, state.config);
      const handOff = FEAT_TEAM_HANDOFF && !dealerPending && e.mateWin === 1 && e.teamWin >= current.teamWin;
      // 庄家已经毙甩牌时，必须按剩余席位的公开持牌范围比较保分与接力。
      // 不能沿用“庄家未出才防送分”或“复杂甩牌不评估”的门槛。
      if ((protectPoints || handOff || ruffedThrow) && utility(e) > utility(best) + 1e-9) best = e;
    }
    return best !== current && utility(best) >= utility(current) + (dealerPending ? 4 : 2) ? best.cards : null;
  }

  _teamFollowUtility(state, playerIdx, ctx, estimate, dealerPending) {
    // 顶主/副牌控制牌消耗需计价，不能只为本墩多收一分就拆光后手。
    let cost = 0;
    for (const c of estimate.cards) {
      const dom = domainOf(c, state.trumpInfo);
      const strength = strengthInDomain(c, state.trumpInfo);
      cost += dom === 'TRUMP' ? 2 + Math.max(0, strength - 914) / 15
        : Math.max(0, strength - 10) * 0.75;
    }
    const ruffedThrow = FEAT_THROW_DEFENSE && this._dealerRuffedThrow(state, ctx);
    if (ruffedThrow) cost = this._throwDiscardControlCost(state, playerIdx, estimate.cards, ctx);
    const exposure = pointsOf(estimate.cards, state.config) * (1 - estimate.teamWin)
      * (dealerPending ? 2 : ruffedThrow ? 1 : 0);
    let critical = 0;
    if (ruffedThrow) {
      const pts = pointsOf(estimate.cards, state.config);
      const trickPts = state.currentTrick.plays.reduce((n, p) => n + pointsOf(p.cards, state.config), 0);
      const { sdy } = ctx;
      if (FEAT_R1A && sdy.need > 0 && trickPts + pts >= sdy.need) {
        critical += (10 + Math.min(sdy.need, 15)) * (1 - estimate.teamWin);
      }
      if (FEAT_SWEEP && ((sdy.need <= 0 && sdy.dealerPts >= 180) || sdy.trumpWatch)) {
        critical += pts * 2 * (1 - estimate.teamWin);
      }
    }
    return estimate.signedPoints - cost - exposure - critical
      - (estimate.teamWin === 1 && estimate.signedPoints > 0 ? 0
        : suitControlCost(estimate.cards, state.players[playerIdx].hand, state.trumpInfo, ctx))
      - this._attackerPairCost(estimate.cards, state.players[playerIdx].hand, state.trumpInfo, ctx);
  }

  /** 当前最大确为庄家有效毙掉的副牌甩牌；以引擎争胜结果为准。 */
  _dealerRuffedThrow(state, ctx) {
    const trick = state.currentTrick;
    if (!trick || !trick.leadCombo || trick.leadCombo.type !== 'throw' || trick.leadCombo.isTrump) return false;
    if (ctx.ruffedThrow !== undefined) return ctx.ruffedThrow;
    const winner = this._currentWinnerPlay(state, trick, state.trumpInfo, state.config);
    ctx.ruffedThrow = !!winner && winner.playerIdx === ctx.sdy.dealerIdx
      && winner.cards.every((c) => domainOf(c, state.trumpInfo) === 'TRUMP');
    return ctx.ruffedThrow;
  }

  /**
   * 已输甩牌时逐张计控制成本，主牌强度900不能直接和副牌牌面3~14作差。
   * 小主可用于保分；最后一手控制主仍须考虑自己待跑的分和队友剩余接手能力。
   * 队友仅用公开张数、缺主证据及联合持主估计，不读取真实手牌。
   */
  _throwDiscardControlCost(state, playerIdx, cards, ctx) {
    const ti = state.trumpInfo, hand = state.players[playerIdx].hand;
    const played = new Set(cards.map((c) => c.id));
    const rest = hand.filter((c) => !played.has(c.id));
    let cost = 0;
    const trumps = cards.filter((c) => domainOf(c, ti) === 'TRUMP');
    for (const c of cards) {
      const strength = strengthInDomain(c, ti);
      cost += domainOf(c, ti) === 'TRUMP' ? 1.5 + Math.max(0, strength - 914) / 6
        : Math.max(0, strength - 10) * 0.75;
    }
    if (trumps.length && !rest.some((c) => domainOf(c, ti) === 'TRUMP') && rest.length) {
      const k = ctx.knowledge;
      let support = 0;
      if (k) {
        for (let seat = 0; seat < 4; seat++) {
          if (seat === playerIdx || seat === ctx.sdy.dealerIdx) continue;
          const mate = k.seats[seat];
          support += mate.domains.get('TRUMP').count.expected / Math.max(1, mate.handCount)
            * Math.min(1, mate.handCount / rest.length);
        }
      }
      const strength = this._maxStrength(trumps, ti);
      const control = 1 / (1 + this._unseenHigher(ctx.di, 'TRUMP', strength) / 2);
      const pointsToSave = pointsOf(rest, state.config);
      cost += Math.min(16, pointsToSave * 0.4) * control * (1 - Math.min(1, support) * 0.75);
    }
    return cost;
  }

  /** 庄家已缺门且尚未出：比较小毙和各档大主，连后位队友可能跟出的分一起保。 */
  _chooseRuffProtection(state, playerIdx, ctx, candidates, pick) {
    const trick = state.currentTrick, ti = state.trumpInfo, cfg = state.config;
    const pickedCombo = parseCombo(pick, ti, cfg);
    // 两张残局交给精确求解；复杂甩牌仍按原策略处理。
    if (state.players[playerIdx].hand.length <= 2 || candidates.length < 2
        || !pickedCombo || !pickedCombo.isTrump || !this._wouldWin(state, trick, playerIdx, pick, pickedCombo)
        || trick.leadCombo.isTrump || !['single', 'pair'].includes(trick.leadCombo.type)
        || trick.plays.some((p) => p.playerIdx === ctx.sdy.dealerIdx)
        || !ctx.sdy.voids.dealer.has(trick.leadCombo.suit)
        || !this._dealerCanRuff(trick.leadCombo, ctx)) return null;
    // 只调整已决定将吃的主牌档位；不为假设中的后位分牌打乱垫牌/留底规划。
    if (this._currentWinnerTeam(state, trick, ti, cfg) === 1
        && this._teamLocked(state, playerIdx, ctx, trick)) return null;
    const ruffs = candidates.filter((cs) => cs.every((c) => domainOf(c, ti) === 'TRUMP')
      && this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)));
    if (!ruffs.length) return null;
    const estimates = this._teamFollowEstimates(state, playerIdx, ctx, candidates, pick);
    if (!estimates) return null;
    const current = estimates.find((e) => playKey(e.cards) === playKey(pick));
    if (!current) return null;
    const ruffKeys = new Set(ruffs.map(playKey));
    const trickPts = trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
    const utility = (e) => this._teamFollowUtility(state, playerIdx, ctx, e, true)
      - this._lastTrickReserve(state, playerIdx, e.cards, ctx,
        Math.max(trickPts + pointsOf(e.cards, cfg), e.signedPoints));
    let best = current;
    for (const e of estimates) {
      // 公开记牌已证明小一档也封得住时，允许把规划选中的大王换回副2。
      const safeSaving = e.teamWin >= current.teamWin
        && !this._dealerCanBeat(parseCombo(e.cards, ti, cfg), ctx);
      if (ruffKeys.has(playKey(e.cards)) && (e.teamWin > current.teamWin || safeSaving)
          && utility(e) > utility(best) + 1e-9) best = e;
    }
    return best !== current && utility(best) >= utility(current) + 2 - 1e-9 ? best.cards : null;
  }

  /** 单墩接力概率（含后位队友接手率），只使用自己手牌、已出牌和各席位缺门。 */
  _teamFollowEstimates(state, playerIdx, ctx, candidates, pick, extraCandidates) {
    const ti = state.trumpInfo;
    const cfg = state.config;
    const trick = state.currentTrick;
    const n = trick.leadCombo.n;
    const h = state.players[playerIdx].hand.length;
    // 末家无需猜暗牌，本墩归属和分值可直接由引擎精确裁决。
    if (trick.plays.length === 3) {
      return candidates.map((cards) => {
        const probe = { ...trick, plays: trick.plays.concat([{ playerIdx, cards,
          combo: parseCombo(cards, ti, cfg) }]) };
        const result = resolveTrick(probe, ti, cfg);
        const teamWin = result.winnerIdx === ctx.sdy.dealerIdx ? 0 : 1;
        return { cards, teamWin, mateWin: teamWin && result.winnerIdx !== playerIdx ? 1 : 0,
          signedPoints: result.points * (teamWin ? 1 : -1) };
      });
    }
    const seatVoids = this._r5SeatVoids(state);
    const trumpVoids = this._trumpVoidSeats(state);
    const groups = [];
    for (let seat = 0; seat < 4; seat++) {
      if (seat === playerIdx) continue;
      const voids = new Set(seatVoids[seat]);
      if (trumpVoids[seat]) voids.add('TRUMP');
      groups.push({ seat, size: h - (trick.plays.some((p) => p.playerIdx === seat) ? n : 0), voids });
    }
    this._constrainPublicGroups(ctx, groups);
    // 半跟已出尽该门；跟对子出散牌说明当时没有可跟对子。
    // 按时间倒推补回该家此后公开打出的牌，交给引擎校验每个假设是否可能。
    const later = [[], [], [], []];
    const observations = [];
    for (const t of (state.completedTricks || []).concat([trick]).slice().reverse()) {
      if (!t.leadCombo) continue;
      for (const p of t.plays.slice().reverse()) {
        const groupIdx = groups.findIndex((g) => g.seat === p.playerIdx);
        const followed = p.cards.filter((c) => domainOf(c, ti) === t.leadCombo.suit);
        if (groupIdx >= 0 && p.playerIdx !== t.leadPlayerIdx) {
          if (t.leadCombo.type !== 'eight' && followed.length < t.leadCombo.n) {
            groups[groupIdx].voids.add(t.leadCombo.suit);
          }
          const combo = parseCombo(p.cards, ti, cfg);
          if (t.leadCombo.n > 1 && !(t.leadCombo.type === 'pair'
              && followed.length === 2 && combo && combo.type === 'pair')) {
            observations.push({ groupIdx, seat: p.playerIdx, cards: p.cards,
              leadCombo: t.leadCombo, suffix: p.cards.concat(later[p.playerIdx]) });
          }
        }
        later[p.playerIdx].push(...p.cards);
      }
    }
    const unseen = this._r5UnseenCards(state, playerIdx);
    if (unseen.length !== groups.reduce((sum, g) => sum + g.size, 0) + cfg.bottomCards) return null;
    const { validateFollow } = require('../engine/follow');
    const assignments = this._r5Assignments(unseen, groups, ti,
      TEAM_FOLLOW_SAMPLES * (observations.length ? 4 : 1)).filter((asg) => observations.every((o) => {
      const players = [0, 1, 2, 3].map(() => ({ hand: [] }));
      players[o.seat].hand = asg.hands[o.groupIdx].concat(o.suffix);
      return validateFollow({ players, trumpInfo: ti, currentTrick: { leadCombo: o.leadCombo } },
        o.seat, o.cards, cfg).ok;
    })).slice(0, TEAM_FOLLOW_SAMPLES);
    if (assignments.length === 0) return null;
    const key = (cards) => cards.map((c) => c.id).sort().join('|');
    const evalSet = [];
    const add = (cards) => {
      if (cards && !evalSet.some((e) => key(e) === key(cards))) evalSet.push(cards);
    };
    add(pick);
    (extraCandidates || []).forEach(add);
    if (FEAT_THROW_DEFENSE && this._dealerRuffedThrow(state, ctx)) {
      add(candidates.slice().sort((a, b) => this._scoreFollowSdy(state, playerIdx, b, ctx)
        - this._scoreFollowSdy(state, playerIdx, a, ctx))[0]);
    }
    const cheap = candidates.slice().sort((a, b) => pointsOf(a, cfg) - pointsOf(b, cfg)
      || this._maxStrength(a, ti) - this._maxStrength(b, ti));
    add(cheap[0]);
    if (FEAT_ATTACKER_PAIR) {
      // 保对的散牌可能既不是最小牌，也不是分最多的牌，必须进入比较集。
      add(cheap.slice().sort((a, b) =>
        this._attackerPairCost(a, state.players[playerIdx].hand, ti, ctx)
          - this._attackerPairCost(b, state.players[playerIdx].hand, ti, ctx)
        || pointsOf(a, cfg) - pointsOf(b, cfg) || this._maxStrength(a, ti) - this._maxStrength(b, ti))[0]);
    }
    const winning = cheap.filter((cards) => this._wouldWin(state, trick, playerIdx, cards, parseCombo(cards, ti, cfg)))
      .sort((a, b) => this._maxStrength(a, ti) - this._maxStrength(b, ti)
        || pointsOf(a, cfg) - pointsOf(b, cfg));
    // 单/对的合法压牌均保留，尤其是够压庄、但不必烧大王的中间主牌。
    winning.forEach(add);
    add(cheap.slice().sort((a, b) => pointsOf(b, cfg) - pointsOf(a, cfg))[0]);
    const seats = groups.map((g) => g.seat);
    return evalSet.map((cards) => {
      let wins = 0, mateWins = 0, signedPoints = 0;
      for (const asg of assignments) {
        const ss = this._r5SimState(state, ctx, playerIdx, seats, asg, 0);
        this._r5Apply(ss, playerIdx, cards, parseCombo(cards, ti, cfg));
        let seat = this._nextSeat(state, playerIdx);
        while (ss.currentTrick) {
          const legal = legalMoves(ss, seat);
          if (!legal.length) return null;
          // 后续玩家只按其假设手牌及当前公开墩面选牌；不递归调用接力推演。
          let next = legal[0], bestScore = -Infinity;
          for (const c of legal) {
            const score = this._scoreFollow(ss, seat, c, null);
            if (score > bestScore) { bestScore = score; next = c; }
          }
          this._r5Apply(ss, seat, next, parseCombo(next, ti, cfg));
          seat = this._nextSeat(state, seat);
        }
        const result = ss.tricks[0];
        const attackWon = result.winnerIdx !== ctx.sdy.dealerIdx;
        if (attackWon) wins++;
        if (attackWon && result.winnerIdx !== playerIdx) mateWins++;
        signedPoints += result.points * (attackWon ? 1 : -1);
      }
      return { cards, teamWin: wins / assignments.length, mateWin: mateWins / assignments.length,
        signedPoints: signedPoints / assignments.length };
    }).filter(Boolean);
  }

  /**
   * 领出打分。
   * @param {object} state
   * @param {number} playerIdx
   * @param {Array<object>} cards
   * @returns {number}
   */
  _scoreLead(state, playerIdx, cards_, ctx) {
    // 三打一：庄家用增强领出；攻方保留基线节奏，并计入领单拆对的成本。
    if (ctx && ctx.sdy.isDealer) return this._scoreLeadSdy(state, playerIdx, cards_, ctx);
    const cfg = state.config;
    const ti = state.trumpInfo;
    const combo = parseCombo(cards_, ti, cfg);
    // 八张同点甩：整墩必赢（无人能压），自带分一锅端（8 个 10 = 80 分）——压倒性优先
    if (combo && combo.type === 'eight') return 80 + combo.points * 2;
    const myTeam = this._camp(state, playerIdx);
    const isDealerTeam = myTeam === 0;
    const hand = state.players[playerIdx].hand;
    const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
    let score = 0;
    let reserve = 0;

    // 末墩抠底意识：剩最后一墩（手牌=领出张数）且攻方 → 最大牌
    const isLastTrick = hand.length === cards_.length;
    const freeDiscard = ctx && this._unproductiveVoidLead(state, playerIdx, combo, ctx);
    // S27：庄家示缺、估着大家都没分、又没有队友示缺的门——不许主动攻（见文件头 S27）
    const banned = !!(FEAT_S27 && ctx && !ctx.sdy.isDealer && combo.type !== 'eight'
      && this._voidAttackBanned(state, playerIdx, combo.suit, ctx));
    if (isLastTrick && !isDealerTeam) {
      score += 50 + this._maxStrength(cards_, ti) / 100;
    }

    // 三打一攻方领出：末墩储备——剩墩 ≤5 时别把「剩余牌无敌」的大主领出去送墩，
    // 留着末墩将吃抠底（升级模式无记牌上下文，维持基线）
    if (ctx && !ctx.sdy.isDealer) {
      reserve = this._lastTrickReserve(state, playerIdx, cards_, ctx, pointsOf(cards_, cfg));
      score -= reserve;
      if (combo.type === 'single') score -= this._attackerPairCost(cards_, hand, ti, ctx);
      // 配合领出（v4，实测校准）：庄家示缺门的副牌 → 领空牌逼庄烧主
      // （三家主牌总量碾压一家，庄主耗尽即攻方收割；400 局同种子 A/B
      // 对比「避让缺门 58.8% → 逼烧主 43.0% 庄胜率」，方向相反收益巨大）；
      // 领分仍罚——被将吃等于白送庄家分。
      // 已无分且庄家能垫其他分门时撤去逼主加成；能杀不等于愿意杀。
      // S8（2026-12-04 用户指正）：源门已无分（remainingPoints=0）且庄家缺门
      // （将吃口）时，续出该门=白送庄家垫其他分门的短牌——庄家把短分门
      // 垫空后，攻方剩余分牌再无领出窗口，庄家用散主就能逐墩毙掉。
      // 对子/甩牌同样适用（不是只有单张）：无分门的结构领出只消耗自己
      // 的牌型资产，换不回任何东西。罚值按「其他门剩余分密度」加权——
      // 庄家可垫的分门越多，白送窗口越贵。
      if (!combo.isTrump && ctx.sdy.voids && ctx.sdy.voids.dealer.has(combo.suit)
          && (!FEAT_S6 || !['throw'].includes(combo.type)
            || !this._protectedThrow(combo, ctx))
          && !banned
          && (!FEAT_POINT_PLAN || this._dealerCanRuff(combo, ctx))) {
        score += (freeDiscard ? 0 : 6) - pointsOf(cards_, cfg) * 1.5;
        // S8：源门无分的结构续出惩罚（单/对/甩全覆盖）
        // v2（2026-12-07 用户二次指正）：阈值从 ===0 放宽到 ≤5——剩 0~5 分
        // 实质等价无分（攻方拿不满且 5 分内必有庄家将吃拦路）；并加
        // 连续性加重：上一墩同门刚无分领出过 → 「一直出」正是给庄家制造
        // 安全甩牌环境（庄家清短门/垫分门后攻方窗口全关），再罚 6。
        if (FEAT_S8 && ctx.knowledge && ctx.knowledge.consistent
            && ctx.knowledge.domains.get(combo.suit).remainingPoints <= 5) {
          const dealerSeat = ctx.sdy.dealerIdx;
          const feedWindows = ['S', 'H', 'C', 'D'].filter((s) => s !== combo.suit
            && ctx.knowledge.domains.get(s).remainingPoints > 0
            && ctx.knowledge.seats[dealerSeat].domains.get(s).count.max > 0).length;
          if (feedWindows > 0) {
            score -= 6 + feedWindows * 4; // 每个可被垫空的分门 +4；≥2 窗口时 14 分罚
            const last = (state.completedTricks || [])[(state.completedTricks || []).length - 1];
            if (last && last.leadPlayerIdx === playerIdx && last.leadCombo
                && last.leadCombo.suit === combo.suit && last.points === 0) {
              score -= 6; // 连续无分续送：庄家正在获得安全甩牌环境
            }
          }
        }
      }
      // （v6.3 负结果存档：主牌战已输时「大牌走墩」领出加成 +8 实测
      // a-new 40.0→41.8——大牌对子自带 10~20 分进隐性缺门将吃白送庄家，
      // 且挤掉实证 +8.8pp 的逼烧主节奏（烧庄主的将吃额度优于自己走墩）。
      // 大牌的正确用法是留着跟牌反压庄家的控牌领出，不是领出去送检。）
      // R2 甩牌风险管理：legalMoves 经 validateThrow 引擎真值校验，AI 甩牌
      // 永不罚分，唯一败法=缺门家结构将吃整墩夺走（实测 400 局攻方副牌甩牌
      // 36% 被庄家将吃夺墩、全是缺门将吃；但总暴露仅 ~0.25 分/局，整体期望
      // 仍为正——庄家已示缺门的甩牌按上方「领分仍罚」计价已够）。此处只
      // 补隐性缺门：按该门未见牌密度估（3 家共需 3n 张才能全跟），只罚带分
      // 甩牌。主牌域甩牌不可能被将吃（validateThrow 已保证无更大主牌单元）。
      if (FEAT_R2 && combo.type === 'throw' && !combo.isTrump
          && !(ctx.sdy.voids && ctx.sdy.voids.dealer.has(combo.suit))) {
        const ptsT = pointsOf(cards_, cfg);
        const list = ctx.di.byDomain.get(combo.suit);
        const unseenSuit = list ? list.reduce((s, e) => s + e.unseen, 0) : 0;
        const risk = Math.max(0, Math.min(1, 1 - unseenSuit / (3 * combo.n)));
        score -= ptsT * 1.5 * risk;
      }
      // S6（2026-11-27 用户指正+牌谱实证）：带对副甩的「无主对保护」。引擎
      // isEffectiveTrumpFollow 规定将吃甩牌须结构对应——对子槽要用主对压，庄家
      // 没有主对就压不住（单王/大主散张不能毙对子）。庄家已示缺门+公开证据
      // 表明其主对不足本甩的对子数（trumpPairThreats 或 _dealerCanRuff 上界）
      // → 带对甩牌的「领分仍罚」与 R2 将吃风险都应撤销，反而按对子数加成：
      // 牌谱里 ♠KKQQ/♥6644 类带对甩在庄家无主对时 100% 收墩（庄家垫大牌都
      // 没用），纯单张甩则被两张小主廉价将吃全灭——带对是闲家甩牌的护甲。
      if (FEAT_S6 && combo.type === 'throw' && !combo.isTrump && combo.units.length && !banned
          && ctx.sdy.voids && ctx.sdy.voids.dealer.has(combo.suit)) {
        const pairs = combo.units.reduce((n, u) => n + (u.type === 'single' ? 0 : u.cards.length / 2), 0);
        if (pairs > 0 && !this._dealerCanRuff(combo, ctx)) {
          score += pointsOf(cards_, cfg) * 1.5 + pairs * 6 + (combo.n >= 3 ? 4 : 0);
        }
      }
    }

    if (combo.isTrump) {
      // 主牌领出
      if (trumps.length > hand.length / 2) {
        score += 15; // 主多清主
      }
      if (combo.type === 'tractor') score += 12;
      if (combo.type === 'pair') score += 6;
      if (combo.type === 'pair' && cards_[0].rank === 'BJ') score += 12; // 对大王整对必赢：别拆成两单送墩
      if (combo.type === 'single' && cards_[0].rank === 'BJ') {
        if (FEAT_JOKER_RESERVE && cfg.gameMode === 'san_da_yi' && !isDealerTeam) {
          // 已有领出权，领大王是在花控制牌；与近末墩储备取较大成本，避免重复罚。
          const cost = this._jokerLeadCost(state, playerIdx, cards_);
          if (cost > 0) score -= Math.max(0, cost - reserve);
          else score += 8; // 主力不足时，保留原有大王锁墩用途。
        } else score += 8;
      }
      if (FEAT_JOKER_RESERVE && ctx && !isDealerTeam && combo.type === 'single'
          && hand.some((c) => c.rank === 'BJ')
          && !this._dealerCanBeat(combo, ctx)) score += this._trumpFeedValue(ctx) * 0.75;
    } else {
      // 副牌领出
      const domainCards_ = hand.filter((c) => domainOf(c, ti) === combo.suit);
      if (combo.type === 'tractor' && this._isBiggestInDomain(cards_, domainCards_, ti, cfg)) {
        score += 14; // 大拖几乎必赢
      }
      if (combo.type === 'pair' && this._isBiggestPair(cards_, domainCards_, ti)) {
        score += 10;
      }
      if (combo.type === 'single' && this._isBiggestSingle(cards_, domainCards_, ti)) {
        score += 7;
      }
      // 庄家方副牌领出倾向小牌（保控制）
      if (isDealerTeam && combo.type === 'single') {
        score += (14 - this._maxStrength(cards_, ti)) / 14 * 5;
      }
      // 分牌不领出（送分风险）；S6 保护成立的带对甩牌例外（不受将吃威胁）
      if (!(FEAT_S6 && !isDealerTeam && ctx && this._protectedThrow(combo, ctx))) {
        score -= pointsOf(cards_, cfg) / 2;
      }
    }
    if (ctx && !ctx.sdy.isDealer && FEAT_POINT_PLAN) {
      score += this._attackerLeadPlan(state, playerIdx, cards_, combo, ctx);
      if (!combo.isTrump && ctx.sdy.voids.dealer.has(combo.suit) && !freeDiscard && !banned) {
        // 风险/送分成本仍由上方计入；短门先清大牌，长门的合法甩牌按消耗张数加权。
        score += clearanceValue(cards_, hand, ti, ctx.throwCooperation);
        if (combo.type === 'throw' && hand.filter((c) => domainOf(c, ti) === combo.suit).length >= 4) {
          score += Math.min(12, (combo.n - 1) * 2);
        }
      }
      if (freeDiscard) score -= 8 + Math.min(8, (combo.n - 1) * 4);
    }
    // S27：不许主动攻的门，逼主加成、清障、甩牌张数加成都不给，另罚 S27_PEN（每多一张再加 4，最多 8）
    if (banned) score -= S27_PEN + Math.min(8, (combo.n - 1) * 4);
    // S26 领出：三家主牌打光、庄家手里还有主（trumpWatch）时，牌权让出去就再也将不回来——
    // 按「庄家夺不走这一墩」的概率加分：稳赢的先兑现，不把牌权领进庄家的将吃口。
    // 概率过 S26_HI 的都算稳赢、加满分，它们之间仍按原来的分排（带分的稳对子、稳甩不被单张 A 反超）；S26_LO 以下不加。
    if (FEAT_S26 && S26_LEAD && ctx && !ctx.sdy.isDealer && ctx.sdy.trumpWatch && ctx.knowledge
        && ctx.knowledge.consistent && !combo.isTrump && combo.type !== 'eight') {
      score += S26_W * this._leadSure(this._leadKeepProb(state, playerIdx, combo, ctx));
    }
    // S21 加分形态：没出过的副门优先领单张（攻方；庄家领出走 _scoreLeadSdy）
    if (FEAT_S21 && S21_MODE === 'bonus' && ctx && !ctx.sdy.isDealer && !isLastTrick) {
      score += this._freshSuitProbe(state, playerIdx, cards_, combo, ctx);
    }
    return score;
  }

  /**
   * S26：闲家这手领出庄家夺不走的概率。只用公开持牌范围和未见牌，不读庄家手牌和底牌。
   * 庄家夺墩只有两条路：缺门将吃（没有对应的主牌结构就吃不了）、同门有更大的同型单元；
   * 概率按「庄家手里 n 张是从未见牌里按比例抽的」估。甩牌候选已在公开视图上过 validateThrow，同门没人压得住。
   * @returns {number} 0~1
   */
  _leadKeepProb(state, playerIdx, combo, ctx) {
    const k = ctx.knowledge;
    const dealer = k.seats[ctx.sdy.dealerIdx].domains;
    const range = dealer.get(combo.suit);
    const pool = ctx.di.total, n = k.seats[ctx.sdy.dealerIdx].handCount; // 庄家剩几张是公开信息
    if (!(pool > 0) || !(n > 0) || n > pool) return 0;
    // 庄家这 n 张里，指定的 bad 张一张都没有的概率
    const noneOf = (bad) => {
      if (bad <= 0) return 1;
      if (pool - n < bad) return 0;
      let p = 1;
      for (let i = 0; i < bad; i++) p *= (pool - n - i) / (pool - i);
      return p;
    };
    let pVoid;
    if (range.count.min > 0) pVoid = 0;
    else if (range.count.max === 0) pVoid = 1;
    else pVoid = noneOf((ctx.di.byDomain.get(combo.suit) || []).reduce((s, e) => s + e.unseen, 0));
    let notBeaten = 1;
    if (combo.type === 'pair' || combo.type === 'tractor') {
      // 更大的对子要同一个牌键的两张都在庄家手里
      const keys = (ctx.di.byDomain.get(combo.suit) || [])
        .filter((e) => e.unseen >= 2 && e.s > combo.units[0].strength).length;
      notBeaten = Math.max(0, 1 - keys * (n / pool) * ((n - 1) / Math.max(1, pool - 1)));
    } else if (combo.type === 'single') {
      notBeaten = noneOf(this._unseenHigher(ctx.di, combo.suit, combo.units[0].strength));
    }
    const beatsIfVoid = this._dealerCanRuff(combo, ctx) ? 1 : 0;
    return Math.max(0, Math.min(1, 1 - (pVoid * beatsIfVoid + (1 - pVoid) * (1 - notBeaten))));
  }

  /** S26：留权概率折成「稳赢程度」——S26_LO 以下 0，S26_HI 以上 1，中间线性。 */
  _leadSure(keep) {
    return Math.max(0, Math.min(1, (keep - S26_LO) / (S26_HI - S26_LO)));
  }

  /** 单大王的后手/扣底机会成本。仅用自己的余牌，rollout也遵守同一储备原则。 */
  _jokerLeadCost(state, playerIdx, cards_) {
    const hand = state.players[playerIdx].hand;
    if (hand.length === 1) return 0;
    const ti = state.trumpInfo;
    const other = hand.filter((c) => c.id !== cards_[0].id && domainOf(c, ti) === 'TRUMP');
    const strong = other.length >= 3 && handUnits(other).some((cs) => cs.length === 2
      || strengthInDomain(cs[0], ti) >= 950);
    return strong ? 14 : 0;
  }

  /** 队友已公开无主时，估计其本墩能跑的最高分；估计不是保证，不读取队友手牌。 */
  _trumpFeedValue(ctx) {
    if (ctx.trumpFeedValue !== undefined) return ctx.trumpFeedValue;
    const k = ctx.knowledge;
    if (!k) return 0;
    const levels = [...new Set([...k.domains.values()].reduce((xs, d) =>
      xs.concat(d.entries.filter((e) => e.n > 0 && e.points > 0).map((e) => e.points)), []))].sort((a, b) => a - b);
    let feed = 0;
    for (let seat = 0; seat < 4; seat++) {
      if (seat === k.dealerIdx || k.seats[seat].domains.get('TRUMP').count.max > 0) continue;
      if (seat === k.viewerIdx) continue;
      let previous = 0;
      for (const points of levels) {
        let none = 1;
        for (const [dom, d] of k.domains) {
          if (dom === 'TRUMP' || !d.unseen) continue;
          const count = k.seats[seat].domains.get(dom).count.expected;
          const scoring = d.entries.reduce((n, e) => n + (e.points >= points ? e.n : 0), 0);
          none *= Math.pow(Math.max(0, 1 - scoring / d.unseen), count);
        }
        feed += (points - previous) * (1 - none);
        previous = points;
      }
    }
    ctx.trumpFeedValue = feed;
    return feed;
  }

  /**
   * 跟牌打分。
   * @param {object} state
   * @param {number} playerIdx
   * @param {Array<object>} cards
   * @returns {number}
   */
  _scoreFollow(state, playerIdx, cards_, ctx) {
    if (ctx) return this._scoreFollowSdy(state, playerIdx, cards_, ctx);
    const cfg = state.config;
    const ti = state.trumpInfo;
    const trick = state.currentTrick;
    const lead = trick.leadCombo;
    const myTeam = this._camp(state, playerIdx);
    const isLast = trick.plays.length === 3; // 我是末家

    const combo = parseCombo(cards_, ti, cfg);
    const pts = pointsOf(cards_, cfg);
    const trickPts = trick.plays.reduce((s, p) => s + pointsOf(p.cards, cfg), 0);
    const curWinnerTeam = this._currentWinnerTeam(state, trick, ti, cfg);
    const teamWinning = curWinnerTeam === myTeam;

    const canWin = this._wouldWin(state, trick, playerIdx, cards_, combo);

    let score = 0;
    if (canWin) {
      // 末家必赢 → 最大分收益
      if (isLast) {
        score += 30 + pts * 2 + trickPts;
      } else {
        // 非末家能赢：用最小能赢牌（省大牌）
        const strength = this._maxStrength(cards_, ti);
        score += 20 - strength / 100 + Math.min(pts, 10);
        // 中家已方领先且墩分高 → 大概率保留控制
        if (teamWinning && trickPts >= TRUMP_IN_THRESHOLD) score += 8;
      }
      // 攻方收分意识
      if (myTeam !== 0) {
        score += trickPts / 2 + pts;
      }
    } else {
      // 赢不了：垫牌策略
      const isTrumpPlay = cards_.every((c) => domainOf(c, ti) === 'TRUMP');
      if (isTrumpPlay) {
        score -= 20; // 浪费主牌
      }
      // 队友稳赢 → 喂分
      if (teamWinning) {
        score += pts * 1.5;
      } else {
        score -= pts; // 对手可能赢 → 不送分
      }
      // 垫最小
      score += (20 - this._maxStrength(cards_, ti)) / 20 * 6;
    }
    return score;
  }

  /* --------------------- 三打一增强：记牌 + 合同意识 --------------------- */

  /**
   * 决策上下文（每手牌构建一次）：记牌器 + 各域未见牌强度表 + 庄家得分形势。
   * 未见牌 = 全副牌 - 已出 - 我手牌（含底牌，视为在对手处，略保守但诚实——不偷看）。
   */
  _buildCtx(state, playerIdx) {
    const ti = state.trumpInfo;
    const mem = buildMemory(state, playerIdx);
    const di = { byDomain: new Map(), total: mem.remainingCount };
    const RANKS = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2'];
    const keys = [];
    ['S', 'H', 'C', 'D'].forEach((su) => RANKS.forEach((r) => keys.push({ suit: su, rank: r, isJoker: false })));
    keys.push({ suit: 'JOKER', rank: 'BJ', isJoker: true });
    keys.push({ suit: 'JOKER', rank: 'RJ', isJoker: true });
    keys.forEach((k) => {
      const unseen = mem.remainingOfKey(`${k.suit}-${k.rank}`);
      if (unseen <= 0) return;
      const fake = { suit: k.suit, rank: k.rank, isJoker: k.isJoker };
      const d = domainOf(fake, ti);
      if (!di.byDomain.has(d)) di.byDomain.set(d, []);
      di.byDomain.get(d).push({ s: strengthInDomain(fake, ti), unseen });
    });
    const sdy = this._sdyCtx(state, playerIdx);
    const knowledge = !sdy.isDealer && FEAT_POINT_PLAN ? buildPublicKnowledge(state, playerIdx, mem) : null;
    // 庄家沿用缺门视图；闲家采用含当前墩、半跟出尽证据的公开记牌。
    sdy.voids = this._voidsFromSeats(this._r5SeatVoids(state), sdy.dealerIdx);
    if (knowledge) sdy.voids = this._voidsFromSeats(knowledge.voids, sdy.dealerIdx);
    // 主牌战已输侦查（v6.3 满分防守触发器）：我无主 + 两队友都已示主牌
    // 缺门 + 庄家仍可能持主（其余主牌也可能在底牌）→ 提前防守庄家扫分。
    // 不等 180 分：抢回每一分，1 分破满分、need 分否决合同。
    const tv = this._trumpVoidSeats(state);
    const myTr = state.players[playerIdx].hand
      .filter((c) => domainOf(c, ti) === 'TRUMP').length;
    const mates = [0, 1, 2, 3].filter((s) => s !== playerIdx && s !== sdy.dealerIdx);
    const unseenTr = (di.byDomain.get('TRUMP') || []).reduce((s, e) => s + e.unseen, 0);
    // 主牌还有大单不等于还能毙对子；每个牌键分别计数，不能把不同花色的2凑成对。
    // 有对必跟对时，庄家在主对墩散跟过一次，就已证明此后没有主对。
    const dealerNoTrumpPair = tv[sdy.dealerIdx] || (state.config.mustFollowPairAsPair
      && (state.completedTricks || []).concat(state.currentTrick ? [state.currentTrick] : []).some((t) => {
        if (!t.leadCombo || t.leadCombo.type !== 'pair' || !t.leadCombo.isTrump
            || t.leadPlayerIdx === sdy.dealerIdx) return false;
        const p = t.plays.find((p) => p.playerIdx === sdy.dealerIdx);
        const combo = p && parseCombo(p.cards, ti, state.config);
        return p && (!combo || combo.type !== 'pair' || !combo.isTrump);
      }));
    sdy.trumpPairThreats = dealerNoTrumpPair ? 0 : this._unseenHigherPairs(di, 'TRUMP', -Infinity);
    if (knowledge) sdy.trumpPairThreats = knowledge.seats[sdy.dealerIdx].domains.get('TRUMP').pairs.max;
    sdy.trumpWatch = FEAT_SWEEP && !sdy.isDealer && myTr === 0 && unseenTr > 0
      && (knowledge
        ? knowledge.seats[sdy.dealerIdx].domains.get('TRUMP').count.max > 0
          && mates.every((s) => knowledge.seats[s].domains.get('TRUMP').count.max === 0)
        : mates.every((s) => tv[s]));
    const ctx = { mem, di, sdy, knowledge, pointValues: state.config.pointValues };
    // S26 护张：三家主牌打光时，记下手里每门「上面还有几张没出过的更大牌」的最大牌和它现有的护张数
    if (FEAT_S26 && S26_DISCARD && sdy.trumpWatch && knowledge) ctx.cover = this._coverPlan(state, playerIdx, ctx);
    ctx.throwCooperation = buildThrowCooperation(state, playerIdx, ctx);
    ctx.suitControl = buildSuitControl(state, playerIdx, ctx);
    ctx.suitControlSafeFeed = !!(state.currentTrick && state.currentTrick.plays.length
      && !sdy.isDealer && this._currentWinnerTeam(state, state.currentTrick, ti, state.config) === 1
      && this._teamLocked(state, playerIdx, ctx, state.currentTrick));
    return ctx;
  }

  /**
   * 已示主牌缺门（终身有效）：主牌领出墩上一张主都没跟 = 主牌缺门。
   * 与 _r5SeatVoids 的「整墩同门才算跟」判定不同：主牌墩只要含任意主牌
   * 即非缺门（半跟=手里有主），避开部分跟误判；独立成集不进 R3/R5 采样。
   */
  _trumpVoidSeats(state) {
    const ti = state.trumpInfo;
    const res = [false, false, false, false];
    (state.completedTricks || []).forEach((t) => {
      if (!t.leadCombo || !t.leadCombo.isTrump) return;
      t.plays.forEach((p) => {
        if (!p.cards.some((c) => domainOf(c, ti) === 'TRUMP')) res[p.playerIdx] = true;
      });
    });
    return res;
  }

  /**
   * 按席位缺门集 → 庄家/任意攻方两个聚合视图。
   * 缺门信息一经示出终身有效（三打一配合核心情报，见 _r5SeatVoids）。
   * @returns {{dealer:Set<string>, others:Set<string>}} 庄家缺门 / 任意攻方缺门
   */
  _voidsFromSeats(seatVoids, dealerIdx) {
    const res = { dealer: seatVoids[dealerIdx], others: new Set() };
    for (let s = 0; s < seatVoids.length; s++) {
      if (s !== dealerIdx) seatVoids[s].forEach((v) => res.others.add(v));
    }
    return res;
  }

  /** 庄家形势：dealerIdx / 已得分 / 距合同差 / 剩余手牌 */
  _sdyCtx(state, playerIdx) {
    const dealerIdx = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
    let dealerPts = (state.penaltyPoints && state.penaltyPoints.dealer) || 0;
    (state.completedTricks || []).forEach((t) => {
      if (t.winnerIdx === dealerIdx) dealerPts += t.points;
    });
    return {
      dealerIdx,
      isDealer: playerIdx === dealerIdx,
      dealerPts,
      need: (state.contractScore || 0) - dealerPts,
      handLen: state.players[playerIdx].hand.length
    };
  }

  /** 域内未见更强牌的张数（0 = 我这单元在剩余牌里已无对手） */
  _unseenHigher(di, domain, strength) {
    const list = di.byDomain.get(domain);
    if (!list) return 0;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      if (list[i].s > strength) n += list[i].unseen;
    }
    return n;
  }

  /** 未见牌中仍可能成对的更大牌键数；单张不能压对子。仅作保守威胁上界。 */
  _unseenHigherPairs(di, domain, strength) {
    return (di.byDomain.get(domain) || []).filter((e) => e.unseen >= 2 && e.s > strength).length;
  }

  /**
   * 闲家失去完整对子的机会成本：所有点数均保留基础价值；公开主对减少、
   * 同门更大潜在对子减少和临近末墩时更值得留。只看公开牌和自己的手牌，
   * 「可能还有主对」不等于断言庄家握有主对，未知底牌也保守算作未见牌。
   */
  _attackerPairCost(cards_, hand, ti, ctx) {
    if (!FEAT_ATTACKER_PAIR || !ctx || ctx.sdy.isDealer || cards_.length === hand.length) return 0;
    const played = new Set(cards_.map((c) => c.id));
    const groups = new Map();
    hand.forEach((c) => {
      const key = `${c.suit}-${c.rank}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    });
    let cost = 0;
    groups.forEach((list) => {
      const left = list.filter((c) => !played.has(c.id)).length;
      const lostPairs = Math.floor(list.length / 2) - Math.floor(left / 2);
      if (!lostPairs) return;
      const c = list[0], dom = domainOf(c, ti);
      let value = 7;
      value += Math.max(0, 3 - this._unseenHigherPairs(ctx.di, dom, strengthInDomain(c, ti)));
      if (dom !== 'TRUMP') value += Math.max(0, 4 - ctx.sdy.trumpPairThreats);
      if (hand.length <= 6) value += 3;
      cost += lostPairs * value;
    });
    return cost;
  }

  /** 组合的每个单元在剩余牌里都无更大者（副牌仍可能被将吃，配 _ruffFactor 折减） */
  _isSureCombo(combo, di) {
    if (!combo) return false;
    return combo.units.every((u) => this._unseenHigher(di, combo.suit, u.strength) === 0);
  }

  /** 副牌被将吃风险折减（0.4~1）：该门占剩余牌比例越低，缺门将吃概率越高 */
  _ruffFactor(di, domain) {
    const list = di.byDomain.get(domain);
    const inDom = list ? list.reduce((s, e) => s + e.unseen, 0) : 0;
    if (inDom === 0 || di.total === 0) return 1;
    return Math.max(0.4, Math.min(1, (inDom / di.total) * 3));
  }

  /** 只有上界确认为0/不足结构，才断言庄家不能毙；估计值不作为锁墩证据。 */
  _dealerCanRuff(combo, ctx) {
    if (!ctx.knowledge) return true;
    const dealer = ctx.knowledge.seats[ctx.sdy.dealerIdx].domains;
    const tr = dealer.get('TRUMP');
    if (combo.isTrump || dealer.get(combo.suit).count.min > 0 || tr.count.max < combo.n) return false;
    const pairsNeeded = combo.units.reduce((n, u) => n + (u.type === 'single' ? 0 : u.cards.length / 2), 0);
    return tr.pairs.max >= pairsNeeded;
  }

  /**
   * S6：本甩牌是否受「无主对保护」——含对子、庄家已示缺门、且庄家主对
   * 上界不足以覆盖甩牌对子数（isEffectiveTrumpFollow 的结构对应要求对子槽
   * 必须主对压）。满足时庄家唯一将吃通道被规则封死，整墩攻方必收。
   */
  _protectedThrow(combo, ctx) {
    if (!combo.units || !combo.units.length) return false;
    const pairs = combo.units.reduce((n, u) => n + (u.type === 'single' ? 0 : u.cards.length / 2), 0);
    return pairs > 0 && !this._dealerCanRuff(combo, ctx);
  }

  /** 保守判断庄家是否仍可能压住单张/对子；甩牌等复杂结构不作额外锁墩承诺。
   *  跨域混垫（主+副、两门副牌）没有牌型（parseCombo 为 null），同样按「可能被压」处理——
   *  接力比较集里的混垫候选曾让这里直接读 null.type 抛错，AI 该手出不了牌。 */
  _dealerCanBeat(combo, ctx) {
    if (!combo || !ctx.knowledge || !['single', 'pair'].includes(combo.type)) return true;
    const dom = ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get(combo.suit);
    const enough = combo.type === 'pair' ? dom.pairs.max > 0 : dom.count.max > 0;
    const higher = combo.type === 'pair'
      ? this._unseenHigherPairs(ctx.di, combo.suit, combo.units[0].strength)
      : this._unseenHigher(ctx.di, combo.suit, combo.units[0].strength);
    return (enough && higher > 0) || (!combo.isTrump && this._dealerCanRuff(combo, ctx));
  }

  _constrainPublicGroups(ctx, groups) {
    if (!ctx.knowledge) return;
    for (const g of groups) {
      g.voids = new Set([...g.voids, ...ctx.knowledge.voids[g.seat]]);
      if (ctx.knowledge.consistent) g.domains = ctx.knowledge.seats[g.seat].domains;
    }
  }

  _attackerLeadPlan(state, playerIdx, cards_, combo, ctx) {
    if (!ctx.knowledge || combo.isTrump) return 0;
    const pts = pointsOf(cards_, state.config);
    // S6：受无主对保护的带对甩牌（庄家缺门+主对不足）整墩攻方必收，
    // 与「确认庄家压不住的单/对」同属安全跑分通道。
    if (FEAT_S6 && combo.type === 'throw' && this._protectedThrow(combo, ctx)) {
      const dom = ctx.knowledge.domains.get(combo.suit);
      return pts * 1.25 + (dom.remainingPoints > 0 ? 3 : 0);
    }
    if (!['single', 'pair'].includes(combo.type)) return 0;
    const dom = ctx.knowledge.domains.get(combo.suit);
    if (!this._dealerCanBeat(combo, ctx)) {
      // 确认主牌/主对不足时及时跑分；未见分含未知底牌，不能当作队友必有分。
      return pts * 1.25 + (dom.remainingPoints > 0 ? 3 : 0);
    }
    return 0;
  }

  /** S21 在这一局是否生效：加分形态处处生效；换牌 / 出 A 形态看 _freshSuitSwapOn */
  _s21AppliesToGame(state, playerIdx) {
    return FEAT_S21 && (S21_MODE === 'bonus' || this._freshSuitSwapOn(state, playerIdx));
  }

  /**
   * S21 出 A 形态：闲家在领出、座位在 AI_S21_SEATS 里（缺省三个座位都出）、手里有「到这一手为止一张都没出过」的副门的 A，
   * 就先出 A（两张 A 都在手里就出对 A）。返回要出的牌，不适用返回 null。
   * 只用记牌器和自己的手牌；庄家已示缺的那门不出（A 会被将吃）。
   * 座位按出牌顺序算：庄家的下家（庄家这一墩末家）是 3，上家（庄家第 2 个出）是 1，对家是 2。
   */
  _s21AceLead(state, playerIdx, ctx) {
    if (!(FEAT_S21 && S21_ACE) || !ctx || ctx.sdy.isDealer || this.difficulty === 'easy') return null;
    const trick = state.currentTrick;
    if ((trick && trick.plays.length) || !this._freshSuitSwapOn(state, playerIdx)) return null;
    const order = state.playOrder || [0, 1, 2, 3];
    const k = (order.indexOf(state.dealerIdx) - order.indexOf(playerIdx) + order.length) % order.length;
    if (!S21_SEATS.includes(String(k))) return null;
    const ti = state.trumpInfo, hand = state.players[playerIdx].hand;
    for (const suit of ['S', 'H', 'C', 'D']) {
      if (suit === ti.trumpSuit || ctx.mem.playedByDomain[suit] !== 0) continue;
      if (ctx.sdy.voids && ctx.sdy.voids.dealer.has(suit)) continue;
      const aces = hand.filter((c) => !c.isJoker && c.suit === suit && c.rank === 'A');
      if (aces.length) return aces.slice(0, 2);
    }
    return null;
  }

  /** S21 自己定的领出：出 A 形态下这张就是 _s21AceLead 要出的牌；换牌 / 加分形态下这张单张是探子 */
  _s21OwnLead(state, playerIdx, pick, ctx) {
    const key = (cs) => cs.map((c) => c.id).sort().join('+');
    const ace = this._s21AceLead(state, playerIdx, ctx);
    if (ace && key(ace) === key(pick)) return true;
    return this._freshSuitProbe(state, playerIdx, pick, parseCombo(pick, state.trumpInfo, state.config), ctx) > 0;
  }

  /** S21 换牌形态在这一手是否参与：这一局生效、是换牌形态、闲家在领出 */
  _s21SwapDecides(state, playerIdx, ctx, isLead) {
    return !!(FEAT_S21 && S21_SWAP && isLead && ctx && !ctx.sdy.isDealer && this.difficulty !== 'easy'
      && this._freshSuitSwapOn(state, playerIdx));
  }

  /** S21（换牌 / 出 A 形态）在哪些局生效：这里只有 AI_S21_ALL=1 才开；线上闲家（strategy-shared.js）另在真人独自坐庄时开（都要 AI_S21 没关） */
  _freshSuitSwapOn(state, playerIdx) {
    return S21_ALL;
  }

  /**
   * S21：没出过的副门里，这张单张是不是该门的「探子」。是则返回正数（加分形态下是加的分，换牌形态下只作标记），其余返回 0。
   * 探子 = 该门手里最小的无分散单（AI_S21_TOP 时是最大的；不拆自己的对、不带分）。
   * 「没出过」= 到这一手为止全场没出过这门副牌的任何一张（含垫牌）。
   * 只用记牌器和自己的手牌；加分形态另按公开估计的庄家对子数决定先探哪一门。
   */
  _freshSuitProbe(state, playerIdx, cards_, combo, ctx) {
    if (!FEAT_S21 || S21_ACE || !ctx || !combo || ctx.sdy.isDealer || combo.isTrump || combo.type !== 'single') return 0;
    const hand = state.players[playerIdx].hand;
    if (hand.length <= 1 || ctx.mem.playedByDomain[combo.suit] !== 0) return 0;
    const ti = state.trumpInfo;
    const mine = hand.filter((h) => domainOf(h, ti) === combo.suit);
    const probe = mine.filter((h) => pointValue(h, state.config) === 0 && !mine.some((o) => o !== h && o.rank === h.rank))
      .reduce((a, h) => (!a || (S21_TOP ? strengthInDomain(h, ti) > strengthInDomain(a, ti)
        : strengthInDomain(h, ti) < strengthInDomain(a, ti)) ? h : a), null);
    if (!probe || probe !== cards_[0]) return 0;
    if (S21_SWAP) return 1;
    const range = ctx.knowledge && ctx.knowledge.consistent
      ? ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get(combo.suit) : null;
    return S21_BONUS + 2 * (range ? range.pairs.expected : 0.5);
  }

  /**
   * S20：这手领出下两个队友有没有分可跑（估计值；0 = 不适用或无分可跑）。须同时满足：
   *  ① 本家主牌 ≤ S20_TRUMPS——已没法靠主牌控场/毙牌，领出的价值就是给队友开跑分墩；
   *  ② 副牌对子或含对的甩牌，且庄家夺不走：对子看 _dealerCanBeat（同门更大对与主对
   *     将吃的上界都不够）；甩牌候选已在公开视图上过 validateThrow（同门无人能压），
   *     只须排除将吃（_dealerCanRuff）；
   *  ③ 该门对队友还有分可跑。
   * 只用公开持牌范围估计，不读队友手牌；估计值只作门槛，不用来给候选排序。
   */
  _pairRunPoints(state, playerIdx, cards_, combo, ctx) {
    const k = ctx && ctx.knowledge, ti = state.trumpInfo;
    if (!FEAT_S20 || !k || !k.consistent || combo.isTrump) return 0;
    if (state.players[playerIdx].hand.filter((c) => domainOf(c, ti) === 'TRUMP').length > S20_TRUMPS) return 0;
    const leadPairs = combo.units.reduce((n, u) => n + (u.type === 'single' ? 0 : u.cards.length / 2), 0);
    if (combo.type === 'pair') {
      if (this._dealerCanBeat(combo, ctx)) return 0;
    } else if (combo.type === 'throw') {
      if (!leadPairs || this._dealerCanRuff(combo, ctx)) return 0;
    } else return 0;
    if (!ctx.pairRun) ctx.pairRun = new Map();
    const key = `${combo.suit}:${combo.n}`;
    if (!ctx.pairRun.has(key)) ctx.pairRun.set(key, this._mateRunEstimate(k, playerIdx, ctx.sdy.dealerIdx, combo.suit, combo.n));
    return ctx.pairRun.get(key);
  }

  /**
   * 两个队友在一墩 n 张的领出上能跑的分（上界性质的估计）：有该门须跟该门，按他在该门
   * 未见牌里的期望份额折算该门未见分；已示缺的可自由垫，按其余各门未见分的期望份额估他
   * 手里的分。每家最多 min(n, 持牌数) 张分牌；随 n 不减。
   */
  _mateRunEstimate(k, viewerIdx, dealerIdx, suit, n) {
    const dom = k.domains.get(suit);
    let total = 0;
    for (let seat = 0; seat < 4; seat++) {
      if (seat === viewerIdx || seat === dealerIdx) continue;
      const ranges = k.seats[seat].domains, range = ranges.get(suit);
      if (range.count.max === 0) {
        let held = 0;
        for (const [d, dm] of k.domains) {
          if (d !== suit && dm.unseen) held += dm.unseenPoints * ranges.get(d).count.expected / dm.unseen;
        }
        total += Math.min(n * 10, held);
      } else {
        const expected = range.count.expected;
        const held = dom.unseen ? dom.unseenPoints * expected / dom.unseen : 0;
        total += Math.min(Math.min(n, expected) * 10, held);
      }
    }
    return total;
  }

  /** 这手领出庄家是否夺得住：对子/单张看 _dealerCanBeat；甩牌已在公开视图上确认同门无人能压，只看将吃。 */
  _leadBeatable(state, cards, ctx) {
    const combo = parseCombo(cards, state.trumpInfo, state.config);
    return combo.type === 'throw' ? this._dealerCanRuff(combo, ctx) : this._dealerCanBeat(combo, ctx);
  }

  /**
   * S20 在这一手是否参与：闲家领出，且不在「合同未定的最后 S20_LATE_HANDS 张」里。那一段闲家的推演以
   * 破合同为目标（R5 残局求解；R3 在 3~10 张运行，闲家领出走胜率目标或 S9 关键领出），这一墩多跑
   * 几分不是关键。固定残局（tests/fixtures/ai-contract-replays.json seed 429）：推演选的单张被换成
   * 对子，闲家由胜转负。AI_S20_LATE=1 照插（对照用）。
   */
  _pairRunApplies(state, playerIdx, ctx) {
    if (!FEAT_S20 || !ctx || ctx.sdy.isDealer) return false;
    if (S20_LATE) return true;
    return !(ctx.sdy.need > 0 && ctx.sdy.need <= this._remainingPoints(state, ctx)
      && state.players[playerIdx].hand.length <= S20_LATE_HANDS);
  }

  /**
   * S20 收尾：局面适用（有 _pairRunPoints > 0 的候选）而前面的打分/推演最终选了别的领出时，改成这些
   * 候选里原打分最高的一手——只在对子/带对甩与别的领出之间分先后，同类内部仍按原打分（含末墩
   * 储备），不按跑分估计重排。现有选择本身已是庄家压不住的领出（如大王）时默认不插手。
   */
  _pairRunLead(state, playerIdx, ctx, candidates, pick) {
    if (!this._pairRunApplies(state, playerIdx, ctx)) return pick;
    const ti = state.trumpInfo, cfg = state.config;
    const safe = candidates.filter((cs) => this._pairRunPoints(state, playerIdx, cs, parseCombo(cs, ti, cfg), ctx) > 0);
    if (!safe.length || safe.some((cs) => playKey(cs) === playKey(pick))) return pick;
    if (!S20_SURE && !this._leadBeatable(state, pick, ctx)) return pick;
    const score = (cs) => this._scoreLead(state, playerIdx, cs, ctx);
    return safe.reduce((best, cs) => (score(cs) > score(best) ? cs : best));
  }

  /** 这手领出是否属于 S20 的对子跑分（局面适用、庄家压不住、队友有分可跑的副对/带对甩）；只用于让 S18 不再改写它。 */
  _isPairRunLead(state, playerIdx, cards) {
    try {
      const ctx = this._buildCtx(state, playerIdx);
      return this._pairRunApplies(state, playerIdx, ctx)
        && this._pairRunPoints(state, playerIdx, cards, parseCombo(cards, state.trumpInfo, state.config), ctx) > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * S22：牌权价值。同一组符合公开约束的采样里，各家手里的单元（对子整组、散单各一组，同一张牌只算一次）庄家压不住的个数，
   * 对采样取平均；庄家一侧对称地算三家闲家都压不住的单元。自己用真实手牌、队友和庄家用采样，量纲一致。
   * 只用公开信息：别人的张数由自己的手牌和本墩已出张数推，不读队友手牌和底牌。每次决策只算一次（缓存在 ctx 上）。
   * @returns {{seats: Map<number, number>, value: Function, me: number, mates: number[], dealerIdx: number,
   *            assignments: Array, groups: Array, after: Function}|null} after(cards)：自己出掉这手后的牌权价值
   */
  _leadPower(state, playerIdx, ctx) {
    if (ctx.leadPower !== undefined) return ctx.leadPower;
    ctx.leadPower = null; // 先置空：下面任何一步不成立都不重算
    try {
      const cfg = state.config, ti = state.trumpInfo, hand = state.players[playerIdx].hand;
      const dealerIdx = ctx.sdy.dealerIdx, trick = state.currentTrick;
      if (!ctx.knowledge || !ctx.knowledge.consistent || hand.length < 3) return null;
      const seatVoids = this._r5SeatVoids(state), trumpVoids = this._trumpVoidSeats(state);
      const groups = [];
      for (let seat = 0; seat < 4; seat++) {
        if (seat === playerIdx) continue;
        const voids = new Set(seatVoids[seat]);
        if (trumpVoids[seat]) voids.add('TRUMP');
        groups.push({ seat, size: hand.length - (trick && trick.plays.some((p) => p.playerIdx === seat) ? trick.leadCombo.n : 0), voids });
      }
      this._constrainPublicGroups(ctx, groups);
      const unseen = this._r5UnseenCards(state, playerIdx);
      if (unseen.length !== groups.reduce((n, g) => n + g.size, 0) + cfg.bottomCards) return null;
      const assignments = this._r5Assignments(unseen, groups, ti, S22_SAMPLES, this._beliefSpec(ctx, groups));
      if (!assignments.length) return null;
      const mates = groups.filter((g) => g.seat !== dealerIdx).map((g) => g.seat);
      const gi = groups.findIndex((g) => g.seat === dealerIdx);
      const sums = new Map([[playerIdx, 0], [dealerIdx, 0], ...mates.map((m) => [m, 0])]);
      const dealers = assignments.map((asg) => asg.hands[gi]);
      assignments.forEach((asg) => {
        const bySeat = new Map(groups.map((g, i) => [g.seat, asg.hands[i]]));
        const dealerHand = bySeat.get(dealerIdx);
        sums.set(playerIdx, sums.get(playerIdx) + this._s22Value(hand, [dealerHand], ti, cfg));
        mates.forEach((m) => sums.set(m, sums.get(m) + this._s22Value(bySeat.get(m), [dealerHand], ti, cfg)));
        sums.set(dealerIdx, sums.get(dealerIdx) + this._s22Value(dealerHand, [hand, ...mates.map((m) => bySeat.get(m))], ti, cfg));
      });
      const seats = new Map([...sums].map(([seat, v]) => [seat, v / assignments.length]));
      const after = (cards) => {
        const ids = new Set(cards.map((c) => c.id)), rest = hand.filter((c) => !ids.has(c.id));
        return dealers.reduce((n, d) => n + this._s22Value(rest, [d], ti, cfg), 0) / dealers.length;
      };
      ctx.leadPower = { seats, value: (seat) => seats.get(seat), me: seats.get(playerIdx), mates, dealerIdx,
        assignments, groups, after };
      return ctx.leadPower;
    } catch (e) {
      return null;
    }
  }

  /** S22：一手牌的牌权价值 = 庄家（threats）压不住的单元数 + 带分的那些单元再按分加一点（S22_PTS_W） */
  _s22Value(hand, threats, ti, cfg) {
    let v = 0;
    for (const cs of leadUnits(hand)) if (this._unitUnbeatable(cs, threats, ti)) v += 1 + S22_PTS_W * pointsOf(cs, cfg);
    return v;
  }

  /** 这组牌（单张或对子）领出去，threats（每家一手牌）都压不住：同门没有更大的同型单元，缺门的也没有对应的主牌可毙。 */
  _unitUnbeatable(cs, threats, ti) {
    const dom = domainOf(cs[0], ti), s = strengthInDomain(cs[0], ti), pair = cs.length === 2;
    const twins = (list, c) => list.some((o) => o !== c && o.suit === c.suit && o.rank === c.rank);
    for (const hand of threats) {
      const same = hand.filter((c) => domainOf(c, ti) === dom);
      if (same.length) {
        if (same.some((c) => strengthInDomain(c, ti) > s && (!pair || twins(same, c)))) return false;
      } else if (dom !== 'TRUMP') {
        const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
        if (pair ? trumps.some((c) => twins(trumps, c)) : trumps.length) return false;
      }
    }
    return true;
  }

  /**
   * S22 领出让牌（用户原话的直译）：「自己没实力的时候，想到某个队友有强牌但拿不到牌权，就想办法让他拿到下一轮的牌权」。
   * 自己的牌权价值不超过 S22_WEAK、某个队友高出的差 ≥ S22_GAP 时，在合法领出里挑一手这个队友接得住的——按 _leadPower 的
   * 同一组采样，他在这一门有庄家压不住、又比这手大的单元，这样的采样占到 S22_P 以上；几手都接得住就取原打分最高的，
   * 且不能比原领出多带分、打分低过 S22_TOL。原领出本来就送得到（同样口径）就不动。
   * 只在手牌 > S22_MIN_HAND 张时做：之后的领出有 R3 推演和 R5 搜索。返回改出的牌；不改变出牌时返回 null。
   */
  _handoffLead(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S22 || !S22_LEAD) return null;
    const hand = state.players[playerIdx].hand, ti = state.trumpInfo, cfg = state.config;
    if (hand.length <= S22_MIN_HAND || candidates.length < 2) return null;
    const power = this._leadPower(state, playerIdx, ctx);
    if (!power || power.me > S22_WEAK) return null;
    const strong = power.mates.filter((m) => power.value(m) >= power.me + S22_GAP);
    if (!strong.length) return null;
    const gi = power.groups.findIndex((g) => g.seat === power.dealerIdx);
    const dom = (cs) => domainOf(cs[0], ti), str = (cs) => strengthInDomain(cs[0], ti);
    // 每个采样里，强队友手里「庄家压不住」的单元
    const catchers = power.assignments.map((asg) => strong.map((m) => leadUnits(asg.hands[power.groups.findIndex((g) => g.seat === m)])
      .filter((cs) => this._unitUnbeatable(cs, [asg.hands[gi]], ti))).filter((units) => units.length));
    const canCatch = (cs) => catchers.filter((list) => list.some((units) => units.some((u) => u.length === cs.length
      && dom(u) === dom(cs) && str(u) > str(cs)))).length / catchers.length;
    if (canCatch(pick) >= S22_P) return null; // 原领出本来就送得到
    const baseScore = this._scoreLead(state, playerIdx, pick, ctx), basePts = pointsOf(pick, cfg);
    let best = null, bestScore = baseScore - S22_TOL;
    for (const cs of candidates) {
      const co = parseCombo(cs, ti, cfg);
      if (!co || !['single', 'pair'].includes(co.type) || pointsOf(cs, cfg) > basePts || canCatch(cs) < S22_P) continue;
      const s = this._scoreLead(state, playerIdx, cs, ctx);
      if (s > bestScore) { bestScore = s; best = cs; }
    }
    return best;
  }

  /**
   * S22 跟牌让牌：本墩已锁定归闲家、队友在压，本家这手（不带分的超压）会把牌权抢过来，而队友的牌权价值比自己出完这手后
   * 高 ≥ S22_GAP 时，改成不赢这墩的跟法里打分最高的。队友的牌力只能估计，自己的是确切的。
   * 只管不带分的超压：带分的那手本意在落袋，拿确定的分换牌权不在这里做。返回改出的牌；不改变出牌时返回 null。
   */
  _handoffFollow(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S22 || !S22_FOLLOW) return null;
    const trick = state.currentTrick, ti = state.trumpInfo, cfg = state.config;
    if (!trick || !trick.plays.length) return null;
    const winner = this._currentWinnerPlay(state, trick, ti, cfg), hand = state.players[playerIdx].hand;
    if (!winner || winner.playerIdx === playerIdx || winner.playerIdx === ctx.sdy.dealerIdx
        || hand.length <= trick.leadCombo.n || pointsOf(pick, cfg) > 0
        || !this._teamLocked(state, playerIdx, ctx, trick)
        || !this._wouldWin(state, trick, playerIdx, pick, parseCombo(pick, ti, cfg))) return null;
    const power = this._leadPower(state, playerIdx, ctx);
    if (!power || power.value(winner.playerIdx) < power.after(pick) + S22_GAP) return null;
    const ducks = candidates.filter((cs) => !this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)));
    if (!ducks.length) return null;
    return ducks.reduce((best, cs) => this._scoreFollow(state, playerIdx, cs, ctx) > this._scoreFollow(state, playerIdx, best, ctx) + 1e-9 ? cs : best);
  }

  /**
   * S23：本家手里「这一墩打完就是这门最大」的副牌，返回 id 集合。没出过的牌里既没有比它大的，也没有和它同点数的另一张
   * （同大不压先出）；只算庄家没示缺、公开还可能持有的门。只用记牌器和公开持牌范围。
   */
  _sureTopCards(state, playerIdx, ctx, suit) {
    const ids = new Set(), ti = state.trumpInfo, hand = state.players[playerIdx].hand;
    if (!ctx.knowledge || !ctx.knowledge.consistent || ctx.sdy.voids.dealer.has(suit)) return ids;
    if (ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get(suit).count.max <= 0) return ids;
    hand.forEach((c) => {
      if (domainOf(c, ti) === 'TRUMP' || c.suit !== suit) return;
      // 同点数的另一张不在场上了（已出，或两张都在我手里）：之后没人能用「先出」压我
      if (ctx.mem.remainingOfKey(`${c.suit}-${c.rank}`) !== 0) return;
      if (this._unseenHigher(ctx.di, suit, strengthInDomain(c, ti)) > 0) return;
      ids.add(c.id);
    });
    return ids;
  }

  /**
   * S25 末家几张牌都能赢下这一墩时出最小的那张：本家是末家、pick 能赢这一墩、另有牌面分相同、也能赢、牌力更小
   * （要拆对的按 _attackerPairCost 折成牌力比较）的合法跟法时，换成牌力最小的那一手。
   * 只在「同样能赢、同样带分」的出法之间挑，不改变「赢不赢这一墩」「出不出分牌」。返回改出的牌；不改变时返回原选择。
   */
  _cheapestWinner(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S25) return pick;
    const ti = state.trumpInfo, cfg = state.config, trick = state.currentTrick;
    if (!trick || trick.plays.length !== 3) return pick;
    if (!this._wouldWin(state, trick, playerIdx, pick, parseCombo(pick, ti, cfg))) return pick;
    const hand = state.players[playerIdx].hand;
    const power = (cards_) => this._maxStrength(cards_, ti) + (S25_PAIR ? this._attackerPairCost(cards_, hand, ti, ctx) * 100 : 0);
    const pickPts = pointsOf(pick, cfg);
    let best = null, bestPower = power(pick);
    for (const cs of candidates) {
      if (pointsOf(cs, cfg) !== pickPts) continue;
      const p = power(cs);
      if (p >= bestPower || !this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg))) continue;
      best = cs; bestPower = p;
    }
    return best || pick;
  }

  /**
   * S23 输墩不垫现成的必赢牌：庄家领副牌单张、这一墩归庄家且本家赢不了、庄家手里还剩 ≤ S23_DEALER_MAX 张时，
   * 原选择垫掉了 _sureTopCards 里的牌，就改成不垫的合法跟法里贪心分最高的一手，多送的分不超过 S23_MAX_PTS。返回改出的牌；不改变时返回原选择。
   */
  _keepSureTop(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S23) return pick;
    const ti = state.trumpInfo, cfg = state.config, trick = state.currentTrick;
    if (!trick || !trick.plays.length || trick.leadPlayerIdx !== ctx.sdy.dealerIdx) return pick;
    if (trick.leadCombo.isTrump || !(trick.leadCombo.type === 'single' || (S23_PAIR && trick.leadCombo.type === 'pair'))) return pick;
    // 庄家剩牌数按公开信息算：本家还没出这一墩，各家墩前张数相同，庄家已经出了领出的 n 张（不读庄家的手牌对象）
    if (state.players[playerIdx].hand.length - trick.leadCombo.n > S23_DEALER_MAX) return pick;
    // 队友在压、或本家自己能赢：这一墩不归庄家，垫牌照原打分
    if (this._currentWinnerTeam(state, trick, ti, cfg) !== 0) return pick;
    if (candidates.some((cs) => this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)))) return pick;
    const suits = S23_SCOPE === 'led' ? [trick.leadCombo.suit] : ['S', 'H', 'C', 'D'];
    const tops = new Set();
    suits.forEach((s) => this._sureTopCards(state, playerIdx, ctx, s).forEach((id) => tops.add(id)));
    if (!tops.size || !pick.some((c) => tops.has(c.id))) return pick;
    const pickPts = pointsOf(pick, cfg);
    const keep = candidates.filter((cs) => !cs.some((c) => tops.has(c.id)) && pointsOf(cs, cfg) <= pickPts + S23_MAX_PTS);
    if (!keep.length) return pick;
    return keep.reduce((best, cs) => this._scoreFollow(state, playerIdx, cs, ctx) > this._scoreFollow(state, playerIdx, best, ctx) + 1e-9 ? cs : best);
  }

  /**
   * S26 跟牌（接在 S23 后面）：三家主牌打光、庄家手里还有主（trumpWatch）时，S23 的条件放宽——庄家领副牌单张或对子（不看庄家还剩
   * 几张）、这一墩归庄家且本家赢不了，原选择垫掉了 _sureTopCards 里这一门的牌，就改成不垫的合法跟法里贪心分最高的一手，
   * 多送的分不超过 S26_MAX_PTS。三家都没主，这张顶张是之后唯一还能从庄家手里赢回一墩、拿回牌权的牌。
   * 返回改出的牌；不改变时返回原选择。
   */
  _keepTopNoTrump(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S26 || !S26_FOLLOW) return pick;
    const ti = state.trumpInfo, cfg = state.config, trick = state.currentTrick;
    if (!trick || !trick.plays.length || !ctx.sdy.trumpWatch) return pick;
    if (trick.leadPlayerIdx !== ctx.sdy.dealerIdx || trick.leadCombo.isTrump) return pick;
    if (!(trick.leadCombo.type === 'single' || trick.leadCombo.type === 'pair')) return pick;
    if (this._currentWinnerTeam(state, trick, ti, cfg) !== 0) return pick;
    if (candidates.some((cs) => this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)))) return pick;
    const tops = this._sureTopCards(state, playerIdx, ctx, trick.leadCombo.suit);
    if (!tops.size || !pick.some((c) => tops.has(c.id))) return pick;
    const pickPts = pointsOf(pick, cfg);
    const keep = candidates.filter((cs) => !cs.some((c) => tops.has(c.id)) && pointsOf(cs, cfg) <= pickPts + S26_MAX_PTS);
    if (!keep.length) return pick;
    return keep.reduce((best, cs) => this._scoreFollow(state, playerIdx, cs, ctx) > this._scoreFollow(state, playerIdx, best, ctx) + 1e-9 ? cs : best);
  }

  _cashPlan(state, playerIdx, cards_, ctx) {
    if (!FEAT_ENTRY_PLAN || !ctx.knowledge) return { points: 0, runs: [], safe: [] };
    const key = playKey(cards_);
    if (!ctx.cashPlans) ctx.cashPlans = new Map();
    if (!ctx.cashPlans.has(key)) {
      const ids = new Set(cards_.map((c) => c.id));
      ctx.cashPlans.set(key, cashPlan(state.players[playerIdx].hand.filter((c) => !ids.has(c.id)),
        state.trumpInfo, state.config, (combo) => this._dealerCanBeat(combo, ctx)));
    }
    return ctx.cashPlans.get(key);
  }

  /** 总剩余分包括自己手牌、当前墩和未知底牌；已完成墩才永久离开牌池。 */
  _remainingPoints(state, ctx) {
    return Math.max(0, ctx.mem.totalPoints
      - (state.completedTricks || []).reduce((n, t) => n + t.points, 0));
  }

  _beliefSpec(ctx, groups) {
    if (!FEAT_BOTTOM_BELIEF || !ctx.knowledge || !ctx.knowledge.consistent) return null;
    const groupIdx = groups.findIndex((g) => g.seat === ctx.sdy.dealerIdx);
    return { groupIdx,
      target: FEAT_R4 ? ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get('TRUMP').count.expected : null,
      bottomTarget: ctx.knowledge.bottom.points.expected,
      bottomTrumpTarget: ctx.knowledge.bottom.domains.get('TRUMP').expected,
      pointValues: ctx.pointValues };
  }

  /** 无分的副牌门不再拼大控制；夺回领出权能立即跑分、或已到末墩时仍值得争。 */
  _drySuitControlCost(state, playerIdx, cards_, ctx) {
    if (!ctx.knowledge) return 0;
    const lead = state.currentTrick.leadCombo, hand = state.players[playerIdx].hand;
    if (lead.isTrump || hand.length <= lead.n
        || ctx.knowledge.domains.get(lead.suit).remainingPoints > 0) return 0;
    let cashable = this._cashPlan(state, playerIdx, cards_, ctx).points;
    if (!FEAT_ENTRY_PLAN) for (const c of hand) {
      if (cards_.some((p) => p.id === c.id) || domainOf(c, state.trumpInfo) === 'TRUMP') continue;
      const pts = pointValue(c, state.config);
      if (pts && !this._dealerCanBeat(parseCombo([c], state.trumpInfo, state.config), ctx)) cashable += pts;
    }
    const cost = cards_.some((c) => domainOf(c, state.trumpInfo) === 'TRUMP') ? 24 : 18;
    return Math.max(0, cost - cashable);
  }

  /**
   * 末墩储备惩罚（三打一攻方）：底分归末墩赢家 ×1，庄家埋底几乎必埋分，
   * 攻方为末墩留住大主、顶主对，以及庄家无更大副对/无主对可毙的副牌对。
   * 按自己单/对结构估计剩余出牌次数；副对还须保有接手入口。
   * 罚 = max(0, 期望底分 - 本墩分) × 接近度；领出时也计入候选自带分。
   * 底分先验受未知底牌容量、各门范围和剩余分约束；末墩本身不省牌。
   * S28：生效窗口放宽到 S28_TRICKS 次领出，主牌只认真顶主（S28_HI），能甩的带对副牌牌型也算末墩赢牌（_s28On）。
   */
  _lastTrickReserve(state, playerIdx, cards_, ctx, trickValue) {
    if (!ctx) return 0;
    const s28 = FEAT_S28 && this._s28On();
    const win = s28 ? S28_TRICKS : 5;
    const ti = state.trumpInfo;
    const hand = state.players[playerIdx].hand;
    const tricksLeft = FEAT_ENTRY_PLAN ? handTempo(hand) : hand.length / cards_.length;
    if (tricksLeft > win || tricksLeft <= 1) return 0;
    const { di } = ctx;
    const topN = s28 && S28_RES_HI ? S28_HI : 1;
    let hitsReserve = cards_.some((c) => domainOf(c, ti) === 'TRUMP'
      && this._unseenHigher(di, 'TRUMP', strengthInDomain(c, ti)) <= topN);
    if (FEAT_POINT_PLAN && ctx.knowledge) {
      const combo = parseCombo(cards_, ti, state.config);
      if (combo.type === 'pair') {
        hitsReserve = combo.isTrump
          ? this._unseenHigherPairs(di, 'TRUMP', combo.units[0].strength) === 0
          : hand.length >= 2 * combo.n && !this._dealerCanBeat(combo, ctx);
      }
      // S28：动了能甩的带对副牌牌型里的牌
      if (!hitsReserve && s28 && S28_SHAPE && cards_.some((c) => this._s28ThrowShapes(state, playerIdx, ctx).has(c.suit))) hitsReserve = true;
    }
    if (!hitsReserve) return 0;
    if (FEAT_ENTRY_PLAN && ctx.knowledge) {
      const combo = parseCombo(cards_, ti, state.config);
      // 副对需要主动领出。剩余牌没有接手入口时，不能为虚构的末墩路线拒绝兑现。
      if (!combo.isTrump && !this._cashPlan(state, playerIdx, cards_, ctx).safe.length) return 0;
    }
    const bottomExp = FEAT_POINT_PLAN && ctx.knowledge
      ? (FEAT_BOTTOM_BELIEF ? ctx.knowledge.bottom.points.expected
        : Math.min(BOTTOM_POINTS_EXP, [...ctx.knowledge.domains.values()].reduce((n, d) => n + d.unseenPoints, 0)))
      : BOTTOM_POINTS_EXP;
    const ramp = s28 ? Math.max(0, Math.min(1, (win + 1 - tricksLeft) / win)) : (6 - tricksLeft) / 5;
    return Math.max(0, bottomExp - trickValue) * ramp;
  }

  /** S28 在这一手是否参与：基类只看 AI_S28_ALL；线上闲家（strategy-shared.js）另在真人独自坐庄时开 */
  _s28On() {
    return S28_ALL || !!this.s28Mode;
  }

  /**
   * S28：手里「能甩的带对副牌牌型」所在的门——这一门整门一起甩合法（公开视图上同门没人压得住）、含对子、庄家将吃不了。
   * 每次决策只算一次（缓存在 ctx 上）。只用自己手牌和公开持牌范围，不读庄家手牌和底牌。
   * @returns {Set<string>}
   */
  _s28ThrowShapes(state, playerIdx, ctx) {
    if (ctx.s28Shapes) return ctx.s28Shapes;
    const shapes = new Set();
    ctx.s28Shapes = shapes;
    try {
      const k = ctx.knowledge;
      if (!k || !k.consistent || !FEAT_PUBLIC_THROW || ctx.sdy.isDealer) return shapes;
      const ti = state.trumpInfo, cfg = state.config, hand = state.players[playerIdx].hand;
      // 只带公开视图要的四个字段：整份状态拷贝会把底牌属性读一遍
      const view = publicPlayView({ config: state.config, trumpInfo: ti, currentTrick: null, players: state.players },
        playerIdx, this._r5UnseenCards(state, playerIdx), k);
      for (const suit of ['S', 'H', 'C', 'D']) {
        if (suit === ti.trumpSuit) continue;
        const mine = hand.filter((c) => !c.isJoker && c.suit === suit);
        // 整手就是这一门时甩出去就是末墩，不必保护；没有对子的散牌不算
        if (mine.length < 3 || mine.length >= hand.length) continue;
        if (new Set(mine.map((c) => c.rank)).size === mine.length) continue;
        if (!validatePlay(view, playerIdx, mine).ok) continue;
        const combo = parseCombo(mine, ti, cfg);
        if (combo && combo.type === 'throw' && !this._dealerCanRuff(combo, ctx)) shapes.add(suit);
      }
    } catch (e) { /* 甩牌视图不成立时不保护 */ }
    return shapes;
  }

  /**
   * S28：手里的「末墩赢牌」——其上没出过的更大主牌 ≤ S28_HI 张的主牌、庄家压不住的整对、能甩的带对牌型里的牌。返回 id 集合
   * （缓存在 ctx 上）。只用记牌器、自己手牌和公开持牌范围。
   */
  _s28WinnerCards(state, playerIdx, ctx) {
    if (ctx.s28Winners) return ctx.s28Winners;
    const ids = new Set();
    ctx.s28Winners = ids;
    const k = ctx.knowledge;
    if (!k || !k.consistent) return ids;
    const ti = state.trumpInfo, cfg = state.config, hand = state.players[playerIdx].hand;
    const shapes = S28_SHAPE ? this._s28ThrowShapes(state, playerIdx, ctx) : null;
    const byKey = new Map();
    hand.forEach((c) => {
      const dom = domainOf(c, ti);
      if (dom === 'TRUMP') {
        if (this._unseenHigher(ctx.di, 'TRUMP', strengthInDomain(c, ti)) <= S28_HI) ids.add(c.id);
        return;
      }
      if (shapes && shapes.has(c.suit)) { ids.add(c.id); return; }
      const key = `${c.suit}-${c.rank}`;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(c);
    });
    byKey.forEach((list) => {
      if (list.length < 2) return;
      const combo = parseCombo(list.slice(0, 2), ti, cfg);
      if (combo && combo.type === 'pair' && !this._dealerCanBeat(combo, ctx)) list.slice(0, 2).forEach((c) => ids.add(c.id));
    });
    return ids;
  }

  /**
   * S28 输墩不垫末墩赢牌（收尾处的一条规则，接在 S26 后面）：这一墩归庄家、本家任何一手都赢不了、还不是末墩时，
   * 原选择垫掉了 _s28WinnerCards 里的牌，就改成不垫这些牌的合法跟法里贪心分最高的一手，多送的分不超过 S28_MAX_PTS。
   * 庄家有满分风险时不多送分；这一墩的分会让庄家跨过合同线（卡点）时，换的那一手不许比原选择多送分。
   * 用户 2026-12-24 说明过同一原则：「走到最后一手的时候…保留实力扣底是更划算的，前一手给庄家丢一些分更合理」。
   * 返回改出的牌；不改变时返回原选择。
   */
  _keepWinnerOnLoss(state, playerIdx, ctx, candidates, pick) {
    if (!FEAT_S28 || !S28_KEEP || !this._s28On()) return pick;
    const ti = state.trumpInfo, cfg = state.config, trick = state.currentTrick;
    if (!trick || !trick.plays.length || !ctx.knowledge || !ctx.knowledge.consistent) return pick;
    if (state.players[playerIdx].hand.length <= trick.leadCombo.n) return pick; // 末墩本身
    if (this._currentWinnerTeam(state, trick, ti, cfg) !== 0) return pick;
    if (candidates.some((cs) => this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)))) return pick;
    const winners = this._s28WinnerCards(state, playerIdx, ctx);
    if (!winners.size || !pick.some((c) => winners.has(c.id))) return pick;
    const pickPts = pointsOf(pick, cfg), trickPts = trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
    const { sdy } = ctx;
    const sweep = (sdy.need <= 0 && sdy.dealerPts >= 180) || sdy.trumpWatch;
    const keep = candidates.filter((cs) => {
      const pts = pointsOf(cs, cfg);
      if (cs.some((c) => winners.has(c.id)) || pts > pickPts + (sweep ? 0 : S28_MAX_PTS)) return false;
      if (sdy.need > 0 && pts > pickPts && trickPts + pts >= sdy.need) return false; // 多送的分正好送庄家成庄
      return true;
    });
    if (!keep.length) return pick;
    return keep.reduce((best, cs) => this._scoreFollow(state, playerIdx, cs, ctx) > this._scoreFollow(state, playerIdx, best, ctx) + 1e-9 ? cs : best);
  }

  /**
   * 三打一庄家领出打分（v3，基准实测校准）：
   * 基线骨架不动（领出手里大单/大对逼对手消耗拦牌——实测有效，保留其
   * 「手牌内最大」判定），在其上叠加真·稳赢（记牌器未见更大牌）加成、
   * 1/3 手牌主牌控制阈值（三打一主牌池 36 张，庄家常拿长门）、
   * 短门小单加成（制造缺门后续将吃）。攻方领出走基线原逻辑。
   */
  _scoreLeadSdy(state, playerIdx, cards_, ctx) {
    const cfg = state.config;
    const ti = state.trumpInfo;
    const { di } = ctx;
    const combo = parseCombo(cards_, ti, cfg);
    if (!combo) return 0;
    // 八张同点甩：整墩必赢 + 自带分收走 + 逼三家跟对（跟牌对子分也进囊中）
    if (combo.type === 'eight') return 80 + combo.points * 2;
    const hand = state.players[playerIdx].hand;
    const trumps = hand.filter((c) => domainOf(c, ti) === 'TRUMP');
    const sure = this._isSureCombo(combo, di);
    const strength = this._maxStrength(cards_, ti);
    const domainCards_ = hand.filter((c) => domainOf(c, ti) === combo.suit);
    let score = 0;

    // 末墩抠底意识（庄家）：攻方有（基线），庄家此前没有——底牌是自己
    // 埋的、分值门儿清，≥10 分就值得用最大牌抢末墩（末墩赢家收底分 ×1）
    if (hand.length === cards_.length) {
      const bp = (state.bottomCards || []).reduce((s, c) => s + pointValue(c, cfg), 0);
      if (bp >= 10) score += 50 + strength / 100;
    }

    if (combo.isTrump) {
      if (trumps.length > hand.length / 2) score += 15; // 主极多：清主消耗攻方
      else if (trumps.length > hand.length / 3) score += 8;
      if (combo.type === 'tractor') score += 12;
      // S2（牌谱 2026-11-26）：主对领出赢墩率 79.2%（主单仅 36.8%），优先级 +6→+9
      if (combo.type === 'pair') score += FEAT_S2 ? 9 : 6;
      if (combo.type === 'pair' && cards_[0].rank === 'BJ') score += 12; // 对大王整对必赢：别拆成两单送墩
      // 顶主守底（v4，替代旧「单大王控场 +8」）：领出单大王/顶级主，
      // 攻方压不过只会全垫小牌——白墩一张，得分≈0，还失去后手压制与
      // 末墩守底/抠底资本。非末墩领出「剩余牌无敌」顶主按底分罚；
      // 末墩本身不罚（该抠底就抠底）。
      // 注：曾试 R1「差≤20 分就解除囤顶主罚」（近败局直觉：顶主=成庄手段），
      // 实测 d-new 54.3%→50.0%（−4.3pp）——庄家提前烧顶主后攻方垫空牌，
      // 控制与底分双失，囤主罚不能动。
      const tricksLeft = hand.length / cards_.length;
      if (tricksLeft > 1 && this._unseenHigher(di, 'TRUMP', combo.units[0].strength) === 0) {
        const bp = (state.bottomCards || []).reduce((s2, c) => s2 + pointValue(c, cfg), 0);
        score -= (8 + Math.min(16, bp / 2)) * (tricksLeft >= 4 ? 1 : 0.6);
      }
      score += strength / 200; // 同型先出大主（小主清主仍可选）
      if (FEAT_S10 && combo.type !== 'eight' && tricksLeft > 1) {
        // 无更大对可压即视为安全（单张压不了对子）；其余按「未见更大牌」判定
        const safe = combo.type === 'pair'
          ? this._unseenHigherPairs(di, 'TRUMP', strength) === 0 : this._unseenHigher(di, 'TRUMP', strength) === 0;
        if (S10_PAIR_BREAK && combo.type === 'single'
            && hand.some((h) => h !== cards_[0] && h.suit === cards_[0].suit && h.rank === cards_[0].rank)) {
          score -= 6; // S10：主单拆对——主对领出赢墩 81%，拆成单张领出仅 13%
        }
        if (S10_POINT_PROBE && !safe) score -= pointsOf(cards_, cfg) / 2; // S10：非必赢带分主牌不试探
      }
      // S1（牌谱 2026-11-26）：主单领出是最差牌型（赢墩率 36.8%，63% 被一张
      // 更大单主压走）；前段（剩余墩 ≥5）领单牌面越强罚越重——小主试探性
      // 清主输墩廉价（闲家要用 2/王 压 = 帮庄消耗攻方控制牌），王/2 领单
      // 输墩是丢控制（真人牌谱前 10 墩王/2 领单 198 墩次为最大泄漏）。
      // 末墩/近末墩（该抠底/守底）与主极多（清主节奏）不罚。
      if (FEAT_S1 && combo.type === 'single' && tricksLeft > 1 && trumps.length <= hand.length / 2) {
        const bigLead = strength >= 990; // 王/2 级
        const mid = (strength - 900) / 100; // 主花色 3..A → 0..1.4
        score -= bigLead ? 10 : mid * 3;
      }
    } else {
      // 基线：手牌内最大（逼近顶部，逼对手用真大牌压、消耗拦牌）
      if (combo.type === 'tractor' && this._isBiggestInDomain(cards_, domainCards_, ti, cfg)) score += 14;
      if (combo.type === 'pair' && this._isBiggestPair(cards_, domainCards_, ti)) score += 10;
      if (combo.type === 'single' && this._isBiggestSingle(cards_, domainCards_, ti)) score += 7;
      // 叠加：真·稳赢（剩余牌无更大单元）确定性加成，副牌按被将吃风险折减
      const rf = this._ruffFactor(di, combo.suit);
      if (sure) {
        if (combo.type === 'tractor') score += 6 * rf;
        else if (combo.type === 'pair') score += 5 * rf;
        else if (combo.type === 'single') score += 4 * rf;
      }
      // S15：必赢副牌单张（多为 A）晚点兑现——领出赢的是白墩，留着当拦牌更值钱
      if (FEAT_S15 && sure && combo.type === 'single') score -= S15_ACE_DELAY;
      // 甩牌在三打一合法即同门无更大单元，小额 + 风险折减
      if (combo.type === 'throw') score += (sure ? 8 : 4) * rf;
      // 庄家小单领出保控制 + 短门加成（制造缺门后续将吃）
      if (combo.type === 'single') {
        score += (14 - strength) / 14 * 5 + (5 - Math.min(5, domainCards_.length)) * 1.2;
        // 拆对罚（v6 AI_PAIR）：清场甩牌收割靠对子结构，小单优先领真散单
        if (FEAT_PAIR && hand.some((h) => h !== cards_[0] && h.suit === cards_[0].suit && h.rank === cards_[0].rank)) {
          score -= FEAT_S10 && S10_PAIR_BREAK ? 6 : 3; // S10：原 −3 被「小单+短门」加成（最多 7.2）盖过
        }
      }
      // 攻方已示缺门 → 该门领出易被将吃/白送，轻罚
      if (ctx.sdy.voids && ctx.sdy.voids.others.has(combo.suit)) score -= 4;
      score -= pointsOf(cards_, cfg) / 2; // 不送分
    }
    return score;
  }

  /**
   * 三打一跟牌打分（v4，基准实测校准）：
   * 攻方 = 贪心基线 + 团队配合：
   *   锁墩（庄家夺不走的墩）→ 全力喂分、垫废牌、绝不超压队友——
   *   攻分是三家团队总分，谁赢墩无所谓（_teamLocked）；
   *   队友领先未锁墩时 0 分超压小罚（赢牌留着防庄家）；R6 让路——
   *   队友在压王/2 级主（≥950）时超压重罚（烧顶级主抢已近乎到手的墩）；
   *   末墩储备——剩 ≤5 墩不把「剩余牌无敌」大主花在小分墩（_lastTrickReserve）；
   * 庄家 = 合同意识版：有分墩锁墩但省力（记牌器稳赢时最小稳赢即可），
   *   白墩仍最小赢；输墩绝不送分。
   */
  _scoreFollowSdy(state, playerIdx, cards_, ctx) {
    const cfg = state.config;
    const ti = state.trumpInfo;
    const trick = state.currentTrick;
    const lead = trick.leadCombo;
    const { sdy, di } = ctx;
    const hand = state.players[playerIdx].hand;
    const combo = parseCombo(cards_, ti, cfg);
    const pts = pointsOf(cards_, cfg);
    const trickPts = trick.plays.reduce((s, p) => s + pointsOf(p.cards, cfg), 0);
    const isLast = trick.plays.length === 3;
    const strength = this._maxStrength(cards_, ti);
    const canWin = this._wouldWin(state, trick, playerIdx, cards_, combo);
    const curWinnerTeam = this._currentWinnerTeam(state, trick, ti, cfg);
    const teamWinning = curWinnerTeam === this._camp(state, playerIdx);
    const allTrump = cards_.every((c) => domainOf(c, ti) === 'TRUMP');
    // 满分破光（AI_SWEEP，v6.3 触发重设计）：
    //   ① 主牌战已输（trumpWatch）：三家主牌耗尽、庄家仍持主——满分在望，
    //      此刻即防守，不等 180 分：抢回每一分（1 分破满分、need 分否决合同）。
    //   ② 庄家已成庄且 ≥180 分（攻方 ≤20）：终局抢分模式，拿一分即破光
    //      （app.js 满分坐庄全网榜计数）。
    // 两种触发下抢分都优先于省牌：豁免主牌经济/末墩储备罚，垫分加倍罚。
    const sweep = FEAT_SWEEP
      && ((sdy.need <= 0 && sdy.dealerPts >= 180) || sdy.trumpWatch);
    // S11：「垫最小」项原式对含主牌的垫牌恒为 −267~−294，会把 1:1 的送分罚淹没；
    // 映射到副牌量纲（主3≈副3，斜率不变）后，把这份价值写成显式固定罚。
    const trumpInPlay = strength >= 900;
    const smallRank = FEAT_S11 && trumpInPlay ? strength - 897 : strength;
    const least = (20 - smallRank) / 20 * 6
      - (FEAT_S11 && trumpInPlay && !allTrump ? 20 : 0);
    const keep = this._discardKeep(cards_, hand, ti, ctx);
    let score = 0;

    if (sdy.isDealer) {
      // R1D 合同意识（庄家侧）：落后时的「成庄墩」——赢下这墩即跨过
      // 合同线。阶跃胜负制下这一墩的边际价值=整场胜负（400 局实测：
      // need≤墩分时刻 121 次，庄家仅 42% 真赢下该墩）。
      const seal = FEAT_R1D && sdy.need > 0 && trickPts + pts >= sdy.need;
      if (canWin) {
        if (isLast) {
          score += 30 + pts * 2 + trickPts; // 末家稳收：连自己分一起算
        } else if (trickPts + pts >= 10) {
          // 有分墩：锁墩但省力——记牌器稳赢（剩余牌无更大）时最小稳赢即可，
          // 未必稳赢才上大牌防身后攻方压过（大牌留着换后面的分）
          score += 24 + Math.min(pts, 10) + trickPts / 2;
          if (this._isSureCombo(combo, di)) score += 6 - strength / 150; // 后手也压不过
          else score += strength / 150; // 有被压风险 → 大牌锁墩
        } else {
          score += 20 - strength / 100; // 白墩最小赢（庄家将吃抢节奏，不罚）
        }
        if (seal) {
          // 成庄墩：非末家还要防身后攻方超压——稳赢组合确定性大幅上调，
          // 未必稳赢就直接上最大牌（这一墩丢了=后面全白搭）
          score += 10;
          if (!isLast) score += this._isSureCombo(combo, di) ? 8 : strength / 80;
        }
      } else {
        if (allTrump) score -= 20; // 输墩浪费主牌
        score -= pts; // 输墩绝不送分
        if (sweep) score -= pts * 2; // 破光期：垫分=亲手送庄家满分榜
        score += least + keep; // 垫最小（+结构保护）
      }
    } else {
      // 攻方：贪心基线 + 团队配合（v4）
      // R1A 卡点防守（攻方侧）：庄家 need ≤ 墩内潜在分 → 这墩若归庄即
      // 成庄，攻方夺墩=直接否决合同（阶跃胜负制，95 场/400 局胜负差
      // ≤15 分）。否决价值高于末墩抠底期望与省牌 → 豁免储备/经济罚、
      // 全力夺墩；垫分重罚（分进庄家兜里）。庄家已出且未在压 → 墩已
      // 否决，无需烧资本。
      const dealerPlayed = trick.plays.some((p) => p.playerIdx === sdy.dealerIdx);
      const deny = FEAT_R1A && sdy.need > 0 && trickPts + pts >= sdy.need
        && (!dealerPlayed || curWinnerTeam === 0);
      // S5（牌谱 2026-11-26）：庄家领主牌墩是攻方第一大分泄漏（庄领主单/
      // 对赢墩率 36.8%/79.2%，真人数据场均 34.9 分进场）。庄家领主时我
      // 还未表态（后位）、墩内有分或我的候选带分 → 带分候选按「庄家赢墩
      // 概率 × 分值」加罚，无分小牌与分牌拉开差距。庄家已出且被压（锁墩/
      // 否决路径）不受影响；末墩/卡点否决豁免。
      if (FEAT_S5 && !sdy.isDealer && lead.isTrump && !dealerPlayed && !deny && !sweep
          && ['single', 'pair'].includes(lead.type) && pts > 0) {
        score -= pts * 1.5;
      }
      // 锁墩：这墩已稳进我方（庄家出过且队友在压；或庄家未出但队友顶主
      // 且剩余牌无更大主）→ 归属与我出什么无关
      const lock = teamWinning && this._teamLocked(state, playerIdx, ctx, trick);
      if (lock) {
        // 配合核心：三打一攻分是团队总分，谁赢墩无所谓——全力喂分、
        // 垫最废牌；绝不超压队友（赢牌留着对付庄家），(20-strength) 项
        // 天然压制烧主牌（主留着后手将吃/末墩抠底）
        score += pts * 4 + (20 - strength) / 20 * 6 + this._discardKeep(cards_, hand, ti, ctx);
        if (FEAT_ENTRY_PLAN && canWin) {
          score += Math.min(30, this._cashPlan(state, playerIdx, cards_, ctx).points) * 0.8;
        }
      } else if (canWin) {
        if (isLast) {
          score += 30 + pts * 2 + trickPts;
        } else {
          score += 20 - strength / 100 + Math.min(pts, 10);
          if (teamWinning && trickPts >= TRUMP_IN_THRESHOLD) score += 8;
          // 队友领先但未锁墩：0 分超压小罚——我的赢牌留着防庄家更有价值
          if (teamWinning && pts === 0) score -= 6;
          // [R12 负结果归档] 非无敌副牌不超压队友（K 压队友 J 而 A 在暗处）：
          // 单开 a-new 37.5→37.0 有效、探针风险超压 89→42 减半，但与
          // FEEDRISK 叠加攻方在未锁墩上全面不敢接盘（严苛版合体 38.3、
          // 软化版合体 37.0，均劣于 FEEDRISK 单开 36.0）——已回退勿再叠。
          // R6 高主让路（走到这分支时庄家必未出，否则已锁墩）：队友在压的
          // 是王/2 级主（强度 ≥950）——能反压的只剩更大的王，大概率不在庄家
          // 手里；超压=再烧一张顶级主去抢一个已近乎到手的墩（攻分是团队
          // 总分，谁赢墩无所谓），留给对付庄家更有价值
          if (FEAT_R6B && teamWinning && !dealerPlayed
              && this._mateTopTrump(state, trick, ti, cfg)) score -= 12;
        }
        score += trickPts / 2 + pts; // 攻方收分意识
        // 破光期：墩内每一分都是庄家满分榜的丧钟，抢分优先于省牌
        if (sweep) score += trickPts * 2 + pts;
        if (deny) score += 10 + Math.min(sdy.need, 15);
        // 末墩储备：剩墩 ≤5 时，花无敌大主只赢回小分 → 罚，留着抠底
        // （deny/sweep 时豁免——否决成庄、破光 > 抠底期望）
        if (!deny && !sweep) score -= this._lastTrickReserve(state, playerIdx, cards_, ctx, trickPts + pts);
        // 主牌经济：赢墩要花主牌时按墩内分值「付费」——
        // 无分墩不烧主（主牌留着后手将吃大分墩），小分墩少烧（deny/sweep 豁免）
        if (!deny && !sweep) {
          if (allTrump && !lead.isTrump) {
            score -= Math.max(0, 18 - trickPts - pts);
          } else if (allTrump && lead.isTrump && !isLast && trickPts + pts < 10) {
            // 庄家清主小分墩：能输就输，留大主后手夺分
            score -= Math.max(0, 16 - trickPts - pts);
          }
          if (FEAT_POINT_PLAN && trickPts + pts === 0) {
            score -= this._drySuitControlCost(state, playerIdx, cards_, ctx);
          }
        }
      } else {
        if (FEAT_THROW_DEFENSE && !teamWinning && this._dealerRuffedThrow(state, ctx)) {
          // 本墩已由庄家毙住：少送分与保留后手逐张权衡，混垫小主也只计一次成本。
          // 后位队友的接手概率由_chooseTeamFollow继续比较；不因“闲家领出”误喂分。
          return -pts * (2 + (deny ? 2 : 0) + (sweep ? 2 : 0))
            - this._throwDiscardControlCost(state, playerIdx, cards_, ctx)
            + keep;
        }
        // 缺门垫主 = 纯浪费（跟主牌领出被迫出主不算）
        if (allTrump && !lead.isTrump) score -= 20;
        if (teamWinning) {
          // R12 喂分风险折减（走到本分支庄家必未出）：仅压「队友在压牌真的很
          // 弱」的极端情形（暗处比它大的 ≥4 张：如全门未出 J 在压，Q/K/A×2
          // =6 张暗牌，喂 10 ≈ 白送）；≤3 张视为正常试探全额喂。庄家已示
          // 缺门的副牌墩=将吃口，分牌折到两成（R0c 逼烧主的墩只送空牌）。
          // 调参档案：无门槛 hi*0.3 全折版单开 37.0、与超压罚合体 38.3
          //（vs HEAD 37.5）双双否；本版（≥4 起折、地板 0.1）单开 36.0 落地。
          let feedF = 1;
          if (FEAT_FEEDRISK) {
            const wp = this._currentWinnerPlay(state, trick, ti, cfg);
            if (wp) {
              const wpTrump = wp.cards.every((c) => domainOf(c, ti) === 'TRUMP');
              const hi = this._unseenHigher(
                di, wpTrump ? 'TRUMP' : lead.suit, this._maxStrength(wp.cards, ti));
              feedF = Math.max(0.1, 1 - Math.max(0, hi - 3) * 0.3);
              if (!wpTrump && ctx.sdy.voids && ctx.sdy.voids.dealer.has(lead.suit)
                  && (!FEAT_POINT_PLAN || this._dealerCanRuff(lead, ctx))) feedF = 0.2;
            }
          }
          score += pts * 1.5 * feedF; // 折减后的喂分试探
        } else {
          score -= pts; // 庄家在压 → 绝不送分
        }
        if (deny) score -= pts * 2; // 垫分=亲手送庄家跨合同线
        if (sweep) score -= pts * 2; // 破光期垫分=送庄家满分榜
        score += least + keep;
      }
    }
    return score;
  }

  /**
   * 墩是否已锁进攻方（庄家无论如何夺不走）。前提：当前最大是队友。
   * 庄家已出且队友在压 → 必锁；庄家未出 → 单/对分别检查同门压牌与
   * 主牌将吃能力的上界。不能把大主散张当成主对，也不把低估计值当成无主。
   * 复杂甩牌沿用保守判断，不能因在压组合恰好是对子就忽略原领出结构。
   */
  _teamLocked(state, playerIdx, ctx, trick) {
    const ti = state.trumpInfo;
    const cfg = state.config;
    const { sdy, di } = ctx;
    if (trick.plays.some((p) => p.playerIdx === sdy.dealerIdx)) return true;
    const wp = this._currentWinnerPlay(state, trick, ti, cfg);
    if (!wp) return false;
    if (FEAT_POINT_PLAN && ctx.knowledge && ['single', 'pair'].includes(trick.leadCombo.type)) {
      return !this._dealerCanBeat(wp.combo || parseCombo(wp.cards, ti, cfg), ctx);
    }
    if (!wp.cards.every((c) => domainOf(c, ti) === 'TRUMP')) return false;
    return this._unseenHigher(di, 'TRUMP', this._maxStrength(wp.cards, ti)) === 0;
  }

  /** 墩内当前在压的牌是否王/2 级顶级主（强度 ≥950：BJ/RJ/主2/副2；主花色 A 顶格 914 不算） */
  _mateTopTrump(state, trick, ti, cfg) {
    const wp = this._currentWinnerPlay(state, trick, ti, cfg);
    if (!wp) return false;
    return wp.cards.every((c) => domainOf(c, ti) === 'TRUMP')
      && this._maxStrength(wp.cards, ti) >= 950;
  }

  /**
   * 垫牌结构保护（AI_PAIR 庄家侧 + AI_ATTACKER_PAIR 闲家对子 + SWEEP）：
   *   - 庄家（PAIR）：拆对罚 4（清场甩牌收割靠对子结构，足以让「拆小对」
   *     劣于「垫 JQKA 大单」）+ JQKA 大单保护 1.2（控制牌）。
   *   - 攻方（SWEEP，仅 trumpWatch 触发时）：副牌「剩余牌无敌」大牌
   *     垫牌罚 8——主牌战已输后这是唯一能走墩抢分的资产（庄家领非
   *     最大牌时反压赢墩、队友喂分），庄家已示缺门的死牌除外。
   *   - 闲家：拆对/整对垫掉均计一次失去结构的成本，主对减少后副对更值钱。
   * 早先「养结构等甩牌」实验为负，不能据此否定对子本身走墩与扣底价值；
   * 本次还补齐保对垫散候选，并把成本纳入前期接力，避免只修改贪心一处。
   * 用对子赢墩的分支不加保对罚；合法跟牌、夺关键墩与锁墩稳跑分仍优先。
   */
  _discardKeep(cards_, hand, ti, ctx) {
    const isDealer = ctx && ctx.sdy.isDealer;
    // 攻方主牌战已输（trumpWatch）：垫牌别垫「剩余牌无敌」的副牌大牌
    // （庄家已示缺门=死门除外，被将吃救不回）——那是唯一还能走墩抢分
    // 的资产（seed 374 墩16 把 D/C 两门 A 当垃圾垫掉即典型失误）：庄家
    // 领非最大牌时反压赢墩、队友喂分入袋；垫掉=亲手拆自己的桥。
    const sweepKeep = FEAT_SWEEP && ctx && !isDealer && ctx.sdy.trumpWatch;
    if (!FEAT_PAIR && !sweepKeep && !FEAT_ATTACKER_PAIR) return 0;
    if (isDealer) {
      if (!FEAT_PAIR) return 0;
      let s = 0;
      cards_.forEach((c) => {
        const mate = hand.some((h) => h !== c && h.suit === c.suit && h.rank === c.rank);
        const bigSingle = !c.isJoker && c.rank !== ti.levelRank && !mate && rankNum(c) >= 11;
        if (mate) s -= 4;
        else if (bigSingle) s -= 1.2;
      });
      return s;
    }
    let s = -this._attackerPairCost(cards_, hand, ti, ctx) - suitControlCost(cards_, hand, ti, ctx);
    // 沿用既有 AI_PAIR 下的副牌大单保护，避免把单张价值调整混入本次保对改动。
    if (!FEAT_PAIR && !sweepKeep) return s;
    cards_.forEach((c) => {
      const dom = domainOf(c, ti);
      if (dom !== 'TRUMP'
          && !(ctx.sdy.voids && ctx.sdy.voids.dealer.has(dom))
          && this._unseenHigher(ctx.di, dom, strengthInDomain(c, ti)) === 0) {
        s -= 8;
      }
    });
    // S26 护张：手里最大的牌还没轮到最大时，垫掉陪它过庄家领出的小牌——本来够、垫完不够——罚
    if (sweepKeep && ctx.cover && ctx.cover.size) s -= this._coverBreakCost(cards_, hand, ti, ctx);
    return s;
  }

  /**
   * S26 护张计划：每门副牌（庄家没示缺、公开还可能有）手里最大的牌上面还有 higher 张没出过的更大牌（这一墩桌上已打出的不算），
   * 且没出过的牌里还有比它小的（庄家之后领得出它能压的牌），higher ≤ S26_COVER_MAX 时，记 { strength, cover, need, want }：
   * cover = 本家这门里除它以外的张数（同点数的另一张也算护张），need = higher（陪它过掉更大牌的那一轮领出），
   * want = higher + S26_COVER_EXTRA（过掉那一轮之后还得再扛一次对子领出：有门必跟，只剩 K 加一张时对子一来 K 就被逼出去）。
   */
  _coverPlan(state, playerIdx, ctx) {
    const plan = new Map();
    const k = ctx.knowledge;
    if (!k || !k.consistent) return plan;
    const ti = state.trumpInfo, hand = state.players[playerIdx].hand;
    const dealer = k.seats[ctx.sdy.dealerIdx].domains;
    for (const suit of ['S', 'H', 'C', 'D']) {
      if (suit === ti.trumpSuit || ctx.sdy.voids.dealer.has(suit) || dealer.get(suit).count.max === 0) continue;
      const mine = hand.filter((c) => domainOf(c, ti) === suit);
      if (mine.length < 2) continue;
      const strength = Math.max(...mine.map((c) => strengthInDomain(c, ti)));
      let higher = 0, lower = 0;
      // 记牌器的「没出过」不含这一墩桌上已打出的牌
      for (const e of ctx.di.byDomain.get(suit) || []) {
        if (e.s > strength) higher += e.unseen;
        else if (e.s < strength) lower += e.unseen;
      }
      if (higher <= 0 || higher > S26_COVER_MAX || lower <= 0) continue;
      plan.set(suit, { strength, cover: mine.length - 1, need: higher, want: higher + S26_COVER_EXTRA });
    }
    return plan;
  }

  /**
   * S26：这一手垫完，某门最大牌的护张从够变成不够时返回 S26_COVER，其余 0。最大牌本身被垫掉不算。
   * 「够」有两档：本来够陪它过掉更大牌的那一轮领出、垫完不够；或者本来还够再扛一次对子领出、垫完不够。
   */
  _coverBreakCost(cards_, hand, ti, ctx) {
    let cost = 0;
    const played = new Set(cards_.map((c) => c.id));
    ctx.cover.forEach((info, suit) => {
      const rest = hand.filter((c) => !played.has(c.id) && domainOf(c, ti) === suit);
      if (!rest.some((c) => strengthInDomain(c, ti) >= info.strength)) return; // 最大牌一起垫掉了，护张无所谓
      const after = rest.length - 1;
      if ((info.cover >= info.need && after < info.need) || (info.cover >= info.want && after < info.want)) cost += S26_COVER;
    });
    return cost;
  }

  /* --------------------- R5 残局搜索与规划复核 --------------------- */

  /**
   * 两张残局沿用原求解；闲家3~4张时，先用策略模拟筛选挑战者，再对相同
   * 假设下的原规划和挑战者完整搜索。两种模型均有足够配对优势才覆盖。
   * 枚举/采样未见牌分布 →
   * 每个候选出牌按「庄家方最大化、攻方最小化 V=庄家终局分−合同分」的
   * 完全信息minimax（α-β剪枝）求值到全场打空，取期望效用最优。
   * 闲家末盘合同未定时提高合同胜负权重，其他情况仍比较终局分。
   * 价值集中在末墩底分归属（末墩赢家整包收底）与合同卡点（胜负本身）。
   * 选择权只在「手牌>本墩张数」（跟牌留牌）或「领出可拆/可整」（拆单
   * vs 整对）时存在；手牌=本墩张数时合法出牌唯一，自动跳过。
   * 确定性保证：分布按牌序全枚举（超上限改固定种子采样）、候选次序稳定、
   * 节点超限整体回退贪心（不按时钟截断）→ bench 同种子可复现。
   * 完整搜索仅表示每份假设内不截断合法走法，不代表知道真实暗牌或全局最优。
   * @returns {Array<object>|null} 最优出牌；null=不适用/超预算，走贪心
   */
  _solveEndgame(state, playerIdx, ctx, prior) {
    try {
      const cfg = state.config;
      const ti = state.trumpInfo;
      const trick = state.currentTrick;
      const h = state.players[playerIdx].hand.length;
      if (h < 2 || h > (ctx.sdy.isDealer ? 2 : ENDGAME_DEPTH)) return null;
      if ((h > 2 && !prior) || (h === 2 && prior)) return null;

      // 闲家在合同确定后仍继续争分/扣底；庄家保留合同已定时的快路径。
      const need = ctx.sdy.need;
      const remainingPts = this._remainingPoints(state, ctx);
      if (remainingPts <= 0 || (ctx.sdy.isDealer && (need <= 0 || need > remainingPts))) return null;

      const rootCands = h > 2 ? this._endgameMoves(this._playView(state, playerIdx, ctx), playerIdx)
        : this._legalPlays(state, playerIdx, ctx);
      if (rootCands.length <= 1) return null; // 无选择权（如跟牌且手牌=本墩张数）

      const isLead = !trick || trick.plays.length === 0;
      const isDealerView = playerIdx === ctx.sdy.dealerIdx;

      // 各对手剩余手牌张数（墩内已出者少 n 张——手牌按墩同步缩减）
      const n = isLead ? null : trick.leadCombo.n;
      const groups = [];
      for (let s = 0; s < 4; s++) {
        if (s === playerIdx) continue;
        const playedIn = !isLead && trick.plays.some((p) => p.playerIdx === s);
        groups.push({ seat: s, size: h - (playedIn ? n : 0), voids: null });
      }
      const seatVoids = this._r5SeatVoids(state);
      groups.forEach((g) => { g.voids = seatVoids[g.seat]; });
      this._constrainPublicGroups(ctx, groups);

      // 未见牌（我视角）：全副 − 已出 − 我手牌；庄家再剔除真底牌
      const unseen = this._r5UnseenCards(state, playerIdx);
      const needCnt = groups.reduce((s, g) => s + g.size, 0) + (isDealerView ? 0 : cfg.bottomCards);
      if (unseen.length !== needCnt) return null; // 账目不平（防御），不求解
      // （R4 先验只喂 R3：h=2 池太小实测加权反而失真 40.0→40.3，勿接到此处）

      const belief = this._beliefSpec(ctx, groups);
      const assignments = this._r5Assignments(unseen, groups, ti, h > 2 ? 32 : belief ? R5_SAMPLE_N : undefined, belief);
      if (assignments.length === 0) return null;

      const bottomPtsReal = isDealerView
        ? (state.bottomCards || []).reduce((s, c) => s + pointValue(c, cfg), 0) : 0;
      const seats = groups.map((g) => g.seat);
      let rootPruned = this._r5Prune(state, playerIdx, rootCands, isLead ? null : trick,
        h > 2 ? rootCands.length : R5_K_ROOT);
      const reference = prior && rootPruned.find((cs) => playKey(cs) === playKey(prior));
      if (prior && !reference) return null;
      // 有公开证据的跑分窗口不能被少量暗牌假设替换成等待。
      if (h > 2 && isLead && pointsOf(prior, cfg) > 0
          && !this._dealerCanBeat(parseCombo(prior, ti, cfg), ctx)) return null;
      if (reference) {
        // 先用策略模拟筛出有收益的挑战者，再花完整搜索预算复核两条路线。
        const rolloutBudget = { n: 0, limit: R3_EVENT_CAP * 2 }, outcomes = new Map();
        let challenger = reference, bestMean = Infinity;
        for (const cards of rootPruned) {
          const values = assignments.map((asg) => {
            const ss = this._r5SimState(state, ctx, playerIdx, seats, asg, pointsOf(asg.bottom, cfg));
            ss.winObjective = this._useWinObjective(ctx, h, remainingPts);
            ss.fullRollout = FEAT_ROLLOUT_FULL;
            this._r5Apply(ss, playerIdx, cards, parseCombo(cards, ti, cfg));
            const next = ss.currentTrick ? this._nextSeat(ss, playerIdx) : ss.tricks[ss.tricks.length - 1].winnerIdx;
            return this._r3Rollout(ss, next, rolloutBudget);
          });
          outcomes.set(cards, values);
          const mean = values.reduce((n, v) => n + v, 0) / values.length;
          if (mean < bestMean) { challenger = cards; bestMean = mean; }
        }
        if (challenger === reference || !this._endgameEvidence(outcomes.get(reference)
            .map((v, i) => v - outcomes.get(challenger)[i]))) {
          // S24：策略模拟没筛出挑战者，但原计划在完全信息搜索里可能每份假设都输——这时再搜一遍（_rescueCertainLoss）
          return this._rescueCertainLoss(state, ctx, playerIdx, seats, assignments, reference, rootPruned, outcomes, h, remainingPts, isDealerView);
        }
        rootPruned = [reference, challenger];
      }
      const budget = { n: 0 };
      const caches = assignments.map(() => ({ positions: new Map(), moves: new Map() }));
      const values = new Map();
      const maximize = isDealerView;
      let best = null;
      let bestV = maximize ? -Infinity : Infinity;
      for (const cards of rootPruned) {
        const combo = parseCombo(cards, ti, cfg);
        let sum = 0;
        const outcomes = [];
        for (const [i, asg] of assignments.entries()) {
          const ss = this._r5SimState(state, ctx, playerIdx, seats, asg,
            isDealerView ? bottomPtsReal
              : asg.bottom.reduce((s, c) => s + pointValue(c, cfg), 0));
          ss.winObjective = this._useWinObjective(ctx, h, remainingPts);
          ss.exactEndgame = h > 2;
          ss.endgameCache = caches[i].positions;
          ss.endgameMoveCache = caches[i].moves;
          this._r5Apply(ss, playerIdx, cards, combo);
          let next;
          if (ss.currentTrick) next = this._nextSeat(ss, playerIdx);
          else next = ss.tricks[ss.tricks.length - 1].winnerIdx;
          const value = this._r5Search(ss, next, budget, -Infinity, Infinity);
          sum += value;
          outcomes.push(value);
        }
        values.set(cards, outcomes);
        const ev = sum / assignments.length;
        if (maximize ? ev > bestV + 1e-9 : ev < bestV - 1e-9) {
          bestV = ev;
          best = cards;
        }
      }
      if (reference) {
        if (best === reference) return null;
        const gains = values.get(reference).map((v, i) => v - values.get(best)[i]);
        if (!this._endgameEvidence(gains)) return null;
      }
      return best;
    } catch (e) {
      if (e && e.r5Abort) return null; // 节点超限 → 回退贪心
      return null; // 其余异常同样静默回退（求解器是增强件，不挡出牌）
    }
  }

  /**
   * S24 必输时再搜一遍：原计划（贪心 / 推演选的那手）在策略模拟上没有显著的挑战者，但在完全信息搜索里每一份假设都输掉合同。
   * 原计划已经无路可走，策略模拟这道稳定性过滤在这里没有保护对象。只对闲家、合同未定（按胜负算）时做。
   *   ① 另有一手在 ≥ S24_MIN_WIN 的假设里赢下合同、策略模拟的均值又不比原计划差过 S24_SLACK → 换成它。
   *   ②（S24_MARGIN）没有每份都赢的一手：输也挑输得最少的——另有一手在每一份假设里都严格好于原计划、均值好过 S24_MARGIN_MIN
   *      就换成它。末墩赢家收底，所以这一条做的就是「留主牌抢末墩、扣底，前一手把分垫给庄家」。
   * 先找「每份假设都赢 / 都更好」的那一手（多数出法在第一份假设里就排除，便宜），找到后再证实原计划确实每份假设都输。
   * 同一份假设的搜索缓存各手共用；总节点预算照旧，超限整体放弃。
   * @returns {Array<object>|null} 改出的牌；不改变时返回 null
   */
  _rescueCertainLoss(state, ctx, playerIdx, seats, assignments, reference, cands, outcomes, h, remainingPts, isDealerView) {
    if (!FEAT_S24 || isDealerView || !this._useWinObjective(ctx, h, remainingPts)) return null;
    const cfg = state.config, ti = state.trumpInfo;
    const budget = { n: 0 };
    const caches = assignments.map(() => ({ positions: new Map(), moves: new Map() }));
    const need = Math.min(assignments.length, Math.ceil(S24_MIN_WIN * assignments.length));
    const mean = (values) => values.reduce((n, v) => n + v, 0) / values.length;
    /** 这一手在第 i 份假设里搜到底的值（窗口 alpha~beta）。winObjective 下 V ≥ 100 ⇔ 庄家成庄 */
    const valueIn = (cards, i, alpha, beta) => {
      const asg = assignments[i];
      const ss = this._r5SimState(state, ctx, playerIdx, seats, asg,
        asg.bottom.reduce((s, c) => s + pointValue(c, cfg), 0));
      ss.winObjective = true;
      ss.exactEndgame = h > 2;
      ss.endgameCache = caches[i].positions;
      ss.endgameMoveCache = caches[i].moves;
      this._r5Apply(ss, playerIdx, cards, parseCombo(cards, ti, cfg));
      let next;
      if (ss.currentTrick) next = this._nextSeat(ss, playerIdx);
      else next = ss.tricks[ss.tricks.length - 1].winnerIdx;
      return this._r5Search(ss, next, budget, alpha, beta);
    };
    /**
     * wantWin：这一手在 ≥ need 份假设里赢下合同；否则：在 ≥ need 份假设里输掉合同。不够数的假设一多就提前停，返回 false。
     * 这里只问「庄家成不成庄」这一个比特：搜索窗口收到 100 分两侧（V 的步长是 0.1），fail-soft 返回的仍是真实子节点的值，
     * 按 ≥ 100 / < 100 分类；缓存里存的是上下界，换窗口复用不受影响。
     */
    const worlds = (cards, wantWin) => {
      let off = 0;
      for (let i = 0; i < assignments.length; i++) {
        const v = valueIn(cards, i, wantWin ? -100.05 : 99.95, 100.05);
        if (wantWin ? v >= 100 : v < 100) { if (++off > assignments.length - need) return false; }
      }
      return true;
    };
    const refRollout = mean(outcomes.get(reference));
    const byRollout = cands.filter((cards) => cards !== reference)
      .sort((a, b) => mean(outcomes.get(a)) - mean(outcomes.get(b)) || cands.indexOf(a) - cands.indexOf(b));
    // ① 能赢就赢
    const winner = byRollout.find((cards) => mean(outcomes.get(cards)) <= refRollout + S24_SLACK && worlds(cards, true));
    if (winner) return worlds(reference, false) ? winner : null;
    // ② 只在「这一墩打完手里至多剩 S24_MARGIN_REST 张」时做（最后一墩就在下一墩）。剩 3 张的搜索树大一个量级：
    //    录像上 4 张的出牌点里它多花 0.3~1.3 秒的有 25 个，3 张的最多 0.1 秒。
    if (!S24_MARGIN || state.players[playerIdx].hand.length - reference.length > S24_MARGIN_REST) return null;
    if (!worlds(reference, false)) return null; // 原计划不是每份假设都输：没有可救的，保留原计划
    // ② 必输：挑每一份假设里都严格好于原计划的一手（按贪心分从高往低找，找到就换）
    const refValues = assignments.map((_, i) => valueIn(reference, i, -Infinity, Infinity));
    const isLead = !state.currentTrick || !state.currentTrick.plays.length;
    const better = cands.filter((cards) => cards !== reference)
      .sort((a, b) => (isLead ? this._scoreLead(state, playerIdx, b, ctx) - this._scoreLead(state, playerIdx, a, ctx)
        : this._scoreFollow(state, playerIdx, b, ctx) - this._scoreFollow(state, playerIdx, a, ctx)) || cands.indexOf(a) - cands.indexOf(b))
      .find((cards) => {
        let sum = 0;
        for (let i = 0; i < assignments.length; i++) {
          // 窗口上界压在原计划这一份的值上：不比它好就立刻停
          const v = valueIn(cards, i, -Infinity, refValues[i]);
          if (v >= refValues[i]) return false;
          sum += v;
        }
        return refValues.length && sum / refValues.length <= mean(refValues) - S24_MARGIN_MIN;
      });
    return better || null;
  }

  /**
   * 我视角的未见牌列表（合成 Card：id 唯一即可，引擎只用 suit/rank/isJoker）。
   * 庄家额外剔除真底牌（底牌不在任何手牌里，也永不入局）。
   */
  _r5UnseenCards(state, viewerIdx) {
    const mem = buildMemory(state, viewerIdx);
    const unseen = [];
    let uid = 0;
    const RANKS = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2'];
    const push = (n, suit, rank, isJoker) => {
      for (let i = 0; i < n; i++) unseen.push({ id: `u${uid++}`, suit, rank, isJoker });
    };
    ['S', 'H', 'C', 'D'].forEach((su) => RANKS.forEach((r) => {
      push(mem.remainingOfKey(`${su}-${r}`), su, r, false);
    }));
    push(mem.remainingOfKey('JOKER-BJ'), 'JOKER', 'BJ', true);
    push(mem.remainingOfKey('JOKER-RJ'), 'JOKER', 'RJ', true);
    const dealerIdx = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
    if (viewerIdx === dealerIdx && Array.isArray(state.bottomCards) && state.bottomCards.length) {
      const drop = new Map();
      state.bottomCards.forEach((c) => {
        const k = `${c.suit}-${c.rank}`;
        drop.set(k, (drop.get(k) || 0) + 1);
      });
      const kept = [];
      for (const c of unseen) {
        const k = `${c.suit}-${c.rank}`;
        const d = drop.get(k) || 0;
        if (d > 0) drop.set(k, d - 1);
        else kept.push(c);
      }
      return kept;
    }
    return unseen;
  }

  /** 按席位的已示缺门（缺门情报一经示出终身有效；分配假设不得违反） */
  _r5SeatVoids(state) {
    const ti = state.trumpInfo;
    const res = [new Set(), new Set(), new Set(), new Set()];
    (state.completedTricks || []).forEach((t) => {
      if (!t.leadCombo || t.leadCombo.isTrump) return;
      const dom = t.leadCombo.suit;
      t.plays.forEach((p) => {
        // 零张该门才算缺门：跟甩牌半跟（给出部分该门牌+垫牌）说明手里
        // 还有该门——按「整墩同门才算跟」会把半跟者误标缺门（2026-10-28
        // 修复，此前误判令逼烧主打空门、R3/R5 采样排除真持牌分配）。
        const hasDom = p.cards.some((c) => domainOf(c, ti) === dom);
        if (!hasDom) res[p.playerIdx].add(dom);
      });
    });
    return res;
  }

  /**
   * 未见牌 → (各席位按其剩余张数) + (攻方视角余下=假设底牌) 的分布集合。
   * 组合数 ≤ 上限全枚举（带缺门剪枝），否则固定种子采样（拒绝缺门冲突）。
   * 枚举同时受节点预算约束：缺门剪枝可让深层组几乎填不满 → 结果数长期不涨、
   * 上限永不触发，组合树裸搜（实测 R3 尺寸池 35 张时单次 222s）——超节点
   * 预算即视为溢出转采样。sampleNOverride 给定时跳过枚举直接采样（R3 大池
   * 池枚举必溢出，纯浪费）。
   */
  _r5Assignments(unseen, groups, ti, sampleNOverride, weightSpec) {
    const enumCap = R5_ENUM_CAP;
    const sampleN = sampleNOverride || R5_SAMPLE_N;
    const ok = (c, g) => !g.voids.has(domainOf(c, ti));
    const fits = (hand, g) => {
      if (!g.domains) return true;
      for (const [d, b] of g.domains) {
        const cards = hand.filter((c) => domainOf(c, ti) === d), keys = new Map();
        if (cards.length < b.count.min || cards.length > b.count.max) return false;
        cards.forEach((c) => { const k = `${c.suit}-${c.rank}`; keys.set(k, (keys.get(k) || 0) + 1); });
        const pairs = [...keys.values()].reduce((s, n) => s + Math.floor(n / 2), 0);
        if (pairs < b.pairs.min || pairs > b.pairs.max) return false;
      }
      return true;
    };
    const out = [];
    let overflow = false;
    // 全枚举：按组递归，组内组合选取（chosen 引用比较足够：pool 无重复对象）
    const rec = (gi, pool, acc) => {
      if (overflow) return;
      if (out.length > enumCap) { overflow = true; return; }
      if (gi === groups.length) {
        out.push({ hands: acc.slice(), bottom: pool.slice() });
        return;
      }
      const g = groups[gi];
      const comboRec = (start, chosen) => {
        if (overflow) return;
        if (chosen.length === g.size) {
          if (!fits(chosen, g)) return;
          const chosenSet = new Set(chosen);
          const restPool = pool.filter((c) => !chosenSet.has(c));
          acc.push(chosen.slice());
          rec(gi + 1, restPool, acc);
          acc.pop();
          return;
        }
        for (let i = start; i < pool.length; i++) {
          if (++enumNodes > R5_ENUM_NODE_CAP) { overflow = true; return; } // 防裸搜
          if (!ok(pool[i], g)) continue;
          chosen.push(pool[i]);
          comboRec(i + 1, chosen);
          chosen.pop();
        }
      };
      comboRec(0, []);
    };
    let enumNodes = 0;
    if (!sampleNOverride) rec(0, unseen, []);
    else overflow = true; // 显式采样模式（R3 大池）：跳过枚举
    if (!overflow) return out;
    // 采样：固定种子洗牌后按序给各组取不冲突的牌，剩余即假设底牌。
    // weightSpec（R4）时超采 3× 按「庄家持主数偏离目标」重要性排序取前 N。
    out.length = 0;
    const rng = createRng(R5_RNG_SEED);
    const wantN = sampleN * (weightSpec ? 3 : 1);
    for (let t = 0; t < wantN * 4 && out.length < wantN; t++) {
      let pool = rng.shuffle(unseen);
      if (weightSpec && weightSpec.bottomTarget !== undefined && t % 5 !== 0) {
        // 庄家主动埋分、少埋主的软先验；保留20%均匀提案，硬约束仍逐份检查。
        pool = pool.map((c, i) => {
          const keep = (pointValue(c, { pointValues: weightSpec.pointValues }) > 0 ? 0.6 : 1)
            * (domainOf(c, ti) === 'TRUMP' ? 1.35 : 1);
          return { c, i, key: -Math.log(Math.max(1e-12, rng.next())) / keep };
        }).sort((a, b) => a.key - b.key || a.i - b.i).map((e) => e.c);
      }
      const taken = new Set();
      const hands = [];
      let fail = false;
      for (const g of groups) {
        const take = [];
        for (const c of pool) {
          if (take.length >= g.size) break;
          if (taken.has(c.id) || !ok(c, g)) continue;
          taken.add(c.id);
          take.push(c);
        }
        if (take.length < g.size || !fits(take, g)) { fail = true; break; }
        hands.push(take);
      }
      if (fail) continue;
      out.push({ hands, bottom: pool.filter((c) => !taken.has(c.id)) });
    }
    if (weightSpec && out.length > sampleN) {
      const scored = out.map((asg, i) => {
        const dT = asg.hands[weightSpec.groupIdx]
          .filter((c) => domainOf(c, ti) === 'TRUMP').length;
        const bottomCost = weightSpec.bottomTarget === undefined ? 0
          : Math.abs(asg.bottom.reduce((n, c) => n + pointValue(c, { pointValues: weightSpec.pointValues }), 0)
            - weightSpec.bottomTarget) / 10
            + Math.abs(asg.bottom.filter((c) => domainOf(c, ti) === 'TRUMP').length
              - weightSpec.bottomTrumpTarget);
        const trumpCost = weightSpec.target === null ? 0 : Math.abs(dT - weightSpec.target) * 2;
        return { asg, key: -trumpCost - bottomCost, i };
      });
      scored.sort((a, b) => b.key - a.key || a.i - b.i);
      return scored.slice(0, sampleN).map((e) => e.asg);
    }
    return out;
  }

  /** 轻量模拟态：只含引擎校验/结算所需字段，手牌=假设分布 */
  _r5SimState(state, ctx, myIdx, remainingSeats, asg, bottomPts) {
    const players = [0, 1, 2, 3].map(() => ({ hand: [] }));
    players[myIdx].hand = state.players[myIdx].hand.slice();
    asg.hands.forEach((cards, k) => { players[remainingSeats[k]].hand = cards.slice(); });
    const cur = state.currentTrick;
    return {
      config: state.config,
      trumpInfo: state.trumpInfo,
      playOrder: state.playOrder ? state.playOrder.slice()
        : (state.config.playDirection === 'clockwise' ? [0, 3, 2, 1] : [0, 1, 2, 3]),
      players,
      completedTricks: (state.completedTricks || []).slice(),
      currentTrick: cur ? {
        leadPlayerIdx: cur.leadPlayerIdx,
        leadCombo: cur.leadCombo,
        plays: cur.plays.map((p) => ({
          playerIdx: p.playerIdx, cards: p.cards, combo: p.combo,
          isDiscard: false, isEffectiveTrump: false
        }))
      } : null,
      tricks: [],
      dealerIdx: ctx.sdy.dealerIdx,
      sanDaYiTeams: state.sanDaYiTeams || null, // rollout 贪心打分需判阵营
      bankDealerPts: ctx.sdy.dealerPts,
      emptyVoidSuits: new Set(ctx.knowledge && ctx.knowledge.consistent
        ? [...ctx.sdy.voids.dealer].filter((d) => d !== 'TRUMP' && ctx.knowledge.domains.get(d).remainingPoints === 0) : []),
      bottomPts,
      contractScore: state.contractScore
    };
  }

  /** 模拟态上出一手牌（应用；返回撤销函数）。墩满即结算，轮到赢家。 */
  _r5Apply(ss, seat, cards, combo) {
    const hand = ss.players[seat].hand;
    const ids = new Set(cards.map((c) => c.id));
    const removed = [];
    for (let i = hand.length - 1; i >= 0; i--) {
      if (ids.has(hand[i].id)) removed.push({ card: hand.splice(i, 1)[0], index: i });
    }
    const wasLead = !ss.currentTrick;
    if (wasLead) ss.currentTrick = { leadPlayerIdx: seat, leadCombo: combo, plays: [] };
    const play = { playerIdx: seat, cards, combo, isDiscard: false, isEffectiveTrump: false };
    ss.currentTrick.plays.push(play);
    let snapshot = null;
    let done = null;
    if (ss.currentTrick.plays.length === 4) {
      snapshot = ss.currentTrick;
      resolveTrick(ss.currentTrick, ss.trumpInfo, ss.config);
      done = { winnerIdx: snapshot.winnerIdx, points: snapshot.points };
      ss.tricks.push(done);
      ss.completedTricks.push(snapshot);
      ss.currentTrick = null;
    }
    return () => { // 撤销（resolveTrick 残留的 winnerIdx/points 会被下次结算覆盖）
      if (done) {
        ss.tricks.pop();
        ss.completedTricks.pop();
        ss.currentTrick = snapshot;
      }
      const idx = ss.currentTrick.plays.indexOf(play);
      if (idx >= 0) ss.currentTrick.plays.splice(idx, 1);
      if (wasLead && ss.currentTrick.plays.length === 0) ss.currentTrick = null;
      // 按原索引恢复，不能改变兄弟分支的候选枚举/截断顺序。
      for (let i = removed.length - 1; i >= 0; i--) hand.splice(removed[i].index, 0, removed[i].card);
    };
  }

  /**
   * 完全信息 minimax（fail-soft α-β）：庄家席位最大化、攻方席位最小化
   * 终局=手牌全空：庄家得分=已入账+模拟墩分+末墩赢家收底。
   * winObjective由根节点固定；合同胜负效用对分数仍严格单调，供各假设内搜索。
   */
  _r5Search(ss, toAct, budget, alpha, beta) {
    budget.n++;
    if (budget.n > R5_NODE_CAP) throw { r5Abort: true };
    if (ss.players[toAct].hand.length === 0 && !ss.currentTrick) {
      return this._r5TerminalOf(ss);
    }
    // 最后一张已无选择，直接按真实方向结墩，避免展开四层单分支。
    if (ss.exactEndgame && ss.players.every((p) => p.hand.length <= 1)) {
      const t = ss.currentTrick;
      const plays = t ? t.plays.slice() : [];
      let seat = toAct;
      while (plays.length < 4) {
        const cards = ss.players[seat].hand;
        plays.push({ playerIdx: seat, cards, combo: parseCombo(cards, ss.trumpInfo, ss.config) });
        seat = this._nextSeat(ss, seat);
      }
      const trick = { leadPlayerIdx: plays[0].playerIdx, leadCombo: plays[0].combo, plays };
      const result = resolveTrick(trick, ss.trumpInfo, ss.config);
      return this._r5TerminalOf({ ...ss, tricks: ss.tricks.concat(result) });
    }
    const alphaStart = alpha, betaStart = beta;
    const cache = ss.exactEndgame && !ss.currentTrick && ss.endgameCache;
    const key = cache ? `${toAct}:${ss.tricks.reduce((n, t) => n + (t.winnerIdx === ss.dealerIdx ? t.points : 0), 0)}:`
      + ss.players.map((p) => playKey(p.hand)).join('/') : null;
    const saved = cache && cache.get(key);
    if (saved) {
      if (saved.bound === 'exact') return saved.value;
      if (saved.bound === 'lower') alpha = Math.max(alpha, saved.value);
      else beta = Math.min(beta, saved.value);
      if (alpha >= beta) return saved.value;
    }
    const cands = ss.exactEndgame ? this._endgameMoves(ss, toAct) : legalMoves(ss, toAct);
    if (cands.length === 0) throw { r5Abort: true }; // 模拟异常，整体回退
    const pruned = this._r5Prune(ss, toAct, cands, ss.currentTrick, ss.exactEndgame ? cands.length : R5_K_NODE);
    const maximize = toAct === ss.dealerIdx;
    let best = maximize ? -Infinity : Infinity;
    for (const cards of pruned) {
      const combo = parseCombo(cards, ss.trumpInfo, ss.config);
      const undo = this._r5Apply(ss, toAct, cards, combo);
      let next;
      if (ss.currentTrick) next = this._nextSeat(ss, toAct);
      else next = ss.tricks[ss.tricks.length - 1].winnerIdx;
      let v;
      try { v = this._r5Search(ss, next, budget, alpha, beta); }
      finally { undo(); }
      if (maximize) {
        if (v > best) best = v;
        if (best >= beta) break; // 剪枝
        if (best > alpha) alpha = best;
      } else {
        if (v < best) best = v;
        if (best <= alpha) break; // 剪枝
        if (best < beta) beta = best;
      }
    }
    if (cache) cache.set(key, { value: best,
      bound: best <= alphaStart ? 'upper' : best >= betaStart ? 'lower' : 'exact' });
    return best;
  }

  _r5TerminalOf(ss) {
    let dPts = ss.bankDealerPts;
    for (const t of ss.tricks) if (t.winnerIdx === ss.dealerIdx) dPts += t.points;
    const last = ss.tricks[ss.tricks.length - 1];
    if (last && last.winnerIdx === ss.dealerIdx) dPts += ss.bottomPts;
    const margin = dPts - ss.contractScore;
    const doubleReward = dPts >= 200 ? 100 : dPts === 0 ? -100 : 0;
    return (ss.winObjective ? (margin >= 0 ? 100 : -100) + margin * 0.1 : margin) + doubleReward;
  }

  /** 小残局枚举全部实质不同的合法组合，避免代表候选遗漏让牌/保留末墩的路线。 */
  _endgameMoves(state, seat) {
    const hand = state.players[seat].hand, trick = state.currentTrick;
    if (hand.length > 4) return legalMoves(state, seat);
    const n = trick && trick.plays.length ? trick.leadCombo.n : 0;
    // 跟牌合法性只依赖自己的余牌和领出组合；甩牌则还依赖所有假设手牌。
    const cache = state.endgameMoveCache;
    const cacheKey = cache && (n ? `${seat}:${playKey(hand)}:${playKey(trick.plays[0].cards)}`
      : `${seat}:${state.players.map((p) => playKey(p.hand)).join('/')}`);
    if (cache && cache.has(cacheKey)) return cache.get(cacheKey);
    const out = [], seen = new Set();
    for (let mask = 1; mask < (1 << hand.length); mask++) {
      const cards = hand.filter((c, i) => mask & (1 << i));
      if (n && cards.length !== n) continue;
      const key = cards.map((c) => `${c.suit}-${c.rank}`).sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      if (validatePlay(state, seat, cards).ok) out.push(cards);
    }
    if (cache) cache.set(cacheKey, out);
    return out;
  }

  /** 共同假设的配对优势；收益不足或只由少数极端分布撑起时保留原规划。 */
  _endgameEvidence(gains) {
    if (gains.length < 16) return false;
    const mean = gains.reduce((n, v) => n + v, 0) / gains.length;
    const se = Math.sqrt(gains.reduce((n, v) => n + (v - mean) ** 2, 0)
      / (gains.length - 1) / gains.length);
    return mean >= Math.max(5, 1.64 * se);
  }

  _useWinObjective(ctx, h, remainingPts) {
    if (ctx.sdy.isDealer || ctx.sdy.need <= 0 || ctx.sdy.need > remainingPts) return false;
    return WIN_OBJECTIVE === 'all' || (WIN_OBJECTIVE === 'late' && h <= 6)
      || (WIN_OBJECTIVE === 'critical' && ctx.sdy.need <= 20)
      || (WIN_OBJECTIVE === 'endgame' && h === 2);
  }

  /**
   * 候选战术剪枝：跟牌按（能否赢墩、吃分、省牌力），领出按（分、大牌、结构）
   * 排序取前 K；R3另补贪心选择和战术替代候选。
   */
  _r5Prune(stateOrSs, seat, cands, trick, k) {
    const cfg = stateOrSs.config;
    const ti = stateOrSs.trumpInfo;
    const keyed = cands.map((cards, i) => {
      const pts = pointsOf(cards, cfg);
      const strength = this._maxStrength(cards, ti);
      let key;
      if (trick) {
        const trickPts = trick.plays.reduce((s, p) => s + pointsOf(p.cards, cfg), 0);
        const combo = parseCombo(cards, ti, cfg);
        const canWin = this._wouldWin(stateOrSs, trick, seat, cards, combo) ? 100 : 0;
        key = canWin + pts * 2 + trickPts * 0.5 - strength / 50;
      } else {
        const combo = parseCombo(cards, ti, cfg);
        key = pts * 2 + strength / 300
          + (combo && (combo.type === 'pair') ? 4 : 0)
          + (combo && (combo.type === 'tractor' || combo.type === 'throw') ? 4 : 0)
          + (combo && combo.isTrump ? 2 : 0);
      }
      return { cards, key, i };
    });
    keyed.sort((a, b) => b.key - a.key || a.i - b.i);
    const out = keyed.slice(0, k).map((e) => e.cards);
    if (out.length === 0) out.push(cands[0]);
    return out;
  }

  /* ------------------- R3 PIMC 蒙特卡洛推演（中盘） ------------------- */

  /** 前期关键决策推进两墩：比较逼主、接手后兑现和让队友领出，固定6份共同假设。 */
  _solveEarlyPlan(state, playerIdx, ctx, candidates, pick) {
    try {
      const hand = state.players[playerIdx].hand;
      if (hand.length <= 10 || candidates.length < 2 || !ctx.knowledge || !ctx.knowledge.consistent) return null;
      const trick = state.currentTrick, isLead = !trick || !trick.plays.length;
      const entry = this._cashPlan(state, playerIdx, [], ctx).points >= 10;
      // 无明确兑现路线的全量前期两墩推演在400局中损害扣底；只评估已有安全分牌路线。
      if (!entry) return null;
      const ti = state.trumpInfo, cfg = state.config;
      const n = isLead ? 0 : trick.leadCombo.n;
      const groups = [0, 1, 2, 3].filter((s) => s !== playerIdx).map((seat) => ({ seat,
        size: hand.length - (!isLead && trick.plays.some((p) => p.playerIdx === seat) ? n : 0), voids: new Set() }));
      this._constrainPublicGroups(ctx, groups);
      const unseen = this._r5UnseenCards(state, playerIdx);
      if (unseen.length !== groups.reduce((s, g) => s + g.size, 0) + cfg.bottomCards) return null;
      const assignments = this._r5Assignments(unseen, groups, ti, EARLY_PLAN_SAMPLES, this._beliefSpec(ctx, groups));
      if (assignments.length < 3) return null;
      const score = (cs) => isLead ? this._scoreLead(state, playerIdx, cs, ctx)
        : this._scoreFollow(state, playerIdx, cs, ctx);
      const set = new Map([[playKey(pick), pick]]);
      const dealerPending = !isLead && !trick.plays.some((p) => p.playerIdx === ctx.sdy.dealerIdx);
      const add = (cs) => {
        if (!cs || set.size >= 4) return;
        // 两墩小样本不能推翻庄家未出时的分牌保护，额外暴露分须有公开锁墩证据。
        if (dealerPending && pointsOf(cs, cfg) > pointsOf(pick, cfg)
            && this._dealerCanBeat(parseCombo(cs, ti, cfg), ctx)) return;
        set.set(playKey(cs), cs);
      };
      const ordered = candidates.slice().sort((a, b) => score(b) - score(a));
      if (isLead) {
        add(ordered.find((cs) => !this._dealerCanBeat(parseCombo(cs, ti, cfg), ctx) && pointsOf(cs, cfg) > 0));
        add(ctx.freeDiscardLead);
        add(ordered.find((cs) => {
          const co = parseCombo(cs, ti, cfg);
          return !co.isTrump && pointsOf(cs, cfg) === 0 && ctx.sdy.voids.dealer.has(co.suit);
        }));
      } else {
        add(ordered.find((cs) => this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg))));
      }
      add(candidates.slice().sort((a, b) => pointsOf(a, cfg) - pointsOf(b, cfg)
        || this._attackerPairCost(a, hand, ti, ctx) - this._attackerPairCost(b, hand, ti, ctx)
        || this._maxStrength(a, ti) - this._maxStrength(b, ti))[0]);
      ordered.forEach(add);
      if (set.size < 2) return null;
      const seats = groups.map((g) => g.seat), budget = { n: 0 };
      let best = pick, bestValue = -Infinity, baseValue = 0;
      for (const cs of set.values()) {
        let value = 0;
        for (const asg of assignments) {
          const ss = this._r5SimState(state, ctx, playerIdx, seats, asg, pointsOf(asg.bottom, cfg));
          ss.bottomCards = asg.bottom;
          this._r5Apply(ss, playerIdx, cs, parseCombo(cs, ti, cfg));
          let seat = ss.currentTrick ? this._nextSeat(ss, playerIdx) : ss.tricks[ss.tricks.length - 1].winnerIdx;
          while (ss.tricks.length < 2 && ss.players.some((p) => p.hand.length)) {
            if (++budget.n > EARLY_PLAN_EVENT_CAP) return null;
            const local = this._buildCtx(ss, seat);
            const legal = this._legalPlays(ss, seat, local);
            if (!legal.length) return null;
            let move = legal[0], max = -Infinity;
            for (const c of legal) {
              const s = ss.currentTrick ? this._scoreFollow(ss, seat, c, local) : this._scoreLead(ss, seat, c, local);
              if (s > max) { max = s; move = c; }
            }
            move = this._freeDiscardInSimulation(ss, seat, legal) || move;
            this._r5Apply(ss, seat, move, parseCombo(move, ti, cfg));
            seat = ss.currentTrick ? this._nextSeat(ss, seat) : ss.tricks[ss.tricks.length - 1].winnerIdx;
          }
          value += this._planValue(ss);
        }
        value /= assignments.length;
        if (cs === pick) baseValue = value;
        if (value > bestValue + 1e-9) { best = cs; bestValue = value; }
      }
      return best !== pick && bestValue >= baseValue + EARLY_PLAN_MARGIN ? best : null;
    } catch (e) {
      return null;
    }
  }

  _planValue(ss) {
    let value = ss.tricks.reduce((n, t) => n + (t.winnerIdx === ss.dealerIdx ? -t.points : t.points), 0);
    const last = ss.tricks[ss.tricks.length - 1];
    if (ss.players.every((p) => !p.hand.length)) return value + (last.winnerIdx === ss.dealerIdx ? -ss.bottomPts : ss.bottomPts);
    let attackControl = 0;
    for (let seat = 0; seat < 4; seat++) {
      if (seat === ss.dealerIdx) continue;
      const local = this._buildCtx(ss, seat);
      const cash = this._cashPlan(ss, seat, [], local);
      value += cash.points * (last.winnerIdx === seat ? 0.55 : 0.15);
      const control = controlValue(ss.players[seat].hand, ss.trumpInfo);
      attackControl = Math.max(attackControl, control * (last.winnerIdx === seat || cash.safe.length ? 1 : 0.5));
    }
    const dealerControl = controlValue(ss.players[ss.dealerIdx].hand, ss.trumpInfo);
    const proximity = Math.min(1, 5 / Math.max(1, handTempo(ss.players[ss.dealerIdx].hand)));
    value += ss.bottomPts * proximity * (attackControl - dealerControl) / Math.max(4, attackControl + dealerControl);
    return value;
  }

  /**
   * 中盘关键决策的 PIMC 推演：按记牌器采样三家手牌分布（同一组分布评所有
   * 根候选 = 共同随机数，差分方差远小于独立采样）→ 每候选在模拟态上用基线
   * 贪心快走打到收局，比较合同胜负/终局分效用；安全兑现入口保留分值目标。
   * 范围：手牌3~10张的闲家领出、关键分墩，以及有后续兑现路线或手牌≤4张
   * 的牌权决策。闲家在合同确定后仍争分；庄家保留合同已定时的快路径。
   * 手牌=2归R5；3~4张之后还有双模型复核；>10张由前期两墩规划接管。
   * rollout策略=无上下文贪心基线
   * （_scoreLead/_scoreFollow 基线路径：无记牌、快，且所有候选面对同一策略，
   * 策略偏差在候选间近似抵消）。
   * 确定性：固定种子采样 + 稳定次序 + 步数上限（非时钟截断），bench 可复现。
   * 只在最优候选的期望 V 比贪心选择高出/低出 R3_TAU 分时才覆盖——小样本
   * EV 有噪声，贪心本身是大量基准校准过的先验（消融开关 AI_R3_CAMP=att/dealer
   * 可只对单阵营启用）。
   * @param {Array<object>} greedyPick 贪心已选的出牌（作为对照先验）
   * @returns {Array<object>|null} 覆盖的出牌；null=不适用/超预算/证据不足，走贪心
   */
  _solvePIMC(state, playerIdx, ctx, greedyPick) {
    try {
      const cfg = state.config;
      const ti = state.trumpInfo;
      const trick = state.currentTrick;
      const h = state.players[playerIdx].hand.length;
      if (h < 3 || h > 10) return null; // R5 管 h=2；>10 rollout 超预算
      const isLeadDec = !trick || trick.plays.length === 0;
      const n = isLeadDec ? 1 : trick.leadCombo.n;
      const need = ctx.sdy.need;
      const remainingPts = this._remainingPoints(state, ctx);
      if (remainingPts <= 0 || (ctx.sdy.isDealer && (need <= 0 || need > remainingPts))) return null;
      const trickPts = isLeadDec ? 0 : trick.plays.reduce((s, p) => s + pointsOf(p.cards, cfg), 0);
      const entry = FEAT_ENTRY_PLAN && !ctx.sdy.isDealer && this._cashPlan(state, playerIdx, [], ctx).points >= 10;
      if (!isLeadDec && trickPts < 10 && (need <= 0 || trickPts < need) && !entry && h > 4) return null;
      const rootCands = this._legalPlays(state, playerIdx, ctx);
      if (rootCands.length <= 1) return null;
      const isDealerView = playerIdx === ctx.sdy.dealerIdx;
      const pendingMate = !isLeadDec && !isDealerView && [0, 1, 2, 3].some((seat) =>
        seat !== playerIdx && seat !== ctx.sdy.dealerIdx
          && !trick.plays.some((p) => p.playerIdx === seat));
      const relayDecision = FEAT_RELAY && pendingMate;
      // 阵营消融：AI_R3_CAMP=att/dealer 只对单侧启用（缺省 both）
      const camp = envFlag('AI_R3_CAMP') || 'both';
      if (camp === 'att' && isDealerView) return null;
      if (camp === 'dealer' && !isDealerView) return null;
      if (isLeadDec && isDealerView && !FEAT_S7) return null; // S7：庄家领出推演（原禁用位）
      if (isLeadDec && !isDealerView && !FEAT_R3_LEAD) return null; // 攻方领出推演（v2 原逻辑）
      // S9：攻方关键领出——扩展 winObjective 到中局关键位（庄家刚丢权或攻方
      // 卡点），让推演在这些位置直接以「破合同」为目标而非纯分差；并给这些
      // 位置与 S7 同构的每局预算（AI_S9_BUDGET=4，攻方三人共享——按座位分桶）。
      let s9KeyLead = false;
      if (FEAT_S9 && isLeadDec && !isDealerView && h >= 5 && h <= 10) {
        const last = (state.completedTricks || [])[(state.completedTricks || []).length - 1];
        const wonLast = last && last.winnerIdx !== ctx.sdy.dealerIdx; // 攻方刚赢墩（庄家丢权）
        const critical = need > 0 && need <= remainingPts && remainingPts - need <= 40;
        s9KeyLead = !!(wonLast || critical);
      }
      // S7 限流（2026-12-04 bench 实测：无门槛全推演把 400 局基准拖到 2.5h+ 不可用）。
      // 庄家每局领出 ~10 次，全推演成本爆炸且多数白牌局推演无增益。只在
      // 【关键节奏点】推演，每局全局预算 3 次（AI_S7_BUDGET 可调）：
      //   ① 庄家刚丢权（上一墩输给闲家，此刻领出选择决定能否夺回节奏）；
      //   ② need 与暗处分接近（卡点领出差一分可能定胜负）；
      //   ③ 手牌 6~10 张（再晚 R5 已覆盖，再早信息太少）。
      if (FEAT_S7 && isLeadDec && isDealerView) {
        // 每局预算 3 次：以 (seed, roundNo, 庄家) 为局指纹（手牌数会随墩变，不能入指纹）
        const fp = `${state.seed}-${state.roundNo}-${ctx.sdy.dealerIdx}`;
        if (!this._s7Budget || this._s7Budget.fp !== fp) {
          this._s7Budget = { fp, n: Number(envFlag('AI_S7_BUDGET')) || 3 };
        }
        if (this._s7Budget.n <= 0) return null;
        const last = (state.completedTricks || [])[(state.completedTricks || []).length - 1];
        const lostLast = last && last.winnerIdx !== ctx.sdy.dealerIdx;
        const critical = need > 0 && need <= remainingPts && remainingPts - need <= 30;
        if (!(h >= 6 && h <= 10 && (lostLast || critical))) return null;
        this._s7Budget.n--;
      }

      // 对手分组（墩内已出者少 n 张）+ 未见牌账目校验（同 R5）
      const groups = [];
      for (let s = 0; s < 4; s++) {
        if (s === playerIdx) continue;
        const playedIn = !isLeadDec && trick.plays.some((p) => p.playerIdx === s);
        groups.push({ seat: s, size: h - (playedIn ? n : 0), voids: null });
      }
      const seatVoids = this._r5SeatVoids(state);
      groups.forEach((g) => { g.voids = seatVoids[g.seat]; });
      this._constrainPublicGroups(ctx, groups);
      const unseen = this._r5UnseenCards(state, playerIdx);
      const needCnt = groups.reduce((s, g) => s + g.size, 0) + (isDealerView ? 0 : cfg.bottomCards);
      if (unseen.length !== needCnt) return null;
      // 已能接回牌权并兑现安全分牌时，沿用整局分值目标；低保真rollout不能为
      // 少数假设中的合同概率增益切断确定兑现路线（白墩A接手后走分对的回归）。
      const preserveEntry = FEAT_ENTRY_PLAN && !isLeadDec && !isDealerView
        && this._wouldWin(state, trick, playerIdx, greedyPick, parseCombo(greedyPick, ti, cfg))
        && this._cashPlan(state, playerIdx, greedyPick, ctx).points >= 10;
      // S7：庄家视角的合同效用只在【庄家领出根决策】启用（庄家跟牌推演
      // 沿用原语义）；闲家推演中的庄家模拟保持原基线对手模型不变。
      // S9：攻方【关键领出】同样启用合同效用（中局庄家丢权/卡点位）——
      // 此时「破合同」与「多捞分」目标分化，纯分差 rollout 会错过最优路线。
      const winObjective = isDealerView && isLeadDec
        ? (FEAT_S7 && ctx.sdy.need > 0 && ctx.sdy.need <= remainingPts
          && (WIN_OBJECTIVE === 'all' || (WIN_OBJECTIVE === 'late' && h <= 6)
            || (WIN_OBJECTIVE === 'critical' && ctx.sdy.need <= 20)
            || (WIN_OBJECTIVE === 'endgame' && h === 2)))
        : (s9KeyLead
          || (this._useWinObjective(ctx, h, remainingPts) && !preserveEntry));
      const sampleScale = winObjective ? WIN_SAMPLE_SCALE : 1;
      const sampleN = (h <= 4 ? R3_SAMPLES[4] : h <= 6 ? R3_SAMPLES[6]
        : h <= 8 ? R3_SAMPLES[8] : R3_SAMPLES[10]) * sampleScale;
      // R4 情报先验（攻方视角）：庄家自选主花色 → 采样分布按持主富集加权
      let weightSpec = null;
      if (FEAT_R4 && !isDealerView) {
        const gi = groups.findIndex((g) => g.seat === ctx.sdy.dealerIdx);
        if (gi >= 0) {
          const unseenTrumps = unseen.filter((c) => domainOf(c, ti) === 'TRUMP').length;
          const share = Math.min(R4_SHARE_CAP,
            R4_SHARE_BASE + Math.max(0, state.contractScore - 90) * R4_SHARE_SLOPE);
          const target = ctx.knowledge
            ? ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get('TRUMP').count.expected : share * unseenTrumps;
          weightSpec = { groupIdx: gi, target };
        }
      }
      const belief = this._beliefSpec(ctx, groups);
      if (belief) weightSpec = belief;
      const assignments = this._r5Assignments(unseen, groups, ti, sampleN, weightSpec);
      if (assignments.length === 0) return null;

      const bottomPtsReal = isDealerView
        ? (state.bottomCards || []).reduce((s, c) => s + pointValue(c, cfg), 0) : 0;
      const seats = groups.map((g) => g.seat);
      const rootPruned = this._r5Prune(state, playerIdx, rootCands, isLeadDec ? null : trick, R3_K_ROOT);
      // 固定预算内替换末位：避免高分牌排序挤掉零分甩牌/小牌接力选项。
      if (!isDealerView) {
        let alternative = isLeadDec ? ctx.freeDiscardLead : null;
        if (!alternative && isLeadDec && FEAT_THROW_CHOICE) {
          alternative = rootCands.filter((cards) => {
            const combo = parseCombo(cards, ti, cfg);
            return combo && combo.type === 'throw' && !combo.isTrump;
          }).sort((a, b) => pointsOf(a, cfg) - pointsOf(b, cfg) || b.length - a.length)[0];
        } else if (relayDecision) {
          alternative = rootCands.slice().sort((a, b) =>
            pointsOf(a, cfg) - pointsOf(b, cfg)
              || this._maxStrength(a, ti) - this._maxStrength(b, ti))[0];
        }
        if (alternative && !rootPruned.includes(alternative)) rootPruned[rootPruned.length - 1] = alternative;
      }
      // 贪心选择必须在评估集内（对照先验；剪枝可能把它挤掉）
      const unique = new Map(rootPruned.map((c) => [playKey(c), c]));
      unique.set(playKey(greedyPick), greedyPick);
      const evalSet = [...unique.values()];
      const budget = { n: 0, limit: R3_EVENT_CAP * sampleScale };
      const maximize = isDealerView;
      const evOf = (cards) => {
        const combo = parseCombo(cards, ti, cfg);
        let sum = 0;
        for (const asg of assignments) {
          const ss = this._r5SimState(state, ctx, playerIdx, seats, asg,
            isDealerView ? bottomPtsReal
              : asg.bottom.reduce((s, c) => s + pointValue(c, cfg), 0));
          ss.winObjective = winObjective;
          ss.fullRollout = FEAT_ROLLOUT_FULL && !isDealerView;
          this._r5Apply(ss, playerIdx, cards, combo);
          let next;
          if (ss.currentTrick) next = this._nextSeat(ss, playerIdx);
          else next = ss.tricks[ss.tricks.length - 1].winnerIdx;
          sum += this._r3Rollout(ss, next, budget);
        }
        return sum / assignments.length;
      };
      let best = null;
      let bestV = maximize ? -Infinity : Infinity;
      let greedyV = null;
      for (const cards of evalSet) {
        const ev = evOf(cards);
        if (cards === greedyPick) greedyV = ev; // 对照先验的期望（同组分布，公平比较）
        if (maximize ? ev > bestV + 1e-9 : ev < bestV - 1e-9) {
          bestV = ev;
          best = cards;
        }
      }
      if (best === greedyPick) return null; // rollout 没推翻贪心
      if (greedyV === null) greedyV = evOf(greedyPick); // 防御（理论到不了）
      if (maximize ? bestV - greedyV < R3_TAU : greedyV - bestV < R3_TAU) return null; // 优势不显著
      return best;
    } catch (e) {
      if (e && e.r3Abort) return null; // rollout 步数超限 → 回退贪心
      return null; // 求解器是增强件，其余异常同样静默回退
    }
  }

  /**
   * 单分布 rollout：从「我已出根候选」的模拟态起，全员基线贪心打到收局，
   * 返回 V=庄家终局分−合同分（复用 _r5Apply 推进、_r5TerminalOf 终局估值）。
   */
  _r3Rollout(ss, toAct, budget) {
    let guard = 0;
    while (guard++ < 200) {
      if (ss.players[toAct].hand.length === 0 && !ss.currentTrick) {
        return this._r5TerminalOf(ss); // 全场打空
      }
      const mv = this._r3RolloutMove(ss, toAct, budget);
      const combo = parseCombo(mv, ss.trumpInfo, ss.config);
      this._r5Apply(ss, toAct, mv, combo);
      toAct = ss.currentTrick ? this._nextSeat(ss, toAct) : ss.tricks[ss.tricks.length - 1].winnerIdx;
    }
    throw { r3Abort: true }; // 异常长局，防御性放弃
  }

  /** rollout 单步：基线贪心打分（无上下文，快）；闲家中后盘评完全部代表候选，
   * 不因引擎枚举顺序漏看唯一将吃牌；庄家及选主模拟保留原预算与行为。
   *  （rollout 增强策略已试删 2026-10-28：全员增强高估对手 a-new +0.8pp、
   *  阵营感知增强 τ∈{5,8,10} 无差异——R3 覆盖 45 次/1600 局太稀，保真度无边际） */
  _r3RolloutMove(ss, seat, budget) {
    if (++budget.n > (budget.limit || R3_EVENT_CAP)) throw { r3Abort: true };
    const cands = legalMoves(ss, seat);
    if (cands.length === 0) throw { r3Abort: true };
    if (cands.length <= 1) return cands[0];
    const freeDiscard = this._freeDiscardInSimulation(ss, seat, cands);
    if (freeDiscard) return freeDiscard;
    const capped = !ss.fullRollout && cands.length > R3_ROLLOUT_K ? cands.slice(0, R3_ROLLOUT_K) : cands;
    const isLead = !ss.currentTrick || ss.currentTrick.plays.length === 0;
    let best = capped[0];
    let bestS = -Infinity;
    for (const c of capped) {
      const s = isLead ? this._scoreLead(ss, seat, c, null) : this._scoreFollow(ss, seat, c, null);
      if (s > bestS) { bestS = s; best = c; }
    }
    return best;
  }

  /** 在假设牌局中模拟庄家白墩垫短门，避免推演把“能毙”误算成“必定耗主”。 */
  _freeDiscardInSimulation(ss, seat, candidates) {
    const t = ss.currentTrick, ti = ss.trumpInfo;
    if (seat !== ss.dealerIdx || !t || !ss.emptyVoidSuits || !ss.emptyVoidSuits.has(t.leadCombo.suit)
        || t.plays.some((p) => pointsOf(p.cards, ss.config) > 0)) return null;
    const hand = ss.players[seat].hand;
    if (hand.length <= t.leadCombo.n || hand.some((c) => domainOf(c, ti) === t.leadCombo.suit)) return null;
    const off = candidates.filter((cs) => pointsOf(cs, ss.config) === 0
      && cs.every((c) => domainOf(c, ti) !== 'TRUMP'));
    const lengths = new Map();
    hand.forEach((c) => { const d = domainOf(c, ti); lengths.set(d, (lengths.get(d) || 0) + 1); });
    const shed = (cs) => cs.reduce((n, c) => n + 1 / lengths.get(domainOf(c, ti)), 0);
    off.sort((a, b) => shed(b) - shed(a));
    return off[0] || null;
  }

  /* ------------------------- 辅助 ------------------------- */

  /** 所有模拟共用真实出牌方向；避免顺时针局面重复已出者、漏掉庄家。 */
  _nextSeat(state, seat) {
    const order = state.playOrder
      || (state.config.playDirection === 'clockwise' ? [0, 3, 2, 1] : [0, 1, 2, 3]);
    return order[(order.indexOf(seat) + 1) % order.length];
  }

  /**
   * 阵营归属（双模式统一）：
   * 升级模式 → team 0/1；三打一 → dealer 单阵营 vs attackers（记 dealer=0/attacker=1）。
   * @returns {number} 0=庄家方 / 1=攻方
   */
  _camp(state, playerIdx) {
    if (state.config.gameMode === 'san_da_yi' && state.sanDaYiTeams) {
      return playerIdx === state.sanDaYiTeams.dealer ? 0 : 1;
    }
    return state.players[playerIdx].team === state.players[state.dealerIdx].team ? 0 : 1;
  }

  /** 我这样出能否赢下当前墩（resolveTrick 探针，精确到引擎规则） */
  _wouldWin(state, trick, playerIdx, cards_, combo) {
    try {
      const probe = {
        leadPlayerIdx: trick.leadPlayerIdx,
        leadCombo: trick.leadCombo,
        plays: trick.plays.concat([{
          playerIdx, cards: cards_, combo, isDiscard: false, isEffectiveTrump: false
        }]),
        winnerIdx: null,
        points: 0
      };
      resolveTrick(probe, state.trumpInfo, state.config);
      return probe.winnerIdx === playerIdx;
    } catch (e) {
      return false;
    }
  }

  _maxStrength(cards_, ti) {
    return Math.max(...cards_.map((c) => strengthInDomain(c, ti)));
  }

  _isBiggestSingle(cards_, domainCards_, ti) {
    const s = strengthInDomain(cards_[0], ti);
    return domainCards_.every((c) => strengthInDomain(c, ti) <= s);
  }

  _isBiggestPair(cards_, domainCards_, ti) {
    const s = strengthInDomain(cards_[0], ti);
    const higher = domainCards_.filter((c) => strengthInDomain(c, ti) > s);
    if (higher.length === 0) return true;
    // 高牌不成对（仅一张）→ 仍是最大对
    const byKey = new Map();
    domainCards_.forEach((c) => {
      const k = `${c.suit}-${c.rank}`;
      byKey.set(k, (byKey.get(k) || 0) + 1);
    });
    return higher.every((c) => byKey.get(`${c.suit}-${c.rank}`) < 2);
  }

  _isBiggestInDomain(cards_, domainCards_, ti, cfg) {
    // 拖拉机头是该门最大对 → 近似最大拖
    return this._isBiggestPair(cards_.slice(0, 2), domainCards_, ti);
  }

  _currentWinnerTeam(state, trick, ti, cfg) {
    const wp = this._currentWinnerPlay(state, trick, ti, cfg);
    return wp ? this._camp(state, wp.playerIdx) : -1;
  }

  /** 墩内当前最大者的出牌记录（PlayRecord|null），resolveTrick 探针裁决 */
  _currentWinnerPlay(state, trick, ti, cfg) {
    const probe = {
      leadPlayerIdx: trick.leadPlayerIdx,
      leadCombo: trick.leadCombo,
      plays: trick.plays.slice(),
      winnerIdx: null,
      points: 0
    };
    try {
      resolveTrick(probe, ti, cfg);
    } catch (e) {
      return null;
    }
    return probe.plays.find((p) => p.playerIdx === probe.winnerIdx) || null;
  }
}

/** 牌面数值辅助（非规则数值，排序用） */
function rankNum(card) {
  const v = { J: 11, Q: 12, K: 13, A: 14 };
  return v[card.rank] || (card.isJoker ? 16 : parseInt(card.rank, 10));
}

module.exports = { GreedyStrategy, rankNum };
