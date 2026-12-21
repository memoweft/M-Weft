//! Persistent stdio MCP subprocess pool and bounded tool-discovery cache.
//! Keeps stateful MCP servers (e.g. Playwright, database sessions) alive across tool calls
//! and avoids respawning heavy stdio servers on every normal chat turn.

use crate::mcp::{McpServerSpec, McpToolSpec};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

const TOOL_CACHE_TTL: Duration = Duration::from_secs(60);

struct PersistentStdioClient {
    fingerprint: String,
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    next_id: u64,
}

impl PersistentStdioClient {
    async fn spawn(spec: &McpServerSpec, fingerprint: String) -> Result<Self, String> {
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
            cmd.creation_flags(0x0800_0000);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to start MCP server `{cmd_str}`: {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "failed to open MCP stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "failed to open MCP stdout".to_string())?;

        let mut client = Self {
            fingerprint,
            child,
            stdin,
            lines: BufReader::new(stdout).lines(),
            next_id: 1,
        };
        let init_params = json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "M-Weft", "version": env!("CARGO_PKG_VERSION") }
        });
        let _ = client.request("initialize", init_params).await?;
        client.notify("notifications/initialized", json!({})).await?;
        Ok(client)
    }

    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let line = format!("{msg}\n");
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("MCP stdin write failed: {e}"))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| format!("MCP stdin flush failed: {e}"))
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let line = format!("{req}\n");
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("MCP stdin write failed: {e}"))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| format!("MCP stdin flush failed: {e}"))?;

        let fut = async {
            loop {
                let Some(raw_line) = self
                    .lines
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
                    return Ok(val.get("result").cloned().unwrap_or_else(|| json!({})));
                }
            }
        };

        tokio::time::timeout(Duration::from_secs(25), fut)
            .await
            .map_err(|_| format!("MCP stdio `{method}` timed out (25s)"))?
    }
}

impl Drop for PersistentStdioClient {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

static STDIO_POOL: LazyLock<Mutex<HashMap<String, Arc<Mutex<PersistentStdioClient>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct ToolCacheEntry {
    fingerprint: String,
    cached_at: Instant,
    tools: Vec<McpToolSpec>,
}

static TOOL_CACHE: LazyLock<Mutex<HashMap<String, ToolCacheEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn spec_fingerprint(spec: &McpServerSpec) -> String {
    serde_json::to_string(spec).unwrap_or_default()
}

pub(crate) async fn stdio_pool_request(
    server_key: &str,
    spec: &McpServerSpec,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let fp = spec_fingerprint(spec);
    let existing = {
        let pool = STDIO_POOL.lock().await;
        pool.get(server_key).cloned()
    };

    if let Some(client_arc) = existing {
        let mut client = client_arc.lock().await;
        if client.fingerprint == fp && client.is_alive() {
            if let Ok(res) = client.request(method, params.clone()).await {
                return Ok(res);
            }
        }
    }

    let mut fresh = PersistentStdioClient::spawn(spec, fp).await?;
    let res = fresh.request(method, params).await;
    if res.is_ok() {
        let mut pool = STDIO_POOL.lock().await;
        pool.insert(server_key.to_string(), Arc::new(Mutex::new(fresh)));
    } else {
        let mut pool = STDIO_POOL.lock().await;
        pool.remove(server_key);
    }
    res
}

pub(crate) async fn cached_tools_get(cache_key: &str, fingerprint: &str) -> Option<Vec<McpToolSpec>> {
    let guard = TOOL_CACHE.lock().await;
    let entry = guard.get(cache_key)?;
    if entry.fingerprint == fingerprint && entry.cached_at.elapsed() < TOOL_CACHE_TTL {
        Some(entry.tools.clone())
    } else {
        None
    }
}

pub(crate) async fn cached_tools_put(cache_key: String, fingerprint: String, tools: Vec<McpToolSpec>) {
    let mut guard = TOOL_CACHE.lock().await;
    guard.insert(
        cache_key,
        ToolCacheEntry {
            fingerprint,
            cached_at: Instant::now(),
            tools,
        },
    );
}
