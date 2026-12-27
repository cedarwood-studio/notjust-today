// `npm run verify -- <origin>`: checks that the browser files a copy serves are the ones this commit builds.
// It reads the commit the copy reports (/version, or the twelve characters of /healthz), requires this checkout to be
// clean and at that commit, builds, then fetches each built file from the copy and compares SHA-256 hashes.
// Not compared: the pages the Worker renders itself (/, /privacy, /terms), because they carry the operator's settings,
// and index.html, which only a signed-in browser is served. Nothing here proves what the server's own code does.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface Row {
  path: string;
  expected: string;
  served: string | null;
  result: "match" | "mismatch" | "missing" | "not compared";
  note?: string;
}

/** Files only a signed-in browser is served at this address, so a plain request cannot compare them. */
export const SIGNED_IN_ONLY = new Set(["/index.html"]);

export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Every file under `dir`, as a site path ("/assets/x.js") and its hash, sorted by path. */
export function builtFiles(dir: string): { path: string; hash: string }[] {
  const out: { path: string; hash: string }[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push({ path: "/" + relative(dir, p).split(sep).join("/"), hash: sha256(readFileSync(p)) });
    }
  };
  walk(dir);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The full hash a copy reports: a 40-character /version answer, else the short one /healthz shows, resolved with `resolve`. */
export function reportedCommit(version: string | null, healthz: string | null, resolve: (short: string) => string | null): { commit: string | null; dirty: boolean; problem?: string } {
  const full = version?.trim().match(/^([0-9a-f]{40})(-dirty)?$/);
  if (full) return { commit: full[1], dirty: !!full[2] };
  const short = healthz?.trim().match(/ ok ([0-9a-f]{7,12})(-dirty)?$/);
  if (!short) return { commit: null, dirty: false, problem: "the copy does not report a commit (no /version, and /healthz shows none)." };
  const commit = resolve(short[1]);
  return commit ? { commit, dirty: !!short[2] } : { commit: null, dirty: !!short[2], problem: `the copy reports commit ${short[1]}, which this checkout does not have. Run git fetch and try again.` };
}

/** Fetches each file from `origin` one at a time, `pauseMs` apart, and compares it with the built hash. */
export async function compareFiles(origin: string, files: { path: string; hash: string }[], pauseMs = 300, fetcher: typeof fetch = fetch): Promise<Row[]> {
  const rows: Row[] = [];
  for (const [i, f] of files.entries()) {
    if (i > 0 && pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
    let res: Response;
    try {
      res = await fetcher(origin + f.path, { redirect: "manual", headers: { "user-agent": "notjust-verify" } });
    } catch (e) {
      rows.push({ path: f.path, expected: f.hash, served: null, result: "missing", note: `request failed: ${(e as Error).message}` });
      continue;
    }
    if (SIGNED_IN_ONLY.has(f.path) && res.status !== 200) {
      rows.push({ path: f.path, expected: f.hash, served: null, result: "not compared", note: "served only to a signed-in browser" });
    } else if (res.status !== 200) {
      rows.push({ path: f.path, expected: f.hash, served: null, result: "missing", note: `status ${res.status}` });
    } else {
      const served = sha256(new Uint8Array(await res.arrayBuffer()));
      rows.push({ path: f.path, expected: f.hash, served, result: served === f.hash ? "match" : "mismatch" });
    }
  }
  return rows;
}

export const failures = (rows: Row[]) => rows.filter((r) => r.result === "mismatch" || r.result === "missing");

export function summary(rows: Row[], commit: string): string {
  const bad = failures(rows);
  const checked = rows.filter((r) => r.result === "match").length;
  if (bad.length) return `NOT verified: ${bad.length} of ${rows.length} files differ from commit ${commit.slice(0, 12)}: ${bad.map((r) => r.path).join(", ")}`;
  return `Verified: ${checked} files served match the build of commit ${commit.slice(0, 12)}.`;
}

const fetchText = async (url: string): Promise<string | null> => {
  const res = await fetch(url, { redirect: "manual", headers: { "user-agent": "notjust-verify" } });
  return res.status === 200 ? await res.text() : null;
};

function main(arg: string | undefined) {
  return (async () => {
    const fail = (why: string, code = 1): never => {
      console.error(why);
      process.exit(code);
    };
    if (!arg) fail("Usage: npm run verify -- <origin>   (for example https://example.test)", 2);
    let origin: string;
    try {
      const u = new URL(arg!);
      if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname)) throw new Error("not https");
      origin = u.origin;
    } catch {
      return fail("The origin must be an https address, such as https://example.test.", 2);
    }
    const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const reported = reportedCommit(await fetchText(`${origin}/version`), await fetchText(`${origin}/healthz`), (short) => {
      try {
        return git("rev-parse", "--verify", `${short}^{commit}`);
      } catch {
        return null;
      }
    });
    if (!reported.commit) return fail(`Cannot verify: ${reported.problem}`);
    if (reported.dirty) return fail("Cannot verify: the copy was deployed from a working tree with uncommitted changes.");
    console.log(`${origin} reports commit ${reported.commit}`);
    const head = git("rev-parse", "HEAD");
    if (head !== reported.commit) return fail(`This checkout is at ${head.slice(0, 12)}. Run: git checkout ${reported.commit}`);
    if (git("status", "--porcelain")) return fail("This checkout has uncommitted changes. Commit or stash them, then run this again.");
    execFileSync("npm", ["run", "build"], { stdio: "inherit" });
    const rows = await compareFiles(origin, builtFiles("dist"));
    for (const r of rows) console.log(`${r.result.padEnd(12)} ${r.path.padEnd(36)} ${(r.served ?? r.expected).slice(0, 16)}${r.note ? `  (${r.note})` : ""}`);
    console.log("Not compared: the pages the server renders itself (/, /privacy, /terms), which carry its settings.");
    console.log(summary(rows, reported.commit));
    process.exit(failures(rows).length ? 1 : 0);
  })();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv[2]);
