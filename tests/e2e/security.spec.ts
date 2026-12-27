// Security in the browser: the content security policy holds with no violations, text from a
// calendar is shown as text, the session cookie is out of reach of page scripts, and pages carry
// the standard headers.
import { expect, test } from "@playwright/test";
import { control, resetGoogle, signIn, VIEWPORTS } from "./helpers";
import { APP_NAME } from "../../src/brand";

test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.large });

test("a calendar event's title can't run code on the screen", async ({ page }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await control("add", { calendar: "travel", title: '<img src=x onerror="alert(1)"><script>alert(2)</script>', start: "2026-12-18T18:00", end: "2026-12-21T09:00" });
  await signIn(page);
  const b = page.locator('.block[aria-label^="<img"]');
  await expect(b).toHaveCount(1);
  await expect(b.locator(".btitle")).toHaveText('<img src=x onerror="alert(1)"><script>alert(2)</script>');
  expect(await page.locator(".grid img, .grid script").count()).toBe(0);
  await b.click();
  await expect(page.getByRole("dialog", { name: "Details" })).toContainText("<script>");
  expect(dialogs).toEqual([]);
});

test("the page runs with no content security policy violations and no console errors", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  page.on("pageerror", (e) => problems.push(e.message));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`));
  });
  await signIn(page);
  await page.getByRole("button", { name: "Next year" }).click();
  await page.locator(".block").first().click();
  await page.keyboard.press("Escape");
  expect(problems).toEqual([]);
});

test("the main page and the API carry the security headers", async ({ page }) => {
  await signIn(page);
  for (const path of ["/", "/api/session", "/nowhere", "/manifest.webmanifest"]) {
    const res = await page.request.get(path);
    const h = res.headers();
    expect(h["content-security-policy"], path).toContain("default-src 'none'");
    expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(h["content-security-policy"]).not.toContain("unsafe-inline");
    expect(h["strict-transport-security"]).toContain("max-age=");
    expect(h["referrer-policy"]).toBe("no-referrer");
    expect(h["permissions-policy"]).toContain("geolocation=()");
    expect(h["x-robots-tag"]).toContain("noindex");
  }
  expect(await (await page.request.get("/robots.txt")).text()).toContain("Disallow: /");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
});

test("the privacy page is public, plain, and carries the security headers", async ({ page }) => {
  const res = await page.request.get("/privacy");
  expect(res.status()).toBe(200);
  const h = res.headers();
  expect(h["content-type"]).toContain("text/html");
  expect(h["content-security-policy"]).toContain("default-src 'none'");
  expect(h["content-security-policy"]).not.toContain("unsafe-inline");
  expect(h["x-robots-tag"]).toContain("noindex");
  const body = await res.text();
  expect(body).toContain("calendar.events.readonly");
  expect(body).toContain("Test Operator");
  expect(body).toContain("privacy@example.test");
  await page.goto("/privacy");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
  await expect(page.getByRole("heading", { name: "Privacy" })).toBeVisible();
  await page.getByRole("link", { name: `Back to ${APP_NAME}` }).click();
  await expect(page.getByRole("link", { name: "Privacy", exact: true })).toHaveAttribute("href", "/privacy");
});

test("another site can't make the browser disconnect", async ({ page }) => {
  await signIn(page);
  // A cross-site form post: the browser sends no SameSite=Lax cookie with it, and the server wants its own header and origin.
  const res = await page.request.post("/auth/disconnect", { headers: { origin: "https://evil.example" } });
  expect(res.status()).toBe(403);
  expect(await (await page.request.get("/api/session")).json()).toEqual({ connected: true });
});

test("a failed sign-in shows a plain page", async ({ page }) => {
  await page.goto("/auth/callback?code=made-up&state=made-up");
  await expect(page.getByRole("heading", { name: "Sign-in didn't finish" })).toBeVisible();
  await expect(page.getByRole("link", { name: `Back to ${APP_NAME}` })).toBeVisible();
  await page.goto("/");
  await page.getByRole("link", { name: "Connect Google Calendar" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("heading", { name: "Not connected" })).toBeVisible();
});

test("the signed-out home page: no script, no policy violations, the sample year loads, Connect starts sign-in", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  page.on("pageerror", (e) => problems.push(e.message));
  const res = await page.goto("/");
  expect(res!.headers()["content-security-policy"]).toContain("default-src 'none'");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The whole year on one screen");
  await expect(page.getByRole("link", { name: APP_NAME }).first()).toHaveAttribute("href", "/");
  expect(await page.locator("script").evaluateAll((l) => l.map((s) => s.getAttribute("src")))).toEqual(["/home.js"]);
  const img = page.locator(".sample img");
  await expect(img).toBeVisible();
  expect(await img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  await expect(page.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "/terms");
  await expect(page.getByText("A paid upgrade, Pro, is planned.")).toBeVisible();
  await page.goto("/terms");
  await expect(page.getByRole("heading", { name: "Terms", level: 1 })).toBeVisible();
  expect(problems).toEqual([]);
  await page.goto("/");
  await page.getByRole("link", { name: "Connect Google Calendar" }).click();
  await expect(page).toHaveURL(/127\.0\.0\.1:8790\/o\/oauth2\/v2\/auth/);
});
