#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;
use tauri::{Manager, State, WebviewUrl, WebviewWindowBuilder};
use weft_host::{start_host, HostConfig, RunningHost};

struct DesktopHostState {
    base_url: String,
    data_dir: PathBuf,
    boot_ms: f64,
    host: Mutex<Option<RunningHost>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    engine: &'static str,
    version: &'static str,
    base_url: String,
    data_dir: String,
    boot_ms: f64,
    pid: u32,
}

#[tauri::command]
fn get_host_url(state: State<'_, DesktopHostState>) -> String {
    state.base_url.clone()
}

#[tauri::command]
fn get_runtime_info(state: State<'_, DesktopHostState>) -> RuntimeInfo {
    RuntimeInfo {
        engine: "weft-rust-tauri2",
        version: env!("CARGO_PKG_VERSION"),
        base_url: state.base_url.clone(),
        data_dir: state.data_dir.to_string_lossy().to_string(),
        boot_ms: state.boot_ms,
        pid: std::process::id(),
    }
}

#[tauri::command]
fn window_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_is_maximized(window: tauri::Window) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: tauri::Window) -> Result<bool, String> {
    let is_max = window.is_maximized().map_err(|e| e.to_string())?;
    if is_max {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn window_close(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_start_drag(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn open_data_folder(state: State<'_, DesktopHostState>) -> Result<bool, String> {
    let dir = state.data_dir.clone();
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(true)
}

#[tauri::command]
fn open_external_url(url: String) -> Result<bool, String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://")
        || trimmed.starts_with("http://")
        || trimmed.starts_with("mailto:"))
    {
        return Err("unsupported external URL scheme".to_string());
    }
    #[cfg(windows)]
    {
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", trimmed])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(true)
}

#[tauri::command]
async fn pick_project_folder() -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let out = tokio::task::spawn_blocking(|| {
            std::process::Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-Sta",
                    "-Command",
                    "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择 Mweft 项目工作目录'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
                ])
                .output()
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        let selected = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if selected.is_empty() {
            Ok(None)
        } else {
            Ok(Some(selected))
        }
    }
    #[cfg(not(windows))]
    {
        Ok(None)
    }
}

#[tauri::command]
fn inspect_project_folder(path: String) -> Result<serde_json::Value, String> {
    let p = Path::new(path.trim());
    if !p.exists() || !p.is_dir() {
        return Err("所选目录不存在或不可访问".to_string());
    }
    let lower = path.trim().to_ascii_lowercase();
    let warning = if lower == "c:\\" || lower.starts_with("c:\\windows") || lower.starts_with("c:\\program files") {
        Some("当前目录为系统目录，建议默认使用只读权限。")
    } else {
        None
    };
    let suggested = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "工作目录".to_string());
    Ok(serde_json::json!({
        "ok": true,
        "rootPath": path.trim(),
        "suggestedName": suggested,
        "warning": warning,
    }))
}

