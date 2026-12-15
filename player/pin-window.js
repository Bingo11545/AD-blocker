/**
 * PIN window state, shared by the popup and the pinned player window.
 *
 * Why a window is needed at all: Chrome destroys a browser-action popup as soon as
 * it loses focus, and a destroyed document takes its Picture-in-Picture window with
 * it. A real extension window is the only surface that survives a tab change, so
 * PIN runs there. PiP is entered from that window with a real user gesture.
 *
 * Keys (chrome.storage.session, memory only):
 *   pinWindowState   { windowId, mode, media, startedAt }
 *   pinWindowStatus  { mode, pip, playing, note, updatedAt }
 *   pinWindowCommand { action: 'video'|'audio'|'unpin'|'return', at }
 */
const FXY = globalThis.FXY;
const PIN_STATE_KEY = 'pinWindowState';
const PIN_STATUS_KEY = 'pinWindowStatus';
const PIN_COMMAND_KEY = 'pinWindowCommand';

async function read(key) {
  try {
    const stored = await chrome.storage.session.get(key);
    return stored[key] || null;
  } catch (error) {
    return null;
  }
}

async function write(key, value) {
  try {
    await chrome.storage.session.set({ [key]: value });
    return true;
  } catch (error) {
    return false;
  }
}

export function readPinState() {
  return read(PIN_STATE_KEY);
}

export function writePinState(state) {
  return write(PIN_STATE_KEY, state);
}

export function clearPinState() {
  return write(PIN_STATE_KEY, null);
}

export function readPinStatus() {
  return read(PIN_STATUS_KEY);
}

export function writePinStatus(status) {
  return write(PIN_STATUS_KEY, { ...status, updatedAt: Date.now() });
}

/** Ask the pinned window to change mode, unpin or hand over to the full player. */
export function sendPinCommand(action) {
  const allowed = ['video', 'audio', 'unpin', 'return'];
  if (!allowed.includes(action)) return Promise.resolve(false);
  return write(PIN_COMMAND_KEY, { action, at: Date.now() });
}

/** True when the stored pin window still exists. */
export async function pinWindowAlive(state) {
  const id = Number(state && state.windowId);
  if (!Number.isInteger(id)) return false;
  try {
    await chrome.windows.get(id);
    return true;
  } catch (error) {
    return false;
  }
}

/** The URL for the pinned window. It carries the media and the exact position. */
export function pinWindowUrl(mode, media, { position = 0, volume = 1, rate = 1 } = {}) {
  const params = new URLSearchParams();
  params.set('pin', mode === 'audio' ? 'audio' : 'video');
  if (media && media.localId) {
    params.set('localId', media.localId);
  } else if (media && media.kind === 'youtube' && media.videoId) {
    params.set('video', `https://www.youtube.com/watch?v=${media.videoId}`);
  } else if (media && media.url) {
    params.set('video', media.url);
  }
  params.set('t', String(Math.max(0, Math.round(Number(position) || 0))));
  params.set('volume', String(Math.round(Math.min(1, Math.max(0, Number(volume) || 1)) * 100)));
  params.set('rate', String(Number(rate) || 1));
  return `${chrome.runtime.getURL('player/player.html')}?${params.toString()}`;
}

export { PIN_COMMAND_KEY, PIN_STATE_KEY, PIN_STATUS_KEY };
