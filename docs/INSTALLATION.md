# Installation

This guide covers the extension (from source, from a ZIP, or from the Chrome Web
Store) and the optional Windows download engine. See [PRIVACY.md](PRIVACY.md) for
what data the extension stores and which network requests it makes.

## Requirements

| Part | Needs |
| --- | --- |
| Extension | Chrome, Edge, Brave or another Chromium browser, version 111 or newer |
| Native engine (optional) | Windows 10/11, Node.js 18 or newer |
| Platform-page downloads (optional) | `yt-dlp`; `ffmpeg` for merged video and audio |

The extension has no runtime dependencies and no build step.

## Install the extension

### Load unpacked (development or personal use)

1. Get the source folder. `manifest.json` must be at its root.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the folder that contains `manifest.json`.
5. Optional: pin the extension to the toolbar.
6. Open the popup once. The first filter list download starts within a few minutes,
   or immediately when you press **Update filters**.

The ID shown on `chrome://extensions` is derived from the folder path. It changes
if you move the folder. The native engine manifest must name this ID when you use
the unpacked build.

### ZIP package

The release workflow builds `future-xy-adblocker-v<version>.zip`. To make one
yourself:

```bash
node scripts/build-release.mjs --tag v1.7.0
```

The ZIP contains only runtime files, with `manifest.json` at the root. Extract it
to a folder, then load that folder as unpacked. The ZIP is not signed. A Chrome
Web Store build is signed by the store.

### Chrome Web Store

If the extension is published, install it from its store page. The store assigns
the extension ID. Use that same ID for the native engine.

## Install the Windows native engine (optional)

The engine lets Video Downloader save platform pages (for example YouTube),
audio-only formats and merged formats through `yt-dlp` and `ffmpeg`. Direct
`http(s)` media files work without it. The engine runs on your computer, writes
only to your download folder and engine data folder, and sends nothing to any
server.

### Simple setup (recommended): FUTURE XY Windows installer

Use the `future-xy-windows-installer-v<version>.zip` release asset. Extract it,
then run:

```bat
installer\FUTURE-XY-Setup.cmd -ExtensionId <extension-id>
```

Use the 32-letter Chrome Web Store ID for a store install. For development, add
the unpacked ID from `chrome://extensions` too:

```bat
installer\FUTURE-XY-Setup.cmd -ExtensionId <store-id>,<unpacked-id>
```

You can also save the ID in `installer-config.json` next to the setup script:

```json
{ "extensionId": ["<extension-id>"] }
```

The installer asks for your permission before it changes anything. Then it:

1. Checks 64-bit Windows 10 or newer.
2. Checks Node.js 18+. If missing, it installs the current Node.js 22 LTS MSI
   from nodejs.org after checking the official SHASUMS256.txt checksum. This
   step needs administrator rights and shows the Windows permission prompt.
3. Checks yt-dlp. If missing or old, it installs or updates the official
   `yt-dlp.exe` from GitHub releases after checking SHA2-256SUMS.
4. Checks FFmpeg and FFprobe. If missing, it installs the official gyan.dev
   essentials build after checking its SHA-256 checksum. The update check
   compares the published checksum with the installed state.
5. Copies the engine and host files to
   `%LOCALAPPDATA%\FUTURE XY\Download Engine`.
6. Writes the host manifest and launcher there. `allowed_origins` contains the
   extension IDs you gave. Each ID is validated as 32 letters a-p.
7. Registers `com.futurexy.downloader` in HKCU for each Chromium browser it
   finds on the computer (Chrome, Chrome Beta/Dev/Canary, Edge, Edge
   Beta/Dev, Brave, Chromium). No other keys are changed.
8. Runs a real engine ping through the installed files and checks Node.js,
   yt-dlp, FFmpeg and FFprobe. It writes `install-report.txt` and ends with
   `FUTURE XY is ready!` only when every check passed.

Nothing is downloaded from an unknown site. Every download is verified against
the official checksum before it is used.

Options and details are in [installer/README.md](../installer/README.md).
`-DryRun` shows the plan without changes. `-ForceDeps` reinstalls tools.

### Connect the extension

1. Restart Chrome (or reload FUTURE XY on `chrome://extensions`).
2. Open Video Downloader. The engine check runs automatically.
3. The status line must read **Local engine ready**. If a component is missing,
the panel lists the exact component and shows the installer link. Press
**Check engine** after setup to reconnect.

The engine saves files to `%USERPROFILE%\Downloads\FUTURE XY Downloads` by
default. You can change the folder in Video Downloader.

### Manual setup for development

The engine files are also in `native/` and in
`future-xy-native-engine-v<version>.zip`. With Node.js, yt-dlp and FFmpeg
already installed, run from the project folder:

```bat
native\install-windows.cmd --extension-id <extension-id>
```

This writes the host manifest and launcher in `native/` and registers Chrome and
Edge in HKCU. It needs no administrator rights. `--node <path>` selects a
specific `node.exe`; `install-settings.cmd` (copied from the example) stores
local values for the ID and Node path.

## Update the engine

Run the installer again. It updates yt-dlp and FFmpeg when a newer official
release is available, keeps the engine files current, and keeps all job history,
settings and downloaded files. Reinstall never deletes unrelated files in the
program folder.

## Uninstall the native engine

### Simple installer

Run the uninstaller copied into the program folder:

```bat
"%LOCALAPPDATA%\FUTURE XY\Download Engine\Uninstall-FUTURE-XY.cmd"
```

Or run the setup script with options:

```bat
FUTURE-XY-Setup.cmd -Action uninstall
FUTURE-XY-Setup.cmd -Action uninstall -RemoveData
```

This removes only the `com.futurexy.downloader` HKCU entries and the program
folder `%LOCALAPPDATA%\FUTURE XY\Download Engine`. Engine data in
`%APPDATA%\FUTURE XY Download Engine` is kept unless `-RemoveData` is used.
Downloaded media files are never deleted.

### Manual setup

```bat
native\uninstall-windows.cmd
native\install-windows.cmd uninstall --remove-data
```

This removes only the Chrome and Edge HKCU entries and the generated
`com.futurexy.downloader.json` and `fxy-engine-host.bat` in `native/`.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| "Node.js was not found" | Node.js is not on `PATH` | Install Node.js 18+ or pass `--node` |
| "Node.js 18 or newer is required" | Old Node.js | Install a newer Node.js and pass its path with `--node` |
| "No extension id was given" | No computed or configured ID | Pass `--extension-id` with the store ID or the unpacked ID |
| "not installed for this browser" | Registry entry or `allowed_origins` is wrong | Run the installer with the correct extension ID, then reload the extension |
| Store install cannot start the engine | Host manifest still lists the unpacked ID | Run the installer again with the store ID, then restart Chrome |
| "Local engine connected, but installation is incomplete" | One or more tools are missing | Read the listed component, run the Windows installer again, then press Check engine |
| "yt-dlp was not found" | Optional tool is missing | Run the Windows installer again, then restart the browser |
| "The folder ... is not available" | Configured folder is missing or read-only | Choose another folder in Video Downloader |
| Checksum verification failed | Download was altered or incomplete | Check the connection and run the installer again. Nothing from that file was installed. |

## After an update

- Extension update: reload the extension on `chrome://extensions`. No reinstall
  is needed for unpacked builds at the same path. If you move the folder, run the
  engine installer again.
- Engine update: replace the engine files and run `install-windows.cmd` again.
  Jobs and settings stay in `%APPDATA%\FUTURE XY Download Engine`.
