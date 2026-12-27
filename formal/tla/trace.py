"""Prints a TLC counterexample as plain steps: which process took which step, and what changed.

    python3 -I formal/tla/trace.py < tlc-output.txt
"""
import re
import sys

WATCH = ["stripe", "held", "pro", "proS", "pend", "gone", "hold", "ticks", "removed", "missed", "dropped", "deleted", "deletedSet", "finalDone"]
STEP = re.compile(r"^State (\d+): <(\w+)(?:\(\"([^\"]+)\"\))?")


def states(lines):
    cur, out = None, []
    var, buf = None, []
    for line in lines:
        m = STEP.match(line)
        if m or line.startswith("State "):
            if cur is not None:
                if var:
                    cur["vars"][var] = " ".join(buf)
                out.append(cur)
            label = m.group(2) if m else "Initial"
            proc = m.group(3) if m and m.group(3) else ("env" if label == "E" else "clock" if label == "K" else "final" if label.startswith("F") else "")
            cur, var, buf = {"label": label, "proc": proc, "vars": {}}, None, []
            continue
        if cur is None:
            continue
        v = re.match(r"^/\\ (\w+) = (.*)$", line)
        if v:
            if var:
                cur["vars"][var] = " ".join(buf)
            var, buf = v.group(1), [v.group(2).strip()]
        elif var and line.strip() and not line.startswith(("Error", "The ", "Finished", "Progress", "Trace", "Checking", "Model", "Starting", "Computing")) and not re.match(r"^\d+ states", line):
            buf.append(line.strip())
        else:
            if var:
                cur["vars"][var] = " ".join(buf)
            var, buf = None, []
    if cur is not None:
        if var:
            cur["vars"][var] = " ".join(buf)
        out.append(cur)
    return out


def main():
    ss = states(sys.stdin.read().splitlines())
    prev = {}
    for i, s in enumerate(ss):
        changed = [f"{k} = {s['vars'][k]}" for k in WATCH if k in s["vars"] and prev.get(k) != s["vars"][k]]
        who = f"{s['proc']}: " if s["proc"] else ""
        if i == 0:
            print("start: " + "; ".join(changed))
        elif changed or s["label"] not in ("T0", "T1", "Q0", "V0", "X0", "Xh", "SRet", "RRet", "XDone", "VDone"):
            print(f"{i}. {who}{s['label']}" + (": " + "; ".join(changed) if changed else ""))
        prev = {**prev, **s["vars"]}


main()
