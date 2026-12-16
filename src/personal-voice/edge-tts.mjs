import { randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';

export const EDGE_VOICE_SPEAKERS = Object.freeze([
  Object.freeze({
    id: 'hsiaochen-warm',
    shortName: 'zh-TW-HsiaoChenNeural',
    label: '晓臻 · 治愈温柔',
    description: '语气柔和自然、亲切温暖，听感轻柔细腻（推荐）',
    rate: '-2%',
    pitch: '+0Hz',
  }),
  Object.freeze({
    id: 'xiaoxiao-warm',
    shortName: 'zh-CN-XiaoxiaoNeural',
    label: '晓晓 · 温暖陪伴',
    description: '标准普通话温暖细腻女声，适合日常倾听与对话',
    rate: '+0%',
    pitch: '+0Hz',
  }),
  Object.freeze({
    id: 'xiaoyi-lively',
    shortName: 'zh-CN-XiaoyiNeural',
    label: '晓伊 · 灵动少女',
    description: '轻快明亮的口语感，适合日常实时对话',
    rate: '+0%',
    pitch: '+2Hz',
  }),
  Object.freeze({
    id: 'hsiaoyu-calm',
    shortName: 'zh-TW-HsiaoYuNeural',
    label: '晓雨 · 轻柔舒缓',
    description: '清澈温润、语调舒缓，适合晚间与轻松闲聊',
    rate: '-4%',
    pitch: '-1Hz',
  }),
  Object.freeze({
    id: 'xiaoxiao-calm',
    shortName: 'zh-CN-XiaoxiaoNeural',
    label: '晓晓 · 深夜静谧',
    description: '放缓语速、安静沉稳，适合晚间与长文朗读',
    rate: '-6%',
    pitch: '-2Hz',
  }),
]);

const LEGACY_VOICE_ALIASES = Object.freeze({
  'xiaoyi-soft': EDGE_VOICE_SPEAKERS[0],
  'xiaochen-warm': EDGE_VOICE_SPEAKERS[0],
  'xiaoshuang-sweet': EDGE_VOICE_SPEAKERS[0],
  'zh-CN-XiaochenMultilingualNeural': EDGE_VOICE_SPEAKERS[0],
  'zh-CN-XiaoshuangNeural': EDGE_VOICE_SPEAKERS[0],
  'zh-CN-XiaoxiaoMultilingualNeural': EDGE_VOICE_SPEAKERS[1],
});

const BASE_URL = 'speech.platform.bing.com/consumer/speech/synthesize/readaloud';
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const CHROMIUM_MAJOR = '143';
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
const WIN_EPOCH = 11644473600;
const U32 = 0xFFFFFFFFn;

let clockSkewSeconds = 0;

const SHA256_INITIAL = [
  0x6A09E667n, 0xBB67AE85n, 0x3C6EF372n, 0xA54FF53An,
  0x510E527Fn, 0x9B05688Cn, 0x1F83D9ABn, 0x5BE0CD19n,
];
const SHA256_STATE = [
  0xFD9FBEA2n, 0x91243CE7n, 0xBE499094n, 0xCD2E1E0An,
  0x6C006F49n, 0x04BD35ABn, 0xFEB0A7E4n, 0x03EFFBD2n,
];
const SHA256_SCHEDULE = [
  0xEB24BF9En, 0x1558691Fn, 0xA0C09EE2n, 0x0CFA32BAn,
  0xA622EE8Cn, 0xD1DD9491n, 0xC0DD25A0n, 0xF9E70AB6n,
  0xF0C31573n, 0x7058CE4En, 0x7188E606n, 0x00E5AB33n,
  0xD258B060n, 0x72766564n,
];
const SHA256_ROUND_CONSTANTS = [
  0x428A2F98n, 0x71374491n, 0xB5C0FBCFn, 0xE9B5DBA5n, 0x3956C25Bn, 0x59F111F1n, 0x923F82A4n, 0xAB1C5ED5n,
  0xD807AA98n, 0x12835B01n, 0x243185BEn, 0x550C7DC3n, 0x72BE5D74n, 0x80DEB1FEn, 0x9BDC06A7n, 0xC19BF174n,
  0xE49B69C1n, 0xEFBE4786n, 0x0FC19DC6n, 0x240CA1CCn, 0x2DE92C6Fn, 0x4A7484AAn, 0x5CB0A9DCn, 0x76F988DAn,
  0x983E5152n, 0xA831C66Dn, 0xB00327C8n, 0xBF597FC7n, 0xC6E00BF3n, 0xD5A79147n, 0x06CA6351n, 0x14292967n,
  0x27B70A85n, 0x2E1B2138n, 0x4D2C6DFCn, 0x53380D13n, 0x650A7354n, 0x766A0ABBn, 0x81C2C92En, 0x92722C85n,
  0xA2BFE8A1n, 0xA81A664Bn, 0xC24B8B70n, 0xC76C51A3n, 0xD192E819n, 0xD6990624n, 0xF40E3585n, 0x106AA070n,
  0x19A4C116n, 0x1E376C08n, 0x2748774Cn, 0x34B0BCB5n, 0x391C0CB3n, 0x4ED8AA4An, 0x5B9CCA4Fn, 0x682E6FF3n,
  0x748F82EEn, 0x78A5636Fn, 0x84C87814n, 0x8CC70208n, 0x90BEFFFAn, 0xA4506CEBn, 0xBEF9A3F7n, 0xC67178F2n,
];
const SHA256_ADJUSTMENT = 0xC9DC06A7n;
const SHA256_SIGMA0_ADJ = 0x059C0B80n;
const SHA256_SIGMA1_ADJ = 0x000B92C0n;

const CS64_COEFFICIENTS = [
  [0xE82E91B1n, 0xB32700D0n],
  [0x44DE24C6n, 0x88DFF51Dn],
  [0x3BEB65BCn, 0x29514038n],
  [0xC89C5933n, 0xB328CBDFn],
  [0x8D1EC211n, 0xD405B4D5n],
  [0x314EF5D5n, 0x26E55F3Cn],
  [0xE92491B1n, 0x607801C6n],
  [0xF0A5B9D5n, 0x82B2C1FBn],
  [0x06064CF3n, 0xFA51A3DAn],
  [0xDA79FA60n, 0x207CC464n],
  [0xBED20560n, 0x3C3C74F3n],
  [0x89F9C9F8n, 0xD2D14B61n],
  [0x35FA38C6n, 0xBB04A2C1n],
  [0xCB49E3C6n, 0xC5626167n],
];

function rotr32(v, n) {
  const x = v & U32;
  const shift = BigInt(n);
  return ((x >> shift) | (x << (32n - shift))) & U32;
}

function rol16(v) {
  const x = v & U32;
  return ((x << 16n) | (x >> 16n)) & U32;
}

const sigma0 = (v) => (rotr32(v, 7) ^ rotr32(v, 18) ^ ((v & U32) >> 3n)) & U32;
const sigma1 = (v) => (rotr32(v, 17) ^ rotr32(v, 19) ^ ((v & U32) >> 10n)) & U32;
const bigSigma0 = (v) => (rotr32(v, 2) ^ rotr32(v, 13) ^ rotr32(v, 22)) & U32;
const bigSigma1 = (v) => (rotr32(v, 6) ^ rotr32(v, 11) ^ rotr32(v, 25)) & U32;

function sha256Rounds(stateIn, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = stateIn;
  for (let i = firstRound; i < 64; i++) {
    const k = firstRound === 14 && i === 14 ? SHA256_ADJUSTMENT : SHA256_ROUND_CONSTANTS[i];
    const t1 = (h + bigSigma1(e) + (g ^ (e & (f ^ g))) + k + words[i]) & U32;
    const t2 = (bigSigma0(a) + ((a & b) | (c & (a | b)))) & U32;
    h = g; g = f; f = e;
    e = (d + t1) & U32;
    d = c; c = b; b = a;
    a = (t1 + t2) & U32;
  }
  return [a, b, c, d, e, f, g, h];
}

function expandSha256Schedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i++) {
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) & U32;
  }
}

