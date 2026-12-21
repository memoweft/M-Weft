(() => {
  'use strict';
  const node = (tag, cls, text = '') => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; };
  const QUICK_SITES = [
    { label: '微信公众号', url: 'https://mp.weixin.qq.com', hint: 'mp.weixin.qq.com' },
    { label: 'GitHub', url: 'https://github.com', hint: 'github.com' },
    { label: '知乎', url: 'https://www.zhihu.com', hint: 'zhihu.com' },
    { label: '百度', url: 'https://www.baidu.com', hint: 'baidu.com' },
  ];
  const dataUrlToFile = (dataUrl, name) => {
    const [head, body] = String(dataUrl).split(',');
    const mime = /data:([^;]+)/.exec(head)?.[1] || 'image/png';
    const raw = atob(body || '');
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new File([bytes], name, { type: mime });
  };

  const attachScreenshotToComposer = (shot, sourceHint = '浏览器当前页面') => {
    if (!shot?.dataUrl || typeof globalThis.WeftPanels?.services?.addFiles !== 'function') return false;
    const safeTitle = String(shot.title || '网页截图').replace(/[\\/:*?"<>|]/g, '_').slice(0, 32);
    const file = dataUrlToFile(shot.dataUrl, `${safeTitle}.png`);
    globalThis.WeftPanels.services.addFiles([file]);
    const composerInput = document.getElementById('message-text');
    if (composerInput && !composerInput.value.trim()) {
      composerInput.value = `请看${sourceHint}（${shot.title || shot.url}），`;
      composerInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    composerInput?.focus();
    return true;
  };

  // Auto-open the visible browser panel when the assistant starts controlling
  // a webpage for the currently active conversation (unless already detached in a standalone window),
  // or when the user explicitly docks a popped-out window back into the side panel.
  let lastAutoOpenKey = '';
  globalThis.weftmateDesktop?.onBrowserState?.(state => {
    if (state?.justDocked && !state.detached) {
      globalThis.WeftPanels?.open?.('browser', null, { focus: false });
      return;
    }
    if (!state?.agentAutoOpen || state.detached) return;
    const ctx = globalThis.WeftPanels?.context;
    const activeIds = [ctx?.conversationId, ctx?.sessionId].filter(Boolean);
    if (state.conversationId && activeIds.length > 0 && !activeIds.includes(state.conversationId)) return;
    const key = `${state.tabId}:${state.agentAction || 'open'}:${state.url || ''}`;
    if (key === lastAutoOpenKey) return;
    lastAutoOpenKey = key;
    setTimeout(() => { if (lastAutoOpenKey === key) lastAutoOpenKey = ''; }, 1500);
    globalThis.WeftPanels?.open?.('browser', null, { focus: false });
  });
  globalThis.weftmateDesktop?.onBrowserScreenshot?.(shot => {
    if (!shot?.dataUrl) return;
    attachScreenshotToComposer(shot, '独立浏览器当前页面');
  });

  const definition = { title: '浏览器', icon: 'web', create(ctx) {
    const bridge = globalThis.weftmateDesktop;
    const el = node('section', 'browser-panel'); el.setAttribute('aria-label', '浏览器');
    const bar = node('form', 'browser-toolbar'); bar.setAttribute('aria-label', '网页导航');
    const button = (label, icon) => {
      const b = node('button', 'browser-button'); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
      b.append(WeftIcons.create(icon, 16)); return b;
    };
    const back = button('后退', 'back'), forward = button('前进', 'right'), reload = button('刷新', 'sync');
    reload.classList.add('browser-reload');
    const navGroup = node('div', 'browser-nav-group');
    navGroup.append(back, forward, reload);

    const omnibox = node('div', 'browser-omnibox');
    const scheme = node('span', 'browser-scheme'); scheme.setAttribute('aria-hidden', 'true');
    scheme.append(WeftIcons.create('web', 14));
    const address = node('input', 'browser-address'); address.type = 'text'; address.inputMode = 'url';
    address.setAttribute('aria-label', '网址'); address.placeholder = '输入网址或域名，按回车打开'; address.autocomplete = 'off'; address.spellcheck = false;
    const title = node('div', 'browser-page-title', '新网页');
    const go = button('打开', 'right'); go.classList.add('browser-go'); go.type = 'submit';
    omnibox.append(scheme, address, title, go);

    const actionGroup = node('div', 'browser-action-group');
    const popoutBtn = button('独立窗口打开', 'open'); popoutBtn.classList.add('browser-popout');
    const snapBtn = button('截当前网页发给助手', 'camera'); snapBtn.classList.add('browser-snap');
    const moreBtn = button('更多浏览器操作', 'more'); moreBtn.classList.add('browser-more'); moreBtn.setAttribute('aria-haspopup', 'menu');
    actionGroup.append(popoutBtn, snapBtn, moreBtn);
    bar.append(navGroup, omnibox, actionGroup);

    const agentBar = node('div', 'browser-agent-bar'); agentBar.hidden = true;
    const agentDot = node('span', 'browser-agent-dot'); agentDot.setAttribute('aria-hidden', 'true');
    const agentText = node('span', 'browser-agent-text', '助手正在操作网页…');
    const takeoverBtn = node('button', 'browser-takeover-btn', '接管 / 停止');
    takeoverBtn.type = 'button'; takeoverBtn.setAttribute('aria-label', '停止助手操作');
    agentBar.append(agentDot, agentText, takeoverBtn);

    const progress = node('div', 'browser-progress'); progress.setAttribute('aria-hidden', 'true');
    const status = node('div', 'browser-status sr-only'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const viewport = node('div', 'browser-viewport');

    const message = node('div', 'browser-message');
    const badge = node('div', 'browser-empty-icon'); badge.append(WeftIcons.create('web', 22));
    const heading = node('h3', 'browser-empty-title', '协同浏览器');
    const explanation = node('p', 'browser-explanation');
    const shortcuts = node('div', 'browser-shortcuts'); shortcuts.setAttribute('aria-label', '常用网站');
    for (const site of QUICK_SITES) {
      const chip = node('button', 'browser-shortcut-chip'); chip.type = 'button';
      chip.append(node('span', 'browser-shortcut-name', site.label), node('small', 'browser-shortcut-host', site.hint));
      chip.onclick = () => {
        address.value = site.url;
        void command('navigate', { url: site.url });
      };
      shortcuts.append(chip);
    }
    const detachedActions = node('div', 'browser-detached-actions');
    const focusPopoutBtn = node('button', 'browser-detached-btn is-primary', '切到独立窗口'); focusPopoutBtn.type = 'button';
    const dockBtn = node('button', 'browser-detached-btn', '收回侧栏'); dockBtn.type = 'button';
    detachedActions.append(focusPopoutBtn, dockBtn);
    detachedActions.hidden = true;
    const retry = node('button', 'browser-retry', '重试'); retry.type = 'button';
    message.append(badge, heading, explanation, shortcuts, detachedActions, retry);
    viewport.append(progress, message);
    el.append(bar, agentBar, status, viewport);

    const bindings = new Map();
    let current, shown = false, disposed = false, frame = 0, generation = 0, lastLayout = '', layoutQueue = Promise.resolve();
    let toastText = '', toastTimer = null;
    const flashToast = (text) => {
      toastText = text;
      clearTimeout(toastTimer);
      render();
      toastTimer = setTimeout(() => { toastText = ''; if (!disposed) render(); }, 2200);
    };
    const normalizeBrowserAddress = (raw) => {
      if (/^[a-z][a-z\d+.-]*:/i.test(raw)) return raw;
      if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#]|$)/i.test(raw)) return `http://${raw}`;
      return `https://${raw}`;
    };
    const errors = {
      BROWSER_URL_INVALID: '网址格式不对，请输入完整的网页地址或本地服务地址（如 http://127.0.0.1:3000）。',
      BROWSER_TARGET_BLOCKED: '这个地址暂不支持（已保护应用内部端口与私网地址）。',
      BROWSER_DOWNGRADE_BLOCKED: '网页跳转到了不安全的地址，请检查网址后重试。',
      BROWSER_LOGIN_REQUIRED: '这个网页需要登录或暂不允许访问。',
      BROWSER_HTTP_ERROR: '网站暂时无法打开，请稍后重试。',
      BROWSER_RENDERER_FAILED: '网页渲染多次异常，请点重试恢复。',
      BROWSER_RECONNECTING: '本地服务正在重启或页面正在自愈，请稍候自动重连…',
      BROWSER_LOCAL_DESKTOP_REQUIRED: '请在这台电脑的 M-Weft 中打开浏览器。',
      BROWSER_CONVERSATION_UNAVAILABLE: '请先打开一个电脑上的对话。',
      BROWSER_CLOSED: '这个网页已关闭，请重新打开浏览器标签。',
    };
    const errorText = error => Object.entries(errors).find(([code]) => String(error?.message || error).includes(code))?.[1]
      || '网页没打开，请检查网络后重试。';

    function render() {
      const state = current?.state, error = current?.error || state?.error || (state?.closed ? 'BROWSER_CLOSED' : null);
      const desktop = typeof bridge?.browser === 'function';
      const ready = desktop && !!state?.registered && !state.closed;
      back.disabled = !ready || !state.canGoBack; forward.disabled = !ready || !state.canGoForward;
      reload.disabled = !ready || !state.url;
      reload.classList.toggle('is-loading', !!state?.loading);
      address.disabled = go.disabled = !ready;
      const pageTitle = state?.title || '新网页', url = state?.url || '';
      const detached = Boolean(ready && state?.detached);
      const canPopout = state?.canPopout !== false;
      popoutBtn.hidden = !desktop || !canPopout;
      popoutBtn.disabled = !ready;
      popoutBtn.classList.toggle('is-active', detached);
      const popoutLabel = detached ? '收回侧栏' : '独立窗口打开';
      if (popoutBtn.title !== popoutLabel) {
        popoutBtn.title = popoutLabel;
        popoutBtn.setAttribute('aria-label', popoutLabel);
        popoutBtn.replaceChildren(WeftIcons.create(detached ? 'collapse' : 'open', 16));
      }
      snapBtn.disabled = !ready || !url;
      moreBtn.disabled = !ready;
      const isHttps = /^https:\/\//i.test(url);
      if (scheme.dataset.secure !== String(isHttps)) {
        scheme.dataset.secure = String(isHttps);
        scheme.replaceChildren(WeftIcons.create(isHttps ? 'approval' : 'web', 14));
      }
      if (title.textContent !== pageTitle) title.textContent = pageTitle;
      title.title = pageTitle && url ? `${pageTitle}\n${url}` : url;
      title.classList.toggle('is-empty', !url || pageTitle === '新网页');
      if (document.activeElement !== address && address.value !== url) address.value = url;

      const agentBusy = Boolean(ready && state?.agentBusy);
      el.dataset.agentBusy = String(agentBusy);
      el.dataset.detached = String(detached);
      if (agentBusy) {
        agentBar.hidden = false;
        agentBar.classList.remove('is-toast');
        agentText.textContent = state.agentLabel ? `助手协同中 · ${state.agentLabel}` : '助手正在操作网页…';
        takeoverBtn.hidden = false;
      } else if (toastText) {
        agentBar.hidden = false;
        agentBar.classList.add('is-toast');
        agentText.textContent = toastText;
        takeoverBtn.hidden = true;
      } else {
        agentBar.hidden = true;
      }

      const statusText = error ? '加载失败' : !desktop ? '电脑浏览器'
        : !ready ? '正在准备浏览器…' : detached ? '独立窗口运行中' : state.loading ? '正在加载…' : state.url ? '已打开' : '等待打开网页';
      if (status.textContent !== statusText) status.textContent = statusText;
      el.setAttribute('aria-busy', String(desktop && (!ready || !!state?.loading) && !error));

      const nextBadgeIcon = detached ? 'open' : 'web';
      if (badge.dataset.icon !== nextBadgeIcon) {
        badge.dataset.icon = nextBadgeIcon;
        badge.replaceChildren(WeftIcons.create(nextBadgeIcon, 22));
      }
      heading.textContent = error === 'BROWSER_RECONNECTING' ? '正在自动重连…'
        : error ? '网页暂时打不开' : !desktop ? '电脑端协同浏览器'
          : detached ? '已在独立窗口中打开' : '协同浏览器';
      explanation.textContent = !desktop ? '请在电脑上的 M-Weft 中打开网页；手机暂不嵌入浏览器。'
        : error ? errorText(error)
          : !ready ? '正在准备浏览器…'
            : detached ? `${pageTitle && pageTitle !== '新网页' ? `当前页面「${pageTitle}」· ` : ''}M-Weft 仍可直接操作此窗口，你也可以放大查看完整页面。`
              : '登录态自动保留，助手可直接帮你点击、填写与传图，你随时可手动接管。';
      shortcuts.hidden = !(ready && !url && !error && !detached);
      detachedActions.hidden = !detached;
      message.hidden = !!(ready && state.url && !error && !detached);
      retry.hidden = !desktop || !error || state?.closed === true || detached;
      layout();
    }
    function sendLayout(binding, visible, bounds = null) {
      if (!binding?.state?.registered || binding.state.closed) return layoutQueue;
      const input = { conversationId: binding.conversationId, tabId: binding.state.tabId, visible, bounds };
      const key = JSON.stringify(input);
      if (key === lastLayout) return layoutQueue;
      lastLayout = key;
      layoutQueue = layoutQueue.catch(() => {}).then(() => bridge.browser('layout', input)).catch(() => {});
      return layoutQueue;
    }
    function layout() {
      const box = viewport.getBoundingClientRect();
      const covered = [...document.querySelectorAll('dialog[open], [role="dialog"], [role="menu"], .wm-popover:not([hidden]), #account-menu:not([hidden]), .resource-picker')]
        .some(item => !item.hidden && item.getClientRects().length && getComputedStyle(item).visibility !== 'hidden');
      const panelClosing = Boolean(el.closest('.timeline-preview.is-closing, [hidden]'));
      const x = Math.max(0, box.x), y = Math.max(0, box.y);
      const width = Math.max(0, Math.min(innerWidth, box.right) - x);
      const height = Math.max(0, Math.min(innerHeight, box.bottom) - y);
      const visible = shown && el.isConnected && !panelClosing && el.getClientRects().length > 0 && !covered && width >= 24 && height >= 24;
      sendLayout(current, !!visible, visible ? { x, y, width, height } : null);
    }
    function tick() { if (!shown || disposed) return; layout(); frame = requestAnimationFrame(tick); }
    async function closeBinding(binding) {
      if (binding.closed || !binding.state?.registered || binding.state.closed) return;
      binding.closed = true;
      await bridge.browser('close', { conversationId: binding.conversationId, tabId: binding.state.tabId }).catch(() => {});
    }
    async function connect() {
      if (!bridge?.browser || disposed) { render(); return; }
      const effectiveConversationId = ctx.conversationId || '__desktop_draft__';
      const key = JSON.stringify([ctx.ownerId, ctx.identityGeneration, ctx.computerId, effectiveConversationId]);
      let binding = bindings.get(key);
      if (!binding) {
        binding = { conversationId: effectiveConversationId, state: null, error: null };
        bindings.set(key, binding);
        binding.ready = bridge.browser('create', { conversationId: binding.conversationId }).then(async state => {
          binding.state = state;
          if (disposed) await closeBinding(binding);
          else if (current === binding) render();
          return state;
        }).catch(error => { binding.error = error; if (current === binding && !disposed) render(); });
      }
      current = binding; render();
      await binding.ready;
    }
    async function command(action, extra = {}) {
      const binding = current, requestGeneration = generation;
      if (!binding) return;
      try {
        await binding.ready;
        if (disposed || requestGeneration !== generation || current !== binding || !binding.state?.registered) return;
        binding.error = null;
        const state = await bridge.browser(action, { conversationId: binding.conversationId, tabId: binding.state.tabId, ...extra });
        if (disposed || requestGeneration !== generation || current !== binding) return;
        binding.state = state;
      } catch (error) { if (requestGeneration === generation && current === binding) binding.error = error; }
      if (!disposed && requestGeneration === generation && current === binding) render();
    }
    bar.onsubmit = event => {
      event.preventDefault();
      const value = address.value.trim();
      if (value) { address.blur(); void command('navigate', { url: normalizeBrowserAddress(value) }); }
    };
    address.onfocus = () => address.select();
    back.onclick = () => void command('back'); forward.onclick = () => void command('forward'); reload.onclick = () => void command('reload');
    popoutBtn.onclick = () => void command(current?.state?.detached ? 'dock' : 'detach');
    focusPopoutBtn.onclick = () => void command('focusPopout');
    dockBtn.onclick = () => void command('dock');
    takeoverBtn.onclick = () => { void command('abortAgent'); flashToast('已暂停助手操作，现在由你接管'); };
    snapBtn.onclick = async () => {
      const binding = current;
      if (!binding?.state?.registered || !binding.state.url) return;
      try {
        const shot = await bridge.browser('screenshot', { conversationId: binding.conversationId, tabId: binding.state.tabId });
        if (attachScreenshotToComposer(shot, binding.state.detached ? '独立浏览器当前页面' : '右侧浏览器当前页面')) {
          flashToast('已将当前网页截图放入输入框');
        }
      } catch {
        flashToast('截图失败，请稍后重试');
      }
    };
    moreBtn.onclick = () => {
      const url = current?.state?.url || '';
      const detached = Boolean(current?.state?.detached);
      const items = [];
      if (current?.state?.canPopout !== false) {
        items.push({
          name: detached ? '收回浏览器到侧栏' : '在独立窗口中打开',
          icon: detached ? 'collapse' : 'open',
          action: () => { void command(detached ? 'dock' : 'detach'); },
        });
      }
      if (url) {
        items.push({
          name: '复制当前网址',
          icon: 'copy',
          action: () => { void navigator.clipboard?.writeText?.(url).then(() => flashToast('已复制当前网址')).catch(() => {}); },
        });
        if (/^https?:\/\//i.test(url)) {
          items.push({
            name: '在系统浏览器中打开',
            icon: 'open',
            action: () => { window.open(url, '_blank', 'noopener,noreferrer'); },
          });
        }
      }
      items.push({
        name: '清除浏览器登录态与 Cookie',
        icon: 'trash',
        action: () => { void command('clearSession').then(() => flashToast('已清除浏览器登录态')); },
      });
      if (globalThis.WeftPopover?.openMenu) {
        WeftPopover.openMenu(moreBtn, items, { label: '浏览器操作' });
      }
    };
    retry.onclick = () => {
      if (current?.state) { current.error = null; void command('retry'); }
      else { bindings.clear(); current = null; void connect(); }
    };
    const unsubscribe = bridge?.onBrowserState?.(state => {
      for (const binding of bindings.values()) if (binding.state?.tabId === state.tabId) {
        binding.state = state;
        if (binding === current && !disposed) render();
      }
    });
    const resize = new ResizeObserver(layout); resize.observe(viewport);
    const visibility = () => layout(); document.addEventListener('visibilitychange', visibility);
    void connect();
    let openUrlHandler = null;
    const navigateTo = async (url) => {
      if (disposed || !url) return;
      address.value = url;
      if (!current) await connect();
      await command('navigate', { url });
    };
    openUrlHandler = navigateTo;
    if (globalThis.WeftPanels?.services) globalThis.WeftPanels.services._activeBrowserNavigate = navigateTo;
    return { el,
      show() { if (disposed || shown) return; shown = true; render(); tick(); },
      hide() { shown = false; cancelAnimationFrame(frame); return sendLayout(current, false); },
      update(next) { generation++; sendLayout(current, false); ctx = next; current = null; lastLayout = ''; void connect(); },
      async dispose() {
        if (disposed) return;
        disposed = true; generation++; shown = false; clearTimeout(toastTimer); cancelAnimationFrame(frame); resize.disconnect(); unsubscribe?.();
        if (globalThis.WeftPanels?.services?._activeBrowserNavigate === openUrlHandler) delete globalThis.WeftPanels.services._activeBrowserNavigate;
        document.removeEventListener('visibilitychange', visibility);
        await layoutQueue;
        await Promise.all([...bindings.values()].map(async binding => {
          await binding.ready;
          await closeBinding(binding);
        }));
        bindings.clear();
      },
    };
  } };
  WeftPanels.register('browser', definition);
  if (WeftPanels.services) {
    WeftPanels.services.openBrowserUrl = async (url, trigger) => {
      if (!url || typeof globalThis.weftmateDesktop?.browser !== 'function') return false;
      WeftPanels.open('browser', trigger);
      await new Promise(resolve => setTimeout(resolve, 30));
      if (typeof WeftPanels.services._activeBrowserNavigate === 'function') {
        await WeftPanels.services._activeBrowserNavigate(url);
        return true;
      }
      return false;
    };
  }
})();
