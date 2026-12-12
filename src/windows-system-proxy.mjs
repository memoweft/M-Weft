/**
 * Resolve Windows system HTTP(S) proxy settings (`Internet Settings`) into
 * standard `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` env vars for child
 * runtimes when no explicit proxy env var is already configured.
 *
 * Loopback addresses are always bypassed so local DSH/IPC/self-hosted services
 * never loop through a desktop proxy.
 */
import { execFileSync } from 'node:child_process'

const PROXY_ENV_KEYS = [
  'http_proxy', 'HTTP_PROXY',
  'https_proxy', 'HTTPS_PROXY',
  'all_proxy', 'ALL_PROXY',
]

const ALWAYS_NO_PROXY = ['localhost', '127.0.0.1', '::1', '[::1]', '.local']

function normalizeProxyUrl(raw) {
  const value = String(raw ?? '').trim()
  if (!value || /[\r\n\0\s]/.test(value)) return null
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`
  let parsed
  try { parsed = new URL(candidate) } catch { return null }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null
  if (!parsed.hostname || parsed.username || parsed.password) return null
  return parsed.origin
}

/** Parse Windows `ProxyServer` value (either `host:port` or `http=...;https=...`). */
export function parseWindowsProxyServer(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return {}
  if (!text.includes('=')) {
    const url = normalizeProxyUrl(text)
    return url ? { httpProxy: url, httpsProxy: url } : {}
  }
  const result = {}
  for (const part of text.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const scheme = part.slice(0, eq).trim().toLowerCase()
    const target = part.slice(eq + 1).trim()
    if (scheme !== 'http' && scheme !== 'https') continue
    const url = normalizeProxyUrl(target)
    if (!url) continue
    if (scheme === 'http') result.httpProxy = url
    if (scheme === 'https') result.httpsProxy = url
  }
  return result
}

/** Convert Windows `ProxyOverride` rules into a `NO_PROXY` list compatible with dsh-http-proxy. */
export function parseWindowsProxyOverride(raw) {
  const entries = []
  const seen = new Set()
  const add = (value) => {
    const clean = value.trim().toLowerCase()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    entries.push(clean)
  }
  for (const token of String(raw ?? '').split(/[;,\s]+/)) {
    const trimmed = token.trim()
    if (!trimmed) continue
    if (trimmed.toLowerCase() === '<local>') {
      for (const item of ALWAYS_NO_PROXY) add(item)
      continue
    }
    // Strip leading wildcard syntax (*example.com / *.example.com -> example.com)
    // and skip IPv4 wildcard prefixes like 127.* / 192.168.* that suffix matchers cannot parse.
    if (/^\d+(?:\.\d+)*\.\*$/.test(trimmed)) continue
    const cleaned = trimmed.replace(/^\*+\.?/, '').replace(/\.$/, '')
    if (!cleaned || cleaned.includes('*')) continue
    add(cleaned)
  }
  for (const item of ALWAYS_NO_PROXY) add(item)
  return entries.join(',')
}

/** Parse output of `reg query "HKCU\...\Internet Settings"`. */
export function parseWindowsProxyRegistryOutput(stdout) {
  let enabled = false
  let server = ''
  let override = ''
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(line)
    if (enableMatch) {
      enabled = Number.parseInt(enableMatch[1], enableMatch[1].toLowerCase().startsWith('0x') ? 16 : 10) === 1
      continue
    }
    const serverMatch = /^\s*ProxyServer\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i.exec(line)
    if (serverMatch) {
      server = serverMatch[1].trim()
      continue
    }
    const overrideMatch = /^\s*ProxyOverride\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i.exec(line)
    if (overrideMatch) {
      override = overrideMatch[1].trim()
    }
  }
  if (!enabled) return {}
  const parsed = parseWindowsProxyServer(server)
  if (!parsed.httpProxy && !parsed.httpsProxy) return {}
  return {
    ...parsed,
    noProxy: parseWindowsProxyOverride(override),
  }
}

export function hasExplicitProxyEnv(env) {
  return PROXY_ENV_KEYS.some(key => typeof env?.[key] === 'string' && env[key].trim() !== '')
}

/**
 * Resolve Windows system proxy env overlay for a child process.
 * Returns `{}` when not on Windows, disabled, explicit proxy env already exists,
 * or Windows System Proxy is turned off.
 */
export function resolveWindowsSystemProxyEnv(baseEnv = process.env, {
  platform = process.platform,
  queryRegistry = () => execFileSync(
    'reg.exe',
    ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
    { encoding: 'utf8', timeout: 1500, windowsHide: true },
  ),
} = {}) {
  if (platform !== 'win32') return {}
  if (baseEnv?.WEFTMATE_DISABLE_SYSTEM_PROXY === '1') return {}
  if (hasExplicitProxyEnv(baseEnv)) return {}
  let stdout
  try { stdout = queryRegistry() } catch { return {} }
  const resolved = parseWindowsProxyRegistryOutput(stdout)
  if (!resolved.httpProxy && !resolved.httpsProxy) return {}
  const overlay = {}
  if (resolved.httpProxy) {
    overlay.HTTP_PROXY = resolved.httpProxy
    overlay.http_proxy = resolved.httpProxy
  }
  if (resolved.httpsProxy) {
    overlay.HTTPS_PROXY = resolved.httpsProxy
    overlay.https_proxy = resolved.httpsProxy
  }
  const existingNoProxy = (baseEnv?.no_proxy ?? baseEnv?.NO_PROXY ?? '').trim()
  const mergedNoProxy = parseWindowsProxyOverride(
    existingNoProxy ? `${existingNoProxy},${resolved.noProxy ?? ''}` : (resolved.noProxy ?? ''),
  )
  overlay.NO_PROXY = mergedNoProxy
  overlay.no_proxy = mergedNoProxy
  return overlay
}
