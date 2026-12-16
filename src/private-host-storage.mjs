import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, open, realpath, rename } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { beginErasurePhase, erasurePhase } from './personal-data/diagnostics.mjs';

const WINDOWS_ACL_WORKER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Test-PrivateAcl($candidate, $sid, $kind, $inheritance) {
  if (-not $candidate.AreAccessRulesProtected) { return $false }
  $rules = @($candidate.Access)
  if ($rules.Count -ne 1) { return $false }
  $rule = $rules[0]
  $ruleSid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
  if ($ruleSid -ne $sid.Value -or
      $rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
      (($rule.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -ne
        [System.Security.AccessControl.FileSystemRights]::FullControl)) { return $false }
  if ($kind -eq 'directory') {
    return (($rule.InheritanceFlags -band $inheritance) -eq $inheritance)
  }
  return ($rule.InheritanceFlags -eq [System.Security.AccessControl.InheritanceFlags]::None)
}
try {
  Import-Module Microsoft.PowerShell.Security -ErrorAction Stop
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($null -eq $sid) { throw 'missing user SID' }
} catch {
  exit 3
}
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $id = ''
  try {
    $req = ConvertFrom-Json $line
    $id = [string]$req.id
    $target = [string]$req.target
    $kind = [string]$req.kind
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
    if ($kind -eq 'directory') {
      $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
        [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    }
    $acl = Get-Acl -LiteralPath $target
    if (-not (Test-PrivateAcl $acl $sid $kind $inheritance)) {
      $acl.SetAccessRuleProtection($true, $false)
      foreach ($entry in @($acl.Access)) { [void]$acl.RemoveAccessRuleSpecific($entry) }
      $allow = [System.Security.AccessControl.FileSystemAccessRule]::new(
        $sid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inheritance,
        [System.Security.AccessControl.PropagationFlags]::None,
        [System.Security.AccessControl.AccessControlType]::Allow)
      $acl.AddAccessRule($allow)
      Set-Acl -LiteralPath $target -AclObject $acl
    }
    $verified = Get-Acl -LiteralPath $target
    if (-not (Test-PrivateAcl $verified $sid $kind $inheritance)) { throw 'ACL verification failed' }
    [Console]::Out.WriteLine(('OK ' + $id))
    [Console]::Out.Flush()
  } catch {
    [Console]::Out.WriteLine(('ERR ' + $id))
    [Console]::Out.Flush()
  }
}
`;

function privateFailure() {
  const error = new Error('private storage permission verification failed');
  error.code = 'PRIVATE_STORAGE_UNAVAILABLE';
  return error;
}

function absolutePath(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw privateFailure();
  const resolved = path.resolve(target);
  if (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(resolved)) throw privateFailure();
  return resolved;
}

async function inspectComponents(target, create) {
  const parsed = path.parse(target);
  let cursor = parsed.root;
  for (const component of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, component);
    let current;
    try { current = await lstat(cursor); }
    catch (error) {
      if (error?.code !== 'ENOENT' || !create) throw error;
      await mkdir(cursor, { mode: 0o700 });
      current = await lstat(cursor);
    }
    if (current.isSymbolicLink() || !current.isDirectory()) throw privateFailure();
  }
  const actual = await realpath(target);
  const normalize = (value) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
  if (normalize(actual) !== normalize(target)) throw privateFailure();
}

const protectedPaths = new Map();
const protecting = new Map();
const identity = info => `${info.dev}:${info.ino}:${info.birthtimeMs}`;

const ACL_IDLE_MS = 3_000;
const ACL_TIMEOUT_MS = 15_000;
let aclWorker = null;
let aclSeq = 0;

function stopAclWorker(worker) {
  if (!worker) return;
  if (aclWorker === worker) aclWorker = null;
  if (worker.idleTimer) { clearTimeout(worker.idleTimer); worker.idleTimer = null; }
  try { worker.child.stdin?.end(); } catch {}
  try { if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill(); } catch {}
}

function getWindowsAclWorker() {
  if (aclWorker && !aclWorker.closed && aclWorker.child.exitCode === null && aclWorker.child.signalCode === null) {
    if (aclWorker.idleTimer) { clearTimeout(aclWorker.idleTimer); aclWorker.idleTimer = null; }
    return aclWorker;
  }
  const systemPowerShell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
  const encoded = Buffer.from(WINDOWS_ACL_WORKER_SCRIPT, 'utf16le').toString('base64');
  const child = spawn(path.join(systemPowerShell, 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      env: { ...process.env, PSModulePath: path.join(systemPowerShell, 'Modules') },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  child.unref();
  const pending = new Map();
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const worker = { child, pending, ready, readySettled: false, closed: false, idleTimer: null };
  const failAll = (error) => {
    if (worker.closed) return;
    worker.closed = true;
    if (aclWorker === worker) aclWorker = null;
    if (worker.idleTimer) { clearTimeout(worker.idleTimer); worker.idleTimer = null; }
    if (!worker.readySettled) { worker.readySettled = true; readyReject(error); }
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  const scheduleIdle = () => {
    if (worker.closed || pending.size > 0) return;
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    worker.idleTimer = setTimeout(() => stopAclWorker(worker), ACL_IDLE_MS);
    worker.idleTimer.unref?.();
  };
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (raw) => {
    const line = raw.trim();
    if (!line) return;
    if (line === 'READY') {
      if (!worker.readySettled) { worker.readySettled = true; readyResolve(); }
      scheduleIdle();
      return;
    }
    const space = line.indexOf(' ');
    const status = space > 0 ? line.slice(0, space) : line;
    const id = space > 0 ? line.slice(space + 1) : '';
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (status === 'OK') entry.resolve();
    else entry.reject(Object.assign(new Error('ACL enforcement failed'), { code: 3 }));
    scheduleIdle();
  });
  child.once('error', (error) => failAll(error));
  child.once('exit', (code) => failAll(Object.assign(new Error('ACL worker exited'), { code: code ?? 3 })));
  child.stdin.on('error', () => {});
  aclWorker = worker;
  return worker;
}

if (process.platform === 'win32') {
  process.once('exit', () => stopAclWorker(aclWorker));
}

async function runWindowsAcl(target, kind) {
  const worker = getWindowsAclWorker();
  const id = String(++aclSeq);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.pending.delete(id);
      const err = Object.assign(new Error('ACL timeout'), { killed: true });
      stopAclWorker(worker);
      reject(err);
    }, ACL_TIMEOUT_MS);
    timer.unref?.();
    worker.pending.set(id, { resolve, reject, timer });
    worker.ready.then(() => {
      if (worker.closed || !worker.pending.has(id)) return;
      worker.child.stdin.write(JSON.stringify({ id, target, kind }) + '\n');
    }).catch((error) => {
      if (!worker.pending.has(id)) return;
      worker.pending.delete(id);
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function protectWindows(target, kind) {
  const key = `${kind}:${target}`;
  if (protectedPaths.get(key) === identity(await lstat(target))) return;
  if (protecting.has(key)) return erasurePhase('acl_wait', () => protecting.get(key));
  const work = (async () => {
    const end = beginErasurePhase(kind === 'file' ? 'acl_file' : 'acl_directory');
    try {
      await runWindowsAcl(target, kind);
      protectedPaths.set(key, identity(await lstat(target)));
      end();
    } catch (error) {
      end(error, 'ok', () => error.killed ? 'ACL_PROCESS_KILLED' : Number.isInteger(error.code) ? 'ACL_EXIT_NONZERO' : error.code ?? 'PRIVATE_STORAGE_UNAVAILABLE');
      throw privateFailure();
    }
  })().finally(() => protecting.delete(key));
  protecting.set(key, work);
  return work;
}

/** Protect only this directory, never its parent or existing descendants. */
export async function ensurePrivateDirectory(target) {
  const resolved = absolutePath(target);
  try {
    await inspectComponents(resolved, true);
    if (process.platform === 'win32') await protectWindows(resolved, 'directory');
    else {
      await chmod(resolved, 0o700);
      if (((await lstat(resolved)).mode & 0o777) !== 0o700) throw privateFailure();
    }
    await inspectComponents(resolved, false);
    return resolved;
  } catch { throw privateFailure(); }
}

/** Tighten and verify an existing regular file before it is read or disclosed. */
export async function ensurePrivateFile(target) {
  const resolved = absolutePath(target);
  try {
    await inspectComponents(path.dirname(resolved), false);
    const info = await lstat(resolved);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw privateFailure();
    const actual = await realpath(resolved);
    const normalize = (value) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
    if (normalize(actual) !== normalize(resolved)) throw privateFailure();
    if (process.platform === 'win32') await protectWindows(resolved, 'file');
    else {
      await chmod(resolved, 0o600);
      if (((await lstat(resolved)).mode & 0o777) !== 0o600) throw privateFailure();
    }
    return resolved;
  } catch (error) {
    if (error?.code === 'ENOENT') throw error;
    throw privateFailure();
  }
}

/** Exclusive creation in a protected directory: Windows inherits its user-only ACL.
 * Existing files still go through ensurePrivateFile's asynchronous ACL migration.
 */
export async function openPrivateFile(target) {
  const resolved = absolutePath(target);
  await ensurePrivateDirectory(path.dirname(resolved));
  const handle = await open(resolved, 'wx', 0o600);
  if (process.platform === 'win32') protectedPaths.set(`file:${resolved}`, identity(await handle.stat()));
  return handle;
}

/** Atomic replacement preserves the verified file identity and inherited ACL.
 * The synchronous commit guard runs after all source validation, immediately
 * before rename; it must throw to reject the replacement.
 */
export async function renamePrivateFile(source, target, commitGuard = () => {}) {
  const from = absolutePath(source), to = absolutePath(target);
  if (path.dirname(from) !== path.dirname(to)) throw privateFailure();
  await ensurePrivateFile(from);
  const verified = protectedPaths.get(`file:${from}`);
  commitGuard();
  await rename(from, to);
  protectedPaths.delete(`file:${from}`);
  if (verified !== undefined) protectedPaths.set(`file:${to}`, verified);
}

export function forgetPrivateFile(target) {
  protectedPaths.delete(`file:${absolutePath(target)}`);
}
