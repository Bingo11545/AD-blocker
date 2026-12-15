/**
 * FUTURE XY Screen Recorder - background side.
 *
 * The actual capture lives in an offscreen document (`recorder/offscreen.html`),
 * because an MV3 service worker has no MediaRecorder and a popup is destroyed the
 * moment it closes. This module is the bridge:
 *
 *   · creates / finds the offscreen document,
 *   · forwards popup commands to it,
 *   · persists every state transition it reports in chrome.storage.local,
 *   · saves the finished WebM with chrome.downloads and confirms the file exists.
 *
 * The stored state is the single source of truth a reopened popup reads, so a
 * recording survives closing the popup even though the popup owns no timer and no
 * media object.
 */

const FXY = globalThis.FXY;
const MSG = FXY.MSG;
const REC = FXY.RECORDER;

const OFFSCREEN_FILE = 'recorder/offscreen.html';
const OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_FILE);
const SAVE_TIMEOUT = 90_000;

const BLANK_STATE = {
  status: 'idle',
  pending: false,
  mode: REC.DEFAULT_OPTIONS.mode,
  quality: REC.DEFAULT_OPTIONS.quality,
  fps: REC.DEFAULT_OPTIONS.fps,
  mic: REC.DEFAULT_OPTIONS.mic,
  systemAudio: REC.DEFAULT_OPTIONS.systemAudio,
  mime: '',
  startedAt: 0,
  pausedAt: 0,
  pausedTotal: 0,
  elapsedMs: 0,
  size: 0,
  filename: '',
  path: '',
  downloadId: null,
  error: '',
  note: '',
  updatedAt: 0
};

function isOffscreenSender(sender) {
  return Boolean(
    sender &&
      sender.id === chrome.runtime.id &&
      !sender.tab &&
      String(sender.url || '').startsWith(OFFSCREEN_URL)
  );
}

function sanitizePatch(raw) {
  const patch = {};
  if (!raw || typeof raw !== 'object') return patch;
  if (REC.STATUSES.includes(raw.status)) patch.status = raw.status;
  if (typeof raw.pending === 'boolean') patch.pending = raw.pending;
  if (REC.MODES.includes(raw.mode)) patch.mode = raw.mode;
  if (REC.QUALITIES.includes(raw.quality)) patch.quality = raw.quality;
  if (Number(raw.fps) === 60 || Number(raw.fps) === 30) patch.fps = Number(raw.fps);
  if (typeof raw.mic === 'boolean') patch.mic = raw.mic;
  if (typeof raw.systemAudio === 'boolean') patch.systemAudio = raw.systemAudio;
  if (typeof raw.mime === 'string' && raw.mime.length < 160) patch.mime = raw.mime;
  for (const key of ['startedAt', 'pausedAt', 'pausedTotal', 'elapsedMs', 'size']) {
    const value = Number(raw[key]);
    if (Number.isFinite(value) && value >= 0) patch[key] = Math.round(value);
  }
  if (typeof raw.filename === 'string' && raw.filename.length < 220) patch.filename = raw.filename;
  if (typeof raw.path === 'string' && raw.path.length < 1024) patch.path = raw.path;
  if (Number.isFinite(Number(raw.downloadId)) && Number(raw.downloadId) > 0) {
    patch.downloadId = Number(raw.downloadId);
  }
  if (typeof raw.error === 'string') patch.error = raw.error.slice(0, 600);
  if (typeof raw.note === 'string') patch.note = raw.note.slice(0, 320);
  return patch;
}

async function readState() {
  try {
    const stored = await chrome.storage.local.get(REC.STATE_KEY);
    return { ...BLANK_STATE, ...(stored[REC.STATE_KEY] || {}) };
  } catch (error) {
    return { ...BLANK_STATE };
  }
}

async function writeState(patch) {
  const next = { ...(await readState()), ...patch, updatedAt: Date.now() };
  try {
    await chrome.storage.local.set({ [REC.STATE_KEY]: next });
  } catch (error) {
    console.error('[FUTURE XY] recorder state write failed', error);
  }
  return next;
}

// --------------------------------------------------------------- offscreen ----

async function offscreenAlive() {
  if (!chrome.offscreen || typeof chrome.runtime.getContexts !== 'function') return false;
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT']
    });
    return contexts.some((context) => String(context.documentUrl || '').startsWith(OFFSCREEN_URL));
  } catch (error) {
    return false;
  }
}

let creating = null;

export async function ensureOffscreen() {
  if (await offscreenAlive()) return true;
  if (!chrome.offscreen) {
    throw new Error(
      'This Chrome build cannot record in the background. Update Chrome to version 116 or newer.'
    );
  }
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_FILE,
        reasons: ['DISPLAY_MEDIA', 'USER_MEDIA'],
        justification:
          'Keeps a tab, window or screen recording running with MediaRecorder while the popup is closed.'
      })
      .catch((error) => {
        // Another caller may have created it between the check and here.
        if (!/single offscreen|already exists/i.test(String(error && error.message))) throw error;
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
  return offscreenAlive();
}

function askOffscreen(type, payload = {}, timeout = 15_000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(
      () => done({ ok: false, error: 'The recorder did not answer in time.' }),
      timeout
    );
    try {
      chrome.runtime.sendMessage({ type, target: 'offscreen', payload }, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          done({ ok: false, error: error.message || 'The recorder is not available.' });
          return;
        }
        done(response || { ok: false, error: 'The recorder returned an empty response.' });
      });
    } catch (error) {
      done({ ok: false, error: (error && error.message) || 'The recorder is not available.' });
    }
  });
}

