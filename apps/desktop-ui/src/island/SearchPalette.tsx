import { useCallback, useEffect, useRef, useState } from 'react';
import {
  prefersReducedMotion,
  type SearchRowItem,
  type SearchViewHandle,
  type SearchViewMountArgs,
  supportsTopLayerExit,
  weftGlobals,
} from './bridge';
import { IconSprite, SearchResultRow } from './SearchResultRow';

export interface SearchPaletteController {
  readonly bind: (args: SearchViewMountArgs) => SearchViewHandle;
}

const KEY_HINTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['关闭', ['Esc']],
  ['切换类型', ['←', '→']],
  ['上下选择', ['↑', '↓']],
  ['打开', ['↵']],
  ['操作', ['Alt', '↵']],
];

export function SearchPaletteHost({
  onControllerReady,
}: {
  readonly onControllerReady: (ctrl: SearchPaletteController) => void;
}) {
  const [mountArgs, setMountArgs] = useState<SearchViewMountArgs | null>(null);
  const [version, setVersion] = useState(0);
  const [closing, setClosing] = useState(false);

  const argsRef = useRef<SearchViewMountArgs | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resultsRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const closingPromiseRef = useRef<Promise<void> | null>(null);

  const bump = useCallback(() => setVersion((v) => v + 1), []);

  const activateRow = useCallback(async (row: SearchRowItem) => {
    const args = argsRef.current;
    if (!args) return;
    const { core, open, notice } = args;
    if (row.copyChatId) {
      await core.closeSearch();
      await core.openPulledChat(row.copyChatId);
      return;
    }
    if (row.copyMemory) {
      await core.closeSearch();
      await core.openMemory();
      const queryEl = document.querySelector<HTMLInputElement>('.synced-memory input');
      if (queryEl) {
        queryEl.value = row.title;
        queryEl.dispatchEvent(new Event('input'));
      }
      return;
    }
    const token = `${core.state.identityGeneration}:${core.state.ownerId}`;
    try {
      core.rememberSearch(row);
      await core.closeSearch();
      if (core.search.open || token !== `${core.state.identityGeneration}:${core.state.ownerId}`) {
        return;
      }
      await open(row);
    } catch (error) {
      if (token === `${core.state.identityGeneration}:${core.state.ownerId}`) {
        notice(core.failureMessage?.(error) || '暂时无法打开，请重试。');
      }
    }
  }, []);

  const showDialog = useCallback(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    closingPromiseRef.current = null;
    setClosing(false);
    dialog.removeAttribute('data-closing');
    dialog.inert = false;
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    bump();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [bump]);

  const hideDialog = useCallback((): Promise<void> => {
    const dialog = dialogRef.current;
    if (!dialog || !dialog.open) return Promise.resolve();
    if (closingPromiseRef.current) return closingPromiseRef.current;

    dialog.inert = true;
    const finish = () => {
      dialog.removeAttribute('data-closing');
      if (dialog.open) dialog.close();
      dialog.inert = false;
      setClosing(false);
      closingPromiseRef.current = null;
      const ret = returnFocusRef.current;
      if (
        ret?.isConnected &&
        !document.querySelector('dialog[open]') &&
        (document.activeElement === document.body || document.activeElement === ret)
      ) {
        ret.focus();
      }
      bump();
    };

    if (prefersReducedMotion() || supportsTopLayerExit()) {
      finish();
      return Promise.resolve();
    }

    setClosing(true);
    dialog.setAttribute('data-closing', '');
    const p = (async () => {
      const anims = dialog.getAnimations({ subtree: true });
      if (anims.length > 0) {
        await Promise.race([
          Promise.allSettled(anims.map((a) => a.finished)),
          new Promise<void>((r) => setTimeout(r, 320)),
        ]);
      }
      if (dialog.hasAttribute('data-closing')) finish();
    })();
    closingPromiseRef.current = p;
    return p;
  }, [bump]);

  const syncSelectionScroll = useCallback(() => {
    bump();
    requestAnimationFrame(() => {
      const selectedIdx = argsRef.current?.core.search.selected ?? 0;
      const option = resultsRef.current?.querySelector<HTMLElement>(`#search-option-${selectedIdx}`);
      option?.scrollIntoView({ block: 'nearest' });
    });
  }, [bump]);

  useEffect(() => {
    onControllerReady({
      bind(args) {
        argsRef.current = args;
        setMountArgs(args);
        bump();
        return {
          show: showDialog,
          hide: hideDialog,
          render: bump,
          select: syncSelectionScroll,
          activate: activateRow,
          get dialog() {
            return dialogRef.current;
          },
        };
      },
    });
  }, [activateRow, bump, hideDialog, onControllerReady, showDialog, syncSelectionScroll]);

  // Modern Web Guidance: closedby="any" fallback when browser lacks HTMLDialogElement.prototype.closedBy
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onCancel = (event: Event) => {
      event.preventDefault();
      void argsRef.current?.core.closeSearch();
    };
    const onBackdropClick = (event: MouseEvent) => {
      if ('closedBy' in HTMLDialogElement.prototype) return;
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) void argsRef.current?.core.closeSearch();
    };
    const onNativeClose = () => {
      if (argsRef.current?.core.search.open) {
        void argsRef.current.core.closeSearch();
      }
    };
    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('click', onBackdropClick);
    dialog.addEventListener('close', onNativeClose);
    return () => {
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('click', onBackdropClick);
      dialog.removeEventListener('close', onNativeClose);
    };
  }, []);

  const core = mountArgs?.core;
  const model = core?.search;
  const uiCore = weftGlobals().WeftUiCore;
  const searchTypes = uiCore?.searchTypes ?? [];
  const timeZone = core?.state.account?.timeZone || 'Asia/Shanghai';
  const isOpen = Boolean(model?.open);
  const query = model?.query ?? '';
  const selectedIndex = model?.selected ?? 0;

  // Keep version referenced so strict noUnusedLocals is happy
  void version;

  let runningRowIdx = 0;

  return (
    <dialog
      ref={dialogRef}
      className={`dialog search-palette${mountArgs?.mobile ? ' search-fullscreen' : ''}${model?.loading ? ' is-searching' : ''}`}
      aria-label="搜索"
      data-react-search="true"
      data-closing={closing ? '' : undefined}
      {...({ closedby: 'any' } as Record<string, string>)}
      onKeyDown={(event) => {
        if (!core || event.nativeEvent.isComposing) return;
        const targetEl = event.target as HTMLElement | null;
        if (targetEl?.closest('[role=menu]')) return;
        const shortcuts = weftGlobals().WeftShortcuts;
        if (!shortcuts) return;
        const navIds = [
          'searchClose',
          'searchUp',
          'searchDown',
          'searchFirst',
          'searchLast',
          'searchLeft',
          'searchRight',
        ];
        const navHandlers = Object.fromEntries(
          navIds.map((id) => [
            id,
            (e: KeyboardEvent, row: { readonly key: string }) => {
              if (['Home', 'End'].includes(row.key) && e.target === inputRef.current) return false;
              e.stopPropagation();
              core.navigateSearch(row.key);
              return undefined;
            },
          ]),
        );
        shortcuts.dispatch(event.nativeEvent, {
          ...navHandlers,
          searchOpen: () => {
            if (event.target !== inputRef.current) return false;
            const row = core.search.rows[core.search.selected];
            if (row) void activateRow(row);
            return undefined;
          },
          searchMenu: () => {
            if (event.target !== inputRef.current) return false;
            const row = core.search.rows[core.search.selected];
            const btn = resultsRef.current
              ?.querySelectorAll<HTMLElement>('[role=option]')
              [core.search.selected]?.querySelector<HTMLElement>('.search-result-more');
            if (row && btn) mountArgs?.menu?.(row, btn);
            return undefined;
          },
        });
      }}
    >
      <div className="search-palette-head">
        <IconSprite name="search" size={20} />
        <input
          ref={inputRef}
          className="search-palette-input"
          type="search"
          maxLength={120}
          placeholder="搜索对话、项目、成果…"
          aria-label="搜索内容"
          role="combobox"
          aria-expanded="true"
          aria-controls="search-results"
          aria-autocomplete="list"
          aria-activedescendant={
            isOpen && model && model.rows.length > 0 ? `search-option-${selectedIndex}` : undefined
          }
          value={query}
          onChange={(e) => {
            core?.querySearch(e.target.value);
            bump();
          }}
        />
        <button
          type="button"
          className="icon-button search-palette-close"
          aria-label="关闭搜索"
          onClick={() => void core?.closeSearch()}
        >
          <IconSprite name="deny" size={20} />
        </button>
      </div>

      <div className="search-palette-types" role="tablist" aria-label="搜索类型">
        {searchTypes.map((t) => {
          const chosen = model?.type === t.id;
          return (
            <button
              key={t.id}
              type="button"
              className="search-type filter-chip"
              role="tab"
              data-type={t.id}
              aria-selected={chosen}
              aria-pressed={chosen}
              tabIndex={chosen ? 0 : -1}
              onClick={() => void core?.typeSearch(t.id)}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <p className="search-palette-feedback" role="status" aria-live="polite">
        {model?.loading ? '正在搜索…' : model?.copyNotice || `${model?.rows.length ?? 0} 项`}
      </p>

      <div
        ref={resultsRef}
        id="search-results"
        className="search-palette-results"
        role="listbox"
        aria-label="搜索结果"
        aria-busy={Boolean(model?.loading)}
      >
        {isOpen && model && (
          <>
            {model.loading && model.groups.every((g) => g.rows.length === 0) ? (
              <div className="wm-skeleton" aria-hidden="true">
                <div className="wm-skeleton-row" />
                <div className="wm-skeleton-row" />
                <div className="wm-skeleton-row" />
                <div className="wm-skeleton-row" />
              </div>
            ) : (
              <>
                {model.error && (
                  <div className="search-error" role="alert">
                    <span>{model.error}</span>
                    <button
                      type="button"
                      className="button secondary small"
                      onClick={() => void core?.readSearch()}
                    >
                      重试
                    </button>
                  </div>
                )}

                {(model.groups.some((g) => g.id === 'empty') ||
                  (!model.groups.some((g) => g.rows.length > 0) && !model.error)) && (
                  <div className="search-empty">
                    <IconSprite name="search" size={20} />
                    <strong>没有找到相关内容</strong>
                    <p className="muted">试试其他关键词，或从这句话开始新的旁聊。</p>
                  </div>
                )}

                {model.groups.map((group) => {
                  if (group.rows.length === 0) return null;
                  const available = group.allRows?.length || group.rows.length;
                  return (
                    <div
                      key={group.id}
                      className="search-result-group"
                      role="group"
                      aria-label={group.title || '操作'}
                    >
                      {group.title && <h2 className="search-group-title">{group.title}</h2>}
                      {group.rows.map((row) => {
                        const idx = runningRowIdx++;
                        return (
                          <SearchResultRow
                            key={row.key || `${group.id}-${idx}`}
                            row={row}
                            index={idx}
                            selected={idx === selectedIndex}
                            query={query}
                            timeZone={timeZone}
                            uiCore={uiCore}
                            onActivate={() => void activateRow(row)}
                            onHover={() => {
                              if (core && core.search.selected !== idx) {
                                core.search.selected = idx;
                                bump();
                              }
                            }}
                            onMenu={
                              mountArgs?.menu
                                ? (trigger) => mountArgs.menu?.(row, trigger)
                                : undefined
                            }
                          />
                        );
                      })}
                      {(group.cursor || available > group.rows.length) && (
                        <button
                          type="button"
                          className="button quiet small search-more"
                          disabled={group.busy === true}
                          onClick={() => void core?.moreSearch(group.id)}
                        >
                          {group.total ? `查看全部 ${group.total} 条` : '查看更多'}
                        </button>
                      )}
                      {group.indexState === 'building' && (
                        <button
                          type="button"
                          className="button quiet small"
                          onClick={() => void core?.readSearch()}
                        >
                          旧内容正在建立搜索索引 · 更新结果
                        </button>
                      )}
                    </div>
                  );
                })}
              </>
            )}
          </>
        )}
      </div>

      <div className="search-palette-footer">
        {KEY_HINTS.map(([label, keys]) => (
          <span key={label} className="search-key-hint">
            {label}
            {keys.map((k) => (
              <kbd key={k} className="search-key">
                {k}
              </kbd>
            ))}
          </span>
        ))}
      </div>
    </dialog>
  );
}
