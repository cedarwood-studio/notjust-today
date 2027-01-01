// The product's name, in one place. Every page, the home-screen manifest, the app's header and the
// server's messages read it from here; change it here to rename the app.

/** The name people see. */
export const APP_NAME = "Not Just Today";

/**
 * The home-screen label. Android launchers and iOS cut labels at about 12 characters, so
 * "Not Just Today" (14) would show as "Not Just Tod..."; the domain's spelling fits whole.
 */
export const APP_SHORT_NAME = "NotJustToday";

/** What it is, in a few words, where the name alone would be unclear. */
export const APP_DESCRIPTOR = "a year view of Google Calendar";

/** Who made the app, wherever a copy of it runs (who runs a copy is in its privacy notice and terms). */
export const MAKER = { name: "Cedarwood Studio", url: "https://cedarwood.studio", wordmark: "/cedarwood.svg" } as const;

/** The original project's public source code and its license, as the About panel names them (a copy's own SOURCE_URL comes first). */
export const SOURCE = { url: "https://github.com/cedarwood-studio/notjust-today", license: "AGPL-3.0" } as const;

/** The mark: three bars of different lengths on a dark tile, as in public/icon.svg (16 by 16 units). */
export const MARK = {
  tile: "#1f1f1f",
  bars: [
    { x: 3, y: 4, w: 10, color: "#f4511e" },
    { x: 3, y: 8, w: 6, color: "#33b679" },
    { x: 6, y: 12, w: 7, color: "#039be5" },
  ],
} as const;

/** The mark as inline SVG markup, for pages written as HTML strings. No request, no script. */
export function markSvg(size: number): string {
  const bars = MARK.bars.map((b) => `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="2" fill="${b.color}"/>`).join("");
  return `<svg class="mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="${size}" height="${size}" aria-hidden="true" focusable="false"><rect width="16" height="16" rx="3" fill="${MARK.tile}"/>${bars}</svg>`;
}
