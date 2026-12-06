/**
 * Shared Screen Recorder controls.
 *
 * Both the popup and the full recorder page use this module, so there is exactly one
 * state machine on screen and one set of messages to the background recorder. The
 * popup never owns the capture: closing it only destroys this controller, while the
 * offscreen engine keeps recording and the worker keeps the persisted state.
 */
import { sendRequest } from './messaging.js';

const FXY = globalThis.FXY;
const MSG = FXY.MSG;
const REC = FXY.RECORDER;

const LABELS = {
  idle: 'Idle',
  recording: 'Recording',
  paused: 'Paused',
  stopping: 'Stopping',
  processing: 'Processing',
  saved: 'Saved',
  failed: 'Failed'
};

const IDLE_HINT = 'Ready. Chrome will ask which surface to share.';

export function formatClock(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

/** Elapsed time computed from the recording's own timestamps, never from a popup timer. */
export function elapsedFor(state) {
  if (!state || !Number(state.startedAt)) return Math.max(0, Number(state && state.elapsedMs) || 0);
  if (state.status !== 'recording' && state.status !== 'paused') {
    return Math.max(0, Number(state.elapsedMs) || 0);
  }
  const now = Date.now();
  const pausedFor = state.status === 'paused' ? now - (Number(state.pausedAt) || now) : 0;
  return Math.max(
    0,
    now - Number(state.startedAt) - (Number(state.pausedTotal) || 0) - pausedFor
  );
}

function basename(path) {
  return String(path || '').split(/[\\/]/).pop() || '';
}

/**
 * @param {object} ui element map:
 *   dot, state, timer, mode, mic, systemAudio, quality, fps,
 *   start, pause, resume, stop, status, saved, file, openFile, showFolder
 * @param {{onToast?: (message: string, kind?: string) => void, onChange?: Function}} options
 */
export function createRecordingControls(ui, options = {}) {
  const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};

  let current = null;
  let busy = false;
  let ticker = null;

  function setStatus(text, kind = '') {
    if (!ui.status) return;
    ui.status.textContent = text;
    ui.status.classList.toggle('error', kind === 'error');
    ui.status.classList.toggle('ok', kind === 'ok');
  }

  function paintTimer() {
    if (ui.timer) ui.timer.textContent = formatClock(elapsedFor(current));
  }

  function ensureTicker() {
    const running = Boolean(current && (current.status === 'recording' || current.status === 'paused'));
    if (running && !ticker) ticker = setInterval(paintTimer, 250);
    if (!running && ticker) {
      clearInterval(ticker);
      ticker = null;
    }
    paintTimer();
  }

  function render() {
    const state = current || { status: 'idle' };
    const status = REC.STATUSES.includes(state.status) ? state.status : 'idle';
    const pending = Boolean(state.pending);
    const active = REC.ACTIVE.includes(status);
    const recording = status === 'recording';
    const paused = status === 'paused';
    const finishing = status === 'stopping' || status === 'processing';
    // Only a transient command locks everything. A running recording must keep Pause
    // and Stop usable; the option fields are what gets frozen.

    if (ui.dot) {
      ui.dot.classList.toggle('on', recording);
      ui.dot.classList.toggle('paused', paused);
    }
    if (ui.state) {
      ui.state.textContent =
        pending && status === 'idle' ? 'Starting' : LABELS[status] || 'Idle';
    }

    if (ui.start) {
      ui.start.disabled = busy || active || pending;
      ui.start.textContent = status === 'saved' || status === 'failed' ? 'Record again' : 'Record';
    }
    if (ui.pause) ui.pause.disabled = busy || !recording;
    if (ui.resume) ui.resume.disabled = busy || !paused;
    if (ui.stop) ui.stop.disabled = busy || !(recording || paused);

    const optionsLocked = busy || active || pending;
    for (const control of [ui.mode, ui.mic, ui.systemAudio, ui.quality, ui.fps]) {
      if (!control) continue;
      control.disabled = optionsLocked;
    }

    if (ui.mic) ui.mic.setAttribute('aria-checked', state.mic ? 'true' : 'false');
    if (ui.systemAudio) {
      ui.systemAudio.setAttribute('aria-checked', state.systemAudio === false ? 'false' : 'true');
    }

    // Message order matters for an honest UI: an error beats a hint, a hint beats the
    // generic "ready" line, and nothing is invented when no state exists yet.
    const hint = String(state.note || '').trim();
    const error = String(state.error || '').trim();
    if (error) setStatus(error, 'error');
    else if (status === 'saved') {
      setStatus(
        state.path ? `Saved to ${state.path}` : 'Recording saved to your Downloads folder.',
        'ok'
      );
    } else if (status === 'processing') setStatus('Finalising the WebM file…');
    else if (status === 'stopping') setStatus('Finishing the recording…');
    else if (hint) setStatus(hint);
    else if (pending) setStatus('Waiting for Chrome’s screen-sharing permission…');
    else if (recording) setStatus('Recording. Press Pause or Stop when you are done.');
    else if (paused) setStatus('Recording paused. Press Resume or Stop.');
    else if (finishing) setStatus('Working…');
    else setStatus(IDLE_HINT);

    const saved = status === 'saved' && Boolean(state.path || state.filename || state.downloadId);
    if (ui.saved) ui.saved.classList.toggle('hidden', !saved);
    if (saved && ui.file) {
      ui.file.textContent = state.path || state.filename;
      ui.file.title = state.path || state.filename || '';
    }
    if (ui.openFile) ui.openFile.disabled = !saved || !state.downloadId;
    if (ui.showFolder) ui.showFolder.disabled = !saved || !state.downloadId;

    ensureTicker();
    onChange(state);
  }

  function apply(state) {
    if (!state || typeof state !== 'object') return;
    current = {
      ...(current || {}),
      ...state,
      status: REC.STATUSES.includes(state.status) ? state.status : 'idle'
    };
    render();
  }

  async function refresh() {
    const response = await sendRequest(MSG.RECORDER_STATUS, {}, { timeout: 10_000 });
    if (response.success && response.state) {
      apply(response.state);
      return response.state;
    }
    if (!response.success) setStatus(response.error || 'The recorder is unavailable.', 'error');
    return null;
  }

  function readOptions() {
    return {
      mode: ui.mode && REC.MODES.includes(ui.mode.value) ? ui.mode.value : 'browser',
      quality:
        ui.quality && REC.QUALITIES.includes(ui.quality.value) ? ui.quality.value : '720',
      fps: ui.fps && Number(ui.fps.value) === 60 ? 60 : 30,
      mic: Boolean(current && current.mic),
      systemAudio: !current || current.systemAudio !== false
    };
  }

  /**
   * The microphone permission can only be granted from a visible extension page, so
   * the popup asks for it (and immediately releases the track) before the offscreen
   * recorder starts. If it is refused the recording still runs, honestly without a
   * voice track.
   */
  async function primeMicrophone() {
    try {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
    } catch (error) {
      onToast('Microphone access was not granted, so the recording will have no voice track.', 'error');
    }
  }

  async function start() {
    if (busy) return;
    busy = true;
    render();
    const request = readOptions();
    if (request.mic) await primeMicrophone();
    const response = await sendRequest(MSG.RECORDER_START, request, { timeout: 45_000 });
    busy = false;
    if (!response.success) {
      setStatus(response.error || 'The recording could not start.', 'error');
      onToast(response.error || 'The recording could not start.', 'error');
    }
    await refresh();
  }

  async function command(type, label) {
    if (busy) return;
    busy = true;
    render();
    const response = await sendRequest(type, {}, { timeout: 20_000 });
    busy = false;
    if (!response.success) {
      onToast(response.error || label, 'error');
      setStatus(response.error || label, 'error');
    }
    await refresh();
  }

  async function openSaved(kind) {
    const downloadId = current && current.downloadId;
    if (!downloadId) {
      onToast('There is no saved recording to open yet.', 'error');
      return;
    }
    const type = kind === 'folder' ? MSG.RECORDER_SHOW_FOLDER : MSG.RECORDER_OPEN_FILE;
    const response = await sendRequest(type, { downloadId }, { timeout: 15_000 });
    if (!response.success) {
      onToast(response.error || 'That recording could not be opened.', 'error');
    }
  }

  if (ui.mode) {
    ui.mode.addEventListener('change', () => {
      if (current) current.mode = ui.mode.value;
    });
  }
  if (ui.mic) {
    ui.mic.addEventListener('click', () => {
      if (ui.mic.disabled) return;
      const next = !(current && current.mic);
      current = { ...(current || { status: 'idle' }), mic: next };
      render();
    });
  }
  if (ui.systemAudio) {
    ui.systemAudio.addEventListener('click', () => {
      if (ui.systemAudio.disabled) return;
      const next = current && current.systemAudio === false;
      current = { ...(current || { status: 'idle' }), systemAudio: next };
      render();
    });
  }
  if (ui.start) ui.start.addEventListener('click', () => start());
  if (ui.pause) {
    ui.pause.addEventListener('click', () =>
      command(MSG.RECORDER_PAUSE, 'The recording could not be paused.')
    );
  }
  if (ui.resume) {
    ui.resume.addEventListener('click', () =>
      command(MSG.RECORDER_RESUME, 'The recording could not be resumed.')
    );
  }
  if (ui.stop) {
    ui.stop.addEventListener('click', () =>
      command(MSG.RECORDER_STOP, 'The recording could not stop.')
    );
  }
  if (ui.openFile) ui.openFile.addEventListener('click', () => openSaved('file'));
  if (ui.showFolder) ui.showFolder.addEventListener('click', () => openSaved('folder'));

  // The worker persists every transition; this is what makes a reopened popup show the
  // live recording immediately, without polling a port that no longer exists.
  if (globalThis.chrome && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[REC.STATE_KEY]) return;
      const next = changes[REC.STATE_KEY].newValue;
      if (next && typeof next === 'object') apply(next);
    });
  }

  render();
  refresh();

  return {
    refresh,
    get state() {
      return current;
    }
  };
}

