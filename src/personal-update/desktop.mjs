import * as electron from 'electron';
const { app, ipcMain } = electron;
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UpdateStore, updateSource } from './store.mjs';
import { personalAccessUiResources, setPersonalAccessUiResourceReader } from '../personal-access-ui/index.mjs';
import { updateState, checkForUpdates, quitAndInstall, changeUpdateChannel, requiresManualAppInstall, showPreparedInstaller } from '../update.ts';
import { manualUpdateMessage } from '../desktop-installation.mjs';
import { configureUpdateEnvironment, saveDesktopConfig, defaultUpdateChannel } from '../desktop-config.mjs';
import { createMobileUiPublisher } from '../personal-access/mobile-ui-release.mjs';
import { installPreparedUpdate } from '../update-policy.ts';
import { cancelAppRollback, appUpdateVersionAtBoot, appBootSignal, pruneAppRollbackSnapshots } from './app-rollback.mjs';

export async function updateTrustedKeys({ development = false, feed = null } = {}) {
  // Packaged applications never accept an environment-provided trust root.
  const file = development && feed && updateSource(feed).protocol === 'http:' && process.env.WEFTMATE_UPDATE_TEST_PUBLIC_KEYS_PATH
    ? process.env.WEFTMATE_UPDATE_TEST_PUBLIC_KEYS_PATH : app.isPackaged
      ? join(process.resourcesPath, 'update-trusted-keys.json') : new URL('./trusted-keys.json', import.meta.url);
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function createDesktopUpdates({ isIdle, appVersion = app.getVersion(), getWindow = () => null,
  root = join(app.getPath('userData'), 'updates', 'ui'), feed = process.env.WEFTMATE_UI_UPDATE_FEED,
  trustedKeys = null, selfCheckTimeout = 10000, mobileUiDir = null, beforeAppInstall = async () => {}, onAppInstall = () => {}, desktopConfig = null } = {}) {
  let channel = process.env.WEFTMATE_UPDATE_CHANNEL || defaultUpdateChannel(appVersion);
  const completedVersion = await appUpdateVersionAtBoot();
  const updateFetcher = typeof electron.net?.fetch === 'function' ? (url, init) => electron.net.fetch(String(url), init) : fetch;
  const store = await new UpdateStore({ root, trustedKeys: trustedKeys || await updateTrustedKeys({ development: !app.isPackaged, feed }),
    versions: { app: appVersion, host: appVersion, bridge: 1 }, channel, builtInVersion: appVersion,
    allowedPaths: new Set(personalAccessUiResources.keys()), builtInFile: name => personalAccessUiResources.get(name),
    fetcher: updateFetcher }).init();
  setPersonalAccessUiResourceReader(name => store.resource(name));
  const mobile = mobileUiDir ? createMobileUiPublisher({ root: mobileUiDir, trustedKeys: store.trustedKeys, hostVersion: appVersion }) : null;
  let window = null, switching = false, restarting = false, checkTimer = null, healthTimer = null, startFailed = false, appStartupConfirmed = false;
  const state = async () => {
    let mobileManifest = null, mobileError = null;
    try { mobileManifest = await mobile?.current(); } catch { mobileError = '手机界面包清单校验失败'; }
    return { layers: [
    { ...store.state, enabled: !!feed, channel },
    { layer: 'app', currentVersion: appVersion, availableVersion: updateState().version, ...updateState(), channel },
    { layer: 'mobile-ui', currentVersion: mobileManifest?.version || mobileManifest?.uiVersion || null,
      availableVersion: mobileManifest?.version || mobileManifest?.uiVersion || null, scope: 'host-published',
      status: mobileError ? 'failed' : mobileManifest ? 'device-managed' : 'disabled', error: mobileError, enabled: !!mobile, channel },
  ], completedVersion,
    canRestart: updateState().status === 'downloaded', manualInstall: requiresManualAppInstall(), canChangeChannel: !!desktopConfig && !['available', 'checking'].includes(updateState().status), channel };
  };
  async function check() {
    await Promise.all([feed ? store.check(feed) : undefined, checkForUpdates(getWindow)]);
    return state();
  }
  const isPersonalUiUrl = raw => {
    if (typeof raw !== 'string' || !raw) return false;
    try { return ['/personal/v1/ui', '/personal/v1/ui/'].includes(new URL(raw).pathname); }
    catch { return false; }
  };
  async function failed() {
    if (!store.pointer.trial || switching) return;
    switching = true; clearTimeout(healthTimer);
    try {
      await rollback();
      if (window && !window.isDestroyed() && (typeof window.webContents.getURL !== 'function' || window.webContents.getURL())) {
        try { window.webContents.reload(); } catch { /* ignore reload failure before first navigation */ }
      }
    }
    finally { switching = false; }
  }
  async function rollback() {
    try { await store.rollback(); }
    catch { store.useBuiltIn(); }
  }
  async function loaded() {
    if (!store.pointer.trial || switching || !window || window.isDestroyed()) return;
    if (typeof window.webContents.getURL === 'function' && !isPersonalUiUrl(window.webContents.getURL())) return;
    switching = true;
    try {
      const healthy = await window.webContents.executeJavaScript(`globalThis.__WeftUiStarted === true`);
      if (!healthy || startFailed) {
        clearTimeout(healthTimer);
        await rollback();
        if (window && !window.isDestroyed() && (typeof window.webContents.getURL !== 'function' || window.webContents.getURL())) {
          try { window.webContents.reload(); } catch { /* ignore reload failure before first navigation */ }
        }
        return;
      }
      await store.healthy();
      clearTimeout(healthTimer);
    } catch {
      clearTimeout(healthTimer);
      await rollback();
      if (window && !window.isDestroyed() && (typeof window.webContents.getURL !== 'function' || window.webContents.getURL())) {
        try { window.webContents.reload(); } catch { /* ignore reload failure before first navigation */ }
      }
    } finally {
      switching = false;
    }
  }
  async function reopen() {
    if (!window || window.isDestroyed() || switching || !store.pointer.staged || store.pointer.trial) return false;
    if (!await isIdle()) return false;
    // Reopening must also preserve an unsent local or remotely hosted draft.
    try {
      if (await window.webContents.executeJavaScript(`Array.from(document.querySelectorAll('textarea')).some(node => node.offsetParent && node.value.trim()) || Array.from(document.querySelectorAll('button')).some(node => !node.hidden && node.offsetParent && node.textContent.trim() === '停止' && !node.disabled)`)) return false;
    } catch { return false; }
    switching = true;
    try {
      if (!await store.activate({ idle: true })) return false;
      startFailed = false;
      healthTimer = setTimeout(() => void failed(), selfCheckTimeout);
      window.webContents.reload(); return true;
    } catch { await rollback(); return false; }
    finally { switching = false; }
  }
  function attach(win) {
    window = win;
    win.on('show', () => void reopen());
    win.webContents.on('did-finish-load', () => void loaded());
    win.webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => { if (isMainFrame && code !== -3) void failed(); });
    win.webContents.on('render-process-gone', () => void failed());
    win.webContents.on('console-message', (event, level, legacyMessage) => {
      const text = typeof event?.message === 'string' ? event.message : (typeof legacyMessage === 'string' ? legacyMessage : '');
      const isError = typeof event?.level === 'string' ? event.level === 'error' : (level === 3 || level === undefined);
      if (store.pointer.trial && isError && /\bUncaught\s+(?:SyntaxError|ReferenceError|TypeError|RangeError|Error)\b/.test(text)) { startFailed = true; void failed(); }
    });
    if (store.pointer.trial) {
      healthTimer = setTimeout(() => void failed(), selfCheckTimeout);
      const alreadyLoadedUi = !win.webContents.isLoading() && (typeof win.webContents.getURL !== 'function' || isPersonalUiUrl(win.webContents.getURL()));
      if (alreadyLoadedUi) void loaded();
    }
  }
  const trusted = event => window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame &&
    event.senderFrame.url === window.webContents.getURL() && ['/personal/v1/ui', '/personal/v1/ui/'].includes(new URL(event.senderFrame.url).pathname);
  async function restart(onPreparationFailure) {
    if (restarting) return false;
    if (requiresManualAppInstall() && updateState().status === 'downloaded') {
      showPreparedInstaller();
      return false;
    }
    restarting = true;
    try {
      const result = await installPreparedUpdate({ ready: () => updateState().status === 'downloaded', idle: isIdle,
        beforeInstall: async () => {
          try { await beforeAppInstall(); }
          catch (error) {
            if (error?.code === 'BACKUP_PAUSE_TIMEOUT') onPreparationFailure?.({
              stage: 'backup', code: 'BACKUP_PAUSE_TIMEOUT',
              reason: '更新前备份未完成，暂未开始安装。当前程序继续运行，请稍后重试。',
            });
            throw error;
          }
        }, install: () => { try { onAppInstall(); } catch { /* diagnostics cannot block installation */ } return quitAndInstall(); } });
      if (!result && app.isPackaged) await cancelAppRollback();
      return result;
    } finally {
      restarting = false;
    }
  }
  async function setChannel(value) {
    if (!desktopConfig || !['stable', 'preview'].includes(value) || store.inFlight || ['available', 'checking'].includes(updateState().status)) throw new Error('UPDATE_CHANNEL_UNAVAILABLE');
    const config = { ...desktopConfig.config, updates: { ...desktopConfig.config.updates, channel: value } };
    saveDesktopConfig(desktopConfig.file, config); desktopConfig.config = config;
    configureUpdateEnvironment(config); changeUpdateChannel();
    channel = value; store.channel = value;
    // The existing healthy UI remains usable; a staged package belongs to its original channel.
    store.pointer.staged = null; await store.persist(); store.state.availableVersion = null;
    store.state.status = 'current'; store.state.error = null;
    feed = process.env.WEFTMATE_UI_UPDATE_FEED;
    return state();
  }
  for (const [channelName, handler] of [['wm:desktop:update-state', state], ['wm:desktop:update-check', check],
    ['wm:desktop:update-channel', setChannel],
    ['wm:desktop:update-restart', async () => {
      let preparationFailure;
      const restarted = await restart(failure => { preparationFailure = failure; });
      return { restarted, ...(restarted ? {} : preparationFailure ?? { reason: requiresManualAppInstall() && updateState().status === 'downloaded' ? manualUpdateMessage : '更新尚未就绪、任务仍在运行或更新前备份未完成，请稍后重试' }) };
    }]]) {
    ipcMain.handle(channelName, (event, value) => { if (!trusted(event)) throw new Error('Desktop update unavailable'); return handler(value); });
  }
  if (feed || updateState().enabled) { checkTimer = setInterval(() => void check(), 60 * 60 * 1000); checkTimer.unref(); void check(); }
  return { store, state, check, reopen, attach, restart, async confirmAppStartup(showWindow) {
    if (appStartupConfirmed || !window || window.isDestroyed()) return false;
    let started = false;
    try { started = await window.webContents.executeJavaScript('globalThis.__WeftUiStarted === true') === true; }
    catch { return false; }
    if (!started) return false;
    appStartupConfirmed = true;
    // The watchdog's hidden launch and any pending tray/minimized shell must
    // hand off to the ready updated app once. Ordinary startup and UI trials
    // keep their existing visibility; subsequent loads never take focus again.
    if (completedVersion) await showWindow();
    await appBootSignal('healthy');
    // Reclaim old rollback snapshots after healthy startup (and after watchdog exits).
    if (app.isPackaged) {
      const cleanupTimer = setTimeout(() => { void pruneAppRollbackSnapshots().catch(() => {}); }, completedVersion ? 5000 : 1000);
      cleanupTimer.unref?.();
    }
    return true;
  }, async prepareWindow() {
    if (await isIdle()) try { await store.activate({ idle: true }); } catch { await rollback(); }
  },
    close() { clearInterval(checkTimer); clearTimeout(healthTimer); setPersonalAccessUiResourceReader(null);
      for (const name of ['wm:desktop:update-state', 'wm:desktop:update-check', 'wm:desktop:update-restart', 'wm:desktop:update-channel']) ipcMain.removeHandler(name); } };
}
