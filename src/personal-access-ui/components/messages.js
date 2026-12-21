/* Desktop messages component: paint data, bind controls, invoke shared actions. */
globalThis.WeftUiComponents.factories.messages = (core, ui) => {
    ui.messageActions = globalThis.WeftMessageActions?.create({ core,
        draft: () => ui.byId('message-text'), selectSession: async id => { await core.refreshSessions(); await core.selectSession(id); },
        notice: message => ui.toast(message), events: () => core.timelineEventsForContext(),
        sessionId: () => core.state.selectedSessionId,
        save: globalThis.weftmateDesktop?.exportConversation ? async blob => globalThis.weftmateDesktop.exportConversation({
            contentType: blob.type.startsWith('image/') ? 'image/png' : 'text/markdown',
            bytes: new Uint8Array(await blob.arrayBuffer()), ownerId: core.state.ownerId }) : undefined,
        title: () => core.state.sessions.find(row => row.sessionId === core.state.selectedSessionId)?.title });
    if (!ui.scopedChat) globalThis.WeftProblemFeedback = trigger => ui.messageActions.openFeedback(trigger);
    let clearLoadingTimer = null;
    function clearHistoryView(loading = false) {
        globalThis.WeftContent?.closeGallery(false);
        if (clearLoadingTimer !== null) { clearTimeout(clearLoadingTimer); clearLoadingTimer = null; }
        const list = ui.byId('transcript');
        globalThis.WeftTimeline?.placeDecisions(list,true);
        // Binding the first accepted session is a history read of the same
        // message. Preserve its user anchor and disclosure through that read.
        const pending=new Set(core.optimisticMessages().map(row=>core.rememberTurnRequest(row).key));
        for(const child of [...list.children]) {
            const key=child.dataset.messageKey;
            if(!pending.has(key?.startsWith('request:')?key:`request:${key}`) && !pending.has(key) && ![...pending].some(key=>child.dataset.timeline===`steps-${key}` || child.dataset.eventId===`progress:${key}`))child.remove();
        }
        if (loading) {
            list.setAttribute('aria-busy', 'true');
            ui.byId('chat-intro').hidden = true;
            if (!list.children.length) {
                clearLoadingTimer = setTimeout(() => {
                    clearLoadingTimer = null;
                    if (list.getAttribute('aria-busy') === 'true' && !list.children.length) {
                        const skel = WeftControls.skeleton({ tag: 'li', rows: 3 });
                        skel.classList.add('chat-history-loading');
                        list.append(skel);
                    }
                }, 150);
            }
        }
        else list.removeAttribute('aria-busy');
        historyNotice('');
        ui.renderTurnStatus?.();
    }
    let lastAnimatedConvKey = '';
    function finishHistoryLoading() {
        if (clearLoadingTimer !== null) { clearTimeout(clearLoadingTimer); clearLoadingTimer = null; }
        const list = ui.byId('transcript');
        const wasBusy = list.hasAttribute('aria-busy');
        if (wasBusy) {
            list.querySelector(':scope > .wm-skeleton')?.remove();
            list.removeAttribute('aria-busy');
        }
        const convKey = core.state.newConversation
            ? `draft:${core.state.newConversationId}`
            : core.state.activeChatSource === 'phone'
                ? `phone:${core.state.selectedPhoneConversationId}`
                : `${core.state.selectedChatId || core.state.selectedSessionId || ''}`;
        if (convKey && convKey !== lastAnimatedConvKey && !matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            lastAnimatedConvKey = convKey;
            if (list.animate && !document.hidden) {
                list.animate(
                    [{ opacity: 0, transform: 'translateY(7px)' }, { opacity: 1, transform: 'translateY(0)' }],
                    { duration: 210, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
                );
            }
        }
    }
    function historyNotice(message, kind = 'ordinary') {
        // Only read failures merge into connection state; preserve all other notices.
        ui.byId('timeline-status').dataset.noticeKind = kind;
        if (kind === 'read-failure' && core.connectionView?.().kind !== 'online') message = '';
        ui.byId('timeline-status').textContent = message;
        ui.byId('timeline-status').hidden = !message;
        if (message && kind === 'read-failure') {
            const retry = ui.element('button','button secondary small','重新读取');retry.type='button';
            retry.addEventListener('click',async()=>{retry.disabled=true;retry.textContent='正在读取…';try{await core.refreshHistory();}finally{if(retry.isConnected){retry.disabled=false;retry.textContent='重新读取';}}});
            ui.byId('timeline-status').append(retry);
            const report = ui.element('button', 'button secondary small', '反馈问题'); report.type = 'button';
            report.onclick = () => ui.messageActions.openFeedback(report); ui.byId('timeline-status').append(report);
        }
    }
    function beginOlderHistory() {
        ui.conversationScroll?.hold();
        ui.olderPosition = { top: ui.byId('chat-scroll').scrollTop, height: ui.byId('chat-scroll').scrollHeight };
    }
    function restoreOlderHistoryPosition() {
        const scroll = ui.byId('chat-scroll');
        scroll.scrollTop = ui.olderPosition.top + scroll.scrollHeight - ui.olderPosition.height;
    }
    function scrollToLatest() {
        ui.conversationScroll?.latest();
    }
    function followConversationBottom() { ui.conversationScroll?.follow(); }
    function mountConversationScroll() {
        const box = ui.byId('chat-scroll'), list = ui.byId('transcript');
        ui.conversationScroll = globalThis.WeftConversationScroll(box, list, ui.byId('jump-latest'));
        if (globalThis.ResizeObserver) new ResizeObserver(() => { ui.byId('jump-latest').style.bottom = `${ui.byId('message-form').parentElement.offsetHeight + 12}px`; }).observe(ui.byId('message-form').parentElement);
    }
    function openUserImage(items, idx, trigger) {
        const list = (Array.isArray(items) ? items : []).filter(it => it?.url);
        if (!list.length) return;
        const activeIdx = Math.max(0, Math.min(idx, list.length - 1));
        const active = list[activeIdx];
        if (!globalThis.WeftPhoneUnify?.isPhone?.() && typeof globalThis.WeftOpenImageInPanel === 'function') {
            globalThis.WeftOpenImageInPanel({
                url: active.url,
                name: active.name || '图片',
                gallery: list,
                index: activeIdx,
                trigger,
            });
        } else {
            globalThis.WeftContent?.openGallery?.(list, activeIdx, trigger);
        }
    }
    function renderOptimisticMessages() {
        const list = ui.byId('transcript');
        const rows = core.optimisticMessages();
        const processes=core.messageProcesses(core.timelineEventsForContext(),rows);
        for (const node of list.querySelectorAll('[data-optimistic]'))
            if (!rows.some(row => row.requestId === node.dataset.optimistic)) node.remove();
        for (const row of rows) {
            let node = [...list.children].find(node => node.dataset.optimistic === row.requestId);
            if (!node) { node = ui.element('li', 'message user'); node.dataset.optimistic = row.requestId; list.append(node); }
            const process=processes.find(process=>process.requestId===row.requestId);
            node.dataset.messageKey=process?.messageKey || row.requestId;
            if(process)node.dataset.seq=String(process.position);
            const signature = JSON.stringify([row.text, row.status, row.files, row.imagePreviews?.map(p => p.url)]);
            if (node.dataset.signature === signature) continue;
            node.dataset.signature = signature; node.classList.toggle('is-sending', row.status === 'sending');
            node.classList.toggle('send-failed', row.status === 'failed');
            node.replaceChildren();
            if (row.text) node.append(globalThis.WeftContent.create(row.text, 'message-text markdown-body'));
            else if (!row.imagePreviews?.length) node.append(globalThis.WeftContent.create((row.files || []).join(' · ') || '附件', 'message-text markdown-body'));
            if (row.imagePreviews?.length) {
                const gallery = ui.element('div', 'synced-image-gallery');
                for (const pic of row.imagePreviews) {
                    const btn = ui.element('button', 'synced-image');
                    btn.type = 'button'; btn.setAttribute('aria-label', `查看图片 ${pic.name}`);
                    const img = ui.element('img'); img.src = pic.url; img.alt = pic.name;
                    btn.append(img);
                    btn.addEventListener('click', () => openUserImage(row.imagePreviews, row.imagePreviews.indexOf(pic), btn));
                    gallery.append(btn);
                }
                node.classList.add('message-has-images');
                if (!row.text) node.classList.add('message-image-only');
                node.append(gallery);
            } else if (row.files?.length) node.append(ui.element('small', 'message-task-label', row.files.join(' · ')));
            if (row.status !== 'accepted') {
                const status = ui.element('small', 'message-task-label', row.status === 'undelivered' ? '未送达，草稿已保留' : ['failed','confirming'].includes(row.status) ? '发送结果待核对，草稿已保留' : '发送中');
                status.setAttribute('role', 'status'); node.append(status);
            }
            if (['failed','confirming','undelivered'].includes(row.status)) {
                const retry = ui.element('button', 'button quiet small', '重试发送'); retry.type = 'button';
                retry.addEventListener('click', () => core.retryOptimistic(row.requestId)); node.append(retry);
                const report = ui.element('button', 'button secondary small', '反馈问题'); report.type = 'button';
                report.onclick = () => ui.messageActions.openFeedback(report); node.append(report);
            }
        }
        for (const node of list.querySelectorAll('[data-optimistic]')) if (!node.dataset.motionSent) {node.dataset.motionSent='true';globalThis.WeftReplyMotion?.reveal(node,'send');}
        ui.byId('chat-intro').hidden = rows.length > 0 || list.children.length > 0;
        ui.renderTimeline();
    }
    function completeMessageBody(row, event, sessionId) {
        const body = row.querySelector('.message-text');
        const identity = core.state.identityGeneration, owner = core.state.ownerId, generation = core.state.historyGeneration;
        void core.completeMessageEvent(sessionId, event).then(full => {
            if (!body?.isConnected || identity !== core.state.identityGeneration || owner !== core.state.ownerId ||
                generation !== core.state.historyGeneration || row.dataset.seq !== String(event.seq)) return;
            WeftContent.update(body, full.data.text, { streaming: false });
            const actual = body.closest('.message');
            if (actual) { appendMessageFiles(actual, full.data.text); actual.querySelector('.truncated')?.remove(); }
        }).catch(() => {
            if (body?.isConnected && identity === core.state.identityGeneration && owner === core.state.ownerId && generation === core.state.historyGeneration)
                WeftContent.messageCompletionNotice(body.closest('.message') || row, core, event, sessionId, true);
        });
    }
    function paintHistoryMessages(events, targetList = null) {
        const list = targetList || ui.byId('transcript'), sessionId = events[0]?.sourceRef?.sessionId || core.state.selectedSessionId;
        if (!targetList) {
            const anchors=new Set([...core.state.historyEvents.values()].map(event=>String(event.data?.streamSeq ?? event.seq)));
            for(const row of [...list.children])if(row.dataset.liveMessage==='true'&&!anchors.has(row.dataset.streamSeq))row.remove();
        }
        if (!targetList && globalThis.WeftTimeline?.prepare) {
            const prepared=WeftTimeline.prepare(core.timelineEventsForContext(),core.state.personalization?.thinkingDisplay);
            const shown=new Set(prepared.filter(event=>event.type==='assistant.message').map(event=>String(event.data?.streamSeq ?? event.seq)));
            for(const row of list.querySelectorAll('.message.assistant')) if(!shown.has(row.dataset.streamSeq || row.dataset.seq)) row.remove();
            events=events.filter(event=>event.type!=='assistant.message' || shown.has(String(event.data?.streamSeq ?? event.seq)));
        }
        const incremental = list.children.length > 0 && !core.state.olderLoading;
        for (const event of events) {
            if (!['user.message', 'assistant.message'].includes(event.type))
                continue;
            const streamSeq = event.data?.streamSeq;
            const prior = Number.isSafeInteger(streamSeq) ? [...list.children].find(row => row.dataset.streamSeq === String(streamSeq)) : null;
            if (prior) {
                prior.dataset.seq = String(event.seq);
                prior.dataset.liveMessage = String(event.data.live===true);
                if (event.data.text && !prior.querySelector('.message-text')) prior.append(WeftContent.create('', 'message-text markdown-body'));
                if (event.data.truncated && !event.data.fullTextReadFailed && core.completeMessageEvent) completeMessageBody(prior, event, sessionId);
                else if (!event.data.truncated) {
                    const body = prior.querySelector('.message-text');
                    if (body) WeftContent.update(body, event.data.text, { streaming: event.data.streaming === true });
                }
                WeftContent.messageCompletionNotice(prior, core, event, sessionId);
                (globalThis.WeftTimeline?.thinking || globalThis.WeftModelThinking)?.(core,prior,event);
                if (!event.data.live) { ui.messageActions?.bind(prior,event,sessionId); ui.appendReplyMemory(prior,event); globalThis.WeftAssistantMedia?.attach(prior,event,core,ui); }
                continue;
            }
            const images = Array.isArray(event.data?.images) ? event.data.images : [];
            const files = event.type === 'user.message' && Array.isArray(event.data?.originalAttachments)
                ? event.data.originalAttachments.map(core.normalizedOriginalFile).filter(Boolean) : [];
            const originalImages = event.type === 'user.message' ? core.unpreviewedOriginalImages(event) : [];
            if (typeof event.data?.text !== 'string' && images.length === 0 && files.length === 0 && originalImages.length === 0)
                continue;
            const messageKey=core.messagePresentationKey(event);
            const priorUser=event.type==='user.message' && [...list.children].find(node=>node.classList.contains('user') &&
                (node.dataset.messageKey===messageKey || event.data?.receiptId && node.dataset.receiptId===event.data.receiptId));
            const row = priorUser || ui.element('li', `message ${event.type === 'user.message' ? 'user' : 'assistant'}`);
            if(priorUser){row.replaceChildren();delete row.dataset.optimistic;row.classList.remove('is-sending','send-failed');}
            row.dataset.messageKey=messageKey;
            row.tabIndex=0;row.setAttribute('role','group');row.setAttribute('aria-label',`${event.type==='user.message'?'我的消息':'助手消息'}：${Array.from(event.data?.text||'附件').slice(0,80).join('')}`);
            if (event.type === 'user.message' && core.receiptIdPattern.test(event.data?.receiptId || ''))
                row.dataset.receiptId = event.data.receiptId;
            row.dataset.seq = String(event.seq);
            if (Number.isSafeInteger(streamSeq)) row.dataset.streamSeq = String(streamSeq);
            if (event.data?.live) row.dataset.liveMessage = 'true';
            row.dataset.memorySession = event.sourceRef?.sessionId || sessionId;
            if (typeof event.data?.text === 'string' && event.data.text)
                row.append(window.WeftDesktop
                    ? window.WeftDesktop.markdown(event.data.text, 'message-text markdown-body',{streaming:event.data.streaming===true,pages:[...(core.conversationTasks?.entries?.values()||[])].flatMap(entry=>entry.payload?.sources||[])}) : ui.element('span', 'message-text', event.data.text));
            if (images.length) {
                const eventSessionId = event.sourceRef?.sessionId || event.sessionId || sessionId;
                const gallery = ui.element('div', 'synced-image-gallery');
                const previewScope = { ownerId: core.state.ownerId, identityGeneration: core.state.identityGeneration,
                    source: 'desktop', conversationId: eventSessionId };
                let unavailable = 0;
                for (const image of images) {
                    if (!core.sessionIdPattern.test(eventSessionId) || !/^sha256:[a-f0-9]{64}$/.test(image?.attachmentId) ||
                        !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image?.contentType) ||
                        !Number.isSafeInteger(image?.size) || image.size < 1 || image.size > 5 * 1024 * 1024 ||
                        image?.sessionId !== undefined && image.sessionId !== eventSessionId) {
                        unavailable++;
                        continue;
                    }
                    const name = typeof image.name === 'string' && image.name.trim() ? image.name.slice(0, 128) : '图片';
                    const url = core.historyImageUrl(eventSessionId, image.attachmentId);
                    const button = ui.element('button', 'synced-image');
                    button.type = 'button';
                    button.setAttribute('aria-label', `查看原图 ${name}`);
                    const thumb = ui.element('img');
                    thumb.src = url;
                    thumb.alt = '';
                    thumb.loading = 'lazy';
                    thumb.decoding = 'async';
                    button.append(thumb);
                    button.addEventListener('click', () => {
                        const sameOwner = previewScope.ownerId === core.state.ownerId && previewScope.identityGeneration === core.state.identityGeneration;
                        const inActiveChat = previewScope.conversationId === core.state.selectedSessionId || Boolean(core.state.selectedChatId);
                        if (!sameOwner || !inActiveChat) return;
                        const items = [...gallery.querySelectorAll('img')]
                            .filter(img => !img.hidden)
                            .map(img => ({ url: img.src, name: img.parentElement.getAttribute('aria-label')?.replace('查看原图 ', '') || '图片' }));
                        const activeIdx = Math.max(0, items.findIndex(item => item.url === thumb.src));
                        openUserImage(items, activeIdx, button);
                    });
                    thumb.addEventListener('error', () => { thumb.hidden = true; button.disabled = true; button.append(ui.element('span', 'image-unavailable', '图片加载失败')); });
                    gallery.append(button);
                }
                if (gallery.children.length) {
                    row.classList.add('message-has-images');
                    if (!event.data?.text)
                        row.classList.add('message-image-only');
                    row.append(gallery);
                }
                if (unavailable)
                    row.append(ui.element('small', 'truncated', `${unavailable} 张历史图片暂无法查看。`));
            }
            if (files.length)
                ui.appendOriginalFiles(row, event);
            if (originalImages.length)
                ui.appendUnpreviewedOriginalImages(row, originalImages);
            if (event.type === 'assistant.message') {
                const isInterim = event.data?.interim === true;
                row.classList.toggle('is-interim-reply', isInterim);
                if (event.data?.live && event.data.text) globalThis.WeftContent?.update(row.querySelector('.message-text'),event.data.text,{streaming:event.data.streaming===true});
                appendMessageFiles(row,event.data.text);
                (globalThis.WeftTimeline?.thinking || globalThis.WeftModelThinking)?.(core, row, event);
                if (!isInterim) { ui.appendReplyMemory(row, event); globalThis.WeftAssistantMedia?.attach(row, event, core, ui); }
                else row.querySelectorAll('.memory-remembered-pill, .reply-memory, .assistant-image-strip').forEach(node => node.remove());
            }
            const taskLabel = core.messageTaskLabel(event);
            if (event.type === 'user.message' && taskLabel) row.append(ui.element('small', 'message-task-label', taskLabel));
            if (event.data.truncated === true && !event.data.fullTextReadFailed)
                { const placeholder = ui.element('span', 'truncated'); placeholder.append(WeftControls.skeleton({rows:1,compact:true,tag:'span'})); row.append(placeholder); }
            const next = [...list.children].find(n => n!==row && Number(n.dataset.seq) > event.seq);
            if (next)
                list.insertBefore(row, next);
            else
                list.append(row);
            row.dataset.memorySession=event.sourceRef?.sessionId||sessionId;
            if(event.data.truncated && !event.data.fullTextReadFailed && core.completeMessageEvent) {
                completeMessageBody(row, event, sessionId);
            }
            WeftContent.messageCompletionNotice(row, core, event, sessionId);
            if (!event.data?.live && !targetList) ui.messageActions?.bind(row, event, event.sourceRef?.sessionId || sessionId);
            if (incremental && events.length <= 20 && event.type === 'assistant.message') {
                globalThis.WeftReplyMotion?.reveal(row.querySelector('.message-text'),'arrival');
                globalThis.WeftReplyMotion?.reveal(row.querySelector('.message-actions'),'arrival');
                globalThis.WeftMotion?.reveal(row.querySelector('.reply-memory'), '160ms');
            }
        }
        const lastAssistant=[...list.querySelectorAll('.message.assistant:not(.is-interim-reply)')].at(-1);
        for (const row of list.querySelectorAll('.message.assistant')) row.classList.toggle('is-last-assistant', row === lastAssistant);
        if (targetList) return;
        ui.renderTimeline();
        ui.renderTurnStatus();
        ui.renderConversationTasks();
        renderOptimisticMessages();
    }
    function appendMessageFiles(row) {
        if (row.classList.contains('user')) return;
        // Historical output attachments now live in the per-turn timeline summary.
        for (const file of row.querySelectorAll('.render-file-card[data-artifact]')) file.remove();
    }
    function appendOriginalFiles(row, event) {
        const files = (Array.isArray(event.data?.originalAttachments) ? event.data.originalAttachments : [])
            .map(core.normalizedOriginalFile).filter(Boolean);
        if (!files.length)
            return 0;
        const phone=globalThis.WeftPhoneUnify?.isPhone();
        const list = phone&&row.querySelector('.synced-image-gallery')||ui.element('div', 'synced-file-list');
        for (const file of files) {
            const link = ui.element('a', 'synced-file');
            link.href = core.syncAttachmentUrl(file.attachmentId);
            link.setAttribute('download', file.name);
            link.setAttribute('aria-label', `下载文件 ${file.name}`);
            if(phone){link.setAttribute('aria-label',`预览文件 ${file.name}`);link.setAttribute('role','button');link.addEventListener('keydown',event=>{if(event.key===' '){event.preventDefault();link.click();}});}
            link.append(ui.element('strong', '', file.name), ui.element('small', '', core.originalFileSize(file.size)), ui.element('span', '', '下载'));
            list.append(link);
        }
        row.append(list);
        return files.length;
    }
    function appendUnpreviewedOriginalImages(row, images) {
        if (!images.length)
            return 0;
        const list = ui.element('div', 'synced-image-original-list');
        for (const image of images) {
            const link = ui.element('a', 'synced-image-original');
            link.href = core.syncAttachmentUrl(image.attachmentId);
            link.setAttribute('download', image.name);
            link.setAttribute('aria-label', `下载图片原件，${core.originalFileSize(image.size)}`);
            link.append(ui.element('strong', '', '下载图片原件'), ui.element('small', '', core.originalFileSize(image.size)));
            list.append(link);
        }
        row.append(list);
        return images.length;
    }
    const EXPLICIT_REMEMBER_RE = /(?:记住|记下|别忘|不要忘|帮我记|写进记忆|存进记忆|remember\b|don'?t forget|keep in mind)/iu;
    const EXPLICIT_FORGET_RE = /(?:忘掉|别记|不要记|不再记|(?:删|清除).*记忆)/iu;
    function precedingUserTextFor(event) {
        const seq = Number(event?.sourceRef?.seq ?? event?.seq);
        const sessionId = event?.sourceRef?.sessionId || core.state.selectedSessionId;
        const pool = [];
        if (typeof core.state.historyEvents?.values === 'function') {
            for (const item of core.state.historyEvents.values()) pool.push(item);
        }
        if (typeof core.state.chatWindow?.events?.values === 'function') {
            for (const item of core.state.chatWindow.events.values()) pool.push(item);
        } else if (Array.isArray(core.state.chatWindow?.events)) {
            for (const item of core.state.chatWindow.events) pool.push(item);
        }
        let bestSeq = -Infinity;
        let bestText = '';
        for (const item of pool) {
            if (item?.type !== 'user.message') continue;
            const itemSession = item.sourceRef?.sessionId || core.state.selectedSessionId;
            if (sessionId && itemSession && itemSession !== sessionId) continue;
            const itemSeq = Number(item.sourceRef?.seq ?? item.seq);
            if (Number.isFinite(seq) && Number.isFinite(itemSeq) && itemSeq >= seq) continue;
            if (itemSeq > bestSeq && typeof item.data?.text === 'string') {
                bestSeq = itemSeq;
                bestText = item.data.text;
            }
        }
        return bestText;
    }
    function appendReplyMemory(row, event) {
        if (!row || !event || event.type !== 'assistant.message' || event.data?.live || event.data?.streaming === true) return;
        const sessionId = event.sourceRef?.sessionId || core.state.selectedSessionId;
        const session = core.state.sessions?.find(item => item.sessionId === sessionId);
        if (session?.temporary || session?.memoryMode === 'off' || core.memory?.status?.state === 'disabled') {
            row.querySelector('.memory-remembered-pill')?.remove();
            return;
        }
        const userText = precedingUserTextFor(event);
        const explicit = Boolean(userText && EXPLICIT_REMEMBER_RE.test(userText) && !EXPLICIT_FORGET_RE.test(userText));
        const existing = row.querySelector('.memory-remembered-pill');
        if (!explicit) { existing?.remove(); return; }
        if (existing) return;
        const pill = ui.element('div', 'memory-remembered-pill');
        pill.setAttribute('role', 'status');
        if (globalThis.WeftIcons) pill.append(WeftIcons.create('memory', 13));
        pill.append(ui.element('span', '', '已记下，将整理进记忆'));
        const link = ui.element('button', '', '查看记忆');
        link.type = 'button';
        link.addEventListener('click', () => { void core.openMemory?.(); });
        pill.append(link);
        const actions = row.querySelector('.message-actions');
        if (actions) actions.before(pill);
        else row.append(pill);
    }

    function renderTurnStatus() {
        const value = core.turnStatusViewModel();
        if (!value)
            return;
        const list=ui.byId('transcript');const lastUser=[...list.querySelectorAll('.message.user')].at(-1);const lastAssistant=[...list.querySelectorAll('.message.assistant')].at(-1);
        const live=lastAssistant && (!lastUser || Number(lastAssistant.dataset.seq)>Number(lastUser.dataset.seq)) ? lastAssistant.querySelector('.message-text') : null;
        for(const body of list.querySelectorAll('.reply-streaming')) if(body!==live || !value.isRunning)globalThis.WeftReplyMotion?.indicator(body,false);
        if(live)globalThis.WeftReplyMotion?.indicator(live,value.isRunning);
        const status = ui.byId('timeline-status');
        status.hidden = value.isRunning || !value.message;
        status.textContent = value.isRunning ? '' : value.message;
        if (value.isRunning) {
            const waiting = ui.byId('transcript').querySelector('.inline-waiting .inline-progress-text');
            if (waiting) {const label=core.processingStageLabel(core.state.sessions.find(row => row.sessionId === core.state.selectedSessionId)?.processing);if(globalThis.WeftReplyMotion)WeftReplyMotion.status(waiting,label,true);else waiting.textContent=label;}
        }
    }
    function renderOlderControl() {
        const button = ui.byId('load-older');
        button.hidden = core.state.newConversation || !core.conversationTaskContext().sessionId || !core.state.hasOlder || !Number.isSafeInteger(core.state.nextBeforeSeq);
        button.disabled = core.state.olderLoading;
        button.setAttribute('aria-label','加载更早内容'); button.replaceChildren(...(core.state.olderLoading ? [WeftControls.skeleton({rows:1,compact:true,tag:'span'})] : [document.createTextNode('加载更早内容')]));
    }
    return { followConversationBottom, mountConversationScroll, renderOptimisticMessages, finishHistoryLoading, clearHistoryView, historyNotice, beginOlderHistory, restoreOlderHistoryPosition, scrollToLatest, paintHistoryMessages, appendOriginalFiles, appendUnpreviewedOriginalImages, appendReplyMemory, renderTurnStatus, renderOlderControl };
};
