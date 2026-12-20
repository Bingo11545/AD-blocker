# Privacy and data

This document lists what FUTURE XY AdBlocker stores and which network requests
it makes. It matches the code in this repository.

## Summary

- No account, no sign-in, no sync, no analytics and no telemetry.
- No advertising, no tracking pixels and no external API service.
- All extension data stays in your browser profile on your computer.
- The optional local download engine runs on your computer and keeps its data in
  your Windows profile.

## Data stored on your computer

### Extension storage

`chrome.storage.local` in your browser profile holds:

- Settings: protection mode, category switches, filter list settings and custom
  list URLs, allowlist, pause timers, and UI state such as `lastOpenedFeature`
  and `lastFeatureSections`.
- Local statistics: per-domain and global counters, daily history, and top
  blocked domains. Counters are pruned over time and can be cleared in the UI.
- Custom filter rules and imported cosmetic rules.
- Link Saver data under the `linkSaver` key: saved links, titles, descriptions,
  favicons, tags, notes, categories and favorites.
- Media player data: saved playback positions, bookmarks and preferences.
- Filter list cache: the compiled rules and the download state of each list.

`chrome.storage.session` holds the matched-rule cursor. It is cleared when the
browser session ends.

The media player stores local media files in the browser's IndexedDB database
`fxy-media`, inside the extension origin. These files stay on your computer.

### Screen recordings and screenshots

Recording and screenshot capture happen inside the browser. The result is saved
with the browser's normal download function to your Downloads folder (or the
save location you choose). Nothing is uploaded.

### Native engine data

When you install the optional engine, it writes to
`%APPDATA%\FUTURE XY Download Engine`:

- `config.json`: the download folder you selected.
- `jobs\<jobId>.json`: job records, including the original URL you asked to
  download, progress, status and the final file path. The engine keeps these
  locally so the job list survives a browser restart.
- `engine.log`: a diagnostic log. Query strings are stripped from logged URLs.
- Temporary `.part` files and staging folders while a download runs.

Downloaded files are saved in the folder you choose. The engine does not
overwrite existing files.

## Network requests

The extension contacts the network only for these functions:

1. **Filter list updates** (when enabled, automatic or via **Update filters**):
   - `easylist.to` (EasyList, EasyPrivacy)
   - `easylist-downloads.adblockplus.org` (mirrors)
   - `secure.fanboy.co.nz` (mirrors)
   - `pgl.yoyo.org` (the Peter Lowe ad server list, if that list is enabled)
   - Any custom list URL that you enter in Settings.

   These requests fetch the list text. They do not send your browsing history or
   statistics. A failed primary host falls back to the built-in mirrors.

2. **Media probes** (when you scan a page, paste a URL, or open Video
   Downloader for a page): the extension sends `HEAD` or `GET` requests to media
   URLs found on that page or given by you, to read content type, size and
   whether the link works. For a YouTube page, it can request
   `www.youtube.com/oembed` to read the video title and author. Thumbnail images
   load from the site or from `i.ytimg.com`.

3. **Link Saver metadata** (when you save a pasted URL or save the current
   page): the extension fetches the page HTML to read its title, description and
   favicon link.

4. **Media playback**: embedded YouTube playback loads from
   `www.youtube-nocookie.com` or `www.youtube.com`, on your explicit action.
   Other media plays from the URL you open.

5. **Downloads**: files you request are downloaded from their source URL by the
   browser download function or by the local engine. The engine uses `yt-dlp` and
   `ffmpeg` on your computer for platform pages and runs them only for a job you
   start.

6. **Blocking and redirect rules**: Declarative Net Request rules block or
   redirect matching requests in the browser. The extension does not send
   blocked URLs to a server.

The extension has no code that uploads files, recordings, browsing history,
statistics or saved links. There is no remote code: all scripts are inside the
package.

The optional Windows installer runs separately, only when you start it. It
downloads Node.js from nodejs.org, yt-dlp from GitHub releases, and FFmpeg from
gyan.dev, and verifies each file against the official SHA-256 checksum before
use. The extension itself never downloads or runs the installer; it only shows
a guide and opens the installer page in a browser tab when you click the link.

## Permissions

| Permission | Use |
| --- | --- |
| `storage` | Local settings, statistics, rules and saved links |
| `declarativeNetRequest` | Blocking and redirect rules |
| `declarativeNetRequestFeedback` | Matched-rule reports for real statistics |
| `tabs` | Current tab domain, opening pages, per-tab attribution |
| `scripting` | Element picker and page tools on request |
| `contextMenus` | Right-click menu actions |
| `alarms` | Statistics flush, match polling and filter update schedule |
| `downloads` | Saving downloads and recordings |
| `nativeMessaging` | Optional local engine, only if you install it |
| `offscreen` | Media player engine and screenshot stitching |
| `clipboardWrite` | Copy link actions |
| `host_permissions: <all_urls>` | Content scripts, allow rules and filter updates on every site |

The extension does not request `cookies`, `history`, `webNavigation`,
`management`, `debugger`, `identity`, `webRequest` or `webRequestBlocking`.

## Message security

Messages from content scripts are limited to reporting and reading
configuration. Changes to settings or rules are accepted only from the
extension's own pages. Content senders are checked against real tabs of this
extension.

## How to delete your data

- Extension data: remove the extension in `chrome://extensions`, or clear its
  storage. Removing the extension deletes its `chrome.storage.local`,
  `chrome.storage.session` and IndexedDB data.
- Engine data: run `uninstall-windows.cmd --remove-data`. This deletes
  `%APPDATA%\FUTURE XY Download Engine`. Downloaded files are not deleted.
- Saved links: export JSON from Link Saver before you remove the extension.
