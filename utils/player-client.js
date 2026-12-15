/**
 * Shared Media Player controls.
 *
 * The popup, the full player page and the mini window all use this module, so there
 * is one state machine, one set of commands and one rendering rule on every surface.
 * None of them owns the audio: the offscreen engine does, and every control here is a
 * real message to it.
 */
import { sendRequest } from './messaging.js';
import {
  classifySource,
  formatTime,
  createTrackId,
  normalizePlayerSettings,
  normalizeTrack
} from '../player/media-model.js';
import { getPosition, savePosition, clearPosition } from './positions.js';

const FXY = globalThis.FXY;
const MSG = FXY.MSG;
const PLAYER = FXY.PLAYER;

// ------------------------------------------------------------ local files ----\n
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

/** Store a picked file locally and return the track that points at it. */
export async function storeLocalFile(file) {
  if (!file) throw new Error('No file was chosen.');
  const name = String(file.name || 'Local audio');
  const type = String(file.type || '');
  const isVideo = type.startsWith('video/') || /\.(mp4|webm|m4v|mov|ogv|mkv)$/i.test(name);
  const isAudio = type.startsWith('audio/') || /\.(mp3|m4a|aac|opus|ogg|wav|flac)$/i.test(name);
  if (!isAudio && !isVideo) {
    throw new Error('Choose an audio file (MP3, M4A, OGG, WAV, FLAC) or a video file (MP4, WebM).');
  }
  if (file.size > 400 * 1024 * 1024) {
    throw new Error('That file is larger than 400 MB. Choose a smaller file.');
  }

  const localId = createTrackId();
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PLAYER.DB_STORE, 'readwrite');
      tx.objectStore(PLAYER.DB_STORE).put(file, localId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('The file could not be stored.'));
    });
  } finally {
    db.close();
  }

  return normalizeTrack({
    id: `local-${localId}`,
    source: 'local',
    kind: isVideo ? 'video' : 'audio',
    localId,
    title: name.replace(/\.[a-z0-9]{2,5}$/i, '') || name,
    artist: 'Local file',
    duration: 0,
    addedAt: Date.now()
  });
}

