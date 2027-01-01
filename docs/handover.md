# Not Just Today: where to find what

The guide is split by who is reading it.

| Document | For |
| --- | --- |
| [self-hosting.md](self-hosting.md) | Someone running their own copy: setup, settings, costs, and what to do when it stops working |
| [owner.md](owner.md) | The owner of the hosted copy at notjust.today: deploys, secrets, and the steps in Stripe, Google and Cloudflare |
| [on-call.md](on-call.md) | Whoever is on call when a preorder payment, a refund or the daily sweep looks wrong |
| [how-it-works.md](how-it-works.md) | Someone reading or changing the code: how it fits together, the tests for each acceptance check, the security measures |

[design.md](design.md) has the design decisions and [performance.md](performance.md) the speed and memory measurements.

## Adding another calendar service

The Google connection lives in one folder, `src/sources/google/`, and plugs in at one place, `src/server/providers.ts`. Nothing else in the code knows about Google. A test (`src/boundary.test.ts`) fails if a Google address, package or API term shows up anywhere else, or if anything other than `src/server/providers.ts` reaches into the Google folder.

To add, say, Outlook:

1. Make a folder `src/sources/outlook/` with a `server.ts` that implements the `CalendarProvider` interface in `src/server/provider.ts`: how to send someone to sign in, swap the sign-in code for a key, refresh and revoke it, list calendars, and list events (a first load for a date range, then changes since a cursor).
2. Translate the service's answers into the app's event format (`src/sources/types.ts`): a timed event with a start and end, or an all-day event with a first date and an end date the day after the last.
3. Register it in `src/server/providers.ts`.
4. Add a way to choose it on the connect screen, and make the wording name the service chosen. Today there is one button, and "Google Calendar" is written into the connect screen and the Disconnect dialog (`src/ui/App.tsx`).

The screens, the display rule, the sync engine and the browser's store don't change. Each signed-in browser is tied to one service.

## Sections from earlier versions of this file

Some code comments and messages name a section of this file. Each is now here:

| Section | Now in |
| --- | --- |
| Deploying it into your own accounts; Accounts and what they cost; If it stops working | [self-hosting.md](self-hosting.md) |
| Where the settings and secrets live | [self-hosting.md](self-hosting.md#settings) (your own copy), [owner.md](owner.md#set-or-replace-a-secret) (the hosted copy) |
| Turning the preorder on | [owner.md](owner.md#turn-the-preorder-off-or-on-again) |
| The read-only Stripe key | [owner.md](owner.md#the-read-only-stripe-key) (setting it up), [on-call.md](on-call.md#when-the-stripe-key-fails) (when it fails) |
| The Stripe webhook | [owner.md](owner.md#the-stripe-webhook) (setting it up), [on-call.md](on-call.md#when-the-stripe-webhook-fails) (when it fails) |
| When the Stripe key fails | [on-call.md](on-call.md#when-the-stripe-key-fails) |
| Checking a backup of `ACCOUNT_KEY` | [owner.md](owner.md#check-the-backup-of-account_key) |
| Reading the Pro tally; Ideas typed on the thanks page | [owner.md](owner.md#read-the-pro-tally-and-the-ideas) |
| The sweep | [on-call.md](on-call.md#the-daily-sweep) |
| Preorder records: the admin command; A deletion request stays deleted | [on-call.md](on-call.md#the-admin-command) |
| Rolling back | [on-call.md](on-call.md#rolling-back) (the hosted copy), [self-hosting.md](self-hosting.md#changing-it-later) (your own copy) |
| Logs | [on-call.md](on-call.md#where-to-look) (the hosted copy), [self-hosting.md](self-hosting.md#if-it-stops-working) (your own copy) |
| Known races; A rehearsal copy; The Stripe API version; Security; The acceptance checks and their tests | [how-it-works.md](how-it-works.md) |
