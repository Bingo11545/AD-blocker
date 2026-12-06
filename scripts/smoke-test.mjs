#!/usr/bin/env node
/**
 * Functional smoke tests for the pure JavaScript parts of the extension:
 * the filter compiler, validator and settings normalisation.
 *
 *   node scripts/smoke-test.mjs
 */
import assert from 'node:assert/strict';
import { compileFilterText, compileLine } from '../utils/filter-compiler.js';
import { isValidSelector, parseAllowlist, validateSettingsImport } from '../utils/validator.js';
import { normalizeSettings, normalizeHost, normalizeStats, emptyStats, todayKey } from '../utils/storage.js';
import { normalizeStore } from '../utils/link-store.js';
import {
  validateMediaUrl,
  classificationForExtension,
  classificationForContentType,
  pathExtension,
  filenameFromUrl,
  safeFilename,
  parseYouTubeUrl
} from '../background/media-probe.js';

let passed = 0;
const FXY_LIST_COUNT = 3;

function check(label, fn) {
  try {
    fn();
    passed += 1;
    console.log(`✓ ${label}`);
  } catch (error) {
    console.error(`✗ ${label}\n  ${error.message}`);
    process.exitCode = 1;
  }
}

check('domain anchored rule compiles to a block rule', () => {
  const result = compileLine('||ads.example.com^');
  assert.equal(result.rule.action.type, 'block');
  assert.equal(result.rule.condition.urlFilter, '||ads.example.com^');
  assert.ok(result.rule.condition.resourceTypes.includes('script'));
  assert.ok(!result.rule.condition.resourceTypes.includes('main_frame'));
});

check('third-party option maps to domainType', () => {
  const result = compileLine('||tracker.example^$third-party,script');
  assert.equal(result.rule.condition.domainType, 'thirdParty');
  assert.deepEqual(result.rule.condition.resourceTypes, ['script']);
});

check('$domain option maps to initiator domains', () => {
  const result = compileLine('||cdn.example/ads.js$domain=news.example|~shop.example');
  assert.deepEqual(result.rule.condition.initiatorDomains, ['news.example']);
  assert.deepEqual(result.rule.condition.excludedInitiatorDomains, ['shop.example']);
});

check('exception rules become allow rules with higher priority', () => {
  const exception = compileLine('@@||example.com/ads/allowed^');
  const block = compileLine('||example.com^');
  assert.equal(exception.rule.action.type, 'allow');
  assert.ok(exception.rule.priority > block.rule.priority);
});

check('bare hostnames are accepted as custom rules', () => {
  const result = compileLine('tracker.example.net');
  assert.equal(result.rule.condition.urlFilter, '||tracker.example.net^');
});

check('cosmetic rules are extracted with their domain', () => {
  const result = compileLine('news.example##.sticky-ad');
  assert.deepEqual(result.cosmetic, { domains: ['news.example'], selector: '.sticky-ad' });
});

check('generic cosmetic rules are skipped, not applied', () => {
  const result = compileLine('##.ad-banner');
  assert.equal(result.skip, 'generic cosmetic rule');
});

check('unsafe syntax is skipped with a reason', () => {
  assert.equal(compileLine('/banner\\d+/').skip, 'regular expression rules are not imported');
  assert.equal(compileLine('||x.example^$csp=script-src').skip, 'unsupported option $csp');
  assert.equal(compileLine('||x.example^$redirect=noop.js').skip, 'unsupported option $redirect');
});

check('duplicate rules are de-duplicated and ids assigned', () => {
  const compiled = compileFilterText('||a.example^\n||a.example^\n||b.example^', {
    idBase: 700000,
    allowBase: 620000,
    limit: 100
  });
  assert.equal(compiled.network.length, 2);
  assert.equal(compiled.network[0].id, 700000);
  assert.equal(compiled.network[1].id, 700001);
  assert.equal(compiled.stats.converted, 2);
});

check('rule budget truncation is reported', () => {
  const text = Array.from({ length: 10 }, (_, index) => `||d${index}.example^`).join('\n');
  const compiled = compileFilterText(text, { idBase: 700000, limit: 3 });
  assert.equal(compiled.network.length, 3);
  assert.equal(compiled.stats.truncated, true);
});

check('selector validation blocks injection attempts', () => {
  assert.equal(isValidSelector('.ad-slot'), true);
  assert.equal(isValidSelector('#google_ads_iframe_1'), true);
  assert.equal(isValidSelector('div[data-ad-slot="1"] > ins'), true);
  assert.equal(isValidSelector('body{display:none}'), false);
  assert.equal(isValidSelector('.a { color: red }'), false);
  assert.equal(isValidSelector('div:has(> .x)'), true);
  assert.equal(isValidSelector('.a:has-text("Buy")'), false);
  assert.equal(isValidSelector('> .child'), false);
  assert.equal(isValidSelector(''), false);
});

