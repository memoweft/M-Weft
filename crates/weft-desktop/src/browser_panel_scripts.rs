//! Compact JS snippets & DOM execution helpers for M-Weft's built-in sidebar WebView2
//! via `Webview::eval_with_callback`.

use base64::Engine;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::Webview;

pub(crate) fn eval_json(wv: &Webview, script: &str, timeout_ms: u64) -> Result<Value, String> {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    wv.eval_with_callback(script.to_string(), move |res| {
        let _ = tx.send(res);
    })
    .map_err(|e| format!("eval_with_callback failed: {e}"))?;
    let raw = rx
        .recv_timeout(Duration::from_millis(timeout_ms))
        .map_err(|_| "browser script timed out".to_string())?;
    let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "raw": raw }));
    if let Value::String(inner) = parsed {
        if let Ok(inner_val) = serde_json::from_str::<Value>(&inner) {
            return Ok(inner_val);
        }
        return Ok(json!({ "text": inner }));
    }
    Ok(parsed)
}

pub(crate) fn capture_region_jpeg(
    region: Option<weft_pilot::ScreenRect>,
    url: &str,
    title: &str,
) -> Result<Value, String> {
    weft_pilot::enable_dpi_awareness();
    let cap = weft_pilot::capture_screen(region, Some(82)).map_err(|e| e.to_string())?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&cap.bytes);
    Ok(json!({
        "ok": true,
        "dataUrl": format!("data:image/jpeg;base64,{b64}"),
        "url": url,
        "title": if title.is_empty() { "网页截图" } else { title },
        "width": cap.width,
        "height": cap.height,
    }))
}

pub(crate) fn exec_agent_dom(wv: &Webview, action: &str, args: &Value) -> Result<(Value, bool), String> {
    match action {
        "agent_snapshot" => Ok((json!({ "channel": "panel", "page": eval_json(wv, snapshot_script(), 3500)? }), false)),
        "agent_read" => Ok((json!({ "channel": "panel", "page": eval_json(wv, read_script(), 3500)? }), false)),
        "agent_click" => {
            let js = click_script(
                args.get("ref").and_then(Value::as_str),
                args.get("selector").and_then(Value::as_str),
                args.get("text").and_then(Value::as_str),
            );
            let res = eval_json(wv, &js, 3500)?;
            std::thread::sleep(Duration::from_millis(320));
            Ok((json!({ "channel": "panel", "result": res }), false))
        }
        "agent_type" => {
            let text = args.get("text").and_then(Value::as_str).unwrap_or("");
            let clear = args.get("clear").and_then(Value::as_bool).unwrap_or(true);
            let press_enter = args.get("pressEnter").and_then(Value::as_bool).unwrap_or(false);
            let js = type_script(
                args.get("ref").and_then(Value::as_str),
                args.get("selector").and_then(Value::as_str),
                text,
                clear,
                press_enter,
            );
            let res = eval_json(wv, &js, 3500)?;
            Ok((json!({ "channel": "panel", "result": res }), press_enter))
        }
        "agent_press" => {
            let key = args.get("key").and_then(Value::as_str).unwrap_or("Enter");
            let res = eval_json(wv, &press_script(key), 3000)?;
            Ok((json!({ "channel": "panel", "result": res }), false))
        }
        "agent_scroll" => {
            let dir = args.get("direction").and_then(Value::as_str).unwrap_or("down");
            let amt = args.get("amount").and_then(Value::as_i64).unwrap_or(600) as i32;
            let res = eval_json(wv, &scroll_script(dir, amt), 3000)?;
            Ok((json!({ "channel": "panel", "result": res }), false))
        }
        other => Err(format!("unsupported DOM action: {other}")),
    }
}

pub(crate) fn snapshot_script() -> &'static str {
    r#"(function () {
  try {
    const out = [];
    const seen = new Set();
    const sel = 'a[href],button,input:not([type="hidden"]),textarea,select,[role="button"],[role="link"],[role="textbox"],[role="searchbox"],[contenteditable="true"]';
    const nodes = document.querySelectorAll(sel);
    let idx = 0;
    for (const el of nodes) {
      if (idx >= 45) break;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      if (r.bottom < 0 || r.top > window.innerHeight * 2.5) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue;
      const label = (
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.innerText ||
        el.value ||
        el.getAttribute('title') ||
        ''
      ).replace(/\s+/g, ' ').trim().slice(0, 72);
      const tag = el.tagName.toLowerCase();
      if (!label && !['input', 'textarea', 'select'].includes(tag)) continue;
      const key = tag + '|' + label + '|' + Math.round(r.left) + '|' + Math.round(r.top);
      if (seen.has(key)) continue;
      seen.add(key);
      idx += 1;
      const refId = 'e' + idx;
      el.setAttribute('data-mweft-ref', refId);
      const item = { ref: refId, tag: tag, text: label };
      const role = el.getAttribute('role');
      if (role) item.role = role;
      if (tag === 'a' && el.href) item.href = String(el.href).slice(0, 140);
      if (tag === 'input' && el.type) item.type = el.type;
      out.push(item);
    }
    const text = String(document.body?.innerText || '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 2600);
    return JSON.stringify({
      ok: true,
      url: String(location.href || ''),
      title: String(document.title || ''),
      elements: out,
      textPreview: text
    });
  } catch (err) {
    return JSON.stringify({ ok: false, error: String(err && err.message || err) });
  }
})()"#
}

