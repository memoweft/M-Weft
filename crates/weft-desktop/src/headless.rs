use std::path::{Path, PathBuf};
use std::time::Instant;
use weft_host::{start_host, HostConfig};

pub(crate) struct CliOpts {
    pub(crate) headless: bool,
    pub(crate) headless_check: bool,
    pub(crate) start_in_tray: bool,
    pub(crate) port: u16,
    pub(crate) explicit_port: bool,
    pub(crate) data_dir: Option<PathBuf>,
    pub(crate) ui_root: Option<PathBuf>,
    pub(crate) ui_core_root: Option<PathBuf>,
    pub(crate) report_file: Option<PathBuf>,
    pub(crate) desktop_config: Option<PathBuf>,
    pub(crate) updated: bool,
}

fn find_asset_dir_any(candidates: &[&str]) -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            roots.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(2).take(6) {
            roots.push(ancestor.to_path_buf());
        }
    }
    for root in &roots {
        for rel in candidates {
            let cand = root.join(rel);
            if cand.is_dir() {
                return Some(cand);
            }
        }
    }
    None
}

fn read_desktop_config_json(explicit: Option<&Path>) -> Option<serde_json::Value> {
    let path = if let Some(p) = explicit {
        p.to_path_buf()
    } else if let Ok(appdata) = std::env::var("APPDATA") {
        Path::new(&appdata).join("WeftMate").join("desktop-config.json")
    } else {
        return None;
    };
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn port_is_bindable(port: u16) -> bool {
    port > 0 && std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

pub(crate) fn configured_access_port(opts: &CliOpts) -> Option<u16> {
    if opts.explicit_port && opts.port > 0 {
        return Some(opts.port);
    }
    let desktop_cfg = read_desktop_config_json(opts.desktop_config.as_deref());
    desktop_cfg
        .as_ref()
        .and_then(|v| v.get("accessPort"))
        .and_then(|v| v.as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p > 0)
}

fn wait_for_bindable_port(port: u16, max_wait_ms: u64) -> bool {
    if port_is_bindable(port) {
        return true;
    }
    if max_wait_ms == 0 {
        return false;
    }
    let deadline = Instant::now() + std::time::Duration::from_millis(max_wait_ms);
    while Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(150));
        if port_is_bindable(port) {
            return true;
        }
    }
    false
}

fn default_data_dir(desktop_cfg: Option<&serde_json::Value>) -> PathBuf {
    if let Some(dir) = desktop_cfg
        .and_then(|v| v.get("dataDirectory"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return PathBuf::from(dir);
    }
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

pub(crate) fn parse_cli() -> CliOpts {
    let args: Vec<String> = std::env::args().collect();
    let mut opts = CliOpts {
        headless: false,
        headless_check: false,
        start_in_tray: false,
        port: 0,
        explicit_port: false,
        data_dir: None,
        ui_root: None,
        ui_core_root: None,
        report_file: None,
        desktop_config: None,
        updated: false,
    };
    let mut i = 1;
    while i < args.len() {
        let arg = args[i].as_str();
        if let Some(cfg) = arg.strip_prefix("--desktop-config=") {
            if !cfg.trim().is_empty() {
                opts.desktop_config = Some(PathBuf::from(cfg.trim()));
            }
            i += 1;
            continue;
        }
        match arg {
            "--headless" => opts.headless = true,
            "--headless-check" => opts.headless_check = true,
            "--start-in-tray" => opts.start_in_tray = true,
            "--updated" => opts.updated = true,
            "--desktop-config" => {
                if let Some(val) = args.get(i + 1) {
                    opts.desktop_config = Some(PathBuf::from(val));
                    i += 1;
                }
            }
            "--port" => {
                if let Some(val) = args.get(i + 1) {
                    if let Ok(p) = val.parse::<u16>() {
                        opts.port = p;
                        opts.explicit_port = true;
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

pub(crate) fn resolve_data_dir(opts: &CliOpts) -> PathBuf {
    if let Some(dir) = &opts.data_dir {
        return dir.clone();
    }
    let desktop_cfg = read_desktop_config_json(opts.desktop_config.as_deref());
    default_data_dir(desktop_cfg.as_ref())
}

pub(crate) fn build_host_config(opts: &CliOpts) -> HostConfig {
    let desktop_cfg = read_desktop_config_json(opts.desktop_config.as_deref());
    let wait_ms = if opts.updated { 3000 } else { 0 };
    let resolved_port = if opts.explicit_port {
        opts.port
    } else if let Some(cfg_port) = desktop_cfg
        .as_ref()
        .and_then(|v| v.get("accessPort"))
        .and_then(|v| v.as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| wait_for_bindable_port(p, wait_ms))
    {
        cfg_port
    } else {
        0
    };
    HostConfig {
        bind_addr: format!("127.0.0.1:{resolved_port}"),
        data_dir: opts
            .data_dir
            .clone()
            .unwrap_or_else(|| default_data_dir(desktop_cfg.as_ref())),
        ui_root: opts.ui_root.clone().or_else(|| {
            find_asset_dir_any(&[
                "resources/personal-access-ui",
                "personal-access-ui",
                "src/personal-access-ui",
            ])
        }),
        ui_core_root: opts.ui_core_root.clone().or_else(|| {
            find_asset_dir_any(&["resources/ui-core", "ui-core", "src/ui-core"])
        }),
        default_owner_id: "owner-local-default".to_string(),
    }
}

pub(crate) fn run_headless_server(opts: &CliOpts) -> anyhow::Result<()> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let config = build_host_config(opts);
    rt.block_on(async move {
        let host = start_host(config).await?;
        tracing::info!("M-Weft headless host listening on {}", host.base_url());
        let _ = tokio::signal::ctrl_c().await;
        host.shutdown();
        Ok::<_, anyhow::Error>(())
    })
}

pub(crate) fn run_headless_check(opts: &CliOpts) -> anyhow::Result<()> {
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
