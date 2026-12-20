# Release and CI/CD

Releases use one GitHub Actions workflow: `.github/workflows/release.yml`.
Every release is built from a repository commit; the workflow never changes
`manifest.json`.

## Versioning rules

- `manifest.json` `version` is the single source of truth.
- The version must have one to four numeric parts without leading zeros, for
  example `1.7.0`. Each part must be 65535 or less (Chrome extension rules).
- The release tag is exactly `v<version>`, for example `v1.7.0`.
- A tag that does not match `manifest.json` stops the workflow. Update
  `manifest.json` in a commit, then tag that commit.
- An existing GitHub Release for the same tag stops the workflow. Increase
  `manifest.json` version before you release again.
- The build refuses to overwrite an existing package for the same version unless
  `--overwrite` is given for a local rebuild.
- Each `dist/build-info.json` records the version, the tag, the full Git commit
  hash, the build time, the packaged file list and the SHA-256 of each ZIP.

## Workflow overview

Trigger:

- Push a tag that matches `v*`.
- Manual run (`workflow_dispatch`) with optional inputs:
  - `upload_to_chrome_web_store` (default `false`)
  - `submit_for_review` (default `false`)

Jobs:

1. **test** (all triggers): checks out the repository, sets up Node.js 22, then
   runs:
   - `node scripts/validate.mjs`
   - `node scripts/smoke-test.mjs`
   - `node scripts/engine-test.mjs`

   Any failure stops the run. Later jobs do not start.

2. **package** (needs `test`): checks the version and tag, detects Chrome Web
   Store secrets without printing them, runs
   `node scripts/build-release.mjs --tag <tag> --commit <sha> --out dist`,
   verifies the ZIP with `unzip` (manifest at root, version match, no excluded
   folders), writes the step summary, and uploads `dist/*` as an Actions
   artifact.

3. **release** (needs `test` and `package`; tag pushes only): checks that the
   GitHub Release does not exist, then runs `gh release create` with:
   - `future-xy-adblocker-v<version>.zip`
   - `future-xy-native-engine-v<version>.zip`
   - `future-xy-windows-installer-v<version>.zip`
   - `build-info.json`
   - all `.sha256` files

   This job has `contents: write`. All other jobs have `contents: read`.

4. **publish** (needs `test` and `package`): uploads the ZIP with the Chrome Web
   Store API v2. It runs only when all Chrome Web Store secrets exist AND upload
   is requested:
   - manual run: `upload_to_chrome_web_store` is true;
   - tag push: repository variable `CWS_UPLOAD_ON_TAG` is `true`.

   `scripts/cws-publish.mjs` checks the ZIP against `build-info.json`, gets an
   OAuth access token, checks the item status, uploads the ZIP, waits for an
   async upload to finish, reads the status again, and submits for review only
   when requested:
   - manual run: `submit_for_review` is true;
   - tag push: repository variable `CWS_SUBMIT_FOR_REVIEW` is `true`.

   If any credential is missing, the run is build-only. The summary states which
   secret names are missing. No upload and no publish happen.

Actions are pinned to full commit SHAs.

## Build locally

Requirements: Node.js 18 or newer. No npm packages are needed.

```bash
# Build the packages for the manifest version
node scripts/build-release.mjs --tag v1.7.0

# Options
#   --out <dir>       output folder (default: dist)
#   --tag <tag>       must equal v<manifest version>
#   --commit <sha>    commit hash recorded in build-info.json (default: GITHUB_SHA or git HEAD)
#   --overwrite       replace existing outputs for the same version

# Check the ZIP
unzip -l dist/future-xy-adblocker-v1.7.0.zip
unzip -p dist/future-xy-adblocker-v1.7.0.zip manifest.json
unzip -t dist/future-xy-adblocker-v1.7.0.zip
```

`dist/` files:

| File | Contents |
| --- | --- |
| `future-xy-adblocker-v<version>.zip` | Runtime folders (`assets`, `background`, `content`, `dashboard`, `filters`, `links`, `player`, `popup`, `recorder`, `screenshot`, `settings`, `utils`, `video`) and `manifest.json` at the root. No `scripts/`, `native/`, `docs/`, `.github/`, `.git/`, `_metadata/`, logs, archives or local machine files. |
| `future-xy-native-engine-v<version>.zip` | Files from `native/` plus a root `README.md`. No `com.futurexy.downloader.json` and no `fxy-engine-host.bat`. |
| `future-xy-windows-installer-v<version>.zip` | `installer/` setup script, launcher, config example and README, plus the `native/` engine payload. No `installer-config.json`, no host manifest and no launcher from a machine. |
| `build-info.json` | Name, version, tag, commit, build time, file lists, sizes and SHA-256 |
| `*.sha256` | Checksum files for both ZIPs |