export async function deleteLocalFile(localId) {
  if (!localId) return;
  const db = await openDb();
  try {
    await new Promise((resolve) => {
      const tx = db.transaction(PLAYER.DB_STORE, 'readwrite');
      tx.objectStore(PLAYER.DB_STORE).delete(localId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------- state ----\n
export function connectSurface() {
  let port = null;
  function connect() {
    if (!globalThis.chrome || !chrome.runtime || !chrome.runtime.id) return;
    try {
      port = chrome.runtime.connect({ name: 'fxy-player-surface' });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        port = null;
        // Reconnect while the surface stays open, so "play only when the player is
        // open" keeps working after a worker restart.
        setTimeout(connect, 1500);
      });
    } catch (error) {
      port = null;
    }
  }
  connect();
  return {
    close() {
      try {
        if (port) port.disconnect();
      } catch (error) {
        /* already closed */
      }
      port = null;
    }
  };
}

function artworkUrl(value) {
  return /^https:\/\//i.test(String(value || '')) ? String(value) : '';
}

function setText(node, text) {
  if (node) node.textContent = text;
}

/**
 * @param {object} ui map of elements: title, subtitle, artwork, seek, seekFill,
 *   elapsed, duration, play, prev, next, mute, volume, rate, repeat, shuffle, status
 * @param {{onState?:Function, onSettings?:Function, onToast?:Function}} options
 */
export function createPlayerController(ui, options = {}) {
  const onState = typeof options.onState === 'function' ? options.onState : () => {};
  const onSettings = typeof options.onSettings === 'function' ? options.onSettings : () => {};
  const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};
  const onSavedPosition =
    typeof options.onSavedPosition === 'function' ? options.onSavedPosition : () => {};

  let state = null;
  let settings = null;
  let busy = false;
  let dragging = false;
  let disconnected = false;

  function setStatus(text, kind = '') {
    if (!ui.status) return;
    ui.status.textContent = text;
    ui.status.classList.toggle('error', kind === 'error');
    ui.status.classList.toggle('ok', kind === 'ok');
  }

  function paint() {
    const current = state && state.current;
    setText(ui.title, current ? current.title : 'Nothing playing');
    if (ui.subtitle) {
      if (!current) {
        setText(ui.subtitle, state && state.queue.length ? `${state.queue.length} tracks in the list` : 'Add a track to start');
      } else {
        const parts = [];
        if (current.artist) parts.push(current.artist);
        parts.push(current.source === 'local' ? 'Local file' : current.kind === 'youtube' ? 'YouTube' : 'Link');
        if (state.queue.length > 1) parts.push(`${state.index + 1}/${state.queue.length}`);
        setText(ui.subtitle, parts.join(' · '));
      }
    }

    if (ui.artwork) {
      const url = current ? artworkUrl(current.artwork) : '';
      ui.artwork.classList.toggle('empty', !url);
      if (url) {
        if (ui.artwork.getAttribute('src') !== url) ui.artwork.src = url;
        ui.artwork.alt = current.title;
      } else {
        ui.artwork.removeAttribute('src');
        ui.artwork.alt = '';
      }
    }

    const duration = Number(state && state.duration) || 0;
    const position = Number(state && state.position) || 0;
    if (ui.seek && !dragging) {
      ui.seek.max = String(Math.max(1, Math.round(duration)));
      ui.seek.value = String(Math.min(Math.round(position), Math.max(1, Math.round(duration))));
      ui.seek.disabled = !duration;
    }
    setText(ui.elapsed, formatTime(position));
    setText(ui.duration, duration ? formatTime(duration) : '--:--');

    if (ui.play) {
      const playing = Boolean(state && state.playing);
      ui.play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
      ui.play.title = playing ? 'Pause' : 'Play';
      ui.play.dataset.playing = playing ? 'true' : 'false';
      ui.play.classList.toggle('playing', playing);
      ui.play.disabled = !current;
    }
    if (ui.prev) ui.prev.disabled = !state || state.queue.length < 1;
    if (ui.next) ui.next.disabled = !state || state.queue.length < 1;

    const volume = settings ? settings.volume : state ? state.volume : 1;
    const muted = state ? state.muted : false;
    if (ui.volume) ui.volume.value = String(Math.round((volume || 0) * 100));
    if (ui.mute) {
      ui.mute.dataset.muted = muted ? 'true' : 'false';
      ui.mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
      ui.mute.title = muted ? 'Unmute' : 'Mute';
    }
    if (ui.rate) ui.rate.value = String((state && state.rate) || 1);
    if (ui.repeat) {
      const mode = (state && state.repeat) || 'off';
      ui.repeat.dataset.repeat = mode;
      ui.repeat.title = `Repeat: ${mode === 'one' ? 'this track' : mode === 'all' ? 'playlist' : 'off'}`;
      ui.repeat.setAttribute('aria-pressed', mode === 'off' ? 'false' : 'true');
    }
    if (ui.shuffle) {
      const on = Boolean(state && state.shuffle);
      ui.shuffle.dataset.on = on ? 'true' : 'false';
      ui.shuffle.setAttribute('aria-pressed', on ? 'true' : 'false');
      ui.shuffle.title = on ? 'Shuffle on' : 'Shuffle off';
    }

    if (state && state.error) setStatus(state.error, 'error');
    else if (state && state.note) setStatus(state.note);
    else if (state && state.playing) setStatus('Playing');
    else if (state && state.current) setStatus('Paused');
    else if (disconnected) setStatus('The extension background worker is not available. Reload FUTURE XY.', 'error');
    else setStatus('Ready');

    onState(state);
  }

  function applyState(next, nextSettings) {
    if (next && typeof next === 'object') state = next;
    if (nextSettings) settings = normalizePlayerSettings(nextSettings);
    paint();
  }

  async function refresh() {
    const response = await sendRequest(MSG.PLAYER_STATUS, {}, { timeout: 12_000 });
    if (!response.success) {
      disconnected = true;
      setStatus(response.error || 'The player is unavailable.', 'error');
      paint();
      return null;
    }
    disconnected = false;
    settings = response.settings || settings;
    state = response.state || state;
    paint();
    void refreshSavedHint();
    onSettings(settings, response.history || []);
    return response;
  }

  async function command(action, payload = {}, { quiet = false } = {}) {
    if (busy) return null;
    busy = true;
    const response = await sendRequest(
      MSG.PLAYER_CMD,
      { action, ...payload },
      { timeout: 25_000 }
    );
    busy = false;
    if (!response.success) {
      if (!quiet) onToast(response.error || 'The player could not do that.', 'error');
      setStatus(response.error || 'The player could not do that.', 'error');
      return null;
    }
    state = response.state || state;
    paint();
    if (action === 'seek' || action === 'pause' || action === 'toggle') void rememberPosition();
    if (action === 'load') void refreshSavedHint();
    return response.state;
  }

  async function saveSettings(patch) {
    const response = await sendRequest(MSG.PLAYER_SETTINGS, { patch }, { timeout: 12_000 });
    if (!response.success) {
      onToast(response.error || 'The playback settings could not be saved.', 'error');
      return null;
    }
    settings = normalizePlayerSettings(response.settings);
    onSettings(settings);
    paint();
    return settings;
  }

  // ------------------------------------------------------- position memory ----
  let savedForCurrent = 0;
  let savedHint = null;
  let hintTrackId = '';
  let positionTimer = null;

  /** Read the saved position for the current track (0 when there is none). */
  async function refreshSavedPosition() {
    const current = state && state.current;
    savedForCurrent = current ? await getPosition('tracks', current.id) : 0;
    return savedForCurrent;
  }

  function resumeEnabled() {
    return !settings || settings.startup !== 'empty';
  }

  async function rememberPosition() {
    const current = state && state.current;
    if (!current) return;
    await savePosition('tracks', current.id, state.position, state.duration);
  }

  /** Load a queue index, resuming its saved position when that is allowed. */
  async function playIndex(index, { resume = resumeEnabled() } = {}) {
    const track = state && state.queue ? state.queue[index] : null;
    if (!track) return null;
    const saved = resume ? await getPosition('tracks', track.id) : 0;
    const next = await command('load', { index, autoplay: true, startAt: saved });
    if (next && saved > 0) {
      savedForCurrent = saved;
      setStatus(`Resumed “${track.title}” at ${formatTime(saved)}.`);
    } else {
      savedForCurrent = 0;
    }
    return next;
  }

  /** Continue the current track from its saved position. */
  async function resumeTrack() {
    if (!state || state.index < 0) return null;
    const saved = await getPosition('tracks', state.current && state.current.id);
    if (!saved) return command('play');
    await refreshSavedPosition();
    const next = await command('load', { index: state.index, autoplay: true, startAt: saved });
    if (next) setStatus(`Resumed at ${formatTime(saved)}.`, 'ok');
    return next;
  }

  /** Start the current track again from zero and forget the saved position. */
  async function restartTrack() {
    if (!state || state.index < 0) return null;
    await clearPosition('tracks', state.current && state.current.id);
    savedForCurrent = 0;
    const next = await command('load', { index: state.index, autoplay: true, startAt: 0 });
    if (next) setStatus('Started again from the beginning.', 'ok');
    return next;
  }

  /** The saved position for whatever is loaded now. */
  async function resumeHint() {
    const saved = await refreshSavedPosition();
    savedHint = saved > 0 ? { position: saved, label: formatTime(saved) } : null;
    return savedHint;
  }

  /** Refresh the "Resume at …" hint when the loaded track changes or is restored. */
  async function refreshSavedHint() {
    const current = state && state.current;
    const id = current ? current.id : '';
    if (!id) {
      savedHint = null;
      hintTrackId = '';
      if (typeof onSavedPosition === 'function') onSavedPosition(null);
      return null;
    }
    const saved = await getPosition('tracks', id);
    savedHint = saved > 0 ? { position: saved, label: formatTime(saved) } : null;
    hintTrackId = id;
    if (typeof onSavedPosition === 'function') onSavedPosition(savedHint);
    return savedHint;
  }

  function startPositionTimer() {
    if (positionTimer) return positionTimer;
    positionTimer = setInterval(() => {
      if (state && state.playing && state.current) {
        void savePosition('tracks', state.current.id, state.position, state.duration);
      }
    }, 5000);
  }

  /** Append tracks to the end of the playlist and start the first one that is new. */
  async function addTracks(tracks, { play = true } = {}) {
    const list = (Array.isArray(tracks) ? tracks : [tracks]).filter(Boolean);
    if (!list.length) return null;
    const queue = [...((state && state.queue) || []), ...list];
    const startIndex = state && state.queue.length ? state.queue.length : 0;
    const next = await command('queue', { queue, index: startIndex, keepCurrent: false });
    if (!next) return null;
    if (play) await command('load', { index: startIndex, autoplay: true }, { quiet: true });
    return state;
  }

  async function removeTrack(trackId) {
    if (!state) return;
    const queue = state.queue.filter((track) => track.id !== trackId);
    const currentId = state.current && state.current.id;
    const index = trackId === currentId ? Math.max(0, state.index - 1) : Math.min(state.index, queue.length - 1);
    await command('queue', { queue, index: queue.length ? index : -1, keepCurrent: trackId !== currentId });
  }

  function bind() {
    if (ui.play) ui.play.addEventListener('click', () => command('toggle'));
    if (ui.prev) ui.prev.addEventListener('click', () => command('prev'));
    if (ui.next) ui.next.addEventListener('click', () => command('next'));
    if (ui.mute) {
      ui.mute.addEventListener('click', () => {
        const muted = state ? state.muted : false;
        command('mute', { muted: !muted });
        if (settings) saveSettings({ muted: !muted });
      });
    }
    if (ui.volume) {
      ui.volume.addEventListener('input', () => {
        if (state) state.volume = Number(ui.volume.value) / 100;
        paint();
      });
      ui.volume.addEventListener('change', async () => {
        const volume = Math.min(1, Math.max(0, Number(ui.volume.value) / 100));
        await command('volume', { volume }, { quiet: true });
        await saveSettings({ volume, muted: false });
      });
    }
    if (ui.rate) {
      ui.rate.addEventListener('change', async () => {
        const rate = Number(ui.rate.value);
        await command('rate', { rate }, { quiet: true });
        await saveSettings({ rate });
      });
    }
    if (ui.repeat) {
      ui.repeat.addEventListener('click', () => {
        const mode = (state && state.repeat) || 'off';
        const nextMode = mode === 'off' ? 'all' : mode === 'all' ? 'one' : 'off';
        command('repeat', { repeat: nextMode });
        saveSettings({ repeat: nextMode });
      });
    }
    if (ui.shuffle) {
      ui.shuffle.addEventListener('click', () => {
        const on = !(state && state.shuffle);
        command('shuffle', { shuffle: on });
        saveSettings({ shuffle: on });
      });
    }
    if (ui.seek) {
      const showDrag = () => {
        dragging = true;
        const duration = Number(state && state.duration) || 0;
        if (duration) ui.seek.max = String(Math.round(duration));
        setText(ui.elapsed, formatTime(Number(ui.seek.value)));
      };
      ui.seek.addEventListener('input', showDrag);
      ui.seek.addEventListener('change', async () => {
        dragging = false;
        const position = Number(ui.seek.value) || 0;
        await command('seek', { position }, { quiet: true });
        paint();
      });
    }

    if (globalThis.chrome && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[PLAYER.STATE_KEY] && changes[PLAYER.STATE_KEY].newValue) {
          state = changes[PLAYER.STATE_KEY].newValue;
          if (!dragging) paint();
        }
        if (changes[PLAYER.SETTINGS_KEY] && changes[PLAYER.SETTINGS_KEY].newValue) {
          settings = normalizePlayerSettings(changes[PLAYER.SETTINGS_KEY].newValue);
          onSettings(settings);
          paint();
        }
      });
    }
    if (chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((message) => {
        if (message && message.type === MSG.PLAYER_STATE && message.payload) {
          state = message.payload;
          if (!dragging) paint();
        }
        return false;
      });
    }
  }

  bind();
  paint();
  startPositionTimer();
  // Every visible player surface registers a port, so "play only while a player is
  // open" counts the popup, the player page and the mini window alike.
  const surface = connectSurface();

  return {
    refresh,
    command,
    addTracks,
    removeTrack,
    playIndex,
    resumeTrack,
    restartTrack,
    resumeHint,
    refreshSavedHint,
    get savedHint() {
      return savedHint;
    },
    get hintTrackId() {
      return hintTrackId;
    },
    saveSettings,
    applyState,
    get state() {
      return state;
    },
    get settings() {
      return settings;
    },
    surface
  };
}

