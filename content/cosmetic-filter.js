/**
 * Cosmetic filtering for FUTURE XY AdBlocker.
 *
 * Loaded as a plain content script (no imports). Exposes `globalThis.FXYCosmetic`.
 *
 * Cost model: one injected stylesheet hides everything, so a page with a thousand
 * ad containers costs the same as one with a single container. Counting what was
 * hidden is done with a bounded initial query and a MutationObserver that tests
 * inserted elements against a single combined selector - no timers, no full DOM
 * scans, no polling.
 */
(function initCosmetic(global) {
  'use strict';

  if (global.FXYCosmetic) return;

  // Conservative generic selectors: advertising slots and sponsored labels that
  // are unambiguous. Nothing here targets plain `.ad` or generic `[class*="ad"]`.
  const GENERIC = [
    'ins.adsbygoogle',
    '.adsbygoogle',
    '[id^="google_ads_"]',
    '[id^="div-gpt-ad"]',
    '[data-ad-slot]',
    '[data-ad-client]',
    '[aria-label="Advertisement"]',
    '[aria-label="Advertisements"]',
    '.ad-banner',
    '.ad-container',
    '.ad-slot',
    '.ad-unit',
    '.ad-wrapper',
    '.ad-placeholder',
    '.ad-overlay',
    '.ad-popup',
    '.ad-label',
    '.advertisement',
    '.advertising',
    '.sponsored-content',
    '.sponsored-post',
    '.sponsored-label',
    '.sponsored-badge',
    '.promoted-content',
    '.sticky-ad',
    '.floating-ad',
    '.interstitial-ad',
    '.video-ad-overlay',
    '.native-ad',
    '#taboola-below-article-thumbnails',
    '#taboola-below-article-thumbnails-desktop',
    '.taboola-block',
    '[id^="taboola-"]',
    '[class^="OUTBRAIN"]',
    '[id^="outbrain_widget"]',
    'iframe[src*="doubleclick.net"]',
    'iframe[src*="googlesyndication.com"]',
    'iframe[src*="adsystem.com"]',
    'iframe[src*="adnxs.com"]',
    'iframe[src*="criteo.com"]',
    'iframe[id^="google_ads_iframe"]'
  ];

  // Aggressive extras, only used in Strict mode. These can hide legitimate
  // promotional blocks on some sites, which is why they are opt-in.
  const STRICT = [
    '[id^="ad_"]',
    '[id^="ads_"]',
    '[id$="-ad-slot"]',
    '[id*="banner-ad"]',
    '[class^="ad-"]',
    '[class$="-ad"]',
    '[class*="-advert"]',
    '#ads',
    '.ads',
    '.ad-holder',
    '.ad-block',
    '.promo-overlay',
    '.promotion-banner',
    '.newsletter-modal',
    '.exit-intent-popup',
    '.cookie-ad'
  ];

  // Per-site packs for large sites whose ad containers use custom elements.
  const HOST_PACKS = [
    {
      domains: ['youtube.com'],
      selectors: [
        'ytd-promoted-sparkles-web-renderer',
        'ytd-promoted-video-renderer',
        'ytd-display-ad-renderer',
        'ytd-in-feed-ad-layout-renderer',
        'ytd-ad-slot-renderer',
        'ytd-banner-promo-renderer',
        'ytd-statement-banner-renderer',
        'ytd-companion-slot-renderer',
        'ytd-action-companion-ad-renderer',
        'ytd-video-masthead-ad-v3-renderer',
        '#player-ads',
        '#masthead-ad',
        '.ytp-ad-overlay-slot',
        '.ytp-ad-overlay-container',
        '.ytp-ad-text-overlay',
        'ytmusic-statement-banner-renderer'
      ]
    },
    {
      domains: ['twitter.com', 'x.com'],
      selectors: [
        '[data-testid="placementTracking"]',
        'div[data-testid="cellInnerDiv"]:has([data-testid="placementTracking"])'
      ]
    },
    {
      domains: ['reddit.com'],
      selectors: ['shreddit-ad-post', '[data-testid="promoted-post"]', '.promotedlink']
    },
    {
      domains: ['facebook.com'],
      selectors: ['[data-pagelet="RightColumn"] a[href*="l.facebook.com/l.php"]']
    },
    {
      domains: ['linkedin.com'],
      selectors: ['.ad-banner-container', '.feed-shared-update-v2[data-ad-banner]']
    },
    {
      domains: ['twitch.tv'],
      selectors: ['.stream-display-ad__container', '.player-ad-overlay']
    },
    {
      domains: ['spotify.com'],
      selectors: ['[data-testid="ad-banner"]', '[data-testid="leaderboard-ad"]']
    }
  ];

  const state = {
    style: null,
    combined: '',
    countingSelector: '',
    observer: null,
    pending: 0,
    reportTimer: null,
    active: false
  };

  function hostMatches(host, domain) {
    return host === domain || host.endsWith(`.${domain}`);
  }

  function hostPackSelectors(host) {
    const output = [];
    for (const pack of HOST_PACKS) {
      if (pack.domains.some((domain) => hostMatches(host, domain))) {
        output.push(...pack.selectors);
      }
    }
    return output;
  }

  function styleElement() {
    if (state.style && state.style.isConnected) return state.style;
    const style = document.createElement('style');
    style.id = 'fxy-cosmetic-style';
    style.setAttribute('type', 'text/css');
    (document.head || document.documentElement).appendChild(style);
    state.style = style;
    return style;
  }

  function removeStyle() {
    if (state.style && state.style.isConnected) state.style.remove();
    state.style = null;
    state.combined = '';
    state.countingSelector = '';
  }

  function buildSelectorList(selectors) {
    const seen = new Set();
    const output = [];
    for (const selector of selectors) {
      if (typeof selector !== 'string') continue;
      const value = selector.trim();
      if (!value || value.length > 512 || value.includes('{') || value.includes('}')) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      output.push(value);
      if (output.length >= 900) break;
    }
    return output;
  }

  function writeStyle(selectors) {
    if (!selectors.length) {
      removeStyle();
      return;
    }
    const style = styleElement();
    const css = `${selectors.join(',\n')}{display:none !important;}`;
    if (style.textContent !== css) style.textContent = css;
    state.combined = selectors.join(',');
  }

  function report(count, force) {
    if (!count) return;
    state.pending += count;
    if (force) {
      flushReport();
      return;
    }
    if (state.reportTimer) return;
    state.reportTimer = setTimeout(() => {
      state.reportTimer = null;
      flushReport();
    }, 2000);
  }

  function flushReport() {
    if (state.reportTimer) {
      clearTimeout(state.reportTimer);
      state.reportTimer = null;
    }
    const count = state.pending;
    state.pending = 0;
    if (!count) return;
    try {
      chrome.runtime.sendMessage(
        { type: global.FXY.MSG.COSMETIC_STATS, payload: { count } },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch (error) {
      /* extension context invalidated */
    }
  }

  function countMatches(selector, cap) {
    if (!selector || !document.documentElement) return 0;
    try {
      const list = document.querySelectorAll(selector);
      return Math.min(list.length, cap);
    } catch (error) {
      return 0;
    }
  }

  function observerCallback(mutations) {
    if (!state.active || !state.countingSelector) return;
    let found = 0;
    let inspected = 0;
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (inspected > 150) break;
        if (node.nodeType !== 1) continue;
        inspected += 1;
        try {
          if (node.matches(state.countingSelector)) found += 1;
          found += Math.min(5, node.querySelectorAll(state.countingSelector).length);
        } catch (error) {
          /* invalid selector state, ignore */
        }
      }
    }
    if (found) report(found, false);
  }

  function startObserver() {
    if (state.observer || !document.documentElement) return;
    state.observer = new MutationObserver(observerCallback);
    state.observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function stopObserver() {
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    if (state.reportTimer) {
      clearTimeout(state.reportTimer);
      state.reportTimer = null;
    }
  }

  function initialCount() {
    if (!state.countingSelector) return;
    const hidden = countMatches(state.countingSelector, 200);
    if (hidden) report(hidden, true);
  }

  const api = {
    apply(config) {
      const topFrame = global.top === global;
      state.active = Boolean(config && config.enabled);
      if (!state.active) {
        stopObserver();
        removeStyle();
        return;
      }
      const host = (config.host || location.hostname || '').toLowerCase();
      const list = [
        ...GENERIC,
        ...(config.strict ? STRICT : []),
        ...hostPackSelectors(host),
        ...(Array.isArray(config.custom) ? config.custom : []),
        ...(Array.isArray(config.remote) ? config.remote : [])
      ];
      const selectors = buildSelectorList(list);
      writeStyle(selectors);
      if (!topFrame) return;

      // Counting uses a smaller, high confidence subset to stay cheap.
      const counting = buildSelectorList([
        ...GENERIC,
        ...(Array.isArray(config.custom) ? config.custom : []),
        ...hostPackSelectors(host)
      ]).slice(0, 200);
      state.countingSelector = counting.join(',');
      startObserver();
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => initialCount(), { once: true });
      } else {
        initialCount();
      }
    },

    addSelector(selector) {
      if (!state.active) return;
      const value = String(selector).trim();
      if (!value || value.length > 512 || value.includes('{') || value.includes('}')) return;
      if (state.combined.includes(value)) return;
      state.combined = state.combined ? `${state.combined},${value}` : value;
      writeStyle(state.combined.split(','));
      report(1, false);
    },

    stop() {
      state.active = false;
      stopObserver();
      removeStyle();
    },

    get pendingCount() {
      return state.pending;
    }
  };

  global.FXYCosmetic = api;
})(globalThis);
