/**
 * FUTURE XY Media Player - playback engine (offscreen document).
 *
 * Why here: a Manifest V3 service worker cannot own an audio element, and a popup
 * is destroyed when it closes. Chrome's offscreen document is the supported place
 * for media that must keep playing while the user browses other tabs.
 *
 * This document is shared with the screen recorder (Chrome allows one offscreen
 * document per extension), so the audio element lives in this module only.
 *
 * Rules kept here:
 *   · one session at a time - loading a track always stops the previous one,
 *   · no autoplay - a track is loaded paused and only plays on a command,
 *   · every state change is reported to the worker, which is the only writer of
 *     chrome.storage and the only place the session is coordinated,
 *   · YouTube links are refused with an explanation (they need a visible embed).
 */
import {
  normalizeTrack,
  normalizeQueue,
  nextIndex,
  normalizePlayerState,
  describeMediaError,
  DEFAULT_PLAYER_SETTINGS
} from './media-model.js';

const FXY = globalThis.FXY;
const MSG = FXY.MSG;
const PLAYER = FXY.PLAYER;

const audio = document.createElement('audio');
audio.id = 'fxy-player-audio';
audio.preload = 'auto';
audio.crossOrigin = 'anonymous';
audio.style.display = 'none';
document.body.append(audio);

let state = normalizePlayerState({
  volume: DEFAULT_PLAYER_SETTINGS.volume,
  repeat: DEFAULT_PLAYER_SETTINGS.repeat
});

/** Object URL for the current local file, revoked when it is replaced. */
let objectUrl = '';
let reportTimer = null;
let lastReportAt = 0;
let pendingPlay = false;

// --------------------------------------------------------------- database ----\n
function openDb() {
  return new Promise((resolve, reject) => {
    let request;
    try {
      request = indexedDB.open(PLAYER.DB_NAME, 1);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PLAYER.DB_STORE)) db.createObjectStore(PLAYER.DB_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Local media storage is unavailable.'));
  });
}

async function readLocalBlob(localId) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(PLAYER.DB_STORE, 'readonly');
      const request = tx.objectStore(PLAYER.DB_STORE).get(localId);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------ state ----\n
function snapshot() {
  return {
    ...state,
    current: state.current ? { ...state.current } : null,
    queue: state.queue.map((track) => ({ ...track })),
    position: Number.isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime : state.position,
    duration: Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : state.duration,
    playing: !audio.paused && !audio.ended,
    updatedAt: Date.now()
  };
}

function report(force = true) {
  const payload = snapshot();
  state = { ...state, ...payload };
  const now = Date.now();
  // Position updates are cheap to drop; every other change is sent at once.
  if (!force && now - lastReportAt < 900) return payload;
  lastReportAt = now;
  try {
    chrome.runtime.sendMessage({ type: MSG.PLAYER_STATE, payload }, () => {
      void chrome.runtime.lastError;
    });
  } catch (error) {
    /* worker asleep: the next report carries the whole snapshot */
  }
  return payload;
}

function paintMediaSession() {
  try {
    if (!('mediaSession' in navigator)) return;
    const track = state.current;
    if (!track) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
      return;
    }
    if (typeof MediaMetadata === 'function') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist || 'FUTURE XY Media Player',
        album: track.source === 'local' ? 'Local file' : 'FUTURE XY',
        artwork: track.artwork ? [{ src: track.artwork, sizes: '512x512', type: 'image/jpeg' }] : []
      });
    }
    navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
  } catch (error) {
    /* media session is an enhancement, never a requirement */
  }
}

function paintPositionState() {
  try {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: audio.playbackRate || 1,
      position: Math.min(audio.currentTime || 0, audio.duration)
    });
  } catch (error) {
    /* older Chrome */
  }
}

// --------------------------------------------------------------- playback ----\n
function releaseCurrent() {
  try {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  } catch (error) {
    /* already released */
  }
  if (objectUrl) {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch (error) {
      /* already revoked */
    }
    objectUrl = '';
  }
}

