import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import {
  shadowForgottenSurface,
  repairMemoryErasureArtifact,
} from '../src/runtime/dsh-adapter/memory-erasure.mjs';

test('shadowForgottenSurface never shadows system/message even when it uses surfaceOp replace', () => {
  const appended: Array<{ type: string; data: any; meta?: any }> = [];
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'system/message', surfaceOp: 'append', data: { message: { role: 'system', content: 'sys1' } } },
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'weftmate-personal-memory' }, content: [{ type: 'text', text: 'remembered' }] } },
    { seq: 3, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
    { seq: 4, type: 'system/message', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, data: { message: { role: 'system', content: 'sys2' } } },
    { seq: 5, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'weftmate-personal-memory' }, content: [{ type: 'text', text: 'remembered2' }] } },
    { seq: 6, type: 'turn/end', data: { turn: 1 } },
  ];
  const session = {
    events,
    surface: { nodes: [4, 2, 3, 5] },
    append(type: string, data: any, meta?: any) {
      appended.push({ type, data, meta });
    },
  };
  const shadowed = shadowForgottenSurface(session, [], (payload: any) => payload, [], []);
  assert.ok(!shadowed.includes(4), 'system/message seq 4 must never be shadowed');
  assert.deepEqual(shadowed, [2, 5]);
  assert.equal(appended.filter((e) => e.type === 'compaction/prune').length, 2);
  for (const row of appended) {
    if (row.type === 'compaction/prune') {
      assert.ok(!row.data.shadowedSeqs.includes(4));
    }
  }
});

