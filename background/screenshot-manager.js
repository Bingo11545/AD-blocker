/**
 * FUTURE XY AdBlocker - screenshot engine (service worker side).
 *
 * One capture at a time, owned by the worker so closing the popup cannot stop it:
 *
 *   · validate the tab (Chrome pages and the Web Store cannot be scripted),
 *   · inject content/screenshot-page.js for measuring, scrolling and picking,
 *   · scroll the page in viewport-sized steps and capture each one with
 *     chrome.tabs.captureVisibleTab,
 *   · restore the original scroll position and overlays immediately afterwards,
 *   · stitch in the shared offscreen document (canvas, PNG/JPG/PDF),
 *   · save with chrome.downloads and confirm the result.
 *
 * Progress is mirrored to chrome.storage.session, so reopening the popup shows the
 * live step, and the finished image even after the popup was closed.
 */

import { ensureOffscreen } from './recorder.js';

const FXY = globalThis.FXY;
const MSG = FXY.MSG;
const SHOT = FXY.SCREENSHOT;

const HELPER_FILE = 'content/screenshot-page.js';
const BUSY = ['preparing', 'selecting', 'capturing', 'stitching', 'saving'];
const RESTRICTED = /^(chrome|chrome-untrusted|chrome-extension|edge|brave|opera|vivaldi|about|devtools|view-source|moz-extension|safari-web-extension|data|filesystem):/i;
const RESTRICTED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com', 'microsoftedge.microsoft.com'];

const CANCELLED = new Error('Screenshot cancelled.');

let active = null;
let memoryState = null;
/** The last finished capture, kept in memory so Download can run it again. */
let last = null;

// ------------------------------------------------------------------ helpers ----

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (error) {
    return '';
  }
}

function basename(path) {
  const text = String(path || '');
  const parts = text.split(/[\\/]/);
  return parts[parts.length - 1] || text;
}

function timestampName(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

function buildFilename(title, extension) {
  const clean =
    String(title || 'Screenshot')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'Screenshot';
  return `${SHOT.DOWNLOAD_DIR}/${clean} - ${timestampName()}.${extension}`;
}

function clamp(value, low, high) {
  return Math.min(Math.max(value, low), high);
}

async function readState() {
  const empty = {
    status: 'idle',
    percent: 0,
    message: '',
    error: '',
    mode: '',
    format: 'png',
    quality: 92,
    startedAt: 0,
    finishedAt: 0,
    result: null,
    updatedAt: 0
  };
  try {
    const stored = await chrome.storage.session.get(SHOT.STATE_KEY);
    const value = stored && stored[SHOT.STATE_KEY];
    if (value && typeof value === 'object') return { ...empty, ...value };
  } catch (error) {
    /* session storage can be unavailable in some Chrome builds */
  }
  return memoryState ? { ...empty, ...memoryState } : { ...empty };
}

async function writeState(patch) {
  const next = { ...(await readState()), ...patch, updatedAt: Date.now() };
  memoryState = next;
  try {
    await chrome.storage.session.set({ [SHOT.STATE_KEY]: next });
  } catch (error) {
    try {
      await chrome.storage.local.set({ [SHOT.STATE_KEY]: next });
    } catch (inner) {
      /* the popup reads the in-memory copy while this worker lives */
    }
  }
  return next;
}

function assertCapturable(tab) {
  if (!tab || typeof tab.id !== 'number') throw new Error('Open a website tab first.');
  const url = String(tab.url || tab.pendingUrl || '');
  if (!url) throw new Error('This tab has no address yet. Wait for the page to load.');
  if (RESTRICTED.test(url)) {
    throw new Error(
      'Chrome does not allow screenshots of browser pages, the Chrome Web Store or extension pages. Open a normal website.'
    );
  }
  if (!/^https?:|^file:/i.test(url)) {
    throw new Error('Only http, https and file pages can be captured.');
  }
  if (RESTRICTED_HOSTS.includes(hostOf(url))) {
    throw new Error('Chrome does not allow extensions to capture the Chrome Web Store.');
  }
  return url;
}

async function resolveTab(rawId) {
  if (rawId !== undefined && rawId !== null && rawId !== '') {
    const id = Number(rawId);
    if (!Number.isInteger(id)) throw new Error('That tab is no longer available.');
    try {
      return await chrome.tabs.get(id);
    } catch (error) {
      throw new Error('That tab was closed. Open the page again.');
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('No active tab. Open a website first.');
  return tab;
}

function injectionMessage(error) {
  const text = String((error && error.message) || error || '');
  if (/Cannot access contents|cannot be scripted|Missing host permission|The extensions gallery/i.test(text)) {
    return 'Chrome does not allow extensions to read this page. Open a normal website.';
  }
  if (/No tab with id|frame with id|not found/i.test(text)) {
    return 'The page changed before the screenshot could run. Try again.';
  }
  return text || 'Chrome could not reach this page.';
}

// --------------------------------------------------------------- page bridge ----

async function injectHelper(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: [HELPER_FILE]
    });
    if (!Array.isArray(results) || !results.length) {
      throw new Error('Chrome did not run the screenshot helper on this page.');
    }
  } catch (error) {
    throw new Error(injectionMessage(error));
  }
}

