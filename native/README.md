# FUTURE XY Download Engine

An optional local helper that the FUTURE XY extension can talk to through Chrome's
**native messaging** channel. It exists because `chrome.downloads` can only save a
single direct URL: platform pages that publish their media as separate audio and video
streams need a real local tool. This engine runs on your own computer, saves to your
own folder, and sends nothing anywhere.

```
popup → service worker → native messaging host → detached worker → yt-dlp + ffmpeg → your disk
```

Two programs, two jobs:

| File | Role |
| --- | --- |
| `fxy-engine.mjs` | The native messaging host Chrome starts on demand. Validates the request, writes a job file, launches the worker, answers questions about jobs, opens files/folders. Never downloads. |
| `fxy-worker.mjs` | One detached Windows process per download. Owns yt-dlp, ffmpeg, progress and cancellation. Has no pipe back into Chrome, so closing the popup cannot stop it. |

## What it is and is not

- **It is** a small Node.js program started by Chrome on demand, plus a detached worker
  per download. It reads metadata, lists the formats a source really publishes,
  downloads the one you pick, reports real progress, and honours cancellation.
- **It is not** a service, a daemon, or a website. Nothing is uploaded, there is no
  account, no API key and no cloud.
- **No DRM bypass.** Encrypted or protected streams are refused, never decrypted.
- **No credentials.** The engine never reads cookies, browser profiles, logins or
  tokens, and never passes them to anything.
- **Explicit action only.** A download starts only when you press Download.

## Requirements

| Component | Needed for | Notes |
| --- | --- | --- |
| Node.js 18+ | the engine itself | https://nodejs.org |
| `yt-dlp` | platform pages (YouTube and similar) | `winget install yt-dlp.yt-dlp` |
| `ffmpeg` | merging separate video + audio | `winget install Gyan.FFmpeg` |
| Chrome or Edge | native messaging | already installed |

Direct `http(s)` media files do **not** need `yt-dlp` or `ffmpeg`; the engine fetches
them itself. YouTube support appears only when `yt-dlp` is on your `PATH`, and the
extension says so instead of pretending.

## Install (Windows)

For normal users, use the separate Windows installer: extract
`future-xy-windows-installer-v<version>.zip` and run
`installer\FUTURE-XY-Setup.cmd -ExtensionId <store-or-unpacked-id>`. It installs
Node.js, yt-dlp, FFmpeg/FFprobe and this host with checksum checks and verifies
the engine. The steps below are the manual route for development.

1. Install Node.js 18 or newer and make sure `node --version` works in a terminal.
2. Optional, for platform pages: install `yt-dlp` and `ffmpeg` (see the table above)
   and confirm `yt-dlp --version` and `ffmpeg -version` work.
3. Run the installer from this folder. Open the folder first (or use the full path): in
   a terminal that is sitting in `C:\Windows\System32`, `native\install-windows.cmd`
   does not exist, which is the "The system cannot find the path specified" error.
   With the project at `C:\Users\you\Documents\ad\AD-blocker`, use:

   ```bat
   "C:\Users\you\Documents\ad\AD-blocker\native\install-windows.cmd"
   ```

   Or `cd` into the project, then run `native\install-windows.cmd`.

   ```bat
   install-windows.cmd
   ```

   If Node is not on `PATH`, pass it explicitly:

   ```bat
   install-windows.cmd --node "C:\Program Files\nodejs\node.exe"
   ```

4. **Choose the extension ID.** The host manifest must list the extension in
   `allowed_origins`. The installer never invents an ID:
   - **Chrome Web Store install:** pass the store ID from the item URL or from
     `chrome://extensions`:

     ```bat
     install-windows.cmd --extension-id abcdefghijklmnopabcdefghijklmnop
     ```

   - **Unpacked install:** the installer computes the unpacked ID with
     `extension-id.mjs` when this folder is inside the project folder. You can
     also copy the ID shown on `chrome://extensions` and pass it with
     `--extension-id`.
   - **Saved settings:** copy `install-settings.cmd.example` to
     `install-settings.cmd` in this folder and set `FXY_EXTENSION_ID` (and
     optionally `FXY_NODE_EXE`). The installer reads that file first; flags
     override it. Do not share or commit `install-settings.cmd`.

   The installer writes `fxy-engine-host.bat` (a launcher that runs the engine with the
   Node.js it found) and `com.futurexy.downloader.json` next to it, checks optional
   tools, and registers the manifest in
   `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.futurexy.downloader` and
   `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.futurexy.downloader`.
   It needs no administrator rights and does not modify unrelated files.

   Two manifest details matter and are handled for you: Chrome launches `path` directly
   and has **no `args` field**, so the host must be an executable or `.bat` (that is what
   the launcher is for), and `allowed_origins` must name the exact extension ID. If you
   move an unpacked extension folder, run the installer again.

5. Reload the extension on `chrome://extensions`, open the Video Downloader and press
   **Check engine**. The status line should read “Local engine ready”.

## Uninstall (Windows)

```bat
uninstall-windows.cmd
```

This is the same as `install-windows.cmd uninstall`. It removes only the two
registry entries and the generated files `com.futurexy.downloader.json` and
`fxy-engine-host.bat`. Engine data in `%APPDATA%\FUTURE XY Download Engine` is
kept by default. Add `--remove-data` to delete it too:

```bat
uninstall-windows.cmd --remove-data
```

Downloaded files are never deleted. Delete this folder yourself after all
downloads finish.

