/* Inline image thumbnail strip for assistant replies; clicks open in the right-hand preview panel. */
(() => {
    'use strict';
    const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
    const BACKTICK_PATH_RE = /`([^`\r\n]{3,260}\.(?:png|jpe?g|webp|gif|bmp))`/gi;
    const MD_LINK_PATH_RE = /\]\(([^)\r\n]{3,260}\.(?:png|jpe?g|webp|gif|bmp))\)/gi;

    function normKey(rawPath) {
        const clean = String(rawPath || '').trim().replace(/^file:\/\/\/?/i, '').replace(/\\/g, '/').toLowerCase();
        return clean.split('/').at(-1) || clean;
    }

    function fileNameOf(rawPath) {
        return String(rawPath || '').trim().replace(/^file:\/\/\/?/i, '').split(/[\\/]/).filter(Boolean).at(-1) || '图片';
    }

    function collectSessionPool(core, sessionId) {
        const seen = new Map();
        const add = ev => {
            if (!ev || typeof ev !== 'object') return;
            const sid = ev.sourceRef?.sessionId || ev.sessionId || '';
            if (sessionId && sid && sid !== sessionId) return;
            const seq = Number(ev.sourceRef?.seq ?? ev.seq);
            const key = Number.isFinite(seq) ? `${sid}:${seq}:${ev.type}` : `${sid}:${ev.eventId || Math.random()}`;
            if (!seen.has(key)) seen.set(key, ev);
        };
        try {
            const timeline = core.timelineEventsForContext?.();
            if (Array.isArray(timeline)) timeline.forEach(add);
        } catch {}
        if (typeof core.state?.historyEvents?.values === 'function') {
            for (const ev of core.state.historyEvents.values()) add(ev);
        }
        const cw = core.state?.chatWindow?.events;
        if (typeof cw?.values === 'function') {
            for (const ev of cw.values()) add(ev);
        } else if (Array.isArray(cw)) {
            cw.forEach(add);
        }
        return [...seen.values()].sort((a, b) => Number(a.sourceRef?.seq ?? a.seq ?? 0) - Number(b.sourceRef?.seq ?? b.seq ?? 0));
    }

    function turnTail(taskId) {
        const s = String(taskId || '').trim();
        if (!s) return '';
        return s.includes(':') ? s.split(':').at(-1) : s;
    }

    function extractTurnImages(event, core) {
        const sessionId = event?.sourceRef?.sessionId || event?.sessionId || core.state?.selectedSessionId || '';
        if (!sessionId) return [];
        const msgSeq = Number(event?.sourceRef?.seq ?? event?.seq);
        const msgTurn = turnTail(event?.data?.taskId || event?.data?.turnTaskId);
        const pool = collectSessionPool(core, sessionId);

        let prevUserSeq = -Infinity;
        if (Number.isFinite(msgSeq)) {
            for (const item of pool) {
                const s = Number(item.sourceRef?.seq ?? item.seq);
                if (item.type === 'user.message' && Number.isFinite(s) && s < msgSeq && s > prevUserSeq) {
                    prevUserSeq = s;
                }
            }
        }

        const items = [];
        const byKey = new Map();
        const pushUnique = entry => {
            if (!entry?.url || items.length >= 8) return;
            const key = normKey(entry.path || entry.name || entry.url);
            if (!key || byKey.has(key)) return;
            byKey.set(key, entry);
            items.push(entry);
        };

        // 1. Images observed in this turn's completed steps (e.g., read_image / generated images)
        for (const ev of pool) {
            if (ev.type !== 'step.completed') continue;
            const seq = Number(ev.sourceRef?.seq ?? ev.seq);
            const evTurn = turnTail(ev.data?.taskId || ev.data?.turnTaskId);
            const sameTurn = (msgTurn && evTurn && msgTurn === evTurn)
                || (Number.isFinite(msgSeq) && Number.isFinite(seq) && seq > prevUserSeq && seq < msgSeq);
            if (!sameTurn) continue;
            const d = ev.data || {};
            const fp = String(d.imagePath || d.filePath || d.arguments?.path || d.arguments?.file_path || '').trim();
            const isImg = d.hasImage === true || d.toolName === 'read_image' || (fp && IMAGE_EXT_RE.test(fp));
            if (!isImg || !Number.isSafeInteger(seq)) continue;
            const url = typeof core.stepImageUrl === 'function'
                ? core.stepImageUrl(sessionId, seq)
                : (core.accessBase ? `${core.accessBase}/sessions/${encodeURIComponent(sessionId)}/events/${seq}/image` : '');
            if (!url) continue;
            pushUnique({
                url,
                name: fileNameOf(fp),
                path: fp,
                stepRef: { sessionId, seq },
            });
        }

        // 2. Local image paths explicitly referenced in the assistant's Markdown reply
        const text = String(event?.data?.text || '');
        if (text && core.accessBase) {
            const matches = [];
            for (const re of [BACKTICK_PATH_RE, MD_LINK_PATH_RE]) {
                re.lastIndex = 0;
                let m;
                while ((m = re.exec(text)) !== null) {
                    const raw = String(m[1] || '').trim();
                    if (!raw || /^(?:https?:|data:|javascript:)/i.test(raw)) continue;
                    matches.push(raw);
                }
            }
            for (const raw of matches) {
                if (byKey.has(normKey(raw))) continue;
                const url = `${core.accessBase}/sessions/${encodeURIComponent(sessionId)}/local-file?path=${encodeURIComponent(raw)}&raw=1`;
                pushUnique({
                    url,
                    name: fileNameOf(raw),
                    path: raw,
                    stepRef: null,
                });
            }
        }

        return items;
    }

    function attach(row, event, core, ui) {
        if (!row || !event || event.type !== 'assistant.message') return;
        if (event.data?.live === true || event.data?.streaming === true || event.data?.interim === true) return;
        const images = extractTurnImages(event, core);
        const existing = row.querySelector(':scope > .assistant-image-strip');
        if (!images.length) {
            existing?.remove();
            return;
        }
        const sig = JSON.stringify(images.map(i => [i.url, i.name]));
        if (existing && existing.dataset.mediaSig === sig) return;

        const strip = ui.element('div', 'assistant-image-strip');
        strip.dataset.mediaSig = sig;
        strip.setAttribute('role', 'group');
        strip.setAttribute('aria-label', `回复附带图片（${images.length} 张）`);

        images.forEach((item, idx) => {
            const card = ui.element('button', 'assistant-image-card');
            card.type = 'button';
            card.title = `${item.path || item.name} · 点击在右侧面板查看大图`;
            card.setAttribute('aria-label', `在右侧面板查看 ${item.name}`);

            const frame = ui.element('div', 'assistant-image-frame');
            const img = ui.element('img', 'assistant-image-thumb');
            img.src = item.url;
            img.alt = item.name;
            img.loading = 'lazy';
            img.decoding = 'async';

            const hint = ui.element('span', 'assistant-image-open-hint', '右栏查看');
            frame.append(img, hint);

            const caption = ui.element('div', 'assistant-image-caption');
            const badge = globalThis.WeftIcons?.fileBadge?.(item.name);
            if (badge) caption.append(badge);
            const nameEl = ui.element('span', 'assistant-image-name', item.name);
            const dimEl = ui.element('small', 'assistant-image-dim');
            caption.append(nameEl, dimEl);

            img.addEventListener('load', () => {
                if (img.naturalWidth && img.naturalHeight) {
                    dimEl.textContent = `${img.naturalWidth}×${img.naturalHeight}`;
                }
            });
            img.addEventListener('error', () => {
                card.remove();
                if (!strip.children.length) strip.remove();
            });

            card.append(frame, caption);
            card.addEventListener('click', () => {
                const liveItems = images.filter(entry =>
                    [...strip.querySelectorAll('.assistant-image-thumb')].some(el => el.src === entry.url || el.getAttribute('src') === entry.url)
                );
                const gallery = liveItems.length ? liveItems : images;
                const activeIdx = Math.max(0, gallery.findIndex(x => x.url === item.url));
                if (typeof globalThis.WeftOpenImageInPanel === 'function') {
                    globalThis.WeftOpenImageInPanel({
                        url: item.url,
                        name: item.name,
                        path: item.path,
                        stepRef: item.stepRef,
                        gallery,
                        index: activeIdx,
                        trigger: card,
                    });
                } else {
                    globalThis.WeftContent?.openGallery?.(gallery.map(x => ({ url: x.url, name: x.name })), activeIdx, card);
                }
            });
            strip.append(card);
        });

        if (existing) existing.replaceWith(strip);
        else {
            const anchor = row.querySelector(':scope > .memory-remembered-pill, :scope > .message-actions');
            if (anchor) anchor.before(strip);
            else row.append(strip);
        }
    }

    globalThis.WeftAssistantMedia = { attach };
})();
