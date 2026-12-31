/** 庄家训练：随公开出牌逐步开放队友的粗略牌力，模拟高手算牌；不开放完整手牌。 */
'use strict';

const { GreedyStrategy } = require('./strategy-greedy');
const { domainOf, pointsOf, strengthInDomain, parseCombo } = require('../engine/combo');
const { buildSuitDefense, suitDiscardCost } = require('./suit-defense');
const { playKey } = require('./hand-plan');

/** Node 侧消融开关（浏览器/小程序无 process，恒为默认开） */
function envFlag(name) {
  try {
    return typeof process !== 'undefined' && process.env ? process.env[name] : undefined;
  } catch (e) {
    return undefined;
  }
}
// S11（2026-12-15 百局审计）：守门收尾里「必输墩先少送分」。庄家（真人）领出必赢
// 甩牌时，原逻辑先按守门长度筛候选、再看分：牌谱 G23 第 5 墩 10 张主甩下，东为
// 保住 6 张♠一次送出 25 分（含两张♥10），庄家 40→105 直接成庄。
// 真人当庄模式 300 局（代理庄 + 3 个 SharedAttackStrategy 闲家）：单独开 68→64，
// 与 strategy-greedy.js 的 S11（垫牌量纲）合计 68→56。
// AI_S11_FINALIZE=0 关闭。
const FEAT_S11_FINALIZE = envFlag('AI_S11_FINALIZE') !== '0';
// S16（2026-12-17 真人锚定对照，142 局）：真人当庄时，队友在压、庄家还没出手的墩，原有的
// 喂分试探偏保守——真人缺门时并不见牌就毙（墩内 0 分只 52% 用主毙，AI 庄家 94%）。给
// 「不改变归属」的带分跟法再加 S16_FEED × 分（推演里的模拟局面同样生效）。
//   真人锚定重放（这类改动不改变本墩归属，真人的录像出牌对得上，可以 A/B）：
//     真人场均 98.6 → 95.4、成庄 81 → 76、闲家胜 61 → 66；反向旋钮 +0.1 ± 3.9、
//     同局面随机打 −0.5 ± 3.9（都无效）。
//   无偏基准 ai-shared-bench 128 场景（AI 庄家四种风格）：75.0% → 75.0%（新赢 5 / 丢 5）。
//   全 AI 模式不启用（实测庄分 +2.7 ± 3.6，偏亏），所以只在真人独自坐庄时生效。
// AI_S16=0 关闭，AI_S16_FEED 调强度。
const FEAT_S16 = envFlag('AI_S16') !== '0';
const S16_FEED = Number(envFlag('AI_S16_FEED')) || 6;
// S18（2026-12-17 真人闲家牌路模仿）：真人的优势在具体出哪一张。用真人当闲家的 45 局、752 个出牌
// 决策训练的小网络（ai/attacker-imitation-model.js）给全部合法出法打「像不像真人出的」分；线上闲家
// 先出自己的选择，模型分最高的不是它、且领先超过 S18_MARGIN 时才改成那一手。只在真人独自坐庄时启用。
//   陪练 = 模仿庄家（真人当庄 142 局训练，与本模型的数据不重叠），同牌对照，三组各 426 局：
//     闲家胜 156 → 165、152 → 164、156 → 160（新赢/新输 15/6、17/5、11/7），
//     庄分 −1.07 ± 0.95、−0.83 ± 0.83、−0.31 ± 0.87；只看随机牌（852 局）：302 → 315（25/12）。
//     对照：在同样的干预点上随机换一手，闲家胜 159、158、156；阈值 2.5 是 165、161、167（来回换牌，没有净收益）。
//   学到的牌路很集中：线上闲家要领副牌单张时改成领对子（100 局里改 31 手，30 手是这一种）。
// AI_S18=0 关闭，AI_S18_MARGIN 调阈值。
const FEAT_S18 = envFlag('AI_S18') !== '0';
const S18_MARGIN = Number(envFlag('AI_S18_MARGIN')) || 4;
const { attackerImitation } = require('./attacker-imitation-model');
// S19（2026-12-18 真人庄家牌路模仿）：AI 坐庄时按真人庄家模型出牌和埋底（ai/dealer-imitation-model.js，
// 真人当庄 142 局、2347 个出牌决策训练：留出局上真人选的那一手排第一 62.7%，AI 庄家 49.9%）。
// 庄家座位不是真人时启用——真人当闲家时的 AI 庄家、全 AI 对局都算；简单难度的 AI 不走这个类，不变。
//   对当前 AI 闲家（真人当庄模式，同一批 142 副牌）：庄家场均 102.7、成庄 83（埋底照录像），
//   101.2、成庄 86（模型自己埋底）；原 AI 庄家 86.2、成庄 64；真人 98.6、成庄 81。
//   全 AI 对局（tools/human-like-bench.js --all-ai，426 局 = 142 录像 + 284 随机，同样的闲家）：
//     庄家场均 87.4 → 101.8（+14.45 ± 3.41），成庄 202 → 265，闲家胜 224 → 161；只看随机牌 136 → 181 成庄。
//     埋底：模型埋底比原来的多 3.1 ± 3.5 分，成庄 181 对 185（打平），取模型——和出牌模型同一批数据学的。
// AI_S19=0 关闭；AI_S19_BURY=0 只换出牌、埋底仍用原来的。
const FEAT_S19 = envFlag('AI_S19') !== '0';
const FEAT_S19_BURY = envFlag('AI_S19_BURY') !== '0';
const { dealerImitation, dealerBuryImitation } = require('./dealer-imitation-model');
// AI 坐庄时（真人当闲家的 AI 队友、全 AI 对局）闲家也用 S18：对 S19 庄家，随机牌 568 局闲家胜 213 → 221
// （新赢/新输 14/6），录像牌 58 → 62。默认开，AI_S18_ALL=0 关闭。
// S16 在 AI 坐庄时不启用（AI_S16_ALL=1 才开）：对 S19 庄家随机牌 213 → 193（40/60），对 AI 庄家四种风格也偏亏。
// S20（strategy-greedy.js 的 _pairRunLead）：对子跑分领出不再交给 S18 改写。AI_S20_S18=0 时仍交给 S18。
const FEAT_S20_S18 = envFlag('AI_S20_S18') !== '0';
const FEAT_S16_ALL = envFlag('AI_S16_ALL') === '1';
const FEAT_S18_ALL = envFlag('AI_S18_ALL') !== '0';
// S21（默认开，AI_S21=0 关）：它自己定的领出（出 A 形态的 A、换牌形态的探子单张，见 strategy-greedy.js）不交给 S18 改写。
const FEAT_S21_S18 = envFlag('AI_S21_S18') !== '0';
// S22（默认开，AI_S22=0 关；strategy-greedy.js 的 _handoffLead）：让牌权给强牌队友的领出不再交给 S18 改写——
// S18 学的是真人闲家的领出习惯，会把这一手改回自己认为最好的领出，让牌就落空了。AI_S22_S18=0 时仍交给 S18。
const FEAT_S22_S18 = envFlag('AI_S22_S18') !== '0';
// S27（默认开，AI_S27=0 关；strategy-greedy.js 的 _voidAttackBanned）：庄家示缺、估着没分、没有队友示缺的门不许主动攻，
// S18 也不把领出改成这种门；收局 8 张以内（AI_S27_MIN_HAND）整条规则不生效，这一道跟着不生效（_isBannedVoidLead 里判）。
const FEAT_S27_S18 = envFlag('AI_S27') !== '0' && envFlag('AI_S27_FINALIZE') !== '0';

