WeftPanels.register('subtasks', {
  title: '子代理与子任务', icon: 'tool',
  create(ctx) {
    const el = document.createElement('section'); el.className = 'panel-subtasks';
    const heading = document.createElement('h2'); heading.textContent = '当前回合子代理与子任务';
    const empty = document.createElement('p'); empty.className = 'muted'; empty.textContent = '当前没有运行中的子代理或子任务。助手拆分并行工作时，每个子代理的实时进度会显示在这里。';
    el.append(heading, empty);
    const items = new Map(); let current = ctx;
    function paint() {
      const snapshot = WeftComposerSubtasks.snapshot;
      const rows = snapshot?.scope === `${current.ownerId}/${current.identityGeneration}/${current.sessionId}` ? snapshot.rows : [];
      empty.hidden = rows.length > 0;
      for (const [key, node] of items) if (!rows.some(row => row.key === key)) { node.remove(); items.delete(key); }
      for (const row of rows) {
        const card = items.get(row.key) || document.createElement(row.isSubagent ? 'div' : 'button');
        if (!row.isSubagent) card.type = 'button';
        card.className = `panel-subtask ${row.isSubagent ? 'subagent-card' : ''} is-${row.state}`;
        card.dataset.subtask = row.key;
        const head = document.createElement('div'); head.className = 'subtask-head';
        const dot = document.createElement('span'); dot.className = `subtasks-dot is-${row.state === 'running' ? 'running' : row.state === 'failed' ? 'failed' : 'done'}`;
        const title = document.createElement('strong'); title.textContent = row.name;
        const status = document.createElement('span'); status.className = 'subtask-meta'; status.textContent = `${row.status} · ${row.duration}`;
        head.append(dot, title, status);
        const parts = [head];
        if (row.isSubagent) {
          const detailLine = [
            row.currentTool ? `当前：${row.currentTool}` : (row.state === 'running' ? '正在思考与处理…' : ''),
            row.stepCount > 0 ? `已执行 ${row.stepCount} 步` : '',
          ].filter(Boolean).join(' · ');
          if (detailLine) {
            const sub = document.createElement('div'); sub.className = 'subagent-activity'; sub.textContent = detailLine;
            parts.push(sub);
          }
          if (row.livePreview) {
            const preview = document.createElement('p'); preview.className = 'subagent-preview'; preview.textContent = row.livePreview;
            parts.push(preview);
          }
        }
        card.replaceChildren(...parts);
        if (!row.isSubagent) {
          card.setAttribute('aria-label', `${row.name}，${row.status}，查看步骤`);
          card.onclick = () => { if (innerWidth <= 720) WeftPanels.hide(false); WeftComposerSubtasks.openStep(row, snapshot.root); };
        }
        if (!items.has(row.key)) { items.set(row.key, card); el.append(card); }
      }
    }
    document.addEventListener('weftmate:subtasks', paint); paint();
    return { el, show: paint, hide() {}, update(next) { current = next; paint(); }, dispose() { document.removeEventListener('weftmate:subtasks', paint); el.replaceChildren(); } };
  },
});
