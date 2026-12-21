import { type FormEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  fetchCapsuleState,
  postApprovalDecision,
  postCapsuleControl,
  postTurnCommand,
} from '../api/client';
import type { CapsulePhase, CapsuleStateSnapshot } from '../api/contracts.generated';
import { CAPSULE_PHASE_LABELS, formatIdleDetail, stripMarkdownForPreview } from '../shared/text';
import { CapsuleBody } from './CapsuleBody';
import { CapsulePill } from './CapsulePill';
import { useCapsuleVoice } from './useCapsuleVoice';

const INITIAL_STATE: CapsuleStateSnapshot = {
  active: false,
  running: false,
  phase: 'idle',
  sessionId: null,
  chatId: null,
  sessionTitle: 'M-Weft',
  statusText: 'M-Weft 待命',
  detailText: '随时语音或文字交办任务',
  latestUserMessage: '',
  latestReply: '',
  pendingApproval: null,
  updatedAt: '',
};

export function CapsuleApp() {
  const [snap, setSnap] = useState<CapsuleStateSnapshot>(INITIAL_STATE);
  const [expanded, setExpanded] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [draft, setDraft] = useState('');
  const [userPreviewOverride, setUserPreviewOverride] = useState('');
  const [sending, setSending] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [toast, setToast] = useState('');

  const rootRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastHeightRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastApprovalIdRef = useRef('');
  const wasRunningRef = useRef(false);
  const lastSpokenRef = useRef('');

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    if (msg) {
      toastTimerRef.current = setTimeout(() => setToast(''), 2400);
    }
  }, []);

  const syncHeight = useCallback((nextExpanded: boolean, force = false) => {
    requestAnimationFrame(() => {
      const measured = Math.ceil(rootRef.current?.getBoundingClientRect().height ?? 0) + 8;
      const target = nextExpanded ? Math.max(136, Math.min(430, measured)) : 46;
      if (force || Math.abs(target - lastHeightRef.current) >= 4) {
        lastHeightRef.current = target;
        void postCapsuleControl({ action: 'resize', expanded: nextExpanded, height: target });
      }
    });
  }, []);

  const setExpandedWithResize = useCallback(
    (next: boolean) => {
      setExpanded(next);
      lastHeightRef.current = 0;
      syncHeight(next, true);
    },
    [syncHeight],
  );

  const pollState = useCallback(async () => {
    const data = await fetchCapsuleState();
    if (!data) return;
    setSnap((prev) => ({ ...prev, ...data }));
  }, []);

  const submitCommandText = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text) return;
      setSending(true);
      try {
        const intent = snap.running ? 'steer' : 'normal';
        const ok = await postTurnCommand({
          kind: 'session.message',
          text,
          intent,
          requestId: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          ...(snap.sessionId ? { sessionId: snap.sessionId } : {}),
        });
        if (ok) {
          setDraft('');
          showToast(intent === 'steer' ? '已实时插话引导' : '已发送给 M-Weft');
          void pollState();
        } else {
          showToast('发送失败，请重试');
        }
      } finally {
        setSending(false);
      }
    },
    [pollState, showToast, snap.running, snap.sessionId],
  );

  const cancelActiveRun = useCallback(async () => {
    await postTurnCommand({
      kind: 'session.cancel',
      ...(snap.sessionId ? { sessionId: snap.sessionId } : {}),
    });
    showToast('已停止当前任务');
    void pollState();
  }, [pollState, showToast, snap.sessionId]);

  const pinCapsule = useCallback(
    (next: boolean, notify = true) => {
      setPinned(next);
      void postCapsuleControl({ action: 'pin', pinned: next });
      if (notify) showToast(next ? '已固定悬浮胶囊' : '已恢复任务完成后自动隐藏');
    },
    [showToast],
  );

  const voice = useCapsuleVoice({
    sessionId: snap.sessionId ?? null,
    running: Boolean(snap.running),
    expanded,
    pinned,
    onExpand: () => setExpandedWithResize(true),
    onPin: () => pinCapsule(true, false),
    onToast: showToast,
    onDraftChange: setDraft,
    onUserPreview: setUserPreviewOverride,
    onSubmitText: submitCommandText,
    onCancelRun: async () => {
      await cancelActiveRun();
      showToast('已通过语音停止当前任务');
    },
    onFocusInput: () => inputRef.current?.focus(),
  });

  // Auto-expand when a new pending approval arrives & auto-TTS on turn completion
  const replyPreview = stripMarkdownForPreview(snap.latestReply);
  useEffect(() => {
    const appr = snap.pendingApproval;
    if (appr?.approvalId && appr.approvalId !== lastApprovalIdRef.current) {
      lastApprovalIdRef.current = appr.approvalId;
      if (!expanded) setExpandedWithResize(true);
    } else if (!appr) {
      lastApprovalIdRef.current = '';
    }
  }, [expanded, setExpandedWithResize, snap.pendingApproval]);

  useEffect(() => {
    const isRunning = Boolean(snap.running);
    if (wasRunningRef.current && !isRunning && voice.ttsEnabled && replyPreview && replyPreview !== lastSpokenRef.current) {
      lastSpokenRef.current = replyPreview;
      void voice.speakReply(replyPreview);
    }
    wasRunningRef.current = isRunning;
  }, [replyPreview, snap.running, voice]);

  // Initial desktop status hydrate & 750ms live polling
  useEffect(() => {
    void postCapsuleControl({ action: 'status' }).then((res) => {
      const st = res?.result ?? res;
      if (!st) return;
      if (typeof st.pinned === 'boolean') setPinned(st.pinned);
      if (st.expanded) setExpanded(true);
    });
    void pollState();
    const timer = setInterval(() => void pollState(), 750);
    return () => clearInterval(timer);
  }, [pollState]);

  useLayoutEffect(() => {
    if (expanded) syncHeight(true);
  }, [expanded, snap, toast, voice.listening, voice.continuousVoice, voice.voiceTranscript, syncHeight]);

  const decideApproval = async (allow: boolean) => {
    const appr = snap.pendingApproval;
    if (!appr?.approvalId || !appr.sessionId) return;
    setApprovalBusy(true);
    try {
      const ok = await postApprovalDecision(appr.sessionId, appr.approvalId, {
        outcome: allow ? 'allowed-once' : 'rejected',
        requestId: `cap-appr-${Date.now()}`,
      });
      showToast(ok ? (allow ? '已允许执行' : '已拒绝该操作') : '审批提交失败');
      if (ok) void pollState();
    } finally {
      setApprovalBusy(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const typed = draft.trim();
    if (voice.listening || voice.continuousVoice) {
      if (typed) {
        voice.stopVoice(false, !voice.continuousVoice, true);
        void submitCommandText(typed);
      } else {
        voice.stopVoice(true, !voice.continuousVoice, false);
      }
      return;
    }
    void submitCommandText(typed);
  };

  const phase: CapsulePhase = snap.phase ?? 'idle';
  const isRunning = Boolean(snap.running);
  const compactTitle = isRunning
    ? snap.statusText || '正在处理…'
    : snap.latestReply
      ? 'M-Weft · 已完成'
      : 'M-Weft 待命';
  const miniSub = isRunning && snap.detailText && snap.detailText !== snap.statusText ? snap.detailText : '';
  const userLine = (snap.latestUserMessage ?? '').trim() || userPreviewOverride;

  return (
    <main
      ref={rootRef}
      id="capsule-root"
      className="capsule-shell"
      data-phase={phase}
      data-expanded={String(expanded)}
      data-listening={String(voice.listening || voice.continuousVoice)}
      data-react-capsule="true"
    >
      <div className="cap-aurora" aria-hidden="true" />
      <CapsulePill
        compactTitle={compactTitle}
        miniSub={miniSub}
        running={isRunning}
        expanded={expanded}
        pinned={pinned}
        listening={voice.listening}
        continuousVoice={voice.continuousVoice}
        ttsEnabled={voice.ttsEnabled}
        onToggleExpand={() => setExpandedWithResize(!expanded)}
        onDragStart={() => void postCapsuleControl({ action: 'drag' })}
        onRecenter={() => void postCapsuleControl({ action: 'recenter' })}
        onStopRun={() => void cancelActiveRun()}
        onToggleVoice={() => void voice.toggleVoice()}
        onToggleContinuous={() => void voice.toggleContinuousVoice()}
        onToggleTts={voice.toggleTts}
        onTogglePin={() => pinCapsule(!pinned)}
        onFocusMain={() => void postCapsuleControl({ action: 'focus_main' })}
        onHide={() => {
          if (voice.listening || voice.continuousVoice) voice.stopVoice(false, true, true);
          void postCapsuleControl({ action: 'hide' });
        }}
      />
      <CapsuleBody
        expanded={expanded}
        sessionTitle={snap.sessionTitle || '新对话'}
        phaseLabel={CAPSULE_PHASE_LABELS[phase] ?? '运行中'}
        pendingApproval={snap.pendingApproval ?? null}
        approvalBusy={approvalBusy}
        userLine={userLine}
        detailLine={formatIdleDetail(snap.detailText, isRunning)}
        replyPreview={replyPreview}
        showVoiceBanner={voice.listening || voice.continuousVoice}
        voiceTranscript={voice.voiceTranscript}
        listening={voice.listening}
        draft={draft}
        placeholder={isRunning ? '实时插话引导当前任务…' : '直接发消息，或点击右侧语音…'}
        sending={sending}
        toast={toast}
        inputRef={inputRef}
        onDraftChange={setDraft}
        onSubmit={handleSubmit}
        onToggleVoice={() => void voice.toggleVoice()}
        onVoiceSend={() => voice.stopVoice(true, !voice.continuousVoice)}
        onDecideApproval={(allow) => void decideApproval(allow)}
      />
    </main>
  );
}
