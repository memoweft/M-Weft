/** Layered memory quality gate, internal-prefix scrubbing, topic normalization, and smart-clean heuristics. */

export const MEMORY_LAYERS = ['profile', 'episode', 'task'];

export const LAYER_MAX_CHARS = Object.freeze({
  profile: 140,
  profileCore: 240,
  episode: 160,
  task: 240,
});

export const LAYER_DEFAULT_TTL_DAYS = Object.freeze({
  profile: null, // durable unless explicitly forgotten/corrected
  episode: 180,  // rolling 180-day conversation history timeline
  task: 30,      // project/working context expires after 30 days unless pinned/renewed
  ephemeral: 7,  // temporary context/fragments auto-expire after 7 days
});

const INTERNAL_WRAPPER_RE = /^\s*(?:【来自手机悬浮窗实时语音指令[^】]*】|\[来自手机悬浮窗[^\]]*\]|【背景记忆[^】]*】|【系统提示[^】]*】)\s*/gu;

const EXPLICIT_MEMORY_RE = /(?:记住|记下|别忘|不要忘|帮我记|写进记忆|存进记忆|以后.*提醒我找|认个家|remember\b|don'?t forget|keep in mind)/iu;
const PERSONAL_SIGNAL_RE = /(?:叫我|称呼我|喊我|我叫|我住在|我来自|我喜欢|我爱吃|我爱喝|我讨厌|我不喜欢|我不吃|我过敏|我习惯|我平时|我一般|我每天|我常用|我主要用|我的名字|我的工作|我的职业|我的项目|我的公司|我的团队|我的电脑|我的手机|我的设备|我老婆|我老公|我妻子|我丈夫|我女朋友|我男朋友|我对象|我爸|我妈|我儿子|我女儿|我同事|我朋友|我老板|以后都用|以后请用|回复风格|写作风格|语气要|偏好|call me\b|my name is\b|i prefer\b|i like\b|i hate\b|i live in\b|i work (?:at|as|in)\b|i usually\b|always respond)/iu;
const CORRECTION_SIGNAL_RE = /(?:其实我|不对，?我|不是的?，?我|更正一下|纠正一下|我现在不|我换成了|改成叫我|actually i\b|correction:)/iu;

const PURE_NOISE_RE = /^(?:好的?|好呀|好哒|好咧|行吧?|可以|中|嗯+|哦+|噢+|啊+|呀+|哈哈+|呵呵+|嘿嘿+|嘻嘻+|哈哈猜错了|猜错了|嘅玩意|什么玩意|啥玩意|谢谢你?|多谢|感谢|知道了|明白|了解了?|收到|继续|继续吧|再来|再来一个|再造一个|造个梗|问|试一下|试试|试试看|测试|测一下|你好|您好|在吗|在不在|嗨|哈喽|早安|早上好|晚安|拜拜|再见|没事|没关系|算了|随便|都可以|都行|不用了?|不需要|没有|没了|没有了|不知道|还不知道|我还不知道|不清楚|还不清楚|忘了|想不起来|那就这样吧?|先这样|开干|开始吧|ok|okay|yes|yeah|yep|no|nope|hi|hello|hey|thanks|thx|continue|go on|test|idk|[0-9a-zA-Z]{1,3}|[。！!？?~～….,，、\s]+)[。！!？?~～….,，、\s]*$/iu;

const ISOLATED_URL_RE = /^(?:(?:https?|ftp):\/\/\S+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?|[A-Za-z]:\\[^\s]+|\/(?:Users|home|var|etc|tmp)\/\S+)$/iu;

const ONE_OFF_COMMAND_PREFIX_RE = /^(?:(?:亲爱的)?宝贝|宝宝|小纬|助手)?[，,\s]*(?:你)?(?:帮我|请你?|麻烦你?|给我|那就|那你|直接|先|顺便|去)?(?:设置?|设个|定个|定一个|建个|新建|创建|加个|取消|删除|删掉|暂停|恢复|查看|查一下|查查|搜一下|搜索|打开|运行|跑一下|执行|重启|停掉|停止|修改|改一下|修一下|排查|调试|编译|打包|部署|算一下|计算|翻译|总结一下|写个|写一个|写一段|做个|做一个|看看|检查一下?|列出|列一下|统计|导出|截图|拷贝|复制|操作|发给|点击|播放)/iu;
const ONE_OFF_OPERATIONAL_TOPIC_RE = /(?:定时|提醒|闹钟|日程|文件|代码|脚本|命令|终端|报错|bug|网页|页面|按钮|样式|布局|截图|天气|几点|时间|目录|文件夹|进程|端口|日志|模型|配置|版本|安装|编译|打包|构建|接口|数据库|表格|文档|ppt|word|excel|pdf|链接|图片|视频|音频|服务|服务器|代理|电脑端|手机端|反重力|mweft|m-weft|记忆|删除|删不掉|本月预估|开机就算起|重启软件)/iu;

const UI_FEEDBACK_FRAGMENT_RE = /^(?:就是它|而且不要显示|不要显示|所以我重启软件|它记录的时间应该是|如果你自己实在删不掉|你去操作电脑端)/u;

const EPHEMERAL_STATUS_RE = /^(?:(?:亲爱的)?(?:宝贝|宝宝)|用户)?[，,\s]*(?:(?:点错了|发错了|按错了|说错了)(?:[，,\s]*(?:你)?(?:继续|别管|没事|不用管|重来))?|(?:现在|刚刚|刚才|目前|已经)?(?:手机|电脑|软件|网络|代理|界面|页面|服务|它)?(?:已经)?(?:正常了|好了|修好了|恢复了|可以了|没问题了|通了|连上了|跑起来了|不卡了|行了)|(?:你)?(?:继续吧?|继续执行|接着来|接着做|重新来|再试一次|重跑一下|发给我|发一下))[。！!？?~～….,，、\s]*$/iu;

const SECRET_MATERIAL_RE = /(?:(?:密码|口令|密钥|秘钥|通行码|授权码|令牌|password|passwd|pwd|secret|api[ _-]?key|access[ _-]?token)\s*[:：=是为]\s*\S{3,}|\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b|[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@|https?:\/\/[^\s]*(?:\/s\/[A-Za-z0-9_-]{8,}|\/(?:shadowrocket|clash(?:\.ya?ml)?)|[?&](?:token|secret|key|auth)=[A-Za-z0-9._-]{8,})|\b(?:vless|vmess|trojan|ss|ssr|hy2|hysteria2):\/\/[^\s]{8,})/iu;

const GARBAGE_COGNITION_PATTERNS = [
  { re: /^用户(?:目前|暂时|现在)?(?:还)?(?:不知道|不清楚|没想好|不确定|没有想法|说不知道|表示不知道)[。！!？?~～\s]*$/u, reason: '无实质信息的短答碎片' },
  { re: /^用户(?:那就|要|想|打算|准备|决定|要求|让助手)?(?:设置|设|定|建|创建|加)(?:一个|个)?(?:每日|每天|每周|定时|定期|循环|闹钟|提醒)(?:或者定时的|的提醒|的任务|提醒|任务|的)?[。！!？?~～\s]*$/u, reason: '一次性操作指令碎片' },
  { re: /^用户(?:好的?|嗯+|哦+|行|可以|继续|问|测试|谢谢|收到|明白|知道了|哈哈+|ok|okay|yes|no|猜错了|哈哈猜错了|嘅玩意)[。！!？?~～\s]*$/iu, reason: '无意义应答/口语碎片' },
  { re: /^用户(?:说|回复|回答|表示)?[“"「]?(?:好的?|嗯+|哦+|哈哈+|哈哈猜错了|继续|不知道|还不知道|问|测试|嘅玩意|1|2|A|B)[”"」]?[。！!？?~～\s]*$/iu, reason: '无意义应答/ASR碎片' },
  { re: /【来自手机悬浮窗实时语音指令/u, reason: '混入了手机悬浮窗内部指令前缀' },
  { re: EPHEMERAL_STATUS_RE, reason: '一次性临时状态或口语插话，不属于长期记忆' },
  { re: /^用户(?:你|帮我|请|那就|给我|看看|查一下|打开|运行|执行|去操作)/u, reason: '对话原话生硬拼接，未提炼成清晰事实' },
  { re: /^(?:宝贝|宝宝)?(?:你)?去操作电脑端.*删除/u, reason: '一次性调试/操作指令，不属于长期记忆' },
  { re: /^(?:就是它记录的时间|而且不要显示本月预估)/u, reason: '一次性界面修改反馈碎片，不属于个人画像' },
];

const TRAILING_FILLER_RE = /(?:啊?哈哈+|呵呵+|嘿嘿+|嘻嘻+|啦啦+|呀+|呢+|嘛+|吧+)+[！!。.~～\s]*$/u;

const TOPIC_RULES = [
  { re: /(?:称呼|叫我|喊我|昵称|名字|call me|my name)/iu, topic: '称呼与身份', key: 'identity_name', tags: ['称呼'] },
  { re: /(?:写作|文风|语气|表达风格|回复风格|xp|偏好|喜欢.*风格|不要.*语气)/iu, topic: '写作与沟通偏好', key: 'communication_style', tags: ['偏好'] },
  { re: /(?:设备|电脑|手机|平板|手表|iphone|android|windows|mac|oppo|coloros|root)/iu, topic: '个人设备链', key: 'devices', tags: ['设备'] },
  { re: /(?:服务器|香港|代理|flclash|sing-box|住宅ip|webshare|vps|域名|weftmate\.com|home\.weftmate)/iu, topic: '服务器与网络环境', key: 'server_network', tags: ['服务器'] },
  { re: /(?:antigravity|配额|额度|ultra|模型|qwen|gemini|claude|api)/iu, topic: '模型与配额环境', key: 'ai_models', tags: ['模型'] },
  { re: /(?:m-weft|weftmate|织忆|记忆系统|悬浮窗|胶囊|工作区|项目|代码|仓库)/iu, topic: 'M-Weft 项目', key: 'project_weftmate', tags: ['工作'] },
  { re: /(?:过敏|爱吃|不吃|喜欢喝|饮食|咖啡|茶|外卖|蜜雪冰城|睡眠|健康|运动)/iu, topic: '生活与饮食习惯', key: 'lifestyle', tags: ['习惯'] },
  { re: /(?:爸爸|妈妈|爸|妈|老婆|老公|妻子|丈夫|对象|女朋友|男朋友|儿子|女儿|同事|老板|朋友)/iu, topic: '重要人物与关系', key: 'relationships', tags: ['人物'] },
];

export function stripInternalPromptPrefixes(text) {
  if (typeof text !== 'string') return '';
  let out = text;
  while (INTERNAL_WRAPPER_RE.test(out)) {
    INTERNAL_WRAPPER_RE.lastIndex = 0;
    out = out.replace(INTERNAL_WRAPPER_RE, '');
  }
  INTERNAL_WRAPPER_RE.lastIndex = 0;
  return out.trim();
}

export function stripReferenceFileExcerpts(text) {
  if (typeof text !== 'string') return '';
  const idx = text.search(/\[The following delimited material is a bounded user-provided reference-file excerpt\.|\[BEGIN REFERENCE FILE \d+/);
  return (idx >= 0 ? text.slice(0, idx) : text).trim();
}

export function containsSecretMaterial(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return SECRET_MATERIAL_RE.test(text);
}

export function isIsolatedUrlText(text) {
  if (typeof text !== 'string') return false;
  return ISOLATED_URL_RE.test(text.trim());
}

export function isEphemeralStatusChatter(text) {
  if (typeof text !== 'string') return false;
  const clean = stripInternalPromptPrefixes(text).replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  return PURE_NOISE_RE.test(clean) || EPHEMERAL_STATUS_RE.test(clean);
}

export function stripMarkdownForSummary(text, maxLen = 140) {
  if (typeof text !== 'string' || !text.trim()) return '';
  return text
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/gm, ' ')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\|+/g, ' · ')
    .replace(/\s*·\s*(?:·\s*)+/g, ' · ')
    .replace(/\s+/g, ' ')
    .replace(/^[·\s]+|[·\s]+$/g, '')
    .trim()
    .slice(0, maxLen);
}

export function isExplicitRememberRequest(text) {
  if (typeof text !== 'string') return false;
  const trimmed = stripInternalPromptPrefixes(text).trim();
  if (!trimmed) return false;
  return EXPLICIT_MEMORY_RE.test(trimmed);
}

export function normalizeTopicKey(topic, layer = 'profile') {
  const safeLayer = MEMORY_LAYERS.includes(layer) ? layer : 'profile';
  const clean = String(topic ?? '').normalize('NFKC').trim().toLocaleLowerCase()
    .replace(/[\s/／·•|:：,，。!！?？()（）【】\[\]《》"'`~～]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return `${safeLayer}:${clean || 'general'}`;
}

export function deriveTopicFromText(text, layer = 'profile', explicitTopic = '') {
  const safeLayer = MEMORY_LAYERS.includes(layer) ? layer : 'profile';
  if (typeof explicitTopic === 'string' && explicitTopic.trim()) {
    const clean = explicitTopic.trim().slice(0, 40);
    return { topic: clean, topicKey: normalizeTopicKey(clean, safeLayer), tags: [] };
  }
  const clean = stripInternalPromptPrefixes(String(text ?? '')).trim();
  for (const rule of TOPIC_RULES) {
    if (rule.re.test(clean)) {
      return { topic: rule.topic, topicKey: `${safeLayer}:${rule.key}`, tags: rule.tags };
    }
  }
  const fallback = safeLayer === 'task' ? '任务上下文' : safeLayer === 'episode' ? '对话记录' : '个人情况';
  return { topic: fallback, topicKey: `${safeLayer}:general`, tags: [] };
}

export function inferMemoryLayer(text, kind = 'cognition', explicitLayer = null) {
  if (MEMORY_LAYERS.includes(explicitLayer)) return explicitLayer;
  if (kind === 'episode' || kind === 'event') return 'episode';
  const clean = stripInternalPromptPrefixes(String(text ?? '')).trim();
  if (/(?:项目|任务|排障|调试|版本|发布|接口|分支|配额实测|配置要点|待办|计划|构建|部署|仓库|bug|pr\b)/iu.test(clean) &&
      !/(?:叫我|称呼我|我喜欢|我习惯|写作风格|语气要|我过敏)/iu.test(clean)) {
    return 'task';
  }
  return 'profile';
}

/** Pre-write quality gate for explicit/curated memory writes. */
export function evaluateMemoryWriteGate({ text, layer = null, topic = '', explicit = false } = {}) {
  const stripped = stripInternalPromptPrefixes(stripReferenceFileExcerpts(String(text ?? ''))).replace(/\s+/g, ' ').trim();
  if (!stripped) return { accept: false, reasonCode: 'EMPTY', reason: '内容为空，不写入长期记忆。' };

  const compact = stripped.replace(/^用户/, '').replace(/[\s，。！？,.!?~～…\-—]+/g, '');
  if (ISOLATED_URL_RE.test(stripped)) {
    return { accept: false, reasonCode: 'ISOLATED_URL', reason: '孤立链接或路径缺少上下文说明，不直接写入长期记忆。' };
  }
  if (PURE_NOISE_RE.test(stripped) || compact.length <= 3) {
    return { accept: false, reasonCode: 'NOISE_FRAGMENT', reason: '口语或过短碎片缺少长期记忆价值。' };
  }
  if (!explicit && UI_FEEDBACK_FRAGMENT_RE.test(stripped)) {
    return { accept: false, reasonCode: 'ONE_OFF_FEEDBACK', reason: '一次性界面反馈碎片，不写入长期画像。' };
  }
  if (!explicit && ONE_OFF_COMMAND_PREFIX_RE.test(stripped) && ONE_OFF_OPERATIONAL_TOPIC_RE.test(stripped)) {
    return { accept: false, reasonCode: 'ONE_OFF_COMMAND', reason: '一次性操作指令，不写入长期记忆。' };
  }
  for (const rule of GARBAGE_COGNITION_PATTERNS) {
    if (rule.re.test(stripped)) {
      return { accept: false, reasonCode: 'LOW_QUALITY_FRAGMENT', reason: rule.reason };
    }
  }

  const resolvedLayer = inferMemoryLayer(stripped, 'manual', layer);
  const maxChars = resolvedLayer === 'profile'
    ? (explicit ? LAYER_MAX_CHARS.profileCore : LAYER_MAX_CHARS.profile)
    : resolvedLayer === 'episode'
      ? LAYER_MAX_CHARS.episode
      : LAYER_MAX_CHARS.task;
  // Normalize runaway paragraphs to layer length cap while preserving core meaning.
  let normalizedText = stripped;
  let truncatedToCap = false;
  if (normalizedText.length > maxChars && !explicit) {
    normalizedText = `${normalizedText.slice(0, maxChars - 1)}…`;
    truncatedToCap = true;
  } else if (normalizedText.length > 600) {
    normalizedText = `${normalizedText.slice(0, 599)}…`;
    truncatedToCap = true;
  }

  const topicInfo = deriveTopicFromText(normalizedText, resolvedLayer, topic);
  const hasSecret = containsSecretMaterial(normalizedText);
  return {
    accept: true,
    layer: resolvedLayer,
    topic: topicInfo.topic,
    topicKey: topicInfo.topicKey,
    suggestedTags: topicInfo.tags,
    normalizedText,
    truncatedToCap,
    containsSecret: hasSecret,
    defaultTtlDays: LAYER_DEFAULT_TTL_DAYS[resolvedLayer] ?? null,
  };
}

/** Decide whether a conversation boundary is worth sending to background profile/world memory extraction. */
export function shouldIngestBoundary(boundary) {
  const messages = Array.isArray(boundary?.source_messages) ? boundary.source_messages : [];
  const userTexts = messages
    .filter(msg => !msg?.role || msg.role === 'user')
    .map(msg => stripInternalPromptPrefixes(stripReferenceFileExcerpts(typeof msg?.content === 'string' ? msg.content : '')))
    .filter(Boolean);
  if (!userTexts.length) return { accept: false, reason: 'empty' };
  const combined = userTexts.join('\n').trim();
  if (!combined) return { accept: false, reason: 'empty' };

  // Drop isolated URLs / bare file paths outright.
  if (ISOLATED_URL_RE.test(combined)) {
    return { accept: false, reason: 'isolated_url' };
  }

  // Drop pure filler, ASR noise, ephemeral status remarks, acknowledgments, and non-answers.
  if (combined.length <= 36 && (PURE_NOISE_RE.test(combined) || EPHEMERAL_STATUS_RE.test(combined))) {
    return { accept: false, reason: 'pure_noise' };
  }

  // Drop short pure one-off operational/UI feedback commands before checking broad personal signals.
  if (UI_FEEDBACK_FRAGMENT_RE.test(combined) && !EXPLICIT_MEMORY_RE.test(combined)) {
    return { accept: false, reason: 'one_off_feedback' };
  }
  if (combined.length <= 120 && ONE_OFF_COMMAND_PREFIX_RE.test(combined) && ONE_OFF_OPERATIONAL_TOPIC_RE.test(combined) && !EXPLICIT_MEMORY_RE.test(combined)) {
    return { accept: false, reason: 'one_off_command' };
  }

  // Allow explicit remember/correction/durable personal-fact utterances.
  if (EXPLICIT_MEMORY_RE.test(combined) || PERSONAL_SIGNAL_RE.test(combined) || CORRECTION_SIGNAL_RE.test(combined)) {
    return { accept: true, reason: 'personal_signal' };
  }

  // Very short fragments (<= 4 visible chars) with no personal signal almost never yield durable memory.
  const compactLen = combined.replace(/[\s，。！？,.!?~～…\-—]+/g, '').length;
  if (compactLen <= 4) {
    return { accept: false, reason: 'too_short' };
  }

  return { accept: true, reason: 'substantive' };
}

/** Evaluate whether an existing memory looks like low-quality noise/fragment for Smart Clean. */
export function assessMemoryQuality(item) {
  const raw = typeof item?.text === 'string' ? item.text.trim() : '';
  if (!raw) return { suspect: true, reason: '内容为空', suggestedText: null };

  if (/【来自手机悬浮窗实时语音指令/u.test(raw)) {
    const stripped = stripInternalPromptPrefixes(raw);
    const cleaned = cleanExtractedCognitionText(stripped);
    return {
      suspect: true,
      reason: '混入了悬浮窗内部语音指令前缀（多为误录碎片）',
      suggestedText: cleaned && cleaned.length >= 6 && !PURE_NOISE_RE.test(cleaned) ? cleaned : null,
    };
  }
  if (ISOLATED_URL_RE.test(raw)) {
    return { suspect: true, reason: '孤立链接或路径，缺少上下文价值', suggestedText: null };
  }

  const cleaned = cleanExtractedCognitionText(raw);
  for (const rule of GARBAGE_COGNITION_PATTERNS) {
    if (rule.re.test(raw)) {
      const hasRewrite = Boolean(cleaned && cleaned !== raw && !GARBAGE_COGNITION_PATTERNS.some(r => r.re.test(cleaned)));
      return {
        suspect: true,
        reason: hasRewrite ? '直接拼接了对话原话，建议润色或清理' : rule.reason,
        suggestedText: hasRewrite ? cleaned : null,
      };
    }
  }
  if (PURE_NOISE_RE.test(raw.replace(/^用户/, '').trim())) {
    return { suspect: true, reason: '口语或无意义应答碎片', suggestedText: null };
  }
  const compact = raw.replace(/^用户/, '').replace(/[\s，。！？,.!?~～…]+/g, '');
  if (compact.length <= 4) {
    return { suspect: true, reason: '内容过短，缺少长期记忆价值', suggestedText: null };
  }
  if (TRAILING_FILLER_RE.test(raw) && raw.startsWith('用户')) {
    const hasRewrite = Boolean(cleaned && cleaned !== raw);
    return {
      suspect: true,
      reason: '直接拼接了口语原话和语气词，建议润色或清理',
      suggestedText: hasRewrite ? cleaned : null,
    };
  }
  if (ONE_OFF_COMMAND_PREFIX_RE.test(raw.replace(/^用户/, '').trim()) && ONE_OFF_OPERATIONAL_TOPIC_RE.test(raw) && raw.length <= 90) {
    return { suspect: true, reason: '疑似一次性对话指令碎片', suggestedText: null };
  }
  if (raw.length > 320 && item?.layer !== 'task' && !item?.pinned) {
    return {
      suspect: true,
      reason: `内容过长（${raw.length} 字），建议精简为不超过 140 字的要点或移入任务记忆`,
      suggestedText: `${raw.slice(0, 136).trim()}…`,
    };
  }
  return { suspect: false, reason: null, suggestedText: null };
}

/** Clean a newly extracted cognition text; returns null if it should be dropped as noise. */
export function cleanExtractedCognitionText(text) {
  if (typeof text !== 'string') return null;
  let cleaned = stripInternalPromptPrefixes(text).trim();
  if (!cleaned) return null;
  if (ISOLATED_URL_RE.test(cleaned) || PURE_NOISE_RE.test(cleaned.replace(/^用户/, '').trim())) return null;
  // Drop clear noise / one-off operational fragments outright.
  for (const rule of GARBAGE_COGNITION_PATTERNS.slice(0, 6)) {
    if (rule.re.test(cleaned)) return null;
  }
  if (UI_FEEDBACK_FRAGMENT_RE.test(cleaned)) return null;
  // Strip trailing laughter/filler noise first so greedy captures don't swallow it.
  cleaned = cleaned.replace(TRAILING_FILLER_RE, '').trim();
  // Normalize raw utterance paste like "用户你叫我亲爱的宝贝吧啊哈哈哈" -> "希望助手称呼自己为「亲爱的宝贝」"
  const nickMatch = /^用户(?:你|以后|平时)?(?:叫|称呼|喊)我[「“"']?([^「」“”"'，。！？\n]{1,20}?)[」”"']?(?:吧|啊|呀|哦|好不好|行不行)*[！!。.\s]*$/u.exec(cleaned);
  if (nickMatch && nickMatch[1]?.trim()) {
    return `希望助手称呼自己为「${nickMatch[1].trim()}」`;
  }
  const compact = cleaned.replace(/^用户/, '').replace(/[\s，。！？,.!?~～…]+/g, '');
  if (compact.length <= 4) return null;
  // Enforce sane length ceiling for extracted profile cognition.
  if (cleaned.length > LAYER_MAX_CHARS.task) {
    cleaned = `${cleaned.slice(0, LAYER_MAX_CHARS.task - 1).trim()}…`;
  }
  return cleaned;
}

const CONSOLIDATE_PROMPT_EXTRA_ZH = `\n【额外质量底线（必须严格遵守）】\n- 严禁记录一次性任务、界面反馈或工具指令（如“设个定时/提醒”“查文件”“去操作电脑端删除”“不要显示本月预估”“重启软件不要重新算”），这类内容全部输出空数组 []。\n- 严禁记录“不知道”“好的”“嗯”“继续”“哈哈猜错了”“嘅玩意”等无长期信息量的短答、ASR 错词或孤立 URL 链接。\n- 严禁直接把“用户”+聊天原话生硬拼接，必须去口水词、去内部指令前缀、去笑声语气词，提炼为简洁可读的第三人称事实或偏好，每条控制在 15~120 字以内。\n- 同主题新信息应优先合并更新而非产生多条零散碎片。`;
const CONSOLIDATE_PROMPT_EXTRA_EN = `\n[Extra Quality Guardrails (Strict)]\n- Never emit one-off operational/tool requests, UI feedback fragments, or debugging commands — output [] for those.\n- Never emit low-information replies, ASR fragments, or isolated URLs.\n- Never paste raw colloquial utterances after "The user"; strip internal prefixes/fillers and distill into clean third-person facts (15-120 chars each), merging same-topic updates rather than creating fragments.`;
const BATCH_V8_EXTRA_ZH = `\n【设备与环境信息规则】\n- 用户主动分享或要求记住的个人设备链（手机、电脑、平板、手表等）、硬件配置、服务器/网络环境、常用工具或公司/项目背景，均属于 target="owner_self"、statement_kind="attribute" 的稳定个人属性，应正常形成简洁认知（单条不超过 120 字），不要误判为 out_of_scope（严禁将明文密码或口水碎片混入画像，若包含密码请仅记录设备/服务器角色而不记录明文密钥）。`;
const BATCH_V8_EXTRA_EN = `\n[Personal Devices & Environment Rule]\n- Personal devices, hardware specs, server/network environments, tools, and work setups that the user explicitly shares or asks to remember are valid durable attributes (target="owner_self", statement_kind="attribute") — form concise cognitions (<= 120 chars each) instead of rejecting them as out_of_scope, and never copy raw secrets or filler into profile bullets.`;

/** Tighten MemoWeft's consolidate & V8 batch-formation prompts in-flight without modifying the bundled runtime. */
export function enhanceMemoryFormationRequest(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages)) return { payload, isConsolidate: false };
  const first = payload.messages[0];
  if (first?.role !== 'system' || typeof first.content !== 'string') return { payload, isConsolidate: false };
  const isZh = first.content.includes('你在维护对用户的认知画像');
  const isEn = !isZh && first.content.includes('You maintain a cognitive profile of the user');
  if (isZh || isEn) {
    const extra = isZh ? CONSOLIDATE_PROMPT_EXTRA_ZH : CONSOLIDATE_PROMPT_EXTRA_EN;
    if (first.content.includes(extra)) return { payload, isConsolidate: true };
    const messages = [{ ...first, content: first.content + extra }, ...payload.messages.slice(1)];
    return { payload: { ...payload, messages }, isConsolidate: true };
  }
  const isBatchZh = first.content.includes('你是 MemoWeft 2.0 的批量解释器');
  const isBatchEn = !isBatchZh && first.content.includes('"schema_version":8') && first.content.includes('out_of_scope');
  if (isBatchZh || isBatchEn) {
    const extra = isBatchZh ? BATCH_V8_EXTRA_ZH : BATCH_V8_EXTRA_EN;
    if (first.content.includes(extra)) return { payload, isConsolidate: false };
    const messages = [{ ...first, content: first.content + extra }, ...payload.messages.slice(1)];
    return { payload: { ...payload, messages }, isConsolidate: false };
  }
  return { payload, isConsolidate: false };
}

/** Clean garbage entries from a non-streaming MemoWeft consolidate chat completion JSON body. */
export function sanitizeConsolidateCompletionBody(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return rawText;
  let envelope;
  try { envelope = JSON.parse(rawText); } catch { return rawText; }
  const content = envelope?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) return rawText;
  const trimmed = content.trim();
  const jsonStart = trimmed.indexOf('{');
  const jsonEnd = trimmed.lastIndexOf('}');
  if (jsonStart < 0 || jsonEnd <= jsonStart) return rawText;
  let parsed;
  try { parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)); } catch { return rawText; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.new)) return rawText;
  let changed = false;
  const filteredNew = [];
  for (const entry of parsed.new) {
    if (!entry || typeof entry !== 'object') { changed = true; continue; }
    const cleaned = cleanExtractedCognitionText(entry.content);
    if (!cleaned) { changed = true; continue; }
    if (cleaned !== entry.content) {
      filteredNew.push({ ...entry, content: cleaned });
      changed = true;
    } else {
      filteredNew.push(entry);
    }
  }
  if (!changed) return rawText;
  const nextParsed = { ...parsed, new: filteredNew };
  const nextContent = trimmed.slice(0, jsonStart) + JSON.stringify(nextParsed) + trimmed.slice(jsonEnd + 1);
  const nextEnvelope = {
    ...envelope,
    choices: envelope.choices.map((choice, idx) => idx === 0
      ? { ...choice, message: { ...choice.message, content: nextContent } }
      : choice),
  };
  return JSON.stringify(nextEnvelope);
}
