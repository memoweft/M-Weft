import { describe, expect, it } from 'vitest';
import { encodeWavBase64, isStopVoiceCommand, looksIncompleteSpeech } from './audio';
import { formatIdleDetail, formatSearchDate, stripMarkdownForPreview } from './text';

describe('audio helpers', () => {
  it('recognizes Chinese stop commands accurately', () => {
    expect(isStopVoiceCommand('停止')).toBe(true);
    expect(isStopVoiceCommand('停一下！')).toBe(true);
    expect(isStopVoiceCommand('算了。')).toBe(true);
    expect(isStopVoiceCommand('帮我停止下载那个文件')).toBe(false);
  });

  it('detects incomplete utterances for semantic end-of-turn grace period', () => {
    expect(looksIncompleteSpeech('')).toBe(true);
    expect(looksIncompleteSpeech('帮我')).toBe(true);
    expect(looksIncompleteSpeech('请帮我打开')).toBe(true);
    expect(looksIncompleteSpeech('今天天气怎么样？')).toBe(false);
    expect(looksIncompleteSpeech('把桌面上的文件整理一下')).toBe(false);
  });

  it('encodes mono 16kHz PCM16 WAV base64 with RIFF header', () => {
    const chunk = new Float32Array(1600).fill(0.25);
    const b64 = encodeWavBase64([chunk], 16000);
    expect(b64.length).toBeGreaterThan(60);
    const decoded = atob(b64);
    expect(decoded.slice(0, 4)).toBe('RIFF');
    expect(decoded.slice(8, 12)).toBe('WAVE');
    expect(decoded.length).toBe(44 + 1600 * 2);
  });

  it('returns empty string for empty audio chunks', () => {
    expect(encodeWavBase64([], 48000)).toBe('');
  });
});

describe('text helpers', () => {
  it('strips markdown cleanly for capsule preview', () => {
    const md = '# Title\n**Hello** `world` [link](https://example.com)\n```ts\nconst x = 1;\n```';
    expect(stripMarkdownForPreview(md)).toBe('Title\nHello world link\n [代码片段]');
  });

  it('formats idle detail cleanly', () => {
    expect(formatIdleDetail('正在读取文件', false)).toBe('已完成 · 读取文件');
    expect(formatIdleDetail('正在读取文件', true)).toBe('正在读取文件');
    expect(formatIdleDetail('', false)).toBe('随时语音或文字交办任务');
  });

  it('formats search dates in Asia/Shanghai timezone', () => {
    const now = new Date('2026-12-21T02:00:00Z'); // 10:00 CST
    expect(formatSearchDate('2026-12-21T01:30:00Z', 'Asia/Shanghai', now)).toBe('今天 09:30');
    expect(formatSearchDate('2026-12-20T05:00:00Z', 'Asia/Shanghai', now)).toBe('昨天');
    expect(formatSearchDate('2026-11-15T05:00:00Z', 'Asia/Shanghai', now)).toBe('11月15日');
  });
});
