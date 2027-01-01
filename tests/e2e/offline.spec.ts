// The app with no connection (src/sw/, src/ui/offline.ts): after one visit signed in, it opens offline with the year
// this device holds and says how old it is; Disconnect leaves nothing to show offline; what needs the server says so;
// a new build's worker replaces the old cache; and nothing signed-in ever lands in Cache Storage.
// Desktop browsers stand in for the phone here: a service worker works the same way in a tab as in an installed app.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NEEDS_CONNECTION } from "../../src/ui/offline";
import { OFFLINE_HEADERS } from "../../src/sw/offline-page";
import { openToolbarMore, resetGoogle, signIn, TODAY, VIEWPORTS, waitForYear } from "./helpers";
import { switchableProxy } from "../support/proxy";

// Through a pass-through that can drop the connection (tests/support/proxy.ts), so "no connection" reaches the service
// worker too, in every engine.
const PORT = 8789;
const net = switchableProxy(PORT, 8787);
test.beforeAll(() => net.listen());
test.afterAll(() => net.close());
test.beforeEach(async () => {
  net.setUp(true);
  await resetGoogle();
});
test.use({ viewport: VIEWPORTS.laptop, baseURL: `http://localhost:${PORT}` });

/** No connection: the browser says it is offline, and nothing reaches the server, the service worker's requests included. */
async function goOffline(context: BrowserContext) {
  await context.setOffline(true);
  net.setUp(false);
}
/** The connection is back. The browser fires "online" when its network returns; Playwright's Firefox doesn't, so the test does. */
async function goOnline(context: BrowserContext, page: Page) {
  net.setUp(true);
  await context.setOffline(false);
  await page.evaluate(() => dispatchEvent(new Event("online")));
}

const DIST = "dist";
const connect = (page: Page) => page.getByRole("link", { name: "Connect Google Calendar" });

/** Every entry in Cache Storage: cache, path, and the headers that matter. */
async function cacheEntries(page: Page) {
  return page.evaluate(async () => {
    const out: { cache: string; path: string; setCookie: boolean; vary: string | null; csp: string | null }[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        const res = (await cache.match(req))!;
        const u = new URL(req.url);
        out.push({ cache: name, path: u.pathname + u.search, setCookie: res.headers.has("set-cookie"), vary: res.headers.get("vary"), csp: res.headers.get("content-security-policy") });
      }
    }
    return out;
  });
}

/** The worker controls the page and has kept the app page: the app can now open offline. */
async function offlineReady(page: Page) {
  await expect
    .poll(() => page.evaluate(async () => !!navigator.serviceWorker.controller && (await caches.keys()).length === 1 && !!(await caches.match("/"))), { timeout: 20_000 })
    .toBe(true);
}

async function storedCalendars(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((ok) => {
        const r = indexedDB.open("notjust-today", 1);
        r.onsuccess = () => {
          const q = r.result.transaction("calendars", "readonly").objectStore("calendars").count();
          q.onsuccess = () => ok(q.result);
        };
        r.onerror = () => ok(-1);
      }),
  );
}

for (const [name, viewport] of [["laptop", VIEWPORTS.laptop], ["phone", VIEWPORTS.phone]] as const) {
  test(`${name}: signed in once, the app opens with no connection, shows the year it holds and how old it is, and syncs when the connection is back`, async ({ page, context }) => {
    await page.setViewportSize(viewport);
    await signIn(page);
    const shown = await page.locator(".block, .ph-block").count();
    expect(shown).toBeGreaterThan(0);
    await offlineReady(page);

    await goOffline(context);
    await page.reload();
    await expect(page.locator(".offline-note")).toHaveText(/^No connection\. Showing your calendar as of today at \d{1,2}:\d{2} [AP]M\.$/);
    await expect(page.locator(".offline-note")).toBeVisible();
    await expect(page.locator(".block, .ph-block")).toHaveCount(shown);
    await expect(page.locator(".updated").first()).toHaveText("No connection");
    await expect(connect(page)).toHaveCount(0);

    await goOnline(context, page);
    await expect(page.locator(".offline-note")).toHaveCount(0);
    await expect(page.locator(".updated").first()).toHaveText("Updated just now");
  });
}

