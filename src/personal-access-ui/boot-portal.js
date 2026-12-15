/* Stage-2 3D WeftWarp Portal (织语 · 纬光虫洞) + Expanding Portal-Iris Breach into WeftMate.
   Mounts immediately after layout.js with synchronous Frame-0 paint and continuous wall-clock phase. */
(() => {
  'use strict';

  const hash = (n) => {
    const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return x - Math.floor(x);
  };
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const smoothstep = (e0, e1, x) => {
    const t = clamp01((x - e0) / (e1 - e0));
    return t * t * (3 - 2 * t);
  };

  function mount() {
    const view = document.getElementById('loading-view');
    const canvas = document.getElementById('boot-wormhole-canvas');
    if (!view || !canvas || canvas.dataset.wormholeBound) return;
    canvas.dataset.wormholeBound = '1';
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const darkQuery = matchMedia('(prefers-color-scheme: dark)');
    const isReduced = () => reduced.matches || document.documentElement.hasAttribute('data-reduced-motion');
    const isDark = () => {
      const attr = document.documentElement.dataset.theme;
      return attr ? attr === 'dark' : darkQuery.matches;
    };

    const Z_MAX = 15.5;
    const Z_MIN = 0.16;
    const RING_COUNT = 26;
    const RIBBON_COUNT = 20;
    const RIBBON_STEPS = 22;
    const STREAK_COUNT = 210;
    const BASE_SPEED = 4.6;
    const ARRIVE_MS = 1050;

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
    let arriving = false, arriveAt = 0, arriveBaseT = 0, warpOffset = 0, lastPerf = performance.now();
    let arrivalOverlay = null, arrivalTimer = 0;

    const resize = () => {
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      const nextW = canvas.clientWidth || window.innerWidth || 1280;
      const nextH = canvas.clientHeight || window.innerHeight || 800;
      const targetW = Math.max(1, Math.round(nextW * nextDpr));
      const targetH = Math.max(1, Math.round(nextH * nextDpr));
      width = nextW;
      height = nextH;
      dpr = nextDpr;
      // Only mutate canvas dimensions when actually changed — avoids ever wiping a live frame!
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const project = (angle, z, radial, dir, fx, fy, focal, bendX, bendY, twistT, spread, twistMul = 0.145) => {
      const invZ = 1 / Math.max(0.11, z);
      const depth = z / Z_MAX;
      const theta = angle + dir * (z * twistMul + twistT * 0.18);
      const worldR = 2.05 * radial * spread;
      const wx = Math.cos(theta) * worldR + bendX * depth * depth;
      const wy = Math.sin(theta) * worldR * 0.88 + bendY * depth * depth;
      return { x: fx + wx * focal * invZ, y: fy + wy * focal * invZ };
    };

    const finishArrival = () => {
      arriving = false;
      if (arrivalTimer) { clearTimeout(arrivalTimer); arrivalTimer = 0; }
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (arrivalOverlay) {
        view.prepend(canvas);
        arrivalOverlay.remove();
        arrivalOverlay = null;
      }
      const appView = document.getElementById('assistant-view');
      if (appView) appView.classList.remove('wm-portal-emerge');
    };

    const drawFrame = (now) => {
      if (view.hidden && !arriving) { raf = 0; return; }
      resize();
      const dt = Math.min(0.05, Math.max(0.001, (now - lastPerf) / 1000));
      lastPerf = now;

      const arriveP = arriving ? clamp01((now - arriveAt) / ARRIVE_MS) : 0;
      const surgeEase = smoothstep(0, 0.65, arriveP);
      let t;
      if (arriving) {
        const speedBoost = 1 + Math.pow(arriveP, 1.45) * 4.8;
        warpOffset += dt * speedBoost;
        t = arriveBaseT + warpOffset;
      } else {
        t = isReduced() ? 4.2 : ((Date.now() % 600000) / 1000);
      }

      const dark = isDark();
      const maxDim = Math.hypot(width, height);
      const centerLock = smoothstep(0, 0.42, arriveP);
      const fx = width * (0.535 - centerLock * 0.035 + Math.sin(t * 0.28) * 0.014 * (1 - centerLock));
      const fy = height * (0.485 + centerLock * 0.015 + Math.cos(t * 0.23) * 0.014 * (1 - centerLock));
      const focal = Math.min(width, height) * (0.58 + surgeEase * 0.52);
      const bendDecay = 1 - centerLock;
      const bendX = Math.sin(t * 0.38) * 1.45 * bendDecay;
      const bendY = Math.cos(t * 0.29) * 0.92 * bendDecay;
      const spread = 1 + surgeEase * 0.32;
      const farCenter = project(0, Z_MAX, 0, 1, fx, fy, focal, bendX, bendY, t, spread);

      ctx.globalCompositeOperation = 'source-over';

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
        glowA.addColorStop(0, `rgba(96, 165, 250, ${(0.28 + surgeEase * 0.16).toFixed(3)})`);
        glowA.addColorStop(0.38, 'rgba(59, 130, 246, 0.1)');
        glowA.addColorStop(1, 'rgba(0, 0, 0, 0)');
        glowB.addColorStop(0, 'rgba(139, 92, 246, 0.18)');
        glowB.addColorStop(0.45, 'rgba(56, 189, 248, 0.06)');
        glowB.addColorStop(1, 'rgba(0, 0, 0, 0)');
      } else {
        glowA.addColorStop(0, `rgba(37, 99, 235, ${(0.14 + surgeEase * 0.1).toFixed(3)})`);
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

      // 3. 20 Counter-Braiding 3D Volumetric Warp & Weft Silk Streams
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (let i = 0; i < ribbons.length; i++) {
        const r = ribbons[i];
        const pts = [];
        for (let s = 0; s <= RIBBON_STEPS; s++) {
          const z = Z_MAX - (s / RIBBON_STEPS) * (Z_MAX - (Z_MIN + 0.08));
          pts.push(project(r.angle, z, r.radial, r.dir, fx, fy, focal, bendX, bendY, t, spread));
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
        const haloA = (dark ? 0.12 : 0.075) * (1 + surgeEase * 0.45);
        halo.addColorStop(0, `rgba(${rgb}, 0)`);
        halo.addColorStop(pLo, `rgba(${rgb}, ${(haloA * 0.4).toFixed(3)})`);
        halo.addColorStop(pulse, `rgba(${rgb}, ${haloA.toFixed(3)})`);
        halo.addColorStop(pHi, `rgba(${rgb}, ${(haloA * 0.4).toFixed(3)})`);
        halo.addColorStop(1, `rgba(${rgb}, 0)`);
        ctx.strokeStyle = halo;
        ctx.lineWidth = r.weight * (4.4 + surgeEase * 1.4);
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

      // 4. 26 Depth-Sorted 3D Interwoven Weft-Portal Rings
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
            const p = project(ang, z, radScale, dir, fx, fy, focal, bendX, bendY, t, spread);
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

      // 5. Destination Portal Horizon Caustic
      const portalShift = (13 + Math.sin(t * 1.2) * 2.2) * (1 + surgeEase * 1.4);
      const horizonRad = 28 * (1 + surgeEase * 1.6);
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
        drawHorizon(farCenter.x - portalShift, farCenter.y, horizonRad, 'rgba(226, 238, 255, 0.16)');
        drawHorizon(farCenter.x + portalShift, farCenter.y, horizonRad, 'rgba(96, 165, 250, 0.24)');
      } else {
        drawHorizon(farCenter.x - portalShift, farCenter.y, horizonRad, 'rgba(37, 99, 235, 0.08)');
        drawHorizon(farCenter.x + portalShift, farCenter.y, horizonRad, 'rgba(14, 165, 233, 0.11)');
      }

      // 6. 210 Hyperspace Light Streaks & Cinema Foreground Bokeh (radial forward perspective!)
      const zRange = Z_MAX - Z_MIN;
      const streakBoost = arriving ? (1 + surgeEase * 3.4) : 1;
      for (let i = 0; i < streaks.length; i++) {
        const s = streaks[i];
        const travel = (s.zPhase - (t * BASE_SPEED * 0.92 * s.speedMul) / zRange);
        const frac = ((travel % 1) + 1) % 1;
        const zHead = Z_MIN + frac * zRange;
        const norm = frac;
        const pHead = project(s.angle, zHead, s.radial, s.dir, fx, fy, focal, bendX, bendY, t, spread, 0.032);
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
          const zTail = Math.min(Z_MAX, zHead + (0.55 + (1 - norm) * 1.65) * streakBoost);
          const pTail = project(s.angle, zTail, s.radial, s.dir, fx, fy, focal, bendX, bendY, t, spread, 0.032);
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

      // 7. SIGNATURE ARRIVAL: Expanding Portal-Iris Cutout Directly Into Live WeftMate!
      if (arriving && arriveP > 0.22) {
        const irisT = smoothstep(0.22, 0.98, arriveP);
        const irisR = Math.pow(irisT, 1.45) * (maxDim * 0.86);
        if (irisR > 1) {
          const feather = Math.max(46, irisR * 0.34);
          const innerR = Math.max(0, irisR - feather);

          // Punch soft-feathered portal mouth out of the wormhole canvas to reveal WeftMate inside
          ctx.save();
          ctx.globalCompositeOperation = 'destination-out';
          const hole = ctx.createRadialGradient(fx, fy, innerR, fx, fy, irisR + feather * 0.45);
          hole.addColorStop(0, 'rgba(0, 0, 0, 1)');
          hole.addColorStop(0.68, 'rgba(0, 0, 0, 0.94)');
          hole.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = hole;
          ctx.beginPath();
          ctx.arc(fx, fy, irisR + feather * 0.45, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();

          // Luminous refractive portal shock-ring sweeping outward across the screen
          const rimFade = Math.sin(clamp01(irisT) * Math.PI);
          if (rimFade > 0.01) {
            ctx.save();
            ctx.globalCompositeOperation = 'source-over';
            const rimOuter = irisR + feather * 0.55;
            const rimInner = Math.max(0, irisR - feather * 0.45);
            const rim = ctx.createRadialGradient(fx, fy, rimInner, fx, fy, rimOuter);
            if (dark) {
              rim.addColorStop(0, 'rgba(96, 165, 250, 0)');
              rim.addColorStop(0.45, `rgba(125, 211, 252, ${(rimFade * 0.38).toFixed(3)})`);
              rim.addColorStop(0.64, `rgba(240, 248, 255, ${(rimFade * 0.48).toFixed(3)})`);
              rim.addColorStop(0.82, `rgba(167, 139, 250, ${(rimFade * 0.22).toFixed(3)})`);
              rim.addColorStop(1, 'rgba(0, 0, 0, 0)');
            } else {
              rim.addColorStop(0, 'rgba(37, 99, 235, 0)');
              rim.addColorStop(0.45, `rgba(56, 189, 248, ${(rimFade * 0.24).toFixed(3)})`);
              rim.addColorStop(0.64, `rgba(37, 99, 235, ${(rimFade * 0.32).toFixed(3)})`);
              rim.addColorStop(0.82, `rgba(99, 102, 241, ${(rimFade * 0.14).toFixed(3)})`);
              rim.addColorStop(1, 'rgba(255, 255, 255, 0)');
            }
            ctx.fillStyle = rim;
            ctx.beginPath();
            ctx.arc(fx, fy, rimOuter, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }

      if (arriving && arriveP >= 1) { finishArrival(); return; }
      if (!isReduced() && !document.hidden && (!view.hidden || arriving)) {
        raf = requestAnimationFrame(drawFrame);
      } else {
        raf = 0;
      }
    };

    const start = () => {
      if (view.hidden) return;
      finishArrival();
      lastPerf = performance.now();
      drawFrame(lastPerf); // Synchronous Frame-0 paint — zero blank flash!
    };
    const stop = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };

    let wasVisible = !view.hidden;
    const triggerArrival = () => {
      if (isReduced() || document.hidden) { stop(); return; }
      finishArrival();
      arriving = true;
      arriveAt = performance.now();
      arriveBaseT = (Date.now() % 600000) / 1000;
      warpOffset = 0;
      lastPerf = arriveAt;

      const overlay = document.createElement('div');
      overlay.className = 'wm-wormhole-arrival';
      overlay.setAttribute('aria-hidden', 'true');
      const sigClone = view.querySelector('.wm-editorial-sig')?.cloneNode(true);
      overlay.append(canvas);
      if (sigClone) overlay.append(sigClone);
      document.body.append(overlay);
      arrivalOverlay = overlay;

      const appView = document.getElementById('assistant-view');
      if (appView && !appView.hidden) {
        appView.classList.remove('wm-portal-emerge');
        void appView.offsetWidth;
        appView.classList.add('wm-portal-emerge');
      }

      // Draw arrival Frame 0 SYNCHRONOUSLY so the portal starts 100% seamless with zero flash!
      drawFrame(arriveAt);
      arrivalTimer = setTimeout(finishArrival, ARRIVE_MS + 90);
    };

    new MutationObserver(() => {
      const nowVisible = !view.hidden;
      if (wasVisible && !nowVisible) triggerArrival();
      else if (nowVisible) start();
      wasVisible = nowVisible;
    }).observe(view, { attributes: true, attributeFilter: ['hidden'] });

    window.addEventListener('resize', () => { if (!view.hidden || arriving) drawFrame(performance.now()); });
    document.addEventListener('visibilitychange', () => document.hidden ? stop() : start());
    start();
  }

  globalThis.WeftBootPortal = { mount };
  // Mount immediately right after layout.js populates #loading-view so Frame 0 paints before remaining scripts run!
  mount();
})();
