/**
 * Single-line streaming GUI Action DSL parser & incremental line buffer.
 * Embedded natively inside M-Weft — shared across Windows desktop and Android phone control.
 */

export const ALLOWED_KEYS = new Set([
  'BACK', 'HOME', 'ENTER', 'ESC', 'ESCAPE', 'TAB', 'BACKSPACE',
  'DELETE', 'DEL', 'SPACE', 'UP', 'DOWN', 'LEFT', 'RIGHT',
  'PGUP', 'PGDN', 'END',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);

const RE_CLICK_ID = /^click_id\s+(\d+)$/;
const RE_DBLCLICK_ID = /^dblclick_id\s+(\d+)$/;
const RE_RCLICK_ID = /^rclick_id\s+(\d+)$/;
const RE_TYPE_ID = /^type_id\s+(\d+)\s+("(?:[^"\\]|\\.)*")$/;
const RE_TYPE_FOCUSED = /^type\s+("(?:[^"\\]|\\.)*")$/;
const RE_TAP = /^tap\s+[\[(]?([0-9]*\.?[0-9]+)[,\s]+([0-9]*\.?[0-9]+)[\])]?$/;
const RE_DBLTAP = /^dbltap\s+[\[(]?([0-9]*\.?[0-9]+)[,\s]+([0-9]*\.?[0-9]+)[\])]?$/;
const RE_SCROLL = /^scroll\s+(up|down)(?:\s+(\d+))?$/i;
const RE_SWIPE = /^swipe\s+([0-9]*\.?[0-9]+)\s+([0-9]*\.?[0-9]+)\s+([0-9]*\.?[0-9]+)\s+([0-9]*\.?[0-9]+)\s+(\d+)$/;
const RE_KEY = /^key\s+([A-Za-z0-9_]+)$/;
const RE_HOTKEY = /^hotkey\s+("([^"]+)"|([A-Za-z0-9_+]+))$/;
const RE_OPEN_APP = /^open_app\s+("(?:[^"\\]|\\.)*")$/;
const RE_WAIT = /^wait\s+(\d+)$/;
const RE_VISION = /^vision$/;
const RE_DONE = /^done(?:\s+("(?:[^"\\]|\\.)*"))?$/;
const RE_ASK_HUMAN = /^ask_human(?:\s+("(?:[^"\\]|\\.)*"))?$/;

const RE_TYPE_ID_LOOSE = /^type_id\s+(\d+)\s+"(.*)"$/;
const RE_TYPE_LOOSE = /^type\s+"(.*)"$/;
const RE_QUOTED_CMD_LOOSE = /^(done|ask_human|open_app)\s+"(.*)"$/;

