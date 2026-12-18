import { rename, writeFile } from 'node:fs/promises';

/** Serialize asynchronous snapshots and keep only the latest waiting value. */
export function createLatestFileWriter(file) {
  let pending, running, written;
  async function drain() {
    while (pending !== undefined) {
      const text = pending;
      pending = undefined;
      if (text === written) continue;
      await writeFile(`${file}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
      await rename(`${file}.tmp`, file);
      written = text;
    }
  }
  function start() {
    running = Promise.resolve().then(async () => {
      try {
        do { await drain(); } while (pending !== undefined);
      } finally {
        running = undefined;
        if (pending !== undefined) void start().catch(() => {});
      }
    });
    return running;
  }
  return text => {
    pending = text;
    return running ?? start();
  };
}
