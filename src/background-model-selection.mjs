import { createHash } from 'node:crypto';

const KNOWN_CLOUD_HOSTS = new Set([
  'api.openai.com', 'api.anthropic.com', 'api.deepseek.com', 'api.xiaomimimo.com',
  'generativelanguage.googleapis.com', 'openrouter.ai', 'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com', 'api.siliconflow.cn', 'api.siliconflow.com',
  'ark.cn-beijing.volces.com', 'api.moonshot.cn', 'api.moonshot.ai',
  'open.bigmodel.cn', 'api.zhipuai.cn', 'api.groq.com', 'api.mistral.ai',
  'api.together.xyz', 'api.fireworks.ai', 'api.x.ai', 'api.minimax.chat',
  'api.minimaxi.com', 'api.baichuan-ai.com', 'api.stepfun.com', 'api.01.ai',
  'api.cohere.com', 'api.cohere.ai', 'api.perplexity.ai', 'api.cerebras.ai',
  'api.sambanova.ai', 'api.novita.ai', 'api.hyperbolic.xyz', 'api.lepton.ai',
  'api.replicate.com', 'inference.huggingface.co', 'router.huggingface.co',
  'api.cloudflare.com', 'gateway.ai.cloudflare.com',
  'models.inference.ai.azure.com', 'models.github.ai',
]);
const KNOWN_CLOUD_SUFFIXES = [
  '.openai.azure.com', '.services.ai.azure.com', '.amazonaws.com', '.googleapis.com',
  '.invalid', '.example', '.test',
];

export function isLoopbackHost(hostname) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(String(hostname ?? '').toLowerCase());
}

export function isKnownCloudModelHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (KNOWN_CLOUD_HOSTS.has(host)) return true;
  return KNOWN_CLOUD_SUFFIXES.some(suffix => host.endsWith(suffix));
}

export function isSelfHostedModelUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    return !isKnownCloudModelHost(url.hostname);
  } catch { return false; }
}

export function selfHostedEndpointOrigin(baseUrl) {
  if (!isSelfHostedModelUrl(baseUrl)) return null;
  try { return new URL(baseUrl).origin; } catch { return null; }
}

export function selfHostedEndpointId(baseUrl) {
  const origin = selfHostedEndpointOrigin(baseUrl);
  return origin ? createHash('sha256').update(origin).digest('hex').slice(0, 16) : null;
}

export function sameSelfHostedEndpoint(urlA, urlB) {
  const originA = selfHostedEndpointOrigin(urlA);
  return Boolean(originA && originA === selfHostedEndpointOrigin(urlB));
}

const NON_SWITCHER_TTL_MS = 5 * 60_000;
const nonSwitcherOrigins = new Map();
export function isNonSwitcherOrigin(origin, now = Date.now()) {
  const until = nonSwitcherOrigins.get(origin);
  if (until === undefined) return false;
  if (now >= until) { nonSwitcherOrigins.delete(origin); return false; }
  return true;
}
export function noteNonSwitcherOrigin(origin, now = Date.now()) {
  if (origin) nonSwitcherOrigins.set(origin, now + NON_SWITCHER_TTL_MS);
}
export function clearNonSwitcherOrigin(origin) {
  if (origin) nonSwitcherOrigins.delete(origin);
}

/** Account-local selection, with no fallback to a host startup credential. */
export function currentChatProfile(account, selectable) {
  if (account.lastChatModelProfileId && selectable(account.lastChatModelProfileId)) return account.lastChatModelProfileId;
  const recent = Object.values(account.commands ?? {}).filter(row => row.kind === 'session.message' &&
    ['dispatching', 'accepted_by_dsh', 'accepted_by_host', 'observed'].includes(row.state))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  for (const row of recent) {
    const id = account.sessions?.[row.sessionId]?.modelProfileId;
    if (id && selectable(id)) return id;
  }
  return account.defaultModelProfileId && selectable(account.defaultModelProfileId) ? account.defaultModelProfileId : null;
}

export function selectBackgroundProfile({ explicit, bound, current, profiles, allowed }) {
  const findAllowed = id => id ? profiles.find(row => row.id === id && allowed(row.id)) ?? null : null;
  const explicitProfile = findAllowed(explicit);
  const activeProfile = findAllowed(current) ?? findAllowed(bound);
  // Two different models on the same self-hosted server typically share one GPU
  // (e.g. a local or reverse-proxied ModelSwitcher). Reusing the already-loaded
  // active chat model prevents 50s+ VRAM swap loops between chat and memory/title.
  if (explicitProfile && activeProfile && explicitProfile.id !== activeProfile.id &&
      explicitProfile.model !== activeProfile.model &&
      sameSelfHostedEndpoint(explicitProfile.baseUrl, activeProfile.baseUrl)) {
    return activeProfile;
  }
  return explicitProfile ?? activeProfile;
}

/** Record decisions per owner, rather than every session/health poll. */
export function createBackgroundRouteRecorder(write, { clock = Date.now, intervalMs = 3_600_000 } = {}) {
  const routes = new Map();
  function flush() {
    const now = clock();
    for (const row of routes.values()) {
      if (row.count) write('background.route', { ...row.data, phase: 'summary', ahead: row.count });
      row.count = 0; row.at = now;
    }
  }
  const timer = setInterval(flush, intervalMs); timer.unref();
  return { record(ownerId, data) {
    const signature = JSON.stringify([data.profileId ?? null, data.configured]);
    const previous = routes.get(ownerId), now = clock();
    if (!previous || previous.signature !== signature) {
      write('background.route', { ...data, phase: 'changed' });
      routes.set(ownerId, { signature, data, count: 0, at: now });
    } else {
      previous.count++;
      if (now - previous.at >= intervalMs) { flush(); previous.at = now; }
    }
  }, flush, close() { clearInterval(timer); } };
}

