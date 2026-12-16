/* Mobile decisions presentation. Shared data and actions are supplied by ui-core. */
const approvalModes=[
  {mode:'auto',label:'自动（推荐）',short:'自动',description:'由 M-Weft 判断，有风险才问你'},
  {mode:'ask',label:'每次询问',short:'每次询问',description:'执行和修改前都先问'},
  {mode:'accept-edits',label:'自动接受文件修改',short:'接受修改',description:'改文件直接做，其他照常询问'},
  {mode:'plan',label:'先出计划',short:'先出计划',description:'先给计划，你确认后再做'},
  {mode:'allow-all',label:'全部允许',short:'全部允许',description:'不再询问，危险操作也会直接执行'}];
const approvalModeState={key:null,mode:null,loading:false,error:'',menu:null,confirmation:null,revision:0};
const approvalRiskNames={read:'读文件',network:'联网',delete:'删除文件',overwrite:'覆盖文件',system:'修改系统',install:'安装软件',external:'发送或发布',spend:'付款',execute:'执行脚本'};
function conversationTaskContext(){return uiCore.mobileDecisions.context()}
function conversationTaskCurrent(context){return uiCore.mobileDecisions.current(context)}
function approvalDeviceId(){return uiCore.mobileDecisions.deviceId()}
function approvalContext(sessionId=conversationTaskContext().sessionId,taskId=null){return {...conversationTaskContext(),sessionId,taskId,page:state.page,deviceId:approvalDeviceId()}}
function approvalViewCurrent(context){return uiCore.mobileDecisions.current(context,true)}
function approvalModeContext(defaults=false){const {history,...context}=conversationTaskContext();return {...context,page:state.page,defaults}}
function approvalModeCurrent(context){return uiCore.mobileDecisions.modeCurrent(context)}
function approvalTerminal(row){return row?.status==='resolved'||row?.status==='unavailable'}
function approvalScopeCurrent(context){return uiCore.mobileDecisions.scopeCurrent(context)}
function questionScopeCurrent(context){return uiCore.mobileDecisions.scopeCurrent(context,true)}
function relatedTaskApproval(task,row){return uiCore.mobileDecisions.related(task,row)}
function approvalAttempt(context,row){return uiCore.mobileDecisions.approvalAttempt(context,row)}
function questionAttempt(context,row){return uiCore.mobileDecisions.questionAttempt(context,row)}
function questionDraft(context,row){return uiCore.mobileDecisions.questionDraft(context,row)}
function canonicalQuestionAnswer(answer,questions){return uiCore.mobileDecisions.canonicalAnswer(answer,questions)}
function normalizedApproval(row){return uiCore.validApproval(row,row?.sessionId)?row:null}
function normalizedQuestionBatch(row){return uiCore.validQuestion(row,row?.sessionId)?row:null}
function relatedExecutionSteps(task){return uiCore.relatedExecutionSteps(task)}
function executionProgress(step){return uiCore.executionProgress(step)}
function executionName(step){return uiCore.executionName(step)}
function taskApprovals(task,context){return uiCore.mobileDecisions.rows(context).filter(row=>relatedTaskApproval(task,row))}
function taskQuestions(task,context){return uiCore.mobileDecisions.rows(context,true).filter(row=>relatedTaskApproval(task,row))}
function stopApprovalObservation(){clearTimeout(toolApprovals.pollTimer);toolApprovals.pollTimer=null;toolApprovals.detail=null}
function stopQuestionObservation(){clearTimeout(toolQuestions.pollTimer);toolQuestions.pollTimer=null;toolQuestions.detail=null}
function resetToolApprovals(){stopApprovalObservation();uiCore.mobileDecisions.reset();$('approval-bar').hidden=true;clear($('approval-bar'))}
function resetToolQuestions(){if($('question-bar')){$('question-bar').hidden=true;clear($('question-bar'));delete $('question-bar').dataset.signature}stopQuestionObservation();uiCore.mobileDecisions.reset(true)}
async function refreshToolApprovals(context=approvalContext(),{force=false}={}){return uiCore.mobileDecisions.refresh(context,force)}
async function refreshToolQuestions(context=approvalContext(),{force=false}={}){return uiCore.mobileDecisions.refresh(context,force,true)}
async function refreshConversationTasks(){return uiCore.mobileDecisions.refreshTasks()}
async function decideToolApproval(row,outcome,context=approvalContext(),restoreFocus=false,scope=outcome==='allowed-once'?'once':undefined){
  await uiCore.mobileDecisions.submitApproval(context,row,outcome,scope);
  if(restoreFocus&&approvalViewCurrent(context))$('draft').focus({preventScroll:true})}