test("after Disconnect, the app opened offline shows no events, and Connect says it needs the internet", async ({ page, context }) => {
  await signIn(page);
  await offlineReady(page);
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("alertdialog", { name: "Disconnect" }).getByRole("button", { name: "Disconnect" }).click();
  await expect(connect(page)).toBeVisible();

  await goOffline(context);
  await page.reload();
  await expect(connect(page)).toBeVisible();
  await expect(page.getByRole("status")).toHaveText(NEEDS_CONNECTION.connect);
  await expect(page.locator(".row, .ph-month, .block, .ph-block")).toHaveCount(0);
  expect(await storedCalendars(page)).toBe(0);
  // Pressing Connect with no connection stays here, saying why.
  await connect(page).click();
  await expect(page).toHaveURL(`http://localhost:${PORT}/`);
  await expect(page.getByRole("status")).toHaveText(NEEDS_CONNECTION.connect);
});

/** Sets when each stored calendar was last brought up to date: `at` for the first `count` (all when left out), the rest untouched. */
async function setSyncedAt(page: Page, at: number, count?: number) {
  await page.evaluate(
    ([at, count]) =>
      new Promise<void>((ok, fail) => {
        const r = indexedDB.open("notjust-today", 1);
        r.onsuccess = () => {
          const store = r.result.transaction("calendars", "readwrite").objectStore("calendars");
          const all = store.getAll();
          all.onsuccess = () => {
            for (const c of all.result.slice(0, count ?? all.result.length)) store.put({ ...c, syncedAt: at });
            store.transaction.oncomplete = () => ok();
          };
        };
        r.onerror = () => fail(r.error);
      }),
    [at, count] as const,
  );
}

test("a year last brought up to date long ago is still shown offline, with its date", async ({ page, context }) => {
  await signIn(page);
  await offlineReady(page);
  const shown = await page.locator(".block").count();
  const old = new Date(TODAY.getTime() - 800 * 86_400_000);
  await setSyncedAt(page, old.getTime());
  await goOffline(context);
  await page.reload();
  await expect(page.locator(".offline-note")).toContainText(`as of ${old.toLocaleDateString("en-US", { month: "short" })} ${old.getDate()}, ${old.getFullYear()}.`);
  await expect(page.locator(".block")).toHaveCount(shown);
  expect(await storedCalendars(page)).toBeGreaterThan(0);
});

test("with no connection, Pro and Disconnect say they need one, and change nothing", async ({ page, context }) => {
  await signIn(page);
  const shown = await page.locator(".block").count();
  await goOffline(context);
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Vote on Pro" }).click();
  await expect(page.locator(".toast")).toHaveText(NEEDS_CONNECTION.pro);
  await expect(page.getByRole("dialog", { name: "What should Pro do first?" })).toHaveCount(0);
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("alertdialog", { name: "Disconnect" }).getByRole("button", { name: "Disconnect" }).click();
  await expect(page.locator(".toast")).toHaveText(NEEDS_CONNECTION.disconnect);
  await expect(page.locator(".block")).toHaveCount(shown);
  expect(await storedCalendars(page)).toBeGreaterThan(0);
  await goOnline(context, page);
  expect(await (await page.request.get("/api/session")).json()).toMatchObject({ connected: true });
});

test("a page that needs the server, opened with no connection, says so, with the server's security headers", async ({ page, context }) => {
  await signIn(page);
  await offlineReady(page);
  await goOffline(context);
  const res = await page.goto("/privacy");
  expect(res?.status()).toBe(503);
  await expect(page.getByRole("heading", { name: "No connection" })).toBeVisible();
  await expect(page.getByText("This page needs the internet. Try again when you're back online.")).toBeVisible();
  const headers = res!.headers();
  for (const [k, v] of Object.entries(OFFLINE_HEADERS)) expect(headers[k], k).toBe(v);
});

