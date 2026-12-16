/* Stage-1 3D Luminous Weft (织忆 · 纬光穿梭) — ring-free, locked-60fps, wall-clock synced with Stage-2 boot-portal.js */
const scheme = matchMedia('(prefers-color-scheme: dark)');
const updateTheme = () => {
  document.documentElement.dataset.theme = scheme.matches ? 'dark' : 'light';
};
updateTheme();
scheme.addEventListener('change', updateTheme);

(() => {
  const canvas = document.getElementById('wormhole-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  const hash = (n) => {
    const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return x - Math.floor(x);
  };

  const Z_MAX = 11.5;
  const Z_MIN = 0.22;
  const RIBBON_COUNT = 22;
  const RIBBON_STEPS = 18;
  const MOTE_COUNT = 120;

  const ribbons = Array.from({ length: RIBBON_COUNT }, (_, i) => ({
    angle: (i / RIBBON_COUNT) * Math.PI * 2,
    dir: i % 2 === 0 ? 1 : -1,
    radial: 0.78 + (i % 4) * 0.14,
    waveFreq: 0.55 + (i % 5) * 0.12,
    waveAmp: 0.12 + (i % 3) * 0.06,
    phase: (i * 1.17) % (Math.PI * 2),
    pulseOffset: i / RIBBON_COUNT,
    tone: i % 4,
    weight: i % 3 === 0 ? 1.5 : 0.95,
  }));

  const motes = Array.from({ length: MOTE_COUNT }, (_, i) => ({
    angle: (i / MOTE_COUNT) * Math.PI * 2 + (hash(i * 3 + 1) - 0.5) * 0.45,
    zPhase: hash(i * 3 + 2),
    radial: 0.62 + hash(i * 3 + 3) * 0.78,
    speed: 2.2 + hash(i * 5 + 4) * 2.7,
    dir: i % 2 === 0 ? 1 : -1,
    tone: i % 4,
    bokeh: i % 7 === 0,
    size: i % 7 === 0 ? (3.2 + hash(i * 7 + 5) * 4.4) : (0.75 + hash(i * 7 + 6) * 1.1),
  }));

  let width = 0, height = 0, dpr = 1, raf = 0;
  let bgCache = null, bgKey = '';
  let bokehSprites = null, bokehTheme = null;

  const buildBokehSprites = (dark) => {
    const palette = dark
      ? ['96, 165, 250', '125, 211, 252', '167, 139, 250', '226, 238, 255']
      : ['37, 99, 235', '14, 165, 233', '99, 102, 241', '71, 85, 105'];
    bokehTheme = dark;
    bokehSprites = palette.map((rgb) => {
      const sz = 64;
      const c = document.createElement('canvas');
      c.width = sz;
      c.height = sz;
      const gctx = c.getContext('2d');
      const half = sz * 0.5;
      const grad = gctx.createRadialGradient(half, half, 0, half, half, half);
      grad.addColorStop(0, `rgba(${dark ? '248, 250, 252' : rgb}, 1)`);
      grad.addColorStop(0.42, `rgba(${rgb}, 0.48)`);
      grad.addColorStop(1, `rgba(${rgb}, 0)`);
      gctx.fillStyle = grad;
      gctx.fillRect(0, 0, sz, sz);
      return c;
    });
  };

  const ensureBgCache = (dark) => {
    const key = `${width}x${height}:${dark ? 1 : 0}`;
    if (bgCache && bgKey === key) return;
    bgKey = key;
    if (!bgCache) bgCache = document.createElement('canvas');
    bgCache.width = Math.max(1, width);
    bgCache.height = Math.max(1, height);
    const bctx = bgCache.getContext('2d');
    const fx0 = width * 0.6;
    const fy0 = height * 0.47;
    const maxDim = Math.hypot(width, height);

    const bg = bctx.createRadialGradient(fx0, fy0, 16, width * 0.5, height * 0.5, maxDim * 0.92);
    if (dark) {
      bg.addColorStop(0, '#0f1d3b');
      bg.addColorStop(0.28, '#080e1f');
      bg.addColorStop(0.62, '#05070f');
      bg.addColorStop(1, '#030409');
    } else {
      bg.addColorStop(0, '#ffffff');
      bg.addColorStop(0.32, '#f5f8fe');
      bg.addColorStop(0.68, '#ecf2fa');
      bg.addColorStop(1, '#e4ecf7');
    }
    bctx.fillStyle = bg;
    bctx.fillRect(0, 0, width, height);

    const sweepA = bctx.createRadialGradient(fx0 - width * 0.08, fy0 - height * 0.05, 10, fx0, fy0, maxDim * 0.54);
    const sweepB = bctx.createRadialGradient(fx0 + width * 0.12, fy0 + height * 0.1, 10, fx0 + width * 0.06, fy0 + height * 0.06, maxDim * 0.48);
    if (dark) {
      sweepA.addColorStop(0, 'rgba(59, 130, 246, 0.25)');
      sweepA.addColorStop(0.45, 'rgba(37, 99, 235, 0.08)');
      sweepA.addColorStop(1, 'rgba(0, 0, 0, 0)');
      sweepB.addColorStop(0, 'rgba(139, 92, 246, 0.16)');
      sweepB.addColorStop(0.45, 'rgba(56, 189, 248, 0.055)');
      sweepB.addColorStop(1, 'rgba(0, 0, 0, 0)');
    } else {
      sweepA.addColorStop(0, 'rgba(37, 99, 235, 0.12)');
      sweepA.addColorStop(0.48, 'rgba(56, 189, 248, 0.05)');
      sweepA.addColorStop(1, 'rgba(255, 255, 255, 0)');
      sweepB.addColorStop(0, 'rgba(99, 102, 241, 0.085)');
      sweepB.addColorStop(0.48, 'rgba(147, 197, 253, 0.035)');
      sweepB.addColorStop(1, 'rgba(255, 255, 255, 0)');
    }
    bctx.fillStyle = sweepA;
    bctx.fillRect(0, 0, width, height);
    bctx.fillStyle = sweepB;
    bctx.fillRect(0, 0, width, height);
  };

  const resize = () => {
    const nextW = canvas.clientWidth || window.innerWidth || 1280;
    const nextH = canvas.clientHeight || window.innerHeight || 800;
    const nextDpr = nextW > 1100 ? 1 : Math.min(window.devicePixelRatio || 1, 1.25);
    const targetW = Math.max(1, Math.round(nextW * nextDpr));
    const targetH = Math.max(1, Math.round(nextH * nextDpr));
    width = nextW;
    height = nextH;
    dpr = nextDpr;
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const projectWeft = (angle, z, radial, dir, waveFreq, waveAmp, phase, fx, fy, focal, bendX, bendY, t) => {
    const invZ = 1 / Math.max(0.14, z);
    const depth = z / Z_MAX;
    const ripple = Math.sin(z * waveFreq - t * 2.1 + phase) * waveAmp;
    const theta = angle + dir * (z * 0.24 + t * 0.22) + ripple;
    const r = (1.85 * radial + ripple * 0.35) * (0.42 + depth * 0.68);
    const wx = Math.cos(theta) * r + bendX * depth * depth;
    const wy = Math.sin(theta) * r * 0.86 + bendY * depth * depth;
    return { x: fx + wx * focal * invZ, y: fy + wy * focal * invZ };
  };

  const projectMote = (angle, z, radial, dir, fx, fy, focal, bendX, bendY, t) => {
    const invZ = 1 / Math.max(0.14, z);
    const depth = z / Z_MAX;
    const theta = angle + dir * (z * 0.028 + t * 0.14);
    const r = 1.9 * radial;
    const wx = Math.cos(theta) * r + bendX * depth * depth;
    const wy = Math.sin(theta) * r * 0.86 + bendY * depth * depth;
    return { x: fx + wx * focal * invZ, y: fy + wy * focal * invZ };
  };

  const pts = Array.from({ length: RIBBON_STEPS + 1 }, () => ({ x: 0, y: 0 }));

  const drawFrame = () => {
    resize();
    const dark = document.documentElement.dataset.theme === 'dark';
    ensureBgCache(dark);
    if (bokehTheme !== dark || !bokehSprites) buildBokehSprites(dark);

    const t = reduced.matches ? 4.2 : ((Date.now() % 600000) / 1000);
    const maxDim = Math.hypot(width, height);
    const fx = width * (0.6 + Math.sin(t * 0.26) * 0.018);
    const fy = height * (0.47 + Math.cos(t * 0.21) * 0.02);
    const focal = Math.min(width, height) * 0.62;
    const bendX = Math.sin(t * 0.34) * 1.1;
    const bendY = Math.cos(t * 0.27) * 0.72;

    // 1. Cached Atmospheric Light Field + Silk Aurora Veils (single blit, 60fps!)
    ctx.drawImage(bgCache, 0, 0, width, height);

    const silkPalette = dark
      ? ['96, 165, 250', '125, 211, 252', '167, 139, 250', '226, 238, 255']
      : ['37, 99, 235', '14, 165, 233', '99, 102, 241', '71, 85, 105'];

    // 2. 22 Counter-Braiding 3D Volumetric Warp & Weft Silk Ribbons (NO concentric rings)
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < ribbons.length; i++) {
      const r = ribbons[i];
      for (let s = 0; s <= RIBBON_STEPS; s++) {
        const z = Z_MAX - (s / RIBBON_STEPS) * (Z_MAX - (Z_MIN + 0.08));
        const p = projectWeft(r.angle, z, r.radial, r.dir, r.waveFreq, r.waveAmp, r.phase, fx, fy, focal, bendX, bendY, t);
        pts[s].x = p.x;
        pts[s].y = p.y;
      }
      const p0 = pts[0], pEnd = pts[RIBBON_STEPS];
      const rgb = silkPalette[r.tone];
      const pulse = (t * 0.45 + r.pulseOffset) % 1;
      const pLo = Math.max(0.05, pulse - 0.16);
      const pHi = Math.min(0.95, pulse + 0.16);

      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      for (let s = 1; s <= RIBBON_STEPS; s++) {
        const prev = pts[s - 1], cur = pts[s];
        ctx.quadraticCurveTo(prev.x, prev.y, (prev.x + cur.x) * 0.5, (prev.y + cur.y) * 0.5);
      }

      const halo = ctx.createLinearGradient(p0.x, p0.y, pEnd.x, pEnd.y);
      const haloA = dark ? 0.13 : 0.08;
      halo.addColorStop(0, `rgba(${rgb}, 0)`);
      halo.addColorStop(pLo, `rgba(${rgb}, ${(haloA * 0.42).toFixed(3)})`);
      halo.addColorStop(pulse, `rgba(${rgb}, ${haloA.toFixed(3)})`);
      halo.addColorStop(pHi, `rgba(${rgb}, ${(haloA * 0.42).toFixed(3)})`);
      halo.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.strokeStyle = halo;
      ctx.lineWidth = r.weight * 4.8;
      ctx.stroke();

      const core = ctx.createLinearGradient(p0.x, p0.y, pEnd.x, pEnd.y);
      const baseA = dark ? 0.18 : 0.13;
      const peakA = dark ? 0.72 : 0.44;
      core.addColorStop(0, `rgba(${rgb}, 0)`);
      core.addColorStop(pLo, `rgba(${rgb}, ${baseA.toFixed(3)})`);
      core.addColorStop(pulse, `rgba(${dark ? '240, 247, 255' : rgb}, ${peakA.toFixed(3)})`);
      core.addColorStop(pHi, `rgba(${rgb}, ${baseA.toFixed(3)})`);
      core.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.strokeStyle = core;
      ctx.lineWidth = r.weight;
      ctx.stroke();
    }

    // 3. Soft Optical Caustic Focal Horizon (pure light, zero hard circle lines)
    const shift = 16 + Math.sin(t * 0.9) * 2.2;
    const drawHorizon = (ox, oy, rad, colorStr) => {
      const g = ctx.createRadialGradient(ox, oy, 2, ox, oy, rad);
      g.addColorStop(0, colorStr);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(ox, oy, rad, 0, Math.PI * 2);
      ctx.fill();
    };
    if (dark) {
      drawHorizon(fx - shift, fy, 68, 'rgba(226, 238, 255, 0.11)');
      drawHorizon(fx + shift, fy, 74, 'rgba(96, 165, 250, 0.18)');
    } else {
      drawHorizon(fx - shift, fy, 64, 'rgba(15, 23, 42, 0.04)');
      drawHorizon(fx + shift, fy, 72, 'rgba(37, 99, 235, 0.09)');
    }

    // 4. 120 3D Parallax Silk Sparks & Pre-Baked Bokeh Orbs (zero per-mote gradient allocation!)
    const zRange = Z_MAX - Z_MIN;
    for (let i = 0; i < motes.length; i++) {
      const m = motes[i];
      const travel = m.zPhase - (t * m.speed) / zRange;
      const frac = ((travel % 1) + 1) % 1;
      const zHead = Z_MIN + frac * zRange;
      const pHead = projectMote(m.angle, zHead, m.radial, m.dir, fx, fy, focal, bendX, bendY, t);
      const dist = Math.hypot(pHead.x - fx, pHead.y - fy);
      if (dist < 18 || dist > maxDim * 1.15) continue;

      const depthFade = Math.min(1, (1 - frac) * 1.8) * Math.min(1, frac * 5.2);
      if (m.bokeh) {
        const radius = m.size * (0.5 + (1 - frac) * 2.5);
        const alpha = depthFade * (dark ? 0.34 : 0.2);
        if (alpha <= 0.015) continue;
        ctx.globalAlpha = alpha;
        ctx.drawImage(bokehSprites[m.tone], pHead.x - radius, pHead.y - radius, radius * 2, radius * 2);
      } else {
        const zTail = Math.min(Z_MAX, zHead + 0.55 + (1 - frac) * 1.45);
        const pTail = projectMote(m.angle, zTail, m.radial, m.dir, fx, fy, focal, bendX, bendY, t);
        const alpha = depthFade * (dark ? 0.72 : 0.42);
        if (alpha <= 0.02) continue;
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.moveTo(pTail.x, pTail.y);
        ctx.lineTo(pHead.x, pHead.y);
        ctx.lineWidth = m.size * (0.45 + (1 - frac) * 1.15);
        ctx.strokeStyle = `rgba(${silkPalette[m.tone]}, ${alpha.toFixed(3)})`;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  };

  const loop = () => {
    drawFrame();
    if (!reduced.matches && !document.hidden) raf = requestAnimationFrame(loop);
    else raf = 0;
  };

  const start = () => {
    drawFrame();
    if (!raf && !reduced.matches && !document.hidden) raf = requestAnimationFrame(loop);
  };
  const stop = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };

  window.addEventListener('resize', drawFrame);
  document.addEventListener('visibilitychange', () => document.hidden ? stop() : start());
  window.addEventListener('pagehide', stop);
  reduced.addEventListener('change', () => { stop(); start(); });
  scheme.addEventListener('change', drawFrame);
  start();
})();
