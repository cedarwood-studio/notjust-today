// The Pro question in the signed-in app ("What should Pro do first?"), the home page's Pro section, and the sitemap
// with the launch switch off (the test Worker's default; the switch on is covered in src/server/server.test.ts).
import { expect, test, type Page } from "@playwright/test";
import { openToolbarMore, resetGoogle, signIn, VIEWPORTS } from "./helpers";

test.beforeEach(resetGoogle);

const pollRequests = (page: Page) => {
  const seen: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/pro-vote") seen.push(r.method());
  });
  return seen;
};

test("on a computer: asks nothing until opened, saves one click, and remembers it after a reload", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.laptop);
  const seen = pollRequests(page);
  await signIn(page);
  // An open year never asks about the poll on its own, visible or hidden.
  await page.clock.runFor(6 * 60 * 1000);
  expect(seen).toEqual([]);

  await openToolbarMore(page);
  await page.getByRole("button", { name: "Vote on Pro" }).click();
  const dialog = page.getByRole("dialog", { name: "What should Pro do first?" });
  await expect(dialog).toBeVisible();
  const accounts = dialog.getByRole("button", { name: "More than one Google account, like work and personal" });
  await expect(accounts).toHaveAttribute("aria-pressed", "false");
  await expect(dialog.getByRole("button", { name: "Apple and Outlook calendars" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ })).toBeVisible();
  await expect(dialog.getByText("Disconnect deletes your answer too.")).toBeVisible();

  await accounts.click();
  await expect(accounts).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("status")).toHaveText("Thanks, that's saved. You can change it.");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);

  await page.reload();
  await expect(page.locator(".row").first()).toBeVisible();
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Vote on Pro" }).click();
  await expect(dialog.getByRole("button", { name: "More than one Google account, like work and personal" })).toHaveAttribute("aria-pressed", "true");
  await dialog.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ }).click();
  await expect(dialog.getByRole("button", { name: /Calendar files and feeds \(iCal\), for Thunderbird, Evolution/ })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("button", { name: "More than one Google account, like work and personal" })).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(seen.filter((m) => m === "POST")).toHaveLength(2);
});

test("a copy that doesn't sell Pro (the session check says so) shows no Pro entry, on a computer or a phone", async ({ browser }) => {
  for (const [viewport, touch] of [[VIEWPORTS.laptop, false], [VIEWPORTS.phone, true]] as const) {
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    const page = await ctx.newPage();
    // The real session answer, with the flag a copy with PRO_PREORDER off adds (the server tests cover the server side).
    let answered = false;
    await page.route("**/api/session", async (route) => {
      const res = await route.fetch();
      await route.fulfill({ status: res.status(), headers: { "cache-control": "no-store" }, json: { ...(await res.json()), noPro: true } });
      answered = true;
    });
    await signIn(page);
    // Without the answer the entry is hidden anyway, so the check below would prove nothing.
    await expect.poll(() => answered).toBe(true);
    if (touch) await page.getByRole("button", { name: "More" }).tap();
    else await openToolbarMore(page);
    await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Pro|Preorder/ })).toHaveCount(0);
    await ctx.close();
  }
});

test("on a phone: the question is in the More sheet", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: VIEWPORTS.phone, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  await signIn(page);
  await page.getByRole("button", { name: "More" }).tap();
  await page.getByRole("dialog", { name: "More" }).getByRole("button", { name: "Vote on Pro" }).tap();
  const sheet = page.getByRole("dialog", { name: "What should Pro do first?" });
  await sheet.getByRole("button", { name: "Apple and Outlook calendars" }).tap();
  await expect(sheet.getByRole("button", { name: "Apple and Outlook calendars" })).toHaveAttribute("aria-pressed", "true");
  await sheet.getByRole("button", { name: "Done" }).tap();
  await expect(sheet).toHaveCount(0);
  await ctx.close();
});

test("the home page names the planned Pro features, with no button and no price", async ({ page }) => {
  await page.goto("/");
  const pro = page.locator("section.pro");
  await expect(pro).toContainText("A paid upgrade, Pro, is planned.");
  await expect(pro).toContainText("more than one Google account");
  await expect(pro).toContainText("Apple and Outlook calendars");
  await expect(pro).toContainText("calendar files and feeds");
  await expect(pro).not.toContainText("poster");
  await expect(pro.locator("a.btn")).toHaveCount(0);
  await expect(pro.locator(".price")).toHaveCount(0);
});

test("with no preorder open: no thanks page, and the terms say no paid version is offered yet", async ({ request }) => {
  expect((await request.get("/pro/thanks?session_id=cs_test_a11YYufWQzNY63zpQ6QSNRQhkUpVph4WRmzW0zWJO2znZKdVujZ0N0S22u")).status()).toBe(404);
  const terms = await (await request.get("/terms")).text();
  expect(terms).toContain("If a paid version is offered");
  expect(terms).not.toContain("Stripe");
  expect(await (await request.get("/privacy")).text()).not.toContain("Stripe");
});

test("the vote refuses a browser that isn't signed in; the sitemap waits for the launch switch", async ({ request }) => {
  expect((await request.get("/api/pro-vote")).status()).toBe(401);
  const post = await request.post("/api/pro-vote", { headers: { "x-notjust-today": "1", origin: "http://localhost:8787", "content-type": "application/json" }, data: { choice: "ical" } });
  expect(post.status()).toBe(401);
  expect((await request.get("/sitemap.xml")).status()).toBe(404);
  expect(await (await request.get("/robots.txt")).text()).not.toContain("Sitemap");
});
