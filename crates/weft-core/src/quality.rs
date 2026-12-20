use crate::memory_types::{MemoryItem, MemoryLayer};
use crate::quality_rules::*;
use crate::secrets::contains_secret_material;
use std::collections::HashSet;

pub const PROFILE_MAX_CHARS: usize = 140;
pub const PROFILE_CORE_MAX_CHARS: usize = 240;
pub const EPISODE_MAX_CHARS: usize = 160;
pub const TASK_MAX_CHARS: usize = 240;

pub const EPISODE_DEFAULT_TTL_DAYS: i64 = 180;
pub const TASK_DEFAULT_TTL_DAYS: i64 = 30;
pub const MAX_PORTRAIT_BULLETS: usize = 8;
pub const MAX_BULLET_CHARS: usize = 120;

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    s.chars().take(max_chars).collect()
}

pub fn strip_internal_prompt_prefixes(text: &str) -> String {
    let mut out = text.to_string();
    while let Some(m) = INTERNAL_WRAPPER_RE.find(&out) {
        if m.end() == 0 {
            break;
        }
        out = out[m.end()..].to_string();
    }
    out.trim().to_string()
}

pub fn strip_reference_file_excerpts(text: &str) -> String {
    if let Some(m) = REF_EXCERPT_RE.find(text) {
        text[..m.start()].trim().to_string()
    } else {
        text.trim().to_string()
    }
}

pub fn is_isolated_url(text: &str) -> bool {
    ISOLATED_URL_RE.is_match(text.trim())
}

pub fn is_ephemeral_status_chatter(text: &str) -> bool {
    let clean = WS_RE
        .replace_all(&strip_internal_prompt_prefixes(text), " ")
        .trim()
        .to_string();
    clean.is_empty() || PURE_NOISE_RE.is_match(&clean) || EPHEMERAL_STATUS_RE.is_match(&clean)
}

pub fn strip_markdown_for_summary(text: &str, max_chars: usize) -> String {
    if text.trim().is_empty() {
        return String::new();
    }
    let s = CODE_BLOCK_RE.replace_all(text, "[代码]");
    let s = MD_TABLE_SEP_RE.replace_all(&s, " ");
    let s = MD_HEADER_RE.replace_all(&s, "");
    let s = MD_BOLD_RE.replace_all(&s, "$1");
    let s = MD_CODE_RE.replace_all(&s, "$1");
    let s = MULTI_PIPE_RE.replace_all(&s, " · ");
    let s = MULTI_DOT_RE.replace_all(&s, " · ");
    let s = WS_RE.replace_all(&s, " ");
    let trimmed = s.trim_matches(|c: char| c.is_whitespace() || c == '·').trim();
    truncate_chars(trimmed, max_chars)
}

