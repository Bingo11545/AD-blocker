/**
 * FUTURE XY Link Saver dashboard.
 *
 * All data lives in chrome.storage.local through utils/link-store.js; this page never
 * talks to a server. Every rendered string is inserted with textContent, so an
 * imported bookmark titled `<img onerror=...>` is displayed as text, never executed.
 */
import { sendMessage, formatNumber, timeAgo } from '../utils/messaging.js';
import {
  getStore,
  addLink,
  updateLink,
  deleteLink,
  toggleFavorite,
  markVisited,
  addCategory,
  renameCategory,
  deleteCategory,
  importLinks,
  exportPayload,
  stats,
  findDuplicate,
  normalizeUrl,
  sanitizeText
} from '../utils/link-store.js';

const FXY = globalThis.FXY;
if (!FXY) {
  document.body.textContent =
    'FUTURE XY could not load its constants script. Reload the extension on chrome://extensions.';
  throw new Error('FUTURE XY constants missing.');
}

const MSG = FXY.MSG;

const ui = {
  statTotal: document.getElementById('statTotal'),
  statFavorites: document.getElementById('statFavorites'),
  statRecent: document.getElementById('statRecent'),
  statVisited: document.getElementById('statVisited'),
  addForm: document.getElementById('addForm'),
  addUrl: document.getElementById('addUrl'),
  addTitle: document.getElementById('addTitle'),
  addTags: document.getElementById('addTags'),
  addNotes: document.getElementById('addNotes'),
  addCategory: document.getElementById('addCategory'),
  addBtn: document.getElementById('addBtn'),
  addStatus: document.getElementById('addStatus'),
  duplicateBox: document.getElementById('duplicateBox'),
  duplicateText: document.getElementById('duplicateText'),
  duplicateUpdate: document.getElementById('duplicateUpdate'),
  duplicateCancel: document.getElementById('duplicateCancel'),
  saveCurrentTab: document.getElementById('saveCurrentTab'),
  searchInput: document.getElementById('searchInput'),
  sortSelect: document.getElementById('sortSelect'),
  manageCats: document.getElementById('manageCats'),
  categoryChips: document.getElementById('categoryChips'),
  resultCount: document.getElementById('resultCount'),
  storageNote: document.getElementById('storageNote'),
  linkList: document.getElementById('linkList'),
  emptyState: document.getElementById('emptyState'),
  emptyTitle: document.getElementById('emptyTitle'),
  emptyText: document.getElementById('emptyText'),
  importInput: document.getElementById('importInput'),
  exportJson: document.getElementById('exportJson'),
  exportBookmarks: document.getElementById('exportBookmarks'),
  openBlocker: document.getElementById('openBlocker'),
  modal: document.getElementById('modal'),
  modalTitle: document.getElementById('modalTitle'),
  modalBody: document.getElementById('modalBody'),
  modalFoot: document.getElementById('modalFoot'),
  modalClose: document.getElementById('modalClose'),
  toast: document.getElementById('toast')
};

const state = {
  store: null,
  filter: 'all',
  query: '',
  sort: 'saved-desc',
  pendingInput: null,
  duplicate: null,
  loading: true
};

let toastTimer = null;
let searchTimer = null;

