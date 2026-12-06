/**
 * Local statistics for FUTURE XY AdBlocker.
 *
 * Two real event sources feed the counters:
 *   1. Declarative Net Request matches reported by chrome.declarativeNetRequest
 *      .getMatchedRules() (ad/tracker/redirect rules that actually blocked).
 *   2. Content script reports: blocked pop-ups and elements hidden by cosmetic
 *      filtering.
 *
 * Counts are batched in memory and flushed to chrome.storage.local, so blocking a
 * hundred requests does not cause a hundred storage writes. Nothing is ever
 * synthesised: if Chrome does not expose matched rules, the UI reports that
 * request statistics are unavailable instead of showing invented numbers.
 */
import './../utils/constants.js';
import {
  KEYS,
  getStats,
  getSettings,
  writeStats,
  getSession,
  setSession,
  todayKey,
  saveStatus,
  getStatus
} from './../utils/storage.js';

const FXY = globalThis.FXY;
const { STAT_KEYS, LIMITS, categoryForRuleId } = FXY;

const FLUSH_DELAY = 4000;
const MATCH_POLL_MIN_INTERVAL = 8000;

let cache = null;
let dirty = false;
let flushTimer = null;
let inflight = null;
let lastMatchPoll = 0;
let lastPrunedAt = 0;
let availability = { ok: true, error: null, checkedAt: 0 };

export function getAvailability() {
  return availability;
}

export async function getSnapshot() {
  if (!cache) cache = await getStats();
  return cache;
}

function emptyBucket() {
  const bucket = {};
  for (const key of STAT_KEYS) bucket[key] = 0;
  return bucket;
}

function bumpBucket(bucket, category, count) {
  bucket[category] = (bucket[category] || 0) + count;
}

function prune(stats, days) {
  const cutoff = Date.now() - days * 86_400_000;
  const entries = Object.entries(stats.daily);
  for (const [day, bucket] of entries) {
    const stamp = new Date(`${day}T12:00:00`).getTime();
    if (!Number.isFinite(stamp) || stamp < cutoff) delete stats.daily[day];
  }
  const keys = Object.keys(stats.daily).sort();
  while (keys.length > LIMITS.dailyDays) {
    const day = keys.shift();
    if (day) delete stats.daily[day];
  }

  const domains = Object.keys(stats.domains);
  if (domains.length > LIMITS.domains) {
    domains
      .sort((a, b) => (stats.domains[a].lastSeen || 0) - (stats.domains[b].lastSeen || 0))
      .slice(0, domains.length - LIMITS.domains)
      .forEach((domain) => delete stats.domains[domain]);
  }
}

function bump(stats, category, domain, count) {
  const day = todayKey();
  if (!stats.daily[day]) stats.daily[day] = emptyBucket();
  if (!stats.total) stats.total = emptyBucket();

  bumpBucket(stats.total, category, count);
  bumpBucket(stats.daily[day], category, count);

  if (domain) {
    if (!stats.domains[domain]) {
      stats.domains[domain] = { ...emptyBucket(), lastSeen: Date.now() };
    }
    const entry = stats.domains[domain];
    bumpBucket(entry, category, count);
    entry.lastSeen = Date.now();
  }
  stats.updatedAt = Date.now();
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush().catch((error) => console.error('[FUTURE XY] stats flush failed', error));
  }, FLUSH_DELAY);
}

export async function record(category, domain, count = 1) {
  if (!STAT_KEYS.includes(category)) return;
  const amount = Math.min(1000, Math.max(1, Math.floor(Number(count) || 1)));
  const stats = await getSnapshot();
  bump(stats, category, domain || '', amount);
  dirty = true;
  scheduleFlush();
}

async function maybePrune(stats) {
  if (Date.now() - lastPrunedAt < 3_600_000) return;
  lastPrunedAt = Date.now();
  let days = 90;
  try {
    const settings = await getSettings();
    days = settings.statsDays;
  } catch (error) {
    /* fall back to the default retention */
  }
  prune(stats, days);
}

