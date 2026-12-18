/* Shared tasks state, data and actions. Presentation is supplied through named effects. */
globalThis.WeftUiCore.factories.tasks = (core, effects, environment) => {
    function taskQueue(events = core.timelineEventsForContext(), commands = core.state.tasks) {
        const sessionId = core.conversationTaskContext().sessionId;
        const rows = new Map();
        const byReceipt = new Map();
        const sessionMessages = commands.filter(row => row.kind === 'session.message' && row.sessionId === sessionId);
        const matchCommand = data => sessionMessages.find(row => row.commandId === data.taskId || (data.receiptId && row.receiptId === data.receiptId));
        let replying = false, nativeTurn = false;
        for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
            if (event.type === 'turn.started') { replying = true; nativeTurn = true; }
            if (event.type === 'turn.ended') { replying = false; nativeTurn = true; }
            if (!nativeTurn && event.type === 'task.started') replying = true;
            if (!nativeTurn && event.type === 'task.ended') replying = false;
            if (event.type === 'user.message' && event.data?.receiptId) {
                const matchedKey = byReceipt.get(event.data.receiptId);
                const existing = matchedKey && rows.get(matchedKey);
                if (existing && existing.state === 'queued') {
                    rows.set(matchedKey, { ...existing, state: 'running' });
                }
                continue;
            }
            if (event.type === 'task.queued' && event.data?.inherited) continue;
            if (!['task.queued', 'task.started', 'task.ended'].includes(event.type)) continue;
            for (const data of event.data?.tasks || [event.data || {}]) {
                const command = matchCommand(data);
                const receiptId = data.receiptId || command?.receiptId;
                const existingKey = receiptId ? byReceipt.get(receiptId) : undefined;
                const taskId = command?.commandId || existingKey || data.taskId;
                if (!taskId) continue;
                const previous = rows.get(taskId) || (existingKey ? rows.get(existingKey) : null) || {};
                if (existingKey && existingKey !== taskId) rows.delete(existingKey);
                const finalReceiptId = receiptId || previous.receiptId;
                if (finalReceiptId) byReceipt.set(finalReceiptId, taskId);
                rows.set(taskId, { ...previous, taskId, receiptId: finalReceiptId,
                    mode: data.mode || previous.mode || command?.intent || command?.mode || 'queue',
                    text: data.text || previous.text || command?.text || command?.taskLabel || '排队任务',
                    // Native inbox acceptance also occurs before an idle turn starts.
                    // Only a message behind existing work belongs in the queue UI.
                    seq: previous.seq ?? event.seq, queued: previous.queued || event.type === 'task.queued' &&
                        (replying || [...rows.values()].some(row => row.taskId !== taskId && ['queued','running'].includes(row.state))),
                    state: event.type === 'task.queued' ? 'queued' : event.type === 'task.started' ? 'running' :
                        ['canceled', 'cancelled'].includes(data.reason) ? 'cancelled' : 'ended', reason: data.reason });
            }
        }
        return [...rows.values()].sort((a, b) => a.seq - b.seq).map(row => {
            const scope = JSON.stringify([core.state.ownerId, core.state.identityGeneration, sessionId]);
            const operation = core.queueOperationScope === scope ? core.queueOperations?.get(row.taskId) : null;
            return { ...row, ...(operation?.cancelled && row.state === 'queued' ? { state: 'cancelled' } : {}),
                busy: operation?.busy === true, notice: operation?.notice || '' };
        });
    }
    function queueScopeKey(context = core.conversationTaskContext()) {
        return JSON.stringify([context.ownerId, context.identity, context.sessionId]);
    }
    function findQueuedRow(idOrReceipt) {
        if (!idOrReceipt) return null;
        const fromQueue = core.taskQueue().find(row =>
            row.taskId === idOrReceipt ||
            (row.receiptId && row.receiptId === idOrReceipt) ||
            (row.requestId && row.requestId === idOrReceipt)
        );
        if (fromQueue) return fromQueue;
        const sid = core.conversationTaskContext().sessionId;
        const opt = core.optimisticMessages?.().find(row =>
            (!sid || !row.sessionId || row.sessionId === sid) &&
            (row.requestId === idOrReceipt || row.receiptId === idOrReceipt || row.command?.commandId === idOrReceipt || row.command?.receiptId === idOrReceipt)
        );
        if (opt) {
            return {
                taskId: opt.command?.commandId || opt.receiptId || opt.requestId,
                receiptId: opt.receiptId || opt.command?.receiptId || null,
                requestId: opt.requestId,
                text: opt.text || '',
                files: opt.files || [],
                state: 'queued',
                localOnly: !opt.command?.commandId && !opt.receiptId,
            };
        }
        const cmd = core.state.tasks?.find(row =>
            row.kind === 'session.message' && (!sid || row.sessionId === sid) &&
            (row.commandId === idOrReceipt || row.receiptId === idOrReceipt || row.requestId === idOrReceipt)
        );
        if (cmd) {
            return {
                taskId: cmd.commandId,
                receiptId: cmd.receiptId || null,
                requestId: cmd.requestId || null,
                text: cmd.text || cmd.taskLabel || '',
                state: 'queued',
            };
        }
        return null;
    }
    function restoreCancelledTextToComposer(text) {
        const clean = typeof text === 'string' ? text : '';
        if (!clean.trim() || clean === '排队任务') return;
        const existing = String(effects.readMessageDraft?.() || '');
        const nextDraft = !existing.trim() ? clean : `${clean}\n${existing}`;
        effects.restoreMainChatDraft?.(nextDraft);
    }
    function isQueuedTaskCancelled(receiptId, commandId) {
        if (!receiptId && !commandId) return false;
        const scope = queueScopeKey();
        if (core.queueOperationScope !== scope || !core.queueOperations?.size) return false;
        for (const [taskKey, op] of core.queueOperations.entries()) {
            if (op?.cancelled !== true) continue;
            if ((commandId && taskKey === commandId) || (receiptId && (taskKey === receiptId || op.receiptId === receiptId))) return true;
        }
        return false;
    }
    function isQueuedTaskBusy(idOrReceipt) {
        if (!idOrReceipt) return false;
        const scope = queueScopeKey();
        if (core.queueOperationScope !== scope || !core.queueOperations?.size) return false;
        const row = findQueuedRow(idOrReceipt);
        const key = row?.taskId || idOrReceipt;
        const op = core.queueOperations.get(key);
        if (op?.busy === true) return true;
        for (const entry of core.queueOperations.values()) {
            if (entry?.busy === true && entry.receiptId && entry.receiptId === idOrReceipt) return true;
        }
        return false;
    }
    async function cancelQueuedTask(taskId, { restoreDraft = true, silent = false } = {}) {
        const context = core.conversationTaskContext(), row = findQueuedRow(taskId);
        if (!core.conversationTaskCurrent(context)) return false;
        if (!row) {
            if (!silent) effects.toast('这条排队消息已开始执行或已移除');
            void core.refreshHistory?.(false);
            return false;
        }
        if (!row.localOnly && row.state && row.state !== 'queued') {
            if (!silent) effects.toast('这条消息已进入执行，可以直接点停止');
            void core.refreshHistory?.(false);
            return false;
        }
        const canonicalId = row.taskId;
        const key = queueScopeKey(context);
        if (core.queueOperationScope !== key) { core.queueOperationScope = key; core.queueOperations = new Map(); }
        const operation = core.queueOperations.get(canonicalId) || { requestId: environment.crypto.randomUUID(), receiptId: row.receiptId };
        if (row.receiptId && !operation.receiptId) operation.receiptId = row.receiptId;
        if (operation.busy) return false;
        operation.busy = true; operation.notice = '';
        core.queueOperations.set(canonicalId, operation);
        effects.renderConversationTasks();
        effects.renderTimeline?.();
        try {
            if (!row.localOnly) {
                try {
                    await core.accessApi(`/tasks/${encodeURIComponent(canonicalId)}/cancel`, {
                        method: 'POST', protectedWrite: true, body: { requestId: operation.requestId } });
                } catch (error) {
                    if (error.status === 404 || error.code === 'NOT_FOUND') {
                        // Already gone on server; clean up locally instead of leaving a dead queue button.
                    } else {
                        throw error;
                    }
                }
            }
            if (!core.conversationTaskCurrent(context)) return false;
            operation.cancelled = true;
            core.removeOptimisticByReceipt?.(row.receiptId || canonicalId);
            if (row.requestId) core.removeOptimisticByReceipt?.(row.requestId);
            if (restoreDraft) restoreCancelledTextToComposer(row.text);
            if (!silent) effects.toast(restoreDraft && row.text && row.text !== '排队任务' ? '已取消排队，文字已放回输入框' : '已取消排队');
            const hadWait = !!core.historyWaitAbort;
            core.historyWaitAbort?.abort();
            if (!hadWait && core.state.liveRefreshing) void core.refreshHistory?.(false);
            return true;
        } catch (error) {
            if (core.conversationTaskCurrent(context)) {
                operation.notice = error.status === 409 ? '已经开始，可以用停止' : error.code === 'NETWORK'
                    ? '取消结果待确认，可重试核对原请求。' : '取消未完成，请重试。';
                if (!silent) effects.toast(operation.notice);
                const hadWait = !!core.historyWaitAbort;
                core.historyWaitAbort?.abort();
                if (!hadWait && core.state.liveRefreshing) void core.refreshHistory?.(false);
            }
            return false;
        } finally {
            operation.busy = false;
            if (core.conversationTaskCurrent(context)) {
                effects.renderConversationTasks();
                effects.renderOptimisticMessages?.();
                effects.renderTimeline?.();
            }
        }
    }
    const activeSteers = new Set();
    async function steerQueuedTask(taskId) {
        const context = core.conversationTaskContext(), row = findQueuedRow(taskId);
        if (!core.conversationTaskCurrent(context)) return false;
        if (!row) {
            effects.toast('这条排队消息已开始执行或已移除');
            void core.refreshHistory?.(false);
            return false;
        }
        const steerKey = `${queueScopeKey(context)}:${row.taskId}`;
        if (activeSteers.has(steerKey)) return false;
        activeSteers.add(steerKey);
        try {
            const text = typeof row.text === 'string' && row.text !== '排队任务' ? row.text : '';
            if (!text.trim()) {
                // Attachment-only queued message: interrupt the blocking active turn so DSH starts this queued item immediately.
                const stopped = await core.stopCurrentTurn?.({ silent: true, force: true });
                effects.toast(stopped ? '已中断上一条回复，即将开始处理这条消息' : '正在推进当前排队消息');
                core.historyWaitAbort?.abort();
                void core.refreshHistory?.(false);
                return true;
            }
            const cancelled = await core.cancelQueuedTask(row.taskId, { restoreDraft: false, silent: true });
            if (!cancelled || !core.conversationTaskCurrent(context)) {
                effects.toast('插队取消原排队项未成功，请直接点停止后重试');
                return false;
            }
            // Cleanly interrupt the active turn and wait for real turn settlement (bounded 4s)
            // instead of sleeping a hardcoded timeout that races the aborting turn.
            const sid = context.sessionId;
            let didStop = false;
            if (core.conversationRunning?.(sid) || core.state.turnStatus === 'running') {
                await core.stopCurrentTurn?.({ silent: true, force: true });
                didStop = true;
                const deadline = Date.now() + 4000;
                while (core.conversationTaskCurrent(context) && Date.now() < deadline) {
                    const stillRunning = core.conversationRunning?.(sid) === true || core.state.turnStatus === 'running';
                    const stillLocked = core.state.submitting === true || core.state.unresolvedSubmission === true || core.state.cancelSubmitting === true;
                    if (!stillRunning && !stillLocked) break;
                    await Promise.allSettled([
                        core.refreshSessions?.(),
                        core.refreshHistory?.(false),
                    ]);
                    if (!core.conversationTaskCurrent(context)) return false;
                    const settledNow = core.conversationRunning?.(sid) !== true && core.state.turnStatus !== 'running' &&
                        !core.state.submitting && !core.state.unresolvedSubmission && !core.state.cancelSubmitting;
                    if (settledNow) break;
                    await new Promise(resolve => { const t = setTimeout(resolve, 150); t.unref?.(); });
                }
                if (!core.conversationTaskCurrent(context)) return false;
            }
            const intent = (didStop && !core.conversationRunning?.(sid) && core.state.turnStatus !== 'running') ? 'queue' : 'steer';
            const result = await core.sendDraft?.(text, intent);
            if (result?.sent === false) {
                restoreCancelledTextToComposer(text);
                effects.toast(result.reason || '插队发送未完成，文字已放回输入框');
                return false;
            }
            effects.scrollToLatest?.();
            effects.toast('已中断当前回复并插队发送');
            return true;
        } finally {
            activeSteers.delete(steerKey);
        }
    }
    async function editQueuedTask(taskId) {
        const row = findQueuedRow(taskId);
        return row && await core.cancelQueuedTask(row.taskId, { restoreDraft: true, silent: true }) ? row.text : null;
    }
    function messageTaskLabel(event) {
        const command = core.state.tasks.find(row => row.sessionId === core.conversationTaskContext().sessionId &&
            row.receiptId && row.receiptId === event.data?.receiptId);
        if(command?.offlineSource){const started=command.offlineSource.startedAt;if(!started)return '在手机上离线交代，电脑已接收';const at=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(started));const status=core.offlineTasksView?.().find(t=>t.id===command.offlineSource.id)?.state;return `在手机上离线交代，${at} 上线后开始${status?` · ${{started:'电脑已开始',completed:'做完了',failed:'没做成'}[status]||'电脑已开始'}`:''}`;}
        return event.data?.taskAction === 'supplement' || command?.taskAction === 'supplement'
            ? '已补充到当前任务' : '';
    }
    function commandTitle(command) {
        if (command.kind === 'desktop.write_artifact')
            return command.fileName || '电脑生成的文件';
        if (command.kind === 'desktop.open_app')
            return '在电脑打开记事本';
        if (command.kind === 'session.create')
            return '新建对话';
        if (command.kind === 'session.message')
            return !command.rootTaskId && typeof command.taskLabel === 'string' && command.taskLabel
                ? command.taskLabel : '发送消息';
        if (command.kind === 'session.cancel')
            return '请求停止回复';
        return '请求';
    }
    function commandStatus(command) {
        if (command.kind === 'desktop.write_artifact') {
            return command.state === 'observed' && command.verification?.status === 'observed' &&
                command.verification?.method === 'sha256_readback' ? '文件已由电脑写入并读回核验。'
                : command.state === 'rejected' ? '文件未生成。' : '文件尚未完成读回核验。';
        }
        switch (command.state) {
            case 'pending': return '请求已记录，等待派发。';
            case 'dispatching': return '正在交给电脑执行。';
            case 'accepted_by_dsh':
                if (command.kind === 'session.create')
                    return '新对话已创建。';
                if (command.kind === 'session.message')
                    return '消息已送达，回复见原会话。';
                if (command.kind === 'session.cancel')
                    return '停止请求已受理，实际状态见会话。';
                return '请求已受理。';
            case 'accepted_by_host': return '电脑已接收启动请求，窗口尚未核验。';
            case 'observed':
                if (command.kind === 'desktop.open_app') {
                    if (command.verification?.status === 'observed' && command.verification?.method === 'visible_window') {
                        return command.verification.outcome === 'already_open'
                            ? '记事本已在电脑上打开，窗口已核验。' : '记事本窗口已打开并核验。';
                    }
                    return '动作状态已更新，窗口仍待核对。';
                }
                return '已从原会话观察到结果。';
            case 'uncertain': return '结果待确认。请先查看原会话或电脑，不会自动重复执行。';
            case 'rejected':
                if (command.errorCode === 'SESSION_READ_ONLY')
                    return '旧会话只供阅读；请新建受限远端会话后继续。';
                if (command.errorCode === 'MODEL_UNAVAILABLE')
                    return '电脑没有可用模型，请先在电脑设置中配置。';
                if (command.errorCode === 'RUNTIME_UNAVAILABLE')
                    return '电脑运行时不可用，请稍后再试。';
                if (command.errorCode === 'CAPABILITY_UNAVAILABLE')
                    return '这项电脑能力目前不可用。';
                if (command.errorCode === 'IMAGE_REJECTED') {
                    if (command.imageReasonCode === 'MODEL_DOES_NOT_SUPPORT_IMAGES')
                        return '当前模型不支持读取图片，请切换支持看图的模型后再发。';
                    if (command.imageReasonCode === 'IMAGE_TOO_LARGE' || command.imageReasonCode === 'IMAGES_TOO_LARGE')
                        return '图片体积超过限制，请压缩后再发。';
                    if (command.imageReasonCode === 'TOO_MANY_IMAGES')
                        return '单条消息附带的图片数量超过限制。';
                    if (command.imageReasonCode === 'IMAGE_TOO_MANY_PIXELS')
                        return '图片分辨率过高，请缩小尺寸后再发。';
                    return '图片未通过模型校验，请更换图片或切换支持看图的模型。';
                }
                return '请求未执行，请核对电脑状态。';
            default: return '正在核对请求状态。';
        }
    }
    function taskReplyText(evidence) {
        switch (evidence?.status) {
            case 'waiting': return '回复：电脑会话正在等待模型输出。';
            case 'streaming': return `回复：模型正在生成${evidence.lastChunkAt ? `，最近输出于 ${core.formatDate(evidence.lastChunkAt)}` : ''}；尚未见到结束记录。`;
            case 'completed': return evidence.assistantMessages > 0
                ? '回复：电脑会话已正常结束。' : '回复：回合已结束，但没有已核对的最终文字回复。';
            case 'aborted': return '回复：回合已中断；已核验的文件仍可查看。';
            case 'blocked': return '回复：模型请求被阻断，尚无正常结束记录。';
            case 'failed': return evidence.endReasonKind === 'max-tokens'
                ? '回复：因输出限制结束，尚未确认完整交付。' : '回复：模型回合未完成；请查看原会话的错误。';
            default: return '回复：是否结束尚无法核对；请勿把已核验文件当作回复完成。';
        }
    }
    function conversationTaskContext() {
        const conversationId = core.state.activeChatSource === 'phone' ? core.state.selectedPhoneConversationId : null;
        const sessionId = conversationId ? core.phoneBinding(conversationId)?.sessionId : core.state.selectedSessionId;
        return { sessionId, conversationId, source: core.state.activeChatSource,
            ownerId: core.state.ownerId, identity: core.state.identityGeneration, history: core.state.historyGeneration };
    }
    function conversationTaskCurrent(context) {
        const current = core.conversationTaskContext();
        return core.state.currentView === 'assistant' && !!core.state.csrfToken && context.ownerId === current.ownerId &&
            context.identity === current.identity && context.sessionId === current.sessionId &&
            context.conversationId === current.conversationId && context.source === current.source && context.history === current.history;
    }
    function relatedExecutionSteps(payload) {
        const commands = [payload.source, ...(Array.isArray(payload.supplements) ? payload.supplements : []),
            ...(Array.isArray(payload.resumes) ? payload.resumes : [])].filter((row) => row?.kind === 'session.message' &&
            row.sessionId === payload.sessionId && (row.commandId === payload.taskId && !row.rootTaskId || row.rootTaskId === payload.taskId));
        return (Array.isArray(payload.executionSteps) ? payload.executionSteps : []).filter((row) => row &&
            typeof row.executionId === 'string' && row.executionId.length > 0 && row.executionId.length <= 256 &&
            typeof row.toolName === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,159}$/.test(row.toolName) &&
            ['running', 'completed', 'failed', 'cancelled', 'uncertain'].includes(row.state) &&
            commands.some((command) => command.commandId === row.sourceCommandId &&
                core.receiptIdPattern.test(command.receiptId || '') && command.receiptId === row.sourceReceiptId));
    }
    function executionProgress(row) {
        const jobs = { running: '后台运行中', stopping: '后台正在停止', completed: '后台已结束', killed: '后台已停止',
            failed: '后台未完成', uncertain: '后台状态待确认', unconfirmed: '后台状态待确认' };
        return Object.hasOwn(jobs, row.jobState) ? jobs[row.jobState] : row.jobId ? '后台状态待确认'
            : { running: '正在执行', completed: '执行结束', failed: '未完成', cancelled: '已停止', uncertain: '待确认' }[row.state];
    }
    function executionName(row) { return core.toolLabel(row.toolName); }
    async function refreshConversationTasks() {
        const context = core.conversationTaskContext();
        if (!core.conversationTaskCurrent(context) || !core.sessionIdPattern.test(context.sessionId || ''))
            return;
        if (core.state.sessions.find(row => row.sessionId === context.sessionId)?.taskAvailable === false) {
            for (const [id, entry] of core.conversationTasks.entries)
                if (entry.sessionId === context.sessionId) core.conversationTasks.entries.delete(id);
            effects.renderConversationTasks();
            return;
        }
        if (core.conversationTasks.ownerId !== context.ownerId || core.conversationTasks.identity !== context.identity) {
            core.conversationTasks.entries.clear();
            core.conversationTasks.ownerId = context.ownerId;
            core.conversationTasks.identity = context.identity;
        }
        const key = JSON.stringify(context);
        if (core.conversationTasks.inFlight?.key === key)
            return core.conversationTasks.inFlight.promise;
        const streaming = core.state.personalCapabilities?.replyStreaming === 1 || core.inLogicalTimeline?.();
        const roots = streaming ? [] : core.state.tasks.filter((row) => row?.kind === 'session.message' && !row.rootTaskId &&
            row.sessionId === context.sessionId && core.sessionIdPattern.test(row.commandId || '') &&
            (!row.conversationId || row.conversationId === context.conversationId)).slice(0, 8);
        const run = async () => {
            await Promise.all([core.refreshConversationApprovals({ ...context, deviceId: core.state.device?.id }),
                core.refreshConversationQuestions({ ...context, deviceId: core.state.device?.id })]);
            if (!core.conversationTaskCurrent(context) || streaming)
                return;
            const receipts = new Set(core.timelineEventsForContext(context).filter(event => event.type === 'user.message').map(event => event.data?.receiptId).filter(Boolean));
            for (const entry of core.conversationApprovals.entries.values())
                if (entry.row.sessionId === context.sessionId &&
                    (receipts.has(entry.row.sourceReceiptId) || core.timelineEventsForContext(context).some(e => entry.row.approvalId && e.data?.approvalId === entry.row.approvalId || entry.row.callId && e.data?.callId === entry.row.callId || e.type === 'question.asked' && e.data?.turn === entry.row.turn)) && !roots.some((row) => row.commandId === entry.row.taskId)) {
                    roots.push({ commandId: entry.row.taskId, sessionId: context.sessionId,
                        ...(context.conversationId ? { conversationId: context.conversationId } : {}) });
                }
            for (const entry of core.conversationQuestions.entries.values())
                if (entry.row.sessionId === context.sessionId &&
                    (receipts.has(entry.row.sourceReceiptId) || core.timelineEventsForContext(context).some(e => entry.row.approvalId && e.data?.approvalId === entry.row.approvalId || entry.row.callId && e.data?.callId === entry.row.callId || e.type === 'question.asked' && e.data?.turn === entry.row.turn)) && !roots.some((row) => row.commandId === entry.row.taskId)) {
                    roots.push({ commandId: entry.row.taskId, sessionId: context.sessionId,
                        ...(context.conversationId ? { conversationId: context.conversationId } : {}) });
                }
            let next = 0;
            const worker = async () => {
                while (core.conversationTaskCurrent(context) && next < roots.length) {
                    const command = roots[next++], taskId = command.commandId;
                    const previous = core.conversationTasks.entries.get(taskId);
                    const entry = { ...previous, taskId, sessionId: context.sessionId, conversationId: command.conversationId,
                        receiptId: command.receiptId, notice: '' };
                    try {
                        const payload = await core.accessApi(`/tasks/${encodeURIComponent(taskId)}`);
                        if (!core.conversationTaskCurrent(context))
                            return;
                        if (payload?.taskId !== taskId || payload.sessionId !== context.sessionId ||
                            payload.source?.commandId !== taskId || payload.source.kind !== 'session.message' || payload.source.rootTaskId ||
                            payload.source.sessionId !== context.sessionId || !Array.isArray(payload.artifacts) ||
                            command.receiptId && payload.source.receiptId !== command.receiptId ||
                            payload.conversationId && payload.conversationId !== context.conversationId)
                            throw { code: 'REQUEST_FAILED' };
                        entry.payload = payload;
                    }
                    catch (error) {
                        if (!core.conversationTaskCurrent(context) || error.code === 'UNAUTHORIZED')
                            return;
                        entry.notice = error.code === 'NETWORK' ? '连接中断，执行进展待更新。重连后可重新核对。'
                            : '执行进展暂时无法读取，已有记录待更新。请重新核对。';
                    }
                    core.conversationTasks.entries.set(taskId, entry);
                    effects.renderConversationTasks();
                    effects.renderTurnStatus?.();
                    effects.renderTimeline?.();
                }
            };
            await Promise.all([worker(), worker()]);
        };
        const promise = run();
        core.conversationTasks.inFlight = { key, promise };
        try {
            await promise;
        }
        finally {
            if (core.conversationTasks.inFlight?.promise === promise)
                core.conversationTasks.inFlight = null;
        }
    }
    function taskControlStatus(control) {
        if (control?.state === 'stop_requested' && typeof control.stopStatus === 'string') {
            if (control.stopStatus === 'stopped')
                return '已停止';
            if (control.stopStatus === 'completed')
                return '已结束';
            if (control.stopStatus === 'cancel_requested')
                return '电脑已对准这件事发起取消，正在等待实际结束记录。';
            if (control.legacyStopIntent && !control.canResume)
                return '旧停止记录缺少完整目标快照，结果仍待核对。请查看原会话与成果，稍后重新核对。';
            if (control.stopStatus === 'requested')
                return '停止请求已记录，正在核对电脑回合；目前还不能确认已停止。';
            return '停止结果仍不明确。请核对原会话与成果，稍后重新核对；不要重复执行。';
        }
        switch (control?.state) {
            case 'active': return '任务可继续处理；文件是否完成仍以读回核验为准。';
            case 'stop_requested': return control.reasonCode === 'TURN_ENDED_AFTER_STOP_REQUEST' && control.canResume === true
                ? '上一回合已结束，但尚不能确认是停止请求使它结束。请写明下一步，再恢复这件事。'
                : '停止意图已记录，仍在等待执行端状态核对；请勿把它当作已经停止。';
            case 'stopped': return control.stoppedAt ? `执行端停止已核对：${core.formatDate(control.stoppedAt)}` : '执行端停止已核对。';
            case 'uncertain': return '任务结果尚不明确。请先核对电脑会话和成果，再决定是否恢复。';
            default: return '任务控制状态待核对。';
        }
    }
    function taskStopView(turn) {
        const context = core.conversationTaskContext();
        if (!core.conversationTaskCurrent(context) || !Number.isSafeInteger(turn) ||
            core.conversationTasks.ownerId !== context.ownerId || core.conversationTasks.identity !== context.identity) return null;
        const events = core.timelineEventsForContext(context).sort((a, b) => a.seq - b.seq);
        const start = events.findIndex(event => event.type === 'turn.started' && event.data?.turn === turn);
        const end = start < 0 ? -1 : events.findIndex((event, index) => index > start && event.type === 'turn.started');
        const receipts = new Set(start < 0 ? [] : events.slice(start, end < 0 ? undefined : end)
            .filter(event => event.type === 'user.message').map(event => event.data?.receiptId).filter(Boolean));
        for (const entry of core.conversationTasks.entries.values()) {
            const task = entry.payload, control = task?.control;
            if (entry.sessionId !== context.sessionId || control?.state !== 'stop_requested') continue;
            const commands = [task.source, ...(task.supplements || []), ...(task.resumes || [])];
            if (!commands.some(command => command?.receiptId && (command.dshTurn === turn || receipts.has(command.receiptId)))) continue;
            const terminal = control.canResume === true && ['stopped', 'completed'].includes(control.stopStatus);
            return { text: terminal ? control.stopStatus === 'stopped' ? '已停止' : '已结束' : '正在停止…', terminal };
        }
        return null;
    }
    function taskControlError(error) {
        if (error.code === 'TASK_NOT_READY' || error.status === 409)
            return '任务状态已变化或结果仍待核对，请重新核对后再操作。';
        if (error.code === 'NETWORK')
            return '连接中断，操作结果待核对；请重新打开任务查看记录。';
        if (error.status === 403 || error.status === 404)
            return '当前账户或设备无法操作这件事。';
        return '操作尚未确认，请重新核对任务记录。';
    }
    return { taskQueue, cancelQueuedTask, steerQueuedTask, editQueuedTask, isQueuedTaskCancelled, isQueuedTaskBusy, messageTaskLabel, commandTitle, commandStatus, taskReplyText, conversationTaskContext, conversationTaskCurrent, relatedExecutionSteps, executionProgress, executionName, refreshConversationTasks, taskControlStatus, taskControlError, taskStopView };
};
