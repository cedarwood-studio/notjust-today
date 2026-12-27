// Screenshots at the agreed sizes, with the made-up test data, into docs/screens/.
// Run on demand: SCREENS=1 npm run test:e2e -- screens
import { test } from "@playwright/test";
import { resetGoogle, signIn, VIEWPORTS, setLayout } from "./helpers";

test.skip(!process.env.SCREENS, "screenshots only on demand");
test.beforeEach(resetGoogle);

const shots: { name: string; viewport: { width: number; height: number }; dark?: boolean; phone?: boolean; dates?: boolean; next?: boolean }[] = [
  { name: "large-3840x2160", viewport: VIEWPORTS.large4k },
  { name: "large-2560x1440", viewport: VIEWPORTS.large },
  { name: "large-2560x1440-dates", viewport: VIEWPORTS.large, dates: true },
  { name: "large-2560x1440-dark", viewport: VIEWPORTS.large, dark: true },
  { name: "laptop-1440x900", viewport: VIEWPORTS.laptop },
  { name: "laptop-1440x900-dark", viewport: VIEWPORTS.laptop, dark: true },
  { name: "laptop-1376x964", viewport: VIEWPORTS.laptopTall, next: true },
  { name: "laptop-1280x720", viewport: VIEWPORTS.laptopSmall },
  { name: "phone-390x844", viewport: VIEWPORTS.phone, phone: true },
  { name: "phone-390x844-dark", viewport: VIEWPORTS.phone, phone: true, dark: true },
  { name: "phone-360x740", viewport: VIEWPORTS.phoneSmall, phone: true },
];

for (const s of shots) {
  test(`screenshot ${s.name}`, async ({ browser }) => {
    const ctx = await browser.newContext({
      viewport: s.viewport,
      colorScheme: s.dark ? "dark" : "light",
      ...(s.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    });
    const page = await ctx.newPage();
    await signIn(page);
    if (s.dates) await setLayout(page, "Dates");
    if (s.next) await page.getByRole("button", { name: "Next year" }).click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `docs/screens/${s.name}.png` });
    await ctx.close();
  });
}

// The signed-out home page, whole, at a computer and a phone width, light and dark.
for (const h of [
  { name: "home-1440", viewport: VIEWPORTS.laptop, dark: false },
  { name: "home-1440-dark", viewport: VIEWPORTS.laptop, dark: true },
  { name: "home-390", viewport: VIEWPORTS.phone, dark: false },
  { name: "home-390-dark", viewport: VIEWPORTS.phone, dark: true },
]) {
  test(`screenshot ${h.name}`, async ({ browser }) => {
    const page = await (await browser.newContext({ viewport: h.viewport, colorScheme: h.dark ? "dark" : "light" })).newPage();
    await page.goto("/");
    await page.getByRole("link", { name: "Connect Google Calendar" }).waitFor();
    await page.screenshot({ path: `docs/screens/${h.name}.png`, fullPage: true });
  });
}
