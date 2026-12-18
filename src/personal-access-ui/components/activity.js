globalThis.WeftUiComponents.factories.activity=(core,ui)=>{
    let panel,view,entry,opened=false,preparing=false;
    const chat=()=>ui.byId('conversation-pane');
    const badge=()=>{if(!entry)return;entry.hidden=true;entry.setAttribute('aria-label',`动态${core.activity.unreadCount?`，${core.activity.unreadCount} 条未读`:''}`);const count=entry.querySelector('.activity-count');if(count)count.textContent=core.activity.unreadCount?String(core.activity.unreadCount):'';};
    function close(){if(!opened)return;const wasOpen=opened;opened=false;if(panel)panel.hidden=true;chat().hidden=false;document.body.classList.remove('activity-open');entry?.setAttribute('aria-current','false');if(wasOpen)ui.paintSelectedSession(core.state.selectedSessionId);}
    async function open(id){if(opened&&!id){ui.closeRail();return;}document.dispatchEvent(new CustomEvent('weftmate:fixed-page',{detail:'activity'}));core.show('assistant');opened=true;panel.hidden=false;chat().hidden=true;document.body.classList.add('activity-open');entry?.setAttribute('aria-current','page');ui.byId('assistant-title').textContent='动态';ui.closeRail();
        if(id){await core.setActivityFilter('all');while(opened&&!core.activity.items.some(row=>row.id===id)&&core.activity.nextCursor)await core.readActivity(true);
            const row=panel.querySelector(`[data-activity-id="${CSS.escape(id)}"]`);row?.scrollIntoView({block:'center'});row?.focus();
            const item=core.activity.items.find(row=>row.id===id);if(item&&!item.read)await core.markActivityRead(item);else if(!item)ui.toast('这条动态已经清理。');
        }else{await core.readActivity();panel.querySelector('h1')?.focus();}}
    const selected=ui.paintSelectedSession;
    const reset=ui.resetIdentityControls;
    return {mountActivity(){
        const select=core.selectSession;core.selectSession=(...args)=>{if(!preparing)close();return select(...args);};
        const nav=ui.fixedPageNavigation();nav.hidden=false;
        panel=ui.element('section','activity-surface');panel.hidden=true;panel.setAttribute('aria-label','动态');chat().after(panel);
        view=WeftActivityView.mount({target:panel,core});badge();
        document.addEventListener('weftmate:fixed-page',event=>{if(event.detail!=='activity')close();});
        document.addEventListener('weftmate:activity',event=>void open(event.detail));
    },closeFixedPage:close,openActivity:open,renderActivity(){badge();if(opened)view?.render();},renderActivityBadge:badge,activityVisible:()=>opened,
    async prepareActivityApproval(target){preparing=true;try{await core.selectSession(target.sessionId);}finally{preparing=false;}},
    async openActivitySource(target,kind){close();if(core.state.currentView!=='assistant')await core.enterAssistant();if(target.chatId&&core.readChat){const chat=(await core.readChat(target.chatId)).chat;await core.selectSession(target.sessionId??chat.activeSessionId);}else await core.selectSession(target.sessionId);
        if(Number.isSafeInteger(target.seq)){while(core.state.hasOlder&&!core.state.historyEvents.has(target.seq))await core.loadOlderHistory();const row=ui.byId('transcript').querySelector(`[data-detail-seq="${target.seq}"], [data-seq="${target.seq}"]`);if(row){row.tabIndex=-1;row.scrollIntoView({block:'center'});row.focus();}}
        if(Number.isSafeInteger(target.seq)){const step=ui.byId('transcript').querySelector(`[data-detail-seq="${target.seq}"]`)??(target.stepId?[...ui.byId('transcript').querySelectorAll(`[data-step="${CSS.escape(target.stepId)}"]`)].find(node=>Number(node.dataset.detailSeq)>=target.seq):null);if(step){for(let node=step;node;node=node.parentElement)if(node.tagName==='DETAILS')node.open=true;step.scrollIntoView({block:'center'});step.querySelector('summary')?.focus();}}if(kind==='answer_question')ui.byId('question-bar')?.querySelector('input,button')?.focus();},
    openActivityMemory:target=>{close();if(target?.from){ui.byId('memory-kind').value='all';ui.byId('memory-query').value='';ui.syncMemoryFilters?.();}return core.openMemory(target);},
    openActivityMemoryItem:async(target,mode)=>{await core.openDigestMemoryDetail(target,mode);if(mode==='correct'&&core.memory.selected)ui.byId('memory-correct-text').focus();},
    openActivitySettings:async(category='about')=>{close();await core.openAccount();ui.openSettings(category);},
    paintSelectedSession(...args){const result=selected(...args);if(opened){chat().hidden=true;ui.byId('assistant-title').textContent='动态';}return result;},
    resetIdentityControls(...args){close();core.resetActivity();return reset(...args);}};
};
