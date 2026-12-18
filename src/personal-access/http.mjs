import { requireSendRequestId, requireSendProject, requireSendSession, requireSendSync, requireSendAttachments } from './send-gates.mjs';
import { isRemoteSession, isSharedSession } from './backend-boundary.mjs';
import { dailyDigestState } from './daily-digest.mjs';
import { SLASH_COMMAND_TIMEOUT_MS } from '../runtime/dsh-adapter/commands.mjs';
import { SPEECH_TRANSCRIBE_TIMEOUT_MS, SPEECH_REQUEST_BODY_LIMIT } from '../runtime/dsh-adapter/speech.mjs';
import { connectorSettings } from '../personal-connectors/access.mjs';
import { PERMISSION_TYPES, validPermissionRules, mergePermissionRules, connectorToolKey } from '../plugins/personal-permission-rules.mjs';
import { executionRecords } from './execution-records.mjs';
import { hostName } from '../host-name.mjs';
import { handlePush } from './push.mjs';
import { handleNotificationSettings } from './notification-settings.mjs';
import { handlePersonalization } from './personalization.mjs';
import { handleOnboarding } from './onboarding.mjs';
import { hasPrivateContent } from './temporary-chats.mjs';
import { canonicalProviderModelId } from '../model-connection-check.mjs';
import { currentChatProfile } from '../background-model-selection.mjs';
import { publicModelService } from './model-services.mjs';
import { personalAccessUiAssetPaths } from '../personal-access-ui/index.mjs';
import {
  attachmentDisposition,
  bounded,
  boundedUpstreamBody,
  canonicalAccountBaseUrl,
  digest,
  exactKeys,
  failure,
  id,
  initialBrowserUrls,
  materializeTruncatedTextAttachments,
  modelProfileId,
  modelProjection,
  modelTextWithAttachments,
  plainObject,
  publicProject,
  publicSource,
  safeCode,
  statusProjection,
  validId,
  validProjectName,
  withDeadline,
  writeStreamPart
} from './common.mjs';
import { canonicalMemoryPathname } from '../personal-memory/http.mjs';
import { conversationResources } from './resources.mjs';
import { exportOwnedConversation } from './conversation-export.mjs';
import { APPROVAL_MODES } from '../plugins/personal-approval-policy.mjs';
import { handlePersonalHealthHttp } from '../personal-health/http.mjs';
import {
  IMAGE_CONTENT_TYPES,
  INTERNAL_ARTIFACT_KIND,
  MAX_ACCOUNTS,
  MAX_BODY,
  MAX_MESSAGE_BODY,
  MAX_COMMANDS,
  MAX_LOCAL_TURNS,
  MAX_PAGE,
  MAX_PROJECTS,
  MAX_UNRECONCILED_TEXT_BYTES,
  MODEL_JSON_MAX,
  MODEL_PROFILE_ID,
  MODEL_SSE_MAX,
  MODEL_TIMEOUT_MS,
  PUBLIC_CODES,
  REQUEST_ID,
  SYNC_EVENT_ID,
  TOOL_RUNTIME_ID
} from './constants.mjs';
import { open, readFile, stat } from 'node:fs/promises';
import { basename, extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { MAX_SHARED_IMAGE_BYTES } from './shared-attachments.mjs';
import { MAX_ATTACHMENT_BYTES, MAX_DISPLAY_BYTES } from '../personal-sync/attachments.mjs';
import { createReadStream } from 'node:fs';
import { MODEL_ID as ACCOUNT_MODEL_NAME_ID, privateProfileId } from '../personal-account-models/index.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { modelRouteFingerprint } from '../model-route-fingerprint.mjs';
import { openAICompatibleEndpoint } from '../openai-compatible-client.ts';
import { inspectProjectRoot } from '../personal-projects/index.mjs';
import { ensureDefaultWorkspaceDir } from '../personal-projects/default-workspace.mjs';
import { executionProject } from './work-and-chat.mjs';
import { createProjectOperations, projectSettings } from '../personal-projects/projects.mjs';
import { canonicalCompletion, projectCompletion } from './model-completion.mjs';
import {
  invalidateToolApproval,
  invalidateUserQuestion,
  publicToolApproval,
  publicUserQuestion,
  toolApprovals,
  userQuestions
} from './interaction-policy.mjs';
import { canonicalCommand, publicCommand } from './command-policy.mjs';
import { artifactContentType } from '../personal-artifacts/index.mjs';
import { buildConversationContext } from '../personal-conversations/context.mjs';
import { defaultUsagePrice } from './usage.mjs';
import { usageResponse } from './usage-response.mjs';
import { chatForSession, protectMainSession } from './chat-identity.mjs';
import { handleWorkspaceFiles } from './workspace-files.mjs';
import { deviceDirectory } from './device-directory.mjs';
import { EDGE_VOICE_SPEAKERS, synthesizeEdgeMp3 } from '../personal-voice/edge-tts.mjs';
import { evaluateWavSpeechActivity, filterPhantomTranscript } from '../personal-voice/voice-api.mjs';

export function createHttpHandler(context) {
  const directory = (ownerId, devices, currentId) => deviceDirectory(devices, currentId,
    id => context.cloudIdentity?.directoryIdentity(ownerId, id));
  const bootId = randomUUID(), startedAt = new Date().toISOString();
  let hostRestarting = false;
  const presence = backend => ({ host: 'online', bootId, startedAt, authorization: 'active',
    runtime: hostRestarting ? 'restarting' : backend?.runtime === 'ready' ? 'ready' : 'unavailable',
    model: backend?.capabilities?.chat?.available === true ? 'available' : 'unavailable' });
  function handle(request, response) {
    context.cloudIdentity?.track(request, response);
    const largeUpload = request.method === 'PUT' &&
      /^\/personal\/v1\/sync\/attachments\/[^/?]+(?:\?.*)?$/.test(request.url ?? '');
    if (!largeUpload && ['POST', 'PUT', 'PATCH'].includes(request.method)) {
      // Small control bodies retain the previous ten-second total receive deadline.
      const timer = setTimeout(() => { request.destroy(); response.destroy(); }, 10_000);
      request.once('end', () => clearTimeout(timer));
      request.once('close', () => clearTimeout(timer));
    }
    const ownerId = context.ownerForRequest(request);
    return handleScoped(request, response, ownerId);
  }

  async function handleScoped(request, response, ownerId) {
    const state = ownerId === null ? null : context.accountState(ownerId);
    try {
      if (context.closing) throw failure('SERVICE_CLOSING', 503);
      if (context.backupManager?.isPending() && !['GET', 'HEAD'].includes(request.method)) throw failure('SERVICE_CLOSING', 503);
      const url = new URL(request.url, 'http://127.0.0.1');
      const encodedDshImageId = /^\/personal\/v1\/sessions\/[A-Za-z0-9_-]{1,128}\/attachments\/sha256%3A[a-f0-9]{64}$/i.test(url.pathname);
      const encodedMemoryPathname = canonicalMemoryPathname(url.pathname);
      if ((url.pathname.includes('%') && !encodedDshImageId && encodedMemoryPathname === null) ||
          url.pathname.includes('//') || url.searchParams.has('token')) {
        throw failure('INVALID_REQUEST');
      }
      const pathname = encodedMemoryPathname ?? url.pathname;
      if (!pathname.startsWith('/personal/v1/')) throw failure('NOT_FOUND', 404);
      if (!context.requestAuthority(request) ||
          (request.headers.origin !== undefined && !context.matchingOrigin(request))) {
        throw failure('ORIGIN_NOT_ALLOWED', 403);
      }
      if (context.cloudIdentity && await context.cloudIdentity.handle(request, response, url)) return;
      if (request.method === 'GET' && !url.search && personalAccessUiAssetPaths.has(pathname)) {
        if (context.uiHandler && await context.uiHandler(request, response,
          context.cloudIdentity?.browserConfiguration()) === true) return;
        throw failure('NOT_FOUND', 404);
      }
      if (['/personal/v1/onboarding', '/personal/v1/models/discover'].includes(pathname)) return await handleOnboarding(context, request, response, url);
      if (request.method === 'GET' && pathname === '/personal/v1/auth/state') {
        if (url.search) throw failure('INVALID_REQUEST');
        return context.json(response, 200, { configured: context.registeredAccountCount() > 0,
          registrationAvailable: context.registeredAccountCount() < MAX_ACCOUNTS });
      }
      if (pathname === '/personal/v1/auth/desktop') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.requireLocalDesktop(request);
        if (request.method === 'GET') return context.json(response, 200, context.localAccounts(request));
        if (request.method !== 'POST') throw failure('METHOD_NOT_ALLOWED', 405);
        const { token, ...result } = await context.desktopSession(request, await context.readJson(request));
        return context.json(response, 200, result, { 'set-cookie': context.sessionCookie(token, false) });
      }
      if (request.method === 'POST' && pathname === '/personal/v1/auth/setup') {
        if (url.search) throw failure('INVALID_REQUEST');
        const matched = context.requireBrowserOrigin(request, true);
        const setupBody = await context.readJson(request);
        const result = await context.setupAccount(setupBody);
        const { token, ...publicResult } = result;
        return context.json(response, 201, publicResult, { 'set-cookie': context.sessionCookie(token, matched.startsWith('https://')) });
      }
      if (request.method === 'POST' && pathname === '/personal/v1/auth/register') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.requireDirectLocal(request);
        const matched = context.requireBrowserOrigin(request);
        const result = await context.registerAccount(await context.readJson(request));
        const { token, ...publicResult } = result;
        return context.json(response, 201, publicResult, { 'set-cookie': context.sessionCookie(token, matched.startsWith('https://')) });
      }
      if (request.method === 'POST' && pathname === '/personal/v1/auth/login') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.requireDirectLocal(request);
        const matched = context.requireBrowserOrigin(request);
        const result = await context.loginAccount(await context.readJson(request));
        const { token, ...publicResult } = result;
        return context.json(response, 200, publicResult, { 'set-cookie': context.sessionCookie(token, matched.startsWith('https://')) });
      }
      if (request.method === 'GET' && pathname === '/personal/v1/auth/me') {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'account:manage');
        return context.json(response, 200, context.publicAuth(current.ownerId, current.deviceId,
          current.device, current.csrfToken));
      }
      if (await context.terminals.handleRelease(request, response, url)) return;
      if (ownerId && context.dataControls.isLocked(ownerId) && !pathname.startsWith('/personal/v1/data') &&
          !['/personal/v1/auth/me','/personal/v1/auth/state','/personal/v1/auth/logout'].includes(pathname) &&
          !(request.method==='GET'&&pathname.startsWith('/personal/v1/activity'))) throw failure('SESSION_BUSY',409);
      if (pathname === '/personal/v1/backups' || pathname.startsWith('/personal/v1/backups/')) {
        const current = context.authenticate(request, 'account:manage');
        context.requireDirectLocal(request, 'LOCAL_SESSION_REQUIRED');
        // Backups contain the whole host, so only its local owner may manage them.
        if (!context.backupOwner(current.ownerId)) throw failure('FORBIDDEN', 403);
        if (!context.backupManager) throw failure('CAPABILITY_UNAVAILABLE', 503);
        if (url.search) throw failure('INVALID_REQUEST');
        try {
          if (pathname === '/personal/v1/backups/cloud' || pathname.startsWith('/personal/v1/backups/cloud/')) {
            const manager=context.cloudBackupManager;
            if (request.method==='GET' && pathname==='/personal/v1/backups/cloud') return context.json(response,200,manager?await manager.view(current.ownerId):{available:false});
            if (!manager) throw failure('CAPABILITY_UNAVAILABLE',503);
            const input=await context.readJson(request);
            const action=pathname.slice('/personal/v1/backups/cloud/'.length);
            const fields={prepare:['password','purpose'],enable:['draftId','confirmation'],run:[],reveal:['password'],rotate:['password'],restore:['id','recoveryCode','confirm'],delete:['confirm'],remove:['id','confirm'],dismiss:['id']};
            if (request.method!=='POST'||!fields[action])throw failure('NOT_FOUND',404);
            exactKeys(input,fields[action],action==='prepare'?[]:fields[action]);
            try {
              const result=action==='rotate'?await manager.prepare(current.ownerId,{...input,purpose:'rotate'}):
                action==='delete'?(input.confirm===true?await manager.clear(current.ownerId):(()=>{throw failure('INVALID_REQUEST');})()):
                await manager[action](current.ownerId,input);
              return context.json(response,200,result);
            }catch(error){
              const code=error.code;
              if (typeof code==='string' && (/^(?:CLOUD_BACKUP_|BACKUP_|CLOUD_|KEY_CHANGED|KEY_IN_USE|KEY_REQUIRED|UPLOAD_IN_PROGRESS|RATE_LIMITED|REQUEST_CONFLICT|SESSION_BUSY|CONFLICT|INVALID_CREDENTIALS|INVALID_REQUEST|NOT_FOUND|SERVICE_CLOSING)/.test(code)))
                return context.json(response,error.status??409,{error:{code,...(error.invalidGroups?{invalidGroups:error.invalidGroups}:{}),...(error.usage?{usage:error.usage}:{})}});
              throw error;
            }
          }
          if (request.method === 'GET' && pathname === '/personal/v1/backups') return context.json(response, 200, await context.backupManager.view());
          const body = await context.readJson(request);
          if (request.method === 'PATCH' && pathname === '/personal/v1/backups/settings') return context.json(response, 200, { settings: await context.backupManager.configure(body) });
          if (request.method === 'POST' && pathname === '/personal/v1/backups') {
            exactKeys(body, [], []); return context.json(response, 202, await context.backupManager.request());
          }
          if (request.method === 'POST' && pathname === '/personal/v1/backups/import') {
            exactKeys(body, ['path'], ['path']); return context.json(response, 201, await context.backupManager.importBackup(body.path));
          }
          if (request.method === 'POST' && pathname === '/personal/v1/backups/prepare-account-deletion') {
            exactKeys(body, [], []); const result = await context.backupManager.prepareAccountDeletion();
            return context.json(response, result.ready ? 200 : 202, result);
          }
          if (request.method === 'POST' && pathname === '/personal/v1/backups/restore') {
            exactKeys(body, ['id', 'confirm'], ['id', 'confirm']);
            if (body.confirm !== true) throw failure('INVALID_REQUEST');
            return context.json(response, 202, await context.backupManager.restore(body.id));
          }
        } catch (error) {
          if (['BACKUP_CORRUPT', 'BACKUP_SYMLINK', 'BACKUP_PAUSE_TIMEOUT'].includes(error.code)) return context.json(response, 409, { error: { code: error.code } });
          throw error;
        }
        throw failure('NOT_FOUND', 404);
      }
      if (pathname === '/personal/v1/data' || pathname.startsWith('/personal/v1/data/')) return await context.dataControls.handle(request, response, url, ownerId);
      if (request.method === 'PATCH' && pathname === '/personal/v1/auth/profile') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'account:manage');
        return context.json(response, 200, { account: await context.updateAccountProfile(request, await context.readJson(request, 192 * 1024)) });
      }
      if (request.method === 'GET' && pathname === '/personal/v1/devices/sync') {
        if(url.search)throw failure('INVALID_REQUEST');
        const current=context.authenticate(request,'account:manage');
        const devices=directory(current.ownerId,state.devices,current.deviceId).filter(({row})=>!row.revoked).map(({row,members})=>{
          const {id:deviceId,cloudDeviceId}=row;
          let syncDeviceId=deviceId;try{syncDeviceId=context.cloudIdentity?.offlineDeviceId?.(ownerId,deviceId)??deviceId;}catch{}
          const sync=context.offline.deviceStatus(ownerId,syncDeviceId) ?? context.syncStores.get(ownerId)?.deviceStatus(members) ?? null;
          return {deviceId,...(cloudDeviceId?{cloudDeviceId}:{}),sync};
        });
        return context.json(response,200,{devices});
      }
      if (request.method === 'GET' && pathname === '/personal/v1/auth/devices') {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'account:manage');
        const devices = directory(current.ownerId, state.devices, current.deviceId).map(group => group.row);
        return context.json(response, 200, { devices });
      }
      const deviceMatch = /^\/personal\/v1\/auth\/devices\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (request.method === 'PATCH' && deviceMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'account:manage');
        const target = id(deviceMatch[1]);
        const body = await context.readJson(request);
        exactKeys(body, ['name'], ['name']);
        const name = context.deviceName(body.name);
        const renamed = await context.serial(() => context.mutate(current.ownerId, (next) => {
          const latest = context.authenticate(request, 'account:manage');
          if (latest.ownerId !== current.ownerId || latest.deviceId !== current.deviceId) throw failure('UNAUTHORIZED', 401);
          if (!Object.hasOwn(next.devices, target)) throw failure('NOT_FOUND', 404);
          const group = directory(current.ownerId, next.devices, current.deviceId).find(group => group.members.includes(target));
          for (const id of group.members) {
            next.devices[id].name = name;
            if (group.row.cloudDeviceId) next.devices[id].directoryName = name;
          }
          return { id: target, name, revoked: next.devices[target].revoked };
        }));
        return context.json(response, 200, { device: renamed });
      }
      if (request.method === 'DELETE' && deviceMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'account:manage');
        const target = id(deviceMatch[1]);
        const matched = context.matchingOrigin(request);
        await context.serial(async () => {
          await context.mutate(current.ownerId, (next) => {
            const latest = context.authenticate(request, 'account:manage');
            if (latest.ownerId !== current.ownerId || latest.deviceId !== current.deviceId) throw failure('UNAUTHORIZED', 401);
            if (!Object.hasOwn(next.devices, target)) throw failure('NOT_FOUND', 404);
            next.devices[target].revoked = true;
            next.devices[target].revokedAt = new Date(context.timestamp()).toISOString();
          });
          await context.cloudIdentity?.revokeLocalDevice(current.ownerId, target);
        });
        return context.json(response, 200, { revoked: true },
          target === current.deviceId ? { 'set-cookie': context.clearCookie(matched.startsWith('https://')) } : {});
      }
      if (request.method === 'POST' && pathname === '/personal/v1/auth/logout') {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'account:manage');
        const matched = context.matchingOrigin(request);
        await context.serial(() => context.mutate(current.ownerId, (next) => {
          if (context.authenticate(request, 'account:manage').ownerId !== current.ownerId) throw failure('UNAUTHORIZED', 401);
          next.devices[current.deviceId].revoked = true;
          next.devices[current.deviceId].revokedAt = new Date(context.timestamp()).toISOString();
        }));
        await context.nextSuggestions.cancel(current.ownerId, null, null, current.deviceId);
        return context.json(response, 200, { ok: true }, { 'set-cookie': context.clearCookie(matched.startsWith('https://')) });
      }
      if (request.method === 'POST' && pathname === '/personal/v1/auth/change-password') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'account:manage');
        const matched = context.matchingOrigin(request);
        const result = await context.changeAccountPassword(request, await context.readJson(request));
        const { token, ...publicResult } = result;
        return context.json(response, 200, publicResult, { 'set-cookie': context.sessionCookie(token, matched.startsWith('https://')) });
      }
      const write = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method);
      const { deviceId, ownerId: authenticatedOwnerId } = context.authenticate(request,
        write ? 'commands:write' : 'sessions:read');
      if (authenticatedOwnerId !== ownerId) throw failure('UNAUTHORIZED', 401);
      if (await context.terminals.handle(request, response, url)) return;
      if (pathname === '/personal/v1/library' && request.method === 'GET') {
        const result = await context.library.list(ownerId, url.searchParams);
        context.authenticate(request, 'sessions:read');
        return context.json(response, 200, result);
      }
      const libraryMatch = /^\/personal\/v1\/library\/([A-Za-z0-9_-]+)(?:\/(preview|open|show))?$/.exec(pathname);
      if (libraryMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const artifactId = libraryMatch[1], action = libraryMatch[2];
        if (request.method === 'GET' && (!action || action === 'preview')) {
          const result = await context.library[action === 'preview' ? 'preview' : 'detail'](ownerId, artifactId);
          const current = context.authenticate(request, 'sessions:read');
          if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
          return context.json(response, 200, result);
        }
        if (request.method === 'POST' && ['open','show'].includes(action)) {
          // Only the trusted desktop device can ask its host to launch a file.
          if (request.headers['x-weftmate-desktop'] !== context.libraryDesktopToken) throw failure('FORBIDDEN', 403);
          exactKeys(await context.readJson(request), [], []);
          return context.json(response, 200, await context.library.action(ownerId, artifactId, action, () => { const current = context.authenticate(request, 'commands:write'); if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401); }));
        }
        throw failure('NOT_FOUND', 404);
      }
      if (pathname.startsWith('/personal/v1/offline/')) return await context.offline.handle(request, response, url, ownerId);
      if (await context.healthOperations.handleHttp(request, response, url, ownerId)) return;
      if (pathname.startsWith('/personal/v1/health/')) {
        const result = await handlePersonalHealthHttp({ store: context.healthStore, context, request,
          url, pathname, ownerId, deviceId });
        if (request.method === 'DELETE') await context.offline.invalidate(ownerId);
        return context.json(response, result.status, result.body);
      }
      if (pathname.startsWith('/personal/v1/memory/')) {
        return await context.handleMemoryHttp(request, response, url, pathname, ownerId, deviceId);
      }
      if (pathname === '/personal/v1/phone-bridge/status' && request.method === 'GET') {
        if (url.search) throw failure('INVALID_REQUEST');
        const devices = context.phoneBridge.listDevices(ownerId);
        return context.json(response, 200, { connected: devices.length > 0, devices });
      }
      if (pathname === '/personal/v1/phone-bridge/poll' && request.method === 'POST') {
        if (url.search) throw failure('INVALID_REQUEST');
        const body = await context.readJson(request, 64 * 1024);
        const controller = new AbortController();
        const onClose = () => { if (!response.writableEnded) controller.abort(); };
        request.once('close', onClose);
        try {
          const result = await context.phoneBridge.poll({
            ownerId,
            deviceId,
            deviceName: typeof body?.deviceName === 'string' ? body.deviceName : (state?.devices?.[deviceId]?.name ?? ''),
            platform: typeof body?.platform === 'string' ? body.platform : 'android',
            appVersion: typeof body?.appVersion === 'string' ? body.appVersion : '',
            capabilities: body?.capabilities && typeof body.capabilities === 'object' ? body.capabilities : {},
            telemetry: body?.telemetry && typeof body.telemetry === 'object' ? body.telemetry : null,
            waitMs: body?.waitMs,
            signal: controller.signal,
          });
          if (response.writableEnded || response.destroyed) return;
          return context.json(response, 200, { ok: true, ...result });
        } finally {
          request.off('close', onClose);
        }
      }
      if (pathname === '/personal/v1/phone-bridge/result' && request.method === 'POST') {
        if (url.search) throw failure('INVALID_REQUEST');
        const body = await context.readJson(request, 2 * 1024 * 1024);
        const result = context.phoneBridge.submitResult({
          ownerId,
          deviceId,
          callId: body?.callId,
          ok: body?.ok === true,
          summary: typeof body?.summary === 'string' ? body.summary : '',
          result: body?.result,
          error: body?.error,
        });
        return context.json(response, 200, { ok: true, ...result });
      }
      if (pathname === '/personal/v1/phone-bridge/invoke' && request.method === 'POST') {
        if (url.search) throw failure('INVALID_REQUEST');
        const UI_PHONE_ACTIONS = new Set([
          'status',
          'get_verification_code',
          'read_notifications',
          'get_health_summary',
          'observe_screen',
          'toggle_capsule',
          'refresh_telemetry',
          'get_location',
        ]);
        const body = await context.readJson(request, 64 * 1024);
        const action = typeof body?.action === 'string' ? body.action.trim() : '';
        if (!UI_PHONE_ACTIONS.has(action)) throw failure('INVALID_COMMAND');
        const args = body?.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {};
        const targetDeviceId = typeof body?.deviceId === 'string' && body.deviceId.trim() ? body.deviceId.trim() : null;
        const controller = new AbortController();
        const onClose = () => { if (!response.writableEnded) controller.abort(); };
        request.once('close', onClose);
        try {
          const result = await context.phoneBridge.invoke({
            ownerId,
            phoneAction: action,
            args,
            deviceId: targetDeviceId,
            timeoutMs: action === 'observe_screen' ? 25_000 : 20_000,
            signal: controller.signal,
          });
          // If phone returned health daily summaries, persist them into local healthRecords immediately.
          if (action === 'get_health_summary' && result?.ok && Array.isArray(result?.result?.days) && context.healthRecords) {
            const validItems = result.result.days
              .filter(item => item && typeof item.day === 'string' && item.health && typeof item.health === 'object' && item.health.status === 'available')
              .map(item => ({ day: item.day, health: item.health }));
            if (validItems.length) {
              try {
                const upserted = await context.serial(() =>
                  context.healthRecords.upsert(ownerId, validItems, () => context.authenticate(request, 'account:manage'))
                );
                if (upserted?.changedDays?.length) {
                  await context.healthOperations?.project?.(ownerId);
                  context.healthInsights?.changed?.(ownerId);
                }
                result.syncedDays = validItems.length;
              } catch { /* Non-fatal if health record validation skips partial items. */ }
            }
          }
          if (response.writableEnded || response.destroyed) return;
          return context.json(response, 200, result);
        } finally {
          request.off('close', onClose);
        }
      }
      if (request.method === 'GET' && pathname === '/personal/v1/app/manifest') {
        if (url.search || !context.mobileUi) throw failure('NOT_FOUND', 404);
        const manifest = await context.mobileUi.current();
        if (!manifest) throw failure('NOT_FOUND', 404);
        return context.json(response, 200, manifest);
      }
      if (request.method === 'GET' && pathname === '/personal/v1/app/updates') {
        if (url.search || !context.mobileUi) throw failure('NOT_FOUND', 404);
        await context.mobileUi.updates(response, () => context.authenticate(request, 'sessions:read'));
        return;
      }
      const mobileAsset = /^\/personal\/v1\/app\/assets\/([a-f0-9]{64})\/(.+)$/.exec(pathname);
      if (request.method === 'GET' && mobileAsset) {
        if (url.search || !context.mobileUi) throw failure('NOT_FOUND', 404);
        const asset = await context.mobileUi.asset(mobileAsset[1], mobileAsset[2]).catch(() => null);
        if (!asset) throw failure('NOT_FOUND', 404);
        if (request.headers['if-none-match'] === asset.etag) {
          response.writeHead(304, { etag: asset.etag,
            'cache-control': 'private, max-age=31536000, immutable' });
          return response.end();
        }
        response.writeHead(200, { 'content-type': asset.contentType,
          'content-length': String(asset.bytes.length), etag: asset.etag,
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff' });
        return response.end(asset.bytes);
      }
      if (pathname === '/personal/v1/downloads/android' && request.method === 'GET') {
        if (url.search || !context.androidPackagePath) throw failure('NOT_FOUND', 404);
        const entry = await context.androidPackageEntry();
        if (!entry) throw failure('NOT_FOUND', 404);
        const handle = await open(context.androidPackagePath, 'r').catch(() => { throw failure('NOT_FOUND', 404); });
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || opened.size !== entry.size) throw failure('NOT_FOUND', 404);
          response.writeHead(200, { 'content-type': 'application/vnd.android.package-archive',
            'content-disposition': 'attachment; filename="M-Weft-Android.apk"',
            'content-length': String(opened.size), 'cache-control': 'no-store',
            'x-content-type-options': 'nosniff' });
          await new Promise((resolve, reject) => {
            const stream = handle.createReadStream({ autoClose: false });
            const stopped = () => { stream.destroy(); reject(failure('SERVICE_UNAVAILABLE', 503)); };
            response.once('close', stopped);
            stream.once('error', (error) => { response.off('close', stopped); reject(error); });
            stream.once('end', () => { response.off('close', stopped); resolve(); });
            stream.pipe(response);
          });
          return;
        } finally { await handle.close(); }
      }
      if (pathname === '/personal/v1/native/manifest' && request.method === 'GET') {
        if (url.search) throw failure('NOT_FOUND', 404);
        const manifest = await context.nativeDownloads.manifest();
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, manifest);
      }
      const nativeMacosMatch = /^\/personal\/v1\/downloads\/native\/macos\/([a-f0-9]{64})$/.exec(pathname);
      if (nativeMacosMatch && request.method === 'GET') {
        if (url.search) throw failure('NOT_FOUND', 404);
        const opened = await context.nativeDownloads.openMacos(nativeMacosMatch[1]);
        if (!opened) throw failure('NOT_FOUND', 404);
        try {
          const current = context.authenticate(request, 'sessions:read');
          if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
          response.writeHead(200, { 'content-type': 'application/x-apple-diskimage',
            'content-disposition': `attachment; filename="WeftMate-Mac-${opened.release.version}-build${opened.release.build}.dmg"`,
            'content-length': String(opened.release.bytes), 'cache-control': 'no-store',
            'x-content-type-options': 'nosniff' });
          await pipeline(opened.handle.createReadStream({ start: 0, autoClose: false }), response);
          return;
        } finally { await opened.handle.close(); }
      }
      const sharedImageMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]{1,128})\/attachments\/((?:attachment-[0-9a-f-]{36})|(?:sha256:[a-f0-9]{64}))$/i.exec(pathname.replace(/%3a/ig, ':'));
      if (sharedImageMatch) {
        const [, sessionId, attachmentId] = sharedImageMatch;
        const ownedSession = () => {
          const session = context.accountState(ownerId).sessions[sessionId];
          if (!session || session.ownerId !== ownerId ||
              !['personal-remote', 'shared-chat'].includes(session.origin)) throw failure('SESSION_UNAVAILABLE', 404);
        };
        ownedSession();
        if (request.method === 'PUT') {
          if ([...url.searchParams.keys()].some((key) => !['requestId', 'name'].includes(key)) ||
              ['requestId', 'name'].some((key) => url.searchParams.getAll(key).length !== 1)) throw failure('INVALID_REQUEST');
          const lengthHeader = request.headers['content-length'];
          if (lengthHeader !== undefined && (!/^\d+$/.test(lengthHeader) ||
              Number(lengthHeader) > MAX_SHARED_IMAGE_BYTES)) throw failure('BODY_TOO_LARGE', 413);
          const chunks = []; let total = 0;
          for await (const chunk of request) {
            total += chunk.length;
            if (total > MAX_SHARED_IMAGE_BYTES) throw failure('BODY_TOO_LARGE', 413);
            chunks.push(chunk);
          }
          const authorize = () => {
            const current = context.authenticate(request, 'commands:write');
            if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
            ownedSession();
          };
          const result = await context.sharedAttachmentStores.get(ownerId).put({ sessionId, attachmentId,
            requestId: url.searchParams.get('requestId'), name: url.searchParams.get('name'),
            contentType: request.headers['content-type'], sha256: request.headers['x-weftmate-sha256'],
            bytes: Buffer.concat(chunks), authorize });
          return context.json(response, result.duplicate ? 200 : 201, result);
        }
        if (request.method === 'GET') {
          if (url.search || typeof context.backend.readAttachment !== 'function') throw failure('INVALID_REQUEST');
          const found = await context.callBackend(() => context.backend.readAttachment({ sessionId, attachmentId, ownerId }));
          const current = context.authenticate(request, 'sessions:read');
          if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
          ownedSession();
          if (!Buffer.isBuffer(found?.bytes) || found.bytes.length < 1 ||
              found.bytes.length > MAX_SHARED_IMAGE_BYTES ||
              !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(found?.contentType)) {
            throw failure('BACKEND_UNAVAILABLE', 503);
          }
          response.writeHead(200, { 'content-type': found.contentType,
            'content-length': String(found.bytes.length), 'cache-control': 'no-store',
            'x-content-type-options': 'nosniff' });
          return response.end(found.bytes);
        }
      }
      const attachmentMatch = /^\/personal\/v1\/sync\/attachments\/((?:[A-Za-z][A-Za-z0-9_-]{0,31}-)?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.exec(pathname);
      if (attachmentMatch && request.method === 'PUT') {
        const display = url.searchParams.get('variant') === 'display';
        const nameCount = url.searchParams.getAll('name').length;
        if ([...url.searchParams.keys()].some((key) => !['conversationId', 'messageId', 'name', 'variant'].includes(key)) ||
            ['conversationId', 'messageId'].some((key) => url.searchParams.getAll(key).length !== 1) ||
            (display ? nameCount > 1 : nameCount !== 1) ||
            url.searchParams.getAll('variant').length > 1 ||
            (url.searchParams.has('variant') && !display)) {
          throw failure('INVALID_REQUEST');
        }
        const lengthHeader = request.headers['content-length'];
        if (lengthHeader !== undefined && (!/^\d+$/.test(lengthHeader) ||
            Number(lengthHeader) > (display ? MAX_DISPLAY_BYTES : MAX_ATTACHMENT_BYTES))) {
          throw failure('BODY_TOO_LARGE', 413);
        }
        const authorize = () => {
          const latest = context.authenticate(request, 'commands:write');
          if (latest.ownerId !== ownerId || latest.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        };
        const conversationId = url.searchParams.get('conversationId');
        const result = await context.attachmentStores.get(ownerId).put({ attachmentId: attachmentMatch[1],
          conversationId,
          messageId: url.searchParams.get('messageId'), name: url.searchParams.get('name'),
          contentType: request.headers['content-type'], sha256: request.headers['x-weftmate-sha256'],
          stream: request, expectedSize: lengthHeader === undefined ? undefined : Number(lengthHeader),
          display, authorize });
        return context.json(response, result.duplicate ? 200 : 201, result);
      }
      if (attachmentMatch && request.method === 'GET') {
        const display = url.search === '?variant=display';
        if (url.search && !display) throw failure('INVALID_REQUEST');
        const stored = await context.attachmentStores.get(ownerId).get(attachmentMatch[1], display);
        if (!context.syncStores.get(ownerId).references(attachmentMatch[1], stored.conversationId, stored.messageId) &&
            !context.commandReferencesOriginal(ownerId, stored.conversationId, stored.messageId, stored.meta)) {
          throw failure('NOT_FOUND', 404);
        }
        context.authenticate(request, 'sessions:read');
        response.writeHead(200, { 'content-type': stored.meta.contentType,
          'content-length': String(stored.meta.size), 'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...(!IMAGE_CONTENT_TYPES.has(stored.meta.contentType)
            ? { 'content-disposition': attachmentDisposition(stored.meta.name) } : {}) });
        await pipeline(createReadStream(stored.file, { start: stored.offset }), response);
        return;
      }
      if (pathname === '/personal/v1/sync/capabilities' && request.method === 'POST') {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'commands:write');
        if (current.via !== 'cookie' || !['password', 'cloud', 'desktop'].includes(current.device.authKind)) {
          throw failure('FORBIDDEN', 403);
        }
        const body = await context.readJson(request);
        if (plainObject(body) && Object.hasOwn(body, 'platform')) {
          exactKeys(body, ['platform', 'sharedConversations', 'accountModelTransfer'],
            ['platform', 'sharedConversations']);
          if (!['macos', 'ios', 'watchos'].includes(body.platform) ||
              body.sharedConversations !== 1 ||
              (body.accountModelTransfer !== undefined && body.accountModelTransfer !== 1)) {
            throw failure('INVALID_REQUEST');
          }
          // Apple has no Android build number. Persist 11/12 as server compatibility
          // levels so existing stores and gates remain readable by older releases.
          const level = body.accountModelTransfer === 1 ? 12 : 11;
          await context.serial(() => {
            const latest = context.authenticate(request, 'commands:write');
            if (latest.ownerId !== ownerId || latest.deviceId !== deviceId ||
                latest.via !== 'cookie' || !['password', 'cloud', 'desktop'].includes(latest.device.authKind)) {
              throw failure('UNAUTHORIZED', 401);
            }
            if (latest.device.syncCapabilities?.nativeVersionCode !== level) {
              return context.mutate(ownerId, (next) => {
                next.devices[deviceId].syncCapabilities = { sharedConversations: 1,
                  nativeVersionCode: level, declaredAt: new Date(context.timestamp()).toISOString() };
              });
            }
          });
          return context.json(response, 200, { deviceId, platform: body.platform, sharedConversations: 1,
            ...(level === 12 ? { accountModelTransfer: 1 } : {}) });
        }
        exactKeys(body, ['sharedConversations', 'nativeVersionCode'],
          ['sharedConversations', 'nativeVersionCode']);
        if (body.sharedConversations !== 1 || !Number.isSafeInteger(body.nativeVersionCode) ||
            body.nativeVersionCode < 11 || body.nativeVersionCode > 10_000) throw failure('INVALID_REQUEST');
        const prior = current.device.syncCapabilities;
        if (prior && prior.nativeVersionCode >= body.nativeVersionCode) {
          return context.json(response, 200, { deviceId, sharedConversations: 1,
            nativeVersionCode: prior.nativeVersionCode });
        }
        const recorded = await context.serial(() => context.mutate(ownerId, (next) => {
          const latest = context.authenticate(request, 'commands:write');
          if (latest.ownerId !== ownerId || latest.deviceId !== deviceId ||
              latest.via !== 'cookie' || !['password', 'cloud', 'desktop'].includes(latest.device.authKind)) {
            throw failure('UNAUTHORIZED', 401);
          }
          const existing = next.devices[deviceId].syncCapabilities;
          if (!existing || existing.nativeVersionCode < body.nativeVersionCode) {
            next.devices[deviceId].syncCapabilities = { sharedConversations: 1,
              nativeVersionCode: body.nativeVersionCode,
              declaredAt: new Date(context.timestamp()).toISOString() };
          }
          return next.devices[deviceId].syncCapabilities.nativeVersionCode;
        }));
        return context.json(response, 200, { deviceId, sharedConversations: 1,
          nativeVersionCode: recorded });
      }
      if (pathname === '/personal/v1/sync/events' && request.method === 'POST') {
        if (url.search) throw failure('INVALID_REQUEST');
        const body = await context.readJson(request, 256 * 1024);
        exactKeys(body, ['events'], ['events']);
        const accepted = await context.serial(async () => {
          const authorize = () => {
            const latest = context.authenticate(request, 'commands:write');
            if (latest.ownerId !== ownerId || latest.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
          };
          authorize();
          const store = context.syncStores.get(ownerId), before = store.watermark;
          const result = await store.append({ events: body.events, sourceDeviceId: deviceId, authorize,
            validateAttachment: (reference) => context.attachmentStores.get(ownerId).referenced(reference) });
          if (store.watermark > before) context.notifyPhoneSync(ownerId);
          return result;
        });
        return context.json(response, 200, accepted);
      }
      if (pathname === '/personal/v1/sync/events' && request.method === 'GET') {
        if ([...url.searchParams.keys()].some((key) => !['afterSeq', 'limit'].includes(key)) ||
            url.searchParams.getAll('afterSeq').length > 1 || url.searchParams.getAll('limit').length > 1) {
          throw failure('INVALID_REQUEST');
        }
        const afterText = url.searchParams.get('afterSeq') ?? '0';
        const limitText = url.searchParams.get('limit') ?? '100';
        if (!/^\d+$/.test(afterText) || !/^\d+$/.test(limitText)) throw failure('INVALID_REQUEST');
        return context.json(response, 200, { ...context.syncStores.get(ownerId).page({ afterSeq: Number(afterText), limit: Number(limitText) }),
          presence: { host:'online', bootId, startedAt, authorization:'active', runtime:hostRestarting?'restarting':'unknown' }, activity: context.activity.watermark(ownerId) });
      }
      const sharedConversationMatch = /^\/personal\/v1\/sync\/conversations\/([A-Za-z0-9_-]{1,128})\/shared$/.exec(pathname);
      if (sharedConversationMatch && request.method === 'GET') {
        if (url.search) throw failure('INVALID_REQUEST');
        return context.json(response, 200, context.conversationProjection(ownerId, sharedConversationMatch[1]));
      }
      const localTurnMatch = /^\/personal\/v1\/sync\/conversations\/([A-Za-z0-9_-]{1,128})\/local-turns(?:\/([A-Za-z0-9_-]{1,128})(?:\/(renew|finish))?)?$/.exec(pathname);
      if (localTurnMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const conversationId = localTurnMatch[1], turnId = localTurnMatch[2];
        const snapshot = context.conversationSnapshot(ownerId, conversationId);
        if (request.method === 'GET' && turnId && !localTurnMatch[3]) {
          const turn = state.conversationLocalTurns?.[turnId];
          if (!turn || turn.conversationId !== conversationId || turn.deviceId !== deviceId) {
            throw failure('NOT_FOUND', 404);
          }
          return context.json(response, 200, { turnId, state: context.localTurnState(snapshot, turn),
            expiresAt: turn.expiresAt, requestId: turn.requestId });
        }
        if (request.method === 'POST') {
          const body = await context.readJson(request);
          if (!turnId) exactKeys(body, ['requestId', 'turnId', 'sourceSyncEventId'],
            ['requestId', 'turnId', 'sourceSyncEventId']);
          else exactKeys(body, ['requestId'], ['requestId']);
          if (!REQUEST_ID.test(body.requestId ?? '') ||
              (!turnId && (!SYNC_EVENT_ID.test(body.turnId ?? '') ||
                !SYNC_EVENT_ID.test(body.sourceSyncEventId ?? ''))) ||
              (turnId && !SYNC_EVENT_ID.test(turnId))) throw failure('INVALID_REQUEST');
          const record = await context.serial(() => context.mutate(ownerId, (next) => {
            const current = context.authenticate(request, 'commands:write');
            if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
            const fresh = context.conversationSnapshot(ownerId, conversationId);
            next.conversationLocalTurns ??= {};
            const id = turnId ?? body.turnId;
            const existing = next.conversationLocalTurns[id];
            const now = new Date(context.timestamp()).toISOString();
            if (!turnId) {
              if (existing) {
                if (existing.conversationId !== conversationId || existing.deviceId !== deviceId ||
                    existing.requestId !== body.requestId ||
                    existing.sourceSyncEventId !== body.sourceSyncEventId) throw failure('REQUEST_CONFLICT', 409);
                return { turnId: id, state: context.localTurnState(fresh, existing),
                  expiresAt: existing.expiresAt, requestId: existing.requestId };
              }
              if (next.conversationBindings?.[conversationId]) throw failure('CONVERSATION_NOT_READY', 409);
              const source = fresh.events.find((event) => event.eventId === body.sourceSyncEventId);
              if (source?.kind !== 'message.created' || source.payload.role !== 'user' ||
                  source.sourceDeviceId !== deviceId || source.seq !== fresh.latestSeq ||
                  Object.values(next.conversationLocalTurns).some((item) =>
                    item.sourceSyncEventId === body.sourceSyncEventId) ||
                  Object.values(next.conversationLocalTurns).some((item) =>
                    item.requestId === body.requestId)) throw failure('CONVERSATION_NOT_READY', 409);
              if (Object.keys(next.conversationLocalTurns).length >= MAX_LOCAL_TURNS) {
                for (const [oldId, old] of Object.entries(next.conversationLocalTurns)) {
                  if (old.state === 'finished' && Date.parse(old.updatedAt) < context.timestamp() - 30 * 86_400_000) {
                    delete next.conversationLocalTurns[oldId];
                  }
                }
                if (Object.keys(next.conversationLocalTurns).length >= MAX_LOCAL_TURNS) {
                  throw failure('CAPACITY_LIMIT', 429);
                }
              }
              const other = Object.values(next.conversationLocalTurns).some((item) =>
                item.conversationId === conversationId && context.localTurnState(fresh, item) === 'running');
              if (other) throw failure('LOCAL_TURN_RUNNING', 409);
              const expiresAt = new Date(context.timestamp() + 60_000).toISOString();
              next.conversationLocalTurns[id] = { turnId: id, conversationId,
                ownerId, requestId: body.requestId, sourceSyncEventId: body.sourceSyncEventId,
                deviceId, state: 'running', createdAt: now, updatedAt: now, expiresAt };
              return { turnId: id, state: 'running', expiresAt, requestId: body.requestId };
            }
            if (!existing || existing.conversationId !== conversationId || existing.deviceId !== deviceId ||
                existing.requestId !== body.requestId) throw failure('NOT_FOUND', 404);
            const state = context.localTurnState(fresh, existing);
            if (localTurnMatch[3] === 'renew') {
              if (state !== 'running' || next.conversationBindings?.[conversationId]) {
                throw failure('LOCAL_TURN_UNCONFIRMED', 409);
              }
              existing.expiresAt = new Date(context.timestamp() + 60_000).toISOString();
              existing.updatedAt = now;
              return { turnId: id, state: 'running', expiresAt: existing.expiresAt,
                requestId: existing.requestId };
            }
            if (localTurnMatch[3] !== 'finish' || state !== 'finished') {
              throw failure('CONVERSATION_NOT_READY', 409);
            }
            existing.state = 'finished'; existing.updatedAt = now;
            return { turnId: id, state: 'finished', expiresAt: existing.expiresAt,
              requestId: existing.requestId };
          }));
          return context.json(response, 200, record);
        }
      }
      if (await context.scheduleOperations.handleHttp(request, response, url, ownerId)) return;
      if (await context.goalOperations.handleHttp(request, response, url, ownerId)) return;
      if (['/personal/v1/settings/personalization', '/personal/v1/settings/personalization/style'].includes(pathname)) return await handlePersonalization(context, request, response, url, ownerId);
      if (['/personal/v1/settings/notifications', '/personal/v1/settings/notifications/test'].includes(pathname)) return await handleNotificationSettings(context, request, response, url, ownerId);
      if (await handlePush(context, request, response, url, ownerId, deviceId)) return;
      if(pathname==='/personal/v1/daily-summaries'&&request.method==='GET'){
        if(url.search)throw failure('INVALID_REQUEST');context.authenticate(request,'sessions:read');await context.activity.dailyDigest.refresh(ownerId);
        return context.json(response,200,{items:Object.values(dailyDigestState(context.accountState(ownerId)).days).sort((a,b)=>b.day.localeCompare(a.day))});
      }
      if (await context.activity.handleHttp(request, response, url, ownerId, deviceId)) return;
      const suggestionsMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]{1,128})\/suggestions$/.exec(pathname);
      if (suggestionsMatch && ['POST', 'DELETE'].includes(request.method)) return await context.nextSuggestions.handle(request, response, url, ownerId, suggestionsMatch[1]);
      const thinkingMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/thinking$/.exec(pathname);
      if (thinkingMatch && ['GET', 'PATCH'].includes(request.method)) {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, request.method === 'PATCH' ? 'commands:write' : 'sessions:read');
        const sessionId = thinkingMatch[1], account = context.accountState(ownerId), session = account.sessions[sessionId];
        if (!session || session.deleting || session.archived || !['personal-remote', 'shared-chat'].includes(session.origin)) throw failure('SESSION_UNAVAILABLE', 404);
        const models = await context.callBackend(() => context.backend.listModels({ ownerId }));
        const selectedProfileId = session.pendingModelProfileId ?? session.modelProfileId;
        const supported = context.modelVisible(ownerId, selectedProfileId) && context.visibleModels(ownerId, models).find(row => row.id === selectedProfileId)?.deepThinking?.supported === true;
        if (request.method === 'PATCH') {
          const body = await context.readJson(request); exactKeys(body, ['enabled', 'effort'], []);
          const VALID_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh'];
          let nextEnabled, nextEffort;
          if (body.effort !== undefined) {
            if (typeof body.effort !== 'string' || !VALID_EFFORTS.includes(body.effort)) throw failure('INVALID_REQUEST');
            nextEffort = body.effort;
            nextEnabled = nextEffort !== 'off';
            if (body.enabled !== undefined && body.enabled !== nextEnabled) throw failure('INVALID_REQUEST');
          } else {
            if (typeof body.enabled !== 'boolean') throw failure('INVALID_REQUEST');
            nextEnabled = body.enabled;
            nextEffort = nextEnabled ? 'high' : 'off';
          }
          if (nextEnabled && !supported) throw failure('INVALID_REQUEST');
          await context.serial(() => context.mutate(ownerId, next => {
            context.authenticate(request, 'commands:write');
            const current = next.sessions[sessionId];
            if (!current || current.archived || current.deleting) throw failure('SESSION_UNAVAILABLE', 404);
            current.deepThinking = nextEnabled;
            current.thinkingEffort = nextEffort;
            const chat = chatForSession(next, sessionId);
            if (chat) { chat.deepThinking = nextEnabled; chat.thinkingEffort = nextEffort; }
          }));
        }
        const latestAccount = context.accountState(ownerId);
        const latestChat = chatForSession(latestAccount, sessionId);
        const latestSession = latestAccount.sessions[sessionId];
        const enabled = supported && (latestChat?.deepThinking ?? latestSession.deepThinking) === true;
        const storedEffort = latestChat?.thinkingEffort ?? latestSession.thinkingEffort;
        const effort = !enabled ? 'off' : (['low', 'medium', 'high', 'xhigh'].includes(storedEffort) ? storedEffort : 'high');
        return context.json(response, 200, { supported, enabled, effort });
      }
      if (pathname === '/personal/v1/execution-records' && request.method === 'GET') {
        context.authenticate(request, 'sessions:read');
        const records = executionRecords(context.accountState(ownerId), url.searchParams);
        try { const descriptions = await context.sessionOperations.describe(ownerId, [...new Set(records.items.map(row=>row.sessionId))]);
          for (const row of records.items) row.conversationName = context.accountState(ownerId).sessions[row.sessionId]?.title ?? descriptions.get(row.sessionId)?.title ?? row.conversationName;
        } catch { /* Keep the durable operation record readable while the computer reconnects. */ }
        return context.json(response, 200, records);
      }
      const modeMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/approval-mode$/.exec(pathname);
      if ((modeMatch || pathname === '/personal/v1/settings/approvals') && ['GET', 'PATCH'].includes(request.method)) {
        if (url.search) throw failure('INVALID_REQUEST');
        const approvalAuth = context.authenticate(request, request.method === 'PATCH' ? 'commands:write' : 'sessions:read');
        const sessionId = modeMatch?.[1], account = context.accountState(ownerId);
        if (sessionId && account.sessions[sessionId]?.origin !== 'personal-remote') throw failure('SESSION_UNAVAILABLE', 404);
        if (request.method === 'PATCH') {
          const body = await context.readJson(request);
          exactKeys(body, sessionId ? ['mode'] : ['mode', 'rules', 'secondOpinionEnabled', 'workSwitchMode', 'connector'], sessionId ? ['mode'] : []);
          if (body.connector !== undefined) {
            if (Object.keys(body).length !== 1) throw failure('INVALID_REQUEST');
            return context.json(response, 200, await connectorSettings(context, request, approvalAuth, body.connector));
          }
          if (body.secondOpinionEnabled !== undefined && typeof body.secondOpinionEnabled !== 'boolean') throw failure('INVALID_REQUEST');
          if (body.workSwitchMode !== undefined && !['seamless', 'ask'].includes(body.workSwitchMode)) throw failure('INVALID_REQUEST');
          if (body.rules && Object.keys(body.rules).some(connectorToolKey) && approvalAuth.device.authKind !== 'desktop') throw failure('FORBIDDEN', 403);
          if (!Object.keys(body).length || body.mode !== undefined && !APPROVAL_MODES.includes(body.mode) || body.rules !== undefined && !validPermissionRules(body.rules, { patch: true })) throw failure('INVALID_REQUEST');
          await context.serial(() => context.mutate(ownerId, next => {
            context.authenticate(request, 'commands:write');
            if (sessionId) {
              const currentMode = chatForSession(next, sessionId)?.approvalMode ?? next.sessions[sessionId].approvalMode ?? next.defaultApprovalMode ?? 'auto';
              if (body.mode === 'plan' && currentMode !== 'plan') next.sessions[sessionId].previousApprovalMode = currentMode;
              else if (body.mode !== 'plan') delete next.sessions[sessionId].previousApprovalMode;
              next.sessions[sessionId].approvalMode = body.mode;
              const chat = chatForSession(next, sessionId);
              if (chat) { chat.approvalMode = body.mode; chat.revision++; }
            }
            else {
              if (body.secondOpinionEnabled !== undefined) next.secondOpinionEnabled = body.secondOpinionEnabled;
              if (body.workSwitchMode !== undefined) next.workSwitchMode = body.workSwitchMode;
              if (body.rules !== undefined) next.permissionRules = mergePermissionRules(next.permissionRules, body.rules);
              if (body.mode === undefined) return;
              for (const session of Object.values(next.sessions)) session.approvalMode ??= next.defaultApprovalMode ?? 'auto';
              next.defaultApprovalMode = body.mode;
            }
          }));
        }
        const saved = context.accountState(ownerId);
        return context.json(response, 200, { mode: sessionId ? chatForSession(saved, sessionId)?.approvalMode ?? saved.sessions[sessionId].approvalMode ?? saved.defaultApprovalMode ?? 'auto'
          : saved.defaultApprovalMode ?? 'auto', ...(!sessionId ? { rules: saved.permissionRules ?? {}, types: PERMISSION_TYPES, secondOpinionEnabled: saved.secondOpinionEnabled !== false, workSwitchMode: saved.workSwitchMode ?? 'ask', ...await connectorSettings(context, request, approvalAuth) } : {}), ...(sessionId ? { allowedCategories: saved.sessions[sessionId].allowedApprovalCategories ?? [] } : {}) });
      }
      if (['/personal/v1/usage', '/personal/v1/settings/usage'].includes(pathname) && ['GET', 'PATCH'].includes(request.method)) {
        const settingsRoute = pathname.endsWith('/settings/usage');
        if (!settingsRoute && request.method !== 'GET') throw failure('NOT_FOUND', 404);
        context.authenticate(request, request.method === 'PATCH' ? 'account:manage' : 'sessions:read');
        if (settingsRoute && url.search || [...url.searchParams.keys()].some(key => !['month', 'sessionId', 'timeZone'].includes(key))) throw failure('INVALID_REQUEST');
        const sessionId = url.searchParams.get('sessionId');
        if (sessionId && !state.sessions[sessionId]) throw failure('SESSION_UNAVAILABLE', 404);
        if (!settingsRoute) return context.json(response, 200, context.usage.summary(ownerId, url.searchParams.get('month') ?? undefined, sessionId, url.searchParams.get('timeZone') ?? undefined));
        const catalog = modelProjection(await context.callBackend(() => context.backend.listModels({ ownerId })));
        if (request.method === 'PATCH') {
          const body = await context.readJson(request);
          if (body.profileId && !catalog.some(model => model.id === body.profileId && context.modelVisible(ownerId, model.id))) throw failure('MODEL_UNAVAILABLE', 409);
          context.authenticate(request, 'account:manage');
          await context.usage.configure(ownerId, body);
        }
        const settings = context.usage.settings(ownerId);
        const auth = context.authenticate(request, 'sessions:read');
        return context.json(response, 200, { ...settings, canManage: auth.via === 'cookie' && auth.device.scopes.includes('account:manage'),
          models: catalog.filter(model => context.modelVisible(ownerId, model.id)).map(model => ({ id: model.id, name: model.name, model: model.model,
            local: model.sourceKind === 'local', price: settings.prices[model.id] ?? defaultUsagePrice(model) })) });
      }
      if (pathname === '/personal/v1/settings/models' && ['GET', 'PATCH'].includes(request.method)) {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, request.method === 'PATCH' ? 'account:manage' : 'sessions:read');
        if (request.method === 'PATCH') {
          const body = await context.readJson(request);
          exactKeys(body, ['backgroundModelProfileId', 'defaultModelProfileId'], []);
          if (!Object.keys(body).length) throw failure('INVALID_REQUEST');
          const catalog = modelProjection(await context.callBackend(() => context.backend.listModels({ ownerId })));
          for (const key of Object.keys(body)) if (body[key] !== null && (!catalog.some(model => model.id === body[key] && model.configured) || !context.modelSelectable(ownerId, body[key]))) throw failure('MODEL_UNAVAILABLE', 409);
          await context.serial(() => context.mutate(ownerId, next => {
            context.authenticate(request, 'account:manage');
            for (const key of Object.keys(body)) {
              if (body[key] !== null && !context.modelSelectable(ownerId, body[key])) throw failure('MODEL_UNAVAILABLE', 409);
              next[key] = body[key];
              if (key === 'backgroundModelProfileId') delete next.backgroundModelFallback;
            }
          }));
          await context.memoryManager?.invalidateOwnerRoute?.(ownerId);
          if ('backgroundModelProfileId' in body) context.service.resetBackgroundFailures(ownerId);
        }
        return context.json(response, 200, { backgroundModelProfileId: context.accountState(ownerId).backgroundModelProfileId ?? null,
          backgroundModelFallback: context.accountState(ownerId).backgroundModelFallback ?? null,
          defaultModelProfileId: context.accountState(ownerId).defaultModelProfileId ?? null,
          currentChatModelProfileId: currentChatProfile(context.accountState(ownerId), id => context.modelSelectable(ownerId, id)) });
      }
      const restartMatch = /^\/personal\/v1\/system\/(model|host|memory)\/restart$/.exec(pathname);
      if ((pathname === '/personal/v1/system' && request.method === 'GET') ||
          (restartMatch && request.method === 'POST')) {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, restartMatch ? 'commands:write' : 'sessions:read');
        if (!context.systemManager) throw failure('CAPABILITY_UNAVAILABLE', 503);
        if (restartMatch) {
          if (!context.hostOwner(ownerId)) throw failure('FORBIDDEN', 403);
          exactKeys(await context.readJson(request), []);
          context.nextSuggestions.cancel(ownerId);
          if (restartMatch[1] === 'host') hostRestarting = true;
          try { await context.systemManager.restart(restartMatch[1], ownerId); }
          finally { hostRestarting = false; }
        }
        const value = await context.systemManager.status(ownerId);
        return context.json(response, 200, { ...value, backgroundModelFallback: context.accountState(ownerId).backgroundModelFallback ?? null, canRestart: context.hostOwner(ownerId) });
      }
      if (request.method === 'GET' && pathname === '/personal/v1/status') {
        if (url.search) throw failure('INVALID_REQUEST');
        // Runtime/model diagnostics failing must not hide a reachable authenticated host.
        const backendStatus = statusProjection(await withDeadline(() => context.callBackend(() => context.backend.getStatus({ ownerId })), 5000)
          .catch(() => ({ runtime:'unavailable', capabilities:{chat:{available:false,reasonCode:'RUNTIME_UNAVAILABLE'}} })));
        const memoryStatus = context.memoryManager ? await withDeadline(() => context.memoryManager.status(ownerId),1500)
          .catch(()=>({state:context.memoryManager.peek(ownerId)})) : { state: 'disabled' };
        backendStatus.modules.memory = context.memoryManager?.peek(ownerId) ?? 'disabled';
        if (!context.hostOwner(ownerId)) {
          const models = modelProjection(await context.callBackend(() => context.backend.listModels({ ownerId })))
            .filter((item) => context.modelSelectable(ownerId, item.id));
          if (!models.some((item) => item.configured)) {
            backendStatus.capabilities.chat = { available: false, reasonCode: 'MODEL_UNAVAILABLE' };
          }
          backendStatus.capabilities.desktopOpenApp = {
            available: false, reasonCode: 'CAPABILITY_UNAVAILABLE', appIds: [],
          };
          backendStatus.capabilities.naturalLanguageDesktop = {
            available: false, reasonCode: 'CAPABILITY_UNAVAILABLE',
          };
        }
        context.authenticate(request, 'sessions:read');
        return context.json(response, 200, {
          ...context.service.status(ownerId), hostName:hostName(),
          presence: presence(backendStatus),
          personalCapabilities: { workAndChat: 1, defaultWorkspace: 1, replyWait: typeof context.backend.waitForEvents === 'function' ? 1 : 0, replyStreaming: 1, sessionStatus: 1, nextSuggestions: typeof context.backend.modelCompletion === 'function' ? 1 : 0, library: 1, libraryPreview: 1, libraryDesktopActions: context.library.desktopAvailable ? 1 : 0, taskOverview: 1, scheduleEditing: typeof context.backend.schedules === 'function' ? 1 : 0, goals: typeof context.backend.goals === 'function' ? 1 : 0, activity: 1, activityChanges: 1, activityRead: 1, activityNotification: 1, notificationSettings: 1, pushRegistration: 1, temporaryChats: 1, chats: 1, chatTimeline: 1, chatSearch: 1, sideChats: 1, creationReceipt: 1, chatLifecycle: 1, chatResources: 1, modelServices: 1 },
          executionAccount: context.hostOwner(ownerId),
          executionAccountName: context.hostOwner(ownerId) ? null : context.executionAccountName(),
          sync: { available: true }, downloads: { android: (await context.androidPackageEntry()) !== null },
          backend: backendStatus, memory: { state: memoryStatus.state, inject: memoryStatus.capabilities?.inject === true,
            failedCorrectionCount: memoryStatus.failedCorrectionCount ?? 0, formationIssues: memoryStatus.formationIssues ?? [] },
          updates: await context.updateStatus(), nativeMinimumVersions: context.nativeMinimumVersions,
        });
      }
      const serviceMatch = /^\/personal\/v1\/model-services\/(model-service-[0-9a-f-]{36})(?:\/(refresh|select))?$/.exec(pathname);
      if (pathname === '/personal/v1/model-services' || pathname === '/personal/v1/model-services/check' || serviceMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const management = request.method !== 'GET';
        const current = context.authenticate(request, management ? 'account:manage' : 'sessions:read');
        if (management && (current.via !== 'cookie' || !['password', 'cloud', 'desktop'].includes(current.device.authKind))) throw failure('FORBIDDEN', 403);
        if (request.method === 'GET' && pathname === '/personal/v1/model-services') {
          await context.modelServices.list(ownerId);
          const catalog = await context.callBackend(() => context.backend.listModels({ ownerId }));
          const latest = context.authenticate(request, 'sessions:read');
          if (latest.ownerId !== ownerId) throw failure('UNAUTHORIZED', 401);
          // Directory refresh/selection can commit while the native catalog is
          // loading. Project all account-owned fields from its latest snapshot.
          const account = context.accountState(ownerId), root = context.rootState;
          return context.json(response, 200, {
            services: Object.values(account.modelServices ?? {}).filter(row => row.status === 'active').map(publicModelService),
            canManage: latest.via === 'cookie' && latest.device.scopes.includes('account:manage'),
            models: context.visibleModels(ownerId, catalog, account, root),
            modelSettings: { backgroundModelProfileId: account.backgroundModelProfileId ?? null,
              backgroundModelFallback: account.backgroundModelFallback ?? null,
              defaultModelProfileId: account.defaultModelProfileId ?? null,
              currentChatModelProfileId: currentChatProfile(account, id => context.modelSelectable(ownerId, id, account, root)) },
          });
        }
        if (!context.accountModelManager) throw failure('ACCOUNT_MODEL_UNAVAILABLE', 503);
        if (request.method === 'GET' && serviceMatch && !serviceMatch[2]) {
          const service = (await context.modelServices.list(ownerId)).find(row => row.serviceId === serviceMatch[1]);
          if (!service) throw failure('NOT_FOUND', 404);
          return context.json(response, 200, { service });
        }
        const body = await context.readJson(request, 64 * 1024);
        let value;
        if (request.method === 'POST' && pathname === '/personal/v1/model-services/check') value = await context.modelServices.check(ownerId, body);
        else if (request.method === 'POST' && pathname === '/personal/v1/model-services') value = await context.modelServices.configure(ownerId, body);
        else if (serviceMatch && request.method === 'PATCH' && !serviceMatch[2]) value = await context.modelServices.configure(ownerId, body, serviceMatch[1]);
        else if (serviceMatch && request.method === 'DELETE' && !serviceMatch[2]) value = await context.modelServices.remove(ownerId, serviceMatch[1], body);
        else if (serviceMatch && request.method === 'POST' && serviceMatch[2] === 'refresh') {
          exactKeys(body, [], []); value = { service: await context.modelServices.refresh(ownerId, serviceMatch[1]) };
        } else if (serviceMatch && request.method === 'POST' && serviceMatch[2] === 'select') value = await context.modelServices.select(ownerId, serviceMatch[1], body);
        else throw failure('NOT_FOUND', 404);
        context.authenticate(request, 'account:manage');
        return context.json(response, pathname === '/personal/v1/model-services' && request.method === 'POST' ? 201 : 200, value);
      }
      if (request.method === 'GET' && pathname === '/personal/v1/models') {
        if (url.search) throw failure('INVALID_REQUEST');
        return context.json(response, 200, { models: context.visibleModels(ownerId,
          await context.callBackend(() => context.backend.listModels({ ownerId }))) });
      }
      if (pathname === '/personal/v1/account/models' && request.method === 'GET') {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'sessions:read');
        return context.json(response, 200, { models: Object.values(state.accountModels ?? {})
          .filter((item) => item.status !== 'removed').map((item) => context.accountModelView(ownerId, item))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          canManage: current.via === 'cookie' && current.device.scopes.includes('account:manage') });
      }
      const modelOperationMatch = /^\/personal\/v1\/account\/models\/by-request\/([A-Za-z0-9_.:-]{1,128})$/.exec(pathname);
      if (modelOperationMatch && request.method === 'GET') {
        if (url.search || !REQUEST_ID.test(modelOperationMatch[1])) throw failure('INVALID_REQUEST');
        const operation = state.modelOperations?.[modelOperationMatch[1]];
        if (!operation) throw failure('NOT_FOUND', 404);
        if (operation.status === 'uncertain') await context.reconcileModelOperation(ownerId, operation.requestId);
        return context.json(response, 200, context.modelOperationResponse(ownerId,
          context.accountState(ownerId).modelOperations[operation.requestId]));
      }
      if (pathname === '/personal/v1/account/models/check' && request.method === 'POST') {
        if (url.search || !context.accountModelManager?.check) throw failure('CAPABILITY_UNAVAILABLE', 503);
        context.authenticate(request, 'account:manage');
        const body = await context.readJson(request, 12 * 1024);
        exactKeys(body, ['profileId', 'baseUrl', 'modelId', 'apiKey', 'sendTestMessage'], []);
        if (body.sendTestMessage !== undefined && typeof body.sendTestMessage !== 'boolean') throw failure('INVALID_REQUEST');
        if (body.modelId !== undefined && !ACCOUNT_MODEL_NAME_ID.test(body.modelId)) throw failure('INVALID_REQUEST');
        if (body.apiKey !== undefined && (typeof body.apiKey !== 'string' || !body.apiKey || body.apiKey.length > 4096)) throw failure('INVALID_REQUEST');
        if (body.profileId && !context.modelSelectable(ownerId, body.profileId)) throw failure('MODEL_UNAVAILABLE', 422);
        if (body.baseUrl !== undefined) {
          body.baseUrl = canonicalAccountBaseUrl(body.baseUrl);
          if (!body.baseUrl) throw failure('INVALID_REQUEST');
        }
        if (!body.profileId && (!body.baseUrl || !ACCOUNT_MODEL_NAME_ID.test(body.modelId ?? '') || typeof body.apiKey !== 'string' || !body.apiKey || body.apiKey.length > 4096)) throw failure('INVALID_REQUEST');
        const value = await context.accountModelManager.check({ ownerId, input: body });
        context.authenticate(request, 'account:manage');
        return context.json(response, 200, value);
      }
      const accountModelMatch = /^\/personal\/v1\/account\/models\/(account-model-[0-9a-f-]{36})(?:\/(test|stop-using|transfer))?$/.exec(pathname);
      if (accountModelMatch && request.method === 'GET' && !accountModelMatch[2]) {
        if (url.search) throw failure('INVALID_REQUEST');
        const record = state.accountModels?.[accountModelMatch[1]];
        if (!record) throw failure('NOT_FOUND', 404);
        return context.json(response, 200, { model: context.accountModelView(ownerId, record) });
      }
      if ((pathname === '/personal/v1/account/models' && request.method === 'POST') ||
          (accountModelMatch && ['PATCH', 'POST', 'DELETE'].includes(request.method))) {
        if (url.search || !context.accountModelManager) throw failure('ACCOUNT_MODEL_UNAVAILABLE', 503);
        const current = context.authenticate(request, 'account:manage');
        if (current.via !== 'cookie' || !['password', 'cloud', 'desktop'].includes(current.device.authKind)) {
          throw failure('FORBIDDEN', 403);
        }
        const action = !accountModelMatch ? 'create' : request.method === 'PATCH' ? 'update'
          : request.method === 'DELETE' ? 'remove' : accountModelMatch[2] === 'test' ? 'test'
            : accountModelMatch[2] === 'stop-using' ? 'stop_using'
              : accountModelMatch[2] === 'transfer' ? 'transfer' : null;
        if (!action) throw failure('NOT_FOUND', 404);
        const body = await context.readJson(request, action === 'create' || action === 'update' ? 12 * 1024 : MAX_BODY);
        if (action === 'create') exactKeys(body, ['requestId', 'name', 'baseUrl', 'modelId', 'apiKey', 'modelTier'],
          ['requestId', 'name', 'baseUrl', 'modelId', 'apiKey']);
        else if (action === 'update') exactKeys(body,
          ['requestId', 'expectedRevision', 'name', 'baseUrl', 'modelId', 'apiKey', 'modelTier'],
          ['requestId', 'expectedRevision']);
        else exactKeys(body, ['requestId', 'expectedRevision'], ['requestId', 'expectedRevision']);
        if (!REQUEST_ID.test(body.requestId ?? '') ||
            (action !== 'create' && (!Number.isSafeInteger(body.expectedRevision) ||
              body.expectedRevision < 1))) throw failure('INVALID_REQUEST');
        const accountModelId = action === 'create' ? null : accountModelMatch[1];
        if (context.interactionRequestIdUsed(state, body.requestId)) throw failure('REQUEST_CONFLICT', 409);
        const prior = state.modelOperations?.[body.requestId];
        if (action === 'transfer') {
          if (prior) throw failure('REQUEST_CONFLICT', 409);
          const record = state.accountModels?.[accountModelId];
          if (!record) throw failure('NOT_FOUND', 404);
          if (record.status !== 'active' || record.revision !== body.expectedRevision) {
            throw failure('ACCOUNT_MODEL_REVISION_CHANGED', 409);
          }
          if (current.device.syncCapabilities?.nativeVersionCode < 12 ||
              current.device.syncCapabilities?.sharedConversations !== 1) throw failure('FORBIDDEN', 403);
          const profileId = record.revisions[String(record.runtimeRevision)].profileId;
          if (record.ownerId !== ownerId || !context.modelVisible(ownerId, profileId)) {
            throw failure('ACCOUNT_MODEL_UNAVAILABLE', 409);
          }
          const secret = await context.accountModelManager.readSecret({ ownerId, profileId });
          const latest = context.authenticate(request, 'account:manage');
          const newest = context.accountState(ownerId).accountModels?.[accountModelId];
          if (latest.ownerId !== ownerId || latest.deviceId !== deviceId ||
              latest.via !== 'cookie' || !['password', 'cloud', 'desktop'].includes(latest.device.authKind) ||
              latest.device.authEpoch !== current.device.authEpoch ||
              latest.device.syncCapabilities?.nativeVersionCode < 12 ||
              newest?.ownerId !== ownerId || newest.status !== 'active' ||
              newest.revision !== body.expectedRevision ||
              newest.revisions[String(newest.runtimeRevision)]?.profileId !== profileId ||
              !context.modelVisible(ownerId, profileId) ||
              typeof secret !== 'string' || !secret) throw failure('ACCOUNT_MODEL_UNAVAILABLE', 409);
          return context.json(response, 200, { model: context.accountModelView(ownerId,
            context.accountState(ownerId).accountModels[accountModelId]), apiKey: secret });
        }
        const priorModel = accountModelId ? state.accountModels?.[accountModelId] : null;
        if (accountModelId && !priorModel) throw failure('NOT_FOUND', 404);
        let name = body.name, baseUrl = body.baseUrl, modelId = body.modelId, modelTier = body.modelTier;
        if (action === 'create' || action === 'update') {
          if (action === 'update' && !['name', 'baseUrl', 'modelId', 'apiKey', 'modelTier'].some((key) =>
            Object.hasOwn(body, key))) throw failure('INVALID_REQUEST');
          name = action === 'create' || body.name !== undefined ? body.name : priorModel.name;
          baseUrl = canonicalAccountBaseUrl(action === 'create' || body.baseUrl !== undefined
            ? body.baseUrl : priorModel.revisions[String(priorModel.runtimeRevision)].baseUrl);
          modelId = action === 'create' || body.modelId !== undefined
            ? body.modelId : priorModel.revisions[String(priorModel.runtimeRevision)].modelId;
          if (typeof modelId !== 'string' || !ACCOUNT_MODEL_NAME_ID.test(modelId)) throw failure('INVALID_REQUEST');
          modelId = canonicalProviderModelId(baseUrl, modelId);
          modelTier = body.modelTier ?? (action === 'update'
            ? priorModel.revisions[String(priorModel.runtimeRevision)].modelTier : undefined);
          if (body.modelTier !== undefined && !['auto', 'local', 'cloud'].includes(body.modelTier)) {
            throw failure('INVALID_REQUEST');
          }
          if (typeof name !== 'string' || !name.trim() || name.length > 120 ||
              !baseUrl || typeof modelId !== 'string' || !ACCOUNT_MODEL_NAME_ID.test(modelId) ||
              (body.apiKey !== undefined && (typeof body.apiKey !== 'string' ||
                !body.apiKey || body.apiKey.length > 4096))) throw failure('INVALID_REQUEST');
          if (action === 'create' && !body.apiKey) throw failure('ACCOUNT_MODEL_SECRET_REQUIRED', 400);
          if (action === 'update' && body.baseUrl !== undefined &&
              baseUrl !== priorModel.revisions[String(priorModel.runtimeRevision)].baseUrl &&
              body.apiKey === undefined) throw failure('ACCOUNT_MODEL_SECRET_REQUIRED', 400);
        }
        const hash = digest(JSON.stringify({ action, accountModelId,
          request: action === 'create' || action === 'update'
            ? Object.fromEntries(['requestId', 'expectedRevision', 'name', 'baseUrl', 'modelId', 'apiKey', 'modelTier']
              .filter((key) => Object.hasOwn(body, key))
              .map((key) => [key, key === 'baseUrl' ? canonicalAccountBaseUrl(body[key]) : body[key]]))
            : { requestId: body.requestId, expectedRevision: body.expectedRevision } }));
        if (prior) {
          if (prior.kind !== action || prior.accountModelId !== accountModelId && accountModelId !== null ||
              prior.payloadHash !== hash) throw failure('REQUEST_CONFLICT', 409);
          return context.json(response, ['pending', 'applying'].includes(prior.status) ? 202 : 200,
            context.modelOperationResponse(ownerId, prior));
        }
        if (Object.values(state.commands).some((item) => item.requestId === body.requestId) ||
            state.projectOperations?.[body.requestId]) throw failure('REQUEST_CONFLICT', 409);
        if (priorModel && (priorModel.revision !== body.expectedRevision ||
            !(action === 'remove' ? ['active', 'stopped', 'failed'].includes(priorModel.status)
              : priorModel.status === 'active'))) {
          throw failure('ACCOUNT_MODEL_REVISION_CHANGED', 409);
        }
        if (accountModelId && Object.values(state.modelOperations ?? {}).some((item) =>
          item.accountModelId === accountModelId &&
          ['pending', 'applying', 'uncertain'].includes(item.status))) {
          throw failure('ACCOUNT_MODEL_BUSY', 409);
        }
        const newId = accountModelId ?? `account-model-${randomUUID()}`;
        const currentRuntime = priorModel?.revisions[String(priorModel.runtimeRevision)];
        const routeChange = action === 'create' || action === 'update' &&
          (baseUrl !== currentRuntime.baseUrl || modelId !== currentRuntime.modelId || modelTier !== currentRuntime.modelTier || body.apiKey !== undefined);
        const target = routeChange ? {
          runtimeRevision: action === 'create' ? 1 : priorModel.runtimeRevision + 1,
          profileId: privateProfileId(ownerId, newId,
            action === 'create' ? 1 : priorModel.runtimeRevision + 1),
          baseUrl, modelId, name, ...(modelTier !== undefined ? { modelTier } : {}), routeFingerprint: modelRouteFingerprint(
            openAICompatibleEndpoint(baseUrl, 'chat/completions').href, modelId),
          ...(currentRuntime?.interfaceType ? { interfaceType: currentRuntime.interfaceType } : {}),
          ...(currentRuntime?.deepThinking && baseUrl === currentRuntime.baseUrl && modelId === currentRuntime.modelId ? { deepThinking: currentRuntime.deepThinking } : {}),
        } : null;
        const stageRef = body.apiKey !== undefined
          ? `pending-model-${digest(`${ownerId}|${body.requestId}|${hash}`).slice(0, 48)}` : null;
        if (stageRef) await context.accountModelManager.stageSecret({ ownerId, stageRef, apiKey: body.apiKey });
        const operation = await context.serial(() => context.mutate(ownerId, (next) => {
          const latest = context.authenticate(request, 'account:manage');
          if (latest.ownerId !== ownerId || latest.deviceId !== deviceId || latest.via !== 'cookie') {
            throw failure('UNAUTHORIZED', 401);
          }
          next.accountModels ??= {}; next.modelOperations ??= {};
          if (context.interactionRequestIdUsed(next, body.requestId)) throw failure('REQUEST_CONFLICT', 409);
          const existing = next.modelOperations[body.requestId];
          if (existing) {
            if (existing.payloadHash !== hash || existing.kind !== action) throw failure('REQUEST_CONFLICT', 409);
            return existing;
          }
          if (Object.keys(next.modelOperations).length >= 1000 ||
              (action === 'create' && (Object.keys(next.accountModels).length >= 1000 ||
                Object.values(next.accountModels).filter((item) => item.status !== 'removed').length >= 100))) {
            throw failure('CAPACITY_LIMIT', 429);
          }
          const found = accountModelId ? next.accountModels[accountModelId] : null;
          if (accountModelId && (!found ||
              !(action === 'remove' ? ['active', 'stopped', 'failed'].includes(found.status)
                : found.status === 'active') ||
              found.revision !== body.expectedRevision)) throw failure('ACCOUNT_MODEL_REVISION_CHANGED', 409);
          if (accountModelId && Object.values(next.modelOperations).some((item) =>
            item.accountModelId === accountModelId &&
            ['pending', 'applying', 'uncertain'].includes(item.status))) {
            throw failure('ACCOUNT_MODEL_BUSY', 409);
          }
          const now = new Date(context.timestamp()).toISOString();
          if (action === 'create') next.accountModels[newId] = { accountModelId: newId,
            ownerId, revision: 1, runtimeRevision: 1, name, status: 'pending',
            revisions: { '1': { revision: 1, profileId: target.profileId,
              baseUrl, modelId, ...(modelTier !== undefined ? { modelTier } : {}), routeFingerprint: target.routeFingerprint, createdAt: now } },
            createdAt: now, updatedAt: now };
          const saved = { ownerId, requestId: body.requestId, kind: action,
            accountModelId: newId, payloadHash: hash, status: 'pending',
            ...(body.expectedRevision ? { expectedRevision: body.expectedRevision } : {}),
            ...(target ? { target } : {}), ...(stageRef ? { stageRef } : {}),
            ...(action === 'update' ? { name } : {}),
            ...(currentRuntime && target ? { previousProfileId: currentRuntime.profileId } : {}),
            createdAt: now, updatedAt: now };
          next.modelOperations[body.requestId] = saved;
          return saved;
        }));
        context.scheduleModelOperation(ownerId, operation.requestId);
        return context.json(response, 202, context.modelOperationResponse(ownerId, operation));
      }
      if (request.method === 'GET' && pathname === '/personal/v1/projects') {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'sessions:read');
        return context.json(response, 200, { projects: Object.values(state.projects ?? {}).filter(project => !project.removed).map(project => ({ ...publicProject(project),
            ...(request.headers['x-weftmate-desktop'] === context.libraryDesktopToken ? {rootPath:project.rootPath} : {}) }))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          canManage: context.hostOwner(ownerId) && current.via === 'cookie' && current.device.scopes.includes('account:manage') });
      }
      if (await handleWorkspaceFiles(context, request, response, ownerId, url)) return;
      if (request.method === 'GET' && pathname === '/personal/v1/workspaces/browser') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'sessions:read');
        const readerStatus = context.hostOwner(ownerId) ? context.browserReader?.status() : null;
        return context.json(response, 200, { available: readerStatus?.available === true,
          hostId: state.hostId, workspaceKind: 'browser',
          ...(readerStatus?.lastFailure ? { reasonCode: readerStatus.lastFailure } : {}) });
      }
      if (request.method === 'POST' && pathname === '/personal/v1/projects/ensure-default') {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'sessions:read');
        if (!context.hostOwner(ownerId)) throw failure('FORBIDDEN', 403);
        const existingList = Object.values(state.projects ?? {}).filter(p => p && !p.revoked && !p.removed);
        const existingDefault = existingList.find(p => p.isDefaultWorkspace === true);
        if (existingDefault) {
          return context.json(response, 200, { project: publicProject(existingDefault), created: false });
        }
        const defaultDir = (context.defaultWorkspaceResolver ?? ensureDefaultWorkspaceDir)();
        const normDefault = defaultDir.replace(/[\\/]+$/, '').toLowerCase();
        const existingByPath = existingList.find(p => String(p.rootPath || '').replace(/[\\/]+$/, '').toLowerCase() === normDefault);
        if (existingByPath) {
          const updated = await context.serial(() => context.mutate(ownerId, (next) => {
            const target = next.projects?.[existingByPath.projectId];
            if (!target || target.revoked) return null;
            target.isDefaultWorkspace = true;
            if (target.permission !== 'write') target.permission = 'write';
            return publicProject(target);
          }));
          if (updated) return context.json(response, 200, { project: updated, created: false });
        }
        const inspected = await (context.projectRootInspector ?? inspectProjectRoot)(defaultDir);
        const project = await context.serial(() => context.mutate(ownerId, (next) => {
          const latest = context.authenticate(request, 'sessions:read');
          if (latest.ownerId !== ownerId || latest.deviceId !== current.deviceId || !context.hostOwner(ownerId)) {
            throw failure('UNAUTHORIZED', 401);
          }
          next.projects ??= {};
          const already = Object.values(next.projects).find(p => p && !p.revoked && !p.removed &&
            (p.isDefaultWorkspace === true || String(p.rootPath || '').replace(/[\\/]+$/, '').toLowerCase() === normDefault));
          if (already) {
            already.isDefaultWorkspace = true;
            return publicProject(already);
          }
          const projectId = `project-${randomUUID()}`;
          const now = new Date(context.timestamp()).toISOString();
          next.projects[projectId] = {
            projectId, ownerId, name: '默认工作区', ...inspected,
            instructions: '', permission: 'write', isDefaultWorkspace: true,
            fileSecret: randomBytes(32).toString('hex'), revision: 1, revoked: false,
            createdAt: now, updatedAt: now, files: {},
          };
          return publicProject(next.projects[projectId]);
        }));
        return context.json(response, 200, { project, created: true });
      }
      if (request.method === 'POST' && pathname === '/personal/v1/projects') {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'account:manage');
        if (!context.hostOwner(ownerId)) throw failure('FORBIDDEN', 403);
        const body = await context.readJson(request);
        exactKeys(body, ['requestId', 'name', 'rootPath', 'instructions', 'permission'], ['requestId', 'name', 'rootPath']);
        if (current.via === 'cookie' && request.headers['sec-fetch-site'] &&
            request.headers['x-weftmate-desktop'] !== context.libraryDesktopToken) throw failure('PROJECT_NATIVE_SELECTION_REQUIRED', 403);
        const settings = projectSettings(body);
        if (!REQUEST_ID.test(body.requestId ?? '') || !validProjectName(body.name)) throw failure('INVALID_REQUEST');
        const hash = digest(JSON.stringify({ name: body.name, rootPath: body.rootPath,
          ...(body.instructions !== undefined ? { instructions: body.instructions } : {}),
          ...(body.permission !== undefined ? { permission: body.permission } : {}) }));
        if (context.interactionRequestIdUsed(state, body.requestId)) throw failure('REQUEST_CONFLICT', 409);
        const prior = state.projectOperations?.[body.requestId];
        if (prior) {
          if (prior.kind !== 'register' || prior.payloadHash !== hash) throw failure('REQUEST_CONFLICT', 409);
          return context.json(response, 200, { project: publicProject(state.projects[prior.projectId]) });
        }
        const inspected = await (context.projectRootInspector ?? inspectProjectRoot)(body.rootPath);
        const project = await context.serial(() => context.mutate(ownerId, (next) => {
          const latest = context.authenticate(request, 'account:manage');
          if (latest.ownerId !== ownerId || latest.deviceId !== current.deviceId || !context.hostOwner(ownerId)) {
            throw failure('UNAUTHORIZED', 401);
          }
          next.projects ??= {}; next.projectOperations ??= {};
          if (context.interactionRequestIdUsed(next, body.requestId)) throw failure('REQUEST_CONFLICT', 409);
          const existing = next.projectOperations[body.requestId];
          if (existing) {
            if (existing.kind !== 'register' || existing.payloadHash !== hash) throw failure('REQUEST_CONFLICT', 409);
            return publicProject(next.projects[existing.projectId]);
          }
          if (Object.keys(next.projects).length >= MAX_PROJECTS || Object.keys(next.projectOperations).length >= 500 ||
              Object.values(next.commands).some((command) => command.requestId === body.requestId)) {
            throw failure('CAPACITY_LIMIT', 429);
          }
          const projectId = `project-${randomUUID()}`;
          const now = new Date(context.timestamp()).toISOString();
          next.projects[projectId] = { projectId, ownerId, name: body.name, ...inspected,
            instructions: '', permission: 'read-only', ...settings,
            fileSecret: randomBytes(32).toString('hex'), revision: 1, revoked: false,
            createdAt: now, updatedAt: now, files: {} };
          next.projectOperations[body.requestId] = { kind: 'register', projectId, payloadHash: hash, at: now };
          return publicProject(next.projects[projectId]);
        }));
        return context.json(response, 201, { project });
      }
      const projectSettingsMatch = /^\/personal\/v1\/projects\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (projectSettingsMatch && ['PATCH', 'DELETE'].includes(request.method)) {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'account:manage');
        if (!context.hostOwner(ownerId)) throw failure('FORBIDDEN', 403);
        const body = await context.readJson(request);
        // Changing folder ownership uses the native picker, just like registration.
        if (body?.rootPath !== undefined && request.headers['x-weftmate-desktop'] !== context.libraryDesktopToken)
          throw failure('PROJECT_NATIVE_SELECTION_REQUIRED', 403);
        return context.json(response, 200, await createProjectOperations(context)(ownerId, projectSettingsMatch[1], request.method, body, () => {
          const latest = context.authenticate(request, 'account:manage');
          if (latest.ownerId !== ownerId || latest.deviceId !== current.deviceId) throw failure('UNAUTHORIZED', 401);
        }));
      }
      const projectRevokeMatch = /^\/personal\/v1\/projects\/([A-Za-z0-9_-]+)\/revoke$/.exec(pathname);
      if (request.method === 'POST' && projectRevokeMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const current = context.authenticate(request, 'account:manage');
        if (!context.hostOwner(ownerId)) throw failure('FORBIDDEN', 403);
        const projectId = id(projectRevokeMatch[1]);
        const body = await context.readJson(request);
        exactKeys(body, ['requestId'], ['requestId']);
        if (!REQUEST_ID.test(body.requestId ?? '')) throw failure('INVALID_REQUEST');
        const project = await context.serial(() => context.mutate(ownerId, (next) => {
          const latest = context.authenticate(request, 'account:manage');
          if (latest.ownerId !== ownerId || latest.deviceId !== current.deviceId || !context.hostOwner(ownerId)) {
            throw failure('UNAUTHORIZED', 401);
          }
          const found = next.projects?.[projectId];
          if (!found) throw failure('NOT_FOUND', 404);
          next.projectOperations ??= {};
          const hash = digest(projectId);
          if (context.interactionRequestIdUsed(next, body.requestId)) throw failure('REQUEST_CONFLICT', 409);
          const prior = next.projectOperations[body.requestId];
          if (prior) {
            if (prior.kind !== 'revoke' || prior.projectId !== projectId || prior.payloadHash !== hash) {
              throw failure('REQUEST_CONFLICT', 409);
            }
            return publicProject(found);
          }
          if (found.revoked) throw failure('PROJECT_REVOKED', 409);
          if (Object.keys(next.projectOperations).length >= 500 ||
              Object.values(next.commands).some((command) => command.requestId === body.requestId)) {
            throw failure('CAPACITY_LIMIT', 429);
          }
          const now = new Date(context.timestamp()).toISOString();
          found.revoked = true; found.revision++; found.revokedAt = now; found.updatedAt = now;
          next.projectOperations[body.requestId] = { kind: 'revoke', projectId, payloadHash: hash, at: now };
          return publicProject(found);
        }));
        return context.json(response, 200, { project });
      }
      const modelMatch = /^\/personal\/v1\/models\/([A-Za-z0-9._-]+)\/(verify|chat\/completions)$/.exec(pathname);
      if (request.method === 'POST' && modelMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const profileId = modelProfileId(modelMatch[1]);
        if (!context.modelSelectable(ownerId, profileId)) throw failure('MODEL_UNAVAILABLE', 422);
        if (modelMatch[2] === 'verify') {
          if (typeof context.backend.verifyModelProfile !== 'function') throw failure('CAPABILITY_UNAVAILABLE', 503);
          exactKeys(await context.readJson(request), [], []);
          context.authenticate(request, 'commands:write');
          let value;
          try { value = await context.callBackend(() => context.backend.verifyModelProfile(profileId, ownerId)); }
          catch (error) { throw error?.code === 'MODEL_UNAVAILABLE'
            ? failure('MODEL_UNAVAILABLE', 422) : error; }
          if (!plainObject(value)) throw failure('BACKEND_UNAVAILABLE', 503);
          return context.json(response, 200, value);
        }
        if (typeof context.backend.modelCompletion !== 'function') throw failure('CAPABILITY_UNAVAILABLE', 503);
        const body = canonicalCompletion(await context.readJson(request, 256 * 1024));
        const current = context.authenticate(request, 'commands:write');
        if (current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        const controller = new AbortController();
        const disconnected = () => controller.abort();
        const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
        const authWatch = setInterval(() => {
          try { context.authenticate(request, 'commands:write'); }
          catch { controller.abort(); }
        }, 1000);
        response.once('close', disconnected);
        try {
          let upstream;
          const model = (await context.backend.listModels({ ownerId })).find(row => row.id === profileId);
          const requestId = await context.usage.begin(ownerId, { profileId, model });
          try {
            upstream = await context.backend.modelCompletion({ profileId, body, signal: controller.signal, ownerId });
            upstream = await usageResponse(upstream, value => context.usage.finish(ownerId, requestId, value));
          }
          catch (error) { await context.usage.finish(ownerId, requestId, null); throw error?.code === 'MODEL_UNAVAILABLE'
            ? failure('MODEL_UNAVAILABLE', 422) : error; }
          if (controller.signal.aborted || !upstream?.ok || !upstream.body) throw failure('BACKEND_UNAVAILABLE', 503);
          if (!body.stream) {
            const raw = await boundedUpstreamBody(upstream, MODEL_JSON_MAX);
            let value;
            try { value = JSON.parse(raw); } catch { throw failure('BACKEND_UNAVAILABLE', 503); }
            let projected;
            try { projected = projectCompletion(value); }
            catch { throw failure('BACKEND_UNAVAILABLE', 503); }
            return context.json(response, 200, projected);
          }
          if (!/^text\/event-stream(?:\s*;|$)/i.test(upstream.headers?.get?.('content-type') ?? '')) {
            throw failure('BACKEND_UNAVAILABLE', 503);
          }
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no' });
          let bytes = 0;
          let tail = '';
          for await (const part of upstream.body) {
            if (controller.signal.aborted) throw failure('SERVICE_UNAVAILABLE', 503);
            bytes += part.byteLength;
            if (bytes > MODEL_SSE_MAX) throw failure('BACKEND_UNAVAILABLE', 503);
            tail = (tail + Buffer.from(part).toString('utf8')).slice(-256);
            await writeStreamPart(response, part);
          }
          if (!tail.includes('data: [DONE]')) throw failure('BACKEND_UNAVAILABLE', 503);
          response.end();
          return;
        } finally {
          clearTimeout(timer);
          clearInterval(authWatch);
          response.off('close', disconnected);
          controller.abort();
        }
      }
      if (request.method === 'GET' && pathname === '/personal/v1/chats/main') {
        if (url.search) throw failure('INVALID_REQUEST');
        return context.json(response, 200, await context.chats.main(ownerId));
      }
      if (request.method === 'GET' && pathname === '/personal/v1/chats') {
        return context.json(response, 200, await context.chats.list(ownerId, url.searchParams));
      }
      const chatTimelineMatch = /^\/personal\/v1\/chats\/([A-Za-z0-9_-]+)\/(events|changes|dates|locate|search)$/.exec(pathname);
      if (request.method === 'GET' && chatTimelineMatch) {
        const waitText = url.searchParams.get('waitMs'), liveText = url.searchParams.get('liveRevision');
        const accountText = url.searchParams.get('accountRevision');
        if (waitText !== null && (chatTimelineMatch[2] !== 'changes' || !/^\d+$/.test(waitText) ||
            Number(waitText) < 1 || Number(waitText) > 30000 || !/^\d+$/.test(liveText ?? '') ||
            typeof context.backend.waitForEvents !== 'function') ||
            accountText !== null && (!/^\d+$/.test(accountText) || chatTimelineMatch[2] !== 'changes')) throw failure('INVALID_REQUEST');
        url.searchParams.delete('accountRevision');
        if (waitText !== null) { url.searchParams.delete('waitMs'); url.searchParams.delete('liveRevision'); }
        // Register cancellation before reconcile/query: a close during the first
        // native read must never create an ownerless waiter afterward.
        const controller = new AbortController();
        const abort = () => controller.abort();
        response.on('close', abort);
        context.closingSignal.addEventListener('abort', abort, { once: true });
        try {
          if (response.destroyed) return;
          if (context.closing) throw failure('SERVICE_CLOSING', 503);
          const revision = context.accountRevisionFor(ownerId);
          const chatId = chatTimelineMatch[1], action = chatTimelineMatch[2];
          // Query the response snapshot before deciding whether it can wait.
          let result = await context.chatTimeline.query(ownerId, chatId, action, url.searchParams);
          if (response.destroyed) return;
          if (context.closing) throw failure('SERVICE_CLOSING', 503);
          let waitOutcome = 'snapshot';
          const accountChanged = accountText !== null && Number(accountText) !== revision;
          // Only an unchanged response can enter a long wait; its own native
          // watermarks and account revision are passed into the registration.
          if (waitText !== null && !accountChanged && !result.hasMore && !result.upserts.length &&
              !result.removals.length && result.liveRevision === Number(liveText) && !controller.signal.aborted) {
            waitOutcome = await context.chatTimeline.waitForChange(ownerId, chatId, revision,
              Number(waitText), controller.signal, result);
            if (response.destroyed) return;
            if (context.closing) throw failure('SERVICE_CLOSING', 503);
            if (controller.signal.aborted) return;
            // Requery facts after wake; never return pre-wait authorization.
            result = await context.chatTimeline.query(ownerId, chatId, action, url.searchParams);
          } else if (accountChanged) waitOutcome = 'changed';
          const accountChanges = ['events', 'changes'].includes(action) ? await context.accountChanges(ownerId, controller.signal) : undefined;
          if (response.destroyed) return;
          if (context.closing) throw failure('SERVICE_CLOSING', 503);
          const current = context.authenticate(request, 'sessions:read');
          if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
          // The catalog can finish after erasure/deletion. Validate the final
          // body generation synchronously, with no asynchronous work afterward.
          const chat = context.chats.requireChat(ownerId, chatId);
          if (result.contentRevision !== undefined && chat.contentRevision !== result.contentRevision)
            throw failure('CURSOR_RESET_REQUIRED', 409);
          return context.json(response, 200, { ...result, ...(accountChanges ? { accountChanges } : {}),
            ...(waitText !== null ? { waitOutcome } : {}) });
        } finally {
          // Clean both cancellation sources even if the first query rejects.
          controller.abort();
          response.off('close', abort);
          context.closingSignal.removeEventListener('abort', abort);
        }
      }
      const chatMatch = /^\/personal\/v1\/chats\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (request.method === 'PATCH' && chatMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'commands:write');
        const body = await context.readJson(request); exactKeys(body, ['approvalMode'], ['approvalMode']);
        if (!APPROVAL_MODES.includes(body.approvalMode)) throw failure('INVALID_REQUEST');
        await context.serial(() => context.mutate(ownerId, next => {
          context.authenticate(request, 'commands:write');
          const chat = context.chats.requireChat(ownerId, chatMatch[1]);
          const segment = next.chatIdentity.segments[chat.activeSegmentId];
          if (segment && next.sessions[segment.sessionId]?.origin !== 'personal-remote') throw failure('SESSION_UNAVAILABLE', 404);
          const currentMode = next.chatIdentity.chats[chat.chatId].approvalMode ?? (segment ? next.sessions[segment.sessionId]?.approvalMode : undefined) ?? next.defaultApprovalMode ?? 'auto';
          next.chatIdentity.chats[chat.chatId].approvalMode = body.approvalMode;
          next.chatIdentity.chats[chat.chatId].revision++;
          if (segment) {
            if (body.approvalMode === 'plan' && currentMode !== 'plan') next.sessions[segment.sessionId].previousApprovalMode = currentMode;
            else if (body.approvalMode !== 'plan') delete next.sessions[segment.sessionId].previousApprovalMode;
            next.sessions[segment.sessionId].approvalMode = body.approvalMode;
          }
        }));
        return context.json(response, 200, { chat: await context.chats.view(ownerId, chatMatch[1]) });
      }
      if (request.method === 'GET' && chatMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        return context.json(response, 200, { chat: await context.chats.view(ownerId, chatMatch[1]) });
      }
      const sessionChatMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/chat$/.exec(pathname);
      if (request.method === 'GET' && sessionChatMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        return context.json(response, 200, context.chats.resolveSession(ownerId, sessionChatMatch[1]));
      }
      const chatMetadataMatch = /^\/personal\/v1\/chats\/([A-Za-z0-9_-]+)\/metadata$/.exec(pathname);
      if (chatMetadataMatch && request.method === 'PATCH') {
        if (url.search) throw failure('INVALID_REQUEST');
        if (context.chats.requireChat(ownerId, chatMetadataMatch[1]).kind === 'side') return context.json(response, 200,
          await context.chatLifecycle.write(ownerId, chatMetadataMatch[1], 'metadata', await context.readJson(request, 2048), () => context.authenticate(request, 'commands:write')));
        return context.json(response, 200, await context.chats.metadata(ownerId, chatMetadataMatch[1], await context.readJson(request, 2048)));
      }
      const logicalRead = /^\/personal\/v1\/chats\/([A-Za-z0-9_-]+)\/(resources|forget-preview)$/.exec(pathname);
      if (request.method === 'GET' && logicalRead) {
        if (logicalRead[2] === 'forget-preview') {
          if (url.search) throw failure('INVALID_REQUEST');
          const auth = context.authenticate(request, 'account:manage');
          if (auth.via !== 'cookie') throw failure('FORBIDDEN', 403);
          return context.json(response, 200, await context.chatLifecycle.preview(ownerId, logicalRead[1]));
        }
        return context.json(response, 200, await context.chatLifecycle.resources(ownerId, logicalRead[1], url.searchParams));
      }
      const logicalArchive = /^\/personal\/v1\/chats\/([A-Za-z0-9_-]+)\/(archive|unarchive)$/.exec(pathname);
      if (request.method === 'DELETE' && chatMatch || request.method === 'POST' && logicalArchive) {
        if (url.search) throw failure('INVALID_REQUEST');
        const target = chatMatch?.[1] ?? logicalArchive[1], action = chatMatch ? 'delete' : logicalArchive[2];
        if (context.accountState(ownerId).chatIdentity.chats[target]?.kind === 'main') throw failure('MAIN_CHAT_PROTECTED', 409);
        const body = await context.readJson(request, 2048);
        const authorize = () => {
          const auth = context.authenticate(request, body.forgetMemories ? 'account:manage' : 'commands:write');
          if (body.forgetMemories && auth.via !== 'cookie') throw failure('FORBIDDEN', 403);
          return auth;
        };
        return context.json(response, 200, await context.chatLifecycle.write(ownerId, target, action, body, authorize));
      }
      if (chatMatch && request.method === 'DELETE' || /^\/personal\/v1\/chats\/([A-Za-z0-9_-]+)\/(metadata|archive|unarchive|fork)$/.test(pathname) && ['PATCH', 'POST'].includes(request.method)) {
        const chatId = pathname.split('/')[4];
        if (context.chats.requireChat(ownerId, chatId).kind === 'main') throw failure('MAIN_CHAT_PROTECTED', 409);
      }
      if (request.method === 'GET' && pathname === '/personal/v1/sessions') {
        if ([...url.searchParams.keys()].some(key => !['archived','limit','cursor','q'].includes(key) || url.searchParams.getAll(key).length !== 1) ||
            url.searchParams.getAll('archived').length > 1 ||
            url.searchParams.has('archived') && !['true', 'false', 'all'].includes(url.searchParams.get('archived')))
          throw failure('INVALID_REQUEST');
        const archived = url.searchParams.get('archived') ?? 'false';
        // Existing native clients enumerate the full in-memory snapshot. New
        // clients explicitly request bounded pages without hiding older chats.
        const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : Math.max(1,Object.keys(state.sessions).length), cursor = url.searchParams.get('cursor');
        const q = url.searchParams.get('q') ?? '';
        if (!Number.isInteger(limit) || limit < 1 || url.searchParams.has('limit') && limit > 200 || q.length > 256 || cursor && !validId(cursor)) throw failure('INVALID_REQUEST');
        const searchDescriptions = q ? await context.sessionOperations.describe(ownerId,Object.keys(state.sessions)) : null;
        const normalizedQuery = q.normalize('NFKC').toLocaleLowerCase();
        const snapshotAt = new Date(context.timestamp()).toISOString();
        const sessions = [];
        const ids = Object.keys(state.sessions).filter(id => chatForSession(state,id)?.kind !== 'main' &&
          (archived === 'all' || (state.sessions[id].archived === true) === (archived === 'true')) &&
          (!q || (state.sessions[id].title ?? searchDescriptions.get(id)?.title ?? '').normalize('NFKC').toLocaleLowerCase().includes(normalizedQuery)))
          .filter(id => !chatForSession(state,id)?.wasMain || state.chatIdentity.segments[chatForSession(state,id).activeSegmentId]?.sessionId === id)
          .sort((a,b) => Number(state.sessions[b].pinned === true) - Number(state.sessions[a].pinned === true) ||
            context.sessionOperations.activityTime(ownerId,b).localeCompare(context.sessionOperations.activityTime(ownerId,a)) || a.localeCompare(b));
        const offset = cursor ? ids.indexOf(cursor) + 1 : 0;
        if (cursor && offset === 0) throw failure('CURSOR_RESET_REQUIRED',409);
        const selectedIds = ids.slice(offset, offset + limit);
        let descriptions;
        try { descriptions = await context.sessionOperations.describe(ownerId,selectedIds); } catch { descriptions = new Map(); }
        for (const sessionId of selectedIds) {
          try {
            const described = descriptions.get(sessionId);
            if (!described || described.unavailable) throw failure('SESSION_UNAVAILABLE');
            if (described?.sessionId === sessionId) sessions.push({
              sessionId,
              hostId: state.hostId,
              archived: state.sessions[sessionId].archived === true,
              modelProfileId: state.sessions[sessionId].modelProfileId ?? described.modelProfileId ?? null,
              selectedModelProfileId: state.sessions[sessionId].pendingModelProfileId ?? state.sessions[sessionId].modelProfileId ?? described.modelProfileId ?? null,
              title: bounded(described.title, 256) ?? '',
              ...await context.sessionOperations.summary(ownerId, sessionId),
              running: described.running === true,
              taskAvailable: state.sessions[sessionId].origin === 'personal-remote',
              ...(state.sessions[sessionId].projectNotice ? { projectNotice: state.sessions[sessionId].projectNotice } : {}),
              ...(described.contextUsage ? {contextUsage: described.contextUsage} : {}),
              ...(described.running === true && described.processing ? { processing: described.processing } : {}),
              ...(state.sessions[sessionId].workspaceKind ? {
                workspaceKind: state.sessions[sessionId].workspaceKind,
                modelProfileId: state.sessions[sessionId].modelProfileId } : {}),
              ...(state.sessions[sessionId].conversationId ? {
                conversationId: state.sessions[sessionId].conversationId,
                modelProfileId: state.sessions[sessionId].modelProfileId } : {}),
              ...(state.sessions[sessionId].projectId ? {
                projectId: state.sessions[sessionId].projectId,
                projectRevision: state.sessions[sessionId].projectRevision,
                projectName: state.projects?.[state.sessions[sessionId].projectId]?.name ?? '已登记项目',
                projectRevoked: state.projects?.[state.sessions[sessionId].projectId]?.revoked === true,
                modelProfileId: state.sessions[sessionId].modelProfileId } : {}),
              deepThinking: (chatForSession(state,sessionId)?.deepThinking ?? state.sessions[sessionId].deepThinking) === true,
              thinkingEffort: (chatForSession(state,sessionId)?.thinkingEffort ?? state.sessions[sessionId].thinkingEffort) ?? ((chatForSession(state,sessionId)?.deepThinking ?? state.sessions[sessionId].deepThinking) === true ? 'high' : 'off'),
              approvalMode: chatForSession(state, sessionId)?.approvalMode ?? state.sessions[sessionId].approvalMode ?? state.defaultApprovalMode ?? 'auto',
              sendAvailable: state.sessions[sessionId].deleting !== true && state.sessions[sessionId].archived !== true && ((state.sessions[sessionId].origin === 'personal-remote' &&
                isRemoteSession(described) &&
                (!state.sessions[sessionId].projectId ||
                  (state.projects?.[state.sessions[sessionId].projectId]?.revoked === false &&
                    state.projects[state.sessions[sessionId].projectId].revision === state.sessions[sessionId].projectRevision &&
                    described.modelProfileId === state.sessions[sessionId].modelProfileId)) &&
                (!state.sessions[sessionId].workspaceKind ||
                  (context.browserReader?.status()?.available === true &&
                    described.modelProfileId === state.sessions[sessionId].modelProfileId))) ||
                (state.sessions[sessionId].origin === 'shared-chat' &&
                isSharedSession(described) &&
                context.modelVisible(ownerId, state.sessions[sessionId].modelProfileId))),
            });
          } catch { const live = context.accountState(ownerId).sessions[sessionId]; sessions.push({ sessionId, title: '', attention: null, lastOutcome: null,
            ...(live && !live.deleting ? await context.sessionOperations.summary(ownerId,sessionId) : {}),
            running: false, sendAvailable: false, unavailable: true }); }
        }
        sessions.sort((a, b) => Number(b.pinned) - Number(a.pinned));
        const hasMore = offset + limit < ids.length;
        return context.json(response, 200, { sessions, groups: Object.values(state.sessionGroups ?? {}), snapshotAt,
          statusSummary: await context.sessionOperations.statusSummary(ownerId,descriptions),
          // Every client polls this list, so it carries account changes now that no main chat read does (D92).
          accountChanges: await context.accountChanges(ownerId), hasMore, nextCursor: hasMore ? selectedIds.at(-1) : null });
      }
      const groupMatch = /^\/personal\/v1\/session-groups(?:\/([A-Za-z0-9_-]+))?$/.exec(pathname);
      if (groupMatch && (request.method === 'GET' && !groupMatch[1] || request.method === 'POST' && !groupMatch[1] || ['PATCH', 'DELETE'].includes(request.method) && groupMatch[1])) {
        if (url.search) throw failure('INVALID_REQUEST');
        const body = request.method === 'GET' ? {} : await context.readJson(request, 2048);
        return context.json(response, request.method === 'POST' ? 201 : 200,
          await context.sessionOperations.groups(ownerId, request.method, groupMatch[1], body));
      }
      const branchMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/message-branches$/.exec(pathname);
      if (branchMatch && ['GET', 'POST'].includes(request.method)) {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, request.method === 'POST' ? 'commands:write' : 'sessions:read');
        return context.json(response, request.method === 'POST' ? 201 : 200, request.method === 'POST'
          ? await context.sessionOperations.messageBranches.create(ownerId, branchMatch[1], await context.readJson(request, MAX_MESSAGE_BODY))
          : context.sessionOperations.messageBranches.versions(ownerId, branchMatch[1]));
      }
      const metadataMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/(metadata|fork)$/.exec(pathname);
      if (metadataMatch && (request.method === 'PATCH' && metadataMatch[2] === 'metadata' || request.method === 'POST' && metadataMatch[2] === 'fork')) {
        if (url.search) throw failure('INVALID_REQUEST');
        const body = await context.readJson(request, 2048);
        if (metadataMatch[2] === 'fork' && (!plainObject(body) || Object.keys(body).length)) throw failure('INVALID_REQUEST');
        return context.json(response, metadataMatch[2] === 'fork' ? 201 : 200, metadataMatch[2] === 'fork'
          ? await context.sessionOperations.fork(ownerId, metadataMatch[1])
          : await context.sessionOperations.metadata(ownerId, metadataMatch[1], body));
      }
      const forgetPreviewMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/forget-preview$/.exec(pathname);
      if (request.method === 'GET' && forgetPreviewMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'account:manage');
        return context.json(response, 200, await context.sessionOperations.previewSessionForget(ownerId, forgetPreviewMatch[1]));
      }
      const lifecycleMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)(?:\/(archive|unarchive))?$/.exec(pathname);
      if (lifecycleMatch && (request.method === 'POST' && lifecycleMatch[2] || request.method === 'DELETE' && !lifecycleMatch[2])) {
        if (url.search) throw failure('INVALID_REQUEST');
        const body = await context.readJson(request, 1024);
        if (!plainObject(body) || Object.keys(body).some(key => !['forgetMemories', 'deleteConversationSnippets', 'memoryWorldRevision'].includes(key)) ||
            Object.keys(body).length > 0 && request.method !== 'DELETE' ||
            body.forgetMemories !== undefined && typeof body.forgetMemories !== 'boolean' ||
            body.deleteConversationSnippets !== undefined && typeof body.deleteConversationSnippets !== 'boolean' ||
            body.deleteConversationSnippets === true && body.forgetMemories !== true ||
            body.memoryWorldRevision !== undefined && (!Number.isSafeInteger(body.memoryWorldRevision) || body.memoryWorldRevision < 0 || body.forgetMemories !== true))
          throw failure('INVALID_REQUEST');
        if (body.forgetMemories) context.authenticate(request, 'account:manage');
        const result = request.method === 'DELETE'
          ? await context.sessionOperations.deleteSession(ownerId, lifecycleMatch[1], body)
          : await context.sessionOperations.archiveSession(ownerId, lifecycleMatch[1], lifecycleMatch[2] === 'archive');
        return context.json(response, 200, result);
      }
      if (pathname === '/personal/v1/speech/status' && request.method === 'GET') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'sessions:read');
        if (await context.voiceApi?.isSttConfigured(ownerId)) {
          const cfg = await context.voiceApi.getPublicConfig(ownerId);
          return context.json(response, 200, {
            available: true,
            providerId: 'voice-api',
            providerName: cfg.sttModel,
            location: 'remote-api',
            phase: 'ready',
            steps: [],
            progress: null,
            detail: null,
            language: 'auto',
            languages: ['auto', 'zh', 'en', 'yue', 'ja', 'ko'],
            maxDurationSeconds: 120,
            maxAudioBytes: 4 * 1024 * 1024,
          });
        }
        if (typeof context.backend.speechStatus !== 'function') {
          return context.json(response, 200, { available: false, phase: 'unavailable' });
        }
        const result = await context.callBackend(() => context.backend.speechStatus());
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, result);
      }
      if (pathname === '/personal/v1/speech/prepare' && request.method === 'POST') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'commands:write');
        const body = await context.readJson(request);
        exactKeys(body, ['action', 'providerId']);
        if (body.action !== undefined && !['prepare', 'cancel'].includes(body.action)) throw failure('INVALID_REQUEST');
        if (body.providerId !== undefined && (typeof body.providerId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(body.providerId))) throw failure('INVALID_REQUEST');
        if (typeof context.backend.speechPrepare !== 'function') throw failure('BACKEND_UNAVAILABLE', 503);
        const result = await context.callBackend(() => context.backend.speechPrepare(body));
        const current = context.authenticate(request, 'commands:write');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, result);
      }
      if (pathname === '/personal/v1/speech/transcribe' && request.method === 'POST') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'commands:write');
        const body = await context.readJson(request, SPEECH_REQUEST_BODY_LIMIT);
        exactKeys(body, ['audioBase64', 'language', 'providerId', 'continuous'], ['audioBase64']);
        if (typeof body.audioBase64 !== 'string' || !body.audioBase64.length) throw failure('INVALID_REQUEST');
        if (body.language !== undefined && (typeof body.language !== 'string' || !['auto', 'zh', 'en', 'yue', 'ja', 'ko'].includes(body.language))) throw failure('INVALID_REQUEST');
        if (body.providerId !== undefined && (typeof body.providerId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(body.providerId))) throw failure('INVALID_REQUEST');
        if (body.continuous !== undefined && typeof body.continuous !== 'boolean') throw failure('INVALID_REQUEST');
        const audioBuf = Buffer.from(body.audioBase64, 'base64');
        const activity = evaluateWavSpeechActivity(audioBuf);
        const remoteEnabled = await context.voiceApi?.isSttConfigured(ownerId);
        if (!activity.hasSpeech && (remoteEnabled || body.continuous === true)) {
          return context.json(response, 200, { text: '', providerId: 'vad-gate', durationSeconds: activity.durationSec });
        }
        let result = null;
        if (remoteEnabled) {
          try {
            result = await context.voiceApi.transcribe(ownerId, { audioBuffer: audioBuf, language: body.language || 'auto' });
          } catch (error) {
            if (typeof context.backend.speechTranscribe !== 'function') throw error;
          }
        }
        if (!result) {
          if (typeof context.backend.speechTranscribe !== 'function') throw failure('BACKEND_UNAVAILABLE', 503);
          const { continuous: _c, ...backendBody } = body;
          result = await context.callBackend(() => context.backend.speechTranscribe(backendBody), SPEECH_TRANSCRIBE_TIMEOUT_MS);
        }
        const current = context.authenticate(request, 'commands:write');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, {
          ...result,
          text: filterPhantomTranscript(result?.text ?? '', { ...activity, continuous: body.continuous === true }),
        });
      }
      if (pathname === '/personal/v1/voice/config' && request.method === 'GET') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'sessions:read');
        if (!context.voiceApi) throw failure('BACKEND_UNAVAILABLE', 503);
        return context.json(response, 200, await context.voiceApi.getPublicConfig(ownerId));
      }
      if (pathname === '/personal/v1/voice/config' && request.method === 'PUT') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'commands:write');
        if (!context.voiceApi) throw failure('BACKEND_UNAVAILABLE', 503);
        const body = await context.readJson(request);
        exactKeys(body, ['baseUrl', 'reuseServiceId', 'apiKey', 'clearApiKey', 'sttEnabled', 'sttModel', 'ttsEnabled', 'ttsModel', 'ttsVoice']);
        const saved = await context.voiceApi.updateConfig(ownerId, body);
        const current = context.authenticate(request, 'commands:write');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, saved);
      }
      if (pathname === '/personal/v1/voice/discover' && request.method === 'POST') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'commands:write');
        if (!context.voiceApi) throw failure('BACKEND_UNAVAILABLE', 503);
        const body = await context.readJson(request);
        exactKeys(body, ['baseUrl', 'reuseServiceId', 'apiKey', 'clearApiKey', 'saveDiscovered']);
        const result = await context.voiceApi.discover(ownerId, body);
        const current = context.authenticate(request, 'commands:write');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, result);
      }
      if (pathname === '/personal/v1/voice/voices' && request.method === 'GET') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'sessions:read');
        return context.json(response, 200, { voices: EDGE_VOICE_SPEAKERS });
      }
      if (pathname === '/personal/v1/voice/synthesize' && request.method === 'POST') {
        if (url.search) throw failure('INVALID_REQUEST');
        context.authenticate(request, 'commands:write');
        const body = await context.readJson(request, 64 * 1024);
        exactKeys(body, ['text', 'voiceId', 'speed', 'useBuiltin'], ['text']);
        if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 6000) throw failure('INVALID_REQUEST');
        if (body.voiceId !== undefined && (typeof body.voiceId !== 'string' || !/^[A-Za-z0-9._:/\u4e00-\u9fff-]{1,96}$/.test(body.voiceId))) throw failure('INVALID_REQUEST');
        if (body.useBuiltin !== undefined && typeof body.useBuiltin !== 'boolean') throw failure('INVALID_REQUEST');
        const speed = body.speed === undefined ? 1 : Number(body.speed);
        if (!Number.isFinite(speed) || speed < 0.6 || speed > 1.6) throw failure('INVALID_REQUEST');
        const controller = new AbortController();
        const onClose = () => { if (!response.writableEnded) controller.abort(); };
        response.on('close', onClose);
        context.closingSignal?.addEventListener('abort', onClose, { once: true });
        let audio = null;
        let contentType = 'audio/mpeg';
        let resolvedVoiceId = body.voiceId || EDGE_VOICE_SPEAKERS[0].id;
        try {
          if (body.useBuiltin !== true && await context.voiceApi?.isTtsConfigured(ownerId)) {
            const remote = await context.voiceApi.synthesize(ownerId, { text: body.text, voiceId: body.voiceId, speed, signal: controller.signal }).catch(() => null);
            if (remote?.audio?.length) {
              audio = remote.audio;
              contentType = remote.contentType || 'audio/mpeg';
              resolvedVoiceId = remote.voiceId || resolvedVoiceId;
            }
          }
          if (!audio) {
            const synth = typeof context.voiceSynthesizer === 'function' ? context.voiceSynthesizer : synthesizeEdgeMp3;
            audio = await synth({ text: body.text, voiceId: body.voiceId, speed, signal: controller.signal });
          }
        } finally {
          response.off('close', onClose);
          context.closingSignal?.removeEventListener('abort', onClose);
        }
        const current = context.authenticate(request, 'commands:write');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        if (!audio || !audio.length) throw failure('BACKEND_UNAVAILABLE', 503);
        return context.json(response, 200, {
          audioBase64: Buffer.from(audio).toString('base64'),
          contentType,
          voiceId: resolvedVoiceId,
        });
      }
      const slashMatch=/^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/slash-commands$/.exec(pathname);
      if(slashMatch && ['GET','POST'].includes(request.method)) {
        if(url.search) throw failure('INVALID_REQUEST');
        const sessionId=id(slashMatch[1]),session=state.sessions[sessionId];
        if(!session || session.archived || session.deleting) throw failure('SESSION_UNAVAILABLE',404);
        if(!['personal-remote','shared-chat'].includes(session.origin)) throw failure('SESSION_READ_ONLY',409);
        const write=request.method==='POST',scope=write?'commands:write':'sessions:read';
        context.authenticate(request,scope);
        const body=write?await context.readJson(request, MAX_MESSAGE_BODY):{};
        if(write)exactKeys(body,['line'],['line']);
        if(write && (typeof body.line!=='string' || body.line.length>32000 || !/^\/[a-z][a-z0-9_-]*(?:\s|$)/.test(body.line))) throw failure('INVALID_REQUEST');
        const method=write?'executeSlashCommand':'listSlashCommands';
        if(typeof context.backend[method]!=='function') throw failure('BACKEND_UNAVAILABLE',503);
        const result=await context.callBackend(()=>context.backend[method]({sessionId,ownerId,...(write?{line:body.line}:{})}),write?SLASH_COMMAND_TIMEOUT_MS:undefined);
        const current=context.authenticate(request,scope);
        if(current.ownerId!==ownerId || current.deviceId!==deviceId) throw failure('UNAUTHORIZED',401);
        return context.json(response,200,result);
      }
      const questionMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/questions(?:\/([A-Za-z0-9_-]+))?$/.exec(pathname);
      if (request.method === 'GET' && questionMatch && !questionMatch[2]) {
        const sessionId = id(questionMatch[1]);
        if ([...url.searchParams.keys()].some(key => !['before', 'limit'].includes(key)) ||
            url.searchParams.getAll('before').length > 1 || url.searchParams.getAll('limit').length > 1) throw failure('INVALID_REQUEST');
        const before = url.searchParams.get('before'), limitText = url.searchParams.get('limit') ?? '50';
        if (!/^\d+$/.test(limitText) || !Number.isSafeInteger(Number(limitText)) || Number(limitText) < 1 || Number(limitText) > 100 ||
            before !== null && !TOOL_RUNTIME_ID.test(before)) throw failure('INVALID_REQUEST');
        await context.syncUserQuestions(ownerId, sessionId);
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        const ordered = userQuestions(context.accountState(ownerId)).filter(row => row.sessionId === sessionId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.questionRpcId.localeCompare(a.questionRpcId));
        const cursor = before === null ? -1 : ordered.findIndex(row => row.questionRpcId === before);
        if (before !== null && cursor < 0) throw failure('NOT_FOUND', 404);
        const start = cursor + 1, page = ordered.slice(start, start + Number(limitText)), hasMore = start + Number(limitText) < ordered.length;
        return context.json(response, 200, { questions: page.map(publicUserQuestion), nextBefore: hasMore ? page.at(-1).questionRpcId : null, hasMore });
      }
      if (request.method === 'POST' && questionMatch?.[2]) {
        if (url.search || !TOOL_RUNTIME_ID.test(questionMatch[2])) throw failure('INVALID_REQUEST');
        return context.json(response, 200, await context.answerUserQuestion(request, ownerId, deviceId, id(questionMatch[1]),
          questionMatch[2], await context.readJson(request, 64 * 1024)));
      }
      const approvalMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/approvals(?:\/([A-Za-z0-9_-]+))?$/.exec(pathname);
      if (request.method === 'GET' && approvalMatch && !approvalMatch[2]) {
        const sessionId = id(approvalMatch[1]);
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        if ([...url.searchParams.keys()].some(key => !['before', 'limit'].includes(key)) ||
            url.searchParams.getAll('before').length > 1 || url.searchParams.getAll('limit').length > 1) throw failure('INVALID_REQUEST');
        const before = url.searchParams.get('before'), limitText = url.searchParams.get('limit') ?? '50';
        if (!/^\d+$/.test(limitText) || !Number.isSafeInteger(Number(limitText)) || Number(limitText) < 1 || Number(limitText) > 100 ||
            before !== null && !TOOL_RUNTIME_ID.test(before)) throw failure('INVALID_REQUEST');
        await context.waitToolApprovalRegistration(sessionId);
        await context.refreshToolApprovals(ownerId, sessionId);
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        const ordered = toolApprovals(context.accountState(ownerId)).filter(row => row.sessionId === sessionId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.approvalId.localeCompare(a.approvalId));
        const cursor = before === null ? -1 : ordered.findIndex(row => row.approvalId === before);
        if (before !== null && cursor < 0) throw failure('NOT_FOUND', 404);
        const start = cursor + 1, page = ordered.slice(start, start + Number(limitText));
        const hasMore = start + Number(limitText) < ordered.length;
        return context.json(response, 200, { approvals: page.map(publicToolApproval),
          nextBefore: hasMore ? page.at(-1).approvalId : null, hasMore });
      }
      if (request.method === 'POST' && approvalMatch?.[2]) {
        if (url.search || !TOOL_RUNTIME_ID.test(approvalMatch[2])) throw failure('INVALID_REQUEST');
        const sessionId = id(approvalMatch[1]);
        return context.json(response, 200, await context.answerToolApproval(request, ownerId, deviceId, sessionId,
          approvalMatch[2], await context.readJson(request)));
      }
      const resourcesMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/resources$/.exec(pathname);
      if (request.method === 'GET' && resourcesMatch) {
        const sessionId = id(resourcesMatch[1]);
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        const cursor = url.searchParams.get('afterSeq') ?? '-1';
        if ([...url.searchParams.keys()].some(key => key !== 'afterSeq') || url.searchParams.getAll('afterSeq').length > 1 ||
            !/^-?\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)) || Number(cursor) < -1) throw failure('INVALID_REQUEST');
        const result = await conversationResources(context, state, sessionId, ownerId, Number(cursor));
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, result);
      }
      const subagentDetailMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/subagents\/([A-Za-z0-9_-]+)\/events\/(\d+)\/detail$/.exec(pathname);
      if (request.method === 'GET' && subagentDetailMatch) {
        const sessionId = id(subagentDetailMatch[1]), subagentId = id(subagentDetailMatch[2]), seq = Number(subagentDetailMatch[3]);
        const outputRaw = url.searchParams.get('outputOffset'), outputOffset = outputRaw === null ? undefined : Number(outputRaw);
        if ((url.search && !/^\?outputOffset=\d+$/.test(url.search)) || !Number.isSafeInteger(seq) || outputOffset !== undefined && !Number.isSafeInteger(outputOffset)) throw failure('INVALID_REQUEST');
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        if (typeof context.backend.readSubagentEventDetail !== 'function') throw failure('BACKEND_UNAVAILABLE', 503);
        const detail = await context.callBackend(() => context.backend.readSubagentEventDetail({
          parentSessionId: sessionId, subagentId, seq, ownerId, ...(outputOffset === undefined ? {} : { outputOffset }),
        }));
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, detail);
      }
      const subagentEventsMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/subagents\/([A-Za-z0-9_-]+)\/events$/.exec(pathname);
      if (request.method === 'GET' && subagentEventsMatch) {
        const sessionId = id(subagentEventsMatch[1]), subagentId = id(subagentEventsMatch[2]);
        const allowedKeys = new Set(['afterSeq', 'beforeSeq', 'limit']);
        if ([...url.searchParams.keys()].some(k => !allowedKeys.has(k))) throw failure('INVALID_REQUEST');
        const afterRaw = url.searchParams.get('afterSeq'), beforeRaw = url.searchParams.get('beforeSeq'), limitRaw = url.searchParams.get('limit') ?? '200';
        const afterSeq = afterRaw === null ? undefined : Number(afterRaw);
        const beforeSeq = beforeRaw === null ? undefined : Number(beforeRaw);
        const limit = Number(limitRaw);
        if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < -1) ||
            beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0) ||
            afterSeq !== undefined && beforeSeq !== undefined ||
            !Number.isInteger(limit) || limit < 1 || limit > 200) throw failure('INVALID_REQUEST');
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        if (typeof context.backend.readSubagentEvents !== 'function') throw failure('BACKEND_UNAVAILABLE', 503);
        const page = await context.callBackend(() => context.backend.readSubagentEvents({
          parentSessionId: sessionId, subagentId, ...(afterSeq === undefined ? {} : { afterSeq }), ...(beforeSeq === undefined ? {} : { beforeSeq }), limit, ownerId,
        }));
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, {
          events: Array.isArray(page.events) ? page.events : [],
          nextSeq: Number.isSafeInteger(page.nextSeq) ? page.nextSeq : -1,
          hasMore: Boolean(page.hasMore),
          ...(beforeSeq === undefined && page.liveEvents ? { liveSeq: page.liveSeq, liveEvents: page.liveEvents } : {}),
          ...(plainObject(page.subagent) ? { subagent: page.subagent } : {}),
        });
      }
      const detailMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/events\/(\d+)\/detail$/.exec(pathname);
      if (request.method === 'GET' && detailMatch) {
        const sessionId = id(detailMatch[1]), seq = Number(detailMatch[2]);
        const outputRaw=url.searchParams.get('outputOffset'),outputOffset=outputRaw===null?undefined:Number(outputRaw);
        if ((url.search && !/^\?outputOffset=\d+$/.test(url.search)) || !Number.isSafeInteger(seq) || outputOffset!==undefined && !Number.isSafeInteger(outputOffset)) throw failure('INVALID_REQUEST');
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        if (typeof context.backend.readEventDetail !== 'function') throw failure('BACKEND_UNAVAILABLE', 503);
        if (state.sessions[sessionId].forgottenSeqs?.includes(seq)) throw failure('SOURCE_UNAVAILABLE', 404);
        const detail = await context.callBackend(() => context.backend.readEventDetail({ sessionId, seq, ownerId, ...(outputOffset===undefined?{}:{outputOffset}) }));
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        const latest = context.accountState(ownerId).sessions[sessionId];
        if (!latest || latest.forgottenSeqs?.includes(seq)) throw failure('SOURCE_UNAVAILABLE', 404);
        if (['user.message', 'assistant.message'].includes(detail.type)) {
          const event = context.publicHistoryEvent(ownerId, sessionId, { seq, type: detail.type, data: {
            text: detail.text, messageHash: detail.messageHash, receiptId: detail.receiptId } });
          return context.json(response, 200, { seq, type: detail.type, text: event.data.text });
        }
        return context.json(response, 200, detail);
      }
      const extractStepFilePath = (detail) => {
        let foundPath = '';
        const textCandidates = [detail?.output, detail?.text].filter(v => typeof v === 'string');
        for (const t of textCandidates) {
          const m = /<path>([^<\r\n]+)<\/path>/i.exec(t);
          if (m?.[1]?.trim()) { foundPath = m[1].trim(); break; }
        }
        if (!foundPath && typeof detail?.text === 'string') {
          try {
            const parsed = JSON.parse(detail.text);
            const a = typeof parsed?.arguments === 'string' ? JSON.parse(parsed.arguments) : (parsed?.arguments || parsed);
            const candidate = a?.file_path || a?.filePath || a?.path;
            if (typeof candidate === 'string' && candidate.trim()) foundPath = candidate.trim();
          } catch {}
        }
        return foundPath;
      };
      const stepFilePathMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/events\/(\d+)\/file-path$/.exec(pathname);
      if (request.method === 'GET' && stepFilePathMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        if (!context.libraryDesktopToken || request.headers['x-weftmate-desktop'] !== context.libraryDesktopToken) throw failure('FORBIDDEN', 403);
        const sessionId = id(stepFilePathMatch[1]), seq = Number(stepFilePathMatch[2]);
        if (!Number.isSafeInteger(seq)) throw failure('INVALID_REQUEST');
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        if (typeof context.backend.readEventDetail !== 'function') throw failure('BACKEND_UNAVAILABLE', 503);
        if (state.sessions[sessionId].forgottenSeqs?.includes(seq)) throw failure('SOURCE_UNAVAILABLE', 404);
        const detail = await context.callBackend(() => context.backend.readEventDetail({ sessionId, seq, ownerId }));
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        const latest = context.accountState(ownerId).sessions[sessionId];
        if (!latest || latest.forgottenSeqs?.includes(seq)) throw failure('SOURCE_UNAVAILABLE', 404);
        const filePath = extractStepFilePath(detail);
        if (!filePath) throw failure('NOT_FOUND', 404);
        return context.json(response, 200, { path: filePath });
      }
      const stepImageMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/events\/(\d+)\/image$/.exec(pathname);
      if (request.method === 'GET' && stepImageMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const sessionId = id(stepImageMatch[1]), seq = Number(stepImageMatch[2]);
        if (!Number.isSafeInteger(seq)) throw failure('INVALID_REQUEST');
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        if (typeof context.backend.readEventDetail !== 'function') throw failure('BACKEND_UNAVAILABLE', 503);
        if (state.sessions[sessionId].forgottenSeqs?.includes(seq)) throw failure('SOURCE_UNAVAILABLE', 404);
        const detail = await context.callBackend(() => context.backend.readEventDetail({ sessionId, seq, ownerId }));
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        const latest = context.accountState(ownerId).sessions[sessionId];
        if (!latest || latest.forgottenSeqs?.includes(seq)) throw failure('SOURCE_UNAVAILABLE', 404);
        const imgPath = extractStepFilePath(detail);
        const ext = extname(imgPath).toLowerCase();
        const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' };
        const contentType = mimeMap[ext];
        if (!imgPath || !contentType) throw failure('NOT_FOUND', 404);
        let info;
        try { info = await stat(imgPath); } catch { throw failure('NOT_FOUND', 404); }
        if (!info.isFile() || info.size < 1 || info.size > 20 * 1024 * 1024) throw failure('NOT_FOUND', 404);
        const bytes = await readFile(imgPath);
        response.writeHead(200, { 'content-type': contentType, 'content-length': String(bytes.length), 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff' });
        response.end(bytes);
        return;
      }
      const stepFileMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/events\/(\d+)\/file$/.exec(pathname);
      if (request.method === 'GET' && stepFileMatch) {
        if ([...url.searchParams.keys()].some(key => key !== 'path')) throw failure('INVALID_REQUEST');
        const sessionId = id(stepFileMatch[1]), seq = Number(stepFileMatch[2]);
        if (!Number.isSafeInteger(seq)) throw failure('INVALID_REQUEST');
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        if (typeof context.backend.readEventDetail !== 'function') throw failure('BACKEND_UNAVAILABLE', 503);
        if (state.sessions[sessionId].forgottenSeqs?.includes(seq)) throw failure('SOURCE_UNAVAILABLE', 404);
        const detail = await context.callBackend(() => context.backend.readEventDetail({ sessionId, seq, ownerId }));
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        const latestState = context.accountState(ownerId);
        const latest = latestState.sessions[sessionId];
        if (!latest || latest.forgottenSeqs?.includes(seq)) throw failure('SOURCE_UNAVAILABLE', 404);
        let targetPath = extractStepFilePath(detail);
        const hintPath = url.searchParams.get('path')?.trim() || '';
        if (hintPath && !/[\x00-\x1f\x7f]/.test(hintPath)) {
          const normHint = hintPath.replace(/\\/g, '/').toLowerCase();
          const detailHaystack = [detail?.output, detail?.text].filter(v => typeof v === 'string').join('\n').replace(/\\/g, '/').toLowerCase();
          if (detailHaystack.includes(normHint)) {
            targetPath = hintPath;
          } else if (latest.projectId) {
            const proj = latestState.projects?.[latest.projectId];
            if (proj && !proj.revoked && proj.rootPath) {
              const resolvedHint = resolve(proj.rootPath, hintPath);
              const normRoot = resolve(proj.rootPath).toLowerCase();
              const normResolved = resolvedHint.toLowerCase();
              if (normResolved === normRoot || normResolved.startsWith(normRoot + (normRoot.endsWith(sep) ? '' : sep))) {
                targetPath = resolvedHint;
              }
            }
          }
        }
        if (!targetPath) throw failure('NOT_FOUND', 404);
        let info;
        try { info = await stat(targetPath); } catch { throw failure('NOT_FOUND', 404); }
        if (!info.isFile()) throw failure('NOT_FOUND', 404);
        const MAX_TEXT_BYTES = 512 * 1024;
        const name = basename(targetPath);
        const ext = extname(targetPath).toLowerCase();
        const fh = await open(targetPath, 'r');
        let slice;
        try {
          const readLen = Math.min(info.size, MAX_TEXT_BYTES + 1);
          const buf = Buffer.alloc(readLen);
          let offset = 0;
          while (offset < readLen) {
            const { bytesRead } = await fh.read(buf, offset, readLen - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          slice = buf.subarray(0, offset);
        } finally {
          await fh.close();
        }
        const probe = slice.subarray(0, Math.min(slice.length, 8192));
        if (probe.includes(0)) {
          return context.json(response, 200, { kind: 'binary', path: targetPath, name, ext, size: info.size });
        }
        const truncated = info.size > MAX_TEXT_BYTES || slice.length > MAX_TEXT_BYTES;
        const textBytes = truncated ? slice.subarray(0, MAX_TEXT_BYTES) : slice;
        const content = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(textBytes);
        const totalLines = content ? content.split(/\r?\n/).length : 0;
        response.setHeader('cache-control', 'no-store');
        return context.json(response, 200, { kind: 'text', path: targetPath, name, ext, size: info.size, totalLines, truncated, content });
      }
      const exportMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/export$/.exec(pathname);
      if (request.method === 'GET' && exportMatch) {
        const sessionId = id(exportMatch[1]);
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        if ([...url.searchParams.keys()].some(key => !['format', 'includeSteps', 'includeThinking'].includes(key))) {
          throw failure('INVALID_REQUEST');
        }
        const fmt = url.searchParams.get('format') || 'markdown';
        if (fmt !== 'markdown') throw failure('INVALID_REQUEST');
        const includeSteps = url.searchParams.get('includeSteps') !== '0';
        const includeThinking = url.searchParams.get('includeThinking') === '1';
        const exported = await exportOwnedConversation(context, ownerId, sessionId, {
          includeSteps,
          includeThinking,
        });
        return context.json(response, 200, exported);
      }
      const eventMatch = /^\/personal\/v1\/sessions\/([A-Za-z0-9_-]+)\/events$/.exec(pathname);
      if (request.method === 'GET' && eventMatch) {
        const sessionId = id(eventMatch[1]);
        if (!Object.hasOwn(state.sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
        if ([...url.searchParams.keys()].some(key => !['afterSeq', 'beforeSeq', 'limit', 'waitMs', 'waitSeq'].includes(key)) ||
            ['afterSeq', 'beforeSeq', 'limit', 'waitMs', 'waitSeq'].some(key => url.searchParams.getAll(key).length > 1) ||
            url.searchParams.has('afterSeq') && url.searchParams.has('beforeSeq')) throw failure('INVALID_REQUEST');
        const afterText = url.searchParams.get('afterSeq'), beforeText = url.searchParams.get('beforeSeq');
        const limitText = url.searchParams.get('limit') ?? '100';
        const waitText = url.searchParams.get('waitMs'), waitSeqText = url.searchParams.get('waitSeq');
        if (afterText !== null && !/^-?\d+$/.test(afterText) || beforeText !== null && !/^\d+$/.test(beforeText) ||
            !/^\d+$/.test(limitText) ||
            waitText !== null && (beforeText !== null || !/^\d+$/.test(waitText) || Number(waitText) < 1 || Number(waitText) > 30000 || !/^-?\d+$/.test(waitSeqText ?? '') || typeof context.backend.waitForEvents !== 'function') ||
            waitText === null && waitSeqText !== null) throw failure('INVALID_REQUEST');
        const afterSeq = afterText === null ? undefined : Number(afterText),
          beforeSeq = beforeText === null ? undefined : Number(beforeText), limit = Number(limitText);
        const waitMs = waitText === null ? undefined : Number(waitText);
        const waitSeq = waitSeqText === null ? undefined : Number(waitSeqText);
        if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < -1) ||
            beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0) ||
            waitSeq !== undefined && (!Number.isSafeInteger(waitSeq) || waitSeq < -1) ||
            !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) throw failure('INVALID_REQUEST');
        let page = await context.callBackend(() => context.backend.readEvents({ sessionId,
          ...(afterSeq === undefined ? {} : { afterSeq }), ...(beforeSeq === undefined ? {} : { beforeSeq }), limit, ownerId }));
        if (waitMs !== undefined && !response.destroyed && !context.closing && plainObject(page) &&
            Array.isArray(page.events) && page.events.length === 0 && !page.hasMore &&
            (page.liveSeq ?? page.nextSeq) <= waitSeq && !context.publicLiveEvents(ownerId, sessionId, page.liveEvents).length) {
          const controller = new AbortController();
          const abort = () => controller.abort();
          response.on('close', abort);
          context.closingSignal.addEventListener('abort', abort, { once: true });
          try {
            await context.backend.waitForEvents({ sessionId, seq: waitSeq, timeoutMs: waitMs, signal: controller.signal }).catch(() => {});
          } finally {
            response.off('close', abort);
            context.closingSignal.removeEventListener('abort', abort);
          }
          if (response.destroyed || controller.signal.aborted) return;
          if (context.closing) throw failure('SERVICE_CLOSING', 503);
          const current = context.authenticate(request, 'sessions:read');
          if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
          if (!Object.hasOwn(context.accountState(ownerId).sessions, sessionId)) throw failure('SESSION_UNAVAILABLE', 404);
          page = await context.callBackend(() => context.backend.readEvents({ sessionId,
            ...(afterSeq === undefined ? {} : { afterSeq }), limit, ownerId }));
        }
        if (!plainObject(page) || !Array.isArray(page.events) || page.events.length > limit ||
            typeof page.hasMore !== 'boolean' || !Number.isSafeInteger(page.nextSeq)) {
          throw failure('BACKEND_UNAVAILABLE', 503);
        }
        let last = afterSeq ?? -1;
        for (const event of page.events) {
          if (!plainObject(event) || !Number.isSafeInteger(event.seq) || event.seq <= last ||
              typeof event.type !== 'string' || event.type.length > 128) throw failure('BACKEND_UNAVAILABLE', 503);
          last = event.seq;
        }
        if (page.nextSeq < last || page.nextSeq < (afterSeq ?? -1) ||
            (page.hasMore && page.nextSeq === afterSeq)) throw failure('BACKEND_UNAVAILABLE', 503);
        for (const event of page.events) {
          if (!Object.hasOwn(event, 'data') || event.seq > page.nextSeq ||
              (event.at !== undefined && (typeof event.at !== 'string' || event.at.length > 64)) ||
              !(event.data === null || plainObject(event.data) || Array.isArray(event.data))) {
            throw failure('BACKEND_UNAVAILABLE', 503);
          }
        }
        const projection = {
          cacheAllowed: !hasPrivateContent(context.accountState(ownerId).sessions[sessionId]),
          ...(beforeSeq === undefined && page.liveEvents ? { liveSeq: page.liveSeq, liveEvents: context.publicLiveEvents(ownerId, sessionId, page.liveEvents) } : {}),
          events: page.events.map((rawEvent) => {
            const event = context.publicHistoryEvent(ownerId, sessionId, rawEvent);
            const data = plainObject(event.data) && event.data.truncated === false
              ? Object.fromEntries(Object.entries(event.data).filter(([key]) => key !== 'truncated'))
              : event.data;
            return ({
            seq: event.seq, type: event.type,
            ...(typeof event.at === 'string' ? { at: event.at.slice(0, 64) } : {}),
            data,
          }); }),
          nextSeq: page.nextSeq, hasMore: page.hasMore,
          ...(Object.hasOwn(page, 'nextBeforeSeq') ? { nextBeforeSeq: page.nextBeforeSeq, hasOlder: page.hasOlder, latestSeq: page.latestSeq } : {}),
          ...(plainObject(page.telemetry) ? { telemetry: page.telemetry } : {}),
          ...(Array.isArray(page.subagents) && page.subagents.length ? { subagents: page.subagents } : {}),
        };
        // Attachment-backed message restoration can grow the adapter's text.
        // Keep the same directional page semantics after the public projection.
        while (projection.events.length > 1 && Buffer.byteLength(JSON.stringify(projection), 'utf8') > 960_000) {
          if (afterSeq !== undefined) {
            projection.events.pop(); projection.hasMore = true;
            projection.nextSeq = projection.events.at(-1).seq;
          } else {
            projection.events.shift(); projection.hasOlder = true;
            projection.nextBeforeSeq = projection.events[0].seq;
          }
        }
        if (Buffer.byteLength(JSON.stringify(projection), 'utf8') > 960_000) {
          const event = projection.events[0];
          if (event) event.data = { text: typeof event.data?.text === 'string' ? event.data.text.slice(0, 4000) : '', truncated: true };
        }
        return context.json(response, 200, projection);
      }
      const taskMatch = /^\/personal\/v1\/tasks\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (request.method === 'GET' && taskMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const taskId = id(taskMatch[1]);
        context.taskSource(state, taskId);
        await context.driveTaskStop(ownerId, taskId);
        return context.json(response, 200, await context.taskDetail(context.accountState(ownerId), taskId));
      }
      const taskSourceMatch = /^\/personal\/v1\/tasks\/([A-Za-z0-9_-]+)\/sources\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (request.method === 'GET' && taskSourceMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const taskId = id(taskSourceMatch[1]), snapshotId = id(taskSourceMatch[2]);
        context.taskSource(state, taskId);
        const source = state.projectSources?.[snapshotId] ?? state.browserSources?.[snapshotId];
        if (!source || source.taskId !== taskId || source.ownerId !== ownerId) throw failure('NOT_FOUND', 404);
        const bytes = await context.artifactStore.inspect(ownerId, taskId, snapshotId,
          { size: source.textSize, sha256: source.textSha256 });
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        return context.json(response, 200, { source: { ...publicSource(source), text: bytes.toString('utf8'),
          // Native v10 source preview verifies fileSha256 over delivered text.
          // For a webpage this is the same captured-body hash, not a project-file claim.
          ...(source.kind === 'webpage' ? { fileSha256: source.textSha256 } : {}) } });
      }
      const taskActionMatch = /^\/personal\/v1\/tasks\/([A-Za-z0-9_-]+)\/(supplements|stop|resume|cancel)$/.exec(pathname);
      const projectSessionMatch = /^\/personal\/v1\/projects\/([A-Za-z0-9_-]+)\/sessions$/.exec(pathname);
      const browserSessionPath = pathname === '/personal/v1/workspaces/browser/sessions';
      if (request.method === 'POST' && ['stop', 'cancel'].includes(taskActionMatch?.[2])) {
        const queuedOnly = taskActionMatch[2] === 'cancel';
        if (url.search) throw failure('INVALID_REQUEST');
        const requestedTaskId = id(taskActionMatch[1]);
        let taskId = requestedTaskId;
        const body = await context.readJson(request);
        exactKeys(body, ['requestId'], ['requestId']);
        if (typeof body.requestId !== 'string' || !REQUEST_ID.test(body.requestId)) throw failure('INVALID_REQUEST');
        let childCancelResult = null;
        await context.serial(async () => {
          const current = context.authenticate(request, 'commands:write');
          if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
          const account = context.accountState(ownerId);
          let matchedCommand = account.commands[taskId];
          if (queuedOnly && !matchedCommand) {
            matchedCommand = Object.values(account.commands).find(cmd =>
              cmd?.kind === 'session.message' && cmd.rootTaskId === undefined &&
              (cmd.receiptId === requestedTaskId || cmd.requestId === requestedTaskId))
              ?? Object.values(account.commands).find(cmd =>
                cmd?.kind === 'session.message' &&
                (cmd.receiptId === requestedTaskId || cmd.requestId === requestedTaskId));
            if (matchedCommand?.commandId) taskId = matchedCommand.commandId;
          }
          // Steered (next-step) messages carry rootTaskId pointing to the active parent turn.
          // Allow cancelling that queued steer item independently without stopping the parent turn.
          if (queuedOnly && matchedCommand?.kind === 'session.message' && matchedCommand.rootTaskId !== undefined) {
            if (account.sessions[matchedCommand.sessionId]?.origin !== 'personal-remote') throw failure('NOT_FOUND', 404);
            if (matchedCommand.state === 'rejected' && matchedCommand.errorCode === 'TASK_NOT_READY') {
              childCancelResult = { cancelled: true, taskId: matchedCommand.commandId, receiptId: matchedCommand.receiptId ?? null, rootTaskId: matchedCommand.rootTaskId };
              return;
            }
            if (!['pending', 'accepted_by_dsh'].includes(matchedCommand.state)) throw failure('TASK_NOT_READY', 409);
            if (matchedCommand.state === 'pending') {
              await context.mutate(ownerId, next => {
                const target = next.commands[matchedCommand.commandId];
                if (target?.state === 'pending') {
                  target.state = 'rejected';
                  target.errorCode = 'TASK_NOT_READY';
                  target.updatedAt = new Date(context.timestamp()).toISOString();
                }
              });
              childCancelResult = { cancelled: true, taskId: matchedCommand.commandId, receiptId: matchedCommand.receiptId ?? null, rootTaskId: matchedCommand.rootTaskId };
              return;
            }
            if (!matchedCommand.receiptId || typeof context.backend.stopTask !== 'function') throw failure('TASK_NOT_READY', 409);
            const result = await context.callBackend(() => context.backend.stopTask({
              sessionId: matchedCommand.sessionId, ownerId, requestId: body.requestId,
              receiptIds: [matchedCommand.receiptId], queuedOnly: true }));
            const removed = result?.outcomes?.length === 1 && result.outcomes[0].receiptId === matchedCommand.receiptId &&
              result.outcomes[0].status === 'queue_removed';
            if (!removed) {
              const outcomeStatus = result?.outcomes?.[0]?.status;
              const alreadyExecuted = Boolean(matchedCommand.observedAt || Number.isSafeInteger(matchedCommand.observedSeq)) ||
                ['already_running', 'already_completed', 'completed', 'running'].includes(outcomeStatus);
              const described = !alreadyExecuted && typeof context.backend.describeSession === 'function'
                ? await context.callBackend(() => context.backend.describeSession(matchedCommand.sessionId, ownerId)).catch(() => null)
                : null;
              if (!alreadyExecuted && described && described.running !== true) {
                childCancelResult = { cancelled: true, taskId: matchedCommand.commandId, receiptId: matchedCommand.receiptId, rootTaskId: matchedCommand.rootTaskId };
                return;
              }
              throw failure('TASK_NOT_READY', 409);
            }
            childCancelResult = { cancelled: true, taskId: matchedCommand.commandId, receiptId: matchedCommand.receiptId, rootTaskId: matchedCommand.rootTaskId };
            return;
          }
          const source = context.taskSource(account, taskId);
          const prior = Object.values(account.commands).flatMap(command => command.taskControl?.stopRequests ?? [])
            .find(entry => entry.requestId === body.requestId);
          if (prior && Boolean(prior.queuedOnly) !== queuedOnly) throw failure('REQUEST_CONFLICT', 409);
          let outcomes;
          if (queuedOnly && !prior) {
            if (context.requestIdUsed(account, body.requestId) || context.interactionRequestIdUsed(account, body.requestId)) {
              throw failure('REQUEST_CONFLICT', 409);
            }
            if (source.taskControl?.state === 'stop_requested' || !['pending', 'accepted_by_dsh'].includes(source.state)) {
              throw failure('TASK_NOT_READY', 409);
            }
            if (source.state === 'accepted_by_dsh') {
              if (!source.receiptId || typeof context.backend.stopTask !== 'function') throw failure('TASK_NOT_READY', 409);
              const result = await context.callBackend(() => context.backend.stopTask({
                sessionId: source.sessionId, ownerId, requestId: body.requestId,
                receiptIds: [source.receiptId], queuedOnly: true }));
              const removed = result?.outcomes?.length === 1 && result.outcomes[0].receiptId === source.receiptId &&
                result.outcomes[0].status === 'queue_removed';
              if (!removed) {
                const outcomeStatus = result?.outcomes?.[0]?.status;
                const alreadyExecuted = Boolean(source.observedAt || Number.isSafeInteger(source.observedSeq)) ||
                  ['already_running', 'already_completed', 'completed', 'running'].includes(outcomeStatus);
                // Reconcile only when the session is idle AND this receipt was never observed as executed,
                // avoiding dumping already-executed text back into the composer for duplicate re-sends.
                const described = !alreadyExecuted && typeof context.backend.describeSession === 'function'
                  ? await context.callBackend(() => context.backend.describeSession(source.sessionId, ownerId)).catch(() => null)
                  : null;
                if (!alreadyExecuted && described && described.running !== true) {
                  outcomes = [{ receiptId: source.receiptId, status: 'queue_removed' }];
                } else {
                  throw failure('TASK_NOT_READY', 409);
                }
              } else {
                outcomes = result.outcomes;
              }
            }
          }
          await context.mutate(ownerId, (next) => {
            const current = context.authenticate(request, 'commands:write');
            if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
            const source = context.taskSource(next, taskId);
            const usedByCommand = Object.values(next.commands).some((item) => item.requestId === body.requestId);
            const priorTask = Object.values(next.commands).find((item) =>
              item.taskControl?.stopRequests.some((entry) => entry.requestId === body.requestId));
            if (usedByCommand || next.modelOperations?.[body.requestId] || next.projectOperations?.[body.requestId] ||
                context.interactionRequestIdUsed(next, body.requestId) ||
                (priorTask && priorTask.commandId !== taskId)) throw failure('REQUEST_CONFLICT', 409);
            if (priorTask) return;
            const now = new Date(context.timestamp()).toISOString();
            const control = source.taskControl ?? { state: 'active', stopRequests: [], updatedAt: now };
            if (control.state === 'stop_requested' || control.stopRequests.length >= 100) {
              throw failure('TASK_NOT_READY', 409);
            }
            control.state = 'stop_requested';
            control.stopRequests.push({ requestId: body.requestId, at: now,
              ...(queuedOnly ? { queuedOnly: true } : {}),
              targets: context.stopTargets(next, taskId).map(target => outcomes?.some(outcome =>
                outcome.receiptId === target.receiptId) ? { ...target, ack: 'queue_removed', ackAt: now } : target) });
            control.updatedAt = now;
            source.taskControl = control;
            for (const item of [source, ...context.taskChildren(next, taskId)]) {
              for (const row of item.toolApprovals ?? []) invalidateToolApproval(row, 'task_stopped', now);
              for (const row of item.userQuestions ?? []) invalidateUserQuestion(row, 'TASK_NOT_READY', now);
              if (item.state === 'pending') {
                item.state = 'rejected'; item.errorCode = 'TASK_NOT_READY'; item.updatedAt = now;
              }
            }
          });
        });
        if (childCancelResult) {
          return context.json(response, 202, {
            cancelled: true,
            taskId: childCancelResult.taskId,
            ...(childCancelResult.receiptId ? { receiptId: childCancelResult.receiptId } : {}),
            task: await context.taskDetail(context.accountState(ownerId), childCancelResult.rootTaskId),
          });
        }
        if (context.accountState(ownerId).commands[taskId]?.taskControl?.state === 'stop_requested' &&
            context.accountState(ownerId).sessions[context.accountState(ownerId).commands[taskId].sessionId]?.workspaceKind === 'browser') {
          context.browserReader?.cancelTask(ownerId, taskId);
        }
        await context.driveTaskStop(ownerId, taskId, true);
        return context.json(response, 202, { task: await context.taskDetail(context.accountState(ownerId), taskId) });
      }
      const artifactMatch = /^\/personal\/v1\/artifacts\/([A-Za-z0-9_-]+)(?:\/(preview|download))?$/.exec(pathname);
      if (request.method === 'GET' && artifactMatch) {
        if (url.search) throw failure('INVALID_REQUEST');
        const artifactId = id(artifactMatch[1]);
        const command = Object.values(state.commands).find((item) =>
          item.kind === INTERNAL_ARTIFACT_KIND && item.artifactId === artifactId);
        if (!command || command.state !== 'observed' ||
            command.verification?.status !== 'observed' ||
            state.sessions[command.sessionId]?.origin !== 'personal-remote' ||
            state.commands[command.taskId]?.kind !== 'session.message') throw failure('NOT_FOUND', 404);
        let bytes;
        try { bytes = await context.artifactStore.inspect(ownerId, command.taskId, artifactId, command); }
        catch { throw failure('ARTIFACT_UNVERIFIED', 409); }
        // Credentials may be revoked while the private file is being read.
        const current = context.authenticate(request, 'sessions:read');
        if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
        if (!artifactMatch[2]) return context.json(response, 200, { artifact: publicCommand(command) });
        if (artifactMatch[2] === 'preview') return context.json(response, 200,
          { artifact: publicCommand(command), text: bytes.toString('utf8') });
        response.writeHead(200, {
          'content-type': artifactContentType(command.fileName),
          'content-disposition': attachmentDisposition(command.fileName),
          'content-length': String(bytes.length), 'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        return response.end(bytes);
      }
      if (request.method === 'GET' && pathname === '/personal/v1/commands') {
        if ([...url.searchParams.keys()].some((key) => !['before', 'limit'].includes(key)) ||
            url.searchParams.getAll('before').length > 1 || url.searchParams.getAll('limit').length > 1) {
          throw failure('INVALID_REQUEST');
        }
        const before = url.searchParams.get('before');
        const limitText = url.searchParams.get('limit') ?? '50';
        if (!/^\d+$/.test(limitText)) throw failure('INVALID_REQUEST');
        const limit = Number(limitText);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw failure('INVALID_REQUEST');
        if (before !== null && (!validId(before) || !Object.hasOwn(state.commands, before))) {
          throw failure('NOT_FOUND', 404);
        }
        const ordered = Object.values(state.commands).sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.commandId.localeCompare(a.commandId));
        const start = before === null ? 0 : ordered.findIndex((item) => item.commandId === before) + 1;
        const page = ordered.slice(start, start + limit);
        const hasMore = start + limit < ordered.length;
        return context.json(response, 200, { commands: page.map(publicCommand),
          nextBefore: hasMore ? page.at(-1).commandId : null, hasMore });
      }
      const requestMatch = /^\/personal\/v1\/commands\/by-request\/([A-Za-z0-9_.:-]+)$/.exec(pathname);
      if (request.method === 'GET' && requestMatch) {
        if (url.search || requestMatch[1].length > 128 || !REQUEST_ID.test(requestMatch[1])) {
          throw failure('INVALID_REQUEST');
        }
        const command = Object.values(state.commands).find((item) => item.requestId === requestMatch[1]);
        if (!command) throw failure('NOT_FOUND', 404);
        return context.json(response, 200, { command: publicCommand(command) });
      }
      if (request.method === 'GET' && /^\/personal\/v1\/commands\/[A-Za-z0-9_-]+$/.test(pathname)) {
        if (url.search) throw failure('INVALID_REQUEST');
        const commandId = pathname.split('/').at(-1);
        if (!Object.hasOwn(state.commands, commandId)) throw failure('NOT_FOUND', 404);
        const command = state.commands[commandId];
        return context.json(response, 200, { command: publicCommand(command) });
      }
      const temporarySessionPath = pathname === '/personal/v1/sessions/temporary';
      if (request.method === 'POST' && (pathname === '/personal/v1/commands' || temporarySessionPath ||
          (taskActionMatch && ['supplements', 'resume'].includes(taskActionMatch[2])) || projectSessionMatch || browserSessionPath ||
          sharedConversationMatch)) {
        if (url.search) throw failure('INVALID_REQUEST');
        const taskAction = taskActionMatch?.[2] === 'supplements' ? 'supplement'
          : taskActionMatch?.[2] === 'resume' ? 'resume' : null;
        const rootTaskId = taskAction ? id(taskActionMatch[1]) : null;
        let body = await context.readJson(request, MAX_MESSAGE_BODY);
        const waitForReceipt = body?.waitForReceipt === true;
        if (Object.hasOwn(body ?? {}, 'waitForReceipt')) {
          if (typeof body.waitForReceipt !== 'boolean' || !['session.create', 'session.side.create'].includes(body.kind)) throw failure('INVALID_REQUEST');
          body = { ...body }; delete body.waitForReceipt;
        }
        const creationReceipt = async command => {
          if (waitForReceipt) {
            // The command is already durable and dispatch owns its deadline.
            // Waiting outside serial() lets the terminal durable commit finish.
            await context.activeByCommand.get(`${ownerId}|${command.commandId}`);
            context.authenticate(request, 'commands:write');
            return publicCommand(context.accountState(ownerId).commands[command.commandId]);
          }
          if (command?.kind === 'session.cancel' && ['pending', 'dispatching'].includes(command.state)) {
            const work = context.activeByCommand.get(`${ownerId}|${command.commandId}`);
            if (work) {
              let timer;
              await Promise.race([
                work.catch(() => {}),
                new Promise(resolve => { timer = setTimeout(resolve, 1500); timer.unref?.(); }),
              ]);
              clearTimeout(timer);
            }
            const latest = context.accountState(ownerId).commands[command.commandId];
            return latest ? publicCommand(latest) : command;
          }
          return command;
        };
        if (body.kind === 'session.message') context.nextSuggestions.cancel(ownerId);
        if (temporarySessionPath) {
          exactKeys(body, ['requestId','modelProfileId','recallEnabled','autoDeleteDays'], ['requestId','modelProfileId']);
          body = { ...body, kind:'session.create', targetDeviceId:state.hostId, temporary:true };
        }
        if (taskAction) exactKeys(body, ['requestId', 'text'], ['requestId', 'text']);
        if (projectSessionMatch) exactKeys(body, ['requestId', 'modelProfileId'], ['requestId', 'modelProfileId']);
        if (browserSessionPath) exactKeys(body, ['requestId', 'modelProfileId'], ['requestId', 'modelProfileId']);
        if (sharedConversationMatch) exactKeys(body, ['requestId', 'modelProfileId', 'expectedSyncSeq',
          'acknowledgeUncertainLocalTurn'],
          ['requestId', 'modelProfileId', 'expectedSyncSeq']);
        const rootSource = taskAction ? context.taskSource(state, rootTaskId) : null;
        if (rootSource) {
          const segment = state.chatIdentity.segments[state.chatIdentity.sessionSegments[rootSource.sessionId]];
          const logical = state.chatIdentity.chats[segment?.chatId];
          if (logical?.kind === 'main') throw failure('MAIN_CHAT_ROUTE_REQUIRED', 409);
        }
        const requestedProjectId = projectSessionMatch ? id(projectSessionMatch[1]) : null;
        const requestedProject = requestedProjectId ? state.projects?.[requestedProjectId] : null;
        const adoptionId = sharedConversationMatch?.[1] ?? null;
        const adoptionSnapshot = adoptionId ? context.conversationSnapshot(ownerId, adoptionId) : null;
        const priorAdoptionCommand = adoptionId ? Object.values(state.commands).find((item) =>
          item.requestId === body.requestId) : null;
        if (adoptionId && (!REQUEST_ID.test(body.requestId ?? '') ||
            !Number.isSafeInteger(body.expectedSyncSeq) || body.expectedSyncSeq < 1 ||
            !MODEL_PROFILE_ID.test(body.modelProfileId ?? '') ||
            (body.acknowledgeUncertainLocalTurn !== undefined &&
              body.acknowledgeUncertainLocalTurn !== true))) throw failure('INVALID_REQUEST');
        if (adoptionId && priorAdoptionCommand &&
            (priorAdoptionCommand.kind !== 'session.create' ||
              priorAdoptionCommand.payload.conversationId !== adoptionId ||
              priorAdoptionCommand.payload.modelProfileId !== body.modelProfileId ||
              priorAdoptionCommand.payload.cutoverSyncSeq !== body.expectedSyncSeq ||
              Boolean(priorAdoptionCommand.payload.acknowledgeUncertainLocalTurn) !==
                Boolean(body.acknowledgeUncertainLocalTurn))) {
          throw failure('REQUEST_CONFLICT', 409);
        }
        if (adoptionId && !priorAdoptionCommand && state.conversationBindings?.[adoptionId]) {
          throw failure('CONVERSATION_NOT_READY', 409);
        }
        if (adoptionId && !priorAdoptionCommand) {
          if (!context.sourceDevicesUpgraded(ownerId, adoptionSnapshot)) {
            throw failure('SOURCE_DEVICE_UPGRADE_REQUIRED', 409);
          }
          const turns = Object.values(state.conversationLocalTurns ?? {})
            .filter((item) => item.conversationId === adoptionId);
          if (turns.some((item) => context.localTurnState(adoptionSnapshot, item) === 'running')) {
            throw failure('LOCAL_TURN_RUNNING', 409);
          }
          const uncertain = turns.some((item) => context.localTurnState(adoptionSnapshot, item) === 'uncertain');
          if (uncertain && body.acknowledgeUncertainLocalTurn !== true) {
            throw failure('LOCAL_TURN_UNCONFIRMED', 409);
          }
          if (adoptionSnapshot.unfinished && !(uncertain && body.acknowledgeUncertainLocalTurn === true)) {
            throw failure('CONVERSATION_NOT_READY', 409);
          }
        }
        if (adoptionId && !priorAdoptionCommand && adoptionSnapshot.latestSeq !== body.expectedSyncSeq) {
          throw failure('CONVERSATION_SYNC_CHANGED', 409);
        }
        if (requestedProjectId && (!context.hostOwner(ownerId) || !requestedProject)) throw failure('NOT_FOUND', 404);
        if (browserSessionPath && (!context.hostOwner(ownerId) || context.browserReader?.status()?.available !== true)) {
          throw failure(context.browserReader?.status()?.lastFailure === 'BROWSER_CLEANUP_FAILED'
            ? 'BROWSER_CLEANUP_FAILED' : 'BROWSER_UNAVAILABLE', 503);
        }
        const priorProjectCommand = requestedProjectId ? Object.values(state.commands).find((item) =>
          item.requestId === body.requestId && item.kind === 'session.create' &&
          item.payload.projectId === requestedProjectId && item.payload.modelProfileId === body.modelProfileId) : null;
        const adoptionContext = adoptionId && !priorAdoptionCommand
          ? buildConversationContext(adoptionSnapshot) : null;
        const rawPayload = adoptionId ? {
          requestId: body.requestId, kind: 'session.create', targetDeviceId: state.hostId,
          modelProfileId: body.modelProfileId, conversationId: adoptionId,
          cutoverSyncSeq: priorAdoptionCommand?.payload.cutoverSyncSeq ?? body.expectedSyncSeq,
          contextHash: priorAdoptionCommand?.payload.contextHash ?? adoptionContext.contextHash,
          ...(body.acknowledgeUncertainLocalTurn ? { acknowledgeUncertainLocalTurn: true } : {}),
        } : browserSessionPath ? {
          requestId: body.requestId, kind: 'session.create', targetDeviceId: state.hostId,
          modelProfileId: body.modelProfileId, workspaceKind: 'browser',
        } : projectSessionMatch ? {
          requestId: body.requestId, kind: 'session.create', targetDeviceId: state.hostId,
          modelProfileId: body.modelProfileId, projectId: requestedProjectId,
          projectRevision: priorProjectCommand?.payload.projectRevision ?? requestedProject.revision,
        } : taskAction ? {
          requestId: body.requestId, kind: 'session.message', targetDeviceId: state.hostId,
          sessionId: rootSource.sessionId, text: body.text,
          mode: taskAction === 'supplement' ? 'steer' : 'queue', rootTaskId, taskAction,
        } : body.kind === 'session.side.create' ? await context.sideChats.prepare(ownerId, body) : canonicalCommand(body, state.hostId);
        const projectBinding = rawPayload.kind === 'session.message' ? taskAction
          ? executionProject(rootSource) : state.sessions[rawPayload.sessionId] : null;
        const conversationBinding = rawPayload.kind === 'session.message' ? taskAction
          ? rootSource.payload.conversationId : state.sessions[rawPayload.sessionId]?.conversationId : null;
        const browserBinding = rawPayload.kind === 'session.message' &&
          (taskAction ? executionProject(rootSource).workspaceKind : state.sessions[rawPayload.sessionId]?.workspaceKind) === 'browser';
        let payload = canonicalCommand({ ...rawPayload,
          ...(projectBinding?.projectId ? { projectId: projectBinding.projectId,
            projectRevision: projectBinding.projectRevision } : {}),
          ...(conversationBinding ? { conversationId: conversationBinding } : {}),
          ...(browserBinding ? { workspaceKind: 'browser', initialUrls: taskAction
            ? rootSource.payload.initialUrls : initialBrowserUrls(rawPayload.text, context.browserReader) } : {}) }, state.hostId, true);
        const prior = Object.values(state.commands).find((command) => command.requestId === payload.requestId);
        if (prior && payload.kind === 'session.message' && (payload.attachments || payload.originalAttachments)) {
          // Compare the canonical request against its durable command before
          // touching staging, which acceptance may already have released.
          payload = canonicalCommand({ ...payload, modelInputHash: prior.payload.modelInputHash }, state.hostId, true);
        } else if (payload.kind === 'session.message' && (payload.attachments || payload.originalAttachments)) {
          const staged = payload.attachments ? await context.sharedAttachmentStores.get(ownerId).resolve({
            sessionId: payload.sessionId, requestId: payload.requestId, attachments: payload.attachments }) : [];
          const localPaths = await materializeTruncatedTextAttachments(context, ownerId, payload.sessionId,
            staged, payload.originalAttachments, payload.attachmentMessageId);
          payload = canonicalCommand({ ...payload, modelInputHash: digest(modelTextWithAttachments(
            payload.text, staged, payload.originalAttachments, localPaths)) }, state.hostId, true);
        }
        context.requireOpen();
        if (context.storageFault) throw failure('STORAGE_UNAVAILABLE', 503);
        if (payload.kind === 'desktop.open_app' && typeof context.backend.openDesktopApp !== 'function') {
          throw failure('CAPABILITY_UNAVAILABLE', 503);
        }
        if (payload.kind === 'desktop.open_app' && !context.hostOwner(ownerId)) {
          throw failure('CAPABILITY_UNAVAILABLE', 403);
        }
        if (payload.kind === 'session.create' && !context.modelSelectable(ownerId, payload.modelProfileId)) {
          throw failure('MODEL_UNAVAILABLE', 422);
        }
        const payloadHash = digest(JSON.stringify(payload));
        requireSendRequestId(context, state, payload);
        if (prior) {
          if (prior.payloadHash !== payloadHash) throw failure('REQUEST_CONFLICT', 409);
          return context.json(response, 202, taskAction
            ? { task: await context.taskDetail(state, rootTaskId), command: publicCommand(prior) }
            : adoptionId ? { ...context.conversationProjection(ownerId, adoptionId), command: publicCommand(prior) }
              : { command: await creationReceipt(publicCommand(prior)) });
        }
        if (payload.kind === 'session.message' && !taskAction) protectMainSession(state, payload.sessionId, 'MAIN_CHAT_ROUTE_REQUIRED');
        requireSendProject(state, payload);
        if (taskAction === 'supplement' &&
            (rootSource.taskControl?.state === 'stop_requested' || context.taskHasUnknownEffects(state, rootTaskId))) {
          throw failure('TASK_NOT_READY', 409);
        }
        const resumeReady = taskAction === 'resume' && rootSource.taskControl?.state === 'stop_requested'
          ? (await context.taskStopEvidence(state, rootTaskId)).ready : false;
        if (taskAction === 'resume' && !resumeReady) throw failure('TASK_NOT_READY', 409);
        // A session must be bound to this owner before even the read-only
        // backend preflight can inspect its model or history.
        requireSendSession(context, ownerId, state, payload);
        if (payload.kind === 'session.message') {
          const catalog = await context.backend.listModels({ ownerId });
          const model = catalog.find(row => row.id === state.sessions[payload.sessionId].modelProfileId);
          if (model) context.usage.assertAllowed(ownerId, model);
        }
        requireSendSync(context, ownerId, deviceId, state, payload);
        await requireSendAttachments(context, ownerId, payload);
        const preflightKey = `${ownerId}|${payload.requestId}`;
        const preflightHash = payload.sideChat?.requestHash ?? payloadHash;
        const pendingPreflight = context.pendingPreflights.get(preflightKey);
        if (pendingPreflight && pendingPreflight.hash !== preflightHash) throw failure('REQUEST_CONFLICT', 409);
        let preflight;
        if (pendingPreflight) preflight = pendingPreflight.promise;
        else {
          preflight = context.callBackend(() => context.backend.preflight({ ...payload, ownerId }));
          context.pendingPreflights.set(preflightKey, { hash: preflightHash, promise: preflight });
          preflight.finally(() => {
            if (context.pendingPreflights.get(preflightKey)?.promise === preflight) {
              context.pendingPreflights.delete(preflightKey);
            }
          }).catch(() => {});
        }
        try { await preflight; }
        catch (error) { throw failure(safeCode(error), error?.code === 'MODEL_UNAVAILABLE' ? 422
          : error?.code === 'SESSION_READ_ONLY' ? 409 : 503); }
        context.requireOpen();
        const result = await context.serial(async () => {
          context.requireOpen();
          const current = context.authenticate(request, 'commands:write');
          if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
          const latest = context.accountState(ownerId);
          requireSendRequestId(context, latest, payload);
          const existing = Object.values(latest.commands).find((command) =>
            command.ownerId === ownerId && command.requestId === payload.requestId);
          if (existing) {
            if (existing.payloadHash !== payloadHash && !(payload.sideChat &&
                existing.payload.sideChat?.requestHash === payload.sideChat.requestHash)) throw failure('REQUEST_CONFLICT', 409);
            return publicCommand(existing);
          }
          if (payload.sideChat) context.sideChats.validatePrepared(ownerId, payload.sideChat);
          if (adoptionId) {
            const fresh = context.conversationSnapshot(ownerId, adoptionId);
            if (!context.sourceDevicesUpgraded(ownerId, fresh)) {
              throw failure('SOURCE_DEVICE_UPGRADE_REQUIRED', 409);
            }
            const turns = Object.values(latest.conversationLocalTurns ?? {})
              .filter((item) => item.conversationId === adoptionId);
            const running = turns.some((item) => context.localTurnState(fresh, item) === 'running');
            const uncertain = turns.some((item) => context.localTurnState(fresh, item) === 'uncertain');
            if (latest.conversationBindings?.[adoptionId] || running ||
                (uncertain && body.acknowledgeUncertainLocalTurn !== true) ||
                (fresh.unfinished && !(uncertain && body.acknowledgeUncertainLocalTurn === true))) {
              throw failure('CONVERSATION_NOT_READY', 409);
            }
            if (fresh.latestSeq !== body.expectedSyncSeq ||
                buildConversationContext(fresh).contextHash !== payload.contextHash) {
              throw failure('CONVERSATION_SYNC_CHANGED', 409);
            }
          }
          requireSendProject(latest, payload);
          if (taskAction) {
            const source = context.taskSource(latest, rootTaskId);
            if (source.sessionId !== payload.sessionId ||
                (taskAction === 'supplement' && (source.taskControl?.state === 'stop_requested' ||
                  context.taskHasUnknownEffects(latest, rootTaskId))) ||
                (taskAction === 'resume' &&
                  (source.taskControl?.state !== 'stop_requested' ||
                    source.taskControl.updatedAt !== rootSource.taskControl.updatedAt ||
                    source.taskControl.stopRequests.length !== rootSource.taskControl.stopRequests.length))) {
              throw failure('TASK_NOT_READY', 409);
            }
          }
          if (!Object.hasOwn(latest.devices, deviceId) || latest.devices[deviceId].revoked ||
              !latest.devices[deviceId].scopes.includes('commands:write')) throw failure('UNAUTHORIZED', 401);
          requireSendSession(context, ownerId, latest, payload);
          requireSendSync(context, ownerId, deviceId, latest, payload);
          await requireSendAttachments(context, ownerId, payload);
          const recorded = Object.values(latest.commands);
          if (recorded.length >= MAX_COMMANDS ||
              recorded.reduce((bytes, command) => bytes +
                (typeof command.payload.text === 'string' ? Buffer.byteLength(command.payload.text, 'utf8') : 0), 0) +
                (typeof payload.text === 'string' ? Buffer.byteLength(payload.text, 'utf8') : 0) > MAX_UNRECONCILED_TEXT_BYTES) {
            throw failure('CAPACITY_LIMIT', 429);
          }
          const commandId = `cmd-${randomUUID()}`;
          const sessionId = payload.kind === 'session.create' ? `session-${randomUUID()}` : payload.sessionId;
          const now = new Date().toISOString();
          await context.mutate(ownerId, (next) => {
            if (adoptionId) {
              next.conversationBindings ??= {};
              if (Object.keys(next.conversationBindings).length >= 500) throw failure('CAPACITY_LIMIT', 429);
              next.conversationBindings[adoptionId] = { conversationId: adoptionId,
                ownerId, sessionId, modelProfileId: payload.modelProfileId, revision: 1,
                status: 'creating', cutoverSyncSeq: body.expectedSyncSeq,
                ...adoptionContext, adoptRequestId: payload.requestId,
                adoptCommandId: commandId, createdAt: now, updatedAt: now };
            }
            next.commands[commandId] = {
              commandId, ownerId: next.ownerId, requestId: payload.requestId,
              payloadHash, payload, sourceDeviceId: deviceId,
              ...(['password', 'cloud', 'desktop'].includes(latest.devices[deviceId].authKind)
                ? { sourceAuthEpoch: latest.devices[deviceId].authEpoch } : {}),
              targetDeviceId: payload.targetDeviceId, kind: payload.kind,
              ...(taskAction ? { rootTaskId, taskAction } : {}),
              ...(sessionId ? { sessionId } : {}), ...(payload.appId ? { appId: payload.appId } : {}),
              state: 'pending', createdAt: now, updatedAt: now,
            };
            if (taskAction === 'resume') {
              const control = next.commands[rootTaskId].taskControl;
              control.state = 'active'; control.updatedAt = now;
            }
          });
          context.schedule(ownerId, commandId);
          return publicCommand(context.accountState(ownerId).commands[commandId]);
        });
        return context.json(response, 202, taskAction
          ? { task: await context.taskDetail(context.accountState(ownerId), rootTaskId), command: result }
          : adoptionId ? { ...context.conversationProjection(ownerId, adoptionId), command: result }
            : { command: await creationReceipt(result) });
      }
      throw failure('NOT_FOUND', 404);
    } catch (error) {
      if (response.headersSent) return response.destroy();
      const code = PUBLIC_CODES.has(error?.code) ? error.code : 'SERVICE_UNAVAILABLE';
      const status = code === 'SERVICE_UNAVAILABLE' ? 503
        : Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 503;
      context.json(response, status, { error: { code,
        ...(Number.isInteger(error?.nativeStatus) ? { nativeStatus: error.nativeStatus, nativeCode: error.nativeCode } : {}) } });
    }
  }

  return {
    handle,
    handleScoped
  };
}
