import { expect, type Page } from "@playwright/test";

export const FAKE_GOOGLE = "http://127.0.0.1:8790";
/** Every test runs on the same day: Thanksgiving 2026, noon in Los Angeles. */
export const TODAY = new Date("2026-11-26T12:00:00-08:00");

export const VIEWPORTS = {
  large4k: { width: 3840, height: 2160 },
  large: { width: 2560, height: 1440 },
  laptop: { width: 1440, height: 900 },
  laptopSmall: { width: 1280, height: 720 },
  /** A laptop window with the browser's bars taken off a taller screen. */
  laptopTall: { width: 1376, height: 964 },
  phone: { width: 390, height: 844 },
  phoneSmall: { width: 360, height: 740 },
} as const;

export async function control(path: string, body: unknown = {}): Promise<Record<string, any>> {
  const res = await fetch(`${FAKE_GOOGLE}/_control/${path}`, { method: "POST", body: JSON.stringify(body) });
  return res.json() as Promise<Record<string, any>>;
}

export async function googleState(): Promise<Record<string, any>> {
  return (await fetch(`${FAKE_GOOGLE}/_control/state`)).json() as Promise<Record<string, any>>;
}

export async function resetGoogle() {
  await control("reset");
}

/** Opens the app on TODAY and signs in through the stand-in Google's consent screen. */
export async function signIn(page: Page, user = "test@example.com", opts: { clock?: boolean } = {}) {
  if (process.env.DEBUG_E2E) {
    page.on("requestfailed", (r) => console.log("FAILED", r.url(), r.failure()?.errorText));
    page.on("response", (r) => { if (r.status() >= 400) console.log("HTTP", r.status(), r.url()); });
    page.on("console", (m) => console.log("CONSOLE", m.type(), m.text()));
  }
  if (opts.clock !== false) await page.clock.install({ time: TODAY });
  await page.goto("/");
  await page.getByRole("link", { name: "Connect Google Calendar" }).click();
  await expect(page).toHaveURL(/127\.0\.0\.1:8790\/o\/oauth2\/v2\/auth/);
  await page.getByRole("button", { name: `Allow as ${user}` }).click();
  // The default Worker (8787), the one with the Pro preorder open (8788, pro-preorder.spec.ts), or the pass-through to
  // the default one that can lose its connection (8789, offline.spec.ts).
  await expect(page).toHaveURL(/^http:\/\/localhost:878[789]\/$/);
  await waitForYear(page);
}

export async function waitForYear(page: Page) {
  await expect(page.locator(".row, .ph-month").first()).toBeVisible();
  await expect(page.locator(".updated").first()).toHaveText("Updated just now", { timeout: 15_000 });
}

/** The drawn pieces of a block, by its title: first and last date of each piece. */
export async function pieces(page: Page, title: string): Promise<{ first: string; last: string; calendar: string }[]> {
  return page.locator(".block, .ph-block").evaluateAll(
    (els, t) =>
      els
        .filter((el) => (el.getAttribute("aria-label") ?? "").startsWith(`${t}.`))
        .map((el) => ({ first: el.getAttribute("data-first")!, last: el.getAttribute("data-last")!, calendar: el.getAttribute("data-calendar")! })),
    title,
  );
}

export function block(page: Page, title: string) {
  return page.locator(`.block[aria-label^="${title}."], .ph-block[aria-label^="${title}."]`);
}

export async function boxesInViewport(page: Page, selector: string) {
  return page.locator(selector).evaluateAll((els) => {
    const vw = innerWidth;
    const vh = innerHeight;
    let inside = 0;
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.top >= -0.5 && r.left >= -0.5 && r.bottom <= vh + 0.5 && r.right <= vw + 0.5) inside++;
    }
    return { total: els.length, inside };
  });
}

export async function noPageScroll(page: Page) {
  const s = await page.evaluate(() => ({
    x: document.documentElement.scrollWidth > innerWidth,
    y: document.documentElement.scrollHeight > innerHeight,
  }));
  expect(s).toEqual({ x: false, y: false });
}

/** Opens the desktop toolbar's "More" menu (there at every desktop width) if it is closed; below 1565 px it also holds the single-day switch, the update status, Pro and Disconnect. */
export async function openToolbarMore(page: Page) {
  const b = page.locator(".more-btn");
  // Wait for the year screen first: right after a navigation the button isn't there yet, and opening nothing would pass silently.
  await b.waitFor({ state: "attached" });
  if ((await b.isVisible()) && (await b.getAttribute("aria-expanded")) !== "true") await b.click();
}

/** A layout setting's button in the More menu: "Horizontal", "Vertical", "Weekdays" or "Dates" (found even while the menu is closed). */
export function layoutButton(page: Page, name: string) {
  return page.locator(".more-menu .seg").getByRole("button", { name, exact: true, includeHidden: true });
}

/** Presses layout settings in the More menu, in order, then closes the menu. */
export async function setLayout(page: Page, ...names: string[]) {
  const b = page.locator(".more-btn");
  await b.waitFor({ state: "attached" });
  if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
  for (const name of names) await layoutButton(page, name).click();
  await page.keyboard.press("Escape");
}
