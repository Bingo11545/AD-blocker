/**
 * FUTURE XY - YouTube floating downloader button (content script, isolated world).
 *
 * It adds one small, draggable panel next to the player on a watch page. Two actions:
 *
 *   · Scan video - asks the service worker for the formats of the video that is open
 *     in THIS tab (the worker reads the URL from the tab, never from the page), then
 *     offers only the formats the local engine actually reported.
 *   · Copy link - copies the canonical https://www.youtube.com/watch?v=ID address.
 *
 * It never starts a download by itself, never scrapes stream URLs, and never claims
 * progress that the engine did not report. YouTube is a single-page app, so the
 * button follows `yt-navigate-finish` plus a cheap URL watcher and is created once.
 */
(function initYouTubeButton(global) {
  'use strict';

  if (global.__FXY_YT_BUTTON__) return;
  const constants = global.FXY;
  if (!constants) return;
  global.__FXY_YT_BUTTON__ = true;

  const MSG = constants.MSG;
  const HOST_ID = 'fxy-yt-downloader';
  const POSITION_KEY = 'ytButtonPosition';
  const VID_RE = /^[A-Za-z0-9_-]{6,20}$/;

  const ui = {
    host: null,
    root: null,
    trigger: null,
    panel: null,
    thumb: null,
    title: null,
    meta: null,
    status: null,
    scan: null,
    copy: null,
    formats: null,
    select: null,
    download: null,
    progress: null,
    bar: null,
    pct: null,
    state: {
      videoId: '',
      title: '',
      author: '',
      duration: 0,
      formats: [],
      jobId: '',
      poll: null,
      noticeTimer: null,
      busy: false,
      open: false,
      position: null
    }
  };

  // ------------------------------------------------------------------ helpers ----

  function videoIdFromUrl(href) {
    try {
      const url = new URL(href);
      const host = url.hostname.replace(/^www\./, '');
      if (host !== 'youtube.com' && host !== 'm.youtube.com') return '';
      const parts = url.pathname.split('/').filter(Boolean);
      let candidate = '';
      if (parts[0] === 'watch') candidate = url.searchParams.get('v') || '';
      else if (['shorts', 'live', 'embed'].includes(parts[0])) candidate = parts[1] || '';
      candidate = String(candidate).split(/[?&#/]/)[0];
      return VID_RE.test(candidate) ? candidate : '';
    } catch (error) {
      return '';
    }
  }

  function watchUrlFor(videoId) {
    return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  }

  function pageTitle() {
    const heading =
      document.querySelector('ytd-watch-metadata h1 yt-formatted-string') ||
      document.querySelector('h1.ytd-watch-metadata') ||
      document.querySelector('meta[name="title"]');
    const text = heading
      ? heading.getAttribute('content') || heading.textContent || ''
      : document.title.replace(/\s*-\s*YouTube\s*$/i, '');
    return String(text).replace(/\s+/g, ' ').trim().slice(0, 180);
  }

  function pageAuthor() {
    const node =
      document.querySelector('#owner #channel-name a') ||
      document.querySelector('ytd-channel-name a');
    return node ? String(node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  }

  function pageDuration() {
    const video = document.querySelector('video');
    const value = video && Number.isFinite(video.duration) ? Number(video.duration) : 0;
    return value > 0 && value < 86_400 ? Math.round(value) : 0;
  }

  function formatClock(seconds) {
    const total = Math.round(Number(seconds) || 0);
    if (!total) return '';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    return hours
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
      : `${minutes}:${String(rest).padStart(2, '0')}`;
  }

  /** Copy with a real fallback; returns true only when the copy succeeded. */
  async function copyToClipboard(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (error) {
      /* the page may not be focused; try the selection based copy */
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '0';
      area.style.left = '0';
      area.style.opacity = '0';
      (document.body || document.documentElement).append(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      return copied === true;
    } catch (error) {
      return false;
    }
  }

  function send(type, payload = {}, timeout = 30_000) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(
        () => done({ ok: false, error: 'The extension did not answer in time. Reload FUTURE XY and try again.' }),
        timeout
      );
      try {
        chrome.runtime.sendMessage({ type, payload }, (response) => {
          const error = chrome.runtime.lastError;
          if (error) {
            done({ ok: false, error: 'FUTURE XY is not reachable. Reload the extension and refresh this page.' });
            return;
          }
          if (!response) {
            done({ ok: false, error: 'The extension returned an empty response.' });
            return;
          }
          if (response.ok === false) {
            done({ ok: false, error: response.error || 'The request failed.' });
            return;
          }
          done({ ok: true, data: response.data });
        });
      } catch (error) {
        done({ ok: false, error: 'FUTURE XY is not reachable. Reload the extension and refresh this page.' });
      }
    });
  }

  // ---------------------------------------------------------------------- UI ----

  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap {
      position: fixed;
      z-index: 2147483000;
      font-family: "Segoe UI", Inter, system-ui, -apple-system, Arial, sans-serif;
      color: #e9f2ff;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      pointer-events: none;
    }
    .wrap > * { pointer-events: auto; }
    .trigger {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 7px 11px;
      border-radius: 999px;
      border: 1px solid rgba(46, 242, 155, 0.35);
      background: linear-gradient(180deg, rgba(16, 31, 51, 0.96), rgba(6, 13, 23, 0.96));
      color: #e9f2ff;
      font: inherit;
      font-size: 11.5px;
      font-weight: 650;
      letter-spacing: 0.02em;
      cursor: pointer;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
      backdrop-filter: blur(8px);
      transition: border-color 120ms ease, transform 90ms ease, color 120ms ease;
      user-select: none;
      touch-action: none;
    }
    .trigger:hover { border-color: rgba(46, 242, 155, 0.75); color: #2ef29b; }
    .trigger:active { transform: scale(0.985); }
    .trigger svg { width: 13px; height: 13px; fill: none; stroke: #2ef29b; stroke-width: 2; }
    .trigger.dragging { cursor: grabbing; }
    .panel {
      width: 272px;
      max-height: min(430px, calc(100vh - 40px));
      overflow-y: auto;
      border-radius: 13px;
      border: 1px solid #203249;
      background: linear-gradient(180deg, #0b1626, #060d17);
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.55);
      padding: 11px;
      display: flex;
      flex-direction: column;
      gap: 9px;
      font-size: 12px;
      line-height: 1.45;
    }
    .panel[hidden] { display: none; }
    .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .brand { display: flex; align-items: center; gap: 7px; font-size: 10px; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; color: #8ea4c2; }
    .brand b { color: #2ef29b; font-weight: 700; }
    .close {
      border: 0; background: transparent; color: #63799a; font-size: 16px; line-height: 1;
      cursor: pointer; padding: 2px 5px; border-radius: 6px;
    }
    .close:hover { color: #e9f2ff; background: rgba(255, 255, 255, 0.06); }
    .info { display: flex; gap: 8px; align-items: flex-start; }
    .thumb {
      width: 68px; height: 48px; border-radius: 8px; overflow: hidden; flex: none;
      border: 1px solid #1c2c42; background: #0a1420;
    }
    .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .info-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .v-title {
      font-size: 11.5px; font-weight: 600; color: #e9f2ff; line-height: 1.3;
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
    }
    .v-meta { font-size: 9.5px; color: #63799a; font-family: Consolas, ui-monospace, monospace; overflow-wrap: anywhere; }
    .actions { display: flex; gap: 6px; }
    .btn {
      flex: 1; padding: 7px 9px; border-radius: 9px; font: inherit; font-size: 11px; font-weight: 600;
      border: 1px solid #203249; background: linear-gradient(180deg, #101d2f, #0a1421);
      color: #e9f2ff; cursor: pointer; white-space: nowrap;
    }
    .btn:hover:not(:disabled) { border-color: #2e4a6b; }
    .btn:disabled { opacity: 0.55; cursor: default; }
    .btn.primary {
      background: linear-gradient(180deg, #47ffb0, #17d988); border-color: rgba(46, 242, 155, 0.55);
      color: #02140c;
    }
    .btn.ghost { background: rgba(9, 17, 29, 0.6); color: #8ea4c2; }
    .status { font-size: 10.5px; color: #8ea4c2; min-height: 14px; overflow-wrap: anywhere; }
    .status.error { color: #ffa3b6; }
    .status.ok { color: #2ef29b; }
    .status.busy { color: #ffc861; }
    .formats { display: flex; flex-direction: column; gap: 6px; }
    .formats[hidden] { display: none; }
    select {
      width: 100%; padding: 6px 8px; border-radius: 8px; border: 1px solid #203249;
      background: #060d17; color: #e9f2ff; font: inherit; font-size: 11px;
    }
    .progress { display: flex; flex-direction: column; gap: 4px; }
    .progress[hidden] { display: none; }
    .bar { height: 5px; border-radius: 999px; background: #0d1a2b; overflow: hidden; border: 1px solid #16243a; }
    .bar span { display: block; height: 100%; width: 0%; background: linear-gradient(90deg, #2ef29b, #48a8ff); transition: width 240ms ease; }
    .pct { font-size: 10px; color: #8ea4c2; font-family: Consolas, monospace; overflow-wrap: anywhere; }
    .pct.error { color: #ffa3b6; }
    .path { font-size: 9px; color: #63799a; font-family: Consolas, monospace; overflow-wrap: anywhere; }
    .path:empty { display: none; }
    .spinner {
      width: 11px; height: 11px; border-radius: 50%; display: inline-block; vertical-align: -1px;
      border: 2px solid rgba(46, 242, 155, 0.25); border-top-color: #2ef29b; animation: spin 700ms linear infinite;
      margin-right: 5px;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 1.6s; } }
  `;

  function build() {
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.setProperty('all', 'initial');
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = STYLE;

    const wrap = document.createElement('div');
    wrap.className = 'wrap';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'trigger';
    trigger.title = 'FUTURE XY download options for this video';
    trigger.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10"></path><path d="m8 11 4 4 4-4"></path><path d="M5 19h14"></path></svg><span>FUTURE XY</span>';

    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.hidden = true;
    panel.innerHTML = `
      <div class="head">
        <span class="brand">FUTURE <b>XY</b> · Download</span>
        <button class="close" type="button" aria-label="Close">×</button>
      </div>
      <div class="info">
        <div class="thumb"><img alt="" referrerpolicy="no-referrer" /></div>
        <div class="info-text">
          <span class="v-title">Reading this video…</span>
          <span class="v-meta"></span>
        </div>
      </div>
      <div class="actions">
        <button class="btn primary" type="button" data-act="scan">Scan video</button>
        <button class="btn ghost" type="button" data-act="copy">Copy link</button>
      </div>
      <div class="status" role="status" aria-live="polite">Open the panel and scan to read this video's formats.</div>
      <div class="formats" hidden>
        <select aria-label="Available format"></select>
        <button class="btn primary" type="button" data-act="download">Download video</button>
      </div>
      <div class="progress" hidden>
        <div class="bar"><span></span></div>
        <span class="pct"></span>
        <span class="path"></span>
      </div>
    `;

    wrap.append(panel, trigger);
    root.append(style, wrap);

    ui.host = host;
    ui.root = root;
    ui.trigger = trigger;
    ui.panel = panel;
    ui.thumb = panel.querySelector('.thumb img');
    ui.title = panel.querySelector('.v-title');
    ui.meta = panel.querySelector('.v-meta');
    ui.status = panel.querySelector('.status');
    ui.scan = panel.querySelector('[data-act="scan"]');
    ui.copy = panel.querySelector('[data-act="copy"]');
    ui.formats = panel.querySelector('.formats');
    ui.select = panel.querySelector('select');
    ui.download = panel.querySelector('[data-act="download"]');
    ui.progress = panel.querySelector('.progress');
    ui.bar = panel.querySelector('.bar span');
    ui.pct = panel.querySelector('.pct');
    ui.pathEl = panel.querySelector('.path');

    panel.querySelector('.close').addEventListener('click', () => setOpen(false));
    trigger.addEventListener('click', (event) => {
      if (state.dragMoved) {
        event.preventDefault();
        return;
      }
      setOpen(!state.open);
    });
    ui.scan.addEventListener('click', () => scanVideo());
    ui.copy.addEventListener('click', () => copyLink());
    ui.download.addEventListener('click', () => downloadSelected());

    // YouTube listens for shortcuts on the document; keep them out of the panel.
    panel.addEventListener('keydown', (event) => event.stopPropagation());

    // Drag: the handle is the trigger, so the panel stays put while it is open.
    makeDraggable(trigger);

    document.documentElement.append(host);
    restorePosition();
  }

  const state = ui.state;

  function makeDraggable(handle) {
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;
    let dragging = false;

    const onMove = (event) => {
      if (!dragging) {
        if (Math.abs(event.clientX - startX) < 4 && Math.abs(event.clientY - startY) < 4) return;
        dragging = true;
        state.dragMoved = true;
        handle.classList.add('dragging');
      }
      const width = ui.host.getBoundingClientRect().width || 120;
      const height = ui.host.getBoundingClientRect().height || 32;
      const left = Math.min(
        Math.max(8, originLeft + event.clientX - startX),
        Math.max(8, window.innerWidth - width - 8)
      );
      const top = Math.min(
        Math.max(8, originTop + event.clientY - startY),
        Math.max(8, window.innerHeight - height - 8)
      );
      applyPosition(left, top);
      event.preventDefault();
    };

    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      handle.classList.remove('dragging');
      dragging = false;
      const rect = ui.host.getBoundingClientRect();
      state.position = { left: Math.round(rect.left), top: Math.round(rect.top) };
      savePosition(state.position);
      setTimeout(() => {
        state.dragMoved = false;
      }, 0);
    };

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      startX = event.clientX;
      startY = event.clientY;
      const rect = ui.host.getBoundingClientRect();
      originLeft = rect.left;
      originTop = rect.top;
      state.dragMoved = false;
      handle.setPointerCapture?.(event.pointerId);
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  }

  function applyPosition(left, top) {
    const wrap = ui.root.querySelector('.wrap');
    if (!wrap) return;
    wrap.style.left = `${Math.round(left)}px`;
    wrap.style.top = `${Math.round(top)}px`;
    wrap.style.right = 'auto';
    wrap.style.bottom = 'auto';
    positionPanel(top);
  }

  function positionPanel(top) {
    const wrap = ui.root.querySelector('.wrap');
    if (!wrap) return;
    const below = top < 330;
    wrap.style.flexDirection = below ? 'column-reverse' : 'column';
  }

  function defaultPosition() {
    const width = ui.host.getBoundingClientRect().width || 120;
    applyPosition(Math.max(12, window.innerWidth - width - 24), Math.max(90, window.innerHeight - 132));
  }

  async function restorePosition() {
    try {
      const stored = await chrome.storage.local.get(POSITION_KEY);
      const value = stored && stored[POSITION_KEY];
      if (value && Number.isFinite(value.left) && Number.isFinite(value.top)) {
        const left = Math.min(Math.max(8, value.left), Math.max(8, window.innerWidth - 140));
        const top = Math.min(Math.max(8, value.top), Math.max(8, window.innerHeight - 48));
        state.position = { left, top };
        applyPosition(left, top);
        return;
      }
    } catch (error) {
      /* storage is optional for positioning */
    }
    defaultPosition();
  }

  function savePosition(position) {
    try {
      chrome.storage.local.set({ [POSITION_KEY]: position }, () => {
        void chrome.runtime.lastError;
      });
    } catch (error) {
      /* ignore */
    }
  }

  // ------------------------------------------------------------------- state ----

  function setStatus(text, kind = '') {
    if (!ui.status) return;
    if (state.noticeTimer) {
      clearTimeout(state.noticeTimer);
      state.noticeTimer = null;
    }
    ui.status.className = `status ${kind}`.trim();
    ui.status.textContent = text;
    if (kind === 'ok') {
      state.noticeTimer = setTimeout(() => {
        if (ui.status) ui.status.className = 'status';
      }, 2600);
    }
  }

  function setBusy(busy, label) {
    state.busy = busy;
    if (ui.scan) {
      ui.scan.disabled = busy;
      ui.scan.innerHTML = busy
        ? `<span class="spinner" aria-hidden="true"></span>${label || 'Scanning…'}`
        : 'Scan video';
    }
    if (ui.copy) ui.copy.disabled = false;
    if (ui.download) ui.download.disabled = busy || !state.formats.length;
  }

  function setOpen(open) {
    state.open = open;
    if (ui.panel) ui.panel.hidden = !open;
    if (open) positionPanel(ui.host.getBoundingClientRect().top);
  }

  function paintInfo() {
    if (ui.title) ui.title.textContent = state.title || 'YouTube video';
    if (ui.meta) {
      const bits = [state.videoId ? `ID ${state.videoId}` : ''];
      if (state.author) bits.push(state.author);
      const duration = formatClock(state.duration);
      if (duration) bits.push(duration);
      ui.meta.textContent = bits.filter(Boolean).join(' · ');
    }
    if (ui.thumb) {
      if (state.videoId) {
        ui.thumb.src = `https://i.ytimg.com/vi/${state.videoId}/hqdefault.jpg`;
        ui.thumb.style.display = '';
      } else {
        ui.thumb.removeAttribute('src');
        ui.thumb.style.display = 'none';
      }
    }
  }

  function resetFormats() {
    state.formats = [];
    if (state.poll) {
      clearInterval(state.poll);
      state.poll = null;
    }
    state.jobId = '';
    if (ui.formats) ui.formats.hidden = true;
    if (ui.select) ui.select.textContent = '';
    if (ui.download) ui.download.disabled = true;
    if (ui.progress) ui.progress.hidden = true;
    if (ui.bar) ui.bar.style.width = '0%';
    if (ui.pct) {
      ui.pct.className = 'pct';
      ui.pct.textContent = '';
    }
    if (ui.pathEl) ui.pathEl.textContent = '';
  }

  function renderFormats(formats) {
    state.formats = formats;
    if (!ui.formats || !ui.select) return;
    ui.select.textContent = '';
    for (const format of formats) {
      const option = document.createElement('option');
      option.value = format.id;
      const kind = format.kind === 'audio' ? 'Audio' : 'Video';
      option.textContent = `${format.label} · ${kind}${format.format ? ` · ${String(format.format).toUpperCase()}` : ''}`;
      ui.select.append(option);
    }
    ui.formats.hidden = !formats.length;
    if (ui.download) ui.download.disabled = !formats.length;
  }

  // ------------------------------------------------------------------ actions ----

  async function scanVideo() {
    if (!state.videoId) {
      setStatus('This is not a YouTube video page.', 'error');
      return;
    }
    if (state.busy) return;
    resetFormats();
    setBusy(true, 'Scanning…');
    setStatus('Scanning this video; the local engine is reading its formats…', 'busy');

    const response = await send(
      MSG.YT_SCAN,
      { title: state.title, duration: state.duration, author: state.author },
      165_000
    );

    setBusy(false);
    if (!response.ok) {
      setStatus(response.error || 'This video could not be scanned.', 'error');
      return;
    }
    const data = response.data || {};
    if (data.title) state.title = data.title;
    if (data.author) state.author = sanitize(data.author);
    if (Number(data.duration) > 0) state.duration = Number(data.duration);
    paintInfo();

    const formats = Array.isArray(data.formats) ? data.formats : [];
    renderFormats(formats);

    if (data.notice && !formats.length) {
      setStatus(data.notice, 'error');
    } else if (formats.length) {
      setStatus(
        `${formats.length} format${formats.length === 1 ? '' : 's'} available${data.engine?.downloadDir ? ` · saves to ${data.engine.downloadDir}` : ''}.`,
        'ok'
      );
    } else {
      setStatus('The engine returned no downloadable formats for this video.', 'error');
    }
  }

  function sanitize(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  async function copyLink() {
    if (!state.videoId) {
      setStatus('Open a YouTube video first.', 'error');
      return;
    }
    // Recomputed at click time so a single-page navigation can never copy the old id.
    const id = videoIdFromUrl(location.href) || state.videoId;
    const url = watchUrlFor(id);
    const copied = await copyToClipboard(url);
    if (copied) setStatus('Video link copied!', 'ok');
    else setStatus(`Clipboard access was denied. Copy this link manually: ${url}`, 'error');
  }

  async function downloadSelected() {
    const format = state.formats.find((item) => item.id === (ui.select && ui.select.value)) ||
      state.formats[0];
    if (!format) {
      setStatus('Scan the video first, then choose a format.', 'error');
      return;
    }
    if (ui.download) ui.download.disabled = true;
    setStatus('Starting the download in the local engine…', 'busy');

    const response = await send(
      MSG.YT_DOWNLOAD,
      {
        formatId: format.id,
        ext: format.format,
        needsAudio: format.needsAudio === true,
        formatLabel: format.label,
        title: state.title
      },
      55_000
    );

    if (!response.ok) {
      if (ui.download) ui.download.disabled = false;
      setStatus(response.error || 'The download could not be started.', 'error');
      return;
    }
    const data = response.data || {};
    if (!data.jobId) {
      if (ui.download) ui.download.disabled = false;
      setStatus(data.error || 'The engine did not return a job.', 'error');
      return;
    }
    state.jobId = data.jobId;
    if (ui.progress) ui.progress.hidden = false;
    if (ui.pathEl) ui.pathEl.textContent = '';
    setStatus(
      `Download started${data.folder ? ` · ${data.folder}` : ''}. You can close this panel; the download continues.`,
      'ok'
    );
    startPolling();
  }

  function stageText(job) {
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

  function paintJob(job) {
    const percent = Math.min(100, Math.max(0, Number(job.percent) || 0));
    if (ui.bar) ui.bar.style.width = `${job.status === 'completed' ? 100 : percent}%`;
    if (ui.pct) {
      const parts = [stageText(job)];
      if (job.status === 'downloading' || job.status === 'processing' || job.status === 'merging') {
        if (percent) parts.push(`${percent}%`);
      }
      if (job.speed) parts.push(`${Math.round(Number(job.speed) / 1024)} KB/s`);
      if (job.eta) parts.push(`${Math.round(Number(job.eta))}s left`);
      if (job.status === 'failed') parts.push(job.error || 'the download failed');
      ui.pct.textContent = parts.join(' · ');
      ui.pct.className = `pct${job.status === 'failed' ? ' error' : ''}`;
    }
    if (job.status === 'completed') {
      if (ui.pathEl) ui.pathEl.textContent = job.finalPath || job.outputFilename || '';
      setStatus(
        `Saved${job.outputFilename ? ` ${job.outputFilename}` : ''}${job.outputFolder ? ` to ${job.outputFolder}` : ''}.`,
        'ok'
      );
      if (ui.download) ui.download.disabled = false;
    } else if (job.status === 'failed') {
      setStatus(job.error || 'The local engine could not finish the download.', 'error');
      if (ui.download) ui.download.disabled = false;
    } else if (job.status === 'cancelled') {
      setStatus('Download cancelled.', 'error');
      if (ui.download) ui.download.disabled = false;
    }
  }

  function startPolling() {
    if (state.poll) clearInterval(state.poll);
    const tick = async () => {
      if (!state.jobId) return;
      const response = await send(MSG.YT_JOB, { jobId: state.jobId }, 25_000);
      if (!response.ok) {
        clearInterval(state.poll);
        state.poll = null;
        setStatus(response.error || 'The job status could not be read.', 'error');
        if (ui.download) ui.download.disabled = false;
        return;
      }
      const job = response.data || {};
      paintJob(job);
      if (['completed', 'failed', 'cancelled'].includes(job.status)) {
        clearInterval(state.poll);
        state.poll = null;
      }
    };
    state.poll = setInterval(tick, 1500);
    tick();
  }

  // ------------------------------------------------------------- navigation ----

  function sync() {
    if (!ui.host) return;
    const id = videoIdFromUrl(location.href);
    const onVideo = Boolean(id);
    ui.host.style.display = onVideo ? '' : 'none';
    if (!onVideo) {
      if (state.open) setOpen(false);
      return;
    }
    if (id === state.videoId) {
      // Same video: keep any panel state, but keep the title fresh (it can arrive
      // after the navigation event).
      const title = pageTitle();
      if (title && title !== state.title) {
        state.title = title;
        paintInfo();
      }
      return;
    }

    state.videoId = id;
    state.title = pageTitle();
    state.author = pageAuthor();
    state.duration = pageDuration();
    resetFormats();
    paintInfo();
    setStatus('Video detected. Scan it to read the available formats.');
  }

  function boot() {
    if (document.getElementById(HOST_ID)) return;
    if (!document.documentElement) return;
    build();
    sync();

    try {
      document.addEventListener('yt-navigate-finish', () => setTimeout(sync, 60), true);
      document.addEventListener('yt-page-data-updated', () => setTimeout(sync, 60), true);
      window.addEventListener('popstate', () => setTimeout(sync, 60));
    } catch (error) {
      /* events are an optimisation; the URL watcher below still runs */
    }

    let lastHref = location.href;
    setInterval(() => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      sync();
    }, 700);

    window.addEventListener('resize', () => {
      const rect = ui.host.getBoundingClientRect();
      if (rect.left > window.innerWidth - 24 || rect.top > window.innerHeight - 24) {
        defaultPosition();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})(globalThis);
