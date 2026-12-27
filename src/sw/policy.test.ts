import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { cacheName, decide, keepable, sha256, stale, unlabelled, type Build } from "./policy";
import { OFFLINE_HEADERS, OFFLINE_MESSAGE, OFFLINE_TITLE, offlineHtml, offlinePage } from "./offline-page";
import { page, SECURITY_HEADERS, withSecurityHeaders } from "../server/http";

const ORIGIN = "https://notjust.example";
const build: Build = { version: "0123456789abcdef", shell: "f".repeat(64), files: ["/assets/index-AbCd1234.css", "/assets/index-EfGh5678.js", "/icon.svg", "/plain.css"] };
const get = (path: string, mode = "no-cors", origin = ORIGIN) => ({ url: `${origin}${path}`, method: "GET", mode });

describe("service worker: which requests it answers", () => {
  it("opening the app is network first with the kept page as the fallback, for any query", () => {
    expect(decide(get("/", "navigate"), ORIGIN, build)).toBe("shell");
    expect(decide(get("/?fresh", "navigate"), ORIGIN, build)).toBe("shell");
  });

  it("serves the build's own files from the cache, and only those", () => {
    for (const f of build.files) expect(decide(get(f), ORIGIN, build)).toBe("file");
    expect(decide(get("/assets/index-Old00000.js"), ORIGIN, build)).toBe("pass");
    expect(decide(get("/assets/index-EfGh5678.js?x=1"), ORIGIN, build)).toBe("pass");
    expect(decide(get("/landing.css"), ORIGIN, build)).toBe("pass");
    expect(decide(get("/manifest.webmanifest"), ORIGIN, build)).toBe("pass");
  });

  it("never answers for the API, sign-in, Pro, the webhook, the version or itself, navigation or not", () => {
    const never = [
      "/api/session", "/api/calendars", "/api/events?calendar=a", "/api/changes", "/api/pro-vote", "/api/pro-start", "/api/key-check",
      "/auth/start", "/auth/callback?code=x&state=y", "/auth/disconnect",
      "/pro/thanks", "/pro/thanks?session_id=cs_test_1",
      "/stripe/webhook", "/version", "/healthz", "/sw.js",
    ];
    for (const p of never) {
      expect(decide(get(p), ORIGIN, build), p).toBe("pass");
      expect(decide(get(p, "navigate"), ORIGIN, build), p).toBe("pass");
    }
  });

  it("other pages go to the network only (never kept), with a short page when there is none", () => {
    for (const p of ["/privacy", "/terms", "/privacy/", "/nowhere"]) expect(decide(get(p, "navigate"), ORIGIN, build)).toBe("page");
  });

  it("leaves writes and other origins alone", () => {
    expect(decide({ ...get("/", "navigate"), method: "POST" }, ORIGIN, build)).toBe("pass");
    expect(decide({ ...get("/auth/disconnect"), method: "POST" }, ORIGIN, build)).toBe("pass");
    expect(decide({ ...get("/assets/index-EfGh5678.js"), method: "HEAD" }, ORIGIN, build)).toBe("pass");
    expect(decide(get("/assets/index-EfGh5678.js", "cors", "https://elsewhere.example"), ORIGIN, build)).toBe("pass");
    expect(decide(get("/", "navigate", "http://notjust.example"), ORIGIN, build)).toBe("pass");
  });
});

describe("service worker: what may be kept", () => {
  const res = (over: Partial<{ status: number; type: string; redirected: boolean; headers: string[] }> = {}) => {
    const names = new Set(over.headers ?? ["content-type"]);
    return { status: 200, type: "basic", redirected: false, ...over, headers: { has: (n: string) => names.has(n) } };
  };
  it("a plain same-origin 200", () => expect(keepable(res())).toBe(true));
  it("never one that sets a cookie", () => expect(keepable(res({ headers: ["content-type", "set-cookie"] }))).toBe(false));
  it("never an error, a redirect, or another origin's answer", () => {
    for (const status of [204, 206, 301, 302, 304, 401, 404, 500, 503]) expect(keepable(res({ status }))).toBe(false);
    expect(keepable(res({ redirected: true }))).toBe(false);
    for (const type of ["opaque", "opaqueredirect", "cors", "error"]) expect(keepable(res({ type }))).toBe(false);
  });
});

describe("service worker: versions", () => {
  it("a new build's worker deletes every other cache, its own kept", () => {
    const mine = cacheName(build);
    expect(mine).toBe("njt-0123456789abcdef");
    expect(stale(["njt-aaaaaaaaaaaaaaaa", mine, "something-else"], build)).toEqual(["njt-aaaaaaaaaaaaaaaa", "something-else"]);
    expect(stale([mine], build)).toEqual([]);
  });
  it("hashes the app page as the build does", async () => {
    const body = new TextEncoder().encode("<!doctype html><title>x</title>");
    expect(await sha256(body)).toBe(createHash("sha256").update(body).digest("hex"));
  });
});

describe("service worker: a rehearsal copy's labelled title", () => {
  const enc = (t: string) => new TextEncoder().encode(t);
  const built = "<!doctype html><title>Not Just Today</title><div id=app></div>";
  it("the labelled page hashes as the built page, so the worker keeps it", async () => {
    const served = enc(built.replace("<title>Not Just Today</title>", "<title>Not Just Today (test)</title>"));
    expect(await sha256(unlabelled(served))).toBe(await sha256(enc(built)));
  });
  it("any other difference still fails the hash, and a page with no label is left exactly as it is", async () => {
    const edited = enc(built.replace("<div", "<script>x</script><div").replace("<title>Not Just Today</title>", "<title>Not Just Today (test)</title>"));
    expect(await sha256(unlabelled(edited))).not.toBe(await sha256(enc(built)));
    const plain = enc(built);
    expect(unlabelled(plain)).toBe(plain);
    const other = enc(built.replace("Not Just Today", "Not Just Today (<b>)"));
    expect(unlabelled(other)).toBe(other);
  });
});

describe("service worker: the page for no connection", () => {
  it("is the server's plain page, with the server's security headers, word for word", async () => {
    expect(OFFLINE_HEADERS).toEqual(SECURITY_HEADERS);
    const server = withSecurityHeaders(page(503, OFFLINE_TITLE, OFFLINE_MESSAGE));
    expect(offlineHtml()).toBe(await server.text());
    const mine = offlinePage();
    expect(mine.status).toBe(503);
    expect([...mine.headers].sort()).toEqual([...server.headers].sort());
  });
});
