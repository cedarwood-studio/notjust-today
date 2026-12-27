// The Pro preorder, open: the same Worker started with PRO_URL, PRO_PRICE and PRO_SHIPS_BY set (the second web server
// in playwright.config.ts, on port 8788). The Pro entry offers the preorder and links out to the
// payment page; the vote is on the thanks page the payment page sends the buyer back to. The closed state, with the
// free question, is pro-poll.spec.ts.
import { expect, test, type Page } from "@playwright/test";
import { openToolbarMore, resetGoogle, signIn, VIEWPORTS } from "./helpers";

const BASE = "http://localhost:8788";
const PRO_URL = "https://buy.stripe.example/test_preorder";
// The payment page carries the account's fingerprint (43 base64url characters), never anything else of the account.
const LINK = /^https:\/\/buy\.stripe\.example\/test_preorder\?client_reference_id=[A-Za-z0-9_-]{43}$/;
const CHECKOUT_ID = "cs_test_a11YYufWQzNY63zpQ6QSNRQhkUpVph4WRmzW0zWJO2znZKdVujZ0N0S22u";
// The payment of the signed-in test below. The stand-in Stripe (tests/support/fake-stripe.ts, port 8791) answers every
// checkout reference as a paid preorder; for this one it is told which account code the payment carries.
const PAID_ID = "cs_test_b22ZZvgXRaOZ74aq7R7TSROlLivWqi5XSnaX1XKP3A0oAeLvAkA1O1T33v";

test.use({ baseURL: BASE });
test.beforeEach(resetGoogle);

const watch = (page: Page) => {
  const seen: string[] = [];
  const csp: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.origin === BASE && u.pathname.startsWith("/api/pro")) seen.push(`${r.method()} ${u.pathname}`);
  });
  page.on("console", (m) => /Content Security Policy|Content-Security-Policy/i.test(m.text()) && csp.push(m.text()));
  return { seen, csp };
};

// The payment page itself is not reached: the stand-in answers for it, so the test sees where the browser was sent.
const standInStripe = (page: Page) => page.route("https://buy.stripe.example/**", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<title>stand-in</title>" }));

test("on a computer: the entry offers the preorder, a notice comes first, and only Continue keeps the account code and goes to payment", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.laptop);
  const { seen, csp } = watch(page);
  await standInStripe(page);
  await signIn(page);
  await expect(page.getByRole("button", { name: "Vote on Pro" })).toHaveCount(0);
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Preorder Pro" }).click();
  const dialog = page.getByRole("dialog", { name: "Work and personal calendars, one year" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("connects more than one Google account");
  await expect(dialog).toContainText("by the end of February 2027");
  await expect(dialog).toContainText("A preorder is $19 and covers the first year of Pro");
  await expect(dialog).toContainText("refunded in full on request");
  await expect(dialog).toContainText("need a US billing address");
  await expect(dialog.getByRole("button", { name: /Google account|printed poster/ })).toHaveCount(0);
  // Viewing the offer asks the server nothing and carries no account code.
  await expect(dialog.locator('a[href*="client_reference_id"]')).toHaveCount(0);
  expect(seen).toEqual([]);
  // The notice: nothing ticked, a link to the privacy notice, and two plain buttons.
  await dialog.getByRole("button", { name: "Preorder Pro for $19" }).click();
  await expect(dialog).toContainText("A preorder is linked to your Google account, so it shows up wherever you sign in with that account.");
  await expect(dialog).toContainText("Stripe takes the payment. From Not Just Today it gets a code that links the payment to your account, never your events.");
  await expect(dialog.getByRole("link", { name: "Read the privacy notice" })).toHaveAttribute("href", "/privacy");
  await expect(dialog.locator('input[type="checkbox"]')).toHaveCount(0);
  expect(seen).toEqual([]);
  // Cancel: back to the offer, nothing sent.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog.getByRole("button", { name: "Preorder Pro for $19" })).toBeVisible();
  expect(seen).toEqual([]);
  // Continue: one request, then the payment page with the account code as the order reference.
  await dialog.getByRole("button", { name: "Preorder Pro for $19" }).click();
  await dialog.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page).toHaveURL(LINK);
  expect(seen).toEqual(["POST /api/pro-start"]);
  expect(csp).toEqual([]);
});