/**
 * Run one operation inside the page helper and return its value. `executeScript`
 * waits for a returned promise, which is how scrolling, settling and user picking are
 * reported back.
 */
async function callOp(tabId, name, payload = {}, timeout = 20_000) {
  const run = chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: (operation, data) => {
      const api = globalThis.__FXY_SCREENSHOT__;
      if (!api || typeof api[operation] !== 'function') {
        return { error: 'The screenshot helper is not loaded on this page.' };
      }
      return api[operation](data);
    },
    args: [name, payload]
  });

  let results;
  if (timeout > 0) {
    results = await Promise.race([
      run,
      sleep(timeout).then(() => {
        throw new Error('The page stopped responding. Try again.');
      })
    ]);
  } else {
    results = await run;
  }

  const first = Array.isArray(results) ? results[0] : null;
  if (!first) throw new Error('Chrome returned no answer from this page.');
  if (first.error) throw new Error(injectionMessage(first.error));
  const value = first.result;
  if (value && typeof value === 'object' && value.error) throw new Error(String(value.error));
  return value;
}

async function cancelPicker(tabId) {
  try {
    await callOp(tabId, 'cancelPicker', {}, 5_000);
  } catch (error) {
    /* the page may already be gone */
  }
}

// -------------------------------------------------------------- capture step ----

/**
 * Capture the visible viewport. Chrome limits captureVisibleTab to about two calls a
 * second, so steps are spaced and a quota error is retried instead of failing.
 */
async function grab(session) {
  const gap = SHOT.CAPTURE_GAP - (Date.now() - (session.lastCaptureAt || 0));
  if (gap > 0) await sleep(gap);

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const options = session.format === 'png' ? { format: 'png' } : { format: 'jpeg', quality: 92 };
      const dataUrl = await chrome.tabs.captureVisibleTab(session.windowId, options);
      if (!dataUrl || !/^data:image\//.test(dataUrl)) {
        throw new Error('Chrome returned an empty screenshot.');
      }
      session.lastCaptureAt = Date.now();
      return dataUrl;
    } catch (error) {
      lastError = error;
      const text = String((error && error.message) || error || '');
      if (/MAX_CAPTURE_VISIBLE_TAB|captureVisibleTab|quota/i.test(text) && attempt < 2) {
        await sleep(800);
        continue;
      }
      break;
    }
  }
  const text = String((lastError && lastError.message) || lastError || '');
  if (/active tab|not visible|cannot be captured/i.test(text)) {
    throw new Error('Chrome could not capture this tab. Keep it visible in its window and try again.');
  }
  throw new Error(text || 'Chrome could not take the screenshot.');
}

// ------------------------------------------------------------------- storage ----

async function update(session, patch) {
  if (session.cancelled && patch.status && patch.status !== 'cancelled') return null;
  return writeState({
    mode: session.mode,
    format: session.format,
    quality: session.quality,
    tabId: session.tabId,
    title: session.title,
    startedAt: session.startedAt,
    ...patch
  });
}

async function askOffscreen(type, payload, timeout) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(
      () => done({ ok: false, error: 'Image processing did not finish in time.' }),
      timeout
    );
    try {
      chrome.runtime.sendMessage({ type, target: 'screenshot', payload }, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          done({ ok: false, error: error.message || 'The image processor is not available.' });
          return;
        }
        done(response || { ok: false, error: 'The image processor returned an empty answer.' });
      });
    } catch (error) {
      done({ ok: false, error: (error && error.message) || 'The image processor is not available.' });
    }
  });
}

async function downloadBlob(url, filename) {
  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
      conflictAction: 'uniquify'
    });
  } catch (error) {
    throw new Error(
      `Chrome could not start the download: ${(error && error.message) || 'unknown error'}.`
    );
  }
  if (typeof downloadId !== 'number') throw new Error('Chrome did not start the download.');
  return downloadId;
}