// ------------------------------------------------------------------ helpers ----

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toast(message, kind = '') {
  ui.toast.textContent = message;
  ui.toast.className = `toast show ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.className = 'toast';
  }, 3600);
}

function setAddStatus(message, kind = '') {
  ui.addStatus.textContent = message;
  ui.addStatus.className = `add-status ${kind}`;
}

function categoryName(id) {
  const found = state.store?.categories.find((category) => category.id === id);
  return found ? found.name : 'Unsorted';
}

function countByCategory(id) {
  if (!state.store) return 0;
  return state.store.links.filter((link) => link.categoryId === id).length;
}

function download(filename, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function todayStamp() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// ------------------------------------------------------------------- render ----

function renderStats() {
  const summary = stats(state.store);
  ui.statTotal.textContent = formatNumber(summary.total);
  ui.statFavorites.textContent = formatNumber(summary.favorites);
  ui.statRecent.textContent = formatNumber(summary.recent);
  ui.statVisited.textContent = formatNumber(summary.visited);
  ui.storageNote.textContent = state.store.updatedAt
    ? `Local data · updated ${timeAgo(state.store.updatedAt)}`
    : '';
}

function makeChip(label, id, count) {
  const button = el('button', 'chip', label);
  button.type = 'button';
  button.dataset.filter = id;
  if (state.filter === id) button.classList.add('active');
  button.append(el('span', 'count', String(count)));
  button.addEventListener('click', () => {
    state.filter = id;
    if (id !== 'all' && id !== 'favorites' && ui.addCategory) {
      ui.addCategory.value = id;
    }
    render();
  });
  return button;
}

function renderChips() {
  ui.categoryChips.textContent = '';
  const total = state.store.links.length;
  const favorites = state.store.links.filter((link) => link.favorite).length;
  ui.categoryChips.append(makeChip('All links', 'all', total));
  ui.categoryChips.append(makeChip('Favorites', 'favorites', favorites));
  for (const category of state.store.categories) {
    ui.categoryChips.append(makeChip(category.name, category.id, countByCategory(category.id)));
  }
}

function renderCategorySelect() {
  const current = ui.addCategory.value;
  ui.addCategory.textContent = '';
  for (const category of state.store.categories) {
    const option = document.createElement('option');
    option.value = category.id;
    option.textContent = category.name;
    ui.addCategory.append(option);
  }
  if ([...ui.addCategory.options].some((option) => option.value === current)) {
    ui.addCategory.value = current;
  } else if (state.filter !== 'all' && state.filter !== 'favorites') {
    ui.addCategory.value = state.filter;
  }
}

function visibleLinks() {
  const query = state.query.trim().toLowerCase();
  const categoryNames = new Map(
    state.store.categories.map((category) => [category.id, category.name.toLowerCase()])
  );

  let list = state.store.links.slice();
  if (state.filter === 'favorites') list = list.filter((link) => link.favorite);
  else if (state.filter !== 'all') list = list.filter((link) => link.categoryId === state.filter);

  if (query) {
    list = list.filter((link) => {
      const haystack = [
        link.title,
        link.url,
        link.domain,
        link.notes,
        link.description,
        (link.tags || []).join(' '),
        categoryNames.get(link.categoryId) || ''
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }

  const sorters = {
    'saved-desc': (a, b) => b.savedAt - a.savedAt,
    'saved-asc': (a, b) => a.savedAt - b.savedAt,
    alpha: (a, b) => (a.title || a.domain).localeCompare(b.title || b.domain),
    visited: (a, b) => (b.visitedAt || 0) - (a.visitedAt || 0) || b.savedAt - a.savedAt
  };
  list.sort(sorters[state.sort] || sorters['saved-desc']);
  return list;
}

function buildFavicon(link) {
  const box = el('div', 'favicon', (link.domain || '?').charAt(0).toUpperCase());
  if (link.favicon && /^https?:\/\//i.test(link.favicon)) {
    const img = document.createElement('img');
    img.src = link.favicon;
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => img.remove());
    box.append(img);
  }
  return box;
}

function openLink(link) {
  try {
    chrome.tabs.create({ url: link.url, active: true });
  } catch (error) {
    window.open(link.url, '_blank', 'noopener');
  }
  markVisited(link.id)
    .then(() => reload({ silent: true }))
    .catch(() => {});
}

function buildLinkCard(link) {
  const card = el('article', 'link-card');

  const main = el('div', 'link-main');
  main.append(buildFavicon(link));

  const text = el('div', 'link-text');
  const titleRow = el('div', 'link-title-row');
  const title = el('h3', 'link-title');
  const anchor = document.createElement('a');
  anchor.href = link.url;
  anchor.target = '_blank';
  anchor.rel = 'noreferrer noopener';
  anchor.textContent = link.title || link.domain;
  anchor.addEventListener('click', (event) => {
    event.preventDefault();
    openLink(link);
  });
  title.append(anchor);
  titleRow.append(title, el('span', 'tag-cat', categoryName(link.categoryId)));
  if (link.favorite) {
    const star = el('span', 'tag-cat', '★ Favorite');
    star.style.color = 'var(--warn)';
    titleRow.append(star);
  }

  const url = el('p', 'link-url', link.url);
  url.title = link.url;
  text.append(titleRow, url);

  if (link.description) text.append(el('p', 'link-desc', link.description));
  if (link.notes) text.append(el('p', 'link-notes', link.notes));

  if (Array.isArray(link.tags) && link.tags.length) {
    const tags = el('div', 'link-tags');
    for (const tag of link.tags) tags.append(el('span', 'tag', `#${tag}`));
    text.append(tags);
  }

  main.append(text);

  const side = el('div', 'link-side');
  const date = el('span', 'link-date');
  date.textContent = link.visitedAt
    ? `Saved ${new Date(link.savedAt).toLocaleDateString()} · visited ${timeAgo(link.visitedAt)}`
    : `Saved ${new Date(link.savedAt).toLocaleDateString()}`;
  side.append(date);

  const actions = el('div', 'link-actions');

  const fav = el('button', 'fav-btn', link.favorite ? '★' : '☆');
  fav.type = 'button';
  fav.setAttribute('aria-pressed', link.favorite ? 'true' : 'false');
  fav.setAttribute('aria-label', link.favorite ? 'Remove from favorites' : 'Add to favorites');
  fav.title = fav.getAttribute('aria-label');
  fav.addEventListener('click', async () => {
    try {
      await toggleFavorite(link.id);
      await reload({ silent: true });
    } catch (error) {
      toast(error.message || 'Could not update favorites.', 'error');
    }
  });

  const open = el('button', 'btn small', 'Open');
  open.type = 'button';
  open.addEventListener('click', () => openLink(link));

  const edit = el('button', 'btn small ghost', 'Edit');
  edit.type = 'button';
  edit.addEventListener('click', () => openEditModal(link));

  const remove = el('button', 'btn small danger', 'Delete');
  remove.type = 'button';
  remove.addEventListener('click', () => openDeleteModal(link));

  actions.append(fav, open, edit, remove);
  side.append(actions);

  card.append(main, side);
  return card;
}

