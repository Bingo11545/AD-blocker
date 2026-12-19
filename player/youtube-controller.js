/**
 * FUTURE XY - real controller for YouTube's embedded player.
 *
 * Manifest V3 forbids loading YouTube's remote iframe_api script into an extension
 * page, so this module speaks the same public postMessage protocol the IFrame Player
 * API uses underneath:
 *
 *   parent -> embed : { event: 'listening', id, channel: 'widget' }
 *                     { event: 'command', func, args }
 *   embed -> parent : onReady / onError / onStateChange / initialDelivery / infoDelivery
 *
 * Two details matter:
 *   · the embed sends nothing back until it receives the 'listening' handshake, and
 *     it can answer late (its own script loads asynchronously), so the handshake is
 *     repeated until the first answer arrives;
 *   · messages arrive as JSON strings from the embed window (or the player frame
 *     nested inside it), and infoDelivery messages are patches that must be merged.
 *
 * The module never invents playback state: `state` only changes when YouTube reports
 * it. It also keeps working after the iframe moves into a Document Picture-in-Picture
 * window (the message listener follows the iframe's document).
 */
import { youtubeEmbedUrl } from './media-model.js';

const YOUTUBE_ORIGIN_RE = /^https:\/\/(www\.)?youtube(-nocookie)?\.com$/;
const LISTEN_MS = 250;
const HANDSHAKE_LIMIT_MS = 25_000;
const READY_TIMEOUT_MS = 15_000;

function emptyState() {
  return {
    ready: false,
    playerState: -1,
    currentTime: 0,
    duration: 0,
    muted: false,
    volume: 100,
    rate: 1,
    buffering: false,
    errorCode: 0,
    videoId: '',
    title: '',
    author: '',
    timedOut: false,
    updatedAt: 0
  };
}

/**
 * @param {HTMLIFrameElement} frame
 * @param {{onReady?:Function, onInfo?:Function, onError?:Function, onState?:Function,
 *          onTimeout?:Function}} options
 */
