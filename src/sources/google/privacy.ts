// The privacy notice's text for the Google connection. It lives here because it names Google's
// permissions, pages and policy; the server only sees it through the provider interface.
// Everything below must stay true to the code: if what the app reads, stores or deletes changes,
// change this text in the same commit (and the date).

import { APP_NAME } from "../../brand";
import type { PrivacyExtra } from "../../server/provider";

const UPDATED = "December 21, 2026";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The date while the preorder's additions show: the day this text was last changed (UTC). */
const UPDATED_PREORDER = "December 21, 2026";

/** The Limited Use sentence, shared by the privacy notice and the home page's small print. `name` is already escaped. */
export const limitedUse = (name: string) => `${name}'s use of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener noreferrer">Google API Services User Data Policy</a>, including its Limited Use requirements.`;

export const limitedUseHtml = () => limitedUse(esc(APP_NAME));

/** `pro`: this copy sells Pro (PRO_PREORDER "on"); without it the notice leaves out the lines about the Pro question. */
export function privacyHtml(p: { operator: string; contact: string; pro?: boolean; extra?: PrivacyExtra }): string {
  const asked = p.pro !== false;
  const operator = esc(p.operator);
  const contact = esc(p.contact);
  const name = esc(APP_NAME);
  return `<h1>Privacy</h1>
<p class="meta">${name}, run by ${operator}. Last updated ${p.extra ? UPDATED_PREORDER : UPDATED}.</p>
<p>${name} draws your Google Calendar as one year on one page. This page says what it reads, where that data goes and how to end it. Questions go to <a href="mailto:${contact}">${contact}</a>.</p>

<h2>What ${name} reads from Google</h2>
<p>Only after you connect, and only to read. ${name} asks Google for two read-only permissions:</p>
<ul>
<li>See the list of your calendars (<code>calendar.calendarlist.readonly</code>). It reads each calendar's name, color and time zone.</li>
<li>See the events on them (<code>calendar.events.readonly</code>). It reads each event's title, start, end, whether it was cancelled and whether you declined it.</li>
</ul>
<p>Neither permission lets ${name} add, change or delete anything in your calendar.</p>

<h2>Where that data goes</h2>
<ul>
<li><strong>The browser keeps the calendars and events.</strong> They're stored in the browser's own storage on the device, so the year draws at once next time. Only events the year can show get there: a timed event under 24 hours never does, so it never reaches the browser. The app lets go of events more than about two years from the year on screen. Display choices (columns, calendars switched off) are kept there too.</li>
<li><strong>The app's own files are kept too.</strong> After you open the app signed in, the browser keeps a copy of its page, script and style so it opens with no connection. They're the same for everyone and hold nothing about you; clearing this site's data removes them.</li>
<li><strong>One more cookie remembers your view.</strong> It holds only whether you picked the calendar year or the next 12 months, so a reload comes back on the same view. It has no name, email address or event, and it expires after a year.</li>
<li><strong>The server passes events through and keeps none.</strong> When your browser asks for events, the server asks Google with your key and hands back the ones the year can show. It doesn't store events or calendar names.</li>
<li><strong>The server stores one record for each connected browser:</strong> the long-lived key Google gives ${name} when you connect, encrypted, with the date it was last renewed. Your browser holds a random session code in a cookie that page scripts can't read. The record has no name, email address or event. It renews while you use the app and is removed on its own about 400 days after you last do.</li>
${asked ? `<li><strong>If you answer the app's question about what Pro should do first,</strong> the server keeps your answer with that browser's record, and Disconnect deletes it too.</li>
` : ""}${p.extra?.items ?? ""}<li><strong>${name}'s own logs</strong> record that something happened (a sign-in finished, a Disconnect, an error with its route and status). They never hold keys, cookies, email addresses, calendar names or anything from an event.</li>
</ul>
<p>The app runs on Cloudflare, which handles the web traffic to it.</p>

<h2>How your data is protected</h2>
<ul>
<li><strong>Encrypted in transit.</strong> The app is served only over HTTPS. A plain http address redirects to https, and browsers are told to use only HTTPS for this site. The server talks to Google only over HTTPS.</li>
<li><strong>Encrypted at rest.</strong> The long-lived key from Google is encrypted with AES-256-GCM before it's stored. The encryption key is held only in Cloudflare, as a secret setting that can't be viewed once it's set. Each stored key is bound to its own record and won't open anywhere else.</li>
<li><strong>Short-lived access stays in memory.</strong> The short-lived access token Google issues from that key lasts about an hour and is kept only in the server's memory. It's never written to storage.</li>
<li><strong>The session cookie holds only a random code.</strong> Page scripts can't read it, and it's sent only over HTTPS and only to this site. The server stores only a one-way hash of the code, so the stored records can't be used to sign in as anyone.</li>
<li><strong>Sign-in is protected.</strong> It uses Google's OAuth with PKCE and a one-time check that Google's answer belongs to the sign-in your browser started. Repeated sign-in attempts from one address are slowed down.</li>
<li><strong>No outside code on the page.</strong> The pages load scripts, styles and data only from this site. There are no third-party scripts, so nothing else running in the page can read your calendar.</li>
<li><strong>The browser's copy.</strong> Only this site's own pages can read the events kept in your browser. Anyone who uses that browser on that device can see your year, so on a shared computer, press Disconnect when you're done.</li>
<li><strong>Who can reach the server.</strong> Only ${operator}, through its Cloudflare account. No person reads your calendar data, and the server doesn't keep any to read.</li>
</ul>

<h2>How long it's kept</h2>
<ul>
<li><strong>Events and calendars in your browser:</strong> until you press Disconnect or clear this site's data in the browser.</li>
<li><strong>The encrypted key on the server:</strong> until you press Disconnect, or about 400 days after you last use the app, whichever comes first.</li>
${asked ? `<li><strong>Your answer to the Pro question, if you gave one:</strong> until you press Disconnect, or about 400 days after you last give or change it.</li>
` : ""}<li><strong>The short-lived access token from Google:</strong> in the server's memory only, until it expires after about an hour.</li>
<li><strong>${name}'s own logs:</strong> at most seven days, at Cloudflare. They hold no calendar data.</li>
${p.extra?.kept ?? ""}<li><strong>The view cookie</strong> expires after a year.</li>
</ul>

<h2>What ${name} doesn't do</h2>
<p>It has no analytics, no advertising and no tracking. ${p.extra?.use ?? "It doesn't sell your Google data, share it with anyone or use it for anything except showing you your own calendar."} No person reads it, and it's never used to train AI or machine learning models. The server keeps no events and the logs hold none.</p>
<p>${limitedUse(name)}</p>

<h2>Disconnecting and deleting</h2>
<p>Press <strong>Disconnect</strong> in the app. ${name} asks Google to end its access, then deletes the stored key, clears the cookie and empties the events kept in your browser. If Google can't be reached, the key stays and you can press Disconnect again.${p.extra?.disconnect ?? ""}</p>
<p>You can also remove access from Google's side at any time, at <a href="https://myaccount.google.com/connections" rel="noopener noreferrer">myaccount.google.com/connections</a>. The stored key then stops working, and the server deletes it the next time it's used or when the record runs out.</p>
<p>To ask a question or ask for something to be deleted, write to <a href="mailto:${contact}">${contact}</a>.</p>

<h2>Changes</h2>
<p>If what ${name} does with your data changes, this page and its date change with it.</p>`;
}
