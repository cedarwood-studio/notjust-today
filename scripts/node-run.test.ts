// The admin scripts are run by plain `node` (Node's type stripping, no transpiler), unlike vitest, which transpiles.
// Syntax that needs a transpiler (a constructor parameter property, an enum, a namespace) passes every other test and then
// crashes the script at load. Run the real scripts and check they get past module loading. tsconfig's
// erasableSyntaxOnly rejects the same syntax at type check; this covers a script's import graph end to end.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const cases: Array<[string, string[]]> = [
  // No arguments: prints its usage and exits 2, with no network or credential.
  ["scripts/pro-records.ts", []],
  // A non-https origin is refused before any request.
  ["scripts/verify.ts", ["http://example.test"]],
];

describe("scripts run under plain node", () => {
  for (const [script, args] of cases) {
    it(`${script} loads without a syntax error`, () => {
      const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 20_000 });
      expect(r.stderr).not.toMatch(/SyntaxError|ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|ERR_MODULE_NOT_FOUND/);
      expect(r.signal).toBeNull();
      expect(r.status).not.toBeNull();
    });
  }
});
