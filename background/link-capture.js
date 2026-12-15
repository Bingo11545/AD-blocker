/**
 * Captures page metadata for FUTURE XY Link Saver.
 *
 * The service worker does the capture so popup, context menu and keyboard shortcut
 * all behave identically. Metadata is best effort and strictly bounded in time: the
 * URL and title are always saved even when a page blocks script injection, and a
 * page that never answers the injection cannot stall the save (the previous version
 * could wait forever there, which left the popup without a response).
 */
import './../utils/constants.js';
import {
  getStore,
  addLink,
  updateLink,
  normalizeUrl,
  domainOf,
  sanitizeText,
  sanitizeFavicon,
  MAX_TITLE,
  MAX_NOTES
} from './../utils/link-store.js';

const CAPTURE_TIMEOUT = 4000;

/** Addresses Chrome does not let an extension read, with a human explanation. */
function restrictedMessage(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    return 'That page address is not valid, so it cannot be saved.';
  }

  const scheme = parsed.protocol;
  if (scheme === 'chrome:' || scheme === 'chrome-untrusted:' || scheme === 'edge:' || scheme === 'about:') {
    return 'Chrome does not let extensions read its own pages (chrome://…), so this page cannot be saved. Open a normal website and try again.';
  }
  if (scheme === 'chrome-extension:' || scheme === 'moz-extension:') {
    return 'Other extension pages cannot be saved. Open a normal website and try again.';
  }
  if (scheme === 'file:') {
    return 'Local file pages cannot be saved by FUTURE XY.';
  }
  if (scheme === 'view-source:' || scheme === 'devtools:') {
    return 'Browser-internal pages cannot be saved.';
  }
  if (scheme !== 'http:' && scheme !== 'https:') {
    return `Pages with a ${scheme} address cannot be saved. Only normal http and https pages are supported.`;
  }
  return '';
}

function isRestrictedStore(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'chromewebstore.google.com' ||
      ((host === 'chrome.google.com' || host === 'chrome.google.cn') &&
        parsed.pathname.startsWith('/webstore'))
    );
  } catch (error) {
    return false;
  }
}

/**
 * Read title, description and icon inside the page.
 * Runs in the page, so it must be fully self-contained.
 */
function pageMetadata() {
  const result = { title: '', description: '', favicon: '', injected: false };
  try {
    result.title = typeof document.title === 'string' ? document.title : '';
  } catch (error) {
    /* ignore */
  }
  try {
    const pick = (selectors) => {
      for (const selector of selectors) {
        const node = document.querySelector(selector);
        const value = node ? node.getAttribute('content') : '';
        if (value && value.trim()) return value.trim();
      }
      return '';
    };
    result.description = pick([
      'meta[name="description"]',
      'meta[property="og:description"]',
      'meta[name="twitter:description"]',
      'meta[itemprop="description"]'
    ]).slice(0, 500);
  } catch (error) {
    /* ignore */
  }
  try {
    const icon = document.querySelector(
      'link[rel~="icon"][href], link[rel="shortcut icon"][href], link[rel="apple-touch-icon"][href]'
    );
    if (icon && icon.getAttribute('href')) {
      result.favicon = new URL(icon.getAttribute('href'), location.href).href;
    }
  } catch (error) {
    /* ignore */
  }
  result.injected = true;
  return result;
}

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(null);
    }, ms);
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

async function capturePageMeta(tab) {
  const empty = { title: '', description: '', favicon: '', injected: false };
  if (!tab || typeof tab.id !== 'number') return empty;
  const injection = chrome.scripting
    .executeScript({ target: { tabId: tab.id, frameIds: [0] }, func: pageMetadata })
    .then((results) => {
      const value = Array.isArray(results) ? results[0]?.result : null;
      return value && typeof value === 'object' ? value : null;
    });
  const captured = await withTimeout(injection, CAPTURE_TIMEOUT);
  if (!captured) return empty;
  return {
    title: typeof captured.title === 'string' ? captured.title : '',
    description: typeof captured.description === 'string' ? captured.description : '',
    favicon: typeof captured.favicon === 'string' ? captured.favicon : '',
    injected: captured.injected === true
  };
}

/**
 * Save the current page.
 *
 * The record is written before anything is reported back, and an existing URL is
 * updated (metadata + updatedAt) instead of being duplicated.
 *
 * @returns {Promise<{duplicate:boolean, updated:boolean, link:object, warnings:string[]}>}
 */
