import { randomUUID } from 'node:crypto';
import { failure } from './common.mjs';

export const PHONE_BRIDGE_ACTIONS = new Set([
  'status',
  'run',
  'list_apps',
  'launch_app',
  'observe_screen',
  'tap',
  'long_press',
  'swipe',
  'type_text',
  'press_key',
  'wait',
  'wait_for_change',
  'get_location',
  'read_notifications',
  'get_verification_code',
  'get_health_summary',
  'toggle_capsule',
  'refresh_telemetry',
]);

const INTERACTIVE_PHONE_ACTIONS = new Set([
  'run',
  'launch_app',
  'tap',
  'long_press',
  'swipe',
  'type_text',
  'press_key',
  'wait_for_change',
]);

const DEFAULT_STALE_MS = 45_000;
const MAX_WAIT_MS = 25_000;
const MAX_QUEUE_PER_OWNER = 16;

function sanitizeShortText(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeCapabilities(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const keys = ['root', 'accessibility', 'overlay', 'notifications', 'location', 'health', 'controlBackend'];
  const out = {};
  for (const key of keys) {
    if (key === 'controlBackend' && typeof raw[key] === 'string') {
      out[key] = sanitizeShortText(raw[key], 40);
    } else if (typeof raw[key] === 'boolean') {
      out[key] = raw[key];
    }
  }
  return out;
}

function sanitizeTelemetry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (Number.isFinite(Number(raw.batteryPct))) {
    out.batteryPct = Math.max(0, Math.min(100, Math.round(Number(raw.batteryPct))));
  }
  if (typeof raw.charging === 'boolean') out.charging = raw.charging;
  if (Number.isFinite(Number(raw.batteryTempC))) {
    const t = Number(raw.batteryTempC);
    if (t >= -20 && t <= 85) out.batteryTempC = Math.round(t * 10) / 10;
  }
  if (typeof raw.networkType === 'string' && raw.networkType.trim()) {
    out.networkType = sanitizeShortText(raw.networkType, 24);
  }
  if (typeof raw.networkName === 'string' && raw.networkName.trim()) {
    out.networkName = sanitizeShortText(raw.networkName, 48);
  }
  if (typeof raw.foregroundApp === 'string' && raw.foregroundApp.trim()) {
    out.foregroundApp = sanitizeShortText(raw.foregroundApp, 48);
  }
  if (typeof raw.foregroundPackage === 'string' && raw.foregroundPackage.trim()) {
    out.foregroundPackage = sanitizeShortText(raw.foregroundPackage, 80);
  }
  if (typeof raw.screenOn === 'boolean') out.screenOn = raw.screenOn;
  if (typeof raw.locationLabel === 'string' && raw.locationLabel.trim()) {
    out.locationLabel = sanitizeShortText(raw.locationLabel, 64);
  }
  if (typeof raw.locationUpdatedAt === 'string' && raw.locationUpdatedAt.trim()) {
    out.locationUpdatedAt = sanitizeShortText(raw.locationUpdatedAt, 40);
  }
  if (typeof raw.capsuleVisible === 'boolean') out.capsuleVisible = raw.capsuleVisible;
  return out;
}