async function loadTrack(track, { autoplay = false, startAt = 0 } = {}) {
  releaseCurrent();
  pendingPlay = false;
  // `startAt` is the saved position the UI asked for. The loadedmetadata handler
  // seeks to state.position once the duration is known.
  const resumeAt = Math.max(0, Number(startAt) || 0);
  state = {
    ...state,
    current: track,
    position: resumeAt,
    duration: track.duration || 0,
    buffering: false,
    error: '',
    note: '',
    conflict: false
  };

  if (track.kind === 'youtube') {
    state = {
      ...state,
      error:
        'YouTube videos play in the FUTURE XY video player window, not in the background audio engine. Open the Video tab.'
    };
    report();
    return { ok: false, error: state.error };
  }

  let src = track.url;
  if (track.source === 'local') {
    try {
      const blob = await readLocalBlob(track.localId);
      if (!blob) {
        state = {
          ...state,
          error: 'This local file is no longer stored by the extension. Add it again.'
        };
        report();
        return { ok: false, error: state.error };
      }
      objectUrl = URL.createObjectURL(blob);
      src = objectUrl;
    } catch (error) {
      state = { ...state, error: (error && error.message) || 'The local file could not be opened.' };
      report();
      return { ok: false, error: state.error };
    }
  }

  audio.src = src;
  audio.volume = state.volume;
  audio.muted = state.muted;
  audio.playbackRate = state.rate;
  audio.load();
  state = { ...state, buffering: true };
  report();

  if (autoplay) return play();
  paintMediaSession();
  return { ok: true, state: snapshot() };
}

async function play() {
  if (!state.current) return { ok: false, error: 'Choose a track first.' };
  if (state.current.kind === 'youtube') {
    return { ok: false, error: 'YouTube videos play in the video player window.' };
  }
  pendingPlay = true;
  try {
    await audio.play();
    pendingPlay = false;
    state = { ...state, error: '', note: '' };
    report();
    paintMediaSession();
    return { ok: true, state: snapshot() };
  } catch (error) {
    pendingPlay = false;
    const message =
      error && error.name === 'NotAllowedError'
        ? 'Chrome blocked automatic playback. Press play again.'
        : (error && error.message) || 'Playback could not start.';
    state = { ...state, error: message };
    report();
    return { ok: false, error: message };
  }
}

function pause() {
  audio.pause();
  report();
  paintMediaSession();
  return { ok: true, state: snapshot() };
}

async function toggle() {
  if (audio.paused) return play();
  return pause();
}

function seek(position) {
  const value = Number(position);
  if (!Number.isFinite(value)) return { ok: false, error: 'That position is not valid.' };
  const limit = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : value;
  audio.currentTime = Math.min(Math.max(0, value), Math.max(0, limit));
  state = { ...state, position: audio.currentTime };
  report();
  paintPositionState();
  return { ok: true, state: snapshot() };
}

function setVolume(volume) {
  const value = Math.min(1, Math.max(0, Number(volume) || 0));
  audio.volume = value;
  audio.muted = false;
  state = { ...state, volume: value, muted: false };
  report();
  return { ok: true, state: snapshot() };
}

function setMuted(muted) {
  audio.muted = Boolean(muted);
  state = { ...state, muted: audio.muted };
  report();
  return { ok: true, state: snapshot() };
}

function setRate(rate) {
  const value = PLAYER.RATES.includes(Number(rate)) ? Number(rate) : 1;
  audio.playbackRate = value;
  state = { ...state, rate: value };
  report();
  paintPositionState();
  return { ok: true, state: snapshot() };
}

function setRepeat(repeat) {
  const value = PLAYER.REPEAT.includes(repeat) ? repeat : 'off';
  state = { ...state, repeat: value };
  report();
  return { ok: true, state: snapshot() };
}

function setShuffle(shuffle) {
  state = { ...state, shuffle: Boolean(shuffle) };
  report();
  return { ok: true, state: snapshot() };
}