export async function backgroundModelReady(profile, { credentialFor, fetchImpl = fetch, onUnavailable = null }) {
  if (!isSelfHostedModelUrl(profile?.baseUrl)) return true;
  const base = new URL(profile.baseUrl);
  const loopback = isLoopbackHost(base.hostname);
  if (!loopback && isNonSwitcherOrigin(base.origin)) return true;
  const key = credentialFor?.(profile);
  const headers = key ? { authorization: `Bearer ${key}` } : {};
  const root = profile.baseUrl.replace(/\/?v1\/?$/, '');
  let props;
  try {
    const response = await fetchImpl(`${root}/props`, { headers, signal: AbortSignal.timeout(2000), redirect: 'error' });
    if (response.ok) props = await response.json();
  } catch { /* A configured ModelSwitcher can report status without props during loading. */ }
  let status;
  try {
    const response = await fetchImpl(`${root}/switch/status`, { headers, signal: AbortSignal.timeout(2000), redirect: 'error' });
    if (response.ok) status = await response.json();
  } catch { /* Non-switching services have no status endpoint. */ }
  if (!loopback && !props && !status) {
    noteNonSwitcherOrigin(base.origin);
    return true;
  }
  if (props || status) clearNonSwitcherOrigin(base.origin);
  if (onUnavailable && status?.switching !== true &&
      (!props || status && (status.current_model ?? status.currentModelId ?? status.current_model_id) !== profile.model)) {
    try {
      const response = await fetchImpl(`${profile.baseUrl.replace(/\/$/, '')}/models`, { headers, signal: AbortSignal.timeout(2000), redirect: 'error' });
      if (response.ok) {
        const catalog = await response.json();
        if (Array.isArray(catalog.data) && !catalog.data.some(row => row.id === profile.model)) {
          await onUnavailable({ unavailable: true }); return false;
        }
      } else if (response.status >= 500) await onUnavailable({ failed: true });
    } catch { await onUnavailable({ failed: true }); }
  }
  if (status) return status.switching !== true && (status.current_model ?? status.currentModelId ?? status.current_model_id) === profile.model;
  if (props?.total_slots > 1) return true;
  // A single-slot service with no observable model cannot safely load a background model.
  return props?.total_slots !== 1;
}

/** Read external occupancy for speculation only; memory retains its waiting policy.
 * A status read observes idleness but cannot reserve an independently owned proxy.
 */
export async function suggestionModelReady(profile, { credentialFor, fetchImpl = fetch, signal } = {}) {
  try {
    signal?.throwIfAborted();
    if (!isSelfHostedModelUrl(profile?.baseUrl)) return true;
    const base = new URL(profile.baseUrl);
    const loopback = isLoopbackHost(base.hostname);
    if (!loopback && isNonSwitcherOrigin(base.origin)) return true;
    const root = profile.baseUrl.replace(/\/?v1\/?$/, '');
    const key = credentialFor?.(profile);
    const headers = key ? { authorization: `Bearer ${key}` } : {};
    const request = path => {
      const timeout = AbortSignal.timeout(2000);
      return fetchImpl(`${root}${path}`, { headers, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    };
    const propsResponse = await request('/props');
    if (!propsResponse.ok) {
      if (!loopback && [404, 405, 501].includes(propsResponse.status)) {
        const probe = await request('/switch/status').catch(() => null);
        if (!probe || [404, 405, 501].includes(probe.status)) {
          noteNonSwitcherOrigin(base.origin);
          return true;
        }
      }
      return false;
    }
    const propsContentType = propsResponse.headers?.get?.('content-type') ?? '';
    let props = null;
    if (!/^text\/html\b/i.test(propsContentType)) {
      try { props = await propsResponse.json(); } catch { props = null; }
    }
    signal?.throwIfAborted();
    if (!Number.isInteger(props?.total_slots) || props.total_slots < 1) {
      if (!loopback) { noteNonSwitcherOrigin(base.origin); return true; }
      if (/^text\/html\b/i.test(propsContentType)) {
        const probe = await request('/switch/status').catch(() => null);
        const probeCt = probe?.headers?.get?.('content-type') ?? '';
        if (!probe || [404, 405, 501].includes(probe.status) || /^text\/html\b/i.test(probeCt)) {
          return true;
        }
      }
      return false;
    }
    clearNonSwitcherOrigin(base.origin);
    const statusResponse = await request('/switch/status');
    if (statusResponse.status === 503) return false;
    if (statusResponse.ok) {
      const status = await statusResponse.json();
      signal?.throwIfAborted();
      if (status?.switching !== false ||
          (status.current_model ?? status.currentModelId ?? status.current_model_id) !== profile.model) return false;
      if (props.total_slots > 1) return true;
      const counters = [status.activeLeases, status.queuedLeases, status.maintenanceQueued];
      if (counters.some(value => value !== undefined && (!Number.isInteger(value) || value < 0))) return false;
      if (counters.some(value => Number.isInteger(value) && value > 0)) return false;
      if (counters.every(value => Number.isInteger(value) && value >= 0)) return counters.every(value => value === 0);
    } else if (![404, 405, 501].includes(statusResponse.status)) return false;
    if (props.total_slots > 1) return true;
    const slotsResponse = await request('/slots?fail_on_no_slot=1');
    if (!slotsResponse.ok) return false;
    const slots = await slotsResponse.json();
    signal?.throwIfAborted();
    return Array.isArray(slots) && slots.length === 1 && slots[0]?.is_processing === false;
  } catch { return false; }
}