function sha256Init(prefix7) {
  const words = new Array(64).fill(0n);
  words[14] = (BigInt(prefix7[0]) << 16n) | (BigInt(prefix7[1]) << 8n) | BigInt(prefix7[2]);
  words[15] = (BigInt(prefix7[3]) << 24n) | (BigInt(prefix7[4]) << 16n) | (BigInt(prefix7[5]) << 8n) | BigInt(prefix7[6]);
  for (let i = 16; i < 30; i++) {
    let value = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) value += i === 16 ? (sigma1(words[i - 2]) ^ SHA256_SIGMA1_ADJ) : sigma1(words[i - 2]);
    if (i - 7 >= 14) value += words[i - 7];
    if (i - 15 >= 14) value += i === 29 ? (sigma0(words[i - 15]) ^ SHA256_SIGMA0_ADJ) : sigma0(words[i - 15]);
    words[i] = value & U32;
  }
  words[30] = (sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - SHA256_ROUND_CONSTANTS[14] + 0x100000000n) & U32;
  expandSha256Schedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((init, idx) => (init + working[idx]) & U32);
}

function sha256Digest(data) {
  const length = 57n + BigInt(data.length);
  const tail = data.subarray(7);
  const zeroPad = Number(((55n - (length % 64n)) + 64n) % 64n);
  const padded = Buffer.alloc(tail.length + 1 + zeroPad + 8);
  tail.copy(padded, 0);
  padded[tail.length] = 0x80;
  const bitLen = length * 8n;
  for (let b = 0; b < 8; b++) {
    padded[padded.length - 8 + b] = Number((bitLen >> BigInt(56 - b * 8)) & 0xFFn);
  }
  let state = sha256Init(data.subarray(0, 7));
  const words = new Array(64).fill(0n);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const base = offset + i * 4;
      words[i] = (BigInt(padded[base]) << 24n) | (BigInt(padded[base + 1]) << 16n) | (BigInt(padded[base + 2]) << 8n) | BigInt(padded[base + 3]);
    }
    expandSha256Schedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = state.map((s, idx) => (s + working[idx]) & U32);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32BE(Number(state[i]), i * 4);
  return out;
}

