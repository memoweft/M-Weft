//! Core DSH-parity tools: web_search, web_fetch, read_image, glob_files, todo_write, health_query.
//! All schemas and prompts are written in crisp English for optimal LLM reasoning and tool calling.

use crate::tools::{check_approval, ToolContext, ToolOutput};
use crate::AgentError;
use base64::Engine;
use ignore::WalkBuilder;
use regex::Regex;
use rusqlite::params;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub fn web_and_utility_tool_defs() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "Search the public web for up-to-date information, documentation, news, or answers. Always pass `queries` as a non-empty array of search query strings.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "queries": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "One to three focused search queries."
                        },
                        "maxResults": { "type": "integer", "description": "Max results per query (default 6, max 10)." }
                    },
                    "required": ["queries"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "web_fetch",
                "description": "Fetch a public or localhost HTTP/HTTPS URL and extract its title, headings outline, and clean readable text without launching a browser.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": { "type": "string", "description": "Target HTTP or HTTPS URL." },
                        "maxChars": { "type": "integer", "description": "Maximum text characters to return (default 8000, max 20000)." }
                    },
                    "required": ["url"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "read_image",
                "description": "Load a local image file (.png, .jpg, .jpeg, .webp, .gif) into multimodal vision context so you can inspect screenshots, diagrams, or photos directly.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative or absolute path to the image file." }
                    },
                    "required": ["path"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "glob_files",
                "description": "Recursively find files matching a filename/path wildcard pattern (e.g. '*.rs', '**/Cargo.toml', '*report*.pdf') respecting .gitignore.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Wildcard pattern (* and ?) matched against relative path or file name." },
                        "path": { "type": "string", "description": "Optional base directory (defaults to workspace root)." },
                        "limit": { "type": "integer", "description": "Maximum paths to return (default 100, max 300)." }
                    },
                    "required": ["pattern"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "todo_write",
                "description": "Create or update an explicit task checklist for multi-step work so progress stays structured and verified.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "items": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "id": { "type": "string" },
                                    "content": { "type": "string" },
                                    "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "cancelled"] }
                                },
                                "required": ["content", "status"]
                            }
                        }
                    },
                    "required": ["items"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "health_query",
                "description": "Query the user's recorded personal health overview or metric history (sleep, stress, activity, heart rate, computer usage) from local storage.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "metric": { "type": "string", "description": "Use 'overview' for summary, or a metric id such as 'sleep', 'stress', 'steps', 'computer_usage'." },
                        "days": { "type": "integer", "description": "Number of recent days to query (default 7, max 90)." }
                    }
                }
            }
        }),
    ]
}

pub async fn execute_web_or_utility_tool(
    ctx: &ToolContext,
    name: &str,
    raw_args: &str,
    args: &Value,
) -> Option<Result<ToolOutput, AgentError>> {
    match name {
        "web_search" => Some(exec_web_search(ctx, raw_args, args).await),
        "web_fetch" => Some(exec_web_fetch(ctx, raw_args, args).await),
        "read_image" => Some(exec_read_image(ctx, args)),
        "glob_files" => Some(exec_glob_files(ctx, args)),
        "todo_write" => Some(exec_todo_write(args)),
        "health_query" => Some(exec_health_query(ctx, args)),
        _ => None,
    }
}

