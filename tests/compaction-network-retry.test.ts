import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('transient connect timeout is detected without falsely matching idle stream timeout', async () => {
  // Read pure helper directly so test does not require vendor subpath resolution.
  const src = readFileSync('src/plugins/weftmate-compaction.mjs', 'utf8');
  const match = src.match(/export function isTransientNetworkFailure\([\s\S]*?\n\}/);
  assert.ok(match, 'isTransientNetworkFailure must be exported');
  const sandbox: any = {};
  runInNewContext(match[0].replace('export ', ''), sandbox);
  const fn = sandbox.isTransientNetworkFailure;

  assert.equal(fn({ code: 'TIMEOUT', message: 'Request timed out.: Connect Timeout Error (attempted address: model.test:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)' }), true);
  assert.equal(fn({ code: 'TIMEOUT', cause: { code: 'ECONNRESET' } }), true);
  assert.equal(fn({ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms' }), false);
  assert.equal(fn({ code: 'TIMEOUT' }), false);
});