export function createYouTubeController(frame, options = {}) {
  const onReady = typeof options.onReady === 'function' ? options.onReady : () => {};
  const onInfo = typeof options.onInfo === 'function' ? options.onInfo : () => {};
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const onState = typeof options.onState === 'function' ? options.onState : () => {};
  const onTimeout = typeof options.onTimeout === 'function' ? options.onTimeout : () => {};

  let state = emptyState();
  let active = false;
  let destroyed = false;
  let listenTimer = 0;
  let readyTimer = 0;
  let lastOptions = null;
  let listenedAt = 0;
  let listenWindows = new Set();
  let queue = [];

  function embedHost() {
    const src = String(frame.getAttribute('src') || '');
    return /^https:\/\/www\.youtube\.com\//i.test(src)
      ? 'https://www.youtube.com'
      : 'https://www.youtube-nocookie.com';
  }

  function post(payload, targetOrigin = embedHost()) {
    try {
      if (!frame.contentWindow) return false;
      frame.contentWindow.postMessage(JSON.stringify(payload), targetOrigin);
      return true;
    } catch (error) {
      return false;
    }
  }

  function sendListening() {
    if (!active || state.ready) return;
    listenedAt = Date.now();
    // '*' keeps the handshake safe while the iframe still shows its old document
    // (for example right after it moves into a Document Picture-in-Picture window).
    // The payload carries no user data, and the reply is still checked for the real
    // YouTube origin and the iframe's window.
    post({ event: 'listening', id: 'futurexy', channel: 'widget' }, '*');
  }

  function stopListening() {
    if (listenTimer) clearInterval(listenTimer);
    listenTimer = 0;
  }

  function stopTimers() {
    stopListening();
    if (readyTimer) clearTimeout(readyTimer);
    readyTimer = 0;
  }

  function startHandshake() {
    stopTimers();
    listenedAt = Date.now();
    sendListening();
    listenTimer = setInterval(() => {
      if (!active || state.ready) {
        stopListening();
        return;
      }
      if (Date.now() - listenedAt > HANDSHAKE_LIMIT_MS) {
        stopListening();
        return;
      }
      sendListening();
    }, LISTEN_MS);
    readyTimer = setTimeout(() => {
      if (!active || state.ready || state.errorCode) return;
      state.timedOut = true;
      state.updatedAt = Date.now();
      onTimeout({ ...state });
    }, READY_TIMEOUT_MS);
  }

  function flushQueue() {
    if (!state.ready || !queue.length) return;
    const pending = queue;
    queue = [];
    for (const [func, args] of pending) {
      post({ event: 'command', func, args });
    }
  }

  function mergeInfo(info) {
    if (!info || typeof info !== 'object') return;
    let changed = false;
    const assign = (key, value) => {
      if (value === undefined || value === null) return;
      if (state[key] !== value) {
        state[key] = value;
        changed = true;
      }
    };
    if (typeof info.playerState === 'number') {
      assign('playerState', info.playerState);
      assign('buffering', info.playerState === 3);
    }
    if (typeof info.currentTime === 'number' && Number.isFinite(info.currentTime)) {
      assign('currentTime', info.currentTime);
    }
    if (typeof info.duration === 'number' && Number.isFinite(info.duration) && info.duration > 0) {
      assign('duration', info.duration);
    }
    if (typeof info.muted === 'boolean') assign('muted', info.muted);
    if (typeof info.volume === 'number' && Number.isFinite(info.volume)) {
      assign('volume', Math.min(100, Math.max(0, info.volume)));
    }
    if (typeof info.playbackRate === 'number' && info.playbackRate > 0) {
      assign('rate', info.playbackRate);
    }
    if (info.videoData && typeof info.videoData === 'object') {
      if (typeof info.videoData.title === 'string') assign('title', info.videoData.title);
      if (typeof info.videoData.author === 'string') assign('author', info.videoData.author);
    }
    if (typeof info.errorCode === 'number' && info.errorCode > 0) {
      if (state.errorCode !== info.errorCode) {
        state.errorCode = info.errorCode;
        changed = true;
        stopListening();
        onError({ code: info.errorCode, state: { ...state } });
      }
    }
    state.updatedAt = Date.now();
    if (changed) onInfo({ ...state });
  }

  function isFromFrame(event) {
    const win = frame.contentWindow;
    if (!win || !event.source) return false;
    if (event.source === win) return true;
    try {
      return Boolean(win.frames && win.frames[0] && event.source === win.frames[0]);
    } catch (error) {
      return false;
    }
  }

  function handleMessage(event) {
    if (!active) return;
    if (!YOUTUBE_ORIGIN_RE.test(String(event.origin || ''))) return;
    if (!isFromFrame(event)) return;
    let data = event.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch (error) {
        return;
      }
    }
    if (!data || typeof data !== 'object' || !data.event) return;
    const name = String(data.event);

    if (name === 'onReady') {
      if (!state.ready) {
        state.ready = true;
        state.timedOut = false;
        state.updatedAt = Date.now();
        stopListening();
        if (readyTimer) clearTimeout(readyTimer);
        readyTimer = 0;
        onReady({ ...state });
        flushQueue();
      }
      return;
    }
    if (name === 'initialDelivery' || name === 'infoDelivery') {
      if (data.info && typeof data.info === 'object') {
        mergeInfo(data.info);
      }
      if (!state.ready) {
        // Some embeds send state before onReady; treat real state as ready.
        state.ready = true;
        state.timedOut = false;
        stopListening();
        if (readyTimer) clearTimeout(readyTimer);
        readyTimer = 0;
        onReady({ ...state });
        flushQueue();
      }
      return;
    }
    if (name === 'onStateChange') {
      const value = Number(data.info);
      if (Number.isFinite(value)) {
        mergeInfo({ playerState: value, buffering: value === 3 });
        onState({ playerState: value, state: { ...state } });
      }
      return;
    }
    if (name === 'onError') {
      const code = Number(data.info) || 0;
      if (code && state.errorCode !== code) {
        state.errorCode = code;
        state.updatedAt = Date.now();
        stopListening();
        onError({ code, state: { ...state } });
      }
      return;
    }
    // 'alreadyInitialized', 'apiInfoDelivery' and other widget events carry no
    // reliable playback state for this UI.
  }

  function bindMessageWindow(win) {
    // Never remove an older window: after an iframe moves into a Document
    // Picture-in-Picture window, YouTube's messages still arrive on the opener
    // window (verified in Chrome 158), and again on return.
    if (!win || listenWindows.has(win)) return;
    try {
      listenWindows.add(win);
      win.addEventListener('message', handleMessage);
    } catch (error) {
      /* the window is already gone */
    }
  }

  function onFrameLoad() {
    if (!active || destroyed) return;
    bindMessageWindow(frame.ownerDocument && frame.ownerDocument.defaultView);
    if (!state.ready && !state.errorCode) {
      startHandshake();
    }
  }

  frame.addEventListener('load', onFrameLoad);
  bindMessageWindow(frame.ownerDocument && frame.ownerDocument.defaultView);

  /** Load one video. Only the original watch id is used, never a playback stream. */
  function load(videoId, { autoplay = false, start = 0, origin = '', mute = false } = {}) {
    if (destroyed) return { ok: false, error: 'This player was closed.' };
    const embed = youtubeEmbedUrl(videoId, origin, { autoplay, start, mute });
    if (!embed) return { ok: false, error: 'That YouTube link does not contain a usable video id.' };
    lastOptions = { autoplay, start, origin, mute };
    stopTimers();
    queue = [];
    state = { ...emptyState(), videoId: String(videoId) };
    active = true;
    bindMessageWindow(frame.ownerDocument && frame.ownerDocument.defaultView);
    frame.src = embed;
    // Start the handshake now and again on the iframe load event. The load event is
    // not reliable after an iframe moves to another document (Document PiP), so the
    // repeated handshake must not depend on it.
    startHandshake();
    return { ok: true };
  }

  /** Call after the iframe element moved to another document (Document PiP). */
  function reattach() {
    bindMessageWindow(frame.ownerDocument && frame.ownerDocument.defaultView);
  }

  /** Reload the current video at a position and play state (used after a PiP move). */
  function reload({ autoplay = false, start = 0 } = {}) {
    if (!state.videoId) return { ok: false, error: 'No YouTube video is loaded.' };
    const options = lastOptions || {};
    return load(state.videoId, { ...options, autoplay, start });
  }

  /** Send one IFrame API command. Commands wait in order until the embed is ready. */
  function command(func, args = []) {
    if (!active || destroyed) return false;
    if (!state.ready) {
      queue.push([String(func), Array.isArray(args) ? args : []]);
      if (queue.length > 16) queue.shift();
      return false;
    }
    return post({ event: 'command', func: String(func), args: Array.isArray(args) ? args : [] });
  }

  function play() {
    if (state.playerState === 1) return true;
    return command('playVideo');
  }

  function pause() {
    if (state.playerState === 2) return true;
    return command('pauseVideo');
  }

  function seek(seconds) {
    return command('seekTo', [Math.max(0, Number(seconds) || 0), true]);
  }

  function setMuted(muted) {
    return command(muted ? 'mute' : 'unMute');
  }

  function setVolume(percent) {
    const value = Math.min(100, Math.max(0, Math.round(Number(percent) || 0)));
    return command('setVolume', [value]);
  }

  function setRate(rate) {
    const value = Number(rate) || 1;
    return command('setPlaybackRate', [value]);
  }

  function stop() {
    active = false;
    stopTimers();
    queue = [];
    state = emptyState();
    try {
      frame.removeAttribute('src');
    } catch (error) {
      /* already cleared */
    }
  }

  function destroy() {
    stop();
    destroyed = true;
    try {
      frame.removeEventListener('load', onFrameLoad);
    } catch (error) {
      /* ignore */
    }
    for (const win of listenWindows) {
      try {
        win.removeEventListener('message', handleMessage);
      } catch (error) {
        /* ignore */
      }
    }
    listenWindows = new Set();
  }

  return {
    load,
    reload,
    reattach,
    command,
    play,
    pause,
    seek,
    setMuted,
    setVolume,
    setRate,
    stop,
    destroy,
    get state() {
      return { ...state };
    },
    get active() {
      return active;
    },
    get ready() {
      return state.ready;
    }
  };
}
