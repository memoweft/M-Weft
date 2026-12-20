/* Shared composer state, data and actions. Presentation is supplied through named effects. */
globalThis.WeftUiCore.factories.composer = (core, effects, environment) => {
    const messages = new Map();
    // Presentation identities live for this identity generation. Consuming an
    // optimistic echo never consumes the message's process or its aliases.
    const presentationAliases = new Map(), presentationTurns = new Map();
    let presentationRows = new WeakMap(), presentationOrder = 0;
    let turnRequestScope;
    function requestScope() {
        const scope = `${core.state.ownerId}:${core.state.identityGeneration}`;
        if (scope !== turnRequestScope) { presentationAliases.clear(); presentationTurns.clear(); presentationRows=new WeakMap();presentationOrder=0;turnRequestScope=scope; }
    }
    const presentationScope = row => row?.chatId ? `chat:${row.chatId}` : core.state.selectedChatId && (!row?.sessionId || row.sessionId===core.state.selectedSessionId)
        ? `chat:${core.state.selectedChatId}` : `session:${row?.sessionId || core.state.selectedSessionId || core.state.newConversationId}`;
    const eventSession = event => event.sessionId || event.sourceRef?.sessionId || core.state.selectedSessionId || '';
    const canonicalEntry = entry => entry?.mergedInto ? canonicalEntry(entry.mergedInto) : entry;
    function mergeMessageEntries(left, right) {
        left=canonicalEntry(left);right=canonicalEntry(right);
        if(left===right)return left;
        const [keep,other]=left.order<right.order ? [left,right] : [right,left];
        for(const [key,value] of Object.entries(other)) if(keep[key]===undefined)keep[key]=value;
        for(const turn of other.turns)keep.turns.add(turn);
        other.mergedInto=keep;
        for(const [key,entry] of presentationAliases)if(entry===other)presentationAliases.set(key,keep);
        for(const owners of presentationTurns.values())if(owners.delete(other))owners.add(keep);
        return keep;
    }
    function messageEntry(fields, event, conversation = presentationScope(fields)) {
        requestScope();
        const session = event ? eventSession(event) : fields.sessionId || '';
        const source = event && (event.presentationKey || event.eventId || `${session}:${event.sourceRef?.seq ?? event.seq}`);
        const aliases = [fields.requestId && `request:${fields.requestId}`, fields.receiptId && `receipt:${session}:${fields.receiptId}`,
            fields.commandId && `command:${fields.commandId}`, source && `event:${source}`].filter(Boolean).map(key => `${conversation}|${key}`);
        const matches=[...new Set(aliases.map(key=>canonicalEntry(presentationAliases.get(key))).filter(Boolean))];
        const entry = matches.length ? matches.reduce(mergeMessageEntries) : {
            key: fields.requestId ? `request:${fields.requestId}` : fields.receiptId ? `legacy:${session}:receipt:${fields.receiptId}` : `legacy:${source}`,
            conversation, at: fields.at || event?.at, turns: new Set(),order:presentationOrder++
        };
        for (const key of aliases) presentationAliases.set(key,entry);
        for (const key of ['requestId','receiptId','commandId','sessionId']) if (fields[key]) entry[key]=fields[key];
        const nextAt = fields.at || event?.at;
        if (nextAt && (!entry.at || (Number.isFinite(Date.parse(nextAt)) && Number.isFinite(Date.parse(entry.at)) && Date.parse(nextAt) < Date.parse(entry.at)))) {
            entry.at = nextAt;
        }
        return entry;
    }
    function rememberTurnRequest(row) {
        requestScope();
        const previous=canonicalEntry(presentationRows.get(row));
        const conversation=presentationScope(row);
        let entry=messageEntry(row,undefined,conversation);
        if(previous)entry=mergeMessageEntries(previous,entry);
        presentationRows.set(row,entry);
        // The request alias exists from send, before a session has been created.
        // Add the receipt alias after creation/acceptance using that same entry.
        if (row.receiptId && row.sessionId) presentationAliases.set(`${conversation}|receipt:${row.sessionId}:${row.receiptId}`,entry);
        return entry;
    }
    function observeMessageProcesses(events) {
        requestScope();
        const conversation=presentationScope();
        for (const event of events) {
            const isOwnedCompaction = event.type === 'step.started' && event.data?.toolName === 'compaction' && event.data?.receiptId;
            if (!['task.queued','task.started','task.ended'].includes(event.type) && !isOwnedCompaction) continue;
            if(event.type==='task.queued' && event.data?.inherited)continue;
            for (const data of event.data?.tasks || [event.data || {}]) {
                if (!data.requestId && !data.receiptId) continue;
                const entry=messageEntry({...data,sessionId:eventSession(event)},undefined,conversation);
                entry.at ||= event.at;
                if (typeof data.text==='string') entry.text=data.text;
                if (event.type==='task.queued') entry.queued=event;
                if (event.type==='task.ended') entry.ended=event;
                // Queued tasks can belong to a future turn. Only a native
                // started task establishes a turn owner, never queue proximity.
                if (event.type!=='task.started' && !isOwnedCompaction) continue;
                const turn=data.turn ?? /^turn-(.+)$/.exec(data.turnTaskId || data.taskId || '')?.[1];
                if (turn==null) continue;
                const key=`${conversation}|${eventSession(event)}:turn-${turn}`;
                if (!presentationTurns.has(key)) presentationTurns.set(key,new Set());
                const owners=presentationTurns.get(key);
                for(const owner of [...owners])if(!owner.requestId && !owner.receiptId && !owner.pending)mergeMessageEntries(owner,entry);
                const bound=canonicalEntry(entry);owners.add(bound);bound.turns.add(key);
            }
        }
        for (const event of events) if (event.type==='user.message') {
            const entry=messageEntry({...event.data,sessionId:eventSession(event)},event,conversation);
            entry.userSeen=true;entry.pending=undefined;entry.text=undefined;
        }
    }
    function messageProcesses(events, pending = []) {
        requestScope();
        // Constructor-seed queue insertions are history, never child-runtime
        // work. Keep actual user events and all executable queue facts intact.
        events=events.filter(event=>!(event.type==='task.queued' && event.data?.inherited));
        for (const row of pending) { const entry=rememberTurnRequest(row);entry.pending=row;entry.text=row.text; }
        observeMessageProcesses(events);
        const conversation=presentationScope(), entries=new Set(), assignments=new Map();
        for (const row of pending) entries.add(rememberTurnRequest(row));
        for (const event of events) if (event.type==='user.message') entries.add(messageEntry({...event.data,sessionId:eventSession(event)},event,conversation));
        for (const event of events) if (event.type==='task.queued') for (const data of event.data?.tasks || [event.data || {}]) {
            if ((data.requestId || data.receiptId) && typeof data.text==='string') {
                const entry=messageEntry({...data,sessionId:eventSession(event)},undefined,conversation);
                // Native inbox queued can carry only a receipt. Keep that fact
                // until task.started identifies it; don't guess by text/order
                // or display a second copy of a locally submitted message.
                if(!entry.requestId && !entry.userSeen && pending.some(row=>!row.receiptId && (!row.sessionId || row.sessionId===eventSession(event))))continue;
                entries.add(entry);
            }
        }
        const projected=globalThis.WeftUiCore.projectTimeline(events,[],true);
        for (const block of projected.groups) {
            const session=block.sessionId || block.steps[0]?.sessionId || core.state.selectedSessionId || '';
            const taskId=block.taskId?.startsWith(session+':') ? block.taskId : `${session}:${block.taskId}`;
            const turnKey=`${conversation}|${taskId}`;
            let owners=presentationTurns.get(turnKey);
            const facts=globalThis.WeftUiCore.progressEvents(events,block);
            const users=facts.filter(event=>event.type==='user.message').sort((a,b)=>a.seq-b.seq);
            // Mid-turn steer (插话): when multiple user messages live inside one
            // native turn, OR when a paged window begins mid-turn with steps before
            // the single steer user message, split chronologically so pre-steer work
            // settles above the steer and post-steer work belongs exclusively below it.
            const hasPreUserSteps = users.length === 1 && facts.some(event => event.type.startsWith('step.') && event.seq < users[0].seq);
            if (users.length > 1 || hasPreUserSteps) {
                const realStart=facts.find(event=>event.type==='turn.started');
                const realEnd=facts.findLast(event=>['turn.ended','task.ended'].includes(event.type));
                const turnNum=realStart?.data?.turn ?? block.taskId?.split('turn-').at(-1);
                const boundaryUsers = hasPreUserSteps ? [null, ...users] : users;
                const stepOwner=new Map();
                for (const event of facts) {
                    if (!event.type.startsWith('step.')) continue;
                    const sid=event.data?.stepId || event.data?.callId;
                    if (!sid || stepOwner.has(sid)) continue;
                    let segIdx=0;
                    for (let k=1; k<boundaryUsers.length; k++) if (event.seq>=boundaryUsers[k].seq) segIdx=k;
                    stepOwner.set(sid, segIdx);
                }
                const turnOwners=new Set();
                for (let i=0; i<boundaryUsers.length; i++) {
                    const user=boundaryUsers[i], nextUser=boundaryUsers[i+1];
                    const ownerEntry = user
                        ? canonicalEntry(messageEntry({...user.data,sessionId:eventSession(user)},user,conversation))
                        : canonicalEntry(messageEntry({},realStart || facts.find(e=>e.seq<(nextUser?.seq ?? Infinity)) || facts[0],conversation));
                    if (i===0 && owners?.size===1 && user) {
                        const priorOwner=[...owners][0];
                        if (!priorOwner.requestId && !priorOwner.receiptId && !priorOwner.pending) mergeMessageEntries(priorOwner, ownerEntry);
                    }
                    const bound=canonicalEntry(ownerEntry);
                    turnOwners.add(bound);
                    entries.add(bound);
                    bound.turns.add(turnKey);
                    const startSeq=!user ? -Infinity : (i===0 ? -Infinity : user.seq);
                    const endSeq=nextUser ? nextUser.seq : Infinity;
                    const slice=facts.filter(event=>{
                        if (['turn.started','turn.ended','task.ended'].includes(event.type)) return false;
                        if (event.type.startsWith('step.')) {
                            const sid=event.data?.stepId || event.data?.callId;
                            if (sid && stepOwner.has(sid)) return stepOwner.get(sid)===i;
                        }
                        return event.seq>=startSeq && event.seq<endSeq;
                    });
                    const segStart=(!user || i===0) && realStart ? realStart
                        : { ...(realStart || {}), seq: (user?.seq ?? facts[0]?.seq ?? 0) - 0.05, at: user?.at || realStart?.at, type: 'turn.started',
                            sourceRef: { ...user?.sourceRef, sessionId: session }, data: { ...(realStart?.data || {}), turn: turnNum } };
                    const segEnd=nextUser
                        ? { seq: nextUser.seq - 0.05, at: nextUser.at, type: 'turn.ended',
                            sourceRef: { ...nextUser.sourceRef, sessionId: session }, data: { turn: turnNum, reason: 'completed', steered: true } }
                        : realEnd;
                    const segFacts=[segStart, ...slice, ...(segEnd ? [segEnd] : [])];
                    if (!assignments.has(bound)) assignments.set(bound, []);
                    assignments.get(bound).push({ block, facts: segFacts, steered: !!nextUser, syntheticStart: !user });
                }
                presentationTurns.set(turnKey, turnOwners);
                continue;
            }
            // An orphan history fragment may have mounted before its user page.
            // Merge aliases into that original identity when the page arrives.
            if (owners?.size && users.length===1) {
                const userOwner = messageEntry({...users[0].data,sessionId:eventSession(users[0])},users[0],conversation);
                for (const owner of [...owners]) {
                    if (!owner.requestId && !owner.receiptId && !owner.pending)
                        mergeMessageEntries(owner, userOwner);
                }
            }
            if (!owners?.size && users.length) {
                owners=new Set(users.map(event=>messageEntry({...event.data,sessionId:eventSession(event)},event,conversation)));
                presentationTurns.set(turnKey,owners);
            }
            if (!owners?.size) {
                // A live unowned start is just a fact until task.started or the
                // user receipt identifies it. It cannot replace a sent process.
                if (pending.some(row=>!row.sessionId || row.sessionId===session) || [...entries].some(entry=>!entry.turns.size && entry.queued && entry.sessionId===session)) continue;
                const start=events.find(event=>event.seq===block.seq) || events[0];
                const entry=messageEntry({},start,conversation);
                owners=new Set([entry]);presentationTurns.set(turnKey,owners);
            }
            for (const entry of owners) {
                entries.add(entry);entry.turns.add(turnKey);
                if (!assignments.has(entry)) assignments.set(entry,[]);
                assignments.get(entry).push({block,facts});
            }
        }
        const userByEntry = new Map();
        for (const event of events) if (event.type === 'user.message') {
            const entry = canonicalEntry(messageEntry({...event.data,sessionId:eventSession(event)},event,conversation));
            if (!userByEntry.has(entry)) userByEntry.set(entry,event);
        }
        const result = [...new Set([...entries].map(canonicalEntry))].flatMap(entry=>{
            const assigned=assignments.get(entry) || [], latest=assigned.at(-1);
            const user=userByEntry.get(entry);
            const local=pending.find(row=>rememberTurnRequest(row)===entry) || (!entry.userSeen && entry.pending);
            const receiptId=entry.receiptId || local?.receiptId || entry.queued?.data?.receiptId || null;
            const commandId=entry.commandId || local?.command?.commandId || null;
            if (!latest && !user && !entry.userSeen) {
                const canceledReason = ['canceled', 'cancelled'].includes(entry.ended?.data?.reason);
                if (canceledReason || core.isQueuedTaskCancelled?.(receiptId, commandId)) return [];
            }
            let facts=assigned.flatMap(({facts})=>facts);
            // A message owns one disclosure, even when a continuation has more
            // than one native turn. Fold its steps under one presentation turn.
            const start=facts.find(event=>event.type==='turn.started');
            const turn=latest?.block.taskId?.split('turn-').at(-1) || `pending-${entry.key}`;
            const session=latest?.block.sessionId || latest?.block.steps[0]?.sessionId || entry.sessionId || '';
            const taskId=`${session ? session+':' : ''}turn-${turn}`;
            facts=facts.filter(event=>!['turn.started','turn.ended','user.message'].includes(event.type)).map(event=>({...event,data:{...event.data,taskId}}));
            const ended=entry.ended && (!latest || String(entry.ended.data?.turn)===String(turn)) ? entry.ended : null;
            const end=latest?.facts.findLast(event=>['turn.ended','task.ended'].includes(event.type)) || ended;
            const anchor=user || entry.queued;
            const factAnchor=start?.seq ?? facts[0]?.seq ?? latest?.block.seq;
            // A first send owns the beginning of the session it just created.
            // Early reply events must not move its unconfirmed echo behind them.
            // Paged historical turn tails and background-job continuation turns
            // lack a user.message in the page; keep them at their own event seq.
            const position=user?.seq ?? anchor?.seq ?? (local?.createdSession ? -1 : factAnchor ?? (Math.max(-1,...events.map(event=>event.seq))+1+Math.max(0,pending.indexOf(local))));
            const at=entry.at || user?.at || local?.at || start?.at || facts[0]?.at;
            const first={...(start || {}),seq:(facts[0]?.seq ?? position)-0.1,at:start?.at || at,type:'turn.started',sourceRef:{...start?.sourceRef,sessionId:session},data:{turn,pendingRequestId:entry.requestId}};
            const last=end && {...end,seq:Math.max(first.seq,...facts.map(event=>event.seq))+0.1,type:'turn.ended',data:{...end.data,turn}};
            const unaccepted=!latest && !entry.turns.size && !entry.queued && !user && !['accepted_by_dsh','observed'].includes(local?.command?.state);
            const submission=unaccepted && (local?.status==='confirming' || local?.status==='failed' && local.command?.state==='uncertain') ? 'confirming'
                : unaccepted && ['failed','undelivered'].includes(local?.status) ? 'failed' : undefined;
            const turnNumber = /^\d+$/.test(String(turn)) ? Number(turn) : null;
            const isContinuation = !!start && !user && !local && !entry.userSeen && !(entry.text!==undefined && !entry.userSeen) && !!latest && (turnNumber === null || turnNumber > 1);
            const queueTaskId = commandId || receiptId || entry.queued?.data?.taskId || null;
            const queueMode = entry.queued?.data?.mode || local?.intent || null;
            return [{key:entry.key,messageKey:entry.key.startsWith('request:')?entry.key.slice(8):entry.key,requestId:entry.requestId,receiptId,commandId,queueTaskId,queueMode,sessionId:session,started:!!latest,steered:latest?.steered===true,continuation:isContinuation,turnNumber,user,pending:local || (!entry.userSeen && entry.text!==undefined ? {requestId:entry.key,text:entry.text,at,status:'accepted'} : null),at,position,
                events:[first,...(user?[user]:[]),...facts,...(last?[last]:[])],taskId,submission,failureCode:local?.failureCode}];
        });
        const unfinishedSessions = new Set();
        const sortedByPos = [...result].sort((a, b) => a.position - b.position);
        const latestStartedBySession = new Map();
        for (const p of sortedByPos) {
            if (p.started && p.sessionId && /(?:^|:)turn-\d+$/.test(String(p.taskId || ''))) {
                latestStartedBySession.set(p.sessionId, { position: p.position, taskId: p.taskId, at: p.at });
            }
        }
        const snapshotMs = Date.parse(core.state.sessionSnapshotAt);
        const hasPendingSendFor = sid => pending.some(row => (sid ? row.sessionId === sid : !row.sessionId) && ['sending', 'confirming'].includes(row.status));
        for (const process of sortedByPos) {
            const sessionKey = process.sessionId || '';
            let ended = process.events.some(event => event.type === 'turn.ended');
            // Single-active-turn invariant: once a strictly newer native turn has started on the
            // same session, any earlier unfinished turn cannot still be active.
            const newerStarted = sessionKey ? latestStartedBySession.get(sessionKey) : null;
            if (!ended && process.started && newerStarted && newerStarted.position > process.position && newerStarted.taskId !== process.taskId) {
                const lastSeq = Math.max(...process.events.map(e => Number(e.seq) || 0));
                process.events.push({
                    seq: lastSeq + 0.1,
                    at: newerStarted.at || process.at,
                    type: 'turn.ended',
                    sourceRef: { sessionId: sessionKey },
                    data: { turn: process.turnNumber ?? process.taskId, reason: 'aborted', reconciled: true },
                });
                ended = true;
            }
            // Reconcile orphaned zombie turns: if the authoritative server snapshot confirms this session is idle
            // (and is newer than the orphaned turn start by >= 4s with no live streaming chunk or in-flight send),
            // close it cleanly as interrupted so it never ticks "正在思考... 4 分 7 秒" forever or poisons queuedBehind!
            if (!ended && sessionKey && !process.submission && !hasPendingSendFor(sessionKey)) {
                const srvSession = core.state.sessions?.find(row => row.sessionId === sessionKey);
                const srvChat = core.state.chats?.find(row => row.activeSessionId === sessionKey);
                const serverIdle = srvSession?.running === false && srvChat?.running !== true;
                const hasLiveChunk = process.events.some(event => event.data?.streaming === true || event.data?.thinkingActive === true);
                const startedAtMs = Date.parse(process.at || process.events[0]?.at || '');
                if (serverIdle && !hasLiveChunk && Number.isFinite(snapshotMs) && Number.isFinite(startedAtMs) && snapshotMs - startedAtMs >= 4000) {
                    const lastSeq = Math.max(...process.events.map(e => Number(e.seq) || 0));
                    process.events.push({
                        seq: lastSeq + 0.1,
                        at: core.state.sessionSnapshotAt,
                        type: 'turn.ended',
                        sourceRef: { sessionId: sessionKey },
                        data: { turn: process.turnNumber ?? process.taskId, reason: 'aborted', reconciled: true },
                    });
                    ended = true;
                }
            }
            if (!process.started && !ended && !process.submission && unfinishedSessions.has(sessionKey)) {
                process.queuedBehind = true;
            }
            if (!ended && process.submission !== 'failed') {
                unfinishedSessions.add(sessionKey);
            }
        }
        // Keep unstarted queued messages cleanly at the bottom below the active turn's
        // interim replies and running steps instead of splitting the active turn in half.
        const queuedUnstarted = sortedByPos.filter(process => process.queuedBehind === true && !process.started && !process.user);
        if (queuedUnstarted.length) {
            const maxEventSeq = Math.max(-1, ...events.map(event => Number.isFinite(event.seq) ? event.seq : -1),
                ...result.filter(p => !queuedUnstarted.includes(p)).map(p => Number.isFinite(p.position) ? p.position : -1));
            const latestAtMs = Math.max(0, ...events.map(event => Date.parse(event.at) || 0));
            queuedUnstarted.forEach((process, idx) => {
                process.position = maxEventSeq + 1 + idx;
                if (latestAtMs > 0) {
                    const pMs = Date.parse(process.at) || 0;
                    if (pMs < latestAtMs) process.at = new Date(latestAtMs + 1 + idx).toISOString();
                }
                if (process.events[0]?.type === 'turn.started') process.events[0].seq = process.position - 0.1;
            });
        }
        return result;
    }
    function turnPresentationKey(events, block) {
        const process=messageProcesses(events).find(process=>process.taskId===block.taskId || process.events.some(event=>event.type==='turn.started' && event.data.turn===events.find(event=>event.seq===block.seq)?.data?.turn));
        if (process) return process.key;
        const start=events.find(event=>event.seq===block.seq);
        const anchor=start?.presentationKey || start?.eventId || start?.sourceRef?.seq;
        return block.pendingRequestId ? `request:${block.pendingRequestId}` : `${block.taskId}:${anchor ?? block.seq}`;
    }
    function messagePresentationKey(event) {
        if (event.type!=='user.message') return event.presentationKey || event.eventId;
        const entry=messageEntry({...event.data,sessionId:eventSession(event)},event);
        return entry.key.startsWith('request:') ? entry.key.slice(8) : entry.key;
    }
    const thinkingWrites = new Map();
    async function refreshThinkingModels() {
        const identity = core.state.identityGeneration;
        const value = await core.accessApi('/models');
        if (identity === core.state.identityGeneration) {core.state.modelsKnown=Array.isArray(value.models);core.state.models = (value.models || []).filter(row => row.configured);}
    }
    const VALID_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh'];
    function normalizeEffort(value, enabledFallback = false) {
        if (typeof value === 'string' && VALID_EFFORTS.includes(value)) return value;
        return enabledFallback ? 'high' : 'off';
    }
    function thinkingView() {
        const session = core.state.sessions.find(row => row.sessionId === core.state.selectedSessionId);
        const model = core.state.models.find(row => row.id === (core.state.modelProfileId || session?.selectedModelProfileId || session?.modelProfileId));
        const enabled = core.state.newConversation ? core.state.newConversationThinking === true : session?.deepThinking === true;
        const rawEffort = core.state.newConversation ? core.state.newConversationThinkingEffort : session?.thinkingEffort;
        const effort = enabled ? normalizeEffort(rawEffort === 'off' ? null : rawEffort, true) : 'off';
        return { supported: model?.deepThinking?.supported === true,
            enabled,
            effort: model?.deepThinking?.supported === true ? effort : 'off',
            busy: thinkingWrites.has(`${core.state.ownerId}/${core.state.selectedSessionId}`) };
    }
    async function setDeepThinking(value) {
        let enabled, effort;
        if (typeof value === 'boolean') {
            enabled = value;
            effort = value ? 'high' : 'off';
        } else if (typeof value === 'string' && VALID_EFFORTS.includes(value)) {
            effort = value;
            enabled = value !== 'off';
        } else {
            return;
        }
        if (!thinkingView().supported || thinkingView().busy) return;
        if (core.state.newConversation) {
            core.state.newConversationThinking = enabled;
            core.state.newConversationThinkingEffort = effort;
            core.state.newConversationThinkingTouched = true;
            core.refreshHeld?.(); effects.updateAvailability(); return;
        }
        const context = core.conversationTaskContext(), key = `${context.ownerId}/${context.sessionId}`;
        const write = core.accessApi(`/sessions/${encodeURIComponent(context.sessionId)}/thinking`,
            { method: 'PATCH', protectedWrite: true, body: { enabled, effort } });
        thinkingWrites.set(key, write); core.refreshHeld?.(); effects.updateAvailability();
        try {
            const saved = await write;
            if (core.conversationTaskCurrent(context)) {
                const row = core.state.sessions.find(row => row.sessionId === context.sessionId);
                if (row) {
                    row.deepThinking = saved.enabled === true;
                    row.thinkingEffort = normalizeEffort(saved.effort, saved.enabled === true);
                }
            }
        } catch { write.failed=true; if (core.conversationTaskCurrent(context)) effects.toast('深入思考未保存，请重试'); }
        finally { thinkingWrites.delete(key); core.refreshHeld?.(); effects.updateAvailability(); }
    }
    function beginOptimistic(fields) {
        const now = Date.now();
        const row = {ownerId: core.state.ownerId, identity: core.state.identityGeneration, at:new Date(now).toISOString(), createdAt: now, status:'sending', ...fields};
        messages.set(row.requestId, row);
        rememberTurnRequest(row).pending=row;
        effects.renderOptimisticMessages?.();
        return row;
    }
    function optimisticMessages() {
        return [...messages.values()].filter(row => row.ownerId === core.state.ownerId &&
            row.identity === core.state.identityGeneration && (row.sessionId === core.state.selectedSessionId || core.state.newConversation && core.state.selectedSessionId===null && row.draftId===core.state.newConversationId) &&
            (row.sessionId !== null || row.draftId === core.state.newConversationId));
    }
    function reconcileOptimistic(command) {
        const row = messages.get(command?.requestId);
        if (!row || row.ownerId !== core.state.ownerId || row.identity !== core.state.identityGeneration) return;
        const previousStatus = row.status;
        row.command = command;
        row.receiptId = command.receiptId;
        rememberTurnRequest(row);
        row.status = ['accepted_by_dsh', 'observed'].includes(command.state) ? 'accepted' :
            ['failed', 'rejected', 'blocked', 'uncertain'].includes(command.state) ? 'failed' : 'sending';
        if (command.state === 'rejected' && command.errorCode) {
            row.failureCode = command.errorCode === 'IMAGE_REJECTED' && command.imageReasonCode
                ? command.imageReasonCode : command.errorCode;
        }
        if (row.attachments && row.sessionId === core.state.selectedSessionId && ['accepted', 'failed'].includes(row.status)) {
            if (row.status === 'accepted') {
                if (core.state.attachmentStatus) core.setAttachmentStatus('');
            } else if (command.errorCode === 'IMAGE_REJECTED') {
                core.setAttachmentStatus(command.imageReasonCode === 'MODEL_DOES_NOT_SUPPORT_IMAGES'
                    ? '当前模型不支持读取图片，请切换支持看图的模型或移除图片后重试。'
                    : command.imageReasonCode === 'IMAGE_TOO_LARGE' || command.imageReasonCode === 'IMAGES_TOO_LARGE'
                        ? '图片体积超过限制，请压缩或移除后重试。'
                        : command.imageReasonCode === 'TOO_MANY_IMAGES'
                            ? '图片数量超过单条消息限制，请减少后重试。'
                            : '图片未通过模型校验，所选文件仍保留，可调整后重试。');
            } else if (core.state.attachmentStatus === '原件已保存，正在发送消息…') {
                core.setAttachmentStatus('');
            }
            effects.renderAttachmentDrafts?.();
        }
        if (!row.captured && row.status === 'accepted' && row.sessionId === core.state.selectedSessionId && effects.readMessageDraft() === row.text)
            effects.clearMessageDraft();
        // History can arrive before the send receipt. Consume the placeholder
        // before repainting, rather than waiting for another history request.
        observeOptimistic([...core.state.historyEvents.values()], true);
        effects.renderOptimisticMessages?.();
        if (previousStatus !== 'accepted' && row.status === 'accepted' && row.sessionId === core.state.selectedSessionId && messages.has(row.requestId)) {
            void core.refreshHistory?.(false);
        }
    }
    function observeOptimistic(events) {
        observeMessageProcesses(events);
        for (const event of events) if (['task.queued','task.started'].includes(event.type) || (event.type==='step.started' && event.data?.toolName==='compaction')) for (const data of event.data?.tasks || [event.data || {}]) {
            if(event.type==='task.queued' && event.data?.inherited)continue;
            const row = messages.get(data.requestId);
            if (row && row.ownerId === core.state.ownerId && row.identity === core.state.identityGeneration &&
                row.sessionId === (event.sessionId || event.sourceRef?.sessionId || core.state.selectedSessionId) && data.receiptId)
                {row.receiptId = data.receiptId;rememberTurnRequest(row);}
        }
        for (const event of events) if (event.type === 'user.message' && event.data?.receiptId) {
            for (const row of optimisticMessages()) if (row.receiptId === event.data.receiptId) {
                row.status = 'accepted';
                if (!row.captured && effects.readMessageDraft() === row.text) effects.clearMessageDraft();
                messages.delete(row.requestId);
            }
        }
        // If a turn crashes or terminates in pre-step before emitting user.message,
        // settle accepted optimistic placeholders that belonged to that ended turn so
        // the UI never freezes on a fake "正在思考…" timer while hiding the real error.
        const historyList = [...(core.state.historyEvents?.values?.() || [])].sort((a, b) => a.seq - b.seq);
        const latestTurnBoundary = historyList.filter(e => e.type === 'turn.started' || e.type === 'turn.ended').at(-1);
        if (latestTurnBoundary?.type === 'turn.ended') {
            const endSeq = latestTurnBoundary.seq;
            const endAt = Date.parse(latestTurnBoundary.at);
            const reason = latestTurnBoundary.data?.reason;
            const latestTurnStart = historyList.filter(e => e.type === 'turn.started' && e.seq < endSeq).at(-1);
            const turnStartSeq = latestTurnStart ? latestTurnStart.seq : -1;
            const hasUserInTurn = turnStartSeq >= 0 && historyList.some(e => e.type === 'user.message' && e.seq > turnStartSeq && e.seq < endSeq);
            const queuedSeqByReceipt = new Map();
            const startedSeqByReceipt = new Map();
            for (const ev of historyList) {
                if (ev.type === 'task.queued' && !ev.data?.inherited) {
                    for (const item of ev.data?.tasks || [ev.data || {}]) {
                        if (item?.receiptId) queuedSeqByReceipt.set(item.receiptId, ev.seq);
                    }
                } else if (ev.type === 'task.started') {
                    for (const item of ev.data?.tasks || [ev.data || {}]) {
                        if (item?.receiptId) startedSeqByReceipt.set(item.receiptId, ev.seq);
                    }
                }
            }
            let settledAny = false;
            for (const row of optimisticMessages()) {
                if (!['accepted', 'confirming'].includes(row.status)) continue;
                const qSeq = row.receiptId ? queuedSeqByReceipt.get(row.receiptId) : undefined;
                const sSeq = row.receiptId ? startedSeqByReceipt.get(row.receiptId) : undefined;
                const rowCreated = Number(row.createdAt || row.sentAt || Date.parse(row.at || '') || 0);
                const endedAfterRow = Number.isFinite(endAt) && rowCreated > 0 && endAt >= rowCreated - 1_500;
                // Only settle messages that actually belonged to this ended turn (claimed before/during it),
                // NEVER deleting a follow-up message that was queued AFTER this turn started for the next turn.
                const claimedByEndedTurn = (sSeq !== undefined && sSeq < endSeq) ||
                    (qSeq !== undefined && (turnStartSeq >= 0 ? qSeq < turnStartSeq : qSeq < endSeq));
                const preUserTurnFailure = qSeq === undefined && !hasUserInTurn && (reason === 'error' || reason === 'aborted') && endedAfterRow;
                if (!claimedByEndedTurn && !preUserTurnFailure) continue;
                if (reason === 'error') {
                    row.status = 'failed';
                    row.failureCode = latestTurnBoundary.data?.errorDetail || 'REQUEST_FAILED';
                    settledAny = true;
                } else {
                    messages.delete(row.requestId);
                    if (reason === 'aborted' && typeof row.text === 'string' && row.text.trim() && !String(effects.readMessageDraft?.() || '').trim()) {
                        effects.restoreMainChatDraft?.(row.text);
                    }
                    settledAny = true;
                }
            }
            if (settledAny) effects.renderOptimisticMessages?.();
        }
        core.refreshHeld?.();
    }
    function startNewConversation(legacy = false, temporary = false, { restore = false } = {}) {
        core.state.selectedChatId = null;
        if (core.state.submitting) return;
        core.cancelSessionSelection?.();
        core.historyWaitAbort?.abort();
        const fromPhone = core.state.activeChatSource === 'phone';
        if (fromPhone && core.state.selectedPhoneConversationId && !core.readPhoneOutbox())
            core.state.phoneDrafts.set(core.state.selectedPhoneConversationId, effects.readMessageDraft());
        core.cancelAttachmentUpload();
        core.state.activeChatSource = 'desktop';
        core.state.selectedPhoneConversationId = null;
        effects.paintDesktopComposer(fromPhone);
        const defaultProfile = core.state.modelSettings?.defaultModelProfileId;
        if (defaultProfile && core.state.models.some(model => model.id === defaultProfile)) {
            core.state.modelProfileId = defaultProfile; effects.paintModels();
        }
        core.state.newConversation = true;
        core.state.newConversationTemporary = temporary;
        core.state.newConversationProjectId = null;
        core.state.newConversationId = environment.crypto.randomUUID();
        core.state.newConversationApprovalMode = null;
        core.state.newConversationThinking = core.state.personalization?.defaultDeepThinking === true;
        core.state.newConversationThinkingEffort = core.state.newConversationThinking ? 'high' : 'off';
        core.state.newConversationThinkingTouched = false;
        core.state.selectedSessionId = null;
        core.state.historyGeneration++;
        core.state.historyEvents.clear(); core.state.seenSeq.clear(); core.state.afterSeq = -1;
        core.state.nextBeforeSeq = null; core.state.hasOlder = false; core.state.olderLoading = false;
        core.state.historyHasMore = false; core.state.turnEndReasonKind = null; core.state.turnEndError = null;
        core.state.turnStatus = null;
        core.resetConversationApprovals(); core.resetConversationQuestions();
        effects.renderConversationApprovals();effects.renderConversationQuestions();effects.renderConversationTasks();
        effects.paintSelectedSession(null);
        effects.renderOlderControl(); effects.closePhoneImagePreview(); effects.removeResourcePreview();
        effects.clearHistoryView(); effects.renderSessions(); core.refreshHeld?.(); effects.updateAvailability();
        effects.showConversation({ restore }); if (!restore) effects.closeRail();
        effects.scrollToLatest();
        void core.refreshNewConversationApprovalMode();
    }
    async function deliverOptimistic(row) {
        const current = () => row.ownerId === core.state.ownerId && row.identity === core.state.identityGeneration;
        const heldTargetLost = () => row.captured && (!sameAccount(row) || !onTarget(row) || !core.state.online ||
            core.state.activeChatSource!=='desktop' || core.state.modelProfileId!==row.modelProfileId);
        if (heldTargetLost()) {retainDraft(row);return;}
        if(!current())return;
        row.status = 'sending';delete row.failureCode; effects.renderOptimisticMessages?.();
        if (!row.sessionId) {
            row.creating = true;
            core.creatingOptimisticSession = true;
            let submitted;
            try {
                submitted = row.creationCommand?.state === 'accepted_by_dsh' ? row.creationCommand
                    : await core.submitCommand('session.create', {
                        modelProfileId: row.modelProfileId,
                        ...(row.temporary ? {temporary: true} : {}),
                        ...(core.state.personalCapabilities?.creationReceipt === 1 ? {waitForReceipt: true} : {}),
                    }, null, row.createRequestId);
            } finally {
                core.creatingOptimisticSession = false;
                row.creating = false;
            }
            const taskCreated = core.state.tasks.find(command=>command.requestId===row.createRequestId);
            const created = [row.creationCommand, taskCreated, submitted].find(command => command?.state === 'accepted_by_dsh')
                || row.creationCommand || taskCreated || submitted;
            if (heldTargetLost()) {retainDraft(row);return;}
            if (!current()) return;
            if (!created?.sessionId || created.state !== 'accepted_by_dsh') { row.status = created && ['pending','dispatching'].includes(created.state) ? 'sending' : 'failed';row.failureCode=created?.errorCode || core.submissionFailure?.(row.createRequestId); effects.renderOptimisticMessages?.(); return; }
            row.sessionId = created.sessionId;
            row.createdSession = true;
            if (row.projectId) await core.updateSession(row.sessionId, {projectId:row.projectId});
            if (row.captured && !sameAccount(row)) {retainDraft(row);return;}
            // Move the original editor's remaining draft (including files added AFTER its held click).
            if (core.state.newConversation && core.state.selectedSessionId===null && core.state.newConversationId===row.draftId) {
                const oldKey = `${row.ownerId}|new`;
                const newKey = `${row.ownerId}|${row.sessionId}`;
                for (const entries of [core.state.attachmentDrafts, core.state.attachmentAttempts, core.state.attachmentGroups]) {
                    if (entries.has(oldKey)) { entries.set(newKey, entries.get(oldKey)); entries.delete(oldKey); }
                }
            }
            // The creation receipt already identifies the durable session.
            // Reading every older conversation is not a prerequisite for
            // delivering its first message or observing the native turn.
            void core.refreshSessions().catch(() => {});
            if (core.state.newConversation && core.state.selectedSessionId === null && core.state.newConversationId === row.draftId) await core.selectSession(row.sessionId, {creating:true});
        }
        // Creation or an approval write may have yielded to a change of account, host or tab.
        if (heldTargetLost()) {retainDraft(row);return;}
        if(row.approvalMode){
            const modeReceipt = await core.accessApi(`/sessions/${encodeURIComponent(row.sessionId)}/approval-mode`,{method:'PATCH',protectedWrite:true,body:{mode:row.approvalMode}});
            if(modeReceipt.mode!==row.approvalMode)throw {code:'APPROVAL_RECEIPT_INVALID'};
            if(heldTargetLost()) {retainDraft(row);return;}
            if(!current())return;
            if(core.state.selectedSessionId===row.sessionId)void core.refreshApprovalMode(row.sessionId);
        }
        if (row.deepThinking === true) {
            const effort = normalizeEffort(row.thinkingEffort, true);
            await core.accessApi(`/sessions/${encodeURIComponent(row.sessionId)}/thinking`,
                {method:'PATCH', protectedWrite:true, body:{enabled:true, effort}});
            if (heldTargetLost()) {retainDraft(row);return;}
            if (!current()) return;
            const session = core.state.sessions.find(item => item.sessionId === row.sessionId);
            if (session) { session.deepThinking = true; session.thinkingEffort = effort; }
        }
        if (heldTargetLost()) {retainDraft(row);return;}
        const submitted = row.attachments ? await core.sendDesktopMessageWithAttachments(row.text,row.requestId,row.intent,row.captured && row)
            : await core.submitCommand('session.message', {sessionId: row.sessionId, text: row.text, intent: row.intent}, row.sessionId, row.requestId);
        if (row.captured && row.attachments && !row.posted && !submitted) {
            retainDraft(row);return;
        }
        const sent = core.state.tasks.find(command=>command.requestId===row.requestId) || submitted;
        if (!current()) return;
        if (sent) reconcileOptimistic(sent); else {row.status = 'failed';row.failureCode=core.submissionFailure?.(row.requestId);}
        if (sent?.state === 'accepted_by_dsh' && core.state.selectedSessionId === row.sessionId) {
            if (!row.captured && effects.readMessageDraft() === row.text) effects.clearMessageDraft();
            await core.refreshHistory();
            observeOptimistic([...core.state.historyEvents.values()]);
        }
        effects.renderOptimisticMessages?.(); core.refreshHeld?.(); effects.updateAvailability();
    }
    function deliverSafely(row) {
        return deliverOptimistic(row).catch(()=>{
            core.creatingOptimisticSession=false;
            row.creating=false;
            if(row.ownerId!==core.state.ownerId||row.identity!==core.state.identityGeneration)return;
            if(row.status!=='accepted')row.status='failed';
            effects.renderOptimisticMessages?.();core.refreshHeld?.(); effects.updateAvailability();
        }).finally(() => core.refreshHeld?.());
    }
    function handleOptimisticCreation(command) {
        const row = [...messages.values()].find(row=>row.createRequestId===command?.requestId && row.ownerId===core.state.ownerId && row.identity===core.state.identityGeneration);
        if (!row) return false;
        if (row.creationCommand?.state !== 'accepted_by_dsh' || !['pending','dispatching'].includes(command.state)) row.creationCommand = command;
        if (!row.creating && !row.sessionId && command.state==='accepted_by_dsh') {
            row.creating=true;
            void deliverSafely(row);
        } else if (['rejected','failed','uncertain'].includes(command.state)) {row.status='failed';effects.renderOptimisticMessages?.();core.refreshHeld?.();}
        return true;
    }
    async function retryOptimistic(requestId) {
        const row = optimisticMessages().find(row => row.requestId === requestId);
        if (!row || row.status !== 'failed' || core.state.submitting || row.captured && (!sameAccount(row) || !onTarget(row))) return;
        const current=()=>row.ownerId===core.state.ownerId&&row.identity===core.state.identityGeneration;
        row.status='sending';effects.renderOptimisticMessages?.();
        const lookupId = row.sessionId ? requestId : row.createRequestId;
        // Query the original durable receipt before replaying the exact same request.
        try {
            const result = await core.accessApi(`/commands/by-request/${encodeURIComponent(lookupId)}`);
            if(!current())return;
            if (result.command) {
                if (row.sessionId) reconcileOptimistic(result.command);
                if (row.captured && ['pending','dispatching','uncertain'].includes(result.command.state)) return;
                if (row.sessionId && ['accepted_by_dsh','observed'].includes(result.command.state)) { await core.refreshHistory(); return; }
                if (['failed', 'rejected', 'blocked'].includes(result.command.state)) {
                    // A definitive rejection did not deliver a message. A new attempt is safe.
                    core.forgetMarker(lookupId);
                    if (!row.sessionId) row.createRequestId = environment.crypto.randomUUID();
                    else { messages.delete(requestId); row.requestId = environment.crypto.randomUUID(); messages.set(row.requestId, row); }
                }
            }
        } catch (error) { if(!current())return;if (error.code !== 'NOT_FOUND') { row.status = 'failed'; effects.renderOptimisticMessages?.(); return; } core.setOnline(true); }
        core.state.unresolvedRequests.delete(lookupId);
        core.state.unresolvedSubmission = core.state.unresolvedRequests.size > 0;
        return row.retry ? row.retry(row) : deliverSafely(row);
    }
    function addAttachmentFiles(selected) {
        const key = core.attachmentDraftKey();
        if (!key || core.state.activeChatSource !== 'desktop' || core.state.attachmentUpload || selected.length === 0)
            return;
        const drafts = [...core.currentAttachmentDrafts()];
        let rejected = 0;
        for (const file of selected) {
            if (drafts.length >= 4 || !(file instanceof Blob) || !core.validAttachmentName(file.name) ||
                !Number.isSafeInteger(file.size) || file.size < 1 || file.size > core.originalAttachmentBytes) {
                rejected++;
                continue;
            }
            const contentType = core.attachmentMime(file);
            const duplicate = drafts.some((item) => item.file.name === file.name && item.file.size === file.size &&
                item.file.lastModified === file.lastModified && item.contentType === contentType);
            if (duplicate) {
                rejected++;
                continue;
            }
            drafts.push({ attachmentId: `attachment-${environment.crypto.randomUUID()}`, file, contentType, sha256: null });
        }
        if (drafts.length)
            core.state.attachmentDrafts.set(key, drafts);
        core.invalidateAttachmentAttempt(key);
        core.state.attachmentStatus = rejected ? '部分文件未添加：每次最多 4 个，单个须为 1 B–1 GiB，名称不能含路径字符。' : '';
        effects.renderAttachmentDrafts();
        effects.updateAvailability();
    }
    function composerInputMode(sessionId) {
        return conversationRunning(sessionId) ? messageModePreference() : 'queue';
    }
    const isActiveLiveEvent = event => event?.data?.live === true && (event.data.streaming === true || event.data.thinkingActive === true);
    function conversationRunning(sessionId) {
        // Authoritative running state without split-brain:
        // 1. Only actively streaming / actively thinking live events count as live running
        //    (an aborted live snapshot with streaming:false must never lock the Stop button).
        // 2. Allow a 1500ms clock/ordering skew window between turn.ended / turn.started and
        //    sessionSnapshotAt because DSH appends turn/end before kick()'s finally sets idle.
        const hasLocalLive = core.state.activeChatSource === 'desktop' && sessionId === core.state.selectedSessionId &&
            [...core.state.historyEvents.values()].some(isActiveLiveEvent);
        const serverRunning = core.state.sessions.find(item => item.sessionId === sessionId)?.running === true;
        if (core.state.activeChatSource === 'desktop' && sessionId === core.state.selectedSessionId && core.state.turnStatus) {
            const events = [...core.state.historyEvents.values()];
            const boundary = events.filter(event => ['turn.started', 'turn.ended'].includes(event.type)).sort((a,b) => a.seq-b.seq).at(-1);
            const snapshot = Date.parse(core.state.sessionSnapshotAt);
            const boundaryAt = Date.parse(boundary?.at);
            if (core.state.turnStatus === 'running') {
                if (hasLocalLive || serverRunning) return true;
                if (Number.isFinite(snapshot) && Number.isFinite(boundaryAt) && boundaryAt > snapshot) return true;
                return false;
            }
            if (hasLocalLive) return true;
            const hasNewerQueuedWork = boundary && (
                events.some(event => event.seq > boundary.seq && ['task.queued', 'task.started', 'user.message'].includes(event.type) && !event.data?.inherited) ||
                optimisticMessages().some(row => (!row.sessionId || row.sessionId === sessionId) && ['sending', 'accepted'].includes(row.status))
            );
            if (Number.isFinite(snapshot) && Number.isFinite(boundaryAt)) {
                const skewMs = hasNewerQueuedWork ? 0 : 1500;
                if (boundaryAt >= snapshot - skewMs) return false;
            } else if (!Number.isFinite(snapshot)) {
                return false;
            }
        }
        return serverRunning || hasLocalLive;
    }
    function messageModePreference(readOnly = false) {
        const owner = core.state.account?.ownerId || core.state.ownerId;
        if (core.state.messageModeOwner !== owner) {
            let saved;
            try { saved = owner && environment.storage.getItem(`weftmate:message-mode:${owner}`); } catch { /* unavailable device storage */ }
            if (readOnly) return saved === 'steer' ? 'steer' : 'queue';
            core.state.messageModeOwner = owner;
            core.state.messageMode = saved === 'steer' ? 'steer' : 'queue';
        }
        return core.state.messageMode === 'steer' ? 'steer' : 'queue';
    }
    async function sendIntentAction(action, intent) {
        const previous = messageModePreference(), context = core.conversationTaskContext();
        if (intent) core.state.messageMode = intent;
        try { return await action(); }
        finally { if (intent && core.conversationTaskCurrent(context)) core.state.messageMode = previous; }
    }
    // Only this renderer owns an unsent click. Nothing is replayed from storage.
    const held = new Set();
    const sessionTarget = () => core.state.sessionSelecting && core.state.selectingDraft
        || {sessionId:core.state.selectedSessionId, draftId:core.state.newConversationId};
    const sameAccount = row => row.ownerId === core.state.ownerId && row.identity === core.state.identityGeneration &&
        row.hostId === core.state.hostId && row.deviceId === core.state.device?.id;
    const onTarget = row => row.sessionId ? row.sessionId === core.state.selectedSessionId :
        core.state.newConversation && row.draftId === core.state.newConversationId;
    function busy() {
        const s = core.state;
        const saving = s.approvalModeSaving, upload = s.attachmentUpload;
        const approvalBusy = saving && (saving.sessionId ? saving.sessionId === s.selectedSessionId
            : saving.chatId ? saving.chatId === s.selectedChatId
            : saving.draftId ? s.newConversation && saving.draftId === s.newConversationId : true);
        const uploadBusy = upload && (!upload.key || upload.key === core.attachmentDraftKey());
        return approvalBusy || s.sessionSelecting || s.sideCreating || core.folderMutationPending?.() ||
            s.submitting || uploadBusy || s.unresolvedSubmission || thinkingView().busy;
    }
    function sibling(row) {
        const t = sessionTarget();
        return sameAccount(row) && (row.side ? row.side === core.state.sideCreating || row.side.sessionId && row.side.sessionId === t.sessionId :
            row.sessionId ? row.sessionId === t.sessionId : !t.sessionId && row.draftId === t.draftId);
    }
    function sendBlocker(text, files = core.currentAttachmentDrafts(), checkSlot = true) {
        if (!core.state.account || !core.state.ownerId) return '请先登录，再发送消息。';
        if (!core.state.online || ['restarting','unavailable'].includes(core.state.connection?.host?.runtime)) return '电脑暂时无法连接，消息仍在草稿里。';
        if (core.state.capabilities?.chat?.available !== true) return '暂时无法发送，请稍候再试。';
        if (!core.state.modelProfileId || !core.state.models.some(model => model.id === core.state.modelProfileId)) return '先选择一个模型，再发送消息。';
        if (core.inMainChat?.()) return '旧主对话只能查看，新建对话继续聊。';
        if (!core.state.newConversation && !core.state.sessions.some(item => item.sessionId === core.state.selectedSessionId && item.sendAvailable === true && !item.archived))
            return '这段对话暂时无法发送，请重新打开或新建对话。';
        if (checkSlot && [...held].some(row => row.waiting && sibling(row))) return '这段对话已有一条等发送的消息。';
        if (optimisticMessages().some(row => row.text === text && row.status === 'sending')) return '这条消息正在发送，请稍候。';
        if (!text.trim() && !files.length) return '先输入消息或添加附件。';
        return '';
    }
    function explainSendBlocker(reason) {
        effects.toast(reason);
        effects.updateAvailability();
        return { sent: false, reason };
    }
    async function sendDraft(text = effects.readMessageDraft(), intent) {
        if (core.state.activeChatSource === 'phone') {
            if (core.folderMutationPending?.()) return explainSendBlocker('正在准备文件夹，请稍候再发送。');
            return sendIntentAction(() => core.sendPhoneMessage(), intent);
        }
        const blocker = core.sendBlocker(text);
        if (blocker) return explainSendBlocker(blocker);
        if (busy()) {
            const side = core.state.sideCreating || core.sideCreateIntent, target = sessionTarget(), uploading = core.state.attachmentUpload;
            // An upload belongs to the earlier click; its displayed chips are not the next message's files.
            const inFlight=new Set(optimisticMessages().filter(item=>item.status==='sending').flatMap(item=>item.fileIds || []));
            const drafts=core.currentAttachmentDrafts();
            const files=uploading && uploading.key===core.attachmentDraftKey() ? [] : drafts.filter(item=>!inFlight.has(item.attachmentId));
            if (!text.trim() && !files.length) return explainSendBlocker('这些附件已在发送。');
            const row = makeRow(text,intent,files,true);
            Object.assign(row, target, { side, hostId:core.state.hostId, deviceId:core.state.device?.id, waiting:true,
                prerequisites:[side,core.state.approvalModeSaving, thinkingWrites.get(`${core.state.ownerId}/${core.state.selectedSessionId}`),
                    core.state.folderChanging,core.state.folderRegistering,uploading].filter(Boolean),
                captured:files, first:!target.sessionId && optimisticMessages().find(item=>item.creating || item.createRequestId && item.status==='sending') });
            if (!row.hostId || !row.deviceId || (!row.sessionId && !row.draftId && !side)) return explainSendBlocker('尚未确认目标，消息仍在草稿里。');
            held.add(row);
            if (side && typeof side==='object') side.heldDraft = row;
            if (effects.readMessageDraft() === text) effects.clearMessageDraft();
            if (files.length) {
                const key=core.attachmentDraftKey();
                const remaining=drafts.filter(item=>!files.includes(item));
                if (remaining.length) core.state.attachmentDrafts.set(key,remaining);
                else {core.state.attachmentDrafts.delete(key);core.invalidateAttachmentAttempt(key);core.state.attachmentGroups.delete(key);}
                effects.renderAttachmentDrafts();
            }
            effects.updateAvailability();
            if (core.state.unresolvedSubmission && !core.state.submitting)
                for (const marker of core.readMarkers()) if (core.state.unresolvedRequests.has(marker.requestId)) void core.lookupRequest(marker);
            return {waiting:true,requestId:row.requestId};
        }
        return submitRow(makeRow(text,intent,core.currentAttachmentDrafts()));
    }
    function makeRow(text,intent,attachments,detached=false) {
        const imagePreviews = typeof URL?.createObjectURL === 'function'
            ? (attachments || []).filter(item => /^image\//.test(item.contentType) && item.file).map(item => ({
                name: item.file.name || '图片',
                url: URL.createObjectURL(item.file),
            }))
            : [];
        const now = Date.now();
        return {ownerId: core.state.ownerId, identity: core.state.identityGeneration,
            sessionId: core.state.selectedSessionId, modelProfileId: core.state.modelProfileId,
            projectId: core.state.newConversationProjectId,
            draftId: core.state.newConversationId,
            temporary: core.state.newConversation && core.state.newConversationTemporary === true,
            requestId: attachments.length && !detached ? core.attachmentAttempt(core.attachmentDraftKey(), text, attachments).requestId : environment.crypto.randomUUID(), createRequestId: environment.crypto.randomUUID(),
            text, at:new Date(now).toISOString(), createdAt: now, attachments: attachments.length > 0, fileIds:attachments.map(item=>item.attachmentId), files: attachments.map(item => item.file?.name || '附件'), imagePreviews,
            deepThinking: core.state.newConversation ? thinkingView().supported && thinkingView().enabled : undefined,
            thinkingEffort: core.state.newConversation ? thinkingView().effort : undefined,
            approvalMode: core.state.newConversation ? core.state.newConversationApprovalMode : null,
            intent: intent === 'queue' || intent === 'steer' ? intent : core.composerInputMode(core.state.selectedSessionId), status: 'sending'};
    }
    function submitRow(row) {
        messages.set(row.requestId, row);
        rememberTurnRequest(row).pending=row;
        // Abort any sleeping long-poll immediately so fresh turn events arrive with zero delay.
        core.historyWaitAbort?.abort();
        effects.renderOptimisticMessages?.(); effects.renderTurnStatus?.(); effects.scrollToLatest();
        return deliverSafely(row);
    }
    function refreshHeld() {
        for (const row of held) {
            if (!row.waiting) continue;
            const s=core.state;
            if (row.prerequisites.some(op=>op.failed) || !sameAccount(row) || !s.online || ['restarting','unavailable'].includes(s.connection?.host?.runtime) ||
                s.activeChatSource!=='desktop' || s.capabilities?.chat?.available!==true) {row.waiting=false;continue;}
            if (row.side) {
                if (s.sideCreating===row.side || core.sideCreateIntent===row.side) continue;
                if (!row.side.sessionId || row.side.sessionId!==s.selectedSessionId) {row.waiting=false;continue;}
                row.sessionId=row.side.sessionId;row.side=null;
            }
            if (row.first) {
                if (row.first.createdSession && s.selectedSessionId===row.first.sessionId) {
                    if (row.first.status==='sending' || row.first.status==='confirming') continue;
                    if (row.first.status!=='accepted') {row.waiting=false;continue;}
                    row.sessionId=row.first.sessionId;row.first=null;
                }
                else if (row.first.status==='failed') {row.waiting=false;continue;}
                else if (onTarget(row) || s.sessionSelecting) continue;
            }
            if (!onTarget(row)) {
                // Another open conversation can hold its own click. Revisit the original to dispatch.
                if (!row.sessionId || !s.sessions.some(session=>session.sessionId===row.sessionId && session.sendAvailable===true && !session.archived))
                    row.waiting=false;
                continue;
            }
            if (core.inMainChat?.() || s.modelProfileId!==row.modelProfileId) {row.waiting=false;continue;}
            if (busy()) continue;
            if (core.sendBlocker(row.text,row.captured,false)) {row.waiting=false;continue;}
            if (s.currentView!=='assistant' || row.scheduled) continue;
            row.scheduled=true;
            // Availability can repaint several times while the previous submit is releasing its lock.
            void Promise.resolve().then(() => {
                row.scheduled=false;
                if (!held.has(row) || !row.waiting || !sameAccount(row) || !onTarget(row) || busy() || s.currentView!=='assistant') return;
                if (s.activeChatSource!=='desktop' || s.modelProfileId!==row.modelProfileId || core.sendBlocker(row.text,row.captured,false)) {
                    row.waiting=false;effects.updateAvailability();return;
                }
                held.delete(row);row.waiting=false;
                if (s.newConversation) row.projectId=s.newConversationProjectId;
                void submitRow(row);
            });
        }
    }
    function heldDraft() {
        if (!held.size) return;
        const rows=[...held].filter(row=>row.ownerId===core.state.ownerId && core.state.account && core.state.activeChatSource==='desktop');
        const row=rows.find(sibling) || rows.find(item=>!item.waiting);
        return row && {requestId:row.requestId,waiting:row.waiting,text:row.text,files:row.files};
    }
    function retainDraft(row) {
        messages.delete(row.requestId);row.waiting=false;held.add(row);
        effects.renderOptimisticMessages?.();effects.updateAvailability();
    }
    function reclaimDraft(id) {
        const row=[...held].find(item=>item.requestId===id && item.ownerId===core.state.ownerId);
        if (!row || !core.state.account || core.state.activeChatSource!=='desktop' || core.state.sessionSelecting || core.state.sideCreating ||
            effects.readMessageDraft() || core.currentAttachmentDrafts().length || core.state.attachmentUpload) return;
        const key=core.attachmentDraftKey();
        if (!key) return;
        held.delete(row);row.waiting=false;
        if (row.captured.length) {core.state.attachmentDrafts.set(key,row.captured);core.invalidateAttachmentAttempt(key);effects.renderAttachmentDrafts();}
        effects.restoreMainChatDraft(row.text); effects.updateAvailability();
    }
    async function stopCurrentTurn({ silent = false, force = false, sessionId: explicitSessionId = null } = {}) {
        const session = explicitSessionId || (core.state.activeChatSource === 'phone' ? core.phoneBinding()?.sessionId : core.state.selectedSessionId);
        const context = core.conversationTaskContext();
        const hasUnfinishedTimeline = core.state.activeChatSource !== 'phone' && (
            core.state.turnStatus === 'running' ||
            [...core.state.historyEvents.values()].some(isActiveLiveEvent) ||
            optimisticMessages().some(row => row.sessionId === session && row.status === 'accepted')
        );
        const active = force || conversationRunning(session) || hasUnfinishedTimeline;
        if (!session || !active || core.state.cancelSubmitting) return null;
        const stoppedNotice = () => {
            if (silent || !core.conversationTaskCurrent(context)) return;
            const queued = core.taskQueue().filter(row => row.state === 'queued').length;
            effects.toast(queued ? `已停止当前回复，还有 ${queued} 条排队消息会继续` : '已停止');
        };
        const safetyTimer = setTimeout(() => {
            if (core.state.cancelSubmitting) { core.state.cancelSubmitting = false; effects.updateAvailability(); }
        }, 20000);
        try {
            core.historyWaitAbort?.abort();
            const result = await core.submitCommand('session.cancel', { sessionId: session }, session);
            if (result?.state === 'accepted_by_dsh') stoppedNotice();
            if (result) {
                core.historyWaitAbort?.abort();
                // Proactively reconcile both session status and native turn.ended events so the UI never freezes on "正在思考..."
                const reconcile = () => {
                    if (!core.conversationTaskCurrent(context)) return;
                    void core.refreshSessions?.().catch(() => {});
                    void core.refreshHistory?.(false).catch(() => {});
                };
                if (result.state === 'accepted_by_dsh') {
                    reconcile();
                    const t1 = setTimeout(reconcile, 450); t1.unref?.();
                    const t2 = setTimeout(reconcile, 1600); t2.unref?.();
                }
            }
            return result;
        } finally {
            clearTimeout(safetyTimer);
            core.state.cancelSubmitting = false;
            effects.updateAvailability();
        }
    }
    function composerState(text, legacy = false) {
        if (!legacy && core.mainComposerState) return core.mainComposerState(text);
        const phoneChat = core.state.activeChatSource === 'phone';
        const pendingPhone = phoneChat ? core.readPhoneOutbox() : null;
        const recovery = phoneChat && !pendingPhone ? core.readPhoneRecovery() : null;
        const pendingHere = pendingPhone?.event.conversationId === core.state.selectedPhoneConversationId;
        const recoveryHere = recovery?.event.conversationId === core.state.selectedPhoneConversationId;
        const bound = phoneChat ? core.phoneBinding() : null;
        const boundSession = bound && core.state.sessions.find(item => item.sessionId === bound.sessionId);
        const phoneReady = core.state.online && !!core.state.ownerId && !!core.state.selectedPhoneConversationId && !core.state.phoneSending &&
            (bound ? boundSession?.sendAvailable === true : core.state.syncAvailable && !!core.state.device?.id);
        const chat = core.state.online && !['restarting','unavailable'].includes(core.state.connection?.host?.runtime) && core.state.capabilities?.chat?.available === true;
        const model = core.state.models.some(item => item.id === core.state.modelProfileId);
        const selected = core.state.sessions.find(item => item.sessionId === core.state.selectedSessionId);
        const canSendHere = selected?.sendAvailable === true || core.state.newConversation === true;
        const attachmentCount = phoneChat ? 0 : core.currentAttachmentDrafts().length;
        const attachmentBusy = !!core.state.attachmentUpload;
        const messageDisabled = phoneChat ? !core.state.ownerId || !!pendingPhone || !!recovery : !core.state.account || !model || !canSendHere;
        const running = phoneChat ? boundSession?.running === true : conversationRunning(core.state.selectedSessionId);
        const blockedDesktop = core.desktopBlocker();
        const hint = phoneChat && bound ? core.state.phoneSendNotice || '' : phoneChat
            ? pendingPhone && !pendingHere ? '另一条手机对话有未确认的同步请求。请先切回原对话核对。'
                : pendingHere ? core.state.phoneSendNotice || '这条文字的同步结果待核对。重试会沿用同一个消息编号。'
                    : recovery && !recoveryHere ? '旧设备有未确认文字，请先切回原手机对话核对。'
                        : recoveryHere ? '重新登录后保留了旧文字。先核对服务器是否已接收，再决定是否重新同步。' : core.state.phoneSendNotice || ''
            : !core.state.online ? '等待重新连接电脑。'
                : core.state.executionAccount === false ? executionAccountHint()
                : selected?.archived ? '这段对话已归档，请在会话菜单中恢复后继续。'
                    : selected && !canSendHere ? '旧会话历史可读；要继续聊天或在对话中执行，请新建受限远端会话。'
                    : model && ['unavailable','restarting'].includes(core.state.connection?.host?.runtime) ? '等待重新连接电脑。'
                    : !chat || !model ? '电脑尚无可用模型。历史可阅读，聊天请先在电脑设置中配置模型。' : '';
        return {
            placeholder: running ? globalThis.WeftUiCore.runningPlaceholder(messageModePreference(true)) : phoneChat ? '补充到这条手机对话' : '发消息或交办任务，输入 / 调用指令',
            phoneChat, running, hint, attachmentBusy, heldDraft:heldDraft(), mayHold:!phoneChat && !!busy(),
            newSessionDisabled: !chat || !model || core.state.submitting || attachmentBusy,
            modelDisabled: phoneChat || !chat || !core.state.models.length,
            modelName: core.modelServicesView?.().modelName || core.state.models.find(item => item.id === core.state.modelProfileId)?.name || '选择模型',
            messageDisabled, voiceDisabled: messageDisabled || core.state.submitting || core.state.phoneSending,
            sendDisabled: phoneChat
                ? !phoneReady || (!!pendingPhone && !pendingHere) || (!!recovery && !recoveryHere) || (!pendingPhone && !recovery && !text.trim())
                : !!core.sendBlocker(text),
            sendText: phoneChat ? bound ? '发送到电脑' : recoveryHere && !pendingPhone ? '核对旧请求' : pendingHere ? '核对并重试' : '同步文字' : '发送',
            attachmentsDisabled: phoneChat || !chat || !model || !canSendHere || core.state.submitting || attachmentBusy || attachmentCount >= 4,
            desktopText: blockedDesktop ? '查看原事情' : '打开记事本',
            desktopDisabled: blockedDesktop ? false : !core.state.online || core.state.capabilities?.desktopOpenApp?.available !== true || !core.state.capabilities.desktopOpenApp.appIds?.includes('notepad') || core.state.submitting,
            cancelHidden: phoneChat || !running,
            cancelDisabled: !core.state.online || !running || core.state.cancelSubmitting,
        };
    }
    function selectModelProfile(id) {
        if (!core.state.models.some(model => model.id === id))
            return false;
        core.state.modelProfileId = id;
        core.refreshHeld?.(); effects.updateAvailability();
        return true;
    }
    function setMessageMode(mode) {
        messageModePreference();
        core.state.messageMode = mode === 'steer' ? 'steer' : 'queue';
        if (core.state.messageModeOwner) try { environment.storage.setItem(`weftmate:message-mode:${core.state.messageModeOwner}`, core.state.messageMode); } catch { /* unavailable device storage */ }
        if (core.state.personalizationOwner === core.state.messageModeOwner && core.state.personalization) void core.savePersonalization({messageMode: core.state.messageMode}).catch(() => {});
        if (core.state.messageModeOwner && environment.messageModeStorage) void environment.messageModeStorage(`weftmate:message-mode:${core.state.messageModeOwner}`, core.state.messageMode).catch(() => {});
        effects.updateAvailability();
    }
    async function loadMessageModePreference() {
        const value = messageModePreference(), owner = core.state.messageModeOwner, identity = core.state.identityGeneration;
        await core.loadPersonalization().catch(() => {});
        if (identity !== core.state.identityGeneration || owner !== core.state.messageModeOwner) return messageModePreference();
        if (core.state.personalizationOwner === owner && core.state.personalization) return core.state.messageMode;
        if (!owner || !environment.messageModeStorage) return value;
        try {
            const saved = await environment.messageModeStorage(`weftmate:message-mode:${owner}`);
            if (identity === core.state.identityGeneration && owner === core.state.messageModeOwner && ['steer', 'queue'].includes(saved)) core.state.messageMode = saved;
        } catch { /* keep this origin's account preference when native storage is unavailable */ }
        return core.state.messageMode;
    }
    function formatStageElapsed(ms) {
        if (!Number.isFinite(ms) || ms < 0) return '';
        const seconds = Math.floor(ms / 1000);
        if (seconds < 60) return `${seconds} 秒`;
        if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
        return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
    }
    function processingStageLabel(value, events = [...core.state.historyEvents.values()], now = Date.now()) {
        if (core.state.connection && core.state.connection.kind !== 'online') return `${core.state.connection.label} · 等待接续`;
        const started = [...events].filter(event => event.type === 'turn.started').sort((a, b) => a.seq - b.seq).at(-1);
        const elapsed = now - Date.parse(started?.at);
        const formatted = formatStageElapsed(elapsed);
        return processingLabel(value) + (formatted ? ` ${formatted}` : '');
    }
    function processingLabel(value) {
        if (core.state.connection && core.state.connection.kind !== 'online') return `${core.state.connection.label} · 等待接续`;
        if (value?.phase === 'loading') return `正在加载模型${value.modelName ? ` ${value.modelName}` : ''}…`;
        if (value?.phase === 'queued' && Number.isSafeInteger(value.ahead) && value.ahead > 0) return `模型排队中，前面还有 ${value.ahead} 个请求`;
        return { memory: '正在读取记忆…', retrying: '模型响应慢，正在重试…', waiting: '等待模型响应…', reasoning: '正在思考…', answering: '正在回复…' }[value?.phase] || '正在思考…';
    }
    function executionAccountHint() {
        if (core.state.executionAccount !== false) return '';
        const name = core.state.executionAccountName || '原账号';
        return `这台电脑由账号 ${name} 负责执行；当前账号只能聊天。切回 ${name} 或在 ${name} 的设置里移交。`;
    }
    function removeOptimisticByReceipt(receiptId) {
        if (!receiptId) return false;
        let removed = false;
        for (const row of [...messages.values()]) {
            if (row.ownerId === core.state.ownerId && row.identity === core.state.identityGeneration &&
                (row.requestId === receiptId || row.receiptId === receiptId || row.command?.receiptId === receiptId || row.command?.commandId === receiptId)) {
                messages.delete(row.requestId);
                removed = true;
            }
        }
        if (removed) { core.refreshHeld?.(); effects.renderOptimisticMessages?.(); }
        return removed;
    }
    return { refreshHeld, heldDraft, reclaimDraft, rememberTurnRequest, observeMessageProcesses, messageProcesses, resetMessageProcesses:()=>{turnRequestScope=undefined;requestScope();}, turnPresentationKey, messagePresentationKey, executionAccountHint, refreshThinkingModels, thinkingView, setDeepThinking, handleOptimisticCreation, beginOptimistic, optimisticMessages, reconcileOptimistic, observeOptimistic, removeOptimisticByReceipt, startNewConversation, retryOptimistic,
        addAttachmentFiles, composerInputMode, conversationRunning, messageModePreference, loadMessageModePreference, sendBlocker, explainSendBlocker, sendDraft, stopCurrentTurn, composerState, selectModelProfile, setMessageMode, processingLabel, processingStageLabel };
};

