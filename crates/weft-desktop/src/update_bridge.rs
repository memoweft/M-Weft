//! Native Pure-Rust desktop updater & 1.3.1 Electron-watchdog healthy-boot bridge.
//! Verifies Ed25519 signed `manifest-app.json` from weftmate.com and launches verified NSIS updates.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use weft_updater::{compare_semver, verify_signed_manifest};

const DEFAULT_BASE_URL: &str = "https://weftmate.com/updates/windows/x64/";

#[derive(Debug, Clone)]
struct UpdaterState {
    channel: String,
    base_url: String,
    status: String,
    available_version: Option<String>,
    release_notes: String,
    error: Option<String>,
    downloaded_installer: Option<PathBuf>,
    downloaded_bytes: u64,
    total_bytes: u64,
}

impl Default for UpdaterState {
    fn default() -> Self {
        let (channel, base_url) = load_channel_from_desktop_config();
        Self {
            channel,
            base_url,
            status: "idle".to_string(),
            available_version: None,
            release_notes: String::new(),
            error: None,
            downloaded_installer: None,
            downloaded_bytes: 0,
            total_bytes: 0,
        }
    }
}

#[derive(Clone)]
pub(crate) struct DesktopUpdater {
    inner: Arc<Mutex<UpdaterState>>,
    data_dir: PathBuf,
    current_version: String,
}

impl DesktopUpdater {
    pub(crate) fn new(data_dir: PathBuf, current_version: &str) -> Self {
        let updater = Self {
            inner: Arc::new(Mutex::new(UpdaterState::default())),
            data_dir,
            current_version: current_version.to_string(),
        };
        updater.prune_stale_installers(None);
        updater
    }

