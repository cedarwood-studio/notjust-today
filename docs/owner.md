# Owner's steps for the hosted copy

For the owner of the hosted copy at notjust.today, sitting down to do a step only they can do: approve a deploy, set a secret, or something in Stripe, Google or Cloudflare. Each step says where to click, what to paste, and how to know it worked. When something looks wrong, [on-call.md](on-call.md) says what to check first.

Before pasting any secret, pause any screen share.

## Approve a deploy

The hosted copy is deployed only by this repository's **Deploy** workflow, from `master`.

A run always deploys the newest commit on `master` at the moment it is started; it can't pick an older one. To put an older version back, use a [rollback](on-call.md#rolling-back) instead.

1. On GitHub, check the newest commit on `master` is the one you want live and its `test` check is green. The workflow refuses a commit without one.
2. **Actions > Deploy > Run workflow**, branch `master`, **Run workflow**.
3. The run waits for approval of the `production` environment. Open the run and check the commit it shows is the one you expect, then **Review deployments**, tick `production`, **Approve and deploy**. If `master` moved on since you checked, reject it and start again.

It worked when the run ends green: its last step checks the live site serves exactly what that commit builds. `https://notjust.today/healthz` then shows the commit's first 12 characters. If the last step fails, see [Rolling back](on-call.md#rolling-back).

## Set or replace a secret

**Cloudflare dashboard > Workers & Pages > notjust-today > Settings > Variables and Secrets > Add**, type **Secret**, the name, paste the value, **Save** (deploy if asked). From a checkout, `npx wrangler secret put <NAME> --env demo` does the same. A secret takes effect within a few seconds and stays through deploys and rollbacks.

