#!/usr/bin/env node
/**
 * Repository consistency checks for FUTURE XY AdBlocker.
 *
 *   node scripts/validate.mjs
 *
 * Verifies the manifest, bundled rulesets, page references and message types before
 * the extension is loaded in Chrome. Exits non-zero on any problem.
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const notes = [];

function fail(message) {
  problems.push(message);
}

function readJson(relative) {
  const path = join(root, relative);
  if (!existsSync(path)) {
    fail(`Missing JSON file: ${relative}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`Invalid JSON in ${relative}: ${error.message}`);
    return null;
  }
}

function mustExist(relative, label) {
  if (!existsSync(join(root, relative))) fail(`${label} references a missing file: ${relative}`);
}

// ------------------------------------------------------------------ manifest ----

const manifest = readJson('manifest.json');
const RESOURCE_TYPES = new Set([
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other'
]);
const ACTION_TYPES = new Set(['block', 'redirect', 'allow', 'upgradeScheme', 'modifyHeaders', 'allowAllRequests']);

if (manifest) {
  if (manifest.manifest_version !== 3) fail('manifest_version must be 3.');
  if (!manifest.name || !manifest.version) fail('manifest.json needs a name and version.');
  for (const [size, path] of Object.entries(manifest.icons || {})) {
    mustExist(path, `icons[${size}]`);
  }
  for (const path of Object.values(manifest.action?.default_icon || {})) {
    mustExist(path, 'action.default_icon');
  }
  mustExist(manifest.action?.default_popup, 'action.default_popup');
  mustExist(manifest.background?.service_worker, 'background.service_worker');
  if (manifest.background?.type !== 'module') notes.push('background.type is not "module".');
  mustExist(manifest.options_page, 'options_page');
  for (const entry of manifest.content_scripts || []) {
    for (const file of entry.js || []) mustExist(file, 'content_scripts.js');
    for (const file of entry.css || []) mustExist(file, 'content_scripts.css');
  }

  const permissions = new Set(manifest.permissions || []);
  for (const required of [
    'storage',
    'declarativeNetRequest',
    'tabs',
    'scripting',
    'contextMenus',
    'alarms',
    'downloads'
  ]) {
    if (!permissions.has(required)) fail(`Missing required permission: ${required}`);
  }
  if (permissions.has('webRequest') || permissions.has('webRequestBlocking')) {
    fail('webRequest/webRequestBlocking are not usable for MV3 blocking and must not be requested.');
  }
  if (permissions.has('unlimitedStorage')) notes.push('unlimitedStorage is requested; verify it is needed.');

  const rulesets = manifest.declarative_net_request?.rule_resources || [];
  if (!rulesets.length) fail('No static DNR rulesets declared.');
  const rulesetIds = new Set();
  for (const ruleset of rulesets) {
    if (!ruleset.id || !ruleset.path) fail('A DNR ruleset entry is missing id/path.');
    if (rulesetIds.has(ruleset.id)) fail(`Duplicate ruleset id: ${ruleset.id}`);
    rulesetIds.add(ruleset.id);
    mustExist(ruleset.path, `ruleset ${ruleset.id}`);
  }
  notes.push(`${rulesets.length} static rulesets declared (Chrome allows up to 50 enabled at once).`);

  const command = manifest.commands?.['save-current-page'];
  if (!command) fail('manifest.commands is missing the save-current-page shortcut.');
  else if (!command.suggested_key?.default) notes.push('save-current-page has no default shortcut.');
}

// ------------------------------------------------------------------- rulesets ----

let totalRules = 0;
const allIds = new Map();

function validateRule(rule, file, index) {
  const where = `${file}[${index}]`;
  if (!rule || typeof rule !== 'object') return fail(`${where} is not an object.`);
  if (!Number.isInteger(rule.id) || rule.id < 1) fail(`${where} has an invalid id.`);
  if (!Number.isInteger(rule.priority) || rule.priority < 1) fail(`${where} has an invalid priority.`);
  if (!rule.action || !ACTION_TYPES.has(rule.action.type)) {
    fail(`${where} has an unsupported action type: ${rule.action?.type}`);
  }
  const condition = rule.condition;
  if (!condition || typeof condition !== 'object') return fail(`${where} has no condition.`);
  const hasFilter = 'urlFilter' in condition || 'regexFilter' in condition;
  if (!hasFilter) fail(`${where} has neither urlFilter nor regexFilter.`);
  if ('urlFilter' in condition) {
    const filter = condition.urlFilter;
    if (typeof filter !== 'string' || !filter) fail(`${where} has an empty urlFilter.`);
    else {
      if (filter.length > 2000) fail(`${where} urlFilter is too long.`);
      if (!/^[\x20-\x7e]*$/.test(filter)) fail(`${where} urlFilter is not ASCII.`);
      if (filter.includes(' ')) fail(`${where} urlFilter contains a space.`);
      if (filter.startsWith('|||')) fail(`${where} urlFilter has an invalid anchor.`);
    }
  }
  if (condition.resourceTypes) {
    if (!Array.isArray(condition.resourceTypes) || !condition.resourceTypes.length) {
      fail(`${where} has an empty resourceTypes list.`);
    }
    for (const type of condition.resourceTypes) {
      if (!RESOURCE_TYPES.has(type)) fail(`${where} uses an unknown resource type: ${type}`);
    }
  }
  if (condition.domainType && !['firstParty', 'thirdParty'].includes(condition.domainType)) {
    fail(`${where} has an invalid domainType.`);
  }
  for (const key of ['initiatorDomains', 'excludedInitiatorDomains', 'requestDomains', 'excludedRequestDomains']) {
    if (!condition[key]) continue;
    if (!Array.isArray(condition[key]) || condition[key].some((value) => !/^[a-z0-9.-]+$/.test(value))) {
      fail(`${where} has an invalid ${key} list.`);
    }
  }
  if (allIds.has(rule.id)) {
    fail(`Rule id ${rule.id} is duplicated in ${file} and ${allIds.get(rule.id)}.`);
  }
  allIds.set(rule.id, file);
}

for (const relative of readdirSync(join(root, 'filters')).filter((file) => file.endsWith('.json'))) {
  const file = `filters/${relative}`;
  const rules = readJson(file);
  if (!Array.isArray(rules)) {
    fail(`${file} must contain an array of rules.`);
    continue;
  }
  if (rules.length > 30000) fail(`${file} exceeds the 30,000 rule limit (${rules.length}).`);
  rules.forEach((rule, index) => validateRule(rule, file, index));
  totalRules += rules.length;
  notes.push(`${file}: ${rules.length} rules`);
}
notes.push(`Total static rules: ${totalRules}`);

// ---------------------------------------------------------------------- pages ----

const pages = [
  'popup/popup.html',
  'dashboard/dashboard.html',
  'settings/settings.html',
  'video/video.html',
  'recorder/recorder.html',
  'recorder/offscreen.html',
  'links/links.html',
  'player/player.html'
];
for (const page of pages) {
  const path = join(root, page);
  if (!existsSync(path)) {
    fail(`Missing page: ${page}`);
    continue;
  }
  const html = readFileSync(path, 'utf8');
  const references = [
    ...html.matchAll(/(?:src|href)="([^"#:]+)"/g)
  ].map((match) => match[1]);
  for (const reference of references) {
    if (reference.startsWith('http') || reference.startsWith('mailto:')) continue;
    const target = resolve(dirname(path), reference);
    if (!existsSync(target) || !statSync(target).isFile()) {
      fail(`${page} references a missing file: ${reference}`);
    }
  }
  if (/<script(?![^>]*\bsrc=)/.test(html)) {
    fail(`${page} contains an inline script; Manifest V3 CSP forbids it.`);
  }
  // Pages must load the constants global as a classic script, not rely on a module
  // import side effect having been evaluated first.
  const constantsTag = html.indexOf('src="../utils/constants.js"');
  const moduleTag = html.indexOf('type="module"');
  if (constantsTag === -1) {
    fail(`${page} does not load ../utils/constants.js.`);
  } else if (moduleTag !== -1 && constantsTag > moduleTag) {
    fail(`${page} loads the constants script after its module script.`);
  }
  if (/\son[a-z]+=/.test(html.replace(/<[^>]*on[a-z]+="[^"]*"/gi, ''))) {
    // Inline handlers are a CSP violation and a code smell; flag any remaining ones.
    const inlineHandler = html.match(/\son(click|load|change|submit|error|input)=/i);
    if (inlineHandler) fail(`${page} uses an inline event handler (${inlineHandler[0].trim()}).`);
  }
}

// --------------------------------------------------------------- message types ----

const constantsSource = readFileSync(join(root, 'utils/constants.js'), 'utf8');
const declaredMessages = new Set(
  [...constantsSource.matchAll(/^\s{4}([A-Z_]+):\s*'fxy:([a-z-]+)'/gm)].map((match) => match[1])
);
if (!declaredMessages.size) fail('Could not read message types from utils/constants.js.');

function walk(directory) {
  const output = [];
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) output.push(...walk(full));
    else if (entry.endsWith('.js')) output.push(full);
  }
  return output;
}

const jsFiles = walk(root).filter((file) => !file.includes('node_modules') && !file.includes('scripts'));
for (const file of jsFiles) {
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/MSG\.([A-Z_]+)/g)) {
    if (!declaredMessages.has(match[1])) {
      fail(`${file.replace(root, '.')} uses undeclared message MSG.${match[1]}.`);
    }
  }
}

// --------------------------------------------------------------- package files ----

const requiredFiles = [
  'README.md',
  'background/service-worker.js',
  'background/rules-manager.js',
  'background/statistics.js',
  'background/filter-updater.js',
  'background/video-scanner.js',
  'background/media-probe.js',
  'background/download-manager.js',
  'background/native-engine.js',
  'native/fxy-engine.mjs',
  'native/fxy-worker.mjs',
  'native/install-windows.cmd',
  'native/extension-id.mjs',
  'native/README.md',
  'background/link-capture.js',
  'utils/media-client.js',
  'assets/paste.css',
  'utils/link-store.js',
  'video/video.html',
  'video/video.js',
  'recorder/recorder.html',
  'recorder/recorder.js',
  'recorder/offscreen.html',
  'recorder/offscreen.js',
  'background/recorder.js',
  'utils/recorder-client.js',
  'background/screenshot-manager.js',
  'content/screenshot-page.js',
  'screenshot/stitcher.js',
  'background/player.js',
  'player/engine.js',
  'player/media-model.js',
  'player/player.html',
  'player/player.js',
  'player/player.css',
  'utils/player-client.js',
  'content/media-monitor.js',
  'links/links.html',
  'links/links.js',
  'content/content.js',
  'content/youtube-button.js',
  'content/cosmetic-filter.js',
  'content/element-picker.js',
  'content/popup-guard.js',
  'utils/constants.js',
  'utils/storage.js',
  'utils/messaging.js',
  'utils/validator.js',
  'utils/filter-compiler.js'
];
for (const file of requiredFiles) mustExist(file, 'project');

// The downloader surfaces must share one client module and one probe route, so a
// missing route can never leave a page with a dead Download button.
for (const [file, needle] of [
  ['background/service-worker.js', 'MSG.MEDIA_PROBE'],
  ['background/service-worker.js', 'MSG.DOWNLOAD_START'],
  ['background/service-worker.js', 'MSG.DOWNLOAD_STATUS'],
  ['utils/media-client.js', 'createPasteDownloader'],
  ['popup/popup.js', 'createPasteDownloader'],
  ['video/video.js', 'createPasteDownloader'],
  // The screenshot tool must keep one worker engine and one page helper behind the
  // popup buttons, and the offscreen stitcher must stay wired into the recorder page.
  ['background/service-worker.js', 'MSG.SCREENSHOT_START'],
  ['background/service-worker.js', 'MSG.SCREENSHOT_CANCEL'],
  ['background/screenshot-manager.js', 'captureVisibleTab'],
  ['background/screenshot-manager.js', 'ensureOffscreen'],
  ['popup/popup.js', 'MSG.SCREENSHOT_START'],
  ['recorder/offscreen.html', 'screenshot/stitcher.js'],
  // The media player must keep one offscreen engine, one worker bridge and one
  // shared client behind the popup, the player page and the mini window.
  ['background/service-worker.js', 'MSG.PLAYER_CMD'],
  ['background/service-worker.js', 'registerPlayerSurface'],
  ['background/player.js', 'ensureOffscreen'],
  ['player/engine.js', 'MSG.PLAYER_CMD'],
  ['recorder/offscreen.html', 'player/engine.js'],
  ['popup/popup.js', 'initPopupPlayer'],
  ['player/popup-player.js', 'createPlayerController'],
  ['player/popup-player.js', 'createVideoPlayer'],
  ['player/player.js', 'createPlayerController'],
  // The popup video surface and the YouTube Referer fix must stay wired in.
  ['player/youtube-controller.js', 'youtubeEmbedUrl'],
  ['utils/video-client.js', 'youtubeErrorText'],
  ['utils/video-client.js', 'createYouTubeController'],
  ['background/player.js', 'ensureYouTubeEmbedRule'],
  ['background/player.js', 'youtubeEmbedRuleStatus'],
  // Downloads live in the player, through the worker's chrome.downloads bridge.
  ['player/popup-player.js', 'createDownloadCenter'],
  ['player/popup-player.js', 'exportLocalFile'],
  ['utils/media-download.js', 'createDownloadCenter'],
  ['utils/media-download.js', 'startDownload'],
  ['background/service-worker.js', 'MSG.DOWNLOAD_OPEN'],
  ['background/download-manager.js', 'openDownloadedFile'],
  // Playback positions are stored locally and restored through the engine.
  ['utils/player-client.js', 'savePosition'],
  ['utils/video-client.js', 'savePosition'],
  ['player/engine.js', 'startAt'],
  // PIN has two real modes and runs in a window that survives a tab change.
  ['player/popup-player.js', 'pinWindowUrl'],
  ['player/popup-player.js', 'sendPinCommand'],
  ['player/player.js', 'applyPinMode'],
  ['player/player.js', 'requestPictureInPicture'],
  ['player/pin-window.js', 'pinWindowUrl'],
  ['content/media-monitor.js', 'MSG.PLAYER_MEDIA_ACTIVITY']
]) {
  if (!existsSync(join(root, file))) continue;
  if (!readFileSync(join(root, file), 'utf8').includes(needle)) {
    fail(`${file} should reference ${needle}`);
  }
}

const manifestPermissions = new Set((manifest && manifest.permissions) || []);
if (!manifestPermissions.has('downloads')) fail('manifest.json must request the downloads permission.');
// The YouTube panel and the scan results both copy links; that needs exactly one
// extra permission and nothing broader.
if (!manifestPermissions.has('clipboardWrite')) fail('manifest.json must request clipboardWrite for Copy link.');
if (!manifestPermissions.has('nativeMessaging')) {
  fail('manifest.json must request nativeMessaging for the optional local engine.');
}
for (const forbidden of ['cookies', 'history', 'webNavigation', 'management', 'debugger']) {
  if (manifestPermissions.has(forbidden)) {
    fail(`manifest.json requests ${forbidden}, which the downloader does not need.`);
  }
}

// The engine host name must agree across the client, the installer and the docs, and
// the host itself must stay a dependency-free ES module.
const hostName = 'com.futurexy.downloader';
for (const file of ['background/native-engine.js', 'native/install-windows.cmd', 'native/README.md']) {
  if (!existsSync(join(root, file))) continue;
  if (!readFileSync(join(root, file), 'utf8').includes(hostName)) {
    fail(`${file} should reference the native host name ${hostName}`);
  }
}
// A registered host manifest must name this extension; Chrome reports even a correct
// registry entry as "host not found" when allowed_origins is missing or wrong.
const hostManifestPath = join(root, 'native/com.futurexy.downloader.json');
if (existsSync(hostManifestPath)) {
  const hostManifest = JSON.parse(readFileSync(hostManifestPath, 'utf8'));
  if (!Array.isArray(hostManifest.allowed_origins) || !hostManifest.allowed_origins.length) {
    fail('native/com.futurexy.downloader.json has no allowed_origins; re-run native/install-windows.cmd.');
  }
  if (hostManifest.args) {
    fail('Chrome native messaging has no "args" field; point path at native/fxy-engine-host.bat.');
  }
  if (!/fxy-engine-host\.bat$/.test(String(hostManifest.path || ''))) {
    fail('native/com.futurexy.downloader.json should point path at fxy-engine-host.bat.');
  }
}

if (existsSync(join(root, 'native/fxy-engine.mjs'))) {
  const engine = readFileSync(join(root, 'native/fxy-engine.mjs'), 'utf8');
  if (/\brequire\s*\(/.test(engine)) fail('native/fxy-engine.mjs is an ES module and must not call require().');
  if (!/com\.futurexy\.downloader/.test(engine)) fail('native/fxy-engine.mjs does not declare its host name.');
  if (!/fxy-worker\.mjs/.test(engine)) fail('native/fxy-engine.mjs does not launch native/fxy-worker.mjs.');
  if (!/detached:\s*true/.test(engine)) {
    fail('native/fxy-engine.mjs must start downloads detached so they survive the popup closing.');
  }
  if (!/process\.stdin\.on\('end'/.test(engine) || /cancelAll\(\)/.test(engine)) {
    fail('native/fxy-engine.mjs must not cancel downloads when the native port closes.');
  }
  if (existsSync(join(root, 'native/fxy-worker.mjs'))) {
    const worker = readFileSync(join(root, 'native/fxy-worker.mjs'), 'utf8');
    if (!/join\(CONFIG_DIR, 'jobs'\)/.test(worker)) fail('native/fxy-worker.mjs does not keep an on-disk job database.');
    if (!/renameSync\(/.test(worker)) fail('native/fxy-worker.mjs does not finalise the file with a rename.');
  }
  if (!/readUInt32LE/.test(engine) || !/writeUInt32LE/.test(engine)) {
    fail('native/fxy-engine.mjs does not implement Chrome native messaging framing.');
  }
}

const readme = existsSync(join(root, 'README.md')) ? readFileSync(join(root, 'README.md'), 'utf8') : '';
for (const phrase of ['Load unpacked', 'ZIP', 'Troubleshooting', 'filter']) {
  if (!readme.toLowerCase().includes(phrase.toLowerCase())) {
    notes.push(`README does not mention "${phrase}".`);
  }
}

// ---------------------------------------------------------------------- report ----

for (const note of notes) console.log(`· ${note}`);
if (problems.length) {
  console.error(`\n${problems.length} problem(s):`);
  for (const problem of problems) console.error(`  ✗ ${problem}`);
  process.exit(1);
}
console.log('\n✓ Manifest, rulesets, pages and messages are consistent.');
