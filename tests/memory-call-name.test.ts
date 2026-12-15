import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { desktopScript, desktopScriptPaths } from './helpers/desktop-ui-source.mjs';
import { uiCoreAssets } from '../src/ui-core/manifest.mjs';

function memoryCoreFixture() {
  const context: any = { URL, URLSearchParams, Intl, TextEncoder, Blob, AbortSignal, DOMException, setTimeout, clearTimeout, setInterval, clearInterval };
  runInNewContext(desktopScriptPaths().filter(path => uiCoreAssets.some(name => path === `ui-core/${name}`)).map(desktopScript).join('\n;\n'), context);
  const effects = new Proxy({}, { get: () => () => {} });
  return context.WeftUiCore.create({
    effects,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    storage: { getItem: () => null, setItem: () => {} },
    crypto: { randomUUID: () => crypto.randomUUID() },
  });
}

test('dynamic remembered call-name updates memory display from portrait and switches cleanly when newer memory changes it', () => {
  const core = memoryCoreFixture();

  // 1. Portrait remembers 亲爱的宝贝
  core.memory.portrait = {
    updatedAt: '2026-12-15T05:00:00.000Z',
    bullets: ['称呼「亲爱的宝贝」，语气温暖亲切', '习惯远程运维'],
  };
  core.memory.items = [
    { kind: 'cognition', id: 'm1', text: '用户WinRM好像之前开过了', updatedAt: '2026-12-14T09:00:00.000Z', lifecycle: {} },
    { kind: 'cognition', id: 'm2', text: '用户连一下香港的服务器', updatedAt: '2026-12-14T08:00:00.000Z', lifecycle: {} },
  ];
  assert.equal(core.resolveRememberedCallName(), '亲爱的宝贝');
  assert.equal(core.personalizeMemoryText('用户WinRM好像之前开过了'), '亲爱的宝贝 WinRM好像之前开过了');
  assert.equal(core.personalizeMemoryText('用户连一下香港的服务器'), '亲爱的宝贝连一下香港的服务器');
  // Technical compound nouns must remain intact
  assert.equal(core.personalizeMemoryText('检查系统用户名和用户目录权限'), '检查系统用户名和用户目录权限');

  // 2. Later user asks AI to call them 云 -> newer memory overrides older portrait immediately!
  core.memory.items.unshift({
    kind: 'cognition',
    id: 'm3',
    text: '用户希望以后叫我云',
    updatedAt: '2026-12-15T06:00:00.000Z',
    lifecycle: {},
  });
  assert.equal(core.resolveRememberedCallName(), '云');
  assert.equal(core.personalizeMemoryText('用户WinRM好像之前开过了'), '云 WinRM好像之前开过了');
  assert.equal(core.personalizeMemoryText('用户连一下香港的服务器'), '云连一下香港的服务器');
});
