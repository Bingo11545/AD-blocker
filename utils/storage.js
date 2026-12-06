/**
 * Storage access for FUTURE XY AdBlocker.
 *
 * Everything the extension knows lives in chrome.storage.local (settings, filter
 * state, statistics, custom cosmetic rules). No remote storage, no accounts.
 * All reads normalise against the defaults so an interrupted write or a fresh
 * install can never leave the service worker with a partial settings object.
 */
import './constants.js';

const FXY = globalThis.FXY;
const { DEFAULT_SETTINGS, STAT_KEYS, LIMITS } = FXY;

export const KEYS = {
  SETTINGS: 'settings',
  STATS: 'stats',
  STATUS: 'status',
  COSMETIC: 'customCosmetic',
  REMOTE: 'remoteRules',
  SESSION_MATCHED_TS: 'matchedTs',
  SESSION_TAB_DOMAINS: 'tabDomains'
};

export const MAX_STRING = 4000;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function defaultSettings() {
  return clone(DEFAULT_SETTINGS);
}

/** Normalise any hostname / URL into a bare lowercase host. Returns '' when invalid. */
export function normalizeHost(input) {
  if (typeof input !== 'string') return '';
  let value = input.trim().toLowerCase();
  if (!value) return '';
  try {
    if (value.includes('://')) value = new URL(value).hostname;
    else value = value.split('/')[0].split(':')[0];
  } catch (error) {
    return '';
  }
  value = value.replace(/^\.+|\.+$/g, '');
  if (!value || value.length > 253) return '';
  if (!/^[a-z0-9.-]+$/.test(value)) return '';
  if (!value.includes('.')) return '';
  return value;
}

export function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

export function isRestrictedUrl(url) {
  if (!url) return true;
  return !isHttpUrl(url);
}

export function todayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// ---------------------------------------------------------------- settings ----

export function normalizeSettings(raw) {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object') return base;
  const settings = { ...base, ...raw };

  settings.enabled = raw.enabled !== false;
  settings.protectionMode = ['basic', 'balanced', 'strict'].includes(settings.protectionMode)
    ? settings.protectionMode
    : base.protectionMode;

  for (const flag of [
    'adsBlocking',
    'trackerBlocking',
    'thirdPartyBlocking',
    'redirectProtection',
    'popupBlocking',
    'cosmeticFiltering',
    'autoUpdateLists'
  ]) {
    settings[flag] = raw[flag] !== false;
  }

  settings.allowlist = Array.isArray(raw.allowlist)
    ? Array.from(
        new Set(
          raw.allowlist
            .map((value) => normalizeHost(value))
            .filter(Boolean)
        )
      ).slice(0, LIMITS.allowlist)
    : [];

  const tempDisabled = {};
  if (raw.tempDisabled && typeof raw.tempDisabled === 'object') {
    const now = Date.now();
    for (const [domain, expiry] of Object.entries(raw.tempDisabled)) {
      const host = normalizeHost(domain);
      const until = Number(expiry);
      if (host && Number.isFinite(until) && until > now) tempDisabled[host] = until;
    }
  }
  settings.tempDisabled = tempDisabled;

  settings.enabledLists = { ...base.enabledLists };
  if (raw.enabledLists && typeof raw.enabledLists === 'object') {
    for (const id of Object.keys(settings.enabledLists)) {
      if (raw.enabledLists[id] === true) settings.enabledLists[id] = true;
      if (raw.enabledLists[id] === false) settings.enabledLists[id] = false;
    }
  }
  // Ads can never be fully disabled from the lists panel while ad blocking is on:
  // the master switch and "Advertisement blocking" control that.
  settings.enabledLists.ads = true;

  settings.customRules = typeof raw.customRules === 'string' ? raw.customRules : '';

  const lists = Array.isArray(raw.filterLists) ? raw.filterLists : [];
  settings.filterLists = base.filterLists.map((defaults) => {
    const stored = lists.find((list) => list && list.id === defaults.id);
    return {
      ...defaults,
      url: stored && typeof stored.url === 'string' && /^https:\/\//i.test(stored.url)
        ? stored.url.slice(0, 500)
        : defaults.url,
      enabled: stored ? stored.enabled !== false : defaults.enabled
    };
  });

  settings.listRuleLimit = clampNumber(raw.listRuleLimit, 500, 12000, base.listRuleLimit);
  settings.statsDays = clampNumber(raw.statsDays, 7, 365, base.statsDays);
  settings.lastListUpdate = Number.isFinite(Number(raw.lastListUpdate))
    ? Number(raw.lastListUpdate)
    : 0;

  return settings;
}

export function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export async function getSettings() {
  try {
    const stored = await chrome.storage.local.get(KEYS.SETTINGS);
    return normalizeSettings(stored[KEYS.SETTINGS]);
  } catch (error) {
    console.error('[FUTURE XY] settings read failed', error);
    throw new Error('Could not read settings from local storage.');
  }
}

