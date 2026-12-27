// The computer's two layout settings, both in the toolbar's More menu: Horizontal or
// Vertical, and Weekdays or Dates. Horizontal is months as rows; Vertical draws the phone's months-as-columns component
// twelve across, by date (days 1 to 31 down, the day numbers in the gutter) or by weekday (37 rows, each month starting
// beside its weekday so weekends line up as bands across the year; weekday letters in the gutter, day numbers in the
// cells). The months share the window's width down to 96 px each (threshold X); below that they keep that width and
// scroll sideways freely, opening with today's month in view. Under 700 px wide (threshold Y) the phone layout takes
// over as before, with neither setting offered. Kept on the device under two keys: "njt.columns" holds only the
// alignment ("weekday" or "date", which every build reads), and "njt.vertical" the orientation.
import { expect, test, type Page } from "@playwright/test";
import { block, layoutButton, noPageScroll, openToolbarMore, resetGoogle, setLayout, signIn } from "./helpers";

test.beforeEach(resetGoogle);

const ALIGNMENTS = ["Dates", "Weekdays"] as const;

async function vertical(page: Page, alignment: (typeof ALIGNMENTS)[number] = "Dates") {
  await setLayout(page, "Vertical", alignment);
  await expect(page.locator(".desk .ph-month")).toHaveCount(12);
  await expect(page.locator(".row")).toHaveCount(0);
}

/** The calendar area's sideways room, each month's width, and how far January's days sit from their gutter labels. */
async function geometry(page: Page) {
  return page.evaluate(() => {
    const body = document.querySelector<HTMLElement>(".cols")!;
    const months = [...document.querySelectorAll<HTMLElement>(".cols .ph-month")].map((m) => m.getBoundingClientRect());
    const gutter = [...document.querySelectorAll<HTMLElement>(".cols .ph-gutter-days span")].map((e) => e.getBoundingClientRect());
    const jan = [...document.querySelectorAll<HTMLElement>(".cols .ph-month")[0].querySelectorAll<HTMLElement>(".ph-cell")];
    const mid = (r: DOMRect) => r.top + r.height / 2;
    return {
      scrolls: body.scrollWidth > body.clientWidth + 1,
      widths: months.map((r) => Math.round(r.width * 10) / 10),
      rows: gutter.length,
      // Each day against the gutter label of its own grid row.
      misalign: Math.max(...jan.map((c) => Math.abs(mid(c.getBoundingClientRect()) - mid(gutter[parseInt(c.style.gridRow) - 1])))),
      bodyRight: body.getBoundingClientRect().right,
      lastRight: months[11].right,
    };
  });
}

async function barShape(page: Page) {
  return page.locator(".bar").evaluate((b) => {
    const r = b.getBoundingClientRect();
    return { height: Math.round(r.height), controls: [...b.querySelectorAll("button, label")].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.textContent?.trim() || e.getAttribute("aria-label")) };
  });
}

