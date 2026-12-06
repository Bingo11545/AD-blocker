/**
 * Exercises the FUTURE XY download engine the way Chrome does.
 *
 * Covered: native-messaging framing, the detached worker (the download must keep
 * running after the host process is killed, which is what happens when the popup
 * closes), the on-disk job database surviving a new host, real files on disk,
 * duplicate prevention, cancellation and failure reporting.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdir, rm, readdir, stat, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HOST = fileURLToPath(new URL('../native/fxy-engine.mjs', import.meta.url));
const HOME = join(tmpdir(), 'fxy-engine-home');
const OUT = join(tmpdir(), 'fxy-engine-out');
const PORT = 8155;
const CLIP_BYTES = 3 * 1024 * 1024;

const results = [];
function check(label, ok, detail = '') {
  results.push({ label, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server;
async function serve() {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (url.pathname === '/clip.webm') {
      res.writeHead(200, { 'content-type': 'video/webm', 'content-length': String(CLIP_BYTES) });
      if (req.method === 'HEAD') return res.end();
      let sent = 0;
      const timer = setInterval(() => {
        if (sent >= CLIP_BYTES) {
          clearInterval(timer);
          res.end();
          return;
        }
        res.write(Buffer.alloc(64 * 1024, 7));
        sent += 64 * 1024;
      }, 100);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (url.pathname === '/page.html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<h1>not media</h1>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('gone');
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
}

class Host {
  constructor() {
    this.child = spawn(process.execPath, [HOST], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, FXY_ENGINE_HOME: HOME }
    });
    this.buffer = Buffer.alloc(0);
    this.pending = new Map();
    this.child.stderr.on('data', () => {});
    this.child.stdout.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        if (this.buffer.length < 4) return;
        const len = this.buffer.readUInt32LE(0);
        if (this.buffer.length < 4 + len) return;
        const msg = JSON.parse(this.buffer.subarray(4, 4 + len).toString('utf8'));
        this.buffer = this.buffer.subarray(4 + len);
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          this.pending.delete(msg.id);
          waiter(msg);
        }
      }
    });
  }
  request(action, params = {}, timeout = 30000) {
    const id = `t${Math.random().toString(36).slice(2)}`;
    const body = Buffer.from(JSON.stringify({ id, action, params }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    this.child.stdin.write(Buffer.concat([header, body]));
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, error: 'timeout', data: null }), timeout);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }
  /** Kills this host exactly like Chrome does when the extension port closes. */
  kill() {
    try {
      this.child.kill();
    } catch (error) {
      /* already gone */
    }
  }
  close() {
    try {
      this.child.stdin.end();
      this.child.kill();
    } catch (error) {
      /* already gone */
    }
  }
}

async function waitForJob(host, jobId, statuses, timeout = 90000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeout) {
    const response = await host.request('job', { jobId });
    if (response.ok) {
      last = response.data;
      if (statuses.includes(last.status)) return last;
    }
    await sleep(300);
  }
  return last;
}