// ------------------------------------------------------------------ public ----

function startOptions(payload = {}) {
  return {
    mode: REC.MODES.includes(payload.mode) ? payload.mode : REC.DEFAULT_OPTIONS.mode,
    quality: REC.QUALITIES.includes(payload.quality)
      ? payload.quality
      : REC.DEFAULT_OPTIONS.quality,
    fps: Number(payload.fps) === 60 ? 60 : 30,
    mic: payload.mic === true,
    systemAudio: payload.systemAudio !== false
  };
}

/**
 * Current state. A live offscreen session wins; otherwise the stored record is used,
 * and a record that claims to be recording without a recorder behind it is turned
 * into an honest failure instead of a frozen timer.
 */
export async function recorderStatus() {
  const stored = await readState();
  const alive = await offscreenAlive();

  if (alive) {
    const response = await askOffscreen(MSG.RECORDER_STATUS, {}, 5_000);
    if (response.ok) {
      if (response.state) {
        return { success: true, state: { ...stored, ...sanitizePatch(response.state) } };
      }
      return { success: true, state: stored };
    }
  }

  if (REC.ACTIVE.includes(stored.status) || stored.pending) {
    const next = await writeState({
      status: 'failed',
      pending: false,
      startedAt: 0,
      pausedAt: 0,
      pausedTotal: 0,
      note: '',
      error:
        'The recording stopped because its background recorder closed (for example when the extension was reloaded). Record again to create a new file.'
    });
    return { success: true, state: next };
  }

  if (stored.status === 'processing' && Date.now() - Number(stored.updatedAt || 0) > 180_000) {
    const next = await writeState({
      status: 'failed',
      note: '',
      error: 'Saving the recording did not finish. The file may be missing from your downloads.'
    });
    return { success: true, state: next };
  }

  return { success: true, state: stored };
}

export async function recorderStart(payload = {}) {
  const stored = await readState();
  if (REC.ACTIVE.includes(stored.status) || stored.pending) {
    return { success: false, error: 'A recording is already running. Stop it before starting another.' };
  }

  const options = startOptions(payload);
  await writeState({
    ...options,
    status: 'idle',
    pending: true,
    mime: '',
    startedAt: 0,
    pausedAt: 0,
    pausedTotal: 0,
    elapsedMs: 0,
    size: 0,
    filename: '',
    path: '',
    downloadId: null,
    error: '',
    note: 'Waiting for Chrome’s screen-sharing permission…'
  });

  try {
    await ensureOffscreen();
  } catch (error) {
    const message = (error && error.message) || 'The background recorder could not start.';
    await writeState({ pending: false, note: '', error: message });
    return { success: false, error: message };
  }

  const response = await askOffscreen(MSG.RECORDER_START, options, 20_000);
  if (!response.ok) {
    const message = response.error || 'The recording could not start.';
    await writeState({ pending: false, note: '', error: message });
    return { success: false, error: message };
  }
  return { success: true, state: await readState() };
}

async function forwardControl(type, failure) {
  if (!(await offscreenAlive())) {
    return { success: false, error: failure };
  }
  const response = await askOffscreen(type, {}, 15_000);
  if (!response.ok) return { success: false, error: response.error || failure };
  return { success: true, state: await readState() };
}

export async function recorderPause() {
  return forwardControl(MSG.RECORDER_PAUSE, 'There is no recording to pause.');
}

export async function recorderResume() {
  return forwardControl(MSG.RECORDER_RESUME, 'There is no paused recording to resume.');
}

export async function recorderStop() {
  const stored = await readState();
  if (!(await offscreenAlive())) {
    if (REC.ACTIVE.includes(stored.status) || stored.pending) {
      await writeState({
        status: 'failed',
        pending: false,
        note: '',
        error: 'There was no active recorder to stop.'
      });
    }
    return { success: true, state: await readState() };
  }
  const response = await askOffscreen(MSG.RECORDER_STOP, {}, 15_000);
  if (!response.ok) return { success: false, error: response.error || 'The recording could not stop.' };
  return { success: true, state: await readState() };
}

function basename(path) {
  return String(path || '').split(/[\\/]/).pop() || '';
}

function describeDownloadFailure(entry) {
  const reason = String((entry && entry.error) || '');
  if (/FILE_ACCESS_DENIED|ACCESS_DENIED/.test(reason)) {
    return 'Chrome could not write to your Downloads folder. Check the folder permissions.';
  }
  if (/FILE_NO_SPACE|NO_SPACE/.test(reason)) {
    return 'There is not enough free disk space to save the recording.';
  }
  if (/USER_CANCELED/.test(reason)) return 'The save was cancelled.';
  return reason ? `Chrome stopped the save (${reason}).` : 'Chrome could not finish saving the recording.';
}

