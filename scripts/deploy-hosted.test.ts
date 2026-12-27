// The hosted copy's deploy guard (scripts/deploy-hosted.ts): what it refuses.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { guard, publicRepository, steps, workflowProblem } from "./deploy-hosted.ts";

const ok = { status: "", branch: "master", head: "abc", remote: "abc" };

describe("the deploy guard", () => {
  it("passes a clean master that equals origin/master", () => expect(guard(ok)).toBeNull());
  it("refuses a dirty working tree", () => expect(guard({ ...ok, status: " M src/server/index.ts" })).toMatch(/uncommitted/));
  it("refuses any other branch", () => expect(guard({ ...ok, branch: "server-hardening" })).toMatch(/not master/));
  it("refuses a HEAD that is not origin/master, ahead or behind", () => {
    expect(guard({ ...ok, head: "def" })).toMatch(/origin\/master/);
  });
});

describe("--prebuilt", () => {
  it("runs the checks and the build by default", () => expect(steps(false)).toEqual([["run", "typecheck"], ["test"], ["run", "build"], ["run", "size"]]));
  it("runs none of them, so the signed dist/ is what is deployed", () => expect(steps(true)).toEqual([]));
});

describe("only the public repository's Deploy workflow", () => {
  const repo = "example-org/example-app";
  const ci = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: repo, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/deploy.yml@refs/heads/master` };
  it("passes that workflow on master", () => expect(workflowProblem(ci, repo)).toBeNull());
  it("refuses a run outside GitHub Actions, such as a local checkout", () => expect(workflowProblem({}, repo)).toMatch(/only by the Deploy workflow/));
  it("refuses another repository, such as a private copy or a fork", () => {
    expect(workflowProblem({ ...ci, GITHUB_REPOSITORY: "example-org/example-app-private" }, repo)).toMatch(/not example-org\/example-app/);
  });
  it("refuses another workflow or branch", () => {
    expect(workflowProblem({ ...ci, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/ci.yml@refs/heads/master` }, repo)).toMatch(/not the Deploy workflow/);
    expect(workflowProblem({ ...ci, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/deploy.yml@refs/heads/other` }, repo)).toMatch(/not the Deploy workflow/);
    expect(workflowProblem({ ...ci, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/deploy.yml@refs/heads/master-x` }, repo)).toMatch(/not the Deploy workflow/);
  });
  it("refuses when the demo block names no public repository", () => expect(workflowProblem(ci, null)).toMatch(/SOURCE_URL/));
  it("reads owner/name from a GitHub SOURCE_URL and nothing else", () => {
    expect(publicRepository("https://github.com/example-org/example-app")).toBe(repo);
    expect(publicRepository("https://github.com/example-org/example-app.git/")).toBe(repo);
    expect(publicRepository("https://code.example.test/example-org/example-app")).toBeNull();
    expect(publicRepository("http://github.com/example-org/example-app")).toBeNull();
    expect(publicRepository(undefined)).toBeNull();
  });
  it("the hosted copy's SOURCE_URL names a GitHub repository", () => {
    const cfg = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "")) as { env?: { demo?: { vars?: Record<string, unknown> } } };
    if (cfg.env?.demo) expect(publicRepository(cfg.env.demo.vars?.SOURCE_URL)).toMatch(/^[\w.-]+\/[\w.-]+$/);
  });
});