function canShareHands(state, viewerIdx) {
  if (state.config.gameMode !== 'san_da_yi' || state.phase !== 'PLAYING') return false;
  const dealer = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  return !!state.players[dealer].isHuman && viewerIdx !== dealer
    && state.players.every((p, seat) => seat === dealer || p.isHuman === false);
}

/** 三打一里这手牌是不是 AI 在坐庄（庄家座位不是真人） */
function isAiDealer(state, seat) {
  if (state.config.gameMode !== 'san_da_yi') return false;
  const dealer = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  return seat === dealer && !state.players[dealer].isHuman;
}

/** 三打一里是不是「AI 坐庄、这一家是 AI 闲家」——全 AI 对局和真人当闲家时的 AI 队友 */
function isAiDealerTeam(state, seat) {
  if (state.config.gameMode !== 'san_da_yi' || state.phase !== 'PLAYING') return false;
  const dealer = state.sanDaYiTeams ? state.sanDaYiTeams.dealer : state.dealerIdx;
  return seat !== dealer && !state.players[dealer].isHuman && !state.players[seat].isHuman;
}

/** 仅由公开历史决定开启时机、可读的门及精度；大甩牌也不能一墩解锁全部信息。 */
function readingProgress(state) {
  const tricks = state.completedTricks || [], exposure = new Map();
  let played = 0;
  for (const t of tricks) {
    played += t.plays.reduce((n, p) => n + p.cards.length, 0);
    if (t.leadCombo && t.leadCombo.type !== 'eight') {
      const d = t.leadCombo.suit;
      exposure.set(d, (exposure.get(d) || 0) + 1);
    }
  }
  const stage = tricks.length < 3 || played < 16 ? 0
    : tricks.length >= 8 && played >= 48 ? 3
      : tricks.length >= 6 && played >= 32 ? 2 : 1;
  return { stage, exposure, width: stage === 3 ? 2 : stage === 2 ? 3 : 4 };
}

