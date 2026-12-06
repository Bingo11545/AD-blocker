/**
 * FUTURE XY Screen Recorder engine (offscreen document).
 *
 * This is the only place a recording exists. Chrome's `chrome.offscreen` API is the
 * documented way to keep a `getDisplayMedia` capture alive after the popup closes:
 * a service worker cannot use MediaRecorder and a popup is destroyed on close.
 *
 * The engine:
 *   · asks Chrome for the capture surface (tab, window or screen),
 *   · mixes the optional microphone with any shared audio through one AudioContext,
 *   · records WebM with MediaRecorder and a 1 s timeslice,
 *   · reports every state transition to the service worker, which stores it,
 *   · hands the finished Blob to the service worker as a blob URL for saving.
 *
 * Offscreen documents may only use chrome.runtime, so all persistence and all file
 * writing happens in the worker; this module never touches chrome.storage or
 * chrome.downloads.
 */

const FXY = globalThis.FXY;
if (!FXY) {
  throw new Error('FUTURE XY constants missing in the recorder engine.');
}

const MSG = FXY.MSG;
const REC = FXY.RECORDER;

const MIME_CANDIDATES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm'
];

const BITRATES = { '1080': 6_000_000, '720': 4_000_000, '480': 2_200_000, native: 8_000_000 };

/** Live engine state. Mirrored to the worker on every transition. */
const live = {
  status: 'idle',
  pending: false,
  mode: 'browser',
  quality: '720',
  fps: 30,
  mic: false,
  systemAudio: true,
  mime: '',
  startedAt: 0,
  pausedAt: 0,
  pausedTotal: 0,
  elapsedMs: 0,
  size: 0,
  filename: '',
  error: '',
  note: ''
};

/** The in-flight capture: media objects, never serialised. */
let session = null;
let pendingStart = false;

// ---------------------------------------------------------------- helpers ----

function pickMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch (error) {
      /* keep probing */
    }
  }
  return '';
}

function elapsedMs() {
  if (!live.startedAt) return Math.max(0, Number(live.elapsedMs) || 0);
  if (live.status !== 'recording' && live.status !== 'paused') {
    return Math.max(0, Number(live.elapsedMs) || 0);
  }
  const now = Date.now();
  const pausedFor = live.status === 'paused' ? now - (live.pausedAt || now) : 0;
  return Math.max(0, now - live.startedAt - (Number(live.pausedTotal) || 0) - pausedFor);
}

/** Send the whole snapshot to the worker, which is the only writer of storage. */
function report(patch = {}) {
  Object.assign(live, patch);
  live.elapsedMs = elapsedMs();
  try {
    chrome.runtime.sendMessage(
      { type: MSG.RECORDER_STATE, payload: { ...live } },
      () => {
        // The worker may be asleep mid-start; the next report carries the same data.
        void chrome.runtime.lastError;
      }
    );
  } catch (error) {
    /* worker unavailable: the next report retries */
  }
  return { ...live };
}

function liveSnapshot() {
  if (!session && !pendingStart) return null;
  return { ...live, elapsedMs: elapsedMs() };
}

function captureError(error) {
  const name = error && error.name;
  if (name === 'NotAllowedError') {
    return 'Screen sharing was cancelled or blocked. Press Record to try again.';
  }
  if (name === 'NotReadableError') {
    return 'Chrome could not read the selected surface. Close other capture apps and try again.';
  }
  if (name === 'AbortError') return 'Chrome cancelled the screen capture request. Try again.';
  return (error && error.message) || 'Screen capture could not start.';
}

