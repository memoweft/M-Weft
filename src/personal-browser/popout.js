(() => {
  'use strict';
  const bridge = globalThis.weftmateBrowserPopout;
  if (!bridge) return;

  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const applyTheme = () => {
    document.documentElement.dataset.theme = scheme.matches ? 'dark' : 'light';
  };
  applyTheme();
  scheme.addEventListener('change', applyTheme);

  const chrome = document.getElementById('chrome');
  const toolbar = document.getElementById('toolbar');
  const backBtn = document.getElementById('btn-back');
  const forwardBtn = document.getElementById('btn-forward');
  const reloadBtn = document.getElementById('btn-reload');
  const schemeIcon = document.getElementById('scheme-icon');
  const address = document.getElementById('address');
  const pageTitle = document.getElementById('page-title');
  const snapBtn = document.getElementById('btn-snap');
  const dockBtn = document.getElementById('btn-dock');
  const agentBar = document.getElementById('agent-bar');
  const agentText = document.getElementById('agent-text');
  const takeoverBtn = document.getElementById('btn-takeover');
  const message = document.getElementById('message');
  const emptyTitle = document.getElementById('empty-title');
  const explanation = document.getElementById('explanation');
  const shortcuts = document.getElementById('shortcuts');
  const retryBtn = document.getElementById('btn-retry');

  const SHIELD_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 5.2 6.2v5.3c0 4.3 2.8 7.6 6.8 9 4-1.4 6.8-4.7 6.8-9V6.2z"/></svg>';
  const GLOBE_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.4"/><path d="M3.8 12h16.4"/><path d="M12 3.6c2.3 2.3 3.5 5.1 3.5 8.4s-1.2 6.1-3.5 8.4c-2.3-2.3-3.5-5.1-3.5-8.4S9.7 5.9 12 3.6z"/></svg>';

  const normalizeBrowserAddress = (raw) => {
    if (/^[a-z][a-z\d+.-]*:/i.test(raw)) return raw;
    if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#]|$)/i.test(raw)) return `http://${raw}`;
    return `https://${raw}`;
  };

  const ERRORS = {
    BROWSER_URL_INVALID: '网址格式不对，请输入完整的网页地址或本地服务地址（如 http://127.0.0.1:3000）。',
    BROWSER_TARGET_BLOCKED: '这个地址暂不支持（已保护应用内部端口与私网地址）。',
    BROWSER_DOWNGRADE_BLOCKED: '网页跳转到了不安全的地址，请检查网址后重试。',
    BROWSER_LOGIN_REQUIRED: '这个网页需要登录或暂不允许访问。',
    BROWSER_HTTP_ERROR: '网站暂时无法打开，请稍后重试。',
    BROWSER_RENDERER_FAILED: '网页渲染多次异常，请点重试恢复。',
    BROWSER_RECONNECTING: '本地服务正在重启或页面正在自愈，请稍候自动重连…',
    BROWSER_CLOSED: '这个网页已关闭。',
  };

  let currentState = null;
  let toastText = '';
  let toastTimer = null;
  let lastReportedHeight = 0;

  const syncChromeHeight = () => {
    const h = Math.ceil(chrome.getBoundingClientRect().height);
    if (h > 0 && h !== lastReportedHeight) {
      lastReportedHeight = h;
      bridge.setChromeHeight(h);
    }
  };

  const flashToast = (text) => {
    toastText = text;
    clearTimeout(toastTimer);
    render(currentState);
    toastTimer = setTimeout(() => {
      toastText = '';
      render(currentState);
    }, 2400);
  };

  const render = (state) => {
    currentState = state || {};
    const ready = Boolean(currentState.registered && !currentState.closed);
    const url = currentState.url || '';
    const title = currentState.title || '新网页';
    const error = currentState.error || null;

    backBtn.disabled = !ready || !currentState.canGoBack;
    forwardBtn.disabled = !ready || !currentState.canGoForward;
    reloadBtn.disabled = !ready || !url;
    reloadBtn.classList.toggle('is-loading', Boolean(currentState.loading));
    address.disabled = !ready;
    snapBtn.disabled = !ready || !url;

    const isHttps = /^https:\/\//i.test(url);
    if (schemeIcon.dataset.secure !== String(isHttps)) {
      schemeIcon.dataset.secure = String(isHttps);
      schemeIcon.innerHTML = isHttps ? SHIELD_SVG : GLOBE_SVG;
    }
    pageTitle.textContent = title;
    pageTitle.classList.toggle('is-empty', !url || title === '新网页');
    if (document.activeElement !== address && address.value !== url) {
      address.value = url;
    }

    const agentBusy = Boolean(ready && currentState.agentBusy);
    document.body.dataset.agentBusy = String(agentBusy);
    document.body.dataset.loading = String(Boolean(currentState.loading && !error));
    if (agentBusy) {
      agentBar.hidden = false;
      agentBar.classList.remove('is-toast');
      agentText.textContent = currentState.agentLabel ? `助手协同中 · ${currentState.agentLabel}` : '助手正在操作网页…';
      takeoverBtn.hidden = false;
    } else if (toastText) {
      agentBar.hidden = false;
      agentBar.classList.add('is-toast');
      agentText.textContent = toastText;
      takeoverBtn.hidden = true;
    } else {
      agentBar.hidden = true;
    }

    if (error) {
      emptyTitle.textContent = error === 'BROWSER_RECONNECTING' ? '正在自动重连…' : '网页暂时打不开';
      explanation.textContent = ERRORS[error] || '网页没打开，请检查网络后重试。';
      shortcuts.hidden = true;
      retryBtn.hidden = Boolean(currentState.closed);
      message.hidden = false;
    } else if (!url) {
      emptyTitle.textContent = 'M-Weft 独立协同浏览器';
      explanation.textContent = '当前窗口由 M-Weft 托管，AI 助手可直接点击、填写与传图；你可自由缩放或最大化浏览。';
      shortcuts.hidden = false;
      retryBtn.hidden = true;
      message.hidden = false;
    } else {
      message.hidden = true;
    }

    requestAnimationFrame(syncChromeHeight);
  };

  const run = async (action, payload) => {
    try {
      const next = await bridge.command(action, payload);
      if (next && typeof next === 'object' && 'tabId' in next) render(next);
      return next;
    } catch (error) {
      const code = Object.keys(ERRORS).find(k => String(error?.message || error).includes(k));
      if (code) flashToast(ERRORS[code]);
      else flashToast('操作未完成，请稍后重试');
      return null;
    }
  };

  toolbar.addEventListener('submit', (event) => {
    event.preventDefault();
    const raw = address.value.trim();
    if (!raw) return;
    address.blur();
    const url = normalizeBrowserAddress(raw);
    void run('navigate', { url });
  });
  address.addEventListener('focus', () => address.select());
  backBtn.addEventListener('click', () => void run('back'));
  forwardBtn.addEventListener('click', () => void run('forward'));
  reloadBtn.addEventListener('click', () => void run('reload'));
  retryBtn.addEventListener('click', () => void run('retry'));
  dockBtn.addEventListener('click', () => void run('dock'));
  takeoverBtn.addEventListener('click', () => {
    void run('abortAgent');
    flashToast('已暂停助手操作，现在由你接管');
  });
  snapBtn.addEventListener('click', async () => {
    const res = await run('screenshotToChat');
    if (res?.sent) flashToast('已将当前网页截图放入助手输入框');
  });
  shortcuts.addEventListener('click', (event) => {
    const btn = event.target.closest('.popout-shortcut');
    if (!btn?.dataset.url) return;
    address.value = btn.dataset.url;
    void run('navigate', { url: btn.dataset.url });
  });

  new ResizeObserver(syncChromeHeight).observe(chrome);
  bridge.onState(render);
  void bridge.state().then(render).catch(() => {});
})();
