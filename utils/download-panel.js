/**
 * FUTURE XY - compact download panel shared by the popup player, the floating
 * control center and (through the shared service) the Paste & Download page.
 *
 * It only renders what the download service measured: the real option list, the real
 * job state and the real error. It never invents a format, a percentage or a success.
 */
import {
  cancelDirectDownload,
  cancelJob,
  extensionOf,
  formatBytes,
  openDirectDownload,
  openEngineFile,
  readDirect,
  readJob,
  recordEngineDownload,
  resolveDownload,
  retryJob,
  showDirectDownload,
  showEngineFolder,
  startOption
} from './download-service.js';

const CSS = `
  .fxy-dlp { display: grid; gap: 8px; padding: 10px; border-radius: 12px;
    border: 1px solid rgba(61,255,176,.28); background: rgba(61,255,176,.06);
    color: #dcfff2; font: 12px/1.45 "Segoe UI", system-ui, sans-serif; }
  .fxy-dlp.hidden { display: none !important; }
  .fxy-dlp-head { display: grid; grid-template-columns: 64px 1fr; gap: 9px; align-items: center; }
  .fxy-dlp-thumb { width: 64px; height: 44px; object-fit: cover; border-radius: 7px;
    border: 1px solid rgba(255,255,255,.12); background: #08151a; }
  .fxy-dlp-thumb.hidden { display: none; }
  .fxy-dlp-title { display: block; font-weight: 700; font-size: 12.5px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fxy-dlp-source { display: block; color: #8fa8a0; font-size: 10.5px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fxy-dlp-field { display: grid; gap: 3px; }
  .fxy-dlp-field > span { font-size: 10px; letter-spacing: .5px; text-transform: uppercase; color: #8fa8a0; }
  .fxy-dlp select { width: 100%; padding: 6px 8px; border-radius: 8px;
    border: 1px solid rgba(255,255,255,.14); background: rgba(4,10,13,.85); color: #e9fff7; font: inherit; }
  .fxy-dlp-note { color: #8fa8a0; font-size: 11px; }
  .fxy-dlp-note.error { color: #ff8b95; }
  .fxy-dlp-note.ok { color: #3dffb0; }
  .fxy-dlp-links { display: flex; gap: 8px; flex-wrap: wrap; }
  .fxy-dlp-links a { color: #3dffb0; font-size: 11px; }
  .fxy-dlp-progress { height: 5px; border-radius: 999px; background: rgba(255,255,255,.1); overflow: hidden; }
  .fxy-dlp-progress.hidden { display: none; }
  .fxy-dlp-progress i { display: block; height: 100%; width: 0%; background: #3dffb0; transition: width .25s ease; }
  .fxy-dlp-progress i.error { background: #ff6d7a; }
  .fxy-dlp-line { display: flex; justify-content: space-between; gap: 8px; color: #8fa8a0; font-size: 10.5px; }
  .fxy-dlp-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .fxy-dlp-actions button { padding: 6px 10px; border-radius: 8px; border: 1px solid rgba(61,255,176,.28);
    background: rgba(255,255,255,.03); color: #e6fff6; font: inherit; cursor: pointer; }
  .fxy-dlp-actions button.primary { background: #3dffb0; color: #04120c; border-color: #3dffb0; font-weight: 700; }
  .fxy-dlp-actions button.danger { border-color: rgba(255,109,122,.45); color: #ffb3b9; }
  .fxy-dlp-actions button:disabled { opacity: .45; cursor: not-allowed; }
  .fxy-dlp-actions button.hidden { display: none; }
`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function createDownloadPanel(container, options = {}) {
  if (!container) return null;
  const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};
  const onStarted = typeof options.onStarted === 'function' ? options.onStarted : () => {};

  const style = document.createElement('style');
  style.textContent = CSS;
  const root = el('div', 'fxy-dlp');
  root.append(style);

  const head = el('div', 'fxy-dlp-head');
  const thumb = el('img', 'fxy-dlp-thumb');
  thumb.alt = '';
  thumb.hidden = true;
  const copy = el('div');
  const title = el('b', 'fxy-dlp-title', 'Download');
  const source = el('span', 'fxy-dlp-source', '');
  copy.append(title, source);
  head.append(thumb, copy);

  const field = el('label', 'fxy-dlp-field');
  field.append(el('span', null, 'Format and quality'));
  const select = document.createElement('select');
  field.append(select);

  const note = el('div', 'fxy-dlp-note', '');
  const links = el('div', 'fxy-dlp-links');
  const progress = el('div', 'fxy-dlp-progress');
  const bar = document.createElement('i');
  progress.append(bar);
  progress.classList.add('hidden');
  const line = el('div', 'fxy-dlp-line');
  const pct = el('span', null, '');
  const detail = el('span', null, '');
  line.append(pct, detail);

  const actions = el('div', 'fxy-dlp-actions');
  const startBtn = el('button', 'primary', 'Download');
  startBtn.type = 'button';
  const cancelBtn = el('button', 'danger hidden', 'Cancel');
  cancelBtn.type = 'button';
  const retryBtn = el('button', 'hidden', 'Retry');
  retryBtn.type = 'button';
  const openBtn = el('button', 'hidden', 'Open file');
  openBtn.type = 'button';
  const folderBtn = el('button', 'hidden', 'Show folder');
  folderBtn.type = 'button';
  actions.append(startBtn, cancelBtn, retryBtn, openBtn, folderBtn);

  root.append(head, field, note, links, progress, line, actions);
  root.classList.add('hidden');
  container.append(root);

  const state = {
    url: '',
    resolved: null,
    option: null,
    kind: '',
    jobId: '',
    directId: null,
    timer: 0,
    busy: false,
    lastBytes: 0,
    lastAt: 0,
    speed: 0,
    finished: false
  };

  function setNote(text, tone = '') {
    note.textContent = text || '';
    note.className = `fxy-dlp-note${tone ? ` ${tone}` : ''}`;
  }

  function setBusy(busy) {
    state.busy = busy;
    startBtn.disabled = busy || !state.resolved || !select.value;
  }

  function renderOptions(data) {
    select.textContent = '';
    for (const option of data.options || []) {
      const item = document.createElement('option');
      item.value = option.id;
      const size = option.size ? ` · ${formatBytes(option.size)}` : '';
      item.textContent = `${option.label}${size}`;
      select.append(item);
    }
    if (data.options && data.options.length) select.value = data.options[0].id;
    field.classList.toggle('hidden', !(data.options && data.options.length));
  }

  function renderLinks(list) {
    links.textContent = '';
    for (const link of Array.isArray(list) ? list : []) {
      if (!link || !/^https?:\/\//i.test(String(link.url || ''))) continue;
      const anchor = document.createElement('a');
      anchor.href = link.url;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = link.label || link.url;
      links.append(anchor);
    }
    links.classList.toggle('hidden', !links.childNodes.length);
  }

  function resetUi() {
    clearInterval(state.timer);
    state.timer = 0;
    state.kind = '';
    state.jobId = '';
    state.directId = null;
    state.finished = false;
    state.speed = 0;
    state.lastBytes = 0;
    state.lastAt = 0;
    progress.classList.add('hidden');
    bar.style.width = '0%';
    bar.classList.remove('error');
    pct.textContent = '';
    detail.textContent = '';
    cancelBtn.classList.add('hidden');
    retryBtn.classList.add('hidden');
    openBtn.classList.add('hidden');
    folderBtn.classList.add('hidden');
    startBtn.classList.remove('hidden');
    startBtn.disabled = true;
    startBtn.textContent = 'Download';
    links.textContent = '';
    links.classList.add('hidden');
    setNote('');
  }

  async function load(url) {
    resetUi();
    state.url = String(url || '').trim();
    state.resolved = null;
    root.classList.remove('hidden');
    title.textContent = 'Checking the source…';
    source.textContent = state.url;
    thumb.hidden = true;
    setNote('Checking the link with the same source detection as Video Paste & Download…');

    const result = await resolveDownload(state.url);
    const data = (result && result.data) || {};
    if (data.title) title.textContent = data.title;
    if (data.thumbnail) {
      thumb.src = data.thumbnail;
      thumb.hidden = false;
    }
    const platform = data.platform === 'youtube' ? 'YouTube' : data.platform ? data.platform : 'Direct file';
    const engine = data.engine && data.engine.available ? ' · local engine' : '';
    const count = (data.options || []).length;
    source.textContent = `${platform}${engine}${count ? ` · ${count} format${count === 1 ? '' : 's'}` : ''}`;
    renderLinks(data.links);

    if (!result.success) {
      state.resolved = null;
      setNote(result.error || 'This source cannot be downloaded.', 'error');
      startBtn.disabled = true;
      field.classList.add('hidden');
      return;
    }

    state.resolved = data;
    renderOptions(data);
    setNote(data.notice || 'Choose a format and download.', data.notice ? '' : 'ok');
    startBtn.disabled = !select.value;
    updateStartLabel();
  }

  async function open(input) {
    root.classList.remove('hidden');
    await load(input && input.url ? input.url : '');
    if (input && input.title && title.textContent === 'Checking the source…') title.textContent = input.title;
    if (input && input.thumbnail && thumb.hidden) {
      thumb.src = input.thumbnail;
      thumb.hidden = false;
    }
  }

  function paintProgress(percent, received, total, text) {
    progress.classList.remove('hidden');
    const value = Math.max(0, Math.min(100, Number(percent) || 0));
    bar.style.width = `${value}%`;
    pct.textContent = `${Math.round(value)}%`;
    const parts = [];
    if (state.speed) parts.push(`${formatBytes(state.speed)}/s`);
    if (total) parts.push(`${formatBytes(received)} of ${formatBytes(total)}`);
    if (text) parts.push(text);
    detail.textContent = parts.join(' · ');
  }

  function finish(text, tone) {
    state.finished = true;
    clearInterval(state.timer);
    state.timer = 0;
    startBtn.classList.add('hidden');
    cancelBtn.classList.add('hidden');
    retryBtn.classList.remove('hidden');
    setNote(text, tone || 'ok');
    onToast(text, tone === 'error' ? 'error' : 'ok');
  }

  function tickEngine(job) {
    const status = String(job.status || '');
    if (status === 'completed') {
      bar.style.width = '100%';
      paintProgress(100, job.fileSize || job.totalBytes, job.fileSize || job.totalBytes, 'Saved');
      openBtn.classList.remove('hidden');
      folderBtn.classList.remove('hidden');
      finish(`Saved ${job.outputFilename || 'the file'} to ${job.outputFolder || 'your download folder'}.`);
      void recordEngineDownload({
        file: job.finalPath || '',
        size: job.fileSize || job.totalBytes || 0,
        url: state.resolved ? state.resolved.watchUrl || state.resolved.url : state.url,
        title: state.resolved ? state.resolved.title : title.textContent,
        filename: job.outputFilename || '',
        folder: job.outputFolder || '',
        jobId: state.jobId
      });
      return;
    }
    if (status === 'failed' || status === 'cancelled') {
      bar.classList.add('error');
      pct.textContent = status === 'cancelled' ? 'Cancelled' : 'Failed';
      finish(job.error || (status === 'cancelled' ? 'The download was cancelled.' : 'The download failed.'), 'error');
      retryBtn.classList.remove('hidden');
      return;
    }
    const now = Date.now();
    const bytes = Number(job.bytesReceived) || 0;
    if (state.lastAt && bytes > state.lastBytes) {
      state.speed = (bytes - state.lastBytes) / Math.max(0.2, (now - state.lastAt) / 1000);
    }
    state.lastBytes = bytes;
    state.lastAt = now;
    paintProgress(job.percent, bytes, Number(job.totalBytes) || 0, job.speedLabel || '');
    setNote('Downloading with the local engine. You can close this panel; the download continues.');
  }

  function tickDirect(status) {
    const value = String(status.state || '');
    if (value === 'complete') {
      bar.style.width = '100%';
      paintProgress(100, status.bytesReceived, status.totalBytes || status.fileSize, 'Saved');
      openBtn.classList.remove('hidden');
      folderBtn.classList.remove('hidden');
      finish(`Saved ${status.filename || 'the file'} through Chrome's download manager.`);
      return;
    }
    if (value === 'interrupted' || value === 'cancelled') {
      bar.classList.add('error');
      pct.textContent = value === 'cancelled' ? 'Cancelled' : 'Failed';
      finish(status.error || 'The download stopped.', 'error');
      retryBtn.classList.remove('hidden');
      return;
    }
    const now = Date.now();
    const bytes = Number(status.bytesReceived) || 0;
    if (state.lastAt && bytes > state.lastBytes) {
      state.speed = (bytes - state.lastBytes) / Math.max(0.2, (now - state.lastAt) / 1000);
    }
    state.lastBytes = bytes;
    state.lastAt = now;
    paintProgress(status.percent, bytes, Number(status.totalBytes) || 0, '');
  }

  function poll() {
    clearInterval(state.timer);
    state.timer = setInterval(async () => {
      if (state.kind === 'engine' && state.jobId) {
        const result = await readJob(state.jobId);
        if (!result.success) {
          finish(result.error || 'The engine job could not be read.', 'error');
          retryBtn.classList.remove('hidden');
          return;
        }
        tickEngine(result.job);
      } else if (state.kind === 'direct' && state.directId !== null) {
        const result = await readDirect(state.directId);
        if (!result.success) {
          finish(result.error || 'The download status could not be read.', 'error');
          return;
        }
        tickDirect(result.status);
      }
    }, 1200);
  }

  async function start() {
    if (!state.resolved || state.busy) return;
    const option = (state.resolved.options || []).find((item) => item.id === select.value) || state.resolved.options[0];
    if (!option) {
      setNote('There is no download option to start.', 'error');
      return;
    }
    setBusy(true);
    setNote(option.source === 'engine' ? 'Starting the local engine download…' : 'Starting the download…');
    const result = await startOption(state.resolved, option);
    setBusy(false);
    if (!result.success) {
      setNote(result.error || 'The download could not be started.', 'error');
      retryBtn.classList.remove('hidden');
      return;
    }

    startBtn.classList.add('hidden');
    cancelBtn.classList.remove('hidden');
    progress.classList.remove('hidden');
    bar.classList.remove('error');
    state.kind = result.data.kind;
    state.finished = false;

    if (result.data.kind === 'engine') {
      state.jobId = result.data.jobId;
      setNote(
        result.data.duplicate
          ? 'That video is already downloading. Its real progress is shown here.'
          : `The local engine is saving to ${result.data.folder || 'your download folder'}.`,
        result.data.duplicate ? 'warn' : 'ok'
      );
      onStarted(result.data);
      poll();
    } else {
      state.directId = result.data.id;
      setNote("Chrome's download manager is saving the file. You can close this panel.", 'ok');
      onStarted(result.data);
      poll();
    }
  }

  async function cancel() {
    if (state.kind === 'engine' && state.jobId) {
      const result = await cancelJob(state.jobId);
      if (!result.success) setNote(result.error || 'The download could not be cancelled.', 'error');
    } else if (state.kind === 'direct' && state.directId !== null) {
      const result = await cancelDirectDownload(state.directId);
      if (!result.success) setNote(result.error || 'The download could not be cancelled.', 'error');
    }
  }

  async function retry() {
    retryBtn.classList.add('hidden');
    if (state.kind === 'engine' && state.jobId) {
      const result = await retryJob(state.jobId);
      if (!result.success) {
        setNote(result.error || 'The engine could not retry the job.', 'error');
        retryBtn.classList.remove('hidden');
        return;
      }
      finish('Retrying the download…', 'ok');
      state.finished = false;
      cancelBtn.classList.remove('hidden');
      poll();
      return;
    }
    await start();
  }

  async function openFile() {
    if (state.kind === 'engine') {
      const result = await openEngineFile(await currentPath());
      if (!result.success) setNote(result.error || 'The file could not be opened.', 'error');
    } else if (state.directId !== null) {
      const result = await openDirectDownload(state.directId);
      if (!result.success) setNote(result.error || 'The file could not be opened.', 'error');
    }
  }

  async function showFolder() {
    if (state.kind === 'engine') {
      const result = await showEngineFolder(await currentFolder());
      if (!result.success) setNote(result.error || 'The folder could not be opened.', 'error');
    } else if (state.directId !== null) {
      const result = await showDirectDownload(state.directId);
      if (!result.success) setNote(result.error || 'The folder could not be opened.', 'error');
    }
  }

  let lastJob = {};
  async function currentPath() {
    if (state.kind === 'engine' && state.jobId) {
      const result = await readJob(state.jobId);
      lastJob = result.success ? result.job : lastJob;
    }
    return lastJob.finalPath || '';
  }
  async function currentFolder() {
    if (state.kind === 'engine' && state.jobId) {
      const result = await readJob(state.jobId);
      lastJob = result.success ? result.job : lastJob;
    }
    return lastJob.outputFolder || lastJob.finalPath || '';
  }

  function close() {
    clearInterval(state.timer);
    state.timer = 0;
    root.classList.add('hidden');
  }

  function destroy() {
    close();
    root.remove();
  }

  startBtn.addEventListener('click', () => void start());
  cancelBtn.addEventListener('click', () => void cancel());
  retryBtn.addEventListener('click', () => void retry());
  openBtn.addEventListener('click', () => void openFile());
  folderBtn.addEventListener('click', () => void showFolder());
  function updateStartLabel() {
    const option = ((state.resolved && state.resolved.options) || []).find((item) => item.id === select.value);
    const audio = option && (option.kind === 'audio' || /^audio\b/i.test(String(option.label || '')));
    startBtn.textContent = audio ? 'Download audio' : 'Download';
  }

  select.addEventListener('change', () => {
    startBtn.disabled = state.busy || !state.resolved || !select.value;
    updateStartLabel();
  });

  return {
    open,
    load,
    close,
    destroy,
    start,
    cancel,
    retry,
    select,
    get root() {
      return root;
    },
    get state() {
      return state;
    }
  };
}
