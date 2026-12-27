#!/usr/bin/env bash
# Checks the Lean model's proofs, and that the committed conformance fixture is what the model generates now.
#   formal/lean/check.sh           prove, regenerate into a temporary file, compare with src/server/settle.conformance.json
#   formal/lean/check.sh --write   prove, and write the fixture (after a deliberate change to the model)
# Needs elan (https://github.com/leanprover/elan); the toolchain is pinned in lean-toolchain.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
fixture="$here/../../src/server/settle.conformance.json"
cd "$here"
# Building the library checks every theorem; a model change that breaks a rule stops here.
lake build Settle gen
if [ "${1:-}" = "--write" ]; then
  .lake/build/bin/gen > "$fixture"
  echo "Wrote $fixture"
  exit 0
fi
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
.lake/build/bin/gen > "$tmp"
if ! diff -q "$tmp" "$fixture" >/dev/null; then
  echo "The committed fixture is not what the model generates. Run formal/lean/check.sh --write if the model change is deliberate." >&2
  diff "$fixture" "$tmp" | head -20 >&2
  exit 1
fi
echo "Proofs checked; the fixture matches the model."
