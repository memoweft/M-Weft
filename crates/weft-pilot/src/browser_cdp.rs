//! Direct native Microsoft Edge / Google Chrome controller via Chrome DevTools Protocol (CDP).
//! Attaches automatically to an existing Edge/Chrome debug port (9222..9229) or launches
//! a persistent M-Weft browser session reusing local cookies/logins across tasks.

use crate::PilotError;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

static CDP_MSG_ID: AtomicU64 = AtomicU64::new(1);
const DEFAULT_CDP_PORTS: [u16; 6] = [9222, 9223, 9224, 9225, 9229, 9333];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabInfo {
    pub id: String,
    pub title: String,
    pub url: String,
    pub port: u16,
    #[serde(skip_serializing)]
    pub ws_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserStatus {
    pub available: bool,
    pub connected: bool,
    pub engine: String,
    pub binary_path: Option<String>,
    pub active_port: Option<u16>,
    pub profile_dir: Option<String>,
    pub tabs: Vec<BrowserTabInfo>,
}

pub fn detect_browser_binary() -> Option<(String, PathBuf)> {
    let candidates = [
        ("Microsoft Edge", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
        ("Microsoft Edge", r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
        ("Google Chrome", r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        ("Google Chrome", r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
    ];
    for (label, raw) in candidates {
        let p = PathBuf::from(raw);
        if p.is_file() {
            return Some((label.to_string(), p));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let local_edge = Path::new(&local).join(r"Microsoft\Edge\Application\msedge.exe");
        if local_edge.is_file() {
            return Some(("Microsoft Edge".to_string(), local_edge));
        }
        let local_chrome = Path::new(&local).join(r"Google\Chrome\Application\chrome.exe");
        if local_chrome.is_file() {
            return Some(("Google Chrome".to_string(), local_chrome));
        }
    }
    None
}

fn cdp_http_client(timeout_ms: u64) -> Result<reqwest::Client, PilotError> {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .map_err(|e| PilotError::Win32(format!("cdp http client: {e}")))
}

async fn list_tabs_on_port(client: &reqwest::Client, port: u16) -> Vec<BrowserTabInfo> {
    let url = format!("http://127.0.0.1:{port}/json/list");
    let Ok(resp) = client.get(&url).send().await else {
        return Vec::new();
    };
    let Ok(list) = resp.json::<Vec<Value>>().await else {
        return Vec::new();
    };
    list.into_iter()
        .filter(|v| v.get("type").and_then(Value::as_str) == Some("page"))
        .filter_map(|v| {
            let ws_url = v.get("webSocketDebuggerUrl").and_then(Value::as_str)?.to_string();
            Some(BrowserTabInfo {
                id: v.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                title: v.get("title").and_then(Value::as_str).unwrap_or("").to_string(),
                url: v.get("url").and_then(Value::as_str).unwrap_or("").to_string(),
                port,
                ws_url,
            })
        })
        .collect()
}

pub async fn status(data_dir: Option<&Path>) -> BrowserStatus {
    let binary = detect_browser_binary();
    let client = cdp_http_client(250).ok();
    let mut found_tabs = Vec::new();
    let mut active_port = None;
    if let Some(c) = &client {
        for port in DEFAULT_CDP_PORTS {
            let tabs = list_tabs_on_port(c, port).await;
            if !tabs.is_empty() || c.get(format!("http://127.0.0.1:{port}/json/version")).send().await.is_ok() {
                active_port = Some(port);
                found_tabs = tabs;
                break;
            }
        }
    }
    let profile_dir = data_dir.map(|d| d.join("edge-chrome-profile").to_string_lossy().to_string());
    BrowserStatus {
        available: binary.is_some() || active_port.is_some(),
        connected: active_port.is_some(),
        engine: binary.as_ref().map(|(n, _)| n.clone()).unwrap_or_else(|| "Edge/Chrome CDP".to_string()),
        binary_path: binary.map(|(_, p)| p.to_string_lossy().to_string()),
        active_port,
        profile_dir,
        tabs: found_tabs,
    }
}

async fn ensure_tab(data_dir: Option<&Path>, open_url: Option<&str>) -> Result<BrowserTabInfo, PilotError> {
    let st = status(data_dir).await;
    let client = cdp_http_client(4000)?;
    if let Some(port) = st.active_port {
        if let Some(first) = st
            .tabs
            .into_iter()
            .find(|t| !t.url.starts_with("devtools://") && !t.url.starts_with("chrome-extension://"))
        {
            return Ok(first);
        }
        let u = open_url.unwrap_or("about:blank");
        let target = format!("http://127.0.0.1:{port}/json/new?{}", urlencoding_minimal(u));
        for req in [client.put(&target), client.get(&target)] {
            if let Ok(resp) = req.send().await {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(ws) = v.get("webSocketDebuggerUrl").and_then(Value::as_str) {
                        return Ok(BrowserTabInfo {
                            id: v.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                            title: v.get("title").and_then(Value::as_str).unwrap_or("").to_string(),
                            url: u.to_string(),
                            port,
                            ws_url: ws.to_string(),
                        });
                    }
                }
            }
        }
    }

    let (_, bin) = detect_browser_binary().ok_or_else(|| {
        PilotError::Win32("Microsoft Edge / Google Chrome executable not found".to_string())
    })?;
    let profile_dir = data_dir
        .map(|d| d.join("edge-chrome-profile"))
        .unwrap_or_else(|| std::env::temp_dir().join("mweft-edge-profile"));
    let _ = std::fs::create_dir_all(&profile_dir);

    let port = 9222u16;
    let initial = open_url.unwrap_or("about:blank");
    let mut cmd = std::process::Command::new(&bin);
    cmd.args([
        &format!("--remote-debugging-port={port}"),
        &format!("--user-data-dir={}", profile_dir.to_string_lossy()),
        "--no-first-run",
        "--no-default-browser-check",
        initial,
    ]);
    cmd.spawn()?;

    for _ in 0..25 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let tabs = list_tabs_on_port(&client, port).await;
        if let Some(tab) = tabs.into_iter().find(|t| !t.url.starts_with("devtools://")) {
            return Ok(tab);
        }
    }
    Err(PilotError::Win32(
        "Edge/Chrome CDP debugging port 9222 did not become ready in time".to_string(),
    ))
}

fn urlencoding_minimal(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

async fn cdp_send(ws_url: &str, method: &str, params: Value) -> Result<Value, PilotError> {
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_url)
        .await
        .map_err(|e| PilotError::Win32(format!("CDP ws connect failed: {e}")))?;
    let msg_id = CDP_MSG_ID.fetch_add(1, Ordering::Relaxed);
    let payload = json!({ "id": msg_id, "method": method, "params": params });
    ws.send(Message::Text(payload.to_string().into()))
        .await
        .map_err(|e| PilotError::Win32(format!("CDP send failed: {e}")))?;

    let deadline = Duration::from_secs(15);
    let res = tokio::time::timeout(deadline, async {
        while let Some(frame) = ws.next().await {
            let msg = frame.map_err(|e| PilotError::Win32(format!("CDP read error: {e}")))?;
            let text = match msg {
                Message::Text(t) => t.to_string(),
                Message::Close(_) => break,
                _ => continue,
            };
            let Ok(v) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if v.get("id").and_then(Value::as_u64) == Some(msg_id) {
                if let Some(err) = v.get("error") {
                    return Err(PilotError::Win32(format!("CDP error: {err}")));
                }
                return Ok(v.get("result").cloned().unwrap_or_else(|| json!({})));
            }
        }
        Err(PilotError::Win32("CDP socket closed before reply".to_string()))
    })
    .await
    .map_err(|_| PilotError::Win32("CDP command timed out".to_string()))?;

    let _ = ws.close(None).await;
    res
}

async fn cdp_eval(ws_url: &str, expr: &str) -> Result<Value, PilotError> {
    let res = cdp_send(
        ws_url,
        "Runtime.evaluate",
        json!({
            "expression": expr,
            "returnByValue": true,
            "awaitPromise": true,
        }),
    )
    .await?;
    if let Some(exc) = res.get("exceptionDetails") {
        return Err(PilotError::Win32(format!("JS exception: {exc}")));
    }
    Ok(res
        .get("result")
        .and_then(|r| r.get("value"))
        .cloned()
        .unwrap_or(Value::Null))
}

const SNAPSHOT_JS: &str = r#"(() => {
  const sel = 'a,button,input,textarea,select,[role=button],[role=link],[role=tab],[contenteditable=true]';
  const els = Array.from(document.querySelectorAll(sel));
  const items = [];
  for (const el of els) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > window.innerHeight * 1.5) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    const ref = 'e' + (items.length + 1);
    el.setAttribute('data-mweft-ref', ref);
    const label = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    items.push({
      ref,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || '',
      text: label,
      href: el.getAttribute('href') || '',
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2)
    });
    if (items.length >= 80) break;
  }
  return {
    title: document.title || '',
    url: location.href,
    readyState: document.readyState,
    elementCount: items.length,
    elements: items,
    textPreview: (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 2800)
  };
})()"#;

