/**
 * Popup controller: reads real state from the service worker and writes every
 * toggle straight back to the extension's settings. Statistics shown here are
 * recorded blocking events only; nothing is estimated or fabricated.
 */
import { sendMessage, sendRequest, formatNumber, timeAgo, escapeHtml } from '../utils/messaging.js';
import {
  getStore,
  updateLink,
  deleteLink,
  markVisited,
  normalizeUrl,
  sanitizeText,
  sanitizeFavicon,
  MAX_TITLE,
  MAX_NOTES,
  MAX_TAGS
} from '../utils/link-store.js';
import {
  createPasteDownloader,
  createDownloadJobsPanel,
  createScanResultsPanel,
  formatBytes
} from '../utils/media-client.js';
import { createRecordingControls, createRecordingsList } from '../utils/recorder-client.js';
import { initPopupPlayer } from '../player/popup-player.js';

const FXY = globalThis.FXY;
if (!FXY) {
  document.body.textContent =
    'FUTURE XY AdBlocker could not load its constants script. Reload the extension on chrome://extensions.';
  throw new Error('FUTURE XY constants missing (utils/constants.js did not load).');
}

const MSG = FXY.MSG;
const NAV = FXY.NAV;

const ui = {
  masterToggle: document.getElementById('masterToggle'),
  masterTitle: document.getElementById('masterTitle'),
  masterHint: document.getElementById('masterHint'),
  masterCard: document.getElementById('masterCard'),
  siteDomain: document.getElementById('siteDomain'),
  siteNote: document.getElementById('siteNote'),
  sitePill: document.getElementById('sitePill'),
  siteToggle: document.getElementById('siteToggle'),
  tempToggle: document.getElementById('tempToggle'),
  blockElement: document.getElementById('blockElement'),
  statsSection: document.getElementById('statsSection'),
  statsError: document.getElementById('statsError'),
  siteBlocked: document.getElementById('siteBlocked'),
  totalAll: document.getElementById('totalAll'),
  totalAds: document.getElementById('totalAds'),
  totalTrackers: document.getElementById('totalTrackers'),
  totalPopups: document.getElementById('totalPopups'),
  todayBlocked: document.getElementById('todayBlocked'),
  todaySummary: document.getElementById('todaySummary'),
  weekSummary: document.getElementById('weekSummary'),
  lastUpdated: document.getElementById('lastUpdated'),
  modeLabel: document.getElementById('modeLabel'),
  statusNote: document.getElementById('statusNote'),
  refresh: document.getElementById('refreshFilters'),
  dashboard: document.getElementById('openDashboard'),
  settings: document.getElementById('openSettings'),
  videoScan: document.getElementById('videoScan'),
  videoScanAgain: document.getElementById('videoScanAgain'),
  videoClear: document.getElementById('videoClear'),
  videoCount: document.getElementById('videoCount'),
  videoDownloadAll: document.getElementById('videoDownloadAll'),
  videoStatus: document.getElementById('videoStatus'),
  videoResults: document.getElementById('videoResults'),
  openVideo: document.getElementById('openVideo'),
  pasteUrl: document.getElementById('pasteUrl'),
  pasteBtn: document.getElementById('pasteBtn'),
  detectBtn: document.getElementById('detectBtn'),
  clearLinkBtn: document.getElementById('clearLinkBtn'),
  pasteNotice: document.getElementById('pasteNotice'),
  pasteInfo: document.getElementById('pasteInfo'),
  engineBar: document.getElementById('engineBar'),
  engineDetails: document.getElementById('engineDetails'),
  engineCheck: document.getElementById('engineCheck'),
  qualityField: document.getElementById('qualityField'),
  qualitySelect: document.getElementById('qualitySelect'),
  qualityHint: document.getElementById('qualityHint'),
  downloadBtn: document.getElementById('downloadBtn'),
  downloadStatus: document.getElementById('downloadStatus'),
  downloadBar: document.getElementById('downloadBar'),
  downloadPct: document.getElementById('downloadPct'),
  cancelDownload: document.getElementById('cancelDownload'),
  openRecorder: document.getElementById('openRecorder'),
  recDot: document.getElementById('recDot'),
  recState: document.getElementById('recState'),
  recTimer: document.getElementById('recTimer'),
  recMode: document.getElementById('recMode'),
  recMic: document.getElementById('recMic'),
  recAudio: document.getElementById('recAudio'),
  recStart: document.getElementById('recStart'),
  recPause: document.getElementById('recPause'),
  recResume: document.getElementById('recResume'),
  recStop: document.getElementById('recStop'),
  recStatus: document.getElementById('recStatus'),
  recSaved: document.getElementById('recSaved'),
  recFile: document.getElementById('recFile'),
  recOpenFile: document.getElementById('recOpenFile'),
  recShowFolder: document.getElementById('recShowFolder'),
  recList: document.getElementById('recList'),
  recCount: document.getElementById('recCount'),
  recListNote: document.getElementById('recListNote'),
  savePageBtn: document.getElementById('savePageBtn'),
  linkNotes: document.getElementById('linkNotes'),
  linkStatus: document.getElementById('linkStatus'),
  linkCount: document.getElementById('linkCount'),
  linkRecent: document.getElementById('linkRecent'),
  openLinks: document.getElementById('openLinks'),
  popupModal: document.getElementById('popupModal'),
  popupModalTitle: document.getElementById('popupModalTitle'),
  popupModalBody: document.getElementById('popupModalBody'),
  popupModalFoot: document.getElementById('popupModalFoot'),
  popupModalClose: document.getElementById('popupModalClose'),
  shotFull: document.getElementById('shotFull'),
  shotVisible: document.getElementById('shotVisible'),
  shotArea: document.getElementById('shotArea'),
  shotElement: document.getElementById('shotElement'),
  shotFormat: document.getElementById('shotFormat'),
  shotQuality: document.getElementById('shotQuality'),
  shotQualityValue: document.getElementById('shotQualityValue'),
  shotProgressWrap: document.getElementById('shotProgressWrap'),
  shotBarTrack: document.getElementById('shotBarTrack'),
  shotBar: document.getElementById('shotBar'),
  shotPct: document.getElementById('shotPct'),
  shotStep: document.getElementById('shotStep'),
  shotStatus: document.getElementById('shotStatus'),
  shotCancel: document.getElementById('shotCancel'),
  shotPreviewWrap: document.getElementById('shotPreviewWrap'),
  shotPreview: document.getElementById('shotPreview'),
  shotMeta: document.getElementById('shotMeta'),
  shotDownload: document.getElementById('shotDownload'),
  shotCopy: document.getElementById('shotCopy'),
  shotHint: document.getElementById('shotHint'),
  popArt: document.getElementById('popArt'),
  popTitle: document.getElementById('popTitle'),
  popSub: document.getElementById('popSub'),
  popPill: document.getElementById('popPill'),
  popElapsed: document.getElementById('popElapsed'),
  popSeek: document.getElementById('popSeek'),
  popDuration: document.getElementById('popDuration'),
  popPlay: document.getElementById('popPlay'),
  popPrev: document.getElementById('popPrev'),
  popNext: document.getElementById('popNext'),
  popMute: document.getElementById('popMute'),
  popShuffle: document.getElementById('popShuffle'),
  popRepeat: document.getElementById('popRepeat'),
  popRate: document.getElementById('popRate'),
  popVolume: document.getElementById('popVolume'),
  popVolumeValue: document.getElementById('popVolumeValue'),
  popStatus: document.getElementById('popStatus'),
  popQueue: document.getElementById('popQueue'),
  popQueueCount: document.getElementById('popQueueCount'),
  popSourceUrl: document.getElementById('popSourceUrl'),
  popAddUrl: document.getElementById('popAddUrl'),
  popChooseFile: document.getElementById('popChooseFile'),
  popFile: document.getElementById('popFile'),
  popAddNote: document.getElementById('popAddNote'),
  popVideoUrl: document.getElementById('popVideoUrl'),
  popVideoOpen: document.getElementById('popVideoOpen'),
  popVideoPlain: document.getElementById('popVideoPlain'),
  popVideoNote: document.getElementById('popVideoNote'),
  toast: document.getElementById('toast')
};

