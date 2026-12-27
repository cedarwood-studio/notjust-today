// The one lock that every writing run of scripts/pro-records.ts holds (sync, reconcile, delete), so a deletion request
// never lands in the middle of a run that read the store before it.
//
// It is the kernel's own advisory lock (flock(2)) on the lock file, taken with the flock(1) command from util-linux on
// a descriptor this process opened and keeps open: the lock belongs to that open file and is released by the kernel the
// moment this process exits, however it exits. So there is no stale lock to take over, a reused process id means
// nothing, and two writers can never both hold it. The file's content (the holder's process id) is for a person
// reading it; nothing decides by it.
//
// Beside it, `<lock>.last-delete` holds when the last deletion request started or finished: the store can show a
// deleted record for up to a minute after (docs/handover.md, "Known races"), so a run that would write refuses until
// DELETE_SETTLE_S have passed. A time more than a minute in the future is ignored, with a warning.
import { spawnSync } from "node:child_process";
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DELETE_SETTLE_S = 120;
export const FUTURE_SLACK_S = 60;
/** How long acquire() keeps trying when the lock looks held: a holder killed a moment ago may not have let go yet. */
export const ACQUIRE_RETRY_MS = 1000;
const ACQUIRE_STEP_MS = 25;

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The lock's path: PRO_RECORDS_LOCK, else $XDG_STATE_HOME (or ~/.local/state)/notjust-today/pro-records.lock. */
export function lockPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PRO_RECORDS_LOCK) return env.PRO_RECORDS_LOCK;
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "notjust-today", "pro-records.lock");
}

export interface Lock {
  /** Takes the lock or throws "another pro-records run holds the lock". */
  acquire(): void;
  release(): void;
  /** Unix seconds when the last deletion request started or finished, or null (also for one in the future, with a warning). */
  lastDeleteS(nowS: number): number | null;
  noteDelete(nowS: number): void;
}

export function fileLock(path: string, warn: (line: string) => void = (l) => console.error(l)): Lock {
  const stamp = `${path}.last-delete`;
  let fd: number | null = null;
  return {
    acquire() {
      if (fd !== null) throw new Error("another pro-records run holds the lock");
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // flock(1) locks its descriptor 3, which is this process's `f`: the same open file, so the lock stays with `f`
      // after flock(1) exits. -n: never wait; -E 75: the exit code when another open file holds it. A holder that was
      // just killed can still show as holding for a few milliseconds (the kernel lets go a little after the process is
      // reaped, most often on a busy machine), so a refusal is retried for ACQUIRE_RETRY_MS before it is believed.
      const f = openSync(path, "a", 0o600);
      const deadline = Date.now() + ACQUIRE_RETRY_MS;
      let r = spawnSync("flock", ["-n", "-E", "75", "3"], { stdio: ["ignore", "ignore", "ignore", f] });
      while (r.status === 75 && Date.now() < deadline) {
        pause(ACQUIRE_STEP_MS);
        r = spawnSync("flock", ["-n", "-E", "75", "3"], { stdio: ["ignore", "ignore", "ignore", f] });
      }
      if (r.status !== 0) {
        closeSync(f);
        if (r.status === 75) throw new Error("another pro-records run holds the lock");
        throw new Error("the lock could not be taken (is flock(1) installed?)");
      }
      fd = f;
      ftruncateSync(f, 0);
      writeSync(f, `${process.pid}\n`);
    },
    release() {
      if (fd === null) return;
      closeSync(fd); // closing the last descriptor of the open file releases the lock
      fd = null;
    },
    lastDeleteS(nowS) {
      let n: number;
      try {
        n = Number(readFileSync(stamp, "utf8").trim());
      } catch {
        return null;
      }
      if (!Number.isFinite(n)) return null;
      if (n > nowS + FUTURE_SLACK_S) {
        warn("pro-records: the last deletion's time is in the future (a clock moved?); ignored.");
        return null;
      }
      return n;
    },
    noteDelete(nowS) {
      // Written whole and then moved into place, so a reader never sees half a time.
      const tmp = `${stamp}.${process.pid}`;
      writeFileSync(tmp, String(nowS), { mode: 0o600 });
      renameSync(tmp, stamp);
    },
  };
}