test("Done closes the offer and a failed start leaves nothing made", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.laptop);
  await signIn(page);
  await page.route("**/api/pro-start", (r) => r.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "upstream", message: "x" }) }));
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Preorder Pro" }).click();
  const dialog = page.getByRole("dialog", { name: "Work and personal calendars, one year" });
  await dialog.getByRole("button", { name: "Preorder Pro for $19" }).click();
  await dialog.getByRole("button", { name: "Continue to payment" }).click();
  await expect(dialog.getByRole("status")).toContainText("Please try again");
  await expect(page).toHaveURL(`${BASE}/`);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);
});

test("on a phone: the preorder is in the More sheet", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: VIEWPORTS.phone, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  await signIn(page);
  await page.getByRole("button", { name: "More" }).tap();
  const more = page.getByRole("dialog", { name: "More" });
  await expect(more.getByRole("button", { name: "Vote on Pro" })).toHaveCount(0);
  await more.getByRole("button", { name: "Preorder Pro" }).tap();
  const sheet = page.getByRole("dialog", { name: "Work and personal calendars, one year" });
  const box = await sheet.getByRole("button", { name: "Preorder Pro for $19" }).boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await sheet.getByRole("button", { name: "Preorder Pro for $19" }).tap();
  for (const name of ["Continue to payment", "Cancel"]) expect((await sheet.getByRole("button", { name }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await sheet.getByRole("button", { name: "Done" }).tap();
  await expect(sheet).toHaveCount(0);
  await ctx.close();
});

test("the thanks page restates the promise, takes one vote per preorder and lets it change", async ({ page }) => {
  const { csp } = watch(page);
  await page.goto(`/pro/thanks?session_id=${CHECKOUT_ID}`);
  await expect(page.getByRole("heading", { name: "Thanks for preordering Pro" })).toBeVisible();
  await expect(page.locator("main")).toContainText("by the end of February 2027");
  await expect(page.locator("main")).toContainText("refunded without anyone having to ask");
  const ical = page.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ });
  await expect(ical).toHaveAttribute("aria-pressed", "false");
  await ical.click();
  await expect(page).toHaveURL(`${BASE}/pro/thanks?session_id=${CHECKOUT_ID}&saved=1`);
  await expect(page.getByRole("status").first()).toHaveText("Thanks. Your vote is saved.");
  await expect(page.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ })).toHaveAttribute("aria-pressed", "true");

  await page.goto(`/pro/thanks?session_id=${CHECKOUT_ID}`);
  await expect(page.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Apple and Outlook calendars" }).click();
  await expect(page.getByRole("button", { name: "Apple and Outlook calendars" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ })).toHaveAttribute("aria-pressed", "false");
  // Back to the files-and-feeds choice.
  await page.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ }).click();
  await expect(page.getByRole("button", { name: /Calendar files and feeds/ })).toHaveAttribute("aria-pressed", "true");
  // The idea: a plain form below the vote; the text comes back escaped and is not run.
  const idea = page.getByLabel("Something else? Tell us what we've missed.");
  await expect(idea).toHaveValue("");
  await idea.fill('"><img src=x onerror=alert(1)> a & b');
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page).toHaveURL(`${BASE}/pro/thanks?session_id=${CHECKOUT_ID}&saved=idea`);
  await expect(page.getByRole("status").last()).toHaveText("Thanks. We've saved your idea.");
  await expect(page.getByLabel("Something else? Tell us what we've missed.")).toHaveValue('"><img src=x onerror=alert(1)> a & b');
  await expect(page.locator("main img")).toHaveCount(0);
  await page.getByLabel("Something else? Tell us what we've missed.").fill("");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("status").last()).toHaveText("Your idea is removed.");
  expect(csp).toEqual([]);
});

test("a link without its reference gets a plain page; another site can't vote", async ({ page, request }) => {
  await page.goto("/pro/thanks");
  await expect(page.getByRole("heading", { name: "This link is missing its preorder reference" })).toBeVisible();
  const forged = await request.post("/pro/thanks", {
    headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    form: { session_id: CHECKOUT_ID, choice: "ical" },
    maxRedirects: 0,
  });
  expect(forged.status()).toBe(403);
});

