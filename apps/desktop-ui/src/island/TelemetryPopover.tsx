import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type SessionTelemetryRaw, type WeftCoreRuntime, weftGlobals } from './bridge';

export interface TelemetryPopoverMountArgs {
  readonly core: WeftCoreRuntime;
  readonly trigger: HTMLElement;
  readonly onOpenUsage: () => void;
}

export interface TelemetryPopoverController {
  readonly bind: (args: TelemetryPopoverMountArgs) => void;
}

function fmtMs(ms: number | undefined): string {
  if (!Number.isFinite(ms) || !ms || ms <= 0) return '—';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function fmtTps(v: number | undefined): string {
  if (!Number.isFinite(v) || !v || v <= 0) return '—';
  return v >= 1000 ? `${(v / 1000).toFixed(1)}K tok/s` : `${Math.round(v)} tok/s`;
}

function fmtTok(n: number | undefined): string {
  const compact = weftGlobals().WeftUiCore?.compactTokens;
  return compact ? compact(n || 0) : String(n || 0);
}

function readTelemetry(core: WeftCoreRuntime | null): SessionTelemetryRaw | null {
  if (!core || core.state.newConversation) return null;
  if (core.inLogicalTimeline?.()) {
    return core.state.chatWindow?.telemetry ?? null;
  }
  const sid = core.state.selectedSessionId;
  return sid ? (core.state.sessionTelemetry?.[sid] ?? null) : null;
}

export function TelemetryPopoverHost({
  onControllerReady,
}: {
  readonly onControllerReady: (ctrl: TelemetryPopoverController) => void;
}) {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState<SessionTelemetryRaw | null>(null);
  const [coords, setCoords] = useState<{ readonly top: number; readonly left: number } | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const argsRef = useRef<TelemetryPopoverMountArgs | null>(null);
  const pinnedRef = useRef(false);
  const hoverOpenedAtRef = useRef(0);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isOpenRef = useRef(false);
  isOpenRef.current = open;

  const positionPopover = useCallback(() => {
    const pop = popRef.current;
    const trigger = argsRef.current?.trigger;
    if (!pop || !trigger) return;
    const tr = trigger.getBoundingClientRect();
    const pr = pop.getBoundingClientRect();
    const pad = 12;
    const gap = 10;
    const pw = pr.width > 0 ? pr.width : 318;
    const ph = pr.height > 0 ? pr.height : 260;

    let top = tr.top - ph - gap;
    if (top < pad) {
      top = Math.min(window.innerHeight - ph - pad, tr.bottom + gap);
    }
    top = Math.max(pad, top);

    const centeredLeft = tr.left + tr.width / 2 - pw / 2;
    const left = Math.max(pad, Math.min(window.innerWidth - pw - pad, centeredLeft));
    setCoords({ top: Math.round(top), left: Math.round(left) });
  }, []);

  const openPop = useCallback(() => {
    const args = argsRef.current;
    if (!args) return;
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    const next = readTelemetry(args.core);
    if (!next) {
      setOpen(false);
      return;
    }
    setRaw(next);
    setOpen(true);
    args.trigger.setAttribute('aria-expanded', 'true');
  }, []);

  const closePop = useCallback((delay = 0, force = false) => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    if (!force && pinnedRef.current) return;
    const hide = () => {
      pinnedRef.current = false;
      setOpen(false);
      argsRef.current?.trigger.setAttribute('aria-expanded', 'false');
    };
    if (delay > 0) closeTimerRef.current = setTimeout(hide, delay);
    else hide();
  }, []);

  useLayoutEffect(() => {
    if (open && raw) {
      positionPopover();
    }
  }, [open, raw, positionPopover]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => positionPopover();
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, [open, positionPopover]);

  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    onControllerReady({
      bind(args) {
        cleanupRef.current?.();
        argsRef.current = args;
        const { trigger } = args;
        trigger.style.cursor = 'pointer';
        trigger.setAttribute('aria-haspopup', 'dialog');
        trigger.setAttribute('aria-expanded', 'false');

        const onTriggerClick = (event: MouseEvent) => {
          event.stopPropagation();
          if (!isOpenRef.current) {
            pinnedRef.current = true;
            openPop();
          } else if (!pinnedRef.current && Date.now() - hoverOpenedAtRef.current < 480) {
            pinnedRef.current = true;
            if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
          } else {
            closePop(0, true);
          }
        };
        const onTriggerEnter = () => {
          if (!isOpenRef.current) {
            hoverOpenedAtRef.current = Date.now();
            openPop();
          } else if (closeTimerRef.current) {
            clearTimeout(closeTimerRef.current);
          }
        };
        const onTriggerLeave = () => closePop(200, false);
        const onDocClick = (event: MouseEvent) => {
          const t = event.target as Node | null;
          if (isOpenRef.current && t && !popRef.current?.contains(t) && !trigger.contains(t)) {
            closePop(0, true);
          }
        };
        // Capture phase: consume Escape when closing telemetry popover so global Escape stop() does not fire.
        const onDocKeyDown = (event: KeyboardEvent) => {
          if (event.key === 'Escape' && isOpenRef.current) {
            event.preventDefault();
            event.stopImmediatePropagation();
            closePop(0, true);
          }
        };

        trigger.addEventListener('click', onTriggerClick);
        trigger.addEventListener('mouseenter', onTriggerEnter);
        trigger.addEventListener('mouseleave', onTriggerLeave);
        document.addEventListener('click', onDocClick);
        document.addEventListener('keydown', onDocKeyDown, true);

        cleanupRef.current = () => {
          trigger.removeEventListener('click', onTriggerClick);
          trigger.removeEventListener('mouseenter', onTriggerEnter);
          trigger.removeEventListener('mouseleave', onTriggerLeave);
          document.removeEventListener('click', onDocClick);
          document.removeEventListener('keydown', onDocKeyDown, true);
        };
      },
    });
    return () => {
      cleanupRef.current?.();
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, [closePop, onControllerReady, openPop]);

  const ctxUsed = raw?.contextUsage?.usedTokens ?? 0;
  const ctxWin = raw?.contextUsage?.contextWindow ?? 262144;
  const modelBadge = raw?.modelName
    ? `${raw.modelIsLocal ? '本机 · ' : ''}${raw.modelName}`
    : '当前模型';

  const stats: Array<readonly [string, string, boolean]> = raw
    ? [
        ['纯解码速度', fmtTps(raw.tokensPerSecond), true],
        ['预填充速度', fmtTps(raw.promptTokPerSec), false],
        ['首字延迟 TTFT', fmtMs(raw.ttftMs), false],
        ['本轮耗时', fmtMs(raw.lastTurnMs), false],
        ...(raw.draftAcceptRate != null
          ? ([['投机采样命中', `${raw.draftAcceptRate}%`, false]] as const)
          : []),
        ['KV 缓存命中', raw.cacheHitRate != null ? `${raw.cacheHitRate}%` : '—', false],
      ]
    : [];

  return (
    <div
      ref={popRef}
      id="telemetry-popover"
      className="telemetry-popover"
      role="dialog"
      aria-label="模型实时遥测"
      data-react-telemetry="true"
      data-side="top"
      hidden={!open || !raw}
      style={
        coords
          ? { position: 'fixed', top: `${coords.top}px`, left: `${coords.left}px`, zIndex: 1300 }
          : { position: 'fixed', top: '12px', left: '12px', zIndex: 1300 }
      }
      onMouseEnter={() => {
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      }}
      onMouseLeave={() => closePop(160, false)}
    >
      {raw && (
        <>
          <div className="tele-pop-head">
            <strong>模型实时遥测</strong>
            <span className="tele-pop-model">{modelBadge}</span>
          </div>
          <div className="tele-pop-grid">
            {stats.map(([k, v, hi]) => (
              <div key={k} className={`tele-pop-cell${hi ? ' is-accent' : ''}`}>
                <span className="tele-pop-k">{k}</span>
                <strong className="tele-pop-v">{v}</strong>
              </div>
            ))}
          </div>
          <div className="tele-pop-rows">
            <div className="tele-pop-row">
              <span className="muted">累计输入 / 缓存</span>
              <span className="tele-pop-num">
                {fmtTok(raw.promptTokens)} / {fmtTok(raw.cacheReadTokens)}
              </span>
            </div>
            <div className="tele-pop-row">
              <span className="muted">累计输出 / 思考</span>
              <span className="tele-pop-num">
                {fmtTok(raw.completionTokens)} / {fmtTok(raw.reasoningTokens)}
              </span>
            </div>
            <div className="tele-pop-row">
              <span className="muted">上下文占用</span>
              <span className="tele-pop-num">
                {fmtTok(ctxUsed)} / {fmtTok(ctxWin)}
              </span>
            </div>
          </div>
          <div className="tele-pop-foot">
            <button
              type="button"
              className="button quiet small"
              onClick={() => {
                closePop(0, true);
                argsRef.current?.onOpenUsage();
              }}
            >
              查看完整用量统计 →
            </button>
          </div>
        </>
      )}
    </div>
  );
}