async function answerToolQuestion(row,answer,context=approvalContext(),restoreFocus=false){
  await uiCore.mobileDecisions.submitQuestion(context,row,answer);
  if(restoreFocus&&approvalViewCurrent(context))$('draft').focus({preventScroll:true})}
function closeApprovalModeMenu({restoreFocus=false}={}){const menu=approvalModeState.menu;approvalModeState.menu=null;
  $('approval-mode-popover').hidden=true;$('approval-mode-button').setAttribute('aria-expanded','false');
  if(restoreFocus)menu?.trigger?.focus({preventScroll:true})}

function closeApprovalRisk({restoreFocus=true}={}){const confirmation=approvalModeState.confirmation;
  approvalModeState.confirmation=null;$('approval-risk-dialog').hidden=true;
  if(restoreFocus&&confirmation&&approvalModeCurrent(confirmation.context))confirmation.trigger?.focus({preventScroll:true})}

function updateApprovalModeButton(){if(state.page!=='chat')return;const context=approvalModeContext(),key=JSON.stringify(context),button=$('approval-mode-button');
  button.disabled=!state.loggedIn||state.transitionPending||state.restorePending;
  if(approvalModeState.key!==key){closeApprovalModeMenu();closeApprovalRisk({restoreFocus:false});
    approvalModeState.key=key;approvalModeState.mode=null;approvalModeState.error='';approvalModeState.loading=false;
    if(context.sessionId&&state.loggedIn&&!state.transitionPending)void loadApprovalMode(context)}
  const mode=approvalModes.find(item=>item.mode===approvalModeState.mode);
  $('approval-mode-label').textContent=mode?.short||'审批';
  button.classList.toggle('is-warning',mode?.mode==='allow-all');const shield=button.querySelector('.approval-shield');if(shield)shield.hidden=mode?.mode!=='allow-all'&&!globalThis.matchMedia?.('(max-width:480px)').matches;
  button.setAttribute('aria-label',`审批模式${mode?`：${mode.label}`:''}`)}

async function loadApprovalMode(context){const key=JSON.stringify(context),revision=++approvalModeState.revision;approvalModeState.loading=true;
  const current=()=>approvalModeCurrent(context)&&approvalModeState.key===key&&approvalModeState.revision===revision;
  try{const result=await uiCore.mobileDecisions.readMode(context);
    if(!current())return false;
    if(!approvalModes.some(item=>item.mode===result?.mode))throw new Error('APPROVAL_RECEIPT_INVALID');
    approvalModeState.mode=result.mode;approvalModeState.error='';return true
  }catch(e){if(current())approvalModeState.error=safeError(e);return false}
  finally{if(current()){approvalModeState.loading=false;
    if(!context.defaults)updateApprovalModeButton();if(approvalModeState.menu)renderApprovalModeMenu()}}}

function placeApprovalModeMenu(){const menu=approvalModeState.menu;if(menu)globalThis.WeftPopover.position($('approval-mode-popover'),menu.trigger)}

function renderApprovalModeMenu(){const menu=approvalModeState.menu;if(!menu)return;const popup=$('approval-mode-popover');clear(popup);
  popup.append(el('h3','',menu.context.defaults?'新电脑对话的默认模式':'这段对话的审批模式'));
  if(!menu.context.defaults&&!menu.context.sessionId){popup.append(el('p','hint','审批模式用于电脑执行。进入电脑会话或将这段对话交给电脑后，可单独设置。'));
    const settings=el('button','','设置默认模式');settings.addEventListener('click',()=>page('settings'));popup.append(settings);placeApprovalModeMenu();return}
  if(approvalModeState.loading)popup.append(el('p','hint','正在读取…'));
  if(approvalModeState.error){const message=el('p','inline-error',`${approvalModeState.error} · 请重试`);popup.append(message);
    const retry=el('button','','重新读取');retry.addEventListener('click',()=>{void loadApprovalMode(menu.context)});popup.append(retry)}
  for(const item of approvalModes){const button=el('button','approval-mode-option');button.type='button';button.dataset.mode=item.mode;
    button.setAttribute('role','menuitemradio');button.setAttribute('aria-checked',String(approvalModeState.mode===item.mode));
    button.disabled=approvalModeState.loading||!!approvalModeState.error;
    const copy=el('span','approval-mode-copy');copy.append(el('strong','',item.label),el('small','',item.description));
    const check=el('span',approvalModeState.mode===item.mode?'icon icon-check':'mode-check-space');check.setAttribute('aria-hidden','true');
    button.append(copy,check);button.addEventListener('click',()=>chooseApprovalMode(item.mode,menu));popup.append(button)}placeApprovalModeMenu()}

