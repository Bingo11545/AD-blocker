/**
 * Media detection for FUTURE XY Video Downloader.
 *
 * The scanner runs in the page's own JavaScript world (MAIN) so it can read
 * `<video>` elements, resource timing entries and meta tags. Everything it returns
 * is untrusted and re-validated here before the UI can offer a download.
 *
 * Only direct, publicly reachable HTTP(S) media files are offered. HLS/DASH
 * manifests and DRM-protected streams are reported as not downloadable instead of
 * pretending otherwise; nothing bypasses authentication, DRM or platform rules.
 *
 * A scan is always user-initiated for one tab. The page function briefly observes
 * the DOM so videos added by lazy loading or a player script are included, and every
 * declared <iframe> is checked against the frames that actually answered, so a
 * frame that could not be read is reported instead of silently skipped.
 */
import './../utils/constants.js';

const MEDIA_EXTENSIONS = ['mp4', 'webm', 'm4v', 'mov', 'ogv', 'ogg'];
const STREAM_EXTENSIONS = ['m3u8', 'mpd'];

function extensionFor(url) {
  try {
    const path = new URL(url).pathname.toLowerCase();
    const match = path.match(/\.([a-z0-9]{2,5})$/);
    return match ? match[1] : '';
  } catch (error) {
    return '';
  }
}

function classify(url) {
  const ext = extensionFor(url);
  if (MEDIA_EXTENSIONS.includes(ext)) return { kind: 'file', format: ext };
  if (STREAM_EXTENSIONS.includes(ext)) return { kind: 'stream', format: ext };
  return null;
}

function sanitizeUrl(value) {
  if (typeof value !== 'string') return '';
  const url = value.trim();
  if (!url || url.length > 2000) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    return parsed.href;
  } catch (error) {
    return '';
  }
}

function safeName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function filenameFor(item) {
  // The file's own address is the most reliable name. Page titles and link labels
  // often carry no extension, which produced names like "Three files.webm".
  try {
    const path = new URL(item.url).pathname;
    const raw = decodeURIComponent(path.split('/').filter(Boolean).pop() || '');
    const match = raw.match(/\.([a-z0-9]{2,5})$/i);
    if (match && MEDIA_EXTENSIONS.includes(match[1].toLowerCase())) {
      const base = safeName(raw.replace(/\.[a-z0-9]{2,5}$/i, ''));
      if (base) return `${base}.${match[1].toLowerCase()}`;
    }
    if (raw) {
      const named = safeName(raw);
      if (named) return named.slice(0, 100);
    }
  } catch (error) {
    /* ignore */
  }
  const named = safeName(item.filename || item.title);
  if (named) return named;
  return `video-${Date.now().toString(36)}.${item.format || 'mp4'}`;
}

/**
 * Runs inside the page. Must be fully self-contained (serialised by Chrome).
 *
 * It resolves after the DOM has been quiet for two checks or after ~1.3 s, whichever
 * comes first, so a video inserted by lazy loading or a player script is seen without
 * holding the scan open indefinitely.
 */
