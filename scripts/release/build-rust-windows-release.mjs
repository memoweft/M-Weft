/**
 * Build and sign a self-contained Pure-Rust Mweft Windows NSIS installer (`Mweft-Setup-<version>.exe`)
 * plus `latest.yml` and Ed25519-signed `manifest-app.json` compatible with BOTH:
 *   1. Legacy Electron 1.3.1 in-place watchdog upgrade (`electron-updater` + `app-watchdog.mjs`)
 *   2. Pure-Rust Mweft 2.x native self-updater (`weft-updater`)
 *
 * Usage:
 *   WEFTMATE_UPDATE_PRIVATE_KEY_PATH=/path/to/ed25519-private.pem \
 *     node scripts/release/build-rust-windows-release.mjs \
 *       --version 2.0.0 --channel stable --exe /path/to/mweft.exe --output /path/to/out --notes "Release notes"
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { signManifest, signingKeyFromEnvironment, verifyManifest } from '../../src/personal-update/manifest.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--') && i + 1 < argv.length) {
      out[k.slice(2)] = argv[++i];
    }
  }
  return out;
}

async function fileDigests(filePath) {
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  let size = 0;
  for await (const chunk of createReadStream(filePath)) {
    size += chunk.length;
    sha256.update(chunk);
    sha512.update(chunk);
  }
  return {
    size,
    sha256: sha256.digest('hex'),
    sha512Base64: sha512.digest('base64'),
  };
}

function findMakensis(explicit) {
  if (explicit && existsSync(explicit)) return explicit;
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    join(localAppData, 'electron-builder', 'Cache', 'nsis-3.0.4.1', 'nsis-3.0.4.1-1mx3n', 'makensis.exe'),
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return 'makensis';
}

const args = parseArgs(process.argv.slice(2));
const repoRoot = resolve(import.meta.dirname, '../..');
const version = args.version || '2.0.0';
const channel = args.channel || 'stable';
const exePath = resolve(args.exe || '');
const outRoot = resolve(args.output || join(repoRoot, '.local', 'windows-rust-release', version));
const notes = args.notesFile ? (await readFile(resolve(args.notesFile), 'utf8')).trim() : (args.notes || '');
const makensis = findMakensis(args.makensis);

if (!exePath || !existsSync(exePath)) {
  throw new Error(`Missing release executable (--exe): ${exePath}`);
}

const privateKeyPem = await signingKeyFromEnvironment();
const trustedKeys = JSON.parse(await readFile(join(repoRoot, 'src/personal-update/trusted-keys.json'), 'utf8'));

const stageDir = join(outRoot, 'stage');
const uploadRoot = join(outRoot, 'upload', 'updates', 'windows', 'x64', channel);
const versionFilesDir = join(uploadRoot, 'files', 'app', version);

await rm(stageDir, { recursive: true, force: true });
await rm(uploadRoot, { recursive: true, force: true });
await mkdir(join(stageDir, 'resources', 'app.asar'), { recursive: true });
await mkdir(versionFilesDir, { recursive: true });

// 1. Stage Pure-Rust binary as WeftMate.exe + UI assets + 1.3.1 watchdog compatibility marker
await copyFile(exePath, join(stageDir, 'WeftMate.exe'));
await cp(join(repoRoot, 'src', 'personal-access-ui'), join(stageDir, 'resources', 'personal-access-ui'), { recursive: true });
await cp(join(repoRoot, 'src', 'ui-core'), join(stageDir, 'resources', 'ui-core'), { recursive: true });
await copyFile(join(repoRoot, 'src', 'personal-update', 'trusted-keys.json'), join(stageDir, 'resources', 'update-trusted-keys.json'));
await writeFile(
  join(stageDir, 'resources', 'app.asar', 'package.json'),
  JSON.stringify({ name: 'm-weft', productName: 'M-Weft', version }, null, 2) + '\n',
  'utf8',
);

// 2. Compile self-contained NSIS installer via makensis
const installerName = `M-Weft-Setup-${version}.exe`;
const installerOut = join(outRoot, installerName);
const nsiScript = join(repoRoot, 'scripts', 'release', 'mweft-rust.nsi');
const iconFile = join(repoRoot, 'build', 'icon.ico');
const res = spawnSync(
  makensis,
  [
    '/INPUTCHARSET',
    'UTF8',
    `/DAPP_VERSION=${version}`,
    `/DSTAGE_DIR=${stageDir}`,
    `/DOUT_FILE=${installerOut}`,
    `/DICON_FILE=${iconFile}`,
    nsiScript,
  ],
  { stdio: 'inherit', windowsHide: true },
);
if (res.status !== 0) {
  throw new Error(`makensis failed with exit code ${res.status}`);
}

// 3. Compute SHA-256 / SHA-512 and generate electron-updater latest.yml + signed manifest-app.json
const installerDigests = await fileDigests(installerOut);
const publishedAt = new Date().toISOString();
const ymlName = channel === 'preview' ? 'preview.yml' : 'latest.yml';
const latestYml = [
  `version: ${version}`,
  'files:',
  `  - url: ${installerName}`,
  `    sha512: ${installerDigests.sha512Base64}`,
  `    size: ${installerDigests.size}`,
  `path: ${installerName}`,
  `sha512: ${installerDigests.sha512Base64}`,
  `releaseDate: '${publishedAt}'`,
  '',
].join('\n');

const ymlPath = join(uploadRoot, ymlName);
await writeFile(ymlPath, latestYml, 'utf8');
await copyFile(installerOut, join(uploadRoot, installerName));
await copyFile(installerOut, join(versionFilesDir, installerName));
await copyFile(ymlPath, join(versionFilesDir, ymlName));

const ymlDigests = await fileDigests(ymlPath);
const unsignedManifest = {
  schemaVersion: 1,
  layer: 'app',
  version,
  channel,
  minAppVersion: '0.1.0',
  minHostVersion: '0.1.0',
  files: [
    { path: installerName, size: installerDigests.size, sha256: installerDigests.sha256 },
    { path: ymlName, size: ymlDigests.size, sha256: ymlDigests.sha256 },
  ],
  publishedAt,
  assetBase: `./files/app/${version}/`,
  releaseNotes: notes,
};
const signedManifest = signManifest(unsignedManifest, privateKeyPem);
// Immediate offline cryptographic verification against packaged trust root
verifyManifest(signedManifest, trustedKeys, { layer: 'app', channel, versions: { app: '1.3.1', host: '1.3.1' } });
verifyManifest(signedManifest, trustedKeys, { layer: 'app', channel, versions: { app: version, host: version } });

const manifestPath = join(uploadRoot, 'manifest-app.json');
await writeFile(manifestPath, JSON.stringify(signedManifest) + '\n', 'utf8');

const st = await stat(installerOut);
console.log(JSON.stringify({
  ok: true,
  version,
  channel,
  installer: installerOut,
  installerName,
  sizeBytes: st.size,
  sizeMiB: Number((st.size / (1024 * 1024)).toFixed(2)),
  sha256: installerDigests.sha256,
  uploadRoot,
  manifestPath,
  ymlPath,
}, null, 2));
