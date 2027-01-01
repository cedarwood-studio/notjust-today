# Running your own copy

For someone running their own copy of Not Just Today from this repository, on their own Cloudflare and Google accounts. About 30 minutes the first time, on free plans. You create and type every password and key yourself; pause any screen share while pasting secrets.

**What you can ignore.** Your copy has no payments. Everything about Pro (the Pro button, the preorder, the vote, Stripe, the daily sweep, the admin command for preorder records) stays off unless `PRO_PREORDER` is `"on"`, and every feature is open to everyone. Leave these unset: `PRO_PREORDER`, `PRO_URL`, `PRO_LINK_ID`, `PRO_PRICE`, `PRO_SHIPS_BY`, `PRIVACY_AI_HELPER`, and the secrets `ACCOUNT_KEY`, `STRIPE_READ_KEY`, `STRIPE_WEBHOOK_SECRET` and `SWEEP_HEARTBEAT_URL`. The rest of the docs folder is about the hosted copy or the code.

## 1. Cloudflare

1. Sign up at <https://dash.cloudflare.com/sign-up>. The free plan is enough, and no card is needed.
2. In the dashboard, open **Workers & Pages**. If it asks you to choose a `workers.dev` subdomain, pick one. Your app's address will be `https://notjust-today-selfrun.<your-subdomain>.workers.dev` (the Worker's name, `notjust-today-selfrun`, is set in `wrangler.jsonc`).

## 2. The code on your computer

1. `git clone https://github.com/cedarwood-studio/notjust-today.git` and `cd notjust-today`.
2. Install Node.js 24 if you don't have it, then run `npm ci`.
3. Sign in to Cloudflare from the terminal: `npx wrangler login`. A browser window opens; allow access.
4. In `wrangler.jsonc`, under `vars`, set `PRIVACY_OPERATOR` (your name or business) and `PRIVACY_CONTACT` (an email address you read). The privacy notice at `/privacy` and the terms at `/terms` name whoever runs the copy, and `npm run deploy` refuses while these are placeholders. Set `UPDATED` at the top of `src/sources/google/privacy.ts` to today's date, in the same form (for example `"January 5, 2027"`). If you change what the app reads, stores or deletes, change that text in the same commit.
5. Update the test that holds each page's exact bytes, since the date just changed the privacy page and `npm run deploy` runs the tests. Run `npm test`: the test "serves every page and answer byte for byte as before" fails and shows which entries changed (the `.privacy` ones) and their new values. Copy those new values into `GOLDEN` in `src/server/server.test.ts`. In the same file, the test for a copy with the preorder off checks the privacy page's date text (`"Last updated December 21, 2026"`): change it to your new date. Run `npm test` again until it passes.

To rename your copy, the name, home-screen label and logo mark are in `src/brand.ts`. The tests check the name in several places (`grep -rn "Not Just Today" src tests` finds them), so update those and the page bytes as in step 5 above, and run `npm test`, then `npx playwright install chromium` (once) and `npm run test:e2e`, before `npm run deploy`.

## 3. Google Cloud

1. Go to <https://console.cloud.google.com/>, signed in with the Google account you want to own the app. Accept the terms if asked.
2. Create a project (top bar, project picker, **New project**), for example `notjust-today`. No billing account is needed.
3. **APIs & Services > Library:** search for **Google Calendar API** and press **Enable**.
4. **Google Auth Platform** (or **OAuth consent screen**). On a new project it opens with **Get started**, which asks for the app name, support email, audience and contact email in turn; give the values below, agree to Google's user data policy and press **Create**, then finish each page:
   - **Branding:** app name `Not Just Today`, your email as the support email and developer contact. Under **Authorized domains**, add `<your-subdomain>.workers.dev`. Set **Application home page** to your app's address and **Application privacy policy link** to its `/privacy` page.
   - **Audience:** **External**.
   - **Data Access:** **Add or remove scopes**, then paste these two into **Manually add scopes**: `https://www.googleapis.com/auth/calendar.calendarlist.readonly` and `https://www.googleapis.com/auth/calendar.events.readonly`. Save.
   - **Audience > Publishing status:** press **Publish app** to move it from Testing to **In production**. In Testing, Google ends every sign-in after 7 days and only listed test users can sign in. The button stays grayed out, with the note "To publish your app, you must complete your configuration on the Branding page." and no field named, until Branding has both the **Application home page** and the **Application privacy policy link**. Fill both in and save, and the button works. Publishing without Google's verification is enough: sign-in then shows an "unverified app" notice you continue past. Until it's published, add your own Google address under **Audience > Test users**.
5. **Clients > Create client:** type **Web application**, name `Not Just Today`, and under **Authorized redirect URIs** add `https://notjust-today-selfrun.<your-subdomain>.workers.dev/auth/callback`. Create it. Google shows the **Client ID** and **Client secret** once; keep that window open for the next step.

## 4. Deploy, then set the three secrets

```sh
npm run deploy
```

This runs the checks and tests, builds, creates the Worker and its storage on your Cloudflare account, and prints the app's address. Then set the three secrets. Each command asks for the value; paste it and press Enter.

```sh
npx wrangler secret put GOOGLE_CLIENT_ID       # the Client ID from step 3
npx wrangler secret put GOOGLE_CLIENT_SECRET   # the Client secret from step 3
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put TOKEN_KEY
```

The last line makes a fresh random key and hands it straight to Cloudflare without showing it. Each takes effect within a few seconds.

## 5. Try it

Open the address, press **Connect Google Calendar** and sign in. Google shows a notice that it hasn't verified the app; choose **Continue**. The permission boxes start empty, so tick **Select all**, then **Continue**. Your year draws.

