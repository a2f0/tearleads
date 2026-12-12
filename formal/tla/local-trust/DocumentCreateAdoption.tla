---------------------- MODULE DocumentCreateAdoption ----------------------
(* A document create that committed while its response was lost. Its id is *)
(* derived from the local id, so the retry is refused as already existing  *)
(* and adopts the committed document. Between the commit and the retry,    *)
(* honest peers may move, delete, link or unlink the document, rekey its   *)
(* folder, or move it where its author cannot read it.                     *)
EXTENDS FiniteSets, Naturals

CONSTANTS Containers, Target, Unreadable, Signers, Self, MaxPeerChanges,
          AdoptByBirth,       \* the signed create decides, not the head's links
          CheckCreateSigner,  \* only this user's own create is adopted
          AcceptStaleBundle,  \* a bundle a folder rekey left stale is adopted
          ReportRefusedRead,  \* a refused read reaches the write queue
          KeepSeedOnAdoption  \* the queued first update survives adoption
ASSUME /\ IsFiniteSet(Containers) /\ Target \in Containers
       /\ Unreadable \subseteq Containers /\ Target \notin Unreadable
       /\ IsFiniteSet(Signers) /\ Self \in Signers
       /\ MaxPeerChanges \in Nat
       /\ {AdoptByBirth, CheckCreateSigner, AcceptStaleBundle,
           ReportRefusedRead, KeepSeedOnAdoption} \subseteq BOOLEAN

VARIABLES signer, birth, links, stale, changes,
          pending, outcome, accessLost, adopted,
          seedQueued, listingOwed, placed
serverVars == <<signer, birth, links, stale, changes>>
deviceVars == <<pending, outcome, accessLost, adopted>>
laneVars == <<seedQueued, listingOwed, placed>>
vars == <<serverVars, deviceVars, laneVars>>