Full option list: `install-windows.cmd --help`.

## Download folder

Default: `%USERPROFILE%\Downloads\FUTURE XY Downloads`, created on first use (it is
created if missing, and a folder that disappears or is not writable is reported with a
readable error instead of a silent failure).

Change it with **Choose folder** in the Video Downloader (Windows folder picker), or by
editing `%APPDATA%\FUTURE XY Download Engine\config.json`:

```json
{ "downloadDir": "D:\\Video\\Saved" }
```

The engine only writes inside the configured folder, and never overwrites an existing
file — it appends ` (1)`, ` (2)`, and so on.

## How a download survives the popup closing

1. The popup asks the service worker, which sends one native message.
2. The host writes `%APPDATA%\FUTURE XY Download Engine\jobs\<jobId>.json` with the
   request, then spawns `fxy-worker.mjs` with `detached: true, stdio: 'ignore'` and
   replies with the job id. The host process can now exit — it is only an API.
3. The worker downloads, updating that JSON file with percent, speed, ETA, stage and
   errors. Files download under a temporary name (`.fxy-<jobId>.part`) or in a staging
   folder (`.fxy-<jobId>\` for merged streams) and are renamed to the final name only
   after the transfer — and the ffmpeg merge — has succeeded.
4. Reopening FUTURE XY reads the same files through the `jobs` action, so running,
   completed and failed downloads all come back, with their real paths.

Cancellation is a `<jobId>.cancel` flag file. The worker stops its yt-dlp/ffmpeg process
tree, deletes its temporary files and marks the job `cancelled`; if the worker does not
react, the host kills the tree and finalises the job itself.

## Protocol

Chrome native messaging framing: a 4-byte little-endian length followed by that many
UTF-8 bytes of JSON.

Requests:

```json
{ "id": "1", "action": "ping" }
{ "id": "2", "action": "probe", "params": { "url": "https://…" } }
{ "id": "3", "action": "download", "params": { "jobId": "j1", "url": "https://…", "formatId": "137", "needsAudio": true, "title": "…" } }
{ "id": "4", "action": "job", "params": { "jobId": "j1" } }
{ "id": "5", "action": "jobs", "params": { "limit": 40 } }
{ "id": "6", "action": "cancel", "params": { "jobId": "j1" } }
{ "id": "7", "action": "retry", "params": { "jobId": "j1" } }
{ "id": "8", "action": "openFile", "params": { "path": "C:\\…\\Clip.mp4" } }
{ "id": "9", "action": "openFolder", "params": { "path": "C:\\…\\Clip.mp4" } }
{ "id": "10", "action": "setDir", "params": { "dir": "D:\\Video\\Saved" } }
{ "id": "11", "action": "chooseDir" }
```

Responses: `{ "id": "…", "ok": true, "data": { … }, "error": null }` or
`{ "id": "…", "ok": false, "data": null, "error": "readable reason" }`.

A job as returned by `job`/`jobs`:

```json
{
  "jobId": "job-…", "title": "…", "url": "…", "quality": "1080p MP4 + merged audio",
  "status": "downloading", "stage": "Downloading", "percent": 42, "speed": 1048576,
  "eta": 12, "bytesReceived": 1048576, "totalBytes": 2500000,
  "outputFilename": "Clip [id].mp4", "outputFolder": "C:\\Users\\you\\Downloads\\FUTURE XY Downloads",
  "finalPath": "", "exists": false, "error": "", "startedAt": 0, "updatedAt": 0, "finishedAt": 0
}
```

Statuses: `queued`, `downloading`, `processing`, `merging`, `completed`, `failed`,
`cancelled`. Because the job is a file, no progress events are needed: the extension
polls `job` only while something is active, and nothing is lost when a port closes.

Actions must be one of the listed names; anything else is rejected. Every URL must be
`http`/`https`, and `openFile`/`openFolder` only accept paths that belong to a real
FUTURE XY download.

## Running it by hand

The engine speaks the same protocol on stdin/stdout, so it can be tested without Chrome.
See `scripts/engine-test.mjs` in the extension project for a complete example.
`node verify-engine.mjs` sends one real ping through this protocol and prints a JSON
result with every component status (`node`, `ytDlp`, `ffmpeg`, `ffprobe`) and `ready`.
The Windows installer uses it for its final check.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| “not installed for this browser” | registry entry or `allowed_origins` missing | re-run `install-windows.cmd`, then reload the extension |
| “Error when communicating with the native messaging host” | `path` points at something Chrome cannot launch (for example `node.exe` with arguments) | re-run the installer so `path` is the generated `fxy-engine-host.bat` |
| “Chrome blocked the local engine” | manifest path is wrong or moved | re-run the installer from the current folder |
| “yt-dlp was not found” | optional tool missing | `winget install yt-dlp.yt-dlp`, restart Chrome |
| “found no downloadable formats” | live, private, region-locked or paid video | nothing to fix — the engine does not bypass those |
| Download stops when the popup closes | the old engine downloaded inside the host process | update to this version — the worker is now detached; check the job list, the file is still being written |
| “The folder … is not available” | the configured drive/folder was removed or is read-only | choose another folder with **Choose folder** |
| Log file | `%APPDATA%\FUTURE XY Download Engine\engine.log` | useful when reporting a problem |

## License and responsibility

The engine is part of this project and carries the same licence. It uses your own local
tools to fetch content you ask for. Downloading may be restricted by the source's terms
of service or by copyright; only save material you own or are permitted to save.