class SharedAttackStrategy extends GreedyStrategy {
  _buildCtx(state, playerIdx) {
    const ctx = super._buildCtx(state, playerIdx);
    if (!canShareHands(state, playerIdx)) return ctx;
    const progress = readingProgress(state);
    if (!progress.stage || !ctx.knowledge || !ctx.knowledge.consistent) return ctx;
    ctx.trumpTail = this._readTrumpTail(state, playerIdx, ctx, progress);
    if (this.suitDefenseEnabled !== false) ctx.suitDefense = buildSuitDefense(state, playerIdx, ctx);
    const domains = [...progress.exposure].filter(([d, times]) => times >= 2).map(([d]) => d);
    if (!domains.length) return ctx;
    ctx.teamReadings = new Map();
    ctx.readingStage = progress.stage;
    state.players.forEach((p, seat) => {
      if (seat === playerIdx || seat === ctx.sdy.dealerIdx) return;
      const readings = new Map();
      for (const d of domains) {
        const publicRange = ctx.knowledge.seats[seat].domains.get(d);
        // 公开信息已经足够精确时，不再读取暗牌；范围只作采样偏好，不当作锁墩证据。
        if (publicRange.count.max - publicRange.count.min < progress.width) continue;
        const count = p.hand.filter((c) => domainOf(c, state.trumpInfo) === d).length;
        const low = Math.floor(count / progress.width) * progress.width;
        readings.set(d, { min: low, max: low + progress.width - 1 });
      }
      if (readings.size) ctx.teamReadings.set(seat, readings);
    });
    return ctx;
  }

  /** S21（换牌 / 出 A 形态）：真人独自坐庄时生效（全 AI 对局没有增益，AI_S21_ALL=1 才开） */
  _freshSuitSwapOn(state, playerIdx) {
    return super._freshSuitSwapOn(state, playerIdx) || canShareHands(state, playerIdx);
  }