for (const alignment of ALIGNMENTS) {
  for (const size of [{ width: 1440, height: 900 }, { width: 2560, height: 1440 }, { width: 1280, height: 720 }]) {
    test(`vertical by ${alignment}: a wide window shows the whole year as twelve columns with no sideways scroll: ${size.width}x${size.height}`, async ({ page }) => {
      await signIn(page);
      await page.setViewportSize(size);
      const before = await barShape(page);
      await vertical(page, alignment);
      // The toolbar is the rows' toolbar: same controls, same height.
      expect(await barShape(page)).toEqual(before);
      const g = await geometry(page);
      expect(g.scrolls).toBe(false);
      expect(g.rows).toBe(alignment === "Dates" ? 31 : 37);
      expect(g.lastRight).toBeLessThanOrEqual(g.bodyRight + 0.5);
      expect(Math.min(...g.widths)).toBeGreaterThan(96);
      expect(g.misalign).toBeLessThan(1.5); // as on the phone (phone-chip-text.spec.ts): the month's bottom rule shares out a pixel
      await noPageScroll(page);
      expect(await page.locator(".cols").evaluate((el) => el.scrollLeft)).toBe(0);
      for (const m of ["Jan 2026", "Jun 2026", "Dec 2026"]) await expect(page.locator(`.ph-month[aria-label="${m}"] .ph-mhead`)).toBeInViewport();
      await expect(page.locator('.cols .ph-cell.today[data-date="2026-11-26"]')).toHaveCount(1);
    });
  }

  for (const size of [{ width: 1100, height: 800 }, { width: 900, height: 700 }, { width: 700, height: 800 }]) {
    test(`vertical by ${alignment}: between the phone width and twelve 96 px months the columns keep their width and scroll sideways: ${size.width}x${size.height}`, async ({ page }) => {
      await signIn(page);
      await page.setViewportSize(size);
      const before = await barShape(page);
      await vertical(page, alignment);
      expect(await barShape(page)).toEqual(before);
      const g = await geometry(page);
      expect(g.scrolls).toBe(true);
      for (const w of g.widths) expect(Math.abs(w - 96)).toBeLessThan(0.6);
      await noPageScroll(page);
      // Free scroll: any position holds (no snapping to whole months), and the far end brings December fully into view.
      await page.locator(".cols").evaluate((el) => el.scrollTo({ left: 37, behavior: "instant" }));
      await page.waitForTimeout(400);
      expect(await page.locator(".cols").evaluate((el) => el.scrollLeft)).toBe(37);
      await page.locator(".cols").evaluate((el) => el.scrollTo({ left: el.scrollWidth, behavior: "instant" }));
      await expect(page.locator('.ph-month[aria-label="Dec 2026"]')).toBeInViewport({ ratio: 0.99 });
      // The gutter stays pinned at the left, level with the days.
      const after = await page.evaluate(() => {
        const gutter = document.querySelector<HTMLElement>(".cols .ph-gutter")!.getBoundingClientRect();
        const body = document.querySelector<HTMLElement>(".cols")!.getBoundingClientRect();
        const n = [...document.querySelectorAll<HTMLElement>(".cols .ph-gutter-days span")].map((e) => e.getBoundingClientRect());
        const dec = [...document.querySelector<HTMLElement>('.ph-month[aria-label="Dec 2026"]')!.querySelectorAll<HTMLElement>(".ph-cell")];
        const mid = (r: DOMRect) => r.top + r.height / 2;
        return { gutterLeft: gutter.left - body.left, misalign: Math.max(...dec.map((c) => Math.abs(mid(c.getBoundingClientRect()) - mid(n[parseInt(c.style.gridRow) - 1])))) };
      });
      expect(Math.abs(after.gutterLeft)).toBeLessThan(1);
      expect(after.misalign).toBeLessThan(1.5);
    });
  }
}

test("with today mid-year the month before it sits at the left edge, right beside the day numbers", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-06-15T12:00:00-07:00") });
  await signIn(page, "test@example.com", { clock: false });
  // Narrow enough that the year can scroll that far (at 1000 px only about two months are off screen).
  await page.setViewportSize({ width: 700, height: 800 });
  await vertical(page, "Dates");
  const r = await page.locator(".cols").evaluate((el) => {
    const gutterRight = el.querySelector<HTMLElement>(".ph-gutter")!.getBoundingClientRect().right;
    const at = (label: string) => el.querySelector<HTMLElement>(`.ph-month[aria-label="${label}"]`)!.getBoundingClientRect();
    return { may: at("May 2026").left - gutterRight, june: [at("Jun 2026").left - gutterRight, el.getBoundingClientRect().right - at("Jun 2026").right] };
  });
  expect(Math.abs(r.may), "May at the left edge").toBeLessThan(1.5);
  expect(r.june[0]).toBeGreaterThan(0);
  expect(r.june[1]).toBeGreaterThan(0);
});

