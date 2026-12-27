// The one place a calendar service is plugged into the server.
// To add another service: implement CalendarProvider (src/server/provider.ts) in
// its own folder under src/sources/, translating its answers to the normalized
// types, and register it here. Nothing else on the server or in the browser changes.

import type { CalendarProvider } from "./provider";
import { googleProvider } from "../sources/google/server";

export const providers: Record<string, CalendarProvider> = {
  [googleProvider.id]: googleProvider,
};

/** The service new sign-ins use. */
export const defaultProvider: CalendarProvider = googleProvider;
