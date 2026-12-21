use crate::browser_panel::PanelBrowserManager;
use crate::capsule::CapsuleManager;
use crate::single_instance::SingleInstanceGuard;
use crate::update_bridge::DesktopUpdater;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use tauri::State;
use weft_host::RunningHost;

pub(crate) struct DesktopHostState {
    pub(crate) base_url: String,
    pub(crate) data_dir: PathBuf,
    pub(crate) boot_ms: f64,
    pub(crate) host: Mutex<Option<RunningHost>>,
    pub(crate) browser_panel: Option<Arc<PanelBrowserManager>>,
    pub(crate) capsule: Option<Arc<CapsuleManager>>,
    pub(crate) single_instance: Mutex<Option<SingleInstanceGuard>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeInfo {
    pub(crate) engine: &'static str,
    pub(crate) version: &'static str,
    pub(crate) base_url: String,
    pub(crate) data_dir: String,
    pub(crate) boot_ms: f64,
    pub(crate) pid: u32,
}

#[tauri::command]
pub(crate) fn get_host_url(state: State<'_, DesktopHostState>) -> String {
    state.base_url.clone()
}

#[tauri::command]
pub(crate) fn get_runtime_info(state: State<'_, DesktopHostState>) -> RuntimeInfo {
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
pub(crate) fn window_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn window_is_maximized(window: tauri::Window) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn window_toggle_maximize(window: tauri::Window) -> Result<bool, String> {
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
pub(crate) fn window_close(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn window_start_drag(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn open_data_folder(state: State<'_, DesktopHostState>) -> Result<bool, String> {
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
pub(crate) fn open_external_url(url: String) -> Result<bool, String> {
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
pub(crate) async fn pick_project_folder() -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let out = tokio::task::spawn_blocking(|| {
            use std::os::windows::process::CommandExt;
            std::process::Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-Sta",
                    "-Command",
                    "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择 M-Weft 项目工作目录'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
                ])
                .creation_flags(0x0800_0000)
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
pub(crate) fn inspect_project_folder(path: String) -> Result<serde_json::Value, String> {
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

fn resolve_desktop_file_path(raw: &str, data_dir: &Path) -> Option<PathBuf> {
    let trimmed = raw
        .trim()
        .trim_start_matches("file:///")
        .trim_start_matches("file://")
        .trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = PathBuf::from(trimmed);
    if direct.exists() {
        return Some(direct);
    }
    let norm = trimmed.trim_start_matches(['/', '\\']);
    let lower = norm.to_ascii_lowercase();
    if let Some(rest) = lower
        .strip_prefix("workspace/")
        .or_else(|| lower.strip_prefix("workspace\\"))
    {
        let sub = &norm[norm.len() - rest.len()..];
        let cand = data_dir.join("workspace").join(sub);
        if cand.exists() {
            return Some(cand);
        }
    }
    for base in [data_dir.join("workspace"), data_dir.to_path_buf()] {
        let cand = base.join(norm);
        if cand.exists() {
            return Some(cand);
        }
    }
    None
}

fn open_resolved_file(resolved: &Path, action: Option<&str>) -> Result<bool, String> {
    let target = resolved
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_string();
    #[cfg(windows)]
    {
        if action == Some("show") {
            std::process::Command::new("explorer.exe")
                .arg(format!("/select,{target}"))
                .spawn()
                .map_err(|e| e.to_string())?;
        } else {
            std::process::Command::new("rundll32.exe")
                .args(["url.dll,FileProtocolHandler", &target])
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (target, action);
    }
    Ok(true)
}

#[tauri::command]
pub(crate) fn open_session_file_action(
    state: State<'_, DesktopHostState>,
    path: String,
    action: Option<String>,
) -> Result<bool, String> {
    let Some(resolved) = resolve_desktop_file_path(&path, &state.data_dir) else {
        return Err("file does not exist".to_string());
    };
    open_resolved_file(&resolved, action.as_deref())
}

#[tauri::command]
pub(crate) async fn pilot_capture_now() -> Result<serde_json::Value, String> {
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
pub(crate) fn verify_update_manifest(manifest_bytes: Vec<u8>, signature_b64: String) -> Result<bool, String> {
    weft_updater::verify_update_signature(&manifest_bytes, &signature_b64)
        .map(|_| true)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn pilot_observe_now(max_nodes: Option<usize>) -> Result<serde_json::Value, String> {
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
pub(crate) async fn fetch_personal(
    url: String,
    method: Option<String>,
    headers: Option<serde_json::Value>,
    body: Option<String>,
    body_base64: Option<String>,
) -> Result<serde_json::Value, String> {
    let args = serde_json::json!({
        "url": url,
        "method": method.unwrap_or_else(|| "GET".to_string()),
        "headers": headers.unwrap_or_else(|| serde_json::json!({})),
        "body": body,
        "bodyBase64": body_base64,
    });
    crate::http_proxy::proxy_personal_http_async(args).await
}

#[tauri::command]
pub(crate) fn vault_credential_op(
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

pub(crate) fn build_desktop_action_handler(
    app_handle: tauri::AppHandle,
    win_handle: tauri::WebviewWindow,
    quitting: Arc<AtomicBool>,
    data_dir_cb: PathBuf,
    base_url_cb: String,
    boot_ms: f64,
    browser_panel: Arc<PanelBrowserManager>,
    capsule: Arc<CapsuleManager>,
    updater: Arc<DesktopUpdater>,
) -> weft_host::DesktopActionHandler {
    Arc::new(move |cmd: &str, args: &serde_json::Value| {
        use serde_json::json;
        match cmd {
            "browser_panel" => browser_panel.handle_action(args),
            "capsule_control" => capsule.handle_action(args),
            "update_state" => Ok(updater.state_json()),
            "check_updates" => Ok(updater.check_and_download_blocking()),
            "set_update_channel" => {
                let ch = args.get("channel").and_then(|v| v.as_str()).unwrap_or("stable");
                Ok(updater.set_channel(ch))
            }
            "restart_for_update" => {
                let app_for_exit = app_handle.clone();
                let quitting_for_exit = quitting.clone();
                Ok(updater.restart_and_install_with_shutdown(move || {
                    crate::tray::shutdown_and_exit(&app_for_exit, &quitting_for_exit);
                }))
            }
            "window_show" => {
                let _ = win_handle.unminimize();
                let _ = win_handle.show();
                let _ = win_handle.set_focus();
                crate::single_instance::force_foreground_window(&win_handle);
                Ok(json!(true))
            }
            "window_minimize" => {
                win_handle.minimize().map_err(|e| e.to_string())?;
                Ok(json!(true))
            }
            "window_unminimize" => {
                let _ = win_handle.unminimize();
                let _ = win_handle.show();
                let _ = win_handle.set_focus();
                crate::single_instance::force_foreground_window(&win_handle);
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
                open_external_url(raw.to_string()).map(|b| json!(b))
            }
            "pick_project_folder" => {
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    let out = std::process::Command::new("powershell.exe")
                        .args([
                            "-NoProfile",
                            "-Sta",
                            "-Command",
                            "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择 M-Weft 项目工作目录'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
                        ])
                        .creation_flags(0x0800_0000)
                        .output()
                        .map_err(|e| e.to_string())?;
                    let selected = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    Ok(if selected.is_empty() { serde_json::Value::Null } else { json!(selected) })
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
                let action = args.get("action").and_then(|v| v.as_str());
                let Some(resolved) = resolve_desktop_file_path(p_str, &data_dir_cb) else {
                    return Err("file does not exist".to_string());
                };
                open_resolved_file(&resolved, action).map(|b| json!(b))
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
            "desktop_settings" => Ok(json!({
                "autoStart": crate::tray::is_autostart_enabled(),
                "autoStartSupported": cfg!(windows),
                "sendToEnabled": false,
            })),
            "set_auto_start" => {
                let enabled = args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                let applied = crate::tray::set_autostart_enabled(enabled)?;
                Ok(json!({ "ok": true, "autoStart": applied }))
            }
            "fetch_personal" => crate::http_proxy::proxy_personal_http(args),
            other => Err(format!("unsupported desktop action: {other}")),
        }
    })
}