  decidePlay(state, playerIdx, rng) {
    // S19：AI 坐庄，按真人庄家牌路模型出牌；模型不接手（只剩一手 / 异常）再走原来的贪心。
    // this.imitateDealer：基准工具把庄家座位标成真人时用的实例开关（为了让闲家走真人当庄模式）
    if (FEAT_S19 && (this.imitateDealer || isAiDealer(state, playerIdx))) {
      const pick = dealerImitation(state, playerIdx);
      if (pick) return pick;
    }
    // S16 / S18 的适用范围按真实局面判一次（推演用的模拟局面里没有 isHuman 标记，判不出来）
    const humanDealer = canShareHands(state, playerIdx), aiDealerTeam = !humanDealer && isAiDealerTeam(state, playerIdx);
    const prev = this.humanDealerMode;
    this.humanDealerMode = (FEAT_S16 && humanDealer) || (FEAT_S16_ALL && aiDealerTeam);
    // S28（strategy-greedy.js 的末墩储备）：只在真人独自坐庄时参与（「这只需要考虑我是庄家的情况」）
    const prevS28 = this.s28Mode;
    this.s28Mode = humanDealer;
    try {
      const pick = super.decidePlay(state, playerIdx, rng);
      // S22：让牌权给强牌队友的领出（strategy-greedy.js 记在 this.s22HandoffLead 上，只对这一次决策有效）
      const handoff = this.s22HandoffLead;
      this.s22HandoffLead = null;
      // S18：真人闲家牌路修正。模型只在领出上比线上准（跟牌 69.7% 对 70.7%），所以只在领出时用；
      // 庄家还有满分风险时不插手（线上的防满分收尾是一整套配合，tests/test-ai-suit-defense.js）。
      // 增强件：模型不接手时原样返回线上选择。
      const trick = state.currentTrick;
      // S21（strategy-greedy.js，默认开）：它自己定的领出（闲家在没出过的副门里出的 A；换牌形态的探子单张）不再交给 S18。
      // S18 学的是真人闲家「宁领对、不拆对领单」，和这条规则相反：不拦的话约两成探子被它改成对子
      // （200 局探针里 176 张探子，S18 想改 36 张）。拦不拦对胜负没差别（随机牌 1200 局 467 对 466，录像牌 467 副 177 对 180），
      // 拦是为了让这条规则按用户说的执行。
      // AI_S21_S18=0 时仍交给 S18；S21 不生效的局（全 AI 对局）也不拦。
      if (FEAT_S21_S18 && !(trick && trick.plays.length) && this._s21AppliesToGame(state, playerIdx)
        && this._s21OwnLead(state, playerIdx, pick, this._buildCtx(state, playerIdx))) return pick;
      if (!(FEAT_S18 && humanDealer || FEAT_S18_ALL && aiDealerTeam) || (trick && trick.plays.length)) return pick;
      // S22 / S20：收尾规则选定的领出（让牌权、对子跑分）保持原样。
      if (FEAT_S22_S18 && handoff && pick === handoff) return pick;
      if (FEAT_S20_S18 && this._isPairRunLead(state, playerIdx, pick)) return pick;
      const alt = attackerImitation(state, playerIdx, pick, S18_MARGIN);
      if (!alt) return pick;
      let risky = true; // 判不出满分风险就当有，不改
      let ctx = null;
      try { ctx = this._buildCtx(state, playerIdx); risky = this._hasSweepRisk(state, ctx); } catch (e) { /* 保持不改 */ }
      if (risky) return pick;
      // S27（strategy-greedy.js）：庄家示缺、估着没分、没有队友示缺的门不许主动攻——真人闲家模型也不把领出改成这种门。
      if (FEAT_S27_S18 && ctx && alt !== pick && !this._isBannedVoidLead(state, playerIdx, pick, ctx)
          && this._isBannedVoidLead(state, playerIdx, alt, ctx)) return pick;
      return alt;
    } finally {
      this.humanDealerMode = prev;
      this.s28Mode = prevS28;
    }
  }

