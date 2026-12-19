/**
 * Shared video surface for the player page, the popup player and the floating
 * control center.
 *
 * Two real playback paths:
 *   · direct MP4/WebM/M4V files in an HTMLVideoElement,
 *   · YouTube links in YouTube's official embed, controlled through the same
 *     postMessage protocol the IFrame Player API uses (the remote API script is not
 *     bundled, because Manifest V3 forbids remote code in extension pages).
 *
 * Controls always show the state the media reports: HTMLMediaElement events for
 * direct files, onReady / onInfo / onError from YouTube's embed for YouTube. A click
 * never paints a "playing" or "muted" state before the media confirms it.
 *
 * Picture-in-Picture:
 *   · direct files use the real HTML video Picture-in-Picture window;
 *   · YouTube embeds use Chrome's Document Picture-in-Picture window, which hosts
 *     the actual YouTube iframe (a cross-origin parent cannot call PiP on YouTube's
 *     inner <video>, and the embed has no public PiP API). The iframe is reloaded at
 *     the same position when it moves in or out of that window.
 *
 * Everything else is refused with a clear reason. No source is faked, and a YouTube
 * error (including 153) is shown with its real code.
 */
import { sendRequest } from './messaging.js';
import {
  classifySource,
  formatTime,
  describeMediaError,
  youtubeErrorText,
  normalizeTrack
} from '../player/media-model.js';
import { createYouTubeController } from '../player/youtube-controller.js';
import { getPosition, savePosition, clearPosition, videoPositionKey } from './positions.js';

const FXY = globalThis.FXY;
const PLAYER = FXY.PLAYER;
const MSG = FXY.MSG;
const VIDEO_STATE_KEY = 'playerVideoState';
const VIDEO_LIBRARY_KEY = 'playerVideoLibrary';
const MASTER = 'fxy-video-master'; // storage key written while a video plays

function storageLocalGet(key) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(key, (stored) => resolve(stored || {}));
    } catch (error) {
      resolve({});
    }
  });
}

function storageLocalSet(values) {
  try {
    chrome.storage.local.set(values);
  } catch (error) {
    /* position memory is a convenience */
  }
}

function storageLocalRemove(key) {
  try {
    chrome.storage.local.remove(key);
  } catch (error) {
    /* ignore */
  }
}

