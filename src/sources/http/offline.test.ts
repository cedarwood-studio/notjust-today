import { describe, expect, it } from "vitest";
import { createHttpSource, NoConnection, NotConnected, TemporaryFailure } from ".";

const unreachable = (async () => {
  throw new TypeError("Failed to fetch");
}) as typeof fetch;

describe("the browser's source with no connection", () => {
  it("says so apart from a server that answered with a failure", async () => {
    const off = createHttpSource("", unreachable);
    await expect(off.isConnected()).rejects.toBeInstanceOf(NoConnection);
    await expect(off.listCalendars({ userId: "me" })).rejects.toBeInstanceOf(NoConnection);
    await expect(off.disconnect({ userId: "me" })).rejects.toBeInstanceOf(NoConnection);
    // Still a failure worth retrying, so the sync engine backs off as before.
    await expect(off.listCalendars({ userId: "me" })).rejects.toBeInstanceOf(TemporaryFailure);

    // Given up on after the timeout: slow, not offline.
    const slow = createHttpSource("", (async () => {
      throw new DOMException("timed out", "TimeoutError");
    }) as typeof fetch);
    const late = await slow.isConnected().catch((e: unknown) => e);
    expect(late).toBeInstanceOf(TemporaryFailure);
    expect(late).not.toBeInstanceOf(NoConnection);

    const down = createHttpSource("", (async () => new Response("", { status: 503 })) as typeof fetch);
    const err = await down.isConnected().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TemporaryFailure);
    expect(err).not.toBeInstanceOf(NoConnection);
    const signedOut = createHttpSource("", (async () => Response.json({ error: "not_connected" }, { status: 401 })) as typeof fetch);
    await expect(signedOut.listCalendars({ userId: "me" })).rejects.toBeInstanceOf(NotConnected);
  });
});
