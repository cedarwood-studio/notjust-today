// The Pro preorder. It is open only when PRO_PREORDER is "on", the secret ACCOUNT_KEY is set, and PRO_URL (the Stripe
// Payment Link), PRO_PRICE and PRO_SHIPS_BY are all set; otherwise nothing here shows or runs anywhere (no account
// fingerprint is worked out or stored, no record written) and the app keeps the free "What should Pro do first?" question.
// The one switch is PRO_PREORDER; the rest are the offer's settings.
//
// PRO_PREORDER also decides whether this copy talks about Pro at all (sellsPro below). Anything but "on" is a copy that
// doesn't sell Pro, such as a self-run one: no Pro, vote or payment button, wording, route or paragraph anywhere, and every
// feature open to everyone (hasPro below). With "on" but an offer that can't open yet (the secret or a setting missing),
// the app keeps the free "What should Pro do first?" question, as before.
//
// With the secret STRIPE_READ_KEY (and the plain setting PRO_LINK_ID, the Payment Link's id) the Worker asks Stripe whether
// a payment is real and whether it was refunded (src/server/stripe.ts). Without the key it never calls Stripe; with
// PRO_LINK_ID set it then records nothing new (the thanks page says it couldn't confirm) and keeps every record as it is.
//
// Where it shows: in the signed-in app only (src/ui/ProPoll.tsx, from /api/session), on the thanks page Stripe
// sends the buyer back to (/pro/thanks, below), and as paragraphs in the terms and the privacy notice. The home page's
// Pro section states the offer and points to the app (src/server/landing.ts); it never links to the payment.
//
// Every sentence must stay true to the code and to the refund promise.

import type { Env } from "./env";
import type { ProOffer } from "../sources/http/wire";
import { PAID_CHOICES, type PaidChoice } from "./poll";
import { APP_NAME } from "../brand";
import { readPro } from "./pro-account";
import { stripeSettings } from "./stripe";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const MONTH_YEAR = /^(January|February|March|April|May|June|July|August|September|October|November|December) 20\d\d$/;

/** Whether this copy sells Pro: the one switch PRO_PREORDER is "on". Off, nothing about Pro, a vote or payment shows or answers. */
export function sellsPro(env: Env): boolean {
  return env.PRO_PREORDER === "on";
}

/**
 * Whether the account may use Pro features. A copy that doesn't sell Pro has every feature on for everyone; one that does
 * checks the account's paid record. `account` is the fingerprint the session holds (pro-account.ts), or null when there is none.
 * A record counts only when it is `paid`; an old unverified `claimed` one never does.
 */
export async function hasPro(env: Env, account: string | null): Promise<boolean> {
  if (!sellsPro(env)) return true;
  if (!account) return false;
  const r = await readPro(env, account);
  return !!r && r.s === "paid";
}

/**
 * The open preorder from settings, or null. A link without a price and a ship month is not an offer. Nor is a copy with
 * neither STRIPE_READ_KEY nor PRO_LINK_ID: it couldn't confirm a payment, so it doesn't open the preorder.
 */
export function proOffer(env: Env): ProOffer | null {
  if (env.PRO_PREORDER !== "on" || typeof env.ACCOUNT_KEY !== "string" || env.ACCOUNT_KEY.length < 32) return null;
  if (!stripeSettings(env)) return null;
  const url = typeof env.PRO_URL === "string" ? env.PRO_URL.trim() : "";
  const price = typeof env.PRO_PRICE === "string" ? env.PRO_PRICE.trim() : "";
  const shipsBy = typeof env.PRO_SHIPS_BY === "string" ? env.PRO_SHIPS_BY.trim() : "";
  if (!url || url.length > 500 || !price || price.length > 40 || !MONTH_YEAR.test(shipsBy)) return null;
  // The app's check (isProLink, src/sources/http/wire.ts) takes only a lowercase https:// link, so this does too.
  if (!url.startsWith("https://")) return null;
  try {
    new URL(url);
  } catch {
    return null;
  }
  return { url, price, shipsBy };
}

