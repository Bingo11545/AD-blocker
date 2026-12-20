/**
 * FUTURE XY AdBlocker - service worker.
 *
 * The worker owns all blocking state. Every entry point (install, startup, alarm,
 * message, context menu, tab event) loads its state from chrome.storage, so a
 * terminated and restarted worker behaves exactly like a running one.
 */
import './../utils/constants.js';
import {
  getSettings,
  saveSettings,
  getStatus,
  getRemoteRules,
  getCosmeticRules,
  saveCosmeticRules,
  todayKey,
  normalizeHost
} from './../utils/storage.js';
import { isExtensionPageSender, isContentSender } from './../utils/messaging.js';
import { applySettings, ensureApplied, previewCustomRules } from './rules-manager.js';
import { updateAllLists, maybeAutoUpdate } from './filter-updater.js';
import { scanTab } from './video-scanner.js';
import { probeMediaUrl, parseYouTubeUrl } from './media-probe.js';
import {
  startMediaDownload,
  mediaDownloadStatus,
  cancelMediaDownload,
  downloadHistory,
  openDownloadedFile,
  showDownloadedFile,
  clearDownloadHistory,
  recordEngineDownload
} from './download-manager.js';
import {
  enginePing,
  engineProbe,
  engineStartDownload,
  engineJob,
  engineJobs,
  engineCancel,
  engineRetry,
  engineChooseDir,
  engineOpenFile,
  engineOpenFolder
} from './native-engine.js';
import { savePage, saveLink, listLinks } from './link-capture.js';
import {
  recorderStatus,
  recorderStart,
  recorderPause,
  recorderResume,
  recorderStop,
  recorderList,
  recorderOpenFile,
  recorderShowFolder
} from './recorder.js';
import { updateLink } from './../utils/link-store.js';
import { ensureYouTubeEmbedRule } from './youtube-embed.js';
import {
  startScreenshot,
  screenshotStatus,
  cancelScreenshot,
  downloadLastScreenshot,
  screenshotTabClosed
} from './screenshot-manager.js';
import {
  playerStatus,
  playerCommand,
  playerSaveSettings,
  playerMediaActivity,
  receivePlayerState,
  registerPlayerSurface,
  playerLifecycle,
  playerClearHistory
} from './player.js';
import * as stats from './statistics.js';
import { sanitizeText, validateCosmeticRequest, clampInteger } from './../utils/validator.js';

const FXY = globalThis.FXY;
const { MSG, LIMITS, PROTECTION_MODES, STAT_KEYS } = FXY;

const ALARM_TICK = 'fxy:tick';
const ALARM_LISTS = 'fxy:lists';
const CONTEXT_IDS = {
  block: 'fxy-block-element',
  whitelist: 'fxy-whitelist',
  temp: 'fxy-temp',
  resume: 'fxy-resume',
  temp5: 'fxy-temp-5',
  temp30: 'fxy-temp-30',
  temp60: 'fxy-temp-60',
  dashboard: 'fxy-dashboard',
  savePage: 'fxy-save-page',
  saveLink: 'fxy-save-link',
  saveSelection: 'fxy-save-selection',
  links: 'fxy-open-links'
};

const COMMAND_SAVE_PAGE = 'save-current-page';

let readyPromise = null;

// Per-tab throttle for pop-up reports. A page can post the same message itself, so
// counts are capped instead of trusted blindly.
const popupReports = new Map();

function popupReportAllowed(tabId) {
  const now = Date.now();
  const window = popupReports.get(tabId);
  if (!window || now - window.start > 10_000) {
    popupReports.set(tabId, { start: now, count: 1 });
    return true;
  }
  if (window.count >= 20) return false;
  window.count += 1;
  return true;
}

function hostFromUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return normalizeHost(parsed.hostname);
  } catch (error) {
    return '';
  }
}

