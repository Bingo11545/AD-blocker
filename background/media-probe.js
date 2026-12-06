/**
 * FUTURE XY - pasted media link probe.
 *
 * Everything here is measured, never guessed: the URL is validated, then the
 * service worker asks the server itself (HEAD, then a one-byte GET range) for the
 * content type, byte size and final URL after redirects. Nothing is downloaded,
 * nothing is uploaded anywhere, and no platform stream is extracted.
 *
 * Resolution and duration cannot be read from HTTP headers, so they are reported
 * as unknown here and filled in by the page's own <video> element when the browser
 * can decode the file (see utils/media-client.js).
 */
import './../utils/constants.js';

const VIDEO_FORMATS = ['mp4', 'webm', 'm4v', 'mov', 'ogv', 'ogg', 'mkv'];
const AUDIO_FORMATS = ['mp3', 'm4a', 'aac', 'opus', 'wav', 'flac'];
const STREAM_FORMATS = ['m3u8', 'mpd'];
const PAGE_FORMATS = [
  'html', 'htm', 'xhtml', 'php', 'asp', 'aspx', 'jsp', 'jspx', 'cgi', 'txt',
  'json', 'xml', 'js', 'css', 'pdf', 'zip', 'gz'
];

const GENERIC_TYPES = [
  '',
  'text/plain',
  'application/octet-stream',
  'binary/octet-stream',
  'application/download',
  'application/force-download',
  'application/x-download'
];

const MIME_FORMATS = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/ogg': 'ogv',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'application/vnd.apple.mpegurl': 'm3u8',
  'application/x-mpegurl': 'm3u8',
  'audio/mpegurl': 'm3u8',
  'application/dash+xml': 'mpd',
  'application/mp4': 'mp4'
};

const PLATFORM_HOSTS = [
  { id: 'youtube', label: 'YouTube', hosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'm.youtube.com'] }
];

export function pathExtension(pathname) {
  const match = String(pathname || '').match(/\.([a-z0-9]{2,5})$/i);
  return match ? match[1].toLowerCase() : '';
}

function isGenericType(contentType) {
  return GENERIC_TYPES.includes(String(contentType || '').toLowerCase());
}

/**
 * Validate a pasted link.
 * @returns {{ok:true, href:string, host:string}|{ok:false, error:string}}
 */
export function validateMediaUrl(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Paste a video link first.' };
  const value = raw.trim();
  if (!value) return { ok: false, error: 'Paste a video link first.' };
  if (value.length > 2048) return { ok: false, error: 'That link is too long (the limit is 2048 characters).' };

  let parsed;
  try {
    parsed = new URL(value);
  } catch (error) {
    return {
      ok: false,
      error: 'That is not a valid URL. Include the whole address, for example https://example.com/video.mp4.'
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const scheme = parsed.protocol.replace(':', '') || 'that';
    if (scheme === 'javascript') return { ok: false, error: 'javascript: links are not allowed.' };
    if (scheme === 'data') return { ok: false, error: 'data: links are not allowed.' };
    if (scheme === 'file') return { ok: false, error: 'file: links cannot be downloaded from a website.' };
    if (scheme === 'blob') {
      return { ok: false, error: 'blob: links only exist inside the page that created them.' };
    }
    return {
      ok: false,
      error: `${scheme} links are not supported. Use a normal http or https address.`
    };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Links with an embedded username or password are not supported.' };
  }
  if (!parsed.hostname) return { ok: false, error: 'That URL has no host name.' };
  if (parsed.hostname.includes(' ') || parsed.hostname.startsWith('.') || parsed.hostname.endsWith('.')) {
    return { ok: false, error: 'That URL has a malformed host name.' };
  }

  return { ok: true, href: parsed.href, host: parsed.hostname };
}

/** Classify a file/mime pair. Returns {kind, format} where kind is file|audio|stream|page|unknown. */
export function classificationForExtension(ext) {
  const value = String(ext || '').toLowerCase();
  if (VIDEO_FORMATS.includes(value)) return { kind: 'file', format: value };
  if (AUDIO_FORMATS.includes(value)) return { kind: 'audio', format: value };
  if (STREAM_FORMATS.includes(value)) return { kind: 'stream', format: value };
  if (PAGE_FORMATS.includes(value)) return { kind: 'page', format: value };
  return { kind: 'unknown', format: '' };
}

export function classificationForContentType(contentType) {
  // Strip any "; charset=…" parameters so a raw header value is still usable.
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!type) return { kind: 'unknown', format: '' };
  if (type === 'text/html' || type === 'application/xhtml+xml') return { kind: 'page', format: 'html' };
  if (MIME_FORMATS[type]) {
    const format = MIME_FORMATS[type];
    if (STREAM_FORMATS.includes(format)) return { kind: 'stream', format };
    if (AUDIO_FORMATS.includes(format)) return { kind: 'audio', format };
    return { kind: 'file', format };
  }
  if (type.startsWith('video/')) return { kind: 'file', format: type.slice(6) };
  if (type.startsWith('audio/')) return { kind: 'audio', format: type.slice(6) };
  if (type.startsWith('text/')) return { kind: 'page', format: '' };
  return { kind: 'unknown', format: '' };
}

