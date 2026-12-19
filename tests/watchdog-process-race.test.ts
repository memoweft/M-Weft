import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { relevantProcesses, recoveryEnvironment } from '../src/personal-update/watchdog-commands.mjs';
const execute = promisify(execFile);
const fixture = gone => `function Get-Process { $p=[pscustomobject]@{ProcessName='WeftMate';Id=19;Gone=$false}; $p | Add-Member -MemberType ScriptProperty -Name HasExited -Value {$this.Gone}; $p | Add-Member -MemberType ScriptProperty -Name Path -Value {${gone ? '$this.Gone=$true;' : ''} return $null}; return $p }; `;
test('recovery does not inherit the old app crash-handler connection', () => {
  const env = { CHROME_CRASHPAD_PIPE_NAME: 'synthetic-pipe', CHROME_CRASHPAD_SERVER_URL: 'synthetic-url', PATH: 'synthetic-path' };
  assert.deepEqual(recoveryEnvironment(env), { PATH: 'synthetic-path', ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(env.CHROME_CRASHPAD_PIPE_NAME, 'synthetic-pipe');
});
test('a process exiting between native enumeration and Path lookup is absent, while an unreadable live process remains unknown', { skip: process.platform !== 'win32' }, async () => {
  const executor = gone => (command, args, options) => execute(command, [...args.slice(0, -1), fixture(gone) + args.at(-1)], options);
  assert.deepEqual(await relevantProcesses(['C:\\synthetic\\WeftMate.exe'], { exec: executor(true) }), []);
  await assert.rejects(relevantProcesses(['C:\\synthetic\\WeftMate.exe'], { exec: executor(false) }), { code: 'SYSTEM_QUERY_FAILED' });
});
test('GUI-launched system queries emit UTF-8 for a live executable in a Chinese path', { skip: process.platform !== 'win32' }, async () => {
  const target = 'C:\\合成目录\\WeftMate.exe';
  const prefix = "[Console]::OutputEncoding=[Text.Encoding]::GetEncoding(936); function Get-Process { [pscustomobject]@{ProcessName='WeftMate';Id=19;HasExited=$false;Path='C:\\合成目录\\WeftMate.exe'} }; ";
  const executor = (command, args, options) => execute(command, [...args.slice(0, -1), prefix + args.at(-1)], options);
  assert.deepEqual(await relevantProcesses([target], { exec: executor }), [{ ProcessId: 19, ExecutablePath: target }]);
});
test('standalone watchdog cleans up orphaned auxiliary processes after oldPid exits instead of failing check-closed-program', { timeout: 25000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-orphan-watchdog-'));
  const snapshot = join(root, 'snapshot');
  const installation = join(root, 'installation');
  const killedLog = join(root, 'killed.json');
  mkdirSync(snapshot); mkdirSync(installation); mkdirSync(join(snapshot, 'program'));
  writeFileSync(join(installation, 'original.txt'), 'v1');
  writeFileSync(join(snapshot, 'program', 'original.txt'), 'v1');
  const monitor = join(snapshot, 'monitor.mjs');
  writeFileSync(monitor, readFileSync(resolve('src/personal-update/app-watchdog.mjs'), 'utf8'));
  writeFileSync(join(snapshot, 'process-output.mjs'), readFileSync(resolve('src/process-output.mjs')));
  writeFileSync(join(snapshot, 'physical-copy.mjs'), 'export async function copyPhysicalTree(){} export async function removePhysicalTree(){}');
  writeFileSync(join(snapshot, 'watchdog-host-log.mjs'), readFileSync(resolve('src/host-log.mjs')));
  writeFileSync(join(snapshot, 'watchdog-commands.mjs'), `
import { writeFileSync } from 'node:fs';
export const STOP_PROCESS_TIMEOUT_MS = 5000;
export const REGISTRY_TIMEOUT_MS = 15000;
let orphanAlive = true;
const killed = [];
export async function boundedCommand(command, args) {
  if (command === 'taskkill.exe') {
    const pid = Number(args[1]);
    killed.push(pid);
    if (pid === 424242) orphanAlive = false;
    writeFileSync(${JSON.stringify(killedLog)}, JSON.stringify(killed));
  }
  return { stdout: '', stderr: '' };
}
export async function relevantProcesses(targets) {
  return orphanAlive ? [{ ProcessId: 424242, ExecutablePath: targets[0] }] : [];
}
`);
  writeFileSync(join(root, 'pending.json'), JSON.stringify({
    installation, snapshot, token: 'synthetic-orphan', oldPid: 2147483647, oldVersion: '1.2.7', nextVersion: '1.2.9',
    installer: join(root, 'missing-setup.exe'), installerSha256: '0'.repeat(64),
    executable: join(installation, 'WeftMate.exe'), configFile: join(root, 'desktop-config.json'),
    timeoutMs: 1000, dataDirectory: root,
  }));
  try {
    await execute(process.execPath, [monitor, root], { timeout: 20000 });
    const killed = JSON.parse(readFileSync(killedLog, 'utf8'));
    assert.deepEqual(killed, [424242], 'orphaned auxiliary process must be terminated after oldPid exits');
    const result = JSON.parse(readFileSync(join(root, 'last-result.json'), 'utf8'));
    assert.equal(result.phase, 'rolled-back', 'watchdog passed check-closed-program and reached installer/rollback phase');
    assert.notEqual(result.step, 'check-closed-program');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