function decodeQuoted(quoted) {
  try {
    const val = JSON.parse(quoted);
    if (typeof val === 'string') return val;
  } catch { /* fallback */ }
  const inner = quoted.length >= 2 && quoted.startsWith('"') && quoted.endsWith('"')
    ? quoted.slice(1, -1)
    : quoted;
  return inner
    .replace(/\\"/g, '"')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\\\/g, '\\');
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function parseDslLine(line) {
  if (typeof line !== 'string') return null;
  let s = line.trim();
  if (!s) return null;
  if (s.startsWith('```') || s.startsWith('#') || s.startsWith('//')) return null;

  s = s.replace(/^(?:[-*•]\s+|\d+\.\s+)/, '').trim();
  if (!s) return null;

  let m;
  if ((m = RE_CLICK_ID.exec(s))) {
    const id = Number(m[1]);
    if (id <= 0) throw new Error(`control id must be >= 1: ${s}`);
    return { cmd: 'click_id', args: { id }, rawLine: s };
  }
  if ((m = RE_DBLCLICK_ID.exec(s))) {
    const id = Number(m[1]);
    if (id <= 0) throw new Error(`control id must be >= 1: ${s}`);
    return { cmd: 'dblclick_id', args: { id }, rawLine: s };
  }
  if ((m = RE_RCLICK_ID.exec(s))) {
    const id = Number(m[1]);
    if (id <= 0) throw new Error(`control id must be >= 1: ${s}`);
    return { cmd: 'rclick_id', args: { id }, rawLine: s };
  }
  if ((m = RE_TYPE_ID.exec(s))) {
    const id = Number(m[1]);
    if (id <= 0) throw new Error(`control id must be >= 1: ${s}`);
    return { cmd: 'type_id', args: { id, text: decodeQuoted(m[2]) }, rawLine: s };
  }
  if ((m = RE_TYPE_ID_LOOSE.exec(s))) {
    const id = Number(m[1]);
    if (id <= 0) throw new Error(`control id must be >= 1: ${s}`);
    return { cmd: 'type_id', args: { id, text: m[2] }, rawLine: s };
  }
  if ((m = RE_TYPE_FOCUSED.exec(s))) {
    return { cmd: 'type', args: { text: decodeQuoted(m[1]) }, rawLine: s };
  }
  if ((m = RE_TYPE_LOOSE.exec(s))) {
    return { cmd: 'type', args: { text: m[1] }, rawLine: s };
  }
  if ((m = RE_TAP.exec(s))) {
    return { cmd: 'tap', args: { x: clamp01(m[1]), y: clamp01(m[2]) }, rawLine: s };
  }
  if ((m = RE_DBLTAP.exec(s))) {
    return { cmd: 'dbltap', args: { x: clamp01(m[1]), y: clamp01(m[2]) }, rawLine: s };
  }
  if ((m = RE_SCROLL.exec(s))) {
    const direction = m[1].toLowerCase();
    const steps = Math.max(1, Math.min(20, Number(m[2] ?? 4)));
    return { cmd: 'scroll', args: { direction, steps }, rawLine: s };
  }
  if ((m = RE_SWIPE.exec(s))) {
    const ms = Math.max(80, Math.min(3000, Number(m[5])));
    return {
      cmd: 'swipe',
      args: { x1: clamp01(m[1]), y1: clamp01(m[2]), x2: clamp01(m[3]), y2: clamp01(m[4]), ms },
      rawLine: s,
    };
  }
  if ((m = RE_KEY.exec(s))) {
    const key = m[1].toUpperCase();
    if (!ALLOWED_KEYS.has(key)) throw new Error(`unsupported key: ${key}`);
    return { cmd: 'key', args: { name: key }, rawLine: s };
  }
  if ((m = RE_HOTKEY.exec(s))) {
    const combo = (m[2] || m[3] || '').toUpperCase().replace(/\s+/g, '');
    if (!combo) throw new Error(`invalid hotkey: ${s}`);
    return { cmd: 'hotkey', args: { combo }, rawLine: s };
  }
  if ((m = RE_OPEN_APP.exec(s))) {
    return { cmd: 'open_app', args: { target: decodeQuoted(m[1]) }, rawLine: s };
  }
  if ((m = RE_WAIT.exec(s))) {
    const ms = Math.max(100, Math.min(15_000, Number(m[1])));
    return { cmd: 'wait', args: { ms }, rawLine: s };
  }
  if (RE_VISION.test(s)) {
    return { cmd: 'vision', args: {}, rawLine: s };
  }
  if ((m = RE_DONE.exec(s))) {
    return { cmd: 'done', args: { msg: m[1] ? decodeQuoted(m[1]) : '已完成' }, rawLine: s };
  }
  if ((m = RE_ASK_HUMAN.exec(s))) {
    return { cmd: 'ask_human', args: { msg: m[1] ? decodeQuoted(m[1]) : '需要人工确认' }, rawLine: s };
  }
  if ((m = RE_QUOTED_CMD_LOOSE.exec(s))) {
    const cmd = m[1];
    if (cmd === 'open_app') return { cmd, args: { target: m[2] }, rawLine: s };
    return { cmd, args: { msg: m[2] }, rawLine: s };
  }
  throw new Error(`unrecognized DSL line: ${s}`);
}

/**
 * Incremental streaming line splitter that yields complete non-empty lines immediately
 * as SSE text deltas arrive (stripping any accidental <think>...</think> blocks).
 */
export class LineStreamBuffer {
  constructor() {
    this.buf = '';
    this.inThink = false;
  }

  feed(delta) {
    if (!delta) return [];
    this.buf += delta;
    const lines = [];
    while (true) {
      if (this.inThink) {
        const endIdx = this.buf.indexOf('</think>');
        if (endIdx < 0) break;
        this.buf = this.buf.slice(endIdx + 8);
        this.inThink = false;
        continue;
      }
      const thinkStart = this.buf.indexOf('<think>');
      const nlIdx = this.buf.indexOf('\n');
      if (thinkStart >= 0 && (nlIdx < 0 || thinkStart < nlIdx)) {
        const before = this.buf.slice(0, thinkStart).trim();
        if (before) lines.push(before);
        this.buf = this.buf.slice(thinkStart + 7);
        this.inThink = true;
        continue;
      }
      if (nlIdx < 0) break;
      const line = this.buf.slice(0, nlIdx).trim();
      this.buf = this.buf.slice(nlIdx + 1);
      if (line) lines.push(line);
    }
    return lines;
  }

  flush() {
    if (this.inThink) {
      this.buf = '';
      this.inThink = false;
      return [];
    }
    const rem = this.buf.trim();
    this.buf = '';
    return rem ? [rem] : [];
  }
}