function pageScan() {
  const mediaExt = /\.(mp4|webm|m4v|mov|ogv|ogg)$/i;
  const streamExt = /\.(m3u8|mpd)$/i;

  const absolute = (value) => {
    if (!value || typeof value !== 'string') return '';
    try {
      return new URL(value, location.href).href;
    } catch (error) {
      return '';
    }
  };

  const collect = () => {
    const results = [];
    const declaredFrames = [];
    let streamOnly = 0;

    const add = (url, extra) => {
      const clean = absolute(url);
      if (!clean) return;
      if (!/^https?:/i.test(clean)) return;
      if (results.some((item) => item.url === clean)) return;
      results.push({ url: clean, ...extra });
    };

    const titleOf = (element) => {
      const own =
        element.getAttribute('title') ||
        element.getAttribute('aria-label') ||
        element.getAttribute('data-title') ||
        '';
      if (own.trim()) return own.trim().slice(0, 160);
      const figure = element.closest('figure');
      const caption = figure ? figure.querySelector('figcaption') : null;
      if (caption && caption.textContent.trim()) return caption.textContent.trim().slice(0, 160);
      const container = element.closest('section, article, div');
      const heading = container ? container.querySelector('h1, h2, h3, h4') : null;
      if (heading && heading.textContent.trim()) return heading.textContent.trim().slice(0, 160);
      return (document.title || '').slice(0, 160);
    };

    try {
      for (const video of Array.from(document.querySelectorAll('video'))) {
        const poster = absolute(
          video.getAttribute('poster') || video.getAttribute('data-poster') || ''
        );
        const base = {
          width: Number(video.videoWidth) || 0,
          height: Number(video.videoHeight) || 0,
          duration: Number.isFinite(video.duration) ? Number(video.duration) : 0,
          poster,
          title: titleOf(video),
          source: 'video-element',
          frameUrl: location.href
        };
        const sources = [];
        if (video.currentSrc) sources.push(video.currentSrc);
        if (video.src) sources.push(video.src);
        for (const node of Array.from(video.querySelectorAll('source'))) {
          if (node.src) sources.push(node.src);
        }
        let added = 0;
        for (const src of sources) {
          const lower = String(src).toLowerCase();
          if (lower.startsWith('blob:') || lower.startsWith('data:')) continue;
          if (!(mediaExt.test(lower) || streamExt.test(lower))) continue;
          const mime =
            video.getAttribute('type') || (video.querySelector('source')?.type ?? '');
          add(src, { ...base, mime });
          added += 1;
        }
        // An in-page MediaSource stream is not a file. Counting it lets the notice
        // explain where the bytes went instead of leaving a silent empty list.
        if (!added) {
          const live = video.currentSrc || video.src || '';
          if (live.startsWith('blob:') || !sources.length) streamOnly += 1;
        }
      }
    } catch (error) {
      /* ignore */
    }

    try {
      for (const anchor of Array.from(document.querySelectorAll('a[href]'))) {
        const href = anchor.getAttribute('href') || '';
        const hasDownload = anchor.hasAttribute('download');
        if (!mediaExt.test(href) && !streamExt.test(href)) continue;
        if (!hasDownload && !mediaExt.test(href)) continue;
        add(anchor.href, {
          title: anchor.getAttribute('download') || anchor.textContent.trim().slice(0, 120),
          source: hasDownload ? 'download-link' : 'link',
          duration: 0,
          width: 0,
          height: 0,
          poster: '',
          frameUrl: location.href
        });
      }
    } catch (error) {
      /* ignore */
    }

    try {
      const metas = [
        'meta[property="og:video"]',
        'meta[property="og:video:url"]',
        'meta[property="og:video:secure_url"]',
        'meta[name="twitter:player:stream"]',
        'meta[itemprop="contentUrl"]'
      ];
      for (const selector of metas) {
        for (const node of Array.from(document.querySelectorAll(selector))) {
          const content = node.getAttribute('content') || '';
          if (!content) continue;
          add(content, {
            source: 'metadata',
            title: (document.title || '').slice(0, 160),
            duration: 0,
            width: 0,
            height: 0,
            poster: '',
            frameUrl: location.href
          });
        }
      }
    } catch (error) {
      /* ignore */
    }

    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (const entry of entries) {
        const url = entry.name || '';
        if (!mediaExt.test(url.split('?')[0])) continue;
        add(url, {
          source: 'network',
          title: (document.title || '').slice(0, 160),
          duration: 0,
          width: 0,
          height: 0,
          poster: '',
          size: Number(entry.transferSize) || 0,
          frameUrl: location.href
        });
      }
    } catch (error) {
      /* ignore */
    }

    try {
      for (const frame of Array.from(document.querySelectorAll('iframe'))) {
        const src = absolute(frame.getAttribute('src') || '');
        declaredFrames.push({
          src,
          title: (frame.getAttribute('title') || '').slice(0, 120),
          inline: !src
        });
      }
    } catch (error) {
      /* ignore */
    }

    return {
      pageTitle: document.title || '',
      pageUrl: location.href,
      items: results.slice(0, 100),
      frames: declaredFrames.slice(0, 40),
      streamOnly
    };
  };

  return new Promise((resolve) => {
    const startedAt = Date.now();
    let lastCount = -1;
    let stable = 0;
    let observer = null;

    const tick = () => {
      const snapshot = collect();
      if (snapshot.items.length === lastCount) stable += 1;
      else {
        lastCount = snapshot.items.length;
        stable = 0;
      }
      if (snapshot.items.length && stable >= 1) return snapshot;
      if (stable >= 2 || Date.now() - startedAt > 1300) return snapshot;
      return null;
    };

    const finish = () => {
      try {
        if (observer) observer.disconnect();
      } catch (error) {
        /* already gone */
      }
      clearInterval(timer);
      resolve(collect());
    };

    const timer = setInterval(() => {
      if (tick()) finish();
    }, 220);

    try {
      observer = new MutationObserver(() => {
        /* the interval re-collects; the observer keeps this frame marked busy */
      });
      observer.observe(document.documentElement || document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'poster', 'href']
      });
    } catch (error) {
      /* observation is an optimisation, not a requirement */
    }

    setTimeout(finish, 1400);
  });
}

function originKey(value) {
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '');
  } catch (error) {
    return '';
  }
}

/**
 * Scan every frame of a tab.
 * @returns {Promise<{host:string, pageTitle:string, pageUrl:string, items:Array, frames:object, notice:string, scannedAt:number}>}
 */
