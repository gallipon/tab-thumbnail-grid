# Tab Thumbnail Grid

A browser extension for Firefox and Chrome that shows the tabs of the current window as a grid of page thumbnails, like the tab overview on iPad.

Thumbnails are stored only on your device. The extension never sends anything anywhere.

> The user interface is in English and Japanese, following the browser's language.

日本語: [README.ja.md](README.ja.md)

## Features

- Open the overview with **Alt+Shift+G** or the toolbar button; press it again or **Esc** to go back
- Search by title and URL; keyboard navigation (arrow keys, Enter, Delete)
- Drag a card to reorder the tab
- Duplicate tabs are marked and can be closed in one go (pinned tabs are kept)
- Sort by tab order, reverse order or last visited; adjustable thumbnail size and number of columns
- Recapture a thumbnail from its card (↻)
- Settings sit next to the search box when there is room, and move into the ⚙ menu when there is not
- Choose where the overview tab opens: next to the current tab or at the end
- Dark mode follows the system setting
- Works in private / incognito windows if you allow it. Their thumbnails are kept in memory only

### Firefox and Chrome differ in how thumbnails are taken

| | Firefox | Chrome |
|---|---|---|
| Tabs you are not looking at | Captured in the background without switching to them (`tabs.captureTab`) | Chrome has no API for this. The visible tab is re-captured every few seconds, so a tab keeps the last state you saw |
| Unloaded (discarded) tabs | "Load and capture": reloaded in the background, captured, then unloaded again | "Show and capture": each tab is brought to the front briefly, captured, then you return to the overview (asks for confirmation when done in bulk) |
| Favicons | Copied from the HTTP cache of the loaded page (`cache: "only-if-cached"`; never fetched) | Read from the browser's favicon store (`favicon` permission) |

## Install from source

**Firefox** — open `about:debugging#/runtime/this-firefox`, choose "Load Temporary Add-on…" and select `manifest.json` in this folder.

**Chrome** — build the Chrome folder first (Node.js 20.11 or later):

```sh
node tools/build-chrome.mjs
```

Then open `chrome://extensions`, turn on Developer mode, choose "Load unpacked" and select `dist/chrome`.

## Permissions and privacy

| Permission | Why |
|---|---|
| `tabs` | List the tabs with their titles and URLs |
| `activeTab` | Capture the tab you are looking at when you open the overview |
| `storage` | Save the settings (size, columns, sort order) |
| `scripting` (Firefox) | Inject `icon-reader.js` to copy a favicon from the page's HTTP cache |
| `favicon` (Chrome) | Read favicons from the browser's favicon store |
| `<all_urls>` | Capture tabs automatically (Firefox: also background tabs). Optional on Chrome; asked from the overview |

- No data is collected or sent. The extension itself makes no network requests. (When you choose to reload an unloaded tab to capture it, the page itself loads as usual.)
- Thumbnails and favicons are stored in the extension's IndexedDB (up to 400 thumbnails, oldest removed first). Private-window thumbnails go to `storage.session` (memory only) and are cleared when the last private window closes.

## Development

The code is plain JavaScript with no build step and no dependencies. Firefox and Chrome share the same files; only the manifest differs.

| File | Role |
|---|---|
| `compat.js` | Differences between Firefox and Chrome, detected by feature (`CAN_CAPTURE_BACKGROUND`, `HAS_FAVICON_API`), and message types |
| `db.js` | Thumbnail and favicon cache (IndexedDB), private-window cache (`storage.session`) |
| `capture.js` | Capturing and saving thumbnails, caching favicons, waiting for tabs to load |
| `background.js` | Background script / service worker: when to capture, opening and closing the overview |
| `icon-reader.js` | Firefox only. Content script that copies a favicon from the HTTP cache |
| `overview-*.js` | The overview page: `core` (state, settings, data), `dups`, `render`, `batch` (bulk capture), `input` (clicks, drag, keys, startup) |

Tools (Node.js 20.11 or later):

```sh
node tools/build-chrome.mjs   # dist/chrome/  — unpacked extension for Chrome
node tools/build-firefox.mjs  # dist/firefox.zip — package for addons.mozilla.org
node tools/make-icons.mjs     # icons/icon-*.png
node tools/check-i18n.mjs     # check _locales/*/messages.json against the code
```

When you add a file to the extension, add it to `tools/lib.mjs` as well.

User-facing text lives in `_locales/en/messages.json` and `_locales/ja/messages.json`. Use `t("key")` in scripts and `data-i18n="key"` (or `data-i18n-title`, `data-i18n-placeholder`, `data-i18n-aria-label`) in `overview.html`.

## License

[Mozilla Public License 2.0](LICENSE)