test("by weekday, the gutter carries weekday letters, the cells their day numbers, and every day sits on its weekday's row, in 2026, 2027, leap-year 2028 and the next twelve months", async ({ page }) => {
  await signIn(page);
  await vertical(page, "Weekdays");
  const check = () => page.evaluate(() => {
    const letters = [...document.querySelectorAll<HTMLElement>(".cols .ph-gutter-days span")].map((e) => e.textContent);
    const off: string[] = [];
    for (const c of document.querySelectorAll<HTMLElement>(".cols .ph-cell")) {
      const d = new Date(`${c.dataset.date}T12:00:00Z`);
      const row = parseInt(c.style.gridRow) - 1;
      if (letters[row] !== "SMTWTFS"[d.getUTCDay()]) off.push(c.dataset.date!);
      if (c.textContent !== String(d.getUTCDate())) off.push(`${c.dataset.date} shows ${c.textContent}`);
    }
    return { first: letters.slice(0, 7).join(""), n: letters.length, days: document.querySelectorAll(".cols .ph-cell").length, off };
  });
  expect(await check()).toEqual({ first: "MTWTFSS", n: 37, days: 365, off: [] });
  await page.getByRole("button", { name: "Next year" }).click();
  await expect(page.locator(".cols .ph-month").first()).toHaveAttribute("aria-label", "Jan 2027");
  expect(await check()).toEqual({ first: "MTWTFSS", n: 37, days: 365, off: [] });
  await page.getByRole("button", { name: "Next year" }).click();
  await expect(page.locator(".cols .ph-month").first()).toHaveAttribute("aria-label", "Jan 2028");
  expect(await check()).toEqual({ first: "MTWTFSS", n: 37, days: 366, off: [] });
  await page.getByRole("button", { name: "Next 12 months" }).click();
  await expect(page.locator(".cols .ph-month").first()).toHaveAttribute("aria-label", "Nov 2026");
  expect(await check()).toEqual({ first: "MTWTFSS", n: 37, days: 365, off: [] });
});

test("vertical opens with today's month in view when the months are wider than the window, and nothing else moves the scroll", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1000, height: 800 });
  await vertical(page, "Dates");
  const view = () =>
    page.locator(".cols").evaluate((el) => {
      const box = el.getBoundingClientRect();
      const at = (label: string) => el.querySelector<HTMLElement>(`.ph-month[aria-label="${label}"]`)!.getBoundingClientRect();
      const gutterRight = el.querySelector<HTMLElement>(".ph-gutter")!.getBoundingClientRect().right;
      return { scrollLeft: el.scrollLeft, nov: [at("Nov 2026").left - gutterRight, box.right - at("Nov 2026").right] };
    });
  // Switched on by the person: today's month (November) is whole and in view, with the month before it at the left edge
  // unless the end of the year comes first.
  let v = await view();
  expect(v.scrollLeft).toBeGreaterThan(0);
  expect(v.nov[0]).toBeGreaterThanOrEqual(-0.5);
  expect(v.nov[1]).toBeGreaterThanOrEqual(-0.5);
  // Opening the app again does the same.
  await page.reload();
  await expect(page.locator(".desk .ph-month")).toHaveCount(12);
  v = await view();
  expect(v.nov[0]).toBeGreaterThanOrEqual(-0.5);
  expect(v.nov[1]).toBeGreaterThanOrEqual(-0.5);
  // Scrolled back to January, a year change, the next twelve months, the alignment and a refresh all leave it there.
  await page.locator(".cols").evaluate((el) => el.scrollTo({ left: 0, behavior: "instant" }));
  await page.getByRole("button", { name: "Next year" }).click();
  await page.getByRole("button", { name: "Previous year" }).click();
  await page.getByRole("button", { name: "Next 12 months" }).click();
  await page.getByRole("button", { name: "Calendar year" }).click();
  await setLayout(page, "Weekdays");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(300);
  expect(await page.locator(".cols").evaluate((el) => el.scrollLeft)).toBe(0);
  // A trip through the phone width draws the columns anew: they do not jump back to today (they start at January).
  await page.locator(".cols").evaluate((el) => el.scrollTo({ left: 50, behavior: "instant" }));
  await page.setViewportSize({ width: 650, height: 800 });
  await expect(page.locator(".ph")).toBeVisible();
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(page.locator(".desk .ph-month")).toHaveCount(12);
  expect(await page.locator(".cols").evaluate((el) => el.scrollLeft)).toBe(0);
  // Switched on in a year without today, it opens at January.
  await setLayout(page, "Horizontal");
  await page.getByRole("button", { name: "Next year" }).click();
  await setLayout(page, "Vertical");
  await expect(page.locator(".desk .ph-month").first()).toHaveAttribute("aria-label", "Jan 2027");
  expect(await page.locator(".cols").evaluate((el) => el.scrollLeft)).toBe(0);
});

