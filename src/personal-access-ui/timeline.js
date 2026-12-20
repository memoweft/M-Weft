/* Desktop timeline renderer. Mobile maintains its own presentation bundle. */
(() => {
  'use strict'
  const node = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls || ''; if (text) n.textContent = text; return n }
  // Why a message was not sent: [failure line, hint under the kept message].
  const SEND_FAILURES = {
    MEMORY_BUSY: [['记忆清理尚未完成，消息未发送。', '消息和草稿已保留，清理完成后可重试。'], ['Memory cleanup is pending. Message not sent.', 'Your draft is kept. Retry after memory cleanup finishes.']],
    SESSION_ARCHIVED: [['这段对话已归档，消息未发送。', '在对话菜单中恢复后再发送。'], ['This chat is archived. Message not sent.', 'Unarchive it from the chat menu, then send again.']],
    SESSION_UNAVAILABLE: [['这段对话已删除或失效，消息未发送。', '消息仍保留在这里，可以新建对话后再发。'], ['This chat was deleted or is no longer available. Message not sent.', 'Your message is kept. Start a new chat to send it.']],
    SESSION_MODEL_CHANGED: [['对话的模型刚刚更换，消息未发送。', '消息仍保留在这里，确认模型后重试即可。'], ['The chat model just changed. Message not sent.', 'Your message is kept. Retry with the new model.']],
    MODEL_UNAVAILABLE: [['当前模型不可用，消息未发送。', '在设置里检查模型服务后重试。'], ['The selected model is unavailable. Message not sent.', 'Check the model service in Settings, then retry.']],
    USAGE_LIMIT_REACHED: [['本月用量已到上限，云端模型已暂停。', '在设置 → 用量提高上限，或换成本地模型。'], ['The monthly usage limit is reached. Cloud models are paused.', 'Raise the limit in Settings → Usage, or switch to a local model.']],
    DEVICE_REVOKED: [['这台设备的登录已被撤销，消息未发送。', '重新登录后再发送。'], ['This device was signed out. Message not sent.', 'Sign in again, then send.']],
    SESSION_EXPIRED: [['登录已过期，消息未发送。', '重新登录后再发送。'], ['Your sign-in expired. Message not sent.', 'Sign in again, then send.']],
    SESSION_REPLACED: [['登录已在别处更新，消息未发送。', '刷新后再发送。'], ['Your sign-in was renewed elsewhere. Message not sent.', 'Refresh, then send again.']],
    CAPACITY_LIMIT: [['待处理的消息太多，消息未发送。', '等前面的消息处理完再发。'], ['Too many messages are waiting. Message not sent.', 'Send again after earlier messages finish.']],
    PROJECT_REVOKED: [['项目文件夹已移除或变更，消息未发送。', '重新选择项目文件夹后再发送。'], ['The project folder was removed or changed. Message not sent.', 'Choose the project folder again, then send.']],
    IMAGE_REJECTED: [['图片未通过模型校验，消息未发送。', '所选图片仍保留，可调整后重试。'], ['The image was rejected by the model. Message not sent.', 'Your image is kept. Adjust it or switch models, then retry.']],
    MODEL_DOES_NOT_SUPPORT_IMAGES: [['当前模型不支持读取图片，消息未发送。', '切换支持看图的模型后重试，或移除图片仅发文字。'], ['The selected model does not support images. Message not sent.', 'Switch to a vision-capable model and retry, or remove the image.']],
    IMAGE_TOO_LARGE: [['图片体积超过限制，消息未发送。', '请压缩图片或换一张后再发送。'], ['The image is too large. Message not sent.', 'Compress the image or pick a smaller one, then retry.']],
    IMAGES_TOO_LARGE: [['图片总大小超过限制，消息未发送。', '请减少图片数量或压缩后再发送。'], ['Total image size exceeds the limit. Message not sent.', 'Remove or compress some images, then retry.']],
    TOO_MANY_IMAGES: [['图片数量超过单条消息限制，消息未发送。', '请减少图片数量后再发送。'], ['Too many images in one message. Message not sent.', 'Remove extra images, then retry.']],
    IMAGE_TOO_MANY_PIXELS: [['图片分辨率过高，消息未发送。', '请缩小图片尺寸后再发送。'], ['Image resolution is too high. Message not sent.', 'Resize the image to a smaller resolution, then retry.']],
    INVALID_IMAGE: [['图片格式无效或已损坏，消息未发送。', '请重新截图或更换图片后再发送。'], ['The image is invalid or corrupted. Message not sent.', 'Take a new screenshot or choose another image, then retry.']],
    IMAGE_TYPE_MISMATCH: [['图片格式与扩展名不匹配，消息未发送。', '请重新保存为 PNG/JPEG 后再发送。'], ['Image format does not match its file type. Message not sent.', 'Re-save as PNG or JPEG and retry.']],
  }
  SEND_FAILURES.PROJECT_ROOT_CHANGED = SEND_FAILURES.PROJECT_REVOKED
  const sendFailure = (block, index) => SEND_FAILURES[block.failureCode]?.[block.language === 'en' ? 1 : 0][index]
  function reconcile(parent, children) {
    let next=parent.firstChild;
    for(const child of children) {
      if(child===next)next=next.nextSibling;
      else if(parent.moveBefore && child.isConnected && parent.isConnected)parent.moveBefore(child,next);
      else parent.insertBefore(child,next);
    }
    for(const child of [...parent.childNodes])if(!children.includes(child))child.remove();
  }
  // Keep the original actionable nodes, listeners and authority checks in the
  // composer slot. Home anchors also support standalone message surfaces.
  const decisionSurfaces=new Map();
  function decisionSurface(id, supplied) {
    const found=supplied || document.getElementById(id);
    if(found && !decisionSurfaces.has(id)) {
      const home=document.createComment(id+' home'),anchor=id==='question-bar' && decisionSurfaces.get('approval-bar')?.home;
      if(anchor?.isConnected)anchor.after(home);else found.before(home);
      decisionSurfaces.set(id,{element:found,home});
    }
    return decisionSurfaces.get(id)?.element || found;
  }
  function placeDecisions(list=document.getElementById('transcript')) {
    if(!list || globalThis.WeftPhoneUnify?.isPhone())return;
    decisionSurface('approval-bar');decisionSurface('question-bar');
    const slot=document.getElementById('composer-above-slot');
    for(const {element,home} of decisionSurfaces.values()) {
      const parent=slot || home.parentNode;if(!parent)continue;
      const before=slot?slot.querySelector('#next-suggestions'):home.nextSibling;
      element.dataset.inlineDecision='false';
      if(element.parentNode===parent && (slot || element===before))continue;
      const active=document.activeElement,focused=element.contains(active);
      if(parent.moveBefore && element.isConnected && parent.isConnected)parent.moveBefore(element,before);
      else parent.insertBefore(element,before);
      if(focused && document.activeElement!==active)active.focus({preventScroll:true});
    }
  }
  function detailAction(name, icon, action) {
    const button = node('button','timeline-action progress-icon-action');
    button.type='button'; button.title=name; button.setAttribute('aria-label',name); button.dataset.icon=icon;
    button.append(WeftIcons.create(icon,16)); button.addEventListener('click',action); return button;
  }
  async function copyFeedback(button, action) {
    const label=button.title;
    try {
      await action(); button.replaceChildren(WeftIcons.create('allow',16)); button.dataset.copied='true'; button.setAttribute('aria-label','已复制');
    } catch { button.setAttribute('aria-label','复制未完成，请重试'); }
    clearTimeout(button.feedbackTimer);
    const duration=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dur-5')) || 640;
    button.feedbackTimer=setTimeout(()=>{button.replaceChildren(WeftIcons.create('copy',16));delete button.dataset.copied;button.setAttribute('aria-label',label);},duration);
  }
  function isFinalReply(events, event, running = false) {
    if(event.data?.reminder)return true;
    const ordered=[...events].sort((a,b)=>a.seq-b.seq);
    const start=ordered.findLast(item=>item.seq<=event.seq && item.type==='turn.started');
    const next=ordered.find(item=>item.seq>event.seq && (item.type==='turn.started' || !start && item.type==='user.message'));
    const tail=ordered.filter(item=>item.seq>event.seq && (!next || item.seq<next.seq));
    if(tail.some(item=>['assistant.message','user.message'].includes(item.type)))return false;
    if(tail.some(item=>item.type==='turn.ended' && item.data?.reason==='completed'))return true;
    if(tail.some(item=>item.type.startsWith('step.')))return false;
    if(tail.some(item=>item.type==='turn.ended'))return true;
    return !start && (!running || !!next);
  }
  // Reasoning belongs to the progress disclosure; answer text stays in the transcript.
  function prepare(events, display = 'collapsed') {
    const ordered = [...events].sort((a,b)=>a.seq-b.seq);
    let taskId,activeTurn=false;
    return ordered.flatMap(event => {
      if (event.data?.toolName === '__thinking' && display === 'hidden') return [];
      const evSession = event.sessionId || event.sourceRef?.sessionId || '';
      if(event.type==='turn.started')activeTurn=true;
      if(event.type==='turn.ended')activeTurn=false;
      if (event.type === 'turn.started') taskId = `${evSession ? evSession + ':' : ''}turn-${event.data?.turn}`;
      if (!activeTurn && event.data?.taskId) taskId = event.data.taskId;
      if (event.type !== 'assistant.message') return [event];
      const next = ordered.find(item=>item.seq>event.seq && (item.type==='turn.started' || item.type==='user.message'));
      const tail=ordered.filter(item=>item.seq>event.seq && (!next || item.seq<next.seq));
      const inferredTurn = !activeTurn && tail.find(item =>
        (item.sessionId || item.sourceRef?.sessionId || '') === evSession &&
        (item.type.startsWith('step.') && item.data?.taskId || ['turn.ended','task.ended'].includes(item.type)));
      const resolvedTaskId = (activeTurn ? taskId : null) || event.data?.turnTaskId || inferredTurn?.data?.taskId ||
        (inferredTurn?.data?.turn != null ? `${evSession ? evSession + ':' : ''}turn-${inferredTurn.data.turn}` : null) || taskId;
      if (!taskId && resolvedTaskId) taskId = resolvedTaskId;
      const scoped = activeTurn || !!inferredTurn || !!event.data?.turnTaskId;
      const completed=tail.some(item=>item.type==='turn.ended' && item.data?.reason==='completed');
      const data = event.data || {}, anchor = event.progressSeq ?? (data.live ? data.streamSeq : event.seq) ?? event.seq;
      const interim = data.interim === true || (scoped && (
        tail.some(item=>item.type==='assistant.message' && (item.data?.text || item.data?.images?.length)) ||
        tail.some(item=>item.type==='step.started' && item.data?.toolName!=='__thinking') ||
        !completed && tail.some(item=>item.type.startsWith('step.'))
      ));
      const language = WeftUiCore.progressLanguage(ordered,{seq:event.seq,steps:[{sessionId:event.sessionId || event.sourceRef?.sessionId}]});
      const result = [];
      const thought = { ...event, seq: anchor - 0.01, type: data.thinkingActive ? 'step.started' : 'step.completed', data: {
        taskId: resolvedTaskId || `thinking-${anchor}`, stepId: `thinking-${data.streamSeq ?? event.seq}`, toolName: '__thinking',
        state: data.thinkingActive ? 'running' : 'completed', modelThinking: data.modelThinking,
        thinkingMs: data.thinkingMs, thinkingActive: data.thinkingActive,
        summary: language==='en' ? 'Thinking' : '思考过程',
      } };
      if(data.modelThinking && display!=='hidden') result.push(thought);
      if (data.live && data.activeToolStepId && data.activeToolLiveLine) {
        result.push({
          ...event,
          seq: anchor - 0.005,
          type: 'step.progress',
          data: {
            taskId: data.turnTaskId || resolvedTaskId,
            stepId: data.activeToolStepId,
            liveOutputLine: data.activeToolLiveLine,
          },
        });
      }
      if (data.text || data.images?.length) {
        // Keep mid-turn assistant replies on the main conversation canvas rather than inside the execution drawer.
        const nextData = interim
          ? { ...data, interim: true, ...(resolvedTaskId ? { turnTaskId: resolvedTaskId } : {}) }
          : (resolvedTaskId && !data.turnTaskId ? { ...data, turnTaskId: resolvedTaskId } : data);
        result.push(nextData === data ? event : { ...event, data: nextData });
      }
      return result;
    });
  }
  function thinking(core, row, event) {
    if (!event.data?.modelThinking) return;
    row.classList.toggle('thinking-only', !event.data.text && !event.data.images?.length);
    row.hidden = row.classList.contains('thinking-only');

  }
  function replyForProcess(events, process) {
    const turn=String(process.taskId).split('turn-').at(-1), session=process.sessionId || process.steps?.[0]?.sessionId || String(process.taskId).split(':turn-')[0];
    const belongs=event=>!session || !(event.sourceRef?.sessionId || event.sessionId) || (event.sourceRef?.sessionId || event.sessionId)===session;
    const start=events.findLast(event=>belongs(event) && event.type==='turn.started' && String(event.data.turn)===turn);
    const lower = process.steered && Number.isFinite(process.user?.seq) ? process.user.seq : (start?.seq ?? process.position ?? process.seq);
    const nextTurn=events.find(event=>belongs(event) && event.type==='turn.started' && event.seq>lower);
    const nextUser=process.steered ? events.find(event=>belongs(event) && event.type==='user.message' && event.seq>lower) : null;
    const upper = Math.min(nextTurn?.seq ?? Infinity, nextUser?.seq ?? Infinity);
    const candidates=events.filter(event=>belongs(event) && event.type==='assistant.message' && event.seq>lower && event.seq<upper);
    return candidates.findLast(event=>!event.data?.interim) || candidates.at(-1);
  }
  function segmentProcess(process, allEvents = []) {
    if (!process || process.segmented) return process ? [process] : [];
    const pEvents = [...(process.events || [])].sort((a, b) => a.seq - b.seq);
    const realStart = pEvents.find(e => e.type === 'turn.started');
    const realEnd = pEvents.findLast(e => ['turn.ended', 'task.ended'].includes(e.type));
    const facts = pEvents.filter(e => !['turn.started', 'turn.ended', 'task.ended', 'user.message'].includes(e.type));
    const turnStartAt = process.turnStartAt || realStart?.at || process.at || facts[0]?.at;
    // Unstarted/queued messages have no steps or interim replies of their own;
    // never split them across the currently running turn's interim replies.
    if (process.queuedBehind === true || process.started === false) {
      return [{ ...process, segmentKey: process.segmentKey || process.key, turnStartAt, segmented: true }];
    }
    const eventsList = Array.isArray(allEvents) && allEvents.length ? [...allEvents].sort((a, b) => a.seq - b.seq) : [];
    if (!eventsList.length) return [{ ...process, segmentKey: process.segmentKey || process.key, turnStartAt, segmented: true }];
    const taskStr = String(process.taskId || '');
    const taskSession = taskStr.includes(':turn-') ? taskStr.split(':turn-')[0] : '';
    const processSession = process.sessionId || process.user?.sourceRef?.sessionId || process.steps?.[0]?.sessionId || taskSession;
    const bareTask = id => String(id || '').split(':').at(-1);
    const isRealTurnTask = id => /(?:^|:)turn-\d+$/.test(String(id || ''));
    const sameSession = event => {
      const s = event.sourceRef?.sessionId || event.sessionId || '';
      return !processSession || !s || s === processSession;
    };
    const boundSeq = msg => msg.progressSeq ?? (msg.data?.live ? msg.data?.streamSeq : msg.seq) ?? msg.seq;
    const factMinSeq = facts[0]?.seq ?? process.position ?? Infinity;
    const turnMatch = isRealTurnTask(process.taskId) ? eventsList.findLast(e => sameSession(e) && e.type === 'turn.started' && bareTask(`turn-${e.data?.turn}`) === bareTask(process.taskId)) : null;
    const prevBoundary = eventsList.findLast(e => sameSession(e) && ['user.message', 'turn.ended'].includes(e.type) && e.seq < factMinSeq);
    const lowerBound = process.user?.seq ?? turnMatch?.seq ?? prevBoundary?.seq ?? -Infinity;
    const searchAfter = Math.max(Number.isFinite(lowerBound) ? lowerBound : -Infinity, facts.at(-1)?.seq ?? -Infinity, Number.isFinite(process.position) ? process.position : -Infinity);
    let upperBound = Infinity;
    if (process.steered) {
      const nextSteerUser = eventsList.find(e => sameSession(e) && e.type === 'user.message' && e.seq > (process.user?.seq ?? process.position ?? -Infinity));
      upperBound = nextSteerUser?.seq ?? realEnd?.seq ?? Infinity;
    } else {
      const nextBoundary = eventsList.find(e => sameSession(e) && ['turn.started', 'user.message', 'turn.ended'].includes(e.type) && e.seq > searchAfter);
      if (nextBoundary) upperBound = nextBoundary.seq + (nextBoundary.type === 'turn.ended' ? 0 : 0);
    }
    const interims = eventsList.filter(e => {
      if (e.type !== 'assistant.message' || e.data?.interim !== true) return false;
      if (!(e.data?.text || e.data?.images?.length) || !sameSession(e)) return false;
      const s = boundSeq(e);
      if (!(s > lowerBound && s < upperBound)) return false;
      if (!process.steered && isRealTurnTask(e.data?.turnTaskId) && isRealTurnTask(process.taskId))
        return bareTask(e.data.turnTaskId) === bareTask(process.taskId);
      return true;
    }).sort((a, b) => boundSeq(a) - boundSeq(b));
    if (!interims.length) return [{ ...process, segmentKey: process.segmentKey || process.key, turnStartAt, segmented: true }];
    const buckets = Array.from({ length: interims.length + 1 }, () => []);
    const stepOwner = new Map();
    const bucketForSeq = seq => {
      let idx = 0;
      for (let k = 0; k < interims.length; k++) if (seq >= boundSeq(interims[k])) idx = k + 1;
      return idx;
    };
    for (const event of facts) {
      let idx;
      if (event.type.startsWith('step.')) {
        const sid = event.data?.stepId || event.data?.callId;
        if (sid && stepOwner.has(sid)) idx = stepOwner.get(sid);
        else {
          idx = bucketForSeq(event.seq);
          if (sid) stepOwner.set(sid, idx);
        }
      } else idx = bucketForSeq(event.seq);
      buckets[idx].push(event);
    }
    const emitted = [];
    const turnVal = realStart?.data?.turn ?? (process.turnNumber ?? bareTask(process.taskId).replace(/^turn-/, ''));
    const clampAt = (preferredAt, minAt, maxAt) => {
      const pMs = Date.parse(minAt), mMs = Date.parse(preferredAt), xMs = Date.parse(maxAt);
      if (Number.isFinite(pMs) && (!Number.isFinite(mMs) || mMs < pMs)) return minAt;
      if (Number.isFinite(xMs) && Number.isFinite(mMs) && mMs > xMs) return maxAt;
      return preferredAt || minAt || maxAt;
    };
    const sliceHasRecords = slice => {
      const byStep = new Map();
      let nonStepVisible = false;
      for (const e of slice) {
        if (e.type.startsWith('step.')) {
          if (e.data?.toolName === '__thinking') return true;
          const key = e.data?.stepId || e.data?.callId || e.seq;
          byStep.set(key, { ...(byStep.get(key) || {}), ...(e.data || {}) });
        } else if (!['approval.requested', 'approval.resolved'].includes(e.type)) {
          nonStepVisible = true;
        }
      }
      if (nonStepVisible) return true;
      for (const s of byStep.values()) {
        const failed = s.state === 'failed' || s.status === 'failed';
        const rejected = s.approvalOutcome === 'rejected' || s.approvalStatus === 'rejected';
        if (!failed || rejected) return true;
      }
      return false;
    };
    for (let i = 0; i <= interims.length; i++) {
      const slice = buckets[i], isLast = i === interims.length;
      const prevInterim = i > 0 ? interims[i - 1] : null, nextInterim = !isLast ? interims[i] : null;
      if (!isLast && (!slice.length || !sliceHasRecords(slice))) continue;
      if (isLast && !slice.length) {
        const completedEnd = realEnd && (!realEnd.data?.reason || realEnd.data.reason === 'completed');
        if (completedEnd && !process.submission) continue;
      }
      const segAt = i === 0
        ? (process.at || realStart?.at || slice[0]?.at || nextInterim?.at)
        : clampAt(slice.find(e => e.at)?.at || prevInterim.at, prevInterim.at, nextInterim?.at);
      const nextSeq = nextInterim ? nextInterim.seq : Infinity;
      const segPosition = i === 0
        ? process.position
        : prevInterim.seq + (Number.isFinite(nextSeq) && nextSeq > prevInterim.seq ? Math.min(0.05, (nextSeq - prevInterim.seq) / 2) : 0.05);
      const firstBoundarySeq = slice[0]?.seq ?? (prevInterim ? boundSeq(prevInterim) + 0.01 : (realStart?.seq ?? process.position));
      const segStart = {
        ...(realStart || {}),
        seq: firstBoundarySeq - 0.05,
        at: segAt || turnStartAt,
        type: 'turn.started',
        sourceRef: { ...(realStart?.sourceRef || process.user?.sourceRef || {}), sessionId: processSession },
        data: { ...(realStart?.data || {}), turn: turnVal, pendingRequestId: process.requestId },
      };
      const segEnd = !isLast
        ? {
            seq: (slice.at(-1)?.seq ?? firstBoundarySeq) + 0.05,
            at: nextInterim.at || segAt,
            type: 'turn.ended',
            sourceRef: { ...(nextInterim.sourceRef || {}), sessionId: processSession },
            data: { turn: turnVal, reason: 'completed', interimSplit: true },
          }
        : (realEnd ? { ...realEnd, seq: Math.max(segStart.seq, ...slice.map(e => e.seq)) + 0.05 } : null);
      const userForSeg = i === 0 ? process.user : null;
      const segEvents = [segStart, ...(userForSeg ? [userForSeg] : []), ...slice, ...(segEnd ? [segEnd] : [])];
      emitted.push({
        ...process,
        key: process.key,
        segmentKey: `${process.key}:seg-${i}`,
        messageKey: (i === 0 && !emitted.length) ? process.messageKey : undefined,
        user: i === 0 ? process.user : null,
        pending: i === 0 ? process.pending : null,
        continuation: process.continuation === true && emitted.length === 0,
        interimSegment: !isLast,
        turnStartAt,
        position: segPosition,
        at: segAt,
        events: segEvents,
        segmented: true,
      });
    }
    return emitted;
  }
  const isCommand = step => /^(shell|bash|pwsh|powershell|exec_command|run_command)$/.test(step.toolName);
  function durationText(ms, english) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const seconds = Math.floor(ms / 1000);
    const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60;
    if (!seconds) return english ? '<1s' : '不到 1 秒';
    return [hours && (english ? `${hours}h` : `${hours} 小时`),
      minutes && (english ? `${minutes}m` : `${minutes} 分钟`),
      seconds % 60 && (english ? `${seconds % 60}s` : `${seconds % 60} 秒`)].filter(Boolean).join(' ');
  }
  function elapsedText(ms, english) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return english ? `${seconds} s` : `${seconds} 秒`;
    const hours = Math.floor(seconds / 3600), minutes = Math.floor((seconds % 3600) / 60);
    if (hours > 0) return english ? `${hours}h ${minutes}m` : `${hours} 小时 ${minutes} 分`;
    return english ? `${minutes}m ${seconds % 60}s` : `${minutes} 分 ${seconds % 60} 秒`;
  }
  function liveWaitingStatus({ hasSteps, afterCompaction, processing, elapsedMs, roundElapsedMs, english, thinkingOff }) {
    const phase = processing?.phase || '';
    const modelName = typeof processing?.modelName === 'string' && processing.modelName.trim() ? processing.modelName.trim() : '';
    const modelTag = modelName ? (english ? modelName : `「${modelName}」`) : (english ? 'the model' : '模型');
    if (phase === 'memory') {
      return english ? 'Recalling relevant memories and conversation context…' : '正在检索相关记忆与对话上下文…';
    }
    if (phase === 'queued') {
      const ahead = Number.isSafeInteger(processing?.ahead) && processing.ahead > 0 ? processing.ahead : 0;
      if (english) return ahead ? `Queued (${ahead} ${ahead === 1 ? 'request' : 'requests'} ahead); waiting for ${modelTag}…` : `Queued; waiting for ${modelTag}…`;
      return ahead ? `请求已排队（前面还有 ${ahead} 个请求），等待${modelTag}空闲…` : `请求已进入队列，等待${modelTag}空闲…`;
    }
    if (phase === 'loading') {
      return english ? `Loading ${modelTag}, please wait…` : `正在切换并加载${modelTag}，请稍候…`;
    }
    if (phase === 'retrying') {
      return english ? `The model responded slowly; retrying ${modelTag}…` : `模型响应较慢或连接波动，正在自动重试…`;
    }
    if (phase === 'waiting') {
      const waitMs = hasSteps && Number.isFinite(roundElapsedMs) ? roundElapsedMs : elapsedMs;
      const waitStr = Number.isFinite(waitMs) && waitMs >= 12_000 ? elapsedText(waitMs, english) : '';
      if (!hasSteps) {
        if (english) {
          return waitStr
            ? `Sent to ${modelTag}; processing context and waiting for first token (${waitStr}; long context or cache miss takes longer)${thinkingOff ? ' · deep thinking off' : ''}…`
            : `Sent to ${modelTag}; processing context and waiting for first token…`;
        }
        return waitStr
          ? `已发送给${modelTag}，正在处理上下文并等待首字响应（已等待 ${waitStr}；长对话或未命中缓存时耗时较久）${thinkingOff ? ' · 当前已关闭深度思考' : ''}…`
          : `已发送给${modelTag}，正在处理上下文并等待首字响应…`;
      }
      if (afterCompaction) {
        if (english) return `Context compacted; waiting for ${modelTag} to continue${waitStr ? ` (${waitStr})` : ''}…`;
        return `上下文压缩已完成，正在等待${modelTag}继续生成${waitStr ? `（本轮已等待 ${waitStr}）` : ''}…`;
      }
      if (english) return `Previous step finished; waiting for ${modelTag} to continue${waitStr ? ` (${waitStr})` : ''}…`;
      return `上一步已完成，正在等待${modelTag}继续输出${waitStr ? `（本轮已等待 ${waitStr}）` : ''}…`;
    }
    if (phase === 'reasoning') {
      return english ? 'Model is thinking…' : '模型正在深度思考中…';
    }
    if (phase === 'answering') {
      return english ? `Receiving output from ${modelTag}…` : `正在接收${modelTag}输出…`;
    }
    if (!hasSteps) {
      if (Number.isFinite(elapsedMs) && elapsedMs >= 15_000) {
        return english
          ? `Preparing context and waiting for the model to start generating (${elapsedText(elapsedMs, true)})…`
          : `正在准备上下文并等待模型开始输出（已等待 ${elapsedText(elapsedMs, false)}；长对话或模型繁忙时耗时较久）…`;
      }
      return english ? 'Preparing context and waiting for the model to start generating…' : '正在准备上下文并等待模型开始输出…';
    }
    if (afterCompaction) return english ? 'Context compacted; waiting for the model to generate the next step…' : '上下文压缩已完成，正在等待模型继续生成…';
    return english ? 'Previous step finished; waiting for the model to continue…' : '上一步已完成，正在等待模型继续输出…';
  }
  const isStandaloneRecord = step => step.toolName === '__progress' || step.toolName === '__thinking';
  function processSegments(steps) {
    const segments = [];
    for (const step of steps) {
      const last = segments.at(-1);
      if (last && !isStandaloneRecord(last[0]) && !isStandaloneRecord(step)) last.push(step);
      else segments.push([step]);
    }
    return segments;
  }
  const thinkingExcerpt = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  function thinkingDurationLabel(ms, english) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    return ms < 60000 ? `${Math.round(ms / 100) / 10} ${english ? 's' : '秒'}` : durationText(ms, english);
  }
  function thinkingCard(step, saved, options) {
    const detail = saved || node('details', 'execution-step model-thinking');
    const fresh = !saved;
    const english = step.language === 'en';
    if (fresh) {
      detail.dataset.step = step.stepId;
      const summary = node('summary'), icon = node('span', 'thinking-icon'), title = node('span', 'thinking-title'), duration = node('span', 'thinking-duration'), preview = node('span', 'thinking-preview'), arrow = node('span', 'progress-chevron');
      icon.setAttribute('aria-hidden', 'true');
      if (window.WeftIcons) icon.append(window.WeftIcons.create('model', 14));
      arrow.setAttribute('aria-hidden', 'true');
      if (window.WeftIcons) arrow.append(window.WeftIcons.create('chevron', 14));
      summary.append(icon, title, duration, preview, arrow);
      summary.addEventListener('click', event => {
        if (event.defaultPrevented || event.target.closest('a,button')) return;
        detail.dataset.userToggled = detail.open ? 'closed' : 'open';
      }, true);
      const body = node('div','thinking-body'), actions = node('div','progress-detail-actions');
      const copy = detailAction('复制思考内容','copy',()=>void copyFeedback(copy,()=>
        (options.copyText || (text=>navigator.clipboard.writeText(text)))(detail.querySelector('p').textContent)));
      const collapse = detailAction('收起','chevron',()=>{
        if (globalThis.WeftMotion?.setDetailsOpen) WeftMotion.setDetailsOpen(detail, false);
        else detail.open=false;
        summary.focus();
      });
      actions.append(copy,collapse); body.append(actions,node('p')); detail.append(summary,body);
    }
    const wasActive = detail.dataset.active === 'true';
    const display = options.thinkingDisplay || 'collapsed';
    if (detail.dataset.thinkingDisplay && detail.dataset.thinkingDisplay !== display) delete detail.dataset.userToggled;
    if (fresh || detail.dataset.thinkingDisplay !== display) detail.open = step.thinkingActive ? detail.dataset.userToggled !== 'closed' : display === 'expanded';
    detail.dataset.justFinishedThinking = String(wasActive && !step.thinkingActive);
    detail.dataset.thinkingDisplay = display;
    detail.hidden = display === 'hidden';
    detail.dataset.active = String(!!step.thinkingActive);
    detail.querySelector('.thinking-title').textContent = step.thinkingActive ? (english ? 'Thinking…' : '正在思考…') : step.summary;
    const durEl = detail.querySelector('.thinking-duration');
    if (durEl) {
      const durText = !step.thinkingActive ? thinkingDurationLabel(step.thinkingMs, english) : '';
      durEl.textContent = durText;
      durEl.hidden = !durText;
    }
    const preview = detail.querySelector(':scope > summary .thinking-preview');
    const excerpt = thinkingExcerpt(step.modelThinking);
    if (preview) { preview.textContent = excerpt; preview.hidden = !excerpt; }
    const body=detail.querySelector('p');
    const scroller=detail.querySelector('.thinking-body');
    const nearBottom=!scroller || (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 48);
    if(body.textContent!==step.modelThinking){
      body.textContent = step.modelThinking;
      if(step.thinkingActive && scroller && nearBottom) scroller.scrollTop = scroller.scrollHeight;
    }
    if(globalThis.WeftMotion?.visibility)WeftMotion.details(detail);
    return detail;
  }
  function render(events, list, options = {}) {
    list.progressRender = { events, options }
    const renderCurrent = () => { const current = list.progressRender; render(current.events, list, current.options) }
    const scheduleCurrent = row => {
      list.progressUpdates ||= new Set()
      list.progressUpdates.add(row)
      if (list.progressUpdateQueued) return
      list.progressUpdateQueued = true
      requestAnimationFrame(() => {
        list.progressUpdateQueued = false
        const pending = [...list.progressUpdates]; list.progressUpdates.clear()
        if (list.isConnected && pending.some(row => row.isConnected && list.contains(row))) renderCurrent()
      })
    }
    const prepared=prepare(events, options.thinkingDisplay)
    const projection = globalThis.WeftUiCore.projectTimeline(prepared, options.approvals || [], true)
    const { ordered, cards } = projection
    const segments = options.processes
      ? options.processes.flatMap(process => segmentProcess(process, prepared))
      : projection.groups.flatMap(group => {
          const groupEvents = WeftUiCore.progressEvents(prepared, group)
          const proc = { key: group.taskId || `group-${group.seq}`, taskId: group.taskId, sessionId: group.sessionId, position: group.seq, at: groupEvents[0]?.at, events: groupEvents }
          return segmentProcess(proc, prepared)
        })
    const groups = segments.flatMap(process => {
      const segEvents = prepare(process.events, options.thinkingDisplay)
      const projected = WeftUiCore.projectTimeline(segEvents, options.approvals || [], true)
      const blocks = projected.groups.length
        ? projected.groups
        : (!process.interimSegment && process.events?.length ? [{ seq: process.position, taskId: process.taskId, sessionId: process.sessionId, steps: [], language: WeftUiCore.progressLanguage(segEvents, process) }] : [])
      return blocks.map(block => ({
        ...block,
        presentationKey: process.segmentKey || process.key,
        turnKey: process.key,
        messageKey: process.messageKey,
        nativeStarted: process.started,
        queuedBehind: process.queuedBehind === true,
        queueTaskId: process.queueTaskId || null,
        queueMode: process.queueMode || null,
        receiptId: process.receiptId || null,
        requestId: process.requestId || null,
        continuation: process.continuation === true,
        turnNumber: process.turnNumber ?? null,
        interimSegment: process.interimSegment === true,
        turnStartAt: process.turnStartAt,
        submission: process.submission,
        failureCode: process.failureCode,
        position: (process.position ?? block.seq) + (options.processes ? 0.1 : 0),
        events: projected.ordered,
      }))
    }).sort((a, b) => a.position - b.position)
    const existing = new Map([...list.children].filter(n => n.dataset.timeline).map(n => [n.dataset.timeline, n]))
    const seen = new Set()
    const put = (key, seq, build) => {
      seen.add(key); let row = existing.get(key)
      if (!row) { row = node(options.tag || 'li', 'timeline-entry'); row.dataset.timeline = key; existing.set(key, row) }
      const previousSeq = row.dataset.seq
      row.dataset.seq = String(seq); build(row)
      const before = [...list.children].find(n => n !== row && Number(n.dataset.seq) > seq)
      if (before) { if (row.nextElementSibling !== before) list.insertBefore(row, before) }
      else if (!row.parentNode || previousSeq !== String(seq)) list.append(row)
      return row
    }
    const lastStarted=groups.findLast(block=>block.nativeStarted!==false)
    for (const block of groups) put(`steps-${options.processKey?.(block) || block.presentationKey || block.seq}`, block.position ?? WeftUiCore.progressPosition(ordered, block, true), row => {
      const ordered=block.events || projection.ordered
      const started=ordered.findLast(event=>event.type==='turn.started' && event.seq<=block.seq)
      const waiting=block.nativeStarted===false ? '正在思考…' : options.waiting
      block.steps = block.steps.map(step=>globalThis.WeftUiCore.executionPresentation(step,options.executions))
      const previous = row.querySelector('.execution-block')
      const expandedForObjects = new Set(previous?.open ? [...previous.querySelectorAll('.execution-step:not(.model-thinking)')].map(step=>step.dataset.step) : [])
      const currentForObjects = block.steps.filter(step => step.state === 'running').at(-1)
      row.progressDetails ||= new Map()
      for (const step of block.steps) {
        const seq = step.detailRef?.seq, cached = row.progressDetails.get(seq)
        if (cached && cached !== 'loading') {
          step.summary = block.language === 'en' ? globalThis.WeftUiCore.toolSummary(step.toolName, cached.arguments || step.arguments, block.language) : cached.summary; step.arguments = cached.arguments; step.interrupted = cached.interrupted
        } else if (Number.isSafeInteger(seq) && !cached && options.readDetail && (expandedForObjects.has(String(step.stepId)) || step === currentForObjects || step.state === 'failed')) {
          row.progressDetails.set(seq, 'loading')
          void options.readDetail(seq).then(data => {
            const args = {...globalThis.WeftUiCore.toolArguments(data.text),...(typeof data.description==='string'?{description:data.description}:{})}
            row.progressDetails.set(seq, Object.keys(args).length ? {summary: globalThis.WeftUiCore.toolSummary(step.toolName, args, block.language), arguments: args, interrupted: globalThis.WeftUiCore.interruptionFromDetail(data.text,step)} : {summary: step.summary})
            if (row.isConnected && list.contains(row)) { delete row.dataset.signature; scheduleCurrent(row) }
          }).catch(() => { row.progressDetails.set(seq, {summary: step.summary}) })
        }
      }
      const stopView = options.stopViews?.[block.taskId]
      const outcome = block.submission==='failed' ? {terminal:true,reason:'failed'} : globalThis.WeftUiCore.turnOutcome(ordered, block.taskId,stopView)
      const terminal = outcome.terminal || stopView?.terminal
      const lastBlock = groups.filter(group=>group.taskId===block.taskId).at(-1) === block
      const displayOutcome = (!lastBlock || options.quietFailure) && ['error','failed','blocked'].includes(outcome.reason) ? {...outcome,reason:'ended'} : outcome
      const terminalFailed = ['error','failed','blocked'].includes(displayOutcome.reason?.kind || displayOutcome.reason || displayOutcome.status)
      const isHiddenFailedTool = step => !terminalFailed && !['__thinking','__progress'].includes(step.toolName) &&
        globalThis.WeftUiCore.executionState(step) === 'failed' &&
        step.approvalOutcome !== 'rejected' && step.approvalStatus !== 'rejected'
      const visibleSteps = block.steps.filter(step => !isHiddenFailedTool(step))
      const tools = visibleSteps.filter(step=>!['__thinking','__progress'].includes(step.toolName))
      const thought = visibleSteps.filter(step=>step.toolName === '__thinking').at(-1)
      const thinkingOnly=!!thought && visibleSteps.every(step=>step.toolName==='__thinking');
      const current = visibleSteps.filter(step=>step.state === 'running').at(-1)
      // Single-source header resolution: submission failure > terminal > stop > live thinking/tool > waiting.
      const view = globalThis.WeftUiCore.progressText(tools, {...displayOutcome,language:block.language})
      const english = block.language === 'en';
      const stepCountBadge = tools.length ? (english ? `${tools.length} ${tools.length === 1 ? 'step' : 'steps'}` : `${tools.length} 步`) : '';
      let settledSummaryBadge = '';
      if (block.submission) {
        view.text = sendFailure(block, 0)
          || (block.submission==='failed' ? block.language==='en'?'Message not sent. Please retry.':'消息未能发送，请重试。'
          : block.language==='en'?'Delivery needs checking. Please check the send status.':'发送结果待核对，请检查状态。')
        view.running = false
      } else if (terminal) {
        view.running = false
        if (block.interimSegment) {
          if (thinkingOnly) {
            view.text = english ? 'Thinking' : '思考过程';
          } else if (outcome.reason === 'completed' && !view.failed && !tools.some(step => step.approvalStatus === 'pending' || step.approvalOutcome === 'rejected')) {
            if (tools.length && view.text) settledSummaryBadge = stepCountBadge;
          } else if (stepCountBadge) {
            settledSummaryBadge = stepCountBadge;
          }
        } else if (outcome.reason==='completed' && !view.failed && !tools.some(step=>step.approvalStatus==='pending' || step.approvalOutcome==='rejected')) {
          const session = block.sessionId || block.steps[0]?.sessionId
          const start = ordered.findLast(event=>event.type==='turn.started' && event.seq<=block.seq && (!session || (event.sessionId||event.sourceRef?.sessionId)===session))
          const end = ordered.findLast(event=>['turn.ended','task.ended'].includes(event.type)&&WeftUiCore.turnOutcome([event],block.taskId).terminal)
          const ms = Date.parse(end?.at)-Date.parse(block.turnStartAt || start?.at || block.steps[0]?.at)
          const duration = durationText(ms, english)
          if (duration) {
            if (tools.length && view.text) settledSummaryBadge = `${view.text} · ${stepCountBadge}`;
            view.text = english ? `Took ${duration}` : `用时 ${duration}`
          } else if (stepCountBadge) {
            settledSummaryBadge = stepCountBadge;
          }
        } else if (stepCountBadge) {
          settledSummaryBadge = stepCountBadge;
        }
      } else {
        if (block.queuedBehind && !visibleSteps.length) {
          const isSteer = block.queueMode === 'steer';
          view.text = english
            ? (isSteer ? 'Steer queued after current step…' : 'Queued behind current reply…')
            : (isSteer ? '将在当前步骤后插话…' : '排队等待上一条完成…');
          view.running = false
        } else if (!visibleSteps.length) {
          view.text = WeftUiCore.progressWaitingText(waiting || '正在思考…', block.language); view.running = true
        } else if (current?.toolName === '__thinking') {
          view.text = block.language==='en' ? 'Thinking…' : '正在思考…'; view.running = true
        } else if (!tools.length && thought) {
          if (thought.thinkingActive === false) { view.text = block.language==='en' ? 'Answering…' : '正在回复…'; view.running = true }
          else { view.text = block.language==='en' ? 'Thinking…' : '正在思考…'; view.running = true }
        } else if (!stopView && !view.running && !view.failed && !block.interimSegment &&
            visibleSteps.every(step => globalThis.WeftUiCore.executionState(step) === 'completed')) {
          const fallbackWait = thought?.thinkingActive
            ? (block.language === 'en' ? 'Thinking…' : '正在思考…')
            : (waiting || (block.language === 'en' ? 'Thinking…' : '正在思考…'));
          view.text = WeftUiCore.progressWaitingText(fallbackWait, block.language); view.running = true
        }
        if (stopView && !stopView.terminal) {
          view.text = `${view.text} · ${WeftUiCore.progressWaitingText(stopView.text, block.language)}`; view.running = true
        }
      }
      const running = view.running
      const startedAt=Date.parse(block.turnStartAt || started?.at || current?.at);
      const elapsedMs = Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : NaN;
      const lastStepAt = Date.parse(visibleSteps.at(-1)?.at || '');
      const roundElapsedMs = Number.isFinite(lastStepAt) ? Math.max(0, Date.now() - lastStepAt) : NaN;
      const elapsedSuffix = /(?:\d+ (?:小时|h) \d+ (?:分|m)|\d+ (?:分|m) \d+ (?:秒|s)|\d+ (?:秒|s))$/;
      const elapsed = running ? Number.isFinite(startedAt) ? elapsedText(elapsedMs, english)
        : elapsedSuffix.exec(waiting || '')?.[0] || '' : ''
      if (running) view.text = view.text.replace(new RegExp(`\\s*${elapsedSuffix.source}`), '')
      const liveWaitingText = running && !block.submission && !view.failed && !current && !thinkingOnly
        ? liveWaitingStatus({
            hasSteps: visibleSteps.length > 0,
            afterCompaction: visibleSteps.at(-1)?.toolName === 'compaction',
            processing: block.nativeStarted === false ? null : options.processing,
            elapsedMs,
            roundElapsedMs,
            english,
            thinkingOff: options.thinkingOff === true,
          })
        : '';
      const countBadgeText = settledSummaryBadge || stepCountBadge;
      const queueKey = block.queuedBehind && !visibleSteps.length ? (block.queueTaskId || block.receiptId || block.requestId || null) : null;
      const queueBusy = !!(queueKey && options.isQueuedTaskBusy?.(queueKey));
      const procSig = block.nativeStarted === false || !options.processing ? null : [options.processing.phase || '', options.processing.ahead ?? null, options.processing.modelName || ''];
      const liveTailText = running && current?.liveOutputLine ? String(current.liveOutputLine).trim() : '';
      const syncLiveTail = (hostRow, anchorDetails, tailText) => {
        const existingTail = hostRow.querySelector(':scope > .execution-live-tail');
        if (!tailText) {
          existingTail?.remove();
          return;
        }
        let tail = existingTail;
        let code;
        if (!tail) {
          tail = node('div', 'execution-live-tail');
          tail.setAttribute('aria-live', 'off');
          const prefix = node('span', 'execution-live-tail-prefix', '↳');
          prefix.setAttribute('aria-hidden', 'true');
          code = node('code', 'execution-live-tail-text');
          tail.append(prefix, code);
        } else {
          code = tail.querySelector('.execution-live-tail-text');
        }
        if (code && code.textContent !== tailText) code.textContent = tailText;
        if (tail.title !== tailText) tail.title = tailText;
        if (anchorDetails && tail.previousElementSibling !== anchorDetails) anchorDetails.after(tail);
      };
      const signature = JSON.stringify(
        [block, outcome, stopView, options.thinkingDisplay, queueKey, queueBusy, procSig, options.thinkingOff === true],
        (k, v) => (k === 'liveOutputLine' ? undefined : v),
      )
      row.dataset.running = String(running)
      if (running && Number.isFinite(startedAt)) {
        row.dataset.startedAt = String(startedAt);
        row.dataset.english = String(english);
        row.dataset.liveWaiting = String(!!liveWaitingText);
        row.dataset.hasSteps = String(visibleSteps.length > 0);
        row.dataset.afterCompaction = String(visibleSteps.at(-1)?.toolName === 'compaction');
        row.dataset.lastStepAt = Number.isFinite(lastStepAt) ? String(lastStepAt) : '';
        row.dataset.thinkingOff = String(options.thinkingOff === true);
        row._liveProcessing = block.nativeStarted === false ? null : options.processing;
      } else {
        delete row.dataset.startedAt;
        delete row.dataset.liveWaiting;
        delete row._liveProcessing;
      }
      if (row.dataset.signature === signature) {
        // A stage/timer update must not detach a focused or scrolling summary.
        const text = previous?.querySelector('.inline-progress-text')
        if (text) {if(globalThis.WeftReplyMotion)WeftReplyMotion.status(text,view.text,running,block.steps.length <= (globalThis.WeftMotion?.listLimit || 20));else if(text.textContent!==view.text)text.textContent=view.text}
        text?.classList.toggle('is-running', running)
        const timer = previous?.querySelector('.progress-elapsed'); if(timer)timer.textContent=elapsed
        const liveStatusNode = previous?.querySelector('.execution-live-status');
        if (liveStatusNode && liveWaitingText && liveStatusNode.textContent !== liveWaitingText) liveStatusNode.textContent = liveWaitingText;
        syncLiveTail(row, previous, liveTailText);
        if(previous?.querySelector('summary'))previous.querySelector('summary').title=[view.text,countBadgeText,elapsed].filter(Boolean).join(' · ');
        const indicator = previous?.querySelector('.progress-indicator'); if(indicator)indicator.hidden=!running
        previous?.querySelector('summary')?.setAttribute('aria-label', `${view.text}${english ? previous.open ? ', expanded' : ', collapsed' : previous.open ? '，已展开' : '，已收起'}`)
        return
      }
      row.dataset.signature = signature
      const focused = document.activeElement
      const hadFocus = row.contains?.(focused)
      const savedSteps = new Map([...row.querySelectorAll('.execution-step')].map(detail => [detail.dataset.step, detail]))
      // stepCard mutates reused nodes, so compare with their state before paint.
      const savedStepStates = new Map([...savedSteps].map(([key, detail]) => [key, detail.dataset.state]))
      const newFailure=view.failed && row.dataset.failed!=='true';row.dataset.failed = String(!!view.failed)
      const details = previous || node('details', 'execution-block')
      if (!previous) details.dataset.replyProcess = 'true'
      details.dataset.motion = 'unfold'
      const justFinished = terminal && details.dataset.terminal === 'false';
      const wasQueuedBehind = previous?.dataset.queuedBehind === 'true';
      const justDequeued = wasQueuedBehind && !block.queuedBehind && !terminal && details.dataset.userToggled !== 'closed';
      const wasThinkingOnly = !!previous?.classList.contains('thinking-process');
      const toolsJustArrived = !terminal && wasThinkingOnly && !thinkingOnly && details.dataset.userToggled !== 'closed';
      const activeLiveThinking = !terminal && thought?.thinkingActive === true && (!thinkingOnly || options.thinkingDisplay === 'expanded') && details.dataset.userToggled !== 'closed';
      const closing = !!(previous?.open && justFinished && !view.failed && !thinkingOnly && globalThis.WeftMotion?.setDetailsOpen);
      if (!closing) details.open = newFailure || toolsJustArrived || activeLiveThinking || justDequeued || (!previous ? (!terminal && !block.queuedBehind) : justFinished && !view.failed && !thinkingOnly ? false : previous.open);
      if(thinkingOnly && (!wasThinkingOnly || details.dataset.thinkingDisplay!==(options.thinkingDisplay || 'collapsed'))) {
        delete details.dataset.userToggled;
        details.open = options.thinkingDisplay === 'expanded';
      }
      details.dataset.thinkingDisplay=options.thinkingDisplay || 'collapsed';
      details.classList.toggle('thinking-process',thinkingOnly);
      details.dataset.terminal = String(!!terminal);
      details.dataset.queuedBehind = String(!!block.queuedBehind);
      if (block.interimSegment) details.dataset.interimSegment = 'true';
      else delete details.dataset.interimSegment;
      const hasRecords = !!(visibleSteps.length || block.submission || view.failed || running);
      details.dataset.hasRecords = String(hasRecords);
      row.dataset.running = String(running)
      row.classList.toggle('has-failure', !!view.failed)
      const summary = details.querySelector('summary') || node('summary', 'inline-progress-summary')
      if(!previous) summary.addEventListener('click', event => {
        if (event.defaultPrevented || event.target.closest('a,button,input,select,textarea')) return;
        if (details.dataset.hasRecords !== 'true') { event.preventDefault(); return; }
        details.dataset.userToggled = details.open ? 'closed' : 'open';
      }, true);
      // The phone uses native details/CSS rather than desktop WeftMotion.
      if(!previous&&!globalThis.WeftMotion?.visibility)details.addEventListener('click',event=>{
        if(event.defaultPrevented||event.target.closest('summary')!==summary||event.target.closest('a,button,input,select,textarea')||details.open)return;
        if (details.dataset.hasRecords !== 'true') { event.preventDefault(); return; }
        details.open=true;delete row.dataset.signature;renderCurrent();details.open=false;
      },true);
      summary.title=[view.text,countBadgeText,elapsed].filter(Boolean).join(' · ');
      if (hasRecords) summary.setAttribute('role', 'button')
      else summary.removeAttribute('role')
      let indicator = summary.querySelector(':scope > .progress-indicator')
      if (!indicator) {
        indicator = node('span', 'progress-indicator'); indicator.setAttribute('aria-hidden', 'true')
        indicator.append(node('i'), node('i'), node('i'))
        summary.prepend(indicator)
      }
      indicator.hidden = !running
      let thinkIcon = summary.querySelector(':scope > .thinking-icon')
      if (!thinkIcon) {
        thinkIcon = node('span', 'thinking-icon'); thinkIcon.setAttribute('aria-hidden', 'true')
        if (window.WeftIcons) thinkIcon.append(window.WeftIcons.create('model', 14))
        indicator.after(thinkIcon)
      }
      thinkIcon.hidden = !thinkingOnly || running
      const statusIconName = !running && !thinkingOnly ? (view.failed ? 'warn' : outcome.reason === 'completed' ? 'allow' : 'clock') : ''
      let statusIcon = summary.querySelector(':scope > .progress-status-icon')
      if (!statusIcon) {
        statusIcon = node('span', 'progress-status-icon'); statusIcon.setAttribute('aria-hidden', 'true')
        thinkIcon.after(statusIcon)
      }
      statusIcon.hidden = !statusIconName
      if (statusIconName && statusIcon.dataset.icon !== statusIconName && window.WeftIcons) {
        statusIcon.replaceChildren(window.WeftIcons.create(statusIconName, 14))
        statusIcon.dataset.icon = statusIconName
      }
      const text = summary.querySelector('.inline-progress-text') || node('span', 'inline-progress-text')
      if(globalThis.WeftReplyMotion)WeftReplyMotion.status(text,view.text,running,block.steps.length <= (globalThis.WeftMotion?.listLimit || 20));else text.textContent = view.text
      text.classList.toggle('is-running', running)
      text.setAttribute('aria-live', 'polite')
      if (!text.parentNode) summary.append(text)
      let countEl = summary.querySelector(':scope > .progress-step-count')
      if (!countEl) { countEl = node('span', 'progress-step-count'); summary.append(countEl) }
      countEl.textContent = countBadgeText
      countEl.hidden = !countBadgeText || thinkingOnly
      const timer = summary.querySelector('.progress-elapsed') || node('span','progress-elapsed');timer.textContent=elapsed
      if (!timer.parentNode)summary.append(timer)
      let outerPreview = summary.querySelector(':scope > .thinking-preview')
      if (!outerPreview) {
        outerPreview = node('span', 'thinking-preview')
        const existingArrow = summary.querySelector(':scope > .progress-chevron')
        if (existingArrow) summary.insertBefore(outerPreview, existingArrow)
        else summary.append(outerPreview)
      }
      const outerExcerpt = thinkingOnly && thought?.modelThinking ? thinkingExcerpt(thought.modelThinking) : ''
      outerPreview.textContent = outerExcerpt
      outerPreview.hidden = !outerExcerpt
      const existingQueueActions = summary.querySelector(':scope > .queued-inline-actions')
      if (queueKey && (options.steerQueuedTask || options.cancelQueuedTask)) {
        const actions = existingQueueActions || node('span', 'queued-inline-actions')
        actions._queueKey = queueKey
        actions._steerHandler = options.steerQueuedTask || null
        actions._cancelHandler = options.cancelQueuedTask || null
        let steerBtn = actions.querySelector(':scope > button[data-queue-action="steer"]')
        if (options.steerQueuedTask) {
          const label = english ? 'Send now' : '插队发送'
          if (!steerBtn) {
            steerBtn = node('button', 'queued-inline-action is-steer', label)
            steerBtn.type = 'button'
            steerBtn.dataset.queueAction = 'steer'
            steerBtn.addEventListener('click', event => {
              event.preventDefault(); event.stopPropagation()
              if (actions._queueKey && actions._steerHandler) void actions._steerHandler(actions._queueKey)
            })
            actions.prepend(steerBtn)
          } else if (steerBtn.textContent !== label) {
            steerBtn.textContent = label
          }
          steerBtn.disabled = queueBusy
          steerBtn.title = english ? 'Send immediately into the current reply' : '取消排队并立即插队引导当前回复'
        } else {
          steerBtn?.remove()
        }
        let cancelBtn = actions.querySelector(':scope > button[data-queue-action="cancel"]')
        if (options.cancelQueuedTask) {
          const label = english ? 'Cancel' : '取消'
          if (!cancelBtn) {
            cancelBtn = node('button', 'queued-inline-action is-cancel', label)
            cancelBtn.type = 'button'
            cancelBtn.dataset.queueAction = 'cancel'
            cancelBtn.addEventListener('click', event => {
              event.preventDefault(); event.stopPropagation()
              if (actions._queueKey && actions._cancelHandler) void actions._cancelHandler(actions._queueKey)
            })
            actions.append(cancelBtn)
          } else if (cancelBtn.textContent !== label) {
            cancelBtn.textContent = label
          }
          cancelBtn.disabled = queueBusy
          cancelBtn.title = english ? 'Cancel this queued message' : '取消这条排队消息'
        } else {
          cancelBtn?.remove()
        }
        const existingArrow = summary.querySelector(':scope > .progress-chevron')
        if (!actions.parentNode) {
          if (existingArrow) summary.insertBefore(actions, existingArrow)
          else summary.append(actions)
        }
      } else {
        existingQueueActions?.remove()
      }
      let arrow = summary.querySelector(':scope > .progress-chevron')
      if (!arrow) {
        arrow = node('span', 'progress-chevron'); arrow.setAttribute('aria-hidden', 'true')
        if (window.WeftIcons) arrow.append(window.WeftIcons.create('chevron', 16))
        summary.append(arrow)
      }
      arrow.hidden = !hasRecords
      details.progressAccessibility = () => { summary.setAttribute('aria-expanded', String(details.open)); summary.setAttribute('aria-label', `${text.textContent}${english ? details.open ? ', expanded' : ', collapsed' : details.open ? '，已展开' : '，已收起'}`) }
      if (!previous) details.addEventListener('toggle', () => { details.progressAccessibility(); if (details.open && details.isConnected && !details.querySelector('.execution-records')?.children.length) { delete row.dataset.signature; renderCurrent() } }); details.progressAccessibility()
      const records = details.querySelector('.execution-records') || node('div', 'execution-records')
      // unfold is owned by details::details-content, not a second closed grid.
      if (!summary.parentNode) details.append(summary)
      if (!records.parentNode) details.append(records)
      // A collapsed process needs only its summary. Build its records when the
      // reader opens it instead of mounting an entire hidden tool history.
      if (details.open) {
      const savedNotes = new Map([...records.querySelectorAll('[data-progress-note]')].map(detail => [detail.dataset.progressNote,detail]))
      const savedGroups = new Map([...records.querySelectorAll('details[data-step-group]')].map(detail => [detail.dataset.stepGroup, detail]))
      const groupBucketFor = step => {
        if (!step || ['__thinking','__progress','todo_write','write_file','edit_file','write','edit','create_file','apply_patch'].includes(step.toolName)) return null;
        if (WeftUiCore.executionState(step) !== 'completed') return null;
        const name = String(step.toolName || '').toLowerCase();
        if (/^(shell|bash|pwsh|powershell|exec_command|run_command)$/.test(name)) return 'command';
        if (/^(read|read_file)$/.test(name)) return 'read';
        if (/^(list_files|glob_files|search_files)$/.test(name)) return 'search';
        if (name.startsWith('desktop_')) return 'desktop';
        if (/^(web_fetch|web_search|browser)$/.test(name)) return 'web';
        return null;
      };
      const buildStepCard = step => {
        const card = WeftTimelineCards.step(WeftUiCore.stepPresentation(step,{...displayOutcome,language:block.language,humanCopy:true}),savedSteps.get(String(step.stepId)),running,options);
        if (newFailure && card.dataset.state === 'failed') { card.open = true; void card.loadDetail?.(); }
        return card;
      };
      const buildGroupCard = (bucket, items) => {
        const groupId = `${bucket}:${items[0].stepId}:${items.at(-1).stepId}`;
        const prevGroup = savedGroups.get(groupId) || [...savedGroups.values()].find(g => g.dataset.stepGroup?.startsWith(`${bucket}:${items[0].stepId}:`));
        const grp = prevGroup || node('details', 'execution-step execution-step-group');
        grp.dataset.stepGroup = groupId;
        grp.dataset.state = 'completed';
        grp.dataset.motion = 'unfold';
        const iconMap = { command: 'terminal', read: 'file', search: 'search', desktop: 'tool', web: 'web' };
        const labelMap = english
          ? { command: n => `Ran ${n} commands`, read: n => `Read ${n} files`, search: n => `Searched ${n} times`, desktop: n => `${n} desktop actions`, web: n => `${n} web requests` }
          : { command: n => `已运行 ${n} 个命令`, read: n => `已读取 ${n} 个文件`, search: n => `已检索 ${n} 次文件`, desktop: n => `已执行 ${n} 次桌面操作`, web: n => `已访问 ${n} 次网页` };
        const totalMs = items.reduce((sum, s) => {
          const d = Date.parse(s.endAt) - Date.parse(s.at);
          return sum + (Number.isFinite(d) && d > 0 ? d : 0);
        }, 0);
        const durLabel = totalMs > 0 ? (totalMs < 60000 ? `${Math.round(totalMs / 100) / 10} ${english ? 's' : '秒'}` : `${Math.floor(totalMs / 60000)}${english ? 'm ' : ' 分 '}${Math.floor((totalMs % 60000) / 1000)}${english ? 's' : ' 秒'}`) : '';
        let sumEl = grp.querySelector(':scope > summary');
        let bodyEl = grp.querySelector(':scope > .execution-step-group-list');
        if (!sumEl) {
          sumEl = node('summary', 'execution-step-group-summary');
          const ic = node('span', 'step-type-icon'); ic.setAttribute('aria-hidden', 'true');
          if (window.WeftIcons) ic.append(WeftIcons.create(iconMap[bucket] || 'tool', 16));
          const titleEl = node('span', 'step-title', '');
          const timeEl = node('time', 'step-time', '');
          const ch = node('span', 'progress-chevron'); ch.setAttribute('aria-hidden', 'true');
          if (window.WeftIcons) ch.append(WeftIcons.create('chevron', 16));
          sumEl.append(ic, titleEl, timeEl, ch);
          bodyEl = node('div', 'execution-step-group-list');
          grp.append(sumEl, bodyEl);
        }
        const titleText = labelMap[bucket](items.length);
        const titleNode = sumEl.querySelector('.step-title');
        if (titleNode && titleNode.textContent !== titleText) titleNode.textContent = titleText;
        const timeNode = sumEl.querySelector('.step-time');
        if (timeNode && timeNode.textContent !== durLabel) timeNode.textContent = durLabel;
        reconcile(bodyEl, items.map(buildStepCard));
        return grp;
      };
      const recordNodes = [];
      for (let i = 0; i < visibleSteps.length; i++) {
        const step = visibleSteps[i];
        if(step.toolName==='__thinking') {
          const card=thinkingCard(step,savedSteps.get(String(step.stepId)),options);
          if(thinkingOnly){
            card.dataset.wasThinkingOnly='true';
            card.open=true;
            card.querySelector('summary').hidden=true;
          } else {
            const leftThinkingOnly=card.dataset.wasThinkingOnly==='true';
            delete card.dataset.wasThinkingOnly;
            card.querySelector('summary').hidden=false;
            if(step.thinkingActive) {
              if(card.dataset.userToggled!=='closed') card.open=true;
            } else if(leftThinkingOnly || card.dataset.justFinishedThinking==='true') {
              if(card.dataset.userToggled!=='open') card.open=(options.thinkingDisplay === 'expanded');
            }
          }
          recordNodes.push(card);
          continue;
        }
        if(step.toolName==='__progress') {
          const note=savedNotes.get(String(step.stepId)) || WeftContent.create('','execution-note markdown-body');
          note.dataset.progressNote=String(step.stepId);WeftContent.update(note,step.progressText);recordNodes.push(note);
          continue;
        }
        const bucket = groupBucketFor(step);
        if (bucket) {
          let j = i + 1;
          while (j < visibleSteps.length && groupBucketFor(visibleSteps[j]) === bucket) j++;
          if (j - i >= 3) {
            recordNodes.push(buildGroupCard(bucket, visibleSteps.slice(i, j)));
            i = j - 1;
            continue;
          }
        }
        recordNodes.push(buildStepCard(step));
      }
      if(!recordNodes.length && block.submission) {
        const empty=records.querySelector('.execution-empty') || node('p','execution-empty');
        const text=sendFailure(block, 1)
          || (english?'Your message is kept here. Check delivery before retrying.':'消息仍保留在这里，核对发送状态后可以重试。');
        if(empty.textContent!==text)empty.textContent=text;recordNodes.push(empty);
      }
      if(view.failed && !block.submission && !visibleSteps.length) {
        const failure=records.querySelector('.execution-failure') || node('p','execution-failure');
        if(failure.textContent!==view.text)failure.textContent=view.text;recordNodes.unshift(failure);
      }
      if (liveWaitingText) {
        const liveStatus = records.querySelector('.execution-live-status') || node('p', 'execution-live-status');
        if (liveStatus.textContent !== liveWaitingText) liveStatus.textContent = liveWaitingText;
        recordNodes.push(liveStatus);
      }
      reconcile(records,recordNodes);
      }
      const extractTodoItems = () => {
        const todoStep = visibleSteps.filter(s => s.toolName === 'todo_write').at(-1);
        if (!todoStep) return null;
        const parsedArgs = WeftUiCore.toolArguments(todoStep.arguments);
        if (Array.isArray(parsedArgs?.items) && parsedArgs.items.length) {
          return parsedArgs.items.map(it => ({
            content: String(it?.content || '').trim(),
            status: String(it?.status || 'pending').toLowerCase(),
          })).filter(it => it.content);
        }
        const rawOut = String(todoStep.output || todoStep.preview || '');
        const parsed = [];
        for (const line of rawOut.split(/\r?\n/)) {
          const m = /^\s*\d+\.\s*\[(x|~|-|\s)\]\s*(.+)$/.exec(line);
          if (!m) continue;
          const status = m[1] === 'x' ? 'completed' : m[1] === '~' ? 'in_progress' : m[1] === '-' ? 'cancelled' : 'pending';
          parsed.push({ content: m[2].trim(), status });
        }
        return parsed.length ? parsed : null;
      };
      const todoItems = extractTodoItems();
      const existingTodo = row.querySelector(':scope > .turn-todo-card');
      let todoCard = null;
      if (todoItems && todoItems.length) {
        const sig = JSON.stringify(todoItems);
        todoCard = existingTodo || node('section', 'turn-todo-card');
        if (todoCard.dataset.todoSig !== sig) {
          todoCard.dataset.todoSig = sig;
          const doneCount = todoItems.filter(i => i.status === 'completed').length;
          const pct = Math.round((doneCount / todoItems.length) * 100);
          const head = node('div', 'turn-todo-head');
          const headLeft = node('span', 'turn-todo-title');
          if (window.WeftIcons) headLeft.append(WeftIcons.create('check', 14));
          headLeft.append(node('span', '', english ? 'Task Checklist' : '任务清单'));
          const badge = node('span', 'turn-todo-count', `${doneCount} / ${todoItems.length}`);
          head.append(headLeft, badge);
          const bar = node('div', 'turn-todo-bar');
          const fill = node('span', 'turn-todo-bar-fill');
          fill.style.width = `${pct}%`;
          bar.append(fill);
          const ul = node('ul', 'turn-todo-list');
          for (const item of todoItems) {
            const li = node('li', `turn-todo-item is-${item.status}`);
            const mark = node('span', 'turn-todo-mark');
            mark.setAttribute('aria-hidden', 'true');
            mark.textContent = item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '●' : item.status === 'cancelled' ? '–' : '○';
            li.append(mark, node('span', 'turn-todo-text', item.content));
            ul.append(li);
          }
          todoCard.replaceChildren(head, bar, ul);
        }
      } else {
        existingTodo?.remove();
      }
      const existingHead = row.querySelector(':scope > .turn-round-head');
      if (block.continuation) {
        const labelText = english
          ? (block.turnNumber ? `Auto-continued · Round ${block.turnNumber}` : 'Auto-continued')
          : (block.turnNumber ? `自动继续 · 第 ${block.turnNumber} 轮` : '自动继续执行');
        const roundHead = existingHead || node('div', 'turn-round-head');
        if (!existingHead) {
          const pill = node('span', 'turn-round-pill');
          if (window.WeftIcons) pill.append(window.WeftIcons.create('sync', 12));
          pill.append(node('span', 'turn-round-label', labelText));
          roundHead.append(pill);
        } else {
          const labelNode = roundHead.querySelector('.turn-round-label');
          if (labelNode && labelNode.textContent !== labelText) labelNode.textContent = labelText;
        }
        const children = todoCard ? [roundHead, details, todoCard] : [roundHead, details];
        if (!previous) row.replaceChildren(...children);
        else {
          if (!existingHead) row.prepend(roundHead);
          if (todoCard && !todoCard.parentNode) row.append(todoCard);
        }
      } else {
        existingHead?.remove();
        const children = todoCard ? [details, todoCard] : [details];
        if (!previous) row.replaceChildren(...children);
        else if (todoCard && !todoCard.parentNode) row.append(todoCard);
      }
      syncLiveTail(row, details, liveTailText);
      if(globalThis.WeftMotion?.visibility)WeftMotion.details(details,()=>{delete row.dataset.signature;renderCurrent()});
      if (!previous) requestAnimationFrame(()=>globalThis.WeftReplyMotion?.reveal(summary,'status'))
      if (hadFocus && (!row.contains(focused) || closing)) summary.focus({ preventScroll: true })
      if (closing) WeftMotion.setDetailsOpen(details, false);
    })
    for (const event of cards) {
      if (!/^(question\.|artifact\.|task\.queued)/.test(event.type)) continue
      const family = event.type.split('.')[0], data = { ...event.data, ...(family === 'artifact' ? options.artifacts?.find(artifact => artifact.artifactId === event.data?.artifactId) : {}) }
      const key = family === 'approval' ? data.approvalId : family === 'question' ? data.callId || data.stepId : data.artifactId || event.seq
      if (seen.has(`${family}-${key}`)) continue
      // A resolution updates the original card; it never moves the request.
      const start = ordered.find(e => e.type === `${family}.${family === 'approval' ? 'requested' : 'asked'}` &&
        (family === 'approval' ? e.data?.approvalId : e.data?.callId || e.data?.stepId) === key) || event
      put(`${family}-${key}`, start.seq, row => {
        row.dataset[`timeline${family[0].toUpperCase()}${family.slice(1)}`] = String(key)
        const resolved = ordered.find(e => e.seq > start.seq &&
          (family === 'approval' ? e.type === 'approval.resolved' && e.data?.approvalId === key
            : family === 'question' && e.type === 'question.answered' && (e.data?.callId || e.data?.stepId) === key))
        if (family === 'question') {
          const question = options.questions?.find(question => question.observedSeq === start.seq);
          row.hidden = question ? question.status === 'pending' : !resolved;
          row.className = 'timeline-entry question-record';
          if (!row.hidden && question) WeftQuestionBar.renderRecord(row,question);
          else if (!row.hidden) row.replaceChildren(node('span','','已回答'));
          return;
        }
        if (family === 'artifact') {
          row.classList.add('artifact-bundle')
          row.artifactStatus ||= new Map()
          const files = (data.artifacts || [data]).map(file => ({...file,...options.artifacts?.find(item => item.artifactId === file.artifactId),...row.artifactStatus.get(file.artifactId)}))
          const outcome = globalThis.WeftUiCore.turnOutcome(ordered,data.taskId || data.completedStep?.taskId)
          if(outcome.terminal && options.readArtifact) for(const file of files) if(!row.artifactStatus.has(file.artifactId)) {
            row.artifactStatus.set(file.artifactId,{})
            void options.readArtifact(file.artifactId).then(result=>{
              if(!row.isConnected || result.item?.exists === undefined)return
              row.artifactStatus.set(file.artifactId,{exists:result.item.exists,...((result.item.location||result.item.path)?{path:result.item.location||result.item.path}:{})})
              delete row.dataset.artifactSignature;renderCurrent()
            }).catch(()=>{})
          }
          const signature = JSON.stringify(files)
          if (row.dataset.artifactSignature === signature) return
          row.dataset.artifactSignature = signature
          const saved = {expanded:row.querySelector('.artifact-summary')?.dataset.expanded === 'true'}
          row.replaceChildren(globalThis.WeftContent.artifactSummary(files,options,saved)); return
        }
        row.replaceChildren(node('strong', '', family === 'approval' ? resolved ? '审批已处理' : '需要审批'
          : family === 'question' ? resolved ? '已回答' : '需要补充信息' : family === 'artifact' ? data.fileName || '成果文件' : '排队中'))
        row.append(node('p', '', ({ 'allowed-once': '已允许本次', rejected: '已拒绝', cancelled: '已取消', unavailable: '已失效' })[resolved?.data?.outcome] || (family === 'question' ? data.questions?.map(q => q.question).join('\n') : '') || data.summary || ''))
      })
    }
    if(options.openChange) {
      const byTask = new Map();
      for (const block of groups) {
        const events = block.events || WeftUiCore.progressEvents(ordered, block);
        const taskKey = block.turnKey || block.taskId || block.presentationKey;
        const entry = byTask.get(taskKey) || { block, events: [] };
        entry.block = block;
        entry.events.push(...events);
        byTask.set(taskKey, entry);
      }
      for (const [taskKey, entry] of byTask) {
        const files = WeftTimelineCards.changes(entry.events);
        if (!files.length) continue;
        const answer = replyForProcess(ordered, entry.block);
        put(`changes-${taskKey}`, (answer?.seq ?? entry.events.at(-1)?.seq ?? entry.block.seq) + 0.2,
          row => WeftTimelineCards.change(row, files, options));
      }
    }
    for (const [key, row] of existing) if (!seen.has(key)) row.remove()
    for(const block of groups) if(block.messageKey) {
      const anchor=[...list.children].find(row=>row.dataset.messageKey===block.messageKey)
      const row=existing.get(`steps-${options.processKey?.(block) || block.presentationKey || block.seq}`)
      if(anchor && row && anchor.nextSibling!==row) {
        if(list.moveBefore && row.isConnected)list.moveBefore(row,anchor.nextSibling)
        else anchor.after(row)
      }
    }
    if(list.closest('#transcript'))placeDecisions();
    ensureLiveElapsedTicker();
  }
  let liveElapsedTimer = null;
  function tickLiveElapsed() {
    if (document.hidden) return;
    const runningRows = [...document.querySelectorAll('#transcript [data-running="true"][data-started-at]')];
    if (!runningRows.length) {
      if (liveElapsedTimer !== null) { clearInterval(liveElapsedTimer); liveElapsedTimer = null; }
      return;
    }
    const now = Date.now();
    for (const row of runningRows) {
      const startedAt = Number(row.dataset.startedAt);
      if (!Number.isFinite(startedAt)) continue;
      const english = row.dataset.english === 'true';
      const elapsedMs = Math.max(0, now - startedAt);
      const timerEl = row.querySelector('.progress-elapsed');
      if (timerEl) {
        const nextText = elapsedText(elapsedMs, english);
        if (timerEl.textContent !== nextText) timerEl.textContent = nextText;
      }
      if (row.dataset.liveWaiting === 'true') {
        const liveStatusNode = row.querySelector('.execution-live-status');
        if (liveStatusNode) {
          const lastStepAt = Number(row.dataset.lastStepAt);
          const roundElapsedMs = Number.isFinite(lastStepAt) && lastStepAt > 0 ? Math.max(0, now - lastStepAt) : NaN;
          const nextStatus = liveWaitingStatus({
            hasSteps: row.dataset.hasSteps === 'true',
            afterCompaction: row.dataset.afterCompaction === 'true',
            processing: row._liveProcessing || null,
            elapsedMs,
            roundElapsedMs,
            english,
            thinkingOff: row.dataset.thinkingOff === 'true',
          });
          if (nextStatus && liveStatusNode.textContent !== nextStatus) liveStatusNode.textContent = nextStatus;
        }
      }
    }
  }
  function ensureLiveElapsedTicker() {
    const hasRunning = !!document.querySelector('#transcript [data-running="true"][data-started-at]');
    if (hasRunning && liveElapsedTimer === null) {
      liveElapsedTimer = setInterval(tickLiveElapsed, 1000);
    } else if (!hasRunning && liveElapsedTimer !== null) {
      clearInterval(liveElapsedTimer);
      liveElapsedTimer = null;
    }
  }
  window.WeftTimeline = { render, prepare, thinking, replyForProcess, segmentProcess, detailAction, copyFeedback, isFinalReply, decisionSurface, placeDecisions }
})()
