/**
 * Adblock Plus / EasyList filter compiler for FUTURE XY AdBlocker.
 *
 * Converts the subset of EasyList syntax that maps cleanly onto Manifest V3
 * Declarative Net Request rules, plus `##` cosmetic rules. Anything that cannot be
 * expressed safely is skipped and reported - never silently dropped.
 *
 * Supported:
 *   ||domain^            domain anchored block
 *   /banner/*            substring / wildcard patterns
 *   @@||domain^          exception (allow) rules
 *   $third-party, $~third-party, $important
 *   $domain=a.com|~b.com
 *   $script,image,... resource type restrictions
 *   example.com          bare hostname (user friendly custom rule)
 *   domain##.selector    domain scoped cosmetic hiding
 *
 * Skipped (reported): regex rules, $csp, $redirect, $removeparam, $popup,
 * $generichide, generic cosmetic rules, unsupported pseudo classes.
 */
import { isValidSelector } from './validator.js';

export const SUBRESOURCE_TYPES = [
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'media',
  'websocket',
  'other'
];

const RESOURCE_MAP = {
  script: 'script',
  image: 'image',
  stylesheet: 'stylesheet',
  css: 'stylesheet',
  object: 'object',
  'object-subrequest': 'object',
  xmlhttprequest: 'xmlhttprequest',
  xhr: 'xmlhttprequest',
  subdocument: 'sub_frame',
  frame: 'sub_frame',
  font: 'font',
  media: 'media',
  websocket: 'websocket',
  ping: 'ping',
  beacon: 'ping',
  other: 'other',
  all: null
};

const UNSUPPORTED_OPTIONS = new Set([
  'csp',
  'redirect',
  'redirect-rule',
  'removeparam',
  'popup',
  'generichide',
  'genericblock',
  'elemhide',
  'specifichide',
  'inline-script',
  'inline-font',
  'webrtc',
  'empty',
  'mp4',
  'rewrite',
  'replace',
  'permissions',
  'urltransform'
]);

const ALLOW_OPTIONS = new Set([
  'third-party',
  'thirdparty',
  '3p',
  '~third-party',
  '~thirdparty',
  '~3p',
  'first-party',
  'firstparty',
  '1p',
  'important',
  'match-case',
  'document',
  'subdocument',
  'script',
  'image',
  'stylesheet',
  'css',
  'object',
  'object-subrequest',
  'xmlhttprequest',
  'xhr',
  'frame',
  'font',
  'media',
  'websocket',
  'ping',
  'beacon',
  'other',
  'all'
]);

function skip(reason) {
  return { rule: null, cosmetic: null, skip: reason };
}

/**
 * Compile one filter line.
 * @returns {{rule: object|null, cosmetic: object|null, skip?: string}}
 */
