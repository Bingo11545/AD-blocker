/**
 * FUTURE XY Media Player - page and mini window controller.
 *
 * Music playback is owned by the offscreen engine, so this page only sends
 * commands and renders the engine's real state. Video plays in this page (a direct
 * file in an HTMLVideoElement, a YouTube link in YouTube's own embed), because a
 * video needs a visible surface. Starting a video pauses the music session first.
 */
import { sendRequest } from '../utils/messaging.js';
import {
  createPlayerController,
  createSourceAdder,
  createPlaylistView,
  createHistoryView,
  storeLocalFile
} from '../utils/player-client.js';
import {
  classifySource,
  normalizePlayerSettings,
  formatTime,
  youtubeEmbedUrl,
  youtubeErrorText,
  describeMediaError
} from './media-model.js';
import {
  createDownloadCenter,
  exportLocalFile,
  extensionOf,
  isAudioFormat,
  isYouTubeUrl
} from '../utils/media-download.js';
import { clearPosition, videoPositionKey } from '../utils/positions.js';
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
  videoDownload: $('videoDownload'),
  videoDownloadNote: $('videoDownloadNote'),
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

// -------------------------------------------------------------------- music ----\n
let controller = null;
let playlistView = null;
let historyView = null;
let latestHistory = [];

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
          renderVideoLibrary();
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

  const adder = createSourceAdder(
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

// ----------------------------------------------------------------- settings ----\n
async function loadSettings() {
  const response = await sendRequest(MSG.PLAYER_SETTINGS, {}, { timeout: 12_000 });
  if (!response.success) {
    if (ui.settingsStatus) {
      ui.settingsStatus.textContent = response.error || 'The settings could not be read.';
      ui.settingsStatus.classList.add('error');
    }
    return;
  }
  applySettingsToPage(response.settings);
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
  const settings = normalizePlayerSettings(response.settings);
  applySettingsToPage(settings);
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

// -------------------------------------------------------------------- tabs ----\n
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

// ----------------------------------------------------------------- position ----\n
let videoSaveTimer = null;
function saveVideoState(patch) {
  clearTimeout(videoSaveTimer);
  videoSaveTimer = setTimeout(async () => {
    try {
      await chrome.storage.local.set({ [VIDEO_STATE_KEY]: { ...patch, updatedAt: Date.now() } });
    } catch (error) {
      /* position memory is a convenience */
    }
  }, 1000);
}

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

async function rememberVideo(entry) {
  const library = await readVideoLibrary();
  const next = [
    { ...entry, addedAt: Date.now() },
    ...library.filter((item) => `${item.kind}:${item.url || item.localId}` !== `${entry.kind}:${entry.url || entry.localId}`)
  ].slice(0, 20);
  try {
    await chrome.storage.local.set({ [VIDEO_LIBRARY_KEY]: next });
  } catch (error) {
    /* the library is a convenience */
  }
  renderVideoLibrary();
}

// -------------------------------------------------------------------- video ----\n
let videoMode = ''; // 'direct' | 'youtube' | ''
let videoDragging = false;
let ytReadyAt = 0;
let ytStateTimer = null;
let currentVideo = null;

function setVideoStatus(text, kind = '') {
  if (!ui.videoStatus) return;
  ui.videoStatus.textContent = text;
  ui.videoStatus.classList.toggle('error', kind === 'error');
  ui.videoStatus.classList.toggle('ok', kind === 'ok');
}

function videoIsPlaying() {
  if (videoMode === 'direct') return Boolean(ui.videoEl && !ui.videoEl.paused && !ui.videoEl.ended);
  return false;
}

function pauseMusicForVideo() {
  if (!controller) return;
  const state = controller.state;
  if (state && state.playing) controller.command('pause', {}, { quiet: true });
}

function pauseVideoForMusic() {
  if (videoMode !== 'direct' || !ui.videoEl) return;
  if (!ui.videoEl.paused) ui.videoEl.pause();
}

function updateVideoLabels() {
  if (videoMode !== 'direct' || !ui.videoEl) return;
  const duration = Number(ui.videoEl.duration) || 0;
  const position = Number(ui.videoEl.currentTime) || 0;
  if (ui.videoSeek && !videoDragging) {
    ui.videoSeek.max = String(Math.max(1, Math.round(duration)));
    ui.videoSeek.value = String(Math.min(Math.round(position), Math.max(1, Math.round(duration))));
  }
  if (ui.videoElapsed) ui.videoElapsed.textContent = formatTime(position);
  if (ui.videoDuration) ui.videoDuration.textContent = duration ? formatTime(duration) : '--:--';
  if (ui.videoPlay) {
    const playing = !ui.videoEl.paused;
    ui.videoPlay.dataset.playing = playing ? 'true' : 'false';
    ui.videoPlay.classList.toggle('playing', playing);
    ui.videoPlay.setAttribute('aria-label', playing ? 'Pause video' : 'Play video');
  }
  if (ui.videoMute) {
    ui.videoMute.dataset.muted = ui.videoEl.muted ? 'true' : 'false';
    ui.videoMute.setAttribute('aria-pressed', ui.videoEl.muted ? 'true' : 'false');
  }
  if (currentVideo) {
    saveVideoState({ ...currentVideo, position, duration });
  }
}

function showVideoSurface(mode) {
  videoMode = mode;
  if (ui.videoStage) ui.videoStage.classList.toggle('loaded', Boolean(mode));
  if (ui.videoEl) ui.videoEl.classList.toggle('hidden', mode !== 'direct');
  if (ui.videoFrame) ui.videoFrame.classList.toggle('hidden', mode !== 'youtube');
  if (ui.videoEmpty) ui.videoEmpty.classList.toggle('hidden', Boolean(mode));
}

function clearVideoElement() {
  if (!ui.videoEl) return;
  try {
    ui.videoEl.pause();
    ui.videoEl.removeAttribute('src');
    ui.videoEl.load();
  } catch (error) {
    /* already cleared */
  }
}

function stopYtPolling() {
  if (ytStateTimer) clearInterval(ytStateTimer);
  ytStateTimer = null;
}

function postYouTube(func, args = []) {
  try {
    if (!ui.videoFrame || !ui.videoFrame.contentWindow) return;
    ui.videoFrame.contentWindow.postMessage(
      JSON.stringify({ event: 'command', func, args }),
      'https://www.youtube-nocookie.com'
    );
  } catch (error) {
    /* the frame has not loaded yet */
  }
}

function applyYtInfo(info) {
  if (!info) return;
  const duration = Number(info.duration) || 0;
  const position = Number(info.currentTime) || 0;
  if (ui.videoSeek && duration) {
    ui.videoSeek.max = String(Math.round(duration));
    if (!videoDragging) ui.videoSeek.value = String(Math.min(Math.round(position), Math.round(duration)));
  }
  if (ui.videoElapsed) ui.videoElapsed.textContent = formatTime(position);
  if (ui.videoDuration && duration) ui.videoDuration.textContent = formatTime(duration);
  const playing = Number(info.playerState) === 1;
  if (ui.videoPlay) {
    ui.videoPlay.dataset.playing = playing ? 'true' : 'false';
    ui.videoPlay.classList.toggle('playing', playing);
  }
  if (currentVideo) saveVideoState({ ...currentVideo, position, duration });
}

window.addEventListener('message', (event) => {
  if (!/^https:\/\/(www\.)?youtube(-nocookie)?\.com$/.test(event.origin)) return;
  if (ui.videoFrame && event.source && event.source !== ui.videoFrame.contentWindow) return;
  let data = event.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch (error) {
      return;
    }
  }
  if (!data || typeof data !== 'object') return;
  if (data.event === 'infoDelivery' && data.info) applyYtInfo(data.info);
  if (data.event === 'onStateChange' && data.info !== undefined) applyYtInfo({ playerState: data.info });
  if (data.event === 'onReady') setVideoStatus('YouTube is ready. Use the embed controls or the buttons here.', 'ok');
  if (data.event === 'onError') {
    const message = youtubeErrorText(data.info);
    setVideoStatus(message, 'error');
    toast(message, 'error');
  }
});

async function loadYouTube(videoId, title, { autoplay = true, position = 0 } = {}) {
  const origin = chrome.runtime.getURL('').replace(/\/$/, '');
  const embed = youtubeEmbedUrl(videoId, origin, { autoplay, start: position });
  if (!embed) {
    setVideoStatus('That YouTube link does not contain a usable video id.', 'error');
    return;
  }
  clearVideoElement();
  stopYtPolling();
  pauseMusicForVideo();
  currentVideo = { kind: 'youtube', videoId, url: `https://www.youtube.com/watch?v=${videoId}`, title };
  showVideoSurface('youtube');
  ui.videoFrame.src = embed;
  ui.videoFrame.classList.remove('hidden');
  if (!IS_PIN && ui.videoRate) ui.videoRate.value = '1';
  setVideoStatus(
    'YouTube plays in YouTube’s own embed. Its ads, region rules and DRM stay in force.'
  );
  ytReadyAt = Date.now();
  // The embed reports its state by postMessage; if it never does, say so instead of
  // pretending the external buttons work.
  ytStateTimer = setTimeout(() => {
    if (videoMode === 'youtube' && Date.now() - ytReadyAt >= 5000) {
      setVideoStatus(
        'The YouTube embed did not report playback state. Use the controls inside the video; the buttons here may not reach it.',
        'error'
      );
    }
  }, 5200);
  rememberVideo({ kind: 'youtube', videoId, url: currentVideo.url, title });
}

async function loadDirectVideo(url, title, { autoplay = true, position = 0, localId = '' } = {}) {
  if (!ui.videoEl) return;
  clearVideoElement();
  stopYtPolling();
  pauseMusicForVideo();
  showVideoSurface('direct');
  currentVideo = { kind: 'direct', url, localId, title };
  ui.videoEl.src = url;
  ui.videoEl.load();
  ui.videoEl.volume = Math.min(1, Math.max(0, Number(ui.videoVolume ? ui.videoVolume.value : 100) / 100));
  ui.videoEl.playbackRate = Number(ui.videoRate ? ui.videoRate.value : 1) || 1;
  const seekTo = Number(position) || 0;
  ui.videoEl.addEventListener(
    'loadedmetadata',
    () => {
      if (seekTo > 0 && seekTo < (ui.videoEl.duration || 0)) {
        try {
          ui.videoEl.currentTime = seekTo;
        } catch (error) {
          /* the seek is optional */
        }
      }
    },
    { once: true }
  );
  if (autoplay) {
    try {
      await ui.videoEl.play();
    } catch (error) {
      setVideoStatus('Chrome blocked automatic video playback. Press play.', 'error');
    }
  }
  setVideoStatus(title ? `Loaded “${title}”.` : 'Video loaded.', 'ok');
}

/** Load any accepted source into the video surface. */
async function loadVideoSource(raw, options = {}) {
  const detected = classifySource(raw);
  if (!detected.ok) {
    setVideoStatus(detected.error, 'error');
    if (ui.videoNote) ui.videoNote.textContent = detected.error;
    return false;
  }
  if (detected.kind === 'audio') {
    setVideoStatus(
      'That link points at an audio file. Use the Music tab so it keeps playing in the background.',
      'error'
    );
    return false;
  }

  // A link without a media extension may be anything. Ask the server what it really
  // returns instead of pretending it is a video and showing a vague player error.
  let target = detected;
  if (!detected.videoId && !detected.format) {
    setVideoStatus('Checking what that link returns…');
    const probe = await sendRequest(MSG.MEDIA_PROBE, { url: detected.url }, { timeout: 25_000 });
    if (!probe.success) {
      setVideoStatus(probe.error || 'That link could not be checked, so it was not loaded.', 'error');
      return false;
    }
    const info = probe.data || {};
    if (info.kind === 'audio') {
      setVideoStatus('The server says this is an audio file. Add it in the Music tab.', 'error');
      return false;
    }
    if (info.kind !== 'file') {
      setVideoStatus(
        info.notice || 'That link does not return a video file, so there is nothing to play.',
        'error'
      );
      return false;
    }
    target = {
      ...detected,
      url: info.finalUrl || detected.url,
      title: info.title || detected.title,
      notice: info.notice || ''
    };
  }

  if (target.videoId) {
    await loadYouTube(target.videoId, options.title || target.title, options);
    if (ui.videoNote) ui.videoNote.textContent = target.notice;
  } else {
    await loadDirectVideo(target.url, options.title || target.title, options);
    await rememberVideo({ kind: 'direct', url: target.url, title: options.title || target.title });
    if (ui.videoNote) ui.videoNote.textContent = target.notice || '';
  }
  return true;
}

function openVideoFromTrack(track) {
  if (!track) return;
  if (track.kind === 'youtube') {
    showTab('video');
    loadYouTube(track.videoId, track.title, { autoplay: true });
  } else if (track.kind === 'video' || track.source === 'local') {
    resolveAndLoadTrack(track);
  }
}

async function resolveAndLoadTrack(track) {
  showTab('video');
  if (track.source === 'local') {
    try {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(PLAYER.DB_NAME, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(PLAYER.DB_STORE)) db.createObjectStore(PLAYER.DB_STORE);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const blob = await new Promise((resolve, reject) => {
        const tx = db.transaction(PLAYER.DB_STORE, 'readonly');
        const request = tx.objectStore(PLAYER.DB_STORE).get(track.localId);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      if (!blob) {
        setVideoStatus('That local video is no longer stored. Add it again.', 'error');
        return;
      }
      await loadDirectVideo(URL.createObjectURL(blob), track.title, {
        autoplay: true,
        position: Number(track.position) || 0
      });
      await rememberVideo({ kind: 'local', localId: track.localId, title: track.title });
    } catch (error) {
      setVideoStatus((error && error.message) || 'The local video could not be opened.', 'error');
    }
    return;
  }
  await loadVideoSource(track.url, { autoplay: true, title: track.title });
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
      await resolveAndLoadTrack(track);
    } catch (error) {
      setVideoStatus((error && error.message) || 'The file could not be opened.', 'error');
    }
  });
}

