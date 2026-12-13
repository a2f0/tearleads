------------------------- MODULE SystemSlotVersions -------------------------
(* One account folder, two slots. A system folder such as Contacts has an   *)
(* earlier slot, keyed by the root signing key, and a current slot, keyed   *)
(* by the epoch-1 user encryption key. An install that holds the root key   *)
(* derives both; a paired install derives only the current one and knows    *)
(* an earlier-slot folder by its name, which a listing does not carry. The  *)
(* API keeps one folder per slot, so it accepts one on each. An install     *)
(* that made or uploaded the folder from what it could derive alone gave    *)
(* the account a second one, and so did two installs that each uploaded     *)
(* the slot they made their copy on. Every install therefore uploads the    *)
(* current slot only, and the API arbitrates between them.                   *)
EXTENDS FiniteSets, Naturals

CONSTANTS ListBeforeUpload, WaitForNames, ConfirmListing, UploadCurrentSlot
ASSUME {ListBeforeUpload, WaitForNames, ConfirmListing, UploadCurrentSlot}
         \subseteq BOOLEAN

Slots == {"earlier", "current"}
Installs == {"seedBacked", "paired"}
None == "none"

Derives(i) == IF i = "seedBacked" THEN Slots ELSE {"current"}

(* account: the slots the account root holds a folder on. known and named  *)
(* are what an install has listed and whose names it has downloaded. local *)
(* is the slot of its local-only copy, cleared says its listing before an  *)
(* upload found no folder, and uses is the account folder it works in.     *)
VARIABLES account, initial, listed, known, named, local, cleared, uses
vars == <<account, initial, listed, known, named, local, cleared, uses>>

TypeOK ==
  /\ account \subseteq Slots /\ initial \subseteq Slots
  /\ listed \in [Installs -> BOOLEAN]
  /\ known \in [Installs -> SUBSET Slots]
  /\ named \in [Installs -> SUBSET Slots]
  /\ local \in [Installs -> Slots \cup {None}]
  /\ cleared \in [Installs -> BOOLEAN]
  /\ uses \in [Installs -> Slots \cup {None}]

(* An earlier install may have left the account's folder on either slot.   *)
(* A first launch before sign-in makes a copy on the earlier slot.         *)
Init ==
  /\ account \in {{}, {"earlier"}, {"current"}}
  /\ initial = account
  /\ listed = [i \in Installs |-> FALSE]
  /\ known = [i \in Installs |-> {}]
  /\ named = [i \in Installs |-> {}]
  /\ local \in {[seedBacked |-> s, paired |-> None] : s \in {None, "earlier"}}
  /\ cleared = [i \in Installs |-> FALSE]
  /\ uses = [i \in Installs |-> None]

Recognised(i, k, n) == {s \in k : s \in Derives(i) \/ s \in n}
Unnamed(i, k, n) == {s \in k : s \notin Derives(i) /\ s \notin n}

(* The listing shows no folder that is, or may yet prove to be, this one.  *)
ShowsNone(i, k, n) ==
  /\ Recognised(i, k, n) = {}
  /\ WaitForNames => Unnamed(i, k, n) = {}

(* A listing call can return without having listed the root's children:   *)
(* its request failed, or it joined a crawl of other lanes. An install     *)
(* that takes such a return for a listing reads its old, empty view.       *)
Unconfirmed(i) == IF ConfirmListing THEN {} ELSE {known[i]}

List(i) ==
  /\ listed' = [listed EXCEPT ![i] = TRUE]
  /\ \E seen \in {account} \cup Unconfirmed(i) :
       known' = [known EXCEPT ![i] = seen]
  /\ UNCHANGED <<account, initial, named, local, cleared, uses>>

Name(i) ==
  /\ \E s \in known[i] \ named[i] : named' = [named EXCEPT ![i] = @ \cup {s}]
  /\ UNCHANGED <<account, initial, listed, known, local, cleared, uses>>

(* The install works in a folder it has listed and recognises. A copy on   *)
(* that slot is the folder itself; one on the other slot is drained.       *)
Adopt(i) ==
  /\ uses[i] = None
  /\ \E s \in Recognised(i, known[i], named[i]) :
       /\ uses' = [uses EXCEPT ![i] = s]
       /\ local' = [local EXCEPT ![i] = IF @ = s THEN None ELSE @]
  /\ cleared' = [cleared EXCEPT ![i] = FALSE]
  /\ UNCHANGED <<account, initial, listed, known, named>>

Drain(i) ==
  /\ uses[i] # None /\ local[i] # None
  /\ local' = [local EXCEPT ![i] = None]
  /\ UNCHANGED <<account, initial, listed, known, named, cleared, uses>>

(* A signed-in install makes its copy only after a listing shows none.     *)
Create(i) ==
  /\ local[i] = None /\ uses[i] = None
  /\ listed[i] /\ ShowsNone(i, known[i], named[i])
  /\ local' = [local EXCEPT ![i] = "current"]
  /\ UNCHANGED <<account, initial, listed, known, named, cleared, uses>>

(* The listing an upload starts with. Another install may be between its   *)
(* own listing and its upload at the same moment: installs race the         *)
(* account's first folder.                                                  *)
Clear(i) ==
  /\ local[i] # None /\ uses[i] = None /\ ~cleared[i]
  /\ listed' = [listed EXCEPT ![i] = TRUE]
  /\ \E seen \in {account} \cup Unconfirmed(i) :
       /\ known' = [known EXCEPT ![i] = seen]
       /\ cleared' = [cleared EXCEPT ![i] = ShowsNone(i, seen, named[i])]
  /\ UNCHANGED <<account, initial, named, local, uses>>

(* The slot an install uploads its copy on: the current one, whichever     *)
(* slot the copy was made on. A copy on the earlier slot is the same       *)
(* folder moved, with what it holds.                                        *)
UploadSlot(i) == IF UploadCurrentSlot THEN "current" ELSE local[i]

(* The API refuses a slot it already holds, and the copy folds into it.    *)
Upload(i) ==
  /\ local[i] # None /\ uses[i] = None
  /\ ListBeforeUpload => cleared[i]
  /\ account' = account \cup {UploadSlot(i)}
  /\ uses' = [uses EXCEPT ![i] = UploadSlot(i)]
  /\ local' = [local EXCEPT ![i] = None]
  /\ cleared' = [cleared EXCEPT ![i] = FALSE]
  /\ UNCHANGED <<initial, listed, known, named>>

Step(i) ==
  List(i) \/ Name(i) \/ Adopt(i) \/ Drain(i) \/ Create(i) \/ Clear(i)
    \/ Upload(i)

Next == (\E i \in Installs : Step(i)) \/ UNCHANGED vars

Fairness ==
  \A i \in Installs :
    /\ WF_vars(List(i)) /\ WF_vars(Name(i)) /\ WF_vars(Adopt(i))
    /\ WF_vars(Drain(i)) /\ WF_vars(Create(i)) /\ WF_vars(Clear(i))
    /\ WF_vars(Upload(i))

Spec == Init /\ [][Next]_vars /\ Fairness

(* The account never gains a second folder. *)
OneFolder == Cardinality(account) <= 1

(* A folder the account already had stays the only one. *)
AccountFolderKept == initial # {} => account = initial

(* No brick: every install ends in the account's one folder, holding no    *)
(* copy of its own.                                                         *)
InstallsConverge ==
  <>[](\A i \in Installs : uses[i] \in account /\ local[i] = None)
=============================================================================
