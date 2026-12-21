import { useEffect, useRef } from 'react';
import {
  ChevronDownIcon,
  CloseIcon,
  FocusWindowIcon,
  LiveWaveIcon,
  MicIcon,
  PinIcon,
  SpeakerIcon,
  StopIcon,
} from './CapsuleIcons';

export interface CapsulePillProps {
  readonly compactTitle: string;
  readonly miniSub: string;
  readonly running: boolean;
  readonly expanded: boolean;
  readonly pinned: boolean;
  readonly listening: boolean;
  readonly continuousVoice: boolean;
  readonly ttsEnabled: boolean;
  readonly onToggleExpand: () => void;
  readonly onDragStart: () => void;
  readonly onRecenter: () => void;
  readonly onStopRun: () => void;
  readonly onToggleVoice: () => void;
  readonly onToggleContinuous: () => void;
  readonly onToggleTts: () => void;
  readonly onTogglePin: () => void;
  readonly onFocusMain: () => void;
  readonly onHide: () => void;
}

export function CapsulePill(props: CapsulePillProps) {
  const dragRef = useRef<{ x: number; y: number; dragged: boolean } | null>(null);
  const actionsRef = useRef(props);
  actionsRef.current = props;

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const start = dragRef.current;
      if (!start || start.dragged) return;
      if (Math.abs(e.screenX - start.x) + Math.abs(e.screenY - start.y) > 6) {
        start.dragged = true;
        actionsRef.current.onDragStart();
      }
    };
    const onUp = () => {
      const start = dragRef.current;
      if (!start) return;
      const wasDragged = start.dragged;
      dragRef.current = null;
      if (!wasDragged) actionsRef.current.onToggleExpand();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const showMiniSub = Boolean(props.miniSub) && !props.expanded;

  return (
    <header id="capsule-pill" className="capsule-pill" role="region" aria-label="M-Weft 悬浮胶囊">
      <div
        id="cap-drag-area"
        className="cap-main-hit"
        title="点击展开或收起 · 按住拖动位置 · 双击居中"
        onMouseDown={(e) => {
          if (e.button === 0) dragRef.current = { x: e.screenX, y: e.screenY, dragged: false };
        }}
        onDoubleClick={props.onRecenter}
      >
        <span className="cap-orb" aria-hidden="true">
          <span className="cap-orb-ring" />
          <span className="cap-orb-core" />
        </span>
        <div className="cap-title-stack">
          <span id="cap-status-text" className="cap-status-text">
            {props.compactTitle}
          </span>
          <span id="cap-mini-sub" className="cap-mini-sub" hidden={!showMiniSub}>
            {props.miniSub}
          </span>
        </div>
      </div>

      <div className="cap-pill-actions">
        <button
          type="button"
          id="cap-stop-pill"
          className="cap-ghost-btn is-stop"
          title="停止当前任务"
          aria-label="停止当前任务"
          hidden={!props.running}
          onClick={props.onStopRun}
        >
          <StopIcon />
        </button>

        <button
          type="button"
          id="cap-voice-pill"
          className="cap-ghost-btn cap-voice-btn"
          title="单次语音插话"
          aria-label="单次语音插话"
          aria-pressed={props.listening && !props.continuousVoice}
          onClick={props.onToggleVoice}
        >
          <MicIcon />
        </button>

        <button
          type="button"
          id="cap-live-voice-btn"
          className="cap-ghost-btn cap-live-btn"
          title="实时语音常开监听（随时说话插话，说“停止”秒停）"
          aria-label="实时语音常开监听"
          aria-pressed={props.continuousVoice}
          onClick={props.onToggleContinuous}
        >
          <LiveWaveIcon />
        </button>

        <button
          type="button"
          id="cap-tts-btn"
          className="cap-ghost-btn cap-exp-only"
          title={props.ttsEnabled ? '已开启语音播报回复（点击关闭）' : '开启语音播报回复'}
          aria-label="语音播报回复"
          aria-pressed={props.ttsEnabled}
          hidden={!props.expanded}
          onClick={props.onToggleTts}
        >
          <SpeakerIcon />
        </button>

        <button
          type="button"
          id="cap-pin-btn"
          className="cap-ghost-btn cap-exp-only"
          title={props.pinned ? '已固定（点击恢复自动隐藏）' : '固定显示（完成后不自动隐藏）'}
          aria-label="固定显示"
          aria-pressed={props.pinned}
          hidden={!props.expanded}
          onClick={props.onTogglePin}
        >
          <PinIcon />
        </button>

        <button
          type="button"
          id="cap-focus-pill"
          className="cap-ghost-btn"
          title="回到 M-Weft 主窗口"
          aria-label="回到主窗口"
          onClick={props.onFocusMain}
        >
          <FocusWindowIcon />
        </button>

        <button
          type="button"
          id="cap-expand-pill"
          className="cap-ghost-btn"
          title={props.expanded ? '收起' : '展开'}
          aria-label="展开或收起"
          aria-expanded={props.expanded}
          onClick={props.onToggleExpand}
        >
          <ChevronDownIcon />
        </button>

        <button
          type="button"
          id="cap-hide-btn"
          className="cap-ghost-btn cap-exp-only"
          title="隐藏悬浮胶囊"
          aria-label="隐藏悬浮胶囊"
          hidden={!props.expanded}
          onClick={props.onHide}
        >
          <CloseIcon />
        </button>
      </div>
    </header>
  );
}