const VIEWS = ['blocker', 'video', 'recorder', 'links', 'screenshot', 'player'];
const navButtons = Array.from(document.querySelectorAll('.nav-btn'));

/**
 * Feature ids saved in chrome.storage.local. Only the panes this popup can actually
 * reopen are stored, so a stale id can never leave the popup blank.
 */
const FEATURE_BY_VIEW = {
  blocker: 'adblocker',
  video: 'video-downloader',
  recorder: 'screen-recorder',
  links: 'link-saver',
  screenshot: 'screenshot',
  player: 'media-player'
};
const VIEW_BY_FEATURE = Object.fromEntries(
  Object.entries(FEATURE_BY_VIEW).map(([view, feature]) => [feature, view])
);

const DEFAULT_SECTIONS = { video: 'paste', recorder: 'recorder', player: 'music' };
const SUBVIEWS = {
  video: { panels: { paste: 'video-panel-paste', downloads: 'video-panel-downloads' } },
  recorder: { panels: { recorder: 'recorder-panel-recorder', recordings: 'recorder-panel-recordings' } },
  player: {
    panels: {
      music: 'player-panel-music',
      video: 'player-panel-video',
      settings: 'player-panel-settings',
      downloads: 'player-panel-downloads'
    }
  }
};

/** Last selected sub-section per feature; restored independently of the feature. */
let sections = { ...DEFAULT_SECTIONS };

let popupMedia = null;

const state = {
  host: '',
  tabId: null,
  title: '',
  data: null,
  view: 'blocker',
  busy: false,
  loading: false,
  loadedViews: new Set(['blocker']),
  existingLink: null,
  savingLink: false,
  busyLinks: new Set(),
  hasExtension: Boolean(globalThis.chrome && chrome.runtime && chrome.runtime.id)
};

let toastTimer = null;
let refreshTimer = null;

function toast(message, kind = '') {
  ui.toast.textContent = message;
  ui.toast.className = `toast show ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.className = 'toast';
  }, 3400);
}

function openPopupModal({ title, body, footer }) {
  ui.popupModalTitle.textContent = title;
  ui.popupModalBody.textContent = '';
  ui.popupModalFoot.textContent = '';
  for (const node of [].concat(body || [])) ui.popupModalBody.append(node);
  for (const node of [].concat(footer || [])) ui.popupModalFoot.append(node);
  ui.popupModal.classList.remove('hidden');
  const firstInput = ui.popupModalBody.querySelector('input, select, textarea');
  if (firstInput) firstInput.focus();
}

function closePopupModal() {
  if (!ui.popupModal) return;
  ui.popupModal.classList.add('hidden');
  ui.popupModalBody.textContent = '';
  ui.popupModalFoot.textContent = '';
}

function sum(entry) {
  if (!entry) return 0;
  return ['ads', 'trackers', 'popups', 'redirects', 'cosmetic'].reduce((total, key) => {
    const value = Number(entry[key]);
    return total + (Number.isFinite(value) ? value : 0);
  }, 0);
}

async function activeTab() {
  if (!state.hasExtension) return null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  } catch (error) {
    return null;
  }
}

function hostFromUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname;
  } catch (error) {
    return '';
  }
}

function formatUpdated(timestamp) {
  if (!timestamp) return 'No data yet';
  return `Updated ${timeAgo(timestamp)}`;
}

// ------------------------------------------------------------------- views ----

/**
 * Save the current feature and its sub-section. Only real clicks call this, never a
 * restore or a hover, so the stored preference always reflects a deliberate choice.
 */
async function saveNavigation(view) {
  if (!state.hasExtension) return;
  const feature = FEATURE_BY_VIEW[view];
  if (!feature) return;
  try {
    await chrome.storage.local.set({
      [NAV.FEATURE_KEY]: feature,
      [NAV.SECTION_KEY]: sections
    });
  } catch (error) {
    /* navigation memory is best effort and never blocks the UI */
  }
}

function applySection(view, section, { persist = true } = {}) {
  const config = SUBVIEWS[view];
  if (!config) return;
  const wanted = Object.keys(config.panels).includes(section)
    ? section
    : DEFAULT_SECTIONS[view];
  sections = { ...sections, [view]: wanted };

  for (const [name, id] of Object.entries(config.panels)) {
    const panel = document.getElementById(id);
    if (panel) panel.classList.toggle('active', name === wanted);
  }
  for (const button of document.querySelectorAll(`#view-${view} .subtab`)) {
    const active = button.dataset.subtab === wanted;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  }

  if (view === 'player' && popupMedia) popupMedia.onSection(wanted);
  if (view === 'video' && wanted === 'downloads') jobsPanel.refresh();
  if (view === 'recorder') {
    recorderControls.refresh();
    if (wanted === 'recordings') recordingsList.refresh();
  }
  if (persist) saveNavigation(view);
}

