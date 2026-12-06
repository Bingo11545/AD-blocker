/**
 * Remote filter list updater.
 *
 * Downloads EasyList / EasyPrivacy style lists, converts the supported subset into
 * DNR rules and caches the result locally. A failed download keeps the previous
 * converted rules for that list - protection never silently disappears because a
 * server was unreachable.
 */
import './../utils/constants.js';
import {
  getRemoteRules,
  saveRemoteRules,
  getSettings,
  saveSettings,
  saveStatus,
  getStatus
} from './../utils/storage.js';
import { compileFilterText } from './../utils/filter-compiler.js';
import { isHttpsUrl } from './../utils/validator.js';
import { applySettings } from './rules-manager.js';

const FXY = globalThis.FXY;
const { ID_BASE } = FXY;

const FETCH_TIMEOUT = 30_000;
const MAX_LIST_BYTES = 8_000_000;

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch (error) {
    return url;
  }
}

/** Turn a fetch rejection into something a person can act on. */
function readableFetchError(error, url) {
  const host = hostOf(url);
  if (error?.name === 'AbortError') return `${host} did not respond in time.`;
  const message = String(error?.message || error || '');
  if (/failed to fetch|networkerror|network error|load failed/i.test(message)) {
    return `${host} could not be reached (network or DNS problem).`;
  }
  if (/HTTP 5\d\d/.test(message)) return `${host} is having server trouble (${message}).`;
  return `${host}: ${message}`;
}

function isNetworkProblem(message) {
  return /could not be reached|did not respond in time/i.test(message);
}

async function fetchOnce(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-cache',
      redirect: 'follow'
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    if (text.length > MAX_LIST_BYTES) throw new Error('List is too large.');
    if (!text.trim()) throw new Error('List was empty.');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Download a list, falling back to its mirrors.
 *
 * easylist.to is regularly unreachable for some networks (the failure looks like
 * "Failed to fetch"), so the same list is fetched from independent mirrors before the
 * update is reported as failed. Network failures are retried once; HTTP errors are not
 * repeated on the same host.
 *
 * @returns {Promise<{text: string, url: string}>}
 */
async function fetchText(url, mirrors = []) {
  const candidates = [...new Set([url, ...(Array.isArray(mirrors) ? mirrors : [])])].filter((item) =>
    isHttpsUrl(item)
  );
  if (!candidates.length) throw new Error('Filter list URL must use HTTPS.');

  const problems = [];
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const text = await fetchOnce(candidate);
        return { text, url: candidate };
      } catch (error) {
        const message = readableFetchError(error, candidate);
        if (!problems.includes(message)) problems.push(message);
        if (!isNetworkProblem(message)) break;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 800));
      }
    }
  }
  throw new Error(problems.join(' '));
}

/**
 * Download every enabled remote list and rebuild the cached converted rules.
 * @param {{ settings?: object, trigger?: string }} options
 */
export async function updateAllLists(options = {}) {
  const settings = options.settings || (await getSettings());
  const previous = await getRemoteRules();
  const enabledLists = settings.filterLists.filter((list) => list.enabled);

  const network = [];
  const cosmetic = [];
  const lists = { ...previous.lists };
  const summary = { updated: 0, failed: 0, rules: 0, cosmetic: 0, errors: [], skippedLists: [] };

  if (!enabledLists.length) {
    await saveRemoteRules({ network: [], cosmetic: [], lists: {} });
    await saveStatus({
      ...((await getStatus()) || {}),
      listInfo: {},
      lastListUpdate: Date.now()
    });
    return summary;
  }

  const budget = Math.max(500, Math.min(settings.listRuleLimit, 12000));
  const perList = Math.max(300, Math.floor(budget / enabledLists.length));
  const cosmeticBudget = 3000;
  let cosmeticUsed = 0;

  for (const list of enabledLists) {
    try {
      const download = await fetchText(list.url, list.mirrors);
      const text = download.text;
      const compiled = compileFilterText(text, {
        idBase: ID_BASE.lists + 100,
        allowBase: ID_BASE.listAllow + 100,
        limit: perList,
        cosmeticLimit: Math.max(0, cosmeticBudget - cosmeticUsed),
        priority: 1
      });

      // Drop list ids: ids are assigned when rules are applied, which keeps the
      // cached rule set independent of Chrome's current dynamic rule budget.
      for (const rule of compiled.network) {
        const { id, ...rest } = rule;
        network.push({ listId: list.id, rule: rest });
      }
      for (const entry of compiled.cosmetic) {
        if (cosmeticUsed >= cosmeticBudget) break;
        cosmetic.push({ listId: list.id, domain: entry.domain, selector: entry.selector });
        cosmeticUsed += 1;
      }

      lists[list.id] = {
        updatedAt: Date.now(),
        url: download.url,
        rules: compiled.network.length,
        cosmetic: compiled.cosmetic.length,
        skipped: compiled.stats.skipped,
        truncated: compiled.stats.truncated,
        error: null
      };
      summary.updated += 1;
      summary.rules += compiled.network.length;
      summary.cosmetic += compiled.cosmetic.length;
    } catch (error) {
      summary.failed += 1;
      const message =
        error.name === 'AbortError'
          ? 'Download timed out.'
          : String(error.message || error || 'Unknown error.').trim();
      summary.errors.push(`${list.name}: ${message}`);
      lists[list.id] = {
        ...(lists[list.id] || {}),
        url: list.url,
        error: message,
        failedAt: Date.now()
      };
      // Keep previously converted rules for this list so protection continues.
      for (const entry of previous.network) {
        if (entry.listId === list.id && !network.some((item) => item === entry)) {
          network.push(entry);
        }
      }
      for (const entry of previous.cosmetic) {
        if (entry.listId === list.id && cosmeticUsed < cosmeticBudget) {
          cosmetic.push(entry);
          cosmeticUsed += 1;
        }
      }
    }
  }

  await saveRemoteRules({ network, cosmetic, lists });

  const updatedSettings = await saveSettings({ ...settings, lastListUpdate: Date.now() });
  const status = await applySettings(updatedSettings, { reason: 'list-update' });
  await saveStatus({
    ...status,
    listInfo: lists,
    lastListUpdate: Date.now(),
    listErrors: summary.errors
  });

  return summary;
}

/** Called by the alarm handler; respects the auto-update setting. */
export async function maybeAutoUpdate() {
  const settings = await getSettings();
  if (!settings.autoUpdateLists) return { skipped: true };
  const maxAge = 12 * 60 * 60 * 1000;
  if (Date.now() - (settings.lastListUpdate || 0) < maxAge) return { skipped: true };
  return updateAllLists({ settings, trigger: 'auto' });
}
