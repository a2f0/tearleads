---------------------- MODULE StagedCarriedRekeys ----------------------
EXTENDS Naturals

(***************************************************************************)
(* Staged carried descendant container rekeys (#3602): an additive scale-up *)
(* over InaccessibleIntermediateRepair that lets an authorized rotator      *)
(* upload owed descendant rekeys across chunked requests into uncommitted   *)
(* stage rows (`carried_rekey_stages` + `carried_rekey_stage_entries`),     *)
(* re-sign stale entries and their staged descendants parent-first when     *)
(* concurrent manifest, principal-policy, or user-device-head advances      *)
(* invalidate earlier entries, and promote every owed descendant atomically *)
(* inside the committing rotation transaction.                              *)
(*                                                                         *)
(* Chain: root -> 1 -> 2 -> leaf (Descendants = {1, 2}).                   *)
(* Staged child 2 cites staged parent 1's speculative new manifest hash    *)
(* and key epoch (`previousContainerPathRefs` + `parentKekRef`), so        *)
(* re-signing entry 1 invalidates entry 2 until entry 2 is also re-signed. *)
(* Every committed rotation must leave both owed descendants pinned to      *)
(* their parent's current epoch (`GrantedPathNeverStranded`), preserving    *)
(* InaccessibleIntermediateRepair unconditionally.                          *)
(***************************************************************************)

CONSTANTS MaxEpoch, MaxChurn, MaxExpire,
          StageIsolatedFromCommitted, \* uploading a chunk never mutates committed state
          AtomicPromotion,            \* promotion commits root + all descendants together
          RequireCompleteClosure,     \* promotion refuses a stage missing any owed level
          CheckStalenessAtPromote,    \* promotion verifies cited manifest & policy/device heads
          CheckParentChainAtPromote,  \* promotion verifies staged child cites parent's current spec
          RequireUnexpiredOnPromote,  \* promotion locks stage row and refuses expired stages
          SweepOnlyExpired,           \* expiry sweep deletes only expired uncommitted stages
          DeleteStageOnPromote        \* promotion consumes the stage row inside the commit tx

ASSUME /\ MaxEpoch \in Nat \ {0, 1}
       /\ MaxChurn \in Nat
       /\ MaxExpire \in Nat
       /\ \A flag \in {StageIsolatedFromCommitted, AtomicPromotion,
                       RequireCompleteClosure, CheckStalenessAtPromote,
                       CheckParentChainAtPromote, RequireUnexpiredOnPromote,
                       SweepOnlyExpired, DeleteStageOnPromote} :
            flag \in BOOLEAN

Stages == {1, 2}
Descendants == {1, 2}
Epochs == 1..MaxEpoch
HeadRevs == 1..(MaxEpoch + MaxChurn)
RefRevs == 1..(1 + MaxChurn)
EmptyE1 == <<0, 0>>
E1Slots == {EmptyE1} \cup (HeadRevs \X RefRevs)
EmptyE2 == <<0, 0, EmptyE1>>
E2Slots == {EmptyE2} \cup (HeadRevs \X RefRevs \X (HeadRevs \X RefRevs))

VARIABLES rootEpoch,        \* committed root key epoch
          descEpoch,        \* committed descendant key epoch: Descendants -> Epochs
          descPin,          \* committed parent epoch pin: Descendants -> Epochs
          descHead,         \* committed manifest head revision: Descendants -> HeadRevs
          refRev,           \* committed principalPolicyRefs / userDeviceHeads revision
          churnUsed,        \* concurrent head/ref advances taken so far
          expireUsed,       \* stage expirations + pre-commit abandons taken so far
          stageState,       \* Stages -> {"none", "open", "gone"}
          stageExpired,     \* Stages -> BOOLEAN
          stagePromoted,    \* Stages -> 0..2 (promotion count per stage)
          stagedE1,         \* Stages -> E1Slots: <<citedHead1, citedRefRev1>>
          stagedE2,         \* Stages -> E2Slots: <<citedHead2, citedRefRev2, citedParentSpec>>
          stageLeaked,      \* uncommitted chunk upload mutated committed state
          staleCommitted,   \* promotion committed an entry citing a stale head/ref
          staleParentCited, \* promotion committed child 2 citing an outdated parent 1 spec
          expiredPromoted,  \* an expired stage was promoted
          unexpiredSwept    \* expiry sweep deleted an unexpired open stage

vars == << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
           expireUsed, stageState, stageExpired, stagePromoted, stagedE1,
           stagedE2, stageLeaked, staleCommitted, staleParentCited,
           expiredPromoted, unexpiredSwept >>

TypeOK ==
  /\ rootEpoch \in Epochs
  /\ descEpoch \in [Descendants -> Epochs]
  /\ descPin \in [Descendants -> Epochs]
  /\ descHead \in [Descendants -> HeadRevs]
  /\ refRev \in RefRevs
  /\ churnUsed \in 0..MaxChurn
  /\ expireUsed \in 0..MaxExpire
  /\ stageState \in [Stages -> {"none", "open", "gone"}]
  /\ stageExpired \in [Stages -> BOOLEAN]
  /\ stagePromoted \in [Stages -> 0..2]
  /\ stagedE1 \in [Stages -> E1Slots]
  /\ stagedE2 \in [Stages -> E2Slots]
  /\ stageLeaked \in BOOLEAN
  /\ staleCommitted \in BOOLEAN
  /\ staleParentCited \in BOOLEAN
  /\ expiredPromoted \in BOOLEAN
  /\ unexpiredSwept \in BOOLEAN

Init ==
  /\ rootEpoch = 1
  /\ descEpoch = [d \in Descendants |-> 1]
  /\ descPin = [d \in Descendants |-> 1]
  /\ descHead = [d \in Descendants |-> 1]
  /\ refRev = 1
  /\ churnUsed = 0
  /\ expireUsed = 0
  /\ stageState = [s \in Stages |-> "none"]
  /\ stageExpired = [s \in Stages |-> FALSE]
  /\ stagePromoted = [s \in Stages |-> 0]
  /\ stagedE1 = [s \in Stages |-> EmptyE1]
  /\ stagedE2 = [s \in Stages |-> EmptyE2]
  /\ stageLeaked = FALSE
  /\ staleCommitted = FALSE
  /\ staleParentCited = FALSE
  /\ expiredPromoted = FALSE
  /\ unexpiredSwept = FALSE

E1Present(s) == stagedE1[s] # EmptyE1
E2Present(s) == stagedE2[s] # EmptyE2
E1OwnCurrent(s) == stagedE1[s] = <<descHead[1], refRev>>
E2OwnCurrent(s) ==
  /\ E2Present(s)
  /\ stagedE2[s][1] = descHead[2]
  /\ stagedE2[s][2] = refRev
E2ParentCurrent(s) == E1Present(s) /\ E2Present(s) /\ stagedE2[s][3] = stagedE1[s]
StageComplete(s) == E1Present(s) /\ E2Present(s)

----------------------------------------------------------------------------
(* Stage creation, parent-first chunk upload / re-signing, abandon, expiry *)

OpenStage(s) ==
  /\ rootEpoch = 1
  /\ stageState[s] = "none"
  /\ stageState' = [stageState EXCEPT ![s] = "open"]
  /\ stageExpired' = [stageExpired EXCEPT ![s] = FALSE]
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
                  expireUsed, stagePromoted, stagedE1, stagedE2, stageLeaked,
                  staleCommitted, staleParentCited, expiredPromoted,
                  unexpiredSwept >>

(* Upload or re-sign parent descendant 1 against current head and refs.    *)
(* Re-signing entry 1 changes its speculative manifest/key identity, which *)
(* invalidates staged child 2's cited parent spec until child 2 re-signs.  *)
UploadOrResignE1(s) ==
  /\ stageState[s] = "open"
  /\ ~stageExpired[s]
  /\ stagedE1[s] # <<descHead[1], refRev>>
  /\ stagedE1' = [stagedE1 EXCEPT ![s] = <<descHead[1], refRev>>]
  /\ IF StageIsolatedFromCommitted
       THEN /\ UNCHANGED << descEpoch, stageLeaked >>
       ELSE /\ descEpoch' = [descEpoch EXCEPT ![1] =
                               IF @ < MaxEpoch THEN @ + 1 ELSE @]
            /\ stageLeaked' = TRUE
  /\ UNCHANGED << rootEpoch, descPin, descHead, refRev, churnUsed, expireUsed,
                  stageState, stageExpired, stagePromoted, stagedE2,
                  staleCommitted, staleParentCited, expiredPromoted,
                  unexpiredSwept >>

(* Upload or re-sign child descendant 2 parent-first: requires entry 1 to  *)
(* be staged so entry 2 cites entry 1's speculative manifest/key identity. *)
UploadOrResignE2(s) ==
  /\ stageState[s] = "open"
  /\ ~stageExpired[s]
  /\ E1Present(s)
  /\ stagedE2[s] # <<descHead[2], refRev, stagedE1[s]>>
  /\ stagedE2' = [stagedE2 EXCEPT ![s] = <<descHead[2], refRev, stagedE1[s]>>]
  /\ IF StageIsolatedFromCommitted
       THEN /\ UNCHANGED << descEpoch, stageLeaked >>
       ELSE /\ descEpoch' = [descEpoch EXCEPT ![2] =
                               IF @ < MaxEpoch THEN @ + 1 ELSE @]
            /\ stageLeaked' = TRUE
  /\ UNCHANGED << rootEpoch, descPin, descHead, refRev, churnUsed, expireUsed,
                  stageState, stageExpired, stagePromoted, stagedE1,
                  staleCommitted, staleParentCited, expiredPromoted,
                  unexpiredSwept >>

(* Concurrent manifest head advance on descendant d (invalidates staged d, *)
(* and for d = 1 cascades to child 2 once parent 1 is re-signed).          *)
ConcurrentAdvanceDescendant(d) ==
  /\ churnUsed < MaxChurn
  /\ descHead[d] < MaxEpoch + MaxChurn
  /\ descHead' = [descHead EXCEPT ![d] = @ + 1]
  /\ churnUsed' = churnUsed + 1
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, refRev, expireUsed,
                  stageState, stageExpired, stagePromoted, stagedE1, stagedE2,
                  stageLeaked, staleCommitted, staleParentCited,
                  expiredPromoted, unexpiredSwept >>

(* Concurrent principalPolicyRefs or referencedUserDeviceHeads advance.    *)
ConcurrentAdvanceRefs ==
  /\ churnUsed < MaxChurn
  /\ refRev < 1 + MaxChurn
  /\ refRev' = refRev + 1
  /\ churnUsed' = churnUsed + 1
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, expireUsed,
                  stageState, stageExpired, stagePromoted, stagedE1, stagedE2,
                  stageLeaked, staleCommitted, staleParentCited,
                  expiredPromoted, unexpiredSwept >>

(* A stage's TTL elapses (bounded by MaxExpire across pre-commit expiry    *)
(* and abandonment so a replacement stage can converge under fairness).    *)
ExpireStage(s) ==
  /\ stageState[s] = "open"
  /\ ~stageExpired[s]
  /\ expireUsed < MaxExpire
  /\ stageExpired' = [stageExpired EXCEPT ![s] = TRUE]
  /\ expireUsed' = expireUsed + 1
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
                  stageState, stagePromoted, stagedE1, stagedE2, stageLeaked,
                  staleCommitted, staleParentCited, expiredPromoted,
                  unexpiredSwept >>

(* Expiry sweep deletes expired uncommitted stage rows and cascades their  *)
(* entries. Never touches committed container or keying state.             *)
SweepExpiredStage(s) ==
  /\ stageState[s] = "open"
  /\ SweepOnlyExpired => stageExpired[s]
  /\ unexpiredSwept' = (unexpiredSwept \/ ~stageExpired[s])
  /\ stageState' = [stageState EXCEPT ![s] = "gone"]
  /\ stagedE1' = [stagedE1 EXCEPT ![s] = EmptyE1]
  /\ stagedE2' = [stagedE2 EXCEPT ![s] = EmptyE2]
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
                  expireUsed, stageExpired, stagePromoted, stageLeaked,
                  staleCommitted, staleParentCited, expiredPromoted >>

(* Explicit client abandon on failure or cancellation. Pre-commit abandons *)
(* share the MaxExpire budget so a fresh stage remains available.          *)
AbandonStage(s) ==
  /\ stageState[s] = "open"
  /\ (rootEpoch > 1 \/ (~stageExpired[s] /\ expireUsed < MaxExpire))
  /\ expireUsed' = IF rootEpoch = 1 THEN expireUsed + 1 ELSE expireUsed
  /\ stageState' = [stageState EXCEPT ![s] = "gone"]
  /\ stagedE1' = [stagedE1 EXCEPT ![s] = EmptyE1]
  /\ stagedE2' = [stagedE2 EXCEPT ![s] = EmptyE2]
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
                  stageExpired, stagePromoted, stageLeaked, staleCommitted,
                  staleParentCited, expiredPromoted, unexpiredSwept >>

----------------------------------------------------------------------------
(* Atomic staged promotion inside the committing rotation transaction.     *)

PromoteRotation(s) ==
  /\ stageState[s] = "open"
  /\ rootEpoch < MaxEpoch
  /\ \A d \in Descendants : descEpoch[d] < MaxEpoch /\ descHead[d] < MaxEpoch + MaxChurn
  /\ RequireUnexpiredOnPromote => ~stageExpired[s]
  /\ IF RequireCompleteClosure
       THEN StageComplete(s)
       ELSE E1Present(s)
  /\ CheckStalenessAtPromote =>
       /\ E1OwnCurrent(s)
       /\ (E2Present(s) => E2OwnCurrent(s))
  /\ CheckParentChainAtPromote => (E2Present(s) => E2ParentCurrent(s))
  /\ LET applyTwo == AtomicPromotion /\ E2Present(s)
         nextRoot == rootEpoch + 1
         nextD1 == descEpoch[1] + 1
         nextD2 == IF applyTwo THEN descEpoch[2] + 1 ELSE descEpoch[2]
         anyOwnStale == ~E1OwnCurrent(s) \/ (E2Present(s) /\ ~E2OwnCurrent(s))
         childParentStale == E2Present(s) /\ ~E2ParentCurrent(s)
     IN /\ rootEpoch' = nextRoot
        /\ descEpoch' = <<nextD1, nextD2>>
        /\ descPin' = <<nextRoot, IF applyTwo THEN nextD1 ELSE descPin[2]>>
        /\ descHead' = <<descHead[1] + 1,
                         IF applyTwo THEN descHead[2] + 1 ELSE descHead[2]>>
        /\ staleCommitted' = (staleCommitted \/ anyOwnStale)
        /\ staleParentCited' = (staleParentCited \/ childParentStale)
        /\ expiredPromoted' = (expiredPromoted \/ stageExpired[s])
        /\ stagePromoted' = [stagePromoted EXCEPT ![s] =
                               IF @ < 2 THEN @ + 1 ELSE 2]
        /\ IF DeleteStageOnPromote
             THEN /\ stageState' = [stageState EXCEPT ![s] = "gone"]
                  /\ stagedE1' = [stagedE1 EXCEPT ![s] = EmptyE1]
                  /\ stagedE2' = [stagedE2 EXCEPT ![s] = EmptyE2]
             ELSE UNCHANGED << stageState, stagedE1, stagedE2 >>
  /\ UNCHANGED << refRev, churnUsed, expireUsed, stageExpired, stageLeaked,
                  unexpiredSwept >>

Idle == UNCHANGED vars

Next ==
  \/ \E s \in Stages :
       \/ OpenStage(s)
       \/ UploadOrResignE1(s)
       \/ UploadOrResignE2(s)
       \/ ExpireStage(s)
       \/ SweepExpiredStage(s)
       \/ AbandonStage(s)
       \/ PromoteRotation(s)
  \/ \E d \in Descendants : ConcurrentAdvanceDescendant(d)
  \/ ConcurrentAdvanceRefs
  \/ Idle

(* Honest rotator fairness: keeps opening, uploading, re-signing parent-   *)
(* first (including staged descendants after an ancestor re-signs), and    *)
(* promoting until the rotation commits, while the expiry sweep reaps      *)
(* expired stages. Concurrent churn and expiry are not forced.             *)
Fairness ==
  /\ WF_vars(\E s \in Stages : OpenStage(s))
  /\ \A s \in Stages :
       /\ WF_vars(UploadOrResignE1(s))
       /\ WF_vars(UploadOrResignE2(s))
       /\ WF_vars(PromoteRotation(s))
       /\ WF_vars(SweepExpiredStage(s))

Spec == Init /\ [][Next]_vars /\ Fairness

----------------------------------------------------------------------------
(* Safety & liveness properties *)

(* Every committed rotation leaves all owed descendants current,           *)
(* preserving InaccessibleIntermediateRepair unconditionally.              *)
GrantedPathNeverStranded ==
  /\ descPin[1] = rootEpoch
  /\ descPin[2] = descEpoch[1]

(* Uncommitted stage uploads never mutate committed container state.       *)
UncommittedStageInvisible == ~stageLeaked

(* Promotion never commits an entry citing a stale manifest or ref head.   *)
NoStaleEntryCommitted == ~staleCommitted

(* Promotion never commits a staged child citing an outdated parent spec.  *)
NoStaleChildParentCitation == ~staleParentCited

(* No expired stage is ever promoted.                                      *)
OnlyUnexpiredStagePromotes == ~expiredPromoted

(* Expiry sweep deletes only expired stages.                               *)
SweepOnlyRemovesExpiredStages == ~unexpiredSwept

(* A stage row is consumed atomically on promotion and never replayed.     *)
StageConsumedOnce == \A s \in Stages : stagePromoted[s] <= 1

(* With bounded churn/expiry, the rotator converges via parent-first       *)
(* chunking and cascading re-signing.                                      *)
StagedRotationEventuallyCommits == <>(rootEpoch > 1)

(* Every expired open stage is eventually removed by the expiry sweep.     *)
ExpiredStagesEventuallySwept ==
  \A s \in Stages :
    (stageState[s] = "open" /\ stageExpired[s]) ~> stageState[s] = "gone"

=============================================================================
