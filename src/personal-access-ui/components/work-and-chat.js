globalThis.WeftUiComponents.factories.workAndChat = (core, ui) => {
  let toolbar, fold, subtitle, computer, folder, error, draftModes, handoff;
  const node = ui.element;
  const project = () => core.currentFolderProject?.();
  function selectLabel(control, label, icon) {if(control.dataset.label===label)return;control.dataset.label=label;
    control.replaceChildren(WeftIcons.create(icon,18),node('span','work-select-label',label),WeftIcons.create('chevron',16));control.title=label;}
  const button = (label, icon, action) => { const b = node('button', 'folder-pill work-select', label); b.type = 'button';
    b.setAttribute('aria-haspopup','menu');selectLabel(b,label,icon);b.onclick = () => Promise.resolve(action(b)).catch(cause => ui.toast(core.failureMessage(cause))); return b; };
  function computerName(id) { const row = core.workComputers().find(row => row.hostId === id); return row?.displayName || row?.name || core.state.hostName || '这台电脑'; }
  const CHAT_STARTERS = [
    { icon: 'plan', tone: 'blue', title: '理清思路与计划', desc: '把复杂想法拆解成清晰的执行步骤', prompt: '帮我把下面这件事拆解成清晰、可落地的行动步骤：' },
    { icon: 'search', tone: 'teal', title: '深度调研与总结', desc: '对比分析要点，提炼核心结论', prompt: '帮我系统分析并对比以下几个方向的优缺点：' },
    { icon: 'edit', tone: 'amber', title: '写作与润色表达', desc: '让文字更自然、准确、有说服力', prompt: '帮我润色并优化下面这段文字，让语气更自然清晰：' },
    { icon: 'mic', tone: 'violet', title: '开启拟人女声通话', desc: '直接开口免提聊，像真人一样自然应答', action: 'voice' },
  ];
  const WORK_STARTERS = [
    { icon: 'folder-open', tone: 'blue', title: '梳理项目结构', desc: '快速理解代码架构、核心入口与依赖', prompt: '帮我梳理这个项目的整体目录结构、核心模块和启动入口。' },
    { icon: 'code', tone: 'teal', title: '定位并修复问题', desc: '追踪报错根因并直接验证修复方案', prompt: '帮我排查下面这个问题，定位根本原因并修复验证：' },
    { icon: 'compose', tone: 'amber', title: '优化页面与体验', desc: '打磨视觉细节、布局响应与交互质感', prompt: '帮我审查当前页面的视觉和交互细节，并做一轮整体优化：' },
    { icon: 'terminal', tone: 'violet', title: '编写自动化脚本', desc: '批量处理文件、构建或重复性工作流', prompt: '帮我写一个稳定易用的脚本，自动完成以下任务：' },
  ];
  let welcomeModeRendered = '';
  function paintWelcomeStudio(working) {
    const intro = ui.byId('chat-intro');
    if (!intro) return;
    const modeKey = working ? 'work' : 'chat';
    if (!intro.querySelector('.welcome-emblem')) {
      const emblem = node('div', 'welcome-emblem');
      emblem.setAttribute('aria-hidden', 'true');
      emblem.append(node('span', 'wm-brand'));
      intro.prepend(emblem);
    }
    let sub = intro.querySelector('.welcome-subtitle');
    if (!sub) {
      sub = node('p', 'welcome-subtitle muted');
      intro.querySelector('h1')?.after(sub);
    }
    const h1 = intro.querySelector('h1');
    const hasDefaultWorkspace = core.state.personalCapabilities?.defaultWorkspace === 1;
    if (h1) h1.textContent = working ? (hasDefaultWorkspace ? '开始处理手头的事' : '选个文件夹，一起开工') : '今天，从哪里开始？';
    sub.textContent = working
      ? (hasDefaultWorkspace ? '已自动准备默认工作区，直接开口即可执行，也可随时切换项目目录' : '选定项目目录后，可直接读写代码、运行终端并审查变更')
      : '随时聊天、整理灵感，或切换工作模式让电脑帮你直接落地';
    let grid = intro.querySelector('.welcome-cards');
    if (!grid) {
      grid = node('div', 'welcome-cards');
      sub.after(grid);
    }
    if (welcomeModeRendered === modeKey && grid.children.length) return;
    welcomeModeRendered = modeKey;
    grid.replaceChildren();
    const list = working ? WORK_STARTERS : CHAT_STARTERS;
    for (const item of list) {
      const card = node('button', 'welcome-card');
      card.type = 'button';
      card.dataset.tone = item.tone;
      const badge = node('span', 'welcome-card-icon');
      badge.append(WeftIcons.create(item.icon, 18));
      const copy = node('span', 'welcome-card-copy');
      copy.append(node('strong', '', item.title), node('small', '', item.desc));
      card.append(badge, copy);
      card.addEventListener('click', () => {
        if (item.action === 'voice') {
          const trigger = ui.byId('voice-call-trigger');
          if (trigger && !trigger.disabled) trigger.click();
          else ui.openSettings?.('voice');
          return;
        }
        const field = ui.byId('message-text');
        if (!field || field.disabled) return;
        field.value = item.prompt;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.focus();
        try { field.setSelectionRange(field.value.length, field.value.length); } catch { /* ignore */ }
      });
      grid.append(card);
    }
  }
  function paintWorkMode() {
    if (!toolbar) return;
    const enabled = core.supportsWorkModes(), working = core.currentConversationMode() === 'work';
    draftModes.hidden = !enabled || !core.state.newConversation;
    const freshPage=!!core.state.newConversation;
    document.body.classList.toggle('new-conversation-page',freshPage);
    if(freshPage) paintWelcomeStudio(working);
    for (const b of draftModes.children) {
      const selected = b.dataset.draftMode === core.currentConversationMode();
      b.setAttribute('aria-selected', String(selected)); b.tabIndex = selected ? 0 : -1;
      b.disabled = !!core.state.submitting || !!core.state.unresolvedSubmission;
    }
    const newLabel = ui.byId('new-session').querySelector('.rail-new-label'); if (newLabel) newLabel.textContent = '新对话';
    ui.byId('new-session').setAttribute('aria-label','新建对话');
    const form = ui.byId('message-form');
    if (fold.nextSibling !== form) form.before(fold);
    const intro = ui.byId('chat-intro');
    if (intro) {
      const cards = intro.querySelector('.welcome-cards');
      if (cards) {
        if (draftModes.nextSibling !== cards) cards.before(draftModes);
      } else if (draftModes.parentElement !== intro) {
        intro.append(draftModes);
      }
    }
    const approval = ui.byId('approval-picker');
    if (approval.parentElement !== ui.byId('model-picker').parentElement) ui.byId('model-picker').before(approval);
    const fresh = core.state.newConversation, selected = project(), id = (fresh ? core.state.workDraftHostId : null) || core.currentExecutionComputer?.() || core.state.hostId;
    const choices = core.workComputers(), online = choices.filter(row => row.online);
    const showComputer = fresh && choices.length > 1;
    const sendingStarted = Boolean(core.state.submitting || core.state.unresolvedSubmission);
    const showToolbar = enabled && working && core.state.activeChatSource !== 'phone' && ((fresh && !sendingStarted) || !selected || !online.length);
    if (showToolbar) {
      selectLabel(computer,computerName(id),'desktop');computer.hidden = !showComputer;
      computer.disabled = !fresh || !choices.length; computer.setAttribute('aria-label', `电脑：${computerName(id)}`);
      selectLabel(folder,selected?.name || '选择项目或文件夹','folder');
      folder.setAttribute('aria-label', selected ? `项目或文件夹：${selected.name}` : '选择项目或文件夹');
      folder.title = selected ? `${selected.name}\n${selected.rootPath || selected.pathHint || ''}` : '选择项目或文件夹';
      folder.disabled = core.state.online === false || !!core.folderChoiceBusy?.();
      toolbar.classList.toggle('is-selected', Boolean(selected && online.length));
      error.textContent = !online.length ? '电脑不在线' : !selected ? '' : (selected.permission === 'write' ? '可读写 · 点击可更改' : '只读 · 点击可更改');
      toolbar.title = !online.length ? '电脑暂时不在线。连接后就能在文件夹里工作。' : '只在所选文件夹里工作，写入仍按权限设置确认。';
      error.hidden = !error.textContent;
    }
    fold.classList.toggle('is-open',showToolbar);fold.inert=!showToolbar;fold.setAttribute('aria-hidden',String(!showToolbar));
    const phone = core.state.activeChatSource === 'phone';
    const localDesktopSelf = Boolean(globalThis.weftmateDesktop) && !phone && (!id || id === core.state.hostId);
    subtitle.textContent = enabled || phone ? working ? ''
      : phone ? '手机自己答的' : localDesktopSelf ? '' : `由 ${computerName(id)} 回答` : '';
    subtitle.hidden = !subtitle.textContent;
    document.body.classList.toggle('work-mode-active', enabled && working);
    document.body.classList.toggle('work-modes-supported', enabled);
    paintHandoff();
  }
  function paintHandoff() {
    if (!handoff) return;
    const row=core.workHandoffs?.()[0]; handoff.hidden=!row;
    if (!row) {handoff.replaceChildren();delete handoff.dataset.signature;return;}
    const signature=JSON.stringify([core.approvalContext(),row,core.state.online]);
    if (handoff.dataset.signature===signature) return;
    handoff.dataset.signature=signature;
    const incoming=row.direction==='incoming';
    const labels={creating:'正在创建工作…',context:'正在接续文字上下文…',sending:'正在把原请求交给工作…',ready:'原请求已接续到工作',
      uncertain:'原请求是否送达还需核对。请查看工作记录，避免重复执行。',failed:'这次交接未完成。原请求仍保留在原对话中。'};
    const message=node('p','work-mode-hint',incoming&&row.stage==='ready'?'已接续原请求与最近文字对话。':labels[row.stage]);message.setAttribute('role','status');
    const actions=node('div','work-switch-actions');
    const action=(label,invoke)=>{const button=node('button','button secondary small',label);button.type='button';button.disabled=!!row.busy||core.state.online===false;
      button.onclick=()=>Promise.resolve(invoke()).catch(cause=>ui.toast(core.failureMessage(cause)));actions.append(button);};
    if (incoming || row.workExists) action(incoming?'返回原对话':row.stage==='ready'?'打开工作':'查看工作',()=>core.openWorkHandoff(row));
    if (!incoming && !['ready','failed','uncertain'].includes(row.stage)) action(row.busy?'正在交接…':'继续交接',()=>core.resumeWorkHandoff(row));
    if (['failed','uncertain'].includes(row.stage)) action('重新核对',()=>core.refreshWorkHandoffs());
    handoff.replaceChildren(message,actions);
    if (row.notice) handoff.append(node('p','form-error',row.notice));
    if (core.state.online===false) handoff.append(node('p','work-mode-hint','电脑暂时不在线，连接后可继续核对交接。'));
  }
  async function chooseFolder(trigger) {
    const entries = (core.state.projects || []).filter(row => !row.revoked && (!row.hostId || row.hostId === core.currentExecutionComputer?.() || row.hostId === core.state.hostId))
      .map(row => ({ name: row.name, icon: 'folder', checked: row.projectId === project()?.projectId, description: row.pathHint,
        action: async () => { await core.chooseFolderProject(row); paintWorkMode(); } }));
    if (!entries.length) entries.push({ name: core.state.projectsError ? '项目暂时无法读取' : '还没有项目或文件夹', disabled: true, icon: 'folder' });
    entries.push({ separator: true });
    if (globalThis.weftmateDesktop?.pickProjectFolder && !core.remoteComputerSelected?.()) entries.push({ name: '选择文件夹…', icon: 'folder-open', action: () => ui.folderChoice?.pick() });
    else entries.push({ name: '新文件夹请在电脑上添加', icon: 'desktop', disabled: true });
    entries.push({ name: '重新读取项目', icon: 'sync', action: async () => { await core.refreshSessionProjects(); return chooseFolder(trigger); } });
    WeftPopover.openMenu(trigger, entries, { label: '选择项目或文件夹' });
  }
  function renderWorkSwitch(context, row, target, locked = false) {
    target.classList.add('work-switch-host');
    const card = node('section', 'work-switch-card'); card.setAttribute('aria-label', '切换到工作'); card.dataset.workSwitch = row.approvalId;
    card.hidden = core.state.workProjectSelecting === row.approvalId;
    const heading=node('header','work-switch-heading'),copy=node('div','work-switch-copy');
    copy.append(node('h3', '', '这件事需要在电脑上做。要切换到工作吗？'));heading.append(WeftIcons.create('desktop',20),copy);card.append(heading);
    const hostId = core.currentExecutionComputer?.() || core.state.hostId, computers = core.workComputers(), online = computers.some(r => r.hostId === hostId && r.online);
    copy.append(node('p', 'muted', online ? `在 ${computerName(hostId)} 上接续原请求、当前附件和最近的文字对话，原消息保留。` : computers.length ? '需要一台在线的电脑' : '在电脑上安装 M-Weft，用同一账号登录，就能在电脑上做事。'));
    const choices = node('div', 'work-choice-list'); choices.setAttribute('role', 'radiogroup'); choices.setAttribute('aria-label', '选择项目或文件夹');
    let selected = project()?.projectId || core.defaultFolderProject?.()?.projectId || null;
    const projects = (core.state.projects || []).filter(r => !r.revoked && (!r.hostId || r.hostId === hostId));
    if (!projects.some(p => p.projectId === selected)) selected = projects[0]?.projectId || null;
    const controls = [];
    const choose = (p) => { selected = p.projectId; for (const b of controls) b.setAttribute('aria-checked', String(b.dataset.projectId === selected)); };
    if (computers.length > 1) {
      const hostChoices = node('div', 'work-choice-list'); hostChoices.setAttribute('aria-label', '电脑');
      for (const host of computers) { const b = node('button', 'work-choice', host.displayName || host.name); b.type = 'button'; b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(host.hostId === hostId)); b.disabled = host.hostId !== hostId || !host.online;
        b.append(node('small', 'muted', !host.online ? '不在线' : host.hostId !== hostId ? '这段对话由另一台电脑回答' : '这段对话所在的电脑')); hostChoices.append(b); }
      card.append(hostChoices);
    }
    for (const p of projects) { const b = node('button', 'work-choice', p.name); b.type = 'button'; b.setAttribute('role', 'radio'); b.dataset.projectId = p.projectId;
      b.setAttribute('aria-checked', String(p.projectId === selected)); b.disabled = locked || !online; b.onclick = () => choose(p); b.prepend(WeftIcons.create('folder', 18)); controls.push(b); choices.append(b); }
    if (!projects.length) choices.append(node('p', 'muted', '先在这台电脑上添加项目或文件夹。'));
    if (globalThis.weftmateDesktop?.pickProjectFolder && !core.remoteComputerSelected?.()) {
      const pick = node('button', 'button secondary', '选择文件夹…'); pick.type = 'button'; pick.disabled = locked || !online;
      pick.onclick = async () => { core.state.workProjectSelecting=row.approvalId;card.hidden=true;
        try { await ui.folderChoice.pickWorkProject(chosen => {if(chosen&&core.approvalContextCurrent(context))core.rememberFolder(chosen.projectId);}); }
        finally {core.state.workProjectSelecting=null;const bar=ui.byId('approval-bar');delete bar.dataset.workSignature;
          for(const child of bar.children)delete child.dataset.signature;ui.renderConversationApprovals();} }; choices.append(pick);
    }
    card.append(node('p','work-switch-label','选择项目或文件夹'),choices);
    const actions = node('div', 'work-switch-actions'), status = node('p', 'form-error'); status.setAttribute('role', 'status'); status.hidden = true;
    const later = node('button', 'button secondary', '先不用'); later.type = 'button'; later.disabled = locked;
    later.onclick = () => core.submitApproval(core.approvalContext(), row, 'rejected');
    const start = node('button', 'button primary', '切换到工作'); start.type = 'button'; start.disabled = locked || !online || !selected;
    start.onclick = async () => { start.disabled = later.disabled = true;
      try { await core.switchConversationWork(context, row, selected); } catch (cause) { status.textContent = core.failureMessage(cause); status.hidden = false; ui.toast(status.textContent); }
      finally {if(card.isConnected){start.disabled=locked||!online||!selected;later.disabled=locked;}} };
    actions.append(later, start);
    if (online && typeof core.saveWorkSwitchMode === 'function') {
      const seamless = node('button', 'button secondary work-switch-seamless', '改用无感切换');
      seamless.type = 'button';
      seamless.disabled = locked;
      seamless.onclick = async () => {
        seamless.disabled = start.disabled = later.disabled = true;
        try {
          await core.saveWorkSwitchMode('seamless');
          await core.submitApproval(core.approvalContext(), row, 'rejected');
          ui.toast?.('已切为无感切换，之后在对话中可直接调用电脑工具');
        } catch (cause) {
          status.textContent = core.failureMessage?.(cause) || '切换方式未保存，请重试。';
          status.hidden = false;
          ui.toast?.(status.textContent);
        } finally {
          if (card.isConnected) {
            seamless.disabled = locked;
            start.disabled = locked || !online || !selected;
            later.disabled = locked;
          }
        }
      };
      actions.prepend(seamless);
    }
    if (!online && core.offlineWorkReady?.()) { start.hidden=true;const queue=node('button','button primary','交给电脑，上线后做');queue.type='button';
      queue.onclick=()=>core.openOfflineWorkMode(core.conversationTasks.entries.get(row.taskId)?.task?.sourceText || ui.readMessageDraft());actions.append(queue); }
    if (!computers.length) {const add=node('button','button secondary','添加电脑');add.type='button';add.onclick=()=>ui.openSettings('devices');actions.prepend(add);}
    card.append(status, actions); target.replaceChildren(card); return card;
  }
  function mountWorkMode() {
    const rail=ui.byId('session-rail'),navigation=ui.fixedPageNavigation?.(),top=rail.querySelector('.rail-top'),search=rail.querySelector('.search-entry');
    if(navigation){const memory=ui.byId('rail-memory');memory.hidden=false;navigation.prepend(memory);navigation.setAttribute('aria-label','记忆、设备与健康');}
    const brand=ui.byId('rail-brand-row'),brandActions=ui.byId('rail-brand-actions');
    if(search){search.setAttribute('aria-label','搜索');search.title='搜索 · Ctrl K';brandActions.append(search);}
    const notices=node('button','rail-brand-notices');notices.type='button';notices.setAttribute('aria-label','通知与提醒');notices.setAttribute('aria-haspopup','dialog');notices.setAttribute('aria-expanded','false');notices.title='通知与提醒';notices.append(WeftIcons.create('bell',18));brandActions.append(notices);
    const badge=node('span','rail-brand-badge');notices.append(badge);
    const muteKey=()=>`weftmate:mute-notice-badge:${core.state.account?.ownerId??core.state.ownerId??'default'}`;
    const isBadgeMuted=()=>{try{return globalThis.localStorage?.getItem(muteKey())==='1';}catch{return false;}};
    const setBadgeMuted=muted=>{try{if(muted)globalThis.localStorage?.setItem(muteKey(),'1');else globalThis.localStorage?.removeItem(muteKey());}catch{/* ignore */}};
    const effectiveUnread=()=>{
      if(isBadgeMuted())return 0;
      const act=core.activity;if(!act)return 0;
      if(Array.isArray(act.items)&&act.items.length){
        const important=act.items.filter(row=>!row.read&&(row.state==='pending'||!String(row.type||'').startsWith('system.'))).length;
        return Math.max(act.actionableCount||0,important);
      }
      return act.actionableCount||act.unreadCount||0;
    };
    let noticePopover=null,noticeSettings=null,noticeSettingsLoading=false,noticeSaving=false;
    const desktopAlertsActive=s=>Boolean(s&&!s.dndEnabled&&(['sound','notify'].includes(s.approval)||['sound','notify'].includes(s.task)));
    const shortTime=iso=>{if(!iso)return '';const d=new Date(iso);if(Number.isNaN(d.getTime()))return '';const now=new Date();const sameDay=d.toDateString()===now.toDateString();return sameDay?d.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}):d.toLocaleDateString('zh-CN',{month:'numeric',day:'numeric'});};
    const closeNoticesPopover=(restore=false)=>{
      if(!noticePopover||noticePopover.hidden)return;
      noticePopover.hidden=true;notices.setAttribute('aria-expanded','false');
      if(restore)notices.focus();
    };
    const renderNoticesPopover=()=>{
      if(!noticePopover||noticePopover.hidden)return;
      const head=node('div','rail-notices-head');
      const title=node('strong','','通知');
      const headActions=node('div','rail-notices-head-actions');
      const markAll=node('button','rail-notices-link','全部已读');markAll.type='button';
      markAll.disabled=!(core.activity?.unreadCount>0)||!core.activity?.snapshotCursor;
      markAll.onclick=async()=>{markAll.disabled=true;try{await core.markAllActivityRead();paintBadge();renderNoticesPopover();}catch(cause){ui.toast(core.failureMessage(cause));}};
      const openSettings=node('button','icon-button rail-notices-gear');openSettings.type='button';openSettings.setAttribute('aria-label','通知设置');openSettings.title='通知设置';openSettings.append(WeftIcons.create('settings',15));
      openSettings.onclick=()=>{closeNoticesPopover();ui.openSettings?.('notifications');};
      headActions.append(markAll,openSettings);head.append(title,headActions);

      const controls=node('div','rail-notices-toggles');
      const makeSwitchRow=(label,desc,checked,disabled,onToggle)=>{
        const row=node('label','rail-notice-toggle-row');
        const copy=node('span','rail-notice-toggle-copy');
        copy.append(node('span','rail-notice-toggle-title',label),node('small','muted',desc));
        const sw=node('span','rail-notice-switch');
        const input=document.createElement('input');input.type='checkbox';input.checked=checked;input.disabled=disabled;
        input.addEventListener('change',()=>void onToggle(input.checked));
        const slider=node('span','rail-notice-switch-track');
        sw.append(input,slider);row.append(copy,sw);return row;
      };
      const alertsOn=desktopAlertsActive(noticeSettings);
      const alertsDesc=noticeSettingsLoading?'正在读取当前提醒规则…':alertsOn?'待审批、提问和任务完成会弹窗提醒':'已静默，不弹出桌面提醒';
      controls.append(makeSwitchRow('桌面弹窗提醒',alertsDesc,alertsOn,noticeSettingsLoading||noticeSaving,async next=>{
        noticeSaving=true;renderNoticesPopover();
        try{
          const patch=next
            ?{dndEnabled:false,approval:'sound',question:'notify',task:'notify',reminder:'sound',memory:'notify',system:'activity'}
            :{dndEnabled:false,approval:'activity',question:'activity',task:'activity',reminder:'activity',memory:'activity',memoryReport:'activity',system:'activity'};
          const res=await core.saveNotificationSettings(patch);
          noticeSettings=res?.settings||noticeSettings;
          ui.toast?.(next?'已开启桌面弹窗提醒':'已设为静默，不再弹窗打扰');
        }catch(cause){ui.toast?.(core.failureMessage(cause));}
        finally{noticeSaving=false;renderNoticesPopover();}
      }));
      const badgeOn=!isBadgeMuted();
      controls.append(makeSwitchRow('铃铛未读红点',badgeOn?'有待处理或新消息时显示提示点':'已隐藏红点，不再提示未读',badgeOn,false,next=>{
        setBadgeMuted(!next);paintBadge();renderNoticesPopover();
      }));

      const listWrap=node('div','rail-notices-list');
      const items=(core.activity?.items||[]).slice(0,6);
      if(core.activity?.loading&&!items.length){
        listWrap.append(node('p','muted rail-notices-empty','正在读取通知…'));
      }else if(!items.length){
        listWrap.append(node('p','muted rail-notices-empty','暂时没有通知记录'));
      }else{
        for(const item of items){
          const row=node('button',`rail-notice-item${item.read?' is-read':' is-unread'}`);row.type='button';
          const topLine=node('div','rail-notice-item-top');
          const itemTitle=node('strong','',item.title||'通知');
          const time=node('span','rail-notice-time',shortTime(item.at));
          topLine.append(itemTitle,time);
          row.append(topLine);
          if(item.summary)row.append(node('p','rail-notice-summary',item.summary));
          row.onclick=async()=>{
            closeNoticesPopover();
            try{
              if(item.actions?.[0])await core.activityAction(item,item.actions[0]);
              else if(!item.read)await core.markActivityRead(item);
            }catch(cause){ui.toast?.(core.failureMessage(cause));}
          };
          listWrap.append(row);
        }
      }

      const foot=node('div','rail-notices-foot');
      const allBtn=node('button','rail-notices-link','查看全部记录');allBtn.type='button';
      allBtn.onclick=()=>{closeNoticesPopover();void ui.openActivity?.();};
      foot.append(allBtn);

      noticePopover.replaceChildren(head,controls,listWrap,foot);
    };
    const openNoticesPopover=async()=>{
      if(!noticePopover){
        noticePopover=node('section','rail-notices-popover');noticePopover.id='rail-notices-popover';
        noticePopover.setAttribute('role','dialog');noticePopover.setAttribute('aria-label','通知与提醒');noticePopover.hidden=true;
        document.body.append(noticePopover);
        document.addEventListener('pointerdown',event=>{
          if(!noticePopover||noticePopover.hidden)return;
          if(noticePopover.contains(event.target)||notices.contains(event.target))return;
          closeNoticesPopover();
        },true);
        document.addEventListener('keydown',event=>{if(event.key==='Escape'&&noticePopover&&!noticePopover.hidden){event.stopPropagation();closeNoticesPopover(true);}});
        document.addEventListener('weftmate:fixed-page',()=>closeNoticesPopover());
      }
      if(!noticePopover.hidden){closeNoticesPopover();return;}
      const rect=notices.getBoundingClientRect();
      noticePopover.style.top=`${Math.round(rect.bottom+8)}px`;
      noticePopover.style.left=`${Math.max(10,Math.min(Math.round(rect.left-12),Math.max(10,window.innerWidth-356)))}px`;
      noticePopover.hidden=false;notices.setAttribute('aria-expanded','true');
      noticeSettingsLoading=!noticeSettings;renderNoticesPopover();
      await Promise.allSettled([
        core.readActivity?.(),
        core.loadNotificationSettings?.().then(res=>{if(res?.settings)noticeSettings=res.settings;}),
      ]);
      noticeSettingsLoading=false;paintBadge();renderNoticesPopover();
    };
    notices.onclick=()=>void openNoticesPopover();
    const paintBadge=()=>{const count=effectiveUnread();badge.hidden=!count;badge.textContent=count>99?'99+':String(count);notices.setAttribute('aria-description',count?`${count} 条未读`:'');notices.hidden=core.state.personalCapabilities?.activity!==1;};
    const activityBadge=ui.renderActivityBadge,activityPaint=ui.renderActivity,resetId=ui.resetIdentityControls;
    ui.renderActivityBadge=(...args)=>{activityBadge?.(...args);paintBadge();renderNoticesPopover();};
    ui.renderActivity=(...args)=>{activityPaint?.(...args);paintBadge();renderNoticesPopover();};
    if(resetId)ui.resetIdentityControls=(...args)=>{closeNoticesPopover();noticeSettings=null;return resetId(...args);};
    paintBadge();
    rail.prepend(brand);brand.after(top);if(navigation){navigation.classList.add('shell-navigation');top.after(navigation);}
    draftModes=node('div','rail-mode-switch conversation-mode-switch');draftModes.setAttribute('role','tablist');draftModes.setAttribute('aria-label','新对话模式');
    for(const [mode,label,icon] of [['chat','对话','chat'],['work','工作','folder']]) {const b=node('button','',label);b.type='button';b.dataset.mode=mode;b.setAttribute('role','tab');b.prepend(WeftIcons.create(icon,16));draftModes.append(b);}
    for (const b of draftModes.children) {
      b.dataset.draftMode = b.dataset.mode; delete b.dataset.mode;
      b.setAttribute('aria-label', `新对话：${b.dataset.draftMode === 'work' ? '工作' : '对话'}`);
      b.setAttribute('aria-controls', 'conversation-pane');
      b.onclick = async () => { if(core.currentConversationMode()===b.dataset.draftMode)return;core.cancelNextSuggestions?.();
        const draft=ui.readMessageDraft();
        try {await (b.dataset.draftMode==='work'?core.startNewWork():core.startNewConversation());
          if(draft){ui.byId('message-text').value=draft;ui.updateAvailability();}}
        catch(cause){ui.toast(core.failureMessage(cause));} };
    }
    draftModes.onkeydown = event => { if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return; event.preventDefault();
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - [...draftModes.children].indexOf(document.activeElement);
      draftModes.children[index]?.focus(); draftModes.children[index]?.click(); };
    ui.byId('approval-picker').before(draftModes);
    fold=node('div','work-mode-fold');const clip=node('div','work-mode-clip');fold.append(clip);
    toolbar = node('div', 'work-mode-toolbar'); toolbar.setAttribute('aria-label', '工作电脑与文件夹');clip.append(toolbar);
    computer = button('电脑', 'desktop', trigger => WeftPopover.openMenu(trigger, core.workComputers().map(row => ({ name: row.displayName || row.name, icon: 'desktop',
      checked: row.hostId === core.state.workDraftHostId, description: row.online ? '在线' : '不在线', disabled: !row.online,
      action: () => core.chooseWorkComputer(row.hostId) })), { label: '选择电脑' }));
    folder = button('选择项目或文件夹', 'folder', chooseFolder); ui.bindWorkspaceInfo(folder, () => ({title:project()?.name || '选择项目或文件夹',project:project()})); error = node('p', 'work-mode-hint'); error.setAttribute('role', 'status');
    toolbar.append(computer, folder, error); ui.byId('message-form').querySelector('.composer-actions').before(fold);
    subtitle = node('p', 'conversation-mode-subtitle'); subtitle.setAttribute('role', 'status'); ui.byId('assistant-title').after(subtitle);
    handoff=node('section','work-handoff');handoff.setAttribute('aria-label','对话与工作交接');handoff.hidden=true;ui.byId('message-form').before(handoff);
    const update = ui.updateAvailability; ui.updateAvailability = (...args) => { const result = update(...args); paintWorkMode(); return result; };
    const paint = ui.paintSelectedSession; ui.paintSelectedSession = (...args) => { const result = paint(...args); paintWorkMode(); return result; };
    paintWorkMode();
  }
  return { mountWorkMode, paintWorkMode, renderWorkSwitch };
};
