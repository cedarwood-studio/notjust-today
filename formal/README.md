# Machine-checked models of the preorder's payment records

An experiment: can a formal model of the payment path work as an ordinary automated test, and stay in step with the code? Two models, each with the tool that fits its question.

| Question | Model | Tool | Run in CI |
| --- | --- | --- | --- |
| What does `settle()` decide for one checkout, given Stripe's answer and the store? | `lean/Settle.lean` | Lean 4 (core only, no mathlib) | Yes, through the generated fixture |
| What can go wrong when the writers interleave over a store with stale reads? | `tla/Preorder.tla` | TLA+ (PlusCal), checked with TLC | No (minutes of model checking; run by hand) |

## The decision model and the conformance test

`lean/Settle.lean` is `settle()` (`src/server/settle.ts` with the functions it calls in `pro-account.ts`, and `verifyCheckout` in `stripe.ts`) as a pure function over small finite types: one checkout (C1) for account A, a second payment (C2), the record's states, markers, tombstones and the pending record. Its rules are theorems, each checked by the Lean kernel over the whole finite domain (41 Stripe answers times 816 stores), and a few hold for every store, records of any length included.

`lean/Gen.lean` enumerates the same domain and writes `src/server/settle.conformance.json`. `src/server/settle.conformance.test.ts` runs the real `settle()` on every case (an in-memory store and a stand-in Stripe; the test's header says what that adapter assumes) and compares the verdict, the outcome and the store afterwards. That test is part of `npm test` and needs no Lean.

So neither side can change alone:

- a change to the code that the model doesn't share fails the conformance test;
- a change to the model that breaks one of its rules fails `lake build`;
- a change to the model that keeps its rules but differs from the code fails the conformance test once the fixture is regenerated, and `lean/check.sh` fails until it is.

Commands (from this directory, with [elan](https://github.com/leanprover/elan) installed; the toolchain is pinned in `lean/lean-toolchain`):

```sh
lean/check.sh            # check the proofs, and that the committed fixture is the model's
lean/check.sh --write    # after a deliberate change to the model: check the proofs and rewrite the fixture
npx vitest run src/server/settle.conformance.test.ts   # from the repository root: the code against the fixture
```

When the code's behavior changes on purpose, change the model the same way, run `lean/check.sh --write`, and commit the model, the fixture and the code together.

## The interleaving model

`tla/Preorder.tla` models Stripe's state per checkout changing over time, the store with reads that can return any value written since the last `Tick` (the staleness window), and each writer as read, decide and write steps that interleave: `settle()` (the webhook, the thanks page and the pending recheck), the daily refund check, a deletion request, and the in-Worker sweep with its deletion hold. The file's header lists what it leaves out.

The sweep is now built (`src/server/sweep.ts`; the model's header still calls it planned). It is modeled as it works: it reads the hold, then calls `settle()`. Three differences from the model, which a later revision of the model should take in:

- The code reads the hold again before each repair, not only once at the start, and stops repairing when it shows. The model's single read is the weaker case.
- The model's sweep settles one checkout per run (`SweepFast` bounds a run to one staleness window), and its hold is read fresh once a window has passed. A code run settles up to 25 checkouts a little over a second apart, the deletion waits 90 seconds after writing the hold, and the store can serve a cached "not found" for the hold for a minute or more. So the model's `deletion-sweep-only-hold-fast` result is a margin in the code, not a guarantee: a hold seen late, or a slow repair, can still let the sweep write a deleted payment back (the model's `deletion-sweep-only-hold-slow` run shows how), and the converge runs show the next pass takes it off. `src/server/sweep.test.ts` has that case against a store that serves a stale "not found".
- The admin `delete` writes the hold after its checks and its read of the record, not before them (so a refused deletion writes nothing). Its tombstones come from Stripe's listing as well as from that read, so a payment the sweep records during the wait still gets one.

The Lean model and its fixture are unchanged: `settle()` decides as before (only one log line's level changed).

`tla/check.sh` runs TLC once per question, each with its own small bounds, and prints whether the property held and, if not, the counterexample as plain steps (`tla/trace.py`). Each run names the result it expects, so the script exits non-zero when a result changes. The first runs are the control: the model must find the race `docs/how-it-works.md` already documents ("Known races") (a refunded payment written back) before a clean result elsewhere means anything.

```sh
TLA2TOOLS=/path/to/tla2tools.jar tla/check.sh           # every run (about 15 minutes on 2 cores)
TLA2TOOLS=/path/to/tla2tools.jar tla/check.sh control   # only the control runs
```

It needs Java 11 or later and `tla2tools.jar` from the TLA+ releases (v1.8.0 was used).
