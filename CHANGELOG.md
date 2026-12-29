# Changelog

All notable changes to this project are written here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- The daily sweep runs inside the Worker: a cron trigger (hosted copy only; a copy of your own adds one) compares Stripe's completed checkouts on the preorder's link with the store and repairs what the webhook missed through the same `settle()` the webhook uses. Bounded per run (a link with more than 1,000 checkouts is walked over several days; disputed charges are re-checked on a budget of their own), held by a deletion request, and one log line per run (`sweep.clean`, `sweep.mismatch`, `sweep.failed`, plus `sweep.disputes_unreadable` for a key without Disputes read).
- An optional dead-man hook, `SWEEP_HEARTBEAT_URL`: one `GET` after each run, with `/fail` after a failed one.

### Changed

- Every Stripe request names its API version (`Stripe-Version: 2025-08-27.basil`).
- `pro:records reconcile` exits 3 when it finds anything missing or extra; `pro:records delete` holds the sweep and waits 90 seconds before it writes.
- `unhandled`, `store.write_refused`, `pro.paid_unlinked` and the webhook's 503 answers log at error level, so Cloudflare's error detection sees them (the first two throttled); the hosted copy turns that detection on.

## [0.1.0] - 2026-12-27

### Added

- Initial public release. Not Just Today draws a Google Calendar as one year on one screen, showing only the events that run for days, with layouts for a big monitor, a laptop and a phone.
- Google sign-in with two read-only permissions; events kept in the browser and synced incrementally; the server stores each browser's encrypted Google access, plus a Pro answer or preorder record only when one is given.
- `npm run deploy` for your own copy, which deploys the top-level settings in `wrangler.jsonc` and refuses until the privacy operator and contact are set.
- A Pro preorder through a Stripe Payment Link, off by default. It opens only in a copy that holds `STRIPE_READ_KEY` and `PRO_LINK_ID`, so every payment it records is one Stripe confirmed: with neither set, the thanks page is a 404 and writes no claim.
- `npm run verify -- <origin>`, which rebuilds the browser files from the commit a copy reports and compares them with what it serves, a `/version` answer with the full commit, a "verify it yourself" link beside the version label, and a deploy workflow that signs what it builds, checks the live site with `npm run verify` after each deploy, and is how the hosted copy is deployed.
- Unit, server and browser tests for every acceptance check, a bundle-size budget and a nightly memory soak.
