#!/usr/bin/env node
/**
 * FUTURE XY Download Engine - native messaging host.
 *
 * Spawned by Chrome on demand (never a background daemon). Speaks Chrome's native
 * messaging protocol on stdin/stdout: a 4-byte little-endian length followed by that
 * many UTF-8 bytes of JSON.
 *
 *   request  { id, action, params }
 *   response { id, ok: true, data }        or  { id, ok: false, error }
 *   event    { event: 'progress', jobId, ... } / { event: 'done'|'failed', jobId, ... }
 *
 * Design rules
 * ------------
 * - Local only. Nothing is uploaded anywhere, and no URL leaves this computer.
 * - Explicit user action only: the host never starts work on its own.
 * - No credentials: cookies, browser profiles, logins and tokens are never read.
 * - No DRM: encrypted/protected media is refused, not decrypted.
 * - Two download paths: plain HTTP(S) files are fetched directly; platform pages are
 *   handled by the user's own yt-dlp + ffmpeg installation when it exists. This host
 *   contains no site-specific extraction code of its own.
 *
 * Requires Node.js 18+ on PATH (the installer records the absolute path).
 */
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  statSync,
  readdirSync,
  appendFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '1.1.0';
const HOST_NAME = 'com.futurexy.downloader';
const CONFIG_DIR = process.env.FXY_ENGINE_HOME
  ? resolve(process.env.FXY_ENGINE_HOME)
  : join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'FUTURE XY Download Engine');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');
const LOG_PATH = join(CONFIG_DIR, 'engine.log');

const jobs = new Map();

// ------------------------------------------------------------------ plumbing ----