function setView(view, options = {}) {
  if (!VIEWS.includes(view)) return;
  const { persist = true, section } = options;
  state.view = view;
  for (const button of navButtons) {
    const active = button.dataset.view === view;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  for (const name of VIEWS) {
    const panel = document.getElementById(`view-${name}`);
    if (panel) panel.classList.toggle('active', name === view);
  }

  if (SUBTABS_HAS(view)) applySection(view, section === undefined ? sections[view] : section, { persist: false });

  // The scan results panel keeps its own results; switching views never re-scans.
  if (view === 'links' && !state.loadedViews.has('links')) loadLinks();
  if (view === 'screenshot') loadShotState();
  if (popupMedia) popupMedia.handleViewChange(view);
  if (view === 'blocker') loadState();
  if (view === 'recorder') {
    recorderControls.refresh();
    if (sections.recorder === 'recordings') recordingsList.refresh();
  }
  if (persist) saveNavigation(view);
}

function SUBTABS_HAS(view) {
  return Boolean(SUBVIEWS[view]);
}

/**
 * Reopen the feature (and sub-section) the user last chose. The stored id is
 * validated against this build, so an unknown or removed feature falls back to the
 * default dashboard instead of leaving the popup empty.
 */
async function restoreNavigation() {
  let view = 'blocker';
  let storedSections = {};

  if (state.hasExtension) {
    try {
      const stored = await chrome.storage.local.get([NAV.FEATURE_KEY, NAV.SECTION_KEY]);
      const saved = VIEW_BY_FEATURE[stored[NAV.FEATURE_KEY]];
      if (saved && VIEWS.includes(saved) && document.getElementById(`view-${saved}`)) {
        view = saved;
      }
      const storedValue = stored[NAV.SECTION_KEY];
      if (storedValue && typeof storedValue === 'object') storedSections = storedValue;
    } catch (error) {
      /* fall back to the default dashboard */
    }
  }

  sections = { ...DEFAULT_SECTIONS };
  for (const [name, value] of Object.entries(storedSections)) {
    const config = SUBVIEWS[name];
    if (config && Object.keys(config.panels).includes(value)) sections[name] = value;
  }

  setView(view, { persist: false });
}

for (const button of navButtons) {
  button.addEventListener('click', () => setView(button.dataset.view));
}

for (const button of document.querySelectorAll('.subtab')) {
  button.addEventListener('click', () => {
    const panel = button.closest('.view');
    if (!panel || !panel.id.startsWith('view-')) return;
    applySection(panel.id.slice('view-'.length), button.dataset.subtab);
  });
}

// ------------------------------------------------------------------ render ----

function renderStatusNote(data) {
  const messages = [];
  let error = false;
  const status = data.status || {};
  if (data.availability && data.availability.ok === false) {
    messages.push(
      'Chrome did not expose request counters, so request totals cannot update. Pop-up and element counts are still recorded.'
    );
    error = true;
  }
  if (Array.isArray(status.errors) && status.errors.length) {
    messages.push(status.errors[0]);
    error = true;
  }
  if (Array.isArray(status.warnings) && status.warnings.length) {
    messages.push(status.warnings[0]);
  }
  const listErrors = Array.isArray(status.listErrors) ? status.listErrors : [];
  if (listErrors.length) messages.push(listErrors[0]);

  if (!messages.length) {
    ui.statusNote.classList.add('hidden');
    ui.statusNote.textContent = '';
    return;
  }
  ui.statusNote.textContent = messages.join(' ');
  ui.statusNote.classList.toggle('error', error);
  ui.statusNote.classList.remove('hidden');
}

function renderStats(data) {
  const stats = data.stats || {};
  const total = stats.total || {};
  const siteTotal = Number(stats.siteTotal) || sum(stats.site);
  const totalBlocked = Number(stats.totalBlocked) || sum(total);

  ui.siteBlocked.textContent = formatNumber(siteTotal);
  ui.totalAll.textContent = formatNumber(totalBlocked);
  ui.totalAds.textContent = formatNumber(total.ads);
  ui.totalTrackers.textContent = formatNumber(total.trackers);
  ui.totalPopups.textContent = formatNumber(total.popups);
  ui.todayBlocked.textContent = formatNumber(stats.todayBlocked);
  ui.lastUpdated.textContent = formatUpdated(stats.lastUpdated);

  const week = Number(stats.weekBlocked) || 0;
  ui.weekSummary.textContent = `This week: ${formatNumber(week)} blocked`;

  const today = stats.todayBlocked || 0;
  ui.todaySummary.textContent = today
    ? `${formatNumber(today)} blocked today`
    : totalBlocked
      ? 'Nothing blocked yet today.'
      : 'No blocking recorded yet — browse a normal website.';

  ui.statsSection.classList.remove('loading');
  ui.statsSection.setAttribute('aria-busy', 'false');
}

function render() {
  const data = state.data;
  if (!data) return;
  const { settings, site } = data;
  const enabled = settings.enabled;

  ui.masterToggle.setAttribute('aria-checked', enabled ? 'true' : 'false');
  ui.masterToggle.disabled = false;
  ui.masterCard.classList.toggle('off', !enabled);
  ui.masterTitle.textContent = enabled ? 'Protection on' : 'Protection off';
  ui.masterHint.textContent = enabled
    ? `Blocking ${
        [
          settings.adsBlocking ? 'ads' : null,
          settings.trackerBlocking ? 'trackers' : null,
          settings.popupBlocking ? 'pop-ups' : null
        ]
          .filter(Boolean)
          .join(', ') || 'nothing — all categories are switched off'
      }`
    : 'No filtering is applied and no requests are blocked.';

  ui.modeLabel.textContent = settings.protectionMode;
  ui.siteDomain.textContent = state.host || 'This browser page';
  ui.siteDomain.title = state.host || '';

  const restricted = !state.host;
  ui.siteToggle.disabled = restricted;
  ui.tempToggle.disabled = restricted;
  ui.blockElement.disabled = restricted;
  ui.savePageBtn.disabled = restricted;
  ui.savePageBtn.title = restricted ? 'Only http and https pages can be saved.' : '';

  let pill = { label: 'Protected', tone: 'ok' };
  let note = '';
  if (!enabled) pill = { label: 'Disabled', tone: 'off' };
  else if (restricted) pill = { label: 'Not a website', tone: 'idle' };
  else if (site.allowlisted) {
    pill = { label: 'Whitelisted', tone: 'warn' };
    note = 'This website is on your allowlist: nothing is blocked here.';
  } else if (site.paused) {
    pill = { label: 'Paused', tone: 'warn' };
    const until = new Date(site.pausedUntil);
    note = `Protection resumes at ${until.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit'
    })}.`;
  }
  ui.sitePill.textContent = pill.label;
  ui.sitePill.className = `pill ${pill.tone}`;
  ui.siteNote.textContent = note;

  ui.siteToggle.textContent = site.allowlisted ? 'Remove from allowlist' : 'Whitelist site';
  ui.tempToggle.textContent = site.paused ? 'Resume protection' : 'Pause 30 min';

  renderStats(data);
  renderStatusNote(data);
}

async function loadState() {
  if (state.loading) return;
  if (!state.hasExtension) {
    ui.siteDomain.textContent = 'Extension context unavailable';
    ui.masterHint.textContent = 'Open this popup from the installed extension.';
    ui.statsSection.classList.remove('loading');
    return;
  }

  state.loading = true;
  ui.statsSection.classList.toggle('loading', !state.data);
  ui.statsError.classList.add('hidden');

  try {
    const tab = await activeTab();
    state.tabId = tab && typeof tab.id === 'number' ? tab.id : null;
    state.host = tab ? hostFromUrl(tab.url) : '';
    state.title = tab && tab.title ? tab.title : '';
    state.data = await sendMessage(MSG.GET_STATE, { scope: 'popup', host: state.host });
    render();
    if (state.view === 'links') loadLinks();
  } catch (error) {
    ui.statsSection.classList.remove('loading');
    ui.statsSection.setAttribute('aria-busy', 'false');
    ui.statsError.textContent = `Statistics could not be loaded: ${error.message || 'unknown error'}.`;
    ui.statsError.classList.remove('hidden');
    ui.lastUpdated.textContent = 'Unavailable';
    toast(error.message || 'Could not load extension state.', 'error');
  } finally {
    state.loading = false;
  }
}

// ------------------------------------------------------------------- video ----

/**
 * Scan the active tab on demand. Nothing is scanned in the background: this runs only
 * when the user asks, and the panel renders exactly what the page returned.
 */
async function scanTargetTab() {
  if (!state.hasExtension) {
    return { success: false, error: 'Open this popup from the installed extension.' };
  }
  const tab = await activeTab();
  const tabId = tab && typeof tab.id === 'number' ? tab.id : state.tabId;
  if (typeof tabId !== 'number') {
    return { success: false, error: 'Open a normal website to scan it for media.' };
  }
  if (!hostFromUrl(tab && tab.url)) {
    return {
      success: false,
      error: 'Chrome pages and the New Tab page cannot be scanned. Open a normal website.'
    };
  }
  return sendRequest(MSG.VIDEO_SCAN, { tabId }, { timeout: 55_000 });
}

// One scan panel for the popup: cards, per-video progress, copy link and download all.
const scanPanel = createScanResultsPanel({
  list: ui.videoResults,
  status: ui.videoStatus,
  count: ui.videoCount,
  scanBtn: ui.videoScan,
  scanAgainBtn: ui.videoScanAgain,
  clearBtn: ui.videoClear,
  downloadAllBtn: ui.videoDownloadAll,
  onScan: () => scanTargetTab(),
  onToast: (message, kind) => toast(message, kind)
});

// ------------------------------------------------------------------- links ----

function openSavedLink(link) {
  const url = normalizeUrl(link && link.url);
  if (!url) {
    toast('This saved link has an invalid URL.', 'error');
    return;
  }
  try {
    chrome.tabs.create({ url, active: true });
  } catch (error) {
    window.open(url, '_blank', 'noopener');
  }
  markVisited(link.id)
    .then(() => loadLinks())
    .catch(() => {});
}

async function fetchPageMeta(url) {
  try {
    const response = await fetch(url, { credentials: 'omit', redirect: 'follow' });
    if (!response || !response.ok) return null;
    const html = await response.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const title = (doc.querySelector('title')?.textContent || '').trim();
    const description = (doc.querySelector('meta[name="description"]')?.getAttribute('content') || '').trim();
    let favicon = '';
    const icon = doc.querySelector('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]');
    if (icon && icon.getAttribute('href')) {
      try {
        favicon = new URL(icon.getAttribute('href'), url).href;
      } catch (error) {
        favicon = '';
      }
    }
    return { title, description: description.slice(0, 500), favicon };
  } catch (error) {
    return null;
  }
}

function openEditLink(link) {
  (async () => {
    const store = await getStore();
    const current = store.links.find((entry) => entry.id === link.id);
    if (!current) {
      toast('That link no longer exists.', 'error');
      await loadLinks();
      return;
    }

    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.value = current.url;
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.value = current.title || '';
    const descInput = document.createElement('textarea');
    descInput.rows = 3;
    descInput.value = current.description || '';
    const notesInput = document.createElement('textarea');
    notesInput.rows = 3;
    notesInput.value = current.notes || '';
    const tagsInput = document.createElement('input');
    tagsInput.type = 'text';
    tagsInput.value = (current.tags || []).join(', ');
    const categorySelect = document.createElement('select');
    for (const category of store.categories) {
      const option = document.createElement('option');
      option.value = category.id;
      option.textContent = category.name;
      categorySelect.append(option);
    }
    categorySelect.value = current.categoryId;
    const error = document.createElement('p');
    error.className = 'modal-error';

    function makeField(labelText, input) {
      const wrapper = document.createElement('label');
      wrapper.className = 'field';
      const span = document.createElement('span');
      span.className = 'eyebrow';
      span.textContent = labelText;
      wrapper.append(span, input);
      return wrapper;
    }

    const body = [
      makeField('URL', urlInput),
      makeField('Title', titleInput),
      makeField('Description', descInput),
      makeField('Category', categorySelect),
      makeField('Tags (comma separated)', tagsInput),
      makeField('Notes', notesInput),
      error
    ];

    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn primary small';
    saveBtn.type = 'button';
    saveBtn.textContent = 'Save changes';
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn ghost small';
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', closePopupModal);

    saveBtn.addEventListener('click', async () => {
      if (state.busyLinks.has(current.id)) return;
      const normalized = normalizeUrl(urlInput.value);
      if (!normalized) {
        error.textContent = 'Enter a valid http(s) URL.';
        return;
      }
      state.busyLinks.add(current.id);
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      try {
        const urlChanged = normalized !== current.url;
        let meta = null;
        if (urlChanged) meta = await fetchPageMeta(normalized);

        let titleValue = sanitizeText(titleInput.value, MAX_TITLE);
        if (urlChanged && meta && meta.title && (!titleValue || titleValue === current.title || titleValue === current.domain)) {
          titleValue = sanitizeText(meta.title, MAX_TITLE) || titleValue;
        }
        let descValue = sanitizeText(descInput.value, 500);
        if (urlChanged && meta && meta.description && !descValue) {
          descValue = sanitizeText(meta.description, 500);
        }

        const patch = {
          url: normalized,
          title: titleValue || current.title,
          description: descValue,
          notes: sanitizeText(notesInput.value, MAX_NOTES),
          tags: tagsInput.value,
          categoryId: categorySelect.value
        };
        if (urlChanged && meta && meta.favicon) {
          const favicon = sanitizeFavicon(meta.favicon);
          if (favicon) patch.favicon = favicon;
        }

        await updateLink(current.id, patch);
        closePopupModal();
        toast('Link updated.', 'ok');
        await loadLinks();
      } catch (exception) {
        error.textContent = exception.message || 'The link could not be updated.';
      } finally {
        state.busyLinks.delete(current.id);
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save changes';
      }
    });

    openPopupModal({
      title: 'Edit saved link',
      body,
      footer: [cancelBtn, saveBtn]
    });
  })().catch((error) => {
    toast(error.message || 'Could not open the editor.', 'error');
  });
}

function openDeleteLink(link) {
  const body = document.createElement('p');
  body.textContent = `Delete “${link.title || link.url}” from your saved links? This only removes the saved entry; the website itself is not affected.`;
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn ghost small';
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', closePopupModal);
  const delBtn = document.createElement('button');
  delBtn.className = 'btn danger small';
  delBtn.type = 'button';
  delBtn.textContent = 'Delete link';
  delBtn.addEventListener('click', async () => {
    if (state.busyLinks.has(link.id)) return;
    state.busyLinks.add(link.id);
    delBtn.disabled = true;
    delBtn.textContent = 'Deleting…';
    try {
      await deleteLink(link.id);
      closePopupModal();
      toast('Link deleted.', 'ok');
      await loadLinks();
    } catch (error) {
      toast(error.message || 'The link could not be deleted.', 'error');
      delBtn.disabled = false;
      delBtn.textContent = 'Delete link';
    } finally {
      state.busyLinks.delete(link.id);
    }
  });
  openPopupModal({
    title: 'Delete saved link',
    body: [body],
    footer: [cancelBtn, delBtn]
  });
}

function renderRecentLinks(links) {
  ui.linkRecent.textContent = '';
  if (!links.length) {
    const li = document.createElement('li');
    li.className = 'mini-empty';
    li.textContent = 'No saved links yet.';
    ui.linkRecent.append(li);
    return;
  }
  for (const link of links) {
    const li = document.createElement('li');
    li.className = 'mini-link';
    const name = document.createElement('span');
    name.className = 'mini-name';
    name.textContent = link.title || link.domain;
    const meta = document.createElement('span');
    meta.className = 'mini-meta';
    meta.textContent = `${link.domain} · ${new Date(link.savedAt).toLocaleDateString()}`;
    const actions = document.createElement('div');
    actions.className = 'mini-link-actions';
    const openBtn = document.createElement('button');
    openBtn.className = 'btn small';
    openBtn.type = 'button';
    openBtn.textContent = 'Open';
    openBtn.addEventListener('click', () => openSavedLink(link));
    const editBtn = document.createElement('button');
    editBtn.className = 'btn small ghost';
    editBtn.type = 'button';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openEditLink(link));
    const delBtn = document.createElement('button');
    delBtn.className = 'btn small danger';
    delBtn.type = 'button';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => openDeleteLink(link));
    actions.append(openBtn, editBtn, delBtn);
    li.append(name, meta, actions);
    ui.linkRecent.append(li);
  }
}