    pub(crate) fn prune_stale_installers(&self, keep: Option<&Path>) {
        let updates_dir = self.data_dir.join("updates");
        let Ok(entries) = std::fs::read_dir(&updates_dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if keep.map(|k| k == path).unwrap_or(false) || !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if let Some(ver) = extract_installer_semver(name) {
                if compare_semver(ver, &self.current_version) != Ordering::Greater {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
    }

    pub(crate) fn state_json(&self) -> Value {
        let g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let can_restart = g.status == "downloaded"
            && g.downloaded_installer
                .as_ref()
                .map(|p| p.is_file())
                .unwrap_or(false);
        let progress = if g.status == "downloading" && g.total_bytes > 0 {
            let pct = ((g.downloaded_bytes as f64 / g.total_bytes as f64) * 100.0).min(100.0);
            json!({
                "percent": pct,
                "transferred": g.downloaded_bytes,
                "total": g.total_bytes,
            })
        } else {
            Value::Null
        };
        let app_layer = json!({
            "layer": "app",
            "enabled": true,
            "currentVersion": self.current_version,
            "availableVersion": g.available_version,
            "version": g.available_version,
            "status": g.status,
            "channel": g.channel,
            "releaseNotes": g.release_notes,
            "error": g.error,
            "progress": progress,
            "downloadedBytes": g.downloaded_bytes,
        });
        json!({
            "enabled": true,
            "channel": g.channel,
            "status": g.status,
            "version": g.available_version.clone().unwrap_or_else(|| self.current_version.clone()),
            "releaseNotes": g.release_notes,
            "canRestart": can_restart,
            "manualInstall": false,
            "canChangeChannel": g.status != "checking" && g.status != "downloading",
            "layers": [app_layer],
        })
    }

    pub(crate) fn set_channel(&self, channel: &str) -> Value {
        let norm = if channel.eq_ignore_ascii_case("preview") {
            "preview"
        } else {
            "stable"
        };
        if let Ok(mut g) = self.inner.lock() {
            if g.channel != norm {
                g.channel = norm.to_string();
                g.status = "idle".to_string();
                g.available_version = None;
                g.downloaded_installer = None;
                g.error = None;
            }
        }
        self.state_json()
    }

    pub(crate) fn check_and_download_blocking(&self) -> Value {
        let this = self.clone();
        match tokio::runtime::Handle::try_current() {
            Ok(h) => h.block_on(async move { this.check_and_download().await }),
            Err(_) => tauri::async_runtime::block_on(async move { this.check_and_download().await }),
        }
    }

    async fn check_and_download(&self) -> Value {
        let (channel, base_url) = {
            let mut g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if g.status == "downloading" {
                return self.state_json();
            }
            g.status = "checking".to_string();
            g.error = None;
            (g.channel.clone(), g.base_url.clone())
        };

        let feed_root = format!("{}/{}/", base_url.trim_end_matches('/'), channel);
        let manifest_url = format!("{feed_root}manifest-app.json");
        let client = match reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(120))
            .build()
        {
            Ok(c) => c,
            Err(e) => return self.fail(format!("网络客户端初始化失败：{e}")),
        };

        let raw_manifest: Value = match client
            .get(&manifest_url)
            .header("Cache-Control", "no-cache")
            .send()
            .await
        {
            Ok(resp) => match resp.error_for_status() {
                Ok(ok_resp) => match ok_resp.json::<Value>().await {
                    Ok(v) => v,
                    Err(e) => return self.fail(format!("解析更新清单失败：{e}")),
                },
                Err(e) => return self.fail(format!("更新服务器返回错误：{e}")),
            },
            Err(e) => return self.fail(format!("暂时无法连接更新服务器：{e}")),
        };

        let verified = match verify_signed_manifest(&raw_manifest, "app", &channel) {
            Ok(v) => v,
            Err(e) => return self.fail(format!("更新签名校验未通过：{e}")),
        };

        if compare_semver(&verified.version, &self.current_version) != Ordering::Greater {
            if let Ok(mut g) = self.inner.lock() {
                g.status = "not-available".to_string();
                g.available_version = None;
                g.release_notes = verified.release_notes;
                g.error = None;
            }
            return self.state_json();
        }

        let Some(exe_entry) = verified
            .files
            .iter()
            .find(|f| f.path.to_ascii_lowercase().ends_with(".exe"))
            .cloned()
        else {
            return self.fail("更新清单中缺少 Windows 安装包".to_string());
        };

        let asset_base = verified.asset_base.trim_start_matches("./");
        let download_url = if asset_base.starts_with("https://") || asset_base.starts_with("http://")
        {
            format!("{}/{}", asset_base.trim_end_matches('/'), exe_entry.path)
        } else if asset_base.is_empty() {
            format!("{feed_root}{}", exe_entry.path)
        } else {
            format!(
                "{feed_root}{}/{}",
                asset_base.trim_end_matches('/'),
                exe_entry.path
            )
        };

        if let Ok(mut g) = self.inner.lock() {
            g.status = "downloading".to_string();
            g.available_version = Some(verified.version.clone());
            g.release_notes = verified.release_notes.clone();
            g.total_bytes = exe_entry.size;
            g.downloaded_bytes = 0;
        }

        let updates_dir = self.data_dir.join("updates");
        if let Err(e) = std::fs::create_dir_all(&updates_dir) {
            return self.fail(format!("无法创建更新缓存目录：{e}"));
        }
        let target_path = updates_dir.join(&exe_entry.path);
        let temp_path = updates_dir.join(format!("{}.part", exe_entry.path));

        let mut resp = match client.get(&download_url).send().await {
            Ok(r) => match r.error_for_status() {
                Ok(ok_r) => ok_r,
                Err(e) => return self.fail(format!("安装包下载失败：{e}")),
            },
            Err(e) => return self.fail(format!("安装包下载失败：{e}")),
        };

        let mut file = match std::fs::File::create(&temp_path) {
            Ok(f) => f,
            Err(e) => return self.fail(format!("无法写入安装包缓存：{e}")),
        };
        let mut hasher = Sha256::new();
        let mut total_written: u64 = 0;
        loop {
            match resp.chunk().await {
                Ok(None) => break,
                Ok(Some(chunk)) => {
                    if let Err(e) = std::io::Write::write_all(&mut file, &chunk) {
                        let _ = std::fs::remove_file(&temp_path);
                        return self.fail(format!("写入更新文件失败：{e}"));
                    }
                    hasher.update(&chunk);
                    total_written += chunk.len() as u64;
                    if let Ok(mut g) = self.inner.lock() {
                        g.downloaded_bytes = total_written;
                    }
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&temp_path);
                    return self.fail(format!("下载中断：{e}"));
                }
            }
        }
        drop(file);

        let actual_sha = hex::encode(hasher.finalize());
        if total_written != exe_entry.size || actual_sha != exe_entry.sha256 {
            let _ = std::fs::remove_file(&temp_path);
            return self.fail("安装包校验失败（SHA-256 或文件大小不匹配）".to_string());
        }
        let _ = std::fs::remove_file(&target_path);
        if let Err(e) = std::fs::rename(&temp_path, &target_path) {
            let _ = std::fs::remove_file(&temp_path);
            return self.fail(format!("保存更新包失败：{e}"));
        }

        if let Ok(mut g) = self.inner.lock() {
            g.status = "downloaded".to_string();
            g.downloaded_installer = Some(target_path.clone());
            g.downloaded_bytes = total_written;
            g.total_bytes = exe_entry.size;
            g.error = None;
        }
        self.prune_stale_installers(Some(&target_path));
        self.state_json()
    }

    pub(crate) fn restart_and_install_with_shutdown<F>(&self, on_shutdown: F) -> Value
    where
        F: FnOnce() + Send + 'static,
    {
        let installer = {
            let g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if g.status != "downloaded" {
                return json!({ "restarted": false, "reason": "当前尚未下载完成新版本安装包。" });
            }
            g.downloaded_installer.clone()
        };
        let Some(installer_path) = installer.filter(|p| p.is_file()) else {
            return json!({ "restarted": false, "reason": "安装包文件不存在，请重新检查更新。" });
        };
        let install_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| {
                std::env::var("LOCALAPPDATA")
                    .map(|l| PathBuf::from(l).join("Programs").join("WeftMate"))
                    .unwrap_or_else(|_| PathBuf::from("."))
            });

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut cmd = std::process::Command::new(&installer_path);
            cmd.arg("/S")
                .arg("/currentuser")
                .arg("/launch")
                .raw_arg(format!("/D={}", install_dir.display()))
                .creation_flags(0x0000_0008); // DETACHED_PROCESS
            if let Err(e) = cmd.spawn() {
                return json!({ "restarted": false, "reason": format!("启动安装程序失败：{e}") });
            }
        }
        std::thread::spawn(move || {
            // Allow HTTP response `{ restarted: true }` to flush cleanly, then run graceful
            // shutdown (tray removal, host stop, single-instance lock release) before exit.
            std::thread::sleep(std::time::Duration::from_millis(250));
            on_shutdown();
            std::thread::sleep(std::time::Duration::from_millis(2000));
            std::process::exit(0);
        });
        json!({ "restarted": true })
    }

    fn fail(&self, msg: String) -> Value {
        if let Ok(mut g) = self.inner.lock() {
            g.status = "error".to_string();
            g.error = Some(msg);
        }
        self.state_json()
    }
}