pub async fn open_and_snapshot(data_dir: Option<&Path>, url: &str) -> Result<Value, PilotError> {
    let normalized = if url.starts_with("http://") || url.starts_with("https://") || url.starts_with("file://") {
        url.to_string()
    } else {
        format!("https://{url}")
    };
    let tab = ensure_tab(data_dir, Some(&normalized)).await?;
    let _ = cdp_send(&tab.ws_url, "Page.enable", json!({})).await;
    if tab.url != normalized {
        let _ = cdp_send(&tab.ws_url, "Page.navigate", json!({ "url": normalized })).await?;
    }
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if let Ok(state) = cdp_eval(&tab.ws_url, "document.readyState").await {
            if state.as_str() == Some("complete") || state.as_str() == Some("interactive") {
                break;
            }
        }
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    cdp_eval(&tab.ws_url, SNAPSHOT_JS).await
}

pub async fn snapshot(data_dir: Option<&Path>) -> Result<Value, PilotError> {
    let tab = ensure_tab(data_dir, None).await?;
    cdp_eval(&tab.ws_url, SNAPSHOT_JS).await
}

pub async fn click(
    data_dir: Option<&Path>,
    ref_id: Option<&str>,
    selector: Option<&str>,
    text: Option<&str>,
) -> Result<Value, PilotError> {
    let tab = ensure_tab(data_dir, None).await?;
    let args = json!({ "ref": ref_id, "selector": selector, "text": text });
    let js = format!(
        r#"(() => {{
  const args = {args};
  let el = null;
  if (args.ref) el = document.querySelector(`[data-mweft-ref="${{args.ref}}"]`);
  if (!el && args.selector) el = document.querySelector(args.selector);
  if (!el && args.text) {{
    const t = args.text.trim();
    el = Array.from(document.querySelectorAll('a,button,[role=button],input,span,div')).find(n => (n.innerText || n.value || n.getAttribute('aria-label') || '').includes(t));
  }}
  if (!el) return {{ clicked: false, reason: 'element not found' }};
  el.scrollIntoView({{ block: 'center', inline: 'center' }});
  el.click();
  return {{ clicked: true, tag: el.tagName.toLowerCase(), text: (el.innerText || '').trim().slice(0, 60), url: location.href }};
}})()"#
    );
    cdp_eval(&tab.ws_url, &js).await
}

