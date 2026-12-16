/**
 * Isolated-world DOM helpers for interactive desktop browser control.
 * Every script is serialized with JSON-escaped arguments and executes inside
 * Electron's isolated world (1001) so page scripts cannot tamper with refs.
 */

const SHARED_DOM_HELPERS = `
const clean = (v, max = 120) => String(v ?? '').replace(/\\s+/g, ' ').trim().slice(0, max);
const isVisible = (el) => {
  if (!el || el.nodeType !== 1) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0.5 && rect.height > 0.5;
};
const isFileInput = (el) => el?.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file';
const isEditable = (el) => {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return !el.disabled && !el.readOnly;
  if (tag === 'INPUT') {
    const type = String(el.type || 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'hidden', 'image'].includes(type) && !el.disabled && !el.readOnly;
  }
  return Boolean(el.isContentEditable || el.getAttribute?.('contenteditable') === 'true' || el.getAttribute?.('contenteditable') === '');
};
const labelFor = (el) => {
  if (!el) return '';
  const aria = el.getAttribute?.('aria-label');
  if (aria) return clean(aria, 120);
  const labelledBy = el.getAttribute?.('aria-labelledby');
  if (labelledBy) {
    const joined = labelledBy.split(/\\s+/).map(id => document.getElementById(id)?.innerText || '').join(' ');
    if (clean(joined)) return clean(joined, 120);
  }
  if (el.id) {
    try {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl) return clean(lbl.innerText || lbl.textContent, 120);
    } catch {}
  }
  const wrap = el.closest?.('label');
  if (wrap) return clean(wrap.innerText || wrap.textContent, 120);
  const title = el.getAttribute?.('title');
  if (title) return clean(title, 120);
  const placeholder = el.getAttribute?.('placeholder');
  if (placeholder) return clean(placeholder, 120);
  return '';
};
const textFor = (el) => {
  if (!el) return '';
  if (el.tagName === 'INPUT') {
    const type = String(el.type || '').toLowerCase();
    if (['button', 'submit', 'reset'].includes(type)) return clean(el.value || labelFor(el), 120);
    return labelFor(el);
  }
  if (el.tagName === 'SELECT') {
    const opt = el.selectedOptions?.[0];
    return clean(opt?.textContent || labelFor(el), 120);
  }
  return clean(el.innerText || el.textContent || labelFor(el), 120);
};
const showPulse = (x, y, kind = 'click') => {
  try {
    const dot = document.createElement('div');
    dot.setAttribute('data-weft-indicator', '1');
    const color = kind === 'type' ? 'rgba(16, 185, 129, 0.9)' : 'rgba(59, 130, 246, 0.9)';
    const soft = kind === 'type' ? 'rgba(16, 185, 129, 0.22)' : 'rgba(59, 130, 246, 0.24)';
    dot.style.cssText = [
      'position:fixed',
      'left:' + Math.round(x) + 'px',
      'top:' + Math.round(y) + 'px',
      'width:28px',
      'height:28px',
      'margin-left:-14px',
      'margin-top:-14px',
      'border-radius:999px',
      'border:2.5px solid ' + color,
      'background:' + soft,
      'pointer-events:none',
      'z-index:2147483647',
      'transform:scale(0.55)',
      'opacity:1',
      'transition:transform 420ms cubic-bezier(.16,1,.3,1), opacity 420ms ease-out',
    ].join(';');
    (document.body || document.documentElement)?.appendChild(dot);
    requestAnimationFrame(() => {
      dot.style.transform = 'scale(1.6)';
      dot.style.opacity = '0';
    });
    setTimeout(() => dot.remove(), 480);
  } catch {}
};
const findTarget = (opts) => {
  if (opts.ref) {
    try {
      const byRef = document.querySelector('[data-weft-ref="' + CSS.escape(String(opts.ref)) + '"]');
      if (byRef) return byRef;
    } catch {}
  }
  if (opts.selector) {
    try {
      const list = [...document.querySelectorAll(String(opts.selector))];
      const idx = Number.isInteger(opts.index) && opts.index >= 0 ? opts.index : 0;
      const picked = opts.includeHidden ? list[idx] : (list.filter(isVisible)[idx] || list[idx]);
      if (picked) return picked;
    } catch {}
  }
  if (opts.text) {
    const needle = clean(opts.text, 160).toLocaleLowerCase();
    if (needle) {
      const selector = opts.editableOnly
        ? 'input, textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]'
        : 'button, a[href], [role="button"], [role="link"], [role="tab"], [role="menuitem"], input, textarea, select, label, [contenteditable="true"], [contenteditable=""], [onclick]';
      const candidates = [...document.querySelectorAll(selector)].filter(el => opts.includeHidden || isVisible(el));
      const exact = [];
      const partial = [];
      for (const el of candidates) {
        const hay = [textFor(el), labelFor(el), el.getAttribute?.('placeholder') || '', el.getAttribute?.('aria-label') || '']
          .map(s => clean(s, 160).toLocaleLowerCase()).filter(Boolean);
        if (hay.some(h => h === needle)) exact.push(el);
        else if (hay.some(h => h.includes(needle))) partial.push(el);
      }
      const idx = Number.isInteger(opts.index) && opts.index >= 0 ? opts.index : 0;
      if (exact[idx]) return exact[idx];
      if (partial[idx]) return partial[idx];
      // Fallback: walk short leaf elements matching text (common in Vue/WeChat MP divs/spans)
      if (!opts.editableOnly) {
        const leaves = [...document.querySelectorAll('div, span, li, p, h1, h2, h3, h4, td, dt, dd')]
          .filter(el => el.children.length <= 2 && isVisible(el));
        const leafExact = [], leafPartial = [];
        for (const el of leaves) {
          const t = clean(el.innerText || el.textContent, 160).toLocaleLowerCase();
          if (!t || t.length > 100) continue;
          if (t === needle) leafExact.push(el);
          else if (t.includes(needle)) leafPartial.push(el);
        }
        if (leafExact[idx]) return leafExact[idx];
        if (leafPartial[idx]) return leafPartial[idx];
      }
    }
  }
  return null;
};
`;

