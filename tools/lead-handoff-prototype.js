/**
 * tools/lead-handoff-prototype.js —— S22「闲家自己没实力时，把下一墩的牌权让给强牌队友」的原型（工具侧，不进 bundle）。
 * 2026-12-18 用户提出。录像牌上的结论：队友拿到牌权之后接下来几墩闲家确实多得分，但到收局又还了回去，
 * 终局分和胜负都不变。2026-12-21 用户决定照这个打法做进产品：产品里是直译版（strategy-greedy.js 的 _handoffLead /
 * _handoffFollow，AI_S22 缺省开），和这里的 AI_S22_DIRECT=1 逐局相同（台账 S22 一节第 10 节）。
 * 这个文件留着做复核：原版（模拟这一墩、算净收益）、开天眼、probe 模式都只在原型里有。
 * tools/handoff-eval.js（定点评估）和 tools/lead-handoff-probe.js（描述性探针）把它挂在策略实例上用。
 *   _handoffLead 是我自己设计的写法（模拟这一墩、算净收益）；AI_S22_DIRECT=1 是用户原话的直译版。
 * 挂上以后它盖掉产品里的同名方法；量它的时候线上那条线要带 AI_S22=0（handoff-eval / probe 默认如此）。
 * 数字见 docs/AI-LONG-TERM-UPGRADE.md 的 S22 一节。
 *
 * 用法：const ai = attachLeadHandoff(new SharedAttackStrategy('normal'), { AI_S22: 'probe', AI_S22_GAP: 1.5 })
 *   AI_S22：'1' 按让牌出手；'probe' 只把让牌建议记进 ai.s22Probe、不改变出牌；不传或 '0' 原样返回。
 *   AI_S22_LEAD=0 / AI_S22_FOLLOW=0 关掉领出 / 跟牌让牌；AI_S22_GAP 队友牌权价值比自己多多少才让（默认 2.5）；
 *   AI_S22_PTS_W 带分的必赢单元每分加多少（0.05）；AI_S22_MARGIN 领出让牌的最小收益（2）；AI_S22_RISK 允许增加的庄家赢墩概率（0.15）；
 *   AI_S22_TOL 允许比原领出低多少打分（10）；AI_S22_SAMPLES 采样数（16）；AI_S22_LEADS 参与比较的领出数（6）；
 *   AI_S22_SELF=1 / only 跟牌让牌加一条 / 只用「自己出完这手后能安全兑现的分 ≤ AI_S22_SELF_MAX」（默认 0）；
 *   AI_S22_NET=0 领出让牌的收益不扣赢家花掉的牌；AI_S22_TAKE=cal 模拟里的跟牌方按实测比例去赢（默认能赢就赢）；
 *   AI_S22_DIRECT=1 领出让牌改用直译版：自己牌权价值 ≤ AI_S22_DIRECT_WEAK（1）、某队友高出的差 ≥ AI_S22_GAP 时，
 *   领一手强队友接得住的牌（采样里接得住的比例 ≥ AI_S22_DIRECT_P（0.5）；打分不比原领出低过 AI_S22_DIRECT_TOL（10））；
 *   AI_S22_S18=0 让牌领出仍交给 S18 改写。
 *
 * 两个动作：
 *   牌权价值（_leadPower）：同一组符合公开约束的采样里，各家手里的单元（对子整组、散单各一组）庄家压不住的个数，对采样取平均；
 *   自己用真实手牌、队友和庄家用采样。只用公开信息，不读队友手牌和底牌。
 *   跟牌让牌（_handoffFollow）：本墩已锁定归闲家、队友在压，本家这手不带分的超压会把牌权抢过来时考虑让牌。
 *   领出让牌（_handoffLead）：有队友的牌权价值明显更高时，在合理的领出里挑整墩牌权价值最高的一手（_leadOutcomes 只模拟本墩）；
 *   AI_S22_DIRECT=1 时不做这个模拟，直接领进强队友接得住的那一门（_handoffDirect）。
 *   残局精确搜索 / PIMC 已经改过出牌的位置不插手；领出让牌只在手牌 >10 张时做。
 */
'use strict';

