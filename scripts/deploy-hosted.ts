// `npm run deploy:hosted`: the guarded deploy of the hosted copy at notjust.today (the demo environment in wrangler.jsonc).
// Refuses unless the working tree is clean, the branch is master, and HEAD is the commit origin/master points at (after a
// fetch), so what goes live is always what was reviewed and merged. Then typecheck, unit tests, build and the bundle-size
// budget, and only then `wrangler deploy` with the full commit hash as the COMMIT var (the version label on the home page,
// privacy and terms), after checking again that the tree is still clean. Prints the commit it deploys. `--check` stops after the guard (used by the tests).
// It runs only inside the public repository's Deploy workflow (.github/workflows/deploy.yml), so every commit the hosted copy
// shows exists in the public history and every deploy is signed and reviewed there. The public repository is the one the
// demo block's SOURCE_URL names. A bad deploy is undone with `wrangler rollback` (docs/handover.md, "Rolling back").
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { commitVar } from "./deploy.ts";

const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8" }).trim();
const npm = (...a: string[]) => execFileSync("npm", a, { stdio: "inherit" });
const refuse = (why: string): never => {
  console.error(`Not deploying: ${why}`);
  process.exit(1);
};

/** The commands `--prebuilt` leaves out: the checks and the build, whose output the workflow already signed. */
export function steps(prebuilt: boolean): string[][] {
  return prebuilt ? [] : [["run", "typecheck"], ["test"], ["run", "build"], ["run", "size"]];
}

/** "owner/name" from the hosted copy's SOURCE_URL (a GitHub address), or null. */
export function publicRepository(sourceUrl: unknown): string | null {
  if (typeof sourceUrl !== "string") return null;
  try {
    const u = new URL(sourceUrl);
    const m = u.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    return u.protocol === "https:" && u.hostname === "github.com" && m ? `${m[1]}/${m[2]}` : null;
  } catch {
    return null;
  }
}

/** Why this run is not the public repository's Deploy workflow, or null. `env` is the process environment GitHub Actions sets. */
export function workflowProblem(env: Record<string, string | undefined>, repository: string | null): string | null {
  const how = "the hosted copy is deployed only by the Deploy workflow of the public repository (.github/workflows/deploy.yml), never from a checkout. To undo a bad deploy, see docs/handover.md, \"Rolling back\".";
  if (!repository) return "the demo block in wrangler.jsonc has no SOURCE_URL naming the public repository on GitHub.";
  if (env.GITHUB_ACTIONS !== "true") return how;
  if (env.GITHUB_REPOSITORY !== repository) return `this run is in ${env.GITHUB_REPOSITORY ?? "no repository"}, not ${repository}: ${how}`;
  if (env.GITHUB_WORKFLOW_REF !== `${repository}/.github/workflows/deploy.yml@refs/heads/master`) return `this run is not the Deploy workflow on master: ${how}`;
  return null;
}

export function guard({ status, branch, head, remote }: { status: string; branch: string; head: string; remote: string }): string | null {
  if (status) return "the working tree has uncommitted changes (git status).";
  if (branch !== "master") return `the branch is "${branch}", not master.`;
  if (head !== remote) return "HEAD is not the same commit as origin/master. Pull (or push and merge) first.";
  return null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const demo = (JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "")) as { env?: { demo?: { vars?: Record<string, unknown> } } }).env?.demo;
  const where = workflowProblem(process.env, publicRepository(demo?.vars?.SOURCE_URL));
  if (where) refuse(where);
  git("fetch", "origin", "master");
  const problem = guard({ status: git("status", "--porcelain"), branch: git("rev-parse", "--abbrev-ref", "HEAD"), head: git("rev-parse", "HEAD"), remote: git("rev-parse", "origin/master") });
  if (problem) refuse(problem);
  console.log(`Deploying ${git("rev-parse", "--short=12", "HEAD")}: ${git("log", "-1", "--format=%s")}`);
  if (process.argv.includes("--check")) process.exit(0);
  const prebuilt = process.argv.includes("--prebuilt");
  if (prebuilt && !existsSync("dist/index.html")) refuse("--prebuilt needs the built dist/ (run the build first).");
  for (const step of steps(prebuilt)) npm(...step);
  // Read last, right before the deploy: the checks above must not have changed the tree or moved HEAD.
  const status = git("status", "--porcelain");
  const head = git("rev-parse", "HEAD");
  const commit = commitVar(head, status);
  if (!commit || commit.endsWith("-dirty") || head !== git("rev-parse", "origin/master")) refuse("the working tree or HEAD changed while the checks ran.");
  npm("exec", "--", "wrangler", "deploy", "--env", "demo", "--var", `COMMIT:${commit}`);
}
