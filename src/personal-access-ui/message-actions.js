/* Shared presentation for desktop, remote web and Android's interface bundle. */
(() => {
  const el = (tag, cls = '', text = '') => { const node = document.createElement(tag); node.className = cls; node.textContent = text; return node; };
  const button = (name, icon, action) => {
    const node = el('button', 'message-action'); node.type = 'button'; node.title = name; node.setAttribute('aria-label', name);
    if (globalThis.WeftIcons && icon) node.append(WeftIcons.create(icon, 16)); else node.textContent = name;
    node.addEventListener('click', action); return node;
  };
  function create({ core, draft, selectSession, copy, save, notice, events, sessionId, title, localEvents }) {
    const versions = new Map(), sources = new Map(), timeZones = new Map(), timeUpdates = new WeakMap(), touchRows = new WeakSet();
    const defaultTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, timeFormats = new Map();
    let timingCache;
    function formatsFor(zone) {
      if (!timeFormats.has(zone)) timeFormats.set(zone, {
        day: new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}),
        today: new Intl.DateTimeFormat('zh-CN',{timeZone:zone,hour:'numeric',minute:'2-digit',hourCycle:'h23'}),
        older: new Intl.DateTimeFormat('zh-CN',{timeZone:zone,year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'2-digit',hourCycle:'h23'}),
      });
      return timeFormats.get(zone);
    }
    function timedHistory(id, logical) {
      const history = logical && core.state.chatWindow?.events
        ? [...core.state.chatWindow.events.values()].filter(item=>item.sourceRef?.sessionId===id).map(item=>({...item,seq:item.sourceRef.seq}))
        : (events?.() || []).filter(item=>!(item.sourceRef?.sessionId || item.sessionId) || (item.sourceRef?.sessionId || item.sessionId)===id);
      const signature=JSON.stringify(history.map(item=>[item.seq,item.type,item.at,item.time,item.createdAt]));
      if (timingCache?.id !== id || timingCache.signature !== signature)
        timingCache={id,signature,ordered:history.slice().sort((a,b)=>a.seq-b.seq),durations:new Map()};
      return timingCache;
    }
    let selection = '', selectionRow = null, lastIdentity, openMenuClose;
    const selectionChanged = () => {
      const value = window.getSelection(), row = value?.anchorNode?.parentElement?.closest('.message.assistant');
      selection = row && row.contains(value.focusNode) ? value.toString().trim() : ''; selectionRow = selection ? row : null;
      for (const node of document.querySelectorAll('[data-message-quote]')) node.hidden = node.closest('.message') !== selectionRow;
    };
    document.addEventListener('mouseup', selectionChanged); document.addEventListener('keyup', selectionChanged);
    async function guarded(action) {
      try { await action(); } catch (error) { notice(error.code ? core.sessionLifecycleMessage?.(error) : error.message || '操作未完成，请重试'); }
    }
    function modal(name, trigger) {
      const dialog = el('dialog', 'message-action-dialog'); dialog.setAttribute('aria-label', name);
      const heading = el('h2', '', name), close = button('关闭', 'deny', () => dialog.close());
      close.classList.add('message-dialog-close'); dialog.append(heading, close); document.body.append(dialog);
      dialog.addEventListener('close', () => { dialog.remove(); (trigger?.isConnected ? trigger : draft())?.focus({ preventScroll: true }); }, { once: true });
      dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation(); });
      dialog.showModal(); return dialog;
    }
    function menu(trigger, entries) {
      openMenuClose?.(false);
      const protect = values => values.map(entry => ({...entry,
        ...(entry.action ? {action:item => guarded(() => entry.action(item))} : {}),
        ...(entry.children ? {children:async () => protect(await entry.children())} : {})}));
      const popup=WeftPopover.openMenu(trigger,protect(entries),{onClose:()=>{openMenuClose=null}});
      popup.menu.classList.add('message-action-menu'); openMenuClose=popup.close;
    }
    const writeCopy = async text => {
      if (copy) await copy(text); else await navigator.clipboard.writeText(text);
      notice('已复制');
    };
    const identity = () => `${core.state.ownerId}:${core.state.identityGeneration}`;
    async function resolveSource(id, event) {
      const key = `${identity()}:${id}`;
      if (!sources.has(key)) sources.set(key, core.messageSource(id, event).catch(() => ({ kind: 'side', sessionId: id })));
      return sources.get(key);
    }
    async function regenerate(id, event, model, trigger) {
      await core.branchMessage(id, event, 'regenerate', null, model, crypto.randomUUID()); versions.clear();
      notice('已创建新版本并重新生成');
    }
    async function editUserMessage(id, event, trigger) {
      const value = await core.completeMessageEvent(id, event);
      const dialog = modal('编辑并重发', trigger), captured = identity();
      const field = el('textarea', 'message-edit-text');
      field.value = value.data?.text || '';
      field.rows = Math.min(10, Math.max(3, field.value.split('\n').length + 1));
      const status = el('p', 'message-action-status'); status.setAttribute('role', 'status');
      const actions = el('div', 'message-dialog-actions');
      const cancelBtn = button('取消', null, () => dialog.close()); cancelBtn.classList.add('button', 'secondary', 'small');
      const submitBtn = button('保存并重发', null, () => void (async () => {
        const nextText = field.value.trim();
        if (!nextText) { status.textContent = '消息内容不能为空'; field.focus(); return; }
        submitBtn.disabled = cancelBtn.disabled = true; status.textContent = '正在重发…';
        try {
          await core.branchMessage(id, event, 'edit', nextText, null, crypto.randomUUID());
          versions.clear();
          if (dialog.isConnected) dialog.close();
          notice('已按新内容重发');
        } catch (err) {
          if (dialog.isConnected && identity() === captured) {
            status.textContent = err?.message || '重发失败，请重试';
            submitBtn.disabled = cancelBtn.disabled = false;
          }
        }
      })()); submitBtn.classList.add('message-action-primary');
      actions.append(cancelBtn, submitBtn);
      dialog.append(field, status, actions);
      field.focus(); field.setSelectionRange(field.value.length, field.value.length);
    }
    async function recallUserMessage(id, event) {
      const value = await core.completeMessageEvent(id, event);
      const branch = await core.recallMessage(id, event, crypto.randomUUID());
      if (!branch) return;
      versions.clear();
      const restored = typeof branch.text === 'string' && branch.text ? branch.text : (value.data?.text || '');
      const field = draft();
      if (field && restored) {
        field.value = restored;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.focus();
      }
      notice('已撤回消息，文字已放回输入框');
    }
    function openFeedback(trigger, id = sessionId(), local = false) {
      const dialog = modal('反馈问题', trigger), captured = identity();
      dialog.classList.add('problem-feedback-dialog');
      const form = el('div'), previewPage = el('div'); previewPage.hidden = true;
      form.append(el('p', 'muted', '先写下问题，再核对完整预览。确认后会发送为 GitHub 问题单。'));
      const label = el('label', '', '哪里不对（必填）'), note = el('textarea', 'message-edit-text');
      note.id = 'problem-feedback-description'; note.maxLength = 3000; note.required = true; note.placeholder = '用一两句话说明发生了什么、你希望怎样'; label.htmlFor = note.id;
      form.append(label, note);
      const option = (text, checked) => { const label = el('label', 'feedback-option'), input = el('input'); input.type = 'checkbox'; input.classList.add('settings-switch'); input.checked = checked; label.append(input, document.createTextNode(text)); form.append(label); return input; };
      const diagnostic = option('附上诊断摘要', true); form.append(el('p', 'muted feedback-option-help', '摘要不含对话正文与密钥。'));
      const conversation = option('附上这段对话', false); conversation.disabled = !id;
      const warning = el('div', 'feedback-conversation-warning'); warning.hidden = true; warning.setAttribute('role', 'alert');
      warning.append(el('p', '', '这会包含这段对话的内容。请确认你愿意发送，预览中还可以核对。'));
      let conversationConfirmed = false;
      const include = button('确认附上对话', null, () => { conversationConfirmed = true; warning.hidden = true; });
      const cancel = button('不附对话', null, () => { conversation.checked = false; conversationConfirmed = false; warning.hidden = true; });
      for(const control of [include,cancel])control.classList.add('button','secondary','small');warning.append(include, cancel); form.append(warning);
      conversation.addEventListener('change', () => { conversationConfirmed = false; warning.hidden = !conversation.checked; });
      const status = el('p', 'message-action-status'); status.setAttribute('role', 'status');
      const error = value => { status.textContent = value; status.classList.toggle('feedback-error', !!value); };
      let payload, sending = false;
      const next = button('查看完整预览', null, () => void (async () => {
        if (conversation.checked && !conversationConfirmed) { warning.hidden = false; include.focus(); return; }
        if (!note.value.trim()) { error('请用一两句话说明哪里不对。'); note.focus(); return; }
        next.disabled = true; error('正在准备预览…'); status.classList.remove('feedback-error');
        try {
          const summary = diagnostic.checked ? await core.feedbackDiagnostic() : '';
          const loaded = conversation.checked ? (local ? await localEvents(id) : await core.conversationExportEvents(id)) : null;
          if (!dialog.isConnected || identity() !== captured) return;
          payload = core.feedbackPreview(note.value, summary, loaded ? core.messageExport(loaded, title?.() || 'M-Weft 对话') : '');
          previewTitle.textContent = payload.title; previewBody.textContent = payload.body;
          form.hidden = true; previewPage.hidden = false; error(''); confirm.focus();
        } catch (e) { error(e.message); } finally { next.disabled = false; }
      })()); next.classList.add('message-action-primary'); form.append(next);
      previewPage.append(el('p', 'muted', '以下标题与正文就是将发送的全部内容。可能会公开，请仔细核对。'));
      const preview = el('div', 'message-export-preview'); preview.setAttribute('role', 'region'); preview.setAttribute('aria-label', '反馈完整预览');
      const previewTitle = el('pre', 'feedback-preview-title'), previewBody = el('pre'); previewTitle.setAttribute('aria-label', '问题单标题'); previewBody.setAttribute('aria-label', '问题单正文'); preview.append(previewTitle, previewBody); previewPage.append(preview);
      const actions = el('div', 'message-dialog-actions');
      const back = button('返回修改', null, () => { form.hidden = false; previewPage.hidden = true; error(''); note.focus(); });
      const copyContent = button('复制内容', 'copy', () => void guarded(async () => { await writeCopy(payload.title + '\n\n' + payload.body); status.textContent = '已复制，可以自行保存。'; status.classList.remove('feedback-error'); }));
      copyContent.append(document.createTextNode('复制内容'));for(const control of [back,copyContent])control.classList.add('button','secondary','small');
      const confirm = button('确认发送', null, () => void (async () => {
        if (sending || identity() !== captured) return; sending = true; confirm.disabled = back.disabled = true; error('正在发送…'); status.classList.remove('feedback-error');
        try {
          const result = await core.sendProblemFeedback(payload);
          if (!dialog.isConnected || identity() !== captured) return;
          status.textContent = `已发送，问题单 #${result.number}${result.recordWarning ? '；本机记录未保存，请记下编号。' : '。'}`; status.classList.remove('feedback-error');
          confirm.hidden = true; back.hidden = true;
        } catch (e) { error(core.feedbackError(e)); } finally { sending = false; confirm.disabled = back.disabled = false; }
      })()); confirm.classList.add('message-action-primary'); actions.append(back, copyContent, confirm); previewPage.append(actions);
      dialog.append(form, previewPage, status); note.focus(); return dialog;
    }
    async function sentFeedback(trigger) {
      const dialog = modal('我发过的反馈', trigger), captured = identity();
      const content = el('div'); dialog.append(content); content.append(el('p', 'muted', '正在读取…'));
      try { const rows = await core.readSentFeedback(); if (!dialog.isConnected || captured !== identity()) return; content.replaceChildren();
        if (!rows.length) content.append(el('p', 'muted', '还没有发出的反馈。发送成功后会在这里留下编号。'));
        for (const row of rows.slice().reverse()) { const item = el('div', 'feedback-sent-row'); item.append(el('p', '', row.title), el('small', 'muted', `${new Intl.DateTimeFormat('zh-CN', {month:'numeric',day:'numeric',hour:'numeric',minute:'2-digit'}).format(new Date(row.at))} · #${row.number}`)); content.append(item); }
      } catch { content.replaceChildren(el('p', 'muted', '记录暂时无法读取，请重新打开。')); }
    }
    function quote(row) {
      if (!selection || selectionRow !== row) { notice('先选中一段回复文字'); return; }
      const field = draft(); field.value = `${selection.split('\n').map(line => '> ' + line).join('\n')}\n\n${field.value}`;
      field.dispatchEvent(new Event('input', { bubbles: true })); field.focus();
      let block = document.querySelector('.composer-message-quote');
      if (!block) { block = el('blockquote', 'composer-message-quote'); block.setAttribute('aria-label', '已引用回复'); field.parentElement.prepend(block); }
      block.textContent = selection; window.getSelection()?.removeAllRanges(); selectionChanged();
    }
    async function download(blob, name) {
      if (save) { try { return await save(blob, name); } catch { throw new Error('文件未保存，请重新登录或重试。'); } }
      const link = el('a'); const url = URL.createObjectURL(blob); link.href = url; link.download = name;
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    function exportCanvas(markdown, theme) { return WeftContent.exportCanvas(markdown, theme); }
    async function exportConversation(id, trigger, local = false) {
      const captured = identity(), dialog = modal('分享 / 导出对话', trigger);
      const status = el('p', 'message-action-status', '正在读取完整对话…'); status.setAttribute('role', 'status'); dialog.append(status);
      const loaded = local ? await localEvents(id) : await core.conversationExportEvents(id);
      if (!dialog.isConnected || identity() !== captured) { dialog.close(); return; }
      const options = el('div', 'message-export-options'), format = el('select'); format.setAttribute('aria-label', '导出格式');
      for (const [value, text] of [['markdown','Markdown 文件'],['light','PNG 长图 · 浅色'],['dark','PNG 长图 · 深色']]) { const option = el('option', '', text); option.value = value; format.append(option); }
      const tools = el('input'); tools.type = 'checkbox'; const label = el('label'); label.append(tools, document.createTextNode('包含工具步骤'));
      const preview = el('div', 'message-export-preview'); preview.setAttribute('role', 'region'); preview.setAttribute('aria-label', '导出预览');
      const submit = button('导出文件', null, () => {}); let markdown, canvas;
      submit.classList.add('message-action-primary');
      let exportRevision = 0;
      const render = async () => {
        const revision = ++exportRevision; submit.disabled = true;
        markdown = core.messageExport(loaded, title?.() || 'M-Weft 对话', tools.checked); preview.replaceChildren(); canvas = null;
        try { if (format.value === 'markdown') preview.append(el('pre', '', markdown)); else { const result = await exportCanvas(markdown, format.value); if(revision!==exportRevision || !dialog.isConnected)return; canvas = result; preview.append(canvas); }
          submit.disabled = false; status.textContent = '已隐藏凭据与本机路径。请核对预览；附件只列名称，不嵌入原件。';
        } catch (error) { submit.disabled = true; status.textContent = error.message; }
      };
      format.addEventListener('change', render); tools.addEventListener('change', render);
      submit.addEventListener('click', () => void guarded(async () => {
        if (identity() !== captured) { dialog.close(); return; }
        const blob = canvas ? await new Promise(resolve => canvas.toBlob(resolve, 'image/png')) : new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
        if (!blob) throw new Error('长图无法生成，请选择文字文件');
        if (identity() !== captured) { dialog.close(); return; }
        const result = await download(blob, `M-Weft-对话.${canvas ? 'png' : 'md'}`);
        status.textContent = result?.canceled ? '已取消导出' : result?.exported ? '导出文件已保存' : result?.pending ? '请在系统窗口选择保存位置' : '导出文件已准备';
      }));
      options.append(format, label); dialog.append(options, preview, submit); render(); WeftPopover.bindSettingsSelect?.(format);
    }
    async function versionBar(row, id, event) {
      const key = `${identity()}:${id}`;
      if (!versions.has(key)) versions.set(key, core.accessApi(`/sessions/${encodeURIComponent(id)}/message-branches`).catch(() => ({ groups: [] })));
      const payload = await versions.get(key); if (!row.isConnected || row.querySelector('.message-versions') || !Array.isArray(payload.groups)) return;
      for (const group of payload.groups) {
        const version = group.versions.find(item => item.sessionId === id);
        const role = group.action === 'edit' ? 'user.message' : 'assistant.message';
        if (event.type !== role || (version.anchorSeq !== undefined ? event.seq !== version.anchorSeq :
            [...events()].filter(item => item.type === role && item.seq > version.afterSeq).sort((a,b) => a.seq-b.seq)[0]?.seq !== event.seq)) continue;
        const current = group.versions.indexOf(version), bar = el('div', 'message-versions'); bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', group.action === 'edit' ? '消息版本' : '回复版本');
        const previous = button('上一版', 'back', () => void guarded(() => selectSession(group.versions[current - 1].sessionId)));
        const next = button('下一版', 'right', () => void guarded(() => selectSession(group.versions[current + 1].sessionId)));
        previous.disabled = current === 0; next.disabled = current === group.versions.length - 1;
        bar.append(previous, el('span', '', `第 ${current + 1} / ${group.versions.length} 版`), next); row.append(bar);
      }
    }
    function bind(row, event, id = event.sourceRef?.sessionId || sessionId(), { local = false } = {}) {
      const immutable=event.data?.phoneSource===true;
      if (event.sourceRef?.kind === 'native') event = { ...event, seq: event.sourceRef.seq };
      if (!id || !['user.message', 'assistant.message'].includes(event.type) || !event.data?.text) return;
      if (event.type === 'assistant.message' && globalThis.WeftTimeline?.isFinalReply &&
          !WeftTimeline.isFinalReply(timedHistory(id,!!event.sourceRef?.sessionId).ordered,event,core.conversationRunning?.(id))) {
        row.querySelector('.message-actions')?.remove(); row.querySelector('.message-versions')?.remove(); return;
      }
      if (row.querySelector('.message-actions')) {
        if(row.matches(':hover,:focus-within,.actions-visible'))timeUpdates.get(row)?.();
        return;
      }
      row.tabIndex=0;row.setAttribute('role','group');if(!row.hasAttribute('aria-label'))row.setAttribute('aria-label',`${event.type==='user.message'?'我的消息':'助手消息'}：${Array.from(event.data.text).slice(0,80).join('')}`);
      const bar = el('div', 'message-actions'); bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', event.type === 'user.message' ? '自己的消息操作' : '回复操作');
      const copyMessage = async format => { const value = local ? event : await core.completeMessageEvent(id, event);
        return writeCopy(format === 'plain' ? WeftUiCore.messagePlainText(value.data.text) : value.data.text); };
      const copyButton = button(event.type === 'user.message' ? '复制消息' : '复制回复', 'copy', () => menu(copyButton, [
        { name: '复制 Markdown', icon:'copy', action: () => copyMessage('markdown') }, { name: '复制纯文本', icon:'copy', action: () => copyMessage('plain') }]));
      copyButton.setAttribute('aria-haspopup', 'menu'); copyButton.setAttribute('aria-expanded', 'false');
      copyButton.setAttribute('aria-label', event.type === 'user.message' ? '复制消息' : '复制回复'); bar.append(copyButton);
      const time=el('time','message-time');
      let zone=defaultTimeZone;
      const updateTime=()=>{
        const captured=identity();
        const {ordered,durations}=timedHistory(id,!!event.sourceRef?.sessionId), current=ordered.find(item=>item.seq===event.seq) || event;
        const recorded=new Date(current.at || current.time || current.createdAt || NaN);
        if (Number.isFinite(recorded.getTime())) time.dateTime=recorded.toISOString();
        else { time.removeAttribute('datetime');time.textContent='时间未记录';return; }
        const stamp = () => {
          if (identity() !== captured) return;
          const date=new Date(time.dateTime), today=new Date();
          const formats=formatsFor(zone);
          time.textContent=(formats.day.format(date)===formats.day.format(today)?formats.today:formats.older).format(date);
          if(event.type==='assistant.message') {
            if(!durations.has(event.seq)) {
              const start=ordered.findLastIndex(item=>item.seq<event.seq&&item.type==='turn.started');
              const next=ordered.findIndex((item,index)=>index>start&&item.type==='turn.started');
              const turn=ordered.slice(start+1,next<0?undefined:next);
              const sent=start>=0?turn.find(item=>item.type==='user.message'):null;
              const end=turn.find(item=>item.seq>event.seq&&item.type==='turn.ended');
              durations.set(event.seq,Date.parse(end?.at)-Date.parse(sent?.at));
            }
            const elapsed=durations.get(event.seq);
            if(Number.isFinite(elapsed)&&elapsed>=0) {
              const seconds=Math.floor(elapsed/1000),minutes=Math.floor(seconds/60);
              time.textContent+=` · 用时 ${minutes?`${minutes} 分 `:''}${seconds%60} 秒`;
            }
          }
        };
        stamp();
        if (!local) {
          if (!timeZones.has(captured)) timeZones.set(captured,core.accessApi('/settings/usage').then(value=>value.timeZone||defaultTimeZone).catch(()=>defaultTimeZone));
          void timeZones.get(captured).then(value=>{zone=value;stamp();});
        }
      };
      timeUpdates.set(row,updateTime);
      if (!row.dataset.messageTimeBound) {
        row.dataset.messageTimeBound='true';
        for(const name of ['pointerenter','focusin'])row.addEventListener(name,()=>timeUpdates.get(row)?.());
      }
      if (event.type === 'user.message') {
        copyButton.replaceWith(button('复制消息','copy',()=>void guarded(()=>copyMessage('plain'))));
        if (!local && !immutable && !core.inMainChat?.()) {
          const editBtn = button('编辑重发', 'edit', () => void guarded(() => editUserMessage(id, event, editBtn)));
          const recallBtn = button('撤回', 'back', () => void guarded(() => recallUserMessage(id, event)));
          bar.append(editBtn, recallBtn);
        }
        bar.prepend(time);
        let bubble=row.querySelector(':scope > .message-user-bubble');
        if(!bubble){bubble=el('div','message-user-bubble');bubble.append(...row.childNodes);row.append(bubble);}
        const quoteMessage=async()=>{const value=local?event:await core.completeMessageEvent(id,event);const field=draft();field.value=value.data.text.split('\n').map(line=>'> '+line).join('\n')+'\n\n'+field.value;field.dispatchEvent(new Event('input',{bubbles:true}));field.focus();};
        let timer, start, held=false;
        row.addEventListener('pointerdown',e=>{if(e.pointerType==='mouse'||e.target.closest('button,a'))return;start={x:e.clientX,y:e.clientY};held=false;timer=setTimeout(()=>{held=true;menu(bubble,[{name:'复制',icon:'copy',action:()=>copyMessage('plain')},{name:'引用',icon:'quote',action:quoteMessage}]);},500);});
        row.addEventListener('pointermove',e=>{if(start&&Math.hypot(e.clientX-start.x,e.clientY-start.y)>10)clearTimeout(timer);});
        for(const name of ['pointerup','pointercancel'])row.addEventListener(name,()=>clearTimeout(timer));
        row.addEventListener('click',e=>{if(matchMedia('(pointer:coarse)').matches&&!e.target.closest('button,a')){if(held){held=false;return;}row.classList.toggle('time-visible');}});
        row.addEventListener('contextmenu',e=>{if(!matchMedia('(pointer:coarse)').matches)return;e.preventDefault();menu(bubble,[{name:'复制',icon:'copy',action:()=>copyMessage('plain')},{name:'引用',icon:'quote',action:quoteMessage}]);});
      } else {
        const rate = async rating => { const old = core.readMessageFeedback().find(row => (row.sessionId ?? row.conversationId) === id && (row.seq ?? row.messageId) === event.seq); await core.saveMessageFeedback(id, event.seq, old?.rating === rating ? null : rating); refresh(); };
        const useful = button('有用', 'thumb-up', () => void guarded(() => rate('helpful'))); useful.dataset.feedback = `${id}:${event.seq}:helpful`;
        const bad = button('没用', 'thumb-down', () => void guarded(() => rate('unhelpful'))); bad.dataset.feedback = `${id}:${event.seq}:unhelpful`;
        const report = button('告诉我们哪里不对', 'info', () => openFeedback(report, id, local)); report.dataset.problemFeedback = `${id}:${event.seq}`; report.hidden = true;
        report.append(document.createTextNode('告诉我们哪里不对')); report.classList.add('button','secondary','small');
        const share = button('分享 / 导出对话', 'share', () => void guarded(() => exportConversation(id, share, local)));
        const more = button('更多回复操作', 'more', () => void guarded(async () => {
          const source = local ? null : await resolveSource(id, event);
          if (!more.isConnected) return;
          if (source?.kind === 'main') { more.remove(); return; }
          menu(more, [
          { icon:'sync', name: local ? '重新生成（需由电脑接续）' : '重新生成', disabled: local || immutable || core.messageBusy(id) || event.data.reminder, ...(!local && !immutable && !event.data.reminder ? { mutationId: id } : {}), action: () => regenerate(id, event, null, more) },
          { icon:'model', name: '换模型重新生成', disabled: local || immutable || core.messageBusy(id) || event.data.reminder, ...(!local && !immutable && !event.data.reminder ? { mutationId: id } : {}), children: async () => {
            const models = (await core.accessApi('/models')).models;
            return models.filter(model => model.configured !== false && model.available !== false).map(model => ({ name: model.name || model.id, icon:'model', checked:model.id===(core.state.sessions.find(row=>row.sessionId===id)?.modelProfileId||core.state.modelProfileId), action: () => regenerate(id, event, model.id, more) }));
          } }, ...(core.hasPendingMessageBranch?.() ? [{ name: '上次发送未确认，重试', icon:'sync', action: () => core.retryMessageBranch() }] : [])]);
        }));
        more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('aria-expanded', 'false');
        const quoteButton = button('引用选中文字', 'quote', () => quote(quoteButton.closest('.message'))); quoteButton.dataset.messageQuote = 'true'; quoteButton.hidden = true;
        quoteButton.addEventListener('mousedown', event => event.preventDefault());
        if (globalThis.WeftVoice?.createSpeakAction) {
          const speakBtn = globalThis.WeftVoice.createSpeakAction({ id, event, local, core, notice });
          if (speakBtn) bar.append(speakBtn);
        }
        bar.append(useful, bad, share);
        if (!core.inMainChat?.()) bar.append(more);
        bar.append(quoteButton, report);
        if (Number.isFinite(event.data?.usageTokens) && event.data.usageTokens > 0 && globalThis.WeftUiCore?.compactTokens) {
          const usagePill = el('span', 'message-usage-badge');
          const iconSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          iconSvg.setAttribute('class', 'wm-icon'); iconSvg.setAttribute('viewBox', '0 0 24 24'); iconSvg.setAttribute('aria-hidden', 'true');
          iconSvg.innerHTML = '<ellipse cx="12" cy="6" rx="7" ry="2.8" fill="none" stroke="currentColor" stroke-width="1.75"/><path d="M5 6v6c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8V6M5 12v6c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-6" fill="none" stroke="currentColor" stroke-width="1.75"/>';
          usagePill.append(iconSvg, document.createTextNode(`用量 ${WeftUiCore.compactTokens(event.data.usageTokens)}`));
          bar.append(usagePill);
        }
        bar.append(time);
        if (!touchRows.has(row)) {
          touchRows.add(row);
          row.addEventListener('click',e=>{if(matchMedia('(pointer:coarse)').matches&&!e.target.closest('button,a,input,textarea,summary')){row.classList.toggle('actions-visible');if(row.classList.contains('actions-visible'))timeUpdates.get(row)?.();}});
        }
      }
      row.dataset.memorySession=id;row.append(bar); if (!local&&!immutable) void versionBar(row, id, event); refresh();
    }
    function refresh() {
      if (lastIdentity && lastIdentity !== identity()) {
        document.querySelectorAll('.message-action-dialog').forEach(dialog => dialog.close());
        openMenuClose?.(false); timeZones.clear(); timingCache=null;
        document.querySelector('.composer-message-quote')?.remove(); sources.clear(); versions.clear(); selection = '';
      }
      lastIdentity = identity();
      for (const node of document.querySelectorAll('[data-message-mutation]')) node.disabled = !!core.messageBusy(node.dataset.messageMutation);
      for(const row of document.querySelectorAll('.message:hover,.message:focus-within,.message.actions-visible'))timeUpdates.get(row)?.();
      const records = core.readMessageFeedback();
      for (const node of document.querySelectorAll('[data-problem-feedback]')) node.hidden = !records.some(row => `${row.sessionId ?? row.conversationId}:${row.seq ?? row.messageId}` === node.dataset.problemFeedback && row.rating === 'unhelpful');
      for (const node of document.querySelectorAll('[data-feedback]')) node.setAttribute('aria-pressed', String(records.some(row => `${row.sessionId ?? row.conversationId}:${row.seq ?? row.messageId}:${row.rating}` === node.dataset.feedback)));
      if (!draft()?.value.startsWith('> ')) document.querySelector('.composer-message-quote')?.remove();
    }
    function dismiss() {
      const dialog = [...document.querySelectorAll('.message-action-dialog[open]')].at(-1);
      if (dialog) { dialog.close(); return true; }
      if (openMenuClose) { openMenuClose(); return true; }
      return false;
    }
    return { bind, refresh, openFeedback, sentFeedback, exportConversation, dismiss, clearVersions: () => versions.clear() };
  }
  globalThis.WeftMessageActions = { create };
})();
