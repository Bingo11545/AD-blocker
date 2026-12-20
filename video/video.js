/**
 * FUTURE XY Video Downloader.
 *
 * Discovery happens in background/video-scanner.js (page world, re-validated in the
 * worker). This page only lists what was returned and drives Chrome's own download
 * manager. Nothing is fetched by the extension itself, and no URL is trusted here:
 * every download target is re-checked for an http(s) scheme first.
 */
import { sendMessage, formatNumber, timeAgo } from '../utils/messaging.js';
import {
  createPasteDownloader,
  createDownloadJobsPanel,
  mediaRequest,
  describeDownloadError
} from '../utils/media-client.js';

const FXY = globalThis.FXY;
if (!FXY) {
  document.body.textContent =
    'FUTURE XY could not load its constants script. Reload the extension on chrome://extensions.';
  throw new Error('FUTURE XY constants missing.');
}

const MSG = FXY.MSG;

const ui = {
  tabSelect: document.getElementById('tabSelect'),
  scanBtn: document.getElementById('scanBtn'),
  status: document.getElementById('status'),
  scannedAt: document.getElementById('scannedAt'),
  notice: document.getElementById('notice'),
  results: document.getElementById('results'),
  empty: document.getElementById('empty'),
  toast: document.getElementById('toast'),
  openBlocker: document.getElementById('openBlocker'),
  pasteUrl: document.getElementById('pasteUrl'),
  pasteBtn: document.getElementById('pasteBtn'),
  detectBtn: document.getElementById('detectBtn'),
  clearLinkBtn: document.getElementById('clearLinkBtn'),
  pasteNotice: document.getElementById('pasteNotice'),
  pasteInfo: document.getElementById('pasteInfo'),
  qualityField: document.getElementById('qualityField'),
  qualitySelect: document.getElementById('qualitySelect'),
  qualityHint: document.getElementById('qualityHint'),
  downloadBtn: document.getElementById('downloadBtn'),
  downloadStatus: document.getElementById('downloadStatus'),
  downloadBar: document.getElementById('downloadBar'),
  downloadPct: document.getElementById('downloadPct'),
  cancelDownload: document.getElementById('cancelDownload'),
  engineBar: document.getElementById('engineBar'),
  engineDetails: document.getElementById('engineDetails'),
  engineCheck: document.getElementById('engineCheck'),
  engineDir: document.getElementById('engineDir'),
  engineFolder: document.getElementById('engineFolder'),
  clearHistory: document.getElementById('clearHistory'),
  historyStatus: document.getElementById('historyStatus'),
  historyList: document.getElementById('historyList')
};

const state = {
  tabId: null,
  tabs: [],
  scanning: false,
  scanned: null,
  /** downloadId -> { card, item, entry } */
  downloads: new Map()
};

let toastTimer = null;