for (const alignment of ALIGNMENTS) {
  for (const size of [{ width: 1280, height: 560 }, { width: 1000, height: 520 }]) {
    test(`vertical by ${alignment}: in a short window the month names stay at the top when the days scroll, as the rows' header does: ${size.width}x${size.height}`, async ({ page }) => {
      await signIn(page);
      await page.setViewportSize(size);
      await vertical(page, alignment);
      const r = await page.locator(".cols").evaluate(async (el) => {
        el.scrollTo({ top: el.scrollHeight, left: el.scrollWidth, behavior: "instant" });
        await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
        const top = el.getBoundingClientRect().top;
        const heads = [...el.querySelectorAll<HTMLElement>(".ph-month .ph-mhead")].map((h) => h.getBoundingClientRect());
        const dec = heads[11];
        const corner = el.querySelector<HTMLElement>(".ph-gutter .ph-mhead")!.getBoundingClientRect();
        const hit = (x: number, y: number) => document.elementFromPoint(x, y);
        return {
          scrolledDown: el.scrollTop,
          scrolledSide: el.scrollLeft,
          headTops: heads.map((h) => Math.round(h.top - top)),
          // What is drawn at the corner above the gutter, and in the middle of December's name.
          corner: hit(corner.left + corner.width / 2, corner.top + corner.height / 2)?.closest(".ph-gutter") !== null,
          decName: hit(dec.left + dec.width / 2, dec.top + dec.height / 2)?.closest(".ph-mhead")?.textContent ?? null,
        };
      });
      expect(r.scrolledDown, "the window is short enough to scroll the days").toBeGreaterThan(0);
      if (size.width < 1192) expect(r.scrolledSide).toBeGreaterThan(0);
      for (const t of r.headTops) expect(Math.abs(t), "a month name left the top").toBeLessThan(1.5);
      expect(r.corner, "something shows through the corner above the gutter").toBe(true);
      expect(r.decName).toContain("Dec");
    });
  }
}

test("at the phone width the phone layout takes over exactly as before, and neither setting is offered", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 700, height: 800 });
  await vertical(page, "Weekdays");
  await page.setViewportSize({ width: 699, height: 800 });
  await expect(page.locator(".ph")).toBeVisible();
  await expect(page.locator(".desk")).toHaveCount(0);
  await expect(page.locator(".cols")).toHaveCount(0);
  // The phone's months run by date whatever the computer's setting.
  await expect(page.locator(".ph-gutter-days span")).toHaveCount(31);
  for (const name of ["Orientation", "Alignment"]) await expect(page.getByRole("group", { name })).toHaveCount(0);
  await page.getByRole("button", { name: "More", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "More" });
  await expect(sheet.getByRole("switch")).toHaveCount(1);
  await expect(sheet.getByRole("button", { name: "Vertical" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 700, height: 800 });
  await expect(page.locator(".desk .ph-month")).toHaveCount(12);
  await expect(page.locator(".cols .ph-gutter-days span")).toHaveCount(37);
});

test("the settings are remembered on the device, open with no flash of rows, and Horizontal brings the rows back in the same alignment", async ({ page }) => {
  await signIn(page);
  await expect(layoutButton(page, "Horizontal")).toHaveAttribute("aria-pressed", "true");
  await expect(layoutButton(page, "Weekdays")).toHaveAttribute("aria-pressed", "true");
  const stored = () => page.evaluate(() => [localStorage.getItem("njt.columns"), localStorage.getItem("njt.vertical")]);
  await vertical(page, "Dates");
  expect(await stored()).toEqual(['"date"', "true"]);
  await setLayout(page, "Weekdays");
  expect(await stored()).toEqual(['"weekday"', "true"]);

  // Record every month row ever put in the page while the app opens again.
  await page.addInitScript(() => {
    (window as unknown as { rowsSeen: number }).rowsSeen = 0;
    new MutationObserver(() => {
      if (document.querySelector(".row")) (window as unknown as { rowsSeen: number }).rowsSeen++;
    }).observe(document, { childList: true, subtree: true });
  });
  await page.reload();
  await expect(page.locator(".desk .ph-month")).toHaveCount(12);
  await expect(page.locator(".cols .ph-gutter-days span")).toHaveCount(37);
  expect(await page.evaluate(() => (window as unknown as { rowsSeen: number }).rowsSeen)).toBe(0);
  for (const [name, on] of [["Horizontal", "false"], ["Vertical", "true"], ["Weekdays", "true"], ["Dates", "false"]]) await expect(layoutButton(page, name)).toHaveAttribute("aria-pressed", on);

  await setLayout(page, "Horizontal");
  await expect(page.locator(".row")).toHaveCount(12);
  await expect(page.locator(".colhead")).toBeVisible(); // rows by weekday
  await setLayout(page, "Dates");
  await expect(page.locator(".row .cell .wd").first()).toBeVisible(); // rows by date
  expect(await stored()).toEqual(['"date"', "false"]);
});

