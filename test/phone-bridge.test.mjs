import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhoneBridge } from '../src/personal-access/phone-bridge.mjs';

test('phone bridge reports offline cleanly when no phone has polled', async () => {
  const bridge = createPhoneBridge();
  try {
    const status = await bridge.invoke({ ownerId: 'owner-1', phoneAction: 'status' });
    assert.equal(status.ok, true);
    assert.equal(status.connected, false);
    assert.deepEqual(status.devices, []);

    const launch = await bridge.invoke({
      ownerId: 'owner-1',
      phoneAction: 'launch_app',
      args: { appName: '网易云音乐' },
    });
    assert.equal(launch.ok, false);
    assert.equal(launch.code, 'PHONE_OFFLINE');
  } finally {
    bridge.close();
  }
});

test('phone bridge wakes active long-poll immediately and returns phone result', async () => {
  const bridge = createPhoneBridge();
  try {
    const pollPromise = bridge.poll({
      ownerId: 'owner-1',
      deviceId: 'phone-oneplus13',
      deviceName: 'OnePlus 13',
      capabilities: { root: true, accessibility: true, overlay: true },
      waitMs: 5_000,
    });

    const status = await bridge.invoke({ ownerId: 'owner-1', phoneAction: 'status' });
    assert.equal(status.connected, true);
    assert.equal(status.devices.length, 1);
    assert.equal(status.devices[0].deviceName, 'OnePlus 13');
    assert.equal(status.devices[0].capabilities.root, true);

    const invokePromise = bridge.invoke({
      ownerId: 'owner-1',
      phoneAction: 'launch_app',
      args: { appName: '网易云音乐' },
      timeoutMs: 5_000,
    });

    const polled = await pollPromise;
    assert.ok(polled.command);
    assert.equal(polled.command.action, 'launch_app');
    assert.equal(polled.command.args.appName, '网易云音乐');

    const accepted = bridge.submitResult({
      ownerId: 'owner-1',
      deviceId: 'phone-oneplus13',
      callId: polled.command.callId,
      ok: true,
      summary: '已启动 网易云音乐 (com.netease.cloudmusic)',
      result: { packageName: 'com.netease.cloudmusic', appName: '网易云音乐' },
    });
    assert.equal(accepted.accepted, true);

    const result = await invokePromise;
    assert.equal(result.ok, true);
    assert.equal(result.deviceName, 'OnePlus 13');
    assert.equal(result.result.packageName, 'com.netease.cloudmusic');
  } finally {
    bridge.close();
  }
});

test('phone bridge isolates owners and cleans up on close', async () => {
  const bridge = createPhoneBridge();
  const pollPromise = bridge.poll({
    ownerId: 'owner-a',
    deviceId: 'phone-a',
    deviceName: 'Phone A',
    waitMs: 5_000,
  });

  const otherOwner = await bridge.invoke({
    ownerId: 'owner-b',
    phoneAction: 'status',
  });
  assert.equal(otherOwner.connected, false);

  bridge.close();
  const polled = await pollPromise;
  assert.equal(polled.command, null);
  assert.equal(polled.closing, true);
});

test('phone bridge supports wait_for_change and autoComms args', async () => {
  const bridge = createPhoneBridge();
  try {
    const pollPromise = bridge.poll({
      ownerId: 'owner-2',
      deviceId: 'phone-soul',
      deviceName: 'OnePlus 13',
      waitMs: 5_000,
    });
    const invokePromise = bridge.invoke({
      ownerId: 'owner-2',
      phoneAction: 'wait_for_change',
      args: { timeoutMs: 8000, includeScreenshot: true, autoComms: true },
      timeoutMs: 5_000,
    });
    const polled = await pollPromise;
    assert.equal(polled.command.action, 'wait_for_change');
    assert.equal(polled.command.args.autoComms, true);
    bridge.submitResult({
      ownerId: 'owner-2',
      deviceId: 'phone-soul',
      callId: polled.command.callId,
      ok: true,
      summary: '检测到新消息',
      result: { changed: true, nodeCount: 18 },
    });
    const res = await invokePromise;
    assert.equal(res.ok, true);
    assert.equal(res.result.changed, true);
  } finally {
    bridge.close();
  }
});
