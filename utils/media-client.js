/**
 * FUTURE XY - shared downloader client.
 *
 * Two surfaces use this module: the popup's Video Downloader view and the full
 * video/video.html page. One implementation means paste/detect/quality/download
 * cannot drift between them.
 *
 * Two download paths exist, and the UI never blurs them:
 *
 *   1. Direct media files  -> the service worker -> chrome.downloads.download()
 *   2. Platform pages      -> the optional local FUTURE XY Download Engine
 *                             (native messaging, user-installed, yt-dlp based)
 *
 * Message contract: every call resolves (never rejects) with
 *     { success: true, data: ... }  or  { success: false, error: 'readable text' }
 * and a hard timeout, so a sleeping worker or a missing engine can never leave the
 * UI spinning. Chrome's own wording is never shown.
 */

import { resolveDownload, startOption as startSharedOption } from './download-service.js';

const MSG = globalThis.FXY?.MSG || {};

const TRANSIENT = /message port closed|receiving end does not exist|could not establish|extension context invalidated|background worker is unavailable/i;

function describeChannelError(message) {
  const text = String(message || '');
  if (/extension context invalidated/i.test(text)) {
    return 'The extension was reloaded. Close and reopen this page, then try again.';
  }
  if (TRANSIENT.test(text) || !text) {
    return 'The extension background worker did not answer. Try again — if it keeps happening, reload FUTURE XY on chrome://extensions.';
  }
  return text;
}

/**
 * Send a message and always resolve a structured result.
 * @param {string} type
 * @param {object} payload
 * @param {{timeout?:number, attempt?:number}} options
 */
export function mediaRequest(type, payload = {}, options = {}) {
  const timeout = Number(options.timeout) || 15_000;
  const attempt = Number(options.attempt) || 0;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      finish({
        success: false,
        error: 'The extension did not answer in time. Try again, or reload FUTURE XY on chrome://extensions.'
      });
    }, timeout);

    try {
      chrome.runtime.sendMessage({ type, payload }, (response) => {
        if (settled) return;
        const error = chrome.runtime.lastError;
        if (error) {
          const message = error.message || '';
          if (TRANSIENT.test(message) && attempt < 1) {
            clearTimeout(timer);
            settled = true;
            setTimeout(() => {
              resolve(mediaRequest(type, payload, { timeout, attempt: attempt + 1 }));
            }, 320);
            return;
          }
          finish({ success: false, error: describeChannelError(message) });
          return;
        }
        if (!response) {
          finish({ success: false, error: 'The extension returned an empty response. Try again.' });
          return;
        }
        if (response.ok === false) {
          finish({ success: false, error: describeChannelError(response.error) });
          return;
        }
        const data = response.data;
        if (data && typeof data === 'object' && typeof data.success === 'boolean') {
          finish(data);
          return;
        }
        finish({ success: true, data });
      });
    } catch (error) {
      finish({ success: false, error: describeChannelError(error?.message) });
    }
  });
}

// ------------------------------------------------------------------- engine ----

let engineCache = { at: 0, value: null };

/** Cached engine status (30 s) so opening a view is not a native round trip each time. */
export async function engineStatus(force = false) {
  if (!force && engineCache.value && Date.now() - engineCache.at < 30_000) return engineCache.value;
  const response = await mediaRequest(MSG.ENGINE_STATUS, {}, { timeout: 30_000 });
  const value = response.success
    ? { available: true, ...response.data }
    : {
        available: false,
        ready: false,
        canYouTube: false,
        canMerge: false,
        components: null,
        code: response.code || '',
        error: response.error || 'The local engine did not answer.'
      };
  engineCache = { at: Date.now(), value };
  return value;
}