export function safeFilename(value, fallback = 'video') {
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
    .replace(/^[.\s]+/, '')
    .trim();
  return cleaned || fallback;
}

/** Human filename from a URL path, without an extension. */
export function filenameFromUrl(href) {
  try {
    const path = new URL(href).pathname;
    const last = decodeURIComponent(path.split('/').filter(Boolean).pop() || '');
    const withoutExt = last.replace(/\.[a-z0-9]{2,5}$/i, '');
    return safeFilename(withoutExt || new URL(href).hostname, 'video');
  } catch (error) {
    return 'video';
  }
}

function withExtension(name, format) {
  const base = safeFilename(name, 'video');
  const ext = String(format || '').toLowerCase();
  if (!ext) return base;
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

function formatDuration(seconds) {
  const value = Math.round(Number(seconds) || 0);
  if (!value) return '';
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const rest = value % 60;
  if (hours) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  }
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

export { formatDuration };

function youtubeId(target) {
  const host = target.hostname.toLowerCase().replace(/^www\./, '');
  const isYouTube = PLATFORM_HOSTS[0].hosts.some((entry) => host === entry || host.endsWith(`.${entry}`));
  if (!isYouTube) return null;

  const parts = target.pathname.split('/').filter(Boolean);
  let candidate = '';
  if (host === 'youtu.be') candidate = parts[0] || '';
  else if (parts[0] === 'watch') candidate = target.searchParams.get('v') || '';
  else if (['shorts', 'embed', 'live', 'v', 'e'].includes(parts[0])) candidate = parts[1] || '';
  else candidate = target.searchParams.get('v') || '';

  candidate = String(candidate).split(/[?&#/]/)[0];
  // A YouTube video id is 11 characters of [A-Za-z0-9_-]; accept a small margin and
  // reject anything else, so a lookalike URL never becomes a fake video entry.
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(candidate)) return { id: '', host };
  return { id: candidate, host };
}

function notDownloadableNotice(kind) {
  if (kind === 'stream') {
    return 'This URL is an HLS/DASH streaming manifest, not a single media file. FUTURE XY cannot merge stream segments, so there is nothing honest to download from it.';
  }
  if (kind === 'page') {
    return 'That link is a web page, not a video file. This page does not expose a directly downloadable video, so FUTURE XY cannot save it. Paste a link that points straight at a media file, such as one ending in .mp4 or .webm.';
  }
  return 'That link does not return a video or audio file, so there is nothing FUTURE XY can download from it.';
}

// ------------------------------------------------------------------ network ----

async function requestHeaders(url, method) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      method,
      redirect: 'follow',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
      headers: method === 'GET' ? { Range: 'bytes=0-1' } : undefined
    });
    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const contentRange = response.headers.get('content-range') || '';
    const rangeTotal = contentRange.includes('/') ? Number(contentRange.split('/').pop()) : 0;
    const length = Number(response.headers.get('content-length')) || 0;
    const size = Number.isFinite(rangeTotal) && rangeTotal > 0 ? rangeTotal : length;
    try {
      await response.body?.cancel();
    } catch (error) {
      /* body already gone */
    }
    return {
      status: response.status,
      ok: response.ok,
      finalUrl: response.url || url,
      contentType,
      size: Number.isFinite(size) && size > 0 ? size : 0
    };
  } finally {
    clearTimeout(timer);
  }
}

