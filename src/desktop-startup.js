/* Stage-1 3D WeftWarp Portal (织语 · 纬光虫洞) — synced by wall-clock phase with Stage-2 boot-portal.js */
const scheme = matchMedia('(prefers-color-scheme: dark)');
const updateTheme = () => {
  document.documentElement.dataset.theme = scheme.matches ? 'dark' : 'light';
};
updateTheme();
scheme.addEventListener('change', updateTheme);

(() => {
  const canvas = document.getElementById('wormhole-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  const hash = (n) => {
    const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return x - Math.floor(x);
  };

  const Z_MAX = 15.5;
  const Z_MIN = 0.16;
  const RING_COUNT = 26;
  const RIBBON_COUNT = 20;
  const RIBBON_STEPS = 22;
  const STREAK_COUNT = 210;
  const BASE_SPEED = 4.6;

  const ribbons = Array.from({ length: RIBBON_COUNT }, (_, i) => ({
    angle: (i / RIBBON_COUNT) * Math.PI * 2,
    dir: i % 2 === 0 ? 1 : -1,
    radial: 0.92 + (i % 3) * 0.08,
    pulseOffset: i / RIBBON_COUNT,
    tone: i % 4,
    weight: i % 4 === 0 ? 1.45 : 0.9,
  }));

  const streaks = Array.from({ length: STREAK_COUNT }, (_, i) => ({
    angle: hash(i * 3 + 1) * Math.PI * 2,
    zPhase: hash(i * 3 + 2),
    radial: 0.68 + hash(i * 3 + 3) * 0.66,
    speedMul: 0.78 + hash(i * 5 + 4) * 0.88,
    dir: i % 2 === 0 ? 1 : -1,
    tone: i % 4,
    bokeh: i % 9 === 0,
    size: i % 9 === 0 ? (2.8 + hash(i * 7 + 5) * 4.2) : (0.7 + hash(i * 7 + 6) * 1.1),
  }));

  let width = 0, height = 0, dpr = 1, raf = 0;

  const resize = () => {
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    const nextW = canvas.clientWidth || window.innerWidth || 1280;
    const nextH = canvas.clientHeight || window.innerHeight || 800;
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

  const project = (angle, z, radial, dir, fx, fy, focal, bendX, bendY, twistT, twistMul = 0.145) => {
    const invZ = 1 / Math.max(0.11, z);
    const depth = z / Z_MAX;
    const theta = angle + dir * (z * twistMul + twistT * 0.18);
    const worldR = 2.05 * radial;
    const wx = Math.cos(theta) * worldR + bendX * depth * depth;
    const wy = Math.sin(theta) * worldR * 0.88 + bendY * depth * depth;
    return { x: fx + wx * focal * invZ, y: fy + wy * focal * invZ };
  };

  const drawFrame = () => {
    resize();
    const dark = document.documentElement.dataset.theme === 'dark';
    const t = reduced.matches ? 4.2 : ((Date.now() % 600000) / 1000);
    const maxDim = Math.hypot(width, height);
    const fx = width * (0.535 + Math.sin(t * 0.28) * 0.014);
    const fy = height * (0.485 + Math.cos(t * 0.23) * 0.014);
    const focal = Math.min(width, height) * 0.58;
    const bendX = Math.sin(t * 0.38) * 1.45;
    const bendY = Math.cos(t * 0.29) * 0.92;
    const farCenter = project(0, Z_MAX, 0, 1, fx, fy, focal, bendX, bendY, t);

    // 1. Deep Atmospheric Depth Field
    const bg = ctx.createRadialGradient(farCenter.x, farCenter.y, 12, width * 0.5, height * 0.5, maxDim * 0.92);
    if (dark) {
      bg.addColorStop(0, '#12254d');
      bg.addColorStop(0.22, '#09132a');
      bg.addColorStop(0.56, '#050915');
      bg.addColorStop(1, '#03050d');
    } else {
      bg.addColorStop(0, '#ffffff');
      bg.addColorStop(0.28, '#f5f8fe');
      bg.addColorStop(0.64, '#eaf0fa');
      bg.addColorStop(1, '#e0e9f7');
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // 2. Volumetric Silk Aurora Throat Glow
    const glowA = ctx.createRadialGradient(farCenter.x - 16, farCenter.y - 8, 6, farCenter.x, farCenter.y, focal * 0.92);
    const glowB = ctx.createRadialGradient(farCenter.x + 18, farCenter.y + 10, 6, farCenter.x + 10, farCenter.y + 8, focal * 0.78);
    if (dark) {
      glowA.addColorStop(0, 'rgba(96, 165, 250, 0.28)');
      glowA.addColorStop(0.38, 'rgba(59, 130, 246, 0.1)');
      glowA.addColorStop(1, 'rgba(0, 0, 0, 0)');
      glowB.addColorStop(0, 'rgba(139, 92, 246, 0.18)');
      glowB.addColorStop(0.45, 'rgba(56, 189, 248, 0.06)');
      glowB.addColorStop(1, 'rgba(0, 0, 0, 0)');
    } else {
      glowA.addColorStop(0, 'rgba(37, 99, 235, 0.14)');
      glowA.addColorStop(0.42, 'rgba(56, 189, 248, 0.06)');
      glowA.addColorStop(1, 'rgba(255, 255, 255, 0)');
      glowB.addColorStop(0, 'rgba(99, 102, 241, 0.09)');
      glowB.addColorStop(0.48, 'rgba(147, 197, 253, 0.04)');
      glowB.addColorStop(1, 'rgba(255, 255, 255, 0)');
    }
    ctx.fillStyle = glowA; ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = glowB; ctx.fillRect(0, 0, width, height);

    const silkPalette = dark
      ? ['96, 165, 250', '125, 211, 252', '167, 139, 250', '226, 238, 255']
      : ['37, 99, 235', '14, 165, 233', '99, 102, 241', '71, 85, 105'];

    // 3. 20 Counter-Braiding 3D Volumetric Warp & Weft Silk Streams along tunnel wall
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < ribbons.length; i++) {
      const r = ribbons[i];
      const pts = [];
      for (let s = 0; s <= RIBBON_STEPS; s++) {
        const z = Z_MAX - (s / RIBBON_STEPS) * (Z_MAX - (Z_MIN + 0.08));
        pts.push(project(r.angle, z, r.radial, r.dir, fx, fy, focal, bendX, bendY, t));
      }
      const p0 = pts[0], pEnd = pts[pts.length - 1];
      const rgb = silkPalette[r.tone];
      const pulse = (t * 0.48 + r.pulseOffset) % 1;
      const pLo = Math.max(0.05, pulse - 0.16);
      const pHi = Math.min(0.95, pulse + 0.16);

      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let s = 1; s < pts.length; s++) {
        const prev = pts[s - 1], cur = pts[s];
        ctx.quadraticCurveTo(prev.x, prev.y, (prev.x + cur.x) * 0.5, (prev.y + cur.y) * 0.5);
      }

      const halo = ctx.createLinearGradient(p0.x, p0.y, pEnd.x, pEnd.y);
      const haloA = dark ? 0.12 : 0.075;
      halo.addColorStop(0, `rgba(${rgb}, 0)`);
      halo.addColorStop(pLo, `rgba(${rgb}, ${(haloA * 0.4).toFixed(3)})`);
      halo.addColorStop(pulse, `rgba(${rgb}, ${haloA.toFixed(3)})`);
      halo.addColorStop(pHi, `rgba(${rgb}, ${(haloA * 0.4).toFixed(3)})`);
      halo.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.strokeStyle = halo;
      ctx.lineWidth = r.weight * 4.4;
      ctx.stroke();

      const core = ctx.createLinearGradient(p0.x, p0.y, pEnd.x, pEnd.y);
      const baseA = dark ? 0.16 : 0.11;
      const peakA = dark ? 0.68 : 0.4;
      core.addColorStop(0, `rgba(${rgb}, 0)`);
      core.addColorStop(pLo, `rgba(${rgb}, ${baseA.toFixed(3)})`);
      core.addColorStop(pulse, `rgba(${dark ? '240, 248, 255' : rgb}, ${peakA.toFixed(3)})`);
      core.addColorStop(pHi, `rgba(${rgb}, ${baseA.toFixed(3)})`);
      core.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.strokeStyle = core;
      ctx.lineWidth = r.weight;
      ctx.stroke();
    }

    // 4. 26 Depth-Sorted 3D Interwoven Weft-Portal Rings rushing continuously toward the viewer
    const ringStep = Z_MAX / RING_COUNT;
    const zOffset = (t * BASE_SPEED) % ringStep;
    const ringIndexBase = Math.floor((t * BASE_SPEED) / ringStep);
    const ARC_SEGS = 48;
    for (let i = RING_COUNT - 1; i >= 0; i--) {
      const z = (i + 1) * ringStep - zOffset;
      if (z <= Z_MIN) continue;
      const norm = (z - Z_MIN) / (Z_MAX - Z_MIN);
      const alpha = Math.min(1, (1 - norm) * 3.8) * Math.min(1, norm * 6.5) * (dark ? 0.54 : 0.34);
      if (alpha <= 0.008) continue;

      // Stable per-ring helical stagger eliminates aligned gaps and creates a continuous 360° woven tunnel
      const ringId = ringIndexBase + i;
      const rotA = t * 0.46 + ringId * 0.72;
      const rotB = -t * 0.36 - ringId * 0.58 + Math.PI;
      const pairs = [
        [rotA, 1, dark ? '125, 211, 252' : '37, 99, 235', 1.0],
        [rotB, -1, dark ? '196, 181, 253' : '99, 102, 241', 0.94],
      ];
      const baseW = 0.65 + (1 - norm) * 2.15;
      for (const [startAng, dir, rgb, radScale] of pairs) {
        ctx.beginPath();
        const span = Math.PI * 1.56;
        for (let s = 0; s <= ARC_SEGS; s++) {
          const ang = startAng + (s / ARC_SEGS) * span;
          const p = project(ang, z, radScale, dir, fx, fy, focal, bendX, bendY, t);
          if (s === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        if (norm < 0.55) {
          ctx.strokeStyle = `rgba(${rgb}, ${(alpha * 0.24).toFixed(3)})`;
          ctx.lineWidth = baseW * 3.4;
          ctx.stroke();
        }
        ctx.strokeStyle = `rgba(${rgb}, ${alpha.toFixed(3)})`;
        ctx.lineWidth = baseW;
        ctx.stroke();
      }
    }
    ctx.restore();

    // 5. Radiant Destination Portal Horizon (Twin interlocking optical caustic arcs at far throat)
    const portalShift = 13 + Math.sin(t * 1.2) * 2.2;
    const drawHorizon = (ox, oy, rad, colorStr) => {
      const g = ctx.createRadialGradient(ox, oy, rad * 0.45, ox, oy, rad * 1.6);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(0.5, colorStr);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(ox, oy, rad * 1.6, 0, Math.PI * 2);
      ctx.fill();
    };
    if (dark) {
      drawHorizon(farCenter.x - portalShift, farCenter.y, 28, 'rgba(226, 238, 255, 0.16)');
      drawHorizon(farCenter.x + portalShift, farCenter.y, 28, 'rgba(96, 165, 250, 0.24)');
    } else {
      drawHorizon(farCenter.x - portalShift, farCenter.y, 28, 'rgba(37, 99, 235, 0.08)');
      drawHorizon(farCenter.x + portalShift, farCenter.y, 28, 'rgba(14, 165, 233, 0.11)');
    }

    // 6. 210 True 3D Hyperspace Light Streaks & Foreground Cinema Bokeh (radial forward perspective!)
    const zRange = Z_MAX - Z_MIN;
    for (let i = 0; i < streaks.length; i++) {
      const s = streaks[i];
      const travel = (s.zPhase - (t * BASE_SPEED * 0.92 * s.speedMul) / zRange);
      const frac = ((travel % 1) + 1) % 1;
      const zHead = Z_MIN + frac * zRange;
      const norm = frac;
      const pHead = project(s.angle, zHead, s.radial, s.dir, fx, fy, focal, bendX, bendY, t, 0.032);
      const dist = Math.hypot(pHead.x - farCenter.x, pHead.y - farCenter.y);
      if (dist < 14 || dist > maxDim * 1.25) continue;

      const rgb = silkPalette[s.tone];
      const depthFade = Math.min(1, (1 - norm) * 2.1) * Math.min(1, norm * 6.0);
      if (s.bokeh) {
        const radius = s.size * (0.45 + (1 - norm) * 2.7);
        const alpha = depthFade * (dark ? 0.34 : 0.2);
        if (alpha <= 0.01) continue;
        const orb = ctx.createRadialGradient(pHead.x, pHead.y, 0, pHead.x, pHead.y, radius);
        orb.addColorStop(0, `rgba(${dark ? '248, 250, 252' : rgb}, ${alpha.toFixed(3)})`);
        orb.addColorStop(0.45, `rgba(${rgb}, ${(alpha * 0.45).toFixed(3)})`);
        orb.addColorStop(1, `rgba(${rgb}, 0)`);
        ctx.fillStyle = orb;
        ctx.beginPath();
        ctx.arc(pHead.x, pHead.y, radius, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const zTail = Math.min(Z_MAX, zHead + 0.55 + (1 - norm) * 1.65);
        const pTail = project(s.angle, zTail, s.radial, s.dir, fx, fy, focal, bendX, bendY, t, 0.032);
        const alpha = depthFade * (dark ? 0.9 : 0.48);
        if (alpha <= 0.015) continue;
        const grad = ctx.createLinearGradient(pTail.x, pTail.y, pHead.x, pHead.y);
        grad.addColorStop(0, `rgba(${rgb}, 0)`);
        grad.addColorStop(0.68, `rgba(${rgb}, ${(alpha * 0.55).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${dark ? '255, 255, 255' : rgb}, ${alpha.toFixed(3)})`);
        ctx.beginPath();
        ctx.moveTo(pTail.x, pTail.y);
        ctx.lineTo(pHead.x, pHead.y);
        ctx.lineWidth = s.size * (0.45 + (1 - norm) * 1.35);
        ctx.lineCap = 'round';
        ctx.strokeStyle = grad;
        ctx.stroke();
      }
    }
  };

  const loop = () => {
    drawFrame();
    if (!reduced.matches && !document.hidden) raf = requestAnimationFrame(loop);
    else raf = 0;
  };

  const start = () => {
    drawFrame(); // Synchronous Frame-0 paint — zero blank flash!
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
