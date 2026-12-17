import dgram from 'node:dgram';
import os from 'node:os';

export const LAN_DISCOVERY_PORT = 41778;
export const LAN_DISCOVERY_MAGIC = 'MWEFT_DISCOVER_V1';

/**
 * Lightweight optional LAN UDP responder so M-Weft Android / iOS clients on the
 * same Wi-Fi can discover this computer with sub-10ms latency (zero secrets exposed).
 */
export function createLanDiscoveryResponder({
  hostId,
  hostName = os.hostname(),
  servicePort = 18186,
  discoveryPort = LAN_DISCOVERY_PORT,
  bindAddress = '0.0.0.0',
} = {}) {
  let socket = null;
  let boundPort = null;

  return {
    async start() {
      if (socket) return { port: boundPort };
      const candidate = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      candidate.on('message', (msg, rinfo) => {
        if (msg.toString('utf8').trim() !== LAN_DISCOVERY_MAGIC) return;
        const payload = Buffer.from(
          JSON.stringify({
            service: 'm-weft-host',
            hostName: String(hostName || os.hostname() || 'M-Weft').slice(0, 64),
            hostId: String(hostId || ''),
            port: Number(servicePort) || 18186,
          }),
          'utf8',
        );
        candidate.send(payload, rinfo.port, rinfo.address, () => {});
      });
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          candidate.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          candidate.off('error', onError);
          resolve();
        };
        candidate.once('error', onError);
        candidate.once('listening', onListening);
        candidate.bind(discoveryPort, bindAddress);
      });
      candidate.on('error', () => {});
      candidate.unref?.();
      socket = candidate;
      boundPort = candidate.address().port;
      return { port: boundPort };
    },

    async close() {
      const current = socket;
      socket = null;
      boundPort = null;
      if (!current) return;
      await new Promise((resolve) => {
        try {
          current.close(() => resolve());
        } catch {
          resolve();
        }
      });
    },

    status() {
      return { active: Boolean(socket), port: boundPort };
    },
  };
}