function toast(message, kind = '') {
  ui.toast.textContent = message;
  ui.toast.className = `toast show ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.className = 'toast';
  }, 3600);
}

function setStatus(text, busy = false) {
  ui.status.textContent = text;
  ui.status.classList.toggle('busy', busy);
}

function hostOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname;
  } catch (error) {
    return '';
  }
}

function formatDuration(seconds) {
  const value = Math.round(Number(seconds) || 0);
  if (!value) return '';
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const rest = value % 60;
  if (hours) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  }
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (!value) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function truncateMiddle(url, max = 64) {
  const value = String(url || '');
  if (value.length <= max) return value;
  return `${value.slice(0, max - 14)}…${value.slice(-12)}`;
}

// -------------------------------------------------------------------- tabs ----

async function loadTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (error) {
    setStatus('Chrome did not allow reading the open tabs.', false);
    return;
  }

  state.tabs = tabs
    .filter((tab) => Number.isInteger(tab.id) && hostOf(tab.url))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));

  ui.tabSelect.textContent = '';
  if (!state.tabs.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No inspectable page is open';
    ui.tabSelect.append(option);
    ui.tabSelect.disabled = true;
    ui.scanBtn.disabled = true;
    setStatus('Open a normal http(s) page in a tab, then scan it.', false);
    return;
  }

  for (const tab of state.tabs) {
    const option = document.createElement('option');
    option.value = String(tab.id);
    const title = (tab.title || hostOf(tab.url)).slice(0, 70);
    option.textContent = `${title} — ${hostOf(tab.url)}`;
    ui.tabSelect.append(option);
  }

  const requested = Number(new URLSearchParams(location.search).get('tabId'));
  const match = state.tabs.find((tab) => tab.id === requested);
  const chosen = match || state.tabs[0];
  state.tabId = chosen.id;
  ui.tabSelect.value = String(chosen.id);
  ui.tabSelect.disabled = false;
  ui.scanBtn.disabled = false;
  setStatus(`Ready to scan ${hostOf(chosen.url)}.`);
}

function currentTab() {
  return state.tabs.find((tab) => tab.id === state.tabId) || null;
}

// -------------------------------------------------------------------- scan ----

function mediaMeta(item) {
  const parts = [item.format.toUpperCase()];
  if (item.width && item.height) parts.push(`${item.width}×${item.height}`);
  const duration = formatDuration(item.duration);
  if (duration) parts.push(duration);
  if (item.kind === 'stream') parts.push('streaming manifest');
  else if (item.source) parts.push(item.source.replace(/-/g, ' '));
  return parts.join(' · ');
}

function placeholderIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  rect.setAttribute('x', '3');
  rect.setAttribute('y', '5');
  rect.setAttribute('width', '13');
  rect.setAttribute('height', '14');
  rect.setAttribute('rx', '2');
  const play = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  play.setAttribute('d', 'm16 10 5-3v10l-5-3z');
  svg.append(rect, play);
  return svg;
}

function buildCard(item, index) {
  const card = document.createElement('article');
  card.className = 'media-card';
  card.dataset.index = String(index);

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  if (item.poster && /^https?:\/\//i.test(item.poster)) {
    const img = document.createElement('img');
    img.src = item.poster;
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      thumb.prepend(placeholderIcon());
    });
    thumb.append(img);
  } else {
    thumb.append(placeholderIcon());
  }
  const duration = formatDuration(item.duration);
  if (duration) {
    const badge = document.createElement('span');
    badge.className = 'duration';
    badge.textContent = duration;
    thumb.append(badge);
  }

  const body = document.createElement('div');
  body.className = 'media-body';

  const head = document.createElement('div');
  head.className = 'media-head';
  const badge = document.createElement('span');
  badge.className = `badge ${item.downloadable ? 'ok' : 'warn'}`;
  badge.textContent = item.downloadable ? item.format.toUpperCase() : 'STREAM';
  const title = document.createElement('h3');
  title.className = 'media-title';
  title.textContent = item.filename;
  title.title = item.filename;
  head.append(title, badge);

  const meta = document.createElement('div');
  meta.className = 'media-meta';
  meta.textContent = mediaMeta(item);

  const urlLine = document.createElement('p');
  urlLine.className = 'media-url';
  urlLine.textContent = truncateMiddle(item.url);
  urlLine.title = item.url;

  body.append(head, meta, urlLine);

  if (!item.downloadable) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent =
      item.kind === 'stream'
        ? 'This is a streaming manifest, not a single file. FUTURE XY cannot merge HLS/DASH segments, so there is nothing honest to download here.'
        : 'This URL is not a direct media file, so it cannot be saved as one.';
    body.append(hint);
  }

  const progress = document.createElement('div');
  progress.className = 'progress hidden';
  const bar = document.createElement('div');
  bar.className = 'bar';
  const fill = document.createElement('span');
  bar.append(fill);
  const pct = document.createElement('span');
  pct.className = 'pct';
  progress.append(bar, pct);
  body.append(progress);

  const actions = document.createElement('div');
  actions.className = 'media-actions';

  if (item.downloadable) {
    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'btn small primary';
    download.textContent = 'Download';
    download.addEventListener('click', () => startDownload(item, card));
    actions.append(download);
  }

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'btn small ghost';
  copy.textContent = 'Copy URL';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(item.url);
      toast('Media URL copied.', 'ok');
    } catch (error) {
      toast('Clipboard access was blocked by the browser.', 'error');
    }
  });
  actions.append(copy);
  body.append(actions);

  card.append(thumb, body);
  return card;
}

function renderResults(scanned) {
  ui.results.textContent = '';
  state.downloads.clear();
  const items = Array.isArray(scanned.items) ? scanned.items : [];
  items.forEach((item, index) => {
    ui.results.append(buildCard(item, index));
  });
  ui.empty.classList.toggle('hidden', items.length > 0);
  ui.notice.textContent = scanned.notice || '';
  ui.notice.classList.toggle('hidden', !scanned.notice);
  ui.scannedAt.textContent = scanned.scannedAt
    ? `Scanned ${timeAgo(scanned.scannedAt)}`
    : '';
}

async function scan() {
  if (state.scanning) return;
  const tab = currentTab();
  if (!tab) {
    setStatus('Choose a page to scan first.');
    return;
  }
  state.scanning = true;
  ui.scanBtn.disabled = true;
  setStatus(`Scanning ${hostOf(tab.url)}…`, true);
  try {
    const scanned = await sendMessage(MSG.VIDEO_SCAN, { tabId: tab.id });
    state.scanned = scanned;
    renderResults(scanned);
    const downloadables = scanned.items.filter((item) => item.downloadable).length;
    const streams = scanned.items.length - downloadables;
    const parts = [];
    parts.push(
      downloadables
        ? `${formatNumber(downloadables)} downloadable file${downloadables === 1 ? '' : 's'}`
        : 'No downloadable files'
    );
    if (streams) parts.push(`${formatNumber(streams)} stream${streams === 1 ? '' : 's'} not offered`);
    setStatus(`${parts.join(' · ')} on ${scanned.host || hostOf(tab.url)}.`);
  } catch (error) {
    setStatus(error.message || 'The scan failed.');
    toast(error.message || 'The scan failed.', 'error');
    ui.results.textContent = '';
    ui.empty.classList.remove('hidden');
  } finally {
    state.scanning = false;
    ui.scanBtn.disabled = false;
  }
}

// --------------------------------------------------------------- downloads ----

function progressNodes(card) {
  return {
    wrap: card.querySelector('.progress'),
    fill: card.querySelector('.progress .bar span'),
    pct: card.querySelector('.progress .pct'),
    actions: card.querySelector('.media-actions')
  };
}

function actionButton(card, label, handler, kind = 'ghost') {
  const existing = card.querySelector(`[data-action="${label}"]`);
  if (existing) return existing;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn small ${kind}`;
  button.dataset.action = label;
  button.textContent = label;
  button.addEventListener('click', handler);
  progressNodes(card).actions.append(button);
  return button;
}