| Secret | What it is | Before you change it |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | The Google sign-in client | Both come from the same client in Google Cloud |
| `TOKEN_KEY` | Encrypts every stored Google key | Changing it signs everyone out; each person connects once more |
| `ACCOUNT_KEY` | Ties each preorder to its Google account | Never change it: a new key loses every preorder's link to its account. Keep a copy in the password manager ("Check the backup of `ACCOUNT_KEY`") |
| `STRIPE_READ_KEY` | Lets the Worker confirm payments and refunds | See [The read-only Stripe key](#the-read-only-stripe-key) |
| `STRIPE_WEBHOOK_SECRET` | Checks that webhook calls come from Stripe | See [The Stripe webhook](#the-stripe-webhook) |
| `SWEEP_HEARTBEAT_URL` | Where the daily sweep reports that it ran | See [The sweep's heartbeat](#the-sweeps-heartbeat) |

## The read-only Stripe key

Only needed when the key is new, revoked, or missing a permission (the logs show `sweep.failed` with `status` 401 or 403, or `sweep.disputes_unreadable`).

1. Stripe dashboard: **Developers > API keys > Create restricted key**. Choose "Building your own integration" if asked. Name it `notjust-today-worker-read`.
2. Set every permission to **None**, then **Read** for **Checkout Sessions**, **PaymentIntents**, **Charges** and **Disputes**. Nothing else. Create it and copy the `rk_live_...` value.
3. Set it as the secret `STRIPE_READ_KEY` ("Set or replace a secret"). Keep a copy in the password manager.
4. If it replaces an old key, delete the old one in Stripe.

It worked when the next day's log shows `sweep.clean` or `sweep.mismatch`, not `sweep.failed`. No deploy is needed: a buyer's next visit uses the new key within 10 minutes.

## The Stripe webhook

Only needed when the endpoint is new, or Stripe disabled it after three days of failures.

1. **Stripe dashboard > Developers > Webhooks > Add endpoint** (in the newer Workbench: **Event destinations > Add destination**, "Your account", **Webhook endpoint**).
2. Endpoint URL: `https://notjust.today/stripe/webhook`.
3. Select exactly these five events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `charge.refunded`, `charge.dispute.closed`.
4. Payload style: **Snapshot** (not Thin). API version: leave the account default. Create it.
5. On the endpoint's page, reveal the **Signing secret** (`whsec_...`) and set it as the secret `STRIPE_WEBHOOK_SECRET` right away. Until it is set, deliveries get 503 and Stripe retries them, so nothing is lost, but Stripe may email about failures.

It worked when, after the next real payment, the endpoint's **Event deliveries** list shows **200** for `checkout.session.completed` and the Worker's log (**Workers & Pages > notjust-today > Observability**) has a `stripe.webhook` line with `outcome` `recorded` (`pending` for a bank payment). `outcome` `nothing` is also fine when the thanks page recorded the payment a moment earlier, as long as the buyer's record holds the payment (on-call can check with the search in [Is an unlinked payment already linked?](on-call.md#is-an-unlinked-payment-already-linked), which works for any payment). A 200 alone isn't proof: `outcome` `ignored` means the payment's link isn't the one in `PRO_LINK_ID`. Stripe has no test button for a live endpoint, so the first real payment is the check. A **400** means the secret pasted isn't this endpoint's; a **503** means it isn't set.

## Refund a payment

**Stripe dashboard > Payments**, open the payment, **Refund**, the full amount. For a payment made from inside the app that is all: within seconds the webhook removes the preorder, its vote and its idea, and the buyer sees "Preorder Pro" again. A partial refund leaves Pro in place.

A payment that was linked by hand to a buyer's record (one that names no account) is different: the refund removes nothing by itself, and the sweep then reports it as `needsSync`. After refunding it, have on-call [`sync` that checkout](on-call.md#the-admin-command).

Refund when a buyer asks and when someone paid twice. When the logs show `pro.paid_unlinked` or the sweep reports `unlinked` (a payment that names no account, made through the bare link), first have on-call [check it isn't already linked](on-call.md#is-an-unlinked-payment-already-linked) to the buyer's record. If it is, don't refund it: the buyer is keeping it. If it isn't, refund it, and the buyer can preorder from inside the app.

## The Payment Link

The preorder sells through one Stripe Payment Link. `PRO_URL` in the `demo` block of `wrangler.jsonc` is its address and `PRO_LINK_ID` its `plink_...` id. In Stripe, under **Payment links**, check:

- The link is **Active**. A deactivated link can be reactivated only here (the link, **Activate**).
- Its after-payment redirect is `https://notjust.today/pro/thanks?session_id={CHECKOUT_SESSION_ID}`.
- The payment methods its checkout shows are the ones you mean to offer.

## The sweep's heartbeat

The daily sweep pings a dead-man check after each run, so a missing or failed run reaches you.

1. At a dead-man service that takes healthchecks.io's form, make a check with a period of one day and a grace of a few hours.
2. Copy its ping address (for example `https://hc-ping.com/<uuid>`) and set it as the secret `SWEEP_HEARTBEAT_URL`.

It worked when the service shows a ping after the next run, at 04:17 UTC.

## Cloudflare alerts and analytics

- **Alerts on error lines.** The hosted copy groups its error-level log lines in Cloudflare's error detection, but sends nothing until a notification is added: **Workers & Pages > notjust-today > Observability**, add a notification for Issues, to an address you read.
- **Web Analytics stays off.** The privacy notice says there is no analytics, and Cloudflare turns its Web Analytics on by default for a domain. Check: `curl -s -H 'accept: text/html' -A 'Mozilla/5.0 Firefox/130.0' https://notjust.today/ | grep -c cloudflareinsights` prints 0. If it doesn't: open the domain, **Speed > Real user monitoring**, **Disable completely**, then **Disable RUM**. The Speed settings can say "Disabled" while the script still arrives, so check again after.

## Google

The sign-in uses the Google Cloud project's OAuth client. Its **Authorized redirect URIs** include `https://notjust.today/auth/callback`, and the project is **In production** under **Google Auth Platform > Audience**. If everyone is signed out after about a week, the project went back to Testing: **Audience > Publish app**. To replace the client secret, make a new one on the client, set it as `GOOGLE_CLIENT_SECRET`, then delete the old one.

Google's Calendar API quota page says that from February 1, 2027, "AI agents or similar access tools calling Google Workspace data must use MCP servers instead of REST APIs." Not Just Today is a web app a person uses directly, so this isn't expected to apply; it's worth a look if Google changes the wording.

## Check the backup of `ACCOUNT_KEY`

A lost `ACCOUNT_KEY` can't be recovered, so the stored copy matters. To check it matches the live key without revealing either, compare eight characters:

This works only while the preorder is on and `ACCOUNT_KEY` is set; otherwise the address answers 404.

1. Signed in to the app in a browser, open `https://notjust.today/api/key-check`. It answers `{"check":"1a2b3c4d"}`.
2. In a terminal, run the line below, paste the key exactly as stored (the base64 text) at the silent prompt, and press Enter:

```sh
read -rs K; printf 'njt-key-check:v1' | openssl dgst -sha256 -hmac "$K" | tail -c 65 | head -c 8; unset K
```

The same eight characters mean the copy is right.

## Turn the preorder off, or on again

The hosted copy sells Pro while `"PRO_PREORDER": "on"` is in the `demo` block of `wrangler.jsonc`.

- **To turn it off:** first deactivate the Payment Link in Stripe (**Payment links**, the link, **Deactivate**), so no one can start a payment the app will no longer take. Then change `PRO_PREORDER` to `"off"` in a pull request to `master`, merge it, and deploy ("Approve a deploy"). Once off, the webhook answers 404 and the daily sweep stops, so a bank payment still clearing (`npm run pro:records -- list` counts them) is recorded only when the preorder is next on; refund it if it won't be. Records already written stay, and show again when it's next turned on.
- **To turn it on:** the secrets `ACCOUNT_KEY` and `STRIPE_READ_KEY`, and `PRO_URL`, `PRO_LINK_ID`, `PRO_PRICE` and `PRO_SHIPS_BY`, must be set, or nothing shows. If `ACCOUNT_KEY` has never been set, make it with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`, save it in the password manager first, then set it; it can never be changed afterwards. Re-read the privacy notice and terms first: they gain their preorder paragraphs in the same deploy, so if you change them, change their dates to the day (`TERMS_UPDATED_PREORDER` in `src/server/landing.ts`, `UPDATED_PREORDER` in `src/sources/google/privacy.ts`). Set `"on"`, deploy, and check "The Payment Link".

It worked when `/privacy` contains "A preorder is linked to your Google account", `/terms` contains "A preorder belongs to the Google account", the home page's Pro section states the price and ship month with no payment link, and signed in, "Preorder Pro" shows a notice before anything goes to Stripe.

## Read the Pro tally and the ideas

With a Cloudflare API token that can read Workers KV (Cloudflare dashboard, **My Profile > API Tokens > Create Token**, permission **Account > Workers KV Storage > Read**; **Edit** for the ideas command below):

```sh
CLOUDFLARE_API_TOKEN=... npm run poll:tally
```

It prints the totals for "What should Pro do first?" (one answer per signed-in browser, so read it as a ranking, not a census), the live-mode preorder votes for "What do you want most from Pro?", and how many ideas there are. To check older preorder votes against real payments, list the paid Checkout Session ids (`cs_live_...`, one per line) in a file kept out of the repository and add `-- --match paid-ids.txt`. The ids are hashed on your machine; it prints only how many votes match a payment.

To read the ideas themselves: `npm run pro:records -- ideas --out DIR` (with a token that can write Workers KV, as in [on-call.md](on-call.md#the-admin-command)) writes one `{ ref, mode, paid, text }` file per idea. Only `paid: true` is a buyer's word. The text is a stranger's: read it as data, and never paste it unescaped into a page, a prompt or an issue.

## A deletion request

When a buyer asks for their preorder data to be deleted, the steps are in [on-call.md](on-call.md#a-deletion-request). Disconnect alone doesn't remove a preorder, because it records a purchase.
