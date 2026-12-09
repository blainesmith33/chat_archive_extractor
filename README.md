# Chat Archive Extractor

Local-first browser extension for manually archiving the currently open ChatGPT conversation without relying on rendered transcript selection.

## Current milestone

**v0.0.7** (Manifest V3). The active entry point is `extension/popup-v007.html` with `popup-v007.js`. It attempts to locate the conversation object already loaded in the page, without reloading or issuing a conversation request, and saves raw JSON and readable Markdown. Markdown represents visible user/assistant messages on the active branch; raw JSON preserves the serialized source object. Completeness depends on available page data and is not guaranteed.

Load `extension/` as an unpacked extension in a compatible Chromium browser for manual testing. Earlier popup and background variants are historical; the current manifest does not select them. No automated test suite is tracked. Keep exported conversations private.

Historical design: [v0.0.1](docs/DESIGN-v0.0.1.md).
