(() => {
  'use strict';

  const byId = (id) => document.getElementById(id);
  const root = byId('capsule-root');
  const dragArea = byId('cap-drag-area');
  const statusTextEl = byId('cap-status-text');
  const miniSubEl = byId('cap-mini-sub');
  const voicePillBtn = byId('cap-voice-pill');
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
      const measured = Math.ceil(root.getBoundingClientRect().height) + 22;
      const target = expanded ? Math.max(150, Math.min(430, measured)) : 54;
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

  const setVoiceUi = (active) => {
    listening = Boolean(active);
    root.dataset.listening = String(listening);
    voicePillBtn.setAttribute('aria-pressed', String(listening));
    voiceDockBtn.setAttribute('aria-pressed', String(listening));
    voiceBannerEl.hidden = !listening;
    if (expanded) scheduleResize();
  };

  const stopVoice = (autoSend = false) => {
    const captured = voiceDraft.trim();
    if (recognition) {
      try { recognition.onend = null; recognition.stop(); } catch {}
      recognition = null;
    }
    setVoiceUi(false);
    if (autoSend && captured) {
      void submitCommandText(captured);
    }
  };

  const toggleVoice = async () => {
    if (listening) {
      stopVoice(true);
      return;
    }
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      if (!expanded) await setExpanded(true);
      steerInput.focus();
      showToast('当前环境不支持内置语音听写，可直接文字输入');
      return;
    }
    if (!expanded) await setExpanded(true);
    voiceDraft = '';
    voiceTranscriptEl.textContent = '正在聆听你的语音指令…';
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
        }
      };
      rec.onerror = (ev) => {
        const code = ev?.error || '';
        stopVoice(false);
        if (code === 'not-allowed') showToast('请允许麦克风权限后再使用语音');
        else if (code === 'no-speech') showToast('未检测到人声，可再点一次麦克风');
        else showToast('语音识别暂不可用，请直接输入文字');
        steerInput.focus();
      };
      rec.onend = () => {
        const finalCaptured = voiceDraft.trim();
        recognition = null;
        setVoiceUi(false);
        if (finalCaptured) {
          void submitCommandText(finalCaptured);
        }
      };
      recognition = rec;
      setVoiceUi(true);
      rec.start();
    } catch {
      setVoiceUi(false);
      showToast('无法启动麦克风，请直接输入文字');
      steerInput.focus();
    }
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
  voiceDockBtn.addEventListener('click', () => void toggleVoice());
  voiceSendBtn.addEventListener('click', () => stopVoice(true));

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
        hideBtn.hidden = false;
        expandPillBtn.setAttribute('aria-expanded', 'true');
      }
    }
  });
  void pollState();
  setInterval(() => void pollState(), 750);
})();
