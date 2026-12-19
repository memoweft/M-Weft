import assert from 'node:assert/strict'
import test from 'node:test'
import { installPreparedUpdate, sanitizeUpdateFailure } from '../src/update-policy.ts'
test('explicit native install waits for an idle host and a successful pre-upgrade backup', async () => {
  const calls: string[] = []
  const input = { ready: () => true, idle: async () => { calls.push('idle'); return true },
    beforeInstall: async () => { calls.push('backup') }, install: () => { calls.push('install'); return true } }
  assert.equal(await installPreparedUpdate(input), true)
  assert.deepEqual(calls, ['idle', 'backup', 'idle', 'install'])
  calls.length = 0
  assert.equal(await installPreparedUpdate({ ...input, idle: async () => false }), false)
  assert.deepEqual(calls, [])
  assert.equal(await installPreparedUpdate({ ...input, beforeInstall: async () => { throw new Error('backup failed') } }), false)
  assert.deepEqual(calls, ['idle'])
  calls.length = 0; let idle = true
  assert.equal(await installPreparedUpdate({ ...input, idle: async () => idle, beforeInstall: async () => { idle = false } }), false)
  assert.deepEqual(calls, [])
})
test('sanitizeUpdateFailure recognizes Chromium net::ERR_* proxy and network failures', () => {
  for (const msg of [
    'Error: net::ERR_PROXY_CONNECTION_FAILED',
    'Error: net::ERR_TIMED_OUT',
    'Error: net::ERR_CONNECTION_RESET',
    'Error: net::ERR_NAME_NOT_RESOLVED',
    'TypeError: fetch failed',
  ]) {
    assert.equal(sanitizeUpdateFailure(new Error(msg)), '无法连接更新源。请检查网络或稍后重试。')
  }
})
