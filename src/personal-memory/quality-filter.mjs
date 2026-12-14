/** Memory ingestion gating, extraction prompt tightening, response cleanup, and smart-clean heuristics. */

const EXPLICIT_MEMORY_RE = /(?:记住|记下|别忘|不要忘|帮我记|写进记忆|存进记忆|以后.*提醒我找|remember\b|don'?t forget|keep in mind)/iu;
const PERSONAL_SIGNAL_RE = /(?:叫我|称呼我|喊我|我叫|我是|我在|我住|我喜欢|我爱吃|我爱喝|我讨厌|我不喜欢|我不吃|我过敏|我习惯|我平时|我一般|我每天|我常用|我主要用|我的名字|我的工作|我的职业|我的项目|我的公司|我的团队|我老婆|我老公|我妻子|我丈夫|我女朋友|我男朋友|我对象|我爸|我妈|我儿子|我女儿|我同事|我朋友|我老板|以后都|以后请|别再|不要再|希望你|你以后|回答时|回复时|风格要|语气要|call me\b|my name is\b|i prefer\b|i like\b|i hate\b|i live\b|i work\b|i usually\b|always respond)/iu;
const CORRECTION_SIGNAL_RE = /(?:其实我|不对，?我|不是的?，?我|更正一下|纠正一下|我现在不|我换成了|改成叫我|actually i\b|correction:)/iu;

const PURE_NOISE_RE = /^(?:好的?|好呀|好哒|好咧|行吧?|可以|中|嗯+|哦+|噢+|啊+|呀+|哈哈+|呵呵+|嘿嘿+|嘻嘻+|谢谢你?|多谢|感谢|知道了|明白|了解了?|收到|继续|继续吧|再来|再来一个|再造一个|造个梗|问|试一下|试试|试试看|测试|测一下|你好|您好|在吗|在不在|嗨|哈喽|早安|早上好|晚安|拜拜|再见|没事|没关系|算了|随便|都可以|都行|不用了?|不需要|没有|没了|没有了|不知道|还不知道|我还不知道|不清楚|还不清楚|忘了|想不起来|那就这样吧?|先这样|ok|okay|yes|yeah|yep|no|nope|hi|hello|hey|thanks|thx|continue|go on|test|idk|[0-9a-zA-Z]{1,3}|[。！!？?~～….,，、\s]+)[。！!？?~～….,，、\s]*$/iu;

const ONE_OFF_COMMAND_PREFIX_RE = /^(?:帮我|请你?|麻烦你?|给我|那就|那你|直接|先|顺便)?(?:设置?|设个|定个|定一个|建个|新建|创建|加个|取消|删除|删掉|暂停|恢复|查看|查一下|查查|搜一下|搜索|打开|运行|跑一下|执行|重启|停掉|停止|修改|改一下|修一下|排查|调试|编译|打包|部署|算一下|计算|翻译|总结一下|写个|写一个|写一段|做个|做一个|看看|检查一下?|列出|列一下|统计|导出|截图|拷贝|复制)/iu;
const ONE_OFF_OPERATIONAL_TOPIC_RE = /(?:定时|提醒|闹钟|日程|文件|代码|脚本|命令|终端|报错|bug|网页|页面|按钮|样式|布局|截图|天气|几点|时间|目录|文件夹|进程|端口|日志|模型|配置|版本|安装|编译|打包|构建|接口|数据库|表格|文档|ppt|word|excel|pdf|链接|图片|视频|音频|服务|服务器|代理)/iu;

const GARBAGE_COGNITION_PATTERNS = [
  { re: /^用户(?:目前|暂时|现在)?(?:还)?(?:不知道|不清楚|没想好|不确定|没有想法|说不知道|表示不知道)[。！!？?~～\s]*$/u, reason: '无实质信息的短答碎片' },
  { re: /^用户(?:那就|要|想|打算|准备|决定|要求|让助手)?(?:设置|设|定|建|创建|加)(?:一个|个)?(?:每日|每天|每周|定时|定期|循环|闹钟|提醒)(?:或者定时的|的提醒|的任务|提醒|任务|的)?[。！!？?~～\s]*$/u, reason: '一次性操作指令碎片' },
  { re: /^用户(?:好的?|嗯+|哦+|行|可以|继续|问|测试|谢谢|收到|明白|知道了|哈哈+|ok|okay|yes|no)[。！!？?~～\s]*$/iu, reason: '无意义应答/寒暄碎片' },
  { re: /^用户(?:说|回复|回答|表示)?[“"「]?(?:好的?|嗯+|哦+|哈哈+|继续|不知道|还不知道|问|测试|1|2|A|B)[”"」]?[。！!？?~～\s]*$/iu, reason: '无意义应答碎片' },
  { re: /^用户(?:你|帮我|请|那就|给我|看看|查一下|打开|运行|执行)/u, reason: '对话原话生硬拼接，未提炼成清晰事实' },
];

const TRAILING_FILLER_RE = /(?:啊?哈哈+|呵呵+|嘿嘿+|嘻嘻+|啦啦+|呀+|呢+|嘛+|吧+)+[！!。.~～\s]*$/u;

export function isExplicitRememberRequest(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return EXPLICIT_MEMORY_RE.test(trimmed);
}

export function stripReferenceFileExcerpts(text) {
  if (typeof text !== 'string') return '';
  const idx = text.search(/\[The following delimited material is a bounded user-provided reference-file excerpt\.|\[BEGIN REFERENCE FILE \d+/);
  return (idx >= 0 ? text.slice(0, idx) : text).trim();
}

/** Decide whether a conversation boundary is worth sending to background memory extraction. */
export function shouldIngestBoundary(boundary) {
  const messages = Array.isArray(boundary?.source_messages) ? boundary.source_messages : [];
  const userTexts = messages
    .filter(msg => !msg?.role || msg.role === 'user')
    .map(msg => stripReferenceFileExcerpts(typeof msg?.content === 'string' ? msg.content : ''))
    .filter(Boolean);
  if (!userTexts.length) return { accept: false, reason: 'empty' };
  const combined = userTexts.join('\n').trim();
  if (!combined) return { accept: false, reason: 'empty' };

  // Always allow explicit remember/correction/personal-fact utterances.
  if (EXPLICIT_MEMORY_RE.test(combined) || PERSONAL_SIGNAL_RE.test(combined) || CORRECTION_SIGNAL_RE.test(combined)) {
    return { accept: true, reason: 'personal_signal' };
  }

  // Drop pure filler, acknowledgments, single tokens, and "还不知道" style non-answers.
  if (combined.length <= 24 && PURE_NOISE_RE.test(combined)) {
    return { accept: false, reason: 'pure_noise' };
  }

  // Drop short pure one-off operational commands that carry no durable user facts.
  if (combined.length <= 100 && ONE_OFF_COMMAND_PREFIX_RE.test(combined) && ONE_OFF_OPERATIONAL_TOPIC_RE.test(combined)) {
    return { accept: false, reason: 'one_off_command' };
  }

  // Very short fragments (<= 2 visible chars) with no personal signal almost never yield durable memory.
  const compactLen = combined.replace(/[\s，。！？,.!?~～…\-—]+/g, '').length;
  if (compactLen <= 2) {
    return { accept: false, reason: 'too_short' };
  }

  return { accept: true, reason: 'substantive' };
}

/** Evaluate whether an existing memory looks like low-quality noise/fragment for Smart Clean. */
export function assessMemoryQuality(item) {
  const raw = typeof item?.text === 'string' ? item.text.trim() : '';
  if (!raw) return { suspect: true, reason: '内容为空', suggestedText: null };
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
  if (/^用户.{0,6}(?:帮我|给我|那就|设一个|定一个|查一下|打开|运行)/.test(raw) && raw.length <= 40) {
    return { suspect: true, reason: '疑似一次性对话指令碎片', suggestedText: null };
  }
  return { suspect: false, reason: null, suggestedText: null };
}

/** Clean a newly extracted cognition text; returns null if it should be dropped as noise. */
export function cleanExtractedCognitionText(text) {
  if (typeof text !== 'string') return null;
  let cleaned = text.trim();
  if (!cleaned) return null;
  // Drop clear noise / one-off operational fragments outright.
  for (const rule of GARBAGE_COGNITION_PATTERNS.slice(0, 4)) {
    if (rule.re.test(cleaned)) return null;
  }
  // Strip trailing laughter/filler noise first so greedy captures don't swallow it.
  cleaned = cleaned.replace(TRAILING_FILLER_RE, '').trim();
  // Normalize raw utterance paste like "用户你叫我亲爱的宝贝吧啊哈哈哈" -> "希望助手称呼自己为「亲爱的宝贝」"
  const nickMatch = /^用户(?:你|以后|平时)?(?:叫|称呼|喊)我[「“"']?([^「」“”"'，。！？\n]{1,20}?)[」”"']?(?:吧|啊|呀|哦|好不好|行不行)*[！!。.\s]*$/u.exec(cleaned);
  if (nickMatch && nickMatch[1]?.trim()) {
    return `希望助手称呼自己为「${nickMatch[1].trim()}」`;
  }
  const compact = cleaned.replace(/^用户/, '').replace(/[\s，。！？,.!?~～…]+/g, '');
  if (compact.length <= 3) return null;
  return cleaned;
}

const CONSOLIDATE_PROMPT_EXTRA_ZH = `\n【额外质量底线（必须严格遵守）】\n- 严禁记录一次性任务或工具指令（如“设个定时/提醒”“查文件”“运行脚本”“帮我改代码”），这类内容全部输出空数组 []。\n- 严禁记录“不知道”“还不知道”“好的”“嗯”“继续”等无长期信息量的短答。\n- 严禁直接把“用户”+聊天原话生硬拼接，必须去口水词、去笑声语气词，提炼为自然、克制、可读的第三人称事实或偏好（例如把“你叫我亲爱的宝贝吧啊哈哈哈”提炼为“希望助手称呼自己为「亲爱的宝贝」”）。`;
const CONSOLIDATE_PROMPT_EXTRA_EN = `\n[Extra Quality Guardrails (Strict)]\n- Never emit one-off operational/tool requests (setting a timer, checking a file, running a script, editing code) — output [] for those.\n- Never emit low-information replies like "don't know", "ok", "continue", or "haha".\n- Never paste raw colloquial utterances after "The user"; distill them into clean, concise third-person facts or preferences with filler words and laughter removed.`;
const BATCH_V8_EXTRA_ZH = `\n【设备与环境信息规则】\n- 用户主动分享或要求记住的个人设备链（手机、电脑、平板、手表等）、硬件配置、服务器/网络环境、常用工具或公司/项目背景，均属于 target="owner_self"、statement_kind="attribute" 的稳定个人属性，应正常形成认知，不要误判为 out_of_scope（若消息同时包含敏感密码，可只记录设备、服务器地区/用途等属性事实，或如实保留用户明确要求记住的非口水内容）。`;
const BATCH_V8_EXTRA_EN = `\n[Personal Devices & Environment Rule]\n- Personal devices, hardware specs, server/network environments, tools, and work setups that the user explicitly shares or asks to remember are valid durable attributes (target="owner_self", statement_kind="attribute") — form cognitions for them instead of rejecting them as out_of_scope.`;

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
