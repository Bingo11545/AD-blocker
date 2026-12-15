/**
 * FUTURE XY AdBlocker - page side of the screenshot tool.
 *
 * Injected on demand by background/screenshot-manager.js and called with
 * chrome.scripting.executeScript, so it runs in the extension's isolated world next
 * to the ad-blocking content script but never touches the page's globals.
 *
 * It only does the things a service worker cannot:
 *   · measure the document and remember the scroll position,
 *   · scroll to an exact offset and wait until the section has painted,
 *   · temporarily hide fixed/sticky bars and FUTURE XY overlays,
 *   · let the user drag a rectangle or click an element,
 *   · restore the page exactly as it was.
 *
 * The capture and the image stitching live in the worker and the offscreen document.
 */
(function initScreenshotPage(global) {
  'use strict';

  if (global.__FXY_SCREENSHOT__) return;

  const OVERLAY_ID = 'fxy-screenshot-ui';
  const EXTENSION_HOSTS = ['fxy-yt-downloader', OVERLAY_ID, 'fxy-element-picker'];

  const memory = {
    scroll: null,
    fixed: [],
    hidden: [],
    picking: null,
    cancelled: false
  };

  // ------------------------------------------------------------------ helpers ----

  function scrollingElement() {
    return document.scrollingElement || document.documentElement;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function frames(count = 1) {
    return new Promise((resolve) => {
      let left = Math.max(1, count);
      const step = () => {
        left -= 1;
        if (left <= 0) resolve();
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  function documentHeight() {
    const doc = document.documentElement;
    const body = document.body;
    const values = [
      doc ? doc.scrollHeight : 0,
      doc ? doc.offsetHeight : 0,
      body ? body.scrollHeight : 0,
      body ? body.offsetHeight : 0,
      global.innerHeight || 0
    ];
    return Math.max.apply(null, values.filter((value) => Number.isFinite(value)));
  }

  function documentWidth() {
    const doc = document.documentElement;
    const body = document.body;
    return Math.max(
      doc ? doc.scrollWidth : 0,
      body ? body.scrollWidth : 0,
      global.innerWidth || 0
    );
  }

  function clamp(value, low, high) {
    return Math.min(Math.max(value, low), high);
  }

  function pageMetrics() {
    const doc = document.documentElement;
    return {
      url: String(location.href || ''),
      title: String(document.title || ''),
      scrollX: Math.round(global.scrollX || 0),
      scrollY: Math.round(global.scrollY || 0),
      innerWidth: Math.round(global.innerWidth || 0),
      innerHeight: Math.round(global.innerHeight || 0),
      clientWidth: Math.round((doc && doc.clientWidth) || 0),
      scrollHeight: Math.round(documentHeight()),
      scrollWidth: Math.round(documentWidth()),
      devicePixelRatio: Number(global.devicePixelRatio) || 1,
      background: pageBackground()
    };
  }

  function pageBackground() {
    try {
      const body = document.body ? getComputedStyle(document.body).backgroundColor : '';
      const html = getComputedStyle(document.documentElement).backgroundColor;
      const usable = (value) => value && value !== 'rgba(0, 0, 0, 0)' && value !== 'transparent';
      if (usable(body)) return body;
      if (usable(html)) return html;
    } catch (error) {
      /* keep the default */
    }
    return '#ffffff';
  }

  /**
   * Fixed and sticky boxes that repeat on every captured section. Only elements that
   * are actually painted and have a visible size are collected, so cheap CSS does not
   * hide half of the page.
   */
  function collectFixed() {
    const found = [];
    if (!document.body) return found;
    const nodes = document.body.querySelectorAll('*');
    const limit = Math.min(nodes.length, 15000);
    for (let index = 0; index < limit; index += 1) {
      const element = nodes[index];
      let style;
      try {
        style = getComputedStyle(element);
      } catch (error) {
        continue;
      }
      if (style.position !== 'fixed' && style.position !== 'sticky') continue;
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (Number(style.opacity) === 0) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 8) continue;
      // Skip full-document wrappers that only happen to be fixed.
      if (rect.height >= documentHeight() - 4) continue;
      found.push(element);
      if (found.length >= 400) break;
    }
    return found;
  }

  function hideFixedBars(hide) {
    const list = memory.fixed || [];
    for (const element of list) {
      try {
        if (hide) {
          if (element.__fxyScreenshotVisibility === undefined) {
            element.__fxyScreenshotVisibility = element.style.visibility;
          }
          element.style.setProperty('visibility', 'hidden', 'important');
        } else if (element.__fxyScreenshotVisibility !== undefined) {
          element.style.visibility = element.__fxyScreenshotVisibility;
          delete element.__fxyScreenshotVisibility;
        }
      } catch (error) {
        /* element removed from the document */
      }
    }
    return list.length;
  }

  // -------------------------------------------------------------------- picker ----

  function removeOverlay() {
    const existing = document.getElementById(OVERLAY_ID);
    if (existing) existing.remove();
  }

  function createOverlay(kind) {
    removeOverlay();
    const host = document.createElement('div');
    host.id = OVERLAY_ID;
    const shadow = host.attachShadow({ mode: 'open' });
    const layer = document.createElement('div');
    layer.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:2147483647',
      'cursor:crosshair',
      kind === 'area' ? 'background:transparent' : 'background:transparent',
      'pointer-events:auto'
    ].join(';');

    const box = document.createElement('div');
    box.style.cssText = [
      'position:fixed',
      'display:none',
      'border:2px solid #2ef29b',
      'background:rgba(46,242,155,0.12)',
      'box-shadow:0 0 0 9999px rgba(4,7,13,0.34)',
      'pointer-events:none',
      'z-index:2'
    ].join(';');

    const hint = document.createElement('div');
    hint.textContent =
      kind === 'area'
        ? 'Drag to select an area · Esc to cancel'
        : 'Click an element to capture it · Esc to cancel';
    hint.style.cssText = [
      'position:fixed',
      'left:50%',
      'top:14px',
      'transform:translateX(-50%)',
      'background:#0b1626',
      'color:#e9f2ff',
      'font:600 12px/1.4 system-ui,"Segoe UI",sans-serif',
      'padding:7px 14px',
      'border-radius:999px',
      'border:1px solid #203249',
      'pointer-events:none',
      'white-space:nowrap',
      'z-index:3'
    ].join(';');

    layer.append(box, hint);
    shadow.append(layer);
    (document.body || document.documentElement).append(host);
    return { host, box, layer };
  }

  function selectionRect(left, top, right, bottom) {
    const scrollX = global.scrollX || 0;
    const scrollY = global.scrollY || 0;
    const x = clamp(Math.min(left, right) + scrollX, 0, documentWidth());
    const y = clamp(Math.min(top, bottom) + scrollY, 0, documentHeight());
    const width = clamp(Math.abs(right - left), 0, documentWidth() - x);
    const height = clamp(Math.abs(bottom - top), 0, documentHeight() - y);
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height)
    };
  }

  function pickArea() {
    return new Promise((resolve) => {
      const ui = createOverlay('area');
      let startX = 0;
      let startY = 0;
      let dragging = false;
      let done = false;

      const cleanup = () => {
        done = true;
        document.removeEventListener('keydown', onKey, true);
        global.removeEventListener('keydown', onKey, true);
        ui.host.remove();
        memory.picking = null;
      };

      const finish = (payload) => {
        if (done) return;
        cleanup();
        resolve(payload);
      };

      const onKey = (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        finish({ cancelled: true });
      };

      const onDown = (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        dragging = true;
        startX = event.clientX;
        startY = event.clientY;
        ui.box.style.left = `${startX}px`;
        ui.box.style.top = `${startY}px`;
        ui.box.style.width = '0px';
        ui.box.style.height = '0px';
        ui.box.style.display = 'block';
      };

      const draw = (event) => {
        if (!dragging) return;
        event.preventDefault();
        event.stopPropagation();
        const left = Math.min(startX, event.clientX);
        const top = Math.min(startY, event.clientY);
        ui.box.style.left = `${left}px`;
        ui.box.style.top = `${top}px`;
        ui.box.style.width = `${Math.abs(event.clientX - startX)}px`;
        ui.box.style.height = `${Math.abs(event.clientY - startY)}px`;
      };

      const onUp = (event) => {
        if (!dragging) return;
        event.preventDefault();
        event.stopPropagation();
        dragging = false;
        const rect = selectionRect(startX, startY, event.clientX, event.clientY);
        if (rect.width < 8 || rect.height < 8) {
          ui.box.style.display = 'none';
          return;
        }
        finish({ cancelled: false, rect });
      };

      ui.layer.addEventListener('mousedown', onDown, true);
      ui.layer.addEventListener('mousemove', draw, true);
      ui.layer.addEventListener('mouseup', onUp, true);
      ui.layer.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        finish({ cancelled: true });
      }, true);
      ui.layer.addEventListener('wheel', (event) => event.preventDefault(), { passive: false });
      document.addEventListener('keydown', onKey, true);

      memory.picking = { cancel: () => finish({ cancelled: true }) };
    });
  }

  function pickElement() {
    return new Promise((resolve) => {
      const ui = createOverlay('element');
      // The layer must not swallow elementFromPoint; clicks are caught on the window.
      ui.layer.style.pointerEvents = 'none';
      let current = null;
      let done = false;

      const cleanup = () => {
        done = true;
        global.removeEventListener('click', onClick, true);
        global.removeEventListener('mousemove', onMove, true);
        global.removeEventListener('keydown', onKey, true);
        global.removeEventListener('pointerdown', onDown, true);
        ui.host.remove();
        memory.picking = null;
      };

      const finish = (payload) => {
        if (done) return;
        cleanup();
        resolve(payload);
      };

      const describe = (element) => {
        if (!element) return '';
        const tag = (element.tagName || '').toLowerCase();
        if (element.id) return `#${element.id}`;
        const className = String(element.className || '')
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .join('.');
        return className ? `${tag}.${className}` : tag;
      };

      const highlight = (element) => {
        if (!element) return;
        const rect = element.getBoundingClientRect();
        ui.box.style.display = 'block';
        ui.box.style.left = `${rect.left}px`;
        ui.box.style.top = `${rect.top}px`;
        ui.box.style.width = `${Math.max(0, rect.width)}px`;
        ui.box.style.height = `${Math.max(0, rect.height)}px`;
      };

      const onMove = (event) => {
        const element = document.elementFromPoint(event.clientX, event.clientY);
        if (!element || element === ui.host) return;
        current = element;
        highlight(element);
      };

      const onDown = (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const element = document.elementFromPoint(event.clientX, event.clientY) || current;
        if (!element || element === ui.host) return;
        const rect = element.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) {
          finish({ cancelled: true });
          return;
        }
        const clampBox = selectionRect(rect.left, rect.top, rect.right, rect.bottom);
        finish({
          cancelled: false,
          selector: describe(element),
          rect: clampBox
        });
      };

      const onClick = (event) => {
        // Swallow the click that selected the element so the page does not react.
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      };

      const onKey = (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        finish({ cancelled: true });
      };

      global.addEventListener('pointerdown', onDown, true);
      global.addEventListener('mousemove', onMove, true);
      global.addEventListener('click', onClick, true);
      global.addEventListener('keydown', onKey, true);

      memory.picking = { cancel: () => finish({ cancelled: true }) };
    });
  }

  // ---------------------------------------------------------------- operations ----

  function prepare() {
    memory.scroll = { x: Math.round(global.scrollX || 0), y: Math.round(global.scrollY || 0) };
    memory.cancelled = false;
    memory.hidden = [];

    for (const id of EXTENSION_HOSTS) {
      const element = document.getElementById(id);
      if (!element) continue;
      memory.hidden.push([element, element.style.visibility]);
      element.style.setProperty('visibility', 'hidden', 'important');
    }

    memory.fixed = collectFixed();

    return {
      ok: true,
      ...pageMetrics(),
      fixedCount: memory.fixed.length,
      // A vertical scrollbar is part of the captured image; the stitcher removes it.
      scrollbarWidth: Math.max(0, Math.round((global.innerWidth || 0) - (document.documentElement ? document.documentElement.clientWidth : 0)))
    };
  }

  async function scrollToPoint(payload) {
    const target = Number(payload && payload.y) || 0;
    const left = memory.scroll ? memory.scroll.x : 0;
    const element = scrollingElement();
    try {
      global.scrollTo({ left, top: target, behavior: 'instant' });
    } catch (error) {
      global.scrollTo(left, target);
    }
    if (element) element.scrollTop = target;
    if (document.body) document.body.scrollTop = target;
    await frames(2);
    return {
      scrollX: Math.round(global.scrollX || 0),
      scrollY: Math.round(global.scrollY || 0)
    };
  }

  /**
   * Wait until the new section has painted. Decoding the images that just entered the
   * viewport is what makes lazy-loaded pictures appear instead of grey boxes.
   */
  async function settle(payload) {
    const budget = clamp(Number(payload && payload.timeout) || 1600, 300, 4000);
    const deadline = Date.now() + budget;
    await frames(2);

    const viewportHeight = global.innerHeight || 0;
    const pending = [];
    for (const image of Array.from(document.images || [])) {
      if (image.complete) continue;
      const rect = image.getBoundingClientRect();
      if (rect.bottom < -60 || rect.top > viewportHeight + 60) continue;
      if (typeof image.decode === 'function') {
        pending.push(image.decode().catch(() => {}));
      } else {
        pending.push(
          new Promise((resolve) => {
            image.addEventListener('load', resolve, { once: true });
            image.addEventListener('error', resolve, { once: true });
          })
        );
      }
      if (pending.length >= 24) break;
    }

    if (pending.length) {
      await Promise.race([
        Promise.all(pending),
        sleep(Math.max(120, deadline - Date.now()))
      ]);
    }
    // Let the compositor present the final frame before Chrome takes the picture.
    await frames(2);
    await sleep(120);
    return { waitedMs: budget, images: pending.length };
  }

  function hideFixed() {
    return { hidden: hideFixedBars(true) };
  }

  async function restore() {
    hideFixedBars(false);
    for (const [element, value] of memory.hidden || []) {
      try {
        element.style.visibility = value || '';
      } catch (error) {
        /* removed */
      }
    }
    memory.hidden = [];

    if (memory.scroll) {
      const element = scrollingElement();
      try {
        global.scrollTo({ left: memory.scroll.x, top: memory.scroll.y, behavior: 'instant' });
      } catch (error) {
        global.scrollTo(memory.scroll.x, memory.scroll.y);
      }
      if (element) element.scrollTop = memory.scroll.y;
      if (document.body) document.body.scrollTop = memory.scroll.y;
    }
    removeOverlay();
    memory.picking = null;
    await frames(2);
    return {
      scrollX: Math.round(global.scrollX || 0),
      scrollY: Math.round(global.scrollY || 0),
      restored: Boolean(memory.scroll)
    };
  }

  function cancelPicker() {
    if (memory.picking) memory.picking.cancel();
    removeOverlay();
    memory.cancelled = true;
    return { ok: true };
  }

  global.__FXY_SCREENSHOT__ = {
    measure: pageMetrics,
    prepare,
    scrollToPoint,
    settle,
    hideFixed,
    restore,
    pickArea,
    pickElement,
    cancelPicker
  };
})(globalThis);