  _scoreFollow(state, playerIdx, cards_, ctx) {
    return super._scoreFollow(state, playerIdx, cards_, ctx) + this._humanDealerFeedBonus(state, playerIdx, cards_);
  }

  /** S16：真人当庄、队友在压、庄家还没出手，且这手不改变归属时，带分跟法的加成（分 × S16_FEED）。 */
  _humanDealerFeedBonus(state, playerIdx, cards_) {
    if (!FEAT_S16 || !this.humanDealerMode) return 0;
    const pts = pointsOf(cards_, state.config);
    if (!pts) return 0;
    const trick = state.currentTrick;
    if (!trick || !trick.plays.length) return 0;
    if (trick.plays.some((p) => p.playerIdx === state.dealerIdx)) return 0;
    if (this._currentWinnerTeam(state, trick, state.trumpInfo, state.config) !== 1) return 0;
    if (this._wouldWin(state, trick, playerIdx, cards_, parseCombo(cards_, state.trumpInfo, state.config))) return 0;
    return S16_FEED * pts;
  }

  /** S19：AI 坐庄时按真人庄家模型埋底；张数或来源不对、任何异常，都用原来的埋法 */
  decideBury(state, playerIdx, rng) {
    const pick = super.decideBury(state, playerIdx, rng);
    if (!FEAT_S19 || !FEAT_S19_BURY || !(this.imitateDealer || isAiDealer(state, playerIdx))) return pick;
    const cards = dealerBuryImitation(state, playerIdx), hand = state.players[playerIdx].hand;
    return cards && cards.length === pick.length && cards.every((c) => hand.includes(c)) ? cards : pick;
  }

  /**
   * 清主至少三轮、公开未见主牌至多六张时，只开放“后位能否接当前单主”这一位信息。
   * 不给出王的种类、牌面或真手牌；张数已公开为0的队友也不再读取暗牌。
   */
  _readTrumpTail(state, playerIdx, ctx, progress) {
    const trick = state.currentTrick, ti = state.trumpInfo;
    if (this.trumpTailEnabled === false || state.turnIdx !== playerIdx
        || !trick || trick.leadPlayerIdx !== ctx.sdy.dealerIdx
        || !trick.leadCombo.isTrump || trick.leadCombo.type !== 'single'
        || (progress.exposure.get('TRUMP') || 0) < 3
        || ctx.knowledge.domains.get('TRUMP').unseen > 6
        || state.players[playerIdx].hand.some((c) => domainOf(c, ti) === 'TRUMP')) return null;
    const winner = this._currentWinnerPlay(state, trick, ti, state.config);
    if (!winner || winner.playerIdx !== ctx.sdy.dealerIdx) return null;
    const threshold = strengthInDomain(winner.cards[0], ti);
    const pending = state.players.map((p, seat) => seat).filter((seat) => seat !== playerIdx
      && seat !== ctx.sdy.dealerIdx && !trick.plays.some((p) => p.playerIdx === seat));
    if (!pending.length) return null;
    const readings = pending.map((seat) => {
      if (ctx.knowledge.seats[seat].domains.get('TRUMP').count.max === 0) return false;
      const trumps = state.players[seat].hand.filter((c) => domainOf(c, ti) === 'TRUMP');
      if (trumps.length > 2) return null; // 主力还多，不据此提前开放大牌情报。
      return trumps.some((c) => strengthInDomain(c, ti) > threshold);
    });
    if (readings.some((canBeat) => canBeat === true)) return { canCash: true };
    return readings.every((canBeat) => canBeat === false) ? { canCash: false } : null;
  }

