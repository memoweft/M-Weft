export interface VoiceDevicePrefs {
  readonly inputDeviceId: string;
  readonly outputDeviceId: string;
}

const VOICE_STORAGE_KEY = 'weftmate.desktop.voice.v1';

export function loadVoiceDevicePrefs(storage: Pick<Storage, 'getItem'> = localStorage): VoiceDevicePrefs {
  try {
    const raw = JSON.parse(storage.getItem(VOICE_STORAGE_KEY) || '{}') as Record<string, unknown>;
    return {
      inputDeviceId: typeof raw.inputDeviceId === 'string' ? raw.inputDeviceId : '',
      outputDeviceId: typeof raw.outputDeviceId === 'string' ? raw.outputDeviceId : '',
    };
  } catch {
    return { inputDeviceId: '', outputDeviceId: '' };
  }
}

export function isStopVoiceCommand(text: string): boolean {
  return /^(停|停下|停止|别动|取消|暂停|算了|先停一下|停一下)[。！!？?]*$/.test(text.trim());
}

export function looksIncompleteSpeech(text: string): boolean {
  const s = text.trim();
  if (!s) return true;
  if (/[。！？!?]$/.test(s)) return false;
  if (s.length <= 3) return true;
  return /(?:那个|这个|就是|然后|但是|不过|因为|所以|如果|或者|还有|而且|帮我|给我|我想|我要|打开|播放|搜索|查找|看看|把|对|嗯|呃|啊|哦|，|、|…|\.\.\.|—)$/.test(
    s,
  );
}

export function encodeWavBase64(chunks: readonly Float32Array[], sampleRate: number): string {
  const total = chunks.reduce((acc, item) => acc + item.length, 0);
  if (total === 0) return '';

  const targetRate = 16000;
  const ratio = sampleRate > targetRate ? sampleRate / targetRate : 1;
  const outSamples = Math.max(1, Math.floor(total / ratio));
  const buffer = new ArrayBuffer(44 + outSamples * 2);
  const view = new DataView(buffer);

  const writeAscii = (off: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(off + i, str.charCodeAt(i));
    }
  };

  const finalRate = ratio > 1 ? targetRate : sampleRate;
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + outSamples * 2, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, finalRate, true);
  view.setUint32(28, finalRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, outSamples * 2, true);

  const flat = new Float32Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    flat.set(chunk, pos);
    pos += chunk.length;
  }

  for (let i = 0; i < outSamples; i += 1) {
    const idx = Math.min(total - 1, Math.floor(i * ratio));
    const sample = flat[idx] ?? 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