/**
 * Save-button states. The label is driven by the real storage result: "Saved" only
 * appears once chrome.storage.local has confirmed the record.
 */
const BLOCKED_PAGE_HINT =
  'Chrome does not allow extensions to read this page, so it cannot be saved. Open a normal website to use Link Saver.';

function applySaveButton(mode) {
  const button = ui.savePageBtn;
  if (!button) return;
  button.classList.toggle('saving', mode === 'saving');
  if (mode === 'saving') {
    button.disabled = true;
    button.textContent = 'Saving…';
    button.setAttribute('aria-busy', 'true');
    return;
  }
  button.removeAttribute('aria-busy');
  if (mode === 'saved') {
    button.disabled = false;
    button.textContent = 'Saved';
    button.title = 'Already saved — press again to refresh its details.';
    return;
  }
  if (mode === 'blocked') {
    button.disabled = true;
    button.textContent = 'Save this page';
    button.title = 'Chrome pages cannot be saved. Open a normal website.';
    return;
  }
  button.disabled = false;
  button.textContent = 'Save this page';
  button.title = '';
}

async function loadLinks() {
  if (!state.hasExtension) return;
  const tab = await activeTab();
  const url = tab && hostFromUrl(tab.url) ? tab.url : '';
  let store;
  try {
    store = await getStore();
  } catch (error) {
    ui.linkStatus.textContent = error.message || 'Could not read saved links.';
    return;
  }
  const wanted = url ? normalizeUrl(url) : '';
  const total = store.links.length;
  const existing = wanted ? store.links.find((link) => link.url === wanted) || null : null;
  const recent = store.links
    .slice()
    .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
    .slice(0, 3);
  ui.linkCount.textContent = `${formatNumber(total)} saved`;
  renderRecentLinks(recent);
  state.loadedViews.add('links');
  state.existingLink = existing;

  if (state.savingLink) return;
  if (!url) {
    applySaveButton('blocked');
    if (!ui.linkStatus.textContent || ui.linkStatus.textContent === BLOCKED_PAGE_HINT) {
      ui.linkStatus.textContent = BLOCKED_PAGE_HINT;
    }
    return;
  }
  applySaveButton(state.existingLink ? 'saved' : 'idle');
  if (ui.linkStatus.textContent === BLOCKED_PAGE_HINT) ui.linkStatus.textContent = '';
}

