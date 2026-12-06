/**
 * FUTURE XY AdBlocker - content script (isolated world).
 *
 * Runs in every frame at document_start. Its job is narrow and cheap:
 *   - keep the MAIN-world pop-up guard switched according to the stored settings,
 *     and report blocked pop-ups
 *   - apply cosmetic filtering in this frame
 *   - receive the "block this element" selection
 *
 * It never reads page content or reports browsing history: only aggregate counters
 * for the current site are sent to the service worker.
 */
(function initContent(global) {
  'use strict';

  if (global.__FXY_CONTENT_ACTIVE__) return;
  const constants = global.FXY;
  if (!constants) return;
  global.__FXY_CONTENT_ACTIVE__ = true;

  const MSG = constants.MSG;
  const topFrame = global.top === global;

  const state = {
    configured: false,
    protect: false,
    popupBlocking: false,
    cosmetic: false,
    strict: false,
    custom: [],
    remote: []
  };

  function report(type, payload) {
    try {
      chrome.runtime.sendMessage({ type, payload }, () => {
        void chrome.runtime.lastError;
      });
    } catch (error) {
      /* extension was updated or reloaded */
    }
  }

  // ---------------------------------------------------------- guard switchboard ----

  function applyGuardFlag() {
    // Until the configuration has been read the MAIN-world guard keeps its safe
    // default (active). Never write "off" before we actually know the settings.
    if (!state.configured) return;
    try {
      const root = document.documentElement;
      if (!root) return;
      root.setAttribute(
        'data-fxy-popup-guard',
        state.protect && state.popupBlocking ? 'on' : 'off'
      );
    } catch (error) {
      /* ignore */
    }
  }

  // The MAIN-world guard posts here when it denies a pop-up. Messages can be
  // spoofed by the page, so the payload is treated as an untrusted hint: the service
  // worker caps and attributes the count from the sender's tab.
  global.addEventListener('message', (event) => {
    if (event.source !== global) return;
    const data = event.data;
    if (!data || data.source !== 'fxy-popup-guard' || data.kind !== 'popup') return;
    report(MSG.POPUP_BLOCKED, { url: typeof data.url === 'string' ? data.url.slice(0, 300) : '' });
  });

  // ------------------------------------------------------------------ config ----

  let loadTimer = null;
  let attempts = 0;

  function applyConfig(config) {
    if (!config) return;
    state.configured = true;
    state.protect = Boolean(config.protect);
    state.popupBlocking = Boolean(config.popupBlocking);
    state.cosmetic = Boolean(config.cosmetic);
    state.strict = Boolean(config.strict);
    state.custom = Array.isArray(config.custom) ? config.custom : [];
    state.remote = Array.isArray(config.remote) ? config.remote : [];

    applyGuardFlag();

    if (topFrame && global.FXYCosmetic) {
      global.FXYCosmetic.apply({
        enabled: state.cosmetic,
        host: config.host || location.hostname,
        strict: state.strict,
        custom: state.custom,
        remote: state.remote
      });
    }
  }

  async function loadConfig() {
    attempts += 1;
    try {
      const response = await chrome.runtime.sendMessage({ type: MSG.GET_CONTENT_CONFIG });
      if (response && response.ok) {
        applyConfig(response.data);
        attempts = 0;
      } else if (attempts < 3) {
        setTimeout(loadConfig, 900);
      }
    } catch (error) {
      // The service worker may still be starting up.
      if (attempts < 3) setTimeout(loadConfig, 900);
    }
  }

  function scheduleLoad() {
    if (loadTimer) clearTimeout(loadTimer);
    loadTimer = setTimeout(() => {
      loadTimer = null;
      attempts = 0;
      loadConfig();
    }, 350);
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.settings || changes.customCosmetic || changes.remoteRules) scheduleLoad();
    });
  } catch (error) {
    /* storage unavailable */
  }

  try {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || message.type !== MSG.APPLY_COSMETIC) return false;
      const selector = message.payload && message.payload.selector;
      if (typeof selector === 'string' && selector) {
        if (!state.custom.includes(selector)) state.custom.push(selector);
        if (topFrame && global.FXYCosmetic) global.FXYCosmetic.addSelector(selector);
      }
      sendResponse({ ok: true });
      return false;
    });
  } catch (error) {
    /* ignore */
  }

  loadConfig();
})(globalThis);