async function step(direction) {
  const queue = state.queue;
  if (!queue.length) return { ok: false, error: 'The playlist is empty.' };
  const index = nextIndex(queue, state.index, {
    shuffle: state.shuffle && direction > 0,
    repeat: direction > 0 ? state.repeat : 'all',
    step: direction
  });
  if (index < 0 || index === state.index) {
    if (direction > 0) {
      pause();
      state = { ...state, position: 0 };
      return { ok: true, state: snapshot(), ended: true };
    }
    return { ok: false, error: 'There is no previous track.' };
  }
  state = { ...state, index };
  const result = await loadTrack(queue[index], { autoplay: !audio.paused });
  return result.ok ? { ok: true, state: snapshot() } : result;
}

async function selectIndex(index, autoplay = true, startAt = 0) {
  const queue = state.queue;
  const position = Number(index);
  if (!Number.isInteger(position) || position < 0 || position >= queue.length) {
    return { ok: false, error: 'That track is not in the playlist.' };
  }
  state = { ...state, index: position };
  const result = await loadTrack(queue[position], { autoplay, startAt });
  return result.ok ? { ok: true, state: snapshot() } : result;
}

/** Replace the whole queue. Keeps the current track when it is still in the list. */
async function setQueue(payload = {}) {
  const queue = normalizeQueue(payload.queue);
  const currentId = payload.keepCurrent && state.current ? state.current.id : '';
  let index = Number.isInteger(payload.index) ? payload.index : 0;
  if (currentId) {
    const found = queue.findIndex((track) => track.id === currentId);
    if (found >= 0) index = found;
  }
  index = Math.min(Math.max(0, index), Math.max(0, queue.length - 1));

  if (!queue.length) {
    releaseCurrent();
    state = normalizePlayerState({
      ...state,
      queue: [],
      index: -1,
      current: null
    });
    report();
    paintMediaSession();
    return { ok: true, state: snapshot() };
  }

  const sameCurrent = state.current && queue[index] && state.current.id === queue[index].id;
  state = { ...state, queue, index };
  if (sameCurrent) {
    report();
    return { ok: true, state: snapshot() };
  }
  const autoplay = payload.autoplay === true && !audio.paused;
  const result = await loadTrack(queue[index], { autoplay });
  return result.ok ? { ok: true, state: snapshot() } : result;
}

function stop() {
  releaseCurrent();
  state = {
    ...state,
    index: state.queue.length ? state.index : -1,
    position: 0,
    playing: false,
    buffering: false,
    duration: 0
  };
  report();
  paintMediaSession();
  return { ok: true, state: snapshot() };
}

function restore(payload = {}) {
  // Applied by the worker after a browser restart. No autoplay: only the stored
  // position, volume and selection come back.
  const queue = normalizeQueue(payload.queue);
  const index = Number.isInteger(payload.index) && payload.index < queue.length ? payload.index : queue.length ? 0 : -1;
  const wantedPosition = Math.max(0, Number(payload.position) || 0);
  state = normalizePlayerState({
    ...state,
    queue,
    index,
    position: wantedPosition,
    volume: payload.volume,
    muted: payload.muted,
    rate: payload.rate,
    repeat: payload.repeat,
    shuffle: payload.shuffle
  });
  audio.volume = state.volume;
  audio.muted = state.muted;
  audio.playbackRate = state.rate;
  if (index >= 0) {
    // loadTrack resets the position, so the saved position is applied once the
    // decoder knows the real duration (or immediately when metadata is ready).
    loadTrack(queue[index], { autoplay: false }).finally(() => {
      if (wantedPosition <= 0) {
        report();
        return;
      }
      const applySeek = () => {
        try {
          const limit = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration - 0.5 : wantedPosition;
          audio.currentTime = Math.max(0, Math.min(wantedPosition, limit));
        } catch (error) {
          /* ignore an unseekable source */
        }
        state = { ...state, position: audio.currentTime || wantedPosition };
        report();
      };
      if (audio.readyState >= 1) applySeek();
      else audio.addEventListener('loadedmetadata', applySeek, { once: true });
    });
  } else {
    report();
  }
  return { ok: true, state: snapshot() };
}

