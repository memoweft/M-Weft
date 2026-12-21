//! Safe local-file preview and raw image streaming for session & workspace files.
//! Allows clicking inline file chips (e.g. `Workspace\gitshell\gits_poster.jpg`)
//! and rendering inline assistant image thumbnails without exposing arbitrary host paths.

use super::chats_helpers::read_events_for_key;
use super::helpers::owner_id_of;
use crate::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Component, Path as StdPath, PathBuf};
use std::sync::Arc;

pub(crate) fn image_mime_for_path(p: &StdPath) -> Option<&'static str> {
    let ext = p.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

fn has_parent_traversal(rel: &str) -> bool {
    StdPath::new(rel)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
}

fn strip_workspace_prefix(rel: &str) -> Option<&str> {
    let norm = rel.trim().trim_start_matches(['/', '\\']);
    let lower = norm.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("workspace/") {
        return Some(&norm[norm.len() - rest.len()..]);
    }
    if let Some(rest) = lower.strip_prefix("workspace\\") {
        return Some(&norm[norm.len() - rest.len()..]);
    }
    None
}

fn is_within_dir(candidate: &StdPath, root: &StdPath) -> bool {
    let Ok(cand) = std::fs::canonicalize(candidate) else {
        return false;
    };
    let Ok(base) = std::fs::canonicalize(root) else {
        return false;
    };
    cand.starts_with(&base)
}

fn session_project_root(state: &AppState, owner: &str, session_id: &str) -> Option<PathBuf> {
    state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT p.root_path FROM sessions s
                 JOIN projects p ON p.project_id = s.project_id AND p.owner_id = s.owner_id
                 WHERE s.owner_id = ?1 AND (s.session_id = ?2 OR s.chat_id = ?2)
                 LIMIT 1",
                params![owner, session_id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
            .map(|opt| opt.flatten())
            .map_err(Into::into)
        })
        .ok()
        .flatten()
        .map(|s| PathBuf::from(s.trim()))
        .filter(|p| p.is_dir())
}

fn event_referenced_paths(state: &AppState, owner: &str, session_id: &str) -> Vec<PathBuf> {
    let events = read_events_for_key(state, owner, false, session_id, -1, 500);
    let mut out = Vec::new();
    for ev in events {
        for ptr in [
            "/data/imagePath",
            "/data/filePath",
            "/data/path",
            "/data/location",
            "/data/arguments/path",
            "/data/arguments/file_path",
            "/data/arguments/filePath",
        ] {
            if let Some(s) = ev.pointer(ptr).and_then(Value::as_str).map(str::trim) {
                if !s.is_empty() {
                    out.push(PathBuf::from(s));
                }
            }
        }
    }
    out
}

/// Resolve `raw_path` strictly within the app's workspace/data roots, the session's bound
/// project root, or paths already observed in this session's recorded tool steps.
pub(crate) fn resolve_safe_session_path(
    state: &AppState,
    owner: &str,
    session_id: &str,
    raw_path: &str,
) -> Result<PathBuf, StatusCode> {
    let cleaned = raw_path
        .trim()
        .trim_start_matches("file:///")
        .trim_start_matches("file://")
        .trim();
    if cleaned.is_empty() || cleaned.contains('\0') {
        return Err(StatusCode::BAD_REQUEST);
    }

    let workspace_dir = state.data_dir.join("workspace");
    let attachments_dir = state.data_dir.join("attachments");
    let step_images_dir = state.data_dir.join("step_images");
    let project_root = session_project_root(state, owner, session_id);
    let allowed_roots: Vec<PathBuf> = [
        Some(workspace_dir.clone()),
        Some(attachments_dir),
        Some(step_images_dir),
        project_root.clone(),
    ]
    .into_iter()
    .flatten()
    .filter(|p| p.exists())
    .collect();

    let candidate_path = PathBuf::from(cleaned);
    if candidate_path.is_absolute() {
        let Ok(canon) = std::fs::canonicalize(&candidate_path) else {
            return Err(StatusCode::NOT_FOUND);
        };
        if !canon.is_file() {
            return Err(StatusCode::NOT_FOUND);
        }
        if allowed_roots.iter().any(|root| is_within_dir(&canon, root)) {
            return Ok(canon);
        }
        let observed = event_referenced_paths(state, owner, session_id);
        let matched_event = observed.into_iter().any(|p| {
            std::fs::canonicalize(&p)
                .map(|c| c == canon)
                .unwrap_or(false)
        });
        if matched_event {
            return Ok(canon);
        }
        return Err(StatusCode::FORBIDDEN);
    }

    if has_parent_traversal(cleaned) {
        return Err(StatusCode::FORBIDDEN);
    }

    let mut tries: Vec<PathBuf> = Vec::new();
    if let Some(sub) = strip_workspace_prefix(cleaned) {
        tries.push(workspace_dir.join(sub));
    }
    if let Some(ref proj) = project_root {
        tries.push(proj.join(cleaned));
    }
    tries.push(workspace_dir.join(cleaned));
    tries.push(state.data_dir.join(cleaned));

    for cand in tries {
        if cand.is_file() && allowed_roots.iter().any(|root| is_within_dir(&cand, root)) {
            if let Ok(canon) = std::fs::canonicalize(&cand) {
                return Ok(canon);
            }
        }
    }

    // Final fallback: match relative suffix against paths observed in this session's tool steps.
    let norm_needle = cleaned.replace('\\', "/").to_ascii_lowercase();
    for obs in event_referenced_paths(state, owner, session_id) {
        let obs_norm = obs.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        if (obs_norm == norm_needle || obs_norm.ends_with(&format!("/{norm_needle}")))
            && obs.is_file()
        {
            if let Ok(canon) = std::fs::canonicalize(&obs) {
                return Ok(canon);
            }
        }
    }

    Err(StatusCode::NOT_FOUND)
}

