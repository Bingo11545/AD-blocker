/**
 * FUTURE XY AdBlocker - MAIN world pop-up guard.
 *
 * This script is injected into the page's own JavaScript context (manifest
 * `world: "MAIN"`). A normal content script lives in an isolated world, so wrapping
 * `window.open` there would not affect the page at all. Here the wrapper is the same
 * function the page calls.
 *
 * The isolated content script flips the `data-fxy-popup-guard` attribute on
 * <html> ("on" / "off") after it reads the extension configuration. The attribute is
 * the synchronous channel between the two worlds; blocked pop-ups are reported back
 * with window.postMessage, which crosses world boundaries.
 *
 * The guard is active by default so a pop-up fired in the first milliseconds of a
 * page load is still caught. It only ever blocks calls that are not tied to a recent
 * click or key press, so user-initiated pop-ups and payment windows still work.
 */
(function installPopupGuard(global) {
  'use strict';

  if (global.__FXY_POPUP_GUARD__) return;
  Object.defineProperty(global, '__FXY_POPUP_GUARD__', {
    value: true,
    enumerable: false,
    configurable: false
  });

  const GESTURE_WINDOW = 1500;
  let lastGesture = 0;

  for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'click']) {
    try {
      global.addEventListener(
        type,
        () => {
          lastGesture = Date.now();
        },
        { capture: true, passive: true }
      );
    } catch (error) {
      /* ignore */
    }
  }

  function enabled() {
    try {
      const root = document.documentElement;
      if (!root) return true;
      return root.getAttribute('data-fxy-popup-guard') !== 'off';
    } catch (error) {
      return true;
    }
  }

  function withinUserGesture() {
    return Date.now() - lastGesture <= GESTURE_WINDOW;
  }

  function report(url) {
    try {
      global.postMessage(
        {
          source: 'fxy-popup-guard',
          kind: 'popup',
          url: typeof url === 'string' ? url.slice(0, 300) : ''
        },
        '*'
      );
    } catch (error) {
      /* ignore */
    }
  }

  const nativeOpen = global.open;
  if (typeof nativeOpen === 'function') {
    const guardedOpen = function guardedOpen(...args) {
      if (enabled() && !withinUserGesture()) {
        report(args[0]);
        return null;
      }
      return nativeOpen.apply(global, args);
    };
    try {
      Object.defineProperty(global, 'open', {
        value: guardedOpen,
        writable: true,
        configurable: true
      });
    } catch (error) {
      try {
        global.open = guardedOpen;
      } catch (inner) {
        /* page locked window.open */
      }
    }
  }

  // Notification permission prompts without a user gesture are an abuse pattern.
  const NotificationApi = global.Notification;
  if (NotificationApi && typeof NotificationApi.requestPermission === 'function') {
    const nativeRequest = NotificationApi.requestPermission;
    try {
      NotificationApi.requestPermission = function guardedPermission(...args) {
        if (enabled() && !withinUserGesture()) {
          report('notification');
          const callback = args[0];
          if (typeof callback === 'function') {
            try {
              callback('denied');
            } catch (error) {
              /* ignore */
            }
          }
          return Promise.resolve('denied');
        }
        return nativeRequest.apply(NotificationApi, args);
      };
    } catch (error) {
      /* ignore */
    }
  }
})(globalThis);
