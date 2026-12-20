/**
 * Write or remove the native messaging host files for FUTURE XY Download Engine.
 *
 * Called by install-windows.cmd and by the FUTURE XY Windows installer. Reads its
 * inputs from the environment so paths with spaces need no batch quoting:
 *   FXY_HOST_DIR      folder that holds this script and fxy-engine.mjs
 *   FXY_NODE_EXE      full path to node.exe
 *   FXY_EXTENSION_ID  one or more allowed extension ids (comma, semicolon or space
 *                     separated). Every id must be 32 letters a-p. Use the Chrome
 *                     Web Store id for store installs, and optionally an unpacked
 *                     development id too.
 *
 * Exit codes: 0 ok, 2 invalid extension id, 3 Node.js missing, 4 Node.js older than 18,
 * 5 engine files missing, 1 other error.
 */
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const HOST_NAME = 'com.futurexy.downloader';
const action = process.argv[2] || '';
const dir = resolve(process.env.FXY_HOST_DIR || process.cwd());
const launcherPath = join(dir, 'fxy-engine-host.bat');
const manifestPath = join(dir, `${HOST_NAME}.json`);

function stop(code, message) {
  console.error(message);
  process.exit(code);
}

function parseExtensionIds(raw) {
  const parts = String(raw || '')
    .split(/[\s,;]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  // An extension id may be given as a full chrome-extension://<id>/ origin.
  return parts.map((value) => value.replace(/^chrome-extension:\/\//i, '').replace(/\/+$/, ''));
}

if (action === 'install') {
  const nodeExe = (process.env.FXY_NODE_EXE || '').trim();
  const extensionIds = parseExtensionIds(process.env.FXY_EXTENSION_ID);
  const uniqueIds = [...new Set(extensionIds)];

  if (!nodeExe || !existsSync(nodeExe)) {
    stop(3, `Node.js was not found at: ${nodeExe || '(empty path)'}`);
  }
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 18) {
    stop(4, `Node.js 18 or newer is required. Found version ${process.versions.node} at ${nodeExe}.`);
  }
  if (!uniqueIds.length) {
    stop(2, 'No extension id was given. Pass the Chrome Web Store id (or an unpacked development id) with --extension-id.');
  }
  const invalid = uniqueIds.filter((id) => !/^[a-p]{32}$/.test(id));
  if (invalid.length) {
    stop(
      2,
      `Extension id is not valid: ${invalid.join(', ')}. Each id must be 32 letters from a to p (from chrome://extensions or the Chrome Web Store URL).`
    );
  }
  if (!existsSync(join(dir, 'fxy-engine.mjs')) || !existsSync(join(dir, 'fxy-worker.mjs'))) {
    stop(5, 'fxy-engine.mjs and fxy-worker.mjs must be in the same folder as host-setup.mjs. Extract the full native engine ZIP before you run the installer.');
  }

  // Chrome launches "path" directly and has no "args" field, so a small launcher
  // starts the engine with the chosen Node.js runtime.
  const launcher = `@echo off\r\n"${nodeExe}" "%~dp0fxy-engine.mjs" %*\r\n`;
  writeFileSync(launcherPath, launcher, 'utf8');

  const manifest = {
    name: HOST_NAME,
    description: 'FUTURE XY local download engine',
    path: launcherPath.replace(/\\/g, '/'),
    type: 'stdio',
    allowed_origins: uniqueIds.map((id) => `chrome-extension://${id}/`)
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\r\n`, 'utf8');

  console.log(`Node.js: ${process.versions.node}`);
  console.log(`Host manifest: ${manifestPath}`);
  console.log(`Launcher: ${launcherPath}`);
  console.log(`Allowed origins: ${manifest.allowed_origins.join(', ')}`);
} else if (action === 'uninstall') {
  for (const path of [manifestPath, launcherPath]) {
    if (existsSync(path)) {
      try {
        unlinkSync(path);
        console.log(`Removed ${path}`);
      } catch (error) {
        stop(1, `Could not remove ${path}: ${error.message}`);
      }
    }
  }
} else {
  stop(1, 'Usage: node host-setup.mjs install|uninstall');
}
