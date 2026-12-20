# FUTURE XY AdBlocker

A lightweight, privacy-first ad, tracker and pop-up blocker for Chrome and
Chromium-based browsers (Edge, Brave, Opera). Manifest V3, no build step, no
dependencies, no account, no remote telemetry.

Everything the extension knows lives in `chrome.storage.local` inside your own
browser profile.

---

## Contents

1. [Features](#features)
2. [Install (load unpacked)](#install-load-unpacked)
3. [How it works](#how-it-works)
4. [Permissions and why they exist](#permissions-and-why-they-exist)
5. [Using the popup](#using-the-popup)
6. [Video Downloader](#video-downloader)
7. [Screen Recorder](#screen-recorder)
8. [Link Saver](#link-saver)
9. [Dashboard](#dashboard)
10. [Settings](#settings)
11. [Filter lists and updates](#filter-lists-and-updates)
12. [Custom filter rules](#custom-filter-rules)
13. [Block this element](#block-this-element)
14. [Statistics: what is real and what is not](#statistics-what-is-real-and-what-is-not)
15. [Testing checklist](#testing-checklist)
16. [Privacy](#privacy)
17. [Troubleshooting](#troubleshooting)
18. [Building a ZIP package](#building-a-zip-package)
19. [Development](#development)
20. [Known limitations](#known-limitations)

---

## Features

- **Advertisement blocking** through five bundled Declarative Net Request rulesets
  plus converted EasyList/EasyPrivacy rules, covering banner ads, video ad requests,
  Google ad networks, sponsored units, third-party ad scripts, ad images/media and
  injected ad frames.
- **Pop-up and pop-under blocking** via a content-script guard on `window.open` and
  notification permission prompts, plus DNR blocking of curated pop-under and forced
  redirect networks. A click or key press immediately before the call is treated as a
  legitimate user action and is never blocked.
- **Tracker blocking**: analytics, advertising identifiers, tracking pixels, known
  fingerprinting and session-replay scripts, with three protection modes.
- **Cosmetic filtering**: conservative generic selectors, per-site packs (YouTube, X,
  Reddit, Twitch, Spotify and others), your picked elements and imported cosmetic
  rules. Strict mode adds aggressive selectors.
- **Custom rules** in EasyList-compatible syntax with live validation, import/export,
  and clear reporting of unsupported lines.
- **Website allowlist**, temporary pause (5/30/60 minutes or custom), and
  domain-scoped exceptions.
- **Real local statistics**: per-site and global counters, daily history, top blocked
  domains, and honest reporting when Chrome does not expose a data source.
- **Video Downloader**: finds direct MP4/WebM/M4V/Ogg media the page exposes, with
  real download progress, cancel, open and “show in folder” through `chrome.downloads`.
  Streaming manifests, DRM and YouTube are reported honestly, never faked.
- **Screen Recorder**: records a tab, window or the whole screen to WebM (VP9/VP8 +
  Opus) with microphone mixing, pause/resume, playback and local saving.
- **Link Saver**: saves the current page, a pasted URL, a link from the context menu
  or `Alt+Shift+S`, with favorites, tags, notes, custom categories, search, sorting,
  duplicate detection and JSON/bookmark import and export — all local.
- **Context menu**: block element, whitelist site, temporarily disable, save this
  page/link/selection, open Link Saver, open dashboard.
- **No account, no telemetry and no cloud service.** The extension contacts the
  network only to download filter lists, inspect media links you scan or paste,
  read page metadata for Link Saver, and download files you request. See
  [docs/PRIVACY.md](docs/PRIVACY.md).

---

## Install (load unpacked)

1. Download or clone this folder so that `manifest.json` sits directly inside it.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the folder containing `manifest.json`.
5. Pin the extension if you want the popup one click away.

Chrome may offer to "read and change all your data on all websites". That is the
standard warning for content scripts plus declarative net request rules; the
extension never reads page content beyond the element you explicitly pick.

After loading, open the popup once. The first filter list download happens
automatically within a few minutes (or immediately via **Update filters**).

To install in a Chromium browser that only accepts `.crx`/Web Store packages, see
[Building a ZIP package](#building-a-zip-package). For all install options and the
optional Windows download engine, see [docs/INSTALLATION.md](docs/INSTALLATION.md).

---

## How it works

| Layer | File | Responsibility |
| --- | --- | --- |
| Service worker | `background/service-worker.js` | Lifecycle, alarms, tabs, context menus, message validation, state assembly |
| Rules manager | `background/rules-manager.js` | Settings → enabled static rulesets + dynamic rules, staged fallbacks, rule budget |
| Statistics | `background/statistics.js` | Batched local counters, match polling, daily buckets, pruning |
| Filter updater | `background/filter-updater.js` | HTTPS download, compile, cache, per-list error recovery |
| Compiler | `utils/filter-compiler.js` | EasyList subset → DNR rules + cosmetic rules |
| Content scripts | `content/*.js` | Pop-up guard (`popup-guard.js`, injected into the page's own JS world), cosmetic CSS, element picker |
| Video scanner | `background/video-scanner.js` | Page-world media discovery, re-validated in the worker |
| Link capture | `background/link-capture.js` | Saves pages and arbitrary links for Link Saver |
| Link store | `utils/link-store.js` | Local link/category store, normalisation, import/export |
| UI | `popup/`, `dashboard/`, `settings/`, `video/`, `recorder/`, `links/` | Six pages, all reading real extension state |

Filtering uses **static rulesets** that ship with the extension:

| Ruleset | File | Rules | Blocks |
| --- | --- | --- | --- |
| `ads` | `filters/default-rules.json` | 228 | Ad networks, sponsored units, ad servers |
| `trackers` | `filters/trackers.json` | 82 | Analytics, pixels, ad identifiers |
| `thirdparty` | `filters/third-party.json` | 36 | Third-party requests to ad/tracking hosts |
| `redirects` | `filters/redirects.json` | 33 | Pop-under and forced-redirect navigations (top level) |
| `privacy` | `filters/privacy.json` | 19 | Fingerprinting, session replay, visitor intelligence (Strict) |

Dynamic rules (up to Chrome's `MAX_NUMBER_OF_DYNAMIC_RULES`, 30,000 in current
Chrome, 5,000 on older builds) carry:

- site allowlist rules (`allowAllRequests`) - priority 1000
- temporary pause rules - priority 1100
- your custom rules - priority 2 (10 with `$important`)
- converted remote list rules - budget `listRuleLimit`, default 6,000

Rule ids encode their category (`1xxxxx` ads, `2xxxxx` trackers, `4xxxxx`
redirects, `6xxxxx` allow rules, `7xxxxx` custom, `8xxxxx` remote), which is how
statistics are attributed without a giant lookup table.

**Failure handling.** If Chrome rejects one rule group, the manager re-applies the
remaining groups in stages (allowlist first, then custom, then remote lists) and
writes the failure into the extension status, which the popup and dashboard display.
Protection is never silently disabled; if the final apply fails you see it.

**Service worker restarts.** All state lives in storage. A settings fingerprint is
stored with the applied ruleset state; on a cold start the worker compares the
fingerprint and re-applies only when it differs. The matched-rule cursor lives in
`chrome.storage.session` so a restart does not double count.

---

## Permissions and why they exist

| Permission | Reason |
| --- | --- |
| `storage` | Settings, statistics, custom rules (local only) |
| `declarativeNetRequest` | Network blocking rules |
| `declarativeNetRequestFeedback` | Reading Chrome's matched-rule reports so counters reflect real blocks |
| `tabs` | Current tab domain in the popup, opening the dashboard, per-tab attribution |
| `scripting` | Injecting the element picker on demand |
| `contextMenus` | Right-click actions |
| `alarms` | 1-minute stats flush/match poll and periodic filter updates |
| `downloads` | Video Downloader downloads, progress/cancel/open and the recording file save |
| `nativeMessaging` | Optional local FUTURE XY Download Engine, used only when you install it |
| `host_permissions: <all_urls>` | Content script on every site, allow rules, filter updates |

The `Alt+Shift+S` shortcut is declared under `commands` (not a permission) and can be
changed at `chrome://extensions/shortcuts`. `tabCapture` and `activeTab` are **not**
requested: the recorder uses `getDisplayMedia`, whose picker already covers tab,
window and screen capture with Chrome's own permission dialog, and scanning uses the
already-granted `tabs`/`scripting`/host permissions.

Not requested: `webRequest` (MV2 blocking is gone), `notifications`, `history`,
`cookies`, `identity`, `management`, `unlimitedStorage`.

---

## Using the popup

- **Master switch** turns all filtering on or off.
- **Current website** shows the domain and a status pill: Protected, Whitelisted,
  Paused, Disabled, or "Not a website" on `chrome://` pages.
- **Whitelist site / Remove from allowlist** edits the allowlist instantly.
- **Pause 30 min** pauses protection for that domain; the popup shows the resume time.
- **Block element** starts the picker on the current page.
- **Statistics**: this site's blocked requests, total blocked, ads, trackers,
  pop-ups and today, plus a weekly summary and a last-updated stamp. The section
  shows a loading shimmer, an error box and an empty state instead of fake zeros.
- **Update filters** downloads the enabled remote lists and reports the result.
- **Dashboard** and the gear icon open the dashboard and settings pages.

Four tabs sit under the header: **Ad Blocker**, **Video**, **Recorder** and **Links**.
The Video tab splits into **Paste URL** and **Downloads**; the Recorder tab splits into
**Recorder** (source, audio switches, Record/Pause/Resume/Stop, timer, save status) and
**Recordings** (the real files Chrome saved, with Open and Folder buttons).

The last feature and its last sub-section are written to `chrome.storage.local` as
`lastOpenedFeature` (`adblocker`, `video-downloader`, `screen-recorder`, `link-saver`)
and `lastFeatureSections` (`{ video: 'paste' | 'downloads', recorder: 'recorder' |
'recordings' }`) on every deliberate click, never on a restore or a hover. Opening the
popup restores both; an id that no longer exists falls back to the dashboard.

---

## Video Downloader

Open it from the popup's **Video** tab (or **Open Video Downloader**) at
`video/video.html`.

- **What it finds.** Direct media URLs in `<video>`/`<source>` elements, `<a download>`
  links, `og:video`/`twitter:player:stream`/`contentUrl` meta tags, and media entries
  in `PerformanceResourceTiming`. Resolution, duration and poster are read from the
  page when the element exposes them.
- **Scanning** runs `pageScan()` in every frame with `chrome.scripting.executeScript`
  (`world: 'MAIN'`). Everything it returns is re-validated in the service worker:
  only `http(s)` URLs without credentials, only known media extensions. The page's
  data is never trusted as a download instruction.
- **Downloads** go through `chrome.downloads` into a `FUTURE XY Downloads` subfolder,
  with live percentage, byte count, cancel, open and “show in folder”. Failures show
  Chrome's own interruption reason.
- **File cards.** Every detected direct file is a card with its own **Download**
  button, in the popup list and on the page. A card shows the format, the real
  filename, resolution and size when they are known, reports live percentage, can be
  cancelled, and is disabled once that file is saved so it cannot be queued twice.
- **What it refuses.** HLS/DASH manifests (`m3u8`, `mpd`) are listed as *stream*, not
  as downloadable; blob/MSE playback, DRM-protected video and signed-session streams
  cannot be saved by the browser. Platform pages are handed to the optional local
  engine (below) instead of being parsed here.

### Paste a video link

The paste panel exists in both surfaces (the popup's **Video** tab and
`video/video.html`) and is built from one shared module, `utils/media-client.js`, so the
two cannot drift apart.

1. Paste or type a URL and press **Detect** (**Paste** reads the clipboard first,
   **Clear** empties the panel).
2. `background/media-probe.js` validates the URL — only `http`/`https`, no embedded
   credentials, no `javascript:`/`data:`/`file:`/`blob:`, length capped, host checked.
3. It then asks the server itself: `HEAD`, falling back to a one-byte ranged `GET`.
   That yields the **real** content type, byte size and post-redirect URL. Nothing is
   downloaded at this stage and nothing is sent to a third party.
4. **Title**, **format**, **file size** and **source** come from that response.
   **Resolution** and **duration** are read by loading the URL into a detached
   `<video preload="metadata">`; what the browser cannot decode is shown as
   **Unknown**, never guessed.
5. **Quality** lists only what the URL actually exposes. A direct file has exactly one
   source, and the panel says so instead of inventing 720p/1080p entries.

Behaviour per response type:

| Server response | Result |
| --- | --- |
| `video/*` or `audio/*` | Downloadable, with the real format and size |
| media extension with a generic type (`octet-stream`) | Downloadable, with a note that Chrome will save the bytes as served |
| `text/html` | “That link is a web page, not a video file…” and no download |
| other `text/*` / unknown types | “not a video or audio file” and no download |
| HLS (`m3u8`) / DASH (`mpd`) | Reported as a manifest that cannot be stored as one file |
| `401`/`403`/`404`/`429`/`5xx` | The HTTP status is named, with what it means |
| YouTube URL | Official destinations only (see below) |

**Download engine.** `background/download-manager.js` owns every transfer:

- `chrome.downloads.download` into `Downloads/FUTURE XY Downloads/`, sanitised filename,
  `conflictAction: 'uniquify'`.
- Duplicate prevention: the worker refuses a URL that is already downloading, even
  when the second request comes from the other surface.
- Live progress via the `fxy:download-status` route (percentage, bytes, paused state),
  cancel, and readable failure reasons mapped from Chrome's own error codes.
- A local history (`chrome.storage.local` → `mediaDownloads`, last 60 entries) with
  open file / show folder / cancel, and a **Clear history** action that never deletes
  files from disk.

**YouTube.** `youtube.com/watch?v=`, `youtu.be/`, `/shorts/`, `/embed/`, `/live/`,
`/v/` and `/watch/` on any YouTube subdomain are recognised, and the video id is
validated (`[A-Za-z0-9_-]{6,20}`) before anything is requested. A YouTube address
without a usable id is reported as exactly that instead of being treated as a media
file.

Recognition, metadata and download capability are three separate states:

| State | Where it comes from |
| --- | --- |
| URL recognised | Local parsing of the address |
| Title, channel, thumbnail | YouTube's public oEmbed endpoint (no cookies, no login) |
| Duration and formats | Only from the local engine, only if you installed it |
| Download available | Only when a real format was reported |

Nothing is estimated. Without the engine the panel shows the real title, channel and
thumbnail, keeps duration and formats at **Unknown**, offers no download button, and
says that the local engine is required.

**Local download engine (optional).** Chrome's download API cannot save a video that a
platform publishes as separate audio and video streams. `native/fxy-engine.mjs` is the
small Node.js native-messaging host Chrome starts on demand; `native/fxy-worker.mjs` is
the detached worker process that owns each download:

```
popup → service worker → native messaging host → detached worker → yt-dlp + ffmpeg → disk
```

The host validates the request, writes a job file and launches the worker — it never
downloads anything itself. Because the worker is a separate Windows process with no
pipe back into Chrome, a download keeps running when the popup closes, when the MV3
service worker is suspended and after Chrome restarts. Each job is a JSON file in
`%APPDATA%\FUTURE XY Download Engine\jobs\`, which is what lets a reopened popup list
running, finished and failed downloads with their real paths, speeds and errors.

- It uses **your** `yt-dlp` (and `ffmpeg` for merging separate audio/video streams) if
  you installed them, and says clearly when they are missing rather than pretending.
- It starts only when you press **Download**; the extension never starts work by
  itself, and no popup timer keeps a transfer alive.
- It never reads cookies, profile data or tokens, never uploads anything, and there is
  no server, account or API key.
- Encrypted/DRM streams, private videos, paywalls and logins are refused, not bypassed.
- Every file is written to a temporary name (or a staging folder for merged streams)
  and moved to its final name only after the transfer — and the merge — succeeded.
  Temporary files are removed on success and cancellation, and kept on failure so a
  retry can resume from what was already downloaded.
- Files are written only inside the configured folder (default
  `Downloads\FUTURE XY Downloads`, changeable with **Choose folder**), and existing
  files are never overwritten.

**Simple Windows setup.** Use the `future-xy-windows-installer-v<version>.zip`
release asset, extract it, and run:

```bat
installer\FUTURE-XY-Setup.cmd -ExtensionId <chrome-web-store-id>
```

It checks Windows, installs Node.js 22 LTS if missing, installs or updates yt-dlp
and FFmpeg/FFprobe from official sources with SHA-256 checksum checks, copies the
native host to `%LOCALAPPDATA%\FUTURE XY\Download Engine`, writes the host manifest
with your extension IDs, registers the host for detected Chromium browsers (HKCU),
verifies every component through a real engine ping, and prints a report that ends
with `FUTURE XY is ready!` only when all checks pass. It asks for permission before
changes and can be cancelled. Run it again to update; uninstall with
`Uninstall-FUTURE-XY.cmd` from the program folder. See
[`installer/README.md`](installer/README.md) and
[`docs/INSTALLATION.md`](docs/INSTALLATION.md).

For development, the manual installer still works (`native/install-windows.cmd`,
documented in [`native/README.md`](native/README.md)).

The Video Downloader checks the engine automatically when it opens. When everything
is installed the status reads **Local engine ready**. If a component is missing, the
panel lists exactly which component (Node.js, yt-dlp, FFmpeg or FFprobe) is missing,
shows a short installation guide and a link to the installer page, and **Check engine**
reconnects after setup. The extension never installs software itself: it only shows
the guide and opens the installer page in a browser tab. **Choose folder** opens a
Windows folder picker. Without the engine, direct media files still download exactly
as before through `chrome.downloads`.

### Downloader messaging contract

Every downloader message answers with a structured result:

```js
{ success: true, data: { ... } }
{ success: false, error: 'Readable reason' }
```

`mediaRequest()` in `utils/media-client.js` never rejects, applies a 15-second timeout,
retries once on a closed port, and translates Chrome's `runtime.lastError` text into
plain language. A worker that is asleep, restarted or gone therefore produces a message
the user can act on instead of a spinner or
“The message port closed before a response was received.”

---

## Screen Recorder

The controls are in the popup's **Recorder** tab. `recorder/recorder.html` offers the
same controls plus quality and frame rate in a full page. Both are controllers for the
same recorder.

- **Architecture.** The capture lives in an offscreen document
  (`recorder/offscreen.html`, `chrome.offscreen` with the `DISPLAY_MEDIA` and
  `USER_MEDIA` reasons) — Chrome's supported way to keep a `getDisplayMedia` session
  alive when the popup closes. The popup and the recorder page send `START`, `PAUSE`,
  `RESUME`, `STOP` and `STATUS` messages through the service worker and render the
  state the worker persisted in `chrome.storage.local` under `recorderState`. Closing
  the popup, closing the recorder tab or switching pages does not interrupt a
  recording. A Manifest V3 service worker has no MediaRecorder, so none is attempted
  there.
- Capture type: browser tab, application window or entire screen, chosen in Chrome's
  own picker (`displaySurface` hints, `selfBrowserSurface: 'exclude'`).
- Audio: optional system/tab audio plus an optional microphone, mixed through one
  `AudioContext`. The popup asks for microphone permission itself before the offscreen
  engine starts, because only a visible page can show that prompt.
- Format: the best supported WebM codec from `MediaRecorder.isTypeSupported()`
  (VP9+Opus, VP8+Opus, then VP9/VP8/WebM). There is no MP4 encoder, so MP4 is never
  promised.
- State model: `idle`, `recording`, `paused`, `stopping`, `processing`, `saved`,
  `failed`. The timer is computed from stored timestamps, not a popup interval, so it is
  correct after reopening and a closed popup cannot fabricate progress.
- Stop finalises the WebM and hands it to the worker, which saves it with
  `chrome.downloads` into
  `Downloads\FUTURE XY Downloads\future-xy-recording-YYYYMMDD-HHMMSS.webm`. `saved` and
  its absolute path are only reported once the download reports `complete` and the file
  exists; every other outcome is `failed` with the real reason (cancelled permission,
  disk full, denied folder, missing engine) and can be retried.
- Tracks are stopped and the `AudioContext` closed on stop, on error, when you end
  sharing from Chrome's bar, and on a MediaRecorder error. A stored `recording` state
  whose engine has gone (for example after reloading the extension) becomes an honest
  failure instead of a frozen timer.
- Recording requires an explicit click and Chrome's permission; it never starts on its
  own, and a second recording cannot start while one is running.

---

## Link Saver

Open it from the popup's **Links** tab or `links/links.html`.

### Saving

- **Save this page** in the popup, **Save current tab** on the dashboard, the
  `Alt+Shift+S` shortcut, or a manual URL.
- The popup button reports its real state: `Save this page` → `Saving…` (disabled while
  the request is in flight) → `Saved`. On a page that is already saved the button reads
  `Saved` as soon as the popup opens, and pressing it refreshes the stored metadata and
  `updatedAt` instead of creating a second record. Failures leave the button usable for
  a retry and show the actual reason.
- The optional **Notes** field is stored with the page and cleared after a successful
  save. `Enter` in that field saves as well.
- Title, favicon and `meta description` are captured best effort in a single script
  injection that is capped at 4 seconds. A page that blocks injection (Chrome Web
  Store) or has no metadata still saves, and the popup says which part was missing.
- Chrome-owned pages (`chrome://…`, `about:`, `devtools:`, `view-source:`, other
  extensions) are refused with a clear explanation before anything is written, and the
  button is disabled there.
- Right-click: **Save this page**, **Save this link**, **Save selected text with this
  page** (stored as the note) and **Open Link Saver**.
- Every URL is normalised: only `http(s)`, no credentials, lower-case host, default
  ports removed. Query strings and hash fragments are **kept**, because they can point
  at different content.
- The record is written with `chrome.storage.local` (key `linkSaver`) before success is
  reported, so the popup, the dashboard and the history all read the same stored value.
  Each record carries `savedAt` and `updatedAt`; the shape is
  `{ id, url, title, domain, favicon, description, notes, categoryId, tags, favorite,
  savedAt, updatedAt, visitedAt }`.

### Saving messages

Saving uses the same contract as the rest of the extension (`utils/messaging.js`):

- `sendRequest()` in the popup resolves `{success:true, data}` or
  `{success:false, error}`, never rejects and never waits forever.
- The worker answers every routed message exactly once — inside `try/catch`, with a
  per-route watchdog — so an exception, a stalled injection or a sleeping worker cannot
  close the message port silently.
- Channel failures are translated into readable text; Chrome's raw
  “The message port closed before a response was received.” is never shown.

### Organising

- Built-in categories: Unsorted, Work, Development, Learning, Entertainment,
  Shopping. Create, rename and delete custom ones; **All links** and **Favorites** are
  virtual filters.
- Deleting a category never deletes links: if it holds any, a dialog asks which
  category they should move to first.
- Tags, notes, favorites and an edit dialog with URL/title/category/tags/notes.
- Instant local search across title, URL, domain, category, tags, notes and the saved
  description; sorting by newest, oldest, alphabetical or recently visited.
- Duplicate detection runs before saving: an existing URL is updated in place
  (metadata, notes and `updatedAt`), so the same page is never stored twice.

### Import and export

- **Export JSON** writes the normalised store (`extension: future-xy-link-saver`).
- **Export bookmarks** writes a Netscape `bookmarks.html` grouped by category, which
  Chrome/Firefox/Edge can import.
- **Import** accepts that JSON, an array of links, or a browser bookmark HTML export
  (folders become categories). Every entry is validated, duplicates are skipped and
  the report counts added / duplicate / invalid / new categories.

### Storage

One `chrome.storage.local` key, `linkSaver`, capped at 10,000 links, with a version
number and defensive normalisation: corrupted or hostile imports cannot break the UI
or inject markup (everything is rendered with `textContent`).

---

---

## Dashboard

- Protection status, active mode, allowlisted and paused counts.
- Total blocked and today's total.
- Advertisement, tracker, pop-up, redirect, cosmetic-hit and site counters.
- A 14-day activity chart, with 7-day and 30-day totals, drawn on a canvas from the
  locally stored daily buckets.
- Most blocked domains with share bars.
- Website activity: domain, blocked count, last activity, protection status.
  **Clear history** removes the per-domain table while keeping totals;
  **Reset statistics** clears everything (settings/rules are untouched).
- Protection details: enabled rulesets, dynamic rule count, custom/remote rule
  counts, request-counter availability, remote list status and errors.

---

## Settings

### Protection modes

| Mode | Behaviour |
| --- | --- |
| Basic | Ads + pop-up/redirect protection + cosmetic filtering. Trackers are not blocked. |
| Balanced (default) | Adds tracker and third-party blocking. |
| Strict | Adds fingerprinting/telemetry rules and aggressive cosmetic hiding. |

**Strict mode compatibility impact:** it can break SSO widgets, embedded players,
comment systems, cookie banners, A/B testing and “sign in with …” flows on some
sites, because those scripts are often served from the same domains as
fingerprinting/telemetry code. Whitelist a site or use Balanced if something breaks.

### Blocking switches

Each switch is independent and maps to real rules:

- Advertisement blocking → `ads` ruleset + custom rules.
- Tracker blocking → `trackers` (and `privacy` when enabled) rulesets.
- Third-party request blocking → `thirdparty` ruleset.
- Redirect & pop-under protection → `redirects` ruleset.
- Pop-up blocking → content script guard for `window.open` and notification prompts.
- Cosmetic filtering → stylesheet injection + element rules.

### Filter lists

- Bundled rulesets can be switched off individually (the `ads` ruleset always follows
  the Advertisement blocking switch).
- Remote lists (EasyList, EasyPrivacy, Peter Lowe's list by default) can be toggled,
  have their HTTPS URL edited, and are validated before use. Auto-update every 12
  hours can be switched off.
- Each remote list row shows converted rule counts, cosmetic rule counts, last
  update time, or the download error.

### Allowlist, paused sites, blocked elements

Add domains manually, remove entries, resume paused sites, and delete element rules
from the settings page. Duplicate entries are ignored.

### Data

Export settings (JSON) and custom rules (TXT), import them back, clear statistics, or
reset the whole configuration. Imports are validated: foreign JSON is rejected and
invalid values fall back to defaults.

---

## Filter lists and updates

- Bundled rulesets are regenerated with `python scripts/build-filters.py`.
- Remote lists are fetched with `fetch()` from the URLs in Settings, capped at 8 MB,
  with a 25-second timeout, `credentials: 'omit'` and HTTPS only.
- The compiler supports: `||domain^` anchors, wildcards, `@@` exceptions,
  `$third-party`, `$~third-party`, `$important`, `$domain=`, resource type options,
  bare hostnames, and domain-scoped `##` cosmetic rules.
- Skipped by design, with a counted reason: regular expressions, `$csp`, `$redirect`,
  `$removeparam`, `$popup`, generic cosmetic rules, and cosmetic pseudo classes that
  DNR/CSS cannot express.
- A failed download keeps the previously converted rules for that list, so an
  unreachable server never leaves you unprotected. The error is shown in the popup,
  dashboard and settings.
- Clicking **Update filters** while offline reports the failure instead of pretending
  to have updated.

Chrome limits: 30,000 rules per static ruleset, 50 enabled static rulesets, and
`MAX_NUMBER_OF_DYNAMIC_RULES` dynamic rules (30,000 current, 5,000 older). The
updater respects `listRuleLimit` and truncates with a warning.

---

## Custom filter rules

Examples:

```
||ads.example.com^
||metrics.example.com^$third-party,script
@@||example.com/ads/allowed^
/ads/banner/*
example.net
example.org##.sticky-ad
```

Rules are compiled and validated when you press **Save custom rules**. The feedback
panel reports how many network and cosmetic rules were compiled and lists the first
lines that were skipped, with the exact reason. Nothing is applied silently.

Limits: 5,000 custom network rules, 2,000 cosmetic rules from text, 3,000 stored
element/picker rules.

---

## Block this element

1. Right-click an ad (or use **Block element** in the popup).
2. The element is highlighted; click it to hide it for that site.
3. The generated CSS selector is validated, stored locally and applied immediately.
4. Remove it any time under **Settings → Blocked elements**.

Selectors are built from an id, data attribute, or a short tag/class path that
matches exactly one element. If no safe selector can be produced, the picker reports
it instead of saving a rule that might hide more than intended.

---

## Statistics: what is real and what is not

- Ad/tracker/redirect counters come from Chrome's
  `declarativeNetRequest.getMatchedRules()`, i.e. rules Chrome actually matched. Each
  matched rule is counted once (deduplicated with a timestamp cursor kept in session
  storage) and attributed to the tab's domain.
- Pop-up counters come from the content script intercepting real `window.open` /
  notification requests that were denied.
- Element counters come from elements that matched injected cosmetic selectors.
- If `getMatchedRules()` is unavailable or errors in a given Chrome build, the app
  records that fact and shows a warning. It does **not** invent numbers. Pop-up and
  cosmetic counters keep working regardless.
- Daily aggregates are pruned after `statsDays` (default 90), and per-domain entries
  are capped at 500 sites, dropping the least recently active.

A click that happens more than 1.5 seconds before a `window.open` is considered
programmatic. That is what makes pop-under blocking possible; a legitimate popup
delayed by more than 1.5 seconds of async work may be blocked. Whitelist the site if
that happens.

---

## Testing checklist

Load the extension, open a normal site and work through these. Each line is something
the implementation records or performs for real.

**Statistics**

1. Open a page with ads; the popup's *This site*, *Total blocked*, *Ads*, *Trackers*,
   *Today* and *Week* figures increase and *Updated* refreshes.
2. Switch tabs and reopen the popup: the domain and per-site counter follow the active
   tab. `chrome://` pages show "This browser page" with no site statistics.
3. Reload the extension and restart Chrome: totals persist (storage), and the popup
   shows a loading state before the first response instead of zeros.
4. **Reset statistics** in the dashboard works only when pressed; nothing else clears
   counters.

**Video Downloader**

1. Scan a page with an HTML5 `<video src=".../clip.mp4">`: a card appears with format
   and resolution, and **Download** writes it to `Downloads/FUTURE XY Downloads/`.
2. Watch the percentage, cancel a download in progress, then use **Open file** /
   **Show folder** on a finished one.
3. Scan an HLS page: the item is marked *stream* and explains why it cannot be saved.
4. Every detected file card has a visible **Download** button; with three files on the
   page, three buttons appear and each one saves only its own file.
5. Paste the YouTube URL `https://www.youtube.com/watch?v=5GNbiuggXVk`: the real
   title, channel and thumbnail appear, duration and formats stay **Unknown** unless
   the local engine is installed, and the notice says the engine is required. The same
   works for `youtu.be/…`, `/shorts/…` and `/embed/…`.
6. Paste `https://www.youtube.com/watch?v=short`: it is reported as an address without
   a video id, not as a media file.
7. With the engine installed (`native/README.md`), the same link lists the real formats
   and downloads the chosen one; without it, **Check engine** explains what is missing.
8. Start an engine download, then close the popup immediately and use another tab or
   another program. Reopen FUTURE XY: **Background downloads** still lists the job with
   live percentage, speed and time left, and it reaches **Completed** with the real file
   path. **Open file** plays the file and **Show folder** selects it in Explorer.
9. Cancel a running engine download from that list: it becomes *Cancelled* and no
   partial file is left in the folder. Cut the network mid-download: it fails with a
   readable reason and **Retry** starts a fresh job.
10. Keep the old steps below: they cover direct files.
9. **Paste a direct MP4/WebM URL** and press **Detect**: the title, format, file size
   and (when the browser can decode the file) resolution and duration appear. Press
   **Download video** and watch the percentage reach 100%.
6. **Paste a normal web page URL**: the panel explains it does not expose a directly
   downloadable video and the download button stays disabled.
7. **Paste an invalid or unsupported URL** (`javascript:…`, `not a url`, empty): each
   gets its own readable error and no download starts.
8. **Paste an expired link** (a URL that returns 404/403): the HTTP status is named.
9. **Cancel** a large download from the panel; it reports *Cancelled* and the history
   entry updates. Start the same file twice and confirm the second attempt is refused
   as already downloading.
10. **Paste a YouTube watch URL**: platform notice, official links, no download button.
11. Terminate the service worker on `chrome://extensions` (or leave the popup idle for
    a while) and press **Detect** again: the worker wakes up and the request is served.

**Screen Recorder**

1. Pick a tab, press **Start recording**, accept Chrome's prompt, then pause, resume
   and stop. The timer freezes while paused.
2. Play the result, save it, and confirm the file appears in your downloads and plays.
3. Enable the microphone and confirm Chrome asks for it; deny it and confirm recording
   continues without audio and says so.
4. Press Chrome's own **Stop sharing** bar: the recording finishes and the tracks are
   released (the live preview clears).

**Link Saver**

1. Save the current page from the popup, the dashboard, the context menu and
   `Alt+Shift+S`; check the title, domain, favicon and description.
2. Paste the same URL again: the duplicate dialog offers **Update existing entry**.
3. Create, rename and delete a category; deleting one with links asks where to move
   them.
4. Search by title, URL, tag and note; change the sort order.
5. Export JSON and a bookmarks HTML file, then import both into a fresh profile.
6. Restart Chrome and confirm the library is unchanged.

---

## Privacy

- No account, no sync, no analytics, no telemetry and no external API service.
- Network requests happen only for filter list downloads (EasyList, EasyPrivacy and
  the optional Peter Lowe list, with mirrors and any custom URL you set), media
  probes for links you scan or paste, page metadata fetch when Link Saver saves a
  URL, playback and downloads you start. Blocked URLs are never sent to a server.
- No browsing history is collected. Only per-domain counters (`domain → count`) are
  stored so the popup can show "blocked on this site"; they are pruned and can be
  cleared at any time.
- Saved links, categories, tags and notes also live in `chrome.storage.local` under
  the `linkSaver` key. There is no bookmark sync and no server.
- Screen recordings never leave the machine: the captured stream is encoded locally
  and saved with a normal browser download. Nothing is uploaded, and the extension has
  no upload code path at all.
- Video Downloader only requests media URLs the page itself exposed, and downloads
  them with Chrome's download manager.
- Settings, statistics and rules live in `chrome.storage.local`; the service worker
  never sends them anywhere.
- Messages from content scripts are limited to reporting and reading configuration.
  Anything that changes settings or rules requires the sender to be one of the
  extension's own pages, and content senders are verified to be real tabs of this
  extension.
- No remote code: all JavaScript is packaged in the extension, satisfying MV3's CSP.
- Custom rules and imported settings are validated before they can affect blocking.

**Honest limits:** no blocker can stop every tracker or fingerprinting technique.
Strict mode reduces surface area; it does not make you anonymous.

---

## Troubleshooting

**Nothing is blocked on a site.**
Check the master switch, the site pill (whitelisted/paused?), and whether the
category switch for the request type is on. Reload the page after changing rules.

**A site is broken after enabling Strict.**
Switch to Balanced, or whitelist the site from the popup. Ads/analytics scripts are
frequently shared with login, comments or cookie-consent widgets.

**Filters say "not downloaded yet".**
Press **Update filters**. Corporate networks and offline machines cannot reach
`easylist.to`; the bundled rulesets still work.

**"EasyList: Failed to fetch" / "EasyPrivacy: Failed to fetch".**
That message meant the list host could not be reached at all (a network or DNS failure,
not an HTTP error). Each list now has independent mirrors, and a failed download is
retried once on the next mirror instead of failing the whole update: EasyList and
EasyPrivacy fall back to `easylist-downloads.adblockplus.org` and
`secure.fanboy.co.nz`, so a blocked primary no longer stops filtering from updating.
The panel now reports, for example, "easylist.to could not be reached (network or DNS
problem)" only when every mirror fails, and the previously downloaded rules stay active
in that case. If you replaced a list URL yourself in Settings, that URL is tried first
and the built-in mirrors are used after it.

**"Request counters unavailable".**
Chrome did not expose `getMatchedRules` (older builds or a policy restriction). Ad and
tracker request totals will not increase; pop-up and element counts still do. Nothing
is fabricated.

**Statistics look lower than before.**
Matched rules without an active document are only reported for five minutes, and
matches tied to closed tabs are counted without domain attribution. Events that
happen while the service worker is waking up are picked up by the next one-minute
tick.

**Popup shows "This browser page".**
`chrome://`, `chrome-extension://` and Web Store pages cannot be modified by
extensions.

**"Chrome does not allow injecting into this page".**
Element picking is not available on PDF viewers, the Web Store, or other protected
pages.

**After reloading the extension, protection briefly stops.**
Reloading an unpacked extension disables and re-enables its rules; the worker
re-applies state on install. Reload the affected tab if cosmetic rules look stale.

**Settings changed but the page behaves the same.**
DNR changes apply to new requests immediately; cosmetic CSS applies on reload.

**Video Downloader finds nothing.**
The page probably streams through HLS/DASH or MSE (`blob:` URLs), or the media needs a
signed session. Those cannot be saved as one file, and the page says so instead of
offering a broken button. DRM and YouTube are intentionally unsupported.

**A video download is interrupted.**
The panel shows Chrome's own reason (for example `SERVER_FORBIDDEN` or `NETWORK_FAILED`).
The site may require cookies or a referer the download does not send; use **Retry
download** or save the file manually.

**The recorder produced no file / no MP4.**
Chrome records WebM only. If Chrome cannot share the selected surface you get a clear
message; check `chrome://settings/content/screenCapture` and that another capture app
is not holding the display. Nothing is recorded until you press **Start recording** and
accept the prompt.

**Link Saver says a URL is already saved.**
An existing entry with the same normalised URL exists. Use **Update existing entry** to
refresh its title, notes, tags and category, or **Keep it as it is**.

**A bookmark import added fewer links than expected.**
Duplicates are skipped and non-HTTP entries (`javascript:`, `chrome://`, `file:`) are
rejected. The toast reports added / duplicate / invalid counts.

---

## Building a ZIP package

Use the build script. It needs Node.js 18 or newer and no npm packages:

```bash
# manifest.json version is the source of truth; the tag must be v<version>
node scripts/build-release.mjs --tag v1.7.0
```

The script writes to `dist/`:

- `future-xy-adblocker-v<version>.zip`: runtime folders only, with `manifest.json`
  at the root. No `scripts/`, `native/`, `docs/`, `.git/`, `.github/`, `_metadata/`,
  logs, archives or local machine files.
- `future-xy-native-engine-v<version>.zip`: the optional Windows engine files.
- `build-info.json` and `.sha256` files: version, tag, Git commit, file lists and
  checksums.

The script writes the ZIP itself, reads it back, and checks that `manifest.json`
parses and has the manifest version. It also scans package content for private
keys, personal paths and local machine files. The ZIP is not signed. For a signed
package, upload the ZIP to the Chrome Web Store.

For the full CI/CD workflow (tests, ZIP build, GitHub Release, optional Chrome Web
Store upload), see [docs/RELEASE.md](docs/RELEASE.md). The workflow is
`.github/workflows/release.yml`. It runs on `v*` tags and on manual dispatch.

The `declarativeNetRequestFeedback` permission is allowed but reviewable, so explain
the statistics use case in the store submission form.

---

## Development

Requirements: Chrome 111+, Python 3.9+ (only for regenerating assets), Node 18+ (only
for the validation scripts). The extension itself has no runtime dependencies and no
build step.

```bash
# Regenerate bundled rulesets from the curated lists
python scripts/build-filters.py

# Regenerate PNG icons
python scripts/make-icons.py

# Exercise the optional native engine's protocol (spawns the host like Chrome does)
node scripts/engine-test.mjs

# Validate manifest, rulesets, page references and message types
node scripts/validate.mjs

# Compile/validate the pure JS logic (compiler, validators, storage helpers)
node scripts/smoke-test.mjs

# Build extension and native-engine ZIP packages into dist/
node scripts/build-release.mjs --tag v1.7.0

# Chrome Web Store API v2 upload (needs CHROME_* environment variables)
node scripts/cws-publish.mjs --zip dist/future-xy-adblocker-v1.7.0.zip --build-info dist/build-info.json

# Parse every JS file
for f in background/*.js content/*.js popup/*.js dashboard/*.js settings/*.js utils/*.js video/*.js recorder/*.js links/*.js; do
  case "$f" in
    content/*) node --check "$f" ;;
    *) cat "$f" | node --input-type=module --check ;;
  esac
done
```

After changing source, click the reload icon on `chrome://extensions` and reload any
open tabs.

Docs: [Installation](docs/INSTALLATION.md), [Release and CI/CD](docs/RELEASE.md),
[Privacy](docs/PRIVACY.md).

---

## Known limitations

- Chrome does not let MV3 extensions block a popup that is opened by a real user
  click; user-initiated pop-ups and payment windows are intentionally allowed.
- Movie/streaming DRM players and server-side ad insertion cannot be fully blocked.
- Some video ads (server-side stitched) are invisible to any request-level blocker.
- `##` cosmetic rules cannot use procedural filters (`:has-text`, `:matches-css`),
  and generic cosmetic rules from remote lists are skipped to avoid hiding legitimate
  content.
- Request counters depend on Chrome exposing matched-rule data; the UI states this
  plainly rather than estimating.
- The remote compiler converts a conservative subset of EasyList. The dashboard shows
  converted, skipped and truncated counts per list.
- Cookies/consent banners are not a target; only ad containers and promotional
  overlays are hidden.
- Video Downloader saves direct files itself. Platform pages need the optional local
  engine and a user-installed `yt-dlp`; without them the UI says so and no download is
  offered. DRM removal and cookie/session capture are out of scope by design.
- The local engine cannot be tested from the project's automated scripts: native
  messaging needs a registered host in the real browser profile. Its protocol is
  covered directly by `scripts/engine-test.mjs`, but a full Chrome round trip and any
  real YouTube download require those tools on your machine.
- A pasted direct file is a single rendition: resolution and duration depend on the
  browser decoding it, and there are no alternative qualities to choose from. No
  transcoding or “upscaling” happens.
- Metadata that the server does not expose (resolution before decoding, duration for
  audio-only files, sizes behind chunked responses) is shown as **Unknown**.
- Probe requests use the extension's `<all_urls>` host permission. Hosts that block
  automated or credential-less requests cannot be inspected and are reported as
  unreachable rather than retried with cookies.
- The recorder outputs WebM only (no bundled MP4/H.264 encoder) and cannot capture a
  protected surface Chrome refuses to share, including some DRM video.
- Link Saver is local-only: no browser bookmark sync, no cross-device sync, and a
  cleared browser profile clears the library (export JSON first).
- Screen capture cannot be automated end-to-end by the project's test scripts; it
  needs a real screen and Chrome's picker, so it is verified manually.

## YouTube floating downloader (v1.4.0)

A floating **FUTURE XY** button is injected on YouTube watch pages
(`www.youtube.com/watch`, `m.youtube.com`). It is draggable (position persisted in
`chrome.storage.local`), singleton-guarded, and follows single-page navigation via
`yt-navigate-finish` / `yt-page-data-updated` / `popstate` plus a 700 ms URL
watcher — no duplicates.

- **Scan Video** — uses the local FUTURE XY Download Engine (`enginePing` +
  `engineProbe`) to list real formats/qualities. When the engine is missing or
  finds no formats, the panel says so honestly instead of fabricating qualities.
- **Copy Link** — copies the canonical `https://www.youtube.com/watch?v=VIDEO_ID`
  and shows `Video link copied!`. Clipboard failures are reported gracefully.
- **Download** — starts a real yt-dlp job on disk; progress survives popup close
  because jobs live in the service worker and the native host.

## Whole-page video scanner

The popup's **Scan Page Videos** button scans only the active tab, only on request.
It detects `<video>`, `<source>`, direct MP4/WebM links, lazy/dynamic videos and
videos inside same-origin or extension-accessible iframes (via `allFrames: true`).
Cross-origin or sandboxed frames that cannot be read are listed under
"Embedded frames that could not be scanned" instead of being silently skipped.
Streaming manifests (HLS/DASH) and in-page blob streams are reported as not
downloadable. Results show title, thumbnail, site, format, real resolution, duration,
size and a shortened URL, with per-item Download + Copy link, Download all eligible,
Scan again and Clear results. Empty and error states are explicit.
