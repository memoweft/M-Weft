import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import { resolveViaCloudflareDoh } from './doh.mjs';

const MAX_URL_BYTES = 2048;
const MAX_NETWORK_BYTES = 32 * 1024 * 1024;
const MAX_SOCKETS = 128;
const BLOCKED_SUFFIX = /(?:^|\.)(?:localhost|local|internal|invalid|test|example)$/i;

function fault(code) { return Object.assign(new Error(code), { code }); }

function ipv4Bytes(value) {
  if (net.isIP(value) !== 4) return null;
  return value.split('.').map(Number);
}
function isFakeIp(value) {
  const bytes = ipv4Bytes(value);
  return bytes?.[0] === 198 && [18, 19].includes(bytes[1]);
}

export function isPublicAddress(value) {
  const v4 = ipv4Bytes(value);
  if (v4) {
    const [a, b, c] = v4;
    if (a === 0 || a === 10 || a === 127 || a >= 224 ||
        a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 ||
        a === 172 && b >= 16 && b <= 31 ||
        a === 192 && (b === 0 && (c === 0 || c === 2) || b === 168 || b === 88 && c === 99) ||
        a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) ||
        a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (net.isIP(value) !== 6) return false;
  const raw = value.toLowerCase();
  if (raw.includes('.')) return false; // IPv4-mapped or translated address.
  const parts = raw.split('::');
  if (parts.length > 2) return false;
  const first = parts[0].split(':').filter(Boolean);
  const last = (parts[1] ?? '').split(':').filter(Boolean);
  const middle = parts.length === 2 ? Array(8 - first.length - last.length).fill('0') : [];
  const groups = [...first, ...middle, ...last].map((part) => Number.parseInt(part, 16));
  if (groups.length !== 8 || groups.some((part) => !Number.isInteger(part) || part < 0 || part > 0xffff)) return false;
  const head = groups[0];
  if (head < 0x2000 || head > 0x3fff) return false; // Only global unicast.
  if (head === 0x2001 && (groups[1] === 0x0db8 || groups[1] === 0 || groups[1] === 0x0010)) return false;
  if (head === 0x2002) return false; // 6to4 embeds an arbitrary IPv4 destination.
  return true;
}

export function canonicalPublicUrl(input, syntheticFixture = null) {
  if (typeof input !== 'string' || Buffer.byteLength(input, 'utf8') > MAX_URL_BYTES ||
      /[\p{Cc}\p{Cf}]/u.test(input)) throw fault('BROWSER_URL_INVALID');
  let url;
  try { url = new URL(input); } catch { throw fault('BROWSER_URL_INVALID'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
      url.hostname.endsWith('.') || url.hostname.startsWith('[') || net.isIP(url.hostname)) {
    throw fault('BROWSER_URL_INVALID');
  }
  const fixture = syntheticFixture && url.hostname.endsWith(syntheticFixture.hostnameSuffix) &&
    Number(url.port) === syntheticFixture.allowedPort && url.protocol === 'http:';
  if ((!url.hostname.includes('.') || BLOCKED_SUFFIX.test(url.hostname)) && !fixture) {
    throw fault('BROWSER_TARGET_BLOCKED');
  }
  if (!fixture && ![80, 443].includes(Number(url.port || (url.protocol === 'https:' ? 443 : 80)))) {
    throw fault('BROWSER_TARGET_BLOCKED');
  }
  url.hash = '';
  return url.toString();
}

const LITERAL_LOOPBACK_URL = /^(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?(?:[/?#]|$)/i;

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

export function loopbackPortOf(input) {
  try {
    const parsed = input instanceof URL ? input : new URL(String(input));
    if (!isLoopbackHostname(parsed.hostname)) return null;
    const defaultPort = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 443 : 80;
    const port = Number(parsed.port || defaultPort);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

function resolveForbiddenPorts(source) {
  const out = new Set();
  const raw = typeof source === 'function' ? source() : source;
  if (!raw) return out;
  for (const item of raw) {
    const port = Number(item);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) out.add(port);
  }
  return out;
}

/**
 * Interactive browser URL validator. Preserves canonicalPublicUrl() strictness
 * for public targets while optionally allowing explicit local loopback origins
 * (localhost / 127.0.0.1 / [::1]) except protected M-Weft internal ports.
 */
export function canonicalBrowserUrl(input, { syntheticFixture = null, allowLoopback = false, forbiddenLoopbackPorts = null } = {}) {
  if (typeof input !== 'string' || Buffer.byteLength(input, 'utf8') > MAX_URL_BYTES ||
      /[\p{Cc}\p{Cf}]/u.test(input)) throw fault('BROWSER_URL_INVALID');
  if (allowLoopback && LITERAL_LOOPBACK_URL.test(input)) {
    let url;
    try { url = new URL(input); } catch { throw fault('BROWSER_URL_INVALID'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !isLoopbackHostname(url.hostname)) {
      throw fault('BROWSER_URL_INVALID');
    }
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw fault('BROWSER_URL_INVALID');
    const forbidden = resolveForbiddenPorts(forbiddenLoopbackPorts);
    if (forbidden.has(port)) throw fault('BROWSER_TARGET_BLOCKED');
    url.hash = '';
    return url.toString();
  }
  return canonicalPublicUrl(input, syntheticFixture);
}

export function createPinnedProxy({ resolver = (hostname) => dns.lookup(hostname, { all: true, verbatim: true }),
  dohResolver = (hostname, options) => resolveViaCloudflareDoh(hostname, options),
  connect = (options) => net.connect(options), syntheticFixture = null, signal,
  allowInteractive = false, allowLoopback = false, forbiddenLoopbackPorts = null,
  isLoopbackOriginAllowed = null, maxBytes = MAX_NETWORK_BYTES } = {}) {
  const byteLimit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_NETWORK_BYTES;
  const sockets = new Set();
  const clients = new Set();
  const requests = new Set();
  let server;
  let listenPort = null;
  let bytes = 0;
  let violation = null;
  let selectedAddress = null;
  let closed = false;
  const effectiveForbiddenPorts = () => {
    const ports = resolveForbiddenPorts(forbiddenLoopbackPorts);
    if (listenPort) ports.add(listenPort);
    return ports;
  };
  const validateUrl = (rawUrl) => allowLoopback
    ? canonicalBrowserUrl(rawUrl, { syntheticFixture, allowLoopback: true, forbiddenLoopbackPorts: effectiveForbiddenPorts })
    : canonicalPublicUrl(rawUrl, syntheticFixture);
  const observe = (length) => {
    bytes += length;
    if (bytes > byteLimit) {
      violation = 'BROWSER_NETWORK_LIMIT';
      closeSockets();
      return false;
    }
    return true;
  };
  const closeSockets = () => {
    for (const socket of sockets) socket.destroy();
    for (const request of requests) request.destroy();
  };
  const resolveTarget = async (hostname, port) => {
    if (closed || signal?.aborted) throw fault('BROWSER_CANCELLED');
    if (allowLoopback && isLoopbackHostname(hostname)) {
      if (effectiveForbiddenPorts().has(port)) throw fault('BROWSER_TARGET_BLOCKED');
      if (typeof isLoopbackOriginAllowed === 'function' && !isLoopbackOriginAllowed(hostname, port)) {
        throw fault('BROWSER_TARGET_BLOCKED');
      }
      const lower = hostname.toLowerCase();
      const selected = (lower === '[::1]' || lower === '::1')
        ? { address: '::1', family: 6 }
        : { address: '127.0.0.1', family: 4 };
      selectedAddress = selected.address;
      return selected;
    }
    const fixture = syntheticFixture && hostname.endsWith(syntheticFixture.hostnameSuffix) &&
      port === syntheticFixture.allowedPort;
    let timer;
    let records;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      records = await Promise.race([Promise.resolve().then(async () => {
        const system = await resolver(hostname);
        if (closed || signal?.aborted || controller.signal.aborted) throw fault('BROWSER_CANCELLED');
        if (!fixture && Array.isArray(system) && system.length > 0 &&
            system.every((row) => row?.family === 4 && isFakeIp(row.address))) {
          return dohResolver(hostname, { signal: controller.signal });
        }
        return system;
      }), new Promise((_, reject) => { timer = setTimeout(() => {
        controller.abort(); reject(fault('BROWSER_DNS_TIMEOUT'));
      }, 3_000); })]);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
    if (closed || signal?.aborted) throw fault('BROWSER_CANCELLED');
    if (!Array.isArray(records) || records.length < 1 || records.length > 32 ||
        records.some((row) => !row || ![4, 6].includes(row.family) ||
          typeof row.address !== 'string' ||
          !(isPublicAddress(row.address) || fixture && row.address === '127.0.0.1' && row.family === 4))) {
      throw fault('BROWSER_TARGET_BLOCKED');
    }
    const selected = records.find((row) => row.family === 4) ?? records[0];
    selectedAddress = selected.address;
    return selected;
  };
  const blocked = (response, code = 'BROWSER_TARGET_BLOCKED') => {
    violation ??= code;
    if (!response.headersSent) response.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
    response.end('Blocked');
  };
  const allowedMethods = allowInteractive
    ? ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
    : ['GET', 'HEAD'];
  const handleHttp = async (incoming, outgoing) => {
    try {
      if (closed || sockets.size + requests.size >= MAX_SOCKETS || !allowedMethods.includes(incoming.method)) {
        return blocked(outgoing, 'BROWSER_NETWORK_LIMIT');
      }
      const target = new URL(validateUrl(incoming.url));
      if (target.protocol !== 'http:') return blocked(outgoing);
      const port = Number(target.port || 80);
      const loopbackTarget = allowLoopback && isLoopbackHostname(target.hostname);
      const resolved = await resolveTarget(target.hostname, port);
      const headers = { ...incoming.headers, host: target.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const upstream = http.request({ host: resolved.address, family: resolved.family,
        port, method: incoming.method, path: `${target.pathname}${target.search}`, headers,
        agent: false, timeout: loopbackTarget ? 30_000 : 10_000 },
      (response) => {
        if (loopbackTarget) upstream.setTimeout(0);
        if (Number(response.headers['content-length']) > byteLimit - bytes) {
          upstream.destroy(); return blocked(outgoing, 'BROWSER_NETWORK_LIMIT');
        }
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        if (loopbackTarget && typeof outgoing.flushHeaders === 'function') outgoing.flushHeaders();
        response.on('data', (chunk) => { if (observe(chunk.length)) outgoing.write(chunk); });
        response.on('end', () => outgoing.end());
      });
      requests.add(upstream);
      upstream.on('close', () => requests.delete(upstream));
      upstream.on('error', () => {
        if (!outgoing.writableEnded) {
          if (loopbackTarget) {
            if (!outgoing.headersSent) outgoing.writeHead(502, { 'content-type': 'text/plain', connection: 'close' });
            outgoing.end('Bad Gateway');
          } else {
            blocked(outgoing, 'BROWSER_NETWORK_ERROR');
          }
        }
      });
      outgoing.on('close', () => upstream.destroy());
      if (allowInteractive && !['GET', 'HEAD'].includes(incoming.method)) {
        incoming.on('data', (chunk) => { if (!observe(chunk.length)) upstream.destroy(); });
        incoming.pipe(upstream);
      } else {
        upstream.end();
      }
    } catch (error) {
      blocked(outgoing, error?.code ?? 'BROWSER_NETWORK_ERROR'); }
  };
  const handleConnect = async (request, client, head) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    try {
      if (closed || sockets.size > MAX_SOCKETS) throw fault('BROWSER_NETWORK_LIMIT');
      const target = new URL(`https://${request.url}`);
      validateUrl(target.toString());
      const port = Number(target.port || 443);
      const loopbackTarget = allowLoopback && isLoopbackHostname(target.hostname);
      const resolved = await resolveTarget(target.hostname, port);
      const upstream = connect({ host: resolved.address, family: resolved.family, port });
      sockets.add(upstream);
      upstream.once('close', () => sockets.delete(upstream));
      upstream.setTimeout(10_000, () => upstream.destroy());
      upstream.once('connect', () => {
        if (closed || signal?.aborted) { upstream.destroy(); client.destroy(); return; }
        if (loopbackTarget) upstream.setTimeout(0);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) { if (observe(head.length)) upstream.write(head); }
        client.on('data', (chunk) => { if (!observe(chunk.length)) client.destroy(); });
        upstream.on('data', (chunk) => { if (!observe(chunk.length)) upstream.destroy(); });
        client.pipe(upstream); upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    } catch (error) {
      violation ??= error?.code ?? 'BROWSER_NETWORK_ERROR';
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
  };
  const handleUpgrade = async (request, client, head) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    try {
      if (!allowLoopback || !allowInteractive || closed || sockets.size > MAX_SOCKETS) {
        throw fault('BROWSER_TARGET_BLOCKED');
      }
      const rawUrl = /^https?:\/\//i.test(String(request.url || ''))
        ? request.url
        : `http://${request.headers.host || ''}${request.url || '/'}`;
      const target = new URL(validateUrl(rawUrl));
      if (!isLoopbackHostname(target.hostname)) throw fault('BROWSER_TARGET_BLOCKED');
      const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
      const resolved = await resolveTarget(target.hostname, port);
      const upstream = connect({ host: resolved.address, family: resolved.family, port });
      sockets.add(upstream);
      upstream.once('close', () => sockets.delete(upstream));
      upstream.setTimeout(10_000, () => upstream.destroy());
      upstream.once('connect', () => {
        if (closed || signal?.aborted) { upstream.destroy(); client.destroy(); return; }
        upstream.setTimeout(0);
        const headerLines = [`${request.method || 'GET'} ${target.pathname}${target.search} HTTP/${request.httpVersion || '1.1'}`];
        for (const [k, v] of Object.entries(request.headers)) {
          if (k === 'proxy-authorization' || k === 'proxy-connection') continue;
          if (Array.isArray(v)) {
            for (const item of v) headerLines.push(`${k}: ${item}`);
          } else if (v !== undefined) {
            headerLines.push(`${k}: ${v}`);
          }
        }
        upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
        if (head?.length && observe(head.length)) upstream.write(head);
        client.on('data', (chunk) => { if (!observe(chunk.length)) client.destroy(); });
        upstream.on('data', (chunk) => { if (!observe(chunk.length)) upstream.destroy(); });
        client.pipe(upstream); upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    } catch (error) {
      violation ??= error?.code ?? 'BROWSER_TARGET_BLOCKED';
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
  };
  return {
    async start() {
      if (server) throw fault('BROWSER_UNAVAILABLE');
      server = http.createServer((request, response) => { void handleHttp(request, response); });
      server.on('connect', (request, client, head) => { void handleConnect(request, client, head); });
      server.on('upgrade', (request, client, head) => { void handleUpgrade(request, client, head); });
      server.on('connection', (client) => {
        if (closed || clients.size >= MAX_SOCKETS) {
          violation ??= 'BROWSER_NETWORK_LIMIT';
          client.destroy();
          return;
        }
        clients.add(client);
        client.once('close', () => clients.delete(client));
      });
      server.on('clientError', (_error, socket) => socket.destroy());
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      listenPort = server.address().port;
      return { port: listenPort };
    },
    get violation() { return violation; },
    get selectedAddress() { return selectedAddress; },
    get bytes() { return bytes; },
    // An embedded tab outlives a document. Each main-frame navigation gets the
    // same bounded network budget as a fresh reader document.
    resetDocument() { bytes = 0; violation = null; },
    async close() {
      closed = true;
      closeSockets();
      for (const client of clients) client.destroy();
      server?.closeAllConnections?.();
      if (server) await new Promise((resolve) => server.close(resolve));
    },
  };
}