function paint(card, entry) {
  const { wrap, fill, pct } = progressNodes(card);
  if (!wrap) return;
  wrap.classList.remove('hidden');

  const total = Number(entry.totalBytes) || 0;
  const received = Number(entry.bytesReceived) || 0;
  const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
  const indeterminate = total <= 0 && entry.state === 'in_progress';

  wrap.classList.toggle('indeterminate', indeterminate);
  fill.style.width = indeterminate ? '35%' : `${percent}%`;
  pct.classList.remove('error');

  if (entry.state === 'complete') {
    wrap.classList.remove('indeterminate');
    fill.style.width = '100%';
    const size = formatBytes(entry.fileSize || entry.totalBytes || received);
    pct.textContent = size ? `100% · ${size}` : '100%';
    actionButton(card, 'Open file', () => openFile(entry.id), 'primary');
    actionButton(card, 'Show folder', () => showFolder(entry.id));
  } else if (entry.state === 'interrupted') {
    wrap.classList.remove('indeterminate');
    pct.classList.add('error');
    pct.textContent = `Failed · ${describeDownloadError(entry.error)}`;
    actionButton(card, 'Retry download', () => {
      const item = state.scanned?.items?.[Number(card.dataset.index)];
      if (item) startDownload(item, card);
    }, 'primary');
  } else {
    pct.textContent = indeterminate
      ? `${formatBytes(received)} · ${entry.paused ? 'paused' : 'downloading'}`
      : `${percent}% · ${formatBytes(received)}`;
    actionButton(card, 'Cancel', () => cancelDownload(entry.id), 'danger');
  }
}

async function refreshDownload(id) {
  const record = state.downloads.get(id);
  if (!record) return;
  const response = await mediaRequest(MSG.DOWNLOAD_STATUS, { id });
  if (!response.success) return;
  const entry = response.data;
  record.entry = entry;
  paint(record.card, entry);

  const name = String(entry.filename || '').split(/[\\/]/).pop();
  if (entry.state === 'complete' && record.card.dataset.celebrated !== '1') {
    record.card.dataset.celebrated = '1';
    toast(name ? `Saved ${name}` : 'Download complete.', 'ok');
    loadHistory();
  } else if (entry.state === 'interrupted' && record.card.dataset.failed !== '1') {
    record.card.dataset.failed = '1';
    toast(`Download failed: ${describeDownloadError(entry.error)}`, 'error');
    loadHistory();
  }
}

async function startDownload(item, card) {
  // The worker re-validates the URL and prevents downloading the same file twice.
  const response = await mediaRequest(MSG.DOWNLOAD_START, {
    url: item.url,
    filename: item.filename,
    format: item.format
  });
  if (!response.success) {
    toast(response.error || 'The download could not be started.', 'error');
    return;
  }
  state.downloads.set(response.data.id, { card, item });
  toast('Download started.', 'ok');
  await refreshDownload(response.data.id);
}

async function cancelDownload(id) {
  const response = await mediaRequest(MSG.DOWNLOAD_CANCEL, { id });
  if (!response.success) {
    toast(response.error || 'The download could not be cancelled.', 'error');
    return;
  }
  await refreshDownload(id);
}

async function openFile(id) {
  try {
    await chrome.downloads.open(id);
  } catch (error) {
    toast('Chrome could not open that file.', 'error');
  }
}

function showFolder(id) {
  try {
    chrome.downloads.show(id);
  } catch (error) {
    toast('Chrome cannot reveal that file on this system.', 'error');
  }
}

