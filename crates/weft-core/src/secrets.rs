use regex::{Captures, Regex};
use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::LazyLock;

pub const MASK_STARS: &str = "••••••••";

static NON_SECRET_TOKENS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "http", "https", "ssh", "sftp", "ftp", "tcp", "udp", "smb", "rdp", "win10", "win11",
        "windows", "macos", "linux", "ubuntu", "debian", "centos", "android", "ios", "port",
        "none", "null", "true", "false", "localhost", "root", "admin", "user",
    ]
    .into_iter()
    .collect()
});

static IPV4_EXACT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{1,3}(?:\.\d{1,3}){3}$").unwrap());
static IPV4_IN_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b\d{1,3}(?:\.\d{1,3}){3}\b").unwrap());
static ONLY_HAN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{Han}]+$").unwrap());
static ONLY_STARS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[*•]+$").unwrap());

static URI_CRED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)([a-z][a-z0-9+.-]*://[^\s/:@]+:)([^\s/@]{3,})(@)").unwrap());
static LABELED_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)((?:登录|开机|锁屏|管理|账号|服务器|WiFi|Wi-Fi|SSH|SMB|数据库|邮箱)?(?:密码|口令|通行码|密钥|秘钥|令牌|授权码|pin码|password|passwd|pwd|passphrase|secret|api[ _-]?key|access[ _-]?token|token)\s*[:：=是为]\s*)([^\s，。；,;、）)\]\x22']+)").unwrap()
});
static SPACE_LABELED_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)((?:密码|口令|密钥|秘钥|password|passwd|pwd|secret|token)\s+)([A-Za-z0-9!@#$%^&*_+\-=.~?]{4,})").unwrap()
});
static ACCOUNT_PAIR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(^|[\s,，;；:：(（\[【])((?:root|admin|administrator|ubuntu|centos|debian|ec2-user|sa|postgres|mysql|redis|ftp|ssh|user)\s*[/／:：]\s*)([A-Za-z0-9!@#$%^&*_+\-=.~?]{4,})(?:$|[\s,，。;；)）\]】])").unwrap()
});
static IPV4_USER_PASS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(\b(?:root|admin|administrator|ubuntu|centos|debian|ec2-user|sa|postgres|mysql|redis|ftp|ssh|user)\b\s+)([A-Za-z0-9!@#$%^&*_+\-=.~?]{5,})(?:$|[\s,，。;；)）\]】])").unwrap()
});
static API_KEY_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b").unwrap()
});
static SUB_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(https?://[^\s/]+/s/)([A-Za-z0-9_-]{8,})(/[^\s]*)?").unwrap());
static QUERY_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)([?&](?:token|secret|key|auth|pwd|password)=)([^&\s]{4,})").unwrap());
static PROXY_URI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(vless|vmess|trojan|ss|ssr|hy2|hysteria2)://[^\s]{8,}").unwrap());
static SECRET_DETECT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:(?:密码|口令|密钥|秘钥|通行码|授权码|令牌|password|passwd|pwd|secret|api[ _-]?key|access[ _-]?token)\s*[:：=是为]\s*\S{3,}|\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b|[a-z][a-z0-9+.-]*://[^\s/:@]+:[^\s/@]{3,}@|https?://[^\s]*(?:/s/[A-Za-z0-9_-]{8,}|/(?:shadowrocket|clash(?:\.ya?ml)?)|[?&](?:token|secret|key|auth)=[A-Za-z0-9._-]{8,})|\b(?:vless|vmess|trojan|ss|ssr|hy2|hysteria2)://[^\s]{8,})").unwrap()
});