export async function scanTab(tab) {
  if (!tab || typeof tab.id !== 'number') throw new Error('No active tab to scan.');
  let host = '';
  try {
    const parsed = new URL(tab.url || '');
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('This page cannot be scanned.');
    }
    host = parsed.hostname;
  } catch (error) {
    throw new Error('Open a normal website to scan it for media.');
  }

  let injections;
  try {
    injections = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      world: 'MAIN',
      func: pageScan
    });
  } catch (error) {
    throw new Error('Chrome does not allow scanning this page.');
  }

  const seen = new Set();
  const items = [];
  const answeredFrames = new Set();
  const declaredFrames = [];
  let pageTitle = tab.title || '';
  let pageUrl = tab.url || '';
  let streamOnly = 0;

  for (const injection of injections) {
    const result = injection && injection.result;
    if (!result || !Array.isArray(result.items)) continue;
    if (result.pageUrl) answeredFrames.add(originKey(result.pageUrl));
    if (injection.frameId === 0) {
      if (result.pageTitle) pageTitle = result.pageTitle;
      if (result.pageUrl) pageUrl = result.pageUrl;
    }
    streamOnly += Number(result.streamOnly) || 0;
    if (injection.frameId === 0 && Array.isArray(result.frames)) {
      declaredFrames.push(...result.frames);
    }
    for (const raw of result.items) {
      const url = sanitizeUrl(raw.url);
      if (!url || seen.has(url)) continue;
      const kind = classify(url);
      if (!kind) continue;
      seen.add(url);
      const format = kind.format;
      const itemHost = (() => {
        try {
          return new URL(url).hostname;
        } catch (error) {
          return host;
        }
      })();
      items.push({
        url,
        format,
        kind: kind.kind,
        mime:
          format === 'mp4'
            ? 'video/mp4'
            : format === 'webm'
              ? 'video/webm'
              : format === 'm3u8'
                ? 'application/vnd.apple.mpegurl'
                : format === 'mpd'
                  ? 'application/dash+xml'
                  : `video/${format}`,
        filename: filenameFor({ url, filename: raw.title, title: raw.title, format }),
        title: safeName(raw.title) || filenameFor({ url, format }),
        host: itemHost,
        width: Number(raw.width) || 0,
        height: Number(raw.height) || 0,
        duration: Number(raw.duration) || 0,
        size: Number(raw.size) || 0,
        poster: sanitizeUrl(raw.poster) || '',
        source: typeof raw.source === 'string' ? raw.source.slice(0, 40) : 'page',
        frame: injection.frameId !== 0,
        downloadable: kind.kind === 'file'
      });
    }
  }

  // Report frames that were declared by the page but did not answer the scan. This is
  // the honest version of "we scanned the whole page": the rest is named explicitly.
  const unscanned = [];
  const seenFrame = new Set();
  for (const frame of declaredFrames) {
    if (!frame || typeof frame !== 'object') continue;
    const src = sanitizeUrl(frame.src);
    if (!src) {
      const key = `inline:${String(frame.title || '').slice(0, 60)}:${unscanned.length}`;
      if (seenFrame.has(key)) continue;
      seenFrame.add(key);
      unscanned.push({
        url: '',
        host: '',
        title: String(frame.title || 'Inline frame').slice(0, 100),
        reason: 'This frame has no address of its own (inline frame), so its content could not be scanned.'
      });
      continue;
    }
    const key = originKey(src);
    if (answeredFrames.has(key)) continue;
    if (seenFrame.has(key)) continue;
    seenFrame.add(key);
    let frameHost = '';
    try {
      frameHost = new URL(src).hostname;
    } catch (error) {
      frameHost = '';
    }
    unscanned.push({
      url: src,
      host: frameHost,
      title: String(frame.title || frameHost || 'Embedded frame').slice(0, 100),
      reason:
        'This embedded frame did not allow the scan (a different origin, a sandbox or a browser page), so videos inside it are unknown.'
    });
  }

  items.sort((a, b) => Number(b.downloadable) - Number(a.downloadable) || b.width - a.width);

  const isYouTube = /(^|\.)youtube\.com$|(^|\.)youtu\.be$|(^|\.)youtube-nocookie\.com$/.test(host);
  const notes = [];
  if (isYouTube) {
    notes.push(
      'YouTube delivers its videos as protected in-page streams, so this scan cannot offer a file. Only media the page exposes directly would appear here.'
    );
  }
  if (!items.length && !isYouTube) {
    notes.push(
      'No direct media files were found. Streaming players (HLS/DASH), in-page blob streams and DRM-protected video cannot be saved as a file.'
    );
  }
  if (streamOnly) {
    notes.push(
      `${streamOnly} video element${streamOnly === 1 ? '' : 's'} play an in-page stream (MediaSource/blob); that data is not exposed as a downloadable file.`
    );
  }
  if (unscanned.length) {
    notes.push(
      `${unscanned.length} embedded frame${unscanned.length === 1 ? '' : 's'} could not be scanned; they are listed above so nothing is implied.`
    );
  }

  return {
    host,
    pageTitle,
    pageUrl,
    items,
    frames: {
      scanned: answeredFrames.size,
      unreadable: unscanned
    },
    notice: notes.join(' '),
    scannedAt: Date.now()
  };
}

export function downloadFolderName() {
  return 'FUTURE XY Downloads';
}
