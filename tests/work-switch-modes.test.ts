// 保护：覆盖附件空文本交接不卡死、大文本附件可读路径，以及无感切换 / 选择切换双模式。
process.env.WEFTMATE_TEST_HOST_NAME = 'synthetic-host';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { phoneRuntime } from '../services/cloud/test/relay-phone-runtime.mjs';
import { createPersonalAccessService } from './helpers/personal-access-test-service.mjs';

const text = (m: any) => typeof m.content === 'string' ? m.content : (m.content || []).map((p: any) => p.text || '').join('');
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

async function removeLinks(dir: string) {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, item.name);
    if ((await lstat(full)).isSymbolicLink()) await unlink(full);
    else if (item.isDirectory()) await removeLinks(full);
  }
}

const until = async (read: () => Promise<any>, label: string, timeoutMs = 30_000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw Error('Timed out: ' + label);
};

test('workSwitchMode supports seamless in-place execution, ask handoff for attachment-only messages, and restart persistence', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'work-switch-modes-'));
  const logs: string[] = [];
  let runtime: any;
  let host: any;
  let origin = '';
  let hostId = '';
  let headers: Record<string, string> = {};

  const fullFileBody = `START_HEADER\n${'对话内容测试段落用于超过十六千字节的内联摘录限制，验证完整文件落盘读取能力。\n'.repeat(400)}END_MARKER_9742\n`;
  const fullBytes = Buffer.from(fullFileBody, 'utf8');
  assert.ok(fullBytes.length > 20_000, 'test file must exceed 16 KiB inline text excerpt limit');
  // Trim cleanly on a UTF-8 boundary under 16 KiB, matching ui-core textStageBlob
  let excerptLen = 16 * 1024;
  while (excerptLen > 0 && (fullBytes[excerptLen] & 0xc0) === 0x80) excerptLen--;
  const excerptBytes = fullBytes.subarray(0, excerptLen);

  const respond = (body: any) => {
    if (!body.tools?.length) return { content: '合成标题' };
    const attachIdx = body.messages.findLastIndex((m: any) => m.role === 'user' && text(m).includes('"fullFilePath":'));
    const writeIdx = body.messages.findLastIndex((m: any) => m.role === 'user' && text(m).includes('SEAMLESS_WRITE_TEST'));

    // Scenario C: seamless + ask approval mode still enforces risky write approval
    if (writeIdx >= 0 && writeIdx > attachIdx) {
      const calls = body.messages.slice(writeIdx + 1).flatMap((m: any) => m.tool_calls || []);
      if (!calls.some((c: any) => c.function?.name === 'write')) {
        return {
          content: '',
          tool_calls: [{ id: 'write-' + randomUUID(), type: 'function', function: { name: 'write', arguments: JSON.stringify({ file_path: 'seamless-note.txt', content: 'SEAMLESS_OK' }) } }],
        };
      }
      return { content: 'SEAMLESS_WRITE_DONE' };
    }

    // Scenario A & B: attachment-only message carrying a large truncated file with fullFilePath
    if (attachIdx >= 0) {
      const attachUser = text(body.messages[attachIdx]);
      const pathMatch = /"fullFilePath":"((?:[^"\\]|\\.)+)"/.exec(attachUser);
      if (pathMatch) {
        const fullPath = JSON.parse(`"${pathMatch[1]}"`);
        const afterAttach = body.messages.slice(attachIdx + 1);
        const calls = afterAttach.flatMap((m: any) => m.tool_calls || []);
        const toolResults = afterAttach.filter((m: any) => m.role === 'tool').map(text);
        if (toolResults.some((item: string) => item.includes('END_MARKER_9742'))) {
          return { content: 'FULL_FILE_VERIFIED_END_MARKER_9742' };
        }
        if (!calls.some((c: any) => c.function?.name === 'read')) {
          return {
            content: '',
            tool_calls: [{ id: 'read-' + randomUUID(), type: 'function', function: { name: 'read', arguments: JSON.stringify({ file_path: fullPath }) } }],
          };
        }
        return { content: 'READ_FAILED:' + JSON.stringify(toolResults).slice(0, 400) };
      }
    }

    return { content: '普通聊天回复。' };
  };

  const api = async (path: string, body?: any, method = body === undefined ? 'GET' : 'POST', expectedStatus?: number) => {
    const res = await fetch(origin + '/personal/v1' + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value: any = await res.json();
    if (expectedStatus) assert.equal(res.status, expectedStatus, JSON.stringify({ path, status: res.status, value }));
    else assert.ok(res.ok, JSON.stringify({ path, status: res.status, value }));
    return value;
  };

  const sendCommand = async (body: any) => {
    const { command: created } = await api('/commands', { requestId: randomUUID(), targetDeviceId: hostId, ...body });
    return until(async () => {
      const { command } = await api('/commands/' + created.commandId);
      if (command.state === 'rejected') throw Error(command.errorCode);
      return command.state === 'accepted_by_dsh' && command;
    }, 'command ' + body.kind);
  };

  const events = async (sessionId: string) => (await api(`/sessions/${sessionId}/events?limit=200`)).events;

  const uploadTruncatedFile = async (sessionId: string, requestId: string) => {
    const attachmentId = `attachment-${randomUUID()}`;
    const attachmentMessageId = randomUUID();
    const originalRes = await fetch(
      `${origin}/personal/v1/sync/attachments/${attachmentId}?conversationId=${encodeURIComponent(sessionId)}&messageId=${encodeURIComponent(attachmentMessageId)}&name=${encodeURIComponent('聊天记录.md')}`,
      {
        method: 'PUT',
        headers: { origin, cookie: headers.cookie, 'x-weftmate-csrf': headers['x-weftmate-csrf'], 'content-type': 'text/markdown', 'x-weftmate-sha256': sha256(fullBytes) },
        body: fullBytes,
      },
    );
    assert.equal(originalRes.status, 201, await originalRes.clone().text());
    const original = (await originalRes.json()).attachment;

    const stagedRes = await fetch(
      `${origin}/personal/v1/sessions/${sessionId}/attachments/${attachmentId}?requestId=${encodeURIComponent(requestId)}&name=${encodeURIComponent('聊天记录.md')}`,
      {
        method: 'PUT',
        headers: { origin, cookie: headers.cookie, 'x-weftmate-csrf': headers['x-weftmate-csrf'], 'content-type': 'text/markdown', 'x-weftmate-sha256': sha256(excerptBytes) },
        body: excerptBytes,
      },
    );
    assert.equal(stagedRes.status, 201, await stagedRes.clone().text());
    const staged = (await stagedRes.json()).attachment;
    return { original, staged, attachmentMessageId };
  };

  try {
    runtime = await phoneRuntime(root, logs, { respond });
    host = await createPersonalAccessService({ root: join(root, 'account'), port: 0, backend: runtime.backend });
    runtime.setHost(host);
    await runtime.start();
    const started = await host.start();
    origin = started.origin;
    hostId = started.hostId;

    const grant = await host.issueSetupGrant();
    const setup = await fetch(origin + '/personal/v1/auth/setup', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ grant: grant.grant, username: 'WorkSwitchTest', password: 'Work switch test password', deviceName: 'synthetic-desktop' }),
    });
    assert.equal(setup.status, 201);
    const auth: any = await setup.json();
    headers = { origin, cookie: setup.headers.get('set-cookie')!.split(';')[0], 'content-type': 'application/json', 'x-weftmate-csrf': auth.csrfToken };

    // 1. Settings API defaults to 'ask', rejects invalid values, persists 'seamless' across restarts
    assert.equal((await api('/settings/approvals')).workSwitchMode, 'ask');
    await api('/settings/approvals', { workSwitchMode: 'invalid' }, 'PATCH', 400);

    // 2. Attachment-only message (text === '') in 'ask' (选择切换) mode hands off without stalling or INVALID_REQUEST
    const folder = join(root, 'work-folder');
    await mkdir(folder);
    const project = (await api('/projects', { requestId: randomUUID(), name: '交接目录', rootPath: folder, permission: 'write' })).project;
    const chatSessionId = (await sendCommand({ kind: 'session.create', modelProfileId: 'synthetic' })).sessionId;
    await sendCommand({ kind: 'session.message', sessionId: chatSessionId, text: '帮我分析接下来的聊天记录。', intent: 'queue' });
    await until(async () => (await events(chatSessionId)).some((e: any) => e.type === 'turn.ended'), 'prior chat turn');

    const attachReqId = randomUUID();
    const uploaded = await uploadTruncatedFile(chatSessionId, attachReqId);
    await sendCommand({
      requestId: attachReqId,
      kind: 'session.message',
      sessionId: chatSessionId,
      text: '',
      intent: 'queue',
      attachments: [uploaded.staged],
      attachmentMessageId: uploaded.attachmentMessageId,
      originalAttachments: [uploaded.original],
    });

    const card = await until(
      async () => (await api(`/sessions/${chatSessionId}/approvals`)).approvals.find((r: any) => r.intent === 'work-switch' && r.status === 'pending'),
      'work-switch proposal on attachment-only message',
    );
    await until(async () => (await events(chatSessionId)).filter((e: any) => e.type === 'turn.ended').length === 2, 'chat turn ends with work-switch');

    const answer = await api(`/sessions/${chatSessionId}/approvals/${card.approvalId}`, {
      requestId: randomUUID(),
      outcome: 'allowed-once',
      workProjectId: project.projectId,
    });
    const workSessionId = answer.approval.workSessionId;
    assert.ok(workSessionId && workSessionId !== chatSessionId);

    const handedOff = await until(
      async () => (await api(`/sessions/${chatSessionId}/approvals`)).approvals.find((r: any) => r.approvalId === card.approvalId && r.workCommandId),
      'attachment-only handoff workCommandId (must not stall at stage=context)',
    );
    const forwarded = (await api(`/commands/${handedOff.workCommandId}`)).command;
    assert.equal(forwarded.kind, 'session.message');
    assert.equal(forwarded.originalAttachments?.length, 1, 'original attachment must be preserved in new work session');
    assert.equal(forwarded.originalAttachments[0].name, '聊天记录.md');

    await until(async () => (await events(workSessionId)).some((e: any) => e.type === 'turn.ended'), 'work session completes reading full file');
    const workEvents = await events(workSessionId);
    assert.equal(
      workEvents.some((e: any) => e.type === 'assistant.message' && e.data?.text?.includes('FULL_FILE_VERIFIED_END_MARKER_9742')),
      true,
      'work session must read full 40 KB attachment via materialized fullFilePath; got: ' + JSON.stringify(workEvents.filter((e: any) => e.type === 'assistant.message').map((e: any) => e.data?.text)),
    );

    // 3. Switch to 'seamless' (无感切换), verify persistence across restart, and run in-place in chat
    const patched = await api('/settings/approvals', { workSwitchMode: 'seamless' }, 'PATCH');
    assert.equal(patched.workSwitchMode, 'seamless');
    assert.equal(host.getApprovalPolicy({ sessionId: chatSessionId }).workSwitchMode, 'seamless');

    await runtime.close();
    await host.close();
    runtime = await phoneRuntime(root, logs, { respond });
    host = await createPersonalAccessService({ root: join(root, 'account'), port: 0, backend: runtime.backend });
    runtime.setHost(host);
    await runtime.start();
    const restarted = await host.start();
    origin = restarted.origin;
    headers.origin = origin;
    assert.equal((await api('/settings/approvals')).workSwitchMode, 'seamless', 'workSwitchMode persists across restart');

    // 3a. In seamless mode, chat reads full 40 KB attachment IN-PLACE without triggering work-switch
    const seamlessChatId = (await sendCommand({ kind: 'session.create', modelProfileId: 'synthetic' })).sessionId;
    const seamlessReqId = randomUUID();
    const seamlessFile = await uploadTruncatedFile(seamlessChatId, seamlessReqId);
    await sendCommand({
      requestId: seamlessReqId,
      kind: 'session.message',
      sessionId: seamlessChatId,
      text: '',
      intent: 'queue',
      attachments: [seamlessFile.staged],
      attachmentMessageId: seamlessFile.attachmentMessageId,
      originalAttachments: [seamlessFile.original],
    });
    await until(async () => (await events(seamlessChatId)).some((e: any) => e.type === 'turn.ended'), 'seamless chat turn ends');
    const seamlessEvents = await events(seamlessChatId);
    assert.equal(
      seamlessEvents.some((e: any) => e.type === 'assistant.message' && e.data?.text?.includes('FULL_FILE_VERIFIED_END_MARKER_9742')),
      true,
      'seamless chat reads full file directly without creating a work session',
    );
    assert.equal(
      (await api(`/sessions/${seamlessChatId}/approvals`)).approvals.some((r: any) => r.intent === 'work-switch'),
      false,
      'seamless mode must not create a work-switch card',
    );

    // 3b. In seamless mode with approval-mode=ask, risky write still asks normal tool approval (NOT work-switch)
    await api(`/sessions/${seamlessChatId}/approval-mode`, { mode: 'ask' }, 'PATCH');
    await sendCommand({ kind: 'session.message', sessionId: seamlessChatId, text: 'SEAMLESS_WRITE_TEST', intent: 'queue' });
    const toolApproval = await until(
      async () => (await api(`/sessions/${seamlessChatId}/approvals`)).approvals.find((r: any) => r.status === 'pending'),
      'normal tool approval in seamless ask mode',
    );
    assert.notEqual(toolApproval.intent, 'work-switch');
    await api(`/sessions/${seamlessChatId}/approvals/${toolApproval.approvalId}`, { requestId: randomUUID(), outcome: 'allowed-once' });
    await until(async () => (await events(seamlessChatId)).filter((e: any) => e.type === 'turn.ended').length === 2, 'seamless write completes after approval');
    const afterWrite = await events(seamlessChatId);
    assert.equal(afterWrite.some((e: any) => e.type === 'assistant.message' && e.data?.text?.includes('SEAMLESS_WRITE_DONE')), true);
  } finally {
    await runtime?.close();
    await host?.close();
    await removeLinks(root);
    await rm(root, { recursive: true, force: true });
  }
});