test("stored values: the alignment key keeps only what every build reads, the orientation has its own key, and stale or odd values fall back", async ({ page }) => {
  await signIn(page);
  const open = async (columns: string | null, vertical: string | null) => {
    await page.evaluate(([c, v]) => {
      for (const [k, x] of [["njt.columns", c], ["njt.vertical", v]] as const) {
        if (x === null) localStorage.removeItem(k);
        else localStorage.setItem(k, x);
      }
      localStorage.setItem("njt.phoneLayout", "true");
    }, [columns, vertical]);
    await page.reload();
    await expect(page.locator(".desk .row, .desk .ph-month").first()).toBeVisible();
    return page.evaluate(() => ({
      vertical: document.querySelectorAll(".desk .ph-month").length === 12,
      byDate: document.querySelector(".colhead") === null && document.querySelectorAll(".cols .ph-gutter-days span").length !== 37,
    }));
  };
  expect(await open('"weekday"', null)).toEqual({ vertical: false, byDate: false });
  expect(await open('"date"', null)).toEqual({ vertical: false, byDate: true });
  expect(await open('"date"', "true")).toEqual({ vertical: true, byDate: true });
  expect(await open('"weekday"', "true")).toEqual({ vertical: true, byDate: false });
  expect(await open('"date"', "false")).toEqual({ vertical: false, byDate: true });
  // Values only an unreleased build wrote (sandbox devices) and anything odd read as horizontal by weekday.
  for (const odd of ['"months"', '"months-weekday"', '"sideways"', "not json", '"Months"', null]) expect(await open(odd, null)).toEqual({ vertical: false, byDate: false });
  for (const odd of ['"true"', "1", "yes", "not json"]) expect(await open('"date"', odd)).toEqual({ vertical: false, byDate: true });
  // Pressing every setting leaves only values every build reads in the alignment key.
  await setLayout(page, "Vertical", "Weekdays", "Dates", "Horizontal", "Weekdays");
  expect(await page.evaluate(() => localStorage.getItem("njt.columns"))).toBe('"weekday"');
});

test("keyboard: both settings from the keyboard in one visit to the menu, focus staying on the pressed button; the columns' events open from the keyboard", async ({ page }) => {
  await signIn(page);
  const more = page.locator(".more-btn");
  await more.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(layoutButton(page, "Vertical")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".desk .ph-month")).toHaveCount(12);
  await expect(layoutButton(page, "Vertical")).toBeFocused();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Tab");
  await expect(layoutButton(page, "Weekdays")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(page.locator(".cols .ph-gutter-days span")).toHaveCount(37);
  await expect(layoutButton(page, "Weekdays")).toBeFocused();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(more).toBeFocused();

  // Each month is a named group, as each month row is; its events are buttons with full names.
  await expect(page.getByRole("group", { name: "Nov 2026" })).toHaveCount(1);
  await page.locator(".cols .ph-block").first().focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".card.pinned")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".card")).toHaveCount(0);
});

for (const alignment of ALIGNMENTS) {
  test(`vertical by ${alignment}: hover shows an event's details and a click pins them, as in the rows; a +N marker names its days and lists them`, async ({ page }) => {
    await signIn(page, "dense@example.com");
    await vertical(page, alignment);
    const b = page.locator(".cols .ph-block").first();
    await b.hover();
    await expect(page.locator(".card:not(.pinned)")).toBeVisible();
    await page.mouse.move(2, 2);
    await expect(page.locator(".card")).toHaveCount(0);
    await b.click();
    await expect(page.locator(".card.pinned")).toBeVisible();
    await page.keyboard.press("Escape");
    // Every marker's name gives the days it covers.
    const wrong = await page.locator(".cols .ph-more").evaluateAll((els) =>
      els.filter((e) => {
        const first = Number(e.dataset.first!.slice(8));
        const last = Number(e.dataset.last!.slice(8));
        const name = e.getAttribute("aria-label")!;
        return !name.endsWith(first === last ? ` ${first}` : ` ${first} to ${last}`);
      }).map((e) => e.getAttribute("aria-label")),
    );
    expect(wrong).toEqual([]);
    const marker = page.locator(".cols .ph-more").first();
    await marker.scrollIntoViewIfNeeded();
    await marker.click();
    await expect(page.locator(".card.pinned .card-list")).toBeVisible();
  });
}