globalThis.WeftUiCore.compactTokens = value => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '0 tok';
    if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M tok`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K tok`;
    return `${Math.round(n)} tok`;
};

globalThis.WeftUiCore.contextUsageView = value => {
    const used = Number.isSafeInteger(value?.usedTokens) && value.usedTokens >= 0 ? value.usedTokens : null;
    const limit = Number.isSafeInteger(value?.contextWindow) && value.contextWindow > 0 ? value.contextWindow : null;
    const compact = number => number >= 1e6 ? `${Number((number / 1e6).toFixed(1))}M` : number >= 1e3 ? `${Number((number / 1e3).toFixed(1))}k` : String(number);
    const ratio = used !== null && limit !== null ? used / limit : null;
    const percent = ratio !== null ? Math.min(100, Math.max(0, Math.round(ratio * 100))) : null;
    return {ratio, percent, warning: ratio !== null && ratio >= .8,
        label: percent !== null ? `上下文窗口：${percent}% 已用` : '上下文窗口：用量待确认',
        detail: used !== null ? `已用 ${compact(used)} tok${limit !== null ? ` / ${compact(limit)} tok` : '，上限未知'}` : '当前占用尚未提供'};
};

globalThis.WeftUiCore.sessionTelemetryView = (telemetry, events = []) => {
    let turns = Number.isFinite(telemetry?.turns) ? telemetry.turns : 0;
    let steps = Number.isFinite(telemetry?.steps) ? telemetry.steps : 0;
    let totalTokens = Number.isFinite(telemetry?.totalTokens) ? telemetry.totalTokens : 0;
    const tokensPerSecond = Number.isFinite(telemetry?.tokensPerSecond) && telemetry.tokensPerSecond > 0 ? telemetry.tokensPerSecond : null;
    const cacheHitRate = Number.isFinite(telemetry?.cacheHitRate) && (telemetry?.cacheReadTokens ?? 0) > 0 ? telemetry.cacheHitRate : null;
    if (!turns && !steps && !totalTokens && Array.isArray(events) && events.length) {
        let stepCount = 0;
        for (const ev of events) {
            if (ev?.type === 'turn.started') turns++;
            else if ((ev?.type === 'step.started' && ev?.data?.toolName !== '__thinking') || ev?.type === 'question.asked') stepCount++;
            else if (ev?.type === 'assistant.message' && !ev.data?.live) {
                stepCount++;
                if (Number.isFinite(ev.data?.usageTokens) && ev.data.usageTokens > 0) totalTokens += ev.data.usageTokens;
            }
        }
        steps = stepCount;
    }
    const hasActivity = turns > 0 || steps > 0 || totalTokens > 0;
    const paceText = hasActivity
        ? `${turns || 1} 轮 ${Math.max(steps, turns || 1)} 步${tokensPerSecond ? ` · ${tokensPerSecond} tok/s` : ''}`
        : '';
    const tokensText = totalTokens > 0
        ? `${globalThis.WeftUiCore.compactTokens(totalTokens)}${cacheHitRate !== null ? ` · 缓存命中 ${cacheHitRate}%` : ''}`
        : '';
    return { hasActivity, turns, steps, totalTokens, tokensPerSecond, cacheHitRate, paceText, tokensText };
};

globalThis.WeftUiCore.runningPlaceholder = mode => mode === 'queue' ? '排队到下一条…' : mode === 'steer' ? '引导当前回复…' : '补充或跟进…';