  _chooseTeamFollow(state, playerIdx, ctx, candidates, pick) {
    if (ctx.suitDefense && this._hasSweepRisk(state, ctx)) {
      const score = (cards) => this._scoreFollow(state, playerIdx, cards, ctx);
      return candidates.reduce((best, cards) => score(cards) > score(best) + 1e-9 ? cards : best, pick);
    }
    if (!ctx.trumpTail) return super._chooseTeamFollow(state, playerIdx, ctx, candidates, pick);
    // 庄家已先出单主，后续只剩同阵营；若有后位可反压，本家垫分不会改变赢墩归属。
    const sign = ctx.trumpTail.canCash ? 1 : -1;
    const hand = state.players[playerIdx].hand, ti = state.trumpInfo;
    const score = (cards) => sign * pointsOf(cards, state.config) * 4
      + (20 - this._maxStrength(cards, ti)) / 20 * 6 + this._discardKeep(cards, hand, ti, ctx);
    return candidates.reduce((best, cards) => score(cards) > score(best) + 1e-9 ? cards : best, pick);
  }

  _solveEarlyPlan(state, playerIdx, ctx, candidates, pick) {
    // 两墩采样不能把已获得的接手情报丢掉，再用随机假设改成送分或错过跑分。
    if (ctx.trumpTail || (ctx.suitDefense && this._hasSweepRisk(state, ctx))) return null;
    return super._solveEarlyPlan(state, playerIdx, ctx, candidates, pick);
  }

  _hasSweepRisk(state, ctx) {
    return ctx.sdy.dealerPts + this._remainingPoints(state, ctx) >= ctx.mem.totalPoints;
  }

  /** 所有局部打分/推演之后执行：实际跑分优先；跑不了分时，守门底线高于囤分。 */
  _finalizeAttackerPlay(state, playerIdx, ctx, candidates, pick) {
    const trick = state.currentTrick, role = ctx.suitDefense;
    if (!role || !trick || !trick.plays.length || !this._hasSweepRisk(state, ctx)) return pick;
    const ti = state.trumpInfo, cfg = state.config, hand = state.players[playerIdx].hand;
    const pts = trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
    const dealerPlayed = trick.plays.some((p) => p.playerIdx === ctx.sdy.dealerIdx);
    const teamLocked = this._currentWinnerTeam(state, trick, ti, cfg) === 1
      && this._teamLocked(state, playerIdx, ctx, trick);
    const cash = candidates.filter((cards) => {
      if (pts + pointsOf(cards, cfg) === 0) return false;
      if (teamLocked) return true;
      const combo = parseCombo(cards, ti, cfg);
      return this._wouldWin(state, trick, playerIdx, cards, combo)
        && (dealerPlayed || (['single', 'pair'].includes(trick.leadCombo.type) && !this._dealerCanBeat(combo, ctx)));
    });
    const score = (cards) => this._scoreFollow(state, playerIdx, cards, ctx);
    if (cash.length) return cash.reduce((best, cards) => pointsOf(cards, cfg) > pointsOf(best, cfg)
      || (pointsOf(cards, cfg) === pointsOf(best, cfg) && score(cards) > score(best)) ? cards : best);
    // 必须跟门/反压时沿用跟牌决策；这里只约束真正可以自由垫牌的选择。
    if (hand.some((c) => domainOf(c, ti) === trick.leadCombo.suit)) return pick;
    const before = hand.filter((c) => domainOf(c, ti) === role.suit).length;
    const pairs = ctx.knowledge.seats[ctx.sdy.dealerIdx].domains.get(role.suit).pairs.max;
    const target = Math.min(before, pairs >= 2 ? 6 : pairs > 0 ? 4 : 3);
    const loss = (cards) => Math.max(0, target - before
      + cards.filter((c) => domainOf(c, ti) === role.suit).length);
    // 必输墩（庄家已出且在压）多张垫牌送出的分是净损失：只在「最少送分」的跟牌之间
    // 按守门长度裁决，不拿送分换守门长度。单张垫牌沿用原逻辑（保大牌/保对仍有价值）。
    if (FEAT_S11_FINALIZE && dealerPlayed && trick.leadCombo.n >= 2
        && this._currentWinnerTeam(state, trick, ti, cfg) === 0) {
      const minPts = Math.min(...candidates.map((cards) => pointsOf(cards, cfg)));
      let floor = candidates.filter((cards) => pointsOf(cards, cfg) === minPts);
      // S26：三家没主时，把某门最大牌的护张垫不够的垫法不进「最少送分」这一档（都垫不够时照旧），免得守门长度把贪心选好的垫法换成拆护张的
      if (ctx.cover && ctx.cover.size) {
        const kept = floor.filter((cards) => !this._coverBreakCost(cards, hand, ti, ctx));
        if (kept.length) floor = kept;
      }
      const inFloor = floor.some((cards) => playKey(cards) === playKey(pick));
      return floor.reduce((best, cards) => loss(cards) < loss(best)
        || (loss(cards) === loss(best) && !inFloor && score(cards) > score(best) + 1e-9) ? cards : best,
      inFloor ? pick : floor[0]);
    }
    const minLoss = Math.min(...candidates.map(loss));
    const protectedMoves = candidates.filter((cards) => loss(cards) === minLoss);
    // 同样保住守门长度时，再按赢墩、控牌、分牌成本选择；没有可避开的消耗就合法跟出。
    return protectedMoves.reduce((best, cards) => score(cards) > score(best) + 1e-9 ? cards : best,
      loss(pick) === minLoss ? pick : protectedMoves[0]);
  }

