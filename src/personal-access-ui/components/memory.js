/* Desktop memory component: portrait card, grouped cards, quick hover actions, batch mode, smart clean, and right-side drawer. */
globalThis.WeftUiComponents.factories.memory = (core, ui) => {
    const SUGGESTED_TAGS = ['称呼', '偏好', '工作', '习惯', '规则', '人物'];
    let resetIngestion = () => {};
    let importsView, importsOwner;
    const memoryRows = new Map();
    let replicaPanel, replicaGeneration = 0, localReplica, localCache;
    let deviceCleanup, deviceCleanupGeneration = 0;
    let deviceCleanupSummary = { waiting: 0, total: 0, error: false };
    let portraitLoading = false;
    let portraitGeneration = 0;
    let searchDebounceTimer = null;
    let openQuickEditOnLoad = false;
    let addDraftTags = [];
    let smartCleanCandidates = [];
    let smartCleanSelected = new Set();
    let renderedScope;
    let openToolsDialog = () => {};
    let refreshHealthStatus = () => {};
    const revealedSecretKeys = new Set();
    let lastDetailItem = null;
    let lastDetailSources = [];
    let sphereView = null;
    let sphereLoadGeneration = 0;

    async function refreshSphereData() {
        if (!sphereView) return;
        const token = core.memoryIdentity();
        const gen = ++sphereLoadGeneration;
        if (typeof core.loadMemorySphere === 'function') {
            try {
                const payload = await core.loadMemorySphere({ limit: 2500, includeEpisodes: true });
                if (gen !== sphereLoadGeneration || !core.memoryViewCurrent(token)) return;
                if (Array.isArray(payload?.items)) {
                    sphereView.setData({
                        items: payload.items,
                        episodes: Array.isArray(payload.episodes) ? payload.episodes : [],
                        stats: payload.stats,
                        portrait: payload.portrait ?? core.memory.portrait,
                        consolidation: payload.consolidation ?? core.memory.consolidation,
                        cleanupQueue: payload.cleanupQueue ?? core.memory.cleanupQueue,
                        status: core.memory.status,
                    });
                    return;
                }
            } catch { /* Mock fixtures without /sphere fall back cleanly to loaded page items. */ }
        }
        if (gen !== sphereLoadGeneration || !core.memoryViewCurrent(token)) return;
        sphereView.setData({
            items: Array.isArray(core.memory.items) ? core.memory.items : [],
            portrait: core.memory.portrait,
            consolidation: core.memory.consolidation,
            cleanupQueue: core.memory.cleanupQueue,
            status: core.memory.status,
        });
    }

    const maybeById = id => {
        try { return ui.byId?.(id) ?? null; } catch { return null; }
    };
    const itemKey = (kind, id) => `${kind}:${id}`;
    const isMutedItem = item => Boolean(item?.lifecycle?.mutedAt);
    const kindDisplayName = kind => kind === 'manual' ? '手动记录' : (core.memoryKinds?.[kind] ?? '记忆');
    function maskTextView(rawText, key, { personalize = true } = {}) {
        const base = typeof rawText === 'string' ? rawText : '';
        const text = personalize && typeof core.personalizeMemoryText === 'function'
            ? core.personalizeMemoryText(base)
            : base;
        const res = typeof core.maskMemorySecrets === 'function' ? core.maskMemorySecrets(text) : { text, masked: false };
        const revealed = Boolean(key && revealedSecretKeys.has(key));
        return { text: revealed ? text : res.text, hasSecrets: res.masked === true, revealed };
    }
    function syncDetailSecretToggle(item, sources = lastDetailSources) {
        const cardHead = maybeById('memory-drawer-quick-edit')?.parentElement;
        if (!cardHead || !item) return;
        const key = itemKey(item.kind, item.id);
        const itemHasSecrets = typeof core.maskMemorySecrets === 'function' && core.maskMemorySecrets(item.text ?? '').masked;
        const sourcesHaveSecrets = typeof core.maskMemorySecrets === 'function' && (sources ?? []).some(s =>
            core.maskMemorySecrets(s?.summary ?? '').masked || core.maskMemorySecrets(s?.rawContent ?? '').masked);
        const hasSecrets = itemHasSecrets || sourcesHaveSecrets;
        let toggle = maybeById('memory-drawer-secret-toggle');
        if (!toggle) {
            toggle = ui.element('button', 'memory-subtle-btn memory-secret-toggle');
            toggle.id = 'memory-drawer-secret-toggle';
            toggle.type = 'button';
            let actionWrap = cardHead.querySelector('.memory-drawer-card-actions');
            if (!actionWrap) {
                actionWrap = ui.element('div', 'memory-drawer-card-actions');
                const quickEdit = maybeById('memory-drawer-quick-edit');
                if (quickEdit) { quickEdit.before(actionWrap); actionWrap.append(toggle, quickEdit); }
                else cardHead.append(actionWrap);
            } else {
                actionWrap.prepend(toggle);
            }
            toggle.addEventListener('click', () => {
                if (!lastDetailItem) return;
                const currentKey = itemKey(lastDetailItem.kind, lastDetailItem.id);
                if (revealedSecretKeys.has(currentKey)) revealedSecretKeys.delete(currentKey);
                else revealedSecretKeys.add(currentKey);
                paintMemoryDetail({ item: lastDetailItem });
                if (lastDetailSources.length) renderMemorySources(lastDetailSources);
                renderMemoryItems();
            });
        }
        toggle.hidden = !hasSecrets;
        if (!hasSecrets) return;
        const revealed = revealedSecretKeys.has(key);
        toggle.setAttribute('aria-pressed', String(revealed));
        toggle.classList.toggle('is-active', revealed);
        toggle.replaceChildren(...(globalThis.WeftIcons ? [WeftIcons.create('key', 14)] : []),
            document.createTextNode(revealed ? '隐藏密码' : '显示密码'));
    }

    function closeSyncedMemory() {
        replicaGeneration++;
        localReplica = localCache = null;
        if (replicaPanel) {
            replicaPanel.parentElement?.removeAttribute('data-synced-memory');
            replicaPanel.remove(); replicaPanel = null;
        }
    }
    function replicaButton(label, action) {
        const button = ui.element('button', 'button secondary small', label);
        button.type = 'button'; button.onclick = action; return button;
    }
    function paintReplica(cache) {
        if (!replicaPanel || (cache.tick ?? 0) < (localCache?.tick ?? 0)) return;
        localCache = cache;
        const list = replicaPanel.querySelector('ul'), pending = replicaPanel.querySelector('[data-pending]');
        const needle = replicaPanel.querySelector('input').value.trim().normalize('NFKC').toLocaleLowerCase();
        const items = cache.items.filter(row => row.text.normalize('NFKC').toLocaleLowerCase().includes(needle));
        list.replaceChildren();
        for (const item of items) {
            const row = ui.element('li', 'device-item');
            const forget = replicaButton('忘掉', () => confirmReplicaForget(item, row));
            forget.disabled = !item.plan.scope;
            if (forget.disabled) forget.title = '请在来源电脑上核对完整遗忘范围';
            row.append(ui.element('p', '', maskTextView(item.text, null).text), ui.element('span', 'muted', core.memoryKinds[item.key.split(':')[0]]), forget);
            list.append(row);
        }
        if (!items.length) list.append(ui.element('li', 'muted', needle ? '没有匹配的记忆。' : '本机还没有可显示的记忆。'));
        const reviews = cache.pending.filter(row => row.review);
        pending.textContent = cache.pending.length ? '本机已隐藏 ' + cache.pending.length + ' 项遗忘请求。' +
            (reviews.length ? '其中 ' + reviews.length + ' 项的遗忘范围需要重新核对。' : '正在等待电脑确认。') : '';
        for (const intent of reviews) {
            const review = replicaButton('核对新的遗忘范围', async () => {
                const generation = replicaGeneration;
                try {
                    const item = await localReplica.review(intent.intentId);
                    if (generation === replicaGeneration) confirmReplicaForget(item, pending, intent.intentId);
                } catch { if (generation === replicaGeneration) replicaPanel.querySelector('[role=status]').textContent = '暂时无法取得完整范围，请稍后刷新或在来源电脑核对。'; }
            });
            pending.append(review);
        }
        replicaPanel.querySelector('[data-manage]').disabled = cache.pending.length > 0;
    }
    function confirmReplicaForget(item, row, intentId) {
        const replica = localReplica, generation = replicaGeneration;
        const related = [item, ...localCache.items.filter(x => x.key !== item.key && item.plan.keys.includes(x.key))];
        const unavailable = item.plan.keys.some(key => /^(cognition|entity|relationship|event):/.test(key) && !related.some(x => x.key === key));
        if (unavailable) {
            replicaPanel.querySelector('[role=status]').textContent = '部分相关记忆尚未取回，请在来源电脑核对完整范围。'; return;
        }
        const confirmation = ui.element('div', 'group');
        confirmation.append(ui.element('strong', '', '确认遗忘范围'), ui.element('p', '',
            item.plan.keys.length + ' 个相关项目，涉及 ' + item.plan.evidenceCount + ' 条记忆来源。原对话保留。'));
        for (const record of related) confirmation.append(ui.element('p', '', record.text));
        const confirm = replicaButton('确认忘掉', async () => {
            if (generation !== replicaGeneration || core.state.currentView !== 'memory') return;
            confirm.disabled = true;
            try {
                const cache = await replica.forget(item.key, item.plan, intentId ? { intentId, item } : undefined);
                if (generation === replicaGeneration) paintReplica(cache);
                void core.resumeMemoryForgets();
            } catch {
                if (generation === replicaGeneration) {
                    confirm.disabled = false; replicaPanel.querySelector('[role=status]').textContent = '未能保存遗忘操作，请刷新后重试。';
                }
            }
        });
        confirmation.append(confirm, replicaButton('取消', () => paintReplica(localCache)));
        row.replaceChildren(confirmation); confirm.focus();
    }
    async function syncedMemoryChanged() {
        const replica = localReplica, generation = replicaGeneration;
        if (!replica || core.state.currentView !== 'memory') return;
        try {
            const cache = await replica.read();
            if (generation === replicaGeneration) paintReplica(cache);
        } catch (error) {
            if (generation === replicaGeneration && error.code === 'ACCOUNT_KEY_INVALID') {
                localCache = localReplica = null; replicaPanel.replaceChildren(ui.element('p', 'muted', '本机账号钥匙已清除。'));
            }
        }
    }
    async function openSyncedMemory(options, entry) {
        closeSyncedMemory();
        if (!core.getMemoryReplica || core.state.cloudAuth?.mode !== 'authenticated' || core.state.cloudAuth.localDesktop) return false;
        const generation = replicaGeneration;
        const current = () => generation === replicaGeneration && core.state.currentView === 'memory' && entry === core.memory.entryGeneration;
        let replica;
        try {
            replica = await core.getMemoryReplica();
            if (replica && (options.sourceView || options.from) && !(await replica.read()).pending.length) return !current();
        }
        catch { if (current()) ui.memoryStatus('无法读取本机记忆，请稍后再试。', true); return true; }
        if (!current()) return true;
        if (!replica) return false;
        localReplica = replica;
        const panel = ui.element('section', 'card group synced-memory'); replicaPanel = panel;
        const page = ui.byId('memory-view'); page.dataset.syncedMemory = 'true'; page.append(panel);
        const status = ui.element('p', 'muted'); status.setAttribute('role', 'status');
        const label = ui.element('label', '', '搜索已同步记忆'), query = ui.element('input'); query.type = 'search'; label.append(query);
        query.oninput = () => { if (localCache) paintReplica(localCache); };
        const pending = ui.element('p', 'muted'); pending.dataset.pending = '';
        const manage = replicaButton('在来源电脑上管理', () => void core.openMemory({ sourceView: true })); manage.dataset.manage = '';
        panel.append(ui.element('h2', '', '已同步记忆'), label, status, pending, ui.element('ul', 'device-list'), manage);
        try {
            const cache = await replica.read();
            if (!current()) return true;
            paintReplica(cache); status.textContent = '正在核对电脑上的改动…';
            const synced = await replica.sync(next => { if (current()) paintReplica(next); });
            if (current()) { paintReplica(synced); status.textContent = synced.pending.length ? '记忆已更新，遗忘仍在等待确认。' : '已与来源电脑同步。'; }
        } catch (error) {
            if (current()) {
                if (['DEVICE_NOT_TRUSTED', 'UNAUTHORIZED', 'ACCOUNT_KEY_INVALID'].includes(error.code)) {
                    localCache = localReplica = null; panel.replaceChildren(ui.element('p', 'muted', '设备授权已失效。'));
                } else status.textContent = '暂未同步，显示本机已保存的记忆。';
            }
        }
        return true;
    }

    function updateHealthPill(status) {
        const pill = maybeById('memory-health-pill');
        const textNode = maybeById('memory-health-pill-text');
        renderDiagnosticsPanel(status);
        if (!pill || !textNode || pill === textNode || !pill.dataset) return;
        if (!status) { pill.hidden = true; return; }
        pill.hidden = false;
        const issues = status.formationIssues ?? [];
        const diags = Array.isArray(status.diagnostics) ? status.diagnostics : [];
        const pendingCount = (status.pendingBoundaryCount ?? 0) + (status.pendingFormationCount ?? 0);
        const total = Number.isSafeInteger(core.memory.totalCount) ? core.memory.totalCount : status.formedMemoryCount;
        const countText = Number.isSafeInteger(total) ? `已记住 ${total} 条` : '记忆正常';
        let tone = 'ok';
        let label = countText;
        if (status.state === 'disabled' || status.state === 'unavailable') {
            tone = 'danger';
            label = status.state === 'disabled' ? '记忆未启用' : '记忆暂不可用';
        } else if (status.cleanupQueue?.awaitingApproval > 0) {
            tone = 'warn';
            label = `${status.cleanupQueue.awaitingApproval} 条清理待确认`;
        } else if (issues.length > 0 || status.failedFormationCount > 0 || status.blockedBoundaryCount > 0) {
            tone = 'warn';
            label = diags.length ? `${diags.length} 项能力受限` : (issues.length ? `${issues.length} 条待重试` : '需要处理');
        } else if (pendingCount > 0 || status.state === 'recovering') {
            tone = 'progress';
            label = `${countText} · 整理中`;
        } else if (deviceCleanupSummary.waiting > 0) {
            tone = 'warn';
            label = `${countText} · ${deviceCleanupSummary.waiting} 台设备待同步`;
        } else if (status.state === 'degraded') {
            tone = 'warn';
            label = diags.length ? `${diags.length} 项能力受限` : '部分能力受限';
        }
        pill.dataset.tone = tone;
        textNode.textContent = label;
    }

    async function runDiagnosticRecovery(action, btn) {
        if (btn) btn.disabled = true;
        try {
            if (action === 'open_model_settings') {
                ui.openSettings?.('models');
                return;
            }
            if (action === 'open_downloads') {
                window.open?.('https://weftmate.com/downloads/', '_blank', 'noopener,noreferrer');
                return;
            }
            if (action === 'repair_runtime') {
                if (globalThis.weftmateDesktop?.repairSystem) {
                    await globalThis.weftmateDesktop.repairSystem('memory');
                    ui.toast?.('已重新启动记忆组件。');
                }
                await core.openMemory();
                return;
            }
            if (action === 'retry_cleanup') {
                await core.retryMemoryCleanup?.();
                await refreshHealthStatus();
                return;
            }
            if (action === 'open_health_popover') {
                const popover = maybeById('memory-health-popover');
                const pill = maybeById('memory-health-pill');
                if (popover) popover.hidden = false;
                if (pill) pill.setAttribute('aria-expanded', 'true');
                return;
            }
            if (core.recoverMemoryDiagnostic) {
                const res = await core.recoverMemoryDiagnostic(action);
                if (res?.status) {
                    core.memory.status = res.status;
                    updateHealthPill(res.status);
                }
                ui.toast?.(action === 'skip_blocked_boundaries'
                    ? '已跳过阻塞项，记忆自动注入已恢复。'
                    : action === 'approve_cleanup_queue'
                        ? '已批准待确认清理任务，后台正在执行。'
                        : '已发起恢复重试。');
                await refreshCleanupQueuePanel();
                await core.loadMemoryPage();
                void refreshPortraitQuietly();
            }
        } catch (error) {
            ui.toast?.(core.memoryFailure(error));
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    function renderDiagnosticsPanel(status) {
        const popover = maybeById('memory-health-popover');
        if (!popover || !popover.parentElement) return;
        let panel = maybeById('memory-diagnostics-panel');
        const diags = Array.isArray(status?.diagnostics) ? status.diagnostics : [];
        if (!diags.length || status?.state === 'disabled') {
            if (panel) panel.hidden = true;
            return;
        }
        if (!panel) {
            panel = ui.element('section', 'memory-diagnostics-panel');
            panel.id = 'memory-diagnostics-panel';
            panel.setAttribute('aria-label', '记忆能力诊断');
            popover.after(panel);
        }
        panel.hidden = false;
        const head = ui.element('div', 'memory-diag-head');
        head.append(
            ui.element('strong', '', `能力受限诊断（${diags.length} 项）`),
            ui.element('span', 'muted', '以下为具体受限能力、原因与一键恢复方式'),
        );
        const list = ui.element('ul', 'memory-diag-list');
        for (const diag of diags) {
            const li = ui.element('li', `memory-diag-row is-${diag.level || 'degraded'}`);
            const body = ui.element('div', 'memory-diag-body');
            const titleRow = ui.element('div', 'memory-diag-title-row');
            const levelText = diag.level === 'unavailable' ? '不可用' : diag.level === 'blocked' ? '已阻塞' : '受限';
            titleRow.append(
                ui.element('span', `memory-diag-level is-${diag.level || 'degraded'}`, levelText),
                ui.element('strong', 'memory-diag-cap', diag.capability || '记忆能力'),
            );
            body.append(
                titleRow,
                ui.element('p', 'memory-diag-reason', diag.reasonText || ''),
                ui.element('p', 'memory-diag-recovery', `恢复建议：${diag.recoveryText || ''}`),
            );
            const actions = ui.element('div', 'memory-diag-actions');
            if (diag.recoveryAction && diag.recoveryLabel) {
                const primary = ui.element('button', 'button secondary small', diag.recoveryLabel);
                primary.type = 'button';
                primary.addEventListener('click', () => { void runDiagnosticRecovery(diag.recoveryAction, primary); });
                actions.append(primary);
            }
            if (diag.secondaryAction && diag.secondaryLabel) {
                const sec = ui.element('button', 'button quiet small', diag.secondaryLabel);
                sec.type = 'button';
                sec.addEventListener('click', () => { void runDiagnosticRecovery(diag.secondaryAction, sec); });
                actions.append(sec);
            }
            li.append(body, actions);
            list.append(li);
        }
        panel.replaceChildren(head, list);
    }

    function renderCleanupQueuePanel(queueData = core.memory.cleanupQueue) {
        const anchor = maybeById('memory-diagnostics-panel') || maybeById('memory-health-popover');
        if (!anchor || !anchor.parentElement) return;
        let panel = maybeById('memory-cleanup-queue-panel');
        const items = Array.isArray(queueData?.items) ? queueData.items : [];
        const summary = queueData?.summary ?? null;
        if (!items.length) {
            if (panel) panel.hidden = true;
            return;
        }
        if (!panel) {
            panel = ui.element('section', 'memory-cleanup-queue-panel');
            panel.id = 'memory-cleanup-queue-panel';
            panel.setAttribute('aria-label', '批量清理与重试队列');
            anchor.after(panel);
        }
        panel.hidden = false;
        const head = ui.element('div', 'memory-queue-head');
        const stats = [];
        if (summary?.awaitingApproval) stats.push(`待确认 ${summary.awaitingApproval}`);
        if (summary?.queued || summary?.running) stats.push(`处理中 ${(summary.queued || 0) + (summary.running || 0)}`);
        if (summary?.failedRetryable || summary?.failedTerminal) stats.push(`待重试 ${(summary.failedRetryable || 0) + (summary.failedTerminal || 0)}`);
        if (summary?.succeeded) stats.push(`已完成 ${summary.succeeded}`);
        const titleWrap = ui.element('div');
        titleWrap.append(
            ui.element('strong', '', '批量清理队列'),
            ui.element('span', 'muted memory-queue-stats', stats.join(' · ') || `共 ${items.length} 条`),
        );
        const btnWrap = ui.element('div', 'memory-queue-actions');
        if (summary?.awaitingApproval > 0) {
            const approveBtn = ui.element('button', 'button primary small', `批准清理 (${summary.awaitingApproval})`);
            approveBtn.type = 'button';
            approveBtn.addEventListener('click', async () => {
                approveBtn.disabled = true;
                try {
                    await core.approveCleanupQueue?.();
                    ui.toast?.('已批准待确认清理任务。');
                    await refreshCleanupQueuePanel();
                    await core.loadMemoryPage();
                } catch (e) { ui.toast?.(core.memoryFailure(e)); }
                finally { approveBtn.disabled = false; }
            });
            btnWrap.append(approveBtn);
        }
        if ((summary?.failedRetryable || 0) + (summary?.failedTerminal || 0) > 0) {
            const retryBtn = ui.element('button', 'button secondary small', '重试失败项');
            retryBtn.type = 'button';
            retryBtn.addEventListener('click', async () => {
                retryBtn.disabled = true;
                try {
                    await core.retryCleanupQueue?.();
                    ui.toast?.('已重新触发失败清理项。');
                    await refreshCleanupQueuePanel();
                } catch (e) { ui.toast?.(core.memoryFailure(e)); }
                finally { retryBtn.disabled = false; }
            });
            btnWrap.append(retryBtn);
        }
        if (summary?.succeeded > 0) {
            const clearBtn = ui.element('button', 'button quiet small', '清空已完成');
            clearBtn.type = 'button';
            clearBtn.addEventListener('click', async () => {
                await core.clearCompletedCleanupQueue?.().catch(() => {});
                await refreshCleanupQueuePanel();
            });
            btnWrap.append(clearBtn);
        }
        head.append(titleWrap, btnWrap);

        const statusLabelMap = {
            queued: '排队中',
            running: '清理中',
            awaiting_approval: '待确认',
            failed_retryable: '自动重试中',
            failed_terminal: '需人工核对',
            succeeded: '已清理',
        };
        const list = ui.element('ul', 'memory-queue-list');
        for (const row of items.slice(0, 12)) {
            const li = ui.element('li', `memory-queue-item is-${row.status}`);
            const main = ui.element('div', 'memory-queue-item-main');
            main.append(
                ui.element('span', `memory-queue-badge is-${row.status}`, statusLabelMap[row.status] || row.status),
                ui.element('span', 'memory-queue-text', row.textPreview || '已清理的记忆条目'),
            );
            if (row.lastErrorMessage) {
                main.append(ui.element('p', 'memory-queue-error', row.lastErrorMessage));
            }
            const rmBtn = ui.element('button', 'button quiet small', '移除');
            rmBtn.type = 'button';
            rmBtn.disabled = row.status === 'running';
            rmBtn.addEventListener('click', async () => {
                await core.removeCleanupQueueItems?.([row.id]).catch(() => {});
                await refreshCleanupQueuePanel();
            });
            li.append(main, rmBtn);
            list.append(li);
        }
        panel.replaceChildren(head, list);
    }

    async function refreshCleanupQueuePanel() {
        if (!core.loadCleanupQueue || core.state.currentView !== 'memory') return;
        try {
            const data = await core.loadCleanupQueue();
            renderCleanupQueuePanel(data);
        } catch { /* Mock fixtures without /cleanup-queue degrade quietly. */ }
    }

    function dedupeDeviceName(raw) {
        const parts = String(raw || '').split(/\s*·\s*/).map(s => s.trim()).filter(Boolean);
        const unique = [];
        for (const part of parts) if (!unique.length || unique[unique.length - 1].toLowerCase() !== part.toLowerCase()) unique.push(part);
        return unique.join(' · ') || '';
    }

    async function readDeviceCleanup() {
        if (!deviceCleanup || !core.readDeviceSync) return;
        const token = core.memoryIdentity(), generation = ++deviceCleanupGeneration;
        try {
            const payload = await core.readDeviceSync();
            if (generation !== deviceCleanupGeneration || !core.memoryIdentityCurrent(token)) return;
            const cleanups = payload.devices.filter(row => row.sync?.cleanup);
            const waiting = cleanups.filter(row => row.sync.cleanup.state === 'waiting_device');
            let waitingNames = [];
            if (waiting.length) {
                try {
                    const dir = core.state.cloudAuth?.mode === 'authenticated'
                        ? await core.cloudDirectory?.()
                        : await core.localDeviceDirectory?.();
                    if (generation !== deviceCleanupGeneration || !core.memoryIdentityCurrent(token)) return;
                    const directoryDevices = Array.isArray(dir?.devices) ? dir.devices : [];
                    waitingNames = [...new Set(waiting.map(row => {
                        const match = directoryDevices.find(d => d.id === row.deviceId || (row.cloudDeviceId && d.id === row.cloudDeviceId));
                        return match ? dedupeDeviceName(match.name) : '';
                    }).filter(Boolean))];
                } catch { /* Directory lookup is best-effort for display names. */ }
            }
            deviceCleanupSummary = { waiting: waiting.length, total: cleanups.length, error: false };
            deviceCleanup.hidden = !cleanups.length;
            const strong = deviceCleanup.querySelector('strong');
            const p = deviceCleanup.querySelector('p');
            if (strong) strong.textContent = waiting.length ? '等待设备回执' : '设备已确认清理';
            if (p) p.textContent = waiting.length
                ? (waitingNames.length
                    ? `${waiting.length} 台设备（${waitingNames.join('、')}）尚未确认遗忘清理。该设备重新连接同步，或在“设备”页移除不再使用的旧设备后，这里会自动更新。`
                    : `${waiting.length} 台设备尚未确认遗忘清理。设备重新连接并完成同步，或在“设备”页移除不再使用的设备后，这里会自动更新。`)
                : '已收到设备对本次遗忘清理的确认。';
            updateHealthPill(core.memory.status);
        } catch {
            if (generation !== deviceCleanupGeneration || !core.memoryIdentityCurrent(token)) return;
            deviceCleanupSummary = { waiting: 0, total: 0, error: true };
            deviceCleanup.hidden = false;
            const strong = deviceCleanup.querySelector('strong');
            const p = deviceCleanup.querySelector('p');
            if (strong) strong.textContent = '设备清理状态暂时无法读取';
            if (p) p.textContent = '请检查连接后重试。';
            updateHealthPill(core.memory.status);
        }
    }

    const listScope = () => `${core.state.identityGeneration}|${core.state.account?.ownerId ?? core.state.ownerId}|${core.memory.kind}|${core.memory.layer ?? 'all'}|${core.memory.filter ?? 'all'}|${core.memory.tag ?? ''}|${core.memory.query}|${JSON.stringify(core.memory.weekFilter)}`;

    function mountHistoryImports() {
        const owner = core.state.account?.ownerId;
        const host = maybeById('memory-tools-import-pane');
        if (!globalThis.WeftHistoryImportView || !owner || !host) return;
        if (importsView && importsOwner === owner) return;
        importsView?.destroy();
        importsOwner = owner;
        importsView = WeftHistoryImportView({
            target: host,
            owner: () => core.state.account?.ownerId,
            request: core.accessApi,
            desktop: globalThis.weftmateDesktop?.previewHistoryImport ? globalThis.weftmateDesktop : null,
            refreshMemory: () => { void core.loadMemoryPage(); void refreshPortraitQuietly(); },
        });
        host.replaceChildren(importsView.element);
    }

    function paintMemoryAvailability(status) {
        let node = ui.byId('chat-memory-notice');
        if (!node) {
            node = ui.element('p', 'connection-banner'); node.id = 'chat-memory-notice';
            node.setAttribute('role', 'status'); node.setAttribute('aria-live', 'polite');
            ui.byId('connection-banner').after(node);
        }
        const issues = status?.formationIssues ?? [];
        for (const old of document.querySelectorAll('[data-formation-notice]')) if (!issues.some(issue => issue.jobId === old.dataset.formationNotice)) old.remove();
        for (const issue of issues) {
            const row = [...document.querySelectorAll('.message.user')].find(row => row.dataset.memorySession === issue.sessionId && row.textContent.includes(issue.text));
            if (!row) continue;
            let target = row;
            for (let next = row.nextElementSibling; next && !next.classList.contains('user'); next = next.nextElementSibling) if (next.classList.contains('assistant')) { target = next; break; }
            if (target.querySelector(`[data-formation-notice="${CSS.escape(issue.jobId)}"]`)) continue;
            const hint = ui.element('div', 'memory-issue-bar'); hint.dataset.formationNotice = issue.jobId; hint.setAttribute('role', 'status');
            hint.append(WeftIcons.create('warn', 16), ui.element('span', '', issue.intent === 'correction' ? '这条纠正没有生效' : '这条内容尚未记住'));
            const action = ui.element('button', 'message-action', '查看'); action.type = 'button'; action.onclick = () => core.openMemory();
            hint.append(action); target.append(hint);
        }
        node.hidden = status?.state !== 'unavailable';
        node.textContent = node.hidden ? '' : '记忆暂时不可用，普通对话已保存，恢复后会自动整理。';
    }

    async function exportMemories(format) {
        const button = maybeById(`memory-export-${format}`); if (button) button.disabled = true;
        try {
            const identity = core.memoryIdentity();
            if (globalThis.weftmateDesktop?.exportMemories) {
                const result = await globalThis.weftmateDesktop.exportMemories(format, identity.ownerId);
                if (!core.memoryIdentityCurrent(identity)) return;
                if (result.canceled) { ui.toast('已取消导出。'); return; }
            } else {
                const result = await core.memoryRequest(`/export?format=${format}`);
                const url = URL.createObjectURL(new Blob([result.content], { type: `${result.contentType};charset=utf-8` }));
                const link = ui.element('a'); link.href = url; link.download = result.filename;
                document.body.append(link); link.click(); link.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
            ui.toast('我的记忆已导出，包含来源摘要。');
        } catch (error) {
            memoryStatus(core.memoryFailure(error), true);
            ui.toast?.(core.memoryFailure(error));
        } finally { if (button) button.disabled = false; }
    }

    function memoryStatus(message, error = false) {
        const node = ui.byId('memory-status');
        ui.paintMemoryHealth?.(core.memory.status);
        updateHealthPill(core.memory.status);
        if (core.memory.status?.state === 'disabled') {
            node.classList.remove('reply-status', 'reply-working');
            node.textContent = '这台电脑尚未启用记忆，暂时不能跨对话记住你告诉它的事。请在这台电脑';
            const download = ui.element('a', '', '下载并安装最新版');
            download.href = 'https://weftmate.com/downloads/';
            download.target = '_blank'; download.rel = 'noopener noreferrer';
            node.append(download, ' M-Weft，然后重新打开应用。聊天仍可使用。');
            node.classList.toggle('is-error', false);
            return;
        }
        if (['unavailable', 'degraded'].includes(core.memory.status?.state) &&
            core.memory.status.reasonCode === 'MEMORY_MODEL_UNAVAILABLE') {
            node.textContent = '记忆要用的模型还没设置好或暂时连不上，请检查模型设置。';
            const setup = ui.element('button', 'button secondary small', '设置模型');
            setup.type = 'button';
            setup.addEventListener('click', () => ui.openSettings('models'));
            node.append(setup);
            node.classList.toggle('is-error', true);
            return;
        }
        if (core.memory.status?.state === 'unavailable') {
            node.textContent = '记忆暂时没开，聊天仍可用；请';
            const repair = ui.element('a', '', '下载并重新安装');
            repair.href = 'https://weftmate.com/downloads/';
            repair.target = '_blank'; repair.rel = 'noopener noreferrer';
            node.append(repair, '，已有记忆会保留。');
            if (globalThis.weftmateDesktop?.repairSystem) {
                const retry = ui.element('button', 'button secondary small', '修复记忆');
                retry.type = 'button';
                retry.addEventListener('click', async () => {
                    retry.disabled = true;
                    try { await globalThis.weftmateDesktop.repairSystem('memory'); }
                    catch { /* Keep the download repair action available on failure. */ }
                    finally { retry.disabled = false; await core.openMemory(); }
                });
                node.append(retry);
            }
            node.classList.toggle('is-error', true);
            return;
        }
        const degraded = core.memory.status?.state === 'degraded';
        const modelNote = degraded && core.memory.status?.capabilities?.inject === false
            ? '当前记忆未用于模型回复。 ' : '';
        const processingNote = core.memory.status?.blockedBoundaryCount > 0
            ? '部分内容未能处理，已暂停自动重试。 '
            : core.memory.status?.pendingBoundaryCount > 0 ? '有来源待处理。 ' : '';
        const finalText = `${modelNote}${processingNote}${message}`;
        node.textContent = finalText;
        node.classList.toggle('is-error', error);
        node.classList.toggle('is-quiet', !error && !modelNote && !processingNote && finalText === '当前账户的这一类记忆为空。');
    }

    function detailStatus(message, error = false) {
        const node = ui.byId('memory-detail-status');
        node.textContent = message;
        node.classList.toggle('is-error', error);
        node.classList.toggle('is-quiet', !error && message === '详情与来源已读取。');
    }
    function detailError(message) { ui.errorAt('memory-detail-error', message); }
    function paintMemoryReceipt(message, requestId, action = 'none') {
        ui.byId('memory-receipt-text').textContent = message;
        ui.byId('memory-receipt-id').textContent = requestId;
        const receipt = ui.byId('memory-receipt');
        receipt.classList?.toggle?.('has-action', action !== 'none');
        ui.byId('memory-receipt-check').hidden = action === 'none';
        ui.byId('memory-receipt-check').textContent = action === 'retry-cleanup' ? '重试清理' : '核对处理结果';
        receipt.hidden = false;
    }

    /* ---------------- Portrait Card ---------------- */
    function renderPortrait(portrait = core.memory.portrait) {
        const list = maybeById('memory-portrait-list');
        const empty = maybeById('memory-portrait-empty');
        const updated = maybeById('memory-portrait-updated');
        const editor = maybeById('memory-portrait-editor');
        const titleEl = maybeById('memory-portrait-title');
        const callName = core.resolveRememberedCallName?.() || '';
        if (titleEl) titleEl.textContent = callName ? `${callName}的画像` : '个人画像';
        ui.syncRememberedCallName?.();
        if (!list || !empty) return;
        const bullets = Array.isArray(portrait?.bullets) ? portrait.bullets : [];
        if (editor && !editor.hidden) return;
        list.replaceChildren();
        for (const bullet of bullets) {
            const li = ui.element('li', 'memory-portrait-bullet');
            li.append(ui.element('span', 'memory-portrait-dot'), ui.element('span', '', maskTextView(bullet, null).text));
            list.append(li);
        }
        list.hidden = !bullets.length;
        empty.hidden = bullets.length > 0;
        if (updated) {
            if (portraitLoading) updated.textContent = '正在为你重新提炼画像…';
            else if (portrait?.updatedAt && bullets.length) {
                updated.textContent = `${portrait.manual ? '已手动编辑' : '自动提炼'} · ${core.formatDate ? core.formatDate(portrait.updatedAt) : ''}`;
            } else {
                updated.textContent = '根据你的置顶与近期有效记忆自动提炼';
            }
        }
    }

    async function refreshPortraitQuietly(force = false) {
        if (!core.loadMemoryPortrait || !core.refreshMemoryPortrait) return;
        const token = core.memoryIdentity();
        const gen = ++portraitGeneration;
        const refreshBtn = maybeById('memory-portrait-refresh');
        if (force) {
            portraitLoading = true;
            if (refreshBtn) refreshBtn.disabled = true;
            renderPortrait();
        }
        try {
            const portrait = force ? await core.refreshMemoryPortrait() : await core.loadMemoryPortrait();
            if (gen !== portraitGeneration || !core.memoryViewCurrent(token)) return;
            renderPortrait(portrait);
            renderMemoryItems();
            if (force) ui.toast?.('个人画像已更新。');
        } catch {
            // Mock fixtures without /portrait return 404; degrade quietly.
        } finally {
            if (gen === portraitGeneration) {
                portraitLoading = false;
                if (refreshBtn) refreshBtn.disabled = false;
                renderPortrait();
            }
        }
    }

    /* ---------------- Filter & Tag Bar ---------------- */
    function renderFilterBar() {
        const bar = maybeById('memory-filter-bar');
        if (!bar) return;
        const activeLayer = core.memory.layer ?? 'all';
        const activeFilter = core.memory.filter ?? 'all';
        const activeTag = core.memory.tag ?? '';
        const lc = core.memory.layerCounts ?? {};
        bar.replaceChildren();
        const makePill = (label, active, onClick, extraClass = '') => {
            const btn = ui.element('button', `memory-filter-pill${extraClass ? ' ' + extraClass : ''}`, label);
            btn.type = 'button';
            btn.setAttribute('aria-pressed', String(active));
            btn.addEventListener('click', onClick);
            return btn;
        };
        const layerDefs = [
            { id: 'all', label: '全部', count: lc.all },
            { id: 'profile', label: '用户画像', count: lc.profile },
            { id: 'episode', label: '对话事件', count: lc.episode },
            { id: 'task', label: '任务记忆', count: lc.task },
        ];
        for (const def of layerDefs) {
            const text = Number.isSafeInteger(def.count) && def.count > 0 && def.id !== 'all'
                ? `${def.label} (${def.count})` : def.label;
            bar.append(makePill(text, activeLayer === def.id && activeFilter === 'all' && !activeTag, () => {
                core.setMemoryLayer?.(def.id);
                core.setMemoryViewFilter?.('all', '');
                void core.loadMemoryPage();
            }, 'is-layer'));
        }
        const layerDivider = ui.element('span', 'memory-filter-divider');
        layerDivider.setAttribute('aria-hidden', 'true');
        bar.append(layerDivider);
        bar.append(
            makePill(core.memory.pinnedCount ? `置顶 (${core.memory.pinnedCount})` : '置顶', activeFilter === 'pinned' && !activeTag, () => {
                core.setMemoryLayer?.('all');
                core.setMemoryViewFilter?.('pinned', '');
                void core.loadMemoryPage();
            }),
            makePill(core.memory.mutedCount ? `已停用 (${core.memory.mutedCount})` : '已停用', activeFilter === 'muted' && !activeTag, () => {
                core.setMemoryLayer?.('all');
                core.setMemoryViewFilter?.('muted', '');
                void core.loadMemoryPage();
            }),
            makePill(core.memory.expiredCount ? `已过期 (${core.memory.expiredCount})` : '已过期', activeFilter === 'expired' && !activeTag, () => {
                core.setMemoryLayer?.('all');
                core.setMemoryViewFilter?.('expired', '');
                void core.loadMemoryPage();
            }),
        );
        const tags = Array.isArray(core.memory.allTags) ? core.memory.allTags : [];
        if (tags.length) {
            const divider = ui.element('span', 'memory-filter-divider');
            divider.setAttribute('aria-hidden', 'true');
            bar.append(divider);
            for (const row of tags.slice(0, 10)) {
                bar.append(makePill(`#${row.name}`, activeTag === row.name, () => {
                    core.setMemoryLayer?.('all');
                    core.setMemoryViewFilter?.('all', activeTag === row.name ? '' : row.name);
                    void core.loadMemoryPage();
                }, 'is-tag'));
            }
        }
    }

    /* ---------------- Batch Bar ---------------- */
    function syncBatchBar() {
        const bar = maybeById('memory-batch-bar');
        const toggle = maybeById('memory-batch-toggle');
        const view = maybeById('memory-view');
        const on = core.memory.batchMode === true;
        if (view) view.classList.toggle('is-batch-mode', on);
        if (toggle) {
            toggle.setAttribute('aria-pressed', String(on));
            toggle.textContent = on ? '退出批量' : '批量管理';
        }
        if (!bar) return;
        bar.hidden = !on;
        const selectedCount = core.memory.selectedKeys?.size ?? 0;
        const countNode = maybeById('memory-batch-count');
        if (countNode) countNode.textContent = `已选 ${selectedCount} 条`;
        const allCheck = maybeById('memory-batch-all');
        if (allCheck) allCheck.checked = core.memory.items.length > 0 && selectedCount >= core.memory.items.length;
        for (const id of ['memory-batch-pin', 'memory-batch-mute', 'memory-batch-delete']) {
            const btn = maybeById(id);
            if (btn) btn.disabled = selectedCount === 0;
        }
    }

    /* ---------------- Quick Actions on Cards ---------------- */
    async function quickTogglePin(item, btn) {
        if (!core.patchMemoryItem) return;
        if (btn) btn.disabled = true;
        try {
            const nextPinned = !item.pinned;
            await core.patchMemoryItem(item.kind, item.id, { pinned: nextPinned });
            ui.toast?.(nextPinned ? '已置顶为核心记忆，每次对话必带。' : '已取消置顶。');
            await core.loadMemoryPage();
            void refreshPortraitQuietly();
        } catch (error) {
            ui.toast?.(core.memoryFailure(error));
        } finally { if (btn) btn.disabled = false; }
    }

    async function quickToggleMute(item, btn) {
        if (!core.patchMemoryItem) return;
        if (btn) btn.disabled = true;
        try {
            const nextMuted = !isMutedItem(item);
            await core.patchMemoryItem(item.kind, item.id, { muted: nextMuted });
            ui.toast?.(nextMuted ? '已停用，不再用于后续对话。' : '已恢复使用这条记忆。');
            await core.loadMemoryPage();
            void refreshPortraitQuietly();
        } catch (error) {
            ui.toast?.(core.memoryFailure(error));
        } finally { if (btn) btn.disabled = false; }
    }

    async function quickForgetItem(item, row, btn, actionsBar) {
        if (btn.dataset.confirming !== 'true') {
            btn.dataset.confirming = 'true';
            btn.classList.add('is-confirming');
            actionsBar?.classList.add('is-confirming');
            btn.replaceChildren(document.createTextNode('确认忘掉'));
            btn.setAttribute('aria-label', '再次点击确认忘掉（保留聊天）');
            btn.title = '再次点击确认忘掉（保留原聊天）';
            setTimeout(() => {
                if (btn.dataset.confirming === 'true') {
                    delete btn.dataset.confirming;
                    btn.classList.remove('is-confirming');
                    actionsBar?.classList.remove('is-confirming');
                    if (globalThis.WeftIcons) btn.replaceChildren(WeftIcons.create('trash', 15));
                    btn.setAttribute('aria-label', '一键忘掉（保留聊天）');
                    btn.title = '忘掉（保留原聊天）';
                }
            }, 4000);
            return;
        }
        delete btn.dataset.confirming;
        btn.disabled = true;
        btn.replaceChildren(document.createTextNode('处理中…'));
        row.classList.add('is-deleting');
        try {
            if (item.kind === 'manual') {
                await core.deleteManualMemory(item.id);
            } else if (item.kind === 'episode' && core.deleteEpisodeMemory) {
                await core.deleteEpisodeMemory(item.id);
            } else {
                const res = await core.batchDeleteMemories([{ kind: item.kind, id: item.id }], false);
                if (res?.failed?.length) {
                    const reason = res.failed[0].reasonCode;
                    ui.toast?.(reason === 'MEMORY_DELETE_CONFLICT'
                        ? '这条记忆和另一条共享同一句原话，可先停用或点开详情核对。'
                        : '暂时无法忘掉这条记忆，请点开详情核对。');
                    row.classList.remove('is-deleting');
                    actionsBar?.classList.remove('is-confirming');
                    btn.classList.remove('is-confirming');
                    btn.disabled = false;
                    if (globalThis.WeftIcons) btn.replaceChildren(WeftIcons.create('trash', 15));
                    return;
                }
            }
            const receipt = maybeById('memory-receipt');
            if (receipt && !core.memory.unresolvedMarker && !core.memory.cleanupMarker) receipt.hidden = true;
            ui.toast?.('已忘掉这条记忆（原聊天已保留）。');
            await core.loadMemoryPage();
            void refreshPortraitQuietly();
        } catch (error) {
            row.classList.remove('is-deleting');
            actionsBar?.classList.remove('is-confirming');
            btn.classList.remove('is-confirming');
            btn.disabled = false;
            if (globalThis.WeftIcons) btn.replaceChildren(WeftIcons.create('trash', 15));
            ui.toast?.(core.memoryFailure(error));
        }
    }

    function buildMemoryCard(item, owner) {
        const row = ui.element('li', `memory-item memory-card${item.pinned ? ' is-pinned' : ''}${isMutedItem(item) ? ' is-muted' : ''}`);
        row.dataset.memoryId = item.id;
        row.dataset.memoryKind = item.kind;
        const key = itemKey(item.kind, item.id);

        if (core.memory.batchMode) {
            const checkWrap = ui.element('label', 'memory-card-check');
            const checkbox = ui.element('input');
            checkbox.type = 'checkbox';
            checkbox.checked = core.memory.selectedKeys?.has(key) === true;
            checkbox.setAttribute('aria-label', '选择这条记忆');
            checkbox.addEventListener('change', () => {
                if (checkbox.checked) core.memory.selectedKeys?.add(key);
                else core.memory.selectedKeys?.delete(key);
                row.classList.toggle('is-selected', checkbox.checked);
                syncBatchBar();
            });
            checkWrap.append(checkbox);
            row.append(checkWrap);
            row.classList.toggle('is-selected', checkbox.checked);
        }

        const button = ui.element('button', 'memory-item-button');
        button.type = 'button';
        const rawCardText = typeof item.text === 'string'
            ? `${item.text}${item.truncated === true ? '\n（仅显示片段）' : ''}` : '内容暂不可用';
        const cardView = typeof item.text === 'string' ? maskTextView(rawCardText, key) : { text: rawCardText, hasSecrets: false, revealed: false };
        const textSpan = ui.element('span', 'memory-item-text', cardView.text);
        button.append(textSpan);

        const metaParts = [];
        const layerLabel = { profile: '用户画像', episode: '对话事件', task: '任务记忆' }[item.layer] ?? null;
        if (layerLabel) metaParts.push(layerLabel);
        if (item.topic && !['个人情况', '对话记录', '任务上下文'].includes(item.topic)) metaParts.push(item.topic);
        if ((item.version ?? 1) > 1) metaParts.push(`v${item.version}`);
        metaParts.push(item.kind === 'manual' ? '手动添加' : item.kind === 'episode' ? '时间线记录' : '对话记住');
        const life = core.memoryLifecycle(item);
        if (life && life !== '当前有效') metaParts.push(life);
        if ((item.occurredAt || item.updatedAt) && core.formatDate) metaParts.push(core.formatDate(item.occurredAt || item.updatedAt));
        const metaRow = ui.element('span', 'memory-item-meta', metaParts.join(' · '));
        button.append(metaRow);

        if (!core.memoryPathId(item.id)) {
            button.disabled = true;
            button.append(ui.element('span', 'memory-item-meta', '暂时无法打开这条记忆的详情。'));
        } else {
            button.addEventListener('click', () => {
                openQuickEditOnLoad = false;
                void core.openMemoryDetail(item.kind, item.id);
            });
        }

        const mainCol = ui.element('div', 'memory-card-main');
        mainCol.append(button);

        const footRow = ui.element('div', 'memory-card-foot');
        let hasFoot = false;
        if (cardView.hasSecrets) {
            hasFoot = true;
            const revealBtn = ui.element('button', `memory-source-link memory-secret-toggle${cardView.revealed ? ' is-active' : ''}`, cardView.revealed ? '隐藏密码' : '显示密码');
            revealBtn.type = 'button';
            revealBtn.setAttribute('aria-pressed', String(cardView.revealed));
            if (globalThis.WeftIcons) revealBtn.prepend(WeftIcons.create('key', 13));
            revealBtn.addEventListener('click', e => {
                e.stopPropagation();
                if (revealedSecretKeys.has(key)) revealedSecretKeys.delete(key);
                else revealedSecretKeys.add(key);
                const updated = maskTextView(rawCardText, key);
                textSpan.textContent = updated.text;
                revealBtn.setAttribute('aria-pressed', String(updated.revealed));
                revealBtn.classList.toggle('is-active', updated.revealed);
                revealBtn.replaceChildren(...(globalThis.WeftIcons ? [WeftIcons.create('key', 13)] : []),
                    document.createTextNode(updated.revealed ? '隐藏密码' : '显示密码'));
            });
            footRow.append(revealBtn);
        }
        if (Array.isArray(item.tags) && item.tags.length) {
            hasFoot = true;
            for (const tag of item.tags) {
                const chip = ui.element('button', 'memory-tag-chip', `#${tag}`);
                chip.type = 'button';
                chip.addEventListener('click', e => {
                    e.stopPropagation();
                    core.setMemoryViewFilter?.('all', core.memory.tag === tag ? '' : tag);
                    void core.loadMemoryPage();
                });
                footRow.append(chip);
            }
        }
        const ids = item.sourceConversationIds ?? (item.sourceSessionId ? [item.sourceSessionId] : []);
        for (const id of ids) {
            hasFoot = true;
            const source = ui.element('button', 'memory-source-link', '来源对话');
            source.type = 'button';
            source.setAttribute('aria-label', '查看来源对话');
            source.addEventListener('click', async e => {
                e.stopPropagation();
                ui.hideSettingsDialog?.();
                try { await core.selectSession(id); } catch (error) { ui.toast?.(core.failureMessage(error)); }
            });
            source.prepend(WeftIcons.create('chat', 14));
            footRow.append(source);
        }
        if (!ids.length && item.importSources?.length) {
            hasFoot = true;
            const imported = item.importSources[0];
            const source = ui.element('button', 'memory-source-link',
                `来自 ${imported.appName}${imported.originalAt ? ' · ' + new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long' }).format(new Date(imported.originalAt)) : ''}`);
            source.type = 'button';
            source.addEventListener('click', e => { e.stopPropagation(); void core.openMemoryDetail(item.kind, item.id); });
            source.prepend(WeftIcons.create('chat', 14));
            footRow.append(source);
        }
        if (hasFoot) mainCol.append(footRow);
        row.append(mainCol);

        // Hover-revealed quick action bar (icons only — keeps text clean and memoryButton unambiguous).
        if (!core.memory.batchMode && globalThis.WeftIcons) {
            const actions = ui.element('div', 'memory-card-actions');
            const pinBtn = ui.element('button', `memory-quick-btn${item.pinned ? ' is-active' : ''}`);
            pinBtn.type = 'button';
            pinBtn.setAttribute('aria-label', item.pinned ? '取消置顶' : '置顶为核心记忆');
            pinBtn.title = item.pinned ? '取消置顶' : '置顶（每次对话必带）';
            pinBtn.append(WeftIcons.create('pin', 15));
            pinBtn.addEventListener('click', e => { e.stopPropagation(); void quickTogglePin(item, pinBtn); });

            const editBtn = ui.element('button', 'memory-quick-btn');
            editBtn.type = 'button';
            editBtn.setAttribute('aria-label', '润色或打标签');
            editBtn.title = '润色 / 打标签';
            editBtn.append(WeftIcons.create('edit', 15));
            editBtn.addEventListener('click', e => {
                e.stopPropagation();
                openQuickEditOnLoad = true;
                void core.openMemoryDetail(item.kind, item.id);
            });

            const muteBtn = ui.element('button', `memory-quick-btn${isMutedItem(item) ? ' is-active' : ''}`);
            muteBtn.type = 'button';
            muteBtn.setAttribute('aria-label', isMutedItem(item) ? '恢复使用' : '停用这条记忆');
            muteBtn.title = isMutedItem(item) ? '恢复使用' : '暂时停用';
            muteBtn.append(WeftIcons.create(isMutedItem(item) ? 'play' : 'pause', 15));
            muteBtn.addEventListener('click', e => { e.stopPropagation(); void quickToggleMute(item, muteBtn); });

            const delBtn = ui.element('button', 'memory-quick-btn is-danger');
            delBtn.type = 'button';
            delBtn.setAttribute('aria-label', '一键忘掉（保留聊天）');
            delBtn.title = '忘掉（保留原聊天）';
            delBtn.append(WeftIcons.create('trash', 15));
            delBtn.addEventListener('click', e => { e.stopPropagation(); void quickForgetItem(item, row, delBtn, actions); });

            actions.append(pinBtn, editBtn, muteBtn, delBtn);
            row.append(actions);
        }

        return row;
    }

    function renderMemoryItems() {
        ui.syncRememberedCallName?.();
        mountHistoryImports();
        renderFilterBar();
        syncBatchBar();
        let week = maybeById('memory-week-filter');
        if (!week && maybeById('memory-search-form')) {
            week = ui.element('button', 'button secondary small');
            week.id = 'memory-week-filter'; week.type = 'button';
            week.textContent = '正在查看这一周的记忆 · 查看全部';
            week.onclick = () => { core.memory.weekFilter = null; void core.loadMemoryPage(); };
            ui.byId('memory-search-form').before(week);
        }
        if (week) week.hidden = !core.memory.weekFilter;

        const list = ui.byId('memory-list');
        const pinnedSection = maybeById('memory-pinned-section');
        const pinnedList = maybeById('memory-pinned-list');
        const allHeading = maybeById('memory-all-heading');
        const owner = core.state.account?.ownerId ?? core.state.ownerId;
        const canSplitPinned = Boolean(pinnedSection && pinnedList) &&
            (core.memory.filter ?? 'all') === 'all' && !core.memory.tag && !core.memory.query;

        const pinnedItems = canSplitPinned ? core.memory.items.filter(item => item.pinned === true) : [];
        const regularItems = canSplitPinned ? core.memory.items.filter(item => item.pinned !== true) : core.memory.items;

        if (pinnedSection && pinnedList) {
            pinnedSection.hidden = pinnedItems.length === 0;
            const pinnedRows = pinnedItems.map(item => buildMemoryCard(item, owner));
            if (globalThis.WeftControls?.reconcile) WeftControls.reconcile(pinnedList, pinnedRows);
            else pinnedList.replaceChildren(...pinnedRows);
        }
        if (allHeading) allHeading.hidden = pinnedItems.length === 0 || regularItems.length === 0;

        const rows = regularItems.map(item => buildMemoryCard(item, owner));
        if (!rows.length && !pinnedItems.length) {
            const hasFilter = Boolean(core.memory.query || core.memory.tag || (core.memory.filter && core.memory.filter !== 'all'));
            const empty = ui.element('li', 'memory-empty',
                hasFilter
                    ? '没有找到匹配的记忆，试试换个关键词或清除筛选。'
                    : '还没有记忆。聊聊你的习惯和偏好，或点右上角「添加记忆」手动记下重要事项。');
            rows.push(empty);
        }
        if (globalThis.WeftControls?.reconcile) WeftControls.reconcile(list, rows);
        else list.replaceChildren(...rows);

        renderedScope = listScope();
        list.removeAttribute('aria-busy');
        memoryRows.clear();
        ui.byId('memory-more').hidden = !core.memory.hasMore;
        ui.paintMemoryHealth?.(core.memory.status);
        updateHealthPill(core.memory.status);
        if (sphereView && (!core.memory.sphere || !Array.isArray(core.memory.sphere.items))) {
            sphereView.setData({
                items: core.memory.items,
                portrait: core.memory.portrait,
                cleanupQueue: core.memory.cleanupQueue,
                status: core.memory.status,
            });
        }
        globalThis.WeftMotion?.content(list, JSON.stringify(memoryFilterInput()));
    }

    /* ---------------- Right-Side Detail Drawer ---------------- */
    function renderDrawerCuratedControls(item) {
        const badge = maybeById('memory-drawer-origin-badge');
        if (badge) {
            const lText = { profile: '用户画像', episode: '对话事件', task: '任务记忆' }[item.layer] ?? '';
            const vText = (item.version ?? 1) > 1 ? ` · v${item.version}` : '';
            const originText = item.kind === 'manual' ? '手动添加' : item.kind === 'episode' ? '对话时间线' : '对话记住';
            badge.textContent = `${lText ? `${lText} · ` : ''}${originText}${vText}`;
        }
        // Render revision history & one-click rollback for versioned memories
        const detailBody = maybeById('memory-detail-body');
        if (detailBody) {
            let revWrap = maybeById('memory-drawer-revisions-wrap');
            const revisions = Array.isArray(item.revisions) ? item.revisions : [];
            if (item.kind === 'manual' && revisions.length > 0) {
                if (!revWrap) {
                    revWrap = ui.element('section', 'memory-drawer-revisions');
                    revWrap.id = 'memory-drawer-revisions-wrap';
                    const sourcesWrapNode = maybeById('memory-drawer-sources-wrap');
                    if (sourcesWrapNode) sourcesWrapNode.before(revWrap);
                    else detailBody.append(revWrap);
                }
                revWrap.hidden = false;
                const heading = ui.element('h3', 'memory-drawer-section-title', `历史版本（共 ${revisions.length} 个旧版，可随时恢复）`);
                const revList = ui.element('ul', 'memory-revisions-list');
                for (const rev of [...revisions].reverse()) {
                    const li = ui.element('li', 'memory-revision-row');
                    const info = ui.element('div', 'memory-revision-info');
                    info.append(
                        ui.element('span', 'memory-revision-ver', `v${rev.version}${rev.updatedAt && core.formatDate ? ` · ${core.formatDate(rev.updatedAt)}` : ''}`),
                        ui.element('p', 'memory-revision-text', maskTextView(rev.text, null).text),
                    );
                    const restoreBtn = ui.element('button', 'button secondary small', '恢复此版');
                    restoreBtn.type = 'button';
                    restoreBtn.addEventListener('click', async () => {
                        restoreBtn.disabled = true;
                        try {
                            const restored = await core.restoreMemoryRevision?.(item.id, rev.version);
                            if (restored?.item) {
                                core.memory.selected = { ...core.memory.selected, item: restored.item };
                                paintMemoryDetail({ item: restored.item, worldRevision: 0 });
                                ui.toast?.(`已恢复至 v${rev.version} 内容（当前版本 v${restored.item.version}）。`);
                                void core.loadMemoryPage();
                                void refreshPortraitQuietly();
                            }
                        } catch (e) {
                            detailError(core.memoryFailure(e));
                            restoreBtn.disabled = false;
                        }
                    });
                    li.append(info, restoreBtn);
                    revList.append(li);
                }
                revWrap.replaceChildren(heading, revList);
            } else if (revWrap) {
                revWrap.hidden = true;
            }
        }
        const pinBtn = maybeById('memory-drawer-pin');
        const pinSwitch = maybeById('memory-drawer-pin-switch');
        const activeSwitch = maybeById('memory-drawer-active-switch');
        const pinned = item.pinned === true;
        const active = !isMutedItem(item);
        if (pinBtn) {
            pinBtn.setAttribute('aria-pressed', String(pinned));
            pinBtn.classList.toggle('is-active', pinned);
            pinBtn.title = pinned ? '取消置顶' : '置顶为核心记忆（每次对话必带）';
        }
        if (pinSwitch) pinSwitch.setAttribute('aria-checked', String(pinned));
        if (activeSwitch) activeSwitch.setAttribute('aria-checked', String(active));

        const tagsList = maybeById('memory-drawer-tags-list');
        const tagSuggestions = maybeById('memory-drawer-tag-suggestions');
        const currentTags = Array.isArray(item.tags) ? item.tags : [];
        if (tagsList) {
            tagsList.replaceChildren();
            for (const tag of currentTags) {
                const pill = ui.element('span', 'memory-drawer-tag-pill');
                pill.append(ui.element('span', '', `#${tag}`));
                const remove = ui.element('button', 'memory-drawer-tag-remove', '×');
                remove.type = 'button';
                remove.setAttribute('aria-label', `移除标签 ${tag}`);
                remove.addEventListener('click', () => {
                    void updateSelectedTags(currentTags.filter(t => t !== tag));
                });
                pill.append(remove);
                tagsList.append(pill);
            }
            if (!currentTags.length) tagsList.append(ui.element('span', 'muted memory-tags-empty', '还没有标签，点击下方快速添加'));
        }
        if (tagSuggestions) {
            tagSuggestions.replaceChildren();
            for (const tag of SUGGESTED_TAGS) {
                if (currentTags.includes(tag)) continue;
                const btn = ui.element('button', 'memory-tag-suggest-btn', `+ #${tag}`);
                btn.type = 'button';
                btn.addEventListener('click', () => { void updateSelectedTags([...currentTags, tag]); });
                tagSuggestions.append(btn);
            }
        }

        const sourcesWrap = maybeById('memory-drawer-sources-wrap');
        if (sourcesWrap) sourcesWrap.hidden = item.kind === 'manual';

        const jumpWrap = maybeById('memory-drawer-source-jump');
        if (jumpWrap) {
            jumpWrap.replaceChildren();
            const listItem = core.memory.items?.find(x => x.kind === item.kind && x.id === item.id);
            const ids = item.sourceConversationIds?.length ? item.sourceConversationIds : (listItem?.sourceConversationIds ?? []);
            for (const id of ids) {
                const jump = ui.element('button', 'memory-source-link', '前往来源对话');
                jump.type = 'button';
                jump.prepend(WeftIcons.create('chat', 14));
                jump.addEventListener('click', async () => {
                    core.closeMemoryDetail();
                    ui.hideSettingsDialog?.();
                    try { await core.selectSession(id); } catch (error) { ui.toast?.(core.failureMessage(error)); }
                });
                jumpWrap.append(jump);
            }
        }

        const editBox = maybeById('memory-drawer-edit-box');
        const editText = maybeById('memory-drawer-edit-text');
        if (editBox && editText) {
            if (openQuickEditOnLoad) {
                openQuickEditOnLoad = false;
                editBox.hidden = false;
                editText.value = item.text ?? '';
                editText.focus();
            } else {
                editBox.hidden = true;
            }
        }
    }

    async function updateSelectedPatch(patch, toastMsg) {
        const selected = core.memory.selected;
        if (!selected || !core.patchMemoryItem) return;
        try {
            const res = await core.patchMemoryItem(selected.kind, selected.id, patch);
            if (core.memory.selected?.id === selected.id && res?.item) {
                core.memory.selected = { ...core.memory.selected, item: res.item };
                paintMemoryDetail({ item: res.item, worldRevision: res.worldRevision ?? selected.worldRevision });
            }
            if (toastMsg) ui.toast?.(toastMsg);
            void core.loadMemoryPage();
            void refreshPortraitQuietly();
        } catch (error) {
            detailError(core.memoryFailure(error));
        }
    }

    async function updateSelectedTags(nextTags) {
        await updateSelectedPatch({ tags: nextTags });
    }

    function renderMemorySources(sources) {
        lastDetailSources = Array.isArray(sources) ? sources : [];
        const detailKey = lastDetailItem ? itemKey(lastDetailItem.kind, lastDetailItem.id) : null;
        if (lastDetailItem) syncDetailSecretToggle(lastDetailItem, lastDetailSources);
        const list = ui.byId('memory-sources');
        list.replaceChildren();
        if (!lastDetailSources.length) {
            ui.byId('memory-sources-status').textContent = '当前没有可展示的来源。';
            return;
        }
        ui.byId('memory-sources-status').textContent = '';
        const currentnessLabels = new Map([
            ['current', '当前来源'],
            ['not_current', '来源不再支持当前理解'],
            ['evidence_deleted', '来源已删除'],
            ['evidence_local_read_denied', '来源未允许本机模型读取'],
            ['evidence_cloud_read_denied', '来源未允许云端模型读取'],
            ['evidence_not_model_readable', '来源当前不可供模型读取'],
            ['evidence_missing', '来源记录未找到'],
            ['evidence_subject_mismatch', '来源账户不匹配'],
        ]);
        for (const source of lastDetailSources) {
            const row = ui.element('li', 'memory-source');
            const currentness = source.relation === 'superseded_by' ? '取代这条理解的纠正原话' : currentnessLabels.get(source.currentnessState) ?? '来源状态待确认';
            const imported = source.importSource;
            const meta = ui.element('p', 'memory-source-meta', imported
                ? `来自 ${imported.appName}，${imported.originalAt ? new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long' }).format(new Date(imported.originalAt)) : '日期不明'}的一段对话`
                : `${currentness}${source.recordedAt ? ` · 记录于 ${core.formatDate(source.recordedAt)}` : ''}`);
            const summaryText = typeof source.summary === 'string' && source.summary.trim()
                ? maskTextView(source.summary, detailKey).text : source.contentAvailable === false ? '此来源当前不可读。' : '摘要当前不可用。';
            const summary = ui.element('p', 'memory-source-summary', summaryText);
            const rawSourceText = source.contentAvailable === true && typeof source.rawContent === 'string'
                ? `${globalThis.WeftImportSourceText?.(source) ?? source.rawContent}${source.rawContentTruncated === true ? '\n（仅显示可读片段）' : ''}` : null;
            const raw = ui.element('p', 'memory-source-raw', rawSourceText !== null ? maskTextView(rawSourceText, detailKey).text : '原文当前不可用。');
            if (imported) row.append(meta, raw);
            else row.append(meta, summary, raw);
            list.append(row);
        }
    }

    function renderMemoryMode() {
        const mode = core.memory.mode;
        ui.byId('memory-detail-body').hidden = false;
        ui.byId('memory-correct-panel').hidden = mode !== 'correct';
        ui.byId('memory-confirm-panel').hidden = !['mute', 'delete'].includes(mode);
        ui.byId('memory-detail-back').hidden = mode === 'detail';
        ui.byId('memory-detail-check').hidden = !core.memory.unresolvedMarker && !core.memory.cleanupMarker;
        ui.byId('memory-detail-check').textContent = core.memory.cleanupMarker?.cleanupState === 'pending'
            && core.memory.cleanupMarker?.retryUnknown !== true
            && !core.memory.unresolvedMarker ? '重试清理' : '核对处理结果';
        ui.byId('memory-detail-check').disabled = core.memory.cleanupRetrying;
        ui.byId('memory-correct-action').hidden = mode !== 'detail' || !core.memoryActionAllowed('correct');
        ui.byId('memory-mute-action').hidden = mode !== 'detail' || !core.memoryActionAllowed('mute');
        ui.byId('memory-delete-action').hidden = mode !== 'detail' || !core.memoryActionAllowed('delete');
        ui.byId('memory-confirm-action').hidden = mode === 'detail';
        ui.byId('memory-delete-boundary').hidden = mode !== 'delete';
        if (mode === 'correct') {
            ui.byId('memory-confirm-action').textContent = '保存纠正';
            ui.byId('memory-correct-text').value = core.memory.drafts.get(`${core.memory.selected.kind}|${core.memory.selected.id}`) ?? '';
        } else if (mode === 'mute') {
            ui.byId('memory-confirm-action').textContent = '确认停用';
            ui.byId('memory-confirm-copy').textContent = '停用后仍可查看记忆和来源，但不再用于之后的回答。';
        } else if (mode === 'delete') {
            ui.byId('memory-confirm-action').textContent = '确认忘掉';
            ui.byId('memory-confirm-copy').textContent = core.memory.selected?.kind === 'manual'
                ? '忘掉后会从你的手动记忆中永久移除，之后不再带入对话。'
                : '忘掉会清除来源及以下记忆，之后的记忆导出不再包含它们。';
            let scope = document.getElementById('memory-forget-scope');
            if (!scope) { scope = ui.element('div'); scope.id = 'memory-forget-scope'; ui.byId('memory-confirm-panel').append(scope); }
            scope.replaceChildren(); scope.hidden = false;
            const preview = core.memory.forgetPreview;
            if (core.memory.selected?.kind !== 'manual') {
                const status = ui.element('p', '', preview ? `将忘掉 ${preview.itemCount} 项记忆，清除 ${preview.evidenceCount} 条来源。以下内容会一起忘掉：`
                    : core.memory.forgetPreviewError || '');
                if (!preview && !core.memory.forgetPreviewError && globalThis.WeftControls?.skeleton) status.append(WeftControls.skeleton({ rows: 1, compact: true, tag: 'span' }));
                status.setAttribute('role', 'status'); scope.append(status);
                if (preview) {
                    const list = ui.element('ul', 'memory-sources');
                    for (const item of preview.items) list.append(ui.element('li', '', core.forgetItemSummary(item)));
                    scope.append(list);
                } else if (core.memory.forgetPreviewError && !core.memory.forgetPreviewLoading) {
                    const retry = ui.element('button', 'button secondary small', '重新读取遗忘范围');
                    retry.type = 'button';
                    retry.addEventListener('click', () => { void core.setMemoryMode('delete'); });
                    scope.append(retry);
                }
                const label = ui.element('label', 'memory-forget-option'), checkbox = ui.element('input'); checkbox.type = 'checkbox';
                checkbox.checked = core.memory.deleteConversationSnippets === true;
                checkbox.addEventListener('change', () => { core.memory.deleteConversationSnippets = checkbox.checked; });
                label.append(checkbox, document.createTextNode('同时删除对话里含这句话的原话')); scope.append(label);
            }
            ui.byId('memory-delete-boundary').textContent = '默认保留聊天原话；勾选后，同时删除聊天记录里的这几句原话。以前的备份不受影响。';
        }
        const scope = document.getElementById('memory-forget-scope'); if (scope) scope.hidden = mode !== 'delete';
        ui.byId('memory-confirm-action').disabled = !!core.memory.activeOperation || !!core.memory.unresolvedMarker || !!core.memory.selected?.stale
            || mode === 'delete' && !core.memory.forgetPreview;
        globalThis.WeftMotion?.content(ui.byId('memory-detail-body').parentElement, mode);
    }

    function handleMemoryReceiptAction() {
        const unknown = core.storedMemoryMarker(core.memoryMarkerKey()) ?? core.memory.unresolvedMarker;
        if (unknown) { void core.recoverMemoryReceipt(); return; }
        const cleanup = core.storedCleanupMarkers(core.memoryCleanupKey()).find(entry => entry.requestId === ui.byId('memory-receipt-id').textContent) ?? core.memory.cleanupMarker;
        if (cleanup?.cleanupOnly && cleanup.cleanupState === 'pending' && cleanup.retryUnknown !== true)
            void core.retryMemoryCleanup();
        else
            void core.recoverMemoryReceipt();
    }

    function resetMemoryControls() {
        sphereView?.reset?.();
        sphereView?.setVisible?.(false);
        revealedSecretKeys.clear();
        lastDetailItem = null;
        lastDetailSources = [];
        closeSyncedMemory();
        deviceCleanupGeneration++;
        deviceCleanupSummary = { waiting: 0, total: 0, error: false };
        if (deviceCleanup) deviceCleanup.hidden = true;
        const pop = maybeById('memory-health-popover');
        if (pop) pop.hidden = true;
        memoryRows.clear();
        resetIngestion();
        if (maybeById('memory-kind')) ui.byId('memory-kind').value = 'all';
        ui.byId('memory-query').value = '';
        ui.byId('memory-list').replaceChildren();
        maybeById('memory-pinned-list')?.replaceChildren();
        if (maybeById('memory-pinned-section')) maybeById('memory-pinned-section').hidden = true;
        if (maybeById('memory-all-heading')) maybeById('memory-all-heading').hidden = true;
        ui.byId('memory-more').hidden = true;
        ui.byId('memory-receipt').hidden = true;
        ui.byId('memory-detail-text').textContent = '';
        ui.byId('memory-sources').replaceChildren();
        ui.byId('memory-correct-text').value = '';
        renderPortrait(null);
        renderFilterBar();
        syncBatchBar();
        ui.detailError('');
        ui.detailStatus('');
        ui.memoryStatus('登录后可查看当前账户的记忆。');
        if (ui.byId('memory-detail-dialog').open)
            ui.byId('memory-detail-dialog').close();
    }

    function clearMemoryList() {
        if (core.memory.revision != null && renderedScope === listScope()) {
            ui.byId('memory-list').setAttribute('aria-busy', 'true'); return;
        }
        memoryRows.clear(); renderedScope = undefined;
        ui.byId('memory-list').replaceChildren();
        maybeById('memory-pinned-list')?.replaceChildren();
        if (maybeById('memory-pinned-section')) maybeById('memory-pinned-section').hidden = true;
        ui.byId('memory-more').hidden = true;
    }

    function setMemoryMoreBusy(busy) { ui.byId('memory-more').disabled = busy; }

    function beginMemoryDetail(kind) {
        lastDetailItem = null;
        lastDetailSources = [];
        const secretToggle = maybeById('memory-drawer-secret-toggle');
        if (secretToggle) secretToggle.hidden = true;
        ui.byId('memory-detail-title').textContent = kind === 'manual' ? '手动记忆详情' : '记忆详情';
        ui.byId('memory-detail-text').textContent = '';
        ui.byId('memory-detail-meta').textContent = '';
        ui.byId('memory-sources').replaceChildren();
        ui.byId('memory-sources-status').textContent = '';
        if (maybeById('memory-drawer-edit-box')) maybeById('memory-drawer-edit-box').hidden = true;
        ui.detailError('');
        ui.detailStatus('');
        if (globalThis.WeftControls?.skeleton)
            ui.byId('memory-detail-status').replaceChildren(WeftControls.skeleton({ rows: 1, compact: true, tag: 'span' }));
        ui.renderMemoryMode();
        if (!ui.byId('memory-detail-dialog').open)
            ui.byId('memory-detail-dialog').showModal();
    }

    function paintMemoryDetail(result) {
        const item = result.item;
        lastDetailItem = item;
        const key = itemKey(item.kind, item.id);
        const rawDetail = typeof item.text === 'string'
            ? `${item.text}${item.truncated === true ? '\n（仅显示片段）' : ''}` : null;
        ui.byId('memory-detail-text').textContent = rawDetail !== null
            ? maskTextView(rawDetail, key).text : '内容当前不可用。';
        ui.byId('memory-detail-meta').textContent = `${core.memoryLifecycle(item)}${item.updatedAt && core.formatDate ? ` · 更新于 ${core.formatDate(item.updatedAt)}` : ''}`;
        syncDetailSecretToggle(item, lastDetailSources);
        renderDrawerCuratedControls(item);
    }

    function memoryCommandText() { return ui.byId('memory-correct-text').value.trim(); }
    function setMemoryConfirmBusy(busy) { ui.byId('memory-confirm-action').disabled = busy; }
    function setMemoryCleanupBusy(busy) {
        ui.byId('memory-receipt-check').disabled = busy;
        ui.byId('memory-detail-check').disabled = busy;
    }
    function readMemoryReceiptId() { return ui.byId('memory-receipt-id').textContent; }

    function clearMemoryDetailView() {
        if (lastDetailItem) revealedSecretKeys.delete(itemKey(lastDetailItem.kind, lastDetailItem.id));
        lastDetailItem = null;
        lastDetailSources = [];
        const secretToggle = maybeById('memory-drawer-secret-toggle');
        if (secretToggle) secretToggle.hidden = true;
        openQuickEditOnLoad = false;
        ui.byId('memory-detail-text').textContent = '';
        ui.byId('memory-detail-meta').textContent = '';
        ui.byId('memory-sources').replaceChildren();
        ui.byId('memory-correct-text').value = '';
        if (maybeById('memory-drawer-edit-box')) maybeById('memory-drawer-edit-box').hidden = true;
        ui.detailError('');
        ui.detailStatus('');
        if (ui.byId('memory-detail-dialog').open)
            ui.byId('memory-detail-dialog').close();
    }

    /* ---------------- Add Memory Modal ---------------- */
    function renderAddTags() {
        const selectedBox = maybeById('memory-add-tags-selected');
        const suggestBox = maybeById('memory-add-tag-suggestions');
        if (selectedBox) {
            selectedBox.replaceChildren();
            for (const tag of addDraftTags) {
                const pill = ui.element('span', 'memory-drawer-tag-pill');
                pill.append(ui.element('span', '', `#${tag}`));
                const rm = ui.element('button', 'memory-drawer-tag-remove', '×');
                rm.type = 'button';
                rm.addEventListener('click', () => { addDraftTags = addDraftTags.filter(t => t !== tag); renderAddTags(); });
                pill.append(rm);
                selectedBox.append(pill);
            }
        }
        if (suggestBox) {
            suggestBox.replaceChildren();
            for (const tag of SUGGESTED_TAGS) {
                if (addDraftTags.includes(tag)) continue;
                const btn = ui.element('button', 'memory-tag-suggest-btn', `+ #${tag}`);
                btn.type = 'button';
                btn.addEventListener('click', () => {
                    if (!addDraftTags.includes(tag) && addDraftTags.length < 8) { addDraftTags.push(tag); renderAddTags(); }
                });
                suggestBox.append(btn);
            }
        }
    }

    function openAddMemoryModal() {
        const dialog = maybeById('memory-add-dialog');
        if (!dialog) return;
        addDraftTags = [];
        const text = maybeById('memory-add-text');
        const tagInput = maybeById('memory-add-tag-input');
        const pinned = maybeById('memory-add-pinned');
        const err = maybeById('memory-add-error');
        if (text) text.value = '';
        if (tagInput) tagInput.value = '';
        if (pinned) pinned.checked = true;
        if (err) { err.textContent = ''; err.hidden = true; }
        renderAddTags();
        if (!dialog.open) dialog.showModal();
        text?.focus();
    }

    /* ---------------- Smart Clean Modal ---------------- */
    function renderSmartCleanList() {
        const list = maybeById('memory-clean-list');
        const empty = maybeById('memory-clean-empty');
        const confirmBtn = maybeById('memory-clean-confirm');
        if (!list || !empty || !confirmBtn) return;
        list.replaceChildren();
        empty.hidden = smartCleanCandidates.length > 0;
        for (const cand of smartCleanCandidates) {
            const key = itemKey(cand.kind, cand.id);
            const safeText = maskTextView(cand.text, null, { personalize: false }).text;
            const safeSuggested = cand.suggestedText ? maskTextView(cand.suggestedText, null, { personalize: false }).text : '';
            const li = ui.element('li', 'memory-clean-row');
            const check = ui.element('input');
            check.type = 'checkbox';
            check.checked = smartCleanSelected.has(key);
            check.setAttribute('aria-label', `选择清理：${safeText}`);
            check.addEventListener('change', () => {
                if (check.checked) smartCleanSelected.add(key);
                else smartCleanSelected.delete(key);
                confirmBtn.disabled = smartCleanSelected.size === 0;
                confirmBtn.textContent = smartCleanSelected.size ? `清理已选 ${smartCleanSelected.size} 条` : '清理已选';
            });
            const body = ui.element('div', 'memory-clean-body');
            body.append(ui.element('p', 'memory-clean-text', safeText));
            body.append(ui.element('span', 'memory-clean-reason', cand.reason));
            if (cand.suggestedText) {
                const suggestRow = ui.element('div', 'memory-clean-suggest');
                suggestRow.append(ui.element('span', '', `建议润色为：${safeSuggested}`));
                const polishBtn = ui.element('button', 'button secondary small', '采用润色');
                polishBtn.type = 'button';
                polishBtn.addEventListener('click', async () => {
                    polishBtn.disabled = true;
                    try {
                        await core.patchMemoryItem(cand.kind, cand.id, { text: cand.suggestedText });
                        smartCleanCandidates = smartCleanCandidates.filter(c => itemKey(c.kind, c.id) !== key);
                        smartCleanSelected.delete(key);
                        renderSmartCleanList();
                        ui.toast?.('已润色保存。');
                        void core.loadMemoryPage();
                        void refreshPortraitQuietly();
                    } catch (error) {
                        polishBtn.disabled = false;
                        ui.toast?.(core.memoryFailure(error));
                    }
                });
                suggestRow.append(polishBtn);
                body.append(suggestRow);
            }
            li.append(check, body);
            list.append(li);
        }
        confirmBtn.disabled = smartCleanSelected.size === 0;
        confirmBtn.textContent = smartCleanSelected.size ? `清理已选 ${smartCleanSelected.size} 条` : '清理已选';
    }

    async function openSmartCleanModal() {
        const dialog = maybeById('memory-smart-clean-dialog');
        const status = maybeById('memory-clean-status');
        const list = maybeById('memory-clean-list');
        const empty = maybeById('memory-clean-empty');
        const confirmBtn = maybeById('memory-clean-confirm');
        if (!dialog || !core.scanSmartCleanMemories) return;
        smartCleanCandidates = [];
        smartCleanSelected = new Set();
        if (list) list.replaceChildren();
        if (empty) empty.hidden = true;
        if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = '清理已选'; }
        if (status) status.textContent = '正在扫描碎片与口水原话…';
        if (!dialog.open) dialog.showModal();
        try {
            const res = await core.scanSmartCleanMemories();
            smartCleanCandidates = Array.isArray(res?.candidates) ? res.candidates : [];
            // Pre-check pure junk (no rewrite suggestion); leave rewriteable items unchecked so user can polish them first!
            for (const cand of smartCleanCandidates) {
                if (!cand.suggestedText) smartCleanSelected.add(itemKey(cand.kind, cand.id));
            }
            if (status) {
                status.textContent = smartCleanCandidates.length
                    ? `共扫描 ${res.scannedCount ?? smartCleanCandidates.length} 条记忆，发现 ${smartCleanCandidates.length} 条可优化或清理的内容：`
                    : `共扫描 ${res.scannedCount ?? 0} 条记忆，未发现碎片或噪声。`;
            }
            renderSmartCleanList();
        } catch (error) {
            if (status) status.textContent = core.memoryFailure(error);
        }
    }

    /* ---------------- Health Popover & Tools Modal (Backfill + Import) ---------------- */
    function mountIngestion() {
        const popover = maybeById('memory-health-popover');
        const backfillPane = maybeById('memory-tools-backfill-pane');
        const health = ui.element('div', 'memory-health', '正在检查记忆健康…');
        health.id = 'memory-health';
        health.setAttribute('role', 'status');
        if (popover) popover.prepend(health);

        const progress = ui.element('p', 'muted'); progress.setAttribute('role', 'status');
        const explanation = ui.element('p', 'muted');
        const actions = ui.element('div', 'form-actions');
        const preview = ui.element('button', 'button secondary small', '扫描过去的对话'); preview.type = 'button';
        const confirm = ui.element('button', 'button primary small', '确认开始整理'); confirm.type = 'button'; confirm.hidden = true;
        const pause = ui.element('button', 'button secondary small', '暂停整理'); pause.type = 'button'; pause.hidden = true;
        const cancel = ui.element('button', 'button secondary small', '取消整理'); cancel.type = 'button'; cancel.hidden = true;
        const card = ui.element('section', 'memory-backfill-confirm'); card.hidden = true; card.setAttribute('aria-label', '确认整理过去的对话');
        const cancelPreview = ui.element('button', 'button secondary small', '取消'); cancelPreview.type = 'button';
        card.append(ui.element('h3', '', '确认整理范围'), explanation, confirm, cancelPreview);

        let prepared = null, identity = null, job = null, busy = false;
        resetIngestion = () => {
            prepared = null; identity = null; job = null;
            delete health.dataset.signature;
            explanation.textContent = ''; progress.textContent = '';
            card.hidden = true; preview.hidden = false;
            confirm.hidden = pause.hidden = cancel.hidden = true;
            health.textContent = '正在检查记忆健康…';
        };
        ui.paintMemoryHealth = status => {
            if (globalThis.WeftPopover?.memoryHealth) {
                WeftPopover.memoryHealth(health, status, {
                    text: core.memoryHealthText(status),
                    count: status?.formedMemoryCount ?? core.memory.totalCount,
                    onSource: async id => { ui.hideSettingsDialog?.(); await core.selectSession(id); },
                    onRetry: async (issue, requestId) => {
                        const token = core.memoryIdentity();
                        await core.memoryRequest(`/formation/${encodeURIComponent(issue.jobId)}/retry`, { method: 'POST', body: { requestId } });
                        if (core.memoryIdentityCurrent(token)) await refresh();
                    },
                });
            }
            updateHealthPill(status);
        };
        function paint(status) {
            ui.paintMemoryHealth(status);
            job = status?.backfill;
            const active = job && ['running', 'paused'].includes(job.state);
            preview.disabled = busy || !!active; preview.hidden = !!active || !card.hidden;
            pause.hidden = cancel.hidden = !active;
            pause.textContent = job?.state === 'paused' ? '继续整理' : '暂停整理';
            progress.textContent = job ? `${({ running: '正在整理过去的对话', paused: '已暂停', cancelled: '已取消', completed: '对话已送去整理' })[job.state] ?? '整理中'}：已送去整理 ${job.submittedTurns - job.skippedTurns} / ${job.totalTurns} 轮对话${job.skippedTurns ? `，已跳过 ${job.skippedTurns} 轮` : ''}。${active ? '暂停或取消后不再处理后续对话；已送去整理的内容会继续处理。' : ''}` : '';
        }
        async function refresh() {
            if (core.state.currentView !== 'memory' || busy) return;
            const token = core.memoryIdentity();
            try {
                const status = await core.memoryRequest('/status');
                if (!core.memoryViewCurrent(token)) return;
                const changed = Number.isInteger(core.memory.status?.worldRevision) && core.memory.status.worldRevision !== status.worldRevision;
                core.memory.status = status; paint(status);
                if (status?.cleanupQueue?.total > 0) void refreshCleanupQueuePanel();
                if (changed && !core.memory.loading) {
                    void core.loadMemoryPage();
                    void refreshPortraitQuietly();
                }
            } catch {
                if (core.memoryViewCurrent(token)) health.textContent = '记忆状态暂时无法读取，请刷新重试。';
            }
        }
        refreshHealthStatus = refresh;

        preview.addEventListener('click', async () => {
            const previewIdentity = core.memoryIdentity(); identity = previewIdentity; busy = true; preview.disabled = true;
            explanation.textContent = '正在统计可整理的过去对话…';
            try {
                prepared = await core.memoryRequest('/backfill');
                if (!core.memoryIdentityCurrent(previewIdentity)) return;
                explanation.textContent = !prepared.turnCount
                    ? '过去的对话都已送去整理，没有需要重复处理的内容。'
                    : `可整理 ${prepared.sessionCount} 段对话，共 ${prepared.turnCount} 轮。预计输入约 ${prepared.estimatedUsage.inputTokens.toLocaleString()}、输出约 ${prepared.estimatedUsage.outputTokens.toLocaleString()} 个词元；跳过临时对话、已关闭记忆的对话及已遗忘内容。`;
                confirm.hidden = !prepared.turnCount; card.hidden = false; preview.hidden = true;
            } catch {
                if (core.memoryIdentityCurrent(previewIdentity)) explanation.textContent = '统计失败，请检查连接后重试。';
            } finally { busy = false; preview.disabled = false; }
        });

        async function change(input) {
            const token = core.memoryIdentity(); busy = true;
            for (const button of [preview, confirm, pause, cancel]) button.disabled = true;
            try {
                await core.memoryRequest('/backfill', { method: 'POST', body: input });
                if (!core.memoryIdentityCurrent(token)) return;
                confirm.hidden = true; card.hidden = true; preview.hidden = false; explanation.textContent = ''; prepared = null;
            } catch {
                if (core.memoryIdentityCurrent(token)) explanation.textContent = '操作未确认，请刷新核对进度后重试。';
            } finally {
                busy = false;
                for (const button of [confirm, pause, cancel]) button.disabled = false;
                await refresh();
            }
        }

        confirm.addEventListener('click', () => { if (prepared && core.memoryIdentityCurrent(identity)) void change({ action: 'start', previewId: prepared.previewId, confirm: true }); });
        pause.addEventListener('click', () => { if (job) void change({ action: job.state === 'paused' ? 'resume' : 'pause', jobId: job.id }); });
        cancel.addEventListener('click', () => { if (job) void change({ action: 'cancel', jobId: job.id }); });
        cancelPreview.addEventListener('click', () => { prepared = null; card.hidden = true; preview.hidden = false; explanation.textContent = ''; preview.focus(); });

        if (backfillPane) {
            const desc = ui.element('p', 'muted', '把之前聊过但尚未整理进记忆的历史对话送去提炼。已跳过临时对话和已关闭记忆的会话。');
            actions.append(preview, pause, cancel);
            backfillPane.replaceChildren(desc, actions, card, progress);
        }

        openToolsDialog = mode => {
            const dialog = maybeById('memory-tools-dialog');
            const title = maybeById('memory-tools-title');
            const importPane = maybeById('memory-tools-import-pane');
            if (!dialog) return;
            mountHistoryImports();
            if (mode === 'import') {
                if (title) title.textContent = '导入已有对话';
                if (backfillPane) backfillPane.hidden = true;
                if (importPane) importPane.hidden = false;
            } else {
                if (title) title.textContent = '整理过去的对话';
                if (backfillPane) backfillPane.hidden = false;
                if (importPane) importPane.hidden = true;
            }
            if (!dialog.open) dialog.showModal();
        };

        setInterval(() => { void refresh(); }, 3000);
        ui.byId('memory-refresh').addEventListener('click', () => { void refresh(); });
    }

    function mountMemory() {
        if (globalThis.location?.origin && !globalThis.weftmateDesktop)
            globalThis.WeftCloud?.memoryChanges?.()?.addEventListener('message', syncedMemoryChanged);

        // Device cleanup lives neatly inside the collapsible top status popover instead of hogging the page.
        deviceCleanup = ui.element('div', 'memory-device-cleanup');
        deviceCleanup.hidden = true;
        deviceCleanup.setAttribute('aria-label', '设备遗忘清理');
        deviceCleanup.setAttribute('role', 'status');
        const copy = ui.element('div'); copy.append(ui.element('strong'), ui.element('p'));
        const retry = ui.element('button', 'button secondary small', '检查状态'); retry.type = 'button';
        retry.onclick = async () => { retry.disabled = true; try { await readDeviceCleanup(); } finally { retry.disabled = false; } };
        const devices = ui.element('button', 'button quiet small', '查看设备'); devices.type = 'button';
        devices.onclick = () => ui.openSettings('devices');
        deviceCleanup.append(WeftIcons.create('sync', 16), copy, retry, devices);
        const popover = maybeById('memory-health-popover');
        if (popover) popover.append(deviceCleanup);

        const healthPill = maybeById('memory-health-pill');
        if (healthPill && popover) {
            healthPill.addEventListener('click', () => {
                const open = popover.hidden;
                popover.hidden = !open;
                healthPill.setAttribute('aria-expanded', String(open));
                if (open) void readDeviceCleanup();
            });
        }

        const origRefreshStatus = core.refreshMemoryStatus;
        core.refreshMemoryStatus = async (...args) => {
            const result = await origRefreshStatus(...args);
            if (core.state.currentView === 'memory') {
                void readDeviceCleanup();
                void refreshPortraitQuietly(false);
                void refreshCleanupQueuePanel();
                void refreshSphereData();
            }
            return result;
        };

        mountIngestion();
        const memoryView = ui.byId('memory-view');
        memoryView.classList.add('auxiliary-memory-page');

        if (globalThis.WeftMemorySphere?.create) {
            const setFallbackList = on => {
                if (on) {
                    memoryView.dataset.listFallback = 'true';
                    sphereView?.setVisible(false);
                } else {
                    delete memoryView.dataset.listFallback;
                    sphereView?.setVisible(!memoryView.hidden);
                }
            };
            const legacyBackBtn = ui.element('button', 'button secondary small', '返回记忆视图');
            legacyBackBtn.type = 'button';
            legacyBackBtn.id = 'memory-return-sphere';
            legacyBackBtn.addEventListener('click', () => setFallbackList(false));
            maybeById('memory-add-open')?.before(legacyBackBtn);

            sphereView = globalThis.WeftMemorySphere.create({
                host: memoryView,
                core,
                ui,
                callbacks: {
                    onBack: () => { revealedSecretKeys.clear(); core.closeMemoryDetail(); void core.enterAssistant(); },
                    onAddMemory: () => openAddMemoryModal(),
                    onOpenMoreMenu: trigger => {
                        if (!globalThis.WeftPopover?.menu) return;
                        WeftPopover.menu(trigger, [
                            { name: '刷新记忆', icon: 'sync', action: () => { void core.openMemory(); } },
                            { name: '扫描碎片记忆', icon: 'filter', action: () => { void openSmartCleanModal(); } },
                            { name: '切换列表批量管理', icon: 'filter', action: () => setFallbackList(true) },
                            { name: '整理过去的对话', icon: 'history', action: () => openToolsDialog('backfill') },
                            { name: '导入已有对话', icon: 'download', action: () => openToolsDialog('import') },
                            { name: '导出我的记忆 · JSON', icon: 'download', action: () => exportMemories('json') },
                            { name: '导出我的记忆 · Markdown', icon: 'download', action: () => exportMemories('markdown') },
                        ]);
                    },
                    onRunDiagnostic: (action, btn) => { void runDiagnosticRecovery(action, btn); },
                    onOpenSmartClean: () => { void openSmartCleanModal(); },
                    onOpenTools: mode => openToolsDialog(mode),
                    onExport: fmt => { void exportMemories(fmt); },
                    onToggleLegacyList: on => setFallbackList(on),
                    onOpenLegacyDetail: async (kind, id, mode) => {
                        await core.openMemoryDetail(kind, id);
                        if (mode && core.memory.selected && core.memoryActionAllowed(mode)) {
                            await core.setMemoryMode(mode);
                            renderMemoryMode();
                        }
                    },
                    onRefreshAll: async () => {
                        await core.loadMemoryPage().catch(() => {});
                        await refreshSphereData();
                    },
                },
            });
            memoryView.classList.add('is-sphere-mode');
            ui.memorySphere = sphereView;

            if (typeof globalThis.MutationObserver === 'function') {
                const syncVisibility = () => {
                    const vis = !memoryView.hidden && memoryView.dataset.listFallback !== 'true' && memoryView.dataset.syncedMemory !== 'true';
                    sphereView?.setVisible(vis);
                };
                const obs = new MutationObserver(syncVisibility);
                obs.observe(memoryView, { attributes: true, attributeFilter: ['hidden', 'data-list-fallback', 'data-synced-memory'] });
                syncVisibility();
            }
        }

        const detailBody = ui.byId('memory-detail-body');
        const sourcesHeading = detailBody?.querySelector?.('#memory-drawer-sources-wrap h3') ?? detailBody?.querySelector?.('h3:not(.memory-drawer-section-title)');
        if (sourcesHeading) sourcesHeading.textContent = '原话与来源';

        const refreshButton = ui.byId('memory-refresh');
        refreshButton.className = 'icon-button';
        refreshButton.hidden = true;
        refreshButton.replaceChildren(WeftIcons.create('sync', 18));
        refreshButton.setAttribute('aria-label', '刷新记忆');
        refreshButton.title = '刷新记忆';

        const searchButton = ui.byId('memory-search-form').querySelector('button[type=submit]');
        if (searchButton) {
            searchButton.className = 'icon-button memory-search-submit';
            searchButton.replaceChildren(WeftIcons.create('search', 18));
            searchButton.setAttribute('aria-label', '搜索记忆');
            ui.byId('memory-query').parentElement.append(searchButton);
        }

        const select = ui.byId('memory-kind');
        if (select) select.value = 'all';

        ui.byId('memory-delete-action').textContent = '忘掉';
        ui.byId('rail-memory').addEventListener('click', () => { void core.openMemory(); });
        ui.byId('memory-back').addEventListener('click', () => { revealedSecretKeys.clear(); core.closeMemoryDetail(); void core.enterAssistant(); });

        // Live debounced search + submit.
        ui.byId('memory-query').addEventListener('input', () => {
            clearTimeout(searchDebounceTimer);
            searchDebounceTimer = setTimeout(() => {
                const q = ui.byId('memory-query').value.trim().normalize('NFKC');
                if (q.length <= 120 && q !== core.memory.query) {
                    core.setMemoryFilters('all', q);
                    void core.loadMemoryPage();
                }
            }, 220);
        });
        ui.byId('memory-search-form').addEventListener('submit', event => {
            event.preventDefault();
            clearTimeout(searchDebounceTimer);
            const query = ui.byId('memory-query').value.trim().normalize('NFKC');
            if (query.length > 120) return ui.memoryStatus('请输入不超过 120 个字符的关键词。', true);
            core.setMemoryFilters('all', query);
            void core.loadMemoryPage();
        });

        // Header actions: + 添加记忆, 智能清理, ··· menu (including low-frequency backfill & import).
        maybeById('memory-add-open')?.addEventListener('click', openAddMemoryModal);
        maybeById('memory-smart-clean-open')?.addEventListener('click', () => { void openSmartCleanModal(); });

        const moreTrigger = ui.element('button', 'button secondary small memory-more-trigger');
        moreTrigger.type = 'button';
        moreTrigger.setAttribute('aria-label', '更多记忆操作');
        moreTrigger.append(WeftIcons.create('more', 18));
        moreTrigger.addEventListener('click', () => {
            WeftPopover.menu(moreTrigger, [
                { name: '刷新记忆', icon: 'sync', action: () => core.openMemory() },
                { name: core.memory.batchMode ? '退出批量管理' : '批量管理', icon: 'filter', action: () => {
                    core.memory.batchMode = !core.memory.batchMode;
                    core.memory.selectedKeys?.clear();
                    renderMemoryItems();
                } },
                { name: '整理过去的对话', icon: 'history', action: () => openToolsDialog('backfill') },
                { name: '导入已有对话', icon: 'download', action: () => openToolsDialog('import') },
                { name: '导出我的记忆 · JSON', icon: 'download', action: () => exportMemories('json') },
                { name: '导出我的记忆 · Markdown', icon: 'download', action: () => exportMemories('markdown') },
            ]);
        });
        ui.byId('memory-refresh').after(moreTrigger);
        ui.byId('memory-refresh').addEventListener('click', () => { void core.openMemory(); });

        // Portrait card controls.
        maybeById('memory-portrait-refresh')?.addEventListener('click', () => { void refreshPortraitQuietly(true); });
        maybeById('memory-portrait-edit')?.addEventListener('click', () => {
            const editor = maybeById('memory-portrait-editor');
            const textarea = maybeById('memory-portrait-textarea');
            const list = maybeById('memory-portrait-list');
            const empty = maybeById('memory-portrait-empty');
            if (!editor || !textarea) return;
            textarea.value = (core.memory.portrait?.bullets ?? []).join('\n');
            editor.hidden = false;
            if (list) list.hidden = true;
            if (empty) empty.hidden = true;
            textarea.focus();
        });
        maybeById('memory-portrait-cancel')?.addEventListener('click', () => {
            const editor = maybeById('memory-portrait-editor');
            if (editor) editor.hidden = true;
            renderPortrait();
        });
        maybeById('memory-portrait-save')?.addEventListener('click', async () => {
            const editor = maybeById('memory-portrait-editor');
            const textarea = maybeById('memory-portrait-textarea');
            const saveBtn = maybeById('memory-portrait-save');
            if (!textarea || !core.saveMemoryPortrait) return;
            const bullets = textarea.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
            if (saveBtn) saveBtn.disabled = true;
            try {
                await core.saveMemoryPortrait(bullets);
                if (editor) editor.hidden = true;
                renderPortrait();
                ui.toast?.('个人画像已保存。');
            } catch (error) {
                ui.toast?.(core.memoryFailure(error));
            } finally { if (saveBtn) saveBtn.disabled = false; }
        });

        // Batch controls.
        maybeById('memory-batch-toggle')?.addEventListener('click', () => {
            core.memory.batchMode = !core.memory.batchMode;
            core.memory.selectedKeys?.clear();
            renderMemoryItems();
        });
        maybeById('memory-batch-done')?.addEventListener('click', () => {
            core.memory.batchMode = false;
            core.memory.selectedKeys?.clear();
            renderMemoryItems();
        });
        maybeById('memory-batch-all')?.addEventListener('change', e => {
            const checked = e.target.checked;
            core.memory.selectedKeys?.clear();
            if (checked) {
                for (const item of core.memory.items) core.memory.selectedKeys?.add(itemKey(item.kind, item.id));
            }
            renderMemoryItems();
        });
        const selectedItemsList = () => core.memory.items.filter(item => core.memory.selectedKeys?.has(itemKey(item.kind, item.id)));
        maybeById('memory-batch-pin')?.addEventListener('click', async () => {
            const targets = selectedItemsList();
            if (!targets.length || !core.patchMemoryItem) return;
            for (const item of targets) await core.patchMemoryItem(item.kind, item.id, { pinned: true }).catch(() => {});
            core.memory.selectedKeys?.clear();
            ui.toast?.(`已置顶 ${targets.length} 条核心记忆。`);
            await core.loadMemoryPage();
            void refreshPortraitQuietly();
        });
        maybeById('memory-batch-mute')?.addEventListener('click', async () => {
            const targets = selectedItemsList();
            if (!targets.length || !core.patchMemoryItem) return;
            for (const item of targets) await core.patchMemoryItem(item.kind, item.id, { muted: true }).catch(() => {});
            core.memory.selectedKeys?.clear();
            ui.toast?.(`已停用 ${targets.length} 条记忆。`);
            await core.loadMemoryPage();
            void refreshPortraitQuietly();
        });
        maybeById('memory-batch-delete')?.addEventListener('click', async () => {
            const targets = selectedItemsList();
            if (!targets.length) return;
            const btn = maybeById('memory-batch-delete');
            if (btn) btn.disabled = true;
            try {
                if (core.enqueueCleanupQueue) {
                    await core.enqueueCleanupQueue(
                        targets.map(item => ({ kind: item.kind, id: item.id, textPreview: String(item.text ?? '').slice(0, 100) })),
                        { deleteConversationSnippets: false, reason: '手动批量清理' },
                    );
                    core.memory.selectedKeys?.clear();
                    core.memory.batchMode = false;
                    ui.toast?.(`已将 ${targets.length} 条记忆加入批量清理队列，后台按序处理并自动重试失败项。`);
                    await refreshCleanupQueuePanel();
                    setTimeout(() => { void refreshCleanupQueuePanel(); void core.loadMemoryPage(); void refreshPortraitQuietly(); }, 900);
                } else if (core.batchDeleteMemories) {
                    const res = await core.batchDeleteMemories(targets.map(item => ({ kind: item.kind, id: item.id })), false);
                    const okCount = res?.deleted?.length ?? 0;
                    const failCount = res?.failed?.length ?? 0;
                    core.memory.selectedKeys?.clear();
                    core.memory.batchMode = false;
                    ui.toast?.(failCount
                        ? `已忘掉 ${okCount} 条，另有 ${failCount} 条因有关联内容未删除。`
                        : `已忘掉 ${okCount} 条记忆（原聊天已保留）。`);
                    await core.loadMemoryPage();
                    void refreshPortraitQuietly();
                }
            } catch (error) {
                ui.toast?.(core.memoryFailure(error));
            } finally { if (btn) btn.disabled = false; }
        });

        // Add Memory Modal bindings.
        const closeAdd = () => { const d = maybeById('memory-add-dialog'); if (d?.open) d.close(); };
        maybeById('memory-add-close')?.addEventListener('click', closeAdd);
        maybeById('memory-add-cancel')?.addEventListener('click', closeAdd);
        const pushAddTag = () => {
            const input = maybeById('memory-add-tag-input');
            const val = input?.value.replace(/^#+/, '').trim().slice(0, 24) ?? '';
            if (val && !addDraftTags.includes(val) && addDraftTags.length < 8) {
                addDraftTags.push(val);
                renderAddTags();
            }
            if (input) input.value = '';
        };
        maybeById('memory-add-tag-btn')?.addEventListener('click', pushAddTag);
        maybeById('memory-add-tag-input')?.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); pushAddTag(); }
        });
        maybeById('memory-add-form')?.addEventListener('submit', async e => {
            e.preventDefault();
            const text = maybeById('memory-add-text')?.value.trim() ?? '';
            const pinned = maybeById('memory-add-pinned')?.checked === true;
            const err = maybeById('memory-add-error');
            const submit = maybeById('memory-add-submit');
            if (!text) {
                if (err) { err.textContent = '请先写下想记住的内容。'; err.hidden = false; }
                return;
            }
            if (err) { err.textContent = ''; err.hidden = true; }
            if (submit) submit.disabled = true;
            try {
                await core.addManualMemory({ text, tags: addDraftTags, pinned });
                closeAdd();
                ui.toast?.(pinned ? '已添加并置顶为核心记忆。' : '已添加到记忆。');
                await core.loadMemoryPage();
                void refreshPortraitQuietly();
                void refreshSphereData();
            } catch (error) {
                if (err) { err.textContent = core.memoryFailure(error); err.hidden = false; }
            } finally { if (submit) submit.disabled = false; }
        });

        // Smart Clean Modal bindings.
        const closeClean = () => { const d = maybeById('memory-smart-clean-dialog'); if (d?.open) d.close(); };
        maybeById('memory-clean-close')?.addEventListener('click', closeClean);
        maybeById('memory-clean-cancel')?.addEventListener('click', closeClean);
        maybeById('memory-clean-confirm')?.addEventListener('click', async () => {
            const targets = smartCleanCandidates
                .filter(c => smartCleanSelected.has(itemKey(c.kind, c.id)))
                .map(c => ({ kind: c.kind, id: c.id, textPreview: String(c.text ?? '').slice(0, 100), reason: c.reason || '智能清理' }));
            if (!targets.length) return;
            const btn = maybeById('memory-clean-confirm');
            if (btn) { btn.disabled = true; btn.textContent = '正在加入队列…'; }
            try {
                if (core.enqueueCleanupQueue) {
                    await core.enqueueCleanupQueue(targets, { deleteConversationSnippets: false, reason: '智能清理' });
                    closeClean();
                    ui.toast?.(`已将 ${targets.length} 条碎片记忆加入批量清理队列（支持自动重试）。`);
                    await refreshCleanupQueuePanel();
                    setTimeout(() => { void refreshCleanupQueuePanel(); void core.loadMemoryPage(); void refreshPortraitQuietly(); }, 900);
                } else if (core.batchDeleteMemories) {
                    const res = await core.batchDeleteMemories(targets, false);
                    const okCount = res?.deleted?.length ?? 0;
                    const failCount = res?.failed?.length ?? 0;
                    closeClean();
                    ui.toast?.(failCount
                        ? `已清理 ${okCount} 条，另有 ${failCount} 条需在详情里确认。`
                        : `已清理 ${okCount} 条碎片记忆（原聊天已保留）。`);
                    await core.loadMemoryPage();
                    void refreshPortraitQuietly();
                }
            } catch (error) {
                ui.toast?.(core.memoryFailure(error));
                if (btn) { btn.disabled = false; btn.textContent = `清理已选 ${targets.length} 条`; }
            }
        });

        // Tools Modal bindings.
        const closeTools = () => { const d = maybeById('memory-tools-dialog'); if (d?.open) d.close(); };
        maybeById('memory-tools-close')?.addEventListener('click', closeTools);
        maybeById('memory-tools-done')?.addEventListener('click', closeTools);

        // Drawer curated bindings (Pin, Active switch, Quick Edit, Tags).
        const toggleDrawerPin = () => {
            const item = core.memory.selected?.item;
            if (!item) return;
            const nextPinned = !item.pinned;
            void updateSelectedPatch({ pinned: nextPinned }, nextPinned ? '已置顶为核心记忆，每次对话必带。' : '已取消置顶。');
        };
        maybeById('memory-drawer-pin')?.addEventListener('click', toggleDrawerPin);
        maybeById('memory-drawer-pin-switch')?.addEventListener('click', toggleDrawerPin);
        maybeById('memory-drawer-active-switch')?.addEventListener('click', () => {
            const item = core.memory.selected?.item;
            if (!item) return;
            const nextMuted = !isMutedItem(item);
            void updateSelectedPatch({ muted: nextMuted }, nextMuted ? '已停用这条记忆。' : '已恢复使用这条记忆。');
        });
        maybeById('memory-drawer-quick-edit')?.addEventListener('click', () => {
            const box = maybeById('memory-drawer-edit-box');
            const input = maybeById('memory-drawer-edit-text');
            if (!box || !input || !core.memory.selected?.item) return;
            box.hidden = !box.hidden;
            if (!box.hidden) {
                input.value = core.memory.selected.item.text ?? '';
                input.focus();
            }
        });
        maybeById('memory-drawer-edit-cancel')?.addEventListener('click', () => {
            const box = maybeById('memory-drawer-edit-box');
            if (box) box.hidden = true;
        });
        maybeById('memory-drawer-edit-save')?.addEventListener('click', async () => {
            const input = maybeById('memory-drawer-edit-text');
            const box = maybeById('memory-drawer-edit-box');
            const saveBtn = maybeById('memory-drawer-edit-save');
            const val = input?.value.trim() ?? '';
            if (!val) { detailError('记忆内容不能为空。'); return; }
            if (saveBtn) saveBtn.disabled = true;
            try {
                await updateSelectedPatch({ text: val }, '已保存修改。');
                if (box) box.hidden = true;
            } finally { if (saveBtn) saveBtn.disabled = false; }
        });
        const pushDrawerTag = () => {
            const input = maybeById('memory-drawer-tag-input');
            const item = core.memory.selected?.item;
            if (!input || !item) return;
            const val = input.value.replace(/^#+/, '').trim().slice(0, 24);
            input.value = '';
            if (!val) return;
            const current = Array.isArray(item.tags) ? item.tags : [];
            if (current.includes(val) || current.length >= 8) return;
            void updateSelectedTags([...current, val]);
        };
        maybeById('memory-drawer-tag-add')?.addEventListener('click', pushDrawerTag);
        maybeById('memory-drawer-tag-input')?.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); pushDrawerTag(); }
        });

        // Legacy drawer actions (keep 100% intact for tests & formal correction / full forget scope).
        ui.byId('memory-more').addEventListener('click', () => { void core.loadMemoryPage({ more: true }); });
        ui.byId('memory-receipt-check').addEventListener('click', ui.handleMemoryReceiptAction);
        maybeById('memory-receipt-dismiss')?.addEventListener('click', () => { ui.byId('memory-receipt').hidden = true; });
        ui.byId('memory-detail-close').addEventListener('click', core.closeMemoryDetail);
        ui.byId('memory-detail-dialog').addEventListener('close', () => {
            if (core.memory.selected) core.closeMemoryDetail();
        });
        ui.byId('memory-detail-dialog').addEventListener('click', event => {
            if (event.target === ui.byId('memory-detail-dialog')) core.closeMemoryDetail();
        });
        ui.byId('memory-detail-back').addEventListener('click', () => { core.setMemoryMode('detail'); ui.detailError(''); ui.renderMemoryMode(); });
        ui.byId('memory-detail-check').addEventListener('click', ui.handleMemoryReceiptAction);
        ui.byId('memory-correct-action').addEventListener('click', () => {
            if (!core.memoryActionAllowed('correct')) return;
            core.setMemoryMode('correct'); ui.detailError(''); ui.renderMemoryMode();
            ui.byId('memory-correct-text').focus();
        });
        ui.byId('memory-mute-action').addEventListener('click', () => {
            if (!core.memoryActionAllowed('mute')) return;
            core.setMemoryMode('mute'); ui.detailError(''); ui.renderMemoryMode();
        });
        ui.byId('memory-delete-action').addEventListener('click', () => {
            if (!core.memoryActionAllowed('delete')) return;
            core.setMemoryMode('delete'); ui.detailError(''); ui.renderMemoryMode();
        });
        ui.byId('memory-correct-text').addEventListener('input', () => {
            if (!core.memory.selected) return;
            core.setMemoryCorrectionText(ui.byId('memory-correct-text').value);
            ui.detailError('');
        });
        ui.byId('memory-confirm-action').addEventListener('click', () => { void core.submitMemoryAction(); });

        window.addEventListener('online', () => {
            void core.resumeMemoryForgets?.();
            if (!ui.byId('memory-view').hidden) void core.openMemory();
        });
    }

    function memoryFilterInput() {
        return { kind: maybeById('memory-kind')?.value || 'all', query: ui.byId('memory-query').value.trim().normalize('NFKC') };
    }

    return {
        paintMemoryAvailability, closeSyncedMemory, openSyncedMemory, syncedMemoryChanged,
        exportMemories, memoryStatus, detailStatus, detailError, paintMemoryReceipt,
        renderMemoryItems, renderMemorySources, renderMemoryMode, handleMemoryReceiptAction,
        resetMemoryControls, clearMemoryList, setMemoryMoreBusy, beginMemoryDetail,
        paintMemoryDetail, memoryCommandText, setMemoryConfirmBusy, setMemoryCleanupBusy,
        readMemoryReceiptId, clearMemoryDetailView, mountMemory, memoryFilterInput,
    };
};
