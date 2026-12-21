(() => {
  'use strict';

  const byId = (id) => document.getElementById(id);
  const root = byId('capsule-root');
  const dragArea = byId('cap-drag-area');
  const statusTextEl = byId('cap-status-text');
  const miniSubEl = byId('cap-mini-sub');
  const voicePillBtn = byId('cap-voice-pill');
  const liveVoiceBtn = byId('cap-live-voice-btn');
  const ttsBtn = byId('cap-tts-btn');
  const stopPillBtn = byId('cap-stop-pill');
  const focusPillBtn = byId('cap-focus-pill');
  const expandPillBtn = byId('cap-expand-pill');
  const bodyEl = byId('capsule-body');
  const sessionTitleEl = byId('cap-session-title');
  const phaseBadgeEl = byId('cap-phase-badge');
  const pinBtn = byId('cap-pin-btn');
  const hideBtn = byId('cap-hide-btn');
  const approvalBox = byId('cap-approval-box');
  const approvalReasonEl = byId('cap-approval-reason');
  const allowBtn = byId('cap-approve-allow');
  const denyBtn = byId('cap-approve-deny');
  const userLineEl = byId('cap-user-line');
  const detailLineEl = byId('cap-detail-line');
  const replyPreviewEl = byId('cap-reply-preview');
  const voiceBannerEl = byId('cap-voice-banner');
  const voiceTranscriptEl = byId('cap-voice-transcript');
  const voiceSendBtn = byId('cap-voice-send');
  const steerForm = byId('cap-steer-form');
  const steerInput = byId('cap-steer-input');
  const voiceDockBtn = byId('cap-voice-dock');
  const sendBtn = byId('cap-send-btn');
  const toastEl = byId('cap-toast');

  const PHASE_LABELS = {
    idle: '已就绪',
    thinking: '思考中',
    replying: '回复中',
    tool: '执行中',
    desktop: '操控桌面',
    browser: '协同浏览',
    approval: '待你确认',
  };

  let state = {
    active: false,
    running: false,
    phase: 'idle',
    sessionId: null,
    sessionTitle: 'M-Weft',
    statusText: 'M-Weft 待命',
    detailText: '随时语音或文字交办任务',
    latestReply: '',
    pendingApproval: null,
  };
  let expanded = false;
  let pinned = false;
  let lastApprovalId = '';
  let lastResizeHeight = 0;
  let toastTimer = null;
  let recognition = null;
  let listening = false;
  let continuousVoice = false;
  let ttsEnabled = false;
  let speakingTts = false;
  let lastSpokenReply = '';
  let wasRunning = false;
  let restartTimer = null;
  let voiceDraft = '';

  const showToast = (msg) => {
    toastEl.textContent = msg;
    toastEl.hidden = !msg;
    clearTimeout(toastTimer);
    if (msg) {
      toastTimer = setTimeout(() => {
        toastEl.hidden = true;
        if (expanded) scheduleResize();
      }, 2400);
    }
    if (expanded) scheduleResize();
  };

  const controlCapsule = async (action, extra = {}) => {
    try {
      const res = await fetch('/personal/v1/capsule/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...extra }),
      });
      return await res.json().catch(() => null);
    } catch {
      return null;
    }
  };

  const scheduleResize = () => {
    requestAnimationFrame(() => {
      const measured = Math.ceil(root.getBoundingClientRect().height) + 8;
      const target = expanded ? Math.max(136, Math.min(430, measured)) : 46;
      if (Math.abs(target - lastResizeHeight) >= 4) {
        lastResizeHeight = target;
        void controlCapsule('resize', { expanded, height: target });
      }
    });
  };

  const setExpanded = async (next) => {
    expanded = Boolean(next);
    root.dataset.expanded = String(expanded);
    bodyEl.hidden = !expanded;
    pinBtn.hidden = !expanded;
    hideBtn.hidden = !expanded;
    if (ttsBtn) ttsBtn.hidden = !expanded;
    expandPillBtn.setAttribute('aria-expanded', String(expanded));
    expandPillBtn.title = expanded ? '收起' : '展开';
    lastResizeHeight = 0;
    scheduleResize();
  };

  const stripMarkdownForPreview = (raw) => {
    return String(raw || '')
      .replace(/```[\s\S]*?```/g, ' [代码片段] ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s*[-*]\s+/gm, '• ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };

  const formatIdleDetail = (raw) => {
    const s = String(raw || '').trim();
    if (!s || s === '点击展开可继续语音或文字交办') return '随时语音或文字交办任务';
    if (state.running) return s;
    return s.replace(/^正在/, '已完成 · ');
  };

  const renderState = () => {
    const phase = state.phase || 'idle';
    root.dataset.phase = phase;
    const isRunning = Boolean(state.running);

    // Compact pill title stays calm and focused; expanded header shows status cleanly
    const compactTitle = isRunning
      ? (state.statusText || '正在处理…')
      : (state.latestReply ? 'M-Weft · 已完成' : 'M-Weft 待命');
    statusTextEl.textContent = compactTitle;

    const sub = isRunning && state.detailText && state.detailText !== state.statusText
      ? state.detailText
      : '';
    miniSubEl.textContent = sub;
    miniSubEl.hidden = !sub || expanded;

    stopPillBtn.hidden = !isRunning;
    sessionTitleEl.textContent = state.sessionTitle || '新对话';
    phaseBadgeEl.textContent = PHASE_LABELS[phase] || '运行中';

    const appr = state.pendingApproval;
    approvalBox.hidden = !appr;
    if (appr) {
      approvalReasonEl.textContent = appr.reason || `请确认是否允许执行 ${appr.toolName || '此操作'}`;
      if (appr.approvalId && appr.approvalId !== lastApprovalId) {
        lastApprovalId = appr.approvalId;
        if (!expanded) void setExpanded(true);
      }
    } else {
      lastApprovalId = '';
    }

    detailLineEl.textContent = formatIdleDetail(state.detailText);
    const userMsg = String(state.latestUserMessage || '').trim();
    if (userLineEl) {
      userLineEl.textContent = userMsg ? `你：${userMsg}` : '';
      userLineEl.hidden = !userMsg;
    }
    const reply = stripMarkdownForPreview(state.latestReply);
    replyPreviewEl.textContent = reply;
    replyPreviewEl.hidden = !reply;

    if (wasRunning && !isRunning && ttsEnabled && reply && reply !== lastSpokenReply) {
      lastSpokenReply = reply;
      speakReply(reply);
    }
    wasRunning = isRunning;

    steerInput.placeholder = isRunning
      ? '实时插话引导当前任务…'
      : '直接发消息，或点击右侧语音…';

    if (expanded) scheduleResize();
  };

  const pollState = async () => {
    try {
      const res = await fetch('/personal/v1/capsule/state', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        state = { ...state, ...data };
        renderState();
      }
    } catch {
      // Transient host restart or offline state; keep polling calmly.
    }
  };

  const submitCommandText = async (rawText) => {
    const text = String(rawText || '').trim();
    if (!text) return;
    sendBtn.disabled = true;
    try {
      const intent = state.running ? 'steer' : 'normal';
      const payload = {
        kind: 'session.message',
        text,
        intent,
        requestId: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      };
      if (state.sessionId) payload.sessionId = state.sessionId;
      const res = await fetch('/personal/v1/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        steerInput.value = '';
        voiceDraft = '';
        voiceTranscriptEl.textContent = '正在聆听你的语音指令…';
        showToast(intent === 'steer' ? '已实时插话引导' : '已发送给 M-Weft');
        void pollState();
      } else {
        showToast('发送失败，请重试');
      }
    } catch {
      showToast('连接本机服务失败');
    } finally {
      sendBtn.disabled = false;
    }
  };

  const isStopVoiceCommand = (text) => /^(停|停下|停止|别动|取消|暂停|算了|先停一下|停一下)[。！!？?]*$/.test(text.trim());

  const cancelActiveRun = async () => {
    const payload = { kind: 'session.cancel' };
    if (state.sessionId) payload.sessionId = state.sessionId;
    await fetch('/personal/v1/commands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
    showToast('已通过语音停止当前任务');
    void pollState();
  };

  const loadVoiceDevicePrefs = () => {
    try {
      const raw = JSON.parse(localStorage.getItem('weftmate.desktop.voice.v1') || '{}');
      return {
        inputDeviceId: typeof raw.inputDeviceId === 'string' ? raw.inputDeviceId : '',
        outputDeviceId: typeof raw.outputDeviceId === 'string' ? raw.outputDeviceId : '',
      };
    } catch {
      return { inputDeviceId: '', outputDeviceId: '' };
    }
  };

  const encodeWavBase64 = (chunks, sampleRate) => {
    const total = chunks.reduce((acc, item) => acc + item.length, 0);
    if (!total) return '';
    const targetRate = 16000;
    const ratio = sampleRate > targetRate ? sampleRate / targetRate : 1;
    const outSamples = Math.max(1, Math.floor(total / ratio));
    const buffer = new ArrayBuffer(44 + outSamples * 2);
    const view = new DataView(buffer);
    const writeAscii = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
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
  };

  let activeTtsAudio = null;
  let activeTtsUrl = null;
  let activeRecorder = null;
  const stopCapsuleTts = () => {
    try {
      if (activeTtsAudio) {
        activeTtsAudio.onended = null;
        activeTtsAudio.onerror = null;
        activeTtsAudio.pause();
        activeTtsAudio.removeAttribute('src');
        activeTtsAudio.load();
        activeTtsAudio = null;
      }
      if (activeTtsUrl) {
        URL.revokeObjectURL(activeTtsUrl);
        activeTtsUrl = null;
      }
      window.speechSynthesis?.cancel();
    } catch {}
    speakingTts = false;
  };

  const speakReply = async (text) => {
    const short = String(text || '').trim().slice(0, 220);
    if (!short) return;
    stopCapsuleTts();
    speakingTts = true;
    if (activeRecorder) stopVoice(false, false, true);
    const finishSpeak = () => {
      speakingTts = false;
      if (continuousVoice) scheduleContinuousRestart(320);
    };
    try {
      const res = await fetch('/personal/v1/voice/synthesize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: short, voiceId: 'xiaoxiao-natural', speed: 1.04 }),
      });
      const data = res.ok ? await res.json().catch(() => null) : null;
      if (data?.audioBase64) {
        const bin = atob(data.audioBase64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: data.contentType || 'audio/mpeg' });
        const url = URL.createObjectURL(blob);
        activeTtsUrl = url;
        const audio = new Audio(url);
        activeTtsAudio = audio;
        const devPrefs = loadVoiceDevicePrefs();
        if (devPrefs.outputDeviceId && typeof audio.setSinkId === 'function') {
          try { await audio.setSinkId(devPrefs.outputDeviceId); } catch {}
        }
        audio.onended = audio.onerror = () => {
          if (activeTtsUrl === url) { URL.revokeObjectURL(url); activeTtsUrl = null; }
          if (activeTtsAudio === audio) activeTtsAudio = null;
          finishSpeak();
        };
        await audio.play();
        return;
      }
    } catch {}
    if (!window.speechSynthesis) { finishSpeak(); return; }
    try {
      const utter = new SpeechSynthesisUtterance(short);
      utter.lang = 'zh-CN';
      utter.rate = 1.04;
      const voices = window.speechSynthesis.getVoices?.() || [];
      const natural = voices.find((v) => /zh/i.test(v.lang) && /natural|online/i.test(v.name) && /xiaoxiao|xiaoyi/i.test(v.name))
        || voices.find((v) => /zh/i.test(v.lang) && /natural|online/i.test(v.name));
      if (natural) utter.voice = natural;
      utter.onend = utter.onerror = finishSpeak;
      window.speechSynthesis.speak(utter);
    } catch {
      finishSpeak();
    }
  };

  const setVoiceUi = (active) => {
    listening = Boolean(active);
    root.dataset.listening = String(listening || continuousVoice);
    voicePillBtn.setAttribute('aria-pressed', String(listening && !continuousVoice));
    voiceDockBtn.setAttribute('aria-pressed', String(listening));
    if (liveVoiceBtn) liveVoiceBtn.setAttribute('aria-pressed', String(continuousVoice));
    voiceBannerEl.hidden = !(listening || continuousVoice);
    if (expanded) scheduleResize();
  };

  const scheduleContinuousRestart = (delayMs = 280) => {
    clearTimeout(restartTimer);
    if (!continuousVoice || speakingTts) return;
    restartTimer = setTimeout(() => {
      if (continuousVoice && !activeRecorder && !speakingTts) {
        void startRecognitionSession(true);
      }
    }, delayMs);
  };

  const looksIncompleteSpeech = (text) => {
    const s = String(text || '').trim();
    if (!s) return true;
    if (/[。！？!?]$/.test(s)) return false;
    if (s.length <= 3) return true;
    return /(?:那个|这个|就是|然后|但是|不过|因为|所以|如果|或者|还有|而且|帮我|给我|我想|我要|打开|播放|搜索|查找|看看|把|对|嗯|呃|啊|哦|，|、|…|\.\.\.|—)$/.test(s);
  };

  const transcribeCapturedChunks = async (chunks, sampleRate, wasContinuous, shouldAutoSend) => {
    const audioBase64 = encodeWavBase64(chunks, sampleRate);
    if (!audioBase64) return;
    voiceTranscriptEl.textContent = '正在校对识别文字…';
    try {
      const res = await fetch('/personal/v1/speech/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64,
          language: 'zh',
          continuous: wasContinuous,
          partial: false,
          llmPolish: true,
          sessionId: state.sessionId || '',
        }),
      });
      const data = res.ok ? await res.json().catch(() => null) : null;
      const text = String(data?.text || '').trim();
      if (text) {
        voiceTranscriptEl.textContent = `「${text}」`;
        steerInput.value = text;
        if (userLineEl) {
          userLineEl.textContent = `你：${text}`;
          userLineEl.hidden = false;
        }
        if (state.running && isStopVoiceCommand(text)) {
          steerInput.value = '';
          await cancelActiveRun();
        } else if (shouldAutoSend) {
          await submitCommandText(text);
        } else {
          steerInput.focus();
          showToast('已校对文字，确认无误后按回车或点发送');
        }
      } else if (!wasContinuous) {
        showToast('未识别到清晰人声，请靠近麦克风再试一次');
      }
    } catch {
      if (!wasContinuous) showToast('语音识别未完成，请重试');
    }
  };

  const stopVoice = (autoSend = false, stopContinuous = true, discard = false) => {
    clearTimeout(restartTimer);
    if (stopContinuous) continuousVoice = false;
    const rec = activeRecorder;
    activeRecorder = null;
    if (rec) {
      clearTimeout(rec.maxTimer);
      clearInterval(rec.partialTimer);
      rec.stopped = true;
      try { rec.processor?.disconnect(); } catch {}
      try { rec.sourceNode?.disconnect(); } catch {}
      try { rec.sink?.disconnect(); } catch {}
      try { rec.stream?.getTracks().forEach((t) => t.stop()); } catch {}
      try { void rec.audioCtx?.close(); } catch {}
      const chunks = rec.chunks || [];
      const sampleRate = rec.sampleRate || 48000;
      const hadSpeech = rec.speechDetected;
      const wasContinuous = rec.isContinuous;
      setVoiceUi(false);
      if (!discard && hadSpeech && chunks.length && (autoSend || !wasContinuous)) {
        void transcribeCapturedChunks(chunks, sampleRate, wasContinuous, autoSend).finally(() => {
          if (continuousVoice && !speakingTts) {
            setVoiceUi(true);
            scheduleContinuousRestart(300);
          }
        });
      } else if (continuousVoice && !speakingTts) {
        setVoiceUi(true);
        scheduleContinuousRestart(300);
      }
      return;
    }
    setVoiceUi(false);
  };

  const startRecognitionSession = async (isContinuous) => {
    if (!navigator.mediaDevices?.getUserMedia) {
      continuousVoice = false;
      setVoiceUi(false);
      if (!expanded) await setExpanded(true);
      steerInput.focus();
      showToast('当前环境无法访问麦克风，请直接文字输入');
      return false;
    }
    voiceDraft = '';
    voiceTranscriptEl.textContent = isContinuous ? '常开聆听中 · 直接说话' : '聆听中 · 说完点发送或再点麦克风';
    try {
      const devPrefs = loadVoiceDevicePrefs();
      const audioConstraints = {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        ...(devPrefs.inputDeviceId ? { deviceId: { ideal: devPrefs.inputDeviceId } } : {}),
      };
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') {
        try { await audioCtx.resume(); } catch {}
      }
      const sourceNode = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      const sink = audioCtx.createGain();
      sink.gain.value = 0;
      let partialBusy = false;
      let lastPartialChunks = 0;
      const rec = {
        isContinuous,
        stream,
        audioCtx,
        sourceNode,
        processor,
        sink,
        chunks: [],
        sampleRate: audioCtx.sampleRate || 48000,
        speechDetected: false,
        lastSpeechAt: 0,
        startedAt: Date.now(),
        liveText: '',
        stopped: false,
        partialTimer: null,
        maxTimer: null,
      };
      // Stream real-time spoken words every ~950ms so user sees exact text live as they speak!
      rec.partialTimer = setInterval(() => {
        if (rec.stopped || activeRecorder !== rec || partialBusy || !rec.speechDetected) return;
        if (rec.chunks.length <= lastPartialChunks + 3) return;
        lastPartialChunks = rec.chunks.length;
        const b64 = encodeWavBase64(rec.chunks.slice(), rec.sampleRate);
        if (!b64) return;
        partialBusy = true;
        void fetch('/personal/v1/speech/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ audioBase64: b64, language: 'zh', partial: true, llmPolish: false }),
        }).then((r) => (r.ok ? r.json() : null)).then((data) => {
          if (rec.stopped || activeRecorder !== rec) return;
          const live = String(data?.text || '').trim();
          if (live) {
            rec.liveText = live;
            voiceTranscriptEl.textContent = `「${live}」`;
            steerInput.value = live;
            if (isContinuous && state.running && isStopVoiceCommand(live)) {
              stopVoice(false, false);
              steerInput.value = '';
              void cancelActiveRun();
            }
          }
        }).catch(() => {}).finally(() => { partialBusy = false; });
      }, 950);

      processor.onaudioprocess = (ev) => {
        if (activeRecorder !== rec) return;
        const ch = ev.inputBuffer.getChannelData(0);
        const copy = new Float32Array(ch);
        rec.chunks.push(copy);
        let sumSq = 0;
        for (let i = 0; i < copy.length; i += 2) sumSq += copy[i] * copy[i];
        const rms = Math.sqrt(sumSq / (copy.length / 2));
        const now = Date.now();
        if (rms >= 0.006) {
          rec.speechDetected = true;
          rec.lastSpeechAt = now;
        } else if (isContinuous && rec.speechDetected) {
          // Semantic End-of-Turn in always-on mode: generous grace window when thinking mid-sentence!
          const incomplete = looksIncompleteSpeech(rec.liveText);
          const silenceLimitMs = incomplete ? 4400 : 2300;
          const silentFor = now - rec.lastSpeechAt;
          if (silentFor >= silenceLimitMs) {
            stopVoice(true, false);
            return;
          }
          if (silentFor >= 1200 && rec.liveText) {
            voiceTranscriptEl.textContent = incomplete
              ? `「${rec.liveText}」…`
              : `「${rec.liveText}」 · 即将发送`;
          }
        } else if (!rec.speechDetected && rec.chunks.length > 80) {
          rec.chunks.splice(0, rec.chunks.length - 16);
        }
      };
      sourceNode.connect(processor);
      processor.connect(sink);
      sink.connect(audioCtx.destination);
      rec.maxTimer = setTimeout(() => {
        if (activeRecorder === rec) stopVoice(isContinuous && rec.speechDetected, !isContinuous);
      }, 45000);
      activeRecorder = rec;
      setVoiceUi(true);
      return true;
    } catch (err) {
      continuousVoice = false;
      setVoiceUi(false);
      if (err?.name === 'NotAllowedError') showToast('请允许麦克风权限后再使用语音');
      else showToast('无法打开麦克风，请在「设置 → 语音与朗读」选择蓝牙耳机');
      steerInput.focus();
      return false;
    }
  };

  const toggleVoice = async () => {
    if (listening || continuousVoice) {
      // Single-tap mic finishes into input box (never sends blindly without letting user check);
      // use the "发送" button on the voice banner or press Enter to send!
      stopVoice(false, true);
      return;
    }
    if (!expanded) await setExpanded(true);
    await startRecognitionSession(false);
  };

  const toggleContinuousVoice = async () => {
    if (continuousVoice) {
      stopVoice(false, true);
      showToast('已关闭实时常开语音监听');
      return;
    }
    if (listening) stopVoice(false, true);
    continuousVoice = true;
    if (!pinned) {
      pinned = true;
      pinBtn.setAttribute('aria-pressed', 'true');
      void controlCapsule('pin', { pinned: true });
    }
    if (!expanded) await setExpanded(true);
    const ok = await startRecognitionSession(true);
    if (ok) showToast('已开启实时常开监听，直接对着耳机说话即可');
  };

  const decideApproval = async (allow) => {
    const appr = state.pendingApproval;
    if (!appr?.approvalId || !appr?.sessionId) return;
    allowBtn.disabled = denyBtn.disabled = true;
    try {
      const res = await fetch(
        `/personal/v1/sessions/${encodeURIComponent(appr.sessionId)}/approvals/${encodeURIComponent(appr.approvalId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            outcome: allow ? 'allowed-once' : 'rejected',
            requestId: `cap-appr-${Date.now()}`,
          }),
        }
      );
      if (res.ok) {
        showToast(allow ? '已允许执行' : '已拒绝该操作');
        void pollState();
      } else {
        showToast('审批提交失败');
      }
    } catch {
      showToast('审批请求出错');
    } finally {
      allowBtn.disabled = denyBtn.disabled = false;
    }
  };

  let dragStartPos = null;
  dragArea.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    dragStartPos = { x: e.screenX, y: e.screenY, dragged: false };
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragStartPos || dragStartPos.dragged) return;
    const dx = Math.abs(e.screenX - dragStartPos.x);
    const dy = Math.abs(e.screenY - dragStartPos.y);
    if (dx + dy > 6) {
      dragStartPos.dragged = true;
      void controlCapsule('drag');
    }
  });
  window.addEventListener('mouseup', () => {
    if (!dragStartPos) return;
    const wasDragged = dragStartPos.dragged;
    dragStartPos = null;
    if (!wasDragged) {
      void setExpanded(!expanded);
    }
  });
  dragArea.addEventListener('dblclick', () => {
    void controlCapsule('recenter');
  });

  expandPillBtn.addEventListener('click', () => void setExpanded(!expanded));
  focusPillBtn.addEventListener('click', () => void controlCapsule('focus_main'));
  voicePillBtn.addEventListener('click', () => void toggleVoice());
  liveVoiceBtn?.addEventListener('click', () => void toggleContinuousVoice());
  ttsBtn?.addEventListener('click', () => {
    ttsEnabled = !ttsEnabled;
    ttsBtn.setAttribute('aria-pressed', String(ttsEnabled));
    ttsBtn.title = ttsEnabled ? '已开启语音播报回复（点击关闭）' : '开启语音播报回复';
    if (!ttsEnabled) stopCapsuleTts();
    showToast(ttsEnabled ? '已开启语音播报回复' : '已关闭语音播报');
  });
  voiceDockBtn.addEventListener('click', () => void toggleVoice());
  voiceSendBtn.addEventListener('click', () => stopVoice(true, !continuousVoice));

  stopPillBtn.addEventListener('click', async () => {
    const payload = { kind: 'session.cancel' };
    if (state.sessionId) payload.sessionId = state.sessionId;
    await fetch('/personal/v1/commands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
    showToast('已停止当前任务');
    void pollState();
  });

  pinBtn.addEventListener('click', async () => {
    pinned = !pinned;
    pinBtn.setAttribute('aria-pressed', String(pinned));
    pinBtn.title = pinned ? '已固定（点击恢复自动隐藏）' : '固定显示（完成后不自动隐藏）';
    await controlCapsule('pin', { pinned });
    showToast(pinned ? '已固定悬浮胶囊' : '已恢复任务完成后自动隐藏');
  });

  hideBtn.addEventListener('click', () => {
    if (listening || continuousVoice) stopVoice(false, true, true);
    void controlCapsule('hide');
  });

  allowBtn.addEventListener('click', () => void decideApproval(true));
  denyBtn.addEventListener('click', () => void decideApproval(false));

  steerForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const typed = steerInput.value.trim();
    if (listening || continuousVoice) {
      if (typed) {
        stopVoice(false, !continuousVoice, true);
        void submitCommandText(typed);
      } else {
        stopVoice(true, !continuousVoice, false);
      }
      return;
    }
    void submitCommandText(typed);
  });

  void controlCapsule('status').then((res) => {
    const st = res?.result || res;
    if (st && typeof st === 'object') {
      if (typeof st.pinned === 'boolean') {
        pinned = st.pinned;
        pinBtn.setAttribute('aria-pressed', String(pinned));
      }
      if (st.expanded && !expanded) {
        expanded = true;
        root.dataset.expanded = 'true';
        bodyEl.hidden = false;
        pinBtn.hidden = false;
        if (ttsBtn) ttsBtn.hidden = false;
        hideBtn.hidden = false;
        expandPillBtn.setAttribute('aria-expanded', 'true');
      }
    }
  });
  void pollState();
  setInterval(() => void pollState(), 750);
})();