function describeFetchError(error) {
  if (error && (error.name === 'AbortError' || /aborted|abort/i.test(error.message || ''))) {
    return 'The server did not answer within 10 seconds. The link may be slow, expired or blocking automated requests.';
  }
  return 'FUTURE XY could not reach that address. The host may be offline, refuse automated requests, or not allow this request at all.';
}

function describeStatus(status) {
  if (status === 401 || status === 403) {
    return `The server refused access (HTTP ${status}). The link probably needs a sign-in, a session cookie or a referrer, and FUTURE XY does not send those.`;
  }
  if (status === 404 || status === 410) {
    return `The server says this file is not there (HTTP ${status}). The link may have expired or been removed.`;
  }
  if (status === 429) {
    return 'The server is rate limiting requests (HTTP 429). Wait a moment and try again.';
  }
  if (status >= 500) {
    return `The server returned HTTP ${status}. Try again later.`;
  }
  return `The server returned HTTP ${status}, so the file could not be checked.`;
}

async function inspect(url) {
  const head = await requestHeaders(url, 'HEAD');
  const usable =
    head.ok && head.contentType && !isGenericType(head.contentType) && head.contentType !== '';
  if (usable) return head;

  let get = null;
  try {
    get = await requestHeaders(url, 'GET');
  } catch (error) {
    if (!head.ok) throw error;
  }
  if (!get) return head;
  if (!head.ok && get.ok) return get;
  if (head.ok && !get.ok) return head;
  const richer =
    (get.contentType && !isGenericType(get.contentType)) || get.size > head.size;
  return richer ? get : head;
}

function baseResult(target, extra) {
  return {
    success: true,
    data: {
      url: target.href,
      finalUrl: extra.finalUrl || target.href,
      host: target.hostname,
      title: extra.title || filenameFromUrl(target.href),
      filename: extra.filename || '',
      kind: extra.kind || 'unknown',
      format: extra.format || '',
      mime: extra.mime || '',
      size: extra.size || 0,
      width: 0,
      height: 0,
      duration: 0,
      durationText: '',
      downloadable: Boolean(extra.downloadable),
      pageLike: Boolean(extra.pageLike),
      platform: extra.platform || '',
      thumbnail: extra.thumbnail || '',
      notice: extra.notice || '',
      links: extra.links || [],
      qualities:
        extra.downloadable && extra.format
          ? [
              {
                id: 'source',
                url: extra.finalUrl || target.href,
                format: extra.format,
                size: extra.size || 0,
                height: 0,
                width: 0,
                label: `Original quality · ${extra.format.toUpperCase()}`
              }
            ]
          : []
    }
  };
}

async function probeYouTube(video, target) {
  const watch = video.id
    ? `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}`
    : 'https://www.youtube.com';
  let title = '';
  let channel = '';
  let thumbnail = video.id ? `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg` : '';

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(watch)}&format=json`,
        { credentials: 'omit', cache: 'no-store', signal: controller.signal }
      );
      if (response.ok) {
        const info = await response.json();
        if (info && typeof info.title === 'string') title = info.title.slice(0, 160);
        if (info && typeof info.author_name === 'string') channel = info.author_name.slice(0, 120);
        if (info && typeof info.thumbnail_url === 'string' && /^https:\/\//i.test(info.thumbnail_url)) {
          thumbnail = info.thumbnail_url;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    /* the page title simply stays unknown */
  }

  return {
    success: true,
    data: {
      url: watch,
      finalUrl: watch,
      host: 'youtube.com',
      videoId: video.id,
      watchUrl: watch,
      title: title || 'YouTube video',
      channel,
      filename: '',
      kind: 'platform',
      format: '',
      mime: '',
      size: 0,
      width: 0,
      height: 0,
      duration: 0,
      durationText: '',
      downloadable: false,
      pageLike: true,
      platform: 'youtube',
      thumbnail,
      engineRequired: true,
      metadataSource: channel || title ? 'youtube-oembed' : 'none',
      formatSource: 'none',
      status: 'recognized',
      notice:
        'FUTURE XY recognised this YouTube link and read its public information. Saving the video requires the optional local FUTURE XY Download Engine with your own yt-dlp installation; without it there is no download source here. FUTURE XY never bypasses DRM, sign-in or paid access.',
      links: [
        { label: 'Open this video on YouTube', url: watch },
        { label: 'Your uploads in YouTube Studio', url: 'https://studio.youtube.com' }
      ],
      qualities: []
    }
  };
}

/**
 * Public helper for URL tests: recognises every common YouTube address shape.
 * @returns {{videoId:string, watchUrl:string}}
 */
export function parseYouTubeUrl(raw) {
  if (typeof raw !== 'string') return { videoId: '', watchUrl: '' };
  let target;
  try {
    target = new URL(raw.trim());
  } catch (error) {
    return { videoId: '', watchUrl: '' };
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return { videoId: '', watchUrl: '' };
  const found = youtubeId(target);
  if (!found || !found.id) return { videoId: '', watchUrl: '' };
  return { videoId: found.id, watchUrl: `https://www.youtube.com/watch?v=${found.id}` };
}

