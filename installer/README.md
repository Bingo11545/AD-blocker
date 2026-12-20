# FUTURE XY Windows Installer

`FUTURE-XY-Setup.cmd` starts `FUTURE-XY-Setup.ps1` with the built-in Windows
PowerShell (5.1 or newer). It is the simple setup for normal users.

The installer is separate from the extension. The extension never runs it and
never installs software from inside Chrome.

## What it does

1. Detects Windows version and architecture. Needs 64-bit Windows 10 or newer.
2. Checks Node.js 18 or newer. Installs the current Node.js 22 LTS MSI from
   nodejs.org if missing, after checking the official SHASUMS256.txt checksum.
3. Checks yt-dlp. Installs or updates the official yt-dlp.exe from GitHub
   releases, after checking SHA2-256SUMS.
4. Checks FFmpeg and FFprobe. Installs the official gyan.dev essentials build
   if missing, after checking its published SHA-256 checksum.
5. Copies the native messaging host into
   `%LOCALAPPDATA%\FUTURE XY\Download Engine`.
6. Writes the host manifest with your extension IDs in `allowed_origins`.
7. Registers the host in HKCU for each Chromium browser it finds (Chrome,
   Chrome Beta/Dev/Canary, Edge, Edge Beta/Dev, Brave, Chromium).
8. Runs a real engine ping through the installed host and checks every
   component.
9. Prints and saves the installation report. The last line is
   `FUTURE XY is ready!` only when every check passed.

Downloaded media files are never changed or deleted.

## Usage

Keep `installer\` and `native\` in the same parent folder (the release ZIP
already has this layout), or pass `-PayloadDir`.

```bat
FUTURE-XY-Setup.cmd -ExtensionId <chrome-web-store-id>
```

For development, add the unpacked ID too (comma separated):

```bat
FUTURE-XY-Setup.cmd -ExtensionId <store-id>,<unpacked-id>
```

You can also save the ID in `installer-config.json` next to the script:

```json
{ "extensionId": ["<store-id>"] }
```

Options:

| Option | Effect |
| --- | --- |
| `-ExtensionId <id[,id]>` | IDs for `allowed_origins`. Store ID for store installs. |
| `-DryRun` | Detect and show the plan. Change nothing. |
| `-Yes` | Answer yes to prompts. |
| `-Silent` | No prompts (implies `-Yes`). |
| `-ForceDeps` | Download and reinstall yt-dlp and FFmpeg. |
| `-SkipDeps` | Do not download tools. Useful with existing tools or tests. |
| `-Action uninstall` | Remove registry entries and program folder. |
| `-RemoveData` | With uninstall: also remove `%APPDATA%\FUTURE XY Download Engine`. |
| `-InstallRoot <dir>` | Override program folder (for tests). |
| `-DataRoot <dir>` | Override data folder (for tests). |
| `-NoRegistry` | Do not write registry entries (for tests). |
| `-NoElevate` | Never request elevation. |

## Update and reinstall

Run the installer again. It updates yt-dlp and FFmpeg when a newer official
release exists, keeps the engine job history and settings in
`%APPDATA%\FUTURE XY Download Engine`, and rewrites the host manifest.

## Uninstall

```bat
Uninstall-FUTURE-XY.cmd
```

The installer copies `Uninstall-FUTURE-XY.cmd` into the program folder. It
removes only the `com.futurexy.downloader` registry entries and the program
folder. It keeps engine data unless `-RemoveData` is used. Downloaded media is
never deleted.

## Tests

`scripts/installer-test.mjs` checks the script syntax, version logic, checksum
verification, sandboxed install/update/uninstall in temporary folders, manifest
validation, engine verification and cleanup. It does not install system
software or change real browser profiles.
