#!/usr/bin/env node
/**
 * Build release packages for FUTURE XY AdBlocker.
 *
 *   node scripts/build-release.mjs [--tag v1.7.0] [--out dist] [--commit <sha>] [--overwrite]
 *
 * Outputs:
 *   dist/future-xy-adblocker-v<version>.zip   extension runtime files, manifest.json at root
 *   dist/future-xy-native-engine-v<version>.zip   optional Windows native engine files
 *   dist/build-info.json                     version, git commit, file lists, SHA-256
 *   dist/<zip>.sha256                        checksum files
 *
 * The manifest.json version is the source of truth. `--tag`, when given, must match
 * `v<version>` exactly. No dependency is used: the ZIP writer is built on node:zlib.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST_NAME = 'com.futurexy.downloader';

// Every folder that holds extension runtime code or assets.
const RUNTIME_DIRS = [
  'assets',
  'background',
  'content',
  'dashboard',
  'filters',
  'links',
  'player',
  'popup',
  'recorder',
  'screenshot',
  'settings',
  'utils',
  'video'
];

// Files shipped inside the separate native-engine package. Machine-specific files
// (com.futurexy.downloader.json, fxy-engine-host.bat) are never included.
const NATIVE_FILES = [
  'README.md',
  'extension-id.mjs',
  'host-setup.mjs',
  'verify-engine.mjs',
  'fxy-engine.mjs',
  'fxy-worker.mjs',
  'install-windows.cmd',
  'uninstall-windows.cmd',
  'install-settings.cmd.example'
];

// Files for the separate Windows installer package. installer-config.json is local
// configuration and is never shipped.
const INSTALLER_FILES = [
  'FUTURE-XY-Setup.ps1',
  'FUTURE-XY-Setup.cmd',
  'installer-config.example.json',
  'README.md'
];

// Names that must never enter any package, wherever they appear.
const EXCLUDED_NAMES = new Set([
  '.git',
  '.github',
  '.gitignore',
  '.DS_Store',
  'Thumbs.db',
  'node_modules',
  '_metadata',
  'scripts',
  'native',
  'docs',
  'dist',
  '.env',
  `${HOST_NAME}.json`,
  'fxy-engine-host.bat'
]);
const EXCLUDED_EXTENSIONS = ['.log', '.zip', '.crx', '.pem', '.key', '.tmp', '.part', '.map'];

// Fixed timestamp keeps the archive deterministic (2020-01-01 00:00:00 UTC in DOS form).
const DOS_TIME = 0;
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;
const ZIP_FLAG_UTF8 = 0x0800;

const problems = [];
const fail = (message) => {
  console.error(`build-release: ${message}`);
  process.exit(1);
};

// ------------------------------------------------------------------- arguments ----

function parseArgs(argv) {
  const options = { out: 'dist', tag: '', commit: '', overwrite: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const takeValue = (name) => {
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
      index += 1;
      if (index >= argv.length) fail(`${name} needs a value.`);
      return argv[index];
    };
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/build-release.mjs [--tag v<version>] [--out <dir>] [--commit <sha>] [--overwrite]');
      process.exit(0);
    } else if (arg === '--overwrite' || arg === '--force') {
      options.overwrite = true;
    } else if (arg === '--tag' || arg.startsWith('--tag=')) {
      options.tag = takeValue('--tag');
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      options.out = takeValue('--out');
    } else if (arg === '--commit' || arg.startsWith('--commit=')) {
      options.commit = takeValue('--commit');
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));

// --------------------------------------------------------------------- version ----

function validateVersion(version) {
  if (typeof version !== 'string') return 'version is missing';
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){0,3}$/.test(version)) {
    return `version "${version}" must have 1 to 4 numeric parts without leading zeros (for example 1.7.0)`;
  }
  const parts = version.split('.').map(Number);
  if (parts.some((part) => part > 65535)) return `version "${version}" has a part greater than 65535`;
  return '';
}

const manifestPath = join(ROOT, 'manifest.json');
if (!existsSync(manifestPath)) fail('manifest.json is missing at the project root.');
let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
} catch (error) {
  fail(`manifest.json is not valid JSON: ${error.message}`);
}
const versionProblem = validateVersion(manifest.version);
if (versionProblem) fail(`Invalid manifest.json version: ${versionProblem}.`);

const VERSION = manifest.version;
const defaultTag = `v${VERSION}`;
const TAG = options.tag || defaultTag;
if (TAG !== defaultTag) {
  fail(`Tag "${TAG}" does not match manifest.json version ${VERSION}. Expected tag: ${defaultTag}. The workflow never changes manifest.json.`);
}
if (!/^v\d+(\.\d+){0,3}$/.test(TAG)) fail(`Tag "${TAG}" is not a valid release tag (v<version>).`);

function resolveCommit() {
  if (options.commit) {
    if (!/^[0-9a-f]{7,40}$/i.test(options.commit)) fail(`Commit "${options.commit}" is not a hex git hash.`);
    return options.commit.toLowerCase();
  }
  if (process.env.GITHUB_SHA && /^[0-9a-f]{7,40}$/i.test(process.env.GITHUB_SHA)) {
    return process.env.GITHUB_SHA.toLowerCase();
  }
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}
const COMMIT = resolveCommit();

// ----------------------------------------------------------------------- files ----

function toPosix(path) {
  return path.split(sep).join('/');
}

function isExcluded(fileName) {
  if (EXCLUDED_NAMES.has(fileName)) return true;
  if (fileName.startsWith('.')) return true;
  return EXCLUDED_EXTENSIONS.some((extension) => fileName.toLowerCase().endsWith(extension));
}

function collectExtensionFiles() {
  const files = [];
  for (const dir of RUNTIME_DIRS) {
    const start = join(ROOT, dir);
    if (!existsSync(start) || !statSync(start).isDirectory()) {
      problems.push(`Runtime folder is missing: ${dir}`);
      continue;
    }
    const walk = (directory) => {
      for (const entry of readdirSync(directory).sort()) {
        const full = join(directory, entry);
        if (isExcluded(entry)) continue;
        const stats = statSync(full);
        if (stats.isDirectory()) walk(full);
        else if (stats.isFile()) files.push(toPosix(relative(ROOT, full)));
      }
    };
    walk(start);
  }
  files.push('manifest.json');
  return [...new Set(files)].sort();
}

function collectNativeFiles() {
  const files = [];
  for (const file of NATIVE_FILES) {
    const full = join(ROOT, 'native', file);
    if (!existsSync(full) || !statSync(full).isFile()) problems.push(`Native package file is missing: native/${file}`);
    else files.push(`native/${file}`);
  }
  return files.sort();
}

function collectInstallerFiles() {
  const files = [];
  for (const file of INSTALLER_FILES) {
    const full = join(ROOT, 'installer', file);
    if (!existsSync(full) || !statSync(full).isFile()) problems.push(`Installer package file is missing: installer/${file}`);
    else files.push(`installer/${file}`);
  }
  return files.sort();
}

const extensionFiles = collectExtensionFiles();
const nativeFiles = collectNativeFiles();
const installerFiles = collectInstallerFiles();
if (problems.length) {
  fail(`Missing package input:\n  - ${problems.join('\n  - ')}`);
}

// ----------------------------------------------------------- content safety scan ----

const SCAN_PATTERNS = [
  { pattern: /haile/i, label: 'local machine username' },
  { pattern: /meoillliiaaapppnfcbckoefmcfhbelp/i, label: 'local unpacked extension id' },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: 'private key block' },
  { pattern: /C:[\\/]+Users[\\/]+(?!you[\\/]|<)[A-Za-z0-9._-]+/i, label: 'personal Windows path' },
  { pattern: /\/home\/(?!you\b)[A-Za-z0-9._-]+/, label: 'personal Unix path' },
  { pattern: /\/Users\/(?!you\b|Shared\b)[A-Za-z0-9._-]+/, label: 'personal macOS path' }
];
const SECRET_FILE_PATTERN = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|crx|log|zip))$/i;

function scanFiles(files, label) {
  for (const file of files) {
    if (SECRET_FILE_PATTERN.test(file)) problems.push(`${label}: forbidden file type in package: ${file}`);
    if (file.startsWith('/') || file.includes('..') || file.includes('\\')) {
      problems.push(`${label}: unsafe path in package: ${file}`);
    }
    const full = join(ROOT, ...file.split('/'));
    if (file.toLowerCase().endsWith('.png') || file.toLowerCase().endsWith('.jpg') || file.toLowerCase().endsWith('.webp')) continue;
    const text = readFileSync(full, 'utf8');
    for (const { pattern, label: what } of SCAN_PATTERNS) {
      if (pattern.test(text)) problems.push(`${label}: ${file} contains a ${what}.`);
    }
  }
}
scanFiles(extensionFiles, 'extension');
scanFiles(nativeFiles, 'native');
scanFiles(installerFiles, 'installer');
if (problems.length) {
  fail(`Package content check failed:\n  - ${problems.join('\n  - ')}`);
}

// -------------------------------------------------------------------- ZIP writer ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const crc = crc32(raw);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const stored = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(ZIP_FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    locals.push(local, stored);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(ZIP_FLAG_UTF8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);

    offset += local.length + stored.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, eocd]);
}

// ------------------------------------------------------------------ ZIP verifier ----

function inspectZip(buffer, label) {
  const searchStart = Math.max(0, buffer.length - 65557);
  let eocd = -1;
  for (let index = buffer.length - 22; index >= searchStart; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd === -1) fail(`${label}: ZIP end record was not found.`);
  const total = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  let cursor = centralOffset;
  for (let count = 0; count < total; count += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) fail(`${label}: ZIP central directory is corrupt.`);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    entries.set(name, { method, compressedSize, localOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  const read = (name) => {
    const entry = entries.get(name);
    if (!entry) return null;
    const local = entry.localOffset;
    if (buffer.readUInt32LE(local) !== 0x04034b50) fail(`${label}: ZIP local header for ${name} is corrupt.`);
    const nameLength = buffer.readUInt16LE(local + 26);
    const extraLength = buffer.readUInt16LE(local + 28);
    const start = local + 30 + nameLength + extraLength;
    const data = buffer.subarray(start, start + entry.compressedSize);
    if (entry.method === 0) return Buffer.from(data);
    if (entry.method === 8) {
      try {
        return inflateRawSync(data);
      } catch (error) {
        fail(`${label}: could not decompress ${name}: ${error.message}`);
      }
    }
    return fail(`${label}: unsupported ZIP method ${entry.method} for ${name}.`);
  };
  return { names: [...entries.keys()], read };
}

// ---------------------------------------------------------------------- outputs ----

const outDir = resolve(ROOT, options.out);
const extensionZipName = `future-xy-adblocker-v${VERSION}.zip`;
const nativeZipName = `future-xy-native-engine-v${VERSION}.zip`;
const installerZipName = `future-xy-windows-installer-v${VERSION}.zip`;
const extensionZipPath = join(outDir, extensionZipName);
const nativeZipPath = join(outDir, nativeZipName);
const installerZipPath = join(outDir, installerZipName);
const infoPath = join(outDir, 'build-info.json');

if (!options.overwrite) {
  for (const path of [extensionZipPath, nativeZipPath, installerZipPath, infoPath]) {
    if (existsSync(path)) {
      fail(`Release output already exists: ${path}. A release with version ${VERSION} was already built. Use --overwrite for a local rebuild, or increase manifest.json version.`);
    }
  }
}
mkdirSync(outDir, { recursive: true });

function readEntries(files) {
  return files.map((name) => ({ name, data: readFileSync(join(ROOT, ...name.split('/'))) }));
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// Extension ZIP.
const extensionZip = buildZip(readEntries(extensionFiles));
writeFileSync(extensionZipPath, extensionZip);

// Native engine ZIP: keep files under native/ plus a root README copy.
const nativeEntries = readEntries(nativeFiles);
const nativeReadme = nativeEntries.find((entry) => entry.name === 'native/README.md');
if (nativeReadme) nativeEntries.push({ name: 'README.md', data: nativeReadme.data });
nativeEntries.sort((a, b) => a.name.localeCompare(b.name));
const nativeZip = buildZip(nativeEntries);
writeFileSync(nativeZipPath, nativeZip);

// Windows installer ZIP: the setup script and config example under installer/, the
// engine payload under native/ (the setup script finds ..\native).
const installerEntries = [
  ...readEntries(installerFiles),
  ...nativeFiles.map((name) => ({
    name,
    data: readFileSync(join(ROOT, ...name.split('/')))
  }))
];
installerEntries.sort((a, b) => a.name.localeCompare(b.name));
const installerZip = buildZip(installerEntries);
writeFileSync(installerZipPath, installerZip);

// Verify both archives by reading them back from disk.
const storedExtensionZip = readFileSync(extensionZipPath);
const extensionArchive = inspectZip(storedExtensionZip, extensionZipName);
if (!extensionArchive.names.includes('manifest.json') || extensionArchive.names.some((name) => name === '/manifest.json' || name.includes('../'))) {
  fail('Extension ZIP does not have manifest.json at its root.');
}
for (const forbiddenPrefix of ['scripts/', 'native/', 'docs/', '.github/', '.git/', '_metadata/', 'node_modules/']) {
  const hit = extensionArchive.names.find((name) => name.startsWith(forbiddenPrefix));
  if (hit) fail(`Extension ZIP contains an excluded path: ${hit}`);
}
const archivedManifestText = extensionArchive.read('manifest.json').toString('utf8');
let archivedManifest;
try {
  archivedManifest = JSON.parse(archivedManifestText);
} catch (error) {
  fail(`manifest.json inside the extension ZIP is not valid JSON: ${error.message}`);
}
if (archivedManifest.version !== VERSION || archivedManifest.name !== manifest.name) {
  fail('manifest.json inside the extension ZIP does not match the source manifest.');
}

const storedNativeZip = readFileSync(nativeZipPath);
const nativeArchive = inspectZip(storedNativeZip, nativeZipName);
for (const forbidden of [HOST_NAME + '.json', 'native/fxy-engine-host.bat', 'fxy-engine-host.bat']) {
  if (nativeArchive.names.includes(forbidden)) fail(`Native ZIP contains a machine-specific file: ${forbidden}`);
}

const storedInstallerZip = readFileSync(installerZipPath);
const installerArchive = inspectZip(storedInstallerZip, installerZipName);
if (!installerArchive.names.includes('installer/FUTURE-XY-Setup.ps1')) fail('Installer ZIP does not contain installer/FUTURE-XY-Setup.ps1.');
if (!installerArchive.names.includes('native/fxy-engine.mjs')) fail('Installer ZIP does not contain native/fxy-engine.mjs.');
for (const forbidden of ['installer/installer-config.json', HOST_NAME + '.json', 'native/fxy-engine-host.bat']) {
  if (installerArchive.names.includes(forbidden)) fail(`Installer ZIP contains a local file that must not ship: ${forbidden}`);
}

// build-info.json and checksum files.
const nativeShippedFiles = nativeFiles.map((file) => file.replace(/^native\//, ''));
const info = {
  name: manifest.name,
  manifestVersion: VERSION,
  version: VERSION,
  tag: TAG,
  commit: COMMIT,
  builtAt: new Date().toISOString(),
  extensionZip: {
    file: extensionZipName,
    bytes: storedExtensionZip.length,
    sha256: sha256(storedExtensionZip),
    fileCount: extensionFiles.length
  },
  nativeZip: {
    file: nativeZipName,
    bytes: storedNativeZip.length,
    sha256: sha256(storedNativeZip),
    fileCount: nativeEntries.length,
    files: nativeShippedFiles
  },
  installerZip: {
    file: installerZipName,
    bytes: storedInstallerZip.length,
    sha256: sha256(storedInstallerZip),
    fileCount: installerEntries.length,
    files: installerEntries.map((entry) => entry.name)
  },
  extensionFiles
};
writeFileSync(infoPath, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
writeFileSync(`${extensionZipPath}.sha256`, `${info.extensionZip.sha256}  ${extensionZipName}\n`, 'utf8');
writeFileSync(`${nativeZipPath}.sha256`, `${info.nativeZip.sha256}  ${nativeZipName}\n`, 'utf8');
writeFileSync(`${installerZipPath}.sha256`, `${info.installerZip.sha256}  ${installerZipName}\n`, 'utf8');

console.log(`Version: ${VERSION} (tag ${TAG}, commit ${COMMIT})`);
console.log(`Extension ZIP: ${extensionZipPath}`);
console.log(`  ${extensionFiles.length} files, ${storedExtensionZip.length} bytes, sha256 ${info.extensionZip.sha256}`);
console.log(`Native engine ZIP: ${nativeZipPath}`);
console.log(`  ${nativeEntries.length} files, ${storedNativeZip.length} bytes, sha256 ${info.nativeZip.sha256}`);
console.log(`Windows installer ZIP: ${installerZipPath}`);
console.log(`  ${installerEntries.length} files, ${storedInstallerZip.length} bytes, sha256 ${info.installerZip.sha256}`);
console.log(`Build info: ${infoPath}`);
console.log('Verified: ZIP central directories, manifest.json at extension root, manifest version, no excluded paths.');