function log(...args) {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${args.map(stripQuery).join(' ')}\n`);
  } catch (error) {
    /* logging must never break the protocol */
  }
}

/** Keep signed query strings and tokens out of the log file. */
function stripQuery(value) {
  return String(value ?? '').replace(/https?:\/\/[^\s?]+\?\S*/g, (match) => `${match.split('?')[0]}?…`);
}

let buffer = Buffer.alloc(0);

function send(payload) {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

function startReading() {
  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      if (length === 0 || length > 64 * 1024 * 1024) {
        log('refusing oversized frame', length);
        process.exit(1);
      }
      if (buffer.length < 4 + length) return;
      const body = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(body.toString('utf8'));
      } catch (error) {
        log('bad json', error.message);
        continue;
      }
      handle(message);
    }
  });
  process.stdin.on('end', () => {
    // Downloads run in detached worker processes, so Chrome closing this port (popup
    // closed, service worker suspended) must not cancel anything.
    process.exit(0);
  });
}

// -------------------------------------------------------------------- config ----

function defaultDownloadDir() {
  const downloads = join(homedir(), 'Downloads');
  return join(existsSync(downloads) ? downloads : homedir(), 'FUTURE XY Downloads');
}

function readConfig() {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    return {
      downloadDir: typeof raw.downloadDir === 'string' && raw.downloadDir ? raw.downloadDir : defaultDownloadDir()
    };
  } catch (error) {
    return { downloadDir: defaultDownloadDir() };
  }
}

function writeConfig(config) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  return config;
}

// --------------------------------------------------------------------- tools ----

/** Folders where the FUTURE XY Windows installer places managed tools. */
function managedBinDirs() {
  const dirs = [];
  if (process.env.FXY_ENGINE_BIN) dirs.push(resolve(process.env.FXY_ENGINE_BIN));
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  dirs.push(join(local, 'FUTURE XY', 'Download Engine', 'bin'));
  return dirs;
}

function whichSync(name) {
  const path = process.env.PATH || '';
  const pathDirs = (process.platform === 'win32' ? path.split(';') : path.split(':')).filter(Boolean);
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  // Managed tools from the installer come first, then the user's PATH.
  for (const dir of [...managedBinDirs(), ...pathDirs]) {
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function detectTools() {
  return {
    ytDlp: whichSync('yt-dlp'),
    ffmpeg: whichSync('ffmpeg'),
    ffprobe: whichSync('ffprobe')
  };
}

/** First line of a tool's version output, or an empty string when it cannot run. */
async function toolVersion(command, args) {
  if (!command) return '';
  const result = await run(command, args, { timeout: 6000 });
  const text = `${result.stdout || ''}\n${result.stderr || ''}`;
  const line = text.split(/\r?\n/).map((entry) => entry.trim()).find(Boolean) || '';
  const ffmpegMatch = line.match(/^ff(?:mpeg|probe) version\s+(\S+)/i);
  if (ffmpegMatch) return ffmpegMatch[1];
  return line.slice(0, 80);
}

function run(command, args, { timeout = 60_000, onLine } = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: String(error.message || error), spawnError: true });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (error) {
        /* ignore */
      }
    }, timeout);

    const consume = (stream, isErr) => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        rest += chunk;
        const lines = rest.split(/\r?\n/);
        rest = lines.pop() || '';
        for (const line of lines) {
          if (isErr) stderr += `${line}\n`;
          else stdout += `${line}\n`;
          if (onLine) {
            try {
              onLine(line, isErr);
            } catch (error) {
              /* ignore listener errors */
            }
          }
        }
        if (stdout.length > 8 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024);
      });
    };
    consume(child.stdout, false);
    consume(child.stderr, true);

    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({ code: -1, stdout, stderr: `${stderr}${error.message}`, spawnError: true });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

// ------------------------------------------------------------------ youtube ----

const YOUTUBE_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com'];

function youtubeId(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (error) {
    return '';
  }
  const host = url.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.some((entry) => host === entry || host.endsWith(`.${entry}`))) return '';
  const parts = url.pathname.split('/').filter(Boolean);
  let id = '';
  if (host === 'youtu.be' || host.endsWith('.youtu.be')) id = parts[0] || '';
  else if (parts[0] === 'watch') id = url.searchParams.get('v') || '';
  else if (['shorts', 'embed', 'live', 'v', 'e'].includes(parts[0])) id = parts[1] || '';
  return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : '';
}

function isYouTube(rawUrl) {
  return Boolean(youtubeId(rawUrl));
}

function formatDuration(seconds) {
  const value = Math.round(Number(seconds) || 0);
  if (!value) return 0;
  return value;
}

function mapFormats(info) {
  const raw = Array.isArray(info.formats) ? info.formats : [];
  const byKey = new Map();

  for (const format of raw) {
    if (!format || typeof format !== 'object') continue;
    const id = String(format.format_id || '');
    if (!id) continue;
    const vcodec = String(format.vcodec || 'none');
    const acodec = String(format.acodec || 'none');
    const isVideo = vcodec !== 'none';
    const isAudio = !isVideo && acodec !== 'none';
    if (!isVideo && !isAudio) continue;
    if (format.ext === 'mhtml') continue;

    const height = Number(format.height) || 0;
    if (isVideo && !height) continue;

    const size = Number(format.filesize) || Number(format.filesize_approx) || 0;
    const key = isVideo ? `v-${height}-${format.ext || 'mp4'}` : `a-${Math.round(Number(format.abr) || 0)}-${format.ext || 'm4a'}`;
    const candidate = {
      id,
      kind: isVideo ? 'video' : 'audio',
      format: String(format.ext || 'mp4'),
      height: isVideo ? height : 0,
      width: isVideo ? Number(format.width) || 0 : 0,
      fps: Number(format.fps) || 0,
      size,
      label: '',
      needsAudio: isVideo && acodec === 'none',
      abr: Number(format.abr) || 0,
      note: String(format.format_note || '')
    };

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, candidate);
      continue;
    }
    // Same height/container: prefer the source that already carries audio, then the
    // larger file, so the list stays honest and short.
    const prefersCandidate =
      (!candidate.needsAudio && existing.needsAudio) ||
      (candidate.needsAudio === existing.needsAudio && candidate.size > existing.size);
    if (prefersCandidate) byKey.set(key, candidate);
  }

  const formats = [...byKey.values()];
  for (const format of formats) {
    if (format.kind === 'audio') {
      const rate = format.abr ? ` · ${Math.round(format.abr)} kbps` : '';
      format.label = `Audio only${rate} · ${format.format.toUpperCase()}`;
    } else {
      const rate = format.fps ? ` ${format.fps}fps` : '';
      format.label = `${format.height}p${rate} · ${format.format.toUpperCase()}${
        format.needsAudio ? ' + merged audio' : ''
      }`;
    }
  }

  formats.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'video' ? -1 : 1;
    return b.height - a.height || a.size - b.size;
  });

  return formats.slice(0, 24);
}

function displayTitle(info) {
  const title = typeof info.title === 'string' ? info.title : '';
  return title.trim().slice(0, 200) || 'YouTube video';
}

// ---------------------------------------------------------------------- probe ----

async function probeYouTube(url, tools) {
  const id = youtubeId(url);
  const watch = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
  const base = {
    platform: 'youtube',
    videoId: id,
    watchUrl: watch,
    title: '',
    channel: '',
    duration: 0,
    thumbnail: id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : '',
    formats: [],
    metadataSource: 'none',
    formatSource: 'none',
    reason: ''
  };

  if (!tools.ytDlp) {
    return { ...base, reason: 'tool-missing' };
  }

  const result = await run(
    tools.ytDlp,
    [
      '--dump-single-json',
      '--no-warnings',
      '--no-playlist',
      '--skip-download',
      '--no-call-home',
      '--no-check-certificates',
      watch
    ],
    { timeout: 90_000 }
  );

  if (result.code !== 0) {
    log('yt-dlp probe failed', result.code, result.stderr.slice(0, 400));
    return {
      ...base,
      reason: 'extract-failed',
      detail: (result.stderr || '').split(/\r?\n/).filter(Boolean).slice(-1)[0] || ''
    };
  }

  let info;
  try {
    info = JSON.parse(result.stdout);
  } catch (error) {
    return { ...base, reason: 'bad-json' };
  }

  return {
    ...base,
    title: displayTitle(info),
    channel: typeof info.channel === 'string' ? info.channel : info.uploader || '',
    duration: formatDuration(info.duration),
    thumbnail: typeof info.thumbnail === 'string' && info.thumbnail ? info.thumbnail : base.thumbnail,
    live: info.is_live === true,
    formats: mapFormats(info),
    metadataSource: 'yt-dlp',
    formatSource: 'yt-dlp',
    reason: info.is_live ? 'live' : ''
  };
}

async function probeDirect(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    let response = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      credentials: 'omit',
      signal: controller.signal
    });
    let type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!response.ok || !type || type === 'application/octet-stream') {
      const second = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
        credentials: 'omit',
        headers: { Range: 'bytes=0-1' },
        signal: controller.signal
      });
      try {
        await second.body?.cancel();
      } catch (error) {
        /* ignore */
      }
      if (second.ok || !response.ok) response = second;
      type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    }
    const contentRange = response.headers.get('content-range') || '';
    const rangeTotal = contentRange.includes('/') ? Number(contentRange.split('/').pop()) : 0;
    const length = Number(response.headers.get('content-length')) || 0;
    const size = Number.isFinite(rangeTotal) && rangeTotal > 0 ? rangeTotal : length;
    const ext = (type.split('/')[1] || extname(new URL(url).pathname).slice(1) || 'mp4').replace(/[^a-z0-9]/gi, '');

    if (!response.ok) {
      return { ok: false, error: `The server answered HTTP ${response.status}.` };
    }
    if (!/^(video|audio)\//.test(type) && !['mp4', 'webm', 'm4v', 'mov', 'ogv', 'ogg', 'mp3', 'm4a'].includes(ext)) {
      return { ok: false, error: 'That address does not return a video or audio file.' };
    }
    return {
      ok: true,
      data: {
        platform: 'direct',
        title: decodeURIComponent((new URL(url).pathname.split('/').pop() || 'video').slice(0, 120)),
        channel: '',
        duration: 0,
        thumbnail: '',
        size: size || 0,
        mime: type,
        formats: [
          {
            id: 'direct',
            kind: /^audio\//.test(type) ? 'audio' : 'video',
            format: ext,
            height: 0,
            width: 0,
            fps: 0,
            size: size || 0,
            label: `Original quality · ${ext.toUpperCase()}`,
            needsAudio: false
          }
        ],
        metadataSource: 'http-headers',
        formatSource: 'http-headers',
        reason: ''
      }
    };
  } catch (error) {
    return { ok: false, error: 'The server could not be reached to read its metadata.' };
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ job store ----

const WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), 'fxy-worker.mjs');
const JOBS_DIR = join(CONFIG_DIR, 'jobs');
const MAX_JOBS = 60;

function ensureJobsDir() {
  mkdirSync(JOBS_DIR, { recursive: true });
  return JOBS_DIR;
}

function jobPath(jobId) {
  return join(JOBS_DIR, `${jobId}.json`);
}

function readJobFile(jobId) {
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(String(jobId || ''))) return null;
  try {
    return JSON.parse(readFileSync(jobPath(jobId), 'utf8'));
  } catch (error) {
    return null;
  }
}

function writeJobFile(job) {
  ensureJobsDir();
  const path = jobPath(job.jobId);
  const temp = `${path}.${process.pid}.tmp`;
  const payload = JSON.stringify(job, null, 2);
  try {
    writeFileSync(temp, payload, 'utf8');
    renameSync(temp, path);
  } catch (error) {
    writeFileSync(path, payload, 'utf8');
  }
  return job;
}

function fileExists(path) {
  try {
    return statSync(path).isFile();
  } catch (error) {
    return false;
  }
}

/** The shape the extension consumes; internal spec/temp details stay on disk. */
function publicJob(job) {
  return {
    jobId: job.jobId,
    title: job.title || '',
    url: job.url || '',
    quality: job.quality || '',
    format: job.format || '',
    engine: job.engine || '',
    status: job.status || 'queued',
    stage: job.stage || '',
    percent: Number(job.percent) || 0,
    speed: Number(job.speed) || 0,
    eta: Number(job.eta) || 0,
    bytesReceived: Number(job.bytesReceived) || 0,
    totalBytes: Number(job.totalBytes) || 0,
    fileSize: Number(job.fileSize) || 0,
    outputFilename: job.outputFilename || '',
    outputFolder: job.outputFolder || '',
    finalPath: job.finalPath || '',
    exists: job.finalPath ? fileExists(job.finalPath) : false,
    error: job.error || '',
    startedAt: Number(job.startedAt) || 0,
    updatedAt: Number(job.updatedAt) || 0,
    finishedAt: Number(job.finishedAt) || 0
  };
}

function listJobs(limit = MAX_JOBS) {
  ensureJobsDir();
  let names = [];
  try {
    names = readdirSync(JOBS_DIR).filter((name) => name.endsWith('.json'));
  } catch (error) {
    names = [];
  }
  const jobs = [];
  for (const name of names) {
    const job = readJobFile(name.replace(/\.json$/, ''));
    if (job && job.jobId) jobs.push(publicJob(job));
  }
  jobs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return jobs.slice(0, Math.max(1, Math.min(MAX_JOBS, Number(limit) || MAX_JOBS)));
}

const ACTIVE_STATUSES = new Set(['queued', 'downloading', 'processing', 'merging', 'starting']);

function activeJobForSpec(url, formatId) {
  ensureJobsDir();
  let names = [];
  try {
    names = readdirSync(JOBS_DIR).filter((name) => name.endsWith('.json'));
  } catch (error) {
    names = [];
  }
  for (const name of names) {
    const job = readJobFile(name.replace(/\.json$/, ''));
    if (!job || !ACTIVE_STATUSES.has(job.status)) continue;
    if (String(job.url || '') !== String(url || '')) continue;
    if (String(job.spec?.formatId || '') !== String(formatId || '')) continue;
    return publicJob(job);
  }
  return null;
}

function ensureWritableDir(dir) {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.fxy-write-test-${process.pid}`);
    writeFileSync(probe, 'ok', 'utf8');
    rmSync(probe, { force: true });
    return { ok: true };
  } catch (error) {
    const code = String(error?.code || '');
    if (code === 'ENOSPC') {
      return { ok: false, error: 'There is not enough free disk space in the download folder.' };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, error: 'Windows refused to write to the download folder. Choose another folder.' };
    }
    return {
      ok: false,
      error: `The folder "${dir}" is not available. Choose another download location.`
    };
  }
}