function renderList() {
  const list = visibleLinks();
  ui.linkList.textContent = '';
  for (const link of list) ui.linkList.append(buildLinkCard(link));

  const hasLinks = state.store.links.length > 0;
  ui.emptyState.classList.toggle('hidden', list.length > 0);
  if (!list.length) {
    if (!hasLinks) {
      ui.emptyTitle.textContent = 'No links yet';
      ui.emptyText.textContent =
        'Save this page from the extension popup, right-click a link, press Alt+Shift+S, or paste a URL above. All links stay in your browser.';
    } else if (state.query) {
      ui.emptyTitle.textContent = 'Nothing matches that search';
      ui.emptyText.textContent = `No saved link contains “${state.query}”. Try another word or clear the search.`;
    } else if (state.filter === 'favorites') {
      ui.emptyTitle.textContent = 'No favorites yet';
      ui.emptyText.textContent = 'Press the star on any saved link to keep it here.';
    } else {
      ui.emptyTitle.textContent = 'This category is empty';
      ui.emptyText.textContent = 'Move a link here from its Edit dialog, or save a new link into it.';
    }
  }

  const total = state.store.links.length;
  ui.resultCount.textContent = state.query
    ? `${formatNumber(list.length)} of ${formatNumber(total)} links match`
    : `${formatNumber(list.length)} ${list.length === 1 ? 'link' : 'links'}${state.filter === 'all' ? '' : ' shown'}`;
}

function render() {
  if (!state.store) return;
  renderStats();
  renderChips();
  renderCategorySelect();
  renderList();
}

async function reload({ silent = false } = {}) {
  const previousFilter = state.filter;
  state.store = await getStore();
  if (previousFilter !== 'all' && previousFilter !== 'favorites') {
    if (!state.store.categories.some((category) => category.id === previousFilter)) {
      state.filter = 'all';
    }
  }
  state.loading = false;
  render();
  if (!silent) return;
}

