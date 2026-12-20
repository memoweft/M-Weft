use std::path::{Path, PathBuf};
use std::time::Instant;
use weft_host::{start_host, HostConfig};

pub(crate) struct CliOpts {
    pub(crate) headless_check: bool,
    pub(crate) port: u16,
    pub(crate) data_dir: Option<PathBuf>,
    pub(crate) ui_root: Option<PathBuf>,
    pub(crate) ui_core_root: Option<PathBuf>,
    pub(crate) report_file: Option<PathBuf>,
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

pub(crate) fn parse_cli() -> CliOpts {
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

pub(crate) fn build_host_config(opts: &CliOpts) -> HostConfig {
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
