/**
 * FUTURE XY - download engine.
 *
 * The worker owns every media download so the behaviour is identical from the
 * popup, the downloader page and after a popup has been closed mid-download.
 * Chrome's own download manager does the transfer; this module validates the
 * target, prevents starting the same file twice, and keeps a small local history.
 *
 * Every exported function returns {success:true, data} or {success:false, error}
 * so callers never have to interpret raw Chrome errors.
 */
import './../utils/constants.js';
import { validateMediaUrl, safeFilename, pathExtension, filenameFromUrl } from './media-probe.js';

const FOLDER = 'FUTURE XY Downloads';
const HISTORY_KEY = 'mediaDownloads';
const MAX_HISTORY = 60;

const MEDIA_EXTENSIONS = ['mp4', 'webm', 'm4v', 'mov', 'ogv', 'ogg', 'mkv', 'mp3', 'm4a', 'aac', 'opus', 'wav', 'flac'];

function extensionFor(url) {
  const ext = pathExtension(new URL(url).pathname);
  return MEDIA_EXTENSIONS.includes(ext) ? ext : '';
}

function targetKey(value) {
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch (error) {
    return '';
  }
}

function describeDownloadError(error) {
  const raw = String((error && error.message) || error || '').trim();
  if (/invalid url/i.test(raw)) return 'Chrome rejected the URL as invalid.';
  if (/network|net::/i.test(raw)) {
    return 'Chrome could not reach the server. The link may have expired or the host may be offline.';
  }
  if (/forbidden|403/i.test(raw)) return 'The server refused the download (HTTP 403).';
  if (/server file size/i.test(raw)) {
    return 'The server sent a different amount of data than it announced, so Chrome stopped the download.';
  }
  if (/file name|filename|too long/i.test(raw)) return 'Chrome rejected the file name for this download.';
  return raw ? `Chrome could not start the download: ${raw}` : 'Chrome could not start the download.';
}

function normalizeEntry(entry) {
  const totalBytes = Number(entry.totalBytes) || 0;
  const bytesReceived = Number(entry.bytesReceived) || 0;
  const percent =
    entry.state === 'complete'
      ? 100
      : totalBytes > 0
        ? Math.min(100, Math.max(0, Math.round((bytesReceived / totalBytes) * 100)))
        : 0;
  return {
    id: entry.id,
    url: entry.url || '',
    finalUrl: entry.finalUrl || '',
    // Chrome reports a user cancellation as an interruption; the UI needs to tell
    // "you cancelled this" apart from "this failed".
    state:
      entry.state === 'interrupted' && /user_canceled/i.test(entry.error || '')
        ? 'cancelled'
        : entry.state,
    paused: Boolean(entry.paused),
    canResume: Boolean(entry.canResume),
    error: entry.error || '',
    bytesReceived,
    totalBytes,
    percent,
    fileSize: Number(entry.fileSize) || 0,
    filename: entry.filename || '',
    exists: entry.exists !== false
  };
}

async function readHistory() {
  try {
    const stored = await chrome.storage.local.get(HISTORY_KEY);
    const list = stored && stored[HISTORY_KEY];
    // Engine downloads have no chrome.downloads id, so they carry an "engine-" id.
    return Array.isArray(list)
      ? list.filter((item) => item && (Number.isInteger(item.id) || /^engine-/.test(String(item.id))))
      : [];
  } catch (error) {
    return [];
  }
}

async function writeHistory(list) {
  try {
    await chrome.storage.local.set({ [HISTORY_KEY]: list.slice(0, MAX_HISTORY) });
  } catch (error) {
    console.warn('[FUTURE XY] could not persist download history', error);
  }
}

async function remember(record) {
  const list = await readHistory();
  const next = [record, ...list.filter((item) => item.id !== record.id)];
  await writeHistory(next);
}

async function patchHistory(id, patch) {
  const list = await readHistory();
  let touched = false;
  const next = list.map((item) => {
    if (item.id !== id) return item;
    touched = true;
    return { ...item, ...patch };
  });
  if (touched) await writeHistory(next);
}

/**
 * Start a download from a validated direct media URL.
 * @param {{url?:string, filename?:string, format?:string}} payload
 */
export async function startMediaDownload(payload) {
  const check = validateMediaUrl(payload && payload.url);
  if (!check.ok) return { success: false, error: check.error };

  const parsed = new URL(check.href);
  if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$|(^|\.)youtube-nocookie\.com$/i.test(parsed.hostname)) {
    return {
      success: false,
      error:
        'YouTube pages are not media files. FUTURE XY does not download protected YouTube streams; use the platform\u2019s official download options or paste a permitted direct media URL.'
    };
  }

  const ext = extensionFor(check.href) || safeExtension(payload && payload.format);
  const name = safeFilename(
    payload && payload.filename ? payload.filename : filenameFromUrl(check.href),
    'video'
  );
  const filename = `${FOLDER}/${name.toLowerCase().endsWith(`.${ext}`) ? name : `${name}.${ext}`}`;

  // Duplicate prevention: the same file already in flight must not be queued twice.
  try {
    const active = await chrome.downloads.search({ state: 'in_progress' });
    const key = targetKey(check.href);
    const duplicate = active.find((entry) => {
      if (targetKey(entry.url) === key) return true;
      return entry.finalUrl ? targetKey(entry.finalUrl) === key : false;
    });
    if (duplicate) {
      return {
        success: false,
        error: 'This file is already downloading. Wait for it to finish or cancel it first.'
      };
    }
  } catch (error) {
    /* if history can't be read, still let the user download */
  }

  let id;
  try {
    id = await chrome.downloads.download({
      url: check.href,
      filename,
      conflictAction: 'uniquify',
      // The floating download preferences can ask Chrome for a save dialog.
      saveAs: payload && payload.saveAs === true
    });
  } catch (error) {
    return { success: false, error: describeDownloadError(error) };
  }

  if (typeof id !== 'number') {
    return { success: false, error: 'Chrome did not start the download.' };
  }

  await remember({
    id,
    url: check.href,
    filename,
    format: ext,
    state: 'in_progress',
    size: 0,
    startedAt: Date.now(),
    updatedAt: Date.now()
  });

  return { success: true, data: { id, filename: filename.split('/').pop() } };
}