test('repairMemoryErasureArtifact repairs orphaned compaction/prune shadowing system/message so JsonlSessionPersistence.open succeeds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-repair-syshead-'));
  const { Context } = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/cordis/lib/index.js');
  const mod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js');
  const ctx = new Context();
  const fiber = ctx.plugin(mod.default || mod, { root });
  try {
    await new Promise((r) => setTimeout(r, 150));
    const { SESSION_FORMAT_VERSION } = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session/lib/index.js');
    const persistence = ctx.get('sessionPersistence');
    const sessionId = 'session-repair-test-1';
    const cwd = join(root, 'work');
    mkdirSync(cwd, { recursive: true });
    const header = { type: 'session', version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: Date.now(), cwd, agentPreset: 'personal-remote', isSeeded: false, delegationDepth: 0 };
    const loc = persistence.locate(header);
    mkdirSync(join(loc.path, '..'), { recursive: true });
    const rows = [
      header,
      { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
      { type: 'system/message', seq: 2, time: 1002, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'sys-1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys1' }] } } },
      { type: 'step/end', seq: 3, time: 1003, data: { turn: 1, step: 1 } },
      { type: 'step/start', seq: 4, time: 1004, data: { turn: 1, step: 2 } },
      { type: 'system/message', seq: 5, time: 1005, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [2], data: { turn: 1, step: 2, message: { id: 'sys-2', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys2' }] } } },
      { type: 'step/end', seq: 6, time: 1006, data: { turn: 1, step: 2 } },
      { type: 'turn/end', seq: 7, time: 1007, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'compaction/prune', seq: 8, time: 1008, data: { shadowedRange: { start: 5, end: 5 }, shadowedSeqs: [5], shadowedTokenCount: 0 } },
    ];
    const headerLine = JSON.stringify(rows[0]) + '\n';
    const bodyLines = rows.slice(1).map((r) => JSON.stringify(r)).join('\n') + '\n';
    const bytes = loc.path.endsWith('.zstd')
      ? Buffer.concat([zstdCompressSync(Buffer.from(headerLine)), zstdCompressSync(Buffer.from(bodyLines))])
      : Buffer.from(headerLine + bodyLines);
    writeFileSync(loc.path, bytes);

    // Before repair, DSH rejects opening the corrupted log.
    await assert.rejects(() => persistence.open(sessionId, 'read'), /compaction cannot shadow the protected system head/);

    const repaired = await repairMemoryErasureArtifact(persistence, sessionId);
    assert.equal(repaired.repaired, 1);

    // After repair, DSH opens and reads the log cleanly without corruption errors.
    const handle = await persistence.open(sessionId, 'write');
    try {
      const read = await handle.read(0);
      assert.equal(read.events.length, 9);
      assert.equal(read.events[8].type, 'plugin:weftmate/memory-erasure-repaired');
      assert.equal(read.events[8].ignorable, true);
    } finally {
      await handle.close();
    }
  } finally {
    await fiber.dispose();
    await ctx.fiber.dispose?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test('nativeSessionLifecycle cleanupMemory persists shadowed events without seq mismatch on JsonlSessionPersistence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-lifecycle-cleanup-'));
  const { registerHooks } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const vendorBase = join(process.cwd(), 'vendor', 'dsh-runtime', 'node_modules');
  const hooks = registerHooks({
    resolve(specifier: string, context: any, next: any) {
      if (['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-token-meter'].includes(specifier)) {
        const pkg = specifier.slice('@deepseek-ai/'.length);
        return { url: pathToFileURL(join(vendorBase, '@deepseek-ai', pkg, 'lib', 'index.js')).href, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  let f1: any, f2: any, ctx: any;
  try {
    const { Context } = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/cordis/lib/index.js');
    const persistMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js');
    const sessionMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session/lib/index.js');
    const { nativeSessionLifecycle } = await import('../src/runtime/dsh-adapter/session-lifecycle.mjs');

    ctx = new Context();
    f1 = ctx.plugin(persistMod.default || persistMod, { root });
    f2 = ctx.plugin(sessionMod.SessionStore || sessionMod.default || sessionMod);
    await new Promise((r) => setTimeout(r, 150));
    const persistence = ctx.get('sessionPersistence');
    const lifecycle = nativeSessionLifecycle(ctx);
    const cwd = join(root, 'work');
    mkdirSync(cwd, { recursive: true });

    for (const [sessionId, withEndSeed] of [['session-no-end-seed', false], ['session-with-end-seed', true]] as const) {
      const header = { type: 'session', version: sessionMod.SESSION_FORMAT_VERSION, id: sessionId, createdAt: Date.now(), cwd, agentPreset: 'personal-remote', isSeeded: false, delegationDepth: 0 };
      const loc = persistence.locate(header);
      mkdirSync(join(loc.path, '..'), { recursive: true });
      const rows: any[] = [
        header,
        { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
        { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
        { type: 'system/message', seq: 2, time: 1002, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'sys-1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys1' }] } } },
        { type: 'user/message', seq: 3, time: 1003, surfaceOp: 'append', data: { id: 'mem-1', role: 'user', source: { kind: 'weftmate-personal-memory' }, content: [{ type: 'text', text: 'secret memory' }] } },
        { type: 'user/message', seq: 4, time: 1004, surfaceOp: 'append', data: { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
        { type: 'step/end', seq: 5, time: 1005, data: { turn: 1, step: 1 } },
        { type: 'turn/end', seq: 6, time: 1006, data: { turn: 1, reason: { kind: 'completed' } } },
      ];
      if (withEndSeed) {
        rows.push({ type: 'session/end-seed', seq: 7, time: 1007, data: {} });
      }
      const headerLine = JSON.stringify(rows[0]) + '\n';
      const bodyLines = rows.slice(1).map((r) => JSON.stringify(r)).join('\n') + '\n';
      const bytes = loc.path.endsWith('.zstd')
        ? Buffer.concat([zstdCompressSync(Buffer.from(headerLine)), zstdCompressSync(Buffer.from(bodyLines))])
        : Buffer.from(headerLine + bodyLines);
      writeFileSync(loc.path, bytes);

      const res = await lifecycle.cleanupMemory(sessionId, { sourceTexts: ['secret memory'], deleteConversationSnippets: false });
      assert.equal(res.changed, true);
      assert.ok(res.forgottenSeqs.includes(3));

      // Reopen via real JsonlSessionPersistence to confirm contiguous seqs and valid surface.
      const h = await persistence.open(sessionId, 'read');
      try {
        const read = await h.read(0);
        assert.ok(read.events.some((e: any) => e.type === 'compaction/prune'));
        assert.ok(read.events.some((e: any) => e.data?.source?.kind === 'weftmate-memory-erasure'));
      } finally {
        await h.close();
      }
    }
  } finally {
    hooks.deregister();
    await f2?.dispose();
    await f1?.dispose();
    await ctx?.fiber?.dispose?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test('repriceMemoryTokenClaims decodes v4 RLE [start, end] pairs in sourceEventSeqs', async () => {
  const { repriceMemoryTokenClaims } = await import('../src/runtime/dsh-adapter/memory-erasure.mjs');
  const sessionMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session/lib/index.js');
  const rows = [
    { type: 'session', version: 4, id: 'session-rle-1' },
    { type: 'system/message', seq: 0, time: 1000, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'sys-1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } } },
    { type: 'user/message', seq: 1, time: 1001, surfaceOp: 'append', data: { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'msg1' }] } },
    { type: 'user/message', seq: 2, time: 1002, surfaceOp: 'append', data: { id: 'u-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'msg2' }] } },
    { type: 'user/message', seq: 3, time: 1003, surfaceOp: 'append', data: { id: 'u-3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'msg3' }] } },
    { type: 'compaction/prune', seq: 4, time: 1004, data: { shadowedRange: { start: 1, end: 3 }, shadowedSeqs: [1, 2, 3], shadowedTokenCount: 0 } },
    { type: 'user/message', seq: 5, time: 1005, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 }, sourceEventSeqs: [[1, 3]], data: { id: 'e-1', role: 'user', source: { kind: 'weftmate-memory-erasure' }, content: [{ type: 'text', text: '[已遗忘的上下文]' }] } },
  ];
  const repaired = repriceMemoryTokenClaims(rows, {
    ...sessionMod,
    estimateMessage: () => 42,
  });
  assert.equal(repaired, 1);
  assert.equal((rows[5] as any).data.shadowedTokenCount, 126);
  // Original on-disk RLE encoding must remain intact on the row.
  assert.deepEqual((rows[6] as any).sourceEventSeqs, [[1, 3]]);
});

test('cleanupMemory rebuilds SessionProjectionCache so session title and projections are preserved', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-projcache-rebuild-'));
  const { registerHooks } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const vendorBase = join(process.cwd(), 'vendor', 'dsh-runtime', 'node_modules');
  const hooks = registerHooks({
    resolve(specifier: string, context: any, next: any) {
      if (['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-token-meter'].includes(specifier)) {
        const pkg = specifier.slice('@deepseek-ai/'.length);
        return { url: pathToFileURL(join(vendorBase, '@deepseek-ai', pkg, 'lib', 'index.js')).href, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  let ctx: any;
  try {
    const { Context } = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/cordis/lib/index.js');
    const persistMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js');
    const sessionMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session/lib/index.js');
    const projMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session-projection/lib/index.js');
    const projCacheMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session-projection-cache/lib/index.js');
    const baseStorageMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-storage/lib/index.js');
    const storageMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-storage-json/lib/index.js');
    const domainMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-storage-domain/lib/index.js');
    const titleMod = await import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session-title/lib/index.js');
    const { nativeSessionLifecycle } = await import('../src/runtime/dsh-adapter/session-lifecycle.mjs');

    ctx = new Context();
    ctx.plugin((baseStorageMod as any).default || Object.values(baseStorageMod).find((v) => typeof v === 'function'));
    ctx.plugin(storageMod as any, { root: join(root, 'storages') });
    ctx.plugin(domainMod as any, { backend: 'json' });
    ctx.plugin(persistMod.default || persistMod, { root: join(root, 'sessions') });
    ctx.plugin(sessionMod.SessionStore || sessionMod.default || sessionMod);
    ctx.plugin(projMod.default || projMod);
    ctx.plugin(projCacheMod.default || projCacheMod, { writeEveryEvents: 10, writeIntervalMs: 5000 });
    await new Promise((r) => setTimeout(r, 300));
    ctx.get('sessionProjections').register(titleMod.titleProjectionDefinition);

    const persistence = ctx.get('sessionPersistence');
    const cache = ctx.get('sessionProjectionCache');
    const lifecycle = nativeSessionLifecycle(ctx);
    const cwd = join(root, 'work');
    mkdirSync(cwd, { recursive: true });
    const sessionId = 'session-projcache-title-keep';
    const header = { type: 'session', version: sessionMod.SESSION_FORMAT_VERSION, id: sessionId, createdAt: Date.now(), cwd, agentPreset: 'personal-remote', isSeeded: false, delegationDepth: 0 };
    const loc = persistence.locate(header);
    mkdirSync(join(loc.path, '..'), { recursive: true });
    const rows = [
      header,
      { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
      { type: 'system/message', seq: 2, time: 1002, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'sys-1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys1' }] } } },
      { type: 'user/message', seq: 3, time: 1003, surfaceOp: 'append', data: { id: 'mem-1', role: 'user', source: { kind: 'weftmate-personal-memory' }, content: [{ type: 'text', text: 'secret memory' }] } },
      { type: 'user/message', seq: 4, time: 1004, surfaceOp: 'append', data: { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
      { type: 'session/title', seq: 5, time: 1005, data: { title: '保留的原标题', messageSeqs: [], source: { kind: 'user' } } },
      { type: 'step/end', seq: 6, time: 1006, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 7, time: 1007, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const headerLine = JSON.stringify(rows[0]) + '\n';
    const bodyLines = rows.slice(1).map((r) => JSON.stringify(r)).join('\n') + '\n';
    writeFileSync(loc.path, loc.path.endsWith('.zstd')
      ? Buffer.concat([zstdCompressSync(Buffer.from(headerLine)), zstdCompressSync(Buffer.from(bodyLines))])
      : Buffer.from(headerLine + bodyLines));

    const res = await lifecycle.cleanupMemory(sessionId, { sourceTexts: ['secret memory'], deleteConversationSnippets: false });
    assert.equal(res.changed, true);

    const h = await persistence.open(sessionId, 'read');
    try {
      const snap = cache.cachedSnapshot(h.header);
      assert.equal(snap?.values?.title, '保留的原标题');
    } finally {
      await h.close();
    }
  } finally {
    hooks.deregister();
    await ctx?.fiber?.dispose?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test('shouldIngestBoundary strips bounded reference-file excerpts before checking signals', async () => {
  const { shouldIngestBoundary, stripReferenceFileExcerpts } = await import('../src/personal-memory/quality-filter.mjs');
  const raw = '继续\n\n[The following delimited material is a bounded user-provided reference-file excerpt.]\n[BEGIN REFERENCE FILE 1 {"name":"session.v4.jsonl"}]\n{"text":"我喜欢吃苹果"}\n[END REFERENCE FILE 1]';
  assert.equal(stripReferenceFileExcerpts(raw), '继续');
  const decision = shouldIngestBoundary({ source_messages: [{ role: 'user', content: raw }] });
  assert.equal(decision.accept, false);
  assert.equal(decision.reason, 'pure_noise');
});
