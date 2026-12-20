//! Desktop GUI automation (`weft-pilot` UIA + WinRT OCR + SoM grid), native Edge/Chrome CDP browser,
//! and Android Phone Bridge tool executors.

use crate::tools::{check_approval, ToolContext, ToolOutput};
use crate::tools_browser_phone::{browser_and_phone_tool_defs, exec_browser, exec_phone};
use crate::AgentError;
use base64::Engine;
use serde_json::{json, Value};
use uuid::Uuid;
use weft_pilot::ScreenRect;

pub fn pilot_and_browser_tool_defs() -> Vec<Value> {
    let mut defs = vec![
        json!({
            "type": "function",
            "function": {
                "name": "open_app",
                "description": "Launch or focus any Windows desktop application by alias, Start Menu shortcut, App Path, URI scheme, or executable (e.g. '网易云音乐', 'cloudmusic', '微信', 'wechat', 'msedge', 'chrome', 'notepad', 'calc', 'explorer').",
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
                "description": "List all visible Windows desktop windows with title, class, PID, HWND, and screen bounds.",
                "parameters": { "type": "object", "properties": {} }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_focus_window",
                "description": "Restore and forcefully bring a Windows desktop window to the foreground by window title, process executable name (e.g. 'cloudmusic', 'msedge', 'wechat'), or window class substring.",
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
                "name": "desktop_capture",
                "description": "Capture a live Windows screen screenshot (JPEG) overlaid by default with normalized .1~.9 ruler grid and numbered UI/OCR bounding boxes for visual inspection (not saved as user deliverable).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "left": { "type": "integer" },
                        "top": { "type": "integer" },
                        "width": { "type": "integer" },
                        "height": { "type": "integer" },
                        "annotate": { "type": "boolean", "description": "Overlay .1~.9 coordinate grid and element boxes (default true)." }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_observe",
                "description": "Inspect the foreground Windows window via UI Automation + automatic WinRT OCR fallback, returning clickable screen pixel centers (x, y) and optionally attaching an annotated visual screenshot.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "maxNodes": { "type": "integer" },
                        "withImage": { "type": "boolean", "description": "Also capture annotated foreground window JPEG with element boxes." }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_click",
                "description": "Click screen pixel coordinates (x, y) on Windows.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "x": { "type": "integer" },
                        "y": { "type": "integer" },
                        "right": { "type": "boolean" },
                        "doubleClick": { "type": "boolean" }
                    },
                    "required": ["x", "y"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_type",
                "description": "Type Unicode text (Chinese or English) into the focused Windows control. Set clear=true when replacing existing text or search-box placeholders.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "text": { "type": "string" },
                        "clear": { "type": "boolean", "description": "Send Ctrl+A and Backspace before typing (recommended for search bars)." }
                    },
                    "required": ["text"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "desktop_hotkey",
                "description": "Send a keyboard shortcut or key press on Windows (e.g. ['ctrl','s'], ['alt','f4'], ['enter'], ['ctrl','a']).",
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
                "description": "Scroll mouse wheel at (x, y) on Windows (positive delta = up, negative delta = down, e.g. -360).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "x": { "type": "integer" },
                        "y": { "type": "integer" },
                        "delta": { "type": "integer" }
                    },
                    "required": ["x", "y", "delta"]
                }
            }
        }),
    ];
    defs.extend(browser_and_phone_tool_defs());
    defs
}

pub(crate) fn save_step_image(ctx: &ToolContext, prefix: &str, bytes: &[u8]) -> Option<String> {
    let base_dir = ctx.data_dir.as_ref()?;
    let img_dir = base_dir.join("step_images");
    let _ = std::fs::create_dir_all(&img_dir);
    let file_path = img_dir.join(format!("{prefix}-{}.jpg", Uuid::new_v4().simple()));
    std::fs::write(&file_path, bytes)
        .ok()
        .map(|_| file_path.to_string_lossy().to_string())
}

