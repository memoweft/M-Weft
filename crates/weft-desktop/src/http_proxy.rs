//! CORS-free native HTTP proxy with an RFC-6265 cookie jar for M-Weft Cloud
//! OIDC/DPoP authorization flows (`https://api.weftmate.com/personal/v1/cloud/*`).
//!
//! `app-authorization.mjs` requires HttpOnly `wm_cloud_interaction*` and
//! `wm_cloud_resume*` cookies to persist across `/auth/authorization`,
//! `/auth/login` (or `/auth/opaque/*` or `/auth/login/code/*`), and
//! `/auth/authorization/resume`.

use reqwest::header::{COOKIE, SET_COOKIE};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone)]
struct StoredCookie {
    name: String,
    value: String,
    path: String,
    secure: bool,
}

#[derive(Default)]
struct CookieJar {
    /// Keyed by `(host_lowercase, path, cookie_name)`
    entries: HashMap<(String, String, String), StoredCookie>,
}

impl CookieJar {
    fn store_set_cookie(&mut self, host: &str, default_path: &str, header_val: &str) {
        let mut parts = header_val.split(';');
        let Some(first) = parts.next() else {
            return;
        };
        let Some((raw_name, raw_value)) = first.split_once('=') else {
            return;
        };
        let name = raw_name.trim().to_string();
        if name.is_empty() {
            return;
        }
        let value = raw_value.trim().to_string();
        let mut path = default_path.to_string();
        let mut secure = false;
        let mut expired = false;

        for attr in parts {
            let trimmed = attr.trim();
            if trimmed.eq_ignore_ascii_case("secure") {
                secure = true;
            } else if let Some((k, v)) = trimmed.split_once('=') {
                let kl = k.trim().to_ascii_lowercase();
                let vv = v.trim();
                if kl == "path" && !vv.is_empty() {
                    path = vv.to_string();
                } else if kl == "max-age" {
                    if let Ok(secs) = vv.parse::<i64>() {
                        if secs <= 0 {
                            expired = true;
                        }
                    }
                } else if kl == "expires" {
                    if vv.contains("1970") {
                        expired = true;
                    }
                }
            }
        }

        let key = (host.to_ascii_lowercase(), path.clone(), name.clone());
        if expired || value.is_empty() {
            self.entries.remove(&key);
        } else {
            self.entries.insert(
                key,
                StoredCookie {
                    name,
                    value,
                    path,
                    secure,
                },
            );
        }
    }

    fn cookie_header_for(&self, host: &str, req_path: &str, is_https: bool) -> Option<String> {
        let host_lc = host.to_ascii_lowercase();
        let mut matched: Vec<&StoredCookie> = self
            .entries
            .iter()
            .filter(|((h, _, _), c)| {
                *h == host_lc
                    && (!c.secure || is_https)
                    && path_matches(req_path, &c.path)
            })
            .map(|(_, c)| c)
            .collect();
        if matched.is_empty() {
            return None;
        }
        // Longer paths take precedence per RFC 6265 section 5.4.
        matched.sort_by(|a, b| {
            b.path
                .len()
                .cmp(&a.path.len())
                .then_with(|| a.name.cmp(&b.name))
        });
        let pairs: Vec<String> = matched
            .into_iter()
            .map(|c| format!("{}={}", c.name, c.value))
            .collect();
        Some(pairs.join("; "))
    }
}

fn path_matches(req_path: &str, cookie_path: &str) -> bool {
    if cookie_path == "/" || req_path == cookie_path {
        return true;
    }
    if req_path.starts_with(cookie_path) {
        if cookie_path.ends_with('/') {
            return true;
        }
        return req_path.as_bytes().get(cookie_path.len()) == Some(&b'/');
    }
    false
}

fn default_cookie_path(req_path: &str) -> &str {
    if !req_path.starts_with('/') {
        return "/";
    }
    match req_path.rfind('/') {
        Some(0) | None => "/",
        Some(idx) => &req_path[..idx],
    }
}

fn shared_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .expect("build reqwest client for desktop personal HTTP proxy")
    })
}

fn shared_jar() -> &'static Mutex<CookieJar> {
    static JAR: OnceLock<Mutex<CookieJar>> = OnceLock::new();
    JAR.get_or_init(|| Mutex::new(CookieJar::default()))
}