/**
 * Add a file the local engine saved to the same history list.
 * There is no chrome.downloads id for it, so it gets an "engine-" id and is rendered
 * without the browser-only Open/Show actions.
 */
export async function recordEngineDownload(payload) {
  const file = String(payload?.file || '');
  if (!file) return { success: false, data: null, error: 'The engine did not report a saved file.' };
  const entry = {
    id: `engine-${Date.now().toString(36)}`,
    engine: 'fxy',
    url: String(payload?.url || ''),
    filename: file,
    format: String(payload?.format || '').toLowerCase(),
    state: 'complete',
    size: Number(payload?.size) || 0,
    startedAt: Number(payload?.startedAt) || Date.now(),
    updatedAt: Date.now()
  };
  await remember(entry);
  return { success: true, data: entry, error: null };
}

function safeExtension(value) {
  const ext = String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return MEDIA_EXTENSIONS.includes(ext) ? ext : 'mp4';
}

export async function mediaDownloadStatus(id) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric)) return { success: false, error: 'That download id is not valid.' };
  let entry;
  try {
    [entry] = await chrome.downloads.search({ id: numeric });
  } catch (error) {
    return { success: false, error: 'Chrome could not report that download.' };
  }
  if (!entry) {
    return {
      success: false,
      error: 'That download is no longer in Chrome\u2019s list. It may have been removed from history.'
    };
  }
  const data = normalizeEntry(entry);
  if (data.state === 'complete') {
    await patchHistory(numeric, {
      state: 'complete',
      size: data.fileSize || data.totalBytes,
      filename: data.filename,
      updatedAt: Date.now()
    });
  } else if (data.state === 'interrupted') {
    await patchHistory(numeric, {
      state: 'interrupted',
      error: data.error,
      updatedAt: Date.now()
    });
  }
  return { success: true, data };
}

export async function cancelMediaDownload(id) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric)) return { success: false, error: 'That download id is not valid.' };
  try {
    await chrome.downloads.cancel(numeric);
  } catch (error) {
    return { success: false, error: 'Chrome could not cancel that download. It may already be finished.' };
  }
  await patchHistory(numeric, { state: 'cancelled', updatedAt: Date.now() });
  return { success: true, data: { id: numeric, cancelled: true } };
}

export async function downloadHistory() {
  const stored = await readHistory();
  const ids = stored.filter((item) => item.state === 'in_progress').map((item) => item.id);
  if (ids.length) {
    try {
      const live = await chrome.downloads.search({ id: ids });
      for (const entry of live) {
        const normalized = normalizeEntry(entry);
        const index = stored.findIndex((item) => item.id === entry.id);
        if (index === -1) continue;
        stored[index] = {
          ...stored[index],
          state: normalized.state,
          size: normalized.fileSize || normalized.totalBytes || stored[index].size,
          error: normalized.error,
          filename: normalized.filename || stored[index].filename
        };
      }
    } catch (error) {
      /* keep the stored snapshot */
    }
  }
  return {
    success: true,
    data: {
      items: stored.slice(0, MAX_HISTORY).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)),
      total: stored.length
    }
  };
}

export async function clearDownloadHistory() {
  await writeHistory([]);
  return { success: true, data: { cleared: true } };
}

/** Open a finished file with its default application (Chrome's own download entry). */
export async function openDownloadedFile(id) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric)) return { success: false, error: 'That download id is not valid.' };
  try {
    const [entry] = await chrome.downloads.search({ id: numeric });
    if (!entry || entry.state !== 'complete') {
      return { success: false, error: 'That file is not finished yet, so it cannot open.' };
    }
    if (entry.exists === false) {
      return { success: false, error: 'The file is no longer on disk. Download it again.' };
    }
    await chrome.downloads.open(numeric);
    return { success: true, data: { opened: numeric } };
  } catch (error) {
    return { success: false, error: 'Chrome could not open that file.' };
  }
}

/** Highlight the file in the system file manager. */
export async function showDownloadedFile(id) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric)) return { success: false, error: 'That download id is not valid.' };
  try {
    const [entry] = await chrome.downloads.search({ id: numeric });
    if (!entry) return { success: false, error: 'Chrome no longer lists that download.' };
    chrome.downloads.show(numeric);
    return { success: true, data: { shown: numeric } };
  } catch (error) {
    return { success: false, error: 'Chrome could not show that file in its folder.' };
  }
}

// Keep the stored snapshot honest when Chrome reports a change without anyone
// asking (the user cancels from Chrome's own download shelf, for instance).
if (globalThis.chrome?.downloads?.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    if (!delta || typeof delta.id !== 'number') return;
    if (!delta.state && !delta.error) return;
    (async () => {
      const list = await readHistory();
      if (!list.some((item) => item.id === delta.id)) return;
      if (delta.state) {
        await patchHistory(delta.id, {
          state: delta.state.current,
          error: delta.error ? delta.error.current : '',
          updatedAt: Date.now()
        });
      } else if (delta.error) {
        await patchHistory(delta.id, { error: delta.error.current, updatedAt: Date.now() });
      }
    })().catch(() => {});
  });
}