pub async fn type_text(
    data_dir: Option<&Path>,
    ref_id: Option<&str>,
    selector: Option<&str>,
    text: &str,
    clear: bool,
    press_enter: bool,
) -> Result<Value, PilotError> {
    let tab = ensure_tab(data_dir, None).await?;
    let args = json!({ "ref": ref_id, "selector": selector, "text": text, "clear": clear });
    let js = format!(
        r#"(() => {{
  const args = {args};
  let el = null;
  if (args.ref) el = document.querySelector(`[data-mweft-ref="${{args.ref}}"]`);
  if (!el && args.selector) el = document.querySelector(args.selector);
  if (!el) el = document.querySelector('input:not([type=hidden]),textarea,[contenteditable=true]');
  if (!el) return {{ typed: false, reason: 'input not found' }};
  el.focus();
  if ('value' in el) {{
    const next = args.clear ? args.text : (el.value + args.text);
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
    if (setter) setter.call(el, next); else el.value = next;
    el.dispatchEvent(new Event('input', {{ bubbles: true }}));
    el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  }} else {{
    if (args.clear) el.textContent = '';
    el.textContent += args.text;
    el.dispatchEvent(new Event('input', {{ bubbles: true }}));
  }}
  return {{ typed: true, chars: args.text.length }};
}})()"#
    );
    let mut out = cdp_eval(&tab.ws_url, &js).await?;
    if press_enter && out.get("typed").and_then(Value::as_bool) == Some(true) {
        let _ = press_key(data_dir, "Enter").await;
        if let Some(m) = out.as_object_mut() {
            m.insert("pressedEnter".to_string(), json!(true));
        }
    }
    Ok(out)
}

