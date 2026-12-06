/**
 * Input validation for FUTURE XY AdBlocker.
 *
 * Imported rules, imported settings, element-picker selectors and message
 * payloads all pass through here before they can affect blocking.
 */
import { normalizeHost } from './storage.js';

const SELECTOR_MAX = 512;
const FORBIDDEN_SELECTOR = /[{}<;@\\]/;
const UNSUPPORTED_PSEUDO = /(?:^|[^a-z-])(?:style|matches-attr|matches-css|matches-media|matches-path|xpath|-abp-|has-text|min-text-length|upward|remove)\s*\(/i;

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isDomain(value) {
  return Boolean(normalizeHost(value));
}

export function isHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 2000) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch (error) {
    return false;
  }
}

/** Accepts the CSS selectors this extension is willing to inject. */
export function isValidSelector(selector) {
  if (typeof selector !== 'string') return false;
  const value = selector.trim();
  if (!value || value.length > SELECTOR_MAX) return false;
  if (FORBIDDEN_SELECTOR.test(value)) return false;
  if (UNSUPPORTED_PSEUDO.test(value)) return false;
  if (/^[>+~]/.test(value)) return false;

  // Balanced brackets/quotes and a selector that contains at least one tag, id,
  // class or attribute token. This is a syntax sanity check, not a CSS parser.
  let depth = 0;
  let quote = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  if (quote || depth !== 0) return false;
  return /[#.[a-zA-Z*:_]/.test(value);
}

export function sanitizeText(value, maxLength = 20000) {
  if (typeof value !== 'string') return '';
  return value.replace(/\u0000/g, '').slice(0, maxLength);
}

/** Validate a settings import. Unknown keys are ignored, invalid values default. */
export function validateSettingsImport(input) {
  if (!isPlainObject(input)) {
    return { ok: false, error: 'The selected file does not contain a settings object.' };
  }
  const candidate = isPlainObject(input.settings) ? input.settings : input;
  if (input.extension && input.extension !== 'future-xy-adblocker') {
    return { ok: false, error: 'That file was not exported by FUTURE XY AdBlocker.' };
  }
  if (!('enabled' in candidate) && !('enabledLists' in candidate) && !('customRules' in candidate)) {
    return { ok: false, error: 'No FUTURE XY settings were found in that file.' };
  }
  return { ok: true, settings: candidate };
}

/** Validate an allowlist import (array of hosts or newline separated text). */
export function parseAllowlist(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[\s,]+/);
  const seen = new Set();
  const domains = [];
  const invalid = [];
  for (const value of raw) {
    const host = normalizeHost(value);
    if (host) {
      if (!seen.has(host)) {
        seen.add(host);
        domains.push(host);
      }
    } else if (String(value).trim()) {
      invalid.push(String(value).trim().slice(0, 80));
    }
  }
  return { domains, invalid };
}

/** Validate a single cosmetic rule request coming from the element picker. */
export function validateCosmeticRequest(payload) {
  if (!isPlainObject(payload)) return { ok: false, error: 'Malformed rule.' };
  const domain = normalizeHost(payload.domain);
  if (!domain) return { ok: false, error: 'Unknown website.' };
  const selector = sanitizeText(payload.selector, SELECTOR_MAX).trim();
  if (!isValidSelector(selector)) {
    return { ok: false, error: 'That element could not be described with a safe CSS selector.' };
  }
  return { ok: true, domain, selector };
}

export function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}
