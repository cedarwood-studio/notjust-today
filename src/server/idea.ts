// The free-text idea on the Pro thanks page ("Something else? Tell us what we've missed."). A buyer's words are
// outsider text: the Worker never reads them for meaning, never passes them to a model or a fetch, never logs them and
// never puts them in a URL. They are cleaned (cleanIdea), stored beside the vote, and echoed only HTML-escaped on that
// buyer's own page. The operator exports them with scripts/pro-records.ts ideas and reads them as data, never as
// instructions.
//
// Storage: `poll:pro-idea:<hash>`, <hash> the SHA-256 of the Checkout Session id, the same hash the vote sits under.
// The value is the cleaned text; the metadata is only the mode (live or test). Same lifetime as the vote.

import { sha256hex } from "./crypto.ts";
import type { Env } from "./env.ts";
import { POLL_TTL_S, WriteRefused } from "./poll.ts";
import { converged } from "./store.ts";

export const IDEA_PREFIX = "poll:pro-idea:";
export const IDEA_MAX = 280;

/**
 * The cleaning, in this order:
 *  1. unpaired surrogates are dropped;
 *  2. Unicode NFKC;
 *  3. tabs, newlines, NEL and the line and paragraph separators become spaces;
 *  4. every control character (C0, C1, DEL), every format character and every default-ignorable code point is
 *     removed. That covers zero-width and bidi controls (U+200B to U+200F, U+202A to U+202E, U+2060 to U+2069,
 *     U+FEFF), the Arabic letter mark, the soft hyphen, interlinear annotation marks, the invisible "tag" characters
 *     used to hide instructions in plain-looking text, every variation selector (U+FE00 to U+FE0F and U+E0100 to
 *     U+E01EF, which can carry a hidden byte each), the combining grapheme joiner, the Mongolian variation selectors
 *     and the Hangul fillers. Private-use and unassigned code points, which display as nothing or as a box, go too,
 *     and so does the blank Braille pattern (U+2800), which looks like a space;
 *  5. every run of whitespace becomes one space, and the ends are trimmed;
 *  6. steps 2 to 5 repeat until nothing changes (a removal can leave a pair that NFKC joins), at most four times;
 *  7. the text is cut to IDEA_MAX code points.
 * An empty result means "no idea". The result is stable: cleaning it again gives the same text.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/gu;

function cleanOnce(s: string): string {
  s = s.normalize("NFKC").replace(/\p{Cs}/gu, "");
  s = s.replace(/[\t\n\v\f\r\u0085\u2028\u2029]/g, " ");
  s = s.replace(INVISIBLE, "");
  return s.replace(/\s+/gu, " ").trim();
}

export function cleanIdea(input: unknown): string {
  if (typeof input !== "string") return "";
  let s = input.replace(/\p{Cs}/gu, "");
  for (let i = 0; i < 4; i++) {
    const next = cleanOnce(s);
    if (next === s) break;
    s = next;
  }
  const points = Array.from(s);
  return points.length > IDEA_MAX ? cleanOnce(points.slice(0, IDEA_MAX).join("")) : s;
}

export async function readIdeaByHash(env: Env, hash: string): Promise<string | null> {
  const v = await env.SESSIONS.get(IDEA_PREFIX + hash);
  // Read back through the same cleaning, so nothing but cleaned text ever reaches a page.
  const c = typeof v === "string" ? cleanIdea(v) : "";
  return c || null;
}

export async function readIdea(env: Env, checkoutId: string): Promise<string | null> {
  return readIdeaByHash(env, await sha256hex(checkoutId));
}

/**
 * Stores the cleaned idea, or deletes it when it is empty. Returns what is now stored (null when nothing). Nothing is
 * written when the stored value already equals the new one (including deleting what is not there). `permit` is asked
 * only when a write would really happen; a false answer throws WriteRefused.
 */
export async function writeIdeaByHash(env: Env, hash: string, mode: "live" | "test", raw: unknown, permit?: () => boolean): Promise<string | null> {
  const text = cleanIdea(raw);
  if (!text) {
    if ((await env.SESSIONS.get(IDEA_PREFIX + hash)) !== null) {
      if (permit && !permit()) throw new WriteRefused();
      await converged(() => env.SESSIONS.delete(IDEA_PREFIX + hash), async () => (await env.SESSIONS.get(IDEA_PREFIX + hash)) === null);
    }
    return null;
  }
  if ((await readIdeaByHash(env, hash)) !== text) {
    if (permit && !permit()) throw new WriteRefused();
    await converged(
      () => env.SESSIONS.put(IDEA_PREFIX + hash, text, { expirationTtl: POLL_TTL_S, metadata: { m: mode } }),
      async () => (await readIdeaByHash(env, hash)) === text,
    );
  }
  return text;
}

// ---------- the studio's admin side (scripts/pro-records.ts) ----------

export interface IdeaRecord {
  /** `njt-idea:` and the first 12 hex characters of the checkout id's hash: enough to tell ideas apart, not to find the buyer. */
  ref: string;
  mode: "live" | "test";
  /**
   * Whether Stripe confirmed the checkout id as a paid preorder: the Worker's own check left its marker, or
   * pro:records sync put it on a record. The Worker takes an idea only for a confirmed id. One an older version took on
   * the id's format alone, where anyone could type an idea under a made-up live-looking id, shows `paid: false`: it is
   * unverified and is not a buyer's word until it matches.
   */
  paid: boolean;
  /** Cleaned text (cleanIdea), still outsider text: whoever reads it treats it as data. */
  text: string;
}

/**
 * Every stored idea, cleaned again on the way out. `paidHashes`: the checkout hashes held by records confirmed paid.
 */
export async function ideaRecords(
  kv: { get(key: string): Promise<string | null>; list(prefix: string): Promise<{ name: string; metadata?: unknown }[]> },
  paidHashes: ReadonlySet<string> = new Set(),
): Promise<IdeaRecord[]> {
  const out: IdeaRecord[] = [];
  for (const k of await kv.list(IDEA_PREFIX)) {
    const hash = k.name.slice(IDEA_PREFIX.length);
    if (!/^[0-9a-f]{64}$/.test(hash)) continue;
    const text = cleanIdea(await kv.get(k.name));
    if (!text) continue;
    const mode = (k.metadata as { m?: unknown } | undefined)?.m === "live" ? "live" : "test";
    out.push({ ref: `njt-idea:${hash.slice(0, 12)}`, mode, paid: paidHashes.has(hash), text });
  }
  return out;
}
