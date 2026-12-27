// Renders the app icons (PNG) from the icon drawing, in a headless browser.
// Usage (with the Playwright Chromium installed): node scripts/make-icons.mjs
import { chromium } from "@playwright/test";
import { mkdirSync } from "node:fs";

const bars = (inset) => {
  // The three bars of the icon, drawn inside a square with `inset` (0 to 0.5) of padding.
  const s = 16, k = 1 - 2 * inset, o = inset * s;
  const r = (x, y, w, h, c) => `<rect x="${o + x * k}" y="${o + y * k}" width="${w * k}" height="${h * k}" fill="${c}"/>`;
  return r(3, 4, 10, 2, "#f4511e") + r(3, 8, 6, 2, "#33b679") + r(6, 12, 7, 2, "#039be5");
};
const svg = (round, inset) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="${round ? 3 : 0}" fill="#1f1f1f"/>${bars(inset)}</svg>`;
const icons = [
  { file: "icon-192.png", size: 192, round: true, inset: 0 },
  { file: "icon-512.png", size: 512, round: true, inset: 0 },
  { file: "icon-maskable-512.png", size: 512, round: false, inset: 0.12 },
  { file: "apple-touch-icon.png", size: 180, round: false, inset: 0.06 },
];
mkdirSync("public/icons", { recursive: true });
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
try {
  for (const i of icons) {
    const page = await browser.newPage({ viewport: { width: i.size, height: i.size } });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${i.size}px;height:${i.size}px}</style>${svg(i.round, i.inset)}`);
    await page.screenshot({ path: `public/icons/${i.file}`, omitBackground: true });
    await page.close();
  }
} finally {
  await browser.close();
}
