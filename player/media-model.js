/**
 * FUTURE XY Media Player - shared model.
 *
 * Pure functions only: source detection, track normalisation, queue stepping and
 * player settings. The service worker, the offscreen engine and every player page
 * import this module, so the three can never disagree about what a track is or
 * which track comes next.
 *
 * Nothing here contacts a network and nothing here trusts a caller: every stored
 * value is clamped, and only http(s) URLs survive.
 */
import './../utils/constants.js';
import { parseYouTubeUrl, classificationForExtension, filenameFromUrl, validateMediaUrl } from './../background/media-probe.js';

const FXY = globalThis.FXY;
const PLAYER = FXY.PLAYER;

export const PLAYER_SIZES = ['mini', 'medium', 'full'];

export const DEFAULT_PLAYER_SETTINGS = {
  playerVisibility: 'normal',
  playerSize: 'medium',
  backgroundPlayback: 'always',
  minimizedBehavior: 'continue',
  audioConflict: 'keep',
  startup: 'remember',
  pinPlayer: false,
  pinDefaultMode: 'video',
  pinRememberMode: true,
  pinLastMode: 'video',
  pinAuto: false,
  pinExitOnStop: false,
  resumeAfterClose: true,
  volume: 1,
  muted: false,
  rate: 1,
  repeat: 'off',
  shuffle: false
};

function pick(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

/** Normalise the stored preferences into a complete, safe object. */
export function normalizePlayerSettings(raw) {
  const base = { ...DEFAULT_PLAYER_SETTINGS };
  if (!raw || typeof raw !== 'object') return base;
  return {
    playerVisibility: pick(raw.playerVisibility, PLAYER.VISIBILITY, base.playerVisibility),
    playerSize: pick(raw.playerSize, PLAYER_SIZES, base.playerSize),
    backgroundPlayback: pick(raw.backgroundPlayback, PLAYER.BACKGROUND_MODES, base.backgroundPlayback),
    minimizedBehavior: pick(raw.minimizedBehavior, PLAYER.MINIMIZE, base.minimizedBehavior),
    audioConflict: pick(raw.audioConflict, PLAYER.AUDIO_CONFLICT, base.audioConflict),
    startup: pick(raw.startup, PLAYER.STARTUP, base.startup),
    pinPlayer: raw.pinPlayer === true,
    pinDefaultMode: pick(raw.pinDefaultMode, PLAYER.PIN_MODES, base.pinDefaultMode),
    pinRememberMode: raw.pinRememberMode !== false,
    pinLastMode: pick(raw.pinLastMode, PLAYER.PIN_MODES, base.pinLastMode),
    pinAuto: raw.pinAuto === true,
    pinExitOnStop: raw.pinExitOnStop === true,
    resumeAfterClose: raw.resumeAfterClose !== false,
    volume: clamp(raw.volume, 0, 1, base.volume),
    muted: raw.muted === true,
    rate: PLAYER.RATES.includes(Number(raw.rate)) ? Number(raw.rate) : base.rate,
    repeat: pick(raw.repeat, PLAYER.REPEAT, base.repeat),
    shuffle: raw.shuffle === true
  };
}

export function createTrackId() {
  try {
    if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (error) {
    /* fall through to the timestamp form */
  }
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Detect what a pasted or typed source is.
 *
 * @returns {{ok:true, kind:'audio'|'video'|'youtube', url:string, videoId:string, format:string, title:string, artwork:string, notice:string}
 *          | {ok:false, error:string}}
 */
export function classifySource(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'Paste a media link or choose a local file first.' };
  }
  const check = validateMediaUrl(raw);
  if (!check.ok) return { ok: false, error: check.error };

  const youtube = parseYouTubeUrl(check.href);
  if (youtube.videoId) {
    return {
      ok: true,
      kind: 'youtube',
      url: youtube.watchUrl,
      videoId: youtube.videoId,
      format: '',
      title: 'YouTube video',
      artwork: `https://i.ytimg.com/vi/${youtube.videoId}/hqdefault.jpg`,
      notice:
        'This video plays in YouTube’s own embedded player. FUTURE XY does not bypass its restrictions, ads or DRM.'
    };
  }

  const target = new URL(check.href);
  const ext = String(target.pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1] || '').toLowerCase();
  const byExt = classificationForExtension(ext);

  if (byExt.kind === 'stream') {
    return {
      ok: false,
      error:
        'That link is an HLS/DASH stream. Chrome needs a streaming library to play it, and FUTURE XY does not include one. Use a direct audio or video file.'
    };
  }
  if (byExt.kind === 'page') {
    return {
      ok: false,
      error:
        'That link is a web page, not a media file. Paste a direct link that ends in .mp3, .mp4 or .webm, or open the video player first.'
    };
  }

  const kind = byExt.kind === 'audio' ? 'audio' : 'video';
  const host = target.hostname.replace(/^www\./, '');
  return {
    ok: true,
    kind,
    url: check.href,
    videoId: '',
    format: byExt.format,
    title: filenameFromUrl(check.href) || host,
    artwork: '',
    notice:
      byExt.kind === 'unknown'
        ? 'The address has no known media extension. Chrome will try to play it; if the server does not send media, the player shows the real error.'
        : ''
  };
}

