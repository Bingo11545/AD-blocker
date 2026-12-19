/**
 * Media player inside the extension popup.
 *
 * This module owns every player control in the popup:
 *   · music transport, volume, playlist and local uploads (audio runs in the
 *     offscreen engine, so it keeps playing when the popup closes),
 *   · an in-popup video surface for direct files and YouTube's official embed,
 *   · the three player sizes (Mini, Medium, Full), saved as a preference,
 *   · the six playback preferences,
 *   · Pin and Fullscreen, which hand the playing video to the extension's player
 *     window because a browser popup is destroyed when it loses focus.
 *
 * The popup never redirects the user to another page on its own.
 */
import { sendRequest } from '../utils/messaging.js';
import {
  createPlayerController,
  createPlaylistView,
  createSourceAdder,
  storeLocalFile
} from '../utils/player-client.js';
import { createVideoPlayer } from '../utils/video-client.js';
import { createDownloadPanel } from '../utils/download-panel.js';
import { normalizePlayerSettings, youtubeErrorText } from './media-model.js';
import {
  createDownloadCenter,
  exportLocalFile,
  extensionOf,
  isAudioFormat,
  isYouTubeUrl
} from '../utils/media-download.js';
import {
  readPinState,
  writePinState,
  clearPinState,
  pinWindowAlive,
  pinWindowUrl,
  readPinStatus,
  sendPinCommand
} from './pin-window.js';

const FXY = globalThis.FXY;
const MSG = FXY.MSG;
const PLAYER = FXY.PLAYER;
const $ = (id) => document.getElementById(id);

const SIZES = ['mini', 'medium', 'full'];
const SIZE_LABEL = { mini: 'Mini', medium: 'Medium', full: 'Full' };
const YOUTUBE_RULE_ID = 990001;

function runningInExtension() {
  return Boolean(globalThis.chrome && chrome.runtime && chrome.runtime.id);
}

/**
 * @param {{toast?:Function, applySection?:Function, currentView?:Function,
 *          onSizeChanged?:Function}} options
 */