function hostMatches(host, domain) {
  if (!host || !domain) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

function isAllowlisted(host, allowlist) {
  return allowlist.some((domain) => hostMatches(host, domain));
}

function isPaused(settings, host) {
  const until = settings.tempDisabled[host];
  return Boolean(until && until > Date.now());
}

// ---------------------------------------------------------------- lifecycle ----

async function ensureAlarms(settings) {
  try {
    await chrome.alarms.create(ALARM_TICK, { periodInMinutes: 1 });
    if (settings.autoUpdateLists) {
      await chrome.alarms.create(ALARM_LISTS, {
        delayInMinutes: 2,
        periodInMinutes: 720
      });
    } else {
      await chrome.alarms.clear(ALARM_LISTS);
    }
  } catch (error) {
    console.error('[FUTURE XY] alarm setup failed', error);
  }
}

async function createMenus() {
  try {
    await chrome.contextMenus.removeAll();
    const base = { contexts: ['all'] };
    chrome.contextMenus.create({
      id: CONTEXT_IDS.block,
      title: 'Block this element',
      ...base
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.whitelist,
      title: 'Whitelist this website',
      ...base
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.temp,
      title: 'Temporarily disable protection',
      ...base
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.temp5,
      parentId: CONTEXT_IDS.temp,
      title: 'For 5 minutes',
      contexts: ['all']
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.temp30,
      parentId: CONTEXT_IDS.temp,
      title: 'For 30 minutes',
      contexts: ['all']
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.temp60,
      parentId: CONTEXT_IDS.temp,
      title: 'For 1 hour',
      contexts: ['all']
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.resume,
      title: 'Resume protection now',
      ...base
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.savePage,
      title: 'Save this page to Link Saver',
      contexts: ['page']
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.saveLink,
      title: 'Save this link',
      contexts: ['link']
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.saveSelection,
      title: 'Save selected text with this page',
      contexts: ['selection']
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.links,
      title: 'Open Link Saver',
      ...base
    });
    chrome.contextMenus.create({
      id: CONTEXT_IDS.dashboard,
      title: 'Open FUTURE XY dashboard',
      ...base
    });
  } catch (error) {
    console.error('[FUTURE XY] context menu setup failed', error);
  }
}

async function initialize({ force = false } = {}) {
  const settings = await getSettings();
  await ensureAlarms(settings);
  if (force) {
    // Persist normalised defaults on install so storage always holds a complete,
    // self-describing settings object (also makes export work before any edit).
    await saveSettings(settings);
    await applySettings(settings, { reason: 'forced' });
    await createMenus();
  } else {
    await ensureApplied(settings);
  }
}

function ready() {
  if (!readyPromise) {
    readyPromise = initialize().catch((error) => {
      console.error('[FUTURE XY] initialization failed', error);
      readyPromise = null;
      throw error;
    });
  }
  return readyPromise;
}

// ------------------------------------------------------------------- state ----

function sumEntry(entry) {
  if (!entry) return 0;
  return STAT_KEYS.reduce((total, key) => {
    const value = Number(entry[key]);
    return total + (Number.isFinite(value) && value > 0 ? value : 0);
  }, 0);
}

/**
 * Totals the popup needs: all-time, today, this week and when the counters were last
 * written. Every number is derived from recorded events, never estimated.
 */
function summarizeStats(snapshot) {
  const today = snapshot.daily[todayKey()] || {};
  let weekBlocked = 0;
  for (let index = 0; index < 7; index += 1) {
    const day = new Date(Date.now() - index * 86_400_000);
    weekBlocked += sumEntry(snapshot.daily[todayKey(day)] || {});
  }
  return {
    totalBlocked: sumEntry(snapshot.total),
    todayBlocked: sumEntry(today),
    weekBlocked,
    lastUpdated: Number(snapshot.updatedAt) || 0
  };
}

async function buildState(scope, host) {
  const settings = await getSettings();
  const status = (await getStatus()) || {};
  // Fold any newly matched rules in before reading counters. Both the popup and the
  // dashboard show the result, so both refresh first (throttled inside).
  await stats.pollMatchedRules({ force: true }).catch(() => {});
  let availability = stats.getAvailability();
  if (!availability.checkedAt && status.statsAvailable === false) {
    availability = {
      ok: false,
      error: status.statsError || 'Request match data is unavailable in this Chrome build.',
      checkedAt: 0
    };
  }

  if (scope === 'full') {
    // Persist the counters folded in above before reading, so the dashboard shows
    // exactly what is stored rather than a partially flushed view.
    await stats.flush().catch(() => {});
    const snapshot = await stats.getSnapshot();
    const remote = await getRemoteRules();
    return {
      settings,
      stats: snapshot,
      status,
      availability,
      today: snapshot.daily[todayKey()] || null,
      listInfo: remote.lists,
      cosmeticRules: await getCosmeticRules(),
      host: host || '',
      site: siteState(settings, host)
    };
  }

  await stats.flush().catch(() => {});
  const snapshot = await stats.getSnapshot();
  const entry = host ? snapshot.domains[host] || null : null;
  return {
    settings,
    status,
    availability,
    host: host || '',
    site: siteState(settings, host),
    today: snapshot.daily[todayKey()] || null,
    stats: {
      total: snapshot.total,
      site: entry,
      siteTotal: sumEntry(entry),
      domains: Object.keys(snapshot.domains).length,
      ...summarizeStats(snapshot)
    }
  };
}

function siteState(settings, host) {
  const allowlisted = isAllowlisted(host, settings.allowlist);
  const pausedUntil = host ? settings.tempDisabled[host] || 0 : 0;
  return {
    host: host || '',
    allowlisted,
    pausedUntil,
    paused: Boolean(pausedUntil && pausedUntil > Date.now()),
    protected: Boolean(settings.enabled && !allowlisted && !pausedUntil),
    globalEnabled: settings.enabled
  };
}

async function broadcast() {
  try {
    chrome.runtime.sendMessage({ type: MSG.STATE_CHANGED }, () => {
      void chrome.runtime.lastError;
    });
  } catch (error) {
    /* popup closed */
  }
}

async function persistAndApply(settings, reason) {
  const saved = await saveSettings(settings);
  await applySettings(saved, { reason });
  await ensureAlarms(saved);
  await broadcast();
  return saved;
}

// -------------------------------------------------------- content configuration ----

async function contentConfig(sender) {
  const tabUrl = sender && sender.tab ? sender.tab.url : '';
  const host = hostFromUrl(tabUrl);
  if (!host) {
    return {
      host: '',
      protect: false,
      popupBlocking: false,
      cosmetic: false,
      strict: false,
      custom: [],
      remote: []
    };
  }

  const settings = await getSettings();
  const paused = isPaused(settings, host);
  const allowlisted = isAllowlisted(host, settings.allowlist);
  const protect = settings.enabled && !allowlisted && !paused;
  const cosmetic = protect && settings.cosmeticFiltering;

  let custom = [];
  let remote = [];
  if (cosmetic) {
    const rules = await getCosmeticRules();
    custom = rules
      .filter((rule) => hostMatches(host, rule.domain))
      .map((rule) => rule.selector)
      .slice(0, 300);
    const remoteRules = await getRemoteRules();
    remote = remoteRules.cosmetic
      .filter((rule) => hostMatches(host, rule.domain))
      .map((rule) => rule.selector)
      .slice(0, 400);
  }

  return {
    host,
    protect,
    popupBlocking: protect && settings.popupBlocking,
    cosmetic,
    strict: settings.protectionMode === 'strict',
    custom,
    remote
  };
}

// ------------------------------------------------------------ site actions ----

async function siteAction(payload) {
  const action = String(payload.action || '');
  const domain = normalizeHost(payload.domain);
  if (!domain) throw new Error('Unknown website.');
  const settings = await getSettings();

  if (action === 'allow') {
    if (!isAllowlisted(domain, settings.allowlist)) {
      if (settings.allowlist.length >= LIMITS.allowlist) {
        throw new Error(`The allowlist is limited to ${LIMITS.allowlist} websites.`);
      }
      settings.allowlist.push(domain);
    }
    delete settings.tempDisabled[domain];
  } else if (action === 'unallow') {
    settings.allowlist = settings.allowlist.filter((item) => item !== domain);
  } else if (action === 'temp') {
    const minutes = clampInteger(payload.minutes, 1, 1440, 30);
    settings.tempDisabled[domain] = Date.now() + minutes * 60_000;
  } else if (action === 'resume') {
    delete settings.tempDisabled[domain];
  } else if (action === 'whitelist-toggle') {
    if (isAllowlisted(domain, settings.allowlist)) {
      settings.allowlist = settings.allowlist.filter((item) => !hostMatches(domain, item));
    } else {
      if (settings.allowlist.length >= LIMITS.allowlist) {
        throw new Error(`The allowlist is limited to ${LIMITS.allowlist} websites.`);
      }
      settings.allowlist.push(domain);
    }
  } else {
    throw new Error('Unsupported action.');
  }

  const saved = await persistAndApply(settings, 'site-action');
  return siteState(saved, domain);
}

async function setSettings(payload) {
  const patch = payload && typeof payload.patch === 'object' && payload.patch ? payload.patch : {};
  const current = await getSettings();
  const next = { ...current };
  const allowed = [
    'enabled',
    'protectionMode',
    'adsBlocking',
    'trackerBlocking',
    'thirdPartyBlocking',
    'redirectProtection',
    'popupBlocking',
    'cosmeticFiltering',
    'autoUpdateLists',
    'enabledLists',
    'allowlist',
    'filterLists',
    'customRules',
    'listRuleLimit',
    'statsDays',
    'tempDisabled'
  ];

  for (const key of allowed) {
    if (!(key in patch)) continue;
    next[key] = patch[key];
  }

  if (typeof patch.protectionMode === 'string' && PROTECTION_MODES[patch.protectionMode]) {
    const preset = PROTECTION_MODES[patch.protectionMode].settings;
    const tuningKeys = [
      'adsBlocking',
      'trackerBlocking',
      'thirdPartyBlocking',
      'redirectProtection',
      'popupBlocking',
      'cosmeticFiltering',
      'enabledLists'
    ];
    const explicitTuning = tuningKeys.some((key) => key in patch);
    next.protectionMode = patch.protectionMode;
    // A preset switch replaces the individual switches unless the caller sent
    // them explicitly (settings import / reset), in which case they win.
    if (!explicitTuning) Object.assign(next, JSON.parse(JSON.stringify(preset)));
  }

  next.customRules = sanitizeText(next.customRules, 200_000);
  const saved = await persistAndApply(next, 'settings');
  return { settings: saved, status: await getStatus() };
}

async function saveCustomRules(payload) {
  const text = sanitizeText(payload.text, 200_000);
  const settings = await getSettings();
  const compiled = previewCustomRules(text);

  const existing = await getCosmeticRules();
  const fromRules = [];
  const seen = new Set();
  for (const entry of compiled.cosmetic) {
    const key = `${entry.domain}##${entry.selector}`;
    if (seen.has(key)) continue;
    seen.add(key);
    fromRules.push({
      domain: entry.domain,
      selector: entry.selector,
      source: 'rule',
      added: Date.now()
    });
  }
  const merged = [
    ...existing.filter((rule) => rule.source !== 'rule'),
    ...fromRules
  ].slice(0, LIMITS.customCosmetic);

  await saveCosmeticRules(merged);
  settings.customRules = text;
  await persistAndApply(settings, 'custom-rules');

  return {
    network: compiled.network.length,
    cosmetic: fromRules.length,
    skipped: compiled.stats.skipped,
    errors: compiled.errors.slice(0, 10)
  };
}

async function addCosmeticRule(payload, sender) {
  const validation = validateCosmeticRequest(payload);
  if (!validation.ok) throw new Error(validation.error);

  const tabHost = hostFromUrl(sender.tab.url);
  if (!tabHost) throw new Error('This page cannot be modified.');

  const existing = await getCosmeticRules();
  const duplicate = existing.some(
    (rule) => rule.domain === tabHost && rule.selector === validation.selector
  );
  if (duplicate) {
    return { selector: validation.selector, duplicate: true, domain: tabHost };
  }
  if (existing.length >= LIMITS.customCosmetic) {
    throw new Error(
      `Custom element rules are limited to ${LIMITS.customCosmetic} entries. Remove some in Settings.`
    );
  }

  existing.push({
    domain: tabHost,
    selector: validation.selector,
    source: 'picker',
    added: Date.now()
  });
  await saveCosmeticRules(existing);

  if (sender.tab && typeof sender.tab.id === 'number') {
    try {
      await chrome.tabs.sendMessage(
        sender.tab.id,
        { type: MSG.APPLY_COSMETIC, payload: { selector: validation.selector } },
        { frameId: sender.frameId || 0 }
      );
    } catch (error) {
      /* page may have navigated */
    }
  }
  return { selector: validation.selector, duplicate: false, domain: tabHost };
}

async function deleteCosmeticRule(payload) {
  const domain = normalizeHost(payload.domain);
  const selector = sanitizeText(payload.selector, 512);
  if (!selector) throw new Error('Unknown rule.');
  const existing = await getCosmeticRules();
  const remaining = existing.filter(
    (rule) => !(rule.selector === selector && (!domain || rule.domain === domain))
  );
  await saveCosmeticRules(remaining);
  await broadcast();
  return { removed: existing.length - remaining.length };
}

async function clearStats(payload) {
  if (payload.scope === 'activity') {
    // Per-site history only; totals and daily buckets stay untouched.
    await stats.clearActivity();
    return { cleared: 'activity' };
  }
  if (payload.scope === 'domain') {
    const domain = normalizeHost(payload.domain);
    await stats.clearDomain(domain);
    return { cleared: 'domain' };
  }
  await stats.clearAll();
  return { cleared: 'all' };
}

async function activeTabForScan(payload) {
  const raw = payload ? payload.tabId : undefined;
  // An explicit tab id must resolve to that tab. Falling back to the active tab here
  // would silently scan or save a different page than the one the user picked.
  if (raw !== undefined && raw !== null && raw !== '') {
    const requested = Number(raw);
    if (!Number.isInteger(requested)) throw new Error('That tab is no longer available.');
    try {
      return await chrome.tabs.get(requested);
    } catch (error) {
      throw new Error('That tab was closed. Choose another page.');
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function saveTabPage(payload) {
  const tab = await activeTabForScan(payload);
  return savePage(tab, payload || {});
}

async function startPicker() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || typeof tab.id !== 'number') throw new Error('No active tab available.');
  if (!hostFromUrl(tab.url)) {
    throw new Error('Element blocking is not available on browser pages.');
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      files: ['content/element-picker.js']
    });
  } catch (error) {
    throw new Error('Chrome does not allow injecting into this page.');
  }
  return { started: true };
}