export function buildSnapshotScript(maxElements = 90, maxText = 8000) {
  return `(() => {
${SHARED_DOM_HELPERS}
  for (const old of document.querySelectorAll('[data-weft-ref]')) old.removeAttribute('data-weft-ref');
  const query = [
    'a[href]',
    'button',
    'input',
    'textarea',
    'select',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="checkbox"]',
    '[role="switch"]',
    '[role="textbox"]',
    '[contenteditable="true"]',
    '[contenteditable=""]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(', ');
  const seen = new Set();
  const visibleItems = [];
  const fileItems = [];
  const vh = window.innerHeight || 800;
  const vw = window.innerWidth || 1200;
  for (const el of document.querySelectorAll(query)) {
    if (seen.has(el) || el.closest?.('[data-weft-indicator]')) continue;
    seen.add(el);
    if (isFileInput(el)) {
      fileItems.push(el);
      continue;
    }
    if (!isVisible(el)) continue;
    if (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    const inViewport = rect.bottom >= 0 && rect.top <= vh && rect.right >= 0 && rect.left <= vw;
    visibleItems.push({ el, inViewport, top: rect.top, left: rect.left });
  }
  visibleItems.sort((a, b) => Number(b.inViewport) - Number(a.inViewport) || a.top - b.top || a.left - b.left);
  const picked = [
    ...visibleItems.slice(0, Math.max(10, ${Number(maxElements)} - Math.min(fileItems.length, 10))),
    ...fileItems.slice(0, 10).map(el => ({ el, inViewport: isVisible(el), hiddenFile: !isVisible(el) })),
  ];
  const elements = [];
  let n = 0;
  for (const entry of picked) {
    const el = entry.el;
    const ref = 'e' + (++n);
    el.setAttribute('data-weft-ref', ref);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
    const text = textFor(el);
    const label = labelFor(el);
    const placeholder = clean(el.getAttribute('placeholder') || '', 80);
    const editable = isEditable(el);
    let value = '';
    if (tag === 'input' && type === 'password') value = el.value ? '••••••' : '';
    else if (tag === 'input' && ['checkbox', 'radio'].includes(type)) value = '';
    else if (tag === 'input' || tag === 'textarea') value = clean(el.value || '', 120);
    else if (editable) value = clean(el.innerText || el.textContent || '', 120);
    const item = { ref, tag };
    if (role) item.role = role;
    if (type) item.type = type;
    if (text) item.text = text;
    if (label && label !== text) item.label = label;
    if (placeholder) item.placeholder = placeholder;
    if (value) item.value = value;
    if (tag === 'a' && el.href) item.href = String(el.href).slice(0, 240);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
    if (tag === 'input' && ['checkbox', 'radio'].includes(type)) item.checked = Boolean(el.checked);
    if (editable) item.editable = true;
    if (entry.hiddenFile) item.hiddenFileInput = true;
    if (!entry.inViewport && !entry.hiddenFile) item.inViewport = false;
    elements.push(item);
  }
  const body = document.querySelector('main, article, [role="main"]') || document.body;
  const rawText = String(body?.innerText || document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
  const hasPassword = Boolean(document.querySelector('input[type="password"]'));
  const hasQrHint = /扫码登录|微信扫码|二维码登录|scan.*qr|qr.*login/i.test(rawText.slice(0, 2000));
  return {
    url: String(location.href || ''),
    title: clean(document.title || '', 240),
    needsLogin: hasPassword || hasQrHint,
    scrollY: Math.round(window.scrollY || 0),
    scrollHeight: Math.round(document.documentElement?.scrollHeight || document.body?.scrollHeight || 0),
    viewportHeight: Math.round(window.innerHeight || 0),
    text: rawText.slice(0, ${Number(maxText)}),
    textTruncated: rawText.length > ${Number(maxText)},
    elements,
  };
})()`;
}

