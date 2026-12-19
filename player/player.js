/**
 * FUTURE XY Media Player - page and mini window controller.
 *
 * Music playback is owned by the offscreen engine, so this page only sends
 * commands and renders the engine's real state. Video plays in this page through the
 * shared video client (a direct file in an HTMLVideoElement, a YouTube link in
 * YouTube's own embed with the real postMessage controller), because a video needs
 * a visible surface. Starting a video pauses the music session first.
 */
import { sendRequest } from '../utils/messaging.js';
import {
  createPlayerController,
  createSourceAdder,
  createPlaylistView,
  createHistoryView,
  storeLocalFile
} from '../utils/player-client.js';
import { createVideoPlayer } from '../utils/video-client.js';
import { createDownloadPanel } from '../utils/download-panel.js';
import {
  classifySource,
  normalizePlayerSettings,
  formatTime,
  youtubeErrorText
} from './media-model.js';
import {
  createDownloadCenter,
  exportLocalFile,
  extensionOf,
  isAudioFormat,
  isYouTubeUrl
} from '../utils/media-download.js';
import {
  clearPinState,
  readPinState,
  writePinState,
  writePinStatus,
  PIN_COMMAND_KEY
} from './pin-window.js';

const FXY = globalThis.FXY;
if (!FXY) throw new Error('FUTURE XY constants missing in the player page.');

const MSG = FXY.MSG;
const PLAYER = FXY.PLAYER;
const VIDEO_STATE_KEY = 'playerVideoState';
const VIDEO_LIBRARY_KEY = 'playerVideoLibrary';
const MINI_PARAMS = new URLSearchParams(location.search);
const IS_MINI = MINI_PARAMS.get('mini') === '1';
// Hand-off parameters from the popup's Pin and Fullscreen buttons.
const FULLSCREEN_REQUEST = MINI_PARAMS.get('fullscreen') === '1';
const PIP_REQUEST = MINI_PARAMS.get('pip') === '1';
const START_AT = Math.max(0, Math.round(Number(MINI_PARAMS.get('t')) || 0));
const LOCAL_ID_PARAM = MINI_PARAMS.get('localId') || '';
const PIN_MODE = MINI_PARAMS.get('pin') || '';
const IS_PIN = PIN_MODE === 'video' || PIN_MODE === 'audio';

const $ = (id) => document.getElementById(id);

// The PIN window must open at the same volume and speed as the popup player.
if (IS_PIN) {
  const volumeParam = Number(MINI_PARAMS.get('volume'));
  if (Number.isFinite(volumeParam) && $('videoVolume')) {
    $('videoVolume').value = String(Math.min(100, Math.max(0, volumeParam)));
  }
  const rateParam = Number(MINI_PARAMS.get('rate'));
  if (PLAYER.RATES.includes(rateParam) && $('videoRate')) $('videoRate').value = String(rateParam);
}

const ui = {
  tabs: $('playerTabs'),
  main: $('playerMain'),
  brandSub: $('brandSub'),
  miniPlayer: $('miniPlayer'),
  openBlocker: $('openBlocker'),
  // music
  artwork: $('artwork'),
  nowTitle: $('nowTitle'),
  nowSubtitle: $('nowSubtitle'),
  playPill: $('playPill'),
  seek: $('seek'),
  elapsed: $('elapsed'),
  duration: $('duration'),
  play: $('play'),
  prev: $('prev'),
  next: $('next'),
  mute: $('mute'),
  shuffle: $('shuffle'),
  repeat: $('repeat'),
  rate: $('rate'),
  volume: $('volume'),
  volumeValue: $('volumeValue'),
  playerStatus: $('playerStatus'),
  download: $('download'),
  downloadNote: $('downloadNote'),
  musicDlPanel: $('musicDlPanel'),
  videoDownload: $('videoDownload'),
  videoDownloadNote: $('videoDownloadNote'),
  videoDlPanel: $('videoDlPanel'),
  videoRestart: $('videoRestart'),
  miniDownload: $('miniDownload'),
  sourceUrl: $('sourceUrl'),
  addUrl: $('addUrl'),
  chooseFile: $('chooseFile'),
  fileInput: $('fileInput'),
  addNote: $('addNote'),
  modeStamp: $('modeStamp'),
  backgroundNote: $('backgroundNote'),
  openSettingsTab: $('openSettingsTab'),
  queueList: $('queueList'),
  queueCount: $('queueCount'),
  historyList: $('historyList'),
  historyCount: $('historyCount'),
  // video
  videoStage: $('videoStage'),
  videoEl: $('videoEl'),
  videoFrame: $('videoFrame'),
  videoEmpty: $('videoEmpty'),
  videoElapsed: $('videoElapsed'),
  videoDuration: $('videoDuration'),
  videoSeek: $('videoSeek'),
  videoPlay: $('videoPlay'),
  videoMute: $('videoMute'),
  videoRate: $('videoRate'),
  videoPip: $('videoPip'),
  videoFull: $('videoFull'),
  videoPin: $('videoPin'),
  pinControls: $('pinControls'),
  pinVideo: $('pinVideo'),
  pinAudio: $('pinAudio'),
  pinFloat: $('pinFloat'),
  pinUnpin: $('pinUnpin'),
  pinStatus: $('pinStatus'),
  videoClose: $('videoClose'),
  videoVolume: $('videoVolume'),
  videoStatus: $('videoStatus'),
  videoUrl: $('videoUrl'),
  videoLoad: $('videoLoad'),
  videoChooseFile: $('videoChooseFile'),
  videoFile: $('videoFile'),
  videoNote: $('videoNote'),
  videoList: $('videoList'),
  // settings
  setVisibility: $('setVisibility'),
  setBackground: $('setBackground'),
  setConflict: $('setConflict'),
  setMinimize: $('setMinimize'),
  setStartup: $('setStartup'),
  historyClear: $('clearHistory'),
  settingsStatus: $('settingsStatus'),
  // mini
  miniWrap: $('miniWrap'),
  miniArt: $('miniArt'),
  miniTitle: $('miniTitle'),
  miniSub: $('miniSub'),
  miniPlay: $('miniPlay'),
  miniPrev: $('miniPrev'),
  miniNext: $('miniNext'),
  miniVolume: $('miniVolume'),
  miniStatus: $('miniStatus'),
  miniPin: $('miniPin'),
  miniExpand: $('miniExpand'),
  miniClose: $('miniClose'),
  toast: $('toast')
};