// Direct video events.
if (ui.videoEl) {
  for (const name of ['timeupdate', 'loadedmetadata', 'durationchange', 'play', 'pause', 'volumechange', 'ratechange']) {
    ui.videoEl.addEventListener(name, updateVideoLabels);
  }
  ui.videoEl.addEventListener('playing', () => {
    pauseMusicForVideo();
    setVideoStatus('Playing.', 'ok');
  });
  ui.videoEl.addEventListener('waiting', () => setVideoStatus('Buffering…'));
  ui.videoEl.addEventListener('error', () => {
    const code = ui.videoEl.error && ui.videoEl.error.code;
    setVideoStatus(describeMediaError(code, ui.videoEl.src), 'error');
  });
  ui.videoEl.addEventListener('ended', () => {
    setVideoStatus('Video finished.');
  });
}

if (ui.videoSeek) {
  ui.videoSeek.addEventListener('input', () => {
    videoDragging = true;
    if (ui.videoElapsed) ui.videoElapsed.textContent = formatTime(Number(ui.videoSeek.value));
  });
  ui.videoSeek.addEventListener('change', () => {
    videoDragging = false;
    const position = Number(ui.videoSeek.value) || 0;
    if (videoMode === 'direct' && ui.videoEl) {
      try {
        ui.videoEl.currentTime = position;
      } catch (error) {
        /* ignore */
      }
    } else if (videoMode === 'youtube') {
      postYouTube('seekTo', [position, true]);
    }
  });
}

