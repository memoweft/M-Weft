//! Native Tauri 2.13 child-WebView sidebar collaborative browser (`panel-browser`)
//! with persistent isolated cookies, popout/dock window switching, viewport screenshot,
//! and Agent DOM automation via `eval_with_callback`.

use crate::browser_panel_scripts as scripts;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::webview::{PageLoadEvent, WebviewBuilder};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

const CHILD_LABEL: &str = "panel-browser";
const POPOUT_LABEL: &str = "panel-browser-popout";
const TAB_ID: &str = "panel-tab-1";

#[derive(Debug, Clone, Copy)]
struct LogicalBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Default for LogicalBounds {
    fn default() -> Self {
        Self { x: 780.0, y: 92.0, width: 480.0, height: 680.0 }
    }
}

#[derive(Debug, Clone)]
struct PanelState {
    registered: bool,
    conversation_id: String,
    url: String,
    title: String,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
    detached: bool,
    closed: bool,
    visible: bool,
    bounds: LogicalBounds,
    agent_busy: bool,
    agent_label: String,
    agent_aborted: bool,
    history_depth: usize,
    history_cursor: usize,
}

impl Default for PanelState {
    fn default() -> Self {
        Self {
            registered: true,
            conversation_id: String::new(),
            url: String::new(),
            title: String::new(),
            loading: false,
            can_go_back: false,
            can_go_forward: false,
            detached: false,
            closed: false,
            visible: false,
            bounds: LogicalBounds::default(),
            agent_busy: false,
            agent_label: String::new(),
            agent_aborted: false,
            history_depth: 0,
            history_cursor: 0,
        }
    }
}

pub(crate) struct PanelBrowserManager {
    app: AppHandle,
    main_win: WebviewWindow,
    data_dir: PathBuf,
    host_port: u16,
    state: Arc<Mutex<PanelState>>,
    busy_seq: Arc<AtomicU64>,
}

impl PanelBrowserManager {
    pub(crate) fn new(app: AppHandle, main_win: WebviewWindow, data_dir: PathBuf, base_url: &str) -> Self {
        let host_port = Url::parse(base_url).ok().and_then(|u| u.port()).unwrap_or(0);
        Self {
            app,
            main_win,
            data_dir,
            host_port,
            state: Arc::new(Mutex::new(PanelState::default())),
            busy_seq: Arc::new(AtomicU64::new(0)),
        }
    }

    pub(crate) fn close_all(&self) {
        if let Some(pop) = self.app.get_webview_window(POPOUT_LABEL) {
            let _ = pop.close();
        }
        if let Some(wv) = self.app.get_webview(CHILD_LABEL) {
            let _ = wv.hide();
        }
    }