/** A track is only ever built from a classified source or a stored local file. */
export function normalizeTrack(raw, fallbackKind = 'audio') {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw.source === 'local' ? 'local' : 'url';
  const kind = PLAYER.KINDS.includes(raw.kind) ? raw.kind : fallbackKind;
  const title = String(raw.title || '').trim().slice(0, 200) || 'Untitled track';
  const artist = String(raw.artist || '').trim().slice(0, 160);
  const artwork = /^https:\/\//i.test(String(raw.artwork || '')) ? String(raw.artwork).slice(0, 1024) : '';
  const duration = clamp(raw.duration, 0, 24 * 60 * 60, 0);

  if (source === 'local') {
    const localId = String(raw.localId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    if (!localId) return null;
    return {
      id: String(raw.id || createTrackId()).slice(0, 64),
      source,
      kind: kind === 'youtube' ? 'audio' : kind,
      localId,
      url: '',
      videoId: '',
      title,
      artist,
      artwork,
      duration,
      addedAt: Number(raw.addedAt) || Date.now()
    };
  }

  const check = validateMediaUrl(raw.url);
  if (!check.ok) return null;
  const youtube = parseYouTubeUrl(check.href);
  if (kind === 'youtube' && !youtube.videoId) return null;
  return {
    id: String(raw.id || createTrackId()).slice(0, 64),
    source,
    kind: youtube.videoId ? 'youtube' : kind === 'youtube' ? 'audio' : kind,
    localId: '',
    url: youtube.videoId ? youtube.watchUrl : check.href,
    videoId: youtube.videoId,
    title,
    artist,
    artwork: artwork || (youtube.videoId ? `https://i.ytimg.com/vi/${youtube.videoId}/hqdefault.jpg` : ''),
    duration,
    addedAt: Number(raw.addedAt) || Date.now()
  };
}

export function normalizeQueue(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const queue = [];
  for (const entry of raw) {
    const track = normalizeTrack(entry);
    if (!track || seen.has(track.id)) continue;
    seen.add(track.id);
    queue.push(track);
    if (queue.length >= PLAYER.MAX_QUEUE) break;
  }
  return queue;
}

/**
 * Work out the next track index.
 * Returns -1 when playback should stop (end of queue with repeat off).
 */
export function nextIndex(queue, index, { shuffle = false, repeat = 'off', step = 1 } = {}) {
  const length = Array.isArray(queue) ? queue.length : 0;
  if (!length) return -1;
  const repeatMode = PLAYER.REPEAT.includes(repeat) ? repeat : 'off';

  if (step === 1 && repeatMode === 'one') return Math.max(0, index);

  if (shuffle && length > 1) {
    let candidate = index;
    for (let attempt = 0; attempt < 12 && candidate === index; attempt += 1) {
      candidate = Math.floor(Math.random() * length);
    }
    return candidate === index ? (index + 1) % length : candidate;
  }

  const next = index + step;
  if (next >= length) return repeatMode === 'all' || step < 0 ? 0 : -1;
  if (next < 0) return repeatMode === 'all' ? length - 1 : 0;
  return next;
}

export function formatTime(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const rest = value % 60;
  if (hours) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  }
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

/**
 * The YouTube embed URL.
 *
 * `enablejsapi=1` turns on the same postMessage protocol the official IFrame Player
 * API uses. The API script itself cannot be loaded: Manifest V3 forbids remote
 * scripts in extension pages. `origin` identifies this page, and the Referer that
 * YouTube requires is supplied by background/youtube-embed.js.
 */
export function youtubeEmbedUrl(videoId, origin, { autoplay = false, start = 0 } = {}) {
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(String(videoId || ''))) return '';
  const params = new URLSearchParams({
    enablejsapi: '1',
    rel: '0',
    playsinline: '1',
    autoplay: autoplay ? '1' : '0'
  });
  if (origin) params.set('origin', origin);
  const offset = Math.max(0, Math.round(Number(start) || 0));
  if (offset) params.set('start', String(offset));
  return `https://www.youtube-nocookie.com/embed/${videoId}?${params.toString()}`;
}