async function waitForDownload(downloadId, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let item = null;
  while (Date.now() < deadline) {
    try {
      const [found] = await chrome.downloads.search({ id: downloadId });
      if (found) {
        item = found;
        if (found.state !== 'in_progress') break;
      }
    } catch (error) {
      break;
    }
    await sleep(350);
  }
  return item;
}

// ------------------------------------------------------------------ the run ----

async function run(session) {
  let stitched = null;
  let restored = false;
  let notice = '';

  try {
    const ready = await ensureOffscreen().catch(() => false);
    if (!ready) {
      throw new Error('Chrome could not start the image processor. Update Chrome to version 116 or newer.');
    }

    await update(session, {
      status: 'preparing',
      percent: 2,
      message: 'Reading the page…',
      error: '',
      result: null
    });

    await injectHelper(session.tabId);
    const prepared = await callOp(session.tabId, 'prepare');
    if (!prepared || !prepared.innerWidth) {
      throw new Error('The page size could not be read. Reload the page and try again.');
    }

    let region = null;
    if (session.mode === 'area' || session.mode === 'element') {
      const advice =
        session.mode === 'area'
          ? 'Drag a rectangle on the page. Press Esc to cancel.'
          : 'Click the page element to capture it. Press Esc to cancel.';
      await update(session, { status: 'selecting', percent: 3, message: advice });
      if (session.cancelled) throw CANCELLED;
      const picked = await callOp(
        session.tabId,
        session.mode === 'area' ? 'pickArea' : 'pickElement',
        {},
        180_000
      );
      if (!picked || picked.cancelled) throw CANCELLED;
      if (!picked.rect || picked.rect.width < 4 || picked.rect.height < 4) {
        throw new Error('The selection was too small. Try again and drag a larger area.');
      }
      region = picked.rect;
      if (picked.selector) session.selector = picked.selector;
    }

    const metrics = await callOp(session.tabId, 'measure');
    if (!metrics || !metrics.innerHeight) {
      throw new Error('The page size could not be read. Reload the page and try again.');
    }

    const viewportWidth = Math.max(1, metrics.innerWidth);
    const viewportHeight = Math.max(1, metrics.innerHeight);
    const scrollbarWidth = Math.max(0, viewportWidth - (metrics.clientWidth || viewportWidth));
    const contentWidth = Math.max(1, (metrics.clientWidth || viewportWidth));

    let rangeTop;
    let rangeHeight;
    let cropLeft;
    let cropWidth;
    let startY;

    if (session.mode === 'visible') {
      rangeTop = Math.max(0, metrics.scrollY);
      rangeHeight = Math.min(viewportHeight, Math.max(1, metrics.scrollHeight - rangeTop));
      cropLeft = Math.max(0, metrics.scrollX);
      cropWidth = Math.max(1, contentWidth);
      startY = rangeTop;
    } else if (region) {
      rangeTop = clamp(region.y, 0, Math.max(0, metrics.scrollHeight - 1));
      rangeHeight = Math.max(
        1,
        Math.min(region.y + region.height, metrics.scrollHeight) - rangeTop
      );
      cropLeft = clamp(region.x, 0, Math.max(0, metrics.scrollWidth - 1));
      cropWidth = Math.max(
        1,
        Math.min(region.width, Math.max(1, metrics.scrollWidth - cropLeft))
      );
      startY = rangeTop;
    } else {
      rangeTop = 0;
      rangeHeight = Math.max(1, metrics.scrollHeight);
      cropLeft = Math.max(0, Math.min(metrics.scrollX, Math.max(0, metrics.scrollWidth - 1)));
      cropWidth = Math.max(1, Math.min(contentWidth, metrics.scrollWidth - cropLeft));
      startY = 0;
    }

    await update(session, {
      status: 'capturing',
      percent: 6,
      message:
        session.mode === 'visible'
          ? 'Capturing the visible area…'
          : `Capturing ${Math.max(1, Math.ceil(rangeHeight / viewportHeight))} section(s)…`
    });

    const shots = [];
    const totalSteps = Math.max(1, Math.ceil(rangeHeight / viewportHeight));
    let y = startY;
    let guard = 0;
    let truncated = false;

    while (guard < SHOT.MAX_STEPS) {
      guard += 1;
      if (session.cancelled) throw CANCELLED;

      if (shots.length > 0) await callOp(session.tabId, 'hideFixed');
      const scroll = await callOp(session.tabId, 'scrollToPoint', { y });
      await callOp(session.tabId, 'settle', { timeout: session.mode === 'visible' ? 500 : 1400 });

      const actual = Math.round((scroll && scroll.scrollY) || 0);
      const previousTop = shots.length ? shots[shots.length - 1].top : null;
      // The page stopped scrolling (short page, or content shrank): the last capture
      // already covers the remaining pixels.
      if (previousTop !== null && actual <= previousTop) break;

      const dataUrl = await grab(session);
      shots.push({ dataUrl, top: actual });

      const bottom = actual + viewportHeight;
      const percent = Math.min(91, 6 + Math.round((Math.min(shots.length, totalSteps) / totalSteps) * 84));
      await update(session, {
        percent,
        message: `Captured section ${shots.length} of ${totalSteps}.`
      });

      if (session.mode === 'visible') break;
      if (bottom >= rangeTop + rangeHeight - 2) break;

      const next = Math.min(actual + viewportHeight, rangeTop + rangeHeight - viewportHeight);
      if (next <= actual) break;
      y = Math.max(0, next);
    }

    if (!shots.length) throw new Error('Nothing was captured. The page may have closed.');

    if (guard >= SHOT.MAX_STEPS && shots.length >= SHOT.MAX_STEPS) {
      truncated = true;
      notice = `The page is very long, so the capture stops after ${shots.length} screens.`;
    }

    // Restore the page before the slow image work, so the user is never left at the
    // bottom of a page with hidden headers.
    await callOp(session.tabId, 'restore').catch(() => {});
    restored = true;

    if (session.cancelled) throw CANCELLED;

    await update(session, {
      status: 'stitching',
      percent: 92,
      message: `Joining ${shots.length} section${shots.length === 1 ? '' : 's'}…`
    });

    const response = await askOffscreen(
      MSG.SCREENSHOT_STITCH,
      {
        shots,
        rangeTop,
        rangeHeight,
        viewportWidth,
        viewportHeight,
        cropLeft,
        cropWidth,
        scrollbarWidth,
        background: metrics.background || '#ffffff',
        format: session.format,
        quality: session.quality
      },
      180_000
    );

    if (!response || response.ok === false || !response.url) {
      throw new Error((response && response.error) || 'The sections could not be joined into one image.');
    }
    stitched = response;

    if (session.cancelled) throw CANCELLED;

    await update(session, {
      status: 'saving',
      percent: 97,
      message: 'Saving the file to your Downloads folder…'
    });

    const filename = buildFilename(session.title || metrics.title, stitched.extension);
    const downloadId = await downloadBlob(stitched.url, filename);
    const item = await waitForDownload(downloadId);

    if (item && item.state === 'interrupted') {
      throw new Error(`Chrome stopped the download: ${item.error || 'unknown reason'}.`);
    }

    const savedName = basename((item && item.filename) || filename);
    const result = {
      filename: savedName,
      path: (item && item.filename) || '',
      downloadId,
      width: stitched.width,
      height: stitched.height,
      size: stitched.size,
      mime: stitched.mime,
      format: session.format,
      scaled: stitched.scaled === true,
      shots: shots.length,
      preview: stitched.preview || '',
      url: stitched.url,
      completed: Boolean(item && item.state === 'complete'),
      urlLabel: session.title || metrics.title || '',
      selector: session.selector || '',
      notice
    };

    last = { url: stitched.url, filename: savedName, preview: result.preview };

    await update(session, {
      status: 'done',
      percent: 100,
      finishedAt: Date.now(),
      message: result.completed
        ? `Saved ${savedName}.`
        : `Download started: ${savedName}.`,
      result
    });

    return result;
  } catch (error) {
    const cancelled = error === CANCELLED || (error && error.message === CANCELLED.message);
    if (!restored && session.tabId) {
      await callOp(session.tabId, 'restore').catch(() => {});
    }
    if (last && last.url && stitched && stitched.url && stitched.url !== last.url) {
      askOffscreen(MSG.SCREENSHOT_RELEASE, { url: stitched.url }, 5_000).catch(() => {});
    }

    await writeState({
      status: cancelled ? 'cancelled' : 'error',
      percent: cancelled ? 0 : 100,
      finishedAt: Date.now(),
      error: cancelled ? '' : (error && error.message) || 'The screenshot failed.',
      message: cancelled ? 'Capture cancelled. The page was restored.' : '',
      mode: session.mode,
      format: session.format,
      quality: session.quality,
      tabId: session.tabId,
      title: session.title,
      startedAt: session.startedAt,
      result: null
    });
    return null;
  } finally {
    if (active === session) active = null;
  }
}

