import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { failure } from './common.mjs';

export const DESKTOP_BRIDGE_ACTIONS = new Set([
  'status',
  'observe',
  'act',
  'run',
  'stop',
]);

const DEFAULT_BASE_URL = 'http://127.0.0.1:8765';
const DEFAULT_RUN_TIMEOUT_SEC = 45;
const MAX_RUN_TIMEOUT_SEC = 180;
const AUTO_START_WAIT_MS = 6_000;

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function readUserPilotConfig() {
  try {
    const cfgPath = path.join(homedir(), '.weftmate', 'desktop-pilot.json');
    if (!existsSync(cfgPath)) return {};
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function resolvePilotConfig(options = {}) {
  const userCfg = readUserPilotConfig();
  const candidateUrl = String(
    options.baseUrl
      || process.env.WEFTMATE_DESKTOP_PILOT_URL
      || userCfg.baseUrl
      || DEFAULT_BASE_URL,
  ).replace(/\/+$/, '');
  const baseUrl = isLoopbackUrl(candidateUrl) ? candidateUrl : DEFAULT_BASE_URL;

  const pilotDir = String(
    options.pilotDir
      || process.env.WEFTMATE_DESKTOP_PILOT_DIR
      || userCfg.pilotDir
      || '',
  ).trim();

  const autoStart = options.autoStart !== undefined
    ? Boolean(options.autoStart)
    : !['0', 'false', 'no'].includes(String(process.env.WEFTMATE_DESKTOP_PILOT_AUTO_START ?? '1').toLowerCase());

  return { baseUrl, pilotDir, autoStart };
}

function resolvePythonExecutable(pilotDir) {
  if (!pilotDir) return null;
  const candidates = process.platform === 'win32'
    ? [
        path.join(pilotDir, '.venv', 'Scripts', 'python.exe'),
        path.join(pilotDir, 'venv', 'Scripts', 'python.exe'),
      ]
    : [
        path.join(pilotDir, '.venv', 'bin', 'python'),
        path.join(pilotDir, 'venv', 'bin', 'python'),
      ];
  for (const exe of candidates) {
    if (existsSync(exe)) return exe;
  }
  return null;
}

function spawnDetachedModule(pilotDir, moduleName) {
  const exe = resolvePythonExecutable(pilotDir);
  if (!exe) return false;
  try {
    const child = spawn(exe, ['-m', moduleName], {
      cwd: pilotDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener('abort', done, { once: true });
  });
}

function combineSignals(signals) {
  const active = signals.filter(Boolean);
  if (!active.length) return undefined;
  if (active.length === 1) return active[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(active);
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const sig of active) {
    if (sig.aborted) { controller.abort(); break; }
    sig.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

export function createDesktopBridge({
  baseUrl,
  pilotDir,
  autoStart,
  fetchImpl = globalThis.fetch,
  spawnModule = spawnDetachedModule,
} = {}) {
  let closed = false;
  const closingController = new AbortController();

  async function fetchJson(url, { method = 'GET', body, timeoutMs = 15_000, signal } = {}) {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    timer.unref?.();
    const combined = combineSignals([closingController.signal, signal, timeoutController.signal]);
    try {
      const response = await fetchImpl(url, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: combined,
      });
      const text = await response.text();
      let data = {};
      if (text) {
        try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
      }
      if (!response.ok) {
        const detail = typeof data?.detail === 'string' ? data.detail : `HTTP ${response.status}`;
        const err = failure('DESKTOP_PILOT_UNAVAILABLE', response.status >= 500 ? 503 : 400);
        err.detail = detail;
        throw err;
      }
      return data;
    } catch (error) {
      if (error?.code && String(error.code).startsWith('DESKTOP_PILOT_')) throw error;
      if (signal?.aborted || closingController.signal.aborted) {
        throw failure('DESKTOP_PILOT_CANCELLED', 499);
      }
      if (timeoutController.signal.aborted) {
        throw failure('DESKTOP_PILOT_TIMEOUT', 504);
      }
      throw failure('DESKTOP_PILOT_UNAVAILABLE', 503);
    } finally {
      clearTimeout(timer);
    }
  }

  async function ensureReady(cfg, signal) {
    try {
      const status = await fetchJson(`${cfg.baseUrl}/api/status`, { timeoutMs: 2_500, signal });
      if (status?.sessions?.win?.connected) return status;
      if (cfg.autoStart && cfg.pilotDir) {
        spawnModule(cfg.pilotDir, 'win_executor.agent_win');
      }
    } catch (err) {
      if (err?.code === 'DESKTOP_PILOT_CANCELLED') throw err;
      if (!cfg.autoStart || !cfg.pilotDir) {
        throw failure('DESKTOP_PILOT_UNAVAILABLE', 503);
      }
      const startedBrain = spawnModule(cfg.pilotDir, 'brain_server.main');
      if (!startedBrain) throw failure('DESKTOP_PILOT_UNAVAILABLE', 503);
      await pause(1_200, signal);
      spawnModule(cfg.pilotDir, 'win_executor.agent_win');
    }

    const deadline = Date.now() + AUTO_START_WAIT_MS;
    let lastStatus = null;
    while (Date.now() < deadline) {
      if (signal?.aborted || closingController.signal.aborted) {
        throw failure('DESKTOP_PILOT_CANCELLED', 499);
      }
      await pause(350, signal);
      try {
        const status = await fetchJson(`${cfg.baseUrl}/api/status`, { timeoutMs: 2_000, signal });
        lastStatus = status;
        if (status?.sessions?.win?.connected) return status;
      } catch { /* retry until deadline */ }
    }
    if (lastStatus) return lastStatus;
    throw failure('DESKTOP_PILOT_UNAVAILABLE', 503);
  }

  async function fireStop(cfg) {
    try {
      await fetchImpl(`${cfg.baseUrl}/api/stop?platform=win`, { method: 'POST' });
    } catch { /* best-effort abort */ }
  }

  async function invoke({ desktopAction, args = {}, timeoutMs, signal } = {}) {
    if (closed) throw failure('SERVICE_CLOSING', 503);
    if (typeof desktopAction !== 'string' || !DESKTOP_BRIDGE_ACTIONS.has(desktopAction)) {
      throw failure('DESKTOP_PILOT_INVALID_ACTION', 400);
    }

    const cfg = resolvePilotConfig({ baseUrl, pilotDir, autoStart });

    if (desktopAction === 'status') {
      const data = await ensureReady(cfg, signal);
      const win = data?.sessions?.win ?? {};
      return {
        ok: true,
        connected: Boolean(win.connected),
        status: win.status ?? 'unknown',
        statusMsg: win.status_msg ?? '',
        epoch: win.epoch ?? 0,
        activeProfile: win.active_profile ?? data?.default_profile ?? 'direct_current',
        availableProfiles: Array.isArray(data?.available_profiles) ? data.available_profiles : [],
        lastApp: win.last_app ?? null,
        metrics: win.metrics ?? {},
      };
    }

    if (desktopAction === 'stop') {
      await ensureReady(cfg, signal);
      const res = await fetchJson(`${cfg.baseUrl}/api/stop?platform=win`, {
        method: 'POST',
        timeoutMs: 8_000,
        signal,
      });
      return { ok: true, ...res };
    }

    if (desktopAction === 'observe') {
      await ensureReady(cfg, signal);
      const withImage = Boolean(args.withImage ?? args.with_image ?? false);
      const res = await fetchJson(`${cfg.baseUrl}/api/observe`, {
        method: 'POST',
        body: { platform: 'win', with_image: withImage, timeout_sec: 12 },
        timeoutMs: Math.min(25_000, Math.max(8_000, Number(timeoutMs) || 18_000)),
        signal,
      });
      return {
        ok: Boolean(res.ok),
        appId: res.app_id ?? null,
        pageSig: res.page_sig ?? null,
        elementCount: res.element_count ?? 0,
        extractMs: res.extract_ms ?? 0,
        uiTree: res.ui_tree ?? '',
        ...(res.image_path ? { imagePath: res.image_path } : {}),
      };
    }

    if (desktopAction === 'act') {
      const actions = Array.isArray(args.actions)
        ? args.actions.filter((x) => typeof x === 'string' && x.trim())
        : [];
      if (!actions.length) throw failure('DESKTOP_PILOT_INVALID_ACTION', 400);
      await ensureReady(cfg, signal);
      const body = {
        platform: 'win',
        actions,
        timeout_sec: 20,
        ...(typeof args.humanize === 'boolean' ? { humanize: args.humanize } : {}),
      };
      const onAbort = () => { void fireStop(cfg); };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await fetchJson(`${cfg.baseUrl}/api/act`, {
          method: 'POST',
          body,
          timeoutMs: Math.min(35_000, Math.max(10_000, Number(timeoutMs) || 28_000)),
          signal,
        });
        return {
          ok: Boolean(res.ok),
          status: res.status ?? 'ok',
          ...(res.reason ? { reason: res.reason } : {}),
          executed: Array.isArray(res.executed) ? res.executed : actions,
          appId: res.app_id ?? null,
          pageSig: res.page_sig ?? null,
          elementCount: res.element_count ?? 0,
          uiTree: res.ui_tree ?? '',
        };
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    }

    if (desktopAction === 'run') {
      const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
      if (!goal) throw failure('DESKTOP_PILOT_INVALID_ACTION', 400);
      await ensureReady(cfg, signal);
      const rawTimeoutSec = Number(args.timeoutSec ?? args.timeout_sec ?? DEFAULT_RUN_TIMEOUT_SEC);
      const timeoutSec = Number.isFinite(rawTimeoutSec)
        ? Math.max(5, Math.min(MAX_RUN_TIMEOUT_SEC, rawTimeoutSec))
        : DEFAULT_RUN_TIMEOUT_SEC;
      const body = {
        platform: 'win',
        goal,
        clear_history: true,
        timeout_sec: timeoutSec,
        ...(typeof args.profile === 'string' && args.profile.trim() ? { profile: args.profile.trim() } : {}),
        ...(typeof args.humanize === 'boolean' ? { humanize: args.humanize } : {}),
        ...(Number.isSafeInteger(args.maxSteps ?? args.max_steps)
          ? { max_steps: Math.max(1, Math.min(60, Number(args.maxSteps ?? args.max_steps))) }
          : {}),
      };
      const onAbort = () => { void fireStop(cfg); };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await fetchJson(`${cfg.baseUrl}/api/run_sync`, {
          method: 'POST',
          body,
          timeoutMs: (timeoutSec + 15) * 1000,
          signal,
        });
        return {
          ok: Boolean(res.ok),
          status: res.status ?? 'unknown',
          summary: res.summary ?? '',
          elapsedSec: res.elapsed_sec ?? 0,
          stepsExecuted: Array.isArray(res.steps_executed) ? res.steps_executed : [],
          finalApp: res.final_app ?? null,
          finalPageSig: res.final_page_sig ?? null,
          finalUiTree: res.final_ui_tree ?? '',
          ...(res.final_image_path ? { imagePath: res.final_image_path } : {}),
          metrics: res.metrics ?? {},
        };
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    }

    throw failure('DESKTOP_PILOT_INVALID_ACTION', 400);
  }

  function close() {
    if (closed) return;
    closed = true;
    closingController.abort();
  }

  return { invoke, close };
}
