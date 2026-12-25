# ChatFlow Privacy Policy

**Last updated:** December 25, 2026

ChatFlow is designed to be **100% local and client-side**. Your conversations, participant names, and exported documents never leave your browser.

## Data Collection & Network Activity

- **No servers or cloud processing:** ChatFlow has no backend server, no database, and no external API endpoints.
- **No analytics or telemetry:** ChatFlow does not collect usage metrics, crash reports, cookies, or tracking identifiers.
- **No external asset requests:** Fonts (`Inter`) and document-generation libraries (`docx`) are bundled locally inside the extension package.
- **Exported files stay local:** `.docx`, `.pdf`, `.txt`, `.md`, and `.json` exports are generated inside your browser and saved directly via your browser's download or print dialog.

## Extension Permissions Justification

ChatFlow requests only the minimum Manifest V3 permissions required to operate:

| Permission | Why it is needed |
| --- | --- |
| `storage` | Saves user preferences (`chrome.storage.local`) and temporarily caches the current scanned chat in memory for the browser session (`chrome.storage.session`). |
| `sidePanel` | Opens the ChatFlow dashboard in Chrome's Side Panel alongside WhatsApp Web or Messenger. |
| `scripting` | Injects ChatFlow's read-only content script into an already-open WhatsApp Web or Messenger tab when needed (for example, right after installation or reload). |

### Host Permissions

ChatFlow only runs on supported chat web applications:

- `https://web.whatsapp.com/*`
- `https://www.messenger.com/*`
- `https://www.facebook.com/messages/*`
- `https://www.facebook.com/messages`

ChatFlow does not request access to any other websites, browser history, or arbitrary tabs.

## Local Storage Contents

### `chrome.storage.local` (Persisted on your device)
- UI theme preference (`dark` / `light`)
- Scan behavior toggles (auto-start, thorough verification, debug logging, tip dismissal)
- Export layout and formatting preferences (layout, color mode, date/time format, page size, font size, display toggles — *never* `groupBySender`, which always resets to OFF)
- Per-chat sender display preferences: your display name override and message side flag (`left` / `right` / `swapped`) — **never message text**
- Post-update notification dismissal state

### `chrome.storage.session` (Temporary, cleared when browser closes)
- The currently scanned conversation (`chatName`, `platform`, `stats`, and compacted messages without internal direction-vote metadata) so reopening the side panel does not force a rescan.
- Skipped gracefully if a very large chat exceeds Chrome's session storage quota.
- Can be wiped immediately at any time with **Clear data**.

## Diagnostics & Error Reports

- **Copy error details** copies only extension metadata (version, platform, timestamp, error message, and stack trace) — **no chat name and no message content**.
- **Report a problem / Copy debug report** redacts message content and chat skeletons by default. Message text previews are included only if you explicitly enable **Include sample text** (OFF by default).
- Nothing is sent automatically; diagnostics are only placed on your clipboard when you click the button.

## Read-Only Guarantee

ChatFlow only reads visible conversation DOM elements when you initiate a scan. It never sends messages, modifies chats, changes account settings, or interacts with contacts.

## Contact

For privacy questions or security reports, open an issue at [github.com/SharifulMihan/ChatFlow](https://github.com/SharifulMihan/ChatFlow).
