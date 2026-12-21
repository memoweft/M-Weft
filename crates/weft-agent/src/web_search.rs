//! Resilient multi-engine `web_search` implementation (Bing + 360 Search + DuckDuckGo fallback).

use crate::tools::{check_approval, ToolContext, ToolOutput};
use crate::AgentError;
use base64::Engine;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;

#[derive(Debug, Clone)]
pub(crate) struct SearchHit { pub title: String, pub url: String, pub snippet: String, pub engine: &'static str }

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

pub(crate) fn percent_decode(s: &str) -> String {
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

pub(crate) fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = input[i..].find(';').filter(|&p| p > 1 && p <= 12) {
                let ent = &input[i + 1..i + semi_rel];
                let decoded = match ent {
                    "amp" => Some("&".to_string()),
                    "lt" => Some("<".to_string()),
                    "gt" => Some(">".to_string()),
                    "quot" => Some("\"".to_string()),
                    "apos" => Some("'".to_string()),
                    "nbsp" | "ensp" | "emsp" | "thinsp" => Some(" ".to_string()),
                    "middot" => Some("·".to_string()),
                    "mdash" => Some("—".to_string()),
                    "ndash" => Some("–".to_string()),
                    "hellip" => Some("…".to_string()),
                    "laquo" => Some("«".to_string()),
                    "raquo" => Some("»".to_string()),
                    "copy" => Some("©".to_string()),
                    _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                        u32::from_str_radix(&ent[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                            .map(|c| c.to_string())
                    }
                    _ if ent.starts_with('#') => ent[1..]
                        .parse::<u32>()
                        .ok()
                        .and_then(char::from_u32)
                        .map(|c| c.to_string()),
                    _ => None,
                };
                if let Some(rep) = decoded {
                    out.push_str(&rep);
                    i += semi_rel + 1;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub(crate) fn clean_html_text(raw: &str) -> String {
    let re_script = Regex::new(r"(?is)<(script|style|noscript)[^>]*>.*?</(script|style|noscript)>").unwrap();
    let re_tag = Regex::new(r"(?is)<[^>]+>").unwrap();
    let re_ws = Regex::new(r"\s+").unwrap();
    let no_script = re_script.replace_all(raw, " ");
    let no_tags = re_tag.replace_all(&no_script, " ");
    let decoded = decode_html_entities(&no_tags);
    re_ws.replace_all(decoded.trim(), " ").into_owned()
}

fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c as u32,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        )
    })
}

fn decode_bing_url(raw_href: &str) -> String {
    let href = decode_html_entities(raw_href);
    if let Some(pos) = href.find("u=a1") {
        let rest = &href[pos + 4..];
        let token = rest.split('&').next().unwrap_or(rest).trim_end_matches('=');
        if let Ok(bytes) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(token) {
            if let Ok(decoded) = String::from_utf8(bytes) {
                if decoded.starts_with("http://") || decoded.starts_with("https://") {
                    return decoded;
                }
            }
        }
    }
    href
}

fn extract_ddg_target(href: &str) -> Option<String> {
    let idx = href.find("uddg=")?;
    let rest = &href[idx + 5..];
    let encoded = rest.split('&').next().unwrap_or(rest);
    Some(percent_decode(encoded))
}

pub(crate) fn parse_bing_html(html: &str, max_results: usize) -> Vec<SearchHit> {
    let li_re = Regex::new(r#"(?is)<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>(.*?)</li>"#).unwrap();
    let h2_re = Regex::new(r#"(?is)<h2[^>]*>(.*?)</h2>"#).unwrap();
    let a_re = Regex::new(r#"(?is)<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>"#).unwrap();
    let p_re = Regex::new(r#"(?is)<p[^>]*>(.*?)</p>"#).unwrap();
    let cap_re = Regex::new(r#"(?is)class="[^"]*\bb_caption\b[^"]*"[^>]*>(.*?)</div>"#).unwrap();

    let mut out = Vec::new();
    for cap in li_re.captures_iter(html) {
        let body = &cap[1];
        let Some(h2) = h2_re.captures(body).map(|c| c[1].to_string()) else {
            continue;
        };
        let Some(a) = a_re.captures(&h2) else {
            continue;
        };
        let url = decode_bing_url(&a[1]);
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            continue;
        }
        let title = clean_html_text(&a[2]);
        if title.is_empty() {
            continue;
        }
        let snip_src = p_re
            .captures(body)
            .or_else(|| cap_re.captures(body))
            .map(|c| c[1].to_string())
            .unwrap_or_default();
        let snippet = clean_html_text(&snip_src);
        out.push(SearchHit {
            title,
            url,
            snippet,
            engine: "bing",
        });
        if out.len() >= max_results {
            break;
        }
    }
    out
}

pub(crate) fn parse_so360_html(html: &str, max_results: usize) -> Vec<SearchHit> {
    let li_re = Regex::new(r#"(?is)<li\b[^>]*class="[^"]*\bres-list\b[^"]*"[^>]*>(.*?)</li>"#).unwrap();
    let h3_re = Regex::new(r#"(?is)<h3[^>]*>(.*?)</h3>"#).unwrap();
    let mdurl_re = Regex::new(r#"(?is)data-mdurl="([^"]+)""#).unwrap();
    let href_re = Regex::new(r#"(?is)href="([^"]+)""#).unwrap();
    let desc_re = Regex::new(r#"(?is)<p[^>]*class="[^"]*res-desc[^"]*"[^>]*>(.*?)</p>"#).unwrap();

    let mut out = Vec::new();
    for cap in li_re.captures_iter(html) {
        let body = &cap[1];
        let Some(h3) = h3_re.captures(body).map(|c| c[1].to_string()) else {
            continue;
        };
        let title = clean_html_text(&h3);
        if title.is_empty() {
            continue;
        }
        let raw_url = mdurl_re
            .captures(&h3)
            .or_else(|| href_re.captures(&h3))
            .map(|c| decode_html_entities(&c[1]))
            .unwrap_or_default();
        if !(raw_url.starts_with("http://") || raw_url.starts_with("https://")) {
            continue;
        }
        let snip_src = desc_re
            .captures(body)
            .map(|c| c[1].to_string())
            .unwrap_or_else(|| h3_re.replace(body, "").into_owned());
        let snippet: String = clean_html_text(&snip_src).chars().take(280).collect();
        out.push(SearchHit {
            title,
            url: raw_url,
            snippet,
            engine: "so360",
        });
        if out.len() >= max_results {
            break;
        }
    }
    out
}

pub(crate) fn parse_ddg_html(html: &str, max_results: usize) -> Vec<SearchHit> {
    let link_re =
        Regex::new(r#"(?is)<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>(.*?)</a>"#)
            .unwrap();
    let snip_re = Regex::new(
        r#"(?is)<(?:a|div)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</(?:a|div)>"#,
    )
    .unwrap();
    let snippets: Vec<String> = snip_re
        .captures_iter(html)
        .map(|c| clean_html_text(&c[1]))
        .collect();
    let mut out = Vec::new();
    for (idx, cap) in link_re.captures_iter(html).take(max_results).enumerate() {
        let raw_href = decode_html_entities(&cap[1]);
        let url = extract_ddg_target(&raw_href).unwrap_or(raw_href);
        let title = clean_html_text(&cap[2]);
        if title.is_empty() || !(url.starts_with("http://") || url.starts_with("https://")) {
            continue;
        }
        let snippet = snippets.get(idx).cloned().unwrap_or_default();
        out.push(SearchHit {
            title,
            url,
            snippet,
            engine: "ddg",
        });
    }
    out
}

async fn search_bing(
    client: &reqwest::Client,
    q: &str,
    chinese: bool,
    max_results: usize,
) -> Result<Vec<SearchHit>, String> {
    let lang = if chinese { "setlang=zh-CN" } else { "ensearch=1" };
    let url = format!(
        "https://cn.bing.com/search?q={}&{lang}&count={}",
        percent_encode(q),
        max_results.max(8)
    );
    let resp = client
        .get(&url)
        .header(
            reqwest::header::ACCEPT_LANGUAGE,
            if chinese {
                "zh-CN,zh;q=0.9,en;q=0.8"
            } else {
                "en-US,en;q=0.9,zh-CN;q=0.7"
            },
        )
        .send()
        .await
        .map_err(|e| format!("bing: {e}"))?;
    if resp.status() != reqwest::StatusCode::OK {
        return Err(format!("bing: HTTP {}", resp.status()));
    }
    let html = resp.text().await.map_err(|e| format!("bing: {e}"))?;
    Ok(parse_bing_html(&html, max_results))
}

async fn search_so360(
    client: &reqwest::Client,
    q: &str,
    max_results: usize,
) -> Result<Vec<SearchHit>, String> {
    let url = format!("https://www.so.com/s?q={}", percent_encode(q));
    let resp = client
        .get(&url)
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9")
        .send()
        .await
        .map_err(|e| format!("so360: {e}"))?;
    if resp.status() != reqwest::StatusCode::OK {
        return Err(format!("so360: HTTP {}", resp.status()));
    }
    let html = resp.text().await.map_err(|e| format!("so360: {e}"))?;
    Ok(parse_so360_html(&html, max_results))
}

async fn search_ddg(
    client: &reqwest::Client,
    q: &str,
    max_results: usize,
) -> Result<Vec<SearchHit>, String> {
    let url = format!("https://html.duckduckgo.com/html/?q={}", percent_encode(q));
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("ddg: {e}"))?;
    // DDG returns HTTP 202 on anti-bot challenge pages — require strict 200 OK.
    if resp.status() != reqwest::StatusCode::OK {
        return Err(format!("ddg: HTTP {} (anti-bot or blocked)", resp.status()));
    }
    let html = resp.text().await.map_err(|e| format!("ddg: {e}"))?;
    Ok(parse_ddg_html(&html, max_results))
}

fn merge_interleaved(lists: Vec<Vec<SearchHit>>, max_results: usize) -> Vec<SearchHit> {
    let mut merged = Vec::new();
    let mut seen = HashSet::new();
    let max_len = lists.iter().map(Vec::len).max().unwrap_or(0);
    for idx in 0..max_len {
        for list in &lists {
            if let Some(hit) = list.get(idx) {
                let norm = hit.url.trim_end_matches('/').to_ascii_lowercase();
                if seen.insert(norm) {
                    merged.push(hit.clone());
                    if merged.len() >= max_results {
                        return merged;
                    }
                }
            }
        }
    }
    merged
}

fn push_search_res(
    lists: &mut Vec<Vec<SearchHit>>,
    errors: &mut Vec<String>,
    res: Result<Vec<SearchHit>, String>,
) {
    match res {
        Ok(v) if !v.is_empty() => lists.push(v),
        Ok(_) => {}
        Err(e) => errors.push(e),
    }
}

pub(crate) async fn exec_web_search(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "web_search", raw_args, false).await?;
    let mut queries: Vec<String> = args
        .get("queries")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if queries.is_empty() {
        if let Some(q) = args
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            queries.push(q.to_string());
        }
    }
    if queries.is_empty() {
        return Err(AgentError::Tool("missing non-empty `queries` array".into()));
    }
    let max_results = args
        .get("maxResults")
        .and_then(Value::as_u64)
        .unwrap_or(6)
        .clamp(1, 10) as usize;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build()
        .map_err(|e| AgentError::Tool(e.to_string()))?;

    let mut all_groups = Vec::new();
    for q in queries.into_iter().take(3) {
        let chinese = has_cjk(&q);
        let mut errors = Vec::new();
        let mut lists = Vec::new();
        if chinese {
            let (b, s) = tokio::join!(
                search_bing(&client, &q, true, max_results),
                search_so360(&client, &q, max_results)
            );
            push_search_res(&mut lists, &mut errors, b);
            push_search_res(&mut lists, &mut errors, s);
        } else {
            push_search_res(&mut lists, &mut errors, search_bing(&client, &q, false, max_results).await);
            if lists.is_empty() { push_search_res(&mut lists, &mut errors, search_ddg(&client, &q, max_results).await); }
            if lists.is_empty() { push_search_res(&mut lists, &mut errors, search_bing(&client, &q, true, max_results).await); }
        }
        if lists.is_empty() && chinese { push_search_res(&mut lists, &mut errors, search_ddg(&client, &q, max_results).await); }

        let hits = merge_interleaved(lists, max_results);
        let results: Vec<Value> = hits
            .iter()
            .map(|h| {
                json!({
                    "title": h.title,
                    "url": h.url,
                    "snippet": h.snippet,
                    "engine": h.engine,
                })
            })
            .collect();
        let mut entry = json!({ "query": q, "results": results });
        if results.is_empty() && !errors.is_empty() {
            if let Some(m) = entry.as_object_mut() {
                m.insert("error".to_string(), json!(errors.join("; ")));
            }
        }
        all_groups.push(entry);
    }

    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&json!({ "searches": all_groups })).unwrap_or_default(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_html_entities_and_bing_redirect_urls() {
        assert_eq!(decode_html_entities("A&ensp;&#0183;&nbsp;&amp;B&quot;"), "A · &B\"");
        let target = "https://www.cnblogs.com/wlfg/p/20426147";
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(target);
        let href = format!("https://cn.bing.com/ck/a?!&&p=123&u=a1{b64}&ntb=1");
        assert_eq!(decode_bing_url(&href), target);
    }

    #[test]
    fn parses_bing_and_so360_organic_results_and_skips_skeleton_cards() {
        let target = "https://example.com/lumos";
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(target);
        let bing_html = format!(
            r#"<ol><li class="b_algo"><h2><a href="https://cn.bing.com/ck/a?u=a1{b64}&amp;ntb=1">Lumos &amp; AI</a></h2><div class="b_caption"><p>2026&#183;GEO platform overview</p></div></li></ol>"#
        );
        let hits = parse_bing_html(&bing_html, 5);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "Lumos & AI");
        assert_eq!(hits[0].url, target);
        assert_eq!(hits[0].snippet, "2026·GEO platform overview");

        let so_html = r#"
          <li class="res-list"><style>.ad{}</style></li>
          <li class="res-list"><h3 class="res-title"><a data-mdurl="https://www.cnblogs.com/wlfg/p/20426147" href="https://so.com/link">Lumos AI 3.0 GEO</a></h3><p class="res-desc">19800/year&nbsp;GEO package</p></li>
        "#;
        let so_hits = parse_so360_html(so_html, 5);
        assert_eq!(so_hits.len(), 1);
        assert_eq!(so_hits[0].url, "https://www.cnblogs.com/wlfg/p/20426147");
        assert_eq!(so_hits[0].snippet, "19800/year GEO package");
    }

    #[tokio::test]
    #[ignore]
    async fn live_multi_engine_search_returns_real_chinese_and_english_results() {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
            .build()
            .unwrap();
        let (zh_b, zh_s) = tokio::join!(
            search_bing(&client, "Lumos AI 3.0 推广", true, 5),
            search_so360(&client, "Lumos AI 3.0 推广", 5)
        );
        let zh = merge_interleaved(vec![zh_b.unwrap_or_default(), zh_s.unwrap_or_default()], 6);
        let en = search_bing(&client, "Tauri 2 Webview set_bounds Rust", false, 5).await.unwrap();
        println!("ZH_HITS={}", zh.len());
        for h in &zh { println!("  [{}] {} -> {}", h.engine, h.title, h.url); }
        println!("EN_HITS={}", en.len());
        for h in &en { println!("  [{}] {} -> {}", h.engine, h.title, h.url); }
        assert!(!zh.is_empty(), "Chinese multi-engine search returned empty");
        assert!(!en.is_empty(), "English Bing search returned empty");
    }
}
