/**
 * h5/js/app.js —— 三打一 H5 版主程序。
 *
 * 忠实移植 miniprogram/pages/table/table.js 的全部逻辑（渲染/AI 驱动/双动画/智能选牌/结算），
 * setData → 直接 DOM 更新；wx.* → DOM 等价实现（toast/localStorage/震动）。
 * 引擎经 game-bundle.js（tools/build-bundle.js 生成）零改动复用。
 */
'use strict';

(function () {
  // ===== 加载自检与错误显示（真机无控制台，页面顶部红条直显错误） =====
  function showErrBar(msg) {
    let bar = document.getElementById('err-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'err-bar';
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;background:#d0342c;color:#fff;font-size:12px;padding:8px 12px;word-break:break-all;';
      (document.body || document.documentElement).appendChild(bar);
    }
    bar.textContent = '⚠ ' + msg;
  }
  window.addEventListener('error', (e) => {
    showErrBar((e.message || '脚本错误') + (e.filename ? ' @' + e.filename.split('/').pop() + ':' + e.lineno : ''));
  });
  if (!window.GameCore) {
    showErrBar('游戏引擎(game-bundle.js)未加载成功——请刷新重试；若反复出现请检查网络');
    return;
  }

  const C = window.GameCore;
  const { GameService, createConfig, DEFAULT_CONFIG, fmt, storage, STORAGE_KEYS, stats, createRng, ruleConfig, scoreBidOptions } = C;
  // 音效模块（sound.js 未加载时静默降级为空操作，游戏不受影响）
  const Sfx = window.SoundFx || { play() {}, unlock() {}, state: () => 'idle', isEnabled: () => false, toggle: () => false, isMusicOn: () => false, toggleMusic: () => false };

  /* ========== wx 等价物 ========== */
  // storage/adapter 检测 wx.setStorageSync —— 注入 localStorage 版 wx 垫片后存档直接持久化
  window.wx = {
    setStorageSync: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 满/隐私模式静默 */ } },
    getStorageSync: (k) => {
      try {
        const raw = localStorage.getItem(k);
        return raw === null ? '' : JSON.parse(raw);
      } catch (e) { return ''; }
    },
    removeStorageSync: (k) => { try { localStorage.removeItem(k); } catch (e) { /* 忽略 */ } },
    vibrateShort: () => { if (navigator.vibrate) navigator.vibrate(15); }
  };

  /* ========== 小工具 ========== */
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, html) => {
    const d = document.createElement(tag || 'div');
    if (cls) d.className = cls;
    if (html !== undefined) d.innerHTML = html;
    return d;
  };
  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    t.classList.remove('toast--hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.classList.add('toast--hidden'); setTimeout(() => { t.hidden = true; }, 300); }, ms || 1800);
  }
  const SYMBOLS = { S: '♠', H: '♥', C: '♣', D: '♦' };
  const SEAT_LABELS = ['南', '东', '北', '西'];

  /* ========== 视图切换 ========== */
  let match3UI = null;
  let popstarUI = null;
  let pokerUI = null;
  let breakoutUI = null;
  let sudokuUI = null;
  let mahjongUI = null;
  function showView(name) {
    if (match3UI) match3UI.close();
    if (popstarUI) popstarUI.close();
    if (pokerUI) pokerUI.close();
    if (breakoutUI) breakoutUI.close();
    if (sudokuUI) sudokuUI.close();
    if (mahjongUI) mahjongUI.close();
    ['lobby', 'match3', 'popstar', 'poker', 'breakout', 'sudoku', 'mahjong', 'home', 'rules', 'public-replays', 'table'].forEach((v) => { $('view-' + v).hidden = (v !== name); });
    const arcade = ['poker', 'lobby', 'match3', 'popstar', 'breakout', 'sudoku', 'mahjong'].includes(name);
    document.documentElement.classList.toggle('arcade-mode', arcade);
    if (Sfx.setActive) Sfx.setActive(!arcade);
    if (name === 'match3' && match3UI) match3UI.open();
    if (name === 'popstar' && popstarUI) popstarUI.open();
    if (name === 'poker' && pokerUI) pokerUI.open();
    if (name === 'mahjong' && mahjongUI) mahjongUI.open();
    if (name === 'breakout') {
      if (!breakoutUI) breakoutUI = window.createBreakoutUI({ navigate: showView, storage });
      breakoutUI.open();
    }
    if (name === 'sudoku') {
      if (!sudokuUI) sudokuUI = window.createSudokuUI({ navigate: showView, storage });
      sudokuUI.open();
    }
  }

  /* ========== 卡牌 DOM ========== */
  /**
   * 单张卡牌元素（移植 card 组件 refresh 逻辑）。
   * @param {object} card {id, suit, rank, isJoker, isTrump, pointValue}
   */
  function cardEl(card, opts) {
    const o = opts || {};
    const d = el('div', 'card');
    const isJoker = !!card.isJoker;
    const isBig = card.rank === 'BJ';
    const red = isJoker ? isBig : (card.suit === 'H' || card.suit === 'D');
    let cls = 'card ' + (red ? 'card--red' : 'card--black');
    if (isJoker) cls += ' card--joker' + (isBig ? ' card--joker-big' : '');
    if (card.isTrump) cls += ' card--trump';
    if (o.selected) cls += ' card--selected';
    if (o.dense) cls += ' card--dense';
    if (o.playIn) cls += ' anim-play-in';
    if (o.shaking) cls += ' anim-shake';
    if (o.flash) cls += ' card--flash';
    d.className = cls;
    if (o.styleText) d.setAttribute('style', o.styleText);
    if (o.playInDelay) d.style.animationDelay = o.playInDelay + 'ms';
    // 王：大王=★（红）+正，小王=☆（黑）+副——星占牌面位、正/副占花色位
    const displayRank = isJoker ? (isBig ? '★' : '☆') : card.rank;
    const suitSymbol = isJoker ? (isBig ? '正' : '副') : (SYMBOLS[card.suit] || '');
    d.appendChild(el('div', 'card__corner',
      `<div class="card__rank${isJoker ? ' card__rank--joker' : ''}">${displayRank}</div><div class="card__suit">${suitSymbol}</div>`));
    // 中央大花色 pip：默认隐藏，出牌区启用（.trick-area .card__pip）——叠牌时只有末张全露，
    // 角标仍保留给被压住的前几张当小字冗余
    d.appendChild(el('div', 'card__pip', suitSymbol));
    return d;
  }

  /* ========== 座位信息 DOM ========== */
  function seatEl(p, i, st, animState) {
    const isSDY = st.config.gameMode === 'san_da_yi';
    const vertical = (i === 1 || i === 3);
    const isTurn = st.turnIdx === i && st.phase !== 'SCORING' && st.phase !== 'GAME_OVER';
    let handCount;
    if (animState.dealing && animState.dealCounts) handCount = animState.dealCounts[i] || 0;
    else if (animState.grabbing && i === st.dealerIdx) handCount = Math.min(p.hand.length, p.hand.length - (st.config.bottomCards || 8) + (animState.grabFlyCount || 0));
    else handCount = p.hand.length;
    const camp = isSDY
      ? (st.sanDaYiTeams && st.sanDaYiTeams.dealer === i ? '' : '对手')
      : (i === 2 ? '队友' : (i === 0 ? '' : '对手'));
    let cls = 'seat-info' + (vertical ? ' seat-info--vertical' : '') + (isTurn ? ' seat-info--turn' : '');
    const d = el('div', cls);
    // v2.2 拿底牌者（三打一=叫牌成交的庄家并底时；升级=埋底并底时）：头像绿转金黄
    const avatarCls = 'seat-info__avatar' + (st.bottomMerged && st.dealerIdx === i ? ' seat-info__avatar--gold' : '');
    const badge = (st.dealerIdx === i) ? '<div class="seat-info__dealer-badge">庄</div>' : '';
    // 三打一报分阶段：本座位最新报分/不叫 挂在座位旁（去中心化，不占中央）
    let bidChip = '';
    if (isSDY && st.phase === 'BIDDING') {
      const mine = (st.bids || []).filter((b) => b.type === 'score_bid' && b.playerIdx === i);
      if (mine.length) bidChip = `<div class="seat-info__bid-bubble">叫 ${mine[mine.length - 1].score}</div>`;
      else if ((st.passedBidders || []).includes(i)) bidChip = '<div class="seat-info__bid-bubble seat-info__bid-bubble--pass">不叫</div>';
    }
    d.innerHTML = `
      <div class="${avatarCls}"><span class="seat-info__avatar-text">${SEAT_LABELS[i]}</span>${badge}</div>
      <div class="seat-info__meta">
        <span class="seat-info__name">${p.name}</span>
        ${vertical ? '' : `<span class="seat-info__cards">剩 ${handCount} 张</span>`}
      </div>
      ${isTurn ? '<div class="seat-info__thinking"><span class="seat-info__dot"></span><span class="seat-info__dot seat-info__dot--2"></span><span class="seat-info__dot seat-info__dot--3"></span></div>' : ''}
      ${camp ? `<span class="seat-info__camp${camp === '对手' ? ' seat-info__camp--foe' : ''}">${camp}</span>` : ''}
      ${bidChip}
    `;
    return d;
  }

  /* ========== 游戏主控（移植 table.js Page 逻辑） ========== */
  const G = {
    service: null,
    selectedIds: [],
    lastPickId: null, // smartToggle 本次选入时点的那张（再点它=撤销整组）
    lastAdded: null, // smartToggle 本次选入的组
    prevHandIds: null,
    handVisibleCount: 999,
    dealAnim: { active: false, counts: [0, 0, 0, 0], flyCards: [] },
    grabBottom: { active: false, stage: 'show', dealerIdx: 0, cards: [], flyCount: 0, flyCards: [], reveal: false },
    newGrabIds: null,                   // 刚并入的底牌 id（手牌闪烁提示，看清成牌落位）
    _grabHlTimer: null,
    _dealAnimating: false,
    _grabAnimating: false,
    _grabObservedMerged: undefined,
    _dealTimer: null,
    _dealWatchdog: null,
    _grabTimer: null,
    _aiTimer: null,
    _watchdog: null,
    lastFloatKey: '',
    lastTapCardId: '',
    lastTapAt: 0,
    lastHandKey: '',
    lastTrickPlaysLen: undefined, // 出牌音效：上一帧墩内出牌数
    lastTrickCompletedLen: 0,     // 出牌音效：上一帧已完成墩数
    settlePause: false,           // 末墩扣底暂停：先亮出最后一墩，点「扣底」再弹结算
    settleBtnReady: false,        // 停顿片刻按钮才弹（末墩先入眼）
    _prevPhase: '',               // 上一帧阶段（→SCORING 切换触发暂停）
    _settleBtnTimer: null,
    accountedRoundNo: -1          // 已落账的局号（结算的两个出口共用落账，防双记；新局重置）
  };
  const DOUBLE_TAP_MS = 320;
  const DEAL_STEP_MS = 32;
  const CARD_FLIGHT_MS = 440;

  /** 合并规则配置（rule-config 文件覆盖 → 存档覆盖 → 默认） */
  function buildConfig() {
    let overrides = {};
    try { overrides = storage.getJSON(STORAGE_KEYS.RULE_OVERRIDES) || {}; } catch (e) { overrides = {}; }
    overrides = Object.assign({}, ruleConfig, overrides);
    Object.keys(overrides).forEach((k) => { if (k.charAt(0) === '_') delete overrides[k]; });
    try { return createConfig(overrides); } catch (e) { return DEFAULT_CONFIG; }
  }

  let replayWriteFailed = false;
  function saveReplay(record) {
    window.RoundArchive.save(record).then(() => { replayWriteFailed = false; }).catch(() => {
      if (!replayWriteFailed) toast('云牌谱待传数据保存失败，请检查浏览器存储空间');
      replayWriteFailed = true;
    });
  }

  function startGame() {
    // 重发可在任意时刻触发：先掐掉进行中的发牌/拿底动画与定时器（否则 _dealAnimating/_grabAnimating 残留会卡住 driveAI）
    if (G._dealTimer) { clearInterval(G._dealTimer); G._dealTimer = null; }
    if (G._dealWatchdog) { clearTimeout(G._dealWatchdog); G._dealWatchdog = null; }
    G._dealAnimating = false;
    if (G._grabTimer) { clearTimeout(G._grabTimer); G._grabTimer = null; }
    if (G._grabHlTimer) { clearTimeout(G._grabHlTimer); G._grabHlTimer = null; }
    G._grabAnimating = false;
    G.grabBottom = { active: false, stage: 'done', dealerIdx: 0, cards: [], flyCount: 0, flyCards: [], reveal: false };
    G.newGrabIds = null;
    G.service = new GameService({ config: buildConfig(), rng: createRng(), saveReplay });
    G.selectedIds = [];
    G.lastAdded = null;
    G.prevHandIds = null;
    G._grabObservedMerged = undefined;
    G.lastFloatKey = '';
    G.lastHandKey = '';
    G.settlePause = false;
    G.settleBtnReady = false;
    G.accountedRoundNo = -1;
    if (G._settleBtnTimer) { clearTimeout(G._settleBtnTimer); G._settleBtnTimer = null; }
    G.service.startGame();
    showView('table');
    render();
    driveAI();
  }

  /* ---------- 渲染 ---------- */
  function decorateCard(st, c) {
    const ti = st.trumpInfo;
    let isTrump = false;
    if (ti) {
      try {
        isTrump = c.isJoker || (ti.trumpIds && ti.trumpIds.has ? ti.trumpIds.has(`${c.suit}-${c.rank}`) : false);
      } catch (e) { isTrump = false; }
      if (ti.isNoTrump && !c.isJoker && c.rank === ti.levelRank) isTrump = true;
    } else if (st.config && st.config.gameMode === 'san_da_yi') {
      isTrump = c.isJoker || c.rank === '2'; // 选主前：王与 2 本就是常主，先归主牌区
    }
    return Object.assign({}, c, {
      isTrump,
      pointValue: (st.config.pointValues && st.config.pointValues[c.rank]) || 0
    });
  }

  function buildHandView(st) {
    return st.players[0].hand.map((c) => decorateCard(st, c));
  }

  /**
   * 手牌行宽自愈：行宽取不到时兜底排了一版，等真实布局就位再按实测宽重排铺开。
   * 不依赖 visibilitychange/resize——老内核（华为/X5 等）后台恢复经常一个事件都不发，
   * 故轮询 + 首次触摸双保险：人在看页面时布局必有宽，最多半秒内自愈。
   */
  function armHandRelayout() {
    if (G._handRelayoutArmed) return;
    G._handRelayoutArmed = true;
    let tries = 0;
    const tick = () => {
      if ($('view-table').hidden) { G._handRelayoutArmed = false; return; }
      const row = $('hand-row');
      if (row && row.clientWidth) {
        G._handRelayoutArmed = false;
        G.lastHandKey = '';
        if (G.service) render();
        return;
      }
      if (++tries < 20) setTimeout(tick, 500);
      else G._handRelayoutArmed = false; // 解除占用：下次行宽仍取不到的渲染重新挂
    };
    setTimeout(tick, 500);
  }
  // 触摸兜底（常驻一次性注册）：轮询窗口错过也能在用户第一触时铺开
  const handTouchFix = () => {
    if (!G._handRelayoutArmed) return;
    const row = $('hand-row');
    if (row && row.clientWidth) {
      G._handRelayoutArmed = false;
      G.lastHandKey = '';
      if (G.service) render();
    }
  };
  document.addEventListener('touchstart', handTouchFix, true);
  document.addEventListener('pointerdown', handTouchFix, true);

  /** 手牌挤压诊断条：margin 夹底时亮出实测值（疑难机型定位用；?diag=1 常显） */
  function handDiag(clamped, v) {
    let bar = $('hand-diag');
    if (!clamped && !/[?&]diag=1\b/.test(location.search)) { if (bar) bar.hidden = true; return; }
    if (!bar) {
      bar = el('div', '');
      bar.id = 'hand-diag';
      document.body.appendChild(bar);
    }
    bar.hidden = false;
    bar.textContent = `手牌诊断 row:${Math.round(v.rowW)} vw:${Math.round(window.innerWidth)} card:${Math.round(v.cardPx)} m:${v.marginPx.toFixed(1)} n:${v.n}`;
  }

  function renderHand(st, newIds) {
    const row = $('hand-row');
    const all = buildHandView(st);
    const visible = all.slice(0, Math.max(0, G.handVisibleCount));
    const n = visible.length;
    // 横屏版心随视口宽伸缩（手机≈150rem、超宽屏到 240rem），可用宽度实测算，不再用固定 750rpx 换算值
    const dense = n > 30; // 埋底 33 张才降密度；横屏手牌区宽，25 张常规牌放得下
    const rowCs = getComputedStyle(row);
    // 行宽取不到时退视口宽：jsdom（e2e）无布局 clientWidth 恒 0；真机上 0 尺寸预载/挂起的
    // webview 里 clientWidth、innerWidth 可能都是 0。此时挂自愈：布局一就位就按真实宽重排
    const liveW = row.clientWidth;
    const rowW = liveW || window.innerWidth || 0;
    if (!liveW) armHandRelayout();
    const usablePx = Math.max(120, rowW - parseFloat(rowCs.paddingLeft) - parseFloat(rowCs.paddingRight));
    // 排序：副牌左（花色/牌面升序），主牌右——主牌区再分「王+级牌（常主）」与主花色
    // 两段：2 不散落各花色（三打一级牌恒为 2），主级牌排同级牌最前
    const suitOrder = { S: 1, H: 2, C: 3, D: 4 };
    const rankVal = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, J: 11, Q: 12, K: 13, A: 14, RJ: 15, BJ: 16 };
    const ti0 = st.trumpInfo;
    const levelRank = ti0 ? ti0.levelRank : (st.config.gameMode === 'san_da_yi' ? '2' : '');
    const trumpSuit = ti0 ? ti0.trumpSuit : '';
    const sorted = visible.slice().sort((a, b) => {
      const ta = a.isTrump ? 1 : 0, tb = b.isTrump ? 1 : 0;
      if (ta !== tb) return ta - tb;
      const ga = (a.isJoker || a.rank === levelRank) ? 0 : 1;
      const gb = (b.isJoker || b.rank === levelRank) ? 0 : 1;
      if (ga !== gb) return ga - gb;
      if (a.rank === levelRank && b.rank === levelRank) {
        const pa = a.suit === trumpSuit ? 0 : 1, pb = b.suit === trumpSuit ? 0 : 1;
        if (pa !== pb) return pa - pb;
      }
      const sa = a.isJoker ? 0 : (suitOrder[a.suit] || 9), sb = b.isJoker ? 0 : (suitOrder[b.suit] || 9);
      if (sa !== sb) return sa - sb;
      return (rankVal[a.rank] || 0) - (rankVal[b.rank] || 0);
    });
    const isDealing = all.length > n;
    const newIdSet = new Set(newIds || []);
    const grabFlashSet = new Set(G.newGrabIds || []);
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // 按牌 id 复用节点：发入一张只让新牌入场，已有手牌不再整排闪回。
    const handKey = sorted.map((c) => c.id).join(',') + '|' + n + '|' + (dense ? 1 : 0);
    if (handKey !== G.lastHandKey) {
      G.lastHandKey = handKey;
      const existing = new Map(Array.from(row.querySelectorAll('[data-card-id]'), (d) => [d.dataset.cardId, d]));
      const wanted = new Set(sorted.map((c) => c.id));
      existing.forEach((d, id) => { if (!wanted.has(id)) d.remove(); });
      const divider = row.querySelector('.hand-area__divider') || el('div', 'hand-area__divider');
      let position = 0, hasDivider = false;
      const place = (d) => {
        const at = row.children[position++] || null;
        if (at !== d) row.insertBefore(d, at);
      };
      let firstTrumpSeen = false;
      const built = []; // 先建卡不带间距，量出首张实际像素宽后统一回填
      sorted.forEach((c, i) => {
        const isTrumpHead = c.isTrump && !firstTrumpSeen;
        if (isTrumpHead) firstTrumpSeen = true;
        if (isTrumpHead && i > 0) { place(divider); hasDivider = true; }
        let d = existing.get(c.id);
        if (!d) {
          d = cardEl(c, { playIn: !reduceMotion && (isDealing || G._dealAnimating || newIdSet.has(c.id)) });
          d.dataset.cardId = c.id;
          d.addEventListener('click', () => onCardTap(c));
          d.addEventListener('contextmenu', (e) => onCardContext(e, c));
          d.addEventListener('animationend', (e) => {
            if (e.animationName === 'hand-arrive') d.classList.remove('anim-play-in');
          });
        }
        d.classList.toggle('card--trump', !!c.isTrump);
        d.classList.toggle('card--selected', G.selectedIds.includes(c.id));
        d.classList.toggle('card--dense', dense);
        d.classList.toggle('card--flash', grabFlashSet.has(c.id));
        d.style.marginLeft = '';
        place(d);
        built.push({ d, isTrumpHead, i });
      });
      if (!hasDivider) divider.remove();
      // 间距全程按实测像素，不经 rem 换算：华为等内核根字号（textZoom/无障碍缩放）的
      // 实际渲染值可能与 getComputedStyle 报告不一致，rem 路线会整把算缩（挤中间两侧空白）
      const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 1;
      const probe = built.length ? built[0].d : null;
      const probeCs = probe && getComputedStyle(probe);
      // 占地宽 = clientWidth + 左右边框（全局 border-box：clientWidth 不含边框，漏算会整排外溢）
      const liveCard = probe ? probe.clientWidth : 0;
      const cardPx = liveCard
        ? liveCard + (parseFloat(probeCs.borderLeftWidth) || 0) + (parseFloat(probeCs.borderRightWidth) || 0)
        : (dense ? 8.53 : 11.73) * remPx || 49;
      const minOverlap = Math.max(2, Math.round(cardPx * 0.068)); // ≈原 -0.8rem/11.73rem
      const maxOverlap = Math.round(cardPx * 0.75);               // ≈原 -8.8rem/11.73rem
      let marginPx = n > 1 ? Math.floor(((usablePx - cardPx) / (n - 1)) * 100) / 100 - cardPx : 0;
      const squeezed = marginPx < -maxOverlap;
      if (marginPx > -minOverlap) marginPx = -minOverlap;
      if (marginPx < -maxOverlap) marginPx = -maxOverlap;
      built.forEach((b) => {
        if (b.i === 0) return;
        b.d.style.marginLeft = (b.isTrumpHead ? Math.max(marginPx, -Math.round(cardPx * 0.455)) : marginPx) + 'px';
      });
      handDiag(squeezed, { rowW, cardPx, marginPx, n });
    } else {
      // 集合未变：只同步 selected 态
      const children = row.children;
      for (let i = 0; i < children.length; i++) {
        const d = children[i];
        if (!d.dataset.cardId) continue;
        const on = G.selectedIds.includes(d.dataset.cardId);
        d.classList.toggle('card--selected', on);
      }
    }
    return sorted.map((c) => c.id);
  }

  function renderTrick(st) {
    const area = $('trick-area');
    let trick = st.currentTrick;
    let dim = false;
    // 墩间/结算期展示刚打完的一墩；扣底暂停期全亮静显（不重放入场动画，防重渲闪动）
    if (!st.currentTrick && st.completedTricks.length
      && (st.phase === 'PLAYING' || st.phase === 'SCORING' || st.phase === 'GAME_OVER')) {
      trick = st.completedTricks[st.completedTricks.length - 1];
      dim = !G.settlePause;
    }
    // 出牌音效：墩内出牌数增长（含领出）或墩收齐（末位那声在收墩瞬间）→ 拍牌声；
    // 真人/AI 统一在此捕捉，多张牌逐张错峰。首帧（undefined）不响。
    const plays = st.currentTrick && st.currentTrick.plays ? st.currentTrick.plays : null;
    if (plays && plays.length > G.lastTrickPlaysLen) {
      const p = plays[plays.length - 1];
      Sfx.play('play', { count: p ? p.cards.length : 1 });
    } else if (st.completedTricks.length > G.lastTrickCompletedLen) {
      const t = st.completedTricks[st.completedTricks.length - 1];
      const p = t && t.plays && t.plays[t.plays.length - 1];
      Sfx.play('play', { count: p ? p.cards.length : 1 });
    }
    G.lastTrickPlaysLen = plays ? plays.length : 0;
    G.lastTrickCompletedLen = st.completedTricks.length;
    area.className = 'trick-area' + (dim ? ' trick-area--dim' : '');
    area.innerHTML = '';
    if (!trick || !trick.plays) return;
    const bySeat = { 0: [], 1: [], 2: [], 3: [] };
    trick.plays.forEach((p) => { bySeat[p.playerIdx] = bySeat[p.playerIdx].concat(p.cards.map((c) => decorateCard(st, c))); });
    const seatRow = (cards) => {
      const s = el('div', 'trick-area__seat');
      cards.forEach((c, i) => {
        // 叠牌间距随牌面放大；10 和王牌多露出一些，避免点数或星形被遮住。
        const previous = cards[i - 1];
        const overlap = previous && (previous.rank === '10' || previous.isJoker) ? -2 : -3.87;
        s.appendChild(cardEl(c, { playIn: !dim && !G.settlePause, styleText: `margin-left:${i === 0 ? 0 : overlap}rem` }));
      });
      return s;
    };
    area.appendChild(seatRow(bySeat[2])); // 北
    const mid = el('div', 'trick-area__middle');
    mid.appendChild(seatRow(bySeat[3])); // 西
    const holder = el('div', 'trick-area__bottom-holder');
    area.appendChild(mid).appendChild(holder);
    mid.insertBefore(seatRow(bySeat[1]), holder.nextSibling || null); // 东
    area.appendChild(seatRow(bySeat[0])); // 南
  }

  function clearFlights(wrap) {
    wrap.replaceChildren();
    wrap._flightRoutes = null;
  }

  function tableVector(source, target) {
    const dx = target.left + target.width / 2 - source.left - source.width / 2;
    const dy = target.top + target.height / 2 - source.top - source.height / 2;
    // getBoundingClientRect 是屏幕坐标；竖屏整桌旋转 90°，需逆变换回牌桌坐标。
    const transform = getComputedStyle($('app')).transform;
    const matrix = window.DOMMatrix ? new DOMMatrix(transform === 'none' ? undefined : transform) : null;
    const inverse = matrix && matrix.inverse();
    return {
      x: inverse ? inverse.a * dx + inverse.c * dy : dx,
      y: inverse ? inverse.b * dx + inverse.d * dy : dy
    };
  }

  function flightRoutes(wrap) {
    const layer = wrap.parentElement;
    const source = layer.querySelector('.deal-anim__deck, .grab-anim__glow').getBoundingClientRect();
    return ['#hand-row', '#seat-1', '#seat-2', '#seat-3'].map((selector, seat) => {
      const vector = tableVector(source, document.querySelector(selector).getBoundingClientRect());
      return Object.assign(vector, { angle: [0, -90, 180, 90][seat] });
    });
  }

  function renderFlights(wrap, flights) {
    const refreshRoutes = !wrap._flightRoutes;
    if (flights.length && refreshRoutes) wrap._flightRoutes = flightRoutes(wrap);
    const existing = new Map(Array.from(wrap.children, (d) => [d.dataset.flightId, d]));
    const wanted = new Set(flights.map((f) => f.id));
    existing.forEach((d, id) => { if (!wanted.has(id)) d.remove(); });
    flights.forEach((f) => {
      let d = existing.get(f.id);
      if (d && !refreshRoutes) return; // 正在飞的牌保留节点与动画时间，不重复起飞。
      const fresh = !d;
      if (fresh) {
        d = el('div', 'deal-anim__fly');
        d.dataset.flightId = f.id;
        d.dataset.seat = f.seat;
        d.style.animationDelay = (f.delayMs || 0) + 'ms';
        d.style.animationDuration = CARD_FLIGHT_MS + 'ms';
      }
      const route = wrap._flightRoutes[f.seat];
      d.style.setProperty('--flight-x', route.x + 'px');
      d.style.setProperty('--flight-y', route.y + 'px');
      d.style.setProperty('--flight-angle', route.angle + 'deg');
      if (fresh) wrap.appendChild(d);
    });
  }

  function renderBottomReserve(st) {
    const reserve = $('bottom-reserve');
    const cards = $('bottom-reserve-cards');
    const visible = st && st.config.gameMode === 'san_da_yi' && (st.bottomCards || []).length
      && st.phase !== 'INIT_DEAL' && !G._dealAnimating;
    reserve.hidden = !visible;
    if (!visible) {
      // 新发牌隐藏并重置印记；下一次八张牌落位只播放一遍。
      if (cards.children.length) cards.replaceChildren();
      reserve.dataset.roundKey = '';
      reserve.style.removeProperty('top');
      return;
    }
    const count = st.bottomCards.length;
    const roundKey = [st.seed, st.roundNo, st.redEalCount || 0, count].join(':');
    if (reserve.dataset.roundKey !== roundKey) {
      reserve.dataset.roundKey = roundKey;
      cards.replaceChildren();
      for (let i = 0; i < count; i++) {
        const card = el('div', 'bottom-reserve__card');
        card.style.setProperty('--bottom-index', i);
        cards.appendChild(card); // 印记始终只用牌背，不读取牌面。
      }
    }
    const stage = G.grabBottom.active ? 'grabbing'
      : ['PLAYING', 'SCORING', 'GAME_OVER'].includes(st.phase) ? 'buried'
        : st.bottomMerged ? 'held' : 'waiting';
    reserve.className = 'bottom-reserve bottom-reserve--' + stage;
    $('bottom-reserve-label').textContent = `底牌 ×${count}`;
    $('bottom-reserve-status').textContent = stage === 'waiting' ? '已留底 · 等待拿取'
      : stage === 'grabbing' ? `庄家拿底 ${G.grabBottom.flyCount}/${count}`
        : stage === 'held' ? '庄家已收 · 待埋底'
          : (st.phase === 'GAME_OVER' || (st.phase === 'SCORING' && !G.settlePause)) ? '本局底牌已结算'
            : '已埋好 · 等待扣底';
  }

  function positionBottomReserve() {
    const reserve = $('bottom-reserve'), area = $('trick-area'), actions = $('action-slot');
    const center = reserve.parentElement;
    if (reserve.hidden || !center.clientHeight) return;
    // 拿底展开时沿用刚才的桌心位置，不因叫分条消失而先跳动一次。
    if (G.grabBottom.active && reserve.style.top) return;
    let top = area.offsetTop, bottom = top + area.offsetHeight;
    if (actions.children.length) bottom = Math.min(bottom, actions.offsetTop);
    if (reserve.classList.contains('bottom-reserve--buried') && area.children.length) {
      const north = area.firstElementChild, south = area.lastElementChild;
      top = Math.max(top, area.offsetTop + north.offsetTop + north.offsetHeight);
      bottom = Math.min(bottom, area.offsetTop + south.offsetTop);
    }
    const half = reserve.offsetHeight / 2;
    const middle = area.offsetTop + area.offsetHeight / 2;
    const y = Math.max(top + half + 1, Math.min(middle, bottom - half - 1));
    reserve.style.top = (100 * y / center.clientHeight) + '%';
  }

  function renderAnim() {
    renderBottomReserve(G.service && G.service.getState());
    // 发牌动画层
    const da = $('deal-anim');
    da.hidden = !G.dealAnim.active;
    if (G.dealAnim.active) renderFlights($('deal-anim-fly'), G.dealAnim.flyCards);
    else clearFlights($('deal-anim-fly'));
    // 抓底牌动画层（真人庄家 reveal：底牌翻面亮出，看清抓到了什么）
    const ga = $('grab-anim');
    ga.hidden = !G.grabBottom.active;
    if (G.grabBottom.active) {
      const cardsWrap = $('grab-anim-cards');
      const existing = new Map(Array.from(cardsWrap.children, (d) => [d.dataset.bottomId, d]));
      G.grabBottom.cards.forEach((c, i) => {
        let d = existing.get(c.id);
        if (!d) {
          d = el('div', 'grab-anim__card');
          d.dataset.bottomId = c.id;
          d.style.animationDelay = c.delay + 'ms';
          if (G.grabBottom.reveal && c.card) {
            d.classList.add('grab-anim__card--face');
            d.appendChild(cardEl(c.card, {}));
          }
          cardsWrap.appendChild(d);
        }
        d.classList.toggle('grab-anim__card--gone', i < G.grabBottom.flyCount);
      });
      const label = $('grab-anim-label');
      if (label) label.textContent = (G.grabBottom.reveal && G.grabBottom.stage === 'show') ? '底牌已翻开' : `底牌 ×${G.grabBottom.cards.length}`;
      renderFlights($('grab-anim-fly'), G.grabBottom.flyCards);
    } else {
      clearFlights($('grab-anim-fly'));
      $('grab-anim-cards').replaceChildren();
      $('grab-anim').querySelector('.grab-anim__pile').classList.remove('grab-anim__pile--opening');
    }
  }

  function renderActionBar(st, view) {
    const slot = $('action-slot');
    slot.innerHTML = '';
    // 报分/选主条（选主阶段：bidMode='trump' 由 render 尾部填充，此处需同时覆盖 BIDDING 与 CHOOSE_TRUMP）
    if (!G.dealAnim.active && !G.grabBottom.active && (view.isHumanTurnBid || view.isHumanChooseTrump)) {
      const bar = el('div', 'bid-bar');
      bar.appendChild(el('div', 'bid-bar__tip', view.bidTipText));
      if (view.bidMode === 'score') {
        const opts = el('div', 'bid-bar__options');
        view.scoreOptions.forEach((s) => {
          const b = el('div', 'bid-bar__option', `<span class="bid-bar__option-label">${s}分</span>`);
          b.addEventListener('click', () => onScoreBid(s));
          opts.appendChild(b);
        });
        bar.appendChild(opts);
        const pass = el('div', 'bid-bar__pass', view.passLabel);
        pass.addEventListener('click', onPassBid);
        bar.appendChild(pass);
      } else if (view.bidMode === 'trump') {
        const opts = el('div', 'bid-bar__options');
        view.suitOptions.forEach((s) => {
          const b = el('div', `bid-bar__option bid-bar__option--suit${s.red ? ' bid-bar__option--red' : ''}`,
            `<span class="bid-bar__suit-symbol">${s.symbol}</span><span class="bid-bar__option-sub">${s.count} 张</span>`);
          b.addEventListener('click', () => onChooseTrump(s.suit));
          opts.appendChild(b);
        });
        bar.appendChild(opts);
      }
      slot.appendChild(bar);
    }
    // 埋底条
    if (!G.dealAnim.active && !G.grabBottom.active && view.isHumanDealer && st.phase === 'BURYING') {
      const bar = el('div', 'bury-bar');
      bar.innerHTML = `<div class="bury-bar__tip">选择 ${view.needBuryCount} 张埋底（已选 ${G.selectedIds.length}/${view.needBuryCount}）</div>`;
      const btn = el('button', 'bury-bar__confirm' + (G.selectedIds.length === view.needBuryCount ? '' : ' btn--disabled'), '确认埋底');
      btn.addEventListener('click', onBuryConfirm);
      bar.appendChild(btn);
      slot.appendChild(bar);
    }
    // 出牌按钮
    if (st.phase === 'PLAYING' && st.turnIdx === 0) {
      const canPlay = G.selectedIds.length > 0 && G.selectedIds.length === view.needPlayCount;
      const play = el('button', 'btn btn--primary' + (canPlay ? ' anim-pulse' : ' btn--disabled'), '出牌');
      play.addEventListener('click', onPlay);
      slot.appendChild(play);
      const clear = el('button', 'btn btn--ghost', '重选');
      clear.addEventListener('click', onClearSelect);
      slot.appendChild(clear);
    }
    // 末墩扣底条：停顿亮出最后一墩后才弹，点了才翻底牌进结算
    if (st.phase === 'SCORING' && G.settlePause && G.settleBtnReady) {
      const last = st.completedTricks[st.completedTricks.length - 1];
      const winner = last ? st.players[last.winnerIdx].name : '';
      const bar = el('div', 'settle-bar');
      bar.appendChild(el('div', 'settle-bar__tip', `${winner} 赢得最后一墩`));
      const btn = el('button', 'settle-bar__confirm anim-pulse', '扣底');
      btn.addEventListener('click', onSettleConfirm);
      bar.appendChild(btn);
      slot.appendChild(bar);
    }
  }

  function renderResult(st, view) {
    const modal = $('result-modal');
    // 扣底暂停期压住弹层：先让玩家看清最后一墩，点了「扣底」再翻底牌结算
    if (G.settlePause || !(st.phase === 'SCORING' || st.phase === 'GAME_OVER') || !view.settle) {
      modal.hidden = true;
      return;
    }
    accountSettle(); // 结算面板出现就入账，直接关页也不漏满分成绩。
    const wasHidden = modal.hidden;
    modal.hidden = false;
    if (wasHidden) Sfx.play(view.settleIsWin ? 'win' : 'lose'); // 弹层首次出现才响（重渲不重复）
    // 横幅拆两行：「三家防守成功！」大字 +「庄家 55 / 合同 100 分 · 罚分 …」小字——合成一行在面板宽度里
    // 会折出孤零零一个「分」，有罚分时更长；拆开后面板也矮一截，罚分局的结算弹层不用滚动就全在屏内
    const banner = $('result-banner');
    banner.className = 'result-modal__banner' + (view.settleIsWin ? ' result-modal__banner--win' : '');
    banner.innerHTML = '';
    const sepIdx = view.settleBanner.indexOf(' · ');
    const bannerHead = el('span', 'result-modal__banner-head');
    bannerHead.textContent = sepIdx < 0 ? view.settleBanner : view.settleBanner.slice(0, sepIdx);
    banner.appendChild(bannerHead);
    if (sepIdx >= 0) {
      const bannerSub = el('span', 'result-modal__banner-sub');
      bannerSub.textContent = view.settleBanner.slice(sepIdx + 3);
      banner.appendChild(bannerSub);
    }
    const scores = $('result-scores');
    scores.innerHTML = '';
    const addItem = (label, value, gold) => {
      scores.appendChild(el('div', 'result-modal__score-item',
        `<span class="result-modal__score-label">${label}</span><span class="result-modal__score-value${gold ? ' result-modal__score-value--gold' : ''}">${value}</span>`));
    };
    addItem('庄家得分', view.settle.dealerPoints);
    if (view.settle.attackerPoints !== undefined) addItem('闲家得分', view.settle.attackerPoints);
    addItem('合同分', view.settle.contractScore, true);
    if (view.settle.bottomGained > 0) addItem('收底 +' + view.settle.bottomGained, '×1', true);
    if (view.settle.penaltyTotal > 0) addItem('罚分', view.settle.penaltyTotal);
    if (view.settle.mode === 'san_da_yi') {
      const reward = stats.rewardForSettlement(view.settle);
      addItem(reward.fullScore ? '本局积分（满分）' : reward.zeroScore ? '本局积分（零分）' : '本局积分',
        (reward.points > 0 ? '+' : '') + reward.points, reward.points > 0);
      addItem('累计积分', stats.summarize(storage.get(STORAGE_KEYS.STATS) || []).rewardPoints);
    }
    // 底牌翻开
    const bottomWrap = $('result-bottom');
    const bc = st.bottomCards || [];
    if (bc.length) {
      bottomWrap.hidden = false;
      const wrap = $('result-bottom-cards');
      wrap.innerHTML = '';
      bc.forEach((c, i) => wrap.appendChild(cardEl(decorateCard(st, c), { styleText: `margin-left:${i === 0 ? 0 : -6.13}rem` })));
    } else {
      bottomWrap.hidden = true;
    }
    $('btn-result-next').hidden = (st.phase === 'GAME_OVER');
  }

  function render() {
    const st = G.service.getState();
    if (!st) return;
    // 末墩打完进结算：先暂停亮出最后一墩，点「扣底」再翻底牌弹结算
    if (st.phase === 'SCORING' && G._prevPhase !== 'SCORING') beginSettlePause();
    G._prevPhase = st.phase;
    const isSDY = st.config.gameMode === 'san_da_yi';
    const dealerTeam = isSDY && st.sanDaYiTeams ? 0 : st.players[st.dealerIdx].team;
    const isHumanDealer = (st.phase === 'BURYING' || st.phase === 'CHOOSE_TRUMP') && st.players[st.dealerIdx].isHuman;
    const isHumanTurnBid = st.phase === 'BIDDING' && (isSDY ? st.turnIdx === 0 : humanBidPending(st));
    const isHumanChooseTrump = st.phase === 'CHOOSE_TRUMP' && st.players[st.dealerIdx].isHuman;
    const needPlayCount = (st.currentTrick && st.currentTrick.leadCombo) ? st.currentTrick.leadCombo.n : G.selectedIds.length;

    const grabStarted = detectGrabBottom(st);
    const newIds = detectNewCards(st, grabStarted);

    const view = {
      isHumanTurnBid, isHumanDealer, isHumanChooseTrump, needPlayCount,
      needBuryCount: st.config.bottomCards
    };

    // 状态栏
    const sb = $('status-bar');
    const myScore = isSDY && st.sanDaYiTeams
      ? (st.sanDaYiTeams.dealer === 0 ? sumDealerPoints(st) : sumAttackerPoints(st))
      : st.scores.team0;
    const enemyScore = isSDY && st.sanDaYiTeams
      ? (st.sanDaYiTeams.dealer === 0 ? sumAttackerPoints(st) : sumDealerPoints(st))
      : st.scores.team1;
    const myLabel = isSDY && st.sanDaYiTeams ? (st.sanDaYiTeams.dealer === 0 ? '庄家' : '三家') : '我方';
    const enLabel = isSDY && st.sanDaYiTeams ? (st.sanDaYiTeams.dealer === 0 ? '三家' : '庄家') : '敌方';
    const trickInfo = st.completedTricks.length ? `已 ${st.completedTricks.length} 墩` : '';
    sb.innerHTML = `
      <div class="status-bar__item"><span class="status-bar__label">${isSDY ? '模式' : '主牌'}</span><span class="status-bar__value status-bar__value--gold">${isSDY ? '三打一' : fmt.trumpLabel(st.trumpInfo)}</span></div>
      <div class="status-bar__score status-bar__score--mine"><span class="status-bar__score-label">${myLabel}</span><span class="status-bar__score-value">${myScore}</span></div>
      <div class="status-bar__divider"></div>
      <div class="status-bar__score status-bar__score--enemy"><span class="status-bar__score-label">${enLabel}</span><span class="status-bar__score-value">${enemyScore}</span></div>
      <div class="status-bar__item"><span class="status-bar__label">${isSDY ? (st.contractScore ? '合同' : '报分中') : '第' + st.roundNo + '局'}</span><span class="status-bar__value ${isSDY && st.contractScore ? 'status-bar__value--gold' : 'status-bar__value--dim'}">${isSDY && st.contractScore ? st.contractScore + '分' : trickInfo}</span></div>
    `;

    // 主牌胶囊
    const chip = $('trump-chip');
    chip.textContent = isSDY
      ? (st.trumpInfo ? `三打一 · 主${SYMBOLS[st.trumpInfo.trumpSuit] || ''}` : '三打一 · 报分中')
      : (st.trumpInfo ? `打 ${st.trumpInfo.levelRank}` : '');

    // 手牌提示
    const hl = $('hand-label');
    const myBid = (st.bids || []).filter((b) => b.type === 'score_bid' && b.playerIdx === 0).pop();
    hl.textContent = (G._grabAnimating && G.grabBottom.active)
      ? (st.players[st.dealerIdx].isHuman
        ? (G.grabBottom.reveal && G.grabBottom.stage === 'show' ? '底牌已翻开——看看与手牌怎么配合' : '底牌飞入你的手牌…')
        : `${st.players[st.dealerIdx].name}拿底牌中…`)
      : (st.phase === 'PLAYING'
        ? (st.turnIdx === 0 ? '轮到你出牌（点牌成组选入，再点同一张收回；双击直接出，右键已选牌出）' : '等待其他玩家…')
        : (st.phase === 'BIDDING'
          ? (isSDY
            ? (st.turnIdx === 0 && !(st.passedBidders || []).includes(0)
              ? '轮到你叫分'
              : (myBid ? `你叫 ${myBid.score} 分，等待其他玩家…`
                : ((st.passedBidders || []).includes(0) ? '已不叫，等待其他玩家…' : '等待其他玩家叫分…')))
            : '亮主阶段')
          : (st.phase === 'CHOOSE_TRUMP' ? (st.players[st.dealerIdx].isHuman ? '轮到你选主牌花色' : '庄家选主中…') : (st.phase === 'BURYING' ? '埋底阶段' : (st.phase === 'SCORING' && G.settlePause ? '最后一墩已亮出——点「扣底」翻底结算' : '')))));

    // 座位
    const animState = {
      dealing: G._dealAnimating,
      dealCounts: G.dealAnim.counts,
      grabbing: G._grabAnimating && G.grabBottom.active,
      grabFlyCount: G.grabBottom.flyCount
    };
    [2, 3, 1].forEach((i) => {
      const holder = $('seat-' + i);
      holder.innerHTML = '';
      holder.appendChild(seatEl(st.players[i], i, st, animState));
    });

    // 手牌/出牌区/动画层
    renderHand(st, newIds);
    renderTrick(st);
    renderAnim(st);

    // 操作条（含报分选项计算）
    if (isHumanTurnBid && isSDY && !(st.passedBidders || []).includes(0)) {
      view.bidMode = 'score';
      view.scoreOptions = scoreBidOptions(st, 0, st.config);
      const highest = st.scoreBidHighest;
      view.bidTipText = highest
        ? `当前最高 ${highest.score} 分（${['南', '东', '北', '西'][highest.playerIdx]}）——加价（可跳档）或放弃`
        : '三打一叫分：从 90 分起，步长 10，可跳档';
      view.passLabel = highest ? '不叫（放弃）' : '不叫';
    } else if (isHumanTurnBid && isSDY) {
      const highest = st.scoreBidHighest;
      view.bidTipText = highest ? `等待他人……当前最高 ${highest.score} 分` : '等待他人叫分……';
    }
    if (isHumanChooseTrump) {
      const hand = st.players[0].hand;
      view.bidMode = 'trump';
      // 各门张数不含 2（2 与王同为常主，不计入门长——比哪门长要看纯门牌）
      view.suitOptions = ['S', 'H', 'C', 'D'].map((su) => ({
        suit: su, symbol: SYMBOLS[su], red: su === 'H' || su === 'D',
        count: hand.filter((c) => c.suit === su && c.rank !== '2').length
      }));
      const alwaysTrumps = hand.filter((c) => c.isJoker || c.rank === '2').length;
      view.bidTipText = `你是庄家（合同 ${st.contractScore} 分）——选花色做主牌；王与 2 共 ${alwaysTrumps} 张常主`;
    }
    renderActionBar(st, view);
    positionBottomReserve();

    // 结算
    const settleView = {};
    if (st.lastSettle && (st.phase === 'SCORING' || st.phase === 'GAME_OVER')) {
      const sl = st.lastSettle;
      settleView.settle = {
        mode: sl.mode,
        dealerIdx: sl.dealerIdx,
        winnerTeam: sl.winnerTeam,
        dealerPoints: sl.dealerPoints,
        attackerPoints: sl.attackerPoints,
        contractScore: sl.contractScore,
        penaltyTotal: sl.penaltyPoints ? (sl.penaltyPoints.dealer + sl.penaltyPoints.attackers) : 0,
        bottomGained: sl.bottomGained
      };
      settleView.settleBanner = fmt.settleBanner(sl, dealerTeam, st.config);
      settleView.settleIsWin = isSDY
        ? (sl.winnerTeam === 'dealer' ? sl.dealerIdx === 0 : sl.dealerIdx !== 0)
        : sl.winnerTeam === 0;
    }
    renderResult(st, settleView);

    persist();
    scheduleWatchdog();
    maybeFloatPoints(st);
  }

  /* ---------- 手牌新增检测 + 双动画（移植 table.js） ---------- */
  function detectNewCards(st, grabStarted) {
    const ids = st.players[0].hand.map((c) => c.id);
    const hadPrev = !!G.prevHandIds;
    const prevCount = hadPrev ? G.prevHandIds.length : 0;
    if (prevCount === 0 && ids.length >= 20) startDealAnimation();
    const added = hadPrev ? ids.filter((id) => !G.prevHandIds.includes(id)) : [];
    G.prevHandIds = ids;
    if (grabStarted) return [];
    return added;
  }

  function detectGrabBottom(st) {
    if (!st || st.config.gameMode !== 'san_da_yi') return false;
    const merged = !!st.bottomMerged;
    if (G._grabObservedMerged === undefined) { G._grabObservedMerged = merged; return false; }
    const rising = merged && !G._grabObservedMerged;
    G._grabObservedMerged = merged;
    if (!rising) return false;
    startGrabBottomAnimation(st.dealerIdx);
    return true;
  }

  function startDealAnimation() {
    if (G._dealAnimating) return;
    if (G._dealTimer) clearInterval(G._dealTimer);
    if (G._dealWatchdog) clearTimeout(G._dealWatchdog);
    const st = G.service.getState();
    const per = st.players[0].hand.length;
    G._dealAnimating = true;
    G.handVisibleCount = 0;
    G.dealAnim = { active: true, counts: [0, 0, 0, 0], flyCards: [] };
    clearFlights($('deal-anim-fly'));
    Sfx.play('shuffle');
    const counts = [0, 0, 0, 0];
    const total = per * 4;
    const started = performance.now();
    let launched = 0, landed = 0;
    let flyCards = [];
    G._dealTimer = setInterval(() => {
      try {
        const elapsed = performance.now() - started;
        const nextLaunch = Math.min(total, Math.floor(elapsed / DEAL_STEP_MS));
        for (; launched < nextLaunch; launched++) {
          const at = (launched + 1) * DEAL_STEP_MS;
          // 后台或掉帧后跳过已落地的飞牌；轻微延迟用负 delay 追上统一时间线。
          if (elapsed - at < CARD_FLIGHT_MS) {
            flyCards.push({ id: 'fly-' + launched, seat: launched % 4, at, delayMs: at - elapsed });
            if (launched % 4 === 0 && elapsed - at < DEAL_STEP_MS) Sfx.play('deal');
          }
        }
        flyCards = flyCards.filter((f) => elapsed - f.at < CARD_FLIGHT_MS + DEAL_STEP_MS * 2);
        const nextLanded = Math.max(0, Math.min(total, Math.floor((elapsed - CARD_FLIGHT_MS) / DEAL_STEP_MS)));
        const previousHumanCount = counts[0];
        for (; landed < nextLanded; landed++) counts[landed % 4]++;
        G.dealAnim = { active: true, counts: counts.slice(), flyCards: flyCards.slice() };
        renderAnim();
        // 飞牌抵达后才入手；仅南家收牌时更新手牌，其余帧不重排整手牌。
        if (counts[0] !== previousHumanCount) {
          G.handVisibleCount = counts[0];
          renderHand(G.service.getState(), []);
        }
        [2, 3, 1].forEach((i) => {
          const meta = $('seat-' + i).querySelector('.seat-info__cards');
          const text = `剩 ${counts[i]} 张`;
          if (meta && meta.textContent !== text) meta.textContent = text;
        });
        if (landed >= total) {
          clearInterval(G._dealTimer);
          G._dealTimer = null;
          G._dealWatchdog = setTimeout(endDealAnim, DEAL_STEP_MS * 2);
        }
      } catch (e) {
        console.error('发牌动画异常', e);
        endDealAnim();
      }
    }, DEAL_STEP_MS);
  }

  function endDealAnim() {
    if (G._dealTimer) { clearInterval(G._dealTimer); G._dealTimer = null; }
    if (G._dealWatchdog) { clearTimeout(G._dealWatchdog); G._dealWatchdog = null; }
    G._dealAnimating = false;
    G.handVisibleCount = 999;
    G.dealAnim = { active: false, counts: [0, 0, 0, 0], flyCards: [] };
    render();
    driveAI();
  }

  function startGrabBottomAnimation(dealerIdx) {
    if (G._grabAnimating || G._dealAnimating) return;
    if (G._grabTimer) { clearTimeout(G._grabTimer); G._grabTimer = null; }
    if (G._grabHlTimer) { clearTimeout(G._grabHlTimer); G._grabHlTimer = null; }
    const st = G.service.getState();
    const bottomCount = st.config.bottomCards || 8;
    const dealerIsHuman = !!st.players[dealerIdx].isHuman;
    G._grabAnimating = true;
    clearFlights($('grab-anim-fly'));
    $('grab-anim-cards').replaceChildren();
    Sfx.play('grab');
    // 真人庄家：底牌翻面亮出（engine 已并底，bottomCards 仍保留牌面），停顿加长供对照手牌；
    // AI 庄家保持牌背 700ms（不给真人偷看 AI 的底牌）
    const reveal = dealerIsHuman;
    const cards = [];
    for (let i = 0; i < bottomCount; i++) {
      cards.push({ id: 'bottom-' + i, delay: i * 40, card: reveal ? decorateCard(st, st.bottomCards[i]) : null });
    }
    if (dealerIsHuman) G.handVisibleCount = st.players[0].hand.length - bottomCount;
    // 闪烁牌 id 提前登记：fly 期间手牌逐张重建（handKey 变化）时即以闪烁态出现——
    // 若等收尾再设，最后一帧重建已发生，keyed diff 走轻量分支，flash 类永远挂不上
    G.newGrabIds = reveal ? st.bottomCards.map((c) => c.id) : null;
    G.grabBottom = { active: true, stage: 'show', dealerIdx, cards, flyCount: 0, flyCards: [], reveal };
    render(); // 立即展示中央底牌
    // 从常驻底牌区展开到桌心，再沿既有轨迹飞向庄家。
    const pile = $('grab-anim').querySelector('.grab-anim__pile');
    const opening = tableVector($('grab-anim').querySelector('.grab-anim__glow').getBoundingClientRect(),
      $('bottom-reserve-cards').getBoundingClientRect());
    pile.style.setProperty('--bottom-open-x', opening.x + 'px');
    pile.style.setProperty('--bottom-open-y', opening.y + 'px');
    pile.classList.add('grab-anim__pile--opening');
    if (reveal) Sfx.play('play'); // 翻面一记拍牌声
    G._grabTimer = setTimeout(() => {
      try { grabFlyTick(0, bottomCount, dealerIdx, dealerIsHuman, []); }
      catch (e) { console.error('抓底牌动画异常', e); endGrabBottom(); }
    }, reveal ? 2600 : 700);
  }

  function grabFlyTick(flown, total, dealerIdx, dealerIsHuman, flyCards) {
    const next = flown + 1;
    Sfx.play('deal'); // 底牌逐张飞入的轻响
    const newFly = flyCards.concat([{ id: 'grab-fly-' + next, seat: dealerIdx }]);
    // 120ms 一张，保留到 440ms 飞行结束后；不能把半途的牌提前移除。
    while (newFly.length > Math.ceil(CARD_FLIGHT_MS / 120) + 1) newFly.shift();
    G.grabBottom = {
      active: true, stage: 'fly', dealerIdx,
      cards: G.grabBottom.cards, flyCount: next, flyCards: newFly, reveal: G.grabBottom.reveal
    };
    if (dealerIsHuman) G.handVisibleCount += 1;
    // 庄家座位牌数递增（庄家是真人时手牌区由 handVisibleCount 驱动）
    render();
    if (next >= total) {
      G._grabTimer = setTimeout(endGrabBottom, CARD_FLIGHT_MS + DEAL_STEP_MS * 2);
      return;
    }
    G._grabTimer = setTimeout(() => {
      try { grabFlyTick(next, total, dealerIdx, dealerIsHuman, newFly); }
      catch (e) { console.error('抓底牌动画异常', e); endGrabBottom(); }
    }, 120);
  }

  function endGrabBottom() {
    if (G._grabTimer) { clearTimeout(G._grabTimer); G._grabTimer = null; }
    G._grabAnimating = false;
    G.handVisibleCount = 999;
    G.grabBottom = { active: false, stage: 'done', dealerIdx: 0, cards: [], flyCount: 0, flyCards: [], reveal: false };
    // 真人庄家：8 张新底牌插到所属花色排序位后金光闪烁（不抬高不突兀，
    // 提示成牌落位：对子/连牌在哪），4.2s 超时或首次点牌后停闪
    const st = G.service.getState();
    if (st && st.players[st.dealerIdx] && st.players[st.dealerIdx].isHuman && (st.bottomCards || []).length) {
      G.newGrabIds = st.bottomCards.map((c) => c.id);
      if (G._grabHlTimer) clearTimeout(G._grabHlTimer);
      G._grabHlTimer = setTimeout(clearGrabHighlight, 4200);
    }
    render();
    driveAI();
  }

  /** 新底牌停闪归常：清数据 + 直接摘 DOM 类（手牌 keyed diff 不重建，类不会自己消失） */
  function clearGrabHighlight() {
    if (G._grabHlTimer) { clearTimeout(G._grabHlTimer); G._grabHlTimer = null; }
    if (!G.newGrabIds) return;
    G.newGrabIds = null;
    $('hand-row').querySelectorAll('.card--flash').forEach((d) => d.classList.remove('card--flash'));
  }

  /* ---------- 末墩扣底暂停（最后一墩先看清，点「扣底」再结算） ---------- */
  function beginSettlePause() {
    G.settlePause = true;
    G.settleBtnReady = false;
    if (G._settleBtnTimer) clearTimeout(G._settleBtnTimer);
    // 停顿片刻让末墩先入眼，再弹「扣底」按钮（结算弹层在此之前一律压住）
    G._settleBtnTimer = setTimeout(() => {
      G._settleBtnTimer = null;
      G.settleBtnReady = true;
      render();
    }, 900);
  }

  function onSettleConfirm() {
    if (!G.settlePause) return;
    G.settlePause = false;
    G.settleBtnReady = false;
    if (G._settleBtnTimer) { clearTimeout(G._settleBtnTimer); G._settleBtnTimer = null; }
    Sfx.play('grab'); // 扣底：底牌翻开归赢家
    render(); // 结算弹层此刻才出现，胜负音随弹层首显响起
  }

  /* ---------- 看门狗 / 飘分（移植） ---------- */
  function scheduleWatchdog() {
    if (G._watchdog) clearTimeout(G._watchdog);
    G._watchdog = setTimeout(() => {
      G._watchdog = null;
      try {
        if ($('view-table').hidden) return;
        const st = G.service && G.service.getState();
        if (!st || st.phase === 'GAME_OVER' || st.phase === 'SCORING') return;
        if (G._dealAnimating || G._grabAnimating) return;
        const isSDY = st.config.gameMode === 'san_da_yi';
        const needAI = (st.phase === 'BIDDING' && (isSDY ? st.turnIdx !== 0 : !humanBidPending(st)))
          || (st.phase === 'CHOOSE_TRUMP' && !st.players[st.dealerIdx].isHuman)
          || (st.phase === 'BURYING' && !st.players[st.dealerIdx].isHuman)
          || (st.phase === 'PLAYING' && st.turnIdx !== 0)
          || (st.phase === 'INIT_DEAL');
        const waitingHuman = (st.phase === 'BIDDING' && (isSDY ? st.turnIdx === 0 : humanBidPending(st)))
          || (st.phase === 'CHOOSE_TRUMP' && st.players[st.dealerIdx].isHuman)
          || (st.phase === 'BURYING' && st.players[st.dealerIdx].isHuman)
          || (st.phase === 'PLAYING' && st.turnIdx === 0);
        if (needAI && !G._aiTimer && !waitingHuman) {
          console.warn('[watchdog] AI 调度断链，重启 driveAI phase=' + st.phase);
          driveAI();
        }
      } catch (e) { /* 静默 */ }
    }, 2500);
  }

  function maybeFloatPoints(st) {
    if (!st.completedTricks || !st.completedTricks.length) return;
    const last = st.completedTricks[st.completedTricks.length - 1];
    const lastKey = `${st.roundNo}-${st.completedTricks.length}`;
    if (G.lastFloatKey === lastKey) return;
    if (!last.points || last.points <= 0) { G.lastFloatKey = lastKey; Sfx.play('collect'); return; }
    G.lastFloatKey = lastKey;
    Sfx.play('score');
    const winnerTeam = st.players[last.winnerIdx].team;
    const mine = winnerTeam === 0;
    const fp = $('float-points');
    fp.textContent = (mine ? '+' : '-') + last.points;
    fp.hidden = false;
    fp.classList.remove('anim-float-up');
    requestAnimationFrame(() => requestAnimationFrame(() => fp.classList.add('anim-float-up')));
    setTimeout(() => { fp.hidden = true; }, 1400);
  }

  function humanBidPending(st) {
    const decided = st.bids.some((b) => b.playerIdx === 0) || (st.passedBidders || []).includes(0);
    return st.phase === 'BIDDING' && !decided;
  }

  function sumDealerPoints(st) {
    const t = st.sanDaYiTeams;
    let s = 0;
    st.completedTricks.forEach((tk) => { if (tk.winnerIdx === t.dealer) s += tk.points; });
    if (st.penaltyPoints) s += st.penaltyPoints.dealer;
    return s;
  }

  function sumAttackerPoints(st) {
    const t = st.sanDaYiTeams;
    let s = 0;
    st.completedTricks.forEach((tk) => { if (tk.winnerIdx !== t.dealer) s += tk.points; });
    if (st.penaltyPoints) s += st.penaltyPoints.attackers;
    return s;
  }

  /* ---------- AI 驱动（移植 driveAI） ---------- */
  function driveAI() {
    if (G._aiTimer) clearTimeout(G._aiTimer);
    if ($('view-table').hidden) return;
    if (G._dealAnimating) return;
    if (G._grabAnimating) return;
    const st = G.service.getState();
    if (!st) return;
    if (st.phase === 'GAME_OVER') return;
    const pace = st.config.aiPaceSeconds;
    const isNewTrick = !st.currentTrick || st.currentTrick.plays.length === 0;
    const base = (pace[0] + Math.random() * (pace[1] - pace[0])) * 1000;
    const delay = isNewTrick ? base * 1.25 : base * 0.75;
    G._aiTimer = setTimeout(() => {
      G._aiTimer = null;
      if ($('view-table').hidden) return;
      const cur = G.service.getState();
      if (!cur || cur.phase === 'GAME_OVER') return;
      const r = G.service.tick();
      if (r.acted) render();
      const now = G.service.getState();
      const isSDY = now.config.gameMode === 'san_da_yi';
      if (isSDY && now.phase === 'INIT_DEAL') {
        G.service.dispatch({ type: 'DEAL', rng: createRng() });
        render();
        driveAI();
        return;
      }
      const waitHuman = (now.phase === 'PLAYING' && now.turnIdx === 0)
        || (now.phase === 'BURYING' && now.players[now.dealerIdx].isHuman)
        || (now.phase === 'CHOOSE_TRUMP' && now.players[now.dealerIdx].isHuman)
        || (now.phase === 'BIDDING' && (isSDY ? now.turnIdx === 0 : humanBidPending(now)))
        || now.phase === 'SCORING' || now.phase === 'GAME_OVER'
        || !r.acted;
      if (!waitHuman) driveAI();
    }, delay);
  }

  /* ---------- 事件（移植） ---------- */
  function onChooseTrump(suit) {
    const r = G.service.chooseTrump(suit);
    if (!r.ok) { toast(r.reason || '选主失败'); return; }
    Sfx.play('trump');
    render();
    driveAI();
  }

  function onScoreBid(score) {
    const r = G.service.scoreBid(0, score);
    if (!r.ok) { toast(r.reason || '报分失败'); return; }
    Sfx.play('bid');
    render();
    driveAI();
  }

  function onPassBid() {
    Sfx.play('pass');
    G.service.dispatch({ type: 'PASS_BID', playerIdx: 0 });
    render();
    driveAI();
  }

  function smartToggle(st, card, isSelected) {
    // cardKey 等价：同 suit+rank（两副牌同名片）视为等价组
    const keyOf = (c) => c.isJoker ? c.rank : (c.suit + '-' + c.rank);
    const hasLead = !!(st.currentTrick && st.currentTrick.leadCombo);
    const n = hasLead ? st.currentTrick.leadCombo.n : 0;
    let ids = G.selectedIds.slice();
    if (isSelected) {
      // 收回：再点「刚刚选入的那张」→ 撤销本次整组；点组内其他已选牌 → 只收回该张（拆对出单/甩牌微调）
      if (G.lastAdded && G.lastPickId === card.id && G.lastAdded.every((id) => ids.includes(id))) {
        const undo = G.lastAdded;
        G.lastAdded = null;
        return ids.filter((id) => !undo.includes(id));
      }
      return ids.filter((id) => id !== card.id);
    }
    const key = keyOf(card);
    const groupIds = st.players[0].hand.filter((c) => keyOf(c) === key).map((c) => c.id);
    ids = ids.filter((id) => !groupIds.includes(id));
    const take = hasLead ? groupIds.slice(0, Math.max(1, n)) : groupIds;
    ids = ids.concat(take);
    if (hasLead && ids.length > n) ids = ids.slice(ids.length - n);
    G.lastPickId = card.id;
    G.lastAdded = take.filter((id) => ids.includes(id)); // 记录选入起点+实际选入，供「再点同一张撤销」
    return ids;
  }

  // 右键：先选牌再出牌——右键未选中的牌仅智能选入（成组），不出；
  // 右键已选中的牌才出当前选中组合（双击仍是直接出牌）
  function onCardContext(e, card) {
    if (e.button !== 2) return;               // 只认鼠标右键
    clearGrabHighlight();                     // 新底牌高亮见好就收：玩家已开始操作
    const st = G.service.getState();
    if (!(st.phase === 'PLAYING' && st.turnIdx === 0)) return; // 非己方出牌阶段保留系统菜单
    e.preventDefault();
    if (!G.selectedIds.includes(card.id)) {
      G.selectedIds = smartToggle(st, card, false);
      Sfx.play('select');
      renderHand(st, []);
      renderActionBar(st, {
        needPlayCount: (st.currentTrick && st.currentTrick.leadCombo) ? st.currentTrick.leadCombo.n : G.selectedIds.length,
        isHumanTurnBid: false, isHumanDealer: false, needBuryCount: st.config.bottomCards
      });
      return;
    }
    onPlay();
  }

  function onCardTap(card) {
    clearGrabHighlight();                     // 新底牌高亮见好就收：玩家已开始操作
    const st = G.service.getState();
    if (st.phase === 'BURYING') {
      let ids = G.selectedIds.slice();
      const selected = ids.includes(card.id);
      if (selected) ids = ids.filter((id) => id !== card.id);
      else if (ids.length < st.config.bottomCards) ids.push(card.id);
      else { toast(`最多选 ${st.config.bottomCards} 张`); return; }
      G.selectedIds = ids;
      Sfx.play('select');
      render();
      return;
    }
    if (st.phase === 'PLAYING' && st.turnIdx === 0) {
      const now = Date.now();
      const selected = G.selectedIds.includes(card.id);
      const isDoubleTap = G.lastTapCardId === card.id && (now - G.lastTapAt) < DOUBLE_TAP_MS;
      G.lastTapCardId = card.id;
      G.lastTapAt = now;
      if (isDoubleTap) {
        if (!selected) {
          G.selectedIds = smartToggle(st, card, false);
          renderHand(st, []);
        }
        setTimeout(onPlay, 60);
        return;
      }
      G.selectedIds = smartToggle(st, card, selected);
      Sfx.play('select');
      renderHand(st, []);
      renderActionBar(st, {
        needPlayCount: (st.currentTrick && st.currentTrick.leadCombo) ? st.currentTrick.leadCombo.n : G.selectedIds.length,
        isHumanTurnBid: false, isHumanDealer: false, needBuryCount: st.config.bottomCards
      });
    }
  }

  function onClearSelect() {
    G.selectedIds = [];
    G.lastAdded = null;
    render();
  }

  function onBuryConfirm() {
    const st = G.service.getState();
    if (G.selectedIds.length !== st.config.bottomCards) {
      toast(`需选满 ${st.config.bottomCards} 张`);
      return;
    }
    const cards = G.selectedIds.map((id) => st.players[0].hand.find((c) => c.id === id)).filter(Boolean);
    const r = G.service.bury(cards);
    if (!r.ok) { toast(r.reason || '埋底失败'); return; }
    Sfx.play('collect'); // 埋底：一叠牌收入底堆
    G.selectedIds = [];
    render();
    driveAI();
  }

  function onPlay() {
    if ($('view-table').hidden) return;
    const st = G.service.getState();
    const cards = G.selectedIds.map((id) => st.players[0].hand.find((c) => c.id === id)).filter(Boolean);
    const n = (st.currentTrick && st.currentTrick.leadCombo) ? st.currentTrick.leadCombo.n : cards.length;
    if (cards.length !== n) { toast(`本墩须出 ${n} 张`); return; }
    const r = G.service.play(0, cards);
    if (!r.ok) {
      toast(r.reason || '非法出牌');
      Sfx.play('error');
      window.wx.vibrateShort();
      return;
    }
    if (r.replaced) toast(r.reason || '甩牌失败，已改出被压住的最小牌组');
    G.selectedIds = [];
    G.lastAdded = null;
    render();
    driveAI();
  }

  /* ---------- 重发（牌不好整局重来；替换原「提示」按钮） ---------- */
  let redealArmedTimer = null;
  function disarmRedeal() {
    if (redealArmedTimer) { clearTimeout(redealArmedTimer); redealArmedTimer = null; }
    const btn = $('btn-redeal');
    btn.textContent = '重发';
    btn.classList.remove('table__tool-btn--armed');
  }

  function onRedeal() {
    const btn = $('btn-redeal');
    // 两段确认防误触：首点只染红示警，2.5s 内再点才整局重发，超时自动复位
    if (!btn.classList.contains('table__tool-btn--armed')) {
      btn.textContent = '确认重发';
      btn.classList.add('table__tool-btn--armed');
      if (redealArmedTimer) clearTimeout(redealArmedTimer);
      redealArmedTimer = setTimeout(disarmRedeal, 2500);
      Sfx.play('select');
      return;
    }
    disarmRedeal();
    window.RoundArchive.finish(G.service?.replay).catch(() => toast('重发前的牌谱未能加入上传队列'));
    storage.remove(STORAGE_KEYS.CURRENT_GAME); // 旧局存档即刻作废（persist 只在结算/页面隐藏时写，不删会复活弃局）
    startGame();
    toast('已重新发牌');
  }

  function onHistory() {
    const st = G.service.getState();
    const mode = st.config.gameMode;
    const recent = st.completedTricks.slice(-8).reverse();
    $('history-title').textContent = `出牌历史（最近 ${recent.length} 墩）`;
    const list = $('history-list');
    list.innerHTML = '';
    if (!recent.length) {
      list.appendChild(el('div', 'history-modal__empty', '暂无出牌记录'));
    } else {
      recent.forEach((t, i) => {
        const no = st.completedTricks.length - Math.min(8, st.completedTricks.length) + i + 1;
        const cardText = (c) => c.isJoker ? (c.rank === 'BJ' ? '正王' : '副王') : (SYMBOLS[c.suit] + c.rank);
        const d = el('div', 'history-modal__trick');
        d.innerHTML = `<div class="history-modal__trick-head">第 ${no} 墩 · ${fmt.seatName(t.leadPlayerIdx, mode)} 领出 · 赢家 ${fmt.seatName(t.winnerIdx, mode)}${t.points ? ' · +' + t.points + ' 分' : ''}</div>`
          + t.plays.map((p) => `<span class="history-modal__play">${fmt.seatName(p.playerIdx, mode)}: ${p.cards.map(cardText).join(' ')}</span>`).join('');
        list.appendChild(d);
      });
    }
    $('history-modal').hidden = false;
  }

  /** 结算展示即落账；两个出口保留兜底，稳定局标识防止恢复后重复记分。 */
  function accountSettle() {
    const st = G.service.getState();
    const prev = st.lastSettle;
    if (!prev || (st.phase !== 'SCORING' && st.phase !== 'GAME_OVER')) return;
    if (st.roundNo === G.accountedRoundNo) return; // 两个出口都调：同一局只记一次
    G.accountedRoundNo = st.roundNo;
    const wasSDY = prev.mode === 'san_da_yi';
    // 老记录先统一到现行积分规则，累计余额才接得上（启动时 migrateStats 做过，这里兜底）
    const records = stats.migrateRewardRecords(storage.get(STORAGE_KEYS.STATS) || []).records;
    const settleId = String(st.seed) + ':' + st.roundNo;
    if (records.some(r => r && r.settleId === settleId)) return;
    const sdyWon = wasSDY
      ? (prev.winnerTeam === 'dealer' ? prev.dealerIdx === 0 : prev.dealerIdx !== 0)
      : prev.winnerTeam === 0;
    storage.set(STORAGE_KEYS.STATS, stats.appendRecord(records, Object.assign({
      settleId,
      roundNo: st.roundNo,
      myTeamWon: sdyWon,
      rewardTotal: stats.summarize(records).rewardPoints + stats.rewardForSettlement(prev).points,
      passedA: prev.passedA,
      attackPoints: prev.attackPoints,
      tricksCount: st.completedTricks.length
    }, stats.rewardRecordFields(prev))));
    // 满分坐庄（我坐庄且独揽全部 200 分，含对方罚分）：单独计数入排行榜，键与 cloud.js SYNC_KEYS 对齐随档案上云
    const perfectWin = wasSDY && prev.dealerIdx === 0 && Number(prev.dealerPoints) >= 200;
    if (perfectWin) {
      const K = 'tractor:maxBids';
      try { localStorage.setItem(K, String((Number(localStorage.getItem(K)) || 0) + 1)); } catch (e) { /* 忽略 */ }
      toast('满分坐庄 +1，成绩已保存');
    }
    if (window.Cloud) Cloud.notifyLocal(); // 战绩落本地后异步上云（防抖 2.5s）
    if (perfectWin && window.Cloud) Cloud.flush(); // 满分是稀罕事：不等防抖，立刻同步后台进榜
  }

  /**
   * 战绩升级到现行积分规则（可重复执行）：老局没存叫分的先按兜底口径估，
   * 云端 sync 会拿牌谱把找得到叫分的改成精确值再回传。@returns {boolean} 有没有改动
   */
  function migrateStats() {
    const result = stats.migrateRewardRecords(storage.get(STORAGE_KEYS.STATS) || []);
    if (result.changed) storage.set(STORAGE_KEYS.STATS, result.records);
    return result.changed;
  }

  /**
   * 一次性回填满分坐庄：改口径前（2026-10-26）的老对局没留过计数键，但战绩里
   * 「我方胜且对方 0 分」= 我坐庄独揽了全部 200 分（对方 0 分时赢家只能是庄家，即我）。
   * 键已存在（新口径记过或回填过）就跳过，绝不重复加。
   */
  function backfillMaxBids() {
    const K = 'tractor:maxBids';
    try {
      if (localStorage.getItem(K) !== null) return;
      const n = (storage.get(STORAGE_KEYS.STATS) || [])
        .filter(r => r && r.myTeamWon && Number(r.attackPoints) === 0).length;
      if (n > 0) {
        localStorage.setItem(K, String(n));
        toast(`补记历史满分坐庄 ${n} 次，已计入全网榜`);
        if (window.Cloud) Cloud.notifyLocal(); // 云层 init 后本函数才跑：token 已就位，补完即排队上云
      }
    } catch (e) { /* 回填失败不影响游戏 */ }
  }

  function onNextRound() {
    accountSettle(); // 推进前先把这局入档（「回到首页」出口也调；原来只在这里记，从结算回家=整局白打）
    G.service.nextRound();
    G.selectedIds = [];
    G.prevHandIds = null;
    render();
    driveAI();
  }

  function persist() {
    const st = G.service && G.service.getState();
    if (!st) return;
    if (st.phase === 'GAME_OVER') storage.remove(STORAGE_KEYS.CURRENT_GAME);
    else {
      try {
        const saved = G.service.serialize();
        delete saved.roundReplay;
        storage.set(STORAGE_KEYS.CURRENT_GAME, saved);
      } catch (e) { /* 忽略 */ }
    }
  }

  /* ---------- 首页/规则页 ---------- */
  function canResumeGame() {
    const st = G.service && G.service.getState();
    return !!st && st.phase !== 'GAME_OVER' && (st.phase !== 'SCORING' || G.settlePause);
  }

  function renderHome() {
    $('btn-start').textContent = canResumeGame() ? '继续对局' : '开始对局';
    const isSDY = ruleConfig.gameMode === 'san_da_yi';
    $('home-title').textContent = isSDY ? '三打一' : '升级';
    $('home-subtitle').textContent = isSDY ? '1 庄 vs 3 家 · 报分 90 起' : '80 分 · 升级';
    const records = storage.get(STORAGE_KEYS.STATS) || [];
    const s = stats.summarize(records);
    $('home-stats').textContent = s.totalRounds
      ? `战绩 ${s.wins}胜 ${s.losses}负 · 胜率 ${(s.winRate * 100).toFixed(0)}% · 积分 ${s.rewardPoints}`
      : '';
    updateCloudLine();
  }

  /* ---------- 云账号（cloud.js 未加载时静默跳过，游戏不受影响） ---------- */
  function updateCloudLine() {
    const line = $('cloud-state');
    if (!line || !window.Cloud) return;
    const s = Cloud.state();
    if (s === 'user') line.textContent = '☁ 已同步：' + (Cloud.name() || Cloud.nick());
    else if (s === 'guest') line.textContent = '☁ 游客存档（换设备会丢档）';
    else line.textContent = '☁ 未连接';
  }

  /* 弹层模式：'login' 登录（默认）/ 'bind' 游客升级。要确认密码的是升级不是登录——
     换新手机的首个意图是登录，别默认摆出注册式双密码表单 */
  let cloudMode = 'login';
  let cloudSubmitting = false; // 请求在途：refreshCloudModal 不得改按钮文案/显隐（否则"连接中…"被改回、禁用还在，点了像死按钮）

  function setCloudMode(mode) {
    cloudMode = mode;
    const upgradeable = (window.Cloud ? Cloud.state() : 'off') === 'guest' && mode === 'bind';
    $('tab-cloud-login').classList.toggle('cloud-modal__tab--on', mode === 'login');
    $('tab-cloud-bind').classList.toggle('cloud-modal__tab--on', mode === 'bind');
    $('cloud-pass2').hidden = !upgradeable;
    $('btn-cloud-login').hidden = (mode !== 'login');
    $('btn-cloud-bind').hidden = !upgradeable;
  }

  function refreshCloudModal() {
    const s = window.Cloud ? Cloud.state() : 'off';
    $('cloud-hint').textContent = s === 'user'
      ? `已登录：${Cloud.name() || Cloud.nick()}（用户名区分大小写）`
      : (s === 'guest' ? '当前是游客存档，仅保存在本机' : '云端未连接（离线可玩，联网后自动同步）');
    // 游客态才有"升级"Tab；正式账号/未连接都是单登录表单
    $('cloud-tabs').hidden = (s !== 'guest');
    if (s !== 'guest') cloudMode = 'login';
    if (!cloudSubmitting) { // 提交在途时按钮归 submitCloud 管（竞态：游客建档晚到会瞬间改回文案）
      setCloudMode(cloudMode);
      $('btn-cloud-login').textContent = (s === 'user') ? '切换到此账号' : '登录已有账号';
    }
    // 诊断行：入口域名/本机登录态/最近一次后端请求——定位"登录了却未连接"这类现场问题
    const d = window.Cloud ? Cloud.diag() : null;
    if (d) {
      const last = d.last
        ? `后端 ${d.last.path} ${d.last.ok ? '通' : '败'}(${d.last.status}·${d.last.ms}ms)`
        : '后端未请求';
      $('cloud-diag').textContent = `入口 ${d.host} · 本机登录态${d.saved ? '有' : '无'} · ${last}`;
    }
  }

  /** 弹层内联错误（红字贴在密码框下）：toast 在竖屏旋转层里位置偏+一闪而过，用户会当成"没反应" */
  function cloudErr(msg) {
    const e = $('cloud-err');
    e.textContent = msg || '';
    e.hidden = !msg;
  }

  function closeCloudModal() { $('cloud-modal').hidden = true; }

  /* ---------- 排行榜（满分庄家榜） ---------- */
  function renderLeaderboard(list) {
    const box = $('lb-list');
    box.innerHTML = '';
    if (!list) {
      box.appendChild(el('div', 'lb-modal__empty', '网络异常，稍后再试'));
      return;
    }
    if (!list.length) {
      box.appendChild(el('div', 'lb-modal__empty', '还没有人满分坐庄——去当第一个！'));
      return;
    }
    const me = window.Cloud ? Cloud.uid() : '';
    const MEDALS = ['①', '②', '③'];
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    list.forEach((r, i) => {
      const d = el('div', 'lb-modal__row' + (r.uid && r.uid === me ? ' lb-modal__row--me' : ''));
      d.innerHTML = `<span class="lb-modal__rank">${i < 3 ? MEDALS[i] : (i + 1)}</span>`
        + `<span class="lb-modal__nick">${esc(r.nick)}</span>`
        + `<span class="lb-modal__count">满分 ${Number(r.maxBids) || 0} 次</span>`;
      box.appendChild(d);
    });
  }

  function openLeaderboard() {
    $('lb-list').innerHTML = '';
    $('lb-list').appendChild(el('div', 'lb-modal__empty', '加载中…'));
    $('lb-modal').hidden = false;
    if (!window.Cloud) { renderLeaderboard(null); return; }
    Cloud.leaderboard().then(renderLeaderboard).catch(() => renderLeaderboard(null));
  }

  function submitCloud(mode) {
    // 校验/失败信息一律双通道：弹层内红字 + toast——只靠 toast 会被当成"没反应"
    const fail = (msg) => { cloudErr(msg); toast(msg, 3200); };
    // cloud.js 没加载上时点按钮＝静默 ReferenceError，两个键看起来都"没反应"——先挡下给人话
    if (!window.Cloud) return fail('云端组件未加载，刷新页面或换个浏览器再试');
    cloudErr(''); // 清掉上次的红字
    const name = $('cloud-name').value.trim();
    const pass = $('cloud-pass').value;
    if (!/^[a-zA-Z0-9_一-龥]{2,16}$/.test(name)) return fail('用户名需 2~16 位中文/字母/数字/下划线');
    if (!/^[\x21-\x7e]{4,32}$/.test(pass)) return fail('密码需 4~32 位字母/数字/符号');
    if (mode === 'bind' && pass !== $('cloud-pass2').value) return fail('两次密码不一致');
    // 未连接态点击：立即给反馈，别让用户干等 10 秒超时才见动静
    if (Cloud.state() === 'off') toast('云端未连接，正在尝试（最多等10秒）…', 3200);
    const btn = mode === 'bind' ? $('btn-cloud-bind') : $('btn-cloud-login');
    const label = btn.textContent;
    cloudSubmitting = true;
    btn.classList.add('btn--disabled');
    btn.textContent = '连接中…'; // 点击要有可见反馈；网络黑洞时 10s 超时由 cloud.js 兜底恢复
    const done = () => { cloudSubmitting = false; btn.classList.remove('btn--disabled'); btn.textContent = label; };
    const p = (mode === 'bind')
      ? Cloud.bind(name, pass)
        .then(() => { toast('已升级为正式账号，战绩保留'); closeCloudModal(); })
      : Cloud.login(name, pass)
        .then(() => { toast('已登录，档案已同步'); closeCloudModal(); renderHome(); });
    p.catch((e) => {
      // 服务端文案不可见（api 层只抛 status），这里按状态码给出人话
      const st = e && e.status;
      if (mode === 'bind' && st === 409) fail('这个名字已被占用，换一个吧');
      else if (mode === 'bind' && st === 401) fail('登录态失效，刷新页面后重试');
      else if (st === 401) fail('用户名或密码错误');
      else if (st === 400) fail('用户名或密码格式不对');
      else if (e && e.message === 'timeout') fail('连不上云端（10秒超时），换个网络或稍后再试');
      else fail('网络异常，请稍后再试');
      refreshCloudModal(); // 失败后原地刷新诊断行：当场看到这次后端请求的结果
    }).then(done);
  }

  function renderRules() {
    const cfg = buildConfig();
    const isSDY = cfg.gameMode === 'san_da_yi';
    const totalCards = 54 * cfg.deckCount;
    const perPlayer = (totalCards - cfg.bottomCards) / 4;
    $('rules-body').innerHTML = isSDY ? `
      <h3>三打一规则速查</h3>
      <p>${cfg.deckCount} 副牌 ${totalCards} 张，1 庄家 vs 3 闲家，每人 ${perPlayer} 张，底牌 ${cfg.bottomCards} 张。</p>
      <h3>叫分</h3>
      <li>从 ${cfg.sanDaYiBidStart} 分起叫，步长 ${cfg.sanDaYiBidStep}，最高 ${cfg.sanDaYiBidCap} 分（报 ${cfg.sanDaYiBidCap} 直接成交；加价可跳档）</li>
      <li>未放弃者可循环加价，直到无人再加；放弃后本局不能再叫</li>
      <li>四家全不叫 → 重新发牌（首报者轮到下家）</li>
      <h3>主牌</h3>
      <li>成交后庄家拿 8 张底牌（手牌 33 张），再自选一个花色做主牌</li>
      <li>主牌 = 大小王 + 全部 2 + 所选花色全部</li>
      <h3>出牌</h3>
      <li>庄家埋 8 张底牌后领出，可出单张/对子${cfg.sanDaYiAllowTractor ? '/拖拉机' : ''}/甩牌（同域组合）</li>
      ${cfg.sanDaYiAllowTractor ? '' : '<li>默认不打拖拉机：连对按多副对子甩牌，每个对子都必须无人能压；同样大不能压住先出的牌</li>'}
      <li>${cfg.throwPenalty === 'reject' ? '甩牌不成立时禁止出牌' : `甩牌失败只出本次甩牌中被压住的最小单张或对子，其余收回${cfg.throwPenalty === 'penalty_smallest' ? '；按原甩牌张数每张罚 10 分给对方' : '，不罚分'}`}</li>
      ${cfg.sanDaYiEightThrow !== false ? `<li>八张同点甩牌：握有同一点数全部 8 张（如 8 个 6）可一起甩出，压不过（主牌对王也不行），唯有更大的八张同点能压（级牌八张最大）${cfg.sanDaYiEightThrowFollow === 'by_suit' ? '；跟牌按门对应：领出的每个门有对出对、没对出该门单张，缺门随便垫' : '；别家有对必须跟对子'}</li>` : ''}
      <h3>胜负</h3>
      <li>庄家得分 ≥ 合同分 → 庄家胜；否则三家胜</li>
      <li>最后一墩赢家收底牌分 ×1（不翻倍）</li>
      <li>庄家胜则下局庄家先报，负则庄家下家先报；庄家仍由最高报分者担任</li>
      <h3>积分</h3>
      <li>庄家成庄 +10、垮庄 −10，再加（庄家得分 − 叫分）：叫 90 拿 110 → +30，拿 90 → +10，拿 80 → −20</li>
      <li>庄家拿满 200 分一律 +400、拿 0 分一律 −400（与叫分无关）；闲家积分与庄家相反</li>
    ` : `
      <h3>升级（2v2）规则速查</h3>
      <p>两副牌，2v2 对战，从打 2 开始升级到过 A。</p>
      <h3>亮主</h3>
      <li>亮级牌定主；对级牌/对王可反主</li>
      <h3>计分</h3>
      <li>5/10/K 为分牌，攻方抢 80 分上台</li>
      <li>${fmt.passAText(cfg)}</li>
    `;
  }

  /* ---------- 绑定 ---------- */
  function returnToLobby() {
    // Complete only visual transitions; the card state is already authoritative.
    ['_aiTimer', '_watchdog', '_dealTimer', '_dealWatchdog', '_grabTimer', '_grabHlTimer', '_settleBtnTimer'].forEach((key) => {
      if (G[key]) { clearTimeout(G[key]); clearInterval(G[key]); G[key] = null; }
    });
    G._dealAnimating = false;
    G._grabAnimating = false;
    G.dealAnim.active = false;
    G.grabBottom.active = false;
    renderAnim();
    G.handVisibleCount = 999;
    G.lastHandKey = '';
    if (G.settlePause) G.settleBtnReady = true;
    if (G.service) { accountSettle(); persist(); }
    showView('lobby');
  }
  $('btn-enter-sandayi').addEventListener('click', () => { renderHome(); showView('home'); });
  $('btn-enter-popstar').addEventListener('click', () => showView('popstar'));
  $('btn-enter-match3').addEventListener('click', () => showView('match3'));
  $('btn-enter-breakout').addEventListener('click', () => showView('breakout'));
  $('btn-enter-sudoku').addEventListener('click', () => showView('sudoku'));
  $('btn-enter-mahjong').addEventListener('click', () => showView('mahjong'));
  $('btn-home-lobby').addEventListener('click', returnToLobby);
  $('btn-table-lobby').addEventListener('click', returnToLobby);
  $('btn-start').addEventListener('click', () => {
    if (canResumeGame()) {
      showView('table'); G.lastHandKey = ''; render(); driveAI(); return;
    }
    storage.remove(STORAGE_KEYS.CURRENT_GAME);
    startGame();
  });
  let visibilityRequest = 0;
  async function replayVisibility(method) {
    const request = ++visibilityRequest;
    const box = $('replay-public');
    box.disabled = true;
    if (!window.Cloud?.uid()) { box.checked = false; return; }
    try {
      const result = await Cloud.replayVisibility(Cloud.uid(), method);
      if (request !== visibilityRequest) return;
      box.checked = result.published;
      box.disabled = !result.name;
      $('replay-revoke').hidden = !result.hasReviewLink;
    } catch {
      if (request !== visibilityRequest) return;
      box.checked = false;
      toast('无法确认公开设置，请重新打开云牌谱');
    }
  }
  $('replay-public').addEventListener('change', event => replayVisibility(event.target.checked ? 'PUT' : 'DELETE'));

  let publicRequest = 0, publicCursor = '', publicAccount = '';
  function appendPublicRound(round) {
    const details = document.createElement('details');
    const title = document.createElement('summary');
    const result = round.settlement;
    const when = new Date(round.startedAt).toLocaleString('zh-CN');
    title.textContent = when + ' · ' + (result ? '庄家 ' + result.dealerPoints + ' 分' : '未结算');
    details.appendChild(title);
    const seats = ['南', '东', '北', '西'];
    let trick = (round.initial.completedTricks || []).length + 1;
    for (const action of round.actions) {
      if (action?.type !== 'PLAY' || !Array.isArray(action.played || action.cards)) continue;
      const line = document.createElement('p');
      const cards = (action.played || action.cards || []).map(id => String(id).replace(/^\d([SHCD])/, (_, suit) => SYMBOLS[suit]).replace(/^\dJOKERBJ$/, '大王').replace(/^\dJOKERRJ$/, '小王'));
      line.textContent = '第 ' + trick + ' 墩 · ' + seats[action.playerIdx] + '家 ' + cards.join(' ');
      if (Number.isInteger(action.winnerIdx)) {
        line.textContent += '　' + seats[action.winnerIdx] + '家赢墩，' + action.points + ' 分';
        trick++;
      }
      details.appendChild(line);
    }
    $('public-rounds').appendChild(details);
  }
  async function findPublicRounds(more) {
    const request = ++publicRequest;
    if (!more) {
      publicAccount = $('public-name').value.trim();
      publicCursor = '';
      $('public-rounds').replaceChildren();
    }
    $('public-more').hidden = true;
    $('public-status').textContent = '正在查询…';
    try {
      const page = await Cloud.publicReplays(publicAccount, publicCursor);
      if (request !== publicRequest) return;
      page.rounds.forEach(appendPublicRound);
      publicCursor = page.next ? new URL(page.next).searchParams.get('cursor') : '';
      $('public-more').hidden = !publicCursor;
      const count = $('public-rounds').childElementCount;
      $('public-status').textContent = count ? publicAccount + ' · 已显示 ' + count + ' 副' : '该账号已公开，目前还没有云牌谱';
    } catch (error) {
      if (request !== publicRequest) return;
      $('public-status').textContent = error.status === 404 ? '未找到该账号的公开牌谱' : '查询失败，请检查账号名或网络';
      $('public-more').hidden = !publicCursor;
    }
  }
  $('public-search').addEventListener('submit', event => { event.preventDefault(); findPublicRounds(false); });
  $('public-more').addEventListener('click', () => findPublicRounds(true));
  let accountCursor = null, accountRequest = 0;
  async function listPublicAccounts(more) {
    const request = ++accountRequest;
    const list = $('public-accounts');
    if (!more) { accountCursor = null; list.replaceChildren(); }
    $('public-more-accounts').hidden = true;
    try {
      const page = await Cloud.publicReplayAccounts(accountCursor);
      if (request !== accountRequest) return;
      for (const name of page.names) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn--ghost';
        button.textContent = name;
        button.addEventListener('click', () => { $('public-name').value = name; findPublicRounds(false); });
        list.appendChild(button);
      }
      accountCursor = page.cursor;
      $('public-more-accounts').hidden = !accountCursor;
    } catch {
      if (request === accountRequest) $('public-more-accounts').hidden = false;
    }
  }
  $('public-more-accounts').addEventListener('click', () => listPublicAccounts(!!accountCursor));
  $('public-browse').addEventListener('click', () => {
    $('replay-settings').hidden = true;
    showView('public-replays');
    listPublicAccounts(false);
    $('public-name').focus();
  });
  $('public-back').addEventListener('click', () => showView('home'));

  function renderReplaySettings() {
    const connected = !!window.Cloud?.uid();
    $('replay-auto').checked = RoundArchive.enabled();
    $('replay-auto').disabled = !connected;
    $('replay-status').textContent = !connected ? '连接云账号后可开启自动上传'
      : RoundArchive.status() || (RoundArchive.enabled() ? '结算或重发时上传，断网后自动补传' : '自动上传未开启');
  }
  $('btn-replay-settings').addEventListener('click', () => {
    renderReplaySettings();
    $('replay-settings').hidden = false;
    replayVisibility('GET');
  });
  $('replay-close').addEventListener('click', () => { $('replay-settings').hidden = true; });
  $('replay-auto').addEventListener('change', event => {
    try { RoundArchive.setEnabled(event.target.checked); } catch { toast('设置保存失败'); }
    renderReplaySettings();
  });
  $('replay-revoke').addEventListener('click', async () => {
    const uid = Cloud.uid();
    try {
      await Cloud.replayRequest(uid, 'DELETE');
      if (uid === Cloud.uid()) { $('replay-revoke').hidden = true; toast('已撤销复盘链接'); }
    } catch { toast('撤销失败，请联网后重试'); }
  });
  window.addEventListener('replay-sync', renderReplaySettings);
  $('btn-rules').addEventListener('click', () => { renderRules(); showView('rules'); });
  $('btn-rules-back').addEventListener('click', () => showView('home'));
  $('btn-leaderboard').addEventListener('click', openLeaderboard);
  $('btn-lb-close').addEventListener('click', () => { $('lb-modal').hidden = true; });
  $('lb-mask').addEventListener('click', () => { $('lb-modal').hidden = true; });
  $('btn-redeal').addEventListener('click', onRedeal);
  $('btn-history').addEventListener('click', onHistory);
  // 音效开关：状态持久化在 tractor:settings.sound，随局切换保持
  const updateSoundBtn = () => { $('btn-sound').textContent = Sfx.isEnabled() ? '🔊' : '🔇'; };
  $('btn-sound').addEventListener('click', () => {
    const on = Sfx.toggle();
    updateSoundBtn();
    if (window.Cloud) Cloud.notifyLocal(); // 设置（tractor:settings）有变
    if (on) {
      // resume 是异步的：稍查状态，仍挂起说明被系统拦（低电量模式/静音拨片/微信 webview）
      setTimeout(() => {
        const st = Sfx.state();
        if (st === 'suspended' || st === 'interrupted') toast('音效被系统拦下——请关静音拨片/低电量模式后点开关重试');
      }, 400);
    } else {
      toast('音效已关');
    }
  });
  updateSoundBtn();
  // 背景音乐开关：与音效独立持久化（tractor:settings.music），首次手势解锁后自动开播
  const updateMusicBtn = () => { $('btn-music').textContent = Sfx.isMusicOn() ? '🎵' : '🎶'; };
  $('btn-music').addEventListener('click', () => {
    const on = Sfx.toggleMusic();
    updateMusicBtn();
    toast(on ? '音乐已开' : '音乐已关');
    if (window.Cloud) Cloud.notifyLocal();
  });
  updateMusicBtn();
  // 音效解锁：每次手势都试（running 前内部重试 resume，低电量模式被拒后下次手势还有机会）；
  // click 兜底键盘触发（Enter/Space 无 pointerdown）
  ['pointerdown', 'touchstart', 'click'].forEach((evt) => document.addEventListener(evt, () => {
    if (!document.documentElement.classList.contains('arcade-mode')) Sfx.unlock();
  }, { passive: true }));
  $('btn-history-close').addEventListener('click', () => { $('history-modal').hidden = true; });
  $('history-mask').addEventListener('click', () => { $('history-modal').hidden = true; });
  // 云账号弹层
  $('btn-cloud').addEventListener('click', () => {
    cloudMode = 'login'; // 每次打开回到默认"登录"视图
    refreshCloudModal();
    $('cloud-name').value = '';
    $('cloud-pass').value = '';
    $('cloud-pass2').value = '';
    cloudErr('');
    $('cloud-modal').hidden = false;
  });
  $('btn-cloud-close').addEventListener('click', closeCloudModal);
  $('cloud-mask').addEventListener('click', closeCloudModal);
  $('btn-cloud-bind').addEventListener('click', () => submitCloud('bind'));
  $('btn-cloud-login').addEventListener('click', () => submitCloud('login'));
  $('tab-cloud-login').addEventListener('click', () => setCloudMode('login'));
  $('tab-cloud-bind').addEventListener('click', () => setCloudMode('bind'));
  if (window.Cloud) Cloud.on('state', () => {
    $('replay-revoke').hidden = true;
    if (!$('replay-settings').hidden) replayVisibility('GET');
    else visibilityRequest++;
    RoundArchive.accountChanged();
    updateCloudLine(); // 游客建档/升级成功时首页状态行即时刷新
    // 后端慢时（实测 guest 建档可 6s+）弹层先以"未连接"单表单打开，建档落地后自动长出升级Tab
    if (!$('cloud-modal').hidden) refreshCloudModal();
  });
  $('btn-result-next').addEventListener('click', onNextRound);
  $('btn-result-home').addEventListener('click', () => {
    accountSettle(); // 从结算直接回家也要落账（game over 时这是唯一出口，不记=最后一局白打）
    persist();
    renderHome();
    showView('home');
  });
  // 视口尺寸/方向变化 → 版心与 rem 基准都变，重排手牌（防抖；keyed diff 需清 key 强制重建行内边距）
  let _resizeTimer = null;
  window.addEventListener('resize', () => {
    if (_resizeTimer) clearTimeout(_resizeTimer);
    _resizeTimer = setTimeout(() => {
      _resizeTimer = null;
      if (G.service && !$('view-table').hidden) {
        $('deal-anim-fly')._flightRoutes = null;
        $('grab-anim-fly')._flightRoutes = null;
        G.lastHandKey = '';
        render();
      }
    }, 200);
  });

  // 页面隐藏时暂停 AI（防后台定时器节流）
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (G._aiTimer) { clearTimeout(G._aiTimer); G._aiTimer = null; }
      if (G._grabAnimating) {
        if (G._grabTimer) { clearTimeout(G._grabTimer); G._grabTimer = null; }
        G._grabAnimating = false;
        G.handVisibleCount = 999;
        G.grabBottom = { active: false, stage: 'done', dealerIdx: 0, cards: [], flyCount: 0, flyCards: [] };
        render();
      }
      persist();
      if (window.Cloud) Cloud.flush(); // 收尾时机立即上云（不等防抖）
    } else if (G.service && G.service.getState() && G.service.getState().phase !== 'GAME_OVER' && !$('view-table').hidden) {
      // 回前台：清手牌 key 强制重排——后台期间的渲染行宽走的是视口宽兜底，
      // 此刻按真实行宽重算，兜底偏差（旋转过屏幕等）不会留到玩家出下一张牌
      G.lastHandKey = '';
      render();
      driveAI();
    }
  });

  // 测试钩子：e2e 读对局状态驱动真人侧（__probe + GameCore.getHint），生产无副作用
  window.__probe = () => G.service && G.service.getState();

  match3UI = window.createMatch3UI({ navigate: showView, storage });
  pokerUI = window.createPokerUI({ navigate: showView });
  popstarUI = window.createPopstarUI({ navigate: showView, storage });
  mahjongUI = window.createMahjongUI({ navigate: showView, storage });
  showView('lobby');
  const statsMigrated = migrateStats(); // 老记录换到现行积分规则，要在首页战绩渲染之前
  renderHome();
  // 云端启动：恢复/无感建档 + 拉远端档案（远端更新落地后 onSync 刷新首页战绩）
  if (window.Cloud) Cloud.init({ onSync: () => {
    if (migrateStats()) Cloud.notifyLocal(); // 远端档案可能带回老规则的记录：再统一一次，有改动就推回去
    renderHome();
  } });
  backfillMaxBids(); // 老战绩里的满分坐庄一次性补上（放 init 后：notifyLocal 已有 token，补完自动上云进榜）
  if (statsMigrated && window.Cloud) Cloud.notifyLocal(); // 换算过的战绩上云，云端副本跟着修正
  updateCloudLine(); // 云层启动后状态行再刷一次（init 前首页已渲染过，登录态恢复不该等下一次事件）
})();
