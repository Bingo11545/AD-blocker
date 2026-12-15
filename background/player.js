/**
 * FUTURE XY Media Player - service worker bridge.
 *
 * The audio itself lives in the shared offscreen document. This module is the only
 * coordinator:
 *
 *   · it creates and revives the offscreen engine,
 *   · it forwards validated commands and answers with the engine's real state,
 *   · it persists the session, the queue, the history and the preferences,
 *   · it applies the user's background-playback and audio-conflict rules,
 *   · it stops playback when the last player surface closes, when the user asked
 *     for that.
 *
 * A worker restart never loses the session: every state the engine reports is
 * written to chrome.storage.local, and the engine is re-seeded from it.
 */
import './../utils/constants.js';
import { ensureOffscreen } from './recorder.js';
import { ensureYouTubeEmbedRule, youtubeEmbedRuleStatus } from './youtube-embed.js';
import {
  normalizePlayerSettings,
  normalizePlayerState,
  normalizeQueue,
  emptyPlayerState
} from './../player/media-model.js';

const FXY = globalThis.FXY;
const MSG = FXY.MSG;
const PLAYER = FXY.PLAYER;

const SURFACE_PORT = 'fxy-player-surface';
const OFFSET_PERSIST_MS = 2500;

/** Live copy for this worker lifetime, so a status call is cheap. */
let live = null;
let lastPersistAt = 0;
let persistTimer = null;
let historyTrackId = '';
let conflictPaused = false;
let engineSynced = false;
const surfaces = new Set();

// ------------------------------------------------------------------ storage ----\n
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export async function readPlayerSettings() {
  try {
    const stored = await chrome.storage.local.get(PLAYER.SETTINGS_KEY);
    return normalizePlayerSettings(stored[PLAYER.SETTINGS_KEY]);
  } catch (error) {
    return normalizePlayerSettings(null);
  }
}

export async function savePlayerSettings(patch) {
  const current = await readPlayerSettings();
  const next = normalizePlayerSettings({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  await chrome.storage.local.set({ [PLAYER.SETTINGS_KEY]: next });
  return next;
}

export async function readPlayerState() {
  if (live) return live;
  try {
    const stored = await chrome.storage.local.get(PLAYER.STATE_KEY);
    live = normalizePlayerState(stored[PLAYER.STATE_KEY]);
  } catch (error) {
    live = emptyPlayerState();
  }
  return live;
}

async function writePlayerState(state) {
  live = state;
  try {
    await chrome.storage.local.set({ [PLAYER.STATE_KEY]: state });
    lastPersistAt = Date.now();
  } catch (error) {
    console.error('[FUTURE XY] player state write failed', error);
  }
}

export async function readPlayerHistory() {
  try {
    const stored = await chrome.storage.local.get(PLAYER.HISTORY_KEY);
    const list = stored[PLAYER.HISTORY_KEY];
    return Array.isArray(list) ? list.filter((entry) => entry && entry.title).slice(0, PLAYER.MAX_HISTORY) : [];
  } catch (error) {
    return [];
  }
}

async function rememberHistory(track) {
  if (!track || track.id === historyTrackId) return;
  historyTrackId = track.id;
  const history = await readPlayerHistory();
  const entry = {
    id: track.id,
    kind: track.kind,
    source: track.source,
    url: track.url,
    localId: track.localId,
    videoId: track.videoId,
    title: track.title,
    artist: track.artist,
    artwork: track.artwork,
    duration: track.duration,
    playedAt: Date.now()
  };
  const next = [entry, ...history.filter((item) => item.id !== track.id)].slice(0, PLAYER.MAX_HISTORY);
  try {
    await chrome.storage.local.set({ [PLAYER.HISTORY_KEY]: next });
  } catch (error) {
    /* history is a convenience, never a failure */
  }
}

export async function clearPlayerHistory() {
  try {
    await chrome.storage.local.set({ [PLAYER.HISTORY_KEY]: [] });
  } catch (error) {
    /* ignore */
  }
  return { success: true, items: [] };
}

// ---------------------------------------------------------------- offscreen ----\n
async function offscreenAlive() {
  if (!chrome.offscreen || typeof chrome.runtime.getContexts !== 'function') return false;
  try {
    const url = chrome.runtime.getURL('recorder/offscreen.html');
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return contexts.some((context) => String(context.documentUrl || '').startsWith(url));
  } catch (error) {
    return false;
  }
}

function askEngine(type, payload, timeout = 15_000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(
      () => done({ ok: false, error: 'The media engine did not answer in time.' }),
      timeout
    );
    try {
      chrome.runtime.sendMessage({ type, target: 'offscreen', payload }, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          done({ ok: false, error: error.message || 'The media engine is not available.' });
          return;
        }
        done(response || { ok: false, error: 'The media engine returned an empty response.' });
      });
    } catch (error) {
      done({ ok: false, error: (error && error.message) || 'The media engine is not available.' });
    }
  });
}

