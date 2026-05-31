# Messenger CDP Exporter

Export the currently opened Messenger conversation from a Chromium-based browser using raw Chrome DevTools Protocol (CDP). The script writes JSON, Markdown, a browsable HTML website, and a local asset folder for images/media so temporary Messenger URLs are preserved before they expire.

No Playwright. No Puppeteer. No external packages.

## Requirements

- macOS, Linux, or Windows with Node.js available.
- A Chromium-based browser running with remote debugging enabled.
- A Messenger conversation already opened in that browser.
- CDP target list reachable at `http://localhost:9222/json/list` by default.

Chromium-based browsers include Chrome, Edge, Brave, Arc, Chromium, and other compatible browsers.

## Browser Setup

Start a Chromium-based browser with remote debugging enabled. Example:

```bash
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222
```

For Arc or another Chromium browser, use the browser-specific executable path, but keep the same flag:

```bash
--remote-debugging-port=9222
```

Then open Messenger and load the conversation you want to export.

## Quick Start

From this project folder:

```bash
cd "/Users/mcclave/Documents/Code/19 cyro charles"
node export-messenger-cdp.js --out-dir ./exports --base-name messenger-export
```

Outputs:

```text
exports/messenger-export.json
exports/messenger-export.md
exports/messenger-export.html
exports/messenger-export-assets/
```

Open the `.html` file in a browser to view the exported conversation.

## Common Commands

Full export from the first opened Messenger thread:

```bash
node export-messenger-cdp.js --out-dir ./exports --base-name messenger-export
```

Target a specific Messenger thread URL fragment:

```bash
node export-messenger-cdp.js --out-dir ./exports --base-name charles-export --target-url "100091252209725"
```

Use a different CDP port:

```bash
node export-messenger-cdp.js --port 9223 --out-dir ./exports --base-name messenger-export
```

Run a short test export:

```bash
node export-messenger-cdp.js --max-scrolls 2 --out-dir ./exports --base-name test-export
```

Keep media URLs only and skip downloads:

```bash
node export-messenger-cdp.js --no-download --out-dir ./exports --base-name links-only
```

Repair an existing export by downloading missing assets and regenerating Markdown/HTML:

```bash
node export-messenger-cdp.js --repair-json exports/messenger-export.json
```

Disable terminal keybinds:

```bash
node export-messenger-cdp.js --no-keybinds --out-dir ./exports --base-name messenger-export
```

## Terminal Controls

When keybinds are enabled and the terminal is interactive:

- `p`: pause/resume
- `q`: stop scrolling and write captured export
- `Ctrl+C`: stop scrolling and write captured export

The script prints the stop reason before writing outputs.

## How Export Works

The script connects to the browser over raw CDP:

1. Reads `http://localhost:9222/json/list`.
2. Finds an opened Messenger thread target.
3. Connects to the target WebSocket.
4. Extracts visible message rows from the DOM.
5. Scrolls upward to load older messages.
6. Repeats until older messages stop appearing.
7. Downloads assets.
8. Writes JSON, Markdown, HTML, and asset files.

The default stop rule is `--stale-limit 10`: if 10 scroll attempts produce no new messages, the export stops.

## Output Files

### JSON

The `.json` file is the program-friendly source of truth.

It includes:

- export metadata
- source URL
- conversation name
- status notices
- messages
- replies
- reactions
- deleted message placeholders
- theme/system events when loaded
- assets and links
- download results
- stop diagnostics

### Markdown

The `.md` file is a readable export.

It includes:

- latest-first message order
- message text
- reply text
- reactions
- deleted/system/theme events
- image HTML tags
- local image paths
- original source URLs as fallback references

Images render with local-first HTML:

```html
<img src="messenger-export-assets/asset-00001.jpg" data-source-url="https://..." onerror="this.onerror=null;this.src=this.dataset.sourceUrl">
```

### HTML Website

The `.html` file is a static website for browsing the conversation.

Features:

- latest-first default view
- opens at latest message
- scroll upward to view older messages
- search
- media filter
- deleted filter
- image lightbox
- local images first
- remote fallback image URL
- hover/focus name and timestamp
- clickable reply previews that jump to the referenced message when matched
- reaction display
- theme/system event display when captured

### Assets Folder

The `-assets/` folder stores downloaded images/media/files.

Example:

```text
messenger-export-assets/
  asset-00001-efee3358f9.jpg
  asset-00002-0502b5cd3b.webp
```

The JSON, Markdown, and HTML files reference these local paths.

## JSON Shape

Top-level structure:

```json
{
  "schemaVersion": 1,
  "generator": "export-messenger-cdp.js",
  "exportedAt": "2026-05-31T00:00:00.000Z",
  "order": "latest_first",
  "source": {},
  "conversation": {},
  "counts": {},
  "options": {},
  "diagnostics": {},
  "messages": []
}
```

Message shape:

