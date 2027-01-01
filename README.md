# Not Just Today

A year view of Google Calendar that shows only the events that run for days.

![Twelve months on one laptop screen, with made-up trips, breaks and holidays drawn as colored bars](docs/screens/laptop-1440x900.png)

Not Just Today draws a Google Calendar as one year on one screen: trips, vacations, school breaks and the other stretches that run for days, with the one-hour meetings left out. It's for anyone who plans around those stretches and wants to see which months are packed.

The hosted copy at <https://notjust.today> is free to use. This repository is the same code, so you can check what it does with a calendar, or run your own copy on your own Cloudflare and Google accounts.

## Quick start

With Node.js 24 and npm installed, these commands run the app's tests on your machine, with no accounts:

```sh
git clone https://github.com/cedarwood-studio/notjust-today.git
cd notjust-today
npm ci
npm test
npx playwright install chromium
npm run test:e2e
```

`npm test` runs the unit and server tests in seconds. `npm run test:e2e` builds the app, starts the real Worker on your machine with `wrangler dev`, starts a stand-in Google that behaves like Google's sign-in and Calendar API, and drives Chromium through every acceptance check. Both end with every test passing.

To see the app itself, run `npm run dev` and open <http://localhost:8787>. Press **Connect Google Calendar**, then **Allow as test@example.com** on the stand-in's page, and the year draws from made-up calendars.

## Run your own copy

About 30 minutes the first time, on free plans. You'll need:

- a Cloudflare account (the Workers free plan is enough),
- a Google Cloud project with the Calendar API turned on and an OAuth client,
- three secrets: the OAuth client's ID and secret, and a random key that encrypts what the server stores.

First set `PRIVACY_OPERATOR` and `PRIVACY_CONTACT` in `wrangler.jsonc` to your own name and email address: the privacy notice and terms name whoever runs the copy. Then:

```sh
npm ci
npx wrangler login
npm run deploy
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put TOKEN_KEY
```

Set `SOURCE_URL` to the public address of your copy's code and the pages show a **Source** link to it, and the app's About panel links it as **Source code**. It must be an `https://` address: left empty or set to anything else, it's ignored, the pages show none and About links this repository. The license asks a modified copy run for others to offer its source. `npm run deploy` checks those two settings, runs the tests and the build, and passes the commit it deploys (`COMMIT`), and the home page, privacy notice and terms then show a small "Version" label with its short hash, linked to that commit under `SOURCE_URL` when that is set. A copy deployed another way, and a local one, shows no label. After changing a setting, run `npm run deploy` again. [docs/self-hosting.md](docs/self-hosting.md) walks through every click in Cloudflare and Google Cloud, and covers a custom domain.

## How it works

One TypeScript app on Cloudflare Workers. The Worker serves the pages and a small API, signs a person in with Google, and forwards read-only calendar requests.

- **Two read-only permissions.** It asks Google for the list of calendars and the events on them. Neither lets it add, change or delete anything.
- **Events stay in the browser.** The browser keeps the events in its own storage (IndexedDB) and asks Google only for what changed since its last look. The server passes events along and keeps none of them.
- **What the server keeps.** For each signed-in browser, the access Google grants, encrypted with AES-256-GCM under a key only the Worker holds. Disconnect deletes the access and the browser's copy. The hosted copy's [privacy notice](https://notjust.today/privacy) lists everything that copy keeps.
- **What shows.** A timed event of 24 hours or more, or an all-day event covering two or more dates (`src/core/rule.ts`). Single all-day events can be switched on.
- **Three layouts.** A big monitor, a laptop and a phone, picked by window size (`src/ui/`). On a computer the months can also run as columns, as on the phone.
- **Opens offline.** After one visit signed in, the app opens with no connection and shows the year the device last synced, saying how old it is. Only the app's own public files are kept for that; events stay in the browser's storage.
- **Size and idle work.** At most 27.2 KB of compressed page, script and style, a budget checked on every push, and no work at all while nothing changes or the tab is hidden.

The Google code sits in one folder, `src/sources/google/`, behind an interface another calendar service can implement. [docs/design.md](docs/design.md) has the design decisions and [docs/performance.md](docs/performance.md) the measurements.

## Security

The sign-in is OAuth 2.0 with PKCE. The session cookie is HttpOnly, Secure, SameSite=Lax and host-only. Every page carries a strict Content-Security-Policy with no inline script and no third-party code. Each person sees only their own calendars, which the server tests check directly. [docs/how-it-works.md](docs/how-it-works.md#security) lists each measure and its test. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Verify the hosted copy

The "Version" label on the hosted pages names the commit they were deployed from. To check that the files your browser runs come from that commit, clone this repository and run:

```sh
npm ci
npm run verify -- https://notjust.today
```

It reads the commit the site reports, tells you the `git checkout` to run if you're on another, builds, and compares each file with what the site serves. The build is reproducible, so the hashes match when the code does. It cannot show what the server itself runs, and it skips the pages the server renders (home, privacy, terms).

The hosted copy is deployed only by this repository's Deploy workflow, which runs this same check against the live site after each deploy and signs the files it builds. To check a file the site serves against that signature, download it and run `gh attestation verify` (signed in to GitHub's `gh`):

```sh
curl -fsSO https://notjust.today/sw.js
gh attestation verify sw.js -R cedarwood-studio/notjust-today
```

## Limits

- Google Calendar only. Apple, Outlook and calendar files are not supported yet.
- A self-hosted copy runs as an unverified Google app until Google reviews your project, which caps it at 100 users and shows a warning at sign-in.
- On a fresh Linux machine, `npx playwright install --with-deps chromium` also installs the system libraries Chromium needs.
- The browser tests run in Chromium on every push. Some were also run in Firefox; none run in Safari.
- Deployment is written for Cloudflare Workers and KV. Other hosts would need changes to the server's storage and rate limits.

## Status

Built and maintained by [Cedarwood Studio](https://cedarwood.studio), which runs the hosted copy. Issues are read and answered within two weeks. Pull requests are not being taken for now; [CONTRIBUTING.md](CONTRIBUTING.md) says why and how to run the tests.

## License

[AGPL-3.0-only](LICENSE). Copyright (C) 2026 Cedarwood Studio. If you run a modified copy for other people, the license requires you to offer them its source.