async function openApprovalModes(defaults=false,trigger=$('approval-mode-button')){if(!state.loggedIn||state.transitionPending)return;
  if(approvalModeState.menu){closeApprovalModeMenu({restoreFocus:true});return}
  closeModelMenu();closeAttachmentMenu();const context=approvalModeContext(defaults);
  approvalModeState.key=JSON.stringify(context);approvalModeState.mode=null;approvalModeState.error='';
  approvalModeState.loading=defaults||!!context.sessionId;approvalModeState.menu={context,trigger};
  $('approval-mode-popover').hidden=false;if(!defaults)trigger.setAttribute('aria-expanded','true');renderApprovalModeMenu();
  if(approvalModeState.loading)await loadApprovalMode(context);
  if(approvalModeState.menu?.context===context)$('approval-mode-popover').querySelector('[aria-checked="true"]')?.focus({preventScroll:true})}

function chooseApprovalMode(mode,menu){if(!approvalModeCurrent(menu.context)||approvalModeState.loading)return;
  if(mode==='allow-all'){closeApprovalModeMenu();approvalModeState.confirmation=menu;
    $('approval-risk-scope').textContent=menu.context.defaults?'作为新电脑对话的默认模式；已有对话保持原模式。':'仅应用于这段对话。';
    $('approval-risk-dialog').hidden=false;$('approval-risk-cancel').focus({preventScroll:true});return}
  void saveApprovalMode(mode,menu)}

async function saveApprovalMode(mode,menu){if(!approvalModeCurrent(menu.context))return;
  const revision=++approvalModeState.revision,current=()=>approvalModeCurrent(menu.context)&&approvalModeState.revision===revision;
  approvalModeState.loading=true;closeApprovalRisk({restoreFocus:false});renderApprovalModeMenu();
  try{const result=await uiCore.mobileDecisions.saveMode(menu.context,mode);
    if(!current())return;if(result?.mode!==mode)throw new Error('APPROVAL_RECEIPT_INVALID');
    approvalModeState.mode=mode;closeApprovalModeMenu();menu.trigger.focus({preventScroll:true});
    if(menu.context.defaults){menu.trigger.textContent=`默认审批模式 · ${approvalModes.find(item=>item.mode===mode).label}`;
      toast('默认模式已保存，已有对话保持原模式')}else updateApprovalModeButton()
  }catch(e){if(current()){toast(`${safeError(e)} · 请重新读取模式`,true);closeApprovalModeMenu();
      approvalModeState.mode=null;approvalModeState.error=safeError(e);if(!menu.context.defaults)updateApprovalModeButton()}}
  finally{if(current())approvalModeState.loading=false}}

function approvalOperation(row){return uiCore.toolLabel(row.toolName)}

function approvalRiskCategories(row){return Array.isArray(row.riskCategories)?row.riskCategories.filter(value=>Object.hasOwn(approvalRiskNames,value)):[]}

function approvalRiskCopy(row){const categories=approvalRiskCategories(row);
  const names=categories.map(value=>approvalRiskNames[value]);
  return `${names.length?`风险类别：${names.join('、')}。`:'风险类别：未标明。'}${
    categories.some(value=>['delete','overwrite','external','spend'].includes(value))?'可能无法撤销，请先确认影响范围。':'能否撤销取决于实际操作，请先确认影响范围。'}`}

function approvalRecord(row){const outcome=row.outcome||row.decisionOutcome;
  return `${outcome==='allowed-once'?(row.decisionScope==='conversation-category'?'已总是允许此类':'已允许'):
    outcome==='rejected'?'已拒绝':outcome==='cancelled'?'已取消':'审批已失效'} · ${approvalOperation(row)}`}

function approvalMeaning(row,cache,attempt){if(attempt?.busy)return '正在提交决定并核对审批状态…';
  if(row.status==='pending')return cache.error?'连接中断，审批状态待更新。请先检查状态。':attempt?.unknown?
    attempt.checked?'上次决定尚未登记，可以重试同一请求。':'上次决定的回执尚不明确，请先检查状态。':'等待你决定是否执行这项操作。';
  if(row.status==='answered')return `已登记“${row.decisionOutcome==='allowed-once'?'允许本次':'拒绝'}”，等待执行端处理。${cache.error?' 连接中断，处理状态待更新。':''}`;
  if(row.outcome==='cancelled')return '任务已停止，此次审批不再可用。';
  if(row.outcome==='unavailable')return '此次审批已失效，请核对原任务。';
  return row.outcome==='allowed-once'?'执行端已处理本次允许；任务结果仍以执行记录为准。':'执行端已处理本次拒绝。'}

