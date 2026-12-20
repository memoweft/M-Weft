//! Incremental UI Automation tree diffing, stable `element_index` lookup cache,
//! and automatic post-action settle timing (inspired by @oai/sky AX diff semantics).

use crate::{UiElementNode, UiTreeSnapshot};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

static LAST_OBSERVE: OnceLock<Mutex<Option<UiTreeSnapshot>>> = OnceLock::new();
static LAST_ACTION_AT: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

fn observe_lock() -> &'static Mutex<Option<UiTreeSnapshot>> {
    LAST_OBSERVE.get_or_init(|| Mutex::new(None))
}

fn action_lock() -> &'static Mutex<Option<Instant>> {
    LAST_ACTION_AT.get_or_init(|| Mutex::new(None))
}

/// Stamp that a GUI input action (click, paste, type, hotkey, scroll) just ran.
pub fn mark_action_performed() {
    if let Ok(mut guard) = action_lock().lock() {
        *guard = Some(Instant::now());
    }
}

/// Clear cached UI tree baseline (e.g. on turn end or cancel) so the next turn gets a full snapshot.
pub fn reset_observe_cache() {
    if let Ok(mut guard) = observe_lock().lock() {
        *guard = None;
    }
    if let Ok(mut guard) = action_lock().lock() {
        *guard = None;
    }
}

/// Wait briefly if a GUI input action occurred very recently so CEF/Electron/Win32 layouts settle.
pub fn settle_if_recent_action(min_settle_ms: u64) {
    let elapsed = action_lock()
        .lock()
        .ok()
        .and_then(|g| *g)
        .map(|t| t.elapsed());
    if let Some(el) = elapsed {
        let target = Duration::from_millis(min_settle_ms);
        if el < target {
            std::thread::sleep(target - el);
        }
    }
}

/// Resolve an `element_index` from the latest observed UI tree into screen pixel coordinates.
pub fn resolve_element_center(element_index: usize) -> Option<(i32, i32, String)> {
    let guard = observe_lock().lock().ok()?;
    let snap = guard.as_ref()?;
    let node = snap.nodes.iter().find(|n| n.index == element_index)?;
    let label = if node.name.is_empty() {
        node.control_type.clone()
    } else {
        format!("{} \"{}\"", node.control_type, node.name)
    };
    Some((node.center_x, node.center_y, label))
}

fn format_node_line(n: &UiElementNode) -> String {
    let mut s = format!("[#{}] {}", n.index, n.control_type);
    if !n.name.is_empty() {
        s.push_str(&format!(" \"{}\"", n.name.replace('\n', " ").trim()));
    }
    if !n.automation_id.is_empty() && n.automation_id.len() <= 28 {
        s.push_str(&format!(" id={}", n.automation_id));
    }
    s.push_str(&format!(" ({},{})", n.center_x, n.center_y));
    s
}

fn node_identity_key(n: &UiElementNode) -> (String, String, String) {
    (
        n.control_type.clone(),
        n.name.clone(),
        n.automation_id.clone(),
    )
}

fn format_header(snap: &UiTreeSnapshot) -> String {
    match &snap.window {
        Some(w) => format!(
            "WINDOW: \"{}\" | proc={} | hwnd={} | rect={},{} {}x{} | nodes={} | {:.0}ms",
            w.title.replace('\n', " ").trim(),
            w.process_name,
            w.hwnd,
            w.rect.left,
            w.rect.top,
            w.rect.width,
            w.rect.height,
            snap.nodes.len(),
            snap.elapsed_ms
        ),
        None => format!(
            "WINDOW: <none> | nodes={} | {:.0}ms",
            snap.nodes.len(),
            snap.elapsed_ms
        ),
    }
}

/// Format an observed UI tree against an optional prior snapshot using compact `+`/`~`/`-` diff syntax.
pub fn format_observe_diff(
    prev: Option<&UiTreeSnapshot>,
    cur: &UiTreeSnapshot,
    full: bool,
) -> String {
    let mut out = format_header(cur);
    let same_window = !full
        && prev
            .and_then(|p| p.window.as_ref().map(|w| w.hwnd))
            .is_some()
        && prev.and_then(|p| p.window.as_ref().map(|w| w.hwnd))
            == cur.window.as_ref().map(|w| w.hwnd);

    if !same_window || prev.map(|p| p.nodes.is_empty()).unwrap_or(true) {
        out.push_str("\nELEMENTS (use elementIndex in desktop_click / desktop_type / desktop_scroll):\n");
        for n in &cur.nodes {
            out.push_str(&format_node_line(n));
            out.push('\n');
        }
        return out;
    }

    let prev_snap = prev.unwrap();
    let title_changed = prev_snap.window.as_ref().map(|w| w.title.as_str())
        != cur.window.as_ref().map(|w| w.title.as_str());

    let mut prev_map: HashMap<(String, String, String), Vec<&UiElementNode>> = HashMap::new();
    for n in &prev_snap.nodes {
        prev_map.entry(node_identity_key(n)).or_default().push(n);
    }

    let mut added = Vec::new();
    let mut changed = Vec::new();
    let mut matched_prev_indices = std::collections::HashSet::new();

    for n in &cur.nodes {
        let key = node_identity_key(n);
        if let Some(cands) = prev_map.get(&key) {
            // Find closest unmatched prior node with same identity
            if let Some(best) = cands
                .iter()
                .filter(|p| !matched_prev_indices.contains(&p.index))
                .min_by_key(|p| (p.center_x - n.center_x).abs() + (p.center_y - n.center_y).abs())
            {
                matched_prev_indices.insert(best.index);
                let moved = (best.center_x - n.center_x).abs() > 12
                    || (best.center_y - n.center_y).abs() > 12;
                let reindexed = best.index != n.index;
                if moved || reindexed {
                    changed.push(format!("~ {}", format_node_line(n)));
                }
                continue;
            }
        }
        added.push(format!("+ {}", format_node_line(n)));
    }

    let mut removed = Vec::new();
    for p in &prev_snap.nodes {
        if !matched_prev_indices.contains(&p.index) {
            removed.push(format!(
                "- {} \"{}\" (was {},{})",
                p.control_type, p.name, p.center_x, p.center_y
            ));
        }
    }

    // If more than 65% of the view changed (e.g. page navigation), emit full list so indices are unambiguous.
    if added.len() + removed.len() > (cur.nodes.len() * 2 / 3).max(12) {
        out.push_str("\nELEMENTS (major view change — full snapshot; use elementIndex):\n");
        for n in &cur.nodes {
            out.push_str(&format_node_line(n));
            out.push('\n');
        }
        return out;
    }

    if !title_changed && added.is_empty() && changed.is_empty() && removed.is_empty() {
        out.push_str(&format!(
            "\nDIFF: unchanged ({} elements still indexed #1..#{}; pass full=true to list all).",
            cur.nodes.len(),
            cur.nodes.len()
        ));
        return out;
    }

    out.push_str("\nDIFF (same window; pass full=true for complete tree):\n");
    if title_changed {
        let old_t = prev_snap
            .window
            .as_ref()
            .map(|w| w.title.as_str())
            .unwrap_or("");
        let new_t = cur.window.as_ref().map(|w| w.title.as_str()).unwrap_or("");
        out.push_str(&format!("~ title: \"{old_t}\" -> \"{new_t}\"\n"));
    }
    for line in added.iter().take(40) {
        out.push_str(line);
        out.push('\n');
    }
    for line in changed.iter().take(30) {
        out.push_str(line);
        out.push('\n');
    }
    for line in removed.iter().take(20) {
        out.push_str(line);
        out.push('\n');
    }
    out
}