async function main() {
  await rm(HOME, { recursive: true, force: true }).catch(() => {});
  await rm(OUT, { recursive: true, force: true }).catch(() => {});
  await mkdir(OUT, { recursive: true });
  await serve();

  let host = new Host();

  const ping = await host.request('ping');
  check('engine answers ping', ping.ok === true, JSON.stringify(ping.data || ping.error).slice(0, 120));
  check(
    'default folder is Downloads\\FUTURE XY Downloads',
    /FUTURE XY Downloads$/i.test(String(ping.data?.downloadDir || '')),
    ping.data?.downloadDir
  );
  check('engine reports whether yt-dlp is installed', typeof ping.data?.canYouTube === 'boolean', `canYouTube=${ping.data?.canYouTube}`);

  const setDir = await host.request('setDir', { dir: OUT });
  check('download folder is configurable', setDir.ok === true && setDir.data.downloadDir === OUT, setDir.data?.downloadDir || setDir.error);

  const badScheme = await host.request('probe', { url: 'file:///C:/windows/win.ini' });
  check('engine refuses non-http probes', badScheme.ok === false, badScheme.error);

  const probePage = await host.request('probe', { url: `http://127.0.0.1:${PORT}/page.html` });
  check('engine refuses an HTML page as media', probePage.ok === false, probePage.error);

  const probeClip = await host.request('probe', { url: `http://127.0.0.1:${PORT}/clip.webm` });
  check(
    'direct probe reports the real size and format',
    probeClip.ok === true && probeClip.data?.size === CLIP_BYTES,
    `${probeClip.data?.size} bytes, ${probeClip.data?.formats?.[0]?.format}`
  );

  // ---- the popup-close scenario -------------------------------------------
  const started = await host.request('download', {
    url: `http://127.0.0.1:${PORT}/clip.webm`,
    filename: 'background clip',
    ext: 'webm',
    title: 'background clip'
  });
  check('download is accepted and gets a job id', started.ok === true && typeof started.data?.jobId === 'string', started.data?.jobId || started.error);
  const jobId = started.data?.jobId;

  const duplicate = await host.request('download', {
    url: `http://127.0.0.1:${PORT}/clip.webm`,
    filename: 'background clip',
    ext: 'webm',
    formatId: 'best',
    title: 'background clip'
  });
  check('a repeated click does not start a second job', duplicate.data?.duplicate === true && duplicate.data?.jobId === jobId, JSON.stringify(duplicate.data || duplicate.error));

  await sleep(700);
  const midway = await host.request('job', { jobId });
  check('a running job reports real progress fields', typeof midway.data?.percent === 'number' && midway.data?.status === 'downloading', `${midway.data?.percent}% · ${midway.data?.bytesReceived} bytes · ${midway.data?.speed} B/s`);

  // The extension port closes: Chrome kills the host. The download must survive.
  host.kill();
  await sleep(1200);

  host = new Host();
  const restored = await host.request('job', { jobId });
  check('job state is on disk and readable by a new host', restored.ok === true && ['downloading', 'processing', 'merging'].includes(restored.data?.status), `${restored.data?.status} ${restored.data?.percent}%`);

  const completed = await waitForJob(host, jobId, ['completed', 'failed', 'cancelled']);
  check('download finishes after the host was killed', completed?.status === 'completed', `${completed?.status} ${completed?.error || ''}`);
  check('final file path is reported', Boolean(completed?.finalPath) && completed?.exists === true, completed?.finalPath || 'none');

  if (completed?.finalPath) {
    const info = await stat(completed.finalPath).catch(() => null);
    check('the whole file is on disk', info?.size === CLIP_BYTES, `${info?.size} bytes`);
    check('the file is inside the configured folder', completed.finalPath.startsWith(OUT), completed.finalPath);
  }
  const leftovers = (await readdir(OUT)).filter((name) => /\.part$|^\.fxy-/.test(name));
  check('no temporary file is left behind on success', leftovers.length === 0, leftovers.join(', ') || 'none');

  // ---- cancellation --------------------------------------------------------
  const cancelStart = await host.request('download', {
    url: `http://127.0.0.1:${PORT}/clip.webm`,
    filename: 'cancel me',
    ext: 'webm',
    title: 'cancel me'
  });
  const cancelId = cancelStart.data?.jobId;
  await sleep(900);
  const cancel = await host.request('cancel', { jobId: cancelId }, 20000);
  check('cancel is accepted', cancel.ok === true && cancel.data?.cancelled === true, JSON.stringify(cancel.data || cancel.error));
  const cancelledJob = await waitForJob(host, cancelId, ['cancelled'], 15000);
  check('cancelled job ends as cancelled', cancelledJob?.status === 'cancelled', `${cancelledJob?.status}`);
  const cancelFiles = (await readdir(OUT)).filter((name) => /\.part$|^\.fxy-/.test(name));
  check('cancelling removes temporary files', cancelFiles.length === 0, cancelFiles.join(', ') || 'none');
  const cancelFinal = await readdir(OUT);
  check('no completed file is claimed for a cancelled job', !cancelFinal.includes('cancel me.webm'), cancelFinal.join(', '));

  // ---- failure reporting ---------------------------------------------------
  const failing = await host.request('download', {
    url: `http://127.0.0.1:${PORT}/gone.mp4`,
    filename: 'missing file',
    ext: 'mp4',
    title: 'missing file'
  });
  const failedJob = await waitForJob(host, failing.data?.jobId, ['failed', 'completed'], 30000);
  check('a failed download is reported as failed with a readable error', failedJob?.status === 'failed' && /HTTP 404/i.test(failedJob?.error || ''), `${failedJob?.status}: ${failedJob?.error}`);

  // ---- job list & path safety ---------------------------------------------
  const list = await host.request('jobs', {});
  check('job list survives host restarts', list.ok === true && (list.data?.items || []).length >= 3, `${(list.data?.items || []).length} jobs`);

  const unsafeOpen = await host.request('openFile', { path: 'C:\\Windows\\win.ini' });
  check('opening an unrelated file is refused', unsafeOpen.ok === false, unsafeOpen.error);

  const stored = JSON.parse(await readFile(join(HOME, 'jobs', `${jobId}.json`), 'utf8'));
  check('job file records status, path and folder', stored.status === 'completed' && Boolean(stored.finalPath) && stored.outputFolder === OUT, `${stored.status} · ${stored.finalPath}`);

  // Restore the default folder so the user's real setting is untouched.
  await host.request('setDir', { dir: ping.data.defaultDir });

  host.close();
  server.close();
  await rm(HOME, { recursive: true, force: true }).catch(() => {});
  await rm(OUT, { recursive: true, force: true }).catch(() => {});

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    process.exitCode = 1;
    for (const f of failed) console.log(`  ✗ ${f.label} — ${f.detail}`);
  }
}

main().catch((error) => {
  console.error('TEST ERROR', error);
  if (existsSync(HOME)) rm(HOME, { recursive: true, force: true }).catch(() => {});
  process.exitCode = 1;
});