if (ui.videoPlay) {
  ui.videoPlay.addEventListener('click', async () => {
    if (videoMode === 'direct' && ui.videoEl) {
      if (ui.videoEl.paused) {
        try {
          await ui.videoEl.play();
        } catch (error) {
          setVideoStatus('The video could not start. Press play in the video controls.', 'error');
        }
      } else {
        ui.videoEl.pause();
      }
    } else if (videoMode === 'youtube') {
      postYouTube('playVideo');
      setVideoStatus('Sent play to the YouTube embed. If nothing happens, use its own play button.');
    } else {
      setVideoStatus('Load a video first.', 'error');
    }
  });
}

if (ui.videoMute) {
  ui.videoMute.addEventListener('click', () => {
    if (videoMode === 'direct' && ui.videoEl) {
      ui.videoEl.muted = !ui.videoEl.muted;
      updateVideoLabels();
    } else if (videoMode === 'youtube') {
      postYouTube('mute');
      toast('Sent mute to the YouTube embed.', 'ok');
    }
  });
}

if (ui.videoRate) {
  ui.videoRate.addEventListener('change', () => {
    const rate = Number(ui.videoRate.value) || 1;
    if (videoMode === 'direct' && ui.videoEl) ui.videoEl.playbackRate = rate;
    else if (videoMode === 'youtube') postYouTube('setPlaybackRate', [rate]);
  });
}

