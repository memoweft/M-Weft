//! SkyDive-style transparent, frameless, always-on-top floating capsule HUD (`capsule`)
//! anchored top-center of the primary monitor with automatic show/hide on desktop/browser control.

use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use weft_agent::AgentEvent;
use weft_host::AppState;

const CAPSULE_LABEL: &str = "capsule";
const COMPACT_W: f64 = 346.0;
const COMPACT_H: f64 = 56.0;
const EXPANDED_W: f64 = 414.0;
const EXPANDED_H: f64 = 260.0;
const TOP_MARGIN: f64 = 10.0;

#[derive(Debug, Default, Clone)]
struct CapsuleState {
    visible: bool,
    expanded: bool,
    pinned: bool,
    manual_open: bool,
    user_moved: bool,
}

pub(crate) struct CapsuleManager {
    app: AppHandle,
    main_win: WebviewWindow,
    capsule_url: String,
    state: Arc<Mutex<CapsuleState>>,
    hide_seq: Arc<AtomicU64>,
}

impl CapsuleManager {
    pub(crate) fn new(app: AppHandle, main_win: WebviewWindow, base_url: &str) -> Self {
        let capsule_url = format!("{base_url}/personal/v1/ui/capsule.html");
        Self {
            app,
            main_win,
            capsule_url,
            state: Arc::new(Mutex::new(CapsuleState::default())),
            hide_seq: Arc::new(AtomicU64::new(0)),
        }
    }

    pub(crate) fn close(&self) {
        if let Some(win) = self.app.get_webview_window(CAPSULE_LABEL) {
            let _ = win.close();
        }
    }

    fn center_top_position(&self, width: f64) -> (f64, f64) {
        if let Ok(Some(mon)) = self.main_win.primary_monitor() {
            let scale = mon.scale_factor().max(1.0);
            let mon_pos = mon.position();
            let mon_size = mon.size();
            let mon_x = mon_pos.x as f64 / scale;
            let mon_y = mon_pos.y as f64 / scale;
            let mon_w = mon_size.width as f64 / scale;
            let x = mon_x + ((mon_w - width) / 2.0).max(16.0);
            let y = mon_y + TOP_MARGIN;
            return (x, y);
        }
        (520.0, TOP_MARGIN)
    }