function timestampName(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${REC.FILE_PREFIX}${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(
    date.getDate()
  )}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.webm`;
}

function release(s) {
  if (!s) return;
  try {
    if (s.display) s.display.getTracks().forEach((track) => track.stop());
  } catch (error) {
    /* already released */
  }
  try {
    if (s.mic) s.mic.getTracks().forEach((track) => track.stop());
  } catch (error) {
    /* already released */
  }
  try {
    if (s.audioContext && s.audioContext.state !== 'closed') s.audioContext.close();
  } catch (error) {
    /* already closed */
  }
  s.display = null;
  s.mic = null;
  s.audioContext = null;
}

// ---------------------------------------------------------------- capture ----

function buildVideoConstraints(options) {
  const fps = Number(options.fps) === 60 ? 60 : 30;
  const constraints = { frameRate: { ideal: fps, max: fps } };
  if (options.quality !== 'native') {
    const height = Number(options.quality) || 720;
    constraints.height = { ideal: height };
    constraints.width = { ideal: Math.round((height * 16) / 9) };
  }
  return constraints;
}

async function requestDisplayStream(options) {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    throw new Error('This Chrome build does not expose screen capture.');
  }
  const video = buildVideoConstraints(options);
  const hints = {
    video,
    audio: options.systemAudio
      ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      : false,
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    monitorTypeSurfaces: 'include',
    displaySurface:
      options.mode === 'browser' ? 'browser' : options.mode === 'window' ? 'window' : 'monitor'
  };
  try {
    return await navigator.mediaDevices.getDisplayMedia(hints);
  } catch (error) {
    if (error && error.name === 'TypeError') {
      // Older Chrome builds reject the newer hint members; retry with the basics.
      return navigator.mediaDevices.getDisplayMedia({
        video,
        audio: Boolean(options.systemAudio)
      });
    }
    throw error;
  }
}

function createRecorder(stream, mime, bitrate) {
  try {
    return new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate });
  } catch (error) {
    // A codec/number combination the browser advertises but rejects at runtime.
    return new MediaRecorder(stream, { videoBitsPerSecond: bitrate });
  }
}

async function start(options) {
  if (session || pendingStart) {
    return { ok: false, error: 'A recording is already in progress.' };
  }
  pendingStart = true;
  Object.assign(live, options, {
    status: 'idle',
    pending: true,
    mime: '',
    startedAt: 0,
    pausedAt: 0,
    pausedTotal: 0,
    elapsedMs: 0,
    size: 0,
    filename: '',
    error: '',
    note: 'Waiting for Chrome’s screen-sharing permission…'
  });
  report();

  let display;
  try {
    display = await requestDisplayStream(options);
  } catch (error) {
    pendingStart = false;
    const message = captureError(error);
    report({ pending: false, status: 'idle', note: '', error: message });
    return { ok: false, error: message };
  }

  pendingStart = false;
  session = {
    display,
    mic: null,
    audioContext: null,
    recorder: null,
    chunks: [],
    mime: '',
    startedAt: 0,
    pausedAt: 0,
    pausedTotal: 0,
    stopping: false,
    finalized: false,
    stopElapsed: 0,
    reason: ''
  };
  const current = session;

  let mic = null;
  let micNote = '';
  if (options.mic) {
    try {
      mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      current.mic = mic;
    } catch (error) {
      micNote = 'Microphone access was denied, so this recording has no voice track.';
    }
  }

  const combined = new MediaStream(display.getVideoTracks());
  const displayAudio = display.getAudioTracks();
  try {
    if (mic && mic.getAudioTracks().length) {
      const audioContext = new AudioContext();
      current.audioContext = audioContext;
      const destination = audioContext.createMediaStreamDestination();
      if (displayAudio.length) {
        audioContext
          .createMediaStreamSource(new MediaStream(displayAudio))
          .connect(destination);
      }
      audioContext.createMediaStreamSource(mic).connect(destination);
      destination.stream.getAudioTracks().forEach((track) => combined.addTrack(track));
    } else {
      displayAudio.forEach((track) => combined.addTrack(track));
    }

    const mime = pickMime();
    if (!mime) throw new Error('This Chrome build cannot record WebM with MediaRecorder.');
    current.mime = mime;

    const recorder = createRecorder(combined, mime, BITRATES[options.quality] || BITRATES['720']);
    current.recorder = recorder;

    recorder.addEventListener('dataavailable', (event) => {
      if (event.data && event.data.size > 0) current.chunks.push(event.data);
    });
    recorder.addEventListener('error', () => {
      report({
        status: 'failed',
        pending: false,
        note: '',
        error: 'The recorder stopped because of a MediaRecorder error.'
      });
      finish(current);
    });
    recorder.addEventListener('stop', () => finish(current));

    // Chrome's own "Stop sharing" bar ends the video track without telling us.
    combined.getVideoTracks().forEach((track) => {
      track.addEventListener('ended', () => {
        if (session === current && current.recorder && current.recorder.state !== 'inactive') {
          stop('sharing-ended');
        }
      });
    });

    recorder.start(1000);
    current.startedAt = Date.now();
    report({
      status: 'recording',
      pending: false,
      mime,
      startedAt: current.startedAt,
      pausedAt: 0,
      pausedTotal: 0,
      elapsedMs: 0,
      size: 0,
      note: micNote,
      error: ''
    });
    return { ok: true };
  } catch (error) {
    release(current);
    if (session === current) session = null;
    const message = captureError(error);
    report({ status: 'failed', pending: false, note: '', error: message });
    return { ok: false, error: message };
  }
}

async function pause() {
  const current = session;
  if (!current || !current.recorder || current.recorder.state !== 'recording') {
    return { ok: false, error: 'There is no recording to pause.' };
  }
  try {
    current.recorder.pause();
  } catch (error) {
    return { ok: false, error: 'This recording could not be paused.' };
  }
  current.pausedAt = Date.now();
  report({ status: 'paused', pausedAt: current.pausedAt, note: 'Recording paused.' });
  return { ok: true };
}

async function resume() {
  const current = session;
  if (!current || !current.recorder || current.recorder.state !== 'paused') {
    return { ok: false, error: 'This recording is not paused.' };
  }
  try {
    current.recorder.resume();
  } catch (error) {
    return { ok: false, error: 'This recording could not be resumed.' };
  }
  current.pausedTotal += Date.now() - (current.pausedAt || Date.now());
  current.pausedAt = 0;
  report({
    status: 'recording',
    pausedAt: 0,
    pausedTotal: current.pausedTotal,
    note: 'Recording resumed.'
  });
  return { ok: true };
}

async function stop(reason = 'user') {
  const current = session;
  if (!current) return { ok: true };
  if (current.stopping) return { ok: true };
  current.stopping = true;
  current.reason = reason;
  current.stopElapsed = elapsedMs();
  report({
    status: 'stopping',
    pending: false,
    elapsedMs: current.stopElapsed,
    note:
      reason === 'sharing-ended'
        ? 'Screen sharing ended in Chrome, so the recording is finishing.'
        : 'Finishing the recording…'
  });
  try {
    if (current.recorder && current.recorder.state !== 'inactive') current.recorder.stop();
    else finish(current);
  } catch (error) {
    finish(current);
  }
  return { ok: true };
}

/** Finalise the WebM, then hand it to the worker for saving. */
async function finish(current) {
  if (!current || current.finalized) return;
  current.finalized = true;

  const chunks = current.chunks.slice();
  const durationMs = Math.round(
    Number.isFinite(current.stopElapsed) && current.stopElapsed > 0
      ? current.stopElapsed
      : elapsedMs()
  );
  const mime = current.mime || 'video/webm';
  release(current);
  if (session === current) session = null;

  if (!chunks.length) {
    report({
      status: 'failed',
      pending: false,
      size: 0,
      note: '',
      error: 'Nothing was recorded, so there was no file to save.'
    });
    return;
  }

  const blob = new Blob(chunks, { type: mime.split(';')[0] || 'video/webm' });
  const filename = timestampName();
  report({
    status: 'processing',
    pending: false,
    size: blob.size,
    filename,
    elapsedMs: durationMs,
    note: 'Saving the WebM file…',
    error: ''
  });

  const url = URL.createObjectURL(blob);
  let response = null;
  try {
    response = await sendToWorker(
      {
        type: MSG.RECORDER_BLOB,
        payload: { blobUrl: url, filename, size: blob.size, durationMs }
      },
      150_000
    );
  } catch (error) {
    response = { ok: false, error: error && error.message };
  } finally {
    // The worker only needs the URL until the download has started.
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch (error) {
        /* already revoked */
      }
    }, 60_000);
  }

  if (!response || response.ok === false) {
    report({
      status: 'failed',
      note: '',
      error:
        (response && response.error) ||
        'Chrome did not accept the recording for saving. Try recording again.'
    });
  }
}

function sendToWorker(message, timeout) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(
      () => done({ ok: false, error: 'The download manager did not answer in time.' }),
      timeout
    );
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          if (/message port closed|receiving end does not exist/i.test(error.message || '')) {
            done({ ok: false, error: 'The background worker was unavailable while saving.' });
            return;
          }
          reject(new Error(error.message || 'The recording could not be saved.'));
          return;
        }
        done(response || { ok: false, error: 'The download manager returned an empty response.' });
      });
    } catch (error) {
      reject(error);
    }
  });
}

// --------------------------------------------------------------- messaging ----

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;
  const payload = message.payload || {};
  const respond = (value) => {
    try {
      sendResponse(value);
    } catch (error) {
      /* the asking page has gone */
    }
  };

  if (message.type === MSG.RECORDER_STATUS) {
    respond({ ok: true, state: liveSnapshot() });
    return false;
  }
  if (message.type === MSG.RECORDER_START) {
    // Accept immediately: Chrome's picker can stay open for minutes and the worker
    // must not hold a pending response for that long.
    if (session || pendingStart) {
      respond({ ok: false, error: 'A recording is already in progress.' });
      return false;
    }
    start(payload).catch((error) => {
      report({
        status: 'idle',
        pending: false,
        note: '',
        error: (error && error.message) || 'The recording could not start.'
      });
    });
    respond({ ok: true, accepted: true });
    return false;
  }
  if (message.type === MSG.RECORDER_PAUSE) {
    pause().then(respond);
    return true;
  }
  if (message.type === MSG.RECORDER_RESUME) {
    resume().then(respond);
    return true;
  }
  if (message.type === MSG.RECORDER_STOP) {
    stop('user').then(respond);
    return true;
  }
  return false;
});