test("the home page stays the same; the terms and the privacy notice carry the preorder's paragraphs", async ({ page, request }) => {
  await page.goto("/");
  const pro = page.locator("section.pro");
  await expect(pro).toContainText("A paid upgrade, Pro, is planned.");
  await expect(page.locator(`a[href="${PRO_URL}"]`)).toHaveCount(0);
  // The home page never offers the preorder; with it open, it reads exactly as it does closed.
  const home = await (await request.get(`${BASE}/`)).text();
  const closed = await (await request.get("http://localhost:8787/")).text();
  expect(home).toBe(closed);
  const terms = await (await request.get("/terms")).text();
  expect(terms).toContain("one payment of $19, made through Stripe");
  expect(terms).toContain("by the end of February 2027");
  const privacy = await (await request.get("/privacy")).text();
  expect(privacy).toContain("Stripe, the payments processor");
  expect(privacy).toContain("A preorder is linked to your Google account.");
  expect(privacy).toContain("The server uses it to check whether the account has preordered, and keeps it with that browser's record only if it has");
  expect(privacy).toContain("Last updated December 21, 2026");
});

test("after a preorder, the entry reads 'Pro preordered' in any browser of that account, never a new checkout", async ({ page, browser, request }) => {
  await page.setViewportSize(VIEWPORTS.laptop);
  await signIn(page);
  await openToolbarMore(page);
  await expect(page.getByRole("button", { name: "Preorder Pro" })).toBeVisible();
  // Accepting the notice is what makes the account code; Stripe then sends the buyer back to the thanks page; that visit asks Stripe and records the preorder for the signed-in account.
  await standInStripe(page);
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Preorder Pro" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Preorder Pro for $19" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Continue to payment" }).click();
  await expect(page).toHaveURL(LINK);
  // The payment, as Stripe holds it: carrying the account code the payment page was given. The record comes from Stripe's answer.
  await request.post("http://localhost:8791/register", { data: { id: PAID_ID, ref: new URL(page.url()).searchParams.get("client_reference_id") } });
  await page.goto(`/pro/thanks?session_id=${PAID_ID}`);
  await page.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ }).click();
  await expect(page.getByRole("status").first()).toHaveText("Thanks. Your vote is saved.");
  await page.goto("/");
  await openToolbarMore(page);
  await expect(page.getByRole("button", { name: "Pro preordered" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Preorder Pro" })).toHaveCount(0);
  await expect(page.locator('a[href*="buy.stripe"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Pro preordered" }).click();
  await expect(page).toHaveURL(`${BASE}/pro/thanks`);
  await expect(page.getByRole("heading", { name: "Thanks for preordering Pro" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Apple and Outlook calendars" }).click();
  await expect(page).toHaveURL(`${BASE}/pro/thanks?saved=1`);
  await expect(page.getByRole("button", { name: "Apple and Outlook calendars" })).toHaveAttribute("aria-pressed", "true");
  // No cookie of its own: the preorder is the account's, on the server.
  expect((await page.context().cookies()).map((c) => c.name).filter((n) => n !== "__Host-njt_view")).toEqual(["__Host-njt_session"]);

  // A phone that has never seen the thanks page, signed in to the same account: signing in finds the account's record,
  // so it reads "Pro preordered" at once, with no Continue and no new checkout.
  const ctx = await browser.newContext({ baseURL: BASE, viewport: VIEWPORTS.phone, hasTouch: true, isMobile: true });
  const phone = await ctx.newPage();
  await signIn(phone);
  const openMore = async () => {
    await phone.getByRole("button", { name: "More" }).tap();
    return phone.getByRole("dialog", { name: "More" });
  };
  let more = await openMore();
  await expect(more.getByRole("button", { name: "Preorder Pro" })).toHaveCount(0);
  await more.getByRole("button", { name: "Pro preordered" }).tap();
  await expect(phone).toHaveURL(`${BASE}/pro/thanks`);
  await expect(phone.getByRole("button", { name: "Apple and Outlook calendars" })).toHaveAttribute("aria-pressed", "true");

  // Disconnect, then connect again: still preordered.
  await phone.goto("/");
  more = await openMore();
  await more.getByRole("button", { name: "Disconnect" }).tap();
  await phone.getByRole("alertdialog", { name: "Disconnect" }).getByRole("button", { name: "Disconnect" }).tap();
  await expect(phone.getByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
  await signIn(phone, "test@example.com", { clock: false });
  more = await openMore();
  await expect(more.getByRole("button", { name: "Pro preordered" })).toBeVisible();
  await expect(more.getByRole("button", { name: "Preorder Pro" })).toHaveCount(0);
  await ctx.close();
});