let toastTimer = null;
function toast(message, kind = '') {
  if (!ui.toast) return;
  ui.toast.textContent = message;
  ui.toast.className = `toast show ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.className = 'toast';
  }, 3400);
}

const backgroundLabels = {
  always: 'Background: always',
  active: 'Background: player open only',
  conflict: 'Background: pauses on other audio',
  never: 'Background: off'
};

const backgroundNotes = {
  always: 'Audio keeps playing while you browse other tabs.',
  active: 'Audio plays only while the popup, player page or mini player is open.',
  conflict: 'Audio pauses when a website starts its own audio, and stays paused until you press play.',
  never: 'Audio pauses as soon as the player is closed.'
};

// Shared state. Declared before the music controller, because the music state
// callback pauses a playing video.
let pageSettings = null;
let controller = null;
let playlistView = null;
let historyView = null;
let latestHistory = [];
let video = null;
let videoDlInstance = null;
let musicDlInstance = null;
let pinExitOnStop = false;

function applySettingsToPage(settings) {
  if (!settings) return;
  if (ui.modeStamp) ui.modeStamp.textContent = backgroundLabels[settings.backgroundPlayback] || '';
  if (ui.backgroundNote) {
    ui.backgroundNote.textContent =
      backgroundNotes[settings.backgroundPlayback] || backgroundNotes.always;
  }
  if (ui.volume) ui.volumeValue.textContent = `${Math.round(settings.volume * 100)}%`;
  for (const [element, value] of [
    [ui.setVisibility, settings.playerVisibility],
    [ui.setBackground, settings.backgroundPlayback],
    [ui.setConflict, settings.audioConflict],
    [ui.setMinimize, settings.minimizedBehavior],
    [ui.setStartup, settings.startup]
  ]) {
    if (element && document.activeElement !== element) element.value = value;
  }
}

// -------------------------------------------------------------------- music ----

if (!IS_MINI && ui.queueList) {
  controller = createPlayerController(
    {
      title: ui.nowTitle,
      subtitle: ui.nowSubtitle,
      artwork: ui.artwork,
      seek: ui.seek,
      elapsed: ui.elapsed,
      duration: ui.duration,
      play: ui.play,
      prev: ui.prev,
      next: ui.next,
      mute: ui.mute,
      volume: ui.volume,
      rate: ui.rate,
      repeat: ui.repeat,
      shuffle: ui.shuffle,
      status: ui.playerStatus
    },
    {
      onState: (state) => {
        if (!state) return;
        if (playlistView) playlistView.render(state);
        if (ui.playPill) {
          ui.playPill.textContent = state.playing ? 'Playing' : state.current ? 'Paused' : 'Idle';
          ui.playPill.className = `pill ${state.playing ? 'ok' : state.current ? 'warn' : 'idle'}`;
        }
        if (ui.volumeValue) {
          const volume = state.muted ? 0 : state.volume;
          ui.volumeValue.textContent = `${Math.round((Number(volume) || 0) * 100)}%`;
        }
        const playing = state.playing === true;
        if (playing) pauseVideoForMusic();
      },
      onSettings: (settings, history) => {
        applySettingsToPage(settings);
        if (Array.isArray(history)) {
          latestHistory = history;
          if (historyView) historyView.render(history);
          if (!IS_MINI) renderVideoLibrary();
        }
      },
      onToast: toast
    }
  );

  playlistView = createPlaylistView(
    { list: ui.queueList, count: ui.queueCount },
    controller,
    { onToast: toast }
  );
  historyView = createHistoryView({ list: ui.historyList, count: ui.historyCount }, controller, {
    onToast: toast
  });

  createSourceAdder(
    {
      url: ui.sourceUrl,
      addBtn: ui.addUrl,
      chooseBtn: ui.chooseFile,
      file: ui.fileInput,
      note: ui.addNote
    },
    {
      controller,
      onToast: toast,
      // The music engine plays audio only; video and YouTube belong to the video tab.
      accept: (track) => track.kind === 'audio',
      onRefused: (detected) => {
        const message =
          detected.kind === 'youtube'
            ? 'YouTube links play in the Video tab. Opening it now.'
            : 'That is a video source. Opening it in the Video tab.';
        if (ui.addNote) ui.addNote.textContent = message;
        const raw = ui.sourceUrl ? ui.sourceUrl.value.trim() : '';
        showTab('video');
        if (ui.videoUrl) ui.videoUrl.value = raw;
        loadVideoSource(raw, { autoplay: true });
      },
      onDetected: () => {}
    }
  );

  controller.refresh();
  setInterval(() => {
    if (document.visibilityState === 'visible') controller.refresh();
  }, 5000);
}

// ----------------------------------------------------------------- settings ----
async function loadSettings() {
  const response = await sendRequest(MSG.PLAYER_SETTINGS, {}, { timeout: 12_000 });
  if (!response.success) {
    if (ui.settingsStatus) {
      ui.settingsStatus.textContent = response.error || 'The settings could not be read.';
      ui.settingsStatus.classList.add('error');
    }
    return;
  }
  pageSettings = normalizePlayerSettings(response.settings);
  applySettingsToPage(pageSettings);
}

async function saveSettings(patch) {
  const response = await sendRequest(MSG.PLAYER_SETTINGS, { patch }, { timeout: 12_000 });
  if (!response.success) {
    if (ui.settingsStatus) {
      ui.settingsStatus.textContent = response.error || 'The setting could not be saved.';
      ui.settingsStatus.classList.add('error');
    }
    toast(response.error || 'The setting could not be saved.', 'error');
    return;
  }
  pageSettings = normalizePlayerSettings(response.settings);
  applySettingsToPage(pageSettings);
  if (ui.settingsStatus) {
    ui.settingsStatus.textContent = 'Saved.';
    ui.settingsStatus.classList.remove('error');
    ui.settingsStatus.classList.add('ok');
  }
}

for (const [element, key] of [
  [ui.setVisibility, 'playerVisibility'],
  [ui.setBackground, 'backgroundPlayback'],
  [ui.setConflict, 'audioConflict'],
  [ui.setMinimize, 'minimizedBehavior'],
  [ui.setStartup, 'startup']
]) {
  if (!element) continue;
  element.addEventListener('change', () => saveSettings({ [key]: element.value }));
}

if (ui.historyClear) {
  ui.historyClear.addEventListener('click', async () => {
    const response = await sendRequest(MSG.PLAYER_HISTORY_CLEAR, {}, { timeout: 10_000 });
    if (!response.success) {
      toast(response.error || 'The history could not be cleared.', 'error');
      return;
    }
    latestHistory = [];
    if (historyView) historyView.render([]);
    if (ui.historyCount) ui.historyCount.textContent = '0 played';
    toast('Play history cleared.', 'ok');
  });
}

if (ui.openSettingsTab) {
  ui.openSettingsTab.addEventListener('click', () => showTab('settings'));
}

// -------------------------------------------------------------------- tabs ----
const TABS = ['music', 'video', 'settings'];
function showTab(name) {
  const wanted = TABS.includes(name) ? name : 'music';
  for (const button of document.querySelectorAll('#playerTabs .tab')) {
    const active = button.dataset.tab === wanted;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  for (const tab of TABS) {
    const panel = $(`panel-${tab}`);
    if (panel) panel.classList.toggle('active', tab === wanted);
  }
  if (wanted === 'settings') loadSettings();
  if (wanted === 'video') renderVideoLibrary();
  try {
    history.replaceState(null, '', `#${wanted}`);
  } catch (error) {
    /* file URLs and some frames refuse history updates */
  }
}

