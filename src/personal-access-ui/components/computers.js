globalThis.WeftUiComponents.factories.computers = (core,ui) => {
  const node = ui.element;
  let panel, entry, opened = false, loadGen = 0, cleaning = false, refreshTimer = null, busyAction = '';
  let viewState = { loading: false, error: '', devices: [], hosts: [], sync: [], phoneBridge: { connected: false, devices: [] }, selectedPhoneId: null };
  const chat = () => ui.byId('conversation-pane');

  async function openComputerChannel(connection) {
    const base=new URL(connection.baseUrl);
    if(base.username||base.password||base.search||base.hash||!(base.protocol==='https:'||base.protocol==='http:'&&['127.0.0.1','localhost'].includes(base.hostname)))throw {code:'HOST_TRUST_INVALID'};
    const frame=document.createElement('iframe');frame.hidden=true;frame.title='电脑连接';
    frame.src=base.origin+'/personal/v1/ui/computer-channel.html';
    const ports=new MessageChannel(),pending=new Map();let disposed=false;
    const close=()=>{disposed=true;ports.port1.close();frame.remove();for(const job of pending.values()){clearTimeout(job.timer);job.reject({code:'NETWORK'});}pending.clear();};
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{close();reject({code:'NETWORK'});},15000);
      ports.port1.onmessage=event=>{if(event.data?.ready){clearTimeout(timer);resolve();}};
      frame.onload=()=>frame.contentWindow.postMessage({type:'weft-computer-channel'},base.origin,[ports.port2]);
      frame.onerror=()=>{clearTimeout(timer);close();reject({code:'NETWORK'});};document.body.append(frame);
    });
    ports.port1.onmessage=({data})=>{const job=pending.get(data.id);if(!job)return;pending.delete(data.id);clearTimeout(job.timer);
      data.status>=200&&data.status<300?job.resolve(data.body):job.reject({code:data.body?.error?.code||'NETWORK',status:data.status});};
    const request=(path,options)=>new Promise((resolve,reject)=>{
      if(disposed){reject({code:'NETWORK'});return;}const id=crypto.randomUUID();
      const timer=setTimeout(()=>{pending.delete(id);reject({code:'NETWORK'});},15000);
      pending.set(id,{resolve,reject,timer});ports.port1.postMessage({id,path,options});
    });
    return {request,close};
  }

  function dedupeName(raw) {
    const parts = String(raw || '').split(/\s*·\s*/).map(s => s.trim()).filter(Boolean);
    const unique = [];
    for (const part of parts) if (!unique.length || unique[unique.length - 1].toLowerCase() !== part.toLowerCase()) unique.push(part);
    return unique.join(' · ') || String(raw || '未命名设备');
  }
  function formatTime(value) {
    if (typeof core.cloudDeviceTime === 'function') return core.cloudDeviceTime(value);
    if (!value) return '未知';
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '未知' : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function formatRelativeTime(value) {
    if (!value) return '等待心跳';
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return '刚刚';
    const diff = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (diff < 12) return '刚刚';
    if (diff < 60) return `${diff} 秒前`;
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    return formatTime(value);
  }
  function isRecentlyActive(device) {
    if (device.isCurrent || device.online || device.bridgeOnline) return true;
    const raw = device.lastUsedAt || device.lastSeenAt || device.createdAt;
    if (!raw) return false;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && (Date.now() - ms) < 7 * 24 * 60 * 60 * 1000;
  }
  function defaultWorkspaceProject() {
    const rows = (core.state.projects || []).filter(r => !r.revoked);
    return rows.find(r => r.isDefaultWorkspace) || rows.find(r => r.name === '默认工作区') || null;
  }
  function formatControlTier(raw, caps = {}) {
    if (raw === 'RootShell') return caps.accessibility ? 'Root Shell + 无障碍' : 'Root Shell';
    if (raw === 'Accessibility') return '无障碍通道（免 Root）';
    if (caps.root) return caps.accessibility ? 'Root Shell + 无障碍' : 'Root Shell';
    if (caps.accessibility) return '无障碍通道';
    return '待开启操控权限';
  }
  function formatNetworkLabel(tel = {}) {
    const raw = String(tel.networkType || '').toLowerCase();
    const map = { wifi: 'Wi-Fi', '5g': '5G', '4g': '4G', cellular: '移动网络', ethernet: '有线网络', offline: '离线' };
    const base = map[raw] || (tel.networkType || '');
    if (!base) return '长轮询在线';
    return tel.networkName ? `${base} · ${tel.networkName}` : base;
  }
  function approvalModeLabel() {
    const mode = core.state.approvalMode || core.state.defaultApprovalMode || 'auto';
    return ({ auto: '自动（推荐）', ask: '每次询问', 'accept-edits': '自动接受文件修改', plan: '先出计划', 'allow-all': '全部允许' })[mode] || '自动';
  }
  function activeBridgedPhone() {
    const list = viewState.phoneBridge?.devices || [];
    if (!list.length) return null;
    if (viewState.selectedPhoneId) {
      const hit = list.find(d => d.deviceId === viewState.selectedPhoneId);
      if (hit) return hit;
    }
    return list[0];
  }

  async function refreshBridgeOnly() {
    if (!core.state.csrfToken || typeof core.readPhoneBridgeStatus !== 'function') return;
    try {
      const bridge = await core.readPhoneBridgeStatus();
      if (!opened) return;
      viewState.phoneBridge = bridge || { connected: false, devices: [] };
      renderDevicesPage();
    } catch { /* silent background poll */ }
  }

  async function loadDevicesPage({ silent = false } = {}) {
    const gen = ++loadGen;
    const identity = core.state.identityGeneration;
    const stillValid = () => gen === loadGen && identity === core.state.identityGeneration;
    if (!silent) {
      viewState.loading = true;
      viewState.error = '';
      renderDevicesPage();
    }
    try {
      const isCloud = core.state.cloudAuth?.mode === 'authenticated';
      const [cloudRes, localRes, syncRes, bridgeRes] = await Promise.allSettled([
        isCloud && typeof core.cloudDirectory === 'function' ? core.cloudDirectory() : Promise.resolve(null),
        core.state.csrfToken && typeof core.readDevices === 'function' ? core.readDevices() : Promise.resolve({ devices: [] }),
        core.state.csrfToken && typeof core.readDeviceSync === 'function' ? core.readDeviceSync() : Promise.resolve({ devices: [] }),
        core.state.csrfToken && typeof core.accessApi === 'function' ? core.accessApi('/phone-bridge/status') : Promise.resolve({ connected: false, devices: [] }),
      ]);
      if (!stillValid()) return;
      const hosts = cloudRes.status === 'fulfilled' && cloudRes.value?.hosts ? cloudRes.value.hosts : [];
      const cloudDevices = cloudRes.status === 'fulfilled' && cloudRes.value?.devices ? cloudRes.value.devices.filter(d => !d.revoked) : [];
      const localDevices = localRes.status === 'fulfilled' && Array.isArray(localRes.value?.devices) ? localRes.value.devices.filter(d => !d.revoked) : [];
      const syncList = syncRes.status === 'fulfilled' && Array.isArray(syncRes.value?.devices) ? syncRes.value.devices : [];
      const phoneBridge = bridgeRes.status === 'fulfilled' && bridgeRes.value ? bridgeRes.value : { connected: false, devices: [] };
      const bridgedIds = new Set((phoneBridge.devices || []).map(d => d.deviceId).filter(Boolean));
      const linkedHostIds = new Set();
      const seenCloudIds = new Set();
      const merged = [];

      const currentHost = hosts.find(h => h.isCurrent);
      const currentCloudDev = cloudDevices.find(d => d.isCurrent);
      for (const dev of cloudDevices) {
        seenCloudIds.add(dev.id);
        const matches = hosts.filter(h => h.name === dev.name);
        const host = hosts.length > 1 && core.state.cloudAuth?.multiHostSupported
          ? hosts.find(h => h.hostId === dev.hostId)
          : dev === currentCloudDev ? currentHost : ['windows', 'macos'].includes(dev.type) && matches.length === 1 ? matches[0] : null;
        if (host) linkedHostIds.add(host.hostId);
        const sync = syncList.find(s => s.deviceId === dev.id || s.cloudDeviceId === dev.id)?.sync;
        const localMatch = localDevices.find(l => l.cloudDeviceId === dev.id || l.id === dev.id);
        const bridgeOnline = bridgedIds.has(dev.id) || (localMatch && bridgedIds.has(localMatch.id));
        merged.push({
          ...dev,
          _source: 'cloud',
          name: dedupeName(host ? (host.displayName || host.name) : dev.name),
          hostId: host?.hostId || dev.hostId || null,
          type: host ? 'computer' : (sync && !dev.isCurrent ? (['ios', 'android'].includes(dev.type) ? dev.type : 'phone') : dev.type),
          online: host ? Boolean(host.online) : Boolean(bridgeOnline),
          bridgeOnline: Boolean(bridgeOnline),
          sync,
        });
      }
      for (const host of hosts) {
        if (linkedHostIds.has(host.hostId)) continue;
        merged.push({
          ...host,
          id: host.hostId,
          _source: 'cloud',
          hostOnly: true,
          type: 'computer',
          name: dedupeName(host.displayName || host.name),
          online: Boolean(host.online),
        });
      }
      for (const dev of localDevices) {
        if (dev.cloudDeviceId && seenCloudIds.has(dev.cloudDeviceId)) continue;
        if (seenCloudIds.has(dev.id)) continue;
        if (isCloud && dev.current && merged.some(m => m.isCurrent)) continue;
        const sync = syncList.find(s => s.deviceId === dev.id)?.sync;
        const bridgeOnline = bridgedIds.has(dev.id);
        const inferredType = dev.current ? 'computer' : bridgeOnline || sync ? 'phone' : /android|pixel|oppo|oneplus|xiaomi|huawei|vivo|redmi|phone|手机/i.test(dev.name || '') ? 'android' : /iphone|ipad|ios/i.test(dev.name || '') ? 'ios' : 'web';
        merged.push({
          ...dev,
          _source: 'local',
          name: dedupeName(dev.name),
          isCurrent: Boolean(dev.current),
          lastUsedAt: dev.lastSeenAt || dev.createdAt,
          type: inferredType,
          online: Boolean(dev.current || bridgeOnline),
          bridgeOnline: Boolean(bridgeOnline),
          sync,
        });
      }
      viewState = { ...viewState, loading: false, error: '', devices: merged, hosts, sync: syncList, phoneBridge };
      renderDevicesPage();
    } catch (cause) {
      if (!stillValid()) return;
      viewState.loading = false;
      viewState.error = core.failureMessage?.(cause) || '设备列表暂时无法读取，请点刷新重试。';
      renderDevicesPage();
    }
  }

  function showInfoDialog({ title, bodyNodes, footerActions = [] }) {
    const dialog = node('dialog', 'dialog confirm-dialog devices-modal devices-info-modal');
    dialog.setAttribute('aria-label', title);
    const head = node('div', 'dialog-head');
    head.append(node('h2', '', title));
    const closeIcon = node('button', 'icon-close'); closeIcon.type = 'button'; closeIcon.setAttribute('aria-label', '关闭');
    closeIcon.append(WeftIcons.create('deny', 16)); closeIcon.onclick = () => dialog.close();
    head.append(closeIcon);
    const body = node('div', 'dialog-body');
    for (const child of bodyNodes) body.append(child);
    const footer = node('div', 'dialog-footer');
    for (const act of footerActions) {
      const btn = node('button', `button ${act.primary ? 'primary' : 'secondary'}`, act.label);
      btn.type = 'button';
      btn.onclick = () => void Promise.resolve(act.onClick(dialog, btn));
      footer.append(btn);
    }
    const done = node('button', 'button secondary', '关闭'); done.type = 'button'; done.onclick = () => dialog.close();
    footer.append(done);
    dialog.append(head, body, footer);
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
  }

  function showConfirmDialog({ title, description, confirmLabel = '确认', danger = true, onConfirm }) {
    const dialog = node('dialog', 'dialog confirm-dialog devices-modal');
    dialog.setAttribute('aria-label', title);
    const head = node('div', 'dialog-head'); head.append(node('h2', '', title));
    const body = node('div', 'dialog-body');
    const desc = node('p', '', description);
    const progress = node('p', 'muted'); progress.hidden = true;
    const err = node('p', 'form-error'); err.setAttribute('role', 'alert'); err.hidden = true;
    body.append(desc, progress, err);
    const footer = node('div', 'dialog-footer');
    const cancel = node('button', 'button secondary', '取消'); cancel.type = 'button'; cancel.onclick = () => dialog.close();
    const ok = node('button', `button ${danger ? 'danger' : 'primary'}`, confirmLabel); ok.type = 'button';
    ok.onclick = async () => {
      ok.disabled = cancel.disabled = true; err.hidden = true;
      try {
        await onConfirm(text => { progress.textContent = text; progress.hidden = !text; });
        dialog.close();
      } catch (cause) {
        err.textContent = core.failureMessage?.(cause) || '操作未完成，请重试。';
        err.hidden = false;
        ok.disabled = cancel.disabled = false;
      }
    };
    footer.append(cancel, ok);
    dialog.append(head, body, footer);
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  }

  function openRenameDialog(device) {
    const dialog = node('dialog', 'dialog confirm-dialog devices-modal');
    dialog.setAttribute('aria-label', '修改设备名称');
    const form = node('form');
    const head = node('div', 'dialog-head'); head.append(node('h2', '', '修改设备名称'));
    const body = node('div', 'dialog-body');
    const label = node('label', '', '设备名称');
    const input = document.createElement('input'); input.value = device.name; input.maxLength = 128; input.required = true;
    label.append(input);
    const err = node('p', 'form-error'); err.setAttribute('role', 'alert'); err.hidden = true;
    body.append(label, err);
    const footer = node('div', 'dialog-footer');
    const cancel = node('button', 'button secondary', '取消'); cancel.type = 'button'; cancel.onclick = () => dialog.close();
    const save = node('button', 'button primary', '保存名称'); save.type = 'submit';
    footer.append(cancel, save);
    form.append(head, body, footer); dialog.append(form);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const next = input.value.trim();
      if (!next) { err.textContent = '请输入设备名称。'; err.hidden = false; return; }
      save.disabled = cancel.disabled = true; err.hidden = true;
      try {
        if (device._source === 'local') await core.renameDevice(device.id, next);
        else if (device.hostId && core.state.cloudAuth?.multiHostSupported) await core.cloudRenameComputer(device.hostId, next);
        else await core.cloudRename(device.id, next);
        dialog.close();
        ui.toast?.('设备名称已保存。');
        await loadDevicesPage();
      } catch (cause) {
        err.textContent = core.failureMessage?.(cause) || '未能保存名称，请重试。';
        err.hidden = false;
        save.disabled = cancel.disabled = false;
      }
    });
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    input.select();
  }

  async function removeSingleDevice(device) {
    if (device._source === 'local') {
      await core.revokeDevice(device.id);
    } else if (device.hostId && core.state.cloudAuth?.multiHostSupported) {
      await core.cloudRemoveComputer(device.hostId);
    } else {
      await core.cloudRemove(device.id);
    }
  }

  async function runPhoneAction(actionKey, actionName, args = {}, onSuccess) {
    const phone = activeBridgedPhone();
    if (!phone) { ui.toast?.('当前没有在线连接的手机'); return; }
    if (busyAction) return;
    busyAction = actionKey;
    renderDevicesPage();
    try {
      const res = await core.invokePhoneBridge(actionName, args, phone.deviceId);
      if (!res?.ok) {
        const rawErr = String(res?.error || res?.summary || res?.message || '');
        const friendlyErr = /不支持的手机指令|unsupported/i.test(rawErr)
          ? '当前手机端版本较旧，不支持这项新指令，请先在手机上将 M-Weft 更新到 1.5.6 及以上版本后重试。'
          : (rawErr || '手机未能完成这项操作');
        ui.toast?.(friendlyErr);
        return;
      }
      await onSuccess(res, phone);
      await refreshBridgeOnly();
    } catch (cause) {
      ui.toast?.(core.failureMessage?.(cause) || '手机联动请求超时，请确认手机端保持在线');
    } finally {
      busyAction = '';
      renderDevicesPage();
    }
  }

  function renderPhoneHeroCard() {
    const phones = viewState.phoneBridge?.devices || [];
    const phone = activeBridgedPhone();
    const online = Boolean(phone && phone.online);
    const caps = phone?.capabilities || {};
    const tel = phone?.telemetry || {};

    const card = node('section', 'devices-phone-hero');

    // Header row
    const top = node('div', 'devices-hero-top');
    const left = node('div', 'devices-hero-ident');
    const iconWrap = node('span', `devices-hero-icon${online ? ' is-online' : ''}`);
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.append(WeftIcons.create('phone', 22));
    const copy = node('div', 'devices-hero-copy');
    const titleRow = node('div', 'devices-hero-title');
    titleRow.append(node('h2', '', online ? dedupeName(phone.deviceName) : '暂未连接手机'));
    const pill = node('span', `devices-live-pill${online ? ' is-online' : ''}`);
    if (online) pill.append(node('i', 'devices-pulse-dot'));
    pill.append(node('span', '', online ? '在线联动中' : '未连接'));
    titleRow.append(pill);

    if (phones.length > 1) {
      const switcher = document.createElement('select');
      switcher.className = 'devices-phone-switcher';
      switcher.setAttribute('aria-label', '选择已连接手机');
      for (const p of phones) {
        const opt = document.createElement('option');
        opt.value = p.deviceId;
        opt.textContent = dedupeName(p.deviceName);
        if (p.deviceId === phone.deviceId) opt.selected = true;
        switcher.append(opt);
      }
      switcher.onchange = () => { viewState.selectedPhoneId = switcher.value; renderDevicesPage(); };
      titleRow.append(switcher);
    }

    const subText = online
      ? [
          phone.appVersion ? `Android v${phone.appVersion}` : 'Android',
          `通道：${formatControlTier(caps.controlBackend, caps)}`,
          `心跳：${formatRelativeTime(phone.lastSeenAt)}`,
        ].join(' · ')
      : '在手机上打开 M-Weft 并登录同一账号，即自动建立远程桥接';
    copy.append(titleRow, node('p', 'muted', subText));
    left.append(iconWrap, copy);

    const probeBtn = node('button', online ? 'button secondary small' : 'button primary small',
      online ? (busyAction === 'probe' ? '探测中…' : '立即探测') : '扫码连接手机');
    probeBtn.type = 'button';
    probeBtn.disabled = Boolean(busyAction);
    probeBtn.onclick = () => {
      if (!online) {
        if (ui.cloudUi?.openPairing && core.state.cloudAuth?.mode === 'authenticated') void ui.cloudUi.openPairing();
        else ui.openSettings?.('devices');
        return;
      }
      void runPhoneAction('probe', 'refresh_telemetry', {}, res => {
        ui.toast?.(res.summary || '已刷新手机实时状态');
      });
    };
    top.append(left, probeBtn);
    card.append(top);

    // 4 Live Telemetry Tiles
    const batteryVal = Number.isFinite(tel.batteryPct)
      ? `${tel.batteryPct}%${tel.charging ? ' · 充电中' : ''}`
      : '—';
    const batterySub = Number.isFinite(tel.batteryTempC)
      ? `温度 ${tel.batteryTempC}°C${tel.batteryTempC >= 42 ? ' · 偏热' : ' · 正常'}`
      : online ? '待安卓端上报' : '连接后显示';

    const netVal = online ? formatNetworkLabel(tel) : '—';
    const netSub = online ? (phone.activePoll ? '实时通道已保持' : '轮询待命中') : '支持 Wi-Fi / 5G';

    const screenVal = online
      ? (tel.screenOn === false ? '已息屏 / 锁屏' : (tel.foregroundApp ? `${tel.foregroundApp}${tel.screenOn === true ? ' · 亮屏' : ''}` : '亮屏待命'))
      : '—';
    const screenSub = online
      ? (tel.screenOn === false ? '唤醒后可继续操控' : '可随时截屏或接管操控')
      : '等待心跳';

    const locVal = online ? (tel.locationLabel || (caps.location ? '点击按需获取' : '未开启定位')) : '—';
    const locSub = online
      ? (tel.locationUpdatedAt ? `${formatRelativeTime(tel.locationUpdatedAt)}更新` : (caps.location ? '不常驻后台耗电' : '需在手机端授权'))
      : '按权限按需读取';

    const telGrid = node('div', 'devices-telemetry-grid');
    const telSpecs = [
      { label: '电量与状态', val: batteryVal, sub: batterySub },
      { label: '网络通道', val: netVal, sub: netSub },
      { label: '当前画面', val: screenVal, sub: screenSub },
      { label: '位置摘要', val: locVal, sub: locSub, clickable: online && caps.location },
    ];
    for (const t of telSpecs) {
      const tile = node(t.clickable ? 'button' : 'div', `devices-tel-tile${t.clickable ? ' is-clickable' : ''}`);
      if (t.clickable) {
        tile.type = 'button';
        tile.disabled = Boolean(busyAction);
        tile.onclick = () => void runPhoneAction('location', 'get_location', {}, res => {
          ui.toast?.(res.summary || '已获取最新位置');
        });
      }
      tile.append(
        node('span', 'devices-tel-label', t.label),
        node('strong', `devices-tel-val${t.val === '—' ? ' is-empty' : ''}`, t.val),
        node('span', 'devices-tel-sub', t.sub)
      );
      telGrid.append(tile);
    }
    card.append(telGrid);

    // 6 Capability Lights
    const capItems = [
      { label: 'Root 权限', ok: Boolean(online && caps.root), desc: '底层触控与无障碍自愈' },
      { label: '无障碍服务', ok: Boolean(online && caps.accessibility), desc: '读取界面节点树与免 Root 手势' },
      { label: '悬浮胶囊', ok: Boolean(online && caps.overlay), desc: '屏幕顶部急停与状态显示' },
      { label: '通知监听', ok: Boolean(online && caps.notifications), desc: '读取验证码与系统通知' },
      { label: '定位服务', ok: Boolean(online && caps.location), desc: '按需获取当前位置' },
      { label: '健康连接', ok: Boolean(online && caps.health), desc: '读取 Health Connect 每日汇总' },
    ];
    const readyCount = capItems.filter(c => c.ok).length;
    const capWrap = node('div', 'devices-caps-wrap');
    const capHead = node('div', 'devices-caps-head');
    capHead.append(
      node('span', 'muted', '手机能力与权限状态'),
      node('span', 'muted', online ? `${readyCount} / ${capItems.length} 项已就绪` : '连接后自动检测')
    );
    const capGrid = node('div', 'devices-cap-grid');
    for (const c of capItems) {
      const chip = node('span', `devices-cap-chip${c.ok ? ' is-ready' : ''}`);
      chip.title = c.desc;
      chip.append(node('i', 'devices-cap-dot'), node('span', '', c.label));
      capGrid.append(chip);
    }
    capWrap.append(capHead, capGrid);
    card.append(capWrap);

    // 6 Quick Linkage Actions
    const actionsBar = node('div', 'devices-quick-actions');
    const addAction = (key, label, onClick, primary = false) => {
      const btn = node('button', `devices-quick-btn${primary ? ' is-primary' : ''}`, busyAction === key ? `${label}…` : label);
      btn.type = 'button';
      btn.disabled = !online || Boolean(busyAction);
      btn.onclick = onClick;
      actionsBar.append(btn);
    };

    addAction('chat', '去对话操控手机', async () => {
      closeDevices();
      await core.startNewConversation?.();
      const input = ui.byId('message-text');
      if (input) {
        input.value = '帮我在手机上';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }
      ui.toast?.('已切到新对话，直接说要让手机做什么即可');
    }, true);

    addAction('shot', '截一张手机当前屏', () => void runPhoneAction('shot', 'observe_screen', { includeScreenshot: true, screenshot: true }, res => {
      const data = res.result || {};
      const b64 = data.screenshotBase64 || data.imageBase64 || data.base64 || '';
      if (!b64) {
        ui.toast?.(res.summary || '手机已读取当前界面，但未返回截图（请确认无障碍或 Root 权限）');
        return;
      }
      const img = document.createElement('img');
      img.className = 'devices-phone-shot-img';
      img.alt = '手机当前屏幕截图';
      img.src = b64.startsWith('data:') ? b64 : `data:image/jpeg;base64,${b64}`;
      const caption = node('p', 'muted', [data.packageName ? `应用：${data.packageName}` : '', Number.isFinite(data.elementCount) ? `${data.elementCount} 个界面元素` : ''].filter(Boolean).join(' · ') || res.summary || '实时画面');
      showInfoDialog({
        title: `${dedupeName(phone.deviceName)} · 当前画面`,
        bodyNodes: [caption, img],
      });
    }));

    addAction('otp', '取最近验证码', () => void runPhoneAction('otp', 'get_verification_code', {}, async res => {
      const data = res.result || {};
      const code = data.code || data.otp || '';
      if (!data.found || !code) {
        ui.toast?.(res.summary || '最近 15 分钟内未收到验证码通知');
        return;
      }
      try { await navigator.clipboard?.writeText(String(code)); } catch { /* ignore */ }
      const big = node('div', 'devices-otp-box');
      big.append(node('strong', 'devices-otp-code', String(code)), node('p', 'muted', `${data.appName || data.sender || '短信/通知'} · 已自动复制到剪贴板`));
      if (data.text || data.body) big.append(node('p', 'devices-otp-raw', String(data.text || data.body)));
      showInfoDialog({
        title: '最近验证码',
        bodyNodes: [big],
        footerActions: [{ label: '再次复制', primary: true, onClick: async () => { await navigator.clipboard?.writeText(String(code)); ui.toast?.('验证码已复制'); } }],
      });
    }));

    addAction('notify', '看手机通知', () => void runPhoneAction('notify', 'read_notifications', { limit: 10 }, res => {
      const items = res.result?.notifications || [];
      if (!items.length) {
        ui.toast?.(res.summary || '手机近期暂无可读通知');
        return;
      }
      const list = node('ul', 'devices-notify-list');
      for (const n of items.slice(0, 12)) {
        const li = node('li', 'devices-notify-item');
        const head = node('div', 'devices-notify-head');
        head.append(node('strong', '', n.appName || n.packageName || '通知'), node('span', 'muted', n.timeText || formatRelativeTime(n.timestamp || n.at)));
        li.append(head);
        if (n.title) li.append(node('div', 'devices-notify-title', n.title));
        if (n.text || n.body) li.append(node('p', 'muted devices-notify-body', n.text || n.body));
        list.append(li);
      }
      showInfoDialog({ title: `${dedupeName(phone.deviceName)} · 最近通知`, bodyNodes: [list] });
    }));

    const capLabel = tel.capsuleVisible === true ? '关闭悬浮胶囊' : tel.capsuleVisible === false ? '打开悬浮胶囊' : '开关悬浮胶囊';
    addAction('capsule', capLabel, () => void runPhoneAction('capsule', 'toggle_capsule', { mode: tel.capsuleVisible === true ? 'hide' : tel.capsuleVisible === false ? 'show' : 'toggle' }, res => {
      ui.toast?.(res.summary || '已切换手机悬浮胶囊状态');
    }));

    addAction('health', '同步健康数据', () => void runPhoneAction('health', 'get_health_summary', { days: 7 }, async res => {
      const synced = Number(res.syncedDays || 0);
      if (synced > 0) {
        ui.toast?.(`已同步 ${synced} 天健康记录到本机`);
        await core.readHealth?.();
      } else {
        ui.toast?.(res.summary || '手机暂未返回可用健康记录（请确认 Health Connect 已授权）');
      }
    }));

    card.append(actionsBar);
    return card;
  }

  function renderPcHeroCard() {
    const card = node('section', 'devices-pc-hero');
    const top = node('div', 'devices-hero-top');
    const left = node('div', 'devices-hero-ident');
    const iconWrap = node('span', 'devices-hero-icon is-pc');
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.append(WeftIcons.create('desktop', 22));
    const copy = node('div', 'devices-hero-copy');
    const titleRow = node('div', 'devices-hero-title');
    const hostName = dedupeName(core.state.hostName || core.workComputers?.()?.find(h => h.hostId === core.state.hostId)?.displayName || '这台电脑');
    titleRow.append(
      node('h2', '', hostName),
      node('span', `devices-live-pill${core.state.online !== false ? ' is-online' : ''}`, core.state.online !== false ? '本机在线' : '连接中断')
    );
    copy.append(titleRow, node('p', 'muted', '个人宿主运行中 · 负责本地对话、文件、桌面操控与手机中继'));
    left.append(iconWrap, copy);
    top.append(left);
    card.append(top);

    // Default Workspace Box
    const wsBox = node('div', 'devices-pc-box');
    const wsHead = node('div', 'devices-pc-box-head');
    wsHead.append(node('span', 'muted', '默认工作目录（最大空闲盘）'));
    const wsProj = defaultWorkspaceProject();
    if (!wsProj && core.state.personalCapabilities?.defaultWorkspace === 1 && typeof core.ensureDefaultWorkspace === 'function') {
      const initBtn = node('button', 'devices-inline-link', '立即创建'); initBtn.type = 'button';
      initBtn.onclick = async () => {
        initBtn.disabled = true;
        try {
          const res = await core.ensureDefaultWorkspace();
          await core.refreshSessionProjects?.();
          ui.toast?.(`默认工作目录已就绪：${res?.project?.pathHint || '默认工作区'}`);
          renderDevicesPage();
        } catch (cause) { ui.toast?.(core.failureMessage?.(cause) || '默认目录创建失败'); initBtn.disabled = false; }
      };
      wsHead.append(initBtn);
    } else if (globalThis.weftmateDesktop?.pickProjectFolder) {
      const addFolder = node('button', 'devices-inline-link', '添加目录'); addFolder.type = 'button';
      addFolder.onclick = () => void ui.folderChoice?.pick?.();
      wsHead.append(addFolder);
    }
    wsBox.append(wsHead, node('div', 'devices-pc-path', wsProj ? (wsProj.pathHint || wsProj.rootPath || wsProj.name) : '进入工作模式时自动创建'));
    card.append(wsBox);

    // 2 Mini Status Tiles
    const miniGrid = node('div', 'devices-pc-mini-grid');
    const m1 = node('div', 'devices-pc-mini');
    m1.append(node('span', 'devices-tel-label', '电脑操控引擎'), node('strong', 'devices-tel-val', '内置就绪'), node('span', 'devices-tel-sub', 'UIA + 视觉兜底'));
    const modelCount = Array.isArray(core.state.modelServices) ? core.state.modelServices.length : (core.state.models?.length || 0);
    const m2 = node('div', 'devices-pc-mini');
    m2.append(node('span', 'devices-tel-label', '本地记忆与模型'), node('strong', 'devices-tel-val', '运行正常'), node('span', 'devices-tel-sub', modelCount ? `已接入 ${modelCount} 项模型配置` : '可在设置中配置模型'));
    miniGrid.append(m1, m2);
    card.append(miniGrid);

    const foot = node('div', 'devices-pc-foot');
    foot.append(node('span', 'muted', `当前审批策略：${approvalModeLabel()}`));
    const cfgLink = node('button', 'devices-inline-link', '管理设置'); cfgLink.type = 'button';
    cfgLink.onclick = () => ui.openSettings?.('approvals');
    foot.append(cfgLink);
    card.append(foot);

    return card;
  }

  function renderDeviceRow(device) {
    const isComputer = Boolean(device.hostId || device.type === 'computer' || ['windows', 'macos'].includes(device.type));
    const isPhone = ['android', 'ios', 'phone'].includes(device.type);
    const kind = isComputer ? 'computer' : isPhone ? 'phone' : device.type === 'watch' ? 'watch' : 'web';
    const row = node('li', 'devices-row');
    const badge = node('span', 'device-icon-badge'); badge.dataset.kind = kind; badge.setAttribute('aria-hidden', 'true');
    badge.append(WeftIcons.create(isComputer ? 'desktop' : isPhone ? 'phone' : device.type === 'watch' ? 'watch' : 'web', 19));

    const body = node('div', 'devices-row-main');
    const titleLine = node('div', 'devices-row-title');
    titleLine.append(node('strong', '', device.name));
    if (device.isCurrent) titleLine.append(node('span', 'badge', '这台设备'));
    if (device.bridgeOnline) titleLine.append(node('span', 'device-status-pill is-online', '已桥接'));
    else if (device.online && !device.isCurrent) titleLine.append(node('span', 'device-status-pill is-online', '在线'));
    else if (device.hostId && !device.online) titleLine.append(node('span', 'device-status-pill', '离线'));
    if (device._source === 'local' && core.state.cloudAuth?.mode === 'authenticated') {
      titleLine.append(node('span', 'devices-tag', '本机记录'));
    }

    const metaParts = [`最近使用 ${formatTime(device.lastUsedAt || device.lastSeenAt || device.createdAt)}`];
    if (device.sync && Number.isSafeInteger(device.sync.receivedOriginals)) {
      metaParts.push(`已同步 ${device.sync.receivedOriginals} 条原话`);
    }
    body.append(titleLine, node('p', 'devices-row-meta', metaParts.join(' · ')));

    const actions = node('div', 'devices-row-actions');
    if (!device.hostOnly) {
      const renameBtn = node('button', 'button quiet small', '改名'); renameBtn.type = 'button';
      renameBtn.onclick = () => openRenameDialog(device);
      actions.append(renameBtn);
    }
    if (!device.isCurrent && (!device.hostOnly || (device.hostId && core.state.cloudAuth?.multiHostSupported))) {
      const removeBtn = node('button', 'button quiet small devices-remove-btn', '移除'); removeBtn.type = 'button';
      removeBtn.onclick = () => showConfirmDialog({
        title: '移除设备',
        description: `确定移除「${device.name}」吗？该设备将立即失去访问权限，之后如需使用可重新登录。`,
        confirmLabel: '确认移除',
        onConfirm: async () => {
          await removeSingleDevice(device);
          ui.toast?.(`已移除「${device.name}」。`);
          await loadDevicesPage();
        },
      });
      actions.append(removeBtn);
    }

    row.append(badge, body, actions);
    return row;
  }

  function renderDevicesPage() {
    if (!panel || !opened) return;
    const wrap = node('div', 'devices-page');

    const header = node('header', 'devices-head');
    const headCopy = node('div', 'devices-head-copy');
    const h1 = node('h1', '', '设备'); h1.tabIndex = -1;
    headCopy.append(h1, node('p', 'muted', '查看本机与手机实时状态、联动权限，管理当前账号设备'));
    const headActions = node('div', 'devices-head-actions');
    const addBtn = node('button', 'button primary small'); addBtn.type = 'button';
    addBtn.append(WeftIcons.create('plus', 15), node('span', '', '添加设备'));
    addBtn.onclick = () => {
      if (ui.cloudUi?.openPairing && core.state.cloudAuth?.mode === 'authenticated') {
        void ui.cloudUi.openPairing();
      } else {
        ui.openSettings?.('devices');
      }
    };
    const refreshBtn = node('button', 'icon-button'); refreshBtn.type = 'button';
    refreshBtn.setAttribute('aria-label', '刷新设备'); refreshBtn.title = '刷新设备';
    refreshBtn.append(WeftIcons.create('sync', 17));
    refreshBtn.disabled = viewState.loading || cleaning;
    refreshBtn.onclick = () => void loadDevicesPage();
    headActions.append(addBtn, refreshBtn);
    header.append(headCopy, headActions);
    wrap.append(header);

    // Bento Top: Phone Live Status + This PC
    const bentoTop = node('div', 'devices-bento-top');
    bentoTop.append(renderPhoneHeroCard(), renderPcHeroCard());
    wrap.append(bentoTop);

    if (viewState.error) {
      wrap.append(node('p', 'form-error devices-status-msg', viewState.error));
    } else if (viewState.loading && !viewState.devices.length) {
      const loading = node('div', 'devices-loading');
      loading.append(WeftControls?.skeleton ? WeftControls.skeleton({ rows: 3 }) : node('p', 'muted', '正在读取设备列表…'));
      wrap.append(loading);
    } else {
      const active = viewState.devices.filter(isRecentlyActive);
      const history = viewState.devices.filter(d => !isRecentlyActive(d));
      const removable = history.filter(d => !d.isCurrent && (!d.hostOnly || (d.hostId && core.state.cloudAuth?.multiHostSupported)));

      const activeSec = node('section', 'devices-section');
      const activeHead = node('div', 'devices-section-head');
      const activeLeft = node('div', 'devices-section-title-group');
      activeLeft.append(node('h2', '', '当前账号设备'), node('span', 'devices-count', `${active.length} 台活跃`));
      activeHead.append(activeLeft);
      if (removable.length >= 2) {
        const cleanBtn = node('button', 'button secondary small devices-clean-btn', `清理 ${removable.length} 台离线旧设备`);
        cleanBtn.type = 'button';
        cleanBtn.disabled = cleaning;
        cleanBtn.onclick = () => showConfirmDialog({
          title: '批量清理离线旧设备',
          description: `将移除 ${removable.length} 台已离线超过 7 天的历史设备，保留当前设备与所有活跃设备。被移除的设备后续仍可重新登录。`,
          confirmLabel: `清理 ${removable.length} 台设备`,
          onConfirm: async setProgress => {
            cleaning = true;
            let removed = 0, failed = 0;
            try {
              const localBatch = removable.filter(d => d._source === 'local');
              const cloudBatch = removable.filter(d => d._source !== 'local');
              for (let i = 0; i < localBatch.length; i += 5) {
                const chunk = localBatch.slice(i, i + 5);
                const res = await Promise.allSettled(chunk.map(d => core.revokeDevice(d.id)));
                for (const r of res) if (r.status === 'fulfilled') removed++; else failed++;
                setProgress(`正在清理 ${removed + failed} / ${removable.length}…`);
              }
              for (const d of cloudBatch) {
                try { await removeSingleDevice(d); removed++; } catch { failed++; }
                setProgress(`正在清理 ${removed + failed} / ${removable.length}…`);
              }
              ui.toast?.(failed ? `已清理 ${removed} 台旧设备，${failed} 台未能移除。` : `已清理 ${removed} 台离线旧设备。`);
              await loadDevicesPage();
            } finally {
              cleaning = false;
            }
          },
        });
        activeHead.append(cleanBtn);
      }
      activeSec.append(activeHead);
      if (active.length) {
        const list = node('ul', 'devices-list is-grid');
        for (const d of active) list.append(renderDeviceRow(d));
        activeSec.append(list);
      } else {
        activeSec.append(node('p', 'muted devices-empty', '当前没有其他活跃设备。'));
      }
      wrap.append(activeSec);

      if (history.length) {
        const histSec = node('section', 'devices-section is-history');
        const fold = node('details', 'devices-history-fold');
        if (history.length <= 6) fold.open = true;
        const summary = node('summary', 'devices-history-summary', `离线与历史设备（${history.length} 台，点此${history.length <= 6 ? '收起' : '展开查看'}）`);
        const list = node('ul', 'devices-list');
        for (const d of history) list.append(renderDeviceRow(d));
        fold.append(summary, list);
        histSec.append(fold);
        wrap.append(histSec);
      }
    }

    panel.replaceChildren(wrap);
  }

  function closeDevices() {
    if (!opened) return;
    const was = opened;
    opened = false;
    clearInterval(refreshTimer);
    refreshTimer = null;
    if (panel) panel.hidden = true;
    chat().hidden = false;
    document.body.classList.remove('devices-open');
    entry?.setAttribute('aria-current', 'false');
    if (was) ui.paintSelectedSession(core.state.selectedSessionId);
  }

  async function openDevices() {
    if (opened) { ui.closeRail(); return; }
    document.dispatchEvent(new CustomEvent('weftmate:fixed-page', { detail: 'devices' }));
    core.show('assistant');
    opened = true;
    panel.hidden = false;
    chat().hidden = true;
    document.body.classList.add('devices-open');
    entry?.setAttribute('aria-current', 'page');
    ui.byId('assistant-title').textContent = '设备';
    ui.closeRail();
    renderDevicesPage();
    panel.querySelector('h1')?.focus();
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (opened && document.visibilityState === 'visible' && !busyAction && !cleaning) void refreshBridgeOnly();
    }, 15000);
    await loadDevicesPage();
  }

  function paintComputers() {
    ui.paintWorkMode?.();
    if (opened) renderDevicesPage();
  }

  const selected = ui.paintSelectedSession, reset = ui.resetIdentityControls, closeFixed = ui.closeFixedPage;

  function mountComputers() {
    const select = core.selectSession;
    core.selectSession = (...args) => { closeDevices(); return select(...args); };

    const nav = ui.fixedPageNavigation?.();
    if (nav) {
      nav.hidden = false;
      entry = node('button', 'rail-link devices-entry');
      entry.type = 'button';
      entry.dataset.fixedPage = 'devices';
      entry.append(WeftIcons.create('desktop', 16), node('span', '', '设备'));
      entry.onclick = () => void openDevices();
      const healthEntry = nav.querySelector('.health-entry');
      if (healthEntry) nav.insertBefore(entry, healthEntry);
      else nav.append(entry);
    }
    panel = node('section', 'devices-surface');
    panel.hidden = true;
    panel.setAttribute('aria-label', '设备');
    chat()?.after(panel);
    document.addEventListener('weftmate:fixed-page', event => { if (event.detail !== 'devices') closeDevices(); });

    document.addEventListener('click',async event=>{
      const link=event.target.closest?.('a[href]');if(!link||!core.remoteComputerSelected())return;
      const url=new URL(link.href,location.href);if(url.origin!==location.origin||!/^\/personal\/v1\/(?:artifacts|library|files|attachments)\//.test(url.pathname))return;
      event.preventDefault();try{const file=await core.downloadComputerFile(url.pathname+url.search),blobUrl=URL.createObjectURL(new Blob([file.bytes],{type:file.contentType || 'application/octet-stream'}));
        const download=document.createElement('a');download.href=blobUrl;download.download=link.download || '文件';download.click();setTimeout(()=>URL.revokeObjectURL(blobUrl),60000);
      }catch{ui.toast('文件暂时无法读取，请连接这台电脑后重试。');}
    },true);
    const available=ui.updateAvailability;ui.updateAvailability=(...args)=>{available(...args);paintComputers();};paintComputers();
  }

  return {
    openComputerChannel,
    paintComputers,
    mountComputers,
    openDevices,
    closeFixedPage() { closeDevices(); closeFixed?.(); },
    paintSelectedSession(...args) {
      const result = selected(...args);
      if (opened) { chat().hidden = true; ui.byId('assistant-title').textContent = '设备'; }
      return result;
    },
    resetIdentityControls(...args) {
      closeDevices();
      viewState = { loading: false, error: '', devices: [], hosts: [], sync: [], phoneBridge: { connected: false, devices: [] }, selectedPhoneId: null };
      return reset(...args);
    },
  };
};
