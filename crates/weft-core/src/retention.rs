use crate::memory_types::{CompanionStats, MemoryItem, MemoryLayer, RetentionStage};
use crate::quality::{strip_internal_prompt_prefixes, truncate_chars};
use crate::secrets::{is_secret_memory_text, mask_secret_text};
use chrono::DateTime;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const DAY_MS: f64 = 86_400_000.0;

static DOMAIN_RULES: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    vec![
        ("称呼与风格", Regex::new(r"(?i)(?:称呼|叫我|喊我|昵称|名字|写作|文风|语气|表达风格|回复风格|审美|纯白|深空|风格|习惯.*回答|直给|偏好)").unwrap()),
        ("工作与项目", Regex::new(r"(?i)(?:mweft|m-weft|weftmate|织忆|记忆|悬浮|胶囊|项目|代码|仓库|分支|发布|打包|测试|工作区|排障|架构|开发|构建|接口|模型|配额|rust|tauri|antigravity|gemini|claude|qwen)").unwrap()),
        ("设备与网络", Regex::new(r"(?i)(?:设备|电脑|手机|平板|手表|iphone|android|windows|mac|oppo|coloros|root|服务器|香港|代理|flclash|sing-box|住宅ip|vps|域名|ssh|wifi|密码|密钥|token|api)").unwrap()),
        ("生活与习惯", Regex::new(r"(?i)(?:过敏|爱吃|不吃|喜欢喝|饮食|咖啡|茶|外卖|蜜雪|睡眠|健康|运动|作息|提醒|天气|音乐|网易云|购物|出行)").unwrap()),
        ("重要人物", Regex::new(r"(?i)(?:爸爸|妈妈|爸|妈|老婆|老公|妻子|丈夫|对象|女朋友|男朋友|儿子|女儿|同事|老板|朋友|家人|宠物)").unwrap()),
    ]
});

static GENERIC_TOPICS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "个人情况", "任务上下文", "对话记录", "称呼与身份", "写作与沟通偏好",
        "个人设备链", "服务器与网络环境", "模型与配额环境", "M-Weft 项目", "生活与饮食习惯", "重要人物与关系",
    ]
    .into_iter()
    .collect()
});

static LINK_STOPWORDS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "用户", "我们", "自己", "已经", "需要", "可以", "这个", "那个", "进行", "支持", "使用",
        "设置", "功能", "系统", "问题", "目前", "平时", "一般", "希望", "喜欢", "偏好", "相关",
        "通过", "以及", "如果", "但是", "因为", "所以", "默认", "主要", "用于", "作为", "记录",
        "助手", "对话", "内容", "信息", "方式", "模式", "状态", "结果", "时候", "今天", "昨天",
    ]
    .into_iter()
    .collect()
});

static EPISODE_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^「[^」]{1,40}」(?:中提到|说过)[:：]\s*").unwrap());
static SAID_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^说过[:：]\s*").unwrap());
static SUBJECT_COPULA_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:用户|宝贝|宝宝)(?:本人)?(?:为|是)").unwrap());
static USER_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^用户(?:的|偏好|习惯|希望|要求|平时|目前)?").unwrap());
static NICK_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:宝贝|宝宝)(?:的|平时|目前|本人)?").unwrap());
static ASCII_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[a-z][a-z0-9._-]{2,24}").unwrap());
static HAN_RUN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Han}]{2,}").unwrap());
static WS_COLLAPSE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());

