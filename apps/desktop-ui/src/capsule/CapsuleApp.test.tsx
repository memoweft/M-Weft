import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapsuleApp } from './CapsuleApp';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('CapsuleApp (React 19)', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/capsule/state')) {
          return {
            ok: true,
            json: async () => ({
              active: false,
              running: false,
              phase: 'idle',
              sessionId: 'sess-1',
              sessionTitle: '测试对话',
              statusText: 'M-Weft 待命',
              detailText: '随时语音或文字交办任务',
              latestUserMessage: '',
              latestReply: '',
              pendingApproval: null,
              updatedAt: '2026-12-21T00:00:00Z',
            }),
          };
        }
        return { ok: true, json: async () => ({ ok: true }) };
      }),
    );
  });

  afterEach(() => {
    container.remove();
    vi.unstubAllGlobals();
  });

  it('renders M-Weft compact capsule and expands smoothly on toggle click', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<CapsuleApp />);
    });

    const shell = container.querySelector('#capsule-root');
    expect(shell).not.toBeNull();
    expect(shell?.getAttribute('data-react-capsule')).toBe('true');
    expect(shell?.getAttribute('data-expanded')).toBe('false');
    expect(container.querySelector('#cap-status-text')?.textContent).toBe('M-Weft 待命');

    const expandBtn = container.querySelector<HTMLButtonElement>('#cap-expand-pill');
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn?.click();
    });

    expect(shell?.getAttribute('data-expanded')).toBe('true');
    expect(container.querySelector('#capsule-body')?.hasAttribute('hidden')).toBe(false);
    expect(container.querySelector('#cap-session-title')?.textContent).toBe('测试对话');

    await act(async () => {
      root.unmount();
    });
  });
});
