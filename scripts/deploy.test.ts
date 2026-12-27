// `npm run deploy` (scripts/deploy.ts): it deploys only the top-level settings, and refuses the placeholders.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { commitVar, deployArgs, settingsProblem, topLevelVars } from "./deploy.ts";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
const jsonc = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");

describe("npm run deploy", () => {
  it("never names an environment", () => {
    expect(deployArgs("abc123def456")).toEqual(["deploy", "--var", "COMMIT:abc123def456"]);
    expect(deployArgs(null)).toEqual(["deploy"]);
  });
  it("passes the full commit hash, with -dirty after it when the working tree has changes", () => {
    const head = "0123456789abcdef0123456789abcdef01234567";
    expect(commitVar(head, "")).toBe(head);
    expect(commitVar(head, "\n")).toBe(head);
    expect(commitVar(head, " M src/server/index.ts\n?? notes.txt\n")).toBe(`${head}-dirty`);
    expect(commitVar("abc1234", "")).toBeNull();
    expect(commitVar("", "")).toBeNull();
  });
  it("refuses the placeholder operator and contact, and passes real ones", () => {
    expect(settingsProblem(topLevelVars(jsonc))).toMatch(/PRIVACY_OPERATOR/);
    expect(settingsProblem({ PRIVACY_OPERATOR: "Sam's Apps", PRIVACY_CONTACT: "you@example.com" })).toMatch(/PRIVACY_CONTACT/);
    expect(settingsProblem({ PRIVACY_OPERATOR: "", PRIVACY_CONTACT: "sam@example.test" })).toMatch(/PRIVACY_OPERATOR/);
    expect(settingsProblem(undefined)).not.toBeNull();
    expect(settingsProblem({ PRIVACY_OPERATOR: "Sam's Apps", PRIVACY_CONTACT: "sam@example.test" })).toBeNull();
  });
  it("is a different Worker from the hosted copy's, so the two can never replace each other", () => {
    const cfg = JSON.parse(jsonc.replace(/^\s*\/\/.*$/gm, "")) as { name: string; env?: { demo?: { name?: string } } };
    expect(cfg.name).toBe("notjust-today-selfrun");
    expect(cfg.env?.demo?.name).toBe("notjust-today");
    expect(cfg.name).not.toBe(cfg.env?.demo?.name);
  });
  it("is the neutral script; only deploy:hosted reaches the hosted copy", () => {
    expect(pkg.scripts.deploy).toBe("node scripts/deploy.ts");
    expect(pkg.scripts["deploy:hosted"]).toBe("node scripts/deploy-hosted.ts");
    const others = Object.entries(pkg.scripts).filter(([name]) => name !== "deploy:hosted");
    expect(others.filter(([, cmd]) => /deploy-hosted|--env demo/.test(cmd))).toEqual([]);
  });
});
