# On call: payments and the daily sweep

For whoever is on call for the hosted copy at notjust.today when something about a preorder payment, a refund or the daily sweep looks wrong. Each section starts from what you see. For how the records work, see [how-it-works.md](how-it-works.md#the-pro-question-and-the-preorder). Steps that need the owner's hands in Stripe, Google or Cloudflare are in [owner.md](owner.md).

The calendar itself doesn't depend on any of this: whatever fails here, everyone's year keeps working and a buyer who has Pro keeps it.

## Where to look

- **Logs:** Cloudflare dashboard, **Workers & Pages > notjust-today > Observability** (Workers Logs). From a checkout, `npx wrangler tail --env demo` shows them live. Filter on `sweep.`, `pro.` or `stripe.webhook`.
- **Alerts:** error-level lines reach Cloudflare's error detection (Workers Issues) and whatever notification the owner added for it. The sweep's heartbeat service alerts on a failed or missing run.
- **Stripe:** the webhook destination's **Event deliveries** list shows what Stripe sent and what it got back.
- **The store, counted:** `npm run pro:records -- list` prints how many paid records, old unconfirmed claims and bank payments still clearing there are.
- **Which code is live:** `https://notjust.today/healthz` answers `Not Just Today ok <commit>`.

## What you see, and what to do

| What you see | What it means | What to do | Heals by itself? |
| --- | --- | --- | --- |
| `sweep.clean` | Stripe and the store agree | Nothing | Nothing to heal |
| `sweep.mismatch` with `repaired` equal to `missing` + `extra`, and `needsSync`, `unlinked`, `refundUnread` and `disputeUnread` all 0 | The sweep found something the webhook missed and fixed it | Nothing, unless it repeats daily (see "A mismatch every day" below) | Yes, already |
| `sweep.mismatch` with `needsSync` above 0 | A payment held by another account's record, or a record of a payment with no account reference: the sweep can't touch these | `sync` that checkout ([the admin command](#the-admin-command)) | No |
| `pro.paid_unlinked`, or `sweep.mismatch` with `unlinked` above 0 | A payment that names no account: someone paid through the bare payment link. `unlinked` also counts payments already linked by hand to the buyer's paid record | First [check it isn't already linked](#is-an-unlinked-payment-already-linked). If it is, do nothing: refunding it takes back a payment the buyer means to keep. If not, the owner refunds it in Stripe and the buyer preorders again from inside the app | No; repeats daily until refunded or linked |
| `sweep.clean` with `unlinked` above 0 | Every payment that names no account is already linked by hand | Nothing | Nothing to heal |
| `sweep.mismatch` with `refundUnread` above 0 | A refund answer that contradicts itself | Look at the payment in Stripe's dashboard | No |
| `sweep.failed`, `stage` `list`, `status` 401 or 403 | The read-only Stripe key is missing, revoked, or lacks a permission | The owner replaces the key or adds the permission ([owner.md](owner.md#the-read-only-stripe-key)) | The next run after the fix |
| `sweep.failed`, `stage` `config` | `STRIPE_READ_KEY` or `PRO_LINK_ID` missing | Same as above | The next run after the fix |
| `sweep.failed`, `stage` `bounds` or `deadline` | More than 15 repairs were needed, or the run hit its two-minute limit | Usually nothing; see "When the sweep runs out of room" | Usually the next run |
| `sweep.failed`, `stage` `repair` | Stripe or the store failed during a repair; nothing more was written for it | Nothing, if it's a one-off | The next run |
| `sweep.failed`, `stage` `coverage` | A walk over more than 1,000 checkouts hasn't reached the oldest in 7 days | Run [`reconcile` by hand](#reconcile-by-hand) | No |
| `sweep.failed`, `stage` `store` or `internal` | The store listing failed, or an unexpected error | Check Cloudflare's status and the logs around it. The next run is tomorrow at 04:17 UTC; `reconcile` does the same now | Usually |
| `sweep.disputes_unreadable` | The key lacks Disputes read; dispute checks stop, nothing is removed | The owner adds **Disputes: Read** to the key | The next run after the fix |
| `sweep.held` | A deletion request was in progress | Nothing | Yes |
| The heartbeat service says no run arrived | The trigger is gone, the Worker isn't deployed, or Cloudflare cut the run off (the Free plan's CPU limit on a large link) | Check the cron events list (**Workers & Pages > notjust-today > Settings > Triggers**) and the last deploy | No |
| `sweep.heartbeat_failed` | The heartbeat setting isn't a plain `https` address (error), or the ping failed (warn) | Fix the secret ([owner.md](owner.md#the-sweeps-heartbeat)) if it's the setting | A failed ping: yes |
| `stripe.webhook` with `outcome` `unconfigured` (503) | `STRIPE_WEBHOOK_SECRET` isn't set | The owner sets it ([owner.md](owner.md#the-stripe-webhook)) | Stripe retries for up to three days |
| `stripe.webhook_refused`, `reason` `mismatch` | The secret set isn't this endpoint's | The owner pastes the right signing secret | Same |
| `stripe.webhook` with `outcome` `unavailable` (503) | The Stripe key or `PRO_LINK_ID`, Stripe itself, or the store failed | Check the key and Stripe's status | Stripe's next retry |
| `pro.verify_unavailable` | The thanks page couldn't confirm a new payment with Stripe (the status is logged; 0 is a timeout). The buyer saw "Couldn't confirm your payment yet" | See "When the Stripe key fails" | By the webhook's retry, the buyer reloading the thanks page, or the daily sweep; `sync` it if it is still missing after that |
| `pro.refund_check_unavailable`, `pro.dispute_check_unavailable`, `pro.pending_check_unavailable` | A recheck of an existing record failed (the status is logged; 0 is a timeout) | See "When the Stripe key fails" | At the buyer's next use of the app from 10 minutes after the failed check; the daily sweep covers a buyer who doesn't come back |
| `store.write_refused`, `pro.store_unavailable` | The store refused a write, usually the free plan's 1,000 writes a day | The visitor saw "try again in a minute"; if it lasts, check the day's write count in the KV dashboard | The webhook or a reload finishes it |
| A buyer writes that they paid but see "Preorder Pro" | The webhook hasn't landed, or they paid through the bare link | Look for the payment in Stripe: if it names no account it is `unlinked` (check and refund as above); if it does, `sync` it | Usually within seconds (webhook) or by the next sweep |
| A buyer paid twice | The Payment Link can't refuse a repeat buyer | The owner refunds the second payment | No |

## The daily sweep

Once a day at 04:17 UTC (`triggers` in the `demo` block of `wrangler.jsonc`; code in `src/server/sweep.ts`) the Worker lists every completed checkout on the preorder's Payment Link from Stripe, lists the store's preorder records, and compares them with the same rules as `reconcile`. Each checkout where they disagree goes to `settle()`, which reads it from Stripe again and writes only what Stripe says now, so a wrong comparison costs one Stripe read, never a wrong record. It is the fallback behind the webhook, which settles most things within seconds and which Stripe retries for up to three days.

It leaves alone, and counts: a bank payment still clearing (`clearing`), a payment from the last hour (`recent`, the webhook's), a refund answer that contradicts itself (`refundUnread`), and what `settle()` can't reach because it only touches the account Stripe names (`needsSync`).

### When the sweep runs out of room

Each run does at most 15 repairs and 10 dispute checks, reads at most 10 pages of 100 checkouts, and starts no repair after two minutes. A repair that is done stays done, so what's left waits for a later run:

- **A link with up to 1,000 completed checkouts** reads them all every run, so leftover repairs are picked up the next day.
- **A link with more than 1,000** is walked over several days, 10 pages a run, and the next run carries on from where the last one stopped. Repairs left over from the cap, the time limit or a deletion's hold are in pages the walk has already passed, so they wait until the walk comes back round to them, which can be several days. Run `reconcile` by hand to apply them sooner. On such a link `extra` is never counted, since only a run that reads every checkout can say a record holds a payment none of them has.

### A mismatch every day

Some findings the sweep reports every day and never clears. These need a person:

- **An account with more than five standing payments.** A record keeps only the newest five. With six or more, each run restores one and pushes another out, and reports `sweep.mismatch` every day ([issue 8](https://github.com/cedarwood-studio/notjust-today/issues/8)). Reaching this takes several missed webhooks on one account, since a paid account can't start a new checkout. The owner refunds the extra payments in Stripe, and the finding stops.
- **A payment from another Payment Link on a record** (put there by hand, or by an older version) shows as `extra` on every run that reads the whole link. `sync` can't clear it, because `sync` stops on a session from another Payment Link before writing anything.
- **A paid payment with no account reference** until it is refunded, or linked by hand to the buyer's existing paid record. Once linked, it still counts in `unlinked`, but the run no longer reports a mismatch for it.

### Is an unlinked payment already linked?

Before anyone refunds a payment that names no account, check it isn't already on a buyer's paid record. Take its Checkout Session id (`cs_live_...`, on the payment's page in Stripe), and run these one at a time, with `<id>` the `SESSIONS` id in the `demo` block of `wrangler.jsonc`:

```sh
P=$(printf '%s' cs_live_... | sha256sum | head -c 16); echo "$P"   # the payment's 16-character prefix
npx wrangler kv key list --namespace-id <id> --remote --prefix pro: > records.json; echo "exit $?"
jq -r --arg p "$P" '.[] | select(.metadata.s == "paid" and (.metadata.h | split(",") | index($p))) | .name' records.json
```

- **The listing must print `exit 0`.** Anything else means the listing failed and `records.json` says nothing: stop, fix the cause (usually the token), and run it again. Never read a failed listing as "not linked".
- **A `pro:` name printed** means the payment is on a paid record: leave it, and refund nothing.
- **Nothing printed after `exit 0`** means it is on no paid record, and the refund is the remedy. A record in another state (an old `claimed` one) gives no Pro and doesn't count as linked.

Each `pro:` entry in the listing carries `metadata.s`, the record's state, and `metadata.h`, the 16-character prefixes of its payments joined by commas (`writePro` in `src/server/pro-account.ts`).

### What the sweep doesn't catch

- **A lost dispute on a payment linked by hand.** The sweep re-checks disputes only for payments that name an account, so a lost dispute on a hand-linked payment stays on the record while the run reports clean ([issue 10](https://github.com/cedarwood-studio/notjust-today/issues/10)). The account keeps Pro through its other payment either way. When Stripe shows such a dispute lost, `sync` that checkout with the dispute in its input (add `.dispute` to the expansion).
- **Which payment is "newest".** The refund check (at most once a day, when the buyer uses the app) asks Stripe only about the payment added to the record last. A payment the sweep restored becomes that one even if it is older ([issue 9](https://github.com/cedarwood-studio/notjust-today/issues/9)), so a refund of the buyer's real newest payment is caught by the daily sweep instead (on a long link, see "When the sweep runs out of room"; `reconcile` applies it sooner).

### The heartbeat and the hold

- **The heartbeat:** after each run the Worker sends one `GET` to `SWEEP_HEARTBEAT_URL`, with `/fail` appended after a failed run. It carries nothing about anyone. Findings travel in the log lines, not the heartbeat. It doesn't show that visitors can reach the site; `/healthz` is for that.
- **A deletion request holds the sweep.** `delete` writes `sweep:hold` (15 minutes), waits 90 seconds, deletes, and writes the hold again when it finishes. The sweep reads it at the start and before each repair. It is a margin, not a guarantee: a sweep that writes a deleted payment back takes it off on its next run. A deletion covering dozens of payments can outlast the first 15 minutes ([issue 7](https://github.com/cedarwood-studio/notjust-today/issues/7)); the tombstones already written still stop those payments being recorded again, and the second `delete` run catches anything left.

## When the Stripe webhook fails

Stripe shows each delivery's answer in its **Event deliveries** list, and the log line says why (the table above). A 503 or 400 is retried for up to three days; after that Stripe stops (and may disable the endpoint, which the owner re-adds: [owner.md](owner.md#the-stripe-webhook)), and the thanks page, the session check's rechecks and the daily sweep carry on without it. A failing delivery writes and removes nothing, and once the cause is fixed, Stripe's next retry settles it with no deploy.

## When the Stripe key fails

If `STRIPE_READ_KEY` is missing, revoked, short of a permission, rate limited, or Stripe is down or slow, every place that uses it fails the same safe way (`src/server/server.test.ts`, "the failure matrix", tests each case):

- Nothing is recorded, removed or changed, apart from the time of the check. Everyone's calendar works, and a buyer who has Pro keeps it.
- No new preorder is offered while the key is missing. A buyer arriving from a payment sees "Couldn't confirm your payment yet" (503), and the webhook records it once the key is back.
- The refund check and the check of a bank payment still clearing keep the record as it is and ask again at the buyer's next use of the app, from 10 minutes after the failed check. A buyer who doesn't come back is covered by the daily sweep.
- One log line with the HTTP status.

Once the key is back or the permission added, the next check uses it, with no deploy: the buyer's next use of the app, or the daily sweep. A missing Disputes permission affects only disputed payments.

## The admin command

`npm run pro:records -- ...` (`scripts/pro-records.ts`) works on the hosted copy's store directly. It needs a Cloudflare token that can write Workers KV in `CLOUDFLARE_API_TOKEN` and the account id in `CLOUDFLARE_ACCOUNT_ID`. It calls no Stripe API: it works from Stripe's own JSON of a Checkout Session, expanded so a refund shows (with Stripe's CLI: `stripe checkout sessions retrieve <cs_id> --expand payment_intent.latest_charge > s.json`). When the key that made the JSON has **Disputes: Read**, expand `payment_intent.latest_charge.dispute` instead, so `sync` can settle a lost dispute; without it a disputed payment is left to the Worker's own check.

```sh
LINK=plink_...   # PRO_LINK_ID in the demo block of wrangler.jsonc
npm run pro:records -- sync s.json --link "$LINK" --dry-run   # what it would change
npm run pro:records -- sync s.json --link "$LINK"             # do it
npm run pro:records -- reconcile all.json --link "$LINK" --refetch <command>   # the sweep's comparison by hand ("reconcile by hand" below)
npm run pro:records -- list                                    # counts
npm run pro:records -- delete <fingerprint> --sessions listing-any-status.json --link "$LINK"   # a deletion request
npm run pro:records -- delete <cs_id>                          # a deletion request from a buyer with no record
npm run pro:records -- ideas --out DIR                         # one JSON file per idea; prints counts and file names only
```

- **Refunds are issued in Stripe's dashboard**, not with this command ([owner.md](owner.md#refund-a-payment)).
- **`--link` is required.** A session from another Payment Link, another mode, or test mode stops the command before anything is written. A file may hold one session, an array, or Stripe's list shape with `has_more: false`.
- **It writes only what changes**, and any failure prints one fixed sentence and exits 1. What was written before the failure is right on its own; run it again for the rest. A failed read stops it with nothing written.
- **`sync`, `reconcile` and `delete` share one lock**, and `sync` and `reconcile` refuse to write for two minutes after a `delete`.

What `sync` does with one checkout:

- **Paid, standing, naming an account:** that account's record holds the payment. Use it for a buyer whose webhook never landed.
- **Refunded in full, or a lost dispute in the input:** taken off every record, with its vote, idea and marker. A record with nothing left is deleted.
- **Paid with no account reference:** written nowhere and counted as "paid with no account reference". The remedy is a refund, after which the buyer preorders from inside the app. It can be linked by hand only to a buyer who already has a paid record.
- **Disputed, with no dispute status in the input:** left exactly as it is and counted as "disputed and not read". The Worker decides these.
- **Tombstoned by a deletion request:** never written back.
- **Held by another account's old `claimed` record:** taken off that account.
- **A pending record for it:** left while the payment may still clear, otherwise removed.

### `reconcile` by hand

With a key that has **Disputes: Read**, add `.dispute` to both expansions below (`payment_intent.latest_charge.dispute` and `data.payment_intent.latest_charge.dispute`); without it a disputed payment is counted as `disputeUnread` and left to the Worker's own check.

`reconcile` runs the sweep's comparison from a terminal and repairs through `sync`'s rules. Use it to apply repairs a long walk hasn't reached yet, or for a second look. Its input is every completed Checkout Session on the link; `--refetch` names a command that prints one session read from Stripe now, run before any write for that checkout. It prints one JSON line of counts and exits 3 when anything was missing or extra (before or after the run), 1 on a failure, 0 when Stripe and the store agree. Don't read each checkout on its own on a schedule: that burns through Stripe's read allowance.

```sh
set -euo pipefail
LINK=plink_...   # the preorder's Payment Link id
STRIPE=./stripe-sessions   # a small wrapper of your own around Stripe's API: "session get <cs_id> --expand ..." and "session list ..." printing Stripe's JSON
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
GET="$d/get"   # prints one Checkout Session read now: reconcile's --refetch
printf '#!/bin/sh\nexec %s session get "$1" --expand payment_intent.latest_charge\n' "$STRIPE" > "$GET"; chmod +x "$GET"
: > "$d/pages"; after=()
while :; do
  "$STRIPE" session list --limit 100 --payment-link "$LINK" --status complete \
    --expand data.payment_intent.latest_charge "${after[@]}" > "$d/page.json"
  jq -c '.data[]' "$d/page.json" >> "$d/pages"
  case "$(jq -r '.has_more' "$d/page.json")" in
    true) after=(--starting-after "$(jq -r '.data[-1].id' "$d/page.json")") ;;
    false) break ;;
    *) echo "reconcile: Stripe's list answer was not usable" >&2; exit 1 ;;
  esac
done
jq -s '{has_more: false, data: .}' "$d/pages" > "$d/all.json"
npm run --silent pro:records -- reconcile "$d/all.json" --link "$LINK" --refetch "$GET"   # add --full to look at every checkout
```

### A deletion request

A deletion request removes a buyer's preorder record, vote, idea and pending record, and writes a tombstone for each payment so nothing records it again. Tombstones are never removed.

1. Take Stripe's listing of every Checkout Session on the preorder's link, of any status: the loop above without `--status complete`, with `--expand data.payment_intent.latest_charge` (`.dispute` added with a key that has Disputes: Read), saved in Stripe's list shape as `listing-any-status.json`.
2. Run `delete <fingerprint> --sessions listing-any-status.json --link "$LINK"`. The fingerprint is that buyer's payment's `client_reference_id`, and on the live store `--link` must be the hosted copy's `PRO_LINK_ID`. It refuses, writing nothing, in two cases:
   - A checkout naming the account is still open: it prints each id. Expire it in Stripe (`stripe checkout sessions expire <cs_id>`), take a fresh listing, run again.
   - The records hold a payment the listing doesn't: it prints each hash prefix. Usually the listing is old; take a fresh one. Only for a payment known to come from outside this link, add the `--unlisted-ok <h16>[,<h16>...]` it prints.
3. A bank payment still clearing gets a tombstone too, and the command prints its id. If it clears, the owner refunds it.
4. Two minutes later, run the same command again with a fresh listing. It catches a payment written back meanwhile (the fifth known race in [how-it-works.md](how-it-works.md#known-races)).

For a buyer with no record (a vote or idea only), `delete <cs_id>` removes what is stored under that checkout and writes its tombstone. If any delete fails, the command exits 1; run it again.

## Rolling back

A bad deploy is undone by putting the previous version back. The Deploy workflow fails its last step when the live site doesn't match the commit it deployed. From a checkout with Cloudflare access:

```sh
npx wrangler deployments list --env demo      # the versions, newest first
npx wrangler rollback --env demo              # back to the previous version (asks to confirm)
npx wrangler rollback <version-id> --env demo # or to a named one
```

Then check `https://notjust.today/healthz` shows the commit you expect. A rollback restores the code and the `vars` of that version only: secrets stay as they are now, and nothing in the store is touched. Fix a bad record with `npm run pro:records`.
