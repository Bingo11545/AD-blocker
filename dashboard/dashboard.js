/**
 * Dashboard controller: renders only what is stored locally.
 */
import { sendMessage, formatNumber, timeAgo, escapeHtml } from '../utils/messaging.js';

const FXY = globalThis.FXY;
if (!FXY) {
  throw new Error('FUTURE XY constants missing (utils/constants.js did not load).');
}
const MSG = FXY.MSG;

const ui = {
  status: document.getElementById('globalStatus'),
  heroTitle: document.getElementById('heroTitle'),
  heroSub: document.getElementById('heroSub'),
  totalBlocked: document.getElementById('totalBlocked'),
  todayBlocked: document.getElementById('todayBlocked'),
  statAds: document.getElementById('statAds'),
  statTrackers: document.getElementById('statTrackers'),
  statPopups: document.getElementById('statPopups'),
  statRedirects: document.getElementById('statRedirects'),
  statCosmetic: document.getElementById('statCosmetic'),
  statSites: document.getElementById('statSites'),
  weekTotal: document.getElementById('weekTotal'),
  monthTotal: document.getElementById('monthTotal'),
  topDomains: document.getElementById('topDomains').querySelector('tbody'),
  activity: document.getElementById('siteActivity').querySelector('tbody'),
  details: document.getElementById('protectionDetails'),
  notice: document.getElementById('notice'),
  chart: document.getElementById('activityChart'),
  updateLists: document.getElementById('updateLists'),
  clearActivity: document.getElementById('clearActivity'),
  clearAll: document.getElementById('clearAll'),
  toast: document.getElementById('toast')
};

let data = null;
let toastTimer = null;

const CATEGORIES = ['ads', 'trackers', 'popups', 'redirects', 'cosmetic'];

