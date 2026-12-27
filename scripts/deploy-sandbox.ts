// `npm run deploy:sandbox`: deploys a rehearsal copy for test payments (docs/handover.md, "A rehearsal copy").
// Its settings are not in the repository: put the environment block in `wrangler.sandbox.jsonc` (git-ignored), as
//   { "sandbox": { "name": "...", "vars": { ... }, "kv_namespaces": [...], "ratelimits": [...] } }
// The script joins it to wrangler.jsonc's top-level settings (main, assets, compatibility, observability) in
// `wrangler.sandbox.generated.json` (also git-ignored) and runs `wrangler deploy -c <that file> --env sandbox --var COMMIT:<short hash>`.
// It refuses a dirty tree, a missing file, and a block that shares a name, route, store or rate-limit counter with the hosted
// copy. Any branch may be deployed (a rehearsal runs what is under review), but only a committed one, so /healthz names a
// commit that exists. `--check` stops after the checks.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SANDBOX_ENV = "sandbox";
export const SANDBOX_FILE = "wrangler.sandbox.jsonc";
export const GENERATED_FILE = "wrangler.sandbox.generated.json";

type EnvBlock = { name?: string; routes?: unknown; kv_namespaces?: { id?: string }[]; ratelimits?: { namespace_id?: string }[]; vars?: Record<string, string> };
type Config = Record<string, unknown> & { name?: string; env?: Record<string, EnvBlock> };

const parseJsonc = (text: string): unknown => JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));

export function guard({ status }: { status: string }): string | null {
  return status ? "the working tree has uncommitted changes (git status)." : null;
}

/** Why this block can't be deployed beside the main config, or null. */
export function sandboxProblem(main: Config, block: EnvBlock | undefined): string | null {
  if (!block || typeof block.name !== "string" || !block.name) return `${SANDBOX_FILE} needs a "${SANDBOX_ENV}" block with its own "name".`;
  const hosted = main.env?.demo;
  const liveNames = [main.name, hosted?.name].filter((n): n is string => typeof n === "string");
  if (liveNames.includes(block.name)) return `the ${SANDBOX_ENV} block's name is the live Worker's.`;
  if (block.routes !== undefined) return `the ${SANDBOX_ENV} block has routes; a rehearsal copy stays on its own workers.dev address.`;
  const kv = block.kv_namespaces?.[0]?.id;
  if (!kv) return `the ${SANDBOX_ENV} block needs its own kv_namespaces id.`;
  if (hosted?.kv_namespaces?.some((n) => n.id === kv)) return `the ${SANDBOX_ENV} block uses the hosted copy's store.`;
  const counters = (block.ratelimits ?? []).map((r) => r.namespace_id);
  const live = [...((main.ratelimits as { namespace_id?: string }[] | undefined) ?? []), ...(hosted?.ratelimits ?? [])].map((r) => r.namespace_id);
  if (!counters.length || counters.some((id) => live.includes(id))) return `the ${SANDBOX_ENV} block needs rate-limit counters of its own.`;
  if (block.vars?.ALLOW_INDEXING === "yes") return `the ${SANDBOX_ENV} block must stay closed to search engines.`;
  return null;
}

/** The deployable config: the main file's top level, with no environment but the sandbox one. */
export function composeConfig(main: Config, block: EnvBlock): Config {
  const { env: _env, $schema: _schema, ...top } = main;
  return { ...top, env: { [SANDBOX_ENV]: block } };
}

/** The arguments after `wrangler`: always the generated file and the sandbox environment, never another. */
export function deployArgs(commit: string): string[] {
  return ["deploy", "-c", GENERATED_FILE, "--env", SANDBOX_ENV, "--var", `COMMIT:${commit}`];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8" }).trim();
  const npm = (...a: string[]) => execFileSync("npm", a, { stdio: "inherit" });
  const refuse = (why: string): never => {
    console.error(`Not deploying: ${why}`);
    process.exit(1);
  };
  const dirty = guard({ status: git("status", "--porcelain") });
  if (dirty) refuse(dirty);
  if (!existsSync(SANDBOX_FILE)) refuse(`there is no ${SANDBOX_FILE} (see the comment at the top of scripts/deploy-sandbox.ts).`);
  const main = parseJsonc(readFileSync("wrangler.jsonc", "utf8")) as Config;
  const block = (parseJsonc(readFileSync(SANDBOX_FILE, "utf8")) as Record<string, EnvBlock>)[SANDBOX_ENV];
  const problem = sandboxProblem(main, block);
  if (problem) refuse(problem);
  const commit = git("rev-parse", "--short=12", "HEAD");
  console.log(`Deploying the sandbox copy at ${commit}: ${git("log", "-1", "--format=%s")}`);
  if (process.argv.includes("--check")) process.exit(0);
  writeFileSync(GENERATED_FILE, JSON.stringify(composeConfig(main, block!), null, 2) + "\n");
  npm("run", "build");
  npm("exec", "--", "wrangler", ...deployArgs(commit));
}
