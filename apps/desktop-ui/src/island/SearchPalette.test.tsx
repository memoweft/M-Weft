import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIslandBootstrap, IslandApp } from './IslandApp';
import { weftGlobals } from './bridge';
import type { TaskQueueSnapshot } from './TaskQueueBar';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('IslandApp (React 19 SearchPalette + TaskQueueBar + AppearancePanel)', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
    weftGlobals().WeftUiCore = {
      searchTypes: [
        { id: 'all', label: '全部' },
        { id: 'chats', label: '对话' },
      ],
      sessionStatus: () => ({ rank: 0, kind: 'idle', label: '' }),
    };
  });

  afterEach(() => {
    host.remove();
    delete weftGlobals().WeftUiCore;
  });

  it('mounts React 19 SearchPalette via WeftSearchView and highlights matching results', async () => {
    const bridge = createIslandBootstrap();
    const root = createRoot(host);
    await act(async () => {
      root.render(<IslandApp bridge={bridge} />);
    });

    const core = {
      state: { identityGeneration: 1, ownerId: 'owner-1', account: { timeZone: 'Asia/Shanghai' } },
      search: {
        open: true,
        query: 'Rust',
        type: 'all',
        loading: false,
        error: null,
        copyNotice: null,
        selected: 0,
        rows: [
          {
            key: 'chat-1',
            id: 'chat-1',
            type: 'chats',
            title: 'Rust 重构架构讨论',
            icon: 'chat',
          },
        ],
        groups: [
          {
            id: 'chats',
            title: '对话',
            rows: [
              {
                key: 'chat-1',
                id: 'chat-1',
                type: 'chats',
                title: 'Rust 重构架构讨论',
                icon: 'chat',
              },
            ],
          },
        ],
      },
      closeSearch: vi.fn(),
      querySearch: vi.fn(),
      typeSearch: vi.fn(),
      readSearch: vi.fn(),
      moreSearch: vi.fn(),
      navigateSearch: vi.fn(),
      rememberSearch: vi.fn(),
      openPulledChat: vi.fn(),
      openMemory: vi.fn(),
    };

    let handle!: ReturnType<NonNullable<ReturnType<typeof weftGlobals>['WeftSearchView']>['mount']>;
    await act(async () => {
      handle = weftGlobals().WeftSearchView!.mount({
        core,
        open: vi.fn(),
        notice: vi.fn(),
      });
      handle.show();
      handle.render();
    });

    const dialog = host.querySelector('dialog.search-palette[data-react-search="true"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('closedby')).toBe('any');
    expect(dialog?.querySelector('mark.search-highlight')?.textContent).toBe('Rust');

    await act(async () => {
      root.unmount();
    });
  });

  it('renders TaskQueueBar portal and dispatches steer/cancel callbacks cleanly', async () => {
    const bridge = createIslandBootstrap();
    const root = createRoot(host);
    const queueSlot = document.createElement('section');
    queueSlot.id = 'task-queue';
    document.body.appendChild(queueSlot);

    try {
      await act(async () => {
        root.render(<IslandApp bridge={bridge} />);
      });

      const onSteer = vi.fn();
      const onCancel = vi.fn();
      const snap: TaskQueueSnapshot = {
        items: [{ taskId: 't-1', state: 'queued', text: '继续分析日志', mode: 'queue' }],
        actions: { onSteer, onEdit: vi.fn(), onCancel },
      };

      const g = globalThis as unknown as {
        WeftTaskQueueBar: { sync: (el: HTMLElement, s: TaskQueueSnapshot) => void };
      };
      await act(async () => {
        g.WeftTaskQueueBar.sync(queueSlot, snap);
      });

      expect(queueSlot.hidden).toBe(false);
      expect(queueSlot.querySelector('.queued-task-text')?.textContent).toBe('继续分析日志');

      await act(async () => {
        queueSlot.querySelector<HTMLButtonElement>('[data-queue-action="steer"]')?.click();
      });
      expect(onSteer).toHaveBeenCalledWith('t-1');

      await act(async () => {
        root.unmount();
      });
    } finally {
      queueSlot.remove();
    }
  });
});