export function buildPrepareClickScript(options = {}) {
  const payload = JSON.stringify({
    ref: options.ref ?? '',
    selector: options.selector ?? '',
    text: options.text ?? '',
    index: options.index ?? 0,
  });
  return `(() => {
${SHARED_DOM_HELPERS}
  const opts = ${payload};
  const el = findTarget(opts);
  if (!el) return { found: false };
  try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
  const rect = el.getBoundingClientRect();
  const x = Math.max(1, Math.min(window.innerWidth - 1, Math.round(rect.left + rect.width / 2)));
  const y = Math.max(1, Math.min(window.innerHeight - 1, Math.round(rect.top + rect.height / 2)));
  const inBounds = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth;
  showPulse(x, y, 'click');
  try { el.focus?.({ preventScroll: true }); } catch {}
  if (!inBounds) {
    try { el.click(); } catch {}
  }
  return {
    found: true,
    inBounds,
    x,
    y,
    tag: el.tagName.toLowerCase(),
    label: textFor(el) || labelFor(el) || el.getAttribute?.('name') || el.tagName.toLowerCase(),
    href: el.tagName === 'A' ? String(el.href || '') : '',
  };
})()`;
}

export function buildTypeScript(options = {}) {
  const payload = JSON.stringify({
    ref: options.ref ?? '',
    selector: options.selector ?? '',
    text: options.text ?? '',
    index: options.index ?? 0,
    value: String(options.value ?? ''),
    clear: options.clear !== false,
  });
  return `(() => {
${SHARED_DOM_HELPERS}
  const opts = ${payload};
  const el = findTarget({ ...opts, editableOnly: !opts.ref && !opts.selector });
  if (!el) return { found: false };
  try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
  const rect = el.getBoundingClientRect();
  showPulse(rect.left + rect.width / 2, rect.top + rect.height / 2, 'type');
  try { el.focus({ preventScroll: true }); } catch {}
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    const nextValue = opts.clear ? opts.value : String(el.value || '') + opts.value;
    if (setter) setter.call(el, nextValue);
    else el.value = nextValue;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      found: true,
      tag: tag.toLowerCase(),
      label: labelFor(el) || clean(el.getAttribute('placeholder') || '', 80) || tag.toLowerCase(),
      length: nextValue.length,
    };
  }
  if (el.isContentEditable || el.getAttribute?.('contenteditable') === 'true' || el.getAttribute?.('contenteditable') === '') {
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      if (!opts.clear) range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      if (opts.clear) document.execCommand('delete', false);
      const inserted = document.execCommand('insertText', false, opts.value);
      if (!inserted) {
        if (opts.clear) el.textContent = opts.value;
        else el.textContent = String(el.textContent || '') + opts.value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: opts.value }));
      }
    } catch {
      el.textContent = opts.clear ? opts.value : String(el.textContent || '') + opts.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      found: true,
      tag: tag.toLowerCase(),
      label: labelFor(el) || '富文本编辑区',
      length: String(el.innerText || el.textContent || '').length,
    };
  }
  return { found: false, reason: 'NOT_EDITABLE' };
})()`;
}

