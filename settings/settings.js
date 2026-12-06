/**
 * Settings controller. Every control writes through the service worker, which
 * validates it, persists it and re-applies Declarative Net Request rules.
 */
import { sendMessage, formatNumber, timeAgo, escapeHtml } from '../utils/messaging.js';
import { validateSettingsImport, parseAllowlist } from '../utils/validator.js';

const FXY = globalThis.FXY;
if (!FXY) {
  throw new Error('FUTURE XY constants missing (utils/constants.js did not load).');
}
const MSG = FXY.MSG;
const DEFAULT_SETTINGS = FXY.DEFAULT_SETTINGS;
const MODE_ORDER = ['basic', 'balanced', 'strict'];

const TOGGLES = [
  {
    key: 'adsBlocking',
    title: 'Advertisement blocking',
    description:
      'Blocks banner, video, sponsored and auto-injected ad requests from the bundled and remote rulesets.'
  },
  {
    key: 'trackerBlocking',
    title: 'Tracker blocking',
    description:
      'Blocks analytics, advertising identifiers, tracking pixels and known fingerprinting scripts.'
  },
  {
    key: 'thirdPartyBlocking',
    title: 'Third-party request blocking',
    description:
      'Blocks third-party requests to known advertising and tracking hosts. Can break widgets hosted on those domains.'
  },
  {
    key: 'redirectProtection',
    title: 'Redirect & pop-under protection',
    description:
      'Stops top-level navigations to curated pop-under and forced-redirect networks. Tab-closing and paid redirects are covered; ordinary links are not touched.'
  },
  {
    key: 'popupBlocking',
    title: 'Pop-up blocking',
    description:
      'Blocks window.open calls and notification permission prompts that happen without a recent click. User-initiated pop-ups and payment windows are allowed.'
  },
  {
    key: 'cosmeticFiltering',
    title: 'Cosmetic filtering',
    description:
      'Hides ad containers, sponsored labels, sticky promos and leftover ad slots with CSS, including your own picked elements.'
  }
];

const BUILTIN_META = {
  ads: { key: 'ads', setting: 'adsBlocking', locked: true },
  trackers: { key: 'trackers', setting: 'trackerBlocking' },
  thirdparty: { key: 'thirdparty', setting: 'thirdPartyBlocking' },
  redirects: { key: 'redirects', setting: 'redirectProtection' },
  privacy: { key: 'privacy', setting: null }
};

const ui = {
  status: document.getElementById('engineStatus'),
  modeCards: document.getElementById('modeCards'),
  switches: document.getElementById('blockingSwitches'),
  autoUpdate: document.getElementById('autoUpdate'),
  builtinLists: document.getElementById('builtinLists'),
  remoteLists: document.getElementById('remoteLists'),
  updateLists: document.getElementById('updateLists'),
  rules: document.getElementById('customRules'),
  saveRules: document.getElementById('saveRules'),
  ruleCounter: document.getElementById('ruleCounter'),
  rulesFeedback: document.getElementById('rulesFeedback'),
  importRules: document.getElementById('importRules'),
  exportRules: document.getElementById('exportRules'),
  allowForm: document.getElementById('allowForm'),
  allowInput: document.getElementById('allowInput'),
  allowList: document.getElementById('allowList'),
  pausedList: document.getElementById('pausedList'),
  cosmeticRules: document.getElementById('cosmeticRules'),
  exportSettings: document.getElementById('exportSettings'),
  importSettings: document.getElementById('importSettings'),
  clearStats: document.getElementById('clearStats'),
  resetConfig: document.getElementById('resetConfig'),
  version: document.getElementById('versionLabel'),
  toast: document.getElementById('toast')
};

let state = null;
let rulesDirty = false;
let toastTimer = null;

