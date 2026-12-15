/**
 * Shared video surface for the popup player.
 *
 * Two real playback paths:
 *   · direct MP4/WebM/M4V files in an HTMLVideoElement,
 *   · YouTube links in YouTube's official embed, controlled through the same
 *     postMessage protocol the IFrame Player API uses (the remote API script is not
 *     bundled, because Manifest V3 forbids remote code in extension pages).
 *
 * Everything else is refused with a clear reason. No source is faked, and a YouTube
 * error (including 153) is shown as it is.
 */
import { sendRequest } from './messaging.js';
import {
  classifySource,
  formatTime,
  describeMediaError,
  youtubeEmbedUrl,
  youtubeErrorText,
  normalizeTrack
} from '../player/media-model.js';
import { getPosition, savePosition, clearPosition, videoPositionKey } from './positions.js';

const FXY = globalThis.FXY;
const PLAYER = FXY.PLAYER;
const MSG = FXY.MSG;
const VIDEO_STATE_KEY = 'playerVideoState';
const VIDEO_LIBRARY_KEY = 'playerVideoLibrary';
const MASTER = 'fxy-video-master'; // storage key written while a video plays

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

/**
 * @param {object} ui stage, video, frame, empty, seek, elapsed, duration, play,
 *   mute, volume, rate, status
 * @param {{onToast?:Function, onBeforePlay?:Function, onChange?:Function,
 *          onError?:Function, onKindMismatch?:Function}} options
 */