#[tauri::command]
fn open_session_file_action(path: String, action: Option<String>) -> Result<bool, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || !Path::new(trimmed).exists() {
        return Err("file does not exist".to_string());
    }
    #[cfg(windows)]
    {
        if action.as_deref() == Some("show") {
            std::process::Command::new("explorer.exe")
                .arg(format!("/select,{trimmed}"))
                .spawn()
                .map_err(|e| e.to_string())?;
        } else {
            std::process::Command::new("rundll32.exe")
                .args(["url.dll,FileProtocolHandler", trimmed])
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(true)
}

#[tauri::command]
async fn pilot_capture_now() -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(|| {
        weft_pilot::enable_dpi_awareness();
        let cap = weft_pilot::capture_screen(None, Some(80)).map_err(|e| e.to_string())?;
        Ok(serde_json::json!({
            "width": cap.width,
            "height": cap.height,
            "format": cap.format,
            "sha256": cap.sha256,
            "bytesLen": cap.bytes_len,
            "elapsedMs": cap.elapsed_ms,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn verify_update_manifest(manifest_bytes: Vec<u8>, signature_b64: String) -> Result<bool, String> {
    weft_updater::verify_update_signature(&manifest_bytes, &signature_b64)
        .map(|_| true)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pilot_observe_now(max_nodes: Option<usize>) -> Result<serde_json::Value, String> {
    let limit = max_nodes.unwrap_or(60).clamp(1, 200);
    tokio::task::spawn_blocking(move || {
        weft_pilot::enable_dpi_awareness();
        let snap = weft_pilot::observe_ui_tree(limit).map_err(|e| e.to_string())?;
        serde_json::to_value(snap).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn vault_credential_op(
    state: State<'_, DesktopHostState>,
    key: String,
    value: Option<String>,
    remove: Option<bool>,
) -> Result<Option<String>, String> {
    let vault = weft_core::dpapi::CredentialVault::new(&state.data_dir);
    if remove.unwrap_or(false) {
        vault.remove(&key)?;
        return Ok(None);
    }
    if let Some(v) = value {
        vault.set(&key, &v)?;
        return Ok(Some(v));
    }
    vault.get(&key)
}

/// Initialization script injected before page scripts so the existing `personal-access-ui`
/// (`app.js`, `native-desktop.js`, `components/*`) operates seamlessly on Tauri 2 + Rust.
fn desktop_preload_bridge_script(version: &str) -> String {
    format!(
        r#"
(function () {{
  if (window.weftmateDesktop && window.mweftDesktop) return;
  const invoke = async (cmd, args) => {{
    const payloadArgs = args || {{}};
    try {{
      if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {{
        return await window.__TAURI_INTERNALS__.invoke(cmd, payloadArgs);
      }}
    }} catch (_err) {{
      // Fall back to same-origin Rust desktop action endpoint below.
    }}
    try {{
      const res = await fetch('/personal/v1/desktop/action', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify({{ cmd, args: payloadArgs }}),
      }});
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) return data.result;
    }} catch (_err2) {{}}
    return null;
  }};
  const noopUnsub = () => () => {{}};
  const memCreds = new Map();

  let captionHost = null;
  function applyCaptionPalette(palette) {{
    if (!captionHost) return;
    const fg = (palette && palette.symbolColor) || '#1f2328';
    captionHost.style.setProperty('--weft-cap-fg', fg);
    const isLightIcon = /^#(?:[89a-f][0-9a-f]{{5}}|fff)/i.test(fg) || fg.includes('238') || fg.includes('241') || fg.includes('255');
    captionHost.style.setProperty('--weft-cap-hover', isLightIcon ? 'rgba(255,255,255,0.10)' : 'rgba(15,23,42,0.07)');
  }}

  function mountSeamlessWindowChrome() {{
    if (document.getElementById('weft-rust-caption-controls')) return;
    const style = document.createElement('style');
    style.id = 'weft-rust-caption-style';
    style.textContent = `
      #weft-rust-caption-controls {{
        position: fixed;
        top: 0;
        right: 0;
        height: 44px;
        z-index: 2147483646;
        display: flex;
        align-items: stretch;
        pointer-events: auto;
        user-select: none;
        -webkit-app-region: no-drag;
        app-region: no-drag;
        --weft-cap-fg: #1f2328;
        --weft-cap-hover: rgba(15, 23, 42, 0.07);
      }}
      #weft-rust-caption-controls button {{
        width: 46px;
        height: 44px;
        min-height: 0;
        border: 0;
        margin: 0;
        padding: 0;
        background: transparent;
        color: var(--weft-cap-fg);
        display: grid;
        place-items: center;
        cursor: default;
        -webkit-app-region: no-drag;
        app-region: no-drag;
        transition: background-color 120ms ease, color 120ms ease;
        outline: none;
      }}
      #weft-rust-caption-controls button:hover {{
        background: var(--weft-cap-hover);
      }}
      #weft-rust-caption-controls button.is-close:hover {{
        background: #c42b1c;
        color: #ffffff;
      }}
      #weft-rust-caption-controls svg {{
        width: 11px;
        height: 11px;
        stroke: currentColor;
        fill: none;
        stroke-width: 1.2;
        stroke-linecap: round;
        stroke-linejoin: round;
        pointer-events: none;
      }}
    `;
    (document.head || document.documentElement).appendChild(style);

    const MAX_ICON = '<svg viewBox="0 0 12 12"><rect x="1.75" y="1.75" width="8.5" height="8.5" rx="1"/></svg>';
    const RESTORE_ICON = '<svg viewBox="0 0 12 12"><rect x="1.75" y="3.25" width="7" height="7" rx="0.8"/><path d="M3.5 3.25V2.25a.75.75 0 0 1 .75-.75h5.25a.75.75 0 0 1 .75.75v5.25a.75.75 0 0 1-.75.75H8.75"/></svg>';

    captionHost = document.createElement('div');
    captionHost.id = 'weft-rust-caption-controls';
    captionHost.innerHTML = `
      <button type="button" data-win-act="min" title="最小化" aria-label="最小化">
        <svg viewBox="0 0 12 12"><line x1="1.5" y1="6" x2="10.5" y2="6"/></svg>
      </button>
      <button type="button" data-win-act="max" title="最大化" aria-label="最大化">
        ${{MAX_ICON}}
      </button>
      <button type="button" data-win-act="close" class="is-close" title="关闭" aria-label="关闭">
        <svg viewBox="0 0 12 12"><line x1="2" y1="2" x2="10" y2="10"/><line x1="10" y1="2" x2="2" y2="10"/></svg>
      </button>
    `;

    const maxBtn = captionHost.querySelector('button[data-win-act="max"]');
    const syncMaximizeUi = (isMax) => {{
      if (!maxBtn) return;
      const maximized = Boolean(isMax);
      const label = maximized ? '向下还原' : '最大化';
      maxBtn.title = label;
      maxBtn.setAttribute('aria-label', label);
      maxBtn.innerHTML = maximized ? RESTORE_ICON : MAX_ICON;
    }};
    void invoke('window_is_maximized').then((val) => {{
      if (typeof val === 'boolean') syncMaximizeUi(val);
    }});
    let resizeTimer = null;
    window.addEventListener('resize', () => {{
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {{
        void invoke('window_is_maximized').then((val) => {{
          if (typeof val === 'boolean') syncMaximizeUi(val);
        }});
      }}, 120);
    }});

    captionHost.addEventListener('mousedown', (e) => {{
      e.stopPropagation();
    }});
    captionHost.addEventListener('click', (e) => {{
      const btn = e.target.closest('button[data-win-act]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const act = btn.dataset.winAct;
      if (act === 'min') void invoke('window_minimize');
      else if (act === 'max') {{
        void invoke('window_toggle_maximize').then((val) => {{
          if (typeof val === 'boolean') syncMaximizeUi(val);
        }});
      }} else if (act === 'close') void invoke('window_close');
    }});
    document.documentElement.appendChild(captionHost);

    const dragSelectors = '.desktop-titlebar, .assistant-topbar, .preview-heading, .rail-brand-row, .ms-topbar';
    const noDragSelectors = 'button, input, textarea, select, a, label, [role="button"], .ms-top-nav, .ms-search-box, .ms-look-switch, .ms-back-btn, #weft-rust-caption-controls';
    document.addEventListener('mousedown', (e) => {{
      if (e.button !== 0 || e.detail > 1) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.closest(noDragSelectors)) return;
      if (target.closest(dragSelectors)) {{
        void invoke('window_start_drag');
      }}
    }});
    document.addEventListener('dblclick', (e) => {{
      if (e.button !== 0) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.closest(noDragSelectors)) return;
      if (target.closest(dragSelectors)) {{
        void invoke('window_toggle_maximize').then((val) => {{
          if (typeof val === 'boolean') syncMaximizeUi(val);
        }});
      }}
    }});
  }}
  if (document.readyState === 'loading') {{
    document.addEventListener('DOMContentLoaded', mountSeamlessWindowChrome, {{ once: true }});
  }} else {{
    mountSeamlessWindowChrome();
  }}

  const bridgeApi = {{
    platform: 'win32',
    engine: 'weft-rust-tauri2',
    version: '{version}',
    onNotice: noopUnsub,
    closeNotice: () => {{}},
    onVisibility: (cb) => {{
      const handler = () => cb(document.visibilityState === 'hidden');
      document.addEventListener('visibilitychange', handler);
      return () => document.removeEventListener('visibilitychange', handler);
    }},
    onSystemTheme: (cb) => {{
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const handler = (e) => cb(Boolean(e.matches));
      mq.addEventListener('change', handler);
      return () => mq.removeEventListener('change', handler);
    }},
    onUpdateState: noopUnsub,
    onConversation: noopUnsub,
    onSendTo: noopUnsub,
    onBrowserState: noopUnsub,
    onBrowserScreenshot: noopUnsub,
    updateState: async () => ({{ status: 'up-to-date', version: '{version}', layers: [] }}),
    checkUpdates: async () => ({{ status: 'up-to-date', version: '{version}' }}),
    setUpdateChannel: async () => ({{ ok: true }}),
    restartForUpdate: async () => ({{ ok: true }}),
    setTheme: async (palette) => {{ applyCaptionPalette(palette); return {{ ok: true }}; }},
    setModelName: async () => ({{ ok: true }}),
    setAutoStart: async () => ({{ ok: true, autoStart: false }}),
    settings: async () => ({{ autoStart: false, sendToEnabled: false }}),
    setSendToEnabled: async (enabled) => ({{ sendToEnabled: Boolean(enabled) }}),
    takeSendTo: async () => ({{ files: [], folders: [], failed: 0 }}),
    notificationPermission: async () => ({{ permission: 'granted' }}),
    openNotificationSettings: async () => ({{ ok: true }}),
    openExternal: (url) => invoke('open_external_url', {{ url: String(url || '') }}),
    openLogs: () => invoke('open_data_folder'),
    repairSystem: async () => ({{ ok: true }}),
    exportSystemDiagnostics: async () => ({{ ok: true }}),
    exportRecoveryCode: async () => ({{ ok: false }}),
    identity: async () => ({{
      engine: 'weft-rust-tauri2',
      version: '{version}',
      localOrigin: window.location.origin,
      deviceName: 'Windows PC',
    }}),
    installAccountKey: async () => ({{ ok: true }}),
    credentials: async (key, value, remove) => invoke('vault_credential_op', {{
      key: String(key || ''),
      value: value === undefined ? null : String(value),
      remove: Boolean(remove),
    }}),
    cloudCredentialsPresent: async () => Boolean(await invoke('vault_credential_op', {{ key: 'cloud_account_key' }})),
    cloudKey: async () => null,
    cloudProof: async () => null,
    resetCloudKey: async () => ({{ ok: true }}),
    connectHost: async () => ({{ ok: true }}),
    activateHost: async () => ({{ ok: true }}),
    clearHostSessions: async () => ({{ ok: true }}),
    fetchPersonal: async (url, options) => {{
      const res = await fetch(url, {{
        method: options?.method || 'GET',
        headers: options?.headers || {{}},
        body: options?.body,
      }});
      const body = await res.json().catch(() => ({{}}));
      const headers = {{}};
      res.headers.forEach((v, k) => {{ headers[k.toLowerCase()] = v; }});
      return {{ status: res.status, body, headers }};
    }},
    abortPersonalFetch: async () => ({{ ok: true }}),
    browser: async () => {{
      const res = await fetch('/personal/v1/workspaces/browser');
      return res.json().catch(() => ({{ available: false }}));
    }},
    clipboardImage: async () => null,
    captureRegion: () => invoke('pilot_capture_now'),
    pilotCapture: () => invoke('pilot_capture_now'),
    pilotObserve: (maxNodes) => invoke('pilot_observe_now', {{ maxNodes }}),
    getRuntimeInfo: () => invoke('get_runtime_info'),
    pickProjectFolder: () => invoke('pick_project_folder'),
    inspectProjectFolder: (path) => invoke('inspect_project_folder', {{ path: String(path || '') }}),
    createFolderProject: async (fields) => {{
      const res = await fetch('/personal/v1/projects', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify(fields || {{}}),
      }});
      return (await res.json().catch(() => ({{}})))?.project || null;
    }},
    projectFolderInfo: async (projectId) => {{
      const res = await fetch('/personal/v1/projects');
      const data = await res.json().catch(() => ({{}}));
      const hit = (data.projects || []).find((p) => p.projectId === projectId);
      return hit ? {{ projectId: hit.projectId, rootPath: hit.rootPath }} : null;
    }},
    relocateProjectFolder: async (projectId) => {{
      const picked = await invoke('pick_project_folder');
      if (!picked) return null;
      await fetch(`/personal/v1/projects/${{encodeURIComponent(projectId)}}`, {{
        method: 'PATCH',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify({{ rootPath: picked }}),
      }});
      return picked;
    }},
    showProjectFolder: () => invoke('open_data_folder'),
    droppedProjectFolder: async () => null,
    artifact: async () => ({{ ok: true }}),
    openSessionFile: (payload, mode) => {{
      const p = typeof payload === 'string' ? payload : (payload?.path || payload?.location || '');
      const act = mode || payload?.action || 'open';
      if (!p) return invoke('open_data_folder');
      return invoke('open_session_file_action', {{ path: p, action: act }});
    }},
    exportMemories: undefined,
    previewHistoryImport: async () => ({{ items: [] }}),
    exportAllData: undefined,
    dataOperation: async () => ({{ status: 'done' }}),
    showDataExport: () => invoke('open_data_folder'),
    exportConversation: undefined,
  window.mweftDesktop = bridgeApi;
  window.weftmateDesktop = bridgeApi;
}})();
"#
    )
}

fn find_asset_dir(relative: &str) -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1).take(7) {
            roots.push(ancestor.to_path_buf());
        }
    }
    for root in roots {
        let cand = root.join(relative);
        if cand.is_dir() {
            return Some(cand);
        }
    }
    None
}

fn default_data_dir() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let preferred = Path::new(&local).join("Mweft");
        if preferred.exists() {
            return preferred;
        }
        let legacy = Path::new(&local).join("M-Weft-Rust");
        if legacy.exists() {
            return legacy;
        }
        return preferred;
    }
    std::env::temp_dir().join("mweft-data")
}

