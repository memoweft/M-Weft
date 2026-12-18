(() => {
  'use strict';

  const node = (tag, cls = '', text = '') => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  };

  function formatDurationMs(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec} 秒`;
    if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
    return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
  }

  function stepLabelFromEvent(event) {
    const data = event?.data || {};
    const summary = typeof data.summary === 'string' && data.summary.trim() ? data.summary.trim() : '';
    const tool = typeof data.toolName === 'string' && data.toolName.trim() ? data.toolName.trim()
      : typeof data.tool === 'string' && data.tool.trim() ? data.tool.trim()
      : typeof data.label === 'string' && data.label.trim() ? data.label.trim() : '';
    if (summary) return summary;
    const zh = {
      read: '读取文件', read_file: '读取文件', write: '写入文件', write_file: '写入文件',
      edit: '修改文件', str_replace_editor: '修改文件', apply_patch: '应用补丁',
      grep: '检索内容', glob: '查找文件', bash: '运行命令', pwsh: '运行命令',
      shell: '运行命令', web_search: '搜索网页', web_fetch: '查看网页',
    };
    return zh[tool] || tool || '执行步骤';
  }

  function buildSubagentTimeline(events, liveEvents) {
    const ordered = [...(Array.isArray(events) ? events : [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    const items = [];
    const stepById = new Map();
    let stepIndex = 0;

    for (const ev of ordered) {
      const data = ev?.data || {};
      if (ev.type === 'user.message') {
        const text = typeof data.text === 'string' ? data.text.trim() : '';
        if (text) items.push({ kind: 'prompt', key: `prompt:${ev.seq}`, seq: ev.seq, text, at: ev.at });
      } else if (ev.type === 'step.started' || ev.type === 'step.updated' || ev.type === 'step.completed') {
        const sid = data.stepId || data.callId || `seq:${ev.seq}`;
        let step = stepById.get(sid);
        if (!step) {
          stepIndex += 1;
          step = {
            kind: 'step',
            key: `step:${sid}`,
            index: stepIndex,
            stepId: sid,
            label: stepLabelFromEvent(ev),
            toolName: data.toolName || data.tool || '',
            state: 'running',
            startedAt: ev.at,
            endedAt: null,
            detailSeq: ev.seq,
            startedSeq: ev.seq,
          };
          stepById.set(sid, step);
          items.push(step);
        }
        const nextLabel = stepLabelFromEvent(ev);
        if (nextLabel && nextLabel !== '执行步骤') step.label = nextLabel;
        if (ev.type === 'step.completed') {
          step.state = data.state === 'failed' || data.failed === true || data.error ? 'failed' : 'completed';
          step.endedAt = ev.at;
          step.detailSeq = ev.seq;
        } else if (data.state === 'failed') {
          step.state = 'failed';
          step.detailSeq = ev.seq;
        }
      } else if (ev.type === 'assistant.message') {
        const thinking = typeof data.modelThinking === 'string' ? data.modelThinking.trim() : '';
        if (thinking) items.push({ kind: 'thinking', key: `think:${ev.seq}`, seq: ev.seq, text: thinking, at: ev.at });
        const text = typeof data.text === 'string' ? data.text.trim() : '';
        if (text) items.push({ kind: 'message', key: `msg:${ev.seq}`, seq: ev.seq, text, at: ev.at });
      }
    }

    for (const lv of (Array.isArray(liveEvents) ? liveEvents : [])) {
      const data = lv?.data || {};
      const thinking = typeof data.modelThinking === 'string' ? data.modelThinking.trim() : '';
      if (thinking) items.push({ kind: 'thinking', key: `live-think:${lv.seq}`, seq: lv.seq, text: thinking, live: true });
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (text) items.push({ kind: 'message', key: `live-msg:${lv.seq}`, seq: lv.seq, text, live: true });
    }
    return { items, totalSteps: stepIndex };
  }

  function formatDetailBody(detail) {
    if (!detail) return { argsText: '', outputText: '' };
    let argsText = '';
    let outputText = typeof detail.output === 'string' ? detail.output : '';
    if (typeof detail.command === 'string' && detail.command.trim()) {
      argsText = detail.command.trim();
    } else if (typeof detail.text === 'string' && detail.text.trim()) {
      try {
        const parsed = JSON.parse(detail.text);
        if (parsed?.arguments !== undefined) {
          argsText = typeof parsed.arguments === 'string'
            ? parsed.arguments
            : JSON.stringify(parsed.arguments, null, 2);
        }
        if (!outputText && parsed?.output !== undefined) {
          outputText = typeof parsed.output === 'string'
            ? parsed.output
            : JSON.stringify(parsed.output, null, 2);
        }
      } catch {
        if (!outputText) outputText = detail.text;
      }
    }
    return { argsText, outputText };
  }

  WeftPanels.register('subtasks', {
    title: '子代理与子任务',
    icon: 'tool',
    create(ctx) {
      const el = node('section', 'panel-subtasks');
      const heading = node('h2', '', '当前回合子代理与子任务');
      const empty = node('p', 'muted', '当前没有运行中的子代理或子任务。助手拆分并行工作时，每个子代理的实时进度会显示在这里。');
      el.append(heading, empty);
      const items = new Map();
      let current = ctx;

      function paint() {
        const snapshot = WeftComposerSubtasks.snapshot;
        const rows = snapshot?.scope === `${current.ownerId}/${current.identityGeneration}/${current.sessionId}` ? snapshot.rows : [];
        empty.hidden = rows.length > 0;
        for (const [key, dom] of items) {
          if (!rows.some(row => row.key === key)) { dom.remove(); items.delete(key); }
        }
        for (const row of rows) {
          const card = items.get(row.key) || document.createElement('button');
          card.type = 'button';
          card.className = `panel-subtask ${row.isSubagent ? 'subagent-card' : ''} is-${row.state}`;
          card.dataset.subtask = row.key;
          const head = node('div', 'subtask-head');
          const dot = node('span', `subtasks-dot is-${row.state === 'running' ? 'running' : row.state === 'failed' ? 'failed' : 'done'}`);
          const title = node('strong', '', row.name);
          const status = node('span', 'subtask-meta', `${row.status} · ${row.duration}`);
          head.append(dot, title, status);
          const parts = [head];
          if (row.isSubagent) {
            const detailLine = [
              row.currentTool ? `当前：${row.currentTool}` : (row.state === 'running' ? '正在思考与处理…' : ''),
              row.stepCount > 0 ? `已执行 ${row.stepCount} 步` : '',
            ].filter(Boolean).join(' · ');
            if (detailLine) parts.push(node('div', 'subagent-activity', detailLine));
            if (row.livePreview) parts.push(node('p', 'subagent-preview', row.livePreview));
            const hint = node('div', 'subagent-open-hint');
            hint.innerHTML = '<span>点击进入查看完整步骤</span><span aria-hidden="true">→</span>';
            parts.push(hint);
          }
          card.replaceChildren(...parts);
          if (row.isSubagent) {
            card.setAttribute('aria-label', `${row.name}，${row.status}，打开独立标签页查看完整步骤`);
            card.onclick = () => WeftComposerSubtasks.openSubagent(row, card);
          } else {
            card.setAttribute('aria-label', `${row.name}，${row.status}，查看步骤`);
            card.onclick = () => {
              if (innerWidth <= 720) WeftPanels.hide(false);
              WeftComposerSubtasks.openStep(row, snapshot.root);
            };
          }
          if (!items.has(row.key)) { items.set(row.key, card); el.append(card); }
        }
      }

      document.addEventListener('weftmate:subtasks', paint);
      paint();
      return {
        el,
        show: paint,
        hide() {},
        update(next) { current = next; paint(); },
        dispose() { document.removeEventListener('weftmate:subtasks', paint); el.replaceChildren(); },
      };
    },
  });

  WeftPanels.register('subagent-detail', {
    title: '子代理详情',
    icon: 'tool',
    internal: true,
    create(ctx) {
      let current = ctx;
      let subagent = ctx.subagent || { sessionId: String(ctx.tabId || '').replace(/^subagent:/, ''), name: '子代理', state: 'running' };
      const subagentId = subagent.sessionId;
      let disposed = false, visible = true, pollTimer = null, loading = false;
      let loadedEvents = [], loadedLive = [], lastSig = '';
      const detailCache = new Map();
      const openKeys = new Set();

      const el = node('section', 'subagent-detail-panel');
      const header = node('div', 'subagent-detail-head');
      const headTop = node('div', 'subagent-detail-nav');
      const backBtn = node('button', 'button quiet small subagent-detail-back', '← 全部子代理');
      backBtn.type = 'button';
      backBtn.onclick = () => WeftPanels.open('subtasks', backBtn);
      const refreshBtn = node('button', 'button quiet small subagent-detail-refresh', '刷新');
      refreshBtn.type = 'button';
      refreshBtn.onclick = () => { detailCache.clear(); void fetchLatest(true); };
      headTop.append(backBtn, refreshBtn);

      const titleRow = node('div', 'subagent-detail-title-row');
      const statusDot = node('span', 'subtasks-dot');
      const titleEl = node('h2', 'subagent-detail-title', subagent.name || '子代理');
      titleRow.append(statusDot, titleEl);
      const metaEl = node('div', 'subagent-detail-meta muted', '正在读取步骤记录…');
      header.append(headTop, titleRow, metaEl);

      const body = node('div', 'subagent-detail-body');
      const notice = node('p', 'subagent-detail-empty muted', '正在加载子代理执行步骤…');
      body.append(notice);
      el.append(header, body);

      function syncHeaderMeta(totalSteps) {
        const snapRow = WeftComposerSubtasks.snapshot?.rows?.find(r => r.sessionId === subagentId);
        if (snapRow) subagent = { ...subagent, ...snapRow };
        const state = subagent.state || (subagent.status === 'running' ? 'running' : subagent.status === 'failed' || subagent.status === 'aborted' ? 'failed' : 'completed');
        statusDot.className = `subtasks-dot is-${state === 'running' ? 'running' : state === 'failed' ? 'failed' : 'done'}`;
        titleEl.textContent = subagent.name || subagent.title || '子代理';
        const statusLabel = { running: '进行中', completed: '已完成', failed: '已停止/失败' }[state] || state;
        const startMs = Date.parse(subagent.startedAt);
        const endMs = state === 'running' ? Date.now() : (Date.parse(subagent.endedAt) || Date.now());
        const duration = subagent.duration || (Number.isFinite(startMs) ? formatDurationMs(endMs - startMs) : '');
        const stepsCount = Math.max(totalSteps, Number(subagent.stepCount || 0));
        metaEl.textContent = [
          statusLabel,
          duration,
          stepsCount > 0 ? `已执行 ${stepsCount} 步` : '',
          state === 'running' && subagent.currentTool ? `当前：${subagent.currentTool}` : '',
        ].filter(Boolean).join(' · ');
        return state;
      }

      async function loadStepDetail(step, container) {
        const seq = step.detailSeq;
        if (!Number.isSafeInteger(seq)) {
          container.textContent = '暂无详细记录';
          return;
        }
        const cacheKey = `${seq}:${step.state}`;
        let detail = detailCache.get(cacheKey);
        if (!detail) {
          container.textContent = '正在读取工具参数与输出…';
          try {
            detail = await WeftPanels.services.readSubagentEventDetail(current, subagentId, seq);
            if (step.state !== 'running') detailCache.set(cacheKey, detail);
          } catch {
            container.textContent = '暂时无法读取这一步的详细输出，可点右上角「刷新」重试。';
            return;
          }
        }
        if (disposed) return;
        const { argsText, outputText } = formatDetailBody(detail);
        container.replaceChildren();
        if (argsText) {
          const argLabel = node('div', 'subagent-detail-block-label', '输入 / 参数');
          const argPre = node('pre', 'subagent-detail-code', argsText);
          container.append(argLabel, argPre);
        }
        if (outputText) {
          const outHead = node('div', 'subagent-detail-block-label');
          const outTitle = node('span', '', '输出结果');
          const copyBtn = node('button', 'button quiet small subagent-copy-btn', '复制');
          copyBtn.type = 'button';
          copyBtn.onclick = async () => {
            try { await navigator.clipboard.writeText(outputText); copyBtn.textContent = '已复制'; setTimeout(() => { copyBtn.textContent = '复制'; }, 1200); } catch {}
          };
          outHead.append(outTitle, copyBtn);
          const outPre = node('pre', 'subagent-detail-code', outputText);
          container.append(outHead, outPre);
        }
        if (!argsText && !outputText) {
          container.append(node('p', 'muted', step.state === 'running' ? '步骤正在执行中，完成后显示输出…' : '这一步没有附加输出内容。'));
        }
      }

      function renderTimeline() {
        const { items, totalSteps } = buildSubagentTimeline(loadedEvents, loadedLive);
        syncHeaderMeta(totalSteps);
        const sig = JSON.stringify(items.map(i => [i.key, i.state, i.label, i.text?.length || 0, i.detailSeq]));
        if (sig === lastSig) return;
        lastSig = sig;

        const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 64;
        const prevScrollTop = body.scrollTop;
        const frag = document.createDocumentFragment();
        if (!items.length) {
          frag.append(node('p', 'subagent-detail-empty muted', '子代理已启动，等待第一步输出…'));
        }
        for (const item of items) {
          if (item.kind === 'prompt') {
            const det = node('details', 'subagent-prompt-box');
            det.open = openKeys.has(item.key);
            det.addEventListener('toggle', () => { det.open ? openKeys.add(item.key) : openKeys.delete(item.key); });
            const sum = node('summary', '', '任务指令（点击展开）');
            const pre = node('pre', 'subagent-detail-code', item.text);
            det.append(sum, pre);
            frag.append(det);
          } else if (item.kind === 'thinking') {
            const det = node('details', `subagent-thinking-box${item.live ? ' is-live' : ''}`);
            det.open = openKeys.has(item.key) || item.live === true;
            det.addEventListener('toggle', () => { det.open ? openKeys.add(item.key) : openKeys.delete(item.key); });
            const preview = item.text.replace(/\s+/g, ' ').slice(0, 72);
            const sum = node('summary', '', `${item.live ? '正在思考 · ' : '思考过程 · '}${preview}${item.text.length > 72 ? '…' : ''}`);
            const content = node('div', 'subagent-thinking-text', item.text);
            det.append(sum, content);
            frag.append(det);
          } else if (item.kind === 'step') {
            const det = node('details', `subagent-step-item is-${item.state}`);
            det.open = openKeys.has(item.key);
            const sum = node('summary', 'subagent-step-summary');
            const idx = node('span', 'subagent-step-idx', `#${item.index}`);
            const dot = node('span', `subtasks-dot is-${item.state === 'running' ? 'running' : item.state === 'failed' ? 'failed' : 'done'}`);
            const text = node('span', 'subagent-step-label', item.label);
            const stText = item.state === 'running' ? '进行中' : item.state === 'failed' ? '失败' : '完成';
            const dur = item.startedAt && item.endedAt ? formatDurationMs(Date.parse(item.endedAt) - Date.parse(item.startedAt)) : '';
            const badge = node('span', 'subagent-step-badge', dur ? `${stText} · ${dur}` : stText);
            sum.append(idx, dot, text, badge);
            const detailBox = node('div', 'subagent-step-detail');
            det.append(sum, detailBox);
            det.addEventListener('toggle', () => {
              if (det.open) {
                openKeys.add(item.key);
                void loadStepDetail(item, detailBox);
              } else {
                openKeys.delete(item.key);
              }
            });
            if (det.open) void loadStepDetail(item, detailBox);
            frag.append(det);
          } else if (item.kind === 'message') {
            const box = node('div', `subagent-message-box${item.live ? ' is-live' : ''}`);
            const label = node('div', 'subagent-message-label', item.live ? '正在输出汇报…' : '子代理汇报');
            const content = globalThis.WeftContent?.create
              ? globalThis.WeftContent.create(item.text, 'markdown-body')
              : node('div', 'markdown-body', item.text);
            box.append(label, content);
            frag.append(box);
          }
        }
        body.replaceChildren(frag);
        if (nearBottom && subagent.state === 'running') {
          body.scrollTop = body.scrollHeight;
        } else {
          body.scrollTop = prevScrollTop;
        }
      }

      function schedulePoll() {
        clearTimeout(pollTimer);
        if (disposed || !visible) return;
        const state = syncHeaderMeta(0);
        if (state === 'running') {
          pollTimer = setTimeout(() => void fetchLatest(false), 2000);
        }
      }

      async function fetchLatest(forceFull = false) {
        if (disposed || loading || !WeftPanels.services?.readSubagentEvents) return;
        loading = true;
        refreshBtn.disabled = true;
        try {
          let cursor = forceFull ? -1 : (loadedEvents.at(-1)?.seq ?? -1);
          if (forceFull) loadedEvents = [];
          let pages = 0;
          let latestLive = [];
          let latestSub = null;
          while (!disposed && pages < 12) {
            pages++;
            const page = await WeftPanels.services.readSubagentEvents(current, subagentId, { afterSeq: cursor, limit: 200 });
            if (disposed) return;
            if (page?.subagent) latestSub = page.subagent;
            if (Array.isArray(page?.events) && page.events.length) {
              const seen = new Set(loadedEvents.map(e => e.seq));
              for (const ev of page.events) {
                if (!seen.has(ev.seq)) { loadedEvents.push(ev); seen.add(ev.seq); }
              }
              cursor = Math.max(cursor, Number(page.nextSeq ?? -1));
            }
            latestLive = Array.isArray(page?.liveEvents) ? page.liveEvents : [];
            if (!page?.hasMore) break;
          }
          if (latestSub) {
            const st = latestSub.status === 'running' ? 'running' : latestSub.status === 'failed' || latestSub.status === 'aborted' ? 'failed' : 'completed';
            subagent = { ...subagent, ...latestSub, name: latestSub.title || subagent.name, state: st };
          }
          loadedLive = latestLive;
          renderTimeline();
        } catch {
          if (!loadedEvents.length) {
            body.replaceChildren(node('p', 'subagent-detail-empty muted', '暂时无法读取该子代理的执行记录，可点右上角「刷新」重试。'));
          }
        } finally {
          loading = false;
          refreshBtn.disabled = false;
          schedulePoll();
        }
      }

      const onSubtasksEvent = () => {
        const state = syncHeaderMeta(0);
        if (state === 'running' && visible && !pollTimer && !loading) schedulePoll();
      };
      document.addEventListener('weftmate:subtasks', onSubtasksEvent);
      void fetchLatest(true);

      return {
        el,
        show() { visible = true; void fetchLatest(false); },
        hide() { visible = false; clearTimeout(pollTimer); pollTimer = null; },
        update(next) { current = next; },
        dispose() {
          disposed = true;
          visible = false;
          clearTimeout(pollTimer);
          document.removeEventListener('weftmate:subtasks', onSubtasksEvent);
          el.replaceChildren();
        },
      };
    },
  });
})();
