// The desktop toolbar's "More" menu. At every width it holds
// the two layout settings, Horizontal or Vertical and Weekdays or Dates, then About, and ends with Disconnect. From 1565 px up, where
// the logo shows its name, the single-day switch, the update status and the Pro entry sit in the toolbar; below that they
// join the menu, so the toolbar stays on one line, in its own type size, down to the phone layout (700 px).
import { expect, test, type Page } from "@playwright/test";
import { resetGoogle, signIn } from "./helpers";

test.beforeEach(resetGoogle);

const NARROW = [
  { width: 1564, height: 900 },
  { width: 1085, height: 1050 },
  { width: 1000, height: 800 },
  { width: 900, height: 700 },
  { width: 700, height: 800 },
];
const WIDE = [
  { width: 1565, height: 900 },
  { width: 1800, height: 900 },
];

const bar = (page: Page) => page.locator(".bar");
const more = (page: Page) => page.getByRole("button", { name: "More", exact: true });
const menu = (page: Page) => page.locator(".more-menu");

/** Every toolbar control that is on screen sits on one line (same vertical center, within a pixel or two). */
async function oneLine(page: Page) {
  const r = await page.evaluate(() => {
    const b = document.querySelector<HTMLElement>(".bar")!;
    const menuEl = b.querySelector(".more-menu")!;
    const els = [...b.querySelectorAll<HTMLElement>("button, label, h1, .updated")].filter((e) => !menuEl.contains(e) && e.getBoundingClientRect().width > 0);
    const mids = els.map((e) => { const x = e.getBoundingClientRect(); return (x.top + x.bottom) / 2; });
    const vw = document.documentElement.clientWidth;
    return { spread: Math.max(...mids) - Math.min(...mids), right: Math.max(...els.map((e) => e.getBoundingClientRect().right)), vw, n: els.length };
  });
  expect(r.spread, "the toolbar wraps onto a second line").toBeLessThan(3);
  expect(r.right, "a toolbar control runs past the window").toBeLessThanOrEqual(r.vw + 0.5);
}