// ------------------------------------------------------ YouTube page buttons ----

/** One engine probe per tab and video, shared by every click while it runs. */
const ytScans = new Map();

/** Validate that a content-script message really comes from a YouTube video tab. */
function youtubeSender(sender) {
  const tab = sender && sender.tab;
  if (!tab || typeof tab.id !== 'number') throw new Error('This action needs an open browser tab.');
  const info = parseYouTubeUrl(tab.url || '');
  if (!info.videoId) throw new Error('Open a YouTube video page first.');
  return { info, tabId: tab.id };
}

const YT_FORMAT_ID = /^[A-Za-z0-9._+-]{1,40}$/;
const YT_EXTENSIONS = ['mp4', 'webm', 'mkv', 'm4a', 'mp3', 'opus'];

/**
 * Read the formats of the video that is open in the sending tab. The URL is taken
 * from the tab, not from the message, so a page cannot ask the engine to fetch
 * something else.
 */
async function scanYouTubeVideo(payload, sender) {
  const { info, tabId } = youtubeSender(sender);
  const pageTitle = sanitizeText(payload && payload.title, 180);
  const pageDuration = clampInteger(payload && payload.duration, 0, 86_400, 0);

  const existing = ytScans.get(tabId);
  if (existing && existing.videoId === info.videoId) return existing.promise;

  let promise;
  const task = (async () => {
    const engine = await enginePing();
    const available = Boolean(engine.success && engine.data && engine.data.available);
    const canYouTube = available && Boolean(engine.data.canYouTube);
    const downloadDir = available ? engine.data.downloadDir || '' : '';

    const formats = [];
    let title = '';
    let duration = 0;
    let author = '';
    let engineError = '';

    if (canYouTube) {
      const probe = await engineProbe(info.watchUrl);
      if (probe.success && probe.data) {
        if (typeof probe.data.title === 'string') title = sanitizeText(probe.data.title, 180);
        if (typeof probe.data.channel === 'string') author = sanitizeText(probe.data.channel, 120);
        if (Number(probe.data.duration) > 0) duration = Math.round(Number(probe.data.duration));
        for (const format of Array.isArray(probe.data.formats) ? probe.data.formats : []) {
          const id = String(format && format.id ? format.id : '');
          if (!YT_FORMAT_ID.test(id)) continue;
          formats.push({
            id,
            format: YT_EXTENSIONS.includes(String(format.format || '').toLowerCase())
              ? String(format.format).toLowerCase()
              : 'mp4',
            label: sanitizeText(format.label, 120) || id,
            height: clampInteger(format.height, 0, 8640, 0),
            width: clampInteger(format.width, 0, 15_360, 0),
            size: clampInteger(format.size, 0, 200 * 1024 * 1024 * 1024, 0),
            needsAudio: format.needsAudio === true,
            kind: format.kind === 'audio' ? 'audio' : 'video'
          });
        }
      } else {
        engineError = probe.error || 'The local engine could not read this video.';
      }
    }

    let notice = '';
    if (!available) {
      notice =
        engine.error ||
        'The local FUTURE XY Download Engine is not installed, so this video has no download source. Run the separate FUTURE XY Windows installer, then restart Chrome or reload FUTURE XY.';
    } else if (!canYouTube) {
      notice =
        'The local engine is running but yt-dlp was not found, so no formats can be listed. Install yt-dlp and reopen this panel.';
    } else if (!formats.length) {
      notice =
        engineError ||
        'The engine found no downloadable formats for this video. It may be live, private, age-restricted, region-locked, paid or otherwise protected — FUTURE XY does not bypass those limits.';
    }

    return {
      success: true,
      data: {
        videoId: info.videoId,
        watchUrl: info.watchUrl,
        title: title || pageTitle || 'YouTube video',
        author,
        thumbnail: `https://i.ytimg.com/vi/${info.videoId}/hqdefault.jpg`,
        duration: duration || pageDuration,
        formats,
        engine: { available, canYouTube, downloadDir },
        error: engineError,
        notice
      }
    };
  })();

  promise = task.finally(() => {
    if (ytScans.get(tabId) && ytScans.get(tabId).promise === promise) ytScans.delete(tabId);
  });
  ytScans.set(tabId, { videoId: info.videoId, promise });
  return promise;
}

