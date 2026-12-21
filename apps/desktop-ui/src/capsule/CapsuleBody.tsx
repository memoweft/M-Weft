import type { FormEvent, RefObject } from 'react';
import type { CapsulePendingApproval } from '../api/contracts.generated';
import { MicIcon, SendArrowIcon } from './CapsuleIcons';

export interface CapsuleBodyProps {
  readonly expanded: boolean;
  readonly sessionTitle: string;
  readonly phaseLabel: string;
  readonly pendingApproval: CapsulePendingApproval | null;
  readonly approvalBusy: boolean;
  readonly userLine: string;
  readonly detailLine: string;
  readonly replyPreview: string;
  readonly showVoiceBanner: boolean;
  readonly voiceTranscript: string;
  readonly listening: boolean;
  readonly draft: string;
  readonly placeholder: string;
  readonly sending: boolean;
  readonly toast: string;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onDraftChange: (value: string) => void;
  readonly onSubmit: (e: FormEvent) => void;
  readonly onToggleVoice: () => void;
  readonly onVoiceSend: () => void;
  readonly onDecideApproval: (allow: boolean) => void;
}

export function CapsuleBody(props: CapsuleBodyProps) {
  return (
    <section id="capsule-body" className="capsule-body" hidden={!props.expanded}>
      <div className="cap-context-row">
        <span id="cap-session-title" className="cap-session-title">
          {props.sessionTitle}
        </span>
        <span className="cap-dot-sep" aria-hidden="true">
          ·
        </span>
        <span id="cap-phase-badge" className="cap-phase-badge">
          {props.phaseLabel}
        </span>
      </div>

      <div id="cap-approval-box" className="cap-approval-box" hidden={!props.pendingApproval}>
        <p id="cap-approval-reason" className="cap-approval-reason">
          {props.pendingApproval
            ? props.pendingApproval.reason || `请确认是否允许执行 ${props.pendingApproval.toolName || '此操作'}`
            : ''}
        </p>
        <div className="cap-approval-actions">
          <button
            type="button"
            id="cap-approve-allow"
            className="cap-btn is-allow"
            disabled={props.approvalBusy}
            onClick={() => props.onDecideApproval(true)}
          >
            允许一次
          </button>
          <button
            type="button"
            id="cap-approve-deny"
            className="cap-btn is-deny"
            disabled={props.approvalBusy}
            onClick={() => props.onDecideApproval(false)}
          >
            拒绝
          </button>
        </div>
      </div>

      <div id="cap-live-card" className="cap-live-card">
        <div id="cap-user-line" className="cap-user-line" hidden={!props.userLine}>
          {props.userLine ? `你：${props.userLine}` : ''}
        </div>
        <div id="cap-detail-line" className="cap-detail-line">
          {props.detailLine}
        </div>
        <div id="cap-reply-preview" className="cap-reply-preview" hidden={!props.replyPreview}>
          {props.replyPreview}
        </div>
      </div>

      <div id="cap-voice-banner" className="cap-voice-banner" hidden={!props.showVoiceBanner}>
        <span className="cap-eq" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </span>
        <span id="cap-voice-transcript" className="cap-voice-transcript">
          {props.voiceTranscript}
        </span>
        <button type="button" id="cap-voice-send" className="cap-voice-send-btn" onClick={props.onVoiceSend}>
          发送
        </button>
      </div>

      <form id="cap-steer-form" className="cap-steer-form" onSubmit={props.onSubmit}>
        <input
          ref={props.inputRef}
          id="cap-steer-input"
          className="cap-steer-input"
          type="text"
          autoComplete="off"
          placeholder={props.placeholder}
          maxLength={2000}
          value={props.draft}
          onChange={(e) => props.onDraftChange(e.target.value)}
        />
        <button
          type="button"
          id="cap-voice-dock"
          className="cap-input-icon cap-voice-btn"
          title="语音输入并发送"
          aria-label="语音输入"
          aria-pressed={props.listening}
          onClick={props.onToggleVoice}
        >
          <MicIcon />
        </button>
        <button
          type="submit"
          id="cap-send-btn"
          className="cap-send-circle"
          title="发送"
          aria-label="发送"
          disabled={props.sending}
        >
          <SendArrowIcon />
        </button>
      </form>

      <div id="cap-toast" className="cap-toast" role="status" aria-live="polite" hidden={!props.toast}>
        {props.toast}
      </div>
    </section>
  );
}