/**
 * Launch the worker as its own detached process so it keeps running when Chrome
 * closes this host — that is what makes a download survive closing the popup.
 */
function startWorker(jobId) {
  const child = spawn(process.execPath, [WORKER_PATH, jobId], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: dirname(WORKER_PATH)
  });
  child.unref();
  return child.pid;
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function killTree(pid) {
  if (!pid) return;
  try {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch (error) {
    /* already gone */
  }
}

function removeTempFor(job) {
  try {
    if (job?.tempDir) rmSync(job.tempDir, { recursive: true, force: true });
  } catch (error) {
    /* ignore */
  }
  try {
    const dir = job?.outputFolder || readConfig().downloadDir;
    rmSync(join(dir, `.fxy-${job?.jobId}.part`), { force: true });
  } catch (error) {
    /* ignore */
  }
}

async function cancelJob(jobId) {
  const job = readJobFile(jobId);
  if (!job) return { cancelled: false, reason: 'not-found' };
  if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') {
    return { cancelled: false, reason: 'finished', job: publicJob(job) };
  }

  ensureJobsDir();
  writeFileSync(join(JOBS_DIR, `${jobId}.cancel`), String(Date.now()), 'utf8');

  for (let attempt = 0; attempt < 14; attempt += 1) {
    await sleep(250);
    const current = readJobFile(jobId);
    if (current && current.status === 'cancelled') {
      removeTempFor(current);
      return { cancelled: true, job: publicJob(current) };
    }
  }

  // The worker did not react (hung tool, cold start). Stop the process tree and
  // finalise the job here so the UI never shows a download that is still running.
  if (job.pid) killTree(job.pid);
  await sleep(300);
  const current = readJobFile(jobId) || job;
  removeTempFor(current);
  const updated = {
    ...current,
    status: 'cancelled',
    stage: 'Cancelled',
    error: 'cancelled',
    speed: 0,
    eta: 0,
    pid: 0,
    updatedAt: Date.now(),
    finishedAt: Date.now()
  };
  writeJobFile(updated);
  return { cancelled: true, job: publicJob(updated) };
}