pub async fn execute_pilot_tool(
    ctx: &ToolContext,
    name: &str,
    raw_args: &str,
    args: &Value,
) -> Option<Result<ToolOutput, AgentError>> {
    match name {
        "open_app" => Some(exec_open_app(ctx, raw_args, args).await),
        "desktop_list_windows" => Some(exec_list_windows().await),
        "desktop_focus_window" => Some(exec_focus_window(ctx, raw_args, args).await),
        "desktop_capture" => Some(exec_capture(ctx, args).await),
        "desktop_observe" => Some(exec_observe(ctx, args).await),
        "desktop_click" => Some(exec_click(ctx, raw_args, args).await),
        "desktop_type" => Some(exec_type(ctx, raw_args, args).await),
        "desktop_hotkey" => Some(exec_hotkey(ctx, raw_args, args).await),
        "desktop_scroll" => Some(exec_scroll(ctx, raw_args, args).await),
        "browser" => Some(exec_browser(ctx, raw_args, args).await),
        "phone" => Some(exec_phone(ctx, raw_args, args).await),
        _ => None,
    }
}

async fn exec_open_app(ctx: &ToolContext, raw_args: &str, args: &Value) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "open_app", raw_args, true).await?;
    let app = args
        .get("app")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing app".into()))?
        .to_string();
    let launched = tokio::task::spawn_blocking(move || weft_pilot::launch_app(&app))
        .await
        .map_err(|e| AgentError::Tool(e.to_string()))?
        .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(format!("launched {launched}")))
}

async fn exec_list_windows() -> Result<ToolOutput, AgentError> {
    let wins = tokio::task::spawn_blocking(weft_pilot::list_visible_windows)
        .await
        .map_err(|e| AgentError::Tool(e.to_string()))?
        .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&json!({ "count": wins.len(), "windows": wins }))
            .unwrap_or_default(),
    ))
}

async fn exec_focus_window(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "desktop_focus_window", raw_args, true).await?;
    let hint = args
        .get("titleHint")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing titleHint".into()))?
        .to_string();
    let focused = tokio::task::spawn_blocking(move || weft_pilot::focus_window_by_hint(&hint))
        .await
        .map_err(|e| AgentError::Tool(e.to_string()))?
        .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(match focused {
        Some(w) => serde_json::to_string(&json!({ "focused": true, "window": w })).unwrap_or_default(),
        None => json!({ "focused": false, "reason": "no matching visible window" }).to_string(),
    }))
}

async fn exec_capture(ctx: &ToolContext, args: &Value) -> Result<ToolOutput, AgentError> {
    let region = match (
        args.get("left").and_then(Value::as_i64),
        args.get("top").and_then(Value::as_i64),
        args.get("width").and_then(Value::as_i64),
        args.get("height").and_then(Value::as_i64),
    ) {
        (Some(l), Some(t), Some(w), Some(h)) if w > 0 && h > 0 => Some(ScreenRect {
            left: l as i32,
            top: t as i32,
            width: w as i32,
            height: h as i32,
        }),
        _ => None,
    };
    let annotate = args.get("annotate").and_then(Value::as_bool).unwrap_or(true);
    let (cap, origin, sx, sy, elements_count) = tokio::task::spawn_blocking(move || {
        if annotate {
            let snap = weft_pilot::observe_ui_tree(60).ok();
            let nodes = snap.map(|s| s.nodes).unwrap_or_default();
            let ncount = nodes.len();
            let (cap, origin, sx, sy) =
                weft_pilot::capture_screen_annotated(region, &nodes, true, 78)?;
            Ok::<_, weft_pilot::PilotError>((cap, origin, sx, sy, ncount))
        } else {
            let cap = weft_pilot::capture_screen(region, Some(78))?;
            let rect = region.unwrap_or_else(weft_pilot::get_virtual_screen_bounds);
            Ok((cap, rect, 1.0, 1.0, 0))
        }
    })
    .await
    .map_err(|e| AgentError::Tool(e.to_string()))?
    .map_err(|e| AgentError::Tool(e.to_string()))?;

    let saved_img_path = save_step_image(ctx, "cap", &cap.bytes);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&cap.bytes);
    let data_url = format!("data:image/jpeg;base64,{b64}");

    Ok(ToolOutput {
        text: json!({
            "captured": true,
            "width": cap.width,
            "height": cap.height,
            "screenOrigin": origin,
            "scaleX": sx,
            "scaleY": sy,
            "annotatedElements": elements_count,
            "note": "Use screen coords directly when clicking desktop_observe elements; image has .1~.9 ruler grid.",
            "elapsedMs": cap.elapsed_ms,
        })
        .to_string(),
        file_path: saved_img_path.clone(),
        image_path: saved_img_path,
        image_data_url: Some(data_url),
        is_output_artifact: false, // Intermediate screenshots belong in timeline, never deliverable clutter!
    })
}