fn load_channel_from_desktop_config() -> (String, String) {
    let fallback = ("stable".to_string(), DEFAULT_BASE_URL.to_string());
    let Ok(appdata) = std::env::var("APPDATA") else {
        return fallback;
    };
    let path = Path::new(&appdata).join("WeftMate").join("desktop-config.json");
    let Ok(text) = std::fs::read_to_string(path) else {
        return fallback;
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return fallback;
    };
    let ch = v
        .pointer("/updates/channel")
        .and_then(Value::as_str)
        .filter(|s| *s == "stable" || *s == "preview")
        .unwrap_or("stable")
        .to_string();
    let base = v
        .pointer("/updates/baseUrl")
        .and_then(Value::as_str)
        .filter(|s| s.starts_with("https://"))
        .unwrap_or(DEFAULT_BASE_URL)
        .to_string();
    (ch, base)
}

/// Complete the legacy Electron 1.3.1 watchdog handshake (`%APPDATA%\WeftMate\app-recovery\healthy.json`)
/// so upgrading in-place from 1.3.1 → 2.0.0 confirms healthy boot and cleans up the old backup cleanly.
pub(crate) fn signal_legacy_watchdog_healthy(version: &str) {
    let Ok(appdata) = std::env::var("APPDATA") else {
        return;
    };
    let recovery_dir = Path::new(&appdata).join("WeftMate").join("app-recovery");
    let pending_path = recovery_dir.join("pending.json");
    let Ok(raw) = std::fs::read_to_string(&pending_path) else {
        return;
    };
    let Ok(pending) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let next_ver = pending.get("nextVersion").and_then(Value::as_str).unwrap_or("");
    let token = pending.get("token").and_then(Value::as_str).unwrap_or("");
    if next_ver != version || token.is_empty() {
        return;
    }
    let payload = json!({
        "token": token,
        "version": version,
        "pid": std::process::id(),
    });
    let Ok(bytes) = serde_json::to_vec(&payload) else {
        return;
    };
    for name in ["started.json", "healthy.json"] {
        let tmp = recovery_dir.join(format!("{name}.tmp"));
        let dst = recovery_dir.join(name);
        if std::fs::write(&tmp, &bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &dst);
        }
    }
    tracing::info!("signaled legacy 1.3.1 upgrade watchdog healthy for v{version}");
}

fn extract_installer_semver(filename: &str) -> Option<&str> {
    let stem = filename.strip_suffix(".exe")?;
    stem.strip_prefix("M-Weft-Setup-")
        .or_else(|| stem.strip_prefix("Mweft-Setup-"))
        .or_else(|| stem.strip_prefix("WeftMate-Setup-"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prunes_installers_at_or_below_current_version_only() {
        let dir = std::env::temp_dir().join(format!(
            "mweft-upd-prune-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let updates = dir.join("updates");
        std::fs::create_dir_all(&updates).expect("mkdir updates");
        let old_201 = updates.join("M-Weft-Setup-2.0.1.exe");
        let cur_203 = updates.join("M-Weft-Setup-2.0.3.exe");
        let next_204 = updates.join("M-Weft-Setup-2.0.4.exe");
        for f in [&old_201, &cur_203, &next_204] {
            std::fs::write(f, b"stub").expect("write stub");
        }
        let _updater = DesktopUpdater::new(dir.clone(), "2.0.3");
        assert!(!old_201.exists(), "2.0.1 installer should be pruned");
        assert!(!cur_203.exists(), "2.0.3 installer matching running version should be pruned");
        assert!(next_204.exists(), "newer 2.0.4 installer must be preserved");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