async function saveCurrentPage() {
  if (!state.hasExtension || state.savingLink) return;

  const tab = await activeTab();
  const tabId = tab && typeof tab.id === 'number' ? tab.id : state.tabId;
  if (typeof tabId !== 'number') {
    applySaveButton('blocked');
    ui.linkStatus.textContent = 'Open a normal website to save it.';
    return;
  }
  if (!tab || !hostFromUrl(tab.url)) {
    applySaveButton('blocked');
    ui.linkStatus.textContent = BLOCKED_PAGE_HINT;
    return;
  }

  state.savingLink = true;
  applySaveButton('saving');
  ui.linkStatus.textContent = 'Saving…';
  if (ui.linkNotes) ui.linkNotes.disabled = true;

  const notes = ui.linkNotes ? ui.linkNotes.value.trim() : '';
  const response = await sendRequest(MSG.SAVE_PAGE, { tabId, notes }, { timeout: 25_000 });

  state.savingLink = false;
  if (ui.linkNotes) ui.linkNotes.disabled = false;

  if (!response.success) {
    // Nothing was written, so the button stays usable for a retry.
    applySaveButton('idle');
    ui.linkStatus.textContent = response.error || 'Could not save this page.';
    toast(response.error || 'Could not save this page.', 'error');
    return;
  }

  const result = response.data || {};
  const link = result.link || {};
  state.existingLink = link;

  if (result.duplicate) {
    ui.linkStatus.textContent = `Saved as “${link.title}” — details refreshed.`;
    toast('Saved entry updated', 'ok');
  } else {
    ui.linkStatus.textContent = 'Page saved successfully';
    toast('Page saved successfully', 'ok');
  }
  if (Array.isArray(result.warnings) && result.warnings.length) {
    ui.linkStatus.textContent += ` ${result.warnings[0]}`;
  }

  if (ui.linkNotes) ui.linkNotes.value = '';
  // Refresh the list first, so "Saved" never appears next to a stale list.
  await loadLinks();
  applySaveButton('saved');
}