if (!IS_MINI) {
  for (const button of document.querySelectorAll('#playerTabs .tab')) {
    button.addEventListener('click', () => showTab(button.dataset.tab));
  }
  const fromHash = location.hash.replace('#', '');
  showTab(TABS.includes(fromHash) ? fromHash : 'music');
}

if (MINI_PARAMS.get('tab') === 'video') showTab('video');

if (ui.openBlocker) {
  ui.openBlocker.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html') });
  });
}

// ----------------------------------------------------------------- position ----
async function readVideoState() {
  try {
    const stored = await chrome.storage.local.get(VIDEO_STATE_KEY);
    return stored[VIDEO_STATE_KEY] || null;
  } catch (error) {
    return null;
  }
}

async function readVideoLibrary() {
  try {
    const stored = await chrome.storage.local.get(VIDEO_LIBRARY_KEY);
    return Array.isArray(stored[VIDEO_LIBRARY_KEY]) ? stored[VIDEO_LIBRARY_KEY] : [];
  } catch (error) {
    return [];
  }
}

// -------------------------------------------------------------------- video ----
function setVideoStatus(text, kind = '') {
  if (!ui.videoStatus) return;
  ui.videoStatus.textContent = text;
  ui.videoStatus.classList.toggle('error', kind === 'error');
  ui.videoStatus.classList.toggle('ok', kind === 'ok');
}

function videoIsPlaying() {
  const snap = video && video.snapshot();
  return Boolean(snap && snap.playing);
}

function pauseMusicForVideo() {
  if (!controller) return;
  const state = controller.state;
  if (state && state.playing) controller.command('pause', {}, { quiet: true });
}

function pauseVideoForMusic() {
  if (!video) return;
  const snap = video.snapshot();
  if (snap.mode && snap.playing) video.pause();
}

function videoLoadVolume() {
  return ui.videoVolume ? Number(ui.videoVolume.value) : 100;
}

function videoLoadRate() {
  return ui.videoRate ? Number(ui.videoRate.value) || 1 : 1;
}

if (!IS_MINI && ui.videoStage) {
  video = createVideoPlayer(
    {
      stage: ui.videoStage,
      video: ui.videoEl,
      frame: ui.videoFrame,
      empty: ui.videoEmpty,
      seek: ui.videoSeek,
      elapsed: ui.videoElapsed,
      duration: ui.videoDuration,
      play: ui.videoPlay,
      mute: ui.videoMute,
      volume: ui.videoVolume,
      rate: ui.videoRate,
      status: ui.videoStatus
    },
    {
      onToast: toast,
      onBeforePlay: () => pauseMusicForVideo(),
      onChange: (snap) => {
        if (ui.videoEmpty) ui.videoEmpty.classList.toggle('hidden', Boolean(snap && snap.kind));
      },
      onKindMismatch: () => {
        const message = 'That source is audio. Add it in the Music tab.';
        if (ui.videoNote) ui.videoNote.textContent = message;
        toast(message, 'error');
      },
      onYouTube: (event) => {
        if (!event) return;
        if (event.event === 'error') {
          const message = event.message || 'YouTube refused this video.';
          if (IS_PIN) setPinStatus(message, 'error');
          else toast(message, 'error');
        }
        if (
          event.event === 'state' &&
          event.state &&
          event.state.playerState === 0 &&
          IS_PIN &&
          pinExitOnStop
        ) {
          setPinStatus('Playback finished. Closing the PIN window.');
          setTimeout(() => window.close(), 600);
        }
      },
      // Video positions obey the same "restore previous state" preference.
      resumeAllowed: () => !pageSettings || pageSettings.startup !== 'empty'
    }
  );
}

async function loadYouTube(videoId, title, opts = {}) {
  if (!video) return false;
  if (!videoId) {
    setVideoStatus('That YouTube link does not contain a usable video id.', 'error');
    return false;
  }
  return video.loadYouTube(videoId, title || 'YouTube video', {
    autoplay: opts.autoplay !== false,
    position: Number(opts.position) || 0,
    volume: videoLoadVolume(),
    rate: videoLoadRate()
  });
}