pub(crate) fn read_script() -> &'static str {
    r#"(function () {
  try {
    const text = String(document.body?.innerText || '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 9000);
    return JSON.stringify({
      ok: true,
      url: String(location.href || ''),
      title: String(document.title || ''),
      text: text
    });
  } catch (err) {
    return JSON.stringify({ ok: false, error: String(err && err.message || err) });
  }
})()"#
}

pub(crate) fn click_script(
    ref_id: Option<&str>,
    selector: Option<&str>,
    text_hint: Option<&str>,
) -> String {
    let ref_js = serde_json::to_string(&ref_id.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let sel_js = serde_json::to_string(&selector.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let txt_js = serde_json::to_string(&text_hint.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function () {{
  try {{
    const refId = {ref_js}, selector = {sel_js}, textHint = {txt_js};
    let el = null;
    if (refId) el = document.querySelector('[data-mweft-ref="' + refId.replace(/"/g, '') + '"]');
    if (!el && selector) el = document.querySelector(selector);
    if (!el && textHint) {{
      const needle = textHint.trim().toLowerCase();
      for (const n of document.querySelectorAll('a,button,[role="button"],[role="link"],input[type="submit"],label,span,div')) {{
        const t = String(n.innerText || n.getAttribute('aria-label') || n.value || '').trim().toLowerCase();
        if (t && t.includes(needle)) {{ el = n; break; }}
      }}
    }}
    if (!el) return JSON.stringify({{ ok: false, error: 'element not found' }});
    el.scrollIntoView({{ block: 'center', inline: 'center' }});
    el.focus?.();
    el.click();
    return JSON.stringify({{
      ok: true,
      clicked: String(el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 80),
      url: String(location.href || ''),
      title: String(document.title || '')
    }});
  }} catch (err) {{
    return JSON.stringify({{ ok: false, error: String(err && err.message || err) }});
  }}
}})()"#
    )
}

pub(crate) fn type_script(
    ref_id: Option<&str>,
    selector: Option<&str>,
    text: &str,
    clear: bool,
    press_enter: bool,
) -> String {
    let ref_js = serde_json::to_string(&ref_id.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let sel_js = serde_json::to_string(&selector.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let txt_js = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function () {{
  try {{
    const refId = {ref_js}, selector = {sel_js}, val = {txt_js};
    const clear = {clear}, pressEnter = {press_enter};
    let el = null;
    if (refId) el = document.querySelector('[data-mweft-ref="' + refId.replace(/"/g, '') + '"]');
    if (!el && selector) el = document.querySelector(selector);
    if (!el) el = document.activeElement;
    if (!el || el === document.body) {{
      el = document.querySelector('input[type="search"],input[type="text"],input:not([type="hidden"]),textarea,[contenteditable="true"]');
    }}
    if (!el) return JSON.stringify({{ ok: false, error: 'input element not found' }});
    el.scrollIntoView({{ block: 'center' }});
    el.focus();
    if (el.isContentEditable) {{
      if (clear) el.textContent = '';
      el.textContent = (el.textContent || '') + val;
      el.dispatchEvent(new InputEvent('input', {{ bubbles: true, data: val }}));
    }} else {{
      const nextVal = clear ? val : String(el.value || '') + val;
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, nextVal);
      else el.value = nextVal;
      el.dispatchEvent(new Event('input', {{ bubbles: true }}));
      el.dispatchEvent(new Event('change', {{ bubbles: true }}));
    }}
    if (pressEnter) {{
      const evInit = {{ key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }};
      el.dispatchEvent(new KeyboardEvent('keydown', evInit));
      el.dispatchEvent(new KeyboardEvent('keypress', evInit));
      el.dispatchEvent(new KeyboardEvent('keyup', evInit));
      if (el.form) {{
        if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
        else el.form.submit();
      }}
    }}
    return JSON.stringify({{
      ok: true,
      typed: val.slice(0, 80),
      pressEnter: pressEnter,
      url: String(location.href || ''),
      title: String(document.title || '')
    }});
  }} catch (err) {{
    return JSON.stringify({{ ok: false, error: String(err && err.message || err) }});
  }}
}})()"#
    )
}

pub(crate) fn press_script(key: &str) -> String {
    let key_js = serde_json::to_string(key).unwrap_or_else(|_| "\"Enter\"".into());
    format!(
        r#"(function () {{
  try {{
    const key = {key_js};
    const el = document.activeElement || document.body;
    const isEnter = key.toLowerCase() === 'enter';
    const init = {{ key: key, code: key, keyCode: isEnter ? 13 : 0, which: isEnter ? 13 : 0, bubbles: true, cancelable: true }};
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    if (isEnter && el.form) {{
      if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
      else el.form.submit();
    }}
    return JSON.stringify({{ ok: true, key: key, url: String(location.href || '') }});
  }} catch (err) {{
    return JSON.stringify({{ ok: false, error: String(err && err.message || err) }});
  }}
}})()"#
    )
}