function isKnownDownloadPath(path) {
  let target;
  try {
    target = resolve(path);
  } catch (error) {
    return false;
  }
  if (!existsSync(target)) return false;
  const cfg = readConfig();
  const dir = resolve(cfg.downloadDir);
  if (target.toLowerCase() === dir.toLowerCase() || target.toLowerCase().startsWith(`${dir.toLowerCase()}\\`)) {
    return true;
  }
  // Older jobs keep working after the folder setting changes.
  return listJobs(MAX_JOBS).some((job) => job.finalPath && resolve(job.finalPath).toLowerCase() === target.toLowerCase());
}

function revealPath(path, mode) {
  const target = resolve(path);
  if (!isKnownDownloadPath(target)) {
    return { ok: false, error: 'That file is not part of a FUTURE XY download on this computer.' };
  }
  try {
    // "open file" hands the file to Windows' default player; "show folder" opens
    // Explorer with the file selected. Neither runs anything from the page.
    let child;
    if (mode === 'folder') {
      child = spawn('explorer.exe', [`/select,${target}`], { detached: true, stdio: 'ignore' });
    } else {
      // The path travels in an environment variable, so shell characters in a
      // downloaded file name can never become code. No cmd.exe is involved.
      child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          'Start-Process -LiteralPath $env:FXY_OPEN_PATH'
        ],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: { ...process.env, FXY_OPEN_PATH: target }
        }
      );
    }
    child.unref();
  } catch (error) {
    return { ok: false, error: 'Windows could not open that path.' };
  }
  return { ok: true, path: target, mode };
}

