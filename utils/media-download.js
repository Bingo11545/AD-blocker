/**
 * Download actions and the compact download area for the media player.
 *
 * The service worker owns every transfer (chrome.downloads), so a download keeps
 * going when the popup closes. This module only asks for a transfer, reads its real
 * progress, and renders it. It never touches the player: downloads and playback run
 * independently, and a track change cannot cancel a transfer.
 *
 * Speed is not part of Chrome's download API, so it is measured here from two
 * bytesReceived samples. When there is no second sample no speed is shown.
 */
import { sendRequest } from './messaging.js';

const FXY = globalThis.FXY;
const MSG = FXY.MSG;

const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'aac', 'opus', 'ogg', 'wav', 'flac'];
const VIDEO_EXTENSIONS = ['mp4', 'webm', 'm4v', 'mov', 'ogv', 'mkv'];
const MEDIA_EXTENSIONS = [...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS];
const POLL_MS = 1200;

export function extensionOf(url) {
  try {
    const match = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i);
    return match ? match[1].toLowerCase() : '';
  } catch (error) {
    return '';
  }
}

export function isDownloadableUrl(url) {
  return /^https?:\/\//i.test(String(url || '')) && MEDIA_EXTENSIONS.includes(extensionOf(url));
}

export function isYouTubeUrl(url) {
  try {
    return /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(new URL(url).hostname);
  } catch (error) {
    return false;
  }
}

export function isAudioFormat(format) {
  return AUDIO_EXTENSIONS.includes(String(format || '').toLowerCase());
}

export function typeLabel(format, kind) {
  const ext = String(format || '').toLowerCase();
  if (AUDIO_EXTENSIONS.includes(ext)) return `Audio · ${ext}`;
  if (VIDEO_EXTENSIONS.includes(ext)) return `Video · ${ext}`;
  return kind === 'audio' ? 'Audio' : kind === 'video' ? 'Video' : 'Media';
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSpeed(bytesPerSecond) {
  const value = Number(bytesPerSecond) || 0;
  if (!value) return '';
  if (value < 1024) return `${Math.round(value)} B/s`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB/s`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB/s`;
}

/** Start one transfer. The worker validates the URL and blocks duplicates by URL. */
export async function startDownload({ url, title = '', format = '', kind = '', saveAs = false }) {
  const clean = String(url || '').trim();
  if (!clean) return { success: false, error: 'There is no media link to download.' };
  if (isYouTubeUrl(clean)) {
    return {
      success: false,
      error:
        'YouTube does not authorize this extension to download its streams. Play the video here, or use an official YouTube download option.'
    };
  }
  if (!isDownloadableUrl(clean)) {
    return {
      success: false,
      error:
        'This source is not a direct media file. Chrome can save a link like .mp3, .mp4 or .webm; a streaming page needs its own download option.'
    };
  }
  const response = await sendRequest(
    MSG.DOWNLOAD_START,
    {
      url: clean,
      filename: title || '',
      format: format || extensionOf(clean),
      // The floating download preferences can ask Chrome for a save dialog.
      saveAs: saveAs === true
    },
    { timeout: 30_000 }
  );
  if (!response.success) return { success: false, error: response.error || 'The download could not start.' };
  return { success: true, data: response.data };
}

export async function cancelDownload(id) {
  const response = await sendRequest(MSG.DOWNLOAD_CANCEL, { id }, { timeout: 20_000 });
  return response.success ? { success: true } : { success: false, error: response.error };
}

export async function openDownload(id) {
  const response = await sendRequest(MSG.DOWNLOAD_OPEN, { id }, { timeout: 20_000 });
  return response.success ? { success: true } : { success: false, error: response.error };
}

export async function showDownload(id) {
  const response = await sendRequest(MSG.DOWNLOAD_SHOW, { id }, { timeout: 20_000 });
  return response.success ? { success: true } : { success: false, error: response.error };
}

/** Read the worker's history (it survives a popup close). */
export async function downloadItems() {
  const response = await sendRequest(MSG.DOWNLOAD_HISTORY, {}, { timeout: 20_000 });
  if (!response.success) return { success: false, items: [], error: response.error };
  const items = Array.isArray(response.data?.items) ? response.data.items : [];
  return { success: true, items, error: '' };
}

/**
 * Save a local library file through Chrome's download manager.
 * A blob URL belongs to this page, so the export starts while the popup is open.
 */
export async function exportLocalFile(localId, filename) {
  if (!localId) return { success: false, error: 'That local file is not available.' };
  let db;
  try {
    db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(FXY.PLAYER.DB_NAME, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const blob = await new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(FXY.PLAYER.DB_STORE, 'readonly');
        const request = tx.objectStore(FXY.PLAYER.DB_STORE).get(localId);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      } catch (error) {
        reject(error);
      }
    });
    if (!blob) return { success: false, error: 'That local file is no longer stored. Add it again.' };
    const name = String(filename || 'local-media').replace(/[\\/:*?"<>|]+/g, '-');
    const type = String(blob.type || '');
    const ext = MEDIA_EXTENSIONS.find((entry) => type.includes(entry)) || extensionOf(name) || 'bin';
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name.toLowerCase().endsWith(`.${ext}`) ? name : `${name}.${ext}`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch (error) {
        /* already released */
      }
    }, 20_000);
    return { success: true, data: { filename: anchor.download } };
  } catch (error) {
    return { success: false, error: (error && error.message) || 'The local file could not be exported.' };
  } finally {
    if (db) db.close();
  }
}

