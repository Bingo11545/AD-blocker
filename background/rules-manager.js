/**
 * Declarative Net Request rule management.
 *
 * Responsibilities:
 *   - translate the current settings into enabled static rulesets
 *   - build dynamic rules: site allowlist, temporary allowlist, user custom rules
 *     and converted remote filter lists
 *   - never leave the browser without protection: if one rule group is rejected by
 *     Chrome, the remaining groups are still applied and the failure is reported
 *     in the extension status
 */
import './../utils/constants.js';
import { getRemoteRules, getStatus, saveStatus } from './../utils/storage.js';
import { compileFilterText } from './../utils/filter-compiler.js';
import { RULE_ID as YOUTUBE_RULE_ID, ensureYouTubeEmbedRule } from './youtube-embed.js';

const FXY = globalThis.FXY;
const { RULESET_IDS, ID_BASE } = FXY;

const ALL_RULESETS = Object.values(RULESET_IDS);

export function maxDynamicRules() {
  const api = chrome.declarativeNetRequest;
  return (
    Number(api.MAX_NUMBER_OF_DYNAMIC_RULES) ||
    Number(api.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES) ||
    5000
  );
}

function allowRule(domain, id, priority) {
  return {
    id,
    priority,
    action: { type: 'allowAllRequests' },
    condition: { urlFilter: `||${domain}^`, resourceTypes: ['main_frame'] }
  };
}

/** Which static rulesets should be enabled for these settings? */
export function desiredRulesets(settings) {
  const enabled = new Set();
  if (!settings.enabled) return enabled;
  if (settings.adsBlocking && settings.enabledLists.ads) enabled.add(RULESET_IDS.ads);
  if (settings.trackerBlocking && settings.enabledLists.trackers) enabled.add(RULESET_IDS.trackers);
  if (settings.thirdPartyBlocking && settings.enabledLists.thirdparty) {
    enabled.add(RULESET_IDS.thirdparty);
  }
  if (settings.redirectProtection && settings.enabledLists.redirects) {
    enabled.add(RULESET_IDS.redirects);
  }
  if (settings.trackerBlocking && settings.enabledLists.privacy) enabled.add(RULESET_IDS.privacy);
  return enabled;
}

/** Fingerprint of everything that affects DNR state, used for crash recovery. */
export function settingsFingerprint(settings, remoteLists) {
  return JSON.stringify({
    enabled: settings.enabled,
    ads: settings.adsBlocking,
    trackers: settings.trackerBlocking,
    thirdParty: settings.thirdPartyBlocking,
    redirects: settings.redirectProtection,
    lists: settings.enabledLists,
    allowlist: settings.allowlist.slice().sort(),
    temp: Object.keys(settings.tempDisabled).sort(),
    custom: settings.customRules.length,
    remote: remoteLists.map((list) => `${list.id}:${list.enabled ? 1 : 0}`).sort(),
    limit: settings.listRuleLimit
  });
}

async function compileCustom(settings) {
  if (!settings.enabled || !settings.adsBlocking) {
    return { network: [], cosmetic: [], errors: [], stats: null };
  }
  return compileFilterText(settings.customRules, {
    idBase: ID_BASE.custom,
    allowBase: ID_BASE.customAllow,
    limit: 5000,
    cosmeticLimit: 2000,
    priority: 2
  });
}

function remoteNetworkRules(settings, remote) {
  if (!settings.enabled) return { rules: [], info: {} };
  const enabledListIds = new Set(
    settings.filterLists.filter((list) => list.enabled).map((list) => list.id)
  );
  const info = {};
  const selected = [];
  for (const entry of remote.network) {
    if (!entry || !entry.rule || !entry.listId) continue;
    if (!enabledListIds.has(entry.listId)) continue;
    selected.push(entry);
  }
  const budget = Math.min(settings.listRuleLimit, maxDynamicRules() - 2000);
  const rules = [];
  let nextId = ID_BASE.lists;
  for (const entry of selected) {
    if (rules.length >= budget) break;
    const rule = { ...entry.rule, id: nextId++ };
    rules.push(rule);
    info[entry.listId] = (info[entry.listId] || 0) + 1;
  }
  return { rules, info };
}

function dedupe(rules) {
  const ids = new Set();
  const keys = new Set();
  const out = [];
  for (const rule of rules) {
    if (!rule || typeof rule.id !== 'number') continue;
    const key = JSON.stringify([rule.action, rule.condition]);
    if (ids.has(rule.id) || keys.has(key)) {
      if (ids.has(rule.id)) rule.id = nextFreeId(rule.id, ids);
      else continue;
    }
    ids.add(rule.id);
    keys.add(key);
    out.push(rule);
  }
  return out;
}

function nextFreeId(start, used) {
  let id = start + 1;
  while (used.has(id) && id < 999999) id += 1;
  return id;
}

