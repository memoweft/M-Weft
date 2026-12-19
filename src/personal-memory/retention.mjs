/**
 * Ebbinghaus retention curve, confidence scoring, secret masking, cortical domain classification,
 * and deterministic semantic link graph for M-Weft memories.
 */
import { containsSecretMaterial, stripInternalPromptPrefixes } from './quality-filter.mjs';

const DAY_MS = 86_400_000;
const MASK_STARS = '••••••••';

const NON_SECRET_TOKENS = new Set([
  'http', 'https', 'ssh', 'sftp', 'ftp', 'tcp', 'udp', 'smb', 'rdp',
  'win10', 'win11', 'windows', 'macos', 'linux', 'ubuntu', 'debian', 'centos',
  'android', 'ios', 'port', 'none', 'null', 'true', 'false', 'localhost', 'root', 'admin', 'user',
]);
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const DOMAIN_RULES = [
  { domain: '称呼与风格', re: /(?:称呼|叫我|喊我|昵称|名字|写作|文风|语气|表达风格|回复风格|审美|纯白|深空|风格|习惯.*回答|直给|偏好)/iu },
  { domain: '工作与项目', re: /(?:m-weft|weftmate|织忆|记忆|悬浮|胶囊|项目|代码|仓库|分支|发布|打包|测试|工作区|排障|架构|开发|构建|接口|模型|配额|antigravity|gemini|claude|qwen)/iu },
  { domain: '设备与网络', re: /(?:设备|电脑|手机|平板|手表|iphone|android|windows|mac|oppo|coloros|root|服务器|香港|代理|flclash|sing-box|住宅ip|vps|域名|ssh|wifi|密码|密钥|token|api)/iu },
  { domain: '生活与习惯', re: /(?:过敏|爱吃|不吃|喜欢喝|饮食|咖啡|茶|外卖|蜜雪|睡眠|健康|运动|作息|提醒|天气|音乐|网易云|周杰伦|购物|淘宝|出行)/iu },
  { domain: '重要人物', re: /(?:爸爸|妈妈|爸|妈|老婆|老公|妻子|丈夫|对象|女朋友|男朋友|儿子|女儿|同事|老板|朋友|家人|宠物)/iu },
];

const LINK_STOPWORDS = new Set([
  '用户', '我们', '自己', '已经', '需要', '可以', '这个', '那个', '进行', '支持', '使用',
  '设置', '功能', '系统', '问题', '目前', '平时', '一般', '希望', '喜欢', '偏好', '相关',
  '通过', '以及', '如果', '但是', '因为', '所以', '默认', '主要', '用于', '作为', '记录',
  '助手', '对话', '内容', '信息', '方式', '模式', '状态', '结果', '时候', '今天', '昨天',
]);

function looksLikeSecretToken(token) {
  if (typeof token !== 'string') return false;
  const clean = token.trim();
  if (clean.length < 3 || /^[*•]+$/.test(clean) || IPV4_RE.test(clean)) return false;
  if (NON_SECRET_TOKENS.has(clean.toLowerCase())) return false;
  return true;
}

