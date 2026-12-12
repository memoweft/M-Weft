/** Platform assets generated from design/icons/app by scripts/generate-icons.mjs. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function iconPath(relativePath) {
  const packed = join(import.meta.dirname, relativePath);
  const unpacked = packed.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  if (unpacked !== packed && existsSync(unpacked)) return unpacked;
  return packed;
}

export const appIcon = iconPath('assets/icons/app.ico');
export const appIconPng = iconPath('assets/icons/app-256.png');
export const notificationIcon = iconPath('assets/icons/notification.png');
export const trayIcon = dark => iconPath(`assets/icons/tray-${dark ? 'dark' : 'light'}.png`);
export const windowIcon = dark => iconPath(`assets/icons/window-${dark ? 'dark' : 'light'}.ico`);

/**
 * Load the full-color WeftMate brand icon as a NativeImage from buffer so
 * Windows taskbar, Alt+Tab, and window title never fall back to the Electron atom icon
 * even when running inside an asar archive.
 */
export function resolveWindowIcon(nativeImage) {
  if (nativeImage) {
    if (process.platform === 'win32' && typeof nativeImage.createFromPath === 'function') {
      try {
        const ico = nativeImage.createFromPath(appIcon);
        if (!ico.isEmpty()) return ico;
      } catch { /* fall through to PNG buffer */ }
    }
    if (typeof nativeImage.createFromBuffer === 'function') {
      try {
        const img = nativeImage.createFromBuffer(readFileSync(appIconPng));
        if (!img.isEmpty()) return img;
      } catch { /* fall through to file path */ }
    }
  }
  return appIcon;
}

/**
 * Bind Windows AppUserModelId and explicit icon resource directly on the HWND
 * so Taskbar grouping never falls back to a cached Electron/Start-Menu icon.
 */
export function applyWindowsAppDetails(win, appId = 'com.memoweft.weftmate') {
  if (process.platform !== 'win32' || !win || win.isDestroyed?.() || typeof win.setAppDetails !== 'function') return;
  try {
    win.setAppDetails({
      appId,
      appIconPath: appIcon,
      appIconIndex: 0,
      relaunchCommand: `"${process.execPath}"`,
      relaunchDisplayName: 'WeftMate',
    });
  } catch { /* ignore on unsupported shells */ }
}
