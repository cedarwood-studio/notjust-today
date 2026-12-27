// The page the service worker shows for a page that needs the server, opened with no connection. The browser code
// never imports the server's (src/boundary.test.ts), so the markup and the security headers are copied here from
// page() and SECURITY_HEADERS in src/server/http.ts; policy.test.ts fails if either copy drifts.
import { APP_NAME } from "../brand";

export const OFFLINE_TITLE = "No connection";
export const OFFLINE_MESSAGE = "This page needs the internet. Try again when you're back online.";

export const OFFLINE_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "strict-transport-security": "max-age=63072000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=(), browsing-topics=()",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

export const offlineHtml = () => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${OFFLINE_TITLE} · ${APP_NAME}</title><link rel="stylesheet" href="/plain.css"></head>
<body><main><h1>${OFFLINE_TITLE}</h1><p>${OFFLINE_MESSAGE.replace("'", "&#39;")}</p><p><a href="/">Back to ${APP_NAME}</a></p></main></body></html>`;

export const offlinePage = () =>
  new Response(offlineHtml(), {
    status: 503,
    headers: { ...OFFLINE_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" },
  });
