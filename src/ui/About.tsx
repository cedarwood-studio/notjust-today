import type { RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { APP_NAME, MAKER, SOURCE } from "../brand";

/** The studio's wordmark, a same-origin file (public/cedarwood.svg) that follows light and dark on its own, linked to the studio. */
export function Wordmark({ class: cls }: { class: string }) {
  return (
    <a class={cls} href={MAKER.url} target="_blank" rel="noopener" title={`Made by ${MAKER.name}`}>
      <img src={MAKER.wordmark} alt={MAKER.name} width="1538" height="144" />
    </a>
  );
}

/**
 * What the app is, who made it, where its source is. A modal on a computer, a sheet on the phone. Focus moves in and
 * stays in until it closes (Escape, the Done button or a click outside), then goes back to `returnTo`, the button that
 * opened the menu it came from. `source`: this copy's own source code (SOURCE_URL), when its server names one; otherwise
 * the original project's.
 */
export function About({ asSheet, source, onClose, returnTo }: { asSheet?: boolean; source: string | null; onClose: () => void; returnTo: RefObject<HTMLElement | null> }) {
  const ref = useRef<HTMLDivElement>(null);
  // The commit this copy runs, when the server knows it (/version answers only then); nothing otherwise.
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    ref.current?.focus();
    fetch("/version").then((r) => (r.ok ? r.text() : ""), () => "").then((t) => /^[0-9a-f]{7,40}(-dirty)?\s*$/.test(t) && setVersion(t.trim().replace(/^(.{7})[0-9a-f]*/, "$1")));
    return () => returnTo.current?.focus();
  }, []);
  // Tab and Shift+Tab go round the panel's own links and button.
  const trap = (e: KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const all = ref.current!.querySelectorAll<HTMLElement>("a, button");
    const first = all[0], last = all[all.length - 1];
    if (e.shiftKey ? document.activeElement === first || document.activeElement === ref.current : document.activeElement === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  };
  return (
    <div class={asSheet ? "sheet-wrap" : "modal-wrap"} onClick={onClose}>
      <div class={`${asSheet ? "sheet" : "modal"} about`} role="dialog" aria-modal="true" aria-labelledby="about-title" tabIndex={-1} ref={ref} onKeyDown={trap} onClick={(e) => e.stopPropagation()}>
        <h2 id="about-title">About {APP_NAME}</h2>
        <p>{APP_NAME} shows a Google Calendar as one year on one page, with only the events that run for days, like trips and school breaks.</p>
        <p class="about-maker">
          Made by <Wordmark class="about-wordmark" />
        </p>
        <p>
          The code is open source under the{" "}
          <a href={`${SOURCE.url}/blob/master/LICENSE`} target="_blank" rel="noopener">{SOURCE.license} license</a>, so anyone can read it or run their own copy.
        </p>
        <p class="about-links">
          <a href={source ?? SOURCE.url} target="_blank" rel="noopener">Source code</a> <span aria-hidden="true">·</span> <a href="/privacy">Privacy notice</a>{" "}
          <span aria-hidden="true">·</span> <a href="/terms">Terms</a>
          {version && <> <span aria-hidden="true">·</span> Version {version}</>}
        </p>
        <div class="sheet-actions">
          <button type="button" class={`btn${asSheet ? " sheet-close" : ""}`} onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
