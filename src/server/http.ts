// Response helpers: security headers on everything, plain error pages, cookies, logs.

import type { ErrorResponse } from "../sources/http/wire";
import { APP_NAME } from "../brand";

/**
 * No inline script anywhere; scripts, styles and data only from this origin. The sign-in
 * page itself is the calendar service's, reached by a redirect, so nothing of theirs is allowed here.
 */
export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": CSP,
  "strict-transport-security": "max-age=63072000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=(), browsing-topics=()",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

/**
 * Every response carries the security headers. Search engines are kept out of everything
 * (`x-robots-tag`) unless `indexable` is true, which the Worker sets only for the public pages
 * (home, privacy, terms and their files) when the launch switch ALLOW_INDEXING is "yes".
 */
export function withSecurityHeaders(res: Response, indexable = false): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  if (indexable) out.headers.delete("x-robots-tag");
  else out.headers.set("x-robots-tag", "noindex, nofollow");
  return out;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function apiError(status: number, error: ErrorResponse["error"], message: string, headers: Record<string, string> = {}): Response {
  return json({ error, message } satisfies ErrorResponse, status, headers);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A plain page for a failed sign-in or an unknown address: a sentence, an optional action (such as "Connect again"), and a way back. */
export function page(status: number, title: string, message: string, headers: Record<string, string> = {}, action?: { href: string; label: string }): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(title)} · ${esc(APP_NAME)}</title><link rel="stylesheet" href="/plain.css"></head>
<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p>${action ? `<p><a href="${esc(action.href)}">${esc(action.label)}</a></p>` : ""}<p><a href="/">Back to ${esc(APP_NAME)}</a></p></main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers } });
}

/**
 * COMMIT, the commit this copy was deployed from (set by the deploy scripts with --var): a full hash or a short one,
 * with "-dirty" after it when the working tree had uncommitted changes. Anything else, or nothing, is null.
 */
export function deployedCommit(env: Record<string, unknown>): string | null {
  return typeof env.COMMIT === "string" && /^[0-9a-f]{7,40}(-dirty)?$/.test(env.COMMIT) ? env.COMMIT : null;
}

/**
 * The "Source" link and the version label for the bottom of a public page, each with its own leading separator, or "".
 * The label is the short hash; with SOURCE_URL set and a full, clean hash it links to that commit in the public source,
 * and a clean build also gets "verify it yourself", linked to the README section that says how (`npm run verify`).
 */
export function sourceLinks(source: string | null, commit: string | null): string {
  const sep = ` <span aria-hidden="true">·</span> `;
  const link = source ? `${sep}<a href="${esc(source)}">Source</a>` : "";
  if (!commit) return link;
  const full = /^[0-9a-f]{40}$/.test(commit);
  const label = `Version ${esc(commit.slice(0, 7))}${commit.endsWith("-dirty") ? "-dirty" : ""}`;
  const at = source && full ? `${source.replace(/\/+$/, "")}/commit/${commit}` : null;
  const verify = source && !commit.endsWith("-dirty") ? `, <a href="${esc(`${source.replace(/\/+$/, "")}#verify-the-hosted-copy`)}">verify it yourself</a>` : "";
  return `${link}${sep}${at ? `<a href="${esc(at)}">${label}</a>` : label}${verify}`;
}

/** A plain document page (privacy, terms): trusted HTML in the same plain style, same headers. `source`: SOURCE_URL, if set; `commit`: the deployed commit, if known. */
export function documentPage(title: string, bodyHtml: string, indexable = false, source: string | null = null, commit: string | null = null): Response {
  const sourceLink = sourceLinks(source, commit);
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="${indexable ? "index, follow" : "noindex, nofollow"}"><title>${esc(title)} · ${esc(APP_NAME)}</title><link rel="stylesheet" href="/plain.css"></head>
<body><main class="doc">${bodyHtml}<p><a href="/">Back to ${esc(APP_NAME)}</a>${sourceLink}</p></main></body></html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
}

/**
 * The request body as text, or null when it is longer than `max` bytes. A declared length over the cap is refused
 * without reading; with none (chunked), the stream is read a piece at a time and cancelled the moment it passes the cap,
 * so an oversized body is cut off early rather than read in full and measured afterwards.
 */
export async function readBodyCapped(req: Request, max: number): Promise<string | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= max)) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Cookies are HttpOnly, Secure, SameSite=Lax and host-only (the __Host- prefix). */
export function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCookie(name: string): string {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/**
 * One line of JSON per event, for Workers Logs. Only what helps find a cause: the route,
 * the status, the kind of failure. Never a token, a cookie, a code, or anything from a calendar.
 */
export function log(level: "info" | "warn" | "error", event: string, fields: Record<string, string | number | boolean | undefined> = {}): void {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/**
 * A line that can come in bursts (client errors, sign-in starts, refused webhook deliveries): at most five a minute for
 * each `key` in one Worker instance. The first line after a minute in which some were skipped says how many
 * (`skipped_last_minute`), so a count over time stays readable without a line per request.
 */
const throttled = new Map<string, { window: number; n: number; skipped: number }>();
const THROTTLED_LINES_PER_MINUTE = 5;
export function logThrottled(key: string, level: "info" | "warn" | "error", event: string, fields: Record<string, string | number> = {}): void {
  const window = Math.floor(Date.now() / 60_000);
  const c = throttled.get(key);
  if (!c || c.window !== window) {
    const skipped = c?.skipped ?? 0;
    if (throttled.size > 200) throttled.clear();
    throttled.set(key, { window, n: 1, skipped: 0 });
    log(level, event, skipped ? { ...fields, skipped_last_minute: skipped } : fields);
    return;
  }
  if (c.n >= THROTTLED_LINES_PER_MINUTE) {
    c.skipped++;
    return;
  }
  c.n++;
  log(level, event, fields);
}
