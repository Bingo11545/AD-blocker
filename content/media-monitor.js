/**
 * FUTURE XY Media Player - other-audio detector.
 *
 * The content script reports when a page starts playing its own audio or video, so
 * the extension music can pause if the user asked for that. It only reports what the
 * browser exposes: HTMLMediaElement activity in this tab (including same-tab frames).
 *
 * It cannot see other applications or other tabs that have no FUTURE XY content
 * script, and it never touches the page's media elements.
 */
(function initMediaMonitor(global) {
  'use strict';

  const FXY = global.FXY;
  if (!FXY || !FXY.MSG) return;
  if (global.__FXY_MEDIA_MONITOR__) return;
  global.__FXY_MEDIA_MONITOR__ = true;

  const MSG = FXY.MSG;
  let lastSent = 0;
  let lastPlaying = null;

  function isAudible(element) {
    if (!element) return false;
    if (element.muted) return false;
    if (Number(element.volume) === 0) return false;
    // A zero-length or ended element cannot be an audio conflict.
    if (element.ended) return false;
    return !element.paused;
  }

  function anyPlaying() {
    const elements = document.querySelectorAll('audio, video');
    for (const element of elements) {
      if (isAudible(element)) return true;
    }
    return false;
  }

  function report(force) {
    const playing = anyPlaying();
    const now = Date.now();
    if (!force && playing === lastPlaying && now - lastSent < 4000) return;
    if (!force && playing === lastPlaying) return;
    lastPlaying = playing;
    lastSent = now;
    try {
      chrome.runtime.sendMessage(
        {
          type: MSG.PLAYER_MEDIA_ACTIVITY,
          payload: { playing, host: location.hostname, at: now }
        },
        () => {
          // The worker may be asleep or the extension may have been reloaded.
          void chrome.runtime.lastError;
        }
      );
    } catch (error) {
      /* extension context gone */
    }
  }

  // Media events do not bubble, but they still run through the capture phase.
  document.addEventListener(
    'playing',
    (event) => {
      if (event.target && event.target.tagName && /^(AUDIO|VIDEO)$/.test(event.target.tagName)) {
        report(true);
      }
    },
    true
  );

  for (const name of ['pause', 'ended', 'emptied', 'volumechange']) {
    document.addEventListener(
      name,
      (event) => {
        if (event.target && event.target.tagName && /^(AUDIO|VIDEO)$/.test(event.target.tagName)) {
          report(false);
        }
      },
      true
    );
  }

  // A tab that becomes visible again may already be playing (for example after a
  // background tab was throttled), so re-check once.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') report(false);
  });
})(globalThis);
