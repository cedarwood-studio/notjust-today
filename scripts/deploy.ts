// `npm run deploy`: builds and deploys your own copy, from the top-level settings in wrangler.jsonc (never the `demo` or
// any other environment). It refuses while PRIVACY_OPERATOR or PRIVACY_CONTACT still hold the placeholders, because the
// privacy notice and terms name whoever runs the copy. Then typecheck, unit tests, build and the bundle-size budget, and
// `wrangler deploy` with the full commit hash as a var (COMMIT, with "-dirty" after it when the working tree has uncommitted
// changes), so /healthz and the version label on the home page, privacy and terms show it. `--check` stops after the settings check.
// The hosted copy at notjust.today has its own guarded script, `npm run deploy:hosted` (scripts/deploy-hosted.ts).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const PLACEHOLDER_OPERATOR = "OPERATOR NAME (edit before publishing)";
export const PLACEHOLDER_CONTACT = "you@example.com";

/** Why the top-level settings aren't ready to deploy, or null. */
export function settingsProblem(vars: Record<string, unknown> | undefined): string | null {
  const operator = typeof vars?.PRIVACY_OPERATOR === "string" ? vars.PRIVACY_OPERATOR.trim() : "";
  const contact = typeof vars?.PRIVACY_CONTACT === "string" ? vars.PRIVACY_CONTACT.trim() : "";
  if (!operator || operator === PLACEHOLDER_OPERATOR || !contact || contact === PLACEHOLDER_CONTACT) {
    return "set PRIVACY_OPERATOR and PRIVACY_CONTACT under vars in wrangler.jsonc to your own name and email address first (the privacy notice and terms name them).";
  }
  return null;
}

/** The arguments after `wrangler`: the top-level settings only, never an --env. */
export function deployArgs(commit: string | null): string[] {
  return commit ? ["deploy", "--var", `COMMIT:${commit}`] : ["deploy"];
}

/** The COMMIT var: the full hash of HEAD, with "-dirty" after it when `git status --porcelain` printed anything. Null when HEAD isn't a hash. */
export function commitVar(head: string, status: string): string | null {
  return /^[0-9a-f]{40}$/.test(head) ? (status.trim() ? `${head}-dirty` : head) : null;
}

/** wrangler.jsonc's top-level vars. The file's comments are whole lines starting with //. */
export function topLevelVars(jsonc: string): Record<string, unknown> | undefined {
  return (JSON.parse(jsonc.replace(/^\s*\/\/.*$/gm, "")) as { vars?: Record<string, unknown> }).vars;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problem = settingsProblem(topLevelVars(readFileSync("wrangler.jsonc", "utf8")));
  if (problem) {
    console.error(`Not deploying: ${problem}`);
    process.exit(1);
  }
  if (process.argv.includes("--check")) process.exit(0);
  const npm = (...a: string[]) => execFileSync("npm", a, { stdio: "inherit" });
  npm("run", "typecheck");
  npm("test");
  npm("run", "build");
  npm("run", "size");
  // Read last, right before the deploy, so the label can't describe a tree that changed while the checks ran.
  let commit: string | null = null;
  try {
    const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    commit = commitVar(git("rev-parse", "HEAD"), git("status", "--porcelain"));
  } catch {
    // Not a git checkout: the pages then show no version.
  }
  npm("exec", "--", "wrangler", ...deployArgs(commit));
}