/** Mask credentials/passwords/tokens in text so previews, logs, and star labels never leak secrets. */
export function maskSecretText(rawText) {
  if (typeof rawText !== 'string' || !rawText) return { text: String(rawText ?? ''), masked: false };
  let masked = false;
  const maskValue = val => {
    if (!looksLikeSecretToken(val)) return val;
    masked = true;
    return MASK_STARS;
  };
  const lines = rawText.split('\n').map(line => {
    let next = line;
    next = next.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]{3,})(@)/gi, (m, p1, p2, p3) => {
      if (!looksLikeSecretToken(p2)) return m;
      masked = true;
      return `${p1}${MASK_STARS}${p3}`;
    });
    next = next.replace(
      /((?:登录|开机|锁屏|管理|账号|服务器|WiFi|wifi|Wi-Fi|SSH|ssh|SMB|smb|数据库|邮箱)?(?:密码|口令|通行码|密钥|秘钥|令牌|授权码|pin码|password|passwd|pwd|passphrase|secret|api[ _-]?key|access[ _-]?token|token)\s*[:：=是为]\s*)([^\s，。；,;、）)\]}"']+)/giu,
      (m, label, val) => {
        if (!looksLikeSecretToken(val) || /^[\u4e00-\u9fff]+$/.test(val)) return m;
        return `${label}${maskValue(val)}`;
      },
    );
    next = next.replace(
      /((?:密码|口令|密钥|秘钥|password|passwd|pwd|secret|token)\s+)([A-Za-z0-9!@#$%^&*_+\-=.~?]{4,})/giu,
      (_m, label, val) => `${label}${maskValue(val)}`,
    );
    next = next.replace(
      /(^|[\s,，;；:：(（\[【])((?:root|admin|administrator|ubuntu|centos|debian|ec2-user|sa|postgres|mysql|redis|ftp|ssh|user)\s*[/／:：]\s*)([A-Za-z0-9!@#$%^&*_+\-=.~?]{4,})(?=$|[\s,，。;；)）\]】])/giu,
      (_m, lead, userSep, val) => `${lead}${userSep}${maskValue(val)}`,
    );
    if (/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(next)) {
      next = next.replace(
        /(\b(?:root|admin|administrator|ubuntu|centos|debian|ec2-user|sa|postgres|mysql|redis|ftp|ssh|user)\b\s+)([A-Za-z0-9!@#$%^&*_+\-=.~?]{5,})(?=$|[\s,，。;；)）\]】])/giu,
        (_m, userSp, val) => `${userSp}${maskValue(val)}`,
      );
    }
    next = next.replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/g, () => {
      masked = true;
      return MASK_STARS;
    });
    // Mask private subscription link tokens (/s/<token>/...) and token query params
    next = next.replace(/(https?:\/\/[^\s/]+\/s\/)([A-Za-z0-9_-]{8,})(\/[^\s]*)?/gi, (_m, p1, _tok, p3 = '') => {
      masked = true;
      return `${p1}${MASK_STARS}${p3}`;
    });
    next = next.replace(/([?&](?:token|secret|key|auth|pwd|password)=)([^&\s]{4,})/gi, (_m, p1) => {
      masked = true;
      return `${p1}${MASK_STARS}`;
    });
    next = next.replace(/\b(vless|vmess|trojan|ss|ssr|hy2|hysteria2):\/\/[^\s]{8,}/gi, (_m, scheme) => {
      masked = true;
      return `${scheme}://${MASK_STARS}`;
    });
    return next;
  });
  return { text: lines.join('\n'), masked };
}

export function isSecretMemoryText(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return containsSecretMaterial(text) || maskSecretText(text).masked;
}

export function classifyMemoryDomain(text, topic = '', layer = 'profile') {
  const hay = `${topic || ''} ${stripInternalPromptPrefixes(String(text || ''))}`;
  for (const rule of DOMAIN_RULES) {
    if (rule.re.test(hay)) return rule.domain;
  }
  if (layer === 'task') return '工作与项目';
  if (layer === 'episode') return '日常记录';
  return '个人与生活';
}

const GENERIC_TOPICS = new Set([
  '个人情况', '任务上下文', '对话记录', '称呼与身份', '写作与沟通偏好',
  '个人设备链', '服务器与网络环境', '模型与配额环境', 'M-Weft 项目', '生活与饮食习惯', '重要人物与关系',
]);

export function deriveStarTitle(text, topic = '', secret = false) {
  const cleanTopic = typeof topic === 'string' ? topic.trim() : '';
  if (cleanTopic && !GENERIC_TOPICS.has(cleanTopic) && cleanTopic.length <= 20) {
    return cleanTopic;
  }
  const safe = secret ? maskSecretText(String(text ?? '')).text : String(text ?? '');
  let clean = stripInternalPromptPrefixes(safe)
    .replace(/^「[^」]{1,40}」(?:中提到|说过)[:：]\s*/u, '')
    .replace(/^说过[:：]\s*/u, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Strip noisy subject wrappers only when the remaining phrase reads naturally
  clean = clean
    .replace(/^(?:用户|宝贝|宝宝)(?:本人)?(?:为|是)(?=[^\s，。；])/u, '')
    .replace(/^用户(?:的|偏好|习惯|希望|要求|平时|目前)?/u, '')
    .replace(/^(?:宝贝|宝宝)(?:的|平时|目前|本人)?(?=[^\s，。；])/u, '')
    .trim();
  const firstClause = clean.split(/[。\n；;！!？?]/u)[0]?.trim() || clean;
  if (firstClause.length >= 4 && firstClause.length <= 18) return firstClause;
  if (firstClause.length > 18) return `${firstClause.slice(0, 17).trim()}…`;
  if (cleanTopic) return cleanTopic.slice(0, 18);
  return clean.slice(0, 18) || '一条记忆';
}

export function defaultStabilityDays({ layer = 'profile', origin = 'auto', pinned = false } = {}) {
  if (pinned) return 3650;
  if (origin === 'manual') return layer === 'task' ? 24 : 45;
  if (layer === 'profile') return 26;
  if (layer === 'task') return 14;
  return 16;
}

export function reinforcedStabilityDays(currentStability, recallCount = 1, layer = 'profile', origin = 'auto') {
  const base = Number.isFinite(currentStability) && currentStability > 0
    ? currentStability
    : defaultStabilityDays({ layer, origin, pinned: false });
  const count = Math.max(1, Number(recallCount) || 1);
  const growth = 1 + 0.34 / Math.sqrt(count);
  return Math.min(365, Math.round(base * growth * 10) / 10);
}

/**
 * Compute Ebbinghaus retention strength, recency, confidence, and lifecycle stage for any memory item.
 */
export function computeRetentionMetrics(item, now = Date.now()) {
  const text = String(item?.text ?? '');
  const pinned = item?.pinned === true;
  const muted = Boolean(item?.muted === true || item?.lifecycle?.mutedAt);
  const expired = Boolean(item?.expired === true || (item?.expiresAt && Date.parse(item.expiresAt) <= now));
  const invalid = Boolean(item?.lifecycle?.invalidAt);
  const archived = Boolean(item?.lifecycle?.archivedAt);
  const layer = item?.layer || 'profile';
  const origin = item?.origin || (item?.kind === 'manual' ? 'manual' : item?.kind === 'episode' ? 'episode' : 'auto');

  const recallCount = Number.isSafeInteger(item?.recallCount) && item.recallCount >= 0 ? item.recallCount : 0;
  const createdMs = Date.parse(item?.createdAt || item?.occurredAt || '') || now;
  const updatedMs = Date.parse(item?.updatedAt || item?.occurredAt || '') || createdMs;
  const accessedMs = Date.parse(item?.lastAccessedAt || '') || 0;
  const lastTouchMs = Math.max(createdMs, updatedMs, accessedMs);
  const ageDays = Math.max(0, (now - lastTouchMs) / DAY_MS);

  const stabilityDays = Number.isFinite(item?.stabilityDays) && item.stabilityDays > 0
    ? item.stabilityDays
    : defaultStabilityDays({ layer, origin, pinned });

  let confidence;
  if (Number.isFinite(item?.confidence) && item.confidence > 0 && item.confidence <= 1) {
    confidence = item.confidence;
  } else if (pinned) {
    confidence = 0.98;
  } else if (origin === 'manual') {
    confidence = 0.92;
  } else if (item?.corrected || (item?.version ?? 1) >= 2) {
    confidence = 0.9;
  } else if ((item?.sourceCount ?? 0) >= 2 || recallCount >= 3) {
    confidence = 0.86;
  } else if (layer === 'profile') {
    confidence = 0.78;
  } else {
    confidence = 0.72;
  }

  const recency = Math.round(Math.exp(-ageDays / 6) * 1000) / 1000;
  let strength;
  let retentionStage;
  if (muted || expired || invalid || archived) {
    strength = Math.round(Math.min(0.18, Math.max(0.08, Math.exp(-ageDays / Math.max(8, stabilityDays)) * 0.22)) * 1000) / 1000;
    retentionStage = 'dormant';
  } else if (pinned) {
    strength = 1;
    retentionStage = 'pinned';
  } else {
    const rawRetention = Math.exp(-ageDays / Math.max(4, stabilityDays));
    const recallLift = Math.min(0.12, recallCount * 0.025);
    strength = Math.max(0.08, Math.min(1, rawRetention * (0.76 + 0.24 * confidence) + recallLift));
    strength = Math.round(strength * 1000) / 1000;
    retentionStage = strength < 0.30 ? 'dormant' : strength < 0.50 ? 'fading' : 'active';
  }

  const secret = item?.secret === true || isSecretMemoryText(text);
  const domain = item?.domain || classifyMemoryDomain(text, item?.topic, layer);
  const title = deriveStarTitle(text, item?.topic, secret);

  return {
    recallCount,
    lastAccessedAt: accessedMs ? new Date(accessedMs).toISOString() : null,
    stabilityDays: Math.round(stabilityDays * 10) / 10,
    confidence: Math.round(confidence * 100) / 100,
    recency,
    strength,
    retentionStage,
    secret,
    domain,
    title,
    agentNote: typeof item?.agentNote === 'string' && item.agentNote.trim() ? item.agentNote.trim().slice(0, 160) : null,
  };
}

function extractLinkTokens(item) {
  const tokens = new Set();
  const text = stripInternalPromptPrefixes(String(item?.text ?? '')).normalize('NFKC').toLocaleLowerCase();
  for (const tag of item?.tags ?? []) {
    const clean = String(tag).trim().toLocaleLowerCase();
    if (clean.length >= 2) tokens.add(`tag:${clean}`);
  }
  const ascii = text.match(/[a-z][a-z0-9._-]{2,24}/g) ?? [];
  for (const w of ascii) {
    if (!NON_SECRET_TOKENS.has(w) && !/^\d+$/.test(w)) tokens.add(`en:${w}`);
  }
  const hanRuns = text.match(/[\p{Script=Han}]{2,}/gu) ?? [];
  for (const run of hanRuns) {
    if (run.length <= 4 && !LINK_STOPWORDS.has(run)) {
      tokens.add(`zh:${run}`);
    }
    for (let i = 0; i + 2 <= run.length && i < 24; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!LINK_STOPWORDS.has(bi)) tokens.add(`bi:${bi}`);
    }
  }
  return tokens;
}

/**
 * Deterministically builds symmetric semantic/topic/session links across memory items.
 * Returns a Map from `${kind}:${id}` -> array of up to 4 related `${kind}:${id}` keys.
 */
export function buildMemoryLinks(items, { maxLinksPerItem = 4 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const keys = list.map(it => `${it.kind}:${it.id}`);
  const tokenSets = list.map(extractLinkTokens);
  const sessionSets = list.map(it => new Set([
    ...(Array.isArray(it.sourceConversationIds) ? it.sourceConversationIds : []),
    ...(it.source?.sessionId ? [it.source.sessionId] : []),
  ].filter(Boolean)));

  const adj = new Map(keys.map(k => [k, new Map()]));
  const n = Math.min(list.length, 450);

  for (let i = 0; i < n; i++) {
    const a = list[i];
    const ka = keys[i];
    const ta = tokenSets[i];
    const sa = sessionSets[i];
    for (let j = i + 1; j < n; j++) {
      const b = list[j];
      const kb = keys[j];
      let score = 0;

      // Same concrete topic key
      if (a.topicKey && b.topicKey && a.topicKey === b.topicKey && !a.topicKey.endsWith(':general')) {
        score += 5.5;
      }
      // Same domain gives mild proximity affinity
      if (a.domain && b.domain && a.domain === b.domain) {
        score += 1.4;
      }
      // Shared conversation source
      for (const sid of sa) {
        if (sessionSets[j].has(sid)) {
          score += 4.0;
          break;
        }
      }
      // Shared tags and keywords
      const tb = tokenSets[j];
      let sharedExact = 0;
      let sharedBi = 0;
      for (const tok of ta) {
        if (!tb.has(tok)) continue;
        if (tok.startsWith('tag:')) score += 3.2;
        else if (tok.startsWith('en:') || tok.startsWith('zh:')) sharedExact++;
        else sharedBi++;
      }
      score += Math.min(4.5, sharedExact * 1.5);
      score += Math.min(3.0, sharedBi * 0.55);

      if (score >= 3.2) {
        adj.get(ka).set(kb, score);
        adj.get(kb).set(ka, score);
      }
    }
  }

  const result = new Map();
  for (const key of keys) {
    const entries = [...(adj.get(key)?.entries() ?? [])]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, maxLinksPerItem)
      .map(([other]) => other);
    result.set(key, entries);
  }
  return result;
}

export function computeCompanionStats(items, now = Date.now()) {
  const list = Array.isArray(items) ? items : [];
  let activeCount = 0;
  let fadingCount = 0;
  let dormantCount = 0;
  let pinnedCount = 0;
  let earliestMs = Infinity;

  for (const item of list) {
    if (item.pinned) pinnedCount++;
    const stage = item.retentionStage || 'active';
    if (stage === 'dormant') dormantCount++;
    else if (stage === 'fading') fadingCount++;
    else activeCount++;
    const t = Date.parse(item.createdAt || item.occurredAt || item.updatedAt || '');
    if (Number.isFinite(t) && t > 0 && t < earliestMs) earliestMs = t;
  }

  const firstMemoryAt = Number.isFinite(earliestMs) ? new Date(earliestMs).toISOString() : null;
  const companionDays = Number.isFinite(earliestMs)
    ? Math.max(1, Math.floor((now - earliestMs) / DAY_MS) + 1)
    : 0;

  return {
    totalCount: list.length,
    activeCount,
    fadingCount,
    dormantCount,
    pinnedCount,
    firstMemoryAt,
    companionDays,
  };
}