export function buildScrollScript(options = {}) {
  const payload = JSON.stringify({
    ref: options.ref ?? '',
    selector: options.selector ?? '',
    text: options.text ?? '',
    direction: options.direction ?? 'down',
    amount: Number.isFinite(options.amount) ? Math.max(80, Math.min(4000, Math.round(options.amount))) : 600,
  });
  return `(() => {
${SHARED_DOM_HELPERS}
  const opts = ${payload};
  if (opts.ref || opts.selector || opts.text) {
    const el = findTarget(opts);
    if (!el) return { scrolled: false, found: false };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return { scrolled: true, found: true, scrollY: Math.round(window.scrollY || 0) };
  }
  if (opts.direction === 'top') window.scrollTo(0, 0);
  else if (opts.direction === 'bottom') window.scrollTo(0, document.documentElement?.scrollHeight || document.body?.scrollHeight || 0);
  else window.scrollBy(0, opts.direction === 'up' ? -opts.amount : opts.amount);
  return { scrolled: true, found: true, scrollY: Math.round(window.scrollY || 0) };
})()`;
}

export function buildWaitCheckScript(options = {}) {
  const payload = JSON.stringify({
    selector: options.selector ?? '',
    text: options.text ?? '',
  });
  return `(() => {
${SHARED_DOM_HELPERS}
  const opts = ${payload};
  if (opts.selector) {
    try {
      const el = document.querySelector(opts.selector);
      if (el && isVisible(el)) return { matched: true };
    } catch {}
  }
  if (opts.text) {
    const needle = clean(opts.text, 160).toLocaleLowerCase();
    const hay = String(document.body?.innerText || '').toLocaleLowerCase();
    if (needle && hay.includes(needle)) return { matched: true };
  }
  return { matched: false };
})()`;
}

export function buildMarkFileInputScript(options = {}) {
  const payload = JSON.stringify({
    ref: options.ref ?? '',
    selector: options.selector ?? '',
    text: options.text ?? '',
    index: options.index ?? 0,
    marker: options.marker ?? 'weft-upload-target',
  });
  return `(() => {
${SHARED_DOM_HELPERS}
  const opts = ${payload};
  for (const old of document.querySelectorAll('[data-weft-upload-target]')) old.removeAttribute('data-weft-upload-target');
  let el = findTarget({ ...opts, includeHidden: true });
  if (el && !isFileInput(el)) {
    const nested = el.querySelector?.('input[type="file"]');
    if (nested) el = nested;
  }
  if (!el || !isFileInput(el)) {
    const allFiles = [...document.querySelectorAll('input[type="file"]')];
    const idx = Number.isInteger(opts.index) && opts.index >= 0 ? opts.index : 0;
    el = allFiles[idx] || allFiles[0] || null;
  }
  if (!el) return { found: false };
  el.setAttribute('data-weft-upload-target', opts.marker);
  return {
    found: true,
    multiple: Boolean(el.multiple),
    accept: String(el.accept || ''),
    label: labelFor(el) || el.getAttribute('name') || '文件上传框',
  };
})()`;
}

export function buildDispatchFileChangeScript(marker) {
  return `(() => {
  const el = document.querySelector('[data-weft-upload-target=' + ${JSON.stringify(JSON.stringify(marker))} + ']');
  if (!el) return { dispatched: false };
  el.removeAttribute('data-weft-upload-target');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { dispatched: true, count: el.files?.length ?? 0 };
})()`;
}
