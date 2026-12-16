---------------------- MODULE DocumentCreateAdoption ----------------------
(* A document create that committed while its response was lost. Its id is *)
(* derived from the local id, so the retry is refused as already existing  *)
(* and adopts the committed document. Between the commit and the retry,    *)
(* honest peers may move, delete, link or unlink the document, rekey its   *)
(* folder, or move it where its author cannot read it; and this device's   *)
(* own user may move the still-unsent document to another readable folder. *)
EXTENDS FiniteSets, Naturals

CONSTANTS Containers, Target, Unreadable, Signers, Self,
          MaxPeerChanges, MaxLocalMoves,
          AdoptByBirth,        \* the signed create decides, not the head's links
          CheckCreateSigner,   \* only this user's own create is adopted
          AcceptStaleBundle,   \* a bundle a folder rekey left stale is adopted
          ReportRefusedRead,   \* a refused read reaches the write queue
          KeepDeferredListing, \* a pending create's listing stays staged
          RecordCreateTargets, \* prior POST /documents targets survive local moves
          ReplayLocalMove,     \* adopting after a local move enqueues its replay
          ReconcileParkedMove, \* a refused move reconciles placement from the head
          ParkForeignCreate    \* a foreign create parks terminally without halting the lane
ASSUME /\ IsFiniteSet(Containers) /\ Target \in Containers
       /\ Unreadable \subseteq Containers /\ Target \notin Unreadable
       /\ IsFiniteSet(Signers) /\ Self \in Signers
       /\ MaxPeerChanges \in Nat /\ MaxLocalMoves \in Nat
       /\ {AdoptByBirth, CheckCreateSigner, AcceptStaleBundle,
           ReportRefusedRead, KeepDeferredListing, RecordCreateTargets,
           ReplayLocalMove, ReconcileParkedMove, ParkForeignCreate} \subseteq BOOLEAN

VARIABLES signer, birth, links, stale, targetDenied, changes,
          pending, outcome, accessLost, adopted,
          desired, createTargets, localMoves, moveOwed,
          parked, siblingSynced,
          listingOwed, deferred, placed
serverVars == <<signer, birth, links, stale, targetDenied, changes>>
deviceVars == <<pending, outcome, accessLost, adopted,
                desired, createTargets, localMoves, moveOwed,
                parked, siblingSynced>>
laneVars == <<listingOwed, deferred, placed>>
vars == <<serverVars, deviceVars, laneVars>>

(* The server holds one document under the id the device derived: its own  *)
(* create in the folder it targeted, or a foreign one, signed by another   *)
(* user or born in another folder. The device places its record in the     *)
(* folder it targeted, records that target before sending the create, and  *)
(* has not listed the document's lanes yet.                                *)
Init ==
  /\ signer \in Signers /\ birth \in Containers /\ links = {birth}
  /\ stale = FALSE /\ targetDenied = FALSE /\ changes = 0
  /\ pending = TRUE /\ outcome = "none" /\ accessLost = FALSE
  /\ adopted = "none"
  /\ desired = Target /\ createTargets = {Target} /\ localMoves = 0
  /\ moveOwed = FALSE /\ parked = FALSE /\ siblingSynced = FALSE
  /\ listingOwed = TRUE /\ deferred = FALSE /\ placed = {Target}

Readable == links \ Unreadable # {}
InDesired == links = {desired}

(* A peer's link-set change publishes the document to its lanes again. *)
PeerChange(next) ==
  /\ changes < MaxPeerChanges /\ next # links /\ next # {}
  /\ links' = next /\ changes' = changes + 1 /\ listingOwed' = TRUE
  /\ UNCHANGED <<signer, birth, stale, targetDenied, deferred, placed>>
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
  /\ UNCHANGED <<signer, birth, links, targetDenied>>
  /\ UNCHANGED deviceVars
  /\ UNCHANGED laneVars

(* A peer revokes write access to, or deletes, the folder this device's    *)
(* queued move targets while the document itself remains readable.         *)
PeerDenyMoveTarget ==
  /\ changes < MaxPeerChanges /\ ~targetDenied
  /\ targetDenied' = TRUE /\ changes' = changes + 1
  /\ UNCHANGED <<signer, birth, links, stale>>
  /\ UNCHANGED deviceVars
  /\ UNCHANGED laneVars

(* This device's own user moves the still-unsent document to another       *)
(* readable folder before the retry completes. Local placement moves at    *)
(* once without recording the new folder as a sent create target yet;      *)
(* when RecordCreateTargets is enabled, previously sent create targets     *)
(* stay recorded until Retry sends POST /documents targeting desired.      *)
LocalMove(c) ==
  /\ pending /\ localMoves < MaxLocalMoves
  /\ c \in Containers \ Unreadable /\ c # desired
  /\ desired' = c
  /\ placed' = {c}
  /\ createTargets' = IF RecordCreateTargets THEN createTargets ELSE {c}
  /\ localMoves' = localMoves + 1
  /\ parked' = FALSE
  /\ UNCHANGED <<serverVars, pending, outcome, accessLost, adopted, moveOwed,
                 siblingSynced, listingOwed, deferred>>

(* Targets recorded once Retry prepares its POST /documents for desired. *)
AttemptedTargets ==
  IF RecordCreateTargets THEN createTargets \cup {desired} ELSE {desired}

(* The create is this device's own when this user signed it into a folder  *)
(* this device targeted in POST /documents. Without AdoptByBirth only the  *)
(* current placement counts.                                               *)
OwnCreate ==
  /\ CheckCreateSigner => signer = Self
  /\ IF AdoptByBirth THEN birth \in AttemptedTargets ELSE InDesired
Adoptable == OwnCreate /\ (stale => AcceptStaleBundle)

(* What an honest server can make of a create this device targeted. Under  *)
(* the AdoptByBirth = FALSE negative control, the legacy current-placement *)
(* rule is treated as genuine so TLC checks its liveness failure.          *)
Genuine ==
  signer = Self /\ (birth \in (createTargets \cup {Target, desired})
                    \/ (~AdoptByBirth /\ InDesired))

MovedLinks == (links \ {birth}) \cup {desired}
NeedsMoveReplay == ReplayLocalMove /\ birth # desired /\ MovedLinks # links

(* The retry records desired before sending POST /documents, is refused as *)
(* already existing, and reads the document. A read the server refuses     *)
(* says the author lost access; a foreign create parks terminally so the   *)
(* lane keeps draining sibling writes; a document that is this user's own  *)
(* but not yet acceptable (stale bundle when unaccepted) fails the pass.   *)
(* An adoption gives the record its id, makes a staged listing due, and    *)
(* when this device moved the unsent document away from its birth folder   *)
(* queues a placement move so the user's move reaches the server.          *)
Retry ==
  /\ pending /\ ~parked
  /\ IF ~Readable
       THEN /\ outcome' = "denied"
            /\ accessLost' = (accessLost \/ ReportRefusedRead)
            /\ createTargets' = AttemptedTargets
            /\ UNCHANGED <<pending, adopted, moveOwed, parked, siblingSynced,
                            listingOwed, deferred, placed>>
       ELSE IF ~Adoptable
         THEN /\ outcome' = "refused"
              /\ parked' = (ParkForeignCreate /\ ~OwnCreate)
              /\ createTargets' = IF ParkForeignCreate /\ ~OwnCreate
                                    THEN {}
                                    ELSE AttemptedTargets
              /\ UNCHANGED <<pending, accessLost, adopted, moveOwed,
                              siblingSynced, listingOwed, deferred, placed>>
         ELSE /\ pending' = FALSE /\ outcome' = "adopted"
              /\ accessLost' = FALSE
              /\ createTargets' = AttemptedTargets
              /\ adopted' = IF Genuine THEN "own" ELSE "foreign"
              /\ moveOwed' = NeedsMoveReplay
              /\ placed' = IF NeedsMoveReplay THEN MovedLinks ELSE placed
              /\ listingOwed' = (listingOwed \/ deferred)
              /\ deferred' = FALSE
              /\ UNCHANGED <<parked, siblingSynced>>
  /\ UNCHANGED <<desired, localMoves>>
  /\ UNCHANGED serverVars

(* Replays the document.placement move queued when adoption recognized a   *)
(* prior create target after an own-device move. If a peer moved the       *)
(* document out of reach or denied/deleted the target folder meanwhile,    *)
(* the placement intent parks as denied; when the document itself is still *)
(* readable, reconciling from its verified head restores server placement. *)
ReplayMove ==
  /\ ~pending /\ moveOwed
  /\ moveOwed' = FALSE
  /\ IF ~Readable
       THEN /\ outcome' = "denied"
            /\ accessLost' = (accessLost \/ ReportRefusedRead)
            /\ UNCHANGED <<links, listingOwed, placed>>
       ELSE IF targetDenied
         THEN /\ outcome' = "denied"
              /\ accessLost' = (accessLost \/ ReportRefusedRead)
              /\ IF ReconcileParkedMove
                   THEN \/ (placed' = links /\ UNCHANGED listingOwed)
                        \/ (UNCHANGED placed /\ listingOwed' = TRUE)
                   ELSE UNCHANGED <<placed, listingOwed>>
              /\ UNCHANGED links
         ELSE /\ links' = MovedLinks
              /\ placed' = MovedLinks
              /\ listingOwed' = TRUE
              /\ UNCHANGED <<outcome, accessLost>>
  /\ UNCHANGED <<signer, birth, stale, targetDenied, changes,
                 pending, adopted, desired, createTargets, localMoves,
                 parked, siblingSynced, deferred>>

(* The device lists the document's lanes, and the lane's watermark passes  *)
(* the document. Discovery cannot bind a pending create to it, so it keeps *)
(* the listing staged; while a placement move is pending, discovery leaves *)
(* the optimistic local placement intact; otherwise a held document is     *)
(* placed where its verified head links it.                                *)
ListLanes ==
  /\ listingOwed /\ listingOwed' = FALSE
  /\ IF pending \/ ~Readable
       THEN /\ deferred' =
                 (deferred \/ (pending /\ Readable /\ KeepDeferredListing))
            /\ UNCHANGED placed
       ELSE IF moveOwed
         THEN /\ UNCHANGED <<deferred, placed>>
         ELSE /\ placed' = links /\ deferred' = FALSE
  /\ UNCHANGED serverVars
  /\ UNCHANGED deviceVars

(* A foreign create that was not parked fails the LocalIntents lane on     *)
(* every pass and blocks later queued creates behind it; parking lets the  *)
(* lane settle and drain sibling local writes.                             *)
LaneHalted == pending /\ ~parked /\ Readable /\ ~OwnCreate
SiblingSync ==
  /\ ~siblingSynced /\ ~LaneHalted
  /\ siblingSynced' = TRUE
  /\ UNCHANGED <<serverVars, pending, outcome, accessLost, adopted,
                 desired, createTargets, localMoves, moveOwed, parked,
                 laneVars>>

Next == \/ \E c \in Containers : PeerMove(c) \/ PeerLink(c) \/ PeerUnlink(c) \/ LocalMove(c)
        \/ PeerRekeyFolder \/ PeerDenyMoveTarget \/ Retry \/ ReplayMove \/ ListLanes
        \/ SiblingSync \/ UNCHANGED vars
(* Peers and user moves get no fairness: nothing the device does waits on them. *)
Spec == Init /\ [][Next]_vars /\ WF_vars(Retry) /\ WF_vars(ReplayMove)
          /\ SF_vars(SiblingSync)

TypeOK ==
  /\ signer \in Signers /\ birth \in Containers
  /\ links \in SUBSET Containers /\ links # {}
  /\ placed \in SUBSET Containers
  /\ desired \in Containers \ Unreadable
  /\ createTargets \in SUBSET (Containers \ Unreadable)
  /\ changes \in 0..MaxPeerChanges
  /\ localMoves \in 0..MaxLocalMoves
  /\ {stale, targetDenied, pending, accessLost, moveOwed, parked,
      siblingSynced, listingOwed, deferred} \subseteq BOOLEAN
  /\ outcome \in {"none", "denied", "refused", "adopted"}
  /\ adopted \in {"none", "own", "foreign"}
(* Another user's create, or one in a folder the device never targeted     *)
(* for creation, never becomes this device's document.                     *)
AdoptedCreateIsOwn == adopted # "foreign"
(* A create whose document the author cannot read says so in the queue.    *)
UnreadableCreateIsReported == outcome = "denied" => accessLost
(* An adopted record with no pending placement move or listing owed sits   *)
(* where the verified head links the document, whether or not the retry    *)
(* had anything to send.                                                   *)
PlacementFollowsHead ==
  (~pending /\ ~moveOwed /\ Readable /\ ~listingOwed) => placed = links
(* Without peer interference, an own-device move before create retry       *)
(* reaches the server once adoption and placement replay finish.           *)
OwnMoveReachesServer ==
  (~pending /\ ~moveOwed /\ changes = 0 /\ signer = Self /\ birth = Target)
    => links = {desired}
(* This device's own create settles whatever honest peers or local moves   *)
(* did to the document meanwhile: it is adopted and any queued move        *)
(* finishes, or it waits for access it lost with that recorded, and it     *)
(* does not fail every pass.                                               *)
Settled == (~pending /\ ~moveOwed) \/ (~Readable /\ outcome = "denied")
OwnCreateSettles == (signer = Self /\ birth = Target) => <>[]Settled
(* A later local document create in the same LocalIntents lane eventually  *)
(* syncs even when an earlier create collided with a foreign document.     *)
SiblingEventuallySyncs == <>siblingSynced
=============================================================================
