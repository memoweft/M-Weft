import { omitTemporaryChats } from './temporary.mjs';
import { cloudScope, filterCloudStage, cloudContentHash } from './cloud-snapshot.mjs';
import path from 'node:path';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copySnapshotTree } from '../runtime/dsh-adapter/snapshot-files.mjs';
import { mkdir, readdir, lstat, readFile, writeFile, open, rename, rm, cp } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import { createGzip, createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { durableWrite } from '../personal-access/store.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
export const backupError = code => Object.assign(new Error(code), { code, status: 409 });
// Browser sessions/cache and all host-managed credential locations are deliberately absent.
// Host run logs and native crash dumps are local diagnostics: they stay on this machine.
const omitted = new Set(['cloud-identity', 'personal-backup', 'Backups', 'updates', 'Shared Dictionary', 'Cache', 'Code Cache',
  'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Network', 'Session Storage', 'Local Storage',
  'IndexedDB', 'Service Worker', 'Partitions', 'Crashpad', 'logs', 'blob_storage', 'SingletonLock',
  'SingletonCookie', 'SingletonSocket', 'Local State', 'Preferences', 'DevTools Extensions', 'DevToolsActivePort']);
export function storageAttachment(relative) {
  return relative.split('/').some(part => /(?:\.enc\.|\.replaced-|^weftmate-storage-key\.json|^weftmate-.*\.recovery\.json(?:\.|$))/i.test(part));
}
export const sqliteSidecar = relative => /\.(?:sqlite3?|db)-(?:wal|shm|journal)$/i.test(relative);
// MemoWeft workers own exclusive process leases here. A lease is rebuilt by
// Core, contains no user data, and must never be copied from a running worker.
export const sqliteWorkerLease = relative => /^personal-access\/accounts\/[^/]+\/memory-home\/memoweft\/memoweft\.sqlite3\.workers(?:\/|$)/.test(relative);
// Downloadable model weights, UI update packages, and generated runtime caches are
// non-user artifacts that must never bloat local or upgrade backups.
export const runtimeCacheArtifact = relative =>
  /^(?:updates|Shared Dictionary)(?:\/|$)/.test(relative) ||
  /^dsh-home\/(?:speech-to-text|profiles|storages\/session_projcache)(?:\/|$)/.test(relative);
export function included(relative) {
  const parts = relative.split('/');
  if (storageAttachment(relative) || runtimeCacheArtifact(relative)) return false;
  // Local migration preimages retain original credential hashes for stopped
  // rollback. Portable backups use the scrubbed current store exclusively.
  if (relative === 'personal-access/chat-identity-v1.before.json') return false;
  if (omitted.has(parts[0]) || relative === 'lockfile' || /^personal-access\/(?:cloud-identity|relay|relay-tls)(?:\/|$)/.test(relative)) return false;
  if (/^dsh-home\/profiles\/(?:[^/]+\/)?node_modules(?:\/|$)/.test(relative)) return false;
  if (sqliteSidecar(relative) || sqliteWorkerLease(relative)) return false;
  const userContent = ['conversations', 'workspace', 'desktop-artifacts'].includes(parts[0]) || relative.startsWith('personal-access/artifacts/');
  if (userContent) return true;
  return !parts.some(part => /(?:^\.env(?:\.|$)|credentials?|vault|\.enc$|\.pem$|\.key$|\.p12$|\.pfx$|(?:^|[-_.])tokens?(?:[-_.]|$))/i.test(part)) &&
    !/(?:\.(?:sqlite3?|db)-(?:wal|shm|journal)|\.tmp)$/.test(relative) && !relative.endsWith('weftmate-host-state.json') && !relative.endsWith('weftmate-crash.log');
}
function safePath(name, skipStorageAttachments = false) {
  return typeof name === 'string' && name.length > 0 && !name.includes('\\') && !name.includes(':') &&
    !name.includes('\0') && !name.startsWith('/') && name.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part)) && (included(name) || skipStorageAttachments && (storageAttachment(name) || sqliteSidecar(name) || sqliteWorkerLease(name) || runtimeCacheArtifact(name)));
}
async function files(root, relative = '') {
  const rows = [];
  for (const name of (await readdir(path.join(root, relative))).sort()) {
    const rel = relative ? `${relative}/${name}` : name;
    if (!included(rel)) continue;
    const info = await lstat(path.join(root, rel));
    if (info.isSymbolicLink()) throw backupError('BACKUP_SYMLINK');
    if (info.isDirectory()) rows.push(...await files(root, rel));
    else if (info.isFile()) rows.push(rel);
  }
  return rows;
}
async function fileHash(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export function scrubStore(document) {
  const next = structuredClone(document);
  for (const state of [next, ...Object.values(next.accounts ?? {})]) {
    for (const device of Object.values(state.devices ?? {})) {
      // Commands reference device IDs. Keep revoked metadata while replacing
      // session credential hashes with fresh, unusable values.
      device.tokenHash = sha(randomUUID()); device.csrfHash = sha(randomUUID()); device.revoked = true;
      device.revokedAt = new Date().toISOString();
      for (const key of ['token', 'csrfToken', 'privateKey', 'privateJwk', 'refreshToken', 'accessToken']) delete device[key];
    }
    if ('setupGrant' in state) state.setupGrant = null;
    if ('authLimits' in state) state.authLimits = { failures: 0, lastFailureAt: 0, lockUntil: 0 };
  }
  return next;
}
// Pin a WAL read view at the file capture boundary. Other connections keep
// writing while the online API copies even a large database after file admission
// resumes. A read transaction keeps the archive at this view, not a later one.
function pinDatabase(source) {
  const db = new DatabaseSync(process.platform === 'win32' ? path.toNamespacedPath(source) : source, { readOnly: true });
  let open = true;
  const close = () => { if (open) { open = false; db.close(); } };
  try {
    db.exec('BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    return { async copy(destination, check = () => {}) {
      try { await backup(db, process.platform === 'win32' ? path.toNamespacedPath(destination) : destination, { progress: () => check() }); check(); }
      finally { close(); }
    }, close };
  } catch (error) { close(); throw error; }
}
export async function sqliteSnapshot(source, destination, check = () => {}) {
  return pinDatabase(source).copy(destination, check);
}
export async function snapshot({ root, directory, reason = 'manual', now = Date.now(), databaseBackup = sqliteSnapshot, withCapture = work => work(() => {}), cloudOwnerId = null, captureSecrets = null, nativeSettingsReader }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const id = `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.wmb`;
  const stage = path.join(directory, `.${id}.stage`), temporary = path.join(directory, `.${id}.tmp`);
  await mkdir(stage, { mode: 0o700 });
  const databases = []; let scope = null, credentials = null, contentHash = null;
  try {
    const manifest = { format: 'weftmate-local-backup', version: 1, sourceRoot: root, createdAt: new Date(now).toISOString(), reason,
      excluded: ['model keys', 'cloud tokens and identity keys', 'device sessions and private keys', 'browser sessions/cache', 'temporary conversations'], files: [] };
    // Capture ordinary files in the main event loop while atomic writers and
    // native DSH admission are paused. Copy bytes, never hard-link mutable logs.
    // Check the deadline between bounded chunks, including directory traversal.
    await withCapture(async check => {
      if (cloudOwnerId !== null) {
        scope = await cloudScope(root, cloudOwnerId, { nativeSettingsReader }); check();
        if (captureSecrets) credentials = await captureSecrets(structuredClone(scope.metadata));
        check();
        manifest.cloud = structuredClone(scope.metadata);
        manifest.excluded.push('artifact and attachment files', 'workspace and project files', 'other accounts', 'installation-specific DSH configuration');
      }
      copySnapshotTree(root, stage, { check, included: name => included(name) && (!scope || scope.allowed(name)) &&
        // Native logs were captured in their writer's event loop, immediately
        // after flush. Do not read them a second time from this process.
        !(name === 'dsh-home/sessions' && existsSync(path.join(stage, name))),
        database: (source, target) => databases.push({ source, target, pinned: databaseBackup === sqliteSnapshot ? pinDatabase(source) : null }) });
      // The ownership map is scrubbed before releasing the capture boundary.
      const identity = await readFile(path.join(root, 'personal-access/cloud-identity/identity.json'), 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (identity) {
        const target = path.join(stage, 'personal-access/backup-cloud-owners.json');
        const owners = Object.values(identity.bindings ?? {}).filter(row => row.status === 'active' && (scope ? row.ownerId === cloudOwnerId : row.desktop === true))
          .map(({ issuer, sub, ownerId }) => ({ issuer, sub, ownerId }));
        await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, JSON.stringify(owners), { mode: 0o600 });
      }
      check();
    }, stage);
    // File writers and native admission are already resumed. Each default
    // database source was pinned before release, so this copies the same view
    // while live WAL writes continue, without the two-second file-pause limit.
    for (const { source, target, pinned } of databases) {
      if (pinned) await pinned.copy(target); else await databaseBackup(source, target);
    }
    if (scope) await filterCloudStage(stage, scope);
    await omitTemporaryChats(stage);
    if (scope) contentHash = await cloudContentHash(stage, root, credentials);
    // Hashing, sanitizing captured bytes and compression never hold the write pause.
    for (const name of await files(stage)) {
      const target = path.join(stage, name);
      if (name === 'personal-access/store.json') await writeFile(target, JSON.stringify(scrubStore(JSON.parse(await readFile(target, 'utf8')))), { mode: 0o600 });
      manifest.files.push({ path: name, size: (await lstat(target)).size, sha256: await fileHash(target) });
    }
    const header = JSON.stringify(manifest);
    async function* content() {
      yield Buffer.from(`WMB1 ${sha(header)}\n${header}\n`);
      for (const row of manifest.files) yield* createReadStream(path.join(stage, row.path));
    }
    await pipeline(Readable.from(content()), createGzip(), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    const handle = await open(temporary, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, path.join(directory, id));
    return { id, createdAt: manifest.createdAt, reason, size: (await lstat(path.join(directory, id))).size, verification: 'valid',
      ...(scope ? { contentHash, credentials, manifest } : {}) };
  } finally { for (const { pinned } of databases) pinned?.close(); await rm(stage, { recursive: true, force: true }); await rm(temporary, { force: true }); }
}

/** Stream validation/extraction. No archive path is trusted; all bytes and the manifest are hashed. */
export async function verify(file, destination = null, { skipStorageAttachments = true } = {}) {
  const input = createReadStream(file), unzip = createGunzip();
  input.on('error', error => unzip.destroy(error)); input.pipe(unzip);
  const iterator = unzip[Symbol.asyncIterator](); let buffer = Buffer.alloc(0), ended = false;
  async function more() { const item = await iterator.next(); ended = item.done; if (!ended) buffer = Buffer.concat([buffer, item.value]); }
  async function line() {
    while (!buffer.includes(10) && !ended) await more();
    const end = buffer.indexOf(10); if (end < 0) throw backupError('BACKUP_CORRUPT');
    const value = buffer.subarray(0, end).toString('utf8'); buffer = buffer.subarray(end + 1); return value;
  }
  try {
    const signature = await line(), header = await line();
    if (signature !== `WMB1 ${sha(header)}`) throw backupError('BACKUP_CORRUPT');
    const manifest = JSON.parse(header), names = new Set();
    if (manifest.format !== 'weftmate-local-backup' || manifest.version !== 1 || !Array.isArray(manifest.files) ||
      !Number.isFinite(Date.parse(manifest.createdAt))) throw backupError('BACKUP_CORRUPT');
    for (const row of manifest.files) {
      const canonical = row.path?.toLowerCase();
      if (!safePath(row.path, skipStorageAttachments) || names.has(canonical) || !Number.isSafeInteger(row.size) || row.size < 0 ||
        !/^[a-f0-9]{64}$/.test(row.sha256)) throw backupError('BACKUP_CORRUPT');
      names.add(canonical); const hash = createHash('sha256'); let remaining = row.size, handle;
      try {
        if (destination && !(skipStorageAttachments && (storageAttachment(row.path) || sqliteSidecar(row.path) || sqliteWorkerLease(row.path) || runtimeCacheArtifact(row.path)))) { const target = path.join(destination, row.path); await mkdir(path.dirname(target), { recursive: true }); handle = await open(target, 'wx', 0o600); }
        while (remaining > 0) {
          if (!buffer.length && !ended) await more();
          if (!buffer.length) throw backupError('BACKUP_CORRUPT');
          const chunk = buffer.subarray(0, Math.min(remaining, buffer.length)); buffer = buffer.subarray(chunk.length);
          hash.update(chunk); if (handle) await handle.writeFile(chunk); remaining -= chunk.length;
        }
        if (hash.digest('hex') !== row.sha256) throw backupError('BACKUP_CORRUPT');
        if (handle) await handle.sync();
      } finally { await handle?.close(); }
    }
    if (!ended) await more();
    if (buffer.length || !ended) throw backupError('BACKUP_CORRUPT');
    return manifest;
  } catch (error) { if (error.code === 'ENOENT') throw error; throw backupError('BACKUP_CORRUPT'); }
  finally { input.destroy(); unzip.destroy(); }
}

export function retainedBackups(rows, { dailyDays = 7, weeklyCopies = 4 } = {}, now = Date.now()) {
  const keep = new Set(), weeks = new Set();
  for (const row of [...rows].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    const at = Date.parse(row.createdAt);
    if (now - at < dailyDays * 86400000) keep.add(row.id);
    // Calendar weeks anchored on Monday UTC, independent of machine locale.
    const week = Math.floor((at - 4 * 86400000) / (7 * 86400000));
    if (!weeks.has(week) && weeks.size < weeklyCopies) { weeks.add(week); keep.add(row.id); }
  }
  if (rows.length) keep.add([...rows].sort((a,b) => Date.parse(b.createdAt)-Date.parse(a.createdAt))[0].id);
  return keep;
}
export async function listBackups(directory) {
  const rows = [];
  for (const id of await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!id.endsWith('.wmb')) continue;
    const file = path.join(directory, id), info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) continue;
    try { const manifest = await verify(file); rows.push({ id, createdAt: manifest.createdAt, reason: manifest.reason, size: info.size, verification: 'valid' }); }
    catch { rows.push({ id, createdAt: info.mtime.toISOString(), size: info.size, verification: 'invalid' }); }
  }
  return rows.sort((a,b) => Date.parse(b.createdAt)-Date.parse(a.createdAt));
}
export async function prune(directory, settings, now) {
  const rows = (await listBackups(directory)).filter(row => row.verification === 'valid'), keep = retainedBackups(rows, settings, now);
  for (const row of rows) if (!keep.has(row.id)) await rm(path.join(directory, row.id));
}
export { durableWrite };