/// Update cached latest snapshot and return the compact full or incremental diff text.
pub fn record_and_format_observe(cur: &UiTreeSnapshot, full: bool) -> String {
    let mut guard = match observe_lock().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let text = format_observe_diff(guard.as_ref(), cur, full);
    *guard = Some(cur.clone());
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ScreenRect, WindowInfo};

    fn sample_window(hwnd: isize, title: &str) -> WindowInfo {
        WindowInfo {
            hwnd,
            title: title.to_string(),
            class_name: "TestClass".to_string(),
            process_name: "app.exe".to_string(),
            pid: 42,
            rect: ScreenRect { left: 0, top: 0, width: 1200, height: 800 },
        }
    }

    fn sample_node(index: usize, kind: &str, name: &str, x: i32, y: i32) -> UiElementNode {
        UiElementNode {
            index,
            control_type: kind.to_string(),
            name: name.to_string(),
            automation_id: String::new(),
            rect: ScreenRect { left: x - 20, top: y - 10, width: 40, height: 20 },
            center_x: x,
            center_y: y,
        }
    }

    #[test]
    fn diff_detects_added_changed_removed_and_unchanged() {
        let s1 = UiTreeSnapshot {
            window: Some(sample_window(100, "Music")),
            nodes: vec![
                sample_node(1, "Edit", "Search", 300, 40),
                sample_node(2, "Button", "Play", 500, 700),
                sample_node(3, "Button", "OldTab", 100, 200),
            ],
            elapsed_ms: 12.0,
        };
        let full_txt = format_observe_diff(None, &s1, false);
        assert!(full_txt.contains("[#1] Edit \"Search\" (300,40)"));
        assert!(full_txt.contains("ELEMENTS"));

        let same_txt = format_observe_diff(Some(&s1), &s1, false);
        assert!(same_txt.contains("DIFF: unchanged"));

        let s2 = UiTreeSnapshot {
            window: Some(sample_window(100, "Music - Playing")),
            nodes: vec![
                sample_node(1, "Edit", "Search", 300, 40),
                sample_node(2, "Button", "Play", 540, 700),
                sample_node(3, "ListItem", "Nocturne - Jay Chou", 400, 260),
            ],
            elapsed_ms: 9.0,
        };
        let diff_txt = format_observe_diff(Some(&s1), &s2, false);
        assert!(diff_txt.contains("DIFF (same window"));
        assert!(diff_txt.contains("~ title: \"Music\" -> \"Music - Playing\""));
        assert!(diff_txt.contains("+ [#3] ListItem \"Nocturne - Jay Chou\""));
        assert!(diff_txt.contains("~ [#2] Button \"Play\" (540,700)"));
        assert!(diff_txt.contains("- Button \"OldTab\""));

        // Different window forces full output
        let s3 = UiTreeSnapshot {
            window: Some(sample_window(200, "OtherApp")),
            nodes: vec![sample_node(1, "Button", "OK", 200, 200)],
            elapsed_ms: 5.0,
        };
        let sw_txt = format_observe_diff(Some(&s2), &s3, false);
        assert!(sw_txt.contains("ELEMENTS"));
        assert!(sw_txt.contains("[#1] Button \"OK\""));
    }

    #[test]
    fn resolve_element_center_returns_cached_coords() {
        let s = UiTreeSnapshot {
            window: Some(sample_window(999, "Demo")),
            nodes: vec![sample_node(7, "Button", "Submit", 640, 360)],
            elapsed_ms: 4.0,
        };
        let _ = record_and_format_observe(&s, true);
        let hit = resolve_element_center(7).expect("cached element 7");
        assert_eq!((hit.0, hit.1), (640, 360));
        assert!(hit.2.contains("Submit"));
        reset_observe_cache();
        assert!(resolve_element_center(7).is_none());
    }
}