function toast(message, kind = '') {
  ui.toast.textContent = message;
  ui.toast.className = `toast show ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.className = 'toast';
  }, 3400);
}

function hasExtension() {
  return Boolean(globalThis.chrome && chrome.runtime && chrome.runtime.id);
}

async function load() {
  if (!hasExtension()) return;
  try {
    state = await sendMessage(MSG.GET_STATE, { scope: 'full' });
    render();
  } catch (error) {
    toast(error.message || 'Could not load settings.', 'error');
  }
}

async function patch(patchObject, successMessage) {
  if (!hasExtension()) return;
  try {
    await sendMessage(MSG.SET_SETTINGS, { patch: patchObject });
    await load();
    if (successMessage) toast(successMessage, 'ok');
  } catch (error) {
    toast(error.message || 'Could not save that setting.', 'error');
  }
}

// ------------------------------------------------------------------ render ----

function switchButton(checked, label, onChange) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'switch';
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-checked', checked ? 'true' : 'false');
  button.setAttribute('aria-label', label);
  button.appendChild(document.createElement('span'));
  button.addEventListener('click', () => {
    const next = button.getAttribute('aria-checked') !== 'true';
    button.setAttribute('aria-checked', next ? 'true' : 'false');
    onChange(next);
  });
  return button;
}

function renderStatus() {
  const { settings, status } = state;
  ui.status.textContent = settings.enabled
    ? `Active · ${formatNumber(status.enabledRulesets?.length || 0)} rulesets`
    : 'Protection off';
  ui.status.className = `pill ${settings.enabled ? 'ok' : 'off'}`;
}

function renderModes() {
  ui.modeCards.textContent = '';
  for (const mode of MODE_ORDER) {
    const preset = FXY.PROTECTION_MODES[mode];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mode-card';
    button.setAttribute('aria-pressed', state.settings.protectionMode === mode ? 'true' : 'false');
    button.innerHTML = `<strong><span class="dot"></span>${escapeHtml(preset.label)}</strong><span>${escapeHtml(
      preset.summary
    )}</span>`;
    button.addEventListener('click', () => {
      patch({ protectionMode: mode }, `${preset.label} protection applied`);
    });
    ui.modeCards.appendChild(button);
  }
}

function renderSwitches() {
  ui.switches.textContent = '';
  for (const toggle of TOGGLES) {
    const row = document.createElement('div');
    row.className = 'switch-row';
    const copy = document.createElement('div');
    copy.innerHTML = `<h3>${escapeHtml(toggle.title)}</h3><p>${escapeHtml(toggle.description)}</p>`;
    row.appendChild(copy);
    row.appendChild(
      switchButton(Boolean(state.settings[toggle.key]), toggle.title, (value) => {
        patch({ [toggle.key]: value });
      })
    );
    ui.switches.appendChild(row);
  }
}

function renderBuiltinLists() {
  ui.builtinLists.textContent = '';
  for (const list of FXY.FILTER_LISTS) {
    const meta = BUILTIN_META[list.id] || {};
    const row = document.createElement('div');
    row.className = 'list-row';

    const info = document.createElement('div');
    info.className = 'info';
    info.innerHTML = `<div class="title">${escapeHtml(list.name)}<span class="tag">bundled</span></div>
      <div class="meta">${escapeHtml(list.description)} · ${formatNumber(list.rules)} rules${
        meta.locked ? ' · follows Advertisement blocking' : ''
      }</div>`;
    row.appendChild(info);

    const enabled = Boolean(state.settings.enabledLists[list.id]);
    if (meta.locked) {
      const button = switchButton(true, list.name, () => {});
      button.disabled = true;
      button.style.opacity = '0.45';
      button.title = 'Controlled by the Advertisement blocking switch';
      row.appendChild(button);
    } else {
      row.appendChild(
        switchButton(enabled, list.name, (value) => {
          const enabledLists = { ...state.settings.enabledLists, [list.id]: value };
          patch({ enabledLists });
        })
      );
    }
    ui.builtinLists.appendChild(row);
  }
}

function renderRemoteLists() {
  const { settings, listInfo } = state;
  ui.remoteLists.textContent = '';

  for (const list of settings.filterLists) {
    const info = (listInfo && listInfo[list.id]) || null;
    const row = document.createElement('div');
    row.className = 'list-row';

    const body = document.createElement('div');
    body.className = 'info';
    const meta = info
      ? info.error
        ? `<div class="meta error">${escapeHtml(info.error)}${
            info.rules ? ` · ${formatNumber(info.rules)} cached rules still active` : ''
          }</div>`
        : `<div class="meta">${formatNumber(info.rules || 0)} rules · ${formatNumber(
            info.cosmetic || 0
          )} cosmetic · updated ${escapeHtml(timeAgo(info.updatedAt))}</div>`
      : '<div class="meta">Not downloaded yet — press “Update now”.</div>';

    body.innerHTML = `<div class="title">${escapeHtml(list.name)}<span class="tag">remote</span></div>
      <div class="meta">${escapeHtml(list.url)}</div>${meta}
      <input type="url" value="${escapeHtml(list.url)}" spellcheck="false" aria-label="${escapeHtml(
        list.name
      )} URL" />`;
    row.appendChild(body);

    const urlInput = body.querySelector('input');
    urlInput.addEventListener('change', () => {
      const url = urlInput.value.trim();
      if (!/^https:\/\/\S+$/i.test(url)) {
        toast('Filter list URLs must use HTTPS.', 'error');
        urlInput.value = list.url;
        return;
      }
      const filterLists = settings.filterLists.map((item) =>
        item.id === list.id ? { ...item, url } : item
      );
      patch({ filterLists }, `${list.name} URL saved`);
    });

    row.appendChild(
      switchButton(list.enabled, list.name, (value) => {
        const filterLists = settings.filterLists.map((item) =>
          item.id === list.id ? { ...item, enabled: value } : item
        );
        patch({ filterLists });
      })
    );
    ui.remoteLists.appendChild(row);
  }
}

