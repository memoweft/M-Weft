use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;

pub(crate) static INTERNAL_WRAPPER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:【来自手机悬浮窗实时语音指令[^】]*】|\[来自手机悬浮窗[^\]]*\]|【背景记忆[^】]*】|【系统提示[^】]*】)\s*").unwrap()
});
pub(crate) static REF_EXCERPT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[The following delimited material is a bounded user-provided reference-file excerpt\.|\[BEGIN REFERENCE FILE \d+").unwrap()
});
pub(crate) static PURE_NOISE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:好的?|好呀|好哒|好咧|行吧?|可以|中|嗯+|哦+|噢+|啊+|呀+|哈哈+|呵呵+|嘿嘿+|嘻嘻+|哈哈猜错了|猜错了|嘅玩意|什么玩意|啥玩意|谢谢你?|多谢|感谢|知道了|明白|了解了?|收到|继续|继续吧|再来|再来一个|试一下|试试|测试|测一下|你好|您好|在吗|在不在|嗨|哈喽|早安|早上好|晚安|拜拜|再见|没事|没关系|算了|随便|都可以|都行|不用了?|不需要|没有|没了|没有了|不知道|还不知道|我还不知道|不清楚|还不清楚|忘了|想不起来|那就这样吧?|先这样|开干|开始吧|ok|okay|yes|yeah|yep|no|nope|hi|hello|hey|thanks|thx|continue|go on|test|idk|[0-9a-zA-Z]{1,3}|[。！!？?~～….,，、\s]+)[。！!？?~～….,，、\s]*$").unwrap()
});
pub(crate) static ISOLATED_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:(?:https?|ftp)://\S+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/\S*)?|[A-Za-z]:\\[^\s]+|/(?:Users|home|var|etc|tmp)/\S+)$").unwrap()
});
pub(crate) static EPHEMERAL_STATUS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:(?:亲爱的)?(?:宝贝|宝宝)|用户)?[，,\s]*(?:(?:点错了|发错了|按错了|说错了)(?:[，,\s]*(?:你)?(?:继续|别管|没事|不用管|重来))?|(?:现在|刚刚|刚才|目前|已经)?(?:手机|电脑|软件|网络|代理|界面|页面|服务|它)?(?:已经)?(?:正常了|好了|修好了|恢复了|可以了|没问题了|通了|连上了|跑起来了|不卡了|行了)|(?:你)?(?:继续吧?|继续执行|接着来|接着做|重新来|再试一次|重跑一下|发给我|发一下))[。！!？?~～….,，、\s]*$").unwrap()
});
pub(crate) static ONE_OFF_CMD_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:(?:亲爱的)?宝贝|宝宝|小纬|助手)?[，,\s]*(?:你)?(?:帮我|请你?|麻烦你?|给我|那就|那你|直接|先|顺便|去)?(?:设置?|设个|定个|定一个|建个|新建|创建|加个|取消|删除|删掉|暂停|恢复|查看|查一下|查查|搜一下|搜索|打开|运行|跑一下|执行|重启|停掉|停止|修改|改一下|修一下|排查|调试|编译|打包|部署|算一下|计算|翻译|总结一下|写个|写一个|写一段|做个|做一个|看看|检查一下?|列出|列一下|统计|导出|截图|拷贝|复制|操作|发给|点击|播放)").unwrap()
});
pub(crate) static ONE_OFF_TOPIC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:定时|提醒|闹钟|日程|文件|代码|脚本|命令|终端|报错|bug|网页|页面|按钮|样式|布局|截图|天气|几点|时间|目录|文件夹|进程|端口|日志|模型|配置|版本|安装|编译|打包|构建|接口|数据库|表格|文档|ppt|word|excel|pdf|链接|图片|视频|音频|服务|服务器|代理|电脑端|手机端|反重力|mweft|m-weft|记忆|删除|删不掉|本月预估|开机就算起|重启软件)").unwrap()
});
pub(crate) static UI_FEEDBACK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:就是它|而且不要显示|不要显示|所以我重启软件|它记录的时间应该是|如果你自己实在删不掉|你去操作电脑端)").unwrap()
});
pub(crate) static TRAILING_FILLER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:啊?哈哈+|呵呵+|嘿嘿+|嘻嘻+|啦啦+|呀+|呢+|嘛+|吧+)+[！!。.~～\s]*$").unwrap()
});
pub(crate) static RAW_NICK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^用户(?:你|以后|平时)?(?:叫|称呼|喊)我[「“\x22']?([^「」“”\x22'，。！？\n]{1,20}?)[」”\x22']?(?:吧|啊|呀|哦|好不好|行不行)*[！!。.\s]*$").unwrap()
});
pub(crate) static PORTRAIT_BULLET_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:(?:[-*•·]+|\d{1,2}[.、)）])\s*)+").unwrap());
pub(crate) static CODE_BLOCK_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)```.*?```").unwrap());
pub(crate) static MD_TABLE_SEP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\|?[\s:-]+(?:\|[\s:-]+)+\|?$").unwrap());
pub(crate) static MD_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*#{1,6}\s*").unwrap());
pub(crate) static MD_BOLD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\*\*([^*]+)\*\*").unwrap());
pub(crate) static MD_CODE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`([^`]+)`").unwrap());
pub(crate) static MULTI_PIPE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\|+").unwrap());
pub(crate) static MULTI_DOT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*·\s*(?:·\s*)+").unwrap());
pub(crate) static WS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());
pub(crate) static COMPACT_PUNCT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\s，。！？,.!?~～…\-—]+").unwrap());

pub(crate) static QUOTED_CALL_NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:称呼(?:用户|自己|我|他|她)?(?:为)?|叫(?:我|用户|自己|他|她)|希望被(?:称呼为|称为|叫作?|唤作?)|喜欢被(?:称呼为|称为|叫作?)|偏好称呼(?:为)?|怎么称呼)\s*[「『“\x22《【'‘]([^「『“”\x22《》【】'’\n，。；,;、]{1,16})[」』”\x22》】'’]").unwrap()
});
pub(crate) static UNQUOTED_CALL_NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:以后|平时|请|希望|要求|改为|改叫|想让(?:我|你|助手|AI)?)?(?:称呼(?:用户|自己|我)(?:为)?|叫(?:我|用户|自己)|叫作|唤作|偏好称呼(?:为)?)\s*[:：]?\s*([^\s「『“”\x22《》【】'’\n，。；,;、()（）]{1,12})").unwrap()
});
pub(crate) static CALL_NAME_TAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:就好|就行|即可|吧|呀|哦|啊|呢|了)$").unwrap());

pub(crate) static GARBAGE_PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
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

pub(crate) struct TopicRule {
    pub(crate) re: Regex,
    pub(crate) topic: &'static str,
    pub(crate) key: &'static str,
    pub(crate) tags: &'static [&'static str],
}

pub(crate) static TOPIC_RULES: LazyLock<Vec<TopicRule>> = LazyLock::new(|| {
    vec![
        TopicRule { re: Regex::new(r"(?i)(?:称呼|叫我|喊我|昵称|名字|call me|my name)").unwrap(), topic: "称呼与身份", key: "identity_name", tags: &["称呼"] },
        TopicRule { re: Regex::new(r"(?i)(?:写作|文风|语气|表达风格|回复风格|审美|纯白|深空|偏好|喜欢.*风格|不要.*语气)").unwrap(), topic: "写作与沟通偏好", key: "communication_style", tags: &["偏好"] },
        TopicRule { re: Regex::new(r"(?i)(?:设备|电脑|手机|平板|手表|iphone|android|windows|mac|oppo|coloros|root)").unwrap(), topic: "个人设备链", key: "devices", tags: &["设备"] },
        TopicRule { re: Regex::new(r"(?i)(?:服务器|香港|代理|flclash|sing-box|住宅ip|webshare|vps|域名)").unwrap(), topic: "服务器与网络环境", key: "server_network", tags: &["服务器"] },
        TopicRule { re: Regex::new(r"(?i)(?:antigravity|配额|额度|ultra|模型|qwen|gemini|claude|api)").unwrap(), topic: "模型与配额环境", key: "ai_models", tags: &["模型"] },
        TopicRule { re: Regex::new(r"(?i)(?:mweft|m-weft|weftmate|织忆|记忆系统|悬浮窗|胶囊|工作区|项目|代码|仓库|rust|tauri)").unwrap(), topic: "M-Weft 项目", key: "project_weftmate", tags: &["工作"] },
        TopicRule { re: Regex::new(r"(?i)(?:过敏|爱吃|不吃|喜欢喝|饮食|咖啡|茶|外卖|蜜雪冰城|睡眠|健康|运动)").unwrap(), topic: "生活与饮食习惯", key: "lifestyle", tags: &["习惯"] },
        TopicRule { re: Regex::new(r"(?i)(?:爸爸|妈妈|爸|妈|老婆|老公|妻子|丈夫|对象|女朋友|男朋友|儿子|女儿|同事|老板|朋友)").unwrap(), topic: "重要人物与关系", key: "relationships", tags: &["人物"] },
    ]
});

pub(crate) static TASK_LAYER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:项目|任务|排障|调试|版本|发布|接口|分支|配额实测|配置要点|待办|计划|构建|部署|仓库|重构|bug|\bpr\b)").unwrap()
});
pub(crate) static PROFILE_OVERRIDE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:叫我|称呼我|我喜欢|我习惯|写作风格|语气要|我过敏)").unwrap()
});
pub(crate) static TOPIC_KEY_CLEAN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[\s/／·•|:：,，。!！?？()（）【】\[\]《》"'`~～]+"#).unwrap());

pub(crate) static NON_CALL_NAMES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "用户", "自己", "我", "你", "您", "他", "她", "它", "什么", "名字", "昵称", "称呼",
        "语气", "亲切", "礼貌", "温暖", "自然", "随意", "对方", "本人", "先生", "女士",
    ]
    .into_iter()
    .collect()
});
