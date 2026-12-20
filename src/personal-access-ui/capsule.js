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
    sessionTitle: 'Mweft',
    statusText: 'Mweft 待命',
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
      : (state.latestReply ? 'Mweft · 已完成' : 'Mweft 待命');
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
        showToast(intent === 'steer' ? '已实时插话引导' : '已发送给 Mweft');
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

  let activeTtsAudio = null;
  let activeTtsUrl = null;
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
    if (recognition) { try { recognition.abort(); } catch {} }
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
      if (continuousVoice && !recognition && !speakingTts) {
        void startRecognitionSession(true);
      }
    }, delayMs);
  };

  const stopVoice = (autoSend = false, stopContinuous = true) => {
    clearTimeout(restartTimer);
    if (stopContinuous) continuousVoice = false;
    const captured = voiceDraft.trim();
    if (recognition) {
      try { recognition.onend = null; recognition.stop(); } catch {}
      recognition = null;
    }
    setVoiceUi(false);
    if (autoSend && captured) {
      if (state.running && isStopVoiceCommand(captured)) void cancelActiveRun();
      else void submitCommandText(captured);
    }
  };

  const startRecognitionSession = async (isContinuous) => {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      continuousVoice = false;
      setVoiceUi(false);
      if (!expanded) await setExpanded(true);
      steerInput.focus();
      showToast('当前环境不支持内置语音听写，可直接文字输入');
      return false;
    }
    voiceDraft = '';
    voiceTranscriptEl.textContent = isContinuous
      ? '实时常开监听中 · 随时说话即可插话（说“停止”秒停）'
      : '正在聆听你的语音指令…';
    try {
      const rec = new SpeechRec();
      rec.lang = 'zh-CN';
      rec.continuous = false;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.onresult = (event) => {
        let interim = '';
        let finalText = '';
        for (let i = 0; i < event.results.length; i++) {
          const item = event.results[i];
          const text = item?.[0]?.transcript || '';
          if (item.isFinal) finalText += text;
          else interim += text;
        }
        voiceDraft = (finalText + interim).trim();
        if (voiceDraft) {
          voiceTranscriptEl.textContent = `「${voiceDraft}」`;
          steerInput.value = voiceDraft;
          if (isContinuous && state.running && isStopVoiceCommand(voiceDraft)) {
            voiceDraft = '';
            steerInput.value = '';
            void cancelActiveRun();
            try { rec.stop(); } catch {}
          }
        }
      };
      rec.onerror = (ev) => {
        const code = ev?.error || '';
        recognition = null;
        if (code === 'no-speech' && continuousVoice) {
          scheduleContinuousRestart(240);
          return;
        }
        if (code === 'aborted' && speakingTts) return;
        continuousVoice = false;
        setVoiceUi(false);
        if (code === 'not-allowed' || code === 'service-not-allowed') showToast('请允许麦克风权限后再使用语音');
        else if (code === 'audio-capture') showToast('未检测到可用麦克风，请检查蓝牙耳机');
        else if (code === 'no-speech') showToast('未检测到人声，可再点一次麦克风');
        else showToast('语音识别暂不可用，请直接输入文字');
        steerInput.focus();
      };
      rec.onend = () => {
        const finalCaptured = voiceDraft.trim();
        recognition = null;
        if (finalCaptured) {
          voiceDraft = '';
          if (state.running && isStopVoiceCommand(finalCaptured)) {
            void cancelActiveRun();
          } else {
            void submitCommandText(finalCaptured);
          }
        }
        if (continuousVoice) {
          setVoiceUi(true);
          scheduleContinuousRestart(320);
        } else {
          setVoiceUi(false);
        }
      };
      recognition = rec;
      setVoiceUi(true);
      rec.start();
      return true;
    } catch {
      continuousVoice = false;
      setVoiceUi(false);
      showToast('无法启动麦克风，请检查蓝牙耳机连接');
      steerInput.focus();
      return false;
    }
  };

  const toggleVoice = async () => {
    if (listening || continuousVoice) {
      stopVoice(true, true);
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
    if (listening) stopVoice(false);
    void controlCapsule('hide');
  });

  allowBtn.addEventListener('click', () => void decideApproval(true));
  denyBtn.addEventListener('click', () => void decideApproval(false));

  steerForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (listening) stopVoice(false);
    void submitCommandText(steerInput.value);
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
