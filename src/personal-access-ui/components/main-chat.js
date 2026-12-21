/* Conversation timelines: measured rows, stable anchors, two-screen overscan. */
globalThis.WeftUiComponents.factories.mainChat = (core, ui) => {
    const original = Object.fromEntries(['clearHistoryView', 'paintHistoryMessages', 'renderSessions', 'paintSelectedSession', 'renderOlderControl', 'renderOptimisticMessages', 'renderConversationTasks', 'renderTurnStatus', 'beginOlderHistory', 'restoreOlderHistoryPosition', 'scrollToLatest', 'renderTimeline'].map(key => [key, ui[key]]));
    const heights = new Map(), expanded = new Map(), mounted = new Map();
    let rows = [], offsets = [], frame = null, observer, tools, searchPanel, origin, top, bottom, generation = 0, fixedNavigation;
    const box = () => ui.byId('chat-scroll'), list = () => ui.byId('transcript');
    const listStart = () => list().getBoundingClientRect().top - box().getBoundingClientRect().top + box().scrollTop;
    const fixedTitle = () => document.body.classList.contains('devices-open') ? '设备' : document.body.classList.contains('health-open') ? '健康' : document.body.classList.contains('help-open') ? document.querySelector('.help-surface')?.dataset.title || '帮助与小技巧' : document.body.classList.contains('library-open') ? '成果库' : document.body.classList.contains('goals-open') ? '目标' : document.body.classList.contains('activity-open') ? '动态' : 'M-Weft';
    const logical = () => core.inLogicalTimeline?.() === true;
    const main = () => logical() || !ui.mobile && core.state.activeChatSource === 'desktop' && (!!core.state.selectedSessionId || core.state.newConversation);
    const historyState = () => logical() ? core.state.chatWindow : core.state;
    const detailKey = detail => detail.dataset.step ? `step:${detail.dataset.step}` : (detail.dataset.stepGroup ? `steps:${detail.dataset.stepGroup}` : detail.closest('[data-inline-decision]') ? `decision:${detail.closest('[data-inline-decision]').id}:${detail.className}` : detail.classList.contains('file-changes-disclosure') ? 'file-changes' : detail.classList.contains('question-record-disclosure') ? 'question-record' : detail.classList.contains('model-thinking') ? 'thinking' : 'process');
    const detailState = detail => ({ key: detailKey(detail), open: detail.open, active: detail.dataset.active, wasThinkingOnly: detail.dataset.wasThinkingOnly || '', terminal: detail.dataset.terminal, thinkingDisplay: detail.dataset.thinkingDisplay, userToggled: detail.dataset.userToggled || '' });
    const timelineChat = () => logical() ? core.currentTimelineChat() : core.state.sessions.find(row => row.sessionId === core.state.selectedSessionId) || { activeSessionId: core.state.selectedSessionId };
    const currentProcessing = () => {
        const chat = timelineChat();
        const sid = chat.activeSessionId || core.state.selectedSessionId;
        const liveSession = sid ? core.state.sessions?.find(row => row.sessionId === sid) : null;
        return liveSession?.processing || chat.processing || null;
    };
    const currentThinkingOff = () => {
        const view = core.thinkingView?.();
        return Boolean(view && view.supported && view.effort === 'off');
    };
    let renderFrame = null, projectionSource = [], projectionConfig = '', ready = false, disposed = false;
    let loadingSkeletonTimer = null, loadingSkeletonKey = null, pendingConversationRevealKey = null;
    function cancelLoadingSkeleton() {
        if (loadingSkeletonTimer !== null) { clearTimeout(loadingSkeletonTimer); loadingSkeletonTimer = null; }
        loadingSkeletonKey = null;
    }
    function animateConversationEntrance(container) {
        if (!container?.isConnected || !container.animate) return;
        const reduced = globalThis.WeftReplyMotion?.reduced ?? globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        const paused = globalThis.WeftReplyMotion?.paused ?? document.hidden;
        if (reduced || paused) return;
        container.animate(
            [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
            { duration: 200, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'none' }
        );
    }
    function scheduleRender() {
        if (disposed || renderFrame !== null) return;
        renderFrame = requestAnimationFrame(() => { renderFrame = null; renderMainChat(); });
    }
    // Retain geometry and disclosure state, never message content. History is
    // read again so corrected/deleted messages cannot return from a view cache.
    const positions = new Map();
    let viewKey = null, viewIdentity = null, restoring = null, selectionCapture = null;
    function rememberView() {
        if (!viewKey || !mounted.size) return;
        for (const [key, row] of mounted) expanded.set(key, [...row.querySelectorAll('details')].map(detailState));
        positions.delete(viewKey);
        positions.set(viewKey, { pinned: restoring?.pinned ?? ui.conversationScroll?.pinned,
            anchor: restoring?.anchor || rememberAnchor(), heights: new Map(heights), expanded: new Map(expanded) });
        if (positions.size > 8) positions.delete(positions.keys().next().value);
    }
    function prepareView() {
        const identity = `${core.state.ownerId}:${core.state.identityGeneration}`;
        if (viewIdentity !== identity) { positions.clear(); viewKey = null; restoring = null; viewIdentity = identity; }
        const key = logical() ? core.state.selectedChatId : core.state.selectedSessionId;
        if (key === viewKey) return;
        viewKey = key; restoring = positions.get(key) || null;
        pendingConversationRevealKey = key || null;
        if (restoring) {
            for (const [key, height] of restoring.heights) heights.set(key, height);
            for (const [key, state] of restoring.expanded) expanded.set(key, state);
            if (!restoring.pinned) ui.conversationScroll?.hold();
        }
    }
    for (const name of ['selectSession', 'selectLogicalSession', 'selectPhoneConversation', 'startNewConversation', 'startNewWork']) {
        const action = core[name]; if (!action) continue;
        core[name] = function (...args) {
            if (!selectionCapture || selectionCapture.key !== viewKey) rememberView();
            const capture = { key: viewKey }; selectionCapture = capture;
            const done = () => { if (selectionCapture === capture) selectionCapture = null; };
            try { const result = action.apply(this, args); return Promise.resolve(result).then(value => { if (name.startsWith('startNew')) globalThis.WeftMotion?.content(box(), Symbol()); return value; }).finally(done); }
            catch (error) { done(); throw error; }
        };
    }
    for (const name of ['sendDraft']) {
        const action = core[name]; if (!action) continue;
        core[name] = function (...args) { if (main()) restoring = null; return action.apply(this,args); };
    }
    const button = (text, name, action, className = 'button quiet small') => {
        const node = ui.element('button', className, text); node.type = 'button'; node.setAttribute('aria-label', name || text);
        node.addEventListener('click', () => Promise.resolve(action()).catch(error => ui.toast(core.failureMessage(error)))); return node;
    };
    const iconButton = (icon, name, action) => { const node = button('', name, action, 'chat-icon-button'); node.title = name; node.append(WeftIcons.create(icon, 16)); return node; };
    function bindMessage(row, event) {
        if (ui.bindMainMessage) return ui.bindMainMessage(row, event);
        if (!logical() && event.sourceRef) return ui.messageActions?.bind(row,
            {...event, seq:event.sourceRef.seq, sourceRef:undefined}, event.sourceRef.sessionId);
        return ui.messageActions?.bind(row, event);
    }
    function rememberAnchor() {
        const viewport = box().getBoundingClientRect();
        const visible = [...mounted.values()].filter(row => row.getBoundingClientRect().bottom > viewport.top && row.getBoundingClientRect().top < viewport.bottom)
            .sort((a,b)=>a.getBoundingClientRect().top-b.getBoundingClientRect().top)[0];
        if (visible) return {key:visible.dataset.eventId,offset:viewport.top-visible.getBoundingClientRect().top};
        const top = box().scrollTop - listStart();
        const index = Math.max(0, offsets.findIndex((offset, i) => offset + (heights.get(rows[i]?.key) ?? rows[i]?.estimate ?? 90) > top));
        return rows[index] ? { key: rows[index].key, offset: top - offsets[index] } : null;
    }
    function restoreAnchor(saved) {
        if (!saved) return;
        const mountedRow = mounted.get(saved.key);
        if (mountedRow?.isConnected) {
            const delta = mountedRow.getBoundingClientRect().top - box().getBoundingClientRect().top + saved.offset;
            if (Math.abs(delta) > .5) box().scrollTop += delta;
            return;
        }
        const index = rows.findIndex(row => row.key === saved.key);
        if (index >= 0) box().scrollTop = listStart() + offsets[index] + saved.offset;
    }
    function measureOffsets() { let total = 0; offsets = rows.map(row => { const offset = total; total += heights.get(row.key) ?? row.estimate; return offset; }); return total; }
    function rememberRow(row) {
        if(row.querySelector('[data-inline-decision="true"]'))globalThis.WeftTimeline?.placeDecisions(list(),true);
        expanded.set(row.dataset.eventId, [...row.querySelectorAll('details')].map(detailState));
        observer?.unobserve(row); mounted.delete(row.dataset.eventId); row.remove();
    }
    function renderVisible() {
        if (!main() || !top || top.parentNode !== list()) return;
        if (restoring && !restoring.pinned) ui.conversationScroll?.hold();
        const total = measureOffsets(), scroll = box().scrollTop - listStart(), viewport = box().clientHeight;
        const from = Math.max(0, scroll - viewport), to = scroll + viewport * 2;
        let first = offsets.findIndex((offset, i) => offset + (heights.get(rows[i].key) ?? rows[i].estimate) >= from);
        if (first < 0) first = Math.max(0, rows.length - 1);
        let end = first; while (end < rows.length && offsets[end] < to) end++;
        const visible = rows.slice(first, end), keys = new Set(visible.map(row => row.key));
        // A keyboard-focused row stays mounted until focus moves, positioned on its
        // own side of the spacers so an off-screen focused row never teleports past
        // the bottom spacer (or above the top spacer).
        const focused = document.activeElement?.closest?.('[data-event-id]');
        const focusedIndex = focused && list().contains(focused) ? rows.findIndex(row => row.key === focused.dataset.eventId) : -1;
        const focusedKey = focusedIndex >= 0 ? rows[focusedIndex].key : null;
        if (focusedKey) keys.add(focusedKey);
        for (const [key, node] of mounted) if (!keys.has(key)) rememberRow(node);
        const focusedRow = focusedKey ? mounted.get(focusedKey) : null;
        const focusedAbove = focusedRow && focusedIndex < first ? focusedRow : null;
        const focusedBelow = focusedRow && focusedIndex >= end ? focusedRow : null;
        const focusedHeight = focusedKey ? (heights.get(focusedKey) ?? rows[focusedIndex].estimate ?? 0) : 0;
        top.style.height = `${Math.max(0, (offsets[first] || 0) - (focusedAbove ? focusedHeight : 0))}px`;
        bottom.style.height = `${Math.max(0, total - (offsets[end] ?? total) - (focusedBelow ? focusedHeight : 0))}px`;
        for (const spec of visible) {
            let row = mounted.get(spec.key);
            if (!row) { row = buildRow(spec); row.dataset.eventId = spec.key; row.tabIndex = -1; mounted.set(spec.key, row); observer?.observe(row); }
            const queueBusy = spec.kind==='progress' && spec.process?.queuedBehind ? core.isQueuedTaskBusy?.(spec.process.queueTaskId || spec.process.receiptId || spec.process.requestId) === true : false;
            const pendingState = spec.kind==='progress' ? [spec.process?.submission,queueBusy,[...core.conversationQuestions.entries.values()].map(entry=>[entry.row.questionRpcId,entry.row.status,entry.row.answer]),[...core.conversationApprovals.entries.values()].map(entry=>[entry.row.approvalId,entry.row.status,entry.row.outcome])] : null;
            const runningHint = spec.kind === 'message' && spec.event?.type === 'assistant.message' && !Number.isSafeInteger(spec.event?.data?.streamSeq) ? Boolean(timelineChat()?.running) : null;
            const signature = JSON.stringify([spec.events || spec.event || spec.date || spec.text, spec.collapsed, spec.waiting, spec.processing || null, spec.thinkingOff === true, core.state.chatWindow.search.query,pendingState,spec.process?.interimSegment,spec.process?.turnStartAt,spec.process?.queuedBehind,runningHint]);
            if (row.dataset.chatSignature !== signature) { updateRow(row, spec); row.dataset.chatSignature = signature; }
            if (globalThis.WeftTimeline?.isFinalReply && spec.kind === 'message' && spec.event.type === 'assistant.message' && !spec.event.data?.live)
                bindMessage(row,spec.event);
            row.classList.toggle('is-last-assistant', !historyState().hasNewer && spec.event?.type === 'assistant.message' && !spec.event.data?.interim && spec.key === rows.findLast(item => item.event?.type === 'assistant.message' && !item.event.data?.interim)?.key);
        }
        // Move only rows out of order; never detach the focused control on a stream update.
        const desired = [
            ...(focusedAbove ? [focusedAbove] : []),
            top,
            ...visible.map(spec => mounted.get(spec.key)),
            bottom,
            ...(focusedBelow ? [focusedBelow] : []),
        ];
        const anchorIndex = focusedRow && focusedRow.parentNode === list() ? desired.indexOf(focusedRow) : -1;
        if (anchorIndex >= 0) {
            let next = focusedRow;
            for (let i = anchorIndex - 1; i >= 0; i--) {
                if (desired[i].nextSibling !== next) next.before(desired[i]);
                next = desired[i];
            }
            let prev = focusedRow;
            for (let i = anchorIndex + 1; i < desired.length; i++) {
                if (prev.nextSibling !== desired[i]) prev.after(desired[i]);
                prev = desired[i];
            }
        } else if (desired.length) {
            if (list().firstChild !== desired[0]) list().prepend(desired[0]);
            let prev = desired[0];
            for (let i = 1; i < desired.length; i++) {
                if (prev.nextSibling !== desired[i]) prev.after(desired[i]);
                prev = desired[i];
            }
        }
        const desiredSet = new Set(desired);
        for (const child of [...list().children]) {
            if (!desiredSet.has(child) && !child.dataset?.commandReview) child.remove();
        }
        for (const spec of visible) {
            const row = mounted.get(spec.key);
            const entrance=row.dataset.motionSent;
            if(entrance==='pending'||entrance==='pending-first'){row.dataset.motionSent='true';globalThis.WeftReplyMotion?.reveal(row,entrance==='pending-first'?'status':'send');}
        }
        globalThis.WeftTimeline?.placeDecisions(list());
        if (restoring && !restoring.pinned) restoreAnchor(restoring.anchor);
        ui.conversationScroll?.follow();
    }
    function buildRow() { return ui.element('li', 'main-chat-row'); }
    function highlight(row) {
        const query = core.state.chatWindow.search.query.trim(); if (!query) return;
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT), nodes = []; while (walker.nextNode()) nodes.push(walker.currentNode);
        for (const text of nodes) {
            if (text.parentElement.closest('button:not(.side-result-link), mark, script, style')) continue;
            let start = 0, at, lower = text.data.toLocaleLowerCase(), target = query.toLocaleLowerCase(), fragment = document.createDocumentFragment();
            while ((at = lower.indexOf(target, start)) >= 0) { fragment.append(document.createTextNode(text.data.slice(start, at)), ui.element('mark', '', text.data.slice(at, at + query.length))); start = at + query.length; }
            if (start) { fragment.append(document.createTextNode(text.data.slice(start))); text.replaceWith(fragment); }
        }
    }
    function updateRow(row, spec) {
        const focus = row.contains(document.activeElement), focusName = document.activeElement?.getAttribute('aria-label'), saved = [...row.querySelectorAll('details')].map(detailState);
        if (saved.length) expanded.set(spec.key, saved);
        row.className = 'main-chat-row';
        if (spec.kind === 'day') {
            row.classList.add('chat-day'); row.replaceChildren();
            const action = button(`${spec.label}${spec.collapsed ? ` · ${spec.count} 条` : ''}`, `${spec.label}${spec.collapsed ? ` · ${spec.count} 条，展开` : '，收起'}`, () => {
                const state = core.state.chatWindow;
                if (spec.collapsed) { state.expanded.add(spec.date); state.collapsed.delete(spec.date); }
                else { state.expanded.delete(spec.date); state.collapsed.add(spec.date); }
                renderMainChat();globalThis.WeftMotion?.content(list(),`${spec.date}:${!spec.collapsed}`);
            }, 'chat-day-toggle'); action.setAttribute('aria-expanded', String(!spec.collapsed)); row.append(action);
        } else if (spec.kind === 'message') {
            // Acceptance adds actions and metadata to the existing sent bubble.
            // Keep its text and geometry through the optimistic/history handoff.
            if (spec.event.type === 'user.message' && row.querySelector('.message-user-bubble') && row.dataset.userText === spec.event.data.text &&
                !spec.event.data.images?.length && !spec.event.data.originalAttachments?.length) {
                row.classList.add('message','user');
                row.querySelector('.message-actions')?.remove();
                row.querySelector(':scope > button')?.remove();
                row.dataset.seq = String(spec.event.sourceRef?.seq ?? spec.event.seq);
                row.dataset.messageKey = core.messagePresentationKey(spec.event);
                row.dataset.messageType = spec.event.type;
                row.dataset.memorySession = spec.event.sourceRef?.sessionId || '';
                bindMessage(row, spec.event); highlight(row); return;
            }
            if (spec.event.type==='assistant.message' && row.dataset.messageType==='assistant.message' && row.dataset.streamSearch===core.state.chatWindow.search.query && (row.querySelector('.message-text,.markdown,.model-thinking') || !spec.event.data?.images?.length)) {
                const isInterim = spec.event.data?.interim === true;
                row.classList.add('message','assistant');
                row.classList.toggle('is-interim-reply', isInterim);
                row.setAttribute('aria-label',`助手消息：${Array.from(spec.event.data.text).slice(0,80).join('')}`);
                row.dataset.seq = String(spec.event.sourceRef?.seq ?? spec.event.seq);
                if (spec.event.data.text && !row.querySelector('.message-text,.markdown')) row.append(WeftContent.create('', 'message-text markdown-body'));
                const body = row.querySelector('.message-text,.markdown');
                if (spec.event.data.truncated && !spec.event.data.fullTextReadFailed && core.completeMessageEvent) {
                    globalThis.WeftReplyMotion?.indicator(body,false);
                    const identity=core.state.identityGeneration,owner=core.state.ownerId;
                    void core.completeMessageEvent(spec.event.sourceRef?.sessionId || core.state.selectedSessionId,spec.event).then(full=>{
                        if(body.isConnected && identity===core.state.identityGeneration && owner===core.state.ownerId)WeftContent.update(body,full.data.text,{streaming:false});
                    }).catch(()=>{
                        if(body.isConnected && identity===core.state.identityGeneration && owner===core.state.ownerId)
                            WeftContent.messageCompletionNotice(row, core, spec.event, spec.event.sourceRef?.sessionId || core.state.selectedSessionId, true);
                    });
                } else if (body && !spec.event.data.truncated) {
                    WeftContent.update(body, spec.event.data.text, { streaming: spec.event.data.streaming === true, motionFrame: true });
                    const complete = isInterim || (Number.isSafeInteger(spec.event.data?.streamSeq) ? spec.event.data.streaming !== true : !timelineChat().running || spec.event.sourceRef?.sessionId !== timelineChat().activeSessionId || spec.event.eventId !== rows.filter(item => item.kind === 'message').at(-1)?.key);
                    globalThis.WeftReplyMotion?.indicator(body, !complete);
                }
                WeftContent.messageCompletionNotice(row, core, spec.event, spec.event.sourceRef?.sessionId || core.state.selectedSessionId);
                (globalThis.WeftTimeline?.thinking || globalThis.WeftModelThinking)?.(core,row,spec.event);
                if (!spec.event.data.live) { bindMessage(row,spec.event); if (!isInterim) { ui.appendReplyMemory?.(row,spec.event); globalThis.WeftAssistantMedia?.attach(row,spec.event,core,ui); } }
                if (isInterim) row.querySelectorAll('.message-actions, .message-versions, .memory-remembered-pill, .reply-memory').forEach(node => node.remove());
                if(core.state.chatWindow.search.query.trim())highlight(row);
                return;
            }
            row.tabIndex=0;row.setAttribute('role','group');row.setAttribute('aria-label',`${spec.event.type==='user.message'?'我的消息':'助手消息'}：${Array.from(spec.event.data?.text||'附件').slice(0,80).join('')}`);
            const temporary = ui.element('ol'); ui.paintHistoryMessages([spec.event], temporary); const message = temporary.firstElementChild;
            row.replaceChildren(); if (message) { row.className += ' ' + message.className; row.append(...message.childNodes); }
            // This virtual row is already being painted in the shared frame.
            // Flush its initial live body here instead of deferring another frame.
            if (spec.event.data?.live && spec.event.data.text) WeftContent.update(row.querySelector('.message-text,.markdown'), spec.event.data.text, { streaming: spec.event.data.streaming === true, motionFrame: true });
            row.dataset.seq = String(spec.event.sourceRef?.seq ?? spec.event.seq);
            row.dataset.messageKey = core.messagePresentationKey(spec.event);
            WeftContent.messageCompletionNotice(row, core, spec.event, spec.event.sourceRef?.sessionId || core.state.selectedSessionId);
            if (Number.isSafeInteger(spec.event.data?.streamSeq)) row.dataset.streamSeq = String(spec.event.data.streamSeq);
            row.dataset.streamSearch=core.state.chatWindow.search.query;
            row.dataset.messageType=spec.event.type;
            if (spec.event.data?.live && !heights.has(spec.key) && row.dataset.arrivalAnimated !== 'true') {
                row.dataset.arrivalAnimated = 'true';
                globalThis.WeftReplyMotion?.reveal(row.querySelector('.message-text'), 'arrival');
            }
            row.dataset.memorySession=spec.event.sourceRef?.sessionId||'';
            const isInterim = spec.event.type === 'assistant.message' && spec.event.data?.interim === true;
            row.classList.toggle('is-interim-reply', isInterim);
            if (!spec.event.data?.live) { bindMessage(row, spec.event); if (spec.event.type === 'assistant.message' && !isInterim) globalThis.WeftAssistantMedia?.attach(row, spec.event, core, ui); }
            if (isInterim) row.querySelectorAll('.message-actions, .message-versions, .memory-remembered-pill, .reply-memory').forEach(node => node.remove());
            const complete = spec.event.data?.interim === true || (Number.isSafeInteger(spec.event.data?.streamSeq) ? spec.event.data.streaming !== true : !timelineChat().running || spec.event.sourceRef?.sessionId !== timelineChat().activeSessionId || spec.event.type === 'user.message' || spec.event.eventId !== rows.filter(item => item.kind === 'message').at(-1)?.key);
            globalThis.WeftReplyMotion?.indicator(row.querySelector('.message-text,.markdown'),!complete && spec.event.type==='assistant.message');
            const actionsEl = row.querySelector('.message-actions');
            if (complete && actionsEl && actionsEl.dataset.arrivalAnimated !== 'true') {
                actionsEl.dataset.arrivalAnimated = 'true';
                globalThis.WeftReplyMotion?.reveal(actionsEl, 'arrival');
            }
            highlight(row);
        } else if (spec.kind === 'changes') {
            WeftTimelineCards.change(row,WeftTimelineCards.changes(spec.events),{openChange:ui.openFileChange});
        } else if (spec.kind === 'optimistic') {
            row.classList.add('message', 'user');
            row.dataset.messageKey=spec.key;
            let bubble=row.querySelector('.message-user-bubble');
            if(!bubble){bubble=ui.element('div','message-user-bubble');row.append(bubble);}
            const optSig=JSON.stringify([spec.event.text, spec.event.files, spec.event.imagePreviews?.map(p=>p.url)]);
            if(row.dataset.userOptSig!==optSig){
                row.dataset.userText=spec.event.text;
                row.dataset.userOptSig=optSig;
                bubble.replaceChildren();
                if(spec.event.text) bubble.append(WeftContent.create(spec.event.text,'message-text markdown-body'));
                else if(!spec.event.imagePreviews?.length) bubble.append(WeftContent.create((spec.event.files || []).join('、') || '附件','message-text markdown-body'));
                if(spec.event.imagePreviews?.length){
                    const gallery=ui.element('div','synced-image-gallery');
                    for(const pic of spec.event.imagePreviews){
                        const btn=ui.element('button','synced-image');
                        btn.type='button'; btn.setAttribute('aria-label',`查看图片 ${pic.name}`);
                        const img=ui.element('img'); img.src=pic.url; img.alt=pic.name;
                        btn.append(img);
                        btn.addEventListener('click',()=>{
                            const list = spec.event.imagePreviews;
                            const idx = list.indexOf(pic);
                            if (!globalThis.WeftPhoneUnify?.isPhone?.() && typeof globalThis.WeftOpenImageInPanel === 'function') {
                                globalThis.WeftOpenImageInPanel({ url: pic.url, name: pic.name || '图片', gallery: list, index: idx, trigger: btn });
                            } else {
                                WeftContent.openGallery(list, idx, btn);
                            }
                        });
                        gallery.append(btn);
                    }
                    row.classList.add('message-has-images');
                    if(!spec.event.text) row.classList.add('message-image-only');
                    bubble.append(gallery);
                }
            }
            let actions=row.querySelector('.message-actions');if(!actions){actions=ui.element('div','message-actions');row.append(actions);}
            const status=ui.element('small','message-time',spec.event.failureCode ? '未发送，草稿已保留' : spec.event.status === 'undelivered' ? '未送达' : ['failed','confirming'].includes(spec.event.status) ? '发送结果待核对，草稿已保留' : spec.event.status === 'accepted' ? '已发送' : '发送中');
            status.setAttribute('role','status');actions.replaceChildren(status);
            for(const button of row.querySelectorAll(':scope > button'))button.remove();
            if(!row.dataset.motionSent)row.dataset.motionSent=spec.event.createdSession||!spec.event.sessionId?'pending-first':'pending';
            if (['failed','confirming','undelivered'].includes(spec.event.status)) {
                const retryLabel=spec.event.status==='undelivered'||spec.event.failureCode?'重试发送':'检查状态';
                const retry = button(retryLabel, retryLabel, () => core.retryOptimistic(spec.event.requestId));
                retry.disabled = !!spec.event.retrying || !core.state.online;row.append(retry);
            }
        } else {
            const nested = row.querySelector('ol') || ui.element('ol', 'chat-progress'); if (!nested.parentNode) row.replaceChildren(nested);
            globalThis.WeftTimeline.render(spec.events, nested, { processKey:()=>spec.key, processes:spec.process ? [spec.process] : undefined, waiting:spec.waiting, processing:spec.processing, thinkingOff:spec.thinkingOff, quietFailure:spec.finalTaskBlock===false, stopViews:Object.fromEntries([...core.conversationTasks.entries.values()].filter(entry=>entry.payload?.control?.state==='stopped'||entry.payload?.control?.stopStatus==='stopped').map(entry=>[`${entry.sessionId}:turn-${entry.payload?.source?.dshTurn??entry.payload?.replyEvidence?.turn}`,{terminal:true,text:'已停止'}])), executions:[...core.conversationTasks.entries.values()].flatMap(entry=>entry.payload?core.relatedExecutionSteps(entry.payload).map(row=>({...row,sessionId:entry.sessionId})):[]), approvals: [...core.conversationApprovals.entries.values()].map(entry=>entry.row),
                thinkingDisplay:core.state.personalization?.thinkingDisplay,
                readDetail: seq => { const event = spec.events.find(event => event.sourceRef?.seq === seq || event.data?.detailRef?.seq === seq); return event ? core.readTimelineDetail(event.sourceRef.sessionId, seq) : Promise.reject({ code: 'SOURCE_UNAVAILABLE' }); },
                readOutput:(seq,offset)=>{const event=spec.events.find(event=>event.data?.detailRef?.seq===seq);return core.readTimelineOutput(event.sourceRef.sessionId,seq,offset);},
                stepImageUrl: seq => { const event = spec.events.find(event => event.sourceRef?.seq === seq || event.data?.detailRef?.seq === seq); const sid = event?.sourceRef?.sessionId || core.state.selectedSessionId; return sid ? core.stepImageUrl?.(sid, seq) : null; },
                questions: [...core.conversationQuestions.entries.values()].map(entry => {const event=spec.events.find(event=>event.sourceRef?.seq===entry.row.observedSeq);return {...entry.row,observedSeq:event?.seq??entry.row.observedSeq};}),
                readArtifact:id=>core.accessApi(`/library/${encodeURIComponent(id)}`),
                openAllArtifacts:()=>ui.openLibrary(),
                downloadArtifact:ui.downloadTimelineArtifact,
                onError:()=>ui.toast('文件操作未完成，请重试。'),
                openArtifact: artifact => ui.openTimelinePreview(core.conversationTaskContext(), core.artifactPreviewPath(artifact.artifactId), artifact.fileName || '成果文件'),
                appendArtifactActions: (target, artifact) => ui.appendResourceArtifactActions(target, artifact),
                steerQueuedTask: id => core.steerQueuedTask?.(id),
                cancelQueuedTask: id => core.cancelQueuedTask?.(id),
                isQueuedTaskBusy: id => core.isQueuedTaskBusy?.(id) === true });
        }
        for (const state of expanded.get(spec.key) || []) {
            const detail = [...row.querySelectorAll('details')].find(detail => detailKey(detail) === state.key);
            if (detail && state.userToggled) detail.dataset.userToggled = state.userToggled;
            if (detail && !(detail.classList.contains('model-thinking') && detail.closest('.thinking-process')) && state.terminal === detail.dataset.terminal && state.thinkingDisplay === detail.dataset.thinkingDisplay && (!detail.classList.contains('model-thinking') || (state.active === detail.dataset.active && (state.wasThinkingOnly || '') === (detail.dataset.wasThinkingOnly || '')))) detail.open = state.open;
        }
        if (focus && !row.contains(document.activeElement)) ([...row.querySelectorAll('[aria-label]')].find(node => node.getAttribute('aria-label') === focusName) || row).focus({ preventScroll: true });
    }
    function paintLiveChatMessages() {
        if(!main()||core.state.chatWindow.search.query.trim())return false;
        const isLogical=logical();
        const rawLive=(isLogical ? core.mainChatDays().flatMap(group=>group.events) : core.timelineEventsForContext()).filter(event=>event.data?.live);
        const live=isLogical ? rawLive : rawLive.map(event=>({...event,
            eventId:event.eventId || event.presentationKey || `${core.state.selectedSessionId}:${event.seq}`,
            sourceRef:event.sourceRef || {kind:'native',sessionId:core.state.selectedSessionId,seq:event.seq}}));
        const keys=new Set(live.map(event=>core.messagePresentationKey(event)));
        if(rows.some(spec=>spec.event?.data?.live&&!keys.has(spec.key)))return false;
        const liveThinkingSteps=new Set(live.filter(event=>event.data?.modelThinking).map(event=>`${event.sourceRef?.sessionId || core.state.selectedSessionId}:thinking-${event.data.streamSeq ?? event.seq}`));
        if(rows.some(spec=>spec.kind==='progress' && spec.events.some(step=>step.data?.toolName==='__thinking' && step.data?.thinkingActive===true && !liveThinkingSteps.has(`${step.sourceRef?.sessionId || core.state.selectedSessionId}:${step.data.stepId}`))))return false;
        for(const event of live){
            const key=core.messagePresentationKey(event),spec=rows.find(spec=>spec.key===key);
            if(globalThis.WeftTimeline?.prepare){
                const stepId=`thinking-${event.data.streamSeq ?? event.seq}`;
                const eventSession=event.sourceRef?.sessionId || core.state.selectedSessionId;
                const progress=rows.find(item=>item.kind==='progress' && item.events.some(thought=>
                    thought.data?.stepId===stepId && (thought.sourceRef?.sessionId || core.state.selectedSessionId)===eventSession));
                const visible=!!event.data.modelThinking && core.state.personalization?.thinkingDisplay!=='hidden';
                if(visible!==!!progress)return false;
                if(progress){
                    const thought=progress.events.find(item=>item.data?.stepId===stepId && (item.sourceRef?.sessionId || core.state.selectedSessionId)===eventSession);
                    const progressRow=mounted.get(progress.key);
                    const detail=progressRow && [...progressRow.querySelectorAll('.model-thinking')].find(node=>node.dataset.step===stepId);
                    if(progressRow && !detail)return false;
                    const active=event.data.thinkingActive===true;
                    const changed=thought.data.thinkingActive!==active;
                    thought.type=active?'step.started':'step.completed';
                    Object.assign(thought.data,{modelThinking:event.data.modelThinking,thinkingActive:active,
                        thinkingMs:event.data.thinkingMs,state:active?'running':'completed'});
                    if(detail){
                        // Reuse the progress renderer for state/title/expansion transitions;
                        // ordinary thinking fragments only replace the existing text.
                        if(changed)updateRow(progressRow,progress);
                        else {
                            const text=detail.querySelector('p');
                            const scroller=detail.querySelector('.thinking-body');
                            const nearBottom=!scroller || (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 48);
                            if(text.textContent!==event.data.modelThinking){
                                text.textContent=event.data.modelThinking;
                                if(active && scroller && nearBottom) scroller.scrollTop = scroller.scrollHeight;
                            }
                            const excerpt=String(event.data.modelThinking || '').replace(/\s+/g,' ').trim().slice(0,120);
                            const preview=detail.querySelector(':scope > summary .thinking-preview');
                            if(preview && preview.textContent!==excerpt)preview.textContent=excerpt;
                            const outerPreview=progressRow.querySelector('.thinking-process > summary .thinking-preview');
                            if(outerPreview){if(outerPreview.textContent!==excerpt)outerPreview.textContent=excerpt;outerPreview.hidden=!excerpt;}
                            detail.dataset.active=String(active);
                        }
                    }
                    if(!spec && !event.data.text && !event.data.images?.length)continue;
                }
            }
            if(!spec)return false;
            spec.event=event;const row=mounted.get(key);
            if(row){
                const body = row.querySelector('.message-text,.markdown');
                if (!!event.data.text !== !!body) return false;
                if (body) {
                    WeftContent.update(body,event.data.text,{streaming:event.data.streaming===true});
                    globalThis.WeftReplyMotion?.indicator(body,event.data.streaming===true && !event.data.interim);
                }
                (globalThis.WeftTimeline?.thinking || globalThis.WeftModelThinking)?.(core,row,event);
                row.dataset.chatSignature=JSON.stringify([event,spec.collapsed,spec.waiting,core.state.chatWindow.search.query,null]);
            }
        }
        ui.conversationScroll?.follow();
        return true;
    }
    function renderMainChat() {
        if (!ready || disposed) return;
        if (!ui.scopedChat) {
            tools.hidden = !logical(); searchPanel.hidden = !logical() || !searchPanel.open;
            ui.byId('assistant-title').closest(ui.mobile ? '.topbar' : '.assistant-topbar').classList.toggle('is-main-chat',logical());
            if (ui.mobile) {
                const tab = ui.byId('mobile-tab-chat');
                if (tab) { tab.setAttribute('aria-label','聊天');tab.removeAttribute('aria-description');tab.querySelector('.chat-attention-dot')?.remove(); const attention = core.state.sessionStatusSummary?.all?.attention;
                    if (attention) { tab.setAttribute('aria-description',attention === 'approval' ? '等你批准' : '等你回答'); const dot = ui.element('span','chat-attention-dot'); dot.setAttribute('role','img'); dot.setAttribute('aria-label',attention === 'approval' ? '等你批准' : '等你回答'); tab.append(dot); }
                }
            }
        }
        if (!main()) return;
        prepareView();
        if (restoring && !restoring.pinned) ui.conversationScroll?.hold();
        if (tools) {
            tools.querySelectorAll('button')[0].disabled = !core.supportsChat('chatSearch');
            tools.querySelectorAll('button')[1].disabled = !core.supportsChat('chatTimeline');
        }
        list().classList.add('is-main-chat');
        if (logical() && !ui.scopedChat) { ui.byId('assistant-title').textContent = core.state.workTimeline ? timelineChat().title || '工作' : fixedTitle(); origin.hidden = true; }
        const saved = restoring?.anchor || (ui.conversationScroll?.pinned ? null : rememberAnchor());
        const isInitialNativeLoading = core.state.historyInFlight?.generation === core.state.historyGeneration &&
            core.state.historyInFlight?.initial === true &&
            core.state.historyLoadedGeneration !== core.state.historyGeneration;
        const loading = logical() ? core.state.logicalHistoryLoading && !core.state.chatWindow.events.size
            : isInitialNativeLoading && !core.state.historyEvents.size && !core.optimisticMessages().length;
        if (loading) {
            list().setAttribute('aria-busy', 'true'); ui.byId('chat-intro').hidden = true;
            const loadKey = `${core.state.selectedChatId || ''}:${core.state.selectedSessionId || ''}:${core.state.historyGeneration}`;
            if (loadingSkeletonKey !== loadKey && !list().querySelector(':scope > .wm-skeleton')) {
                cancelLoadingSkeleton();
                loadingSkeletonKey = loadKey;
                loadingSkeletonTimer = setTimeout(() => {
                    loadingSkeletonTimer = null;
                    if (disposed || list().getAttribute('aria-busy') !== 'true') return;
                    if (!list().querySelector(':scope > .wm-skeleton')) {
                        const skel = WeftControls.skeleton({ tag: 'li', rows: 3 });
                        skel.classList.add('chat-history-loading');
                        skel.prepend(ui.element('span', 'chat-loading-label', '正在加载对话…'));
                        list().replaceChildren(skel); mounted.clear(); top = bottom = null;
                    }
                }, 150);
            }
            return;
        }
        cancelLoadingSkeleton();
        if (list().hasAttribute('aria-busy')) {
            list().removeAttribute('aria-busy');
            list().querySelector(':scope > .wm-skeleton')?.remove();
        }
        // Establish ownership across the loaded window before splitting days.
        // Each user and its process are inserted as one adjacent unit.
        const days=logical() ? core.mainChatDays() : [{events: core.timelineEventsForContext()}], optimistic=core.optimisticMessages();
        // A newly created session can expose its first native user event before
        // the send receipt identifies it. Keep the local echo until that receipt
        // arrives; retain the event in state, without guessing a match by text.
        const awaitingReceipt=optimistic.some(row=>row.createdSession && !row.receiptId && row.status==='sending');
        const source=days.flatMap(group=>group.events).filter(event=>!awaitingReceipt || event.type!=='user.message');
        const processing = currentProcessing();
        const thinkingOff = currentThinkingOff();
        const waiting = core.processingStageLabel(processing);
        const queueOpsState = core.queueOperations?.size ? [...core.queueOperations.entries()].map(([k, v]) => [k, !!v.cancelled, !!v.busy]) : [];
        const activeSessionRunning = core.state.sessions?.find(row => row.sessionId === core.state.selectedSessionId)?.running === true;
        const reconcileBucket = activeSessionRunning ? 0 : Math.floor((Date.parse(core.state.sessionSnapshotAt) || 0) / 4000);
        const config = JSON.stringify([logical(), core.state.selectedSessionId, activeSessionRunning, Boolean(timelineChat()?.running), core.state.turnStatus || null, reconcileBucket, core.state.personalization?.thinkingDisplay, optimistic, queueOpsState,
            core.state.chatWindow.timeZone, days.map(({date, collapsed, label}) => [date, collapsed, label]), [...core.state.chatWindow.dayCounts]]);
        const rebuild = config !== projectionConfig || source.length !== projectionSource.length || source.some((event, index) => event !== projectionSource[index]);
        if (rebuild) {
        projectionSource = source; projectionConfig = config;
        const orderedSource = logical() ? source : [...source].sort((a, b) => (a.sourceRef?.seq ?? a.seq) - (b.sourceRef?.seq ?? b.seq));
        const sourced = logical() ? orderedSource : orderedSource.map(event => ({...event,
            eventId: event.eventId || event.presentationKey || `${core.state.selectedSessionId}:${event.seq}`,
            sourceRef: event.sourceRef || {kind:'native', sessionId:core.state.selectedSessionId, seq:event.seq}}));
        const activeTurns = new Map(), seenTurnStart = new Set();
        for (const event of sourced) {
            const sid = event.sourceRef?.sessionId;
            if (!sid || seenTurnStart.has(sid)) continue;
            if (event.type === 'turn.started') { seenTurnStart.add(sid); continue; }
            const d = event.data || {};
            const q = t => sid && t?.startsWith('turn-') ? `${sid}:${t}` : t;
            const candidate = (d.taskId && q(d.taskId)) || (Number.isSafeInteger(d.turn) ? `${sid}:turn-${d.turn}` : null);
            if (candidate && !activeTurns.has(sid)) activeTurns.set(sid, candidate);
        }
        const mappedEvents = sourced.map((event, seq) => {
            const sessionId = event.sourceRef?.sessionId, data = { ...event.data };
            const qualify = taskId => sessionId && taskId?.startsWith('turn-') ? `${sessionId}:${taskId}` : taskId;
            const turn = qualify(`turn-${data.turn}`);
            if (event.type === 'turn.started') activeTurns.set(sessionId, turn);
            const activeTurn = activeTurns.get(sessionId);
            if (data.taskId) data.taskId = qualify(data.taskId);
            // Older step records and paged mid-turn thoughts can lack an explicit owner inside a native turn.
            else if ((event.type.startsWith('step.') || event.type === 'assistant.message') && activeTurn) {
                if (event.type === 'assistant.message') data.turnTaskId = activeTurn;
                else data.taskId = activeTurn;
            }
            if (data.completedStep) {
                data.completedStep = { ...data.completedStep, taskId: qualify(data.completedStep.taskId) || activeTurn };
            }
            if (event.type === 'turn.ended' && activeTurns.get(sessionId) === turn) activeTurns.delete(sessionId);
            return { ...event, seq, progressSeq: seq, data };
        });
        const mapped=globalThis.WeftTimeline?.prepare ? WeftTimeline.prepare(mappedEvents,core.state.personalization?.thinkingDisplay) : mappedEvents;
        const processes=core.messageProcesses(mapped,optimistic), units=[];
        for (const process of processes) {
            const event=process.user, pending=process.pending;
            const key=process.key.startsWith('request:') ? process.key.slice(8) : process.key;
            const segments=globalThis.WeftTimeline?.segmentProcess ? globalThis.WeftTimeline.segmentProcess(process,mapped) : [process];
            const firstAtStart=segments[0] && segments[0].position===process.position;
            const userSpecs=[];
            if(event)userSpecs.push({kind:'message',key,event,estimate:100});
            else if(pending)userSpecs.push({kind:'optimistic',key,event:pending,estimate:90});
            if(firstAtStart) {
                const seg=segments[0], segKey=segments.length===1 ? process.key : (seg.segmentKey || process.key);
                userSpecs.push({kind:'progress',key:`progress:${segKey}`,events:seg.events,process:seg,estimate:48,waiting});
            }
            if(userSpecs.length)units.push({at:process.at,seq:process.position,specs:userSpecs});
            for(const seg of firstAtStart ? segments.slice(1) : segments) {
                const segKey=segments.length===1 && !seg.interimSegment ? process.key : (seg.segmentKey || process.key);
                units.push({at:seg.at || process.at,seq:seg.position,specs:[{kind:'progress',key:`progress:${segKey}`,events:seg.events,process:seg,estimate:48,waiting}]});
            }
            const settled = process.events.some(item => item.type === 'turn.ended');
            if(settled && !process.steered && globalThis.WeftTimelineCards?.changes(process.events).length) {
                const answer=WeftTimeline.replyForProcess(mapped,process);
                const last=answer || process.events.at(-1);
                const lastSeq=Number.isFinite(last?.seq) ? last.seq : process.position;
                units.push({at:last?.at || process.at,seq:lastSeq+0.2,specs:[{kind:'changes',key:`changes:${process.key}`,events:process.events,estimate:90}]});
            }
        }
        for (const event of mapped.filter(event=>event.type==='assistant.message'))
            units.push({at:event.at,seq:event.seq,specs:[{kind:'message',key:core.messagePresentationKey(event),event,estimate:100}]});
        const projected=WeftUiCore.projectTimeline(mapped,[],true);
        for(const event of projected.cards.filter(event=>/^(artifact.|question.)/.test(event.type)))
            units.push({at:event.at,seq:event.seq,specs:[{kind:'progress',key:`output:${event.eventId || event.seq}`,events:[{...event,data:{...event.data,completedStep:undefined}},...mapped.filter(end=>['task.ended','turn.ended'].includes(end.type)&&WeftUiCore.turnOutcome([end],event.data.taskId).terminal)],estimate:70}]});
        const byDay=new Map();
        const chronological = logical();
        for(const unit of units.sort((a,b)=>(chronological ? Date.parse(a.at)-Date.parse(b.at) : 0) || a.seq-b.seq)) {
            const date=chronological ? WeftUiCore.ChatWindow.day(unit.at,core.state.chatWindow.timeZone) : '';
            if(!byDay.has(date))byDay.set(date,[]);
            byDay.get(date).push(...unit.specs);
        }
        rows=[];
        for(const [date,specs] of [...byDay].sort(([a],[b])=>a.localeCompare(b))) {
            const group=days.find(group=>group.date===date);
            const collapsed=group?.collapsed && !optimistic.some(row=>WeftUiCore.ChatWindow.day(row.at,core.state.chatWindow.timeZone)===date);
            if (logical()) rows.push({kind:'day',key:`day:${date}`,date,label:group?.label || WeftUiCore.ChatWindow.label(date,core.state.chatWindow.timeZone),collapsed,count:core.state.chatWindow.dayCounts.get(date) ?? specs.filter(spec=>['message','optimistic'].includes(spec.kind)).length,estimate:52});
            if(!collapsed)rows.push(...specs);
        }
        }
        for (const row of rows) if (row.kind === 'progress') {
            row.waiting = row.process?.interimSegment ? '' : waiting;
            row.processing = row.process?.interimSegment ? null : processing;
            row.thinkingOff = row.process?.interimSegment ? false : thinkingOff;
        }
        if (!top?.isConnected) { top = ui.element('li', 'chat-spacer'); bottom = ui.element('li', 'chat-spacer'); top.setAttribute('aria-hidden', 'true'); bottom.setAttribute('aria-hidden', 'true'); list().replaceChildren(top, ...mounted.values(), bottom); list().setAttribute('aria-live','off'); }
        const total = measureOffsets();
        if (restoring && !restoring.pinned && saved && !rows.some(row => row.key === saved.key) && historyState().hasOlder && !core.state.olderLoading) void core.loadOlderHistory();
        if (ui.conversationScroll?.pinned && !mounted.has(rows.at(-1)?.key)) {
            top.style.height = '0px'; bottom.style.height = `${total}px`;
            box().scrollTop = listStart() + total;
        }
        else if (!ui.conversationScroll?.pinned) {
            if (saved && !mounted.get(saved.key)?.isConnected) {
                top.style.height = '0px'; bottom.style.height = `${total}px`;
                const index = rows.findIndex(row => row.key === saved.key);
                if (index >= 0) box().scrollTop = listStart() + offsets[index] + saved.offset;
            } else restoreAnchor(saved);
        }
        renderVisible();
        if (!ui.conversationScroll?.pinned) restoreAnchor(saved);
        if (pendingConversationRevealKey && pendingConversationRevealKey === viewKey && rows.length > 0) {
            pendingConversationRevealKey = null;
            animateConversationEntrance(list());
        } else if (pendingConversationRevealKey && pendingConversationRevealKey === viewKey && !loading) {
            pendingConversationRevealKey = null;
        }
        if (restoring && rows.length && (restoring.pinned ||
            !rows.some(row => row.key === saved?.key) && !historyState().hasOlder && !core.state.olderLoading && !core.state.historyInFlight && !core.state.logicalHistoryLoading)) restoring = null;
        if(!rows.length && !ui.scopedChat && !core.state.newConversation)ui.byId('chat-intro').querySelector('h1').textContent='今天想做什么？';
        ui.byId('chat-intro').hidden = rows.length > 0;
        ui.renderTaskQueue?.();
        if (!searchPanel) return;
        const search = core.state.chatWindow.search;
        const status = searchPanel.querySelector('[role=status]');
        status.textContent = search.query ? `${search.hits.length ? `${search.index + 1} / ${search.hits.length}` : '0 / 0'}` : '';
        status.title = core.state.chatWindow.indexState === 'building' ? '仍在整理历史' : core.state.chatWindow.indexState === 'failed' ? '历史整理失败，请重新打开对话' : search.hits.length ? '搜索结果' : '没有匹配记录';
        searchPanel.querySelector('[data-search-more]').hidden = !search.hasMore;
        if (logical() && !search.query) ui.historyNotice(core.state.chatWindow.indexState === 'building' ? '仍在整理历史，最近内容可以正常阅读。' : core.state.chatWindow.indexState === 'failed' ? '历史整理失败，请重新打开对话。' : '');
    }
    function focusMainEvent(id) {
        restoring = null;
        if (renderFrame !== null) { cancelAnimationFrame(renderFrame); renderFrame = null; renderMainChat(); }
        measureOffsets(); const index = rows.findIndex(row => row.key === id || row.event?.eventId === id); if (index < 0) return;
        ui.conversationScroll?.hold(); box().scrollTop = listStart() + offsets[index]; renderVisible();
        const row = mounted.get(rows[index].key);row?.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});row?.focus({ preventScroll: true });
        if (row) restoring = { anchor: { key:rows[index].key, offset:box().getBoundingClientRect().top-row.getBoundingClientRect().top }, pinned:false };
    }
    function revealStep(stepId) {
        if (!main()) return;
        if (renderFrame !== null) { cancelAnimationFrame(renderFrame); renderFrame = null; renderMainChat(); }
        const spec = rows.find(row => row.kind === 'progress' && row.events.some(event => String(event.data?.stepId || event.data?.completedStep?.stepId || event.data?.callId) === String(stepId)));
        if (!spec) return;
        focusMainEvent(spec.key);
        const row = mounted.get(spec.key), detail = row?.querySelector('.execution-block'), nested = row?.querySelector('ol');
        if (!detail || !nested?.progressRender) return;
        detail.open = true;
        for (const child of nested.children) delete child.dataset.signature;
        WeftTimeline.render(nested.progressRender.events, nested, nested.progressRender.options);
    }
    function resetMainChatView() {
        globalThis.WeftTimeline?.placeDecisions(list(),true);
        const pending=new Set(core.optimisticMessages().flatMap(row=>{const key=core.rememberTurnRequest(row).key;return [key.startsWith('request:')?key.slice(8):key,`progress:${key}`];}));
        for(const key of mounted.keys())if(!pending.has(key)){mounted.delete(key);heights.delete(key);expanded.delete(key);}
        generation++; projectionSource=[];projectionConfig='';rows=[];offsets=[];
        if(!mounted.size){heights.clear();expanded.clear();}
        top=bottom=null;observer?.disconnect();for(const row of mounted.values())observer?.observe(row);
        list().classList.remove('is-main-chat');list().setAttribute('aria-live','polite');
        if(searchPanel){searchPanel.querySelector('input').value='';searchPanel.querySelector('[role=status]').textContent='';}
    }
    function renderChatOrigin(chat) {
        if (ui.scopedChat) return;
        origin.replaceChildren(); origin.hidden = !chat?.contextTransfer?.sourceDeleted && !chat?.contextTransfer?.sourceRefs?.length && !chat?.originRefs?.length; if (origin.hidden) return;
        const transfer = chat.contextTransfer, ref = chat.originRefs?.[0] || transfer?.sourceRefs?.[0];
        if (transfer?.sourceDeleted) origin.append(ui.element('span', 'muted', '原消息已删除'));
        else if (ref) {origin.append(button('来自原对话 · 查看原消息','查看原对话消息',async()=>{const source=(await core.readChat(ref.chatId)).chat;return core.selectSession(source.activeSessionId);}));}
        if (transfer?.state === 'references_only') origin.append(ui.element('span', 'muted', '相关上下文尚未带入'));
    }
    function mountMainChat() {
        ready = true;
        list().revealStep = revealStep;
        if (!ui.scopedChat) {
            document.addEventListener('weft:personalization', () => {
                if (!globalThis.WeftTimeline?.prepare) return;
                if (main()) { expanded.clear(); for(const row of mounted.values())delete row.dataset.chatSignature; renderMainChat(); } else ui.renderTimeline();
                const mode = core.state.personalization?.thinkingDisplay || 'collapsed';
                for (const detail of list().querySelectorAll('.model-thinking')) {
                    detail.hidden = mode === 'hidden';
                    detail.open = detail.closest('.thinking-process') ? true : mode === 'expanded';
                }
            });
            // TB-4 owns the future fixed pages; retain the explicit extension point hidden.
            const future = ui.element('nav'); fixedNavigation = future; future.hidden = true; future.setAttribute('aria-label', '动态、健康、目标与成果库');
            if (ui.mobile) { future.id = 'mobile-bottom-tabs'; future.setAttribute('aria-label','聊天、动态、目标、成果库'); ui.byId('chat-page').append(future); }
            else ui.byId('session-rail').querySelector('.rail-top').before(future);
            tools = ui.element('div', 'main-chat-tools'); tools.hidden = true;
            tools.append(iconButton('search', '搜索对话', () => { searchPanel.open = !searchPanel.open; searchPanel.hidden = !searchPanel.open; if (searchPanel.open) searchPanel.querySelector('input').focus(); }),
                iconButton('clock', '跳到日期', () => { const date = tools.querySelector('input'); date.hidden = !date.hidden; if (!date.hidden) { date.value=''; date.focus();  } }));
            const date = ui.element('input'); date.type = 'text'; date.placeholder='YYYY-MM-DD'; date.inputMode='numeric'; date.pattern='[0-9]{4}-[0-9]{2}-[0-9]{2}'; date.hidden = true; date.setAttribute('aria-label', '跳到日期');
            const jumpDate=()=>{if(!date.value)return;if(!date.checkValidity()){date.setAttribute('aria-invalid','true');ui.toast('请按年-月-日填写日期，例如 2026-10-10。');return;}date.removeAttribute('aria-invalid');date.hidden=true;void core.jumpChatDate(date.value).catch(() => ui.toast('日期暂时无法定位，请重试。')).finally(()=>tools.querySelectorAll('button')[1].focus());};
            date.addEventListener('change',jumpDate);date.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();jumpDate();}if(event.key==='Escape'){event.preventDefault();event.stopPropagation();date.hidden=true;tools.querySelectorAll('button')[1].focus();}});tools.append(date);
            if (ui.mobile) ui.byId('chat-page').prepend(tools);
            else ui.byId('assistant-title').parentElement.after(tools);
            searchPanel = ui.element('form', 'main-chat-search'); searchPanel.hidden = true; searchPanel.setAttribute('aria-label', '对话内搜索');
            const input = ui.element('input'); input.type = 'search'; input.setAttribute('aria-label', '对话搜索关键词'); input.placeholder = '搜索这段对话';
            searchPanel.addEventListener('submit', event => { event.preventDefault(); clearTimeout(searchTimer); void core.searchMainChat(input.value).catch(() => ui.toast('搜索暂时无法读取，请重试。')); });
            const submit = ui.element('button', 'sr-only', '查找'); submit.type = 'submit'; submit.tabIndex = -1;
            let searchTimer; input.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => searchPanel.requestSubmit(), 250); });
            const status = ui.element('span', 'muted'); status.setAttribute('role', 'status');
            const more = button('更多', '更多搜索结果', () => core.searchMainChat(input.value, true), 'chat-more-button'); more.dataset.searchMore = ''; more.hidden = true;
            searchPanel.append(input, submit, iconButton('chevron', '上一条搜索结果', () => core.moveSearchHit(-1)), iconButton('chevron', '下一条搜索结果', () => core.moveSearchHit(1)), status, more,
                iconButton('deny', '关闭对话搜索', async () => { clearTimeout(searchTimer); searchPanel.open = false; searchPanel.hidden = true; await core.searchMainChat(''); tools.querySelector('button').focus(); }));
            origin = ui.element('div', 'chat-origin'); origin.hidden = true; box().before(searchPanel, origin);
            if (ui.mobile) { const side = button('开对话', '开对话', () => core.openSideChat({ entry: 'composer' })); side.id = 'open-side-chat'; side.prepend(WeftIcons.create('compose', 20)); side.setAttribute('role','menuitem'); side.addEventListener('click',ui.closeAttachmentMenu); ui.byId('attachment-popover').append(side); }
        }
        observer = new ResizeObserver(entries => {
            if (!main() || !box().clientHeight) return; const saved = restoring?.anchor || (ui.conversationScroll?.pinned ? null : rememberAnchor()); let changed = false;
            // Flex-row margins occupy space too (the user bubble has 52px).
            // Keep measured zeroes for empty processes instead of old estimates.
            for (const entry of entries) {
                const key=entry.target.dataset.eventId;
                if (mounted.get(key)!==entry.target) continue;
                const style=getComputedStyle(entry.target), height=entry.target.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
                if (!heights.has(key) || Math.abs(heights.get(key) - height) > 1) { heights.set(key, height); changed = true; }
            }
            if (changed) { measureOffsets(); restoreAnchor(saved); schedule(); }
        });
        const schedule = () => { if (frame === null) frame = requestAnimationFrame(() => { frame = null; renderVisible(); }); };
        // Measurements can arrive over several frames. Keep the restored
        // reader anchor through them, until the reader chooses to scroll.
        for (const type of ['wheel', 'touchstart']) box().addEventListener(type, () => { restoring = null; }, { passive: true });
        const holdDisclosure = event => {
            restoring = null;
            if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
            if (!event.target.closest('summary,.execution-step button')) return;
            ui.conversationScroll?.hold(); restoring = { anchor: rememberAnchor(), pinned: false };
        };
        box().addEventListener('pointerdown', holdDisclosure, { capture: true, passive: true });
        box().addEventListener('keydown', holdDisclosure, { capture: true });
        box().addEventListener('scroll', () => {
            schedule();
            if (!main() || !rows.length || core.state.olderLoading || ui.mobile && !ui.userScrolling?.()) return;
            const scroll = box().scrollTop - listStart(), total = measureOffsets();
            if (scroll < 80 && historyState().hasOlder && !ui.conversationScroll?.pinned) void core.loadOlderHistory();
            else if (total - scroll - box().clientHeight < 80 && historyState().hasNewer) void core.loadOlderLogicalHistory('newer');
        }, { passive: true }); viewportObserver = new ResizeObserver(schedule); viewportObserver.observe(box());
        ui.byId('jump-latest').addEventListener('click', () => { restoring = null; if (logical() && core.state.chatWindow.hasNewer) void core.refreshLogicalHistory(true); });
        if (!ui.scopedChat) document.addEventListener('keydown', event => { if (event.key === 'Escape' && searchPanel.open) { searchPanel.open = false; searchPanel.hidden = true; void core.searchMainChat(''); } });
    }
    let viewportObserver;
    return { mountMainChat, renderMainChat: scheduleRender, paintLiveChatMessages, focusMainEvent, resetMainChatView, renderChatOrigin, fixedPageNavigation: () => fixedNavigation,
        disposeChatTimeline() { disposed = true; cancelLoadingSkeleton(); observer?.disconnect(); viewportObserver?.disconnect(); if (frame !== null) cancelAnimationFrame(frame); if (renderFrame !== null) cancelAnimationFrame(renderFrame); mounted.clear(); positions.clear(); },
        clearHistoryView: (...args) => {
            cancelLoadingSkeleton();
            if (!selectionCapture || selectionCapture.key !== viewKey) rememberView();
            viewKey = null; projectionSource = []; projectionConfig = '';
            original.clearHistoryView(...args);
            for (const [key, node] of [...mounted]) if (!node.isConnected) { observer?.unobserve(node); mounted.delete(key); }
            if (!top?.isConnected) { top = bottom = null; rows = []; offsets = []; }
            ui.renderTaskQueue?.();
        },
        paintHistoryMessages: (events, target) => {
            if (target || !main()) return original.paintHistoryMessages(events, target);
            if (Array.isArray(events) && events.length > 0 && events.every(event => event.data?.live) && paintLiveChatMessages() === true) return;
            scheduleRender();
        },
        mainChatAnchor: () => {const saved=rememberAnchor();const index=rows.findIndex(row=>row.key===saved?.key);const row=rows.slice(Math.max(0,index)).find(row=>row.event?.eventId||row.events?.length);return row?.event?.eventId||row?.events?.[0]?.eventId||null;},
        restoreMainChatDraft: text => { const field = ui.byId('message-text'); field.value = text; field.dispatchEvent(new Event('input', { bubbles: true })); field.focus(); ui.updateAvailability(); },
        renderSessions: () => { original.renderSessions(); scheduleRender(); },
        paintSelectedSession: id => { original.paintSelectedSession(id); if (ui.scopedChat) return; if (logical()) ui.byId('assistant-title').textContent = core.supportsWorkModes?.() ? timelineChat().displayTitle || timelineChat().title || '小纬' : fixedTitle(); },
        renderOlderControl: () => { if (!logical()) return original.renderOlderControl(); const button = ui.byId('load-older'); button.hidden = !core.state.chatWindow.hasOlder; button.disabled = core.state.olderLoading; },
        renderOptimisticMessages: () => main() ? scheduleRender() : original.renderOptimisticMessages(),
        renderConversationTasks: () => { if (!main()) return original.renderConversationTasks(); ui.renderTaskQueue?.(); ui.renderConversationApprovals(); ui.renderConversationQuestions(); },
        renderTurnStatus: () => {
            if (!logical()) original.renderTurnStatus();
            if (main() && (core.mainReplyActive?.() || core.state.turnStatus === 'running')) scheduleRender();
        },
        renderTimeline: (...args) => main() ? scheduleRender() : original.renderTimeline(...args),
        beginOlderHistory: () => { if (!main()) return original.beginOlderHistory(); ui.conversationScroll?.hold(); if (!restoring) restoring = { anchor: rememberAnchor(), pinned: false }; },
        restoreOlderHistoryPosition: () => main() ? scheduleRender() : original.restoreOlderHistoryPosition(),
        scrollToLatest: () => {
            if (!main()) return original.scrollToLatest();
            if (!selectionCapture && !core.state.sessionSelecting) restoring = null;
            ui.conversationScroll?.latest();
            if (renderFrame !== null) { cancelAnimationFrame(renderFrame); renderFrame = null; }
            renderMainChat();
            ui.conversationScroll?.latest();
        }
    };
};