// ------------------------------------------------------------------ format ----

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (!value) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatDuration(seconds) {
  const value = Math.round(Number(seconds) || 0);
  if (!value) return '';
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const rest = value % 60;
  if (hours) return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

export function truncateMiddle(value, max = 52) {
  const text = String(value || '');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 12)}…${text.slice(-10)}`;
}

export function describeDownloadError(code) {
  const value = String(code || '').toUpperCase();
  if (!value) return 'unknown error';
  const map = {
    USER_CANCELED: 'cancelled',
    NETWORK_FAILED: 'network error',
    NETWORK_TIMEOUT: 'network timeout',
    NETWORK_DISCONNECTED: 'network disconnected',
    SERVER_FAILED: 'the server failed',
    SERVER_FORBIDDEN: 'the server refused the download',
    SERVER_UNAUTHORIZED: 'the server needs a sign-in',
    SERVER_BAD_CONTENT: 'the server sent unexpected content',
    SERVER_CERT_PROBLEM: 'the server certificate is invalid',
    FILE_NO_SPACE: 'not enough disk space',
    FILE_ACCESS_DENIED: 'Chrome could not write the file',
    FILE_NAME_TOO_LONG: 'the file name is too long',
    FILE_TOO_LARGE: 'the file is too large for this system',
    FILE_BLOCKED: 'Chrome blocked the file for security reasons',
    FILE_SECURITY_CHECK_FAILED: 'Chrome\u2019s security check failed',
    FILE_MISSING: 'the file is missing',
    USER_SHUTDOWN: 'Chrome shut down during the download',
    CRASH: 'the browser crashed during the download'
  };
  return map[value] || value.replace(/_/g, ' ').toLowerCase();
}

/**
 * Ask the browser to decode the file's metadata. This is the only honest source
 * for resolution and duration on a direct file; nothing is invented when it fails.
 */
export function readMediaMetadata(url, { timeout = 9000 } = {}) {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || !url) {
      resolve(null);
      return;
    }
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        video.removeAttribute('src');
        video.load();
      } catch (error) {
        /* element already detached */
      }
      resolve(value);
    };

    const timer = setTimeout(() => finish(null), timeout);

    video.addEventListener('loadedmetadata', () => {
      const height = Number(video.videoHeight) || 0;
      const width = Number(video.videoWidth) || 0;
      const duration = Number.isFinite(video.duration) ? Number(video.duration) : 0;
      if (!height && !width && !duration) {
        finish(null);
        return;
      }
      finish({ width, height, duration });
    });
    video.addEventListener('error', () => finish(null));

    try {
      video.src = url;
    } catch (error) {
      finish(null);
    }
  });
}

export function qualityLabel(quality, result) {
  if (quality?.label) return quality.label;
  const format = String(quality?.format || result?.format || '').toUpperCase();
  const resolution = quality?.height ? `${quality.height}p` : '';
  const size = formatBytes(quality?.size || 0);
  const parts = [];
  if (resolution) parts.push(resolution);
  else parts.push('Original quality');
  if (format) parts.push(format);
  if (size) parts.push(size);
  return parts.join(' · ');
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Wire a paste/detect/quality/download surface.
 *
 * @param {object} config element references plus hooks:
 *   input, pasteBtn, detectBtn, downloadBtn, clearBtn, cancelBtn, qualitySelect,
 *   qualityField, qualityHint, info, notice, statusWrap, bar, pct,
 *   engineBar, engineCheck, engineDir, engineFolder,
 *   onToast, onStarted, onFinished
 */
export function createPasteDownloader(config) {
  const {
    input,
    pasteBtn,
    detectBtn,
    downloadBtn,
    clearBtn,
    cancelBtn,
    qualitySelect,
    qualityField,
    qualityHint,
    info,
    notice,
    statusWrap,
    bar,
    pct,
    engineBar,
    engineDetails,
    engineCheck,
    engineDir,
    engineFolder,
    onToast,
    onStarted,
    onFinished
  } = config;

  const INSTALLER_URL = globalThis.FXY?.ENGINE_INSTALLER_URL || '';

  const state = {
    result: null,
    qualities: [],
    busy: false,
    downloadId: null,
    engineJobId: null,
    engine: null,
    pollTimer: null,
    metaToken: 0
  };

  const toast = (message, kind) => {
    if (typeof onToast === 'function') onToast(message, kind);
  };

  function setNotice(text, tone = '') {
    if (!notice) return;
    notice.textContent = text || '';
    notice.classList.toggle('hidden', !text);
    notice.classList.remove('error', 'ok', 'warn');
    if (tone) notice.classList.add(tone);
  }

  function engineComponents(status) {
    const source = status.components || null;
    return [
      {
        label: 'Node.js',
        available: source ? Boolean(source.node?.available) : Boolean(status.available),
        version: source?.node?.version || status.node || '',
        required: true
      },
      {
        label: 'yt-dlp',
        available: source ? Boolean(source.ytDlp?.available) : Boolean(status.canYouTube),
        version: source?.ytDlp?.version || '',
        required: true
      },
      {
        label: 'FFmpeg',
        available: source ? Boolean(source.ffmpeg?.available) : Boolean(status.canMerge),
        version: source?.ffmpeg?.version || '',
        required: true
      },
      {
        label: 'FFprobe',
        available: source ? Boolean(source.ffprobe?.available) : Boolean(status.canMerge),
        version: source?.ffprobe?.version || '',
        required: true
      }
    ];
  }

  function renderEngine(status) {
    state.engine = status;
    const available = Boolean(status.available);
    const components = engineComponents(status);
    const missing = available ? components.filter((item) => item.required && !item.available).map((item) => item.label) : [];
    const ready = available && missing.length === 0;

    if (engineBar) {
      if (ready) {
        engineBar.textContent = 'Local engine ready';
        engineBar.className = 'engine-bar ok';
      } else if (available) {
        engineBar.textContent = `Local engine connected, but installation is incomplete: ${missing.join(', ')} missing`;
        engineBar.className = 'engine-bar warn';
      } else {
        engineBar.textContent = status.error || 'Local engine is not available.';
        engineBar.className = 'engine-bar warn';
      }
    }
    if (engineFolder) {
      engineFolder.textContent = status.available && status.downloadDir ? status.downloadDir : '';
    }
    if (engineDetails) {
      engineDetails.textContent = '';
      engineDetails.classList.toggle('hidden', ready);
      if (!ready) {
        if (available) {
          const list = el('ul', 'engine-components');
          for (const item of components) {
            const row = el('li', `engine-component ${item.available ? 'ok' : 'missing'}`);
            row.append(el('span', 'engine-component-name', item.label));
            row.append(
              el(
                'span',
                'engine-component-state',
                item.available
                  ? `Installed${item.version ? ` · ${item.version}` : ''}`
                  : 'Missing — run the FUTURE XY Windows installer'
              )
            );
            list.append(row);
          }
          engineDetails.append(list);
        }
        const guide = el('p', 'engine-guide');
        guide.textContent = available
          ? `Missing components: ${missing.join(', ')}. The FUTURE XY Download Engine is installed separately on Windows. The extension never installs software by itself.`
          : 'The FUTURE XY Download Engine is a separate Windows installation. The extension does not install software by itself. Run the installer on this PC, then restart Chrome or reload FUTURE XY.';
        engineDetails.append(guide);
        if (INSTALLER_URL) {
          const link = document.createElement('a');
          link.className = 'engine-install-link';
          link.href = INSTALLER_URL;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = 'Open the FUTURE XY Windows installer page';
          engineDetails.append(link);
        }
        engineDetails.append(
          el(
            'p',
            'engine-guide-note',
            'After installation, Chrome may need a restart or the extension needs a reload. Then press Check engine to reconnect.'
          )
        );
      }
    }
  }

  async function refreshEngine(force = false) {
    if (engineBar && force) {
      engineBar.textContent = 'Checking the local engine…';
      engineBar.className = 'engine-bar';
    }
    const status = await engineStatus(force);
    renderEngine(status);
    return status;
  }

  function updateDownloadLabel() {
    if (!downloadBtn) return;
    const selected =
      state.qualities.find((quality) => quality.id === qualitySelect?.value) || state.qualities[0] || null;
    const audio = selected && (selected.kind === 'audio' || /^audio\b/i.test(String(selected.label || '')));
    downloadBtn.textContent = audio ? 'Download audio' : 'Download video';
  }

  function setBusy(busy) {
    state.busy = busy;
    if (busy) {
      if (detectBtn) detectBtn.disabled = true;
      if (pasteBtn) pasteBtn.disabled = true;
      if (downloadBtn) downloadBtn.disabled = true;
      if (input) input.disabled = true;
    } else {
      if (detectBtn) detectBtn.disabled = false;
      if (pasteBtn) pasteBtn.disabled = false;
      if (input) input.disabled = false;
      if (downloadBtn) downloadBtn.disabled = !canDownload();
    }
  }

  function canDownload() {
    return Boolean(state.result && state.result.downloadable && state.qualities.length);
  }

  function resetResult() {
    state.result = null;
    state.qualities = [];
    state.metaToken += 1;
    if (info) {
      info.textContent = '';
      info.classList.add('hidden');
    }
    if (qualitySelect) qualitySelect.textContent = '';
    if (qualityField) qualityField.classList.add('hidden');
    if (qualityHint) qualityHint.textContent = '';
    if (downloadBtn) {
      downloadBtn.disabled = true;
      downloadBtn.textContent = 'Download video';
    }
  }

  function stopStatus() {
    if (statusWrap) statusWrap.classList.add('hidden');
    if (bar) bar.style.width = '0%';
    if (pct) pct.textContent = '0%';
    if (cancelBtn) cancelBtn.classList.add('hidden');
  }

  function paintStatus(entry) {
    if (statusWrap) statusWrap.classList.remove('hidden');
    const percent = Number(entry?.percent) || 0;
    if (bar) {
      bar.style.width = `${entry?.state === 'complete' ? 100 : percent}%`;
      bar.classList.toggle('error', entry?.state === 'interrupted');
    }
    if (pct) {
      pct.classList.toggle('error', entry?.state === 'interrupted');
      if (entry?.state === 'interrupted') {
        pct.textContent = `Failed · ${describeDownloadError(entry.error) === entry.error ? entry.error : describeDownloadError(entry.error)}`;
      } else if (entry?.state === 'complete') {
        const size = formatBytes(entry.fileSize || entry.totalBytes);
        pct.textContent = size ? `Complete · ${size}` : 'Complete';
      } else if (entry?.state === 'cancelled') {
        pct.textContent = 'Cancelled';
      } else {
        const size = formatBytes(entry?.bytesReceived);
        pct.textContent = (entry?.totalBytes ? `${percent}%` : 'Downloading…') + (size ? ` · ${size}` : '');
      }
    }
    if (cancelBtn) {
      cancelBtn.classList.toggle('hidden', !(entry?.state === 'in_progress'));
    }
  }

  function infoRow(label, value, options = {}) {
    const row = el('div', 'probe-row');
    row.append(el('span', 'probe-label', label));
    if (options.link) {
      const anchor = document.createElement('a');
      anchor.className = 'probe-value probe-link';
      anchor.href = options.link;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = options.text || options.link;
      anchor.title = options.link;
      row.append(anchor);
    } else {
      const strong = el('span', 'probe-value', value);
      if (options.muted) strong.classList.add('muted');
      row.append(strong);
    }
    return row;
  }

  function renderInfo(result) {
    if (!info) return;
    info.textContent = '';

    if (result.thumbnail && /^https?:\/\//i.test(result.thumbnail)) {
      const thumb = document.createElement('img');
      thumb.className = 'probe-thumb';
      thumb.src = result.thumbnail;
      thumb.alt = '';
      thumb.referrerPolicy = 'no-referrer';
      thumb.addEventListener('error', () => thumb.remove());
      info.append(thumb);
    }

    const isPlatform = result.platform === 'youtube';
    info.append(infoRow('Title', result.title || 'Unknown'));
    if (result.channel) info.append(infoRow('Channel', result.channel));

    if (isPlatform) {
      info.append(
        infoRow('Duration', result.duration ? formatDuration(result.duration) : 'Unknown', {
          muted: !result.duration
        }),
        infoRow(
          'Formats',
          result.qualities.length ? `${result.qualities.length} available` : 'Not detected yet',
          { muted: !result.qualities.length }
        )
      );
    } else {
      const format =
        result.kind === 'audio'
          ? `${String(result.format || '').toUpperCase()} (audio only)`
          : result.format
            ? String(result.format).toUpperCase()
            : 'Unknown';
      info.append(
        infoRow('Format', format, { muted: !result.format }),
        infoRow(
          'Resolution',
          result.width && result.height ? `${result.width} × ${result.height}` : 'Unknown',
          { muted: !(result.width && result.height) }
        ),
        infoRow('Duration', result.duration ? formatDuration(result.duration) : 'Unknown', {
          muted: !result.duration
        }),
        infoRow('File size', result.size ? formatBytes(result.size) : 'Unknown', { muted: !result.size })
      );
    }

    info.append(
      infoRow('Source', '', {
        link: /^https?:\/\//i.test(result.finalUrl || result.url) ? result.finalUrl || result.url : '',
        text: truncateMiddle(result.finalUrl || result.url)
      }),
      infoRow(
        'Availability',
        result.downloadable
          ? result.formatSource === 'engine'
            ? 'Available through the local engine'
            : 'Direct download available'
          : result.engineRequired
            ? 'Local engine required'
            : result.platform
              ? 'Not available — protected platform stream'
              : 'Not a directly downloadable media file'
      )
    );

    if (result.redirect) {
      info.append(infoRow('Redirected to', '', { link: result.redirect, text: truncateMiddle(result.redirect) }));
    }

    for (const link of Array.isArray(result.links) ? result.links : []) {
      if (!/^https?:\/\//i.test(link.url || '')) continue;
      const row = el('div', 'probe-row');
      row.append(el('span', 'probe-label', ''));
      const anchor = document.createElement('a');
      anchor.className = 'probe-value probe-link';
      anchor.href = link.url;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = link.label || link.url;
      row.append(anchor);
      info.append(row);
    }

    info.classList.remove('hidden');
  }

  function renderQualities(result) {
    const qualities = (Array.isArray(result.qualities) ? result.qualities : [])
      .slice()
      .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0) || (Number(b.size) || 0) - (Number(a.size) || 0));

    const previous = qualitySelect ? qualitySelect.value : '';
    state.qualities = qualities;

    if (qualitySelect) {
      qualitySelect.textContent = '';
      qualities.forEach((quality) => {
        const option = document.createElement('option');
        option.value = quality.id;
        option.textContent = qualityLabel(quality, result);
        qualitySelect.append(option);
      });
      if (qualities.some((quality) => quality.id === previous)) qualitySelect.value = previous;
    }

    if (qualityField) qualityField.classList.toggle('hidden', !qualities.length);

    if (qualityHint) {
      if (!qualities.length) qualityHint.textContent = '';
      else if (qualities.length === 1) {
        qualityHint.textContent =
          result.formatSource === 'engine'
            ? 'The local engine reports one downloadable format for this video.'
            : 'This URL exposes a single source, so there is no alternative resolution to select.';
      } else {
        qualityHint.textContent = 'Only the formats the source actually provides are listed.';
      }
    }

    if (downloadBtn) downloadBtn.disabled = !canDownload();
    updateDownloadLabel();
  }

  async function measure(result) {
    const token = ++state.metaToken;
    const meta = await readMediaMetadata(result.finalUrl || result.url, { timeout: 9000 });
    if (!meta || token !== state.metaToken || state.result !== result) return;

    if (meta.width && meta.height) {
      result.width = meta.width;
      result.height = meta.height;
    }
    if (meta.duration) {
      result.duration = meta.duration;
      result.durationText = formatDuration(meta.duration);
    }

    if (meta.height) {
      for (const quality of state.qualities) {
        if (!quality.height) quality.height = meta.height;
        if (!quality.width) quality.width = meta.width;
      }
      renderQualities(result);
    }
    renderInfo(result);
  }

  /** Ask the shared download service for the real formats of a platform video. */
  function applyResolved(result, data) {
    if (data.title) result.title = data.title;
    if (data.author) result.channel = data.author;
    if (data.duration) {
      result.duration = data.duration;
      result.durationText = formatDuration(data.duration);
    }
    if (data.thumbnail) result.thumbnail = data.thumbnail;
    result.qualities = (Array.isArray(data.options) ? data.options : []).map((option) => ({ ...option }));
    result.downloadable = result.qualities.length > 0;
    result.formatSource = result.qualities.length ? 'engine' : 'none';
    result.status = result.qualities.length ? 'formats' : 'no-formats';
  }

  async function resolvePlatform(result) {
    const status = await refreshEngine(true);
    if (!status.available) {
      setNotice(
        `${result.notice || ''} The local engine is not installed, so no formats can be listed. Run the FUTURE XY Windows installer shown below, then press Check engine.`.trim(),
        'warn'
      );
      return;
    }
    if (!status.canYouTube) {
      setNotice(
        'The local engine is running, but yt-dlp was not found. Run the FUTURE XY Windows installer again to add yt-dlp (and FFmpeg/FFprobe for merged audio), then press Detect again.',
        'warn'
      );
      return;
    }

    setNotice('The local engine is reading the available formats…');
    // Same call the player and the floating circle use, so the option list cannot drift.
    const resolved = await resolveDownload(result.watchUrl || result.url);
    if (resolved.data) applyResolved(result, resolved.data);
    renderInfo(result);
    renderQualities(result);

    if (!resolved.success) {
      setNotice(resolved.error || 'The local engine could not read this video.', 'warn');
      return;
    }
    setNotice(
      `The local engine reports ${result.qualities.length} downloadable format${result.qualities.length === 1 ? '' : 's'}. Choose one and download.`,
      'ok'
    );
  }

  async function detect() {
    if (state.busy) return;
    const raw = input ? input.value.trim() : '';
    if (!raw) {
      setNotice('Paste a video link first.', 'error');
      toast('Paste a video link first.', 'error');
      if (input) input.focus();
      return;
    }

    stopPolling();
    state.downloadId = null;
    state.engineJobId = null;
    stopStatus();
    resetResult();
    setBusy(true);
    setNotice('Checking the link…');

    const response = await mediaRequest(MSG.MEDIA_PROBE, { url: raw }, { timeout: 25_000 });

    if (!response.success) {
      setBusy(false);
      setNotice(response.error || 'The link could not be checked.', 'error');
      toast(response.error || 'The link could not be checked.', 'error');
      return;
    }

    const result = response.data || {};
    state.result = result;
    renderInfo(result);
    renderQualities(result);

    if (result.platform === 'youtube') {
      await resolvePlatform(result);
      setBusy(false);
      return;
    }

    setBusy(false);

    if (result.downloadable) {
      setNotice(result.notice || 'Direct media file detected. Choose a quality and download.', result.notice ? 'warn' : 'ok');
      if (result.kind !== 'audio') measure(result);
    } else {
      setNotice(result.notice || 'This link is not a directly downloadable video.', 'warn');
    }
  }

  async function downloadWithEngine(result, quality) {
    if (downloadBtn) downloadBtn.disabled = true;
    stopStatus();
    setNotice('Asking the local engine to start the download…');

    const response = await startSharedOption(
      {
        platform: result.platform,
        watchUrl: result.watchUrl,
        url: result.url,
        title: result.title,
        options: [quality]
      },
      quality
    );

    if (!response.success) {
      if (downloadBtn) downloadBtn.disabled = false;
      setNotice(response.error || 'The local engine could not start the download.', 'error');
      toast(response.error || 'The local engine could not start the download.', 'error');
      return;
    }

    state.engineJobId = response.data.jobId;
    if (response.data.duplicate) {
      setNotice('That video is already downloading. Its progress is shown in the download list.', 'warn');
    } else {
      setNotice(
        `Saving to ${response.data.folder || state.engine?.downloadDir || 'your download folder'}. You can close this popup — the download continues in the background.`,
        'ok'
      );
    }
    paintStatus({ state: 'in_progress', percent: 0, totalBytes: 0, bytesReceived: 0 });
    if (typeof onStarted === 'function') onStarted(response.data);
    startPolling();
  }

  async function download() {
    const quality = state.qualities.find((item) => item.id === qualitySelect?.value) || state.qualities[0];
    const result = state.result;
    if (!result || !result.downloadable || !quality) {
      setNotice('Detect a downloadable media link first.', 'error');
      return;
    }

    if (quality.source === 'engine') {
      await downloadWithEngine(result, quality);
      return;
    }

    if (downloadBtn) downloadBtn.disabled = true;
    stopStatus();
    setNotice('Starting the download…');

    const response = await startSharedOption(
      {
        platform: '',
        url: quality.url || result.finalUrl || result.url,
        title: result.title,
        filename: result.filename || result.title,
        options: [quality]
      },
      quality
    );

    if (!response.success) {
      if (downloadBtn) downloadBtn.disabled = false;
      setNotice(response.error || 'The download could not be started.', 'error');
      toast(response.error || 'The download could not be started.', 'error');
      return;
    }

    state.downloadId = response.data.id;
    setNotice('Saving to your Downloads folder in “FUTURE XY”.', 'ok');
    paintStatus({ state: 'in_progress', percent: 0, totalBytes: 0, bytesReceived: 0 });
    if (typeof onStarted === 'function') onStarted(response.data);
    startPolling();
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function paintEngine(job) {
    paintStatus({
      state:
        job.status === 'completed'
          ? 'complete'
          : job.status === 'failed'
            ? 'interrupted'
            : job.status === 'cancelled'
              ? 'cancelled'
              : 'in_progress',
      percent: job.percent,
      bytesReceived: job.bytesReceived,
      totalBytes: job.totalBytes,
      fileSize: job.fileSize || job.totalBytes,
      error: job.error
    });
  }

  async function pollTick() {
    if (state.engineJobId) {
      const response = await mediaRequest(MSG.ENGINE_JOB, { jobId: state.engineJobId });
      if (!response.success) {
        stopPolling();
        state.engineJobId = null;
        paintStatus({ state: 'interrupted', error: '', percent: 0 });
        setNotice(response.error || 'The engine job could not be read.', 'error');
        if (downloadBtn) downloadBtn.disabled = false;
        return;
      }
      const job = response.data;
      paintEngine(job);
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        stopPolling();
        state.engineJobId = null;
        if (downloadBtn) downloadBtn.disabled = !canDownload();
        if (job.status === 'completed') {
          setNotice(`Saved ${job.outputFilename || 'the file'} to ${job.outputFolder || 'your download folder'}.`, 'ok');
          toast(`Download complete${job.outputFilename ? `: ${job.outputFilename}` : ''}`, 'ok');
          // Engine downloads have no chrome.downloads entry, so they are added to the
          // shared history explicitly.
          await mediaRequest(MSG.ENGINE_RECORD, {
            file: job.finalPath,
            size: job.fileSize || job.totalBytes,
            url: state.result?.watchUrl || state.result?.url || '',
            format: state.qualities[0]?.format || '',
            startedAt: job.startedAt || Date.now()
          });
        } else if (job.status === 'failed') {
          setNotice(job.error || 'The local engine could not finish the download.', 'error');
          toast(job.error || 'The local engine could not finish the download.', 'error');
        } else {
          setNotice('Download cancelled.', 'warn');
        }
        if (typeof onFinished === 'function') onFinished(job);
      }
      return;
    }

    if (!state.downloadId) return;
    const response = await mediaRequest(MSG.DOWNLOAD_STATUS, { id: state.downloadId });
    if (!response.success) {
      stopPolling();
      paintStatus({ state: 'interrupted', error: '', percent: 0 });
      setNotice(response.error || 'The download status could not be read.', 'error');
      if (downloadBtn) downloadBtn.disabled = false;
      return;
    }
    const entry = response.data;
    paintStatus(entry);
    if (entry.state === 'complete' || entry.state === 'interrupted' || entry.state === 'cancelled') {
      stopPolling();
      state.downloadId = null;
      if (downloadBtn) downloadBtn.disabled = !canDownload();
      if (entry.state === 'complete') {
        const name = String(entry.filename || '').split(/[\\/]/).pop();
        setNotice(`Saved${name ? ` ${name}` : ''} to your Downloads folder.`, 'ok');
        toast(`Download complete${name ? `: ${name}` : ''}`, 'ok');
      } else if (entry.state === 'interrupted') {
        const reason = describeDownloadError(entry.error);
        setNotice(`The download failed: ${reason}.`, 'error');
        toast(`Download failed: ${reason}`, 'error');
      }
      if (typeof onFinished === 'function') onFinished(entry);
    }
  }

  function startPolling() {
    stopPolling();
    pollTick();
    state.pollTimer = setInterval(pollTick, 700);
  }

  async function cancel() {
    if (state.engineJobId) {
      const response = await mediaRequest(MSG.ENGINE_CANCEL, { jobId: state.engineJobId });
      if (!response.success) {
        toast(response.error || 'The engine could not cancel that download.', 'error');
        return;
      }
      stopPolling();
      state.engineJobId = null;
      paintStatus({ state: 'cancelled', percent: 0 });
      setNotice('Download cancelled.', 'warn');
      if (downloadBtn) downloadBtn.disabled = !canDownload();
      return;
    }

    if (!state.downloadId) return;
    const response = await mediaRequest(MSG.DOWNLOAD_CANCEL, { id: state.downloadId });
    if (!response.success) {
      toast(response.error || 'The download could not be cancelled.', 'error');
      return;
    }
    stopPolling();
    state.downloadId = null;
    paintStatus({ state: 'cancelled', percent: 0 });
    setNotice('Download cancelled.', 'warn');
    if (downloadBtn) downloadBtn.disabled = !canDownload();
  }

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      const value = String(text || '').trim();
      if (!value) {
        toast('The clipboard is empty.', 'error');
        return;
      }
      if (!/^https?:\/\//i.test(value)) {
        toast('The clipboard does not contain an http(s) link.', 'error');
        return;
      }
      if (input) input.value = value;
      await detect();
    } catch (error) {
      toast('Chrome blocked clipboard access. Paste with Ctrl+V instead.', 'error');
      if (input) input.focus();
    }
  }

  function clear() {
    stopPolling();
    state.downloadId = null;
    state.engineJobId = null;
    if (input) input.value = '';
    resetResult();
    stopStatus();
    setNotice('');
    if (downloadBtn) downloadBtn.disabled = true;
    if (input) input.focus();
  }

  if (detectBtn) detectBtn.addEventListener('click', () => detect());
  if (pasteBtn) pasteBtn.addEventListener('click', () => pasteFromClipboard());
  if (downloadBtn) downloadBtn.addEventListener('click', () => download());
  if (cancelBtn) cancelBtn.addEventListener('click', () => cancel());
  if (clearBtn) clearBtn.addEventListener('click', () => clear());
  if (engineCheck) engineCheck.addEventListener('click', () => refreshEngine(true));
  if (qualitySelect) qualitySelect.addEventListener('change', updateDownloadLabel);
  if (engineDir) {
    engineDir.addEventListener('click', async () => {
      engineDir.disabled = true;
      const response = await mediaRequest(MSG.ENGINE_CHOOSE_DIR, {}, { timeout: 200_000 });
      engineDir.disabled = false;
      if (!response.success) {
        toast(response.error || 'A folder could not be chosen.', 'error');
        return;
      }
      const status = await refreshEngine(true);
      toast(`Downloads will be saved to ${status.downloadDir || response.data.downloadDir}`, 'ok');
    });
  }
  if (input) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        detect();
      }
    });
  }

  // Check the engine and every component as soon as the surface opens.
  refreshEngine(true).catch(() => {});

  return { detect, download, cancel, clear, refreshEngine, state };
}

// ------------------------------------------------------------- job history ----

/**
 * Background downloads live in the engine's on-disk job database, not in this page.
 * These helpers read that database so reopening the popup shows what is still running,
 * what finished and where the file actually is.
 */
const ENGINE_ACTIVE = new Set(['queued', 'starting', 'downloading', 'processing', 'merging']);

function formatSpeed(bytesPerSecond) {
  const value = Number(bytesPerSecond) || 0;
  if (!value) return '';
  return `${formatBytes(value)}/s`;
}

function formatEta(seconds) {
  const value = Math.round(Number(seconds) || 0);
  if (!value) return '';
  if (value < 60) return `${value}s left`;
  if (value < 3600) return `${Math.floor(value / 60)}m ${value % 60}s left`;
  return `${Math.floor(value / 3600)}h ${Math.floor((value % 3600) / 60)}m left`;
}

export async function engineJobs() {
  const response = await mediaRequest(MSG.ENGINE_JOBS, {}, { timeout: 25_000 });
  if (!response.success) return { success: false, jobs: [], error: response.error };
  return { success: true, jobs: Array.isArray(response.data?.items) ? response.data.items : [], error: null };
}

export async function cancelEngineJob(jobId) {
  return mediaRequest(MSG.ENGINE_CANCEL, { jobId }, { timeout: 25_000 });
}

export async function retryEngineJob(jobId) {
  return mediaRequest(MSG.ENGINE_RETRY, { jobId }, { timeout: 25_000 });
}

export async function openEnginePath(path, mode = 'file') {
  const type = mode === 'folder' ? MSG.ENGINE_OPEN_FOLDER : MSG.ENGINE_OPEN_FILE;
  return mediaRequest(type, { path }, { timeout: 15_000 });
}

/**
 * Render the background download list. It is the same in the popup and on the
 * downloader page, and it is read from disk every time, so nothing is lost when the
 * popup closes.
 *
 * @param {{list:HTMLElement, status?:HTMLElement, onToast?:Function, onChange?:Function}} config
 */
export function createDownloadJobsPanel(config = {}) {
  const { list, status: statusLine, onToast, onChange } = config;
  const state = { jobs: [], timer: null, error: '', pending: new Set() };

  function say(message, kind) {
    if (typeof onToast === 'function') onToast(message, kind);
  }

  function jobName(job) {
    if (job.outputFilename) return job.outputFilename;
    if (job.title) return job.title;
    const tail = String(job.url || '').split(/[\\/]/).pop();
    return tail || 'Video';
  }

  function stageLabel(job) {
    switch (job.status) {
      case 'queued':
        return 'Queued';
      case 'starting':
        return 'Starting';
      case 'downloading':
        return 'Downloading';
      case 'processing':
        return 'Processing';
      case 'merging':
        return 'Merging audio and video';
      case 'completed':
        return 'Completed';
      case 'failed':
        return 'Failed';
      case 'cancelled':
        return 'Cancelled';
      default:
        return job.stage || 'Working';
    }
  }

  function metaLine(job) {
    const bits = [stageLabel(job)];
    if (ENGINE_ACTIVE.has(job.status)) {
      if (job.percent) bits.push(`${job.percent}%`);
      const received = formatBytes(job.bytesReceived);
      const total = formatBytes(job.totalBytes);
      if (received) bits.push(total ? `${received} of ${total}` : received);
      const speed = formatSpeed(job.speed);
      if (speed) bits.push(speed);
      const eta = formatEta(job.eta);
      if (eta) bits.push(eta);
    } else if (job.status === 'completed') {
      if (job.fileSize) bits.push(formatBytes(job.fileSize));
      if (job.exists === false) bits.push('file missing');
    } else if (job.status === 'failed') {
      bits.push(job.error || 'The download failed.');
    }
    return bits.join(' · ');
  }

  function actionButton(label, kind, handler) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `btn small ${kind}`;
    button.textContent = label;
    button.addEventListener('click', async () => {
      if (state.pending.has(button)) return;
      state.pending.add(button);
      button.disabled = true;
      try {
        await handler();
      } finally {
        state.pending.delete(button);
        button.disabled = false;
      }
    });
    return button;
  }

  function render() {
    if (!list) return;
    list.textContent = '';

    if (state.error) {
      if (statusLine) statusLine.textContent = state.error;
      return;
    }

    const active = state.jobs.filter((job) => ENGINE_ACTIVE.has(job.status)).length;
    const saved = state.jobs.filter((job) => job.status === 'completed').length;
    const folder = state.jobs.find((job) => job.outputFolder)?.outputFolder || '';

    if (statusLine) {
      if (!state.jobs.length) {
        statusLine.textContent = 'No background downloads yet.';
      } else {
        const parts = [];
        if (active) parts.push(`${active} downloading`);
        if (saved) parts.push(`${saved} saved`);
        if (!parts.length) parts.push(`${state.jobs.length} finished`);
        statusLine.textContent = `${parts.join(' · ')}${folder ? ` · ${folder}` : ''}`;
      }
    }

    for (const job of state.jobs) {
      const row = document.createElement('li');
      row.className = 'job-row';
      if (job.status === 'failed') row.classList.add('failed');

      const head = document.createElement('div');
      head.className = 'job-head';
      const name = document.createElement('span');
      name.className = 'job-name';
      name.textContent = jobName(job);
      name.title = job.finalPath || job.url || '';
      head.append(name);
      row.append(head);

      if (ENGINE_ACTIVE.has(job.status)) {
        const bar = document.createElement('div');
        bar.className = 'dl-bar';
        const fill = document.createElement('span');
        fill.style.width = `${Math.min(100, Math.max(0, Number(job.percent) || 0))}%`;
        bar.append(fill);
        row.append(bar);
      }

      const meta = document.createElement('span');
      meta.className = 'job-meta';
      meta.textContent = metaLine(job);
      row.append(meta);

      if (job.status === 'completed' && job.finalPath) {
        const path = document.createElement('span');
        path.className = 'job-path';
        path.textContent = job.finalPath;
        path.title = job.finalPath;
        row.append(path);
      }

      const actions = document.createElement('div');
      actions.className = 'job-actions';
      if (ENGINE_ACTIVE.has(job.status)) {
        actions.append(
          actionButton('Cancel', 'danger', async () => {
            const response = await cancelEngineJob(job.jobId);
            if (!response.success) say(response.error || 'That download could not be cancelled.', 'error');
            await refresh();
          })
        );
      } else {
        if (job.status === 'completed' && job.exists !== false) {
          actions.append(
            actionButton('Open file', 'primary', async () => {
              const response = await openEnginePath(job.finalPath, 'file');
              if (!response.success) say(response.error || 'The file could not be opened.', 'error');
            }),
            actionButton('Show folder', 'ghost', async () => {
              const response = await openEnginePath(job.finalPath, 'folder');
              if (!response.success) say(response.error || 'The folder could not be opened.', 'error');
            })
          );
        } else if (job.status === 'completed' && job.outputFolder) {
          actions.append(
            actionButton('Open folder', 'ghost', async () => {
              const response = await openEnginePath(job.outputFolder, 'folder');
              if (!response.success) say(response.error || 'The folder could not be opened.', 'error');
            })
          );
        }
        if (job.status === 'failed' || job.status === 'cancelled' || job.exists === false) {
          actions.append(
            actionButton('Retry', 'ghost', async () => {
              const response = await retryEngineJob(job.jobId);
              if (!response.success) {
                say(response.error || 'That download could not be retried.', 'error');
                return;
              }
              say('Download restarted. You can close this popup.', 'ok');
              await refresh();
            })
          );
        }
      }

      if (actions.childElementCount) row.append(actions);
      list.append(row);
    }

    if (typeof onChange === 'function') onChange(state.jobs);
  }

  function schedule() {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (!state.jobs.some((job) => ENGINE_ACTIVE.has(job.status))) return;
    state.timer = setTimeout(() => refresh(), 1500);
  }

  async function refresh() {
    const response = await engineJobs();
    if (!response.success) {
      state.error = response.error || 'Background downloads could not be read.';
      state.jobs = [];
      render();
      return;
    }
    state.error = '';
    state.jobs = response.jobs;
    render();
    schedule();
  }

  function stop() {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
  }

  if (list) refresh().catch(() => {});

  return { refresh, stop };
}

// -------------------------------------------------------------- page scanner ----

/**
 * Copy text with a real fallback. The async clipboard API needs the document to be
 * focused and permitted; a temporary textarea covers the cases where it is not.
 * @returns {Promise<boolean>} true only when the copy actually succeeded.
 */
export async function copyText(value) {
  const text = String(value || '');
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (error) {
    /* fall through to the selection based copy */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '0';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied === true;
  } catch (error) {
    return false;
  }
}

function scanMetaLine(item) {
  const parts = [];
  if (item.width && item.height) parts.push(`${item.width} × ${item.height}`);
  else if (item.height) parts.push(`${item.height}p`);
  const duration = formatDuration(item.duration);
  if (duration) parts.push(duration);
  const size = formatBytes(item.size);
  if (size) parts.push(size);
  return parts.join(' · ');
}

function scanKindLabel(item) {
  const format = String(item.format || '').toUpperCase();
  if (item.kind === 'stream') return `${format} stream`;
  return format || 'Media';
}

/**
 * Render the whole-page scan results: one card per real source, with honest state.
 *
 * @param {object} config
 *   list, status, count, scanBtn, scanAgainBtn, clearBtn, downloadAllBtn, onScan, onToast
 */
export function createScanResultsPanel(config = {}) {
  const {
    list,
    status: statusLine,
    count: countLine,
    scanBtn,
    scanAgainBtn,
    clearBtn,
    downloadAllBtn,
    onScan,
    onToast
  } = config;

  const state = { scanned: null, scanning: false, jobs: new Map(), clearOnScan: true };

  const say = (message, kind) => {
    if (typeof onToast === 'function') onToast(message, kind);
  };

  function setStatus(text, kind = '') {
    if (!statusLine) return;
    statusLine.textContent = text || '';
    statusLine.classList.remove('error', 'ok');
    if (kind) statusLine.classList.add(kind);
  }

  function eligible() {
    return state.scanned ? state.scanned.items.filter((item) => item.downloadable) : [];
  }

  function syncControls() {
    const hasResults = Boolean(state.scanned && state.scanned.items.length);
    if (scanBtn) {
      scanBtn.disabled = state.scanning;
      scanBtn.textContent = state.scanning ? 'Scanning…' : 'Scan Page Videos';
    }
    if (scanAgainBtn) scanAgainBtn.disabled = state.scanning;
    if (clearBtn) clearBtn.disabled = state.scanning || !hasResults;
    if (downloadAllBtn) {
      const pending = (state.scanned && Array.isArray(state.scanned.items) ? state.scanned.items : [])
        .filter((item) => item && item.downloadable)
        .filter((item) => {
          const job = state.jobs.get(item.url);
          return !job || job.state === 'interrupted' || job.state === 'idle';
        });
      downloadAllBtn.disabled = state.scanning || !pending.length;
      downloadAllBtn.textContent = pending.length
        ? `Download all eligible (${pending.length})`
        : 'Download all eligible';
    }
  }

  function emptyRow(text, className = 'scan-empty') {
    const row = document.createElement('div');
    row.className = className;
    row.textContent = text;
    return row;
  }

  function jobFor(item) {
    if (!state.jobs.has(item.url)) {
      state.jobs.set(item.url, { state: 'idle', percent: 0, error: '', filename: '', timer: null, downloadId: null });
    }
    return state.jobs.get(item.url);
  }

  function paintJob(item, refs) {
    const job = jobFor(item);
    const percent = Math.min(100, Math.max(0, Number(job.percent) || 0));
    refs.progress.classList.toggle('hidden', job.state !== 'in_progress');
    refs.bar.style.width = `${job.state === 'complete' ? 100 : percent}%`;
    refs.pct.textContent =
      job.state === 'complete'
        ? `Saved${job.filename ? ` as ${job.filename}` : ''}`
        : job.state === 'interrupted'
          ? `Failed: ${job.error || 'the download did not finish'}`
          : job.state === 'cancelled'
            ? 'Cancelled'
            : `${percent}%`;
    refs.pct.classList.toggle('error', job.state === 'interrupted');
    refs.pct.classList.toggle('ok', job.state === 'complete');
    refs.download.disabled = job.state === 'in_progress' || !item.downloadable;
    refs.download.textContent =
      job.state === 'in_progress'
        ? 'Downloading…'
        : job.state === 'complete'
          ? 'Saved'
          : job.state === 'interrupted'
            ? 'Retry download'
            : 'Download';
  }

  function card(item) {
    const li = document.createElement('li');
    li.className = 'scan-card';
    li.dataset.url = item.url;
    if (!item.downloadable) li.classList.add('not-downloadable');

    if (item.poster && /^https?:\/\//i.test(item.poster)) {
      const figure = document.createElement('div');
      figure.className = 'scan-thumb';
      const image = document.createElement('img');
      image.src = item.poster;
      image.alt = '';
      image.loading = 'lazy';
      image.referrerPolicy = 'no-referrer';
      image.addEventListener('error', () => {
        figure.textContent = scanKindLabel(item);
        image.remove();
      });
      figure.append(image);
      li.append(figure);
    } else {
      const badge = document.createElement('div');
      badge.className = 'scan-thumb scan-thumb-text';
      badge.textContent = scanKindLabel(item);
      li.append(badge);
    }

    const body = document.createElement('div');
    body.className = 'scan-body';

    const title = document.createElement('span');
    title.className = 'scan-title';
    title.textContent = item.title || item.filename;
    title.title = item.title || item.filename;

    const site = document.createElement('span');
    site.className = 'scan-site';
    site.textContent = [item.host, scanKindLabel(item), item.frame ? 'embedded frame' : ''].filter(Boolean).join(' · ');

    body.append(title, site);

    const metaText = scanMetaLine(item);
    if (metaText) {
      const meta = document.createElement('span');
      meta.className = 'scan-meta';
      meta.textContent = metaText;
      body.append(meta);
    }

    const urlRow = document.createElement('a');
    urlRow.className = 'scan-url';
    urlRow.href = item.url;
    urlRow.target = '_blank';
    urlRow.rel = 'noopener noreferrer';
    urlRow.textContent = truncateMiddle(item.url, 58);
    urlRow.title = item.url;
    body.append(urlRow);

    const progress = document.createElement('div');
    progress.className = 'scan-progress hidden';
    const barWrap = document.createElement('div');
    barWrap.className = 'dl-bar';
    const bar = document.createElement('span');
    barWrap.append(bar);
    const pct = document.createElement('span');
    pct.className = 'scan-pct';
    progress.append(barWrap, pct);
    body.append(progress);

    const note = document.createElement('span');
    note.className = 'scan-note';
    if (!item.downloadable) {
      note.textContent =
        item.kind === 'stream'
          ? 'A streaming manifest, not a single file: it cannot be saved as one video.'
          : 'This source is not directly downloadable.';
    }
    if (item.source === 'network') note.textContent = item.downloadable ? 'Detected from the page’s network activity.' : note.textContent;
    if (note.textContent) body.append(note);

    const actions = document.createElement('div');
    actions.className = 'scan-actions';

    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'btn small primary';
    download.textContent = 'Download';
    download.disabled = !item.downloadable;
    if (!item.downloadable) download.title = 'Only direct media files can be downloaded.';

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn small ghost';
    copy.textContent = 'Copy link';

    const refs = { progress, bar, pct, download, copy, note };
    actions.append(download, copy);
    body.append(actions);
    li.append(body);

    download.addEventListener('click', () => startDownload(item, refs));
    copy.addEventListener('click', async () => {
      const copied = await copyText(item.url);
      if (copied) say('Video link copied!', 'ok');
      else say(`Clipboard access was denied. Copy this link manually: ${item.url}`, 'error');
    });

    paintJob(item, refs);
    return li;
  }

  function frameRow(frame) {
    const row = document.createElement('div');
    row.className = 'scan-frame';
    const title = document.createElement('strong');
    title.textContent = frame.title || frame.host || 'Embedded frame';
    const reason = document.createElement('span');
    reason.textContent = frame.reason;
    row.append(title, reason);
    if (frame.url) {
      const link = document.createElement('a');
      link.className = 'scan-url';
      link.href = frame.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = truncateMiddle(frame.url, 56);
      link.title = frame.url;
      row.append(link);
    }
    return row;
  }

  function render(scanned) {
    state.scanned = scanned && Array.isArray(scanned.items) ? scanned : { items: [], frames: { unreadable: [] } };
    if (!list) return;
    list.textContent = '';
    state.jobs.clear();

    const items = state.scanned.items;
    const frames = state.scanned.frames || { unreadable: [] };
    const unreadable = Array.isArray(frames.unreadable) ? frames.unreadable : [];

    if (!items.length) {
      list.append(
        emptyRow(
          state.scanned.notice ||
            'No videos were found on this page. Only media the page exposes directly can be listed.'
        )
      );
    } else {
      for (const item of items) list.append(card(item));
    }

    if (unreadable.length) {
      const heading = document.createElement('p');
      heading.className = 'scan-frames-title';
      heading.textContent = 'Embedded frames that could not be scanned';
      list.append(heading);
      for (const frame of unreadable) list.append(frameRow(frame));
    }

    if (countLine) {
      const downloadable = items.filter((item) => item.downloadable).length;
      countLine.textContent = items.length
        ? `${items.length} found · ${downloadable} downloadable`
        : 'Nothing found';
    }

    if (statusLine && items.length) {
      const host = state.scanned.host || '';
      setStatus(
        `${items.length} video${items.length === 1 ? '' : 's'} on ${host || 'this page'}${
          state.scanned.notice ? ` — ${state.scanned.notice}` : ''
        }`
      );
    } else if (statusLine) {
      setStatus(state.scanned.notice || 'No videos were found on this page.');
    }

    syncControls();
  }

  function renderError(message) {
    if (!list) return;
    list.textContent = '';
    list.append(emptyRow(message));
    if (countLine) countLine.textContent = '';
    syncControls();
  }

  function clear() {
    for (const job of state.jobs.values()) {
      if (job.timer) clearInterval(job.timer);
    }
    state.jobs.clear();
    state.scanned = null;
    if (list) {
      list.textContent = '';
      list.append(emptyRow('Press “Scan Page Videos” to inspect the page that is open in this tab.'));
    }
    if (statusLine) setStatus('Not scanned yet. Only the active tab is scanned, and only when you ask.');
    if (countLine) countLine.textContent = '';
    syncControls();
  }

  async function scan() {
    if (state.scanning) return null;
    state.scanning = true;
    syncControls();
    setStatus('Scanning this page…', 'ok');
    let response;
    try {
      response = await onScan();
    } catch (error) {
      response = { success: false, error: (error && error.message) || 'The scan failed.' };
    }
    state.scanning = false;
    if (!response || !response.success) {
      const message = (response && response.error) || 'This page could not be scanned.';
      setStatus(message, 'error');
      renderError(message);
      say(message, 'error');
      return null;
    }
    render(response.data);
    const found = response.data && Array.isArray(response.data.items) ? response.data.items.length : 0;
    say(found ? `${found} video${found === 1 ? '' : 's'} found` : 'No videos found on this page', found ? 'ok' : '');
    return response.data;
  }

  async function startDownload(item, refs) {
    const job = jobFor(item);
    if (job.state === 'in_progress' || !item.downloadable) return;
    job.state = 'in_progress';
    job.percent = 0;
    job.error = '';
    paintJob(item, refs);
    syncControls();

    const response = await mediaRequest(MSG.DOWNLOAD_START, {
      url: item.url,
      filename: item.filename || item.title,
      format: item.format
    });
    if (!response.success) {
      job.state = 'interrupted';
      job.error = response.error || 'The download could not be started.';
      paintJob(item, refs);
      syncControls();
      say(job.error, 'error');
      return;
    }

    job.downloadId = response.data.id;
    paintJob(item, refs);
    if (job.timer) clearInterval(job.timer);
    job.timer = setInterval(async () => {
      const status = await mediaRequest(MSG.DOWNLOAD_STATUS, { id: job.downloadId }, { timeout: 30000 });
      if (!status.success) {
        clearInterval(job.timer);
        job.timer = null;
        job.state = 'interrupted';
        job.error = status.error || 'The download status could not be read.';
        paintJob(item, refs);
        syncControls();
        return;
      }
      const entry = status.data;
      if (entry.state === 'in_progress') {
        job.percent = Number(entry.percent) || 0;
        paintJob(item, refs);
        return;
      }
      clearInterval(job.timer);
      job.timer = null;
      if (entry.state === 'complete') {
        job.state = 'complete';
        job.percent = 100;
        job.filename = String(entry.filename || '').split(/[\\/]/).pop();
        job.error = '';
      } else if (entry.state === 'interrupted') {
        job.state = 'interrupted';
        job.error = describeDownloadError(entry.error);
      } else {
        job.state = 'cancelled';
        job.error = '';
      }
      paintJob(item, refs);
      syncControls();
      if (job.state === 'complete') say(`Saved ${job.filename || 'the video'}`, 'ok');
      if (job.state === 'interrupted') say(job.error, 'error');
    }, 500);
  }

  async function downloadAll() {
    const pending = (state.scanned && Array.isArray(state.scanned.items) ? state.scanned.items : [])
      .filter((item) => item && item.downloadable)
      .filter((item) => {
        const job = state.jobs.get(item.url);
        return !job || job.state === 'interrupted' || job.state === 'idle';
      });
    if (!pending.length) return;
    say(`Starting ${pending.length} download${pending.length === 1 ? '' : 's'}…`, 'ok');
    // Sequential on purpose: concurrent downloads of the same host tend to be
    // throttled, and the queue keeps every card's progress truthful.
    for (const item of pending) {
      const row = Array.from(list?.querySelectorAll('.scan-card') || []).find(
        (node) => node.dataset.url === item.url
      );
      if (!row) continue;
      const refs = {
        progress: row.querySelector('.scan-progress'),
        bar: row.querySelector('.dl-bar span'),
        pct: row.querySelector('.scan-pct'),
        download: row.querySelector('.scan-actions .primary'),
        copy: row.querySelector('.scan-actions .ghost'),
        note: row.querySelector('.scan-note')
      };
      await startDownload(item, refs);
      // Wait for this download to finish before starting the next one. The
      // polling interval above resolves the job state; we just watch it here so
      // the queue stays truly sequential and the service worker is never asked
      // to track several downloads at once.
      const job = jobFor(item);
      while (job.state === 'in_progress') {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }

  if (scanBtn) scanBtn.addEventListener('click', () => scan());
  if (scanAgainBtn) scanAgainBtn.addEventListener('click', () => scan());
  if (clearBtn) clearBtn.addEventListener('click', () => clear());
  if (downloadAllBtn) downloadAllBtn.addEventListener('click', () => downloadAll());

  clear();

  return {
    scan,
    clear,
    downloadAll,
    render,
    state
  };
}