/**
 * Paste-a-link and pick-a-file controls. Detection is real: YouTube links become
 * embeds, direct files become media elements, streams and pages get an explanation.
 */
export function createSourceAdder(ui, options = {}) {
  const controller = options.controller;
  const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};
  const onDetected = typeof options.onDetected === 'function' ? options.onDetected : () => {};
  const accept = typeof options.accept === 'function' ? options.accept : () => true;
  const onRefused = typeof options.onRefused === 'function' ? options.onRefused : () => {};
  let busy = false;

  function note(message, kind = '') {
    if (!ui.note) return;
    ui.note.textContent = message;
    ui.note.classList.toggle('error', kind === 'error');
    ui.note.classList.toggle('ok', kind === 'ok');
  }

  async function addUrl() {
    if (busy) return;
    const raw = ui.url ? ui.url.value.trim() : '';
    const detected = classifySource(raw);
    if (!detected.ok) {
      note(detected.error, 'error');
      onToast(detected.error, 'error');
      return;
    }
    if (!accept(detected)) {
      onRefused(detected);
      return;
    }
    busy = true;
    if (ui.addBtn) ui.addBtn.disabled = true;
    note(`Adding “${detected.title}”…`);
    try {
      const track = normalizeTrack({
        kind: detected.kind,
        source: 'url',
        url: detected.url,
        videoId: detected.videoId,
        title: detected.title,
        artwork: detected.artwork,
        duration: 0
      });
      if (!track) throw new Error('That source could not be added.');
      await controller.addTracks([track], { play: true });
      if (ui.url) ui.url.value = '';
      note(detected.notice || `Added “${track.title}”.`, 'ok');
      onDetected(track, detected);
    } catch (error) {
      note((error && error.message) || 'The source could not be added.', 'error');
      onToast((error && error.message) || 'The source could not be added.', 'error');
    } finally {
      busy = false;
      if (ui.addBtn) ui.addBtn.disabled = false;
    }
  }

  async function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (busy) return;
    busy = true;
    let added = 0;
    let lastError = '';
    for (const file of files) {
      try {
        const track = await storeLocalFile(file);
        if (!accept(track)) {
          lastError = 'Choose an audio file in the Music tab, or use the Video tab for video files.';
          continue;
        }
        await controller.addTracks([track], { play: added === 0 });
        added += 1;
      } catch (error) {
        lastError = (error && error.message) || 'The file could not be added.';
      }
    }
    busy = false;
    if (added) {
      note(`Added ${added} local file${added === 1 ? '' : 's'}.`, 'ok');
      onToast(`Added ${added} local file${added === 1 ? '' : 's'}.`, 'ok');
    }
    if (lastError) {
      note(lastError, 'error');
      onToast(lastError, 'error');
    }
    if (ui.file) ui.file.value = '';
  }

  if (ui.addBtn) ui.addBtn.addEventListener('click', addUrl);
  if (ui.url) {
    ui.url.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        addUrl();
      }
    });
  }
  if (ui.chooseBtn && ui.file) ui.chooseBtn.addEventListener('click', () => ui.file.click());
  if (ui.file) {
    ui.file.addEventListener('change', () => addFiles(ui.file.files));
  }

  return { addUrl, addFiles, note };
}

