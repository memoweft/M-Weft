const scheme = matchMedia('(prefers-color-scheme: dark)');
const updateTheme = () => {
  // nativeTheme.themeSource is restored by Electron before loadFile, so prefers-color-scheme
  // accurately reflects both explicit app preference (light/dark) and system appearance.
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
  let width = 0, height = 0, dpr = 1, raf = 0, last = performance.now(), elapsed = 0;

  // Volumetric 3D Luminous Weft (织语 · 纬光穿梭)
  // Two counter-braiding families of 3D silk ribbons + lensing horizon + bokeh depth-of-field dust
  const RIBBON_COUNT = 28;
  const RIBBON_STEPS = 24;
  const Z_MAX = 11.5;
  const Z_MIN = 0.22;
  const ribbons = Array.from({ length: RIBBON_COUNT }, (_, i) => ({
    angle: (i / RIBBON_COUNT) * Math.PI * 2,
    dir: i % 2 === 0 ? 1 : -1, // Warp (+1) & Weft (-1) counter-braiding in 3D space
    radial: 0.78 + (i % 4) * 0.14,
    waveFreq: 0.55 + (i % 5) * 0.12,
    waveAmp: 0.12 + (i % 3) * 0.06,
    phase: (i * 1.17) % (Math.PI * 2),
    pulseOffset: (i / RIBBON_COUNT),
    tone: i % 4,
    weight: i % 3 === 0 ? 1.45 : 0.9,
  }));

  const MOTES = 155;
  const motes = Array.from({ length: MOTES }, (_, i) => ({
    angle: (i / MOTES) * Math.PI * 2 + (Math.random() - 0.5) * 0.45,
    z: Z_MIN + Math.random() * (Z_MAX - Z_MIN),
    radial: 0.62 + Math.random() * 0.78,
    speed: 2.1 + Math.random() * 2.8,
    dir: i % 2 === 0 ? 1 : -1,
    tone: i % 4,
    bokeh: i % 7 === 0, // Cinema-lens out-of-focus foreground bokeh orbs
    size: i % 7 === 0 ? (3.2 + Math.random() * 4.5) : (0.7 + Math.random() * 1.1),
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

  const render = (now) => {
    const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
    last = now;
    if (!reduced.matches) elapsed += dt;

    const dark = document.documentElement.dataset.theme === 'dark';
    const maxDim = Math.hypot(width, height);
    // Golden-ratio asymmetric focal convergence (off-center right, editorial composition)
    const fx = width * (0.62 + Math.sin(elapsed * 0.26) * 0.02);
    const fy = height * (0.47 + Math.cos(elapsed * 0.21) * 0.022);
    const focal = Math.min(width, height) * 0.62;
    const bendX = Math.sin(elapsed * 0.34) * 1.1;
    const bendY = Math.cos(elapsed * 0.27) * 0.72;

    // 1. Editorial Atmospheric Light Field
    const bg = ctx.createRadialGradient(fx, fy, 16, width * 0.5, height * 0.5, maxDim * 0.92);
    if (dark) {
      bg.addColorStop(0, '#0d1832');
      bg.addColorStop(0.28, '#080e1f');
      bg.addColorStop(0.62, '#05070f');
      bg.addColorStop(1, '#030409');
    } else {
      bg.addColorStop(0, '#ffffff');
      bg.addColorStop(0.32, '#f5f8fe');
      bg.addColorStop(0.68, '#ecf2fa');
      bg.addColorStop(1, '#e4ecf7');
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // 2. Volumetric Silk Aurora Light Veils (diagonal editorial sweep)
    const sweepA = ctx.createRadialGradient(fx - width * 0.08, fy - height * 0.05, 10, fx, fy, maxDim * 0.54);
    const sweepB = ctx.createRadialGradient(fx + width * 0.12, fy + height * 0.1, 10, fx + width * 0.06, fy + height * 0.06, maxDim * 0.48);
    if (dark) {
      sweepA.addColorStop(0, 'rgba(59, 130, 246, 0.24)');
      sweepA.addColorStop(0.45, 'rgba(37, 99, 235, 0.08)');
      sweepA.addColorStop(1, 'rgba(0, 0, 0, 0)');
      sweepB.addColorStop(0, 'rgba(139, 92, 246, 0.16)');
      sweepB.addColorStop(0.45, 'rgba(56, 189, 248, 0.055)');
      sweepB.addColorStop(1, 'rgba(0, 0, 0, 0)');
    } else {
      sweepA.addColorStop(0, 'rgba(37, 99, 235, 0.12)');
      sweepA.addColorStop(0.48, 'rgba(56, 189, 248, 0.055)');
      sweepA.addColorStop(1, 'rgba(255, 255, 255, 0)');
      sweepB.addColorStop(0, 'rgba(99, 102, 241, 0.085)');
      sweepB.addColorStop(0.5, 'rgba(147, 197, 253, 0.04)');
      sweepB.addColorStop(1, 'rgba(255, 255, 255, 0)');
    }
    ctx.fillStyle = sweepA; ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = sweepB; ctx.fillRect(0, 0, width, height);

    // 3. 28 Braided Volumetric 3D Silk-Weft Ribbons (dual-pass glow + specular traveling pulse)
    const darkSilk = ['96, 165, 250', '125, 211, 252', '167, 139, 250', '226, 238, 255'];
    const lightSilk = ['37, 99, 235', '14, 165, 233', '99, 102, 241', '71, 85, 105'];
    const silkPalette = dark ? darkSilk : lightSilk;

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < ribbons.length; i++) {
      const r = ribbons[i];
      const pts = [];
      for (let s = 0; s <= RIBBON_STEPS; s++) {
        const z = Z_MAX - (s / RIBBON_STEPS) * (Z_MAX - Z_MIN);
        pts.push(projectWeft(r.angle, z, r.radial, r.dir, r.waveFreq, r.waveAmp, r.phase, fx, fy, focal, bendX, bendY, elapsed));
      }
      const p0 = pts[0], pEnd = pts[pts.length - 1];
      const rgb = silkPalette[r.tone];
      const pulsePos = (elapsed * 0.34 + r.pulseOffset) % 1;
      const pLo = Math.max(0.06, pulsePos - 0.16);
      const pHi = Math.min(0.96, pulsePos + 0.16);

      // Pass 1: Soft Volumetric Silk Aura
      const haloGrad = ctx.createLinearGradient(p0.x, p0.y, pEnd.x, pEnd.y);
      const haloA = dark ? 0.13 : 0.085;
      haloGrad.addColorStop(0, `rgba(${rgb}, 0)`);
      haloGrad.addColorStop(pLo, `rgba(${rgb}, ${(haloA * 0.45).toFixed(3)})`);
      haloGrad.addColorStop(pulsePos, `rgba(${rgb}, ${haloA.toFixed(3)})`);
      haloGrad.addColorStop(pHi, `rgba(${rgb}, ${(haloA * 0.45).toFixed(3)})`);
      haloGrad.addColorStop(1, `rgba(${rgb}, 0)`);

      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let s = 1; s < pts.length; s++) {
        const prev = pts[s - 1], cur = pts[s];
        ctx.quadraticCurveTo(prev.x, prev.y, (prev.x + cur.x) * 0.5, (prev.y + cur.y) * 0.5);
      }
      ctx.strokeStyle = haloGrad;
      ctx.lineWidth = r.weight * 5.2;
      ctx.stroke();

      // Pass 2: Crisp Luminous Specular Silk Filament
      const coreGrad = ctx.createLinearGradient(p0.x, p0.y, pEnd.x, pEnd.y);
      const baseA = dark ? 0.18 : 0.13;
      const peakA = dark ? 0.72 : 0.44;
      const brightRgb = dark ? '240, 247, 255' : rgb;
      coreGrad.addColorStop(0, `rgba(${rgb}, 0)`);
      coreGrad.addColorStop(pLo, `rgba(${rgb}, ${baseA.toFixed(3)})`);
      coreGrad.addColorStop(pulsePos, `rgba(${brightRgb}, ${peakA.toFixed(3)})`);
      coreGrad.addColorStop(pHi, `rgba(${rgb}, ${baseA.toFixed(3)})`);
      coreGrad.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.strokeStyle = coreGrad;
      ctx.lineWidth = r.weight;
      ctx.stroke();
    }
    ctx.restore();

    // 4. Organic Optical Caustic Horizon at Focal Singularity (subtly echoes twin interlocking rings in pure light!)
    const ringShift = 18 + Math.sin(elapsed * 0.9) * 2.5;
    const drawCausticRing = (ox, oy, rad, colorStr) => {
      const g = ctx.createRadialGradient(ox, oy, rad * 0.62, ox, oy, rad * 1.45);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(0.52, colorStr);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(ox, oy, rad * 1.45, 0, Math.PI * 2);
      ctx.fill();
    };
    if (dark) {
      drawCausticRing(fx - ringShift, fy, 42, 'rgba(226, 238, 255, 0.12)');
      drawCausticRing(fx + ringShift, fy, 42, 'rgba(96, 165, 250, 0.18)');
    } else {
      drawCausticRing(fx - ringShift, fy, 42, 'rgba(15, 23, 42, 0.05)');
      drawCausticRing(fx + ringShift, fy, 42, 'rgba(37, 99, 235, 0.095)');
    }

    // 5. 3D Parallax Silk Sparks & Cinema-Lens Out-of-Focus Bokeh Orbs
    for (let i = 0; i < motes.length; i++) {
      const m = motes[i];
      if (!reduced.matches) {
        m.z -= m.speed * dt;
        if (m.z <= Z_MIN) {
          m.z = Z_MAX - Math.random() * 1.1;
          m.angle = Math.random() * Math.PI * 2;
          m.radial = 0.62 + Math.random() * 0.78;
        }
      }
      const norm = (m.z - Z_MIN) / (Z_MAX - Z_MIN);
      const pHead = projectWeft(m.angle, m.z, m.radial, m.dir, 0.6, 0.1, i, fx, fy, focal, bendX, bendY, elapsed);
      const dist = Math.hypot(pHead.x - fx, pHead.y - fy);
      if (dist < 18 || dist > maxDim * 1.2) continue;

      const rgb = silkPalette[m.tone];
      const depthFade = Math.min(1, (1 - norm) * 1.8) * Math.min(1, norm * 5.2);
      if (m.bokeh) {
        const radius = m.size * (0.5 + (1 - norm) * 2.6);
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
        const zTail = Math.min(Z_MAX, m.z + 0.42 + (1 - norm) * 1.15);
        const pTail = projectWeft(m.angle, zTail, m.radial, m.dir, 0.6, 0.1, i, fx, fy, focal, bendX, bendY, elapsed);
        const alpha = depthFade * (dark ? 0.85 : 0.46);
        if (alpha <= 0.015) continue;
        const grad = ctx.createLinearGradient(pTail.x, pTail.y, pHead.x, pHead.y);
        grad.addColorStop(0, `rgba(${rgb}, 0)`);
        grad.addColorStop(0.7, `rgba(${rgb}, ${(alpha * 0.5).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${dark ? '255, 255, 255' : rgb}, ${alpha.toFixed(3)})`);
        ctx.beginPath();
        ctx.moveTo(pTail.x, pTail.y);
        ctx.lineTo(pHead.x, pHead.y);
        ctx.lineWidth = m.size * (0.45 + (1 - norm) * 1.2);
        ctx.lineCap = 'round';
        ctx.strokeStyle = grad;
        ctx.stroke();
      }
    }

    if (!reduced.matches && !document.hidden) raf = requestAnimationFrame(render);
    else raf = 0;
  };

  const start = () => { if (!raf) { last = performance.now(); raf = requestAnimationFrame(render); } };
  const stop = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };
  document.addEventListener('visibilitychange', () => document.hidden ? stop() : start());
  window.addEventListener('pagehide', stop);
  reduced.addEventListener('change', () => { stop(); start(); });
  start();
})();