// ------------------------------------------------------------------- public ----

function normalizeStart(payload = {}) {
  const mode = SHOT.MODES.includes(payload.mode) ? payload.mode : 'full';
  const format = SHOT.FORMATS.includes(payload.format) ? payload.format : 'png';
  const quality = clamp(Number(payload.quality) || 92, 40, 100);
  return { mode, format, quality };
}

/** Start a capture. The work continues after the response, so the popup can close. */
export async function startScreenshot(payload = {}) {
  if (active) {
    throw new Error('A screenshot is already running. Wait for it to finish or cancel it.');
  }

  const tab = await resolveTab(payload.tabId);
  const url = assertCapturable(tab);
  const settings = normalizeStart(payload);

  const session = {
    id: `shot-${Date.now().toString(36)}`,
    ...settings,
    tabId: tab.id,
    windowId: tab.windowId,
    title: String(tab.title || '').trim(),
    url,
    startedAt: Date.now(),
    cancelled: false,
    lastCaptureAt: 0,
    selector: ''
  };

  // A new capture replaces the previous in-memory image.
  if (last && last.url) {
    askOffscreen(MSG.SCREENSHOT_RELEASE, { url: last.url }, 5_000).catch(() => {});
  }
  last = null;

  active = session;
  await writeState({
    status: 'preparing',
    percent: 1,
    message: 'Starting the screenshot…',
    error: '',
    result: null,
    mode: session.mode,
    format: session.format,
    quality: session.quality,
    tabId: session.tabId,
    title: session.title,
    startedAt: session.startedAt,
    finishedAt: 0
  });

  run(session).catch((error) => {
    console.warn('[FUTURE XY] screenshot run failed', error);
    if (active === session) active = null;
  });

  return { started: true, id: session.id, mode: session.mode, format: session.format };
}

