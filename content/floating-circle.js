/**
 * FUTURE XY - Floating Circle Control Center.
 *
 * One circular launcher on every normal page. It opens an attached panel and never
 * navigates away: screenshots, the screen recorder, media detection, downloads,
 * download preferences, link saving, the offscreen music player, the video surface
 * (with real Picture-in-Picture), and the circle's own settings.
 *
 * The UI lives in a closed shadow root, so page CSS cannot restyle it and our CSS
 * cannot touch the page. Media detection reads only what the browser exposes:
 * <video>/<audio> elements, <source> children and performance resource entries.
 * Protected streams (HLS/DASH) and DRM media are listed but never downloaded.
 */
(function initFloatingCircle(global) {
  'use strict';

  const FXY = global.FXY;
  if (!FXY || !FXY.MSG) return;
  if (global.__FXY_FLOATING_CIRCLE__) return;
  global.__FXY_FLOATING_CIRCLE__ = true;

  const MSG = FXY.MSG;
  const CFG_KEY = 'floatingCircle';
  const PREF_KEY = 'downloadPreferences';

  const TOOLS = [
    { id: 'shot', label: 'Screenshot', icon: 'camera' },
    { id: 'rec', label: 'Recorder', icon: 'rec' },
    { id: 'detect', label: 'Detect Video', icon: 'radar' },
    { id: 'downloads', label: 'Download Media', icon: 'download' },
    { id: 'links', label: 'Save Link', icon: 'bookmark' },
    { id: 'music', label: 'Music Player', icon: 'music' },
    { id: 'video', label: 'Video Player', icon: 'video' },
    { id: 'settings', label: 'Settings', icon: 'gear' }
  ];

  const DEFAULT_CFG = {
    enabled: true,
    activation: 'hover',
    rememberPosition: true,
    size: 56,
    opacity: 94,
    autoHide: true,
    theme: 'emerald',
    x: null,
    y: null,
    tools: { shot: true, rec: true, detect: true, downloads: true, links: true, music: true, video: true, settings: true }
  };

  const DEFAULT_PREFS = {
    videoFormat: 'original',
    videoQuality: 'original',
    audioFormat: 'original',
    behavior: 'ask',
    saveLocation: 'default',
    rememberLast: true,
    lastFormat: '',
    lastQuality: '',
    playerSize: 'medium'
  };

  const THEMES = {
    emerald: '#3dffb0',
    cyan: '#4cd7ff',
    violet: '#b48cff',
    amber: '#ffc75a'
  };

  const VIDEO_EXT = /\.(mp4|webm|m4v|mov|ogv|mkv)(?:[?#]|$)/i;
  const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)(?:[?#]|$)/i;
  const STREAM_EXT = /\.(m3u8|mpd)(?:[?#]|$)/i;
  const YOUTUBE_HOST = /(^|\.)youtube\.com$|(^|\.)youtu\.be$/i;

  const chromeOk = Boolean(global.chrome && chrome.runtime && chrome.runtime.id);
  let cfg = clone(DEFAULT_CFG);
  let prefs = clone(DEFAULT_PREFS);
  let locked = false;
  let panelTool = '';
  let host = null;
  let root = null;
  let ui = {};
  let drag = null;
  let hoverTimer = 0;
  let closeTimer = 0;
  let shotTimer = 0;
  let recTimer = 0;
  let scanTimer = 0;
  let scanObserver = null;
  let items = [];
  let filter = 'video';
  let confirmItem = null;
  let music = null;
  let playlist = null;
  let video = null;
  let downloads = null;
  let modules = null;
  let moduleError = '';

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, Number(value) || 0));
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatTime(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }

  function formatBytes(bytes) {
    const size = Number(bytes) || 0;
    if (!size) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let index = 0;
    let value = size;
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index += 1;
    }
    return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
  }

  function shortUrl(url, max) {
    const text = String(url || '');
    const limit = max || 58;
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
  }

  /**
   * Real request to the worker. The worker answers {ok, data} or {ok, error}, and a
   * media route can nest its own {success, ...} envelope in data. This unwraps both,
   * exactly like utils/messaging.js, so a real success is not shown as a failure.
   */
  function request(type, payload = {}, timeout = 30_000, attempt = 0) {
    return new Promise((resolve) => {
      if (!chromeOk) {
        resolve({ success: false, error: 'The extension is not available on this page.' });
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ success: false, error: 'The extension did not answer in time. Try again.' });
      }, timeout);
      try {
        global.chrome.runtime.sendMessage({ type, payload }, (response) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const lastError = global.chrome.runtime.lastError;
          if (lastError) {
            const message = lastError.message || '';
            if (/message port closed|receiving end does not exist|could not establish|worker is unavailable/i.test(message) && attempt < 1) {
              setTimeout(() => {
                resolve(request(type, payload, timeout, attempt + 1));
              }, 300);
              return;
            }
            resolve({ success: false, error: message || 'The extension could not answer.' });
            return;
          }
          if (!response) {
            resolve({ success: false, error: 'The extension returned an empty response. Try again.' });
            return;
          }
          if (response.ok === false) {
            resolve({ success: false, error: response.error || 'The extension refused the request.' });
            return;
          }
          const data = response.data;
          if (data && typeof data === 'object' && typeof data.success === 'boolean') {
            resolve(data);
            return;
          }
          resolve({
            success: true,
            ...(data && typeof data === 'object' ? data : data === undefined ? {} : { data })
          });
        });
      } catch (error) {
        settled = true;
        clearTimeout(timer);
        resolve({ success: false, error: (error && error.message) || 'The extension is not reachable.' });
      }
    });
  }

  // ------------------------------------------------------------------ storage ----

  async function readStored() {
    if (!chromeOk) return;
    try {
      const stored = await global.chrome.storage.local.get([CFG_KEY, PREF_KEY]);
      if (stored[CFG_KEY] && typeof stored[CFG_KEY] === 'object') {
        const next = { ...clone(DEFAULT_CFG), ...stored[CFG_KEY] };
        next.tools = { ...DEFAULT_CFG.tools, ...(stored[CFG_KEY].tools || {}) };
        next.size = clamp(next.size || 56, 40, 72);
        next.opacity = clamp(Number(next.opacity) <= 1 ? Number(next.opacity) * 100 : Number(next.opacity) || 94, 30, 100);
        if (!THEMES[next.theme]) next.theme = 'emerald';
        cfg = next;
      }
      if (stored[PREF_KEY] && typeof stored[PREF_KEY] === 'object') {
        prefs = { ...clone(DEFAULT_PREFS), ...stored[PREF_KEY] };
      }
    } catch (error) {
      /* private mode or a reloaded extension: keep the defaults */
    }
  }

  async function saveCfg(patch = {}) {
    cfg = { ...cfg, ...patch };
    if (chromeOk) {
      try {
        await global.chrome.storage.local.set({ [CFG_KEY]: cfg });
      } catch (error) {
        toast('The setting could not be saved.', 'error');
      }
    }
    applyCfg();
  }

  async function savePrefs(patch = {}) {
    prefs = { ...prefs, ...patch };
    if (chromeOk) {
      try {
        await global.chrome.storage.local.set({ [PREF_KEY]: prefs });
      } catch (error) {
        toast('The download preference could not be saved.', 'error');
      }
    }
  }

  // ---------------------------------------------------------------------- css ----

  const CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    .hidden { display: none !important; }
    .wrap {
      position: fixed; inset: 0; pointer-events: none;
      font: 13px/1.45 "Segoe UI", system-ui, -apple-system, sans-serif;
      color: #e6fff6; --accent: #3dffb0; --accent-soft: rgba(61,255,176,.16);
      --bg: #070d12; --panel: rgba(8,16,21,.97); --line: rgba(61,255,176,.22);
      --muted: #8fa8a0; --danger: #ff6d7a;
    }
    .wrap[data-theme="cyan"] { --accent: #4cd7ff; --accent-soft: rgba(76,215,255,.16); --line: rgba(76,215,255,.22); }
    .wrap[data-theme="violet"] { --accent: #b48cff; --accent-soft: rgba(180,140,255,.16); --line: rgba(180,140,255,.22); }
    .wrap[data-theme="amber"] { --accent: #ffc75a; --accent-soft: rgba(255,199,90,.16); --line: rgba(255,199,90,.22); }

    .orb-wrap { position: fixed; z-index: 2147483200; pointer-events: none; }
    .orb {
      pointer-events: auto; position: relative; border: 1px solid var(--line);
      border-radius: 50%; padding: 0; cursor: pointer; color: #03130d;
      background: radial-gradient(circle at 32% 28%, rgba(255,255,255,.72), transparent 42%),
                  conic-gradient(from 210deg, var(--accent), #0b5f47 55%, var(--accent));
      box-shadow: 0 0 0 1px rgba(0,0,0,.45), 0 8px 26px rgba(0,0,0,.55), 0 0 22px var(--accent-soft);
      display: grid; place-items: center; transition: transform .18s ease, box-shadow .18s ease;
      touch-action: none; -webkit-user-select: none; user-select: none;
    }
    .orb:hover { transform: scale(1.07); box-shadow: 0 10px 32px rgba(0,0,0,.6), 0 0 30px var(--accent-soft); }
    .orb:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    .orb-core {
      position: absolute; inset: 3px; border-radius: 50%;
      background: radial-gradient(circle at 50% 40%, #0b1a16, #04090c 72%);
      display: grid; place-items: center; color: var(--accent);
      font-weight: 800; letter-spacing: .5px; font-size: .78em;
      text-shadow: 0 0 8px var(--accent-soft);
    }
    .orb-core span { transform: translateY(-1px); }
    .orb[aria-expanded="true"] .orb-core { background: radial-gradient(circle at 50% 40%, #10261f, #05100b 72%); }
    .restore {
      pointer-events: auto; position: fixed; z-index: 2147483200; width: 14px; height: 14px;
      border-radius: 50%; border: 1px solid var(--line); background: var(--accent);
      opacity: .45; cursor: pointer;
    }

    .menu {
      position: absolute; display: grid; gap: 6px; padding: 8px;
      min-width: 176px; border-radius: 16px; border: 1px solid var(--line);
      background: var(--panel); box-shadow: 0 18px 44px rgba(0,0,0,.6), 0 0 0 1px rgba(0,0,0,.4);
      backdrop-filter: blur(14px);
      transform-origin: top left; pointer-events: auto;
      animation: menu-in .16s ease-out;
    }
    @keyframes menu-in { from { opacity: 0; transform: translateY(-4px) scale(.96); } }
    .menu button {
      display: flex; align-items: center; gap: 9px; padding: 8px 10px; border-radius: 10px;
      border: 1px solid transparent; background: transparent; color: #d9fff0;
      font: inherit; cursor: pointer; text-align: left; white-space: nowrap;
    }
    .menu button:hover, .menu button:focus-visible {
      background: var(--accent-soft); border-color: var(--line); outline: none; color: #fff;
    }
    .menu svg { width: 16px; height: 16px; flex: none; color: var(--accent); }

    .panel {
      position: fixed; z-index: 2147483200; pointer-events: auto;
      width: min(382px, calc(100vw - 16px)); max-height: min(600px, calc(100vh - 16px));
      display: flex; flex-direction: column; overflow: hidden;
      border: 1px solid var(--line); border-radius: 16px;
      background: var(--panel); backdrop-filter: blur(16px);
      box-shadow: 0 22px 60px rgba(0,0,0,.65), 0 0 26px var(--accent-soft);
      color: #dcfff2; animation: panel-in .17s ease-out;
    }
    .panel.full { width: min(640px, calc(100vw - 16px)); }
    @keyframes panel-in { from { opacity: 0; transform: translateY(6px); } }
    .panel-head {
      display: flex; align-items: center; gap: 6px; padding: 8px 8px 8px 12px;
      border-bottom: 1px solid rgba(255,255,255,.07);
    }
    .panel-title { flex: 1; font-size: 12px; letter-spacing: .9px; text-transform: uppercase; color: var(--accent); font-weight: 700; }
    .icon-btn {
      width: 26px; height: 26px; display: grid; place-items: center; border-radius: 8px;
      border: 1px solid transparent; background: transparent; color: #b7d8cc; cursor: pointer; font-size: 15px; line-height: 1;
    }
    .icon-btn:hover { background: var(--accent-soft); border-color: var(--line); color: #fff; }
    .panel-body { overflow: auto; padding: 10px 12px 14px; scrollbar-width: thin; }
    .view { display: grid; gap: 10px; }
    .note { color: var(--muted); font-size: 11.5px; }
    .note.error, .status.error, .toast.error { color: var(--danger); }
    .note.ok, .status.ok { color: var(--accent); }
    .status { min-height: 16px; color: var(--muted); font-size: 11.5px; }

    .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .btn {
      display: inline-flex; align-items: center; gap: 6px; padding: 7px 11px; border-radius: 9px;
      border: 1px solid var(--line); background: rgba(255,255,255,.03); color: #e6fff6;
      font: inherit; cursor: pointer; white-space: nowrap;
    }
    .btn:hover { background: var(--accent-soft); }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: #04120c; font-weight: 700; }
    .btn.primary:hover { filter: brightness(1.08); }
    .btn.ghost { border-color: rgba(255,255,255,.12); color: #b8d6cb; }
    .btn.danger { border-color: rgba(255,109,122,.4); color: #ffb3b9; }
    .btn:disabled { opacity: .45; cursor: not-allowed; }
    .chip {
      padding: 5px 10px; border-radius: 999px; border: 1px solid var(--line);
      background: transparent; color: #a9c9bd; font: inherit; cursor: pointer; font-size: 11.5px;
    }
    .chip.on { background: var(--accent-soft); color: var(--accent); }
    .field { display: grid; gap: 4px; }
    .field > span { font-size: 11px; color: var(--muted); letter-spacing: .4px; text-transform: uppercase; }
    input[type="text"], input[type="url"], input[type="number"], select, textarea {
      width: 100%; padding: 7px 9px; border-radius: 9px; border: 1px solid rgba(255,255,255,.12);
      background: rgba(4,10,13,.85); color: #e9fff7; font: inherit;
    }
    textarea { resize: vertical; min-height: 48px; }
    input[type="range"] { width: 100%; accent-color: var(--accent); }
    input[type="checkbox"] { accent-color: var(--accent); }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .switch { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 6px 0; border-bottom: 1px solid rgba(255,255,255,.05); }
    .switch:last-child { border-bottom: 0; }
    .switch b { font-weight: 600; font-size: 12px; }
    .switch small { display: block; color: var(--muted); font-size: 10.5px; }

    .media-row {
      display: grid; grid-template-columns: 48px 1fr auto; gap: 9px; align-items: center;
      padding: 8px; border-radius: 11px; border: 1px solid rgba(255,255,255,.07);
      background: rgba(255,255,255,.02);
    }
    .thumb {
      width: 48px; height: 36px; border-radius: 7px; overflow: hidden; background: #08151a;
      display: grid; place-items: center; border: 1px solid rgba(255,255,255,.08); color: var(--accent);
    }
    .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .media-main { min-width: 0; display: grid; gap: 2px; }
    .media-title { font-weight: 600; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .media-meta { color: var(--muted); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .media-actions { display: flex; gap: 4px; }
    .media-actions .icon-btn { border: 1px solid rgba(255,255,255,.1); }
    .badge { font-size: 9.5px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--line); color: var(--accent); }
    .badge.locked { border-color: rgba(255,255,255,.15); color: var(--muted); }

    .list { display: grid; gap: 6px; }
    .progress { height: 5px; border-radius: 999px; background: rgba(255,255,255,.08); overflow: hidden; }
    .progress i { display: block; height: 100%; width: 0%; background: var(--accent); transition: width .25s ease; }
    .dl-row { display: grid; gap: 5px; padding: 8px; border: 1px solid rgba(255,255,255,.07); border-radius: 10px; }
    .dl-line { display: flex; justify-content: space-between; gap: 8px; font-size: 11.5px; }
    .dl-line b { font-weight: 600; }
    .dl-line span { color: var(--muted); }
    .dl-actions { display: flex; gap: 5px; flex-wrap: wrap; }
    .dl-actions .btn { padding: 4px 8px; font-size: 11px; }

    .confirm { border: 1px solid var(--line); background: rgba(61,255,176,.06); border-radius: 11px; padding: 9px; display: grid; gap: 7px; }

    .player-art {
      height: 96px; border-radius: 12px; border: 1px solid rgba(255,255,255,.08);
      background: linear-gradient(135deg, rgba(61,255,176,.18), rgba(0,0,0,.6) 60%), #050d10;
      background-size: cover; background-position: center; display: grid; place-items: center;
      color: var(--accent); font-weight: 800; letter-spacing: 2px; font-size: 20px;
    }
    .player-title { font-weight: 700; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .player-sub { color: var(--muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .seek { display: flex; align-items: center; gap: 7px; }
    .seek input { flex: 1; accent-color: var(--accent); }
    .seek span { color: var(--muted); font-size: 10.5px; min-width: 30px; }
    .transport { display: flex; align-items: center; justify-content: center; gap: 8px; }
    .transport .icon-btn { width: 32px; height: 32px; border: 1px solid rgba(255,255,255,.09); border-radius: 50%; font-size: 14px; }
    .transport .icon-btn.main { width: 42px; height: 42px; background: var(--accent); color: #04120c; border-color: var(--accent); font-size: 16px; }
    .vol { display: flex; align-items: center; gap: 8px; }
    .vol input[type="range"] { flex: 1; }

    .stage {
      position: relative; border-radius: 11px; overflow: hidden; background: #04090b;
      border: 1px solid rgba(255,255,255,.08); min-height: 150px; display: grid; place-items: center;
    }
    .stage video, .stage iframe { width: 100%; aspect-ratio: 16 / 9; display: block; border: 0; background: #000; }
    .stage.audio-only video, .stage.audio-only iframe { opacity: 0; pointer-events: none; }
    .stage .empty { color: var(--muted); font-size: 11.5px; padding: 14px; text-align: center; }

    .link-row { display: grid; gap: 3px; padding: 7px 8px; border-radius: 9px; border: 1px solid rgba(255,255,255,.07); }
    .link-top { display: flex; justify-content: space-between; gap: 6px; align-items: center; }
    .link-title { font-weight: 600; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .link-url { color: var(--muted); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .link-actions { display: flex; gap: 4px; }
    .link-actions button { font-size: 10px; padding: 2px 7px; }

    .toast {
      position: absolute; left: 10px; right: 10px; bottom: 10px; padding: 8px 10px;
      border-radius: 9px; background: #06281e; border: 1px solid var(--line);
      color: #dcfff2; font-size: 11.5px; box-shadow: 0 10px 26px rgba(0,0,0,.5);
    }
    .empty-note { padding: 14px 8px; text-align: center; color: var(--muted); font-size: 11.5px; }
    @media (prefers-reduced-motion: reduce) {
      .orb, .menu, .panel, .progress i { transition: none; animation: none; }
    }
  `;

  // --------------------------------------------------------------------- icons ----

  const ICONS = {
    camera: 'M4 7h3l1.2-2h7.6L17 7h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Zm8 3.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6Z',
    rec: 'M12 3a1 1 0 0 1 1 1v7l3-2 1 1.7-4 2.6V15a3 3 0 1 1-3 3 1 1 0 0 1 2 0 1 1 0 1 0 1-1v-2.7l-4-2.6L10 10l3 2V4a1 1 0 0 1 1-1Z M12 3a8 8 0 1 0 8 8h-2a6 6 0 1 1-6-6V3Z',
    radar: 'M12 2a10 10 0 1 0 10 10h-2a8 8 0 1 1-8-8V2Zm0 4a6 6 0 1 0 6 6h-2a4 4 0 1 1-4-4V6Zm0 4a2 2 0 1 0 2 2h-2v-2Z',
    download: 'M11 3h2v8.2l2.9-2.9 1.4 1.4L12 15 6.7 9.7 8.1 8.3 11 11.2V3ZM4 17h16v2H4v-2Z',
    bookmark: 'M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1Z',
    music: 'M9 18a3 3 0 1 1-2-2.8V6l12-2v10.2a3 3 0 1 1-2-2.8V7.2L9 8.7V18Z',
    video: 'M3 6h12a1 1 0 0 1 1 1v3.2l4.2-2.4A1 1 0 0 1 22 8.7v7l-6-3.3V17a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z',
    gear: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm0-6 1.3 2.3 2.6-.5.6 2.6 2.3 1.3-1.2 2.4 1.2 2.4-2.3 1.3-.6 2.6-2.6-.5L12 22l-1.3-2.3-2.6.5-.6-2.6L5.2 16l1.2-2.4L5.2 11l2.3-1.3.6-2.6 2.6.5L12 2Z',
    play: 'M8 5v14l11-7L8 5Z',
    pause: 'M7 5h4v14H7V5Zm6 0h4v14h-4V5Z',
    prev: 'M6 5h2v14H6V5Zm12 0v14l-9-7 9-7Z',
    next: 'M16 5h2v14h-2V5ZM6 5l9 7-9 7V5Z',
    close: 'M6 6l12 12M18 6L6 18',
    back: 'M15 5l-7 7 7 7',
    scan: 'M4 4h5v2H6v3H4V4Zm11 0h5v5h-2V6h-3V4ZM4 15h2v3h3v2H4v-5Zm14 0h2v5h-5v-2h3v-3Z',
    pip: 'M3 5h18v10H3V5Zm2 4v6h9V9H5Zm9 3h5v3h-5v-3Z'
  };

  function icon(name, size = 16) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    svg.style.fill = 'currentColor';
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name] || ICONS.gear);
    path.setAttribute('fill-rule', 'evenodd');
    svg.append(path);
    return svg;
  }

  // ----------------------------------------------------------------------- ui ----

  const TEMPLATE = `
    <div class="wrap" data-theme="emerald">
      <div class="orb-wrap">
        <button class="orb" type="button" aria-label="FUTURE XY tools" aria-expanded="false">
          <span class="orb-core"><span>XY</span></span>
        </button>
        <nav class="menu hidden" aria-label="FUTURE XY tools"></nav>
      </div>
      <section class="panel hidden" aria-label="FUTURE XY panel">
        <header class="panel-head">
          <button class="icon-btn back" type="button" title="Back to the circle"></button>
          <span class="panel-title">Tools</span>
          <button class="icon-btn close" type="button" title="Close"></button>
        </header>
        <div class="panel-body">
          <div class="view" data-view="detect">
            <div class="row">
              <button class="chip on" data-filter="video" type="button">Videos</button>
              <button class="chip" data-filter="audio" type="button">Audio</button>
              <span class="badge" data-role="count">0</span>
              <button class="btn ghost" data-role="rescan" type="button">Scan</button>
            </div>
            <div class="list" data-role="media-list"></div>
            <div class="status" data-role="detect-status"></div>
            <p class="note">Only media the page exposes can be detected. Protected streams (HLS/DASH), DRM video and blob streams are shown but cannot be downloaded.</p>
          </div>

          <div class="view hidden" data-view="downloads">
            <div class="row" style="justify-content:space-between">
              <span class="badge" data-role="dl-count">0 downloads</span>
              <span class="row">
                <button class="btn ghost" data-role="dl-prefs" type="button">Preferences</button>
                <button class="btn ghost" data-role="dl-refresh" type="button">Refresh</button>
              </span>
            </div>
            <div class="list" data-role="dl-list"></div>
            <div class="status" data-role="dl-status"></div>
          </div>

          <div class="view hidden" data-view="prefs">
            <div class="grid2">
              <label class="field"><span>Video format</span>
                <select data-pref="videoFormat">
                  <option value="original">Original format</option>
                  <option value="mp4">MP4</option>
                  <option value="webm">WebM</option>
                </select>
              </label>
              <label class="field"><span>Video quality</span>
                <select data-pref="videoQuality">
                  <option value="original">Original quality</option>
                  <option value="best">Best available</option>
                  <option value="2160">2160p (4K)</option>
                  <option value="1440">1440p</option>
                  <option value="1080">1080p</option>
                  <option value="720">720p</option>
                  <option value="480">480p</option>
                  <option value="360">360p</option>
                </select>
              </label>
              <label class="field"><span>Audio format</span>
                <select data-pref="audioFormat">
                  <option value="original">Original format</option>
                  <option value="mp3">MP3</option>
                  <option value="wav">WAV</option>
                  <option value="m4a">M4A</option>
                </select>
              </label>
              <label class="field"><span>Save location</span>
                <select data-pref="saveLocation">
                  <option value="default">Default download folder</option>
                  <option value="ask">Ask where to save each file</option>
                </select>
              </label>
              <label class="field"><span>Download behavior</span>
                <select data-pref="behavior">
                  <option value="ask">Ask before every download</option>
                  <option value="auto">Download immediately</option>
                </select>
              </label>
            </div>
            <label class="switch"><span><b>Remember the last format and quality</b>
              <small>Used as the next default choice.</small></span>
              <input type="checkbox" data-pref="rememberLast"></label>
            <p class="note" data-role="prefs-note">A direct media file has one file and one quality. Chrome downloads exactly that file: the extension does not re-encode it and does not bypass a stream. MP3/WAV/M4A conversion is only offered when the source is an audio file that Chrome's download manager can save.</p>
            <div class="row"><button class="btn primary" data-role="prefs-save" type="button">Save preferences</button>
              <button class="btn ghost" data-role="prefs-to-downloads" type="button">Download Manager</button></div>
            <div class="status" data-role="prefs-status"></div>
          </div>

          <div class="view hidden" data-view="links">
            <label class="field"><span>Title</span><input type="text" data-link="title" maxlength="300"></label>
            <label class="field"><span>URL</span><input type="url" data-link="url" maxlength="2000"></label>
            <div class="grid2">
              <label class="field"><span>Category</span><select data-link="category"></select></label>
              <label class="field"><span>Notes</span><input type="text" data-link="notes" maxlength="300"></label>
            </div>
            <div class="row"><button class="btn primary" data-role="link-save" type="button">Save link</button>
              <button class="btn ghost" data-role="link-page" type="button">Use this page</button></div>
            <div class="status" data-role="link-status"></div>
            <div class="list" data-role="link-list"></div>
          </div>

          <div class="view hidden" data-view="music">
            <div class="player-art" data-role="music-art">FUTURE XY</div>
            <div class="player-title" data-role="music-title">Nothing playing</div>
            <div class="player-sub" data-role="music-sub">Add a track to start</div>
            <div class="seek"><span data-role="music-elapsed">0:00</span>
              <input type="range" min="0" max="0" step="1" value="0" data-role="music-seek">
              <span data-role="music-duration">0:00</span></div>
            <div class="transport">
              <button class="icon-btn" type="button" data-role="music-prev" title="Previous"></button>
              <button class="icon-btn main" type="button" data-role="music-play" title="Play or pause"></button>
              <button class="icon-btn" type="button" data-role="music-next" title="Next"></button>
            </div>
            <div class="vol">
              <button class="icon-btn" type="button" data-role="music-mute" title="Mute">🔈</button>
              <input type="range" min="0" max="1" step="0.01" value="1" data-role="music-volume">
              <select data-role="music-rate" title="Playback speed">
                <option value="0.75">0.75×</option><option value="1" selected>1×</option>
                <option value="1.25">1.25×</option><option value="1.5">1.5×</option>
                <option value="1.75">1.75×</option><option value="2">2×</option>
              </select>
              <button class="icon-btn" type="button" data-role="music-repeat" title="Repeat">↻</button>
              <button class="icon-btn" type="button" data-role="music-shuffle" title="Shuffle">⤨</button>
            </div>
            <div class="row">
              <input type="text" placeholder="Paste an audio URL" data-role="music-url">
              <button class="btn" type="button" data-role="music-add">Add</button>
            </div>
            <div class="status" data-role="music-status"></div>
            <div class="row"><span class="badge" data-role="music-count">0 tracks</span>
              <button class="btn ghost" type="button" data-role="music-download">Download track</button></div>
            <div class="hidden" data-role="music-dlp-container"></div>
            <ul class="list" data-role="music-list" style="list-style:none;margin:0;padding:0"></ul>
          </div>

          <div class="view hidden" data-view="video">
            <div class="stage" data-role="video-stage">
              <div class="empty" data-role="video-empty">Detect a video, then press Play. Direct MP4/WebM files and YouTube's official embed are supported.</div>
              <video data-role="video" playsinline></video>
              <iframe data-role="video-frame" allow="autoplay; encrypted-media; picture-in-picture; fullscreen"></iframe>
            </div>
            <div class="seek"><span data-role="video-elapsed">0:00</span>
              <input type="range" min="0" max="0" step="1" value="0" data-role="video-seek">
              <span data-role="video-duration">0:00</span></div>
            <div class="transport">
              <button class="icon-btn main" type="button" data-role="video-play" title="Play or pause"></button>
              <button class="icon-btn" type="button" data-role="video-mute" title="Mute">🔈</button>
              <input type="range" min="0" max="1" step="0.01" value="1" data-role="video-volume">
              <select data-role="video-rate" title="Playback speed">
                <option value="0.75">0.75×</option><option value="1" selected>1×</option>
                <option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option>
              </select>
            </div>
            <div class="row">
              <input type="text" placeholder="Paste a video or YouTube URL" data-role="video-url">
              <button class="btn" type="button" data-role="video-load">Load</button>
            </div>
            <div class="row">
              <button class="btn ghost" type="button" data-role="video-size" data-size="mini">Mini</button>
              <button class="btn ghost" type="button" data-role="video-size" data-size="medium">Medium</button>
              <button class="btn ghost" type="button" data-role="video-size" data-size="full">Full</button>
            </div>
            <div class="row">
              <button class="btn" type="button" data-role="video-pip"></button>
              <button class="btn ghost" type="button" data-role="video-audio">PIN Audio Only</button>
              <button class="btn ghost" type="button" data-role="video-fullscreen">Fullscreen</button>
              <button class="btn ghost" type="button" data-role="video-download">Download</button>
            </div>
            <div class="hidden" data-role="video-dlp-container"></div>
            <div class="status" data-role="video-status"></div>
            <p class="note">Picture-in-Picture is real Chrome PiP from this click. For YouTube, Chrome opens the video in its Document Picture-in-Picture window when this Chrome build supports it. PIN Audio Only hides the picture and keeps the same player running. Position, volume and speed are kept between modes.</p>
          </div>

          <div class="view hidden" data-view="shot">
            <div class="row">
              <button class="btn" type="button" data-shot="visible">Visible area</button>
              <button class="btn" type="button" data-shot="full">Full page</button>
              <button class="btn" type="button" data-shot="area">Selected area</button>
              <button class="btn" type="button" data-shot="element">Element</button>
            </div>
            <div class="grid2">
              <label class="field"><span>Format</span>
                <select data-role="shot-format"><option value="png">PNG</option><option value="jpg">JPG</option><option value="pdf">PDF</option></select></label>
              <label class="field"><span>JPG/PDF quality</span>
                <input type="range" min="40" max="100" value="92" data-role="shot-quality"></label>
            </div>
            <div class="row"><button class="btn ghost" type="button" data-role="shot-cancel">Cancel</button>
              <button class="btn ghost" type="button" data-role="shot-download">Download last</button></div>
            <div class="progress"><i data-role="shot-bar"></i></div>
            <div class="status" data-role="shot-status">Ready.</div>
            <p class="note">Capture keeps running if this panel closes. Area and Element need one click or drag on the page.</p>
          </div>

          <div class="view hidden" data-view="rec">
            <div class="grid2">
              <label class="field"><span>Source</span>
                <select data-role="rec-mode"><option value="tab">This tab</option><option value="screen">Screen or window</option></select></label>
              <label class="field"><span>Quality</span>
                <select data-role="rec-quality"><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></select></label>
            </div>
            <label class="switch"><span><b>Microphone</b><small>Ask Chrome for microphone access.</small></span>
              <input type="checkbox" data-role="rec-mic"></label>
            <label class="switch"><span><b>System audio</b><small>Where Chrome supports it.</small></span>
              <input type="checkbox" data-role="rec-sound" checked></label>
            <div class="row">
              <button class="btn primary" type="button" data-role="rec-start">Start</button>
              <button class="btn ghost" type="button" data-role="rec-pause">Pause</button>
              <button class="btn ghost" type="button" data-role="rec-resume">Resume</button>
              <button class="btn danger" type="button" data-role="rec-stop">Stop</button>
            </div>
            <div class="status" data-role="rec-status">Idle.</div>
            <p class="note">The recorder runs in the extension's offscreen document, so closing the circle does not stop it. Chrome's own picker decides what can be recorded.</p>
          </div>

          <div class="view hidden" data-view="settings">
            <label class="switch"><span><b>Floating circle</b><small>Hide it on every page. A small dot restores it.</small></span>
              <input type="checkbox" data-cfg="enabled"></label>
            <label class="switch"><span><b>Open menu on hover</b><small>Off means click only.</small></span>
              <input type="checkbox" data-cfg="hover"></label>
            <label class="switch"><span><b>Remember position</b><small>Keep the circle where you dropped it.</small></span>
              <input type="checkbox" data-cfg="rememberPosition"></label>
            <label class="switch"><span><b>Auto-hide the menu</b><small>Close the menu when the pointer leaves.</small></span>
              <input type="checkbox" data-cfg="autoHide"></label>
            <div class="grid2">
              <label class="field"><span>Size <b data-role="size-value">56</b> px</span>
                <input type="range" min="40" max="72" value="56" data-cfg="size"></label>
              <label class="field"><span>Opacity <b data-role="opacity-value">94</b>%</span>
                <input type="range" min="30" max="100" value="94" data-cfg="opacity"></label>
            </div>
            <label class="field"><span>Theme</span>
              <select data-cfg="theme">
                <option value="emerald">Emerald</option><option value="cyan">Cyan</option>
                <option value="violet">Violet</option><option value="amber">Amber</option>
              </select></label>
            <div class="field"><span>Tools in the menu</span><div class="row" data-role="tool-toggles"></div></div>
            <div class="row"><button class="btn ghost" type="button" data-role="settings-prefs">Download preferences</button>
              <button class="btn ghost" type="button" data-role="settings-reset">Reset circle</button></div>
            <div class="status" data-role="settings-status"></div>
          </div>
        </div>
        <div class="toast hidden" role="status"></div>
      </section>
      <div class="restore hidden" title="Show the FUTURE XY circle"></div>
      <style></style>
    </div>
  `;

  function toast(text, kind = '') {
    if (!ui.toast) return;
    ui.toast.textContent = text || '';
    ui.toast.className = `toast${kind ? ` ${kind}` : ''}${text ? '' : ' hidden'}`;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => {
      ui.toast.classList.add('hidden');
    }, 4200);
  }

  function applyCfg() {
    if (!ui.wrap) return;
    ui.wrap.dataset.theme = cfg.theme;
    const hex = THEMES[cfg.theme] || THEMES.emerald;
    const soft = `${hex}29`;
    ui.wrap.style.setProperty('--accent', hex);
    ui.wrap.style.setProperty('--accent-soft', soft);
    ui.wrap.style.setProperty('--line', soft);
    const size = clamp(cfg.size, 40, 72);
    ui.orb.style.width = `${size}px`;
    ui.orb.style.height = `${size}px`;
    ui.orb.style.opacity = String(clamp(cfg.opacity, 30, 100) / 100);
    ui.wrap.classList.toggle('is-disabled', !cfg.enabled);
    ui.orbWrap.classList.toggle('hidden', !cfg.enabled);
    ui.restore.classList.toggle('hidden', cfg.enabled);
    renderMenu();
    positionAll();
    if (ui.toolToggles) {
      ui.toolToggles.textContent = '';
      for (const tool of TOOLS) {
        const label = el('label', 'row');
        label.style.fontSize = '11.5px';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = cfg.tools[tool.id] !== false;
        box.addEventListener('change', () => {
          const next = { ...cfg.tools, [tool.id]: box.checked };
          void saveCfg({ tools: next });
        });
        label.append(box, document.createTextNode(tool.label));
        ui.toolToggles.append(label);
      }
    }
  }

  function positionAll() {
    if (!ui.orbWrap) return;
    const size = clamp(cfg.size, 40, 72);
    let x = Number(cfg.x);
    let y = Number(cfg.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      x = global.innerWidth - size - 22;
      y = Math.round(global.innerHeight * 0.62);
    }
    x = clamp(x, 4, global.innerWidth - size - 4);
    y = clamp(y, 4, global.innerHeight - size - 4);
    ui.orbWrap.style.left = `${x}px`;
    ui.orbWrap.style.top = `${y}px`;
    ui.orb.style.width = `${size}px`;
    ui.orb.style.height = `${size}px`;
    ui.restore.style.left = `${x + size / 2 - 7}px`;
    ui.restore.style.top = `${y + size / 2 - 7}px`;

    if (!ui.menu.classList.contains('hidden')) {
      const spaceRight = global.innerWidth - (x + size);
      const openLeft = spaceRight < 200 && x > 200;
      ui.menu.style.left = openLeft ? 'auto' : `${size + 10}px`;
      ui.menu.style.right = openLeft ? `${size + 10}px` : 'auto';
      ui.menu.style.top = `${clamp(y - 8, 8, global.innerHeight - 260)}px`;
    }
    if (!ui.panel.classList.contains('hidden')) {
      const panelWidth = ui.panel.offsetWidth || 382;
      const panelHeight = Math.min(ui.panel.offsetHeight || 500, global.innerHeight - 16);
      let left = x + size + 12;
      if (left + panelWidth > global.innerWidth - 8) left = x - panelWidth - 12;
      left = clamp(left, 8, Math.max(8, global.innerWidth - panelWidth - 8));
      const top = clamp(y - 60, 8, Math.max(8, global.innerHeight - panelHeight - 8));
      ui.panel.style.left = `${left}px`;
      ui.panel.style.top = `${top}px`;
    }
  }

  function renderMenu() {
    if (!ui.menu) return;
    ui.menu.textContent = '';
    for (const tool of TOOLS) {
      if (cfg.tools[tool.id] === false) continue;
      const button = el('button');
      button.type = 'button';
      button.dataset.tool = tool.id;
      button.append(icon(tool.icon), document.createTextNode(tool.label));
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        openPanel(tool.id);
      });
      ui.menu.append(button);
    }
  }

  function setMenuOpen(open) {
    clearTimeout(hoverTimer);
    clearTimeout(closeTimer);
    ui.menu.classList.toggle('hidden', !open);
    ui.orb.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) positionAll();
  }

  function openPanel(toolId) {
    if (!cfg.enabled) return;
    panelTool = toolId;
    ui.panelTool.textContent = (TOOLS.find((t) => t.id === toolId) || {}).label || 'Tools';
    for (const view of ui.views) view.classList.toggle('hidden', view.dataset.view !== toolId);
    ui.panel.classList.remove('hidden');
    ui.panel.classList.toggle('full', toolId === 'video' && prefs.playerSize === 'full');
    setMenuOpen(false);
    positionAll();
    stopTimers();
    if (toolId === 'detect') {
      scanMedia();
      watchMedia(true);
    } else {
      watchMedia(false);
    }
    if (toolId === 'downloads') void ensureDownloads().then(() => downloads.refresh());
    if (toolId === 'music') void ensureMusic();
    if (toolId === 'video') void ensureVideo();
    if (toolId === 'shot') pollShot(true);
    if (toolId === 'rec') pollRec(true);
    if (toolId === 'links') void loadLinks();
    if (toolId === 'settings') paintSettings();
    if (toolId === 'prefs') paintPrefs();
    ui.panelBody.scrollTop = 0;
  }

  function closePanel() {
    panelTool = '';
    ui.panel.classList.add('hidden');
    stopTimers();
    watchMedia(false);
    if (!locked) setMenuOpen(false);
  }

  function stopTimers() {
    clearInterval(shotTimer);
    clearInterval(recTimer);
    shotTimer = 0;
    recTimer = 0;
  }

  function paintSettings() {
    if (!ui.settings) return;
    const set = (name, value) => {
      const node = ui.settings.querySelector(`[data-cfg="${name}"]`);
      if (!node) return;
      if (node.type === 'checkbox') node.checked = Boolean(value);
      else node.value = String(value);
    };
    set('enabled', cfg.enabled);
    set('hover', cfg.activation !== 'click');
    set('rememberPosition', cfg.rememberPosition);
    set('autoHide', cfg.autoHide);
    set('size', clamp(cfg.size, 40, 72));
    set('opacity', Math.round(clamp(cfg.opacity, 30, 100)));
    set('theme', cfg.theme);
    ui.sizeValue.textContent = String(clamp(cfg.size, 40, 72));
    ui.opacityValue.textContent = String(Math.round(clamp(cfg.opacity, 30, 100)));
    applyCfg();
  }

  function paintPrefs() {
    for (const node of ui.prefsView.querySelectorAll('[data-pref]')) {
      const key = node.dataset.pref;
      if (node.type === 'checkbox') node.checked = prefs[key] !== false;
      else node.value = String(prefs[key] ?? '');
    }
  }

  // ---------------------------------------------------------------- detection ----

  function classifyUrl(raw) {
    let url = '';
    try {
      url = new URL(String(raw), location.href).href;
    } catch (error) {
      return null;
    }
    if (!/^https?:/i.test(url)) return null;
    const stream = url.match(STREAM_EXT);
    if (stream) return { kind: 'stream', format: stream[1].toLowerCase(), url };
    const videoMatch = url.match(VIDEO_EXT);
    if (videoMatch) return { kind: 'video', format: videoMatch[1].toLowerCase(), url };
    const audioMatch = url.match(AUDIO_EXT);
    if (audioMatch) return { kind: 'audio', format: audioMatch[1].toLowerCase(), url };
    return null;
  }

  function extOf(url) {
    const found = String(url).match(/\.([a-z0-9]{2,5})(?:[?#]|$)/i);
    return found ? found[1].toLowerCase() : '';
  }

  function fileTitle(url) {
    try {
      const path = new URL(url).pathname;
      const base = decodeURIComponent(path.split('/').filter(Boolean).pop() || '');
      return base.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_-]+/g, ' ').trim() || 'Media';
    } catch (error) {
      return 'Media';
    }
  }

  function pageTitleFor(node) {
    const candidates = [
      node.getAttribute('title'),
      node.getAttribute('aria-label'),
      node.dataset && node.dataset.title
    ];
    const figure = node.closest('figure');
    if (figure) {
      const caption = figure.querySelector('figcaption');
      if (caption && caption.textContent) candidates.push(caption.textContent);
    }
    for (const value of candidates) {
      const text = String(value || '').trim();
      if (text && text.length < 160) return text;
    }
    return String(document.title || '').trim() || 'Video on this page';
  }

  function addItem(raw) {
    if (!raw || !raw.url) return;
    const existing = items.find((item) => item.url === raw.url);
    if (existing) {
      existing.duration = existing.duration || raw.duration || 0;
      existing.width = existing.width || raw.width || 0;
      existing.height = existing.height || raw.height || 0;
      existing.poster = existing.poster || raw.poster || '';
      existing.element = existing.element || raw.element || null;
      return;
    }
    items.push(raw);
  }

  function scanMedia() {
    const found = [];
    for (const node of document.querySelectorAll('video, audio')) {
      const tag = node.tagName.toLowerCase();
      const current = node.currentSrc || node.getAttribute('src') || '';
      const sources = [...node.querySelectorAll('source')].map((s) => s.src).filter(Boolean);
      const candidate = current || sources[0] || '';
      if (!candidate) continue;
      const blob = /^blob:/i.test(candidate);
      const classified = blob ? { kind: tag === 'audio' ? 'audio' : 'video', format: '', url: candidate } : classifyUrl(candidate);
      if (!classified) continue;
      found.push({
        id: `${classified.kind}:${candidate}`,
        kind: blob ? 'blob' : classified.kind,
        mediaKind: tag === 'audio' ? 'audio' : 'video',
        url: candidate,
        blob,
        format: blob ? 'blob' : classified.format,
        title: pageTitleFor(node),
        host: blob ? location.hostname : safeHost(candidate),
        duration: Number.isFinite(node.duration) ? Math.round(node.duration) : 0,
        width: node.videoWidth || 0,
        height: node.videoHeight || 0,
        poster: /^https?:/i.test(node.poster || '') ? node.poster : '',
        downloadable: !blob && classified.kind !== 'stream',
        reason: blob
          ? 'This is a page-generated blob stream. The file does not exist as a separate URL, so it cannot be downloaded.'
          : classified.kind === 'stream'
            ? 'This is a protected streaming manifest. The extension does not bypass it.'
            : '',
        source: 'page element'
      });
    }

    const resources = performance.getEntriesByType('resource') || [];
    for (const entry of resources.slice(-400)) {
      const classified = classifyUrl(entry.name);
      if (!classified) continue;
      found.push({
        id: `${classified.kind}:${classified.url}`,
        kind: classified.kind,
        mediaKind: classified.kind === 'audio' ? 'audio' : 'video',
        url: classified.url,
        blob: false,
        format: classified.format,
        title: fileTitle(classified.url),
        host: safeHost(classified.url),
        duration: 0,
        width: 0,
        height: 0,
        poster: '',
        downloadable: classified.kind !== 'stream',
        reason: classified.kind === 'stream' ? 'This is a protected streaming manifest. The extension does not bypass it.' : '',
        source: 'page resource'
      });
    }

    // YouTube's own page exposes the video through the player, not as a file.
    if (YOUTUBE_HOST.test(location.hostname)) {
      const match = location.href.match(/(?:[?&]v=|youtu\.be\/|\/shorts\/)([A-Za-z0-9_-]{11})/);
      if (match) {
        const element = document.querySelector('video');
        found.push({
          id: `youtube:${match[1]}`,
          kind: 'youtube',
          mediaKind: 'video',
          url: `https://www.youtube.com/watch?v=${match[1]}`,
          blob: false,
          format: 'embed',
          title: String(document.title || 'YouTube video').replace(/\s*-\s*YouTube$/, ''),
          host: 'youtube.com',
          duration: element && Number.isFinite(element.duration) ? Math.round(element.duration) : 0,
          width: element ? element.videoWidth : 0,
          height: element ? element.videoHeight : 0,
          poster: `https://i.ytimg.com/vi/${match[1]}/mqdefault.jpg`,
          downloadable: false,
          reason: 'YouTube controls this stream. The extension plays it in the official embed and does not download it.',
          source: 'YouTube page',
          videoId: match[1]
        });
      }
    }

    // Merge: keep live element data, drop entries that left the page.
    const byUrl = new Map();
    for (const item of found) byUrl.set(item.url, item);
    const merged = [];
    for (const item of items) {
      const live = byUrl.get(item.url);
      merged.push(live ? { ...item, ...live, poster: item.poster || live.poster } : item);
      byUrl.delete(item.url);
    }
    for (const item of byUrl.values()) merged.push(item);
    items = merged;

    renderDetect();
  }

  function safeHost(url) {
    try {
      return new URL(url).hostname;
    } catch (error) {
      return location.hostname;
    }
  }

  function watchMedia(on) {
    if (on && !scanObserver) {
      scanObserver = new MutationObserver(() => {
        clearTimeout(scanTimer);
        scanTimer = setTimeout(() => scanMedia(), 700);
      });
      scanObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'poster']
      });
      document.addEventListener('loadedmetadata', scheduleScan, true);
      document.addEventListener('durationchange', scheduleScan, true);
      scheduleScan();
    } else if (!on && scanObserver) {
      scanObserver.disconnect();
      scanObserver = null;
      document.removeEventListener('loadedmetadata', scheduleScan, true);
      document.removeEventListener('durationchange', scheduleScan, true);
      clearTimeout(scanTimer);
      scanTimer = 0;
    }
  }

  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => scanMedia(), 900);
  }

  function renderDetect() {
    if (!ui.mediaList) return;
    const wanted = filter === 'audio' ? ['audio'] : ['video', 'youtube', 'stream', 'blob'];
    const rows = items.filter((item) => {
      if (filter === 'audio') return item.mediaKind === 'audio';
      return wanted.includes(item.kind) && item.mediaKind !== 'audio';
    });
    ui.count.textContent = String(rows.length);
    ui.mediaList.textContent = '';
    if (!rows.length) {
      ui.mediaList.append(el('div', 'empty-note', filter === 'audio' ? 'No audio found yet. Play a track or load more of the page.' : 'No video found yet. Play a video or load more of the page.'));
    }
    for (const item of rows) {
      ui.mediaList.append(mediaRow(item));
    }
    if (confirmItem) ui.mediaList.prepend(confirmCard(confirmItem));
    ui.detectStatus.textContent = `${items.length} source${items.length === 1 ? '' : 's'} on this page.`;
  }

  function mediaRow(item) {
    const row = el('div', 'media-row');
    const thumb = el('div', 'thumb');
    if (item.poster) {
      const img = document.createElement('img');
      img.src = item.poster;
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      thumb.append(img);
    } else {
      thumb.append(icon(item.mediaKind === 'audio' ? 'music' : 'video', 18));
    }

    const main = el('div', 'media-main');
    main.append(el('div', 'media-title', item.title || fileTitle(item.url)));
    const bits = [];
    if (item.duration) bits.push(formatTime(item.duration));
    if (item.width && item.height) bits.push(`${item.width}×${item.height}`);
    if (item.format) bits.push(String(item.format).toUpperCase());
    bits.push(item.host);
    if (item.source) bits.push(item.source);
    main.append(el('div', 'media-meta', bits.join(' · ')));
    if (item.reason) main.append(el('div', 'media-meta', item.reason));

    const actions = el('div', 'media-actions');
    const play = el('button', 'icon-btn');
    play.type = 'button';
    play.title = item.mediaKind === 'audio' ? 'Play in the music player' : 'Play in the video player';
    play.append(icon('play', 13));
    play.addEventListener('click', () => void playItem(item));
    actions.append(play);

    const download = el('button', 'icon-btn');
    download.type = 'button';
    download.title = item.downloadable ? 'Download' : 'Not downloadable';
    download.append(icon('download', 13));
    download.disabled = !item.downloadable;
    download.addEventListener('click', () => askDownload(item));
    actions.append(download);

    if (item.downloadable) {
      const badge = el('span', 'badge', 'file');
      actions.append(badge);
    } else {
      actions.append(el('span', 'badge locked', 'locked'));
    }

    row.append(thumb, main, actions);
    return row;
  }

  function confirmCard(item) {
    const card = el('div', 'confirm');
    card.append(el('div', null, `Download “${item.title || fileTitle(item.url)}”?`));
    const meta = el('div', 'note', `${String(item.format || '').toUpperCase()} · ${item.host} · ${prefs.videoQuality === 'original' ? 'original quality' : `${prefs.videoQuality}p requested`}`);
    card.append(meta);
    if (prefs.videoQuality !== 'original') {
      card.append(el('div', 'note', 'This direct file has one quality. The quality preference applies only when several formats exist.'));
    }
    if (item.mediaKind === 'audio' && prefs.audioFormat !== 'original') {
      card.append(el('div', 'note', `The file is saved in its original format (${String(item.format || '').toUpperCase()}). The extension does not re-encode audio.`));
    }
    const row = el('div', 'row');
    const start = el('button', 'btn primary', 'Start download');
    start.type = 'button';
    start.addEventListener('click', async () => {
      start.disabled = true;
      confirmItem = null;
      await startDownload(item);
      renderDetect();
    });
    const cancel = el('button', 'btn ghost', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      confirmItem = null;
      renderDetect();
    });
    row.append(start, cancel);
    card.append(row);
    return card;
  }

  function askDownload(item) {
    if (!item.downloadable) {
      toast(item.reason || 'This source cannot be downloaded.', 'error');
      return;
    }
    if (prefs.behavior === 'auto' && prefs.saveLocation === 'default') {
      void startDownload(item);
      return;
    }
    confirmItem = item;
    renderDetect();
  }

  async function startDownload(item) {
    try {
      const center = await ensureDownloads();
      const payload = {
        url: item.url,
        title: item.title,
        format: extOf(item.url),
        kind: item.mediaKind || 'video',
        saveAs: prefs.saveLocation === 'ask'
      };
      const result = await center.start(payload);
      if (result && result.success) {
        toast(`Download started: ${item.title || fileTitle(item.url)}`, 'ok');
        if (prefs.rememberLast) {
          await savePrefs({
            lastFormat: extOf(item.url) || prefs.videoFormat,
            lastQuality: prefs.videoQuality
          });
        }
        if (panelTool === 'downloads') void center.refresh();
      } else {
        toast((result && result.error) || 'The download could not start.', 'error');
      }
    } catch (error) {
      toast((error && error.message) || 'The download could not start.', 'error');
    }
  }

  async function playItem(item) {
    try {
      if (item.mediaKind === 'audio' || item.kind === 'audio') {
        const mod = await ensureMusic();
        if (!mod) return;
        const track = {
          id: `det-${item.id}`,
          kind: 'audio',
          source: 'url',
          url: item.url,
          title: item.title || fileTitle(item.url),
          artist: item.host,
          duration: item.duration || 0
        };
        music.addTracks([track], { play: true });
        openPanel('music');
        return;
      }
      const player = await ensureVideo();
      if (!player) return;
      openPanel('video');
      await player.loadTrack(
        {
          id: `det-${item.id}`,
          kind: item.kind === 'youtube' ? 'youtube' : 'video',
          source: 'url',
          url: item.url,
          videoId: item.videoId || '',
          title: item.title,
          duration: item.duration || 0,
          poster: item.poster || ''
        },
        { autoplay: true }
      );
    } catch (error) {
      toast((error && error.message) || 'That media could not be opened.', 'error');
    }
  }

  // ----------------------------------------------------------------- downloads ----

  function ensureDownloads() {
    if (downloads) return Promise.resolve(downloads);
    return importModules().then((mod) => {
      if (!mod) throw new Error(moduleError || 'The download module is not available.');
      if (!downloads) {
        downloads = mod.md.createDownloadCenter({
          list: ui.dlList,
          count: ui.dlCount,
          status: ui.dlStatus,
          onToast: toast,
          onChange: (listItems) => {
            ui.dlCount.textContent = `${listItems.length} download${listItems.length === 1 ? '' : 's'}`;
          }
        });
      }
      return downloads;
    });
  }

  // -------------------------------------------------------------------- music ----

  function importModules() {
    if (modules) return Promise.resolve(modules);
    if (moduleError) return Promise.resolve(null);
    if (!chromeOk) {
      moduleError = 'The extension is not available on this page.';
      return Promise.resolve(null);
    }
    const base = global.chrome.runtime.getURL('');
    return Promise.all([
      import(`${base}utils/player-client.js`),
      import(`${base}utils/media-download.js`),
      import(`${base}utils/video-client.js`),
      import(`${base}player/media-model.js`),
      import(`${base}utils/download-panel.js`)
    ])
      .then(([pc, md, vc, model, dlp]) => {
        modules = { pc, md, vc, model, dlp };
        return modules;
      })
      .catch((error) => {
        moduleError = (error && error.message) || 'The media modules could not be loaded.';
        toast(moduleError, 'error');
        return null;
      });
  }

  function ensureVideoDlPanel() {
    if (!ui.videoDlContainer) return Promise.resolve(null);
    if (modules && modules.dlp) {
      if (!ensureVideoDlPanel.instance) {
        ensureVideoDlPanel.instance = modules.dlp.createDownloadPanel(ui.videoDlContainer, {
          onToast: toast,
          onStarted: () => {
            if (downloads) setTimeout(() => void downloads.refresh(), 600);
          }
        });
        ui.videoDlContainer.classList.remove('hidden');
      }
      return Promise.resolve(ensureVideoDlPanel.instance);
    }
    return importModules().then((mod) => {
      if (!mod) {
        toast(moduleError || 'The download panel could not be loaded.', 'error');
        return null;
      }
      return ensureVideoDlPanel();
    });
  }

  function ensureMusicDlPanel() {
    if (!ui.musicDlContainer) return Promise.resolve(null);
    ui.musicDlContainer.classList.remove('hidden');
    if (modules && modules.dlp) {
      if (!ensureMusicDlPanel.instance) {
        ensureMusicDlPanel.instance = modules.dlp.createDownloadPanel(ui.musicDlContainer, {
          onToast: toast,
          onStarted: () => {
            if (downloads) setTimeout(() => void downloads.refresh(), 600);
          }
        });
      }
      return Promise.resolve(ensureMusicDlPanel.instance);
    }
    return importModules().then((mod) => {
      if (!mod) {
        toast(moduleError || 'The download panel could not be loaded.', 'error');
        return null;
      }
      return ensureMusicDlPanel();
    });
  }

  function ensureMusic() {
    if (music) return Promise.resolve(modules);
    return importModules().then((mod) => {
      if (!mod) {
        ui.musicStatus.textContent = moduleError;
        ui.musicStatus.classList.add('error');
        return null;
      }
      music = mod.pc.createPlayerController(
        {
          title: ui.musicTitle,
          subtitle: ui.musicSub,
          artwork: ui.musicArt,
          seek: ui.musicSeek,
          elapsed: ui.musicElapsed,
          duration: ui.musicDuration,
          play: ui.musicPlay,
          prev: ui.musicPrev,
          next: ui.musicNext,
          mute: ui.musicMute,
          volume: ui.musicVolume,
          rate: ui.musicRate,
          repeat: ui.musicRepeat,
          shuffle: ui.musicShuffle,
          status: ui.musicStatus
        },
        {
          onToast: toast,
          onState: (state) => {
            ui.musicCount.textContent = `${(state && state.queue ? state.queue.length : 0)} tracks`;
            if (playlist) playlist.render(state);
            if (!video) return;
            const snapshot = video.snapshot();
            if (snapshot && snapshot.playing && state && state.playing) video.pause();
          }
        }
      );
      playlist = mod.pc.createPlaylistView({ list: ui.musicList, count: ui.musicCount }, music, { onToast: toast });
      music.refresh();
      return mod;
    });
  }

  function ensureVideo() {
    if (video) return Promise.resolve(video);
    return importModules().then((mod) => {
      if (!mod) {
        ui.videoStatus.textContent = moduleError;
        ui.videoStatus.classList.add('error');
        return null;
      }
      video = mod.vc.createVideoPlayer(
        {
          stage: ui.videoStage,
          video: ui.videoEl,
          frame: ui.videoFrame,
          empty: ui.videoEmpty,
          seek: ui.videoSeek,
          elapsed: ui.videoElapsed,
          duration: ui.videoDuration,
          play: ui.videoPlay,
          mute: ui.videoMute,
          volume: ui.videoVolume,
          rate: ui.videoRate,
          status: ui.videoStatus
        },
        {
          onToast: toast,
          onBeforePlay: () => {
            if (music && music.state && music.state.playing) music.command('pause', {}, { quiet: true });
          },
          onChange: (snapshot) => {
            ui.videoEmpty.classList.toggle('hidden', Boolean(snapshot && snapshot.kind));
            ui.videoFrame.classList.toggle('hidden', !snapshot || snapshot.kind !== 'youtube');
            ui.videoEl.classList.toggle('hidden', !snapshot || snapshot.kind !== 'direct');
          }
        }
      );
      return video;
    });
  }

  // ------------------------------------------------------- screenshot/recorder ----

  async function startShot(mode) {
    ui.shotStatus.textContent = 'Starting the capture…';
    ui.shotBar.style.width = '2%';
    const format = ui.shotFormat.value;
    const quality = Number(ui.shotQuality.value) || 92;
    const response = await request(MSG.SCREENSHOT_START, { mode, format, quality }, 45_000);
    if (!response.success) {
      ui.shotStatus.textContent = response.error || 'The capture could not start.';
      ui.shotStatus.classList.add('error');
      ui.shotBar.style.width = '0%';
      return;
    }
    ui.shotStatus.classList.remove('error');
    ui.shotStatus.textContent = mode === 'area' || mode === 'element' ? 'Click or drag on the page.' : 'Capturing…';
    hideHost(true);
    pollShot(true);
  }

  function hideHost(hidden) {
    if (!host) return;
    host.style.visibility = hidden ? 'hidden' : '';
  }

  async function pollShot(once) {
    if (shotTimer) clearInterval(shotTimer);
    const tick = async () => {
      const response = await request(MSG.SCREENSHOT_STATUS, {}, 20_000);
      const state = response.state || response.data || {};
      const status = String(state.status || '');
      ui.shotStatus.textContent = state.error || state.message || status || 'Ready.';
      ui.shotStatus.classList.toggle('error', status === 'error');
      ui.shotBar.style.width = `${clamp(state.percent, 0, 100)}%`;
      const busy = ['preparing', 'capturing', 'selecting', 'processing'].includes(status);
      hideHost(busy);
      if (!busy) {
        clearInterval(shotTimer);
        shotTimer = 0;
        if (status === 'done' || status === 'complete' || (state.result && state.result.filename)) {
          ui.shotStatus.textContent = `Saved ${state.result && state.result.filename ? state.result.filename : 'the image'} through Chrome's download manager.`;
        }
      }
      return status;
    };
    await tick();
    if (panelTool === 'shot' && !shotTimer) shotTimer = setInterval(tick, 1300);
  }

  async function pollRec(once) {
    if (recTimer) clearInterval(recTimer);
    const tick = async () => {
      const response = await request(MSG.RECORDER_STATUS, {}, 20_000);
      const state = response.state || {};
      const status = String(state.status || 'idle');
      const elapsed = Number(state.elapsedMs) || 0;
      ui.recStatus.textContent = `${status}${elapsed ? ` · ${formatTime(elapsed / 1000)}` : ''}${state.error ? ` · ${state.error}` : ''}`;
      ui.recStatus.classList.toggle('error', status === 'failed' || Boolean(state.error));
      if (!['recording', 'paused', 'pending'].includes(status)) {
        clearInterval(recTimer);
        recTimer = 0;
      }
    };
    await tick();
    if (panelTool === 'rec') {
      void once;
      recTimer = setInterval(tick, 1500);
    }
  }

  // --------------------------------------------------------------------- links ----

  async function loadLinks() {
    ui.linkList.textContent = '';
    const response = await request(MSG.LINKS_LIST, {}, 20_000);
    const links = Array.isArray(response.recent)
      ? response.recent
      : Array.isArray(response.links)
        ? response.links
        : Array.isArray(response.data && response.data.links)
          ? response.data.links
          : [];
    const categories = Array.isArray(response.categories)
      ? response.categories
      : Array.isArray(response.data && response.data.categories)
        ? response.data.categories
        : [];
    if (categories.length) {
      const current = ui.linkCategory.value;
      ui.linkCategory.textContent = '';
      const any = document.createElement('option');
      any.value = '';
      any.textContent = 'No category';
      ui.linkCategory.append(any);
      for (const category of categories) {
        const option = document.createElement('option');
        option.value = String(category.id || category.name || '');
        option.textContent = String(category.name || category.id || 'Category');
        ui.linkCategory.append(option);
      }
      ui.linkCategory.value = current;
    }
    if (!links.length) {
      ui.linkList.append(el('div', 'empty-note', 'No saved links yet.'));
      return;
    }
    for (const link of links.slice(0, 8)) {
      const row = el('div', 'link-row');
      const top = el('div', 'link-top');
      top.append(el('div', 'link-title', link.title || link.url));
      const actions = el('div', 'link-actions');
      const copy = el('button', 'btn ghost', 'Copy');
      copy.type = 'button';
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(link.url);
          ui.linkStatus.textContent = 'Link copied.';
        } catch (error) {
          ui.linkStatus.textContent = 'Chrome did not allow the clipboard here.';
        }
      });
      const open = document.createElement('a');
      open.className = 'btn ghost';
      open.textContent = 'Open';
      open.href = link.url;
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      actions.append(copy, open);
      top.append(actions);
      row.append(top, el('div', 'link-url', link.url));
      ui.linkList.append(row);
    }
  }

  async function saveLink() {
    const url = ui.linkUrl.value.trim() || location.href;
    const title = ui.linkTitle.value.trim() || document.title;
    ui.linkStatus.textContent = 'Saving…';
    const response = await request(
      MSG.SAVE_LINK,
      {
        url,
        title,
        notes: ui.linkNotes.value.trim(),
        categoryId: ui.linkCategory.value || undefined
      },
      25_000
    );
    if (!response.success) {
      ui.linkStatus.textContent = response.error || 'The link could not be saved.';
      ui.linkStatus.classList.add('error');
      return;
    }
    ui.linkStatus.classList.remove('error');
    const link = response.link || (response.data && response.data.link);
    ui.linkStatus.textContent = response.duplicate || response.updated ? 'That link was already saved. Its notes and title were updated.' : `Saved “${(link && link.title) || title}”.`;
    ui.linkNotes.value = '';
    await loadLinks();
  }

  // ---------------------------------------------------------------- settings ----

  function bindSettings() {
    const view = ui.settingsView;
    view.addEventListener('change', (event) => {
      const node = event.target;
      if (!node || !node.dataset) return;
      const name = node.dataset.cfg;
      if (!name) return;
      if (name === 'size' || name === 'opacity') return;
      if (name === 'enabled') {
        void saveCfg({ enabled: node.checked });
        return;
      }
      if (name === 'hover') {
        void saveCfg({ activation: node.checked ? 'hover' : 'click' });
        return;
      }
      if (name === 'theme') {
        void saveCfg({ theme: node.value });
        return;
      }
      void saveCfg({ [name]: node.checked });
    });

    view.addEventListener('input', (event) => {
      const node = event.target;
      if (!node || !node.dataset) return;
      if (node.dataset.cfg === 'size') {
        ui.sizeValue.textContent = node.value;
        cfg.size = clamp(node.value, 40, 72);
        applyCfg();
        clearTimeout(bindSettings.timer);
        bindSettings.timer = setTimeout(() => void saveCfg({ size: cfg.size }), 300);
      }
      if (node.dataset.cfg === 'opacity') {
        ui.opacityValue.textContent = node.value;
        cfg.opacity = clamp(node.value, 30, 100);
        applyCfg();
        clearTimeout(bindSettings.timer2);
        bindSettings.timer2 = setTimeout(() => void saveCfg({ opacity: cfg.opacity }), 300);
      }
    });
  }

  function bindPrefs() {
    ui.prefsView.addEventListener('change', (event) => {
      const node = event.target;
      if (!node || !node.dataset || !node.dataset.pref) return;
      const key = node.dataset.pref;
      const value = node.type === 'checkbox' ? node.checked : node.value;
      void savePrefs({ [key]: value });
      ui.prefsStatus.textContent = 'Preference saved.';
      ui.prefsStatus.classList.remove('error');
    });
  }

  // --------------------------------------------------------------------- mount ----

  function buildUi() {
    host = document.createElement('div');
    host.id = 'fxy-floating-circle';
    host.setAttribute('data-fxy-extension', '1');
    host.style.cssText = 'all:initial;position:fixed;inset:0;width:0;height:0;z-index:2147483200;';
    (document.body || document.documentElement).append(host);
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = TEMPLATE;
    root.querySelector('style').textContent = CSS;

    const q = (selector) => root.querySelector(selector);
    ui = {
      wrap: q('.wrap'),
      orbWrap: q('.orb-wrap'),
      orb: q('.orb'),
      menu: q('.menu'),
      panel: q('.panel'),
      panelTool: q('.panel-title'),
      panelBody: q('.panel-body'),
      restore: q('.restore'),
      toast: q('.toast'),
      back: q('.back'),
      close: q('.close'),
      views: [...root.querySelectorAll('.view')],
      detectView: q('[data-view="detect"]'),
      mediaList: q('[data-role="media-list"]'),
      count: q('[data-role="count"]'),
      detectStatus: q('[data-role="detect-status"]'),
      rescan: q('[data-role="rescan"]'),
      dlList: q('[data-role="dl-list"]'),
      dlCount: q('[data-role="dl-count"]'),
      dlStatus: q('[data-role="dl-status"]'),
      prefsView: q('[data-view="prefs"]'),
      prefsStatus: q('[data-role="prefs-status"]'),
      linksView: q('[data-view="links"]'),
      linkTitle: q('[data-link="title"]'),
      linkUrl: q('[data-link="url"]'),
      linkCategory: q('[data-link="category"]'),
      linkNotes: q('[data-link="notes"]'),
      linkStatus: q('[data-role="link-status"]'),
      linkList: q('[data-role="link-list"]'),
      musicStatus: q('[data-role="music-status"]'),
      musicArt: q('[data-role="music-art"]'),
      musicTitle: q('[data-role="music-title"]'),
      musicSub: q('[data-role="music-sub"]'),
      musicSeek: q('[data-role="music-seek"]'),
      musicElapsed: q('[data-role="music-elapsed"]'),
      musicDuration: q('[data-role="music-duration"]'),
      musicPlay: q('[data-role="music-play"]'),
      musicPrev: q('[data-role="music-prev"]'),
      musicNext: q('[data-role="music-next"]'),
      musicMute: q('[data-role="music-mute"]'),
      musicVolume: q('[data-role="music-volume"]'),
      musicRate: q('[data-role="music-rate"]'),
      musicRepeat: q('[data-role="music-repeat"]'),
      musicShuffle: q('[data-role="music-shuffle"]'),
      musicCount: q('[data-role="music-count"]'),
      musicList: q('[data-role="music-list"]'),
      musicUrl: q('[data-role="music-url"]'),
      videoView: q('[data-view="video"]'),
      videoStage: q('[data-role="video-stage"]'),
      videoEl: q('[data-role="video"]'),
      videoFrame: q('[data-role="video-frame"]'),
      videoEmpty: q('[data-role="video-empty"]'),
      videoSeek: q('[data-role="video-seek"]'),
      videoElapsed: q('[data-role="video-elapsed"]'),
      videoDuration: q('[data-role="video-duration"]'),
      videoPlay: q('[data-role="video-play"]'),
      videoMute: q('[data-role="video-mute"]'),
      videoVolume: q('[data-role="video-volume"]'),
      videoRate: q('[data-role="video-rate"]'),
      videoStatus: q('[data-role="video-status"]'),
      videoDlContainer: q('[data-role="video-dlp-container"]'),
      musicDlContainer: q('[data-role="music-dlp-container"]'),
      videoUrl: q('[data-role="video-url"]'),
      shotView: q('[data-view="shot"]'),
      shotStatus: q('[data-role="shot-status"]'),
      shotBar: q('[data-role="shot-bar"]'),
      shotFormat: q('[data-role="shot-format"]'),
      shotQuality: q('[data-role="shot-quality"]'),
      recView: q('[data-view="rec"]'),
      recStatus: q('[data-role="rec-status"]'),
      recMode: q('[data-role="rec-mode"]'),
      recQuality: q('[data-role="rec-quality"]'),
      recMic: q('[data-role="rec-mic"]'),
      recSound: q('[data-role="rec-sound"]'),
      settingsView: q('[data-view="settings"]'),
      settings: q('[data-view="settings"]'),
      sizeValue: q('[data-role="size-value"]'),
      opacityValue: q('[data-role="opacity-value"]'),
      toolToggles: q('[data-role="tool-toggles"]'),
      settingsStatus: q('[data-role="settings-status"]')
    };

    ui.close.append(icon('close', 13));
    ui.back.append(icon('back', 13));
    ui.musicPlay.append(icon('play', 15));
    ui.musicPrev.append(icon('prev', 13));
    ui.musicNext.append(icon('next', 13));
    ui.musicRepeat.append(document.createTextNode('↻'));
    ui.musicShuffle.append(document.createTextNode('⤨'));
    ui.videoPip = q('[data-role="video-pip"]');
    ui.videoAudio = q('[data-role="video-audio"]');
    ui.videoFullscreen = q('[data-role="video-fullscreen"]');
    ui.videoDownload = q('[data-role="video-download"]');
    ui.videoLoad = q('[data-role="video-load"]');
    ui.videoSize = q('[data-role="video-size"]');
    ui.videoPlay.append(icon('play', 14));
    ui.videoPip.append(icon('pip', 13), document.createTextNode('Picture-in-Picture'));
  }

  function bindUi() {
    ui.orb.addEventListener('pointerdown', onOrbPointerDown);
    ui.orb.addEventListener('click', (event) => {
      event.stopPropagation();
      if (drag && drag.moved) {
        drag = null;
        return;
      }
      locked = !locked;
      if (locked) {
        setMenuOpen(true);
      } else {
        closePanel();
        setMenuOpen(false);
      }
    });
    ui.orb.addEventListener('mouseenter', () => {
      if (cfg.activation === 'click' || !cfg.enabled) return;
      clearTimeout(closeTimer);
      hoverTimer = setTimeout(() => setMenuOpen(true), 90);
    });
    ui.orbWrap.addEventListener('mouseleave', () => {
      if (cfg.activation === 'click') return;
      clearTimeout(hoverTimer);
      if (locked || panelTool) return;
      if (!cfg.autoHide) return;
      closeTimer = setTimeout(() => setMenuOpen(false), 420);
    });
    ui.menu.addEventListener('mouseenter', () => clearTimeout(closeTimer));
    ui.menu.addEventListener('mouseleave', () => {
      if (cfg.activation === 'click' || locked || panelTool) return;
      if (!cfg.autoHide) return;
      closeTimer = setTimeout(() => setMenuOpen(false), 420);
    });
    ui.restore.addEventListener('click', () => void saveCfg({ enabled: true }));

    ui.close.addEventListener('click', () => {
      closePanel();
      setMenuOpen(false);
      locked = false;
    });
    ui.back.addEventListener('click', () => {
      closePanel();
      setMenuOpen(true);
    });

    for (const chip of ui.detectView.querySelectorAll('[data-filter]')) {
      chip.addEventListener('click', () => {
        filter = chip.dataset.filter;
        for (const other of ui.detectView.querySelectorAll('[data-filter]')) other.classList.toggle('on', other === chip);
        renderDetect();
      });
    }
    ui.rescan.addEventListener('click', () => {
      scanMedia();
      ui.detectStatus.textContent = items.length ? `Rescanned: ${items.length} sources.` : 'No media found on this page.';
    });

    ui.prefsView.addEventListener('submit', (event) => event.preventDefault());
    root.querySelector('[data-role="prefs-save"]').addEventListener('click', async () => {
      const patch = {};
      for (const node of ui.prefsView.querySelectorAll('[data-pref]')) {
        patch[node.dataset.pref] = node.type === 'checkbox' ? node.checked : node.value;
      }
      await savePrefs(patch);
      ui.prefsStatus.textContent = 'Download preferences saved.';
      ui.prefsStatus.classList.remove('error');
    });
    root.querySelector('[data-role="dl-prefs"]').addEventListener('click', () => openPanel('prefs'));
    root.querySelector('[data-role="prefs-to-downloads"]').addEventListener('click', () => openPanel('downloads'));
    root.querySelector('[data-role="dl-refresh"]').addEventListener('click', () => void ensureDownloads().then(() => downloads.refresh()));
    root.querySelector('[data-role="settings-prefs"]').addEventListener('click', () => openPanel('prefs'));
    root.querySelector('[data-role="settings-reset"]').addEventListener('click', async () => {
      await saveCfg({ ...clone(DEFAULT_CFG), x: null, y: null, tools: { ...DEFAULT_CFG.tools } });
      paintSettings();
      ui.settingsStatus.textContent = 'The circle is back to its default place and size.';
    });

    root.querySelector('[data-role="link-save"]').addEventListener('click', () => void saveLink());
    root.querySelector('[data-role="link-page"]').addEventListener('click', () => {
      ui.linkUrl.value = location.href;
      ui.linkTitle.value = document.title;
    });

    for (const button of ui.shotView.querySelectorAll('[data-shot]')) {
      button.addEventListener('click', () => void startShot(button.dataset.shot));
    }
    root.querySelector('[data-role="shot-cancel"]').addEventListener('click', async () => {
      const response = await request(MSG.SCREENSHOT_CANCEL, {}, 20_000);
      ui.shotStatus.textContent = response.success ? 'Capture cancelled.' : response.error || 'No capture is running.';
      hideHost(false);
    });
    root.querySelector('[data-role="shot-download"]').addEventListener('click', async () => {
      const response = await request(MSG.SCREENSHOT_DOWNLOAD, {}, 45_000);
      ui.shotStatus.textContent = response.success ? `Saved ${response.filename || 'the last screenshot'}.` : response.error || 'There is no finished screenshot.';
      ui.shotStatus.classList.toggle('error', !response.success);
    });

    root.querySelector('[data-role="rec-start"]').addEventListener('click', async () => {
      ui.recStatus.textContent = 'Starting…';
      const response = await request(
        MSG.RECORDER_START,
        {
          mode: ui.recMode.value,
          quality: ui.recQuality.value,
          mic: ui.recMic.checked,
          systemAudio: ui.recSound.checked
        },
        60_000
      );
      if (!response.success) {
        ui.recStatus.textContent = response.error || 'The recording could not start.';
        ui.recStatus.classList.add('error');
        return;
      }
      ui.recStatus.classList.remove('error');
      ui.recStatus.textContent = 'Recording. Use the buttons below to pause, resume or stop.';
      pollRec(false);
    });
    root.querySelector('[data-role="rec-pause"]').addEventListener('click', async () => {
      const response = await request(MSG.RECORDER_PAUSE, {}, 20_000);
      if (!response.success) ui.recStatus.textContent = response.error || 'The recording could not pause.';
    });
    root.querySelector('[data-role="rec-resume"]').addEventListener('click', async () => {
      const response = await request(MSG.RECORDER_RESUME, {}, 20_000);
      if (!response.success) ui.recStatus.textContent = response.error || 'The recording could not resume.';
    });
    root.querySelector('[data-role="rec-stop"]').addEventListener('click', async () => {
      ui.recStatus.textContent = 'Stopping and saving…';
      const response = await request(MSG.RECORDER_STOP, {}, 60_000);
      if (!response.success) ui.recStatus.textContent = response.error || 'The recording could not stop.';
      else ui.recStatus.textContent = 'The recording was stopped and handed to Chrome.';
    });

    root.querySelector('[data-role="music-add"]').addEventListener('click', async () => {
      const mod = await ensureMusic();
      if (!mod) return;
      const raw = ui.musicUrl.value.trim();
      if (!raw) {
        ui.musicStatus.textContent = 'Paste an audio link first.';
        return;
      }
      let absolute = raw;
      try {
        absolute = new URL(raw, location.href).href;
      } catch (error) {
        /* classifySource reports the real reason */
      }
      try {
        const detected = mod.model.classifySource(absolute);
        if (!detected.ok) {
          ui.musicStatus.textContent = detected.error;
          return;
        }
        if (detected.kind === 'audio') {
          const track = mod.model.normalizeTrack({
            id: `link-${Date.now().toString(36)}`,
            kind: 'audio',
            source: 'url',
            url: detected.url || absolute,
            title: detected.title || fileTitle(absolute),
            duration: 0
          });
          music.addTracks([track], { play: true });
          ui.musicUrl.value = '';
          ui.musicStatus.textContent = 'Added to the playlist.';
        } else {
          ui.musicStatus.textContent = 'That is a video link. Open the Video Player for it.';
        }
      } catch (error) {
        ui.musicStatus.textContent = (error && error.message) || 'That link could not be added.';
      }
    });
    root.querySelector('[data-role="music-download"]').addEventListener('click', async () => {
      if (!music || !music.state || !music.state.current) {
        ui.musicStatus.textContent = 'Play a track first.';
        return;
      }
      const track = music.state.current;
      if (track.source === 'local') {
        ui.musicStatus.textContent = 'Local files are already on your computer.';
        return;
      }
      const panel = await ensureMusicDlPanel();
      if (!panel) {
        ui.musicStatus.textContent = 'The download panel could not be loaded.';
        return;
      }
      const url = track.url || (track.videoId ? `https://www.youtube.com/watch?v=${track.videoId}` : '');
      if (!url) {
        ui.musicStatus.textContent = 'This track has no source link to download.';
        return;
      }
      ui.musicStatus.textContent = 'Checking the download source with the shared downloader…';
      await panel.open({ url, title: track.title || 'Audio', thumbnail: track.artwork || '' });
      ui.musicStatus.textContent = '';
    });

    ui.videoLoad.addEventListener('click', async () => {
      const raw = ui.videoUrl.value.trim();
      if (!raw) {
        ui.videoStatus.textContent = 'Paste a direct video or YouTube link first.';
        return;
      }
      const player = await ensureVideo();
      if (!player) return;
      await player.load(raw, { autoplay: true });
    });
    for (const button of ui.videoView.querySelectorAll('[data-size]')) {
      button.addEventListener('click', async () => {
        const size = button.dataset.size;
        await savePrefs({ playerSize: size });
        ui.panel.classList.toggle('full', size === 'full');
        positionAll();
      });
    }
    ui.videoPip.addEventListener('click', async () => {
      const player = await ensureVideo();
      if (!player) return;
      try {
        const result = await player.requestPictureInPicture();
        const message = (result && (result.error || result.message)) || '';
        if (result && result.ok && result.active !== false) {
          ui.videoStatus.textContent =
            result.kind === 'document'
              ? 'YouTube is in Chrome Document Picture-in-Picture. Use “Back to player” in that window to return.'
              : 'PIN video is active in Chrome Picture-in-Picture.';
          ui.videoStatus.classList.add('ok');
          ui.videoStatus.classList.remove('error');
        } else if (result && result.ok) {
          ui.videoStatus.textContent = 'Picture-in-Picture closed. The video stays at the same position.';
          ui.videoStatus.classList.remove('error');
        } else {
          ui.videoStatus.textContent = message || 'Chrome did not start Picture-in-Picture.';
          ui.videoStatus.classList.add('error');
        }
      } catch (error) {
        ui.videoStatus.textContent = (error && error.message) || 'Chrome refused Picture-in-Picture.';
      }
    });
    ui.videoAudio.addEventListener('click', async () => {
      const player = await ensureVideo();
      if (!player) return;
      const snapshot = player.snapshot();
      if (!snapshot || !snapshot.kind) {
        ui.videoStatus.textContent = 'Load a video first.';
        return;
      }
      if (document.pictureInPictureElement) await document.exitPictureInPicture().catch(() => {});
      const hidden = ui.videoStage.classList.toggle('audio-only');
      ui.videoAudio.textContent = hidden ? 'Return to video' : 'PIN Audio Only';
      ui.videoStatus.textContent = hidden
        ? 'PIN Audio Only. The picture is hidden and the same player keeps the sound going.'
        : 'Video restored at the same position.';
    });
    ui.videoFullscreen.addEventListener('click', async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await ui.videoStage.requestFullscreen();
      } catch (error) {
        ui.videoStatus.textContent = 'Chrome did not allow fullscreen for this player.';
      }
    });
    ui.videoDownload.addEventListener('click', async () => {
      const player = await ensureVideo();
      if (!player) return;
      const snapshot = player.snapshot();
      if (!snapshot || !snapshot.kind) {
        ui.videoStatus.textContent = 'Load a video first.';
        return;
      }
      const panel = await ensureVideoDlPanel();
      if (!panel) return;
      const thumb = snapshot.videoId ? `https://i.ytimg.com/vi/${snapshot.videoId}/hqdefault.jpg` : '';
      ui.videoStatus.textContent = 'Checking the download source with the shared downloader…';
      await panel.open({ url: snapshot.url, title: snapshot.title || 'Video', thumbnail: thumb });
      ui.videoStatus.textContent = '';
    });

    ui.linkUrl.value = location.href;
    ui.linkTitle.value = document.title;
    bindPrefs();
    bindSettings();

    global.addEventListener('resize', positionAll);
    global.addEventListener('scroll', positionAll, { passive: true });
    document.addEventListener('pointerdown', (event) => {
      if (!locked && !panelTool) return;
      if (event.composedPath && event.composedPath().includes(host)) return;
      if (document.pointerLockElement) return;
      closePanel();
      locked = false;
      setMenuOpen(false);
    }, true);

    if (chromeOk && global.chrome.storage && global.chrome.storage.onChanged) {
      global.chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[CFG_KEY] && changes[CFG_KEY].newValue) {
          cfg = { ...cfg, ...changes[CFG_KEY].newValue, tools: { ...cfg.tools, ...(changes[CFG_KEY].newValue.tools || {}) } };
          applyCfg();
          if (panelTool === 'settings') paintSettings();
        }
        if (changes[PREF_KEY] && changes[PREF_KEY].newValue) {
          prefs = { ...prefs, ...changes[PREF_KEY].newValue };
          if (panelTool === 'prefs') paintPrefs();
        }
      });
    }
  }

  // -------------------------------------------------------------------- dragging ----

  function onOrbPointerDown(event) {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const startX = event.clientX;
    const startY = event.clientY;
    const rect = ui.orbWrap.getBoundingClientRect();
    drag = { offsetX: startX - rect.left, offsetY: startY - rect.top, moved: false, pointerId: event.pointerId };
    try {
      ui.orb.setPointerCapture(event.pointerId);
    } catch (error) {
      /* pointer capture is an optimisation */
    }
    const move = (moveEvent) => {
      if (!drag) return;
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) {
        drag.moved = true;
        setMenuOpen(false);
        if (panelTool) closePanel();
      }
      if (!drag.moved) return;
      const size = clamp(cfg.size, 40, 72);
      const left = clamp(moveEvent.clientX - drag.offsetX, 4, global.innerWidth - size - 4);
      const top = clamp(moveEvent.clientY - drag.offsetY, 4, global.innerHeight - size - 4);
      ui.orbWrap.style.left = `${left}px`;
      ui.orbWrap.style.top = `${top}px`;
      ui.restore.style.left = `${left + size / 2 - 7}px`;
      ui.restore.style.top = `${top + size / 2 - 7}px`;
      drag.left = left;
      drag.top = top;
    };
    const finish = () => {
      global.removeEventListener('pointermove', move);
      global.removeEventListener('pointerup', finish);
      global.removeEventListener('pointercancel', finish);
      if (!drag) return;
      const finished = drag;
      drag = { moved: finished.moved };
      if (finished.moved) {
        if (cfg.rememberPosition) void saveCfg({ x: finished.left, y: finished.top });
        else positionAll();
      }
      setTimeout(() => {
        if (drag && drag.moved === finished.moved) drag = null;
      }, 0);
    };
    global.addEventListener('pointermove', move);
    global.addEventListener('pointerup', finish);
    global.addEventListener('pointercancel', finish);
  }

  // ----------------------------------------------------------------------- boot ----

  async function boot() {
    if (!/^https?:/i.test(location.protocol)) return;
    await readStored();
    if (!cfg.enabled) {
      /* Render only the small restore dot so the switch can be undone. */
    }
    buildUi();
    bindUi();
    applyCfg();
    paintPrefs();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => positionAll(), { once: true });
    }
    positionAll();
    if (!cfg.enabled) hideHost(false);
    scanMedia();
    global.addEventListener('pagehide', () => {
      hideHost(false);
      stopTimers();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void boot(), { once: true });
  } else {
    void boot();
  }
})(typeof window !== 'undefined' ? window : globalThis);
