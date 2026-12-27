# Contributing

Thank you for looking. Issues are welcome: bugs, questions about running your own copy, and ideas. Pull requests are not being taken for now, so the code stays small enough for one team to answer for. Security problems go by [SECURITY.md](SECURITY.md), not by issue.

To run the tests:

```sh
npm ci
npm test                          # unit and server tests, in seconds
npx playwright install chromium   # once
npm run test:e2e                  # browser tests against the real Worker and a stand-in Google
npm run typecheck && npm run build && npm run size
npm run dev                       # the app at http://localhost:8787, against the stand-in Google
```

The code's layout, the tests for each acceptance check, and the settings are in [docs/handover.md](docs/handover.md).
