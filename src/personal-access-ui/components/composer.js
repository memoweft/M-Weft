/* Desktop composer component: paint data, bind controls, invoke shared actions. */
globalThis.WeftUiComponents.factories.composer = (core, ui) => {
    let folderChoice;
    function closeComposerMenu(focus = false) {
        globalThis.WeftPopover.hide(ui.byId('composer-menu'));
        ui.byId('attachment-add').setAttribute('aria-expanded', 'false');
        if (focus) ui.byId('attachment-add').focus();
    }
    async function nativeImage(action) {
        const context = core.attachmentScope(), draftId = core.state.newConversationId;
        closeComposerMenu(true);
        try {
            const image = await action();
            if (!core.attachmentScopeCurrent(context) || draftId !== core.state.newConversationId) return;
            if (!image) { ui.toast('没有选择图片'); return; }
            const bytes = Uint8Array.from(atob(image.dataUrl.split(',')[1]), char => char.charCodeAt(0));
            const blob = new Blob([bytes], {type:image.contentType});
            if (core.attachmentScopeCurrent(context) && draftId === core.state.newConversationId)
                core.addAttachmentFiles([new File([blob], image.name, {type:image.contentType})]);
        } catch { ui.toast('图片未添加，请重试'); }
    }
    function openComposerMenu() {
        if (!ui.byId('composer-menu').hidden) return closeComposerMenu(true);
        if (ui.byId('message-attachments').disabled) return;
        ui.closeModelMenu();
        const menu = ui.byId('composer-menu'); menu.replaceChildren();
        const item = (name, icon, action, checked) => {
            const button = ui.element('button', 'model-option'); button.type = 'button';
            button.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemcheckbox');
            button.append(window.WeftIcons.create(icon, 20), ui.element('span', 'wm-menu-label', name));
            if (checked !== undefined) { button.setAttribute('aria-checked', String(checked));
                const indicator=ui.element('span','menu-toggle-state');indicator.setAttribute('aria-hidden','true');
                if (checked) indicator.append(window.WeftIcons.create('allow', 16));button.append(indicator); }
            button.addEventListener('click', action); menu.append(button); return button;
        };
        const pick = id => { closeComposerMenu(true); ui.byId(id).click(); };
        const native = globalThis.weftmateDesktop;
        const phone = !native && matchMedia('(pointer:coarse)').matches;
        if (phone) {
            item('相机', 'camera', () => pick('composer-camera'));
            item('照片', 'image', () => pick('composer-photos'));
        }
        item(phone ? '文件' : '添加文件', 'attach', () => pick('message-attachments'));
        if(globalThis.WeftPhoneUnify?.isPhone()&&core.composerState(ui.readMessageDraft()).running&&(ui.readMessageDraft().trim()||core.currentAttachmentDrafts().length))
            item('发送这条补充','send',()=>{closeComposerMenu();void core.sendDraft();});
        const folderItem=item(native ? '选择文件夹' : '选择电脑上的文件夹', 'folder', () => {closeComposerMenu(true);native ? folderChoice.pick() : folderChoice.open(ui.byId('attachment-add'));});
        folderItem.disabled=core.state.online===false||core.folderChoiceBusy?.();
        if(core.state.online===false)folderItem.title='电脑离线，连接后再选择文件夹';
        if (core.supportsChat('sideChats')) item('新建对话', 'compose', () => { closeComposerMenu(true); void core.openSideChat({ entry: 'composer' }).catch(error => ui.toast(core.failureMessage(error))); });
        if (native?.captureRegion) item('截图', 'camera', () => nativeImage(() => native.captureRegion()));
        if (native?.clipboardImage) item('粘贴剪贴板图片', 'image', () => nativeImage(() => native.clipboardImage()));
        else if (!phone && navigator.clipboard?.read) item('粘贴剪贴板图片', 'image', async () => {
            const context = core.conversationTaskContext(); closeComposerMenu(true);
            try { const images = [];
                for (const row of await navigator.clipboard.read()) for (const type of row.types.filter(type => type.startsWith('image/')))
                    images.push(new File([await row.getType(type)], '剪贴板图片.png', {type}));
                if (core.conversationTaskCurrent(context)) { if (images.length) core.addAttachmentFiles(images); else ui.toast('剪贴板中没有图片'); }
            } catch { ui.toast('无法读取剪贴板，请直接粘贴图片'); }
        });
        const thinking = core.thinkingView();
        if (phone && thinking.supported) {
            const divider=ui.element('hr','wm-menu-separator');menu.append(divider);
            const toggle = item('深入思考', 'model', async () => { closeComposerMenu(true); await core.setDeepThinking(!thinking.enabled); }, thinking.enabled);
            toggle.disabled = thinking.busy;
        }
        menu.hidden = false; ui.byId('attachment-add').setAttribute('aria-expanded', 'true');
        globalThis.WeftPopover.position(menu, ui.byId('attachment-add'));
        menu.querySelector('button')?.focus();
    }
    function paintComposerExtras(value) {
        globalThis.WeftComposerPress?.paintHeld(ui.byId('message-text'),core,value.heldDraft);
        ui.byId('message-form').dataset.composerState=core.state.submitting?'sending':value.running?'responding':'ready';
        folderChoice?.paint();
        const thinking = core.thinkingView();
        const phone = globalThis.WeftPhoneUnify?.isPhone();
        const thinkingBadge = ui.byId('thinking-badge');
        if (thinkingBadge) {
            thinkingBadge.hidden = !phone || !thinking.supported;
            thinkingBadge.disabled = !!thinking.busy;
            thinkingBadge.classList.toggle('is-active', !!thinking.enabled);
            thinkingBadge.setAttribute('aria-pressed', String(!!thinking.enabled));
            thinkingBadge.setAttribute('aria-label', thinking.enabled ? '已开启深入思考，点击关闭' : '开启深入思考');
            thinkingBadge.title = thinking.enabled ? '已开启深入思考（点击关闭）' : '点击开启深入思考';
        }
        ui.updateModelPicker?.();
        if (value.attachmentsDisabled) closeComposerMenu();
        const activeSubagents = core.inLogicalTimeline?.()
            ? (core.state.chatWindow?.subagents || [])
            : (core.state.sessionSubagents?.[core.state.selectedSessionId] || []);
        globalThis.WeftComposerSubtasks?.paint(ui.byId('composer-subtasks'),
            globalThis.WeftUiCore.composerSubtasks(core.timelineEventsForContext(), Date.now(), { includeSettled: true, subagents: activeSubagents }),
            {scope:`${core.state.ownerId}/${core.state.identityGeneration}/${core.state.selectedSessionId}`, root:ui.byId('transcript')});
        ui.nextSuggestions?.sync();
        renderContextUsage();
    }
    function paintModels() {
        const select = ui.byId('model-select'),signature=JSON.stringify([core.state.models,core.state.modelProfileId]);
        if(select.dataset.signature===signature)return;select.dataset.signature=signature;
        select.replaceChildren();
        if (core.state.models.length === 0) {
            select.append(ui.element('option', '', '没有可用模型'));
        }
        else {
            for (const model of core.state.models) {
                const option = ui.element('option', '', model.name);
                option.value = model.id;
                select.append(option);
            }
            select.value = core.state.modelProfileId;
        }
    }
    function readMessageDraft() {
        return ui.byId('message-text').value;
    }
    function clearMessageDraft() {
        ui.byId('message-text').value = '';
    }
    function paintDesktopComposer(fromPhone) {
        ui.byId('conversation-pane').classList.remove('is-phone');
        if (fromPhone)
            ui.byId('message-text').value = core.state.desktopDraft;
        ui.byId('message-text').placeholder = '发消息或交办任务，输入 / 调用指令';
    }
    function mountComposer() {
        ui.byId('conversation-pane').classList.add('chat-workspace');
        globalThis.WeftTimeline?.decisionSurface('approval-bar');
        globalThis.WeftSlashMenu.mount(core,{field:ui.byId('message-text'),anchor:ui.byId('message-form'),toast:ui.toast,repaint:ui.updateAvailability});
        folderChoice=globalThis.WeftFolderChoice.create(core,{form:ui.byId('message-form'),tools:ui.byId('attachment-add').parentElement,toast:ui.toast,readDraft:ui.readMessageDraft});
        ui.receiveWindowsSendTo = async payload => {
            if (core.state.currentView !== 'assistant') await core.enterAssistant();
            document.dispatchEvent(new CustomEvent('weftmate:fixed-page',{detail:'conversation'}));
            ui.showConversation();
            if(core.state.activeChatSource !== 'desktop')await core.startNewConversation();
            if (payload.folders.length) await folderChoice.receivePath(payload.folders[0]);
            if (payload.files.length) core.addAttachmentFiles(payload.files.map(file => new File([file.bytes], file.name, {lastModified:file.lastModified})));
            if (payload.failed) ui.toast('部分文件未添加，请检查文件是否可读；每次最多添加 4 个附件。');
            if (payload.folders.length > 1) ui.toast('已选择第一个文件夹，其余文件夹可以稍后添加。');
            ui.byId('message-text').focus();
        };
        ui.paintFolderChoice=folderChoice.paint;
        ui.folderChoice=folderChoice;
        ui.nextSuggestions = globalThis.WeftNextSuggestionsView?.mount(core, {
            field:ui.byId('message-text'), area:ui.byId('message-form').parentElement,
            card:ui.byId('message-form'), repaint:() => ui.updateAvailability() });
        ui.byId('attachment-add').addEventListener('click', openComposerMenu);
        const menu = ui.byId('composer-menu');
        menu.addEventListener('keydown', event => {
            if (event.key === 'Escape') {event.preventDefault();event.stopPropagation();closeComposerMenu(true);return;}
            const items = [...menu.querySelectorAll('button:not(:disabled)')];
            if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
            event.preventDefault(); const index = items.indexOf(document.activeElement);
            items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
        });
        document.addEventListener('click', event => {if (!menu.contains(event.target) && !ui.byId('attachment-add').contains(event.target)) closeComposerMenu();});
        document.addEventListener('keydown', event => {if(event.key==='Escape'&&!menu.hidden){event.preventDefault();closeComposerMenu(true);}},true);
        for (const id of ['composer-camera','composer-photos']) ui.byId(id).addEventListener('change', event => {
            const files = [...event.target.files]; event.target.value = ''; core.addAttachmentFiles(files);
        });
        const context = ui.byId('context-usage');
        const tooltip = ui.byId('context-tooltip');
        const show = () => { tooltip.hidden = false; globalThis.WeftPopover.position(tooltip, context); };
        const hide = () => { tooltip.hidden = true; };
        context.addEventListener('mouseenter', show); context.addEventListener('mouseleave', hide);
        context.addEventListener('focus', show); context.addEventListener('blur', hide);
        context.addEventListener('click', show);
        document.addEventListener('click', event => { if (!context.contains(event.target)) hide(); });
        context.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); hide(); } });
        ui.byId('telemetry-tokens')?.addEventListener('click', () => {
            ui.openSettings('usage', core.state.selectedSessionId ? { sessionId: core.state.selectedSessionId } : {});
        });
        const paceBtn = ui.byId('telemetry-pace');
        if (paceBtn && globalThis.WeftTelemetryPopover?.mount) {
            globalThis.WeftTelemetryPopover.mount({
                core,
                trigger: paceBtn,
                onOpenUsage: () => ui.openSettings('usage', core.state.selectedSessionId ? { sessionId: core.state.selectedSessionId } : {}),
            });
        }
        ui.byId('model-select').addEventListener('change', (event) => { core.state.modelProfileId = event.target.value; ui.updateAvailability(); });
        ui.byId('model-trigger').addEventListener('click', ui.openModelMenu);
        ui.byId('model-trigger').addEventListener('keydown', (event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                if (ui.byId('model-popover').hidden)
                    ui.openModelMenu();
            }
        });
        ui.byId('model-options').addEventListener('keydown', (event) => {
            const options = [...ui.byId('model-options').children], index = options.indexOf(event.target);
            if (event.key === 'Escape') {
                event.preventDefault();
                ui.closeModelMenu(true);
                return;
            }
            if (!options.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key))
                return;
            event.preventDefault();
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
                : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
            options[next].focus();
        });
        ui.byId('model-configure').addEventListener('click', () => { ui.closeModelMenu(); ui.openSettings("models"); });
        ui.byId('voice-input').addEventListener('click', ui.startVoiceInput);
        ui.byId('thinking-badge')?.addEventListener('click', () => {
            const thinking = core.thinkingView();
            if (!thinking.supported || thinking.busy) return;
            void core.setDeepThinking(!thinking.enabled);
        });
        document.addEventListener('click', (event) => {
            if (!ui.byId('model-popover').hidden && !ui.byId('model-picker').contains(event.target))
                ui.closeModelMenu();
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && !ui.byId('model-popover').hidden) {
                event.preventDefault();
                ui.closeModelMenu(true);
            }
        });
        ui.byId('message-text').addEventListener('input', ui.updateAvailability);
        ui.byId('message-attachments').addEventListener('change', (event) => {
            const input = event.currentTarget, selected = [...(input.files || [])];
            input.value = '';
            core.addAttachmentFiles(selected);
        });
        ui.byId('attachment-cancel').addEventListener('click', () => core.cancelAttachmentUpload(true));
        ui.byId('new-temporary-session').addEventListener('click', () => {
            if (core.state.capabilities?.chat?.available === true) core.startNewConversation(false, true);
        });
        ui.byId('new-session').addEventListener('click', async () => {
            if (!core.state.modelProfileId || core.state.capabilities?.chat?.available !== true)
                return;
            ui.closeRail();
            (core.startSidebarConversation || core.startNewConversation)();
        });
        ui.byId('message-form').addEventListener('submit', async (event) => {
            event.preventDefault();
            if (event.submitter?.id === 'send-message' && ui.byId('send-message').dataset.action === 'stop')
                return core.stopCurrentTurn();
            return core.sendDraft();
        });
        ui.mountConversationScroll();
        globalThis.WeftPhoneUnify?.mount(core, ui);
        globalThis.WeftPhoneFiles?.mount(core, ui);
    }
    function renderContextUsage() {
        const session = core.state.sessions.find(row => row.sessionId === core.state.selectedSessionId);
        const events = core.timelineEventsForContext?.() || [];
        const rawTelemetry = !core.state.newConversation
            ? (core.inLogicalTimeline?.() ? core.state.chatWindow?.telemetry : core.state.sessionTelemetry?.[core.state.selectedSessionId]) || null
            : null;
        const effectiveContext = rawTelemetry?.contextUsage?.usedTokens > 0
            ? rawTelemetry.contextUsage
            : (session?.contextUsage?.usedTokens > 0 ? session.contextUsage : (rawTelemetry?.contextUsage || session?.contextUsage));
        const value = globalThis.WeftUiCore.contextUsageView(effectiveContext);
        const button = ui.byId('context-usage');
        button.setAttribute('aria-label', value.label); button.classList.toggle('is-warning', value.warning);
        button.classList.toggle('is-indeterminate', value.ratio === null);
        const fill = button.querySelector('.context-fill');
        if (fill) fill.style.strokeDasharray = `${Math.min(1, Math.max(0, value.ratio || 0)) * 100} 100`;
        const pct = ui.byId('context-usage-percent');
        if (pct) {
            const hasUsed = Number.isSafeInteger(effectiveContext?.usedTokens) && effectiveContext.usedTokens > 0;
            pct.textContent = value.percent !== null ? (value.percent === 0 && hasUsed ? '<1%' : `${value.percent}%`) : '0%';
        }
        ui.byId('context-tooltip-label').textContent = value.label;
        ui.byId('context-tooltip-detail').textContent = value.detail;
        const metrics = globalThis.WeftUiCore.sessionTelemetryView
            ? globalThis.WeftUiCore.sessionTelemetryView(rawTelemetry, core.state.newConversation ? [] : events)
            : { hasActivity: false, paceText: '', tokensText: '' };
        const paceEl = ui.byId('telemetry-pace'), paceTextEl = ui.byId('telemetry-pace-text');
        const tokensEl = ui.byId('telemetry-tokens'), tokensTextEl = ui.byId('telemetry-tokens-text');
        const helpEl = ui.byId('composer-help-trigger');
        if (paceEl && paceTextEl) {
            paceEl.hidden = !metrics.paceText;
            if (metrics.paceText && paceTextEl.textContent !== metrics.paceText) paceTextEl.textContent = metrics.paceText;
        }
        if (tokensEl && tokensTextEl) {
            tokensEl.hidden = !metrics.tokensText;
            if (metrics.tokensText && tokensTextEl.textContent !== metrics.tokensText) tokensTextEl.textContent = metrics.tokensText;
        }
        if (helpEl) helpEl.hidden = !!metrics.hasActivity;
    }
    return { paintComposerExtras, closeComposerMenu, renderContextUsage, paintModels, readMessageDraft, clearMessageDraft, paintDesktopComposer, mountComposer };
};
