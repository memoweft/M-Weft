import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildMemoryLinks,
  computeCompanionStats,
  computeRetentionMetrics,
  deriveStarTitle,
  isSecretMemoryText,
  maskSecretText,
} from '../src/personal-memory/retention.mjs';
import { createCuratedMemoryStore, normalizePortraitBullets } from '../src/personal-memory/curated.mjs';
import { createMemoryCleanupQueue } from '../src/personal-memory/cleanup-queue.mjs';
import { createMemoryConsolidator, isInConsolidationWindow } from '../src/personal-memory/consolidator.mjs';
import { createConversationTimelineStore } from '../src/personal-memory/timeline-store.mjs';
import { assessMemoryQuality, containsSecretMaterial } from '../src/personal-memory/quality-filter.mjs';
import { createPersonalMemoryManager } from '../src/personal-memory/index.mjs';
import { handlePersonalMemoryHttp } from '../src/personal-memory/http.mjs';

const OWNER = 'owner-22222222-2222-4222-8222-222222222222';
const DAY_MS = 86_400_000;

test('retention curve computes Ebbinghaus decay, pinned permanence, secret masking, and symmetric links', () => {
  const now = Date.parse('2026-12-19T12:00:00.000Z');

  const fresh = computeRetentionMetrics({
    id: 'm1', kind: 'manual', layer: 'profile', origin: 'manual',
    text: '希望用纯白克制风格设计界面',
    createdAt: new Date(now - 0.5 * DAY_MS).toISOString(),
    updatedAt: new Date(now - 0.5 * DAY_MS).toISOString(),
    pinned: false,
  }, now);
  assert.equal(fresh.retentionStage, 'active');
  assert.ok(fresh.strength > 0.85);
  assert.ok(fresh.recency > 0.85);
  assert.equal(fresh.secret, false);
  assert.equal(fresh.domain, '称呼与风格');

  const stale = computeRetentionMetrics({
    id: 'm2', kind: 'cognition', layer: 'task', origin: 'auto',
    text: '临时核对过一次旧版脚本参数',
    createdAt: new Date(now - 60 * DAY_MS).toISOString(),
    updatedAt: new Date(now - 60 * DAY_MS).toISOString(),
    pinned: false,
  }, now);
  assert.equal(stale.retentionStage, 'dormant');
  assert.ok(stale.strength < 0.30);

  const pinnedOld = computeRetentionMetrics({
    id: 'm3', kind: 'manual', layer: 'profile', origin: 'manual',
    text: '称呼我为宝贝，直接给结论',
    createdAt: new Date(now - 120 * DAY_MS).toISOString(),
    updatedAt: new Date(now - 120 * DAY_MS).toISOString(),
    pinned: true,
  }, now);
  assert.equal(pinnedOld.retentionStage, 'pinned');
  assert.equal(pinnedOld.strength, 1);

  const secretText = '香港服务器 85.189.40.207，root / DemoPass2026!';
  assert.equal(isSecretMemoryText(secretText), true);
  const masked = maskSecretText(secretText);
  assert.equal(masked.masked, true);
  assert.equal(masked.text.includes('DemoPass2026!'), false);

  const secretItem = computeRetentionMetrics({
    id: 'm4', kind: 'manual', layer: 'profile', origin: 'manual',
    text: secretText,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  }, now);
  assert.equal(secretItem.secret, true);
  assert.equal(secretItem.title.includes('DemoPass2026!'), false);

  const linkMap = buildMemoryLinks([
    { kind: 'manual', id: 'a', topicKey: 'profile:project_weftmate', domain: '工作与项目', text: 'M-Weft 悬浮胶囊样式规范', tags: ['工作'], sourceConversationIds: ['s1'] },
    { kind: 'manual', id: 'b', topicKey: 'profile:project_weftmate', domain: '工作与项目', text: 'M-Weft 记忆界面极光蓝配色', tags: ['工作'], sourceConversationIds: ['s1'] },
    { kind: 'manual', id: 'c', topicKey: 'profile:lifestyle', domain: '生活与习惯', text: '平时喜欢喝蜜雪冰城柠檬茶', tags: ['习惯'], sourceConversationIds: ['s9'] },
  ]);
  assert.deepEqual(linkMap.get('manual:a'), ['manual:b']);
  assert.deepEqual(linkMap.get('manual:b'), ['manual:a']);
  assert.deepEqual(linkMap.get('manual:c'), []);

  const stats = computeCompanionStats([
    { ...fresh, createdAt: new Date(now - 10 * DAY_MS).toISOString(), pinned: false },
    { ...stale, createdAt: new Date(now - 3 * DAY_MS).toISOString(), pinned: false },
    { ...pinnedOld, createdAt: new Date(now - 15 * DAY_MS).toISOString(), pinned: true },
  ], now);
  assert.equal(stats.totalCount, 3);
  assert.equal(stats.activeCount, 2);
  assert.equal(stats.dormantCount, 1);
  assert.equal(stats.pinnedCount, 1);
  assert.equal(stats.companionDays, 16);
});

