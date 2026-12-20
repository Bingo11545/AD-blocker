/**
 * FUTURE XY - native messaging client for the local download engine.
 *
 * Downloads are no longer owned by this service worker or by an open port. The host
 * program starts an independent worker process per job, and every piece of job state
 * is a file in `%APPDATA%\FUTURE XY Download Engine\jobs`. That is what makes a
 * download survive the popup closing, the MV3 worker being suspended and a browser
 * restart: this module only asks the host for that state.
 *
 * Chrome native messaging is port based. Each request opens one port, frames one JSON
 * message, waits for the reply and closes the port, so no request holds the service
 * worker hostage.
 */

const HOST = 'com.futurexy.downloader';
const REQUEST_TIMEOUT = 15_000;
const PROBE_TIMEOUT = 120_000;

function hidden() {
  return !(globalThis.chrome && chrome.runtime && chrome.runtime.connectNative);
}

const INSTALL_HINT = 'Run the FUTURE XY Windows installer, then restart Chrome or reload FUTURE XY.';

/** Turn a native messaging failure into a readable message plus a stable code. */
function describeEngineError(message) {
  const text = String(message || '');
  if (!text) {
    return {
      code: 'unavailable',
      message: `The local download engine is not available. ${INSTALL_HINT}`
    };
  }
  if (/not found|no such native application|specified native messaging host/i.test(text)) {
    return {
      code: 'host-missing',
      message: `The FUTURE XY Download Engine is not installed for this browser. ${INSTALL_HINT}`
    };
  }
  if (/forbidden|access to the specified native messaging host/i.test(text)) {
    return {
      code: 'host-forbidden',
      message:
        'Chrome blocked the local engine. The extension ID in the host manifest does not match this extension. Run the FUTURE XY Windows installer again and restart Chrome.'
    };
  }
  if (/exited|disconnected|host has exited/i.test(text)) {
    return {
      code: 'host-disconnected',
      message: 'The local engine closed the connection. Running downloads are not affected — reopen FUTURE XY to see their progress and press Check engine to reconnect.'
    };
  }
  return {
    code: 'error',
    message: `The local download engine could not be reached: ${text}`
  };
}

function openPort() {
  if (hidden()) {
    throw new Error('This browser does not allow native messaging.');
  }
  return chrome.runtime.connectNative(HOST);
}

/**
 * One request/response round trip.
 * @returns {Promise<{success:boolean, data:any, error:string|null}>}
 */
function request(action, params = {}, timeout = REQUEST_TIMEOUT) {
  return new Promise((resolve) => {
    let port;
    try {
      port = openPort();
    } catch (error) {
      const failure = describeEngineError(error?.message);
      resolve({ success: false, data: null, error: failure.message, code: failure.code });
      return;
    }

    const id = `fxy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        port.disconnect();
      } catch (error) {
        /* already gone */
      }
      resolve(value);
    };

    const timer = setTimeout(() => {
      finish({
        success: false,
        data: null,
        code: 'host-timeout',
        error: 'The local download engine did not answer in time. Check that Node.js is still installed and press Check engine again.'
      });
    }, timeout);

    port.onMessage.addListener((message) => {
      if (!message || message.event) return;
      if (message.id !== id) return;
      if (message.ok) finish({ success: true, data: message.data, error: null });
      else finish({ success: false, data: null, error: message.error || 'The engine reported a failure.' });
    });

    port.onDisconnect.addListener(() => {
      const message = chrome.runtime.lastError?.message || '';
      const failure = describeEngineError(message);
      finish({ success: false, data: null, error: failure.message, code: failure.code });
    });

    try {
      port.postMessage({ id, action, params });
    } catch (error) {
      const failure = describeEngineError(error?.message);
      finish({ success: false, data: null, error: failure.message, code: failure.code });
    }
  });
}

export async function enginePing() {
  const result = await request('ping', {});
  if (!result.success) return result;
  const components = result.data?.components && typeof result.data.components === 'object' ? result.data.components : null;
  const canYouTube = Boolean(result.data?.canYouTube ?? components?.ytDlp?.available);
  const canMerge = Boolean(result.data?.canMerge ?? (components?.ffmpeg?.available && components?.ffprobe?.available));
  return {
    success: true,
    data: {
      available: true,
      version: result.data?.version || '',
      host: result.data?.host || HOST,
      downloadDir: result.data?.downloadDir || '',
      defaultDir: result.data?.defaultDir || '',
      node: result.data?.node || components?.node?.version || '',
      platform: result.data?.platform || '',
      tools: {
        ytDlp: Boolean(result.data?.tools?.ytDlp),
        ffmpeg: Boolean(result.data?.tools?.ffmpeg),
        ffprobe: Boolean(result.data?.tools?.ffprobe)
      },
      components,
      ready: Boolean(result.data?.ready ?? (canYouTube && canMerge)),
      canYouTube,
      canMerge,
      managedBin: result.data?.managedBin || ''
    },
    error: null
  };
}

export async function engineProbe(url) {
  if (!/^https?:\/\//i.test(String(url || ''))) {
    return { success: false, data: null, error: 'Only http and https links can be inspected.' };
  }
  return request('probe', { url }, PROBE_TIMEOUT);
}

export async function engineChooseDir() {
  return request('chooseDir', {}, 180_000);
}

export async function engineSetDir(dir) {
  return request('setDir', { dir });
}

/**
 * Start a job. The host records it on disk, launches the detached worker and returns
 * immediately, so the download does not depend on this message staying open.
 * @returns {Promise<{success:boolean, data:{jobId:string, folder:string, duplicate:boolean}|null, error:string|null}>}
 */
export async function engineStartDownload(params) {
  const result = await request(
    'download',
    {
      jobId: `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      url: params.url,
      formatId: params.formatId,
      needsAudio: params.needsAudio === true,
      title: params.title,
      filename: params.filename,
      ext: params.ext,
      formatLabel: params.formatLabel,
      platform: params.platform
    },
    45_000
  );
  if (!result.success) return result;
  return {
    success: true,
    data: {
      jobId: result.data?.jobId || '',
      folder: result.data?.folder || '',
      duplicate: result.data?.duplicate === true,
      engine: result.data?.engine || ''
    },
    error: null
  };
}

export async function engineJob(jobId) {
  const result = await request('job', { jobId });
  if (!result.success) return result;
  return { success: true, data: result.data, error: null };
}

export async function engineJobs(limit = 40) {
  const result = await request('jobs', { limit }, 25_000);
  if (!result.success) return result;
  return { success: true, data: { items: Array.isArray(result.data?.items) ? result.data.items : [] }, error: null };
}

export async function engineCancel(jobId) {
  return request('cancel', { jobId }, 25_000);
}

export async function engineRetry(jobId) {
  return request('retry', { jobId }, 25_000);
}

export async function engineOpenFile(path) {
  return request('openFile', { path });
}

export async function engineOpenFolder(path) {
  return request('openFolder', { path });
}