export function compileLine(line, options = {}) {
  const priority = Number(options.priority) || 1;
  if (typeof line !== 'string') return skip('not a string');
  const text = line.trim();
  if (!text || text.startsWith('!') || (text.startsWith('[') && text.endsWith(']'))) {
    return { rule: null, cosmetic: null, ignored: true };
  }

  if (text.includes('##') || text.includes('#@#') || text.includes('#?#')) {
    if (!text.includes('##') || text.includes('#@#') || text.includes('#?#')) {
      return skip('unsupported cosmetic exception');
    }
    const [domainPart, selectorPart] = text.split('##');
    const selector = (selectorPart || '').trim();
    const domains = (domainPart || '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    if (!domains.length) return skip('generic cosmetic rule');
    if (domains.some((value) => value.startsWith('~') || value.includes('/') || value.includes('*'))) {
      return skip('cosmetic rule with excluded or wildcard domains');
    }
    if (!isValidSelector(selector)) return skip('invalid cosmetic selector');
    return { rule: null, cosmetic: { domains, selector }, skip: undefined };
  }

  let body = text;
  let isException = false;
  if (body.startsWith('@@')) {
    isException = true;
    body = body.slice(2);
  }

  let pattern = body;
  let optionText = '';
  if (!/^\/.*\/$/.test(body)) {
    const dollar = body.lastIndexOf('$');
    if (dollar > -1) {
      pattern = body.slice(0, dollar);
      optionText = body.slice(dollar + 1);
    }
  }

  // Bare hostname convenience rule ("ads.example.com").
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(pattern)) pattern = `||${pattern.toLowerCase()}^`;

  if (!pattern) return skip('empty pattern');
  if (/^\/.*\/$/.test(pattern)) return skip('regular expression rules are not imported');
  if (pattern.length > 1000) return skip('pattern too long');
  if (!/^[\x20-\x7e]+$/.test(pattern)) return skip('non-ASCII pattern');
  if (pattern.includes(' ')) return skip('pattern contains spaces');
  if (/^[|]{3,}/.test(pattern) || pattern.includes('|||')) return skip('malformed domain anchor');

  const condition = { urlFilter: pattern };
  let resourceTypes = null;
  let priorityBoost = 0;

  if (optionText) {
    for (const rawOption of optionText.split(',')) {
      const option = rawOption.trim().toLowerCase();
      if (!option) continue;
      const name = option.split('=')[0];
      if (name === 'domain') {
        const include = [];
        const exclude = [];
        for (const item of option.slice('domain='.length).split('|')) {
          const host = item.trim();
          if (!host) continue;
          const target = host.startsWith('~') ? exclude : include;
          const value = host.replace(/^~/, '');
          if (!/^[a-z0-9.-]+$/.test(value)) return skip('invalid $domain value');
          target.push(value);
        }
        if (include.length) condition.initiatorDomains = include.slice(0, 200);
        if (exclude.length) condition.excludedInitiatorDomains = exclude.slice(0, 200);
        continue;
      }
      if (option === 'third-party' || option === 'thirdparty' || option === '3p') {
        condition.domainType = 'thirdParty';
        continue;
      }
      if (option === '~third-party' || option === '~thirdparty' || option === '~3p') {
        condition.domainType = 'firstParty';
        continue;
      }
      if (option === 'first-party' || option === 'firstparty' || option === '1p') continue;
      if (option === 'important') {
        priorityBoost = 10;
        continue;
      }
      if (option === 'match-case') continue;
      if (option === 'document') return skip('$document rules are not imported');
      if (UNSUPPORTED_OPTIONS.has(name)) return skip(`unsupported option $${name}`);
      if (name === '~document') return skip('unsupported option $~document');
      const negated = name.startsWith('~');
      const base = negated ? name.slice(1) : name;
      if (base in RESOURCE_MAP) {
        if (RESOURCE_MAP[base] === null) continue; // $all
        if (negated) {
          if (!resourceTypes) resourceTypes = new Set(SUBRESOURCE_TYPES);
          resourceTypes.delete(RESOURCE_MAP[base]);
        } else {
          if (!resourceTypes) resourceTypes = new Set();
          resourceTypes.add(RESOURCE_MAP[base]);
        }
        continue;
      }
      if (ALLOW_OPTIONS.has(option)) continue;
      return skip(`unsupported option $${name}`);
    }
  }

  const types = resourceTypes ? Array.from(resourceTypes) : SUBRESOURCE_TYPES.slice();
  if (!types.length) return skip('no resource types left');
  condition.resourceTypes = types;

  return {
    rule: {
      priority: isException ? Math.max(priority, 1) + 100 + priorityBoost : priority + priorityBoost,
      action: { type: isException ? 'allow' : 'block' },
      condition
    },
    cosmetic: null,
    isException
  };
}

function ruleKey(rule) {
  return JSON.stringify([rule.priority, rule.action, rule.condition]);
}

/**
 * Compile many filter lines.
 * @param {string} text
 * @param {object} options { idBase, allowBase, limit, priority, cosmeticLimit }
 */
export function compileFilterText(text, options = {}) {
  const idBase = Number(options.idBase) || 900000;
  const allowBase = Number(options.allowBase) || idBase + 40000;
  const limit = Number(options.limit) || 5000;
  const cosmeticLimit = Number(options.cosmeticLimit) || 3000;
  const priority = Number(options.priority) || 1;

  const network = [];
  const cosmetic = [];
  const errors = [];
  const seen = new Set();
  const seenCosmetic = new Set();
  let total = 0;
  let ignored = 0;
  let skipped = 0;
  let truncated = false;

  const lines = String(text || '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    total += 1;

    let compiled;
    try {
      compiled = compileLine(line, { priority });
    } catch (error) {
      errors.push({ line: index + 1, text: line.slice(0, 120), reason: 'parser error' });
      skipped += 1;
      continue;
    }

    if (compiled.ignored) {
      ignored += 1;
      continue;
    }
    if (compiled.skip) {
      skipped += 1;
      if (errors.length < 30) {
        errors.push({ line: index + 1, text: line.slice(0, 120), reason: compiled.skip });
      }
      continue;
    }

    if (compiled.cosmetic) {
      if (cosmetic.length >= cosmeticLimit) {
        truncated = true;
        continue;
      }
      for (const domain of compiled.cosmetic.domains) {
        const key = `${domain}##${compiled.cosmetic.selector}`;
        if (seenCosmetic.has(key)) continue;
        seenCosmetic.add(key);
        cosmetic.push({ domain, selector: compiled.cosmetic.selector });
        if (cosmetic.length >= cosmeticLimit) break;
      }
      continue;
    }

    if (compiled.rule) {
      const key = ruleKey(compiled.rule);
      if (seen.has(key)) continue;
      if (network.length >= limit) {
        truncated = true;
        continue;
      }
      seen.add(key);
      network.push(compiled.rule);
    }
  }

  // Assign stable ids only to rules we actually accept.
  let blockId = idBase;
  let allowId = allowBase;
  for (const rule of network) {
    rule.id = rule.action.type === 'allow' ? allowId++ : blockId++;
  }

  return {
    network,
    cosmetic,
    errors,
    stats: {
      total,
      converted: network.length,
      cosmetic: cosmetic.length,
      skipped,
      ignored,
      truncated
    }
  };
}
