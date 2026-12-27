// The service worker, served as /sw.js: lets the app installed on a phone open with no network and show the year
// this device last synced. The rules are in policy.ts; this file only carries them out. Built by vite.config.ts,
// which fills in BUILD (the cache's name and the files to keep) from the files the same build wrote.
import { cacheName, decide, keepable, sha256, SHELL_KEY, stale, unlabelled, type Build } from "./policy";
import { offlinePage } from "./offline-page";

declare const __NJT_BUILD__: Build;
const BUILD: Build = __NJT_BUILD__;

// The parts of the worker's global scope used here (the project's types are the page's, not a worker's).
interface ExtendableEvent extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface FetchEvent extends ExtendableEvent {
  request: Request;
  respondWith(r: Promise<Response>): void;
}
const sw = self as unknown as {
  addEventListener(type: "install" | "activate", fn: (e: ExtendableEvent) => void): void;
  addEventListener(type: "fetch", fn: (e: FetchEvent) => void): void;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  location: Location;
};
const ORIGIN = sw.location.origin;

/** Keeps the app page if, and only if, this answer is exactly the page this build made. Never throws. */
async function keepShell(cache: Cache, res: Response): Promise<void> {
  try {
    if (!keepable(res)) return;
    const body = await res.arrayBuffer();
    if ((await sha256(unlabelled(new Uint8Array(body)))) !== BUILD.shell) return;
    // Its own headers (the security headers among them), less the ones that tie it to one request.
    const headers = new Headers(res.headers);
    headers.delete("vary");
    headers.delete("set-cookie");
    await cache.put(SHELL_KEY, new Response(body, { status: 200, headers }));
  } catch {
    /* not kept; the next opening tries again */
  }
}

sw.addEventListener("install", (e) => {
  e.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName(BUILD));
      for (const path of BUILD.files) {
        const res = await fetch(path, { cache: "no-cache", credentials: "omit" });
        if (!keepable(res)) throw new Error(`not kept: ${path}`);
        await cache.put(path, res);
      }
      // The app page is served only to a signed-in browser. Signed out, the home page comes back instead, which is not
      // kept; the page is then kept the next time the app opens online.
      await keepShell(cache, await fetch(SHELL_KEY, { cache: "no-cache", credentials: "same-origin" }).catch(() => Response.error()));
      await sw.skipWaiting();
    })(),
  );
});

sw.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      for (const name of stale(await caches.keys(), BUILD)) await caches.delete(name);
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener("fetch", (e) => {
  const req = e.request;
  const decision = decide(req, ORIGIN, BUILD);
  if (decision === "pass") return;
  e.respondWith(
    (async () => {
      if (decision === "file") {
        const cache = await caches.open(cacheName(BUILD));
        return (await cache.match(new URL(req.url).pathname)) ?? fetch(req);
      }
      try {
        const res = await fetch(req);
        if (decision === "shell") {
          // Kept once per build: the first time it opens online signed in, if the install could not keep it.
          const copy = res.clone();
          e.waitUntil(caches.open(cacheName(BUILD)).then(async (cache) => ((await cache.match(SHELL_KEY)) ? undefined : keepShell(cache, copy))));
        }
        return res;
      } catch {
        if (decision === "shell") {
          const kept = await (await caches.open(cacheName(BUILD))).match(SHELL_KEY);
          if (kept) return kept;
        }
        return offlinePage();
      }
    })(),
  );
});
