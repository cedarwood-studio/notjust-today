/-
The decision core of `settle()` (src/server/settle.ts) over small finite types.

Scope: one checkout being settled (C1), bought by account A; a second payment (C2) that may already be on A's record.
Every store read is fresh and every write succeeds: this file models what settle decides, not when it runs.
Interleavings and stale reads are the other half of the experiment (formal/tla/).

The model is two functions, as the code is:
  `verdict`  Stripe's answer for C1          -> Verdict   (verifyCheckout in stripe.ts)
  `apply`    Verdict and the store for A     -> outcome and the new store   (apply in settle.ts, with pro-account.ts)
and `settle = apply ∘ verdict`.
-/

namespace Settle

/-! ## Stripe's answer for C1, in the terms verifyCheckout reads -/

inductive Refund | none | partly | full | unclear
  deriving DecidableEq, Repr, Inhabited

/-- `unread`: the charge is disputed and the dispute list could not be read (a 403 without Disputes: Read, a timeout). -/
inductive Dispute | none | open | lost | unread
  deriving DecidableEq, Repr, Inhabited

/-- Whether the checkout carries account A's fingerprint as `client_reference_id`. -/
inductive Ref | acct | none
  deriving DecidableEq, Repr, Inhabited

inductive Stripe
  /-- 404: no such checkout. -/
  | notFound
  /-- Stripe could not be asked, or answered with an error (500 here). -/
  | down
  /-- A checkout from another Payment Link. -/
  | otherLink
  | expired (r : Ref)
  /-- Complete and unpaid: a bank payment still clearing. -/
  | clearing (r : Ref)
  /-- Complete and unpaid, PaymentIntent back to `requires_payment_method`: the bank debit failed. -/
  | bankFailed (r : Ref)
  | paid (refund : Refund) (dispute : Dispute) (r : Ref)
  deriving DecidableEq, Repr, Inhabited

/-- What Stripe says, as settle acts on it. `linked`: the checkout names account A. -/
inductive Verdict
  | paid
  | pending (linked : Bool)
  | failed (linked : Bool)
  | reversed (linked : Bool)
  | unlinked
  | notAPreorder
  | unavailable
  deriving DecidableEq, Repr, Inhabited

def linked : Ref → Bool
  | .acct => true
  | .none => false

/-- verifyCheckout, in its own order: refund before dispute, dispute before the account reference. -/
def verdict : Stripe → Verdict
  | .notFound => .notAPreorder
  | .down => .unavailable
  | .otherLink => .notAPreorder
  | .expired r => .failed (linked r)
  | .clearing r => .pending (linked r)
  | .bankFailed r => .failed (linked r)
  | .paid refund dispute r =>
    match refund with
    | .unclear => .unavailable
    | .full => .reversed (linked r)
    | .none | .partly =>
      match dispute with
      | .lost => .reversed (linked r)
      | .unread => .unavailable
      | .none | .open => if linked r then .paid else .unlinked

/-! ## The store, as far as settling C1 for account A can touch it -/

inductive Ck | c1 | c2
  deriving DecidableEq, Repr, Inhabited

/-- One payment on a record. `pi`: it carries its PaymentIntent id (for C1, the one Stripe names; C2 always has its own). -/
structure Entry where
  ck : Ck
  pi : Bool
  deriving DecidableEq, Repr, Inhabited

/-- `pro:A`. `claimed`: the old unverified state, read and never written. -/
structure Rec where
  claimed : Bool
  ids : List Entry
  deriving DecidableEq, Repr, Inhabited

structure Store where
  pro : Option Rec
  /-- `poll:pro-ok:h1`, the marker that lets C1 vote. -/
  ok1 : Bool
  /-- `poll:pro-paid:h1` and `idea:h1`, which always go together here. -/
  vote1 : Bool
  /-- `gone:h1`, `gone:h2`: deletion tombstones. -/
  gone1 : Bool
  gone2 : Bool
  /-- `pend:A`: which checkout the pending record names, if any. -/
  pend : Option Ck
  deriving DecidableEq, Repr, Inhabited

inductive Outcome | recorded | removed | pending | pendingFailed | unlinked | tombstoned | nothing | unavailable
  deriving DecidableEq, Repr, Inhabited

def Store.gone (s : Store) : Ck → Bool
  | .c1 => s.gone1
  | .c2 => s.gone2

/-- holdsPayment: a paid record that holds C1 with Stripe's PaymentIntent. -/
def holds : Option Rec → Bool
  | some r => !r.claimed && r.ids.any (fun e => e.ck == .c1 && e.pi)
  | none => false

/-- dropPending(A, C1). Returns whether it removed anything. -/
def dropPending (s : Store) : Store × Bool :=
  if s.pend == some .c1 then ({ s with pend := none }, true) else (s, false)