/// Ultra-fast SIMD byte/substring pre-check so benign text never pays full regex scanning.
#[inline]
fn may_contain_secret_syntax(s: &str) -> bool {
    let b = s.as_bytes();
    // Fast ASCII triggers: URI/credentials/query/API-key prefixes/delimiters
    if b.contains(&b':') || b.contains(&b'/') || b.contains(&b'?') || b.contains(&b'=') || b.contains(&b'@') {
        return true;
    }
    if s.contains("sk-") || s.contains("ghp_") || s.contains("AIza") || s.contains("AKIA") {
        return true;
    }
    // Check space-separated credential keywords (case-insensitive ASCII or Chinese labels)
    let lower_ascii_hit = s.as_bytes().windows(3).any(|w| {
        w.eq_ignore_ascii_case(b"pwd")
            || w.eq_ignore_ascii_case(b"key")
            || w.eq_ignore_ascii_case(b"tok")
            || w.eq_ignore_ascii_case(b"pas")
            || w.eq_ignore_ascii_case(b"sec")
            || w.eq_ignore_ascii_case(b"roo")
            || w.eq_ignore_ascii_case(b"adm")
            || w.eq_ignore_ascii_case(b"use")
            || w.eq_ignore_ascii_case(b"ssh")
            || w.eq_ignore_ascii_case(b"ftp")
            || w.eq_ignore_ascii_case(b"sql")
    });
    if lower_ascii_hit {
        return true;
    }
    s.contains("密码")
        || s.contains("口令")
        || s.contains("密钥")
        || s.contains("秘钥")
        || s.contains("令牌")
        || s.contains("授权码")
        || s.contains("通行码")
        || s.contains("：")
        || s.contains("／")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaskResult {
    pub text: String,
    pub masked: bool,
}

fn looks_like_secret_token(token: &str) -> bool {
    let clean = token.trim();
    if clean.len() < 3 || ONLY_STARS_RE.is_match(clean) || IPV4_EXACT_RE.is_match(clean) {
        return false;
    }
    !NON_SECRET_TOKENS.contains(clean.to_ascii_lowercase().as_str())
}

pub fn contains_secret_material(text: &str) -> bool {
    let trimmed = text.trim();
    !trimmed.is_empty() && SECRET_DETECT_RE.is_match(trimmed)
}

pub fn mask_secret_text(raw: &str) -> MaskResult {
    if raw.is_empty() || !may_contain_secret_syntax(raw) {
        return MaskResult {
            text: raw.to_string(),
            masked: false,
        };
    }

    let mut masked = false;
    let mut out_lines: Vec<Cow<'_, str>> = Vec::new();
    for line in raw.split('\n') {
        if !may_contain_secret_syntax(line) {
            out_lines.push(Cow::Borrowed(line));
            continue;
        }
        let mut next: Cow<'_, str> = Cow::Borrowed(line);
        let has_scheme = line.contains("://");

        if has_scheme && line.contains('@') {
            if let Cow::Owned(s) = URI_CRED_RE.replace_all(&next, |caps: &Captures| {
                let secret = &caps[2];
                if !looks_like_secret_token(secret) {
                    return caps[0].to_string();
                }
                masked = true;
                format!("{}{}{}", &caps[1], MASK_STARS, &caps[3])
            }) {
                next = Cow::Owned(s);
            }
        }

        if let Cow::Owned(s) = LABELED_SECRET_RE.replace_all(&next, |caps: &Captures| {
            let val = &caps[2];
            if !looks_like_secret_token(val) || ONLY_HAN_RE.is_match(val) {
                return caps[0].to_string();
            }
            masked = true;
            format!("{}{}", &caps[1], MASK_STARS)
        }) {
            next = Cow::Owned(s);
        }

        if let Cow::Owned(s) = SPACE_LABELED_SECRET_RE.replace_all(&next, |caps: &Captures| {
            let val = &caps[2];
            if !looks_like_secret_token(val) {
                return caps[0].to_string();
            }
            masked = true;
            format!("{}{}", &caps[1], MASK_STARS)
        }) {
            next = Cow::Owned(s);
        }

        if next.contains('/') || next.contains('／') || next.contains(':') || next.contains('：') {
            if let Cow::Owned(s) = ACCOUNT_PAIR_RE.replace_all(&next, |caps: &Captures| {
                let full = &caps[0];
                let val = &caps[3];
                if !looks_like_secret_token(val) {
                    return full.to_string();
                }
                masked = true;
                let trailing = full
                    .strip_prefix(&caps[1])
                    .and_then(|s| s.strip_prefix(&caps[2]))
                    .and_then(|s| s.strip_prefix(val))
                    .unwrap_or("");
                format!("{}{}{}{}", &caps[1], &caps[2], MASK_STARS, trailing)
            }) {
                next = Cow::Owned(s);
            }
        }

        if next.contains('.') && IPV4_IN_LINE_RE.is_match(&next) {
            if let Cow::Owned(s) = IPV4_USER_PASS_RE.replace_all(&next, |caps: &Captures| {
                let full = &caps[0];
                let val = &caps[2];
                if !looks_like_secret_token(val) {
                    return full.to_string();
                }
                masked = true;
                let trailing = full
                    .strip_prefix(&caps[1])
                    .and_then(|s| s.strip_prefix(val))
                    .unwrap_or("");
                format!("{}{}{}", &caps[1], MASK_STARS, trailing)
            }) {
                next = Cow::Owned(s);
            }
        }

        if next.contains("sk-") || next.contains("ghp_") || next.contains("AIza") || next.contains("AKIA") {
            if let Cow::Owned(s) = API_KEY_PREFIX_RE.replace_all(&next, |_caps: &Captures| {
                masked = true;
                MASK_STARS
            }) {
                next = Cow::Owned(s);
            }
        }

        if has_scheme && next.contains("/s/") {
            if let Cow::Owned(s) = SUB_URL_RE.replace_all(&next, |caps: &Captures| {
                masked = true;
                let tail = caps.get(3).map(|m| m.as_str()).unwrap_or("");
                format!("{}{}{}", &caps[1], MASK_STARS, tail)
            }) {
                next = Cow::Owned(s);
            }
        }

        if next.contains('=') && (next.contains('?') || next.contains('&')) {
            if let Cow::Owned(s) = QUERY_TOKEN_RE.replace_all(&next, |caps: &Captures| {
                masked = true;
                format!("{}{}", &caps[1], MASK_STARS)
            }) {
                next = Cow::Owned(s);
            }
        }

        if has_scheme {
            if let Cow::Owned(s) = PROXY_URI_RE.replace_all(&next, |caps: &Captures| {
                masked = true;
                format!("{}://{}", &caps[1], MASK_STARS)
            }) {
                next = Cow::Owned(s);
            }
        }

        out_lines.push(next);
    }

    if !masked {
        return MaskResult {
            text: raw.to_string(),
            masked: false,
        };
    }
    MaskResult {
        text: out_lines.join("\n"),
        masked: true,
    }
}

pub fn is_secret_memory_text(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || !may_contain_secret_syntax(trimmed) {
        return false;
    }
    contains_secret_material(trimmed) || mask_secret_text(trimmed).masked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_passwords_api_keys_subscription_urls_and_proxy_uris() {
        let server = "测试服务器 198.51.100.42 root / DemoPass2026!";
        assert!(is_secret_memory_text(server));
        let m1 = mask_secret_text(server);
        assert!(m1.masked);
        assert!(!m1.text.contains("DemoPass2026!"));
        assert!(m1.text.contains("198.51.100.42"));

        let sub = "订阅：https://example.invalid/s/FakeTokenAbCd1234/shadowrocket";
        assert!(contains_secret_material(sub));
        let m2 = mask_secret_text(sub);
        assert!(m2.masked);
        assert!(!m2.text.contains("FakeTokenAbCd1234"));
        assert!(m2.text.contains("/shadowrocket"));

        let query = "https://example.invalid/api?token=FakeQuerySecret999";
        assert!(contains_secret_material(query));
        assert!(!mask_secret_text(query).text.contains("FakeQuerySecret999"));

        let vless = "节点 vless://11111111-2222-3333-4444-555555555555@example.invalid:443";
        assert!(contains_secret_material(vless));
        assert!(!mask_secret_text(vless).text.contains("11111111"));

        let benign = "2000年生，喜欢纯白克制界面与深空模式";
        assert!(!is_secret_memory_text(benign));
        assert_eq!(mask_secret_text(benign).text, benign);
    }
}
