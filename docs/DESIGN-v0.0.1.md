# Local Chat Archive Extractor — Design v0.0.1

## Objective

Prove that a complete ChatGPT conversation can be extracted independently
of browser text selection and DOM virtualization.

## Critical Requirement

The proof must successfully retrieve structured conversation data for a
conversation that cannot be completely copied using Ctrl+A / Ctrl+C.

## Capture Method

v0.0.1 uses the authenticated ChatGPT browser session.

1. Identify the conversation ID from the current `/c/<id>` URL.
2. Request the short-lived browser-session access token.
3. Request `/backend-api/conversation/<id>`.
4. Keep the token only in JavaScript memory for the duration of the request.
5. Export only the returned conversation object.
6. Download the raw JSON locally.

## Security Boundaries

v0.0.1:

- has no permanent site permission;
- uses Chrome `activeTab` permission;
- runs only after an explicit extension-button click;
- refuses to operate outside `https://chatgpt.com`;
- does not persist access tokens;
- does not persist cookies;
- does not transmit extracted data externally;
- does not modify conversations;
- performs only GET requests;
- does not use telemetry or analytics.

## Canonical Proof Artifact

`<title>_<conversation-id>.raw.json`

This is intentionally the unnormalized conversation response.

Normalization, Markdown, TXT, integrity manifests, IndexedDB persistence,
DOM reconciliation, selection capture, and resumable archives belong to
later milestones.

## v0.0.1 Acceptance Criteria

PASS requires:

1. Extension loads as an unpacked Manifest V3 extension.
2. A normal ChatGPT conversation is detected.
3. Session authentication succeeds without manual token copying.
4. Full conversation endpoint returns HTTP 200.
5. Raw conversation JSON downloads locally.
6. JSON contains a `mapping` object.
7. Message counts are reported.
8. The test succeeds on a long conversation whose entire contents cannot be
   recovered with Ctrl+A / Ctrl+C.
9. No authentication token appears in the downloaded JSON as a result of
   extractor-added metadata.

## Non-Goals

v0.0.1 does not:

- determine archive completeness cryptographically;
- filter user-visible versus non-visible message nodes;
- normalize the conversation schema;
- render Markdown;
- render TXT;
- download attachments;
- store archives in IndexedDB;
- resume interrupted archives;
- capture multiple chats;
- integrate with Git or GACP;
- automatically classify project context.

Those capabilities begin only after the extraction proof passes.
