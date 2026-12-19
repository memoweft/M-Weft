/**
 * Managed private stdin/stdout NDJSON client for M-Weft's embedded Windows Thin Native Executor.
 * Zero open TCP/HTTP/WebSocket ports; uses M-Weft's bundled Python runtime + bundled desktop-pilot resources.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { failure } from '../common.mjs';
import { packagedRuntimeDirectory } from '../../runtime-components.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

export function resolveEmbeddedExecutorPaths(options = {}) {
  const resourcesPath = options.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : '');
  let componentMemoryDir = '';
  if (resourcesPath) {
    try {
      componentMemoryDir = packagedRuntimeDirectory(resourcesPath, 'memory-runtime');
    } catch { /* fall back to direct resources path */ }
  }
  const pythonCandidates = [
    options.pythonPath,
    process.env.WEFTMATE_PILOT_PYTHON,
    componentMemoryDir ? path.join(componentMemoryDir, 'python', 'python.exe') : '',
    resourcesPath ? path.join(resourcesPath, 'memory-runtime', 'python', 'python.exe') : '',
    process.env.WEFTMATE_MEMORY_RUNTIME_DIR ? path.join(process.env.WEFTMATE_MEMORY_RUNTIME_DIR, 'python', 'python.exe') : '',
  ].filter(Boolean);

  const scriptCandidates = [
    options.scriptPath,
    resourcesPath ? path.join(resourcesPath, 'desktop-pilot', 'win_executor', 'stdio_agent.py') : '',
    path.join(REPO_ROOT, 'src', 'desktop-pilot', 'win_executor', 'stdio_agent.py'),
  ].filter(Boolean);

  const vendorCandidates = [
    options.vendorDir,
    process.env.WEFTMATE_PILOT_VENDOR,
    resourcesPath ? path.join(resourcesPath, 'desktop-pilot', 'vendor') : '',
    path.join(REPO_ROOT, '.stage', 'desktop-pilot', 'vendor'),
  ].filter(Boolean);

  const pythonPath = pythonCandidates.find((p) => existsSync(p)) || '';
  const scriptPath = scriptCandidates.find((p) => existsSync(p)) || '';
  const vendorDir = vendorCandidates.find((p) => existsSync(p)) || '';
  return { pythonPath, scriptPath, vendorDir };
}

export class EmbeddedWinExecutorClient {
  constructor(options = {}) {
    this.options = options;
    this.child = null;
    this.starting = null;
    this.closed = false;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = '';
  }

  async ensureStarted() {
    if (this.closed) throw failure('SERVICE_CLOSING', 503);
    if (process.platform !== 'win32') throw failure('DESKTOP_PILOT_UNAVAILABLE', 503);
    if (this.child && !this.child.killed && this.child.exitCode === null) return;
    if (this.starting) return this.starting;

    this.starting = this.#spawn().finally(() => { this.starting = null; });
    return this.starting;
  }

  #spawn() {
    const { pythonPath, scriptPath, vendorDir } = resolveEmbeddedExecutorPaths(this.options);
    if (!pythonPath || !scriptPath) {
      throw failure('DESKTOP_PILOT_UNAVAILABLE', 503);
    }

    return new Promise((resolve, reject) => {
      const env = { ...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' };
      delete env.CHROME_CRASHPAD_PIPE_NAME;
      delete env.CHROME_CRASHPAD_SERVER_URL;
      if (vendorDir) env.WEFTMATE_PILOT_VENDOR = vendorDir;

      const child = spawn(pythonPath, ['-B', '-u', scriptPath], {
        cwd: path.dirname(path.dirname(scriptPath)),
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        shell: false,
        env,
      });

      let settled = false;
      const readyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* ignore */ }
        reject(failure('DESKTOP_PILOT_UNAVAILABLE', 503));
      }, 10_000);
      readyTimer.unref?.();

      this.stdoutBuf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        this.stdoutBuf += chunk;
        const lines = this.stdoutBuf.split(/\r?\n/);
        this.stdoutBuf = lines.pop() || '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (!settled && msg.ready === true) {
            settled = true;
            clearTimeout(readyTimer);
            this.child = child;
            resolve();
            continue;
          }
          if (msg.id !== undefined) {
            const entry = this.pending.get(msg.id);
            if (entry) {
              this.pending.delete(msg.id);
              clearTimeout(entry.timer);
              entry.resolve(msg);
            }
          }
        }
      });

      const onDown = () => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(failure('DESKTOP_PILOT_UNAVAILABLE', 503));
        }
        if (this.child === child) this.child = null;
        for (const [id, entry] of [...this.pending.entries()]) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(failure('DESKTOP_PILOT_UNAVAILABLE', 503));
        }
      };

      child.once('error', onDown);
      child.once('exit', onDown);
    });
  }

  async call(payload, { timeoutMs = 25_000, signal } = {}) {
    await this.ensureStarted();
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw failure('DESKTOP_PILOT_UNAVAILABLE', 503);
    }
    if (signal?.aborted) throw failure('DESKTOP_PILOT_CANCELLED', 499);

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      };
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(failure('DESKTOP_PILOT_CANCELLED', 499));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(failure('DESKTOP_PILOT_TIMEOUT', 504));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: (val) => { cleanup(); resolve(val); },
        reject: (err) => { cleanup(); reject(err); },
        timer,
      });
      signal?.addEventListener?.('abort', onAbort, { once: true });

      try {
        this.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, 'utf8');
      } catch {
        if (this.pending.delete(id)) {
          cleanup();
          reject(failure('DESKTOP_PILOT_UNAVAILABLE', 503));
        }
      }
    });
  }

  async status(signal) {
    return this.call({ op: 'status' }, { timeoutMs: 8_000, signal });
  }

  async observe({ withImage = false } = {}, signal) {
    return this.call({ op: 'observe', withImage: Boolean(withImage) }, { timeoutMs: 22_000, signal });
  }

  async execute(action, { humanize = false } = {}, signal) {
    return this.call(
      { op: 'execute', cmd: action.cmd, args: action.args || {}, humanize: Boolean(humanize) },
      { timeoutMs: 28_000, signal },
    );
  }

  async stop() {
    if (!this.child || this.child.killed || this.child.exitCode !== null) return;
    try {
      await this.call({ op: 'stop' }, { timeoutMs: 3_000 });
    } catch { /* ignore */ }
  }

  close() {
    this.closed = true;
    const child = this.child;
    this.child = null;
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(failure('SERVICE_CLOSING', 503));
    }
    if (child && !child.killed) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
  }
}