/-- recordPayment: `none` for a tombstoned checkout; otherwise the store and whether the record was written. -/
def recordPayment (s : Store) : Option (Store × Bool) :=
  if s.gone1 then none
  else
    let (s', wrote) :=
      if holds s.pro then (s, false)
      else
        let base : List Entry := match s.pro with | some r => r.ids | none => []
        let ids := if base.any (fun e => e.ck == .c1)
          then base.map (fun e => if e.ck == .c1 then { e with pi := true } else e)
          else base ++ [{ ck := .c1, pi := true }]
        -- every other payment's tombstone is read just before the write
        let kept := ids.filter (fun e => e.ck == .c1 || !s.gone e.ck)
        ({ s with pro := some { claimed := false, ids := kept } }, true)
    some ({ s' with ok1 := true }, wrote)

/-- removePayment(A, h1): the marker, vote and idea, then C1 off the record (the record deleted when nothing is left). -/
def removePayment (s : Store) : Store × Bool :=
  let removedMarks := s.ok1 || s.vote1
  let s := { s with ok1 := false, vote1 := false }
  match s.pro with
  | none => (s, removedMarks)
  | some r =>
    if r.ids.any (fun e => e.ck == .c1) then
      -- each remaining payment's tombstone is read just before the write, as recordPayment does
      let ids := r.ids.filter (fun e => e.ck != .c1 && !s.gone e.ck)
      (if ids.isEmpty then { s with pro := none } else { s with pro := some { r with ids := ids } }, true)
    else (s, removedMarks)

/-- writePending(A, C1). -/
def writePending (s : Store) : Store × Outcome :=
  if s.pend == some .c1 then (s, .pending)
  else if s.gone1 then (s, .tombstoned)
  else ({ s with pend := some .c1 }, .pending)

/-- apply() in settle.ts. -/
def apply (v : Verdict) (s : Store) : Outcome × Store :=
  match v with
  | .paid =>
    match recordPayment s with
    -- deleted on request: nothing written, and C1 comes off a record that holds it anyway (a write-back), as for a refund
    | none => (.tombstoned, (dropPending (removePayment s).1).1)
    | some (s', wrote) => (if wrote then .recorded else .nothing, (dropPending s').1)
  | .pending l => if l then let (s', o) := writePending s; (o, s') else (.nothing, s)
  | .failed l => (.pendingFailed, if l then (dropPending s).1 else s)
  | .reversed l =>
    if l then
      let (s1, took) := removePayment s
      let (s2, dropped) := dropPending s1
      (if took || dropped then .removed else .nothing, s2)
    else (.nothing, s)
  | .unlinked => (.unlinked, s)
  | .notAPreorder => (.nothing, s)
  | .unavailable => (.unavailable, s)

def settle (x : Stripe) (s : Store) : Outcome × Store := apply (verdict x) s

/-! ## The finite domain the conformance cases cover -/

def allRef : List Ref := [.acct, .none]
def allRefund : List Refund := [.none, .partly, .full, .unclear]
def allDispute : List Dispute := [.none, .open, .lost, .unread]

def allStripe : List Stripe :=
  [.notFound, .down, .otherLink]
  ++ allRef.map .expired ++ allRef.map .clearing ++ allRef.map .bankFailed
  ++ (allRefund.flatMap fun f => allDispute.flatMap fun d => allRef.map fun r => .paid f d r)

def allVerdict : List Verdict :=
  [.paid, .pending true, .pending false, .failed true, .failed false, .reversed true, .reversed false, .unlinked, .notAPreorder, .unavailable]

def e1 (pi : Bool) : Entry := { ck := .c1, pi := pi }
def e2 : Entry := { ck := .c2, pi := true }

/-- Every order of at most one entry per checkout: the records the app can hold for A with these two payments. -/
def allIds : List (List Entry) :=
  [[], [e1 true], [e1 false], [e2], [e1 true, e2], [e1 false, e2], [e2, e1 true], [e2, e1 false]]

def allPro : List (Option Rec) :=
  none :: ([false, true].flatMap fun c => allIds.map fun ids => some { claimed := c, ids := ids })

def bools : List Bool := [false, true]

def allStore : List Store :=
  allPro.flatMap fun pro => bools.flatMap fun ok1 => bools.flatMap fun vote1 =>
    bools.flatMap fun g1 => bools.flatMap fun g2 => [none, some Ck.c1, some Ck.c2].map fun pend =>
      { pro, ok1, vote1, gone1 := g1, gone2 := g2, pend }

/-! ## Helpers for stating the rules -/

def has (s : Store) (c : Ck) : Bool := match s.pro with
  | some r => r.ids.any (fun e => e.ck == c)
  | none => false

/-- C1 is on a paid (not merely claimed) record. -/
def paidHas (s : Store) (c : Ck) : Bool := match s.pro with
  | some r => !r.claimed && r.ids.any (fun e => e.ck == c)
  | none => false

/-- Stripe says C1 is paid, standing, and names account A. -/
def standing : Stripe → Bool
  | .paid f d r => (f == .none || f == .partly) && (d == .none || d == .open) && r == .acct
  | _ => false

/-- Stripe says C1 was refunded in full or its dispute lost. -/
def reversedAtStripe : Stripe → Bool
  | .paid f d _ => f == .full || ((f == .none || f == .partly) && d == .lost)
  | _ => false

def lostOrFailed : Stripe → Bool
  | .expired _ | .bankFailed _ => true
  | x => reversedAtStripe x

/-! ## The rules, proven over the whole finite domain (the kernel checks every case) -/

/-- C1 ends up on a paid record of A that did not hold it only when Stripe says paid, standing, for A, with no tombstone. -/
theorem only_standing_payments_are_recorded :
    allStripe.all (fun x => allStore.all (fun s =>
      !(paidHas (settle x s).2 .c1 && !paidHas s .c1) || (standing x && !s.gone1))) = true := by decide +kernel

/-- A full refund or a lost dispute on a checkout naming A leaves C1 on no record of A, with no marker, vote or pending record. -/
theorem reversed_is_removed :
    allStripe.all (fun x => allStore.all (fun s =>
      !(reversedAtStripe x && linked (match x with | .paid _ _ r => r | _ => .none)) ||
        (let s' := (settle x s).2; !has s' .c1 && !s'.ok1 && !s'.vote1 && s'.pend != some .c1))) = true := by decide +kernel

/-- A refunded, lost, failed or expired checkout is never newly added to any record (paid or claimed). -/
theorem never_added_when_lost_or_failed :
    allStripe.all (fun x => allStore.all (fun s =>
      !lostOrFailed x || !(has (settle x s).2 .c1 && !has s .c1))) = true := by decide +kernel

/-- A partial refund leaves the payment standing: with no tombstone it is on A's paid record afterwards. -/
theorem partial_refund_stays :
    allDispute.all (fun d => allStore.all (fun s =>
      !(d == .none || d == .open) || s.gone1 || paidHas (settle (.paid .partly d .acct) s).2 .c1)) = true := by decide +kernel

/-- A tombstoned checkout that Stripe says is paid, refunded or lost, for A, is on no record of A after settle, with no
marker, vote or pending record: a deletion written back is taken off again. (When Stripe can't say, or the answer isn't
A's, nothing changes: `unavailable_changes_nothing`.) -/
theorem tombstoned_is_off_after_settle :
    allStripe.all (fun x => allStore.all (fun s =>
      !(s.gone1 && (verdict x == .paid || verdict x == .reversed true)) ||
        (let s' := (settle x s).2; !has s' .c1 && !s'.ok1 && !s'.vote1 && s'.pend != some .c1))) = true := by decide +kernel

/-- A tombstoned checkout is never written to A's record or its pending record, whatever Stripe says. -/
theorem tombstone_blocks :
    allStripe.all (fun x => allStore.all (fun s =>
      !s.gone1 || (let s' := (settle x s).2;
        (!has s' .c1 || has s .c1) && (s'.pend != some .c1 || s.pend == some .c1)))) = true := by decide +kernel

/-- Settling twice ends in the same store as settling once. -/
theorem idempotent :
    allStripe.all (fun x => allStore.all (fun s =>
      (settle x (settle x s).2).2 == (settle x s).2)) = true := by decide +kernel

/-- A second answer from Stripe for C1 never drops payment C2 from A's record, unless C2 was deleted on request. -/
theorem other_payment_kept :
    allStripe.all (fun x => allStore.all (fun s =>
      !(has s .c2 && !s.gone2) || has (settle x s).2 .c2)) = true := by decide +kernel

/-- A paid, standing payment for A with no tombstone is on A's paid record with its PaymentIntent and marker, and no pending record names it. -/
theorem standing_is_recorded :
    allStripe.all (fun x => allStore.all (fun s =>
      !(standing x && !s.gone1) ||
        (let s' := (settle x s).2; holds s'.pro && s'.ok1 && s'.pend != some .c1))) = true := by decide +kernel

/-- A bank payment still clearing never grants anything: A's record and C1's marker are as they were. -/
theorem pending_never_grants :
    allRef.all (fun r => allStore.all (fun s =>
      let s' := (settle (.clearing r) s).2; s'.pro == s.pro && s'.ok1 == s.ok1)) = true := by decide +kernel

/-- When Stripe can't say (down, an unclear refund, an unread dispute), nothing is written or removed. -/
theorem unavailable_changes_nothing :
    allStripe.all (fun x => allStore.all (fun s =>
      verdict x != .unavailable || (settle x s).2 == s)) = true := by decide +kernel

/-! ## Stronger forms, for every store (any record, any length), not only the finite domain -/

theorem unavailable_changes_nothing_all (x : Stripe) (s : Store) (h : verdict x = .unavailable) :
    (settle x s).2 = s := by
  simp [settle, h, apply]

theorem not_a_preorder_changes_nothing_all (x : Stripe) (s : Store) (h : verdict x = .notAPreorder) :
    (settle x s).2 = s := by
  simp [settle, h, apply]

/-- A tombstoned checkout: a paid answer writes no record and no marker, and takes C1 off as a refund does, for any
record of any length. -/
theorem tombstone_blocks_paid_all (s : Store) (h : s.gone1 = true) :
    (apply .paid s).2 = (dropPending (removePayment s).1).1 := by
  simp [apply, recordPayment, h]

end Settle