// ---------------------------------------------------------------- events ----\n
audio.addEventListener('loadedmetadata', () => {
  state = {
    ...state,
    duration: Number.isFinite(audio.duration) ? audio.duration : state.duration,
    buffering: false
  };
  if (state.position > 0 && Math.abs(audio.currentTime - state.position) > 1.5) {
    try {
      audio.currentTime = Math.min(state.position, Math.max(0, audio.duration - 0.5));
    } catch (error) {
      /* ignore */
    }
  }
  report();
  paintPositionState();
});

audio.addEventListener('play', () => {
  state = { ...state, error: '' };
  report();
  paintMediaSession();
});
audio.addEventListener('pause', () => {
  // `pause` also fires during a track switch; the load path reports the truth.
  if (!pendingPlay) report();
  paintMediaSession();
});
audio.addEventListener('waiting', () => {
  state = { ...state, buffering: true };
  report();
});
audio.addEventListener('playing', () => {
  state = { ...state, buffering: false, playing: true };
  report();
  paintMediaSession();
});
audio.addEventListener('timeupdate', () => {
  if (audio.paused) return;
  report(false);
  paintPositionState();
});
audio.addEventListener('ended', async () => {
  const next = nextIndex(state.queue, state.index, {
    shuffle: state.shuffle,
    repeat: state.repeat
  });
  if (next < 0) {
    state = { ...state, playing: false, position: 0 };
    audio.currentTime = 0;
    report();
    paintMediaSession();
    return;
  }
  state = { ...state, index: next };
  const result = await loadTrack(state.queue[next], { autoplay: true });
  if (!result.ok) report();
});
audio.addEventListener('error', () => {
  const error = describeMediaError(audio.error && audio.error.code, audio.src);
  state = { ...state, error, buffering: false, playing: false };
  report();
});

// Media keys and OS controls act on this document, so they must control this element.
try {
  if ('mediaSession' in navigator) {
    const handlers = {
      play: () => play(),
      pause: () => pause(),
      stop: () => stop(),
      previoustrack: () => step(-1),
      nexttrack: () => step(1),
      seekbackward: (details) => seek(audio.currentTime - (details.seekOffset || 10)),
      seekforward: (details) => seek(audio.currentTime + (details.seekOffset || 10)),
      seekto: (details) => seek(details.seekTime || 0)
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch (error) {
        /* this Chrome build does not support that action */
      }
    }
  }
} catch (error) {
  /* media session unavailable */
}

// --------------------------------------------------------------- commands ----\n
async function runCommand(action, payload = {}) {
  switch (action) {
    case 'load':
      return selectIndex(payload.index, payload.autoplay !== false, payload.startAt);
    case 'play':
      return play();
    case 'pause':
      return pause();
    case 'toggle':
      return toggle();
    case 'next':
      return step(1);
    case 'prev':
      return step(-1);
    case 'seek':
      return seek(payload.position);
    case 'volume':
      return setVolume(payload.volume);
    case 'mute':
      return setMuted(payload.muted === undefined ? !audio.muted : payload.muted);
    case 'rate':
      return setRate(payload.rate);
    case 'repeat':
      return setRepeat(payload.repeat);
    case 'shuffle':
      return setShuffle(payload.shuffle);
    case 'queue':
      return setQueue(payload);
    case 'stop':
      return stop();
    case 'restore':
      return restore(payload);
    case 'state':
      return { ok: true, state: snapshot() };
    default:
      return { ok: false, error: 'Unknown player command.' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;
  if (message.type !== MSG.PLAYER_CMD) return false;
  const payload = message.payload || {};
  Promise.resolve()
    .then(() => runCommand(String(payload.action || ''), payload))
    .then((result) => {
      try {
        sendResponse(result);
      } catch (error) {
        /* asking page closed */
      }
    })
    .catch((error) => {
      try {
        sendResponse({ ok: false, error: (error && error.message) || 'The player command failed.' });
      } catch (inner) {
        /* asking page closed */
      }
    });
  return true;
});

// Tell the worker this engine is ready, so a page never talks to a silent document.
report();