test('UI renders seamless/ask switch controls in composer approval menu and work-switch card', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="approval-picker" id="approval-picker">
        <button type="button" id="approval-mode-trigger"><span id="approval-mode-label">自动</span></button>
        <div id="approval-mode-menu" hidden></div>
      </div>
      <section id="approval-bar"></section>
      <p id="model-hint"></p>
      <textarea id="message-text"></textarea>
    `);
    await page.evaluate(() => { (globalThis as any).WeftUiComponents = { factories: {} }; });
    for (const file of ['icons.js', 'components/work-and-chat.js', 'components/approvals.js']) {
      await page.addScriptTag({ path: new URL('../src/personal-access-ui/' + file, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1') });
    }
    const result = await page.evaluate(async () => {
      const g: any = globalThis;
      const savedSwitch: string[] = [];
      const decisions: any[] = [];
      const row = { approvalId: 'approval-1', sessionId: 'session-a', taskId: 'task-1', status: 'pending', intent: 'work-switch', createdAt: '2026-12-12T00:00:00Z' };
      const state: any = {
        newConversation: false,
        selectedSessionId: 'session-a',
        hostId: 'computer-a',
        workSwitchMode: 'ask',
        sessions: [],
        projects: [{ projectId: 'project-a', name: '测试目录' }],
        computers: [{ hostId: 'computer-a', name: '本机', online: true }],
      };
      const core: any = {
        state,
        currentApprovalMode: 'auto',
        approvalModes: [['auto', '自动确认', '默认'], ['allow-all', '全部允许', '直接执行']],
        supportsWorkModes: () => true,
        conversationApprovals: { entries: new Map([[row.approvalId, { row, authoritative: true }]]), operations: new Map() },
        conversationTasks: { entries: new Map() },
        approvalContext: () => ({ ownerId: 'owner-1', sessionId: 'session-a' }),
        approvalContextCurrent: () => true,
        approvalSource: () => true,
        approvalMarker: () => null,
        currentFolderProject: () => null,
        defaultFolderProject: () => null,
        currentExecutionComputer: () => 'computer-a',
        workComputers: () => state.computers,
        async saveWorkSwitchMode(mode: string) {
          savedSwitch.push(mode);
          state.workSwitchMode = mode;
          ui.renderApprovalMode();
          return { workSwitchMode: mode };
        },
        async submitApproval(_ctx: any, approval: any, outcome: string) {
          decisions.push({ approvalId: approval.approvalId, outcome });
          core.conversationApprovals.entries.clear();
          ui.renderConversationApprovals();
        },
      };
      const ui: any = {
        byId: (id: string) => document.getElementById(id),
        element: (tag: string, cls = '', text = '') => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; },
        toast() {},
        renderTimeline() {},
      };
      Object.assign(ui, g.WeftUiComponents.factories.workAndChat(core, ui), g.WeftUiComponents.factories.approvals(core, ui));
      ui.renderApprovalMode();
      ui.renderConversationApprovals();

      const menuButtons = [...document.querySelectorAll('#approval-mode-menu [data-work-switch-mode]')].map((el: any) => ({
        mode: el.dataset.workSwitchMode,
        checked: el.getAttribute('aria-checked'),
      }));
      (document.querySelector('#approval-mode-menu [data-work-switch-mode="seamless"]') as HTMLButtonElement).click();
      await new Promise(r => setTimeout(r, 10));
      const afterMenuClick = [...document.querySelectorAll('#approval-mode-menu [data-work-switch-mode]')].map((el: any) => ({
        mode: el.dataset.workSwitchMode,
        checked: el.getAttribute('aria-checked'),
      }));
      const cardBtn = document.querySelector('.work-switch-seamless') as HTMLButtonElement;
      const cardBtnText = cardBtn?.textContent;
      cardBtn?.click();
      await new Promise(r => setTimeout(r, 10));
      return { menuButtons, afterMenuClick, cardBtnText, savedSwitch, decisions, cardCountAfter: document.querySelectorAll('.work-switch-card').length };
    });

    assert.deepEqual(result.menuButtons, [{ mode: 'seamless', checked: 'false' }, { mode: 'ask', checked: 'true' }]);
    assert.deepEqual(result.afterMenuClick, [{ mode: 'seamless', checked: 'true' }, { mode: 'ask', checked: 'false' }]);
    assert.equal(result.cardBtnText, '改用无感切换');
    assert.deepEqual(result.savedSwitch, ['seamless', 'seamless']);
    assert.deepEqual(result.decisions, [{ approvalId: 'approval-1', outcome: 'rejected' }]);
    assert.equal(result.cardCountAfter, 0);
  } finally {
    await browser.close();
  }
});
