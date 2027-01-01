# How Not Just Today works

For someone reading or changing the code: how the pieces fit, the rules the code keeps that aren't obvious from one file, the tests behind each acceptance check, and the security measures with the test that shows each. To run a copy, see [self-hosting.md](self-hosting.md). [design.md](design.md) has the design decisions and [performance.md](performance.md) the measurements.

## The pieces

One TypeScript app on Cloudflare Workers. The same Worker serves the pages and a small API.

- **The home page.** A browser without a session cookie that opens `/` gets a plain home page (`src/server/landing.ts`). Its only script is `/home.js` (`public/home.js`, no app code): when the window comes back it asks `/api/session` once and reloads if a sign-in finished in another tab, which is how an installed app picks up a sign-in the phone handed to its browser. The sample year is drawn by the app's own rule and layout from made-up calendars (`src/landing/sample.ts`); a test fails if `public/sample-year-*.svg` no longer matches, and `UPDATE_SAMPLE=1 npm test -- sample` redraws them.
- **The layouts** (`src/ui/`). Picked by window size: the big-monitor layout from 1800 by 1000 pixels up, the phone layout under 700 pixels wide, the laptop layout in between. On a computer the More menu offers Horizontal or Vertical (the phone's months-as-columns layout, `src/ui/MonthColumns.tsx`), and Weekdays or Dates for either.
- **The rule for what shows** (`src/core/rule.ts`): a timed event of 24 hours or longer, or an all-day event that covers two or more dates. Single all-day events show only with the "Single-day events" switch. Declined and cancelled events never show. Date and time-zone math is in `src/core/dates.ts`, block placement in `src/core/layout.ts`.
- **The browser keeps the events** (`src/sync/`). The first load takes about three years around the year on screen, four calendars at a time. After that it asks only for what changed: on opening, every five minutes while on screen, and when the window comes back. A hidden tab or minimized window asks nothing. A year inside what the browser holds draws at once with no request; a year beyond it fetches only the missing part. Events live in IndexedDB, are written only when something changed, are dropped when more than about two years from the year on screen, and are cleared on Disconnect. A switched-off calendar is not asked anything.
- **Refresh failures.** A failed refresh retries after 30 seconds, then 1, 2 and 4 minutes, and the header says it couldn't update. A calendar that fails on its own backs off (30 seconds, doubling to 30 minutes) while the others carry on.
- **Calendars that refuse change tokens.** Google's "Holidays in United States" calendar (its id contains a `#`) answers 410 to every change token. A refused token gets one reload; if it was refused soon after it was issued, that calendar is read in full from then on, at most once a minute. Calendar ids are URL-encoded by the browser and decoded by the server (`server.test.ts`, "calendar ids that need care in an address").
- **Opening with no connection** (`src/sw/`, `src/ui/offline.ts`). After one visit online and signed in, a service worker (`/sw.js`, registered by the app only) keeps the app's own public files, and the app opens offline showing the year the device holds, read only, with the date it is as of. Opening always asks the network first. The worker never answers for `/api/`, `/auth/`, `/pro/`, `/stripe/`, `/version` or `/healthz`, never keeps a server-written page or an answer with a cookie. The cache is named after a hash of the kept files, set by the build (`vite.config.ts`), so the build stays reproducible; a new worker deletes older caches. To remove the worker, deploy a `sw.js` that deletes its caches and unregisters itself: deleting the file alone leaves the installed worker running.
- **Reading the calendar.** The server uses the stored Google key to get a short-lived pass, makes the read-only request, translates the answer into the app's event format and passes on only events the year can show. A timed event under 24 hours never leaves the server. Nothing is written to Google.
- **Which calendars.** Every calendar in the list Google gives apps, in the color Google Calendar shows (the API reports an older palette, which `src/sources/google/translate.ts` maps). Google's "Birthdays" and "Tasks" aren't in that list.
- **What the server keeps** (`src/server/`). For each signed-in browser, the long-lived Google key, encrypted with AES-GCM under a key only the Worker holds. No events, names or email addresses. The browser holds a random session id in an HttpOnly cookie. The Pro question's answer, and while the preorder is open the account fingerprint and preorder records, are the only additions (below).

### Where the files are

| Folder | What's in it |
| --- | --- |
| `src/ui/` | The screens: the year grid for computers, the phone layout, the details card, the sheets, the About panel |
| `src/core/` | The display rule, dates and time zones, the layout math |
| `src/sync/` | The sync engine and the browser's event store |
| `src/sources/types.ts` | The one interface every calendar source meets |
| `src/sources/http/` | The browser's side of the API and the format it shares with the server |
| `src/sources/google/` | Everything that knows about Google: sign-in, the Calendar API calls, the translation, the privacy notice, and a stand-in Google for the tests |
| `src/server/` | The Worker: sign-in, sessions, the API, Pro, the Stripe webhook, the daily sweep, security headers, logs |
| `public/` | The icons, the studio's wordmark, the plain style for error pages, the home page's style and its sample year |
| `src/brand.ts`, `src/server/landing.ts`, `src/landing/` | The name and logo mark; the home page, the terms, the manifest and `robots.txt`; the sample year |
| `scripts/` | Deploy, verify, the admin command for preorder records (`pro-records.ts`) and the tally (`poll-tally.ts`) |
| `formal/` | A formal model of the preorder's writers, used to check the known races below |
| `tests/e2e/` | The browser tests, one or more per acceptance check |
| `tests/fixtures/calendar.ts` | The made-up test calendar, also used by `npm run make-test-calendars` |
| `wrangler.jsonc` | The Worker's settings; the `demo` block is the hosted copy |

Adding another calendar service is in [handover.md](handover.md#adding-another-calendar-service).

## The Pro question and the preorder

Everything about Pro hangs on `PRO_PREORDER`. With any value but `"on"` (the default) the question, the preorder, the thanks page, the webhook and `/api/key-check` answer 404, `GET /api/session` adds `noPro: true`, and the home page, privacy notice and terms leave out their Pro paragraphs. `hasPro` in `src/server/pro.ts` is the one rule for gating a feature: true for everyone in such a copy, and for an account with a paid record otherwise.

- **The free question** (`src/ui/ProPoll.tsx`, `src/server/poll.ts`). "What should Pro do first?" behind a "Vote on Pro" button. One record per signed-in browser, `poll:pro-first:<hash>`, named with the session record's hash, holding only the answer; deleted by Disconnect, expiring with the session. No totals reach a browser. While the preorder is open, `POST /api/pro-vote` answers 410 and older answers stay.
- **When the preorder is open:** `PRO_PREORDER` is `"on"`, the secrets `ACCOUNT_KEY` and `STRIPE_READ_KEY` are set, and `PRO_URL`, `PRO_LINK_ID`, `PRO_PRICE` and `PRO_SHIPS_BY` are set. The button reads "Preorder Pro", shows a notice, and Continue calls `POST /api/pro-start` and goes to Stripe. The home page states the offer and never links to the payment.
- **A preorder follows the Google account** (`src/server/pro-account.ts`). The fingerprint is HMAC-SHA256, under `ACCOUNT_KEY`, of the primary calendar's id (for Google, the lower-cased email address), from the calendar list the app already reads. It is worked out at sign-in (capped at 3 seconds, never failing the sign-in), once at the session check for a session with none, and at Continue. It is kept on the session (`acct`) only if a paid or pending record exists for it, or after Continue; otherwise only the time of the look (`lkAt`). `/api/pro-start` sends it to Stripe as `client_reference_id`.
- **One writer function.** The webhook, the thanks page, the session check's rechecks and the daily sweep all settle a checkout through `settle` (`src/server/settle.ts`), which reads the checkout from Stripe and writes only what Stripe's current answer calls for, skipping writes that change nothing. The admin command's `sync` applies the same rules from a saved Stripe JSON.
- **The refund rule**, the same everywhere: `refunded: true` is a full refund and removes the payment. `refunded: false` with `amount_refunded` below `amount` means the payment stands (a partial refund is a courtesy and changes nothing). Anything else is unknown: nothing is removed, and the admin command counts it as `refundUnread`. A charge with no `refunded` field is read as standing unless its amounts show a full refund. A lost dispute is treated as a refund; an open, won or prevented one changes nothing.
- **A bank payment that hasn't cleared** completes checkout as `payment_status: unpaid`. It gets a pending record, never Pro; the entry reads "Preorder pending" and `/api/pro-start` answers `/pro/thanks` so no second checkout starts. The session check asks Stripe again at most every 10 minutes while the buyer uses the app, and the record ends on its own after 14 days.
- **Right after paying**, the store may still read the record as missing for up to a minute. The thanks page notes the time on the browser's session (`paidAt`) and the PaymentIntent in `paidpi:`, and for 10 minutes the app shows "Pro preordered" whatever the record reads. It grants nothing, and it is dropped at the first session check that reads the paid record, or if Stripe says the payment was refunded.
- **A record keeps at most five payments** (`MAX_IDS` in `src/server/pro-account.ts`), appended in the order they are written, and the last one is treated as the newest. A payment restored later by the sweep becomes the "newest" even if it is older ([issue 9](https://github.com/cedarwood-studio/notjust-today/issues/9)).
- **Old `claimed` records.** An earlier version let a copy without the Stripe key write an unverified `claimed` record. Nothing writes one now; any left is read as no preorder and expires on its own. `pro:records list` still counts them.
- **The privacy notice and terms** gain the preorder's paragraphs only while the switch is on, with their own dates (`TERMS_UPDATED_PREORDER` in `src/server/landing.ts`, `UPDATED_PREORDER` in `src/sources/google/privacy.ts`). With the switch off both read exactly as without a preorder (a test checks it).

### What the store holds for Pro

| Key | What it holds | How long |
| --- | --- | --- |
| `pro:<fingerprint>` | The paid record: each payment's hash, its PaymentIntent id, when the newest was recorded (`v`), the state | Survives Disconnect; removed by refund, lost dispute or deletion request |
| `pend:<fingerprint>` | A bank payment still clearing: its Checkout Session id and times | 14 days, or until it clears or fails |
| `poll:pro-paid:<hash>`, `poll:pro-idea:<hash>` | The thanks page's vote and idea, under the SHA-256 of the Checkout Session id (the id itself is never stored) | 400 days |
| `poll:pro-ok:<hash>` | A marker that Stripe confirmed this checkout: a vote or idea is taken only with one | 400 days |
| `gone:<hash>` | A deletion request's tombstone: this payment is never recorded again | No expiry |
| `chk:`, `pchk:`, `paidpi:` | When Stripe was last asked about a record or pending record, and the just-paid note's PaymentIntent | Expire on their own |
| `sweep:hold`, `sweep:cursor`, `sweep:walks` | The sweep's hold, where a multi-day walk stands (a time, never an id), and a count of finished walks | Hold 15 minutes; the others until replaced |

Each write counts against the Workers KV free plan's 1,000 writes a day. A preorder paid through the app costs about six; a sign-in one or two; a vote or idea one. The daily sweep writes nothing when Stripe and the store agree, apart from its own bookkeeping (`sweep:cursor`, `sweep:walks`) on a link with more than 1,000 checkouts or disputes left over.

### The Stripe side

The Worker talks to Stripe with plain `fetch` and a restricted read-only key (`src/server/stripe.ts`, which holds every request it makes). The webhook (`src/server/webhook.ts`) checks Stripe's signature before parsing anything, reads only the event's type, mode and ids, and then settles that checkout from Stripe's current answer, so duplicates, retries and late or out-of-order events write the same thing or nothing. Nothing from the event body is kept or logged.

**The Stripe API version.** Every request sends `Stripe-Version: 2025-08-27.basil` (`STRIPE_API_VERSION` in `src/server/stripe.ts`; a unit test checks each read sends it), so a change to the account's default version in the dashboard changes nothing. To move it: read Stripe's changelog between the two versions for Checkout Sessions, PaymentIntents, Charges and Disputes, looking for the fields listed above `STRIPE_API_VERSION`; change that line; run the tests; rehearse a payment, a bank payment, a refund and a sweep on a rehearsal copy (below); then deploy. Nothing stored depends on the version. Webhook bodies follow the endpoint's own version, but the Worker reads only fields that are the same in every current version; a Thin payload style would need code changes, which is why the endpoint must be Snapshot.

**Ideas typed on the thanks page** are a stranger's text. `cleanIdea` in `src/server/idea.ts` normalizes and strips it to 280 code points; the Worker only stores it and echoes it, escaped, to that buyer's own page. No model call, no fetch, never logged.

## Known races

Five small races remain in the preorder's records. They are lost updates (one writer reads the record, another writes it, then the first writes over that) and decisions made on a Stripe answer that has since changed. The formal model in `formal/` finds the first, second and fifth with every read fresh; the third and fourth come from the store's stale reads. A strongly consistent store would not close them on its own; that would also take each record's read, check and write as one step with Stripe asked inside it. Closing them isn't worth it at this size.

The daily sweep repairs what the first, second, fourth and fifth leave behind, usually by its next run (see [on-call.md](on-call.md#the-daily-sweep) for when it takes longer). It is also a writer, so it can take part in those same four races for a checkout it found out of step; each heals the same way on a later run. It never removes a payment Stripe says stands and never records one Stripe doesn't say is paid; it doesn't guarantee the order of its write against another writer's. Measured on a rehearsal copy in December 2026: a deleted record still read as present for 20 to 50 seconds.

1. A thanks page or pending recheck that reads Stripe just before a refund and writes just after the webhook's removal writes the refunded payment back. The refund check, which runs at the session check once the record is a day old (so only when the buyer uses the app), removes it when it is the payment added to the record last. The next daily sweep removes it either way.
2. Two payments from one account within about a minute can drop one from the record (last write wins). The start route blocks a second checkout, and the next daily sweep restores a dropped one.
3. The "just paid" note is dropped at the first session check that reads the paid record. A later read at another Cloudflare location may still see the record as missing for up to a minute, and that browser can be offered the payment page again. The Payment Link can't refuse a repeat buyer anyway; the refund is the answer.
4. `sync` working on payment B reads the account's record once. If that read is stale and still holds payment A, removed for a refund seconds earlier, sync writes A back. The next daily sweep removes it; the refund check doesn't, since it asks only about B.
5. A webhook retry, or a thanks page view or vote, that reads the deletion tombstone just before a deletion request writes it can write the deleted preorder back. The next webhook delivery, the next daily sweep, or the second `delete` run takes it off again. The deletion's hold on the sweep makes the sweep's part in this unlikely but not impossible.

## A rehearsal copy

Payments can be rehearsed on a second copy with its own Worker name, store, keys, Google client and a Stripe test-mode Payment Link, so the live Worker never carries a test. Its settings stay out of the repository in a git-ignored `wrangler.sandbox.jsonc`, and `npm run deploy:sandbox` deploys it (the comment at the top of `scripts/deploy-sandbox.ts` says what the file holds and what the script refuses). Set `COPY_LABEL` (for example `"test"`; up to 6 letters, digits, spaces, dots or hyphens) in its `vars` so the title and home-screen label say "(test)". To rehearse the daily sweep, add `"triggers": { "crons": ["*/10 * * * *"] }` to that file while rehearsing, and `"observability": { "enabled": true, "logs": { "enabled": true, "invocation_logs": false }, "issues": { "enabled": true } }` to see its error lines grouped.

## Tests

The tests need Node.js 24 (`.nvmrc`) and npm.

```sh
npm ci
npm test                          # unit and server tests, about a second
npx playwright install chromium   # once, for the browser tests
npm run test:e2e                  # the browser tests, a few minutes
```

- **`npm test`** runs the rule, the date math, the layout, the sync engine, and the server tested directly. Running `npx vitest run` is as safe: the time zone is set in `vitest.global-setup.ts`.
- **`npm run test:e2e`** builds the app, starts the real Worker (`wrangler dev`) and a stand-in Google, and drives Chromium through every acceptance check. The stand-in behaves like Google where the app depends on it (PKCE sign-in, the two permissions, per-person calendars, expiring sync tokens), so no Google account is needed.
- **GitHub Actions** runs all of it, plus `npm audit`, on every push and pull request (`.github/workflows/ci.yml`).
- **`npm run screens`** retakes `docs/screens/`; **`npm run icons`** redraws `public/icons/` from `scripts/make-icons.mjs`.
- **Speed and memory.** `npm run size` checks the download against its budget on every push. A soak test (300 refreshes, 200 year changes, 100 layout switches, 100 hide-and-show cycles on 15 calendars and 5,000 events) fails if memory, page size or storage grows; it runs nightly (`.github/workflows/perf.yml`) and on demand. `npm run perf:measure` and `npm run perf:soak` run them locally. Details in [performance.md](performance.md).

### The acceptance checks and their tests

| Check | Browser tests (`tests/e2e/`) | Other tests (`src/`) |
| --- | --- | --- |
| 1. The year fits on the big monitor | `check01-03-layouts.spec.ts`: "check 1" at 3840x2160 and 2560x1440, in both column modes: 12 rows and all 365 days inside the window, no scrolling; `overflow.spec.ts` at both sizes | |
| 2. The laptop layout | `check01-03-layouts.spec.ts`: "check 2" at 1440x900, 1280x720 and 1376x964: the laptop layout, weekday columns by default, every month on screen at 100% zoom; "columns by date are a setting the app remembers"; `overflow.spec.ts` at all three sizes | |
| 3. The phone layout | `check01-03-layouts.spec.ts`: "check 3" at 390x844 and 360x740 with touch: three whole months, the whole year by the month strip and by swiping, every control in the bottom third, at least 44 px tall, and each one tapped; `overflow.spec.ts` on both phones | |
| 4. A trip shows, and keeps up | `check04-09-sync.spec.ts`: "check 4": a Friday 6 pm to Monday 9 am trip is added in the stand-in Google, then moved a week, then deleted; within five minutes of each the block appears, moves, and goes; "last updated" changes | `server.test.ts`: "the browser's sync, end to end through the server"; `sync/engine.test.ts` |
| 5. Short events stay off | `check05-08-display.spec.ts`: "check 5": the one-hour meeting, 7 pm to 1 am and 23 hours 59 minutes stay off; Tuesday 9 am to Wednesday 9 am shows | `core/rule.test.ts`, including both daylight-saving nights |
| 6. All-day events follow the rule | `check05-08-display.spec.ts`: "check 6": December 24 to 26 spans three days; a single all-day event shows only with the switch | `core/rule.test.ts` |
| 7. Calendars and colors | `check05-08-display.spec.ts`: "check 7": each block's color is its calendar's; a calendar turned off hides its blocks, stays off after a reload, and comes back; the same through the laptop's Calendars menu | `server.test.ts`: colors and the primary time zone |
| 8. Moving through years | `check05-08-display.spec.ts`: "check 8": the arrows, "Next 12 months" from November 2026 to October 2027, December 30 to January 2 on both years | `core/layout.test.ts`, `core/dates.test.ts` |
| 9. Coming back to the window | `check04-09-sync.spec.ts`: two "check 9" tests: returning to the window and focusing it each fetch the change within three seconds | |
| 10. Signed in a week later | `check10-14-session.spec.ts`: "check 10": a new browser session eight days later, with only the kept cookie, shows the year with no sign-in; the cookie is HttpOnly, Secure, SameSite=Lax and lasts about 400 days | `server.test.ts`: the cookie, and renewal while in use |
| 11. Disconnect works | `check10-14-session.spec.ts`: "check 11": Disconnect revokes at the stand-in Google, the server forgets the key, the browser's store is empty, and the connect screen shows; when Google ends the connection, the app asks to connect again | `server.test.ts`: "Disconnect (check 11)" |
| 12. It can't change your calendar | `check10-14-session.spec.ts`: "check 12": the permission screen lists only the two read-only permissions, and every call to the Calendar API is a read | `server.test.ts`: the sign-in request |
| 13. On the home screen | `check10-14-session.spec.ts`: "check 13": the manifest says standalone with icons that load, iPhone's home-screen tags are present, and Chrome's installability check passes | |
| 14. Ready for other calendars | `check10-14-session.spec.ts`: "check 14": the page fetches only from its own server, and [handover.md](handover.md#adding-another-calendar-service) names the files where a new calendar service plugs in | `boundary.test.ts`: no Google code outside `src/sources/google/` |

Also covered: `hidden-calendars.spec.ts`, `offline.spec.ts`, `installed-app.spec.ts`, `navigation.spec.ts`, `overflow.spec.ts`, `pro-poll.spec.ts` and `pro-preorder.spec.ts` (the second runs against a second test Worker on port 8788 with the Pro settings), and `security.spec.ts`.

### What the tests can't show

- **Checks 1 to 3:** how it looks and feels on real screens. The tests measure the sizes listed.
- **Check 10:** a real week passing. The test moves the clock eight days; Google's side depends on the Google Cloud project being "In production", which only a real week proves.
- **Checks 11 and 12:** Google's own pages. <https://myaccount.google.com/connections> is the real proof.
- **Opening offline on a phone, and check 13:** the tests run desktop browsers; only a phone shows the installed app opening full screen, with no signal.
- **Signing in from the home-screen app.** On desktop Chrome the sign-in comes back into the app's window. An Android phone may hand Google's pages to a browser tab instead; the app checks again when you come back to it. Only a phone shows which happens.

## Security

How each measure is met, and how to see it.

- **Each person sees only their own calendars.** Every request is tied to its session cookie, and the server reads Google with that session's own key, so Google enforces whose calendars come back. Tested in `src/server/server.test.ts`, "each session sees only its own calendars": asking for another person's calendar gets a 404, another person's sync cursor is refused, and a made-up, tampered or swapped session record opens nothing.
- **The sign-in.** OAuth 2.0 authorization code with PKCE (S256) and a random `state`, both in a short-lived encrypted cookie; offline access; only the two read-only calendar permissions (`SCOPES` in `src/sources/google/server.ts`). If someone unticks a permission, the app gives the grant back and asks them to connect again.
- **Stored keys.** AES-256-GCM, a fresh random IV each time, with the record's own address bound in, so a record moved to another session doesn't open. Stored under a hash of the session id, so the store alone gives no one a working cookie.
- **Cookies.** HttpOnly, Secure, SameSite=Lax, host-only (`__Host-` prefix), 400 days and renewed while in use.
- **Changes from other sites.** Disconnect and the Pro answers are the only actions that change anything. Disconnect and the in-app answer accept only a request from the app's own pages carrying its header. The thanks page's vote and idea are plain forms accepted only when the browser marks them same-origin, and only for a checkout Stripe has confirmed as a paid preorder from this copy's Payment Link. Votes and ideas stored by an earlier version, which checked the reference for format only, count as a buyer's only once matched against Stripe (`poll-tally --match`, and the idea's `paid` flag). The webhook takes no cookie: only a delivery signed with the endpoint's secret is read, and it only triggers a fresh read from Stripe.
- **Sign-in attempts** are limited to 10 a minute per address (Cloudflare's rate limiting). Every per-address limit counts an IPv6 address by its /64.
- **Sign-ins are budgeted per day.** At most 30 sign-ins a day from one address write a session record (`SIGNIN_WRITES_PER_DAY` in `src/server/limits.ts`); past that the answer is "Too many sign-ins today" (429). Counted in the Worker instance's memory. People behind one shared address share the budget.
- **Made-up session cookies are budgeted.** After 100 cookies a day from one address that name no session (`UNKNOWN_SESSIONS_PER_DAY`), its requests with a cookie get a 429 before the store read. The session check allows 200 a minute per address with a cookie.
- **The read API is limited per session:** `/api/calendars`, `/api/events` and `/api/changes` allow 200 a minute per session (`API_LIMITER` in `wrangler.jsonc`, repeated as `READ_LIMIT_PER_MINUTE` in `limits.ts`), far above a normal sync and well under the Google project's daily quota. Past it the answer is 429 with `retry-after: 60`, which the browser treats as a passing failure.
- **The thanks page's store writes are budgeted:** 30 real writes a day per address (`THANKS_WRITES_PER_DAY`), on top of 10 a minute, counted in instance memory as a best-effort brake.
- **Bodies are read with a hard cap.** `/pro/thanks`, `/api/pro-vote`, `/api/pro-start` and `/stripe/webhook` (256 KB) refuse a declared length over their cap and stop reading a chunked body once past it (`readBodyCapped` in `src/server/http.ts`).
- **Input.** Every API input is checked for type, format and length. Everything from Google is treated as data: text is cleaned and shown as text, colors and dates are checked, malformed items are dropped. A browser test puts a script in an event title and confirms it shows only as text.
- **Traffic and headers.** HTTPS only, with HSTS; a strict Content-Security-Policy (`default-src 'none'`, scripts and styles only from the app, no inline script, `frame-ancestors 'none'`); `Referrer-Policy: no-referrer`; a Permissions-Policy that turns off camera, microphone, location and payments; `nosniff`. The app is always `noindex`; the home page, privacy and terms too until `ALLOW_INDEXING` is `"yes"`.
- **Errors.** A person sees a plain page or message, never a crash page or technical detail.
- **Logs** never hold keys, cookies, sign-in codes, email addresses, calendar names or anything from an event. Client errors log a fixed route name and status only, throttled per route.
- **Libraries.** `npm audit` runs in CI on every push and pull request and fails on any high or critical issue. No library runs an install script: `.npmrc` turns them off. The public history starts from a single commit that was scanned for secrets before it was published.