/** Start an engine download for the video open in the sending tab. */
async function downloadYouTubeFromPage(payload, sender) {
  const { info } = youtubeSender(sender);
  const formatId = String(payload && payload.formatId ? payload.formatId : '');
  if (!YT_FORMAT_ID.test(formatId)) throw new Error('Choose a format before downloading.');
  const requestedExt = String(payload && payload.ext ? payload.ext : '').toLowerCase();
  const ext = YT_EXTENSIONS.includes(requestedExt) ? requestedExt : 'mp4';
  const title = sanitizeText(payload && payload.title, 160) || 'YouTube video';
  const formatLabel = sanitizeText(payload && payload.formatLabel, 120);

  return engineStartDownload({
    url: info.watchUrl,
    formatId,
    needsAudio: payload && payload.needsAudio === true,
    title,
    filename: title,
    ext,
    formatLabel,
    platform: 'youtube'
  });
}

async function expireTemporary() {
  const settings = await getSettings();
  const now = Date.now();
  const expired = Object.keys(settings.tempDisabled).filter(
    (domain) => settings.tempDisabled[domain] <= now
  );
  if (!expired.length) return false;
  expired.forEach((domain) => delete settings.tempDisabled[domain]);
  await persistAndApply(settings, 'temp-expired');
  return true;
}