/**
 * Saved recordings list, read from Chrome's real download list (no separate index
 * that could disagree with the files on disk).
 */
export function createRecordingsList(ui, options = {}) {
  const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};
  let loading = false;

  function empty(text) {
    if (!ui.list) return;
    ui.list.textContent = '';
    const li = document.createElement('li');
    li.className = 'job-empty';
    li.textContent = text;
    ui.list.append(li);
  }

  function row(item) {
    const li = document.createElement('li');
    li.className = 'job-row';

    const name = document.createElement('span');
    name.className = 'job-name';
    name.textContent = item.filename;
    name.title = item.path;

    const meta = document.createElement('span');
    meta.className = 'job-meta';
    const when = item.savedAt ? new Date(item.savedAt).toLocaleString() : 'Saved';
    meta.textContent = `${formatBytes(item.size)} · ${when}`;

    const actions = document.createElement('div');
    actions.className = 'job-actions';

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'btn small';
    open.textContent = 'Open';
    open.disabled = item.exists === false;
    open.addEventListener('click', async () => {
      const response = await sendRequest(
        MSG.RECORDER_OPEN_FILE,
        { downloadId: item.downloadId },
        { timeout: 15_000 }
      );
      if (!response.success) onToast(response.error || 'That recording could not be opened.', 'error');
    });

    const folder = document.createElement('button');
    folder.type = 'button';
    folder.className = 'btn small ghost';
    folder.textContent = 'Folder';
    folder.disabled = item.exists === false;
    folder.addEventListener('click', async () => {
      const response = await sendRequest(
        MSG.RECORDER_SHOW_FOLDER,
        { downloadId: item.downloadId },
        { timeout: 15_000 }
      );
      if (!response.success) onToast(response.error || 'That folder could not be opened.', 'error');
    });

    actions.append(open, folder);
    li.append(name, meta, actions);
    return li;
  }

  async function refresh() {
    if (!ui.list || loading) return;
    loading = true;
    if (ui.note) ui.note.textContent = 'Reading saved recordings…';
    const response = await sendRequest(MSG.RECORDER_LIST, { limit: 12 }, { timeout: 15_000 });
    loading = false;
    if (!response.success) {
      if (ui.note) ui.note.textContent = response.error || 'Saved recordings could not be read.';
      empty('Recording list unavailable.');
      return;
    }
    const items = Array.isArray(response.items) ? response.items : [];
    ui.list.textContent = '';
    if (!items.length) {
      empty('No recordings saved yet. Record something and it will appear here.');
    } else {
      for (const item of items) ui.list.append(row(item));
    }
    if (ui.count) ui.count.textContent = `${items.length} saved`;
    if (ui.note) {
      ui.note.textContent = items.length
        ? `Newest first · ${REC.DOWNLOAD_DIR}\\`
        : 'Recordings are saved to your Downloads folder.';
    }
  }

  return { refresh };
}
