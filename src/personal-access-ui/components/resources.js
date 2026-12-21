/* Desktop resources component: paint data, bind controls, invoke shared actions. */
globalThis.WeftUiComponents.factories.resources = (core, ui) => {
    const FAKE_FILE_HOST_RE = /\.(?:md|markdown|txt|pdf|docx?|xlsx?|pptx?|csv|json|ya?ml|toml|ini|log|py|js|mjs|ts|tsx|jsx|kt|java|go|rs|pl|sh|ps1|so|zip|mov|png|jpe?g|webp|gif|bmp)$/i;
    const IMAGE_FILE_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
    function resolveSessionStepRef(item, preferImage = false) {
        const uses = Array.isArray(item?.uses) ? item.uses : [];
        let fallback = null;
        for (let i = uses.length - 1; i >= 0; i--) {
            const use = uses[i];
            const m = /\/sessions\/([^/]+)\/events\/(\d+)\/detail$/.exec(String(use?.path || ''));
            if (!m) continue;
            const ref = { sessionId: decodeURIComponent(m[1]), seq: Number(m[2]) };
            if (!preferImage) return ref;
            if (/查看图片|image|read_image/i.test(String(use?.summary || ''))) return ref;
            if (!fallback) fallback = ref;
        }
        return fallback;
    }
    const LANG_BY_EXT = {
        js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
        ts: 'typescript', tsx: 'typescript', py: 'python', kt: 'kotlin', kts: 'kotlin',
        java: 'java', go: 'go', rs: 'rust', css: 'css', scss: 'scss', less: 'less',
        html: 'xml', htm: 'xml', svg: 'xml', xml: 'xml', json: 'json', jsonc: 'json',
        yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', conf: 'ini',
        sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', psm1: 'powershell',
        sql: 'sql', md: 'markdown', markdown: 'markdown', c: 'c', h: 'c',
        cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', dart: 'dart',
        rb: 'ruby', php: 'php', swift: 'swift', dockerfile: 'dockerfile',
    };
    function parsePathAndLines(rawPath, label = '') {
        let text = String(rawPath || '').trim();
        try { text = decodeURIComponent(text); } catch {}
        text = text.replace(/^file:\/\/\/?/i, '');
        let lineStart = null, lineEnd = null;
        const extractAnchor = value => {
            const hashLine = /#L(\d+)(?:-L?(\d+))?$/i.exec(value);
            if (hashLine) {
                return { stripped: value.slice(0, hashLine.index), start: Number(hashLine[1]), end: hashLine[2] ? Number(hashLine[2]) : Number(hashLine[1]) };
            }
            const colonLine = /:(\d+)(?:-(\d+))?$/.exec(value);
            if (colonLine && colonLine.index > 1) {
                return { stripped: value.slice(0, colonLine.index), start: Number(colonLine[1]), end: colonLine[2] ? Number(colonLine[2]) : Number(colonLine[1]) };
            }
            return { stripped: value, start: null, end: null };
        };
        const fromPath = extractAnchor(text.split('?')[0]);
        text = fromPath.stripped.split('#')[0];
        lineStart = fromPath.start; lineEnd = fromPath.end;
        const cleanLabelObj = extractAnchor(String(label || '').trim());
        if (lineStart === null && cleanLabelObj.start !== null) {
            lineStart = cleanLabelObj.start;
            lineEnd = cleanLabelObj.end;
        }
        return { cleanPath: text, cleanLabel: cleanLabelObj.stripped, lineStart, lineEnd };
    }
    function escapeHtml(value) {
        return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    function highlightCodeLines(content, fileName) {
        const rawLines = String(content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
        const lower = String(fileName || '').toLowerCase();
        const ext = lower.includes('.') ? lower.split('.').pop() : lower;
        const lang = LANG_BY_EXT[ext] || '';
        if (!lang || !globalThis.WeftFormat?.render || rawLines.length > 6000) {
            return rawLines.map(line => escapeHtml(line));
        }
        try {
            const fence = '`'.repeat(Math.max(3, ...[...String(content).matchAll(/`+/g)].map(m => m[0].length + 1)));
            const html = globalThis.WeftFormat.render(`${fence}${lang}\n${String(content).replace(/\r\n/g, '\n').replace(/\r/g, '\n')}\n${fence}`);
            const match = /<code[^>]*>([\s\S]*?)<\/code>/i.exec(html);
            if (!match) return rawLines.map(line => escapeHtml(line));
            let inner = match[1];
            if (inner.endsWith('\n')) inner = inner.slice(0, -1);
            const parts = inner.split('\n');
            // Balance any <span> tags that span multiple lines so every line row has valid DOM.
            const balanced = [];
            let openTags = [];
            for (const line of parts) {
                const prefix = openTags.join('');
                const tokens = line.match(/<span\b[^>]*>|<\/span>/gi) || [];
                for (const tok of tokens) {
                    if (tok.startsWith('</')) openTags.pop();
                    else openTags.push(tok);
                }
                const suffix = '</span>'.repeat(openTags.length);
                balanced.push(prefix + line + suffix);
            }
            return balanced;
        } catch {
            return rawLines.map(line => escapeHtml(line));
        }
    }
    function buildViewerCrumbs(locationPath, fallbackName, { lineStart = null, lineEnd = null, metaText = '', hideDir = false } = {}) {
        const crumbs = ui.element('div', 'resource-viewer-crumbs');
        const norm = String(locationPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
        const segments = norm ? norm.split('/').filter(Boolean) : [];
        const fileName = segments.at(-1) || fallbackName || '文件';
        const dirParts = segments.slice(0, -1);
        if (locationPath) crumbs.title = locationPath;
        if (!hideDir && dirParts.length) {
            const compactDir = dirParts.length > 4
                ? `${dirParts[0]} › … › ${dirParts.slice(-2).join(' › ')}`
                : dirParts.join(' › ');
            crumbs.append(ui.element('span', 'resource-crumb-dir', compactDir), ui.element('span', 'resource-crumb-sep', '›'));
        }
        crumbs.append(ui.element('span', 'resource-crumb-name', fileName));
        if (Number.isSafeInteger(lineStart) && lineStart > 0) {
            const label = Number.isSafeInteger(lineEnd) && lineEnd > lineStart ? `L${lineStart}-${lineEnd}` : `L${lineStart}`;
            crumbs.append(ui.element('span', 'resource-viewer-badge', label));
        }
        const meta = ui.element('span', 'resource-viewer-meta', metaText);
        meta.hidden = !metaText;
        crumbs.append(meta);
        return { crumbs, meta };
    }
    function makeToolIcon(iconName, label, onClick, href = '') {
        const el = ui.element(href ? 'a' : 'button', 'resource-tool-icon');
        if (href) {
            el.href = href;
            el.download = label;
        } else {
            el.type = 'button';
            el.addEventListener('click', onClick);
        }
        el.setAttribute('aria-label', label);
        el.title = label;
        if (globalThis.WeftIcons?.create) el.append(globalThis.WeftIcons.create(iconName, 16));
        return el;
    }
    async function resolveLocalFileTarget(rawPath, trigger) {
        const { cleanPath, cleanLabel, lineStart, lineEnd } = parsePathAndLines(rawPath, trigger?.textContent || '');
        const norm = cleanPath.replace(/\\/g, '/').replace(/\/+$/, '');
        const base = norm.split('/').at(-1) || '';
        const baseLower = base.toLowerCase();
        const label = cleanLabel;
        const labelBase = label.replace(/\\/g, '/').split('/').at(-1)?.toLowerCase() || '';
        const matchName = candidate => {
            const c = String(candidate || '').replace(/\\/g, '/').toLowerCase();
            if (!c) return false;
            const cBase = c.split('/').at(-1);
            return (baseLower && (c === norm.toLowerCase() || c.endsWith('/' + baseLower) || cBase === baseLower)) ||
                (labelBase && (c === labelBase || cBase === labelBase));
        };
        const context = core.conversationTaskContext();
        for (const entry of core.conversationTasks.entries.values()) {
            const art = (entry.payload?.artifacts || []).find(a => matchName(a.fileName) || matchName(a.relativePath) || matchName(a.path));
            if (art?.artifactId) {
                return { context, artifact: art, resource: null, stepRef: null, lineStart, lineEnd, path: art.path || art.relativePath || cleanPath || label, name: art.fileName || base || label || '成果文件' };
            }
        }
        try {
            const items = await core.loadConversationResources();
            if (!core.conversationTaskCurrent(context)) return { context, aborted: true };
            const all = [...(items.outputs || []), ...(items.sources || [])];
            const hit = all.find(item =>
                matchName(item.name) || matchName(item.location) || matchName(item.artifact?.fileName) || matchName(item.artifact?.relativePath)
            );
            if (hit) {
                const isImg = IMAGE_FILE_RE.test(hit.name || '') || IMAGE_FILE_RE.test(hit.location || '');
                return {
                    context,
                    artifact: hit.artifact || null,
                    resource: hit,
                    stepRef: resolveSessionStepRef(hit, isImg),
                    lineStart,
                    lineEnd,
                    path: hit.location || hit.artifact?.relativePath || cleanPath || label,
                    name: hit.name || base || label,
                };
            }
        } catch {}
        return { context, artifact: null, resource: null, stepRef: null, lineStart, lineEnd, path: cleanPath || label, name: base || label || cleanPath };
    }
    async function openLocalFileLink(rawPath, trigger) {
        const resolved = await resolveLocalFileTarget(rawPath, trigger);
        if (resolved.aborted) return true;
        if (resolved.artifact?.artifactId) {
            await ui.openTimelinePreview(resolved.context, core.artifactPreviewPath(resolved.artifact.artifactId), resolved.artifact.fileName || resolved.name || '成果文件');
            return true;
        }
        if (resolved.resource) {
            ui.openConversationResource(resolved.resource, trigger, true, null, { lineStart: resolved.lineStart, lineEnd: resolved.lineEnd });
            return true;
        }
        // Fallback: if this conversation is bound to a workspace project, locate & preview the file directly from the workspace.
        const wsReq = globalThis.WeftPanels?.services?.workspaceRequest;
        const wsCtx = ui.workspaceContext?.();
        const searchName = resolved.name || '';
        if (wsReq && wsCtx?.sessionId && wsCtx?.workDir && searchName && !/[<>:"|?*]/.test(searchName)) {
            try {
                const found = await wsReq(wsCtx, 'files/search', { query: searchName });
                const entries = Array.isArray(found?.entries) ? found.entries : [];
                const normReq = String(resolved.path || '').replace(/\\/g, '/').toLowerCase();
                const lowerName = searchName.toLowerCase();
                const picked = entries.find(e => e.type === 'file' && (normReq && e.path.toLowerCase() === normReq))
                    || entries.find(e => e.type === 'file' && normReq && e.path.toLowerCase().endsWith('/' + normReq))
                    || entries.find(e => e.type === 'file' && e.name.toLowerCase() === lowerName);
                if (picked && core.conversationTaskCurrent(resolved.context)) {
                    const fileData = await wsReq(wsCtx, 'files/read', { path: picked.path });
                    if (core.conversationTaskCurrent(resolved.context) && fileData?.kind) {
                        const target = window.WeftDesktop.openPreview(picked.name, trigger, `ws:${picked.path}`, 'file');
                        if (fileData.kind === 'image' && fileData.base64) {
                            const dataUrl = `data:${fileData.contentType || 'image/png'};base64,${fileData.base64}`;
                            const viewer = ui.element('div', 'resource-viewer is-image');
                            const bar = ui.element('div', 'resource-viewer-bar');
                            const { crumbs, meta } = buildViewerCrumbs(picked.path, picked.name);
                            const tools = ui.element('div', 'resource-viewer-tools');
                            const openLb = (edit = false, btn = null) => globalThis.WeftContent?.openGallery?.([{ url: dataUrl, name: picked.name }], 0, btn, edit ? { startInEditMode: true } : {});
                            const annotateBtn = ui.element('button', 'resource-tool-pill');
                            annotateBtn.type = 'button'; annotateBtn.title = '标注图片';
                            if (globalThis.WeftIcons?.create) annotateBtn.append(globalThis.WeftIcons.create('edit', 14));
                            annotateBtn.append(ui.element('span', '', '标注'));
                            annotateBtn.onclick = () => openLb(true, annotateBtn);
                            tools.append(annotateBtn, makeToolIcon('expand', '全屏查看原图', () => openLb(false)), makeToolIcon('copy', '复制路径', () => void copyPlainText(picked.path, '已复制路径')));
                            bar.append(crumbs, tools);
                            const stage = ui.element('div', 'resource-image-stage');
                            const imgBtn = ui.element('button', 'resource-image-trigger'); imgBtn.type = 'button';
                            const img = ui.element('img', 'resource-image-preview'); img.src = dataUrl; img.alt = picked.name;
                            img.onload = () => { if (img.naturalWidth) { meta.textContent = `${img.naturalWidth} × ${img.naturalHeight}`; meta.hidden = false; } };
                            imgBtn.append(img); imgBtn.onclick = () => openLb(false, imgBtn);
                            stage.append(imgBtn); viewer.append(bar, stage);
                            target.content.replaceChildren(viewer);
                            return true;
                        }
                        if (fileData.kind === 'text') {
                            const viewer = ui.element('div', 'resource-viewer is-code');
                            const bar = ui.element('div', 'resource-viewer-bar');
                            const linesCount = fileData.text ? fileData.text.split(/\r?\n/).length : 0;
                            const { crumbs } = buildViewerCrumbs(picked.path, picked.name, { lineStart: resolved.lineStart, lineEnd: resolved.lineEnd, metaText: `${linesCount} 行` });
                            const tools = ui.element('div', 'resource-viewer-tools');
                            tools.append(
                                makeToolIcon('copy', '复制代码内容', () => void copyPlainText(fileData.text || '', '已复制文件内容')),
                                makeToolIcon('source', '复制路径', () => void copyPlainText(picked.path, '已复制文件路径')),
                            );
                            bar.append(crumbs, tools);
                            const stage = ui.element('div', 'resource-code-stage');
                            const htmlLines = highlightCodeLines(fileData.text || '', picked.name);
                            const wrap = ui.element('div', 'resource-code-lines');
                            let activeEl = null;
                            for (let i = 0; i < htmlLines.length; i++) {
                                const lineNo = i + 1;
                                const row = ui.element('div', 'resource-code-line'); row.dataset.line = String(lineNo);
                                if (resolved.lineStart && lineNo >= resolved.lineStart && lineNo <= (resolved.lineEnd || resolved.lineStart)) {
                                    row.classList.add('is-highlighted'); if (!activeEl) activeEl = row;
                                }
                                const ln = ui.element('span', 'resource-code-ln', String(lineNo));
                                ln.onclick = () => { for (const p of wrap.querySelectorAll('.resource-code-line.is-highlighted')) p.classList.remove('is-highlighted'); row.classList.add('is-highlighted'); };
                                const src = ui.element('span', 'resource-code-src'); src.innerHTML = htmlLines[i] || ' ';
                                row.append(ln, src); wrap.append(row);
                            }
                            stage.append(wrap); viewer.append(bar, stage);
                            target.content.replaceChildren(viewer);
                            if (activeEl) requestAnimationFrame(() => activeEl.scrollIntoView?.({ block: 'center', behavior: 'instant' }));
                            return true;
                        }
                    }
                }
            } catch {}
        }
        // Fallback 2: directly resolve session / workspace local file via pure-Rust safe local-file endpoint.
        const sid = resolved.context?.sessionId || core.state.selectedSessionId || '';
        const reqPath = String(resolved.path || rawPath || '').trim();
        if (sid && reqPath && core.accessBase) {
            try {
                const encoded = encodeURIComponent(reqPath);
                const metaRes = await fetch(`${core.accessBase}/sessions/${encodeURIComponent(sid)}/local-file?path=${encoded}`, { credentials: 'include' });
                if (metaRes.ok && core.conversationTaskCurrent(resolved.context)) {
                    const data = await metaRes.json();
                    if (data?.kind === 'image') {
                        const rawUrl = `${core.accessBase}/sessions/${encodeURIComponent(sid)}/local-file?path=${encoded}&raw=1`;
                        openImageInPanel({
                            url: rawUrl,
                            name: data.name || resolved.name || '图片',
                            path: data.path || reqPath,
                            trigger,
                        });
                        return true;
                    }
                    if (data?.kind === 'text') {
                        const fileName = data.name || resolved.name || '文件';
                        const filePath = data.path || reqPath;
                        const target = window.WeftDesktop.openPreview(fileName, trigger, `local:${filePath}`, 'file');
                        const viewer = ui.element('div', 'resource-viewer is-code');
                        const bar = ui.element('div', 'resource-viewer-bar');
                        const linesCount = data.content ? data.content.split(/\r?\n/).length : 0;
                        const { crumbs } = buildViewerCrumbs(filePath, fileName, { lineStart: resolved.lineStart, lineEnd: resolved.lineEnd, metaText: `${linesCount} 行` });
                        const tools = ui.element('div', 'resource-viewer-tools');
                        tools.append(
                            makeToolIcon('copy', '复制代码内容', () => void copyPlainText(data.content || '', '已复制文件内容')),
                            makeToolIcon('source', '复制路径', () => void copyPlainText(filePath, '已复制文件路径')),
                        );
                        if (globalThis.weftmateDesktop?.openSessionFile) {
                            tools.append(
                                makeToolIcon('open', '用默认应用打开', () => void runDesktopFileAction({ path: filePath }, 'open')),
                                makeToolIcon('folder', '在文件夹中显示', () => void runDesktopFileAction({ path: filePath }, 'show')),
                            );
                        }
                        bar.append(crumbs, tools);
                        const stage = ui.element('div', 'resource-code-stage');
                        const htmlLines = highlightCodeLines(data.content || '', fileName);
                        const wrap = ui.element('div', 'resource-code-lines');
                        let activeEl = null;
                        for (let i = 0; i < htmlLines.length; i++) {
                            const lineNo = i + 1;
                            const row = ui.element('div', 'resource-code-line'); row.dataset.line = String(lineNo);
                            if (resolved.lineStart && lineNo >= resolved.lineStart && lineNo <= (resolved.lineEnd || resolved.lineStart)) {
                                row.classList.add('is-highlighted'); if (!activeEl) activeEl = row;
                            }
                            const ln = ui.element('span', 'resource-code-ln', String(lineNo));
                            ln.onclick = () => { for (const p of wrap.querySelectorAll('.resource-code-line.is-highlighted')) p.classList.remove('is-highlighted'); row.classList.add('is-highlighted'); };
                            const src = ui.element('span', 'resource-code-src'); src.innerHTML = htmlLines[i] || ' ';
                            row.append(ln, src); wrap.append(row);
                        }
                        stage.append(wrap); viewer.append(bar, stage);
                        target.content.replaceChildren(viewer);
                        if (activeEl) requestAnimationFrame(() => activeEl.scrollIntoView?.({ block: 'center', behavior: 'instant' }));
                        return true;
                    }
                    if (data?.kind === 'binary' && data.path) {
                        await runDesktopFileAction({ path: data.path }, 'open');
                        return true;
                    }
                }
            } catch {}
        }
        if (window.WeftDesktop?.openCollection) {
            void window.WeftDesktop.openCollection(null, trigger);
            ui.toast(`未找到直接预览，已打开「输出与来源」${resolved.name ? `（${resolved.name}）` : ''}`);
            return true;
        }
        ui.toast(`本地文件「${resolved.name}」暂无法直接打开，请在输出与来源或项目文件夹查看。`);
        return true;
    }
    async function runDesktopFileAction(resolved, action) {
        try {
            if (resolved.artifact?.artifactId && globalThis.weftmateDesktop?.artifact) {
                await globalThis.weftmateDesktop.artifact(resolved.artifact.artifactId, action);
                return;
            }
            const directPath = resolved.path || resolved.location || resolved.resource?.location || '';
            if ((directPath || resolved.stepRef) && globalThis.weftmateDesktop?.openSessionFile) {
                await globalThis.weftmateDesktop.openSessionFile({
                    ...(resolved.stepRef || {}),
                    ...(directPath ? { path: directPath } : {}),
                    action,
                });
                return;
            }
            ui.toast(action === 'show' ? '当前文件暂无可定位的本地记录，已可先复制路径' : '当前文件暂不支持直接用默认应用打开');
        } catch {
            ui.toast(action === 'show' ? '找不到该文件或已被移动' : '无法用默认应用打开该文件');
        }
    }
    async function copyPlainText(text, successMsg = '已复制') {
        try {
            await navigator.clipboard.writeText(text);
            ui.toast(successMsg);
        } catch {
            ui.toast('复制失败，请手动选中复制');
        }
    }
    function classifyAnchorLink(link) {
        const rawHref = String(link.getAttribute('href') || '').trim();
        const label = String(link.textContent || '').trim();
        if (link.classList.contains('local-file-link') || rawHref.startsWith('#weftmate:file:') || /^file:/i.test(rawHref)) {
            let decoded = rawHref.startsWith('#weftmate:file:') ? rawHref.slice('#weftmate:file:'.length) : rawHref;
            try { decoded = decodeURIComponent(decoded); } catch {}
            return { kind: 'local-file', rawPath: decoded || label, label };
        }
        if (/^https?:\/\//i.test(rawHref)) {
            try {
                const parsed = new URL(rawHref);
                const isBareFake = (parsed.pathname === '/' || parsed.pathname === '') && !parsed.search &&
                    (FAKE_FILE_HOST_RE.test(parsed.hostname) || (parsed.hostname.startsWith('xn--') && FAKE_FILE_HOST_RE.test(label)));
                if (isBareFake) return { kind: 'local-file', rawPath: label || parsed.hostname, label };
            } catch {}
            return { kind: 'web', href: rawHref, label };
        }
        return null;
    }
    if (!document._weftLinkContextMenuBound) {
        document._weftLinkContextMenuBound = true;
        document.addEventListener('contextmenu', event => {
            const link = event.target?.closest?.('a[href]');
            if (!link || !link.closest('#transcript, .markdown-body, .timeline-preview, .subagent-detail-panel')) return;
            const info = classifyAnchorLink(link);
            if (!info || !globalThis.WeftPopover?.openMenu) return;
            event.preventDefault();
            event.stopPropagation();
            const selection = String(window.getSelection?.()?.toString() || '').trim();
            const items = [];
            if (info.kind === 'local-file') {
                items.push({ name: '在右侧预览', icon: 'file', action: () => { void openLocalFileLink(info.rawPath, link); } });
                if (globalThis.weftmateDesktop?.openSessionFile || globalThis.weftmateDesktop?.artifact) {
                    items.push({ name: '用默认应用打开', icon: 'outputs', action: async () => {
                        const resolved = await resolveLocalFileTarget(info.rawPath, link);
                        if (!resolved.aborted) await runDesktopFileAction(resolved, 'open');
                    } });
                    items.push({ name: '在文件夹中显示', icon: 'folder', action: async () => {
                        const resolved = await resolveLocalFileTarget(info.rawPath, link);
                        if (!resolved.aborted) await runDesktopFileAction(resolved, 'show');
                    } });
                }
                items.push({ name: '复制文件路径', icon: 'copy', action: async () => {
                    const resolved = await resolveLocalFileTarget(info.rawPath, link);
                    if (!resolved.aborted) await copyPlainText(resolved.path || info.rawPath, '已复制文件路径');
                } });
                if (info.label) items.push({ name: '复制链接文字', icon: 'copy', action: () => copyPlainText(info.label, '已复制文字') });
            } else if (info.kind === 'web') {
                items.push({ name: '在右侧浏览器打开', icon: 'web', action: () => { void globalThis.WeftOpenCapturedSource?.(info.href, link); } });
                items.push({ name: '在系统浏览器打开', icon: 'web', action: () => { window.open(info.href, '_blank', 'noopener,noreferrer'); } });
                items.push({ name: '复制链接地址', icon: 'copy', action: () => copyPlainText(info.href, '已复制链接') });
                if (info.label && info.label !== info.href) items.push({ name: '复制链接文字', icon: 'copy', action: () => copyPlainText(info.label, '已复制文字') });
            }
            if (selection) items.push({ name: '复制选中文字', icon: 'copy', action: () => copyPlainText(selection, '已复制选中文字') });
            if (!items.length) return;
            const anchor = document.createElement('span');
            anchor.setAttribute('aria-hidden', 'true');
            Object.assign(anchor.style, { position: 'fixed', left: `${event.clientX}px`, top: `${event.clientY}px`, width: '1px', height: '1px', pointerEvents: 'none', opacity: '0' });
            document.body.append(anchor);
            globalThis.WeftPopover.openMenu(anchor, items, { label: '链接操作', onClose: () => anchor.remove() });
        });
    }
    function openImageInPanel({ url, name, path = '', stepRef = null, gallery = null, index = 0, trigger = document.activeElement, previewTarget = null, historyItem = null, context = null } = {}) {
        if (!url || !window.WeftDesktop?.openPreview) {
            globalThis.WeftContent?.openGallery?.([{ url, name: name || '图片' }], 0, trigger);
            return;
        }
        const list = Array.isArray(gallery) && gallery.length > 0
            ? gallery
            : [{ url, name: name || '图片', path, stepRef }];
        let cur = Math.max(0, Math.min(index, list.length - 1));
        const active = list[cur];
        const tabKey = list.length > 1 ? `img-gallery:${list.map(x => x.url).join('|')}` : `img:${active.path || active.url}`;
        const target = previewTarget || window.WeftDesktop.openPreview(active.name || '图片', trigger, tabKey, 'image');

        const paintCurrent = () => {
            const entry = list[cur];
            const tabLabelId = target.content.getAttribute('aria-labelledby');
            const tabBtn = tabLabelId ? document.getElementById(tabLabelId) : null;
            if (tabBtn) {
                const labelSpan = tabBtn.querySelector('span');
                if (labelSpan) labelSpan.textContent = entry.name || '图片';
                tabBtn.title = entry.name || '图片';
                const closeBtn = tabBtn.parentElement?.querySelector('.preview-tab-close');
                if (closeBtn) closeBtn.setAttribute('aria-label', `关闭标签 ${entry.name || '图片'}`);
            }
            const viewer = ui.element('div', 'resource-viewer is-image');
            if (list.length > 1) viewer.classList.add('has-gallery-nav');
            const bar = ui.element('div', 'resource-viewer-bar');
            const { crumbs, meta } = buildViewerCrumbs(entry.path || '', entry.name || '图片', { hideDir: list.length > 1 });
            const tools = ui.element('div', 'resource-viewer-tools');
            if (list.length > 1) {
                const nav = ui.element('div', 'resource-viewer-nav');
                const prevBtn = ui.element('button', 'resource-tool-icon', '‹');
                prevBtn.type = 'button'; prevBtn.title = '上一张'; prevBtn.setAttribute('aria-label', '上一张');
                prevBtn.disabled = cur <= 0;
                prevBtn.onclick = () => { if (cur > 0) { cur -= 1; paintCurrent(); } };
                const counter = ui.element('span', 'resource-nav-count', `${cur + 1} / ${list.length}`);
                const nextBtn = ui.element('button', 'resource-tool-icon', '›');
                nextBtn.type = 'button'; nextBtn.title = '下一张'; nextBtn.setAttribute('aria-label', '下一张');
                nextBtn.disabled = cur >= list.length - 1;
                nextBtn.onclick = () => { if (cur < list.length - 1) { cur += 1; paintCurrent(); } };
                nav.append(prevBtn, counter, nextBtn);
                tools.append(nav);
            }
            const lbItems = list.map(item => ({ url: item.url, name: item.name || '图片', alt: item.name || '图片' }));
            const openLightbox = (edit = false, btn = null) => {
                globalThis.WeftContent?.openGallery?.(lbItems, cur, btn, edit ? { startInEditMode: true } : {});
            };
            const annotateBtn = ui.element('button', 'resource-tool-pill');
            annotateBtn.type = 'button'; annotateBtn.title = '标注图片';
            if (globalThis.WeftIcons?.create) annotateBtn.append(globalThis.WeftIcons.create('edit', 14));
            annotateBtn.append(ui.element('span', '', '标注'));
            annotateBtn.addEventListener('click', () => openLightbox(true, annotateBtn));
            const zoomBtn = makeToolIcon('expand', '全屏查看原图', () => openLightbox(false, zoomBtn));
            const dlBtn = makeToolIcon('download', '下载图片', null, entry.url);
            dlBtn.download = entry.name || 'image.png';
            tools.append(annotateBtn, zoomBtn, dlBtn);
            if (globalThis.weftmateDesktop?.openSessionFile && (entry.path || entry.stepRef)) {
                tools.append(
                    makeToolIcon('open', '用默认应用打开', () => void runDesktopFileAction({ path: entry.path, stepRef: entry.stepRef }, 'open')),
                    makeToolIcon('folder', '在文件夹中显示', () => void runDesktopFileAction({ path: entry.path, stepRef: entry.stepRef }, 'show')),
                );
            }
            if (entry.path) {
                tools.append(makeToolIcon('copy', '复制文件路径', () => void copyPlainText(entry.path, '已复制文件路径')));
            }
            bar.append(crumbs, tools);

            const stage = ui.element('div', 'resource-image-stage');
            const imgBtn = ui.element('button', 'resource-image-trigger');
            imgBtn.type = 'button';
            imgBtn.setAttribute('aria-label', `查看大图 ${entry.name || '图片'}`);
            const img = ui.element('img', 'resource-image-preview');
            img.src = entry.url;
            img.alt = entry.name || '图片';
            img.decoding = 'async';
            img.addEventListener('load', () => {
                if (img.naturalWidth && img.naturalHeight) {
                    meta.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
                    meta.hidden = false;
                }
            });
            img.addEventListener('error', () => {
                stage.replaceChildren(ui.element('p', 'muted resource-image-missing', '图片暂不可预览（原文件可能已被移动或删除）。'));
            });
            imgBtn.append(img);
            imgBtn.addEventListener('click', () => openLightbox(false, imgBtn));
            stage.append(imgBtn);

            viewer.append(bar, stage);
            if (historyItem && context) appendCollapsibleHistory(viewer, historyItem, context);
            target.content.replaceChildren(viewer);
        };
        paintCurrent();
    }
    globalThis.WeftOpenImageInPanel = openImageInPanel;
    globalThis.WeftOpenLocalFile = openLocalFileLink;
    globalThis.WeftOpenCapturedSource = async (url, trigger) => {
        const rawUrl = String(url || '');
        if (/^https?:\/\//i.test(rawUrl)) {
            try {
                const parsed = new URL(rawUrl);
                const label = String(trigger?.textContent || '').trim();
                const isBareFakeFileUrl = (parsed.pathname === '/' || parsed.pathname === '') && !parsed.search &&
                    (FAKE_FILE_HOST_RE.test(parsed.hostname) || (parsed.hostname.startsWith('xn--') && FAKE_FILE_HOST_RE.test(label)));
                if (isBareFakeFileUrl) {
                    return await openLocalFileLink(label || parsed.hostname, trigger);
                }
            } catch {}
        }
        if (typeof globalThis.weftmateDesktop?.browser === 'function' &&
            typeof globalThis.WeftPanels?.services?.openBrowserUrl === 'function' &&
            /^https?:\/\//i.test(rawUrl)) {
            const opened = await globalThis.WeftPanels.services.openBrowserUrl(url, trigger);
            if (opened) return true;
        }
        const context = core.conversationTaskContext();
        if (trigger?.getAttribute('aria-busy') === 'true') return true;
        const label = trigger?.textContent;
        if (trigger) { trigger.setAttribute('aria-busy', 'true'); trigger.replaceChildren(WeftControls.skeleton({rows:1,compact:true,tag:'span'})); }
        try {
            const source = await core.capturedSourceForUrl(url);
            if (!core.conversationTaskCurrent(context)) return true;
            if (!source) return false;
            if (source.name === source.url && label?.trim()) source.name = label.trim();
            ui.openConversationResource(source, trigger, true);
        } catch {
            if (core.conversationTaskCurrent(context)) ui.toast('暂时无法读取出处，请重试。');
        } finally {
            if (trigger) { trigger.removeAttribute('aria-busy'); trigger.textContent = label; }
        }
        return true;
    };
    function closeResourcePreview() {
        globalThis.WeftPanels?.update(ui.workspaceContext());
    }
    function removeResourcePreview() {
        if(globalThis.WeftPhoneUnify?.isPhone())globalThis.WeftPhoneFiles?.close(false);
        globalThis.WeftPanels?.update(ui.workspaceContext());
    }
    function inlineTaskInfo(taskId, button) {
        const context = core.conversationTaskContext(), entry = core.conversationTasks.entries.get(taskId);
        if (!core.conversationTaskCurrent(context) || !entry?.payload)
            return;
        if (window.WeftDesktop) {
            void window.WeftDesktop.openCollection(null, button);
            return;
        }
        const card = button.closest('[data-conversation-task], [data-conversation-approval], [data-conversation-question]') || button.parentNode;
        const existing = card.querySelector('.timeline-task-info');
        if (existing) {
            existing.remove();
            return;
        }
        const payload = entry.payload, info = ui.element('section', 'timeline-task-info');
        info.append(ui.element('p', '', payload.sourceText || payload.source?.taskLabel || ''));
        for (const source of payload.sources || []) {
            const read = ui.element('button', 'button quiet small', `查看来源 ${source.relativePath || source.fileName || source.title || source.snapshotId}`);
            read.type = 'button';
            read.addEventListener('click', () => {
                void ui.openTimelinePreview(context, core.taskSourcePath(taskId, source.snapshotId), source.fileName || source.title || '读取的来源');
            });
            info.append(read);
        }
        for (const artifact of payload.artifacts || [])
            ui.appendTimelineArtifact(info, artifact, context);
        if (payload.control?.canStop) {
            const stop = ui.element('button', 'button secondary small', '请求停止这件事');
            stop.type = 'button';
            stop.addEventListener('click', async () => {
                if (!core.conversationTaskCurrent(context) || stop.disabled)
                    return;
                stop.disabled = true;
                entry.stopRequestId ||= crypto.randomUUID();
                try {
                    await core.stopTask(taskId, entry.stopRequestId);
                    if (core.conversationTaskCurrent(context)) {
                        stop.textContent = '停止请求已记录';
                        void core.refreshConversationTasks();
                    }
                }
                catch {
                    if (core.conversationTaskCurrent(context)) {
                        stop.textContent = '重试停止请求';
                        stop.disabled = false;
                    }
                }
            });
            info.append(stop);
        }
        card.append(info);
    }
    function appendTimelineArtifact(parent, artifact, context = core.conversationTaskContext()) {
        const line = ui.element('div', 'timeline-artifact'), open = ui.element('button', 'artifact-action', artifact.fileName || '打开成果');
        open.type = 'button';
        open.addEventListener('click', () => {
            void ui.openTimelinePreview(context, core.artifactPreviewPath(artifact.artifactId), artifact.fileName || '成果文件');
        });
        const download = ui.element('a', 'artifact-action', '下载');
        download.href = core.artifactDownloadUrl(artifact.artifactId);
        download.download = artifact.fileName || '成果文件';
        line.append(open, ui.element('small', '', window.WeftDesktop?.fileLabel(artifact) || `文件 · ${artifact.size || 0} 字节`), download);
        globalThis.WeftDesktopUI?.appendArtifactActions(line, artifact, ui.toast);
        parent.append(line);
    }
    async function openTimelinePreview(context, path, title, versions = [], target = null) {
        if (!core.conversationTaskCurrent(context))
            return;
        if (window.WeftDesktop) {
            const preview = target || window.WeftDesktop.openPreview(title, document.activeElement, path);
            const phone=globalThis.WeftPhoneUnify?.isPhone();
            const configurePhoneFile=artifact=>{if(!phone)return;const menu=preview.panel.querySelector('.phone-file-topbar button:last-child'),id=artifact?.artifactId||artifact?.id||String(path).match(/\/(?:artifacts|library)\/([^/]+)\/preview$/)?.[1];
                if(menu)WeftPhoneFiles.attach({menu,name:title,getBlob:id?()=>WeftPhoneFiles.readBlob(core.artifactDownloadUrl(id)):undefined,
                    library:id?()=>{WeftPhoneFiles.close(false);ui.openLibrary();}:undefined,
                    versions:versions.filter(version=>version.artifactId!==id).map(version=>({...version,open:()=>ui.openTimelinePreview(core.conversationTaskContext(),core.artifactPreviewPath(version.artifactId),version.fileName,version.versions||[])}))});};
            try {
                const data = await core.readResource(path);
                if (!core.conversationTaskCurrent(context) || !preview.content.isConnected)
                    return;
                if(data.kind){preview.content.replaceChildren();configurePhoneFile(data.item);WeftContent.preview(preview.content,data,{name:title,artifactId:data.item?.id,desktop:core.state.personalCapabilities?.libraryDesktopActions===1});return;}
                const text = data.text || data.preview?.text || data.source?.text || '暂时没有可预览内容';
                preview.content.replaceChildren();
                const artifact = data.artifact || data.preview?.artifact;
                configurePhoneFile(artifact);
                if (artifact?.artifactId&&!phone)
                    ui.appendResourceArtifactActions(preview.content, artifact);
                preview.content.append(window.WeftDesktop.markdown(text));
                if (versions.length&&!phone) {
                    const older = ui.element('details', 'resource-usage');
                    older.append(ui.element('summary', '', `旧版 · ${versions.length} 个`));
                    for (const artifact of versions) ui.appendTimelineArtifact(older, artifact, context);
                    preview.content.append(older);
                }
            }
            catch {
                if (core.conversationTaskCurrent(context) && preview.content.isConnected)
                    preview.content.textContent = '暂时无法读取。关闭后重试。';
            }
            return;
        }
        document.querySelector('.timeline-preview')?.remove();
        const panel = ui.element('aside', 'timeline-preview'), close = ui.element('button', 'button quiet small', '关闭预览'), text = ui.element('pre', 'timeline-raw'); text.append(WeftControls.skeleton({rows:1,compact:true,tag:'span'}));
        close.type = 'button';
        close.addEventListener('click', () => panel.remove());
        panel.append(close, ui.element('h2', '', title), text);
        ui.byId('conversation-pane').append(panel);
        try {
            const data = await core.readResource(path);
            if (!core.conversationTaskCurrent(context) || !panel.isConnected) {
                panel.remove();
                return;
            }
            text.textContent = data.text || data.preview?.text || data.source?.text || '暂时没有可预览内容';
        }
        catch {
            if (panel.isConnected)
                text.textContent = '暂时无法读取，请关闭后重试。';
        }
    }
    function appendResourceArtifactActions(parent, artifact) {
        const actions = ui.element('div', 'resource-actions'), download = ui.element('a', 'artifact-action', '下载');
        download.href = core.artifactDownloadUrl(artifact.artifactId);
        download.download = artifact.fileName || '成果文件';
        actions.append(download);
        globalThis.WeftDesktopUI?.appendArtifactActions(actions, artifact, ui.toast);
        parent.append(actions);
    }
    async function openMemorySource(memory,content,context) {
        const pending=ui.element('div');pending.append(WeftControls.skeleton({rows:2}));content.append(pending);
        try {
            const [detail,data]=await Promise.all([core.readMemoryItem(memory.kind,memory.id),core.readMemorySources(memory.kind,memory.id)]);
            if(!core.conversationTaskCurrent(context) || !content.isConnected)return;
            pending.remove();content.append(ui.element('p','',detail.item?.text ? `${detail.item.text}${detail.item.truncated?'\n（仅显示片段）':''}`:'记忆内容当前不可用。'));
            if(!data.sources?.length)content.append(ui.element('p','muted','当前没有可展示的来源。'));
            const seen=new Set();
            for(const source of data.sources || []) {
                const key=JSON.stringify([source.evidenceId,source.role || 'user',source.conversationId,source.messageId,
                    ...(source.evidenceId?[]:[source.recordedAt,source.rawContent,source.summary,source.contentAvailable])]);
                if(seen.has(key))continue;seen.add(key);
                content.append(ui.element('p','muted',source.recordedAt?`记录于 ${core.formatDate(source.recordedAt)}`:'对话来源'));
                content.append(ui.element('p','memory-source-text',source.contentAvailable ? source.rawContent || source.summary || '此来源没有可显示的原文。':'此来源已删除或当前不可读取。'));
            }
        } catch {if(core.conversationTaskCurrent(context) && pending.isConnected)pending.textContent='来源暂时无法读取，请重新打开。'}
    }
    function buildHistoryDetailsList(item, context) {
        const container = ui.element('div', 'resource-history-body');
        for (const use of item.uses || []) {
            const line = ui.element('details', 'resource-usage');
            const time = use.at && Number.isFinite(Date.parse(use.at)) ? core.dateText(use.at) : '';
            const summary = ui.element('summary', '', `${use.summary}${time ? ` · ${time}` : ''}`);
            const arrow = ui.element('span', 'progress-chevron'); arrow.setAttribute('aria-hidden', 'true');
            arrow.append(window.WeftIcons.create('chevron', 16)); summary.append(arrow); line.append(summary);
            line.addEventListener('toggle', async () => {
                if (!line.open || line.dataset.loaded || !core.conversationTaskCurrent(context))
                    return;
                line.dataset.loaded = 'loading';
                line.querySelector('pre')?.remove();
                const content = ui.element('pre', 'timeline-raw'); content.append(WeftControls.skeleton({rows:1,compact:true,tag:'span'}));
                content.tabIndex = 0;
                line.append(content);
                try {
                    const data = await core.readResource(use.path);
                    if (!core.conversationTaskCurrent(context) || !line.isConnected)
                        return;
                    const text = data.source?.text || data.text || '暂时没有可预览内容';
                    content.textContent = `${data.source ? text : item.kind === 'webpage' ? core.capturedSourceText(text) : core.executionDetailText(text)}${data.truncated || data.source?.truncated ? '\n[内容已截断]' : ''}`;
                    if (item.kind !== 'webpage' && !data.source && core.sourcePresentation(item.kind === 'tool' ? item.toolName || item.name : use.verb === '写入' ? 'write' : 'read', text).hasArguments) {
                        const presentation = core.sourcePresentation(item.kind === 'tool' ? item.toolName || item.name : item.kind === 'webpage' ? 'web_fetch' : use.verb === '写入' ? 'write' : 'read', text);
                        const raw = ui.element('details', 'resource-usage');
                        raw.append(ui.element('summary', '', '详情'), content);
                        line.append(ui.element('p', 'resource-tool-summary', presentation.summary), raw);
                    }
                    const copy = ui.element('button', 'timeline-action', '复制');
                    copy.type = 'button';
                    copy.addEventListener('click', async () => {
                        try {
                            await navigator.clipboard.writeText(content.textContent);
                            copy.textContent = '已复制';
                        }
                        catch {
                            copy.textContent = '请选择文字复制';
                        }
                    });
                    line.append(copy);
                    line.dataset.loaded = 'true';
                }
                catch {
                    if (line.isConnected) {
                        content.textContent = '暂时无法读取，收起后可重试。';
                        delete line.dataset.loaded;
                    }
                }
            });
            container.append(line);
        }
        return container;
    }
    function appendCollapsibleHistory(viewer, item, context) {
        const uses = item.uses || [];
        if (!uses.length) return;
        const footer = ui.element('details', 'resource-history-footer');
        const summary = ui.element('summary');
        const usageLabel = window.WeftDesktop?.usageText?.(item) || `记录 · ${uses.length} 次`;
        summary.append(ui.element('span', '', `操作记录 · ${usageLabel}`));
        const chev = ui.element('span', 'progress-chevron'); chev.setAttribute('aria-hidden', 'true');
        if (globalThis.WeftIcons?.create) chev.append(globalThis.WeftIcons.create('chevron', 14));
        summary.append(chev);
        footer.append(summary);
        let built = false;
        footer.addEventListener('toggle', () => {
            if (!footer.open || built) return;
            built = true;
            footer.append(buildHistoryDetailsList(item, context));
        });
        viewer.append(footer);
    }
    function openConversationResource(item, trigger = document.activeElement, showExcerpt = false, previewTarget = null, viewOptions = {}) {
        const context = core.conversationTaskContext();
        if (!core.conversationTaskCurrent(context))
            return;
        if (item.artifact) {
            return ui.openTimelinePreview(context, core.artifactPreviewPath(item.artifact.artifactId), item.name, item.versions, previewTarget);
        }
        const target = previewTarget || window.WeftDesktop.openPreview(item.name, trigger, item.key, item.kind);
        if (item.memory) {
            target.content.replaceChildren(ui.element('h2', '', item.name), ui.element('p', 'muted', window.WeftDesktop.usageText(item)));
            return openMemorySource(item.memory, target.content, context);
        }
        const isImageResource = IMAGE_FILE_RE.test(item.name || '') || IMAGE_FILE_RE.test(item.location || '');
        const stepRef = resolveSessionStepRef(item, isImageResource);
        const lineStart = Number.isSafeInteger(viewOptions?.lineStart) && viewOptions.lineStart > 0 ? viewOptions.lineStart : null;
        const lineEnd = Number.isSafeInteger(viewOptions?.lineEnd) && viewOptions.lineEnd >= (lineStart || 1) ? viewOptions.lineEnd : lineStart;

        // 1. Studio Full-Height Image Preview (clean breadcrumb + icon bar + distraction-free canvas)
        if (isImageResource && stepRef && typeof core.stepImageUrl === 'function') {
            const imgUrl = core.stepImageUrl(stepRef.sessionId, stepRef.seq);
            if (imgUrl) {
                openImageInPanel({
                    url: imgUrl,
                    name: item.name || '图片',
                    path: item.location || '',
                    stepRef,
                    trigger,
                    previewTarget: target,
                    historyItem: item,
                    context,
                });
                return;
            }
        }

        // 2. Full-Height Syntax-Highlighted Code / Text File Viewer
        const isFileResource = !item.url && item.kind !== 'webpage' && item.kind !== 'tool' && stepRef && typeof core.readStepFile === 'function';
        if (isFileResource) {
            const viewer = ui.element('div', 'resource-viewer is-code');
            const bar = ui.element('div', 'resource-viewer-bar');
            const { crumbs, meta } = buildViewerCrumbs(item.location, item.name, { lineStart, lineEnd });
            const tools = ui.element('div', 'resource-viewer-tools');
            const isMarkdown = /\.(?:md|markdown)$/i.test(item.name || item.location || '');
            let viewMode = isMarkdown && !lineStart ? 'rendered' : 'code';
            let loadedData = null;
            const stage = ui.element('div', 'resource-code-stage');

            const renderFileContent = () => {
                stage.classList.toggle('is-markdown', viewMode === 'rendered');
                stage.replaceChildren();
                if (!loadedData) return;
                if (loadedData.kind === 'binary') {
                    const card = ui.element('div', 'resource-binary-card');
                    card.append(ui.element('strong', '', loadedData.name || item.name || '二进制文件'), ui.element('p', 'muted', `二进制文件（${core.originalFileSize?.(loadedData.size) || `${loadedData.size} 字节`}），请使用系统默认应用打开。`));
                    if (globalThis.weftmateDesktop?.openSessionFile) {
                        const openBtn = ui.element('button', 'button secondary small', '用默认应用打开');
                        openBtn.type = 'button';
                        openBtn.onclick = () => void runDesktopFileAction({ stepRef }, 'open');
                        card.append(openBtn);
                    }
                    stage.append(card);
                    return;
                }
                if (viewMode === 'rendered' && isMarkdown) {
                    stage.append(window.WeftDesktop ? window.WeftDesktop.markdown(loadedData.content || '') : WeftContent.create(loadedData.content || ''));
                    if (loadedData.truncated) stage.append(ui.element('div', 'resource-code-trunc', '文件超过 512 KB，仅预览前半部分内容。'));
                    return;
                }
                const htmlLines = highlightCodeLines(loadedData.content || '', loadedData.name || item.name || '');
                const wrap = ui.element('div', 'resource-code-lines');
                let activeEl = null;
                for (let i = 0; i < htmlLines.length; i++) {
                    const lineNo = i + 1;
                    const row = ui.element('div', 'resource-code-line');
                    row.dataset.line = String(lineNo);
                    if (lineStart && lineNo >= lineStart && lineNo <= (lineEnd || lineStart)) {
                        row.classList.add('is-highlighted');
                        if (!activeEl) activeEl = row;
                    }
                    const ln = ui.element('span', 'resource-code-ln', String(lineNo));
                    ln.addEventListener('click', () => {
                        for (const prev of wrap.querySelectorAll('.resource-code-line.is-highlighted')) prev.classList.remove('is-highlighted');
                        row.classList.add('is-highlighted');
                    });
                    const src = ui.element('span', 'resource-code-src');
                    src.innerHTML = htmlLines[i] || ' ';
                    row.append(ln, src);
                    wrap.append(row);
                }
                stage.append(wrap);
                if (loadedData.truncated) {
                    stage.append(ui.element('div', 'resource-code-trunc', '文件超过 512 KB，仅预览前半部分内容；可点击右上角用外部编辑器打开完整文件。'));
                }
                if (activeEl) {
                    requestAnimationFrame(() => activeEl.scrollIntoView?.({ block: 'center', behavior: 'instant' }));
                }
            };

            let modeRenderedBtn = null, modeCodeBtn = null;
            if (isMarkdown) {
                const modeSwitch = ui.element('div', 'resource-mode-switch');
                modeRenderedBtn = ui.element('button', `resource-mode-btn${viewMode === 'rendered' ? ' is-active' : ''}`, '预览');
                modeRenderedBtn.type = 'button';
                modeCodeBtn = ui.element('button', `resource-mode-btn${viewMode === 'code' ? ' is-active' : ''}`, '源码');
                modeCodeBtn.type = 'button';
                const setMode = next => {
                    viewMode = next;
                    modeRenderedBtn.classList.toggle('is-active', next === 'rendered');
                    modeCodeBtn.classList.toggle('is-active', next === 'code');
                    renderFileContent();
                };
                modeRenderedBtn.onclick = () => setMode('rendered');
                modeCodeBtn.onclick = () => setMode('code');
                modeSwitch.append(modeRenderedBtn, modeCodeBtn);
                tools.append(modeSwitch);
            }
            const copyCodeBtn = makeToolIcon('copy', '复制代码内容', () => {
                if (loadedData?.kind === 'text') void copyPlainText(loadedData.content || '', '已复制文件内容');
                else if (item.location) void copyPlainText(item.location, '已复制文件路径');
            });
            const loadFile = async () => {
                stage.replaceChildren();
                const skel = ui.element('div', 'resource-binary-card');
                skel.append(WeftControls.skeleton({ rows: 5 }));
                stage.append(skel);
                try {
                    const data = await core.readStepFile(stepRef.sessionId, stepRef.seq, item.location || '');
                    if (!core.conversationTaskCurrent(context) || !viewer.isConnected) return;
                    loadedData = data;
                    if (data.kind === 'text' && Number.isFinite(data.totalLines)) {
                        meta.textContent = `${data.totalLines} 行${data.truncated ? '+' : ''}`;
                        meta.hidden = false;
                    }
                    renderFileContent();
                } catch {
                    if (!viewer.isConnected) return;
                    stage.replaceChildren();
                    const fallback = ui.element('div', 'resource-code-stage is-markdown');
                    fallback.append(ui.element('p', 'muted', '原文件当前不可读取（可能已移动或删除），以下为当时记录的操作内容：'), buildHistoryDetailsList(item, context));
                    const first = fallback.querySelector('details.resource-usage');
                    if (first) first.open = true;
                    stage.append(fallback);
                }
            };
            const refreshBtn = makeToolIcon('sync', '重新读取文件', () => void loadFile());
            tools.append(copyCodeBtn, refreshBtn);
            if (globalThis.weftmateDesktop?.openSessionFile) {
                tools.append(
                    makeToolIcon('open', '用默认应用打开', () => void runDesktopFileAction({ stepRef }, 'open')),
                    makeToolIcon('folder', '在文件夹中显示', () => void runDesktopFileAction({ stepRef }, 'show')),
                );
            }
            if (item.location) {
                tools.append(makeToolIcon('source', '复制文件路径', () => void copyPlainText(item.location, '已复制文件路径')));
            }
            bar.append(crumbs, tools);
            viewer.append(bar, stage);
            appendCollapsibleHistory(viewer, item, context);
            target.content.replaceChildren(viewer);
            void loadFile();
            return;
        }

        // 3. Default view (webpages, tools, or non-step resources)
        target.content.replaceChildren(ui.element('h2', '', item.name), ui.element('p', 'muted', window.WeftDesktop.usageText(item)));
        if (item.location)
            target.content.append(ui.element('p', 'muted resource-location', item.location));
        if (item.url) {
            const address = ui.element('input');
            address.readOnly = true;
            address.value = item.url;
            address.setAttribute('aria-label', '网页地址');
            target.content.append(address);
        }
        const list = buildHistoryDetailsList(item, context);
        if (showExcerpt) {
            const first = list.querySelector('details.resource-usage');
            if (first) first.open = true;
        }
        target.content.append(...list.childNodes);
    }
    async function openFileChange(file, trigger) {
        const context=core.conversationTaskContext();
        // Applied-change cards describe the recorded tool result. Its before/after
        // content remains useful when the live Git working tree has changed.
        const key=JSON.stringify([context.sessionId,file.path,file.steps.map(step=>[step.sessionId,step.detailRef.seq])]);
        const preview=WeftDesktop.openPreview(file.path.split(/[\\/]/).at(-1),trigger,`change:${key}`,'file');
        const render=async()=>{
            const ticket=Symbol();preview.content.changeLoad=ticket;
            const current=()=>core.conversationTaskCurrent(context) && preview.content.isConnected && preview.content.changeLoad===ticket;
            preview.content.textContent='正在读取改动…';
            try {
                const details=await Promise.all(file.steps.map(step=>core.readTimelineDetail(step.sessionId || context.sessionId,step.detailRef.seq)));
                if(!current())return;
                preview.content.replaceChildren();
                for(const detail of details) {
                    const hunks=(detail.fileDiffs || []).filter(diff=>diff.path===file.path);
                    for(const hunk of hunks) {
                        const section=ui.element('section','file-change-preview');
                        section.append(ui.element('h3','','改动前'),ui.element('pre','timeline-raw',hunk.oldText ?? '（空）'),ui.element('h3','','改动后'),ui.element('pre','timeline-raw',hunk.newText));preview.content.append(section);
                        if(hunk.truncated)section.append(ui.element('p','muted','内容较长，仅显示部分改动。'));
                    }
                }
                if(!preview.content.children.length)preview.content.append(ui.element('p','','这次改动的详情未记录。'));
            } catch {
                if(!current())return;
                const retry=ui.element('button','button secondary','重试');retry.type='button';retry.onclick=render;
                preview.content.replaceChildren(ui.element('p','','改动暂时无法读取。'),retry);
            }
        };
        await render();
    }
    function renderTimeline(events = core.timelineEventsForContext()) {
        if (!window.WeftTimeline)
            return;
        const context = core.conversationTaskContext(), sessionId = context.sessionId;
        window.WeftTimeline.render(events.filter(event => event.type !== 'task.queued'), ui.byId('transcript'), {
            processes:core.messageProcesses(WeftTimeline.prepare(events,core.state.personalization?.thinkingDisplay),core.optimisticMessages()),
            thinkingDisplay:core.state.personalization?.thinkingDisplay,
            stopViews: Object.fromEntries(events.filter(event => event.type === 'turn.started')
                .map(event => [`${sessionId}:turn-${event.data?.turn}`, core.taskStopView(event.data?.turn)]).filter(([, view]) => view)),
            waiting: core.state.turnStatus === 'running' ? core.processingStageLabel(core.state.sessions.find(row => row.sessionId === sessionId)?.processing) : '',
            processing: core.state.turnStatus === 'running' ? (core.state.sessions.find(row => row.sessionId === sessionId)?.processing || null) : null,
            thinkingOff: Boolean(core.thinkingView?.()?.supported && core.thinkingView?.()?.effort === 'off'),
            executions:[...core.conversationTasks.entries.values()].flatMap(entry=>entry.payload?core.relatedExecutionSteps(entry.payload).map(row=>({...row,sessionId:entry.sessionId})):[]),
            artifacts: [...core.conversationTasks.entries.values()].flatMap(entry => entry.payload?.artifacts || []),
            approvals: [...core.conversationApprovals.entries.values()].filter(entry => entry.row.sessionId === sessionId).map(entry => entry.row),
            questions: [...core.conversationQuestions.entries.values()].filter(entry => entry.row.sessionId === sessionId).map(entry => entry.row),
            fileLabel: window.WeftDesktop?.fileLabel,
            mobile: window.matchMedia?.('(max-width: 640px)').matches === true,
            readDetail: seq => core.readTimelineDetail(sessionId, seq),
            readOutput:(seq,offset)=>core.readTimelineOutput(sessionId,seq,offset),
            stepImageUrl: seq => sessionId ? core.stepImageUrl?.(sessionId, seq) : null,
            openChange:openFileChange,
            openStep: async (step, trigger) => {
                try {
                    const items = await core.loadConversationResources();
                    if (!core.conversationTaskCurrent(context))
                        return;
                    window.WeftDesktop?.openCollection({ outputs: [], sources: items.sources.filter(item => item.uses.some(use => use.id === `${step.taskId}/${step.stepId}`)) }, trigger);
                }
                catch {
                    if (core.conversationTaskCurrent(context))
                        ui.toast('暂时无法读取来源，请重试。');
                }
            },
            openReference: async (key, trigger) => {
                try {
                    const items = await core.loadConversationResources();
                    if (!core.conversationTaskCurrent(context))
                        return;
                    const item = items.sources.find(item => item.key === key);
                    if (item)
                        ui.openConversationResource(item, trigger);
                }
                catch {
                    if (core.conversationTaskCurrent(context))
                        ui.toast('暂时无法读取来源，请重试。');
                }
            },
            readArtifact:id=>core.accessApi(`/library/${encodeURIComponent(id)}`),
                openAllArtifacts: () => ui.openLibrary(),
            onError: () => ui.toast('文件操作未完成，请重试。'),
            openArtifact: artifact => ui.openTimelinePreview(context, core.artifactPreviewPath(artifact.artifactId), artifact.fileName || '成果文件'),
            appendArtifactActions: (parent, artifact) => globalThis.WeftDesktopUI?.appendArtifactActions(parent, artifact, ui.toast),
            downloadArtifact: artifact => { const link = ui.element('a'); link.href = core.artifactDownloadUrl(artifact.artifactId); link.download = artifact.fileName || '成果文件'; link.click(); },
        });
    }
    function showConversation({ restore = false } = {}) {
        if (restore) return;
        if (core.state.activeChatSource !== 'phone' && core.state.currentView === 'assistant' && !ui.byId('conversation-pane').hidden) { ui.closeRail(); return; }
        core.show('assistant');
        document.dispatchEvent(new CustomEvent('weftmate:fixed-page', { detail: 'conversation' }));
        core.state.phonePane = false;
        ui.byId('conversation-pane').hidden = false;
        ui.byId('phone-pane').hidden = true;
        ui.closeRail();
        if (core.state.activeChatSource === 'phone')
            ui.renderSelectedPhoneConversation();
    }
    if (globalThis.WeftPanels) Object.assign(WeftPanels.services, {
        workspaceRequest(ctx, action, body) {
            const route = `/workspaces/${encodeURIComponent(ctx.sessionId)}/${action}`;
            const options = body === undefined ? {} : { method: 'POST', body, protectedWrite: true };
            if (ctx.computerId && core.canUseComputerChannel?.()) return core.computerApi(ctx.computerId, route, options);
            if (ctx.computerId && ctx.computerId !== core.state.hostId) throw { code: 'COMPUTER_OFFLINE' };
            return core.accessApi(route, options);
        },
        resources: core.loadConversationResources,
        previewResource: (item, content) => openConversationResource(item, undefined, true, { content, panel: content }),
        readSubagentEvents(ctx, subagentId, { afterSeq, limit = 200 } = {}) {
            const sid = ctx?.sessionId || core.state.selectedSessionId;
            if (!sid || !subagentId) return Promise.resolve({ events: [], nextSeq: -1, hasMore: false });
            const q = new URLSearchParams({ limit: String(limit) });
            if (Number.isSafeInteger(afterSeq) && afterSeq >= -1) q.set('afterSeq', String(afterSeq));
            const route = `/sessions/${encodeURIComponent(sid)}/subagents/${encodeURIComponent(subagentId)}/events?${q.toString()}`;
            if (ctx?.computerId && core.canUseComputerChannel?.()) return core.computerApi(ctx.computerId, route);
            return core.accessApi(route);
        },
        readSubagentEventDetail(ctx, subagentId, seq, outputOffset) {
            const sid = ctx?.sessionId || core.state.selectedSessionId;
            if (!sid || !subagentId || !Number.isSafeInteger(seq)) return Promise.resolve(null);
            const suffix = Number.isSafeInteger(outputOffset) && outputOffset >= 0 ? `?outputOffset=${outputOffset}` : '';
            const route = `/sessions/${encodeURIComponent(sid)}/subagents/${encodeURIComponent(subagentId)}/events/${seq}/detail${suffix}`;
            if (ctx?.computerId && core.canUseComputerChannel?.()) return core.computerApi(ctx.computerId, route);
            return core.accessApi(route);
        },
    });
    return { closeResourcePreview, removeResourcePreview, inlineTaskInfo, appendTimelineArtifact, openTimelinePreview, openFileChange, appendResourceArtifactActions, openConversationResource, renderTimeline, showConversation };
};
