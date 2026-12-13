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
          KeepDeferredListing \* a pending create's listing stays staged
ASSUME /\ IsFiniteSet(Containers) /\ Target \in Containers
       /\ Unreadable \subseteq Containers /\ Target \notin Unreadable
       /\ IsFiniteSet(Signers) /\ Self \in Signers
       /\ MaxPeerChanges \in Nat
       /\ {AdoptByBirth, CheckCreateSigner, AcceptStaleBundle,
           ReportRefusedRead, KeepDeferredListing} \subseteq BOOLEAN

VARIABLES signer, birth, links, stale, changes,
          pending, outcome, accessLost, adopted,
          listingOwed, deferred, placed
serverVars == <<signer, birth, links, stale, changes>>
deviceVars == <<pending, outcome, accessLost, adopted>>
laneVars == <<listingOwed, deferred, placed>>
vars == <<serverVars, deviceVars, laneVars>>

(* The server holds one document under the id the device derived: its own  *)
(* create in the folder it targeted, or a foreign one, signed by another   *)
(* user or born in another folder. The device places its record in the     *)
(* folder it targeted and has not listed the document's lanes yet.         *)
Init ==
  /\ signer \in Signers /\ birth \in Containers /\ links = {birth}
  /\ stale = FALSE /\ changes = 0
  /\ pending = TRUE /\ outcome = "none" /\ accessLost = FALSE
  /\ adopted = "none"
  /\ listingOwed = TRUE /\ deferred = FALSE /\ placed = {Target}

Readable == links \ Unreadable # {}
InTarget == links = {Target}

(* A peer's link-set change publishes the document to its lanes again. *)
PeerChange(next) ==
  /\ changes < MaxPeerChanges /\ next # links /\ next # {}
  /\ links' = next /\ changes' = changes + 1 /\ listingOwed' = TRUE
  /\ UNCHANGED <<signer, birth, stale, deferred, placed>>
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
(* the device's own create, or that it will not take, fails the pass. An   *)
(* adoption gives the record its id, which makes a staged listing due.     *)
Retry ==
  /\ pending
  /\ IF ~Readable
       THEN /\ outcome' = "denied"
            /\ accessLost' = (accessLost \/ ReportRefusedRead)
            /\ UNCHANGED <<pending, adopted, listingOwed, deferred>>
       ELSE IF ~Adoptable
         THEN /\ outcome' = "refused"
              /\ UNCHANGED <<pending, accessLost, adopted, listingOwed,
                              deferred>>
         ELSE /\ pending' = FALSE /\ outcome' = "adopted"
              /\ accessLost' = FALSE
              /\ adopted' = IF Genuine THEN "own" ELSE "foreign"
              /\ listingOwed' = (listingOwed \/ deferred)
              /\ deferred' = FALSE
  /\ UNCHANGED placed
  /\ UNCHANGED serverVars

(* The device lists the document's lanes, and the lane's watermark passes  *)
(* the document. Discovery cannot bind a pending create to it, so it keeps *)
(* the listing staged; a held document is placed where its verified head   *)
(* links it.                                                               *)
ListLanes ==
  /\ listingOwed /\ listingOwed' = FALSE
  /\ IF pending \/ ~Readable
       THEN /\ deferred' =
                 (deferred \/ (pending /\ Readable /\ KeepDeferredListing))
            /\ UNCHANGED placed
       ELSE /\ placed' = links /\ deferred' = FALSE
  /\ UNCHANGED serverVars
  /\ UNCHANGED deviceVars

Next == \/ \E c \in Containers : PeerMove(c) \/ PeerLink(c) \/ PeerUnlink(c)
        \/ PeerRekeyFolder \/ Retry \/ ListLanes
        \/ UNCHANGED vars
(* Peers get no fairness: nothing the device does may wait on one. *)
Spec == Init /\ [][Next]_vars /\ WF_vars(Retry)

TypeOK ==
  /\ signer \in Signers /\ birth \in Containers
  /\ links \in SUBSET Containers /\ links # {}
  /\ placed \in SUBSET Containers
  /\ changes \in 0..MaxPeerChanges
  /\ {stale, pending, accessLost, listingOwed, deferred} \subseteq BOOLEAN
  /\ outcome \in {"none", "denied", "refused", "adopted"}
  /\ adopted \in {"none", "own", "foreign"}
(* Another user's create, or one in a folder the device neither targeted   *)
(* nor finds the document in, never becomes this device's document.        *)
AdoptedCreateIsOwn == adopted # "foreign"
(* A create whose document the author cannot read says so in the queue.    *)
UnreadableCreateIsReported == outcome = "denied" => accessLost
(* An adopted record with no listing owed sits where the verified head     *)
(* links the document, whether or not the retry had anything to send.      *)
PlacementFollowsHead ==
  (~pending /\ Readable /\ ~listingOwed) => placed = links
(* This device's own create settles whatever honest peers did to the       *)
(* document meanwhile: it is adopted, or it waits for access it lost with  *)
(* that recorded, and it does not fail every pass.                         *)
Settled == ~pending \/ (~Readable /\ outcome = "denied")
OwnCreateSettles == (signer = Self /\ birth = Target) => <>[]Settled
=============================================================================