/**
 * Probe a pasted link.
 * @returns {Promise<{success:true,data:object}|{success:false,error:string}>}
 */
export async function probeMediaUrl(rawUrl) {
  const check = validateMediaUrl(rawUrl);
  if (!check.ok) return { success: false, error: check.error };

  const target = new URL(check.href);
  const video = youtubeId(target);
  if (video) {
    // It is a YouTube host but the address carries no usable video id: say that
    // instead of pretending it is a media file or a working video.
    if (!video.id) {
      return {
        success: false,
        error:
          'That YouTube link does not contain a video id. Open the video, copy its full address and try again.'
      };
    }
    return probeYouTube(video, target);
  }

  let response;
  try {
    response = await inspect(target.href);
  } catch (error) {
    return { success: false, error: describeFetchError(error) };
  }

  const ext = pathExtension(target.pathname);
  const byExt = classificationForExtension(ext);
  const byType = classificationForContentType(response.contentType);
  const generic = isGenericType(response.contentType);

  if (!response.ok) {
    // Some servers answer HEAD with 405 while a range GET would work; inspect()
    // already retried, so this status is the real answer.
    if ((response.status === 405 || response.status === 501) && (byExt.kind === 'file' || byExt.kind === 'audio')) {
      return baseResult(target, {
        finalUrl: response.finalUrl,
        kind: byExt.kind,
        format: byExt.format,
        mime: response.contentType,
        size: response.size,
        filename: withExtension(filenameFromUrl(target.href), byExt.format),
        downloadable: true,
        notice:
          'The server does not allow checking this file first, but the address points at a media file. Chrome will download it directly and report any error it receives.'
      });
    }
    return { success: false, error: describeStatus(response.status) };
  }

  const kind = byType.kind !== 'unknown' ? byType.kind : byExt.kind;
  const format = byType.format || byExt.format;
  const filename = withExtension(filenameFromUrl(response.finalUrl || target.href), format);

  if (kind === 'page') {
    return baseResult(target, {
      finalUrl: response.finalUrl,
      kind: 'page',
      format: format || 'html',
      mime: response.contentType,
      size: response.size,
      filename,
      downloadable: false,
      pageLike: true,
      notice: /html/i.test(response.contentType)
        ? notDownloadableNotice('page')
        : `That link returns a ${response.contentType} file, which is not a video or audio file, so there is nothing FUTURE XY can download from it.`
    });
  }

  if (kind === 'stream') {
    return baseResult(target, {
      finalUrl: response.finalUrl,
      kind: 'stream',
      format,
      mime: response.contentType,
      size: response.size,
      filename,
      downloadable: false,
      notice: notDownloadableNotice('stream')
    });
  }

  if (kind === 'file' || kind === 'audio') {
    const notice = generic
      ? `The server does not label this file as media (it says “${response.contentType || 'no content type'}”), but the address ends in .${format}. Chrome will save the bytes the server sends.`
      : '';
    return baseResult(target, {
      finalUrl: response.finalUrl,
      kind,
      format,
      mime: response.contentType,
      size: response.size,
      filename,
      title: filenameFromUrl(response.finalUrl || target.href),
      downloadable: true,
      notice
    });
  }

  return baseResult(target, {
    finalUrl: response.finalUrl,
    kind: 'unknown',
    format: '',
    mime: response.contentType,
    size: response.size,
    filename,
    downloadable: false,
    pageLike: true,
    notice: response.contentType
      ? `That link returns “${response.contentType}”, which is not a video or audio file, so it cannot be saved as one.`
      : notDownloadableNotice('unknown')
  });
}