fn strip_html_tags(input: &str) -> String {
    let re_script = Regex::new(r"(?is)<(?:script|style|noscript|svg)[^>]*>.*?</(?:script|style|noscript|svg)>").unwrap();
    let no_scripts = re_script.replace_all(input, " ");
    let re_block = Regex::new(r"(?i)</?(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|pre|blockquote)[^>]*>").unwrap();
    let with_breaks = re_block.replace_all(&no_scripts, "\n");
    let re_tags = Regex::new(r"(?s)<[^>]+>").unwrap();
    let raw = re_tags.replace_all(&with_breaks, " ");
    let decoded = raw
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ");
    decoded
        .lines()
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

async fn exec_web_search(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "web_search", raw_args, false).await?;
    let mut queries: Vec<String> = args
        .get("queries")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect())
        .unwrap_or_default();
    if queries.is_empty() {
        if let Some(q) = args.get("query").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            queries.push(q.to_string());
        }
    }
    if queries.is_empty() {
        return Err(AgentError::Tool("missing non-empty `queries` array".into()));
    }
    let max_results = args.get("maxResults").and_then(Value::as_u64).unwrap_or(6).clamp(1, 10) as usize;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build()
        .map_err(|e| AgentError::Tool(e.to_string()))?;

    let link_re = Regex::new(r#"(?is)<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>(.*?)</a>"#).unwrap();
    let snip_re = Regex::new(r#"(?is)<(?:a|div)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</(?:a|div)>"#).unwrap();

    let mut all_groups = Vec::new();
    for q in queries.into_iter().take(3) {
        let url = format!("https://html.duckduckgo.com/html/?q={}", percent_encode(&q));
        let html = match client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => resp.text().await.unwrap_or_default(),
            Ok(resp) => {
                all_groups.push(json!({ "query": q, "error": format!("HTTP {}", resp.status()), "results": [] }));
                continue;
            }
            Err(e) => {
                all_groups.push(json!({ "query": q, "error": e.to_string(), "results": [] }));
                continue;
            }
        };
        let snippets: Vec<String> = snip_re
            .captures_iter(&html)
            .map(|c| strip_html_tags(&c[1]))
            .collect();
        let mut results = Vec::new();
        for (idx, cap) in link_re.captures_iter(&html).take(max_results).enumerate() {
            let raw_href = cap[1].replace("&amp;", "&");
            let clean_url = extract_ddg_target(&raw_href).unwrap_or(raw_href);
            let title = strip_html_tags(&cap[2]);
            let snippet = snippets.get(idx).cloned().unwrap_or_default();
            results.push(json!({ "title": title, "url": clean_url, "snippet": snippet }));
        }
        all_groups.push(json!({ "query": q, "results": results }));
    }
    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&json!({ "searches": all_groups })).unwrap_or_default(),
    ))
}

fn extract_ddg_target(href: &str) -> Option<String> {
    let idx = href.find("uddg=")?;
    let rest = &href[idx + 5..];
    let encoded = rest.split('&').next().unwrap_or(rest);
    Some(percent_decode(encoded))
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

async fn exec_web_fetch(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "web_fetch", raw_args, false).await?;
    let raw_url = args
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AgentError::Tool("missing url".into()))?;
    let url = if raw_url.starts_with("http://") || raw_url.starts_with("https://") {
        raw_url.to_string()
    } else {
        format!("https://{raw_url}")
    };
    let max_chars = args.get("maxChars").and_then(Value::as_u64).unwrap_or(8000).clamp(500, 20_000) as usize;
    let is_loopback = url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost");
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("M-Weft/2.0 (WebFetch)");
    if is_loopback {
        builder = builder.no_proxy();
    }
    let client = builder.build().map_err(|e| AgentError::Tool(e.to_string()))?;
    let resp = client.get(&url).send().await.map_err(|e| AgentError::Tool(format!("fetch failed: {e}")))?;
    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let final_url = resp.url().to_string();
    let body = resp.text().await.map_err(|e| AgentError::Tool(e.to_string()))?;

    let (title, headings, text) = if content_type.contains("html") || body.trim_start().starts_with('<') {
        let title_re = Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap();
        let title = title_re
            .captures(&body)
            .map(|c| strip_html_tags(&c[1]))
            .unwrap_or_default();
        let h_re = Regex::new(r"(?is)<h[1-3][^>]*>(.*?)</h[1-3]>").unwrap();
        let headings: Vec<String> = h_re
            .captures_iter(&body)
            .map(|c| strip_html_tags(&c[1]))
            .filter(|h| !h.is_empty())
            .take(20)
            .collect();
        let clean = strip_html_tags(&body);
        (title, headings, clean.chars().take(max_chars).collect::<String>())
    } else {
        (String::new(), Vec::new(), body.chars().take(max_chars).collect::<String>())
    };

    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&json!({
            "url": final_url,
            "status": status,
            "contentType": content_type,
            "title": title,
            "headings": headings,
            "content": text,
        }))
        .unwrap_or_default(),
    ))
}

fn exec_read_image(ctx: &ToolContext, args: &Value) -> Result<ToolOutput, AgentError> {
    let raw = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing path".into()))?;
    let p = PathBuf::from(raw);
    let full = if p.is_absolute() { p } else { ctx.workspace_root.join(p) };
    let bytes = std::fs::read(&full).map_err(|e| AgentError::Tool(format!("read_image failed: {e}")))?;
    if bytes.len() > 4 * 1024 * 1024 {
        return Err(AgentError::Tool("image exceeds 4 MB limit".into()));
    }
    let ext = full
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "image/jpeg",
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let fp = full.to_string_lossy().to_string();
    Ok(ToolOutput {
        text: json!({ "loaded": true, "path": fp, "mime": mime, "bytes": bytes.len() }).to_string(),
        file_path: Some(fp.clone()),
        image_path: Some(fp),
        image_data_url: Some(format!("data:{mime};base64,{b64}")),
        is_output_artifact: false,
    })
}