/** Load any accepted source into the video surface. */
async function loadVideoSource(raw, options = {}) {
  if (!video) {
    setVideoStatus('The video player is not ready yet.', 'error');
    return false;
  }
  const detected = classifySource(raw);
  const ok = await video.load(raw, {
    autoplay: options.autoplay !== false,
    position: Number(options.position) || 0,
    volume: videoLoadVolume(),
    rate: videoLoadRate()
  });
  if (ui.videoNote) ui.videoNote.textContent = ok && detected.ok ? detected.notice || '' : '';
  if (ok) renderVideoLibrary();
  return ok;
}

function openVideoFromTrack(track) {
  if (!track) return;
  showTab('video');
  if (track.kind === 'youtube' && track.videoId) {
    loadYouTube(track.videoId, track.title, { autoplay: true });
  } else {
    resolveAndLoadTrack(track);
  }
}

async function resolveAndLoadTrack(track) {
  showTab('video');
  if (!track || !video) return false;
  const payload =
    track.source === 'local'
      ? { source: 'local', kind: 'video', localId: track.localId, title: track.title || 'Video' }
      : track;
  const ok = await video.loadTrack(payload, {
    autoplay: track.autoplay !== false,
    position: Number(track.position) || 0,
    volume: videoLoadVolume(),
    rate: videoLoadRate()
  });
  if (ok) renderVideoLibrary();
  return ok;
}

if (ui.videoLoad) {
  ui.videoLoad.addEventListener('click', async () => {
    const raw = ui.videoUrl ? ui.videoUrl.value.trim() : '';
    if (!raw) {
      setVideoStatus('Paste a video link first.', 'error');
      return;
    }
    ui.videoLoad.disabled = true;
    await loadVideoSource(raw);
    ui.videoLoad.disabled = false;
  });
}

if (ui.videoUrl) {
  ui.videoUrl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (ui.videoLoad) ui.videoLoad.click();
    }
  });
}

if (ui.videoChooseFile && ui.videoFile) {
  ui.videoChooseFile.addEventListener('click', () => ui.videoFile.click());
  ui.videoFile.addEventListener('change', async () => {
    const file = ui.videoFile.files && ui.videoFile.files[0];
    ui.videoFile.value = '';
    if (!file) return;
    try {
      const track = await storeLocalFile(file);
      if (track.kind !== 'video') {
        setVideoStatus('That file is audio. Add it in the Music tab.', 'error');
        return;
      }
      await resolveAndLoadTrack({ ...track, autoplay: true });
    } catch (error) {
      setVideoStatus((error && error.message) || 'The file could not be opened.', 'error');
    }
  });
}

if (ui.videoClose) {
  ui.videoClose.addEventListener('click', () => {
    if (!video) return;
    video.clear();
    renderVideoLibrary();
  });
}

async function togglePictureInPicture() {
  if (!video) return;
  const snap = video.snapshot();
  if (!snap.kind) {
    setVideoStatus('Load a video first.', 'error');
    return;
  }
  const result = await video.requestPictureInPicture();
  if (!result || !result.ok) {
    setVideoStatus((result && result.error) || 'Chrome did not open Picture-in-Picture.', 'error');
    return;
  }
  if (result.active) {
    setVideoStatus(
      result.kind === 'document'
        ? 'YouTube is in Chrome Document Picture-in-Picture. Use “Back to player” in that window to return.'
        : 'Picture-in-Picture is on. Video stays above other windows.',
      'ok'
    );
  } else {
    setVideoStatus('Picture-in-Picture closed. The video stays at the same position.', 'ok');
  }
}

if (ui.videoPip) ui.videoPip.addEventListener('click', () => void togglePictureInPicture());
if (ui.videoPin) ui.videoPin.addEventListener('click', () => void togglePictureInPicture());

if (ui.videoRestart) {
  ui.videoRestart.addEventListener('click', async () => {
    if (!video) return;
    await video.restart();
    renderVideoLibrary();
  });
}

if (ui.videoFull) {
  ui.videoFull.addEventListener('click', async () => {
    if (!video) return;
    const snap = video.snapshot();
    if (!snap.kind) {
      setVideoStatus('Load a video first.', 'error');
      return;
    }
    const target = snap.mode === 'youtube' ? ui.videoStage : ui.videoEl;
    if (!target) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await target.requestFullscreen();
    } catch (error) {
      setVideoStatus('Chrome refused fullscreen for this surface.', 'error');
    }
  });
}

async function restoreVideoState() {
  if (IS_MINI || !video) return;
  if (!pageSettings) await loadSettings().catch(() => {});
  if (pageSettings && pageSettings.startup === 'empty') return;
  const restored = await video.restore();
  if (restored) renderVideoLibrary();
}

