#!/usr/bin/env bash
# Runs TLC on Preorder.tla for each question below and prints, per run, whether the property held and the
# counterexample as plain steps. Needs Java 11 or later and tla2tools.jar (TLA2TOOLS=/path/to/tla2tools.jar).
#   formal/tla/check.sh            every run
#   formal/tla/check.sh control    the runs whose name starts with "control"
# Each run has a time limit (TLC_TIMEOUT seconds, default 600); a run that hits it says so and proves nothing.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
jar=${TLA2TOOLS:?set TLA2TOOLS to the path of tla2tools.jar}
limit=${TLC_TIMEOUT:-600}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cp "$here/Preorder.tla" "$work/"
(cd "$work" && java -cp "$jar" pcal.trans -nocfg Preorder.tla >/dev/null)

# name | expected | invariant | constants (k=v, or k<-Definition, space separated)
# A "holds" is exhaustive at these bounds only; a "violated" prints its counterexample.
runs=$(cat <<'EOF'
control-refund-write-back|violated|NoWriteBack|CK={c1} NSettlers=2
control-taken-off-then-written-back|violated|NoWriteBackAfterTakeOff|CK={c1} NSettlers=2 InitStripe<-AllPaid InitPro<-RecordOne
control-fresh-store|violated|NoWriteBackAfterTakeOff|CK={c1} NSettlers=2 InitStripe<-AllPaid InitPro<-RecordOne Stale=FALSE
removal-misses-fresh-record|violated|NoMissedRemoval|CK={c1} NSettlers=2
two-payments-drop-one|violated|NoDrop|CK={c1,c2} NSettlers=2 InitStripe<-AllPaid
two-payments-drop-one-fresh-store|violated|NoDrop|CK={c1,c2} NSettlers=2 InitStripe<-AllPaid Stale=FALSE
refund-drops-other-payment|violated|NoDropByRemoval|CK={c1,c2} NSettlers=2 InitStripe<-AllPaid InitPro<-RecordOne
refund-drops-other-payment-fresh-store|violated|NoDropByRemoval|CK={c1,c2} NSettlers=2 InitStripe<-AllPaid InitPro<-RecordOne Stale=FALSE
deletion-written-back|violated|TombstoneHolds|CK={c1} NSettlers=1 WithDelete=TRUE InitStripe<-AllPaid InitPro<-RecordOne
deletion-written-back-fresh-store|violated|TombstoneHolds|CK={c1} NSettlers=1 WithDelete=TRUE InitStripe<-AllPaid InitPro<-RecordOne Stale=FALSE
deletion-written-back-hold|violated|TombstoneHolds|CK={c1} NSettlers=1 WithDelete=TRUE WithHold=TRUE MaxTicks=2 InitStripe<-AllPaid InitPro<-RecordOne
deletion-sweep-only-no-hold|violated|TombstoneHolds|CK={c1} NSettlers=0 WithDelete=TRUE WithSweep=TRUE InitStripe<-AllPaid InitPro<-RecordOne
deletion-sweep-only-hold-slow|violated|TombstoneHolds|CK={c1} NSettlers=0 WithDelete=TRUE WithHold=TRUE WithSweep=TRUE MaxTicks=2 InitStripe<-AllPaid InitPro<-RecordOne
deletion-sweep-only-hold-fast|holds|TombstoneHolds|CK={c1} NSettlers=0 WithDelete=TRUE WithHold=TRUE WithSweep=TRUE SweepFast=TRUE MaxTicks=2 InitStripe<-AllPaid InitPro<-RecordOne
deletion-misses-new-payment|holds|DeletionTombstonesAll|CK={c1,c2} NSettlers=1 WithDelete=TRUE WithHold=TRUE MaxTicks=2 InitStripe<-AllPaid InitPro<-RecordOne
deletion-misses-new-payment-fresh-store|holds|DeletionTombstonesAll|CK={c1,c2} NSettlers=1 WithDelete=TRUE InitStripe<-AllPaid InitPro<-RecordOne Stale=FALSE
deletion-open-checkout|holds|DeletionTombstonesAll|CK={c1,c2} NSettlers=1 WithDelete=TRUE InitStripe<-C1PaidC2Open InitPro<-RecordOne
deletion-open-checkout-no-tombstone|holds|TombstonesArePayments|CK={c1,c2} NSettlers=1 WithDelete=TRUE InitStripe<-C1PaidC2Open InitPro<-RecordOne
converge-refund-no-sweep|violated|ConvergedRefund|CK={c1,c2} NSettlers=2 Pinned=TRUE WithRecheck=TRUE InitStripe<-AllPaid
converge-paid-no-sweep|violated|ConvergedPaid|CK={c1,c2} NSettlers=2 Pinned=TRUE WithRecheck=TRUE InitStripe<-AllPaid
converge-refund-sweep|holds|ConvergedRefund|CK={c1,c2} NSettlers=2 Pinned=TRUE WithSweep=TRUE InitStripe<-AllPaid
converge-refund-sweep-no-own-reads|violated|ConvergedRefund|CK={c1,c2} NSettlers=2 Pinned=TRUE WithSweep=TRUE InitStripe<-AllPaid StaleFinal=TRUE
converge-paid-sweep|holds|ConvergedPaid|CK={c1,c2} NSettlers=2 Pinned=TRUE WithSweep=TRUE InitStripe<-AllPaid
converge-pending-sweep|holds|ConvergedPending|CK={c1} NSettlers=2 WithSweep=TRUE
converge-deleted-sweep|holds|ConvergedDeleted|CK={c1} NSettlers=1 WithDelete=TRUE WithHold=TRUE WithSweep=TRUE SweepFast=TRUE MaxTicks=2 InitStripe<-AllPaid InitPro<-RecordOne
converge-deleted-sweep-slow|holds|ConvergedDeleted|CK={c1} NSettlers=1 WithDelete=TRUE WithHold=TRUE WithSweep=TRUE MaxTicks=2 InitStripe<-AllPaid InitPro<-RecordOne
converge-deleted-no-sweep|violated|ConvergedDeleted|CK={c1} NSettlers=1 WithDelete=TRUE WithRecheck=TRUE InitStripe<-AllPaid InitPro<-RecordOne
converge-deleted-sweep-two-checkouts|holds|ConvergedDeleted|CK={c1,c2} NSettlers=1 WithDelete=TRUE WithHold=TRUE WithSweep=TRUE SweepFast=TRUE MaxTicks=2 InitStripe<-AllPaid InitPro<-RecordOne
converge-deletion-undone-by-sweep|holds|DeletedStaysDeleted|CK={c1,c2} NSettlers=1 WithDelete=TRUE WithHold=TRUE WithSweep=TRUE SweepFast=TRUE MaxTicks=2 InitStripe<-AllPaid InitPro<-RecordOne
converge-deleted-open-checkout|holds|ConvergedDeleted|CK={c1,c2} NSettlers=1 WithDelete=TRUE WithHold=TRUE WithSweep=TRUE SweepFast=TRUE MaxTicks=2 InitStripe<-C1PaidC2Open InitPro<-RecordOne
EOF
)