/**
 * Compact download area.
 * @param {{list?:HTMLElement, status?:HTMLElement, count?:HTMLElement,
 *          onToast?:Function, onChange?:Function, emptyText?:string}} config
 */
export function createDownloadCenter(config = {}) {
  const { list, status: statusLine, count, onToast } = config;
  const say = typeof onToast === 'function' ? onToast : () => {};
  const state = {
    items: [],
    error: '',
    timer: null,
    samples: new Map(),
    pending: new Set(),
    notified: new Set(),
    starting: false
  };

  function liveItem(item) {
    return { ...item };
  }

  function elapsedSinceSample(item, sample) {
    return Math.max(0.2, (Date.now() - sample.at) / 1000);
  }

  function notice(message, kind) {
    if (statusLine) {
      statusLine.textContent = message || '';
      statusLine.classList.toggle('error', kind === 'error');
      statusLine.classList.toggle('ok', kind === 'ok');
    }
  }

  function describe(item) {
    const parts = [];
    if (item.state === 'in_progress') {
      parts.push(`${item.percent || 0}%`);
      if (item.totalBytes) parts.push(`${formatBytes(item.bytesReceived)} of ${formatBytes(item.totalBytes)}`);
      const speed = formatSpeed(item.speed);
      if (speed) parts.push(speed);
    } else if (item.state === 'complete') {
      parts.push('Finished');
      if (item.size) parts.push(formatBytes(item.size));
      if (item.exists === false) parts.push('file missing');
    } else if (item.state === 'cancelled') {
      parts.push('Cancelled');
    } else if (item.state === 'interrupted') {
      parts.push('Failed');
      if (item.error) parts.push(item.error);
    } else {
      parts.push('Starting');
    }
    return parts.join(' · ');
  }

  function button(label, kind, handler) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = `btn small ${kind}`;
    element.textContent = label;
    element.addEventListener('click', async () => {
      if (state.pending.has(element)) return;
      state.pending.add(element);
      element.disabled = true;
      try {
        await handler();
      } finally {
        state.pending.delete(element);
        element.disabled = false;
      }
    });
    return element;
  }

  function render() {
    if (count) count.textContent = String(state.items.length);
    if (!list) {
      // Inline summary only: the newest job with real progress, else the newest job.
      const active = state.items.find((item) => item.state === 'in_progress');
      const item = active || state.items[0];
      if (!item) {
        if (statusLine && !statusLine.textContent) statusLine.textContent = 'No downloads yet.';
        return;
      }
      const name = String(item.filename || '').split(/[\\/]/).pop();
      notice(`${name ? `${name} · ` : ''}${describe(item)}`);
      return;
    }

    list.textContent = '';
    if (state.error) {
      notice(state.error, 'error');
      return;
    }
    if (!state.items.length) {
      const empty = document.createElement('li');
      empty.className = 'player-empty';
      empty.textContent = config.emptyText || 'No downloads yet. Use Download in the Music or Video player.';
      list.append(empty);
      notice('');
      return;
    }

    for (const item of state.items.slice(0, 12)) {
      const row = document.createElement('li');
      row.className = 'dl-row';
      row.classList.toggle('failed', item.state === 'interrupted');
      row.classList.toggle('done', item.state === 'complete');

      const copy = document.createElement('div');
      copy.className = 'dl-copy';
      const name = document.createElement('span');
      name.className = 'dl-name';
      name.textContent = String(item.filename || item.url || 'Media').split(/[\\/]/).pop();
      const meta = document.createElement('span');
      meta.className = 'dl-meta';
      meta.textContent = `${typeLabel(item.format || extensionOf(item.url), item.kind)} · ${describe(item)}`;
      copy.append(name, meta);

      const track = document.createElement('div');
      track.className = 'dl-track';
      const bar = document.createElement('span');
      bar.style.width = `${item.state === 'complete' ? 100 : Number(item.percent) || 0}%`;
      track.append(bar);

      row.append(copy, track);

      const actions = document.createElement('div');
      actions.className = 'dl-actions';
      if (item.state === 'in_progress') {
        actions.append(
          button('Cancel', 'ghost', async () => {
            const result = await cancelDownload(item.id);
            if (!result.success) say(result.error, 'error');
            await refresh();
          })
        );
      } else if (item.state === 'interrupted' || item.state === 'cancelled') {
        if (item.url && isDownloadableUrl(item.url)) {
          actions.append(
            button('Retry', 'ghost', async () => {
              const result = await startDownload({
                url: item.url,
                title: item.title || String(item.filename || '').split(/[\\/]/).pop(),
                format: item.format,
                kind: item.kind
              });
              if (!result.success) say(result.error, 'error');
              else say('Download started again.', 'ok');
              await refresh();
            })
          );
        }
      } else if (item.state === 'complete' && Number.isInteger(item.id)) {
        actions.append(
          button('Open', 'ghost', async () => {
            const result = await openDownload(item.id);
            if (!result.success) say(result.error, 'error');
          }),
          button('Folder', 'ghost', async () => {
            const result = await showDownload(item.id);
            if (!result.success) say(result.error, 'error');
          })
        );
      }
      if (actions.childNodes.length) row.append(actions);
      list.append(row);
    }
    notice('');
  }

  async function refresh() {
    const result = await downloadItems();
    if (!result.success) {
      state.error = result.error || 'The download list could not be read.';
      render();
      return state.items;
    }
    state.error = '';
    const items = result.items.map(liveItem);

    // Ask for live progress on every transfer that is still running.
    await Promise.all(
      items
        .filter((item) => item.state === 'in_progress' && Number.isInteger(item.id))
        .map(async (item) => {
          const response = await sendRequest(MSG.DOWNLOAD_STATUS, { id: item.id }, { timeout: 20_000 });
          if (!response.success) return;
          const live = response.data || {};
          const sample = state.samples.get(item.id);
          if (sample) {
            const seconds = elapsedSinceSample(item, sample);
            const delta = Number(live.bytesReceived) - sample.bytes;
            if (delta > 0) item.speed = delta / seconds;
          }
          state.samples.set(item.id, { bytes: Number(live.bytesReceived) || 0, at: Date.now() });
          item.percent = Number(live.percent) || 0;
          item.state = live.state === 'complete' ? 'complete' : live.state;
          item.bytesReceived = live.bytesReceived;
          item.totalBytes = live.totalBytes;
          item.error = live.error || '';
          item.filename = live.filename || item.filename;
          item.exists = live.exists;
          item.size = live.fileSize || live.totalBytes || item.size;
        })
    );

    for (const item of items) {
      if (item.state === 'complete' && !state.notified.has(item.id)) {
        state.notified.add(item.id);
        // Only announce a finish that happened while this popup was open.
        if (item.updatedAt && Date.now() - Number(item.updatedAt) < 5 * 60 * 1000) {
          say(`Download finished: ${String(item.filename || '').split(/[\\/]/).pop()}`, 'ok');
        }
      }
    }

    state.items = items;
    render();
    if (typeof config.onChange === 'function') config.onChange(items);
    schedule();
    return items;
  }

  function schedule() {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    const active = state.items.some((item) => item.state === 'in_progress');
    if (!active) return;
    state.timer = setTimeout(() => {
      void refresh();
    }, POLL_MS);
  }

  /** One user click: guard against double starts, then render the new job. */
  async function start(payload) {
    if (state.starting) return { success: false, error: 'A download is already starting.' };
    state.starting = true;
    try {
      const result = await startDownload(payload);
      if (result.success) {
        state.samples.delete(result.data?.id);
        say(`Downloading ${result.data?.filename || 'the file'}…`, 'ok');
        await refresh();
      } else {
        say(result.error, 'error');
      }
      return result;
    } finally {
      state.starting = false;
    }
  }

  function destroy() {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
  }

  void refresh();

  return {
    refresh,
    start,
    destroy,
    render,
    get items() {
      return state.items;
    }
  };
}
