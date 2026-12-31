------------------------- MODULE SystemSlotVersions -------------------------
(* One account folder, two slots: a first launch before sign-in derives a   *)
(* local-only pre-enrollment slot from the root signing key ("earlier"),    *)
(* while enrolled installs derive the current slot from the epoch-1 user    *)
(* encryption key ("current"). Every enrolled install uploads only the      *)
(* current slot, upgrading any local pre-enrollment copy in place so the    *)
(* account never holds a second Contacts folder alongside it.               *)
EXTENDS FiniteSets, Naturals

CONSTANTS UploadCurrentSlot
ASSUME UploadCurrentSlot \in BOOLEAN

Slots == {"earlier", "current"}
Installs == {"seedBacked", "paired"}
None == "none"

Derives(i) == IF i = "seedBacked" THEN Slots ELSE {"current"}

(* account: the slots the account root holds a folder on. known is what an  *)
(* install has listed. local is the slot of its local-only copy, cleared    *)
(* says its listing before an upload found no folder, and uses is the       *)
(* account folder it works in.                                              *)
VARIABLES account, initial, listed, known, local, cleared, uses
vars == <<account, initial, listed, known, local, cleared, uses>>

TypeOK ==
  /\ account \subseteq Slots /\ initial \subseteq Slots
  /\ listed \in [Installs -> BOOLEAN]
  /\ known \in [Installs -> SUBSET Slots]
  /\ local \in [Installs -> Slots \cup {None}]
  /\ cleared \in [Installs -> BOOLEAN]
  /\ uses \in [Installs -> Slots \cup {None}]

(* Accounts only ever hold the current slot (or none). A first launch       *)
(* before sign-in may still hold a local-only pre-enrollment copy.          *)
Init ==
  /\ account \in {{}, {"current"}}
  /\ initial = account
  /\ listed = [i \in Installs |-> FALSE]
  /\ known = [i \in Installs |-> {}]
  /\ local \in {[seedBacked |-> s, paired |-> None] : s \in {None, "earlier"}}
  /\ cleared = [i \in Installs |-> FALSE]
  /\ uses = [i \in Installs |-> None]

Recognised(i, k) == {s \in k : s \in Derives(i)}
ShowsNone(i, k) == Recognised(i, k) = {}

List(i) ==
  /\ listed' = [listed EXCEPT ![i] = TRUE]
  /\ known' = [known EXCEPT ![i] = account]
  /\ UNCHANGED <<account, initial, local, cleared, uses>>

(* The install works in a folder it has listed and recognises. A copy on    *)
(* that slot is the folder itself; a pre-enrollment copy is drained.        *)
Adopt(i) ==
  /\ uses[i] = None
  /\ \E s \in Recognised(i, known[i]) :
       /\ uses' = [uses EXCEPT ![i] = s]
       /\ local' = [local EXCEPT ![i] = IF @ = s THEN None ELSE @]
  /\ cleared' = [cleared EXCEPT ![i] = FALSE]
  /\ UNCHANGED <<account, initial, listed, known>>

Drain(i) ==
  /\ uses[i] # None /\ local[i] # None
  /\ local' = [local EXCEPT ![i] = None]
  /\ UNCHANGED <<account, initial, listed, known, cleared, uses>>

(* A signed-in install makes its copy only after a listing shows none.      *)
Create(i) ==
  /\ local[i] = None /\ uses[i] = None
  /\ listed[i] /\ ShowsNone(i, known[i])
  /\ local' = [local EXCEPT ![i] = "current"]
  /\ UNCHANGED <<account, initial, listed, known, cleared, uses>>

(* The listing an upload starts with. Another install may be between its    *)
(* own listing and its upload at the same moment: installs race the         *)
(* account's first folder.                                                  *)
Clear(i) ==
  /\ local[i] # None /\ uses[i] = None /\ ~cleared[i]
  /\ listed' = [listed EXCEPT ![i] = TRUE]
  /\ known' = [known EXCEPT ![i] = account]
  /\ cleared' = [cleared EXCEPT ![i] = ShowsNone(i, account)]
  /\ UNCHANGED <<account, initial, local, uses>>

(* The slot an install uploads its copy on: the current one, whichever      *)
(* slot the copy was made on. A pre-enrollment copy is moved in place.      *)
UploadSlot(i) == IF UploadCurrentSlot THEN "current" ELSE local[i]

(* The API refuses a slot it already holds, and the copy folds into it.     *)
Upload(i) ==
  /\ local[i] # None /\ uses[i] = None
  /\ cleared[i]
  /\ account' = account \cup {UploadSlot(i)}
  /\ uses' = [uses EXCEPT ![i] = UploadSlot(i)]
  /\ local' = [local EXCEPT ![i] = None]
  /\ cleared' = [cleared EXCEPT ![i] = FALSE]
  /\ UNCHANGED <<initial, listed, known>>

Step(i) ==
  List(i) \/ Adopt(i) \/ Drain(i) \/ Create(i) \/ Clear(i) \/ Upload(i)

Next == (\E i \in Installs : Step(i)) \/ UNCHANGED vars

Fairness ==
  \A i \in Installs :
    /\ WF_vars(List(i)) /\ WF_vars(Adopt(i)) /\ WF_vars(Drain(i))
    /\ WF_vars(Create(i)) /\ WF_vars(Clear(i)) /\ WF_vars(Upload(i))

Spec == Init /\ [][Next]_vars /\ Fairness

(* The account never gains a second folder. *)
OneFolder == Cardinality(account) <= 1

(* A folder the account already had stays the only one. *)
AccountFolderKept == initial # {} => account = initial

(* No brick: every install ends in the account's one folder, holding no     *)
(* copy of its own.                                                         *)
InstallsConverge ==
  <>[](\A i \in Installs : uses[i] \in account /\ local[i] = None)
=============================================================================