export function createPhoneBridge({ clock = Date.now, staleMs = DEFAULT_STALE_MS } = {}) {
  /** @type {Map<string, Map<string, any>>} ownerId -> (deviceId -> deviceState) */
  const devicesByOwner = new Map();
  /** @type {Map<string, Array<any>>} ownerId -> queued commands */
  const queuesByOwner = new Map();
  /** @type {Map<string, any>} callId -> pending invocation */
  const pendingCalls = new Map();
  let closed = false;

  function ownerDevices(ownerId) {
    let map = devicesByOwner.get(ownerId);
    if (!map) {
      map = new Map();
      devicesByOwner.set(ownerId, map);
    }
    return map;
  }

  function ownerQueue(ownerId) {
    let queue = queuesByOwner.get(ownerId);
    if (!queue) {
      queue = [];
      queuesByOwner.set(ownerId, queue);
    }
    return queue;
  }

  function isDeviceOnline(device, now = clock()) {
    return Boolean(device && (device.waiter || (now - device.lastSeenAt) <= staleMs));
  }

  function publicDevice(device, now = clock()) {
    return {
      deviceId: device.deviceId,
      deviceName: device.deviceName || 'Android Phone',
      platform: device.platform || 'android',
      appVersion: device.appVersion || '',
      capabilities: { ...device.capabilities },
      telemetry: { ...(device.telemetry || {}) },
      online: isDeviceOnline(device, now),
      activePoll: Boolean(device.waiter),
      lastSeenAt: new Date(device.lastSeenAt).toISOString(),
    };
  }

  function listDevices(ownerId) {
    const map = devicesByOwner.get(ownerId);
    if (!map) return [];
    const now = clock();
    const list = [];
    for (const device of map.values()) {
      if (isDeviceOnline(device, now)) {
        list.push({ raw: device, view: publicDevice(device, now) });
      }
    }
    list.sort((a, b) => {
      if (a.view.activePoll !== b.view.activePoll) return a.view.activePoll ? -1 : 1;
      return b.raw.lastSeenAt - a.raw.lastSeenAt;
    });
    return list.map(entry => entry.view);
  }

  function pickOnlineDevice(ownerId, requestedDeviceId = null) {
    const map = devicesByOwner.get(ownerId);
    if (!map) return null;
    const now = clock();
    if (requestedDeviceId && typeof requestedDeviceId === 'string') {
      const exact = map.get(requestedDeviceId);
      return isDeviceOnline(exact, now) ? exact : null;
    }
    let best = null;
    for (const device of map.values()) {
      if (!isDeviceOnline(device, now)) continue;
      if (!best) {
        best = device;
        continue;
      }
      const bestPolling = Boolean(best.waiter);
      const curPolling = Boolean(device.waiter);
      if (curPolling !== bestPolling) {
        if (curPolling) best = device;
      } else if (device.lastSeenAt > best.lastSeenAt) {
        best = device;
      }
    }
    return best;
  }

  function takeNextCommand(ownerId, deviceId) {
    const queue = queuesByOwner.get(ownerId);
    if (!queue || queue.length === 0) return null;
    const idx = queue.findIndex(item => !item.targetDeviceId || item.targetDeviceId === deviceId);
    if (idx < 0) return null;
    const [cmd] = queue.splice(idx, 1);
    return cmd;
  }

  function dispatchQueuedToWaiter(ownerId) {
    const map = devicesByOwner.get(ownerId);
    if (!map) return false;
    for (const device of map.values()) {
      if (!device.waiter) continue;
      const cmd = takeNextCommand(ownerId, device.deviceId);
      if (!cmd) return false;
      const waiter = device.waiter;
      device.waiter = null;
      device.lastSeenAt = clock();
      waiter.resolve(cmd.wire);
      return true;
    }
    return false;
  }

  function poll({
    ownerId,
    deviceId,
    deviceName = '',
    platform = 'android',
    appVersion = '',
    capabilities = {},
    telemetry = null,
    waitMs = 18_000,
    signal,
  }) {
    if (closed) return Promise.resolve({ command: null, closing: true });
    if (!ownerId || !deviceId) throw failure('INVALID_REQUEST');

    const map = ownerDevices(ownerId);
    let device = map.get(deviceId);
    if (!device) {
      device = {
        deviceId,
        deviceName: sanitizeShortText(deviceName, 80) || 'Android Phone',
        platform: sanitizeShortText(platform, 24) || 'android',
        appVersion: sanitizeShortText(appVersion, 32),
        capabilities: sanitizeCapabilities(capabilities),
        telemetry: sanitizeTelemetry(telemetry),
        lastSeenAt: clock(),
        waiter: null,
      };
      map.set(deviceId, device);
    } else {
      if (deviceName) device.deviceName = sanitizeShortText(deviceName, 80) || device.deviceName;
      if (platform) device.platform = sanitizeShortText(platform, 24) || device.platform;
      if (appVersion) device.appVersion = sanitizeShortText(appVersion, 32);
      if (capabilities && typeof capabilities === 'object') {
        device.capabilities = { ...device.capabilities, ...sanitizeCapabilities(capabilities) };
      }
      if (telemetry && typeof telemetry === 'object') {
        device.telemetry = { ...(device.telemetry || {}), ...sanitizeTelemetry(telemetry) };
      }
      device.lastSeenAt = clock();
    }

    // Replace any older waiter from the same device so reconnects never leak timers.
    if (device.waiter) {
      const previous = device.waiter;
      device.waiter = null;
      previous.resolve(null, true);
    }

    const immediate = takeNextCommand(ownerId, deviceId);
    if (immediate) {
      return Promise.resolve({ command: immediate.wire, serverTime: new Date(clock()).toISOString() });
    }

    const clampedWait = Number.isFinite(Number(waitMs))
      ? Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(Number(waitMs))))
      : 18_000;
    if (clampedWait === 0 || signal?.aborted) {
      return Promise.resolve({ command: null, serverTime: new Date(clock()).toISOString() });
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (command, replaced = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        if (device.waiter === waiter) device.waiter = null;
        if (!replaced && !closed) device.lastSeenAt = clock();
        resolve({
          command: command ?? null,
          ...(replaced ? { replaced: true } : {}),
          ...(closed ? { closing: true } : {}),
          serverTime: new Date(clock()).toISOString(),
        });
      };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), clampedWait);
      timer.unref?.();
      const waiter = { resolve: finish };
      device.waiter = waiter;
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  function submitResult({ ownerId, deviceId, callId, ok, summary = '', result = null, error = null }) {
    if (!ownerId || !deviceId || typeof callId !== 'string' || !callId) {
      throw failure('INVALID_REQUEST');
    }
    const device = devicesByOwner.get(ownerId)?.get(deviceId);
    if (device) {
      device.lastSeenAt = clock();
      if (result && typeof result === 'object') {
        if (result.telemetry && typeof result.telemetry === 'object') {
          device.telemetry = { ...(device.telemetry || {}), ...sanitizeTelemetry(result.telemetry) };
        }
        if (typeof result.capsuleVisible === 'boolean') {
          device.telemetry = { ...(device.telemetry || {}), capsuleVisible: result.capsuleVisible };
        }
        if (result.capabilities && typeof result.capabilities === 'object') {
          device.capabilities = { ...device.capabilities, ...sanitizeCapabilities(result.capabilities) };
        }
      }
    }

    const pending = pendingCalls.get(callId);
    if (!pending || pending.ownerId !== ownerId) {
      return { accepted: false, stale: true };
    }
    pendingCalls.delete(callId);
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener?.('abort', pending.onAbort);
    pending.resolve({
      ok: ok === true,
      deviceId,
      deviceName: device?.deviceName || pending.deviceName || 'Android Phone',
      action: pending.action,
      ...(typeof summary === 'string' && summary ? { summary } : {}),
      ...(result !== undefined && result !== null ? { result } : {}),
      ...(error ? { error: typeof error === 'string' ? error : String(error) } : {}),
    });
    return { accepted: true };
  }

  function invoke({
    ownerId,
    phoneAction,
    args = {},
    deviceId = null,
    timeoutMs,
    signal,
  }) {
    if (closed) {
      return Promise.resolve({
        ok: false,
        code: 'SERVICE_CLOSING',
        message: '电脑端服务正在关闭，无法执行手机操作。',
      });
    }
    if (!PHONE_BRIDGE_ACTIONS.has(phoneAction)) {
      throw failure('INVALID_COMMAND');
    }

    if (phoneAction === 'status') {
      const devices = listDevices(ownerId);
      return Promise.resolve({
        ok: true,
        connected: devices.length > 0,
        devices,
        summary: devices.length > 0
          ? `已连接 ${devices.length} 台手机：${devices.map(d => d.deviceName).join('、')}`
          : '当前没有已连接的手机。',
      });
    }

    const target = pickOnlineDevice(ownerId, deviceId);
    if (!target) {
      return Promise.resolve({
        ok: false,
        code: 'PHONE_OFFLINE',
        connected: false,
        devices: [],
        message: '你的安卓手机当前未连接到这台电脑（或未开启「允许电脑控机」）。请确认手机端 M-Weft 已打开并连上电脑后重试。',
      });
    }

    if (signal?.aborted) {
      return Promise.resolve({
        ok: false,
        code: 'PHONE_ACTION_CANCELLED',
        message: '手机操作已取消。',
      });
    }

    const queue = ownerQueue(ownerId);
    if (queue.length >= MAX_QUEUE_PER_OWNER) {
      return Promise.resolve({
        ok: false,
        code: 'PHONE_BRIDGE_BUSY',
        message: '手机端待执行队列已满，请稍后再试。',
      });
    }

    const requestedWait = Math.max(Number(args?.timeoutMs || 0), Number(args?.ms || 0));
    const defaultTimeout = INTERACTIVE_PHONE_ACTIONS.has(phoneAction)
      ? Math.min(315_000, Math.max(115_000, requestedWait + 20_000))
      : Math.min(315_000, Math.max(45_000, requestedWait + 20_000));
    const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.min(315_000, Number(timeoutMs))
      : defaultTimeout;

    const callId = `pb-${randomUUID()}`;
    const wire = {
      callId,
      action: phoneAction,
      args: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
      createdAt: new Date(clock()).toISOString(),
    };

    return new Promise((resolve) => {
      const cleanupQueue = () => {
        const idx = queue.findIndex(item => item.callId === callId);
        if (idx >= 0) queue.splice(idx, 1);
      };
      const onAbort = () => {
        if (!pendingCalls.delete(callId)) return;
        clearTimeout(timer);
        cleanupQueue();
        resolve({
          ok: false,
          code: 'PHONE_ACTION_CANCELLED',
          deviceId: target.deviceId,
          deviceName: target.deviceName,
          action: phoneAction,
          message: '手机操作已取消。',
        });
      };
      const timer = setTimeout(() => {
        if (!pendingCalls.delete(callId)) return;
        signal?.removeEventListener?.('abort', onAbort);
        cleanupQueue();
        resolve({
          ok: false,
          code: 'PHONE_BRIDGE_TIMEOUT',
          deviceId: target.deviceId,
          deviceName: target.deviceName,
          action: phoneAction,
          message: '等待手机执行超时。请检查手机是否亮屏联网，或顶部悬浮胶囊是否有待确认的安全提示。',
        });
      }, effectiveTimeout);
      timer.unref?.();

      pendingCalls.set(callId, {
        ownerId,
        deviceId: target.deviceId,
        deviceName: target.deviceName,
        action: phoneAction,
        resolve,
        timer,
        signal,
        onAbort,
      });
      signal?.addEventListener?.('abort', onAbort, { once: true });

      queue.push({ callId, targetDeviceId: target.deviceId, wire });
      dispatchQueuedToWaiter(ownerId);
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const map of devicesByOwner.values()) {
      for (const device of map.values()) {
        if (device.waiter) {
          const waiter = device.waiter;
          device.waiter = null;
          waiter.resolve(null);
        }
      }
    }
    for (const [callId, pending] of [...pendingCalls.entries()]) {
      pendingCalls.delete(callId);
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener?.('abort', pending.onAbort);
      pending.resolve({
        ok: false,
        code: 'SERVICE_CLOSING',
        action: pending.action,
        message: '电脑端服务正在关闭。',
      });
    }
    queuesByOwner.clear();
  }

  return {
    poll,
    submitResult,
    invoke,
    listDevices,
    close,
  };
}