export const PAID_LABELS: Record<PaidChoice, string> = {
  accounts: "More than one Google account, like work and personal",
  calendars: "Apple and Outlook calendars",
  ical: "Calendar files and feeds (iCal), for Thunderbird, Evolution and other desktop calendars",
};

/** The terms' "Paid features" section while the preorder is open. */
export function preorderTermsHtml(o: ProOffer, operator: string, contact: string): string {
  const name = esc(APP_NAME);
  const mail = `<a href="mailto:${esc(contact)}">${esc(contact)}</a>`;
  return `<p>${name} is free. ${name} Pro is a paid upgrade that isn't available yet. Its first feature connects more than one Google account. A preorder is one payment of ${esc(o.price)}, made through Stripe, and it covers the first year of Pro, starting the day Pro ships. Pro is set to ship by the end of ${esc(o.shipsBy)}. If that date moves, every preorder gets an email with the new date and the offer of a full refund.</p>
<p>A preorder belongs to the Google account that was connected when paying, so it shows wherever that account is connected.</p>
<p>Until Pro ships, a preorder is refunded in full on request. To ask, write to ${mail}. If ${esc(operator)} decides not to build Pro, every preorder is refunded without anyone having to ask. Nothing renews on its own. When the first year ends, renewing is a choice, at the preorder price. For now, preorders need a US billing address, and a preorder with a billing address anywhere else is refunded.</p>`;
}

/** Element text only: the apostrophe in a name like the default stays as written. */
const escText = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

/** The AI service the operator uses to read ideas, as the privacy notice names it: the hosted copy's own arrangement. */
export const DEFAULT_AI_HELPER = "Anthropic's Claude";

/** PRIVACY_AI_HELPER: unset keeps the default above; empty names no AI service, and the notice says the operator reads ideas. */
export function aiHelper(env: Env): string {
  return typeof env.PRIVACY_AI_HELPER === "string" ? env.PRIVACY_AI_HELPER.trim().slice(0, 100) : DEFAULT_AI_HELPER;
}

/**
 * The privacy notice's additions while the preorder is open (and only then: the code behind them runs only then).
 * The Worker holds a Stripe key and asks Stripe about payments (src/server/stripe.ts): an open preorder always does.
 * `notified`: it also holds STRIPE_WEBHOOK_SECRET, so Stripe's notices reach it (src/server/webhook.ts); their bodies carry some of what Stripe holds, so the text says what is read and kept.
 */