function openDb() {
  return new Promise((resolve, reject) => {
    let request;
    try {
      request = indexedDB.open(PLAYER.DB_NAME, 1);
    } catch (error) {
      reject(new Error('This browser profile cannot store local media.'));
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

export function youtubeOrigin() {
  try {
    return chrome.runtime.getURL('').replace(/\/$/, '');
  } catch (error) {
    return '';
  }
}

function docPipAvailable() {
  return typeof documentPictureInPicture !== 'undefined' && Boolean(documentPictureInPicture.requestWindow);
}

/**
 * @param {object} ui stage, video, frame, empty, seek, elapsed, duration, play,
 *   mute, volume, rate, status
 * @param {{onToast?:Function, onBeforePlay?:Function, onChange?:Function,
 *          onError?:Function, onKindMismatch?:Function, onYouTube?:Function,
 *          onPipChange?:Function, resumeAllowed?:Function}} options
 */
export function createVideoPlayer(ui, options = {}) {
  const onBeforePlay = typeof options.onBeforePlay === 'function' ? options.onBeforePlay : () => {};
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const onKindMismatch = typeof options.onKindMismatch === 'function' ? options.onKindMismatch : () => {};
  const onYouTube = typeof options.onYouTube === 'function' ? options.onYouTube : () => {};
  const onPipChange = typeof options.onPipChange === 'function' ? options.onPipChange : () => {};
  // The caller decides whether automatic restore is allowed (user preference).
  const resumeAllowed = typeof options.resumeAllowed === 'function' ? options.resumeAllowed : () => true;

  let mode = ''; // '' | 'direct' | 'youtube'
  let current = null;
  let objectUrl = '';
  let dragging = false;
  let volumeDragging = false;
  let saveTimer = null;
  let lastSaveAt = 0;
  let stateTimer = null;
  let ytTimer = null;
  let ytHeard = false;
  let busy = false;
  let pip = { window: null, placeholder: null, cleanup: null };
  let pipAudio = { window: null, restore: null };

  const yt = createYouTubeController(ui.frame, {
    onReady: (state) => {
      ytHeard = true;
      if (ytTimer) clearTimeout(ytTimer);
      ytTimer = null;
      // The PIN window hands over its volume and speed with the URL. Apply them
      // once, after the embed is ready to take commands.
      if (current && current.kind === 'youtube') {
        if (current.pendingVolume !== null && current.pendingVolume !== undefined) {
          yt.setVolume(current.pendingVolume);
          current.pendingVolume = null;
        }
        if (current.pendingRate) {
          yt.setRate(current.pendingRate);
          current.pendingRate = null;
        }
        if (current.pendingMuted !== null && current.pendingMuted !== undefined) {
          yt.setMuted(Boolean(current.pendingMuted));
          current.pendingMuted = null;
        }
        // After a move into or out of Document Picture-in-Picture the autoplay URL
        // parameter alone may not start playback (the new document has no gesture).
        // Send the real playVideo command once the embed is ready and retry briefly
        // until the embed reports playerState 1.
        if (current.autoPlayPending) {
          current.lastAutoPlayAt = Date.now();
          yt.play();
        }
      }
      applyYouTubeState(state);
      onYouTube({ event: 'ready', state });
    },
    onInfo: (state) => {
      ytHeard = true;
      applyYouTubeState(state);
      onYouTube({ event: 'info', state });
    },
    onState: ({ playerState, state }) => {
      applyYouTubeState(state);
      if (playerState === 1 && current) {
        saveVideoState({ position: state.currentTime, duration: state.duration, playing: true });
      }
      onYouTube({ event: 'state', state });
    },
    onError: ({ code, state }) => {
      if (ytTimer) clearTimeout(ytTimer);
      ytTimer = null;
      const message = youtubeErrorText(code);
      setStatus(message, 'error');
      updateYouTubeUi(state);
      onError({ code, message });
      onYouTube({ event: 'error', code, message, state });
    },
    onTimeout: (state) => {
      if (mode !== 'youtube') return;
      const message =
        'The YouTube embed did not report readiness. Check your connection, or open the video on YouTube.';
      setStatus(message, 'error');
      onYouTube({ event: 'timeout', state });
    }
  });

  function setStatus(text, kind = '') {
    if (!ui.status) return;
    ui.status.textContent = text;
    ui.status.classList.toggle('error', kind === 'error');
    ui.status.classList.toggle('ok', kind === 'ok');
  }

  function setSurface(next) {
    mode = next;
    if (ui.stage) {
      ui.stage.classList.toggle('has-video', Boolean(next));
      ui.stage.classList.toggle('loaded', Boolean(next));
    }
    if (ui.video) ui.video.classList.toggle('hidden', next !== 'direct');
    if (ui.frame) ui.frame.classList.toggle('hidden', next !== 'youtube');
    if (ui.empty) ui.empty.classList.toggle('hidden', Boolean(next));
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('video-active', next === 'direct' || next === 'youtube');
    }
    onChange(snapshot());
  }

  function clearDirect() {
    if (!ui.video) return;
    try {
      ui.video.pause();
      ui.video.removeAttribute('src');
      ui.video.load();
    } catch (error) {
      /* already cleared */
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

  function stopYouTube() {
    if (ytTimer) clearTimeout(ytTimer);
    ytTimer = null;
    yt.stop();
  }

  function closeDocumentPip({ restore = true } = {}) {
    const win = pip.window;
    if (!win) return;
    const { placeholder, cleanup } = pip;
    const frame = ui.frame;
    const videoId = current && current.kind === 'youtube' ? current.videoId : '';
    const position = Number(yt.state.currentTime) || 0;
    const wasPlaying = yt.state.playerState === 1 || yt.state.playerState === 3;
    const duration = Number(yt.state.duration) || 0;
    const originalMuted = youtubeMuted(yt.state);
    const originalVolume = Math.min(100, Math.max(0, Math.round(Number(yt.state.volume) || 100)));
    const originalRate = Number(yt.state.rate) || 1;
    const needMuteForAutoplay = wasPlaying && !originalMuted;
    try {
      if (typeof cleanup === 'function') cleanup();
    } catch (error) {
      /* already detached */
    }
    if (frame && placeholder && placeholder.parentNode) {
      // cleanup() detached the frame from the PiP stage, so always insert it back
      // into the player before the placeholder is removed.
      try {
        placeholder.parentNode.insertBefore(frame, placeholder);
      } catch (error) {
        /* the placeholder is gone; the iframe stays in the PiP window that closes */
      }
      placeholder.remove();
    }
    pip = { window: null, placeholder: null, cleanup: null };
    try {
      win.close();
    } catch (error) {
      /* already closed */
    }
    if (frame) {
      frame.style.removeProperty('width');
      frame.style.removeProperty('height');
      frame.classList.toggle('hidden', mode !== 'youtube');
    }
    if (ui.stage) {
      ui.stage.classList.remove('pip-video', 'pip-placeholder');
    }
    if (!restore || !videoId) return;
    // load() re-binds the message listener to the iframe's current document and
    // starts a fresh handshake when the new page fires its load event.
    if (current) {
      current.autoPlayPending = false;
      current.mutedByPolicy = needMuteForAutoplay;
      current.pendingVolume = originalVolume;
      current.pendingRate = originalRate !== 1 ? originalRate : null;
    }
    // Chrome's autoplay rule for a fresh document needs a muted stream to start
    // playing without a click. Unmuting needs one real click on Unmute.
    yt.load(videoId, {
      autoplay: wasPlaying,
      mute: wasPlaying ? true : originalMuted,
      start: Math.floor(position),
      origin: youtubeOrigin()
    });
    setStatus(
      needMuteForAutoplay
        ? 'Picture-in-Picture closed. The video is restored at the same position and muted; press Unmute to hear the sound.'
        : 'Picture-in-Picture closed. Video restored to the player at the same position.',
      'ok'
    );
    onPipChange({ active: false, kind: 'document' });
    applyYouTubeState({ ...yt.state, currentTime: position, duration });
  }

  function closeAudioPip({ restore = true } = {}) {
    const win = pipAudio.window;
    if (!win) return;
    const restoreHandler = pipAudio.restore;
    pipAudio = { window: null, restore: null };
    try {
      win.close();
    } catch (error) {
      /* already closed */
    }
    if (restore && typeof restoreHandler === 'function') {
      try {
        restoreHandler();
      } catch (error) {
        /* ignore */
      }
    }
    onPipChange({ active: false, kind: 'audio' });
  }

  function closeAllPip() {
    if (pip.window) closeDocumentPip({ restore: false });
    if (pipAudio.window) closeAudioPip({ restore: false });
    if (typeof document !== 'undefined' && document.pictureInPictureElement) {
      void document.exitPictureInPicture().catch(() => {});
    }
  }

  function currentDuration() {
    if (mode === 'direct' && ui.video) return Number(ui.video.duration) || 0;
    if (mode === 'youtube') return Number(yt.state.duration) || Number(current && current.duration) || 0;
    return Number(ui.seek && ui.seek.max) || 0;
  }

  function playbackSettings() {
    if (mode === 'direct' && ui.video) {
      return {
        volume: Math.round((Number(ui.video.volume) || 0) * 100),
        rate: Number(ui.video.playbackRate) || 1,
        muted: Boolean(ui.video.muted)
      };
    }
    if (mode === 'youtube') {
      return {
        volume: Number.isFinite(Number(yt.state.volume)) ? Math.round(Number(yt.state.volume)) : 100,
        rate: Number(yt.state.rate) || 1,
        muted: youtubeMuted(yt.state)
      };
    }
    return { volume: 100, rate: 1, muted: false };
  }

  function persistPlaybackState() {
    if (!current) return;
    const extra = {};
    if (mode === 'direct' && ui.video) {
      extra.position = Number(ui.video.currentTime) || 0;
      extra.playing = !ui.video.paused && !ui.video.ended;
    } else if (mode === 'youtube') {
      extra.position = Number(yt.state.currentTime) || 0;
      extra.playing = yt.state.playerState === 1;
    }
    saveVideoState(extra);
  }

  function saveVideoState(extra = {}) {
    if (!current) return;
    const stateToSave = {
      kind: current.localId ? 'local' : current.kind,
      url: current.url || '',
      videoId: current.videoId || '',
      localId: current.localId || '',
      title: current.title || '',
      position: extra.position !== undefined ? Number(extra.position) || 0 : Number(current.position) || 0,
      playing: extra.playing === true,
      ...playbackSettings(),
      updatedAt: Date.now()
    };
    current.position = stateToSave.position;
    current.playing = stateToSave.playing;
    lastSaveAt = Date.now();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      storageLocalSet({
        [VIDEO_STATE_KEY]: stateToSave,
        [MASTER]: {
          playing: stateToSave.playing,
          kind: stateToSave.kind,
          title: stateToSave.title
        }
      });
      const key = videoPositionKey(stateToSave);
      if (key) void savePosition('videos', key, stateToSave.position, extra.duration || currentDuration());
    }, 700);
  }

  async function savedForCurrent() {
    if (!current || !resumeAllowed()) return 0;
    return getPosition('videos', videoPositionKey(current));
  }

  // --------------------------------------------------------------- direct UI ----

  function directMuted() {
    if (!ui.video) return false;
    return Boolean(ui.video.muted) || Number(ui.video.volume) === 0;
  }

  function updateLabels() {
    if (mode !== 'direct' || !ui.video) return;
    const duration = Number(ui.video.duration) || 0;
    const position = Number(ui.video.currentTime) || 0;
    if (ui.seek && !dragging) {
      ui.seek.max = String(Math.max(1, Math.round(duration)));
      ui.seek.value = String(Math.min(Math.round(position), Math.max(1, Math.round(duration))));
      ui.seek.disabled = !duration;
    }
    if (ui.elapsed) ui.elapsed.textContent = formatTime(position);
    if (ui.duration) ui.duration.textContent = duration ? formatTime(duration) : '--:--';
    if (ui.play) {
      const playing = !ui.video.paused && !ui.video.ended;
      ui.play.disabled = false;
      ui.play.classList.toggle('playing', playing);
      ui.play.dataset.playing = playing ? 'true' : 'false';
      ui.play.setAttribute('aria-label', playing ? 'Pause video' : 'Play video');
      ui.play.title = playing ? 'Pause' : 'Play';
    }
    if (ui.mute) {
      const muted = directMuted();
      ui.mute.disabled = false;
      ui.mute.dataset.muted = muted ? 'true' : 'false';
      ui.mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
      ui.mute.setAttribute('aria-label', muted ? 'Unmute video' : 'Mute video');
      ui.mute.title = muted ? 'Unmute' : 'Mute';
    }
    if (ui.volume && !volumeDragging && document.activeElement !== ui.volume) {
      ui.volume.value = String(Math.round((Number(ui.video.volume) || 0) * 100));
    }
    if (ui.rate && document.activeElement !== ui.rate) {
      const rate = Number(ui.video.playbackRate) || 1;
      if ([...ui.rate.options].some((option) => Number(option.value) === rate)) ui.rate.value = String(rate);
    }
    if (current) {
      current.position = position;
      current.duration = duration;
      current.playing = !ui.video.paused && !ui.video.ended;
      if (Date.now() - lastSaveAt > 2500) {
        saveVideoState({ position, duration, playing: !ui.video.paused });
      }
    }
    onChange(snapshot());
  }

  // -------------------------------------------------------------- YouTube UI ----

  function youtubeMuted(state) {
    return Boolean(state && (state.muted || Number(state.volume) === 0));
  }

  function youtubeStatusText(state) {
    if (!state) return '';
    if (state.errorCode) return youtubeErrorText(state.errorCode);
    if (state.playerState === 1) return 'YouTube is playing.';
    if (state.playerState === 3) return 'YouTube is buffering…';
    if (state.playerState === 2) return 'YouTube is paused.';
    if (state.playerState === 0) return 'The YouTube video finished.';
    if (state.playerState === 5) return 'YouTube is ready. Press play.';
    return state.ready ? 'YouTube is ready.' : 'Waiting for YouTube to start…';
  }

  function paintAudioPip() {
    if (!pipAudio.window || !pipAudio.window.document) return;
    const doc = pipAudio.window.document;
    const state = mode === 'youtube' ? yt.state : null;
    const playing =
      mode === 'youtube' ? state.playerState === 1 : Boolean(ui.video && !ui.video.paused && !ui.video.ended);
    const muted = mode === 'youtube' ? youtubeMuted(state) : directMuted();
    const playBtn = doc.getElementById('fxy-audio-play');
    const muteBtn = doc.getElementById('fxy-audio-mute');
    const label = doc.getElementById('fxy-audio-title');
    if (playBtn) playBtn.textContent = playing ? 'Pause' : 'Play';
    if (muteBtn) muteBtn.textContent = muted ? 'Unmute' : 'Mute';
    if (label) label.textContent = (current && current.title) || 'FUTURE XY audio';
  }

  function paintPipControls(state) {
    if (!pip.window || !pip.window.document) return;
    const doc = pip.window.document;
    const playBtn = doc.getElementById('fxy-pip-play');
    const muteBtn = doc.getElementById('fxy-pip-mute');
    const status = doc.getElementById('fxy-pip-status');
    if (playBtn) playBtn.textContent = state && state.playerState === 1 ? 'Pause' : 'Play';
    if (muteBtn) muteBtn.textContent = youtubeMuted(state) ? 'Unmute' : 'Mute';
    if (status) {
      const forcedMute = Boolean(current && current.mutedByPolicy && state && youtubeMuted(state));
      status.textContent = forcedMute
        ? state.playerState === 1
          ? 'Playing muted — press Unmute for sound.'
          : 'Press Unmute for sound.'
        : state
          ? youtubeStatusText(state)
          : '';
    }
    paintAudioPip();
  }

  function updateYouTubeUi(state) {
    paintPipControls(state);
    if (mode !== 'youtube') return;
    const duration = Number(state.duration) || 0;
    const position = Number(state.currentTime) || 0;
    const ready = Boolean(state.ready);
    if (ui.seek) {
      if (!dragging) {
        ui.seek.max = String(Math.max(1, Math.round(duration)));
        ui.seek.value = String(Math.min(Math.round(position), Math.max(1, Math.round(duration))));
      }
      ui.seek.disabled = !duration || !ready;
    }
    if (ui.elapsed) ui.elapsed.textContent = formatTime(position);
    if (ui.duration) ui.duration.textContent = duration ? formatTime(duration) : '--:--';
    if (ui.play) {
      const playing = state.playerState === 1;
      ui.play.classList.toggle('playing', playing);
      ui.play.dataset.playing = playing ? 'true' : 'false';
      ui.play.setAttribute('aria-label', playing ? 'Pause video' : 'Play video');
      ui.play.title = playing ? 'Pause' : 'Play';
      ui.play.disabled = !ready;
    }
    if (ui.mute) {
      const muted = youtubeMuted(state);
      ui.mute.dataset.muted = muted ? 'true' : 'false';
      ui.mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
      ui.mute.setAttribute('aria-label', muted ? 'Unmute video' : 'Mute video');
      ui.mute.title = muted ? 'Unmute' : 'Mute';
      ui.mute.disabled = !ready;
    }
    if (ui.volume && !volumeDragging && document.activeElement !== ui.volume) {
      ui.volume.value = String(Math.round(Number(state.volume) || 0));
    }
    if (ui.rate && document.activeElement !== ui.rate) {
      const rate = Number(state.rate) || 1;
      if ([...ui.rate.options].some((option) => Number(option.value) === rate)) ui.rate.value = String(rate);
    }
    if (current) {
      current.position = position;
      current.duration = duration;
      current.playing = state.playerState === 1;
    }
    onChange(snapshot());
  }

  function applyYouTubeState(state) {
    if (!state || mode !== 'youtube') return;
    if (current && current.mutedByPolicy && state.ready && !state.muted && Number(state.volume) > 0) {
      current.mutedByPolicy = false;
    }
    updateYouTubeUi(state);
    if (state.errorCode) {
      if (current) current.autoPlayPending = false;
      setStatus(youtubeErrorText(state.errorCode), 'error');
      return;
    }
    if (current && current.autoPlayPending && state.ready) {
      if (state.playerState === 1) {
        current.autoPlayPending = false;
      } else if (Date.now() > (current.autoPlayUntil || 0)) {
        current.autoPlayPending = false;
      } else if (Date.now() - (current.lastAutoPlayAt || 0) > 900) {
        current.lastAutoPlayAt = Date.now();
        yt.play();
      }
    }
    if (!state.ready && !state.timedOut) return;
    if (current && current.mutedByPolicy && state.muted) {
      setStatus(
        state.playerState === 1
          ? 'The YouTube video is playing muted. Press Unmute to hear the sound (Chrome needs a click for audible playback in a new document).'
          : youtubeStatusText(state),
        state.playerState === 1 ? 'ok' : ''
      );
    } else {
      const text = youtubeStatusText(state);
      setStatus(text, state.playerState === 1 ? 'ok' : '');
    }
    if (state.ready && Date.now() - lastSaveAt > 2500) {
      saveVideoState({
        position: state.currentTime,
        duration: state.duration,
        playing: state.playerState === 1
      });
    }
  }

  // ------------------------------------------------------------------ timers ----

  // A debounced save on every timeupdate would never write. Save on real events and
  // on a slow timer instead.
  function startStateTimer() {
    if (stateTimer) return;
    stateTimer = setInterval(() => {
      if (mode === 'direct' && ui.video && current) {
        if (!ui.video.paused) saveVideoState({ position: ui.video.currentTime, playing: true });
      } else if (mode === 'youtube' && current && yt.state.ready) {
        saveVideoState({
          position: yt.state.currentTime,
          duration: yt.state.duration,
          playing: yt.state.playerState === 1
        });
      }
    }, 3000);
  }
  function stopStateTimer() {
    if (stateTimer) clearInterval(stateTimer);
    stateTimer = null;
  }
  function flushState() {
    if (!current) return;
    const position =
      mode === 'direct' && ui.video
        ? Number(ui.video.currentTime) || 0
        : mode === 'youtube'
          ? Number(yt.state.currentTime) || 0
          : Number(current.position) || 0;
    const playing =
      mode === 'direct' && ui.video
        ? !ui.video.paused && !ui.video.ended
        : mode === 'youtube'
          ? yt.state.playerState === 1
          : Boolean(current.playing);
    const key = videoPositionKey(current);
    if (key) void savePosition('videos', key, position, currentDuration());
    clearTimeout(saveTimer);
    storageLocalSet({
      [VIDEO_STATE_KEY]: {
        kind: current.localId ? 'local' : current.kind,
        url: current.url || '',
        videoId: current.videoId || '',
        localId: current.localId || '',
        title: current.title || '',
        position,
        playing,
        ...playbackSettings(),
        updatedAt: Date.now()
      }
    });
  }

  // ---------------------------------------------------------------- YouTube ----

  async function loadYouTube(videoId, title, { autoplay = true, position = 0, volume = null, rate = null, muted = null } = {}) {
    if (pip.window) closeDocumentPip({ restore: false });
    clearDirect();
    onBeforePlay();
    const media = { videoId, url: `https://www.youtube.com/watch?v=${videoId}` };
    let start = Math.max(0, Number(position) || 0);
    if (!start && resumeAllowed()) {
      const saved = await getPosition('videos', videoPositionKey(media));
      if (saved > 5) start = saved;
    }
    current = {
      kind: 'youtube',
      videoId,
      url: media.url,
      title: title || 'YouTube video',
      position: start,
      duration: 0,
      playing: false,
      pendingVolume: volume === null || volume === undefined ? null : Math.round(Number(volume)),
      pendingRate: Number(rate) > 0 && Number(rate) !== 1 ? Number(rate) : null,
      pendingMuted: muted === null || muted === undefined ? null : Boolean(muted),
      autoPlayPending: false,
      mutedByPolicy: false
    };
    if (ui.stage) ui.stage.classList.remove('pip-placeholder', 'audio-only');
    setSurface('youtube');
    if (ui.elapsed) ui.elapsed.textContent = formatTime(start);
    if (ui.duration) ui.duration.textContent = '--:--';
    if (ui.seek) {
      ui.seek.max = '1';
      ui.seek.value = '0';
      ui.seek.disabled = true;
    }
    if (ui.play) {
      ui.play.disabled = true;
      ui.play.classList.remove('playing');
      ui.play.dataset.playing = 'false';
      ui.play.setAttribute('aria-label', 'Play video');
      ui.play.title = 'Play';
    }
    if (ui.mute) ui.mute.disabled = true;
    startStateTimer();
    ytHeard = false;
    const result = yt.load(videoId, { autoplay, start: Math.floor(start), origin: youtubeOrigin() });
    if (!result.ok) {
      setStatus(result.error || 'That YouTube link does not contain a usable video id.', 'error');
      return false;
    }
    setStatus('Loading the YouTube embed…');
    if (ytTimer) clearTimeout(ytTimer);
    ytTimer = setTimeout(() => {
      if (mode === 'youtube' && !ytHeard) {
        setStatus(
          'The YouTube embed did not report readiness. Check your connection, or open the video on YouTube.',
          'error'
        );
        onYouTube({ event: 'timeout', state: yt.state });
      }
    }, 16_000);
    await rememberVideo({ kind: 'youtube', videoId, url: current.url, title: current.title });
    saveVideoState({ position: start, playing: false });
    return true;
  }

  // ----------------------------------------------------------------- direct ----

  async function loadDirect(url, title, { autoplay = true, position = 0, localId = '', volume = null, rate = null, muted = null } = {}) {
    if (!ui.video) return false;
    if (pip.window) closeDocumentPip({ restore: false });
    stopYouTube();
    onBeforePlay();
    clearDirect();
    let start = Math.max(0, Number(position) || 0);
    if (!start && resumeAllowed()) {
      start = await getPosition('videos', videoPositionKey({ url, localId }));
      if (start <= 5) start = 0;
    }
    current = {
      kind: 'direct',
      url,
      localId,
      title: title || 'Video',
      position: start,
      duration: 0,
      playing: false,
      pendingVolume: null,
      pendingRate: null,
      pendingMuted: null,
      autoPlayPending: false,
      mutedByPolicy: false
    };
    if (ui.stage) ui.stage.classList.remove('pip-placeholder', 'audio-only');
    setSurface('direct');
    if (localId) {
      const blob = await readLocalBlob(localId);
      if (!blob) {
        setStatus('That local video is no longer stored. Add it again.', 'error');
        return false;
      }
      objectUrl = URL.createObjectURL(blob);
      ui.video.src = objectUrl;
    } else {
      ui.video.src = url;
    }
    const wanted = Number(start) || 0;
    if (wanted > 0) {
      ui.video.addEventListener(
        'loadedmetadata',
        () => {
          try {
            ui.video.currentTime = Math.min(wanted, Math.max(0, (ui.video.duration || wanted) - 0.4));
          } catch (error) {
            /* ignore */
          }
        },
        { once: true }
      );
    }
    ui.video.load();
    // load() resets playbackRate to defaultPlaybackRate; apply volume and speed after it.
    const wantVolume =
      volume !== null && volume !== undefined
        ? Number(volume) / 100
        : ui.volume
          ? Number(ui.volume.value) / 100
          : 1;
    ui.video.volume = Math.min(1, Math.max(0, Number.isFinite(wantVolume) ? wantVolume : 1));
    const wantRate =
      rate !== null && rate !== undefined
        ? Number(rate)
        : ui.rate
          ? Number(ui.rate.value)
          : 1;
    if (Number.isFinite(wantRate) && wantRate > 0) {
      try {
        ui.video.defaultPlaybackRate = wantRate;
        ui.video.playbackRate = wantRate;
      } catch (error) {
        /* Chrome ignores unsupported rates */
      }
    }
    if (muted !== null && muted !== undefined) ui.video.muted = Boolean(muted);
    if (ui.play) ui.play.disabled = false;
    if (ui.mute) ui.mute.disabled = false;
    startStateTimer();
    if (autoplay) {
      try {
        await ui.video.play();
      } catch (error) {
        setStatus(
          error && error.name === 'NotAllowedError'
            ? 'Chrome blocked automatic video playback. Press play.'
            : 'The video could not start. Press play in the video itself.',
          'error'
        );
      }
    }
    setStatus(
      wanted > 5
        ? `Resumed “${current.title}” at ${formatTime(wanted)}. Press Start over to begin again.`
        : current.title
          ? `Loaded “${current.title}”.`
          : 'Video loaded.',
      'ok'
    );
    if (localId) await rememberVideo({ kind: 'local', localId, title: current.title });
    else await rememberVideo({ kind: 'direct', url, title: current.title });
    saveVideoState({ position: wanted, playing: !ui.video.paused });
    return true;
  }

  /**
   * Load anything the user typed. Unknown links are checked with the worker's probe
   * route first, so a web page never pretends to be a video.
   */
  async function load(raw, { autoplay = true, position = 0, volume = null, rate = null, muted = null } = {}) {
    if (busy) return false;
    const detected = classifySource(raw);
    if (!detected.ok) {
      setStatus(detected.error, 'error');
      onError({ code: 0, message: detected.error });
      return false;
    }
    if (detected.kind === 'audio') {
      const message = 'That link is an audio file. Add it in the Music tab so it keeps playing in the background.';
      setStatus(message, 'error');
      onKindMismatch({ kind: 'audio', detected });
      return false;
    }
    busy = true;
    try {
      if (detected.videoId) {
        return await loadYouTube(detected.videoId, detected.title, { autoplay, position, volume, rate, muted });
      }
      if (!detected.format) {
        setStatus('Checking what that link returns…');
        const probe = await sendRequest(MSG.MEDIA_PROBE, { url: detected.url }, { timeout: 25_000 });
        if (!probe.success) {
          setStatus(probe.error || 'That link could not be checked, so it was not loaded.', 'error');
          return false;
        }
        const info = probe.data || {};
        if (info.kind === 'audio') {
          const message = 'The server says this is an audio file. Add it in the Music tab.';
          setStatus(message, 'error');
          onKindMismatch({ kind: 'audio', detected });
          return false;
        }
        if (info.kind !== 'file') {
          const message = info.notice || 'That link does not return a video file, so there is nothing to play.';
          setStatus(message, 'error');
          onError({ code: 0, message });
          return false;
        }
        return await loadDirect(info.finalUrl || detected.url, info.title || detected.title, {
          autoplay,
          position,
          volume,
          rate,
          muted
        });
      }
      return await loadDirect(detected.url, detected.title, { autoplay, position, volume, rate, muted });
    } finally {
      busy = false;
    }
  }

  async function loadTrack(track, { autoplay = true, position = 0, volume = null, rate = null, muted = null } = {}) {
    const normalized = normalizeTrack(track);
    if (!normalized) {
      setStatus('That video entry can no longer be played.', 'error');
      return false;
    }
    if (normalized.kind === 'youtube') {
      return loadYouTube(normalized.videoId, normalized.title, { autoplay, position, volume, rate, muted });
    }
    if (normalized.source === 'local') {
      return loadDirect('', normalized.title, { autoplay, position, localId: normalized.localId, volume, rate, muted });
    }
    return loadDirect(normalized.url, normalized.title, { autoplay, position, volume, rate, muted });
  }

  // --------------------------------------------------------------- commands ----

  async function play() {
    if (mode === 'direct' && ui.video) {
      onBeforePlay();
      try {
        await ui.video.play();
        return true;
      } catch (error) {
        setStatus(
          error && error.name === 'NotAllowedError'
            ? 'Chrome blocked automatic video playback. Press play.'
            : 'The video could not start. Press play in the video itself.',
          'error'
        );
        return false;
      }
    }
    if (mode === 'youtube') {
      onBeforePlay();
      if (!yt.state.ready) {
        yt.play();
        setStatus('Waiting for the YouTube embed to be ready…');
        return false;
      }
      return yt.play();
    }
    setStatus('Load a video first.', 'error');
    return false;
  }

  function pause() {
    if (mode === 'direct' && ui.video) {
      ui.video.pause();
      return true;
    }
    if (mode === 'youtube') {
      if (!yt.state.ready) {
        yt.pause();
        setStatus('Waiting for the YouTube embed to be ready…');
        return false;
      }
      return yt.pause();
    }
    return false;
  }

  function toggle() {
    if (mode === 'direct' && ui.video) {
      if (ui.video.paused) return play();
      ui.video.pause();
      return true;
    }
    if (mode === 'youtube') {
      if (!yt.state.ready) {
        yt.play();
        setStatus('Waiting for the YouTube embed to be ready…');
        return false;
      }
      if (yt.state.playerState === 1 || yt.state.playerState === 3) return yt.pause();
      return yt.play();
    }
    setStatus('Load a video first.', 'error');
    return false;
  }

  function seek(position) {
    const value = Math.max(0, Number(position) || 0);
    if (mode === 'direct' && ui.video) {
      try {
        ui.video.currentTime = value;
      } catch (error) {
        /* ignore */
      }
      return true;
    }
    if (mode === 'youtube') {
      if (!yt.state.ready) {
        yt.seek(value);
        setStatus('Waiting for the YouTube embed to be ready…');
        return false;
      }
      return yt.seek(value);
    }
    return false;
  }

  function setVolume(percent) {
    const value = Math.min(1, Math.max(0, Number(percent) / 100));
    if (mode === 'direct' && ui.video) {
      ui.video.volume = value;
      if (value > 0 && ui.video.muted) ui.video.muted = false;
      updateLabels();
      persistPlaybackState();
    } else if (mode === 'youtube') {
      const target = Math.round(value * 100);
      yt.setVolume(target);
      persistPlaybackState();
      if (!yt.state.ready) {
        setStatus('Waiting for the YouTube embed to be ready…');
        return;
      }
      if (target > 0 && youtubeMuted(yt.state)) yt.setMuted(false);
      persistPlaybackState();
    }
  }

  function setMuted(muted) {
    const wantMuted = Boolean(muted);
    if (mode === 'direct' && ui.video) {
      if (!wantMuted && Number(ui.video.volume) === 0) {
        ui.video.volume = 1;
        if (ui.volume) ui.volume.value = '100';
      }
      ui.video.muted = wantMuted;
      updateLabels();
      persistPlaybackState();
      return true;
    }
    if (mode === 'youtube') {
      if (!yt.state.ready) {
        yt.setMuted(wantMuted);
        persistPlaybackState();
        setStatus('Waiting for the YouTube embed to be ready…');
        return false;
      }
      if (wantMuted && Number(yt.state.volume) === 0) yt.setVolume(100);
      const result = yt.setMuted(wantMuted);
      persistPlaybackState();
      return result;
    }
    return false;
  }

  function setRate(rate) {
    const value = Number(rate) || 1;
    if (mode === 'direct' && ui.video) {
      try {
        ui.video.playbackRate = value;
      } catch (error) {
        /* Chrome ignores unsupported rates */
      }
      persistPlaybackState();
      return true;
    }
    if (mode === 'youtube') {
      if (!yt.state.ready) {
        yt.setRate(value);
        persistPlaybackState();
        setStatus('Waiting for the YouTube embed to be ready…');
        return false;
      }
      const result = yt.setRate(value);
      persistPlaybackState();
      return result;
    }
    return false;
  }

  // --------------------------------------------------------- Picture-in-Picture ----

  function documentPipForYouTube() {
    if (!docPipAvailable()) {
      return Promise.resolve({
        ok: false,
        error:
          'This Chrome build has no Document Picture-in-Picture. Chrome cannot put a YouTube embed in the video PiP window from outside YouTube.'
      });
    }
    return new Promise((resolve) => {
      documentPictureInPicture
        .requestWindow({ width: 480, height: 300 })
        .then((win) => {
          const frame = ui.frame;
          const doc = win.document;
          const state = yt.state;
          const position = Number(state.currentTime) || 0;
          const wasPlaying = state.playerState === 1 || state.playerState === 3;
          const duration = Number(state.duration) || 0;
          const originalMuted = youtubeMuted(state);
          const originalVolume = Math.min(100, Math.max(0, Math.round(Number(state.volume) || 100)));
          const originalRate = Number(state.rate) || 1;
          const needMuteForAutoplay = wasPlaying && !originalMuted;
          doc.body.style.cssText =
            'margin:0;background:#000;color:#e9f2ff;font:12px/1.4 "Segoe UI",system-ui,sans-serif;overflow:hidden;';
          const root = doc.createElement('div');
          root.style.cssText = 'display:flex;flex-direction:column;height:100vh;width:100vw;';
          const stage = doc.createElement('div');
          stage.style.cssText = 'flex:1;min-height:0;background:#000;';
          const bar = doc.createElement('div');
          bar.style.cssText =
            'display:flex;align-items:center;gap:8px;padding:6px 8px;background:#04070d;border-top:1px solid #152233;';
          const makeButton = (id, text) => {
            const node = doc.createElement('button');
            node.id = id;
            node.type = 'button';
            node.textContent = text;
            node.style.cssText =
              'border:1px solid #203249;background:#0a1420;color:#e9f2ff;border-radius:7px;padding:4px 10px;font:inherit;cursor:pointer;';
            return node;
          };
          const playBtn = makeButton('fxy-pip-play', state.playerState === 1 ? 'Pause' : 'Play');
          const muteBtn = makeButton('fxy-pip-mute', youtubeMuted(state) ? 'Unmute' : 'Mute');
          const status = doc.createElement('span');
          status.id = 'fxy-pip-status';
          status.style.cssText =
            'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9fb3c8;';
          status.textContent = youtubeStatusText(state);
          const backBtn = makeButton('fxy-pip-back', 'Back to player');
          playBtn.addEventListener('click', () => toggle());
          muteBtn.addEventListener('click', () => setMuted(!youtubeMuted(yt.state)));
          backBtn.addEventListener('click', () => closeDocumentPip({ restore: true }));
          bar.append(playBtn, muteBtn, status, backBtn);
          root.append(stage, bar);
          doc.body.append(root);

          // Put a placeholder where the iframe lived, then move the real iframe.
          const placeholder = document.createElement('div');
          placeholder.className = 'pip-placeholder';
          placeholder.style.cssText =
            'padding:24px;text-align:center;color:#9fb3c8;font:12px/1.5 "Segoe UI",system-ui,sans-serif;';
          placeholder.textContent = 'The YouTube video is playing in Picture-in-Picture.';
          if (frame && frame.parentNode) {
            frame.parentNode.insertBefore(placeholder, frame);
            frame.style.width = '100%';
            frame.style.height = '100%';
            frame.classList.remove('hidden');
            stage.append(frame);
          }
          pip = {
            window: win,
            placeholder,
            cleanup: () => {
              try {
                if (frame && frame.parentNode === stage) stage.removeChild(frame);
              } catch (error) {
                /* ignore */
              }
            }
          };
          if (ui.stage) ui.stage.classList.add('pip-video');
          try {
            if (current) {
              current.autoPlayPending = false;
              current.mutedByPolicy = needMuteForAutoplay;
              current.pendingVolume = originalVolume;
              current.pendingRate = originalRate !== 1 ? originalRate : null;
            }
            // Chrome allows unmuted autoplay in this page, but the new Document PiP
            // document has no user gesture. Start muted so the video keeps playing,
            // and say clearly that Unmute needs one click in that window.
            yt.load(current.videoId, {
              autoplay: wasPlaying,
              mute: wasPlaying ? true : originalMuted,
              start: Math.floor(position),
              origin: youtubeOrigin()
            });
          } catch (error) {
            /* shown through the normal timeout state */
          }
          paintPipControls(yt.state);
          win.addEventListener(
            'pagehide',
            () => {
              if (pip.window === win) closeDocumentPip({ restore: true });
            },
            { once: true }
          );
          setStatus(
            needMuteForAutoplay
              ? 'The YouTube video is in Chrome Picture-in-Picture and plays muted. Press Unmute in that window to hear the sound (Chrome autoplay rule).'
              : 'The YouTube video is in Chrome Picture-in-Picture.',
            'ok'
          );
          onPipChange({ active: true, kind: 'document' });
          applyYouTubeState({ ...yt.state, currentTime: position, duration });
          resolve({ ok: true, active: true, kind: 'document' });
        })
        .catch((error) => {
          const name = error && error.name ? error.name : '';
          resolve({
            ok: false,
            error:
              name === 'NotAllowedError'
                ? 'Chrome needs a click in this window to open Picture-in-Picture. Press the button again or click the video window once.'
                : 'This window cannot open Picture-in-Picture right now.'
          });
        });
    });
  }

  async function requestPictureInPicture() {
    if (mode === 'direct' && ui.video) {
      try {
        if (document.pictureInPictureElement === ui.video) {
          await document.exitPictureInPicture();
          return { ok: true, active: false, kind: 'element' };
        }
        await ui.video.requestPictureInPicture();
        onPipChange({ active: true, kind: 'element' });
        return { ok: true, active: Boolean(document.pictureInPictureElement), kind: 'element' };
      } catch (error) {
        return {
          ok: false,
          error:
            error && error.name === 'NotAllowedError'
              ? 'Chrome needs a click to enter Picture-in-Picture.'
              : 'This video cannot enter Picture-in-Picture right now.'
        };
      }
    }
    if (mode === 'youtube' && current) {
      if (pip.window) {
        closeDocumentPip({ restore: true });
        return { ok: true, active: false, kind: 'document' };
      }
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture().catch(() => {});
      }
      return documentPipForYouTube();
    }
    return { ok: false, error: 'Load a direct video or a YouTube video first.' };
  }

  /**
   * Audio-only controls in a small always-on-top Document Picture-in-Picture window.
   * The video element stays in the player (hidden by the caller) and keeps playing;
   * these controls drive the same element/embed.
   */
  async function openAudioOnlyPip({ onReturnToVideo } = {}) {
    if (pipAudio.window) {
      try {
        pipAudio.window.focus();
      } catch (error) {
        /* ignore */
      }
      return { ok: true, active: true, kind: 'audio' };
    }
    if (!docPipAvailable()) {
      return { ok: false, error: 'This Chrome build has no Document Picture-in-Picture for audio controls.' };
    }
    try {
      const win = await documentPictureInPicture.requestWindow({ width: 320, height: 108 });
      const doc = win.document;
      doc.body.style.cssText =
        'margin:0;background:#04070d;color:#e9f2ff;font:12px/1.4 "Segoe UI",system-ui,sans-serif;overflow:hidden;';
      const wrap = doc.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:10px;';
      const title = doc.createElement('div');
      title.id = 'fxy-audio-title';
      title.style.cssText = 'font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
      const row = doc.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;';
      const makeButton = (id, text) => {
        const node = doc.createElement('button');
        node.id = id;
        node.type = 'button';
        node.textContent = text;
        node.style.cssText =
          'border:1px solid #203249;background:#0a1420;color:#e9f2ff;border-radius:7px;padding:4px 10px;font:inherit;cursor:pointer;';
        return node;
      };
      const playBtn = makeButton('fxy-audio-play', 'Pause');
      const muteBtn = makeButton('fxy-audio-mute', 'Mute');
      const backBtn = makeButton('fxy-audio-back', 'Return to video');
      playBtn.addEventListener('click', () => toggle());
      muteBtn.addEventListener('click', () => {
        if (mode === 'youtube') setMuted(!youtubeMuted(yt.state));
        else setMuted(!directMuted());
      });
      backBtn.addEventListener('click', () => {
        if (typeof onReturnToVideo === 'function') onReturnToVideo();
      });
      row.append(playBtn, muteBtn, backBtn);
      wrap.append(title, row);
      doc.body.append(wrap);
      pipAudio = {
        window: win,
        restore: () => {
          if (typeof onReturnToVideo === 'function') onReturnToVideo();
        }
      };
      paintAudioPip();
      win.addEventListener(
        'pagehide',
        () => {
          if (pipAudio.window === win) {
            pipAudio = { window: null, restore: null };
            onPipChange({ active: false, kind: 'audio' });
          }
        },
        { once: true }
      );
      onPipChange({ active: true, kind: 'audio' });
      return { ok: true, active: true, kind: 'audio' };
    } catch (error) {
      return {
        ok: false,
        error:
          error && error.name === 'NotAllowedError'
            ? 'Chrome needs a click to keep the audio controls on top.'
            : 'Chrome did not open the audio Picture-in-Picture window.'
      };
    }
  }

  // ------------------------------------------------------------- media helpers ----

  async function rememberVideo(entry) {
    try {
      const stored = await storageLocalGet(VIDEO_LIBRARY_KEY);
      const library = Array.isArray(stored[VIDEO_LIBRARY_KEY]) ? stored[VIDEO_LIBRARY_KEY] : [];
      const key = `${entry.kind}:${entry.url || entry.localId}`;
      const next = [
        { ...entry, addedAt: Date.now() },
        ...library.filter((item) => `${item.kind}:${item.url || item.localId}` !== key)
      ].slice(0, 12);
      await chrome.storage.local.set({ [VIDEO_LIBRARY_KEY]: next });
      onChange(snapshot());
    } catch (error) {
      /* the library is a convenience */
    }
  }

  async function recentVideos() {
    try {
      const stored = await storageLocalGet(VIDEO_LIBRARY_KEY);
      return Array.isArray(stored[VIDEO_LIBRARY_KEY]) ? stored[VIDEO_LIBRARY_KEY] : [];
    } catch (error) {
      return [];
    }
  }

  async function restore() {
    // Automatic restore must never replace media the user already opened.
    if (mode || current) return false;
    try {
      const stored = await storageLocalGet(VIDEO_STATE_KEY);
      const state = stored[VIDEO_STATE_KEY];
      if (!state || !state.kind) return false;
      if (mode || current) return false;
      const options = {
        autoplay: false,
        position: Number(state.position) || 0,
        volume: state.volume === undefined || state.volume === null ? null : Number(state.volume),
        rate: state.rate === undefined || state.rate === null ? null : Number(state.rate),
        muted: state.muted === undefined || state.muted === null ? null : Boolean(state.muted)
      };
      if (state.kind === 'youtube' && state.videoId) {
        await loadYouTube(state.videoId, state.title, options);
      } else if ((state.kind === 'local' || state.localId) && state.localId) {
        await loadDirect('', state.title, { ...options, localId: state.localId });
      } else if (state.url) {
        await loadDirect(state.url, state.title, options);
      } else {
        return false;
      }
      if (mode === 'direct' && ui.video) ui.video.pause();
      setStatus('Restored your last video, paused. Press play to continue.', 'ok');
      return true;
    } catch (error) {
      return false;
    }
  }

  /** Start the current video again from zero and forget the saved position. */
  async function restart() {
    if (!current) return false;
    const key = videoPositionKey(current);
    if (key) await clearPosition('videos', key);
    if (mode === 'direct' && ui.video) {
      try {
        ui.video.currentTime = 0;
      } catch (error) {
        /* ignore */
      }
      await play();
      setStatus('Started again from the beginning.', 'ok');
      return true;
    }
    if (mode === 'youtube') {
      if (!yt.state.ready) {
        yt.seek(0);
        yt.play();
        setStatus('Waiting for the YouTube embed to be ready…');
        return false;
      }
      yt.seek(0);
      yt.play();
      setStatus('Restarting the video from the beginning…');
      return true;
    }
    return false;
  }

  async function resumeInfo() {
    const saved = await savedForCurrent();
    return saved > 5 ? { position: saved, label: formatTime(saved) } : null;
  }

  function snapshot() {
    const ytPlaying = mode === 'youtube' && yt.state.playerState === 1;
    const ytMutedState = mode === 'youtube' ? youtubeMuted(yt.state) : false;
    const elementPipActive =
      mode === 'direct' && ui.video && typeof document !== 'undefined' && document.pictureInPictureElement === ui.video;
    const docPipActive = mode === 'youtube' && Boolean(pip.window);
    return {
      mode,
      playing:
        mode === 'direct' && ui.video
          ? !ui.video.paused && !ui.video.ended
          : mode === 'youtube'
            ? ytPlaying
            : Boolean(current && current.playing),
      position:
        mode === 'direct' && ui.video
          ? Number(ui.video.currentTime) || 0
          : mode === 'youtube'
            ? Number(yt.state.currentTime) || 0
            : Number(current && current.position) || 0,
      duration:
        mode === 'direct' && ui.video
          ? Number(ui.video.duration) || 0
          : mode === 'youtube'
            ? Number(yt.state.duration) || 0
            : 0,
      muted: mode === 'direct' && ui.video ? directMuted() : ytMutedState,
      volume:
        mode === 'direct' && ui.video
          ? Number(ui.video.volume) || 0
          : Math.min(1, Math.max(0, (Number(yt.state.volume) || 0) / 100)),
      rate:
        mode === 'direct' && ui.video
          ? Number(ui.video.playbackRate) || 1
          : Number(yt.state.rate) || 1,
      kind: current ? current.kind : '',
      url: current ? current.url || '' : '',
      videoId: current ? current.videoId || '' : '',
      localId: current ? current.localId || '' : '',
      title: current ? current.title || '' : '',
      youtubeReady: mode === 'youtube' && Boolean(yt.state.ready),
      mutedByPolicy: Boolean(current && current.mutedByPolicy),
      pipActive: Boolean(elementPipActive || docPipActive),
      canPip: mode === 'direct' || (mode === 'youtube' && docPipAvailable())
    };
  }

  function clear() {
    closeAllPip();
    stopStateTimer();
    stopYouTube();
    clearDirect();
    setSurface('');
    if (ui.stage) ui.stage.classList.remove('pip-placeholder', 'pip-video', 'audio-only');
    current = null;
    setStatus('Video closed.');
    storageLocalRemove(VIDEO_STATE_KEY);
    storageLocalRemove(MASTER);
    onChange(snapshot());
  }

  function destroy() {
    closeAllPip();
    stopStateTimer();
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', flushState);
    clearDirect();
    yt.destroy();
  }

  // ------------------------------------------------------------------- events ----
  if (ui.video) {
    for (const name of [
      'timeupdate',
      'loadedmetadata',
      'durationchange',
      'play',
      'pause',
      'volumechange',
      'ratechange',
      'seeking',
      'seeked'
    ]) {
      ui.video.addEventListener(name, updateLabels);
    }
    ui.video.addEventListener('playing', () => {
      onBeforePlay();
      setStatus('Playing.', 'ok');
      if (current) {
        saveVideoState({ playing: true, position: ui.video.currentTime, duration: ui.video.duration });
      }
    });
    ui.video.addEventListener('waiting', () => setStatus('Buffering…'));
    ui.video.addEventListener('pause', () => {
      if (current) saveVideoState({ position: ui.video.currentTime, playing: false });
    });
    ui.video.addEventListener('seeked', () => {
      if (current) saveVideoState({ position: ui.video.currentTime, playing: !ui.video.paused });
    });
    ui.video.addEventListener('error', () => {
      if (mode !== 'direct') return;
      const message = describeMediaError(ui.video.error && ui.video.error.code, ui.video.src);
      setStatus(message, 'error');
      onError({ code: ui.video.error ? ui.video.error.code : 0, message });
    });
    ui.video.addEventListener('ended', () => {
      setStatus('Video finished.');
      if (current) saveVideoState({ playing: false, position: 0 });
    });
    ui.video.addEventListener('enterpictureinpicture', () => {
      setStatus('Picture-in-Picture is active. Video stays above other windows.', 'ok');
      onPipChange({ active: true, kind: 'element' });
    });
    ui.video.addEventListener('leavepictureinpicture', () => {
      setStatus('Picture-in-Picture closed. Video stays at the same position.', 'ok');
      onPipChange({ active: false, kind: 'element' });
    });
  }
  if (ui.seek) {
    ui.seek.addEventListener('input', () => {
      dragging = true;
      if (ui.elapsed) ui.elapsed.textContent = formatTime(Number(ui.seek.value));
    });
    ui.seek.addEventListener('change', () => {
      dragging = false;
      seek(Number(ui.seek.value) || 0);
    });
  }
  if (ui.play) ui.play.addEventListener('click', () => toggle());
  if (ui.mute) {
    ui.mute.addEventListener('click', () => {
      if (mode === 'direct' && ui.video) {
        setMuted(!directMuted());
      } else if (mode === 'youtube') {
        if (!yt.state.ready) {
          setStatus('Waiting for the YouTube embed to be ready…');
          return;
        }
        setMuted(!youtubeMuted(yt.state));
      } else {
        setStatus('Load a video first.', 'error');
      }
    });
  }
  if (ui.volume) {
    ui.volume.addEventListener('input', () => {
      volumeDragging = true;
    });
    ui.volume.addEventListener('change', () => {
      volumeDragging = false;
      setVolume(Number(ui.volume.value) || 0);
    });
  }
  if (ui.rate) {
    ui.rate.addEventListener('change', () => setRate(Number(ui.rate.value) || 1));
  }

  if (typeof window !== 'undefined') window.addEventListener('pagehide', flushState);

  setSurface('');

  return {
    load,
    loadTrack,
    loadYouTube,
    loadDirect,
    play,
    pause,
    toggle,
    seek,
    setVolume,
    setMuted,
    setRate,
    requestPictureInPicture,
    openAudioOnlyPip,
    closePictureInPicture: () => closeAllPip(),
    closeAudioOnlyPip: () => closeAudioPip({ restore: false }),
    getYouTubeState: () => ({ ...yt.state }),
    restart,
    resumeInfo,
    recentVideos,
    restore,
    snapshot,
    clear,
    destroy,
    get mode() {
      return mode;
    },
    get current() {
      return current;
    }
  };
}
