/* Shared question presentation; writes and identity checks stay in ui-core. */
(() => {
    const cursors = new Map();
    const node = (tag, text = '', cls = '') => { const el = document.createElement(tag); el.textContent = text; el.className = cls; return el; };
    // A recovery read must not detach the target between pointerdown and click.
    // Repaint after the browser has dispatched click (or cancelled the gesture).
    function retainInteraction(bar, repaint) {
        if (!bar.decisionInteraction) {
            const state = bar.decisionInteraction = { pressed: false, repaint: null };
            bar.addEventListener('pointerdown', event => { state.pressed = true; state.target = event.target; });
            const finish = () => { state.pressed = false; const pending = state.repaint; state.repaint = null; pending?.(); };
            bar.addEventListener('click', finish);
            document.addEventListener('pointerup', event => { if (state.pressed && event.target !== state.target) finish(); });
            bar.addEventListener('pointercancel', finish);
        }
        if (!bar.decisionInteraction.pressed) return false;
        bar.decisionInteraction.repaint = repaint; return true;
    }
    const signatureOf = value => JSON.stringify(value, (key, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
    function paint(bar, config) {
        bar.questionConfig = config;
        if (retainInteraction(bar, () => paint(bar, bar.questionConfig))) return;
        const { row, draft, locked, notice, remaining = 0, choose, custom, submit, check, current, focusComposer } = config;
        const editLocked = locked || config.retry;
        const key = `${bar.dataset.scope}:${row.questionRpcId}`;
        const index = Math.min(cursors.get(key) || 0, row.questions.length - 1), question = row.questions[index];
        const quickChoice = config.mobile && !question.multiSelect && question.options?.length === 2;
        const signature = signatureOf([key, row, index, locked, notice, remaining, config.mobile, config.retry]);
        if (bar.dataset.signature === signature) return;
        if (config.submitting && bar.dataset.questionId === row.questionRpcId) {
            for (const control of bar.querySelectorAll('button,input')) control.disabled = true;
            const status = bar.querySelector('.question-status'); if (status) { status.textContent = notice; status.hidden = !notice; }
            return;
        }
        const active = document.activeElement, focus = bar.contains(active) ? active.dataset.questionControl : null;
        const selection = focus === 'custom' ? [active.selectionStart, active.selectionEnd] : null;
        const sameQuestion = bar.dataset.questionId === row.questionRpcId && bar.dataset.questionIndex === String(index);
        const expanded = sameQuestion ? bar.querySelector('details')?.open : undefined;
        const collapsed = bar.dataset.questionId === row.questionRpcId && bar.dataset.collapsed === 'true';
        const isPlanReview = question.intent?.kind === 'plan-review';
        bar.dataset.signature = signature; bar.dataset.questionId = row.questionRpcId; bar.dataset.questionIndex = String(index); bar.dataset.collapsed=String(collapsed); bar.replaceChildren();
        bar.classList.toggle('is-plan-review', isPlanReview);
        const body = node('div', '', 'question-bar-content');
        const displayTitle = isPlanReview && question.question === 'Approve this plan and leave plan mode?'
            ? '确认执行这份计划？' : (question.question || question.header || '请补充信息');
        const eyebrowText = isPlanReview ? '执行计划确认' : (question.header && question.header !== displayTitle ? question.header : '');
        const header=node('div','','question-bar-header');
        const heading=node('div','','question-bar-heading');
        if (eyebrowText) heading.append(node('span', eyebrowText, 'question-bar-eyebrow'));
        const title=node('strong',displayTitle,'question-bar-title');
        heading.append(title);
        const fold=node('button','','button quiet small question-bar-fold');fold.type='button';fold.dataset.questionControl='fold';
        const syncFold = isClosed => {
            const label = isClosed ? '展开问题' : '收起问题';
            fold.setAttribute('aria-label', label);
            fold.title = label;
            fold.setAttribute('aria-expanded', String(!isClosed));
            fold.classList.toggle('is-collapsed', isClosed);
            if (globalThis.WeftIcons?.create) fold.replaceChildren(globalThis.WeftIcons.create('chevron', 15));
            else fold.textContent = label;
        };
        syncFold(collapsed);
        const content=node('div','','question-bar-fields');content.hidden=collapsed;
        fold.addEventListener('click',()=>{const closed=bar.dataset.collapsed!=='true';bar.dataset.collapsed=String(closed);content.hidden=closed;syncFold(closed);});
        header.append(heading,fold);body.append(header);
        const count = remaining + row.questions.length - index - 1;
        const details = node('details', '', 'question-bar-detail'); details.open = expanded ?? isPlanReview;
        details.dataset.motion='unfold';
        details.hidden = !question.detail;
        const detailBody = isPlanReview && globalThis.WeftContent?.create
            ? globalThis.WeftContent.create(question.detail || '', 'question-bar-plan markdown-body')
            : node('p', question.detail || question.question);
        const detailSummary = node('summary', '', 'question-bar-detail-summary');
        detailSummary.append(node('span', isPlanReview ? '执行计划' : '查看完整说明'));
        if (globalThis.WeftIcons?.create) detailSummary.append(globalThis.WeftIcons.create('chevron', 14));
        details.append(detailSummary, detailBody);
        content.append(details);
        const choices = node('div', '', `question-bar-options${config.mobile ? quickChoice ? ' decision-quick-choices' : ' decision-options' : ''}`);
        choices.setAttribute('role', question.multiSelect || quickChoice ? 'group' : 'radiogroup'); choices.setAttribute('aria-label', displayTitle);
        const controls = [];
        const update = answer => { if (!answer) return; input.value = answer.custom || ''; for (const button of controls) { const selected = answer.selected.includes(button.dataset.value); button.setAttribute(question.multiSelect ? 'aria-pressed' : 'aria-checked', String(selected)); button.choiceCheck.toggleAttribute('hidden',!selected); } };
        for (const [at, option] of (question.options || []).entries()) {
            const button = node('button', '', 'button secondary question-choice'); button.type = 'button';button.setAttribute('aria-label',option.label || '空白选项');
            const number=node('span',String(at+1),'question-choice-number');number.setAttribute('aria-hidden','true');
            const copy=node('span','','question-choice-copy');
            const optionLabel = isPlanReview && option.label === 'Approve' ? '批准并开始执行'
                : isPlanReview && option.label === 'Keep planning' ? '继续修改计划' : (option.label || '空白选项');
            const optionDescription = isPlanReview && option.label === 'Approve' ? '退出计划模式，从下一步开始按计划执行'
                : isPlanReview && option.label === 'Keep planning' ? '留在计划模式，把你的意见发给助手调整方案' : option.description;
            copy.append(node('span',optionLabel,'question-choice-label'));
            if(optionDescription)copy.append(node('small',optionDescription,'question-choice-description'));
            button.append(number,copy);
            button.dataset.value = option.label; button.dataset.questionControl = `option-${at}`;
            if (!question.multiSelect && !quickChoice) button.setAttribute('role', 'radio');
            button.setAttribute(question.multiSelect ? 'aria-pressed' : 'aria-checked', String(draft.answers[index].selected.includes(option.label))); button.disabled = editLocked;
            const check = globalThis.WeftIcons?.create('allow', 14) || node('span', '', 'icon icon-check'); check.setAttribute('aria-hidden', 'true'); check.toggleAttribute('hidden',!draft.answers[index].selected.includes(option.label)); button.choiceCheck = check; button.append(check);
            button.addEventListener('click', () => { if (bar.questionConfig.current()) { update(bar.questionConfig.choose(index, option.label, question.multiSelect ? button.getAttribute('aria-pressed') !== 'true' : true)); if (quickChoice && !bar.questionConfig.locked) next.click(); } });
            controls.push(button); choices.append(button);
        }
        content.append(choices);
        const customWrap = node('div', '', 'question-bar-custom');
        if (globalThis.WeftIcons?.create) {
            const editIcon = node('span', '', 'question-custom-icon');
            editIcon.setAttribute('aria-hidden', 'true');
            editIcon.append(globalThis.WeftIcons.create('compose', 14));
            customWrap.append(editIcon);
        }
        const input = node('input'); input.className = 'question-custom'; input.type = 'text'; input.value = draft.answers[index].custom || ''; input.disabled = editLocked;
        input.placeholder = isPlanReview ? '输入修改意见或补充说明…' : question.options?.length ? '输入你的答案' : '输入你的回答…';
        input.setAttribute('aria-label', question.options?.length ? '其他回答' : '你的回答'); input.dataset.questionControl = 'custom';
        input.addEventListener('input', () => { if (bar.questionConfig.current()) { update(bar.questionConfig.custom(index, input.value)); if (quickChoice) next.hidden = !input.value.trim(); } }); customWrap.append(input); content.append(customWrap);
        const status = node('p', notice || '', 'question-status'); status.setAttribute('role', 'status'); status.hidden = !notice; body.append(status);
        const actions = node('div', '', 'question-actions');
        const pager = node('div', '', 'question-pagination');
        if (index > 0) {
            const back = node('button', '', 'button quiet small question-nav-btn'); back.type = 'button'; back.disabled = locked;
            back.setAttribute('aria-label', '上一题'); back.title = '上一题';
            if (globalThis.WeftIcons?.create) back.append(globalThis.WeftIcons.create('back', 14));
            else back.textContent = '上一题';
            back.addEventListener('click', () => { cursors.set(key, index - 1); delete bar.dataset.signature; paint(bar, config); });
            pager.append(back);
        }
        if (row.questions.length > 1) {
            pager.append(node('span', `${index + 1}/${row.questions.length}`, 'question-page-count'));
        }
        if (count) {
            pager.append(node('small', `还有 ${count} 个问题`, 'approval-remaining'));
        }
        actions.append(pager);
        const buttons = node('div', '', 'question-action-buttons');
        const skip=node('button','跳过','button quiet small question-skip-btn');skip.type='button';skip.disabled=editLocked;skip.dataset.questionControl='skip';
        const isLast = index >= row.questions.length - 1;
        const submitVisibleText = !isLast ? '下一题' : config.retry ? '重试原回答' : config.mobile && question.options?.length ? '确认' : '提交';
        const submitAccessibleName = !isLast ? '下一题' : config.retry ? '重试原回答' : config.mobile && question.options?.length ? '确认' : '提交回答';
        const next = node('button', submitVisibleText, 'button primary small question-submit-btn'); next.type = 'button'; next.disabled = locked; next.dataset.questionControl = 'submit';
        next.setAttribute('aria-label', submitAccessibleName);
        next.hidden = !!quickChoice && !draft.answers[index].custom.trim();
        next.addEventListener('click', () => {
            if (!bar.questionConfig.current() || bar.questionConfig.locked) return;
            if (index < row.questions.length - 1) { cursors.set(key, index + 1); delete bar.dataset.signature; paint(bar, config); bar.querySelector('[data-question-control]')?.focus({ preventScroll: true }); }
            else bar.questionConfig.submit();
        });
        skip.addEventListener('click',()=>{
            const current=bar.questionConfig;
            if(!current.current() || current.locked || current.retry)return;
            for(const option of question.options || [])current.choose(index,option.label,false);
            update(current.custom(index,''));
            next.click();
        });
        buttons.append(skip);
        if (check) { const retry = node('button', '重新核对回答', 'button secondary small'); retry.type = 'button'; retry.dataset.questionControl = 'check'; retry.addEventListener('click', check); buttons.append(retry); }
        buttons.append(next);
        actions.append(buttons);
        content.append(actions);body.append(content); bar.append(body);
        choices.onkeydown = event => {
            if (!question.multiSelect && ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)) {
                event.preventDefault(); const at = controls.indexOf(document.activeElement);
                const button = controls[event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 : (at + (/Right|Down/.test(event.key) ? 1 : -1) + controls.length) % controls.length];
                button?.focus(); if (quickChoice) update(bar.questionConfig.choose(index, button.dataset.value, true)); else button?.click();
            }
        };
        // Prevent implicit Enter submission through the surrounding message form.
        bar.onkeydown = event => {
            if(!event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && /^[1-9]$/.test(event.key) && !event.target.closest('input,textarea,[contenteditable=true]') && !content.hidden) {
                const choice=controls[Number(event.key)-1];if(choice && !choice.disabled){event.preventDefault();choice.focus();choice.click();}
            }
            if (event.key === 'Enter' && event.target !== next && event.target?.tagName?.toUpperCase() !== 'SUMMARY' && event.target?.tagName?.toUpperCase() !== 'BUTTON') event.preventDefault();
        };
        if (focus) { const replacement = [...bar.querySelectorAll('[data-question-control]')].find(el => el.dataset.questionControl === focus); if (replacement && !replacement.disabled) { replacement.focus({ preventScroll: true }); if (selection) replacement.setSelectionRange?.(...selection); } else focusComposer(); }
    }
    function record(row) {
        if (row.outcome === 'cancelled') return '提问已取消';
        if (row.answer) return row.questions.map((question,index)=>{
            const answer=row.answer.answers[index], text=[...answer.selected.map(label=>label || '空白选项'),answer.custom].filter(Boolean).join('、');
            return `${question.question || question.header}\n${row.answerAcceptedAt?'已回答':'已提交'}：${text || '已跳过'}`;
        }).join('\n\n');
        return row.outcome === 'cancelled' ? '提问已取消' : '提问已结束';
    }
    function renderRecord(target,row) {
        const signature=signatureOf([row.questions,row.answer,row.outcome,row.answerAcceptedAt]);
        if(target.dataset.questionRecord===signature)return;
        const wasOpen=target.querySelector('.question-record-disclosure')?.open ?? false;
        target.dataset.questionRecord=signature;
        target.replaceChildren();
        if(!row.answer){target.textContent=record(row);return;}
        const items=row.questions.map((question,index)=>{
            const answer=row.answer.answers[index] || {selected:[],custom:''};
            const text=[...(answer.selected || []).map(label=>label || '空白选项'),answer.custom].filter(Boolean).join('、') || '已跳过';
            return {question:question.question || question.header || `问题 ${index+1}`,text};
        });
        const disclosure=node('details','','question-record-disclosure');
        disclosure.open=wasOpen;
        const summary=node('summary','','question-record-summary');
        const badge=node('span','','question-record-badge');badge.setAttribute('aria-hidden','true');
        if(globalThis.WeftIcons?.create)badge.append(globalThis.WeftIcons.create('allow',13));
        else badge.textContent='✓';
        const single=items.length===1;
        const headingText=single?items[0].question:`${row.answerAcceptedAt?'已回答':'已提交'} ${items.length} 个问题`;
        const previewText=single?items[0].text:items.slice(0,3).map(item=>item.text).join(' / ')+(items.length>3?'…':'');
        const heading=node('span',headingText,'question-record-heading');
        heading.setAttribute('aria-hidden','true');
        const preview=node('span',previewText,'question-record-preview');
        preview.setAttribute('aria-hidden','true');
        const chevron=node('span','','question-record-chevron');chevron.setAttribute('aria-hidden','true');
        if(globalThis.WeftIcons?.create)chevron.append(globalThis.WeftIcons.create('chevron',14));
        summary.setAttribute('aria-label',single?`${items[0].question}，${items[0].text}`:`${headingText}：${previewText}`);
        summary.append(badge,heading,preview,chevron);
        const list=node('div','','question-record-list');
        items.forEach((item,index)=>{
            const card=node('article','','question-answer-card');
            const title=node('p',items.length>1?`${index+1}. ${item.question}`:item.question,'question-record-question');
            const value=node('p','','question-record-answer');
            const state=node('span',row.answerAcceptedAt?'已回答：':'已提交：',row.answerAcceptedAt?'sr-only':'question-record-status');
            value.append(state,document.createTextNode(item.text));
            card.append(title,document.createTextNode('\n'),value);
            if(index)list.append(document.createTextNode('\n\n'));
            list.append(card);
        });
        disclosure.append(summary,document.createTextNode('\n'),list);
        target.append(disclosure);
    }
    function ensure(approval) {
        let bar = globalThis.WeftTimeline?.decisionSurface('question-bar') || document.getElementById('question-bar');
        if (!bar) { bar = node('div', '', 'approval-bar question-bar'); bar.id = 'question-bar'; bar.setAttribute('role', 'region'); bar.setAttribute('aria-label', '待回答问题'); bar.hidden = true; approval.after(bar); }
        globalThis.WeftTimeline?.decisionSurface('question-bar',bar);
        return bar;
    }
    function waiting(approval, count) {
        let note = approval.querySelector('.question-waiting');
        if (!count || approval.hidden) { note?.remove(); return; }
        if (!note) { note = node('small', '', 'question-waiting approval-remaining'); approval.append(note); }
        note.textContent = `另有 ${count} 个问题，处理审批后回答`;
    }
    globalThis.WeftQuestionBar = { paint, record, renderRecord, ensure, waiting, retainInteraction, signatureOf };
})();
