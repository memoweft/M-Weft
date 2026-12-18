import { accessSync, constants, mkdirSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const MIN_DATA_DRIVE_FREE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_FOLDER_NAME = 'M-Weft-Workspace';

/**
 * Picks the best writable default workspace directory on the local machine.
 * On Windows, scans non-system fixed drives (D:..Z:) first and chooses the drive
 * with the largest available free space (>= 2 GiB), falling back to the largest
 * writable drive or ~/M-Weft-Workspace.
 */
export function pickDefaultWorkspaceRoot({
  platform = process.platform,
  home = homedir(),
  statfs = statfsSync,
  access = accessSync,
  mkdir = mkdirSync,
} = {}) {
  const fallback = path.join(home, DEFAULT_FOLDER_NAME);
  if (platform !== 'win32') {
    mkdir(fallback, { recursive: true });
    return fallback;
  }

  const systemDrive = String(process.env.SystemDrive || 'C:').trim().toUpperCase().slice(0, 2);
  const candidates = [];
  for (let code = 67; code <= 90; code++) {
    const letter = `${String.fromCharCode(code)}:`;
    const root = `${letter}\\`;
    try {
      const info = statfs(root);
      const bsize = Number(info?.bsize || 0);
      const bavail = Number(info?.bavail ?? info?.bfree ?? 0);
      const blocks = Number(info?.blocks || 0);
      if (bsize <= 0 || blocks <= 0) continue;
      const freeBytes = bavail * bsize;
      // Verify the drive root is writable (skips optical/read-only drives).
      try { access(root, constants.W_OK); } catch { continue; }
      candidates.push({ letter, root, freeBytes, isSystem: letter === systemDrive });
    } catch {
      // Drive letter absent or inaccessible.
    }
  }

  const dataDrives = candidates
    .filter(d => !d.isSystem && d.freeBytes >= MIN_DATA_DRIVE_FREE_BYTES)
    .sort((a, b) => b.freeBytes - a.freeBytes);

  const chosen = dataDrives[0] || candidates.sort((a, b) => b.freeBytes - a.freeBytes)[0];
  const target = chosen && !chosen.isSystem
    ? path.win32.join(chosen.root, DEFAULT_FOLDER_NAME)
    : fallback;

  try {
    mkdir(target, { recursive: true });
    return target;
  } catch {
    mkdir(fallback, { recursive: true });
    return fallback;
  }
}

export function ensureDefaultWorkspaceDir(options) {
  return pickDefaultWorkspaceRoot(options);
}