// --------------------------------------------------------------------- add ----

function readAddInput() {
  return {
    url: ui.addUrl.value.trim(),
    title: ui.addTitle.value.trim(),
    notes: ui.addNotes.value.trim(),
    tags: ui.addTags.value.trim(),
    categoryId: ui.addCategory.value
  };
}

function clearAddForm() {
  ui.addUrl.value = '';
  ui.addTitle.value = '';
  ui.addTags.value = '';
  ui.addNotes.value = '';
  hideDuplicate();
}

function hideDuplicate() {
  state.duplicate = null;
  state.pendingInput = null;
  ui.duplicateBox.classList.add('hidden');
}

async function submitAdd(event) {
  event.preventDefault();
  hideDuplicate();
  const input = readAddInput();
  if (!input.url) {
    setAddStatus('Enter a URL to save.', 'error');
    ui.addUrl.focus();
    return;
  }
  if (!normalizeUrl(input.url)) {
    setAddStatus('That is not a valid http(s) URL. Only web links can be saved.', 'error');
    return;
  }

  ui.addBtn.disabled = true;
  setAddStatus('Saving…');
  try {
    const result = await addLink(input);
    if (result.duplicate) {
      state.duplicate = result.link;
      state.pendingInput = input;
      ui.duplicateText.textContent = `“${
        result.link.title || result.link.url
      }” is already saved. Update that entry with the details you just entered, or keep it untouched.`;
      ui.duplicateBox.classList.remove('hidden');
      setAddStatus('This URL is already in your library.', 'error');
      return;
    }
    clearAddForm();
    setAddStatus('Link saved.', 'ok');
    await reload({ silent: true });
  } catch (error) {
    setAddStatus(error.message || 'The link could not be saved.', 'error');
  } finally {
    ui.addBtn.disabled = false;
  }
}

async function applyDuplicateUpdate() {
  if (!state.duplicate || !state.pendingInput) return;
  const input = state.pendingInput;
  const existing = state.duplicate;
  try {
    await updateLink(existing.id, {
      title: input.title || existing.title,
      notes: input.notes || existing.notes,
      tags: input.tags ? input.tags : existing.tags,
      categoryId: input.categoryId || existing.categoryId
    });
    clearAddForm();
    setAddStatus('Existing entry updated.', 'ok');
    toast('Saved link updated.', 'ok');
    await reload({ silent: true });
  } catch (error) {
    setAddStatus(error.message || 'The existing link could not be updated.', 'error');
  }
}

async function saveCurrentTab() {
  ui.saveCurrentTab.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = tab && Number.isInteger(tab.id) ? tab.id : null;
    if (!tabId) throw new Error('No active tab to save.');
    const result = await sendMessage(MSG.SAVE_PAGE, { tabId }, { timeout: 25_000 });
    if (result.duplicate) {
      toast(`Already saved: ${result.link.title} — details refreshed.`, '');
    } else {
      toast(`Saved “${result.link.title}”`, 'ok');
    }
    await reload({ silent: true });
  } catch (error) {
    toast(error.message || 'This tab cannot be saved.', 'error');
  } finally {
    ui.saveCurrentTab.disabled = false;
  }
}

// ------------------------------------------------------------------- modal ----

function makeButton(label, kind, onClick) {
  const button = el('button', `btn ${kind || 'ghost'} small`, label);
  button.type = 'button';
  if (onClick) button.addEventListener('click', onClick);
  return button;
}

function openModal({ title, body, footer }) {
  ui.modalTitle.textContent = title;
  ui.modalBody.textContent = '';
  ui.modalFoot.textContent = '';
  for (const node of [].concat(body || [])) ui.modalBody.append(node);
  for (const node of [].concat(footer || [])) ui.modalFoot.append(node);
  ui.modal.classList.remove('hidden');
  const firstInput = ui.modalBody.querySelector('input, select, textarea');
  if (firstInput) firstInput.focus();
}

function closeModal() {
  ui.modal.classList.add('hidden');
  ui.modalBody.textContent = '';
  ui.modalFoot.textContent = '';
}