pub(super) async fn session_local_file_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let raw_path = q.get("path").map(String::as_str).unwrap_or("");
    let raw_mode = matches!(q.get("raw").map(String::as_str), Some("1" | "true"));

    let resolved = match resolve_safe_session_path(&state, &owner, &id, raw_path) {
        Ok(p) => p,
        Err(code) => {
            let err_code = if code == StatusCode::FORBIDDEN {
                "FORBIDDEN_PATH"
            } else if code == StatusCode::BAD_REQUEST {
                "INVALID_PATH"
            } else {
                "FILE_NOT_FOUND"
            };
            return (code, Json(json!({ "error": { "code": err_code } }))).into_response();
        }
    };

    let Ok(bytes) = std::fs::read(&resolved) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": { "code": "FILE_UNREADABLE" } })),
        )
            .into_response();
    };
    let fname = resolved
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let display_path = resolved
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_string();

    if let Some(mime) = image_mime_for_path(&resolved) {
        if raw_mode {
            return (
                [
                    (header::CONTENT_TYPE, mime.to_string()),
                    (header::CACHE_CONTROL, "private, max-age=300".to_string()),
                ],
                bytes,
            )
                .into_response();
        }
        return Json(json!({
            "kind": "image",
            "name": fname,
            "path": display_path,
            "size": bytes.len(),
            "contentType": mime,
        }))
        .into_response();
    }

    if raw_mode {
        return (
            [
                (header::CONTENT_TYPE, "application/octet-stream".to_string()),
                (header::CACHE_CONTROL, "private, max-age=60".to_string()),
            ],
            bytes,
        )
            .into_response();
    }

    let has_nul = bytes.iter().take(8192).any(|&b| b == 0);
    if has_nul {
        return Json(json!({
            "kind": "binary",
            "name": fname,
            "path": display_path,
            "size": bytes.len(),
        }))
        .into_response();
    }
    let Ok(content) = String::from_utf8(bytes.clone()) else {
        return Json(json!({
            "kind": "binary",
            "name": fname,
            "path": display_path,
            "size": bytes.len(),
        }))
        .into_response();
    };
    let total_lines = content.lines().count();
    let truncated = content.len() > 200_000;
    let body_text: String = if truncated {
        content.chars().take(200_000).collect()
    } else {
        content
    };
    Json(json!({
        "kind": "text",
        "name": fname,
        "path": display_path,
        "content": body_text,
        "text": body_text,
        "totalLines": total_lines,
        "truncated": truncated,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_workspace_prefix_handles_windows_and_posix_separators() {
        assert_eq!(
            strip_workspace_prefix(r"Workspace\gitshell\gits_poster.jpg"),
            Some(r"gitshell\gits_poster.jpg")
        );
        assert_eq!(
            strip_workspace_prefix("workspace/demo/chart.png"),
            Some("demo/chart.png")
        );
        assert_eq!(strip_workspace_prefix("other/file.txt"), None);
    }

    #[test]
    fn detects_parent_directory_traversal() {
        assert!(has_parent_traversal(r"..\..\Windows\win.ini"));
        assert!(has_parent_traversal("Workspace/../secret.txt"));
        assert!(!has_parent_traversal(r"Workspace\gitshell\gits_poster.jpg"));
    }
}
