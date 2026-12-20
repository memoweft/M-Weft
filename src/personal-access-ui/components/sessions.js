/* Desktop sessions component: paint data, bind controls, invoke shared actions. */
globalThis.WeftUiComponents.factories.sessions = (core, ui) => {
    const collapsedGroups = new Set();
    let activeMenu, menuTrigger, manualUnreadSession;
    const submenus = [];
    const collapsedProjects = new Set(), collapsedSections = new Set();
    let recentFilter = 'all', expandedProjectList = false;
    let sidebarSignature;
    const sidebarRows = new WeakMap();
    const priorStatuses = new Map();
    let hoverCard, hoverTimer, hoverTrigger, hoverOwner = null, hoverFromKeyboard = false, restoringSidebarFocus = false, lastInputKeyboard = false;
    function sidebarTitle(value) {
        const viewport = ui.element('span', 'session-title sidebar-title-viewport');
        viewport.append(ui.element('span', 'sidebar-title-text', value));
        return viewport;
    }
    function measureTitles() {
        for (const viewport of ui.byId('session-list').querySelectorAll('.sidebar-title-viewport')) {
            const distance = Math.max(0, viewport.firstElementChild.scrollWidth - viewport.clientWidth);
            viewport.dataset.overflow = String(distance > 1);
            viewport.style.setProperty('--sidebar-title-distance', `${distance}px`);
            viewport.style.setProperty('--sidebar-title-travel', String(Math.max(4, distance / 32)));
        }
    }
    const conversationTitle = (session, phone) => phone ? core.phoneDisplayTitle(phone) : session.title || '新对话';
    function conversationRow(session, nested = false, phone = null) {
        const title = conversationTitle(session, phone);
        const row = ui.element('li', 'session-row' + (session.unread ? ' is-unread' : ''));
        row.dataset.sessionId = session.sessionId;
        if (phone) row.dataset.phoneId = phone.id;
        const current = () => phone ? core.state.activeChatSource === 'phone' && core.state.selectedPhoneConversationId === phone.id
            : core.state.activeChatSource === 'desktop' && core.state.selectedSessionId === session.sessionId && !core.state.newConversation;
        const button = ui.element('button', current() ? 'is-current' : '');
        button.type = 'button'; button.title = title; button.setAttribute('aria-label', title);
        if (!nested || phone) button.append(WeftIcons.create(phone ? 'phone' : 'chat', 16));
        button.append(sidebarTitle(title));
        button.onclick = () => {
            closeHoverCard();
            const select = () => phone ? core.selectPhoneConversation(phone.id) : core.selectSession(session.sessionId);
            void Promise.resolve(select()).catch(error => ui.toast(core.failureMessage(error)));
        };
        const more = ui.element('button', 'session-more'); more.type = 'button'; more.setAttribute('aria-haspopup', 'menu');
        more.setAttribute('aria-label', `更多操作 ${title}`); more.append(WeftIcons.create('more', 16));
        more.onclick = () => sessionMenu(session, more);
        row.append(button); appendStatus(row, session); row.append(more); bindRowActions(row, session, more, phone);
        return row;
    }
    function unlistedPhoneRow(record) {
        const title = core.phoneDisplayTitle(record), row = ui.element('li', 'session-row'); row.dataset.phoneId = record.id;
        const button = ui.element('button', core.state.activeChatSource === 'phone' && core.state.selectedPhoneConversationId === record.id ? 'is-current' : '');
        button.type = 'button'; button.title = title; button.setAttribute('aria-label', title);
        button.append(WeftIcons.create('phone', 16), sidebarTitle(title)); button.onclick = () => core.selectPhoneConversation(record.id);
        row.append(button); appendStatus(row, record); return row;
    }
    function relativeActivity(value) {
        if (!value || !Number.isFinite(Date.parse(value))) return '未记录';
        const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60000));
        if (minutes < 1) return '刚刚';
        if (minutes < 60) return `${minutes} 分`;
        if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时`;
        if (minutes < 2880) return '昨天';
        return `${Math.floor(minutes / 1440)} 天前`;
    }
    function appendStatus(row, session) {
        const effective = session?.sessionId && session.sessionId === core.state.selectedSessionId &&
            core.state.activeChatSource === 'desktop' && !core.state.newConversation &&
            session.running === true && core.conversationRunning && !core.conversationRunning(session.sessionId)
            ? { ...session, running: false } : session;
        const state = WeftUiCore.sessionStatus(effective);
        const status = ui.element('span', 'session-status');
        if (state.rank) {
            const dot = ui.element('span', state.kind === 'running' ? 'session-running-dot' : `session-unread-dot is-${state.kind}`);
            dot.setAttribute('role','img'); dot.setAttribute('aria-label', state.label); status.dataset.tooltip = state.label; status.append(dot);
        }
        const id = session.sessionId || row.dataset.statusKey;
        if (id && priorStatuses.get(id) === 'running' && state.rank && state.kind !== 'running') status.classList.add('status-entering');
        if (id) priorStatuses.set(id, state.kind);
        row.append(status);
        const flags = [state.label, session.pinned && '已置顶', (session.temporary || session.memoryMode === 'off') && '临时对话'].filter(Boolean);
        if (flags.length) (row.tagName === 'BUTTON' ? row : row.firstElementChild).setAttribute('aria-description', flags.join('，'));
    }
    function closeHoverCard() {
        clearTimeout(hoverTimer); hoverTimer = null; hoverCard?.remove(); hoverCard = null;
        hoverTrigger?.removeAttribute('aria-describedby'); hoverTrigger = null;
        hoverOwner = null; hoverFromKeyboard = false;
    }
    async function archiveWithUndo(session) {
        const token = core.accountToken();
        if (await core.archiveSession(session.sessionId, true)) ui.toast('对话已归档。', async () => {
            if (core.accountIdentityCurrent(token)) await core.archiveSession(session.sessionId, false);
        });
    }
    function bindRowActions(row, session, more, phone = null) {
        row.addEventListener('contextmenu', event => {
            if (event.target.closest('input, textarea, [contenteditable=true]')) return;
            event.preventDefault(); sessionMenu(session, more, false, {x:event.clientX,y:event.clientY});
        });
        const show = (viaKeyboard = false) => {
            closeHoverCard();
            hoverOwner = row;
            hoverFromKeyboard = viaKeyboard;
            hoverTimer = setTimeout(() => {
                hoverTimer = null;
                if (!row.isConnected || document.querySelector('.session-menu:not([hidden])')) { closeHoverCard(); return; }
                if (!viaKeyboard && typeof row.matches === 'function' && !row.matches(':hover')) { closeHoverCard(); return; }
                if (viaKeyboard && document.activeElement !== row.firstElementChild) { closeHoverCard(); return; }
                const details = { ...core.sessionHoverDetails(session), ...(phone ? {title:core.phoneDisplayTitle(phone)} : {}) };
                hoverCard = ui.element('div', 'session-hover-card'); hoverCard.setAttribute('role', 'tooltip');
                hoverCard.id = 'session-hover-details'; hoverTrigger = row.children[0]; hoverTrigger.setAttribute('aria-describedby', hoverCard.id);
                hoverCard.setAttribute('aria-label', '对话详情');
                const head = ui.element('div', 'session-hover-head');
                head.append(ui.element('strong', '', details.title));
                const device = WeftIcons.create(phone ? 'phone' : 'desktop', 16); device.setAttribute('role', 'img');
                device.removeAttribute('aria-hidden');
                device.setAttribute('aria-label', phone ? '手机原话' : session.hostId && session.hostId !== core.state.hostId ? '其它设备' : '这台电脑');
                head.append(device, ui.element('span', 'session-hover-time', relativeActivity(details.activity))); hoverCard.append(head);
                const project = core.state.projects?.find(item => item.projectId === session.projectId);
                hoverCard.append(ui.element('p', '', `${core.computerName?.(session.hostId || core.state.hostId) || details.device}${session.computerOffline ? ' · 不在线' : ''}`));
                const state = WeftUiCore.sessionStatus(session);
                if (state.label) hoverCard.append(ui.element('p', 'session-hover-state', state.label));
                if (project) { const location = ui.element('p', 'session-hover-project'); location.append(WeftIcons.create('folder', 16), ui.element('span', '', project.name)); hoverCard.append(location); if (project.pathHint) hoverCard.append(ui.element('p', '', project.rootPath || project.pathHint)); }
                document.body.append(hoverCard); globalThis.WeftPopover.position(hoverCard, row, {side:'right'});
            }, 500);
        };
        more.addEventListener('pointerenter',closeHoverCard);
        row.addEventListener('pointerdown', closeHoverCard);
        row.addEventListener('pointerenter', event => { if (event.pointerType === 'mouse' && matchMedia('(hover: hover) and (pointer: fine)').matches) show(false); });
        row.addEventListener('pointerleave', closeHoverCard);
        row.addEventListener('focusin', event => {
            if (restoringSidebarFocus || event.target !== row.firstElementChild) return;
            const keyboardFocus = lastInputKeyboard || Boolean(event.target.matches?.(':focus-visible'));
            if (keyboardFocus && matchMedia('(hover: hover) and (pointer: fine)').matches) show(true);
        });
        row.addEventListener('focusout', event => { if (!row.contains(event.relatedTarget)) closeHoverCard(); });
        row.addEventListener('keydown', event => {
            if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) { event.preventDefault(); sessionMenu(session, row.firstElementChild); }
            if (event.key === 'Escape' && (hoverCard || hoverTimer)) { event.preventDefault(); closeHoverCard(); }
        });
        const main = row.children[0]; let longPress, pressed = false;
        main.addEventListener('pointerdown', event => { if (event.pointerType !== 'touch') return;
            pressed = false; longPress = setTimeout(() => { pressed = true; sessionMenu(session, main); }, 500); });
        for (const event of ['pointerup', 'pointercancel', 'pointermove']) main.addEventListener(event, () => clearTimeout(longPress));
        main.addEventListener('click', event => { if (pressed) { event.preventDefault(); event.stopImmediatePropagation(); pressed = false; } }, true);
    }
    const canManageProjectFolders = () => core.state.projectCanManage && !!globalThis.weftmateDesktop;
    function projectError(error) {
        return { PROJECT_REVISION_CHANGED: '项目已在其他设备更新，请关闭并重新打开设置。',
            SESSION_BUSY: '项目对话仍在运行，请结束后再修改项目。', PROJECT_UNSAFE_PATH: '文件夹不可用，请选择本机已有文件夹。' }[error?.code] || core.failureMessage(error);
    }
    function confirmRemoveProject(project, parent) {
        const dialog = ui.element('dialog', 'dialog confirm-dialog'); dialog.setAttribute('aria-label', '移除项目');
        const body = ui.element('div', 'dialog-body'); body.append(ui.element('h2', '', `移除「${project.name}」？`),
            ui.element('p', '', '只移除项目登记，不删除文件夹里的任何文件。对话保留，并从下一回合使用各自的独立工作目录。'));
        const notice = ui.element('p', 'form-error'); notice.setAttribute('role', 'alert');
        const footer = ui.element('div', 'dialog-footer');
        const cancel = ui.element('button', 'button secondary', '取消'); cancel.onclick = () => dialog.close();
        const remove = ui.element('button', 'button danger', '移除登记');
        remove.onclick = async () => { remove.disabled = true; try { await core.removeProject(project); dialog.close(); parent?.close(); }
            catch (error) { notice.textContent = projectError(error); remove.disabled = false; } };
        footer.append(cancel, remove); dialog.append(body, notice, footer); dialog.onclose = () => dialog.remove(); document.body.append(dialog); dialog.showModal(); cancel.focus();
    }
    function editProject(project = null) {
        if (!canManageProjectFolders()) return;
        const dialog = ui.element('dialog', 'dialog project-dialog'); dialog.setAttribute('aria-label', project ? '项目设置' : '新建项目');
        const form = ui.element('form'), body = ui.element('div', 'dialog-body'); body.append(ui.element('h2', '', project ? '项目设置' : '新建项目'));
        const field = (caption, control) => { const label = ui.element('label', 'project-field', caption); label.append(control); body.append(label); control.setAttribute('aria-label', caption); return control; };
        let folder;
        const name = ui.element('input'); name.value = project?.name || ''; name.required = true; name.maxLength = 80;
        if (!project) {
            body.append(ui.element('p', 'muted', '一个项目对应电脑上的一个文件夹。项目对话默认在这里读写文件和运行命令。'));
            folder = field('电脑上的文件夹', ui.element('input')); folder.required = true; folder.readOnly = true; folder.placeholder = '请用系统选择文件夹'; folder.autocomplete = 'off';
            const suggestName = () => { if (!name.value) name.value = folder.value.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''; };
            folder.addEventListener('change', suggestName);
            if (globalThis.weftmateDesktop?.pickProjectFolder) {
                const choose = ui.element('button', 'button secondary', '选择文件夹…'); choose.type = 'button';
                choose.onclick = async () => { try { const identity = core.state.identityGeneration, path = await globalThis.weftmateDesktop.pickProjectFolder(); if (path && identity === core.state.identityGeneration) { folder.value = path; suggestName(); const choice=await globalThis.weftmateDesktop.inspectProjectFolder(path);if(choice.warning){notice.textContent=choice.warning;permission.value='read-only';permission.dispatchEvent(new Event('weft:sync'));} } }
                    catch { notice.textContent = '无法打开系统选择框，请重试。'; } }; body.append(choose);
            }
        }
        field('项目名称', name);
        const instructions = field('项目说明', ui.element('textarea')); instructions.value = project?.instructions || ''; instructions.rows = 5; instructions.maxLength = 16000;
        instructions.placeholder = '给助手的固定说明，例如背景、编码规范或写作要求';
        const permission = field('文件权限', ui.element('select')); permission.append(new Option('只读', 'read-only'), new Option('可写', 'write')); permission.value = project?.permission || 'write';
        body.append(ui.element('p', 'field-help', '项目说明会自动带给助手。可写范围是这个文件夹；需要确认的操作仍会先问你。'));
        let projectRules={...(project?.permissionRules??{})};
        if(project){body.append(ui.element('h3','','操作权限'));const rules=ui.element('section');body.append(rules);globalThis.WeftPermissionRulesView(core,rules,{project,changed:value=>{projectRules=value;}});}
        const notice = ui.element('p', 'form-error'); notice.setAttribute('role', 'alert'); body.append(notice);
        const footer = ui.element('div', 'dialog-footer');
        const cancel = ui.element('button', 'button secondary', '取消'); cancel.type = 'button'; cancel.onclick = () => dialog.close();
        const save = ui.element('button', 'button primary', project ? '保存' : '创建项目'); save.type = 'submit';
        if (project) { const remove = ui.element('button', 'button danger', '移除项目'); remove.type = 'button'; remove.onclick = () => confirmRemoveProject(project, dialog); footer.append(remove); }
        footer.append(cancel, save); form.append(body, footer); dialog.append(form);
        const requestId = crypto.randomUUID();
        form.onsubmit = async event => { event.preventDefault(); save.disabled = true; notice.textContent = '';
            try { const fields={name:name.value.trim().normalize('NFC'),instructions:instructions.value,permission:permission.value};
                if(project)await core.saveProject(project,{...fields,permissionRules:projectRules});
                else await globalThis.weftmateDesktop.createFolderProject({...fields,requestId,rootPath:folder.value.trim()});
                await core.refreshSessionProjects();ui.renderSessions();dialog.close(); }
            catch (error) { notice.textContent = projectError(error); } finally { save.disabled = false; } };
        dialog.onclose = () => dialog.remove(); document.body.append(dialog); globalThis.WeftPopover.bindSettingsSelect(permission); dialog.showModal(); (folder || name).focus();
    }
    function bindWorkspaceInfo(trigger, read) {
        const show = (viaKeyboard = false) => {
            closeHoverCard();
            hoverOwner = trigger;
            hoverFromKeyboard = viaKeyboard;
            hoverTimer = setTimeout(async () => {
                hoverTimer = null;
                const value = read(); if (!value || !trigger.isConnected) { closeHoverCard(); return; }
                if (!viaKeyboard && typeof trigger.matches === 'function' && !trigger.matches(':hover')) { closeHoverCard(); return; }
                if (viaKeyboard && document.activeElement !== trigger) { closeHoverCard(); return; }
                const card = ui.element('div','session-hover-card'); card.id='workspace-info'; card.setAttribute('role','tooltip');
                card.append(ui.element('strong','',value.title));
                if(value.details)card.append(ui.element('p','',value.details));
                const path = ui.element('p','',value.project?.rootPath || value.project?.pathHint || ''); card.append(path);
                hoverCard=card;hoverTrigger=trigger;trigger.setAttribute('aria-describedby',card.id);document.body.append(card);WeftPopover.position(card,trigger,{side:'right'});
                if(value.project && canManageProjectFolders())try{const info=await globalThis.weftmateDesktop.projectFolderInfo(value.project.projectId);if(card.isConnected&&info){path.textContent=info.rootPath;WeftPopover.position(card,trigger,{side:'right'});}}catch{}
            },400);
        };
        trigger.addEventListener('pointerdown', closeHoverCard);
        trigger.addEventListener('pointerenter', event => { if (event.pointerType === 'mouse') show(false); });
        trigger.addEventListener('pointerleave', closeHoverCard);
        trigger.addEventListener('focus', () => {
            if (restoringSidebarFocus) return;
            if (lastInputKeyboard || trigger.matches?.(':focus-visible')) show(true);
        });
        trigger.addEventListener('blur', closeHoverCard);
        trigger.addEventListener('click', closeHoverCard);
        trigger.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();closeHoverCard();}});
    }
    function manageProjectConversations(project, all = false) {
        const dialog=ui.element('dialog','dialog project-dialog');dialog.setAttribute('aria-label','管理项目对话');
        const body=ui.element('div','dialog-body');body.append(ui.element('h2','',all?'归档项目里的对话':'批量管理'));
        const list=ui.element('div','project-batch-list'), selected=new Set();
        for(const session of core.projectConversations(project.projectId)){
            const label=ui.element('label'),check=ui.element('input');check.type='checkbox';check.checked=all;if(all)selected.add(session.sessionId);
            check.onchange=()=>{check.checked?selected.add(session.sessionId):selected.delete(session.sessionId);};label.append(check,ui.element('span','',session.title||'新对话'));list.append(label);
        }
        const notice=ui.element('p','form-error');notice.setAttribute('role','status');body.append(list,notice);
        const footer=ui.element('div','dialog-footer'),cancel=ui.element('button','button secondary','取消'),archive=ui.element('button','button primary','归档所选');
        cancel.onclick=()=>dialog.close();archive.onclick=async()=>{archive.disabled=true;const identity=core.accountToken();try{for(const id of [...selected]){if(!core.accountIdentityCurrent(identity))return;await core.archiveSession(id,true);selected.delete(id);list.querySelectorAll('input').forEach(input=>input.disabled=true);}dialog.close();ui.toast('所选对话已归档，可在设置里恢复。');}catch(error){notice.textContent=core.failureMessage(error);archive.disabled=false;}};
        footer.append(cancel,archive);dialog.append(body,footer);dialog.onclose=()=>dialog.remove();document.body.append(dialog);dialog.showModal();cancel.focus();
    }
    async function changeProjectFolder(project) {
        const identity=core.accountToken();
        try {
            const rootPath=await globalThis.weftmateDesktop.pickProjectFolder();if(!rootPath||!core.accountIdentityCurrent(identity))return;
            const info=await globalThis.weftmateDesktop.inspectProjectFolder(rootPath);if(!core.accountIdentityCurrent(identity))return;
            const dialog=ui.element('dialog','dialog confirm-dialog');dialog.setAttribute('aria-label','更改文件夹位置');
            const body=ui.element('div','dialog-body');body.append(ui.element('h2','','更改文件夹位置'),ui.element('p','',`此项目以后使用 ${rootPath}。现有文件不会移动或删除。`));
            if(info.warning)body.append(ui.element('p','',info.warning+' 本次改为只读。'));
            const notice=ui.element('p','form-error');body.append(notice);
            const footer=ui.element('div','dialog-footer'),cancel=ui.element('button','button secondary','取消'),save=ui.element('button','button primary','使用这个文件夹');
            cancel.onclick=()=>dialog.close();save.onclick=async()=>{if(!core.accountIdentityCurrent(identity))return;save.disabled=true;try{await globalThis.weftmateDesktop.relocateProjectFolder(project.projectId,{rootPath,expectedRevision:project.revision,...(info.warning?{permission:'read-only'}:{})});await core.refreshSessions();dialog.close();}catch(error){notice.textContent=projectError(error);save.disabled=false;}};
            footer.append(cancel,save);dialog.append(body,footer);dialog.onclose=()=>dialog.remove();document.body.append(dialog);dialog.showModal();cancel.focus();
        } catch(error) { ui.toast(projectError(error)); }
    }
    async function newProjectConversation(project, button) {
        button.disabled = true;
        try { const sessionId = await core.createProjectConversation(project, core.state.modelProfileId || core.state.models[0]?.id);
            await core.refreshSessions(); if (sessionId) await core.selectSession(sessionId); }
        catch (error) { ui.byId('sessions-status').textContent = projectError(error); }
        finally { button.disabled = false; }
    }
    function renderSidebarProjects(list, query, projects, phonesBySession) {
        let projectMatches = 0;
        for (const project of projects) {
            const sessions = core.projectConversations(project.projectId);
            if (query && !project.name.toLocaleLowerCase().includes(query) && !sessions.some(session => conversationTitle(session, phonesBySession.get(session.sessionId)).toLocaleLowerCase().includes(query))) continue;
            projectMatches++;
            const projectId = project.projectId;
            const latestProject = () => (core.state.projects || []).find(item => item.projectId === projectId) || project;
            const latestSessions = () => core.projectConversations(projectId);
            const isCollapsed = collapsedProjects.has(projectId) && !query;
            const row = ui.element('li', 'sidebar-project'); row.dataset.projectId = projectId;
            const title = ui.element('div', 'sidebar-project-heading');
            const toggle = ui.element('button', 'sidebar-project-toggle'); toggle.type = 'button'; toggle.title = project.name; toggle.setAttribute('aria-label', project.name); toggle.setAttribute('aria-expanded', String(!isCollapsed));
            const icon = ui.element('span', 'sidebar-project-icon'); icon.append(WeftIcons.create(isCollapsed ? 'folder' : 'folder-open', 16), WeftIcons.create('chevron', 16));
            toggle.append(icon, sidebarTitle(project.name));

            toggle.onclick = () => toggleSidebarFold(toggle, collapsedProjects, projectId);
            const add = ui.element('button', 'project-action'); add.type = 'button'; add.setAttribute('aria-label', `在项目 ${project.name} 新建对话`); add.append(WeftIcons.create('plus', 16)); add.disabled = !core.state.models.length; add.onclick = () => newProjectConversation(latestProject(), add); title.append(toggle);
            const statusSlot = ui.element('span', 'sidebar-fold-status');
            if (isCollapsed) { statusSlot.dataset.statusKey = `project:${projectId}`; appendStatus(statusSlot, core.sidebarStatus('projects', projectId, sessions)); }
            title.append(statusSlot, add);
            bindWorkspaceInfo(toggle, () => { const cur = latestProject(); return { title: cur.name, project: cur, details: core.computerName?.(cur.hostId || core.state.hostId) }; });
            const safe = action => async () => { try { await action(); } catch (error) { ui.toast(projectError(error)); } };
            const projectMenu = trigger => {
                const cur = latestProject(), curSessions = latestSessions();
                return WeftPopover.openMenu(trigger, [
                    {name:'重命名',icon:'edit',disabled:!canManageProjectFolders(),action:()=>editName('重命名项目',cur.name,name=>core.saveProject(cur,{name}))},
                    {name:core.projectPinned(projectId)?'取消置顶':'置顶',icon:'pin',action:safe(()=>core.pinProject(projectId,!core.projectPinned(projectId)))},
                    {name:'归档项目里的对话',icon:'archive',disabled:!curSessions.length,action:()=>manageProjectConversations(cur,true)},
                    {name:'批量管理',icon:'list',disabled:!curSessions.length,action:()=>manageProjectConversations(cur)},
                    {separator:true},
                    {name:'在文件资源管理器中显示',icon:'folder-open',disabled:!canManageProjectFolders(),action:safe(()=>globalThis.weftmateDesktop.showProjectFolder(projectId))},
                    {name:'复制工作目录',icon:'copy',disabled:!canManageProjectFolders(),action:safe(async()=>{const info=await globalThis.weftmateDesktop.projectFolderInfo(projectId);await navigator.clipboard.writeText(info.rootPath);ui.toast('已复制工作目录。');})},
                    {name:'更改文件夹位置',icon:'folder',disabled:!canManageProjectFolders(),action:()=>changeProjectFolder(cur)},
                    {name:'项目设置',icon:'settings',disabled:!canManageProjectFolders(),action:()=>editProject(cur)},
                    {separator:true},
                    {name:'移除',icon:'trash',danger:true,disabled:!canManageProjectFolders(),action:()=>confirmRemoveProject(cur)}
                ], {label:'项目操作'});
            };
            let projectPress, projectPressed = false;
            toggle.addEventListener('pointerdown', event => { if (event.pointerType === 'touch') { projectPressed = false; projectPress = setTimeout(() => { projectPressed = true; projectMenu(toggle); }, 500); } });
            for (const event of ['pointerup','pointercancel','pointermove']) toggle.addEventListener(event, () => clearTimeout(projectPress));
            toggle.addEventListener('click', event => { if (projectPressed) { event.preventDefault(); event.stopImmediatePropagation(); projectPressed = false; } }, true);
            toggle.oncontextmenu = event => { event.preventDefault(); projectMenu(toggle); };
            toggle.addEventListener('keydown', event => { if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) { event.preventDefault(); projectMenu(toggle); } });
            const settings = ui.element('button', 'project-action'); settings.type = 'button'; settings.setAttribute('aria-label', `项目菜单 ${project.name}`); settings.setAttribute('aria-haspopup', 'menu'); settings.append(WeftIcons.create('more', 16)); settings.onclick = () => projectMenu(settings); title.insertBefore(settings, add);
            row.append(title);
            const wrap = ui.element('div', 'project-conversations-wrap' + (isCollapsed ? ' is-collapsed' : ''));
            const children = ui.element('ul', 'project-conversations');
            children.inert = isCollapsed;
            if (!isCollapsed) {
                for (const session of query || core.projectExpanded(projectId) ? sessions : sessions.slice(0, 5)) {
                    if (query && !project.name.toLocaleLowerCase().includes(query) && !conversationTitle(session, phonesBySession.get(session.sessionId)).toLocaleLowerCase().includes(query)) continue;
                    children.append(conversationRow(session, true, phonesBySession.get(session.sessionId)));
                }
                if (!query && sessions.length > 5) {
                    const expanded = core.projectExpanded(projectId), item = ui.element('li');
                    const more = ui.element('button', 'project-expand', expanded ? '收起对话' : `展开显示（${sessions.length - 5}）`);
                    more.dataset.projectExpand = projectId;
                    more.type = 'button'; more.setAttribute('aria-label', `${more.textContent} ${project.name}`); more.setAttribute('aria-expanded', String(expanded));
                    more.onclick = () => { core.setProjectExpanded(projectId, !expanded); renderSessions(true);
                        [...ui.byId('session-list').querySelectorAll('.project-expand')].find(button => button.dataset.projectExpand === projectId)?.focus({preventScroll:true}); };
                    item.append(more); children.append(item);
                }
                if (!sessions.length) children.append(ui.element('li', 'project-empty', '暂无对话'));
            }
            wrap.append(children);
            row.append(wrap);
            list.append(row);
        }
        return projectMatches;
    }
    function dismissSessionMenu(menu) {
        WeftPopover.hide(menu);
        menu.remove();
    }
    function closeSubmenus(depth = 0) {
        while (submenus.length > depth) {
            const { menu, trigger } = submenus.pop();
            trigger.setAttribute('aria-expanded', 'false');
            dismissSessionMenu(menu);
        }
    }
    function closeMenu() {
        closeSubmenus();
        menuTrigger?.setAttribute('aria-expanded', 'false');
        menuTrigger = null;
        if (activeMenu) dismissSessionMenu(activeMenu);
        activeMenu = null;
    }
    function editName(title, initial, save) {
        const dialog = ui.element('dialog', 'dialog confirm-dialog'); dialog.setAttribute('aria-label', title);
        const form = ui.element('form', 'dialog-body'); form.append(ui.element('h2', '', title));
        const input = ui.element('input'); input.value = initial; input.required = true; input.maxLength = 256; input.setAttribute('aria-label', title);
        const error = ui.element('p', 'form-error'); error.setAttribute('role','alert');
        const submit = ui.element('button','button primary','保存'); submit.type = 'submit';
        const cancel = ui.element('button','button secondary','取消'); cancel.type = 'button'; cancel.onclick = () => dialog.close();
        form.append(input,error,submit,cancel); dialog.append(form);
        form.onsubmit = async event => { event.preventDefault(); submit.disabled = true; try { await save(input.value); dialog.close(); } catch(cause) { error.textContent = core.failureMessage(cause); } finally { submit.disabled = false; } };
        dialog.onclose = () => dialog.remove(); document.body.append(dialog); dialog.showModal(); input.focus(); input.select();
    }
    function manageGroups(){
        const dialog=ui.element('dialog','dialog confirm-dialog');dialog.setAttribute('aria-label','管理分组');const body=ui.element('div','dialog-body');body.append(ui.element('h2','','管理分组'));
        const notice=ui.element('p','form-error');notice.setAttribute('role','alert');
        for(const group of core.state.sessionGroups||[]){const row=ui.element('div','archived-session-row');row.append(ui.element('span','',group.name));
            const rename=ui.element('button','button secondary','重命名');rename.setAttribute('aria-label',`重命名分组 ${group.name}`);rename.onclick=()=>{dialog.close();editName('重命名分组',group.name,name=>core.sessionGroupAction('PATCH',group.id,name));};
            const remove=ui.element('button','button danger','删除');remove.setAttribute('aria-label',`删除分组 ${group.name}`);remove.onclick=async()=>{remove.disabled=true;try{await core.sessionGroupAction('DELETE',group.id);await core.refreshSessions();row.remove();}catch(error){notice.textContent=core.failureMessage(error);remove.disabled=false;}};row.append(rename,remove);body.append(row);
        }
        const close=ui.element('button','button secondary','关闭');close.onclick=()=>dialog.close();body.append(notice,close);dialog.append(body);dialog.onclose=()=>dialog.remove();document.body.append(dialog);dialog.showModal();
    }
    function renameInline(session) {
        const row = [...ui.byId('session-list').querySelectorAll('.session-row')].find(item => item.dataset.sessionId === session.sessionId);
        if (!row) return;
        const button = row.querySelector(':scope > button:not(.session-more)') || row.firstElementChild;
        if (!button || row.querySelector('.session-rename')) return;
        const initialTitle = session.title || '新对话';
        const input = ui.element('input','session-rename'); input.value = initialTitle; input.maxLength = 256; input.setAttribute('aria-label','重命名对话');
        button.hidden = true; row.prepend(input); input.focus(); input.select();
        let closed = false;
        const restore = (focusButton = false) => {
            if (closed) return;
            closed = true;
            input.remove();
            button.hidden = false;
            if (focusButton && button.isConnected) button.focus();
        };
        input.addEventListener('blur', () => { if (!input.disabled) restore(false); });
        input.onkeydown = async event => { if(event.isComposing || event.keyCode===229)return; if(event.key === 'Escape'){event.preventDefault();restore(true);return;}
            if(event.key === 'Enter'){event.preventDefault();const nextTitle=input.value.trim();if(!nextTitle||nextTitle===initialTitle.trim()){restore(true);return;}input.disabled = true;try{await core.updateSession(session.sessionId,{title:nextTitle});restore(true);if(core.state.selectedSessionId===session.sessionId)paintSelectedSession(session.sessionId);}catch(error){input.disabled=false;input.setCustomValidity(core.failureMessage(error));input.reportValidity();input.focus();}} };
        input.oninput = () => input.setCustomValidity('');
    }
    function sessionMenu(session, trigger, groupsOnly = false, point = null) {
        closeHoverCard();
        const parent = trigger.closest('[role=menu]');
        if (groupsOnly) closeSubmenus(submenus.findIndex(entry => entry.menu === parent) + 1);
        else closeMenu();
        const phone = core.phoneConversations().find(record => core.phoneBinding(record.id)?.sessionId === session.sessionId);
        const menu = ui.element('div', 'session-menu');
        if (groupsOnly) submenus.push({ menu, trigger });
        else { activeMenu = menu; menuTrigger = trigger; }
        trigger.setAttribute('aria-expanded', 'true');
        menu.setAttribute('role','menu'); menu.setAttribute('aria-label',groupsOnly === 'copy' ? '复制对话' : groupsOnly === 'memory' ? '记忆与保留' : groupsOnly === 'retention' ? '自动删除期限' : groupsOnly === 'project' ? '移至项目' : groupsOnly?'移至分组':'对话操作');
        const copyPlainText = async (value, okMessage) => {
            const text = String(value ?? '');
            try {
                await navigator.clipboard.writeText(text);
            } catch {
                const area = document.createElement('textarea');
                area.value = text;
                area.style.position = 'fixed';
                area.style.opacity = '0';
                document.body.append(area);
                area.select();
                document.execCommand('copy');
                area.remove();
            }
            ui.toast(okMessage);
        };
        const notice = ui.element('p','form-error'); notice.setAttribute('role','alert');
        const action = (label, run, options = {}) => {
            if(options.separator){const line=ui.element('div','session-menu-separator');line.setAttribute('role','separator');menu.append(line);}
            const button = ui.element('button', options.danger?'session-menu-item danger':'session-menu-item'); button.type='button';button.setAttribute('role',options.role || 'menuitem');
            button.append(ui.element('span','',label));
            if (options.checked !== undefined) { button.setAttribute('aria-checked', String(options.checked)); const icon=options.role==='menuitemradio'?ui.element('span','session-menu-radio'):globalThis.WeftIcons.create('allow',16);icon.setAttribute('aria-hidden','true'); icon.classList.add('session-menu-check');if(options.role!=='menuitemradio')icon.style.visibility=options.checked?'visible':'hidden';button.append(icon); }
            if(options.key)button.append(ui.element('span','session-menu-key',options.key));
            if(options.submenu){button.setAttribute('aria-haspopup','menu');button.setAttribute('aria-expanded','false');button.addEventListener('keydown',event=>{if(event.key==='ArrowRight'){event.preventDefault();button.click();}});button.addEventListener('mouseenter',()=>{if(button.getAttribute('aria-expanded')!=='true'&&!button.disabled)void run();});const icon=globalThis.WeftIcons.create('chevron',16);icon.classList.add('session-submenu-icon');button.append(icon);}
            else{button.addEventListener('mouseenter',()=>{const idx=submenus.findIndex(entry=>entry.menu===menu);closeSubmenus(idx+1);});}
            button.onclick=async()=>{button.disabled=true;try{await run();}catch(error){notice.textContent=core.sessionLifecycleMessage(error);menu.append(notice);}finally{button.disabled=false;}};
            menu.append(button); return button;
        };
        if(groupsOnly === 'copy') {
            action('复制对话为 Markdown', async () => {
                const exported = await core.accessApi(`/sessions/${encodeURIComponent(session.sessionId)}/export?format=markdown&includeSteps=1`);
                await copyPlainText(exported.markdown, `已复制对话为 Markdown（共 ${exported.totalMessages ?? 0} 条消息）`);
                closeMenu();
            });
            action('复制对话 ID', async () => {
                await copyPlainText(session.sessionId, `已复制对话 ID：${session.sessionId}`);
                closeMenu();
            });
        } else if(groupsOnly === 'retention') {
            for (const days of [1,7,30,null]) action(days===null?'不自动删除':`${days} 天后自动删除`,async()=>{await core.updateSession(session.sessionId,{autoDeleteDays:days});closeMenu();paintSelectedSession(core.state.selectedSessionId);},{role:'menuitemradio',checked:(session.autoDeleteDays ?? (session.autoDeleteDays === null ? null : 30)) === days});

        } else if(groupsOnly === 'project') {
            for (const project of core.state.projects.filter(project => !project.revoked)) action(project.name, async () => { await core.updateSession(session.sessionId, { projectId: project.projectId }); closeMenu(); await core.refreshSessions(); if (core.state.selectedSessionId === session.sessionId) paintSelectedSession(session.sessionId); },{role:'menuitemradio',checked:session.projectId===project.projectId});
            action('移出项目', async () => { await core.updateSession(session.sessionId, { projectId: null }); closeMenu(); await core.refreshSessions(); },{role:'menuitemradio',checked:!session.projectId});
        } else if(groupsOnly === 'memory') {
                const toggle = action('此对话不形成记忆', async () => { await core.updateSession(session.sessionId, {memoryMode: session.memoryMode === 'off' ? 'on' : 'off'}); closeMenu(); paintSelectedSession(core.state.selectedSessionId); ui.toast('从下一回合生效。之前形成的记忆保留，可去记忆页遗忘。'); });
                toggle.setAttribute('role', 'menuitemcheckbox'); toggle.setAttribute('aria-checked', String(session.memoryMode === 'off'));
                const toggleCheck=WeftIcons.create('allow',16);toggleCheck.classList.add('session-menu-check');toggleCheck.style.visibility=session.memoryMode==='off'?'visible':'hidden';toggle.append(toggleCheck);
                const recall = action('使用已有记忆', async () => { await core.updateSession(session.sessionId, {recallEnabled: session.recallEnabled === false}); closeMenu(); });
                recall.setAttribute('role', 'menuitemcheckbox'); recall.setAttribute('aria-checked', String(session.recallEnabled !== false));
                const recallCheck=WeftIcons.create('allow',16);recallCheck.classList.add('session-menu-check');recallCheck.style.visibility=session.recallEnabled!==false?'visible':'hidden';recall.append(recallCheck);
                if (session.memoryMode === 'off') { const retention=action(`自动删除：${session.autoDeleteDays === null ? '不自动删除' : (session.autoDeleteDays ?? 30)+' 天'}`,()=>sessionMenu(session,retention,'retention'),{submenu:true}); }
        } else if(groupsOnly){
            for(const group of core.state.sessionGroups || []) action(group.name,async()=>{await core.updateSession(session.sessionId,{groupId:group.id});closeMenu();},{role:'menuitemradio',checked:session.groupId===group.id});
            action('新建分组…',()=>{closeMenu();editName('新建分组','',async name=>{const result=await core.sessionGroupAction('POST',null,name);if(result)await core.updateSession(session.sessionId,{groupId:result.group.id});});},{separator:true});
            action('移出分组',async()=>{await core.updateSession(session.sessionId,{groupId:null});closeMenu();},{role:'menuitemradio',checked:!session.groupId});
            action('管理分组',()=>{closeMenu();manageGroups();});
        }else if(phone){
            action('打开手机原话',()=>{closeMenu();core.selectPhoneConversation(phone.id);});
            action(session.pinned?'取消置顶':'置顶',async()=>{await core.updateSession(session.sessionId,{pinned:!session.pinned});closeMenu();},{role:'menuitemcheckbox',checked:!!session.pinned,key:'P'});
            const copySub=action('复制',()=>sessionMenu(session,copySub,'copy'),{submenu:true,separator:true});
            const project=action('移至项目',()=>sessionMenu(session,project,'project'),{submenu:true});
            const group=action('移至分区',()=>sessionMenu(session,group,true),{submenu:true});
        }else if(session.kind === 'main' && core.supportsWorkModes?.()){
            action('打开对话',()=>{closeMenu();return core.selectSession(session.sessionId);});
            action(session.unread?'标记为已读':'标记为未读',async()=>{
                await core.accessApi(`/chats/${encodeURIComponent(session.chatId)}/metadata`,{method:'PATCH',protectedWrite:true,
                    body:{requestId:crypto.randomUUID(),expectedRevision:session.revision,unread:!session.unread}});
                closeMenu();await core.refreshSessions();
            });
            const copySub=action('复制',()=>sessionMenu(session,copySub,'copy'),{submenu:true,separator:true});
        }else{
            const runs={copy:()=>sessionMenu(session,menu.querySelector('[data-copy-menu]'),'copy'),project:()=>sessionMenu(session,menu.querySelector('[data-project-menu]'),'project'),pin:async()=>{await core.updateSession(session.sessionId,{pinned:!session.pinned});closeMenu();},unread:async()=>{manualUnreadSession=!session.unread?session.sessionId:null;await core.updateSession(session.sessionId,{unread:!session.unread});closeMenu();},
                rename:()=>{closeMenu();renameInline(session);},fork:async()=>{const child=await core.forkSession(session.sessionId);closeMenu();if(!child)return;await core.refreshSessions();await core.selectSession(child.sessionId);},
                group:()=>sessionMenu(session,menu.querySelector('[data-group-menu]'),true),archive:async()=>{if(session.archived)await core.archiveSession(session.sessionId,false);else await archiveWithUndo(session);closeMenu();},delete:()=>{closeMenu();confirmDelete(session);}};
            const buttons = new Map();
            for(const item of globalThis.WeftUiCore.sessionMenuItems(session)){
                if (item.id === 'fork') {
                    const copyBtn = action('复制', runs.copy, { submenu: true, separator: true });
                    copyBtn.dataset.copyMenu = '';
                    buttons.set('copy', copyBtn);
                }
                const button = action(item.id==='group'?'移至分区':item.label,runs[item.id],{...item,...(['pin','unread'].includes(item.id)?{role:'menuitemcheckbox',checked:!!session[item.id==='pin'?'pinned':'unread']}:{})});
                if (item.id === 'project') button.dataset.projectMenu = '';
                if (item.id === 'group') button.dataset.groupMenu = '';
                buttons.set(item.id,button);
            }
            if (session.kind === 'main') action('这次别记：开临时对话', () => { closeMenu(); core.startNewConversation(false, true); });
            else { const memory = action('记忆与保留', () => sessionMenu(session, memory, 'memory'), { submenu:true, separator:true }); }

            menu.onkeydown = event => {
                if(event.ctrlKey || event.altKey || event.metaKey)return;
                const id=globalThis.WeftUiCore.sessionMenuKey(event.key);if(id){event.preventDefault();buttons.get(id)?.click();}
            };
        }
        menu.addEventListener('keydown', event=>{
            const buttons=[...menu.querySelectorAll('[role=menuitem], [role=menuitemcheckbox], [role=menuitemradio]')];let index=buttons.indexOf(document.activeElement);
            if(event.key==='Escape'||groupsOnly&&event.key==='ArrowLeft'){
                event.preventDefault();event.stopPropagation();
                if(groupsOnly)closeSubmenus(Math.max(0, submenus.findIndex(entry=>entry.menu===menu)));
                else closeMenu();
                trigger.focus({preventScroll:true});
            }
            else if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){event.preventDefault();index=event.key==='Home'?0:event.key==='End'?buttons.length-1:(index+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length;buttons[index]?.focus();}
        });
        document.body.append(menu);
        const anchor = point ? {isConnected:trigger.isConnected,getBoundingClientRect:()=>({left:point.x,right:point.x,top:point.y,bottom:point.y})} : trigger;
        globalThis.WeftPopover.position(menu,anchor,{side:groupsOnly||point?'right':'bottom'});
        menu.querySelector('button')?.focus({preventScroll:true});
    }
    document.addEventListener('pointerdown',event=>{if(activeMenu&&!activeMenu.contains(event.target)&&!submenus.some(({menu})=>menu.contains(event.target)))closeMenu();});
    function confirmDelete(session) {
        const dialog = ui.element('dialog', 'dialog confirm-dialog'); dialog.setAttribute('aria-label', '删除对话');
        const body = ui.element('div', 'dialog-body'); body.append(ui.element('h2', '', '删除对话？'),
            ui.element('p', '', session.projectId ? '这会永久删除对话与执行记录，项目文件夹里的文件不会删除。运行中的对话会先停止。' : '这会永久删除对话、工作目录与经验，无法恢复。运行中的对话会先停止。'));
        const label = ui.element('label'); const forget = ui.element('input'); forget.type = 'checkbox';
        label.append(forget, document.createTextNode('同时忘掉从这段对话形成的记忆')); body.append(label);
        const summary = ui.element('p'); summary.setAttribute('role', 'status'); body.append(summary);
        let preview = null, previewGeneration = 0;
        const error = ui.element('p', 'form-error'); error.setAttribute('role', 'alert'); body.append(error);
        const footer = ui.element('div', 'dialog-footer');
        const cancel = ui.element('button', 'button secondary', '取消'); cancel.type = 'button'; cancel.addEventListener('click', () => dialog.close());
        const remove = ui.element('button', 'button danger', '永久删除'); remove.type = 'button';
        forget.addEventListener('change', async () => {
            const generation = ++previewGeneration; preview = null;
            summary.textContent = ''; error.textContent = '';
            remove.disabled = forget.checked;
            if (!forget.checked) return;
            summary.textContent = '正在读取遗忘范围…';
            try {
                const result = await core.previewSessionForget(session.sessionId);
                if (generation !== previewGeneration || !dialog.open) return;
                preview = result; summary.textContent = `将一起忘掉 ${result.itemCount} 项记忆，清除 ${result.evidenceCount} 条来源。其他对话不受影响。`;
                remove.disabled = false;
            } catch (cause) {
                if (generation !== previewGeneration || !dialog.open) return;
                summary.textContent = ''; error.textContent = '无法读取遗忘范围，请取消勾选或重新打开确认框。';
            }
        });
        remove.addEventListener('click', async () => {
            remove.disabled = true; error.textContent = '';
            if (forget.checked && !preview) return;
            const scope = summary.textContent;
            if (forget.checked) summary.textContent = '正在删除…';
            try { await core.deleteSession(session.sessionId, forget.checked, { worldRevision: preview?.worldRevision }); dialog.close(); }
            catch (cause) { summary.textContent = scope; error.textContent = core.sessionLifecycleMessage(cause); }
            finally { remove.disabled = forget.checked && !preview; }
        });
        footer.append(cancel, remove); dialog.append(body, footer); dialog.addEventListener('close', () => dialog.remove());
        document.body.append(dialog); dialog.showModal(); cancel.focus();
    }
    function paintSelectedSession(sessionId) {
        const transcriptEl = ui.byId('transcript');
        const historyLoading = transcriptEl?.getAttribute('aria-busy') === 'true' ||
            Boolean(core.state.sessionSelecting) ||
            Boolean(core.state.logicalHistoryLoading) ||
            Boolean(core.state.historyInFlight?.initial && core.state.historyInFlight.generation === core.state.historyGeneration);
        const hasMessages = core.state.historyEvents?.size > 0 || core.state.chatWindow?.events?.size > 0 || core.optimisticMessages?.().length > 0 ||
            [...(transcriptEl?.children || [])].some(row => !row.classList.contains('chat-spacer') && !row.classList.contains('wm-skeleton'));
        ui.byId('chat-intro').hidden = core.state.activeChatSource === 'phone' || historyLoading || hasMessages ||
            Boolean(ui.byId('chat-scroll')?.classList.contains('needs-model-empty'));
        ui.byId('desktop-action').hidden = true;
        const selected = core.state.sessions.find((item) => item.sessionId === sessionId);
        ui.byId('assistant-title').title = selected?.title || '新对话';
        ui.byId('assistant-title').textContent = selected?.title || (core.state.newConversation && core.currentConversationMode?.() === 'work' ? '新建工作' : '新对话');
        const temporary = selected?.memoryMode === 'off' || !selected && core.state.newConversationTemporary;
        let memoryNotice = ui.byId('temporary-chat-notice');
        if (!memoryNotice) { memoryNotice = ui.element('p', 'muted temporary-chat-notice'); memoryNotice.id = 'temporary-chat-notice'; memoryNotice.setAttribute('role', 'status'); ui.byId('assistant-title').parentElement.append(memoryNotice); }
        memoryNotice.textContent = temporary ? `临时对话 · 不会形成记忆，${selected?.autoDeleteDays === null ? '不自动删除' : (selected?.expiresAt ? Math.max(0, Math.ceil((Date.parse(selected.expiresAt) - Date.now()) / 86400000)) : selected?.autoDeleteDays ?? 30) + ' 天后自动删除'}` : '';
        memoryNotice.hidden = !temporary;
        let hint = ui.byId('temporary-composer-hint');
        if (!hint) { hint = ui.element('p', 'muted temporary-composer-hint'); hint.id = 'temporary-composer-hint'; ui.byId('message-form').prepend(hint); }
        hint.textContent = temporary ? '这次聊的内容不会形成记忆，也不会出现在其他对话。' : '';
        hint.hidden = !temporary;
        let notice = ui.byId('project-conversation-notice');
        if (!notice) { notice = ui.element('p', 'project-conversation-notice'); notice.id = 'project-conversation-notice'; notice.setAttribute('role', 'status'); ui.byId('transcript').before(notice); }
        notice.textContent = selected?.projectNotice || (selected?.projectName ? `项目：${selected.projectName}` : ''); notice.hidden = !notice.textContent;
    }
    function visibleConversation() {
        const pane=ui.byId('conversation-pane'), scroll=ui.byId('chat-scroll');
        const selected=core.state.sessions.find(row=>row.sessionId===core.state.selectedSessionId);
        if(manualUnreadSession && (manualUnreadSession!==selected?.sessionId||selected?.running))manualUnreadSession=null;
        if(manualUnreadSession===selected?.sessionId)return false;
        if(document.visibilityState!=='visible'||!core.foreground()||core.state.currentView!=='assistant'||pane.hidden||!pane.getClientRects().length) return false;
        if(scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight>48||core.state.chatWindow?.hasNewer) return false;
        return true;
    }
    function acknowledgeVisibleConversation() {
        if(visibleConversation())void core.markVisibleSessionRead?.(visibleConversation);
    }
    document.addEventListener('visibilitychange',acknowledgeVisibleConversation);
    window.addEventListener('focus',acknowledgeVisibleConversation);
    const foldCleanups = new WeakMap();
    const canAnimateFold = () => typeof globalThis.getComputedStyle === 'function' &&
        !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches &&
        !document.documentElement?.hasAttribute?.('data-reduced-motion');
    function directChildWithClass(parent, cls) {
        for (const child of parent.children || []) if (child.classList?.contains(cls)) return child;
        return null;
    }
    function toggleSidebarFold(trigger, collapsed, id) {
        if (collapsed.has(id)) collapsed.delete(id);
        else collapsed.add(id);
        renderSessions(true);
    }
    function rowKeyOf(row, index) {
        if (row.dataset.sectionId) return `section:${row.dataset.sectionId}`;
        if (row.dataset.sectionBody) return `section-body:${row.dataset.sectionBody}`;
        if (row.dataset.groupId) return `group:${row.dataset.groupId}`;
        if (row.dataset.groupBody) return `group-body:${row.dataset.groupBody}`;
        if (row.dataset.phoneId) return `phone:${row.dataset.phoneId}`;
        if (row.dataset.sessionId) return `session:${row.dataset.sessionId}`;
        if (row.dataset.projectId) return `project:${row.dataset.projectId}`;
        return `other:${index}`;
    }
    function rowSignatureOf(row) {
        const session = row.dataset.sessionId ? core.state.sessions.find(item => item.sessionId === row.dataset.sessionId) : null;
        const project = row.dataset.projectId ? core.state.projects?.find(item => item.projectId === row.dataset.projectId) : null;
        const phone = row.dataset.phoneId ? core.phoneConversations().find(item => item.id === row.dataset.phoneId) : null;
        return JSON.stringify([core.state.ownerId, core.state.identityGeneration, row.innerHTML, session, phone, project, project ? core.projectConversations(project.projectId) : null]);
    }
    function patchStatusSlot(oldContainer, newContainer) {
        const oldSlot = directChildWithClass(oldContainer, 'sidebar-fold-status');
        const newSlot = directChildWithClass(newContainer, 'sidebar-fold-status');
        if (oldSlot && newSlot && oldSlot.innerHTML !== newSlot.innerHTML) {
            oldSlot.replaceChildren(...newSlot.childNodes);
        }
    }
    function syncFoldBody(oldWrap, newWrap, animate) {
        const wasCollapsed = oldWrap.classList.contains('is-collapsed');
        const nowCollapsed = newWrap.classList.contains('is-collapsed');
        const oldInner = oldWrap.firstElementChild, newInner = newWrap.firstElementChild;
        if (!oldInner || !newInner) return;
        const pendingCleanup = foldCleanups.get(oldWrap);
        if (pendingCleanup) { clearTimeout(pendingCleanup); foldCleanups.delete(oldWrap); }
        oldInner.inert = nowCollapsed;
        if (nowCollapsed) {
            if (animate && !wasCollapsed && oldInner.children.length && canAnimateFold()) {
                oldWrap.classList.add('is-collapsed');
                const timer = setTimeout(() => {
                    foldCleanups.delete(oldWrap);
                    if (oldWrap.isConnected && oldWrap.classList.contains('is-collapsed')) oldInner.replaceChildren();
                }, 240);
                foldCleanups.set(oldWrap, timer);
            } else {
                oldWrap.classList.add('is-collapsed');
                oldInner.replaceChildren();
            }
            return;
        }
        reconcileList(oldInner, [...newInner.children], animate);
        if (animate && wasCollapsed && canAnimateFold()) {
            oldWrap.classList.add('is-collapsed');
            void oldWrap.offsetHeight;
            oldWrap.classList.remove('is-collapsed');
        } else {
            oldWrap.classList.remove('is-collapsed');
        }
    }
    function reconcileList(container, nextItems, animate = false) {
        const previousRows = new Map([...container.children].map(row => [sidebarRows.get(row)?.key, row]));
        const resolved = nextItems.map((row, index) => {
            const key = rowKeyOf(row, index);
            const old = previousRows.get(key);
            // Reuse collapsible section/group/project headings and fold wrappers IN PLACE so
            // hover, focus, text rendering, chevron rotation, and CSS Grid fold transitions never flicker!
            if (old && row.dataset.sectionId && old.querySelectorAll('.project-action').length === row.querySelectorAll('.project-action').length) {
                const oldToggle = directChildWithClass(old, 'sidebar-section-toggle');
                const newToggle = directChildWithClass(row, 'sidebar-section-toggle');
                if (oldToggle && newToggle) oldToggle.setAttribute('aria-expanded', newToggle.getAttribute('aria-expanded'));
                patchStatusSlot(old, row);
                sidebarRows.set(old, { key, signature: 'section-live' });
                return old;
            }
            if (old && (row.dataset.sectionBody || row.dataset.groupBody)) {
                syncFoldBody(old, row, animate);
                sidebarRows.set(old, { key, signature: 'body-live' });
                return old;
            }
            if (old && row.dataset.groupId) {
                const oldToggle = directChildWithClass(old, 'session-group-toggle');
                const newToggle = directChildWithClass(row, 'session-group-toggle');
                if (oldToggle && newToggle && oldToggle.textContent === newToggle.textContent) {
                    oldToggle.setAttribute('aria-expanded', newToggle.getAttribute('aria-expanded'));
                    patchStatusSlot(old, row);
                    sidebarRows.set(old, { key, signature: 'group-live' });
                    return old;
                }
            }
            if (old && row.dataset.projectId) {
                const oldHead = directChildWithClass(old, 'sidebar-project-heading');
                const newHead = directChildWithClass(row, 'sidebar-project-heading');
                const oldToggle = oldHead && directChildWithClass(oldHead, 'sidebar-project-toggle');
                const newToggle = newHead && directChildWithClass(newHead, 'sidebar-project-toggle');
                if (oldHead && newHead && oldToggle && newToggle) {
                    oldToggle.setAttribute('aria-expanded', newToggle.getAttribute('aria-expanded'));
                    oldToggle.title = newToggle.title;
                    oldToggle.setAttribute('aria-label', newToggle.getAttribute('aria-label'));
                    const oldText = oldToggle.querySelector('.sidebar-title-text');
                    const newText = newToggle.querySelector('.sidebar-title-text');
                    if (oldText && newText && oldText.textContent !== newText.textContent) oldText.textContent = newText.textContent;
                    const oldIcon = directChildWithClass(oldToggle, 'sidebar-project-icon');
                    const newIcon = directChildWithClass(newToggle, 'sidebar-project-icon');
                    const oldSvg = oldIcon?.firstElementChild;
                    const newSvg = newIcon?.firstElementChild;
                    if (oldSvg && newSvg && oldSvg.innerHTML !== newSvg.innerHTML) oldSvg.innerHTML = newSvg.innerHTML;
                    const oldActions = [...oldHead.children].filter(el => el.classList?.contains('project-action'));
                    const newActions = [...newHead.children].filter(el => el.classList?.contains('project-action'));
                    if (oldActions.length && newActions.length) oldActions[oldActions.length - 1].disabled = newActions[newActions.length - 1].disabled;
                    patchStatusSlot(oldHead, newHead);
                    const oldWrap = directChildWithClass(old, 'project-conversations-wrap');
                    const newWrap = directChildWithClass(row, 'project-conversations-wrap');
                    if (oldWrap && newWrap) syncFoldBody(oldWrap, newWrap, animate);
                    sidebarRows.set(old, { key, signature: 'project-live' });
                    return old;
                }
            }
            const signature = rowSignatureOf(row);
            if (old && sidebarRows.get(old)?.signature === signature) return old;
            sidebarRows.set(row, { key, signature });
            return row;
        });
        const prevTops = new Map();
        const reducedMotion = matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        if (!reducedMotion && container.isConnected) {
            for (const existingRow of container.children) {
                const rid = existingRow.dataset?.sessionId || existingRow.dataset?.phoneId;
                if (rid) prevTops.set(rid, existingRow.getBoundingClientRect().top);
            }
        }
        const retained = new Set(resolved);
        for (const row of [...container.children]) if (!retained.has(row)) row.remove();
        resolved.forEach((row, index) => {
            if (container.children[index] !== row) container.insertBefore(row, container.children[index] || null);
        });
        if (prevTops.size && !reducedMotion && container.isConnected) {
            for (const row of resolved) {
                const rid = row.dataset?.sessionId || row.dataset?.phoneId;
                if (!rid || !prevTops.has(rid)) continue;
                const delta = prevTops.get(rid) - row.getBoundingClientRect().top;
                if (Math.abs(delta) > 1 && Math.abs(delta) < 600 && row.animate) {
                    row.animate(
                        [{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }],
                        { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
                    );
                }
            }
        }
    }
    function renderSessions(animateFold = false) {
        acknowledgeVisibleConversation();
        archivedRedraw?.();
        const phoneRecords = core.phoneConversations();
        const bindings = phoneRecords.map(record => [record.id, core.phoneBinding(record.id)]);
        const phonesBySession = new Map(phoneRecords.map((record, index) => [bindings[index][1]?.sessionId, record]).filter(([sessionId]) => sessionId));
        const signature = JSON.stringify([core.state.ownerId, core.state.identityGeneration, core.state.selectedSessionId,
            core.state.activeChatSource, core.state.selectedPhoneConversationId, core.state.models.length,
            core.state.selectedSessionId ? core.conversationRunning?.(core.state.selectedSessionId) === true : false,
            core.state.projectCanManage, core.state.projectsError, core.state.sessions, core.state.projects,
            core.state.sessionGroups, core.state.sessionListNextCursor, core.state.sessionListCursor, core.state.sessionStatusSummary, phoneRecords, bindings, core.state.sessionListQuery, core.sidebarConversationMode?.(),
            [...collapsedGroups], [...collapsedProjects], [...collapsedSections], recentFilter, expandedProjectList, (core.state.projects || []).map(p => core.projectPinned(p.projectId)), (core.state.projects || []).map(p => core.projectExpanded(p.projectId))]);
        // Live updates often repaint the same sidebar. Keep its hovered / focused
        // rows mounted so the half-second detail timer and keyboard path survive.
        if (signature === sidebarSignature && ui.byId('session-list').children.length) return;
        sidebarSignature = signature;
        const focused = document.activeElement, focusRow = focused?.closest?.('.session-row');
        const focusId = focusRow?.dataset.sessionId;
        const focusMore = focused?.className?.split(' ').includes('session-more');
        const liveList = ui.byId('session-list');
        const list = ui.element('ul');
        const allSessions = core.sessionList(), sessionIds = new Set(allSessions.map(session => session.sessionId));
        // A known execution session owns the section; its phone record owns the
        // title and reading action. Only records without a listed session stand alone.
        const phone = (collapsedSections.has('recent') || recentFilter === 'work' ? [] : phoneRecords)
            .filter(record => !sessionIds.has(core.phoneBinding(record.id)?.sessionId));

        ui.byId('sessions-status').textContent = '';
        const query = (core.state.sessionListQuery || '').normalize('NFKC').trim().toLocaleLowerCase();
        let matches = 0;
        const heading = (id, label, rows) => {
            const isCollapsed = collapsedSections.has(id) && !query;
            const row = ui.element('li', 'sidebar-section-heading'); row.dataset.sectionId = id;
            const toggle = ui.element('button', 'sidebar-section-toggle', label); toggle.type = 'button'; toggle.setAttribute('aria-expanded', String(!isCollapsed));
            toggle.append(WeftIcons.create('chevron', 14));
            toggle.onclick = () => toggleSidebarFold(toggle, collapsedSections, id);
            row.append(toggle);
            const statusSlot = ui.element('span', 'sidebar-fold-status');
            if (isCollapsed) { statusSlot.dataset.statusKey = `section:${id}`; appendStatus(statusSlot, WeftUiCore.aggregateSessionStatus(rows)); }
            row.append(statusSlot);
            if (id === 'recent') {
                const filter = ui.element('button', 'project-action'); filter.type = 'button'; filter.setAttribute('aria-label', '筛选最近对话'); filter.setAttribute('aria-haspopup', 'menu'); filter.append(WeftIcons.create('more', 16));
                filter.onclick = () => WeftPopover.openMenu(filter, [['all', '全部'], ['chat', '对话'], ['work', '工作']].map(([value, name]) => ({ name, checked: recentFilter === value, action: () => { if (recentFilter !== value) { recentFilter = value; renderSessions(); } } })), { label: '最近对话类型' }); row.append(filter);
            }
            if ((id === 'projects' && canManageProjectFolders()) || id === 'recent') {
                const add = ui.element('button', 'project-action'); add.type = 'button';
                add.setAttribute('aria-label', id === 'projects' ? '新建项目' : '新建独立对话'); add.append(WeftIcons.create(id === 'projects' ? 'plus' : 'compose', 16));
                add.onclick = () => id === 'projects' ? editProject() : core.startNewConversation().catch(error => ui.toast(core.failureMessage(error)));
                row.append(add);
            }
            list.append(row);
        };
        const sectionBody = (id) => {
            const isCollapsed = collapsedSections.has(id) && !query;
            const wrap = ui.element('li', 'sidebar-section-body' + (isCollapsed ? ' is-collapsed' : ''));
            wrap.dataset.sectionBody = id;
            const inner = ui.element('ul', 'sidebar-section-items');
            inner.inert = isCollapsed;
            wrap.append(inner);
            list.append(wrap);
            return inner;
        };
        const projects = (core.state.projects || []).filter(project => !project.revoked);
        const pinnedProjects = projects.filter(project => core.projectPinned(project.projectId));
        const otherProjects = projects.filter(project => !core.projectPinned(project.projectId));
        const pinnedSessions = allSessions.filter(session => session.pinned && !session.projectId);
        let projectMatches = 0;
        if (pinnedProjects.length || pinnedSessions.length) {
            heading('pinned', '置顶', [...pinnedSessions, ...pinnedProjects.map(project => core.sidebarStatus('projects', project.projectId, core.projectConversations(project.projectId)))]);
            const pinnedInner = sectionBody('pinned');
            if (!collapsedSections.has('pinned') || query) {
                projectMatches += renderSidebarProjects(pinnedInner, query, pinnedProjects, phonesBySession);
                for (const session of WeftUiCore.sortSessions(pinnedSessions)) {
                    if (!core.sessionIdPattern.test(session.sessionId) || query && !conversationTitle(session, phonesBySession.get(session.sessionId)).normalize('NFKC').toLocaleLowerCase().includes(query)) continue;
                    pinnedInner.append(conversationRow(session, false, phonesBySession.get(session.sessionId))); matches++;
                }
            }
        }
        heading('projects', '项目', otherProjects.map(project => core.sidebarStatus('projects', project.projectId, core.projectConversations(project.projectId))));
        const projectsInner = sectionBody('projects');
        if (!collapsedSections.has('projects') || query) {
            projectMatches += renderSidebarProjects(projectsInner, query, query || expandedProjectList ? otherProjects : otherProjects.slice(0, 5), phonesBySession);
            if (!projects.length) projectsInner.append(ui.element('li', 'project-empty', core.state.projectsError || (core.state.projectCanManage ? '添加一个文件夹，开始工作。' : '在电脑上添加项目后，可在这里开始工作。')));
            if (!query && otherProjects.length > 5) {
                const row = ui.element('li'), more = ui.element('button', 'project-expand', expandedProjectList ? '收起项目' : `展开显示（${otherProjects.length - 5}）`);
                more.type = 'button'; more.dataset.expandProjects = ''; more.setAttribute('aria-expanded', String(expandedProjectList));
                more.onclick = () => { expandedProjectList = !expandedProjectList; renderSessions(true); ui.byId('session-list').querySelector('[data-expand-projects]')?.focus({preventScroll:true}); };
                row.append(more); projectsInner.append(row);
            }
        }
        heading('recent', '最近', allSessions.filter(row => !row.projectId && !row.pinned));
        const recentInner = sectionBody('recent');
        const sessions = collapsedSections.has('recent') && !query ? [] : allSessions.filter(session => !session.projectId && !session.pinned && (recentFilter === 'all' || core.conversationMode?.(session) === recentFilter));
        let currentGroup = null, currentGroupTarget = recentInner, currentGroupCollapsed = false;
        for (const session of globalThis.WeftUiCore.sortSessions(sessions).sort(globalThis.WeftUiCore.compareSessionGroups)) {
            if (!core.sessionIdPattern.test(session.sessionId))
                continue;
            const title = conversationTitle(session, phonesBySession.get(session.sessionId));
            if (query && !title.normalize('NFKC').toLocaleLowerCase().includes(query))
                continue;
            const group = (core.state.sessionGroups || []).find(item => item.id === session.groupId)?.name || '未分组';
            const groupId = session.groupId || 'ungrouped';
            if (groupId !== currentGroup) {
                currentGroup = groupId;
                currentGroupCollapsed = collapsedGroups.has(groupId) && !query;
                if (groupId !== 'ungrouped') {
                    const gHead = ui.element('li', 'session-group'); gHead.dataset.groupId = groupId;
                    const gToggle = ui.element('button', 'session-group-toggle', group); gToggle.type = 'button'; gToggle.setAttribute('aria-expanded', String(!currentGroupCollapsed));
                    gToggle.onclick = () => toggleSidebarFold(gToggle, collapsedGroups, groupId);
                    gHead.append(gToggle);
                    const gStatus = ui.element('span', 'sidebar-fold-status');
                    if (currentGroupCollapsed) { gStatus.dataset.statusKey = `group:${groupId}`; appendStatus(gStatus, core.sidebarStatus('groups', groupId, sessions.filter(row => (row.pinned ? 'pinned' : row.groupId || 'ungrouped') === groupId))); }
                    gHead.append(gStatus);
                    if (!['pinned', 'ungrouped'].includes(groupId)) {
                        const manage = ui.element('button', 'session-group-manage'); manage.type = 'button'; manage.setAttribute('aria-label', `管理分组 ${group}`); manage.append(globalThis.WeftIcons.create('more', 16));
                        manage.onclick = () => { editName('重命名分组', group, name => core.sessionGroupAction('PATCH', groupId, name)); };
                        const remove = ui.element('button', 'session-group-manage'); remove.type = 'button'; remove.setAttribute('aria-label', `删除分组 ${group}`); remove.append(globalThis.WeftIcons.create('trash', 16)); remove.onclick = () => { void core.sessionGroupAction('DELETE', groupId).then(() => core.refreshSessions()).catch(error => { ui.byId('sessions-status').textContent = core.failureMessage(error); }); }; gHead.append(manage, remove);
                    }
                    recentInner.append(gHead);
                    const gBody = ui.element('li', 'session-group-body' + (currentGroupCollapsed ? ' is-collapsed' : ''));
                    gBody.dataset.groupBody = groupId;
                    const gList = ui.element('ul', 'sidebar-section-items');
                    gList.inert = currentGroupCollapsed;
                    gBody.append(gList);
                    recentInner.append(gBody);
                    currentGroupTarget = gList;
                } else {
                    currentGroupTarget = recentInner;
                }
            }
            matches++;
            if (currentGroupCollapsed) continue;
            currentGroupTarget.append(conversationRow(session, false, phonesBySession.get(session.sessionId)));
        }
        for (const record of phone) {
            if (query && !core.phoneDisplayTitle(record).normalize('NFKC').toLocaleLowerCase().includes(query))
                continue;
            matches++;
            recentInner.append(unlistedPhoneRow(record));
        }
        if ((!collapsedSections.has('recent') || query) && (core.state.sessionListNextCursor || core.state.sessionListCursor)) {
            const row = ui.element('li'), more = ui.element('button', '', core.state.sessionListNextCursor ? '更早的对话' : '最近对话');
            more.type = 'button'; more.onclick = () => core.pageSessions(!!core.state.sessionListNextCursor).catch(error => ui.byId('sessions-status').textContent = core.failureMessage(error)); row.append(more); recentInner.append(row);
        }
        // Reconcile mounted tree in place so headings, hover, focus, and fold transitions stay rock-solid.
        reconcileList(liveList, [...list.children], animateFold === true);
        requestAnimationFrame(measureTitles);
        if (hoverTrigger && !hoverTrigger.isConnected) closeHoverCard();
        if (hoverOwner && !hoverOwner.isConnected) closeHoverCard();
        if (focusId) {
            const replacement = [...liveList.querySelectorAll('.session-row')].find(row => row.dataset.sessionId === focusId);
            restoringSidebarFocus = true;
            try {
                (focusMore ? replacement?.querySelector('.session-more') : replacement?.children[0])?.focus({preventScroll:true});
            } finally {
                restoringSidebarFocus = false;
            }
        }
        ui.byId('sessions-status').textContent = matches || projectMatches ? '' : query ? '没有找到会话。' : allSessions.length || core.state.projects?.length || core.phoneConversations().length ? '' : '还没有对话，点新建开始。';
        if (animateFold !== true && matches <= 20) globalThis.WeftMotion?.changed(liveList, JSON.stringify([query, sessions.map(row => row.sessionId)]), 'base');
        else globalThis.WeftMotion?.cancel(liveList);
    }
    function mountSessions() {
        globalThis.WeftPopover.bindTooltips();
        new ResizeObserver(measureTitles).observe(ui.byId('session-list'));
        ui.byId('session-list').addEventListener('focusin', measureTitles);
        ui.byId('session-list').addEventListener('pointerover', measureTitles);
        ui.byId('session-list').addEventListener('scroll', closeHoverCard, { passive: true });
        ui.byId('session-rail')?.addEventListener('pointerleave', () => { if (!hoverFromKeyboard) closeHoverCard(); });
        document.addEventListener('keydown', event => {
            if (['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) lastInputKeyboard = true;
        }, true);
        document.addEventListener('pointerdown', () => { lastInputKeyboard = false; closeHoverCard(); }, true);
        document.addEventListener('pointermove', event => {
            if (event.pointerType === 'mouse') lastInputKeyboard = false;
            if ((hoverCard || hoverTimer) && hoverOwner && !hoverOwner.contains(event.target)) closeHoverCard();
        }, { passive: true });
        window.addEventListener('blur', closeHoverCard);
        ui.byId('chat-scroll').addEventListener('scroll',acknowledgeVisibleConversation,{passive:true});

        ui.byId('load-older').addEventListener('click', () => { void core.loadOlderHistory(); });
        const create=ui.byId('new-session'),temporary=ui.byId('new-temporary-session'),group=ui.element('div','rail-new-group');create.before(group);group.append(create);
        const toggle=ui.element('button','rail-new-dropdown');toggle.type='button';toggle.setAttribute('aria-label','选择新对话类型');toggle.setAttribute('aria-haspopup','menu');toggle.setAttribute('aria-expanded','false');toggle.append(WeftIcons.create('chevron',16));group.append(toggle);
        const menu=ui.element('div','session-menu rail-new-menu');menu.setAttribute('role','menu');menu.setAttribute('aria-label','新对话类型');menu.hidden=true;
        create.replaceChildren(WeftIcons.create('compose',16),ui.element('span','rail-new-label','新对话'),ui.element('kbd','','Ctrl N'));
        const normal=ui.element('button','session-menu-item','新建对话');normal.type='button';normal.setAttribute('role','menuitem');normal.prepend(WeftIcons.create('compose',16));temporary.className='session-menu-item';temporary.setAttribute('role','menuitem');temporary.prepend(WeftIcons.create('clock',16));
        const work=ui.element('button','session-menu-item','新建工作');work.type='button';work.setAttribute('role','menuitem');work.prepend(WeftIcons.create('folder',16));work.onclick=()=>{close();core.startNewWork();};menu.append(normal,work,temporary);group.append(menu);
        const close=()=>{WeftPopover.hide(menu);toggle.setAttribute('aria-expanded','false')};normal.onclick=()=>{close();ui.closeRail();core.startNewConversation()};temporary.addEventListener('click',close);
        // New starts in one clear place, regardless of the current history filter.
        create.addEventListener('click',event=>{if(!core.supportsWorkModes?.())return;event.stopImmediatePropagation();close();ui.closeRail();void core.startNewConversation().catch(error=>ui.toast(core.failureMessage(error)));},true);
        toggle.onclick=()=>{menu.hidden=!menu.hidden;toggle.setAttribute('aria-expanded',String(!menu.hidden));if(!menu.hidden){WeftPopover.position(menu,toggle,{side:'bottom'});normal.focus()}};
        menu.onkeydown=event=>{if(event.key==='Escape'){event.stopPropagation();close();toggle.focus()}if(['ArrowUp','ArrowDown'].includes(event.key)){event.preventDefault();const items=[normal,work,temporary],at=items.indexOf(document.activeElement);items[(at+(event.key==='ArrowDown'?1:-1)+items.length)%items.length].focus()}};
        document.addEventListener('pointerdown',event=>{if(!group.contains(event.target))close()});
    }
    function showSettingsArchived(target) {
        const searchBox=ui.element('div','settings-search-box archived-search-box');
        const search=ui.element('input','settings-search');search.type='search';search.setAttribute('aria-label','搜索已归档对话');search.placeholder='搜索已归档对话';
        searchBox.append(WeftIcons.create('search',16),search);
        const list=ui.element('div','archived-session-list'),notice=ui.element('p','muted archived-empty');notice.setAttribute('role','status');target.replaceChildren(searchBox,list,notice);
        const draw=()=>{list.replaceChildren();for(const session of core.sessionList(true).filter(item=>(item.title||'').toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase()))){
            const row=ui.element('div','archived-session-row');row.append(ui.element('span','',session.title||'新对话'));
            const restore=ui.element('button','button secondary','恢复');restore.type='button';restore.onclick=async()=>{restore.disabled=true;try{await core.archiveSession(session.sessionId,false);draw();}catch(error){notice.textContent=core.failureMessage(error);restore.disabled=false;}};
            const remove=ui.element('button','button danger','删除');remove.type='button';remove.onclick=()=>confirmDelete(session);row.append(restore,remove);list.append(row);}
            notice.textContent=list.children.length?'':'没有已归档对话。';};search.oninput=draw;
        void core.refreshSessions().then(draw).catch(error=>{notice.textContent=core.failureMessage(error);});
        archivedRedraw=draw;
    }
    let archivedRedraw;
    return { bindWorkspaceInfo, appendSessionStatus: appendStatus, canManageProjectFolders, editProject, paintSelectedSession, renderSessions, mountSessions, showSettingsArchived };
};
