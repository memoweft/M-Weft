#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod browser_panel;
mod browser_panel_scripts;
mod capsule;
mod commands;
mod headless;
mod preload;
mod update_bridge;

use browser_panel::PanelBrowserManager;
use capsule::CapsuleManager;
use commands::*;
use headless::{build_host_config, parse_cli, run_headless_check};
use preload::desktop_preload_bridge_script;
use update_bridge::{signal_legacy_watchdog_healthy, DesktopUpdater};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use weft_host::start_host;

fn main() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .try_init();

    let opts = parse_cli();
    if opts.updated {
        tracing::info!("M-Weft starting after in-place upgrade (--updated)");
    }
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

            let preload = desktop_preload_bridge_script(env!("CARGO_PKG_VERSION"));
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("M-Weft · 织忆")
                .inner_size(1280.0, 820.0)
                .min_inner_size(920.0, 620.0)
                .decorations(false)
                .shadow(true)
                .center()
                .initialization_script(&preload)
                .build()?;

            let browser_panel = Arc::new(PanelBrowserManager::new(
                app.handle().clone(),
                win.clone(),
                data_dir.clone(),
                &base_url,
            ));
            let capsule = Arc::new(CapsuleManager::new(
                app.handle().clone(),
                win.clone(),
                &base_url,
            ));
            capsule.spawn_auto_monitor(host_state.clone());
            let updater = Arc::new(DesktopUpdater::new(
                data_dir.clone(),
                env!("CARGO_PKG_VERSION"),
            ));

            app.manage(DesktopHostState {
                base_url: base_url.clone(),
                data_dir: data_dir.clone(),
                boot_ms,
                host: Mutex::new(Some(host)),
                browser_panel: Some(browser_panel.clone()),
                capsule: Some(capsule.clone()),
            });

            let handler = build_desktop_action_handler(
                win,
                data_dir,
                base_url,
                boot_ms,
                browser_panel,
                capsule,
                updater,
            );
            if let Ok(mut guard) = host_state.desktop_action_handler.lock() {
                *guard = Some(handler);
            }
            signal_legacy_watchdog_healthy(env!("CARGO_PKG_VERSION"));

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if window.label() == "main" {
                    if let Some(state) = window.try_state::<DesktopHostState>() {
                        if let Some(ref bp) = state.browser_panel {
                            bp.close_all();
                        }
                        if let Some(ref cap) = state.capsule {
                            cap.close();
                        }
                        if let Ok(mut guard) = state.host.lock() {
                            if let Some(host) = guard.take() {
                                host.shutdown();
                            }
                        }
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to run M-Weft Rust desktop shell");
}
