import { Fragment } from 'react';
import { formatSearchDate } from '../shared/text';
import type { SearchRowItem, WeftUiCoreGlobal } from './bridge';

export function IconSprite({ name, size = 20 }: { readonly name: string; readonly size?: number }) {
  return (
    <svg className="wm-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <use href={`/personal/v1/ui/icons.svg#${name}`} />
    </svg>
  );
}

export function HighlightText({ text, query }: { readonly text: string; readonly query: string }) {
  const q = query.trim();
  if (!q) return <span>{text}</span>;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: Array<{ readonly value: string; readonly hit: boolean }> = [];
  let pos = 0;
  let hit = lower.indexOf(needle, pos);
  while (hit >= 0) {
    if (hit > pos) parts.push({ value: text.slice(pos, hit), hit: false });
    parts.push({ value: text.slice(hit, hit + q.length), hit: true });
    pos = hit + q.length;
    hit = lower.indexOf(needle, pos);
  }
  if (pos < text.length) parts.push({ value: text.slice(pos), hit: false });
  return (
    <span>
      {parts.map((part, idx) =>
        part.hit ? (
          <mark key={idx} className="search-highlight">
            {part.value}
          </mark>
        ) : (
          <Fragment key={idx}>{part.value}</Fragment>
        ),
      )}
    </span>
  );
}

export function SearchResultRow({
  row,
  index,
  selected,
  query,
  timeZone,
  uiCore,
  onActivate,
  onHover,
  onMenu,
}: {
  readonly row: SearchRowItem;
  readonly index: number;
  readonly selected: boolean;
  readonly query: string;
  readonly timeZone: string;
  readonly uiCore: WeftUiCoreGlobal | undefined;
  readonly onActivate: () => void;
  readonly onHover: () => void;
  readonly onMenu?: (trigger: HTMLElement) => void;
}) {
  const status = row.type === 'chats' && uiCore ? uiCore.sessionStatus(row) : null;
  const rightText = row.needsAttention
    ? (uiCore?.sessionStatus(row).label ?? '')
    : formatSearchDate(row.snippet ? row.at : row.meta, timeZone);

  return (
    <div
      id={`search-option-${index}`}
      className={`search-result-row${selected ? ' is-selected' : ''}`}
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      aria-description={status?.rank ? status.label : undefined}
      data-key={row.key}
      onClick={onActivate}
      onPointerMove={onHover}
    >
      <IconSprite name={row.icon || 'chat'} size={20} />
      <div className="search-result-copy">
        <div className="search-result-title">
          <HighlightText text={row.title} query={query} />
        </div>
        {row.snippet && (
          <div className="search-result-snippet">
            <HighlightText text={row.snippet} query={query} />
          </div>
        )}
      </div>
      <span className="search-result-meta">{rightText}</span>
      <div className="search-result-end">
        {row.type === 'chats' && (
          <span className="session-status" data-tooltip={status?.rank ? status.label : undefined}>
            {status && status.rank > 0 && (
              <span
                className={
                  status.kind === 'running'
                    ? 'session-running-dot'
                    : `session-unread-dot is-${status.kind}`
                }
                role="img"
                aria-label={status.label}
              />
            )}
          </span>
        )}
        {row.type !== 'actions' && (
          <button
            type="button"
            className="chat-icon-button search-result-more"
            aria-label={`操作 ${row.title}`}
            aria-haspopup="menu"
            onClick={(event) => {
              event.stopPropagation();
              onMenu?.(event.currentTarget);
            }}
          >
            <IconSprite name="more" size={20} />
          </button>
        )}
        <kbd className="search-enter" aria-hidden="true">
          ↵
        </kbd>
      </div>
    </div>
  );
}
