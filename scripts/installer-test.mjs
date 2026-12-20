/**
 * Tests for the FUTURE XY Windows installer and the installed engine check.
 *
 *   node scripts/installer-test.mjs
 *
 * Runs only in temporary folders with -NoRegistry -SkipDeps. It does not install
 * Node.js, yt-dlp or FFmpeg, does not write registry entries and does not touch a
 * browser profile. It checks the PowerShell syntax, dry run, sandboxed install,
 * manifest, extension IDs, rerun, uninstall, data removal and failure recovery.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'installer', 'FUTURE-XY-Setup.ps1');
const PAYLOAD = join(ROOT, 'native');
const ID_A = 'abcdefghijklmnopabcdefghijklmnop';
const ID_B = 'ponmlkjihgfedcbaponmlkjihgfedcba';

const results = [];
function check(label, ok, detail = '') {
  results.push({ label, ok: Boolean(ok), detail: String(detail || '') });
  console.log(`${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
}

function runPowerShell(args, options = {}) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
    encoding: 'utf8',
    timeout: options.timeout || 120_000,
    env: { ...process.env, ...(options.env || {}) }
  });
  return {
    code: result.status,
    output: `${result.stdout || ''}${result.stderr || ''}`,
    stdout: result.stdout || '',
    stderr: result.stderr || ''
  };
}

function installArgs(installRoot, dataRoot, extra = []) {
  return [
    '-File',
    SCRIPT,
    '-Action',
    'install',
    '-InstallRoot',
    installRoot,
    '-DataRoot',
    dataRoot,
    '-SkipDeps',
    '-NoRegistry',
    '-Yes',
    '-Silent',
    '-PayloadDir',
    PAYLOAD,
    ...extra
  ];
}

async function main() {
  // 1. PowerShell syntax.
  const parse = runPowerShell([
    '-Command',
    `$e=$null;$t=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${SCRIPT.replace(/'/g, "''")}',[ref]$t,[ref]$e); if($e.Count){$e | ForEach-Object { Write-Output $_.Message }; exit 1 } else { Write-Output 'OK' }`
  ]);
  check('PowerShell installer parses without syntax errors', parse.code === 0 && /OK/.test(parse.output), parse.output.trim().slice(0, 160));

  // 2. Dry run changes nothing.
  const dryRoot = await mkdtemp(join(tmpdir(), 'fxy-test-dry-'));
  const dryInstall = join(dryRoot, 'install');
  const dryData = join(dryRoot, 'data');
  const dry = runPowerShell([
    '-File',
    SCRIPT,
    '-DryRun',
    '-Silent',
    '-InstallRoot',
    dryInstall,
    '-DataRoot',
    dryData,
    '-PayloadDir',
    PAYLOAD,
    '-ExtensionId',
    ID_A
  ]);
  check('Dry run prints the plan and exits 0', dry.code === 0 && /Dry run: nothing was changed/i.test(dry.output), `exit ${dry.code}`);
  check('Dry run creates no install folder', !existsSync(dryInstall));
  check('Dry run shows extension ID and detected Node.js', dry.output.includes(ID_A) && /Node\.js:/.test(dry.output));

  // 3. Invalid extension ID is rejected before any write.
  const badRoot = await mkdtemp(join(tmpdir(), 'fxy-test-badid-'));
  const badInstall = join(badRoot, 'install');
  const badData = join(badRoot, 'data');
  const bad = runPowerShell(installArgs(badInstall, badData, ['-ExtensionId', 'not-an-extension-id']));
  check('Invalid extension ID is rejected with a clear reason', bad.code === 1 && /never guesses or invents a store ID/i.test(bad.output), `exit ${bad.code}`);
  check('Rejected run writes nothing', !existsSync(badInstall) && !existsSync(badData));

  // 4. Sandboxed install (no registry, no downloads).
  const root = await mkdtemp(join(tmpdir(), 'fxy-test-install-'));
  const installRoot = join(root, 'Download Engine');
  const dataRoot = join(root, 'Engine Data');
  const installed = runPowerShell(installArgs(installRoot, dataRoot, ['-ExtensionId', `${ID_A},${ID_B}`]));
  check('Sandbox install succeeds and reports ready', installed.code === 0 && /FUTURE XY is ready!/.test(installed.output), `exit ${installed.code}`);
  const report = existsSync(join(installRoot, 'install-report.txt')) ? await readFile(join(installRoot, 'install-report.txt'), 'utf8') : '';
  check('Installation report is written', /Result: FUTURE XY is ready!/.test(report));
  check('All component checks in report are OK', /\[OK  \] yt-dlp/.test(report) && /\[OK  \] FFmpeg/.test(report) && /\[OK  \] FFprobe/.test(report) && /\[OK  \] Downloader engine ping/.test(report), report.split(/\r?\n/).filter((line) => /\[FAIL\]/.test(line)).join('; ').slice(0, 160) || 'no FAIL lines');

  const manifestPath = join(installRoot, 'com.futurexy.downloader.json');
  let manifest = null;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    manifest = null;
  }
  check(
    'Host manifest has both extension IDs in allowed_origins',
    manifest && Array.isArray(manifest.allowed_origins) && manifest.allowed_origins.includes(`chrome-extension://${ID_A}/`) && manifest.allowed_origins.includes(`chrome-extension://${ID_B}/`) && manifest.allowed_origins.length === 2,
    manifest ? manifest.allowed_origins.join(', ') : 'manifest missing'
  );
  check('Host manifest path points at the generated launcher', manifest && /fxy-engine-host\.bat$/.test(manifest.path || '') && !manifest.args);
  const launcher = existsSync(join(installRoot, 'fxy-engine-host.bat')) ? await readFile(join(installRoot, 'fxy-engine-host.bat'), 'utf8') : '';
  check('Launcher runs fxy-engine.mjs with Node.js', /fxy-engine\.mjs/.test(launcher) && /node\.exe/i.test(launcher));
  check('Local uninstaller is installed in the program folder', existsSync(join(installRoot, 'Uninstall-FUTURE-XY.cmd')));
  check('Program folder contains engine and verifier', ['fxy-engine.mjs', 'fxy-worker.mjs', 'verify-engine.mjs', 'host-setup.mjs'].every((file) => existsSync(join(installRoot, file))));

  // 5. Installed verifier checks the real engine protocol and components.
  const verify = spawnSync(process.execPath, [join(installRoot, 'verify-engine.mjs'), '--dir', installRoot], {
    encoding: 'utf8',
    env: { ...process.env, FXY_ENGINE_HOME: dataRoot, FXY_ENGINE_BIN: join(installRoot, 'bin') },
    timeout: 60_000
  });
  let verifyJson = null;
  try {
    verifyJson = JSON.parse(String(verify.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop());
  } catch (error) {
    verifyJson = null;
  }
  check(
    'Installed verify-engine reports engine ready with components',
    verify.status === 0 && verifyJson?.ok === true && verifyJson.data?.ready === true && verifyJson.data?.components?.node?.available === true && verifyJson.data?.components?.ytDlp?.available === true && verifyJson.data?.components?.ffmpeg?.available === true && verifyJson.data?.components?.ffprobe?.available === true,
    verifyJson ? `ready=${verifyJson.data?.ready}` : `exit ${verify.status} ${verify.stderr}`
  );

  // 6. Rerun keeps download history and settings.
  const keepFile = join(dataRoot, 'jobs', 'keep-job.json');
  await mkdir(join(dataRoot, 'jobs'), { recursive: true });
  await writeFile(keepFile, JSON.stringify({ jobId: 'keep-job', status: 'completed' }), 'utf8');
  await writeFile(join(installRoot, 'custom-user-note.txt'), 'do not delete unrelated files during update', 'utf8');
  const rerun = runPowerShell(installArgs(installRoot, dataRoot, ['-ExtensionId', `${ID_A},${ID_B}`]));
  check('Rerun (update) succeeds', rerun.code === 0 && /FUTURE XY is ready!/.test(rerun.output), `exit ${rerun.code}`);
  check('Rerun preserves job history and settings', existsSync(keepFile));
  check('Rerun preserves unrelated files in the program folder', existsSync(join(installRoot, 'custom-user-note.txt')));

  // 7. Uninstall keeps data and downloaded media.
  const downloadsDir = join(root, 'Downloads');
  await mkdir(downloadsDir, { recursive: true });
  const mediaFile = join(downloadsDir, 'my-video.mp4');
  await writeFile(mediaFile, 'media', 'utf8');
  const uninstall = runPowerShell([
    '-File',
    SCRIPT,
    '-Action',
    'uninstall',
    '-InstallRoot',
    installRoot,
    '-DataRoot',
    dataRoot,
    '-NoRegistry',
    '-Yes',
    '-Silent'
  ]);
  check('Uninstall succeeds', uninstall.code === 0 && /was removed/i.test(uninstall.output), `exit ${uninstall.code}`);
  check('Uninstall removes the program folder', !existsSync(installRoot));
  check('Uninstall keeps engine data by default', existsSync(keepFile));
  check('Uninstall never deletes downloaded media', existsSync(mediaFile));

  // 8. Reinstall then uninstall with RemoveData.
  const reinstall = runPowerShell(installArgs(installRoot, dataRoot, ['-ExtensionId', ID_A]));
  check('Reinstall after uninstall succeeds', reinstall.code === 0 && /FUTURE XY is ready!/.test(reinstall.output), `exit ${reinstall.code}`);
  await writeFile(join(dataRoot, 'config.json'), '{"downloadDir":"' + downloadsDir.replace(/\\/g, '\\\\') + '"}', 'utf8');
  const removeData = runPowerShell([
    '-File',
    SCRIPT,
    '-Action',
    'uninstall',
    '-InstallRoot',
    installRoot,
    '-DataRoot',
    dataRoot,
    '-NoRegistry',
    '-Yes',
    '-Silent',
    '-RemoveData'
  ]);
  check('Uninstall with -RemoveData succeeds', removeData.code === 0, `exit ${removeData.code}`);
  check('RemoveData deletes engine data folder', !existsSync(dataRoot));
  check('RemoveData still keeps downloaded media', existsSync(mediaFile));

  // 9. Missing payload fails cleanly before writing.
  const missingRoot = await mkdtemp(join(tmpdir(), 'fxy-test-payload-'));
  const missingInstall = join(missingRoot, 'install');
  const missingData = join(missingRoot, 'data');
  const emptyPayload = join(missingRoot, 'empty');
  await mkdir(emptyPayload, { recursive: true });
  const missing = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      SCRIPT,
      '-Action',
      'install',
      '-InstallRoot',
      missingInstall,
      '-DataRoot',
      missingData,
      '-SkipDeps',
      '-NoRegistry',
      '-Yes',
      '-Silent',
      '-PayloadDir',
      emptyPayload,
      '-ExtensionId',
      ID_A
    ],
    { encoding: 'utf8', timeout: 60_000 }
  );
  check('Incomplete installer payload fails with a clear error', missing.status === 1 && /payload is incomplete/i.test(`${missing.stdout}${missing.stderr}`));
  check('Failed payload run leaves no partial install folder', !existsSync(missingInstall));

  // 10. Missing extension ID in silent mode fails before any write.
  const noIdRoot = await mkdtemp(join(tmpdir(), 'fxy-test-noid-'));
  const noIdInstall = join(noIdRoot, 'install');
  const noId = runPowerShell(installArgs(noIdInstall, join(noIdRoot, 'data')));
  check('Missing extension ID in silent mode fails clearly', noId.code === 1 && /No extension ID was given/i.test(noId.output), `exit ${noId.code}`);
  check('Missing-ID run writes nothing', !existsSync(noIdInstall));

  // 11. Host setup rejects an invalid ID and writes no manifest.
  const badHostDir = await mkdtemp(join(tmpdir(), 'fxy-test-host-'));
  const hostSetup = spawnSync(process.execPath, [join(ROOT, 'native', 'host-setup.mjs'), 'install'], {
    encoding: 'utf8',
    env: { ...process.env, FXY_HOST_DIR: badHostDir, FXY_NODE_EXE: process.execPath, FXY_EXTENSION_ID: 'bad-id' }
  });
  check('host-setup rejects an invalid extension ID', hostSetup.status === 2 && !existsSync(join(badHostDir, 'com.futurexy.downloader.json')));
  const goodHostDir = await mkdtemp(join(tmpdir(), 'fxy-test-host-'));
  await copyFile(join(ROOT, 'native', 'fxy-engine.mjs'), join(goodHostDir, 'fxy-engine.mjs'));
  await copyFile(join(ROOT, 'native', 'fxy-worker.mjs'), join(goodHostDir, 'fxy-worker.mjs'));
  const goodHost = spawnSync(process.execPath, [join(ROOT, 'native', 'host-setup.mjs'), 'install'], {
    encoding: 'utf8',
    env: { ...process.env, FXY_HOST_DIR: goodHostDir, FXY_NODE_EXE: process.execPath, FXY_EXTENSION_ID: `chrome-extension://${ID_A}/` }
  });
  const goodManifestPath = join(goodHostDir, 'com.futurexy.downloader.json');
  const goodManifest = existsSync(goodManifestPath) ? JSON.parse(await readFile(goodManifestPath, 'utf8')) : null;
  check('host-setup accepts a full chrome-extension origin', goodHost.status === 0 && goodManifest?.allowed_origins?.length === 1 && goodManifest.allowed_origins[0] === `chrome-extension://${ID_A}/`);

  // Cleanup.
  for (const dir of [dryRoot, badRoot, root, missingRoot, noIdRoot, badHostDir, goodHostDir]) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} installer checks passed.`);
  if (failed.length) {
    for (const entry of failed) console.error(`  ✗ ${entry.label}${entry.detail ? ` — ${entry.detail}` : ''}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`installer-test failed: ${error?.stack || error}`);
  process.exit(1);
});