// --------------------------------------------------------------- messaging ----

function requirePage(sender) {
  if (!isExtensionPageSender(sender)) throw new Error('Unauthorized request.');
}

function requireContent(sender) {
  if (!isContentSender(sender)) throw new Error('Unauthorized request.');
}

/**
 * The floating control center lives in a content script, so the tools it shares with
 * the popup (screenshots, recorder, downloads, player, probe) must accept a content
 * sender. Only this extension's own content scripts pass, and every action still uses
 * the sender's own tab.
 */
function requirePageOrContent(sender) {
  if (isExtensionPageSender(sender) || isContentSender(sender)) return;
  throw new Error('Unauthorized request.');
}

const ROUTES = {
  [MSG.GET_STATE]: {
    require: requirePage,
    handler: (message) => buildState(message.payload?.scope === 'full' ? 'full' : 'popup', normalizeHost(message.payload?.host))
  },
  [MSG.SET_SETTINGS]: { require: requirePage, handler: (message) => setSettings(message.payload) },
  [MSG.SITE_ACTION]: { require: requirePage, handler: (message) => siteAction(message.payload || {}) },
  [MSG.SAVE_CUSTOM_RULES]: {
    require: requirePage,
    handler: (message) => saveCustomRules(message.payload || {})
  },
  [MSG.DELETE_COSMETIC]: {
    require: requirePage,
    handler: (message) => deleteCosmeticRule(message.payload || {})
  },
  [MSG.START_PICKER]: { require: requirePage, handler: () => startPicker() },
  [MSG.VIDEO_SCAN]: {
    require: requirePage,
    timeout: 60_000,
    handler: async (message) => scanTab(await activeTabForScan(message.payload))
  },
  // Content-script routes for the YouTube floating button. They only ever act on
  // the video that is open in the sender's own tab.
  [MSG.YT_SCAN]: {
    require: requireContent,
    timeout: 170_000,
    handler: (message, sender) => scanYouTubeVideo(message.payload || {}, sender)
  },
  [MSG.YT_DOWNLOAD]: {
    require: requireContent,
    timeout: 60_000,
    handler: (message, sender) => downloadYouTubeFromPage(message.payload || {}, sender)
  },
  [MSG.YT_JOB]: {
    require: requireContent,
    timeout: 30_000,
    handler: (message) => engineJob(message.payload?.jobId)
  },
  // Downloader routes answer with {success, data} / {success, error} inside the
  // normal envelope, so a UI can render a readable reason for every outcome.
  [MSG.MEDIA_PING]: { require: requirePageOrContent, handler: () => ({ success: true, data: { pong: Date.now() } }) },
  [MSG.MEDIA_PROBE]: {
    require: requirePageOrContent,
    handler: (message) => probeMediaUrl(message.payload?.url)
  },
  [MSG.DOWNLOAD_START]: {
    require: requirePageOrContent,
    handler: (message) => startMediaDownload(message.payload || {})
  },
  [MSG.DOWNLOAD_STATUS]: {
    require: requirePageOrContent,
    handler: (message) => mediaDownloadStatus(message.payload?.id)
  },
  [MSG.DOWNLOAD_CANCEL]: {
    require: requirePageOrContent,
    handler: (message) => cancelMediaDownload(message.payload?.id)
  },
  [MSG.DOWNLOAD_HISTORY]: { require: requirePageOrContent, handler: () => downloadHistory() },
  [MSG.ENGINE_RECORD]: {
    require: requirePageOrContent,
    handler: (message) => recordEngineDownload(message.payload || {})
  },
  [MSG.DOWNLOAD_CLEAR]: { require: requirePageOrContent, handler: () => clearDownloadHistory() },
  [MSG.DOWNLOAD_OPEN]: {
    require: requirePageOrContent,
    handler: (message) => openDownloadedFile(message.payload?.id)
  },
  [MSG.DOWNLOAD_SHOW]: {
    require: requirePageOrContent,
    handler: (message) => showDownloadedFile(message.payload?.id)
  },
  // Optional local engine. Every answer is {success, data, error} so the UI can show
  // "engine missing" differently from "engine failed".
  [MSG.ENGINE_STATUS]: { require: requirePageOrContent, timeout: 30_000, handler: () => enginePing() },
  [MSG.ENGINE_PROBE]: {
    require: requirePageOrContent,
    timeout: 150_000,
    handler: (message) => engineProbe(message.payload?.url)
  },
  [MSG.ENGINE_DOWNLOAD]: {
    require: requirePageOrContent,
    timeout: 30_000,
    handler: (message) => engineStartDownload(message.payload || {})
  },
  [MSG.ENGINE_JOB]: { require: requirePageOrContent, handler: (message) => engineJob(message.payload?.jobId) },
  [MSG.ENGINE_JOBS]: { require: requirePageOrContent, timeout: 30_000, handler: (message) => engineJobs(message.payload?.limit) },
  [MSG.ENGINE_CANCEL]: {
    require: requirePageOrContent,
    timeout: 30_000,
    handler: (message) => engineCancel(message.payload?.jobId)
  },
  [MSG.ENGINE_RETRY]: {
    require: requirePageOrContent,
    timeout: 30_000,
    handler: (message) => engineRetry(message.payload?.jobId)
  },
  [MSG.ENGINE_OPEN_FILE]: {
    require: requirePageOrContent,
    handler: (message) => engineOpenFile(message.payload?.path)
  },
  [MSG.ENGINE_OPEN_FOLDER]: {
    require: requirePageOrContent,
    handler: (message) => engineOpenFolder(message.payload?.path)
  },
  [MSG.ENGINE_CHOOSE_DIR]: {
    require: requirePage,
    timeout: 200_000,
    handler: () => engineChooseDir()
  },
  // Screen Recorder. The capture lives in an offscreen document; these routes are
  // the only way a page can command it, and every one answers with real state.
  [MSG.RECORDER_STATUS]: { require: requirePageOrContent, handler: () => recorderStatus() },
  [MSG.RECORDER_START]: {
    require: requirePageOrContent,
    timeout: 60_000,
    handler: (message) => recorderStart(message.payload || {})
  },
  [MSG.RECORDER_PAUSE]: { require: requirePageOrContent, handler: () => recorderPause() },
  [MSG.RECORDER_RESUME]: { require: requirePageOrContent, handler: () => recorderResume() },
  [MSG.RECORDER_STOP]: { require: requirePageOrContent, handler: () => recorderStop() },
  [MSG.RECORDER_LIST]: {
    require: requirePage,
    handler: (message) => recorderList(message.payload?.limit)
  },
  [MSG.RECORDER_OPEN_FILE]: {
    require: requirePage,
    handler: (message) => recorderOpenFile(message.payload?.downloadId)
  },
  [MSG.RECORDER_SHOW_FOLDER]: {
    require: requirePage,
    handler: (message) => recorderShowFolder(message.payload?.downloadId)
  },
  // Screenshot tool. The capture runs behind the response, so closing the popup never
  // stops it; the popup reads progress from stored state.
  [MSG.SCREENSHOT_STATUS]: { require: requirePageOrContent, handler: () => screenshotStatus() },
  [MSG.SCREENSHOT_START]: {
    require: requirePageOrContent,
    timeout: 45_000,
    handler: (message, sender) =>
      startScreenshot({ ...(message.payload || {}), tabId: message.payload?.tabId || sender?.tab?.id })
  },
  [MSG.SCREENSHOT_CANCEL]: {
    require: requirePageOrContent,
    timeout: 20_000,
    handler: () => cancelScreenshot()
  },
  [MSG.SCREENSHOT_DOWNLOAD]: {
    require: requirePageOrContent,
    timeout: 45_000,
    handler: () => downloadLastScreenshot()
  },
  // Media player. Audio is owned by the offscreen engine; these routes validate
  // every command and answer with the engine's real state, never an assumption.
  [MSG.PLAYER_STATUS]: { require: requirePageOrContent, handler: () => playerStatus() },
  [MSG.PLAYER_CMD]: {
    require: requirePageOrContent,
    timeout: 30_000,
    handler: (message) => playerCommand(message.payload || {})
  },
  [MSG.PLAYER_SETTINGS]: {
    require: requirePageOrContent,
    handler: (message) =>
      message.payload && message.payload.patch
        ? playerSaveSettings(message.payload.patch)
        : playerStatus().then((result) => ({
            success: true,
            settings: result.settings,
            state: result.state
          }))
  },
  [MSG.PLAYER_STATE]: {
    require: requirePage,
    handler: (message, sender) => receivePlayerState(message.payload || {}, sender)
  },
  [MSG.PLAYER_MEDIA_ACTIVITY]: {
    require: requireContent,
    handler: (message, sender) => playerMediaActivity(message.payload || {}, sender)
  },
  [MSG.PLAYER_HISTORY_CLEAR]: { require: requirePage, handler: () => playerClearHistory() },
  [MSG.SAVE_PAGE]: {
    require: requirePageOrContent,
    handler: (message, sender) =>
      saveTabPage({ ...(message.payload || {}), tabId: message.payload?.tabId || sender?.tab?.id })
  },
  [MSG.UPDATE_LINK]: {
    require: requirePage,
    handler: (message) => updateLink(message.payload?.id, message.payload?.patch || {})
  },
  [MSG.LINKS_LIST]: {
    require: requirePageOrContent,
    handler: (message) => listLinks(message.payload || {})
  },
  [MSG.SAVE_LINK]: {
    require: requirePageOrContent,
    handler: async (message, sender) =>
      saveLink(
        await activeTabForScan({
          ...(message.payload || {}),
          tabId: message.payload?.tabId || sender?.tab?.id
        }),
        message.payload || {}
      )
  },
  [MSG.CLEAR_STATS]: { require: requirePage, handler: (message) => clearStats(message.payload || {}) },
  [MSG.CLEAR_DOMAIN]: {
    require: requirePage,
    handler: (message) => clearStats({ scope: 'domain', domain: message.payload?.domain })
  },
  [MSG.UPDATE_LISTS]: {
    require: requirePage,
    timeout: 120_000,
    handler: async () => {
      const settings = await getSettings();
      const summary = await updateAllLists({ settings, trigger: 'manual' });
      await broadcast();
      return summary;
    }
  },
  [MSG.GET_CONTENT_CONFIG]: {
    require: requireContent,
    handler: (message, sender) => contentConfig(sender)
  },
  [MSG.POPUP_BLOCKED]: {
    require: requireContent,
    handler: async (message, sender) => {
      if (!popupReportAllowed(sender.tab.id)) return { recorded: false };
      const host = hostFromUrl(sender.tab.url);
      await stats.record('popups', host, 1);
      await broadcast();
      return { recorded: true };
    }
  },
  [MSG.COSMETIC_STATS]: {
    require: requireContent,
    handler: async (message, sender) => {
      if (sender.tab && sender.frameId && sender.frameId !== 0) return { recorded: false };
      const host = hostFromUrl(sender.tab.url);
      const count = clampInteger(message.payload?.count, 1, 1000, 0);
      if (!count) return { recorded: false };
      await stats.record('cosmetic', host, count);
      await broadcast();
      return { recorded: true };
    }
  },
  [MSG.PICKER_RESULT]: {
    require: requireContent,
    handler: (message, sender) => addCosmeticRule(message.payload || {}, sender)
  }
};