export function initPopupPlayer(options = {}) {
  const toast = typeof options.toast === 'function' ? options.toast : () => {};
  const applySection = typeof options.applySection === 'function' ? options.applySection : () => {};
  const currentView = typeof options.currentView === 'function' ? options.currentView : () => 'player';

  const ui = {
    sizeStamp: $('popSizeStamp'),
    sizeSelect: $('setSize'),
    // music
    title: $('popTitle'),
    subtitle: $('popSub'),
    artwork: $('popArt'),
    seek: $('popSeek'),
    elapsed: $('popElapsed'),
    duration: $('popDuration'),
    play: $('popPlay'),
    prev: $('popPrev'),
    next: $('popNext'),
    mute: $('popMute'),
    shuffle: $('popShuffle'),
    repeat: $('popRepeat'),
    rate: $('popRate'),
    volume: $('popVolume'),
    volumeValue: $('popVolumeValue'),
    status: $('popStatus'),
    pill: $('popPill'),
    sourceUrl: $('popSourceUrl'),
    addUrl: $('popAddUrl'),
    chooseFile: $('popChooseFile'),
    fileInput: $('popFile'),
    addNote: $('popAddNote'),
    queue: $('popQueue'),
    queueCount: $('popQueueCount'),
    // video
    stage: $('popVideoStage'),
    video: $('popVideoEl'),
    frame: $('popVideoFrame'),
    empty: $('popVideoEmpty'),
    videoSeek: $('popVideoSeek'),
    videoElapsed: $('popVideoElapsed'),
    videoDuration: $('popVideoDuration'),
    videoPlay: $('popVideoPlay'),
    videoMute: $('popVideoMute'),
    videoRate: $('popVideoRate'),
    videoVolume: $('popVideoVolume'),
    videoStatus: $('popVideoStatus'),
    videoUrl: $('popVideoUrl'),
    videoOpen: $('popVideoOpen'),
    videoChooseFile: $('popVideoChooseFile'),
    videoFile: $('popVideoFile'),
    videoNote: $('popVideoNote'),
    videoList: $('popVideoList'),
    videoCount: $('popVideoCount'),
    youtubeFix: $('popYouTubeFix'),
    pip: $('popVideoPip'),
    full: $('popVideoFull'),
    close: $('popVideoClose'),
    // settings
    setBackground: $('setBackground'),
    setPin: $('setPin'),
    setConflict: $('setConflict'),
    setResume: $('setResume'),
    setRestore: $('setRestore'),
    settingsStatus: $('popSettingsStatus'),
    // downloads
    musicDownload: $('popDownload'),
    musicDownloadNote: $('popDownloadNote'),
    videoDownload: $('popVideoDownload'),
    videoRestart: $('popVideoRestart'),
    videoDownloadNote: $('popVideoDownloadNote'),
    videoDlPanel: $('popVideoDlPanel'),
    musicDlPanel: $('popMusicDlPanel'),
    dlList: $('dlList'),
    dlCount: $('dlCount'),
    dlStatus: $('dlStatus'),
    resumeRow: $('popResumeRow'),
    resumeLabel: $('popResumeLabel'),
    resumeBtn: $('popResume'),
    restartBtn: $('popRestart'),
    // PIN
    pinVideoBtn: $('popPinVideo'),
    pinAudioBtn: $('popPinAudio'),
    pinUnpin: $('popPinUnpin'),
    pinReturn: $('popPinReturn'),
    pinBadge: $('popPinBadge'),
    pinStatus: $('popPinStatus'),
    setPinDefault: $('setPinDefault'),
    setPinRemember: $('setPinRemember'),
    setPinAuto: $('setPinAuto'),
    setPinExit: $('setPinExit')
  };

  let settings = null;
  let size = 'medium';
  let music = null;
  let playlist = null;
  let video = null;
  let videoRestored = false;
  let handoffBusy = false;
  let downloads = null;
  let savedHint = null;
  let youtubeEvent = null;
  let autoPinnedFor = '';

  // ---------------------------------------------------------------- settings ----
  function paintSettings() {
    if (!settings) return;
    size = settings.playerSize;
    if (ui.sizeSelect) ui.sizeSelect.value = settings.playerSize;
    if (ui.sizeStamp) ui.sizeStamp.textContent = SIZE_LABEL[settings.playerSize] || 'Medium';
    const switches = [
      [ui.setBackground, settings.backgroundPlayback !== 'never'],
      [ui.setPinRemember, settings.pinRememberMode !== false],
      [ui.setPinAuto, settings.pinAuto === true],
      [ui.setPinExit, settings.pinExitOnStop === true],
      [ui.setConflict, settings.audioConflict === 'pause'],
      [ui.setResume, settings.resumeAfterClose !== false],
      [ui.setRestore, settings.startup !== 'empty']
    ];
    if (ui.setPinDefault) ui.setPinDefault.value = settings.pinDefaultMode;
    for (const [element, on] of switches) {
      if (!element) continue;
      element.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    for (const button of document.querySelectorAll('#view-player .size-btn')) {
      const active = button.dataset.size === settings.playerSize;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    applySizeClasses();
  }

  async function loadSettings({ quiet = false } = {}) {
    if (!runningInExtension()) return null;
    const response = await sendRequest(MSG.PLAYER_SETTINGS, {}, { timeout: 12_000 });
    if (!response.success) {
      if (!quiet && ui.settingsStatus) {
        ui.settingsStatus.textContent = response.error || 'The player settings could not be read.';
      }
      return null;
    }
    settings = normalizePlayerSettings(response.settings);
    paintSettings();
    return settings;
  }

  async function saveSettings(patch) {
    if (!runningInExtension()) return null;
    const response = await sendRequest(MSG.PLAYER_SETTINGS, { patch }, { timeout: 12_000 });
    if (!response.success) {
      toast(response.error || 'The player setting could not be saved.', 'error');
      if (ui.settingsStatus) ui.settingsStatus.textContent = response.error || '';
      return null;
    }
    settings = normalizePlayerSettings(response.settings);
    paintSettings();
    if (ui.settingsStatus) ui.settingsStatus.textContent = 'Saved.';
    return settings;
  }

  // ------------------------------------------------------------------- sizes ----
  function applySizeClasses() {
    document.body.classList.remove('player-mini', 'player-medium', 'player-full');
    if (currentView() === 'player') document.body.classList.add(`player-${size}`);
  }

  function setSize(next, { persist = true } = {}) {
    if (!SIZES.includes(next)) return;
    size = next;
    if (ui.sizeSelect) ui.sizeSelect.value = next;
    if (ui.sizeStamp) ui.sizeStamp.textContent = SIZE_LABEL[next];
    for (const button of document.querySelectorAll('#view-player .size-btn')) {
      const active = button.dataset.size === next;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    applySizeClasses();
    if (persist) saveSettings({ playerSize: next });
  }

  for (const button of document.querySelectorAll('#view-player .size-btn')) {
    button.addEventListener('click', () => setSize(button.dataset.size));
  }
  if (ui.sizeSelect) {
    ui.sizeSelect.addEventListener('change', () => setSize(ui.sizeSelect.value));
  }

  /** Called by the popup when the active feature changes. */
  function handleViewChange(view) {
    if (view === 'player') {
      applySizeClasses();
      if (!settings) loadSettings({ quiet: true });
    } else {
      document.body.classList.remove('player-mini', 'player-medium', 'player-full');
    }
  }

  // ------------------------------------------------------------------- music ----
  if (ui.queue) {
    music = createPlayerController(
      {
        title: ui.title,
        subtitle: ui.subtitle,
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
        status: ui.status
      },
      {
        onState: (state) => {
          if (!state) return;
          if (ui.pill) {
            ui.pill.textContent = state.playing ? 'Playing' : state.current ? 'Paused' : 'Idle';
            ui.pill.className = `pill ${state.playing ? 'ok' : state.current ? 'warn' : 'idle'}`;
          }
          if (ui.volumeValue) {
            const volume = state.muted ? 0 : state.volume;
            ui.volumeValue.textContent = `${Math.round((Number(volume) || 0) * 100)}%`;
          }
          if (playlist) playlist.render(state);
          // One media session at a time: music pauses any playing video.
          if (state.playing && video) {
            const snapshot = video.snapshot();
            if (snapshot.mode) video.pause();
          }
          paintResumeRow();
        },
        onSettings: () => {},
        onSavedPosition: (hint) => {
          savedHint = hint;
          paintResumeRow();
        },
        onToast: toast
      }
    );

    playlist = createPlaylistView(
      { list: ui.queue, count: ui.queueCount },
      music,
      { onToast: toast }
    );

    createSourceAdder(
      {
        url: ui.sourceUrl,
        addBtn: ui.addUrl,
        chooseBtn: ui.chooseFile,
        file: ui.fileInput,
        note: ui.addNote
      },
      {
        controller: music,
        accept: (track) => track.kind === 'audio',
        onRefused: (detected) => {
          if (ui.addNote) {
            ui.addNote.textContent =
              detected.kind === 'youtube'
                ? 'YouTube links play in the Video tab.'
                : 'That is a video source. It plays in the Video tab.';
          }
          applySection('player', 'video');
          if (ui.videoUrl && ui.sourceUrl) ui.videoUrl.value = ui.sourceUrl.value.trim();
        },
        onToast: toast
      }
    );

    music.refresh();
    setInterval(() => {
      if (currentView() === 'player' && document.visibilityState === 'visible') music.refresh();
    }, 5000);
  }

  // ------------------------------------------------------------------- video ----
  if (ui.stage) {
    video = createVideoPlayer(
      {
        stage: ui.stage,
        video: ui.video,
        frame: ui.frame,
        empty: ui.empty,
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
        // Music and video must never play at the same time.
        onBeforePlay: () => {
          if (music) {
            const state = music.state;
            if (state && state.playing) music.command('pause', {}, { quiet: true });
          }
        },
        onError: ({ message }) => {
          if (message) toast(message, 'error');
        },
        onKindMismatch: () => {
          applySection('player', 'music');
          if (ui.addNote) ui.addNote.textContent = 'That source is audio. Add it in the Music tab.';
        },
        onYouTube: (event) => {
          youtubeEvent = event;
          paintYouTubeRule();
          if (event && event.event === 'error' && event.message) toast(event.message, 'error');
          if (event && event.event === 'state' && event.state && event.state.playerState === 1) {
            maybeAutoPin();
          }
        },
        // Video positions obey the same "restore previous state" preference.
        resumeAllowed: () => !settings || settings.startup !== 'empty',
        onChange: () => {}
      }
    );

    if (ui.videoOpen && ui.videoUrl) {
      ui.videoOpen.addEventListener('click', async () => {
        const raw = ui.videoUrl.value.trim();
        if (!raw) {
          if (ui.videoStatus) ui.videoStatus.textContent = 'Paste a video link first.';
          return;
        }
        ui.videoOpen.disabled = true;
        await video.load(raw, { autoplay: true });
        ui.videoOpen.disabled = false;
        renderVideos();
      });
      ui.videoUrl.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          ui.videoOpen.click();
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
            toast('That file is audio. Add it in the Music tab.', 'error');
            return;
          }
          await video.loadTrack(track, { autoplay: true });
          renderVideos();
        } catch (error) {
          toast((error && error.message) || 'The video file could not be opened.', 'error');
        }
      });
    }

    if (ui.close) {
      ui.close.addEventListener('click', () => {
        video.clear();
        renderVideos();
      });
    }

    if (ui.pip) {
      // The popup dies when it loses focus, and PiP dies with its document. PiP from
      // the popup therefore hands the video to the PIN window first (real Chrome PiP).
      ui.pip.addEventListener('click', () => void startPin('video'));
    }

    if (ui.full) ui.full.addEventListener('click', () => openHostWindow('fullscreen'));
    if (ui.pinVideoBtn) ui.pinVideoBtn.addEventListener('click', () => void startPin('video'));
    if (ui.pinAudioBtn) ui.pinAudioBtn.addEventListener('click', () => void startPin('audio'));
    if (ui.pinUnpin) ui.pinUnpin.addEventListener('click', () => void stopPin({ openPlayer: false }));
    if (ui.pinReturn) ui.pinReturn.addEventListener('click', () => void stopPin({ openPlayer: true }));

    if (ui.videoRestart) {
      ui.videoRestart.addEventListener('click', async () => {
        await video.restart();
        renderVideos();
      });
    }
  }

  // --------------------------------------------------------------- downloads ----
  function updateResumeRow() {
    if (!ui.resumeRow) return;
    const state = music && music.state;
    const show = Boolean(savedHint && state && state.current && state.position < savedHint.position - 2);
    ui.resumeRow.classList.toggle('hidden', !show);
    if (show && ui.resumeLabel) ui.resumeLabel.textContent = `Resume at ${savedHint.label}`;
  }

  function paintResumeRow() {
    updateResumeRow();
  }

  if (ui.resumeBtn) {
    ui.resumeBtn.addEventListener('click', async () => {
      if (!music) return;
      await music.resumeTrack();
      paintResumeRow();
    });
  }
  if (ui.restartBtn) {
    ui.restartBtn.addEventListener('click', async () => {
      if (!music) return;
      savedHint = null;
      await music.restartTrack();
      paintResumeRow();
    });
  }

  function inlineDownloadNote(items, wantAudio) {
    const relevant = items.find((item) => {
      const format = item.format || extensionOf(item.url);
      return isAudioFormat(format) === wantAudio;
    });
    if (!relevant) return '';
    const name = String(relevant.filename || relevant.url || 'Media').split(/[\\/]/).pop();
    const bits = [name];
    if (relevant.state === 'in_progress') {
      bits.push(`${relevant.percent || 0}%`);
      const mbps = Number(relevant.speed) || 0;
      if (mbps > 0) bits.push(mbps > 1024 * 1024 ? `${(mbps / (1024 * 1024)).toFixed(1)} MB/s` : `${Math.round(mbps / 1024)} KB/s`);
    } else if (relevant.state === 'complete') {
      bits.push('finished');
    } else if (relevant.state === 'cancelled') {
      bits.push('cancelled');
    } else if (relevant.state === 'interrupted') {
      bits.push('failed');
    }
    return bits.join(' · ');
  }

  function paintInlineDownloads(items) {
    if (ui.musicDownloadNote) ui.musicDownloadNote.textContent = inlineDownloadNote(items, true);
    if (ui.videoDownloadNote) ui.videoDownloadNote.textContent = inlineDownloadNote(items, false);
  }

  if (ui.dlList) {
    downloads = createDownloadCenter({
      list: ui.dlList,
      count: ui.dlCount,
      status: ui.dlStatus,
      onToast: toast,
      onChange: paintInlineDownloads
    });
  }

  async function downloadMusic() {
    if (!music) return;
    const state = music.state;
    const track = state && state.current;
    if (!track) {
      toast('Play a track first, then download it.', 'error');
      return;
    }
    if (track.source === 'local') {
      const result = await exportLocalFile(track.localId, track.title);
      toast(
        result.success ? 'Export started through Chrome’s download manager.' : result.error,
        result.success ? 'ok' : 'error'
      );
      return;
    }
    if (isYouTubeUrl(track.url) || track.kind === 'youtube') {
      // YouTube audio still goes through the shared download service, which reads the
      // real formats from the local engine or states the real reason.
      const panel = ensureMusicDownloadPanel();
      if (panel) await panel.open({ url: track.url, title: track.title, thumbnail: track.artwork || '' });
      else toast('The download panel is not available in this window.', 'error');
      return;
    }
    if (!downloads) return;
    await downloads.start({
      url: track.url,
      title: track.title,
      format: extensionOf(track.url),
      kind: 'audio'
    });
    if (ui.musicDownloadNote) ui.musicDownloadNote.textContent = 'Starting the download…';
  }

  let videoDl = null;
  let musicDl = null;
  function ensureMusicDownloadPanel() {
    if (!ui.musicDlPanel) return null;
    ui.musicDlPanel.classList.remove('hidden');
    if (!musicDl) {
      musicDl = createDownloadPanel(ui.musicDlPanel, {
        onToast: toast,
        onStarted: () => {
          if (downloads) setTimeout(() => void downloads.refresh(), 600);
        }
      });
    }
    return musicDl;
  }
  function ensureVideoDownloadPanel() {
    if (!ui.videoDlPanel) return null;
    // The container starts hidden in popup.html; the panel root also starts hidden.
    ui.videoDlPanel.classList.remove('hidden');
    if (!videoDl) {
      videoDl = createDownloadPanel(ui.videoDlPanel, {
        onToast: toast,
        onStarted: () => {
          if (downloads) setTimeout(() => void downloads.refresh(), 600);
        }
      });
    }
    return videoDl;
  }

  /**
   * The player hands the original source URL to the shared download service. The
   * playback stream is never used as a download: YouTube goes to the engine workflow,
   * a direct file goes to chrome.downloads.
   */
  async function downloadVideo() {
    if (!video) return;
    const snapshot = video.snapshot();
    if (!snapshot.kind) {
      toast('Load a video first, then download it.', 'error');
      return;
    }
    if (snapshot.localId) {
      const result = await exportLocalFile(snapshot.localId, snapshot.title);
      toast(
        result.success ? 'Export started through Chrome’s download manager.' : result.error,
        result.success ? 'ok' : 'error'
      );
      return;
    }
    const panel = ensureVideoDownloadPanel();
    if (!panel) {
      toast('The download panel is not available in this window.', 'error');
      return;
    }
    if (ui.videoDownloadNote) ui.videoDownloadNote.textContent = 'Checking the download source…';
    const thumb = snapshot.videoId ? `https://i.ytimg.com/vi/${snapshot.videoId}/hqdefault.jpg` : '';
    await panel.open({ url: snapshot.url, title: snapshot.title, thumbnail: thumb });
    if (ui.videoDownloadNote) ui.videoDownloadNote.textContent = '';
  }

  if (ui.musicDownload) ui.musicDownload.addEventListener('click', () => void downloadMusic());
  if (ui.videoDownload) ui.videoDownload.addEventListener('click', () => void downloadVideo());

  /** Fullscreen is a separate mode from PIN; it needs a window too. */
  async function openHostWindow(mode) {
    if (!video || handoffBusy) return;
    const snapshot = video.snapshot();
    if (!snapshot.kind) {
      toast('Load a video first.', 'error');
      return;
    }
    handoffBusy = true;
    try {
      const params = new URLSearchParams({
        video: snapshot.kind === 'youtube' ? snapshot.url : snapshot.url || '',
        t: String(Math.round(snapshot.position || 0))
      });
      if (snapshot.kind === 'local') {
        params.set('video', '');
        params.set('localId', snapshot.localId || '');
      }
      if (mode === 'fullscreen') params.set('fullscreen', '1');
      const url = `${chrome.runtime.getURL('player/player.html')}?${params.toString()}`;
      try {
        await chrome.windows.create({
          url,
          type: 'popup',
          focused: true,
          width: 1024,
          height: 700,
          ...(mode === 'fullscreen' ? { state: 'fullscreen' } : {})
        });
      } catch (error) {
        await chrome.windows.create({ url, type: 'popup', focused: true, width: 1024, height: 700 });
        toast('Chrome refused a fullscreen window. Open fullscreen inside the new window.', 'error');
      }
      window.close();
    } catch (error) {
      toast((error && error.message) || 'The player window could not open.', 'error');
    } finally {
      handoffBusy = false;
    }
  }

  // --------------------------------------------------------------------- PIN ----
  /** The mode the plain PIN choice uses: the last one or the stored default. */
  function preferredPinMode() {
    if (!settings) return 'video';
    if (settings.pinRememberMode !== false && settings.pinLastMode) return settings.pinLastMode;
    return settings.pinDefaultMode === 'audio' ? 'audio' : 'video';
  }

  /** The live PIN window, or null when none exists. */
  async function activePin() {
    const state = await readPinState();
    if (!state) return null;
    return (await pinWindowAlive(state)) ? state : null;
  }

  async function paintPinState() {
    const pinned = await activePin();
    const status = await readPinStatus();
    if (ui.pinBadge) ui.pinBadge.textContent = pinned ? (pinned.mode === 'audio' ? 'PIN audio' : 'PIN video') : 'PIN off';
    if (ui.pinUnpin) ui.pinUnpin.classList.toggle('hidden', !pinned);
    if (ui.pinReturn) ui.pinReturn.classList.toggle('hidden', !pinned);
    if (!ui.pinStatus) return;
    if (!pinned) {
      ui.pinStatus.textContent =
        'PIN is off. PIN Video uses Chrome Picture-in-Picture. PIN Audio Only hides the image and keeps the sound.';
      return;
    }
    const mode = pinned.mode === 'audio' ? 'Audio only' : 'Video';
    const note = status && status.note ? ` ${status.note}` : '';
    ui.pinStatus.textContent = `PIN ${mode} is active.${note}`;
  }

  /**
   * PIN must run in a window: Chrome destroys the popup on focus loss, and PiP dies
   * with its document. The window opens at the exact position, volume and speed.
   */
  async function startPin(mode) {
    if (!video) return;
    const snapshot = video.snapshot();
    if (!snapshot.kind) {
      toast('Load a video first, then press PIN.', 'error');
      return;
    }
    const wanted = mode === 'audio' ? 'audio' : 'video';
    const existing = await activePin();
    if (existing) {
      await sendPinCommand(wanted);
      try {
        // PIN Audio Only never minimizes or hides the window: the image is hidden with
        // CSS inside the window and the sound continues from the same media.
        await chrome.windows.update(existing.windowId, { state: 'normal', focused: true });
      } catch (error) {
        /* the window can be mid-close */
      }
      toast(wanted === 'audio' ? 'PIN switched to audio only.' : 'PIN switched to video.', 'ok');
      await paintPinState();
      return;
    }

    const url = pinWindowUrl(wanted, snapshot, {
      position: snapshot.position,
      volume: (Number(ui.videoVolume && ui.videoVolume.value) || 100) / 100,
      rate: Number(ui.videoRate && ui.videoRate.value) || 1
    });
    let created = null;
    try {
      created = await chrome.windows.create({
        url,
        type: 'popup',
        width: wanted === 'video' ? 540 : 440,
        height: wanted === 'video' ? 400 : 320,
        focused: true
      });
    } catch (error) {
      try {
        created = await chrome.windows.create({ url, type: 'popup', focused: true, width: 540, height: 400 });
      } catch (inner) {
        toast('Chrome could not open the PIN window.', 'error');
        return;
      }
    }
    await writePinState({ windowId: created && created.id, mode: wanted, media: snapshot, startedAt: Date.now() });
    if (settings) await saveSettings({ pinLastMode: wanted });
    await paintPinState();
    if (wanted === 'audio') {
      toast('PIN audio only started. The sound continues with no video image.', 'ok');
      return;
    }
    toast('PIN video started in the floating window. Press “Float above windows” there if Chrome asks for a click.', 'ok');
    setTimeout(() => window.close(), 400);
  }

  async function stopPin({ openPlayer = false } = {}) {
    const pinned = await activePin();
    if (pinned) {
      await sendPinCommand('unpin');
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        await chrome.windows.remove(pinned.windowId);
      } catch (error) {
        /* already closed */
      }
    }
    await clearPinState();
    if (openPlayer) {
      try {
        await chrome.windows.create({
          url: chrome.runtime.getURL('player/player.html'),
          type: 'popup',
          width: 1024,
          height: 700,
          focused: true
        });
        window.close();
      } catch (error) {
        toast('Chrome could not open the player window.', 'error');
      }
      return;
    }
    if (video) {
      try {
        await video.restore();
      } catch (error) {
        /* no saved video */
      }
    }
    toast('PIN stopped. Press play to continue here.', 'ok');
    await paintPinState();
  }

  async function renderVideos() {
    if (!ui.videoList || !video) return;
    const items = await video.recentVideos();
    ui.videoList.textContent = '';
    if (ui.videoCount) ui.videoCount.textContent = `${items.length} saved`;
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'player-empty';
      li.textContent = 'No videos yet. Load one above and it appears here.';
      ui.videoList.append(li);
      return;
    }
    for (const item of items) {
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
      play.addEventListener('click', async () => {
        await video.loadTrack(item, { autoplay: true });
        renderVideos();
      });
      li.append(play);
      ui.videoList.append(li);
    }
  }

  async function restoreVideo() {
    if (videoRestored || !video) return;
    videoRestored = true;
    const restored = await video.restore();
    if (restored) renderVideos();
  }

  async function paintYouTubeRule() {
    if (!ui.youtubeFix || !runningInExtension()) return;
    try {
      const rules = await chrome.declarativeNetRequest.getDynamicRules();
      const rule = rules.find((item) => item.id === YOUTUBE_RULE_ID);
      const header =
        rule && rule.action && Array.isArray(rule.action.requestHeaders)
          ? rule.action.requestHeaders.find((item) => String(item.header || '').toLowerCase() === 'referer')
          : null;
      const referer = header && header.value ? header.value : '';
      const state = video ? video.getYouTubeState() : null;
      let playback = 'No YouTube video is loaded.';
      if (state && state.videoId) {
        if (state.errorCode) {
          playback = `YouTube reported error ${state.errorCode}: ${youtubeErrorText(state.errorCode)}`;
        } else if (state.ready) {
          playback =
            state.playerState === 1
              ? 'The embed reports playing.'
              : state.playerState === 2
                ? 'The embed reports paused.'
                : 'The embed is ready.';
        } else if (state.timedOut) {
          playback = 'The embed did not report readiness.';
        } else {
          playback = 'Waiting for the embed to report its real state.';
        }
      }
      ui.youtubeFix.textContent = rule
        ? `YouTube embed Referer rule: installed (${referer || 'HTTPS app identity'}). ${playback}`
        : 'YouTube embed Referer rule: not installed. Reload the extension to install it.';
      ui.youtubeFix.classList.toggle('ok', Boolean(rule) && Boolean(state && state.ready && !state.errorCode));
      ui.youtubeFix.classList.toggle('error', Boolean(state && (state.errorCode || state.timedOut)));
    } catch (error) {
      ui.youtubeFix.textContent =
        'FUTURE XY cannot read the YouTube Referer rule in this browser. Reload it, then try again.';
    }
  }

  function maybeAutoPin() {
    if (!settings || settings.pinAuto !== true || !video) return;
    const snapshot = video.snapshot();
    if (!snapshot.kind) return;
    const key = `${snapshot.kind}:${snapshot.localId || snapshot.videoId || snapshot.url}`;
    if (autoPinnedFor === key) return;
    autoPinnedFor = key;
    void startPin(preferredPinMode());
  }

  /** Called by the popup for the player sub-section. */
  function onSection(section) {
    if (section === 'settings') loadSettings({ quiet: true });
    if (section === 'video') {
      restoreVideo();
      renderVideos();
      paintYouTubeRule();
      void paintPinState();
    }
    if (section === 'downloads' && downloads) downloads.refresh();
    if (section === 'music') void music?.resumeHint().then((hint) => {
      savedHint = hint;
      paintResumeRow();
    });
  }

  // ----------------------------------------------------------------- settings ----
  const toggleBindings = [
    [ui.setBackground, () => (settings && settings.backgroundPlayback !== 'never' ? 'never' : 'always')],
    [ui.setPinRemember, () => settings && settings.pinRememberMode !== false ? false : true],
    [ui.setPinAuto, () => settings && settings.pinAuto === true ? false : true],
    [ui.setPinExit, () => settings && settings.pinExitOnStop === true ? false : true],
    [ui.setConflict, () => (settings && settings.audioConflict === 'pause' ? 'keep' : 'pause')],
    [ui.setResume, () => (settings && settings.resumeAfterClose !== false ? false : true)],
    [ui.setRestore, () => (settings && settings.startup !== 'empty' ? 'empty' : 'remember')]
  ];
  const patchKeys = [
    'backgroundPlayback',
    'pinRememberMode',
    'pinAuto',
    'pinExitOnStop',
    'audioConflict',
    'resumeAfterClose',
    'startup'
  ];
  toggleBindings.forEach(([element, next], index) => {
    if (!element) return;
    element.addEventListener('click', () => {
      if (!settings) {
        loadSettings().then(() => {
          if (settings) saveSettings({ [patchKeys[index]]: next() });
        });
        return;
      }
      const value = next();
      // Keep the dependent field consistent, so the two settings never disagree.
      if (patchKeys[index] === 'audioConflict' && value === 'pause' && settings.backgroundPlayback === 'never') {
        saveSettings({ audioConflict: value, backgroundPlayback: 'always' });
        return;
      }
      saveSettings({ [patchKeys[index]]: value });
    });
  });
  if (ui.setPinDefault) {
    ui.setPinDefault.addEventListener('change', () => {
      saveSettings({ pinDefaultMode: ui.setPinDefault.value === 'audio' ? 'audio' : 'video' });
    });
  }

  applySizeClasses();
  loadSettings({ quiet: true });
  void paintPinState();
  // Autoplay preference: PIN once per media when the user turned it on.
  if (ui.video) {
    ui.video.addEventListener('playing', () => maybeAutoPin());
  }

  return {
    refresh: () => {
      loadSettings({ quiet: true });
      if (music) music.refresh();
    },
    handleViewChange,
    onSection,
    downloads: () => downloads,
    renderVideos,
    restoreVideo,
    setSize,
    get settings() {
      return settings;
    },
    get video() {
      return video;
    }
  };
}
