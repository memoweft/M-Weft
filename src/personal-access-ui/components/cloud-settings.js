/* Account/device presentation; all requests and credential handling live in ui-core. */
globalThis.WeftUiComponents.factories.cloudSettings = (core, ui) => {
    let directoryTimer, tab = 'account', editingId = null, editingGeneration = -1, directoryGeneration = 0, localGeneration = 0;
    let syncDirectory=[],directorySnapshot='',syncNotice='';
    let closePulled;
    async function openPulledChat(chatId) {
        const generation=core.state.identityGeneration;
        const {showBody}=await import('../ui-core/body-view.mjs');
        if(generation!==core.state.identityGeneration)return;
        closePulled?.();closePulled=await showBody(core,ui,chatId);
    }
    core.openPulledChat=openPulledChat;
    const closeBodyView=()=>{closePulled?.();closePulled=null;};
    const button = (label, action, style = 'secondary') => { const node = ui.element('button', `button ${style}`, label); node.type = 'button'; node.addEventListener('click', action); return node; };
    function error(error) { if(error.code==='CANCELLED')return;ui.byId('cloud-settings-status').textContent = core.cloudError(error); }
    async function act(action) { try { ui.byId('cloud-settings-status').textContent = ''; await action(); return true; } catch (failure) { error(failure); return false; } }
    let chatTicket = 0, chatIdentity, chatSection;
    function resetChats() {
        chatTicket++;
        const section = chatSection;
        if (!section) return;
        section.open = false;
        section.querySelector('ul').replaceChildren();
        section.querySelector('p').textContent = '';
        section.querySelector('button').disabled = false;
    }
    async function readChats(section) {
        const ticket = ++chatTicket, generation = core.state.identityGeneration, sub = core.state.cloudAuth.sub;
        const visible = () => ticket === chatTicket && section.open && !section.hidden && tab === 'devices' &&
            generation === core.state.identityGeneration && sub === core.state.cloudAuth.sub && core.state.cloudAuth.mode === 'authenticated';
        const list = section.querySelector('ul'), status = section.querySelector('p'), refresh = section.querySelector('button');
        let cached = false;
        refresh.disabled = true;
        status.textContent = '正在读取对话目录…';
        try {
            const result = await core.syncChatDirectory(cache => {
                cached = true;
                const rows = cache.rows.filter(row => !row.deleted).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
                list.replaceChildren(...rows.map(row => {
                    const item = ui.element('li','device-item');
                    item.append(button(row.title || '未命名对话',()=>void openPulledChat(row.id),'quiet'),
                        ui.element('p','device-meta',cache.label+' · '+deviceTime(row.updatedAt)));
                    return item;
                }));
                status.textContent = '已读取本机目录，正在核对改动…';
            },visible);
            if (visible()) status.textContent = result.partial ? '部分标题暂时取不到，已保留上次目录。' :
                list.childElementCount ? '对话目录已同步。' : '这台电脑还没有可共享的对话。';
        } catch (failure) {
            if (!visible()) return;
            if ([401,403].includes(failure.status) || ['DEVICE_NOT_TRUSTED','UNAUTHORIZED'].includes(failure.code)) {
                list.replaceChildren(); status.textContent = '设备授权已失效，请重新登录并核对入组状态。';
            } else if (failure.code === 'DIRECTORY_KEY_REQUIRED') status.textContent = '扫描持钥电脑的入组码后可查看目录。';
            else status.textContent = cached ? '暂未同步，显示上次保存的目录。' : '未能读取目录，请稍后刷新。';
        } finally { if (visible()) refresh.disabled = false; }
    }
    function mountCloudSettings() {
        if (!globalThis.location?.origin) return;
        const account = ui.byId('account-view');
        const panel = ui.element('section', 'card group cloud-settings'); panel.id = 'cloud-settings'; panel.hidden = true;
        panel.innerHTML = '<nav class="actions" aria-label="设置分类"><button class="button secondary" type="button" id="cloud-account-tab">账户</button><button class="button secondary" type="button" id="cloud-devices-tab">设备</button></nav><p id="cloud-settings-status" class="form-error" role="status"></p><section id="cloud-account-panel" aria-label="账户"><h2>账户</h2><p class="account-row"><span>邮箱</span><strong id="cloud-email"></strong></p><p id="cloud-login-needed" class="muted"></p><div id="cloud-local-accounts" hidden></div><div class="actions" id="cloud-login-actions"></div><div class="actions" id="cloud-account-actions"></div><div id="cloud-account-flow"></div></section><section id="cloud-devices-panel" aria-label="设备" hidden><div class="group-heading"><h2>设备</h2><button class="button secondary" type="button" id="cloud-directory-refresh">刷新设备</button></div><p id="cloud-directory-status" class="muted" role="status"></p><div class="actions" id="cloud-directory-login"></div><ul id="cloud-directory" class="device-list" aria-live="polite"></ul></section>';
        const refresh = panel.querySelector('#cloud-directory-refresh'); refresh.className='icon-button'; refresh.replaceChildren(WeftIcons.create('sync',18)); refresh.setAttribute('aria-label','刷新设备'); refresh.title='刷新设备';
        const addDevice = button('添加设备', () => void ui.cloudUi.openPairing()); addDevice.id = 'cloud-pairing-open'; addDevice.hidden = true;
        panel.querySelector('#cloud-devices-panel .group-heading').append(addDevice);
        const chats = ui.element('details','group'); chats.id = 'cloud-chat-directory'; chats.hidden = true;
        const refreshChats = button('刷新对话目录',() => void readChats(chats));
        const chatStatus = ui.element('p','muted'); chatStatus.setAttribute('role','status');
        chats.append(ui.element('summary','','对话目录'),refreshChats,chatStatus,ui.element('ul','device-list'));
        chats.addEventListener('toggle',() => { if (chats.open) void readChats(chats); else resetChats(); });
        panel.querySelector('#cloud-devices-panel').append(chats);
        chatSection = chats;
        account.prepend(panel);
        const signedIn = globalThis.WeftControls.tag('已登录'); signedIn.id = 'cloud-login-state';
        panel.querySelector('#cloud-account-panel > h2').textContent='远程访问';
        const emailValue = ui.element('div', 'cloud-account-identity-value'), email = ui.byId('cloud-email');
        email.before(emailValue); emailValue.append(email, signedIn);
        ui.paintPendingDevices = () => { paintCloudPending(); const badge = ui.byId('pending-device-badge'); if (badge) badge.hidden = true; };
        ui.byId('cloud-account-tab').addEventListener('click', () => select('account'));
        ui.byId('cloud-devices-tab').addEventListener('click', () => { select('devices'); void refreshDirectory(); });
        ui.byId('cloud-directory-refresh').addEventListener('click', () => void refreshDirectory());
        const deviceActions=ui.element('div','actions devices-toolbar-actions');ui.byId('cloud-directory-refresh').before(deviceActions);deviceActions.append(addDevice,ui.byId('cloud-directory-refresh'));
        const devicesHeading = panel.querySelector('#cloud-devices-panel > .group-heading');
        if (devicesHeading && !devicesHeading.querySelector('.devices-toolbar-copy')) {
            const copy = ui.element('span', 'devices-toolbar-copy', '已登录设备');
            devicesHeading.prepend(copy);
        }
        const enroll = button('创建账号钥匙', () => void act(async () => {
            const identity = core.state.identityGeneration;
            const { dataAccount } = await core.accessApi('/cloud/binding');
            if (!dataAccount || identity !== core.state.identityGeneration) throw {code:'CLOUD_NOT_BOUND'};
            if (dataAccount.keyId) return ui.cloudUi.openPairing(dataAccount.keyId);
            confirmAction('在这台电脑创建账号钥匙', '只在建立数据组的第一台电脑上创建。已有持钥设备时，请扫描那台设备的入组码。', async () => {
                if (identity !== core.state.identityGeneration) throw {code:'PAIRING_STOPPED'};
                const {keyId} = await core.accessApi('/cloud/account-key/create', {method:'POST',protectedWrite:true,
                    body:{issuer:dataAccount.issuer,sub:dataAccount.sub}});
                if (identity !== core.state.identityGeneration) return;
                enroll.textContent='扫码加入数据组';
                await ui.cloudUi.openPairing(keyId);
            }, '创建并显示入组码');
        }));
        enroll.id='cloud-key-enroll';enroll.hidden=true;deviceActions.prepend(enroll);
        const passwordKey=button('启用密码解锁与云端副本',()=>{ui.openSettings('account');select('account');accountFlow('dataPassword');});
        passwordKey.id='cloud-password-key';passwordKey.hidden=true;deviceActions.append(passwordKey);
        const actions = ui.byId('cloud-account-actions');
        actions.append(button('换绑邮箱', () => accountFlow('email')), button('修改密码', () => accountFlow('password')),
            button('退出登录', () => void act(core.cloudLogout)), button('退出所有其他设备', () => confirmAction('退出所有其他设备', '其他设备将退出登录，当前设备继续可用。', async () => { await core.cloudLogoutOthers(); await refreshDirectory(); })),
            button('注销账号', () => ui.openSettings('data'), 'danger'));
        ui.byId('cloud-login-actions').append(button('登录以使用远程访问', () => core.startCloudJourney(), 'primary'));
        ui.byId('cloud-directory-login').append(button('登录以使用远程访问', () => core.startCloudJourney(), 'primary'));
        if (!ui.settingsCategory) {
            const original = core.openAccount;
            core.openAccount = () => { original(); paintCloudSettings(); };
        }
        ui.byId('rail-devices').addEventListener('click', () => { ui.openSettings('devices'); });
        const banner = ui.element('div', 'cloud-access-banner'); banner.id = 'cloud-access-banner'; banner.hidden = true;
        ui.byId('connection-banner').before(banner);
        directoryTimer = setInterval(() => { if (document.visibilityState === 'visible' && core.foreground() && core.state.currentView === 'account' && tab === 'devices' && (core.state.cloudAuth.mode === 'authenticated' || core.cloudAuthView().localSession)) void refreshDirectory(false); }, core.polling.settings);
    }
    function select(value) {
        tab = value; ui.byId('cloud-account-panel').hidden = tab !== 'account'; ui.byId('cloud-devices-panel').hidden = tab !== 'devices';
        ui.byId('cloud-account-tab').setAttribute('aria-pressed', String(tab === 'account')); ui.byId('cloud-devices-tab').setAttribute('aria-pressed', String(tab === 'devices'));
        const auth = core.state.cloudAuth;
        const identity = JSON.stringify([core.state.identityGeneration,auth.sub,auth.mode]);
        if (identity !== chatIdentity || tab !== 'devices') resetChats();
        chatIdentity = identity;
        if (chatSection) chatSection.hidden = auth.mode !== 'authenticated' || !!auth.localDesktop;
        if (tab !== 'devices') stopPairing();
    }
    async function paintLocalAccounts() {
        const container = ui.byId('cloud-local-accounts'), view = core.cloudAuthView();
        container.hidden = !view.localDesktop || !view.localSession; if (container.hidden) return;
        const generation = ++localGeneration, identity = core.state.identityGeneration;
        try {
            const value = await core.localAccounts();
            if (generation !== localGeneration || identity !== core.state.identityGeneration) return;
            container.replaceChildren();
            if (value.accounts.length < 2) return;
            const select = ui.element('select'); select.id = 'cloud-local-account-select'; select.setAttribute('aria-label', '切换本机账户');
            for (const account of value.accounts) { const option = ui.element('option', '', WeftUiCore.accountLabel(account)); option.value = account.ownerId; select.append(option); }
            select.value = value.selectedOwnerId;
            const label = ui.element('label', '', '本机账户'); label.append(select); container.append(label, ui.element('p', 'field-help', '在这台电脑上切换账户，继续使用各自的对话和设置。'));
            select.addEventListener('change', () => { select.disabled = true; void act(async () => { await core.switchLocalAccount(select.value); ui.toast('已切换本机账户。'); }).finally(() => { select.disabled = false; }); });
            globalThis.WeftSettingsControls?.select(select);
        } catch (failure) { if (generation === localGeneration) error(failure); }
    }
    function paintCloudSettings() {
        const category = ui.settingsCategory?.();
        if (ui.settingsCategory && category !== 'account' && category !== 'devices') return;
        if (!ui.byId('cloud-settings')) return;
        const active = core.state.cloudAuth.mode === 'authenticated', view = core.cloudAuthView();
        const pairingOwner = core.state.ownerId, pairingIdentity = core.state.identityGeneration;
        const pairingCurrent = () => pairingIdentity === core.state.identityGeneration && pairingOwner === core.state.ownerId;
        void core.accessApi('/cloud/binding').then(binding => {
            if (!pairingCurrent()) return;
            ui.byId('cloud-pairing-open').hidden = !binding.canManage || binding.status !== 'active';
            const enroll=ui.byId('cloud-key-enroll');
            const passwordKey=ui.byId('cloud-password-key');
            passwordKey.hidden=!active||!binding.passwordVault||!binding.dataAccount?.keyId;
            passwordKey.textContent=binding.replicaEnabled?'更新密码与云端副本':'启用密码解锁与云端副本';
            enroll.hidden=!binding.dataAccount;
            enroll.disabled=binding.dataAccount?.unavailable === true;
            enroll.textContent=enroll.disabled ? '本机钥匙存储不可用' : binding.dataAccount?.keyId ? '扫码加入数据组' : '创建账号钥匙';
        }).catch(() => {
            if (!pairingCurrent()) return;
            ui.byId('cloud-pairing-open').hidden=true;
            ui.byId('cloud-key-enroll').hidden=true;
        });
        ui.byId('cloud-account-panel').dataset.signedIn = String(active);
        ui.byId('cloud-login-state').hidden = !active;
        const accountNameEl = ui.byId('account-name');
        const accountSubEl = ui.byId('account-identity-subtitle');
        if (accountNameEl) {
            const display = core.profileName?.() || (active ? core.state.cloudAuth.email : '') || '我的账户';
            accountNameEl.textContent = display;
        }
        if (accountSubEl) {
            accountSubEl.textContent = active
                ? `${core.state.cloudAuth.email} · 已登录远程访问`
                : '本机账户 · 对话和记忆保存在这台电脑';
        }
        ui.byId('cloud-settings').hidden = false;
        ui.byId('cloud-account-actions').hidden = !active;
        ui.byId('cloud-login-actions').hidden = active;
        ui.byId('cloud-login-needed').hidden = active;
        ui.byId('cloud-login-needed').textContent = view.error || '只在这台电脑上用；登录后可远程访问。';
        ui.byId('cloud-email').textContent = active ? core.state.cloudAuth.email : '尚未登录';
        ui.byId('cloud-directory-login').hidden = active;
        ui.byId('account-heading').closest('section').hidden = false;
        ui.byId('devices-heading').closest('section').hidden = true;
        ui.byId('cloud-account').hidden = true;
        if (view.localDesktop) { ui.byId('password-open').hidden = true; ui.byId('logout-button').hidden = true; }
        ui.byId('pending-devices').hidden = true;
        if (!active && !view.localSession) { ui.byId('cloud-directory').replaceChildren(); ui.byId('cloud-directory-status').textContent = '登录后可查看已登录设备，并让不认识的设备下线。'; }
        if (!category || category === 'account') void paintLocalAccounts();
        select(tab);
        if ((!category || category === 'devices') && (active || view.localSession)) void refreshDirectory();
    }
    async function refreshDirectory(showError = true) {
        if (ui.settingsCategory && ui.settingsCategory() !== 'devices') return;
        if (core.state.cloudAuth.mode !== 'authenticated' && !core.cloudAuthView().localSession) return;
        const generation = core.state.identityGeneration, request = ++directoryGeneration;
        const current = () => generation === core.state.identityGeneration && request === directoryGeneration &&
            (!ui.settingsCategory || ui.settingsCategory() === 'devices');
        const status = ui.byId('cloud-directory-status'), list = ui.byId('cloud-directory'); list.setAttribute('aria-busy', 'true');
        if (!list.children.length) { status.textContent = ''; list.append(WeftControls.skeleton({tag:'li'})); }
        try {
            const [directoryResult,syncResult]=await Promise.allSettled([core.state.cloudAuth.mode === 'authenticated' ? core.cloudDirectory() : core.localDeviceDirectory(),core.readDeviceSync()]);
            if(!current())return;
            if(directoryResult.status==='rejected')throw directoryResult.reason;
            syncDirectory=syncResult.status==='fulfilled'?syncResult.value.devices:[];
            syncNotice=syncResult.status==='rejected'?'原话与记忆状态暂时无法读取，点刷新重试。':'';
            list.setAttribute('aria-busy','false');renderDirectory(directoryResult.value);
        }
        catch (failure) { if (current()) { list.setAttribute('aria-busy', 'false'); for (const row of list.querySelectorAll('.library-skeleton-row')) row.remove(); status.textContent = '设备暂时无法读取。请点刷新重试。'; if (showError) error(failure); } }
    }
    function deviceTime(value) { return core.cloudDeviceTime(value); }
    function logoutDevice(device) {
        const computer=device.hostId&&core.hasMultipleComputers?.();
        confirmAction(computer?'移除这台电脑':'让设备下线', computer?`“${device.name}”会退出这个账号，本机的对话、文件和记忆保留。等它上线的事项会取消；正在执行的事留在本机。`:`“${device.name}”将立即退出登录。再次使用时需要重新登录。`, async () => {
            if (core.state.cloudAuth.mode !== 'authenticated') await core.logoutLocalDevice(device.id);
            else if(device.hostId&&core.state.cloudAuth.multiHostSupported)await core.cloudRemoveComputer(device.hostId);
            else { await core.cloudRemove(device.id); if (device.isCurrent) await core.cloudLogout(); }
            await refreshDirectory();
            ui.toast('设备已下线。');
        });
    }
    function renameDevice(device) {
        editingId = device.id; editingGeneration = core.state.identityGeneration;
        const dialog = ui.element('dialog', 'dialog confirm-dialog cloud-device-dialog'); dialog.setAttribute('aria-label', '修改设备名称');
        const form = ui.element('form'), head = ui.element('div', 'dialog-head'), body = ui.element('div', 'dialog-body'), footer = ui.element('div', 'dialog-footer');
        head.append(ui.element('h2', '', '修改设备名称'));
        const label = ui.element('label', '', '设备名称'), input = ui.element('input'); input.value = device.name; input.maxLength = 128; input.required = true; label.append(input); body.append(label);
        const feedback = ui.element('p', 'form-error'); feedback.setAttribute('role', 'alert'); body.append(feedback);
        const save = ui.element('button', 'button primary', '保存名称'); save.type = 'submit'; footer.append(button('取消', () => dialog.close()), save);
        form.append(head, body, footer); dialog.append(form);
        form.addEventListener('submit', async event => { event.preventDefault(); if (editingGeneration !== core.state.identityGeneration) { dialog.close(); return; } const identity = editingGeneration; save.disabled = true; try {
            if(core.state.cloudAuth.mode!=='authenticated')await core.renameDevice(device.id,input.value);
            else if(device.hostId&&core.state.cloudAuth.multiHostSupported)await core.cloudRenameComputer(device.hostId,input.value);
            else await core.cloudRename(device.id,input.value);
            if(identity!==core.state.identityGeneration){dialog.close();return;}editingId=null;await refreshDirectory();dialog.close();ui.toast('设备名称已保存。');
        } catch (failure) { feedback.textContent = core.cloudError(failure); } finally { save.disabled = false; } });
        dialog.addEventListener('close', () => { editingId = null; dialog.remove(); }); document.body.append(dialog); dialog.showModal(); input.focus();
    }
    function showDevice(device) {
        const identity = core.state.identityGeneration;
        const dialog = ui.element('dialog', 'dialog confirm-dialog cloud-device-dialog'); dialog.setAttribute('aria-label', '设备详情');
        const head = ui.element('div', 'dialog-head'), body = ui.element('div', 'dialog-body'), footer = ui.element('div', 'dialog-footer');
        head.append(ui.element('h2', '', device.name));
        body.append(ui.element('p', 'muted', device.isCurrent ? '这是你正在使用的设备。' : '如果不认识这台设备，可以让它立即下线。'),
            ui.element('p', 'device-meta', `首次登录 ${deviceTime(device.firstUsedAt || device.firstLoginAt || device.createdAt || device.confirmedAt || device.enrolledAt)}`),
            ui.element('p', 'device-meta', `最近使用 ${deviceTime(device.lastUsedAt || device.lastSeenAt)}`));
        footer.append(button('关闭', () => dialog.close()));
        if (!device.hostOnly) footer.append(button('让设备下线', () => { dialog.close(); if (identity === core.state.identityGeneration) logoutDevice(device); }, 'danger'));
        dialog.append(head, body, footer); dialog.addEventListener('close', () => dialog.remove()); document.body.append(dialog); dialog.showModal();
    }
    function renderDirectory({ devices = [], hosts = [] }) {
        if (editingId && editingGeneration === core.state.identityGeneration) return;
        editingId = null;
        const identity=core.state.identityGeneration,list=ui.byId('cloud-directory');
        const noComputer=core.state.cloudAuth.mode==='authenticated'&&!hosts.length?'这个账号还没有连上电脑。在电脑上用同一个账号登录后，这里会出现。':'';
        ui.byId('cloud-directory-status').textContent=[noComputer,syncNotice].filter(Boolean).join(' ');
        const snapshot=JSON.stringify([identity,devices,hosts,syncDirectory]);if(snapshot===directorySnapshot&&list.children.length)return;
        directorySnapshot=snapshot;list.replaceChildren();
        const currentHost = hosts.find(host => host.isCurrent), currentDevice = devices.find(device => device.isCurrent), linked = new Set();
        const rows = devices.map(device => {
            const matches = hosts.filter(host => host.name === device.name);
            const host = hosts.length>1&&core.state.cloudAuth.multiHostSupported ? hosts.find(host=>host.hostId===device.hostId) : device === currentDevice ? currentHost : ['windows', 'macos'].includes(device.type) && matches.length === 1 ? matches[0] : null;
            if (host) linked.add(host.hostId);
            const sync=syncDirectory.find(row=>row.deviceId===device.id||row.cloudDeviceId===device.id)?.sync;
            return host ? { ...device, name:host.displayName||host.name, hostId: host.hostId, type: 'computer', online: host.online } : {...device,sync,...(sync&&!device.isCurrent?{type:['ios','android'].includes(device.type)?device.type:'phone'}:{})};
        });
        const dedupeDeviceName = raw => {
            const parts = String(raw || '').split(/\s*·\s*/).map(s => s.trim()).filter(Boolean);
            const unique = [];
            for (const part of parts) if (!unique.length || unique[unique.length - 1].toLowerCase() !== part.toLowerCase()) unique.push(part);
            return unique.join(' · ') || String(raw || '未命名设备');
        };
        for (const device of [...rows.filter(device => !device.revoked), ...hosts.filter(host => !linked.has(host.hostId)).map(host => ({ ...host, name:host.displayName||host.name,hostOnly: true }))]) {
            const displayName = dedupeDeviceName(device.name);
            const isComputer = Boolean(device.hostId || device.type === 'computer' || ['windows', 'macos'].includes(device.type));
            const isPhone = ['android', 'ios', 'phone'].includes(device.type);
            const deviceKind = isComputer ? 'computer' : isPhone ? 'phone' : device.type === 'watch' ? 'watch' : 'web';
            const row = ui.element('li', 'device-item cloud-device-row'); row.setAttribute('role', 'group'); row.setAttribute('aria-label', displayName);
            const mainRow = ui.element('div', 'cloud-device-main');
            const summary = ui.element('button', 'cloud-device-summary'); summary.type = 'button'; summary.setAttribute('aria-label', `查看 ${displayName}`);
            const iconBadge = ui.element('span', 'device-icon-badge'); iconBadge.dataset.kind = deviceKind; iconBadge.setAttribute('aria-hidden', 'true');
            iconBadge.append(globalThis.WeftIcons.create(isComputer ? 'desktop' : isPhone ? 'phone' : device.type === 'watch' ? 'watch' : 'web', 20));
            const content = ui.element('div', 'device-content'), title = ui.element('div', 'device-title'); title.append(ui.element('strong', '', displayName));
            if (device.isCurrent) title.append(ui.element('span', 'badge', '这台设备'));
            if (device.hostId) {
                const statusPill = ui.element('span', `device-status-pill${device.online ? ' is-online' : ''}`, device.online ? '在线' : '离线');
                title.append(statusPill);
            }
            content.append(title, ui.element('p', 'device-meta', `首次登录 ${deviceTime(device.firstUsedAt || device.firstLoginAt || device.createdAt || device.confirmedAt || device.enrolledAt)} · 最近使用 ${deviceTime(device.lastUsedAt || device.lastSeenAt)}`));
            summary.append(iconBadge, content); summary.addEventListener('click', () => showDevice({ ...device, name: displayName }));
            const actions = ui.element('div', 'actions cloud-device-actions');
            if (device.type === 'computer' && !device.isCurrent) actions.append(button('连接', () => void act(async () => {
                const result = await core.cloudConnect(device.hostId);
                if (result.status !== 'online') { ui.byId('cloud-settings-status').textContent = '这台电脑离线，请稍后重试。'; return; }
                if (result.pairingRequired) { ui.byId('cloud-settings-status').textContent = '这台电脑需要更新，请更新后重新连接。'; return; }
                if(core.canUseComputerChannel?.())await core.selectExecutionComputer(device.hostId);
                else await core.cloudConnectTrusted(result);
                await core.enterAssistant();
            })));
            if (!device.hostOnly || device.hostId&&core.state.cloudAuth.multiHostSupported) {
                const more = ui.element('button', 'icon-button'); more.type = 'button'; more.setAttribute('aria-label', `${displayName}的更多操作`); more.setAttribute('aria-haspopup', 'menu'); more.append(globalThis.WeftIcons.create('more', 18));
                more.addEventListener('click', () => globalThis.WeftPopover.menu(more, [
                    { name: '修改名称', icon: 'edit', action: () => { if (identity === core.state.identityGeneration) renameDevice({ ...device, name: displayName }); } },
                    { name: device.hostId&&core.hasMultipleComputers?.()?'移除电脑':'移除设备', icon: 'logout', danger: true, action: () => { if (identity === core.state.identityGeneration) logoutDevice({ ...device, name: displayName }); } },
                ], failure => error(failure))); actions.append(more);
            }
            mainRow.append(summary, actions);
            row.append(mainRow);
            if(isPhone){
                const sync=device.sync;
                const hasSyncData=!!(sync&&(Number.isSafeInteger(sync.receivedOriginals)||sync.lastReceivedAt||sync.memoryState||sync.replicaPublishedAt||sync.cleanup));
                const memoryLabel=({idle:'无待整理',receiving:'接收中',running:'整理中',paused:'已暂停',awaiting_confirmation:'等模型就绪',completed:'已整理',failed:'整理未完成',submitted:'待确认',received:'已收到',cancelled:'已停止',forgotten:'已遗忘'}[sync?.memoryState])||'尚无记录';
                if(!hasSyncData){
                    const emptyStrip=ui.element('div','device-sync-strip is-empty');
                    emptyStrip.setAttribute('aria-label','原话与记忆');
                    emptyStrip.append(ui.element('span','device-sync-title','原话与记忆'),ui.element('span','device-sync-pill','尚无同步记录'));
                    row.append(emptyStrip);
                }else{
                    const waitingCleanup=sync?.cleanup?.state==='waiting_device';
                    const fold=ui.element('details','device-sync-fold');
                    fold.setAttribute('aria-label','原话与记忆');
                    if(waitingCleanup)fold.open=true;
                    const foldSummary=ui.element('summary','device-sync-strip');
                    const countText=Number.isSafeInteger(sync?.receivedOriginals)?`${sync.receivedOriginals} 条原话`:'尚无记录';
                    const summaryParts=[countText,memoryLabel,...(waitingCleanup?['待确认遗忘清理']:[])];
                    foldSummary.append(ui.element('span','device-sync-title','原话与记忆'),ui.element('span','device-sync-pill',summaryParts.join(' · ')));
                    const detailBody=ui.element('div','device-sync-body');
                    const line=(label,value)=>{const l=ui.element('div','device-sync-line');l.append(ui.element('span','',label),ui.element('span','',value));detailBody.append(l);};
                    line('电脑已收到原话',Number.isSafeInteger(sync?.receivedOriginals)?`${sync.receivedOriginals} 条`:'尚无记录');
                    line('最近收到',sync?.lastReceivedAt?deviceTime(sync.lastReceivedAt):'尚无记录');
                    line('记忆整理',({idle:'还没有待整理的原话',receiving:'正在接收原话',running:'正在整理',paused:'已暂停',awaiting_confirmation:'等待电脑模型就绪',completed:'已整理',failed:'整理未完成，请在记忆页重试',submitted:'已提交，整理结果待确认',received:'原话已收到，尚未整理',cancelled:'已停止',forgotten:'已遗忘'}[sync?.memoryState])||'尚无记录');
                    line('副本最近更新',sync?.replicaPublishedAt?`${deviceTime(sync.replicaPublishedAt)} · 电脑已提供`:'尚无记录');
                    if(sync?.cleanup)line('遗忘清理',sync.cleanup.state==='acknowledged'?'设备已确认清理':'等待设备回执（不再使用可点右上角 ··· 移除）');
                    fold.append(foldSummary,detailBody);
                    row.append(fold);
                }
            }
            list.append(row);
        }
        if (!list.children.length) {
            const empty = ui.element('li', 'cloud-device-empty'); empty.append(globalThis.WeftIcons.create('desktop', 28), ui.element('p', 'muted', '还没有其他已登录设备。')); list.append(empty);
        }
    }
    function confirmAction(title, description, action, confirmLabel = '确认下线') {
        const identity = core.state.identityGeneration;
        const dialog = ui.element('dialog', 'dialog confirm-dialog cloud-device-dialog'); dialog.setAttribute('aria-label', title);
        const head = ui.element('div', 'dialog-head'), body = ui.element('div', 'dialog-body'), footer = ui.element('div', 'dialog-footer'), feedback = ui.element('p', 'form-error'); feedback.setAttribute('role', 'alert');
        head.append(ui.element('h2', '', title)); body.append(ui.element('p', '', description), feedback);
        const cancel = button('取消', () => dialog.close()), confirm = button(confirmLabel, async () => { if (identity !== core.state.identityGeneration) { dialog.close(); return; } confirm.disabled = cancel.disabled = true; try { await action(); dialog.close(); } catch (failure) { feedback.textContent = core.cloudError(failure); } finally { confirm.disabled = cancel.disabled = false; } }, 'danger');
        footer.append(cancel, confirm); dialog.append(head, body, footer);
        dialog.addEventListener('close', () => dialog.remove()); document.body.append(dialog); dialog.showModal(); cancel.focus();
    }
    function accountFlow(kind) {
        const container = ui.byId('cloud-account-flow'), form = ui.element('form', 'cloud-account-form');
        container.replaceChildren(form);const operation=new AbortController();
        const input = (label, type = 'text') => { const node = ui.element('input'); node.type = type; node.required = true; const lab = ui.element('label', '', label); lab.append(node); form.append(lab); return node; };
        const title = { email: '换绑邮箱', password: '修改密码', dataPassword:'启用密码解锁与云端副本', delete: '注销账号' }[kind]; form.append(ui.element('h3', '', title));
        const email = kind === 'email' ? input('新邮箱', 'email') : null;
        const current = ['password', 'dataPassword', 'delete'].includes(kind) ? input(kind === 'delete' ? '密码' : '当前密码', 'password') : null;
        const password = ['password','dataPassword'].includes(kind) ? input('新密码', 'password') : null;
        const confirmation = password ? input('确认密码', 'password') : null;
        if(password){
            current.autocomplete='current-password';password.autocomplete=confirmation.autocomplete='new-password';
            if(kind==='dataPassword'||core.cloudAuthView().passwordVault){form.append(ui.element('p','field-help',kind==='dataPassword'
              ? '请设置一个新密码。之后新设备可用它解锁数据；电脑会向账号服务器保存加密副本。'
              : '已有账号钥匙时，会用新密码重新加锁，持钥设备仍可使用。'));
            form.append(ui.element('p','field-help','忘记密码后，邮箱只能找回登录，无法解开旧数据。'));}
        }
        if (kind === 'delete') form.append(ui.element('p', 'form-error', '云端账号数据全部删除且不可恢复，本机的对话与记忆仍留在设备上'));
        const submit = ui.element('button', 'button primary', kind === 'email' ? '发送验证码' : kind === 'delete' ? '确认注销' : '保存'); submit.type = 'submit'; form.append(submit, button('取消', () => {operation.abort();container.replaceChildren();}));
        let code;
        form.addEventListener('submit', event => { event.preventDefault(); submit.disabled = true; void act(async () => {
            if (kind === 'email' && !code) { await core.cloudEmailRequest(email.value); code = input('验证码'); form.insertBefore(code.parentNode, submit); code.inputMode = 'numeric'; code.maxLength = 6; email.disabled = true; submit.textContent = '确认换绑'; code.focus(); return; }
            if (kind === 'email') await core.cloudEmailConfirm(code.value);
            if (password) await core.cloudChangePassword(current.value,password.value,confirmation.value,kind==='dataPassword',operation.signal);
            if (kind === 'delete') await core.cloudDeleteAccount(current.value);
            container.replaceChildren();
        }).finally(() => { submit.disabled = false; if (current) current.value = ''; if (password) password.value = ''; if (confirmation) confirmation.value = ''; }); });
    }
    function stopPairing() { void ui.cloudUi.stopPairing(); }
    function paintCloudPending() {
        // Device login notifications use the shared activity/notification feed.
        const banner = ui.byId('cloud-access-banner'); if (banner) { banner.hidden = true; banner.replaceChildren(); }
        const pending = ui.byId('pending-devices'); if (pending) pending.hidden = true;
    }
    async function decideCloudDevice(device, decision) { await core.decideDevice(device.id, decision); }
    async function openCloudHost(connection) {
        if (globalThis.weftmateDesktop) return globalThis.weftmateDesktop.connectHost(connection);
        const url = new URL(connection.baseUrl);
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw { code: 'HOST_TRUST_INVALID' };
        location.assign(new URL('/personal/v1/ui/', url.origin).href);
    }
    const activateCloudHost = target => globalThis.weftmateDesktop?.activateHost(target);
    const clearNativeHostSessions = () => globalThis.weftmateDesktop?.clearHostSessions();
    return { mountCloudSettings, closeBodyView, paintCloudSettings, paintCloudPending, decideCloudDevice, openCloudHost, activateCloudHost, clearNativeHostSessions, selectCloudSettings: select, stopAccountPairing: stopPairing, closeChatDirectory: resetChats };
};
