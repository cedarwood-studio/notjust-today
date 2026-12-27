// The sandbox deploy script (scripts/deploy-sandbox.ts): it refuses a dirty tree, can only name the sandbox environment,
// and refuses a block that would reach the hosted copy's Worker, store or counters.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { composeConfig, deployArgs, guard, sandboxProblem } from "./deploy-sandbox.ts";

const main = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));
const gitignore = readFileSync(new URL("../.gitignore", import.meta.url), "utf8").split("\n");

const block = {
  name: "my-rehearsal",
  vars: { ALLOW_INDEXING: "no" },
  kv_namespaces: [{ binding: "SESSIONS", id: "ns-rehearsal" }],
  ratelimits: [{ name: "AUTH_LIMITER", namespace_id: "9001" }, { name: "API_LIMITER", namespace_id: "9002" }],
};

describe("the sandbox deploy script", () => {
  it("passes a clean tree and refuses a dirty one", () => {
    expect(guard({ status: "" })).toBeNull();
    expect(guard({ status: " M src/server/index.ts" })).toMatch(/uncommitted/);
  });
  it("always deploys the generated file's sandbox environment, with the commit as a var", () => {
    expect(deployArgs("abc123def456")).toEqual(["deploy", "-c", "wrangler.sandbox.generated.json", "--env", "sandbox", "--var", "COMMIT:abc123def456"]);
  });
  it("keeps its settings out of the repository", () => {
    expect(gitignore).toContain("wrangler.sandbox.jsonc");
    expect(gitignore).toContain("wrangler.sandbox.generated.json");
    expect(main.env?.sandbox).toBeUndefined();
  });
  it("accepts a block of its own and composes it with the top level only", () => {
    expect(sandboxProblem(main, block)).toBeNull();
    const cfg = composeConfig(main, block);
    expect(Object.keys(cfg.env!)).toEqual(["sandbox"]);
    expect(cfg.main).toBe(main.main);
    expect(cfg.assets).toEqual(main.assets);
  });
  it.each([
    ["no block", undefined, /needs a "sandbox" block/],
    ["the hosted Worker's name", { ...block, name: "notjust-today" }, /live Worker/],
    ["the self-run Worker's name", { ...block, name: main.name }, /live Worker/],
    ["a route", { ...block, routes: [{ pattern: "example.test" }] }, /routes/],
    ["no store id", { ...block, kv_namespaces: [{ binding: "SESSIONS" }] }, /kv_namespaces/],
    ["the live rate-limit counters", { ...block, ratelimits: [{ namespace_id: "1001" }] }, /counters/],
    ["indexing on", { ...block, vars: { ALLOW_INDEXING: "yes" } }, /search engines/],
  ])("refuses %s", (_what, b, why) => {
    expect(sandboxProblem(main, b as never)).toMatch(why);
  });
  // A copy that deleted the demo block, as wrangler.jsonc suggests, has no hosted store to collide with.
  it.skipIf(!main.env?.demo)("refuses the hosted copy's store", () => {
    expect(sandboxProblem(main, { ...block, kv_namespaces: main.env.demo.kv_namespaces })).toMatch(/hosted copy's store/);
  });
});
