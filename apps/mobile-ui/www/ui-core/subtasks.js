/* Real timeline steps, native subagent sessions and settlement notices; no guessed agents. */
globalThis.WeftUiCore.composerSubtasks = (events, now = Date.now(), {includeSettled = false, subagents = []} = {}) => {
    const formatDuration = seconds => seconds === null ? '耗时未记录'
        : seconds < 60 ? `${seconds} 秒`
        : seconds < 3600 ? `${Math.floor(seconds/60)} 分 ${seconds%60} 秒`
        : `${Math.floor(seconds/3600)} 小时 ${Math.floor((seconds%3600)/60)} 分`;
    const ordered = [...events].sort((a,b) => a.seq-b.seq), tasks = new Map(), ids = new Map(), starts = new Map();
    const latestTurn = ordered.filter(event => event.type === 'turn.started').at(-1)?.seq ?? -1;
    for (const event of ordered) {
        const data = event.data || {}, key = `${data.taskId}/${data.stepId}`;
        if(event.type === 'step.started')starts.set(key,event);
        if (event.type.startsWith('step.') && data.subtask) {
            let row = tasks.get(key);
            if (!row) { row = {key,stepId:data.stepId,seq:event.seq,name:data.subtask.name || '子任务',
                startedAt:starts.get(key)?.at ?? event.at,state:'running'}; tasks.set(key,row); }
            if (data.subtask.id) { ids.set(data.subtask.id,row); row.background = true; }
            if (data.state === 'failed' || event.type === 'step.completed' && !row.background) {
                row.state = data.state === 'failed' ? 'failed' : 'completed'; row.endedAt = event.at;
            }
        }
        if (event.type === 'subtask.updated') {
            const row = ids.get(data.id);
            if (row && ['completed','failed'].includes(data.state) && row.state === 'running') {
                row.state = data.state; row.endedAt = event.at;
            }
        }
    }
    const subagentRows = (Array.isArray(subagents) ? subagents : []).map(item => {
        const state = item.status === 'running' ? 'running' : item.status === 'failed' ? 'failed' : item.status === 'aborted' ? 'failed' : 'completed';
        const endMs = state === 'running' ? now : (Date.parse(item.endedAt) || now);
        const startMs = Date.parse(item.startedAt);
        const seconds = Number.isFinite(startMs) ? Math.max(0, Math.floor((endMs - startMs) / 1000)) : null;
        return {
            key: `subagent:${item.sessionId}`,
            sessionId: item.sessionId,
            name: item.title || '子代理',
            state,
            status: { running: '进行中', completed: '完成', failed: item.status === 'aborted' ? '已停止' : '失败' }[state],
            duration: formatDuration(seconds),
            isSubagent: true,
            currentTool: item.currentTool || '',
            stepCount: Number.isSafeInteger(item.stepCount) ? item.stepCount : 0,
            livePreview: item.livePreview || '',
            recentSteps: Array.isArray(item.recentSteps) ? item.recentSteps : [],
            startedAt: item.startedAt,
            endedAt: item.endedAt,
        };
    });
    const stepRows = [...tasks.values()]
        .filter(row => row.seq >= latestTurn || row.state === 'running')
        .map(row => {
            const elapsed = Date.parse(row.endedAt) || now;
            const duration = Number.isFinite(Date.parse(row.startedAt)) ? Math.max(0, Math.floor((elapsed-Date.parse(row.startedAt))/1000)) : null;
            return {...row,status:{running:'进行中',completed:'完成',failed:'失败'}[row.state],
                duration:formatDuration(duration)};
        });
    const combined = [...subagentRows, ...stepRows];
    if (!includeSettled && !combined.some(row => row.state === 'running')) return [];
    return combined;
};