if (ui.videoVolume) {
  ui.videoVolume.addEventListener('input', () => {
    if (videoMode === 'direct' && ui.videoEl) {
      ui.videoEl.volume = Math.min(1, Math.max(0, Number(ui.videoVolume.value) / 100));
    }
  });
}

if (ui.videoClose) {
  ui.videoClose.addEventListener('click', () => {
    clearVideoElement();
    stopYtPolling();
    if (ui.videoFrame) ui.videoFrame.removeAttribute('src');
    showVideoSurface('');
    currentVideo = null;
    setVideoStatus('Video closed.');
    try {
      chrome.storage.local.remove(VIDEO_STATE_KEY);
    } catch (error) {
      /* ignore */
    }
  });
}

if (ui.videoFull) {
  ui.videoFull.addEventListener('click', async () => {
    const target = videoMode === 'youtube' ? ui.videoStage : ui.videoEl;
    if (!target) {
      setVideoStatus('Load a video first.', 'error');
      return;
    }
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await target.requestFullscreen();
    } catch (error) {
      setVideoStatus('Chrome refused fullscreen for this surface.', 'error');
    }
  });
}

if (ui.videoPip) {
  ui.videoPip.addEventListener('click', async () => {
    if (videoMode !== 'direct' || !ui.videoEl) {
      setVideoStatus(
        'Picture-in-Picture works for direct video files. YouTube keeps its embed controls and does not allow it from here.',
        'error'
      );
      return;
    }
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await ui.videoEl.requestPictureInPicture();
    } catch (error) {
      setVideoStatus('This video cannot enter Picture-in-Picture right now.', 'error');
    }
  });
}

