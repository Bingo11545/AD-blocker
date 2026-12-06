/**
 * FUTURE XY Link Saver - local link store.
 *
 * Everything lives in chrome.storage.local under one key. No account, no sync, no
 * network requests. All reads are normalised so corrupted or imported data can
 * never break the UI, and every write is validated and capped.
 */
import './constants.js';

export const LINKS_KEY = 'linkSaver';
export const LINKS_VERSION = 1;
export const MAX_LINKS = 10000;
export const MAX_TITLE = 300;
export const MAX_NOTES = 2000;
export const MAX_TAGS = 12;

export const BUILTIN_CATEGORIES = [
  { id: 'unsorted', name: 'Unsorted' },
  { id: 'work', name: 'Work' },
  { id: 'development', name: 'Development' },
  { id: 'learning', name: 'Learning' },
  { id: 'entertainment', name: 'Entertainment' },
  { id: 'shopping', name: 'Shopping' }
];

const FAVICON_PATTERN = /^(https:\/\/|http:\/\/|data:image\/)/i;

export function createId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch (error) {
    /* fall through */
  }
  return `fxy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Validate and canonicalise a URL. Only http(s) is accepted; hash and query are
 * preserved because they can identify distinct content.
 */
export function normalizeUrl(input) {
  if (typeof input !== 'string') return '';
  const value = input.trim();
  if (!value || value.length > 2000) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    url.hostname = url.hostname.toLowerCase();
    if (
      (url.protocol === 'http:' && url.port === '80') ||
      (url.protocol === 'https:' && url.port === '443')
    ) {
      url.port = '';
    }
    return url.href;
  } catch (error) {
    return '';
  }
}

export function domainOf(url) {
  try {
    return new URL(url).hostname;
  } catch (error) {
    return '';
  }
}

export function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, maxLength);
}

export function sanitizeFavicon(value) {
  if (typeof value !== 'string') return '';
  const icon = value.trim();
  if (!icon || icon.length > 200000) return '';
  if (!FAVICON_PATTERN.test(icon)) return '';
  if (/^data:image\/svg\+xml/i.test(icon)) return '';
  return icon;
}

export function sanitizeTags(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  const seen = new Set();
  const tags = [];
  for (const entry of list) {
    const tag = sanitizeText(String(entry || ''), 30);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

export function emptyStore() {
  return {
    version: LINKS_VERSION,
    categories: BUILTIN_CATEGORIES.map((category) => ({ ...category, builtin: true })),
    links: [],
    updatedAt: Date.now()
  };
}

function normalizeLink(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = normalizeUrl(raw.url);
  if (!url) return null;
  const savedAt = Number(raw.savedAt) || Date.now();
  const updatedAt = Number(raw.updatedAt) || savedAt;
  const visitedAt = Number(raw.visitedAt) || 0;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 80) : createId(),
    url,
    title: sanitizeText(raw.title, MAX_TITLE) || domainOf(url),
    domain: domainOf(url),
    favicon: sanitizeFavicon(raw.favicon),
    description: sanitizeText(raw.description, 500),
    notes: sanitizeText(raw.notes, MAX_NOTES),
    categoryId: typeof raw.categoryId === 'string' && raw.categoryId ? raw.categoryId : 'unsorted',
    tags: sanitizeTags(raw.tags),
    favorite: raw.favorite === true,
    savedAt,
    updatedAt,
    visitedAt
  };
}

export function normalizeStore(raw) {
  const store = emptyStore();
  if (!raw || typeof raw !== 'object') return store;

  // `store` already holds the built-in categories, so stored categories are only
  // added when neither their id nor their name is present yet. Without this check a
  // read-modify-write cycle would append a second copy of every category.
  const categoryIdMap = new Map();
  if (Array.isArray(raw.categories)) {
    for (const category of raw.categories) {
      if (!category || typeof category !== 'object') continue;
      const id = sanitizeText(String(category.id || ''), 60);
      const name = sanitizeText(String(category.name || ''), 60);
      if (!id || !name) continue;
      const existingById = store.categories.find((entry) => entry.id === id);
      if (existingById) {
        categoryIdMap.set(id, existingById.id);
        continue;
      }
      const existingByName = store.categories.find(
        (entry) => entry.name.toLowerCase() === name.toLowerCase()
      );
      if (existingByName) {
        categoryIdMap.set(id, existingByName.id);
        continue;
      }
      store.categories.push({
        id,
        name,
        builtin: category.builtin === true,
        createdAt: Number(category.createdAt) || Date.now()
      });
    }
  }
  for (const builtin of BUILTIN_CATEGORIES) {
    if (!store.categories.some((category) => category.id === builtin.id)) {
      store.categories.push({ ...builtin, builtin: true });
    }
  }

  const knownCategories = new Set(store.categories.map((category) => category.id));
  const seenUrls = new Set();
  if (Array.isArray(raw.links)) {
    for (const entry of raw.links) {
      const link = normalizeLink(entry);
      if (!link) continue;
      if (seenUrls.has(link.url)) continue;
      seenUrls.add(link.url);
      link.categoryId = categoryIdMap.get(link.categoryId) || link.categoryId;
      if (!knownCategories.has(link.categoryId)) link.categoryId = 'unsorted';
      store.links.push(link);
      if (store.links.length >= MAX_LINKS) break;
    }
  }
  store.updatedAt = Number(raw.updatedAt) || Date.now();
  return store;
}

export async function getStore() {
  try {
    const stored = await chrome.storage.local.get(LINKS_KEY);
    return normalizeStore(stored[LINKS_KEY]);
  } catch (error) {
    console.error('[FUTURE XY] link store read failed', error);
    return emptyStore();
  }
}

export async function saveStore(store) {
  const normalized = normalizeStore(store);
  normalized.updatedAt = Date.now();
  try {
    await chrome.storage.local.set({ [LINKS_KEY]: normalized });
  } catch (error) {
    console.error('[FUTURE XY] link store write failed', error);
    throw new Error('Could not save links. Local storage may be full.');
  }
  return normalized;
}

export function findDuplicate(store, url) {
  const normalized = normalizeUrl(url);
  if (!normalized) return null;
  return store.links.find((link) => link.url === normalized) || null;
}

export function buildLink(input) {
  const base = normalizeLink({
    ...input,
    id: input && input.id,
    savedAt: input && input.savedAt
  });
  return base;
}

/**
 * Add a link. When it already exists the existing entry is returned instead of
 * creating a duplicate (`duplicate: true`).
 */
export async function addLink(input) {
  const store = await getStore();
  const link = buildLink(input);
  if (!link) throw new Error('Enter a valid http(s) link.');

  const existing = findDuplicate(store, link.url);
  if (existing) {
    return { duplicate: true, link: existing, store };
  }
  if (store.links.length >= MAX_LINKS) {
    throw new Error(`Link Saver is limited to ${MAX_LINKS} links.`);
  }
  store.links.unshift(link);
  const saved = await saveStore(store);
  return { duplicate: false, link, store: saved };
}

export async function updateLink(id, patch) {
  const store = await getStore();
  const index = store.links.findIndex((link) => link.id === id);
  if (index === -1) throw new Error('That link no longer exists.');
  const current = store.links[index];
  const next = normalizeLink({
    ...current,
    ...patch,
    id: current.id,
    savedAt: current.savedAt,
    // Any real edit bumps updatedAt unless the caller pinned it explicitly.
    updatedAt: Number(patch.updatedAt) || Date.now()
  });
  if (!next) throw new Error('That would produce an invalid link.');
  const clash = store.links.find((link) => link.url === next.url && link.id !== current.id);
  if (clash) throw new Error('Another saved link already uses that URL.');
  store.links[index] = next;
  const saved = await saveStore(store);
  return { link: next, store: saved };
}

export async function deleteLink(id) {
  const store = await getStore();
  const before = store.links.length;
  store.links = store.links.filter((link) => link.id !== id);
  await saveStore(store);
  return { removed: before - store.links.length };
}

export async function toggleFavorite(id) {
  const store = await getStore();
  const link = store.links.find((entry) => entry.id === id);
  if (!link) throw new Error('That link no longer exists.');
  link.favorite = !link.favorite;
  await saveStore(store);
  return { link };
}

export async function markVisited(id) {
  const store = await getStore();
  const link = store.links.find((entry) => entry.id === id);
  if (!link) return { updated: false };
  link.visitedAt = Date.now();
  await saveStore(store);
  return { updated: true };
}

// ------------------------------------------------------------------ categories ----

export async function addCategory(name) {
  const clean = sanitizeText(name, 60);
  if (!clean) throw new Error('Category name cannot be empty.');
  const store = await getStore();
  if (store.categories.some((category) => category.name.toLowerCase() === clean.toLowerCase())) {
    throw new Error('A category with that name already exists.');
  }
  const category = { id: createId(), name: clean, builtin: false, createdAt: Date.now() };
  store.categories.push(category);
  await saveStore(store);
  return category;
}

export async function renameCategory(id, name) {
  const clean = sanitizeText(name, 60);
  if (!clean) throw new Error('Category name cannot be empty.');
  const store = await getStore();
  const category = store.categories.find((entry) => entry.id === id);
  if (!category) throw new Error('That category does not exist.');
  if (
    store.categories.some(
      (entry) => entry.id !== id && entry.name.toLowerCase() === clean.toLowerCase()
    )
  ) {
    throw new Error('A category with that name already exists.');
  }
  category.name = clean;
  await saveStore(store);
  return category;
}

/**
 * Delete a category. Links are never deleted with it: they must be moved to another
 * category first (the UI asks the user where).
 */
export async function deleteCategory(id, moveToId) {
  const store = await getStore();
  const category = store.categories.find((entry) => entry.id === id);
  if (!category) throw new Error('That category does not exist.');
  const target = store.categories.find((entry) => entry.id === moveToId && entry.id !== id);
  const affected = store.links.filter((link) => link.categoryId === id);
  if (affected.length && !target) {
    throw new Error('Choose a category to move the saved links into.');
  }
  if (target) {
    affected.forEach((link) => {
      link.categoryId = target.id;
    });
  }
  store.categories = store.categories.filter((entry) => entry.id !== id);
  await saveStore(store);
  return { moved: affected.length, movedTo: target ? target.name : null };
}

// -------------------------------------------------------------------- import ----

export function validateImport(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'That file does not contain an exported link list.' };
  }
  const candidate = raw.linkSaver || raw;
  if (!Array.isArray(candidate.links)) {
    return { ok: false, error: 'No "links" array was found in that file.' };
  }
  if (raw.extension && raw.extension !== 'future-xy-link-saver') {
    return { ok: false, error: 'That file was not exported by FUTURE XY Link Saver.' };
  }
  return { ok: true, data: candidate };
}

/**
 * Import links (and optionally categories) from a parsed JSON payload or bookmark
 * list. Duplicates are skipped and reported.
 */
export async function importLinks(payload, options = {}) {
  const store = await getStore();
  const report = { added: 0, duplicates: 0, invalid: 0, categoriesAdded: 0 };
  const importedCategories = Array.isArray(payload.categories) ? payload.categories : [];
  const categoryMap = new Map();

  for (const category of importedCategories) {
    const name = sanitizeText(String(category && category.name), 60);
    if (!name) continue;
    const existing = store.categories.find(
      (entry) => entry.name.toLowerCase() === name.toLowerCase()
    );
    if (existing) {
      categoryMap.set(category.id, existing.id);
      continue;
    }
    const created = {
      id: createId(),
      name,
      builtin: false,
      createdAt: Date.now()
    };
    store.categories.push(created);
    categoryMap.set(category.id, created.id);
    report.categoriesAdded += 1;
  }

  const fallbackCategory = options.categoryId || 'unsorted';
  for (const entry of payload.links) {
    if (store.links.length >= MAX_LINKS) {
      report.invalid += 1;
      continue;
    }
    const link = normalizeLink({
      ...entry,
      categoryId: categoryMap.get(entry.categoryId) || fallbackCategory
    });
    if (!link) {
      report.invalid += 1;
      continue;
    }
    if (store.links.some((existing) => existing.url === link.url)) {
      report.duplicates += 1;
      continue;
    }
    store.links.push(link);
    report.added += 1;
  }
  await saveStore(store);
  return report;
}

export function exportPayload(store) {
  return {
    extension: 'future-xy-link-saver',
    version: LINKS_VERSION,
    exportedAt: new Date().toISOString(),
    categories: store.categories,
    links: store.links
  };
}

export function stats(store) {
  const now = Date.now();
  const weekAgo = now - 7 * 86_400_000;
  return {
    total: store.links.length,
    favorites: store.links.filter((link) => link.favorite).length,
    recent: store.links.filter((link) => link.savedAt >= weekAgo).length,
    visited: store.links.filter((link) => link.visitedAt > 0).length,
    categories: store.categories.length
  };
}
