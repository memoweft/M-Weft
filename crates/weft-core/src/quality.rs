use crate::memory_types::{MemoryItem, MemoryLayer};
use crate::secrets::contains_secret_material;
use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;

pub const PROFILE_MAX_CHARS: usize = 140;
pub const PROFILE_CORE_MAX_CHARS: usize = 240;
pub const EPISODE_MAX_CHARS: usize = 160;
pub const TASK_MAX_CHARS: usize = 240;

pub const EPISODE_DEFAULT_TTL_DAYS: i64 = 180;
pub const TASK_DEFAULT_TTL_DAYS: i64 = 30;
pub const MAX_PORTRAIT_BULLETS: usize = 8;
pub const MAX_BULLET_CHARS: usize = 120;

static INTERNAL_WRAPPER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:【来自手机悬浮窗实时语音指令[^】]*】|\[来自手机悬浮窗[^\]]*\]|【背景记忆[^】]*】|【系统提示[^】]*】)\s*").unwrap()
});
static REF_EXCERPT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[The following delimited material is a bounded user-provided reference-file excerpt\.|\[BEGIN REFERENCE FILE \d+").unwrap()
});
static PURE_NOISE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:好的?|好呀|好哒|好咧|行吧?|可以|中|嗯+|哦+|噢+|啊+|呀+|哈哈+|呵呵+|嘿嘿+|嘻嘻+|哈哈猜错了|猜错了|嘅玩意|什么玩意|啥玩意|谢谢你?|多谢|感谢|知道了|明白|了解了?|收到|继续|继续吧|再来|再来一个|试一下|试试|测试|测一下|你好|您好|在吗|在不在|嗨|哈喽|早安|早上好|晚安|拜拜|再见|没事|没关系|算了|随便|都可以|都行|不用了?|不需要|没有|没了|没有了|不知道|还不知道|我还不知道|不清楚|还不清楚|忘了|想不起来|那就这样吧?|先这样|开干|开始吧|ok|okay|yes|yeah|yep|no|nope|hi|hello|hey|thanks|thx|continue|go on|test|idk|[0-9a-zA-Z]{1,3}|[。！!？?~～….,，、\s]+)[。！!？?~～….,，、\s]*$").unwrap()
});
static ISOLATED_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:(?:https?|ftp)://\S+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/\S*)?|[A-Za-z]:\\[^\s]+|/(?:Users|home|var|etc|tmp)/\S+)$").unwrap()
});
static EPHEMERAL_STATUS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:(?:亲爱的)?(?:宝贝|宝宝)|用户)?[，,\s]*(?:(?:点错了|发错了|按错了|说错了)(?:[，,\s]*(?:你)?(?:继续|别管|没事|不用管|重来))?|(?:现在|刚刚|刚才|目前|已经)?(?:手机|电脑|软件|网络|代理|界面|页面|服务|它)?(?:已经)?(?:正常了|好了|修好了|恢复了|可以了|没问题了|通了|连上了|跑起来了|不卡了|行了)|(?:你)?(?:继续吧?|继续执行|接着来|接着做|重新来|再试一次|重跑一下|发给我|发一下))[。！!？?~～….,，、\s]*$").unwrap()
});
static ONE_OFF_CMD_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:(?:亲爱的)?宝贝|宝宝|小纬|助手)?[，,\s]*(?:你)?(?:帮我|请你?|麻烦你?|给我|那就|那你|直接|先|顺便|去)?(?:设置?|设个|定个|定一个|建个|新建|创建|加个|取消|删除|删掉|暂停|恢复|查看|查一下|查查|搜一下|搜索|打开|运行|跑一下|执行|重启|停掉|停止|修改|改一下|修一下|排查|调试|编译|打包|部署|算一下|计算|翻译|总结一下|写个|写一个|写一段|做个|做一个|看看|检查一下?|列出|列一下|统计|导出|截图|拷贝|复制|操作|发给|点击|播放)").unwrap()
});
static ONE_OFF_TOPIC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:定时|提醒|闹钟|日程|文件|代码|脚本|命令|终端|报错|bug|网页|页面|按钮|样式|布局|截图|天气|几点|时间|目录|文件夹|进程|端口|日志|模型|配置|版本|安装|编译|打包|构建|接口|数据库|表格|文档|ppt|word|excel|pdf|链接|图片|视频|音频|服务|服务器|代理|电脑端|手机端|反重力|mweft|m-weft|记忆|删除|删不掉|本月预估|开机就算起|重启软件)").unwrap()
});
static UI_FEEDBACK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:就是它|而且不要显示|不要显示|所以我重启软件|它记录的时间应该是|如果你自己实在删不掉|你去操作电脑端)").unwrap()
});
static TRAILING_FILLER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:啊?哈哈+|呵呵+|嘿嘿+|嘻嘻+|啦啦+|呀+|呢+|嘛+|吧+)+[！!。.~～\s]*$").unwrap()
});
static RAW_NICK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^用户(?:你|以后|平时)?(?:叫|称呼|喊)我[「“\x22']?([^「」“”\x22'，。！？\n]{1,20}?)[」”\x22']?(?:吧|啊|呀|哦|好不好|行不行)*[！!。.\s]*$").unwrap()
});
static PORTRAIT_BULLET_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:(?:[-*•·]+|\d{1,2}[.、)）])\s*)+").unwrap());
static CODE_BLOCK_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)```.*?```").unwrap());
static MD_TABLE_SEP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\|?[\s:-]+(?:\|[\s:-]+)+\|?$").unwrap());
static MD_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*#{1,6}\s*").unwrap());
static MD_BOLD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\*\*([^*]+)\*\*").unwrap());
static MD_CODE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`([^`]+)`").unwrap());
static MULTI_PIPE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\|+").unwrap());
static MULTI_DOT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*·\s*(?:·\s*)+").unwrap());
static WS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());
static COMPACT_PUNCT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\s，。！？,.!?~～…\-—]+").unwrap());

static QUOTED_CALL_NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:称呼(?:用户|自己|我|他|她)?(?:为)?|叫(?:我|用户|自己|他|她)|希望被(?:称呼为|称为|叫作?|唤作?)|喜欢被(?:称呼为|称为|叫作?)|偏好称呼(?:为)?|怎么称呼)\s*[「『“\x22《【'‘]([^「『“”\x22《》【】'’\n，。；,;、]{1,16})[」』”\x22》】'’]").unwrap()
});
static UNQUOTED_CALL_NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:以后|平时|请|希望|要求|改为|改叫|想让(?:我|你|助手|AI)?)?(?:称呼(?:用户|自己|我)(?:为)?|叫(?:我|用户|自己)|叫作|唤作|偏好称呼(?:为)?)\s*[:：]?\s*([^\s「『“”\x22《》【】'’\n，。；,;、()（）]{1,12})").unwrap()
});
static CALL_NAME_TAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:就好|就行|即可|吧|呀|哦|啊|呢|了)$").unwrap());

static GARBAGE_PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    vec![
        (Regex::new(r"^用户(?:目前|暂时|现在)?(?:还)?(?:不知道|不清楚|没想好|不确定|没有想法|说不知道|表示不知道)[。！!？?~～\s]*$").unwrap(), "无实质信息的短答碎片"),
        (Regex::new(r"^用户(?:那就|要|想|打算|准备|决定|要求|让助手)?(?:设置|设|定|建|创建|加)(?:一个|个)?(?:每日|每天|每周|定时|定期|循环|闹钟|提醒)(?:或者定时的|的提醒|的任务|提醒|任务|的)?[。！!？?~～\s]*$").unwrap(), "一次性操作指令碎片"),
        (Regex::new(r"(?i)^用户(?:好的?|嗯+|哦+|行|可以|继续|问|测试|谢谢|收到|明白|知道了|哈哈+|ok|okay|yes|no|猜错了|哈哈猜错了|嘅玩意)[。！!？?~～\s]*$").unwrap(), "无意义应答/口语碎片"),
        (Regex::new(r"(?i)^用户(?:说|回复|回答|表示)?[“\x22「]?(?:好的?|嗯+|哦+|哈哈+|哈哈猜错了|继续|不知道|还不知道|问|测试|嘅玩意|1|2|A|B)[”\x22」]?[。！!？?~～\s]*$").unwrap(), "无意义应答/ASR碎片"),
        (Regex::new(r"【来自手机悬浮窗实时语音指令").unwrap(), "混入了手机悬浮窗内部指令前缀"),
        (EPHEMERAL_STATUS_RE.clone(), "一次性临时状态或口语插话，不属于长期记忆"),
        (Regex::new(r"^用户(?:你|帮我|请|那就|给我|看看|查一下|打开|运行|执行|去操作)").unwrap(), "对话原话生硬拼接，未提炼成清晰事实"),
    ]
});

struct TopicRule {
    re: Regex,
    topic: &'static str,
    key: &'static str,
    tags: &'static [&'static str],
}

static TOPIC_RULES: LazyLock<Vec<TopicRule>> = LazyLock::new(|| {
    vec![
        TopicRule { re: Regex::new(r"(?i)(?:称呼|叫我|喊我|昵称|名字|call me|my name)").unwrap(), topic: "称呼与身份", key: "identity_name", tags: &["称呼"] },
        TopicRule { re: Regex::new(r"(?i)(?:写作|文风|语气|表达风格|回复风格|审美|纯白|深空|偏好|喜欢.*风格|不要.*语气)").unwrap(), topic: "写作与沟通偏好", key: "communication_style", tags: &["偏好"] },
        TopicRule { re: Regex::new(r"(?i)(?:设备|电脑|手机|平板|手表|iphone|android|windows|mac|oppo|coloros|root)").unwrap(), topic: "个人设备链", key: "devices", tags: &["设备"] },
        TopicRule { re: Regex::new(r"(?i)(?:服务器|香港|代理|flclash|sing-box|住宅ip|webshare|vps|域名)").unwrap(), topic: "服务器与网络环境", key: "server_network", tags: &["服务器"] },
        TopicRule { re: Regex::new(r"(?i)(?:antigravity|配额|额度|ultra|模型|qwen|gemini|claude|api)").unwrap(), topic: "模型与配额环境", key: "ai_models", tags: &["模型"] },
        TopicRule { re: Regex::new(r"(?i)(?:mweft|m-weft|weftmate|织忆|记忆系统|悬浮窗|胶囊|工作区|项目|代码|仓库|rust|tauri)").unwrap(), topic: "Mweft 项目", key: "project_weftmate", tags: &["工作"] },
        TopicRule { re: Regex::new(r"(?i)(?:过敏|爱吃|不吃|喜欢喝|饮食|咖啡|茶|外卖|蜜雪冰城|睡眠|健康|运动)").unwrap(), topic: "生活与饮食习惯", key: "lifestyle", tags: &["习惯"] },
        TopicRule { re: Regex::new(r"(?i)(?:爸爸|妈妈|爸|妈|老婆|老公|妻子|丈夫|对象|女朋友|男朋友|儿子|女儿|同事|老板|朋友)").unwrap(), topic: "重要人物与关系", key: "relationships", tags: &["人物"] },
    ]
});

static TASK_LAYER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:项目|任务|排障|调试|版本|发布|接口|分支|配额实测|配置要点|待办|计划|构建|部署|仓库|重构|bug|\bpr\b)").unwrap()
});
static PROFILE_OVERRIDE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:叫我|称呼我|我喜欢|我习惯|写作风格|语气要|我过敏)").unwrap()
});
static TOPIC_KEY_CLEAN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[\s/／·•|:：,，。!！?？()（）【】\[\]《》"'`~～]+"#).unwrap());

static NON_CALL_NAMES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "用户", "自己", "我", "你", "您", "他", "她", "它", "什么", "名字", "昵称", "称呼",
        "语气", "亲切", "礼貌", "温暖", "自然", "随意", "对方", "本人", "先生", "女士",
    ]
    .into_iter()
    .collect()
});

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