// ------------------------------------------------------------------ document PiP ----\n
let docPipWindow = null;
let docPipRestore = null;

function docPipAvailable() {
  return typeof documentPictureInPicture !== 'undefined' && Boolean(documentPictureInPicture.requestWindow);
}

function closeDocPip() {
  if (!docPipWindow) return;
  try {
    docPipWindow.close();
  } catch (error) {
    /* already closed */
  }
}

/** A pinned control panel (audio) or a pinned video surface, kept above other windows. */
async function openDocumentPip({ video = false } = {}) {
  if (!docPipAvailable()) return null;
  if (docPipWindow) {
    docPipWindow.focus();
    return docPipWindow;
  }
  const pip = await documentPictureInPicture.requestWindow({
    width: video ? 440 : 320,
    height: video ? 290 : 128
  });
  docPipWindow = pip;
  pip.document.body.style.cssText =
    'margin:0;background:#04070d;color:#e9f2ff;font:12px/1.4 Inter,Segoe UI,system-ui,sans-serif;overflow:hidden;';

  if (video && ui.videoEl) {
    const holder = pip.document.createElement('div');
    holder.style.cssText = 'width:100%;height:100%;display:flex;background:#000;';
    ui.videoEl.style.width = '100%';
    ui.videoEl.style.height = '100%';
    holder.append(ui.videoEl);
    pip.document.body.append(holder);
    docPipRestore = () => {
      if (ui.videoStage && ui.videoEl) {
        ui.videoEl.style.width = '';
        ui.videoEl.style.height = '';
        ui.videoStage.prepend(ui.videoEl);
      }
    };
    setVideoStatus('Pinned video stays above other windows until you close it.', 'ok');
  } else {
    const wrap = pip.document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:10px;';
    const title = pip.document.createElement('div');
    title.style.cssText = 'font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    const row = pip.document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;';
    const button = (label, text) => {
      const element = pip.document.createElement('button');
      element.type = 'button';
      element.textContent = label;
      element.title = text;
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
    // Keep the pinned panel in step with the engine.
    if (controller) {
      const timer = setInterval(() => paint(controller.state), 800);
      pip.addEventListener('pagehide', () => clearInterval(timer), { once: true });
    }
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

if (ui.videoPin) {
  ui.videoPin.addEventListener('click', async () => {
    if (!docPipAvailable()) {
      setVideoStatus(
        'This Chrome build has no Document Picture-in-Picture. Use Picture-in-Picture for direct video files. Chrome cannot keep a normal window above every app.',
        'error'
      );
      return;
    }
    const wantVideo = videoMode === 'direct';
    try {
      await openDocumentPip({ video: wantVideo });
      if (wantVideo) pauseMusicForVideo();
      else setVideoStatus('Pinned the audio controls above other windows.', 'ok');
    } catch (error) {
      setVideoStatus('Chrome did not open the pinned window.', 'error');
    }
  });
}

// ------------------------------------------------------------- boolean persistence ----\n
async function restoreVideoState() {
  const state = await readVideoState();
  if (!state || !state.kind) return;
  if (IS_MINI) return;
  if (state.kind === 'youtube' && state.videoId) {
    await loadYouTube(state.videoId, state.title || 'YouTube video', {
      autoplay: false,
      position: state.position || 0
    });
    setVideoStatus('Restored your last video, paused. Press play to continue.', 'ok');
  } else if (state.kind === 'direct' && state.url) {
    await loadDirectVideo(state.url, state.title || 'Video', {
      autoplay: false,
      position: state.position || 0
    });
    setVideoStatus('Restored your last video, paused. Press play to continue.', 'ok');
  } else if (state.kind === 'local' && state.localId) {
    await resolveAndLoadTrack({ source: 'local', kind: 'video', localId: state.localId, title: state.title });
    if (ui.videoEl) {
      ui.videoEl.pause();
      if (state.position) {
        ui.videoEl.addEventListener(
          'loadedmetadata',
          () => {
            try {
              ui.videoEl.currentTime = state.position;
            } catch (error) {
              /* ignore */
            }
          },
          { once: true }
        );
      }
    }
  }
}

async function renderVideoLibrary() {
  if (!ui.videoList) return;
  const library = await readVideoLibrary();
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
    meta.textContent = item.kind === 'youtube' ? 'YouTube' : item.kind === 'local' ? 'Local file' : 'Direct link';
    play.append(name, meta);
    play.addEventListener('click', () => {
      if (item.kind === 'youtube' && item.videoId) {
        showTab('video');
        loadYouTube(item.videoId, item.title, { autoplay: true });
      } else if (item.kind === 'local' && item.localId) {
        resolveAndLoadTrack({ source: 'local', kind: 'video', localId: item.localId, title: item.title });
      } else if (item.url) {
        showTab('video');
        loadVideoSource(item.url, { autoplay: true, title: item.title });
      }
    });
    li.append(play);
    ui.videoList.append(li);
  }
}

// --------------------------------------------------------------- mini window ----\n
async function openMiniWindow() {
  const minimizedBehavior = controller && controller.settings ? controller.settings.minimizedBehavior : 'continue';
  if (minimizedBehavior === 'stop') await controller?.command('stop', {}, { quiet: true });
  if (minimizedBehavior === 'pause') await controller?.command('pause', {}, { quiet: true });
  if (videoIsPlaying()) {
    // Video cannot move to a mini window without restarting the file, so the honest
    // option is the browser's own Picture-in-Picture.
    try {
      await ui.videoEl.requestPictureInPicture();
      toast('Video moved to Picture-in-Picture.', 'ok');
      return;
    } catch (error) {
      toast('This video cannot enter Picture-in-Picture. It will keep playing in a small window.', 'error');
    }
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
      bits.push(speed > 1024 * 1024 ? `${(speed / (1024 * 1024)).toFixed(1)} MB/s` : `${Math.round(speed / 1024)} KB/s`);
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
    toast('YouTube does not authorize this extension to download its streams.', 'error');
    return;
  }
  await playerDownloads.start({ url: track.url, title: track.title, format: extensionOf(track.url), kind: 'audio' });
}

async function downloadCurrentVideo() {
  if (!currentVideo) {
    toast('Load a video first, then download it.', 'error');
    return;
  }
  if (currentVideo.kind === 'youtube' || isYouTubeUrl(currentVideo.url)) {
    toast('YouTube controls this stream and does not authorize a download here.', 'error');
    return;
  }
  if (currentVideo.localId) {
    const result = await exportLocalFile(currentVideo.localId, currentVideo.title);
    toast(result.success ? 'Export started through Chrome’s download manager.' : result.error, result.success ? 'ok' : 'error');
    return;
  }
  await playerDownloads.start({
    url: currentVideo.url,
    title: currentVideo.title,
    format: extensionOf(currentVideo.url),
    kind: 'video'
  });
}

if (ui.download) ui.download.addEventListener('click', () => void downloadMusicTrack());
if (ui.miniDownload) ui.miniDownload.addEventListener('click', () => void downloadMusicTrack());
if (ui.videoDownload) ui.videoDownload.addEventListener('click', () => void downloadCurrentVideo());
if (ui.videoRestart) {
  ui.videoRestart.addEventListener('click', async () => {
    if (!currentVideo) return;
    const key = videoPositionKey(currentVideo);
    if (key) await clearPosition('videos', key);
    if (videoMode === 'direct' && ui.videoEl) {
      try {
        ui.videoEl.currentTime = 0;
      } catch (error) {
        /* ignore */
      }
      await ui.videoEl.play().catch(() => {});
      setVideoStatus('Started again from the beginning.', 'ok');
    } else if (videoMode === 'youtube') {
      postYouTube('seekTo', [0, true]);
      setVideoStatus('Sent the video back to the beginning.', 'ok');
    }
    if (currentVideo) saveVideoState({ ...currentVideo, position: 0 });
  });
}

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
        await openDocumentPip({ video: false });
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
  void writePinStatus({ mode: PIN_MODE, pip: Boolean(document.pictureInPictureElement), playing: videoIsPlaying(), note: message });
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
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: (currentVideo && currentVideo.title) || 'FUTURE XY video',
      artist: 'FUTURE XY Media Player',
      album: PIN_MODE === 'audio' ? 'PIN audio' : 'PIN video'
    });
    const handlers = {
      play: () => ui.videoEl && ui.videoEl.play().catch(() => {}),
      pause: () => ui.videoEl && ui.videoEl.pause(),
      seekbackward: () => ui.videoEl && (ui.videoEl.currentTime = Math.max(0, ui.videoEl.currentTime - 10)),
      seekforward: () => ui.videoEl && (ui.videoEl.currentTime = ui.videoEl.currentTime + 10),
      seekto: (details) => {
        if (ui.videoEl && Number.isFinite(details.seekTime)) ui.videoEl.currentTime = details.seekTime;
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
      if (videoMode === 'direct' && ui.videoEl && ui.videoEl.readyState >= 1) return resolve(true);
      if (videoMode === 'youtube' && ui.videoFrame && ui.videoFrame.src) return resolve(true);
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
 * Video = Chrome Picture-in-Picture (entered here, with a gesture when Chrome asks
 * for one). Audio = no PiP, minimized window, the same media element keeps playing
 * so the position and the sound never restart.
 */
async function applyPinMode(mode) {
  const wanted = mode === 'audio' ? 'audio' : 'video';
  const winId = await currentWindowId();
  if (wanted === 'audio') {
    if (document.pictureInPictureElement) {
      try {
        await document.exitPictureInPicture();
      } catch (error) {
        /* already closed */
      }
    }
    try {
      if (winId) await chrome.windows.update(winId, { state: 'minimized' });
    } catch (error) {
      setPinStatus('Chrome could not minimize this window. Audio keeps playing here.', 'error');
      return false;
    }
    setPinStatus('PIN audio only: the video image is hidden and the sound continues. Use the popup to return to video.', 'ok');
    if (winId) void writePinState({ ...(await readPinState()), windowId: winId, mode: 'audio', startedAt: Date.now() });
    return true;
  }

  try {
    if (winId) await chrome.windows.update(winId, { state: 'normal', focused: true });
  } catch (error) {
    /* the window is already normal */
  }

  if (videoMode === 'youtube') {
    setPinStatus(
      'YouTube controls this embed and does not allow Picture-in-Picture from this window. The video keeps playing here; use the embed’s own PiP control if this Chrome build offers one.',
      'error'
    );
    if (winId) void writePinState({ ...(await readPinState()), windowId: winId, mode: 'video', startedAt: Date.now() });
    return false;
  }
  if (!ui.videoEl) {
    setPinStatus('There is no video element to pin. Load a direct video first.', 'error');
    return false;
  }
  if (document.pictureInPictureElement) {
    setPinStatus('PIN video is active in Chrome Picture-in-Picture.', 'ok');
    return true;
  }
  try {
    await ui.videoEl.requestPictureInPicture();
    setPinStatus('PIN video is active in Chrome Picture-in-Picture.', 'ok');
    if (winId) void writePinState({ ...(await readPinState()), windowId: winId, mode: 'video', startedAt: Date.now() });
    return true;
  } catch (error) {
    setPinStatus(
      `Chrome did not enter Picture-in-Picture yet (${error && error.name ? error.name : 'no activation'}). Press “Float above windows” in this window once; the video keeps playing at the same position.`,
      'error'
    );
    return false;
  }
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
  const exitOnStop = pinSettings.pinExitOnStop === true;

  const ready = await waitForPinMedia();
  if (!ready) {
    setPinStatus('The pinned window could not load the media. Check the link and try again.', 'error');
    return;
  }
  setupVideoSession();
  await applyPinMode(PIN_MODE);

  if (ui.pinVideo) ui.pinVideo.addEventListener('click', () => void applyPinMode('video'));
  if (ui.pinAudio) ui.pinAudio.addEventListener('click', () => void applyPinMode('audio'));
  if (ui.pinUnpin) ui.pinUnpin.addEventListener('click', () => window.close());
  if (ui.pinFloat) {
    ui.pinFloat.addEventListener('click', async () => {
      if (!ui.videoEl) return;
      try {
        await ui.videoEl.requestPictureInPicture();
        setPinStatus('PIN video is active in Chrome Picture-in-Picture.', 'ok');
      } catch (error) {
        setPinStatus('Chrome refused Picture-in-Picture for this video.', 'error');
      }
    });
  }

  if (ui.videoEl) {
    ui.videoEl.addEventListener('enterpictureinpicture', () => {
      setPinStatus('PIN video is active in Chrome Picture-in-Picture.', 'ok');
      if (ui.pinFloat) ui.pinFloat.classList.add('hidden');
    });
    ui.videoEl.addEventListener('leavepictureinpicture', () => {
      setPinStatus('Picture-in-Picture closed. The video keeps playing in this pinned window.');
      if (ui.pinFloat) ui.pinFloat.classList.remove('hidden');
    });
  }

  if (ui.videoEl && exitOnStop) {
    ui.videoEl.addEventListener('ended', () => {
      setPinStatus('Playback finished. Closing the PIN window.');
      setTimeout(() => window.close(), 600);
    });
  }

  window.addEventListener('pagehide', () => {
    try {
      if (currentVideo) {
        saveVideoState({ ...currentVideo, position: ui.videoEl ? ui.videoEl.currentTime : 0 });
      }
    } catch (error) {
      /* the state is already stored by the timer */
    }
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
    if (videoMode !== 'direct' || !ui.videoEl) {
      setVideoStatus(
        'YouTube keeps its own player. Press Picture-in-Picture inside the video to float it.',
        'error'
      );
      return;
    }
    try {
      await ui.videoEl.requestPictureInPicture();
    } catch (error) {
      setVideoStatus(
        'This pinned window keeps the video playing. Press PiP in this window to float it above other applications.',
        'error'
      );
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
  loadSettings().catch(() => {});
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
      position: START_AT
    }).catch(() => {});
  } else {
    restoreVideoState().catch(() => {});
  }
  if (IS_PIN) initPinMode().catch(() => {
    setPinStatus('The PIN window could not start.', 'error');
  });
  else if (FULLSCREEN_REQUEST) enterHandoffFullscreen();
  else if (PIP_REQUEST) maybeRequestPip();
}
