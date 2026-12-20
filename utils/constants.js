/**
 * FUTURE XY AdBlocker - shared constants.
 *
 * This file is loaded both as a plain content script and imported (for its side
 * effects) by the module service worker and extension pages. It therefore exposes
 * everything on `globalThis.FXY` instead of using ESM exports.
 */
(function initConstants(global) {
  'use strict';

  if (global.FXY) return;

  /** Message types. Every privileged message is validated in the service worker. */
  const MSG = {
    GET_STATE: 'fxy:get-state',
    GET_CONTENT_CONFIG: 'fxy:get-content-config',
    SET_SETTINGS: 'fxy:set-settings',
    SITE_ACTION: 'fxy:site-action',
    SAVE_CUSTOM_RULES: 'fxy:save-custom-rules',
    CLEAR_STATS: 'fxy:clear-stats',
    CLEAR_DOMAIN: 'fxy:clear-domain',
    UPDATE_LISTS: 'fxy:update-lists',
    DELETE_COSMETIC: 'fxy:delete-cosmetic',
    START_PICKER: 'fxy:start-picker',
    PICKER_RESULT: 'fxy:picker-result',
    POPUP_BLOCKED: 'fxy:popup-blocked',
    COSMETIC_STATS: 'fxy:cosmetic-stats',
    APPLY_COSMETIC: 'fxy:apply-cosmetic',
    STATE_CHANGED: 'fxy:state-changed',
    VIDEO_SCAN: 'fxy:video-scan',
    YT_SCAN: 'fxy:yt-scan',
    YT_DOWNLOAD: 'fxy:yt-download',
    YT_JOB: 'fxy:yt-job',
    MEDIA_PING: 'fxy:media-ping',
    MEDIA_PROBE: 'fxy:media-probe',
    DOWNLOAD_START: 'fxy:download-start',
    DOWNLOAD_STATUS: 'fxy:download-status',
    DOWNLOAD_CANCEL: 'fxy:download-cancel',
    DOWNLOAD_HISTORY: 'fxy:download-history',
    DOWNLOAD_CLEAR: 'fxy:download-clear',
    DOWNLOAD_OPEN: 'fxy:download-open',
    DOWNLOAD_SHOW: 'fxy:download-show',
    ENGINE_STATUS: 'fxy:engine-status',
    ENGINE_PROBE: 'fxy:engine-probe',
    ENGINE_DOWNLOAD: 'fxy:engine-download',
    ENGINE_JOB: 'fxy:engine-job',
    ENGINE_RECORD: 'fxy:engine-record',
    ENGINE_CANCEL: 'fxy:engine-cancel',
    ENGINE_CHOOSE_DIR: 'fxy:engine-choose-dir',
    ENGINE_JOBS: 'fxy:engine-jobs',
    ENGINE_RETRY: 'fxy:engine-retry',
    ENGINE_OPEN_FILE: 'fxy:engine-open-file',
    ENGINE_OPEN_FOLDER: 'fxy:engine-open-folder',
    RECORDER_STATUS: 'fxy:recorder-status',
    RECORDER_START: 'fxy:recorder-start',
    RECORDER_PAUSE: 'fxy:recorder-pause',
    RECORDER_RESUME: 'fxy:recorder-resume',
    RECORDER_STOP: 'fxy:recorder-stop',
    RECORDER_STATE: 'fxy:recorder-state',
    RECORDER_BLOB: 'fxy:recorder-blob',
    RECORDER_LIST: 'fxy:recorder-list',
    RECORDER_OPEN_FILE: 'fxy:recorder-open-file',
    RECORDER_SHOW_FOLDER: 'fxy:recorder-show-folder',
    SCREENSHOT_STATUS: 'fxy:screenshot-status',
    SCREENSHOT_START: 'fxy:screenshot-start',
    SCREENSHOT_CANCEL: 'fxy:screenshot-cancel',
    SCREENSHOT_DOWNLOAD: 'fxy:screenshot-download',
    SCREENSHOT_STITCH: 'fxy:screenshot-stitch',
    SCREENSHOT_RELEASE: 'fxy:screenshot-release',
    PLAYER_STATUS: 'fxy:player-status',
    PLAYER_CMD: 'fxy:player-cmd',
    PLAYER_SETTINGS: 'fxy:player-settings',
    PLAYER_STATE: 'fxy:player-state',
    PLAYER_MEDIA_ACTIVITY: 'fxy:player-media-activity',
    PLAYER_HISTORY_CLEAR: 'fxy:player-history-clear',
    SAVE_PAGE: 'fxy:save-page',
    SAVE_LINK: 'fxy:save-link',
    UPDATE_LINK: 'fxy:update-link',
    LINKS_LIST: 'fxy:links-list',
    LINKS_CHANGED: 'fxy:links-changed'
  };

  /** Static ruleset ids declared in manifest.json. */
  const RULESET_IDS = {
    ads: 'ads',
    trackers: 'trackers',
    thirdparty: 'thirdparty',
    redirects: 'redirects',
    privacy: 'privacy'
  };

  /**
   * Rule id bases. The category of a matched rule is derived from its id, which
   * keeps runtime statistics free of a huge id -> category lookup table.
   *
   *   1xxxxx ads | 2xxxxx trackers | 3xxxxx trackers | 4xxxxx redirects
   *   5xxxxx trackers | 6xxxxx allow rules (not counted) | 7xxxxx custom | 8xxxxx remote lists
   */
  const ID_BASE = {
    ads: 100000,
    trackers: 200000,
    thirdparty: 300000,
    redirects: 400000,
    privacy: 500000,
    allowlist: 600000,
    tempAllow: 610000,
    customAllow: 620000,
    listAllow: 630000,
    custom: 700000,
    lists: 800000
  };

  const STAT_KEYS = ['ads', 'trackers', 'popups', 'redirects', 'cosmetic'];

  /** Statistic bucket for a matched rule id (null means "do not count"). */
  function categoryForRuleId(ruleId) {
    const id = Number(ruleId);
    if (!Number.isFinite(id) || id < 100000) return null;
    const bucket = Math.floor(id / 100000);
    if (bucket === 1) return 'ads';
    if (bucket === 2) return 'trackers';
    if (bucket === 3) return 'trackers';
    if (bucket === 4) return 'redirects';
    if (bucket === 5) return 'trackers';
    if (bucket === 6) return null;
    return 'ads';
  }

  const FILTER_LISTS = [
    {
      id: 'ads',
      name: 'FUTURE XY Ads',
      description: 'Bundled advertising, video-ad and sponsored-content network rules.',
      builtin: true,
      rules: 228
    },
    {
      id: 'trackers',
      name: 'FUTURE XY Trackers',
      description: 'Bundled analytics, advertising tracker and tracking pixel rules.',
      builtin: true,
      rules: 82
    },
    {
      id: 'thirdparty',
      name: 'Third-Party Isolation',
      description: 'Blocks third-party requests to known ad and tracking hosts.',
      builtin: true,
      rules: 36
    },
    {
      id: 'redirects',
      name: 'Redirect & Pop-under',
      description: 'Blocks navigations to known pop-under and forced-redirect networks.',
      builtin: true,
      rules: 33
    },
    {
      id: 'privacy',
      name: 'Fingerprinting & Telemetry (Strict)',
      description: 'Fingerprinting, session-replay and visitor-intelligence scripts.',
      builtin: true,
      rules: 19
    }
  ];

  const REMOTE_LISTS = [
    {
      id: 'easylist',
      name: 'EasyList',
      url: 'https://easylist.to/easylist/easylist.txt',
      // Primary first, then independent mirrors: easylist.to is periodically
      // unreachable from some networks, which used to fail the whole update.
      mirrors: [
        'https://easylist-downloads.adblockplus.org/easylist.txt',
        'https://secure.fanboy.co.nz/easylist.txt'
      ],
      description: 'Community maintained advertisement filter list.',
      enabled: true
    },
    {
      id: 'easyprivacy',
      name: 'EasyPrivacy',
      url: 'https://easylist.to/easylist/easyprivacy.txt',
      mirrors: [
        'https://easylist-downloads.adblockplus.org/easyprivacy.txt',
        'https://secure.fanboy.co.nz/easyprivacy.txt'
      ],
      description: 'Community maintained tracking and analytics filter list.',
      enabled: true
    },
    {
      id: 'pgl',
      name: "Peter Lowe's list",
      url:
        'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext',
      mirrors: ['https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext&pf=0'],
      description: 'Ad and tracking server hostnames.',
      enabled: false
    }
  ];

  const DEFAULT_SETTINGS = {
    enabled: true,
    protectionMode: 'balanced',
    adsBlocking: true,
    trackerBlocking: true,
    thirdPartyBlocking: true,
    redirectProtection: true,
    popupBlocking: true,
    cosmeticFiltering: true,
    autoUpdateLists: true,
    allowlist: [],
    tempDisabled: {},
    enabledLists: {
      ads: true,
      trackers: true,
      thirdparty: true,
      redirects: true,
      privacy: false
    },
    filterLists: REMOTE_LISTS.map((list) => ({
      id: list.id,
      name: list.name,
      url: list.url,
      // Fallback hosts travel with the setting so a blocked primary never fails
      // the whole update.
      mirrors: Array.isArray(list.mirrors) ? [...list.mirrors] : [],
      enabled: list.enabled
    })),
    customRules: '',
    listRuleLimit: 6000,
    statsDays: 90,
    lastListUpdate: 0
  };

  /** Protection mode presets. Applying a mode only changes blocking switches. */
  const PROTECTION_MODES = {
    basic: {
      label: 'Basic',
      summary: 'Advertisements only. Fewer rules, maximum site compatibility.',
      settings: {
        adsBlocking: true,
        trackerBlocking: false,
        thirdPartyBlocking: false,
        redirectProtection: true,
        popupBlocking: true,
        cosmeticFiltering: true,
        enabledLists: {
          ads: true,
          trackers: false,
          thirdparty: false,
          redirects: true,
          privacy: false
        }
      }
    },
    balanced: {
      label: 'Balanced',
      summary: 'Ads, trackers and pop-ups blocked plus cosmetic cleanup.',
      settings: {
        adsBlocking: true,
        trackerBlocking: true,
        thirdPartyBlocking: true,
        redirectProtection: true,
        popupBlocking: true,
        cosmeticFiltering: true,
        enabledLists: {
          ads: true,
          trackers: true,
          thirdparty: true,
          redirects: true,
          privacy: false
        }
      }
    },
    strict: {
      label: 'Strict',
      summary:
        'Everything in Balanced plus fingerprinting and telemetry rules and aggressive element hiding.',
      settings: {
        adsBlocking: true,
        trackerBlocking: true,
        thirdPartyBlocking: true,
        redirectProtection: true,
        popupBlocking: true,
        cosmeticFiltering: true,
        enabledLists: {
          ads: true,
          trackers: true,
          thirdparty: true,
          redirects: true,
          privacy: true
        }
      }
    }
  };

  /**
   * Screen Recorder state model. The offscreen document owns a live recording and
   * reports these states; the worker persists them so the popup can reconnect.
   */
  const RECORDER = {
    STATE_KEY: 'recorderState',
    FILE_PREFIX: 'future-xy-recording-',
    DOWNLOAD_DIR: 'FUTURE XY Downloads',
    STATUSES: ['idle', 'recording', 'paused', 'stopping', 'processing', 'saved', 'failed'],
    ACTIVE: ['recording', 'paused', 'stopping', 'processing'],
    MODES: ['browser', 'window', 'screen'],
    QUALITIES: ['1080', '720', '480', 'native'],
    DEFAULT_OPTIONS: { mode: 'browser', quality: '720', fps: 30, mic: false, systemAudio: true }
  };

  /**
   * Screenshot engine. The capture runs in the service worker (one tab at a time),
   * stitched in the shared offscreen document and saved with chrome.downloads.
   */
  const SCREENSHOT = {
    STATE_KEY: 'screenshotState',
    DOWNLOAD_DIR: 'FUTURE XY Downloads/Screenshots',
    MODES: ['full', 'visible', 'area', 'element'],
    FORMATS: ['png', 'jpg', 'pdf'],
    // One viewport per step; 60 steps covers roughly 50 000 CSS pixels at 1080p.
    MAX_STEPS: 60,
    MAX_DIM: 16384,
    MAX_AREA: 60_000_000,
    CAPTURE_GAP: 600
  };

  /**
   * Media player. Audio playback runs in the shared offscreen document, the
   * service worker coordinates it, and every player surface (popup, player page,
   * mini player) reads the same stored state.
   */
  const PLAYER = {
    SETTINGS_KEY: 'playerSettings',
    STATE_KEY: 'playerState',
    HISTORY_KEY: 'playerHistory',
    DB_NAME: 'fxy-media',
    DB_STORE: 'files',
    MAX_HISTORY: 30,
    MAX_QUEUE: 200,
    RATES: [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2],
    REPEAT: ['off', 'one', 'all'],
    BACKGROUND_MODES: ['always', 'active', 'conflict', 'never'],
    MINIMIZE: ['continue', 'pause', 'stop'],
    STARTUP: ['remember', 'empty', 'playlist'],
    VISIBILITY: ['normal', 'alwaysOnTop'],
    AUDIO_CONFLICT: ['keep', 'pause'],
    KINDS: ['audio', 'video', 'youtube'],
    // PIN has exactly two real modes: a floating video, or audio with no video image.
    PIN_MODES: ['video', 'audio']
  };

  /** Navigation memory: the last feature and sub-section the user opened. */
  const NAV = {
    FEATURE_KEY: 'lastOpenedFeature',
    SECTION_KEY: 'lastFeatureSections'
  };

  const LIMITS = {
    allowlist: 500,
    customRules: 5000,
    customCosmetic: 3000,
    domains: 500,
    dailyDays: 400
  };

  /** Official page for the separate FUTURE XY Windows installer. */
  const ENGINE_INSTALLER_URL = 'https://github.com/Bingo11545/AD-blocker/releases/latest';

  global.FXY = {
    MSG,
    ENGINE_INSTALLER_URL,
    RULESET_IDS,
    ID_BASE,
    STAT_KEYS,
    FILTER_LISTS,
    REMOTE_LISTS,
    DEFAULT_SETTINGS,
    PROTECTION_MODES,
    RECORDER,
    SCREENSHOT,
    PLAYER,
    NAV,
    LIMITS,
    categoryForRuleId
  };
})(globalThis);
