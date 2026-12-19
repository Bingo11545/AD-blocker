#!/usr/bin/env node
/**
 * FUTURE XY Download Worker - one independent Windows process per download job.
 *
 * The native messaging host (fxy-engine.mjs) only *starts* this worker and returns.
 * Chrome tears the host down as soon as the extension port closes (popup closed,
 * MV3 service worker suspended), so nothing that must keep running may live in the
 * host process. This worker is spawned detached with no piped stdio, which means it
 * survives the host, the popup and the extension entirely.
 *
 *   node fxy-worker.mjs <jobId>
 *
 * Job state is the file `%APPDATA%\FUTURE XY Download Engine\jobs\<jobId>.json`.
 * Any later host instance (a fresh popup, a browser restart) reads that file, so
 * progress and history are restored without the extension holding anything open.
 * Cancellation is a flag file `<jobId>.cancel`, written by the host.
 *
 * Security: URLs are http(s) only, output paths are built by this program inside the
 * configured download folder, and yt-dlp/ffmpeg are launched with a fixed argument
 * list (never a shell, never text from the page).
 */
import { spawn } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  readdirSync,
  statSync,
  appendFileSync,
  unlinkSync
} from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, extname, dirname, resolve } from 'node:path';

const CONFIG_DIR = process.env.FXY_ENGINE_HOME
  ? resolve(process.env.FXY_ENGINE_HOME)
  : join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'FUTURE XY Download Engine');
const JOBS_DIR = join(CONFIG_DIR, 'jobs');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');
const LOG_PATH = join(CONFIG_DIR, 'engine.log');

const jobId = String(process.argv[2] || '');
if (!/^[A-Za-z0-9_-]{4,80}$/.test(jobId)) {
  process.exit(2);
}

const JOB_PATH = join(JOBS_DIR, `${jobId}.json`);
const CANCEL_PATH = join(JOBS_DIR, `${jobId}.cancel`);