/**
 * Every routed message answers exactly once.
 *
 * `return true` keeps the channel open for the asynchronous handler, and the
 * watchdog below guarantees a response even when a handler stalls (a page that
 * never finishes being scripted, a storage call that never settles, a worker that
 * is about to be reclaimed). Without the watchdog Chrome closes the port and the
 * caller sees its raw "message port closed" wording.
 */
const DEFAULT_ROUTE_TIMEOUT = 20_000;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  const route = ROUTES[message.type];
  if (!route) return false;

  let answered = false;
  const finish = (payload) => {
    if (answered) return;
    answered = true;
    clearTimeout(timer);
    try {
      sendResponse(payload);
    } catch (error) {
      // The page that asked has already gone (popup closed, tab closed).
      console.warn('[FUTURE XY] response could not be delivered', error?.message || error);
    }
  };

  const timer = setTimeout(() => {
    finish({
      ok: false,
      error: `${message.type} did not finish in time. Try again.`
    });
  }, Number(route.timeout) || DEFAULT_ROUTE_TIMEOUT);

  Promise.resolve()
    .then(() => {
      route.require(sender);
      return ready();
    })
    .then(() => route.handler(message, sender))
    .then((data) => finish({ ok: true, data }))
    .catch((error) => finish({ ok: false, error: error?.message || 'Request failed.' }));

  return true;
});