/** Playlist rows for any surface. */
export function createPlaylistView(ui, controller, options = {}) {
  const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};
  const onEmpty = typeof options.onEmpty === 'function' ? options.onEmpty : () => {};

  function render(state) {
    if (!ui.list) return;
    const queue = (state && state.queue) || [];
    if (ui.count) ui.count.textContent = `${queue.length} track${queue.length === 1 ? '' : 's'}`;
    ui.list.textContent = '';
    if (!queue.length) {
      onEmpty();
      const li = document.createElement('li');
      li.className = 'player-empty';
      li.textContent = 'The playlist is empty. Add a link or a local file above.';
      ui.list.append(li);
      return;
    }
    for (const [index, track] of queue.entries()) {
      const li = document.createElement('li');
      li.className = 'player-row';
      li.classList.toggle('active', Boolean(state.current && state.current.id === track.id));

      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'player-row-main';
      play.title = track.title;
      const name = document.createElement('span');
      name.className = 'player-row-title';
      name.textContent = track.title;
      const meta = document.createElement('span');
      meta.className = 'player-row-meta';
      meta.textContent = [
        track.artist,
        track.source === 'local' ? 'Local' : track.kind === 'youtube' ? 'YouTube' : 'Link',
        track.duration ? formatTime(track.duration) : ''
      ]
        .filter(Boolean)
        .join(' · ');
      play.append(name, meta);
      play.addEventListener('click', () => controller.playIndex(index));

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'player-row-remove';
      remove.title = 'Remove from the playlist';
      remove.setAttribute('aria-label', `Remove ${track.title}`);
      remove.textContent = '×';
      remove.addEventListener('click', () => {
        controller.removeTrack(track.id);
        onToast('Removed from the playlist.', 'ok');
      });

      li.append(play, remove);
      ui.list.append(li);
    }
  }

  return { render };
}

/** Recently played list; clicking a row plays it again. */
export function createHistoryView(ui, controller, options = {}) {
  const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};

  function render(history) {
    if (!ui.list) return;
    const items = Array.isArray(history) ? history : [];
    if (ui.count) ui.count.textContent = `${items.length} played`;
    ui.list.textContent = '';
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'player-empty';
      li.textContent = 'Nothing played yet.';
      ui.list.append(li);
      return;
    }
    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'player-row';

      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'player-row-main';
      const name = document.createElement('span');
      name.className = 'player-row-title';
      name.textContent = item.title || 'Untitled';
      const meta = document.createElement('span');
      meta.className = 'player-row-meta';
      const when = item.playedAt ? new Date(item.playedAt).toLocaleString() : 'Earlier';
      meta.textContent = [item.artist, when].filter(Boolean).join(' · ');
      play.append(name, meta);
      play.addEventListener('click', async () => {
        const track = normalizeTrack(item);
        if (!track) {
          onToast('That entry can no longer be played. Add the source again.', 'error');
          return;
        }
        await controller.addTracks([track], { play: true });
      });

      li.append(play);
      ui.list.append(li);
    }
  }

  return { render };
}