function toast(message, kind = '') {
  ui.toast.textContent = message;
  ui.toast.className = `toast show ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.className = 'toast';
  }, 3400);
}

function sumEntry(entry) {
  if (!entry) return 0;
  return CATEGORIES.reduce((total, key) => total + (Number(entry[key]) || 0), 0);
}

function dayKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function setNotice(message, isError) {
  if (!message) {
    ui.notice.classList.add('hidden');
    ui.notice.textContent = '';
    return;
  }
  ui.notice.textContent = message;
  ui.notice.classList.toggle('error', Boolean(isError));
  ui.notice.classList.remove('hidden');
}

function renderHero() {
  const { settings } = data;
  ui.status.textContent = settings.enabled ? 'Active' : 'Disabled';
  ui.status.className = `pill ${settings.enabled ? 'ok' : 'off'}`;

  const mode = FXY.PROTECTION_MODES[settings.protectionMode] || FXY.PROTECTION_MODES.balanced;
  ui.heroTitle.textContent = settings.enabled
    ? `${mode.label} protection active`
    : 'Protection is switched off';
  const active = [];
  if (settings.adsBlocking) active.push('ads');
  if (settings.trackerBlocking) active.push('trackers');
  if (settings.thirdPartyBlocking) active.push('third-party requests');
  if (settings.redirectProtection) active.push('redirects');
  if (settings.popupBlocking) active.push('pop-ups');
  if (settings.cosmeticFiltering) active.push('cosmetic hiding');
  ui.heroSub.textContent = settings.enabled
    ? `Blocking ${active.join(', ') || 'nothing'}. ${settings.allowlist.length} website${
        settings.allowlist.length === 1 ? '' : 's'
      } allowlisted.`
    : 'No rules are applied while the extension is disabled.';
}

function renderStats() {
  const { stats } = data;
  const total = stats.total || {};
  ui.totalBlocked.textContent = formatNumber(sumEntry(total));
  const todayKey = dayKey(new Date());
  const today = stats.daily[todayKey] || {};
  ui.todayBlocked.textContent = formatNumber(sumEntry(today));

  ui.statAds.textContent = formatNumber(total.ads || 0);
  ui.statTrackers.textContent = formatNumber(total.trackers || 0);
  ui.statPopups.textContent = formatNumber(total.popups || 0);
  ui.statRedirects.textContent = formatNumber(total.redirects || 0);
  ui.statCosmetic.textContent = formatNumber(total.cosmetic || 0);
  ui.statSites.textContent = formatNumber(Object.keys(stats.domains).length);

  let week = 0;
  let month = 0;
  for (let index = 0; index < 30; index += 1) {
    const date = new Date();
    date.setDate(date.getDate() - index);
    const bucket = stats.daily[dayKey(date)];
    const value = sumEntry(bucket);
    month += value;
    if (index < 7) week += value;
  }
  ui.weekTotal.textContent = formatNumber(week);
  ui.monthTotal.textContent = formatNumber(month);
}

function renderChart() {
  const canvas = ui.chart;
  const context = canvas.getContext('2d');
  if (!context) return;

  const days = [];
  for (let index = 13; index >= 0; index -= 1) {
    const date = new Date();
    date.setDate(date.getDate() - index);
    const bucket = data.stats.daily[dayKey(date)] || {};
    days.push({ date, value: sumEntry(bucket) });
  }

  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const width = Math.max(320, rect.width);
  const height = Math.max(180, rect.height || 220);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);

  const padding = { top: 14, right: 8, bottom: 26, left: 8 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const max = Math.max(1, ...days.map((day) => day.value));
  const step = plotWidth / days.length;
  const barWidth = Math.min(26, step * 0.55);

  context.strokeStyle = 'rgba(32, 50, 73, 0.7)';
  context.lineWidth = 1;
  const gridLines = 4;
  for (let line = 0; line <= gridLines; line += 1) {
    const y = padding.top + (plotHeight / gridLines) * line;
    context.beginPath();
    context.moveTo(padding.left, y);
    context.lineTo(width - padding.right, y);
    context.stroke();
  }

  context.font = '10px "Segoe UI", system-ui, sans-serif';
  context.textAlign = 'center';

  days.forEach((day, index) => {
    const x = padding.left + step * index + step / 2;
    const barHeight = day.value ? Math.max(3, (day.value / max) * plotHeight) : 0;
    const y = padding.top + plotHeight - barHeight;

    const gradient = context.createLinearGradient(0, y, 0, padding.top + plotHeight);
    gradient.addColorStop(0, 'rgba(46, 242, 155, 0.95)');
    gradient.addColorStop(1, 'rgba(26, 210, 136, 0.25)');

    if (barHeight) {
      context.fillStyle = gradient;
      const radius = Math.min(5, barWidth / 2);
      context.beginPath();
      context.moveTo(x - barWidth / 2, padding.top + plotHeight);
      context.lineTo(x - barWidth / 2, y + radius);
      context.quadraticCurveTo(x - barWidth / 2, y, x - barWidth / 2 + radius, y);
      context.lineTo(x + barWidth / 2 - radius, y);
      context.quadraticCurveTo(x + barWidth / 2, y, x + barWidth / 2, y + radius);
      context.lineTo(x + barWidth / 2, padding.top + plotHeight);
      context.closePath();
      context.fill();
    }

    context.fillStyle = 'rgba(99, 121, 154, 0.9)';
    const label = `${day.date.getDate()}/${day.date.getMonth() + 1}`;
    context.fillText(label, x, height - 8);

    if (day.value) {
      context.fillStyle = 'rgba(233, 242, 255, 0.82)';
      context.fillText(formatNumber(day.value), x, y - 5);
    }
  });
}

function renderDomains() {
  const entries = Object.entries(data.stats.domains)
    .map(([domain, entry]) => ({
      domain,
      total: sumEntry(entry),
      lastSeen: entry.lastSeen || 0
    }))
    .filter((entry) => entry.total > 0)
    .sort((a, b) => b.total - a.total);

  const max = entries.length ? entries[0].total : 1;

  ui.topDomains.innerHTML = entries.length
    ? entries
        .slice(0, 10)
        .map((entry) => {
          const share = Math.max(4, Math.round((entry.total / max) * 100));
          return `<tr><td title="${escapeHtml(entry.domain)}">${escapeHtml(entry.domain)}</td>
            <td class="num">${formatNumber(entry.total)}<span class="bar"><i style="width:${share}%"></i></span></td>
            <td class="num">${Math.round((entry.total / (sumEntry(data.stats.total) || entry.total)) * 100)}%</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="3" class="empty">No blocking activity recorded yet.</td></tr>';

  const allowlist = data.settings.allowlist;
  const isAllowlisted = (domain) =>
    allowlist.some((entry) => domain === entry || domain.endsWith(`.${entry}`));
  const temp = data.settings.tempDisabled || {};

  ui.activity.innerHTML = entries.length
    ? entries
        .slice(0, 30)
        .map((entry) => {
          let status = '<span class="pill ok">Protected</span>';
          if (!data.settings.enabled) status = '<span class="pill off">Off</span>';
          else if (isAllowlisted(entry.domain)) status = '<span class="pill warn">Allowlisted</span>';
          else if (temp[entry.domain] && temp[entry.domain] > Date.now()) {
            status = '<span class="pill warn">Paused</span>';
          }
          return `<tr><td title="${escapeHtml(entry.domain)}">${escapeHtml(entry.domain)}</td>
            <td class="num">${formatNumber(entry.total)}</td>
            <td>${escapeHtml(timeAgo(entry.lastSeen))}</td>
            <td>${status}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="4" class="empty">No websites recorded yet.</td></tr>';
}

function renderDetails() {
  const { status, settings, availability, listInfo } = data;
  const remoteLists = settings.filterLists.filter((list) => list.enabled);
  const items = [];

  items.push([
    'Blocking engine',
    settings.enabled
      ? `<b class="ok">Active · ${status.enabledRulesets?.length || 0} rulesets</b>`
      : '<b class="bad">Disabled</b>'
  ]);
  items.push(['Dynamic rules loaded', `<b>${formatNumber(status.dynamicRules || 0)}</b>`]);
  items.push(['Custom rules compiled', `<b>${formatNumber(status.customRuleCount || 0)}</b>`]);
  items.push([
    'Remote list rules',
    `<b>${formatNumber(status.remoteRuleCount || 0)}</b>`
  ]);
  items.push([
    'Request counters',
    availability && availability.ok !== false
      ? '<b class="ok">Available</b>'
      : '<b class="warn">Unavailable in this Chrome build</b>'
  ]);
  items.push([
    'Allowlisted websites',
    `<b>${formatNumber(settings.allowlist.length)}</b>`
  ]);
  items.push([
    'Temporarily paused',
    `<b>${formatNumber(Object.keys(settings.tempDisabled || {}).length)}</b>`
  ]);
  items.push([
    'Last filter update',
    `<b>${settings.lastListUpdate ? escapeHtml(timeAgo(settings.lastListUpdate)) : 'never'}</b>`
  ]);

  for (const list of remoteLists) {
    const info = listInfo && listInfo[list.id];
    if (!info) {
      items.push([escapeHtml(list.name), '<b class="warn">not downloaded yet</b>']);
      continue;
    }
    if (info.error) {
      items.push([
        escapeHtml(list.name),
        `<b class="bad">${formatNumber(info.rules || 0)} rules · ${escapeHtml(info.error)}</b>`
      ]);
    } else {
      items.push([
        escapeHtml(list.name),
        `<b>${formatNumber(info.rules || 0)} rules · ${escapeHtml(timeAgo(info.updatedAt))}</b>`
      ]);
    }
  }

  ui.details.innerHTML = items
    .map(([label, value]) => `<li><span>${label}</span>${value}</li>`)
    .join('');
}

function renderNotice() {
  const messages = [];
  let error = false;
  const status = data.status || {};
  if (data.availability && data.availability.ok === false) {
    messages.push(
      `Chrome did not expose request match data (${data.availability.error || 'permission unavailable'}), so ad, tracker and redirect request counters are not updated. Pop-up and element counts still work.`
    );
    error = true;
  }
  for (const message of status.errors || []) {
    messages.push(message);
    error = true;
  }
  for (const message of status.warnings || []) {
    messages.push(message);
  }
  for (const message of status.listErrors || []) {
    messages.push(message);
  }
  setNotice(messages.join(' '), error);
}

function renderAll() {
  if (!data) return;
  renderHero();
  renderStats();
  renderChart();
  renderDomains();
  renderDetails();
  renderNotice();
}

async function load() {
  if (!globalThis.chrome || !chrome.runtime || !chrome.runtime.id) {
    ui.heroTitle.textContent = 'Extension context unavailable';
    ui.heroSub.textContent = 'Open this page from the installed FUTURE XY AdBlocker extension.';
    return;
  }
  try {
    data = await sendMessage(MSG.GET_STATE, { scope: 'full' });
    renderAll();
  } catch (error) {
    setNotice(error.message || 'Could not read local statistics.', true);
  }
}

ui.updateLists.addEventListener('click', async () => {
  ui.updateLists.disabled = true;
  ui.updateLists.textContent = 'Updating…';
  try {
    const summary = await sendMessage(MSG.UPDATE_LISTS, {}, { timeout: 120_000 });
    const bits = [`${summary.updated} list(s) updated`];
    if (summary.rules) bits.push(`${formatNumber(summary.rules)} rules`);
    if (summary.failed) bits.push(`${summary.failed} failed`);
    toast(bits.join(' · '), summary.failed ? 'error' : 'ok');
    await load();
  } catch (error) {
    toast(error.message || 'Filter update failed.', 'error');
  } finally {
    ui.updateLists.disabled = false;
    ui.updateLists.textContent = 'Update filter lists';
  }
});

ui.clearActivity.addEventListener('click', async () => {
  try {
    await sendMessage(MSG.CLEAR_STATS, { scope: 'activity' });
    toast('Website activity cleared', 'ok');
    await load();
  } catch (error) {
    toast(error.message || 'Could not clear activity.', 'error');
  }
});

ui.clearAll.addEventListener('click', async () => {
  if (!window.confirm('Reset all locally stored statistics? Settings and custom rules are kept.')) {
    return;
  }
  try {
    await sendMessage(MSG.CLEAR_STATS, { scope: 'all' });
    toast('Statistics reset', 'ok');
    await load();
  } catch (error) {
    toast(error.message || 'Could not reset statistics.', 'error');
  }
});

let resizeTimer = null;
window.addEventListener('resize', () => {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (data) renderChart();
  }, 120);
});

load();
