// The unit tests assume the studio's time zone (daylight-saving nights, local dates), so running `vitest` directly
// is as safe as `npm test`. Runs once in the main process before the workers start, which inherit it.
export default function setup() {
  process.env.TZ = "America/Los_Angeles";
}