```json
{
  "id": "msg-000001",
  "order": 1,
  "kind": "message",
  "timestampText": "23 August 2023, 11:14",
  "sender": "You",
  "text": "Message text",
  "reply": {
    "text": "Original message text"
  },
  "reactions": [
    {
      "count": 1,
      "emoji": "💜",
      "label": "1 reaction with 💜; see who reacted to this."
    }
  ],
  "assets": [],
  "links": [],
  "source": {}
}
```

Common message kinds:

- `message`
- `deleted`
- `bump`
- `theme`
- `system`

## Stop Reasons

The script prints and records why it stopped:

- `stale_limit`: no new messages after `--stale-limit` scroll attempts
- `max_scrolls`: reached `--max-scrolls`
- `key-stop`: user pressed `q`
- `ctrl-c`: user pressed `Ctrl+C`
- `completed`: loop ended normally
- `error`: an exception occurred

Stop diagnostics are stored in:

```json
{
  "diagnostics": {
    "stop": {
      "reason": "stale_limit",
      "stale": 10,
      "staleLimit": 10,
      "scrolls": 42,
      "maxScrolls": 0
    }
  }
}
```

## Replies

Messenger exposes reply previews in visible message rows. The script stores the preview text in JSON and Markdown.

In the HTML website, reply previews appear above the message bubble. When possible, the website links the reply preview to the matching message by text.

Limitations:

- Matching is text-based.
- If multiple messages share the same exact text, the best nearby match may not always be the intended original.
- If the original replied-to message was not loaded/exported, the reply preview remains visible but cannot jump to a target.

## Reactions

Reactions are captured from Messenger accessibility labels such as:

```text
1 reaction with 💜; see who reacted to this.
```

The script stores:

- reaction count
- emoji
- original label

Reactions are shown in Markdown and in the HTML website.

## Theme And System Events

The script attempts to capture visible non-message system events, including:

- theme changes
- emoji changes
- nickname changes
- color changes
- bumped messages
- deleted message placeholders

These events are only captured when Messenger has loaded them into the visible DOM during scrolling.

## Media And Attachments

The exporter handles:

- images
- video/audio sources when exposed in the DOM
- downloadable attachment links
- normal links

For images, the script prefers the best available `srcset` URL, downloads it, and references the local file. If the local file is unavailable, Markdown and HTML keep the original Messenger URL as a fallback.

Repair mode is useful if an export stopped early before download:

```bash
node export-messenger-cdp.js --repair-json exports/messenger-export.json
```

## Troubleshooting

### No Messenger tab found

Make sure:

- the browser was started with `--remote-debugging-port=9222`
- Messenger is open in that browser
- the conversation URL looks like `/messages/t/...` or Messenger equivalent

Check CDP targets:

```bash
curl http://localhost:9222/json/list
```

### Port error

Use the same port the browser was started with:

```bash
node export-messenger-cdp.js --port 9223 --out-dir ./exports --base-name export
```

### Images did not download

Possible causes:

- Messenger URLs expired
- browser session no longer has access
- file is a `blob:` URL
- export was run with `--no-download`

Try repair mode soon after exporting:

```bash
node export-messenger-cdp.js --repair-json exports/messenger-export.json
```

### Export stopped early

Look for:

```text
stop reason=...
```

Then check:

```json
diagnostics.stop
```

If needed, increase stale limit:

```bash
node export-messenger-cdp.js --stale-limit 20 --out-dir ./exports --base-name export
```

### Missing older messages

Messenger may not load older history consistently. Try:

```bash
node export-messenger-cdp.js --delay-ms 2000 --stale-limit 20 --out-dir ./exports --base-name export
```

### Duplicate messages

The script deduplicates based on timestamp, sender, text, assets, links, and reactions. Very short repeated messages and repeated deleted placeholders are handled more conservatively, so some duplicates can remain if Messenger renders them ambiguously.

## Privacy Notes

- All outputs are local.
- The script does not use external packages.
- The script does not use Playwright or Puppeteer.
- The script does not click submit, send, buy, delete, or post buttons.
- The script reads the currently opened Messenger conversation and scrolls the message pane.

## Script Options

```text
--port 9222                 Browser remote debugging port
--out-dir ./exports         Output directory
--base-name name            Output file base name
--target-index 0            Messenger tab index when multiple tabs are open
--target-url text           Pick Messenger tab whose URL contains text
--stale-limit 10            Stop after N scrolls with no new messages
--delay-ms 1300             Wait after each scroll
--scroll-ratio 0.82         Fraction of pane height to scroll upward
--max-scrolls 0             0 means no max
--no-download               Keep media URLs only
--no-reset                  Start from current scroll position
--no-keybinds               Disable terminal pause/stop keys
--repair-json file.json     Download missing assets for an existing export
--help                      Show help
```

## Development Notes

The script is a single Node.js file:

```text
export-messenger-cdp.js
```

Major phases:

1. Parse CLI options.
2. Connect to CDP.
3. Find Messenger target.
4. Inject read-only DOM extraction logic.
5. Scroll upward and collect batches.
6. Deduplicate messages.
7. Download assets.
8. Attach local asset paths.
9. Write JSON, Markdown, and HTML.

The generated HTML is fully static and does not need a dev server.
