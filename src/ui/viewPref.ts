// The choice of view (calendar year or next 12 months), kept in a small first-party cookie so a
// reload comes back on the same view. It holds one of two words and nothing else: no identity,
// no calendar data. Page scripts read it (it is not HttpOnly) in the first render, before anything
// is drawn, so there is no flash of the other view. Anything else in the cookie means the default.

export type ViewChoice = "year" | "next12";

export const VIEW_COOKIE = "__Host-njt_view";
/** One year, in seconds. */
export const VIEW_MAX_AGE_S = 365 * 24 * 3600;

export function parseView(raw: string | null | undefined): ViewChoice {
  return raw === "next12" ? "next12" : "year";
}

export function viewCookie(choice: ViewChoice): string {
  return `${VIEW_COOKIE}=${choice}; Path=/; Max-Age=${VIEW_MAX_AGE_S}; Secure; SameSite=Lax`;
}

export function readView(cookieHeader: string): ViewChoice {
  for (const part of cookieHeader.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === VIEW_COOKIE) return parseView(part.slice(i + 1).trim());
  }
  return "year";
}

export function loadView(): ViewChoice {
  try {
    return readView(document.cookie);
  } catch {
    return "year";
  }
}

export function saveView(choice: ViewChoice): void {
  try {
    document.cookie = viewCookie(choice);
  } catch {
    /* cookies blocked; the choice lasts for this visit */
  }
}