    fn ensure_window(&self) -> Result<WebviewWindow, String> {
        if let Some(win) = self.app.get_webview_window(CAPSULE_LABEL) {
            return Ok(win);
        }
        let parsed = Url::parse(&self.capsule_url).map_err(|e| e.to_string())?;
        let (x, y) = self.center_top_position(COMPACT_W);
        let win = WebviewWindowBuilder::new(&self.app, CAPSULE_LABEL, WebviewUrl::External(parsed))
            .title("M-Weft 悬浮胶囊")
            .inner_size(COMPACT_W, COMPACT_H)
            .position(x, y)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false)
            .resizable(false)
            .focused(false)
            .visible(false)
            .build()
            .map_err(|e| format!("failed to create floating capsule window: {e}"))?;
        Ok(win)
    }

    fn apply_geometry(&self, win: &WebviewWindow, expanded: bool, custom_height: Option<f64>) {
        let w = if expanded { EXPANDED_W } else { COMPACT_W };
        let h = if expanded {
            custom_height.unwrap_or(EXPANDED_H).clamp(150.0, 440.0)
        } else {
            COMPACT_H
        };
        let _ = win.set_size(LogicalSize::new(w, h));
        let user_moved = self.state.lock().map(|g| g.user_moved).unwrap_or(false);
        if !user_moved {
            let (x, y) = self.center_top_position(w);
            let _ = win.set_position(LogicalPosition::new(x, y));
        }
    }

    pub(crate) fn show_capsule(&self, manual: bool) -> Result<Value, String> {
        self.hide_seq.fetch_add(1, Ordering::SeqCst);
        let win = self.ensure_window()?;
        let expanded = {
            let mut g = self.state.lock().map_err(|_| "lock poisoned".to_string())?;
            g.visible = true;
            if manual {
                g.manual_open = true;
            }
            g.expanded
        };
        self.apply_geometry(&win, expanded, None);
        let _ = win.show();
        Ok(self.status_json())
    }

    pub(crate) fn hide_capsule(&self) -> Result<Value, String> {
        self.hide_seq.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut g) = self.state.lock() {
            g.visible = false;
            g.manual_open = false;
            g.expanded = false;
        }
        if let Some(win) = self.app.get_webview_window(CAPSULE_LABEL) {
            let _ = win.hide();
        }
        Ok(self.status_json())
    }

    pub(crate) fn status_json(&self) -> Value {
        let st = self.state.lock().map(|g| g.clone()).unwrap_or_default();
        json!({
            "visible": st.visible,
            "expanded": st.expanded,
            "pinned": st.pinned,
            "manualOpen": st.manual_open,
        })
    }

    pub(crate) fn handle_action(&self, args: &Value) -> Result<Value, String> {
        let action = args.get("action").and_then(Value::as_str).unwrap_or("status");
        match action {
            "status" => Ok(self.status_json()),
            "show" => self.show_capsule(true),
            "hide" => self.hide_capsule(),
            "toggle" => {
                let is_vis = self.state.lock().map(|g| g.visible).unwrap_or(false);
                if is_vis {
                    self.hide_capsule()
                } else {
                    self.show_capsule(true)
                }
            }
            "resize" => {
                let expanded = args.get("expanded").and_then(Value::as_bool).unwrap_or(false);
                let height = args.get("height").and_then(Value::as_f64);
                if let Ok(mut g) = self.state.lock() {
                    g.expanded = expanded;
                }
                if let Some(win) = self.app.get_webview_window(CAPSULE_LABEL) {
                    self.apply_geometry(&win, expanded, height);
                }
                Ok(self.status_json())
            }
            "pin" => {
                let pinned = args.get("pinned").and_then(Value::as_bool).unwrap_or(false);
                if let Ok(mut g) = self.state.lock() {
                    g.pinned = pinned;
                }
                Ok(self.status_json())
            }
            "recenter" => {
                if let Ok(mut g) = self.state.lock() {
                    g.user_moved = false;
                }
                let expanded = self.state.lock().map(|g| g.expanded).unwrap_or(false);
                if let Some(win) = self.app.get_webview_window(CAPSULE_LABEL) {
                    self.apply_geometry(&win, expanded, None);
                }
                Ok(self.status_json())
            }
            "drag" => {
                if let Ok(mut g) = self.state.lock() {
                    g.user_moved = true;
                }
                if let Some(win) = self.app.get_webview_window(CAPSULE_LABEL) {
                    win.start_dragging().map_err(|e| e.to_string())?;
                }
                Ok(self.status_json())
            }
            "focus_main" => {
                let _ = self.main_win.unminimize();
                let _ = self.main_win.show();
                let _ = self.main_win.set_focus();
                Ok(json!({ "focused": true }))
            }
            other => Err(format!("unsupported capsule_control action: {other}")),
        }
    }

    /// Background monitor: auto-surfaces the floating capsule whenever M-Weft controls
    /// the desktop/browser OR runs in the background while the main window is unfocused/minimized,
    /// then auto-hides ~6.5s after completion unless pinned or opened manually.
    pub(crate) fn spawn_auto_monitor(self: &Arc<Self>, host_state: Arc<AppState>) {
        let mgr = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut rx = host_state.agent.subscribe();
            loop {
                let ev = match rx.recv().await {
                    Ok(ev) => ev,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };
                match ev {
                    AgentEvent::RunStarted { .. } => {
                        let main_bg = !mgr.main_win.is_focused().unwrap_or(true)
                            || mgr.main_win.is_minimized().unwrap_or(false);
                        if main_bg {
                            let m = Arc::clone(&mgr);
                            let _ = tokio::task::spawn_blocking(move || m.show_capsule(false)).await;
                        }
                    }
                    AgentEvent::ToolStarted { ref tool, .. }
                        if tool.starts_with("desktop_") || tool == "open_app" || tool == "browser" =>
                    {
                        let m = Arc::clone(&mgr);
                        let _ = tokio::task::spawn_blocking(move || m.show_capsule(false)).await;
                    }
                    AgentEvent::RunFinished { .. }
                    | AgentEvent::RunCancelled { .. }
                    | AgentEvent::RunError { .. } => {
                        let seq = mgr.hide_seq.fetch_add(1, Ordering::SeqCst) + 1;
                        let m = Arc::clone(&mgr);
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(6500)).await;
                            if m.hide_seq.load(Ordering::SeqCst) != seq {
                                return;
                            }
                            let should_keep = m
                                .state
                                .lock()
                                .map(|g| g.pinned || g.manual_open || g.expanded)
                                .unwrap_or(false);
                            if !should_keep {
                                let _ = tokio::task::spawn_blocking(move || m.hide_capsule()).await;
                            }
                        });
                    }
                    _ => {}
                }
            }
        });
    }
}