const mobileApprovalChoices=new Map();
function fillApprovalCard(card,row,context,cache){card.decisionContext=context;const attempt=approvalAttempt(context,row);
  if(attempt?.busy&&card.dataset.approvalId===row.approvalId){
    for(const button of card.querySelectorAll('button'))button.disabled=true;
    const message=card.querySelector('.approval-status');if(message){message.textContent=approvalMeaning(row,cache,attempt);message.hidden=false}return;
  }
  const signature=WeftQuestionBar.signatureOf([row,cache.error,attempt?.busy,attempt?.unknown,attempt?.checked]);if(card.dataset.signature===signature)return;
  const focused=document.activeElement,focusChoice=focused?.dataset?.approvalChoice;
  const hadFocus=focusChoice&&focused.parent===card.querySelector('.approval-actions')||focused?.closest?.('.tool-approval')===card;
  const resolving=card.dataset.approvalId&&!card.classList.contains('is-resolved')&&row.status!=='pending';
  const copy=resolving?globalThis.WeftMobileMotion?.snapshot(card):null;
  const expanded=card.querySelector('.approval-detail')?.open;
  const entering=!card.dataset.approvalId;card.dataset.signature=signature;clear(card);card.dataset.approvalId=row.approvalId;card.dataset.taskId=row.taskId;
  const review=uiCore.approvalReview?.(row);card.classList.toggle('is-review-warning',!!review?.warning);
  if(row.status!=='pending'&&!(row.status==='answered'&&cache.error)){
    card.classList.add('is-resolved');const record=el('p','approval-status',approvalRecord(row));record.setAttribute('role','status');
    record.setAttribute('aria-live','polite');record.setAttribute('aria-label',`${approvalRecord(row)}。${approvalMeaning(row,cache,attempt)}`);
    card.append(record);globalThis.WeftMobileMotion?.dismiss(copy,true);if(hadFocus){record.setAttribute('tabindex','-1');record.focus({preventScroll:true})}return}
  if(entering)globalThis.WeftMobileMotion?.reveal(card,'base');

  if(row.status==='pending'){const presentation=uiCore.approvalPresentation(row),description=el('strong','approval-reason',presentation.summary);
    const heading=el('div','decision-title');heading.append(WeftIcons.create('approval',20),description);
    card.append(heading);if(presentation.reason)card.append(el('p','approval-description',presentation.reason));
    const details=el('details','approval-detail'),raw=el('pre','timeline-raw');
    raw.textContent=typeof presentation.raw==='string'?presentation.raw:JSON.stringify(presentation.raw,null,2);
    details.open=!!expanded;details.append(el('summary','','详情'),raw);card.append(details);
    void uiCore.readApprovalPresentation(row).then(value=>{if(!approvalViewCurrent(context)||card.dataset.approvalId!==row.approvalId||!card.contains?.(description))return;
      description.textContent=value.summary;raw.textContent=typeof value.raw==='string'?value.raw:JSON.stringify(value.raw,null,2);});}
  if(row.status==='pending')card.append(el('p','approval-risk-copy',approvalRiskCopy(row)));
  card.classList.toggle('is-resolved',approvalTerminal(row));
  const message=el('p','approval-status',approvalMeaning(row,cache,attempt));message.setAttribute('role','status');message.setAttribute('aria-live','polite');
  message.hidden=row.status==='pending'&&!cache.error&&!attempt?.busy&&!attempt?.unknown;card.append(message);
  if(row.status==='pending'||row.status==='answered'&&cache.error){const controls=el('div','approval-actions');
    const add=(label,choice,handler,primary=false)=>{const button=el('button',primary?'primary':'secondary',label);button.type='button';
      button.dataset.approvalChoice=choice;button.disabled=!!attempt?.busy;
      button.addEventListener('pointerdown',()=>{button.dataset.restoreFocus=document.activeElement===$('draft')?'1':'0'});
      button.addEventListener('pointercancel',()=>{delete button.dataset.restoreFocus});
      button.addEventListener('click',()=>{const restoreFocus=button.dataset.restoreFocus==='1';delete button.dataset.restoreFocus;
        const fresh=approvalContext(),shown=card.decisionContext||context;if(approvalViewCurrent(fresh)&&fresh.owner===shown.owner&&fresh.epoch===shown.epoch&&fresh.sessionId===shown.sessionId&&fresh.generation===shown.generation&&fresh.page===shown.page)void handler(restoreFocus,fresh)});controls.append(button)};
    if(row.status==='pending'&&!cache.error&&(!attempt?.unknown||attempt.checked)){
      if(attempt?.unknown)add(attempt.outcome==='allowed-once'?(attempt.scope==='global-category'?'重试以后允许同类':attempt.scope==='conversation-category'?'重试总是允许此类':'重试允许一次'):'重试拒绝',attempt.outcome,
        (restoreFocus,fresh)=>decideToolApproval(row,attempt.outcome,fresh,restoreFocus,attempt.scope),attempt.outcome==='allowed-once');
      else if(row.canAlwaysAllow){const key=JSON.stringify([context.owner,context.epoch,context.sessionId,row.approvalId]);
        const choices=el('div','decision-options');choices.setAttribute('role','radiogroup');choices.setAttribute('aria-label','选择如何处理这次操作');
        const selected=mobileApprovalChoices.get(key)||'once';
        for(const [value,label]of [['once','仅这一次'],['global-category','以后这类都允许'],['rejected','拒绝']]){const option=el('button','decision-option',label);option.type='button';option.setAttribute('role','radio');option.setAttribute('aria-checked',String(selected===value));option.dataset.approvalChoice=value;option.disabled=!!attempt?.busy;
          option.addEventListener('click',()=>{mobileApprovalChoices.set(key,value);for(const other of choices.children)other.setAttribute('aria-checked',String(other===option));});choices.append(option);}
        choices.addEventListener('keydown',event=>{if(!['ArrowUp','ArrowDown','Home','End'].includes(event.key))return;event.preventDefault();const items=[...choices.children],at=items.indexOf(document.activeElement),next=items[event.key==='Home'?0:event.key==='End'?items.length-1:(at+(event.key==='ArrowDown'?1:-1)+items.length)%items.length];next.focus();next.click();});
        card.append(choices);add('确认','confirm',(restoreFocus,fresh)=>{const value=mobileApprovalChoices.get(key)||'once';return decideToolApproval(row,value==='rejected'?'rejected':'allowed-once',fresh,restoreFocus,value==='rejected'?undefined:value);},true);
      }else{add('拒绝','rejected',(restoreFocus,fresh)=>decideToolApproval(row,'rejected',fresh,restoreFocus));add('批准','allowed-once',(restoreFocus,fresh)=>decideToolApproval(row,'allowed-once',fresh,restoreFocus),true);}}
    if(cache.error||attempt?.unknown)add('检查审批状态','check',()=>refreshToolApprovals(context,{force:true}));
    if(review){const note=el('p','approval-review',review.text);note.setAttribute('role',review.warning?'alert':'note');card.append(note)}
    card.append(controls);
    const parameters=card.querySelector('.approval-detail');
    if(parameters)for(const child of [...card.children])if(child.className==='approval-risk-copy')parameters.append(child);
    if(hadFocus){const next=[...controls.children].find(button=>button.dataset.approvalChoice===focusChoice);next?.focus({preventScroll:true})}}
  else if(hadFocus){message.setAttribute('tabindex','-1');message.focus({preventScroll:true})}}

