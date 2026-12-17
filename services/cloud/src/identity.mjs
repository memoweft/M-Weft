import { cloudPush } from './push.mjs';
import { Provider, interactionPolicy, errors } from 'oidc-provider';
import { calculateJwkThumbprint, createLocalJWKSet, jwtVerify } from 'jose';
import {createPasswordVault} from './password-vault.mjs';
import {createReplicas} from './replicas.mjs';
import { createHosts } from './hosts.mjs';
import { computerNames } from './multi-host.mjs';
import { createRelay } from './relay.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { sqliteAdapter } from './oidc-adapter.mjs';
import { Accounts } from './accounts.mjs';
import { loadKeys } from './keys.mjs';
import { CloudError, FailureLimiter, digest, equalDigest, transaction } from './security.mjs';
import { createFeedback } from './feedback.mjs';
import { deviceProof } from './device-proof.mjs';
import { appAuthorization, widenAppResumeCookies } from './app-authorization.mjs';
import { accountLifecycle } from './account-lifecycle.mjs';
import { createCloudBackups, BACKUP_LIMITS } from './cloud-backups.mjs';
import { createCloudProfiles } from './profiles.mjs';

export const CLOUD_PATH = '/personal/v1/cloud';
const OIDC_PATH = `${CLOUD_PATH}/oidc`;
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const formCss = 'body{font-family:system-ui,sans-serif;color:#202020;background:#f5f4f2;margin:0;padding:24px}main{max-width:380px;margin:8vh auto;background:white;padding:32px;border-radius:16px}h1{font-size:24px}p{color:#666;line-height:1.6}label{display:block;margin:16px 0}input{box-sizing:border-box;width:100%;padding:12px;border:1px solid #ddd;border-radius:8px;margin-top:8px;font:inherit}button{width:100%;padding:12px;border:0;border-radius:8px;background:#282828;color:white;font:inherit;cursor:pointer}';
const html = (body) =>
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>M-Weft 云账号</title><style>${formCss}</style><body><main><h1>M-Weft 云账号</h1>${body}</main></body></html>`;
function reply(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}
function formReply(res, body, redirectUri) {
  const callback = redirectUri ? new URL(redirectUri) : null;
  const target = callback ? callback.origin === 'null' ? callback.protocol : callback.origin : '';
  res.setHeader('content-security-policy', `default-src 'none'; style-src 'sha256-${createHash('sha256').update(formCss).digest('base64')}'; form-action 'self' ${target}; frame-ancestors 'none'; base-uri 'none'`);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html(body));
}
const field = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
function confirmationForm(uid, csrfToken, challengeId) {
  return `<p>请查看邮箱并输入新设备确认验证码。此确认仅授权云账号。</p><form method="post" action="${CLOUD_PATH}/auth/device/confirm">${field('interactionUid', uid)}${field('csrfToken', csrfToken)}${field('challengeId', challengeId)}<label>验证码 <input name="code" inputmode="numeric" required></label><button>确认登录</button></form>`;
}
async function bodyOf(req, maxBytes = 16384) {
  const type = req.headers['content-type']?.split(';')[0];
  if (!['application/json', 'application/x-www-form-urlencoded'].includes(type))
    throw new CloudError(415, 'UNSUPPORTED_MEDIA_TYPE');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new CloudError(413, 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  try {
    const text = Buffer.concat(chunks).toString('utf8');
    const body =
      type === 'application/json'
        ? JSON.parse(text)
        : Object.fromEntries(new URLSearchParams(text));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new CloudError(400, 'INVALID_REQUEST');
  }
}

export async function createIdentity({ database, config, mailer, logger, now = Date.now, relayDns = null, feedbackFetch }) {
  const keys = await loadKeys(config.dataDir);
  const accounts = new Accounts(database, mailer, keys.cookieSecret, { now, logger });
  const policy = interactionPolicy.base();
  // A browser SSO cookie cannot stand in for checking the current device.
  policy
    .get('login')
    .checks.add(
      new interactionPolicy.Check(
        'cloud_device_login',
        'Device login required',
        (ctx) => !ctx.oidc.result?.login,
      ),
    );
  const provider = new Provider(config.issuer, {
    adapter: sqliteAdapter(database, now),
    jwks: keys.privateJwks,
    clients: config.clients.map((client) => ({
      ...client,
      application_type: client.application_type || 'native',
      token_endpoint_auth_method: 'none',
      response_types: ['code'],
      grant_types: ['authorization_code', 'refresh_token'],
      id_token_signed_response_alg: 'RS256',
      subject_type: 'public',
    })),
    subjectTypes: ['public'],
    responseTypes: ['code'],
    scopes: ['openid', 'offline_access', 'cloud:account', 'host:session'],
    claims: { openid: ['sub'] },
    enabledJWA: { idTokenSigningAlgValues: ['RS256'], userinfoSigningAlgValues: ['RS256'] },
    cookies: {
      keys: [keys.cookieSecret],
      names: {
        session: 'wm_cloud_session',
        interaction: 'wm_cloud_interaction',
        resume: 'wm_cloud_resume',
      },
      long: {
        httpOnly: true,
        sameSite: config.issuer.startsWith('https:') ? 'none' : 'lax',
        secure: config.issuer.startsWith('https:'),
        path: CLOUD_PATH,
      },
      short: {
        httpOnly: true,
        sameSite: config.issuer.startsWith('https:') ? 'none' : 'lax',
        secure: config.issuer.startsWith('https:'),
        path: CLOUD_PATH,
      },
    },
    pkce: { required: () => true },
    extraParams: ['wm_device_id', 'wm_public_jwk', 'wm_app'],
    interactions: {
      policy,
      url: (_ctx, interaction) => `${CLOUD_PATH}/interactions/${interaction.uid}`,
    },
    features: {
      devInteractions: { enabled: false },
      userinfo: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      revocation: { enabled: true },
      dPoP: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => config.audience,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, resource) => {
          const hostId = resource.startsWith(`${config.audience}/hosts/`) ? resource.slice(`${config.audience}/hosts/`.length) : null;
          if (resource !== config.audience && (!hostId || !database.prepare('SELECT 1 FROM cloud_hosts WHERE host_id=?').get(hostId)))
            throw new errors.InvalidTarget();
          return {
            scope: hostId ? 'host:session' : 'cloud:account',
            audience: resource,
            accessTokenTTL: 300,
            accessTokenFormat: 'jwt',
            jwt: { sign: { alg: 'RS256', kid: keys.privateJwks.keys[0].kid } },
          };
        },
      },
    },
    ttl: {
      AccessToken: 300,
      IdToken: 300,
      AuthorizationCode: 60,
      RefreshToken: (_ctx, token) => Math.max(1, 2592000 - token.totalLifetime()),
      Grant: 2592000,
      Session: 2592000,
      Interaction: 600,
    },
    rotateRefreshToken: true,
    clientBasedCORS: (ctx, origin, client) => origin === new URL(config.issuer).origin ||
      (client ? client.redirectUris : config.clients.flatMap(c => c.redirect_uris))
        .some(uri => new URL(uri).origin !== 'null' && new URL(uri).origin === origin),
    findAccount: (_ctx, id, token) => {
      const account = accounts.get(id);
      if (!account?.active) return undefined;
      if (token?.grantId) {
        const binding = database
          .prepare('SELECT * FROM grant_bindings WHERE grant_id=?')
          .get(token.grantId);
        if (!binding || binding.auth_epoch !== account.auth_epoch) return undefined;
      }
      return { accountId: id, claims: () => ({ sub: id }) };
    },
    extraTokenClaims: async (_ctx, token) => {
      const binding = database
        .prepare('SELECT * FROM grant_bindings WHERE grant_id=?')
        .get(token.grantId);
      const account = binding ? accounts.get(binding.account_id) : undefined;
      if (!binding || !account?.active || account.auth_epoch !== binding.auth_epoch)
        throw new errors.InvalidGrant('grant revoked');
      const device = database.prepare('SELECT public_jwk,confirmed_at FROM cloud_devices WHERE account_id=? AND fingerprint=?')
        .get(account.id, binding.fingerprint);
      // cloud_devices contains only keys admitted by a mailbox confirmation.
      // Check the live row for every audience, including refreshed host tokens.
      if (!device || !Number.isSafeInteger(device.confirmed_at)) throw new errors.InvalidGrant('device not verified');
      const hostId = token.resourceServer?.audience?.startsWith(`${config.audience}/hosts/`)
        ? token.resourceServer.audience.slice(`${config.audience}/hosts/`.length) : null;
      if (hostId || binding.app_login || token.jkt) {
        if (hostId && !database.prepare('SELECT 1 FROM host_memberships WHERE host_id=? AND account_id=?').get(hostId, account.id) ||
            !device?.public_jwk || !token.jkt || token.jkt !== await calculateJwkThumbprint(JSON.parse(device.public_jwk)))
          throw new errors.InvalidGrant('host or device not authorized');
      }
      database.prepare('UPDATE cloud_devices SET last_seen=? WHERE account_id=? AND fingerprint=?')
        .run(now(), account.id, binding.fingerprint);
      return {
        device_id: binding.device_id,
        device_fingerprint: binding.fingerprint,
        device_verified: true,
        auth_epoch: binding.auth_epoch,
        ...(hostId ? { host_id: hostId } : {}),
      };
    },
    renderError: (ctx) => {
      ctx.type = 'application/json';
      ctx.body = { error: 'invalid_request' };
    },
  });
  provider.proxy = config.trustProxy;
  provider.on('server_error', () => logger?.error('oidc.error', { code: 'OIDC_SERVER_ERROR' }));
  // Koa's default error handler prints error stacks; replace it with metadata only.
  provider.on('error', () => {});
  const callback = provider.callback();
  const jwks = createLocalJWKSet(keys.publicJwks);

  function source(req) {
    const remote = req.socket.remoteAddress ?? 'unknown';
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote);
    if (config.trustProxy && loopback) {
      const forwarded = req.headers['x-forwarded-for'];
      if (typeof forwarded === 'string' && isIP(forwarded.trim())) return forwarded.trim();
    }
    return remote;
  }
  async function authenticate(req, requireDevice = false) {
    if (
      typeof req.headers.authorization !== 'string' ||
      !/^(Bearer|DPoP) [A-Za-z0-9_.-]+$/.test(req.headers.authorization)
    )
      throw new CloudError(401, 'UNAUTHORIZED');
    let payload;
    try {
      ({ payload } = await jwtVerify(req.headers.authorization.split(' ')[1], jwks, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ['RS256'],
        typ: 'at+jwt',
      }));
    } catch {
      throw new CloudError(401, 'UNAUTHORIZED');
    }
    const account = accounts.get(payload.sub);
    if (
      !account?.active ||
      account.auth_epoch !== payload.auth_epoch ||
      !payload.scope?.split(' ').includes('cloud:account') ||
      !database
        .prepare('SELECT 1 FROM cloud_devices WHERE account_id=? AND fingerprint=?')
        .get(account.id, payload.device_fingerprint)
    )
      throw new CloudError(401, 'UNAUTHORIZED');
    if (requireDevice) await deviceProof(req, req.headers.authorization.split(' ')[1], payload, { database, config, now });
    req.cloudToken = payload;
    database.prepare('UPDATE cloud_devices SET last_seen=? WHERE account_id=? AND fingerprint=?')
      .run(now(), account.id, payload.device_fingerprint);
    return account;
  }
  async function details(req, res, uid) {
    let interaction;
    try {
      interaction = await provider.interactionDetails(req, res);
    } catch {
      throw new CloudError(400, 'INTERACTION_INVALID');
    }
    if (interaction.uid !== uid) throw new CloudError(400, 'INTERACTION_INVALID');
    return interaction;
  }
  async function checkedInteraction(req, res, body) {
    const interaction = await details(req, res, body.interactionUid);
    const form = database
      .prepare('SELECT * FROM interaction_forms WHERE uid=?')
      .get(interaction.uid);
    if (
      !form ||
      form.expires_at <= now() ||
      typeof body.csrfToken !== 'string' ||
      !equalDigest(form.csrf_hash, digest(keys.cookieSecret, body.csrfToken))
    )
      throw new CloudError(403, 'CSRF_INVALID');
    return interaction;
  }
  async function complete(req, res, body, interaction, result) {
    const { account, device } = result;
    if (accounts.get(account.id)?.auth_epoch !== account.auth_epoch || !database.prepare('SELECT 1 FROM cloud_devices WHERE account_id=? AND fingerprint=?').get(account.id, device.fingerprint))
      throw new CloudError(401, 'UNAUTHORIZED');
    const grant = new provider.Grant({
      accountId: account.id,
      clientId: interaction.params.client_id,
    });
    grant.addOIDCScope(interaction.params.scope);
    const resources = interaction.params.resource ? [interaction.params.resource].flat() : [config.audience];
    for (const resource of resources) {
      if (resource === config.audience) grant.addResourceScope(resource, 'cloud:account');
      else {
        const hostId = resource.slice(`${config.audience}/hosts/`.length);
        if (!resource.startsWith(`${config.audience}/hosts/`) ||
            !database.prepare('SELECT 1 FROM host_memberships WHERE host_id=? AND account_id=?').get(hostId, account.id))
          throw new CloudError(403, 'FORBIDDEN');
        grant.addResourceScope(resource, 'host:session');
      }
    }
    const grantId = await grant.save();
    if (accounts.get(account.id)?.auth_epoch !== account.auth_epoch || !database.prepare('SELECT 1 FROM cloud_devices WHERE account_id=? AND fingerprint=?').get(account.id, device.fingerprint)) {
      await grant.destroy();
      throw new CloudError(401, 'UNAUTHORIZED');
    }
    database
      .prepare('INSERT INTO grant_bindings(grant_id,account_id,fingerprint,device_id,auth_epoch,app_login) VALUES(?,?,?,?,?,?)')
      .run(grantId, account.id, device.fingerprint, device.deviceId, account.auth_epoch, interaction.params.wm_app === '1' ? 1 : 0);
    const resumeUrl = await provider.interactionResult(
      req,
      res,
      {
        login: { accountId: account.id, amr: result.authMethod === 'email' ? ['email'] : result.emailConfirmed ? ['pwd', 'email'] : ['pwd'], remember: false },
        consent: { grantId },
      },
      { mergeWithLastSubmission: false },
    );
    database.prepare('DELETE FROM interaction_forms WHERE uid=?').run(interaction.uid);
    if (interaction.params.wm_app === '1') widenAppResumeCookies(res);
    if (req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) {
      res.writeHead(303, { location: resumeUrl });
      res.end();
    } else reply(res, 200, { account: accounts.public(account), resumeUrl });
  }
  async function enrollRegistration(req,res,accountId){
    let interaction;
    try{interaction=await provider.interactionDetails(req,res);}catch{/* Standalone registrations have no app interaction. */}
    if(interaction?.params.wm_app!=='1')return;
    const device=await accounts.device({deviceId:interaction.params.wm_device_id,publicJwk:JSON.parse(interaction.params.wm_public_jwk)});
    database.prepare('INSERT OR IGNORE INTO cloud_devices(account_id,fingerprint,device_id,public_jwk,confirmed_at,name,type,last_seen) VALUES(?,?,?,?,?,?,?,?)')
      .run(accountId,device.fingerprint,device.deviceId,JSON.stringify(device.publicJwk),now(),'M-Weft device','unknown',now());
  }
  const routes = new Map([
    [CLOUD_PATH+'/password/capabilities','passwordCapabilities'],
    [CLOUD_PATH+'/password/registration','opaqueRegistration'],
    [CLOUD_PATH+'/password/commit','opaqueCommit'],
    [CLOUD_PATH+'/password/read','opaqueRead'],
    [CLOUD_PATH+'/password/unlock/start','opaqueUnlockStart'],
    [CLOUD_PATH+'/password/unlock/finish','opaqueUnlockFinish'],
    [CLOUD_PATH+'/auth/opaque/start','opaqueStart'],
    [CLOUD_PATH+'/auth/opaque/finish','opaqueFinish'],
    [`${CLOUD_PATH}/auth/register`, 'register'],
    [`${CLOUD_PATH}/auth/register/resend`, 'resend'],
    [`${CLOUD_PATH}/auth/register/verify`, 'verify'],
    [`${CLOUD_PATH}/auth/login`, 'login'],
    [`${CLOUD_PATH}/auth/login/code/request`, 'loginCodeRequest'],
    [`${CLOUD_PATH}/auth/login/code/confirm`, 'loginCodeConfirm'],
    [`${CLOUD_PATH}/auth/device/confirm`, 'device'],
    [`${CLOUD_PATH}/auth/password/request`, 'resetRequest'],
    [`${CLOUD_PATH}/auth/password/reset`, 'reset'],
    [`${CLOUD_PATH}/auth/email/request`, 'emailRequest'],
    [`${CLOUD_PATH}/auth/email/confirm`, 'emailConfirm'],
    [`${CLOUD_PATH}/auth/email/change/request`, 'appEmailRequest'],
    [`${CLOUD_PATH}/auth/email/change/confirm`, 'appEmailConfirm'],
    [`${CLOUD_PATH}/account`, 'account'],
    [`${CLOUD_PATH}/profile`, 'profile'],
    [`${CLOUD_PATH}/auth/devices/revoke`, 'deviceRevoke'],
    [`${CLOUD_PATH}/auth/registration/request`, 'appRegisterRequest'],
    [`${CLOUD_PATH}/auth/registration/verify`, 'appRegisterVerify'],
    [`${CLOUD_PATH}/auth/registration/complete`, 'appRegisterComplete'],
    [`${CLOUD_PATH}/auth/recovery/request`, 'appResetRequest'],
    [`${CLOUD_PATH}/auth/recovery/verify`, 'appResetVerify'],
    [`${CLOUD_PATH}/auth/recovery/complete`, 'appResetComplete'],
    [`${CLOUD_PATH}/auth/password/change`, 'passwordChange'],
    [`${CLOUD_PATH}/auth/logout`, 'logout'],
    [`${CLOUD_PATH}/auth/account/delete`, 'accountDelete'],
    [`${CLOUD_PATH}/auth/logout/others`, 'logoutOthers'],
    [`${CLOUD_PATH}/devices/rename`, 'deviceRename'],
    [`${CLOUD_PATH}/devices`, 'devices'],
    [`${CLOUD_PATH}/auth/push/registration`, 'push/registration'],
    [`${CLOUD_PATH}/auth/authorization`, 'appAuthorize'],
    [`${CLOUD_PATH}/auth/authorization/resume`, 'appResume'],
  ]);
  const relay = createRelay({ database, config, secret: keys.cookieSecret, now, dns: relayDns });
  const lifecycle = accountLifecycle({ database, accounts, relay });
  const passwords=await createPasswordVault({database,config,accounts,secret:keys.cookieSecret,now});
  const replicas=createReplicas({database,config,authenticate,now});
  const hosts = createHosts({ database, config, keys, authenticate, now, relay, provider, accounts, replicas });
  const backups = createCloudBackups({ database, config, authenticate, accounts, now });
  const feedback = createFeedback({ config, limiter: new FailureLimiter(database, keys.cookieSecret, now), fetch: feedbackFetch });
  const profiles = createCloudProfiles({ database, now });
  const authorizeInApp = appAuthorization({ config });
  const allowedOrigin = origin => origin === new URL(config.issuer).origin || config.clients
    .some(c => c.redirect_uris.some(uri => new URL(uri).origin !== 'null' && new URL(uri).origin === origin));
  return {
    provider,
    replicas,
    passwords,
    relay,
    accounts,
    keys,
    async handle(req, res) {
      const url = new URL(req.url, 'http://localhost');
      const trustedProxy =
        config.trustProxy &&
        ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      const host = trustedProxy
        ? (req.headers['x-forwarded-host'] ?? req.headers.host)
        : req.headers.host;
      if (host !== new URL(config.issuer).host) {
        reply(res, 400, { error: { code: 'HOST_NOT_ALLOWED' } });
        return true;
      }
      if (req.headers.origin && allowedOrigin(req.headers.origin)) {
        res.setHeader('access-control-allow-origin', req.headers.origin);
        res.setHeader('access-control-allow-credentials', 'true');
        res.setHeader('access-control-expose-headers', 'Location,DPoP-Nonce,Retry-After');
        res.setHeader('vary', 'Origin');
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS',
            'access-control-allow-headers': 'Content-Type,Authorization,DPoP' }); res.end(); return true;
        }
      }
      if (url.pathname.startsWith(`${OIDC_PATH}/`)) {
        // A non-loopback caller must not inject proxy headers into Koa.
        if (!trustedProxy) {
          delete req.headers['x-forwarded-proto'];
          delete req.headers['x-forwarded-host'];
          delete req.headers['x-forwarded-for'];
        }
        req.originalUrl = req.url;
        req.url = req.url.slice(OIDC_PATH.length);
        callback(req, res);
        return true;
      }
      const match = new RegExp(`^${CLOUD_PATH}/interactions/([A-Za-z0-9_-]+)$`).exec(url.pathname);
      const route = url.pathname === `${CLOUD_PATH}/feedback` ? 'feedback' : routes.get(url.pathname);
      const replicaRoute=url.pathname===CLOUD_PATH+'/replicas/read';
      const hostRoute = url.pathname.startsWith(`${CLOUD_PATH}/hosts/`);
      const backupRoute = /^\/backups\/(key\/read|key\/write|start|chunk\/upload|complete|list|chunk\/download|delete|clear)$/.test(url.pathname.slice(CLOUD_PATH.length));
      if (!route && !match && !hostRoute && !backupRoute && !replicaRoute) return false;
      try {
        if (req.headers.origin && !allowedOrigin(req.headers.origin))
          throw new CloudError(403, 'ORIGIN_NOT_ALLOWED');
        if (route === 'feedback') {
          if (req.method !== 'POST') throw new CloudError(405, 'METHOD_NOT_ALLOWED');
          if (url.search || !allowedOrigin(req.headers.origin)) throw new CloudError(403, 'ORIGIN_NOT_ALLOWED');
          const account = await authenticate(req, true);
          reply(res, 201, await feedback(account, await bodyOf(req, 262144)));
          return true;
        }
        if(replicaRoute){
          if(req.method!=='POST'||url.search||!allowedOrigin(req.headers.origin))throw new CloudError(403,'FORBIDDEN');
          reply(res,200,await replicas.read(req,await bodyOf(req)));return true;
        }
        if (backupRoute) {
          if (req.method !== 'POST') throw new CloudError(405, 'METHOD_NOT_ALLOWED');
          if (url.search || !allowedOrigin(req.headers.origin)) throw new CloudError(403, 'ORIGIN_NOT_ALLOWED');
          reply(res, 200, await backups.handle(url.pathname.slice(CLOUD_PATH.length), req,
            await bodyOf(req, url.pathname.endsWith('/chunk/upload') ? BACKUP_LIMITS.requestBytes : BACKUP_LIMITS.manifestBytes)));
          return true;
        }
        if (hostRoute) {
          if (req.method !== 'POST') throw new CloudError(405, 'METHOD_NOT_ALLOWED');
          if (url.search || !allowedOrigin(req.headers.origin)) throw new CloudError(403, 'ORIGIN_NOT_ALLOWED');
          reply(res, 200, await hosts.handle(url.pathname.slice(CLOUD_PATH.length), req, await bodyOf(req, url.pathname.includes('/hosts/replicas/') ? 4*1024*1024 : url.pathname.endsWith('/offline/tasks/submit') ? 70 * 1024 : 16384)));
          return true;
        }
        if (match) {
          if (req.method !== 'GET') throw new CloudError(405, 'METHOD_NOT_ALLOWED');
          const interaction = await details(req, res, match[1]);
          const csrfToken = randomBytes(32).toString('base64url');
          database
            .prepare(
              'INSERT INTO interaction_forms VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET csrf_hash=excluded.csrf_hash,expires_at=excluded.expires_at',
            )
            .run(interaction.uid, digest(keys.cookieSecret, csrfToken), now() + 600000);
          if (req.headers.accept?.includes('application/json'))
            reply(res, 200, {
              interactionUid: interaction.uid,
              csrfToken,
              clientId: interaction.params.client_id,
              appLogin: interaction.params.wm_app === '1',
              deviceId: interaction.params.wm_device_id,
            });
          else
            formReply(
              res,
              `<p>登录 M-Weft 账号</p><form method="post" action="${CLOUD_PATH}/auth/login">${field('interactionUid', interaction.uid)}${field('csrfToken', csrfToken)}${interaction.params.wm_device_id ? field('deviceId', interaction.params.wm_device_id) : '<p><label>设备标识 <input name="deviceId" required></label></p>'}${interaction.params.wm_public_jwk ? field('publicJwk', interaction.params.wm_public_jwk) : ''}<p><label>邮箱 <input type="email" name="email" required autocomplete="username"></label></p><p><label>密码 <input type="password" name="password" required autocomplete="current-password"></label></p><button>登录</button></form>`, interaction.params.redirect_uri,
            );
          return true;
        }
        if (route === 'account') {
          if (req.method !== 'GET') throw new CloudError(405, 'METHOD_NOT_ALLOWED');
          reply(res, 200, { account: accounts.public(await authenticate(req)) });
          return true;
        }
        if (route === 'profile') {
          if (url.search) throw new CloudError(400, 'INVALID_REQUEST');
          if (req.method === 'GET') {
            reply(res, 200, profiles.read(await authenticate(req, true)));
            return true;
          }
          if (req.method === 'PATCH' || req.method === 'POST') {
            if (req.headers.origin && !allowedOrigin(req.headers.origin))
              throw new CloudError(403, 'ORIGIN_NOT_ALLOWED');
            const account = await authenticate(req, true);
            const body = await bodyOf(req, 256 * 1024);
            reply(res, 200, profiles.update(account, body));
            return true;
          }
          throw new CloudError(405, 'METHOD_NOT_ALLOWED');
        }
        if (route === 'push/registration') {
          if (url.search) throw new CloudError(400, 'INVALID_REQUEST');
          if (req.method !== 'GET' && !allowedOrigin(req.headers.origin)) throw new CloudError(403, 'ORIGIN_NOT_ALLOWED');
          const body = req.method === 'PUT' ? await bodyOf(req) : undefined;
          const account = await authenticate(req, true);
          reply(res, 200, await cloudPush(database, now).registration(account.id, req.cloudToken.device_fingerprint, req.method, body));
          return true;
        }
        if (route === 'devices') {
          if (req.method !== 'GET') throw new CloudError(405, 'METHOD_NOT_ALLOWED');
          if (url.search) throw new CloudError(400, 'INVALID_REQUEST');
          const account = await authenticate(req, true);
          const devices = database.prepare('SELECT * FROM cloud_devices WHERE account_id=? ORDER BY confirmed_at').all(account.id)
            .map(d => ({ id: d.device_id, name: d.name, type: d.type,
              online: d.last_seen !== null && now() - d.last_seen < 60000,
              firstUsedAt: new Date(d.confirmed_at).toISOString(),
              lastUsedAt: new Date(d.last_seen ?? d.confirmed_at).toISOString(),
              isCurrent: d.fingerprint === req.cloudToken.device_fingerprint }));
          const computers = database.prepare(`SELECT h.* FROM cloud_hosts h JOIN host_memberships m ON m.host_id=h.host_id
            WHERE m.account_id=? ORDER BY h.host_id`).all(account.id).map(h => ({ id: h.host_id, hostId: h.host_id,
              name: h.name, type: 'computer', online: h.last_seen !== null && now() - h.last_seen < 90000,
              lastUsedAt: h.last_seen === null ? null : new Date(h.last_seen).toISOString(),
              isCurrent: !!database.prepare("SELECT 1 FROM host_device_status WHERE host_id=? AND account_id=? AND device_id=? AND jkt=? AND status='trusted'")
                .get(h.host_id, account.id, req.cloudToken.device_id, req.cloudToken.cnf.jkt) &&
                h.host_id === database.prepare('SELECT host_id FROM device_host_links WHERE account_id=? AND fingerprint=?')
                  .get(account.id, req.cloudToken.device_fingerprint)?.host_id }));
          const linkedDevices = computers.length > 1 ? devices.map(d => ({...d, hostId: database.prepare(`SELECT l.host_id FROM device_host_links l
            JOIN cloud_devices c ON c.account_id=l.account_id AND c.fingerprint=l.fingerprint WHERE c.account_id=? AND c.device_id=?`).get(account.id,d.id)?.host_id ?? null})) : devices;
          for (const computer of computers) {
            if (config.relay) computer.online = relay.discover(computer.hostId,account.id).status === 'online';
          }
          const removed = database.prepare('SELECT host_id AS hostId,name FROM removed_computers WHERE account_id=?').all(account.id);
          reply(res, 200, { devices: linkedDevices, hosts: computerNames(computers), sharing: { supported: false }, capabilities:{multiHost:1}, ...(removed.length ? {removedHosts:removed} : {}) }); return true;
        }
        if (req.method !== 'POST') throw new CloudError(405, 'METHOD_NOT_ALLOWED');
        // All credential writes are same-origin, including native browser interactions.
        if (!allowedOrigin(req.headers.origin))
          throw new CloudError(403, 'ORIGIN_NOT_ALLOWED');
        const body = await bodyOf(req);
        if (url.search) throw new CloudError(400, 'INVALID_REQUEST');
        if (['login','loginCodeRequest'].includes(route) && typeof body.publicJwk === 'string') {
          try { body.publicJwk = JSON.parse(body.publicJwk); }
          catch { throw new CloudError(400, 'INVALID_DEVICE_KEY'); }
        }
        const from = source(req);
        if (['login','device','loginCodeRequest','loginCodeConfirm','opaqueStart','opaqueFinish'].includes(route)) {
          const interaction = await checkedInteraction(req, res, body);
          if (['login','loginCodeRequest','opaqueStart','opaqueFinish'].includes(route) && interaction.params.wm_app === '1') {
            await accounts.device(body);
            if (!body.publicJwk || body.deviceId !== interaction.params.wm_device_id ||
                await calculateJwkThumbprint(body.publicJwk) !== await calculateJwkThumbprint(JSON.parse(interaction.params.wm_public_jwk)))
              throw new CloudError(400, 'INVALID_DEVICE_KEY');
          }
          if(route==='opaqueStart'){reply(res,200,passwords.start(body,from,interaction.uid));return true;}
          const result =
            route === 'opaqueFinish' ? await accounts.authenticatedLogin(passwords.finish(body,from,interaction.uid).account,body,from,interaction.uid) :
            route === 'login'
              ? await accounts.login(body, from, interaction.uid)
              : route === 'loginCodeRequest'
                ? await accounts.requestLoginCode(body, from, interaction.uid)
                : route === 'loginCodeConfirm'
                  ? accounts.confirmLoginCode(body, from, interaction.uid)
              : accounts.confirmDevice(body, from, interaction.uid);
          if (result.confirmationRequired) {
            if (req.headers['content-type'].startsWith('application/x-www-form-urlencoded'))
              formReply(res, confirmationForm(interaction.uid, body.csrfToken, result.challengeId), interaction.params.redirect_uri);
            else reply(res, 202, result);
          } else await complete(req, res, body, interaction, result);
        } else {
          let result;
          switch (route) {
            case 'passwordCapabilities': result=passwords.capabilities();break;
            case 'opaqueRegistration': result=await passwords.registration(body,from,body.passwordTicket?null:await authenticate(req,true));break;
            case 'opaqueCommit':
              result=await passwords.commit(body,from,body.passwordTicket?null:await authenticate(req,true));
              if(result.verified)await enrollRegistration(req,res,result.account.cloudAccountId);break;
            case 'opaqueRead': result=passwords.read(await authenticate(req,true));break;
            case 'opaqueUnlockStart': {const account=await authenticate(req,true);result=passwords.start(body,from,'unlock:'+req.cloudToken.device_fingerprint,account);break;}
            case 'opaqueUnlockFinish': {const account=await authenticate(req,true);const verified=passwords.finish(body,from,'unlock:'+req.cloudToken.device_fingerprint);if(verified.account.id!==account.id)throw new CloudError(401,'UNAUTHORIZED');result={proof:verified.proof};break;}

            case 'appAuthorize':
              await accounts.device(body);
              result = await authorizeInApp(route, req, res, body); break;
            case 'appResume': result = await authorizeInApp(route, req, res, body); break;
            case 'appRegisterRequest': result = await accounts.requestPassword(body, 'register', from); break;
            case 'appResetRequest': result = await accounts.requestPassword(body, 'reset', from); break;
            case 'appRegisterVerify': result = accounts.verifyPasswordCode(body, 'register', from); break;
            case 'appResetVerify': result = accounts.verifyPasswordCode(body, 'reset', from); break;
            case 'appRegisterComplete': {
              // The registration email has just proved possession. Bind only the
              // device from this app's existing provider interaction cookie;
              // subsequent devices still require their own email confirmation.
              result = await accounts.completePassword(body, 'register', from);
              await enrollRegistration(req,res,result.account.cloudAccountId);
              break;
            }
            case 'appResetComplete': result = await accounts.completePassword(body, 'reset', from); break;
            case 'passwordChange': result = await accounts.changePassword(body, from, await authenticate(req, true)); break;
            case 'accountDelete': {
              const account = await authenticate(req, true);
              if(passwords.credential(account.id)){
                if(Object.keys(body).join()!=='proof'||!passwords.verifyProof(body.proof,account))throw new CloudError(401,'INVALID_CREDENTIALS');
                result=await lifecycle.remove({},from,account,req.cloudToken,true);
              }else result = await lifecycle.remove(body, from, account, req.cloudToken);
              break;
            }
            case 'logoutOthers': {
              const account = await authenticate(req, true);
              result = await lifecycle.logoutOthers(body, account, req.cloudToken); break;
            }
            case 'deviceRename': result = await lifecycle.rename(body, await authenticate(req, true)); break;
            case 'logout': {
              const account = await authenticate(req, true);
              const grants = database.prepare('SELECT grant_id FROM grant_bindings WHERE account_id=? AND fingerprint=?')
                .all(account.id, req.cloudToken.device_fingerprint);
              transaction(database, () => {
                for (const grant of grants) {
                  database.prepare("DELETE FROM oidc_records WHERE grant_id=? OR (model='Grant' AND id=?)").run(grant.grant_id, grant.grant_id);
                  database.prepare('DELETE FROM grant_bindings WHERE grant_id=?').run(grant.grant_id);
                }
                database.prepare('DELETE FROM cloud_devices WHERE account_id=? AND fingerprint=?')
                  .run(account.id, req.cloudToken.device_fingerprint);
                database.prepare('DELETE FROM device_host_links WHERE account_id=? AND fingerprint=?')
                  .run(account.id, req.cloudToken.device_fingerprint);
                database.prepare("UPDATE host_device_status SET status='revoked' WHERE account_id=? AND device_id=? AND jkt=?")
                  .run(account.id, req.cloudToken.device_id, req.cloudToken.cnf.jkt);
                database.prepare('INSERT INTO cloud_revocations(account_id,kind,device_id,jkt) VALUES(?,?,?,?)')
                  .run(account.id, 'device', req.cloudToken.device_id, req.cloudToken.cnf.jkt);
              });
              result = { loggedOut: true }; break;
            }
            case 'deviceRevoke': {
              const account = await authenticate(req);
              if (Object.keys(body).join(',') !== 'deviceId' || typeof body.deviceId !== 'string')
                throw new CloudError(400, 'INVALID_REQUEST');
              database.exec('BEGIN IMMEDIATE');
              try {
                database.prepare('DELETE FROM device_host_links WHERE account_id=? AND fingerprint IN (SELECT fingerprint FROM cloud_devices WHERE account_id=? AND device_id=?)')
                  .run(account.id, account.id, body.deviceId);
                database.prepare('DELETE FROM cloud_devices WHERE account_id=? AND device_id=?').run(account.id, body.deviceId);
                database.prepare("UPDATE host_device_status SET status='revoked' WHERE account_id=? AND device_id=?")
                  .run(account.id, body.deviceId);
                const grants = database.prepare('SELECT grant_id FROM grant_bindings WHERE account_id=? AND device_id=?').all(account.id, body.deviceId);
                for (const grant of grants) {
                  database.prepare("DELETE FROM oidc_records WHERE grant_id=? OR (model='Grant' AND id=?)").run(grant.grant_id, grant.grant_id);
                  database.prepare('DELETE FROM grant_bindings WHERE grant_id=?').run(grant.grant_id);
                }
                database.prepare('INSERT INTO cloud_revocations(account_id,kind,device_id) VALUES(?,?,?)').run(account.id, 'device', body.deviceId);
                database.exec('COMMIT');
              } catch (error) { database.exec('ROLLBACK'); throw error; }
              result = { revoked: true }; break;
            }
            case 'register':
              result = await accounts.register(body, from);
              break;
            case 'resend':
              result = await accounts.requestCode(body, 'register', from);
              break;
            case 'verify':
              result = accounts.verifyRegistration(body, from);
              break;
            case 'resetRequest':
              result = await accounts.requestCode(body, 'reset', from);
              break;
            case 'reset':
              result = await accounts.reset(body, from);
              break;
            case 'emailRequest':
              result = await accounts.requestEmail(body, from, await authenticate(req), true);
              break;
            case 'emailConfirm':
              result = await accounts.confirmEmail(body, from, await authenticate(req));
              break;
            case 'appEmailRequest': result = await accounts.requestEmail(body, from, await authenticate(req, true)); break;
            case 'appEmailConfirm': result = await accounts.confirmEmail(body, from, await authenticate(req, true)); break;
          }
          reply(res, route === 'register' ? 201 : 200, result);
        }
      } catch (error) {
        if (route === 'loginCodeConfirm' && error instanceof CloudError && error.code === 'INTERACTION_INVALID')
          error = new CloudError(400, 'INVALID_LOGIN_CODE');
        const known = error instanceof CloudError;
        if (!known) logger?.error('identity.error', { code: 'IDENTITY_UNAVAILABLE' });
        if (!res.headersSent)
          reply(
            res,
            known ? error.status : 503,
            { error: { code: known ? error.code : 'SERVICE_UNAVAILABLE', ...(known && error.details ? { details: error.details } : {}) } },
            error.retryAfter ? { 'retry-after': String(error.retryAfter) } : {},
          );
        else res.end();
      }
      return true;
    },
  };
}