## Turn off Cloudflare's Web Analytics on your domain

A Cloudflare domain has Web Analytics (Real User Measurements, RUM) on by default, which adds a script from `static.cloudflareinsights.com`. The app's policy blocks it (a console warning), and the privacy notice says there is no analytics, so turn it off: open the domain, **Speed > Real user monitoring**, **Disable completely**, then **Disable RUM**. The Speed settings can say "Disabled" and the script still arrive. Check: `curl -s -H 'accept: text/html' -A 'Mozilla/5.0 Firefox/130.0' https://<your-domain>/ | grep -c cloudflareinsights` prints 0 (a plain `curl` without the browser headers never shows it).

## A domain of your own (optional)

1. **Workers & Pages > notjust-today-selfrun > Settings > Domains & Routes > Add > Custom domain**, for a domain whose DNS is on the same Cloudflare account. Add `www.<your-domain>` the same way if you want it.
2. In `wrangler.jsonc`, set `"CANONICAL_ORIGIN": "https://<your-domain>"` under `vars` and run `npm run deploy` again. Every other address then redirects to the domain, so sign-in and the cookie always use one address.
3. In Google Cloud, add the domain to **Authorized domains**, add `https://<your-domain>/auth/callback` to the client's redirect URIs, and `https://<your-domain>` to its JavaScript origins.

## Changing it later

Edit the code, push it so the tests run on GitHub, and when they pass, run `npm run deploy` again. Secrets stay as they are between deploys. `npm run deploy` passes the commit, so `/healthz` and a small "Version" label on the home page, privacy notice and terms show which one is live.

To undo a bad deploy:

```sh
npx wrangler deployments list     # the versions, newest first
npx wrangler rollback             # back to the previous version (asks to confirm)
```

A rollback restores the code and `vars` only; secrets and stored sessions stay as they are.

## Settings

| Setting | Where | What it does |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Secrets (Cloudflare, **Workers & Pages > notjust-today-selfrun > Settings > Variables and Secrets**) | From your Google Cloud OAuth client |
| `TOKEN_KEY` | Secret | Encrypts every stored Google key. Changing it signs everyone out, and each person connects once more |
| `PRIVACY_OPERATOR`, `PRIVACY_CONTACT` | `vars` in `wrangler.jsonc` | Who runs the copy and how to reach them, on the privacy notice and terms |
| `CANONICAL_ORIGIN` | `vars` | The one address the app answers on, if you use a domain |
| `OPERATOR_URL` | `vars` | The footer's "Made by" link |
| `SOURCE_URL` | `vars` | A "Source" link to your copy's code on the home page, privacy and terms, and the "Source code" link in the app's About panel. It must be an `https://` address; empty or anything else is ignored, and About then links this repository. The license asks a modified copy run for others to offer its source |
| `ALLOW_INDEXING` | `vars` | `"yes"` lets search engines index the home page, privacy and terms and serves a sitemap; anything else keeps everything `noindex` |

Your choices in the app (layout, calendars switched off, single-day events) live in each browser's local storage. No password or key is in the code.

## What it costs

Prices are from the providers' pages on November 26, 2026.

| Account | What it's for | Cost at one person's use |
| --- | --- | --- |
| Cloudflare, Workers Free plan | Runs the app, stores the encrypted keys, keeps the logs | $0. 100,000 requests a day; one person uses a few hundred. Workers KV: 100,000 reads and 1,000 writes a day |
| Google Cloud project | The sign-in and the Calendar API | $0, and no billing account is needed |
| GitHub, Free plan (optional) | Running the tests on every push | $0 |
| A domain (optional) | A nicer address | Whatever your registrar charges |

The store's 1,000 writes a day is the limit to watch with many users: each sign-in is one write and each signed-in browser renews its session once a day.

Until Google reviews your project, sign-in shows a notice that the app isn't verified, and Google limits it to 100 people. For your own use that's only the notice.

## If it stops working

| What you see | Most likely cause | What to do |
| --- | --- | --- |
| "Loading events" in the header | A year the browser doesn't hold yet is being fetched | Nothing; it goes when the fetch ends |
| "Couldn't update" in the header | No connection, or Google or Cloudflare briefly down | Nothing; it retries. If it lasts, check <https://www.cloudflarestatus.com/>, <https://www.google.com/appsstatus/dashboard/> and the logs |
| The connect screen says the connection has ended | Google ended the key: access removed in the Google account, six months unused, or the Google Cloud project changed | Connect again |
| Signed out after about a week | The Google Cloud project is still in Testing | **Google Auth Platform > Audience > Publish app**, then connect again |
| "Not set up yet" when connecting | A secret is missing | Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (step 4) |
| Google says "redirect_uri_mismatch" | The address in the Google client doesn't match the app's | Add `https://<your app's address>/auth/callback` to the client's redirect URIs |
| "Too many tries" | More than 10 sign-in attempts in a minute from one place | Wait a minute |
| Everyone signed out at once | `TOKEN_KEY` was changed or deleted | Expected after a key change; connect again |
| A deploy fails | Not signed in to Cloudflare, placeholders in `wrangler.jsonc`, or the tests or build failing | `npx wrangler login`, then read the error `npm run deploy` prints |

**Logs** are in the Cloudflare dashboard, **Workers & Pages > notjust-today-selfrun > Observability**, or live with `npx wrangler tail`. They hold one JSON line per notable event (sign-ins, Disconnects, Google errors with Google's status, server errors with the route) and never keys, cookies, email addresses, calendar names or anything from an event.

**Backups.** The app keeps none of your calendar data, so there's nothing to back up. If the stored keys were ever lost, each person connects once more.