export async function savePage(tab, payload = {}) {
  if (!tab || typeof tab.id !== 'number') {
    throw new Error('No active tab to save. Open the page you want to keep and try again.');
  }
  const rawUrl = typeof tab.url === 'string' ? tab.url : '';
  if (!rawUrl) {
    throw new Error('Chrome did not report this tab\u2019s address, so it cannot be saved. Reload the page and try again.');
  }

  const restricted = restrictedMessage(rawUrl);
  if (restricted) throw new Error(restricted);

  const url = normalizeUrl(rawUrl);
  if (!url) throw new Error('Only normal http and https pages can be saved.');

  const store = await getStore();
  const existing = store.links.find((link) => link.url === url) || null;
  const captured = await capturePageMeta(tab);

  // Chrome substitutes the address for the title when a page has no <title>, so a
  // title that is really just the URL is treated as missing.
  const rawTitle = sanitizeText(captured.title || tab.title || '', MAX_TITLE);
  const bareUrl = url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
  const titleIsUrl =
    !rawTitle ||
    /^https?:\/\//i.test(rawTitle) ||
    rawTitle === rawUrl ||
    rawTitle.replace(/^https?:\/\//i, '').replace(/\/$/, '') === bareUrl;
  const title = titleIsUrl ? domainOf(url) : rawTitle;
  const favicon = sanitizeFavicon(captured.favicon || tab.favIconUrl || '');
  const description = sanitizeText(captured.description, 500);
  const notes = sanitizeText(payload.notes, MAX_NOTES);
  const webStore = isRestrictedStore(url);

  const warnings = [];
  if (!captured.injected) {
    warnings.push(
      webStore
        ? 'Chrome Web Store pages block extension scripts, so only the title and address could be saved.'
        : 'This page blocks extension scripts, so its description and icon could not be read.'
    );
  } else {
    if (!description) warnings.push('This page does not declare a description.');
    if (!favicon) warnings.push('No favicon was found for this page.');
  }

  if (existing) {
    const patch = { updatedAt: Date.now() };
    if (title && title !== existing.title) patch.title = title;
    if (favicon && favicon !== existing.favicon) patch.favicon = favicon;
    if (description && description !== existing.description) patch.description = description;
    if (notes) patch.notes = notes;
    if (payload.categoryId) patch.categoryId = payload.categoryId;
    if (Array.isArray(payload.tags) && payload.tags.length) patch.tags = payload.tags;
    if (payload.favorite === true) patch.favorite = true;

    const { link } = await updateLink(existing.id, patch);
    return { duplicate: true, updated: true, link, warnings };
  }

  const { link } = await addLink({
    url,
    title,
    favicon,
    description,
    notes,
    categoryId: payload.categoryId,
    tags: payload.tags,
    favorite: payload.favorite
  });
  return { duplicate: false, updated: false, link, warnings };
}

/**
 * Save an arbitrary link (context menu "Save this link").
 */
export async function saveLink(tab, payload = {}) {
  const url = normalizeUrl(payload.url);
  if (!url) throw new Error('That link is not a valid http(s) address.');

  const store = await getStore();
  const existing = store.links.find((link) => link.url === url) || null;
  const captured = tab ? await capturePageMeta(tab) : { title: '', favicon: '', injected: false };
  const title =
    sanitizeText(payload.title, MAX_TITLE) ||
    sanitizeText(captured.title, MAX_TITLE) ||
    sanitizeText(tab && tab.title ? tab.title : '', MAX_TITLE) ||
    domainOf(url);
  const favicon = sanitizeFavicon(payload.favicon || captured.favicon || (tab ? tab.favIconUrl : '') || '');
  const notes = sanitizeText(payload.notes, MAX_NOTES);

  if (existing) {
    const patch = { updatedAt: Date.now() };
    if (title && title !== existing.title) patch.title = title;
    if (favicon && favicon !== existing.favicon) patch.favicon = favicon;
    if (notes) patch.notes = notes;
    if (payload.categoryId) patch.categoryId = payload.categoryId;
    const { link } = await updateLink(existing.id, patch);
    const next = await getStore();
    return { link, total: next.links.length, duplicate: true, updated: true };
  }

  const { link } = await addLink({
    url,
    title,
    favicon,
    description: '',
    notes,
    categoryId: payload.categoryId
  });
  const next = await getStore();
  return { link, total: next.links.length, duplicate: false, updated: false };
}

export async function listLinks({ limit = 5, url = '' } = {}) {
  const store = await getStore();
  const wanted = url ? normalizeUrl(url) : '';
  return {
    total: store.links.length,
    favorites: store.links.filter((link) => link.favorite).length,
    // Every surface needs the real category ids; a missing list made the floating
    // circle save with an id it had never read.
    categories: store.categories.map((category) => ({
      id: category.id,
      name: category.name,
      builtin: category.builtin === true
    })),
    existing: wanted ? store.links.find((link) => link.url === wanted) || null : null,
    recent: store.links
      .slice()
      .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
      .slice(0, Math.max(1, Math.min(20, Number(limit) || 5)))
      .map((link) => ({
        id: link.id,
        title: link.title,
        url: link.url,
        domain: link.domain,
        savedAt: link.savedAt,
        updatedAt: link.updatedAt,
        favorite: link.favorite
      }))
  };
}