The build script also checks package contents for private keys, the local
machine username, the local unpacked extension ID, personal paths, and
secret-like file names. It reads the finished ZIPs back and verifies the central
directory, `manifest.json` at the root and the manifest version.

## GitHub repository setup

1. Push the repository to GitHub. The workflow is on the default branch.
2. No repository secrets are needed for build-only releases.
3. Add these **Actions secrets** for Chrome Web Store upload:

   | Secret | Value |
   | --- | --- |
   | `CHROME_EXTENSION_ID` | The 32-letter extension ID from the Chrome Web Store item |
   | `CHROME_PUBLISHER_ID` | Publisher ID from the Chrome Web Store Developer Dashboard (API v2 needs it in the URL path) |
   | `CHROME_CLIENT_ID` | OAuth 2.0 client ID |
   | `CHROME_CLIENT_SECRET` | OAuth 2.0 client secret |
   | `CHROME_REFRESH_TOKEN` | OAuth 2.0 refresh token with scope `https://www.googleapis.com/auth/chromewebstore` |

4. Optional **Actions variables** (Settings > Secrets and variables > Actions >
   Variables):

   | Variable | Value | Effect |
   | --- | --- | --- |
   | `CWS_UPLOAD_ON_TAG` | `true` | A tag push uploads to the store (default: no upload) |
   | `CWS_SUBMIT_FOR_REVIEW` | `true` | Upload is also submitted for review (default: upload only) |

   Set neither variable if you want tag pushes to build and release only. Then
   use a manual run when you want to upload.

Secrets are only passed to the `publish` job steps as environment variables.
The workflow and scripts never echo secret values. Error messages are redacted.

## Chrome Web Store setup

The script uses the Chrome Web Store API **v2** (the v1 API is deprecated and
shuts down in 2027).

1. The item must already exist in the Chrome Web Store Developer Dashboard. The
   API cannot create a new item. The first upload must be done in the dashboard.
2. In the Google Cloud Console, enable the **Chrome Web Store API**.
3. Configure the OAuth consent screen.
4. Create an OAuth 2.0 client:
   - Type: **Web application** (for the OAuth Playground flow)
   - Add `https://developers.google.com/oauthplayground` to the authorized
     redirect URIs.
5. Open the OAuth Playground, use your own client ID and secret (gear icon),
   select the scope `https://www.googleapis.com/auth/chromewebstore`, authorize,
   and exchange the authorization code for tokens. Copy the refresh token.
6. Find the publisher ID in the Developer Dashboard under **Publisher >
   Settings** (or in the publisher URL).
7. Add the five secrets above in GitHub.
8. Run the workflow manually with `upload_to_chrome_web_store = true`. Enable
   `submit_for_review` only when you want the version submitted to review.

Upload and publish states are reported in the run log and the step summary:

- Upload accepted shows the uploaded version and state.
- Async uploads are polled with `fetchStatus` until they finish or fail.
- A taken-down item stops the upload.
- Without `submit_for_review`, the log says that submission was not requested and
  the item is not published.
- If publish fails after a good upload, the job fails and the log says that the
  upload succeeded but publish failed.

## Manual tasks after a tag push

1. Open the GitHub Release and check the assets and notes.
2. If the Chrome Web Store upload was not requested, upload the ZIP manually in
   the Developer Dashboard, or run the workflow manually with upload enabled.
3. Download the `future-xy-native-engine-v<version>.zip` asset or rebuild it
   locally. The Windows installer is not signed. Windows may show a SmartScreen
   warning.
4. Install the engine and check it with **Check engine** in Video Downloader.

## Limitations

- The workflow was checked locally with `node scripts/validate.mjs`,
  `node scripts/smoke-test.mjs`, `node scripts/engine-test.mjs` and
  `node scripts/build-release.mjs`. Real GitHub Actions runs and real Chrome
  Web Store calls need repository secrets and a published store item, so they
  must be checked on GitHub.
- Chrome Web Store upload needs an existing item and a valid publisher ID.
- The native engine is Windows-only and is shipped as a separate ZIP.