    fn profile_dir(&self) -> PathBuf {
        let dir = self.data_dir.join("browser_webview");
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    fn snapshot_state_json(&self, auto_open: bool, just_docked: bool) -> Value {
        let st = self.state.lock().map(|g| g.clone()).unwrap_or_default();
        state_to_json(&st, auto_open, just_docked)
    }

    fn emit_state(&self, auto_open: bool, just_docked: bool) {
        emit_to_main(&self.main_win, &self.snapshot_state_json(auto_open, just_docked));
    }

    fn active_webview(&self) -> Option<Webview> {
        let detached = self.state.lock().map(|g| g.detached).unwrap_or(false);
        if detached {
            if let Some(pop) = self.app.get_webview_window(POPOUT_LABEL) {
                return Some(pop.as_ref().clone());
            }
        }
        self.app.get_webview(CHILD_LABEL)
    }

    fn normalize_url(&self, raw: &str) -> Result<Url, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("BROWSER_URL_INVALID: empty url".into());
        }
        let with_scheme = if trimmed.contains("://") {
            trimmed.to_string()
        } else if trimmed.starts_with("localhost")
            || trimmed.starts_with("127.0.0.1")
            || trimmed.starts_with("[::1]")
        {
            format!("http://{trimmed}")
        } else {
            format!("https://{trimmed}")
        };
        let parsed = Url::parse(&with_scheme).map_err(|_| "BROWSER_URL_INVALID".to_string())?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("BROWSER_URL_INVALID".into());
        }
        if self.host_port > 0
            && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "::1"))
            && parsed.port() == Some(self.host_port)
        {
            return Err("BROWSER_TARGET_BLOCKED".into());
        }
        Ok(parsed)
    }

    fn ensure_child_webview(&self, initial_url: Url) -> Result<Webview, String> {
        if let Some(wv) = self.app.get_webview(CHILD_LABEL) {
            return Ok(wv);
        }
        let main_window = self.app.get_window("main").ok_or_else(|| "main window not found".to_string())?;
        let bounds = self.state.lock().map(|g| g.bounds).unwrap_or_default();
        let (st_l, main_l) = (self.state.clone(), self.main_win.clone());
        let (st_t, main_t) = (self.state.clone(), self.main_win.clone());

        let builder = WebviewBuilder::new(CHILD_LABEL, WebviewUrl::External(initial_url))
            .data_directory(self.profile_dir())
            .on_page_load(move |_wv, payload| {
                let u = payload.url().to_string();
                let loading = matches!(payload.event(), PageLoadEvent::Started);
                let json_val = {
                    let Ok(mut g) = st_l.lock() else { return };
                    if !u.is_empty() && u != "about:blank" {
                        if g.url != u && loading {
                            g.history_cursor = g.history_cursor.saturating_add(1);
                            g.history_depth = g.history_depth.max(g.history_cursor);
                        }
                        g.url = u;
                    }
                    g.loading = loading;
                    g.can_go_back = g.history_cursor > 1;
                    g.can_go_forward = g.history_cursor < g.history_depth;
                    state_to_json(&g, false, false)
                };
                emit_to_main(&main_l, &json_val);
            })
            .on_document_title_changed(move |_wv, new_title| {
                let json_val = {
                    let Ok(mut g) = st_t.lock() else { return };
                    g.title = new_title;
                    state_to_json(&g, false, false)
                };
                emit_to_main(&main_t, &json_val);
            });

        main_window
            .add_child(
                builder,
                LogicalPosition::new(bounds.x, bounds.y),
                LogicalSize::new(bounds.width.max(240.0), bounds.height.max(240.0)),
            )
            .map_err(|e| format!("failed to create sidebar browser webview: {e}"))
    }

    fn apply_child_layout(&self) {
        let Some(wv) = self.app.get_webview(CHILD_LABEL) else { return };
        let st = self.state.lock().map(|g| g.clone()).unwrap_or_default();
        let show = st.visible && !st.detached && !st.closed && !st.url.is_empty()
            && st.bounds.width >= 24.0 && st.bounds.height >= 24.0;
        if show {
            let rect = Rect {
                position: LogicalPosition::new(st.bounds.x, st.bounds.y).into(),
                size: LogicalSize::new(st.bounds.width, st.bounds.height).into(),
            };
            let _ = wv.set_bounds(rect);
            let _ = wv.show();
        } else {
            let _ = wv.hide();
        }
    }

    fn mark_agent_busy(&self, label: &str, auto_open: bool, conv_id: Option<&str>) {
        let seq = self.busy_seq.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut g) = self.state.lock() {
            if let Some(cid) = conv_id.filter(|s| !s.is_empty()) {
                g.conversation_id = cid.to_string();
            }
            g.agent_busy = true;
            g.agent_label = label.to_string();
            g.agent_aborted = false;
        }
        self.emit_state(auto_open, false);

        let (st_c, seq_c, main_c) = (self.state.clone(), self.busy_seq.clone(), self.main_win.clone());
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(3500));
            if seq_c.load(Ordering::SeqCst) == seq {
                let payload = {
                    let Ok(mut g) = st_c.lock() else { return };
                    if !g.agent_busy { return; }
                    g.agent_busy = false;
                    g.agent_label.clear();
                    state_to_json(&g, false, false)
                };
                emit_to_main(&main_c, &payload);
            }
        });
    }

    fn navigate_internal(&self, raw_url: &str, from_agent: bool, conv_id: Option<&str>) -> Result<Value, String> {
        let parsed = self.normalize_url(raw_url)?;
        let detached = self.state.lock().map(|g| g.detached).unwrap_or(false);
        if let Ok(mut g) = self.state.lock() {
            if let Some(cid) = conv_id.filter(|s| !s.is_empty()) { g.conversation_id = cid.to_string(); }
            g.closed = false;
            g.registered = true;
            g.url = parsed.to_string();
            g.loading = true;
            if g.history_cursor == 0 { g.history_cursor = 1; g.history_depth = 1; }
            if from_agent && !detached { g.visible = true; }
        }
        if from_agent {
            self.mark_agent_busy(&format!("正在打开 {}", parsed.host_str().unwrap_or("网页")), !detached, conv_id);
        }
        if detached {
            if let Some(pop) = self.app.get_webview_window(POPOUT_LABEL) {
                pop.navigate(parsed).map_err(|e| e.to_string())?;
                let _ = pop.set_focus();
            } else {
                let wv = self.ensure_child_webview(parsed.clone())?;
                let _ = wv.navigate(parsed);
            }
        } else if let Some(wv) = self.app.get_webview(CHILD_LABEL) {
            wv.navigate(parsed).map_err(|e| e.to_string())?;
        } else {
            let _ = self.ensure_child_webview(parsed)?;
        }
        self.apply_child_layout();
        self.emit_state(from_agent && !detached, false);
        Ok(self.snapshot_state_json(from_agent && !detached, false))
    }

    fn wait_for_load_settle(&self, max_wait_ms: u64) {
        let deadline = Instant::now() + Duration::from_millis(max_wait_ms);
        std::thread::sleep(Duration::from_millis(450));
        while Instant::now() < deadline {
            if !self.state.lock().map(|g| g.loading).unwrap_or(false) {
                std::thread::sleep(Duration::from_millis(260));
                break;
            }
            std::thread::sleep(Duration::from_millis(120));
        }
    }

    fn detach_popout(&self) -> Result<Value, String> {
        let cur_url = self.state.lock().map(|g| g.url.clone()).unwrap_or_default();
        let target = self
            .normalize_url(&cur_url)
            .unwrap_or_else(|_| Url::parse("https://www.baidu.com").unwrap());
        if let Some(wv) = self.app.get_webview(CHILD_LABEL) { let _ = wv.hide(); }
        if let Some(pop) = self.app.get_webview_window(POPOUT_LABEL) {
            let _ = pop.navigate(target);
            let _ = pop.unminimize();
            let _ = pop.set_focus();
        } else {
            let (st_l, main_l) = (self.state.clone(), self.main_win.clone());
            let (st_t, main_t) = (self.state.clone(), self.main_win.clone());
            let (st_c, main_c) = (self.state.clone(), self.main_win.clone());
            let pop = WebviewWindowBuilder::new(&self.app, POPOUT_LABEL, WebviewUrl::External(target))
                .title("M-Weft · 协同浏览器")
                .inner_size(1120.0, 760.0)
                .data_directory(self.profile_dir())
                .on_page_load(move |_wv, payload| {
                    let u = payload.url().to_string();
                    let loading = matches!(payload.event(), PageLoadEvent::Started);
                    let val = {
                        let Ok(mut g) = st_l.lock() else { return };
                        if !u.is_empty() && u != "about:blank" { g.url = u; }
                        g.loading = loading;
                        state_to_json(&g, false, false)
                    };
                    emit_to_main(&main_l, &val);
                })
                .on_document_title_changed(move |_wv, new_title| {
                    let val = {
                        let Ok(mut g) = st_t.lock() else { return };
                        g.title = new_title;
                        state_to_json(&g, false, false)
                    };
                    emit_to_main(&main_t, &val);
                })
                .build()
                .map_err(|e| format!("failed to open popout browser: {e}"))?;
            pop.on_window_event(move |ev| {
                if matches!(ev, WindowEvent::Destroyed) {
                    let val = {
                        let Ok(mut g) = st_c.lock() else { return };
                        g.detached = false;
                        state_to_json(&g, false, true)
                    };
                    emit_to_main(&main_c, &val);
                }
            });
        }
        if let Ok(mut g) = self.state.lock() { g.detached = true; }
        self.emit_state(false, false);
        Ok(self.snapshot_state_json(false, false))
    }

    fn dock_back(&self) -> Result<Value, String> {
        let cur_url = self.state.lock().map(|g| g.url.clone()).unwrap_or_default();
        if let Some(pop) = self.app.get_webview_window(POPOUT_LABEL) { let _ = pop.close(); }
        if let Ok(mut g) = self.state.lock() { g.detached = false; g.visible = true; }
        if let Ok(parsed) = self.normalize_url(&cur_url) {
            if let Some(wv) = self.app.get_webview(CHILD_LABEL) { let _ = wv.navigate(parsed); }
            else { let _ = self.ensure_child_webview(parsed); }
        }
        self.apply_child_layout();
        self.emit_state(false, true);
        Ok(self.snapshot_state_json(false, true))
    }

    fn capture_viewport_screenshot(&self) -> Result<Value, String> {
        let st = self.state.lock().map(|g| g.clone()).unwrap_or_default();
        let region = if st.detached {
            self.app.get_webview_window(POPOUT_LABEL).and_then(|pop| {
                let pos = pop.inner_position().ok()?;
                let sz = pop.inner_size().ok()?;
                Some(weft_pilot::ScreenRect { left: pos.x, top: pos.y, width: sz.width as i32, height: sz.height as i32 })
            })
        } else {
            let pos = self.main_win.inner_position().map_err(|e| e.to_string())?;
            let scale = self.main_win.scale_factor().unwrap_or(1.0);
            Some(weft_pilot::ScreenRect {
                left: pos.x + (st.bounds.x * scale).round() as i32,
                top: pos.y + (st.bounds.y * scale).round() as i32,
                width: (st.bounds.width * scale).round().max(120.0) as i32,
                height: (st.bounds.height * scale).round().max(120.0) as i32,
            })
        };
        scripts::capture_region_jpeg(region, &st.url, &st.title)
    }

    pub(crate) fn handle_action(&self, args: &Value) -> Result<Value, String> {
        let action = args.get("action").and_then(Value::as_str).unwrap_or("status");
        let conv_id = args.get("conversationId").and_then(Value::as_str);
        match action {
            "status" => Ok(self.snapshot_state_json(false, false)),
            "create" => {
                if let Ok(mut g) = self.state.lock() {
                    g.registered = true;
                    g.closed = false;
                    if let Some(cid) = conv_id.filter(|s| !s.is_empty()) { g.conversation_id = cid.to_string(); }
                }
                Ok(self.snapshot_state_json(false, false))
            }
            "layout" => {
                let visible = args.get("visible").and_then(Value::as_bool).unwrap_or(false);
                if let Ok(mut g) = self.state.lock() {
                    g.visible = visible;
                    if let Some(cid) = conv_id.filter(|s| !s.is_empty()) { g.conversation_id = cid.to_string(); }
                    if let Some(b) = args.get("bounds").and_then(Value::as_object) {
                        let w = b.get("width").and_then(Value::as_f64).unwrap_or(g.bounds.width);
                        let h = b.get("height").and_then(Value::as_f64).unwrap_or(g.bounds.height);
                        if w > 0.0 && h > 0.0 {
                            g.bounds = LogicalBounds {
                                x: b.get("x").and_then(Value::as_f64).unwrap_or(g.bounds.x),
                                y: b.get("y").and_then(Value::as_f64).unwrap_or(g.bounds.y),
                                width: w,
                                height: h,
                            };
                        }
                    }
                }
                self.apply_child_layout();
                Ok(self.snapshot_state_json(false, false))
            }
            "navigate" | "open" => {
                let url = args.get("url").and_then(Value::as_str).unwrap_or("");
                let from_agent = args.get("fromAgent").and_then(Value::as_bool).unwrap_or(false);
                self.navigate_internal(url, from_agent, conv_id)
            }
            "agent_open" => {
                let url = args.get("url").and_then(Value::as_str).unwrap_or("");
                self.navigate_internal(url, true, conv_id)?;
                self.wait_for_load_settle(3200);
                let snap = self.active_webview()
                    .and_then(|wv| scripts::eval_json(&wv, scripts::snapshot_script(), 3500).ok())
                    .unwrap_or_else(|| self.snapshot_state_json(false, false));
                Ok(json!({ "channel": "panel", "state": self.snapshot_state_json(false, false), "page": snap }))
            }
            "agent_snapshot" | "agent_read" | "agent_click" | "agent_type" | "agent_press" | "agent_scroll" => {
                let label = match action {
                    "agent_snapshot" => "正在查看网页结构…",
                    "agent_read" => "正在阅读网页内容…",
                    "agent_click" => "正在点击网页元素…",
                    "agent_type" => "正在网页中输入…",
                    "agent_press" => "正在发送按键…",
                    _ => "正在滚动网页…",
                };
                self.mark_agent_busy(label, false, conv_id);
                let wv = self.active_webview().ok_or_else(|| "sidebar browser has no open page yet".to_string())?;
                let (res, should_settle) = scripts::exec_agent_dom(&wv, action, args)?;
                if should_settle { self.wait_for_load_settle(2200); }
                Ok(res)
            }
            "back" | "forward" => {
                let is_back = action == "back";
                if let Some(wv) = self.active_webview() {
                    let _ = wv.eval(if is_back { "history.back()" } else { "history.forward()" });
                }
                if let Ok(mut g) = self.state.lock() {
                    g.history_cursor = if is_back { g.history_cursor.saturating_sub(1).max(1) } else { (g.history_cursor + 1).min(g.history_depth) };
                    g.can_go_back = g.history_cursor > 1;
                    g.can_go_forward = g.history_cursor < g.history_depth;
                }
                Ok(self.snapshot_state_json(false, false))
            }
            "reload" | "retry" => {
                if let Some(wv) = self.active_webview() {
                    let _ = wv.eval("location.reload()");
                } else {
                    let cur = self.state.lock().map(|g| g.url.clone()).unwrap_or_default();
                    if !cur.is_empty() { return self.navigate_internal(&cur, false, conv_id); }
                }
                Ok(self.snapshot_state_json(false, false))
            }
            "detach" => self.detach_popout(),
            "dock" => self.dock_back(),
            "focusPopout" => {
                if let Some(pop) = self.app.get_webview_window(POPOUT_LABEL) {
                    let _ = pop.unminimize();
                    let _ = pop.set_focus();
                }
                Ok(self.snapshot_state_json(false, false))
            }
            "screenshot" => self.capture_viewport_screenshot(),
            "clearSession" => {
                if let Some(wv) = self.active_webview() { let _ = wv.clear_all_browsing_data(); }
                Ok(self.snapshot_state_json(false, false))
            }
            "abortAgent" => {
                if let Ok(mut g) = self.state.lock() {
                    g.agent_busy = false;
                    g.agent_label.clear();
                    g.agent_aborted = true;
                }
                self.emit_state(false, false);
                Ok(self.snapshot_state_json(false, false))
            }
            "close" => {
                if let Some(wv) = self.app.get_webview(CHILD_LABEL) { let _ = wv.hide(); }
                if let Ok(mut g) = self.state.lock() {
                    g.visible = false;
                    g.agent_busy = false;
                    g.agent_label.clear();
                }
                self.emit_state(false, false);
                Ok(self.snapshot_state_json(false, false))
            }
            other => Err(format!("unsupported browser_panel action: {other}")),
        }
    }
}

fn state_to_json(st: &PanelState, auto_open: bool, just_docked: bool) -> Value {
    json!({
        "registered": st.registered, "tabId": TAB_ID, "conversationId": st.conversation_id,
        "url": st.url, "title": if st.title.is_empty() { "新网页" } else { st.title.as_str() },
        "loading": st.loading, "canGoBack": st.can_go_back, "canGoForward": st.can_go_forward,
        "detached": st.detached, "canPopout": true, "closed": st.closed, "visible": st.visible,
        "agentBusy": st.agent_busy, "agentLabel": st.agent_label,
        "agentAutoOpen": auto_open, "justDocked": just_docked,
    })
}

fn emit_to_main(main_win: &WebviewWindow, payload: &Value) {
    let encoded = serde_json::to_string(payload).unwrap_or_else(|_| "{}".into());
    let _ = main_win.eval(format!("window.__weftEmitBrowserState && window.__weftEmitBrowserState({encoded});"));
}