/**
 * Make sure the engine exists and knows the stored session.
 *
 * The offscreen document can be closed by Chrome at any time, and this worker can
 * be restarted independently. Re-seeding the stored queue is what keeps a restart
 * from showing an empty player while the session still exists.
 */
async function engineReady() {
  await ensureOffscreen();
  if (engineSynced) return;
  const stored = await readPlayerState();
  if (!stored.queue.length) {
    engineSynced = true;
    return;
  }
  const probe = await askEngine(MSG.PLAYER_CMD, { action: 'state' }, 5_000);
  const engineQueueLength = probe.ok && probe.state ? normalizeQueue(probe.state.queue).length : 0;
  if (!engineQueueLength) {
    await askEngine(
      MSG.PLAYER_CMD,
      {
        action: 'restore',
        queue: stored.queue,
        index: stored.index,
        position: stored.position,
        volume: stored.volume,
        muted: stored.muted,
        rate: stored.rate,
        repeat: stored.repeat,
        shuffle: stored.shuffle
      },
      10_000
    );
  }
  engineSynced = true;
}

// ------------------------------------------------------------- state intake ----\n
function sanitizeReported(raw) {
  const state = normalizePlayerState(raw);
  return {
    ...state,
    note: conflictPaused
      ? 'Paused because another page started audio playback. Press play to resume.'
      : state.note,
    conflict: conflictPaused
  };
}

function persistSoon(state) {
  const structural =
    !live ||
    String(live.current && live.current.id) !== String(state.current && state.current.id) ||
    live.playing !== state.playing ||
    live.queue.length !== state.queue.length;

  if (structural || Date.now() - lastPersistAt > OFFSET_PERSIST_MS) {
    clearTimeout(persistTimer);
    persistTimer = null;
    writePlayerState(state);
    return;
  }
  if (!persistTimer) {
    persistTimer = setTimeout(() => {
      persistTimer = null;
      writePlayerState(live);
    }, OFFSET_PERSIST_MS);
  }
}

function broadcast(state) {
  try {
    chrome.runtime.sendMessage({ type: MSG.PLAYER_STATE, payload: state }, () => {
      void chrome.runtime.lastError;
    });
  } catch (error) {
    /* no player surface is open */
  }
}

/**
 * Accept a state report from the offscreen engine. Only the engine may write the
 * session, so a page cannot fake playback.
 */
export async function receivePlayerState(raw, sender) {
  if (!sender || sender.id !== chrome.runtime.id || sender.tab) {
    throw new Error('Unauthorized request.');
  }
  const offscreenUrl = chrome.runtime.getURL('recorder/offscreen.html');
  if (!String(sender.url || '').startsWith(offscreenUrl)) {
    throw new Error('Unauthorized request.');
  }
  const state = sanitizeReported(raw);
  persistSoon(state);
  if (state.current) rememberHistory(state.current).catch(() => {});
  broadcast(state);
  return { ok: true };
}

// ------------------------------------------------------------------- public ----\n
export async function playerStatus() {
  // Repair the YouTube Referer rule on every player start: dynamic rules survive
  // restarts, but a changed extension id or a cleared rule set would break embeds.
  await ensureYouTubeEmbedRule().catch(() => {});
  const settings = await readPlayerSettings();
  let state = await readPlayerState();

  // Only wake the engine when there is a session to read. Opening the popup with an
  // empty player must not create a background document.
  const hasSession = Boolean(state.current) || state.queue.length > 0;
  if (hasSession && (await offscreenAlive())) {
    try {
      await engineReady();
    } catch (error) {
      /* the engine may still be starting; the stored state is the honest fallback */
    }
    const response = await askEngine(MSG.PLAYER_CMD, { action: 'state' }, 5_000);
    if (response.ok && response.state) {
      state = sanitizeReported(response.state);
      persistSoon(state);
    }
  } else if (!hasSession && state.playing) {
    state = { ...state, playing: false, buffering: false };
    await writePlayerState(state);
  } else if (state.playing || state.buffering) {
    // The stored state claims playback but no engine exists (browser restart,
    // extension reload). Say so instead of showing a frozen play button.
    state = {
      ...state,
      playing: false,
      buffering: false,
      note:
        'Background playback stopped because its engine closed (for example when the extension was reloaded). Press play to continue.'
    };
    await writePlayerState(state);
  }

  return {
    success: true,
    state,
    settings,
    history: await readPlayerHistory(),
    engine: await offscreenAlive(),
    youtubeRule: await youtubeEmbedRuleStatus()
  };
}

export async function playerCommand(payload = {}) {
  const action = String(payload.action || '');
  const allowed = [
    'load',
    'play',
    'pause',
    'toggle',
    'next',
    'prev',
    'seek',
    'volume',
    'mute',
    'rate',
    'repeat',
    'shuffle',
    'queue',
    'stop'
  ];
  if (!allowed.includes(action)) throw new Error('Unsupported player command.');

  if (action === 'play') conflictPaused = false;

  try {
    await engineReady();
  } catch (error) {
    return { success: false, error: (error && error.message) || 'The media engine could not start.' };
  }

  // Applying the user's persisted equaliser settings on every start keeps the engine
  // and the stored preferences from drifting apart after a restart.
  const response = await askEngine(MSG.PLAYER_CMD, payload, 20_000);
  if (!response.ok) {
    return { success: false, error: response.error || 'The player did not accept that command.' };
  }
  const state = sanitizeReported(response.state || (await readPlayerState()));
  persistSoon(state);
  broadcast(state);
  return { success: true, state };
}

