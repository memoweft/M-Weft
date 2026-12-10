/* Desktop neural female voice read-aloud, interactive voice call overlay, and voice settings. */
(() => {
  'use strict';

  const STORAGE_KEY = 'weftmate.desktop.voice.v1';
  const VOICES = [
    { id: 'xiaoxiao-warm', label: '晓晓 · 温柔', tag: '温暖亲切', description: '细腻自然、有呼吸停顿感，适合日常陪伴与长文倾听', sample: '你好呀，我是晓晓。今天有什么想和我聊聊，或者交给我去办的吗？' },
    { id: 'xiaoyi-lively', label: '晓伊 · 灵动', tag: '轻快少女', description: '明亮灵动、口语语气自然，适合实时语音对话', sample: '嗨！我是晓伊，随时都在，直接开口跟我说就好啦。' },
    { id: 'xiaoyi-soft', label: '晓伊 · 轻柔', tag: '柔和软甜', description: '语速放缓、温柔放松，适合轻松闲聊与倾听', sample: '慢一点也没关系，我在这里安静听你说。' },
    { id: 'xiaoxiao-calm', label: '晓晓 · 舒缓', tag: '从容安静', description: '低柔沉稳、不疾不徐，适合晚间阅读与深度思考', sample: '夜深了，重要的事情我已经帮你整理好了，放心休息吧。' },
  ];
  const SPEEDS = [
    { value: 0.9, label: '舒缓 · 0.9x' },
    { value: 1.0, label: '自然 · 1.0x' },
    { value: 1.1, label: '轻快 · 1.1x' },
  ];

  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      const voiceId = VOICES.some(v => v.id === raw.voiceId) ? raw.voiceId : VOICES[0].id;
      const speed = SPEEDS.some(s => s.value === Number(raw.speed)) ? Number(raw.speed) : 1.0;
      return { voiceId, speed, autoRead: raw.autoRead === true };
    } catch {
      return { voiceId: VOICES[0].id, speed: 1.0, autoRead: false };
    }
  }

  function savePrefs(prefs) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)); } catch { /* ignore */ }
  }

  function splitSpeechSentences(raw) {
    const clean = String(raw || '')
      .replace(/```[\s\S]*?```/g, '。代码片段已略过。')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/https?:\/\/[^\s)]+/g, '')
      .replace(/^[#>*\-\d.]+\s+/gm, '')
      .replace(/[*_~|]/g, '')
      .trim();
    if (!clean) return [];
    const parts = clean.split(/(?<=[。！？!?；;\n])\s*/).map(s => s.trim()).filter(Boolean);
    const merged = [];
    let buf = '';
    for (const part of parts) {
      if ((buf + part).length <= 160) {
        buf = buf ? `${buf} ${part}` : part;
      } else {
        if (buf) merged.push(buf);
        if (part.length <= 220) buf = part;
        else {
          for (let i = 0; i < part.length; i += 180) merged.push(part.slice(i, i + 180));
          buf = '';
        }
      }
    }
    if (buf) merged.push(buf);
    return merged.slice(0, 24);
  }

  function encodeWavBase64(chunks, sampleRate) {
    const total = chunks.reduce((acc, item) => acc + item.length, 0);
    if (!total) return '';
    const targetRate = 16000;
    const ratio = sampleRate > targetRate ? sampleRate / targetRate : 1;
    const outSamples = Math.max(1, Math.floor(total / ratio));
    const buffer = new ArrayBuffer(44 + outSamples * 2);
    const view = new DataView(buffer);
    const writeAscii = (offset, str) => { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); };
    const finalRate = ratio > 1 ? targetRate : sampleRate;
    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + outSamples * 2, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, finalRate, true);
    view.setUint32(28, finalRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, outSamples * 2, true);

    const flat = new Float32Array(total);
    let pos = 0;
    for (const c of chunks) { flat.set(c, pos); pos += c.length; }
    for (let i = 0; i < outSamples; i++) {
      const idx = Math.min(total - 1, Math.floor(i * ratio));
      const s = Math.max(-1, Math.min(1, flat[idx]));
      view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  function speakerSvg(playing = false) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'wm-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = playing
      ? '<rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor"/>'
      : '<path d="M11 5L6.5 9H3.5v6h3L11 19V5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M15.5 8.5a5 5 0 010 7M18.5 6a8.5 8.5 0 010 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>';
    return svg;
  }

  let activeCore = null;
  let activeUi = null;
  let prefs = loadPrefs();
  let playback = null;
  const speakButtons = new Set();

  function syncSpeakButtons() {
    for (const btn of [...speakButtons]) {
      if (!btn.isConnected) { speakButtons.delete(btn); continue; }
      const active = playback && playback.key === btn.dataset.voiceKey;
      btn.dataset.speaking = String(!!active);
      btn.setAttribute('aria-pressed', String(!!active));
      const label = active ? '停止朗读' : '朗读回复';
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.replaceChildren(speakerSvg(!!active));
    }
  }

  function stopPlayback() {
    if (!playback) return;
    const prev = playback;
    playback = null;
    prev.cancelled = true;
    try { prev.audio?.pause(); if (prev.audio) prev.audio.src = ''; } catch { /* ignore */ }
    if (prev.objectUrl) { try { URL.revokeObjectURL(prev.objectUrl); } catch { /* ignore */ } }
    try { globalThis.speechSynthesis?.cancel(); } catch { /* ignore */ }
    syncSpeakButtons();
    prev.onDone?.();
  }

  function browserFallbackSpeak(text, state) {
    return new Promise((resolve) => {
      if (!globalThis.speechSynthesis || typeof globalThis.SpeechSynthesisUtterance !== 'function' || state.cancelled) {
        resolve(false);
        return;
      }
      try {
        globalThis.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = 'zh-CN';
        utter.rate = prefs.speed || 1.0;
        const voices = globalThis.speechSynthesis.getVoices?.() || [];
        const female = voices.find(v => /zh/i.test(v.lang) && /xiaoxiao|xiaoyi|huihui|yaoyao|tingting|female/i.test(v.name))
          || voices.find(v => /zh/i.test(v.lang));
        if (female) utter.voice = female;
        utter.onend = () => resolve(true);
        utter.onerror = () => resolve(false);
        globalThis.speechSynthesis.speak(utter);
      } catch {
        resolve(false);
      }
    });
  }

  async function speakText(text, { key = 'manual', voiceId = prefs.voiceId, speed = prefs.speed, onSentence, onDone } = {}) {
    if (!activeCore) return;
    stopPlayback();
    const sentences = splitSpeechSentences(text);
    if (!sentences.length) { onDone?.(); return; }
    const state = { key, cancelled: false, audio: null, objectUrl: null, onDone };
    playback = state;
    syncSpeakButtons();

    const fetchSentence = (sentence) => activeCore.accessApi('/voice/synthesize', {
      method: 'POST',
      protectedWrite: true,
      body: { text: sentence, voiceId, speed },
      timeoutMs: 12000,
    }).catch(() => null);

    let nextPromise = fetchSentence(sentences[0]);
    for (let i = 0; i < sentences.length; i++) {
      if (state.cancelled || playback !== state) break;
      const currentSentence = sentences[i];
      onSentence?.(currentSentence, i, sentences.length);
      const currentResult = await nextPromise;
      if (i + 1 < sentences.length && !state.cancelled) {
        nextPromise = fetchSentence(sentences[i + 1]);
      }
      if (state.cancelled || playback !== state) break;
      if (currentResult?.audioBase64) {
        const binary = atob(currentResult.audioBase64);
        const bytes = new Uint8Array(binary.length);
        for (let b = 0; b < binary.length; b++) bytes[b] = binary.charCodeAt(b);
        const blob = new Blob([bytes], { type: currentResult.contentType || 'audio/mpeg' });
        const url = URL.createObjectURL(blob);
        state.objectUrl = url;
        const audio = new Audio(url);
        state.audio = audio;
        await new Promise((resolve) => {
          audio.onended = resolve;
          audio.onerror = resolve;
          audio.play().catch(resolve);
        });
        URL.revokeObjectURL(url);
        if (state.objectUrl === url) state.objectUrl = null;
      } else {
        const ok = await browserFallbackSpeak(currentSentence, state);
        if (!ok && i === 0 && activeUi) activeUi.toast('当前语音服务暂不可用，请检查网络连接');
        if (!ok) break;
      }
    }
    if (playback === state) {
      playback = null;
      syncSpeakButtons();
      onDone?.();
    }
  }

  function createSpeakAction({ id, event, local, core, notice }) {
    activeCore = core || activeCore;
    const key = `${id}:${event.seq}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'message-action voice-speak-action';
    btn.dataset.voiceKey = key;
    btn.dataset.speaking = String(!!(playback && playback.key === key));
    btn.setAttribute('aria-pressed', btn.dataset.speaking);
    const label = playback?.key === key ? '停止朗读' : '朗读回复';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.append(speakerSvg(playback?.key === key));
    btn.addEventListener('click', async () => {
      if (playback && playback.key === key) {
        stopPlayback();
        return;
      }
      try {
        const full = local ? event : await core.completeMessageEvent(id, event);
        const plain = globalThis.WeftUiCore?.messagePlainText ? WeftUiCore.messagePlainText(full.data?.text || '') : (full.data?.text || '');
        await speakText(plain, { key });
      } catch {
        notice?.('无法读取朗读内容，请重试');
      }
    });
    speakButtons.add(btn);
    return btn;
  }

  function mountVoiceSettings(target, ui) {
    target.replaceChildren();
    const intro = ui.element('p', 'muted voice-settings-intro', '精选四种自然拟人女声音色，支持消息逐句流式朗读与免提实时语音通话。');
    target.append(intro);

    const presetGroup = ui.element('section', 'settings-group');
    presetGroup.append(ui.element('h3', 'settings-group-title', '女声音色'));
    const grid = ui.element('div', 'voice-preset-grid');
    const renderCards = () => {
      grid.replaceChildren();
      for (const voice of VOICES) {
        const selected = prefs.voiceId === voice.id;
        const card = ui.element('div', `voice-preset-card${selected ? ' is-selected' : ''}`);
        card.setAttribute('role', 'radio');
        card.setAttribute('aria-checked', String(selected));
        card.tabIndex = 0;
        const head = ui.element('div', 'voice-preset-head');
        const titleWrap = ui.element('div', 'voice-preset-title');
        titleWrap.append(ui.element('strong', '', voice.label), ui.element('span', 'voice-preset-tag', voice.tag));
        const previewBtn = ui.element('button', 'button secondary small voice-preview-btn', playback?.key === `preview:${voice.id}` ? '停止' : '试听');
        previewBtn.type = 'button';
        previewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (playback?.key === `preview:${voice.id}`) {
            stopPlayback();
            renderCards();
            return;
          }
          void speakText(voice.sample, {
            key: `preview:${voice.id}`,
            voiceId: voice.id,
            speed: prefs.speed,
            onDone: () => { if (grid.isConnected) renderCards(); },
          });
          renderCards();
        });
        head.append(titleWrap, previewBtn);
        const desc = ui.element('p', 'muted voice-preset-desc', voice.description);
        card.append(head, desc);
        const choose = () => {
          if (prefs.voiceId === voice.id) return;
          prefs = { ...prefs, voiceId: voice.id };
          savePrefs(prefs);
          renderCards();
          syncCallVoicePills();
        };
        card.addEventListener('click', choose);
        card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); } });
        grid.append(card);
      }
    };
    renderCards();
    presetGroup.append(grid);
    target.append(presetGroup);

    const optionsGroup = ui.element('section', 'settings-group');
    optionsGroup.append(ui.element('h3', 'settings-group-title', '朗读偏好'));
    const optionsCard = ui.element('div', 'settings-group-card');

    const speedSelect = ui.element('select');
    speedSelect.setAttribute('aria-label', '朗读语速');
    for (const item of SPEEDS) {
      const opt = new Option(item.label, String(item.value));
      if (item.value === prefs.speed) opt.selected = true;
      speedSelect.append(opt);
    }
    speedSelect.addEventListener('change', () => {
      prefs = { ...prefs, speed: Number(speedSelect.value) || 1.0 };
      savePrefs(prefs);
    });
    const speedRow = globalThis.WeftSettingsControls.row('语速调节', '默认采用舒缓自然的口语节奏，可根据听感微调。', speedSelect);

    const autoToggle = ui.element('input');
    autoToggle.type = 'checkbox';
    autoToggle.checked = prefs.autoRead;
    autoToggle.setAttribute('aria-label', '自动朗读新回复');
    globalThis.WeftSettingsControls.toggle(autoToggle);
    autoToggle.addEventListener('change', () => {
      prefs = { ...prefs, autoRead: autoToggle.checked };
      savePrefs(prefs);
    });
    const autoRow = globalThis.WeftSettingsControls.row('自动朗读助手回复', '开启后，每次助手完成回复时会自动用当前女声朗读。', autoToggle);

    optionsCard.append(speedRow, autoRow);
    if (globalThis.WeftSettingsControls?.select) globalThis.WeftSettingsControls.select(speedSelect);
    optionsGroup.append(optionsCard);
    target.append(optionsGroup);
  }

  let voiceBar = null;
  let callState = null;

  function currentVoiceObj() {
    return VOICES.find(v => v.id === prefs.voiceId) || VOICES[0];
  }

  function syncCallVoicePills() {
    if (!voiceBar) return;
    const btn = voiceBar.querySelector('.inline-voice-speaker-btn');
    if (btn) {
      const label = btn.querySelector('.inline-voice-speaker-label');
      if (label) label.textContent = currentVoiceObj().label;
    }
  }

  globalThis.WeftVoice = {
    VOICES,
    createSpeakAction,
    speakText,
    stopPlayback,
    getPrefs: () => ({ ...prefs }),
  };

  globalThis.WeftUiComponents.factories.voice = (core, ui) => {
    activeCore = core;
    activeUi = ui;
    let lastAutoSpokenKey = '';

    function setCallPhase(phase, hintText) {
      if (!voiceBar || !callState) return;
      callState.phase = phase;
      voiceBar.dataset.phase = phase;
      const form = ui.byId('message-form');
      if (form) form.dataset.voicePhase = phase;
      const badge = voiceBar.querySelector('.inline-voice-status');
      const whisper = voiceBar.querySelector('.inline-voice-whisper');
      const speakerShort = currentVoiceObj().label.split(' · ')[0] || '助手';
      const labels = {
        listening: '正在倾听',
        transcribing: '正在识别…',
        thinking: '正在思考…',
        speaking: `${speakerShort}正在说话`,
        muted: '已静音',
      };
      if (badge) badge.textContent = labels[phase] || '实时语音';
      if (whisper && hintText !== undefined) whisper.textContent = hintText;
      const actionBtn = voiceBar.querySelector('.inline-voice-action');
      if (actionBtn) {
        actionBtn.title = phase === 'speaking' ? '打断并继续说' : '立即发送本句';
        actionBtn.setAttribute('aria-label', phase === 'speaking' ? '打断并继续说' : '立即发送本句');
      }
    }

    function stopRibbonLoop() {
      if (callState?.ribbonRaf) {
        cancelAnimationFrame(callState.ribbonRaf);
        callState.ribbonRaf = 0;
      }
    }

    function startRibbonLoop() {
      stopRibbonLoop();
      const canvas = voiceBar?.querySelector('.inline-voice-canvas');
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      let t = 0;
      let smoothAmp = 0.08;
      const draw = () => {
        if (!callState?.open || !canvas.isConnected) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(160, canvas.clientWidth || 320);
        const h = Math.max(36, canvas.clientHeight || 44);
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
          canvas.width = Math.round(w * dpr);
          canvas.height = Math.round(h * dpr);
        }
        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, w, h);

        const phase = callState.phase || 'listening';
        const dark = document.documentElement.dataset.theme === 'dark';
        const targetAmp = phase === 'muted' ? 0.05
          : phase === 'speaking' ? 0.56 + 0.30 * Math.sin(t * 5.2) * Math.cos(t * 2.7)
          : phase === 'thinking' || phase === 'transcribing' ? 0.42 + 0.16 * Math.sin(t * 3.1)
          : Math.max(0.38 + 0.14 * Math.sin(t * 1.9), Math.min(1, (callState.liveLevel || 0.12) * 1.35));
        smoothAmp += (targetAmp - smoothAmp) * 0.16;
        t += phase === 'muted' ? 0.012 : phase === 'speaking' ? 0.072 : phase === 'thinking' ? 0.055 : 0.044;

        // Weft Silk Ribbon palette matching Android's 星夜经纬 / 纸墨经纬 aesthetic
        const palettes = {
          listening: dark
            ? ['rgba(96, 165, 250, 0.88)', 'rgba(129, 140, 248, 0.62)', 'rgba(56, 189, 248, 0.44)']
            : ['rgba(37, 99, 235, 0.82)', 'rgba(99, 102, 241, 0.56)', 'rgba(14, 165, 233, 0.42)'],
          transcribing: dark
            ? ['rgba(167, 139, 250, 0.90)', 'rgba(129, 140, 248, 0.60)', 'rgba(196, 181, 253, 0.42)']
            : ['rgba(124, 58, 237, 0.84)', 'rgba(99, 102, 241, 0.56)', 'rgba(168, 85, 247, 0.38)'],
          thinking: dark
            ? ['rgba(196, 181, 253, 0.90)', 'rgba(139, 92, 246, 0.64)', 'rgba(96, 165, 250, 0.42)']
            : ['rgba(109, 40, 217, 0.82)', 'rgba(139, 92, 246, 0.54)', 'rgba(59, 130, 246, 0.38)'],
          speaking: dark
            ? ['rgba(94, 234, 212, 0.92)', 'rgba(167, 139, 250, 0.66)', 'rgba(56, 189, 248, 0.48)']
            : ['rgba(15, 118, 110, 0.86)', 'rgba(124, 58, 237, 0.55)', 'rgba(14, 165, 233, 0.44)'],
          muted: dark
            ? ['rgba(148, 163, 184, 0.36)', 'rgba(148, 163, 184, 0.22)', 'rgba(148, 163, 184, 0.14)']
            : ['rgba(100, 116, 139, 0.36)', 'rgba(100, 116, 139, 0.22)', 'rgba(100, 116, 139, 0.14)'],
        };
        const colors = palettes[phase] || palettes.listening;
        const midY = h / 2;
        const maxSwing = h * 0.38;

        for (let s = 2; s >= 0; s--) {
          ctx.beginPath();
          const freq = 0.017 + s * 0.0055;
          const speed = (s % 2 === 0 ? 1 : -0.82) * (1 + s * 0.24);
          const phaseShift = s * 1.35;
          const amp = maxSwing * smoothAmp * (1 - s * 0.24);
          for (let x = 0; x <= w; x += 3) {
            const norm = x / w;
            const envelope = Math.sin(norm * Math.PI);
            const envPow = envelope * envelope;
            const y = midY + Math.sin(x * freq + t * speed + phaseShift) * amp * envPow
              + Math.cos(x * freq * 1.9 - t * speed * 1.3) * amp * 0.32 * envPow;
            if (x === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = colors[s];
          ctx.lineWidth = s === 0 ? 2.4 : s === 1 ? 1.7 : 1.2;
          ctx.lineCap = 'round';
          ctx.stroke();
        }
        ctx.restore();
        callState.ribbonRaf = requestAnimationFrame(draw);
      };
      callState.ribbonRaf = requestAnimationFrame(draw);
    }

    function stopCallAudioCapture() {
      if (!callState) return;
      clearTimeout(callState.maxTimer);
      callState.liveLevel = 0.08;
      try { callState.recognition?.stop(); } catch { /* ignore */ }
      try { callState.processor?.disconnect(); } catch { /* ignore */ }
      try { callState.sourceNode?.disconnect(); } catch { /* ignore */ }
      try { callState.sink?.disconnect(); } catch { /* ignore */ }
      try { callState.stream?.getTracks().forEach(t => t.stop()); } catch { /* ignore */ }
      try { void callState.audioCtx?.close(); } catch { /* ignore */ }
      callState.processor = callState.sourceNode = callState.sink = callState.stream = callState.audioCtx = callState.recognition = null;
    }

    async function dispatchCallUtterance(text) {
      const cleaned = String(text || '').trim();
      if (!callState || !callState.open) return;
      if (!cleaned) {
        if (!callState.muted) void beginCallListening();
        return;
      }
      setCallPhase('thinking', `“${cleaned}”`);
      const beforeEvents = core.timelineEventsForContext?.() || [];
      const baselineSeq = beforeEvents.reduce((max, ev) => Math.max(max, Number.isFinite(ev?.seq) ? ev.seq : -1), -1);
      const input = ui.byId('message-text');
      input.value = cleaned;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      try {
        await core.sendDraft();
      } catch (err) {
        if (!callState?.open) return;
        ui.toast(core.failureMessage?.(err) || '消息未发出，请重试');
        if (!callState.muted) void beginCallListening();
        return;
      }
      callState.waitingBaselineSeq = baselineSeq;
      callState.waitingStartedAt = Date.now();
    }

    async function finishCallRecording(transcribe = true) {
      if (!callState || !callState.open) return;
      const chunks = callState.chunks || [];
      const sampleRate = callState.sampleRate || 48000;
      const hadSpeech = callState.speechDetected;
      stopCallAudioCapture();
      if (!transcribe || !chunks.length || !hadSpeech) {
        if (callState?.open && !callState.muted) void beginCallListening();
        return;
      }
      setCallPhase('transcribing', '正在识别刚才说的话…');
      const audioBase64 = encodeWavBase64(chunks, sampleRate);
      if (!audioBase64) {
        if (callState?.open && !callState.muted) void beginCallListening();
        return;
      }
      try {
        const res = await core.accessApi('/speech/transcribe', {
          method: 'POST',
          protectedWrite: true,
          body: { audioBase64, language: 'auto' },
          timeoutMs: 60000,
        });
        if (!callState?.open) return;
        const text = String(res?.text || '').trim();
        if (text) await dispatchCallUtterance(text);
        else if (!callState.muted) {
          setCallPhase('listening', '没听清，请直接继续说…');
          void beginCallListening();
        }
      } catch {
        if (callState?.open && !callState.muted) {
          setCallPhase('listening', '识别未完成，请再说一次…');
          void beginCallListening();
        }
      }
    }

    async function beginCallListening() {
      if (!callState || !callState.open || callState.muted) {
        if (callState?.muted) setCallPhase('muted', '麦克风已静音 · 点击麦克风继续对话');
        return;
      }
      stopCallAudioCapture();
      let localAsrReady = false;
      try {
        const status = await core.accessApi('/speech/status');
        localAsrReady = !!(status?.available && (status.phase === 'ready' || status.phase === 'standby'));
        if (status?.available && status.phase === 'unprepared') {
          void core.accessApi('/speech/prepare', { method: 'POST', protectedWrite: true, body: { action: 'prepare' } }).catch(() => {});
        }
      } catch { localAsrReady = false; }
      if (!callState?.open || callState.muted) return;

      const SpeechRec = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
      if (!localAsrReady && SpeechRec) {
        const rec = new SpeechRec();
        rec.lang = 'zh-CN';
        rec.interimResults = true;
        rec.continuous = false;
        callState.recognition = rec;
        let finalTranscript = '';
        setCallPhase('listening', '直接开口说话，停顿自动发送 · 轻点波形立即发送');
        rec.onresult = (event) => {
          let interim = '';
          for (let i = event.resultIndex; i < event.results.length; i++) {
            if (event.results[i].isFinal) finalTranscript += event.results[i][0].transcript;
            else interim += event.results[i][0].transcript;
          }
          const preview = (finalTranscript + interim).trim();
          callState.liveLevel = preview ? 0.55 : 0.14;
          if (preview && voiceBar) {
            const whisper = voiceBar.querySelector('.inline-voice-whisper');
            if (whisper) whisper.textContent = `“${preview}”`;
          }
        };
        rec.onend = () => {
          if (!callState?.open || callState.phase !== 'listening') return;
          if (finalTranscript.trim()) void dispatchCallUtterance(finalTranscript.trim());
          else if (!callState.muted) void beginCallListening();
        };
        rec.onerror = () => {
          if (callState?.open && !callState.muted) setCallPhase('listening', '请检查麦克风权限或点击波形重试');
        };
        try { rec.start(); return; } catch { /* fall through to getUserMedia */ }
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        setCallPhase('muted', '当前环境无法访问麦克风，仍可在右侧切换女声音色');
        return;
      }
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      } catch {
        if (callState?.open) setCallPhase('muted', '未获得麦克风权限，请在系统设置中允许访问');
        return;
      }
      if (!callState?.open || callState.muted) {
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const audioCtx = new AudioCtx();
      const sourceNode = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      const sink = audioCtx.createGain();
      sink.gain.value = 0;
      const chunks = [];
      callState.stream = stream;
      callState.audioCtx = audioCtx;
      callState.sourceNode = sourceNode;
      callState.processor = processor;
      callState.sink = sink;
      callState.chunks = chunks;
      callState.sampleRate = audioCtx.sampleRate || 48000;
      callState.speechDetected = false;
      let lastVoiceAt = 0;
      const startedAt = Date.now();

      processor.onaudioprocess = (event) => {
        if (!callState?.open || callState.phase !== 'listening') return;
        const data = event.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(data));
        let sum = 0;
        for (let i = 0; i < data.length; i += 4) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / (data.length / 4));
        callState.liveLevel = Math.min(1, Math.max(0.09, rms * 10));
        const now = Date.now();
        if (rms > 0.018) {
          callState.speechDetected = true;
          lastVoiceAt = now;
        } else if (callState.speechDetected && now - lastVoiceAt > 1150 && now - startedAt > 1400) {
          void finishCallRecording(true);
        }
      };
      sourceNode.connect(processor);
      processor.connect(sink);
      sink.connect(audioCtx.destination);
      setCallPhase('listening', localAsrReady ? '直接开口说话，停顿自动发送 · 轻点波形立即发送' : '正在倾听，说完轻点波形立即发送');
      callState.maxTimer = setTimeout(() => {
        if (callState?.open && callState.phase === 'listening') void finishCallRecording(true);
      }, 45000);
    }

    function handleWaveTap() {
      if (!callState?.open) return;
      if (callState.phase === 'speaking') {
        stopPlayback();
        if (!callState.muted) void beginCallListening();
      } else if (callState.phase === 'listening') {
        if (callState.recognition) { try { callState.recognition.stop(); } catch { /* ignore */ } }
        else if (callState.chunks?.length) { callState.speechDetected = true; void finishCallRecording(true); }
      }
    }

    function onGlobalEsc(event) {
      if (event.key === 'Escape' && callState?.open) {
        event.preventDefault();
        closeVoiceCall();
      }
    }

    function closeVoiceCall() {
      if (!callState) return;
      callState.open = false;
      stopRibbonLoop();
      stopCallAudioCapture();
      stopPlayback();
      callState = null;
      document.removeEventListener('keydown', onGlobalEsc, true);
      const form = ui.byId('message-form');
      if (form) {
        form.classList.remove('is-voice-live');
        delete form.dataset.voicePhase;
      }
      if (voiceBar) voiceBar.hidden = true;
      ui.byId('voice-call-trigger')?.setAttribute('aria-expanded', 'false');
      ui.byId('message-text')?.focus();
    }

    function ensureInlineVoiceBar() {
      if (voiceBar && voiceBar.isConnected) return voiceBar;
      const form = ui.byId('message-form');
      if (!form) return null;
      const bar = ui.element('div', 'inline-voice-bar');
      bar.id = 'inline-voice-bar';
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', '实时语音对话');
      bar.hidden = true;

      const top = ui.element('div', 'inline-voice-top');
      const statusPill = ui.element('div', 'inline-voice-status-pill');
      statusPill.append(ui.element('span', 'inline-voice-dot'), ui.element('span', 'inline-voice-status', '正在倾听'));
      const whisper = ui.element('p', 'inline-voice-whisper', '直接开口说话，停顿自动发送');

      const speakerBtn = ui.element('button', 'inline-voice-speaker-btn');
      speakerBtn.type = 'button';
      speakerBtn.setAttribute('aria-haspopup', 'menu');
      speakerBtn.title = '切换女声音色';
      speakerBtn.append(
        ui.element('span', 'inline-voice-speaker-label', currentVoiceObj().label),
        globalThis.WeftIcons.create('chevron', 14),
      );
      speakerBtn.addEventListener('click', () => {
        const entries = VOICES.map(voice => ({
          name: `${voice.label} · ${voice.tag}`,
          checked: prefs.voiceId === voice.id,
          action: () => {
            prefs = { ...prefs, voiceId: voice.id };
            savePrefs(prefs);
            syncCallVoicePills();
            if (callState?.phase === 'speaking') {
              stopPlayback();
              void speakText(voice.sample, {
                key: 'voice-call-preview',
                voiceId: voice.id,
                speed: prefs.speed,
                onDone: () => { if (callState?.open && !callState.muted) void beginCallListening(); },
              });
            }
          },
        }));
        entries.push({ separator: true }, {
          name: '更多语音与语速设置…',
          icon: 'settings',
          action: () => { closeVoiceCall(); ui.openSettings?.('voice'); },
        });
        globalThis.WeftPopover?.openMenu(speakerBtn, entries, { label: '切换女声音色' });
      });
      top.append(statusPill, whisper, speakerBtn);

      const main = ui.element('div', 'inline-voice-main');
      const waveBtn = ui.element('button', 'inline-voice-wave-btn');
      waveBtn.type = 'button';
      waveBtn.setAttribute('aria-label', '实时声波：点击立即发送或打断');
      waveBtn.title = '点击立即发送当前语音或打断播报';
      const canvas = document.createElement('canvas');
      canvas.className = 'inline-voice-canvas';
      waveBtn.append(canvas);
      waveBtn.addEventListener('click', handleWaveTap);

      const controls = ui.element('div', 'inline-voice-controls');
      const muteBtn = ui.element('button', 'inline-voice-btn inline-voice-mute');
      muteBtn.type = 'button';
      muteBtn.setAttribute('aria-label', '静音麦克风');
      muteBtn.title = '静音 / 恢复麦克风';
      muteBtn.append(globalThis.WeftIcons.create('mic', 18));
      muteBtn.addEventListener('click', () => {
        if (!callState) return;
        callState.muted = !callState.muted;
        muteBtn.classList.toggle('is-muted', callState.muted);
        muteBtn.setAttribute('aria-pressed', String(callState.muted));
        if (callState.muted) {
          stopCallAudioCapture();
          setCallPhase('muted', '麦克风已静音 · 点击麦克风恢复倾听');
        } else {
          stopPlayback();
          void beginCallListening();
        }
      });

      const actionBtn = ui.element('button', 'inline-voice-btn inline-voice-action');
      actionBtn.type = 'button';
      actionBtn.setAttribute('aria-label', '立即发送本句');
      actionBtn.title = '立即发送本句';
      actionBtn.append(globalThis.WeftIcons.create('send', 18));
      actionBtn.addEventListener('click', handleWaveTap);

      const exitBtn = ui.element('button', 'inline-voice-exit');
      exitBtn.type = 'button';
      exitBtn.setAttribute('aria-label', '退出语音模式');
      exitBtn.title = '退出语音，切回键盘输入 (Esc)';
      exitBtn.append(globalThis.WeftIcons.create('deny', 16), ui.element('span', '', '退出'));
      exitBtn.addEventListener('click', closeVoiceCall);

      controls.append(muteBtn, actionBtn, exitBtn);
      main.append(waveBtn, controls);
      bar.append(top, main);
      form.append(bar);
      voiceBar = bar;
      return bar;
    }

    function openVoiceCall() {
      if (ui.byId('message-text')?.disabled) return;
      if (callState?.open) { closeVoiceCall(); return; }
      stopPlayback();
      const bar = ensureInlineVoiceBar();
      const form = ui.byId('message-form');
      if (!bar || !form) return;
      const muteBtn = bar.querySelector('.inline-voice-mute');
      muteBtn?.classList.remove('is-muted');
      muteBtn?.setAttribute('aria-pressed', 'false');
      callState = { open: true, phase: 'listening', muted: false, waitingBaselineSeq: null, liveLevel: 0.12, ribbonRaf: 0 };
      syncCallVoicePills();
      bar.hidden = false;
      form.classList.add('is-voice-live');
      ui.byId('voice-call-trigger')?.setAttribute('aria-expanded', 'true');
      document.addEventListener('keydown', onGlobalEsc, true);
      setCallPhase('listening', `已开启 ${currentVoiceObj().label} 实时语音，直接开口即可`);
      startRibbonLoop();
      void beginCallListening();
    }

    function observeRepliesForVoice() {
      const sessionId = core.state.selectedSessionId;
      if (!sessionId || core.state.newConversation) return;
      const running = core.conversationRunning?.(sessionId);
      const events = core.timelineEventsForContext?.() || [];
      if (!events.length || running) return;
      const latestAssistant = [...events].reverse().find(ev => ev?.type === 'assistant.message' && !ev.data?.live && ev.data?.text);
      if (!latestAssistant) return;
      const key = `${sessionId}:${latestAssistant.seq}`;

      if (callState?.open && callState.waitingBaselineSeq !== null && latestAssistant.seq > callState.waitingBaselineSeq) {
        callState.waitingBaselineSeq = null;
        lastAutoSpokenKey = key;
        const plain = globalThis.WeftUiCore?.messagePlainText ? WeftUiCore.messagePlainText(latestAssistant.data.text) : latestAssistant.data.text;
        setCallPhase('speaking', '点击声波可随时打断并插话');
        void speakText(plain, {
          key: `call:${key}`,
          onSentence: (sentence) => {
            const whisper = voiceBar?.querySelector('.inline-voice-whisper');
            if (whisper && callState?.open) whisper.textContent = sentence;
          },
          onDone: () => {
            if (callState?.open && !callState.muted) void beginCallListening();
          },
        });
        return;
      }

      if (prefs.autoRead && lastAutoSpokenKey && lastAutoSpokenKey !== key) {
        lastAutoSpokenKey = key;
        const plain = globalThis.WeftUiCore?.messagePlainText ? WeftUiCore.messagePlainText(latestAssistant.data.text) : latestAssistant.data.text;
        void speakText(plain, { key });
      } else if (!lastAutoSpokenKey) {
        lastAutoSpokenKey = key;
      }
    }

    function syncVoiceTrigger() {
      const btn = ui.byId('voice-call-trigger');
      if (!btn) return;
      const onPhone = core.state.activeChatSource === 'phone';
      btn.hidden = onPhone;
      btn.disabled = !!ui.byId('message-text')?.disabled;
    }

    return {
      mountVoice() {
        const trigger = ui.byId('voice-call-trigger');
        if (trigger) {
          trigger.hidden = false;
          trigger.addEventListener('click', openVoiceCall);
        }
        if (globalThis.WeftSettingsNavigation?.register) {
          globalThis.WeftSettingsNavigation.register({
            id: 'voice',
            group: '智能与助手',
            name: '语音与朗读',
            icon: 'mic',
            keywords: ['语音', '朗读', '女声', '音色', '晓晓', '晓伊', '语速', '语音通话', '自动朗读', 'TTS'],
            mount: ({ target }) => mountVoiceSettings(target, ui),
          });
        }
        const prevUpdate = ui.updateAvailability;
        ui.updateAvailability = (...args) => {
          const res = prevUpdate(...args);
          syncVoiceTrigger();
          observeRepliesForVoice();
          return res;
        };
        const prevSelect = ui.paintSelectedSession;
        ui.paintSelectedSession = (...args) => {
          lastAutoSpokenKey = '';
          const res = prevSelect(...args);
          syncVoiceTrigger();
          return res;
        };
        syncVoiceTrigger();
      },
      openVoiceCall,
      closeVoiceCall,
    };
  };
})();