export function preorderPrivacy(operator: string, notified = false, aiHelper = DEFAULT_AI_HELPER): { items: string; kept: string; use: string; disconnect: string } {
  const name = esc(APP_NAME);
  const op = esc(operator);
  const help = aiHelper ? `, with the help of ${escText(aiHelper)},` : "";
  const paid = `<li><strong>When you pay,</strong> the server asks Stripe to confirm the payment, then writes a record under that code.${notified ? " Stripe also tells the server when a payment completes, clears, fails or is refunded, or when a dispute over it closes, and the server then asks Stripe about that checkout and updates the record." : ""} The record holds a one-way hash of Stripe's checkout reference and Stripe's reference for the payment, and nothing else Stripe knows about you. While a bank payment clears, the server keeps the code and Stripe's checkout reference for up to 14 days. While you use the app, it asks Stripe at most every 10 minutes whether the payment has cleared. Once it clears, the preorder's record takes their place. If the payment fails or the 14 days pass, they're deleted. When the server asks Stripe, it sends only Stripe's own references for the checkout and the payment. For 10 minutes after the page Stripe sends you back to confirms your payment, the server also keeps Stripe's reference for the payment, in an entry of its own tied to that browser's record. Disconnect usually deletes it sooner. In those minutes, from a minute after that page confirmed it and while the preorder's record doesn't show yet, the server may ask Stripe whether the payment was refunded in full or reversed when you open the app, press Continue to payment, or open the page that says your preorder is being recorded, usually no more than every 30 seconds. Once the preorder's record shows, while you use the app, about once a day, the server asks Stripe whether the newest payment was refunded in full or reversed by your bank. If it was, the server removes that payment with its vote and its idea, and the preorder too if no other payment stands. The page Stripe sends you back to offers a vote on what you want most from Pro and a box for an idea of your own, and both are kept under that hash. ${op} reads ideas${help} to decide what to build. To remove yours, empty the box and send, or ask ${op}. The record, with the code, the hash, Stripe's payment reference and the vote, is kept after Disconnect, because together they record a purchase.</li>
`;
  return {
    items: `<li><strong>If you preorder Pro,</strong> you pay on Stripe's checkout page. Stripe, the payments processor, handles the card, the email address and the billing address under <a href="https://stripe.com/privacy" rel="noopener noreferrer">its own privacy policy</a>. ${name}'s server never sees the card number. Stripe's ${notified ? "notices to the server about a payment, and its answers when the server asks about one," : "answers when the server asks about a payment"} include some of these details, such as the email address, the billing address and the card's last four digits. The server reads from them only how the payment stands and Stripe's references. It keeps none of these details and never logs them. ${op} uses the email address in Stripe only to write about the preorder: the ship date, a refund, or a change of plan.</li>
<li><strong>A preorder is linked to your Google account.</strong> While the preorder is open, the server makes a code from the id of your main calendar, which for a Google account is its email address. It does this when you connect, or, if you connected before the preorder opened or that didn't finish, when you next open the app. The code is made with a secret key that only ${op} holds. It can't be turned back into the address, the same account always gives the same code, and it holds no events, event titles or calendar names. The server uses it to check whether the account has preordered, and keeps it with that browser's record only if it has preordered, has a bank payment clearing, or once you press Continue to payment on the preorder notice, which also sends it to Stripe as the order reference. It's kept until you press Disconnect or about 400 days after you last use the app.</li>
${paid}`,
    kept: `<li><strong>A preorder's record:</strong> until the preorder is refunded in full or reversed, or you ask for it to be deleted.</li>
<li><strong>Stripe's reference for a payment just confirmed:</strong> in its own entry tied to that browser's record, at most 10 minutes. Disconnect usually removes it sooner.</li>
<li><strong>A bank payment that hasn't cleared:</strong> the code and Stripe's checkout reference, until the payment clears or fails or you ask for them to be deleted, and at most 14 days.</li>
<li><strong>After a deletion request:</strong> a one-way hash of Stripe's checkout reference for each of the preorder's payments is kept, with nothing else and with no end date, so the preorder isn't recorded again.</li>
<li><strong>Your vote and your idea with a preorder:</strong> about 400 days after you last give or change them, or sooner if you remove the idea, ask, or the preorder is refunded in full or reversed.</li>
`,
    use: `It doesn't sell your Google data. Apart from the code that goes to Stripe, it shares none of it with anyone. It uses your Google data only to show you your own calendar and, while the Pro preorder is open, to find or link a preorder for your account (see "A preorder is linked to your Google account").`,
    disconnect: ` Disconnect doesn't delete a preorder's record or its vote, because they record a purchase. It leaves an idea you sent with a preorder too.`,
  };
}

/** What the page just did: saved the vote, saved the idea, or removed the idea. */
export type ThanksSaved = "" | "vote" | "idea" | "cleared";

