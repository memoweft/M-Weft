//! Standard Model Context Protocol (MCP) Client supporting stdio subprocesses and HTTP/SSE JSON-RPC.
//! Reads `<data_dir>/mcp.json` and `<workspace_root>/.mweft/mcp.json` (Cursor/Claude-compatible schema)
//! so external tools (Playwright, PDF, GitHub, SQLite, etc.) plug in without editing Rust code.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpServerSpec {
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigFile {
    #[serde(default)]
    pub mcp_servers: BTreeMap<String, McpServerSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolSpec {
    pub server: String,
    pub tool_name: String,
    pub full_name: String,
    pub description: String,
    pub input_schema: Value,
}

pub fn load_merged_servers(
    data_dir: Option<&Path>,
    workspace_root: Option<&Path>,
) -> BTreeMap<String, McpServerSpec> {
    let mut out = BTreeMap::new();
    let mut paths: Vec<PathBuf> = Vec::new();
    if let Some(d) = data_dir {
        paths.push(d.join("mcp.json"));
    }
    if let Some(w) = workspace_root {
        paths.push(w.join(".mweft").join("mcp.json"));
    }
    for path in paths {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(cfg) = serde_json::from_str::<McpConfigFile>(&raw) {
                for (name, spec) in cfg.mcp_servers {
                    if !spec.disabled {
                        out.insert(name, spec);
                    } else {
                        out.remove(&name);
                    }
                }
            }
        }
    }
    out
}

pub fn ensure_default_mcp_file(data_dir: &Path) {
    let p = data_dir.join("mcp.json");
    if p.exists() {
        return;
    }
    let _ = std::fs::create_dir_all(data_dir);
    let template = json!({
        "mcpServers": {}
    });
    let _ = std::fs::write(
        &p,
        serde_json::to_string_pretty(&template).unwrap_or_else(|_| "{\n  \"mcpServers\": {}\n}\n".to_string()),
    );
}

fn sanitize_ident(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub fn encode_tool_name(server: &str, tool: &str) -> String {
    format!("mcp__{}__{}", sanitize_ident(server), sanitize_ident(tool))
}

async fn stdio_rpc_session(
    spec: &McpServerSpec,
    requests: Vec<(&str, Value, bool)>,
) -> Result<Vec<Value>, String> {
    let cmd_str = spec
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "MCP server missing command".to_string())?;

    let mut cmd = Command::new(cmd_str);
    cmd.args(&spec.args)
        .envs(&spec.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to start MCP server `{cmd_str}`: {e}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "failed to open MCP stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "failed to open MCP stdout".to_string())?;
    let mut reader = BufReader::new(stdout).lines();

    let mut results = Vec::new();
    let mut id_counter = 1u64;

    let fut = async {
        for (method, params, is_notification) in requests {
            let msg = if is_notification {
                json!({
                    "jsonrpc": "2.0",
                    "method": method,
                    "params": params,
                })
            } else {
                let id = id_counter;
                id_counter += 1;
                let req = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": method,
                    "params": params,
                });
                let line = format!("{req}\n");
                stdin
                    .write_all(line.as_bytes())
                    .await
                    .map_err(|e| format!("MCP stdin write failed: {e}"))?;
                stdin
                    .flush()
                    .await
                    .map_err(|e| format!("MCP stdin flush failed: {e}"))?;

                loop {
                    let Some(raw_line) = reader
                        .next_line()
                        .await
                        .map_err(|e| format!("MCP stdout read failed: {e}"))?
                    else {
                        return Err(format!("MCP server EOF waiting for {method}"));
                    };
                    let trimmed = raw_line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    if val.get("id").and_then(Value::as_u64) == Some(id) {
                        if let Some(err) = val.get("error") {
                            return Err(format!("MCP {method} error: {err}"));
                        }
                        results.push(val.get("result").cloned().unwrap_or_else(|| json!({})));
                        break;
                    }
                }
                continue;
            };
            let line = format!("{msg}\n");
            let _ = stdin.write_all(line.as_bytes()).await;
            let _ = stdin.flush().await;
        }
        Ok::<Vec<Value>, String>(results)
    };

    let out = tokio::time::timeout(Duration::from_secs(20), fut)
        .await
        .map_err(|_| "MCP stdio call timed out (20s)".to_string())?;
    let _ = child.kill().await;
    out
}

