import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { createLanDiscoveryResponder, LAN_DISCOVERY_MAGIC } from '../src/personal-access/lan-discovery.mjs';

test('LAN discovery responder answers MWEFT_DISCOVER_V1 probes with host metadata', async () => {
  const responder = createLanDiscoveryResponder({
    hostId: 'host-test-123',
    hostName: 'DESKTOP-TEST',
    servicePort: 18186,
    discoveryPort: 0,
    bindAddress: '127.0.0.1',
  });
  const { port } = await responder.start();
  assert.ok(port > 0);
  assert.equal(responder.status().active, true);

  const client = dgram.createSocket('udp4');
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UDP discovery timed out')), 2000);
      client.once('message', (msg) => {
        clearTimeout(timer);
        resolve(JSON.parse(msg.toString('utf8')));
      });
      client.send(Buffer.from(LAN_DISCOVERY_MAGIC, 'utf8'), port, '127.0.0.1');
    });
    assert.equal(reply.service, 'm-weft-host');
    assert.equal(reply.hostName, 'DESKTOP-TEST');
    assert.equal(reply.hostId, 'host-test-123');
    assert.equal(reply.port, 18186);
  } finally {
    client.close();
    await responder.close();
    assert.equal(responder.status().active, false);
  }
});
