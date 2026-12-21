use crate::tools::{check_approval, ToolContext, ToolOutput};
use crate::tools_pilot::save_step_image;
use crate::AgentError;
use base64::Engine;
use serde_json::{json, Value};

pub fn pilot_and_browser_tool_defs() -> Vec<Value> {
    let mut defs = vec![
        json!({
            "type": "function",
            "function": {
                "name": "open_app",
                "description": "Launch or focus any Windows desktop application by display name, Start Menu shortcut, App Path, URI scheme, or executable (e.g. 'cloudmusic', '网易云音乐', 'wechat', 'msedge', 'notepad').",
                "parameters": {
                    "type": "object",
                    "properties": { "app": { "type": "string" } },
                    "required": ["app"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_list_windows",
                "description": "List all visible Windows desktop windows with title, process name, class, PID, HWND, and screen bounds.",
                "parameters": { "type": "object", "properties": {} }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_focus_window",
                "description": "Restore and bring a Windows desktop window to the foreground by window title, process name (e.g. 'cloudmusic', 'msedge'), or window class substring.",
                "parameters": {
                    "type": "object",
                    "properties": { "titleHint": { "type": "string" } },
                    "required": ["titleHint"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_observe",
                "description": "Observe the foreground (or named) Windows app via UI Automation + WinRT OCR. Returns compact numbered [#index] controls, automatically diffs (+/-/~) on repeat calls in the same window to save tokens, and auto-settles after recent UI actions.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "app": { "type": "string", "description": "Optional app/window hint to focus (or launch if not running) before observing." },
                        "full": { "type": "boolean", "description": "Return full element list instead of incremental diff (default false)." },
                        "maxNodes": { "type": "integer" },
                        "withImage": { "type": "boolean", "description": "Attach annotated foreground window JPEG when visual inspection is needed (default false)." }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_capture",
                "description": "Capture a live Windows screenshot (JPEG) overlaid by default with .1~.9 ruler grid and numbered UI/OCR boxes for visual fallback when UIA text is insufficient.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "left": { "type": "integer" },
                        "top": { "type": "integer" },
                        "width": { "type": "integer" },
                        "height": { "type": "integer" },
                        "annotate": { "type": "boolean", "description": "Overlay .1~.9 grid and numbered element boxes (default true)." }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_click",
                "description": "Click a desktop UI control. Strongly prefer elementIndex from the latest desktop_observe snapshot; fall back to screen pixel (x, y) only when visual coordinates are needed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "elementIndex": { "type": "integer", "description": "Preferred: #index from latest desktop_observe." },
                        "x": { "type": "integer", "description": "Fallback screen X coordinate." },
                        "y": { "type": "integer", "description": "Fallback screen Y coordinate." },
                        "right": { "type": "boolean" },
                        "doubleClick": { "type": "boolean" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_type",
                "description": "Enter Unicode text (Chinese/English/multiline) into a desktop control. Uses clipboard-preserving paste by default for CJK/search boxes so IME/autocomplete never corrupts input; optionally clicks elementIndex first, clears existing text, and presses Enter.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "text": { "type": "string" },
                        "elementIndex": { "type": "integer", "description": "Optional: click this #index input control before entering text." },
                        "clear": { "type": "boolean", "description": "Select-all and clear existing text before entry (recommended for search boxes)." },
                        "usePaste": { "type": "boolean", "description": "Paste via clipboard and restore user's clipboard (auto-enabled for CJK, multiline, or clear=true)." },
                        "submit": { "type": "boolean", "description": "Press Enter after entering text (default false)." }
                    },
                    "required": ["text"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_hotkey",
                "description": "Send a keyboard shortcut or key press on Windows (e.g. ['ctrl','s'], ['alt','f4'], ['enter'], ['ctrl','l']).",
                "parameters": {
                    "type": "object",
                    "properties": { "keys": { "type": "array", "items": { "type": "string" } } },
                    "required": ["keys"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_scroll",
                "description": "Scroll mouse wheel over elementIndex (preferred) or screen (x, y). Pass direction ('up'/'down') + pages, or raw delta (positive=up, negative=down).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "elementIndex": { "type": "integer" },
                        "x": { "type": "integer" },
                        "y": { "type": "integer" },
                        "direction": { "type": "string", "enum": ["up", "down"] },
                        "pages": { "type": "integer" },
                        "delta": { "type": "integer" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "request_user_takeover",
                "description": "Hand off control cleanly to the user when blocked by login/QR scan, 2FA, CAPTCHA, password change, payment, or security barrier instead of retrying blindly.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "reason": { "type": "string", "description": "Concise reason user action is required (e.g. 'CAPTCHA', 'login', 'payment')." },
                        "instruction": { "type": "string", "description": "Exact step the user should take before asking to resume." },
                        "app": { "type": "string" }
                    },
                    "required": ["reason", "instruction"]
                }
            }
        }),
    ];
    defs.extend(browser_and_phone_tool_defs());
    defs
}

pub(crate) fn browser_and_phone_tool_defs() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "browser",
                "description": "Control either M-Weft's built-in sidebar collaborative browser (target='panel', visible right inside M-Weft with persistent cookies, DOM click/type/snapshot/read/screenshot) OR the user's real Microsoft Edge/Chrome via CDP (target='external'). Default target='auto' uses 'panel' if the sidebar browser already has a page open, otherwise 'external'. Use target='panel' whenever the user asks to open M-Weft's built-in/sidebar browser or co-browse inside M-Weft.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "target": {
                            "type": "string",
                            "enum": ["auto", "panel", "external"],
                            "description": "'panel' = M-Weft built-in sidebar browser (auto-opens right panel); 'external' = user's Edge/Chrome via CDP; 'auto' = follow active panel or default to external."
                        },
                        "action": {
                            "type": "string",
                            "enum": ["status", "open", "snapshot", "click", "type", "press", "scroll", "read", "screenshot", "back", "forward", "reload"]
                        },
                        "url": { "type": "string" },
                        "ref": { "type": "string", "description": "Element ref from open/snapshot (e.g. 'e1', 'e4')." },
                        "selector": { "type": "string" },
                        "text": { "type": "string" },
                        "clear": { "type": "boolean" },
                        "pressEnter": { "type": "boolean" },
                        "key": { "type": "string" },
                        "direction": { "type": "string", "enum": ["up", "down", "top", "bottom"] },
                        "amount": { "type": "integer" }
                    },
                    "required": ["action"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "phone",
                "description": "Control or query the user's paired Android phone via Phone Bridge (status, list_apps, launch_app, observe_screen, tap, long_press, swipe, type_text, press_key, read_notifications, get_verification_code, get_location, get_health_summary, run).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["status", "run", "list_apps", "launch_app", "observe_screen", "tap", "long_press", "swipe", "type_text", "press_key", "wait", "read_notifications", "get_verification_code", "get_location", "get_health_summary"]
                        },
                        "goal": { "type": "string" },
                        "appName": { "type": "string" },
                        "packageName": { "type": "string" },
                        "ref": { "type": "integer" },
                        "x": { "type": "integer" },
                        "y": { "type": "integer" },
                        "text": { "type": "string" },
                        "key": { "type": "string" },
                        "category": { "type": "string" },
                        "limit": { "type": "integer" },
                        "days": { "type": "integer" }
                    },
                    "required": ["action"]
                }
            }
        }),
    ]
}