test("single-day events, hidden calendars and the next twelve months work in the columns by weekday", async ({ page }) => {
  await signIn(page);
  await vertical(page, "Weekdays");
  await expect(block(page, "Thanksgiving Day")).toHaveCount(0);
  await openToolbarMore(page);
  await page.locator(".inline-switch", { hasText: "Single-day events" }).click();
  await expect(block(page, "Thanksgiving Day")).toHaveCount(1);
  await page.keyboard.press("Escape");

  // Every calendar switched off: nothing is drawn; back on: its events return.
  await page.getByRole("button", { name: "Calendars" }).click();
  const rows = page.getByRole("dialog", { name: "Calendars" }).locator(".switch-row");
  const n = await rows.count();
  for (let i = 0; i < n; i++) await rows.nth(i).click();
  await expect(page.locator(".cols .ph-block")).toHaveCount(0);
  for (let i = 0; i < n; i++) await rows.nth(i).click();
  await expect(block(page, "Thanksgiving Day")).toHaveCount(1);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Next 12 months" }).click();
  await expect(page.locator(".cols .ph-month").first()).toHaveAttribute("aria-label", "Nov 2026");
  await expect(page.locator(".cols .ph-month").last()).toHaveAttribute("aria-label", "Oct 2027");
  await expect(page.locator(".cols .ph-month").first().locator(".myear")).toHaveText(" 2026");
});

// The toolbar's room with no layout control in it: at 1565 px (the narrowest with the four items in the toolbar), just
// below it, and down to the phone width, the longest Pro label and 17 calendars, with the calendar year and with the
// longest title ("Dec 2026 to Nov 2027"), neither wrap nor run off the edge, and the toolbar's type is never below 12 px.
for (const width of [1800, 1565, 1564, 1023, 830, 700]) {
  test(`the toolbar stays on one line at ${width} px with the longest Pro label and many calendars, its type at 12 px or more`, async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width, height: 900 });
    for (const next of [false, true]) {
      await page.getByRole("button", { name: next ? "Next 12 months" : "Calendar year" }).click();
      const r = await page.evaluate(() => {
        const b = document.querySelector<HTMLElement>(".bar")!;
        const pro = [...b.querySelectorAll("button")].find((x) => /Pro/.test(x.textContent ?? ""));
        if (pro) pro.textContent = "Preorder pending";
        const sw = b.querySelector(".swatches")!;
        while (sw.children.length < 17) sw.append(sw.firstElementChild!.cloneNode(true));
        const menu = b.querySelector(".more-menu")!;
        const els = [...b.querySelectorAll<HTMLElement>("button, label, h1, .updated")].filter((e) => !menu.contains(e) && e.getBoundingClientRect().width > 0);
        const mids = els.map((e) => { const x = e.getBoundingClientRect(); return (x.top + x.bottom) / 2; });
        return { spread: Math.max(...mids) - Math.min(...mids), right: Math.max(...els.map((e) => e.getBoundingClientRect().right)), vw: document.documentElement.clientWidth, font: parseFloat(getComputedStyle(b).fontSize) };
      });
      expect(r.spread, `the toolbar wraps onto a second line${next ? " (next twelve months)" : ""}`).toBeLessThan(3);
      expect(r.right, "a toolbar control runs past the window").toBeLessThanOrEqual(r.vw + 0.5);
      expect(r.font).toBeGreaterThanOrEqual(12);
    }
  });
}

