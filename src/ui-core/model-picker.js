/* The same model menu is used by the desktop, remote web and phone library. */
(() => {
    const node = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text) el.textContent = text; return el; };
    const icon = (name, size = 18) => globalThis.WeftIcons?.create(name, size) || node('span');
    const key = (service, model) => `${service.serviceId}/${model.modelId}`;
    const EFFORT_STEPS = [
        { id: 'off', label: '关闭', hint: '直接回答' },
        { id: 'low', label: '低', hint: '轻度思考' },
        { id: 'medium', label: '中', hint: '均衡推理' },
        { id: 'high', label: '高', hint: '深度推理' },
        { id: 'xhigh', label: '极高', hint: '全力推演' },
    ];
    const effortMeta = (effort, enabled) => {
        const id = enabled === false ? 'off' : (EFFORT_STEPS.some(s => s.id === effort) ? effort : (enabled ? 'high' : 'off'));
        const index = EFFORT_STEPS.findIndex(s => s.id === id);
        return { ...EFFORT_STEPS[index < 0 ? 0 : index], index: index < 0 ? 0 : index };
    };
    function mount({ trigger, popup, view, select, refresh, add, thinking, toggleThinking, compactSlider = false, toast = () => {} }) {
        let all = false, query = '', busy = false, revision = 0, mode = 'slider', sliderDragging = false, pendingEffortId = null;
        popup.classList.add('wm-model-menu'); popup.setAttribute('role', 'menu'); popup.setAttribute('aria-label', '选择模型');
        trigger.classList.add('wm-model-trigger'); trigger.setAttribute('aria-haspopup', 'menu');
        const effectiveMeta = (deep) => pendingEffortId ? effortMeta(pendingEffortId, pendingEffortId !== 'off') : effortMeta(deep?.effort, deep?.enabled);
        function syncTriggerEffort() {
            if (!compactSlider) return;
            const deep = thinking?.();
            let tag = trigger.querySelector('.wm-model-effort-tag');
            if (!deep?.supported) {
                tag?.remove();
                trigger.classList.remove('has-effort', 'is-thinking-on');
                return;
            }
            const meta = effectiveMeta(deep);
            if (!tag) {
                tag = node('span', 'wm-model-effort-tag');
                trigger.append(tag);
            }
            tag.textContent = meta.label;
            tag.dataset.effort = meta.id;
            trigger.classList.add('has-effort');
            trigger.classList.toggle('is-thinking-on', meta.id !== 'off');
        }
        function close(focus = false) {
            revision++;
            sliderDragging = false;
            globalThis.WeftPopover?.hide(popup);
            popup.hidden = true;
            popup.classList.remove('wm-model-menu-compact');
            trigger.setAttribute('aria-expanded', 'false');
            if (focus) trigger.focus();
        }
        function renderCompactSlider(modelName, deep) {
            popup.classList.add('wm-model-menu-compact');
            popup.setAttribute('aria-label', '思考等级与模型切换');
            const meta = effectiveMeta(deep);
            const card = node('div', 'wm-effort-panel');

            const head = node('button', 'wm-effort-head');
            head.type = 'button';
            head.setAttribute('aria-label', `切换模型，当前：${modelName}`);
            const modelLead = node('span', 'wm-effort-model-lead');
            const modelText = node('span', 'wm-effort-model-name', modelName);
            globalThis.WeftModelLabel?.(modelText, modelName);
            modelLead.append(icon('model', 14), modelText);
            const switchHint = node('span', 'wm-effort-switch');
            switchHint.append(node('span', '', '切换'), icon('right', 13));
            head.append(modelLead, switchHint);
            head.addEventListener('click', (event) => {
                event.stopPropagation();
                mode = 'models';
                render();
                popup.querySelector('[aria-checked="true"], button:not(:disabled)')?.focus();
            });

            const divider = node('div', 'wm-effort-divider');

            const metaRow = node('div', 'wm-effort-meta');
            const metaTitle = node('span', 'wm-effort-meta-title', '思考强度');
            const levelEl = node('span', `wm-effort-level${meta.id === 'off' ? ' is-off' : ''}`, `${meta.label} · ${meta.hint}`);
            metaRow.append(metaTitle, levelEl);

            const slider = node('div', 'wm-effort-segmented');
            slider.setAttribute('role', 'slider');
            slider.setAttribute('tabindex', '0');
            slider.setAttribute('aria-label', '思考等级');
            slider.setAttribute('aria-valuemin', '0');
            slider.setAttribute('aria-valuemax', String(EFFORT_STEPS.length - 1));
            slider.setAttribute('aria-valuenow', String(meta.index));
            slider.setAttribute('aria-valuetext', meta.label);
            if (deep.busy) slider.setAttribute('aria-disabled', 'true');

            const indicator = node('div', 'wm-effort-indicator');
            slider.append(indicator);

            const segEls = EFFORT_STEPS.map((step, idx) => {
                const seg = node('span', `wm-effort-seg${idx === meta.index ? ' is-active' : ''}`, step.label);
                seg.dataset.step = String(idx);
                slider.append(seg);
                return seg;
            });

            const gauge = node('div', 'wm-effort-gauge');
            const gaugeFill = node('div', 'wm-effort-gauge-fill');
            gauge.append(gaugeFill);

            const paintSlider = (idx) => {
                const clamped = Math.max(0, Math.min(EFFORT_STEPS.length - 1, idx));
                const step = EFFORT_STEPS[clamped];
                const ratio = clamped / (EFFORT_STEPS.length - 1);
                slider.style.setProperty('--effort-idx', String(clamped));
                gauge.style.setProperty('--effort-ratio', String(ratio));
                slider.dataset.index = String(clamped);
                slider.classList.toggle('is-off', clamped === 0);
                gauge.classList.toggle('is-off', clamped === 0);
                head.classList.toggle('is-thinking-on', clamped > 0);
                levelEl.textContent = `${step.label} · ${step.hint}`;
                levelEl.classList.toggle('is-off', clamped === 0);
                slider.setAttribute('aria-valuenow', String(clamped));
                slider.setAttribute('aria-valuetext', step.label);
                segEls.forEach((seg, i) => {
                    seg.classList.toggle('is-active', i === clamped);
                });
            };
            paintSlider(meta.index);

            let activeIdx = meta.index;
            let dragging = false;
            const commitIndex = async (idx) => {
                const clamped = Math.max(0, Math.min(EFFORT_STEPS.length - 1, idx));
                const target = EFFORT_STEPS[clamped];
                activeIdx = clamped;
                paintSlider(clamped);
                const latest = thinking?.();
                const currentId = effortMeta(latest?.effort, latest?.enabled).id;
                if (target.id === currentId || latest?.busy) return;
                pendingEffortId = target.id;
                syncTriggerEffort();
                try {
                    await toggleThinking(target.id);
                } catch {
                    toast('思考等级暂时没保存，请重试。');
                } finally {
                    if (pendingEffortId === target.id) pendingEffortId = null;
                }
                syncTriggerEffort();
                if (!popup.hidden && mode === 'slider' && !sliderDragging) render();
            };
            const indexFromClientX = (clientX) => {
                const rect = slider.getBoundingClientRect();
                if (!rect.width) return activeIdx;
                const pad = 3;
                const inner = Math.max(1, rect.width - pad * 2);
                const pos = Math.max(0, Math.min(inner - 0.001, clientX - (rect.left + pad)));
                return Math.floor((pos / inner) * EFFORT_STEPS.length);
            };
            slider.addEventListener('pointerdown', (event) => {
                if (deep.busy) return;
                event.preventDefault();
                event.stopPropagation();
                dragging = true;
                sliderDragging = true;
                slider.setPointerCapture?.(event.pointerId);
                activeIdx = indexFromClientX(event.clientX);
                paintSlider(activeIdx);
            });
            slider.addEventListener('pointermove', (event) => {
                if (!dragging) return;
                activeIdx = indexFromClientX(event.clientX);
                paintSlider(activeIdx);
            });
            const endDrag = (event) => {
                if (!dragging) return;
                dragging = false;
                sliderDragging = false;
                slider.releasePointerCapture?.(event.pointerId);
                const idx = indexFromClientX(event.clientX);
                void commitIndex(idx);
            };
            slider.addEventListener('pointerup', endDrag);
            slider.addEventListener('pointercancel', endDrag);
            slider.addEventListener('click', (event) => {
                event.stopPropagation();
            });
            slider.addEventListener('keydown', (event) => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
                    event.preventDefault(); event.stopPropagation();
                    void commitIndex(activeIdx - 1);
                } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
                    event.preventDefault(); event.stopPropagation();
                    void commitIndex(activeIdx + 1);
                } else if (event.key === 'Home') {
                    event.preventDefault(); event.stopPropagation();
                    void commitIndex(0);
                } else if (event.key === 'End') {
                    event.preventDefault(); event.stopPropagation();
                    void commitIndex(EFFORT_STEPS.length - 1);
                }
            });

            card.append(head, divider, metaRow, slider, gauge);
            popup.append(card);
            globalThis.WeftPopover?.position(popup, trigger);
        }
        function render() {
            const state = view(), services = (state.services || []).filter(service => service.models?.some(model => model.enabled !== false));
            const current = state.selected || {}, rows = services.flatMap(service => service.models.filter(model => model.enabled !== false).map(model => ({ service, model })));
            const recent = state.recent || [], chosen = rows.find(row => row.service.serviceId === current.serviceId && row.model.modelId === current.modelId);
            const currentModelName = chosen?.model.name || state.modelName || '尚未选择';
            const deep = thinking?.();
            const meta = deep?.supported ? effectiveMeta(deep) : null;
            trigger.setAttribute('aria-label', meta ? `模型：${currentModelName}，思考等级：${meta.label}` : `模型：${currentModelName}`);
            syncTriggerEffort();
            if (sliderDragging && compactSlider && deep?.supported === true && mode === 'slider') return;
            const sliderHadFocus = document.activeElement?.classList?.contains('wm-effort-segmented') && popup.contains(document.activeElement);
            const headHadFocus = document.activeElement?.classList?.contains('wm-effort-head') && popup.contains(document.activeElement);
            popup.replaceChildren();
            if (compactSlider && deep?.supported === true && mode === 'slider') {
                renderCompactSlider(currentModelName, deep);
                if (sliderHadFocus) popup.querySelector('.wm-effort-segmented')?.focus({ preventScroll: true });
                else if (headHadFocus) popup.querySelector('.wm-effort-head')?.focus({ preventScroll: true });
                return;
            }
            popup.classList.remove('wm-model-menu-compact');
            popup.setAttribute('aria-label', '选择模型');
            if (compactSlider && deep?.supported === true) {
                const back = node('button', 'wm-model-back');
                back.type = 'button';
                const backLead = node('span', 'wm-model-back-lead');
                backLead.append(icon('back', 14), node('span', '', '返回'));
                const backBadge = node('span', `wm-model-back-badge${meta.id !== 'off' ? ' is-on' : ''}`, `思考 · ${meta.label}`);
                back.append(backLead, backBadge);
                back.addEventListener('click', (event) => {
                    event.stopPropagation();
                    mode = 'slider';
                    render();
                    popup.querySelector('.wm-effort-segmented')?.focus();
                });
                popup.append(back);
            }
            if (all) {
                const search = node('input', 'wm-model-search'); search.type = 'search'; search.placeholder = '搜索全部模型'; search.setAttribute('aria-label', '搜索全部模型'); search.value = query;
                search.addEventListener('input', () => { query = search.value; render(); const next = popup.querySelector('input'); next?.focus(); }); popup.append(search);
            }
            const list = node('div', 'wm-model-list');
            let visible = all ? rows.filter(row => `${row.model.name} ${row.model.modelId} ${row.service.name}`.toLowerCase().includes(query.toLowerCase())) : rows;
            if (!all && rows.length > 12) {
                const ranked = [...rows].sort((a, b) => {
                    const score = row => key(row.service, row.model) === key({serviceId:current.serviceId}, current) ? -100 : recent.includes(key(row.service, row.model)) ? recent.indexOf(key(row.service, row.model)) - 50 : row.model.recommended ? -1 : 0;
                    return score(a) - score(b);
                });
                const common = new Set(ranked.slice(0, 8).map(row => key(row.service, row.model)));
                visible = rows.filter(row => common.has(key(row.service, row.model)));
            }
            for (const service of services) {
                const models = visible.filter(row => row.service === service).map(row => row.model);
                if (!models.length) continue;
                if (services.length > 1) list.append(node('div', 'wm-model-group', service.name));
                for (const model of models) {
                    const selected = current.serviceId === service.serviceId && current.modelId === model.modelId;
                    const button = node('button', 'wm-model-item'); button.type = 'button'; button.dataset.modelId = model.modelId; button.dataset.serviceId = service.serviceId;
                    button.setAttribute('role', 'menuitemradio'); button.setAttribute('aria-checked', String(selected)); button.disabled = busy || model.available === false;
                    const text = node('span', 'wm-model-copy'), name = node('span', 'wm-model-name', model.name || model.modelId); text.append(name); name.title=model.name||model.modelId;
                    button.setAttribute('aria-label',model.name||model.modelId);
                    const vision = model.capabilities?.vision ?? model.vision;
                    if (state.requiresVision && vision === false) {const note=node('small','wm-model-note','这个模型看不了本对话里的图片');note.id=`wm-model-vision-${service.serviceId}-${model.modelId}`;button.setAttribute('aria-describedby',note.id);text.append(note);}
                    if (model.available === false && model.reason) text.append(node('small', 'wm-model-note', model.reason));
                    button.append(text); globalThis.WeftModelLabel?.(name,model.name||model.modelId); if (model.hint) button.append(node('small', 'wm-model-note', model.hint));
                    const check = node('span', 'wm-model-check'); if (selected) check.append(icon('allow')); button.append(check);
                    button.addEventListener('click', async () => {
                        if (busy) return; busy = true; const attempt = revision; render();
                        try { const ok = await select({ serviceId: service.serviceId, modelId: model.modelId, profileId: model.profileId }); if (attempt === revision && ok !== false) close(true); }
                        catch { if (attempt === revision) toast('模型暂时没换成功，请稍后再试。'); }
                        finally { busy = false; if (!popup.hidden) render(); }
                    }); list.append(button);
                }
            }
            if (!visible.length) list.append(node('p', 'wm-model-note wm-model-empty', all ? '没有找到这个模型' : state.loading ? '正在读取模型…' : '添加一个模型服务，就可以开始聊天'));
            popup.append(list);
            if (!all && rows.length > 12) {
                const more = node('button', 'wm-model-item', `全部模型（${rows.length}）`); more.type = 'button'; more.setAttribute('role', 'menuitem');
                more.addEventListener('click', (event) => { event.stopPropagation(); all = true; render(); popup.querySelector('input')?.focus(); }); popup.append(more);
            }
            if (!compactSlider && deep?.supported === true) {
                const toggle = node('button', 'wm-model-item wm-model-thinking'); toggle.type = 'button'; toggle.setAttribute('role', 'menuitemcheckbox'); toggle.setAttribute('aria-checked', String(deep.enabled === true)); toggle.disabled = busy || deep.busy;
                toggle.append(node('span', '', '深度思考')); const sw = node('span', 'wm-model-switch'); sw.setAttribute('aria-hidden', 'true'); toggle.append(sw);
                toggle.addEventListener('click', async (event) => { event.stopPropagation(); toggle.disabled = true; try { await toggleThinking(!deep.enabled); } catch { toast('深度思考暂时没保存，请重试。'); } if (!popup.hidden) render(); }); popup.append(toggle);
            }
            const footer = node('button', 'wm-model-item wm-model-add'); footer.type = 'button'; footer.setAttribute('role', 'menuitem'); footer.append(icon('plus'), node('span', '', '添加模型服务…'));
            footer.addEventListener('click', () => { close(); add(); }); popup.append(footer);
            globalThis.WeftPopover?.position(popup, trigger);
        }
        async function open() {
            if (trigger.disabled) return;
            if (!popup.hidden) return close(true);
            all = false; query = ''; revision++;
            mode = compactSlider && thinking?.()?.supported === true ? 'slider' : 'models';
            popup.hidden = false; trigger.setAttribute('aria-expanded', 'true'); render();
            if (mode === 'slider') {
                popup.querySelector('.wm-effort-segmented')?.focus();
            } else {
                popup.querySelector('[aria-checked="true"]')?.focus();
                if (!popup.contains(document.activeElement)) popup.querySelector('button:not(:disabled)')?.focus();
            }
            const attempt = revision; Promise.resolve(refresh?.()).then(() => { if (attempt === revision && !popup.hidden && !sliderDragging) { const focused = document.activeElement; const id = focused?.dataset?.modelId; render(); if (mode === 'models') { const target = [...popup.querySelectorAll('button')].find(el => el.dataset.modelId === id); target?.focus(); } } }).catch(() => {});
        }
        popup.addEventListener('keydown', event => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return; }
            if (mode === 'slider') return;
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.target.tagName === 'INPUT') return;
            const items = [...popup.querySelectorAll('button:not(:disabled)')]; if (!items.length) return;
            event.preventDefault(); event.stopPropagation(); const index = items.indexOf(document.activeElement);
            items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
        });
        const outside = event => {
            const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
            if (!popup.hidden && !path.includes(popup) && !popup.contains(event.target) && !path.includes(trigger) && !trigger.contains(event.target)) close();
        };
        document.addEventListener('click', outside);
        return { open, close, render, dispose() { close(); document.removeEventListener('click', outside); }, update() { const state = view(); const current = (state.services || []).flatMap(s => (s.models || []).map(m => ({s,m}))).find(({s,m}) => s.serviceId === state.selected?.serviceId && m.modelId === state.selected?.modelId); const deep = thinking?.(); const meta = deep?.supported ? effectiveMeta(deep) : null; const name = current?.m.name || state.modelName || '尚未选择'; trigger.setAttribute('aria-label', meta ? `模型：${name}，思考等级：${meta.label}` : `模型：${name}`); syncTriggerEffort(); if (!popup.hidden && !sliderDragging) render(); } };
    }
    globalThis.WeftModelPicker = { mount, EFFORT_STEPS };
})();