test("Cache Storage holds only the build's public files: never an API answer, a sign-in step, a server page or a cookie", async ({ page }) => {
  await signIn(page);
  await offlineReady(page);
  // Use everything a signed-in browser reaches: the year, a refresh, the Pro question, the privacy notice, the app again.
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Vote on Pro" }).click();
  await page.getByRole("button", { name: /More than one Google account/ }).click();
  await expect(page.getByText("Thanks, that's saved. You can change it.")).toBeVisible();
  await page.goto("/privacy");
  await page.goto("/");
  await waitForYear(page);
  await page.evaluate(() => fetch("/api/session").then((r) => r.json()));

  const entries = await cacheEntries(page);
  const names = [...new Set(entries.map((e) => e.cache))];
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^njt-[0-9a-f]{16}$/);
  const built = ["/", ...readdirSync(join(DIST, "assets")).map((f) => `/assets/${f}`), "/icon.svg", "/cedarwood.svg", "/plain.css"].sort();
  expect(entries.map((e) => e.path).sort()).toEqual(built);
  for (const e of entries) {
    expect(e.setCookie, e.path).toBe(false);
    expect(e.vary, e.path).toBeNull();
  }
  // The kept app page is the built one, byte for byte, with the security headers it was served with.
  const shell = await page.evaluate(async () => {
    const r = (await caches.match("/"))!;
    return { body: await r.text(), csp: r.headers.get("content-security-policy") };
  });
  expect(shell.body).toBe(readFileSync(join(DIST, "index.html"), "utf8"));
  expect(shell.csp).toBe(OFFLINE_HEADERS["content-security-policy"]);
});

test("signed out, the home page the server writes for / is never kept as the app page", async ({ page }) => {
  await signIn(page);
  await offlineReady(page);
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("alertdialog", { name: "Disconnect" }).getByRole("button", { name: "Disconnect" }).click();
  await expect(connect(page)).toBeVisible();
  // As if the kept page were gone: the next opening online, signed out, gets the home page, which must not take its place.
  await page.evaluate(async () => {
    for (const name of await caches.keys()) await (await caches.open(name)).delete("/");
  });
  await page.goto("/");
  await expect(page.locator("#app")).toHaveCount(0);
  await page.waitForTimeout(1000);
  expect(await page.evaluate(async () => !!(await caches.match("/")))).toBe(false);
});

test("a new build's worker replaces the old cache, and the app still opens offline after", async ({ page, context }) => {
  await signIn(page);
  await offlineReady(page);
  const [before] = await page.evaluate(() => caches.keys());
  const file = join(DIST, "sw.js");
  const original = readFileSync(file, "utf8");
  const version = before.replace(/^njt-/, "");
  expect(original.split(version)).toHaveLength(2);
  const next = [...version].reverse().join("");
  const served = () => page.evaluate(() => fetch("/sw.js", { cache: "no-store" }).then((r) => r.text()));
  try {
    // A deploy, as the browser sees one: /sw.js changes.
    writeFileSync(file, original.replace(version, next));
    await expect.poll(served, { timeout: 20_000 }).toContain(next);
    // The browser checks /sw.js on each opening and at least once a day; the test asks it to check now.
    const check = () =>
      page.evaluate(async () => {
        const r = (await navigator.serviceWorker.getRegistration())!;
        const err = await r.update().then(() => "", (e: unknown) => String(e));
        return { caches: await caches.keys(), err, states: [r.installing, r.waiting, r.active].map((w) => w && `${w.state}`) };
      });
    await expect.poll(async () => (await check()).caches, { timeout: 20_000 }).toEqual([`njt-${next}`]).catch(async (e) => {
      throw new Error(`${e}\n${JSON.stringify(await check())}`);
    });
    await offlineReady(page);
    await goOffline(context);
    await page.reload();
    await expect(page.locator(".offline-note")).toBeVisible();
    await expect(page.locator(".block").first()).toBeVisible();
  } finally {
    net.setUp(true);
    await context.setOffline(false);
    writeFileSync(file, original);
    await expect.poll(served, { timeout: 20_000 }).toBe(original);
  }
});