function field(labelText, input) {
  const wrapper = el('label', 'field');
  wrapper.append(el('span', 'eyebrow', labelText), input);
  return wrapper;
}

function openEditModal(link) {
  const urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.value = link.url;
  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.value = link.title;
  const categorySelect = document.createElement('select');
  for (const category of state.store.categories) {
    const option = document.createElement('option');
    option.value = category.id;
    option.textContent = category.name;
    categorySelect.append(option);
  }
  categorySelect.value = link.categoryId;
  const tagsInput = document.createElement('input');
  tagsInput.type = 'text';
  tagsInput.value = (link.tags || []).join(', ');
  const notesInput = document.createElement('textarea');
  notesInput.rows = 4;
  notesInput.value = link.notes || '';
  const error = el('p', 'modal-error');

  const body = [
    field('URL', urlInput),
    field('Title', titleInput),
    field('Category', categorySelect),
    field('Tags (comma separated)', tagsInput),
    field('Notes', notesInput),
    error
  ];

  const save = makeButton('Save changes', 'primary', async () => {
    const url = normalizeUrl(urlInput.value);
    if (!url) {
      error.textContent = 'Enter a valid http(s) URL.';
      return;
    }
    save.disabled = true;
    try {
      await updateLink(link.id, {
        url,
        title: sanitizeText(titleInput.value, 300) || link.title,
        categoryId: categorySelect.value,
        tags: tagsInput.value,
        notes: notesInput.value
      });
      closeModal();
      toast('Link updated.', 'ok');
      await reload({ silent: true });
    } catch (exception) {
      error.textContent = exception.message || 'The link could not be updated.';
      save.disabled = false;
    }
  });

  openModal({
    title: 'Edit saved link',
    body,
    footer: [makeButton('Cancel', 'ghost', closeModal), save]
  });
}

function openDeleteModal(link) {
  const body = el('p', null, `Delete “${link.title || link.url}” from your library? This only removes the saved entry; the website itself is not affected.`);
  const remove = makeButton('Delete link', 'danger', async () => {
    remove.disabled = true;
    try {
      await deleteLink(link.id);
      closeModal();
      toast('Link deleted.', 'ok');
      await reload({ silent: true });
    } catch (error) {
      toast(error.message || 'The link could not be deleted.', 'error');
      remove.disabled = false;
    }
  });
  openModal({
    title: 'Delete saved link',
    body,
    footer: [makeButton('Cancel', 'ghost', closeModal), remove]
  });
}

// -------------------------------------------------------------- categories ----

function openCategoryManager() {
  const rows = el('div', 'cat-list');
  const error = el('p', 'modal-error');

  const rebuild = () => {
    rows.textContent = '';
    for (const category of state.store.categories) {
      const row = el('div', 'cat-row');
      const name = el('span', 'cat-name', category.name);
      const count = el('span', 'cat-count', `${countByCategory(category.id)} links`);
      const actions = el('div', 'cat-actions');

      const rename = makeButton('Rename', 'ghost', () => {
        row.textContent = '';
        const input = document.createElement('input');
        input.type = 'text';
        input.value = category.name;
        input.maxLength = 60;
        const save = makeButton('Save', 'primary', async () => {
          try {
            await renameCategory(category.id, input.value);
            await reload({ silent: true });
            rebuild();
            render();
          } catch (exception) {
            error.textContent = exception.message || 'The category could not be renamed.';
          }
        });
        const cancel = makeButton('Cancel', 'ghost', rebuild);
        row.append(input, save, cancel);
        input.focus();
        input.select();
      });

      const remove = makeButton('Delete', 'danger', () => {
        if (category.id === 'unsorted') {
          error.textContent = 'The Unsorted category is the fallback and cannot be deleted.';
          return;
        }
        askCategoryDelete(category, rebuild);
      });
      if (category.id === 'unsorted') remove.disabled = true;

      actions.append(rename, remove);
      row.append(name, count, actions);
      rows.append(row);
    }
  };

  const newName = document.createElement('input');
  newName.type = 'text';
  newName.placeholder = 'New category name';
  newName.maxLength = 60;
  const addRow = el('div', 'cat-add');
  const addField = field('Create a category', newName);
  const addBtn = makeButton('Create', 'primary', async () => {
    try {
      await addCategory(newName.value);
      newName.value = '';
      await reload({ silent: true });
      rebuild();
      render();
    } catch (exception) {
      error.textContent = exception.message || 'The category could not be created.';
    }
  });
  addBtn.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.preventDefault();
  });
  addRow.append(addField, addBtn);

  rebuild();

  openModal({
    title: 'Manage categories',
    body: [rows, error, addRow],
    footer: [makeButton('Done', 'primary', closeModal)]
  });
}

