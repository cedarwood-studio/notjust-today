# Not Just Today: performance and memory

Not Just Today is meant to stay open all day on a desktop. Measured November 26, 2026.

## The budgets the build enforces

| Budget | Limit | Checked by | When |
| --- | --- | --- | --- |
| Scripts, compressed | 22.2 KB (now 22,717 bytes, January 1, 2027: the About panel, with this copy's own source link and the license link, 848 bytes over the 21,869 before, so this budget rose from 21.4 KB; the studio's wordmark adds nothing to the scripts: it is its own file, `public/cedarwood.svg` (6,946 bytes, 3,338 compressed), fetched where it shows and kept by the service worker, and outside this budget; before that 21.4 KB, 21,869 bytes, December 21, 2026: the layout split into two settings in the More menu, Horizontal or Vertical and Weekdays or Dates, adding weekday-aligned columns, opening the columns on today and the More menu at every width, 271 bytes over the 21,598 before, so this budget rose from 21.2 KB; before that 21.2 KB for months as columns, a choice drawn by the phone's column component, which replaced the "Phone layout" switch that first raised this budget from 21 KB; before that 20.9 KB, December 20, 2026: opening with no connection added, the service worker's registration and the offline note, about 450 bytes, so this budget rose from 20.5 KB; before that 20.1 KB, 20,569 bytes, December 8, 2026: the preorder notice added, 313 bytes, so this budget rose from 20 KB while the 25 KB page budget stays; before that 19.8 KB, December 3, 2026: "Pro preordered" added, and Vite's modulepreload polyfill turned off, since the app is one chunk with no preload links) | `npm run size` (`scripts/check-bundle-size.mjs`) | Every push (`ci.yml`) |
| Styles, compressed | 4.5 KB (now 4,413 bytes, December 21, 2026; 4,306 before months as columns) | same | Every push |
| Page, scripts and styles together, compressed | 27.2 KB (now 27,790 bytes, January 1, 2027, raised from 26.2 KB with the scripts budget for the About panel; 26,805 bytes on December 21, 2026, raised from 26 KB with the scripts budget for the two layout settings; 26,560 bytes with months as columns before them; 25.6 KB on December 20, 2026, raised from 25 KB with the scripts budget above; 24.5 KB on December 8, 2026; 24.1 KB on December 3, 2026) | same | Every push |
| The service worker (`sw.js`), compressed, apart from the page: the browser fetches it after the page has loaded and the page never waits on it | 2.5 KB (now 1.8 KB, December 20, 2026) | same | Every push |
| Heap growth after garbage collection, over the whole soak | 1.5 MB | `npm run perf:soak` (`tests/perf/soak.perf.ts`) | Nightly and on demand (`perf.yml`) |
| Heap after garbage collection, heavy account | 8 MB | same | same |
| DOM nodes, heavy account | 9,000 | same | same |
| Growth in DOM nodes and in listeners, first to last sample | 150 nodes, 20 listeners | same | same |
| Detached DOM nodes still held at the end | No more than 50 over the start | same | same |
| Events kept in the browser's storage | No more at the end than at the start | same | same |
| Requests while the tab is hidden | None; one refresh on coming back | same, "hidden tab" | same |
| Requests for a calendar that is switched off | None, through refreshes, coming back and year changes | `tests/e2e/hidden-calendars.spec.ts` | Every push |

Raise a budget only on purpose, in the commit that needs it, and say why in that commit.

## How it was measured

- **The data.** A made-up heavy account in the stand-in Google (`tests/fixtures/heavy.ts`): 15 calendars, one of them Google's holiday calendar (which refuses change tokens), and 5,000 events over 2025 to 2027. About half are short meetings that never show; about a third are multi-day and do. Small test calendars would flatter every number. The small account (`test@example.com`) is the one the browser tests use.
- **The browser.** Chrome for Testing 153 (Playwright's build, headless), driven through Chrome's DevTools protocol: `Performance.getMetrics` for heap, DOM nodes, listeners, layouts, style recalculations, script and task time; `HeapProfiler.collectGarbage` before every memory reading; heap snapshots to count detached DOM nodes. `performance.measureUserAgentSpecificMemory` needs a cross-origin-isolated page, which would need a `Cross-Origin-Embedder-Policy` header this app has no other reason to send, so it wasn't used.
- **The server.** The real Worker under `wrangler dev`, with the stand-in Google on the same machine, returning up to 1,000 events a page as Google does for the app's `maxResults`. So network time is near zero locally, and the load times below are mostly the browser's own work plus round trips to a local server.
- **Timing on a shared machine.** The test machine has 4 shared ARM cores, and the load average moved between 3 and 8 during the runs. So counts (requests, bytes, DOM mutations, nodes, listeners, layouts, storage reads and writes) are the main evidence, and times are medians of 5 runs, given both unthrottled (CPU x1) and with Chrome's CPU throttling at 4x (CPU x4, roughly a mid-range phone). The before and after columns compare with each other; another machine gives other numbers.
- **Interactions.** Each is a click inside the page timed to the frame after the change (a stand-in for interaction to next paint), with the DOM mutations it caused and the script time, layouts and style recalculations it cost, over 5 rounds. A background refresh is triggered by a return to the window.
- **The soak.** Playwright's fake clock drives the app's own timers, so hours of use take minutes and the app has no test hook. See "Always open" below.

## What changed, and what each change bought

Before is the release of November 26, 2026 (`a5a9d18`); after is this pass.

- **A refresh that finds nothing new does nothing.** The sync engine keeps its own copy of what the browser stores, reads storage once when the app opens, and writes a calendar back only when it changed. When nothing changed it hands back the very same list of events, so the screen skips all its work. An unchanged refresh went from 898 DOM mutation records, 56 ms of script and 15 storage writes to 1 record, about 1 ms and none.
- **The clock no longer redraws the year.** "Updated 2 min ago" and today's date each tick in their own small piece of the screen, and only when the text or the date actually changes; the year grid is drawn again only when what it shows changed. Idle with the tab visible went from 43 ms of script and 448 DOM mutation records a minute to 0.5 ms and 1.
- **The lane guard no longer draws the year twice.** After every change of data the grid measured one lane more than fits, drew it, found it overflowed and drew the year again with one less. It now remembers what it learned for a given row height. Moving one event went from 912 mutation records to 235.
- **Nothing runs while the tab is hidden.** The five-minute refresh is one timer that does nothing while the page is hidden; coming back refreshes once. Half an hour hidden went from 6 refreshes (97 requests) to none, and coming back makes one refresh.
- **A calendar switched off isn't synced.** It gets no change check, no full read and no load of a missing range; what the browser holds for it stays, so switching it back on shows it at once and catches up that calendar alone.
- **The server sends only events the year can show.** A timed event under 24 hours never shows, whatever the settings, so it no longer leaves the server; in a delta such an event comes as a deletion. On the heavy account the first load went from 910 KB of JSON (109 KB compressed) and 5,000 events held to 403 KB (48 KB compressed) and 2,158. Heap after load fell from 4.7 MB to 3.6 MB and storage from 0.23 MB to 0.14 MB.
- **Calendars are read four at a time** instead of one after another. The repeat load's "all calendars checked" fell by about a quarter locally, where a round trip is a few milliseconds; on the live address, where each is about 200 ms, it's the larger share.
- **The year draws before the server answers.** On opening, a browser that holds a year draws it while the server is asked whether it's still signed in; if it isn't, the storage is cleared and the connect screen shows.
- **Scripts and styles are kept a year.** Their names carry a hash of their content, so the server now marks them `immutable` for a year; the page itself is still checked on every load. A repeat load asks for one file instead of three.
- **One set of handlers for the year grid.** Click and hover are handled once on the grid instead of on every block. Listeners on the heavy account went from 575 to 40.
- **Formatters made once.** The date and time formatters behind every block's label and the time-zone arithmetic were created on every call; they are now made once per zone. With the shorter list of events and the lane guard fix, a year change went from 112 ms of script to 27 ms.
- **Events are bounded in the browser.** Events more than about two years outside the period on screen are let go, and changes that arrive for dates outside what is held are not kept. Walking twenty years forward holds no more than five years of events.

## Before and after

Load and interaction numbers at CPU x1 are medians over the back-to-back runs of both versions under the same machine load (the baseline three times, the final code twice, 5 runs each); CPU x4 is one run of each. "Click to next frame" includes waiting for the next frame (at least 16 ms). Cold means a signed-in browser with nothing in its HTTP cache or its storage; warm means opening it again.

| Load, heavy account, CPU x1 | Before | After | Change |
| --- | --- | --- | --- |
| Cold: first grid drawn | 263 ms | 176 ms | -33% |
| Cold: events drawn | 1,066 ms | 533 ms | -50% |
| Cold: API requests | 17 | 17 | +0% |
| Cold: API JSON (uncompressed) | 910,157 B | 403,111 B | -56% |
| Cold: script time to synced | 84 ms | 51 ms | -39% |
| Warm: first grid drawn | 204 ms | 223 ms | +9% |
| Warm: events drawn (from storage) | 345 ms | 289 ms | -16% |
| Warm: all calendars checked | 891 ms | 663 ms | -26% |
| Warm: page and files over the wire | 1,200 B | 600 B | -50% |
| Warm: files served from cache without asking | 0 | 2 |  |
| Warm: script time to synced | 139 ms | 53 ms | -62% |

| Interaction, heavy account, CPU x1 | Before | After | Change |
| --- | --- | --- | --- |
| Year change: click to next frame | 98 ms | 64 ms | -34% |
| Year change: script time | 112 ms | 27 ms | -76% |
| Column mode switch: click to next frame | 105 ms | 84 ms | -20% |
| Column mode switch: script time | 43 ms | 29 ms | -33% |
| Single-day switch: click to next frame | 67 ms | 32 ms | -53% |
| Single-day switch: script time | 41 ms | 13 ms | -69% |
| Calendar on or off: click to next frame | 68 ms | 31 ms | -54% |
| Calendar on or off: script time | 42 ms | 12 ms | -71% |
| Laptop to big-monitor layout and back: script per switch | 41 ms | 24 ms | -40% |
| Refresh, nothing changed: DOM mutation records | 898 | 1 | -100% |
| Refresh, nothing changed: script time | 56 ms | 1.1 ms | -98% |
| Refresh, nothing changed: storage writes | 15 | 0 | -100% |
| Refresh, one event moved: DOM mutation records | 912 | 235 | -74% |
| Refresh, one event moved: script time | 54 ms | 11 ms | -79% |
| Refresh, one event moved: storage writes | 15 | 1 | -93% |

| Interaction, heavy account, CPU x4 | Before | After | Change |
| --- | --- | --- | --- |
| Year change: click to next frame | 465 ms | 318 ms | -32% |
| Year change: script time | 424 ms | 117 ms | -72% |
| Column mode switch: click to next frame | 452 ms | 434 ms | -4% |
| Column mode switch: script time | 288 ms | 134 ms | -53% |
| Single-day switch: click to next frame | 280 ms | 187 ms | -33% |
| Single-day switch: script time | 177 ms | 65 ms | -63% |
| Calendar on or off: click to next frame | 308 ms | 160 ms | -48% |
| Calendar on or off: script time | 202 ms | 57 ms | -72% |
| Laptop to big-monitor layout and back: script per switch | 180 ms | 106 ms | -41% |
| Refresh, nothing changed: DOM mutation records | 898 | 2 | -100% |
| Refresh, nothing changed: script time | 270 ms | 6.8 ms | -97% |
| Refresh, one event moved: DOM mutation records | 912 | 236 | -74% |
| Refresh, one event moved: script time | 251 ms | 61 ms | -76% |

| Memory and idle cost | Before | After |
| --- | --- | --- |
| Heap after load and GC, small account (7 calendars) | 2.78 MB | 2.61 MB |
| Heap after load and GC, heavy account | 4.67 MB | 3.61 MB |
| Elements in the page, heavy account, laptop, weekday columns | 1,324 | 1,324 |
| DOM nodes, Chrome's count (text nodes included), heavy account | 6,595 | 6,692 |
| Event listeners, heavy account | 575 | 40 |
| Event listeners, small account | 59 | 40 |
| Events kept in the browser, heavy account | 5,000 | 2,158 |
| Browser storage used, heavy account | 0.23 MB | 0.14 MB |
| Idle 65 s, tab visible: script time | 42.9 ms | 0.5 ms |
| Idle 65 s, tab visible: DOM mutation records | 448 | 1 |
| Idle 65 s, tab visible: main-thread busy (all tasks, the browser's own included) | 0.18% | 0.119% |
| Idle 65 s, tab hidden: script time | 23.9 ms | 0 ms |
| Half an hour hidden: refreshes (requests) | 6 (97) | 0 (0) |
| Coming back after the half hour: refreshes | 0, as one had just run | 1 |

## The four layouts (December 21, 2026)

Horizontal (months as rows) and Vertical (months as columns), each by weekday or by date, on the heavy account at 1440 x 900, the same build, `tests/perf/columns.perf.ts` (`PERF_LABEL=four npx playwright test -c playwright.perf.config.ts columns.perf`), medians of 5. The machine was shared (load average under 6 at the start), so the counts are the evidence and the times are a guide.

| Heavy account | Horizontal, weekdays | Horizontal, dates | Vertical, dates | Vertical, weekdays |
| --- | --- | --- | --- | --- |
| Drawing it from the other orientation: click to next frame, CPU x1 / x4 | 94 / 459 ms | 108 / 497 ms | 70 / 292 ms | 67 / 292 ms |
| Drawing it: script, CPU x1 / x4 | 24 / 106 ms | 25 / 112 ms | 28 / 119 ms | 26 / 112 ms |
| Year change: script, CPU x1 / x4 | 25 / 106 ms | 26 / 115 ms | 23 / 91 ms | 21 / 94 ms |
| Year change: DOM mutation records, layouts, style recalculations | 25, 1, 1 | 25, 1, 1 | 25, 1, 1 | 25, 1, 1 |
| Resize drag 1440 to 1000 px and back, per one-frame step: script (CPU x1), layouts, style recalculations | 10.0 ms, 1.0, 2.9 | 11.0 ms, 1.0, 2.9 | 0.5 ms, 1.0, 1.0 | 0.5 ms, 1.0, 1.0 |
| Sideways scroll at 1000 x 800 over its whole range: layouts, style recalculations (range) | 0, 0 (23 px) | none to scroll | 0, 0 (193 px) | 0, 0 (193 px) |
| Heap after GC, DOM nodes, listeners | 4.44 MB, 6,750, 47 | 4.61 MB, 7,756, 47 | 4.36 MB, 6,438, 46 | 4.38 MB, 6,450, 46 |

- **The weekday-aligned columns cost the same as the date-aligned ones**: the same mutations, layouts and listeners, 12 more DOM nodes (the six extra gutter letters, each a span and its text), and year changes within a couple of milliseconds.
- **No layout thrash on resize.** One layout per resize step in all four. The columns read one width per resize (after layout, in a ResizeObserver) and draw again only when the number of lanes changes; the rows re-measure their lanes every step, which is why their script per step is higher.
- **Scrolling costs no layout or style work.** Frame times are left out: the scroll ranges differ too much to compare.
- **Opening on today** reads the layout once, when the columns first draw, and sets the scroll; nothing on later draws.
- `measure.perf.ts` could not run its calendar-toggle step from December 10, when the toolbar's More menu (also a `.calmenu`) was added, until December 21: it looked for the Calendars list by class and never opened it. It now finds the list by its name.

## On the live address

Taken in a desktop Chromium on <https://notjust.today>, signed in with a test account (6 small test calendars), before and after the deploy, reading the browser's own timing entries. This browser runs on a software-drawn desktop, so its paint times are slow in both columns; the requests, the bytes and the time the calendars took are the useful part.

| Live, test account, medians of 3 | Before | After |
| --- | --- | --- |
| Opening again: first paint | 464 ms | 200 ms |
| Opening again: every calendar checked (last answer in) | 2,070 ms | 860 ms |
| Opening again: files checked with the server | 5 (page, script, styles, manifest, icon) | 3 (page, manifest, icon) |
| Opening again: bytes for the page and its files | 1,500 B | 900 B |
| Opening with nothing stored: first paint | 276 ms | 164 ms |
| Opening with nothing stored: every calendar loaded | 2,115 ms | 905 ms |
| Opening with nothing stored: event data, as received (compressed) and as read | 9.6 KB, 47.5 KB | 8.9 KB, 28.7 KB |
| Requests to the app's API on opening | 9 | 9 |

- The script and the stylesheet now come from the browser's cache without a request. The test account's event data shrinks by 40%, against 56% on the heavy account.
- The calendars are checked about twice as fast because four go at once and each round trip to Google through the Worker is about 200 ms.

## The server

Measured by calling the Worker's own code directly (Node 24 on the test machine, the stand-in Google's time subtracted), for a first load of the heavy account: every calendar, three years, Google's page of 1,000 events.

| Per request to `/api/events` | Before | After |
| --- | --- | --- |
| Requests for a first load | 15 | 15 |
| Events sent | 5,000 | 2,158 |
| JSON sent, uncompressed | 887 KB | 392 KB |
| JSON sent, gzip | 109 KB | 48 KB |
| Worker time per request, median | 2.3 ms | 1.9 ms |
| Worker time per request, 90th percentile | 4.4 ms | 3.0 ms |

- Each request makes one call to Google (two only when the short-lived access pass has run out) and reads one session record. The free plan allows 10 ms of CPU per request; the slowest requests here (10 to 28 ms) were the first ones, before the code was warm, on a machine under load.
- Calendars are fetched by the browser, four at a time, each through its own request, so no single Worker request waits on fifteen Google calls.
- The answers are compressed by Cloudflare on the way out (checked on the live address).

## Always open

The soak (`tests/perf/soak.perf.ts`) signs in to the heavy account and runs ten rounds, each of 30 refreshes (every tenth with an event moved), 20 year changes (including a trip past what is held and back), 10 layout switches (column mode, and the window between the laptop and big-monitor layouts) and 10 hide-and-show cycles of ten minutes each. That's 300 refreshes, 200 year changes, 100 layout switches and 100 hide-and-show cycles, about 40 hours of the app's own time. After each round it forces garbage collection and reads the heap, DOM nodes, listeners and the events stored; heap snapshots count detached DOM nodes at the start and the end.

| Round | Heap after GC, before (MB) | Heap after GC, after (MB) | DOM nodes, before | DOM nodes, after | Listeners, before | Listeners, after | Events stored, before | Events stored, after |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 6.52 | 4.06 | 6,595 | 6,692 | 575 | 40 | 5,000 | 2,158 |
| 1 | 7.05 | 4.43 | 7,611 | 6,702 | 576 | 40 | 5,000 | 1,461 |
| 2 | 6.85 | 4.56 | 6,595 | 6,692 | 575 | 40 | 5,000 | 1,461 |
| 3 | 7.12 | 4.6 | 7,591 | 6,682 | 574 | 40 | 5,000 | 1,461 |
| 4 | 6.95 | 4.64 | 6,585 | 6,682 | 574 | 40 | 5,000 | 1,461 |
| 5 | 7.21 | 4.66 | 7,601 | 6,692 | 575 | 40 | 5,000 | 1,461 |
| 6 | 6.98 | 4.71 | 6,595 | 6,692 | 575 | 40 | 5,000 | 1,461 |
| 7 | 7.23 | 4.75 | 7,611 | 6,702 | 576 | 40 | 5,000 | 1,461 |
| 8 | 7 | 4.75 | 6,595 | 6,692 | 575 | 40 | 5,000 | 1,461 |
| 9 | 7.27 | 4.81 | 7,591 | 6,682 | 574 | 40 | 5,000 | 1,461 |
| 10 | 7.05 | 4.8 | 6,585 | 6,682 | 574 | 40 | 5,000 | 1,461 |

- **Flat, and the budgets pass.** Listeners, DOM nodes and stored events are flat from the first round to the last (stored events drop once, when the walk to 2028 lets 2025 go, and then stay). No detached DOM nodes were held at the start or the end of either soak.
- **The before column's DOM nodes alternate** because its soak still ended odd rounds in the other column mode (fixed in the test since); compare even rounds with even.
- **The soak's heap reads higher than the memory table** (4.1 MB at its first sample against 3.6 MB after load) because it's sampled after warm-up rounds, under the test's fake clock, with a DevTools session watching every request.
- **The heap rises slightly in both columns** (0.53 MB before, 0.74 MB after, over the ten rounds), and a heap census by constructor (`PERF_CENSUS=1`) shows that no object type from the app's own code grows. The growth is Chrome's DevTools network buffer (`blink::NetworkResourcesData`, about 1.5 MB for some 5,000 requests, kept because the test watches requests through the DevTools protocol; a browser with no debugger attached has none), the browser's own capped buffers of timing entries (long tasks, script and animation-frame timings, paint entries), and compiled code. The budget of 1.5 MB growth leaves room for that and fails on anything of the app's that grows.
- **Hidden tab:** half an hour hidden makes no request; coming back makes one refresh (`hidden tab` test).


## How to run it again

```sh
npm ci
npx playwright install chromium
npm run build && npm run size     # the bundle-size budget
npm run perf:measure              # load, interactions, memory, idle; numbers in perf-results/
npm run perf:soak                 # the always-open soak and the hidden-tab check, with budgets
PERF_CENSUS=1 npm run perf:soak   # the same, plus what grew in the heap, by constructor
```

- `PERF_LABEL=name` names the results file, `PERF_RUNS` sets the runs per measurement (5) and `PERF_IDLE_S` the idle window (65 seconds).
- To compare two versions, run `perf:measure` on each, back to back, on a quiet machine, and compare counts first.
- The soak runs nightly on GitHub Actions (`.github/workflows/perf.yml`) and from the Actions tab ("Run workflow"); its results are kept as the run's artifact for 30 days.

## Decisions, and what was left out

- **No service worker.** With the scripts and styles kept for a year under their content-named addresses, a repeat load is one small request for the page (answered "not modified"), the files from the browser's cache, and the year drawn from the browser's storage before the server answers. A service worker would save that one round trip and let the app open with no network, at the price of serving an old copy after a deploy until it updates itself, more code, and a second place where sign-in redirects can go wrong. Not worth it for a desktop tab that stays open. If opening offline becomes a need, a cache-first worker for the page and its two files would do it, with the page's version checked on every open.
- **No preload hints.** The build is one script and one stylesheet, both named in the page's head, so there's nothing later in the chain to start early. The app uses the system font, so there are no font downloads.
- **Compression is Cloudflare's.** Every response, the API's JSON included, arrives compressed (Brotli to browsers that ask for it), checked on the live address. The app adds nothing for it.
- **Google's answers are already trimmed.** The server asks Google only for the fields it uses (`fields=` on every call) and 1,000 events a page.
- **Calendars are read four at a time.** All at once would be faster still on a fast line, but it's fifteen requests in one burst through one Worker to one Google account; four hides most of the round trips.
- **Tried and dropped: keying the year's rows and days by position.** It was meant to let a year change update the twelve rows and their days in place instead of rebuilding them. It changed the kind of DOM work (2,113 mutation records of small updates instead of 25 records that swap whole rows) but not its cost. Script time per year change stayed at 28 ms and the frame came no sooner, so it was reverted.
- **Not tried, because nothing measured pointed at them:** a virtual list (the whole year is on screen at once by design), Web Workers for the layout (a year change spends about 27 ms in script on the heavy account), a smaller event format on the wire (compression already removes most of the repetition), and replacing Preact (11 KB of the 52 KB script).