function wordsLe4Even(data) {
  const padLen = (4 - (data.length % 4)) % 4;
  const padded = Buffer.alloc(data.length + padLen);
  data.copy(padded, 0);
  const out = [];
  for (let i = 0; i < padded.length; i += 4) {
    out.push(BigInt(padded.readUInt32LE(i)));
  }
  if (out.length % 2 !== 0) out.push(0n);
  return out;
}

function cs64Digest(data, digest) {
  const keyA = BigInt(digest.readUInt32LE(0)) | 1n;
  const keyB = BigInt(digest.readUInt32LE(4)) | 1n;
  const factorA = (keyA * 0x82893933n) & U32;
  const factorB = (keyB * 0x82893933n) & U32;
  const terms = [];
  const offsets = [];
  CS64_COEFFICIENTS.forEach(([coeff, off], idx) => {
    terms.push((coeff * (idx % 2 === 0 ? factorA : factorB)) & U32);
    offsets.push(off);
  });
  const prefixed = Buffer.alloc(data.length + 1);
  data.copy(prefixed, 1);
  wordsLe4Even(prefixed).forEach((word, idx) => {
    let term = (word * (idx % 2 === 0 ? keyA : keyB)) & U32;
    let off = (rol16(word) * (idx % 2 === 0 ? 0xEF0569FBn : 0xC31713DBn)) & U32;
    if (idx === 0) {
      term = (term + ((0xF2F90B1An * factorA) & U32)) & U32;
      off = (off + 0x0B1A0000n) & U32;
    }
    terms.push(term & U32);
    offsets.push(off & U32);
  });
  let swapAcc = 0n, swapLast = 0n, state = 0n, acc = 0n;
  for (let idx = 0; idx < terms.length; idx += 2) {
    const x = terms[idx], y = terms[idx + 1];
    let t = rol16((offsets[idx] + x) & U32);
    let q = (t * 0x76F50F34n) & U32;
    swapAcc = (swapAcc + ((rol16(q) * 0xC3EFEA97n + q) & U32)) & U32;
    t = rol16((offsets[idx + 1] + y) & U32);
    q = (t * 0x1881CE3Cn) & U32;
    swapLast = (rol16(q) * 0x35BD1EC9n + q) & U32;
    swapAcc = (swapAcc + swapLast) & U32;

    state = (state * keyA + x) & U32;
    state = (rol16(state) * 0xCF98B111n) & U32;
    state = (rol16(state) * 0x87085B9Fn) & U32;
    state = (rol16(state) * 0x12CEB96Dn) & U32;
    state = (rol16(state) * 0x257E1D83n) & U32;
    acc = (acc + state) & U32;
    t = (state * keyB + y) & U32;
    t = (rol16(t) * 0xA27416F5n) & U32;
    t = (rol16(t) * 0xD38396FFn) & U32;
    state = (rol16((rol16(t) * 0x7C932B89n) & U32) * 0xBFA49F69n) & U32;
    acc = (acc + state) & U32;
  }
  return [(swapLast ^ state) & U32, (swapAcc ^ acc) & U32];
}

