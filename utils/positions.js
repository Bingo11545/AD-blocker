/**
 * Playback position memory.
 *
 * Two small local maps:
 *   · playerPositions      track id  -> { position, duration, at }   (music)
 *   · playerVideoPositions media key -> { position, duration, at }   (video)
 *
 * The maps are read once per page and written back with a merge, so two surfaces
 * (popup and player page) cannot delete each other's entries. A position is only
 * remembered when it is a few seconds in and not at the very end, so a finished
 * track starts from the top next time.
 *
 * Automatic restore is the caller's decision: it must check the user's
 * "restore previous state" preference before asking for a position.
 */
const TRACK_KEY = 'playerPositions';
const VIDEO_KEY = 'playerVideoPositions';
const MIN_POSITION = 5;
const MAX_ENTRIES = 300;

const cache = { tracks: null, videos: null };
const writing = { tracks: null, videos: null };

function limit(map) {
  const entries = Object.entries(map).sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0));
  return Object.fromEntries(entries.slice(0, MAX_ENTRIES));
}

async function load(kind) {
  if (cache[kind]) return cache[kind];
  try {
    const key = kind === 'tracks' ? TRACK_KEY : VIDEO_KEY;
    const stored = await chrome.storage.local.get(key);
    const value = stored[key];
    cache[kind] = value && typeof value === 'object' ? value : {};
  } catch (error) {
    cache[kind] = {};
  }
  return cache[kind];
}

async function persist(kind) {
  if (!cache[kind]) return;
  if (writing[kind]) return writing[kind];
  const key = kind === 'tracks' ? TRACK_KEY : VIDEO_KEY;
  writing[kind] = (async () => {
    try {
      await chrome.storage.local.set({ [key]: limit(cache[kind]) });
    } catch (error) {
      /* position memory is a convenience, never a blocker */
    } finally {
      writing[kind] = null;
    }
  })();
  return writing[kind];
}

/**
 * Store a position when it is worth remembering.
 * @param {'tracks'|'videos'} kind
 * @param {string} key track id or media key
 * @param {number} position seconds
 * @param {number} duration seconds (0 when unknown)
 */
export async function savePosition(kind, key, position, duration = 0) {
  if (!key) return;
  const value = Math.max(0, Number(position) || 0);
  const total = Math.max(0, Number(duration) || 0);
  const map = await load(kind);
  if (value < MIN_POSITION || (total && value > total - 3)) {
    if (map[key]) {
      delete map[key];
      await persist(kind);
    }
    return;
  }
  const previous = map[key];
  // Skip writes that change nothing meaningful (every timer tick would write).
  if (previous && Math.abs((previous.position || 0) - value) < 1 && previous.duration === total) return;
  map[key] = { position: Math.round(value), duration: Math.round(total), at: Date.now() };
  await persist(kind);
}

export async function getPosition(kind, key) {
  if (!key) return 0;
  const map = await load(kind);
  const entry = map[key];
  return entry && Number(entry.position) > 0 ? Number(entry.position) : 0;
}

export async function getEntry(kind, key) {
  if (!key) return null;
  const map = await load(kind);
  return map[key] || null;
}

export async function clearPosition(kind, key) {
  if (!key) return;
  const map = await load(kind);
  if (!map[key]) return;
  delete map[key];
  await persist(kind);
}

/** Stable video identity for the position map. */
export function videoPositionKey(media) {
  if (!media || typeof media !== 'object') return '';
  if (media.localId) return `local:${media.localId}`;
  if (media.videoId) return `youtube:${media.videoId}`;
  if (media.url) {
    try {
      const parsed = new URL(media.url);
      return `direct:${parsed.origin}${parsed.pathname}`;
    } catch (error) {
      return '';
    }
  }
  return '';
}