  _discardKeep(cards, hand, ti, ctx) {
    const keep = super._discardKeep(cards, hand, ti, ctx);
    const cashing = ctx && ctx.suitControlSafeFeed && pointsOf(cards, { pointValues: ctx.pointValues }) > 0;
    return ctx && ctx.suitDefense && !cashing ? keep - suitDiscardCost(cards, hand, ti, ctx.suitDefense.suit) : keep;
  }

  _constrainPublicGroups(ctx, groups) {
    super._constrainPublicGroups(ctx, groups);
    if (ctx.teamReadings) for (const g of groups) g.teamReading = ctx.teamReadings.get(g.seat);
  }

  // 队友仍采样多种可能手牌，只对符合粗略长短判断的分布提高权重。
  // 保留四分之一原分布，避免把模拟读牌当成确定事实。庄家和底牌没有读取通道。
  _r5Assignments(unseen, groups, ti, sampleN, weightSpec) {
    if (!groups.some((g) => g.teamReading && g.teamReading.size)) {
      return super._r5Assignments(unseen, groups, ti, sampleN, weightSpec);
    }
    const count = sampleN || 48;
    const assignments = super._r5Assignments(unseen, groups, ti, count * 3, weightSpec);
    if (assignments.length <= count) return assignments;
    const ranked = assignments.map((asg, index) => {
      let cost = 0;
      groups.forEach((g, i) => {
        if (!g.teamReading) return;
        for (const [d, range] of g.teamReading) {
          const n = asg.hands[i].filter((c) => domainOf(c, ti) === d).length;
          cost += Math.max(0, range.min - n, n - range.max);
        }
      });
      return { asg, cost, index };
    }).sort((a, b) => a.cost - b.cost || a.index - b.index).map((e) => e.asg);
    const picked = [], used = new Set();
    let biased = 0, neutral = 0;
    for (let i = 0; i < count; i++) {
      const source = i % 4 === 3 ? assignments : ranked;
      let cursor = i % 4 === 3 ? neutral : biased;
      while (cursor < source.length && used.has(source[cursor])) cursor++;
      if (cursor >= source.length) break;
      const asg = source[cursor++];
      picked.push(asg); used.add(asg);
      if (i % 4 === 3) neutral = cursor;
      else biased = cursor;
    }
    return picked;
  }
}

module.exports = { SharedAttackStrategy, canShareHands, readingProgress, isAiDealer, isAiDealerTeam };