async fn exec_observe(ctx: &ToolContext, args: &Value) -> Result<ToolOutput, AgentError> {
    let max_nodes = args.get("maxNodes").and_then(Value::as_u64).unwrap_or(80) as usize;
    let with_image = args.get("withImage").and_then(Value::as_bool).unwrap_or(false);
    let (tree, opt_cap) = tokio::task::spawn_blocking(move || {
        let tree = weft_pilot::observe_ui_tree(max_nodes)?;
        let cap = if with_image {
            let region = tree
                .window
                .as_ref()
                .filter(|w| w.rect.width > 40 && w.rect.height > 40)
                .map(|w| w.rect);
            weft_pilot::capture_screen_annotated(region, &tree.nodes, true, 78).ok()
        } else {
            None
        };
        Ok::<_, weft_pilot::PilotError>((tree, cap))
    })
    .await
    .map_err(|e| AgentError::Tool(e.to_string()))?
    .map_err(|e| AgentError::Tool(e.to_string()))?;

    let mut image_path = None;
    let mut image_data_url = None;
    if let Some((cap, _, _, _)) = opt_cap {
        image_path = save_step_image(ctx, "obs", &cap.bytes);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&cap.bytes);
        image_data_url = Some(format!("data:image/jpeg;base64,{b64}"));
    }

    Ok(ToolOutput {
        text: serde_json::to_string(&tree).unwrap_or_default(),
        file_path: None,
        image_path,
        image_data_url,
        is_output_artifact: false,
    })
}

async fn exec_click(ctx: &ToolContext, raw_args: &str, args: &Value) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "desktop_click", raw_args, true).await?;
    let x = args.get("x").and_then(Value::as_i64).ok_or_else(|| AgentError::Tool("missing x".into()))? as i32;
    let y = args.get("y").and_then(Value::as_i64).ok_or_else(|| AgentError::Tool("missing y".into()))? as i32;
    let right = args.get("right").and_then(Value::as_bool).unwrap_or(false);
    let dbl = args.get("doubleClick").and_then(Value::as_bool).unwrap_or(false);
    tokio::task::spawn_blocking(move || weft_pilot::click_at(x, y, right, dbl))
        .await
        .map_err(|e| AgentError::Tool(e.to_string()))?
        .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(format!("clicked ({x}, {y})")))
}

async fn exec_type(ctx: &ToolContext, raw_args: &str, args: &Value) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "desktop_type", raw_args, true).await?;
    let text = args.get("text").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing text".into()))?.to_string();
    let clear = args.get("clear").and_then(Value::as_bool).unwrap_or(false);
    let count = text.chars().count();
    tokio::task::spawn_blocking(move || {
        if clear {
            let _ = weft_pilot::send_hotkey(&["ctrl".to_string(), "a".to_string()]);
            std::thread::sleep(std::time::Duration::from_millis(25));
            let _ = weft_pilot::send_hotkey(&["backspace".to_string()]);
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        weft_pilot::type_unicode_text(&text)
    })
    .await
    .map_err(|e| AgentError::Tool(e.to_string()))?
    .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(format!("typed {count} chars")))
}

async fn exec_hotkey(ctx: &ToolContext, raw_args: &str, args: &Value) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "desktop_hotkey", raw_args, true).await?;
    let keys: Vec<String> = args
        .get("keys")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    if keys.is_empty() {
        return Err(AgentError::Tool("missing keys array".into()));
    }
    let joined = keys.join("+");
    tokio::task::spawn_blocking(move || weft_pilot::send_hotkey(&keys))
        .await
        .map_err(|e| AgentError::Tool(e.to_string()))?
        .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(format!("sent hotkey {joined}")))
}

async fn exec_scroll(ctx: &ToolContext, raw_args: &str, args: &Value) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "desktop_scroll", raw_args, true).await?;
    let x = args.get("x").and_then(Value::as_i64).unwrap_or(600) as i32;
    let y = args.get("y").and_then(Value::as_i64).unwrap_or(500) as i32;
    let delta = args.get("delta").and_then(Value::as_i64).unwrap_or(-240) as i32;
    tokio::task::spawn_blocking(move || weft_pilot::scroll_at(x, y, delta))
        .await
        .map_err(|e| AgentError::Tool(e.to_string()))?
        .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(format!("scrolled delta={delta} at ({x}, {y})")))
}
