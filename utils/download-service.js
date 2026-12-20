/**
 * FUTURE XY - one download service for every surface.
 *
 * The Paste & Download page, the popup player, the floating control center and the
 * Download Manager all use this module, so a YouTube link follows the same path
 * everywhere:
 *
 *   link -> MEDIA_PROBE (real classification) -> YouTube? ENGINE_PROBE (local engine)
 *        -> one option list -> DOWNLOAD_START (direct file) or ENGINE_DOWNLOAD (engine)
 *        -> real progress -> ENGINE_RECORD / chrome.downloads history
 *
 * Nothing here bypasses DRM, sign-in or paid access. When no authorized method exists
 * the caller receives the actual reason and the official links from the probe.
 */
import { sendRequest } from './messaging.js';

const FXY = globalThis.FXY;
const MSG = FXY.MSG;

export function isYouTubeUrl(url) {
  try {
    return /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(new URL(String(url)).hostname);
  } catch (error) {
    return false;
  }
}

export function extensionOf(url) {
  try {
    const match = new URL(String(url)).pathname.match(/\.([a-z0-9]{2,5})$/i);
    return match ? match[1].toLowerCase() : '';
  } catch (error) {
    return '';
  }
}

export async function engineStatus(force = false) {
  const response = await sendRequest(MSG.ENGINE_STATUS, {}, { timeout: 30_000 });
  if (!response.success || !response.data) {
    return {
      available: false,
      canYouTube: false,
      canMerge: false,
      ready: false,
      components: null,
      downloadDir: '',
      code: response.code || '',
      error: response.error || 'The local download engine could not be reached.'
    };
  }
  const data = response.data;
  return {
    available: data.available === true,
    canYouTube: data.canYouTube === true,
    canMerge: data.canMerge === true,
    ready: data.ready === true,
    components: data.components || null,
    node: data.node || '',
    engineVersion: data.version || '',
    managedBin: data.managedBin || '',
    downloadDir: data.downloadDir || '',
    error: response.error || ''
  };
}

/** Raw probe, kept public so a UI can show the classification it already renders. */
export async function probeLink(url) {
  return sendRequest(MSG.MEDIA_PROBE, { url }, { timeout: 25_000 });
}

function labelForFormat(format) {
  // The engine's own label already names the height and container when it has one.
  if (format.label) return String(format.label);
  const bits = [];
  if (format.height) bits.push(`${format.height}p`);
  if (format.format) bits.push(String(format.format).toUpperCase());
  return bits.join(' · ') || (format.kind === 'audio' ? 'Audio' : 'Format');
}

/**
 * Resolve one link into the same availability result on every surface.
 * @returns {Promise<{success:boolean, data?:object, error?:string}>}
 */
export async function resolveDownload(url) {
  const raw = String(url || '').trim();
  if (!raw) return { success: false, error: 'There is no media link to check.' };

  const probe = await probeLink(raw);
  if (!probe.success) return { success: false, error: probe.error || 'The link could not be checked.' };
  const info = probe.data || {};

  if (info.platform === 'youtube' || isYouTubeUrl(raw)) {
    const watchUrl = info.watchUrl || raw;
    const status = await engineStatus(true);
    const links = Array.isArray(info.links) ? info.links : [];
    const base = {
      platform: 'youtube',
      watchUrl,
      title: info.title || 'YouTube video',
      thumbnail: info.thumbnail || '',
      duration: Number(info.duration) || 0,
      source: 'YouTube',
      links
    };

    if (!status.available) {
      return {
        success: false,
        error:
          status.error ||
          'The local FUTURE XY Download Engine is not installed, so YouTube has no authorized download source here. Run the separate FUTURE XY Windows installer, then restart Chrome or reload FUTURE XY.',
        data: { ...base, options: [] }
      };
    }
    if (!status.canYouTube) {
      return {
        success: false,
        error:
          'The local engine is running, but yt-dlp was not found, so no YouTube formats can be listed. Run the FUTURE XY Windows installer again to add yt-dlp (and ffmpeg/ffprobe for merged audio), then try again.',
        data: { ...base, options: [] }
      };
    }

    const engineProbe = await sendRequest(MSG.ENGINE_PROBE, { url: watchUrl }, { timeout: 150_000 });
    if (!engineProbe.success) {
      return { success: false, error: engineProbe.error || 'The local engine could not read this video.', data: { ...base, options: [] } };
    }

    const details = engineProbe.data || {};
    const formats = Array.isArray(details.formats) ? details.formats : [];
    const options = formats.map((format) => ({
      id: String(format.id),
      formatId: String(format.id),
      format: String(format.format || 'mp4').toLowerCase(),
      label: labelForFormat(format),
      rawLabel: format.label || '',
      height: Number(format.height) || 0,
      width: Number(format.width) || 0,
      size: Number(format.size) || 0,
      needsAudio: format.needsAudio === true,
      kind: format.kind === 'audio' ? 'audio' : 'video',
      source: 'engine',
      url: watchUrl
    }));

    let notice =
      Array.isArray(details.formats) && details.formats.length
        ? `The local engine reports ${options.length} downloadable format${options.length === 1 ? '' : 's'}.`
        : details.notice || info.notice || '';
    if (options.length && status.canMerge === false) {
      notice = `${notice} ffmpeg or ffprobe was not found: formats marked “+ merged audio” need both. Run the FUTURE XY Windows installer again, or choose a format that already includes audio.`;
    }
    const resolved = {
      ...base,
      platform: 'youtube',
      title: details.title || base.title,
      thumbnail: details.thumbnail || base.thumbnail,
      duration: Number(details.duration) || base.duration,
      author: details.channel || '',
      options,
      engine: status,
      notice,
      reason: details.reason || ''
    };

    if (!options.length) {
      return {
        success: false,
        error:
          resolved.reason === 'live'
            ? 'This is a live stream, which the local engine cannot save as a file.'
            : 'The engine found no downloadable formats for this video. It may be live, private, age-restricted, region-locked, paid or otherwise protected — FUTURE XY does not bypass those limits.',
        data: resolved
      };
    }
    return { success: true, data: resolved };
  }

  // Direct media: exactly one real file, at the quality the server provides.
  const directUrl = info.finalUrl || info.url || raw;
  const option = {
    id: 'direct',
    formatId: '',
    format: String(info.format || extensionOf(directUrl)).toLowerCase(),
    label: String(info.format || extensionOf(directUrl) || 'file').toUpperCase() + ' · original file',
    rawLabel: '',
    height: Number(info.height) || 0,
    width: Number(info.width) || 0,
    size: Number(info.size) || 0,
    needsAudio: false,
    kind: info.kind === 'audio' ? 'audio' : 'video',
    source: 'direct',
    url: directUrl
  };

  const base = {
    platform: info.platform || '',
    watchUrl: '',
    url: directUrl,
    title: info.title || '',
    thumbnail: '',
    duration: Number(info.duration) || 0,
    size: Number(info.size) || 0,
    filename: info.filename || '',
    source: 'Direct file',
    links: Array.isArray(info.links) ? info.links : [],
    engine: null,
    options: info.downloadable ? [option] : [],
    notice: info.notice || '',
    reason: ''
  };

  if (!info.downloadable) {
    return {
      success: false,
      error: info.notice || 'This link is not a directly downloadable video or audio file.',
      data: base
    };
  }
  return { success: true, data: base };
}