async function waitForDownload(id, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const [entry] = await chrome.downloads.search({ id });
    if (!entry) return null;
    if (entry.state === 'complete' || entry.state === 'interrupted') return entry;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

/** Save a finished recording. Called by the offscreen engine only. */
async function saveFinishedRecording(payload) {
  const filename = String(payload.filename || '');
  const expected = new RegExp(`^${REC.FILE_PREFIX}\\d{8}-\\d{6}\\.webm$`);
  if (!expected.test(filename)) throw new Error('The recording filename was invalid.');

  const blobUrl = String(payload.blobUrl || '');
  if (!blobUrl.startsWith(`blob:${chrome.runtime.getURL('')}`)) {
    throw new Error('The recording data was not created by FUTURE XY.');
  }

  const size = Math.round(Number(payload.size) || 0);
  if (!(size > 0)) throw new Error('The recording was empty, so there was nothing to save.');
  const durationMs = Math.round(Number(payload.durationMs) || 0);

  await writeState({
    status: 'processing',
    pending: false,
    filename,
    size,
    elapsedMs: durationMs,
    path: '',
    downloadId: null,
    error: '',
    note: 'Saving the WebM file…'
  });

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: blobUrl,
      filename: `${REC.DOWNLOAD_DIR}/${filename}`,
      conflictAction: 'uniquify',
      saveAs: false
    });
  } catch (error) {
    const message = `Chrome could not save the recording: ${
      (error && error.message) || 'unknown download error'
    }`;
    await writeState({ status: 'failed', note: '', error: message });
    throw new Error(message);
  }

  if (!Number.isFinite(downloadId) || downloadId <= 0) {
    throw new Error('Chrome did not start the recording download.');
  }
  await writeState({ downloadId, note: 'Saving the WebM file…' });

  const entry = await waitForDownload(downloadId, SAVE_TIMEOUT);
  if (!entry) {
    const message =
      'Chrome did not finish saving the recording in time. Check your Downloads folder before recording again.';
    await writeState({ status: 'failed', note: '', error: message });
    throw new Error(message);
  }

  if (entry.state === 'complete' && entry.exists !== false) {
    const path = String(entry.filename || '');
    const finalName = basename(path) || filename;
    await writeState({
      status: 'saved',
      filename: finalName,
      path,
      size: Math.round(Number(entry.fileSize) || size),
      downloadId,
      error: '',
      note: `Saved to ${path}`
    });
    return { saved: true, path, downloadId };
  }

  const message = describeDownloadFailure(entry);
  await writeState({ status: 'failed', note: '', error: message });
  throw new Error(message);
}

// ------------------------------------------------------------ saved files ----

function summarize(entry) {
  const path = String(entry.filename || '');
  return {
    downloadId: entry.id,
    filename: basename(path) || 'recording.webm',
    path,
    size: Math.max(0, Math.round(Number(entry.fileSize) || Number(entry.totalBytes) || 0)),
    savedAt: Number(entry.endTime ? Date.parse(entry.endTime) : entry.startTime ? Date.parse(entry.startTime) : 0) || 0,
    exists: entry.exists !== false
  };
}

export async function recorderList(limit = 12) {
  const items = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 200 });
  const recordings = items
    .filter((entry) => String(entry.filename || '').includes(REC.FILE_PREFIX))
    .filter((entry) => entry.state === 'complete')
    .slice(0, Math.min(Math.max(Number(limit) || 12, 1), 50))
    .map(summarize);
  return { success: true, items: recordings };
}

async function findRecording(id) {
  const downloadId = Number(id);
  if (!Number.isFinite(downloadId) || downloadId <= 0) {
    throw new Error('That recording is not known.');
  }
  const [entry] = await chrome.downloads.search({ id: downloadId });
  if (!entry) throw new Error('That recording is no longer in Chrome’s download list.');
  if (entry.exists === false) {
    throw new Error('The saved recording is no longer on disk. It may have been moved or deleted.');
  }
  return entry;
}

export async function recorderOpenFile(id) {
  const entry = await findRecording(id);
  await chrome.downloads.open(entry.id);
  return { success: true, opened: entry.id };
}

export async function recorderShowFolder(id) {
  const entry = await findRecording(id);
  chrome.downloads.show(entry.id);
  return { success: true, shown: entry.id };
}

// ------------------------------------------------------------- state input ----

/**
 * The offscreen document cannot use chrome.storage, so it reports every transition
 * here. Only the recorder engine is accepted as a sender.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  if (message.type === MSG.RECORDER_STATE) {
    if (!isOffscreenSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized request.' });
      return false;
    }
    writeState(sanitizePatch(message.payload)).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === MSG.RECORDER_BLOB) {
    if (!isOffscreenSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized request.' });
      return false;
    }
    saveFinishedRecording(message.payload || {})
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: (error && error.message) || 'Save failed.' }));
    return true;
  }

  return false;
});
