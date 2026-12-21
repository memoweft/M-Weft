/* One execution-step component. Data and references come from ui-core. */
(() => {
    const node = (tag, cls, text) => {
        const n = document.createElement(tag);
        n.className = cls || '';
        if (text)
            n.textContent = text;
        return n;
    };
    const EXT_LANG = {
        ts: 'typescript', tsx: 'tsx', mts: 'typescript', cts: 'typescript',
        js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript',
        py: 'python', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', kts: 'kotlin',
        swift: 'swift', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
        cs: 'csharp', ps1: 'powershell', psm1: 'powershell', sh: 'bash', bash: 'bash', zsh: 'bash',
        json: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', xml: 'xml',
        html: 'xml', htm: 'xml', svg: 'xml', css: 'css', scss: 'scss', less: 'less',
        sql: 'sql', md: 'markdown', markdown: 'markdown', dockerfile: 'dockerfile',
    };
    function inferLanguage(filePath) {
        if (typeof filePath !== 'string' || !filePath) return 'text';
        const base = filePath.split(/[\\/]/).at(-1)?.toLowerCase() || '';
        if (base === 'dockerfile') return 'dockerfile';
        const ext = base.includes('.') ? base.split('.').pop() : '';
        return EXT_LANG[ext] || ext || 'text';
    }
    function buildLineDiff(oldText, newText) {
        const a = String(oldText ?? '').replace(/\r\n/g, '\n').split('\n');
        const b = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');
        if (a.length === 1 && a[0] === '') a.length = 0;
        if (b.length === 1 && b[0] === '') b.length = 0;
        // Trim common prefix and suffix to keep LCS table small and fast.
        let prefix = 0;
        while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
        let suffix = 0;
        while (suffix < (a.length - prefix) && suffix < (b.length - prefix) &&
            a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
        const midA = a.slice(prefix, a.length - suffix);
        const midB = b.slice(prefix, b.length - suffix);
        const rows = [];
        for (let i = 0; i < prefix; i++) rows.push({ kind: 'context', text: a[i] });
        if (midA.length * midB.length > 60000) {
            for (const line of midA) rows.push({ kind: 'remove', text: line });
            for (const line of midB) rows.push({ kind: 'add', text: line });
        } else {
            const m = midA.length, n = midB.length;
            const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
            for (let i = m - 1; i >= 0; i--) {
                for (let j = n - 1; j >= 0; j--) {
                    dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
                }
            }
            let i = 0, j = 0;
            while (i < m && j < n) {
                if (midA[i] === midB[j]) { rows.push({ kind: 'context', text: midA[i] }); i++; j++; }
                else if (dp[i + 1][j] >= dp[i][j + 1]) { rows.push({ kind: 'remove', text: midA[i++] }); }
                else { rows.push({ kind: 'add', text: midB[j++] }); }
            }
            while (i < m) rows.push({ kind: 'remove', text: midA[i++] });
            while (j < n) rows.push({ kind: 'add', text: midB[j++] });
        }
        for (let i = a.length - suffix; i < a.length; i++) rows.push({ kind: 'context', text: a[i] });
        return rows;
    }
    function parsePatchDiff(patchText) {
        return String(patchText ?? '').replace(/\r\n/g, '\n').split('\n').map(line => {
            if (/^(\*\*\* |@@ |diff --git |index |--- |\+\+\+ )/.test(line)) return { kind: 'hunk', text: line };
            if (line.startsWith('+')) return { kind: 'add', text: line.slice(1) };
            if (line.startsWith('-')) return { kind: 'remove', text: line.slice(1) };
            return { kind: 'context', text: line.startsWith(' ') ? line.slice(1) : line };
        });
    }
    function renderDiffCard(rows, filePath, copyContent, actions, progress, english, options) {
        const frame = node('section', 'render-code step-diff');
        const head = node('div', 'render-code-head step-diff-head');
        const titleWrap = node('div', 'step-diff-meta');
        const name = typeof filePath === 'string' && filePath ? filePath : (english ? 'File diff' : '文件修改');
        const diffBadge = globalThis.WeftIcons?.fileBadge?.(filePath);
        const pathEl = node('span', 'render-language step-diff-path', name);
        pathEl.title = name;
        const added = rows.filter(r => r.kind === 'add').length;
        const removed = rows.filter(r => r.kind === 'remove').length;
        const stats = node('span', 'step-diff-stats');
        if (added) stats.append(node('span', 'change-added', `+${added}`));
        if (removed) stats.append(node('span', 'change-removed', `-${removed}`));
        if (diffBadge) titleWrap.append(diffBadge);
        titleWrap.append(pathEl, stats);
        const controls = node('div', 'render-code-actions');
        if (typeof copyContent === 'string' && copyContent.length) {
            const copyBtn = progress.detailAction(english ? 'Copy updated code' : '复制新代码', 'copy', () => void progress.copyFeedback(copyBtn, () =>
                (options.copyText || (text => navigator.clipboard.writeText(text)))(copyContent)));
            controls.append(copyBtn);
        }
        controls.append(actions);
        head.append(titleWrap, controls);
        const body = node('div', 'step-diff-body');
        const limit = 400;
        const appendDiffRows = slice => {
            for (const row of slice) {
                const line = node('div', `step-diff-line is-${row.kind}`);
                const marker = row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : row.kind === 'hunk' ? '@@' : ' ';
                line.append(node('span', 'step-diff-gutter', marker), node('span', 'step-diff-code', row.text));
                body.append(line);
            }
        };
        appendDiffRows(rows.slice(0, limit));
        if (rows.length > limit) {
            const more = node('div', 'step-diff-line is-hunk step-diff-more');
            const btn = node('button', 'button quiet small', english ? `Show all ${rows.length} lines (+${rows.length - limit} more)` : `展开其余 ${rows.length - limit} 行（共 ${rows.length} 行）`);
            btn.type = 'button';
            btn.onclick = () => {
                more.remove();
                appendDiffRows(rows.slice(limit));
                body.classList.add('is-unbounded');
            };
            more.append(node('span', 'step-diff-gutter', '…'), btn);
            body.append(more);
        }
        frame.append(head, body);
        return frame;
    }
    function formatStepOutput(text) {
        if (typeof text !== 'string') return '';
        const stripped = text
            .replace(/^这一步没能完成。请依据下面的诊断决定下一步；向用户用通俗语言说明，不要把内部诊断整段照抄。\r?\n?/u, '')
            .replace(/^调用参数不符合工具要求，尚未执行。请按下面的字段说明纠正。\r?\n?/u, '');
        const trimmed = stripped.trim();
        if (trimmed.startsWith('{')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed?.toolFailure?.detail === 'string' && parsed.toolFailure.detail.trim())
                    return parsed.toolFailure.detail.trim();
            } catch {}
        }
        return stripped !== text ? (trimmed || text) : text;
    }
    function stepCard(step, saved, running, options) {
        const english = step.language === 'en', progress = window.WeftTimeline;
        const detail = saved || node('details', 'execution-step');
        detail.stepModel = step; detail.stepOptions = options;
        if (!saved) {
            const label=node('summary'), icon=node('span','step-type-icon'), status=node('span','step-status'), fileBadgeSlot=node('span','step-file-badge-slot'), title=node('span','step-title'), counts=node('span','step-file-counts'), time=node('time','step-time');
            icon.setAttribute('aria-hidden','true');
            fileBadgeSlot.setAttribute('aria-hidden','true');
            fileBadgeSlot.hidden=true;
            const arrow=node('span','progress-chevron');arrow.setAttribute('aria-hidden','true');arrow.append(WeftIcons.create('chevron',16));
            label.append(icon,status,fileBadgeSlot,title,counts,time,arrow);
            const body=node('div','execution-step-body'), output=node('div','step-detail-content'), actions=node('div','progress-detail-actions');
            const copy=progress.detailAction(english?'Copy step details':'复制步骤详情','copy',()=>void progress.copyFeedback(copy,()=>
                (detail.stepOptions.copyText || (text=>navigator.clipboard.writeText(text)))(WeftUiCore.executionDetailText(detail.rawText || '',detail.stepModel.language))));
            const expandHeight=progress.detailAction(english?'Expand full height':'展开完整高度','expand',()=>{
                const next = output.classList.toggle('is-unbounded');
                expandHeight.dataset.icon = next ? 'collapse' : 'expand';
                expandHeight.replaceChildren(WeftIcons.create(next ? 'collapse' : 'expand', 16));
                const nextLabel = next ? (english ? 'Limit height' : '收起高度') : (english ? 'Expand full height' : '展开完整高度');
                expandHeight.title = nextLabel;
                expandHeight.setAttribute('aria-label', nextLabel);
                expandHeight.setAttribute('aria-pressed', String(next));
            });
            expandHeight.setAttribute('aria-pressed', 'false');
            const collapse=progress.detailAction(english?'Collapse':'收起','chevron',()=>{
                if (globalThis.WeftMotion?.setDetailsOpen) globalThis.WeftMotion.setDetailsOpen(detail, false);
                else detail.open=false;
                label.focus();
            });
            copy.hidden=true;actions.append(copy,expandHeight,collapse);body.append(actions,output);detail.append(label,body);
            const resources=node('button','timeline-action step-resources',english?'View sources used':'查看使用的来源');resources.type='button';
            resources.addEventListener('click',()=>detail.stepOptions.openStep?.(detail.stepModel,resources));body.append(resources);
            detail.paintDetail = (raw, truncated=false, result={}) => {
                const step=detail.stepModel,options=detail.stepOptions;
                output.replaceChildren();output.classList.remove('is-unbounded');expandHeight.dataset.icon='expand';expandHeight.replaceChildren(WeftIcons.create('expand',16));expandHeight.setAttribute('aria-pressed','false');expandHeight.title=english?'Expand full height':'展开完整高度';expandHeight.setAttribute('aria-label',expandHeight.title);body.prepend(actions);detail.dataset.truncated=String(truncated);
                let data;try{data=JSON.parse(raw)}catch{}
                const args={...WeftUiCore.toolArguments(step.arguments),...WeftUiCore.toolArguments(data)},command=result.command || args.command || args.cmd || args.script;
                const filePath=args.file_path || args.filePath || args.path || step.fileChanges?.[0]?.path || '';
                const isShell=typeof command==='string' && /^(shell|bash|pwsh|powershell|exec_command|run_command)$/.test(step.toolName);
                const isEditDiff=(/^(edit|edit_file)$/.test(step.toolName) || (step.toolName==='str_replace_editor' && args.command==='str_replace')) &&
                    (typeof (args.old_string ?? args.old_str ?? args.target) === 'string' || typeof (args.new_string ?? args.new_str ?? args.replacement) === 'string');
                const isInsertDiff=step.toolName==='str_replace_editor' && args.command==='insert' && typeof args.new_str==='string';
                const isApplyPatch=step.toolName==='apply_patch' && typeof (args.patch ?? args.input)==='string';
                const writeContent=args.content ?? args.file_text;
                const isWriteCode=(/^(write|write_file|create_file)$/.test(step.toolName) || (step.toolName==='str_replace_editor' && args.command==='create')) && typeof writeContent==='string';
                const extractOutput = () => {
                    if (typeof result.output === 'string') return formatStepOutput(result.output);
                    const text = WeftUiCore.executionDetailText(raw, step.language), marker = english ? '\n\nOutput\n' : '\n\n输出\n', at = text.indexOf(marker);
                    if (at >= 0) return formatStepOutput(text.slice(at + marker.length));
                    if (!data) return formatStepOutput(raw);
                    return '';
                };
                const isImageRead = step.toolName === 'read_image' ||
                    step.hasImage === true ||
                    (typeof result.output === 'string' && /<type>\s*image\s*<\/type>/i.test(result.output)) ||
                    (typeof raw === 'string' && /<type>\s*image\s*<\/type>/i.test(raw)) ||
                    (/^(?:read|read_file|view|view_file|str_replace_editor)$/.test(step.toolName) && /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(String(filePath || '')));
                const imgSeq = Number.isSafeInteger(step.detailRef?.seq) ? step.detailRef.seq
                    : Number.isSafeInteger(step.seq) ? step.seq : null;
                const stepImgUrl = isImageRead && imgSeq !== null && imgSeq >= 0 && typeof options.stepImageUrl === 'function'
                    ? options.stepImageUrl(imgSeq) : null;
                if (stepImgUrl) {
                    const outText = extractOutput();
                    const pathMatch = /<path>([^<\r\n]+)<\/path>/i.exec(outText || raw || '');
                    const imgPath = (pathMatch?.[1] || filePath || step.filePath || step.imagePath || '').trim();
                    const imgName = imgPath.split(/[\\/]/).at(-1) || (english ? 'Image' : '图片');
                    const dimMatch = /image\/[a-z0-9+.-]+\s+image,\s*([^<\r\n]+)/i.exec(outText || raw || '');
                    const card = node('div', 'step-image-card');
                    const btn = node('button', 'step-image-preview');
                    btn.type = 'button';
                    btn.setAttribute('aria-label', english ? `Open ${imgName} in preview panel` : `在右侧面板查看 ${imgName}`);
                    const img = node('img', 'step-image-thumb');
                    img.src = stepImgUrl;
                    img.alt = imgName;
                    img.loading = 'lazy';
                    img.decoding = 'async';
                    const caption = node('small', 'muted', dimMatch ? `${imgName} · ${dimMatch[1].trim()}` : imgName);
                    caption.title = imgPath || imgName;
                    img.addEventListener('load', () => {
                        if (!dimMatch && img.naturalWidth && img.naturalHeight) {
                            caption.textContent = `${imgName} · ${img.naturalWidth} × ${img.naturalHeight}`;
                        }
                    });
                    btn.append(img, caption);
                    btn.addEventListener('click', () => {
                        if (typeof globalThis.WeftOpenImageInPanel === 'function') {
                            globalThis.WeftOpenImageInPanel({
                                url: stepImgUrl,
                                name: imgName,
                                path: imgPath,
                                stepRef: step.sessionId ? { sessionId: step.sessionId, seq: imgSeq } : null,
                                trigger: btn,
                            });
                        } else {
                            globalThis.WeftContent?.openGallery?.([{ url: stepImgUrl, name: imgName }], 0, btn);
                        }
                    });
                    img.addEventListener('error', () => {
                        card.replaceChildren(node('p', 'muted', english ? `Image unavailable (${imgName})` : `图片文件已移动或暂不可预览（${imgName}）`));
                    });
                    card.append(btn);
                    output.append(card);
                } else if(isShell) {
                    const fence='`'.repeat(Math.max(3,...[...command.matchAll(/`+/g)].map(match=>match[0].length+1)));
                    const language=/pwsh|powershell/.test(step.toolName)?'powershell':step.toolName==='bash'?'bash':'shell';
                    const block=WeftContent.create(`${fence}${language}\n$ ${command}\n${fence}`,'step-command markdown-body',{copy:options.copyText});
                    const codeCopy=progress.detailAction(english?'Copy command':'复制命令','copy',()=>void progress.copyFeedback(codeCopy,()=>
                        (detail.stepOptions.copyText || (text=>navigator.clipboard.writeText(text)))(command)));
                    const frame=block.querySelector('.render-code'), header=frame.querySelector('.render-code-actions');
                    frame.querySelector('.render-language').textContent = language==='powershell' ? 'PowerShell' : language==='bash' ? 'Bash' : 'Shell';
                    header.replaceChildren(codeCopy,actions);
                    output.append(block);
                    const outText = extractOutput();
                    if (outText) frame.append(node('pre','timeline-raw step-output',outText));
                } else if (isEditDiff || isInsertDiff || isApplyPatch) {
                    const diffRows = isApplyPatch
                        ? parsePatchDiff(args.patch ?? args.input)
                        : isInsertDiff
                            ? buildLineDiff('', args.new_str)
                            : buildLineDiff(args.old_string ?? args.old_str ?? args.target ?? '', args.new_string ?? args.new_str ?? args.replacement ?? '');
                    const copyCode = isApplyPatch ? (args.patch ?? args.input) : (args.new_string ?? args.new_str ?? args.replacement ?? '');
                    const frame = renderDiffCard(diffRows, filePath, copyCode, actions, progress, english, detail.stepOptions);
                    const outText = extractOutput();
                    if (outText && (detail.dataset.state === 'failed' || /error|failed|not found|失败|错误/i.test(outText))) {
                        frame.append(node('pre', 'timeline-raw step-output', outText));
                    }
                    output.append(frame);
                } else if (isWriteCode && globalThis.WeftContent?.create) {
                    const renderWriteBlock = code => {
                        const fence='`'.repeat(Math.max(3,...[...code.matchAll(/`+/g)].map(match=>match[0].length+1)));
                        const language=inferLanguage(filePath);
                        const block=WeftContent.create(`${fence}${language}\n${code}\n${fence}`,'step-command step-write-code markdown-body',{copy:options.copyText});
                        const frame=block.querySelector('.render-code');
                        if (frame) {
                            const lines = writeContent ? writeContent.replace(/\r\n/g, '\n').split('\n').length : 0;
                            const labelText = filePath ? `${filePath.split(/[\\/]/).at(-1)} · ${lines} ${english ? 'lines' : '行'}` : `${language} · ${lines} ${english ? 'lines' : '行'}`;
                            const langEl = frame.querySelector('.render-language');
                            if (langEl) {
                                langEl.replaceChildren();
                                const wb = globalThis.WeftIcons?.fileBadge?.(filePath);
                                if (wb) langEl.append(wb);
                                langEl.append(document.createTextNode(labelText));
                                langEl.title = filePath || labelText;
                            }
                            const codeCopy = progress.detailAction(english ? 'Copy file content' : '复制文件内容', 'copy', () => void progress.copyFeedback(codeCopy, () =>
                                (detail.stepOptions.copyText || (text => navigator.clipboard.writeText(text)))(writeContent)));
                            const header = frame.querySelector('.render-code-actions');
                            if (header) header.replaceChildren(codeCopy, actions);
                            const outText = extractOutput();
                            if (outText && (detail.dataset.state === 'failed' || /error|failed|失败|错误/i.test(outText))) {
                                frame.append(node('pre', 'timeline-raw step-output', outText));
                            }
                        }
                        return block;
                    };
                    const limited = writeContent.length > 24000;
                    const previewCode = limited ? writeContent.slice(0, 24000) : writeContent;
                    const block = renderWriteBlock(previewCode);
                    output.append(block);
                    if (limited) {
                        const fullBtn = node('button', 'button quiet small', english ? `Show full file (${writeContent.length} chars)` : `显示完整内容（共 ${writeContent.length} 字）`);
                        fullBtn.type = 'button';
                        fullBtn.onclick = () => {
                            fullBtn.remove();
                            block.replaceWith(renderWriteBlock(writeContent));
                            output.classList.add('is-unbounded');
                        };
                        output.append(fullBtn);
                    }
                } else if (step.toolName === 'web_search') {
                    const outText = extractOutput();
                    const queries = Array.isArray(args.queries) ? args.queries.filter(q => typeof q === 'string' && q.trim()) : typeof args.query === 'string' && args.query.trim() ? [args.query.trim()] : [];
                    const sources = [];
                    try {
                        for (const s of (JSON.parse(outText)?.searches || [])) for (const r of (s?.results || [])) if (r?.url) sources.push({ title: r.title || r.url, url: r.url, snippet: r.snippet || '' });
                    } catch {
                        for (const line of String(outText || '').split(/\r?\n/)) {
                            const m = /^\s*-\s*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)(?:\s*[—-]\s*(.*))?$/.exec(line);
                            if (m) sources.push({ title: m[1].trim(), url: m[2].trim(), snippet: (m[3] || '').trim() });
                        }
                    }
                    const card = node('div', 'step-web-card');
                    if (queries.length) { const qRow = node('div', 'step-web-queries'); for (const q of queries) qRow.append(node('span', 'step-web-query-chip', q)); card.append(qRow); }
                    if (sources.length) {
                        const list = node('div', 'step-web-list');
                        for (const item of sources) {
                            const row = node('div', 'step-web-item'), head = node('div', 'step-web-head'), a = node('a', 'step-web-link external-link', item.title);
                            a.href = item.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
                            let host = ''; try { host = new URL(item.url).hostname.replace(/^www\./, ''); } catch {}
                            head.append(a); if (host) head.append(node('span', 'step-web-host', host));
                            row.append(head); if (item.snippet) row.append(node('p', 'step-web-snippet', item.snippet));
                            list.append(row);
                        }
                        card.append(list);
                    } else card.append(node('p', 'muted step-web-empty', english ? 'No web results returned.' : '本次搜索未返回网页结果。'));
                    output.append(card);
                } else if(typeof result.output==='string') {
                    if(Object.keys(args).length)output.append(node('pre','timeline-raw',JSON.stringify(english?args:WeftUiCore.readableParameters(args),null,2)));
                    output.append(node('pre','timeline-raw step-output',formatStepOutput(result.output)));
                } else output.append(node('pre','timeline-raw',formatStepOutput(WeftUiCore.executionDetailText(raw,step.language))));
                if(Number.isSafeInteger(result.nextOutputOffset) && options.readOutput) {
                    const more=node('button','button quiet small',english?'Read more output':'继续读取输出');more.type='button';output.append(more);
                    let offset=result.nextOutputOffset;
                    more.onclick=async()=>{
                        if(more.disabled)return;more.disabled=true;
                        try {
                            const page=await options.readOutput(step.detailRef.seq,offset);
                            if(!more.isConnected || detail.stepModel.detailRef?.seq!==step.detailRef.seq)return;
                            const text=output.querySelector('.step-output');if(text.firstChild)text.firstChild.appendData(page.output);else text.textContent=page.output;
                            offset=page.nextOutputOffset;more.textContent=english?'Read more output':'继续读取输出';
                            if(offset===null)more.remove();
                        } catch {if(more.isConnected)more.textContent=english?'Retry reading output':'重试读取输出';}
                        finally{more.disabled=false;}
                    };
                } else if(truncated && result.output===undefined)output.append(node('p','muted',english?'[Content truncated]':'[内容已截断]'));
                for(const ref of body.querySelectorAll('.step-reference'))ref.remove();appendReferences(raw,body,options);
            };
            detail.loadDetail = async () => {
                const step=detail.stepModel,seq=String(step.detailRef?.seq ?? '');
                if(!detail.open || detail.dataset.loaded)return;
                if(!step.detailRef || !detail.stepOptions.readDetail) {
                    if (step.toolName === 'compaction') {
                        const state = WeftUiCore.executionState(step);
                        const inlineText = state === 'running'
                            ? (english ? 'Automatically compacting earlier conversation context to free window space. The current reply will resume right after compaction finishes.' : '正在自动压缩较早的对话上下文以释放窗口空间，完成后将继续执行当前回复。')
                            : state === 'failed'
                                ? (english ? 'Conversation context compaction did not complete.' : '对话上下文压缩未完成。')
                                : (english ? 'Completed historical conversation context compaction.' : '已完成历史对话上下文压缩。');
                        detail.rawText = inlineText;
                        detail.paintDetail('', false, { output: inlineText });
                        copy.hidden = false;
                        detail.dataset.loaded = 'inline';
                        return;
                    }
                    const inlineOut = step.output || step.preview || step.statusText || '';
                    const inlinePayload = {
                        ...(step.arguments && typeof step.arguments === 'object' && Object.keys(step.arguments).length ? { arguments: step.arguments }
                            : typeof step.arguments === 'string' && step.arguments.trim() ? { arguments: step.arguments }
                            : { summary: step.summary }),
                        ...(inlineOut ? { output: inlineOut } : {}),
                    };
                    const inlineRaw = JSON.stringify(inlinePayload, null, 2);
                    detail.rawText = inlineRaw;
                    detail.paintDetail(inlineRaw, false, { ...(inlineOut ? { output: String(inlineOut) } : {}) });
                    copy.hidden = false;
                    detail.dataset.loaded = 'inline';
                    return;
                }
                detail.dataset.loaded='loading';output.textContent=english?'Loading…':'正在读取…';
                try {
                    const data=await detail.stepOptions.readDetail(step.detailRef.seq);
                    if(!detail.isConnected || detail.dataset.detailSeq!==seq)return;
                    detail.detailMetadata = { ...(data.command ? {command:data.command} : {}), ...(data.description ? {description:data.description} : {}) };
                    detail.rawText=data.text;detail.paintDetail(data.text || '',data.truncated,data);copy.hidden=false;detail.dataset.loaded='true';
                    if (data.description && /^(shell|bash|pwsh|powershell|exec_command|run_command)$/.test(detail.stepModel.toolName))
                        detail.querySelector('.step-title').textContent = data.description;
                } catch {
                    if(detail.dataset.detailSeq!==seq)return;
                    output.textContent=english?'Could not load. Collapse and reopen to retry.':'暂时无法读取，收起后可重试。';delete detail.dataset.loaded;
                }
            };
            detail.addEventListener('toggle',()=>void detail.loadDetail());
        }
        const seq=String(step.detailRef?.seq ?? '');
        if(saved && detail.dataset.detailSeq!==seq) {
            detail.detailMetadata = null;
            detail.querySelector('.execution-step-body').prepend(detail.querySelector('.progress-detail-actions'));
            delete detail.dataset.loaded;detail.rawText='';detail.querySelector('.step-detail-content').replaceChildren();
            detail.querySelector('.progress-detail-actions > button').hidden=true;
        }
        detail.querySelector('.step-resources').hidden=!options.openStep;
        const state=WeftUiCore.executionState(step);
        detail.dataset.step=String(step.stepId);detail.dataset.state=state;detail.dataset.detailSeq=seq;detail.dataset.motion='unfold';
        const args={...WeftUiCore.toolArguments(step.arguments),...detail.detailMetadata},editor=step.toolName==='str_replace_editor',viewing=editor && args.command==='view';
        const command=/^(shell|bash|pwsh|powershell|exec_command|run_command)$/.test(step.toolName);
        const editing=/^(edit|edit_file|write|write_file|create_file|apply_patch)$/.test(step.toolName) || editor && ['create','str_replace','insert'].includes(args.command);
        const iconName=command?'terminal':editing?'edit':step.toolName==='compaction'?'collapse':step.toolName==='read_image'?'image':viewing || /read|file/.test(step.toolName)?'file':/search|grep|glob/.test(step.toolName)?'search':/web|browser|fetch/.test(step.toolName)?'web':'tool';
        const icon=detail.querySelector('.step-type-icon');
        if(icon.dataset.icon!==iconName){icon.replaceChildren(WeftIcons.create(iconName,16));icon.dataset.icon=iconName;}
        const status=detail.querySelector('.step-status');status.hidden=!command && !editing;
        const jobText=step.jobState && (english?{running:'Running in background',stopping:'Stopping background job',completed:'Background job completed',failed:'Background job failed',killed:'Background job stopped'}:{running:'后台运行中',stopping:'后台正在停止',completed:'后台已完成',failed:'后台执行失败',killed:'后台已停止'})[step.jobState];
        status.textContent=command || editing ? step.approvalStatus==='pending' ? english?'Awaiting approval':'等待批准' : jobText || (state==='failed' ? english?'Failed':'执行失败' : state==='pending' ? english?'Waiting':'等待执行' : state==='running' ? running ? english?command?'Running command':'Editing':command?'正在执行命令':'正在编辑' : english?'Unconfirmed':'结果未确认' : state==='cancelled' ? english?'Stopped':'已停止' : state==='rejected' ? english?'Declined':'已拒绝' : english?command?'Executed command':'Edited':command?'已执行命令':'已编辑') : '';
        const countsNode = detail.querySelector('.step-file-counts');
        if (countsNode) {
            countsNode.replaceChildren();
            const fc = step.fileChanges?.[0];
            if (editing && fc && typeof fc.added === 'number' && typeof fc.removed === 'number') {
                if (fc.added) countsNode.append(node('span', 'change-added', `+${fc.added}`));
                if (fc.removed) countsNode.append(node('span', 'change-removed', `-${fc.removed}`));
                countsNode.hidden = !countsNode.childNodes.length;
            } else {
                countsNode.hidden = true;
            }
        }
        const description=args.description;
        const path=args.file_path || args.filePath || args.path || step.fileChanges?.[0]?.path;
        const readingFile = viewing || /^(read|read_file|view|view_file|read_image)$/.test(step.toolName);
        const startLine = Number(args.start_line ?? args.StartLine ?? args.offset ?? args.view_range?.[0]);
        const endLine = Number(args.end_line ?? args.EndLine ?? args.view_range?.[1] ?? (Number.isFinite(startLine) && Number.isFinite(Number(args.limit)) ? startLine + Number(args.limit) - 1 : NaN));
        const lineSuffix = readingFile && Number.isFinite(startLine) && startLine > 0
            ? (Number.isFinite(endLine) && endLine >= startLine ? ` #L${startLine}-${endLine}` : ` #L${startLine}`)
            : '';
        const inferredFile = typeof path === 'string' && path
            ? path
            : (typeof step.summary === 'string' ? (step.summary.match(/([A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?=$|[\s:#,，。)])/)?.[1] || '') : '');
        const badgeMeta = !command && inferredFile ? globalThis.WeftIcons?.fileBadgeMeta?.(inferredFile) : null;
        const badgeSlot = detail.querySelector('.step-file-badge-slot');
        if (badgeSlot) {
            if (badgeMeta) {
                if (badgeSlot.dataset.ext !== badgeMeta.ext) {
                    const b = globalThis.WeftIcons.fileBadge(inferredFile);
                    badgeSlot.replaceChildren(b);
                    badgeSlot.dataset.ext = badgeMeta.ext;
                }
                badgeSlot.hidden = false;
            } else {
                badgeSlot.hidden = true;
                delete badgeSlot.dataset.ext;
                badgeSlot.replaceChildren();
            }
        }
        if (readingFile && typeof path === 'string' && !command && !editing) {
            status.hidden = false;
            status.textContent = state === 'running' ? (english ? 'Reading' : '正在读取') : (english ? 'Read' : '已读取');
        }
        const baseName = typeof path === 'string' && path ? path.split(/[\\/]/).at(-1) : '';
        const summary=typeof description==='string' && description.trim() ? description.trim().slice(0,180) : (readingFile && baseName) ? `${baseName}${lineSuffix}` : editing && baseName ? baseName : command ? step.summary?.replace(/^(?:运行命令|执行命令|Run command)[：:]\s*/i,'') : step.summary;
        const title=`${summary || (english?'Tool execution':'工具执行')}${command || editing || (readingFile && baseName)?'':step.statusText?` · ${step.statusText}`:state==='failed'?english?' · Encountered an issue':' · 遇到问题':state==='cancelled'?english?' · Stopped':' · 已停止':state==='running'?english?' · Running':' · 运行中':''}${step.approvalText && step.approvalStatus!=='pending'?` · ${step.approvalText}`:''}`;
        const titleNode=detail.querySelector('.step-title');if(titleNode.textContent!==title)titleNode.textContent=title;
        titleNode.title=title;
        const at=new Date(step.at),endMs=Date.parse(step.endAt),startMs=Date.parse(step.at);
        const ms=Number.isFinite(endMs)?endMs-startMs:(state==='running'&&Number.isFinite(startMs)?Math.max(0,Date.now()-startMs):NaN);
        const time=detail.querySelector('time');
        const recorded=Number.isFinite(at.getTime());
        const stamp=recorded?new Intl.DateTimeFormat(english?'en-GB':'zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(at):english?'Time unavailable':'时间未记录';
        const duration = step.startRecorded!==false&&Number.isFinite(ms)&&ms>=0
            ? (state==='running'
                ? `${Math.floor(ms/1000)} ${english?'s':'秒'}`
                : ms < 60000 ? `${Math.round(ms/100)/10} ${english?'s':'秒'}`
                : `${Math.floor(ms/60000)}${english?'m ':' 分 '}${Math.floor((ms%60000)/1000)}${english?'s':' 秒'}`)
            : '';
        time.textContent=duration || (recorded?new Intl.DateTimeFormat(english?'en-GB':'zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}).format(at):'');
        if(recorded)time.dateTime=at.toISOString();
        detail.querySelector('summary').title=[stamp,duration].filter(Boolean).join(' · ');
        detail.querySelector('summary').setAttribute('aria-description',[stamp,duration].filter(Boolean).join(' · '));
        // The common shell takes over measured transitions when available.
        if(globalThis.WeftMotion?.visibility)globalThis.WeftMotion.details(detail);
        if(detail.open)void detail.loadDetail();
        return detail;
    }
    function appendReferences(text, parent, options) {
        if (!options.openReference)
            return;
        for (const reference of globalThis.WeftUiCore.resourceReferences(text)) {
            const link = node('button', 'timeline-action step-reference', reference.value);
            link.type = 'button';
            link.addEventListener('click', () => options.openReference(reference.key, link));
            parent.append(link);
        }
    }
    globalThis.WeftTimelineCards = { ...globalThis.WeftTimelineCards, step: stepCard };
})();