function askCategoryDelete(category, after) {
  const affected = countByCategory(category.id);
  const body = [];

  if (affected) {
    body.push(
      el(
        'p',
        null,
        `“${category.name}” holds ${affected} saved link${affected === 1 ? '' : 's'}. Choose where they should move before the category is removed. Nothing is deleted.`
      )
    );
    const select = document.createElement('select');
    for (const other of state.store.categories) {
      if (other.id === category.id) continue;
      const option = document.createElement('option');
      option.value = other.id;
      option.textContent = `${other.name} (${countByCategory(other.id)})`;
      select.append(option);
    }
    body.push(field('Move links to', select));
    const error = el('p', 'modal-error');
    body.push(error);

    const confirm = makeButton('Move links and delete', 'danger', async () => {
      if (!select.value) {
        error.textContent = 'Choose a destination category first.';
        return;
      }
      try {
        const result = await deleteCategory(category.id, select.value);
        closeModal();
        toast(`Category deleted · ${result.moved} link(s) moved to ${result.movedTo}.`, 'ok');
        await reload({ silent: true });
        after();
        render();
      } catch (exception) {
        error.textContent = exception.message || 'The category could not be deleted.';
      }
    });
    openModal({
      title: `Delete “${category.name}”`,
      body,
      footer: [makeButton('Cancel', 'ghost', closeModal), confirm]
    });
    return;
  }

  body.push(el('p', null, `Delete the empty category “${category.name}”?`));
  const confirm = makeButton('Delete category', 'danger', async () => {
    try {
      await deleteCategory(category.id, '');
      closeModal();
      toast('Category deleted.', 'ok');
      await reload({ silent: true });
      after();
      render();
    } catch (exception) {
      toast(exception.message || 'The category could not be deleted.', 'error');
    }
  });
  openModal({
    title: `Delete “${category.name}”`,
    body,
    footer: [makeButton('Cancel', 'ghost', closeModal), confirm]
  });
}

// ------------------------------------------------------------------ import ----

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
  });
}

function folderFor(anchor) {
  let node = anchor.parentElement;
  while (node) {
    if (node.tagName === 'DL') {
      const previous = node.previousElementSibling;
      let heading = null;
      if (previous) {
        heading =
          previous.tagName === 'H3'
            ? previous
            : previous.querySelector && previous.querySelector('h3');
      }
      if (heading && heading.textContent.trim()) return heading.textContent.trim();
    }
    node = node.parentElement;
  }
  return 'Imported bookmarks';
}

function parseBookmarksHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const categories = [];
  const byName = new Map();
  const links = [];

  for (const anchor of doc.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href') || '';
    if (!/^https?:\/\//i.test(href)) continue;
    const folder = folderFor(anchor);
    if (!byName.has(folder)) {
      const id = `bm-${sanitizeText(folder, 60).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${byName.size}`;
      byName.set(folder, id);
      categories.push({ id, name: folder });
    }
    links.push({
      url: href,
      title: (anchor.textContent || '').trim().slice(0, 300),
      categoryId: byName.get(folder),
      savedAt: Number(anchor.getAttribute('add_date')) * 1000 || Date.now()
    });
  }
  return { categories, links };
}

