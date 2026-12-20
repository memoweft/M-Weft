use crate::AppState;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;
use weft_agent::{
    mcp, skills,
};
use super::helpers::*;

// ==================== PROJECTS & WORKSPACES ====================

pub(super) fn ensure_default_project_row(state: &AppState, owner: &str) -> Value {
    let existing = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT project_id, name, path, is_default, revoked, revision, created_at, updated_at
                 FROM projects WHERE owner_id = ?1 AND is_default = 1 AND revoked = 0 LIMIT 1",
                params![owner],
                |r| {
                    Ok(json!({
                        "projectId": r.get::<_, String>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "path": r.get::<_, String>(2)?,
                        "isDefault": r.get::<_, i64>(3)? != 0,
                        "revoked": r.get::<_, i64>(4)? != 0,
                        "revision": r.get::<_, i64>(5)?,
                        "createdAt": r.get::<_, String>(6)?,
                        "updatedAt": r.get::<_, String>(7)?,
                    }))
                },
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    if let Some(p) = existing {
        return p;
    }
    let id = "proj-default-workspace".to_string();
    let dir = pick_default_workspace_dir(&state.data_dir);
    let path_s = dir.to_string_lossy().to_string();
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO projects (owner_id, project_id, name, path, is_default, revoked, revision, created_at, updated_at)
             VALUES (?1,?2,'默认工作区',?3,1,0,1,?4,?4)",
            params![owner, id, path_s, now],
        )?;
        Ok(())
    });
    json!({
        "projectId": id,
        "name": "默认工作区",
        "path": path_s,
        "isDefault": true,
        "revoked": false,
        "revision": 1,
        "createdAt": now,
        "updatedAt": now,
    })
}

pub(super) async fn projects_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let _ = ensure_default_project_row(&state, &owner);
    let projects = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT project_id, name, path, is_default, revoked, revision, created_at, updated_at
                 FROM projects WHERE owner_id = ?1 AND revoked = 0 ORDER BY is_default DESC, updated_at DESC",
            )?;
            let rows = stmt.query_map(params![owner], |r| {
                Ok(json!({
                    "projectId": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "path": r.get::<_, String>(2)?,
                    "isDefault": r.get::<_, i64>(3)? != 0,
                    "revoked": r.get::<_, i64>(4)? != 0,
                    "revision": r.get::<_, i64>(5)?,
                    "createdAt": r.get::<_, String>(6)?,
                    "updatedAt": r.get::<_, String>(7)?,
                }))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({ "projects": projects, "canManage": true }))
}

pub(super) async fn projects_ensure_default(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let proj = ensure_default_project_row(&state, &owner);
    Json(json!({ "project": proj }))
}

pub(super) async fn projects_create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let id = format!("proj-{}", Uuid::new_v4().simple());
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("新项目")
        .trim()
        .to_string();
    let path = body
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| pick_default_workspace_dir(&state.data_dir).to_string_lossy().to_string());
    let now = Utc::now().to_rfc3339();
    let res = state.db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (owner_id, project_id, name, path, is_default, revoked, revision, created_at, updated_at)
             VALUES (?1,?2,?3,?4,0,0,1,?5,?5)",
            params![owner, id, name, path, now],
        )?;
        Ok(())
    });
    match res {
        Ok(()) => (
            StatusCode::CREATED,
            Json(json!({
                "project": {
                    "projectId": id,
                    "name": name,
                    "path": path,
                    "isDefault": false,
                    "revoked": false,
                    "revision": 1,
                    "createdAt": now,
                    "updatedAt": now,
                }
            })),
        )
            .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

pub(super) async fn projects_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        if let Some(name) = body.get("name").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE projects SET name = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND project_id = ?2",
                params![owner, id, name.trim(), now],
            )?;
        }
        if let Some(path) = body.get("path").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE projects SET path = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND project_id = ?2",
                params![owner, id, path.trim(), now],
            )?;
        }
        Ok(())
    });
    Json(json!({ "ok": true }))
}

pub(super) async fn projects_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE projects SET revoked = 1 WHERE owner_id = ?1 AND project_id = ?2",
            params![owner, id],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true }))
}

pub(super) async fn project_files_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let root: Option<String> = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT path FROM projects WHERE owner_id = ?1 AND project_id = ?2 AND revoked = 0",
                params![owner, id],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    let Some(root_str) = root else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "PROJECT_NOT_FOUND" }))).into_response();
    };
    let mut entries = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&root_str) {
        for entry in rd.flatten().take(200) {
            let meta = entry.metadata().ok();
            entries.push(json!({
                "name": entry.file_name().to_string_lossy(),
                "isDir": meta.as_ref().map(|m| m.is_dir()).unwrap_or(false),
                "size": meta.as_ref().map(|m| m.len()).unwrap_or(0),
            }));
        }
    }
    Json(json!({ "root": root_str, "entries": entries })).into_response()
}

pub(super) async fn browser_workspace_get(State(state): State<Arc<AppState>>) -> Json<Value> {
    let st = weft_pilot::browser_cdp::status(Some(&state.data_dir)).await;
    Json(json!({
        "available": st.available,
        "connected": st.connected,
        "engine": st.engine,
        "binaryPath": st.binary_path,
        "activePort": st.active_port,
        "profileDir": st.profile_dir,
        "tabs": st.tabs,
        "hostId": state.host_id,
    }))
}

pub(super) async fn browser_session_create(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let url = body
        .as_ref()
        .and_then(|b| b.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("about:blank")
        .to_string();
    match weft_pilot::browser_cdp::open_and_snapshot(Some(&state.data_dir), &url).await {
        Ok(snap) => Json(json!({ "ok": true, "session": snap })).into_response(),
        Err(e) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "error": { "code": "BROWSER_UNAVAILABLE", "message": e.to_string() } })),
        )
            .into_response(),
    }
}

pub(super) async fn extensions_list(State(state): State<Arc<AppState>>) -> Json<Value> {
    let workspace = pick_default_workspace_dir(&state.data_dir);
    mcp::ensure_default_mcp_file(&state.data_dir);
    skills::ensure_starter_skills(&state.data_dir);
    let servers = mcp::load_merged_servers(Some(&state.data_dir), Some(&workspace));
    let mcp_tools = mcp::discover_all_tools(Some(&state.data_dir), Some(&workspace)).await;
    let skill_list = skills::discover_skills(Some(&state.data_dir), Some(&workspace));
    Json(json!({
        "mcpPath": state.data_dir.join("mcp.json").to_string_lossy(),
        "skillsDir": state.data_dir.join("skills").to_string_lossy(),
        "mcpServers": servers,
        "mcpTools": mcp_tools,
        "skills": skill_list,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct McpConfigUpdateBody {
    mcp_servers: std::collections::BTreeMap<String, mcp::McpServerSpec>,
}

pub(super) async fn extensions_mcp_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<McpConfigUpdateBody>,
) -> Response {
    let cfg = mcp::McpConfigFile {
        mcp_servers: body.mcp_servers,
    };
    let path = state.data_dir.join("mcp.json");
    match serde_json::to_string_pretty(&cfg) {
        Ok(s) => match std::fs::write(&path, s) {
            Ok(()) => Json(json!({ "ok": true, "path": path.to_string_lossy() })).into_response(),
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
        },
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