/** The body of /pro/thanks for a well-formed checkout reference. */
/** `checkoutId` null: the account's own record names the vote (the app's "Pro preordered" entry), so the forms carry none. */
/** `idea` is the buyer's own cleaned text (idea.ts), shown back only through `esc`. */
export function thanksHtml(o: ProOffer, contact: string, checkoutId: string | null, choice: PaidChoice | null, saved: ThanksSaved, idea: string | null = null): string {
  const mail = `<a href="mailto:${esc(contact)}">${esc(contact)}</a>`;
  const hidden = checkoutId === null ? "" : `<input type="hidden" name="session_id" value="${esc(checkoutId)}">\n`;
  const buttons = PAID_CHOICES.map(
    (c) => `<button type="submit" name="choice" value="${c}" aria-pressed="${choice === c}"${choice === c ? ' class="on"' : ""}>${esc(PAID_LABELS[c])}</button>`,
  ).join("\n");
  const ideaNote =
    saved === "idea" ? "Thanks. We've saved your idea." : saved === "cleared" ? "Your idea is removed." : idea ? "This idea is saved. Send a new one to replace it, or empty the box and send to remove it." : "";
  return `<h1>Thanks for preordering Pro</h1>
<p>Stripe emails the receipt. Pro's first feature connects more than one Google account. Pro is set to ship by the end of ${esc(o.shipsBy)}, and the first year of Pro starts the day it does. We'll write to the address on the receipt then.</p>
<p>Until then, a full refund is yours on request: write to ${mail}. If we decide not to build Pro, every preorder is refunded without anyone having to ask. If the date moves, we'll write with the new one.</p>
<h2 id="vote">What do you want most from Pro?</h2>
<p>One vote per preorder. It can be changed from this page until Pro ships.</p>
<form class="vote" method="post" action="/pro/thanks" aria-labelledby="vote">
${hidden}${buttons}
</form>
<p class="meta" role="status">${saved === "vote" ? "Thanks. Your vote is saved." : choice && !ideaNote ? "This vote is saved. Pick another to change it." : ""}</p>
<form class="idea" method="post" action="/pro/thanks">
${hidden}<label for="idea">Something else? Tell us what we've missed.</label>
<textarea id="idea" name="idea" rows="3" maxlength="280" autocomplete="off" aria-describedby="idea-help">${esc(idea ?? "")}</textarea>
<p class="meta" id="idea-help">One idea per preorder, up to 280 characters, plain text. It can be changed from this page until Pro ships.</p>
<button type="submit">Send</button>
</form>
<p class="meta" role="status">${ideaNote}</p>`;
}

/** The body of /pro/thanks when the link carries no usable checkout reference, or Stripe has no paid preorder under it. */
export function thanksMissingHtml(contact: string): string {
  const mail = `<a href="mailto:${esc(contact)}">${esc(contact)}</a>`;
  return `<h1>This link is missing its preorder reference</h1>
<p>The vote needs the link Stripe sends back to after paying. If you've preordered and got here another way, write to ${mail} and we'll sort it out.</p>`;
}

/**
 * /pro/thanks for a bank payment that hasn't cleared, linked to the buyer's account (and the app's "Preorder pending"
 * entry): the title and the sentence for page(). The reader has just paid by bank and wants to know it worked, whether
 * anything is left to do, and when Pro comes.
 */
export function thanksPending(shipsBy: string, contact: string): [string, string] {
  return [
    "Thanks. Your payment is on its way",
    `Bank payments take a few business days to clear, and there's nothing more you need to do. Until then, ${APP_NAME} shows "Preorder pending", and "Pro preordered" once it clears. Pro is set to ship by the end of ${shipsBy}. Questions? Write to ${contact}.`,
  ];
}

/** /pro/thanks for a checkout whose bank payment failed, was cancelled, or expired: nothing was charged. */
export function thanksFailed(): [string, string] {
  return ["Your payment didn't go through", `Your bank payment didn't go through, and nothing was charged. You can preorder again from ${APP_NAME}.`];
}

/**
 * /pro/thanks for a checkout Stripe reports refunded in full or whose dispute was lost: that payment, its vote
 * and its idea are gone. The page speaks of the payment, never the account, which may hold another payment that stands.
 * `again`: the signed-in account has no other preorder or payment clearing, so it can preorder again from the app.
 */
export function thanksRefunded(contact: string, again: boolean): [string, string] {
  return ["This payment was refunded", `It no longer counts as a Pro preorder.${again ? ` You can preorder again from ${APP_NAME}.` : ""} Questions? Write to ${contact}.`];
}

/** /pro/thanks for a payment Stripe confirmed that carries no account reference: the title and the sentence for page(). */
export function thanksUnlinked(contact: string): [string, string] {
  return ["Your payment went through", `Your payment is safe, but we couldn't link this preorder to a Google account. Write to ${contact} and we'll sort it out.`];
}