for (const size of NARROW) {
  test(`below 1565 px (${size.width}x${size.height}): the four items are in the More menu and the toolbar is one line`, async ({ page }) => {
    await signIn(page);
    await page.setViewportSize(size);
    await page.getByRole("button", { name: "Next 12 months" }).click(); // the longest title: "Dec 2026 to Nov 2027"
    await expect(page.locator(".year")).toContainText("to");
    await oneLine(page);
    await expect(page.getByRole("button", { name: "Calendars" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Next year" })).toBeVisible();
    await expect(more(page)).toHaveAttribute("aria-haspopup", "dialog");
    await expect(more(page)).toHaveAttribute("aria-expanded", "false");
    for (const name of ["Disconnect", "Vote on Pro"]) await expect(page.getByRole("button", { name })).toBeHidden();
    await expect(page.getByRole("switch", { name: "Single-day events" })).toBeHidden();
    await expect(page.locator(".bar .updated")).toBeHidden();

    await more(page).click();
    await expect(more(page)).toHaveAttribute("aria-expanded", "true");
    for (const name of ["Orientation", "Alignment"]) await expect(menu(page).getByRole("group", { name })).toBeVisible();
    // The button says it opens a dialog, and the menu is one, named as the button is.
    await expect(page.getByRole("dialog", { name: "More" })).toBeVisible();
    await expect(page.getByRole("switch", { name: "Single-day events" })).toBeAttached();
    await expect(page.locator(".more-menu .updated")).toHaveText("Updated just now");
    for (const name of ["Disconnect", "Vote on Pro"]) await expect(menu(page).getByRole("button", { name })).toBeVisible();
    const box = await menu(page).boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(size.width);

    // The switch toggles the single-day events.
    await expect(page.locator(".block.single")).toHaveCount(0);
    await menu(page).locator(".inline-switch").click();
    await expect(page.locator(".block.single").first()).toBeVisible();
    await menu(page).locator(".inline-switch").click();
    await expect(page.locator(".block.single")).toHaveCount(0);

    // Pro opens its panel from the menu, and the menu closes.
    await menu(page).getByRole("button", { name: "Vote on Pro" }).click();
    await expect(page.getByRole("dialog", { name: "What should Pro do first?" })).toBeVisible();
    await expect(more(page)).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "What should Pro do first?" })).toHaveCount(0);

    // Disconnect asks first; Cancel leaves everything as it was.
    await more(page).click();
    await menu(page).getByRole("button", { name: "Disconnect" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Disconnect" });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
    await more(page).click();
    await menu(page).getByRole("button", { name: "Disconnect" }).click();
    await confirm.getByRole("button", { name: "Disconnect" }).click();
    await expect(page.getByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
  });
}

for (const size of WIDE) {
  test(`from 1565 px up (${size.width}x${size.height}): three items are in the toolbar, on one line, and the More menu holds the layout settings and Disconnect`, async ({ page }) => {
    await signIn(page);
    await page.setViewportSize(size);
    await more(page).click();
    for (const name of ["Orientation", "Alignment"]) await expect(menu(page).getByRole("group", { name })).toBeVisible();
    // Disconnect is the menu's last item; the other three are not in it.
    await expect(menu(page).locator("button").last()).toHaveText("Disconnect");
    await expect(menu(page).locator(".inline-switch, .updated")).toHaveCount(0);
    await expect(menu(page).getByRole("button", { name: "Vote on Pro" })).toHaveCount(0);
    // It still asks first; Cancel leaves everything as it was.
    await menu(page).getByRole("button", { name: "Disconnect" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Disconnect" });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(menu(page).getByRole("button", { name: "Disconnect" })).toBeHidden();
    await expect(bar(page).getByRole("button", { name: "Vote on Pro" })).toBeVisible();
    await expect(bar(page).getByRole("button", { name: "Disconnect" })).toBeHidden();
    await expect(bar(page).getByRole("switch", { name: "Single-day events" })).toBeAttached();
    await expect(bar(page).locator(".inline-switch")).toBeVisible();
    await expect(bar(page).locator(".updated")).toBeVisible();
    await expect(page.locator(".brand .wordmark")).toBeVisible();
    await oneLine(page);
  });
}

test("the logo shows its name at the same width the three items move into the toolbar", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1564, height: 900 });
  await expect(page.locator(".brand .wordmark")).toBeHidden();
  await expect(bar(page).getByRole("button", { name: "Vote on Pro" })).toBeHidden();
  await page.setViewportSize({ width: 1565, height: 900 });
  await expect(page.locator(".brand .wordmark")).toBeVisible();
  await expect(bar(page).getByRole("button", { name: "Vote on Pro" })).toBeVisible();
  await expect(bar(page).getByRole("button", { name: "Disconnect" })).toBeHidden();
  await expect(more(page)).toBeVisible();
});

test("keyboard: Enter opens, Tab reaches the layout settings, the switch, Pro, About and Disconnect, Escape closes and focus returns; so does a click outside", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1085, height: 1050 });
  await more(page).focus();
  await page.keyboard.press("Enter");
  await expect(more(page)).toHaveAttribute("aria-expanded", "true");
  for (const name of ["Horizontal", "Vertical", "Weekdays", "Dates"]) {
    await page.keyboard.press("Tab");
    await expect(menu(page).getByRole("button", { name, exact: true })).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(page.getByRole("switch", { name: "Single-day events" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(page.locator(".block.single").first()).toBeVisible();
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await expect(menu(page).getByRole("button", { name: "Vote on Pro" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(menu(page).getByRole("button", { name: "About" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(menu(page).getByRole("button", { name: "Disconnect" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(more(page)).toHaveAttribute("aria-expanded", "false");
  await expect(menu(page).getByRole("button", { name: "Disconnect" })).toBeHidden();
  await expect(more(page)).toBeFocused();

  await more(page).click();
  await expect(more(page)).toHaveAttribute("aria-expanded", "true");
  await page.mouse.click(300, 700); // empty part of the year grid's month column
  await expect(more(page)).toHaveAttribute("aria-expanded", "false");
  await expect(more(page)).toBeFocused();
  // Clicking another control closes it without taking that control's focus.
  await more(page).click();
  await page.getByRole("button", { name: "Next year" }).click();
  await expect(more(page)).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: "Next year" })).toBeFocused();
});

test("from 1565 px, where the update status sits in the toolbar, a failed refresh shows there and not on the More button", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1700, height: 900 });
  await page.route("**/api/changes*", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
  await page.clock.fastForward("05:10");
  await expect(bar(page).locator(".updated")).toHaveText("Couldn't update");
  await expect(page.locator(".more-btn .dot")).toHaveCount(0);
  await expect(more(page)).toBeVisible();
  // Narrowed so the status moves into the menu, the button says so.
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.locator(".more-btn .dot")).toBeVisible();
  await expect(page.getByRole("button", { name: "More, couldn't update" })).toBeVisible();
});

test("a failed refresh shows on the More button and in the menu", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1085, height: 1050 });
  await expect(page.locator(".more-btn .dot")).toHaveCount(0);
  await page.route("**/api/changes*", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
  await page.clock.fastForward("05:10");
  await expect(page.locator(".more-btn .dot")).toBeVisible();
  await expect(page.getByRole("button", { name: "More, couldn't update" })).toBeVisible();
  await page.getByRole("button", { name: "More, couldn't update" }).click();
  await expect(page.locator(".more-menu .updated")).toHaveText("Couldn't update");
});

test("opening and closing the menu, and a refresh with it open, move nothing at 1085x1050", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1085, height: 1050 });
  await expect(page.locator(".row")).toHaveCount(12);
  await page.evaluate(() => {
    (window as any).__shift = 0;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as any[]) {
        if (e.hadRecentInput) continue;
        const sources = (e.sources ?? []) as any[];
        if (sources.length && sources.every((x) => x.node?.nodeType === 3 && (x.node.parentElement as Element)?.classList.contains("updated"))) continue;
        (window as any).__shift += e.value;
      }
    }).observe({ type: "layout-shift" });
  });
  const boxes = () =>
    page.evaluate(() => {
      const rect = (el: Element | null | undefined) => {
        const b = el!.getBoundingClientRect();
        return [b.x, b.y, b.width, b.height].map((n) => Math.round(n * 100) / 100);
      };
      return {
        grid: rect(document.querySelector(".grid")),
        toolbar: rect(document.querySelector(".bar")),
        header: rect(document.querySelector(".colhead")),
        cell: rect(document.querySelectorAll(".row")[5].querySelectorAll(".cell")[15]),
        bar: [...document.querySelectorAll(".bar > * button, .bar > * .seg, .bar h1")].filter((e) => !e.closest(".more-menu")).map(rect),
        scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
      };
    });
  const before = await boxes();
  await more(page).click();
  await expect(menu(page).getByRole("button", { name: "Disconnect" })).toBeVisible();
  expect(await boxes()).toEqual(before);
  // A refresh while the menu is open, held back so "Loading events" is on screen inside it.
  await page.route("**/api/changes*", async (route) => {
    await new Promise((res) => setTimeout(res, 1200));
    await route.continue();
  });
  await page.clock.fastForward("05:10");
  await expect(page.locator(".more-menu .updated")).toHaveText("Loading events");
  expect(await boxes()).toEqual(before);
  await expect(page.locator(".more-menu .updated")).toHaveText("Updated just now", { timeout: 15_000 });
  expect(await boxes()).toEqual(before);
  await page.keyboard.press("Escape");
  await expect(menu(page).getByRole("button", { name: "Disconnect" })).toBeHidden();
  expect(await boxes()).toEqual(before);
  expect(await page.evaluate(() => (window as any).__shift)).toBe(0);
});