// --------------------------------------------------------------------- actions ----

async function handle(message) {
  if (!message || typeof message !== 'object') return;
  const id = message.id;
  const action = message.action;
  const params = message.params && typeof message.params === 'object' ? message.params : {};

  const reply = (data) => send({ id, ok: true, data, error: null });
  const fail = (error) => send({ id, ok: false, data: null, error: String(error || 'Unknown error') });

  try {
    if (action === 'ping') {
      const tools = detectTools();
      const [ytDlpVersion, ffmpegVersion, ffprobeVersion] = await Promise.all([
        toolVersion(tools.ytDlp, ['--version']),
        toolVersion(tools.ffmpeg, ['-version']),
        toolVersion(tools.ffprobe, ['-version'])
      ]);
      ensureJobsDir();
      const config = readConfig();
      const canYouTube = Boolean(tools.ytDlp && ytDlpVersion);
      const canMerge = Boolean(tools.ffmpeg && tools.ffprobe && ffmpegVersion && ffprobeVersion);
      reply({
        host: HOST_NAME,
        version: VERSION,
        node: process.version,
        platform: process.platform,
        downloadDir: config.downloadDir,
        defaultDir: defaultDownloadDir(),
        jobsDir: JOBS_DIR,
        tools: {
          ytDlp: tools.ytDlp || '',
          ffmpeg: tools.ffmpeg || '',
          ffprobe: tools.ffprobe || ''
        },
        components: {
          node: { available: true, version: process.version, path: process.execPath },
          ytDlp: { available: canYouTube, version: ytDlpVersion, path: tools.ytDlp || '' },
          ffmpeg: { available: Boolean(ffmpegVersion), version: ffmpegVersion, path: tools.ffmpeg || '' },
          ffprobe: { available: Boolean(ffprobeVersion), version: ffprobeVersion, path: tools.ffprobe || '' }
        },
        ready: canYouTube && canMerge,
        canYouTube,
        canMerge,
        managedBin: managedBinDirs()[0]
      });
      return;
    }

    if (action === 'setDir') {
      const dir = String(params.dir || '').trim();
      if (!dir || !/^[A-Za-z]:\\|^\\\\|^\//.test(dir)) {
        fail('Choose an absolute folder path.');
        return;
      }
      const check = ensureWritableDir(dir);
      if (!check.ok) {
        fail(check.error);
        return;
      }
      const config = readConfig();
      writeConfig({ ...config, downloadDir: dir });
      reply({ downloadDir: dir });
      return;
    }

    if (action === 'chooseDir') {
      if (process.platform !== 'win32') {
        fail('The folder picker is only available on Windows.');
        return;
      }
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
        '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$dialog.Description = "Choose where FUTURE XY saves downloads"',
        '$dialog.ShowNewFolderButton = $true',
        'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }'
      ].join('; ');
      const result = await run('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { timeout: 180_000 });
      const chosen = (result.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
      if (!chosen) {
        fail('No folder was chosen.');
        return;
      }
      const check = ensureWritableDir(chosen);
      if (!check.ok) {
        fail(check.error);
        return;
      }
      const config = readConfig();
      writeConfig({ ...config, downloadDir: chosen });
      reply({ downloadDir: chosen });
      return;
    }

    if (action === 'probe') {
      const url = String(params.url || '');
      if (!/^https?:\/\//i.test(url)) {
        fail('Only http and https links can be inspected.');
        return;
      }
      const tools = detectTools();
      if (isYouTube(url)) {
        const result = await probeYouTube(url, tools);
        reply(result);
        return;
      }
      const direct = await probeDirect(url);
      if (!direct.ok) {
        fail(direct.error);
        return;
      }
      reply(direct.data);
      return;
    }

    if (action === 'download') {
      const url = String(params.url || '');
      if (!/^https?:\/\//i.test(url)) {
        fail('Only http and https links can be downloaded.');
        return;
      }

      const config = readConfig();
      const dirCheck = ensureWritableDir(config.downloadDir);
      if (!dirCheck.ok) {
        fail(dirCheck.error);
        return;
      }

      const formatId = String(params.formatId || 'best');
      if (!/^[A-Za-z0-9._+-]{1,40}$/.test(formatId)) {
        fail('Choose a valid format before downloading.');
        return;
      }
      const existing = activeJobForSpec(url, formatId);
      if (existing) {
        reply({ jobId: existing.jobId, folder: config.downloadDir, duplicate: true });
        return;
      }

      if (listJobs(MAX_JOBS).filter((job) => ACTIVE_STATUSES.has(job.status)).length >= 3) {
        fail('FUTURE XY is already downloading three files. Wait for one to finish.');
        return;
      }

      const jobId = /^[A-Za-z0-9_-]{8,80}$/.test(String(params.jobId || ''))
        ? String(params.jobId)
        : `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const platform = params.platform === 'youtube' || isYouTube(url) ? 'youtube' : 'direct';
      const tools = detectTools();

      if (platform === 'youtube' && !tools.ytDlp) {
        fail('yt-dlp is not installed on this computer, so YouTube videos cannot be saved. Run the FUTURE XY Windows installer, then try again.');
        return;
      }

      // Merging needs both ffmpeg and ffprobe. Without ffprobe the worker gets no
      // ffmpeg path, so it refuses a merged format honestly instead of failing late.
      const jobTools = {
        ytDlp: tools.ytDlp || '',
        ffmpeg: tools.ffmpeg && tools.ffprobe ? tools.ffmpeg : ''
      };

      const job = {
        jobId,
        title: String(params.title || '').slice(0, 200),
        url,
        quality: String(params.formatLabel || params.formatId || ''),
        format: String(params.ext || '').toLowerCase(),
        engine: platform === 'youtube' ? 'yt-dlp' : 'http',
        status: 'queued',
        stage: 'Queued',
        percent: 0,
        speed: 0,
        eta: 0,
        bytesReceived: 0,
        totalBytes: 0,
        fileSize: 0,
        outputFolder: config.downloadDir,
        outputFilename: '',
        finalPath: '',
        error: '',
        pid: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        finishedAt: 0,
        spec: {
          url,
          title: String(params.title || ''),
          filename: String(params.filename || params.title || ''),
          ext: String(params.ext || 'mp4'),
          formatId,
          needsAudio: params.needsAudio === true,
          platform,
          tools: jobTools
        }
      };
      writeJobFile(job);

      try {
        job.pid = startWorker(jobId);
        writeJobFile(job);
      } catch (error) {
        fail(`The download worker could not be started: ${error?.message || error}`);
        return;
      }

      log('job started', jobId, platform, url);
      reply({ jobId, folder: config.downloadDir, engine: job.engine, duplicate: false });
      return;
    }

    if (action === 'jobs') {
      reply({ items: listJobs(params.limit || MAX_JOBS) });
      return;
    }

    if (action === 'job') {
      const job = readJobFile(String(params.jobId || ''));
      if (!job) {
        fail('That download is no longer known. Its job file was removed.');
        return;
      }
      reply(publicJob(job));
      return;
    }

    if (action === 'retry') {
      const old = readJobFile(String(params.jobId || ''));
      if (!old) {
        fail('That download is no longer known, so it cannot be retried.');
        return;
      }
      if (ACTIVE_STATUSES.has(old.status)) {
        fail('That download is still running.');
        return;
      }
      const config = readConfig();
      const dirCheck = ensureWritableDir(config.downloadDir);
      if (!dirCheck.ok) {
        fail(dirCheck.error);
        return;
      }
      const jobId = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const job = {
        ...old,
        jobId,
        status: 'queued',
        stage: 'Queued',
        percent: 0,
        speed: 0,
        eta: 0,
        bytesReceived: 0,
        totalBytes: 0,
        fileSize: 0,
        outputFolder: config.downloadDir,
        outputFilename: '',
        finalPath: '',
        error: '',
        pid: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        finishedAt: 0
      };
      const retryTools = detectTools();
      job.spec = {
        ...(old.spec || {}),
        tools: {
          ytDlp: retryTools.ytDlp || '',
          ffmpeg: retryTools.ffmpeg && retryTools.ffprobe ? retryTools.ffmpeg : ''
        }
      };
      writeJobFile(job);
      try {
        job.pid = startWorker(jobId);
        writeJobFile(job);
      } catch (error) {
        fail(`The download worker could not be started: ${error?.message || error}`);
        return;
      }
      reply({ jobId, folder: config.downloadDir, duplicate: false });
      return;
    }

    if (action === 'cancel') {
      const result = await cancelJob(String(params.jobId || ''));
      if (!result.cancelled && result.reason === 'not-found') {
        fail('That download is no longer known.');
        return;
      }
      reply(result);
      return;
    }

    if (action === 'openFile') {
      const result = revealPath(String(params.path || ''), 'file');
      if (!result.ok) {
        fail(result.error);
        return;
      }
      reply(result);
      return;
    }

    if (action === 'openFolder') {
      const result = revealPath(String(params.path || ''), 'folder');
      if (!result.ok) {
        fail(result.error);
        return;
      }
      reply(result);
      return;
    }

    if (action === 'shutdown') {
      // Deliberately does not touch running downloads: they are separate processes.
      reply({ stopped: true });
      setTimeout(() => process.exit(0), 50);
      return;
    }

    fail(`Unknown action: ${action}`);
  } catch (error) {
    log('action failed', action, error?.message || error);
    fail(error?.message || 'The engine failed to complete that request.');
  }
}

mkdirSync(CONFIG_DIR, { recursive: true });
log(`engine ${VERSION} started, node ${process.version}`);
startReading();