function renderConversationApprovals(){const context=approvalContext(),bar=$('approval-bar');
  if(!bar)return;
  if(WeftQuestionBar.retainInteraction(bar,renderConversationApprovals))return;
  const cache=approvalViewCurrent(context)&&approvalScopeCurrent(context)?toolApprovals.sessions.get(context.sessionId):null;
  const all=cache?[...cache.rows.values()].filter(row=>relatedTaskApproval(conversationTasks.entries.get(row.taskId)?.task,row)):[];
  const rows=all.filter(row=>row.status==='pending')
    .sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.approvalId.localeCompare(b.approvalId));
  const focused=bar.contains?.(document.activeElement),focusChoice=document.activeElement?.dataset?.approvalChoice,wasHidden=bar.hidden;
  bar.dataset.mobileDecision='approval';bar.hidden=!rows.length;
  if(rows.length)placeMobileDecision(bar,rows[0]);else parkMobileDecision(bar);
  for(const row of all.filter(row=>row.status!=='pending')){const content=mobileDecisionContent();let record=[...content.children].find(node=>node.dataset?.approvalReceipt===row.approvalId);if(!record){record=el('p','decision-receipt');record.dataset.approvalReceipt=row.approvalId;record.dataset.mobileDecision='receipt';content.insertBefore(record,bar.parentNode===content?bar.nextSibling:null);}record.textContent=approvalRecord(row);record.setAttribute('role','status');}
  if(!rows.length){clear(bar);if(focused)$('draft').focus({preventScroll:true});renderTimeline();syncChatInsets();return}
  const existing=new Map([...bar.children].map(card=>[card.dataset.approvalId,card]));
  for(const old of [...bar.children])if(!rows.some(row=>row.approvalId===old.dataset.approvalId))old.remove();
  for(const row of rows){let card=existing.get(row.approvalId);if(!card){card=el('section','tool-approval approval-bar-content');bar.append(card);}fillApprovalCard(card,row,context,cache);}
  if(wasHidden)globalThis.WeftMobileMotion?.reveal(bar,'base');renderTimeline();syncChatInsets();
  const review=uiCore.approvalReview?.(rows[0]),shown=bar.firstElementChild,reject=shown?.querySelector('[data-approval-choice="rejected"]');
  if(focused&&focusChoice){const replacement=[...shown.querySelectorAll('button')].find(button=>button.dataset.approvalChoice===focusChoice);if(replacement&&!replacement.disabled)replacement.focus({preventScroll:true});}
  if(review?.warning&&shown.dataset.reviewFocusId!==rows[0].approvalId)queueMicrotask(()=>{const shown=bar.firstElementChild,reject=shown?.querySelector('[data-approval-choice="rejected"]');if(approvalViewCurrent(context)&&!bar.hidden&&shown.dataset.approvalId===rows[0].approvalId&&reject&&!reject.disabled){reject.focus({preventScroll:true});shown.dataset.reviewFocusId=rows[0].approvalId;}});}