/**
 * Start one resolved option. Direct files go to Chrome's download manager, YouTube
 * goes to the local engine's own authorized workflow. Both land in the same history.
 */
export async function startOption(resolved, option, { saveAs = false } = {}) {
  const data = resolved || {};
  const choice = option || (data.options && data.options[0]);
  if (!choice) return { success: false, error: 'There is no download option to start.' };

  if (choice.source === 'engine' || data.platform === 'youtube') {
    const formatId = String(choice.formatId || choice.id || '');
    if (!formatId) return { success: false, error: 'Choose a format before downloading.' };
    const response = await sendRequest(
      MSG.ENGINE_DOWNLOAD,
      {
        url: data.watchUrl || choice.url,
        formatId,
        needsAudio: choice.needsAudio === true,
        title: data.title || 'YouTube video',
        filename: data.title || 'YouTube video',
        ext: choice.format,
        platform: data.platform || 'youtube',
        formatLabel: choice.label
      },
      { timeout: 45_000 }
    );
    if (!response.success) return { success: false, error: response.error || 'The local engine could not start the download.' };
    return {
      success: true,
      data: {
        kind: 'engine',
        jobId: response.data.jobId,
        folder: response.data.folder || '',
        duplicate: response.data.duplicate === true
      }
    };
  }

  const response = await sendRequest(
    MSG.DOWNLOAD_START,
    {
      url: choice.url || data.url,
      filename: data.filename || data.title || '',
      format: choice.format || extensionOf(choice.url || data.url),
      saveAs: saveAs === true
    },
    { timeout: 30_000 }
  );
  if (!response.success) return { success: false, error: response.error || 'The download could not be started.' };
  return { success: true, data: { kind: 'direct', id: response.data.id } };
}

export async function readJob(jobId) {
  const response = await sendRequest(MSG.ENGINE_JOB, { jobId }, { timeout: 25_000 });
  return response.success ? { success: true, job: response.data || {} } : { success: false, error: response.error };
}

export async function readDirect(id) {
  const response = await sendRequest(MSG.DOWNLOAD_STATUS, { id }, { timeout: 20_000 });
  return response.success ? { success: true, status: response.data || {} } : { success: false, error: response.error };
}

export async function cancelJob(jobId) {
  const response = await sendRequest(MSG.ENGINE_CANCEL, { jobId }, { timeout: 25_000 });
  return response.success ? { success: true } : { success: false, error: response.error };
}

export async function retryJob(jobId) {
  const response = await sendRequest(MSG.ENGINE_RETRY, { jobId }, { timeout: 25_000 });
  return response.success ? { success: true, data: response.data } : { success: false, error: response.error };
}

export async function recordEngineDownload(entry) {
  return sendRequest(MSG.ENGINE_RECORD, entry, { timeout: 20_000 });
}

export async function openEngineFile(path) {
  return sendRequest(MSG.ENGINE_OPEN_FILE, { path }, { timeout: 20_000 });
}

export async function showEngineFolder(path) {
  return sendRequest(MSG.ENGINE_OPEN_FOLDER, { path }, { timeout: 20_000 });
}

export async function openDirectDownload(id) {
  return sendRequest(MSG.DOWNLOAD_OPEN, { id }, { timeout: 20_000 });
}

export async function showDirectDownload(id) {
  return sendRequest(MSG.DOWNLOAD_SHOW, { id }, { timeout: 20_000 });
}

export async function cancelDirectDownload(id) {
  return sendRequest(MSG.DOWNLOAD_CANCEL, { id }, { timeout: 20_000 });
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (!value) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}