async fn http_rpc_call(spec: &McpServerSpec, method: &str, params: Value) -> Result<Value, String> {
    let url = spec
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "MCP server missing url".to_string())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = client
        .post(url)
        .header("Accept", "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": params,
        }));
    for (k, v) in &spec.headers {
        req = req.header(k, v);
    }
    let resp = req.send().await.map_err(|e| format!("MCP HTTP error: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("MCP HTTP status {}", resp.status()));
    }
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if let Ok(v) = serde_json::from_str::<Value>(body.trim()) {
        if let Some(err) = v.get("error") {
            return Err(format!("MCP error: {err}"));
        }
        return Ok(v.get("result").cloned().unwrap_or(v));
    }
    for line in body.lines() {
        let trimmed = line.trim();
        if let Some(data) = trimmed.strip_prefix("data:") {
            if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                if let Some(err) = v.get("error") {
                    return Err(format!("MCP SSE error: {err}"));
                }
                if let Some(res) = v.get("result") {
                    return Ok(res.clone());
                }
            }
        }
    }
    Err("unrecognized MCP HTTP response payload".to_string())
}

pub async fn list_server_tools(
    server_name: &str,
    spec: &McpServerSpec,
) -> Result<Vec<McpToolSpec>, String> {
    let init_params = json!({
        "protocolVersion": "2024-11-05",
        "capabilities": {},
        "clientInfo": { "name": "Mweft", "version": env!("CARGO_PKG_VERSION") }
    });
    let res = if spec.command.is_some() {
        let replies = stdio_rpc_session(
            spec,
            vec![
                ("initialize", init_params, false),
                ("notifications/initialized", json!({}), true),
                ("tools/list", json!({}), false),
            ],
        )
        .await?;
        replies.into_iter().last().unwrap_or_else(|| json!({}))
    } else {
        let _ = http_rpc_call(spec, "initialize", init_params).await;
        http_rpc_call(spec, "tools/list", json!({})).await?
    };

    let arr = res
        .get("tools")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let out = arr
        .into_iter()
        .filter_map(|t| {
            let tool_name = t.get("name").and_then(Value::as_str)?.to_string();
            let description = t
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let input_schema = t
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
            Some(McpToolSpec {
                server: server_name.to_string(),
                full_name: encode_tool_name(server_name, &tool_name),
                tool_name,
                description,
                input_schema,
            })
        })
        .collect();
    Ok(out)
}

pub async fn call_server_tool(
    spec: &McpServerSpec,
    tool_name: &str,
    arguments: Value,
) -> Result<String, String> {
    let init_params = json!({
        "protocolVersion": "2024-11-05",
        "capabilities": {},
        "clientInfo": { "name": "Mweft", "version": env!("CARGO_PKG_VERSION") }
    });
    let call_params = json!({
        "name": tool_name,
        "arguments": arguments,
    });
    let res = if spec.command.is_some() {
        let replies = stdio_rpc_session(
            spec,
            vec![
                ("initialize", init_params, false),
                ("notifications/initialized", json!({}), true),
                ("tools/call", call_params, false),
            ],
        )
        .await?;
        replies.into_iter().last().unwrap_or_else(|| json!({}))
    } else {
        http_rpc_call(spec, "tools/call", call_params).await?
    };

    if let Some(content) = res.get("content").and_then(Value::as_array) {
        let texts: Vec<String> = content
            .iter()
            .filter_map(|c| {
                c.get("text")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| Some(c.to_string()))
            })
            .collect();
        if !texts.is_empty() {
            return Ok(texts.join("\n"));
        }
    }
    Ok(serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()))
}

pub async fn discover_all_tools(
    data_dir: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Vec<McpToolSpec> {
    let servers = load_merged_servers(data_dir, workspace_root);
    let mut all = Vec::new();
    for (name, spec) in servers {
        if let Ok(tools) = list_server_tools(&name, &spec).await {
            all.extend(tools);
        }
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_config_merges_and_encodes_tool_names() {
        let dir = std::env::temp_dir().join(format!("mweft-mcp-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        ensure_default_mcp_file(&dir);
        assert!(dir.join("mcp.json").exists());
        assert_eq!(encode_tool_name("playwright", "browser navigate"), "mcp__playwright__browser_navigate");

        let ws = dir.join("ws");
        let _ = std::fs::create_dir_all(ws.join(".mweft"));
        std::fs::write(
            dir.join("mcp.json"),
            r#"{"mcpServers":{"fs":{"command":"npx","args":["a"]},"disabled_srv":{"command":"x","disabled":true}}}"#,
        )
        .unwrap();
        std::fs::write(
            ws.join(".mweft").join("mcp.json"),
            r#"{"mcpServers":{"pdf":{"url":"http://127.0.0.1:9999/mcp"}}}"#,
        )
        .unwrap();
        let merged = load_merged_servers(Some(&dir), Some(&ws));
        assert!(merged.contains_key("fs"));
        assert!(merged.contains_key("pdf"));
        assert!(!merged.contains_key("disabled_srv"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