function renderApprovalView(context){if(approvalViewCurrent(context))renderConversationApprovals()}

function questionMeaning(row,cache,attempt){if(attempt?.busy)return '正在提交回答并核对接收状态…';
  if(row.answerAcceptedAt)return '执行端已确认接收这份回答。';
  if(row.status==='pending')return cache.error?'当前问题状态暂时无法核对，填写内容仍保留。请先检查状态。':attempt?.unknown?
    attempt.checked?'上次回答尚未登记，可以重试原回答。':'上次回答回执尚不明确，请先检查状态。':'请按问题选择或填写回答。';
  if(row.status==='answered')return `回答已登记，等待执行端确认。${cache.error?' 当前连接中断，可稍后检查状态。':''}`;
  if(row.status==='resolved')return row.outcome==='cancelled'?'任务已停止，这个问题不再等待回答。':
    row.answer?'问题已在执行端回答；这份登记回答是否被接收尚未确认。':'问题已在执行端回答。';
  return '这个问题当前已失效，原任务记录仍可查看。'}

function mobileDecisionContent(){return state.logicalChats&&uiCore.inLogicalTimeline()&&$('main-chat-transcript')?.isConnected?$('main-chat-transcript'):$('chat-content');}
function parkMobileDecision(bar){const dock=$('composer-dock');if(dock&&bar.parentNode!==dock)dock.append(bar);}
function placeMobileDecision(bar,row){const content=mobileDecisionContent();
  const anchor=row&&[...content.children].find(node=>row.approvalId&&node.dataset?.timelineApproval===row.approvalId||row.questionRpcId&&node.dataset?.timelineQuestion&&Number(node.dataset.seq)===row.observedSeq);
  if(anchor){anchor.hidden=true;content.insertBefore(bar,anchor);}else if(bar.parentNode!==content)content.append(bar);
}
function renderConversationQuestions(){
  const context=approvalContext(),content=$('chat-content'),approval=$('approval-bar'),bar=$('question-bar')||WeftQuestionBar.ensure(approval);
  const cache=toolQuestions.sessions.get(context.sessionId);
  const rows=approvalViewCurrent(context)&&questionScopeCurrent(context)&&cache?[...cache.rows.values()].filter(row=>relatedTaskApproval(conversationTasks.entries.get(row.taskId)?.task,row)).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)):[];
  renderTimeline(state.chatSource==='phone'?state.linkedEvents.get(context.conversationId)?.events||[]:state.sharedEvents);
  const pending=rows.filter(row=>row.status==='pending'),hadFocus=bar.contains(document.activeElement);
  WeftQuestionBar.waiting(approval,pending.reduce((n,row)=>n+row.questions.length,0));
  bar.dataset.mobileDecision='question';bar.hidden=!pending.length;
  if(pending.length)placeMobileDecision(bar,pending[0]);else parkMobileDecision(bar);
  if(bar.hidden&&hadFocus)$('draft').focus({preventScroll:true});
  if(!pending.length){clear(bar);delete bar.dataset.signature}
  for(const row of rows){
    const questionEvent=(state.chatSource==='phone'?state.linkedEvents.get(context.conversationId)?.events||[]:state.sharedEvents).filter(e=>e.type==='question.asked'&&e.data?.turn===row.turn&&e.seq<=row.observedSeq).at(-1);
    const anchor=questionEvent&&[...content.children].find(node=>node.dataset?.timelineQuestion===questionEvent.data.callId);
    if(anchor){anchor.hidden=row.status==='pending';if(!anchor.hidden)WeftQuestionBar.renderRecord(anchor,row)}
    for(const old of [...content.children])if(old.dataset?.questionRpcId===row.questionRpcId)old.remove();
    if(!anchor&&row.status!=='pending'){const receipt=[...content.children].find(node=>node.dataset?.receiptId===row.sourceReceiptId);if(receipt){const record=el('section','question-record');WeftQuestionBar.renderRecord(record,row);record.dataset.questionRpcId=row.questionRpcId;content.insertBefore(record,receipt.nextSibling)}}
  }
  if(!pending.length)return;
  const row=pending[0],attempt=questionAttempt(context,row),draft=questionDraft(context,row);
  bar.dataset.scope=JSON.stringify(context);
  WeftQuestionBar.paint(bar,{row,draft,mobile:true,remaining:pending.slice(1).reduce((n,row)=>n+row.questions.length,0),
    submitting:!!attempt?.busy,retry:!!attempt?.unknown,locked:!!attempt?.busy||!!cache.error||!!attempt?.unknown&&!attempt.checked,
    notice:attempt?.busy?'正在提交回答…':cache.error||attempt?.unknown?questionMeaning(row,cache,attempt):'',
    current:()=>approvalViewCurrent(context),focusComposer:()=>$('draft').focus({preventScroll:true}),
    choose:(index,label,checked)=>uiCore.mobileDecisions.chooseOption(context,row,index,label,checked),custom:(index,text)=>uiCore.mobileDecisions.setCustom(context,row,index,text),
    submit:()=>{const answer=attempt?.unknown?attempt.answer:canonicalQuestionAnswer({answers:draft.answers.map(item=>({id:item.id,selected:[...item.selected],...(item.custom.trim()?{custom:item.custom}:{})}))},row.questions);if(answer)void answerToolQuestion(row,answer,context)},
    check:cache.error||attempt?.unknown?()=>void refreshToolQuestions(context,{force:true}):null});
}

