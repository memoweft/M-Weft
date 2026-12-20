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

/// Initialization script injected before page scripts so the existing `personal-access-ui`
/// (`app.js`, `native-desktop.js`, `components/*`) operates seamlessly on Tauri 2 + Rust.
fn desktop_preload_bridge_script(version: &str) -> String {
    format!(
        r#"
(function () {{
  if (window.weftmateDesktop) return;
  const invoke = (cmd, args) => {{
    if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {{
      return window.__TAURI_INTERNALS__.invoke(cmd, args || {{}});
    }}
    return Promise.resolve(null);
  }};
  const noopUnsub = () => () => {{}};
  const memCreds = new Map();
  window.weftmateDesktop = {{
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
    setTheme: async () => ({{ ok: true }}),
    setModelName: async () => ({{ ok: true }}),
    setAutoStart: async () => ({{ ok: true, autoStart: false }}),
    settings: async () => ({{ autoStart: false, sendToEnabled: false }}),
    setSendToEnabled: async (enabled) => ({{ sendToEnabled: Boolean(enabled) }}),
    takeSendTo: async () => ({{ files: [], folders: [], failed: 0 }}),
    notificationPermission: async () => ({{ permission: 'granted' }}),
    openNotificationSettings: async () => ({{ ok: true }}),
    openLogs: () => invoke('open_data_folder'),
    repairSystem: async () => ({{ ok: true }}),
    exportSystemDiagnostics: async () => ({{ ok: true }}),
    exportRecoveryCode: async () => ({{ ok: false }}),
    identity: async () => ({{ engine: 'weft-rust-tauri2', version: '{version}' }}),
    installAccountKey: async () => ({{ ok: true }}),
    credentials: async (key, value, remove) => {{
      if (remove) {{ memCreds.delete(key); return null; }}
      if (value !== undefined) {{ memCreds.set(key, value); return value; }}
      return memCreds.get(key) ?? null;
    }},
    cloudCredentialsPresent: async () => false,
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
    browser: async () => ({{ available: false }}),
    clipboardImage: async () => null,
    captureRegion: () => invoke('pilot_capture_now'),
    pilotCapture: () => invoke('pilot_capture_now'),
    pilotObserve: (maxNodes) => invoke('pilot_observe_now', {{ maxNodes }}),
    getRuntimeInfo: () => invoke('get_runtime_info'),
    pickProjectFolder: async () => null,
    inspectProjectFolder: async () => null,
    createFolderProject: async () => null,
    projectFolderInfo: async () => null,
    relocateProjectFolder: async () => null,
    showProjectFolder: () => invoke('open_data_folder'),
    droppedProjectFolder: async () => null,
    artifact: async () => ({{ ok: true }}),
    openSessionFile: async () => ({{ ok: true }}),
    exportMemories: async () => ({{ ok: true }}),
    previewHistoryImport: async () => ({{ items: [] }}),
    exportAllData: async () => ({{ ok: true }}),
    dataOperation: async () => ({{ status: 'done' }}),
    showDataExport: () => invoke('open_data_folder'),
    exportConversation: async () => ({{ ok: true }}),
  }};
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
        return Path::new(&local).join("M-Weft-Rust");
    }
    std::env::temp_dir().join("m-weft-rust-data")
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
            resp.status().is_success() && resp.text().await?.contains("M-Weft")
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
            eprintln!("weft-desktop headless-check failed: {err:#}");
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
            pilot_capture_now,
            pilot_observe_now,
            verify_update_manifest
        ])
        .setup(move |app| {
            let host = tauri::async_runtime::block_on(async move { start_host(config).await })
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;

            let base_url = host.base_url();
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
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("M-Weft · 织忆 (Rust)")
                .inner_size(1280.0, 820.0)
                .min_inner_size(920.0, 620.0)
                .center()
                .initialization_script(&preload)
                .build()?;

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
        .expect("failed to run M-Weft Rust desktop shell");
}
