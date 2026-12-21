/* Living 3D Geodesic Star-Sphere Memory Engine & Frosted Glass UI for Windows Desktop. */
(() => {
  const PHI2 = 1.324717957244746;
  const A1 = 1 / PHI2;
  const A2 = 1 / (PHI2 * PHI2);

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const expEase = (dt, speed) => 1 - Math.exp(-dt * 0.001 * speed);
  const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const wrapAngle = a => {
    let r = ((a + Math.PI) % (Math.PI * 2)) - Math.PI;
    if (r < -Math.PI) r += Math.PI * 2;
    return r;
  };
  const hash01 = n => {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  };
  const hashStr = str => {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 100000;
  };
  const norm3 = v => {
    const len = Math.hypot(v.x, v.y, v.z) || 1;
    return { x: v.x / len, y: v.y / len, z: v.z / len };
  };
  const cross3 = (a, b) => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  });

  // 6 octahedrally balanced cortical anchors across S² (zero empty patches from any angle)
  const DOMAIN_ANCHORS = {
    '工作与项目': norm3({ x:  0.12, y:  0.15, z:  0.98 }),
    '称呼与风格': norm3({ x: -0.92, y:  0.28, z:  0.26 }),
    '日常记录':   norm3({ x:  0.22, y: -0.94, z:  0.25 }),
    '生活与习惯': norm3({ x: -0.25, y: -0.22, z: -0.94 }),
    '设备与网络': norm3({ x:  0.93, y:  0.22, z: -0.28 }),
    '重要人物':   norm3({ x: -0.18, y:  0.94, z: -0.26 }),
    '个人与生活': norm3({ x: -0.58, y:  0.52, z:  0.62 }),
  };

  const DEEP_STARS = Array.from({ length: 110 }, (_, i) => ({
    x: hash01(i * 2.7 + 1),
    y: hash01(i * 5.9 + 3),
    r: i % 15 === 0 ? 1.05 : 0.45 + hash01(i * 8.1) * 0.38,
    a: 0.05 + hash01(i * 12.3) * 0.14,
    phase: hash01(i * 16.7) * Math.PI * 2,
  }));

  function detectAppLook() {
    try {
      const root = document.documentElement;
      const explicit = root?.dataset?.theme || root?.getAttribute?.('data-theme');
      if (explicit === 'dark') return 'cosmos';
      if (explicit === 'light') return 'porcelain';
      if (globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches) return 'cosmos';
    } catch { /* fallback to porcelain */ }
    return 'porcelain';
  }

  function formatShortTime(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const now = new Date();
    const dt = new Date(ms);
    const sameDay = dt.getFullYear() === now.getFullYear() && dt.getMonth() === now.getMonth() && dt.getDate() === now.getDate();
    const hh = String(dt.getHours()).padStart(2, '0');
    const mm = String(dt.getMinutes()).padStart(2, '0');
    if (sameDay) return `今天 ${hh}:${mm}`;
    const yest = new Date(now.getTime() - 86_400_000);
    if (dt.getFullYear() === yest.getFullYear() && dt.getMonth() === yest.getMonth() && dt.getDate() === yest.getDate()) {
      return `昨天 ${hh}:${mm}`;
    }
    return `${dt.getMonth() + 1}月${dt.getDate()}日`;
  }

  function channelLabel(source) {
    const ch = source?.channel;
    if (ch === 'capsule_voice' || ch === 'voice') return '语音';
    if (ch === 'android' || ch === 'mobile' || ch === 'phone') return '手机';
    if (ch === 'manual') return '手动';
    return '电脑';
  }

  function create({ host, core, ui, callbacks = {} }) {
    const el = (tag, cls = '', text = '') => {
      const n = ui.element(tag, cls);
      if (text !== '' && text !== undefined && text !== null) n.textContent = String(text);
      return n;
    };

    const state = {
      look: detectAppLook(),
      userPinnedLook: false,
      view: 'sphere', // 'sphere' | 'profile' | 'timeline' | 'auto'
      visible: false,
      stars: [],
      episodes: [],
      starMap: new Map(),
      chronoStars: [],
      stats: { totalCount: 0, activeCount: 0, fadingCount: 0, dormantCount: 0, pinnedCount: 0, companionDays: 0 },
      portrait: null,
      consolidation: null,
      cleanupQueue: null,
      status: null,
      selectedKey: null,
      hoveredKey: null,
      searchOpen: false,
      search: '',
      editing: false,
      editingPortrait: false,
      confirmDeleteKey: null,
      revealed: new Set(),
      secretTimers: new Map(),
      sourcesCache: new Map(), // key -> { loading, items }
      timelineQuery: '',
      timelineHits: null,
      timelineLoading: false,
      growPlaying: false,
      growFloat: 0,
      replayCount: 0,
      consolidatingNow: false,
    };

    const ME_STAR = {
      key: 'me',
      id: 'me',
      kind: 'me',
      isMe: true,
      title: '我',
      domain: '记忆总览',
      dir: { x: 0, y: 0, z: 0 },
      baseShell: 0,
      pinned: true,
      strength: 1,
      recency: 1,
      confidence: 1,
      retentionStage: 'pinned',
      twinklePhase: 0.4,
      twinkleJitter: 0.72,
      hoverGlow: 0,
      ripple: 0,
      synapseExcite: 0,
      synapseRing: 0,
      curRf: 0,
      curS: 1,
      appear: 1,
      links: [],
    };

    // Build stage DOM safely (no unsafe HTML injection)
    const stage = el('div', 'ms-stage');
    stage.id = 'memory-sphere-stage';
    stage.dataset.look = state.look;

    const canvas = el('canvas', 'ms-canvas');
    canvas.id = 'memory-sphere-canvas';

    // Top bar
    const topbar = el('header', 'ms-topbar');
    const topLeft = el('div', 'ms-top-left');
    const backBtn = el('button', 'ms-back-btn ms-glass');
    backBtn.type = 'button';
    backBtn.title = '返回对话 (Esc)';
    backBtn.setAttribute('aria-label', '返回对话');
    if (globalThis.WeftIcons) backBtn.append(WeftIcons.create('back', 15));
    else backBtn.append(el('span', '', '←'));
    backBtn.append(el('span', '', '返回'));
    const titleBtn = el('button', 'ms-title-btn', '记忆');
    titleBtn.type = 'button';
    const topMeta = el('span', 'ms-top-meta', '');
    const issuePill = el('button', 'ms-issue-pill');
    issuePill.type = 'button';
    issuePill.hidden = true;
    issuePill.append(el('span', 'ms-issue-dot'), el('span', 'ms-issue-text', ''));
    topLeft.append(backBtn, titleBtn, topMeta, issuePill);

    const nav = el('nav', 'ms-top-nav ms-glass');
    const navButtons = new Map();
    for (const [id, label] of [['sphere', '记忆'], ['profile', '画像'], ['timeline', '时间线'], ['auto', '整理']]) {
      const b = el('button', 'ms-nav-btn', label);
      b.type = 'button';
      b.dataset.view = id;
      b.addEventListener('click', () => {
        state.view = id;
        if (id === 'timeline' && state.timelineHits === null && !state.timelineLoading) {
          void loadTimelineHistory('');
        }
        syncUI();
      });
      navButtons.set(id, b);
      nav.append(b);
    }

    const topRight = el('div', 'ms-top-right');
    const searchBox = el('div', 'ms-search-box ms-glass');
    const searchBtn = el('button', 'ms-icon-btn');
    searchBtn.type = 'button';
    searchBtn.title = '搜索记忆';
    searchBtn.setAttribute('aria-label', '搜索记忆');
    if (globalThis.WeftIcons) searchBtn.append(WeftIcons.create('search', 15));
    else searchBtn.textContent = '搜';
    const searchInput = el('input', 'ms-search-input');
    searchInput.type = 'search';
    searchInput.placeholder = '搜索记忆或原话…';
    searchBox.append(searchBtn, searchInput);

    // Crystal-clear 2-segment 纯白 | 深空 toggle (never ambiguous!)
    const lookSwitch = el('div', 'ms-look-switch ms-glass');
    lookSwitch.setAttribute('role', 'group');
    lookSwitch.setAttribute('aria-label', '记忆界面观感');
    const lookPorcelainBtn = el('button', 'ms-look-opt', '纯白');
    lookPorcelainBtn.type = 'button';
    const lookCosmosBtn = el('button', 'ms-look-opt', '深空');
    lookCosmosBtn.type = 'button';
    lookSwitch.append(lookPorcelainBtn, lookCosmosBtn);

    const addBtn = el('button', 'ms-icon-btn ms-glass');
    addBtn.type = 'button';
    addBtn.title = '添加记忆';
    addBtn.setAttribute('aria-label', '添加记忆');
    if (globalThis.WeftIcons) addBtn.append(WeftIcons.create('plus', 15));
    else addBtn.textContent = '+';

    const moreBtn = el('button', 'ms-icon-btn ms-glass');
    moreBtn.type = 'button';
    moreBtn.title = '更多记忆操作';
    moreBtn.setAttribute('aria-label', '更多记忆操作');
    if (globalThis.WeftIcons) moreBtn.append(WeftIcons.create('more', 15));
    else moreBtn.textContent = '···';

    topRight.append(searchBox, lookSwitch, addBtn, moreBtn);
    topbar.append(topLeft, nav, topRight);

    // Empty subtle hint (only visible when 0 memories)
    const emptyHint = el('div', 'ms-empty-hint ms-glass');
    emptyHint.hidden = true;
    const emptyHintText = el('span', '', '还没有织入记忆 · 聊一聊你的习惯或记下第一条');
    const emptyHintBtn = el('button', 'ms-text-btn is-accent', '+ 添加');
    emptyHintBtn.type = 'button';
    emptyHintBtn.addEventListener('click', () => callbacks.onAddMemory?.());
    emptyHint.append(emptyHintText, emptyHintBtn);

    // Replay whisper
    const replayWhisper = el('div', 'ms-replay-whisper');
    const replayChip = el('div', 'ms-replay-chip ms-glass');
    const replayDateEl = el('span', 'ms-replay-date');
    const replayTopicEl = el('span', 'ms-replay-topic');
    replayChip.append(replayDateEl, el('span', 'ms-replay-dot'), replayTopicEl);
    replayWhisper.append(replayChip);

    // Bottom quiet HUD
    const bottomHud = el('div', 'ms-bottom-hud ms-glass');
    const replayBtn = el('button', 'ms-hud-btn is-accent', '▶ 轨迹回放');
    replayBtn.type = 'button';
    const replaySep = el('span', 'ms-hud-sep');
    const zoomOutBtn = el('button', 'ms-hud-btn is-zoom-step', '−');
    zoomOutBtn.type = 'button';
    zoomOutBtn.setAttribute('aria-label', '缩小');
    const zoomResetBtn = el('button', 'ms-hud-btn', '100%');
    zoomResetBtn.type = 'button';
    zoomResetBtn.title = '复位视角';
    const zoomInBtn = el('button', 'ms-hud-btn is-zoom-step', '+');
    zoomInBtn.type = 'button';
    zoomInBtn.setAttribute('aria-label', '放大');
    bottomHud.append(replayBtn, replaySep, zoomOutBtn, zoomResetBtn, zoomInBtn);

    // Right inspector drawer & Secondary overlay
    const drawer = el('aside', 'ms-drawer ms-drawer-glass');
    const overlay = el('section', 'ms-overlay');
    overlay.hidden = true;
    const overlayInner = el('div', 'ms-overlay-inner');
    overlay.append(overlayInner);

    stage.append(canvas, topbar, emptyHint, replayWhisper, bottomHud, drawer, overlay);
    host.prepend(stage);

    // ==================== 3D GEOMETRY & SIMULATION STATE ====================
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    const rot = { y: 0.35, x: 0.16, vx: 0, vy: 0, targetY: null, targetX: null };
    let rafId = null;
    let tNow = 0;
    let prevTs = 0;
    let scaleZoom = 1;
    let targetZoom = 1;
    let camShiftX = 0;
    let rotSpeedMul = 1;
    let viewAlpha = 1;
    let linkReveal = 0;
    let linkWeave = 0;
    let meReveal = 0;
    let meWeave = 0;
    let linkFocusKey = null;
    const synapticPulses = [];
    const mePulses = [];
    const echoLinks = [];
    const birthWefts = [];
    let synapseNextTick = 0;
    let synapseRoundIdx = 0;
    let mePulseTick = 0;
    let cachedWeftSig = '';
    let cachedWeftEdges = [];
    let cachedMeSpokes = [];
    let dragging = false;
    let lastPt = null;
    let didDrag = false;
    let pointerPos = { x: -9999, y: -9999 };
    const projectedStars = [];

    function maskDisplay(text, key) {
      const raw = typeof text === 'string' ? text : '';
      const personal = typeof core.personalizeMemoryText === 'function' ? core.personalizeMemoryText(raw) : raw;
      if (key && state.revealed.has(key)) return personal;
      return typeof core.maskMemorySecrets === 'function' ? core.maskMemorySecrets(personal).text : personal;
    }

    function toggleSecretReveal(key) {
      if (state.revealed.has(key)) {
        state.revealed.delete(key);
        clearTimeout(state.secretTimers.get(key));
        state.secretTimers.delete(key);
      } else {
        state.revealed.add(key);
        clearTimeout(state.secretTimers.get(key));
        state.secretTimers.set(key, setTimeout(() => {
          state.revealed.delete(key);
          state.secretTimers.delete(key);
          renderDrawer();
          if (state.view === 'profile' || state.view === 'auto') renderOverlay();
        }, 30_000));
      }
      renderDrawer();
      if (state.view === 'profile' || state.view === 'auto') renderOverlay();
    }

    function isBoundaryDim(s) {
      return s.retentionStage === 'dormant' || s.muted || (!s.pinned && s.strength < 0.30);
    }

    function isActivePulsing(s) {
      return !s.muted && (s.pinned || s.strength >= 0.50);
    }

    function memoryRadiusFactor(s) {
      if (s.isMe) return 0;
      if (s.pinned) return Math.min(0.88, s.baseShell);
      if (s.strength >= 0.50) return s.baseShell;
      if (s.strength >= 0.30) return 1.02 + (0.50 - s.strength) * 0.45;
      return 1.12 + (0.30 - s.strength) * 0.68;
    }

    function buildStarsFromItems(items) {
      const prevMap = state.starMap;
      const list = Array.isArray(items) ? items : [];
      const DOMAIN_ALIAS = { work: '工作与项目', project: '工作与项目', personal: '个人与生活', life: '生活与习惯', device: '设备与网络', style: '称呼与风格', health: '健康与作息', general: '个人与生活' };
      const domainCounters = new Map();
      const stars = list.map((raw, idx) => {
        const key = `${raw.kind}:${raw.id}`;
        const prev = prevMap.get(key);
        const seed = hashStr(key);
        const rawDomain = typeof raw.domain === 'string' ? raw.domain.trim() : '';
        const domain = DOMAIN_ALIAS[rawDomain.toLowerCase()] || rawDomain || (raw.layer === 'task' ? '工作与项目' : raw.layer === 'episode' ? '日常记录' : '个人与生活');
        const anchor = DOMAIN_ANCHORS[domain] || DOMAIN_ANCHORS['个人与生活'];
        const refUp = Math.abs(anchor.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
        const t1 = norm3(cross3(refUp, anchor));
        const t2 = norm3(cross3(anchor, t1));

        const k = (domainCounters.get(domain) || 0) + 1;
        domainCounters.set(domain, k);
        const u = (0.5 + A1 * k) % 1;
        const v = (0.5 + A2 * k) % 1;
        const capSpread = 1.32;
        const polar = Math.acos(1 - u * (1 - Math.cos(capSpread)));
        const azim = v * Math.PI * 2 + (hash01(seed * 0.0413) - 0.5) * 0.25;
        const sinP = Math.sin(polar);
        const cosP = Math.cos(polar);
        const dir = prev?.dir || norm3({
          x: anchor.x * cosP + (t1.x * Math.cos(azim) + t2.x * Math.sin(azim)) * sinP,
          y: anchor.y * cosP + (t1.y * Math.cos(azim) + t2.y * Math.sin(azim)) * sinP,
          z: anchor.z * cosP + (t1.z * Math.cos(azim) + t2.z * Math.sin(azim)) * sinP,
        });

        const depthU = hash01(seed * 0.0197 + 3.3);
        const baseShell = prev?.baseShell ?? (depthU < 0.86
          ? (0.90 + hash01(seed * 0.0231) * 0.09)
          : (0.58 + hash01(seed * 0.0317) * 0.26));

        const secret = raw.secret === true || (typeof core.maskMemorySecrets === 'function' && core.maskMemorySecrets(raw.text || '').masked);
        const title = raw.title || (raw.topic && !['个人情况', '任务上下文', '对话记录'].includes(raw.topic) ? raw.topic : maskDisplay(raw.text || '', null).slice(0, 18)) || '一条记忆';
        const strength = typeof raw.strength === 'number' ? raw.strength : (raw.pinned ? 1 : (raw.lifecycle?.mutedAt ? 0.12 : 0.78));
        const recency = typeof raw.recency === 'number' ? raw.recency : 0.5;
        const confidence = typeof raw.confidence === 'number' ? raw.confidence : (raw.pinned ? 0.98 : 0.82);
        const retentionStage = raw.retentionStage || (raw.pinned ? 'pinned' : (raw.lifecycle?.mutedAt || raw.expired || strength < 0.30 ? 'dormant' : strength < 0.50 ? 'fading' : 'active'));

        return {
          key,
          id: raw.id,
          kind: raw.kind,
          layer: raw.layer || 'profile',
          domain,
          topic: raw.topic || domain,
          title: typeof core.personalizeMemoryText === 'function' ? core.personalizeMemoryText(title) : title,
          text: raw.text || '',
          userQuote: raw.userQuote || '',
          assistantOutcome: raw.assistantOutcome || '',
          pinned: raw.pinned === true,
          muted: Boolean(raw.lifecycle?.mutedAt),
          expired: raw.expired === true,
          secret,
          version: raw.version || 1,
          revisions: Array.isArray(raw.revisions) ? raw.revisions : [],
          tags: Array.isArray(raw.tags) ? raw.tags : [],
          source: raw.source || null,
          sourceConversationIds: Array.isArray(raw.sourceConversationIds) ? raw.sourceConversationIds : [],
          createdAt: raw.createdAt || raw.occurredAt || raw.updatedAt || '',
          updatedAt: raw.updatedAt || raw.occurredAt || raw.createdAt || '',
          occurredAt: raw.occurredAt || raw.createdAt || raw.updatedAt || '',
          recallCount: Number(raw.recallCount) || 0,
          strength,
          recency,
          confidence,
          retentionStage,
          agentNote: raw.agentNote || (raw.kind === 'manual' ? '手动添加的记忆' : raw.kind === 'episode' ? '对话时间线沉淀' : '对话中自动记录'),
          links: Array.isArray(raw.links) ? raw.links : [],
          dir,
          baseShell,
          twinklePhase: prev?.twinklePhase ?? hash01(seed * 0.0137 + idx) * Math.PI * 2,
          twinkleJitter: prev?.twinkleJitter ?? (0.84 + hash01(seed * 0.0293) * 0.34),
          hoverGlow: prev?.hoverGlow ?? 0,
          ripple: prev?.ripple ?? 0,
          synapseExcite: prev?.synapseExcite ?? 0,
          synapseRing: prev?.synapseRing ?? 0,
          curRf: prev?.curRf ?? null,
          curS: prev?.curS ?? null,
          appear: prev?.appear ?? 1,
          raw,
        };
      });

      const nextMap = new Map(stars.map(s => [s.key, s]));
      // Gentle spherical spring relaxation for explicitly linked memories (only on newly positioned items)
      for (let iter = 0; iter < 5; iter++) {
        for (const m of stars) {
          for (const lk of m.links) {
            const other = nextMap.get(lk);
            if (!other) continue;
            const dot = clamp(m.dir.x * other.dir.x + m.dir.y * other.dir.y + m.dir.z * other.dir.z, -1, 1);
            const ang = Math.acos(dot);
            if (ang > 0.42) {
              const pull = 0.14;
              m.dir = norm3({
                x: m.dir.x + (other.dir.x - m.dir.x) * pull,
                y: m.dir.y + (other.dir.y - m.dir.y) * pull,
                z: m.dir.z + (other.dir.z - m.dir.z) * pull,
              });
            } else if (ang < 0.22 && ang > 0.0001) {
              const push = 0.14;
              m.dir = norm3({
                x: m.dir.x - (other.dir.x - m.dir.x) * push,
                y: m.dir.y - (other.dir.y - m.dir.y) * push,
                z: m.dir.z - (other.dir.z - m.dir.z) * push,
              });
            }
          }
        }
      }

      state.stars = stars;
      state.starMap = nextMap;
      state.chronoStars = stars.slice().sort((a, b) =>
        String(a.createdAt || a.occurredAt || '').localeCompare(String(b.createdAt || b.occurredAt || '')));
      state.replayCount = state.growPlaying ? Math.min(state.replayCount, stars.length) : stars.length;
      cachedWeftSig = '';
      if (state.selectedKey && state.selectedKey !== 'me' && !nextMap.has(state.selectedKey)) {
        state.selectedKey = null;
      }
    }

    function ensureWeftLattice() {
      const sig = `${state.stars.length}:${state.replayCount}`;
      if (cachedWeftSig === sig) return;
      cachedWeftSig = sig;
      const visible = state.growPlaying ? state.chronoStars.slice(0, state.replayCount) : state.stars;
      const activeList = visible.filter(m => !m.muted);
      const n = activeList.length;

      const ranked = activeList.slice().sort((a, b) =>
        (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
        (b.strength + b.recency * 0.5) - (a.strength + a.recency * 0.5));
      cachedMeSpokes = ranked.slice(0, Math.min(12, Math.max(4, Math.round(n * 0.16)))).map(m => m.key);

      // Exact geodesic lattice connects top active sphere stars (capped at 280 for 60fps even with 2,000+ stars!)
      const surfaceAll = activeList.filter(m => m.pinned || m.strength >= 0.50);
      const surfaceList = surfaceAll.length > 280
        ? surfaceAll.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.strength - a.strength).slice(0, 280)
        : surfaceAll;
      const sn = surfaceList.length;
      const kNeighbors = sn <= 20 ? 3 : sn <= 80 ? 3 : 4;
      const maxAng = sn <= 20 ? 1.65 : sn <= 80 ? 0.95 : 0.48;
      const seen = new Set();
      const edges = [];

      for (let i = 0; i < sn; i++) {
        const a = surfaceList[i];
        const dists = [];
        for (let j = 0; j < sn; j++) {
          if (i === j) continue;
          const b = surfaceList[j];
          const dot = clamp(a.dir.x * b.dir.x + a.dir.y * b.dir.y + a.dir.z * b.dir.z, -1, 1);
          const ang = Math.acos(dot);
          if (ang <= maxAng) dists.push({ b, ang });
        }
        dists.sort((x, y) => x.ang - y.ang);
        let added = 0;
        for (const item of dists) {
          if (added >= kNeighbors) break;
          const ek = a.key < item.b.key ? `${a.key}|${item.b.key}` : `${item.b.key}|${a.key}`;
          if (seen.has(ek)) { added++; continue; }
          seen.add(ek);
          const rAvg = (a.baseShell + item.b.baseShell) * 0.5;
          const order = clamp((rAvg - 0.55) / 0.48, 0, 1) * 0.55 + hash01(i * 17.3 + added * 31.1) * 0.45;
          edges.push({ aKey: a.key, bKey: item.b.key, order });
          added++;
        }
      }
      cachedWeftEdges = edges;
    }

    function getLinkedKeys(key, excludeKey = null, limit = 8) {
      const m = state.starMap.get(key);
      if (!m) return [];
      const out = new Set(m.links || []);
      const res = [];
      for (const x of state.stars) {
        if (x.key === key || x.key === excludeKey) continue;
        if (out.has(x.key) || (x.links || []).includes(key)) res.push(x);
      }
      res.sort((a, b) => (out.has(b.key) ? 1 : 0) - (out.has(a.key) ? 1 : 0) || b.strength - a.strength);
      return res.slice(0, limit).map(x => x.key);
    }

    function launchMeOrbWave() {
      ensureWeftLattice();
      synapticPulses.length = 0;
      echoLinks.length = 0;
      mePulses.length = 0;
      meWeave = 0;
      ME_STAR.ripple = 0.01;
      cachedMeSpokes.forEach((toKey, idx) => {
        mePulses.push({ fromKey: 'me', toKey, delay: 160 + idx * 95, t: 0, dur: 1350 + (idx % 3) * 180, isSpoke: true });
      });
      mePulseTick = 900;
    }

    function launchSynapticWave(sourceKey) {
      synapticPulses.length = 0;
      echoLinks.length = 0;
      linkWeave = 0;
      const targets = getLinkedKeys(sourceKey);
      targets.forEach((toKey, idx) => {
        synapticPulses.push({ fromKey: sourceKey, toKey, delay: 220 + idx * 320, t: 0, dur: 1750 + (idx % 3) * 260 });
      });
      synapseRoundIdx = 0;
      synapseNextTick = 2800 + targets.length * 360;
    }

    function spawnSecondDegreeEcho(fromKey, rootKey) {
      const hops = getLinkedKeys(fromKey, rootKey, 2);
      for (const hopKey of hops) {
        if (echoLinks.some(e => e.fromKey === fromKey && e.toKey === hopKey)) continue;
        echoLinks.push({ fromKey, toKey: hopKey, life: 0, maxLife: 1750 });
        const hopStar = state.starMap.get(hopKey);
        if (hopStar) hopStar.synapseExcite = Math.max(hopStar.synapseExcite || 0, 0.48);
      }
    }

    function rotate3D(x, y, z, ry, rx) {
      const cy = Math.cos(ry), sy = Math.sin(ry);
      const x1 = x * cy + z * sy;
      const z1 = -x * sy + z * cy;
      const cx = Math.cos(rx), sx = Math.sin(rx);
      return { x: x1, y: y * cx - z1 * sx, z: y * sx + z1 * cx };
    }

    // Exact 3D spherical geodesic (SLERP) interpolation — zero outward petals!
    function geodesicPoint3D(a, b, t) {
      if (a.m.isMe || b.m.isMe) {
        return { x: a.px + (b.px - a.px) * t, y: a.py + (b.py - a.py) * t, z: a.pz + (b.pz - a.pz) * t };
      }
      const da = a.m.dir, db = b.m.dir;
      const dot = clamp(da.x * db.x + da.y * db.y + da.z * db.z, -1, 1);
      const omega = Math.acos(dot);
      let vx, vy, vz;
      if (omega < 0.002) {
        vx = da.x + (db.x - da.x) * t;
        vy = da.y + (db.y - da.y) * t;
        vz = da.z + (db.z - da.z) * t;
      } else {
        const sinO = Math.sin(omega);
        const w0 = Math.sin((1 - t) * omega) / sinO;
        const w1 = Math.sin(t * omega) / sinO;
        vx = da.x * w0 + db.x * w1;
        vy = da.y * w0 + db.y * w1;
        vz = da.z * w0 + db.z * w1;
      }
      const r = a.rf + (b.rf - a.rf) * t;
      return { x: vx * r, y: vy * r, z: vz * r };
    }

    function drawGeodesicWeft(c, a, b, project3D, alpha, dark, opts = {}) {
      const { drawFrac = 1, pulses = null, secondary = false, width = 0.85, segments = 10 } = opts;
      if (alpha <= 0.004 || drawFrac <= 0.01) return;
      c.save();
      const f = clamp(drawFrac, 0, 1);
      const pts = [];
      for (let s = 0; s <= segments; s++) {
        const p3 = geodesicPoint3D(a, b, (s / segments) * f);
        pts.push(project3D(p3.x, p3.y, p3.z));
      }
      const hasFlow = pulses && pulses.length > 0;
      const peakA = hasFlow ? Math.min(0.48, alpha * 1.18) : alpha;
      const midA = peakA * (secondary ? 0.56 : 0.66);
      const lastPt = pts[pts.length - 1];
      const lg = c.createLinearGradient(pts[0].sx, pts[0].sy, lastPt.sx, lastPt.sy);
      const rgb = dark
        ? (secondary ? '148,185,235' : '203,232,254')
        : (secondary ? '96,165,250' : '37,99,235');
      lg.addColorStop(0, `rgba(${rgb},${peakA.toFixed(3)})`);
      lg.addColorStop(0.5, `rgba(${rgb},${midA.toFixed(3)})`);
      lg.addColorStop(1, `rgba(${rgb},${(peakA * (f < 1 ? 0.85 : 0.96)).toFixed(3)})`);

      c.beginPath();
      c.moveTo(pts[0].sx, pts[0].sy);
      for (let i = 1; i < pts.length; i++) c.lineTo(pts[i].sx, pts[i].sy);
      c.strokeStyle = lg;
      c.lineWidth = secondary ? 0.58 : width;
      c.lineCap = 'round';
      c.lineJoin = 'round';
      c.stroke();

      if (hasFlow && alpha > 0.025 && f > 0.8) {
        for (const p of pulses) {
          const u = 0.5 - 0.5 * Math.cos(p * Math.PI);
          const env = Math.sin(u * Math.PI);
          const moteA = env * Math.min(1, alpha * 1.75) * (dark ? 0.64 : 0.50);
          if (moteA <= 0.01) continue;
          const tailStart = Math.max(0, u - 0.16);
          const steps = 6;
          for (let si = 0; si < steps; si++) {
            const t0 = tailStart + (u - tailStart) * (si / steps);
            const t1 = tailStart + (u - tailStart) * ((si + 1) / steps);
            const q0 = geodesicPoint3D(a, b, t0);
            const q1 = geodesicPoint3D(a, b, t1);
            const p0 = project3D(q0.x, q0.y, q0.z);
            const p1 = project3D(q1.x, q1.y, q1.z);
            const segA = moteA * Math.pow((si + 1) / steps, 1.6) * 0.72;
            c.beginPath();
            c.moveTo(p0.sx, p0.sy);
            c.lineTo(p1.sx, p1.sy);
            c.strokeStyle = dark ? `rgba(240,249,255,${segA.toFixed(3)})` : `rgba(37,99,235,${segA.toFixed(3)})`;
            c.lineWidth = 1.1 + ((si + 1) / steps) * 0.85;
            c.stroke();
          }
          const h3 = geodesicPoint3D(a, b, u);
          const head = project3D(h3.x, h3.y, h3.z);
          const gr = c.createRadialGradient(head.sx, head.sy, 0, head.sx, head.sy, 4.4);
          if (dark) {
            gr.addColorStop(0, `rgba(255,255,255,${moteA.toFixed(3)})`);
            gr.addColorStop(0.45, `rgba(186,230,253,${(moteA * 0.45).toFixed(3)})`);
            gr.addColorStop(1, 'rgba(186,230,253,0)');
          } else {
            gr.addColorStop(0, `rgba(255,255,255,${Math.min(1, moteA * 1.2).toFixed(3)})`);
            gr.addColorStop(0.32, `rgba(56,189,248,${moteA.toFixed(3)})`);
            gr.addColorStop(0.68, `rgba(37,99,235,${(moteA * 0.40).toFixed(3)})`);
            gr.addColorStop(1, 'rgba(37,99,235,0)');
          }
          c.fillStyle = gr;
          c.beginPath();
          c.arc(head.sx, head.sy, 4.4, 0, Math.PI * 2);
          c.fill();
        }
      }
      c.restore();
    }

    const starSpriteCache = new Map();
    function getStarSprite(dark, dim, warm) {
      const key = `${dark ? 'd' : 'l'}:${dim ? '0' : '1'}:${warm ? 'w' : 'c'}`;
      let sp = starSpriteCache.get(key);
      if (sp) return sp;
      const sz = 64;
      const half = sz / 2;
      sp = document.createElement('canvas');
      sp.width = sz;
      sp.height = sz;
      const sc = sp.getContext('2d');
      const g = sc.createRadialGradient(half, half, 0, half, half, half);
      if (dark) {
        if (dim) {
          g.addColorStop(0.00, 'rgba(180,194,212,0.85)');
          g.addColorStop(0.22, 'rgba(130,148,172,0.34)');
          g.addColorStop(0.55, 'rgba(94,112,138,0.08)');
          g.addColorStop(1.00, 'rgba(94,112,138,0)');
        } else {
          const innerRgb = warm ? '255,250,242' : '244,249,255';
          const midRgb = warm ? '238,236,246' : '212,232,255';
          const outerRgb = '165,204,252';
          g.addColorStop(0.00, 'rgba(255,255,255,0.96)');
          g.addColorStop(0.10, `rgba(${innerRgb},0.86)`);
          g.addColorStop(0.22, `rgba(${midRgb},0.42)`);
          g.addColorStop(0.38, `rgba(${outerRgb},0.17)`);
          g.addColorStop(0.60, `rgba(${outerRgb},0.055)`);
          g.addColorStop(1.00, `rgba(${outerRgb},0)`);
        }
      } else {
        if (dim) {
          g.addColorStop(0.00, 'rgba(100,116,139,0.84)');
          g.addColorStop(0.28, 'rgba(148,163,184,0.34)');
          g.addColorStop(1.00, 'rgba(148,163,184,0)');
        } else {
          const coreRgb = warm ? '2,132,199' : '29,78,216';
          const midRgb = warm ? '14,165,233' : '59,130,246';
          const outerRgb = warm ? '56,189,248' : '96,165,250';
          g.addColorStop(0.00, `rgba(${coreRgb},0.98)`);
          g.addColorStop(0.18, `rgba(${coreRgb},0.88)`);
          g.addColorStop(0.34, `rgba(${midRgb},0.42)`);
          g.addColorStop(0.56, `rgba(${outerRgb},0.16)`);
          g.addColorStop(0.82, `rgba(${outerRgb},0.04)`);
          g.addColorStop(1.00, `rgba(${outerRgb},0)`);
        }
      }
      sc.fillStyle = g;
      sc.fillRect(0, 0, sz, sz);
      if (!dim) {
        sc.fillStyle = dark ? '#ffffff' : '#f0f9ff';
        sc.beginPath();
        sc.arc(half, half, dark ? 3.2 : 2.4, 0, Math.PI * 2);
        sc.fill();
      }
      starSpriteCache.set(key, sp);
      return sp;
    }

    // True Optical PSF Starlight Renderer (Deep Space crystal white->ice-blue; Pure White Aurora Blue-Cyan + #F0F9FF core)
    function drawStar(c, x, y, r, alpha, dark, opts = {}) {
      const {
        pulse = 0, glow = 0, warmth = 0, hovered = false, selected = false,
        dim = false, ripple = 0, synapseRing = 0, synapseExcite = 0,
      } = opts;
      c.save();
      const focusEnergy = Math.max(hovered ? 1 : 0, selected ? 0.85 : 0, synapseExcite * 0.95);
      const coreR = Math.min(2.6, r * (dim ? 0.85 : (0.78 + pulse * 0.08 + focusEnergy * 0.14)));

      // Feathered volumetric light wave (zero stiff 1px rings!)
      const waveT = synapseRing > 0.015 ? synapseRing : ripple;
      if (waveT > 0.015 && waveT < 0.98) {
        const isSyn = synapseRing > 0.015;
        const easeOut = 1 - Math.pow(1 - waveT, 2.2);
        const fade = Math.sin(waveT * Math.PI) * (1 - waveT * 0.55);
        const outerWaveR = coreR * 2.2 + easeOut * (isSyn ? 19 : 23);
        const bandInner = Math.max(0, 1 - (isSyn ? 0.52 : 0.45));
        const peakPos = (bandInner + 1) * 0.5;
        const wA = fade * (dark ? (isSyn ? 0.24 : 0.28) : (isSyn ? 0.20 : 0.24));
        if (wA > 0.004 && outerWaveR > 1) {
          c.save();
          if (dark) c.globalCompositeOperation = 'lighter';
          const wg = c.createRadialGradient(x, y, 0, x, y, outerWaveR);
          if (dark) {
            wg.addColorStop(0, 'rgba(219,234,254,0)');
            wg.addColorStop(bandInner, 'rgba(219,234,254,0)');
            wg.addColorStop(peakPos, `rgba(226,240,255,${wA.toFixed(3)})`);
            wg.addColorStop(1, 'rgba(186,230,253,0)');
          } else {
            wg.addColorStop(0, 'rgba(56,189,248,0)');
            wg.addColorStop(bandInner, 'rgba(56,189,248,0)');
            wg.addColorStop(peakPos, `rgba(56,189,248,${wA.toFixed(3)})`);
            wg.addColorStop(1, 'rgba(96,165,250,0)');
          }
          c.fillStyle = wg;
          c.beginPath();
          c.arc(x, y, outerWaveR, 0, Math.PI * 2);
          c.fill();
          c.restore();
        }
      }

      if (dark) {
        c.globalCompositeOperation = 'lighter';
        const bloomR = dim ? coreR * 3.4 : coreR * (5.2 + pulse * 1.9 + glow * 1.6 + focusEnergy * 4.4);
        if (!hovered && !selected && ripple <= 0 && synapseRing <= 0 && state.stars.length > 350) {
          const sprite = getStarSprite(true, dim, warmth > 0.65);
          c.globalAlpha = Math.min(1, alpha);
          c.drawImage(sprite, x - bloomR, y - bloomR, bloomR * 2, bloomR * 2);
          c.restore();
          return;
        }
        const g = c.createRadialGradient(x, y, 0, x, y, bloomR);
        if (dim) {
          g.addColorStop(0.00, `rgba(180,194,212,${(alpha * 0.85).toFixed(3)})`);
          g.addColorStop(0.22, `rgba(130,148,172,${(alpha * 0.34).toFixed(3)})`);
          g.addColorStop(0.55, `rgba(94,112,138,${(alpha * 0.08).toFixed(3)})`);
          g.addColorStop(1.00, 'rgba(94,112,138,0)');
        } else {
          const a = Math.min(1, alpha);
          const hot = Math.min(1, 0.88 + pulse * 0.12 + focusEnergy * 0.15);
          const haloBoost = 0.72 + pulse * 0.28 + focusEnergy * 0.48;
          const innerRgb = warmth > 0.65 ? '255,250,242' : '244,249,255';
          const midRgb = warmth > 0.65 ? '238,236,246' : '212,232,255';
          const outerRgb = '165,204,252';
          g.addColorStop(0.00, `rgba(255,255,255,${(a * hot).toFixed(3)})`);
          g.addColorStop(0.09, `rgba(${innerRgb},${(a * 0.86).toFixed(3)})`);
          g.addColorStop(0.20, `rgba(${midRgb},${Math.min(1, a * 0.44 * haloBoost).toFixed(3)})`);
          g.addColorStop(0.36, `rgba(${outerRgb},${Math.min(1, a * 0.18 * haloBoost).toFixed(3)})`);
          g.addColorStop(0.58, `rgba(${outerRgb},${Math.min(1, a * 0.06 * haloBoost).toFixed(3)})`);
          g.addColorStop(0.82, `rgba(${outerRgb},${Math.min(1, a * 0.015 * haloBoost).toFixed(3)})`);
          g.addColorStop(1.00, `rgba(${outerRgb},0)`);
        }
        c.fillStyle = g;
        c.beginPath();
        c.arc(x, y, bloomR, 0, Math.PI * 2);
        c.fill();
        if (!dim) {
          c.globalAlpha = Math.min(1, alpha * (0.85 + focusEnergy * 0.15));
          c.fillStyle = '#ffffff';
          c.beginPath();
          c.arc(x, y, Math.max(0.75, coreR * 0.58), 0, Math.PI * 2);
          c.fill();
        }
      } else {
        // Pure White mode: Luminous M-Weft Aurora Blue-Cyan star pearls with gamma-lifted clarity
        const a = Math.min(1, Math.pow(Math.max(0.01, alpha), 0.58));
        const bloomR = dim ? coreR * 3.1 : coreR * (5.2 + pulse * 1.7 + glow * 1.4 + focusEnergy * 3.8);
        if (!hovered && !selected && ripple <= 0 && synapseRing <= 0 && state.stars.length > 350) {
          const sprite = getStarSprite(false, dim, warmth > 0.65);
          c.globalAlpha = Math.min(1, a);
          c.drawImage(sprite, x - bloomR, y - bloomR, bloomR * 2, bloomR * 2);
          c.restore();
          return;
        }
        const g = c.createRadialGradient(x, y, 0, x, y, bloomR);
        if (dim) {
          g.addColorStop(0.00, `rgba(100,116,139,${(a * 0.84).toFixed(3)})`);
          g.addColorStop(0.28, `rgba(148,163,184,${(a * 0.34).toFixed(3)})`);
          g.addColorStop(1.00, 'rgba(148,163,184,0)');
        } else {
          const haloBoost = 0.85 + pulse * 0.28 + focusEnergy * 0.45;
          const coreRgb = warmth > 0.65 ? '2,132,199' : '29,78,216';
          const midRgb = warmth > 0.65 ? '14,165,233' : '59,130,246';
          const outerRgb = warmth > 0.65 ? '56,189,248' : '96,165,250';
          g.addColorStop(0.00, `rgba(${coreRgb},${Math.min(1, a).toFixed(3)})`);
          g.addColorStop(0.18, `rgba(${coreRgb},${Math.min(1, a * 0.88).toFixed(3)})`);
          g.addColorStop(0.32, `rgba(${midRgb},${Math.min(0.75, a * 0.44 * haloBoost).toFixed(3)})`);
          g.addColorStop(0.54, `rgba(${outerRgb},${Math.min(0.42, a * 0.17 * haloBoost).toFixed(3)})`);
          g.addColorStop(0.80, `rgba(${outerRgb},${Math.min(0.14, a * 0.045 * haloBoost).toFixed(3)})`);
          g.addColorStop(1.00, `rgba(${outerRgb},0)`);
        }
        c.fillStyle = g;
        c.beginPath();
        c.arc(x, y, bloomR, 0, Math.PI * 2);
        c.fill();
        if (!dim && a > 0.45) {
          c.globalAlpha = Math.min(1, a * (0.76 + pulse * 0.20 + focusEnergy * 0.24));
          c.fillStyle = '#f0f9ff';
          c.beginPath();
          c.arc(x, y, Math.max(0.55, coreR * 0.36), 0, Math.PI * 2);
          c.fill();
        }
      }
      c.restore();
    }

    function renderFrame() {
      if (!ctx) return;
      const rect = canvas.getBoundingClientRect?.();
      if (!rect || rect.width < 10 || rect.height < 10) return;
      const dpr = globalThis.devicePixelRatio || 1;
      const targetW = Math.round(rect.width * dpr);
      const targetH = Math.round(rect.height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const w = rect.width;
      const h = rect.height;
      const dark = state.look === 'cosmos';
      const cx = w / 2 + camShiftX;
      const cy = h * 0.505;
      const R = Math.min(w, h) * 0.335 * scaleZoom;
      const callName = core.resolveRememberedCallName?.() || '';
      ME_STAR.title = callName ? `我 · ${callName}` : '我';

      ctx.save();
      ctx.scale(dpr, dpr);

      if (dark) {
        ctx.fillStyle = '#03050a';
        ctx.fillRect(0, 0, w, h);
        const pxShift = -rot.y * 36;
        const pyShift = rot.x * 26;
        for (const s of DEEP_STARS) {
          const tw = s.a * (0.72 + 0.28 * Math.sin(tNow * 0.0007 + s.phase));
          const sx = ((s.x * w + pxShift) % w + w) % w;
          const sy = ((s.y * h + pyShift) % h + h) % h;
          ctx.fillStyle = `rgba(226,232,240,${tw.toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(sx, sy, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
      }

      ctx.globalAlpha = viewAlpha;

      const fov = 3.45;
      const project3D = (x, y, z) => {
        const p = rotate3D(x, y, z, rot.y, rot.x);
        const persp = fov / (fov - p.z);
        return { sx: cx + p.x * R * persp, sy: cy + p.y * R * persp, z: p.z, persp, px: x, py: y, pz: z };
      };

      const q = state.search.trim().toLocaleLowerCase();
      const projMap = new Map();
      const hits = [];
      let activeVisCount = 0;

      const mePr = project3D(0, 0, 0);
      const meEntry = { m: ME_STAR, ...mePr, s: 1, dim: false, active: true, searchHit: !q, rf: 0, appear: 1 };
      projMap.set('me', meEntry);
      hits.push(meEntry);

      for (const m of state.stars) {
        if (m.appear <= 0.015) continue;
        const rf = m.curRf ?? memoryRadiusFactor(m);
        const s = m.curS ?? m.strength;
        const pr = project3D(m.dir.x * rf, m.dir.y * rf, m.dir.z * rf);
        const dim = isBoundaryDim(m);
        const active = isActivePulsing(m);
        if (active && m.appear > 0.5) activeVisCount++;
        const searchHit = !q ||
          m.title.toLocaleLowerCase().includes(q) ||
          m.text.toLocaleLowerCase().includes(q) ||
          m.domain.toLocaleLowerCase().includes(q) ||
          m.tags.some(t => t.toLocaleLowerCase().includes(q));
        const entry = { m, ...pr, s, dim, active, searchHit, rf, appear: m.appear };
        projMap.set(m.key, entry);
        hits.push(entry);
      }

      // Collective inner starlight ONLY in Deep Space once many memories gather (Pure White stays spotless #FFFFFF)
      const collectiveRadiance = dark ? smoothstep(38, 220, activeVisCount) : 0;
      if (collectiveRadiance > 0.01) {
        const lumBreathe = 0.94 + Math.sin(tNow * 0.00085) * 0.06;
        const coreGlow = ctx.createRadialGradient(cx, cy, R * 0.04, cx, cy, R * 1.18);
        coreGlow.addColorStop(0, `rgba(147,197,253,${(0.085 * collectiveRadiance * lumBreathe).toFixed(3)})`);
        coreGlow.addColorStop(0.55, `rgba(56,189,248,${(0.028 * collectiveRadiance * lumBreathe).toFixed(3)})`);
        coreGlow.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = coreGlow;
        ctx.beginPath();
        ctx.arc(cx, cy, R * 1.18, 0, Math.PI * 2);
        ctx.fill();
      }

      // Hover detection
      let currentHover = null;
      if (state.view === 'sphere' && !dragging) {
        let bestDist = state.stars.length > 140 ? 20 : 26;
        for (const hItem of hits) {
          if (hItem.z < -0.55 || hItem.appear < 0.5) continue;
          const d = Math.hypot(pointerPos.x - hItem.sx, pointerPos.y - hItem.sy);
          if (d < bestDist) { bestDist = d; currentHover = hItem; }
        }
        const nextHoverKey = currentHover ? currentHover.m.key : null;
        if (nextHoverKey && nextHoverKey !== state.hoveredKey) {
          currentHover.m.ripple = 0.01;
        }
        state.hoveredKey = nextHoverKey;
        canvas.style.cursor = nextHoverKey ? 'pointer' : 'grab';
      }

      // Chronological replay ephemeral SLERP stitching threads
      if (birthWefts.length > 0) {
        for (const bw of birthWefts) {
          const fromE = projMap.get(bw.fromKey);
          const toE = projMap.get(bw.toKey);
          if (!fromE || !toE) continue;
          const p = bw.life / bw.maxLife;
          drawGeodesicWeft(ctx, fromE, toE, project3D, Math.sin(p * Math.PI) * (dark ? 0.28 : 0.24), dark, {
            drawFrac: smoothstep(0, 0.35, p), secondary: true, segments: 8,
          });
        }
      }

      // Full woven 3D geodesic silk sphere when center "我" star is clicked
      const isMeOrbActive = meReveal > 0.01;
      if (isMeOrbActive) {
        ensureWeftLattice();
        ctx.save();
        if (dark) ctx.globalCompositeOperation = 'lighter';
        for (let ei = 0; ei < cachedWeftEdges.length; ei++) {
          const edge = cachedWeftEdges[ei];
          const a = projMap.get(edge.aKey);
          const b = projMap.get(edge.bKey);
          if (!a || !b) continue;
          const pairAppear = Math.min(a.appear, b.appear);
          if (pairAppear < 0.08) continue;
          const edgeFrac = smoothstep(0.14 + edge.order * 0.44, 0.56 + edge.order * 0.44, meWeave);
          if (edgeFrac <= 0.01) continue;
          const zAvg = (a.z + b.z) * 0.5;
          const depthFactor = 0.24 + 0.76 * smoothstep(-1.05, 0.95, zAvg);
          const rimSheen = 1.0 + 0.42 * (1 - Math.abs(zAvg));
          const baseA = (dark ? 0.145 : 0.19) * meReveal * pairAppear * depthFactor * rimSheen;
          const f = clamp(edgeFrac, 0, 1);
          const segs = 5;
          ctx.beginPath();
          for (let s = 0; s <= segs; s++) {
            const p3 = geodesicPoint3D(a, b, (s / segs) * f);
            const pr = project3D(p3.x, p3.y, p3.z);
            if (s === 0) ctx.moveTo(pr.sx, pr.sy);
            else ctx.lineTo(pr.sx, pr.sy);
          }
          ctx.strokeStyle = dark
            ? `rgba(186,226,255,${Math.min(0.32, baseA).toFixed(3)})`
            : `rgba(37,99,235,${Math.min(0.30, baseA).toFixed(3)})`;
          ctx.lineWidth = 0.56;
          ctx.stroke();

          for (const mp of mePulses) {
            if (!mp.isSpoke && mp.delay <= 0 && mp.t > 0 && mp.t < 1 &&
                ((mp.fromKey === edge.aKey && mp.toKey === edge.bKey) || (mp.fromKey === edge.bKey && mp.toKey === edge.aKey))) {
              const rev = mp.fromKey === edge.bKey;
              const uRaw = 0.5 - 0.5 * Math.cos(mp.t * Math.PI);
              const u = rev ? (1 - uRaw) : uRaw;
              const env = Math.sin(uRaw * Math.PI) * meReveal;
              const q3 = geodesicPoint3D(a, b, u);
              const pt = project3D(q3.x, q3.y, q3.z);
              const gr = ctx.createRadialGradient(pt.sx, pt.sy, 0, pt.sx, pt.sy, 3.8);
              if (dark) {
                gr.addColorStop(0, `rgba(255,255,255,${(env * 0.65).toFixed(3)})`);
                gr.addColorStop(0.5, `rgba(186,230,253,${(env * 0.28).toFixed(3)})`);
                gr.addColorStop(1, 'rgba(186,230,253,0)');
              } else {
                gr.addColorStop(0, `rgba(255,255,255,${(env * 0.85).toFixed(3)})`);
                gr.addColorStop(0.35, `rgba(14,165,233,${(env * 0.62).toFixed(3)})`);
                gr.addColorStop(1, 'rgba(37,99,235,0)');
              }
              ctx.fillStyle = gr;
              ctx.beginPath();
              ctx.arc(pt.sx, pt.sy, 3.8, 0, Math.PI * 2);
              ctx.fill();
            }
          }
        }
        for (let si = 0; si < cachedMeSpokes.length; si++) {
          const target = projMap.get(cachedMeSpokes[si]);
          if (!target) continue;
          const spokeFrac = smoothstep(si * 0.025, 0.42 + si * 0.025, meWeave);
          const spokeA = (dark ? 0.19 : 0.21) * meReveal * target.appear * (0.55 + 0.45 * smoothstep(-0.8, 0.9, target.z));
          const activeSpokePulses = mePulses.filter(mp => mp.isSpoke && mp.toKey === target.m.key && mp.delay <= 0 && mp.t > 0 && mp.t < 1).map(mp => mp.t);
          drawGeodesicWeft(ctx, meEntry, target, project3D, spokeA, dark, {
            drawFrac: spokeFrac, pulses: activeSpokePulses, width: 0.72, segments: 6,
          });
        }
        ctx.restore();
      }

      // Click-only 3D SLERP geodesic weft threads + 2nd-degree echo threads for single memory star
      const activeSelKey = (state.selectedKey && state.selectedKey !== 'me') ? state.selectedKey : (linkReveal > 0.01 ? linkFocusKey : null);
      const linkedEntries = [];
      const linkedKeySet = new Set();
      const echoKeySet = new Set();

      if (activeSelKey && linkReveal > 0.01) {
        const selEntry = projMap.get(activeSelKey);
        if (selEntry) {
          for (const elLink of echoLinks) {
            const fe = projMap.get(elLink.fromKey);
            const te = projMap.get(elLink.toKey);
            if (!fe || !te) continue;
            echoKeySet.add(elLink.toKey);
            const p = elLink.life / elLink.maxLife;
            drawGeodesicWeft(ctx, fe, te, project3D, Math.sin(p * Math.PI) * (dark ? 0.20 : 0.18) * linkReveal, dark, {
              drawFrac: smoothstep(0, 0.28, p), secondary: true, segments: 8,
            });
          }
          const linkedKeys = getLinkedKeys(activeSelKey, null, 8);
          for (let li = 0; li < linkedKeys.length; li++) {
            const other = projMap.get(linkedKeys[li]);
            if (!other) continue;
            linkedEntries.push(other);
            linkedKeySet.add(other.m.key);
            const pairAppear = Math.min(selEntry.appear, other.appear);
            const depthAvg = 0.58 + 0.42 * Math.max(0, (selEntry.z + other.z + 2) * 0.25);
            const lineAlpha = (dark ? 0.34 : 0.38) * linkReveal * pairAppear * depthAvg;
            const activePulses = synapticPulses
              .filter(sp => sp.fromKey === activeSelKey && sp.toKey === other.m.key && sp.delay <= 0 && sp.t > 0 && sp.t < 1)
              .map(sp => sp.t);
            drawGeodesicWeft(ctx, selEntry, other, project3D, lineAlpha, dark, {
              drawFrac: smoothstep(li * 0.06, 0.62 + li * 0.05, linkWeave),
              pulses: activePulses,
              width: 0.90,
              segments: 12,
            });
          }
        }
      }

      // Draw back-to-front REAL memory stars ONLY
      const drawQueue = hits.slice().sort((a, b) => a.z - b.z);
      const zoomSizeMul = Math.pow(scaleZoom, 0.34);
      const densityMul = 1.12 - 0.42 * smoothstep(24, 300, hits.length);
      const hasClickFocus = Boolean(activeSelKey && linkReveal > 0.01);

      for (const item of drawQueue) {
        const depth = clamp((item.z + 1.25) / 2.25, 0.08, 1);
        const m = item.m;
        const isHov = m.key === state.hoveredKey;
        const isSel = m.key === state.selectedKey;
        const isLinked = hasClickFocus && linkedKeySet.has(m.key);
        const isEcho = hasClickFocus && echoKeySet.has(m.key);
        const synEx = m.synapseExcite || 0;
        const recency = m.recency ?? 0.5;
        const conf = m.confidence ?? 0.8;

        let organicPulse = 0;
        if (item.active) {
          const wFreq = (0.00062 + (recency * 0.55 + item.s * 0.45) * 0.00088) * m.twinkleJitter;
          const rawWave = 0.68 * Math.sin(tNow * wFreq + m.twinklePhase)
                        + 0.32 * Math.sin(tNow * wFreq * 1.618 + m.twinklePhase * 2.1);
          const amp = m.pinned ? 0.92 : (0.42 + recency * 0.58);
          organicPulse = Math.pow(0.5 + 0.5 * rawWave, 1.35) * amp;
        }
        const hoverScintillate = m.hoverGlow * (0.76 + 0.24 * Math.sin(tNow * 0.012));
        const isMeNode = Boolean(m.isMe);
        let alpha = isMeNode
          ? (0.78 + organicPulse * 0.22)
          : item.dim
            ? (0.20 + depth * 0.24)
            : (0.28 + depth * 0.34 + recency * 0.26 + conf * 0.08 + (m.pinned ? 0.14 : 0) + organicPulse * 0.14);

        if (!item.searchHit && !isMeNode) alpha *= 0.10;
        else if (isMeOrbActive && !isMeNode) {
          alpha = item.dim ? Math.min(0.45, alpha + 0.12 * meReveal) : Math.min(1, alpha + (0.22 + 0.45 * synEx) * meReveal);
        } else if (hasClickFocus && !isSel && !isHov) {
          if (isLinked) alpha = Math.min(1, alpha + (1 - alpha) * (0.52 + 0.48 * synEx) * linkReveal);
          else if (isEcho) alpha = Math.min(0.88, alpha + 0.35 * synEx);
          else alpha *= (1 - 0.62 * linkReveal);
        }
        if (isHov || isSel) alpha = 1;
        alpha *= item.appear;

        const linkedBoost = isLinked ? ((0.45 + 0.72 * synEx) * linkReveal) : (isMeOrbActive ? 0.55 * synEx : 0);
        const recencySize = item.dim ? 0 : (recency * 0.56 * densityMul);
        const baseR = isMeNode
          ? (2.55 + organicPulse * 0.32 + (isMeOrbActive ? 0.45 * meReveal : 0))
          : item.dim
            ? (1.42 * densityMul)
            : ((m.pinned ? 2.42 : 1.34 + item.s * 0.52 + conf * 0.16) * densityMul) + recencySize + organicPulse * 0.26 * densityMul;
        const starR = (baseR + linkedBoost + m.hoverGlow * 1.35) * item.persp * zoomSizeMul * (isMeNode ? 1 : (0.72 + depth * 0.34));
        const glowWeight = isMeNode
          ? (0.95 + (isMeOrbActive ? 0.4 : 0))
          : item.active
            ? Math.max(m.pinned ? 0.78 : 0, recency > 0.65 ? recency * 0.85 : 0, isLinked ? (0.35 + 0.65 * synEx) * linkReveal : 0)
            : 0;

        drawStar(ctx, item.sx, item.sy, starR, Math.min(1, alpha), dark, {
          pulse: Math.max(organicPulse, hoverScintillate * 0.9, synEx),
          glow: glowWeight,
          warmth: isMeNode ? 0.92 : (item.dim ? 0 : recency),
          hovered: isHov,
          selected: isSel,
          dim: item.dim && !isHov && !isSel && !isLinked,
          ripple: m.ripple,
          synapseRing: m.synapseRing || 0,
          synapseExcite: synEx,
        });
      }

      // Borderless floating labels (NO diagonal leader ticks!)
      if (state.view === 'sphere') {
        const zoomReveal = smoothstep(1.26, 1.62, scaleZoom);
        const placedBoxes = [];
        const canPlace = (x, y, bw, bh) => {
          for (const b of placedBoxes) {
            if (x < b.x + b.w + 10 && x + bw + 10 > b.x && y < b.y + b.h + 6 && y + bh + 6 > b.y) return false;
          }
          placedBoxes.push({ x, y, w: bw, h: bh });
          return true;
        };

        const drawLabel = (e, { primary = false, alpha = 1 } = {}) => {
          ctx.save();
          ctx.globalAlpha = alpha * viewAlpha;
          const rightLimit = state.selectedKey ? (w - 400) : (w - 170);
          const flipLeft = e.sx > rightLimit;
          const lx = flipLeft ? e.sx - 12 : e.sx + 12;
          const ly = e.sy - 2;
          ctx.shadowColor = dark ? 'rgba(3,5,10,0.88)' : 'rgba(255,255,255,0.95)';
          ctx.shadowBlur = 7;
          ctx.font = `${primary ? '500 12.5px' : '400 11.5px'} -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
          ctx.fillStyle = dark ? 'rgba(248,250,252,0.96)' : 'rgba(9,9,11,0.92)';
          ctx.textAlign = flipLeft ? 'right' : 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(e.m.title, lx, ly);

          if (primary) {
            ctx.font = '400 11px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
            ctx.fillStyle = dark ? 'rgba(148,163,184,0.82)' : 'rgba(9,9,11,0.54)';
            if (e.m.isMe) {
              const cnt = state.stars.length;
              const sub = cnt === 0
                ? '等待织入第一条记忆'
                : (state.selectedKey === 'me' ? `全部 ${cnt} 条记忆已连结` : `已织入 ${cnt} 条记忆 · 点击连起全部`);
              ctx.fillText(sub, lx, ly + 15);
            } else {
              const statusText = e.m.pinned ? '置顶保留' : e.dim ? '已淡化' : `活跃 ${Math.round(e.s * 100)}%`;
              const dt = formatShortTime(e.m.occurredAt || e.m.updatedAt);
              const origin = dt ? `${dt} · ${channelLabel(e.m.source)}` : e.m.domain;
              ctx.fillText(`${origin} · ${statusText}`, lx, ly + 15);
            }
          }
          ctx.shadowBlur = 0;
          ctx.restore();
          const bw = Math.min(180, e.m.title.length * 13 + 24);
          placedBoxes.push({ x: flipLeft ? lx - bw : lx, y: ly - 10, w: bw, h: primary ? 30 : 18 });
        };

        const selEntry = state.selectedKey ? projMap.get(state.selectedKey) : null;
        const hovEntry = state.hoveredKey ? projMap.get(state.hoveredKey) : null;
        if (hovEntry) drawLabel(hovEntry, { primary: true, alpha: 1 });
        if (selEntry && selEntry !== hovEntry) drawLabel(selEntry, { primary: true, alpha: 0.96 });
        if (state.stars.length === 0 && !hovEntry && !selEntry) {
          drawLabel(meEntry, { primary: true, alpha: 0.92 });
        }

        if (hasClickFocus && linkedEntries.length) {
          let relShown = 0;
          for (const re of linkedEntries) {
            if (relShown >= 5) break;
            if (re === hovEntry || re === selEntry) continue;
            if (re.sx < 70 || re.sx > (state.selectedKey ? w - 410 : w - 160) || re.sy < 86 || re.sy > h - 86) continue;
            const bw = Math.min(165, re.m.title.length * 12 + 16);
            if (!canPlace(re.sx + 14, re.sy - 12, bw, 20)) continue;
            drawLabel(re, { primary: false, alpha: (0.72 + 0.28 * (re.m.synapseExcite || 0)) * linkReveal });
            relShown++;
          }
        } else if (zoomReveal > 0.04) {
          const fronts = hits.filter(e => e !== hovEntry && e !== selEntry && !e.m.isMe && e.z > 0.48 && e.searchHit && !e.dim)
            .sort((a, b) => b.z - a.z);
          let shown = 0;
          for (const e of fronts) {
            if (shown >= 6) break;
            if (e.sx < 70 || e.sx > (state.selectedKey ? w - 410 : w - 160) || e.sy < 86 || e.sy > h - 86) continue;
            const bw = Math.min(160, e.m.title.length * 12 + 16);
            if (!canPlace(e.sx + 14, e.sy - 12, bw, 20)) continue;
            drawLabel(e, { primary: false, alpha: zoomReveal * (0.48 + 0.52 * smoothstep(0.48, 0.78, e.z)) * 0.84 });
            shown++;
          }
        }
      }

      ctx.restore();
      projectedStars.length = 0;
      projectedStars.push(...hits);
    }

    function stepSimulation(dt) {
      tNow += dt;

      // Chronological replay of user's real memories
      if (state.growPlaying && state.chronoStars.length > 0) {
        const rate = state.growFloat < 20 ? 7 : state.growFloat < 80 ? 22 : 48;
        const prevCount = state.replayCount;
        state.growFloat = Math.min(state.chronoStars.length, state.growFloat + (dt * 0.001) * rate);
        const nextCount = Math.round(state.growFloat);
        if (nextCount !== prevCount) {
          state.replayCount = nextCount;
          const newest = state.chronoStars[nextCount - 1];
          if (newest) {
            const visibleSet = new Set(state.chronoStars.slice(0, nextCount - 1).map(s => s.key));
            const anchorKey = newest.links.find(lk => visibleSet.has(lk)) || (nextCount > 2 ? state.chronoStars[Math.max(0, nextCount - 3)].key : 'me');
            if (anchorKey && birthWefts.length < 14) {
              birthWefts.push({ fromKey: anchorKey, toKey: newest.key, life: 0, maxLife: 920 });
            }
            replayWhisper.classList.add('is-visible');
            replayDateEl.textContent = `${formatShortTime(newest.createdAt || newest.occurredAt) || '近期'} · 第 ${nextCount} 条`;
            replayTopicEl.textContent = newest.title;
          }
          updateTopTelemetry();
        }
        if (state.growFloat >= state.chronoStars.length) {
          state.growPlaying = false;
          replayWhisper.classList.remove('is-visible');
          updateTopTelemetry();
        }
      }

      for (let bi = birthWefts.length - 1; bi >= 0; bi--) {
        birthWefts[bi].life += dt;
        if (birthWefts[bi].life >= birthWefts[bi].maxLife) birthWefts.splice(bi, 1);
      }

      scaleZoom += (targetZoom - scaleZoom) * expEase(dt, 8.2);
      if (Math.abs(targetZoom - scaleZoom) < 0.0004) scaleZoom = targetZoom;
      zoomResetBtn.textContent = `${Math.round(scaleZoom * 100)}%`;

      const rect = canvas.getBoundingClientRect?.();
      const targetShiftX = (state.selectedKey && state.view === 'sphere' && (rect?.width ?? 0) > 860) ? -145 : 0;
      camShiftX += (targetShiftX - camShiftX) * expEase(dt, 7.2);
      bottomHud.style.transform = `translateX(calc(-50% + ${camShiftX.toFixed(1)}px))`;
      replayWhisper.style.transform = `translateX(calc(-50% + ${camShiftX.toFixed(1)}px))`;

      const targetViewAlpha = state.view === 'sphere' ? 1 : (state.look === 'porcelain' ? 0.44 : 0.28);
      viewAlpha += (targetViewAlpha - viewAlpha) * expEase(dt, 7.0);

      const isMeSel = state.selectedKey === 'me' && state.view === 'sphere';
      meReveal += ((isMeSel ? 1 : 0) - meReveal) * expEase(dt, 5.2);
      if (isMeSel) {
        meWeave = Math.min(1, meWeave + dt * 0.00082);
        for (let mi = mePulses.length - 1; mi >= 0; mi--) {
          const mp = mePulses[mi];
          if (mp.delay > 0) mp.delay -= dt;
          else {
            mp.t += dt / mp.dur;
            if (mp.t >= 1) {
              const dest = state.starMap.get(mp.toKey);
              if (dest) {
                dest.synapseExcite = Math.max(dest.synapseExcite || 0, mp.isSpoke ? 0.92 : 0.65);
                if (mp.isSpoke) dest.synapseRing = 0.01;
              }
              mePulses.splice(mi, 1);
            }
          }
        }
        mePulseTick -= dt;
        if (mePulseTick <= 0 && cachedWeftEdges.length > 0 && mePulses.length < 10) {
          const pick = cachedWeftEdges[Math.floor((tNow * 0.13 + mePulses.length * 37) % cachedWeftEdges.length)];
          if (pick) mePulses.push({ fromKey: pick.aKey, toKey: pick.bKey, delay: 0, t: 0, dur: 1900, isSpoke: false });
          mePulseTick = 320;
        }
      } else if (meReveal < 0.005) {
        meReveal = 0; meWeave = 0; mePulses.length = 0;
      }

      const isSingleSel = Boolean(state.selectedKey && state.selectedKey !== 'me' && state.view === 'sphere');
      if (isSingleSel) linkFocusKey = state.selectedKey;
      linkReveal += ((isSingleSel ? 1 : 0) - linkReveal) * expEase(dt, 6.8);
      if (isSingleSel) linkWeave = Math.min(1, linkWeave + dt * 0.0021);
      if (linkReveal < 0.005 && !isSingleSel) {
        linkReveal = 0; linkWeave = 0; linkFocusKey = null; synapticPulses.length = 0; echoLinks.length = 0;
      }

      for (let ei = echoLinks.length - 1; ei >= 0; ei--) {
        echoLinks[ei].life += dt;
        if (echoLinks[ei].life >= echoLinks[ei].maxLife) echoLinks.splice(ei, 1);
      }

      if (isSingleSel) {
        for (let pi = synapticPulses.length - 1; pi >= 0; pi--) {
          const sp = synapticPulses[pi];
          if (sp.delay > 0) sp.delay -= dt;
          else {
            sp.t += dt / sp.dur;
            if (sp.t >= 1) {
              const dest = state.starMap.get(sp.toKey);
              if (dest) {
                dest.synapseExcite = 1.0;
                dest.synapseRing = 0.01;
                spawnSecondDegreeEcho(sp.toKey, state.selectedKey);
              }
              synapticPulses.splice(pi, 1);
            }
          }
        }
        synapseNextTick -= dt;
        if (synapseNextTick <= 0) {
          const targets = getLinkedKeys(state.selectedKey);
          if (targets.length) {
            const toKey = targets[synapseRoundIdx % targets.length];
            synapseRoundIdx++;
            synapticPulses.push({ fromKey: state.selectedKey, toKey, delay: 0, t: 0, dur: 2050 });
          }
          synapseNextTick = 2400;
        }
      }

      const rEase = expEase(dt, 6.2);
      const hEase = expEase(dt, 11.5);
      const aEase = expEase(dt, 5.2);
      const synDecay = Math.exp(-dt * 0.0017);
      const replayVisible = state.growPlaying ? new Set(state.chronoStars.slice(0, state.replayCount).map(s => s.key)) : null;

      ME_STAR.hoverGlow += ((state.hoveredKey === 'me' ? 1 : 0) - ME_STAR.hoverGlow) * hEase;
      if (ME_STAR.ripple > 0) { ME_STAR.ripple += dt * 0.0019; if (ME_STAR.ripple >= 1) ME_STAR.ripple = 0; }

      for (let i = 0; i < state.stars.length; i++) {
        const m = state.stars[i];
        const visible = !replayVisible || replayVisible.has(m.key);
        const targetAppear = visible ? 1 : 0;
        const wasHidden = m.appear < 0.05;
        m.appear += (targetAppear - m.appear) * aEase;
        if (Math.abs(targetAppear - m.appear) < 0.005) m.appear = targetAppear;
        if (visible && wasHidden && state.growPlaying && i % 3 === 0) m.ripple = 0.01;

        const targetRf = memoryRadiusFactor(m);
        if (m.curRf === null) { m.curRf = targetRf; m.curS = m.strength; }
        else {
          m.curRf += (targetRf - m.curRf) * rEase;
          m.curS += (m.strength - m.curS) * rEase;
        }
        m.hoverGlow += ((m.key === state.hoveredKey ? 1 : 0) - m.hoverGlow) * hEase;
        if (m.ripple > 0) { m.ripple += dt * 0.0021; if (m.ripple >= 1) m.ripple = 0; }
        if (m.synapseExcite > 0.004) m.synapseExcite *= synDecay; else m.synapseExcite = 0;
        if (m.synapseRing > 0) { m.synapseRing += dt * 0.00145; if (m.synapseRing >= 1) m.synapseRing = 0; }
      }

      // Ultra-calm single-axis drift (~180s/rev) + viscous inertia
      const targetSlow = state.hoveredKey ? 0.08 : (state.selectedKey === 'me' ? 0.55 : (state.selectedKey ? 0.16 : 1));
      rotSpeedMul += (targetSlow - rotSpeedMul) * expEase(dt, 5.5);

      if (!dragging) {
        if (rot.targetY !== null && rot.targetX !== null) {
          const fEase = expEase(dt, 5.8);
          rot.y += (rot.targetY - rot.y) * fEase;
          rot.x += (rot.targetX - rot.x) * fEase;
          if (Math.abs(rot.targetY - rot.y) < 0.002 && Math.abs(rot.targetX - rot.x) < 0.002) {
            rot.y = rot.targetY; rot.x = rot.targetX;
            rot.targetY = null; rot.targetX = null;
          }
        } else {
          rot.y += dt * 0.000035 * rotSpeedMul + rot.vy * (dt / 16.67);
          rot.x = clamp(rot.x + rot.vx * (dt / 16.67), -1.05, 1.05);
          const damp = Math.exp(-dt * 0.0062);
          rot.vy *= damp; rot.vx *= damp;
          if (Math.abs(rot.vy) < 0.00004) rot.vy = 0;
          if (Math.abs(rot.vx) < 0.00004) rot.vx = 0;
        }
      }
    }

    function tick(ts) {
      if (!state.visible) { rafId = null; prevTs = 0; return; }
      const dt = prevTs ? Math.min(48, ts - prevTs) : 16.67;
      prevTs = ts;
      stepSimulation(dt);
      renderFrame();
      rafId = globalThis.requestAnimationFrame?.(tick) ?? null;
    }

    function ensureAnimationLoop() {
      if (!state.visible || !ctx || typeof globalThis.requestAnimationFrame !== 'function') return;
      if (rafId === null) {
        prevTs = 0;
        rafId = globalThis.requestAnimationFrame(tick);
      }
    }

    function stopAnimationLoop() {
      if (rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(rafId);
      }
      rafId = null;
      prevTs = 0;
    }

    async function loadSourcesForStar(m) {
      if (m.kind === 'manual' || m.kind === 'episode' || !core.readMemorySources) return;
      const existing = state.sourcesCache.get(m.key);
      if (existing?.loading || Array.isArray(existing?.items)) return;
      state.sourcesCache.set(m.key, { loading: true, items: null });
      renderDrawer();
      try {
        const res = await core.readMemorySources(m.kind, m.id);
        state.sourcesCache.set(m.key, { loading: false, items: Array.isArray(res?.sources) ? res.sources : [] });
      } catch {
        state.sourcesCache.set(m.key, { loading: false, items: [] });
      }
      if (state.selectedKey === m.key) renderDrawer();
    }

    function focusStar(m) {
      state.confirmDeleteKey = null;
      if (m.isMe) {
        if (state.selectedKey === 'me') {
          state.selectedKey = null;
          syncUI();
          return;
        }
        state.selectedKey = 'me';
        state.editing = false;
        rot.targetY = null; rot.targetX = null;
        launchMeOrbWave();
        syncUI();
        return;
      }
      state.selectedKey = m.key;
      state.editing = false;
      m.ripple = 0.01;
      launchSynapticWave(m.key);
      const targetY = Math.atan2(-m.dir.x, m.dir.z);
      rot.targetY = rot.y + wrapAngle(targetY - rot.y);
      rot.targetX = clamp(Math.atan2(m.dir.y, Math.hypot(m.dir.x, m.dir.z)) * 0.85, -0.82, 0.82);
      rot.vx = 0; rot.vy = 0;
      void loadSourcesForStar(m);
      syncUI();
    }

    async function loadTimelineHistory(q) {
      if (!core.searchMemoryHistory) return;
      state.timelineLoading = true;
      if (state.view === 'timeline') renderOverlay();
      try {
        const res = await core.searchMemoryHistory({ query: q, limit: 20 });
        state.timelineHits = Array.isArray(res?.hits) ? res.hits : [];
      } catch {
        state.timelineHits = [];
      } finally {
        state.timelineLoading = false;
        if (state.view === 'timeline') renderOverlay();
      }
    }

    // ==================== RIGHT FROSTED DRAWER ====================
    function renderDrawer() {
      if (state.view !== 'sphere' || !state.selectedKey) {
        drawer.classList.remove('is-open');
        return;
      }
      drawer.classList.add('is-open');
      drawer.replaceChildren();

      // Overview drawer for center "我" star
      if (state.selectedKey === 'me') {
        const head = el('div', 'ms-drawer-head');
        head.append(el('span', 'ms-drawer-domain', '织忆 · 全部记忆'));
        const closeB = el('button', 'ms-close-btn', '✕');
        closeB.type = 'button';
        closeB.addEventListener('click', () => { state.selectedKey = null; syncUI(); });
        head.append(closeB);

        const body = el('div', 'ms-drawer-body');
        const callName = core.resolveRememberedCallName?.() || '';
        const intro = el('div');
        intro.append(
          el('h3', 'ms-drawer-title', callName ? `我 · ${callName}` : '我'),
          el('p', 'ms-drawer-text', state.stars.length
            ? `相伴 ${Math.max(1, state.stats.companionDays || 1)} 天，已共同织入 ${state.stars.length} 条真实记忆。每一条各自独立，又彼此关联，汇聚成完整的记忆脉络。`
            : '这里还没有织入记忆。平时聊聊你的习惯、偏好与近况，或点右上角「+」记下第一条。'),
        );
        body.append(intro);

        const grid = el('div', 'ms-stats-grid');
        for (const [val, lbl] of [
          [state.stats.activeCount ?? state.stars.filter(x => !isBoundaryDim(x)).length, '活跃'],
          [state.stats.pinnedCount ?? state.stars.filter(x => x.pinned).length, '置顶'],
          [state.stats.dormantCount ?? state.stars.filter(x => isBoundaryDim(x)).length, '已淡化'],
        ]) {
          const box = el('div', 'ms-stat-box');
          box.append(el('div', 'ms-stat-num', String(val)), el('div', 'ms-stat-lbl', lbl));
          grid.append(box);
        }
        body.append(grid);

        const highlights = state.stars.filter(x => !x.secret && !x.muted).slice(0, 6);
        if (highlights.length) {
          const sec = el('div');
          sec.append(el('div', 'ms-section-label', '核心记忆脉络'));
          const stack = el('div');
          stack.style.display = 'flex';
          stack.style.flexDirection = 'column';
          stack.style.gap = '6px';
          for (const x of highlights) {
            const row = el('button', 'ms-jump-row');
            row.type = 'button';
            const tSpan = el('span', '', x.title);
            tSpan.style.overflow = 'hidden';
            tSpan.style.textOverflow = 'ellipsis';
            tSpan.style.whiteSpace = 'nowrap';
            const dSpan = el('span', '', formatShortTime(x.occurredAt || x.updatedAt));
            dSpan.style.color = 'var(--ms-ink-3)';
            dSpan.style.fontSize = '11px';
            dSpan.style.flex = 'none';
            row.append(tSpan, dSpan);
            row.addEventListener('click', () => focusStar(x));
            stack.append(row);
          }
          sec.append(stack);
          body.append(sec);
        }

        const foot = el('div', 'ms-drawer-foot');
        const replayB = el('button', 'ms-foot-btn is-active', '▶ 轨迹回放');
        replayB.type = 'button';
        replayB.disabled = state.stars.length < 2;
        replayB.addEventListener('click', () => startOrStopReplay());
        const profB = el('button', 'ms-foot-btn', '查看个人画像');
        profB.type = 'button';
        profB.addEventListener('click', () => { state.view = 'profile'; syncUI(); });
        foot.append(replayB, profB);

        drawer.append(head, body, foot);
        return;
      }

      const m = state.starMap.get(state.selectedKey);
      if (!m) { drawer.classList.remove('is-open'); return; }

      const dim = isBoundaryDim(m);
      const pct = Math.round(m.strength * 100);
      const rev = state.revealed.has(m.key);

      const head = el('div', 'ms-drawer-head');
      head.append(el('span', 'ms-drawer-domain', `${m.domain}${m.version > 1 ? ` · v${m.version}` : ''}`));
      const hActs = el('div', 'ms-drawer-head-actions');
      if (m.secret) {
        const secB = el('button', 'ms-text-btn is-accent', rev ? '隐藏' : '明文 30s');
        secB.type = 'button';
        secB.addEventListener('click', () => toggleSecretReveal(m.key));
        hActs.append(secB);
      }
      if (m.kind !== 'episode') {
        const editB = el('button', 'ms-text-btn', state.editing ? '取消' : '微调');
        editB.type = 'button';
        editB.addEventListener('click', () => { state.editing = !state.editing; renderDrawer(); });
        hActs.append(editB);
      }
      const closeB = el('button', 'ms-close-btn', '✕');
      closeB.type = 'button';
      closeB.addEventListener('click', () => { state.selectedKey = null; syncUI(); });
      hActs.append(closeB);
      head.append(hActs);

      const body = el('div', 'ms-drawer-body');

      // Title + content / inline edit
      const mainSec = el('div');
      mainSec.append(el('h3', 'ms-drawer-title', m.title));
      if (state.editing) {
        const ta = el('textarea', 'ms-drawer-textarea');
        ta.rows = 4;
        ta.value = m.text;
        const saveRow = el('div');
        saveRow.style.display = 'flex';
        saveRow.style.justifyContent = 'flex-end';
        saveRow.style.marginTop = '8px';
        const saveB = el('button', 'ms-foot-btn is-active', '保存修改');
        saveB.type = 'button';
        saveB.addEventListener('click', async () => {
          const val = ta.value.trim();
          if (!val) return;
          saveB.disabled = true;
          try {
            await core.patchMemoryItem?.(m.kind, m.id, { text: val });
            state.editing = false;
            ui.toast?.('已保存修改。');
            await callbacks.onRefreshAll?.();
          } catch (err) {
            ui.toast?.(core.memoryFailure?.(err) || '保存失败');
            saveB.disabled = false;
          }
        });
        saveRow.append(saveB);
        mainSec.append(ta, saveRow);
      } else {
        mainSec.append(el('p', 'ms-drawer-text', maskDisplay(m.text, m.key)));
      }
      mainSec.append(el('p', 'ms-drawer-note', m.agentNote));
      body.append(mainSec);

      // Retention meter
      const meter = el('div', 'ms-meter-box');
      const mRow1 = el('div', 'ms-meter-row');
      mRow1.append(
        el('span', '', '活跃度'),
        el('span', '', m.pinned ? '100% · 置顶保留' : (dim ? '已淡化' : `${pct}%`)),
      );
      mRow1.firstChild.style.color = 'var(--ms-ink-2)';
      mRow1.lastChild.style.color = 'var(--ms-ink-1)';
      mRow1.lastChild.style.fontVariantNumeric = 'tabular-nums';
      const track = el('div', 'ms-meter-track');
      const fill = el('div', 'ms-meter-fill');
      fill.style.width = `${m.pinned ? 100 : pct}%`;
      track.append(fill);
      const mRow2 = el('div', 'ms-meter-row');
      mRow2.style.fontSize = '11px';
      mRow2.style.color = 'var(--ms-ink-3)';
      mRow2.append(el('span', '', `已提及 ${m.recallCount} 次`));
      if (m.kind !== 'episode') {
        const wakeB = el('button', 'ms-text-btn is-accent', '重新激活');
        wakeB.type = 'button';
        wakeB.addEventListener('click', async () => {
          wakeB.disabled = true;
          try {
            await core.activateMemoryItem?.(m.kind, m.id);
            m.ripple = 0.01;
            ui.toast?.('已重新激活这条记忆。');
            await callbacks.onRefreshAll?.();
          } catch (err) {
            ui.toast?.(core.memoryFailure?.(err) || '操作失败');
            wakeB.disabled = false;
          }
        });
        mRow2.append(wakeB);
      }
      meter.append(mRow1, track, mRow2);
      body.append(meter);

      // 来龙去脉 Provenance Spine
      const provSec = el('div');
      provSec.append(el('div', 'ms-section-label', '来龙去脉'));
      const spine = el('div', 'ms-spine');

      const srcState = state.sourcesCache.get(m.key);
      const sessionId = m.sourceConversationIds[0] || m.source?.sessionId || null;

      const originCard = el('div', 'ms-spine-card');
      originCard.append(el('span', 'ms-spine-dot'));
      const oMeta = el('div', 'ms-spine-meta');
      const originTime = formatShortTime(m.source?.capturedAt || m.occurredAt || m.createdAt) || '较早';
      oMeta.append(el('span', '', `起源 · ${channelLabel(m.source)} · ${originTime}`));
      if (sessionId) {
        const jumpB = el('button', 'ms-text-btn is-accent', '原对话 ↗');
        jumpB.type = 'button';
        jumpB.addEventListener('click', async () => {
          ui.hideSettingsDialog?.();
          try { await core.selectSession?.(sessionId); } catch (e) { ui.toast?.(core.failureMessage?.(e) || '无法打开对话'); }
        });
        oMeta.append(jumpB);
      }
      originCard.append(oMeta);

      let quoteText = m.userQuote || '';
      if (!quoteText && Array.isArray(srcState?.items) && srcState.items.length) {
        const firstSrc = srcState.items[0];
        quoteText = firstSrc.rawContent || firstSrc.summary || '';
      }
      if (srcState?.loading) {
        originCard.append(el('p', 'ms-spine-quote', '正在读取来源原话…'));
      } else if (quoteText) {
        originCard.append(el('p', 'ms-spine-quote', `「${maskDisplay(quoteText.slice(0, 180), m.key)}」`));
      } else {
        originCard.append(el('p', 'ms-spine-quote', m.kind === 'manual' ? '由你手动记下并保存到长期记忆。' : '记录自历史对话上下文。'));
      }
      spine.append(originCard);

      // Revisions with one-click rollback
      for (const r of [...m.revisions].reverse()) {
        const rCard = el('div', 'ms-spine-card');
        rCard.append(el('span', 'ms-spine-dot is-muted'));
        const rMeta = el('div', 'ms-spine-meta');
        rMeta.append(el('span', '', `曾记录 · v${r.version} · ${formatShortTime(r.updatedAt)}`));
        if (m.kind === 'manual' && core.restoreMemoryRevision) {
          const rbBtn = el('button', 'ms-text-btn is-accent', '回滚');
          rbBtn.type = 'button';
          rbBtn.addEventListener('click', async () => {
            rbBtn.disabled = true;
            try {
              await core.restoreMemoryRevision(m.id, r.version);
              ui.toast?.(`已回滚至 v${r.version}。`);
              await callbacks.onRefreshAll?.();
            } catch (e) {
              ui.toast?.(core.memoryFailure?.(e) || '回滚失败');
              rbBtn.disabled = false;
            }
          });
          rMeta.append(rbBtn);
        }
        rCard.append(rMeta, el('p', 'ms-spine-quote', maskDisplay(r.text, m.key)));
        spine.append(rCard);
      }
      provSec.append(spine);
      body.append(provSec);

      // 顺着脉络继续看
      const linkedStars = getLinkedKeys(m.key, null, 6).map(k => state.starMap.get(k)).filter(Boolean);
      if (linkedStars.length) {
        const lSec = el('div');
        lSec.append(el('div', 'ms-section-label', '顺着脉络继续看'));
        const chips = el('div', 'ms-link-chips');
        for (const x of linkedStars) {
          const cb = el('button', 'ms-chip-btn', x.title);
          cb.type = 'button';
          cb.addEventListener('click', () => focusStar(x));
          chips.append(cb);
        }
        lSec.append(chips);
        body.append(lSec);
      }

      // Footer actions
      const foot = el('div', 'ms-drawer-foot');
      if (m.kind !== 'episode') {
        const pinB = el('button', `ms-foot-btn${m.pinned ? ' is-active' : ''}`, m.pinned ? '已置顶保留' : '置顶保留');
        pinB.type = 'button';
        pinB.addEventListener('click', async () => {
          pinB.disabled = true;
          try {
            await core.patchMemoryItem?.(m.kind, m.id, { pinned: !m.pinned });
            ui.toast?.(!m.pinned ? '已置顶保留。' : '已取消置顶。');
            await callbacks.onRefreshAll?.();
          } catch (e) {
            ui.toast?.(core.memoryFailure?.(e) || '操作失败');
            pinB.disabled = false;
          }
        });
        foot.append(pinB);
      } else {
        foot.append(el('span', 'ms-drawer-domain', '对话时间线'));
      }

      const confirming = state.confirmDeleteKey === m.key;
      const delB = el('button', 'ms-foot-btn is-danger', confirming ? '确认忘掉' : '忘掉');
      delB.type = 'button';
      delB.addEventListener('click', async () => {
        if (m.kind !== 'manual' && m.kind !== 'episode') {
          // Use verified formal delete preview dialog for world items
          callbacks.onOpenLegacyDetail?.(m.kind, m.id, 'delete');
          return;
        }
        if (!confirming) {
          state.confirmDeleteKey = m.key;
          renderDrawer();
          return;
        }
        delB.disabled = true;
        try {
          if (m.kind === 'manual') await core.deleteManualMemory?.(m.id);
          else if (m.kind === 'episode') await core.deleteEpisodeMemory?.(m.id);
          state.selectedKey = null;
          state.confirmDeleteKey = null;
          ui.toast?.('已忘掉这条记忆（原聊天已保留）。');
          await callbacks.onRefreshAll?.();
        } catch (e) {
          ui.toast?.(core.memoryFailure?.(e) || '删除失败');
          delB.disabled = false;
        }
      });
      foot.append(delB);

      drawer.append(head, body, foot);
    }

    // ==================== SECONDARY FROSTED OVERLAYS ====================
    function renderOverlay() {
      if (state.view === 'sphere') {
        overlay.hidden = true;
        return;
      }
      overlay.hidden = false;
      overlayInner.replaceChildren();

      if (state.view === 'profile') {
        renderProfileView();
      } else if (state.view === 'timeline') {
        renderTimelineView();
      } else {
        renderAutoView();
      }
    }

    function renderProfileView() {
      const card = el('section', 'ms-card ms-drawer-glass');
      const head = el('div', 'ms-card-head');
      const callName = core.resolveRememberedCallName?.() || '';
      const titleWrap = el('div');
      titleWrap.append(
        el('h2', 'ms-card-title', callName ? `${callName}的画像` : '个人画像'),
        el('p', 'ms-card-sub', '空闲时段自主提炼 · 凭据与低置信碎片自动隔离'),
      );
      const actWrap = el('div', 'ms-drawer-head-actions');
      const refB = el('button', 'ms-text-btn is-accent', '重新提炼');
      refB.type = 'button';
      refB.addEventListener('click', async () => {
        refB.disabled = true;
        refB.textContent = '提炼中…';
        try {
          await core.refreshMemoryPortrait?.();
          state.portrait = core.memory.portrait;
          ui.toast?.('个人画像已更新。');
          renderOverlay();
        } catch { refB.disabled = false; refB.textContent = '重新提炼'; }
      });
      const editB = el('button', 'ms-text-btn', state.editingPortrait ? '取消' : '微调');
      editB.type = 'button';
      editB.addEventListener('click', () => { state.editingPortrait = !state.editingPortrait; renderOverlay(); });
      actWrap.append(refB, editB);
      head.append(titleWrap, actWrap);
      card.append(head);

      const bullets = Array.isArray(state.portrait?.bullets) ? state.portrait.bullets : [];
      if (state.editingPortrait) {
        const ta = el('textarea', 'ms-drawer-textarea');
        ta.rows = 5;
        ta.value = bullets.join('\n');
        ta.placeholder = '每行一条个人画像要点…';
        const saveRow = el('div');
        saveRow.style.display = 'flex';
        saveRow.style.justifyContent = 'flex-end';
        const saveB = el('button', 'ms-foot-btn is-active', '保存画像');
        saveB.type = 'button';
        saveB.addEventListener('click', async () => {
          const next = ta.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          saveB.disabled = true;
          try {
            await core.saveMemoryPortrait?.(next);
            state.portrait = core.memory.portrait;
            state.editingPortrait = false;
            ui.toast?.('个人画像已保存。');
            renderOverlay();
          } catch { saveB.disabled = false; }
        });
        saveRow.append(saveB);
        card.append(ta, saveRow);
      } else if (bullets.length) {
        const ul = el('ul', 'ms-profile-bullets');
        for (const b of bullets) {
          const li = el('li', 'ms-profile-bullet');
          li.append(el('span', 'ms-bullet-dot'), el('span', '', maskDisplay(b, null)));
          ul.append(li);
        }
        card.append(ul);
      } else {
        card.append(el('p', 'ms-card-sub', '聊一聊你的偏好与习惯，或点右上角「+」添加核心记忆，画像会自动生成。'));
      }

      const profileItems = state.stars.filter(m => m.layer === 'profile' && !m.secret && !isBoundaryDim(m)).slice(0, 12);
      if (profileItems.length) {
        const grid = el('div', 'ms-profile-grid');
        for (const m of profileItems) {
          const btn = el('button', 'ms-mini-card');
          btn.type = 'button';
          const mh = el('div', 'ms-mini-head');
          mh.append(el('span', 'ms-mini-title', m.title), el('span', 'ms-mini-meta', m.pinned ? '置顶' : `${Math.round(m.strength * 100)}%`));
          btn.append(mh, el('p', 'ms-mini-body', maskDisplay(m.text, null)));
          btn.addEventListener('click', () => { state.view = 'sphere'; focusStar(m); });
          grid.append(btn);
        }
        card.append(grid);
      }
      overlayInner.append(card);

      // Dedicated secret isolation card
      const secrets = state.stars.filter(m => m.secret);
      if (secrets.length) {
        const secCard = el('section', 'ms-card ms-drawer-glass');
        secCard.append(el('h3', 'ms-card-title', '敏感凭据隔离区（不进画像摘要）'));
        for (const m of secrets) {
          const row = el('div', 'ms-secret-row');
          const left = el('div', 'ms-list-row-main');
          left.append(el('div', 'ms-list-row-title', m.title));
          const val = el('div', 'ms-list-row-sub', maskDisplay(m.text, m.key));
          val.style.fontFamily = 'ui-monospace, Consolas, monospace';
          val.style.color = 'var(--ms-ink-2)';
          left.append(val);
          const btn = el('button', 'ms-text-btn is-accent', state.revealed.has(m.key) ? '隐藏' : '明文 30s');
          btn.type = 'button';
          btn.addEventListener('click', () => toggleSecretReveal(m.key));
          row.append(left, btn);
          secCard.append(row);
        }
        overlayInner.append(secCard);
      }
    }

    function renderTimelineView() {
      const card = el('section', 'ms-card ms-drawer-glass');
      const head = el('div', 'ms-card-head');
      const tw = el('div');
      tw.append(
        el('h2', 'ms-card-title', '对话时间线'),
        el('p', 'ms-card-sub', '回答「我之前说过什么」· 按时间回溯历史讨论'),
      );
      head.append(tw);
      card.append(head);

      const searchForm = el('form', 'ms-timeline-search');
      const input = el('input', 'ms-timeline-input');
      input.type = 'search';
      input.value = state.timelineQuery;
      input.placeholder = '搜索我之前说过什么…';
      const btn = el('button', 'ms-search-submit', '查找');
      btn.type = 'submit';
      searchForm.append(input, btn);
      searchForm.addEventListener('submit', e => {
        e.preventDefault();
        state.timelineQuery = input.value.trim();
        void loadTimelineHistory(state.timelineQuery);
      });
      card.append(searchForm);

      const localEps = (state.episodes.length ? state.episodes : state.stars.filter(m => m.layer === 'episode')).slice(0, 30);
      const rows = Array.isArray(state.timelineHits) && state.timelineHits.length > 0
        ? state.timelineHits
        : localEps.map(ep => ({
          id: ep.id, key: `${ep.kind || 'episode'}:${ep.id}`,
          topic: ep.topic || ep.source?.sessionTitle || ep.title || '对话记录',
          occurredAt: ep.occurredAt || ep.updatedAt,
          quote: ep.userQuote || ep.text,
          assistantOutcome: ep.assistantOutcome || '',
          sessionId: ep.sourceConversationIds?.[0] || ep.source?.sessionId || '',
          channel: channelLabel(ep.source),
        }));

      if (state.timelineLoading) {
        card.append(el('p', 'ms-card-sub', '正在检索对话时间线…'));
      } else if (!rows.length) {
        card.append(el('p', 'ms-card-sub', state.timelineQuery ? '没有找到相关的过往记录。' : '还没有沉淀的对话时间线记录。'));
      } else {
        const spine = el('div', 'ms-spine');
        for (const r of rows) {
          const item = el('div', 'ms-spine-card');
          item.style.cursor = 'pointer';
          item.append(el('span', 'ms-spine-dot'));
          const meta = el('div', 'ms-spine-meta');
          meta.append(
            el('span', '', `${formatShortTime(r.occurredAt) || '近期'} · ${r.topic || '对话记录'}`),
            el('span', '', r.channel || '对话'),
          );
          item.append(meta);
          if (r.quote || r.summary) {
            item.append(el('p', 'ms-spine-quote', `「${maskDisplay(r.quote || r.summary, null)}」`));
          }
          if (r.assistantOutcome) {
            const out = el('p', 'ms-drawer-note', maskDisplay(r.assistantOutcome, null));
            item.append(out);
          }
          item.addEventListener('click', () => {
            const matchStar = r.key ? state.starMap.get(r.key) : state.starMap.get(`episode:${r.id}`);
            if (matchStar) { state.view = 'sphere'; focusStar(matchStar); }
            else if (r.sessionId) { ui.hideSettingsDialog?.(); void core.selectSession?.(r.sessionId); }
          });
          spine.append(item);
        }
        card.append(spine);
      }
      overlayInner.append(card);
    }

    function buildSwitchControl(checked, onToggle, ariaLabel) {
      const btn = el('button', `ms-switch${checked ? ' is-on' : ''}`);
      btn.type = 'button';
      btn.setAttribute('role', 'switch');
      btn.setAttribute('aria-checked', String(checked));
      if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
      btn.append(el('span', 'ms-switch-thumb'));
      btn.addEventListener('click', () => onToggle(!checked));
      return btn;
    }

    function renderAutoView() {
      const cons = state.consolidation || {
        config: { enabled: true, windowMode: 'idle_30m', autoPolish: true, autoMerge: true, autoCleanNoise: true, archiveOnly: true },
        logs: [],
      };
      const cfg = cons.config || {};
      const enabled = cfg.enabled !== false;

      // 1. Idle Consolidation & Forgetting Settings Card (clean switches + segmented window pills, zero native <select> bugs!)
      const card = el('section', 'ms-card ms-drawer-glass');
      const head = el('div', 'ms-card-head');
      const tw = el('div');
      tw.append(
        el('h2', 'ms-card-title', '空闲时段自主整理与遗忘'),
        el('p', 'ms-card-sub', '仅在无活跃对话时静默润色、去重与自然淡化，不打扰当前使用'),
      );
      const masterWrap = el('div', 'ms-master-toggle');
      masterWrap.append(
        el('span', 'ms-master-label', enabled ? '已开启' : '已暂停'),
        buildSwitchControl(enabled, async next => {
          try {
            state.consolidation = await core.updateMemoryConsolidation?.({ enabled: next });
            renderOverlay();
          } catch (e) { ui.toast?.(core.memoryFailure?.(e) || '保存失败'); }
        }, '启用空闲自主整理'),
      );
      head.append(tw, masterWrap);
      card.append(head);

      // Execution window segmented cards (replaces buggy Windows native <select>)
      const winSection = el('div', 'ms-cfg-section');
      winSection.append(el('div', 'ms-section-label', '执行窗口'));
      const winPills = el('div', 'ms-win-pills');
      const curWin = cfg.windowMode || 'idle_30m';
      for (const [val, title, sub] of [
        ['idle_30m', '全天空闲满 30 分钟', '无活跃对话即静默整理'],
        ['night_02_05', '凌晨 02:00 – 05:00', '深夜无人打扰时运行'],
        ['night_23_06', '夜间 23:30 – 06:00', '夜间宽窗口自动执行'],
      ]) {
        const pill = el('button', `ms-win-pill${curWin === val ? ' is-active' : ''}`);
        pill.type = 'button';
        pill.append(el('span', 'ms-win-pill-title', title), el('span', 'ms-win-pill-sub', sub));
        pill.addEventListener('click', async () => {
          if (curWin === val) return;
          try {
            state.consolidation = await core.updateMemoryConsolidation?.({ windowMode: val });
            renderOverlay();
          } catch (e) { ui.toast?.(core.memoryFailure?.(e) || '保存失败'); }
        });
        winPills.append(pill);
      }
      winSection.append(winPills);
      card.append(winSection);

      // Autonomous permissions clean switch list
      const permSection = el('div', 'ms-cfg-section');
      permSection.append(el('div', 'ms-section-label', '整理与遗忘规则'));
      const permList = el('div', 'ms-setting-rows');
      for (const [key, title, desc] of [
        ['autoPolish', '自动润色口语表达', '把零散口语整理为简洁可读的事实，保留修订历史可回退'],
        ['autoMerge', '同主题去重合并', '仅合并高度重复的同主题条目，不误删独立记忆或敏感凭据'],
        ['autoCleanNoise', '自动清理碎片与临时状态', '移除无长期价值的口语插话、孤立链接与过期对话碎片'],
        ['archiveOnly', '淡忘仅休眠归档', '长期未提及的记忆移至边界淡化休眠，不物理删除、随时可恢复'],
      ]) {
        const row = el('div', 'ms-setting-row');
        const info = el('div', 'ms-setting-info');
        info.append(el('div', 'ms-setting-title', title), el('div', 'ms-setting-desc', desc));
        const val = cfg[key] !== false;
        row.append(info, buildSwitchControl(val, async next => {
          try {
            state.consolidation = await core.updateMemoryConsolidation?.({ [key]: next });
            renderOverlay();
          } catch (e) { ui.toast?.(core.memoryFailure?.(e) || '保存失败'); }
        }, title));
        permList.append(row);
      }
      permSection.append(permList);
      card.append(permSection);

      // Recent logs + run now button
      const logHead = el('div', 'ms-meter-row');
      logHead.append(el('span', 'ms-section-label', '最近整理报告'));
      logHead.firstChild.style.marginBottom = '0';
      const runBtn = el('button', 'ms-search-submit', state.consolidatingNow ? '正在整理…' : '立即整理一次');
      runBtn.type = 'button';
      runBtn.disabled = state.consolidatingNow;
      runBtn.addEventListener('click', async () => {
        state.consolidatingNow = true;
        renderOverlay();
        try {
          const res = await core.runMemoryConsolidation?.();
          if (res?.consolidation) state.consolidation = res.consolidation;
          ui.toast?.(res?.report?.summary || '记忆整理已完成。');
          await callbacks.onRefreshAll?.();
        } catch (e) {
          ui.toast?.(core.memoryFailure?.(e) || '整理失败');
        } finally {
          state.consolidatingNow = false;
          renderOverlay();
        }
      });
      logHead.append(runBtn);
      card.append(logHead);

      const logs = Array.isArray(cons.logs) ? [...cons.logs].reverse().slice(0, 6) : [];
      if (!logs.length) {
        card.append(el('p', 'ms-card-sub', '还没有整理记录，空闲时段会自动执行，也可以点右侧立即整理一次。'));
      } else {
        for (const l of logs) {
          const row = el('div', 'ms-list-row');
          row.append(
            el('span', 'ms-list-row-title', l.summary),
            el('span', 'ms-mini-meta', formatShortTime(l.at)),
          );
          card.append(row);
        }
      }

      // Faded / dormant memories with one-click recovery
      const dims = state.stars.filter(m => isBoundaryDim(m));
      if (dims.length) {
        const dimWrap = el('div');
        dimWrap.style.paddingTop = '10px';
        dimWrap.style.borderTop = '1px solid var(--ms-hairline)';
        dimWrap.style.display = 'flex';
        dimWrap.style.flexDirection = 'column';
        dimWrap.style.gap = '8px';
        dimWrap.append(el('div', 'ms-section-label', `已淡化记忆（${dims.length} 条 · 可随时恢复）`));
        for (const m of dims.slice(0, 10)) {
          const row = el('div', 'ms-list-row');
          const main = el('div', 'ms-list-row-main');
          main.append(el('div', 'ms-list-row-title', m.title), el('div', 'ms-list-row-sub', maskDisplay(m.text, null)));
          const wake = el('button', 'ms-text-btn is-accent', '恢复');
          wake.type = 'button';
          wake.addEventListener('click', async () => {
            wake.disabled = true;
            try {
              await core.activateMemoryItem?.(m.kind, m.id);
              ui.toast?.('已恢复到活跃记忆。');
              await callbacks.onRefreshAll?.();
            } catch (e) { ui.toast?.(core.memoryFailure?.(e) || '恢复失败'); wake.disabled = false; }
          });
          row.append(main, wake);
          dimWrap.append(row);
        }
        card.append(dimWrap);
      }
      overlayInner.append(card);

      // 2. Readable Diagnostics Card (if any)
      const diags = Array.isArray(state.status?.diagnostics) ? state.status.diagnostics : [];
      if (diags.length) {
        const dCard = el('section', 'ms-card ms-drawer-glass');
        dCard.append(el('h3', 'ms-card-title', `状态诊断（${diags.length} 项需留意）`));
        for (const diag of diags) {
          const row = el('div', 'ms-list-row');
          const main = el('div', 'ms-list-row-main');
          const badge = el('span', `ms-badge ${diag.level === 'unavailable' || diag.level === 'blocked' ? 'is-danger' : 'is-warn'}`, diag.capability || '记忆能力');
          main.append(badge, el('div', 'ms-list-row-title', diag.reasonText || ''), el('div', 'ms-list-row-sub', diag.recoveryText || ''));
          row.append(main);
          if (diag.recoveryAction && diag.recoveryLabel) {
            const act = el('button', 'ms-foot-btn is-active', diag.recoveryLabel);
            act.type = 'button';
            act.addEventListener('click', () => callbacks.onRunDiagnostic?.(diag.recoveryAction, act));
            row.append(act);
          }
          dCard.append(row);
        }
        overlayInner.append(dCard);
      }

      // 3. Batch Cleanup Queue Card (folded cleanly here — compact badges + readable masked previews, NEVER raw IDs!)
      const qItems = Array.isArray(state.cleanupQueue?.items) ? state.cleanupQueue.items : [];
      const qSum = state.cleanupQueue?.summary || {};
      if (qItems.length) {
        const qCard = el('section', 'ms-card ms-drawer-glass');
        const qHead = el('div', 'ms-card-head');
        const qt = el('div');
        qt.append(
          el('h3', 'ms-card-title', '批量清理队列'),
          el('p', 'ms-card-sub', `待确认 ${qSum.awaitingApproval || 0} · 处理中 ${(qSum.queued || 0) + (qSum.running || 0)} · 已完成 ${qSum.succeeded || 0}`),
        );
        const qActs = el('div', 'ms-drawer-head-actions');
        if (qSum.awaitingApproval > 0) {
          const ab = el('button', 'ms-foot-btn is-active', `批准清理 (${qSum.awaitingApproval})`);
          ab.type = 'button';
          ab.addEventListener('click', async () => {
            await core.approveCleanupQueue?.();
            await callbacks.onRefreshAll?.();
          });
          qActs.append(ab);
        }
        if ((qSum.failedRetryable || 0) + (qSum.failedTerminal || 0) > 0) {
          const rb = el('button', 'ms-foot-btn', '重试失败项');
          rb.type = 'button';
          rb.addEventListener('click', async () => {
            await core.retryCleanupQueue?.();
            await callbacks.onRefreshAll?.();
          });
          qActs.append(rb);
        }
        if (qSum.succeeded > 0) {
          const cb = el('button', 'ms-text-btn', '清空已完成');
          cb.type = 'button';
          cb.addEventListener('click', async () => {
            await core.clearCompletedCleanupQueue?.();
            await callbacks.onRefreshAll?.();
          });
          qActs.append(cb);
        }
        qHead.append(qt, qActs);
        qCard.append(qHead);

        const labelMap = {
          queued: ['排队中', 'is-accent'],
          running: ['清理中', 'is-accent'],
          awaiting_approval: ['待确认', 'is-warn'],
          failed_retryable: ['自动重试中', 'is-warn'],
          failed_terminal: ['需核对', 'is-danger'],
          succeeded: ['已清理', 'is-ok'],
        };
        for (const row of qItems.slice(0, 12)) {
          const li = el('div', 'ms-list-row');
          const main = el('div', 'ms-list-row-main');
          const [lbl, cls] = labelMap[row.status] || [row.status, ''];
          const readable = row.textPreview ? maskDisplay(row.textPreview, null) : '已清理的记忆条目';
          main.append(el('span', `ms-badge ${cls}`, lbl), el('div', 'ms-list-row-title', readable));
          if (row.lastErrorMessage) main.append(el('div', 'ms-list-row-sub', row.lastErrorMessage));
          const rm = el('button', 'ms-text-btn', '移除');
          rm.type = 'button';
          rm.disabled = row.status === 'running';
          rm.addEventListener('click', async () => {
            await core.removeCleanupQueueItems?.([row.id]);
            await callbacks.onRefreshAll?.();
          });
          li.append(main, rm);
          qCard.append(li);
        }
        overlayInner.append(qCard);
      }

      // 4. Clean 2x3 Data & Migration Tools Grid
      const toolsCard = el('section', 'ms-card ms-drawer-glass');
      const toolsHead = el('div', 'ms-card-head');
      const tt = el('div');
      tt.append(
        el('h3', 'ms-card-title', '数据与工具'),
        el('p', 'ms-card-sub', '扫描历史碎片、导入外部对话记录或导出本地备份'),
      );
      toolsHead.append(tt);
      const toolsGrid = el('div', 'ms-tools-grid');
      for (const [label, desc, fn] of [
        ['扫描碎片', '识别并清理低质口语条目', () => callbacks.onOpenSmartClean?.()],
        ['整理过去对话', '从旧对话补提长期记忆', () => callbacks.onOpenTools?.('backfill')],
        ['导入历史对话', '迁移其他助手的聊天记录', () => callbacks.onOpenTools?.('import')],
        ['导出 Markdown', '保存可读文档便于查看', () => callbacks.onExport?.('markdown')],
        ['导出 JSON', '完整结构化数据备份', () => callbacks.onExport?.('json')],
        ['列表批量管理', '切换到传统表格勾选操作', () => callbacks.onToggleLegacyList?.(true)],
      ]) {
        const b = el('button', 'ms-tool-tile');
        b.type = 'button';
        b.append(el('span', 'ms-tool-title', label), el('span', 'ms-tool-desc', desc));
        b.addEventListener('click', fn);
        toolsGrid.append(b);
      }
      toolsCard.append(toolsHead, toolsGrid);
      overlayInner.append(toolsCard);
    }

    function updateTopTelemetry() {
      const total = state.growPlaying ? state.replayCount : state.stars.length;
      const revealedSubset = state.growPlaying ? state.chronoStars.slice(0, state.replayCount) : null;
      const activeN = revealedSubset
        ? revealedSubset.filter(x => !isBoundaryDim(x)).length
        : (state.stats.activeCount ?? state.stars.filter(x => !isBoundaryDim(x)).length);
      const days = state.stats.companionDays || (total > 0 ? 1 : 0);
      topMeta.textContent = total > 0
        ? (state.growPlaying
          ? `已织入 ${total} / ${state.stars.length} 条记忆 · 轨迹回放中`
          : `已织入 ${total} 条记忆 · 相伴 ${days} 天 · ${activeN} 条活跃`)
        : '还没有织入记忆';
      emptyHint.hidden = state.view !== 'sphere' || state.stars.length > 0;
      replayBtn.hidden = state.stars.length < 2;
      replaySep.hidden = state.stars.length < 2;
      replayBtn.textContent = state.growPlaying ? '❚❚ 暂停' : '▶ 轨迹回放';

      // Compact issue pill ONLY if there is an active degraded/blocked/approval issue
      const diags = Array.isArray(state.status?.diagnostics) ? state.status.diagnostics : [];
      const awaiting = state.cleanupQueue?.summary?.awaitingApproval || 0;
      if (state.status?.state === 'disabled' || state.status?.state === 'unavailable') {
        issuePill.hidden = false;
        issuePill.dataset.tone = 'danger';
        issuePill.querySelector('.ms-issue-text').textContent = state.status.state === 'disabled' ? '记忆未启用' : '记忆暂不可用';
      } else if (awaiting > 0) {
        issuePill.hidden = false;
        issuePill.dataset.tone = 'warn';
        issuePill.querySelector('.ms-issue-text').textContent = `${awaiting} 条待确认`;
      } else if (diags.length > 0) {
        issuePill.hidden = false;
        issuePill.dataset.tone = 'warn';
        issuePill.querySelector('.ms-issue-text').textContent = `${diags.length} 项需留意`;
      } else {
        issuePill.hidden = true;
      }
    }

    function syncBodyFullscreen() {
      const body = globalThis.document?.body;
      if (!body?.classList) return;
      if (state.visible) {
        body.classList.add('memory-fullscreen-active');
        body.dataset.memoryLook = state.look;
      } else {
        body.classList.remove('memory-fullscreen-active');
        delete body.dataset.memoryLook;
      }
    }

    function syncUI() {
      stage.dataset.look = state.look;
      stage.dataset.view = state.view;
      lookPorcelainBtn.classList.toggle('is-active', state.look === 'porcelain');
      lookCosmosBtn.classList.toggle('is-active', state.look === 'cosmos');
      for (const [id, btn] of navButtons) {
        btn.classList.toggle('is-active', id === state.view);
      }
      bottomHud.hidden = state.view !== 'sphere';
      syncBodyFullscreen();
      updateTopTelemetry();
      renderDrawer();
      renderOverlay();
    }

    function startOrStopReplay() {
      if (state.growPlaying) {
        state.growPlaying = false;
        state.replayCount = state.stars.length;
        state.stars.forEach(s => { s.appear = 1; });
        replayWhisper.classList.remove('is-visible');
        updateTopTelemetry();
        return;
      }
      if (state.stars.length < 2) return;
      state.selectedKey = null;
      birthWefts.length = 0;
      state.replayCount = 1;
      state.growFloat = 1;
      const firstKey = state.chronoStars[0]?.key;
      state.stars.forEach(s => { s.appear = s.key === firstKey ? 1 : 0; });
      state.growPlaying = true;
      syncUI();
    }

    // ==================== CONTROLS & CANVAS POINTER EVENTS ====================
    backBtn.addEventListener('click', () => {
      state.selectedKey = null;
      state.view = 'sphere';
      callbacks.onBack?.();
    });
    titleBtn.addEventListener('click', () => { state.view = 'sphere'; state.selectedKey = null; syncUI(); });
    issuePill.addEventListener('click', () => { state.view = 'auto'; syncUI(); });
    lookPorcelainBtn.addEventListener('click', () => {
      state.userPinnedLook = true;
      state.look = 'porcelain';
      syncUI();
    });
    lookCosmosBtn.addEventListener('click', () => {
      state.userPinnedLook = true;
      state.look = 'cosmos';
      syncUI();
    });
    globalThis.addEventListener?.('keydown', e => {
      if (!state.visible || e.key !== 'Escape') return;
      if (globalThis.document?.querySelector?.('dialog[open]')) return;
      if (state.searchOpen || globalThis.document?.activeElement === searchInput) {
        searchInput.value = '';
        state.search = '';
        state.searchOpen = false;
        searchBox.classList.remove('is-open');
        searchInput.blur?.();
        return;
      }
      if (state.selectedKey) { state.selectedKey = null; syncUI(); return; }
      if (state.view !== 'sphere') { state.view = 'sphere'; syncUI(); return; }
      callbacks.onBack?.();
    });
    addBtn.addEventListener('click', () => callbacks.onAddMemory?.());
    moreBtn.addEventListener('click', () => callbacks.onOpenMoreMenu?.(moreBtn));
    searchBtn.addEventListener('click', () => {
      state.searchOpen = !state.searchOpen;
      searchBox.classList.toggle('is-open', state.searchOpen);
      if (state.searchOpen) searchInput.focus?.();
      else { searchInput.value = ''; state.search = ''; }
    });
    searchInput.addEventListener('input', () => { state.search = searchInput.value; });
    replayBtn.addEventListener('click', startOrStopReplay);
    zoomInBtn.addEventListener('click', () => { targetZoom = clamp(targetZoom * 1.24, 0.62, 2.35); });
    zoomOutBtn.addEventListener('click', () => { targetZoom = clamp(targetZoom / 1.24, 0.62, 2.35); });
    zoomResetBtn.addEventListener('click', () => { targetZoom = 1; rot.targetX = 0.16; rot.targetY = rot.y; });

    canvas.addEventListener('pointerdown', e => {
      if (state.view !== 'sphere') return;
      const rect = canvas.getBoundingClientRect?.() || { left: 0, top: 0 };
      pointerPos = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      lastPt = { x: e.clientX, y: e.clientY };
      didDrag = false; dragging = true;
      rot.targetY = null; rot.targetX = null; rot.vx = 0; rot.vy = 0;
      canvas.setPointerCapture?.(e.pointerId);
    });
    canvas.addEventListener('pointermove', e => {
      const rect = canvas.getBoundingClientRect?.() || { left: 0, top: 0 };
      pointerPos = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      if (!dragging || !lastPt) return;
      const dx = e.clientX - lastPt.x;
      const dy = e.clientY - lastPt.y;
      if (Math.hypot(dx, dy) > 3) didDrag = true;
      const sens = 0.0046 / Math.pow(scaleZoom, 0.45);
      rot.vy = clamp(dx * sens, -0.055, 0.055);
      rot.vx = clamp(-dy * sens, -0.045, 0.045); // Drag down = moves down, drag up = moves up
      rot.y += rot.vy;
      rot.x = clamp(rot.x + rot.vx, -1.05, 1.05);
      lastPt = { x: e.clientX, y: e.clientY };
    });
    canvas.addEventListener('pointerup', e => {
      const wasDrag = didDrag;
      dragging = false; lastPt = null;
      if (wasDrag || state.view !== 'sphere') return;
      const rect = canvas.getBoundingClientRect?.() || { left: 0, top: 0 };
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      let hit = null, best = 26;
      for (const hItem of projectedStars) {
        if (hItem.z < -0.55) continue;
        const d = Math.hypot(px - hItem.sx, py - hItem.sy);
        if (d < best) { best = d; hit = hItem; }
      }
      if (hit) focusStar(hit.m);
      else if (state.selectedKey) { state.selectedKey = null; syncUI(); }
    });
    canvas.addEventListener('dblclick', () => {
      if (state.view !== 'sphere') return;
      targetZoom = 1; state.selectedKey = null; rot.targetY = null; rot.targetX = null; syncUI();
    });
    canvas.addEventListener('pointerleave', () => { pointerPos = { x: -9999, y: -9999 }; state.hoveredKey = null; });
    canvas.addEventListener('wheel', e => {
      if (state.view !== 'sphere') return;
      e.preventDefault();
      const normDelta = clamp(e.deltaY, -120, 120);
      targetZoom = clamp(targetZoom * Math.exp(-normDelta * 0.00145), 0.62, 2.35);
    }, { passive: false });

    syncUI();

    return {
      element: stage,
      setVisible(visible) {
        const next = Boolean(visible);
        if (state.visible === next) return;
        state.visible = next;
        syncBodyFullscreen();
        if (next) {
          if (!state.userPinnedLook) state.look = detectAppLook();
          syncUI();
          ensureAnimationLoop();
        } else {
          stopAnimationLoop();
        }
      },
      setData({ items, episodes, stats, portrait, consolidation, cleanupQueue, status } = {}) {
        if (Array.isArray(episodes)) state.episodes = episodes;
        if (Array.isArray(items)) buildStarsFromItems(items);
        if (stats) state.stats = stats;
        else if (Array.isArray(items)) {
          state.stats = {
            totalCount: state.stars.length,
            activeCount: state.stars.filter(s => !isBoundaryDim(s)).length,
            dormantCount: state.stars.filter(s => isBoundaryDim(s)).length,
            pinnedCount: state.stars.filter(s => s.pinned).length,
            companionDays: state.stars.length ? 1 : 0,
          };
        }
        if (portrait !== undefined) state.portrait = portrait;
        if (consolidation !== undefined) state.consolidation = consolidation;
        if (cleanupQueue !== undefined) state.cleanupQueue = cleanupQueue;
        if (status !== undefined) state.status = status;
        syncUI();
      },
      setLook(look) {
        if (look === 'cosmos' || look === 'porcelain') {
          state.userPinnedLook = true;
          state.look = look;
          syncUI();
        }
      },
      setView(view) {
        if (['sphere', 'profile', 'timeline', 'auto'].includes(view)) {
          state.view = view;
          syncUI();
        }
      },
      selectCenterMe() {
        state.view = 'sphere';
        focusStar(ME_STAR);
      },
      selectStarByIndex(index = 0) {
        const target = state.stars[index];
        if (target) { state.view = 'sphere'; focusStar(target); }
      },
      reset() {
        state.selectedKey = null;
        state.hoveredKey = null;
        state.editing = false;
        state.editingPortrait = false;
        state.confirmDeleteKey = null;
        state.revealed.clear();
        for (const t of state.secretTimers.values()) clearTimeout(t);
        state.secretTimers.clear();
        state.sourcesCache.clear();
        state.stars = [];
        state.starMap.clear();
        state.chronoStars = [];
        state.growPlaying = false;
        state.timelineHits = null;
        syncUI();
      },
    };
  }

  globalThis.WeftMemorySphere = { create };
})();