// ------------------------------------------------------------------ actions ----

async function setMaster(enabled) {
  if (state.busy) return;
  state.busy = true;
  ui.masterToggle.disabled = true;
  try {
    await sendMessage(MSG.SET_SETTINGS, { patch: { enabled } });
    toast(enabled ? 'Protection enabled' : 'Protection disabled', enabled ? 'ok' : '');
    await loadState();
  } catch (error) {
    toast(error.message || 'Could not update protection.', 'error');
  } finally {
    ui.masterToggle.disabled = false;
    state.busy = false;
  }
}

async function siteAction(action, minutes) {
  if (!state.host) return;
  try {
    await sendMessage(MSG.SITE_ACTION, { action, domain: state.host, minutes });
    await loadState();
  } catch (error) {
    toast(error.message || 'Could not update this website.', 'error');
  }
}

ui.masterToggle.addEventListener('click', () => {
  const current = state.data ? Boolean(state.data.settings.enabled) : true;
  setMaster(!current);
});

ui.siteToggle.addEventListener('click', () => {
  if (!state.data) return;
  siteAction(state.data.site.allowlisted ? 'unallow' : 'allow');
});

ui.tempToggle.addEventListener('click', () => {
  if (!state.data) return;
  siteAction(state.data.site.paused ? 'resume' : 'temp', 30);
});

ui.blockElement.addEventListener('click', async () => {
  if (!state.hasExtension) return;
  try {
    await sendMessage(MSG.START_PICKER, {});
    window.close();
  } catch (error) {
    toast(error.message || 'Could not start the element picker.', 'error');
  }
});

ui.refresh.addEventListener('click', async () => {
  if (state.busy) return;
  state.busy = true;
  ui.refresh.classList.add('loading');
  ui.refresh.disabled = true;
  try {
    // Filter downloads can legitimately take longer than a normal request, so this
    // one gets a matching client deadline instead of the default.
    const summary = await sendMessage(MSG.UPDATE_LISTS, {}, { timeout: 120_000 });
    const parts = [`Updated ${summary.updated} list${summary.updated === 1 ? '' : 's'}`];
    if (summary.rules) parts.push(`${formatNumber(summary.rules)} rules`);
    if (summary.failed) parts.push(`${summary.failed} failed`);
    toast(parts.join(' · '), summary.failed ? 'error' : 'ok');
    if (summary.errors && summary.errors.length) {
      ui.statusNote.textContent = summary.errors[0];
      ui.statusNote.classList.add('error');
      ui.statusNote.classList.remove('hidden');
    }
    await loadState();
  } catch (error) {
    toast(error.message || 'Filter update failed.', 'error');
  } finally {
    ui.refresh.classList.remove('loading');
    ui.refresh.disabled = false;
    state.busy = false;
  }
});

ui.dashboard.addEventListener('click', () => {
  if (!state.hasExtension) return;
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html') });
  window.close();
});

ui.settings.addEventListener('click', () => {
  if (!state.hasExtension) return;
  chrome.runtime.openOptionsPage();
  window.close();
});


ui.openVideo.addEventListener('click', async () => {
  if (!state.hasExtension) return;
  const tab = await activeTab();
  const tabId = tab && typeof tab.id === 'number' ? tab.id : state.tabId;
  const query = tabId ? `?tabId=${encodeURIComponent(tabId)}` : '';
  chrome.tabs.create({ url: chrome.runtime.getURL(`video/video.html${query}`) });
  window.close();
});

ui.openRecorder.addEventListener('click', () => {
  if (!state.hasExtension) return;
  chrome.tabs.create({ url: chrome.runtime.getURL('recorder/recorder.html') });
  window.close();
});

// Downloads run in a detached worker process, so this list is read from the engine's
// on-disk job database every time the popup opens — closing the popup loses nothing.
const jobsPanel = createDownloadJobsPanel({
  list: document.getElementById('jobsList'),
  status: document.getElementById('jobsStatus'),
  onToast: (message, kind) => toast(message, kind)
});
jobsPanel.refresh();

// Screen Recorder controls. The recording itself lives in the background engine, so
// this controller only sends commands and renders the persisted state.
const recorderControls = createRecordingControls(
  {
    dot: ui.recDot,
    state: ui.recState,
    timer: ui.recTimer,
    mode: ui.recMode,
    mic: ui.recMic,
    systemAudio: ui.recAudio,
    start: ui.recStart,
    pause: ui.recPause,
    resume: ui.recResume,
    stop: ui.recStop,
    status: ui.recStatus,
    saved: ui.recSaved,
    file: ui.recFile,
    openFile: ui.recOpenFile,
    showFolder: ui.recShowFolder
  },
  { onToast: (message, kind) => toast(message, kind) }
);