// With single-day events on, a month holds many short events side by side, so the narrowest month in Vertical is 1.5
// times as wide: 144 px instead of 96. The months still share a wide window equally,
// and the whole year fits without sideways scroll from about 1,768 px instead of 1,193. The phone is unchanged.
async function singleDay(page: Page, on: boolean) {
  await openToolbarMore(page);
  if ((await page.locator(".inline-switch input").isChecked()) !== on) await page.locator(".inline-switch").click();
  await page.keyboard.press("Escape");
}

const monthWidths = (page: Page) =>
  page.locator(".cols .ph-month").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width * 10) / 10));
const sideways = (page: Page) => page.locator(".cols").evaluate((el) => el.scrollWidth > el.clientWidth + 1);

for (const alignment of ALIGNMENTS) {
  test(`vertical by ${alignment}: with single-day events on, months are at least 144 px, and back to 96 px with them off`, async ({ page }) => {
    await signIn(page, "singles@example.com");
    await vertical(page, alignment);
    await singleDay(page, true);
    await page.setViewportSize({ width: 1500, height: 900 });
    expect(await sideways(page)).toBe(true);
    for (const w of await monthWidths(page)) expect(Math.abs(w - 144)).toBeLessThan(0.6);
    await page.setViewportSize({ width: 1800, height: 900 });
    expect(await sideways(page)).toBe(false);
    for (const w of await monthWidths(page)) expect(w).toBeGreaterThan(144);
    await noPageScroll(page);
    // Off again: the narrower minimum, and the year fits at 1500.
    await singleDay(page, false);
    await page.setViewportSize({ width: 1500, height: 900 });
    expect(await sideways(page)).toBe(false);
    await page.setViewportSize({ width: 1000, height: 800 });
    for (const w of await monthWidths(page)) expect(Math.abs(w - 96)).toBeLessThan(0.6);
  });
}

test("with single-day events on, each single-day event beside a bar has its own lane instead of a +N marker", async ({ page }) => {
  await signIn(page, "singles@example.com");
  await page.setViewportSize({ width: 1000, height: 800 });
  await vertical(page, "Dates");
  await singleDay(page, true);
  // The account has two bars and twelve single-day events a month, up to three side by side.
  await expect(page.locator(".cols .ph-block")).toHaveCount(12 * 14);
  await expect(page.locator(".cols .ph-more")).toHaveCount(0);
});

test("switching single-day events on or off brings today's month into view, as opening does", async ({ page }) => {
  await signIn(page, "singles@example.com");
  // At 1355 px the year fits with single-day events off and scrolls with them on.
  await page.setViewportSize({ width: 1355, height: 900 });
  await vertical(page, "Weekdays");
  expect(await sideways(page)).toBe(false);
  const novInView = () =>
    page.locator(".cols").evaluate((el) => {
      const gutterRight = el.querySelector<HTMLElement>(".ph-gutter")!.getBoundingClientRect().right;
      const m = el.querySelector<HTMLElement>('.ph-month[aria-label="Nov 2026"]')!.getBoundingClientRect();
      return m.left >= gutterRight - 0.5 && m.right <= el.getBoundingClientRect().right + 0.5;
    });
  await singleDay(page, true);
  expect(await sideways(page)).toBe(true);
  expect(await novInView()).toBe(true);
  // Narrower, scrolled away, then off: today comes back into view at the narrower width.
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.locator(".cols").evaluate((el) => el.scrollTo({ left: 0, behavior: "instant" }));
  await singleDay(page, false);
  expect(await novInView()).toBe(true);
  // A year change with the switch left alone does not move the scroll.
  await page.locator(".cols").evaluate((el) => el.scrollTo({ left: 0, behavior: "instant" }));
  await page.getByRole("button", { name: "Next year" }).click();
  await page.getByRole("button", { name: "Previous year" }).click();
  expect(await page.locator(".cols").evaluate((el) => el.scrollLeft)).toBe(0);
});

test("the phone's months are the same width with single-day events on", async ({ page }) => {
  await signIn(page, "singles@example.com");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".ph")).toBeVisible();
  const widths = () => page.locator(".ph-month").evaluateAll((els) => els.slice(0, 3).map((e) => Math.round(e.getBoundingClientRect().width)));
  const before = await widths();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("dialog", { name: "More" }).locator("label", { hasText: "Single-day events" }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".ph-block").first()).toBeVisible();
  expect(await widths()).toEqual(before);
});
