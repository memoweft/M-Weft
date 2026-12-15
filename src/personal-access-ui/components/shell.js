/* Desktop shell component: paint data, bind controls, invoke shared actions. */
globalThis.WeftUiComponents.factories.shell = (core, ui) => {
    function paintConnection(online) {
        const badge = document.querySelector('.local-badge');
        badge.hidden = true;
        ui.byId('assistant-connection').hidden = false;
        ui.byId('connection-copy').textContent = online ? '已连接' : '连接中断，可稍后重试。';
        const banner = ui.byId('connection-banner');
        banner.hidden = true;
        banner.classList.toggle('is-offline', !online);
        banner.textContent = online ? '' : '连接中断，正在重试…';
    }
    function paintOperation(visibleMessage) {
        const output = ui.byId('operation-status');
        output.hidden = !visibleMessage;
        output.textContent = visibleMessage || '';
    }
    function clearOperation() {
        ui.byId('operation-status').replaceChildren();
        ui.byId('operation-status').hidden = true;
    }
    function approvalModeReadFailed() {
        ui.byId('approval-mode-trigger').title = '无法读取审批模式，请重新打开对话';
    }
    let modelPicker;
    function getModelPicker() {
        return modelPicker ||= globalThis.WeftModelPicker.mount({
            trigger: ui.byId('model-trigger'), popup: ui.byId('model-popover'),
            view: () => {
                const value = core.modelServicesView();
                if (core.state.modelServices === undefined) {
                    value.services = [{ serviceId:'legacy',name:'模型',models:core.state.models.map(m => ({...m,modelId:m.id,profileId:m.id})) }];
                    value.selected = {serviceId:'legacy',modelId:core.state.modelProfileId};
                }
                return value;
            },
            select: async item => item.serviceId === 'legacy' ? core.selectModelProfile(item.profileId) : core.selectServiceModel(item),
            refresh: () => core.refreshModelServices(true),
            add: () => { ui.openSettings('models'); ui.openModelServiceEditor?.(); },
            thinking: () => core.thinkingView(),
            toggleThinking: value => core.setDeepThinking(value),
            compactSlider: !globalThis.WeftPhoneUnify?.isPhone(),
            toast: ui.toast,
        });
    }
    function updateModelPicker() { getModelPicker().update(); }
    function closeModelMenu(restoreFocus = false) {
        if (modelPicker) return modelPicker.close(restoreFocus);
        ui.byId('model-popover').hidden = true;
        ui.byId('model-trigger').setAttribute('aria-expanded', 'false');
        if (restoreFocus)
            ui.byId('model-trigger').focus();
    }
    function openModelMenu() {
        return getModelPicker().open();
    }
    function openLegacyModelMenu() {
        const trigger = ui.byId('model-trigger');
        if (trigger.disabled)
            return;
        if (!ui.byId('model-popover').hidden) {
            ui.closeModelMenu(true);
            return;
        }
        const list = ui.byId('model-options');
        list.replaceChildren();
        for (const model of core.state.models) {
            const selected = model.id === core.state.modelProfileId;
            const option = ui.element('button', `model-option${selected ? ' is-selected' : ''}`);
            option.type = 'button';
            option.setAttribute('role', 'option');
            option.setAttribute('aria-selected', String(selected));
            option.tabIndex = selected ? 0 : -1;
            const icon = ui.element('span', 'model-option-icon');
            icon.append(window.WeftIcons.create('model', 16));
            icon.setAttribute('aria-hidden', 'true');
            const check = ui.element('span', 'model-option-check');
            check.append(window.WeftIcons.create('allow', 16));
            check.setAttribute('aria-hidden', 'true');
            option.append(icon, ui.element('span', 'model-option-name', model.name), check);
            option.addEventListener('click', () => {
                if (ui.byId('model-trigger').disabled || !core.state.models.some((item) => item.id === model.id))
                    return;
                core.selectModelProfile(model.id);
                ui.byId('model-select').value = model.id;
                ui.closeModelMenu(true);
                ui.updateAvailability();
            });
            list.append(option);
        }
        const popup = ui.byId('model-popover');
        popup.hidden = false;
        globalThis.WeftPopover?.position(popup, trigger);
        trigger.setAttribute('aria-expanded', 'true');
        const selected = [...list.children].find((item) => item.getAttribute('aria-selected') === 'true');
        const focusTarget = selected || list.children[0];
        focusTarget?.focus();
    }
    function encodePcm16MonoWavBase64(chunks, inputSampleRate) {
        let totalLength = 0;
        for (const chunk of chunks) totalLength += chunk.length;
        if (totalLength === 0) return null;
        const merged = new Float32Array(totalLength);
        let offset = 0;
        for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length; }
        const targetRate = 16000;
        const ratio = inputSampleRate / targetRate;
        const targetLength = Math.max(1, Math.round(totalLength / ratio));
        const pcm = new Int16Array(targetLength);
        for (let i = 0; i < targetLength; i++) {
            const pos = i * ratio;
            const lo = Math.min(totalLength - 1, Math.floor(pos));
            const hi = Math.min(totalLength - 1, lo + 1);
            const frac = pos - lo;
            const sample = merged[lo] * (1 - frac) + merged[hi] * frac;
            const clamped = Math.max(-1, Math.min(1, sample));
            pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
        }
        const dataBytes = pcm.byteLength;
        const buffer = new ArrayBuffer(44 + dataBytes);
        const view = new DataView(buffer);
        const writeAscii = (at, str) => { for (let i = 0; i < str.length; i++) view.setUint8(at + i, str.charCodeAt(i)); };
        writeAscii(0, 'RIFF');
        view.setUint32(4, 36 + dataBytes, true);
        writeAscii(8, 'WAVE');
        writeAscii(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, targetRate, true);
        view.setUint32(28, targetRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        writeAscii(36, 'data');
        view.setUint32(40, dataBytes, true);
        new Int16Array(buffer, 44).set(pcm);
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        return btoa(binary);
    }
    function describeSpeechPrep(status) {
        const phase = status?.phase;
        const pct = status?.progress?.percent;
        if (phase === 'downloading') return pct != null ? `正在下载离线语音模型… ${pct}%` : '正在下载离线语音模型（SenseVoice，约 240 MB）…';
        if (phase === 'verifying') return '正在校验离线语音模型…';
        if (phase === 'loading' || phase === 'waking') return '正在加载本地语音引擎…';
        return '正在准备本地语音模型…';
    }
    function resetVoiceButton() {
        const btn = ui.byId('voice-input');
        if (!btn) return;
        btn.classList.remove('is-recording', 'is-preparing');
        btn.setAttribute('aria-pressed', 'false');
        btn.setAttribute('aria-label', '语音输入');
        btn.title = '语音输入';
    }
    function insertVoiceTranscript(text, scope) {
        if (!text || scope.generation !== core.state.identityGeneration || scope.session !== core.state.selectedSessionId ||
            scope.source !== core.state.activeChatSource || scope.conversation !== core.state.selectedPhoneConversationId) return;
        const field = ui.byId('message-text');
        const draft = field.value;
        field.value = `${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}${text}`;
        ui.updateAvailability();
        field.focus();
    }
    function stopVoiceInput(options = {}) {
        const input = ui.voiceInput;
        if (!input) { resetVoiceButton(); return; }
        ui.voiceInput = null;
        if (input.kind === 'sensevoice-preparing') {
            clearInterval(input.timer);
            resetVoiceButton();
            if (options.cancelPreparation) {
                void core.accessApi('/speech/prepare', { method: 'POST', protectedWrite: true, body: { action: 'cancel' } }).catch(() => {});
                ui.toast('已取消离线语音模型下载');
            }
            return;
        }
        if (input.kind === 'sensevoice-recording') {
            clearTimeout(input.maxTimer);
            try { input.processor?.disconnect(); } catch { /* ignore */ }
            try { input.sourceNode?.disconnect(); } catch { /* ignore */ }
            try { input.sink?.disconnect(); } catch { /* ignore */ }
            try { input.stream?.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
            try { void input.audioCtx?.close(); } catch { /* ignore */ }
            resetVoiceButton();
            if (options.transcribe) {
                let voicedChunks = 0;
                for (const chunk of input.chunks || []) {
                    let sumSq = 0;
                    for (let i = 0; i < chunk.length; i += 1) sumSq += chunk[i] * chunk[i];
                    const rms = chunk.length ? Math.sqrt(sumSq / chunk.length) : 0;
                    if (rms >= 0.012) voicedChunks += 1;
                }
                if (voicedChunks < 2) { ui.toast('没有录到清晰语音，请再试一次'); return; }
                const audioBase64 = encodePcm16MonoWavBase64(input.chunks, input.sampleRate);
                if (!audioBase64) { ui.toast('没有录到声音，请再试一次'); return; }
                const transcribing = { kind: 'sensevoice-transcribing', aborted: false };
                ui.voiceInput = transcribing;
                const btn = ui.byId('voice-input');
                btn.classList.add('is-preparing');
                btn.setAttribute('aria-label', '正在识别语音');
                btn.title = '正在本地识别语音…';
                void core.accessApi('/speech/transcribe', {
                    method: 'POST',
                    protectedWrite: true,
                    body: { audioBase64, language: 'auto' },
                    timeoutMs: 130000,
                }).then((result) => {
                    if (ui.voiceInput === transcribing) { ui.voiceInput = null; resetVoiceButton(); }
                    if (transcribing.aborted) return;
                    const text = String(result?.text || '').trim();
                    if (text) insertVoiceTranscript(text, input.scope);
                    else ui.toast('没有识别到语音内容，请再试一次');
                }).catch((error) => {
                    if (ui.voiceInput === transcribing) { ui.voiceInput = null; resetVoiceButton(); }
                    if (!transcribing.aborted) ui.toast(core.failureMessage?.(error) || '本地语音识别未完成，请重试');
                });
            }
            return;
        }
        if (input.kind === 'sensevoice-transcribing') {
            input.aborted = true;
            resetVoiceButton();
            return;
        }
        try { input.abort?.(); } catch { /* ignore */ }
        resetVoiceButton();
    }
    function pollSpeechPreparation(initialStatus) {
        const btn = ui.byId('voice-input');
        const msg = describeSpeechPrep(initialStatus);
        btn.classList.add('is-preparing');
        btn.setAttribute('aria-pressed', 'true');
        btn.setAttribute('aria-label', '取消语音模型准备');
        btn.title = `${msg}（再次点击取消）`;
        const state = { kind: 'sensevoice-preparing', timer: null };
        ui.voiceInput = state;
        ui.toast(msg);
        state.timer = setInterval(async () => {
            if (ui.voiceInput !== state) { clearInterval(state.timer); return; }
            try {
                const status = await core.accessApi('/speech/status');
                if (ui.voiceInput !== state) return;
                if (status.phase === 'ready' || status.phase === 'standby') {
                    clearInterval(state.timer);
                    ui.voiceInput = null;
                    resetVoiceButton();
                    ui.toast('离线语音模型已就绪，点击麦克风即可开始说话');
                    return;
                }
                if (status.phase === 'failed' || status.phase === 'cancelled' || status.phase === 'unprepared') {
                    clearInterval(state.timer);
                    ui.voiceInput = null;
                    resetVoiceButton();
                    if (status.phase === 'failed') ui.toast(status.detail ? `语音模型准备失败：${status.detail}` : '语音模型准备失败，请检查网络后重试');
                    return;
                }
                btn.title = `${describeSpeechPrep(status)}（再次点击取消）`;
            } catch { /* transient poll failure */ }
        }, 1200);
    }
    async function startLocalSenseVoiceRecording(scope, maxDurationSeconds) {
        if (!navigator.mediaDevices?.getUserMedia) {
            ui.toast('当前环境无法访问麦克风');
            return;
        }
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
        } catch (error) {
            ui.toast(error?.name === 'NotAllowedError' ? '请允许应用使用麦克风后重试' : '无法打开麦克风，请检查系统录音设备');
            return;
        }
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) {
            stream.getTracks().forEach((t) => t.stop());
            ui.toast('当前环境不支持本地录音');
            return;
        }
        const audioCtx = new AudioCtx();
        const sourceNode = audioCtx.createMediaStreamSource(stream);
        const processor = audioCtx.createScriptProcessor(4096, 1, 1);
        const sink = audioCtx.createGain();
        sink.gain.value = 0;
        const chunks = [];
        processor.onaudioprocess = (event) => {
            const channel = event.inputBuffer.getChannelData(0);
            chunks.push(new Float32Array(channel));
        };
        sourceNode.connect(processor);
        processor.connect(sink);
        sink.connect(audioCtx.destination);
        const limitSec = Math.max(10, Math.min(118, (maxDurationSeconds || 120) - 2));
        const recording = {
            kind: 'sensevoice-recording',
            stream,
            audioCtx,
            sourceNode,
            processor,
            sink,
            chunks,
            sampleRate: audioCtx.sampleRate || 48000,
            scope,
            maxTimer: setTimeout(() => {
                if (ui.voiceInput === recording) stopVoiceInput({ transcribe: true });
            }, limitSec * 1000),
        };
        ui.voiceInput = recording;
        const btn = ui.byId('voice-input');
        btn.classList.add('is-recording');
        btn.setAttribute('aria-pressed', 'true');
        btn.setAttribute('aria-label', '停止语音输入');
        btn.title = '正在本地录音，再次点击结束并识别';
    }
    async function startVoiceInput() {
        if (ui.voiceInput) {
            if (ui.voiceInput.kind === 'sensevoice-recording') { stopVoiceInput({ transcribe: true }); return; }
            if (ui.voiceInput.kind === 'sensevoice-preparing') { stopVoiceInput({ cancelPreparation: true }); return; }
            if (ui.voiceInput.kind === 'sensevoice-transcribing') { ui.toast('正在本地识别语音，请稍候…'); return; }
            ui.stopVoiceInput();
            return;
        }
        if (ui.byId('message-text').disabled)
            return;
        const scope = {
            generation: core.state.identityGeneration,
            session: core.state.selectedSessionId,
            source: core.state.activeChatSource,
            conversation: core.state.selectedPhoneConversationId,
        };
        if (core.state.activeChatSource !== 'phone') {
            try {
                const status = await core.accessApi('/speech/status');
                if (scope.generation !== core.state.identityGeneration || scope.session !== core.state.selectedSessionId) return;
                if (status?.available) {
                    if (status.phase === 'ready' || status.phase === 'standby') {
                        await startLocalSenseVoiceRecording(scope, status.maxDurationSeconds);
                        return;
                    }
                    if (['checking', 'downloading', 'verifying', 'loading', 'waking'].includes(status.phase)) {
                        pollSpeechPreparation(status);
                        return;
                    }
                    const started = await core.accessApi('/speech/prepare', { method: 'POST', protectedWrite: true, body: { action: 'prepare' } });
                    if (started.phase === 'ready' || started.phase === 'standby') {
                        await startLocalSenseVoiceRecording(scope, started.maxDurationSeconds);
                        return;
                    }
                    pollSpeechPreparation(started);
                    return;
                }
            } catch { /* Fall back to browser SpeechRecognition if local SenseVoice endpoint is unavailable. */ }
        }
        const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!Recognition) {
            ui.toast('当前环境暂不支持语音输入');
            return;
        }
        const input = new Recognition();
        ui.voiceInput = input;
        input.lang = 'zh-CN';
        input.interimResults = false;
        input.onresult = (event) => {
            if (ui.voiceInput !== input) return;
            const text = [...event.results].map((result) => result[0]?.transcript || '').join('');
            if (text) insertVoiceTranscript(text, scope);
        };
        input.onerror = (event) => {
            if (ui.voiceInput === input && event.error !== 'aborted')
                ui.toast(event.error === 'not-allowed' ? '请允许浏览器使用麦克风后重试' : '语音输入未完成，请重试');
        };
        input.onend = () => {
            if (ui.voiceInput === input) {
                ui.voiceInput = null;
                ui.stopVoiceInput();
                ui.byId('message-text').focus();
            }
        };
        ui.byId('voice-input').classList.add('is-recording');
        ui.byId('voice-input').setAttribute('aria-pressed', 'true');
        ui.byId('voice-input').setAttribute('aria-label', '停止语音输入');
        try {
            input.start();
        }
        catch {
            ui.stopVoiceInput();
            ui.toast('无法开始语音输入，请重试');
        }
    }
    function takeSetupGrant() {
        const hash = window.location.hash;
        let grant = null;
        if (hash.startsWith('#setup=')) {
            try {
                grant = decodeURIComponent(hash.slice(7));
            }
            catch { /* Invalid grant remains unusable. */ }
        }
        if (hash.startsWith('#setup='))
            window.history.replaceState(null, '', window.location.pathname + window.location.search);
        return grant && /^[A-Za-z0-9_-]{16,256}$/.test(grant) ? grant : null;
    }
    function errorAt(id, message) {
        const element = ui.byId(id);
        element.textContent = message;
        element.hidden = !message;
        if (message && core.state.ownerId && ui.messageActions) {
            const feedback = ui.element('button', 'button secondary small', '反馈问题'); feedback.type = 'button';
            feedback.onclick = () => ui.messageActions.openFeedback(feedback); element.append(feedback);
        }
    }
    function toast(message, undo) {
        const element = ui.byId('toast');
        element.textContent = message;
        element.hidden = false;
        if (undo) {
            const button = ui.element('button', 'toast-undo', '撤销归档'); button.type = 'button';
            button.onclick = async () => { button.disabled = true; try { await undo(); element.hidden = true; }
                catch (error) { ui.toast(core.failureMessage(error)); } };
            element.append(button);
        }
        if (core.state.toastTimer)
            clearTimeout(core.state.toastTimer);
        core.state.toastTimer = setTimeout(() => { element.hidden = true; element.textContent = ''; }, undo ? 10000 : 5000);
    }
    function clearPasswords(...ids) {
        for (const id of ids) {
            const input = ui.byId(id);
            input.value = '';
            input.type = 'password';
            const reveal = document.querySelector(`.reveal[data-target="${id}"]`);
            if (reveal) {
                reveal.textContent = '显示';
                reveal.setAttribute('aria-label', '显示密码');
            }
        }
    }
    function setBusy(form, busy) {
        for (const control of form.querySelectorAll('input, button'))
            control.disabled = busy;
    }
    function updateAvailability() {
        const operation = ui.byId('operation-status');
        ui.byId('reset-operation').hidden = operation.hidden || !operation.textContent || core.state.reviewableRequests.size === 0;
        globalThis.WeftPanels?.update(workspaceContext());
        ui.messageActions?.refresh();
        const value = core.composerState(ui.readMessageDraft());
        ui.renderConversationUsage?.();
        ui.byId('show-phone').hidden = true;
        ui.byId('rail-phone').hidden = true;
        ui.byId('chat-intro').hidden = value.phoneChat || [...ui.byId('transcript').children].some(row=>!row.classList.contains('chat-spacer'));
        ui.byId('new-session').disabled = value.newSessionDisabled;
        ui.byId('new-temporary-session').disabled = value.newSessionDisabled;
        if (value.phoneChat) {
            ui.byId('temporary-chat-notice')?.setAttribute('hidden', '');
            ui.byId('temporary-composer-hint')?.setAttribute('hidden', '');
        }
        ui.byId('model-select').disabled = value.modelDisabled;
        ui.byId('model-trigger').disabled = !core.state.account || core.state.activeChatSource === 'phone';
        WeftModelLabel(ui.byId('model-label'), value.modelName);
        ui.byId('model-trigger').setAttribute('aria-label', `模型：${core.modelServicesView?.().modelName || value.modelName}`);
        if (ui.byId('model-trigger').disabled)
            ui.closeModelMenu();
        ui.byId('message-text').disabled = value.messageDisabled;
        ui.byId('message-text').placeholder = value.placeholder;
        ui.paintComposerExtras?.(value);
        ui.byId('voice-input').disabled = value.voiceDisabled;
        ui.byId('message-attachments').disabled = value.attachmentsDisabled;
        ui.byId('attachment-add').hidden = value.phoneChat;
        ui.byId('attachment-add').classList.toggle('is-disabled', value.attachmentsDisabled);
        ui.byId('attachment-add').setAttribute('aria-disabled', String(value.attachmentsDisabled));
        ui.byId('attachment-cancel').hidden = !value.attachmentBusy;
        ui.byId('attachment-cancel').disabled = !value.attachmentBusy;
        ui.byId('open-notepad').textContent = value.desktopText;
        ui.byId('open-notepad').disabled = value.desktopDisabled;
        const send = ui.byId('send-message');
        const stop = value.running && !ui.readMessageDraft().trim() && !core.currentAttachmentDrafts().length;
        globalThis.WeftMotion?.changed(send, String(stop), '160ms');
        send.disabled = stop ? value.cancelDisabled : value.sendDisabled;
        send.classList.toggle('is-stop', stop);
        send.dataset.action = stop ? 'stop' : 'send';
        send.setAttribute('aria-label', stop ? '停止回复' : '发送');
        send.title = stop ? '停止回复 · Esc' : '发送 · Enter；排队 · Ctrl/Cmd+Enter';
        send.replaceChildren(window.WeftIcons.create(stop ? 'stop' : 'send', 20));
        ui.renderContextUsage();
        ui.renderOptimisticMessages();
        renderModelHint(value);
        ui.renderTimeline();
        for (const waiting of ui.byId('transcript').querySelectorAll('.inline-waiting .inline-progress-text')) {
            waiting.textContent = core.processingStageLabel(core.state.sessions.find(row => row.sessionId === core.state.selectedSessionId)?.processing);
            waiting.classList.toggle('is-running', core.state.online);
        }
        WeftPopover.modelGate({missing:!!core.state.account && core.state.modelsKnown===true && !core.state.models.some(model=>model.configured!==false&&model.available!==false),
          field:ui.byId('message-text'),send,empty:!ui.byId('transcript').querySelector('.message'),content:ui.byId('chat-scroll'),composer:ui.byId('message-form').parentElement,openSettings:()=>ui.openSettings('models')});
        if (ui.byId('chat-scroll').classList.contains('needs-model-empty')) ui.byId('chat-intro').hidden=true;
    }
    function renderModelHint(value = core.composerState(ui.readMessageDraft())) {
        const hint=ui.byId('model-hint');
        hint.textContent=value.hint;
        hint.setAttribute('role','status');
        hint.hidden=!core.state.online || !value.hint || !ui.byId('approval-bar').hidden;
    }
    function startAssistantRefresh() {
        core.stopAssistantRefresh();
        core.startConnection(async () => {
            await core.refreshAssistant();
            await Promise.all([core.refreshHistory(), core.refreshConversationTasks(), core.refreshConversationApprovals(), core.refreshConversationQuestions()]);
            await core.offlineConnectionRestored?.();
        });
        core.state.refreshTimer = setInterval(() => {
            if (document.visibilityState === 'visible' && core.foreground() && core.state.currentView === 'assistant')
                void core.refreshAssistantOverview();
        }, core.polling.overview);
        let lastLiveRead=0;
        let ownedLiveTimer;
        const readLive = () => {
            lastLiveRead = Date.now();
            void core.refreshLiveConversation().then(result => {
                // A normal long wait renews without an idle gap. The timer
                // identity prevents a stopped/replaced loop from renewing.
                if (result?.immediateRenew && ['changed','unchanged'].includes(result.kind) &&
                    core.state.liveRefreshTimer === ownedLiveTimer && core.foreground() &&
                    document.visibilityState === 'visible' && core.state.currentView === 'assistant') readLive();
            }).catch(() => {});
        };
        core.state.liveRefreshTimer = setInterval(() => {
            const hasPendingSubmission = core.state.unresolvedSubmission || core.optimisticMessages().some(row => row.status === 'sending');
            if (document.visibilityState === 'visible' && core.foreground() && (core.historyReadAllowed() || hasPendingSubmission) && core.state.currentView === 'assistant' && !ui.byId('conversation-pane').hidden && (core.state.personalCapabilities?.replyStreaming===1 && (core.mainReplyActive?.() || core.state.turnStatus==='running' || (core.state.selectedChatId||core.state.selectedSessionId)&&Date.now()-lastLiveRead>=core.polling.idle) || core.state.unresolvedSubmission ||
                core.state.submitting || core.conversationRunning(core.state.selectedSessionId) ||
                core.optimisticMessages().some(row => ['sending', 'accepted'].includes(row.status))))
                readLive();
        }, core.polling.stream);
        ownedLiveTimer = core.state.liveRefreshTimer;
    }
    function showRegistration() {
        ui.byId('setup-title').textContent = core.state.setupGrant ? '设置这台电脑的原账户' : '注册新账户';
        ui.byId('setup-intro').textContent = core.state.setupGrant
            ? '这份本机设置链接只可使用一次。旧会话与资料仍归原账户。'
            : '每个人使用自己的账户和设备，资料与对话分别保存。';
        core.show('setup');
    }
    function cancelCloudLogin() {
        ui.cloudUi?.cancel();
    }
    function resetAccountControls() {
        ui.byId('account-model-key').value = '';
        if (ui.byId('account-model-dialog')?.open) ui.byId('account-model-dialog').close();
        ui.byId('pending-device-list').replaceChildren();
        ui.byId('pending-devices').hidden = true;
        ui.byId('pending-device-badge').hidden = true;
        ui.byId('profile-display-name').value = '';
        ui.byId('profile-avatar-file').value = '';
        ui.byId('profile-avatar-image').removeAttribute?.('src');
        ui.byId('profile-avatar-image').hidden = true;
        ui.byId('profile-avatar-placeholder').hidden = false;
        ui.byId('profile-avatar-status').textContent = '支持 PNG、JPEG 或 WebP，最多 128 KiB。选择后先预览，再保存。';
        ui.byId('profile-status').textContent = '';
        ui.errorAt('profile-error', '');
        ui.errorAt('revoke-error', '');
        ui.byId('profile-reload').hidden = true;
        ui.byId('logout-button').disabled = false;
        ui.setBusy(ui.byId('password-form'), false);
        ui.byId('revoke-confirm').disabled = false;
    }
    function resetIdentityControls() {
        ui.closeBodyView?.();
        ui.closeChatDirectory?.();
        globalThis.WeftPanels?.reset();
        globalThis.WeftMotion?.resetIdentity();
        ui.byId('account-name').textContent = '';
        ui.byId('rail-account-name').textContent = '我的账户';
        ui.byId('rail-avatar-image').removeAttribute('src');
        ui.byId('rail-avatar-image').hidden = true;
        ui.byId('rail-avatar-initial').textContent = 'W';
        ui.byId('rail-avatar-initial').hidden = false;
        ui.byId('account-menu-name').textContent = '';
        ui.byId('account-menu-email').textContent = '';
        ui.byId('account-menu-usage').textContent = '';
        ui.byId('settings-usage-strip')?.replaceChildren();
        ui.byId('device-list').replaceChildren();
        if (ui.byId('password-dialog').open)
            ui.byId('password-dialog').close();
        if (ui.byId('revoke-dialog').open)
            ui.byId('revoke-dialog').close();
    }
    function resetConversationControls() {
        ui.byId('timeline-status').textContent = '';
        if (ui.byId('question-bar')) { ui.byId('question-bar').hidden = true; ui.byId('question-bar').replaceChildren(); delete ui.byId('question-bar').dataset.signature; }
        ui.byId('approval-bar').hidden = true; ui.byId('approval-bar').replaceChildren(); delete ui.byId('approval-bar').dataset.signature;
        ui.byId('transcript').replaceChildren();
        ui.byId('session-list').replaceChildren();
        ui.byId('assistant-title').textContent = '新对话';
        ui.byId('projects-list').replaceChildren();
        ui.byId('project-register-form').hidden = true;
        ui.byId('browser-workspace-form').hidden = true;
        ui.byId('phone-conversations').replaceChildren();
        ui.byId('phone-history').replaceChildren();
        ui.byId('phone-pane').hidden = true;
        ui.resetOtherDeviceInstall();
        ui.byId('message-text').value = '';
        ui.byId('message-attachments').value = '';
    }
    let accountHelp;
    function closeAccountMenu() {
        accountHelp?.close(false); accountHelp = null;
        globalThis.WeftPopover.hide(ui.byId('account-menu'));
        ui.byId('account-menu-trigger').setAttribute('aria-expanded', 'false');
    }
    function stopCloudPairing() {
        ui.cloudUi?.stopPairing();
        ui.stopAccountPairing?.();
    }
    function paintScreen(view) {
        void ui.checkCloudBackupPrompt?.();
        if (view === 'login') ui.restoreLoginView?.();
        const wasMemory=ui.motionView==='memory';
        if (wasMemory && view!=='memory') ui.closeSyncedMemory?.();
        for (const name of ui.views)
            ui.byId(`${name}-view`).hidden = name !== view && !(['account', 'memory'].includes(view) && name === 'assistant');
        const retainedWorkspace=view==='assistant'&&['account','memory'].includes(ui.motionView);
        if (ui.motionView !== view&&!retainedWorkspace) globalThis.WeftMotion?.enter(ui.byId(`${view}-view`), view === 'account' || view === 'memory' ? 'enter-fade' : 'view-enter');
        ui.motionView = view;
        document.body.classList.toggle('assistant-active', ['assistant', 'account', 'memory'].includes(view));
        if (view === 'account') {
            ui.showSettingsDialog?.(); ui.byId('assistant-view').setAttribute('aria-hidden', 'true');
        } else {
            ui.byId('assistant-view').setAttribute('aria-hidden', 'false'); ui.hideSettingsDialog?.();
        }
        document.body.classList.toggle('memory-open',view==='memory');
        ui.byId('rail-memory').setAttribute('aria-current',view==='memory'?'page':'false');
        if(view==='memory'){
            document.dispatchEvent(new CustomEvent('weftmate:fixed-page',{detail:'memory'}));
            ui.byId('conversation-pane').hidden=true;ui.byId('assistant-title').textContent='记忆';
        }else if(wasMemory)ui.byId('conversation-pane').hidden=false;
        document.body.classList.toggle('cloud-auth-active', view === 'login' || view === 'cloud-wait');
    }
    let workspaceFolderKey, workspaceFolderPath;
    function workspaceContext() {
        const selected = core.state.sessions.find(row => row.sessionId === core.state.selectedSessionId);
        const project = core.currentFolderProject?.();
        const folderKey = `${core.state.identityGeneration}/${project?.projectId}/${project?.revision}`;
        if(folderKey !== workspaceFolderKey) {
            workspaceFolderKey = folderKey; workspaceFolderPath = project?.rootPath || null;
            if(project && globalThis.weftmateDesktop?.projectFolderInfo && !core.remoteComputerSelected?.())
                void globalThis.weftmateDesktop.projectFolderInfo(project.projectId).then(info => {
                    if(folderKey === workspaceFolderKey) {workspaceFolderPath=info?.rootPath || null;globalThis.WeftPanels.update(workspaceContext());}
                }).catch(()=>{});
        }
        return { ownerId: core.state.ownerId, identityGeneration: core.state.identityGeneration,
            conversationId: core.state.newConversation ? `draft:${core.state.newConversationId}` : core.state.activeChatSource === 'phone' ? `phone:${core.state.selectedPhoneConversationId}` : core.state.selectedChatId || selected?.chatId || core.state.selectedSessionId || null, sessionId: core.state.selectedSessionId,
            mode: core.currentConversationMode?.() || 'chat', computerId: core.currentExecutionComputer?.() || core.state.hostId,
            projectId: project?.projectId || null, workDir: workspaceFolderPath };
    }
    function mountBootWormhole() {
        const view = document.getElementById('loading-view');
        const canvas = document.getElementById('boot-wormhole-canvas');
        if (!view || !canvas || canvas.dataset.wormholeBound) return;
        canvas.dataset.wormholeBound = '1';
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const reduced = matchMedia('(prefers-reduced-motion: reduce)');
        const darkQuery = matchMedia('(prefers-color-scheme: dark)');

        // Volumetric 3D Luminous Weft (织语 · 纬光穿梭) — mirrors Stage-1 startup splash seamlessly
        const RIBBON_COUNT = 28;
        const RIBBON_STEPS = 24;
        const Z_MAX = 11.5;
        const Z_MIN = 0.22;
        const ribbons = Array.from({ length: RIBBON_COUNT }, (_, i) => ({
            angle: (i / RIBBON_COUNT) * Math.PI * 2,
            dir: i % 2 === 0 ? 1 : -1,
            radial: 0.78 + (i % 4) * 0.14,
            waveFreq: 0.55 + (i % 5) * 0.12,
            waveAmp: 0.12 + (i % 3) * 0.06,
            phase: (i * 1.17) % (Math.PI * 2),
            pulseOffset: i / RIBBON_COUNT,
            tone: i % 4,
            weight: i % 3 === 0 ? 1.45 : 0.9,
        }));
        const MOTES = 155;
        const motes = Array.from({ length: MOTES }, (_, i) => ({
            angle: (i / MOTES) * Math.PI * 2 + (Math.random() - 0.5) * 0.45,
            z: Z_MIN + Math.random() * (Z_MAX - Z_MIN),
            radial: 0.62 + Math.random() * 0.78,
            speed: 2.1 + Math.random() * 2.8,
            dir: i % 2 === 0 ? 1 : -1,
            tone: i % 4,
            bokeh: i % 7 === 0,
            size: i % 7 === 0 ? (3.2 + Math.random() * 4.5) : (0.7 + Math.random() * 1.1),
        }));

        let width = 0, height = 0, dpr = 1, raf = 0, last = performance.now(), elapsed = 0;
        let arriving = false, arriveAt = 0, arrivalOverlay = null, arrivalTimer = 0;
        const ARRIVE_MS = 640;
        const resize = () => {
            dpr = Math.min(window.devicePixelRatio || 1, 2);
            width = canvas.clientWidth || window.innerWidth;
            height = canvas.clientHeight || window.innerHeight;
            canvas.width = Math.max(1, Math.round(width * dpr));
            canvas.height = Math.max(1, Math.round(height * dpr));
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        const projectWeft = (angle, z, radial, dir, waveFreq, waveAmp, phase, fx, fy, focal, bendX, bendY, t, spread) => {
            const invZ = 1 / Math.max(0.14, z);
            const depth = z / Z_MAX;
            const ripple = Math.sin(z * waveFreq - t * 2.1 + phase) * waveAmp;
            const theta = angle + dir * (z * 0.24 + t * 0.22) + ripple;
            const r = (1.85 * radial * spread + ripple * 0.35) * (0.42 + depth * 0.68);
            const wx = Math.cos(theta) * r + bendX * depth * depth;
            const wy = Math.sin(theta) * r * 0.86 + bendY * depth * depth;
            return { x: fx + wx * focal * invZ, y: fy + wy * focal * invZ };
        };
        const finishArrival = () => {
            arriving = false;
            if (arrivalTimer) { clearTimeout(arrivalTimer); arrivalTimer = 0; }
            if (raf) { cancelAnimationFrame(raf); raf = 0; }
            if (arrivalOverlay) {
                view.prepend(canvas);
                arrivalOverlay.remove();
                arrivalOverlay = null;
            }
            const appView = document.getElementById('assistant-view');
            if (appView) appView.classList.remove('wm-wormhole-emerge');
        };
        const render = (now) => {
            if (view.hidden && !arriving) { raf = 0; return; }
            const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
            last = now;
            const arriveP = arriving ? Math.min(1, Math.max(0, (now - arriveAt) / ARRIVE_MS)) : 0;
            const easeArrive = 1 - Math.pow(1 - arriveP, 3);
            if (!reduced.matches) elapsed += dt * (arriving ? (1 + easeArrive * 2.6) : 1);
            if (!width || !height) resize();

            const themeAttr = document.documentElement.dataset.theme;
            const dark = themeAttr ? themeAttr === 'dark' : darkQuery.matches;
            const maxDim = Math.hypot(width, height);
            // Smoothly unfurl golden-ratio focal convergence toward center during arrival parting
            const fx = width * (0.62 - easeArrive * 0.12 + Math.sin(elapsed * 0.26) * 0.02 * (1 - easeArrive));
            const fy = height * (0.47 + easeArrive * 0.03 + Math.cos(elapsed * 0.21) * 0.022 * (1 - easeArrive));
            const focal = Math.min(width, height) * (0.62 + easeArrive * 0.44);
            const bendX = Math.sin(elapsed * 0.34) * 1.1 * (1 - easeArrive);
            const bendY = Math.cos(elapsed * 0.27) * 0.72 * (1 - easeArrive);
            const spread = 1 + easeArrive * 0.65;

            const bg = ctx.createRadialGradient(fx, fy, 16, width * 0.5, height * 0.5, maxDim * 0.92);
            if (dark) {
                bg.addColorStop(0, '#0d1832');
                bg.addColorStop(0.28, '#080e1f');
                bg.addColorStop(0.62, '#05070f');
                bg.addColorStop(1, '#030409');
            } else {
                bg.addColorStop(0, '#ffffff');
                bg.addColorStop(0.32, '#f5f8fe');
                bg.addColorStop(0.68, '#ecf2fa');
                bg.addColorStop(1, '#e4ecf7');
            }
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, width, height);

            const sweepA = ctx.createRadialGradient(fx - width * 0.08, fy - height * 0.05, 10, fx, fy, maxDim * 0.54);
            const sweepB = ctx.createRadialGradient(fx + width * 0.12, fy + height * 0.1, 10, fx + width * 0.06, fy + height * 0.06, maxDim * 0.48);
            if (dark) {
                sweepA.addColorStop(0, 'rgba(59, 130, 246, 0.24)');
                sweepA.addColorStop(0.45, 'rgba(37, 99, 235, 0.08)');
                sweepA.addColorStop(1, 'rgba(0, 0, 0, 0)');
                sweepB.addColorStop(0, 'rgba(139, 92, 246, 0.16)');
                sweepB.addColorStop(0.45, 'rgba(56, 189, 248, 0.055)');
                sweepB.addColorStop(1, 'rgba(0, 0, 0, 0)');
            } else {
                sweepA.addColorStop(0, 'rgba(37, 99, 235, 0.12)');
                sweepA.addColorStop(0.48, 'rgba(56, 189, 248, 0.055)');
                sweepA.addColorStop(1, 'rgba(255, 255, 255, 0)');
                sweepB.addColorStop(0, 'rgba(99, 102, 241, 0.085)');
                sweepB.addColorStop(0.5, 'rgba(147, 197, 253, 0.04)');
                sweepB.addColorStop(1, 'rgba(255, 255, 255, 0)');
            }
            ctx.fillStyle = sweepA; ctx.fillRect(0, 0, width, height);
            ctx.fillStyle = sweepB; ctx.fillRect(0, 0, width, height);

            const darkSilk = ['96, 165, 250', '125, 211, 252', '167, 139, 250', '226, 238, 255'];
            const lightSilk = ['37, 99, 235', '14, 165, 233', '99, 102, 241', '71, 85, 105'];
            const silkPalette = dark ? darkSilk : lightSilk;

            ctx.save();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            for (let i = 0; i < ribbons.length; i++) {
                const r = ribbons[i];
                const pts = [];
                for (let s = 0; s <= RIBBON_STEPS; s++) {
                    const z = Z_MAX - (s / RIBBON_STEPS) * (Z_MAX - Z_MIN);
                    pts.push(projectWeft(r.angle, z, r.radial, r.dir, r.waveFreq, r.waveAmp, r.phase, fx, fy, focal, bendX, bendY, elapsed, spread));
                }
                const p0 = pts[0], pEnd = pts[pts.length - 1];
                const rgb = silkPalette[r.tone];
                const pulsePos = (elapsed * 0.34 + r.pulseOffset) % 1;
                const pLo = Math.max(0.06, pulsePos - 0.16);
                const pHi = Math.min(0.96, pulsePos + 0.16);

                const haloGrad = ctx.createLinearGradient(p0.x, p0.y, pEnd.x, pEnd.y);
                const haloA = (dark ? 0.13 : 0.085) * (1 + easeArrive * 0.35);
                haloGrad.addColorStop(0, `rgba(${rgb}, 0)`);
                haloGrad.addColorStop(pLo, `rgba(${rgb}, ${(haloA * 0.45).toFixed(3)})`);
                haloGrad.addColorStop(pulsePos, `rgba(${rgb}, ${haloA.toFixed(3)})`);
                haloGrad.addColorStop(pHi, `rgba(${rgb}, ${(haloA * 0.45).toFixed(3)})`);
                haloGrad.addColorStop(1, `rgba(${rgb}, 0)`);

                ctx.beginPath();
                ctx.moveTo(pts[0].x, pts[0].y);
                for (let s = 1; s < pts.length; s++) {
                    const prev = pts[s - 1], cur = pts[s];
                    ctx.quadraticCurveTo(prev.x, prev.y, (prev.x + cur.x) * 0.5, (prev.y + cur.y) * 0.5);
                }
                ctx.strokeStyle = haloGrad;
                ctx.lineWidth = r.weight * (5.2 + easeArrive * 1.8);
                ctx.stroke();

                const coreGrad = ctx.createLinearGradient(p0.x, p0.y, pEnd.x, pEnd.y);
                const baseA = dark ? 0.18 : 0.13;
                const peakA = dark ? 0.72 : 0.44;
                const brightRgb = dark ? '240, 247, 255' : rgb;
                coreGrad.addColorStop(0, `rgba(${rgb}, 0)`);
                coreGrad.addColorStop(pLo, `rgba(${rgb}, ${baseA.toFixed(3)})`);
                coreGrad.addColorStop(pulsePos, `rgba(${brightRgb}, ${peakA.toFixed(3)})`);
                coreGrad.addColorStop(pHi, `rgba(${rgb}, ${baseA.toFixed(3)})`);
                coreGrad.addColorStop(1, `rgba(${rgb}, 0)`);
                ctx.strokeStyle = coreGrad;
                ctx.lineWidth = r.weight;
                ctx.stroke();
            }
            ctx.restore();

            // Twin-ring optical caustic bloom
            const ringShift = (18 + Math.sin(elapsed * 0.9) * 2.5) * (1 + easeArrive * 1.6);
            const ringRad = 42 * (1 + easeArrive * 1.15);
            const drawCausticRing = (ox, oy, rad, colorStr) => {
                const g = ctx.createRadialGradient(ox, oy, rad * 0.62, ox, oy, rad * 1.45);
                g.addColorStop(0, 'rgba(0,0,0,0)');
                g.addColorStop(0.52, colorStr);
                g.addColorStop(1, 'rgba(0,0,0,0)');
                ctx.fillStyle = g;
                ctx.beginPath();
                ctx.arc(ox, oy, rad * 1.45, 0, Math.PI * 2);
                ctx.fill();
            };
            if (dark) {
                drawCausticRing(fx - ringShift, fy, ringRad, 'rgba(226, 238, 255, 0.12)');
                drawCausticRing(fx + ringShift, fy, ringRad, 'rgba(96, 165, 250, 0.18)');
            } else {
                drawCausticRing(fx - ringShift, fy, ringRad, 'rgba(15, 23, 42, 0.05)');
                drawCausticRing(fx + ringShift, fy, ringRad, 'rgba(37, 99, 235, 0.095)');
            }

            const warpBoost = arriving ? (1 + easeArrive * 4.2) : 1;
            for (let i = 0; i < motes.length; i++) {
                const m = motes[i];
                if (!reduced.matches) {
                    m.z -= m.speed * warpBoost * dt;
                    if (m.z <= Z_MIN) {
                        m.z = Z_MAX - Math.random() * 1.1;
                        m.angle = Math.random() * Math.PI * 2;
                        m.radial = 0.62 + Math.random() * 0.78;
                    }
                }
                const norm = (m.z - Z_MIN) / (Z_MAX - Z_MIN);
                const pHead = projectWeft(m.angle, m.z, m.radial, m.dir, 0.6, 0.1, i, fx, fy, focal, bendX, bendY, elapsed, spread);
                const dist = Math.hypot(pHead.x - fx, pHead.y - fy);
                if (dist < 18 || dist > maxDim * 1.25) continue;

                const rgb = silkPalette[m.tone];
                const depthFade = Math.min(1, (1 - norm) * 1.8) * Math.min(1, norm * 5.2);
                if (m.bokeh) {
                    const radius = m.size * (0.5 + (1 - norm) * 2.6);
                    const alpha = depthFade * (dark ? 0.34 : 0.2);
                    if (alpha <= 0.01) continue;
                    const orb = ctx.createRadialGradient(pHead.x, pHead.y, 0, pHead.x, pHead.y, radius);
                    orb.addColorStop(0, `rgba(${dark ? '248, 250, 252' : rgb}, ${alpha.toFixed(3)})`);
                    orb.addColorStop(0.45, `rgba(${rgb}, ${(alpha * 0.45).toFixed(3)})`);
                    orb.addColorStop(1, `rgba(${rgb}, 0)`);
                    ctx.fillStyle = orb;
                    ctx.beginPath();
                    ctx.arc(pHead.x, pHead.y, radius, 0, Math.PI * 2);
                    ctx.fill();
                } else {
                    const zTail = Math.min(Z_MAX, m.z + (0.42 + (1 - norm) * 1.15) * (arriving ? (1 + easeArrive * 1.6) : 1));
                    const pTail = projectWeft(m.angle, zTail, m.radial, m.dir, 0.6, 0.1, i, fx, fy, focal, bendX, bendY, elapsed, spread);
                    const alpha = depthFade * (dark ? 0.85 : 0.46);
                    if (alpha <= 0.015) continue;
                    const grad = ctx.createLinearGradient(pTail.x, pTail.y, pHead.x, pHead.y);
                    grad.addColorStop(0, `rgba(${rgb}, 0)`);
                    grad.addColorStop(0.7, `rgba(${rgb}, ${(alpha * 0.5).toFixed(3)})`);
                    grad.addColorStop(1, `rgba(${dark ? '255, 255, 255' : rgb}, ${alpha.toFixed(3)})`);
                    ctx.beginPath();
                    ctx.moveTo(pTail.x, pTail.y);
                    ctx.lineTo(pHead.x, pHead.y);
                    ctx.lineWidth = m.size * (0.45 + (1 - norm) * 1.2);
                    ctx.lineCap = 'round';
                    ctx.strokeStyle = grad;
                    ctx.stroke();
                }
            }

            if (arriving && arriveP >= 1) { finishArrival(); return; }
            if (!reduced.matches && !document.hidden && (!view.hidden || arriving)) raf = requestAnimationFrame(render);
            else raf = 0;
        };
        const start = () => { if (!raf && !view.hidden) { finishArrival(); resize(); last = performance.now(); raf = requestAnimationFrame(render); } };
        const stop = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };
        let wasVisible = !view.hidden;
        const triggerArrival = () => {
            if (reduced.matches || document.hidden) { stop(); return; }
            finishArrival();
            arriving = true;
            arriveAt = performance.now();
            const overlay = document.createElement('div');
            overlay.className = 'wm-wormhole-arrival';
            overlay.setAttribute('aria-hidden', 'true');
            const sigClone = view.querySelector('.wm-editorial-sig')?.cloneNode(true);
            overlay.append(canvas);
            if (sigClone) overlay.append(sigClone);
            document.body.append(overlay);
            arrivalOverlay = overlay;
            const appView = document.getElementById('assistant-view');
            if (appView && !appView.hidden) {
                appView.classList.remove('wm-wormhole-emerge');
                void appView.offsetWidth;
                appView.classList.add('wm-wormhole-emerge');
            }
            resize();
            last = performance.now();
            raf = requestAnimationFrame(render);
            arrivalTimer = setTimeout(finishArrival, ARRIVE_MS + 60);
        };
        new MutationObserver(() => {
            const nowVisible = !view.hidden;
            if (wasVisible && !nowVisible) triggerArrival();
            else if (nowVisible) start();
            wasVisible = nowVisible;
        }).observe(view, { attributes: true, attributeFilter: ['hidden'] });
        window.addEventListener('resize', () => { if (!view.hidden || arriving) resize(); });
        document.addEventListener('visibilitychange', () => document.hidden ? stop() : start());
        start();
    }
    function mountShell() {
        mountBootWormhole();
        ui.byId('account-menu-trigger').setAttribute('aria-label', '账户菜单');
        const menu = ui.byId('account-menu');
        menu.setAttribute('aria-label', '账户选项'); menu.setAttribute('role', 'region');
        const identity = ui.element('div', 'account-menu-identity');
        const name = ui.element('strong'), email = ui.element('span', 'muted'); name.id = 'account-menu-name'; email.id = 'account-menu-email'; identity.append(name, email);
        const usage = ui.element('div', 'account-usage-strip'); usage.setAttribute('role', 'status');
        usage.id = 'account-menu-usage';
        menu.prepend(identity, usage);
        ui.byId('rail-account').append(ui.element('kbd', 'account-menu-key', 'Ctrl+,'));
        ui.byId('rail-account').setAttribute('aria-label', '设置');
        const add = (label, icon, run) => { const button = ui.element('button', 'rail-link'); button.type = 'button';
            button.append(globalThis.WeftIcons.create(icon, 16), ui.element('span', '', label));
            button.onclick = () => { closeAccountMenu(); run(); }; menu.append(button); return button; };
        const usageLink = add('用量详情', 'chart', () => ui.openSettings('usage'));
        identity.after(usageLink); usageLink.append(usage);
        const help = ui.element('button', 'rail-link account-help', '帮助'); help.type = 'button';
        help.prepend(globalThis.WeftIcons.create('info', 16)); help.append(globalThis.WeftIcons.create('right', 16)); menu.append(help);
        help.setAttribute('aria-label', '帮助'); help.setAttribute('aria-haspopup', 'menu'); help.setAttribute('aria-expanded', 'false');
        const openHelp = () => {
            if (accountHelp) { accountHelp.close(); accountHelp = null; return; }
            accountHelp = globalThis.WeftPopover.openMenu(help, [
                {name:'新功能',icon:'sync',action:()=>{closeAccountMenu();ui.openReleases();}},
                {name:'键盘快捷键',icon:'keyboard',action:()=>{closeAccountMenu();ui.openShortcuts();}},
                {name:'用户指南',icon:'info',action:()=>{closeAccountMenu();ui.openHelp();}},
            ], {label:'帮助',onClose:()=>{accountHelp=null;}});
            accountHelp.menu.classList.add('account-help-menu');
            globalThis.WeftPopover.position(accountHelp.menu, help, {side:'right'});
        };
        help.addEventListener('click', openHelp);
        help.addEventListener('keydown', event => { if (event.key === 'ArrowRight') { event.preventDefault(); openHelp(); } });
        new MutationObserver(() => { if (menu.hidden) { accountHelp?.close(false); accountHelp = null; } }).observe(menu, {attributes:true,attributeFilter:['hidden']});
        // Memory moves into the fixed navigation; devices stay in settings; help submenu replaces the legacy help button.
        ui.byId('rail-devices').hidden = true;
        const legacyHelp = ui.byId('rail-help');
        if (legacyHelp) legacyHelp.hidden = true;
        const logout = add('退出登录', 'logout', () => {
            const token = core.accountToken(), dialog = ui.element('dialog', 'dialog confirm-dialog'); dialog.setAttribute('aria-label', '退出登录');
            const body = ui.element('div', 'dialog-body'); body.append(ui.element('h2', '', '退出当前设备？'), ui.element('p', '', '退出后需要重新登录。电脑上的对话与文件会保留。'));
            const cancel = ui.element('button', 'button secondary', '取消'); cancel.onclick = () => dialog.close();
            const confirm = ui.element('button', 'button primary', '确认退出'); confirm.onclick = () => {
                dialog.close();
                if (!core.accountIdentityCurrent(token)) return;
                if (core.state.cloudAuth?.mode === 'authenticated') void core.cloudLogout().catch(error => ui.toast(core.cloudError(error)));
                else ui.byId('logout-button').click();
            };
            const footer = ui.element('div', 'dialog-footer'); footer.append(cancel, confirm); dialog.append(body, footer);
            dialog.onclose = () => { dialog.remove(); ui.byId('account-menu-trigger').focus(); }; document.body.append(dialog); dialog.showModal(); cancel.focus();
        });
        logout.classList.add('account-logout');
        const login = add('登录以使用远程访问', 'account', () => core.startCloudJourney());
        ui.byId('account-menu-trigger').addEventListener('click', async () => {
            accountHelp?.close(false); accountHelp = null;
            const authenticated = core.state.cloudAuth?.mode === 'authenticated' || core.state.device?.authKind !== 'desktop';
            logout.hidden = !authenticated; login.hidden = authenticated;
            name.textContent = core.resolveRememberedCallName?.() || core.profileName();
            email.textContent = WeftUiCore.accountLabel(core.state.account || {},core.state.cloudAuth?.mode === 'authenticated' ? core.state.cloudAuth.email : '');
            usage.replaceChildren(WeftControls.skeleton({rows:1,compact:true}));
            const token = core.accountToken();
            try { const text = await core.loadUsageStrip(); if (text && core.accountIdentityCurrent(token) && !menu.hidden) usage.textContent = text.split(' · ')[0]; }
            catch { if (core.accountIdentityCurrent(token) && !menu.hidden) usage.textContent = '暂不可用'; }
        });
        menu.addEventListener('keydown', event => {
            const buttons = [...menu.querySelectorAll('button,summary')].filter(button => button.getClientRects().length), index = buttons.indexOf(document.activeElement);
            if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                event.preventDefault(); buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
            }
        });
        core.state.setupGrant = ui.takeSetupGrant();
        ui.byId('account-back').addEventListener('click', () => { ui.resetProfileDraft(); core.state.deviceEditing = null; void core.enterAssistant(); });
        ui.byId('rail-account').addEventListener('click', core.openAccount);
        ui.byId('show-account').addEventListener('click', core.openAccount);
        ui.byId('rail-open').addEventListener('click', () => {
            if (window.WeftDesktop) {
                window.WeftDesktop.toggleRail();
                return;
            }
            window.WeftDesktop?.toggleRail(false);
            ui.byId('session-rail').classList.add('is-open');
            ui.byId('rail-backdrop').hidden = false;
            ui.byId('rail-open').setAttribute('aria-expanded', 'true');
        });
        ui.byId('chat-scroll').addEventListener('scroll', () => {
            if (!ui.conversationScroll?.pinned && ui.byId('chat-scroll').scrollTop < 40)
                void core.loadOlderHistory();
        });

        ui.byId('rail-backdrop').addEventListener('click', ui.closeRail);
        window.WeftDesktop?.init({ renderSessions: ui.renderSessions, openAccount: core.openAccount, sendDraft: core.sendDraft, addFiles: core.addAttachmentFiles,
            stop: core.stopCurrentTurn, isAssistant: () => core.state.currentView === 'assistant', openSearch: () => ui.openSearch?.(), openShortcuts: () => ui.openShortcuts?.(), resources: core.loadConversationResources, openResource: ui.openConversationResource });
        if (window.WeftDesktop)
            setInterval(() => {
                if (core.state.currentView === 'assistant' && core.state.turnStatus === 'running')
                    ui.renderTurnStatus();
            }, 1000);
        ui.byId('open-notepad').addEventListener('click', async () => {
            const blocker = core.desktopBlocker();
            if (blocker) {
                ui.showConversation();
                if (blocker.commandId && !core.state.tasks.some((item) => item.commandId === blocker.commandId)) {
                    try {
                        const payload = await core.readCommand(blocker.commandId);
                        if (payload.command) {
                            core.state.tasks.unshift(payload.command);
                            ui.renderConversationTasks();
                            ui.updateAvailability();
                        }
                    }
                    catch { /* The task pane can still show its cached record or refresh state. */ }
                }
                return;
            }
            if (core.state.capabilities?.desktopOpenApp?.available !== true ||
                !core.state.capabilities.desktopOpenApp.appIds?.includes('notepad'))
                return;
            await core.submitCommand('desktop.open_app', { appId: 'notepad' });
        });
        ui.byId('reset-operation').addEventListener('click', () => {
            const requestId = core.state.reviewRequestId;
            if (!requestId)
                return;
            if (requestId)
                core.forgetMarker(requestId);
            ui.byId('message-text').value = '';
            core.operation('请先核对原请求，再重新输入你的目标。', false, requestId);
            ui.updateAvailability();
        });
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && !ui.byId('assistant-view').hidden)
                void core.refreshAssistantOverview();
            else if (document.visibilityState === 'visible' && !ui.byId('memory-view').hidden)
                void core.openMemory();
        });
        window.addEventListener('online', () => {
            if (!ui.byId('assistant-view').hidden)
                void core.refreshAssistantOverview();
        });
        window.addEventListener('hashchange', () => {
            const grant = ui.takeSetupGrant();
            if (grant) {
                core.state.setupGrant = grant;
                void core.load();
            }
        });
        globalThis.WeftDesktopUI?.init({ error: ui.toast, readyForFiles: () => !!core.state.account && !!core.state.csrfToken && !core.state.submitting,
            receiveFiles: payload => ui.receiveWindowsSendTo(payload), openConversation: async (sessionId, approvalId) => {
                await core.enterAssistant();
                await core.refreshSessions();
                await core.selectSession(sessionId);
                if (approvalId) {
                    await core.refreshConversationApprovals();
                    const card = ui.byId('approval-bar').querySelector(`[data-conversation-approval="${CSS.escape(approvalId)}"]`);
                    const detail = card?.querySelector('details'); if (detail) detail.open = true;
                    card?.querySelector('summary')?.focus({preventScroll:true});
                }
            } });
        void core.load();
        setInterval(() => {
            if (core.state.account && document.visibilityState === 'visible' && core.foreground())
                void core.refreshPendingDevices();
        }, core.polling.presence);
    }
    return { workspaceContext, updateModelPicker, paintConnection, paintOperation, clearOperation, approvalModeReadFailed, closeModelMenu, openModelMenu, stopVoiceInput, startVoiceInput, takeSetupGrant, errorAt, toast, clearPasswords, setBusy, updateAvailability, renderModelHint, startAssistantRefresh, showRegistration, cancelCloudLogin, resetAccountControls, resetIdentityControls, resetConversationControls, closeAccountMenu, stopCloudPairing, paintScreen, mountShell };
};