pub(crate) fn scroll_script(direction: &str, amount: i32) -> String {
    let dir_js = serde_json::to_string(direction).unwrap_or_else(|_| "\"down\"".into());
    format!(
        r#"(function () {{
  try {{
    const dir = {dir_js}, amt = {amount};
    if (dir === 'top') window.scrollTo({{ top: 0, behavior: 'smooth' }});
    else if (dir === 'bottom') window.scrollTo({{ top: document.body.scrollHeight, behavior: 'smooth' }});
    else window.scrollBy({{ top: dir === 'up' ? -Math.abs(amt) : Math.abs(amt), behavior: 'smooth' }});
    return JSON.stringify({{ ok: true, scrollY: Math.round(window.scrollY), maxScrollY: Math.max(0, document.body.scrollHeight - window.innerHeight) }});
  }} catch (err) {{
    return JSON.stringify({{ ok: false, error: String(err && err.message || err) }});
  }}
}})()"#
    )
}

pub(crate) const TAB_ID: &str = "panel-tab-1";

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct LogicalBounds {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

#[derive(Debug, Clone)]
pub(crate) struct PanelState {
    pub(crate) registered: bool,
    pub(crate) conversation_id: String,
    pub(crate) url: String,
    pub(crate) title: String,
    pub(crate) loading: bool,
    pub(crate) can_go_back: bool,
    pub(crate) can_go_forward: bool,
    pub(crate) detached: bool,
    pub(crate) closed: bool,
    pub(crate) visible: bool,
    pub(crate) has_layout: bool,
    pub(crate) bounds: LogicalBounds,
    pub(crate) agent_busy: bool,
    pub(crate) agent_label: String,
    pub(crate) agent_aborted: bool,
    pub(crate) history_depth: usize,
    pub(crate) history_cursor: usize,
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
            has_layout: false,
            bounds: LogicalBounds::default(),
            agent_busy: false,
            agent_label: String::new(),
            agent_aborted: false,
            history_depth: 0,
            history_cursor: 0,
        }
    }
}

pub(crate) fn should_show_child(st: &PanelState) -> bool {
    st.has_layout
        && st.visible
        && !st.detached
        && !st.closed
        && !st.url.is_empty()
        && st.bounds.width >= 24.0
        && st.bounds.height >= 24.0
}

pub(crate) fn state_to_json(st: &PanelState, auto_open: bool, just_docked: bool) -> Value {
    json!({
        "registered": st.registered, "tabId": TAB_ID, "conversationId": st.conversation_id,
        "url": st.url, "title": if st.title.is_empty() { "新网页" } else { st.title.as_str() },
        "loading": st.loading, "canGoBack": st.can_go_back, "canGoForward": st.can_go_forward,
        "detached": st.detached, "canPopout": true, "closed": st.closed, "visible": st.visible,
        "agentBusy": st.agent_busy, "agentLabel": st.agent_label,
        "agentAutoOpen": auto_open, "justDocked": just_docked,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_webview_never_shows_without_frontend_layout_bounds() {
        let mut st = PanelState::default();
        st.url = "https://www.baidu.com".to_string();
        st.visible = true;
        assert!(!should_show_child(&st));

        st.has_layout = true;
        st.bounds = LogicalBounds { x: 960.0, y: 88.0, width: 480.0, height: 760.0 };
        assert!(should_show_child(&st));

        st.visible = false;
        assert!(!should_show_child(&st));
        st.visible = true;
        st.detached = true;
        assert!(!should_show_child(&st));
        st.detached = false;
        st.bounds.width = 0.0;
        assert!(!should_show_child(&st));
    }
}
