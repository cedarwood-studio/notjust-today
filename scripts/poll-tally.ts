// The tallies of the Pro questions (src/server/poll.ts), read straight from the Worker's store, no dashboard:
//   - "What should Pro do first?", the free question per signed-in browser (`poll:pro-first:`), asked until the
//     preorder opened;
//   - "What do you want most from Pro?", the vote that comes with a preorder (`poll:pro-paid:`), one per Checkout Session.
// It lists only the polls' own keys and counts the answer each one carries; it reads no session record and prints no key.
//
// Paid votes are unverified: the server checks a checkout reference's format only. To match them against Stripe's
// payments, put the paid Checkout Session ids (cs_live_..., one per line) in a file and pass --match <file>. The ids
// are hashed here, on this machine, and compared with the stored hashes; only the counts are printed.
//
// Usage (with a Cloudflare token that can read Workers KV in CLOUDFLARE_API_TOKEN):
//   node scripts/poll-tally.ts                       the hosted copy (its namespace id is pinned in wrangler.jsonc's demo block)
//   node scripts/poll-tally.ts --worker notjust-today-selfrun    your own copy
//   node scripts/poll-tally.ts --namespace-id <id>   a namespace by id
//   node scripts/poll-tally.ts --match paid-ids.txt  also match paid votes against these Checkout Session ids
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { namespaceId } from "./pro-records-lib.ts";
import { IDEA_PREFIX } from "../src/server/idea.ts";
import { PAID_POLL_PREFIX, POLL_PREFIX, tally, tallyPaid } from "../src/server/poll.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const wrangler = (args: string[]) => execFileSync("npx", ["wrangler", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const id = namespaceId(process.argv, () => JSON.parse(wrangler(["kv", "namespace", "list"])) as { id: string; title: string }[]);
const list = (prefix: string) => JSON.parse(wrangler(["kv", "key", "list", "--namespace-id", id, "--remote", "--prefix", prefix])) as { name: string; metadata?: unknown }[];
const keys = list(POLL_PREFIX);
const t = tally(keys);
const pct = (n: number) => (t.total ? `${Math.round((100 * n) / t.total)}%` : "-");
console.log(`What should Pro do first? ${t.total} answers, ${new Date().toISOString().slice(0, 10)}`);
console.log(`  More than one Google account   ${String(t.accounts).padStart(4)}  ${pct(t.accounts)}`);
console.log(`  Apple and Outlook calendars    ${String(t.calendars).padStart(4)}  ${pct(t.calendars)}`);
console.log(`  Calendar files and feeds       ${String(t.ical).padStart(4)}  ${pct(t.ical)}`);

const p = tallyPaid(list(PAID_POLL_PREFIX));
const ppct = (n: number) => (p.total ? `${Math.round((100 * n) / p.total)}%` : "-");
console.log(`\nWhat do you want most from Pro? (with a preorder, unverified until matched) ${p.total} votes${p.test ? `, plus ${p.test} in test mode, not counted` : ""}`);
console.log(`  More than one Google account   ${String(p.accounts).padStart(4)}  ${ppct(p.accounts)}`);
console.log(`  Apple and Outlook calendars    ${String(p.calendars).padStart(4)}  ${ppct(p.calendars)}`);
console.log(`  Calendar files and feeds       ${String(p.ical).padStart(4)}  ${ppct(p.ical)}`);
// Ideas typed on the thanks page: only the count here. The text is exported by `scripts/pro-records.ts ideas` and read as data.
console.log(`  Ideas typed with a preorder: ${list(IDEA_PREFIX).length} (not read here)`);
const matchFile = arg("--match");
if (matchFile) {
  const ids = new Set(readFileSync(matchFile, "utf8").split(/\s+/).filter((l) => /^cs_live_/.test(l)));
  const paid = new Set([...ids].map((i) => createHash("sha256").update(i).digest("hex")));
  const matched = p.hashes.filter((h) => paid.has(h)).length;
  console.log(`  Matched to a payment: ${matched} of ${p.total} votes; ${paid.size - matched} of ${paid.size} payments have no vote`);
}