export function createVideoPlayer(ui, options = {}) {
  const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};
  const onBeforePlay = typeof options.onBeforePlay === 'function' ? options.onBeforePlay : () => {};
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const onKindMismatch = typeof options.onKindMismatch === 'function' ? options.onKindMismatch : () => {};
  // The caller decides whether automatic restore is allowed (user preference).
  const resumeAllowed = typeof options.resumeAllowed === 'function' ? options.resumeAllowed : () => true;
  let resumedAt = 0;

  let mode = ''; // '' | 'direct' | 'youtube'
  let current = null;
  let objectUrl = '';
  let dragging = false;
  let saveTimer = null;
  let ytTimer = null;
  let ytHeard = false;
  let busy = false;

  function setStatus(text, kind = '') {
    if (!ui.status) return;
    ui.status.textContent = text;
    ui.status.classList.toggle('error', kind === 'error');
    ui.status.classList.toggle('ok', kind === 'ok');
  }

  function setSurface(next) {
    mode = next;
    if (ui.stage) ui.stage.classList.toggle('has-video', Boolean(next));
    if (ui.video) ui.video.classList.toggle('hidden', next !== 'direct');
    if (ui.frame) ui.frame.classList.toggle('hidden', next !== 'youtube');
    if (ui.empty) ui.empty.classList.toggle('hidden', Boolean(next));
    document.body.classList.toggle('video-active', next === 'direct' || next === 'youtube');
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
    if (!ui.frame) return;
    try {
      ui.frame.removeAttribute('src');
    } catch (error) {
      /* ignore */
    }
    if (ytTimer) clearTimeout(ytTimer);
    ytTimer = null;
  }

  function saveVideoState(extra = {}) {
    if (!current) return;
    const snapshotState = {
      kind: current.localId ? 'local' : current.kind,
      url: current.url || '',
      videoId: current.videoId || '',
      localId: current.localId || '',
      title: current.title || '',
      position: extra.position !== undefined ? extra.position : current.position || 0,
      playing: extra.playing === true,
      updatedAt: Date.now()
    };
    current.position = snapshotState.position;
    current.playing = snapshotState.playing;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        chrome.storage.local.set({
          [VIDEO_STATE_KEY]: snapshotState,
          [MASTER]: { playing: snapshotState.playing, kind: snapshotState.kind, title: snapshotState.title }
        });
      } catch (error) {
        /* position memory is a convenience */
      }
      const key = videoPositionKey(snapshotState);
      if (key) void savePosition('videos', key, snapshotState.position, extra.duration || currentDuration());
    }, 700);
  }

  function currentDuration() {
    if (mode === 'direct' && ui.video) return Number(ui.video.duration) || 0;
    return Number(ui.seek && ui.seek.max) || 0;
  }

  /** The saved position for the loaded media, if the preference allows restore. */
  async function savedForCurrent() {
    if (!current || !resumeAllowed()) return 0;
    return getPosition('videos', videoPositionKey(current));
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
      const playing = !ui.video.paused;
      ui.play.classList.toggle('playing', playing);
      ui.play.dataset.playing = playing ? 'true' : 'false';
      ui.play.setAttribute('aria-label', playing ? 'Pause video' : 'Play video');
    }
    if (ui.mute) {
      const muted = ui.video.muted || ui.video.volume === 0;
      ui.mute.dataset.muted = muted ? 'true' : 'false';
      ui.mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
    }
    onChange(snapshot());
  }

  // The position is saved on play, pause, seek and on a slow timer. A save on every
  // timeupdate would keep resetting the debounce and never write anything.
  let stateTimer = null;
  function startStateTimer() {
    if (stateTimer) return;
    stateTimer = setInterval(() => {
      if (mode === 'direct' && ui.video && current) {
        saveVideoState({ position: ui.video.currentTime, playing: !ui.video.paused });
      }
    }, 3000);
  }
  function stopStateTimer() {
    if (stateTimer) clearInterval(stateTimer);
    stateTimer = null;
  }
  function flushState() {
    if (!current) return;
    const position = mode === 'direct' && ui.video ? Number(ui.video.currentTime) || 0 : Number(current.position) || 0;
    const playing = mode === 'direct' && ui.video ? !ui.video.paused : Boolean(current.playing);
          const key = videoPositionKey(current);
      if (key) void savePosition('videos', key, position, currentDuration());
      try {
        chrome.storage.local.set({ [VIDEO_STATE_KEY]: {
          kind: current.localId ? 'local' : current.kind,
          url: current.url || '',
          videoId: current.videoId || '',
          localId: current.localId || '',
          title: current.title || '',
          position,
          playing,
          updatedAt: Date.now()
        } });
      } catch (error) {
        /* position memory is a convenience */
      }
    }
  window.addEventListener('pagehide', flushState);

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
      postYouTube('playVideo');
      setStatus('Play sent to the YouTube embed.');
      return true;
    }
    setStatus('Load a video first.', 'error');
    return false;
  }

  function pause() {
    if (mode === 'direct' && ui.video) {
      ui.video.pause();
      return;
    }
    if (mode === 'youtube') postYouTube('pauseVideo');
  }

  function toggle() {
    if (mode === 'direct' && ui.video) {
      if (ui.video.paused) play();
      else ui.video.pause();
      return;
    }
    if (mode === 'youtube') {
      postYouTube('playVideo');
      return;
    }
    setStatus('Load a video first.', 'error');
  }

  function seek(position) {
    const value = Math.max(0, Number(position) || 0);
    if (mode === 'direct' && ui.video) {
      try {
        ui.video.currentTime = value;
      } catch (error) {
        /* ignore */
      }
      return;
    }
    if (mode === 'youtube') postYouTube('seekTo', [value, true]);
  }

  function setVolume(percent) {
    const value = Math.min(1, Math.max(0, Number(percent) / 100));
    if (ui.video && mode === 'direct') {
      ui.video.volume = value;
      ui.video.muted = value === 0;
      updateLabels();
    }
    if (ui.volume) ui.volume.value = String(Math.round(value * 100));
    if (mode === 'youtube') postYouTube('setVolume', [Math.round(value * 100)]);
  }

  function setMuted(muted) {
    if (mode === 'direct' && ui.video) {
      ui.video.muted = Boolean(muted);
      updateLabels();
    } else if (mode === 'youtube') {
      postYouTube(muted ? 'mute' : 'unMute');
      if (ui.mute) ui.mute.dataset.muted = muted ? 'true' : 'false';
    }
  }

  function setRate(rate) {
    const value = Number(rate) || 1;
    if (mode === 'direct' && ui.video) ui.video.playbackRate = value;
    if (mode === 'youtube') postYouTube('setPlaybackRate', [value]);
  }

  function postYouTube(func, args = []) {
    try {
      if (!ui.frame || !ui.frame.contentWindow) return;
      ui.frame.contentWindow.postMessage(
        JSON.stringify({ event: 'command', func, args }),
        'https://www.youtube-nocookie.com'
      );
    } catch (error) {
      /* the frame has not loaded yet */
    }
  }

  function applyYouTubeInfo(info) {
    ytHeard = true;
    if (ui.seek && info.duration) {
      ui.seek.max = String(Math.round(info.duration));
      if (!dragging) {
        ui.seek.value = String(Math.min(Math.round(info.currentTime || 0), Math.round(info.duration)));
      }
      ui.seek.disabled = false;
    }
    if (ui.elapsed) ui.elapsed.textContent = formatTime(info.currentTime);
    if (ui.duration && info.duration) ui.duration.textContent = formatTime(info.duration);
    if (ui.play && info.playerState !== undefined) {
      const playing = Number(info.playerState) === 1;
      ui.play.classList.toggle('playing', playing);
      ui.play.dataset.playing = playing ? 'true' : 'false';
      ui.play.setAttribute('aria-label', playing ? 'Pause video' : 'Play video');
    }
    if (current) {
      saveVideoState({ position: Number(info.currentTime) || 0, playing: Number(info.playerState) === 1 });
    }
  }

  function handleMessage(event) {
    if (!/^https:\/\/(www\.)?youtube(-nocookie)?\.com$/.test(event.origin)) return;
    if (ui.frame && event.source && event.source !== ui.frame.contentWindow) return;
    let data = event.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch (error) {
        return;
      }
    }
    if (!data || typeof data !== 'object') return;
    if (data.event === 'infoDelivery' && data.info) applyYouTubeInfo(data.info);
    if (data.event === 'onStateChange' && data.info !== undefined) applyYouTubeInfo({ playerState: data.info });
    if (data.event === 'onReady') setStatus('YouTube is ready.', 'ok');
    if (data.event === 'onError') {
      const message = youtubeErrorText(data.info);
      setStatus(message, 'error');
      onError({ code: Number(data.info), message });
    }
  }

  window.addEventListener('message', handleMessage);

  async function loadYouTube(videoId, title, { autoplay = true, position = 0 } = {}) {
    clearDirect();
    stopYouTube();
    onBeforePlay();
    const media = { videoId, url: `https://www.youtube.com/watch?v=${videoId}` };
    let start = Math.max(0, Number(position) || 0);
    if (resumeAllowed()) {
      const saved = await getPosition('videos', videoPositionKey(media));
      if (saved > 5 && !start) start = saved;
    }
    resumedAt = start;
    current = {
      kind: 'youtube',
      videoId,
      url: media.url,
      title: title || 'YouTube video',
      position: start,
      playing: Boolean(autoplay)
    };
    setSurface('youtube');
    startStateTimer();
    const embed = youtubeEmbedUrl(videoId, youtubeOrigin(), { autoplay, start: position });
    if (!embed) {
      setStatus('That YouTube link does not contain a usable video id.', 'error');
      return false;
    }
    ytHeard = false;
    if (start > 5) ui.frame.src = youtubeEmbedUrl(videoId, youtubeOrigin(), { autoplay, start });
    else ui.frame.src = embed;
    setStatus(start > 5 ? `Resumed at ${formatTime(start)}. Use Start over to begin again.` : 'Loading the YouTube embed…');
    clearTimeout(ytTimer);
    ytTimer = setTimeout(() => {
      if (mode === 'youtube' && !ytHeard) {
        setStatus(
          'The YouTube embed has not reported playback. If the video shows error 153, the Referer rule is missing or blocked. The embed’s own controls still work if the video plays.',
          'error'
        );
      }
    }, 8000);
    await rememberVideo({ kind: 'youtube', videoId, url: current.url, title: current.title });
    saveVideoState({ position, playing: Boolean(autoplay) });
    return true;
  }

  async function loadDirect(url, title, { autoplay = true, position = 0, localId = '' } = {}) {
    if (!ui.video) return false;
    stopYouTube();
    clearDirect();
    let start = Math.max(0, Number(position) || 0);
    if (!start && resumeAllowed()) {
      start = await getPosition('videos', videoPositionKey({ url, localId }));
      if (start <= 5) start = 0;
    }
    resumedAt = start;
    current = { kind: 'direct', url, localId, title: title || 'Video', position: start, playing: Boolean(autoplay) };
    setSurface('direct');
    startStateTimer();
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
    ui.video.load();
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
    if (ui.volume) ui.video.volume = Math.min(1, Math.max(0, Number(ui.volume.value) / 100));
    if (autoplay) {
      onBeforePlay();
      try {
        await ui.video.play();
      } catch (error) {
        setStatus('Chrome blocked automatic video playback. Press play.', 'error');
      }
    }
    setStatus(
      wanted > 5
        ? `Resumed “${title || 'video'}” at ${formatTime(wanted)}. Press Start over to begin again.`
        : title
          ? `Loaded “${title}”.`
          : 'Video loaded.',
      'ok'
    );
    if (localId) await rememberVideo({ kind: 'local', localId, title: current.title });
    else await rememberVideo({ kind: 'direct', url, title: current.title });
    saveVideoState({ position: wanted, playing: Boolean(autoplay) });
    return true;
  }

  /**
   * Load anything the user typed. Unknown links are checked with the worker's probe
   * route first, so a web page never pretends to be a video.
   */
  async function load(raw, { autoplay = true } = {}) {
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
      if (detected.videoId) return await loadYouTube(detected.videoId, detected.title, { autoplay });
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
        return await loadDirect(info.finalUrl || detected.url, info.title || detected.title, { autoplay });
      }
      return await loadDirect(detected.url, detected.title, { autoplay });
    } finally {
      busy = false;
    }
  }

  async function loadTrack(track, { autoplay = true, position = 0 } = {}) {
    const normalized = normalizeTrack(track);
    if (!normalized) {
      setStatus('That video entry can no longer be played.', 'error');
      return false;
    }
    if (normalized.kind === 'youtube') {
      return loadYouTube(normalized.videoId, normalized.title, { autoplay, position });
    }
    if (normalized.source === 'local') {
      return loadDirect('', normalized.title, { autoplay, position, localId: normalized.localId });
    }
    return loadDirect(normalized.url, normalized.title, { autoplay, position });
  }

  async function rememberVideo(entry) {
    try {
      const stored = await chrome.storage.local.get(VIDEO_LIBRARY_KEY);
      const library = Array.isArray(stored[VIDEO_LIBRARY_KEY]) ? stored[VIDEO_LIBRARY_KEY] : [];
      const key = `${entry.kind}:${entry.url || entry.localId}`;
      const next = [
        { ...entry, addedAt: Date.now() },
        ...library.filter((item) => `${item.kind}:${item.url || item.localId}` !== key)
      ].slice(0, 10);
      await chrome.storage.local.set({ [VIDEO_LIBRARY_KEY]: next });
      onChange(snapshot());
    } catch (error) {
      /* the library is a convenience */
    }
  }

  async function recentVideos() {
    try {
      const stored = await chrome.storage.local.get(VIDEO_LIBRARY_KEY);
      return Array.isArray(stored[VIDEO_LIBRARY_KEY]) ? stored[VIDEO_LIBRARY_KEY] : [];
    } catch (error) {
      return [];
    }
  }

  async function restore() {
    try {
      const stored = await chrome.storage.local.get(VIDEO_STATE_KEY);
      const state = stored[VIDEO_STATE_KEY];
      if (!state || !state.kind) return false;
      const options = { autoplay: false, position: Number(state.position) || 0 };
      if (state.kind === 'youtube' && state.videoId) {
        await loadYouTube(state.videoId, state.title, options);
      } else if ((state.kind === 'local' || state.localId) && state.localId) {
        await loadDirect('', state.title, { ...options, localId: state.localId });
      } else if (state.url) {
        await loadDirect(state.url, state.title, options);
      } else {
        return false;
      }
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
    resumedAt = 0;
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
      postYouTube('seekTo', [0, true]);
      postYouTube('playVideo');
      setStatus('Sent the video back to the beginning.', 'ok');
      return true;
    }
    return false;
  }

  async function resumeInfo() {
    const saved = await savedForCurrent();
    return saved > 5 ? { position: saved, label: formatTime(saved) } : null;
  }

  function snapshot() {
    return {
      mode,
      playing: mode === 'direct' && ui.video ? !ui.video.paused : Boolean(current && current.playing),
      position: mode === 'direct' && ui.video ? Number(ui.video.currentTime) || 0 : Number(current && current.position) || 0,
      kind: current ? current.kind : '',
      url: current ? current.url || '' : '',
      videoId: current ? current.videoId || '' : '',
      localId: current ? current.localId || '' : '',
      title: current ? current.title || '' : '',
      canPip: mode === 'direct'
    };
  }

  async function requestPictureInPicture() {
    if (mode !== 'direct' || !ui.video) {
      return {
        ok: false,
        error:
          'Picture-in-Picture only works for direct video files. YouTube keeps its own embed controls and does not allow it from here.'
      };
    }
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return { ok: true, active: false };
      }
      await ui.video.requestPictureInPicture();
      return { ok: true, active: true };
    } catch (error) {
      return { ok: false, error: 'This video cannot enter Picture-in-Picture right now.' };
    }
  }

  function clear() {
    stopStateTimer();
    clearDirect();
    stopYouTube();
    setSurface('');
    current = null;
    setStatus('Video closed.');
    try {
      chrome.storage.local.remove(VIDEO_STATE_KEY);
      chrome.storage.local.remove(MASTER);
    } catch (error) {
      /* ignore */
    }
    onChange(snapshot());
  }

  function destroy() {
    stopStateTimer();
    window.removeEventListener('message', handleMessage);
    clearDirect();
    stopYouTube();
  }

  if (ui.video) {
    for (const name of ['timeupdate', 'loadedmetadata', 'durationchange', 'play', 'pause', 'volumechange']) {
      ui.video.addEventListener(name, updateLabels);
    }
    ui.video.addEventListener('playing', () => {
      onBeforePlay();
      setStatus('Playing.', 'ok');
      if (current) saveVideoState({ playing: true, position: ui.video.currentTime });
    });
    ui.video.addEventListener('waiting', () => setStatus('Buffering…'));
    ui.video.addEventListener('pause', () => {
      if (current) saveVideoState({ position: ui.video.currentTime, playing: false });
    });
    ui.video.addEventListener('seeked', () => {
      if (current) saveVideoState({ position: ui.video.currentTime, playing: !ui.video.paused });
    });
    ui.video.addEventListener('error', () => {
      const message = describeMediaError(ui.video.error && ui.video.error.code, ui.video.src);
      setStatus(message, 'error');
      onError({ code: ui.video.error ? ui.video.error.code : 0, message });
    });
    ui.video.addEventListener('ended', () => {
      setStatus('Video finished.');
      if (current) saveVideoState({ playing: false, position: 0 });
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
      const muted = ui.video && mode === 'direct' ? ui.video.muted : ui.mute.dataset.muted === 'true';
      setMuted(!muted);
    });
  }
  if (ui.volume) {
    ui.volume.addEventListener('change', () => setVolume(Number(ui.volume.value) || 0));
  }
  if (ui.rate) {
    ui.rate.addEventListener('change', () => setRate(Number(ui.rate.value) || 1));
  }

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
