(() => {
  'use strict';
  const node = (tag, cls, text = '') => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; };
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
    const external = button('在系统浏览器中打开', 'open'); external.classList.add('browser-external');
    bar.append(navGroup, omnibox, external);
    const progress = node('div', 'browser-progress'); progress.setAttribute('aria-hidden', 'true');
    const status = node('div', 'browser-status sr-only'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const viewport = node('div', 'browser-viewport');
    const message = node('div', 'browser-message');
    const badge = node('div', 'browser-empty-icon'); badge.append(WeftIcons.create('web', 22));
    const explanation = node('p', 'browser-explanation');
    const retry = node('button', 'browser-retry', '重试'); retry.type = 'button';
    message.append(badge, explanation, retry); viewport.append(progress, message);
    el.append(bar, status, viewport);
    const bindings = new Map();
    let current, shown = false, disposed = false, frame = 0, generation = 0, lastLayout = '', layoutQueue = Promise.resolve();
    const errors = {
      BROWSER_URL_INVALID: '网址格式不对，请输入完整的网页地址。',
      BROWSER_TARGET_BLOCKED: '这个地址暂不支持，请打开公开网页。',
      BROWSER_DOWNGRADE_BLOCKED: '网页跳转到了不安全的地址，请检查网址后重试。',
      BROWSER_LOGIN_REQUIRED: '这个网页需要登录或暂不允许访问。',
      BROWSER_HTTP_ERROR: '网站暂时无法打开，请稍后重试。',
      BROWSER_RENDERER_FAILED: '网页停止响应了，请重试。',
      BROWSER_LOCAL_DESKTOP_REQUIRED: '请在这台电脑的 WeftMate 中打开浏览器。',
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
      external.disabled = !url;
      const isHttps = /^https:\/\//i.test(url);
      scheme.dataset.secure = String(isHttps);
      if (title.textContent !== pageTitle) title.textContent = pageTitle;
      title.title = pageTitle && url ? `${pageTitle}\n${url}` : url;
      title.classList.toggle('is-empty', !url || pageTitle === '新网页');
      if (document.activeElement !== address && address.value !== url) address.value = url;
      const statusText = error ? '加载失败' : !desktop ? '电脑浏览器' : !ctx.conversationId ? '尚未选择对话'
        : !ready ? '正在准备浏览器…' : state.loading ? '正在加载…' : state.url ? '已打开' : '等待打开网页';
      if (status.textContent !== statusText) status.textContent = statusText;
      el.setAttribute('aria-busy', String(desktop && !!ctx.conversationId && (!ready || !!state?.loading) && !error));
      explanation.textContent = !desktop ? '请在电脑上的 WeftMate 中打开网页；手机暂不嵌入浏览器。'
        : !ctx.conversationId ? '先选择一个对话，再打开网页。' : error ? errorText(error)
          : !ready ? '正在准备这个对话的浏览器…' : '输入网址，和助手一起浏览这个网页。';
      message.hidden = !!(ready && state.url && !error);
      retry.hidden = !desktop || !error || state?.closed === true;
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
      const covered = [...document.querySelectorAll('dialog[open], [role="dialog"], [role="menu"]')]
        .some(item => !item.hidden && item.getClientRects().length && getComputedStyle(item).visibility !== 'hidden');
      const visible = shown && el.isConnected && el.getClientRects().length > 0 && !covered;
      const x = Math.max(0, box.x), y = Math.max(0, box.y);
      sendLayout(current, !!visible, { x, y, width: Math.max(0, Math.min(innerWidth, box.right) - x),
        height: Math.max(0, Math.min(innerHeight, box.bottom) - y) });
    }
    function tick() { if (!shown || disposed) return; layout(); frame = requestAnimationFrame(tick); }
    async function closeBinding(binding) {
      if (binding.closed || !binding.state?.registered || binding.state.closed) return;
      binding.closed = true;
      await bridge.browser('close', { conversationId: binding.conversationId, tabId: binding.state.tabId }).catch(() => {});
    }
    async function connect() {
      if (!bridge?.browser || !ctx.conversationId || disposed) { render(); return; }
      const key = JSON.stringify([ctx.ownerId, ctx.identityGeneration, ctx.computerId, ctx.conversationId]);
      let binding = bindings.get(key);
      if (!binding) {
        binding = { conversationId: ctx.conversationId, state: null, error: null };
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
      if (value) { address.blur(); void command('navigate', { url: /^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}` }); }
    };
    address.onfocus = () => address.select();
    back.onclick = () => void command('back'); forward.onclick = () => void command('forward'); reload.onclick = () => void command('reload');
    external.onclick = () => {
      const url = current?.state?.url;
      if (url && /^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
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
        disposed = true; generation++; shown = false; cancelAnimationFrame(frame); resize.disconnect(); unsubscribe?.();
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
