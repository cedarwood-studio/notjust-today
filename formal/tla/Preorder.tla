------------------------------ MODULE Preorder ------------------------------
(***************************************************************************)
(* The preorder's records for one account (A) and the writers that race on *)
(* them, over a store whose reads can be stale.                            *)
(*                                                                         *)
(* What is modeled, against the code on origin/master:                     *)
(*   - Stripe's truth per checkout: open, clearing (a bank payment), paid, *)
(*     refunded (a full refund or a lost dispute: settle treats them the   *)
(*     same), failed (a failed bank debit or an expired checkout). A       *)
(*     partial refund or an open dispute leaves "paid".                    *)
(*   - The store: `pro:A` (the paid record, its payments in order), `pend:A`*)
(*     and `gone:<c>` (tombstones). A read returns the latest value or any *)
(*     value the key held since the last Tick; a Tick stands for the       *)
(*     store's staleness window (about a minute) passing.                  *)
(*   - settle() (settle.ts with pro-account.ts) as read, decide and write  *)
(*     steps; Stripe is read fresh. It is run by the webhook, the thanks   *)
(*     page and the pending recheck, which can each run at any time (a     *)
(*     webhook retry, a revisit), so they are one kind of process here.    *)
(*   - The daily refund check (recheckRefund in index.ts): the newest      *)
(*     payment on the record only.                                         *)
(*   - A deletion request (deleteAccountData in pro-account.ts), given    *)
(*     Stripe's checkouts for the account, read before it starts.         *)
(*   - The planned in-Worker sweep: it calls settle() for a checkout,      *)
(*     after reading the deletion hold (`sweep:hold`); `delete` writes the *)
(*     hold and waits a minute first.                                      *)
(*   - A final phase: everything else has stopped, the window has passed, *)
(*     and the fallbacks run once (the sweep over every checkout, or      *)
(*     without it the refund check and the pending recheck). Converged is  *)
(*     checked there: what eventually holds once things go quiet.         *)
(*                                                                         *)
(* Left out: the votes, ideas and markers; store write failures and        *)
(* converged(); timeouts and caps; the two-minute guard of the admin       *)
(* command; `sync`; MAX_IDS; more than one account.                        *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS CK,              \* the account's checkouts
          NONE,
          NSettlers,       \* settle() runs at arbitrary times (webhook, thanks page, pending recheck)
          WithRecheck,     \* the daily refund check runs once, at an arbitrary time
          WithDelete,      \* a deletion request for the account
          WithHold,        \* delete writes `sweep:hold` and waits a minute (the sweep design)
          WithSweep,       \* the in-Worker sweep: one settle() at an arbitrary time, and the final pass
          SweepFast,       \* a sweep run finishes inside one staleness window
          MaxTicks,
          InitStripe,      \* Stripe's state for each checkout at the start
          InitPro,         \* the record at the start
          Pinned,          \* TRUE: settle1 and settle2 each settle a different checkout (each payment's webhook arrives)
          Stale,           \* FALSE: every read is fresh (a strongly consistent store)
          StaleFinal       \* TRUE: the final pass can read values older than its own writes

Range(s) == {s[i] : i \in DOMAIN s}
StripeNext(st) == CASE st = "open" -> {"paid", "clearing", "failed"}
              [] st = "clearing" -> {"paid", "failed"}
              [] st = "paid" -> {"refunded"}
              [] OTHER -> {}
Settlers == {"settle" \o ToString(i) : i \in 1..NSettlers}
AllOpen == [c \in CK |-> "open"]
AllPaid == [c \in CK |-> "paid"]
Empty == <<>>
RecordOne == <<CHOOSE x \in CK : TRUE>>
First == CHOOSE x \in CK : TRUE
PinOf(p) == IF p = "settle1" \/ Cardinality(CK) = 1 THEN First ELSE CHOOSE x \in CK : x # First
C1PaidC2Open == [c \in CK |-> IF c = CHOOSE x \in CK : TRUE THEN "paid" ELSE "open"]

(* --algorithm Preorder
variables
  stripe = InitStripe,
  pro = InitPro, proS = {},
  pend = NONE, pendS = {},
  gone = [c \in CK |-> FALSE], goneS = [c \in CK |-> {}],
  hold = FALSE, holdS = {},
  ticks = 0,
  quiet = FALSE,
  sweeping = FALSE,
  \* history, for stating the properties
  removed = [c \in CK |-> FALSE],   \* a refund's removal finished and the record didn't hold it then
  missed = [c \in CK |-> FALSE],    \* a refund's removal finished and the record still held it
  dropped = [c \in CK |-> FALSE],   \* a paid, standing, untombstoned payment left the record, by recordPayment's write
  droppedByRemoval = [c \in CK |-> FALSE], \* the same, by a refund's removal of another payment
  tookOff = [c \in CK |-> FALSE],   \* a refund's removal took the payment off the record
  missedByDelete = {},              \* payments the deletion took off the record without a tombstone
  deleted = FALSE, deletedSet = {},
  finalDone = FALSE;

define
  \* The final pass runs alone, in one place: it reads its own writes (StaleFinal FALSE).
  Stalish == Stale /\ (~quiet \/ StaleFinal)
  ReadPro == IF Stalish THEN {pro} \cup proS ELSE {pro}
  ReadPend == IF Stalish THEN {pend} \cup pendS ELSE {pend}
  ReadGone(c) == IF Stalish THEN {gone[c]} \cup goneS[c] ELSE {gone[c]}
  ReadHold == IF Stalish THEN {hold} \cup holdS ELSE {hold}
  Standing(c) == stripe[c] = "paid" /\ ~gone[c]
  \* removePayment's write: the record read, without ck, and without any other payment whose tombstone it reads as there.
  RemoveKept(h, ck, gs) == SelectSeq(h, LAMBDA x : x # ck /\ ~gs[x])
  GoneReads == {f \in [CK -> BOOLEAN] : \A i \in CK : f[i] \in ReadGone(i)}
  DropsOf(v) == [c \in CK |-> dropped[c] \/ (c \in Range(pro) /\ c \notin Range(v) /\ Standing(c))]
  RemovalDropsOf(v) == [c \in CK |-> droppedByRemoval[c] \/ (c \in Range(pro) /\ c \notin Range(v) /\ Standing(c))]

  (* The control: a refund, once removed, is never written back. The handover's first known race. *)
  NoWriteBack == \A c \in CK : removed[c] => c \notin Range(pro)
  (* The documented form: a payment taken off the record for its refund is never written back. *)
  NoWriteBackAfterTakeOff == \A c \in CK : tookOff[c] => c \notin Range(pro)
  (* A refund's removal never leaves the payment on the record. *)
  NoMissedRemoval == \A c \in CK : ~missed[c]
  (* A deletion request's checkouts are never on the record or the pending record afterwards. *)
  TombstoneHolds == deleted => \A c \in deletedSet : c \notin Range(pro) /\ pend # c
  (* A paid, standing payment on the record is never dropped from it while it stands. *)
  NoDrop == \A c \in CK : ~dropped[c]
  NoDropByRemoval == \A c \in CK : ~droppedByRemoval[c]
  (* A deletion leaves a tombstone for every payment it takes off the record. *)
  DeletionTombstonesAll == missedByDelete = {}
  (* A tombstone is never written for a checkout still open (one a buyer could still pay): only for a payment. *)
  TombstonesArePayments == \A c \in CK : gone[c] => stripe[c] # "open"
  (* Once quiet and the fallbacks have run, the record is what Stripe says. *)
  ConvergedPaid == finalDone => \A c \in CK : Standing(c) /\ c \notin deletedSet => c \in Range(pro)
  ConvergedRefund == finalDone => \A c \in CK : stripe[c] # "paid" => c \notin Range(pro)
  ConvergedDeleted == finalDone => \A c \in deletedSet : c \notin Range(pro)
  (* Once quiet and the fallbacks have run, a payment the deletion took off the record is not back on it. *)
  DeletedStaysDeleted == finalDone => missedByDelete \cap Range(pro) = {}
  ConvergedPending == finalDone => (pend # NONE => stripe[pend] = "clearing")
  TypeOK == /\ pro \in Seq(CK) /\ pend \in CK \cup {NONE}
end define;

\* settle(): verifyCheckout (a fresh read of Stripe), then apply().
procedure SettleP(ck = NONE)
variables v = "", held = <<>>;
begin
S1: v := stripe[ck];
    if v = "paid" then goto P1;
    elsif v = "clearing" then goto W1;
    elsif v = "failed" then goto D1;
    elsif v = "refunded" then goto M1;
    else goto SRet;
    end if;
\* recordPayment: the tombstone, the record, then the other payments' tombstones just before the write.
P1: with g \in ReadGone(ck) do
      if g then goto G1; else goto P2; end if;
    end with;
P2: with h \in ReadPro do held := h; end with;
    if ck \in Range(held) then goto D1; end if;
P3: with gs \in {f \in [CK -> BOOLEAN] : \A i \in CK : f[i] \in ReadGone(i)} do
      with nv = SelectSeq(Append(held, ck), LAMBDA x : x = ck \/ ~gs[x]) do
        dropped := DropsOf(nv) || pro := nv || proS := proS \cup {pro};
      end with;
    end with;
    goto D1;
\* Deleted on request: removePayment, as for a refund (a record written back still holds it), then dropPending.
G1: with h \in ReadPro do held := h; end with;
    if ck \notin Range(held) then goto D1; end if;
G2: with gs \in GoneReads do
      droppedByRemoval := RemovalDropsOf(RemoveKept(held, ck, gs)) || pro := RemoveKept(held, ck, gs) || proS := proS \cup {pro};
    end with;
\* dropPending
D1: with p \in ReadPend do
      if p = ck then pend := NONE || pendS := pendS \cup {pend}; end if;
    end with;
    goto SRet;
\* writePending
W1: with p \in ReadPend do
      if p = ck then goto SRet; else goto W2; end if;
    end with;
W2: with g \in ReadGone(ck) do
      if g then goto SRet; else goto W3; end if;
    end with;
W3: pend := ck || pendS := pendS \cup {pend};
    goto SRet;
\* removePayment, then dropPending
M1: with h \in ReadPro do held := h; end with;
    if ck \notin Range(held) then goto M3; end if;
M2: with gs \in GoneReads do
      droppedByRemoval := RemovalDropsOf(RemoveKept(held, ck, gs)) || pro := RemoveKept(held, ck, gs) || proS := proS \cup {pro};
    end with;
    tookOff[ck] := TRUE;
M3: with p \in ReadPend do
      if p = ck then pend := NONE || pendS := pendS \cup {pend}; end if;
    end with;
    if ck \in Range(pro) then missed[ck] := TRUE; else removed[ck] := TRUE; end if;
SRet: return;
end procedure;

\* The daily refund check: the record's newest payment only, then removePayment.
procedure RecheckP()
variables rheld = <<>>, last = NONE;
begin
R1: with h \in ReadPro do rheld := h; end with;
    if rheld = <<>> then goto RRet; end if;
R2: last := rheld[Len(rheld)];
    if stripe[last] # "refunded" then goto RRet; end if;
R3: with h \in ReadPro, gs \in GoneReads do
      if last \in Range(h) then
        droppedByRemoval := RemovalDropsOf(RemoveKept(h, last, gs)) || pro := RemoveKept(h, last, gs) || proS := proS \cup {pro};
        removed[last] := TRUE || tookOff[last] := TRUE;
      elsif last \in Range(pro) then missed[last] := TRUE;
      else removed[last] := TRUE;
      end if;
    end with;
RRet: return;
end procedure;

process settler \in Settlers
variables mine = NONE;
begin
T0: with c \in (IF Pinned THEN {PinOf(self)} ELSE CK) do mine := c; end with;
T1: call SettleP(mine);
end process;

process recheck = "recheck"
begin
Q0: if WithRecheck then call RecheckP(); end if;
end process;

\* The in-Worker sweep, once at an arbitrary time: reads the hold, then settles one checkout.
process sweeper = "sweep"
variables sc = NONE;
begin
V0: if ~WithSweep then goto VDone; end if;
V1: with hv \in ReadHold do
      if WithHold /\ hv then goto VDone; else sweeping := TRUE; end if;
    end with;
V2: with c \in CK do sc := c; end with;
V3: call SettleP(sc);
V4: sweeping := FALSE;
VDone: skip;
end process;

\* deleteAccountData: Stripe's checkouts for the account, listed before the request runs. With one still open it refuses and
\* writes nothing; otherwise (the hold and a minute's wait,) it reads the record and the pending record, tombstones every
\* payment (paid, clearing or refunded: never a failed or expired checkout), then deletes.
process deleter = "delete"
variables dpro = <<>>, dpend = NONE, dck = {}, t0 = 0;
begin
X0: if ~WithDelete then goto XDone; end if;
Xs: if \E c \in CK : stripe[c] = "open" then goto XDone;
    else dck := {c \in CK : stripe[c] \in {"paid", "clearing", "refunded"}};
    end if;
Xh: if WithHold then
      hold := TRUE || holdS := holdS \cup {hold};
      t0 := ticks;
    end if;
X1: await ~WithHold \/ ticks > t0;
    with h \in ReadPro, p \in ReadPend do dpro := h; dpend := p; end with;
X2: gone := [c \in CK |-> IF c \in Range(dpro) \/ c = dpend \/ c \in dck THEN TRUE ELSE gone[c]]
      || goneS := [c \in CK |-> goneS[c] \cup {gone[c]}];
X3: if dpend # NONE then pend := NONE || pendS := pendS \cup {pend}; end if;
X4: \* (PlusCal reads assignments in order within a step: the record's last value is read before it is deleted.)
    missedByDelete := Range(pro) \ (Range(dpro) \cup dck \cup (IF dpend = NONE THEN {} ELSE {dpend}));
    pro := <<>> || proS := proS \cup {pro};
    deleted := TRUE;
    deletedSet := Range(dpro) \cup dck \cup (IF dpend = NONE THEN {} ELSE {dpend});
XDone: skip;
end process;

process env = "env"
begin
E: while ~quiet do
     either
       with c \in CK, n \in StripeNext(stripe[c]) do stripe[c] := n; end with;
     or
       goto EDone;
     end either;
   end while;
EDone: skip;
end process;

process clock = "clock"
begin
K: while ticks < MaxTicks do
     await ~(SweepFast /\ sweeping);
     proS := {} || pendS := {} || goneS := [c \in CK |-> {}] || holdS := {};
     ticks := ticks + 1;
   end while;
end process;

\* Everything else has stopped and the window has passed: the fallbacks run once, on fresh reads.
process final = "final"
variables todo = CK, fc = NONE;
begin
F0: await \A p \in (Settlers \cup {"recheck", "sweep", "delete", "env", "clock"}) : pc[p] = "Done";
    quiet := TRUE || proS := {} || pendS := {} || goneS := [c \in CK |-> {}] || holdS := {} || hold := FALSE;
F1: if WithSweep then
Fw:   while todo # {} do
        with c \in todo do fc := c; todo := todo \ {c}; end with;
F2:     call SettleP(fc);
      end while;
    else
      call RecheckP();
F3:   if pend # NONE then call SettleP(pend); end if;
    end if;
F4: finalDone := TRUE;
end process;

end algorithm; *)
\* BEGIN TRANSLATION
VARIABLES pc, stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, ticks, 
          quiet, sweeping, removed, missed, dropped, droppedByRemoval, 
          tookOff, missedByDelete, deleted, deletedSet, finalDone, stack

(* define statement *)
Stalish == Stale /\ (~quiet \/ StaleFinal)
ReadPro == IF Stalish THEN {pro} \cup proS ELSE {pro}
ReadPend == IF Stalish THEN {pend} \cup pendS ELSE {pend}
ReadGone(c) == IF Stalish THEN {gone[c]} \cup goneS[c] ELSE {gone[c]}
ReadHold == IF Stalish THEN {hold} \cup holdS ELSE {hold}
Standing(c) == stripe[c] = "paid" /\ ~gone[c]

RemoveKept(h, ck, gs) == SelectSeq(h, LAMBDA x : x # ck /\ ~gs[x])
GoneReads == {f \in [CK -> BOOLEAN] : \A i \in CK : f[i] \in ReadGone(i)}
DropsOf(v) == [c \in CK |-> dropped[c] \/ (c \in Range(pro) /\ c \notin Range(v) /\ Standing(c))]
RemovalDropsOf(v) == [c \in CK |-> droppedByRemoval[c] \/ (c \in Range(pro) /\ c \notin Range(v) /\ Standing(c))]


NoWriteBack == \A c \in CK : removed[c] => c \notin Range(pro)

NoWriteBackAfterTakeOff == \A c \in CK : tookOff[c] => c \notin Range(pro)

NoMissedRemoval == \A c \in CK : ~missed[c]

TombstoneHolds == deleted => \A c \in deletedSet : c \notin Range(pro) /\ pend # c

NoDrop == \A c \in CK : ~dropped[c]
NoDropByRemoval == \A c \in CK : ~droppedByRemoval[c]

DeletionTombstonesAll == missedByDelete = {}

TombstonesArePayments == \A c \in CK : gone[c] => stripe[c] # "open"

ConvergedPaid == finalDone => \A c \in CK : Standing(c) /\ c \notin deletedSet => c \in Range(pro)
ConvergedRefund == finalDone => \A c \in CK : stripe[c] # "paid" => c \notin Range(pro)
ConvergedDeleted == finalDone => \A c \in deletedSet : c \notin Range(pro)

DeletedStaysDeleted == finalDone => missedByDelete \cap Range(pro) = {}
ConvergedPending == finalDone => (pend # NONE => stripe[pend] = "clearing")
TypeOK == /\ pro \in Seq(CK) /\ pend \in CK \cup {NONE}

VARIABLES ck, v, held, rheld, last, mine, sc, dpro, dpend, dck, t0, todo, fc

vars == << pc, stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
           ticks, quiet, sweeping, removed, missed, dropped, droppedByRemoval, 
           tookOff, missedByDelete, deleted, deletedSet, finalDone, stack, ck, 
           v, held, rheld, last, mine, sc, dpro, dpend, dck, t0, todo, fc >>

ProcSet == (Settlers) \cup {"recheck"} \cup {"sweep"} \cup {"delete"} \cup {"env"} \cup {"clock"} \cup {"final"}

Init == (* Global variables *)
        /\ stripe = InitStripe
        /\ pro = InitPro
        /\ proS = {}
        /\ pend = NONE
        /\ pendS = {}
        /\ gone = [c \in CK |-> FALSE]
        /\ goneS = [c \in CK |-> {}]
        /\ hold = FALSE
        /\ holdS = {}
        /\ ticks = 0
        /\ quiet = FALSE
        /\ sweeping = FALSE
        /\ removed = [c \in CK |-> FALSE]
        /\ missed = [c \in CK |-> FALSE]
        /\ dropped = [c \in CK |-> FALSE]
        /\ droppedByRemoval = [c \in CK |-> FALSE]
        /\ tookOff = [c \in CK |-> FALSE]
        /\ missedByDelete = {}
        /\ deleted = FALSE
        /\ deletedSet = {}
        /\ finalDone = FALSE
        (* Procedure SettleP *)
        /\ ck = [ self \in ProcSet |-> NONE]
        /\ v = [ self \in ProcSet |-> ""]
        /\ held = [ self \in ProcSet |-> <<>>]
        (* Procedure RecheckP *)
        /\ rheld = [ self \in ProcSet |-> <<>>]
        /\ last = [ self \in ProcSet |-> NONE]
        (* Process settler *)
        /\ mine = [self \in Settlers |-> NONE]
        (* Process sweeper *)
        /\ sc = NONE
        (* Process deleter *)
        /\ dpro = <<>>
        /\ dpend = NONE
        /\ dck = {}
        /\ t0 = 0
        (* Process final *)
        /\ todo = CK
        /\ fc = NONE
        /\ stack = [self \in ProcSet |-> << >>]
        /\ pc = [self \in ProcSet |-> CASE self \in Settlers -> "T0"
                                        [] self = "recheck" -> "Q0"
                                        [] self = "sweep" -> "V0"
                                        [] self = "delete" -> "X0"
                                        [] self = "env" -> "E"
                                        [] self = "clock" -> "K"
                                        [] self = "final" -> "F0"]

S1(self) == /\ pc[self] = "S1"
            /\ v' = [v EXCEPT ![self] = stripe[ck[self]]]
            /\ IF v'[self] = "paid"
                  THEN /\ pc' = [pc EXCEPT ![self] = "P1"]
                  ELSE /\ IF v'[self] = "clearing"
                             THEN /\ pc' = [pc EXCEPT ![self] = "W1"]
                             ELSE /\ IF v'[self] = "failed"
                                        THEN /\ pc' = [pc EXCEPT ![self] = "D1"]
                                        ELSE /\ IF v'[self] = "refunded"
                                                   THEN /\ pc' = [pc EXCEPT ![self] = "M1"]
                                                   ELSE /\ pc' = [pc EXCEPT ![self] = "SRet"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, held, 
                            rheld, last, mine, sc, dpro, dpend, dck, t0, todo, 
                            fc >>

P1(self) == /\ pc[self] = "P1"
            /\ \E g \in ReadGone(ck[self]):
                 IF g
                    THEN /\ pc' = [pc EXCEPT ![self] = "G1"]
                    ELSE /\ pc' = [pc EXCEPT ![self] = "P2"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, held, 
                            rheld, last, mine, sc, dpro, dpend, dck, t0, todo, 
                            fc >>

P2(self) == /\ pc[self] = "P2"
            /\ \E h \in ReadPro:
                 held' = [held EXCEPT ![self] = h]
            /\ IF ck[self] \in Range(held'[self])
                  THEN /\ pc' = [pc EXCEPT ![self] = "D1"]
                  ELSE /\ pc' = [pc EXCEPT ![self] = "P3"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, 
                            rheld, last, mine, sc, dpro, dpend, dck, t0, todo, 
                            fc >>

P3(self) == /\ pc[self] = "P3"
            /\ \E gs \in {f \in [CK -> BOOLEAN] : \A i \in CK : f[i] \in ReadGone(i)}:
                 LET nv == SelectSeq(Append(held[self], ck[self]), LAMBDA x : x = ck[self] \/ ~gs[x]) IN
                   /\ dropped' = DropsOf(nv)
                   /\ pro' = nv
                   /\ proS' = (proS \cup {pro})
            /\ pc' = [pc EXCEPT ![self] = "D1"]
            /\ UNCHANGED << stripe, pend, pendS, gone, goneS, hold, holdS, 
                            ticks, quiet, sweeping, removed, missed, 
                            droppedByRemoval, tookOff, missedByDelete, deleted, 
                            deletedSet, finalDone, stack, ck, v, held, rheld, 
                            last, mine, sc, dpro, dpend, dck, t0, todo, fc >>

G1(self) == /\ pc[self] = "G1"
            /\ \E h \in ReadPro:
                 held' = [held EXCEPT ![self] = h]
            /\ IF ck[self] \notin Range(held'[self])
                  THEN /\ pc' = [pc EXCEPT ![self] = "D1"]
                  ELSE /\ pc' = [pc EXCEPT ![self] = "G2"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, 
                            rheld, last, mine, sc, dpro, dpend, dck, t0, todo, 
                            fc >>

G2(self) == /\ pc[self] = "G2"
            /\ \E gs \in GoneReads:
                 /\ droppedByRemoval' = RemovalDropsOf(RemoveKept(held[self], ck[self], gs))
                 /\ pro' = RemoveKept(held[self], ck[self], gs)
                 /\ proS' = (proS \cup {pro})
            /\ pc' = [pc EXCEPT ![self] = "D1"]
            /\ UNCHANGED << stripe, pend, pendS, gone, goneS, hold, holdS, 
                            ticks, quiet, sweeping, removed, missed, dropped, 
                            tookOff, missedByDelete, deleted, deletedSet, 
                            finalDone, stack, ck, v, held, rheld, last, mine, 
                            sc, dpro, dpend, dck, t0, todo, fc >>

D1(self) == /\ pc[self] = "D1"
            /\ \E p \in ReadPend:
                 IF p = ck[self]
                    THEN /\ /\ pend' = NONE
                            /\ pendS' = (pendS \cup {pend})
                    ELSE /\ TRUE
                         /\ UNCHANGED << pend, pendS >>
            /\ pc' = [pc EXCEPT ![self] = "SRet"]
            /\ UNCHANGED << stripe, pro, proS, gone, goneS, hold, holdS, ticks, 
                            quiet, sweeping, removed, missed, dropped, 
                            droppedByRemoval, tookOff, missedByDelete, deleted, 
                            deletedSet, finalDone, stack, ck, v, held, rheld, 
                            last, mine, sc, dpro, dpend, dck, t0, todo, fc >>

W1(self) == /\ pc[self] = "W1"
            /\ \E p \in ReadPend:
                 IF p = ck[self]
                    THEN /\ pc' = [pc EXCEPT ![self] = "SRet"]
                    ELSE /\ pc' = [pc EXCEPT ![self] = "W2"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, held, 
                            rheld, last, mine, sc, dpro, dpend, dck, t0, todo, 
                            fc >>

W2(self) == /\ pc[self] = "W2"
            /\ \E g \in ReadGone(ck[self]):
                 IF g
                    THEN /\ pc' = [pc EXCEPT ![self] = "SRet"]
                    ELSE /\ pc' = [pc EXCEPT ![self] = "W3"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, held, 
                            rheld, last, mine, sc, dpro, dpend, dck, t0, todo, 
                            fc >>

W3(self) == /\ pc[self] = "W3"
            /\ /\ pend' = ck[self]
               /\ pendS' = (pendS \cup {pend})
            /\ pc' = [pc EXCEPT ![self] = "SRet"]
            /\ UNCHANGED << stripe, pro, proS, gone, goneS, hold, holdS, ticks, 
                            quiet, sweeping, removed, missed, dropped, 
                            droppedByRemoval, tookOff, missedByDelete, deleted, 
                            deletedSet, finalDone, stack, ck, v, held, rheld, 
                            last, mine, sc, dpro, dpend, dck, t0, todo, fc >>

M1(self) == /\ pc[self] = "M1"
            /\ \E h \in ReadPro:
                 held' = [held EXCEPT ![self] = h]
            /\ IF ck[self] \notin Range(held'[self])
                  THEN /\ pc' = [pc EXCEPT ![self] = "M3"]
                  ELSE /\ pc' = [pc EXCEPT ![self] = "M2"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, 
                            rheld, last, mine, sc, dpro, dpend, dck, t0, todo, 
                            fc >>

M2(self) == /\ pc[self] = "M2"
            /\ \E gs \in GoneReads:
                 /\ droppedByRemoval' = RemovalDropsOf(RemoveKept(held[self], ck[self], gs))
                 /\ pro' = RemoveKept(held[self], ck[self], gs)
                 /\ proS' = (proS \cup {pro})
            /\ tookOff' = [tookOff EXCEPT ![ck[self]] = TRUE]
            /\ pc' = [pc EXCEPT ![self] = "M3"]
            /\ UNCHANGED << stripe, pend, pendS, gone, goneS, hold, holdS, 
                            ticks, quiet, sweeping, removed, missed, dropped, 
                            missedByDelete, deleted, deletedSet, finalDone, 
                            stack, ck, v, held, rheld, last, mine, sc, dpro, 
                            dpend, dck, t0, todo, fc >>

M3(self) == /\ pc[self] = "M3"
            /\ \E p \in ReadPend:
                 IF p = ck[self]
                    THEN /\ /\ pend' = NONE
                            /\ pendS' = (pendS \cup {pend})
                    ELSE /\ TRUE
                         /\ UNCHANGED << pend, pendS >>
            /\ IF ck[self] \in Range(pro)
                  THEN /\ missed' = [missed EXCEPT ![ck[self]] = TRUE]
                       /\ UNCHANGED removed
                  ELSE /\ removed' = [removed EXCEPT ![ck[self]] = TRUE]
                       /\ UNCHANGED missed
            /\ pc' = [pc EXCEPT ![self] = "SRet"]
            /\ UNCHANGED << stripe, pro, proS, gone, goneS, hold, holdS, ticks, 
                            quiet, sweeping, dropped, droppedByRemoval, 
                            tookOff, missedByDelete, deleted, deletedSet, 
                            finalDone, stack, ck, v, held, rheld, last, mine, 
                            sc, dpro, dpend, dck, t0, todo, fc >>

SRet(self) == /\ pc[self] = "SRet"
              /\ pc' = [pc EXCEPT ![self] = Head(stack[self]).pc]
              /\ v' = [v EXCEPT ![self] = Head(stack[self]).v]
              /\ held' = [held EXCEPT ![self] = Head(stack[self]).held]
              /\ ck' = [ck EXCEPT ![self] = Head(stack[self]).ck]
              /\ stack' = [stack EXCEPT ![self] = Tail(stack[self])]
              /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, 
                              hold, holdS, ticks, quiet, sweeping, removed, 
                              missed, dropped, droppedByRemoval, tookOff, 
                              missedByDelete, deleted, deletedSet, finalDone, 
                              rheld, last, mine, sc, dpro, dpend, dck, t0, 
                              todo, fc >>

SettleP(self) == S1(self) \/ P1(self) \/ P2(self) \/ P3(self) \/ G1(self)
                    \/ G2(self) \/ D1(self) \/ W1(self) \/ W2(self)
                    \/ W3(self) \/ M1(self) \/ M2(self) \/ M3(self)
                    \/ SRet(self)

R1(self) == /\ pc[self] = "R1"
            /\ \E h \in ReadPro:
                 rheld' = [rheld EXCEPT ![self] = h]
            /\ IF rheld'[self] = <<>>
                  THEN /\ pc' = [pc EXCEPT ![self] = "RRet"]
                  ELSE /\ pc' = [pc EXCEPT ![self] = "R2"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, held, 
                            last, mine, sc, dpro, dpend, dck, t0, todo, fc >>

R2(self) == /\ pc[self] = "R2"
            /\ last' = [last EXCEPT ![self] = rheld[self][Len(rheld[self])]]
            /\ IF stripe[last'[self]] # "refunded"
                  THEN /\ pc' = [pc EXCEPT ![self] = "RRet"]
                  ELSE /\ pc' = [pc EXCEPT ![self] = "R3"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, held, 
                            rheld, mine, sc, dpro, dpend, dck, t0, todo, fc >>

R3(self) == /\ pc[self] = "R3"
            /\ \E h \in ReadPro:
                 \E gs \in GoneReads:
                   IF last[self] \in Range(h)
                      THEN /\ /\ droppedByRemoval' = RemovalDropsOf(RemoveKept(h, last[self], gs))
                              /\ pro' = RemoveKept(h, last[self], gs)
                              /\ proS' = (proS \cup {pro})
                           /\ /\ removed' = [removed EXCEPT ![last[self]] = TRUE]
                              /\ tookOff' = [tookOff EXCEPT ![last[self]] = TRUE]
                           /\ UNCHANGED missed
                      ELSE /\ IF last[self] \in Range(pro)
                                 THEN /\ missed' = [missed EXCEPT ![last[self]] = TRUE]
                                      /\ UNCHANGED removed
                                 ELSE /\ removed' = [removed EXCEPT ![last[self]] = TRUE]
                                      /\ UNCHANGED missed
                           /\ UNCHANGED << pro, proS, droppedByRemoval, 
                                           tookOff >>
            /\ pc' = [pc EXCEPT ![self] = "RRet"]
            /\ UNCHANGED << stripe, pend, pendS, gone, goneS, hold, holdS, 
                            ticks, quiet, sweeping, dropped, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, held, 
                            rheld, last, mine, sc, dpro, dpend, dck, t0, todo, 
                            fc >>

RRet(self) == /\ pc[self] = "RRet"
              /\ pc' = [pc EXCEPT ![self] = Head(stack[self]).pc]
              /\ rheld' = [rheld EXCEPT ![self] = Head(stack[self]).rheld]
              /\ last' = [last EXCEPT ![self] = Head(stack[self]).last]
              /\ stack' = [stack EXCEPT ![self] = Tail(stack[self])]
              /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, 
                              hold, holdS, ticks, quiet, sweeping, removed, 
                              missed, dropped, droppedByRemoval, tookOff, 
                              missedByDelete, deleted, deletedSet, finalDone, 
                              ck, v, held, mine, sc, dpro, dpend, dck, t0, 
                              todo, fc >>

RecheckP(self) == R1(self) \/ R2(self) \/ R3(self) \/ RRet(self)

T0(self) == /\ pc[self] = "T0"
            /\ \E c \in (IF Pinned THEN {PinOf(self)} ELSE CK):
                 mine' = [mine EXCEPT ![self] = c]
            /\ pc' = [pc EXCEPT ![self] = "T1"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, stack, ck, v, held, 
                            rheld, last, sc, dpro, dpend, dck, t0, todo, fc >>

T1(self) == /\ pc[self] = "T1"
            /\ /\ ck' = [ck EXCEPT ![self] = mine[self]]
               /\ stack' = [stack EXCEPT ![self] = << [ procedure |->  "SettleP",
                                                        pc        |->  "Done",
                                                        v         |->  v[self],
                                                        held      |->  held[self],
                                                        ck        |->  ck[self] ] >>
                                                    \o stack[self]]
            /\ v' = [v EXCEPT ![self] = ""]
            /\ held' = [held EXCEPT ![self] = <<>>]
            /\ pc' = [pc EXCEPT ![self] = "S1"]
            /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                            holdS, ticks, quiet, sweeping, removed, missed, 
                            dropped, droppedByRemoval, tookOff, missedByDelete, 
                            deleted, deletedSet, finalDone, rheld, last, mine, 
                            sc, dpro, dpend, dck, t0, todo, fc >>

settler(self) == T0(self) \/ T1(self)

Q0 == /\ pc["recheck"] = "Q0"
      /\ IF WithRecheck
            THEN /\ stack' = [stack EXCEPT !["recheck"] = << [ procedure |->  "RecheckP",
                                                               pc        |->  "Done",
                                                               rheld     |->  rheld["recheck"],
                                                               last      |->  last["recheck"] ] >>
                                                           \o stack["recheck"]]
                 /\ rheld' = [rheld EXCEPT !["recheck"] = <<>>]
                 /\ last' = [last EXCEPT !["recheck"] = NONE]
                 /\ pc' = [pc EXCEPT !["recheck"] = "R1"]
            ELSE /\ pc' = [pc EXCEPT !["recheck"] = "Done"]
                 /\ UNCHANGED << stack, rheld, last >>
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, ck, v, held, mine, sc, dpro, 
                      dpend, dck, t0, todo, fc >>

recheck == Q0

V0 == /\ pc["sweep"] = "V0"
      /\ IF ~WithSweep
            THEN /\ pc' = [pc EXCEPT !["sweep"] = "VDone"]
            ELSE /\ pc' = [pc EXCEPT !["sweep"] = "V1"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                      mine, sc, dpro, dpend, dck, t0, todo, fc >>

V1 == /\ pc["sweep"] = "V1"
      /\ \E hv \in ReadHold:
           IF WithHold /\ hv
              THEN /\ pc' = [pc EXCEPT !["sweep"] = "VDone"]
                   /\ UNCHANGED sweeping
              ELSE /\ sweeping' = TRUE
                   /\ pc' = [pc EXCEPT !["sweep"] = "V2"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, removed, missed, dropped, droppedByRemoval, 
                      tookOff, missedByDelete, deleted, deletedSet, finalDone, 
                      stack, ck, v, held, rheld, last, mine, sc, dpro, dpend, 
                      dck, t0, todo, fc >>

V2 == /\ pc["sweep"] = "V2"
      /\ \E c \in CK:
           sc' = c
      /\ pc' = [pc EXCEPT !["sweep"] = "V3"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                      mine, dpro, dpend, dck, t0, todo, fc >>

V3 == /\ pc["sweep"] = "V3"
      /\ /\ ck' = [ck EXCEPT !["sweep"] = sc]
         /\ stack' = [stack EXCEPT !["sweep"] = << [ procedure |->  "SettleP",
                                                     pc        |->  "V4",
                                                     v         |->  v["sweep"],
                                                     held      |->  held["sweep"],
                                                     ck        |->  ck["sweep"] ] >>
                                                 \o stack["sweep"]]
      /\ v' = [v EXCEPT !["sweep"] = ""]
      /\ held' = [held EXCEPT !["sweep"] = <<>>]
      /\ pc' = [pc EXCEPT !["sweep"] = "S1"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, rheld, last, mine, sc, dpro, 
                      dpend, dck, t0, todo, fc >>

V4 == /\ pc["sweep"] = "V4"
      /\ sweeping' = FALSE
      /\ pc' = [pc EXCEPT !["sweep"] = "VDone"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, removed, missed, dropped, droppedByRemoval, 
                      tookOff, missedByDelete, deleted, deletedSet, finalDone, 
                      stack, ck, v, held, rheld, last, mine, sc, dpro, dpend, 
                      dck, t0, todo, fc >>

VDone == /\ pc["sweep"] = "VDone"
         /\ TRUE
         /\ pc' = [pc EXCEPT !["sweep"] = "Done"]
         /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                         holdS, ticks, quiet, sweeping, removed, missed, 
                         dropped, droppedByRemoval, tookOff, missedByDelete, 
                         deleted, deletedSet, finalDone, stack, ck, v, held, 
                         rheld, last, mine, sc, dpro, dpend, dck, t0, todo, fc >>

sweeper == V0 \/ V1 \/ V2 \/ V3 \/ V4 \/ VDone

X0 == /\ pc["delete"] = "X0"
      /\ IF ~WithDelete
            THEN /\ pc' = [pc EXCEPT !["delete"] = "XDone"]
            ELSE /\ pc' = [pc EXCEPT !["delete"] = "Xs"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                      mine, sc, dpro, dpend, dck, t0, todo, fc >>

Xs == /\ pc["delete"] = "Xs"
      /\ IF \E c \in CK : stripe[c] = "open"
            THEN /\ pc' = [pc EXCEPT !["delete"] = "XDone"]
                 /\ dck' = dck
            ELSE /\ dck' = {c \in CK : stripe[c] \in {"paid", "clearing", "refunded"}}
                 /\ pc' = [pc EXCEPT !["delete"] = "Xh"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                      mine, sc, dpro, dpend, t0, todo, fc >>

Xh == /\ pc["delete"] = "Xh"
      /\ IF WithHold
            THEN /\ /\ hold' = TRUE
                    /\ holdS' = (holdS \cup {hold})
                 /\ t0' = ticks
            ELSE /\ TRUE
                 /\ UNCHANGED << hold, holdS, t0 >>
      /\ pc' = [pc EXCEPT !["delete"] = "X1"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, ticks, 
                      quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                      mine, sc, dpro, dpend, dck, todo, fc >>

X1 == /\ pc["delete"] = "X1"
      /\ ~WithHold \/ ticks > t0
      /\ \E h \in ReadPro:
           \E p \in ReadPend:
             /\ dpro' = h
             /\ dpend' = p
      /\ pc' = [pc EXCEPT !["delete"] = "X2"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                      mine, sc, dck, t0, todo, fc >>

X2 == /\ pc["delete"] = "X2"
      /\ /\ gone' = [c \in CK |-> IF c \in Range(dpro) \/ c = dpend \/ c \in dck THEN TRUE ELSE gone[c]]
         /\ goneS' = [c \in CK |-> goneS[c] \cup {gone[c]}]
      /\ pc' = [pc EXCEPT !["delete"] = "X3"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, hold, holdS, ticks, 
                      quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                      mine, sc, dpro, dpend, dck, t0, todo, fc >>

X3 == /\ pc["delete"] = "X3"
      /\ IF dpend # NONE
            THEN /\ /\ pend' = NONE
                    /\ pendS' = (pendS \cup {pend})
            ELSE /\ TRUE
                 /\ UNCHANGED << pend, pendS >>
      /\ pc' = [pc EXCEPT !["delete"] = "X4"]
      /\ UNCHANGED << stripe, pro, proS, gone, goneS, hold, holdS, ticks, 
                      quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                      mine, sc, dpro, dpend, dck, t0, todo, fc >>

X4 == /\ pc["delete"] = "X4"
      /\ missedByDelete' = Range(pro) \ (Range(dpro) \cup dck \cup (IF dpend = NONE THEN {} ELSE {dpend}))
      /\ /\ pro' = <<>>
         /\ proS' = (proS \cup {pro})
      /\ deleted' = TRUE
      /\ deletedSet' = (Range(dpro) \cup dck \cup (IF dpend = NONE THEN {} ELSE {dpend}))
      /\ pc' = [pc EXCEPT !["delete"] = "XDone"]
      /\ UNCHANGED << stripe, pend, pendS, gone, goneS, hold, holdS, ticks, 
                      quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, finalDone, stack, ck, v, held, 
                      rheld, last, mine, sc, dpro, dpend, dck, t0, todo, fc >>

XDone == /\ pc["delete"] = "XDone"
         /\ TRUE
         /\ pc' = [pc EXCEPT !["delete"] = "Done"]
         /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                         holdS, ticks, quiet, sweeping, removed, missed, 
                         dropped, droppedByRemoval, tookOff, missedByDelete, 
                         deleted, deletedSet, finalDone, stack, ck, v, held, 
                         rheld, last, mine, sc, dpro, dpend, dck, t0, todo, fc >>

deleter == X0 \/ Xs \/ Xh \/ X1 \/ X2 \/ X3 \/ X4 \/ XDone

E == /\ pc["env"] = "E"
     /\ IF ~quiet
           THEN /\ \/ /\ \E c \in CK:
                           \E n \in StripeNext(stripe[c]):
                             stripe' = [stripe EXCEPT ![c] = n]
                      /\ pc' = [pc EXCEPT !["env"] = "E"]
                   \/ /\ pc' = [pc EXCEPT !["env"] = "EDone"]
                      /\ UNCHANGED stripe
           ELSE /\ pc' = [pc EXCEPT !["env"] = "EDone"]
                /\ UNCHANGED stripe
     /\ UNCHANGED << pro, proS, pend, pendS, gone, goneS, hold, holdS, ticks, 
                     quiet, sweeping, removed, missed, dropped, 
                     droppedByRemoval, tookOff, missedByDelete, deleted, 
                     deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                     mine, sc, dpro, dpend, dck, t0, todo, fc >>

EDone == /\ pc["env"] = "EDone"
         /\ TRUE
         /\ pc' = [pc EXCEPT !["env"] = "Done"]
         /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, 
                         holdS, ticks, quiet, sweeping, removed, missed, 
                         dropped, droppedByRemoval, tookOff, missedByDelete, 
                         deleted, deletedSet, finalDone, stack, ck, v, held, 
                         rheld, last, mine, sc, dpro, dpend, dck, t0, todo, fc >>

env == E \/ EDone

K == /\ pc["clock"] = "K"
     /\ IF ticks < MaxTicks
           THEN /\ ~(SweepFast /\ sweeping)
                /\ /\ goneS' = [c \in CK |-> {}]
                   /\ holdS' = {}
                   /\ pendS' = {}
                   /\ proS' = {}
                /\ ticks' = ticks + 1
                /\ pc' = [pc EXCEPT !["clock"] = "K"]
           ELSE /\ pc' = [pc EXCEPT !["clock"] = "Done"]
                /\ UNCHANGED << proS, pendS, goneS, holdS, ticks >>
     /\ UNCHANGED << stripe, pro, pend, gone, hold, quiet, sweeping, removed, 
                     missed, dropped, droppedByRemoval, tookOff, 
                     missedByDelete, deleted, deletedSet, finalDone, stack, ck, 
                     v, held, rheld, last, mine, sc, dpro, dpend, dck, t0, 
                     todo, fc >>

clock == K

F0 == /\ pc["final"] = "F0"
      /\ \A p \in (Settlers \cup {"recheck", "sweep", "delete", "env", "clock"}) : pc[p] = "Done"
      /\ /\ goneS' = [c \in CK |-> {}]
         /\ hold' = FALSE
         /\ holdS' = {}
         /\ pendS' = {}
         /\ proS' = {}
         /\ quiet' = TRUE
      /\ pc' = [pc EXCEPT !["final"] = "F1"]
      /\ UNCHANGED << stripe, pro, pend, gone, ticks, sweeping, removed, 
                      missed, dropped, droppedByRemoval, tookOff, 
                      missedByDelete, deleted, deletedSet, finalDone, stack, 
                      ck, v, held, rheld, last, mine, sc, dpro, dpend, dck, t0, 
                      todo, fc >>

F1 == /\ pc["final"] = "F1"
      /\ IF WithSweep
            THEN /\ pc' = [pc EXCEPT !["final"] = "Fw"]
                 /\ UNCHANGED << stack, rheld, last >>
            ELSE /\ stack' = [stack EXCEPT !["final"] = << [ procedure |->  "RecheckP",
                                                             pc        |->  "F3",
                                                             rheld     |->  rheld["final"],
                                                             last      |->  last["final"] ] >>
                                                         \o stack["final"]]
                 /\ rheld' = [rheld EXCEPT !["final"] = <<>>]
                 /\ last' = [last EXCEPT !["final"] = NONE]
                 /\ pc' = [pc EXCEPT !["final"] = "R1"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, ck, v, held, mine, sc, dpro, 
                      dpend, dck, t0, todo, fc >>

Fw == /\ pc["final"] = "Fw"
      /\ IF todo # {}
            THEN /\ \E c \in todo:
                      /\ fc' = c
                      /\ todo' = todo \ {c}
                 /\ pc' = [pc EXCEPT !["final"] = "F2"]
            ELSE /\ pc' = [pc EXCEPT !["final"] = "F4"]
                 /\ UNCHANGED << todo, fc >>
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, stack, ck, v, held, rheld, last, 
                      mine, sc, dpro, dpend, dck, t0 >>

F2 == /\ pc["final"] = "F2"
      /\ /\ ck' = [ck EXCEPT !["final"] = fc]
         /\ stack' = [stack EXCEPT !["final"] = << [ procedure |->  "SettleP",
                                                     pc        |->  "Fw",
                                                     v         |->  v["final"],
                                                     held      |->  held["final"],
                                                     ck        |->  ck["final"] ] >>
                                                 \o stack["final"]]
      /\ v' = [v EXCEPT !["final"] = ""]
      /\ held' = [held EXCEPT !["final"] = <<>>]
      /\ pc' = [pc EXCEPT !["final"] = "S1"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, rheld, last, mine, sc, dpro, 
                      dpend, dck, t0, todo, fc >>

F3 == /\ pc["final"] = "F3"
      /\ IF pend # NONE
            THEN /\ /\ ck' = [ck EXCEPT !["final"] = pend]
                    /\ stack' = [stack EXCEPT !["final"] = << [ procedure |->  "SettleP",
                                                                pc        |->  "F4",
                                                                v         |->  v["final"],
                                                                held      |->  held["final"],
                                                                ck        |->  ck["final"] ] >>
                                                            \o stack["final"]]
                 /\ v' = [v EXCEPT !["final"] = ""]
                 /\ held' = [held EXCEPT !["final"] = <<>>]
                 /\ pc' = [pc EXCEPT !["final"] = "S1"]
            ELSE /\ pc' = [pc EXCEPT !["final"] = "F4"]
                 /\ UNCHANGED << stack, ck, v, held >>
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, finalDone, rheld, last, mine, sc, dpro, 
                      dpend, dck, t0, todo, fc >>

F4 == /\ pc["final"] = "F4"
      /\ finalDone' = TRUE
      /\ pc' = [pc EXCEPT !["final"] = "Done"]
      /\ UNCHANGED << stripe, pro, proS, pend, pendS, gone, goneS, hold, holdS, 
                      ticks, quiet, sweeping, removed, missed, dropped, 
                      droppedByRemoval, tookOff, missedByDelete, deleted, 
                      deletedSet, stack, ck, v, held, rheld, last, mine, sc, 
                      dpro, dpend, dck, t0, todo, fc >>

final == F0 \/ F1 \/ Fw \/ F2 \/ F3 \/ F4

(* Allow infinite stuttering to prevent deadlock on termination. *)
Terminating == /\ \A self \in ProcSet: pc[self] = "Done"
               /\ UNCHANGED vars

Next == recheck \/ sweeper \/ deleter \/ env \/ clock \/ final
           \/ (\E self \in ProcSet: SettleP(self) \/ RecheckP(self))
           \/ (\E self \in Settlers: settler(self))
           \/ Terminating

Spec == Init /\ [][Next]_vars

Termination == <>(\A self \in ProcSet: pc[self] = "Done")

\* END TRANSLATION
=============================================================================