pub fn parse_iso_ms(iso: &str) -> Option<i64> {
    if iso.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub fn classify_memory_domain(text: &str, topic: &str, layer: MemoryLayer) -> String {
    let hay = format!("{} {}", topic, strip_internal_prompt_prefixes(text));
    for (domain, re) in DOMAIN_RULES.iter() {
        if re.is_match(&hay) {
            return (*domain).to_string();
        }
    }
    match layer {
        MemoryLayer::Task => "工作与项目".to_string(),
        MemoryLayer::Episode => "日常记录".to_string(),
        MemoryLayer::Profile => "个人与生活".to_string(),
    }
}

pub fn derive_star_title(text: &str, topic: &str, secret: bool) -> String {
    let clean_topic = topic.trim();
    if !clean_topic.is_empty()
        && !GENERIC_TOPICS.contains(clean_topic)
        && clean_topic.chars().count() <= 20
    {
        return clean_topic.to_string();
    }
    let safe = if secret {
        mask_secret_text(text).text
    } else {
        text.to_string()
    };
    let s = strip_internal_prompt_prefixes(&safe);
    let s = EPISODE_PREFIX_RE.replace(&s, "");
    let s = SAID_PREFIX_RE.replace(&s, "");
    let s = WS_COLLAPSE_RE.replace_all(&s, " ");
    let mut clean = s.trim().to_string();

    if let Some(m) = SUBJECT_COPULA_RE.find(&clean) {
        let rest = clean[m.end()..].trim();
        if !rest.is_empty() && !rest.starts_with(['，', '。', '；']) {
            clean = rest.to_string();
        }
    }
    clean = USER_PREFIX_RE.replace(&clean, "").trim().to_string();
    if let Some(m) = NICK_PREFIX_RE.find(&clean) {
        let rest = clean[m.end()..].trim();
        if !rest.is_empty() && !rest.starts_with(['，', '。', '；']) {
            clean = rest.to_string();
        }
    }

    let first_clause = clean
        .split(['。', '\n', '；', ';', '！', '!', '？', '?'])
        .next()
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .unwrap_or(clean.as_str());
    let char_len = first_clause.chars().count();
    if (4..=18).contains(&char_len) {
        return first_clause.to_string();
    }
    if char_len > 18 {
        return format!("{}…", truncate_chars(first_clause, 17).trim());
    }
    if !clean_topic.is_empty() {
        return truncate_chars(clean_topic, 18);
    }
    let fb = truncate_chars(&clean, 18);
    if fb.is_empty() {
        "一条记忆".to_string()
    } else {
        fb
    }
}

pub fn default_stability_days(layer: MemoryLayer, origin: &str, pinned: bool) -> f64 {
    if pinned {
        return 3650.0;
    }
    if origin == "manual" {
        return if layer == MemoryLayer::Task { 24.0 } else { 45.0 };
    }
    match layer {
        MemoryLayer::Profile => 26.0,
        MemoryLayer::Task => 14.0,
        MemoryLayer::Episode => 16.0,
    }
}

pub fn reinforced_stability_days(
    current: f64,
    recall_count: u32,
    layer: MemoryLayer,
    origin: &str,
) -> f64 {
    let base = if current.is_finite() && current > 0.0 {
        current
    } else {
        default_stability_days(layer, origin, false)
    };
    let count = recall_count.max(1) as f64;
    let growth = 1.0 + 0.34 / count.sqrt();
    ((base * growth).min(365.0) * 10.0).round() / 10.0
}

pub fn refresh_retention_metrics(item: &mut MemoryItem, now_ms: i64) {
    let created_ms = parse_iso_ms(&item.created_at)
        .or_else(|| parse_iso_ms(&item.occurred_at))
        .unwrap_or(now_ms);
    let updated_ms = parse_iso_ms(&item.updated_at)
        .or_else(|| parse_iso_ms(&item.occurred_at))
        .unwrap_or(created_ms);
    let accessed_ms = item
        .last_accessed_at
        .as_deref()
        .and_then(parse_iso_ms)
        .unwrap_or(0);
    let last_touch_ms = created_ms.max(updated_ms).max(accessed_ms);
    let age_days = ((now_ms - last_touch_ms).max(0) as f64) / DAY_MS;

    let expired = item.expired
        || item
            .expires_at
            .as_deref()
            .and_then(parse_iso_ms)
            .map(|e| e <= now_ms)
            .unwrap_or(false);
    item.expired = expired;
    let muted = item.muted || item.lifecycle.muted_at.is_some();
    let invalid = item.lifecycle.invalid_at.is_some();
    let archived = item.lifecycle.archived_at.is_some();

    let stability = if item.stability_days.is_finite() && item.stability_days > 0.0 {
        item.stability_days
    } else {
        default_stability_days(item.layer, &item.origin, item.pinned)
    };
    item.stability_days = (stability * 10.0).round() / 10.0;

    let confidence = if item.confidence.is_finite() && item.confidence > 0.0 && item.confidence <= 1.0 {
        item.confidence
    } else if item.pinned {
        0.98
    } else if item.origin == "manual" {
        0.92
    } else if item.version >= 2 {
        0.90
    } else if item.source_count >= 2 || item.recall_count >= 3 {
        0.86
    } else if item.layer == MemoryLayer::Profile {
        0.78
    } else {
        0.72
    };
    item.confidence = (confidence * 100.0).round() / 100.0;

    let recency = ((-age_days / 6.0).exp() * 1000.0).round() / 1000.0;
    item.recency = recency;

    let (strength, stage) = if muted || expired || invalid || archived {
        let s = ((-age_days / stability.max(8.0)).exp() * 0.22).clamp(0.08, 0.18);
        ((s * 1000.0).round() / 1000.0, RetentionStage::Dormant)
    } else if item.pinned {
        (1.0, RetentionStage::Pinned)
    } else {
        let raw = (-age_days / stability.max(4.0)).exp();
        let lift = (item.recall_count as f64 * 0.025).min(0.12);
        let s = (raw * (0.76 + 0.24 * item.confidence) + lift).clamp(0.08, 1.0);
        let s = (s * 1000.0).round() / 1000.0;
        let st = if s < 0.30 {
            RetentionStage::Dormant
        } else if s < 0.50 {
            RetentionStage::Fading
        } else {
            RetentionStage::Active
        };
        (s, st)
    };
    item.strength = strength;
    item.retention_stage = stage;
    item.secret = item.secret || is_secret_memory_text(&item.text);
    if item.domain.is_empty() {
        item.domain = classify_memory_domain(&item.text, &item.topic, item.layer);
    }
    item.title = derive_star_title(&item.text, &item.topic, item.secret);
}

fn extract_link_tokens(item: &MemoryItem) -> Vec<String> {
    let mut set = HashSet::new();
    let lower = strip_internal_prompt_prefixes(&item.text).to_lowercase();
    for tag in &item.tags {
        let clean = tag.trim().to_lowercase();
        if clean.chars().count() >= 2 {
            set.insert(format!("tag:{clean}"));
        }
    }
    if !item.topic_key.is_empty() && !item.topic_key.ends_with(":general") {
        set.insert(format!("topic:{}", item.topic_key));
    }
    for sid in &item.source_conversation_ids {
        set.insert(format!("sess:{sid}"));
    }
    for m in ASCII_TOKEN_RE.find_iter(&lower) {
        let w = m.as_str();
        if !w.chars().all(|c| c.is_ascii_digit()) {
            set.insert(format!("en:{w}"));
        }
    }
    for m in HAN_RUN_RE.find_iter(&lower) {
        let chars: Vec<char> = m.as_str().chars().collect();
        if chars.len() <= 4 {
            let run: String = chars.iter().collect();
            if !LINK_STOPWORDS.contains(run.as_str()) {
                set.insert(format!("zh:{run}"));
            }
        }
        for win in chars.windows(2) {
            let bi: String = win.iter().collect();
            if !LINK_STOPWORDS.contains(bi.as_str()) {
                set.insert(format!("bi:{bi}"));
            }
        }
    }
    set.into_iter().collect()
}

/// Fast inverted-index semantic link graph builder (symmetric, max 4 strongest links per star).
/// Replaces naive O(N²) pairwise JS loop with posting lists for multi-order speedup at scale.
pub fn build_memory_links(items: &[MemoryItem]) -> HashMap<String, Vec<String>> {
    let n = items.len();
    let mut out: HashMap<String, Vec<String>> = HashMap::with_capacity(n);
    if n == 0 {
        return out;
    }

    let keys: Vec<String> = items.iter().map(MemoryItem::composite_key).collect();
    let mut postings: HashMap<String, Vec<(usize, u32)>> = HashMap::new();

    for (idx, item) in items.iter().enumerate() {
        for tok in extract_link_tokens(item) {
            let weight = if tok.starts_with("topic:") {
                6
            } else if tok.starts_with("sess:") {
                5
            } else if tok.starts_with("tag:") {
                3
            } else if tok.starts_with("en:") || tok.starts_with("zh:") {
                2
            } else {
                1
            };
            postings.entry(tok).or_default().push((idx, weight));
        }
    }

    // Accumulate pairwise scores only across co-occurring postings (skip overly frequent stop-postings)
    let max_bucket = (n / 6).clamp(24, 96);
    let mut scores: Vec<HashMap<usize, u32>> = vec![HashMap::new(); n];

    for list in postings.values() {
        if list.len() < 2 || list.len() > max_bucket {
            continue;
        }
        for i in 0..list.len() {
            let (a, wa) = list[i];
            for &(b, _) in &list[(i + 1)..] {
                *scores[a].entry(b).or_insert(0) += wa;
                *scores[b].entry(a).or_insert(0) += wa;
            }
        }
    }

    // Domain bonus for pairs that already share at least one token
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
    for i in 0..n {
        let mut ranked: Vec<(usize, u32)> = scores[i]
            .iter()
            .filter_map(|(&j, &sc)| {
                let total = sc + u32::from(items[i].domain == items[j].domain);
                if total >= 4 {
                    Some((j, total))
                } else {
                    None
                }
            })
            .collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        ranked.truncate(4);
        adj[i] = ranked.into_iter().map(|(j, _)| j).collect();
    }

    // Symmetrize links so clicking star A or star B reveals consistent connections
    let mut sym: Vec<HashSet<usize>> = vec![HashSet::new(); n];
    for i in 0..n {
        for &j in &adj[i] {
            if sym[i].len() < 6 && sym[j].len() < 6 {
                sym[i].insert(j);
                sym[j].insert(i);
            }
        }
    }

    for i in 0..n {
        let mut linked: Vec<usize> = sym[i].iter().copied().collect();
        linked.sort_by(|a, b| {
            scores[i]
                .get(b)
                .copied()
                .unwrap_or(0)
                .cmp(&scores[i].get(a).copied().unwrap_or(0))
                .then_with(|| a.cmp(b))
        });
        linked.truncate(6);
        out.insert(
            keys[i].clone(),
            linked.into_iter().map(|j| keys[j].clone()).collect(),
        );
    }
    out
}

pub fn compute_companion_stats(items: &[MemoryItem], now_ms: i64) -> CompanionStats {
    let mut active = 0usize;
    let mut fading = 0usize;
    let mut dormant = 0usize;
    let mut pinned = 0usize;
    let mut earliest = now_ms;

    for item in items {
        if item.pinned {
            pinned += 1;
        }
        match item.retention_stage {
            RetentionStage::Pinned | RetentionStage::Active => active += 1,
            RetentionStage::Fading => fading += 1,
            RetentionStage::Dormant => dormant += 1,
        }
        if let Some(ts) = parse_iso_ms(&item.created_at) {
            if ts < earliest {
                earliest = ts;
            }
        }
    }
    let companion_days = if items.is_empty() {
        0
    } else {
        (((now_ms - earliest).max(0) as f64) / DAY_MS).floor() as u32 + 1
    };
    CompanionStats {
        total_count: items.len(),
        active_count: active,
        fading_count: fading,
        dormant_count: dormant,
        pinned_count: pinned,
        companion_days,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_star_titles_properly() {
        assert_eq!(
            derive_star_title("「日常沟通」中提到：偏好极简纯白风格", "对话记录", false),
            "偏好极简纯白风格"
        );
        assert_eq!(
            derive_star_title("宝贝为男生，2000年生", "个人情况", false),
            "男生，2000年生"
        );
    }
}
