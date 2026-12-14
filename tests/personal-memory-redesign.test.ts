import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import {
  assessMemoryQuality,
  cleanExtractedCognitionText,
  enhanceMemoryFormationRequest,
  isExplicitRememberRequest,
  sanitizeConsolidateCompletionBody,
  shouldIngestBoundary,
} from '../src/personal-memory/quality-filter.mjs';
import { createCuratedMemoryStore } from '../src/personal-memory/curated.mjs';
import { createPersonalMemoryManager } from '../src/personal-memory/index.mjs';
import { handlePersonalMemoryHttp } from '../src/personal-memory/http.mjs';
import { createMemoryIngestion } from '../src/personal-access/memory-ingestion.mjs';
import { handlePersonalMemoryTool } from '../src/personal-access/memory-runtime.mjs';
import { toolNeedsComputer } from '../src/plugins/personal-work-mode.mjs';

const OWNER_A = 'owner-11111111-1111-4111-8111-111111111111';

test('quality-filter blocks filler noise & one-off commands while preserving personal facts and explicit remember requests', () => {
  assert.equal(isExplicitRememberRequest('记住我喜欢喝美式'), true);
  assert.equal(isExplicitRememberRequest('今天天气怎么样'), false);

  for (const noise of ['还不知道', '好的', '继续', '1', 'ok', '问', '再造一个', '那就设置一个每日或者定时的', '帮我查一下这个文件报错']) {
    const verdict = shouldIngestBoundary({ source_messages: [{ role: 'user', content: noise }] });
    assert.equal(verdict.accept, false, `expected noise to be rejected: ${noise}`);
  }

  for (const signal of ['记住我喜欢喝冰美式', '你叫我亲爱的宝贝吧啊哈哈哈', '我平时主要用 Windows 做开发', '合成原话']) {
    const verdict = shouldIngestBoundary({ source_messages: [{ role: 'user', content: signal }] });
    assert.equal(verdict.accept, true, `expected signal to be accepted: ${signal}`);
  }

  assert.equal(assessMemoryQuality({ text: '用户还不知道' }).suspect, true);
  assert.equal(assessMemoryQuality({ text: '用户还不知道' }).suggestedText, null);
  assert.equal(assessMemoryQuality({ text: '用户那就设置一个每日或者定时的' }).suspect, true);
  const nickVerdict = assessMemoryQuality({ text: '用户你叫我亲爱的宝贝吧啊哈哈哈' });
  assert.equal(nickVerdict.suspect, true);
  assert.equal(nickVerdict.suggestedText, '希望助手称呼自己为「亲爱的宝贝」');
  assert.equal(assessMemoryQuality({ text: '偏好简洁直观的中文回答，先给结论再展开细节' }).suspect, false);

  assert.equal(cleanExtractedCognitionText('用户还不知道'), null);
  assert.equal(cleanExtractedCognitionText('用户你叫我亲爱的宝贝吧啊哈哈哈'), '希望助手称呼自己为「亲爱的宝贝」');
});

test('quality-filter tightens MemoWeft consolidate prompt and sanitizes consolidate completion JSON', () => {
  const normal = enhanceMemoryFormationRequest({
    messages: [{ role: 'system', content: 'You are a helpful coding assistant.' }, { role: 'user', content: 'hi' }],
  });
  assert.equal(normal.isConsolidate, false);

  const consolidate = enhanceMemoryFormationRequest({
    messages: [{ role: 'system', content: '你在维护对用户的认知画像，请输出 JSON。' }, { role: 'user', content: '测试' }],
  });
  assert.equal(consolidate.isConsolidate, true);
  assert.match(consolidate.payload.messages[0].content, /额外质量底线/);

  const rawCompletion = JSON.stringify({
    choices: [{
      message: {
        role: 'assistant',
        content: JSON.stringify({
          new: [
            { content: '用户还不知道', category: 'fact' },
            { content: '用户那就设置一个每日或者定时的', category: 'fact' },
            { content: '用户你叫我亲爱的宝贝吧啊哈哈哈', category: 'preference' },
            { content: '喜欢在晚上专注写代码', category: 'habit' },
          ],
          updates: [],
        }),
      },
    }],
  });
  const sanitized = JSON.parse(sanitizeConsolidateCompletionBody(rawCompletion));
  const parsed = JSON.parse(sanitized.choices[0].message.content);
  assert.deepEqual(parsed.new.map((row: any) => row.content), [
    '希望助手称呼自己为「亲爱的宝贝」',
    '喜欢在晚上专注写代码',
  ]);
});

