import { useEffect, useState } from "preact/hooks";

export type LayoutClass = "large" | "laptop" | "phone";

export function classify(w: number, h: number): LayoutClass {
  if (w < 700) return "phone";
  if (w >= 1800 && h >= 1000) return "large";
  return "laptop";
}

export function useLayoutClass(): LayoutClass {
  const read = () => classify(document.documentElement.clientWidth || window.innerWidth, window.innerHeight);
  const [cls, setCls] = useState<LayoutClass>(read);
  useEffect(() => {
    const on = () => setCls(read());
    on();
    // A phone browser can settle its page width after the first render without a resize event
    // (seen when coming back from the sign-in page), so watch the page's own size as well.
    const ro = new ResizeObserver(on);
    ro.observe(document.documentElement);
    window.addEventListener("resize", on);
    window.addEventListener("orientationchange", on);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", on);
      window.removeEventListener("orientationchange", on);
    };
  }, []);
  return cls;
}

/** Whether a media query matches, kept up to date; read in the first render, so nothing moves after it. */
export function useMedia(query: string): boolean {
  const [m] = useState(() => matchMedia(query));
  const [on, setOn] = useState(m.matches);
  useEffect(() => {
    const f = () => setOn(m.matches);
    m.addEventListener("change", f);
    // Read again now: a change between the first draw and this subscription would otherwise be missed.
    f();
    return () => m.removeEventListener("change", f);
  }, []);
  return on;
}

/**
 * A value worked out from the clock, checked every `intervalMs` while the page is visible (and at once on coming
 * back). The component draws again only when the value itself changes: a label that still reads "Updated 2 min
 * ago", or a date that is still today, costs nothing. Nothing ticks while the page is hidden.
 */
export function useClock<T extends string | number | boolean>(read: (now: Date) => T, intervalMs: number, deps: unknown[] = []): T {
  const [value, setValue] = useState(() => read(new Date()));
  useEffect(() => {
    const tick = () => setValue(read(new Date()));
    tick();
    let t: number | undefined;
    const start = () => {
      window.clearInterval(t);
      t = document.visibilityState === "hidden" ? undefined : window.setInterval(tick, intervalMs);
    };
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") tick();
      start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, ...deps]);
  return value;
}