pub(crate) async fn exec_browser(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing browser action".into()))?;
    let is_mut = !matches!(action, "status" | "snapshot" | "read" | "screenshot");
    check_approval(ctx, "browser", raw_args, is_mut).await?;

    let target = args
        .get("target")
        .and_then(Value::as_str)
        .unwrap_or("auto");

    let use_panel = if let Some(ref panel) = ctx.browser_panel_handler {
        match target {
            "panel" => true,
            "external" => false,
            _ => {
                // In `auto` mode, follow the sidebar panel if the user already has a page open there.
                if let Ok(st) = panel("status".to_string(), json!({})).await {
                    let has_url = st
                        .get("url")
                        .and_then(Value::as_str)
                        .map(|s| !s.trim().is_empty())
                        .unwrap_or(false);
                    let visible_or_detached = st.get("visible").and_then(Value::as_bool).unwrap_or(false)
                        || st.get("detached").and_then(Value::as_bool).unwrap_or(false);
                    has_url && visible_or_detached
                } else {
                    false
                }
            }
        }
    } else {
        if target == "panel" {
            return Err(AgentError::Tool(
                "M-Weft built-in sidebar browser is unavailable in headless mode; retry with target='external'.".into(),
            ));
        }
        false
    };

    if use_panel {
        return exec_panel_browser(ctx, action, args).await;
    }

    let dd = ctx.data_dir.as_deref();
    match action {
        "status" => {
            let st = weft_pilot::browser_cdp::status(dd).await;
            let panel_st = if let Some(ref panel) = ctx.browser_panel_handler {
                panel("status".to_string(), json!({})).await.ok()
            } else {
                None
            };
            Ok(ToolOutput::plain(
                serde_json::to_string_pretty(&json!({
                    "external": st,
                    "panel": panel_st,
                }))
                .unwrap_or_default(),
            ))
        }
        "open" => {
            let url = args
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing url".into()))?;
            let res = weft_pilot::browser_cdp::open_and_snapshot(dd, url)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string_pretty(&res).unwrap_or_default()))
        }
        "snapshot" => {
            let res = weft_pilot::browser_cdp::snapshot(dd)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string_pretty(&res).unwrap_or_default()))
        }
        "click" => {
            let res = weft_pilot::browser_cdp::click(
                dd,
                args.get("ref").and_then(Value::as_str),
                args.get("selector").and_then(Value::as_str),
                args.get("text").and_then(Value::as_str),
            )
            .await
            .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string(&res).unwrap_or_default()))
        }
        "type" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing text".into()))?;
            let clear = args.get("clear").and_then(Value::as_bool).unwrap_or(true);
            let press_enter = args.get("pressEnter").and_then(Value::as_bool).unwrap_or(false);
            let res = weft_pilot::browser_cdp::type_text(
                dd,
                args.get("ref").and_then(Value::as_str),
                args.get("selector").and_then(Value::as_str),
                text,
                clear,
                press_enter,
            )
            .await
            .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string(&res).unwrap_or_default()))
        }
        "press" => {
            let key = args.get("key").and_then(Value::as_str).unwrap_or("Enter");
            let res = weft_pilot::browser_cdp::press_key(dd, key)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string(&res).unwrap_or_default()))
        }
        "scroll" => {
            let dir = args.get("direction").and_then(Value::as_str).unwrap_or("down");
            let amt = args.get("amount").and_then(Value::as_i64).unwrap_or(600) as i32;
            let res = weft_pilot::browser_cdp::scroll(dd, dir, amt)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string(&res).unwrap_or_default()))
        }
        "read" => {
            let res = weft_pilot::browser_cdp::read_text(dd)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string_pretty(&res).unwrap_or_default()))
        }
        "back" | "forward" | "reload" => {
            let key = match action {
                "back" => "Alt+ArrowLeft",
                "forward" => "Alt+ArrowRight",
                _ => "F5",
            };
            let res = weft_pilot::browser_cdp::press_key(dd, key)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string(&res).unwrap_or_default()))
        }
        "screenshot" => {
            let bytes = weft_pilot::browser_cdp::screenshot_jpeg(dd)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            let saved = save_step_image(ctx, "web", &bytes);
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            Ok(ToolOutput {
                text: json!({ "captured": true, "bytes": bytes.len() }).to_string(),
                file_path: saved.clone(),
                image_path: saved,
                image_data_url: Some(format!("data:image/jpeg;base64,{b64}")),
                is_output_artifact: false,
            })
        }
        other => Err(AgentError::Tool(format!("unsupported browser action: {other}"))),
    }
}

