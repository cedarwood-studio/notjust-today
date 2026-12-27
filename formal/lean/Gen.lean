/-
Prints the conformance cases from the model (Settle.lean) as JSON, for src/server/settle.conformance.test.ts.
  lake exe gen > ../../src/server/settle.conformance.json
Two tables, because settle() is apply(verifyCheckout(...)):
  - `verdicts`: every Stripe answer in the finite domain and the verdict the model gives it;
  - `stores`: every store in the finite domain and, for each verdict, the outcome and the store after.
Each verdict is reached in the test through `via`, the first Stripe answer in the domain the model gives it.
-/
import Settle
namespace Settle

def Ref.code : Ref → String | .acct => "acct" | .none => "none"
def Refund.code : Refund → String | .none => "none" | .partly => "partial" | .full => "full" | .unclear => "unclear"
def Dispute.code : Dispute → String | .none => "none" | .open => "open" | .lost => "lost" | .unread => "unread"

def Stripe.code : Stripe → String
  | .notFound => "notFound"
  | .down => "down"
  | .otherLink => "otherLink"
  | .expired r => s!"expired {r.code}"
  | .clearing r => s!"clearing {r.code}"
  | .bankFailed r => s!"bankFailed {r.code}"
  | .paid f d r => s!"paid {f.code} {d.code} {r.code}"

def Verdict.code : Verdict → String
  | .paid => "paid"
  | .pending l => s!"pending {if l then "acct" else "none"}"
  | .failed l => s!"failed {if l then "acct" else "none"}"
  | .reversed l => s!"reversed {if l then "acct" else "none"}"
  | .unlinked => "unlinked"
  | .notAPreorder => "not_a_preorder"
  | .unavailable => "unavailable"

def Outcome.code : Outcome → String
  | .recorded => "recorded" | .removed => "removed" | .pending => "pending" | .pendingFailed => "pending_failed"
  | .unlinked => "unlinked" | .tombstoned => "tombstoned" | .nothing => "nothing" | .unavailable => "unavailable"

def Entry.code (e : Entry) : String := match e.ck with
  | .c1 => if e.pi then "c1" else "c1~"
  | .c2 => "c2"

def b (x : Bool) : String := if x then "1" else "0"

/-- `pro|ok1|vote1|gone1|gone2|pend`, for example `paid:c2,c1|1|0|0|0|-`. -/
def Store.code (s : Store) : String :=
  let pro := match s.pro with
    | none => "-"
    | some r => (if r.claimed then "claimed:" else "paid:") ++ ",".intercalate (r.ids.map Entry.code)
  let pend := match s.pend with | none => "-" | some .c1 => "c1" | some .c2 => "c2"
  s!"{pro}|{b s.ok1}|{b s.vote1}|{b s.gone1}|{b s.gone2}|{pend}"

end Settle
open Settle

def q (s : String) : String := "\"" ++ s ++ "\""

def main : IO Unit := do
  let verdictRows := allStripe.map fun x => s!"    [{q x.code}, {q (verdict x).code}]"
  let via := allVerdict.map fun v =>
    match allStripe.find? (fun x => verdict x == v) with
    | some x => s!"    [{q v.code}, {q x.code}]"
    | none => s!"    [{q v.code}, null]"
  let storeRows := allStore.map fun s =>
    let outs := allVerdict.map fun v => let (o, s') := apply v s; s!"[{q o.code}, {q s'.code}]"
    s!"    [{q s.code}, [{", ".intercalate outs}]]"
  IO.println "{"
  IO.println "  \"generatedBy\": \"formal/lean (lake exe gen); do not edit by hand\","
  IO.println "  \"verdicts\": ["
  IO.println (",\n".intercalate verdictRows)
  IO.println "  ],"
  IO.println "  \"via\": ["
  IO.println (",\n".intercalate via)
  IO.println "  ],"
  IO.println "  \"stores\": ["
  IO.println (",\n".intercalate storeRows)
  IO.println "  ]"
  IO.println "}"