defaults="Stale=TRUE StaleFinal=FALSE NONE=NONE NSettlers=2 Pinned=FALSE WithRecheck=FALSE WithDelete=FALSE WithHold=FALSE WithSweep=FALSE SweepFast=FALSE MaxTicks=1 InitStripe<-AllOpen InitPro<-Empty"
status=0
while IFS='|' read -r name expect inv consts; do
  [ -n "${1:-}" ] && [[ "$name" != "$1"* ]] && continue
  cfg="$work/$name.cfg"
  {
    echo "SPECIFICATION Spec"
    echo "CONSTANTS"
    declare -A kv=()
    for pair in $defaults $consts; do
      if [[ $pair == *"<-"* ]]; then kv[${pair%%<-*}]="${pair%%<-*} <- ${pair#*<-}"; else kv[${pair%%=*}]="${pair%%=*} = ${pair#*=}"; fi
    done
    for k in "${!kv[@]}"; do echo "  ${kv[$k]}"; done
    unset kv
    echo "INVARIANT $inv"
    echo "INVARIANT TypeOK"
  } | sed 's/CK = {c1,c2}/CK = {c1, c2}/' > "$cfg"
  start=$(date +%s)
  out="$work/$name.out"
  set +e
  (cd "$work" && timeout "$limit" java -Xmx3g -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 2 -deadlock -config "$cfg" -metadir "$work/states-$name" Preorder.tla > "$out" 2>&1)
  rc=$?
  set -e
  secs=$(( $(date +%s) - start ))
  states=$(grep -Eo '^[0-9,]+ states generated, [0-9,]+ distinct states found' "$out" | tail -1 || true)
  depth=$(grep -Eo 'depth of the complete state graph search is [0-9]+' "$out" | grep -Eo '[0-9]+$' || true)
  if [ $rc -eq 124 ]; then got="timeout"
  elif grep -q "Invariant $inv is violated" "$out"; then got="violated"
  elif grep -q "Model checking completed. No error has been found" "$out"; then got="holds"
  else got="error"; fi
  mark=$([ "$got" = "$expect" ] && echo ok || echo UNEXPECTED)
  [ "$mark" = ok ] || status=1
  echo "== $name: $inv $got (expected $expect, $mark) in ${secs}s; $states; depth $depth"
  if [ "$got" = violated ]; then python3 -I "$here/trace.py" < "$out" | sed 's/^/   /'; fi
  if [ "$got" = error ]; then tail -20 "$out"; fi
  if [ "$got" = timeout ]; then grep "^Progress" "$out" | tail -1 | sed "s/^/   reached: /"; fi
done <<< "$runs"
exit $status
