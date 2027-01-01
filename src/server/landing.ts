// The signed-out home page and the terms page. Static HTML whose only script is /home.js (below), served by the
// Worker so it can fill in the operator and the contact from settings (the terms also the Pro preorder, src/server/pro.ts).
// A browser with a session cookie never gets this page: it goes straight to the app.
//
// Every sentence must stay true to the code. If what the app reads, keeps or shows changes,
// change this text in the same commit.

import type { Env } from "./env";
import { APP_DESCRIPTOR, APP_NAME, APP_SHORT_NAME, markSvg } from "../brand";
import { deployedCommit, sourceLinks } from "./http";
import type { ProOffer } from "../sources/http/wire";
import { preorderTermsHtml, proOffer, sellsPro } from "./pro";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const TERMS_UPDATED = "November 26, 2026";
/** The terms' date while the preorder is open: the day its paragraphs were written. Set it to the go-live day when PRO_URL is set. */
const TERMS_UPDATED_PREORDER = "December 3, 2026";

export interface SiteSettings {
  operator: string;
  contact: string;
  /** Link for "Made by ...", or null. */
  operatorUrl: string | null;
  /** SOURCE_URL: where this copy's source code is (AGPL-3.0 section 13), linked as "Source", or null. */
  sourceUrl: string | null;
  /** The launch switch: search engines may index the public pages only when this is true. */
  indexable: boolean;
  /** PRO_PREORDER is "on": this copy sells Pro. Off, the pages say nothing about Pro, a vote or a payment. */
  sellsPro: boolean;
  /** COMMIT: the commit this copy was deployed from, shown as a small version label, or null. */
  commit: string | null;
  /** COPY_LABEL: a word such as "test" that a rehearsal copy adds to its name in the install label and the page title, or null. */
  label: string | null;
}

const text = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : fallback);
const httpsUrl = (v: unknown): string | null => {
  if (typeof v !== "string" || v.length > 500) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
};

export function siteSettings(env: Env): SiteSettings {
  return {
    operator: text(env.PRIVACY_OPERATOR, "[set PRIVACY_OPERATOR]"),
    contact: text(env.PRIVACY_CONTACT, "[set PRIVACY_CONTACT]"),
    operatorUrl: httpsUrl(env.OPERATOR_URL),
    sourceUrl: httpsUrl(env.SOURCE_URL),
    indexable: env.ALLOW_INDEXING === "yes",
    sellsPro: sellsPro(env),
    commit: deployedCommit(env),
    label: typeof env.COPY_LABEL === "string" && /^[A-Za-z0-9 .-]{1,6}$/.test(env.COPY_LABEL.trim()) ? env.COPY_LABEL.trim() : null,
  };
}

/** robots.txt: everything closed until launch; after it, only the sign-in and the API stay closed, and the sitemap is named. */
export function robotsTxt(indexable: boolean, origin: string): string {
  return indexable ? `User-agent: *\nDisallow: /api/\nDisallow: /auth/\n\nSitemap: ${origin}/sitemap.xml\n` : "User-agent: *\nDisallow: /\n";
}

/** The pages search engines may index. The app itself, /api/ and /auth/ are never in it. */
export const INDEXABLE_PATHS = ["/", "/privacy", "/terms"] as const;

