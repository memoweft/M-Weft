const scheme = matchMedia('(prefers-color-scheme: dark)');
const updateTheme = () => {
  let theme = scheme.matches ? 'dark' : 'light';
  try {
    const raw = localStorage.getItem('weftmate.desktop.appearance.v1');
    const saved = raw ? JSON.parse(raw) : null;
    if (saved?.theme === 'dark' || saved?.theme === 'light') theme = saved.theme;
  } catch { /* fallback to system theme */ }
  document.documentElement.dataset.theme = theme;
};
updateTheme();
scheme.addEventListener('change', updateTheme);

(() => {
  const canvas = document.getElementById('wormhole-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let width = 0, height = 0, dpr = 1, raf = 0, last = performance.now(), elapsed = 0;

  // True 3D Curved Wormhole Tunnel: rings + helical longitudes + high-speed parallax warp streaks
  const RINGS = 26;
  const MERIDIANS = 18;
  const RING_SEGS = 48;
  const STREAKS = 220;
  const Z_MAX = 14;
  const Z_MIN = 0.25;
  const SPEED = 4.4;

  const streaks = Array.from({ length: STREAKS }, (_, i) => ({
    angle: (i / STREAKS) * Math.PI * 2 + (Math.random() - 0.5) * 0.4,
    z: Z_MIN + Math.random() * (Z_MAX - Z_MIN),
    radial: 0.72 + Math.random() * 0.48,
    speedMul: 0.8 + Math.random() * 0.85,
    tone: i % 6 === 0 ? 2 : i % 2 === 0 ? 1 : 0,
    size: 0.75 + Math.random() * 1.15,
  }));

  const resize = () => {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = canvas.clientWidth || window.innerWidth;
    height = canvas.clientHeight || window.innerHeight;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();
  window.addEventListener('resize', resize);

  // Project a 3D point (angle, z, radialScale) inside a gently curving spacetime tunnel
  const project = (angle, z, radialScale, cx, cy, focal, bendX, bendY, twistBase) => {
    const invZ = 1 / Math.max(0.12, z);
    const depthRatio = z / Z_MAX;
    // Quadratic spacetime curvature pulls the distant vanishing tunnel gently off-axis -> unmistakable 3D depth!
    const curveX = bendX * depthRatio * depthRatio;
    const curveY = bendY * depthRatio * depthRatio;
    const theta = angle + twistBase + z * 0.16;
    const worldR = 2.15 * radialScale;
    const wx = Math.cos(theta) * worldR + curveX;
    const wy = Math.sin(theta) * worldR + curveY;
    return {
      x: cx + wx * focal * invZ,
      y: cy + wy * focal * invZ,
      scale: invZ,
    };
  };

  const render = (now) => {
    const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
    last = now;
    if (!reduced.matches) elapsed += dt;

    const dark = document.documentElement.dataset.theme === 'dark';
    const cx = width * 0.5;
    const cy = height * 0.5;
    const maxDim = Math.hypot(cx, cy);
    const focal = Math.min(width, height) * 0.56;

    // Gentle camera sway inside the curved 3D wormhole
    const bendX = Math.sin(elapsed * 0.42) * 1.45;
    const bendY = Math.cos(elapsed * 0.31) * 0.95;
    const twistBase = elapsed * 0.18;

    // Far vanishing point screen coords (for nebula & singularity glow alignment)
    const farCenter = project(0, Z_MAX, 0, cx, cy, focal, bendX, bendY, twistBase);

    // 1. Deep Cosmic Void / Daylight Crystal Space background
    const bg = ctx.createRadialGradient(farCenter.x, farCenter.y, 12, cx, cy, maxDim * 1.1);
    if (dark) {
      bg.addColorStop(0, '#0e1b38');
      bg.addColorStop(0.22, '#080e20');
      bg.addColorStop(0.55, '#050710');
      bg.addColorStop(1, '#020307');
    } else {
      bg.addColorStop(0, '#ffffff');
      bg.addColorStop(0.28, '#f3f7fe');
      bg.addColorStop(0.68, '#e8eef8');
      bg.addColorStop(1, '#dde6f4');
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // 2. Subtle volumetric nebula halo around the curved throat of the wormhole
    const throat = ctx.createRadialGradient(farCenter.x, farCenter.y, 8, farCenter.x, farCenter.y, focal * 0.85);
    if (dark) {
      throat.addColorStop(0, 'rgba(96, 165, 250, 0.22)');
      throat.addColorStop(0.32, 'rgba(99, 102, 241, 0.11)');
      throat.addColorStop(0.65, 'rgba(56, 189, 248, 0.04)');
      throat.addColorStop(1, 'rgba(0, 0, 0, 0)');
    } else {
      throat.addColorStop(0, 'rgba(37, 99, 235, 0.10)');
      throat.addColorStop(0.4, 'rgba(96, 165, 250, 0.045)');
      throat.addColorStop(1, 'rgba(255, 255, 255, 0)');
    }
    ctx.fillStyle = throat;
    ctx.fillRect(0, 0, width, height);

    // 3. 3D Curved Helical Longitudinal Ribs (pulling the eye straight into the tunnel!)
    ctx.save();
    for (let m = 0; m < MERIDIANS; m++) {
      const baseAngle = (m / MERIDIANS) * Math.PI * 2;
      const highlight = m % 3 === 0;
      const pFar = project(baseAngle, Z_MAX, 1, cx, cy, focal, bendX, bendY, twistBase);
      const pNear = project(baseAngle, Z_MIN + 0.25, 1, cx, cy, focal, bendX, bendY, twistBase);
      const grad = ctx.createLinearGradient(pFar.x, pFar.y, pNear.x, pNear.y);
      const peakA = dark ? (highlight ? 0.26 : 0.11) : (highlight ? 0.17 : 0.075);
      const rgb = dark ? (highlight ? '125, 211, 252' : '148, 163, 184') : (highlight ? '37, 99, 235' : '100, 116, 139');
      grad.addColorStop(0, `rgba(${rgb}, 0)`);
      grad.addColorStop(0.28, `rgba(${rgb}, ${(peakA * 0.7).toFixed(3)})`);
      grad.addColorStop(0.82, `rgba(${rgb}, ${peakA.toFixed(3)})`);
      grad.addColorStop(1, `rgba(${rgb}, 0)`);

      ctx.beginPath();
      for (let step = 0; step <= 18; step++) {
        const z = Z_MAX - (step / 18) * (Z_MAX - (Z_MIN + 0.15));
        const p = project(baseAngle, z, 1, cx, cy, focal, bendX, bendY, twistBase);
        if (step === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = grad;
      ctx.lineWidth = highlight ? 1.05 : 0.65;
      ctx.stroke();
    }

    // 4. 3D Perspective Spacetime Tunnel Rings rushing toward the camera (back-to-front)
    const zOffset = (elapsed * SPEED) % (Z_MAX / RINGS);
    for (let i = RINGS - 1; i >= 0; i--) {
      const z = ((i + 1) * (Z_MAX / RINGS)) - zOffset;
      if (z <= Z_MIN) continue;
      const norm = (z - Z_MIN) / (Z_MAX - Z_MIN); // 0 = near camera, 1 = deep throat
      const fadeIn = Math.min(1, (1 - norm) * 4.5);
      const fadeOut = Math.min(1, norm * 7.5);
      const alpha = fadeIn * fadeOut * (dark ? 0.34 : 0.2);
      if (alpha <= 0.005) continue;

      ctx.beginPath();
      for (let s = 0; s <= RING_SEGS; s++) {
        const a = (s / RING_SEGS) * Math.PI * 2;
        const p = project(a, z, 1, cx, cy, focal, bendX, bendY, twistBase);
        if (s === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.closePath();
      const rgb = dark
        ? (i % 2 === 0 ? '96, 165, 250' : '165, 180, 252')
        : (i % 2 === 0 ? '37, 99, 235' : '71, 85, 105');
      ctx.strokeStyle = `rgba(${rgb}, ${alpha.toFixed(3)})`;
      ctx.lineWidth = 0.55 + (1 - norm) * 1.45;
      ctx.stroke();
    }
    ctx.restore();

    // 5. High-Speed 3D Parallax Hyperspace Starlight Streaks flying past the viewport
    const darkPalette = ['255, 255, 255', '125, 211, 252', '196, 181, 253'];
    const lightPalette = ['37, 99, 235', '59, 130, 246', '71, 85, 105'];
    const palette = dark ? darkPalette : lightPalette;

    for (let i = 0; i < streaks.length; i++) {
      const s = streaks[i];
      if (!reduced.matches) {
        s.z -= SPEED * s.speedMul * dt;
        if (s.z <= Z_MIN) {
          s.z = Z_MAX - Math.random() * 1.2;
          s.angle = Math.random() * Math.PI * 2;
          s.radial = 0.72 + Math.random() * 0.48;
        }
      }
      const zHead = s.z;
      const tailSpan = 0.55 + (1 - zHead / Z_MAX) * 1.35;
      const zTail = Math.min(Z_MAX, zHead + tailSpan);

      const pTail = project(s.angle, zTail, s.radial, cx, cy, focal, bendX, bendY, twistBase);
      const pHead = project(s.angle, zHead, s.radial, cx, cy, focal, bendX, bendY, twistBase);

      const distFromCenter = Math.hypot(pHead.x - cx, pHead.y - cy);
      if (distFromCenter < 36 || distFromCenter > maxDim * 1.3) continue;

      const norm = (zHead - Z_MIN) / (Z_MAX - Z_MIN);
      const alpha = Math.min(1, (1 - norm) * 1.5) * Math.min(1, (distFromCenter - 36) / 60) * (dark ? 0.92 : 0.54);
      if (alpha <= 0.015) continue;

      const rgb = palette[s.tone];
      const grad = ctx.createLinearGradient(pTail.x, pTail.y, pHead.x, pHead.y);
      grad.addColorStop(0, `rgba(${rgb}, 0)`);
      grad.addColorStop(0.7, `rgba(${rgb}, ${(alpha * 0.55).toFixed(3)})`);
      grad.addColorStop(1, `rgba(${rgb}, ${alpha.toFixed(3)})`);

      ctx.beginPath();
      ctx.moveTo(pTail.x, pTail.y);
      ctx.lineTo(pHead.x, pHead.y);
      ctx.lineWidth = s.size * (0.45 + (1 - norm) * 1.45);
      ctx.lineCap = 'round';
      ctx.strokeStyle = grad;
      ctx.stroke();
    }

    // 6. Clean Center Singularity Aperture — frames the WeftMate emblem crisply
    const shield = ctx.createRadialGradient(cx, cy, 10, cx, cy, 102);
    if (dark) {
      shield.addColorStop(0, 'rgba(5, 8, 18, 0.90)');
      shield.addColorStop(0.55, 'rgba(6, 10, 22, 0.52)');
      shield.addColorStop(0.82, 'rgba(96, 165, 250, 0.08)');
      shield.addColorStop(1, 'rgba(5, 8, 18, 0)');
    } else {
      shield.addColorStop(0, 'rgba(255, 255, 255, 0.90)');
      shield.addColorStop(0.58, 'rgba(245, 249, 255, 0.50)');
      shield.addColorStop(0.84, 'rgba(37, 99, 235, 0.05)');
      shield.addColorStop(1, 'rgba(244, 248, 255, 0)');
    }
    ctx.fillStyle = shield;
    ctx.beginPath();
    ctx.arc(cx, cy, 102, 0, Math.PI * 2);
    ctx.fill();

    if (!reduced.matches && !document.hidden) {
      raf = requestAnimationFrame(render);
    } else {
      raf = 0;
    }
  };

  const start = () => { if (!raf) { last = performance.now(); raf = requestAnimationFrame(render); } };
  const stop = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };
  document.addEventListener('visibilitychange', () => document.hidden ? stop() : start());
  window.addEventListener('pagehide', stop);
  reduced.addEventListener('change', () => { stop(); start(); });
  start();
})();