export async function saveSettings(settings) {
  const normalized = normalizeSettings(settings);
  try {
    await chrome.storage.local.set({ [KEYS.SETTINGS]: normalized });
  } catch (error) {
    console.error('[FUTURE XY] settings write failed', error);
    throw new Error('Could not save settings. Local storage may be full or unavailable.');
  }
  return normalized;
}

/** Merge a patch into the stored settings. */
export async function patchSettings(patch) {
  const current = await getSettings();
  return saveSettings({ ...current, ...patch });
}

// ------------------------------------------------------------------- stats ----

export function emptyStats() {
  const total = {};
  for (const key of STAT_KEYS) total[key] = 0;
  return {
    total,
    daily: {},
    domains: {},
    installedAt: Date.now(),
    updatedAt: Date.now()
  };
}

export function normalizeStats(raw) {
  const base = emptyStats();
  if (!raw || typeof raw !== 'object') return base;
  const stats = base;
  stats.installedAt = Number(raw.installedAt) || Date.now();
  stats.updatedAt = Number(raw.updatedAt) || Date.now();

  if (raw.total && typeof raw.total === 'object') {
    for (const key of STAT_KEYS) {
      const value = Number(raw.total[key]);
      stats.total[key] = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    }
  }

  if (raw.daily && typeof raw.daily === 'object') {
    for (const [day, values] of Object.entries(raw.daily)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !values || typeof values !== 'object') continue;
      const bucket = {};
      for (const key of STAT_KEYS) {
        const value = Number(values[key]);
        bucket[key] = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
      }
      stats.daily[day] = bucket;
    }
  }

  if (raw.domains && typeof raw.domains === 'object') {
    for (const [domain, values] of Object.entries(raw.domains)) {
      const host = normalizeHost(domain);
      if (!host || !values || typeof values !== 'object') continue;
      const entry = { lastSeen: Number(values.lastSeen) || Date.now() };
      for (const key of STAT_KEYS) {
        const value = Number(values[key]);
        entry[key] = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
      }
      stats.domains[host] = entry;
    }
  }

  return stats;
}

export async function getStats() {
  try {
    const stored = await chrome.storage.local.get(KEYS.STATS);
    return normalizeStats(stored[KEYS.STATS]);
  } catch (error) {
    console.error('[FUTURE XY] stats read failed', error);
    throw new Error('Could not read statistics from local storage.');
  }
}

export async function writeStats(stats) {
  try {
    await chrome.storage.local.set({ [KEYS.STATS]: stats });
  } catch (error) {
    console.error('[FUTURE XY] stats write failed', error);
    throw new Error('Could not save statistics.');
  }
}

// ------------------------------------------------------- cosmetic / remote ----

export function emptyCosmetic() {
  return { rules: [] };
}

export async function getCosmeticRules() {
  try {
    const stored = await chrome.storage.local.get(KEYS.COSMETIC);
    const rules = stored[KEYS.COSMETIC]?.rules;
    return Array.isArray(rules)
      ? rules.filter(
          (rule) =>
            rule && typeof rule.selector === 'string' && typeof rule.domain === 'string'
        )
      : [];
  } catch (error) {
    console.error('[FUTURE XY] cosmetic read failed', error);
    return [];
  }
}

export async function saveCosmeticRules(rules) {
  const capped = rules.slice(0, LIMITS.customCosmetic);
  await chrome.storage.local.set({ [KEYS.COSMETIC]: { rules: capped } });
  return capped;
}

export async function getRemoteRules() {
  try {
    const stored = await chrome.storage.local.get(KEYS.REMOTE);
    const value = stored[KEYS.REMOTE];
    return {
      network: Array.isArray(value?.network) ? value.network : [],
      cosmetic: Array.isArray(value?.cosmetic) ? value.cosmetic : [],
      lists: value?.lists && typeof value.lists === 'object' ? value.lists : {}
    };
  } catch (error) {
    console.error('[FUTURE XY] remote rules read failed', error);
    return { network: [], cosmetic: [], lists: {} };
  }
}

export async function saveRemoteRules(value) {
  await chrome.storage.local.set({ [KEYS.REMOTE]: value });
}

export async function getStatus() {
  try {
    const stored = await chrome.storage.local.get(KEYS.STATUS);
    return stored[KEYS.STATUS] || null;
  } catch (error) {
    return null;
  }
}

export async function saveStatus(status) {
  try {
    await chrome.storage.local.set({ [KEYS.STATUS]: status });
  } catch (error) {
    console.error('[FUTURE XY] status write failed', error);
  }
}

// ----------------------------------------------------------- session state ----

export async function getSession(key, fallback) {
  try {
    const stored = await chrome.storage.session.get(key);
    return stored[key] ?? fallback;
  } catch (error) {
    return fallback;
  }
}

export async function setSession(key, value) {
  try {
    await chrome.storage.session.set({ [key]: value });
  } catch (error) {
    /* session storage is best effort */
  }
}
