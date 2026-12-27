# Changelog

All notable changes to this project are written here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-27

### Added

- Initial public release. Not Just Today draws a Google Calendar as one year on one screen, showing only the events that run for days, with layouts for a big monitor, a laptop and a phone.
- Google sign-in with two read-only permissions; events kept in the browser and synced incrementally; the server stores each browser's encrypted Google access, plus a Pro answer or preorder record only when one is given.
- `npm run deploy` for your own copy, which deploys the top-level settings in `wrangler.jsonc` and refuses until the privacy operator and contact are set.
- A Pro preorder through a Stripe Payment Link, off by default. It opens only in a copy that holds `STRIPE_READ_KEY` and `PRO_LINK_ID`, so every payment it records is one Stripe confirmed: with neither set, the thanks page is a 404 and writes no claim.
- `npm run verify -- <origin>`, which rebuilds the browser files from the commit a copy reports and compares them with what it serves, a `/version` answer with the full commit, a "verify it yourself" link beside the version label, and a deploy workflow that signs what it builds, checks the live site with `npm run verify` after each deploy, and is how the hosted copy is deployed.
- Unit, server and browser tests for every acceptance check, a bundle-size budget and a nightly memory soak.
