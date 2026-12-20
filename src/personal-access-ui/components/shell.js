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
    function setVoiceRecordingIndicator(level = 0) {
        const btn = ui.byId('voice-input');
        if (btn) btn.style.setProperty('--voice-level', String(Math.min(1, Math.max(0, level)).toFixed(2)));
    }
    function resetVoiceButton() {
        const btn = ui.byId('voice-input');
        if (!btn) return;
        btn.classList.remove('is-recording', 'is-preparing');
        btn.style.removeProperty('--voice-level');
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
    let voiceInputStartSeq = 0;
    function stopVoiceInput(options = {}) {
        voiceInputStartSeq++;
        if (!options.transcribe && !options.cancelPreparation) {
            ui.closeVoiceCall?.();
            globalThis.WeftVoice?.stopPlayback?.();
        }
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
            clearInterval(input.partialTimer);
            input.stopped = true;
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
                    if (rms >= 0.004) voicedChunks += 1;
                }
                if (voicedChunks < 1) { ui.toast('没有录到声音，请检查「设置 → 语音与朗读」中的麦克风设备'); return; }
                const audioBase64 = encodePcm16MonoWavBase64(input.chunks, input.sampleRate);
                if (!audioBase64) { ui.toast('没有录到声音，请再试一次'); return; }
                const transcribing = { kind: 'sensevoice-transcribing', aborted: false };
                ui.voiceInput = transcribing;
                const btn = ui.byId('voice-input');
                btn.classList.add('is-preparing');
                btn.setAttribute('aria-label', '正在润色识别文字');
                btn.title = '正在由模型校对识别文字…';
                const applyDraft = (finalText) => {
                    if (!finalText || input.scope.generation !== core.state.identityGeneration || input.scope.session !== core.state.selectedSessionId ||
                        input.scope.source !== core.state.activeChatSource || input.scope.conversation !== core.state.selectedPhoneConversationId) return;
                    const field = ui.byId('message-text');
                    const base = input.baseDraft || '';
                    const join = base && !/\s$/.test(base) ? ' ' : '';
                    field.value = `${base}${join}${finalText}`;
                    ui.updateAvailability();
                    field.focus();
                };
                void core.accessApi('/speech/transcribe', {
                    method: 'POST',
                    protectedWrite: true,
                    body: { audioBase64, language: 'zh', partial: false, llmPolish: true, sessionId: core.state.selectedSessionId || '' },
                    timeoutMs: 130000,
                }).then((result) => {
                    if (ui.voiceInput === transcribing) { ui.voiceInput = null; resetVoiceButton(); }
                    if (transcribing.aborted) return;
                    const text = String(result?.text || '').trim();
                    if (text) applyDraft(text);
                    else if (!input.lastPartialText) ui.toast('未识别出清晰文字，请靠近麦克风再试一次');
                }).catch((error) => {
                    if (ui.voiceInput === transcribing) { ui.voiceInput = null; resetVoiceButton(); }
                    if (!transcribing.aborted) ui.toast(core.failureMessage?.(error) || '语音识别未完成，请重试');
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
    async function startLocalSenseVoiceRecording(scope, maxDurationSeconds, startSeq) {
        if (!navigator.mediaDevices?.getUserMedia) {
            ui.toast('当前环境无法访问麦克风');
            return;
        }
        let stream;
        try {
            const audioConstraints = globalThis.WeftVoice?.getAudioInputConstraints?.()
                || { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
            stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
        } catch (error) {
            if (startSeq === voiceInputStartSeq) {
                ui.toast(error?.name === 'NotAllowedError' ? '请允许应用使用麦克风后重试' : '无法打开麦克风，请在「设置 → 语音与朗读」选择麦克风设备');
            }
            return;
        }
        if (startSeq !== voiceInputStartSeq || ui.voiceInput || core.state.currentView !== 'assistant' ||
            scope.generation !== core.state.identityGeneration || scope.session !== core.state.selectedSessionId ||
            scope.source !== core.state.activeChatSource || scope.conversation !== core.state.selectedPhoneConversationId) {
            stream.getTracks().forEach((t) => t.stop());
            return;
        }
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) {
            stream.getTracks().forEach((t) => t.stop());
            ui.toast('当前环境不支持本地录音');
            return;
        }
        const audioCtx = new AudioCtx();
        if (audioCtx.state === 'suspended') {
            try { await audioCtx.resume(); } catch { /* ignore */ }
        }
        const sourceNode = audioCtx.createMediaStreamSource(stream);
        const processor = audioCtx.createScriptProcessor(4096, 1, 1);
        const sink = audioCtx.createGain();
        sink.gain.value = 0;
        const chunks = [];
        const field = ui.byId('message-text');
        const baseDraft = field.value;
        const joinPrefix = baseDraft && !/\s$/.test(baseDraft) ? ' ' : '';
        let speechDetected = false;
        let lastUiTick = 0;
        let partialBusy = false;
        let lastPartialChunkCount = 0;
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
            baseDraft,
            lastPartialText: '',
            stopped: false,
            partialTimer: null,
            maxTimer: setTimeout(() => {
                if (ui.voiceInput === recording) stopVoiceInput({ transcribe: true });
            }, limitSec * 1000),
        };
        // Stream live spoken words directly into #message-text while speaking;
        // never auto-cut off mid-thought — click mic again when ready to finish & LLM-polish!
        recording.partialTimer = setInterval(() => {
            if (recording.stopped || ui.voiceInput !== recording || partialBusy || !speechDetected) return;
            if (chunks.length <= lastPartialChunkCount + 3) return;
            lastPartialChunkCount = chunks.length;
            const snapshot = chunks.slice();
            const audioBase64 = encodePcm16MonoWavBase64(snapshot, recording.sampleRate);
            if (!audioBase64) return;
            partialBusy = true;
            void core.accessApi('/speech/transcribe', {
                method: 'POST',
                protectedWrite: true,
                body: { audioBase64, language: 'zh', partial: true, llmPolish: false },
                timeoutMs: 12000,
            }).then((res) => {
                if (recording.stopped || ui.voiceInput !== recording) return;
                const liveText = String(res?.text || '').trim();
                if (liveText && scope.generation === core.state.identityGeneration && scope.session === core.state.selectedSessionId &&
                    scope.source === core.state.activeChatSource && scope.conversation === core.state.selectedPhoneConversationId) {
                    recording.lastPartialText = liveText;
                    field.value = `${baseDraft}${joinPrefix}${liveText}`;
                    ui.updateAvailability();
                }
            }).catch(() => { /* ignore transient partial tick */ }).finally(() => { partialBusy = false; });
        }, 950);
        processor.onaudioprocess = (event) => {
            if (ui.voiceInput !== recording) return;
            const channel = event.inputBuffer.getChannelData(0);
            const copy = new Float32Array(channel);
            chunks.push(copy);
            let sumSq = 0;
            for (let i = 0; i < copy.length; i += 2) sumSq += copy[i] * copy[i];
            const rms = Math.sqrt(sumSq / (copy.length / 2));
            const now = Date.now();
            const level = Math.min(1, rms * 14);
            if (rms >= 0.0055) speechDetected = true;
            if (now - lastUiTick >= 90) {
                lastUiTick = now;
                setVoiceRecordingIndicator(level);
            }
        };
        sourceNode.connect(processor);
        processor.connect(sink);
        sink.connect(audioCtx.destination);
        ui.voiceInput = recording;
        const btn = ui.byId('voice-input');
        btn.classList.add('is-recording');
        btn.setAttribute('aria-pressed', 'true');
        btn.setAttribute('aria-label', '完成语音输入');
        btn.title = '正在实时听写（思考停顿不会中断），说完再点一次即可校对定稿';
        setVoiceRecordingIndicator(0.18);
    }
    let voiceInputStarting = false;
    async function startVoiceInput() {
        if (ui.voiceInput) {
            if (ui.voiceInput.kind === 'sensevoice-recording') { stopVoiceInput({ transcribe: true }); return; }
            if (ui.voiceInput.kind === 'sensevoice-preparing') { stopVoiceInput({ cancelPreparation: true }); return; }
            if (ui.voiceInput.kind === 'sensevoice-transcribing') { ui.toast('正在本地识别语音，请稍候…'); return; }
            ui.stopVoiceInput();
            return;
        }
        if (voiceInputStarting || ui.byId('message-text').disabled)
            return;
        voiceInputStarting = true;
        const startSeq = ++voiceInputStartSeq;
        const scope = {
            generation: core.state.identityGeneration,
            session: core.state.selectedSessionId,
            source: core.state.activeChatSource,
            conversation: core.state.selectedPhoneConversationId,
        };
        const stillCurrent = () => startSeq === voiceInputStartSeq && !ui.voiceInput && core.state.currentView === 'assistant' &&
            scope.generation === core.state.identityGeneration && scope.session === core.state.selectedSessionId &&
            scope.source === core.state.activeChatSource && scope.conversation === core.state.selectedPhoneConversationId;
        let input = null;
        try {
            if (core.state.activeChatSource !== 'phone') {
                try {
                    const status = await core.accessApi('/speech/status');
                    if (!stillCurrent()) return;
                    if (status?.available) {
                        if (status.phase === 'ready' || status.phase === 'standby') {
                            await startLocalSenseVoiceRecording(scope, status.maxDurationSeconds, startSeq);
                            return;
                        }
                        if (['checking', 'downloading', 'verifying', 'loading', 'waking'].includes(status.phase)) {
                            pollSpeechPreparation(status);
                            return;
                        }
                        const started = await core.accessApi('/speech/prepare', { method: 'POST', protectedWrite: true, body: { action: 'prepare' } });
                        if (!stillCurrent()) return;
                        if (started.phase === 'ready' || started.phase === 'standby') {
                            await startLocalSenseVoiceRecording(scope, started.maxDurationSeconds, startSeq);
                            return;
                        }
                        pollSpeechPreparation(started);
                        return;
                    }
                } catch { /* Fall back to browser SpeechRecognition if local SenseVoice endpoint is unavailable. */ }
            }
            if (!stillCurrent()) return;
            const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
            if (!Recognition) {
                ui.toast('当前环境暂不支持语音输入');
                return;
            }
            input = new Recognition();
            ui.voiceInput = input;
            input.lang = 'zh-CN';
            input.continuous = false;
            input.interimResults = true;
            input.maxAlternatives = 1;
        } finally {
            voiceInputStarting = false;
        }
        if (!input) return;
        const field = ui.byId('message-text');
        const baseDraft = field.value;
        const joinPrefix = baseDraft && !/\s$/.test(baseDraft) ? ' ' : '';
        let latestTranscript = '';
        input.onresult = (event) => {
            if (ui.voiceInput !== input) return;
            let text = '';
            for (let i = 0; i < event.results.length; i += 1) {
                text += event.results[i]?.[0]?.transcript || '';
            }
            latestTranscript = text.trim();
            if (latestTranscript && scope.generation === core.state.identityGeneration && scope.session === core.state.selectedSessionId &&
                scope.source === core.state.activeChatSource && scope.conversation === core.state.selectedPhoneConversationId) {
                field.value = `${baseDraft}${joinPrefix}${latestTranscript}`;
                ui.updateAvailability();
            }
        };
        input.onerror = (event) => {
            if (ui.voiceInput !== input) return;
            ui.voiceInput = null;
            resetVoiceButton();
            const code = event?.error || '';
            if (code === 'aborted') return;
            if (code === 'not-allowed' || code === 'service-not-allowed') ui.toast('请允许应用使用麦克风后重试');
            else if (code === 'audio-capture') ui.toast('未检测到可用麦克风，请检查蓝牙耳机连接');
            else if (code === 'no-speech') ui.toast('未检测到人声，请对着麦克风再试一次');
            else if (code === 'network') ui.toast('语音识别网络不可达，请检查网络连接');
            else ui.toast('语音输入未完成，请重试');
        };
        input.onend = () => {
            if (ui.voiceInput === input) {
                ui.voiceInput = null;
                resetVoiceButton();
                if (latestTranscript && field.value === baseDraft) {
                    insertVoiceTranscript(latestTranscript, scope);
                }
                field.focus();
            }
        };
        const btn = ui.byId('voice-input');
        btn.classList.add('is-recording');
        btn.setAttribute('aria-pressed', 'true');
        btn.setAttribute('aria-label', '停止语音输入');
        btn.title = '正在聆听，再次点击结束';
        try {
            input.start();
        } catch {
            ui.voiceInput = null;
            resetVoiceButton();
            ui.toast('无法开始语音输入，请检查麦克风权限或蓝牙耳机');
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
    function hideToastElement(element) {
        try { if (element.matches?.(':popover-open')) element.hidePopover(); } catch { /* ignore */ }
        element.hidden = true;
        element.textContent = '';
    }
    function toast(message, undo) {
        const element = ui.byId('toast');
        element.textContent = message;
        element.hidden = false;
        if (undo) {
            const button = ui.element('button', 'toast-undo', '撤销归档'); button.type = 'button';
            button.onclick = async () => { button.disabled = true; try { await undo(); hideToastElement(element); }
                catch (error) { ui.toast(core.failureMessage(error)); } };
            element.append(button);
        }
        // Promote to browser Top Layer so toast always renders above open modal <dialog>s (e.g. Settings).
        if (typeof element.showPopover === 'function') {
            try {
                if (element.getAttribute('popover') !== 'manual') element.setAttribute('popover', 'manual');
                if (element.matches(':popover-open')) element.hidePopover();
                element.showPopover();
            } catch { /* fallback to fixed z-index */ }
        }
        if (core.state.toastTimer)
            clearTimeout(core.state.toastTimer);
        core.state.toastTimer = setTimeout(() => hideToastElement(element), undo ? 10000 : 5000);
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
        const transcriptEl = ui.byId('transcript');
        const historyLoading = transcriptEl.getAttribute('aria-busy') === 'true' ||
            Boolean(core.state.sessionSelecting) ||
            Boolean(core.state.logicalHistoryLoading) ||
            Boolean(core.state.historyInFlight?.initial && core.state.historyInFlight.generation === core.state.historyGeneration);
        const hasRenderedContent = [...transcriptEl.children].some(row => !row.classList.contains('chat-spacer'));
        const hasStateContent = core.state.historyEvents?.size > 0 || core.state.chatWindow?.events?.size > 0 || core.optimisticMessages?.().length > 0;
        ui.byId('chat-intro').hidden = value.phoneChat || historyLoading || hasRenderedContent || hasStateContent ||
            ui.byId('chat-scroll')?.classList.contains('needs-model-empty');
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
        const fromLoading = !ui.motionView || ui.motionView === 'loading';
        const retainedWorkspace=view==='assistant'&&['account','memory'].includes(ui.motionView);
        if (ui.motionView !== view&&!retainedWorkspace&&!(fromLoading && view === 'assistant')) globalThis.WeftMotion?.enter(ui.byId(`${view}-view`), view === 'account' || view === 'memory' ? 'enter-fade' : 'view-enter');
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
        globalThis.WeftBootPortal?.mount();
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
        const capsuleToggle = ui.byId('capsule-toggle');
        if (capsuleToggle) {
            capsuleToggle.addEventListener('click', async () => {
                try {
                    const res = typeof globalThis.weftmateDesktop?.capsule === 'function'
                        ? await globalThis.weftmateDesktop.capsule('toggle')
                        : await fetch('/personal/v1/capsule/control', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ action: 'toggle' }),
                        }).then(r => r.json().catch(() => null)).then(d => d?.result || d);
                    if (res?.headless) {
                        window.open('/personal/v1/ui/capsule.html', 'mweft_capsule', 'width=440,height=340,noopener');
                        return;
                    }
                    const vis = Boolean(res?.visible);
                    capsuleToggle.setAttribute('aria-pressed', String(vis));
                    capsuleToggle.classList.toggle('is-active', vis);
                } catch {
                    ui.toast('悬浮胶囊暂不可用');
                }
            });
        }
        window.WeftDesktop?.init({ renderSessions: ui.renderSessions, openAccount: core.openAccount, sendDraft: core.sendDraft, addFiles: core.addAttachmentFiles, toast: ui.toast,
            stop: core.stopCurrentTurn, isAssistant: () => core.state.currentView === 'assistant', openSearch: () => ui.openSearch?.(), openShortcuts: () => ui.openShortcuts?.(), resources: core.loadConversationResources, openResource: ui.openConversationResource });
        if (window.WeftDesktop)
            setInterval(() => {
                if (core.state.currentView === 'assistant' && (core.state.turnStatus === 'running' || core.mainReplyActive?.()))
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