export function generateSecMsGecV2(unixTimestampSeconds = null) {
  let ticks = unixTimestampSeconds ?? (Date.now() / 1000 + clockSkewSeconds);
  ticks += WIN_EPOCH;
  ticks -= ticks % 300;
  const winTicks = Math.round(ticks * 10_000_000);
  const raw = Buffer.from(`${winTicks}${TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const digest = sha256Digest(raw);
  const [c0, c1] = cs64Digest(raw, digest);
  const csBuf = Buffer.alloc(8);
  csBuf.writeUInt32LE(Number(c0), 0);
  csBuf.writeUInt32LE(Number(c1), 4);
  return `${csBuf.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`;
}

export function cleanTextForSpeech(input) {
  return String(input ?? '')
    .replace(/```[\s\S]*?```/g, '，代码片段已略过，')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/[^\s)]+/g, '')
    .replace(/^[#>*\-\d.]+\s+/gm, '')
    .replace(/[*_~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeXml(input) {
  let out = '';
  for (const ch of input) {
    const code = ch.codePointAt(0);
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else if (ch === "'") out += '&apos;';
    else if (code >= 0x20 || ch === '\n' || ch === '\r' || ch === '\t') out += ch;
  }
  return out;
}

function combineRate(baseRate, speedMultiplier = 1) {
  const baseNum = Number.parseInt(String(baseRate || '+0%').replace('%', ''), 10) || 0;
  const delta = Math.round((Number(speedMultiplier || 1) - 1) * 100);
  const total = Math.max(-40, Math.min(60, baseNum + delta));
  return `${total >= 0 ? '+' : ''}${total}%`;
}

function buildSsml(text, voiceShortName, rate, pitch) {
  const lang = voiceShortName.split('-').slice(0, 2).join('-') || 'zh-CN';
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'>` +
    `<voice name='${voiceShortName}'>` +
    `<prosody pitch='${pitch}' rate='${rate}' volume='+0%'>${escapeXml(text)}</prosody>` +
    `</voice></speak>`;
}

function jsUtcDateString() {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${pad(d.getUTCDate())} ${d.getUTCFullYear()} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
}

function attemptSynthesize(text, voiceShortName, rate, pitch, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ audio: null, httpStatus: 0, serverDate: null });
      return;
    }
    const connId = randomUUID().replace(/-/g, '');
    const gec = generateSecMsGecV2();
    const url = `wss://${BASE_URL}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
      `&ConnectionId=${connId}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    const muid = randomBytes(16).toString('hex').toUpperCase();
    const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR}.0.0.0`;

    const chunks = [];
    let settled = false;
    let httpStatus = 0;
    let serverDate = null;

    const ws = new WebSocket(url, {
      handshakeTimeout: 6000,
      headers: {
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent': ua,
        'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
        Cookie: `muid=${muid};`,
      },
    });

    const finish = (audio) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { ws.terminate(); } catch { /* ignore */ }
      resolve({ audio, httpStatus, serverDate });
    };

    const onAbort = () => finish(null);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(null), 9000);

    ws.on('unexpected-response', (_req, res) => {
      httpStatus = res.statusCode ?? 0;
      serverDate = res.headers?.date ?? null;
      finish(null);
    });

    ws.on('open', () => {
      if (signal?.aborted) { finish(null); return; }
      const ts = jsUtcDateString();
      const configMsg =
        `X-Timestamp:${ts}\r\n` +
        `Content-Type:application/json; charset=utf-8\r\n` +
        `Path:speech.config\r\n\r\n` +
        `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`;
      const ssml = buildSsml(text, voiceShortName, rate, pitch);
      const ssmlMsg =
        `X-RequestId:${connId}\r\n` +
        `Content-Type:application/ssml+xml\r\n` +
        `X-Timestamp:${ts}Z\r\n` +
        `Path:ssml\r\n\r\n` +
        ssml;
      ws.send(configMsg);
      ws.send(ssmlMsg);
    });

    ws.on('message', (data, isBinary) => {
      if (signal?.aborted) { finish(null); return; }
      if (!isBinary) {
        const textMsg = data.toString('utf8');
        if (textMsg.includes('Path:turn.end')) {
          try { ws.close(1000, 'done'); } catch { /* ignore */ }
          finish(chunks.length ? Buffer.concat(chunks) : null);
        }
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length > 2) {
        const headerLen = buf.readUInt16BE(0);
        const dataStart = 2 + headerLen;
        if (dataStart < buf.length) {
          const headerStr = buf.subarray(2, dataStart).toString('utf8');
          if (headerStr.includes('Path:audio')) {
            chunks.push(buf.subarray(dataStart));
          }
        }
      }
    });

    ws.on('error', () => finish(null));
    ws.on('close', () => finish(chunks.length ? Buffer.concat(chunks) : null));
  });
}

/** Resolve a preset id, neural shortName, or legacy alias to a speaker config. */
export function resolveEdgeVoiceSpeaker(voiceId = EDGE_VOICE_SPEAKERS[0].id) {
  return EDGE_VOICE_SPEAKERS.find((item) => item.id === voiceId || item.shortName === voiceId)
    ?? LEGACY_VOICE_ALIASES[voiceId]
    ?? (typeof voiceId === 'string' && /^[a-z]{2,3}-[A-Z]{2}-/.test(voiceId)
      ? { id: voiceId, shortName: voiceId, rate: '+0%', pitch: '+0Hz' }
      : EDGE_VOICE_SPEAKERS[0]);
}

export async function synthesizeEdgeMp3({ text, voiceId = EDGE_VOICE_SPEAKERS[0].id, speed = 1, signal } = {}) {
  const cleaned = cleanTextForSpeech(text).slice(0, 2400);
  if (!cleaned || signal?.aborted) return null;
  const preset = resolveEdgeVoiceSpeaker(voiceId);
  const rate = combineRate(preset.rate, speed);
  const pitch = preset.pitch;
  const first = await attemptSynthesize(cleaned, preset.shortName, rate, pitch, signal);
  if (first.audio?.length) return first.audio;
  if (first.httpStatus === 403 && first.serverDate && !signal?.aborted) {
    const parsed = Date.parse(first.serverDate);
    if (Number.isFinite(parsed)) {
      clockSkewSeconds = parsed / 1000 - Date.now() / 1000;
      const retried = await attemptSynthesize(cleaned, preset.shortName, rate, pitch, signal);
      if (retried.audio?.length) return retried.audio;
    }
  }
  if (preset.shortName !== 'zh-CN-XiaoxiaoNeural' && !signal?.aborted) {
    const fallback = await attemptSynthesize(cleaned, 'zh-CN-XiaoxiaoNeural', combineRate('+0%', speed), '+0Hz', signal);
    if (fallback.audio?.length) return fallback.audio;
  }
  return null;
}
