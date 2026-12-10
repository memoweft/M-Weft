/* Usage presentation shared by desktop and the generated mobile usage-view asset. */
globalThis.WeftUsageView = function (core, target, { sessionId = '', current = () => target.isConnected } = {}) {
    const node = (tag, text, className = '') => { const element = document.createElement(tag); element.textContent = text; element.className = className; return element; };
    const status = node('div', '', 'muted'); status.setAttribute('role', 'status');
    target.replaceChildren(status);
    let month = '';
    async function render() {
        status.replaceChildren(WeftControls.skeleton({rows:1,compact:true,tag:'span'}));
        try {
            const value = await core.loadUsage({ sessionId, month });
            if (!value || !current()) return;
            const { summary, settings } = value;
            let timeZoneLabel = '本机时区';
            try {
                const name = new Intl.DateTimeFormat('zh-CN', { timeZone: summary.timeZone, timeZoneName: 'longGeneric' })
                    .formatToParts(new Date(`${summary.month}-15T12:00:00Z`)).find(part => part.type === 'timeZoneName')?.value;
                if (name && name !== summary.timeZone) timeZoneLabel = name;
            } catch { /* Fall back to the API's IANA name when localization is unavailable. */ }
            // day is already a calendar date in summary.timeZone, not a UTC timestamp.
            const dateLabel = day => core.dayText(day.day);
            target.replaceChildren();
            const head = node('div', '', 'usage-toolbar');
            head.append(node('h2', sessionId ? '本对话用量' : '用量与费用'));
            const picker = node('select', '');
            const selected = new Date(`${summary.month}-01T12:00:00Z`), now = new Date();
            const start = Math.max(selected.getUTCFullYear(), now.getFullYear());
            for (let year = start; year >= Math.min(selected.getUTCFullYear(), now.getFullYear() - 5); year--) for (let m = 12; m >= 1; m--) { const value = `${year}-${String(m).padStart(2, '0')}`; picker.append(new Option(core.monthText(value), value)); }
            picker.value = summary.month; picker.setAttribute('aria-label', '统计月份');
            picker.addEventListener('change', () => { month = picker.value; void render(); });
            const refresh = node('button', '刷新用量', 'button secondary'); refresh.type = 'button'; refresh.addEventListener('click', () => { void render(); });
            const shift = (label, delta) => { const button = node('button',label,'button secondary'); button.type='button'; button.addEventListener('click',()=>{const date=new Date(`${summary.month}-01T12:00:00Z`);date.setUTCFullYear(date.getUTCFullYear()+delta);month=`${date.getUTCFullYear()}-${String(date.getUTCMonth()+1).padStart(2,'0')}`;void render();});return button; };
            head.append(picker, shift('上一年', -1), shift('下一年', 1), refresh); target.append(head); globalThis.WeftSettingsControls?.select(picker);
            const compactCount = n => {
                const num = Number(n) || 0;
                if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
                if (num >= 10_000) return `${(num / 1_000).toFixed(1)}K`;
                return num.toLocaleString();
            };
            const totalTokens = (summary.total.inputTokens || 0) + (summary.total.outputTokens || 0);
            const cachePct = summary.total.inputTokens > 0 ? Math.round((summary.total.cachedInputTokens || 0) * 100 / summary.total.inputTokens) : 0;
            const suggestions = summary.categories?.find(row => row.category === 'next-suggestions');
            const kpiGrid = node('div', '', 'usage-kpi-grid');
            const kpiCard = (label, main, sub, tone = '') => {
                const card = node('div', '', `usage-kpi-card${tone ? ` is-${tone}` : ''}`);
                card.append(node('span', label, 'usage-kpi-label'), node('strong', main, 'usage-kpi-value'), node('span', sub, 'usage-kpi-sub'));
                return card;
            };
            const budgetSub = summary.budget.effectiveLimit === null ? '未设置月度上限' : `月度上限 ${core.usageMoney(summary.budget.effectiveLimit)}`;
            const reqSub = suggestions
                ? `含下一步建议 ${suggestions.requests} 次`
                : (summary.total.unpricedRequests ? `${summary.total.unpricedRequests} 次未计价` : '本月累计调用');
            const tokSub = `输入 ${compactCount(summary.total.inputTokens)} · 缓存 ${cachePct}% · 输出 ${compactCount(summary.total.outputTokens)}`;
            kpiGrid.append(
                kpiCard(month ? '所选月份费用' : '本月估算费用', core.usageMoney(summary.total.cost), budgetSub, summary.budget.state === 'blocked' ? 'danger' : 'accent'),
                kpiCard('模型请求次数', `${summary.total.requests.toLocaleString()} 次`, reqSub),
                kpiCard('Token 消耗', compactCount(totalTokens), tokSub)
            );
            target.append(kpiGrid);
            if (value.notice || summary.budget.state === 'blocked') {
                const notice = node('p', value.notice || `已触发月度上限（${core.usageMoney(summary.budget.effectiveLimit)}）。`, 'usage-notice');
                notice.setAttribute('role', summary.budget.state === 'blocked' ? 'alert' : 'status');
                target.append(notice);
            }
            const hasCost = summary.days.some(day => day.cost > 0);
            const chartCard = node('section', '', 'usage-card usage-chart-card');
            const chartHead = node('div', '', 'usage-card-head');
            chartHead.append(
                node('h3', hasCost ? '每日费用' : '每日请求量'),
                node('span', hasCost ? '单位：元' : '按请求次数统计（未配置模型单价）', 'muted usage-card-sub')
            );
            chartCard.append(chartHead);
            const chart = node('div', '', 'usage-chart');
            chart.setAttribute('role', 'img');
            chart.setAttribute('aria-label', `${core.monthText(summary.month)} ${hasCost ? '每日费用' : '每日请求量'}柱状图（${timeZoneLabel}）`);
            const max = Math.max(...summary.days.map(day => hasCost ? day.cost : day.requests), 0.000000001);
            for (const day of summary.days) {
                const val = hasCost ? day.cost : day.requests;
                const column = node('div', '', `usage-column${val > 0 ? ' has-value' : ''}`);
                column.title = `${dateLabel(day)} · ${core.usageMoney(day.cost)} · ${day.requests} 次请求${day.unknownRequests ? ` · ${day.unknownRequests} 次未知` : ''}`;
                const meter = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); meter.setAttribute('viewBox', '0 0 10 100'); meter.setAttribute('preserveAspectRatio', 'none'); meter.setAttribute('aria-hidden', 'true');
                const bar = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
                const height = val > 0 ? Math.max(7, 100 * val / max) : 0;
                for (const [key, v] of Object.entries({ x: 1.5, y: 100 - height, width: 7, height, rx: 2.2 })) bar.setAttribute(key, String(v));
                meter.append(bar);
                const dayNum = Number(day.day.slice(-2));
                column.append(meter, node('small', String(dayNum)));
                chart.append(column);
            }
            chartCard.append(chart);
            const details = node('details', '', 'usage-daily'); details.append(node('summary', '查看每日明细'));
            const daily = node('ul', ''); for (const day of summary.days.filter(row => row.requests)) daily.append(node('li', `${dateLabel(day)} · ${core.usageMoney(day.cost)} · ${day.requests} 次请求${day.unknownRequests ? ` · ${day.unknownRequests} 次未知` : ''}`));
            if (!daily.children.length) daily.append(node('li', '这个月还没有模型请求。')); details.append(daily); chartCard.append(details);
            target.append(chartCard);
            for (const [title, rows] of [['按对话排行', value.sessions], ['按模型排行', value.models]]) {
                const rankCard = node('section', '', 'usage-card usage-rank-card');
                const rankHead = node('div', '', 'usage-card-head');
                rankHead.append(node('h3', title), node('span', rows.length ? `共 ${rows.length} 项` : '暂无数据', 'muted usage-card-sub'));
                rankCard.append(rankHead);
                const list = node('ol', '', 'usage-ranking');
                const maxMetric = Math.max(...rows.map(r => (hasCost ? r.cost : r.requests) || r.inputTokens || 0), 1);
                for (const row of rows) {
                    const item = node('li', '');
                    const top = node('div', '', 'usage-rank-top');
                    top.append(
                        node('span', `${row.name}${row.local ? ' · 本地' : ''}`, 'usage-rank-name'),
                        node('span', hasCost ? `${core.usageMoney(row.cost)} · ${row.requests} 次` : `${row.requests} 次请求`, 'usage-amount')
                    );
                    const metric = (hasCost ? row.cost : row.requests) || row.inputTokens || 0;
                    const barWrap = node('div', '', 'usage-rank-track');
                    const barFill = node('span', '', 'usage-rank-fill');
                    barFill.style.width = `${Math.max(4, Math.min(100, Math.round(metric * 100 / maxMetric)))}%`;
                    barWrap.append(barFill);
                    const meta = node('small', `输入 ${compactCount(row.inputTokens)}（缓存 ${compactCount(row.cachedInputTokens)}） · 输出 ${compactCount(row.outputTokens)}${row.unknownRequests ? ` · ${row.unknownRequests} 次未知` : ''}`);
                    item.append(top, barWrap, meta); list.append(item);
                }
                if (!rows.length) list.append(node('li', '这个月还没有模型请求。', 'usage-rank-empty muted'));
                rankCard.append(list); target.append(rankCard);
            }
            const footnoteParts = [`按 ${timeZoneLabel} 统计，金额按请求时单价估算，以服务商账单为准`];
            if (summary.total.unknownRequests || summary.total.unpricedRequests) footnoteParts.push(`${summary.total.unknownRequests} 次用量未知、${summary.total.unpricedRequests} 次费用未知未计入金额`);
            target.append(node('p', `${footnoteParts.join('；')}。`, 'muted usage-footnote'));
            if (settings.canManage) {
                target.append(node('h3', '月度上限'));
                const limits = node('form', '', 'usage-form');
                const field = (label, initial, step = 'any') => {
                    const wrapper = node('label', label); const input = node('input', ''); input.type = 'number'; input.min = '0'; input.step = step; input.value = initial ?? ''; wrapper.append(input); return { wrapper, input };
                };
                const permanent = field('月度上限（元）', settings.monthlyLimit), temporary = field('仅本月临时上限（元）', summary.budget.temporaryLimit);
                limits.append(permanent.wrapper, temporary.wrapper, node('p', '留空表示不限；0 暂停云端请求。本地模型不受限。临时上限于下月自动失效。', 'muted'));
                const save = node('button', '保存月度上限', 'button primary'); save.type = 'submit'; limits.append(save);
                limits.addEventListener('submit', async event => {
                    event.preventDefault(); save.disabled = true;
                    try { await core.saveUsageSettings({ monthlyLimit: permanent.input.value === '' ? null : Number(permanent.input.value), temporaryLimit: temporary.input.value === '' ? null : Number(temporary.input.value) }); month = ''; await render(); }
                    catch (error) { showError(error); } finally { save.disabled = false; }
                }); target.append(limits);
                const pricing = node('details', '', 'usage-pricing'); pricing.append(node('summary', '模型单价（元 / 百万词元）'));
                pricing.append(node('p', 'MiMo Flash 预置官方价格。其他云模型请填写单价；未设置时费用为未知。修改只影响后续请求。', 'muted'));
                for (const model of settings.models) {
                    const form = node('form', '', 'usage-form'); form.append(node('h4', `${model.name}${model.local ? ' · 本地' : ''}`));
                    const cache = field('缓存输入', model.price?.cachedInput), input = field('未缓存输入', model.price?.input), output = field('输出', model.price?.output);
                    form.append(cache.wrapper, input.wrapper, output.wrapper);
                    const savePrice = node('button', '保存单价', 'button secondary'); savePrice.type = 'submit'; form.append(savePrice);
                    form.addEventListener('submit', async event => {
                        event.preventDefault(); savePrice.disabled = true;
                        try {
                            if ([cache, input, output].some(row => row.input.value === '')) throw new Error('请填写三个单价。');
                            await core.saveUsageSettings({ profileId: model.id, price: { cachedInput: Number(cache.input.value), input: Number(input.input.value), output: Number(output.input.value) } }); await render();
                        } catch (error) { showError(error); } finally { savePrice.disabled = false; }
                    }); pricing.append(form);
                } target.append(pricing);
            }
        } catch (error) { if (current()) { target.replaceChildren(status); showError(error); const retry = node('button', '重试读取用量', 'button secondary'); retry.addEventListener('click', () => { void render(); }); target.append(retry); } }
    }
    function showError(error) { status.textContent = error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? core.interfaceText(error.message) : core.failureMessage(error); status.setAttribute('role', 'alert'); if (!status.isConnected) target.append(status); }
    void render();
};
if (globalThis.WeftUiComponents) globalThis.WeftUiComponents.factories.usage = (core, ui) => {
    let activeScope = null;
    let phoneProfile;
    function renderConversationUsage() {
        if(phoneProfile){const avatar=ui.byId('rail-avatar-image').parentElement.cloneNode(true);for(const node of avatar.querySelectorAll('[id]'))node.removeAttribute('id');phoneProfile.replaceChildren(avatar);}
    }
    function showSettingsUsage({ sessionId = '' } = {}) {
        const target = document.querySelector('[data-category="usage"].settings-category');
        const token = core.accountToken(); activeScope = {};
        const scope = activeScope;
        WeftUsageView(core, target, { sessionId, current: () => scope === activeScope && core.accountCurrent(token) && !target.hidden });
    }
    function mountUsage() {
        if(globalThis.weftmateDesktop)return;
        const more=ui.element('button','icon-button phone-conversation-more');more.type='button';more.setAttribute('aria-label','对话操作');more.setAttribute('aria-haspopup','menu');more.append(WeftIcons.create('more',20));
        more.addEventListener('click',()=>WeftPopover.menu(more,[
            {name:'输出与来源',icon:'folder',action:()=>window.WeftDesktop.showResources(more)}
        ]));
        document.querySelector('.assistant-topbar').append(more);
        phoneProfile=ui.element('button','icon-button phone-header-profile');phoneProfile.type='button';phoneProfile.setAttribute('aria-label','个人资料与设置');phoneProfile.addEventListener('click',()=>WeftPopover.menu(phoneProfile,[{name:'设置',icon:'settings',action:()=>ui.openSettings('account')},{name:'帮助',icon:'info',action:()=>ui.openHelp()},{name:'更新内容',icon:'sync',action:()=>ui.openReleases()}]));more.after(phoneProfile);renderConversationUsage();
    }
    return { mountUsage, showSettingsUsage, renderConversationUsage };
};
