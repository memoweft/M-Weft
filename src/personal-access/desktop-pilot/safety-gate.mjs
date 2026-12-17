/**
 * Deterministic pre-execution risk gate + anti-loop budget guard for embedded M-Weft GUI Pilot.
 */

export const DEFAULT_BLOCKED_ACTION_KEYWORDS = [
  '立即支付', '确认支付', '去支付', '付款', '转账', '发红包', '提现',
  '注销账号', '永久删除', '格式化', '清空数据', '确认下单', '提交订单', '授权登录',
];

export const DEFAULT_RISK_PAGE_KEYWORDS = [
  '人脸识别', '人脸核验', '滑动拼图', '安全验证', '输入支付密码', '短信验证码', '实名认证',
];

export class SafetyGate {
  constructor({
    enabled = true,
    maxSteps = 50,
    loopRepeatLimit = 4,
    blockedActionKeywords = DEFAULT_BLOCKED_ACTION_KEYWORDS,
    riskPageKeywords = DEFAULT_RISK_PAGE_KEYWORDS,
  } = {}) {
    this.enabled = enabled;
    this.maxSteps = maxSteps; // 0 = unlimited
    this.loopRepeatLimit = loopRepeatLimit;
    this.blockedActionKeywords = blockedActionKeywords;
    this.riskPageKeywords = riskPageKeywords;
    this.stepCount = 0;
    this.recentFingerprints = [];
  }

  reset() {
    this.stepCount = 0;
    this.recentFingerprints = [];
  }

  checkPageRisk(state) {
    if (!this.enabled) return { allowed: true };
    const treeLower = String(state?.uiTree ?? '').toLowerCase();
    for (const kw of this.riskPageKeywords) {
      if (treeLower.includes(kw.toLowerCase())) {
        const reason = `页面触发风控/高危关键词: ${kw}`;
        return {
          allowed: false,
          reason,
          overrideAction: { cmd: 'ask_human', args: { msg: reason }, rawLine: `ask_human "${reason}"` },
        };
      }
    }
    return { allowed: true };
  }

  checkAction(action, state) {
    if (['done', 'ask_human', 'vision'].includes(action.cmd)) {
      return { allowed: true };
    }

    this.stepCount += 1;
    if (this.maxSteps > 0 && this.stepCount > this.maxSteps) {
      const reason = `单任务步数超过上限(${this.maxSteps})，已暂停等待人工确认`;
      return {
        allowed: false,
        reason,
        overrideAction: { cmd: 'ask_human', args: { msg: reason }, rawLine: `ask_human "${reason}"` },
      };
    }

    const sigKey = state?.skeletonSig || state?.pageSig || '';
    const fp = `${sigKey}::${action.rawLine}`;
    this.recentFingerprints.push(fp);
    const window = this.recentFingerprints.slice(-(this.loopRepeatLimit * 3));
    const count = window.filter((x) => x === fp).length;
    if (count >= this.loopRepeatLimit) {
      const reason = `检测到疑似死循环(${action.rawLine} 在同一页面重复 ${this.loopRepeatLimit} 次)`;
      return {
        allowed: false,
        reason,
        overrideAction: { cmd: 'ask_human', args: { msg: reason }, rawLine: `ask_human "${reason}"` },
      };
    }

    if (!this.enabled) return { allowed: true };

    if (['click_id', 'dblclick_id', 'rclick_id'].includes(action.cmd)) {
      const targetId = action.args?.id;
      const elemText = findElementText(state, targetId);
      const lower = elemText.toLowerCase();
      for (const kw of this.blockedActionKeywords) {
        if (lower.includes(kw.toLowerCase())) {
          const reason = `拦截高危点击[${targetId}]: ${elemText.slice(0, 40)} (命中: ${kw})`;
          return {
            allowed: false,
            reason,
            overrideAction: { cmd: 'ask_human', args: { msg: reason }, rawLine: `ask_human "${reason}"` },
          };
        }
      }
    }

    return { allowed: true };
  }
}

function findElementText(state, targetId) {
  if (!Number.isInteger(targetId)) return '';
  if (Array.isArray(state?.elements)) {
    const hit = state.elements.find((el) => el && el.id === targetId);
    if (hit) {
      return `${hit.role || ''} ${hit.text || ''} ${hit.automation_id || ''}`.trim();
    }
  }
  const prefix = `[${targetId}]`;
  for (const line of String(state?.uiTree ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(prefix)) return trimmed;
  }
  return '';
}
