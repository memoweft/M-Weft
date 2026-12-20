/* Desktop neural female voice read-aloud, interactive voice call overlay, and voice settings. */
(() => {
  'use strict';

  const STORAGE_KEY = 'weftmate.desktop.voice.v1';
  const VOICES = [
    {
      id: 'xiaoxiao-natural',
      label: '晓晓 · 自然女声',
      tag: '内置神经语音',
      description: '自然温和的普通话女声，语气流畅亲切，适合日常对话与朗读。',
      sample: '你好呀，我是织忆。很高兴认识你，有什么想聊的或者需要我帮你处理的，随时告诉我。',
    },
  ];
  const SPEEDS = [
    { value: 0.9, label: '舒缓 · 0.9x' },
    { value: 1.0, label: '自然 · 1.0x' },
    { value: 1.1, label: '轻快 · 1.1x' },
  ];
  const PHANTOM_FILLERS = new Set(['嗯', '嗯嗯', '呃', '呃呃', '啊', '啊啊', '哦', '噢', '唔', '诶', '哎', '哼', '哈', '字幕', '谢谢观看', 'thankyou']);

  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      const voiceId = VOICES.some(v => v.id === raw.voiceId) ? raw.voiceId : VOICES[0].id;
      const speed = SPEEDS.some(s => s.value === Number(raw.speed)) ? Number(raw.speed) : 1.0;
      const inputDeviceId = typeof raw.inputDeviceId === 'string' ? raw.inputDeviceId : '';
      const outputDeviceId = typeof raw.outputDeviceId === 'string' ? raw.outputDeviceId : '';
      return { voiceId, speed, autoRead: raw.autoRead === true, inputDeviceId, outputDeviceId };
    } catch {
      return { voiceId: VOICES[0].id, speed: 1.0, autoRead: false, inputDeviceId: '', outputDeviceId: '' };
    }
  }

  function getAudioInputConstraints() {
    const base = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (prefs.inputDeviceId) base.deviceId = { ideal: prefs.inputDeviceId };
    return base;
  }

  async function applyOutputDevice(audio) {
    if (!audio || !prefs.outputDeviceId || typeof audio.setSinkId !== 'function') return;
    try { await audio.setSinkId(prefs.outputDeviceId); } catch { /* fall back to system default */ }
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
  let voiceApiState = null;
  const speakButtons = new Set();

  function isPhantomShortFiller(text, elapsedMs) {
    const clean = String(text || '').replace(/[\p{P}\p{S}\s]+/gu, '').toLowerCase();
    if (!clean) return true;
    return PHANTOM_FILLERS.has(clean) && elapsedMs < 1250;
  }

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
    try {
      prev.audio?.pause();
      if (prev.audio) {
        prev.audio.onended = null;
        prev.audio.onerror = null;
        prev.audio.removeAttribute('src');
        prev.audio.load();
      }
    } catch { /* ignore */ }
    try { prev.resolveAudio?.(); } catch { /* ignore */ }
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
        const natural = voices.find(v => /zh/i.test(v.lang) && /natural|online/i.test(v.name) && /xiaoxiao|xiaoyi|yunxi/i.test(v.name))
          || voices.find(v => /zh/i.test(v.lang) && /natural|online/i.test(v.name))
          || voices.find(v => /zh/i.test(v.lang) && /xiaoxiao|xiaoyi|tingting/i.test(v.name))
          || voices.find(v => /zh/i.test(v.lang));
        if (natural) utter.voice = natural;
        utter.onend = () => resolve(true);
        utter.onerror = () => resolve(false);
        globalThis.speechSynthesis.speak(utter);
      } catch {
        resolve(false);
      }
    });
  }

  async function speakText(text, { key = 'manual', voiceId = prefs.voiceId, speed = prefs.speed, useBuiltin = false, onSentence, onDone } = {}) {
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
      body: { text: sentence, voiceId, speed, ...(useBuiltin ? { useBuiltin: true } : {}) },
      timeoutMs: 25000,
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
        await applyOutputDevice(audio);
        await new Promise((resolve) => {
          state.resolveAudio = resolve;
          audio.onended = resolve;
          audio.onerror = resolve;
          audio.play().catch(resolve);
        });
        state.resolveAudio = null;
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
    const intro = ui.element('p', 'muted voice-settings-intro', '内置自然拟人女声（晓晓），可自由选择麦克风与扬声器设备，也支持接入自定义 OpenAI 兼容语音 API。');
    target.append(intro);

    // Audio Input / Output Device Selection
    const deviceGroup = ui.element('section', 'settings-group');
    deviceGroup.append(ui.element('h3', 'settings-group-title', '音频设备（麦克风与扬声器）'));
    const deviceCard = ui.element('div', 'settings-group-card');

    const micSelect = ui.element('select');
    micSelect.setAttribute('aria-label', '麦克风输入设备');
    micSelect.append(new Option('默认系统麦克风', ''));
    micSelect.addEventListener('change', () => {
      prefs = { ...prefs, inputDeviceId: micSelect.value || '' };
      savePrefs(prefs);
      ui.toast('已更新麦克风输入设备');
    });
    const micRow = globalThis.WeftSettingsControls.row('麦克风（输入设备）', '选择用于语音输入、实时通话和悬浮胶囊监听的麦克风或蓝牙耳机。', micSelect);

    const spkSelect = ui.element('select');
    spkSelect.setAttribute('aria-label', '扬声器输出设备');
    spkSelect.append(new Option('默认系统扬声器', ''));
    spkSelect.addEventListener('change', () => {
      prefs = { ...prefs, outputDeviceId: spkSelect.value || '' };
      savePrefs(prefs);
      ui.toast('已更新扬声器输出设备');
    });
    const spkRow = globalThis.WeftSettingsControls.row('扬声器 / 耳机（输出设备）', '选择朗读回复与试听时使用的音频播放设备。', spkSelect);

    const refreshDevRow = ui.element('div', 'voice-api-actions');
    const refreshDevBtn = ui.element('button', 'button secondary small', '刷新设备列表');
    refreshDevBtn.type = 'button';
    const testMicBtn = ui.element('button', 'button secondary small', '测试麦克风');
    testMicBtn.type = 'button';
    const testSpkBtn = ui.element('button', 'button secondary small', '测试扬声器');
    testSpkBtn.type = 'button';
    const devStatusEl = ui.element('span', 'muted voice-api-status', '');
    refreshDevRow.append(refreshDevBtn, testMicBtn, testSpkBtn, devStatusEl);

    const micMeterWrap = ui.element('div', 'voice-mic-meter');
    micMeterWrap.hidden = true;
    const micMeterTrack = ui.element('div', 'voice-mic-meter-track');
    const micMeterFill = ui.element('div', 'voice-mic-meter-fill');
    micMeterTrack.append(micMeterFill);
    const micMeterText = ui.element('span', 'muted voice-mic-meter-label', '请对着麦克风说话…');
    micMeterWrap.append(micMeterTrack, micMeterText);

    let micTestState = null;
    const stopMicTest = () => {
      if (!micTestState) return;
      const st = micTestState;
      micTestState = null;
      if (st.raf) cancelAnimationFrame(st.raf);
      try { st.stream?.getTracks().forEach(t => t.stop()); } catch {}
      try { void st.audioCtx?.close(); } catch {}
      micMeterFill.style.width = '0%';
      micMeterWrap.hidden = true;
      if (testMicBtn.isConnected) testMicBtn.textContent = '测试麦克风';
    };

    testMicBtn.addEventListener('click', async () => {
      if (micTestState) { stopMicTest(); return; }
      if (!navigator.mediaDevices?.getUserMedia) {
        ui.toast('当前环境不支持麦克风检测');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: getAudioInputConstraints() });
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        const audioCtx = new AudioCtx();
        if (audioCtx.state === 'suspended') await audioCtx.resume();
        const src = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 512;
        src.connect(analyser);
        const buf = new Float32Array(analyser.fftSize);
        const st = { stream, audioCtx, raf: 0, heard: false };
        micTestState = st;
        micMeterWrap.hidden = false;
        testMicBtn.textContent = '停止测试';
        const tick = () => {
          if (micTestState !== st || !deviceCard.isConnected) { stopMicTest(); return; }
          analyser.getFloatTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
          const rms = Math.sqrt(sum / buf.length);
          const pct = Math.min(100, Math.round(rms * 420));
          micMeterFill.style.width = `${pct}%`;
          if (rms >= 0.005) st.heard = true;
          micMeterText.textContent = rms >= 0.005
            ? `已检测到声音（音量 ${pct}%）`
            : (st.heard ? '收音正常，继续说话可观察音量波动' : '未收到声音 · 请对着耳机说话或切换上方麦克风');
          st.raf = requestAnimationFrame(tick);
        };
        st.raf = requestAnimationFrame(tick);
      } catch {
        ui.toast('无法打开所选麦克风，请检查系统麦克风权限');
      }
    });

    testSpkBtn.addEventListener('click', async () => {
      testSpkBtn.disabled = true;
      try {
        // Generate a pleasant dual-tone chime WAV and play it through the chosen output device
        const sr = 24000;
        const total = Math.floor(sr * 0.48);
        const samples = new Float32Array(total);
        for (let i = 0; i < total; i++) {
          const t = i / sr;
          const env = t < 0.015 ? t / 0.015 : Math.exp(-t * 6.5);
          const freq = t < 0.16 ? 587.33 : 880.0;
          samples[i] = Math.sin(2 * Math.PI * freq * t) * 0.35 * env;
        }
        const wavB64 = encodeWavBase64([samples], sr);
        const bin = atob(wavB64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
        const audio = new Audio(url);
        await applyOutputDevice(audio);
        await new Promise((resolve) => {
          audio.onended = audio.onerror = resolve;
          audio.play().catch(resolve);
        });
        URL.revokeObjectURL(url);
        ui.toast('已向所选扬声器发送提示音');
      } catch {
        ui.toast('扬声器测试播放失败，请切换输出设备后重试');
      } finally {
        if (testSpkBtn.isConnected) testSpkBtn.disabled = false;
      }
    });

    const populateAudioDevices = async ({ requestPermission = false } = {}) => {
      if (!navigator.mediaDevices?.enumerateDevices) {
        devStatusEl.textContent = '当前环境由系统自动管理音频设备';
        return;
      }
      if (requestPermission && navigator.mediaDevices.getUserMedia) {
        try {
          const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          tempStream.getTracks().forEach(t => t.stop());
        } catch {
          devStatusEl.textContent = '未获得麦克风权限，暂无法读取设备名称';
        }
      }
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const inputs = devices.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
        const outputs = devices.filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
        const fillSelect = (sel, items, defaultLabel, currentVal, kindLabel) => {
          sel.replaceChildren();
          sel.append(new Option(defaultLabel, ''));
          items.forEach((d, idx) => {
            const label = (d.label || '').trim() || `${kindLabel} ${idx + 1}`;
            sel.append(new Option(label, d.deviceId));
          });
          if (currentVal && items.some(d => d.deviceId === currentVal)) sel.value = currentVal;
          else sel.value = '';
          sel.dispatchEvent(new Event('weft:sync'));
        };
        fillSelect(micSelect, inputs, '默认系统麦克风', prefs.inputDeviceId, '麦克风');
        fillSelect(spkSelect, outputs, '默认系统扬声器', prefs.outputDeviceId, '扬声器');
        const hasLabels = [...inputs, ...outputs].some(d => (d.label || '').trim().length > 0);
        devStatusEl.textContent = hasLabels
          ? `检测到 ${inputs.length} 个麦克风 · ${outputs.length} 个扬声器`
          : (inputs.length || outputs.length ? '点击「刷新设备列表」授权后显示蓝牙耳机与设备名称' : '未检测到外接音频设备，将使用系统默认设备');
      } catch {
        devStatusEl.textContent = '读取音频设备列表失败';
      }
    };

    refreshDevBtn.addEventListener('click', () => void populateAudioDevices({ requestPermission: true }));
    deviceCard.append(micRow, spkRow, refreshDevRow, micMeterWrap);
    deviceGroup.append(deviceCard);
    target.append(deviceGroup);
    if (globalThis.WeftPopover?.bindSettingsSelect) {
      globalThis.WeftPopover.bindSettingsSelect(micSelect);
      globalThis.WeftPopover.bindSettingsSelect(spkSelect);
    }
    void populateAudioDevices({ requestPermission: false });
    if (navigator.mediaDevices?.addEventListener) {
      const onChange = () => {
        if (!deviceCard.isConnected) {
          navigator.mediaDevices.removeEventListener('devicechange', onChange);
          return;
        }
        void populateAudioDevices({ requestPermission: false });
      };
      navigator.mediaDevices.addEventListener('devicechange', onChange);
    }

    // Custom Voice API Model Configuration (OpenAI-compatible /v1)
    const apiGroup = ui.element('section', 'settings-group');
    apiGroup.append(ui.element('h3', 'settings-group-title', '语音 API 模型（OpenAI 兼容）'));
    const apiCard = ui.element('div', 'settings-group-card voice-api-card');

    const reuseWrap = ui.element('div', 'voice-api-reuse');
    reuseWrap.hidden = true;
    const reuseLabel = ui.element('span', 'voice-api-reuse-label', '快捷复用：');
    const reuseList = ui.element('div', 'voice-api-reuse-chips');
    reuseWrap.append(reuseLabel, reuseList);

    const urlInput = ui.element('input');
    urlInput.type = 'url';
    urlInput.placeholder = '例如 https://example.com/v1';
    urlInput.autocomplete = 'off';
    urlInput.setAttribute('aria-label', '语音 API 服务地址');
    const urlRow = globalThis.WeftSettingsControls.row('API 服务地址', '填写 OpenAI 兼容网关根地址（自动拼接 /audio/transcriptions 与 /audio/speech）。', urlInput);

    const keyInput = ui.element('input');
    keyInput.type = 'password';
    keyInput.placeholder = '填写密钥（留空或复用已有服务）';
    keyInput.autocomplete = 'new-password';
    keyInput.setAttribute('aria-label', '语音 API 密钥');
    const keyRow = globalThis.WeftSettingsControls.row('API 密钥', '按需填写；若上方一键复用已配置的模型服务，可留空自动读取。', keyInput);

    const sttToggle = ui.element('input');
    sttToggle.type = 'checkbox';
    sttToggle.setAttribute('aria-label', '启用 API 语音识别');
    globalThis.WeftSettingsControls.toggle(sttToggle);
    const sttToggleRow = globalThis.WeftSettingsControls.row('启用 API 语音识别（STT）', '开启后麦克风说话与实时通话将直接发往 API 模型识别，无需下载离线语音包。', sttToggle);

    const sttListId = `voice-stt-models-${Math.random().toString(36).slice(2, 8)}`;
    const sttDatalist = document.createElement('datalist');
    sttDatalist.id = sttListId;
    const sttModelInput = ui.element('input');
    sttModelInput.type = 'text';
    sttModelInput.placeholder = '例如 sensevoice-small / whisper-large-v3';
    sttModelInput.setAttribute('list', sttListId);
    sttModelInput.setAttribute('aria-label', '语音识别模型名称');
    const sttModelRow = globalThis.WeftSettingsControls.row('识别模型 ID', '点击“连接并获取模型”自动列出可用模型，也可手动输入。', sttModelInput);

    const ttsToggle = ui.element('input');
    ttsToggle.type = 'checkbox';
    ttsToggle.setAttribute('aria-label', '启用 API 语音合成');
    globalThis.WeftSettingsControls.toggle(ttsToggle);
    const ttsToggleRow = globalThis.WeftSettingsControls.row('启用 API 语音合成（TTS）', '开启后朗读回复与语音通话将优先调用 API 合成；若失败会自动兜底内置女声。', ttsToggle);

    const ttsListId = `voice-tts-models-${Math.random().toString(36).slice(2, 8)}`;
    const ttsDatalist = document.createElement('datalist');
    ttsDatalist.id = ttsListId;
    const ttsModelInput = ui.element('input');
    ttsModelInput.type = 'text';
    ttsModelInput.placeholder = '例如 tts-1 / cosyvoice2 / indextts-2.5';
    ttsModelInput.setAttribute('list', ttsListId);
    ttsModelInput.setAttribute('aria-label', '语音合成模型名称');
    const ttsModelRow = globalThis.WeftSettingsControls.row('合成模型 ID', '用于生成富有感情与拟人语气的语音。', ttsModelInput);

    const ttsVoiceListId = `voice-tts-voices-${Math.random().toString(36).slice(2, 8)}`;
    const ttsVoiceDatalist = document.createElement('datalist');
    ttsVoiceDatalist.id = ttsVoiceListId;
    for (const def of ['alloy', 'nova', 'shimmer', 'cherry', 'serena']) {
      ttsVoiceDatalist.append(new Option(def, def));
    }
    const ttsVoiceInput = ui.element('input');
    ttsVoiceInput.type = 'text';
    ttsVoiceInput.placeholder = '例如 alloy / cherry / 自定义音色 ID';
    ttsVoiceInput.setAttribute('list', ttsVoiceListId);
    ttsVoiceInput.setAttribute('aria-label', '合成音色与 Speaker ID');
    const ttsVoiceRow = globalThis.WeftSettingsControls.row('音色 / Speaker ID', '对应 API 合成参数 voice（若服务支持 /v1/voices 会自动填入候选项）。', ttsVoiceInput);

    const apiActionsRow = ui.element('div', 'voice-api-actions');
    const discoverBtn = ui.element('button', 'button secondary small', '连接并获取模型');
    discoverBtn.type = 'button';
    const saveApiBtn = ui.element('button', 'button primary small', '保存 API 配置');
    saveApiBtn.type = 'button';
    const previewApiBtn = ui.element('button', 'button secondary small', '试听 API 声音');
    previewApiBtn.type = 'button';
    const apiStatusEl = ui.element('span', 'muted voice-api-status', '读取中…');
    apiActionsRow.append(discoverBtn, saveApiBtn, previewApiBtn, apiStatusEl);

    let draftReuseServiceId = '';

    const fillDatalists = (payload) => {
      sttDatalist.replaceChildren();
      const sttOrdered = [...new Set([...(payload?.sttModels || []), ...(payload?.allModels || [])])];
      for (const m of sttOrdered) sttDatalist.append(new Option(m, m));
      ttsDatalist.replaceChildren();
      const ttsOrdered = [...new Set([...(payload?.ttsModels || []), ...(payload?.allModels || [])])];
      for (const m of ttsOrdered) ttsDatalist.append(new Option(m, m));
      ttsVoiceDatalist.replaceChildren();
      const voiceIds = [...new Set([...(payload?.voices || payload?.discoveredVoices || []).map(v => v.id), 'alloy', 'nova', 'shimmer', 'cherry', 'serena'])];
      for (const id of voiceIds) ttsVoiceDatalist.append(new Option(id, id));
    };

    const applyConfigView = (cfg) => {
      voiceApiState = cfg;
      draftReuseServiceId = cfg.reuseServiceId || '';
      urlInput.value = cfg.baseUrl || '';
      keyInput.value = '';
      keyInput.placeholder = cfg.hasApiKey
        ? `已保存密钥（${cfg.apiKeyHint || '••••'}），留空保持不变`
        : '填写密钥（留空或复用已有服务）';
      sttToggle.checked = cfg.sttEnabled === true;
      sttModelInput.value = cfg.sttModel || '';
      ttsToggle.checked = cfg.ttsEnabled === true;
      ttsModelInput.value = cfg.ttsModel || '';
      ttsVoiceInput.value = cfg.ttsVoice || '';
      fillDatalists(cfg);
      const activeParts = [];
      if (cfg.sttEnabled && cfg.sttModel) activeParts.push(`识别: ${cfg.sttModel}`);
      if (cfg.ttsEnabled && (cfg.ttsModel || cfg.ttsVoice)) activeParts.push(`合成: ${cfg.ttsModel || cfg.ttsVoice}`);
      apiStatusEl.textContent = activeParts.length ? `已启用（${activeParts.join(' · ')}）` : (cfg.baseUrl ? '已连接配置，尚未开启启用开关' : '尚未配置自定义语音 API');
      syncCallVoicePills();
    };

    const runSaveApi = async ({ silent = false } = {}) => {
      if (!activeCore) return null;
      saveApiBtn.disabled = true;
      try {
        const saved = await activeCore.accessApi('/voice/config', {
          method: 'PUT',
          protectedWrite: true,
          body: {
            baseUrl: urlInput.value.trim(),
            reuseServiceId: draftReuseServiceId,
            ...(keyInput.value.trim() ? { apiKey: keyInput.value.trim() } : {}),
            sttEnabled: sttToggle.checked,
            sttModel: sttModelInput.value.trim(),
            ttsEnabled: ttsToggle.checked,
            ttsModel: ttsModelInput.value.trim(),
            ttsVoice: ttsVoiceInput.value.trim(),
          },
          timeoutMs: 15000,
        });
        applyConfigView(saved);
        if (!silent) ui.toast('语音 API 配置已保存');
        return saved;
      } catch (err) {
        apiStatusEl.textContent = activeCore.failureMessage?.(err) || '保存失败，请检查服务地址或模型名';
        if (!silent) ui.toast(apiStatusEl.textContent);
        return null;
      } finally {
        saveApiBtn.disabled = false;
      }
    };

    const runDiscover = async () => {
      if (!activeCore) return;
      discoverBtn.disabled = true;
      apiStatusEl.textContent = '正在拉取模型列表…';
      try {
        const res = await activeCore.accessApi('/voice/discover', {
          method: 'POST',
          protectedWrite: true,
          body: {
            ...(urlInput.value.trim() ? { baseUrl: urlInput.value.trim() } : {}),
            ...(draftReuseServiceId ? { reuseServiceId: draftReuseServiceId } : {}),
            ...(keyInput.value.trim() ? { apiKey: keyInput.value.trim() } : {}),
            saveDiscovered: true,
          },
          timeoutMs: 16000,
        });
        if (res.baseUrl && !urlInput.value.trim()) urlInput.value = res.baseUrl;
        fillDatalists(res);
        if (!sttModelInput.value.trim() && res.sttModels?.[0]) sttModelInput.value = res.sttModels[0];
        if (!ttsModelInput.value.trim() && res.ttsModels?.[0]) ttsModelInput.value = res.ttsModels[0];
        if (!ttsVoiceInput.value.trim() && res.voices?.[0]?.id) ttsVoiceInput.value = res.voices[0].id;
        apiStatusEl.textContent = `已获取 ${res.allModels?.length || 0} 个模型` + (res.voices?.length ? ` · ${res.voices.length} 个音色` : '');
      } catch (err) {
        apiStatusEl.textContent = activeCore.failureMessage?.(err) || '无法连接语音 API，请检查地址与密钥';
      } finally {
        discoverBtn.disabled = false;
      }
    };

    urlInput.addEventListener('input', () => {
      if (draftReuseServiceId) draftReuseServiceId = '';
    });
    discoverBtn.addEventListener('click', () => void runDiscover());
    saveApiBtn.addEventListener('click', () => void runSaveApi());
    previewApiBtn.addEventListener('click', async () => {
      if (playback?.key === 'preview:voice-api') { stopPlayback(); return; }
      const saved = await runSaveApi({ silent: true });
      if (!saved || (!saved.ttsEnabled && !ttsToggle.checked)) {
        ui.toast('请先填写合成模型并开启“启用 API 语音合成”');
        return;
      }
      void speakText('你好呀，这是自定义语音 API 模型的试听效果，听起来还温柔自然吗？', {
        key: 'preview:voice-api',
        voiceId: saved.ttsVoice || ttsVoiceInput.value.trim() || 'alloy',
        speed: prefs.speed,
        onDone: () => { if (previewApiBtn.isConnected) previewApiBtn.textContent = '试听 API 声音'; },
      });
      previewApiBtn.textContent = '停止试听';
    });

    apiCard.append(reuseWrap, urlRow, keyRow, sttToggleRow, sttModelRow, ttsToggleRow, ttsModelRow, ttsVoiceRow, apiActionsRow, sttDatalist, ttsDatalist, ttsVoiceDatalist);
    apiGroup.append(apiCard);
    target.append(apiGroup);

    if (activeCore) {
      void activeCore.accessApi('/voice/config').then((cfg) => {
        if (apiCard.isConnected) applyConfigView(cfg);
      }).catch(() => { if (apiCard.isConnected) apiStatusEl.textContent = '未能读取语音 API 配置'; });

      void activeCore.accessApi('/model-services').then((payload) => {
        if (!apiCard.isConnected) return;
        const services = Array.isArray(payload?.services) ? payload.services : [];
        if (!services.length) return;
        reuseWrap.hidden = false;
        reuseList.replaceChildren();
        for (const svc of services.slice(0, 6)) {
          const chip = ui.element('button', 'button secondary small voice-reuse-chip', `复用 ${svc.name || svc.baseUrl}`);
          chip.type = 'button';
          chip.title = svc.baseUrl || '';
          chip.addEventListener('click', () => {
            draftReuseServiceId = svc.serviceId || '';
            urlInput.value = String(svc.baseUrl || '').replace(/\/chat\/completions$/i, '');
            keyInput.value = '';
            keyInput.placeholder = `将自动复用「${svc.name || '该服务'}」已保存的密钥`;
            void runDiscover();
          });
          reuseList.append(chip);
        }
      }).catch(() => { /* optional convenience shortcut */ });
    }

    const presetGroup = ui.element('section', 'settings-group');
    presetGroup.append(ui.element('h3', 'settings-group-title', '内置自然语音（免费在线神经语音）'));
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
            useBuiltin: true,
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

  function currentVoiceLabel() {
    if (voiceApiState?.ttsEnabled && (voiceApiState.ttsModel || voiceApiState.ttsVoice)) {
      return `API · ${voiceApiState.ttsVoice || voiceApiState.ttsModel}`;
    }
    return currentVoiceObj().label;
  }

  function syncCallVoicePills() {
    if (!voiceBar) return;
    const btn = voiceBar.querySelector('.inline-voice-speaker-btn');
    if (btn) {
      const label = btn.querySelector('.inline-voice-speaker-label');
      if (label) label.textContent = currentVoiceLabel();
    }
  }

  globalThis.WeftVoice = {
    VOICES,
    createSpeakAction,
    speakText,
    stopPlayback,
    getAudioInputConstraints,
    applyOutputDevice,
    getPrefs: () => ({ ...prefs }),
  };

  globalThis.WeftUiComponents.factories.voice = (core, ui) => {
    activeCore = core;
    activeUi = ui;
    let lastAutoSpokenKey = '';
    let lastAutoSpokenSession = '';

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
      clearInterval(callState.partialTimer);
      callState.partialTimer = null;
      callState.liveLevel = 0.08;
      try { callState.recognition?.stop(); } catch { /* ignore */ }
      try { callState.processor?.disconnect(); } catch { /* ignore */ }
      try { callState.sourceNode?.disconnect(); } catch { /* ignore */ }
      try { callState.sink?.disconnect(); } catch { /* ignore */ }
      try { callState.stream?.getTracks().forEach(t => t.stop()); } catch { /* ignore */ }
      try { void callState.audioCtx?.close(); } catch { /* ignore */ }
      callState.processor = callState.sourceNode = callState.sink = callState.stream = callState.audioCtx = callState.recognition = null;
    }

    function looksIncompleteUtterance(text) {
      const s = String(text || '').trim();
      if (!s) return true;
      if (/[。！？!?]$/.test(s)) return false;
      if (s.length <= 3) return true;
      return /(?:那个|这个|就是|然后|但是|不过|因为|所以|如果|或者|还有|而且|帮我|给我|我想|我要|打开|播放|搜索|查找|看看|把|对|嗯|呃|啊|哦|，|、|…|\.\.\.|—)$/.test(s);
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
      let sendResult;
      try {
        sendResult = await core.sendDraft();
      } catch (err) {
        if (!callState?.open) return;
        ui.toast(core.failureMessage?.(err) || '消息未发出，请重试');
        if (!callState.muted) void beginCallListening();
        return;
      }
      if (!callState?.open) return;
      if (sendResult && sendResult.sent === false) {
        if (sendResult.reason) ui.toast(sendResult.reason);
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
          body: { audioBase64, language: 'zh', continuous: true, partial: false, llmPolish: true, sessionId: core.state.selectedSessionId || '' },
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
          const elapsed = Date.now() - (callState.speechStartAt || Date.now());
          const cleaned = finalTranscript.trim();
          if (cleaned && !isPhantomShortFiller(cleaned, elapsed)) void dispatchCallUtterance(cleaned);
          else if (!callState.muted) void beginCallListening();
        };
        rec.onerror = () => {
          if (callState?.open && !callState.muted) setCallPhase('listening', '请检查麦克风权限或点击波形重试');
        };
        callState.speechStartAt = Date.now();
        try { rec.start(); return; } catch { /* fall through to getUserMedia */ }
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        setCallPhase('muted', '当前环境无法访问麦克风，仍可在右侧切换女声音色');
        return;
      }
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: getAudioInputConstraints() });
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
      if (audioCtx.state === 'suspended') {
        try { await audioCtx.resume(); } catch { /* ignore */ }
      }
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
      callState.voicedFrames = 0;
      callState.liveTranscript = '';
      let lastVoiceAt = 0;
      let partialBusy = false;
      let lastPartialChunks = 0;
      const startedAt = Date.now();

      // Stream live spoken words directly into .inline-voice-whisper every ~950ms
      callState.partialTimer = setInterval(() => {
        if (!callState?.open || callState.phase !== 'listening' || partialBusy || !callState.speechDetected) return;
        if (chunks.length <= lastPartialChunks + 3) return;
        lastPartialChunks = chunks.length;
        const b64 = encodeWavBase64(chunks.slice(), callState.sampleRate);
        if (!b64) return;
        partialBusy = true;
        void core.accessApi('/speech/transcribe', {
          method: 'POST',
          protectedWrite: true,
          body: { audioBase64: b64, language: 'zh', partial: true, llmPolish: false },
          timeoutMs: 10000,
        }).then((res) => {
          if (!callState?.open || callState.phase !== 'listening') return;
          const live = String(res?.text || '').trim();
          if (live) {
            callState.liveTranscript = live;
            const whisper = voiceBar?.querySelector('.inline-voice-whisper');
            if (whisper) whisper.textContent = `“${live}”`;
          }
        }).catch(() => {}).finally(() => { partialBusy = false; });
      }, 950);

      processor.onaudioprocess = (event) => {
        if (!callState?.open || callState.phase !== 'listening') return;
        const data = event.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(data));
        let sum = 0;
        for (let i = 0; i < data.length; i += 4) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / (data.length / 4));
        callState.liveLevel = Math.min(1, Math.max(0.09, rms * 14));
        const now = Date.now();
        if (rms > 0.007) {
          callState.voicedFrames = (callState.voicedFrames || 0) + 1;
          if (callState.voicedFrames >= 2) callState.speechDetected = true;
          lastVoiceAt = now;
        } else if (rms > 0.005 && callState.speechDetected) {
          lastVoiceAt = now;
        } else if (callState.speechDetected && now - startedAt > 1800) {
          // Semantic End-of-Turn: never cut the user off while pausing mid-thought!
          const incomplete = looksIncompleteUtterance(callState.liveTranscript);
          const silenceLimitMs = incomplete ? 4600 : 2400;
          const silentFor = now - lastVoiceAt;
          if (silentFor > silenceLimitMs) {
            void finishCallRecording(true);
          } else if (silentFor > 1200 && callState.liveTranscript) {
            const whisper = voiceBar?.querySelector('.inline-voice-whisper');
            if (whisper) {
              whisper.textContent = incomplete
                ? `“${callState.liveTranscript}”…（继续说或点 ↑ 发送）`
                : `“${callState.liveTranscript}” · 即将发送（继续说可续接）`;
            }
          }
        }
      };
      sourceNode.connect(processor);
      processor.connect(sink);
      sink.connect(audioCtx.destination);
      setCallPhase('listening', '正在倾听… 说完可点 ↑ 立即发送，思考停顿不会打断');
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
        ui.element('span', 'inline-voice-speaker-label', currentVoiceLabel()),
        globalThis.WeftIcons.create('chevron', 14),
      );
      speakerBtn.addEventListener('click', () => {
        const entries = VOICES.map(voice => ({
          name: `${voice.label} · ${voice.tag}`,
          checked: !(voiceApiState?.ttsEnabled) && prefs.voiceId === voice.id,
          action: () => {
            prefs = { ...prefs, voiceId: voice.id };
            savePrefs(prefs);
            if (voiceApiState?.ttsEnabled && activeCore) {
              voiceApiState = { ...voiceApiState, ttsEnabled: false };
              void activeCore.accessApi('/voice/config', { method: 'PUT', protectedWrite: true, body: { ttsEnabled: false } }).catch(() => {});
            }
            syncCallVoicePills();
            if (callState?.phase === 'speaking') {
              stopPlayback();
              void speakText(voice.sample, {
                key: 'voice-call-preview',
                voiceId: voice.id,
                speed: prefs.speed,
                useBuiltin: true,
                onDone: () => { if (callState?.open && !callState.muted) void beginCallListening(); },
              });
            }
          },
        }));
        if (voiceApiState?.baseUrl && (voiceApiState.ttsModel || voiceApiState.ttsVoice)) {
          entries.unshift({
            name: `API 模型：${voiceApiState.ttsVoice || voiceApiState.ttsModel}`,
            checked: voiceApiState.ttsEnabled === true,
            action: () => {
              voiceApiState = { ...voiceApiState, ttsEnabled: true };
              if (activeCore) {
                void activeCore.accessApi('/voice/config', { method: 'PUT', protectedWrite: true, body: { ttsEnabled: true } }).catch(() => {});
              }
              syncCallVoicePills();
            },
          });
        }
        entries.push({ separator: true }, {
          name: '语音 API 模型与音色设置…',
          icon: 'settings',
          action: () => { closeVoiceCall(); ui.openSettings?.('voice'); },
        });
        globalThis.WeftPopover?.openMenu(speakerBtn, entries, { label: '切换音色或语音 API' });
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
            if (callState?.open && !callState.muted) {
              setTimeout(() => {
                if (callState?.open && !callState.muted && !playback) void beginCallListening();
              }, 380);
            }
          },
        });
        return;
      }

      if (sessionId !== lastAutoSpokenSession) {
        lastAutoSpokenSession = sessionId;
        if (lastAutoSpokenKey !== '__new__') {
          lastAutoSpokenKey = key;
          return;
        }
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
            keywords: ['语音', '朗读', '女声', '音色', '晓辰', '晓晓', '晓伊', '晓双', '语速', '语音通话', '自动朗读', 'TTS', 'STT', 'API', '语音识别', '语音合成', 'Whisper'],
            mount: ({ target }) => mountVoiceSettings(target, ui),
          });
        }
        void core.accessApi('/voice/config').then((cfg) => {
          voiceApiState = cfg;
          syncCallVoicePills();
        }).catch(() => {});
        const prevUpdate = ui.updateAvailability;
        ui.updateAvailability = (...args) => {
          const res = prevUpdate(...args);
          syncVoiceTrigger();
          observeRepliesForVoice();
          return res;
        };
        const prevSelect = ui.paintSelectedSession;
        ui.paintSelectedSession = (...args) => {
          const nextSessionId = args[0] ?? core.state.selectedSessionId ?? '';
          if (core.state.newConversation || !nextSessionId) {
            lastAutoSpokenSession = '';
            lastAutoSpokenKey = '__new__';
          } else if (nextSessionId !== lastAutoSpokenSession) {
            lastAutoSpokenSession = '';
            lastAutoSpokenKey = '';
          }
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