async function handleFile(file) {
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) {
    toast('That file is too large to import (limit 8 MB).', 'error');
    return;
  }
  let text = '';
  try {
    text = await file.text();
  } catch (error) {
    toast('The file could not be read.', 'error');
    return;
  }

  let payload;
  const isHtml = /<!DOCTYPE NETSCAPE|<\/?DL>|<A\s+HREF/i.test(text);
  try {
    if (isHtml) {
      payload = parseBookmarksHtml(text);
      if (!payload.links.length) throw new Error('No http(s) bookmarks were found in that HTML file.');
    } else {
      const parsed = JSON.parse(text);
      payload = Array.isArray(parsed) ? { links: parsed } : parsed;
      if (parsed && parsed.linkSaver) payload = parsed.linkSaver;
      if (!payload || !Array.isArray(payload.links)) {
        throw new Error('That JSON file does not contain a "links" array.');
      }
    }
  } catch (error) {
    toast(error.message || 'That file could not be parsed.', 'error');
    return;
  }

  try {
    const report = await importLinks(payload);
    const parts = [`${report.added} added`];
    if (report.duplicates) parts.push(`${report.duplicates} duplicate${report.duplicates === 1 ? '' : 's'} skipped`);
    if (report.invalid) parts.push(`${report.invalid} invalid`);
    if (report.categoriesAdded) parts.push(`${report.categoriesAdded} new categor${report.categoriesAdded === 1 ? 'y' : 'ies'}`);
    toast(`Import finished: ${parts.join(' · ')}.`, report.invalid ? 'error' : 'ok');
    await reload({ silent: true });
  } catch (error) {
    toast(error.message || 'The import failed.', 'error');
  }
}

function exportBookmarksHtml() {
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>FUTURE XY Link Saver</TITLE>',
    '<H1>FUTURE XY Link Saver</H1>',
    '<DL><p>'
  ];
  for (const category of state.store.categories) {
    const links = state.store.links.filter((link) => link.categoryId === category.id);
    if (!links.length) continue;
    lines.push(`  <DT><H3>${escapeHtml(category.name)}</H3>`);
    lines.push('  <DL><p>');
    for (const link of links) {
      const added = Math.floor(link.savedAt / 1000);
      lines.push(
        `    <DT><A HREF="${escapeHtml(link.url)}" ADD_DATE="${added}">${escapeHtml(
          link.title || link.domain
        )}</A>`
      );
    }
    lines.push('  </DL><p>');
  }
  lines.push('</DL><p>');
  download(`future-xy-bookmarks-${todayStamp()}.html`, lines.join('\n'), 'text/html');
  toast('Bookmarks HTML exported.', 'ok');
}

function exportJson() {
  const payload = exportPayload(state.store);
  download(
    `future-xy-links-${todayStamp()}.json`,
    JSON.stringify(payload, null, 2),
    'application/json'
  );
  toast('JSON export downloaded.', 'ok');
}

// ------------------------------------------------------------------ events ----

ui.addForm.addEventListener('submit', submitAdd);
ui.duplicateUpdate.addEventListener('click', applyDuplicateUpdate);
ui.duplicateCancel.addEventListener('click', () => {
  hideDuplicate();
  setAddStatus('Existing entry kept unchanged.');
});
ui.saveCurrentTab.addEventListener('click', saveCurrentTab);
ui.manageCats.addEventListener('click', openCategoryManager);
ui.exportJson.addEventListener('click', exportJson);
ui.exportBookmarks.addEventListener('click', exportBookmarksHtml);

ui.searchInput.addEventListener('input', () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = ui.searchInput.value;
    renderList();
  }, 120);
});

ui.sortSelect.addEventListener('change', () => {
  state.sort = ui.sortSelect.value;
  renderList();
});

ui.importInput.addEventListener('change', async () => {
  const file = ui.importInput.files && ui.importInput.files[0];
  ui.importInput.value = '';
  await handleFile(file);
});

ui.modalClose.addEventListener('click', closeModal);
ui.modal.addEventListener('click', (event) => {
  if (event.target === ui.modal) closeModal();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !ui.modal.classList.contains('hidden')) closeModal();
});

ui.openBlocker.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html') });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.linkSaver) return;
  reload({ silent: true }).catch(() => {});
});

reload({ silent: true }).catch((error) => {
  ui.resultCount.textContent = `Saved links could not be read: ${error.message || 'storage error'}`;
});
