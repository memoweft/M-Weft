globalThis.WeftUiComponents.factories.computers = (core,ui) => {
  const node = ui.element;
  let panel, entry, opened = false, loadGen = 0, cleaning = false;
  let viewState = { loading: false, error: '', devices: [], hosts: [], sync: [], phoneBridge: { connected: false, devices: [] } };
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

  async function loadDevicesPage() {
    const gen = ++loadGen;
    const identity = core.state.identityGeneration;
    const stillValid = () => gen === loadGen && identity === core.state.identityGeneration;
    viewState.loading = true;
    viewState.error = '';
    renderDevicesPage();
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
      viewState = { loading: false, error: '', devices: merged, hosts, sync: syncList, phoneBridge };
      renderDevicesPage();
    } catch (cause) {
      if (!stillValid()) return;
      viewState.loading = false;
      viewState.error = core.failureMessage?.(cause) || '设备列表暂时无法读取，请点刷新重试。';
      renderDevicesPage();
    }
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
    headCopy.append(h1, node('p', 'muted', '管理当前账号下的电脑、手机与本机工作环境'));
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

    // Host PC overview card
    const hostCard = node('section', 'devices-host-card');
    const hostTop = node('div', 'devices-host-top');
    const hostBadge = node('span', 'device-icon-badge'); hostBadge.dataset.kind = 'computer'; hostBadge.setAttribute('aria-hidden', 'true');
    hostBadge.append(WeftIcons.create('desktop', 22));
    const hostInfo = node('div', 'devices-host-info');
    const hostTitle = node('div', 'devices-host-title');
    const hostName = dedupeName(core.state.hostName || core.workComputers?.()?.find(h => h.hostId === core.state.hostId)?.displayName || '这台电脑');
    hostTitle.append(
      node('strong', '', hostName),
      node('span', `device-status-pill${core.state.online !== false ? ' is-online' : ''}`, core.state.online !== false ? '本机在线' : '连接中断')
    );
    hostInfo.append(hostTitle, node('p', 'muted', '当前电脑提供本地对话、文件工作区、桌面操控与手机中继服务'));
    hostTop.append(hostBadge, hostInfo);

    const tiles = node('div', 'devices-host-grid');
    // Tile 1: Default Workspace
    const wsTile = node('div', 'devices-tile');
    const wsProj = defaultWorkspaceProject();
    wsTile.append(
      node('span', 'devices-tile-label', '默认工作目录'),
      node('strong', 'devices-tile-value', wsProj ? (wsProj.pathHint || wsProj.rootPath || wsProj.name) : '最大空闲磁盘 · 自动准备')
    );
    const wsFoot = node('div', 'devices-tile-actions');
    if (!wsProj && core.state.personalCapabilities?.defaultWorkspace === 1 && typeof core.ensureDefaultWorkspace === 'function') {
      const initBtn = node('button', 'button secondary small', '立即创建默认目录'); initBtn.type = 'button';
      initBtn.onclick = async () => {
        initBtn.disabled = true;
        try {
          const res = await core.ensureDefaultWorkspace();
          await core.refreshSessionProjects?.();
          ui.toast?.(`默认工作目录已就绪：${res?.project?.pathHint || '默认工作区'}`);
          renderDevicesPage();
        } catch (cause) { ui.toast?.(core.failureMessage?.(cause) || '默认目录创建失败'); initBtn.disabled = false; }
      };
      wsFoot.append(initBtn);
    }
    if (globalThis.weftmateDesktop?.pickProjectFolder) {
      const pickBtn = node('button', 'button quiet small', '添加项目文件夹'); pickBtn.type = 'button';
      pickBtn.onclick = () => void ui.folderChoice?.pick?.();
      wsFoot.append(pickBtn);
    } else {
      const resBtn = node('button', 'button quiet small', '目录设置'); resBtn.type = 'button';
      resBtn.onclick = () => ui.openSettings?.('resources');
      wsFoot.append(resBtn);
    }
    wsTile.append(wsFoot);

    // Tile 2: Phone Bridge
    const bridgeTile = node('div', 'devices-tile');
    const bridged = viewState.phoneBridge?.devices || [];
    bridgeTile.append(
      node('span', 'devices-tile-label', '手机联动通道'),
      node('strong', 'devices-tile-value', bridged.length ? `已连接 ${bridged.map(d => d.deviceName || d.deviceId).join('、')}` : '当前未连接手机')
    );
    bridgeTile.append(node('p', 'muted devices-tile-desc', bridged.length ? '电脑端可直接远程操作已连接的安卓手机' : '在手机上打开 M-Weft 并登录同一账号，即自动连入'));
    tiles.append(wsTile, bridgeTile);
    hostCard.append(hostTop, tiles);
    wrap.append(hostCard);

    if (viewState.error) {
      wrap.append(node('p', 'form-error devices-status-msg', viewState.error));
    } else if (viewState.loading && !viewState.devices.length) {
      const loading = node('div', 'devices-loading');
      loading.append(WeftControls?.skeleton ? WeftControls.skeleton({ rows: 3 }) : node('p', 'muted', '正在读取设备列表…'));
      wrap.append(loading);
    } else {
      const active = viewState.devices.filter(isRecentlyActive);
      const history = viewState.devices.filter(d => !isRecentlyActive(d));

      const activeSec = node('section', 'devices-section');
      const activeHead = node('div', 'devices-section-head');
      activeHead.append(node('h2', '', `活跃设备`), node('span', 'devices-count', `${active.length}`));
      activeSec.append(activeHead);
      if (active.length) {
        const list = node('ul', 'devices-list');
        for (const d of active) list.append(renderDeviceRow(d));
        activeSec.append(list);
      } else {
        activeSec.append(node('p', 'muted devices-empty', '当前没有其他活跃设备。'));
      }
      wrap.append(activeSec);

      if (history.length) {
        const removable = history.filter(d => !d.isCurrent && (!d.hostOnly || (d.hostId && core.state.cloudAuth?.multiHostSupported)));
        const histSec = node('section', 'devices-section is-history');
        const histHead = node('div', 'devices-section-head');
        const histLeft = node('div', 'devices-section-title-group');
        histLeft.append(node('h2', '', '离线与历史设备'), node('span', 'devices-count', `${history.length}`));
        histHead.append(histLeft);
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
          histHead.append(cleanBtn);
        }
        histSec.append(histHead);

        const fold = node('details', 'devices-history-fold');
        if (history.length <= 8) fold.open = true;
        const summary = node('summary', 'devices-history-summary', history.length <= 8 ? '收起历史设备列表' : `展开查看全部 ${history.length} 台历史设备`);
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
      viewState = { loading: false, error: '', devices: [], hosts: [], sync: [], phoneBridge: { connected: false, devices: [] } };
      return reset(...args);
    },
  };
};