pub(crate) async fn proxy_personal_http_async(args: Value) -> Result<Value, String> {
    let url_str = args
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let parsed = reqwest::Url::parse(url_str).map_err(|_| "INVALID_URL".to_string())?;
    let allowed = match parsed.scheme() {
        "https" => true,
        "http" => matches!(
            parsed.host_str(),
            Some("127.0.0.1") | Some("localhost") | Some("[::1]") | Some("::1")
        ),
        _ => false,
    };
    if !allowed {
        return Err("FORBIDDEN_URL_SCHEME".to_string());
    }

    let method_str = args
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .to_ascii_uppercase();
    let method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|_| "INVALID_METHOD".to_string())?;

    let host = parsed.host_str().unwrap_or("").to_string();
    let req_path = parsed.path().to_string();
    let is_https = parsed.scheme() == "https";
    let default_origin = parsed.origin().ascii_serialization();

    let mut req = shared_client().request(method, parsed);
    let mut explicit_cookie: Option<String> = None;
    let mut has_origin = false;
    if let Some(hdrs) = args.get("headers").and_then(Value::as_object) {
        for (k, v) in hdrs {
            if let Some(val) = v.as_str() {
                if k.eq_ignore_ascii_case("cookie") {
                    explicit_cookie = Some(val.to_string());
                } else {
                    if k.eq_ignore_ascii_case("origin") {
                        has_origin = true;
                    }
                    req = req.header(k.as_str(), val);
                }
            }
        }
    }
    if !has_origin && default_origin != "null" {
        req = req.header("origin", &default_origin);
    }

    let jar_cookie = shared_jar()
        .lock()
        .ok()
        .and_then(|jar| jar.cookie_header_for(&host, &req_path, is_https));
    match (jar_cookie, explicit_cookie) {
        (Some(jc), Some(ec)) if !ec.trim().is_empty() => {
            req = req.header(COOKIE, format!("{jc}; {ec}"));
        }
        (Some(jc), _) => {
            req = req.header(COOKIE, jc);
        }
        (None, Some(ec)) if !ec.trim().is_empty() => {
            req = req.header(COOKIE, ec);
        }
        _ => {}
    }

    if let Some(body_str) = args.get("body").and_then(Value::as_str) {
        req = req.body(body_str.to_string());
    } else if let Some(body_b64) = args.get("bodyBase64").and_then(Value::as_str) {
        use base64::Engine as _;
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(body_b64) {
            req = req.body(bytes);
        }
    }

    let resp = req.send().await.map_err(|e| format!("NETWORK: {e}"))?;
    let status = resp.status().as_u16();
    let def_path = default_cookie_path(&req_path);
    if let Ok(mut jar) = shared_jar().lock() {
        for val in resp.headers().get_all(SET_COOKIE) {
            if let Ok(raw) = val.to_str() {
                jar.store_set_cookie(&host, def_path, raw);
            }
        }
    }
    let mut out_headers = serde_json::Map::new();
    for (k, v) in resp.headers() {
        if k == SET_COOKIE {
            continue;
        }
        if let Ok(s) = v.to_str() {
            out_headers.insert(
                k.as_str().to_ascii_lowercase(),
                Value::String(s.to_string()),
            );
        }
    }
    let text = resp.text().await.unwrap_or_default();
    let body: Value =
        serde_json::from_str(&text).unwrap_or_else(|_| json!({ "rawText": text }));
    Ok(json!({
        "status": status,
        "headers": out_headers,
        "body": body,
    }))
}

pub(crate) fn proxy_personal_http(args: &Value) -> Result<Value, String> {
    let owned = args.clone();
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => handle.block_on(proxy_personal_http_async(owned)),
        Err(_) => tauri::async_runtime::block_on(proxy_personal_http_async(owned)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_jar_stores_matches_and_expires_cloud_auth_cookies() {
        let mut jar = CookieJar::default();
        jar.store_set_cookie(
            "api.weftmate.com",
            "/personal/v1/cloud",
            "wm_cloud_interaction=abc123; Path=/personal/v1/cloud; HttpOnly; Secure; SameSite=None",
        );
        jar.store_set_cookie(
            "api.weftmate.com",
            "/personal/v1/cloud",
            "wm_cloud_interaction.sig=sig456; Path=/personal/v1/cloud; HttpOnly; Secure",
        );
        jar.store_set_cookie(
            "api.weftmate.com",
            "/personal/v1/cloud",
            "wm_cloud_session=old; Path=/personal/v1/cloud; Secure",
        );

        let hdr = jar
            .cookie_header_for("api.weftmate.com", "/personal/v1/cloud/auth/login", true)
            .expect("cookies sent over https");
        assert!(hdr.contains("wm_cloud_interaction=abc123"));
        assert!(hdr.contains("wm_cloud_interaction.sig=sig456"));
        assert!(hdr.contains("wm_cloud_session=old"));

        // Secure cookies must never leak over plain http.
        assert!(jar
            .cookie_header_for("api.weftmate.com", "/personal/v1/cloud/auth/login", false)
            .is_none());

        // Max-Age=0 must delete wm_cloud_session.
        jar.store_set_cookie(
            "api.weftmate.com",
            "/personal/v1/cloud",
            "wm_cloud_session=; Path=/personal/v1/cloud; Max-Age=0; Secure",
        );
        let after = jar
            .cookie_header_for("api.weftmate.com", "/personal/v1/cloud/auth/authorization/resume", true)
            .expect("remaining cookies");
        assert!(!after.contains("wm_cloud_session="));
        assert!(after.contains("wm_cloud_interaction=abc123"));
    }
}