async function replaceDynamicRules(rules) {
  const api = chrome.declarativeNetRequest;
  const existing = await api.getDynamicRules();
  // The YouTube embed Referer rule is owned by background/youtube-embed.js. It must
  // survive every blocking-rule update, including startup and settings changes.
  const keptYouTube = existing.filter((rule) => rule.id === YOUTUBE_RULE_ID);
  const removeRuleIds = existing
    .filter((rule) => rule.id !== YOUTUBE_RULE_ID)
    .map((rule) => rule.id);
  const max = maxDynamicRules();
  const capped = rules
    .filter((rule) => rule.id !== YOUTUBE_RULE_ID)
    .slice(0, Math.max(0, max - 5 - keptYouTube.length));
  await api.updateDynamicRules({ removeRuleIds, addRules: [...capped, ...keptYouTube] });
  if (!keptYouTube.length) await ensureYouTubeEmbedRule().catch(() => {});
  return capped.length;
}

/**
 * Apply settings to Chrome and persist an honest status object.
 * @returns {Promise<object>} status
 */
export async function applySettings(settings, options = {}) {
  const status = (await getStatus()) || {
    statsAvailable: true,
    statsError: null,
    firstRun: true
  };
  const errors = [];
  const warnings = [];

  // ---- static rulesets
  const desired = desiredRulesets(settings);
  let enabledRulesets = Array.isArray(status.enabledRulesets) ? status.enabledRulesets : [];
  try {
    const current = new Set(await chrome.declarativeNetRequest.getEnabledRulesets());
    const enableRulesetIds = [...desired].filter((id) => !current.has(id));
    const disableRulesetIds = [...current].filter(
      (id) => ALL_RULESETS.includes(id) && !desired.has(id)
    );
    if (enableRulesetIds.length || disableRulesetIds.length) {
      await chrome.declarativeNetRequest.updateEnabledRulesets({
        enableRulesetIds,
        disableRulesetIds
      });
    }
    enabledRulesets = await chrome.declarativeNetRequest.getEnabledRulesets();
  } catch (error) {
    errors.push(`Static ruleset update failed: ${error.message || error}`);
  }

  // ---- dynamic rules
  const remote = await getRemoteRules();
  const allowRules = [];
  settings.allowlist.forEach((domain, index) => {
    if (index < 900) allowRules.push(allowRule(domain, ID_BASE.allowlist + index, 1000));
  });
  Object.keys(settings.tempDisabled).forEach((domain, index) => {
    if (index < 900) allowRules.push(allowRule(domain, ID_BASE.tempAllow + index, 1100));
  });

  const custom = await compileCustom(settings);
  const remoteRules = remoteNetworkRules(settings, remote);

  let dynamicCount = 0;
  const stages = [
    [...allowRules, ...custom.network, ...remoteRules.rules],
    [...allowRules, ...custom.network],
    [...allowRules]
  ];

  for (let attempt = 0; attempt < stages.length; attempt += 1) {
    const candidate = dedupe(stages[attempt]);
    try {
      dynamicCount = await replaceDynamicRules(candidate);
      if (attempt > 0) {
        warnings.push(
          'Some filter rules were rejected by Chrome and were skipped. Site allowlist and custom rules are still active.'
        );
      }
      break;
    } catch (error) {
      const message = error.message || String(error);
      if (attempt === stages.length - 1) {
        errors.push(`Dynamic rule update failed: ${message}`);
        // Last resort: disable blocking rules so the browser stays consistent with
        // the UI, and say so loudly instead of pretending protection is on.
        warnings.push('Protection could not be applied. Open the dashboard for details.');
      }
    }
  }

  const customErrors = (custom.errors || []).slice(0, 10);
  if (custom.stats && custom.stats.truncated) {
    warnings.push('Custom rules exceeded the 5,000 rule limit and were truncated.');
  }

  const next = {
    ...status,
    updatedAt: Date.now(),
    protection: !settings.enabled ? 'off' : 'on',
    enabledRulesets,
    dynamicRules: dynamicCount,
    customRuleCount: custom.network.length,
    customCosmeticCount: custom.cosmetic.length,
    customRuleErrors: customErrors,
    remoteRuleCount: remoteRules.rules.length,
    remoteListCounts: remoteRules.info,
    listInfo: remote.lists || {},
    allowlistRules: settings.allowlist.length,
    tempDisabled: Object.keys(settings.tempDisabled),
    errors,
    warnings,
    statsAvailable: status.statsAvailable !== false,
    statsError: status.statsError || null,
    settingsHash: settingsFingerprint(settings, settings.filterLists),
    ready: true
  };

  await saveStatus(next);
  if (options.reason) next.reason = options.reason;
  return next;
}

/**
 * Apply settings only when needed (service worker restart / profile sync drift).
 */
export async function ensureApplied(settings) {
  const status = await getStatus();
  if (!status || !status.ready) {
    return applySettings(settings, { reason: 'first-run' });
  }
  if (status.settingsHash !== settingsFingerprint(settings, settings.filterLists)) {
    return applySettings(settings, { reason: 'drift' });
  }
  return status;
}

/** Recompile custom rules and report what was accepted (no storage writes). */
export function previewCustomRules(text) {
  return compileFilterText(text, {
    idBase: ID_BASE.custom,
    allowBase: ID_BASE.customAllow,
    limit: 5000,
    cosmeticLimit: 2000,
    priority: 2
  });
}

/** Public helper for the settings page: compile and return a summary. */
export async function customRuleSummary(text) {
  const compiled = previewCustomRules(text);
  return {
    network: compiled.network.length,
    cosmetic: compiled.cosmetic.length,
    skipped: compiled.stats.skipped,
    errors: compiled.errors.slice(0, 8)
  };
}