async function renderVideoLibrary() {
  if (!ui.videoList || IS_MINI) return;
  const library = video ? await video.recentVideos() : await readVideoLibrary();
  const fromHistory = latestHistory.filter((item) => item.kind === 'video' || item.kind === 'youtube');
  const entries = [];
  const seen = new Set();
  for (const item of [...library, ...fromHistory]) {
    const key = `${item.kind}:${item.url || item.localId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(item);
  }
  ui.videoList.textContent = '';
  if (!entries.length) {
    const li = document.createElement('li');
    li.className = 'player-empty';
    li.textContent = 'No videos yet. Load one above and it appears here.';
    ui.videoList.append(li);
    return;
  }
  for (const item of entries.slice(0, 12)) {
    const li = document.createElement('li');
    li.className = 'player-row';
    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'player-row-main';
    const name = document.createElement('span');
    name.className = 'player-row-title';
    name.textContent = item.title || 'Video';
    const meta = document.createElement('span');
    meta.className = 'player-row-meta';
    meta.textContent =
      item.kind === 'youtube' ? 'YouTube' : item.kind === 'local' ? 'Local file' : 'Direct link';
    play.append(name, meta);
    play.addEventListener('click', () => {
      if (item.kind === 'youtube' && item.videoId) {
        showTab('video');
        loadYouTube(item.videoId, item.title, { autoplay: true });
      } else if ((item.kind === 'local' || item.localId) && item.localId) {
        resolveAndLoadTrack({
          source: 'local',
          kind: 'video',
          localId: item.localId,
          title: item.title,
          autoplay: true
        });
      } else if (item.url) {
        showTab('video');
        loadVideoSource(item.url, { autoplay: true });
      }
    });
    li.append(play);
    ui.videoList.append(li);
  }
}

// --------------------------------------------------------------- mini window ----
let docPipWindow = null;
let docPipRestore = null;

function docPipAvailable() {
  return typeof documentPictureInPicture !== 'undefined' && Boolean(documentPictureInPicture.requestWindow);
}

/** A pinned audio control panel for the mini music window. */
async function openDocumentPip() {
  if (!docPipAvailable()) return null;
  if (docPipWindow) {
    docPipWindow.focus();
    return docPipWindow;
  }
  const pip = await documentPictureInPicture.requestWindow({ width: 320, height: 128 });
  docPipWindow = pip;
  pip.document.body.style.cssText =
    'margin:0;background:#04070d;color:#e9f2ff;font:12px/1.4 Inter,Segoe UI,system-ui,sans-serif;overflow:hidden;';
  const wrap = pip.document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:10px;';
  const title = pip.document.createElement('div');
  title.style.cssText = 'font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  const row = pip.document.createElement('div');
  row.style.cssText = 'display:flex;align-items:center;gap:8px;';
  const button = (label, hint) => {
    const element = pip.document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.title = hint;
    element.style.cssText =
      'border:1px solid #203249;background:#0a1420;color:#e9f2ff;border-radius:8px;padding:4px 10px;font:inherit;cursor:pointer;';
    return element;
  };
  const playBtn = button('Play', 'Play or pause');
  const prevBtn = button('Prev', 'Previous track');
  const nextBtn = button('Next', 'Next track');
  playBtn.addEventListener('click', () => controller && controller.command('toggle'));
  prevBtn.addEventListener('click', () => controller && controller.command('prev'));
  nextBtn.addEventListener('click', () => controller && controller.command('next'));
  const paint = (state) => {
    title.textContent = state && state.current ? state.current.title : 'Nothing playing';
    playBtn.textContent = state && state.playing ? 'Pause' : 'Play';
  };
  paint(controller ? controller.state : null);
  docPipRestore = () => {};
  wrap.append(title);
  row.append(prevBtn, playBtn, nextBtn);
  wrap.append(row);
  pip.document.body.append(wrap);
  if (controller) {
    const timer = setInterval(() => paint(controller.state), 800);
    pip.addEventListener('pagehide', () => clearInterval(timer), { once: true });
  }
  pip.addEventListener(
    'pagehide',
    () => {
      docPipWindow = null;
      if (docPipRestore) docPipRestore();
      docPipRestore = null;
    },
    { once: true }
  );
  return pip;
}

async function openMiniWindow() {
  const minimizedBehavior = controller && controller.settings ? controller.settings.minimizedBehavior : 'continue';
  if (minimizedBehavior === 'stop') await controller?.command('stop', {}, { quiet: true });
  if (minimizedBehavior === 'pause') await controller?.command('pause', {}, { quiet: true });
  if (videoIsPlaying() && video) {
    // Move the real video into Chrome's Picture-in-Picture window from this click.
    const result = await video.requestPictureInPicture();
    if (result && result.ok && result.active) {
      toast('Video moved to Picture-in-Picture.', 'ok');
      return;
    }
    toast(
      (result && result.error) || 'This video cannot enter Picture-in-Picture. It keeps playing in a small window.',
      'error'
    );
  }
  try {
    await chrome.windows.create({
      url: chrome.runtime.getURL('player/player.html?mini=1'),
      type: 'popup',
      width: 360,
      height: 148,
      focused: true
    });
  } catch (error) {
    toast(error.message || 'The mini player window could not open.', 'error');
  }
}

// --------------------------------------------------------------- downloads ----
function summarizeDownload(item) {
  const name = String(item.filename || item.url || 'Media').split(/[\\/]/).pop();
  const bits = [name];
  if (item.state === 'in_progress') {
    bits.push(`${item.percent || 0}%`);
    const speed = Number(item.speed) || 0;
    if (speed > 0) {
      bits.push(
        speed > 1024 * 1024 ? `${(speed / (1024 * 1024)).toFixed(1)} MB/s` : `${Math.round(speed / 1024)} KB/s`
      );
    }
  } else if (item.state === 'complete') bits.push('finished');
  else if (item.state === 'cancelled') bits.push('cancelled');
  else if (item.state === 'interrupted') bits.push('failed');
  return bits.join(' · ');
}

const playerDownloads = createDownloadCenter({
  status: ui.downloadNote,
  onToast: toast,
  onChange: (items) => {
    const videoItem = items.find((item) => !isAudioFormat(item.format || extensionOf(item.url)));
    if (ui.videoDownloadNote) ui.videoDownloadNote.textContent = videoItem ? summarizeDownload(videoItem) : '';
  }
});

function ensureVideoDownloadPanel() {
  if (!ui.videoDlPanel) return null;
  ui.videoDlPanel.classList.remove('hidden');
  if (!videoDlInstance) {
    videoDlInstance = createDownloadPanel(ui.videoDlPanel, {
      onToast: toast,
      onStarted: () => {
        if (playerDownloads && typeof playerDownloads.refresh === 'function') {
          setTimeout(() => playerDownloads.refresh(), 600);
        }
      }
    });
  }
  return videoDlInstance;
}

function ensureMusicDownloadPanel() {
  if (!ui.musicDlPanel) return null;
  ui.musicDlPanel.classList.remove('hidden');
  if (!musicDlInstance) {
    musicDlInstance = createDownloadPanel(ui.musicDlPanel, {
      onToast: toast,
      onStarted: () => {
        if (playerDownloads && typeof playerDownloads.refresh === 'function') {
          setTimeout(() => playerDownloads.refresh(), 600);
        }
      }
    });
  }
  return musicDlInstance;
}

async function downloadMusicTrack() {
  const state = controller && controller.state;
  const track = state && state.current;
  if (!track) {
    toast('Play a track first, then download it.', 'error');
    return;
  }
  if (track.source === 'local') {
    const result = await exportLocalFile(track.localId, track.title);
    toast(result.success ? 'Export started through Chrome’s download manager.' : result.error, result.success ? 'ok' : 'error');
    return;
  }
  if (track.kind === 'youtube' || isYouTubeUrl(track.url)) {
    // YouTube audio uses the shared download service and the local engine.
    const url = track.url || (track.videoId ? `https://www.youtube.com/watch?v=${track.videoId}` : '');
    if (!url) {
      toast('This YouTube track has no original watch link to download.', 'error');
      return;
    }
    const panel = ensureMusicDownloadPanel();
    if (!panel) {
      toast('The download panel is not available in this window.', 'error');
      return;
    }
    await panel.open({ url, title: track.title, thumbnail: track.artwork || '' });
    return;
  }
  await playerDownloads.start({
    url: track.url,
    title: track.title,
    format: extensionOf(track.url),
    kind: 'audio'
  });
}

