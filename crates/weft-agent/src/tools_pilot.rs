//! Desktop GUI automation (`weft-pilot` UIA diff + `elementIndex` + clipboard-safe paste + WinRT OCR + SoM grid),
//! user takeover handoff, native Edge/Chrome CDP browser, and Android Phone Bridge tool executors.

use crate::tools::{check_approval, ToolContext, ToolOutput};
use crate::tools_browser_phone::{exec_browser, exec_phone};
use crate::AgentError;
use base64::Engine;
use serde_json::{json, Value};
use uuid::Uuid;
use weft_pilot::observe_diff::{
    mark_action_performed, record_and_format_observe, resolve_element_center,
    settle_if_recent_action,
};
use weft_pilot::ScreenRect;

pub use crate::tools_browser_phone::pilot_and_browser_tool_defs;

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
        "request_user_takeover" => Some(exec_user_takeover(args)),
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
    let launched = tokio::task::spawn_blocking(move || {
        let res = weft_pilot::launch_app(&app);
        mark_action_performed();
        res
    })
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
    let mut lines = vec![format!("Visible windows ({}):", wins.len())];
    for w in &wins {
        lines.push(format!(
            "- \"{}\" | proc={} | hwnd={} | rect={},{} {}x{}",
            w.title.replace('\n', " ").trim(),
            w.process_name,
            w.hwnd,
            w.rect.left,
            w.rect.top,
            w.rect.width,
            w.rect.height
        ));
    }
    Ok(ToolOutput::plain(lines.join("\n")))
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
    let focused = tokio::task::spawn_blocking(move || {
        let res = weft_pilot::focus_window_by_hint(&hint);
        mark_action_performed();
        res
    })
    .await
    .map_err(|e| AgentError::Tool(e.to_string()))?
    .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(match focused {
        Some(w) => format!(
            "focused \"{}\" (proc={}, hwnd={}, rect={},{} {}x{})",
            w.title, w.process_name, w.hwnd, w.rect.left, w.rect.top, w.rect.width, w.rect.height
        ),
        None => "focused=false (no matching visible window; try open_app or desktop_list_windows)".to_string(),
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
        settle_if_recent_action(350);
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
            "note": "Prefer desktop_click(elementIndex=...) from desktop_observe; image has .1~.9 ruler grid for coordinate fallback.",
            "elapsedMs": cap.elapsed_ms,
        })
        .to_string(),
        file_path: saved_img_path.clone(),
        image_path: saved_img_path,
        image_data_url: Some(data_url),
        is_output_artifact: false,
    })
}

async fn exec_observe(ctx: &ToolContext, args: &Value) -> Result<ToolOutput, AgentError> {
    let app_hint = args
        .get("app")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let full = args.get("full").and_then(Value::as_bool).unwrap_or(false);
    let max_nodes = args.get("maxNodes").and_then(Value::as_u64).unwrap_or(80) as usize;
    let with_image = args.get("withImage").and_then(Value::as_bool).unwrap_or(false);

    if let Some(ref hint) = app_hint {
        check_approval(ctx, "desktop_focus_window", hint, true).await?;
    }

    let (formatted, opt_cap) = tokio::task::spawn_blocking(move || {
        if let Some(hint) = app_hint {
            let focused = weft_pilot::focus_window_by_hint(&hint).ok().flatten();
            if focused.is_none() {
                let _ = weft_pilot::launch_app(&hint);
                std::thread::sleep(std::time::Duration::from_millis(900));
                let _ = weft_pilot::focus_window_by_hint(&hint);
            } else {
                std::thread::sleep(std::time::Duration::from_millis(180));
            }
        } else {
            settle_if_recent_action(450);
        }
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
        let text = record_and_format_observe(&tree, full);
        Ok::<_, weft_pilot::PilotError>((text, cap))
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
        text: formatted,
        file_path: None,
        image_path,
        image_data_url,
        is_output_artifact: false,
    })
}

fn resolve_target_coords(args: &Value) -> Result<(i32, i32, String), AgentError> {
    if let Some(idx) = args.get("elementIndex").and_then(Value::as_u64) {
        let idx = idx as usize;
        let (x, y, label) = resolve_element_center(idx).ok_or_else(|| {
            AgentError::Tool(format!(
                "elementIndex #{idx} not found in latest observe cache; call desktop_observe(full=true) first"
            ))
        })?;
        return Ok((x, y, format!("[#{idx}] {label} at ({x}, {y})")));
    }
    let x = args
        .get("x")
        .and_then(Value::as_i64)
        .ok_or_else(|| AgentError::Tool("provide elementIndex or (x, y)".into()))? as i32;
    let y = args
        .get("y")
        .and_then(Value::as_i64)
        .ok_or_else(|| AgentError::Tool("provide elementIndex or (x, y)".into()))? as i32;
    Ok((x, y, format!("({x}, {y})")))
}