/** Current state, including the last finished image, for a reopened popup. */
export async function screenshotStatus() {
  const state = await readState();
  // `active` only exists in this worker instance: a busy state with no live session
  // means the worker restarted or the capture was orphaned. Say so instead of
  // leaving the popup on a frozen progress bar.
  if (!active && BUSY.includes(state.status)) {
    return {
      success: true,
      state: {
        ...state,
        status: 'error',
        percent: 0,
        error: 'The capture stopped before it finished. Try again.',
        result: null
      }
    };
  }
  return { success: true, state };
}

/** Ask the running capture to stop. The page is restored on the way out. */
export async function cancelScreenshot() {
  const session = active;
  if (!session) {
    const state = await readState();
    if (BUSY.includes(state.status)) {
      await writeState({
        status: 'cancelled',
        percent: 0,
        message: 'Capture cancelled.',
        error: '',
        result: null
      });
      return { success: true, cancelled: true };
    }
    return { success: true, cancelled: false, message: 'No screenshot is running.' };
  }

  session.cancelled = true;
  await cancelPicker(session.tabId);
  await writeState({
    status: 'capturing',
    percent: Number(memoryState && memoryState.percent) || 0,
    message: 'Cancelling and restoring the page…'
  });
  return { success: true, cancelled: true };
}

/** Download the last finished image again, while it is still in memory. */
export async function downloadLastScreenshot() {
  if (!last || !last.url) {
    throw new Error('There is no finished screenshot in memory. Capture a new one.');
  }
  const extension = /\.pdf$/i.test(last.filename)
    ? 'pdf'
    : /\.jpg$/i.test(last.filename)
      ? 'jpg'
      : 'png';
  const filename = buildFilename(
    String(last.filename).replace(/\.[a-z0-9]+$/i, '').replace(/ - \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}$/, ''),
    extension
  );
  const downloadId = await downloadBlob(last.url, filename);
  const item = await waitForDownload(downloadId);
  if (item && item.state === 'interrupted') {
    throw new Error(`Chrome stopped the download: ${item.error || 'unknown reason'}.`);
  }
  return {
    success: true,
    filename: basename((item && item.filename) || filename),
    path: (item && item.filename) || '',
    downloadId
  };
}

/** Called by the worker after a tab navigates: a pending selection is gone. */
export function screenshotTabClosed(tabId) {
  if (active && active.tabId === tabId) {
    active.cancelled = true;
    cancelPicker(tabId);
  }
}
