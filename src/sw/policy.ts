// What the service worker (src/sw/sw.ts) does with each request, as plain functions the unit tests pin down.
//
// It keeps one thing: the app's public files, the ones every visitor is served and the build names (the app page,
// its script and style, the plain style, the icon and the studio wordmark). Never an answer from the API, sign-in, Pro or the webhook,
// never a page the server writes (home, privacy, terms, the thanks page), and never events: those stay in the
// browser's own event store (src/sync/store.ts), which Disconnect clears.

import { APP_NAME } from "../brand";

/** What the build hands the worker (vite.config.ts): its cache's name and the files it may keep. */
export interface Build {
  /** Changes whenever any kept file changes; derived from their contents, so the build stays reproducible. */
  version: string;
  /** SHA-256 of the app page (dist/index.html). An answer for "/" is kept only when its body has exactly this hash. */
  shell: string;
  /** The other kept files, by path ("/assets/index-abc123.js"). */
  files: string[];
}

export const CACHE_PREFIX = "njt-";
export const cacheName = (b: Build) => `${CACHE_PREFIX}${b.version}`;

/**
 * A rehearsal copy (COPY_LABEL, src/server/landing.ts) adds its label to the app page's title, so the page it serves is the built
 * page except for that one title. The page is compared with the build's hash with that title put back; nothing else may differ.
 * A page with no labelled title is returned as it is.
 */
export function unlabelled(body: Uint8Array): Uint8Array {
  const text = new TextDecoder().decode(body);
  const plain = text.replace(LABELLED_TITLE, `<title>${APP_NAME}</title>`);
  return plain === text ? body : new TextEncoder().encode(plain);
}
const LABELLED_TITLE = new RegExp(`<title>${APP_NAME} \\([A-Za-z0-9 .-]{1,6}\\)</title>`);

/** The app page's place in the cache. */
export const SHELL_KEY = "/";

/** Paths the worker never answers for, whatever the request: the browser goes to the network as if it were not there. */
const NEVER = [/^\/api\//, /^\/auth\//, /^\/pro\//, /^\/stripe\//, /^\/(version|healthz|sw\.js)$/];

/**
 * - "shell": opening the app. The network first, always (so a new deploy shows on the next load); the kept app page only
 *   when the network can't be reached.
 * - "file": a kept file. From the cache, else the network.
 * - "page": any other page opened. The network only, never kept; without a network, a short page that says so.
 * - "pass": not the worker's business. Not answered at all.
 */
export type Decision = "shell" | "file" | "page" | "pass";

export function decide(req: { url: string; method: string; mode: string }, origin: string, build: Build): Decision {
  if (req.method !== "GET") return "pass";
  const url = new URL(req.url);
  if (url.origin !== origin) return "pass";
  const path = url.pathname;
  if (NEVER.some((r) => r.test(path))) return "pass";
  if (req.mode === "navigate") return path === "/" ? "shell" : "page";
  if (!url.search && build.files.includes(path)) return "file";
  return "pass";
}

/** Whether an answer may be kept at all: a plain, whole 200 from this origin, with no cookie in it. */
export function keepable(res: { status: number; type: string; redirected: boolean; headers: { has(name: string): boolean } }): boolean {
  return res.status === 200 && res.type === "basic" && !res.redirected && !res.headers.has("set-cookie");
}

/** Caches to delete when this build's worker takes over: every one but its own. */
export function stale(names: string[], build: Build): string[] {
  return names.filter((n) => n !== cacheName(build));
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256 = async (data: ArrayBuffer | Uint8Array) => hex(await crypto.subtle.digest("SHA-256", data as BufferSource));
