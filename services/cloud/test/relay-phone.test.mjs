/** CI-R1: synthetic phone over the actual 443 content relay. No daily data or model keys. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { relayFixture, waitFor } from './relay-fixture.mjs';
import { registration, appDevice, control, refresh, proof } from './app-helpers.mjs';
import '../../../tests/helpers/posix-project-fixture.mjs';
import { servePersonalAccessUi } from '../../../src/personal-access-ui/index.mjs';
const { createPersonalAccessService } = await import('../../../src/personal-access/index.mjs');
const { phoneRuntime, scenarioUserText } = await import('./relay-phone-runtime.mjs');
import { approvePhoneOperation } from '../../../tests/helpers/phone-approval.mjs';

const pause = ms => new Promise(r => setTimeout(r, ms));
test('Relay phone first input and file task', {
  skip: process.env.WEFTMATE_RELAY_E2E !== 'true' && 'Linux full-chain opt-in required', timeout: 330_000,
}, async t => {
  const startedAt = Date.now(), report = { synthetic: true, switches: [], approvals: [], requests: [] }, runtimeLogs = [];
  const evidence = resolve(process.env.WEFTMATE_RELAY_PHONE_REPORT ?? '.local/relay-phone'); await mkdir(evidence, { recursive: true });
  let infra, runtime, host, browser, phone;
  try {
    infra = await relayFixture(t, { liveClock: true }); const { f, root, frpDir, frontPort } = infra;
    assert.equal(frontPort, 443, 'this scenario must exercise the public 443 frontend');
    runtime = await phoneRuntime(root, runtimeLogs);
    host = await createPersonalAccessService({ root: join(root, 'host'), port: 0, backend: runtime.backend, uiHandler: servePersonalAccessUi,
      cloudIdentity: { issuer: f.config.issuer, allowInsecureLoopback: true },
      relay: { binary: join(frpDir, 'frpc'), transportCaFile: join(infra.infra, 'cert.pem'), developmentTls: true,
        connectAddress: '127.0.0.1', connectPort: frontPort, observe: infra.diagnostics.observe, diagnostic: e => runtimeLogs.push(e.message) } });
    runtime.setHost(host); await runtime.start(); const started = await host.start();
    const direct = async (route, body, auth, method = body === undefined ? 'GET' : 'POST', headers = {}) => {
      const response = await fetch(started.origin + '/personal/v1' + route, { method, signal: AbortSignal.timeout(15_000),
        headers: { origin: started.origin, 'content-type': 'application/json', ...(auth ? { cookie: auth.cookie, 'x-weftmate-csrf': auth.csrfToken,
          'x-weftmate-desktop': host.libraryDesktopToken } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
    };
    await registration(f); const desktop = await appDevice(f, 'desktop');
    const native = await direct('/auth/desktop', {}, undefined, 'POST', { 'x-weftmate-desktop': host.libraryDesktopToken });
    assert.equal(native.status, 200, JSON.stringify(native.data));
    const local = { cookie: native.cookie, csrfToken: native.data.csrfToken };
    const nonce = await direct('/auth/cloud-nonce', {});
    const logged = await direct('/auth/cloud-desktop', { accessToken: desktop.tokens.access_token, deviceName: '合成电脑' }, local, 'POST',
      { dpop: await proof(desktop, started.origin + '/personal/v1/auth/cloud-desktop', desktop.tokens.access_token, { nonce: nonce.data.nonce }) });
    assert.equal(logged.status, 200, JSON.stringify(logged.data));
    assert.equal(logged.data.device.id, native.data.device.id, 'cloud login retains the native local session');
    await waitFor(() => host.relayStatus().state === 'online', 'relay not online');
    const base = host.relayStatus().baseUrl, domain = new URL(base).hostname;
    const pairing = await direct('/cloud/pairings', {}, local); assert.equal(pairing.status, 201);
    // This test uses the QR certificate pin, then exercises ordinary cloud login.
    assert.equal((await direct('/cloud/pairings/decision', {challenge:pairing.data.challenge,decision:'cancel'}, local)).data.state,'cancelled');
    browser = await chromium.launch({ headless: true, args: ['--no-proxy-server', `--host-resolver-rules=MAP ${domain} 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${Buffer.from(pairing.data.tlsSpki, 'base64url').toString('base64')}`] });
    phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    phone.setDefaultTimeout(15_000);
    // The real cloud helpers perform identity setup. Capture the unmodified
    // UI core only to hydrate it from the approved host's real /auth/me result;
    // no cloud tokens, UI behavior, history or business responses are faked.
    await phone.addInitScript(() => {
      globalThis.__ciR1SendTrace = [];
      for (const type of ['pointerdown', 'pointerup', 'click', 'submit']) document.addEventListener(type, event => {
        if (event.target.closest?.('#message-form')) globalThis.__ciR1SendTrace.push({type, target:event.target.tagName, id:event.target.id, action:document.getElementById('send-message')?.dataset.action, buttonType:document.getElementById('send-message')?.type, disabled:document.getElementById('send-message')?.disabled});
      }, true);
      let value;
      Object.defineProperty(globalThis, 'WeftUiCore', { configurable: true,
        get: () => value, set: module => {
          value = module; const create = module.create;
          module.create = function(...args) {
            const core = create.apply(this, args), initialize = core.initializeCloudAccount;
            globalThis.__ciR1Ui = args[0].effects;
            const sendDraft = core.sendDraft;
            core.sendDraft = function(...params) {
              globalThis.__ciR1SendTrace.push({type:'sendDraft',reason:core.sendBlocker(params[0] ?? globalThis.__ciR1Ui.readMessageDraft(),core.inMainChat?.())});
              return sendDraft.apply(this,params);
            };
            // The fixture supplies its approved session after normal startup. A
            // still-pending cloud credential read may otherwise return to login
            // after this injection, even though all business requests succeeded.
            core.initializeCloudAccount = function(...input) {
              const result = initialize.apply(this, input), load = core.load;
              core.load = function(...params) { const pending = load.apply(this, params); globalThis.__ciR1Startup = pending; return pending; };
              return result;
            };
            globalThis.__ciR1Core = core; return core;
          };
        } });
    });
    const routeViolations = [], pageErrors = [];
    phone.on('pageerror', error => pageErrors.push(error.message));
    // Reject any browser escape before dispatch, including a direct host port.
    await phone.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.protocol === 'https:' && url.hostname === domain && (url.port || '443') === '443') return route.continue();
      routeViolations.push({ origin: url.origin, path: url.pathname }); await route.abort();
    });
    phone.on('request', request => {
      const url = new URL(request.url()); report.requests.push({ method: request.method(), origin: url.origin, port: url.port || '443', path: url.pathname });
    });
    phone.on('response', response => {
      const url = new URL(response.url()); if (url.pathname.startsWith('/personal/v1')) (report.responses ??= []).push({ path: url.pathname, status: response.status() });
    });
    phone.on('requestfailed', request => (report.failedRequests ??= []).push({ path: new URL(request.url()).pathname, error: request.failure()?.errorText }));
    await phone.goto(base + '/personal/v1/ui/');
    // Registration, PKCE and DPoP use the real cloud helpers. The host exchange
    // and all subsequent phone content requests go through the browser relay.
    const device = await appDevice(f, 'ci-r1-phone');
    const selected = (await control(device, '/hosts/connect', { hostId: started.hostId })).data;
    assert.equal(selected.approval, 'trusted'); assert.equal(selected.pairingRequired,false);
    await refresh(device, selected.resource);
    const phoneApi = async (route, body, method = body === undefined ? 'GET' : 'POST', headers = {}) => phone.evaluate(async ({ route, body, method, headers }) => {
      const me = await (await fetch('/personal/v1/auth/me')).json();
      const response = await fetch('/personal/v1' + route, { method, signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json', 'x-weftmate-csrf': me.csrfToken ?? '', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    }, { route, body, method, headers });
    const exchange = async () => {
      const nonce = await phoneApi('/auth/cloud-nonce', {});
      return phoneApi('/auth/cloud-session', { accessToken: device.tokens.access_token, deviceName: '合成中继手机' }, 'POST',
        { dpop: await proof(device, base + '/personal/v1/auth/cloud-session', device.tokens.access_token, { nonce: nonce.data.nonce }) });
    };
    assert.equal((await phoneApi('/sessions')).status, 401, 'a device without a verified cloud exchange must not see content');
    const login = await exchange(); assert.equal(login.status, 200, JSON.stringify(login.data));
    assert.ok(login.data.hostTrust?.trustToken);
    assert.equal((await phoneApi('/sessions')).status,200); report.deviceLogin = true;
    // Disable onboarding only via its existing API; no UI or business responses are mocked.
    await phoneApi('/onboarding', { step: 'first', completed: true }, 'PATCH');
    const settle = async command => {
      let result;
      await waitFor(async () => { result = (await phoneApi('/commands/' + command.commandId)).data.command;
        if (['rejected', 'uncertain'].includes(result?.state)) throw new Error(JSON.stringify(result));
        return result?.state === 'accepted_by_dsh'; }, 'command receipt timeout');
      return result;
    };
    const enterApprovedSession = async () => {
      await phone.waitForFunction(() => globalThis.__WeftUiStarted === true);
      await phone.getByRole('heading', { name: '登录 M-Weft', exact: true }).waitFor();
      await phone.evaluate(async () => {
        await globalThis.__ciR1Startup;
        const response = await fetch('/personal/v1/auth/me'); if (!response.ok) throw new Error('approved host session missing');
        globalThis.__ciR1Core.acceptSession(await response.json());
        await Promise.race([globalThis.__ciR1Core.enterAssistant(), new Promise((_, reject) => setTimeout(() => reject(new Error('approved UI hydration timeout')), 20_000))]);
      });
      await phone.locator('#assistant-view').waitFor();
    };
    const sessions = [];
    for (let i = 0; i < 2; i++) {
      const accepted = await phoneApi('/commands', { requestId: randomUUID(), kind: 'session.create', targetDeviceId: started.hostId, modelProfileId: 'synthetic' });
      assert.equal(accepted.status, 202, JSON.stringify(accepted.data)); const created = await settle(accepted.data.command);
      const title = `合成中继会话 ${i + 1}`;
      assert.equal((await phoneApi(`/sessions/${created.sessionId}/metadata`, { title }, 'PATCH')).status, 200);
      sessions.push({ sessionId: created.sessionId, title });
    }
    await phone.reload(); await enterApprovedSession();
    const draft = phone.locator('#message-text'), send = phone.locator('#send-message');
    let delayed = null;
    await phone.route('**/personal/v1/**/events*', async route => {
      const url = new URL(route.request().url());
      if (delayed && url.pathname.includes(delayed.sessionId) && !url.searchParams.has('afterSeq')) {
        delayed.count++; await pause(2000); await route.continue();
      } else await route.continue();
    });
    const select = async session => {
      const toggle = phone.getByRole('button', { name: '切换会话侧栏', exact: true });
      if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
      await phone.getByRole('button',{name:'筛选最近对话',exact:true}).click();
      await phone.getByRole('menu',{name:'最近对话类型',exact:true}).getByRole('menuitemradio',{name:'全部',exact:true}).click();
      const row = phone.locator(`[data-session-id="${session.sessionId}"]`);
      const visibleTitle = await phone.evaluate(id => globalThis.__ciR1Core.state.sessions.find(s => s.sessionId === id)?.title, session.sessionId) ?? session.title;
      const button = row.getByRole('button', { name: visibleTitle, exact: true });
      await button.click();
    };
    for (let i = 0; i < 10; i++) {
      const session = sessions[i % 2]; delayed = { sessionId: session.sessionId, count: 0 };
      await select(session);
      assert.equal(await draft.isDisabled(), true, 'history loading must disable first input');
      // Real key events immediately after selection cannot alter a disabled textarea.
      await draft.press('x'); assert.equal(await draft.inputValue(), '', 'loading input must not enter a draft');
      await waitFor(() => draft.isEnabled(), 'composer did not unlock');
      assert.ok(delayed.count > 0, 'the 2s history delay must actually run');
      const text = `CI_R1_FIRST_INPUT_${i}_解锁后第一次输入，中文和 ASCII 全部保留。`;
      await draft.fill(text); await pause(300); assert.equal(await draft.inputValue(), text, 'first input lost characters');
      assert.equal(await send.getAttribute('type'),'submit','first typing must immediately select a submit action');
      await waitFor(() => send.isEnabled(), 'first input cannot be sent');
      if (i === 0) {
        const before = await send.boundingBox();
        await phone.evaluate(() => { globalThis.__ciR1PressedIcon = document.getElementById('send-message').firstElementChild; });
        await phone.mouse.move(before.x+before.width/2,before.y+before.height/2); await phone.mouse.down();
        await phone.evaluate(() => globalThis.__ciR1Ui.updateAvailability());
        await pause(100);
        const during = await send.boundingBox();
        assert.ok(Math.abs(before.x-during.x)<1 && Math.abs(before.y-during.y)<1,'composer refresh moved the pressed send button');
        assert.equal(await phone.evaluate(() => __ciR1PressedIcon.isConnected),true,'composer refresh replaced the pressed icon');
        await phone.mouse.up();
      } else await send.click();
      await waitFor(async () => {
        const events = (await phoneApi(`/sessions/${session.sessionId}/events?limit=100`)).data.events;
        return events.some(e => e.type === 'user.message' && e.data?.text === text) && events.at(-1)?.type === 'turn.ended';
      }, 'first send did not complete');
      const events = (await phoneApi(`/sessions/${session.sessionId}/events?limit=100`)).data.events;
      assert.equal(events.filter(e => e.type === 'user.message' && e.data?.text === text).length, 1, 'first input sent more than once');
      assert.equal(runtime.requests.filter(r => scenarioUserText(r.messages) === text).length, 1, 'model turn duplicated');
      report.switches.push({ iteration: i, sessionId: session.sessionId, historyDelayMs: 2000, delayedRequests: delayed.count, lostCharacters: 0, sends: 1 });
      delayed = null;
    }
    await phone.screenshot({ path: join(evidence, 'first-input.png') });
    // MODE-1 requires a chosen folder. Linux uses the existing POSIX inspector
    // fixture; command execution, project bounds and approvals are real.
    const registeredProject = await direct('/projects', { requestId: randomUUID(), name: '合成中继项目', rootPath: runtime.project, permission: 'write' }, local);
    assert.equal(registeredProject.status, 201, JSON.stringify(registeredProject.data));
    const accepted = await phoneApi(`/projects/${registeredProject.data.project.projectId}/sessions`, { requestId: randomUUID(), modelProfileId: 'synthetic' });
    assert.equal(accepted.status, 202, JSON.stringify(accepted.data)); const created = await settle(accepted.data.command);
    const fileSession = { sessionId: created.sessionId, title: '合成中继文件任务' };
    await phoneApi(`/sessions/${created.sessionId}/metadata`, { title: fileSession.title }, 'PATCH');
    assert.equal((await phoneApi(`/sessions/${created.sessionId}/approval-mode`, { mode: 'ask' }, 'PATCH')).status, 200);
    await phone.reload(); await enterApprovedSession(); await select(fileSession);
    await waitFor(() => draft.isEnabled(), 'file task composer locked');
    await draft.fill('CI_R1_FILE_TASK：在合成项目里读取 input.txt，新建 result.txt，再读回核验内容。');
    assert.equal(await send.getAttribute('type'),'submit','file task first typing must immediately select a submit action');
    await send.click();
    const approvedIds = new Set();
    await waitFor(async () => {
      const rows = (await phoneApi(`/sessions/${created.sessionId}/approvals`)).data.approvals ?? [];
      const pending = rows.find(row => row.status === 'pending' && !approvedIds.has(row.approvalId));
      if (pending) {
        const geometry=await approvePhoneOperation(phone,pending,async()=>phone.screenshot({path:join(evidence,`approval-${approvedIds.size+1}.png`)}));
        approvedIds.add(pending.approvalId); report.approvals.push({ approvalId: pending.approvalId, toolName: pending.toolName, scope:'once', geometry });
        // The tool may finish between two polls, moving the row from answered to resolved; the decision fields stay.
        await waitFor(async()=>{const rows=(await phoneApi(`/sessions/${created.sessionId}/approvals`)).data.approvals??[];const answered=rows.find(row=>row.approvalId===pending.approvalId);if(!['answered','resolved'].includes(answered?.status))return false;assert.equal(answered.decisionOutcome,'allowed-once');assert.equal(answered.decisionScope,'once');return true;},'phone approval answer was not accepted');
      }
      const events = (await phoneApi(`/sessions/${created.sessionId}/events?limit=100`)).data.events;
      const terminal = events.find(e => e.type === 'turn.ended');
      if (terminal && terminal.data?.reason !== 'completed') throw new Error('native task failed: ' + JSON.stringify(events));
      return events.some(e => e.type === 'turn.ended' && e.data?.reason === 'completed');
    }, 'file task did not complete', 90_000);
    assert.ok(approvedIds.size >= 2, 'phone must approve at least twice');
    assert.equal(await runtime.readOutput(), runtime.content);
    const library = (await phoneApi('/library?search=result.txt')).data;
    const item = library.items.find(item => item.name === 'result.txt' || item.fileName === 'result.txt'); assert.ok(item, JSON.stringify(library));
    assert.equal(item.source.sessionId, created.sessionId, 'library provenance must belong to this task');
    assert.equal(item.source.callId, 'ci-r1-2', 'library record must come from the native write');
    const preview = (await phoneApi(`/library/${item.id}/preview`)).data;
    assert.ok(JSON.stringify(preview).includes(runtime.content.trim()), 'relay library preview does not match disk readback');
    const taskRequests = runtime.requests.filter(r => scenarioUserText(r.messages).startsWith('CI_R1_FILE_TASK'));
    assert.equal(taskRequests.length, 5, 'load/read/write/readback/finish must run once each');
    const inputRead = taskRequests[2].messages.find(m => m.role === 'tool' && m.tool_call_id === 'ci-r1-1');
    assert.ok(JSON.stringify(inputRead?.content).includes(runtime.content.trim()), 'native source read must reach the model before writing');
    assert.ok(taskRequests.at(-1).messages.filter(m => m.role === 'tool').some(m => JSON.stringify(m.content).includes(runtime.content.trim())), 'model did not read the native file result');
    assert.deepEqual(routeViolations, []); assert.deepEqual(pageErrors, []);
    assert.ok(report.requests.length > 0); assert.ok(report.requests.every(r => r.origin === base && r.port === '443'));
    report.fileTask = { completed: true, approvals: approvedIds.size, fileContent: runtime.content, libraryId: item.id, modelSteps: taskRequests.length };
    report.relay = { base, port: 443, realHAProxy: true, realFrp: true, tlsAtHost: true, directBrowserRequests: 0 };
    await phone.getByText('CI_R1_FILE_TASK_COMPLETED', { exact: true }).waitFor();
    await phone.screenshot({ path: join(evidence, 'file-task-completed.png') }); report.passed = true;
  } catch (error) {
    try { infra?.diagnostics.dump(host?.relayStatus()); } catch {}
    report.passed = false; report.error = error.stack;
    report.sendTrace = await phone?.evaluate(() => globalThis.__ciR1SendTrace).catch(() => []);
    report.ui = await phone?.evaluate(() => { const s = globalThis.__ciR1Core?.state; return s && { currentView: s.currentView, refreshing: s.refreshing,
      online: s.online, modelCount: s.models.length, sessions: s.sessions.map(row => ({ sessionId: row.sessionId, title: row.title })) }; }).catch(() => null);
    await phone?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
    if (phone) await writeFile(join(evidence, 'failure-ui.txt'), await phone.locator('body').innerText().catch(() => 'page closed'));
    throw error;
  } finally {
    report.durationMs = Date.now() - startedAt;
    await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
    await writeFile(join(evidence, 'proxy.log'), infra?.logs() ?? 'infrastructure startup failed');
    await writeFile(join(evidence, 'runtime.log'), runtimeLogs.join('\n'));
    await browser?.close(); await host?.close(); await runtime?.close();
    await infra?.close();
  }
});
