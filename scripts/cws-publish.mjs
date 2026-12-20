#!/usr/bin/env node
/**
 * Upload a built extension ZIP to the Chrome Web Store through the Chrome Web Store
 * API v2, check status, and optionally submit it for review.
 *
 *   node scripts/cws-publish.mjs --zip <path> [--build-info <path>] [--version <ver>] [--submit]
 *
 * Required environment variables (secrets, never printed):
 *   CHROME_EXTENSION_ID, CHROME_PUBLISHER_ID, CHROME_CLIENT_ID,
 *   CHROME_CLIENT_SECRET, CHROME_REFRESH_TOKEN
 *
 * Credentials come only from the environment. No secret value is written to stdout,
 * stderr, or the GitHub step summary.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://chromewebstore.googleapis.com';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REQUIRED_ENV = [
  'CHROME_EXTENSION_ID',
  'CHROME_PUBLISHER_ID',
  'CHROME_CLIENT_ID',
  'CHROME_CLIENT_SECRET',
  'CHROME_REFRESH_TOKEN'
];

const secretsToRedact = [];

class StopError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

function redact(text) {
  let output = String(text ?? '');
  for (const secret of secretsToRedact) {
    if (secret && secret.length >= 4) output = output.split(secret).join('[redacted]');
  }
  return output;
}

function stop(message, code = 1) {
  throw new StopError(redact(message), code);
}

function summary(markdown) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf8');
  } catch {
    // Summary is optional; never fail the upload because of it.
  }
}

function parseArgs(argv) {
  const options = { zip: '', buildInfo: '', version: '', submit: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const takeValue = (name) => {
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
      index += 1;
      if (index >= argv.length) stop(`${name} needs a value.`);
      return argv[index];
    };
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/cws-publish.mjs --zip <path> [--build-info <path>] [--version <ver>] [--submit]');
      process.exit(0);
    } else if (arg === '--submit') {
      options.submit = true;
    } else if (arg === '--zip' || arg.startsWith('--zip=')) {
      options.zip = takeValue('--zip');
    } else if (arg === '--build-info' || arg.startsWith('--build-info=')) {
      options.buildInfo = takeValue('--build-info');
    } else if (arg === '--version' || arg.startsWith('--version=')) {
      options.version = takeValue('--version');
    } else {
      stop(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function safeErrorMessage(response, bodyText) {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed.error?.message || parsed.error_description || parsed.message || '';
    if (!detail && typeof parsed.error === 'string') detail = parsed.error;
  } catch {
    detail = '';
  }
  const snippet = redact(String(detail || bodyText || '').replace(/\s+/g, ' ').trim()).slice(0, 300);
  return `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${snippet ? `: ${snippet}` : ''}`;
}

async function request(label, requestUrl, init, timeoutMs = 60000) {
  let response;
  try {
    response = await fetch(requestUrl, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    stop(`${label} request failed: network error (${redact(error.name || 'Error')}).`);
  }
  const bodyText = await response.text();
  return { response, bodyText };
}

function parseJson(label, bodyText) {
  try {
    return JSON.parse(bodyText);
  } catch {
    stop(`${label}: response is not valid JSON.`);
  }
}

const isSuccessState = (state) => /SUCCEEDED$/i.test(String(state || ''));
const isFailureState = (state) => /FAIL|CANCEL|ERROR/i.test(String(state || ''));

function statusLine(value) {
  if (!value) return 'unknown';
  if (typeof value === 'string') return value;
  return value.state || value.status || JSON.stringify(value).slice(0, 120);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  // ---------------------------------------------------------------- local checks ----
  for (const name of REQUIRED_ENV) {
    if (!process.env[name] || !process.env[name].trim()) {
      stop(`Missing required environment variable: ${name}. Upload is skipped; no credentials were sent.`);
    }
  }
  for (const name of ['CHROME_CLIENT_SECRET', 'CHROME_REFRESH_TOKEN']) {
    secretsToRedact.push(process.env[name].trim());
  }

  const extensionId = process.env.CHROME_EXTENSION_ID.trim();
  const publisherId = process.env.CHROME_PUBLISHER_ID.trim();
  const clientId = process.env.CHROME_CLIENT_ID.trim();
  const clientSecret = process.env.CHROME_CLIENT_SECRET.trim();
  const refreshToken = process.env.CHROME_REFRESH_TOKEN.trim();

  if (!/^[a-p]{32}$/.test(extensionId)) stop('CHROME_EXTENSION_ID is not a valid Chrome extension id (32 letters a-p).');
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(publisherId)) stop('CHROME_PUBLISHER_ID contains characters that are not allowed.');
  if (!options.zip) stop('--zip <path> is required.');
  const zipPath = resolve(process.cwd(), options.zip);
  if (!existsSync(zipPath)) stop(`ZIP file not found: ${zipPath}`);

  // manifest.json in the repository is the source of truth for the version.
  let manifestVersion = '';
  try {
    manifestVersion = JSON.parse(readFileSync(resolve(ROOT, 'manifest.json'), 'utf8')).version;
  } catch (error) {
    stop(`Could not read manifest.json version: ${error.message}`);
  }
  if (options.version && options.version !== manifestVersion) {
    stop(`--version ${options.version} does not match manifest.json version ${manifestVersion}.`);
  }
  const expectedZipName = `future-xy-adblocker-v${manifestVersion}.zip`;
  if (basename(zipPath) !== expectedZipName) {
    stop(`--zip must point to ${expectedZipName}. It is the extension package for this version.`);
  }

  const zipBuffer = readFileSync(zipPath);
  const zipSha256 = createHash('sha256').update(zipBuffer).digest('hex');
  if (options.buildInfo) {
    const infoPath = resolve(process.cwd(), options.buildInfo);
    if (!existsSync(infoPath)) stop(`Build info file not found: ${infoPath}`);
    let info;
    try {
      info = JSON.parse(readFileSync(infoPath, 'utf8'));
    } catch (error) {
      stop(`Build info is not valid JSON: ${error.message}`);
    }
    if (info.version !== manifestVersion) stop(`build-info version ${info.version} does not match manifest.json version ${manifestVersion}.`);
    if (info.tag !== `v${manifestVersion}`) stop(`build-info tag ${info.tag} does not match v${manifestVersion}.`);
    if (!info.extensionZip || info.extensionZip.sha256 !== zipSha256) {
      stop('ZIP SHA-256 does not match build-info.json. Rebuild the package before upload.');
    }
  }

  console.log(`Chrome Web Store upload for extension ${extensionId}`);
  console.log(`ZIP: ${basename(zipPath)} (${zipBuffer.length} bytes, sha256 ${zipSha256})`);
  console.log(`Publisher: ${publisherId}`);

  // -------------------------------------------------------------------- HTTP ----
  const url = (path) => `${API}${path}`;
  const itemPath = (suffix = '') => `/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}${suffix}`;

  // 1. Access token from the refresh token. The request body is never printed.
  const tokenForm = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  });
  const tokenResult = await request('OAuth token', TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenForm.toString()
  });
  if (!tokenResult.response.ok) {
    stop(`OAuth token exchange failed (${safeErrorMessage(tokenResult.response, tokenResult.bodyText)}). Check CHROME_CLIENT_ID, CHROME_CLIENT_SECRET and CHROME_REFRESH_TOKEN.`);
  }
  const tokenJson = parseJson('OAuth token', tokenResult.bodyText);
  if (!tokenJson.access_token) stop('OAuth token response did not contain an access token.');
  secretsToRedact.push(tokenJson.access_token);
  const authHeaders = { Authorization: `Bearer ${tokenJson.access_token}` };

  // 2. Status before upload (reports a taken-down item early).
  const fetchStatus = async () => {
    const result = await request('Status', url(`${itemPath(':fetchStatus')}`), { method: 'GET', headers: authHeaders });
    if (!result.response.ok) {
      stop(`Could not read item status (${safeErrorMessage(result.response, result.bodyText)}). Check CHROME_PUBLISHER_ID and CHROME_EXTENSION_ID.`);
    }
    return parseJson('Status', result.bodyText);
  };

  const beforeStatus = await fetchStatus();
  if (beforeStatus.takenDown === true) {
    stop('This item is marked as taken down in the Chrome Web Store. Upload and publish are stopped.');
  }

  // 3. Upload the ZIP.
  const uploadResult = await request(
    'Upload',
    url(`/upload${itemPath(':upload')}`),
    {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/zip' },
      body: zipBuffer
    },
    300000
  );
  if (!uploadResult.response.ok) {
    stop(`Upload failed (${safeErrorMessage(uploadResult.response, uploadResult.bodyText)}).`);
  }
  const uploadJson = parseJson('Upload', uploadResult.bodyText);
  let uploadState = uploadJson.uploadState || '';
  let crxVersion = uploadJson.crxVersion || '';

  if (uploadState && !isSuccessState(uploadState)) {
    // Async upload: poll fetchStatus until lastAsyncUploadState is final.
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      if (isFailureState(uploadState)) stop(`Upload failed with state ${uploadState}.`);
      if (isSuccessState(uploadState)) break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5000));
      const poll = await fetchStatus();
      uploadState = poll.lastAsyncUploadState || uploadState;
    }
    if (!isSuccessState(uploadState)) {
      stop(`Upload did not finish in time (last state: ${uploadState || 'unknown'}). Check the item status in the Chrome Web Store dashboard.`);
    }
  }

  const afterUpload = await fetchStatus();
  if (afterUpload.takenDown === true) {
    stop('Item is marked as taken down. It was not submitted for review.');
  }
  if (afterUpload.crxVersion) crxVersion = afterUpload.crxVersion;
  if (crxVersion && crxVersion !== manifestVersion) {
    stop(`Uploaded CRX version ${crxVersion} does not match manifest.json version ${manifestVersion}.`);
  }

  const uploadedVersion = crxVersion || manifestVersion;
  console.log(`Upload accepted: version ${uploadedVersion}, state ${uploadState || 'SUCCEEDED'}`);
  console.log(`Warned: ${afterUpload.warned ? 'yes' : 'no'}`);

  // 4. Optional publish (submit for review).
  let publishState = 'NOT_SUBMITTED';
  let publishNote = '';
  if (options.submit) {
    const publishResult = await request('Publish', url(itemPath(':publish')), {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: '{}'
    });
    if (!publishResult.response.ok) {
      stop(`Upload succeeded (version ${uploadedVersion}) but publish failed (${safeErrorMessage(publishResult.response, publishResult.bodyText)}).`);
    }
    const publishJson = parseJson('Publish', publishResult.bodyText);
    publishState = publishJson.state || 'UNKNOWN';
    if (publishJson.warningInfo) {
      publishNote = redact(JSON.stringify(publishJson.warningInfo)).slice(0, 300);
      console.log(`Publish warning: ${publishNote}`);
    }
    console.log(`Publish request accepted: state ${publishState}`);
  } else {
    console.log('Upload complete. Submission for review was not requested; the item is not published.');
    publishNote = 'Submission was not requested.';
  }

  const finalStatus = await fetchStatus();
  console.log(`Submitted revision state: ${statusLine(finalStatus.submittedItemRevisionStatus)}`);
  console.log(`Published revision state: ${statusLine(finalStatus.publishedItemRevisionStatus)}`);
  console.log(`Warned: ${finalStatus.warned ? 'yes' : 'no'}; taken down: ${finalStatus.takenDown ? 'yes' : 'no'}`);

  summary([
    '### Chrome Web Store',
    `- Extension: \`${extensionId}\``,
    `- Version uploaded: \`${uploadedVersion}\``,
    `- Upload state: \`${uploadState || 'SUCCEEDED'}\``,
    `- Submission: \`${publishState}\`${publishNote ? ` (${publishNote})` : ''}`,
    `- Submitted revision: \`${statusLine(finalStatus.submittedItemRevisionStatus)}\``,
    `- Published revision: \`${statusLine(finalStatus.publishedItemRevisionStatus)}\``,
    `- Warned: ${finalStatus.warned ? 'yes' : 'no'}; taken down: ${finalStatus.takenDown ? 'yes' : 'no'}`
  ].join('\n'));
}

main().catch((error) => {
  if (error instanceof StopError) {
    console.error(`cws-publish: ${error.message}`);
    process.exitCode = error.code;
  } else {
    console.error(`cws-publish: unexpected error: ${redact(error?.message || String(error))}`);
    process.exitCode = 1;
  }
});