const recordingsList = createRecordingsList(
  { list: ui.recList, count: ui.recCount, note: ui.recListNote },
  { onToast: (message, kind) => toast(message, kind) }
);

// Pasted-link downloading lives in the shared client so the popup and the full
// downloader page behave identically.
createPasteDownloader({
  input: ui.pasteUrl,
  pasteBtn: ui.pasteBtn,
  detectBtn: ui.detectBtn,
  clearBtn: ui.clearLinkBtn,
  downloadBtn: ui.downloadBtn,
  cancelBtn: ui.cancelDownload,
  qualitySelect: ui.qualitySelect,
  qualityField: ui.qualityField,
  qualityHint: ui.qualityHint,
  info: ui.pasteInfo,
  notice: ui.pasteNotice,
  statusWrap: ui.downloadStatus,
  bar: ui.downloadBar,
  pct: ui.downloadPct,
  engineBar: ui.engineBar,
  engineDetails: ui.engineDetails,
  engineCheck: ui.engineCheck,
  onToast: (message, kind) => toast(message, kind),
  onStarted: () => jobsPanel.refresh(),
  onFinished: () => jobsPanel.refresh()
});

ui.savePageBtn.addEventListener('click', () => saveCurrentPage());
if (ui.linkNotes) {
  ui.linkNotes.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveCurrentPage();
    }
  });
}

ui.openLinks.addEventListener('click', () => {
  if (!state.hasExtension) return;
  chrome.tabs.create({ url: chrome.runtime.getURL('links/links.html') });
  window.close();
});

if (ui.popupModalClose) {
  ui.popupModalClose.addEventListener('click', closePopupModal);
}
if (ui.popupModal) {
  ui.popupModal.addEventListener('click', (event) => {
    if (event.target === ui.popupModal) closePopupModal();
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && ui.popupModal && !ui.popupModal.classList.contains('hidden')) {
    closePopupModal();
  }
});

if (state.hasExtension) {
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== MSG.STATE_CHANGED) return false;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => loadState(), 350);
    return false;
  });

  // Counters are written by the worker in batches; refreshing on storage changes
  // keeps an open popup current even when no broadcast is delivered.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (!changes.stats && !changes.linkSaver) return;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      loadState();
      if (state.view === 'links') loadLinks();
    }, 400);
  });
}

// ---------------------------------------------------------------- screenshot ----

const SHOT = FXY.SCREENSHOT || {
  MODES: ['full', 'visible', 'area', 'element'],
  FORMATS: ['png', 'jpg', 'pdf']
};
const SHOT_BUSY = ['preparing', 'selecting', 'capturing', 'stitching', 'saving'];

const shot = {
  state: null,
  poll: null,
  starting: false
};

function shotBusy(status) {
  return SHOT_BUSY.includes(status);
}

function setShotControls(status) {
  const busy = shotBusy(status) || shot.starting;
  for (const button of [ui.shotFull, ui.shotVisible, ui.shotArea, ui.shotElement]) {
    if (button) button.disabled = busy;
  }
  if (ui.shotFormat) ui.shotFormat.disabled = busy;
  if (ui.shotQuality) ui.shotQuality.disabled = busy;
  if (ui.shotCancel) ui.shotCancel.classList.toggle('hidden', !shotBusy(status));
}

function formatShotFormat(format) {
  if (format === 'jpg') return 'JPG';
  if (format === 'pdf') return 'PDF';
  return 'PNG';
}

function renderShotState(next) {
  const value = next && typeof next === 'object' ? next : null;
  shot.state = value;
  if (!value) {
    ui.shotStatus.textContent = 'Ready. Choose a capture mode.';
    ui.shotStatus.classList.remove('error');
    ui.shotProgressWrap.classList.add('hidden');
    ui.shotPreviewWrap.classList.add('hidden');
    setShotControls('idle');
    return;
  }

  const busy = shotBusy(value.status);
  const percent = Math.max(0, Math.min(100, Number(value.percent) || 0));
  if (busy) {
    ui.shotProgressWrap.classList.remove('hidden');
    ui.shotBar.style.width = `${percent}%`;
    ui.shotPct.textContent = `${percent}%`;
    ui.shotBarTrack.setAttribute('aria-valuenow', String(percent));
    ui.shotStep.textContent = value.message || '';
    ui.shotStatus.textContent = value.message || 'Working…';
    ui.shotStatus.classList.remove('error');
  } else {
    ui.shotProgressWrap.classList.add('hidden');
  }

  if (value.status === 'error') {
    ui.shotStatus.textContent = value.error || 'The screenshot failed.';
    ui.shotStatus.classList.add('error');
  } else if (value.status === 'cancelled') {
    ui.shotStatus.textContent = value.message || 'Capture cancelled. The page was restored.';
    ui.shotStatus.classList.remove('error');
  } else if (value.status === 'done') {
    ui.shotStatus.textContent = value.message || 'Screenshot saved.';
    ui.shotStatus.classList.remove('error');
  }

  const result = !busy && value.result ? value.result : null;
  if (result && result.preview) {
    ui.shotPreview.src = result.preview;
    ui.shotPreviewWrap.classList.remove('hidden');
    const parts = [
      `${formatNumber(result.width)} × ${formatNumber(result.height)} px`,
      formatShotFormat(result.format),
      formatBytes(result.size),
      `${result.shots || 1} section${result.shots === 1 ? '' : 's'}`
    ];
    const lines = [parts.join(' · '), result.filename || ''];
    if (result.scaled) {
      lines.push('Scaled down to fit the maximum image size. Very long pages lose detail.');
    }
    if (result.notice) lines.push(result.notice);
    if (result.completed === false) lines.push('Chrome is still writing the file.');
    ui.shotMeta.textContent = lines.filter(Boolean).join('\n');
  } else {
    ui.shotPreviewWrap.classList.add('hidden');
    ui.shotPreview.removeAttribute('src');
    ui.shotMeta.textContent = '';
  }

  setShotControls(value.status);
}