/** Commands a player page issues to its own video element never reach the engine. */
export async function playerStopAll({ silent = false } = {}) {
  if (!(await offscreenAlive())) {
    const state = { ...(await readPlayerState()), playing: false, buffering: false };
    await writePlayerState(state);
    return { success: true, state };
  }
  const response = await askEngine(MSG.PLAYER_CMD, { action: silent ? 'pause' : 'stop' }, 10_000);
  if (!response.ok) return { success: false, error: response.error || 'Playback could not stop.' };
  const state = sanitizeReported(response.state);
  await writePlayerState(state);
  broadcast(state);
  return { success: true, state };
}

export async function playerClearHistory() {
  return clearPlayerHistory();
}

export async function playerSaveSettings(patch) {
  const settings = await savePlayerSettings(patch);
  if (settings.volume !== undefined) {
    // Keep the engine's output in step with the stored volume, without starting it.
    if (await offscreenAlive()) {
      await askEngine(MSG.PLAYER_CMD, { action: 'volume', volume: settings.volume }, 5_000).catch(
        () => {}
      );
      await askEngine(MSG.PLAYER_CMD, { action: 'mute', muted: settings.muted }, 5_000).catch(() => {});
    }
  }
  return { success: true, settings };
}

// --------------------------------------------------------- conflict handling ----\n
/**
 * A website started audio playback. Content scripts can see HTMLMediaElement
 * activity in their own tab (including same-page frames). They cannot see other
 * applications, and Chrome exposes no API for that, so this is the honest scope.
 */
export async function playerMediaActivity(payload = {}, sender) {
  const playing = payload.playing === true;
  if (!playing) return { success: true, paused: false };

  const settings = await readPlayerSettings();
  const shouldPause = settings.backgroundPlayback === 'conflict' || settings.audioConflict === 'pause';
  if (!shouldPause) return { success: true, paused: false };

  const state = await readPlayerState();
  if (!state.playing) return { success: true, paused: false };

  const host = (() => {
    try {
      return new URL(sender && sender.tab ? sender.tab.url : '').hostname;
    } catch (error) {
      return '';
    }
  })();

  conflictPaused = true;
  if (await offscreenAlive()) {
    await askEngine(MSG.PLAYER_CMD, { action: 'pause' }, 8_000).catch(() => {});
  }
  const next = {
    ...state,
    playing: false,
    buffering: false,
    conflict: true,
    note: host
      ? `Paused because ${host} started audio playback. Press play to resume.`
      : 'Paused because another page started audio playback. Press play to resume.'
  };
  await writePlayerState(next);
  broadcast(next);
  return { success: true, paused: true };
}

// ------------------------------------------------------------- player surfaces ----\n
/**
 * A player surface is the popup, the player page or the mini window. Ports are the
 * only reliable "is a surface open" signal, so the two modes that need it use them.
 */
export function registerPlayerSurface() {
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== SURFACE_PORT) return;
    surfaces.add(port);
    port.onDisconnect.addListener(() => {
      surfaces.delete(port);
      if (surfaces.size) return;
      void (async () => {
        const settings = await readPlayerSettings();

        const limited = settings.backgroundPlayback === 'active' || settings.backgroundPlayback === 'never';
        if (!limited && settings.resumeAfterClose) return;
        const state = await readPlayerState();
        if (!state.playing) return;
        if (await offscreenAlive()) {
          await askEngine(MSG.PLAYER_CMD, { action: 'pause' }, 8_000).catch(() => {});
        }
        const next = {
          ...state,
          playing: false,
          note: limited
            ? 'Paused because no FUTURE XY player is open and background playback is limited to the player.'
            : 'Paused because “Resume after the popup closes” is off.'
        };
        await writePlayerState(next);
        broadcast(next);
      })();
    });
  });
}

// --------------------------------------------------------------- lifecycle ----\n
/** Apply the startup preference. Never autoplays: Chrome would block it anyway. */
export async function playerLifecycle({ startup = false } = {}) {
  const settings = await readPlayerSettings();
  const stored = await readPlayerState();

  if (stored.queue.length && stored.playing) {
    await writePlayerState({ ...stored, playing: false, buffering: false });
  }

  if (!startup) return { success: true };

  if (settings.startup === 'empty') {
    await writePlayerState(emptyPlayerState());
    historyTrackId = '';
    return { success: true, cleared: true };
  }

  if (settings.startup === 'playlist' && stored.queue.length) {
    await writePlayerState({ ...stored, playing: false, position: 0 });
    return { success: true, playlist: stored.queue.length };
  }

  return { success: true, restored: stored.queue.length };
}