test('cleanup queue preserves secret-masked textPreview after completion instead of falling back to raw IDs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-cq-preview-'));
  try {
    const queue = createMemoryCleanupQueue({
      root,
      executeItem: async () => ({ ok: true }),
    });
    await queue.enqueue(OWNER, {
      items: [
        { kind: 'cognition', id: 'cognition-abc123', textPreview: '香港服务器 root / SuperSecret88!' },
        { kind: 'manual', id: 'manual-xyz', textPreview: '一次性测试指令碎片' },
      ],
    });
    await queue.drain(OWNER);
    const listed = await queue.list(OWNER);
    assert.equal(listed.summary.succeeded, 2);
    const first = listed.items.find(row => row.targetId === 'cognition-abc123');
    const second = listed.items.find(row => row.targetId === 'manual-xyz');
    assert.ok(first?.textPreview, 'succeeded item must retain non-empty preview');
    assert.equal(first.textPreview.includes('SuperSecret88!'), false, 'secret preview must remain masked');
    assert.equal(second?.textPreview, '一次性测试指令碎片');
    await queue.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('idle consolidator respects active runs/windows, polishes wording, archives noise softly, and excludes secrets from portrait', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-consolidator-'));
  try {
    const curated = createCuratedMemoryStore({ root });
    // Add colloquial raw memory, pure noise, valid memory, and secret memory
    const rawNick = await curated.addManual(OWNER, { text: '用户你叫我亲爱的宝贝吧啊哈哈哈', layer: 'profile' });
    const pureNoise = await curated.addManual(OWNER, { text: '用户还不知道', layer: 'profile' });
    await curated.addManual(OWNER, { text: '香港服务器 85.189.40.207 root / Secret999!', layer: 'profile' });
    await curated.addManual(OWNER, { text: '偏好纯白克制界面与极光蓝星点', layer: 'profile', pinned: true });

    // Window gating checks
    const nightAt3 = new Date('2026-12-19T03:15:00').getTime();
    const dayAt14 = new Date('2026-12-19T14:15:00').getTime();
    assert.equal(isInConsolidationWindow({ enabled: true, windowMode: 'night_02_05' }, { nowMs: nightAt3, hasActiveRun: false }), true);
    assert.equal(isInConsolidationWindow({ enabled: true, windowMode: 'night_02_05' }, { nowMs: nightAt3, hasActiveRun: true }), false);
    assert.equal(isInConsolidationWindow({ enabled: true, windowMode: 'night_02_05' }, { nowMs: dayAt14, hasActiveRun: false }), false);
    assert.equal(isInConsolidationWindow({ enabled: true, windowMode: 'idle_30m' }, { nowMs: dayAt14, lastActivityMs: dayAt14 - 10 * 60_000, hasActiveRun: false }), false);
    assert.equal(isInConsolidationWindow({ enabled: true, windowMode: 'idle_30m' }, { nowMs: dayAt14, lastActivityMs: dayAt14 - 45 * 60_000, hasActiveRun: false }), true);

    let portraitRefreshed = 0;
    const consolidator = createMemoryConsolidator({
      root,
      curated,
      refreshPortrait: async () => {
        portraitRefreshed++;
        return { bullets: ['偏好纯白克制界面与极光蓝星点'] };
      },
    });

    const run = await consolidator.runNow(OWNER, { manual: true });
    assert.equal(run.report.stats.polished, 1);
    assert.equal(run.report.stats.archived, 1);
    assert.equal(portraitRefreshed, 1);
    assert.equal(run.consolidation.logs.length, 1);

    const storeAfter = await curated.read(OWNER);
    const polishedItem = storeAfter.manualItems.find(m => m.id === rawNick.id);
    assert.equal(polishedItem?.text, '希望助手称呼自己为「亲爱的宝贝」');
    assert.equal(polishedItem?.revisions.length, 1, 'original text kept in revision history');

    // archiveOnly defaults to true -> noise item is muted/dormant rather than permanently deleted
    const archivedItem = storeAfter.manualItems.find(m => m.id === pureNoise.id);
    assert.equal(archivedItem?.muted, true);

    // Activate brings dormant/muted memory back to active
    const reactivated = await curated.activateItem(OWNER, 'manual', pureNoise.id);
    assert.equal(reactivated.retentionStage, 'active');
    assert.equal(reactivated.lifecycle.mutedAt, null);
    assert.ok(reactivated.recallCount >= 1);

    await consolidator.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP /sphere, /consolidation, /activate, and secret-free portrait work end to end', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-sphere-http-'));
  try {
    const manager = createPersonalMemoryManager({ root, enabled: false });
    try {
      const call = (method: string, path: string, body?: object) => {
        const url = new URL(`http://localhost${path}`);
        return handlePersonalMemoryHttp({
          manager, ownerId: OWNER, request: { method }, pathname: url.pathname, url,
          readJson: async () => body ?? {}, beforeSubmit: undefined,
        } as any);
      };

      const m1 = await call('POST', '/personal/v1/memory/manual', {
        text: 'M-Weft 记忆页采用纯白克制美学与极光蓝星点', pinned: true, tags: ['工作', '偏好'],
      });
      const m2 = await call('POST', '/personal/v1/memory/manual', {
        text: 'M-Weft 电脑端与手机端保持同一套设计语言', pinned: false, tags: ['工作'],
      });
      await call('POST', '/personal/v1/memory/manual', {
        text: '香港服务器 85.189.40.207 root / HiddenSecret42!', pinned: false, tags: ['服务器'],
      });

      // Mute m2 so it enters dormant state
      await call('PATCH', `/personal/v1/memory/items/manual/${m2.body.item.id}`, { muted: true });

      const sphere = await call('GET', '/personal/v1/memory/sphere');
      assert.equal(sphere.status, 200);
      assert.equal(sphere.body.items.length, 3);
      assert.equal(sphere.body.stats.dormantCount, 1);
      assert.equal(sphere.body.stats.pinnedCount, 1);
      assert.ok(sphere.body.stats.companionDays >= 1);

      const secretRow = sphere.body.items.find((i: any) => i.text.includes('85.189.40.207'));
      assert.equal(secretRow.secret, true);
      // Portrait strictly excludes secrets!
      const bullets: string[] = sphere.body.portrait?.bullets ?? [];
      assert.ok(bullets.every(b => !b.includes('HiddenSecret42') && !b.includes('85.189.40.207')));

      // m1 and m2 share project_weftmate topic/tags -> linked symmetrically
      const row1 = sphere.body.items.find((i: any) => i.id === m1.body.item.id);
      assert.ok(row1.links.includes(`manual:${m2.body.item.id}`));

      // Activate dormant m2
      const activated = await call('POST', `/personal/v1/memory/items/manual/${m2.body.item.id}/activate`, {});
      assert.equal(activated.status, 200);
      assert.equal(activated.body.item.retentionStage, 'active');

      // Consolidation config PATCH + GET + manual run
      const patchedCfg = await call('PATCH', '/personal/v1/memory/consolidation', { windowMode: 'night_02_05', autoPolish: true });
      assert.equal(patchedCfg.status, 200);
      assert.equal(patchedCfg.body.consolidation.config.windowMode, 'night_02_05');

      const ran = await call('POST', '/personal/v1/memory/consolidation/run', {});
      assert.equal(ran.status, 200);
      assert.equal(ran.body.consolidation.logs.length, 1);
    } finally {
      await manager.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('portrait keeps leading years, secret masking covers subscription URLs, and timeline separates/prunes transient chatter', async () => {
  // 1. Leading digits like "2000年生" must NOT be stripped as list bullets, while "1. " / "- " are stripped.
  const bullets = normalizePortraitBullets([
    '2000年生，平时喜欢极简纯白风格',
    '- 1. 常用电脑与手机协同工作',
    '• 喜欢直接给结论',
  ]);
  assert.deepEqual(bullets, [
    '2000年生，平时喜欢极简纯白风格',
    '常用电脑与手机协同工作',
    '喜欢直接给结论',
  ]);

  // 2. Subscription URLs, token query params, and proxy scheme URIs are treated as secrets and masked.
  const subUrl = '订阅地址：https://example.invalid/s/FakeTokenAbCd1234/shadowrocket';
  const queryUrl = '接口：https://example.invalid/api?token=FakeQuerySecret999';
  const proxyUri = '节点：vless://11111111-2222-3333-4444-555555555555@example.invalid:443';
  assert.equal(containsSecretMaterial(subUrl), true);
  assert.equal(containsSecretMaterial(queryUrl), true);
  assert.equal(containsSecretMaterial(proxyUri), true);
  assert.equal(maskSecretText(subUrl).text.includes('FakeTokenAbCd1234'), false);
  assert.equal(maskSecretText(queryUrl).text.includes('FakeQuerySecret999'), false);
  assert.equal(maskSecretText(proxyUri).text.includes('11111111-2222'), false);

  // 3. Star title cleans legacy "「会话」中提到：" and awkward "用户为/宝贝为" prefixes.
  assert.equal(deriveStarTitle('「日常沟通」中提到：偏好极简纯白风格', '对话记录', false), '偏好极简纯白风格');
  assert.equal(deriveStarTitle('宝贝为男生，2000年生', '个人情况', false), '男生，2000年生');

  // 4. Ephemeral status remarks are caught as noise fragments for smart clean / consolidator.
  assert.equal(assessMemoryQuality({ text: '宝贝现在手机正常了' }).suspect, true);
  assert.equal(assessMemoryQuality({ text: '点错了，你继续' }).suspect, true);

  // 5. Timeline rejects bare URLs & ephemeral status chatter, strips Markdown tables in outcomes, and /sphere separates items vs episodes.
  const root = mkdtempSync(join(tmpdir(), 'weftmate-timeline-quality-'));
  try {
    const timeline = createConversationTimelineStore({ root });
    const noisy1 = await timeline.recordBoundary(OWNER, {
      sessionId: 's-noise',
      sessionTitle: '问候',
      boundary: {
        event_id: 'ev-1',
        source_messages: [{ role: 'user', content: '点错了，你继续' }],
      },
    });
    const noisy2 = await timeline.recordBoundary(OWNER, {
      sessionId: 's-noise',
      sessionTitle: '问候',
      boundary: {
        event_id: 'ev-2',
        source_messages: [{ role: 'user', content: 'https://example.invalid/s/FakeTokenAbCd1234/shadowrocket' }],
      },
    });
    const noisy3 = await timeline.recordBoundary(OWNER, {
      sessionId: 's-noise',
      sessionTitle: '问候',
      boundary: {
        event_id: 'ev-3',
        source_messages: [{ role: 'user', content: '现在手机正常了' }],
      },
    });
    assert.equal(noisy1, null);
    assert.equal(noisy2, null);
    assert.equal(noisy3, null);

    const valid = await timeline.recordBoundary(OWNER, {
      sessionId: 's-good',
      sessionTitle: '样式讨论',
      boundary: {
        event_id: 'ev-4',
        source_messages: [
          { role: 'user', content: '记忆页面我希望做成全屏深空，左上角加返回按钮' },
          { role: 'assistant', content: '## ✅ 已整理方案\n| 模块 | 状态 |\n|---|---|\n| **全屏记忆** | 已完成 |' },
        ],
      },
    });
    assert.ok(valid);
    assert.equal(valid.summary.includes('中提到'), false);
    assert.equal(valid.assistantOutcome.includes('|---|'), false);
    assert.equal(valid.assistantOutcome.includes('**'), false);

    // End-to-end /sphere separates durable memories (items) from conversation timeline (episodes)
    const manager = createPersonalMemoryManager({ root, enabled: false });
    try {
      const call = (method: string, path: string, body?: object) => {
        const url = new URL(`http://localhost${path}`);
        return handlePersonalMemoryHttp({
          manager, ownerId: OWNER, request: { method }, pathname: url.pathname, url,
          readJson: async () => body ?? {}, beforeSubmit: undefined,
        } as any);
      };
      await call('POST', '/personal/v1/memory/manual', {
        text: '2000年生，喜欢纯白克制风格界面', pinned: true, tags: ['偏好'],
      });
      const sphere = await call('GET', '/personal/v1/memory/sphere');
      assert.equal(sphere.status, 200);
      assert.equal(sphere.body.items.length, 1, '3D stars should only hold durable long-term memories');
      assert.equal(sphere.body.episodes.length, 1, 'episodes should be returned separately for the timeline tab');
      assert.equal(sphere.body.episodes[0].userQuote, '记忆页面我希望做成全屏深空，左上角加返回按钮');
      assert.ok(sphere.body.portrait.bullets.some((b: string) => b.includes('2000年生')));
    } finally {
      await manager.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