async fn exec_click(ctx: &ToolContext, raw_args: &str, args: &Value) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "desktop_click", raw_args, true).await?;
    let (x, y, desc) = resolve_target_coords(args)?;
    let right = args.get("right").and_then(Value::as_bool).unwrap_or(false);
    let dbl = args.get("doubleClick").and_then(Value::as_bool).unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let res = weft_pilot::click_at(x, y, right, dbl);
        mark_action_performed();
        res
    })
    .await
    .map_err(|e| AgentError::Tool(e.to_string()))?
    .map_err(|e| AgentError::Tool(e.to_string()))?;
    let kind = if dbl { "double-clicked" } else if right { "right-clicked" } else { "clicked" };
    Ok(ToolOutput::plain(format!("{kind} {desc}")))
}

async fn exec_type(ctx: &ToolContext, raw_args: &str, args: &Value) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "desktop_type", raw_args, true).await?;
    let text = args
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing text".into()))?
        .to_string();
    let clear = args.get("clear").and_then(Value::as_bool).unwrap_or(false);
    let submit = args.get("submit").and_then(Value::as_bool).unwrap_or(false);
    let focus_target = if let Some(idx) = args.get("elementIndex").and_then(Value::as_u64) {
        let (x, y, label) = resolve_element_center(idx as usize).ok_or_else(|| {
            AgentError::Tool(format!(
                "elementIndex #{idx} not found in latest observe cache; call desktop_observe(full=true) first"
            ))
        })?;
        Some((x, y, format!("[#{idx}] {label}")))
    } else {
        None
    };
    let auto_paste = clear || text.chars().any(|c| !c.is_ascii() || c == '\n') || text.chars().count() > 12;
    let use_paste = args.get("usePaste").and_then(Value::as_bool).unwrap_or(auto_paste);
    let count = text.chars().count();
    let focus_desc = focus_target.as_ref().map(|(_, _, l)| l.clone());

    let pasted = tokio::task::spawn_blocking(move || {
        if let Some((x, y, _)) = focus_target {
            weft_pilot::click_at(x, y, false, false)?;
            std::thread::sleep(std::time::Duration::from_millis(80));
        }
        let used_paste = if use_paste {
            weft_pilot::paste_text_preserving_clipboard(&text, clear)?
        } else {
            if clear {
                let _ = weft_pilot::send_hotkey(&["ctrl".to_string(), "a".to_string()]);
                std::thread::sleep(std::time::Duration::from_millis(35));
                let _ = weft_pilot::send_hotkey(&["backspace".to_string()]);
                std::thread::sleep(std::time::Duration::from_millis(35));
            }
            weft_pilot::type_unicode_text(&text)?;
            false
        };
        if submit {
            std::thread::sleep(std::time::Duration::from_millis(60));
            let _ = weft_pilot::send_hotkey(&["enter".to_string()]);
        }
        mark_action_performed();
        Ok::<bool, weft_pilot::PilotError>(used_paste)
    })
    .await
    .map_err(|e| AgentError::Tool(e.to_string()))?
    .map_err(|e| AgentError::Tool(e.to_string()))?;

    let mode = if pasted { "pasted (clipboard preserved)" } else { "typed" };
    let into = focus_desc.map(|l| format!(" into {l}")).unwrap_or_default();
    let sub = if submit { " + Enter" } else { "" };
    Ok(ToolOutput::plain(format!("{mode} {count} chars{into}{sub}")))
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
    tokio::task::spawn_blocking(move || {
        let res = weft_pilot::send_hotkey(&keys);
        mark_action_performed();
        res
    })
    .await
    .map_err(|e| AgentError::Tool(e.to_string()))?
    .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(format!("sent hotkey {joined}")))
}

async fn exec_scroll(ctx: &ToolContext, raw_args: &str, args: &Value) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "desktop_scroll", raw_args, true).await?;
    let (x, y, desc) = if args.get("elementIndex").is_some() || (args.get("x").is_some() && args.get("y").is_some()) {
        resolve_target_coords(args)?
    } else {
        (600, 500, "(600, 500)".to_string())
    };
    let delta = if let Some(d) = args.get("delta").and_then(Value::as_i64) {
        d as i32
    } else {
        let pages = args.get("pages").and_then(Value::as_i64).unwrap_or(1).clamp(1, 10) as i32;
        let dir = args.get("direction").and_then(Value::as_str).unwrap_or("down");
        if dir.eq_ignore_ascii_case("up") { pages * 360 } else { -pages * 360 }
    };
    tokio::task::spawn_blocking(move || {
        let res = weft_pilot::scroll_at(x, y, delta);
        mark_action_performed();
        res
    })
    .await
    .map_err(|e| AgentError::Tool(e.to_string()))?
    .map_err(|e| AgentError::Tool(e.to_string()))?;
    Ok(ToolOutput::plain(format!("scrolled delta={delta} at {desc}")))
}

fn exec_user_takeover(args: &Value) -> Result<ToolOutput, AgentError> {
    let reason = args.get("reason").and_then(Value::as_str).unwrap_or("user action required");
    let instruction = args.get("instruction").and_then(Value::as_str).unwrap_or("Please complete this step manually.");
    let app = args.get("app").and_then(Value::as_str).unwrap_or("");
    let target = if app.is_empty() { String::new() } else { format!(" in {app}") };
    Ok(ToolOutput::plain(format!(
        "[USER_TAKEOVER_REQUESTED{target}] Reason: {reason}. Instruction: {instruction}. Stop calling further tools for this blocked step and clearly guide the user in your final reply."
    )))
}