fn glob_to_regex(pattern: &str) -> Result<Regex, AgentError> {
    let mut re = String::from("(?i)");
    let norm = pattern.replace('\\', "/");
    let has_slash = norm.contains('/');
    if has_slash {
        re.push('^');
    } else {
        re.push_str("(?:^|/)");
    }
    let chars: Vec<char> = norm.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    re.push_str(".*");
                    i += 2;
                    if i < chars.len() && chars[i] == '/' {
                        i += 1;
                    }
                    continue;
                }
                re.push_str("[^/]*");
            }
            '?' => re.push_str("[^/]"),
            c => re.push_str(&regex::escape(&c.to_string())),
        }
        i += 1;
    }
    re.push('$');
    Regex::new(&re).map_err(|e| AgentError::Tool(format!("invalid glob pattern: {e}")))
}

fn exec_glob_files(ctx: &ToolContext, args: &Value) -> Result<ToolOutput, AgentError> {
    let pattern = args
        .get("pattern")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing pattern".into()))?;
    let re = glob_to_regex(pattern)?;
    let base: PathBuf = match args.get("path").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        Some(raw) => {
            let p = Path::new(raw);
            if p.is_absolute() { p.to_path_buf() } else { ctx.workspace_root.join(p) }
        }
        None => ctx.workspace_root.clone(),
    };
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(100).clamp(1, 300) as usize;
    let mut matches = Vec::new();
    for entry in WalkBuilder::new(&base).max_depth(Some(8)).build().flatten() {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(&base)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        if re.is_match(&rel) {
            matches.push(rel);
            if matches.len() >= limit {
                break;
            }
        }
    }
    Ok(ToolOutput::plain(
        if matches.is_empty() {
            "(no matching files)".to_string()
        } else {
            matches.join("\n")
        },
    ))
}

fn exec_todo_write(args: &Value) -> Result<ToolOutput, AgentError> {
    let items = args
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| AgentError::Tool("missing items array".into()))?;
    let mut done = 0usize;
    let mut lines = Vec::new();
    for (idx, it) in items.iter().enumerate() {
        let status = it.get("status").and_then(Value::as_str).unwrap_or("pending");
        let content = it.get("content").and_then(Value::as_str).unwrap_or("");
        if status == "completed" {
            done += 1;
        }
        let mark = match status {
            "completed" => "[x]",
            "in_progress" => "[~]",
            "cancelled" => "[-]",
            _ => "[ ]",
        };
        lines.push(format!("{}. {mark} {content}", idx + 1));
    }
    Ok(ToolOutput::plain(format!(
        "Task checklist updated ({done}/{} completed):\n{}",
        items.len(),
        lines.join("\n")
    )))
}

fn exec_health_query(ctx: &ToolContext, args: &Value) -> Result<ToolOutput, AgentError> {
    let metric = args.get("metric").and_then(Value::as_str).unwrap_or("overview");
    let days = args.get("days").and_then(Value::as_i64).unwrap_or(7).clamp(1, 90);
    let Some(ref db) = ctx.db else {
        return Ok(ToolOutput::plain(
            json!({ "connected": false, "metric": metric, "days": days, "records": [] }).to_string(),
        ));
    };
    let rows: Vec<Value> = db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT metric, day, value, unit, source, recorded_at
                 FROM health_metrics WHERE owner_id = ?1 ORDER BY day DESC, recorded_at DESC LIMIT ?2",
            )?;
            let mapped = stmt.query_map(params![ctx.owner_id, days * 8], |r| {
                Ok(json!({
                    "metric": r.get::<_, String>(0)?,
                    "day": r.get::<_, String>(1)?,
                    "value": r.get::<_, f64>(2)?,
                    "unit": r.get::<_, String>(3)?,
                    "source": r.get::<_, String>(4)?,
                    "recordedAt": r.get::<_, String>(5)?,
                }))
            })?;
            Ok(mapped.filter_map(Result::ok).collect())
        })
        .unwrap_or_default();
    let filtered: Vec<Value> = if metric == "overview" {
        rows
    } else {
        rows.into_iter()
            .filter(|r| r["metric"].as_str() == Some(metric))
            .collect()
    };
    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&json!({
            "metric": metric,
            "days": days,
            "count": filtered.len(),
            "records": filtered,
        }))
        .unwrap_or_default(),
    ))
}
