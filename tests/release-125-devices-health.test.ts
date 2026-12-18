import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPhoneBridge, PHONE_BRIDGE_ACTIONS } from '../src/personal-access/phone-bridge.mjs';

test('phone-bridge sanitizes and exposes live telemetry and supports refresh_telemetry & toggle_capsule', async () => {
  assert.equal(PHONE_BRIDGE_ACTIONS.has('refresh_telemetry'), true);
  assert.equal(PHONE_BRIDGE_ACTIONS.has('toggle_capsule'), true);

  let now = 1_700_000_000_000;
  const bridge = createPhoneBridge({ clock: () => now });

  // Register device via poll with telemetry + capabilities
  const p1 = bridge.poll({
    ownerId: 'owner-1',
    deviceId: 'phone-1',
    deviceName: 'OnePlus 13',
    platform: 'android',
    appVersion: '1.5.6',
    capabilities: { root: true, accessibility: true, overlay: true, notifications: true, location: true, health: false, controlBackend: 'RootShell' },
    telemetry: {
      batteryPct: 84,
      charging: true,
      batteryTempC: 33.44,
      networkType: 'wifi',
      foregroundApp: '微信',
      foregroundPackage: 'com.tencent.mm',
      screenOn: true,
      locationLabel: '南山区 · 科技园',
      capsuleVisible: false,
    },
    waitMs: 5_000,
  });

  const listed = bridge.listDevices('owner-1');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].telemetry.batteryPct, 84);
  assert.equal(listed[0].telemetry.charging, true);
  assert.equal(listed[0].telemetry.batteryTempC, 33.4);
  assert.equal(listed[0].telemetry.networkType, 'wifi');
  assert.equal(listed[0].telemetry.foregroundApp, '微信');
  assert.equal(listed[0].telemetry.screenOn, true);
  assert.equal(listed[0].telemetry.capsuleVisible, false);

  // Dispatch toggle_capsule and update live capsuleVisible via submitResult
  const invokePromise = bridge.invoke({
    ownerId: 'owner-1',
    phoneAction: 'toggle_capsule',
    args: { mode: 'show' },
    deviceId: 'phone-1',
    timeoutMs: 5_000,
  });

  const pollReply = await p1;
  assert.equal(pollReply.command?.action, 'toggle_capsule');
  const submit = bridge.submitResult({
    ownerId: 'owner-1',
    deviceId: 'phone-1',
    callId: pollReply.command.callId,
    ok: true,
    summary: '已打开手机悬浮胶囊',
    result: { ok: true, capsuleVisible: true },
  });
  assert.equal(submit.accepted, true);

  const invokeReply = await invokePromise;
  assert.equal(invokeReply.ok, true);
  assert.equal(bridge.listDevices('owner-1')[0].telemetry.capsuleVisible, true);
});

test('devices page and health empty dashboard framework include expected sections and quick actions', () => {
  const computers = readFileSync(new URL('../src/personal-access-ui/components/computers.js', import.meta.url), 'utf8');
  const healthView = readFileSync(new URL('../src/personal-access-ui/components/health-view.js', import.meta.url), 'utf8');

  assert.match(computers, /devices-phone-hero/);
  assert.match(computers, /devices-telemetry-grid/);
  assert.match(computers, /devices-cap-grid/);
  assert.match(computers, /截一张手机当前屏/);
  assert.match(computers, /取最近验证码/);
  assert.match(computers, /看手机通知/);
  assert.match(computers, /悬浮胶囊/);
  assert.match(computers, /同步健康数据/);

  assert.match(healthView, /health-framework/);
  assert.match(healthView, /health-connect-banner/);
  assert.match(healthView, /health-fw-hero/);
  assert.match(healthView, /health-fw-mid/);
  assert.match(healthView, /health-fw-vitals/);
  assert.match(healthView, /health-fw-trend/);
  assert.match(healthView, /作息 × 电脑使用节律/);
});