test('curated store, HTTP endpoints, smart clean, portrait, and batch delete work cohesively', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memory-redesign-http-'));
  try {
    const curated = createCuratedMemoryStore({ root });
    let worldItems: any[] = [
      { item_id: 'c-1', object_kind: 'cognition', current_state: 'current', value: { content: '用户还不知道' }, created_at: '2026-12-11T12:08:00.000Z', updated_at: '2026-12-11T12:08:00.000Z', lifecycle: { invalid_at: null, archived_at: null, muted_at: null }, provenance: [] },
      { item_id: 'c-2', object_kind: 'cognition', current_state: 'current', value: { content: '用户你叫我亲爱的宝贝吧啊哈哈哈' }, created_at: '2026-12-11T16:10:00.000Z', updated_at: '2026-12-11T16:10:00.000Z', lifecycle: { invalid_at: null, archived_at: null, muted_at: null }, provenance: [] },
      { item_id: 'c-3', object_kind: 'cognition', current_state: 'current', value: { content: '偏好直接先给结论' }, created_at: '2026-12-12T08:00:00.000Z', updated_at: '2026-12-12T08:00:00.000Z', lifecycle: { invalid_at: null, archived_at: null, muted_at: null }, provenance: [] },
    ];
    let worldRevision = 5;
    const manager: any = {
      curated,
      status: async () => ({ state: 'ready', worldRevision, capabilities: { list: true, source: true, correct: true, mute: true, deleteEvidence: true, deleteWorldItem: true } }),
      query: async (_owner: string, method: string, params: any) => {
        if (method === 'query_world' && params.operation === 'list') {
          return { world_revision: worldRevision, items: worldItems.filter(i => i.object_kind === params.object_kind) };
        }
        if (method === 'query_world' && params.operation === 'get') {
          const found = worldItems.find(i => i.object_kind === params.object_kind && i.item_id === params.item_id);
          if (!found) throw Object.assign(new Error('not found'), { code: 'world_item_not_found' });
          return { world_revision: worldRevision, item: found };
        }
        if (method === 'preview_forget') {
          const found = worldItems.find(i => i.object_kind === params.target_kind && i.item_id === params.target_id);
          if (!found) throw Object.assign(new Error('not found'), { code: 'world_item_not_found' });
          return { world_revision: worldRevision, item_count: 1, evidence_count: 0, evidence_ids: [], items: [{ object_kind: found.object_kind, item_id: found.item_id, name: found.value.content, item_type: 'cognition' }] };
        }
        throw new Error(`unexpected ${method}`);
      },
      submitCommand: async (_owner: string, proposal: any) => {
        if (proposal.operation === 'delete_world_item') {
          worldItems = worldItems.filter(i => !(i.object_kind === proposal.targetKind && i.item_id === proposal.targetId));
          worldRevision++;
          await curated.removeAnnotation(OWNER_A, proposal.targetKind, proposal.targetId);
          return { receipt: { command_id: `cmd-${proposal.requestId}`, result_state: 'applied', after_revision: worldRevision } };
        }
        throw new Error(`unexpected ${proposal.operation}`);
      },
      smartCleanScan: async (ownerId: string) => {
        const store = await curated.read(ownerId);
        const candidates = [];
        for (const raw of worldItems) {
          const view = curated.applyOverlayToAutoItem({
            id: raw.item_id, kind: raw.object_kind, text: raw.value.content,
            currentState: 'current', updatedAt: raw.updated_at, lifecycle: { invalidAt: null, archivedAt: null, mutedAt: null },
          }, store);
          if (view.pinned) continue;
          const v = assessMemoryQuality(view);
          if (v.suspect) candidates.push({ kind: view.kind, id: view.id, text: view.text, reason: v.reason, suggestedText: v.suggestedText, updatedAt: view.updatedAt });
        }
        return { candidates, scannedCount: worldItems.length };
      },
      generatePortrait: async (ownerId: string) => {
        const store = await curated.read(ownerId);
        if (store.portrait?.manual) return store.portrait;
        return curated.savePortrait(ownerId, { bullets: ['偏好直接先给结论'], manual: false });
      },
    };
    const call = (method: string, path: string, body?: object) => {
      const url = new URL(`http://localhost${path}`);
      return handlePersonalMemoryHttp({
        manager, ownerId: OWNER_A, request: { method }, pathname: url.pathname, url,
        readJson: async () => body ?? {}, beforeSubmit: undefined,
      } as any);
    };

    // 1. Add manual pinned memory with tags.
    const added = await call('POST', '/personal/v1/memory/manual', { text: '每天早上 8:20 提醒吃药', tags: ['生活', '#健康'], pinned: true });
    assert.equal(added.status, 201);
    assert.equal(added.body.item.kind, 'manual');
    assert.equal(added.body.item.pinned, true);
    assert.deepEqual(added.body.item.tags, ['生活', '健康']);

    // 2. List all -> manual pinned item comes first; counts & allTags populated.
    const listAll = await call('GET', '/personal/v1/memory/items?kind=all');
    assert.equal(listAll.status, 200);
    assert.equal(listAll.body.items[0].id, added.body.item.id);
    assert.equal(listAll.body.pinnedCount, 1);
    assert.equal(listAll.body.manualCount, 1);
    assert.equal(listAll.body.allTags.length, 2);

    // 3. Patch auto item (polish + pin + tag).
    const patched = await call('PATCH', '/personal/v1/memory/items/cognition/c-2', {
      text: '希望助手称呼自己为「亲爱的宝贝」', pinned: true, tags: ['称呼'],
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.item.text, '希望助手称呼自己为「亲爱的宝贝」');
    assert.equal(patched.body.item.pinned, true);
    assert.deepEqual(patched.body.item.tags, ['称呼']);

    // 4. Filter by pinned and by tag.
    const pinnedOnly = await call('GET', '/personal/v1/memory/items?kind=all&filter=pinned');
    assert.equal(pinnedOnly.body.items.length, 2);
    const byTag = await call('GET', '/personal/v1/memory/items?kind=all&tag=%E7%A7%B0%E5%91%BC');
    assert.deepEqual(byTag.body.items.map((i: any) => i.id), ['c-2']);

    // 5. Smart Clean flags c-1 ("用户还不知道") and skips pinned c-2.
    const clean = await call('POST', '/personal/v1/memory/smart-clean', {});
    assert.equal(clean.status, 200);
    assert.deepEqual(clean.body.candidates.map((c: any) => c.id), ['c-1']);

    // 6. Batch delete removes c-1 and manual item in one call.
    const batch = await call('POST', '/personal/v1/memory/batch-delete', {
      items: [{ kind: 'cognition', id: 'c-1' }, { kind: 'manual', id: added.body.item.id }],
    });
    assert.equal(batch.status, 200);
    assert.equal(batch.body.deleted.length, 2);
    assert.equal(batch.body.failed.length, 0);

    // 7. Portrait save & read.
    const savedPortrait = await call('POST', '/personal/v1/memory/portrait', { action: 'save', bullets: ['喜欢简洁直接的沟通', '希望被称呼为宝贝'] });
    assert.equal(savedPortrait.status, 200);
    assert.equal(savedPortrait.body.portrait.manual, true);
    assert.equal(savedPortrait.body.portrait.bullets.length, 2);
    const readPortrait = await call('GET', '/personal/v1/memory/portrait');
    assert.deepEqual(readPortrait.body.portrait.bullets, ['喜欢简洁直接的沟通', '希望被称呼为宝贝']);

    // 8. Drawer DELETE with confirmedPreview: true succeeds even if LLM checkForgetCompletion returns withheld,
    // while legacy DELETE without confirmedPreview still enforces checkForgetCompletion.
    let completionChecks = 0;
    manager.checkForgetCompletion = async () => {
      completionChecks++;
      return { state: 'withheld', worldRevision };
    };
    const legacyBlocked = await call('DELETE', '/personal/v1/memory/items/cognition/c-3', {
      requestId: 'req-legacy-del', expectedWorldRevision: worldRevision,
    });
    assert.equal(legacyBlocked.status, 409);
    assert.equal(legacyBlocked.body.error.code, 'MEMORY_FORGET_INCOMPLETE');
    assert.equal(completionChecks, 1);

    const confirmedDel = await call('DELETE', '/personal/v1/memory/items/cognition/c-3', {
      requestId: 'req-confirmed-del', expectedWorldRevision: worldRevision, confirmedPreview: true,
    });
    assert.equal(confirmedDel.status, 200);
    assert.equal(confirmedDel.body.receipt.state, 'applied');
    assert.equal(completionChecks, 1, 'confirmedPreview skips flaky LLM completion gate');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recall unconditionally injects pinned core memories, applies edits, and hides muted auto memories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memory-redesign-recall-'));
  try {
    const fakeRpc = () => {
      const rpc: any = {
        child: {},
        async close() { rpc.child = null; },
        async request(method: string) {
          if (method === 'capabilities') {
            return {
              protocol: 'memoweft.dsh_rpc', protocol_version: 2, schema_version: 1,
              methods: ['initialize', 'capabilities', 'health', 'shutdown', 'ingest_boundary',
                'preview_recall', 'preview_recall_batch', 'query_interactions', 'query_world', 'query_evidence',
                'query_provenance', 'submit_command', 'query_command_receipt', 'retry_delete_storage_cleanup'],
            };
          }
          if (method === 'initialize') {
            return {
              runtime: { subject_id: OWNER_A, db_path: join(root, 'accounts', OWNER_A, 'memory-home', 'memoweft', 'memoweft.sqlite3') },
              capabilities: { subject_id: OWNER_A, methods: ['preview_recall_batch'], services: { command: { operations: ['correct_world_item', 'mute_world_item', 'delete_world_item'] } } },
            };
          }
          if (method === 'health') return { runtime: { subject_id: OWNER_A, route_ready: true } };
          if (method === 'preview_recall_batch') {
            return {
              snapshots: [{
                world_revision: 4,
                preview: {
                  rendered_recall: '记忆：旧的未润色内容\n记忆：已停用的内容',
                  selected_item_ids: [['cognition', 'c-edited'], ['cognition', 'c-muted']],
                },
              }],
            };
          }
          if (method === 'query_interactions') return { rendered_context: '' };
          return {};
        },
      };
      return rpc;
    };
    const manager = createPersonalMemoryManager({
      root,
      enabled: true,
      python: process.execPath,
      pythonPath: root,
      baseUrl: 'http://127.0.0.1:18080/v1',
      model: '@current',
      credential: () => 'synthetic-key',
      rpcFactory: fakeRpc,
    });
    try {
      await manager.curated.addManual(OWNER_A, { text: '永远用中文先给结论', pinned: true, tags: ['规则'] });
      await manager.curated.annotateAuto(OWNER_A, 'cognition', 'c-edited', { editedText: '润色后的新理解' });
      await manager.curated.annotateAuto(OWNER_A, 'cognition', 'c-muted', { muted: true });
      const recalled = await manager.recall(OWNER_A, { query: '今天帮我写个方案', sessionId: 'session-1', modelTier: 'local' });
      assert.equal(recalled.state, 'ready');
      assert.match(recalled.contextText, /核心记忆（用户置顶，每次对话必须遵守）/);
      assert.match(recalled.contextText, /永远用中文先给结论/);
      assert.match(recalled.contextText, /润色后的新理解/);
      assert.doesNotMatch(recalled.contextText, /已停用的内容/);
    } finally {
      await manager.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('memory ingestion drops pure noise turns without wasting MemoWeft jobs', async () => {
  const ingested: string[] = [];
  let account: any = { sessions: { s1: { origin: 'personal-remote' } }, memoryDeliveredTurns: {} };
  const ingestion = createMemoryIngestion({
    closing: false,
    timestamp: () => Date.now(),
    get rootState() { return { accounts: { owner: account } }; },
    accountState: () => account,
    serial: (fn: any) => fn(),
    mutate: async (_id: string, fn: any) => { const next = structuredClone(account); await fn(next); account = next; },
    memoryManager: {
      enabled: true,
      ingest: async (_owner: string, boundary: any) => { ingested.push(boundary.event_id); return { state: 'accepted' }; },
    },
    backend: {},
  });
  const noiseRes = await ingestion.capture('owner', 's1', 1, {
    event_id: 'ev-noise',
    source_messages: [{ role: 'user', content: '还不知道' }],
  });
  assert.equal(noiseRes.state, 'discarded');
  assert.equal(noiseRes.reasonCode, 'MEMORY_NOISE_FILTERED');

  const cmdRes = await ingestion.capture('owner', 's1', 2, {
    event_id: 'ev-cmd',
    source_messages: [{ role: 'user', content: '那就设置一个每日或者定时的' }],
  });
  assert.equal(cmdRes.state, 'discarded');

  const keepRes = await ingestion.capture('owner', 's1', 3, {
    event_id: 'ev-keep',
    source_messages: [{ role: 'user', content: '记住我喜欢喝美式咖啡' }],
  });
  assert.equal(keepRes.state, 'accepted');
  assert.deepEqual(ingested, ['ev-keep']);
});

test('in-chat explicit remember pill appears only on explicit remember turns and stays quiet otherwise', async () => {
  const context: any = { WeftUiComponents: { factories: {} }, WeftIcons: { create: (name: string) => ({ tag: 'svg', name }) } };
  runInNewContext(await readFile(new URL('../src/personal-access-ui/components/messages.js', import.meta.url), 'utf8'), context);
  const makeNode = (tag = 'div', className = '', textContent = '') => {
    const children: any[] = [];
    return {
      tag, className, textContent, children,
      setAttribute() {},
      addEventListener() {},
      append(...nodes: any[]) { children.push(...nodes); },
      before(node: any) { children.unshift(node); },
      remove() {},
      querySelector(sel: string) {
        const cls = sel.replace(/^\./, '');
        return children.find(c => String(c.className ?? '').split(/\s+/).includes(cls)) ?? null;
      },
    };
  };
  const historyEvents = new Map<number, any>([
    [1, { seq: 1, type: 'user.message', data: { text: '今天天气怎么样' }, sourceRef: { sessionId: 's1', seq: 1 } }],
    [2, { seq: 2, type: 'assistant.message', data: { text: '今天晴天' }, sourceRef: { sessionId: 's1', seq: 2 } }],
    [3, { seq: 3, type: 'user.message', data: { text: '记住我喜欢喝冰美式' }, sourceRef: { sessionId: 's1', seq: 3 } }],
    [4, { seq: 4, type: 'assistant.message', data: { text: '我记下了，稍后整理进记忆。' }, sourceRef: { sessionId: 's1', seq: 4 } }],
  ]);
  const core: any = {
    state: {
      selectedSessionId: 's1',
      sessions: [{ sessionId: 's1', temporary: false, memoryMode: 'on' }],
      historyEvents,
    },
    memory: { status: { state: 'ready' } },
    openMemory() {},
  };
  const ui: any = { element: makeNode };
  const messages = context.WeftUiComponents.factories.messages(core, ui);

  const quietRow = makeNode('li', 'message assistant');
  messages.appendReplyMemory(quietRow, historyEvents.get(2));
  assert.equal(quietRow.querySelector('.memory-remembered-pill'), null, 'ordinary turn must stay 100% quiet');

  const explicitRow = makeNode('li', 'message assistant');
  messages.appendReplyMemory(explicitRow, historyEvents.get(4));
  assert.ok(explicitRow.querySelector('.memory-remembered-pill'), 'explicit remember turn shows subtle pill');

  core.state.sessions[0].temporary = true;
  const tempRow = makeNode('li', 'message assistant');
  messages.appendReplyMemory(tempRow, historyEvents.get(4));
  assert.equal(tempRow.querySelector('.memory-remembered-pill'), null, 'temporary chat never shows remember pill');
});

test('memory_remember saves durably, deduplicates, matches natural Chinese queries across windows, and supports manual update/forget', async () => {
  assert.equal(toolNeedsComputer('memory_remember'), false, 'memory_remember must stay in chat mode without work-switch prompt');

  const batchPrompt = enhanceMemoryFormationRequest({
    messages: [{ role: 'system', content: '你是 MemoWeft 2.0 的批量解释器。{"schema_version":8,"result":"out_of_scope"}' }, { role: 'user', content: '设备链' }],
  });
  assert.equal(batchPrompt.isConsolidate, false);
  assert.match(batchPrompt.payload.messages[0].content, /设备与环境信息规则/);

  const root = mkdtempSync(join(tmpdir(), 'memory-remember-tool-'));
  try {
    const fakeRpc = () => {
      const rpc: any = {
        child: {},
        async close() { rpc.child = null; },
        async request(method: string) {
          if (method === 'capabilities') {
            return {
              protocol: 'memoweft.dsh_rpc', protocol_version: 2, schema_version: 1,
              methods: ['initialize', 'capabilities', 'health', 'shutdown', 'ingest_boundary',
                'preview_recall', 'preview_recall_batch', 'query_interactions', 'query_world', 'query_evidence',
                'query_provenance', 'submit_command', 'query_command_receipt', 'retry_delete_storage_cleanup'],
            };
          }
          if (method === 'initialize') {
            return {
              runtime: { subject_id: OWNER_A, db_path: join(root, 'accounts', OWNER_A, 'memory-home', 'memoweft', 'memoweft.sqlite3') },
              capabilities: { subject_id: OWNER_A, methods: ['preview_recall_batch'], services: { command: { operations: ['correct_world_item', 'mute_world_item', 'delete_world_item'] } } },
            };
          }
          if (method === 'health') return { runtime: { subject_id: OWNER_A, route_ready: true } };
          if (method === 'preview_recall_batch') {
            return { snapshots: [{ world_revision: 1, preview: { rendered_recall: '', selected_item_ids: [] } }] };
          }
          if (method === 'query_interactions') return { rendered_context: '' };
          return {};
        },
      };
      return rpc;
    };
    const manager = createPersonalMemoryManager({
      root,
      enabled: true,
      python: process.execPath,
      pythonPath: root,
      baseUrl: 'http://127.0.0.1:18080/v1',
      model: '@current',
      credential: () => 'synthetic-key',
      rpcFactory: fakeRpc,
    });

    // Respects ingest=false (temporary chats).
    const withheld = await handlePersonalMemoryTool(manager, OWNER_A, {
      name: 'memory_remember',
      arguments: { text: '临时测试记忆' },
    }, { sessionId: 's-temp', memoryPolicy: { ingest: false, recall: false } });
    assert.equal(withheld.state, 'withheld');
    assert.equal(withheld.reasonCode, 'INGEST_DISABLED');

    // Saves 7+ unpinned manual memories so matching is truly exercised (> 6 threshold).
    for (let i = 1; i <= 7; i++) {
      const saved = await handlePersonalMemoryTool(manager, OWNER_A, {
        name: 'memory_remember',
        arguments: { text: `普通测试条目 ${i}：日常备忘信息`, tags: ['测试'] },
      }, { sessionId: 's-1', memoryPolicy: { ingest: true, recall: true } });
      assert.equal(saved.state, 'applied');
    }
    const serverMem = await handlePersonalMemoryTool(manager, OWNER_A, {
      name: 'memory_remember',
      arguments: { text: '香港服务器：测试机 A，用于网站部署', tags: ['服务器', '运维'], pinned: false },
    }, { sessionId: 's-1', memoryPolicy: { ingest: true, recall: true } });
    assert.equal(serverMem.state, 'applied');
    const serverId = serverMem.item.id;

    // Duplicate save merges tags instead of creating a second copy.
    const dup = await handlePersonalMemoryTool(manager, OWNER_A, {
      name: 'memory_remember',
      arguments: { text: '香港服务器：测试机 A，用于网站部署', tags: ['常用'] },
    }, { sessionId: 's-1', memoryPolicy: { ingest: true, recall: true } });
    assert.equal(dup.item.id, serverId);
    assert.deepEqual(dup.item.tags, ['服务器', '运维', '常用']);

    // Query from a brand-new session with a natural space-less Chinese question!
    const queried = await handlePersonalMemoryTool(manager, OWNER_A, {
      name: 'memory_query',
      arguments: { query: '还记得我香港的服务器吗？' },
    }, { sessionId: 's-new-window', modelTier: 'local', memoryPolicy: { ingest: true, recall: true } });
    assert.equal(queried.state, 'ready');
    assert.ok(queried.items.some((item: any) => item.id === serverId && item.kind === 'manual'), 'natural Chinese query must match saved manual memory');
    assert.match(queried.contextText, /香港服务器：测试机 A/);

    // Update and forget manual memory through memory_correct / memory_forget.
    const updated = await handlePersonalMemoryTool(manager, OWNER_A, {
      name: 'memory_correct',
      arguments: { kind: 'manual', id: serverId, text: '香港服务器：测试机 B，已迁移' },
    }, { sessionId: 's-new-window', memoryPolicy: { ingest: true, recall: true } });
    assert.equal(updated.state, 'applied');
    assert.equal(updated.item.text, '香港服务器：测试机 B，已迁移');

    const forgotten = await handlePersonalMemoryTool(manager, OWNER_A, {
      name: 'memory_forget',
      arguments: { kind: 'manual', id: serverId },
    }, { sessionId: 's-new-window', memoryPolicy: { ingest: true, recall: true } });
    assert.equal(forgotten.state, 'applied');
    assert.equal(forgotten.deleted, true);
    const store = await manager.curated.read(OWNER_A);
    assert.equal(store.manualItems.some((item: any) => item.id === serverId), false);
    await manager.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('maskMemorySecrets masks passwords/keys while preserving ordinary text and device descriptions', async () => {
  const source = await readFile(join(process.cwd(), 'src', 'ui-core', 'memory.js'), 'utf8');
  const context: any = { WeftUiCore: { factories: {} } };
  runInNewContext(source, context);
  const core: any = { state: {}, memory: {} };
  const api = context.WeftUiCore.factories.memory(core, {}, {});

  const serverNote = [
    '手机：测试机 A（已 root）。',
    '1) 测试服1：203.0.113.10，root / DemoPass123+',
    '2) 测试服2：203.0.113.11 root AnotherSecret99',
    'WiFi密码：HomePass2026!',
    '链接：ssh://admin:InlinePw88@example.test',
  ].join('\n');
  const masked = api.maskMemorySecrets(serverNote);
  assert.equal(masked.masked, true);
  assert.match(masked.text, /测试机 A（已 root）/);
  assert.match(masked.text, /203\.0\.113\.10，root \/ \*\*\*\*\*\*\*\*/);
  assert.match(masked.text, /203\.0\.113\.11 root \*\*\*\*\*\*\*\*/);
  assert.match(masked.text, /WiFi密码：\*\*\*\*\*\*\*\*/);
  assert.match(masked.text, /ssh:\/\/admin:\*\*\*\*\*\*\*\*@example\.test/);
  assert.equal(masked.text.includes('DemoPass123+'), false);
  assert.equal(masked.text.includes('AnotherSecret99'), false);
  assert.equal(masked.text.includes('HomePass2026!'), false);
  assert.equal(masked.text.includes('InlinePw88'), false);

  const ordinary = '希望助手称呼自己为「宝贝」，电脑配置 Win11 / macOS 双系统，网址 www.example.test';
  const clean = api.maskMemorySecrets(ordinary);
  assert.equal(clean.masked, false);
  assert.equal(clean.text, ordinary);
});
