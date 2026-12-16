import copy from './copy.js';

document.documentElement.classList.add('has-js');

const menus = [...document.querySelectorAll('.menu-trigger')];
const closeMenus = (except = null) => {
  for (const btn of menus) {
    if (btn === except) continue;
    btn.setAttribute('aria-expanded', 'false');
    const panel = document.getElementById(btn.dataset.menu);
    if (panel) panel.hidden = true;
  }
};

for (const btn of menus) {
  btn.addEventListener('click', e => {
    e.stopPropagation();
    const panel = document.getElementById(btn.dataset.menu);
    if (!panel) return;
    const open = btn.getAttribute('aria-expanded') === 'true';
    closeMenus(btn);
    btn.setAttribute('aria-expanded', String(!open));
    panel.hidden = open;
  });
}

document.addEventListener('click', e => {
  if (!e.target.closest('.menu-wrap')) closeMenus();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeMenus();
});

// Theme switcher synced with theme.js storage key
const themeButtons = [...document.querySelectorAll('[data-theme-choice]')];
const syncThemeButtons = () => {
  const saved = localStorage.getItem('weftmate-site-theme') || 'system';
  for (const b of themeButtons) {
    b.setAttribute('aria-pressed', String(b.dataset.themeChoice === saved));
  }
};
for (const b of themeButtons) {
  b.addEventListener('click', () => {
    const mode = b.dataset.themeChoice;
    if (window.weftmateTheme) {
      window.weftmateTheme.set(mode);
    } else if (mode === 'system') {
      localStorage.removeItem('weftmate-site-theme');
      document.documentElement.removeAttribute('data-theme');
    } else {
      localStorage.setItem('weftmate-site-theme', mode);
      document.documentElement.setAttribute('data-theme', mode);
    }
    syncThemeButtons();
    closeMenus();
  });
}
syncThemeButtons();

// Interactive Workbench tabs & controls
const wb = document.querySelector('[data-workbench]');
if (wb) {
  const tabs = [...wb.querySelectorAll('[data-wb-tab]')];
  const panels = [...wb.querySelectorAll('[data-wb-panel]')];
  const selectTab = idx => {
    tabs.forEach((t, i) => {
      const active = i === idx;
      t.setAttribute('aria-selected', String(active));
      t.tabIndex = active ? 0 : -1;
    });
    panels.forEach((p, i) => { p.hidden = i !== idx; });
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => selectTab(i));
    t.addEventListener('keydown', e => {
      if (e.key === 'ArrowRight') { const next = (i + 1) % tabs.length; selectTab(next); tabs[next].focus(); }
      if (e.key === 'ArrowLeft') { const prev = (i - 1 + tabs.length) % tabs.length; selectTab(prev); tabs[prev].focus(); }
    });
  });

  // Tab 1: Task approval micro-interaction
  const approval = wb.querySelector('.wb-approval');
  const badge = wb.querySelector('[data-task-badge]');
  const actions = wb.querySelector('[data-task-actions]');
  const result = wb.querySelector('[data-task-result]');
  const resultText = wb.querySelector('[data-task-result-text]');
  wb.querySelectorAll('[data-task-action]').forEach(btn => {
    btn.addEventListener('click', () => {
      const act = btn.dataset.taskAction;
      if (act === 'approve') {
        approval.dataset.taskState = 'approved';
        badge.textContent = copy.mockStatusApproved;
        resultText.textContent = copy.mockResultApproved;
        actions.hidden = true;
        result.hidden = false;
      } else if (act === 'deny') {
        approval.dataset.taskState = 'declined';
        badge.textContent = copy.mockStatusDeclined;
        resultText.textContent = copy.mockResultDeclined;
        actions.hidden = true;
        result.hidden = false;
      } else {
        approval.dataset.taskState = 'waiting';
        badge.textContent = copy.mockStatusRunning;
        actions.hidden = false;
        result.hidden = true;
      }
    });
  });

  // Tab 2: Secret mask toggle
  const secretBtn = wb.querySelector('[data-secret-toggle]');
  const secretVal = wb.querySelector('[data-secret-value]');
  if (secretBtn && secretVal) {
    secretBtn.addEventListener('click', () => {
      const shown = secretBtn.getAttribute('aria-pressed') === 'true';
      secretBtn.setAttribute('aria-pressed', String(!shown));
      secretVal.textContent = shown ? copy.mockSecretMasked : copy.mockSecretPlain;
    });
  }

  // Tab 3: Remote approval micro-interaction
  const remoteApprove = wb.querySelector('[data-remote-approve]');
  const remoteReset = wb.querySelector('[data-remote-reset]');
  const remoteBadge = wb.querySelector('[data-remote-badge]');
  const remoteMsg = wb.querySelector('[data-remote-desktop-msg]');
  if (remoteApprove && remoteReset) {
    remoteApprove.addEventListener('click', () => {
      remoteBadge.textContent = copy.mockStatusApproved;
      remoteMsg.textContent = copy.mockRemoteDone;
      remoteApprove.hidden = true;
      remoteReset.hidden = false;
    });
    remoteReset.addEventListener('click', () => {
      remoteBadge.textContent = copy.mockStatusRunning;
      remoteMsg.textContent = copy.mockRemoteWaiting;
      remoteApprove.hidden = false;
      remoteReset.hidden = true;
    });
  }
}