export function sitemapXml(origin: string): string {
  const urls = INDEXABLE_PATHS.map((p) => `<url><loc>${esc(origin + p)}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export const robotsMeta = (indexable: boolean) => (indexable ? "index, follow" : "noindex, nofollow");

function footer(s: SiteSettings, smallPrint: string): string {
  const maker = s.operatorUrl ? `<a href="${esc(s.operatorUrl)}">${esc(s.operator)}</a>` : esc(s.operator);
  const source = sourceLinks(s.sourceUrl, s.commit);
  return `<footer class="foot">
<p><a href="/privacy">Privacy</a> <span aria-hidden="true">·</span> <a href="/terms">Terms</a>${source} <span aria-hidden="true">·</span> <a href="mailto:${esc(s.contact)}">${esc(s.contact)}</a></p>
<p>Made by ${maker}</p>
<p class="fine">${smallPrint}</p>
</footer>`;
}

function proSection(s: SiteSettings, offer: ProOffer | null): string {
  const ideas = `<p>The first thing planned for it is connecting more than one Google account, so work and personal calendars share one year. Apple and Outlook calendars, and calendar files and feeds for desktop calendars like Thunderbird and Evolution, are options after that.</p>
<p>Once a calendar is connected, you can vote on which comes first.</p>`;
  const mail = `<a href="mailto:${esc(s.contact)}">${esc(s.contact)}</a>`;
  // With the preorder open (proOffer), the section states the offer from the same settings as the app and the terms, and
  // points to the app for it. The payment link itself opens only from the signed-in app (src/server/pro.ts), never here.
  const body = offer
    ? `<p>${esc(APP_NAME)} is free. Pro is a paid upgrade that isn't available yet. Its first feature connects more than one Google account, so work and personal calendars share one year. Pro is set to ship by the end of ${esc(offer.shipsBy)}.</p>
<p>A preorder is ${esc(offer.price)} and covers the first year of Pro, starting the day it ships. Until then, a preorder is refunded in full on request. Preorders also get a vote on what you want most from Pro. To preorder, connect a calendar, then press Preorder Pro.</p>`
    : `<p>A paid upgrade, Pro, is planned.</p>\n${ideas}`;
  return `<section class="pro" aria-labelledby="pro">
<h2 id="pro">${esc(APP_NAME)} Pro</h2>
${body}
<p>Questions about Pro go to ${mail}.</p>
</section>`;
}

function shell(title: string, description: string, indexable: boolean, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="${robotsMeta(indexable)}">
<meta name="description" content="${esc(description)}">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#f7f6f2" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#16181c" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-title" content="${esc(APP_SHORT_NAME)}">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<title>${esc(title)}</title><link rel="stylesheet" href="/landing.css"></head>
<body>${body}<script src="/home.js" defer></script></body></html>`;
}

/** The home page a browser without a session sees. */
/** `offer`: the open preorder (proOffer), or null. */
export function landingHtml(s: SiteSettings, smallPrint: string, offer: ProOffer | null = null): string {
  const name = esc(APP_NAME);
  return shell(
    `${APP_NAME}${s.label ? ` (${s.label})` : ""}: the whole year on one screen`,
    `${APP_NAME}, ${APP_DESCRIPTOR}: trips, vacations, school breaks and other stretches that run for days, on one screen. Read only and free.`,
    s.indexable,
    `<header class="top"><a class="brand" href="/">${markSvg(28)}<span>${name}</span></a></header>
<main>
<section class="hero">
<h1>The whole year on one screen</h1>
<p class="lede">See which months are packed, which are open, and where the trips and breaks fall. ${name} draws a Google Calendar as one year: trips, vacations, school breaks and the other stretches that run for days, with the one-hour meetings left out.</p>
<p class="cta"><a class="btn primary" href="/auth/start">Connect Google Calendar</a></p>
<p class="fine">Free to use and read only. ${name} can see the calendars and can't change them. Google asks for approval on its own screen first, and Disconnect ends it at any time.</p>
</section>
<figure class="sample">
<picture><source srcset="/sample-year-dark.svg" media="(prefers-color-scheme: dark)"><img src="/sample-year-light.svg" width="1200" height="972" alt="A sample year in ${name}: twelve months as rows, with colored bars for a ski weekend, school breaks, a two-week vacation in June, a crowded July, a conference and the winter holidays."></picture>
<figcaption>A sample year, drawn by ${name} from made-up calendars.</figcaption>
</figure>
<section class="points" aria-label="What it does">
<div><h2>The year at a glance</h2><p>All twelve months fit on one screen, on a big monitor or a laptop, so a free month or a crowded one shows at once. On a phone it's three months at a time, and the rest is a swipe away.</p></div>
<div><h2>Only what runs for days</h2><p>An event shows when it lasts 24 hours or more, or when it's an all-day event covering two or more dates. Trips, conferences and school breaks stand out as bars, and the dentist and the weekly meeting stay off. All-day events that cover a single date can be switched on.</p></div>
<div><h2>Read only</h2><p>${name} asks Google for two read-only permissions: the list of calendars, and the events on them. Neither one lets it add, change or delete anything.</p></div>
<div><h2>Events stay in the browser</h2><p>The events are kept in the browser on the device, so the year draws at once next time. The server passes them along and keeps none of them. To keep the year up to date, it keeps only the access Google grants, encrypted, and Disconnect deletes it along with the browser's copy.</p></div>
</section>
${s.sellsPro ? proSection(s, offer) : ""}
</main>
${footer(s, smallPrint)}`,
  );
}

/** The home-screen manifest, named from src/brand.ts. */
export function manifestJson(label: string | null = null): string {
  return JSON.stringify(
    {
      // A rehearsal copy (COPY_LABEL) installs as "Not Just Today (test)", under a short label that fits a launcher.
      name: label ? `${APP_NAME} (${label})` : APP_NAME,
      short_name: label ? `NJT (${label})` : APP_SHORT_NAME,
      description: `The long stretches of the year on one page: ${APP_DESCRIPTOR}.`,
      id: "/",
      start_url: "/",
      scope: "/",
      display: "standalone",
      orientation: "any",
      background_color: "#f7f6f2",
      theme_color: "#1f1f1f",
      icons: [
        { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
    },
    null,
    2,
  );
}

/** The terms. Short, and only what is true today. */
export function termsHtml(s: SiteSettings, env?: Env): string {
  const operator = esc(s.operator);
  const contact = esc(s.contact);
  const name = esc(APP_NAME);
  // With the preorder open, its terms are stated here; without it, only that it's free.
  const offer = env ? proOffer(env) : null;
  const paid = offer
    ? preorderTermsHtml(offer, s.operator, s.contact)
    : `<p>${name} is free. If a paid version is offered, its price, what it includes and how refunds work are shown before anyone pays, and those terms are added here.</p>`;
  const updated = offer ? TERMS_UPDATED_PREORDER : TERMS_UPDATED;
  // A copy that doesn't sell Pro has no "Paid features" section: nothing is sold, so there is nothing to state.
  const paidSection = s.sellsPro ? `<h2>Paid features</h2>\n${paid}\n\n` : "";
  return `<h1>Terms</h1>
<p class="meta">${name}, run by ${operator}. Last updated ${updated}.</p>
<p>These terms cover using ${name}, and using it means agreeing to them. Questions go to <a href="mailto:${contact}">${contact}</a>.</p>

<h2>What ${name} is</h2>
<p>A read-only view of a Google Calendar as one year. It's free to use. It reads a calendar only after someone connects it, and the <a href="/privacy">privacy notice</a> covers what it reads, what it keeps and how to delete it.</p>

<h2>Using it</h2>
<p>Connect only a Google account that's yours or that you're allowed to use. Don't use ${name} to break the law, to overload the service or to get at anyone else's data.</p>

${paidSection}<h2>No warranty</h2>
<p>${name} is provided as is, without warranties of any kind. It shows what the calendar service returns, and it can be late, incomplete or wrong, so check the calendar itself before relying on a date. As far as the law allows, ${operator} isn't liable for any loss from using it.</p>

<h2>Ending and changes</h2>
<p>Press Disconnect in the app at any time. Access may be ended for anyone who misuses the service. ${name} may change or close.</p>
<p>If these terms change, this page and its date change with them.</p>`;
}
