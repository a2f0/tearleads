--------------------- MODULE ContainerTombstoneRecovery ---------------------
EXTENDS Naturals, FiniteSets
CONSTANTS PreserveWork, FenceAllRemoved, UseGeneration, IgnoreUnsignedClock, RetainGeneration,
          ListingOnlyAsks
ASSUME {PreserveWork, FenceAllRemoved, UseGeneration, IgnoreUnsignedClock, RetainGeneration,
        ListingOnlyAsks} \subseteq BOOLEAN
Objects == {"parent", "child"}
Work == {"rename", "create", "move"}
VARIABLES visible, work, generation, fetched, live, moved, removedAt,
          removalRevision, fetchedRevision, visibleRevision,
          granted, asked, fetchedGrant, shownByGrant
access == <<granted, asked, fetchedGrant, shownByGrant>>
vars == <<visible, work, generation, fetched, live, moved, removedAt,
          removalRevision, fetchedRevision, visibleRevision, access>>

Init ==
  /\ visible = Objects /\ work = Work /\ live = Objects /\ moved = FALSE
  /\ generation = [o \in Objects |-> 0]
  /\ fetched = [o \in Objects |-> 3]
  /\ removedAt = [o \in Objects |-> 0]
  /\ removalRevision = [o \in Objects |-> 0]
  /\ fetchedRevision = [o \in Objects |-> 3]
  /\ visibleRevision = [o \in Objects |-> 0]
  /\ granted = TRUE /\ asked = {}
  /\ fetchedGrant = [o \in Objects |-> FALSE]
  /\ shownByGrant = [o \in Objects |-> TRUE]

MoveChild == /\ ~moved /\ moved' = TRUE
             /\ UNCHANGED <<visible, work, generation, fetched, live, removedAt,
                             removalRevision, fetchedRevision, visibleRevision, access>>
DeleteParent == /\ moved /\ "parent" \in live
                /\ live' = live \ {"parent"}
                /\ UNCHANGED <<visible, work, generation, fetched, moved, removedAt,
                                removalRevision, fetchedRevision, visibleRevision, access>>

(* Signed states take the user's access away and give it back. *)
ChangeAccess ==
  /\ granted' = ~granted
  /\ UNCHANGED <<visible, work, generation, fetched, live, moved, removedAt,
                  removalRevision, fetchedRevision, visibleRevision,
                  asked, fetchedGrant, shownByGrant>>

(* Removal revisions describe actual local cascades, independently of which
   generation fences the implementation installs. No server clock is trusted. *)
ObserveHint ==
  /\ removalRevision["parent"] < 2
  /\ visible' = {}
  /\ work' = IF PreserveWork THEN work ELSE {}
  /\ removalRevision' = [o \in Objects |-> removalRevision[o] + 1]
  /\ generation' = [o \in Objects |->
       IF o = "parent" \/ FenceAllRemoved
       THEN IF RetainGeneration \/ o \notin visible THEN generation[o] + 1 ELSE 1
       ELSE generation[o]]
  /\ removedAt' = [o \in Objects |-> 2]
  /\ asked' = {}
  /\ UNCHANGED <<fetched, live, moved, fetchedRevision, visibleRevision,
                  granted, fetchedGrant, shownByGrant>>

(* A listing names a hidden object. It is unsigned, so a dishonest server sends
   it at any time, and it only raises the question whether the access is back. *)
List(o) ==
  /\ o \notin visible
  /\ IF ListingOnlyAsks
     THEN /\ asked' = asked \cup {o}
          /\ UNCHANGED <<visible, visibleRevision, shownByGrant>>
     ELSE /\ visible' = visible \cup {o}
          /\ visibleRevision' = [visibleRevision EXCEPT ![o] = removalRevision[o]]
          /\ shownByGrant' = [shownByGrant EXCEPT ![o] = FALSE]
          /\ UNCHANGED asked
  /\ UNCHANGED <<work, generation, fetched, live, moved, removedAt,
                  removalRevision, fetchedRevision, granted, fetchedGrant>>

(* A request records its observation before obtaining a verified live proof.
   It may be committed after a later local cascade. *)
Fetch(o) == /\ o \in live /\ o \in asked
            /\ fetched' = [fetched EXCEPT ![o] = generation[o]]
            /\ fetchedRevision' = [fetchedRevision EXCEPT ![o] = removalRevision[o]]
            /\ fetchedGrant' = [fetchedGrant EXCEPT ![o] = granted]
            /\ UNCHANGED <<visible, work, generation, live, moved, removedAt,
                            removalRevision, visibleRevision,
                            granted, asked, shownByGrant>>
Restore(o) ==
  /\ o \in live /\ fetched[o] # 3 /\ fetchedGrant[o]
  /\ ~UseGeneration \/ fetched[o] = generation[o]
  /\ IgnoreUnsignedClock \/ removedAt[o] < 1
  /\ visible' = visible \cup {o}
  /\ visibleRevision' = [visibleRevision EXCEPT ![o] = fetchedRevision[o]]
  /\ shownByGrant' = [shownByGrant EXCEPT ![o] = TRUE]
  /\ asked' = asked \ {o}
  /\ UNCHANGED <<work, generation, fetched, live, moved, removedAt,
                  removalRevision, fetchedRevision, granted, fetchedGrant>>

Next == MoveChild \/ DeleteParent \/ ObserveHint \/ ChangeAccess \/
        (\E o \in Objects : List(o) \/ Fetch(o) \/ Restore(o))
Spec == Init /\ [][Next]_vars
TypeOK == /\ visible \subseteq Objects /\ work \subseteq Work
          /\ generation \in [Objects -> 0..2] /\ fetched \in [Objects -> 0..3]
          /\ live \subseteq Objects /\ moved \in BOOLEAN
          /\ removedAt \in [Objects -> 0..2]
          /\ removalRevision \in [Objects -> 0..2]
          /\ fetchedRevision \in [Objects -> 0..3]
          /\ visibleRevision \in [Objects -> 0..2]
          /\ granted \in BOOLEAN /\ asked \subseteq Objects
          /\ fetchedGrant \in [Objects -> BOOLEAN]
          /\ shownByGrant \in [Objects -> BOOLEAN]
LocalWorkSurvives == work = Work
OnlyAVerifiedGrantShows == \A o \in visible : shownByGrant[o]
LateProofNeverRestores ==
  \A o \in visible : visibleRevision[o] = removalRevision[o]
ObservedLiveProofCanRestore ==
  \A o \in live :
    (fetchedRevision[o] = removalRevision[o] /\ fetchedGrant[o]) => ENABLED Restore(o)
MovedChildCanRecover ==
  (moved /\ "parent" \notin live /\ fetchedGrant["child"]
     /\ fetchedRevision["child"] = removalRevision["child"])
    => ENABLED Restore("child")
(* Nothing but a listing is needed for the question, whatever came before. *)
AReturnedObjectIsReadAgain ==
  \A o \in live \ visible : ENABLED List(o) /\ (o \in asked => ENABLED Fetch(o))
=============================================================================