async function downloadCurrentVideo() {
  if (!video) return;
  const snap = video.snapshot();
  if (!snap.kind) {
    toast('Load a video first, then download it.', 'error');
    return;
  }
  if (snap.localId) {
    const result = await exportLocalFile(snap.localId, snap.title);
    toast(result.success ? 'Export started through Chrome’s download manager.' : result.error, result.success ? 'ok' : 'error');
    return;
  }
  // Always the original source link: the YouTube watch URL or the original file URL.
  const url = snap.kind === 'youtube' && snap.videoId ? `https://www.youtube.com/watch?v=${snap.videoId}` : snap.url;
  if (!url) {
    toast('This video has no source link to download.', 'error');
    return;
  }
  const panel = ensureVideoDownloadPanel();
  if (!panel) {
    toast('The download panel is not available in this window.', 'error');
    return;
  }
  if (ui.videoDownloadNote) ui.videoDownloadNote.textContent = 'Checking the download source with the shared downloader…';
  const thumb = snap.videoId ? `https://i.ytimg.com/vi/${snap.videoId}/hqdefault.jpg` : '';
  await panel.open({
    url,
    title: snap.title || (snap.kind === 'youtube' ? 'YouTube video' : 'Video'),
    thumbnail: thumb
  });
  if (ui.videoDownloadNote) ui.videoDownloadNote.textContent = '';
}

if (ui.download) ui.download.addEventListener('click', () => void downloadMusicTrack());
if (ui.miniDownload) ui.miniDownload.addEventListener('click', () => void downloadMusicTrack());
if (ui.videoDownload) ui.videoDownload.addEventListener('click', () => void downloadCurrentVideo());
if (ui.miniPlayer) ui.miniPlayer.addEventListener('click', openMiniWindow);

async function initMini() {
  document.body.classList.add('mini');
  document.title = 'FUTURE XY · Mini player';
  if (ui.miniWrap) ui.miniWrap.classList.remove('hidden');
  if (ui.main) ui.main.classList.add('hidden');
  if (ui.brandSub) ui.brandSub.textContent = 'Mini player';

  const miniController = createPlayerController(
    {
      title: ui.miniTitle,
      subtitle: ui.miniSub,
      artwork: ui.miniArt,
      play: ui.miniPlay,
      prev: ui.miniPrev,
      next: ui.miniNext,
      volume: ui.miniVolume,
      status: ui.miniStatus
    },
    { onToast: toast }
  );
  controller = miniController;
  await miniController.refresh();

  if (ui.miniPin) {
    ui.miniPin.addEventListener('click', async () => {
      if (!docPipAvailable()) {
        toast('This Chrome build cannot pin a window above other windows.', 'error');
        return;
      }
      try {
        await openDocumentPip();
      } catch (error) {
        toast('The pinned window could not open.', 'error');
      }
    });
  }

  if (ui.miniExpand) {
    ui.miniExpand.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('player/player.html') });
      window.close();
    });
  }

  if (ui.miniClose) {
    ui.miniClose.addEventListener('click', async () => {
      const settings = miniController.settings;
      const behavior = settings ? settings.minimizedBehavior : 'continue';
      if (behavior === 'stop') await miniController.command('stop', {}, { quiet: true });
      if (behavior === 'pause') await miniController.command('pause', {}, { quiet: true });
      window.close();
    });
  }

  // The mini window is short-lived: keep it in step without a heavy poll.
  setInterval(() => miniController.refresh(), 4000);
}

// ---------------------------------------------------------------- PIN mode ----
function setPinStatus(message, kind = '') {
  if (ui.pinStatus) {
    ui.pinStatus.textContent = message;
    ui.pinStatus.classList.toggle('error', kind === 'error');
    ui.pinStatus.classList.toggle('ok', kind === 'ok');
  }
  const snap = video ? video.snapshot() : null;
  void writePinStatus({
    mode: PIN_MODE,
    pip: Boolean(document.pictureInPictureElement) || Boolean(snap && snap.pipActive),
    playing: videoIsPlaying(),
    note: message
  });
}

async function readPinSettings() {
  try {
    const stored = await chrome.storage.local.get(PLAYER.SETTINGS_KEY);
    return stored[PLAYER.SETTINGS_KEY] || {};
  } catch (error) {
    return {};
  }
}

function setupVideoSession() {
  if (!('mediaSession' in navigator)) return;
  const snap = video ? video.snapshot() : null;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: (snap && snap.title) || 'FUTURE XY video',
      artist: 'FUTURE XY Media Player',
      album: PIN_MODE === 'audio' ? 'PIN audio' : 'PIN video'
    });
    const position = () => (video ? Number(video.snapshot().position) || 0 : 0);
    const handlers = {
      play: () => video && video.play(),
      pause: () => video && video.pause(),
      seekbackward: () => video && video.seek(Math.max(0, position() - 10)),
      seekforward: () => video && video.seek(position() + 10),
      seekto: (details) => {
        if (video && Number.isFinite(details.seekTime)) video.seek(details.seekTime);
      }
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch (error) {
        /* this Chrome build does not support that action */
      }
    }
  } catch (error) {
    /* media session unavailable */
  }
}