check('allowlist parsing normalises and reports invalid entries', () => {
  const result = parseAllowlist('https://Example.com/path\nbad_domain\nsub.example.org,example.com');
  assert.deepEqual(result.domains, ['example.com', 'sub.example.org']);
  assert.deepEqual(result.invalid, ['bad_domain']);
});

check('host normalisation handles urls and rejects junk', () => {
  assert.equal(normalizeHost('https://WWW.Example.com/x?y=1'), 'www.example.com');
  assert.equal(normalizeHost('example.com:8080'), 'example.com');
  assert.equal(normalizeHost('not a domain'), '');
  assert.equal(normalizeHost('localhost'), '');
  assert.equal(normalizeHost(''), '');
});

check('settings normalisation fills defaults and strips expired pauses', () => {
  const settings = normalizeSettings({
    enabled: false,
    protectionMode: 'nonsense',
    allowlist: ['example.com', 'https://example.com', 'bad_domain'],
    tempDisabled: { 'a.example': Date.now() + 10000, 'b.example': Date.now() - 10000 },
    enabledLists: { trackers: false, ads: false },
    filterLists: [{ id: 'easylist', enabled: false }]
  });
  assert.equal(settings.enabled, false);
  assert.equal(settings.protectionMode, 'balanced');
  assert.deepEqual(settings.allowlist, ['example.com']);
  assert.deepEqual(Object.keys(settings.tempDisabled), ['a.example']);
  assert.equal(settings.enabledLists.trackers, false);
  assert.equal(settings.enabledLists.ads, true);
  assert.equal(settings.filterLists.length, FXY_LIST_COUNT);
  assert.equal(settings.filterLists[0].enabled, false);
  const restored = settings.filterLists.find((list) => list.id === 'easylist');
  assert.match(restored.url, /^https:\/\//);
});

check('stats normalisation tolerates partial data', () => {
  const stats = normalizeStats({
    total: { ads: '12', trackers: -4 },
    daily: { [todayKey()]: { ads: 3 }, 'not-a-day': { ads: 9 } },
    domains: { 'example.com': { ads: 2, lastSeen: 1 }, 'bad host': { ads: 4 } }
  });
  assert.equal(stats.total.ads, 12);
  assert.equal(stats.total.trackers, 0);
  assert.equal(stats.daily[todayKey()].ads, 3);
  assert.equal(stats.daily['not-a-day'], undefined);
  assert.equal(stats.domains['example.com'].ads, 2);
  assert.equal(stats.domains['bad host'], undefined);
  assert.deepEqual(emptyStats().total, {
    ads: 0,
    trackers: 0,
    popups: 0,
    redirects: 0,
    cosmetic: 0
  });
});

check('settings import validation rejects foreign files', () => {
  assert.equal(validateSettingsImport({ foo: 1 }).ok, false);
  assert.equal(validateSettingsImport({ extension: 'other', settings: { enabled: true } }).ok, false);
  assert.equal(validateSettingsImport({ extension: 'future-xy-adblocker', settings: { enabled: true } }).ok, true);
});

check('link store normalisation does not duplicate categories', () => {
  const first = normalizeStore({
    categories: [{ id: 'work', name: 'Work', builtin: true }],
    links: [{ url: 'https://example.org/a', categoryId: 'work' }]
  });
  assert.equal(first.categories.filter((category) => category.id === 'work').length, 1);
  const second = normalizeStore(first);
  assert.equal(second.categories.length, first.categories.length);
  assert.equal(second.links[0].categoryId, 'work');
});

check('links normalise savedAt and updatedAt', () => {
  const created = normalizeStore({ links: [{ url: 'https://example.org/page', savedAt: 1700000000000 }] });
  assert.equal(created.links[0].savedAt, 1700000000000);
  assert.equal(created.links[0].updatedAt, 1700000000000);
  const edited = normalizeStore({
    links: [{ url: 'https://example.org/page', savedAt: 1700000000000, updatedAt: 1700000500000 }]
  });
  assert.equal(edited.links[0].updatedAt, 1700000500000);
});

check('link store merges duplicate category names', () => {
  const store = normalizeStore({
    categories: [
      { id: 'custom-1', name: 'Development' },
      { id: 'custom-2', name: 'Research' },
      { id: 'custom-3', name: 'Research' }
    ],
    links: [{ url: 'https://example.org/b', categoryId: 'custom-2' }]
  });
  assert.equal(store.categories.filter((category) => category.name === 'Research').length, 1);
  assert.equal(store.links[0].categoryId, 'custom-2');
});

check('pasted media links reject unsupported schemes', () => {
  assert.equal(validateMediaUrl('javascript:alert(1)').ok, false);
  assert.match(validateMediaUrl('javascript:alert(1)').error, /javascript/);
  assert.equal(validateMediaUrl('data:video/mp4;base64,AAA').ok, false);
  assert.equal(validateMediaUrl('file:///c:/video.mp4').ok, false);
  assert.equal(validateMediaUrl('ftp://example.com/a.mp4').ok, false);
  assert.equal(validateMediaUrl('chrome-extension://abc/a.mp4').ok, false);
});

check('pasted media links reject empty and malformed input', () => {
  assert.equal(validateMediaUrl('').ok, false);
  assert.equal(validateMediaUrl('   ').ok, false);
  assert.equal(validateMediaUrl('example.com/video.mp4').ok, false);
  assert.equal(validateMediaUrl(null).ok, false);
  assert.equal(validateMediaUrl('https://user:pass@example.com/a.mp4').ok, false);
  assert.equal(validateMediaUrl(`https://example.com/${'a'.repeat(2100)}`).ok, false);
});

check('valid media links are normalised', () => {
  const result = validateMediaUrl('  https://Example.com/media/clip.webm?x=1  ');
  assert.equal(result.ok, true);
  assert.equal(result.href, 'https://example.com/media/clip.webm?x=1');
  assert.equal(result.host, 'example.com');
});

check('media classification only accepts real media types', () => {
  assert.deepEqual(classificationForExtension('mp4'), { kind: 'file', format: 'mp4' });
  assert.deepEqual(classificationForExtension('WEBM'), { kind: 'file', format: 'webm' });
  assert.deepEqual(classificationForExtension('mp3'), { kind: 'audio', format: 'mp3' });
  assert.deepEqual(classificationForExtension('m3u8'), { kind: 'stream', format: 'm3u8' });
  assert.deepEqual(classificationForExtension('html'), { kind: 'page', format: 'html' });
  assert.deepEqual(classificationForExtension('exe'), { kind: 'unknown', format: '' });
  assert.deepEqual(classificationForContentType('video/mp4'), { kind: 'file', format: 'mp4' });
  assert.equal(classificationForContentType('text/html; charset=utf-8').kind, 'page');
  assert.equal(classificationForContentType('text/html; charset=utf-8').format, 'html');
  assert.deepEqual(classificationForContentType('application/vnd.apple.mpegurl'), { kind: 'stream', format: 'm3u8' });
  assert.deepEqual(classificationForContentType('audio/mpeg'), { kind: 'audio', format: 'mp3' });
});

check('filenames are derived safely from urls', () => {
  assert.equal(pathExtension('/media/clip.webm'), 'webm');
  assert.equal(pathExtension('/media/clip'), '');
  assert.equal(filenameFromUrl('https://example.com/media/My%20Clip.mp4'), 'My Clip');
  assert.equal(safeFilename('..\\..\evil/name.mp4'), 'evil name.mp4');
  assert.equal(safeFilename(''), 'video');
});

check('every remote filter list has https mirror fallbacks', () => {
  const lists = globalThis.FXY.REMOTE_LISTS;
  assert.ok(Array.isArray(lists) && lists.length >= 2, 'remote lists are exported');
  for (const list of lists) {
    assert.ok(Array.isArray(list.mirrors) && list.mirrors.length > 0, `${list.id} has mirrors`);
    for (const mirror of list.mirrors) {
      assert.ok(/^https:\/\//.test(mirror), `${list.id} mirror is https: ${mirror}`);
      assert.notEqual(mirror, list.url, `${list.id} mirror differs from its primary`);
    }
  }
});

check('settings keep the mirrors for each list', () => {
  const defaults = globalThis.FXY.DEFAULT_SETTINGS.filterLists;
  for (const list of defaults) {
    assert.ok(Array.isArray(list.mirrors) && list.mirrors.length > 0, `${list.id} keeps mirrors`);
  }
});

check('youtube url shapes are recognised', () => {
  const cases = [
    'https://www.youtube.com/watch?v=5GNbiuggXVk',
    'https://youtube.com/watch?v=5GNbiuggXVk&t=30s',
    'https://m.youtube.com/watch?v=5GNbiuggXVk',
    'https://youtu.be/5GNbiuggXVk',
    'https://www.youtube.com/shorts/5GNbiuggXVk',
    'https://www.youtube.com/embed/5GNbiuggXVk',
    'https://www.youtube.com/live/5GNbiuggXVk'
  ];
  for (const url of cases) {
    const parsed = parseYouTubeUrl(url);
    assert.equal(parsed.videoId, '5GNbiuggXVk', url);
    assert.equal(parsed.watchUrl, 'https://www.youtube.com/watch?v=5GNbiuggXVk');
  }
});

check('youtube lookalikes are not treated as videos', () => {
  assert.equal(parseYouTubeUrl('https://www.youtube.com/watch?v=short').videoId, '');
  assert.equal(parseYouTubeUrl('https://www.youtube.com/feed/subscriptions').videoId, '');
  assert.equal(parseYouTubeUrl('https://notyoutube.example/watch?v=5GNbiuggXVk').videoId, '');
  assert.equal(parseYouTubeUrl('https://youtube.com.evil.example/watch?v=5GNbiuggXVk').videoId, '');
  assert.equal(parseYouTubeUrl('javascript:alert(1)//youtube.com/watch?v=x').videoId, '');
  assert.equal(parseYouTubeUrl('').videoId, '');
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}.`);
