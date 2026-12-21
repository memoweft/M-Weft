import type { CapsulePhase } from '../api/contracts.generated';

export const CAPSULE_PHASE_LABELS: Readonly<Record<CapsulePhase, string>> = {
  idle: '已就绪',
  thinking: '思考中',
  replying: '回复中',
  tool: '执行中',
  desktop: '操控桌面',
  browser: '协同浏览',
  approval: '待你确认',
};

export function stripMarkdownForPreview(raw: string | undefined | null): string {
  return String(raw ?? '')
    .replace(/```[\s\S]*?```/g, ' [代码片段] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function formatIdleDetail(raw: string | undefined | null, running: boolean): string {
  const s = String(raw ?? '').trim();
  if (!s || s === '点击展开可继续语音或文字交办') return '随时语音或文字交办任务';
  if (running) return s;
  return s.replace(/^正在/, '已完成 · ');
}

export function formatSearchDate(
  text: string | undefined | null,
  timeZone = 'Asia/Shanghai',
  now: Date = new Date(),
): string {
  if (!text) return '';
  const at = Date.parse(text);
  if (!Number.isFinite(at) || !text.includes('-')) return text;

  const date = new Date(at);
  const toParts = (value: Date): Record<string, string> =>
    Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
        .formatToParts(value)
        .map((part) => [part.type, part.value]),
    );

  const day = toParts(date);
  const today = toParts(now);
  const dayKey = `${day.year}-${day.month}-${day.day}`;
  const todayKey = `${today.year}-${today.month}-${today.day}`;
  if (dayKey === todayKey) {
    const hm = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(date);
    return `今天 ${hm}`;
  }

  const prev = new Date(Date.UTC(Number(today.year), Number(today.month) - 1, Number(today.day) - 1));
  const yKey = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}-${String(prev.getUTCDate()).padStart(2, '0')}`;
  if (dayKey === yKey) return '昨天';

  const yearPrefix = day.year !== today.year ? `${day.year}年` : '';
  return `${yearPrefix}${Number(day.month)}月${Number(day.day)}日`;
}