// ------------------------------------------------------------------ events ----

ui.scanBtn.addEventListener('click', scan);

ui.tabSelect.addEventListener('change', () => {
  state.tabId = Number(ui.tabSelect.value);
  state.scanned = null;
  ui.results.textContent = '';
  ui.notice.classList.add('hidden');
  ui.scannedAt.textContent = '';
  ui.empty.classList.remove('hidden');
  const tab = currentTab();
  setStatus(tab ? `Ready to scan ${hostOf(tab.url)}.` : 'Choose a page to scan.');
});

ui.openBlocker.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html') });
});

if (globalThis.chrome?.downloads?.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    if (!state.downloads.has(delta.id)) return;
    if (delta.state || delta.bytesReceived || delta.paused || delta.error) {
      refreshDownload(delta.id);
    }
  });
}

// ------------------------------------------------------------- pasted link ----

// The engine's job database is the source of truth for background downloads, so this
// list is rebuilt from disk on every visit and never depends on a page staying open.
const jobsPanel = createDownloadJobsPanel({
  list: document.getElementById('jobsList'),
  status: document.getElementById('jobsStatus'),
  onToast: (message, kind) => toast(message, kind)
});
jobsPanel.refresh();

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
  engineDir: ui.engineDir,
  engineFolder: ui.engineFolder,
  onToast: (message, kind) => toast(message, kind),
  onStarted: () => jobsPanel.refresh(),
  onFinished: () => {
    jobsPanel.refresh();
    loadHistory();
  }
});

// ---------------------------------------------------------------- history ----

function historyButton(label, kind, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn small ${kind}`;
  button.textContent = label;
  button.addEventListener('click', handler);
  return button;
}

function renderHistory(items) {
  ui.historyList.textContent = '';
  if (!items.length) {
    ui.historyStatus.textContent = 'No media downloads yet.';
    return;
  }
  ui.historyStatus.textContent = `${items.length} recent download${items.length === 1 ? '' : 's'} · saved in your Downloads folder.`;

  for (const item of items) {
    const row = document.createElement('li');
    row.className = 'history-item';

    const copy = document.createElement('div');
    const name = document.createElement('span');
    name.className = 'history-name';
    const baseName = String(item.filename || '').split(/[\\/]/).pop() || 'media file';
    name.textContent = baseName;
    name.title = item.filename || item.url || '';

    const meta = document.createElement('span');
    meta.className = 'history-meta';
    const bits = [];
    if (item.size) bits.push(formatBytes(item.size));
    if (item.state === 'complete') bits.push('completed');
    else if (item.state === 'interrupted') bits.push(`failed · ${describeDownloadError(item.error)}`);
    else if (item.state === 'cancelled') bits.push('cancelled');
    else bits.push('in progress');
    if (item.engine === 'fxy') bits.push('local engine');
    if (item.startedAt) bits.push(timeAgo(item.startedAt));
    meta.textContent = bits.join(' · ');
    if (item.state === 'interrupted') meta.classList.add('failed');
    if (item.engine === 'fxy') meta.title = item.filename || '';

    copy.append(name, meta);

    const actions = document.createElement('div');
    actions.className = 'history-actions';
    if (item.state === 'in_progress') {
      actions.append(
        historyButton('Cancel', 'danger', async () => {
          const result = await mediaRequest(MSG.DOWNLOAD_CANCEL, { id: item.id });
          if (!result.success) toast(result.error || 'Could not cancel that download.', 'error');
          loadHistory();
        })
      );
    } else if (item.state === 'complete' && item.engine === 'fxy') {
      // Engine downloads are listed with their real paths in the background
      // downloads panel; the history note here is only a trail.
      const folder = document.createElement('span');
      folder.className = 'history-meta';
      folder.textContent = 'saved by the local engine';
      folder.title = item.filename || '';
      actions.append(folder);
    } else if (item.state === 'complete') {
      actions.append(
        historyButton('Open file', 'primary', () => openFile(item.id)),
        historyButton('Show folder', 'ghost', () => showFolder(item.id))
      );
    }

    row.append(copy, actions);
    ui.historyList.append(row);
  }
}

async function loadHistory() {
  const response = await mediaRequest(MSG.DOWNLOAD_HISTORY);
  if (!response.success) {
    ui.historyStatus.textContent = response.error || 'Download history could not be read.';
    return;
  }
  renderHistory(response.data.items || []);
}

ui.clearHistory.addEventListener('click', async () => {
  const response = await mediaRequest(MSG.DOWNLOAD_CLEAR);
  if (!response.success) {
    toast(response.error || 'History could not be cleared.', 'error');
    return;
  }
  toast('Download history cleared. Files on disk were not touched.', 'ok');
  loadHistory();
});

loadTabs().then(() => {
  if (state.tabs.length) scan();
  loadHistory();
});