pub fn normalize_portrait_bullets(bullets: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in bullets {
        let stripped = strip_internal_prompt_prefixes(raw);
        let cleaned = PORTRAIT_BULLET_PREFIX_RE.replace(&stripped, "");
        let cleaned = truncate_chars(cleaned.trim(), MAX_BULLET_CHARS);
        if cleaned.is_empty() {
            continue;
        }
        let key = cleaned.to_lowercase();
        if seen.insert(key) {
            out.push(cleaned);
            if out.len() >= MAX_PORTRAIT_BULLETS {
                break;
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct TopicInfo {
    pub topic: String,
    pub topic_key: String,
    pub tags: Vec<String>,
}

pub fn normalize_topic_key(topic: &str, layer: MemoryLayer) -> String {
    let lower = topic.trim().to_lowercase();
    let cleaned = TOPIC_KEY_CLEAN_RE.replace_all(&lower, "_");
    let trimmed = cleaned.trim_matches('_');
    let key = truncate_chars(if trimmed.is_empty() { "general" } else { trimmed }, 48);
    format!("{}:{}", layer.as_str(), key)
}

pub fn derive_topic_from_text(text: &str, layer: MemoryLayer, explicit_topic: Option<&str>) -> TopicInfo {
    if let Some(exp) = explicit_topic.map(str::trim).filter(|s| !s.is_empty()) {
        let topic = truncate_chars(exp, 40);
        let topic_key = normalize_topic_key(&topic, layer);
        return TopicInfo {
            topic,
            topic_key,
            tags: Vec::new(),
        };
    }
    let clean = strip_internal_prompt_prefixes(text);
    for rule in TOPIC_RULES.iter() {
        if rule.re.is_match(&clean) {
            return TopicInfo {
                topic: rule.topic.to_string(),
                topic_key: format!("{}:{}", layer.as_str(), rule.key),
                tags: rule.tags.iter().map(|t| (*t).to_string()).collect(),
            };
        }
    }
    let fallback = match layer {
        MemoryLayer::Task => "任务上下文",
        MemoryLayer::Episode => "对话记录",
        MemoryLayer::Profile => "个人情况",
    };
    TopicInfo {
        topic: fallback.to_string(),
        topic_key: format!("{}:general", layer.as_str()),
        tags: Vec::new(),
    }
}

pub fn infer_memory_layer(text: &str, kind: &str, explicit: Option<MemoryLayer>) -> MemoryLayer {
    if let Some(l) = explicit {
        return l;
    }
    if kind == "episode" || kind == "event" {
        return MemoryLayer::Episode;
    }
    let clean = strip_internal_prompt_prefixes(text);
    if TASK_LAYER_RE.is_match(&clean) && !PROFILE_OVERRIDE_RE.is_match(&clean) {
        MemoryLayer::Task
    } else {
        MemoryLayer::Profile
    }
}

#[derive(Debug, Clone)]
pub struct WriteGateDecision {
    pub accept: bool,
    pub reason_code: Option<&'static str>,
    pub reason: Option<String>,
    pub layer: MemoryLayer,
    pub topic: String,
    pub topic_key: String,
    pub suggested_tags: Vec<String>,
    pub normalized_text: String,
    pub contains_secret: bool,
    pub default_ttl_days: Option<i64>,
}

pub fn evaluate_memory_write_gate(
    text: &str,
    layer: Option<MemoryLayer>,
    explicit_topic: Option<&str>,
    explicit: bool,
) -> WriteGateDecision {
    let stripped_ref = strip_reference_file_excerpts(text);
    let stripped = WS_RE
        .replace_all(&strip_internal_prompt_prefixes(&stripped_ref), " ")
        .trim()
        .to_string();

    let reject = |code: &'static str, msg: &str| WriteGateDecision {
        accept: false,
        reason_code: Some(code),
        reason: Some(msg.to_string()),
        layer: layer.unwrap_or(MemoryLayer::Profile),
        topic: String::new(),
        topic_key: String::new(),
        suggested_tags: Vec::new(),
        normalized_text: String::new(),
        contains_secret: false,
        default_ttl_days: None,
    };

    if stripped.is_empty() {
        return reject("EMPTY", "内容为空，不写入长期记忆。");
    }
    if is_isolated_url(&stripped) {
        return reject("ISOLATED_URL", "孤立链接或路径缺少上下文说明，不直接写入长期记忆。");
    }
    let without_user = stripped.strip_prefix("用户").unwrap_or(&stripped);
    let compact = COMPACT_PUNCT_RE.replace_all(without_user, "");
    if PURE_NOISE_RE.is_match(&stripped) || compact.chars().count() <= 3 {
        return reject("NOISE_FRAGMENT", "口语或过短碎片缺少长期记忆价值。");
    }
    if !explicit && UI_FEEDBACK_RE.is_match(&stripped) {
        return reject("ONE_OFF_FEEDBACK", "一次性界面反馈碎片，不写入长期画像。");
    }
    if !explicit && ONE_OFF_CMD_PREFIX_RE.is_match(&stripped) && ONE_OFF_TOPIC_RE.is_match(&stripped)
    {
        return reject("ONE_OFF_COMMAND", "一次性操作指令，不写入长期记忆。");
    }
    for (re, reason) in GARBAGE_PATTERNS.iter() {
        if re.is_match(&stripped) {
            return reject("LOW_QUALITY_FRAGMENT", reason);
        }
    }

    let resolved_layer = infer_memory_layer(&stripped, "manual", layer);
    let max_chars = match resolved_layer {
        MemoryLayer::Profile => {
            if explicit {
                PROFILE_CORE_MAX_CHARS
            } else {
                PROFILE_MAX_CHARS
            }
        }
        MemoryLayer::Episode => EPISODE_MAX_CHARS,
        MemoryLayer::Task => TASK_MAX_CHARS,
    };
    let mut normalized = stripped;
    if normalized.chars().count() > max_chars && !explicit {
        normalized = format!("{}…", truncate_chars(&normalized, max_chars - 1));
    } else if normalized.chars().count() > 600 {
        normalized = format!("{}…", truncate_chars(&normalized, 599));
    }

    let topic_info = derive_topic_from_text(&normalized, resolved_layer, explicit_topic);
    let has_secret = contains_secret_material(&normalized);
    let default_ttl_days = match resolved_layer {
        MemoryLayer::Profile => None,
        MemoryLayer::Episode => Some(EPISODE_DEFAULT_TTL_DAYS),
        MemoryLayer::Task => Some(TASK_DEFAULT_TTL_DAYS),
    };

    WriteGateDecision {
        accept: true,
        reason_code: None,
        reason: None,
        layer: resolved_layer,
        topic: topic_info.topic,
        topic_key: topic_info.topic_key,
        suggested_tags: topic_info.tags,
        normalized_text: normalized,
        contains_secret: has_secret,
        default_ttl_days,
    }
}

#[derive(Debug, Clone)]
pub struct QualityVerdict {
    pub suspect: bool,
    pub reason: Option<String>,
    pub suggested_text: Option<String>,
}

pub fn clean_extracted_cognition_text(text: &str) -> Option<String> {
    let mut cleaned = strip_internal_prompt_prefixes(text);
    if cleaned.is_empty() {
        return None;
    }
    let without_user = cleaned.strip_prefix("用户").unwrap_or(&cleaned).trim();
    if is_isolated_url(&cleaned) || PURE_NOISE_RE.is_match(without_user) {
        return None;
    }
    for (re, _) in GARBAGE_PATTERNS.iter().take(6) {
        if re.is_match(&cleaned) {
            return None;
        }
    }
    if UI_FEEDBACK_RE.is_match(&cleaned) {
        return None;
    }
    cleaned = TRAILING_FILLER_RE.replace(&cleaned, "").trim().to_string();
    if let Some(caps) = RAW_NICK_RE.captures(&cleaned) {
        let name = caps[1].trim();
        if !name.is_empty() {
            return Some(format!("希望助手称呼自己为「{name}」"));
        }
    }
    let without_user2 = cleaned.strip_prefix("用户").unwrap_or(&cleaned);
    let compact = COMPACT_PUNCT_RE.replace_all(without_user2, "");
    if compact.chars().count() <= 4 {
        return None;
    }
    if cleaned.chars().count() > TASK_MAX_CHARS {
        cleaned = format!("{}…", truncate_chars(&cleaned, TASK_MAX_CHARS - 1).trim());
    }
    Some(cleaned)
}

pub fn assess_memory_quality(text: &str, layer: MemoryLayer, pinned: bool) -> QualityVerdict {
    let raw = text.trim();
    if raw.is_empty() {
        return QualityVerdict {
            suspect: true,
            reason: Some("内容为空".to_string()),
            suggested_text: None,
        };
    }
    if raw.contains("【来自手机悬浮窗实时语音指令") {
        let stripped = strip_internal_prompt_prefixes(raw);
        let cleaned = clean_extracted_cognition_text(&stripped)
            .filter(|s| s.chars().count() >= 6 && !PURE_NOISE_RE.is_match(s));
        return QualityVerdict {
            suspect: true,
            reason: Some("混入了悬浮窗内部语音指令前缀（多为误录碎片）".to_string()),
            suggested_text: cleaned,
        };
    }
    if is_isolated_url(raw) {
        return QualityVerdict {
            suspect: true,
            reason: Some("孤立链接或路径，缺少上下文价值".to_string()),
            suggested_text: None,
        };
    }

    let cleaned = clean_extracted_cognition_text(raw);
    for (re, reason) in GARBAGE_PATTERNS.iter() {
        if re.is_match(raw) {
            let rewrite = cleaned.clone().filter(|c| {
                c != raw && !GARBAGE_PATTERNS.iter().any(|(r2, _)| r2.is_match(c))
            });
            return QualityVerdict {
                suspect: true,
                reason: Some(if rewrite.is_some() {
                    "直接拼接了对话原话，建议润色或清理".to_string()
                } else {
                    (*reason).to_string()
                }),
                suggested_text: rewrite,
            };
        }
    }

    let without_user = raw.strip_prefix("用户").unwrap_or(raw).trim();
    if PURE_NOISE_RE.is_match(without_user) {
        return QualityVerdict {
            suspect: true,
            reason: Some("口语或无意义应答碎片".to_string()),
            suggested_text: None,
        };
    }
    let compact = COMPACT_PUNCT_RE.replace_all(without_user, "");
    if compact.chars().count() <= 4 {
        return QualityVerdict {
            suspect: true,
            reason: Some("内容过短，缺少长期记忆价值".to_string()),
            suggested_text: None,
        };
    }
    if TRAILING_FILLER_RE.is_match(raw) && raw.starts_with("用户") {
        let rewrite = cleaned.filter(|c| c != raw);
        return QualityVerdict {
            suspect: true,
            reason: Some("直接拼接了口语原话和语气词，建议润色或清理".to_string()),
            suggested_text: rewrite,
        };
    }
    if ONE_OFF_CMD_PREFIX_RE.is_match(without_user)
        && ONE_OFF_TOPIC_RE.is_match(raw)
        && raw.chars().count() <= 90
    {
        return QualityVerdict {
            suspect: true,
            reason: Some("疑似一次性对话指令碎片".to_string()),
            suggested_text: None,
        };
    }
    if raw.chars().count() > 320 && layer != MemoryLayer::Task && !pinned {
        return QualityVerdict {
            suspect: true,
            reason: Some(format!(
                "内容过长（{} 字），建议精简为不超过 140 字的要点或移入任务记忆",
                raw.chars().count()
            )),
            suggested_text: Some(format!("{}…", truncate_chars(raw, 136).trim())),
        };
    }
    QualityVerdict {
        suspect: false,
        reason: None,
        suggested_text: None,
    }
}

fn clean_call_name(candidate: &str) -> String {
    let trimmed = candidate.trim().trim_matches(|c: char| {
        matches!(
            c,
            '「' | '」' | '『' | '』' | '“' | '”' | '"' | '《' | '》' | '【' | '】' | '\'' | '‘' | '’' | '(' | ')' | '[' | ']'
        )
    });
    let name = CALL_NAME_TAIL_RE.replace(trimmed, "").trim().to_string();
    if name.is_empty() || name.chars().count() > 16 || NON_CALL_NAMES.contains(name.as_str()) {
        return String::new();
    }
    name
}

pub fn extract_call_name_from_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(caps) = QUOTED_CALL_NAME_RE.captures(trimmed) {
        let name = clean_call_name(&caps[1]);
        if !name.is_empty() {
            return Some(name);
        }
    }
    if let Some(caps) = UNQUOTED_CALL_NAME_RE.captures(trimmed) {
        let name = clean_call_name(&caps[1]);
        if !name.is_empty() {
            return Some(name);
        }
    }
    None
}

pub fn resolve_remembered_call_name(items: &[MemoryItem], portrait_bullets: &[String]) -> Option<String> {
    let mut best: Option<(String, String)> = None;
    for item in items {
        if item.muted || item.expired {
            continue;
        }
        if let Some(found) = extract_call_name_from_text(&item.text) {
            let ts = if !item.updated_at.is_empty() {
                item.updated_at.clone()
            } else {
                item.created_at.clone()
            };
            if best.as_ref().map(|(_, t)| ts >= *t).unwrap_or(true) {
                best = Some((found, ts));
            }
        }
    }
    if let Some((name, _)) = best {
        return Some(name);
    }
    for b in portrait_bullets {
        if let Some(found) = extract_call_name_from_text(b) {
            return Some(found);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_leading_years_in_portrait_bullets() {
        let res = normalize_portrait_bullets(&[
            "2000年生，平时喜欢极简纯白风格".to_string(),
            "- 1. 常用电脑与手机协同工作".to_string(),
            "• 喜欢直接给结论".to_string(),
        ]);
        assert_eq!(
            res,
            vec![
                "2000年生，平时喜欢极简纯白风格",
                "常用电脑与手机协同工作",
                "喜欢直接给结论",
            ]
        );
    }

    #[test]
    fn filters_ephemeral_chatter_and_extracts_call_name() {
        assert!(is_ephemeral_status_chatter("点错了，你继续"));
        assert!(is_ephemeral_status_chatter("宝贝现在手机正常了"));
        assert!(assess_memory_quality("宝贝现在手机正常了", MemoryLayer::Profile, false).suspect);
        assert_eq!(
            clean_extracted_cognition_text("用户你叫我亲爱的宝贝吧啊哈哈哈").as_deref(),
            Some("希望助手称呼自己为「亲爱的宝贝」")
        );
        assert_eq!(
            extract_call_name_from_text("希望助手称呼自己为「小织」").as_deref(),
            Some("小织")
        );
        let md = strip_markdown_for_summary("## ✅ 结论\n| 模块 | 状态 |\n|---|---|\n| **Rust** | OK |", 100);
        assert!(!md.contains("|---|"));
        assert!(!md.contains("**"));
    }
}
