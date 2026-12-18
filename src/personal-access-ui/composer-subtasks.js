/* Shared desktop/phone presentation. Actions open the original timeline step or inspect live subagents. */
globalThis.WeftComposerSubtasks = {
    snapshot: null,
    openSubagent(row, trigger) {
        if (!row?.sessionId || !globalThis.WeftPanels?.open) return;
        const rawTitle = String(row.name || '子代理').trim();
        const shortTitle = rawTitle.length > 18 ? `${rawTitle.slice(0, 18)}…` : rawTitle;
        globalThis.WeftPanels.open('subagent-detail', trigger, {
            key: `subagent:${row.sessionId}`,
            title: shortTitle,
            resource: true,
            data: { subagent: row },
        });
    },
    openStep(row, root) {
        if (!row?.stepId || !root) return;
        root.revealStep?.(row.stepId);
        const step = [...root.querySelectorAll('.execution-step')].find(detail => detail.dataset.step === String(row.stepId));
        if (!step) return;
        for (let ancestor = step.parentElement; ancestor && ancestor !== root; ancestor = ancestor.parentElement) if (ancestor.tagName === 'DETAILS') ancestor.open = true;
        step.open = true; const summary = step.querySelector('summary'); summary?.focus(); summary?.scrollIntoView({ block: 'center' });
    },
    paint(container, rows, {scope,root}) {
        this.snapshot = { rows, scope, root };
        document.dispatchEvent(new CustomEvent('weftmate:subtasks'));
        const hasSubagent = rows.some(row => row.isSubagent);
        const runningRows = rows.filter(row => row.state === 'running');
        // Keep the compact badge visible while active work is running, or when child subagents ran in this conversation.
        if (!runningRows.length && !hasSubagent) rows = [];
        if (!container) return;
        const changed = container.dataset.scope !== scope;
        container.dataset.scope = scope;
        container.hidden = !rows.length;
        if (!rows.length || changed) { container.replaceChildren(); if (!rows.length) return; }
        let trigger = container.querySelector('.subtasks-trigger'), menu = container.querySelector('.subtasks-popover');
        if (!trigger) {
            trigger = document.createElement('button'); trigger.type = 'button'; trigger.className = 'subtasks-trigger';
            trigger.setAttribute('aria-expanded','false'); trigger.setAttribute('aria-haspopup','dialog');
            menu = document.createElement('div'); menu.className = 'subtasks-popover'; menu.hidden = true;
            menu.tabIndex = -1;
            menu.dataset.maxHeight = '420';
            menu.setAttribute('role','dialog'); menu.setAttribute('aria-label','当前回合子代理与子任务');
            const close = focus => {
                if (menu.hidden) return;
                globalThis.WeftPopover?.hide ? globalThis.WeftPopover.hide(menu) : (menu.hidden = true);
                trigger.setAttribute('aria-expanded','false');
                if(focus)trigger.focus();
            };
            trigger.onclick = () => {
                if (!menu.hidden) { close(false); return; }
                menu.hidden = false;
                trigger.setAttribute('aria-expanded','true');
                globalThis.WeftPopover.position(menu,trigger);
                menu.focus({ preventScroll: true });
            };
            menu.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close(true);}});
            container.onfocusout = event => {if(event.relatedTarget && !container.contains(event.relatedTarget))close(false);};
            if (!container._subtasksOutsideBound) {
                container._subtasksOutsideBound = true;
                document.addEventListener('pointerdown', event => {
                    const activeMenu = container.querySelector('.subtasks-popover');
                    if (!activeMenu || activeMenu.hidden) return;
                    if (!container.contains(event.target) && !activeMenu.contains(event.target)) {
                        globalThis.WeftPopover?.hide ? globalThis.WeftPopover.hide(activeMenu) : (activeMenu.hidden = true);
                        container.querySelector('.subtasks-trigger')?.setAttribute('aria-expanded', 'false');
                    }
                });
            }
            container.append(trigger,menu);
        }
        const subagents = rows.filter(row => row.isSubagent);
        const runningSubagents = subagents.filter(row => row.state === 'running');
        let label;
        if (runningSubagents.length) {
            label = `${runningSubagents.length} 个子代理正在并行工作 · 查看进度`;
        } else if (subagents.length && !runningRows.length) {
            label = `${subagents.length} 个子代理已完成 · 查看明细`;
        } else {
            label = `${rows.length} 个子任务`;
        }
        trigger.classList.toggle('is-running', runningRows.length > 0);
        if (trigger.dataset.label !== label) {
            trigger.dataset.label = label;
            const dot = document.createElement('span');
            dot.className = `subtasks-dot ${runningRows.length ? 'is-running' : 'is-done'}`;
            dot.setAttribute('aria-hidden', 'true');
            const text = document.createElement('span');
            text.textContent = label;
            trigger.replaceChildren(dot, text);
            trigger.setAttribute('aria-label', label);
        }
        const signature = JSON.stringify(rows); if (menu.dataset.signature === signature) return;
        const prevCount = Number(menu.dataset.rowCount || 0);
        const savedScrollTop = menu.scrollTop;
        const focused = document.activeElement?.dataset.subtask;
        menu.dataset.signature = signature;
        menu.dataset.rowCount = String(rows.length);
        const existing = new Map([...menu.children].map(item=>[item.dataset.subtask,item]));
        for(const item of existing.values())if(!rows.some(row=>row.key===item.dataset.subtask))item.remove();
        for (const row of rows) {
            const card = existing.get(row.key) || document.createElement('button');
            card.type = 'button';
            card.dataset.subtask = row.key;
            card.className = `${row.isSubagent ? 'subagent-card' : 'subtask-row'} is-${row.state}`;
            const head = document.createElement('div'); head.className = 'subtask-head';
            const dot = document.createElement('span'); dot.className = `subtasks-dot is-${row.state === 'running' ? 'running' : row.state === 'failed' ? 'failed' : 'done'}`;
            dot.setAttribute('aria-hidden', 'true');
            const name = document.createElement('strong'); name.textContent = row.name;
            const status = document.createElement('span'); status.className = 'subtask-meta';
            status.textContent = `${row.status} · ${row.duration}`;
            head.append(dot, name, status);
            const parts = [head];
            if (row.isSubagent) {
                const detailLine = [
                    row.currentTool ? `当前：${row.currentTool}` : (row.state === 'running' ? '正在思考与处理…' : ''),
                    row.stepCount > 0 ? `已执行 ${row.stepCount} 步` : '',
                ].filter(Boolean).join(' · ');
                if (detailLine) {
                    const sub = document.createElement('div'); sub.className = 'subagent-activity'; sub.textContent = detailLine;
                    parts.push(sub);
                }
                if (row.livePreview) {
                    const preview = document.createElement('p'); preview.className = 'subagent-preview'; preview.textContent = row.livePreview;
                    parts.push(preview);
                }
                if (row.recentSteps?.length) {
                    const chips = document.createElement('div'); chips.className = 'subagent-steps';
                    for (const step of row.recentSteps.slice(-4)) {
                        const chip = document.createElement('span');
                        chip.className = `subagent-step-chip is-${step.state}`;
                        chip.textContent = step.summary;
                        chips.append(chip);
                    }
                    parts.push(chips);
                }
                const hint = document.createElement('div'); hint.className = 'subagent-open-hint';
                hint.innerHTML = '<span>点开查看完整步骤与输出</span><span aria-hidden="true">→</span>';
                parts.push(hint);
            }
            card.replaceChildren(...parts);
            if (row.isSubagent) {
                card.setAttribute('aria-label', `${row.name}，${row.status}，${row.duration}，在右侧打开完整步骤`);
                card.onclick = () => {
                    globalThis.WeftPopover?.hide ? globalThis.WeftPopover.hide(menu) : (menu.hidden = true);
                    trigger.setAttribute('aria-expanded', 'false');
                    globalThis.WeftComposerSubtasks.openSubagent(row, trigger);
                };
            } else {
                card.setAttribute('aria-label',`${row.name}，${row.status}，${row.duration}，查看步骤`);
                card.onclick = () => {
                    globalThis.WeftPopover?.hide ? globalThis.WeftPopover.hide(menu) : (menu.hidden = true);
                    trigger.setAttribute('aria-expanded','false');
                    globalThis.WeftComposerSubtasks.openStep(row, root);
                };
            }
            if(!card.parentNode)menu.append(card);
            if(focused===row.key && typeof card.focus === 'function')card.focus({preventScroll:true});
        }
        menu.scrollTop = savedScrollTop;
        if (!menu.hidden && prevCount !== rows.length) {
            globalThis.WeftPopover.position(menu, trigger);
            menu.scrollTop = savedScrollTop;
        }
    }
};