(* The server holds one document under the id the device derived: its own  *)
(* create in the folder it targeted, or a foreign one, signed by another   *)
(* user or born in another folder. The device queued the create's seed and *)
(* places its record in the folder it targeted.                            *)
Init ==
  /\ signer \in Signers /\ birth \in Containers /\ links = {birth}
  /\ stale = FALSE /\ changes = 0
  /\ pending = TRUE /\ outcome = "none" /\ accessLost = FALSE
  /\ adopted = "none"
  /\ seedQueued = TRUE /\ listingOwed = TRUE /\ placed = {Target}

Readable == links \ Unreadable # {}
InTarget == links = {Target}

(* A peer's link-set change publishes the document to its lanes again. *)
PeerChange(next) ==
  /\ changes < MaxPeerChanges /\ next # links /\ next # {}
  /\ links' = next /\ changes' = changes + 1 /\ listingOwed' = TRUE
  /\ UNCHANGED <<signer, birth, stale, seedQueued, placed>>
  /\ UNCHANGED deviceVars

(* A move replaces the link set; a delete is a move to Trash. *)
PeerMove(c) == PeerChange({c})
PeerLink(c) == c \notin links /\ PeerChange(links \cup {c})
PeerUnlink(c) == c \in links /\ PeerChange(links \ {c})

(* Moving a linked folder, or revoking a member of it, rotates its key and *)
(* leaves the document's content key wrapped to the superseded one.        *)
PeerRekeyFolder ==
  /\ changes < MaxPeerChanges /\ ~stale
  /\ stale' = TRUE /\ changes' = changes + 1
  /\ UNCHANGED <<signer, birth, links>>
  /\ UNCHANGED deviceVars
  /\ UNCHANGED laneVars

(* The create is this device's own when this user signed it into the       *)
(* folder the create targets. A document now linked into exactly that      *)
(* folder is accepted wherever it was born, as it was before the birth was *)
(* read. Without AdoptByBirth only that current placement counts.          *)
OwnCreate ==
  /\ CheckCreateSigner => signer = Self
  /\ IF AdoptByBirth THEN birth = Target \/ InTarget ELSE InTarget
Adoptable == OwnCreate /\ (stale => AcceptStaleBundle)

(* What an honest server can make of this device's own create. *)
Genuine == signer = Self /\ (birth = Target \/ InTarget)

(* The retry is refused as already existing and reads the document. A read *)
(* the server refuses says the author lost access; a document that is not  *)
(* the device's own create, or that it will not take, fails the pass.      *)
Retry ==
  /\ pending
  /\ IF ~Readable
       THEN /\ outcome' = "denied"
            /\ accessLost' = (accessLost \/ ReportRefusedRead)
            /\ UNCHANGED <<pending, adopted, seedQueued>>
       ELSE IF ~Adoptable
         THEN /\ outcome' = "refused"
              /\ UNCHANGED <<pending, accessLost, adopted, seedQueued>>
         ELSE /\ pending' = FALSE /\ outcome' = "adopted"
              /\ accessLost' = FALSE
              /\ adopted' = IF Genuine THEN "own" ELSE "foreign"
              /\ seedQueued' = (seedQueued /\ KeepSeedOnAdoption)
  /\ UNCHANGED <<listingOwed, placed>>
  /\ UNCHANGED serverVars

(* The adopted record's queued row syncs as an ordinary update. The write  *)
(* heals a stale bundle and publishes the document to its lanes again.     *)
SyncQueuedRow ==
  /\ ~pending /\ seedQueued /\ Readable
  /\ seedQueued' = FALSE /\ stale' = FALSE /\ listingOwed' = TRUE
  /\ UNCHANGED <<signer, birth, links, changes, placed>>
  /\ UNCHANGED deviceVars

(* The device lists the document's lanes. Discovery leaves a pending       *)
(* create alone, and the lane's watermark passes it; a held document is    *)
(* placed where its verified head links it.                                *)
ListLanes ==
  /\ listingOwed /\ listingOwed' = FALSE
  /\ placed' = IF pending \/ ~Readable THEN placed ELSE links
  /\ UNCHANGED seedQueued
  /\ UNCHANGED serverVars
  /\ UNCHANGED deviceVars

Next == \/ \E c \in Containers : PeerMove(c) \/ PeerLink(c) \/ PeerUnlink(c)
        \/ PeerRekeyFolder \/ Retry \/ SyncQueuedRow \/ ListLanes
        \/ UNCHANGED vars
(* Peers get no fairness: nothing the device does may wait on one. *)
Spec == Init /\ [][Next]_vars /\ WF_vars(Retry)

TypeOK ==
  /\ signer \in Signers /\ birth \in Containers
  /\ links \in SUBSET Containers /\ links # {}
  /\ placed \in SUBSET Containers
  /\ changes \in 0..MaxPeerChanges
  /\ {stale, pending, accessLost, seedQueued, listingOwed} \subseteq BOOLEAN
  /\ outcome \in {"none", "denied", "refused", "adopted"}
  /\ adopted \in {"none", "own", "foreign"}
(* Another user's create, or one in a folder the device neither targeted   *)
(* nor finds the document in, never becomes this device's document.        *)
AdoptedCreateIsOwn == adopted # "foreign"
(* A create whose document the author cannot read says so in the queue.    *)
UnreadableCreateIsReported == outcome = "denied" => accessLost
(* Once the adopted record's row committed and its lanes were listed, the  *)
(* record sits where the verified head links the document.                 *)
PlacementFollowsHead ==
  (~pending /\ Readable /\ ~seedQueued /\ ~listingOwed) => placed = links
(* This device's own create settles whatever honest peers did to the       *)
(* document meanwhile: it is adopted, or it waits for access it lost with  *)
(* that recorded, and it does not fail every pass.                         *)
Settled == ~pending \/ (~Readable /\ outcome = "denied")
OwnCreateSettles == (signer = Self /\ birth = Target) => <>[]Settled
=============================================================================