async function loadShotState() {
  if (!state.hasExtension) {
    renderShotState(null);
    ui.shotStatus.textContent = 'Open this popup from the installed extension.';
    ui.shotStatus.classList.add('error');
    return;
  }
  const response = await sendRequest(MSG.SCREENSHOT_STATUS, {}, { timeout: 12_000 });
  if (!response.success) {
    ui.shotStatus.textContent = response.error || 'The screenshot state could not be read.';
    ui.shotStatus.classList.add('error');
    return;
  }
  renderShotState(response.state || response.data || null);
}

function stopShotPolling() {
  if (shot.poll) {
    clearInterval(shot.poll);
    shot.poll = null;
  }
}

function startShotPolling() {
  stopShotPolling();
  shot.poll = setInterval(async () => {
    const response = await sendRequest(MSG.SCREENSHOT_STATUS, {}, { timeout: 8_000 });
    if (!response.success) return;
    const value = response.state || response.data || null;
    renderShotState(value);
    if (!value || !shotBusy(value.status)) stopShotPolling();
  }, 500);
}

async function startShot(mode) {
  if (!SHOT.MODES.includes(mode) || shot.starting) return;
  if (!state.hasExtension) {
    toast('Open this popup from the installed extension.', 'error');
    return;
  }
  const tab = await activeTab();
  const tabId = tab && typeof tab.id === 'number' ? tab.id : null;
  if (typeof tabId !== 'number') {
    toast('Open a website tab first.', 'error');
    return;
  }

  shot.starting = true;
  setShotControls('preparing');
  ui.shotStatus.classList.remove('error');
  ui.shotStatus.textContent =
    mode === 'area' || mode === 'element'
      ? 'Waiting for your selection on the page…'
      : 'Starting the capture…';
  ui.shotProgressWrap.classList.remove('hidden');
  ui.shotBar.style.width = '1%';
  ui.shotPct.textContent = '1%';

  const response = await sendRequest(
    MSG.SCREENSHOT_START,
    {
      tabId,
      mode,
      format: ui.shotFormat.value,
      quality: Number(ui.shotQuality.value) || 92
    },
    { timeout: 45_000 }
  );

  shot.starting = false;
  if (!response.success) {
    ui.shotProgressWrap.classList.add('hidden');
    ui.shotStatus.textContent = response.error || 'The screenshot could not start.';
    ui.shotStatus.classList.add('error');
    setShotControls('idle');
    toast(response.error || 'The screenshot could not start.', 'error');
    return;
  }

  toast('Screenshot started', 'ok');
  startShotPolling();
  loadShotState();
}

async function cancelShot() {
  if (!state.hasExtension) return;
  ui.shotCancel.disabled = true;
  const response = await sendRequest(MSG.SCREENSHOT_CANCEL, {}, { timeout: 20_000 });
  ui.shotCancel.disabled = false;
  if (!response.success) {
    toast(response.error || 'The capture could not be cancelled.', 'error');
    return;
  }
  ui.shotStatus.textContent = 'Cancelling and restoring the page…';
  startShotPolling();
}

async function downloadShotAgain() {
  if (!state.hasExtension) return;
  if (!shot.state || !shot.state.result) {
    toast('There is no finished screenshot to download.', 'error');
    return;
  }
  ui.shotDownload.disabled = true;
  const response = await sendRequest(MSG.SCREENSHOT_DOWNLOAD, {}, { timeout: 45_000 });
  ui.shotDownload.disabled = false;
  if (!response.success) {
    toast(response.error || 'The download could not start.', 'error');
    return;
  }
  toast(`Downloading ${response.filename || 'the screenshot'}`, 'ok');
}

function imageToBlob(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      // Clipboard images are capped so a very long page cannot exhaust popup memory.
      const maxSide = 8192;
      const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) {
        reject(new Error('Chrome could not prepare the image for the clipboard.'));
        return;
      }
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Chrome could not prepare the image for the clipboard.'));
      }, 'image/png');
    };
    image.onerror = () => reject(new Error('The screenshot image could not be read.'));
    image.src = src;
  });
}

async function copyShot() {
  const result = shot.state && shot.state.result;
  if (!result || !result.preview) {
    toast('There is no finished screenshot to copy.', 'error');
    return;
  }
  if (!navigator.clipboard || typeof globalThis.ClipboardItem !== 'function') {
    toast('This Chrome build cannot copy images to the clipboard.', 'error');
    return;
  }
  ui.shotCopy.disabled = true;
  try {
    // The blob URL holds the full-resolution image while the offscreen document lives.
    let source = result.preview;
    if (result.url && result.mime !== 'application/pdf') {
      try {
        const blob = await (await fetch(result.url)).blob();
        source = URL.createObjectURL(blob);
      } catch (error) {
        source = result.preview;
      }
    }
    const png = await imageToBlob(source);
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    toast(
      source === result.preview ? 'Preview copied to the clipboard' : 'Screenshot copied to the clipboard',
      'ok'
    );
  } catch (error) {
    toast(error.message || 'The screenshot could not be copied.', 'error');
  } finally {
    ui.shotCopy.disabled = false;
  }
}

for (const button of [ui.shotFull, ui.shotVisible, ui.shotArea, ui.shotElement]) {
  if (!button) continue;
  button.addEventListener('click', () => startShot(button.dataset.shotMode));
}
if (ui.shotQuality) {
  ui.shotQuality.addEventListener('input', () => {
    ui.shotQualityValue.textContent = `${ui.shotQuality.value}%`;
  });
}
if (ui.shotFormat) {
  ui.shotFormat.addEventListener('change', () => {
    const lossless = ui.shotFormat.value === 'png';
    ui.shotHint.textContent = lossless
      ? 'PNG is lossless, so the quality slider is ignored. Select area and Capture element need one click on the page.'
      : 'Quality applies to JPG and PDF. Select area and Capture element need one click on the page.';
  });
}
if (ui.shotCancel) ui.shotCancel.addEventListener('click', () => cancelShot());
if (ui.shotDownload) ui.shotDownload.addEventListener('click', () => downloadShotAgain());
if (ui.shotCopy) ui.shotCopy.addEventListener('click', () => copyShot());

// -------------------------------------------------------------------- player ----

/**
 * The media player lives here, inside the popup. Music keeps playing through the
 * offscreen engine when the popup closes; video plays on the popup's own surface.
 * `player/popup-player.js` owns the controls, the three sizes and the preferences.
 */
popupMedia = initPopupPlayer({
  toast,
  applySection,
  currentView: () => state.view
});

(async () => {
  // Restore the last feature and sub-section before the first paint settles.
  await restoreNavigation();
  loadState();
})();