struct CliOpts {
    headless_check: bool,
    port: u16,
    data_dir: Option<PathBuf>,
    ui_root: Option<PathBuf>,
    ui_core_root: Option<PathBuf>,
    report_file: Option<PathBuf>,
}

fn parse_cli() -> CliOpts {
    let args: Vec<String> = std::env::args().collect();
    let mut opts = CliOpts {
        headless_check: false,
        port: 0,
        data_dir: None,
        ui_root: None,
        ui_core_root: None,
        report_file: None,
    };
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--headless-check" => opts.headless_check = true,
            "--port" => {
                if let Some(val) = args.get(i + 1) {
                    if let Ok(p) = val.parse::<u16>() {
                        opts.port = p;
                    }
                    i += 1;
                }
            }
            "--data-dir" => {
                if let Some(val) = args.get(i + 1) {
                    opts.data_dir = Some(PathBuf::from(val));
                    i += 1;
                }
            }
            "--ui-root" => {
                if let Some(val) = args.get(i + 1) {
                    opts.ui_root = Some(PathBuf::from(val));
                    i += 1;
                }
            }
            "--ui-core-root" => {
                if let Some(val) = args.get(i + 1) {
                    opts.ui_core_root = Some(PathBuf::from(val));
                    i += 1;
                }
            }
            "--report-file" => {
                if let Some(val) = args.get(i + 1) {
                    opts.report_file = Some(PathBuf::from(val));
                    i += 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    opts
}

fn build_host_config(opts: &CliOpts) -> HostConfig {
    HostConfig {
        bind_addr: format!("127.0.0.1:{}", opts.port),
        data_dir: opts.data_dir.clone().unwrap_or_else(default_data_dir),
        ui_root: opts
            .ui_root
            .clone()
            .or_else(|| find_asset_dir("src/personal-access-ui")),
        ui_core_root: opts
            .ui_core_root
            .clone()
            .or_else(|| find_asset_dir("src/ui-core")),
        default_owner_id: "owner-local-default".to_string(),
    }
}

fn run_headless_check(opts: &CliOpts) -> anyhow::Result<()> {
    let t0 = Instant::now();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let config = build_host_config(opts);
    let data_dir = config.data_dir.clone();
    let has_ui = config
        .ui_root
        .as_deref()
        .map(|p| p.join("index.html").is_file())
        .unwrap_or(false);

    let result = rt.block_on(async move {
        let host = start_host(config).await?;
        let base_url = host.base_url();
        let boot_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let client = reqwest::Client::builder().no_proxy().build()?;
        let health: serde_json::Value = client
            .get(format!("{base_url}/personal/v1/health"))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let auth_me: serde_json::Value = client
            .get(format!("{base_url}/personal/v1/auth/me"))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let status: serde_json::Value = client
            .get(format!("{base_url}/personal/v1/status"))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let sphere: serde_json::Value = client
            .get(format!("{base_url}/personal/v1/memory/sphere"))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let ui_html_ok = if has_ui {
            let resp = client.get(format!("{base_url}/personal/v1/ui/")).send().await?;
            if resp.status().is_success() {
                let html = resp.text().await?;
                html.contains("Mweft") || html.contains("M-Weft")
            } else {
                false
            }
        } else {
            false
        };
        let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
        host.shutdown();

        Ok::<_, anyhow::Error>(serde_json::json!({
            "ok": true,
            "mode": "headless-check",
            "engine": "weft-desktop-tauri2",
            "version": env!("CARGO_PKG_VERSION"),
            "baseUrl": base_url,
            "dataDir": data_dir.to_string_lossy(),
            "bootMs": (boot_ms * 100.0).round() / 100.0,
            "fullProbeMs": (total_ms * 100.0).round() / 100.0,
            "healthStatus": health.get("status"),
            "authOwner": auth_me["account"]["ownerId"],
            "backendRuntime": status["backend"]["runtime"],
            "uiMounted": ui_html_ok,
            "sphereItems": sphere.get("items").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
        }))
    })?;
    let pretty = serde_json::to_string_pretty(&result)?;
    if let Some(report_path) = &opts.report_file {
        std::fs::write(report_path, &pretty)?;
    }
    println!("{pretty}");
    Ok(())
}

fn main() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .try_init();

    let opts = parse_cli();
    if opts.headless_check {
        if let Err(err) = run_headless_check(&opts) {
            eprintln!("mweft headless-check failed: {err:#}");
            std::process::exit(1);
        }
        return;
    }

    weft_pilot::enable_dpi_awareness();
    let t0 = Instant::now();
    let config = build_host_config(&opts);
    let data_dir = config.data_dir.clone();
    let has_full_ui = config
        .ui_root
        .as_deref()
        .map(|p| p.join("index.html").is_file())
        .unwrap_or(false);

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_host_url,
            get_runtime_info,
            open_data_folder,
            open_external_url,
            pick_project_folder,
            inspect_project_folder,
            open_session_file_action,
            window_minimize,
            window_is_maximized,
            window_toggle_maximize,
            window_close,
            window_start_drag,
            pilot_capture_now,
            pilot_observe_now,
            verify_update_manifest,
            vault_credential_op
        ])
        .setup(move |app| {
            let host = tauri::async_runtime::block_on(async move { start_host(config).await })
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;

            let base_url = host.base_url();
            let host_state = host.state.clone();
            let entry_url = if has_full_ui {
                format!("{base_url}/personal/v1/ui/")
            } else {
                base_url.clone()
            };
            let boot_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let url = tauri::Url::parse(&entry_url)?;

            app.manage(DesktopHostState {
                base_url: base_url.clone(),
                data_dir: data_dir.clone(),
                boot_ms,
                host: Mutex::new(Some(host)),
            });

            let preload = desktop_preload_bridge_script(env!("CARGO_PKG_VERSION"));
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Mweft · 织忆")
                .inner_size(1280.0, 820.0)
                .min_inner_size(920.0, 620.0)
                .decorations(false)
                .shadow(true)
                .center()
                .initialization_script(&preload)
                .build()?;

            let win_handle = win.clone();
            let data_dir_cb = data_dir.clone();
            let base_url_cb = base_url.clone();
            let handler: weft_host::DesktopActionHandler =
                std::sync::Arc::new(move |cmd: &str, args: &serde_json::Value| {
                    use serde_json::json;
                    match cmd {
                        "window_minimize" => {
                            win_handle.minimize().map_err(|e| e.to_string())?;
                            Ok(json!(true))
                        }
                        "window_unminimize" => {
                            win_handle.unminimize().map_err(|e| e.to_string())?;
                            let _ = win_handle.set_focus();
                            Ok(json!(true))
                        }
                        "window_is_maximized" => {
                            let is_max = win_handle.is_maximized().map_err(|e| e.to_string())?;
                            Ok(json!(is_max))
                        }
                        "window_toggle_maximize" => {
                            let is_max = win_handle.is_maximized().map_err(|e| e.to_string())?;
                            if is_max {
                                win_handle.unmaximize().map_err(|e| e.to_string())?;
                                Ok(json!(false))
                            } else {
                                win_handle.maximize().map_err(|e| e.to_string())?;
                                Ok(json!(true))
                            }
                        }
                        "window_close" => {
                            win_handle.close().map_err(|e| e.to_string())?;
                            Ok(json!(true))
                        }
                        "window_start_drag" => {
                            win_handle.start_dragging().map_err(|e| e.to_string())?;
                            Ok(json!(true))
                        }
                        "open_data_folder" => {
                            #[cfg(windows)]
                            {
                                std::process::Command::new("explorer.exe")
                                    .arg(&data_dir_cb)
                                    .spawn()
                                    .map_err(|e| e.to_string())?;
                            }
                            Ok(json!(true))
                        }
                        "open_external_url" => {
                            let raw = args.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
                            if !(raw.starts_with("https://")
                                || raw.starts_with("http://")
                                || raw.starts_with("mailto:"))
                            {
                                return Err("unsupported external URL scheme".to_string());
                            }
                            #[cfg(windows)]
                            {
                                std::process::Command::new("rundll32.exe")
                                    .args(["url.dll,FileProtocolHandler", raw])
                                    .spawn()
                                    .map_err(|e| e.to_string())?;
                            }
                            Ok(json!(true))
                        }
                        "pick_project_folder" => {
                            #[cfg(windows)]
                            {
                                let out = std::process::Command::new("powershell.exe")
                                    .args([
                                        "-NoProfile",
                                        "-Sta",
                                        "-Command",
                                        "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择 Mweft 项目工作目录'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
                                    ])
                                    .output()
                                    .map_err(|e| e.to_string())?;
                                let selected =
                                    String::from_utf8_lossy(&out.stdout).trim().to_string();
                                if selected.is_empty() {
                                    Ok(serde_json::Value::Null)
                                } else {
                                    Ok(json!(selected))
                                }
                            }
                            #[cfg(not(windows))]
                            {
                                Ok(serde_json::Value::Null)
                            }
                        }
                        "inspect_project_folder" => {
                            let p_str = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                            inspect_project_folder(p_str.to_string())
                        }
                        "open_session_file_action" => {
                            let p_str = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                            let action = args
                                .get("action")
                                .and_then(|v| v.as_str())
                                .map(str::to_string);
                            open_session_file_action(p_str.to_string(), action).map(|b| json!(b))
                        }
                        "vault_credential_op" => {
                            let key = args.get("key").and_then(|v| v.as_str()).unwrap_or("");
                            let val = args.get("value").and_then(|v| v.as_str());
                            let remove = args.get("remove").and_then(|v| v.as_bool()).unwrap_or(false);
                            let vault = weft_core::dpapi::CredentialVault::new(&data_dir_cb);
                            if remove {
                                vault.remove(key)?;
                                Ok(serde_json::Value::Null)
                            } else if let Some(v) = val {
                                vault.set(key, v)?;
                                Ok(json!(v))
                            } else {
                                Ok(match vault.get(key)? {
                                    Some(v) => json!(v),
                                    None => serde_json::Value::Null,
                                })
                            }
                        }
                        "get_runtime_info" => Ok(json!({
                            "engine": "weft-rust-tauri2",
                            "version": env!("CARGO_PKG_VERSION"),
                            "baseUrl": base_url_cb,
                            "dataDir": data_dir_cb.to_string_lossy(),
                            "bootMs": boot_ms,
                            "pid": std::process::id(),
                        })),
                        other => Err(format!("unsupported desktop action: {other}")),
                    }
                });
            if let Ok(mut guard) = host_state.desktop_action_handler.lock() {
                *guard = Some(handler);
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(state) = window.try_state::<DesktopHostState>() {
                    if let Ok(mut guard) = state.host.lock() {
                        if let Some(host) = guard.take() {
                            host.shutdown();
                        }
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to run Mweft Rust desktop shell");
}
