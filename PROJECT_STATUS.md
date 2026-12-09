# PROJECT_STATUS — chat_archive_extractor

Reviewed: 2026-12-08.

## Current state and next work

Manifest v0.0.7 selects popup-v007.html; active popup code attempts manual extraction of page-resident conversation data and saves raw JSON plus readable active-branch Markdown. Older popup/background variants remain tracked but are not selected by the manifest. No automated tests or browser acceptance evidence tracked. Next: verify representative exports, identity/completeness and failure handling; protect private archive data.

## Verification scope

Static review of main tree and documentation. No runtime tests or external operational verification performed. No implementation or authorization changes made. See [README.md](README.md).