function renderQuestionView(context){if(approvalViewCurrent(context))renderConversationQuestions()}

function taskReplyProgress(reply){if(reply?.status==='failed'&&reply.endReasonKind==='max-tokens')return '因输出限制结束，尚未确认完整交付';
  return {waiting:'等待模型回复',streaming:'模型正在回复，尚无结束记录',
  completed:reply?.assistantMessages>0?'回复回合已正常结束':'回合已结束，未见最终文字回复',aborted:'回复回合已中断',
  blocked:'模型请求被阻断',failed:'模型回合未完成',unconfirmed:'回复结束状态待核对'}[reply?.status]||'回复结束状态待核对'}

function renderConversationTasks(){const context=conversationTaskContext(),content=$('chat-content');
  renderQueuedTasks();
  if(state.page!=='chat'||!context.sessionId||conversationTasks.owner!==context.owner||conversationTasks.epoch!==context.epoch)return;
  const scroll=$('chat-scroll'),previousScroll=scroll.scrollTop;
  for(const entry of conversationTasks.entries.values()){
    if(entry.sessionId!==context.sessionId||entry.conversationId&&entry.conversationId!==context.conversationId)continue;
    const task=entry.task,steps=task?relatedExecutionSteps(task):[],control=task?.control;
    const artifacts=(Array.isArray(task?.artifacts)?task.artifacts:[]).filter(item=>item?.taskId===entry.taskId&&
      item.sessionId===context.sessionId&&sessionIdPattern.test(item.artifactId||''));
    const outputLimited=task?.replyEvidence?.status==='failed'&&task.replyEvidence.endReasonKind==='max-tokens';
    const turn=task?.source?.dshTurn??task?.replyEvidence?.turn;
    const events=state.chatSource==='phone'?state.linkedEvents.get(context.conversationId)?.events||[]:state.sharedEvents;
    const hasTimeline=Number.isSafeInteger(turn)&&events.some(event=>event.type.startsWith('step.')&&event.data?.taskId===`turn-${turn}`);
    const visibleArtifacts=artifacts.filter(artifact=>![...content.querySelectorAll(`[data-timeline-artifact="${artifact.artifactId}"]`)].some(row=>row.closest('.conversation-task')?.dataset.conversationTask!==entry.taskId));
    let card=[...content.children].find(node=>node.dataset?.conversationTask===entry.taskId);
    if(!(!hasTimeline&&steps.length)&&!visibleArtifacts.length&&!entry.notice&&!outputLimited&&control?.state!=='stopped'){card?.remove();continue}
    const receiptId=task?.source?.receiptId||entry.receiptId,anchor=[...content.children].find(node=>node.dataset?.receiptId===receiptId);
    if(!anchor&&!entry.notice)continue;
    if(card&&anchor&&anchor.nextSibling!==card)content.insertBefore(card,anchor.nextSibling);
    const signature=JSON.stringify([task,entry.notice]);if(card?.dataset.signature===signature)continue;
    if(!card){card=el('section','conversation-task');card.dataset.conversationTask=entry.taskId;
      if(anchor)content.insertBefore(card,anchor.nextSibling);else content.append(card)}
    const expanded=card.querySelector('details')?.open===true,artifactExpanded=card.querySelector('.artifact-summary')?.dataset.expanded==='true';const savedSteps=new Map([...card.querySelectorAll('.execution-step')].map(detail=>[detail.dataset.step,detail]));card.dataset.signature=signature;clear(card);
    if(outputLimited)card.append(el('strong','conversation-task-title','回复状态'));
    if(entry.notice)card.append(el('p','conversation-task-notice',entry.notice));
    if(steps.length&&!hasTimeline){const view=uiCore.progressText(steps.map(step=>({...step,summary:step.summary||executionName(step)})),{terminal:['completed','failed','aborted','blocked'].includes(task?.replyEvidence?.status)||control?.state==='stopped',reason:task?.replyEvidence?.status==='completed'?'completed':control?.state==='stopped'?'aborted':task?.replyEvidence?.status});
      card.classList.toggle('has-failure',!!view.failed);const details=el('details','execution-block');details.open=expanded||!!view.failed&&card.dataset.failed!=='true';card.dataset.failed=String(!!view.failed);
      const summary=el('summary','inline-progress-summary',view.text);summary.setAttribute('role','button');const arrow=el('span','progress-chevron');arrow.setAttribute('aria-hidden','true');summary.append(arrow);
      const label=()=>summary.setAttribute('aria-label',`${view.text}，${details.open?'已展开':'已收起'}`);details.addEventListener('toggle',label);label();
      const records=el('div','execution-records');for(const step of steps){const record=el('details','execution-step');const saved=savedSteps.get(step.executionId),presentation=uiCore.stepPresentation(step,{reason:task?.replyEvidence?.status==='completed'?'completed':control?.state==='stopped'?'aborted':task?.replyEvidence?.status}),state=presentation.state;if(!['issue','failed'].includes(state))presentation.statusText=step.jobState?executionProgress(step):state==='cancelled'?presentation.statusText:executionProgress(step);record.dataset.step=step.executionId;record.dataset.state=state;record.open=saved?.open===true||state==='failed'&&saved?.dataset.state!=='failed';
        record.append(el('summary','',`${executionName(step)}${presentation.statusText?' · '+presentation.statusText:''}`),el('p','',step.summary||executionProgress(step)));records.append(record)}
      details.append(summary,records);card.append(details)}
    if(!entry.notice&&control&&control.state!=='active')card.append(el('p','conversation-task-state',taskControlMeaning(control)));
    if(!entry.notice&&outputLimited)card.append(el('p','conversation-task-reply',taskReplyProgress(task.replyEvidence)));
    const verified=artifacts.filter(item=>item.state==='observed'&&item.verification?.status==='observed'&&item.verification?.method==='sha256_readback');
    if(visibleArtifacts.length)card.append(WeftContent.artifactSummary(visibleArtifacts,{
      openArtifact:artifact=>openTimelinePreview(context,()=>uiCore.readResource(uiCore.artifactPreviewPath(artifact.artifactId)),artifact.fileName,artifact),
      downloadArtifact:artifact=>call('shared.artifacts.save',{artifactId:artifact.artifactId}),openAllArtifacts:()=>selectMobileTab('library')},{expanded:artifactExpanded}));
    const controls=el('div','conversation-task-actions'),detail=el('button','secondary',verified.length?'查看来源与成果':'查看来源与成果');detail.type='button';
    detail.addEventListener('pointerdown',()=>{detail.dataset.restoreFocus=document.activeElement===$('draft')?'1':'0'});
    detail.addEventListener('pointercancel',()=>{delete detail.dataset.restoreFocus});
    detail.addEventListener('click',()=>{const restoreFocus=detail.dataset.restoreFocus==='1';delete detail.dataset.restoreFocus;if(conversationTaskCurrent(context))inlineTaskInfo(entry.taskId,detail)});controls.append(detail);
    if(entry.notice){const retry=el('button','quiet','重新核对进展');retry.type='button';
      retry.addEventListener('click',()=>{if(conversationTaskCurrent(context))void refreshConversationTasks()});controls.append(retry)}card.append(controls)
  }renderConversationApprovals();renderConversationQuestions();if(state.scrollPinned)scrollBottom();else if(scroll.scrollTop!==previousScroll)scroll.scrollTop=previousScroll}