/** A readable reason for every documented player error code. */
export function youtubeErrorText(code) {
  const value = Number(code);
  if (value === 2) return 'YouTube rejected the player parameters (error 2). Reload the video.';
  if (value === 5) return 'The YouTube HTML5 player could not start (error 5). Reload the page.';
  if (value === 100) {
    return 'This video is private, removed or not available (YouTube error 100). Choose another video.';
  }
  if (value === 101 || value === 150) {
    return 'The owner does not allow this video to play in embedded players (YouTube error 101). Open it on YouTube instead.';
  }
  if (value === 153) {
    return 'YouTube error 153: the embedded player received no Referer header. FUTURE XY sets one for its own YouTube frames; if this still appears, this Chrome build or a proxy stripped the header. Open the video on YouTube instead.';
  }
  return `YouTube refused to play this video (error ${value || 'unknown'}). Open it on YouTube instead.`;
}

/** Default empty state shared by the worker, the engine and the pages. */
export function emptyPlayerState() {
  return {
    queue: [],
    index: -1,
    current: null,
    playing: false,
    buffering: false,
    position: 0,
    duration: 0,
    volume: DEFAULT_PLAYER_SETTINGS.volume,
    muted: false,
    rate: 1,
    repeat: 'off',
    shuffle: false,
    error: '',
    note: '',
    conflict: false,
    updatedAt: 0
  };
}

/** Clamp a state snapshot that came from storage or a message. */
export function normalizePlayerState(raw) {
  const base = emptyPlayerState();
  if (!raw || typeof raw !== 'object') return base;
  const queue = normalizeQueue(raw.queue);
  const index = Number.isInteger(raw.index) && raw.index >= 0 && raw.index < queue.length ? raw.index : queue.length ? 0 : -1;
  return {
    queue,
    index,
    current: index >= 0 ? queue[index] : null,
    playing: raw.playing === true,
    buffering: raw.buffering === true,
    position: clamp(raw.position, 0, 24 * 60 * 60, 0),
    duration: clamp(raw.duration, 0, 24 * 60 * 60, 0),
    volume: clamp(raw.volume, 0, 1, base.volume),
    muted: raw.muted === true,
    rate: PLAYER.RATES.includes(Number(raw.rate)) ? Number(raw.rate) : base.rate,
    repeat: pick(raw.repeat, PLAYER.REPEAT, base.repeat),
    shuffle: raw.shuffle === true,
    error: String(raw.error || '').slice(0, 600),
    note: String(raw.note || '').slice(0, 320),
    conflict: raw.conflict === true,
    updatedAt: Number(raw.updatedAt) || 0
  };
}

/** Readable text for a media element error code. */
export function describeMediaError(code, url = '') {
  const host = (() => {
    try {
      return new URL(url).hostname;
    } catch (error) {
      return '';
    }
  })();
  const where = host ? ` (${host})` : '';
  if (code === 1) return 'Playback was cancelled before the file could load.';
  if (code === 2) return `The network stopped the media download${where}. Check the link and your connection.`;
  if (code === 3) {
    return `The browser cannot decode this file${where}. It may use a codec Chrome does not support, or it may need DRM.`;
  }
  if (code === 4) {
    return `This source could not be played${where}. The link may be broken, private, region-locked or not a media file.`;
  }
  return 'The media could not be played.';
}
