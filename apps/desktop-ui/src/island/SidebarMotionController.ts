import { prefersReducedMotion } from './bridge';

/**
 * Modern Web Guidance: Smooth compositor-driven list reordering (FLIP fallback +
 * view-transition-name tagging) and gentle conversation-switch fade transitions
 * without touching layout geometry or blocking interaction.
 */
export function attachMotionEnhancements(): () => void {
  const cleanups: Array<() => void> = [];
  const lastRects = new Map<string, number>();

  const tagAndAnimateSidebarRows = (list: HTMLElement) => {
    const rows = Array.from(list.querySelectorAll<HTMLElement>('.session-row[data-session-id]'));
    const nextRects = new Map<string, number>();
    const reduced = prefersReducedMotion() || document.hidden;

    for (const row of rows) {
      const sid = row.dataset.sessionId;
      if (!sid) continue;
      const safeName = `wm-sr-${sid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 36)}`;
      row.style.setProperty('view-transition-name', safeName);
      row.classList.add('wm-vt-session-row');

      const top = row.getBoundingClientRect().top;
      nextRects.set(sid, top);

      if (!reduced) {
        const prevTop = lastRects.get(sid);
        if (prevTop !== undefined) {
          const deltaY = prevTop - top;
          if (Math.abs(deltaY) >= 4 && Math.abs(deltaY) <= 420) {
            row.animate(
              [
                { transform: `translateY(${deltaY}px)` },
                { transform: 'translateY(0)' },
              ],
              {
                duration: 210,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              },
            );
          }
        }
      }
    }

    lastRects.clear();
    for (const [k, v] of nextRects) lastRects.set(k, v);
  };

  const sessionList = document.getElementById('session-list');
  if (sessionList) {
    tagAndAnimateSidebarRows(sessionList);
    let rafId = 0;
    const observer = new MutationObserver(() => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        tagAndAnimateSidebarRows(sessionList);
      });
    });
    observer.observe(sessionList, { childList: true, subtree: true });
    cleanups.push(() => {
      observer.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
    });
  }

  // Smooth fade-lift on conversation switch (only when active chat title/session changes)
  const titleEl = document.getElementById('assistant-title');
  const scrollEl = document.getElementById('chat-scroll');
  if (titleEl && scrollEl) {
    let prevTitle = titleEl.textContent ?? '';
    const titleObs = new MutationObserver(() => {
      const nextTitle = titleEl.textContent ?? '';
      if (nextTitle === prevTitle) return;
      prevTitle = nextTitle;
      if (prefersReducedMotion() || document.hidden) return;
      scrollEl.animate(
        [
          { opacity: 0.72, transform: 'translateY(5px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ],
        {
          duration: 180,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        },
      );
    });
    titleObs.observe(titleEl, { childList: true, characterData: true, subtree: true });
    cleanups.push(() => titleObs.disconnect());
  }

  // Smooth pop-in on account popover open
  const accountMenu = document.getElementById('account-menu');
  if (accountMenu) {
    let wasHidden = accountMenu.hidden;
    const accObs = new MutationObserver(() => {
      const nowHidden = accountMenu.hidden;
      if (wasHidden && !nowHidden && !prefersReducedMotion()) {
        accountMenu.animate(
          [
            { opacity: 0, transform: 'translateY(6px) scale(0.97)' },
            { opacity: 1, transform: 'translateY(0) scale(1)' },
          ],
          {
            duration: 165,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          },
        );
      }
      wasHidden = nowHidden;
    });
    accObs.observe(accountMenu, { attributes: true, attributeFilter: ['hidden'] });
    cleanups.push(() => accObs.disconnect());
  }

  return () => {
    for (const fn of cleanups) fn();
  };
}
