/**
 * FUTURE XY Screen Recorder page.
 *
 * This page is a controller, not a recorder: the capture session lives in the
 * extension's background recorder so it survives this tab and the popup closing.
 * Every control here goes through the same shared client the popup uses.
 */
import { createRecordingControls, createRecordingsList } from '../utils/recorder-client.js';

const FXY = globalThis.FXY;
if (!FXY) {
  document.body.textContent =
    'FUTURE XY Screen Recorder could not load its constants script. Reload the extension on chrome://extensions.';
  throw new Error('FUTURE XY constants missing (utils/constants.js did not load).');
}

const ui = {
  openBlocker: document.getElementById('openBlocker'),
  dot: document.getElementById('recDot'),
  timer: document.getElementById('recTimer'),
  state: document.getElementById('recState'),
  status: document.getElementById('recStatus'),
  saved: document.getElementById('recSaved'),
  file: document.getElementById('recFile'),
  openFile: document.getElementById('recOpenFile'),
  showFolder: document.getElementById('recShowFolder'),
  mode: document.getElementById('recMode'),
  quality: document.getElementById('recQuality'),
  fps: document.getElementById('recFps'),
  mic: document.getElementById('recMic'),
  systemAudio: document.getElementById('recAudio'),
  start: document.getElementById('recStart'),
  pause: document.getElementById('recPause'),
  resume: document.getElementById('recResume'),
  stop: document.getElementById('recStop'),
  list: document.getElementById('recList'),
  count: document.getElementById('recCount'),
  note: document.getElementById('recListNote'),
  toast: document.getElementById('toast')
};

let toastTimer = null;

function toast(message, kind = '') {
  if (!ui.toast) return;
  ui.toast.textContent = message;
  ui.toast.className = `toast show ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.className = 'toast';
  }, 3800);
}

createRecordingControls(ui, { onToast: toast });
const recordings = createRecordingsList(
  { list: ui.list, count: ui.count, note: ui.note },
  { onToast: toast }
);
recordings.refresh();

setInterval(() => recordings.refresh(), 15_000);

ui.openBlocker.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html') });
});