function log(...args) {
  try {
    const text = args
      .map((value) => String(value ?? '').replace(/https?:\/\/[^\s?]+\?\S*/g, (match) => `${match.split('?')[0]}?…`))
      .join(' ');
    mkdirSync(CONFIG_DIR, { recursive: true });
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] worker ${jobId} ${text}\n`);
  } catch (error) {
    /* logging must never break the download */
  }
}

function readJob() {
  try {
    return JSON.parse(readFileSync(JOB_PATH, 'utf8'));
  } catch (error) {
    return null;
  }
}

function writeJob(job) {
  const payload = JSON.stringify(job, null, 2);
  const temp = `${JOB_PATH}.${process.pid}.tmp`;
  try {
    mkdirSync(JOBS_DIR, { recursive: true });
    writeFileSync(temp, payload, 'utf8');
    renameSync(temp, JOB_PATH);
  } catch (error) {
    try {
      writeFileSync(JOB_PATH, payload, 'utf8');
    } catch (inner) {
      log('could not write job file', inner.message);
    }
  }
  return job;
}

const job = readJob();
if (!job || !job.spec) {
  log('no job spec, exiting');
  process.exit(2);
}

job.status = 'downloading';
job.pid = process.pid;
job.updatedAt = Date.now();
if (!job.startedAt) job.startedAt = Date.now();
writeJob(job);

let cancelled = false;
let child = null;
let activeStream = null;
let lastFlush = 0;

function patch(values, force = false) {
  Object.assign(job, values, { updatedAt: Date.now() });
  const now = Date.now();
  if (force || now - lastFlush >= 400) {
    lastFlush = now;
    writeJob(job);
  }
}

function finish(status, values = {}) {
  job.status = status;
  job.pid = 0;
  job.updatedAt = Date.now();
  job.finishedAt = Date.now();
  if (status !== 'failed') job.error = job.error || '';
  writeJob(job);
  log('finished', status, job.finalPath || job.error || '');
  try {
    unlinkSync(CANCEL_PATH);
  } catch (error) {
    /* nothing to clean */
  }
  process.exit(status === 'completed' ? 0 : status === 'cancelled' ? 3 : 1);
}

function isCancelRequested() {
  return cancelled || existsSync(CANCEL_PATH);
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch (error) {
    /* process already gone */
  }
}

const cancelWatch = setInterval(() => {
  if (!isCancelRequested()) return;
  cancelled = true;
  log('cancel requested');
  try {
    activeStream?.destroy();
  } catch (error) {
    /* ignore */
  }
  if (child) killTree(child.pid);
}, 400);

// -------------------------------------------------------------------- config ----

function readConfig() {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    if (typeof raw.downloadDir === 'string' && raw.downloadDir) return raw;
  } catch (error) {
    /* fall through to the default */
  }
  const downloads = join(homedir(), 'Downloads');
  return { downloadDir: join(existsSync(downloads) ? downloads : homedir(), 'FUTURE XY Downloads') };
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
    if (code === 'ENOSPC') return { ok: false, error: 'There is not enough free disk space in the download folder.' };
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, error: 'Windows refused to write to the download folder. Choose another folder.' };
    }
    return {
      ok: false,
      error: `The download folder "${dir}" is not available. Choose another folder in FUTURE XY.`
    };
  }
}

function sanitizeName(value, fallback = 'video') {
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .slice(0, 120);
  return cleaned || fallback;
}

function uniquePath(dir, base, ext) {
  const safeExt = ext ? `.${String(ext).replace(/[^a-z0-9]/gi, '')}` : '';
  const safeBase = sanitizeName(base, 'video');
  let candidate = join(dir, `${safeBase}${safeExt}`);
  let counter = 1;
  while (existsSync(candidate)) {
    candidate = join(dir, `${safeBase} (${counter})${safeExt}`);
    counter += 1;
  }
  return candidate;
}

function cleanupPath(path) {
  try {
    if (path && existsSync(path)) rmSync(path, { recursive: true, force: true });
  } catch (error) {
    log('could not remove temporary path', path, error.message);
  }
}

function describeFsError(error) {
  const code = String(error?.code || '');
  const cause = String(error?.cause?.code || '').toUpperCase();
  const text = String(error?.message || error || '');
  if (code === 'ENOSPC' || /no space left/i.test(text)) return 'There is not enough free disk space to finish the download.';
  if (code === 'EACCES' || code === 'EPERM') return 'Windows refused to write the file. Try choosing another download folder.';
  if (code === 'ENOENT') return 'The download folder disappeared while downloading. Choose another folder and retry.';
  if (/cancelled/i.test(text)) return 'cancelled';
  if (
    /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|socket hang up/i.test(`${text} ${cause}`) ||
    ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT'].includes(cause)
  ) {
    return 'The server could not be reached. Check the link and your internet connection.';
  }
  if (/terminated|aborted|premature close|other side closed/i.test(text)) {
    return 'The network connection stopped before the download finished. Check your connection and try again.';
  }
  return text.slice(0, 300) || 'The download failed.';
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    return [];
  }
}

function statSafe(path) {
  try {
    return statSync(path);
  } catch (error) {
    return null;
  }
}

// ------------------------------------------------------------- direct (http) ----

async function downloadDirect(config) {
  const dir = config.downloadDir;
  const spec = job.spec;
  const ext = String(spec.ext || 'mp4').replace(/[^a-z0-9]/gi, '') || 'mp4';
  const base = sanitizeName(spec.filename || spec.title || 'video');
  const finalPath = uniquePath(dir, base, ext);
  // The final name only appears once the whole file is on disk.
  const partPath = join(dir, `.fxy-${jobId}.part`);

  patch({ stage: 'Downloading', outputFolder: dir, outputFilename: basename(finalPath), finalPath: '' }, true);

  const controller = new AbortController();
  let received = 0;
  let total = 0;
  let lastTick = Date.now();
  let lastBytes = 0;

  const progressTimer = setInterval(() => {
    if (isCancelRequested()) return;
    const now = Date.now();
    const seconds = (now - lastTick) / 1000;
    const speed = seconds > 0 ? Math.max(0, (received - lastBytes) / seconds) : 0;
    lastTick = now;
    lastBytes = received;
    patch({
      status: 'downloading',
      stage: 'Downloading',
      bytesReceived: received,
      totalBytes: total,
      percent: total ? Math.min(99, Math.round((received / total) * 100)) : 0,
      speed,
      eta: total && speed ? Math.round((total - received) / speed) : 0
    });
  }, 500);

  try {
    const response = await fetch(spec.url, {
      redirect: 'follow',
      credentials: 'omit',
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`The server answered HTTP ${response.status}. The link may have expired.`);
    }
    total = Number(response.headers.get('content-length')) || 0;
    if (total) job.totalBytes = total;

    const stream = createWriteStream(partPath);
    activeStream = stream;
    const reader = response.body.getReader();

    stream.on('error', (error) => {
      log('stream error', error.message);
    });

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (isCancelRequested()) throw new Error('cancelled');
      received += value.length;
      if (!stream.write(Buffer.from(value))) {
        await new Promise((resolve) => stream.once('drain', resolve));
      }
    }
    await new Promise((resolve, reject) => {
      stream.once('error', reject);
      stream.end(resolve);
    });
    activeStream = null;

    if (isCancelRequested()) throw new Error('cancelled');
    const size = statSafe(partPath)?.size || 0;
    if (!size) throw new Error('The server sent an empty file.');
    if (total && size !== total) {
      throw new Error(`The server sent ${size} of ${total} bytes, so the file is incomplete.`);
    }

    renameSync(partPath, finalPath);
    const info = statSafe(finalPath);
    if (!info || info.size !== size) throw new Error('The finished file could not be verified on disk.');

    clearInterval(progressTimer);
    patch(
      {
        status: 'completed',
        stage: 'Completed',
        percent: 100,
        bytesReceived: size,
        totalBytes: size,
        fileSize: size,
        finalPath,
        outputFilename: basename(finalPath),
        error: ''
      },
      true
    );
    finish('completed');
  } catch (error) {
    clearInterval(progressTimer);
    activeStream = null;
    if (cancelled || isCancelRequested() || /cancelled/i.test(String(error?.message || ''))) {
      // A cancelled transfer must not leave a half file behind.
      cleanupPath(partPath);
      patch({ errors: job.errors, status: 'cancelled', stage: 'Cancelled', error: 'cancelled', speed: 0, eta: 0 }, true);
      finish('cancelled');
      return;
    }
    // A retry starts a new job, so a partial file from this job cannot be reused.
    cleanupPath(partPath);
    patch({ status: 'failed', stage: 'Failed', error: describeFsError(error), speed: 0, eta: 0 }, true);
    finish('failed');
  }
}

// -------------------------------------------------------------- platform (yt-dlp) ----

function decodeSpeed(text) {
  const match = String(text || '').match(/([\d.]+)\s*([KMGT]?)i?B\/s/i);
  if (!match) return 0;
  const value = Number(match[1]) || 0;
  const unit = (match[2] || '').toUpperCase();
  const factor = unit === 'K' ? 1024 : unit === 'M' ? 1024 ** 2 : unit === 'G' ? 1024 ** 3 : unit === 'T' ? 1024 ** 4 : 1;
  return Math.round(value * factor);
}

function decodeEta(text) {
  const parts = String(text || '').trim().split(':').map(Number);
  if (!parts.length || parts.some((value) => !Number.isFinite(value))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0];
}

function runYtDlp(config) {
  const spec = job.spec;
  const dir = config.downloadDir;
  const ytDlp = spec.tools?.ytDlp || 'yt-dlp';
  const ffmpeg = spec.tools?.ffmpeg || '';
  if (spec.needsAudio === true && !ffmpeg) {
    // Never save a silent video when the user chose a video+audio format.
    const error =
      'This format needs ffmpeg to merge the audio and video. Install ffmpeg and try again, or choose a format that already includes audio.';
    patch({ status: 'failed', stage: 'Failed', error, speed: 0, eta: 0 }, true);
    return Promise.resolve({ ok: false, error });
  }
  const staging = join(dir, `.fxy-${jobId}`);
  mkdirSync(staging, { recursive: true });

  const formatId = String(spec.formatId || 'best');
  const merge = spec.needsAudio === true && Boolean(ffmpeg);
  const selector = merge ? `${formatId}+bestaudio/${formatId}/best` : `${formatId}/best`;
  // The example template from the spec, trimmed for Windows' 260 character paths.
  const template = join(staging, '%(title).200s [%(id)s].%(ext)s');

  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-call-home',
    '--newline',
    '--no-mtime',
    '--windows-filenames',
    '--no-part',
    '-f',
    selector,
    ...(ffmpeg ? ['--ffmpeg-location', dirname(ffmpeg)] : []),
    // Keep the natural container (webm for vp9/opus, mp4 for h264/aac) so the merged
    // file actually plays; only force mp4 when that is what was chosen.
    ...(ffmpeg && String(spec.ext || '').toLowerCase() === 'mp4' ? ['--merge-output-format', 'mp4'] : []),
    '-o',
    template,
    '--progress-template',
    'download:fxy|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes_estimate)s',
    '--print',
    'after_move:filepath',
    spec.url
  ];

  log('yt-dlp start', selector, spec.url);

  patch(
    {
      status: 'downloading',
      stage: 'Downloading',
      outputFolder: dir,
      outputFilename: '',
      finalPath: '',
      engine: 'yt-dlp',
      tempDir: staging
    },
    true
  );

  return new Promise((resolve) => {
    let stderrTail = '';
    let stdoutTail = '';
    let printedPath = '';

    try {
      child = spawn(ytDlp, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: 'The local download tool could not be started.' });
      return;
    }

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      const progress = trimmed.match(/^fxy\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)$/);
      if (progress) {
        const percent = Number.parseFloat(String(progress[1]).replace('%', '').trim());
        const downloaded = Number(progress[4]) || 0;
        const estimated = Number(progress[5]) || 0;
        patch({
          status: 'downloading',
          stage: 'Downloading',
          percent: Number.isFinite(percent) ? Math.min(99, Math.max(0, Math.round(percent))) : job.percent || 0,
          speed: decodeSpeed(progress[2]),
          eta: decodeEta(progress[3]),
          bytesReceived: downloaded,
          totalBytes: estimated || job.totalBytes || 0
        });
        return;
      }

      if (/^\[Merger\]/i.test(trimmed) || /Merging formats/i.test(trimmed)) {
        patch({ status: 'merging', stage: 'Merging audio and video', percent: 100, speed: 0, eta: 0 }, true);
        return;
      }
      if (/^\[(FixupM3u8|VideoConvertor|ExtractAudio|FixupM4a|Metadata|EmbedThumbnail)\]/i.test(trimmed)) {
        patch({ status: 'processing', stage: 'Processing the file', speed: 0, eta: 0 }, true);
        return;
      }
      if (/^\[download\]\s+Destination:/i.test(trimmed)) {
        patch({ status: 'downloading', stage: 'Downloading' });
        return;
      }
      if (/^[A-Za-z]:\\|^\//.test(trimmed) && !/^\[/.test(trimmed)) {
        printedPath = trimmed;
        stdoutTail = `${stdoutTail}${trimmed}\n`.slice(-2000);
      }
    };

    const consume = (stream, isErr) => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        rest += chunk;
        const lines = rest.split(/\r?\n/);
        rest = lines.pop() || '';
        for (const line of lines) {
          if (isErr) stderrTail = `${stderrTail}${line}\n`.slice(-4000);
          handleLine(line);
        }
      });
    };
    consume(child.stdout, false);
    consume(child.stderr, true);

    const fail = (message) => {
      child = null;
      if (cancelled || isCancelRequested()) {
        // Temporary files from a cancelled job are removed; the staging folder is ours.
        cleanupPath(staging);
        patch({ status: 'cancelled', stage: 'Cancelled', error: 'cancelled', speed: 0, eta: 0 }, true);
        resolve({ ok: true, cancelled: true });
        return;
      }
      let last = message || stderrTail.split(/\r?\n/).filter(Boolean).slice(-1)[0] || 'The download failed.';
      if (/ENOENT|not recognized|not found/i.test(String(last)) && /yt-dlp|spawn/i.test(String(last))) {
        last = 'yt-dlp could not be started. Install yt-dlp and try again.';
      }
      patch(
        {
          status: 'failed',
          stage: 'Failed',
          error: String(last).slice(0, 300),
          speed: 0,
          eta: 0,
          // The staging folder is kept: a retry can reuse what was downloaded.
          tempDir: staging
        },
        true
      );
      resolve({ ok: false, error: last });
    };

    child.on('error', (error) => fail(error.message));
    child.on('close', (code) => {
      if (cancelled || isCancelRequested()) {
        fail('');
        return;
      }
      if (code !== 0) {
        fail('');
        return;
      }

      const candidates = readdirSafe(staging)
        .filter((name) => !/\.(part|ytdl|temp)$/i.test(name))
        .map((name) => join(staging, name))
        .filter((path) => statSafe(path)?.isFile());
      let produced =
        (printedPath && existsSync(printedPath) ? printedPath : '') ||
        candidates.sort((a, b) => (statSafe(b)?.mtimeMs || 0) - (statSafe(a)?.mtimeMs || 0))[0] ||
        '';

      if (!produced) {
        fail('The download tool finished but no file was produced.');
        return;
      }

      try {
        const ext = extname(produced).replace('.', '') || 'mp4';
        const target = uniquePath(dir, basename(produced, extname(produced)), ext);
        renameSync(produced, target);
        const info = statSafe(target);
        if (!info || info.size <= 0) throw new Error('The finished file is empty.');
        cleanupPath(staging);
        child = null;
        patch(
          {
            status: 'completed',
            stage: 'Completed',
            percent: 100,
            fileSize: info.size,
            bytesReceived: info.size,
            totalBytes: info.size,
            finalPath: target,
            outputFilename: basename(target),
            outputFolder: dir,
            speed: 0,
            eta: 0,
            error: ''
          },
          true
        );
        resolve({ ok: true });
      } catch (error) {
        child = null;
        patch({ status: 'failed', stage: 'Failed', error: describeFsError(error), tempDir: staging }, true);
        resolve({ ok: false, error: describeFsError(error) });
      }
    });
  });
}

// ---------------------------------------------------------------------- main ----

async function main() {
  const config = readConfig();
  const dirCheck = ensureWritableDir(config.downloadDir);
  if (!dirCheck.ok) {
    patch({ status: 'failed', stage: 'Failed', error: dirCheck.error, outputFolder: config.downloadDir }, true);
    finish('failed');
    return;
  }

  const isPlatform = job.spec.platform === 'youtube' || /youtu\.?be/i.test(String(job.spec.url || ''));
  if (isPlatform) {
    const result = await runYtDlp(config);
    if (result.cancelled) {
      finish('cancelled');
      return;
    }
    finish(result.ok ? 'completed' : 'failed');
    return;
  }

  await downloadDirect(config);
}

main()
  .catch((error) => {
    log('worker crashed', error?.stack || error?.message || error);
    patch({ status: 'failed', stage: 'Failed', error: describeFsError(error) }, true);
    finish('failed');
  })
  .finally(() => {
    clearInterval(cancelWatch);
  });