async fn exec_panel_browser(
    ctx: &ToolContext,
    action: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    let panel = ctx
        .browser_panel_handler
        .as_ref()
        .ok_or_else(|| AgentError::Tool("built-in sidebar browser unavailable".into()))?;
    let mut payload = args.as_object().cloned().unwrap_or_default();
    payload.insert("conversationId".to_string(), json!(ctx.conversation_id));
    payload.insert("fromAgent".to_string(), json!(true));
    let mapped = match action {
        "open" => "agent_open",
        "snapshot" => "agent_snapshot",
        "read" => "agent_read",
        "click" => "agent_click",
        "type" => "agent_type",
        "press" => "agent_press",
        "scroll" => "agent_scroll",
        "screenshot" => "screenshot",
        other => other,
    };
    let res = panel(mapped.to_string(), Value::Object(payload))
        .await
        .map_err(AgentError::Tool)?;
    if action == "screenshot" {
        if let Some(data_url) = res.get("dataUrl").and_then(Value::as_str) {
            if let Some((_, b64)) = data_url.split_once(',') {
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                    let saved = save_step_image(ctx, "panel-web", &bytes);
                    return Ok(ToolOutput {
                        text: json!({
                            "channel": "panel",
                            "captured": true,
                            "url": res["url"],
                            "title": res["title"],
                            "bytes": bytes.len(),
                        })
                        .to_string(),
                        file_path: saved.clone(),
                        image_path: saved,
                        image_data_url: Some(data_url.to_string()),
                        is_output_artifact: false,
                    });
                }
            }
        }
    }
    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()),
    ))
}

pub(crate) async fn exec_phone(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing phone action".into()))?
        .to_string();
    let is_mut = !matches!(
        action.as_str(),
        "status"
            | "list_apps"
            | "observe_screen"
            | "read_notifications"
            | "get_verification_code"
            | "get_location"
            | "get_health_summary"
    );
    check_approval(ctx, "phone", raw_args, is_mut).await?;
    let handler = ctx
        .phone_handler
        .as_ref()
        .ok_or_else(|| AgentError::Tool("phone bridge unavailable in current runtime".into()))?;
    let mut fwd = args.as_object().cloned().unwrap_or_default();
    fwd.remove("action");
    let res = handler(action, Value::Object(fwd))
        .await
        .map_err(AgentError::Tool)?;
    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()),
    ))
}