export async function flush() {
  if (!dirty || !cache) return { ok: true, skipped: true };
  if (inflight) return inflight;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  dirty = false;
  const snapshot = cache;
  await maybePrune(snapshot);
  snapshot.updatedAt = Date.now();
  inflight = writeStats(snapshot)
    .catch((error) => {
      dirty = true;
      throw error;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export async function clearAll() {
  const fresh = {
    total: emptyBucket(),
    daily: {},
    domains: {},
    installedAt: Date.now(),
    updatedAt: Date.now()
  };
  cache = fresh;
  dirty = false;
  await writeStats(fresh);
  return fresh;
}

export async function clearActivity() {
  const stats = await getSnapshot();
  stats.domains = {};
  dirty = true;
  await flush();
  return stats;
}

export async function clearDomain(domain) {
  const stats = await getSnapshot();
  if (domain && stats.domains[domain]) {
    delete stats.domains[domain];
    dirty = true;
    await flush();
  }
  return stats;
}

/**
 * Read DNR matched rules and fold them into the local counters.
 * Chrome caps this call, so callers throttle it (alarm tick + message flush).
 */
export async function pollMatchedRules({ force = false } = {}) {
  const now = Date.now();
  // Opening the popup should show fresh counters, but Chrome caps these reads, so a
  // forced (user initiated) refresh still has a small floor.
  const minimum = force ? 2000 : MATCH_POLL_MIN_INTERVAL;
  if (now - lastMatchPoll < minimum) {
    return { ok: true, skipped: true };
  }
  lastMatchPoll = now;

  let details;
  try {
    details = await chrome.declarativeNetRequest.getMatchedRules({});
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    // Chrome limits how often matched rules can be read. Hitting the quota is not a
    // reason to claim the feature is unavailable.
    const quota = /quota|MAX_GETMATCHEDRULES|too many|rate/i.test(message);
    if (quota) return { ok: true, skipped: true, reason: 'quota' };
    if (availability.ok) {
      availability = { ok: false, error: message, checkedAt: now };
      const status = (await getStatus()) || {};
      await saveStatus({ ...status, statsAvailable: false, statsError: message });
    }
    return { ok: false, error: message };
  }

  if (!availability.ok) {
    availability = { ok: true, error: null, checkedAt: now };
    const status = (await getStatus()) || {};
    await saveStatus({ ...status, statsAvailable: true, statsError: null });
  }

  const matched = (details && details.rulesMatchedInfo) || [];
  if (!matched.length) return { ok: true, counted: 0 };

  const lastTs = Number(await getSession(KEYS.SESSION_MATCHED_TS, 0)) || 0;
  const tabDomains = (await getSession(KEYS.SESSION_TAB_DOMAINS, {})) || {};
  const stats = await getSnapshot();

  let maxTs = lastTs;
  let counted = 0;
  for (const info of matched) {
    const rule = info && info.rule;
    if (!rule) continue;
    const timeStamp = Number(info.timeStamp) || 0;
    if (timeStamp <= lastTs) continue;
    if (timeStamp > maxTs) maxTs = timeStamp;
    const category = categoryForRuleId(rule.ruleId);
    if (!category) continue;
    const tabId = Number(info.tabId);
    const domain = Number.isFinite(tabId) && tabId >= 0 ? tabDomains[String(tabId)] || '' : '';
    bump(stats, category, domain, 1);
    counted += 1;
  }

  if (counted) {
    dirty = true;
    scheduleFlush();
  }
  if (maxTs > lastTs) await setSession(KEYS.SESSION_MATCHED_TS, maxTs);
  return { ok: true, counted };
}

export async function rememberTabDomain(tabId, url) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  let host = '';
  try {
    const parsed = new URL(url || '');
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') host = parsed.hostname;
  } catch (error) {
    host = '';
  }
  const map = (await getSession(KEYS.SESSION_TAB_DOMAINS, {})) || {};
  if (host) map[String(tabId)] = host;
  else delete map[String(tabId)];
  // Keep the session map small; closed tabs are removed by forgetTab().
  const keys = Object.keys(map);
  if (keys.length > 200) {
    for (const key of keys.slice(0, keys.length - 200)) delete map[key];
  }
  await setSession(KEYS.SESSION_TAB_DOMAINS, map);
}

export async function forgetTab(tabId) {
  const map = (await getSession(KEYS.SESSION_TAB_DOMAINS, {})) || {};
  if (typeof tabId !== 'number' || !map[String(tabId)]) return;
  delete map[String(tabId)];
  await setSession(KEYS.SESSION_TAB_DOMAINS, map);
}