pub async fn press_key(data_dir: Option<&Path>, key: &str) -> Result<Value, PilotError> {
    let tab = ensure_tab(data_dir, None).await?;
    let k = match key.trim() {
        "Enter" | "Return" | "enter" => "Enter",
        "Escape" | "Esc" | "esc" => "Escape",
        "Tab" | "tab" => "Tab",
        "Backspace" | "backspace" => "Backspace",
        "ArrowDown" | "down" => "ArrowDown",
        "ArrowUp" | "up" => "ArrowUp",
        other => other,
    };
    let vk = match k {
        "Enter" => 13,
        "Escape" => 27,
        "Tab" => 9,
        "Backspace" => 8,
        "ArrowDown" => 40,
        "ArrowUp" => 38,
        _ => 0,
    };
    for kind in ["keyDown", "keyUp"] {
        cdp_send(
            &tab.ws_url,
            "Input.dispatchKeyEvent",
            json!({ "type": kind, "key": k, "windowsVirtualKeyCode": vk }),
        )
        .await?;
    }
    Ok(json!({ "pressed": k }))
}

pub async fn scroll(
    data_dir: Option<&Path>,
    direction: &str,
    amount: i32,
) -> Result<Value, PilotError> {
    let tab = ensure_tab(data_dir, None).await?;
    let dy = if direction.eq_ignore_ascii_case("up") {
        -amount.abs()
    } else {
        amount.abs()
    };
    let js = if direction.eq_ignore_ascii_case("top") {
        "window.scrollTo(0, 0); ({ scrollY: window.scrollY })".to_string()
    } else if direction.eq_ignore_ascii_case("bottom") {
        "window.scrollTo(0, document.body.scrollHeight); ({ scrollY: window.scrollY })".to_string()
    } else {
        format!("window.scrollBy(0, {dy}); ({{ scrollY: window.scrollY }})")
    };
    cdp_eval(&tab.ws_url, &js).await
}

pub async fn read_text(data_dir: Option<&Path>) -> Result<Value, PilotError> {
    let tab = ensure_tab(data_dir, None).await?;
    cdp_eval(
        &tab.ws_url,
        r#"({ title: document.title || '', url: location.href, text: (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 12000) })"#,
    )
    .await
}

pub async fn screenshot_jpeg(data_dir: Option<&Path>) -> Result<Vec<u8>, PilotError> {
    use base64::Engine;
    let tab = ensure_tab(data_dir, None).await?;
    let res = cdp_send(
        &tab.ws_url,
        "Page.captureScreenshot",
        json!({ "format": "jpeg", "quality": 80 }),
    )
    .await?;
    let data = res
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| PilotError::Win32("CDP screenshot returned empty data".to_string()))?;
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| PilotError::Win32(format!("CDP screenshot decode failed: {e}")))
}
