// The comparison behind `npm run verify` (scripts/verify.ts), against a stand-in server on this machine. Nothing here reaches a real site.
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtFiles, compareFiles, failures, reportedCommit, sha256, summary } from "./verify.ts";

const FULL = "0123456789abcdef0123456789abcdef01234567";
const dir = mkdtempSync(join(tmpdir(), "verify-"));
mkdirSync(join(dir, "assets"));
writeFileSync(join(dir, "assets/app.js"), "console.log(1)");
writeFileSync(join(dir, "plain.css"), "body{}");
writeFileSync(join(dir, "index.html"), "<html>");

let served: Record<string, string> = {};
let server: Server;
let origin = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const body = served[req.url ?? ""];
    if (req.url === "/index.html") {
      res.writeHead(307, { location: "/" }).end();
    } else if (body === undefined) res.writeHead(404).end();
    else res.writeHead(200).end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());

describe("the built file list", () => {
  it("lists every file with a site path and its SHA-256, sorted", () => {
    const files = builtFiles(dir);
    expect(files.map((f) => f.path)).toEqual(["/assets/app.js", "/index.html", "/plain.css"]);
    expect(files[0].hash).toBe(sha256(Buffer.from("console.log(1)")));
  });
});

describe("the comparison", () => {
  it("verifies when every served file matches, and leaves index.html out as served to signed-in browsers only", async () => {
    served = { "/assets/app.js": "console.log(1)", "/plain.css": "body{}" };
    const rows = await compareFiles(origin, builtFiles(dir), 0);
    expect(rows.map((r) => r.result)).toEqual(["match", "not compared", "match"]);
    expect(failures(rows)).toEqual([]);
    expect(summary(rows, FULL)).toBe("Verified: 2 files served match the build of commit 0123456789ab.");
  });

  it("names a file whose bytes differ, and a file the copy does not serve", async () => {
    served = { "/assets/app.js": "console.log(2)" };
    const rows = await compareFiles(origin, builtFiles(dir), 0);
    expect(failures(rows).map((r) => [r.path, r.result])).toEqual([["/assets/app.js", "mismatch"], ["/plain.css", "missing"]]);
    expect(summary(rows, FULL)).toMatch(/^NOT verified: 2 of 3 files differ.*\/assets\/app\.js, \/plain\.css$/);
  });

  it("reports an unreachable copy as missing files, not a crash", async () => {
    const rows = await compareFiles("http://127.0.0.1:9", builtFiles(dir), 0);
    expect(rows.every((r) => r.result === "missing" || r.result === "not compared")).toBe(true);
  });
});

describe("the reported commit", () => {
  const none = () => null;
  it("takes the full hash from /version", () => expect(reportedCommit(`${FULL}\n`, null, none)).toEqual({ commit: FULL, dirty: false }));
  it("flags a build from an unclean tree", () => expect(reportedCommit(`${FULL}-dirty\n`, null, none).dirty).toBe(true));
  it("resolves the short hash /healthz shows when there is no /version", () => {
    expect(reportedCommit(null, "Not Just Today ok 0123456789ab\n", (s) => (FULL.startsWith(s) ? FULL : null)).commit).toBe(FULL);
  });
  it("says so when the copy reports nothing, or a commit this checkout lacks", () => {
    expect(reportedCommit(null, "Not Just Today ok\n", none).problem).toMatch(/does not report/);
    expect(reportedCommit(null, "Not Just Today ok 0123456789ab\n", none).problem).toMatch(/git fetch/);
  });
});