function renderAllowlist() {
  const allowlist = state.settings.allowlist;
  ui.allowList.textContent = '';
  if (!allowlist.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No websites allowlisted.';
    ui.allowList.appendChild(empty);
    return;
  }
  for (const domain of allowlist) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = domain;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${domain} from the allowlist`);
    remove.addEventListener('click', () => {
      const next = state.settings.allowlist.filter((entry) => entry !== domain);
      patch({ allowlist: next }, `${domain} removed from allowlist`);
    });
    item.append(label, remove);
    ui.allowList.appendChild(item);
  }
}

function renderPaused() {
  const entries = Object.entries(state.settings.tempDisabled || {}).filter(
    ([, until]) => until > Date.now()
  );
  ui.pausedList.textContent = '';
  if (!entries.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No paused websites.';
    ui.pausedList.appendChild(empty);
    return;
  }
  for (const [domain, until] of entries.sort((a, b) => a[1] - b[1])) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = domain;
    const untilLabel = document.createElement('span');
    untilLabel.className = 'until';
    untilLabel.textContent = `until ${new Date(until).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit'
    })}`;
    const resume = document.createElement('button');
    resume.type = 'button';
    resume.textContent = '×';
    resume.setAttribute('aria-label', `Resume protection on ${domain}`);
    resume.addEventListener('click', async () => {
      try {
        await sendMessage(MSG.SITE_ACTION, { action: 'resume', domain });
        await load();
        toast(`Protection resumed on ${domain}`, 'ok');
      } catch (error) {
        toast(error.message || 'Could not resume protection.', 'error');
      }
    });
    item.append(label, untilLabel, resume);
    ui.pausedList.appendChild(item);
  }
}

function renderCosmeticRules() {
  const rules = Array.isArray(state.cosmeticRules) ? state.cosmeticRules : [];
  ui.cosmeticRules.textContent = '';
  if (!rules.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent =
      'No element rules yet. Right-click an ad on a page and choose “Block this element”.';
    ui.cosmeticRules.appendChild(empty);
    return;
  }
  for (const rule of rules.slice(0, 300)) {
    const item = document.createElement('li');
    const domain = document.createElement('span');
    domain.className = 'domain';
    domain.textContent = rule.domain;
    const code = document.createElement('code');
    code.textContent = rule.selector;
    code.title = rule.selector;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'icon-btn';
    remove.textContent = '×';
    remove.setAttribute('aria-label', 'Remove this element rule');
    remove.addEventListener('click', async () => {
      try {
        await sendMessage(MSG.DELETE_COSMETIC, {
          domain: rule.domain,
          selector: rule.selector
        });
        await load();
        toast('Element rule removed', 'ok');
      } catch (error) {
        toast(error.message || 'Could not remove the rule.', 'error');
      }
    });
    item.append(domain, code, remove);
    ui.cosmeticRules.appendChild(item);
  }
}

function renderRules() {
  if (!rulesDirty) {
    ui.rules.value = state.settings.customRules || '';
    updateCounter();
  }
}

function updateCounter() {
  const lines = ui.rules.value.split(/\r?\n/).filter((line) => line.trim()).length;
  ui.ruleCounter.textContent = `${formatNumber(lines)} line${lines === 1 ? '' : 's'}`;
}

function renderFeedback(summary) {
  const parts = [
    `${formatNumber(summary.network)} network rule(s) compiled`,
    `${formatNumber(summary.cosmetic)} cosmetic rule(s)`
  ];
  if (summary.skipped) parts.push(`${formatNumber(summary.skipped)} line(s) skipped`);
  const errors = Array.isArray(summary.errors) ? summary.errors : [];
  const kind = errors.length ? 'error' : 'ok';
  ui.rulesFeedback.className = `feedback ${kind}`;
  ui.rulesFeedback.innerHTML = `${escapeHtml(parts.join(' · '))}${
    errors.length
      ? `<ul>${errors
          .slice(0, 6)
          .map(
            (error) =>
              `<li>Line ${escapeHtml(String(error.line))}: ${escapeHtml(error.reason)}${
                error.text ? ` — <code>${escapeHtml(error.text)}</code>` : ''
              }</li>`
          )
          .join('')}</ul>`
      : ''
  }`;
  ui.rulesFeedback.classList.remove('hidden');
}

function render() {
  renderStatus();
  renderModes();
  renderSwitches();
  renderBuiltinLists();
  renderRemoteLists();
  renderAllowlist();
  renderPaused();
  renderCosmeticRules();
  renderRules();
  ui.autoUpdate.checked = Boolean(state.settings.autoUpdateLists);
  if (hasExtension()) ui.version.textContent = chrome.runtime.getManifest().version;
}

// ---------------------------------------------------------------- handlers ----

ui.rules.addEventListener('input', () => {
  rulesDirty = true;
  updateCounter();
});

ui.saveRules.addEventListener('click', async () => {
  if (!hasExtension()) return;
  ui.saveRules.disabled = true;
  try {
    const summary = await sendMessage(MSG.SAVE_CUSTOM_RULES, { text: ui.rules.value });
    renderFeedback(summary);
    rulesDirty = false;
    await load();
    toast('Custom rules saved', summary.errors.length ? 'error' : 'ok');
  } catch (error) {
    toast(error.message || 'Could not save custom rules.', 'error');
  } finally {
    ui.saveRules.disabled = false;
  }
});

ui.importRules.addEventListener('change', async () => {
  const file = ui.importRules.files && ui.importRules.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const existing = ui.rules.value.trim();
    ui.rules.value = existing ? `${existing}\n${text}` : text;
    rulesDirty = true;
    updateCounter();
    toast(`Imported ${file.name} — review and save`, 'ok');
  } catch (error) {
    toast('Could not read that file.', 'error');
  } finally {
    ui.importRules.value = '';
  }
});

ui.exportRules.addEventListener('click', () => {
  const blob = new Blob([ui.rules.value], { type: 'text/plain' });
  downloadBlob(blob, 'future-xy-custom-rules.txt');
});

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

ui.allowForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const { domains, invalid } = parseAllowlist(ui.allowInput.value);
  if (!domains.length) {
    toast(
      invalid.length ? `“${invalid[0]}” is not a valid domain.` : 'Enter a domain such as example.com.',
      'error'
    );
    return;
  }
  const merged = Array.from(new Set([...state.settings.allowlist, ...domains]));
  ui.allowInput.value = '';
  patch({ allowlist: merged }, `${domains[0]} allowlisted`);
});

ui.autoUpdate.addEventListener('change', () => {
  patch({ autoUpdateLists: ui.autoUpdate.checked });
});

ui.updateLists.addEventListener('click', async () => {
  if (!hasExtension()) return;
  ui.updateLists.disabled = true;
  const original = ui.updateLists.textContent;
  ui.updateLists.textContent = 'Updating…';
  try {
    const summary = await sendMessage(MSG.UPDATE_LISTS, {}, { timeout: 120_000 });
    const bits = [`${summary.updated} list(s) updated`];
    if (summary.rules) bits.push(`${formatNumber(summary.rules)} rules`);
    if (summary.failed) bits.push(`${summary.failed} failed`);
    toast(bits.join(' · '), summary.failed ? 'error' : 'ok');
    if (summary.errors && summary.errors.length) {
      toast(summary.errors[0], 'error');
    }
    await load();
  } catch (error) {
    toast(error.message || 'Filter update failed.', 'error');
  } finally {
    ui.updateLists.disabled = false;
    ui.updateLists.textContent = original;
  }
});

ui.exportSettings.addEventListener('click', () => {
  const payload = {
    extension: 'future-xy-adblocker',
    version: hasExtension() ? chrome.runtime.getManifest().version : '1.0.0',
    exportedAt: new Date().toISOString(),
    settings: state.settings
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  downloadBlob(blob, 'future-xy-settings.json');
});

ui.importSettings.addEventListener('change', async () => {
  const file = ui.importSettings.files && ui.importSettings.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      toast('That file is not valid JSON.', 'error');
      return;
    }
    const validation = validateSettingsImport(parsed);
    if (!validation.ok) {
      toast(validation.error, 'error');
      return;
    }
    const source = validation.settings;
    const allowed = [
      'enabled',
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
      'statsDays'
    ];
    const patchObject = {};
    for (const key of allowed) {
      if (key in source) patchObject[key] = source[key];
    }
    await patch(patchObject, 'Settings imported');
    rulesDirty = false;
  } catch (error) {
    toast('Could not import that file.', 'error');
  } finally {
    ui.importSettings.value = '';
  }
});

ui.clearStats.addEventListener('click', async () => {
  if (!hasExtension()) return;
  if (!window.confirm('Delete all locally stored statistics? Settings and rules are kept.')) return;
  try {
    await sendMessage(MSG.CLEAR_STATS, { scope: 'all' });
    toast('Statistics cleared', 'ok');
    await load();
  } catch (error) {
    toast(error.message || 'Could not clear statistics.', 'error');
  }
});

ui.resetConfig.addEventListener('click', async () => {
  if (!hasExtension()) return;
  if (!window.confirm('Reset every setting, allowlist entry and custom rule to the defaults?')) return;
  const defaults = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  try {
    await sendMessage(MSG.SET_SETTINGS, {
      patch: {
        ...defaults,
        tempDisabled: {},
        allowlist: [],
        customRules: ''
      }
    });
    rulesDirty = false;
    await load();
    toast('Configuration reset to defaults', 'ok');
  } catch (error) {
    toast(error.message || 'Could not reset the configuration.', 'error');
  }
});

if (hasExtension()) {
  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === MSG.STATE_CHANGED) load();
    return false;
  });
  load();
} else {
  ui.status.textContent = 'Extension context unavailable';
}