// ------------------------------------------------------------------ events ----

// Registered synchronously so a port from any player surface is always accepted.
registerPlayerSurface();

// The YouTube embed Referer rule must be in place before the first embed frame loads.
// Install it on every worker start; playerStatus() also repairs it when a player
// asks for its status.
ensureYouTubeEmbedRule().catch(() => {});

chrome.runtime.onInstalled.addListener(() => {
  playerLifecycle({ startup: true }).catch((error) => {
    console.warn('[FUTURE XY] player startup preference failed', error);
  });
  readyPromise = initialize({ force: true }).catch((error) => {
    console.error('[FUTURE XY] install initialization failed', error);
    readyPromise = null;
  });
});

chrome.runtime.onStartup.addListener(() => {
  playerLifecycle({ startup: true }).catch((error) => {
    console.warn('[FUTURE XY] player startup preference failed', error);
  });
  readyPromise = initialize().catch((error) => {
    console.error('[FUTURE XY] startup initialization failed', error);
    readyPromise = null;
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_TICK) {
    (async () => {
      await expireTemporary().catch(() => {});
      await stats.pollMatchedRules().catch(() => {});
      await stats.flush().catch(() => {});
      await broadcast();
    })();
  } else if (alarm.name === ALARM_LISTS) {
    maybeAutoUpdate().catch((error) => console.error('[FUTURE XY] auto update failed', error));
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || (tab && tab.status === 'loading' ? tab.url : '');
  if (!url) return;
  stats.rememberTabDomain(tabId, url).catch(() => {});
  if (changeInfo.status === 'complete') {
    ready().catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  stats.forgetTab(tabId).catch(() => {});
  stats.flush().catch(() => {});
  // A capture or element pick in that tab cannot continue.
  screenshotTabClosed(tabId);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    await ready();
    const settings = await getSettings();
    const host = hostFromUrl(tab && tab.url);
    const menuId = String(info.menuItemId);

    if (menuId === CONTEXT_IDS.dashboard) {
      await chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html') });
      return;
    }
    if (menuId === CONTEXT_IDS.links) {
      await chrome.tabs.create({ url: chrome.runtime.getURL('links/links.html') });
      return;
    }
    if (menuId === CONTEXT_IDS.savePage) {
      if (info.pageUrl) {
        await savePage({ ...tab, url: info.pageUrl }, { notes: '' });
        await broadcast();
      }
      return;
    }
    if (menuId === CONTEXT_IDS.saveLink) {
      await saveLink(tab, {
        url: info.linkUrl,
        title: info.linkText || ''
      });
      await broadcast();
      return;
    }
    if (menuId === CONTEXT_IDS.saveSelection) {
      await savePage(tab, { notes: info.selectionText || '' });
      await broadcast();
      return;
    }
    if (!host) return;

    if (menuId === CONTEXT_IDS.block) {
      if (!tab || typeof tab.id !== 'number') return;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [info.frameId || 0] },
          files: ['content/element-picker.js']
        });
      } catch (error) {
        console.warn('[FUTURE XY] element picker injection failed', error);
      }
      return;
    }

    if (menuId === CONTEXT_IDS.whitelist) {
      if (isAllowlisted(host, settings.allowlist)) {
        settings.allowlist = settings.allowlist.filter((domain) => !hostMatches(host, domain));
      } else {
        settings.allowlist.push(host);
        delete settings.tempDisabled[host];
      }
      await persistAndApply(settings, 'context-whitelist');
      return;
    }

    if (menuId === CONTEXT_IDS.resume) {
      delete settings.tempDisabled[host];
      await persistAndApply(settings, 'context-resume');
      return;
    }

    const minutesByMenu = {
      [CONTEXT_IDS.temp5]: 5,
      [CONTEXT_IDS.temp30]: 30,
      [CONTEXT_IDS.temp60]: 60
    };
    if (minutesByMenu[menuId]) {
      settings.tempDisabled[host] = Date.now() + minutesByMenu[menuId] * 60_000;
      await persistAndApply(settings, 'context-temp');
    }
  } catch (error) {
    console.error('[FUTURE XY] context menu action failed', error);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== COMMAND_SAVE_PAGE) return;
  try {
    await ready();
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await savePage(tab, {});
    await broadcast();
  } catch (error) {
    console.warn('[FUTURE XY] shortcut save failed', error);
  }
});

// Warm up on worker boot so a cold start still has correct DNR state.
ready().catch(() => {});
