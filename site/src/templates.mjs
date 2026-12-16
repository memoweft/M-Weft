const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = id => `<svg class="icon" aria-hidden="true"><use href="#i-${esc(id)}"/></svg>`;
export { esc, icon };

export function brand(base, v = '') {
  const q = v ? `?v=${v}` : '';
  return `<span class="brand-mark"><img class="theme-light" src="${base}assets/brand-light.svg${q}" width="32" height="32" alt=""><img class="theme-dark" src="${base}assets/brand-dark.svg${q}" width="32" height="32" alt=""></span>`;
}

export function home(c, base, v = '') {
  const memItems = c.mockMemoryItems.map(item => `
    <div class="mw-mem-item">
      <div class="mw-mem-top">
        <span class="mw-pill">${esc(item.kind)}</span>
        <span class="mw-mem-src">${esc(item.source)}</span>
      </div>
      <p>${esc(item.text)}</p>
    </div>
  `).join('');

  return `<main id="main">
  <section class="hero wrap" id="overview">
    <div class="hero-head">
      <span class="status-pill"><span class="status-dot" aria-hidden="true"></span>${esc(c.badge)}</span>
      <h1>${esc(c.heroTitle)}</h1>
      <p class="hero-sub">${esc(c.heroSub)}</p>
      <div class="hero-actions">
        <a class="btn btn-primary" href="${base}downloads/?platform=windows">${icon('desktop')}<span>${esc(c.ctaDownload)}</span></a>
        <a class="btn btn-secondary" href="${base}changelog/">${icon('book')}<span>${esc(c.ctaChangelog)}</span></a>
        <a class="btn btn-ghost" href="${base}memoweft.html"><span>${esc(c.ctaMemoWeft)}</span>${icon('right')}</a>
      </div>
      <ul class="hero-meta">${c.heroMeta.map(m => `<li>${icon('allow')}<span>${esc(m)}</span></li>`).join('')}</ul>
    </div>

    <div class="workbench" data-workbench>
      <div class="wb-bar">
        <div class="wb-dots" aria-hidden="true"><span></span><span></span><span></span></div>
        <div class="wb-title">${brand(base, v)}<span>${esc(c.mockWindowTitle)}</span></div>
        <div class="wb-tabs" role="tablist" aria-label="${esc(c.navOverview)}">
          <button type="button" role="tab" id="wb-tab-0" aria-controls="wb-panel-0" aria-selected="true" data-wb-tab="0">${icon('terminal')}<span>${esc(c.tabTask)}</span></button>
          <button type="button" role="tab" id="wb-tab-1" aria-controls="wb-panel-1" aria-selected="false" tabindex="-1" data-wb-tab="1">${icon('memory')}<span>${esc(c.tabMemory)}</span></button>
          <button type="button" role="tab" id="wb-tab-2" aria-controls="wb-panel-2" aria-selected="false" tabindex="-1" data-wb-tab="2">${icon('phone')}<span>${esc(c.tabRemote)}</span></button>
        </div>
      </div>

      <div class="wb-body">
        <div class="wb-panel" id="wb-panel-0" role="tabpanel" aria-labelledby="wb-tab-0" data-wb-panel="0">
          <div class="wb-prompt">
            <span class="wb-role">${icon('account')}</span>
            <p>${esc(c.mockPromptTask)}</p>
          </div>
          <ol class="wb-steps">
            ${c.mockStepsTask.map(step => `<li>${icon('allow')}<span>${esc(step)}</span></li>`).join('')}
          </ol>
          <div class="wb-approval" data-task-state="waiting">
            <div class="wb-approval-head">
              ${icon('approval')}
              <div>
                <strong>${esc(c.mockApprovalTitle)}</strong>
                <p>${esc(c.mockApprovalMeta)}</p>
              </div>
              <span class="wb-badge" data-task-badge>${esc(c.mockStatusRunning)}</span>
            </div>
            <div class="wb-approval-actions" data-task-actions>
              <button type="button" class="btn btn-primary btn-sm" data-task-action="approve">${icon('allow')}<span>${esc(c.btnAllow)}</span></button>
              <button type="button" class="btn btn-secondary btn-sm" data-task-action="deny">${icon('deny')}<span>${esc(c.btnDeny)}</span></button>
            </div>
            <div class="wb-result" data-task-result hidden>
              <p data-task-result-text></p>
              <button type="button" class="btn btn-ghost btn-sm" data-task-action="reset">${icon('undo')}<span>${esc(c.btnReset)}</span></button>
            </div>
          </div>
        </div>

        <div class="wb-panel" id="wb-panel-1" role="tabpanel" aria-labelledby="wb-tab-1" data-wb-panel="1" hidden>
          <div class="wb-mem-head">
            <div>
              <strong>${esc(c.mockMemoryHeading)}</strong>
              <p>${esc(c.mockMemoryNote)}</p>
            </div>
          </div>
          <div class="wb-mem-grid">
            ${memItems}
            <div class="mw-mem-item mw-secret-card">
              <div class="mw-mem-top">
                <span class="mw-pill">${icon('approval')}<span>${esc(c.mockSecretLabel)}</span></span>
                <button type="button" class="btn btn-secondary btn-sm" data-secret-toggle aria-pressed="false">${esc(c.btnToggleSecret)}</button>
              </div>
              <p class="mono-secret" data-secret-value>${esc(c.mockSecretMasked)}</p>
            </div>
          </div>
        </div>

        <div class="wb-panel" id="wb-panel-2" role="tabpanel" aria-labelledby="wb-tab-2" data-wb-panel="2" hidden>
          <div class="wb-remote-grid" data-remote-state="waiting">
            <div class="wb-device-card">
              <div class="wb-device-head">${icon('desktop')}<strong>${esc(c.mockRemoteDesktop)}</strong><span class="wb-badge" data-remote-badge>${esc(c.mockStatusRunning)}</span></div>
              <p>${esc(c.mockRemoteTask)}</p>
              <p class="wb-muted" data-remote-desktop-msg>${esc(c.mockRemoteWaiting)}</p>
            </div>
            <div class="wb-device-card wb-phone-card">
              <div class="wb-device-head">${icon('phone')}<strong>${esc(c.mockRemotePhone)}</strong></div>
              <p>${esc(c.mockRemoteAsk)}</p>
              <div class="wb-approval-actions">
                <button type="button" class="btn btn-primary btn-sm" data-remote-approve>${icon('allow')}<span>${esc(c.btnApprovePhone)}</span></button>
                <button type="button" class="btn btn-ghost btn-sm" data-remote-reset hidden>${icon('undo')}<span>${esc(c.btnReset)}</span></button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section class="section wrap" id="capabilities">
    <div class="section-head">
      <h2>${esc(c.capTitle)}</h2>
      <p>${esc(c.capSub)}</p>
    </div>
    <div class="cap-grid">
      ${c.capabilities.map(item => `
        <article class="card cap-card">
          <span class="icon-chip">${icon(item.icon)}</span>
          <h3>${esc(item.title)}</h3>
          <p>${esc(item.desc)}</p>
        </article>
      `).join('')}
    </div>
  </section>

  <section class="section wrap" id="architecture">
    <div class="arch-layout">
      <div class="arch-copy">
        <h2>${esc(c.archTitle)}</h2>
        <p class="lead">${esc(c.archSub)}</p>
        <p class="arch-foot">${esc(c.archFoot)}</p>
        <a class="btn btn-secondary" href="${base}privacy/"><span>${esc(c.archPolicy)}</span>${icon('right')}</a>
      </div>
      <div class="arch-nodes">
        ${c.archNodes.map((n, idx) => `
          <div class="arch-node${idx === 0 ? ' arch-primary' : ''}">
            <span class="icon-chip">${icon(n.icon)}</span>
            <div>
              <h3>${esc(n.title)}</h3>
              <p>${esc(n.meta)}</p>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  </section>

  <section class="section wrap" id="platforms">
    <div class="section-head">
      <h2>${esc(c.platTitle)}</h2>
      <p>${esc(c.platSub)}</p>
    </div>
    <div class="plat-grid">
      ${c.platforms.map(p => `
        <article class="card plat-card${p.tier === 'ready' ? ' plat-ready' : ''}">
          <div class="plat-top">
            <span class="icon-chip">${icon(p.icon)}</span>
            <span class="plat-status">${esc(p.status)}</span>
          </div>
          <h3>${esc(p.name)}</h3>
          <p>${esc(p.desc)}</p>
        </article>
      `).join('')}
    </div>

    <div class="roadmap-block">
      <h3 class="roadmap-title">${esc(c.roadmapTitle)}</h3>
      <div class="roadmap-grid">
        ${c.roadmap.map(r => `
          <div class="roadmap-item">
            ${icon(r.icon)}
            <div>
              <strong>${esc(r.title)}</strong>
              <p>${esc(r.desc)}</p>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  </section>

  <section class="section wrap">
    <div class="cta-banner">
      <div class="cta-brand">${brand(base, v)}</div>
      <h2>${esc(c.ctaTitle)}</h2>
      <p>${esc(c.ctaDesc)}</p>
      <div class="hero-actions cta-actions">
        <a class="btn btn-primary" href="${base}downloads/?platform=windows">${icon('desktop')}<span>${esc(c.ctaDownload)}</span></a>
        <a class="btn btn-secondary" href="${base}downloads/"><span>${esc(c.ctaAllPlatforms)}</span>${icon('right')}</a>
      </div>
    </div>
  </section>
</main>`;
}

export function layout({ c, body, base = './', route = '', preview = false, symbols = '', homePage = false, title = c.title, description = c.description, v = '' }) {
  const en = c.lang === 'en';
  const q = v ? `?v=${v}` : '';
  const homeHref = homePage ? './' : base;
  const zhHref = en ? '../' : base;
  const enHref = en ? './' : `${base}en/`;
  const navItems = [
    [`${homeHref}#capabilities`, c.navCapabilities],
    [`${homeHref}#architecture`, c.navArchitecture],
    [`${homeHref}#platforms`, c.navPlatforms],
    [`${base}downloads/`, c.navDownloads],
    [`${base}changelog/`, c.changelog]
  ];

  return `<!doctype html>
<html lang="${c.lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#faf9f6">
  <meta name="robots" content="${preview ? 'noindex,nofollow' : 'index,follow'}">
  <link rel="canonical" href="https://weftmate.com/${route}">
  <meta property="og:type" content="website">
  <meta property="og:locale" content="${en ? 'en_US' : 'zh_CN'}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:url" content="https://weftmate.com/${route}">
  <meta property="og:image" content="https://weftmate.com/og-image.png">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:image" content="https://weftmate.com/og-image.png">
  <link rel="icon" href="${base}assets/brand-light.svg${q}" type="image/svg+xml">
  <link rel="stylesheet" href="${base}assets/tokens.css${q}">
  <link rel="stylesheet" href="${base}assets/site.css${q}">
  <script src="${base}assets/theme.js${q}"></script>
  <script type="module" src="${base}assets/${en ? 'en' : 'zh'}/app.js${q}"></script>
  ${homePage ? '<link rel="alternate" hreflang="zh-CN" href="https://weftmate.com/"><link rel="alternate" hreflang="en" href="https://weftmate.com/en/">' : ''}
</head>
<body>
  ${symbols}
  <a class="skip-link" href="#main">${esc(c.skip)}</a>
  <header class="site-header">
    <div class="wrap header-inner">
      <a class="wordmark" href="${homeHref}" aria-label="M-Weft ${esc(c.backHome)}">${brand(base, v)}<strong>M-Weft</strong><span class="wordmark-sub">${esc(c.brandSub)}</span></a>
      <nav class="desktop-nav" aria-label="${esc(c.navigation)}">
        ${navItems.map(([href, label]) => `<a href="${href}">${esc(label)}</a>`).join('')}
      </nav>
      <div class="header-tools">
        <div class="menu-wrap mobile-nav">
          <button type="button" class="icon-btn menu-trigger" data-menu="nav-menu" aria-expanded="false" aria-controls="nav-menu" aria-label="${esc(c.navigation)}">${icon('list')}</button>
          <div class="menu" id="nav-menu" hidden>
            ${navItems.map(([href, label]) => `<a href="${href}">${esc(label)}${icon('right')}</a>`).join('')}
          </div>
        </div>
        <div class="menu-wrap">
          <button type="button" class="btn btn-ghost btn-sm menu-trigger" data-menu="language-menu" aria-expanded="false" aria-controls="language-menu" aria-label="${esc(c.language)}"><span>${en ? 'EN' : '中'}</span>${icon('chevron')}</button>
          <div class="menu" id="language-menu" hidden>
            <a href="${zhHref}" lang="zh-CN" ${!en ? 'aria-current="page"' : ''}>简体中文 ${!en ? icon('allow') : ''}</a>
            <a href="${enHref}" lang="en" ${en ? 'aria-current="page"' : ''}>English ${en ? icon('allow') : ''}</a>
          </div>
        </div>
        <div class="menu-wrap">
          <button type="button" class="icon-btn menu-trigger" data-menu="theme-menu" aria-expanded="false" aria-controls="theme-menu" aria-label="${esc(c.theme)}">${icon('sun')}</button>
          <div class="menu" id="theme-menu" hidden>
            ${['system', 'light', 'dark'].map((mode, i) => `<button type="button" data-theme-choice="${mode}" aria-pressed="false">${icon(['desktop', 'sun', 'moon'][i])}<span>${esc(c[mode])}</span><span class="menu-check">${icon('allow')}</span></button>`).join('')}
          </div>
        </div>
      </div>
    </div>
  </header>
  ${body}
  <footer class="site-footer">
    <div class="wrap footer-grid">
      <div class="footer-brand">
        <a class="wordmark" href="${homeHref}">${brand(base, v)}<strong>M-Weft</strong><span class="wordmark-sub">${esc(c.brandSub)}</span></a>
        <p>${esc(c.footerDesc)}</p>
      </div>
      <div class="footer-links">
        <a href="${base}downloads/">${esc(c.downloads)}</a>
        <a href="${base}changelog/">${esc(c.changelog)}${en ? '<small>In Chinese</small>' : ''}</a>
        <a href="${base}memoweft.html">MemoWeft</a>
        <a href="${base}terms/">${esc(c.terms)}${en ? `<small>${esc(c.legalEnglish)}</small>` : ''}</a>
        <a href="${base}privacy/">${esc(c.privacy)}${en ? `<small>${esc(c.legalEnglish)}</small>` : ''}</a>
        <a href="https://github.com/memoweft" rel="noopener noreferrer">GitHub</a>
        <a href="${en ? zhHref : enHref}" lang="${en ? 'zh-CN' : 'en'}">${en ? '简体中文' : 'English'}</a>
      </div>
      <div class="footer-bottom">
        <p>${esc(c.copyright)}</p>
        <p>${esc(c.feedback)}</p>
      </div>
    </div>
  </footer>
</body>
</html>`;
}