const { parseCombo, domainOf, pointsOf, strengthInDomain } = require('../miniprogram/engine/combo');
const { legalMoves } = require('../miniprogram/engine/validate');
const { playKey } = require('../miniprogram/ai/hand-plan');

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

/**
 * S22：牌权价值。同一组符合公开约束的采样里，各家手里的单元（对子整组、散单各一组，同一张牌只算一次）
 * 庄家压不住的个数，对采样取平均；庄家一侧对称地算三家闲家都压不住的单元。
 * 自己用真实手牌、队友和庄家用采样，量纲一致。只用公开信息：别人的张数由自己的手牌和本墩已出张数推，
 * 不读队友手牌和底牌。每次决策只算一次（缓存在 ctx 上），采样同时留给 _leadOutcomes 用。
 * @returns {{seats: Map<number, number>, value: Function, me: number, mates: number[], dealerIdx: number,
 *            assignments: Array, groups: Array, after: Function}|null} after(cards)：自己出掉这手后的牌权价值
 */
function _leadPower(state, playerIdx, ctx) {
  const o = this.s22Opt;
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
    const assignments = this._r5Assignments(unseen, groups, ti, o.S22_SAMPLES, this._beliefSpec(ctx, groups));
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
function _s22Value(hand, threats, ti, cfg) {
  const o = this.s22Opt;
  let v = 0;
  for (const cs of leadUnits(hand)) if (this._unitUnbeatable(cs, threats, ti)) v += 1 + o.S22_PTS_W * pointsOf(cs, cfg);
  return v;
}

/** 这组牌（单张或对子）领出去，threats（每家一手牌）都压不住：同门没有更大的同型单元，缺门的也没有对应的主牌可毙。 */
function _unitUnbeatable(cs, threats, ti) {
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
 * S22：本墩已锁定归闲家、队友在压，本家这手（不带分的超压）会把牌权抢过来时考虑让牌。
 * 触发两种：① 在压的队友牌权价值比自己出完这手后明显更高（公开采样估计）；
 * ② AI_S22_SELF=1 / only：只看自己——出掉这手后能安全兑现的分不超过 AI_S22_SELF_MAX，拿到牌权也没处用。
 * 队友的牌力只能估计（估计值与真值相关约 0.25），自己的是确切的；only 时不再看队友。
 * 让法 = 在不赢这墩的跟法里按原打分选。只管不带分的超压：带分的那手本意在落袋，拿确定的分换牌权不在这里做。
 */
function _handoffFollow(state, playerIdx, ctx, candidates, pick) {
  const o = this.s22Opt;
  const trick = state.currentTrick, ti = state.trumpInfo, cfg = state.config;
  if (!trick || !trick.plays.length) return null;
  const winner = this._currentWinnerPlay(state, trick, ti, cfg), hand = state.players[playerIdx].hand;
  if (!winner || winner.playerIdx === playerIdx || winner.playerIdx === ctx.sdy.dealerIdx
      || hand.length <= trick.leadCombo.n || pointsOf(pick, cfg) > 0
      || !this._teamLocked(state, playerIdx, ctx, trick)
      || !this._wouldWin(state, trick, playerIdx, pick, parseCombo(pick, ti, cfg))) return null;
  const selfWeak = o.S22_SELF && this._cashPlan(state, playerIdx, pick, ctx).points <= o.S22_SELF_MAX;
  if (!selfWeak && o.S22_SELF !== 'only') {
    const power = this._leadPower(state, playerIdx, ctx);
    if (!power || power.value(winner.playerIdx) < power.after(pick) + o.S22_GAP) return null;
  }
  const ducks = candidates.filter((cs) => !this._wouldWin(state, trick, playerIdx, cs, parseCombo(cs, ti, cfg)));
  if (!ducks.length) return null;
  return ducks.reduce((best, cs) => this._scoreFollow(state, playerIdx, cs, ctx) > this._scoreFollow(state, playerIdx, best, ctx) + 1e-9 ? cs : best);
}

/**
 * S22：自己拿着牌权、有队友的牌权价值明显更高时，在合理的领出里挑整墩牌权价值最高的一手。
 * 「合理」= 不比原领出多带分、原打分低得不多、庄家赢墩的概率不明显变高；收益 = 改后这一墩的牌权价值 − 原来的。
 * 只在手牌 >10 张时做：之后的领出有 PIMC 整局推演。
 */
function _handoffLead(state, playerIdx, ctx, candidates, pick) {
  const o = this.s22Opt;
  const hand = state.players[playerIdx].hand, ti = state.trumpInfo, cfg = state.config;
  if (hand.length <= 10 || candidates.length < 2) return null;
  const power = this._leadPower(state, playerIdx, ctx);
  if (!power || !power.mates.some((m) => power.value(m) >= power.me + o.S22_GAP)) return null;
  if (o.S22_DIRECT) return this._handoffDirect(state, playerIdx, ctx, candidates, pick, power);
  const leads = candidates.filter((cs) => {
    const co = parseCombo(cs, ti, cfg);
    return co && ['single', 'pair'].includes(co.type);
  });
  // 先按原打分取前几位，加上原领出；每手都要乘采样数模拟本墩。
  const byScore = leads.slice().sort((a, b) => this._scoreLead(state, playerIdx, b, ctx) - this._scoreLead(state, playerIdx, a, ctx));
  const set = byScore.slice(0, o.S22_LEADS);
  if (!set.some((cs) => playKey(cs) === playKey(pick))) set.push(pick);
  const estimates = this._leadOutcomes(state, playerIdx, ctx, set);
  if (!estimates) return null;
  const base = estimates.find((e) => playKey(e.cards) === playKey(pick));
  if (!base) return null;
  // 一墩的牌权价值：这墩归谁，就记谁的牌权价值（庄家赢记负）。AI_S22_NET=1（默认）再扣掉赢家为赢这墩花掉的牌：
  // 队友用大牌接我的领出，那张牌就不能留着领出兑现；不扣的话会高估让牌。
  const everyone = [playerIdx, ...power.mates, power.dealerIdx];
  const worth = (e) => everyone.reduce((n, s) => n + (s === power.dealerIdx ? -e.pWin[s] * power.value(s) + (o.S22_NET ? e.drop[s] : 0)
    : e.pWin[s] * power.value(s) - (o.S22_NET ? e.drop[s] : 0)), 0);
  const baseScore = this._scoreLead(state, playerIdx, pick, ctx), basePts = pointsOf(pick, cfg), baseWorth = worth(base);
  let best = null, gain = o.S22_MARGIN;
  for (const e of estimates) {
    if (e === base || e.pWin[power.dealerIdx] - base.pWin[power.dealerIdx] > o.S22_RISK
        || pointsOf(e.cards, cfg) > basePts
        || this._scoreLead(state, playerIdx, e.cards, ctx) < baseScore - o.S22_TOL) continue;
    const g = worth(e) - baseWorth;
    if (g > gain) { gain = g; best = e.cards; }
  }
  // probe 模式下把估计值留给评估工具（tools/handoff-eval.js）诊断
  if (o.S22_PROBE) this.s22Last = { base: { pWin: base.pWin, worth: baseWorth }, values: { me: power.me,
    mates: power.mates.map((m) => power.value(m)), dealer: power.value(power.dealerIdx) },
    alt: best ? { pWin: estimates.find((e) => e.cards === best).pWin, worth: worth(estimates.find((e) => e.cards === best)) } : null };
  return best;
}

/**
 * S22 直译版（AI_S22_DIRECT=1）：「自己没实力的时候，想到某个队友有强牌但拿不到牌权，就想办法让他拿到下一轮的牌权」
 * 照字面做，不模拟这一墩谁赢、不算净收益：自己手里的牌权价值不超过 AI_S22_DIRECT_WEAK、某个队友明显更高（差 AI_S22_GAP）时，
 * 在合法领出里挑一手「强队友接得住」的——按 _leadPower 的同一组采样，他在这一门有庄家压不住、又比这手大的单元，
 * 这样的采样占到了 AI_S22_DIRECT_P 以上；几手都接得住就取原打分最高的，且不能比原领出多带分、打分低过 AI_S22_DIRECT_TOL。
 * 原领出本来就送得到（同样口径）就不动。上帝视角（采样换成真实手牌）时「接得住」是确切的。
 */
function _handoffDirect(state, playerIdx, ctx, candidates, pick, power) {
  const o = this.s22Opt;
  const ti = state.trumpInfo, cfg = state.config;
  if (power.me > o.S22_DIRECT_WEAK) return null;
  const strong = power.mates.filter((m) => power.value(m) >= power.me + o.S22_GAP);
  if (!strong.length) return null;
  const gi = power.groups.findIndex((g) => g.seat === power.dealerIdx);
  const dom = (cs) => domainOf(cs[0], ti), str = (cs) => strengthInDomain(cs[0], ti);
  // 每个采样里，强队友手里「庄家压不住」的单元
  const catchers = power.assignments.map((asg) => {
    const dealerHand = asg.hands[gi];
    return strong.map((m) => leadUnits(asg.hands[power.groups.findIndex((g) => g.seat === m)])
      .filter((cs) => this._unitUnbeatable(cs, [dealerHand], ti))).filter((units) => units.length);
  });
  const canCatch = (cs) => catchers.filter((list) => list.some((units) => units.some((u) => u.length === cs.length
    && dom(u) === dom(cs) && str(u) > str(cs)))).length / catchers.length;
  if (canCatch(pick) >= o.S22_DIRECT_P) return null; // 原领出本来就送得到
  const baseScore = this._scoreLead(state, playerIdx, pick, ctx), basePts = pointsOf(pick, cfg);
  let best = null, bestScore = baseScore - o.S22_DIRECT_TOL;
  for (const cs of candidates) {
    const co = parseCombo(cs, ti, cfg);
    if (!co || !['single', 'pair'].includes(co.type) || pointsOf(cs, cfg) > basePts || canCatch(cs) < o.S22_DIRECT_P) continue;
    const s = this._scoreLead(state, playerIdx, cs, ctx);
    if (s > bestScore) { bestScore = s; best = cs; }
  }
  // probe 模式下把估计值留给评估工具（tools/handoff-eval.js）分组统计
  if (o.S22_PROBE) this.s22Last = { direct: true, me: power.me, mates: power.mates.map((m) => power.value(m)),
    dealer: power.value(power.dealerIdx), p: best ? canCatch(best) : 0 };
  return best;
}

/** S22 模拟里的基线跟牌：能赢就赢，取打分最高的 */
function _s221BaselineFollow(ss, seat, legal) {
  let next = legal[0], bestScore = -Infinity;
  for (const c of legal) {
    const s = this._scoreFollow(ss, seat, c, null);
    if (s > bestScore) { bestScore = s; next = c; }
  }
  return next;
}

/**
 * S22 模拟里的校准跟牌（AI_S22_TAKE=cal）：实测能赢的墩只有一半左右会去赢（真人当庄 150 局：
 * 庄家在白墩上 54%、末家 34%；闲家压队友 60%、末家 35%；墩内 ≥10 分时大多去赢），按这个比例抽样。
 * 去赢取赢法里打分最高的，不赢取其余里打分最高的；用采样序号做确定性抽签。
 */
function _s22CalibratedFollow(ss, seat, legal, sampleIndex) {
  const o = this.s22Opt;
  const trick = ss.currentTrick, ti = ss.trumpInfo, cfg = ss.config;
  const win = legal.filter((c) => this._wouldWin(ss, trick, seat, c, parseCombo(c, ti, cfg)));
  if (!win.length || win.length === legal.length) return this._s221BaselineFollow(ss, seat, legal);
  const pts = trick.plays.reduce((n, p) => n + pointsOf(p.cards, cfg), 0);
  const bucket = pts >= 10 ? 2 : pts > 0 ? 1 : 0, last = trick.plays.length === 3;
  const cur = this._currentWinnerPlay(ss, trick, ti, cfg);
  const curDealer = cur && cur.playerIdx === ss.dealerIdx;
  const table = seat === ss.dealerIdx ? o.S22_TAKE.dealer
    : curDealer ? o.S22_TAKE.mateDealer : o.S22_TAKE.mateMate;
  const p = table[last ? 'last' : 'mid'][bucket];
  const draw = ((sampleIndex * 2654435761 + seat * 40503 + trick.plays.length * 97 + bucket * 7) % 1000) / 1000;
  const pool = draw < p ? win : legal.filter((c) => !win.includes(c));
  return this._s221BaselineFollow(ss, seat, pool);
}

/** S22：每手领出之后这一墩归谁、得几分。只模拟本墩：其余三家用 _leadPower 的同一组采样，按基线贪心跟牌；不读取真实手牌。 */
function _leadOutcomes(state, playerIdx, ctx, leads) {
  const o = this.s22Opt;
  const power = this._leadPower(state, playerIdx, ctx);
  if (!power) return null;
  const ti = state.trumpInfo, cfg = state.config, n = power.assignments.length;
  const groups = power.groups, seats = groups.map((g) => g.seat);
  try {
    const out = leads.map((cards) => {
      const combo = parseCombo(cards, ti, cfg), wins = [0, 0, 0, 0], drop = [0, 0, 0, 0];
      let points = 0, sampleIndex = -1;
      for (const asg of power.assignments) {
        sampleIndex++;
        const ss = this._r5SimState(state, ctx, playerIdx, seats, asg, 0);
        const bySeat = new Map(groups.map((g, i) => [g.seat, asg.hands[i]]));
        const dealerHand = bySeat.get(power.dealerIdx);
        const myHand = state.players[playerIdx].hand;
        this._r5Apply(ss, playerIdx, cards, combo);
        let seat = this._nextSeat(state, playerIdx);
        while (ss.currentTrick) {
          const legal = legalMoves(ss, seat);
          if (!legal.length) return null; // 模拟异常，整组作废
          const next = o.S22_TAKE_CAL ? this._s22CalibratedFollow(ss, seat, legal, sampleIndex) : this._s221BaselineFollow(ss, seat, legal);
          this._r5Apply(ss, seat, next, parseCombo(next, ti, cfg));
          seat = this._nextSeat(state, seat);
        }
        const result = ss.tricks[0], w = result.winnerIdx;
        wins[w]++;
        points += result.points;
        // 赢家为这墩花掉的牌值多少牌权价值（按同一份采样算）
        const played = ss.completedTricks[ss.completedTricks.length - 1].plays.find((p) => p.playerIdx === w).cards;
        const valueOf = (h) => this._s22Value(h, w === power.dealerIdx
          ? [myHand, ...power.mates.map((m) => bySeat.get(m))] : [dealerHand], ti, cfg);
        drop[w] += valueOf(ss.players[w].hand.concat(played)) - valueOf(ss.players[w].hand);
      }
      return { cards, pWin: wins.map((w) => w / n), points: points / n, drop: drop.map((d) => d / n) };
    });
    return out.some((e) => !e) ? null : out;
  } catch (e) {
    return null;
  }
}

/**
 * 挂到策略实例上。决策链上的位置和当时内嵌在 decidePlay 里的一样：
 *   贪心 → 残局搜索 / PIMC / 接力 → [领出] _cashBeforePair 之后 → 让牌 → _finalizeAttackerPlay → [SharedAttackStrategy] S18。
 * 让牌领出不交给 S18 改写：S18 只在领出时动手，它改掉的让牌领出在这里换回来。
 */
function attachLeadHandoff(ai, flags = {}) {
  const mode = flags.AI_S22;
  if (mode !== '1' && mode !== 'probe') return ai;
  if (ai.s22Opt) throw new Error('attachLeadHandoff 不能重复挂');
  const num = (name, fallback) => (flags[name] !== undefined ? Number(flags[name]) : fallback);
  ai.s22Opt = {
    S22_PROBE: mode === 'probe',
    S22_LEAD: flags.AI_S22_LEAD !== '0',
    S22_FOLLOW: flags.AI_S22_FOLLOW !== '0',
    S22_PTS_W: num('AI_S22_PTS_W', 0.05),
    S22_GAP: num('AI_S22_GAP', 2.5),
    S22_MARGIN: num('AI_S22_MARGIN', 2),
    S22_RISK: num('AI_S22_RISK', 0.15),
    S22_TOL: num('AI_S22_TOL', 10),
    S22_SAMPLES: num('AI_S22_SAMPLES', 16),
    S22_LEADS: num('AI_S22_LEADS', 6),
    S22_SELF: flags.AI_S22_SELF,
    S22_SELF_MAX: num('AI_S22_SELF_MAX', 0),
    S22_TAKE_CAL: flags.AI_S22_TAKE === 'cal',
    // 实测能赢的墩只有一半左右会去赢（tools/follow-take-calibrate.js，真人当庄 150 局）；
    // 庄家压队友、闲家压庄家、闲家压队友三张表，各分非末家 / 末家 × 墩内 0 / 1~9 / 10+ 分
    S22_TAKE: { dealer: { mid: [0.54, 0.57, 0.86], last: [0.34, 0.38, 0.85] },
      mateDealer: { mid: [0.56, 0.57, 0.97], last: [0.99, 0.99, 0.95] },
      mateMate: { mid: [0.6, 0.6, 0.5], last: [0.35, 0.34, 0.11] } },
    S22_NET: flags.AI_S22_NET !== '0',
    S22_DIRECT: flags.AI_S22_DIRECT === '1',
    S22_DIRECT_WEAK: num('AI_S22_DIRECT_WEAK', 1),
    S22_DIRECT_P: num('AI_S22_DIRECT_P', 0.5),
    S22_DIRECT_TOL: num('AI_S22_DIRECT_TOL', 10),
    S22_S18: flags.AI_S22_S18 !== '0'
  };
  for (const fn of [_leadPower, _s22Value, _unitUnbeatable, _handoffFollow, _handoffLead, _handoffDirect, _s221BaselineFollow, _s22CalibratedFollow, _leadOutcomes]) ai[fn.name] = fn;
  // 残局精确搜索 / PIMC 这一手改过出牌就不插手
  for (const name of ['_solveEndgame', '_solvePIMC']) {
    const orig = ai[name];
    ai[name] = function (...args) {
      const r = orig.apply(this, args);
      if (r) this.s22Searched = true;
      return r;
    };
  }
  const cash = ai._cashBeforePair, finalize = ai._finalizeAttackerPlay, decide = ai.decidePlay;
  ai._cashBeforePair = function (state, playerIdx, ctx, candidates, pick) {
    pick = cash.call(this, state, playerIdx, ctx, candidates, pick);
    return _s22Decide.call(this, state, playerIdx, ctx, candidates, pick, true) || pick;
  };
  ai._finalizeAttackerPlay = function (state, playerIdx, ctx, candidates, pick) {
    const trick = state.currentTrick;
    if (trick && trick.plays.length) pick = _s22Decide.call(this, state, playerIdx, ctx, candidates, pick, false) || pick;
    pick = finalize.call(this, state, playerIdx, ctx, candidates, pick);
    if (this.s22Handoff && pick !== this.s22Handoff) this.s22Handoff = false; // 破满分的收尾改掉了这手
    return pick;
  };
  ai.decidePlay = function (state, playerIdx, rng) {
    this.s22Handoff = false;
    this.s22Last = null;
    this.s22Searched = false;
    const pick = decide.call(this, state, playerIdx, rng);
    return this.s22Opt.S22_S18 && this.s22Handoff && pick !== this.s22Handoff ? this.s22Handoff : pick;
  };
  return ai;
}

/** 让牌这一步：isLead 为真是领出，否则是跟牌。返回改出的牌；不改变出牌时返回 null */
function _s22Decide(state, playerIdx, ctx, candidates, pick, isLead) {
  const o = this.s22Opt;
  if (ctx.sdy.isDealer || this.s22Searched || this.difficulty === 'easy') return null;
  const handoff = isLead ? (o.S22_LEAD && this._handoffLead(state, playerIdx, ctx, candidates, pick))
    : (o.S22_FOLLOW && this._handoffFollow(state, playerIdx, ctx, candidates, pick));
  if (!handoff) return null;
  if (o.S22_PROBE) (this.s22Probe || (this.s22Probe = [])).push({ state, playerIdx, pick, alt: handoff, kind: isLead ? 'lead' : 'follow', info: this.s22Last });
  else this.s22Handoff = handoff;
  return o.S22_PROBE ? null : handoff;
}

module.exports = { attachLeadHandoff, leadUnits };