function waitForPinMedia(timeout = 20_000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (video) {
        const snap = video.snapshot();
        if (snap.mode === 'direct' && ui.videoEl && (ui.videoEl.readyState >= 1 || ui.videoEl.error)) {
          return resolve(true);
        }
        if (snap.mode === 'youtube') {
          const state = video.getYouTubeState();
          if (state.ready || state.errorCode) return resolve(true);
        }
      }
      if (Date.now() - started > timeout) return resolve(false);
      setTimeout(tick, 150);
    };
    tick();
  });
}

async function currentWindowId() {
  try {
    const win = await chrome.windows.getCurrent();
    return Number(win.id);
  } catch (error) {
    return null;
  }
}

/**
 * Apply one PIN mode for real.
 *   Video = real Chrome Picture-in-Picture. A direct file uses the video element PiP;
 *           a YouTube embed uses Chrome's Document Picture-in-Picture window, because
 *           a cross-origin parent cannot put YouTube's inner video into element PiP.
 *   Audio = the image is hidden with CSS (the media stays rendered and playing), the
 *           window stays open with working controls, and an optional Document
 *           Picture-in-Picture control window can stay above other windows.
 */
async function applyPinMode(mode, { requestPip = true } = {}) {
  const wanted = mode === 'audio' ? 'audio' : 'video';
  const winId = await currentWindowId();
  if (!video) {
    setPinStatus('There is no video to pin. Load a video first.', 'error');
    return false;
  }
  const snap = video.snapshot();
  if (!snap.kind) {
    setPinStatus('There is no video to pin. Load a video first.', 'error');
    return false;
  }

  if (wanted === 'audio') {
    if (snap.pipActive || document.pictureInPictureElement) {
      video.closePictureInPicture();
    }
    if (ui.videoStage) ui.videoStage.classList.add('audio-only');
    document.body.classList.add('pin-audio');
    try {
      if (winId) await chrome.windows.update(winId, { state: 'normal', focused: true });
    } catch (error) {
      /* the window is already normal */
    }
    if (ui.pinFloat) {
      ui.pinFloat.textContent = 'Audio controls on top';
      ui.pinFloat.classList.remove('hidden');
      ui.pinFloat.title = 'Keep audio controls above other windows';
    }
    setPinStatus(
      'PIN Audio Only: the video image is hidden and the sound continues. Press “Return to video” to show the picture again.',
      'ok'
    );
    const prior = (await readPinState()) || {};
    if (winId) {
      void writePinState({ ...prior, windowId: winId, mode: 'audio', media: snap, startedAt: Date.now() });
    }
    // With a real click Chrome allows an always-on-top audio control window. Without
    // one it refuses; the "Audio controls on top" button stays available.
    const pipResult = await video.openAudioOnlyPip({
      onReturnToVideo: () => {
        // Returning from audio-only restores the picture in this window; it must not
        // jump into a muted Picture-in-Picture window.
        void applyPinMode('video', { requestPip: false });
      }
    });
    if (!pipResult.ok && ui.pinFloat) {
      setPinStatus(
        'PIN Audio Only: the image is hidden and the sound continues. Press “Audio controls on top” once to keep controls above other windows.',
        'ok'
      );
    }
    return true;
  }

  // PIN Video
  video.closeAudioOnlyPip();
  if (ui.videoStage) ui.videoStage.classList.remove('audio-only');
  document.body.classList.remove('pin-audio');
  if (ui.pinFloat) {
    ui.pinFloat.textContent = 'Float above windows';
    ui.pinFloat.classList.remove('hidden');
    ui.pinFloat.title = 'Open Chrome Picture-in-Picture';
  }
  try {
    if (winId) await chrome.windows.update(winId, { state: 'normal', focused: true });
  } catch (error) {
    /* the window is already normal */
  }
  if (!requestPip) {
    if (snap.pipActive || document.pictureInPictureElement) video.closePictureInPicture();
    setPinStatus('PIN Audio Only is off. The video picture is visible again and the sound continues.', 'ok');
    const prior = (await readPinState()) || {};
    if (winId) {
      void writePinState({ ...prior, windowId: winId, mode: 'video', media: snap, startedAt: Date.now() });
    }
    return true;
  }
  if (snap.pipActive || document.pictureInPictureElement) {
    setPinStatus('PIN video is active in Chrome Picture-in-Picture.', 'ok');
    return true;
  }
  const result = await video.requestPictureInPicture();
  if (result && result.ok && result.active) {
    setPinStatus(
      result.kind === 'document'
        ? 'PIN video is active: YouTube is in Chrome Document Picture-in-Picture.'
        : 'PIN video is active in Chrome Picture-in-Picture.',
      'ok'
    );
    const prior = (await readPinState()) || {};
    if (winId) {
      void writePinState({ ...prior, windowId: winId, mode: 'video', media: snap, startedAt: Date.now() });
    }
    return true;
  }
  setPinStatus(
    `${(result && result.error) || 'Chrome did not open Picture-in-Picture.'} The video keeps playing in this window. Press “Float above windows” to try again.`,
    'error'
  );
  return false;
}

