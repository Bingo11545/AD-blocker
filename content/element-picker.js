/**
 * Element picker for FUTURE XY AdBlocker.
 *
 * Injected on demand by the service worker when the user picks
 * "Block this element" from the context menu. It highlights the element under the
 * pointer, generates the smallest stable CSS selector it can, and sends the rule to
 * the service worker for validation and storage.
 */
(function initPicker(global) {
  'use strict';

  if (!global.FXY) return;

  const existing = global.FXYPicker;
  if (existing && existing.active) {
    existing.bump();
    return;
  }

  const MSG = global.FXY.MSG;
  const OVERLAY_ID = 'fxy-picker-layer';

  const picker = {
    active: true,
    overlay: null,
    frame: null,
    label: null,
    target: null,
    bumped: 0,
    bound: {}
  };

  function createLayer() {
    const layer = document.createElement('div');
    layer.id = OVERLAY_ID;
    layer.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:2147483647',
      'cursor:crosshair',
      'background:transparent'
    ].join(';');

    const frame = document.createElement('div');
    frame.style.cssText = [
      'position:fixed',
      'pointer-events:none',
      'border:2px solid #2ef29b',
      'background:rgba(46,242,155,0.12)',
      'box-shadow:0 0 0 9999px rgba(4,7,13,0.18)',
      'border-radius:4px',
      'transition:all 60ms linear',
      'display:none'
    ].join(';');

    const label = document.createElement('div');
    label.textContent = 'Click an element to block it · Esc to cancel';
    label.style.cssText = [
      'position:fixed',
      'top:12px',
      'left:50%',
      'transform:translateX(-50%)',
      'background:#07101c',
      'color:#e8f1ff',
      'border:1px solid #1d3049',
      'border-radius:10px',
      'padding:8px 14px',
      'font:600 13px/1.3 "Segoe UI",system-ui,sans-serif',
      'box-shadow:0 8px 24px rgba(0,0,0,0.45)',
      'pointer-events:none',
      'max-width:calc(100vw - 32px)',
      'text-align:center'
    ].join(';');

    layer.appendChild(frame);
    document.documentElement.appendChild(layer);
    document.documentElement.appendChild(label);
    picker.overlay = layer;
    picker.frame = frame;
    picker.label = label;
  }

  function removeLayer() {
    picker.active = false;
    if (picker.overlay && picker.overlay.isConnected) picker.overlay.remove();
    if (picker.label && picker.label.isConnected) picker.label.remove();
    const handlers = picker.bound;
    global.removeEventListener('mousemove', handlers.move, true);
    global.removeEventListener('mousedown', handlers.down, true);
    global.removeEventListener('click', handlers.click, true);
    global.removeEventListener('keydown', handlers.key, true);
    global.removeEventListener('scroll', handlers.scroll, true);
    picker.overlay = null;
    picker.frame = null;
    picker.label = null;
  }

  function isOwnNode(node) {
    return node && node.id === OVERLAY_ID;
  }

  function paint(element) {
    if (!picker.frame || !element) return;
    let rect;
    try {
      rect = element.getBoundingClientRect();
    } catch (error) {
      return;
    }
    if (!rect || (!rect.width && !rect.height)) {
      picker.frame.style.display = 'none';
      return;
    }
    picker.frame.style.display = 'block';
    picker.frame.style.left = `${Math.round(rect.left)}px`;
    picker.frame.style.top = `${Math.round(rect.top)}px`;
    picker.frame.style.width = `${Math.round(rect.width)}px`;
    picker.frame.style.height = `${Math.round(rect.height)}px`;
  }

  function safeClass(value) {
    if (!value || typeof value !== 'string') return '';
    return value
      .trim()
      .split(/\s+/)
      .filter((name) => /^[A-Za-z][\w-]{0,40}$/.test(name))
      .slice(0, 2)
      .map((name) => `.${CSS.escape(name)}`)
      .join('');
  }

  function attributeSelector(element) {
    const attributes = ['data-testid', 'data-ad-slot', 'data-ad-client', 'data-pagelet', 'data-qa', 'aria-label'];
    for (const attribute of attributes) {
      let value;
      try {
        value = element.getAttribute(attribute);
      } catch (error) {
        value = null;
      }
      if (!value || value.length > 40 || /["\\]/.test(value)) continue;
      return `[${attribute}="${value.replace(/"/g, '')}"]`;
    }
    return '';
  }

  function unique(selector) {
    try {
      const matches = document.querySelectorAll(selector);
      return matches.length === 1 && matches[0] === picker.target;
    } catch (error) {
      return false;
    }
  }

  function buildSelector(element) {
    picker.target = element;
    try {
      const id = element.getAttribute('id');
      if (id && /^[A-Za-z][\w-]{0,64}$/.test(id)) {
        const candidate = `#${CSS.escape(id)}`;
        if (unique(candidate)) return candidate;
      }
    } catch (error) {
      /* ignore */
    }

    const parts = [];
    let node = element;
    let depth = 0;
    while (node && node.nodeType === 1 && node !== document.documentElement && depth < 5) {
      let part = node.tagName.toLowerCase();
      part += safeClass(typeof node.className === 'string' ? node.className : '');
      part += attributeSelector(node);

      try {
        const parent = node.parentElement;
        if (parent && part.indexOf('#') === -1) {
          const sameTag = Array.from(parent.children).filter(
            (child) => child.tagName === node.tagName
          );
          if (sameTag.length > 1) part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
        }
      } catch (error) {
        /* ignore */
      }

      parts.unshift(part);
      const candidate = parts.join(' > ');
      if (candidate.length > 512) break;
      try {
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      } catch (error) {
        /* invalid intermediate selector */
      }
      node = node.parentElement;
      depth += 1;
    }
    return parts.join(' > ');
  }

  function finish(selector, message) {
    if (picker.label) {
      picker.label.textContent = message;
    }
    setTimeout(removeLayer, message ? 900 : 0);
    if (!selector) return;
    try {
      chrome.runtime.sendMessage(
        { type: MSG.PICKER_RESULT, payload: { selector, domain: location.hostname } },
        (response) => {
          void chrome.runtime.lastError;
          if (response && response.ok === false) {
            picker.label = picker.label || document.createElement('div');
            console.warn('[FUTURE XY] rule rejected:', response.error);
          }
        }
      );
    } catch (error) {
      /* extension reloaded */
    }
  }

  picker.bump = () => {
    picker.bumped += 1;
    if (picker.active) removeLayer();
    start();
  };

  function start() {
    if (!document.documentElement) {
      document.addEventListener('DOMContentLoaded', start, { once: true });
      return;
    }
    createLayer();

    picker.bound.move = (event) => {
      const target = event.target;
      if (!target || target.nodeType !== 1 || isOwnNode(target)) return;
      picker.target = target;
      paint(target);
    };
    picker.bound.scroll = () => paint(picker.target);
    picker.bound.down = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    picker.bound.key = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish('', 'Element blocking cancelled');
      }
    };
    picker.bound.click = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const target = event.target;
      if (!target || target.nodeType !== 1 || isOwnNode(target)) return;
      const selector = buildSelector(target);
      if (!selector || selector.length < 2) {
        finish('', 'Could not describe that element');
        return;
      }
      finish(selector, 'Element blocked');
    };

    global.addEventListener('mousemove', picker.bound.move, true);
    global.addEventListener('scroll', picker.bound.scroll, true);
    global.addEventListener('mousedown', picker.bound.down, true);
    global.addEventListener('click', picker.bound.click, true);
    global.addEventListener('keydown', picker.bound.key, true);
  }

  global.FXYPicker = picker;
  start();
})(globalThis);
