// "What should Pro do first?": one click answers, another click changes it. It asks the server only when it is
// opened, so a year left open all day pays nothing for it. Only this browser's own answer comes back; no totals.
import { useEffect, useState } from "preact/hooks";
import { POLL_CHOICES, isPollChoice, isProLink, type PollChoice, type ProOffer } from "../sources/http/wire";

export const POLL_TITLE = "What should Pro do first?";

const LABELS: Record<PollChoice, string> = {
  accounts: "More than one Google account, like work and personal",
  calendars: "Apple and Outlook calendars",
  ical: "Calendar files and feeds (iCal), for Thunderbird, Evolution and other desktop calendars",
};

const ADDRESS = "/api/pro-vote";

export function ProPoll() {
  const [choice, setChoice] = useState<PollChoice | null>(null);
  const [note, setNote] = useState<"saved" | "failed" | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    fetch(ADDRESS, { credentials: "same-origin", headers: { accept: "application/json" }, signal: stop.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { choice?: unknown } | null) => isPollChoice(b?.choice) && setChoice(b.choice))
      .catch(() => {});
    return () => stop.abort();
  }, []);
  const vote = async (c: PollChoice) => {
    const before = choice;
    setChoice(c);
    try {
      const r = await fetch(ADDRESS, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", "x-notjust-today": "1" },
        body: JSON.stringify({ choice: c }),
      });
      if (!r.ok) throw new Error();
      setNote("saved");
    } catch {
      setChoice(before);
      setNote("failed");
    }
  };
  return (
    <>
      <p>Pro is a paid upgrade we're planning. Which of these would you use most?</p>
      <div class="poll" role="group" aria-label={POLL_TITLE}>
        {POLL_CHOICES.map((c) => (
          <button type="button" key={c} class={`btn toggle${choice === c ? " on" : ""}`} aria-pressed={choice === c} onClick={() => vote(c)}>
            {LABELS[c]}
          </button>
        ))}
      </div>
      <p class="sheet-note" role="status">
        {note === "saved" ? "Thanks, that's saved. You can change it." : note === "failed" ? "Couldn't save that. Check the connection and try again." : "Disconnect deletes your answer too."}
      </p>
    </>
  );
}

// While the Pro preorder is open (PRO_URL, PRO_PRICE, PRO_SHIPS_BY), the same entry offers it instead. Showing the offer
// asks the server nothing. Pressing "Preorder Pro" shows a notice first; the code was already made when the person
// connected (and kept only if the account has preordered), and the payment page is opened, with the code kept and sent
// as the order reference, only when the person presses Continue (POST /api/pro-start). Cancel keeps nothing new. The vote
// moves to the page Stripe sends the buyer back to.
export const OFFER_TITLE = "Work and personal calendars, one year";

export function ProOfferBody({ offer }: { offer: ProOffer }) {
  const [notice, setNotice] = useState(false);
  const [failed, setFailed] = useState(false);
  const go = () => {
    setFailed(false);
    fetch("/api/pro-start", { method: "POST", headers: { "content-type": "application/json", "x-notjust-today": "1" }, body: '{"accepted":true}' })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { url?: unknown } | null) => {
        if (!isProLink(b?.url)) throw 0;
        location.assign(b.url);
      })
      .catch(() => setFailed(true));
  };
  if (notice) {
    return (
      <>
        <p>A preorder is linked to your Google account, so it shows up wherever you sign in with that account.</p>
        <p>Stripe takes the payment. From Not Just Today it gets a code that links the payment to your account, never your events.</p>
        <p>
          <a href="/privacy" target="_blank" rel="noopener noreferrer">Read the privacy notice</a>
        </p>
        <p>
          <button type="button" class="btn primary" onClick={go}>Continue to payment</button>{" "}
          <button type="button" class="btn" onClick={() => setNotice(false)}>Cancel</button>
        </p>
        <p class="sheet-note" role="status">{failed ? "Couldn't start the preorder. Please try again." : ""}</p>
      </>
    );
  }
  return (
    <>
      <p>Pro's first feature connects more than one Google account, so a work calendar and a personal one share the same year. Pro is set to ship by the end of {offer.shipsBy}.</p>
      <p>A preorder is {offer.price} and covers the first year of Pro, starting the day it ships. Renewing after that is a choice, at the preorder price.</p>
      <p>Until Pro ships, a preorder is refunded in full on request. If we decide not to build it, every preorder is refunded without anyone having to ask.</p>
      <p>Preorders also get a vote on what you want most from Pro: more than one Google account, Apple and Outlook calendars, or calendar files and feeds for desktop calendars.</p>
      <p>
        <button type="button" class="btn primary" onClick={() => setNotice(true)}>Preorder Pro for {offer.price}</button>
      </p>
      <p class="sheet-note">Payment is through Stripe. For now, preorders need a US billing address.</p>
    </>
  );
}