async function initPinMode() {
  document.body.classList.add('pin-window');
  document.title = PIN_MODE === 'audio' ? 'FUTURE XY · PIN audio' : 'FUTURE XY · PIN video';
  if (ui.pinControls) ui.pinControls.classList.remove('hidden');
  if (ui.brandSub) ui.brandSub.textContent = PIN_MODE === 'audio' ? 'PIN audio only' : 'PIN video';
  if (ui.miniPlayer) ui.miniPlayer.classList.add('hidden');
  if (ui.videoPip) ui.videoPip.classList.add('hidden');
  if (ui.videoPin) ui.videoPin.classList.add('hidden');

  const pinSettings = await readPinSettings();
  pinExitOnStop = pinSettings.pinExitOnStop === true;

  const ready = await waitForPinMedia();
  if (!ready) {
    setPinStatus('The pinned window could not load the media. Check the link and try again.', 'error');
    return;
  }
  if (video && video.mode === 'youtube') {
    const state = video.getYouTubeState();
    if (state.errorCode) {
      setPinStatus(youtubeErrorText(state.errorCode), 'error');
      return;
    }
  }
  if (video && video.mode === 'direct' && ui.videoEl && ui.videoEl.error) {
    setPinStatus('The pinned video could not load. Read the error above.', 'error');
    return;
  }

  setupVideoSession();
  await applyPinMode(PIN_MODE);

  if (ui.pinVideo) ui.pinVideo.addEventListener('click', () => void applyPinMode('video'));
  if (ui.pinAudio) ui.pinAudio.addEventListener('click', () => void applyPinMode('audio'));
  if (ui.pinUnpin) ui.pinUnpin.addEventListener('click', () => window.close());
  if (ui.pinFloat) {
    ui.pinFloat.addEventListener('click', () => {
      if (!video) return;
      if (document.body.classList.contains('pin-audio')) {
        void video.openAudioOnlyPip({ onReturnToVideo: () => void applyPinMode('video', { requestPip: false }) });
      } else {
        void applyPinMode('video');
      }
    });
  }

  if (ui.videoEl) {
    ui.videoEl.addEventListener('enterpictureinpicture', () => {
      setPinStatus('PIN video is active in Chrome Picture-in-Picture.', 'ok');
    });
    ui.videoEl.addEventListener('leavepictureinpicture', () => {
      if (document.body.classList.contains('pin-audio')) return;
      setPinStatus(
        'Picture-in-Picture closed. The video keeps playing in this pinned window. Press “Float above windows” to open it again.'
      );
    });
  }

  // A fresh window has no user activation, so the automatic PiP attempt can be
  // refused. One real click anywhere outside the PIN buttons tries again.
  const firstGesture = (event) => {
    if (event.target && event.target.closest && event.target.closest('#pinControls')) return;
    window.removeEventListener('pointerdown', firstGesture, true);
    if (document.body.classList.contains('pin-audio')) return;
    const snap = video && video.snapshot();
    if (!snap || !snap.kind || snap.pipActive) return;
    void applyPinMode('video');
  };
  setTimeout(() => {
    if (!IS_PIN || document.body.classList.contains('pin-audio')) return;
    const snap = video && video.snapshot();
    if (snap && snap.kind && !snap.pipActive) {
      window.addEventListener('pointerdown', firstGesture, true);
    }
  }, 1400);

  if (ui.videoEl && pinExitOnStop) {
    ui.videoEl.addEventListener('ended', () => {
      setPinStatus('Playback finished. Closing the PIN window.');
      setTimeout(() => window.close(), 600);
    });
  }

  window.addEventListener('pagehide', () => {
    void clearPinState();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session' || !changes[PIN_COMMAND_KEY] || !changes[PIN_COMMAND_KEY].newValue) return;
    const action = changes[PIN_COMMAND_KEY].newValue.action;
    if (action === 'video' || action === 'audio') void applyPinMode(action);
    if (action === 'unpin') window.close();
    if (action === 'return') {
      chrome.tabs.create({ url: chrome.runtime.getURL('player/player.html') });
      window.close();
    }
  });
}

/** Fullscreen and Pin open this window; it must not need another click to fill the screen. */
function enterHandoffFullscreen() {
  document.body.classList.add('cinema');
  const attempt = async () => {
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
    } catch (error) {
      // The window itself was created in the fullscreen state, so the video is still large.
    }
  };
  setTimeout(attempt, 0);
  window.addEventListener('click', attempt, { once: false });
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) document.body.classList.remove('cinema');
  });
  toast('Fullscreen player. Press Escape to leave fullscreen.', 'ok');
}

/** A fresh document has no user activation, so PiP needs one click here. */
function maybeRequestPip() {
  const attempt = async () => {
    if (!video || !video.snapshot().kind) {
      setVideoStatus('Load a video first.', 'error');
      return;
    }
    const result = await video.requestPictureInPicture();
    if (result && result.ok && result.active) {
      setVideoStatus(
        result.kind === 'document'
          ? 'YouTube is in Chrome Document Picture-in-Picture. Use “Back to player” in that window to return.'
          : 'Picture-in-Picture is on. Video stays above other windows.',
        'ok'
      );
    } else {
      setVideoStatus((result && result.error) || 'Chrome did not open Picture-in-Picture. Press the button in this window.', 'error');
    }
    window.removeEventListener('click', attempt);
  };
  setTimeout(attempt, 1200);
  window.addEventListener('click', attempt);
}

if (IS_MINI) {
  initMini().catch((error) => {
    if (ui.miniStatus) ui.miniStatus.textContent = error.message || 'The mini player could not start.';
  });
} else {
  // Wait for the settings answer first: that round trip also installs or repairs the
  // YouTube Referer rule, so the first embed request already carries the Referer.
  (async () => {
    await loadSettings().catch(() => {});
    renderVideoLibrary().catch(() => {});
    const requestedVideo = MINI_PARAMS.get('video');
    if (requestedVideo) {
      showTab('video');
      loadVideoSource(requestedVideo, { autoplay: true, position: START_AT }).catch(() => {});
    } else if (LOCAL_ID_PARAM) {
      showTab('video');
      resolveAndLoadTrack({
        source: 'local',
        kind: 'video',
        localId: LOCAL_ID_PARAM,
        title: 'Pinned video',
        position: START_AT,
        autoplay: true
      }).catch(() => {});
    } else {
      restoreVideoState().catch(() => {});
    }
    if (IS_PIN) {
      initPinMode().catch(() => {
        setPinStatus('The PIN window could not start.', 'error');
      });
    } else if (FULLSCREEN_REQUEST) enterHandoffFullscreen();
    else if (PIP_REQUEST) maybeRequestPip();
  })().catch(() => {});
}
