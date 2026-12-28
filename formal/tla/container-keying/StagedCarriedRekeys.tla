---------------------- MODULE StagedCarriedRekeys ----------------------
EXTENDS Naturals

(***************************************************************************)
(* Staged carried descendant container rekeys (#3602): an additive scale-up *)
(* over InaccessibleIntermediateRepair that lets an authorized rotator      *)
(* upload owed descendant rekeys across chunked requests into uncommitted   *)
(* stage rows (`carried_rekey_stages` + `carried_rekey_stage_entries`),     *)
(* selectively re-sign any entries invalidated by concurrent manifest,      *)
(* principal-policy, or user-device-head advances, and promote every owed   *)
(* descendant atomically inside the committing rotation transaction.        *)
(*                                                                         *)
(* Chain: root -> 1 -> 2 -> leaf (Descendants = {1, 2}).                   *)
(* Every committed rotation must leave both owed descendants pinned to      *)
(* their parent's current epoch (`GrantedPathNeverStranded`), preserving    *)
(* InaccessibleIntermediateRepair unconditionally.                          *)
(***************************************************************************)

CONSTANTS MaxEpoch, MaxChurn, MaxExpire,
          StageIsolatedFromCommitted, \* uploading a chunk never mutates committed state
          AtomicPromotion,            \* promotion commits root + all descendants together
          RequireCompleteClosure,     \* promotion refuses a stage missing any owed level
          CheckStalenessAtPromote,    \* promotion verifies cited manifest & policy/device heads
          RequireUnexpiredOnPromote,  \* promotion locks stage row and refuses expired stages
          SweepOnlyExpired,           \* expiry sweep deletes only expired uncommitted stages
          DeleteStageOnPromote        \* promotion consumes the stage row inside the commit tx

ASSUME /\ MaxEpoch \in Nat \ {0, 1}
       /\ MaxChurn \in Nat
       /\ MaxExpire \in Nat
       /\ \A flag \in {StageIsolatedFromCommitted, AtomicPromotion,
                       RequireCompleteClosure, CheckStalenessAtPromote,
                       RequireUnexpiredOnPromote, SweepOnlyExpired,
                       DeleteStageOnPromote} : flag \in BOOLEAN

Stages == {1, 2}
Descendants == {1, 2}
Epochs == 1..MaxEpoch
HeadRevs == 1..(MaxEpoch + MaxChurn)
RefRevs == 1..(1 + MaxChurn)
EmptyEntry == <<0, 0>>
StageSlots == {EmptyEntry} \cup (HeadRevs \X RefRevs)

VARIABLES rootEpoch,        \* committed root key epoch
          descEpoch,        \* committed descendant key epoch: Descendants -> Epochs
          descPin,          \* committed parent epoch pin: Descendants -> Epochs
          descHead,         \* committed manifest head revision: Descendants -> HeadRevs
          refRev,           \* committed principalPolicyRefs / userDeviceHeads revision
          churnUsed,        \* concurrent head/ref advances taken so far
          expireUsed,       \* stage expirations taken so far
          stageState,       \* Stages -> {"none", "open", "gone"}
          stageExpired,     \* Stages -> BOOLEAN
          stagePromoted,    \* Stages -> 0..2 (promotion count per stage)
          stagedEntry,      \* Stages -> [Descendants -> StageSlots]
          stageLeaked,      \* uncommitted chunk upload mutated committed state
          staleCommitted,   \* promotion committed an entry citing a stale head/ref
          expiredPromoted,  \* an expired stage was promoted
          unexpiredSwept    \* expiry sweep deleted an unexpired open stage

vars == << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
           expireUsed, stageState, stageExpired, stagePromoted, stagedEntry,
           stageLeaked, staleCommitted, expiredPromoted, unexpiredSwept >>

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
  /\ stagedEntry \in [Stages -> [Descendants -> StageSlots]]
  /\ stageLeaked \in BOOLEAN
  /\ staleCommitted \in BOOLEAN
  /\ expiredPromoted \in BOOLEAN
  /\ unexpiredSwept \in BOOLEAN

EmptyEntries == [d \in Descendants |-> EmptyEntry]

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
  /\ stagedEntry = [s \in Stages |-> EmptyEntries]
  /\ stageLeaked = FALSE
  /\ staleCommitted = FALSE
  /\ expiredPromoted = FALSE
  /\ unexpiredSwept = FALSE

EntryPresent(s, d) == stagedEntry[s][d] # EmptyEntry
EntryCurrent(s, d) == stagedEntry[s][d] = <<descHead[d], refRev>>
StageComplete(s) == \A d \in Descendants : EntryPresent(s, d)
StageAllCurrent(s) == \A d \in Descendants : EntryCurrent(s, d)

----------------------------------------------------------------------------
(* Stage creation, chunk upload / selective re-signing, abandon, expiry *)

OpenStage(s) ==
  /\ rootEpoch = 1
  /\ stageState[s] = "none"
  /\ stageState' = [stageState EXCEPT ![s] = "open"]
  /\ stageExpired' = [stageExpired EXCEPT ![s] = FALSE]
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
                  expireUsed, stagePromoted, stagedEntry, stageLeaked,
                  staleCommitted, expiredPromoted, unexpiredSwept >>

(* Upload an unuploaded chunk or selectively re-sign a stale staged entry. *)
UploadOrResignChunk(s, d) ==
  /\ stageState[s] = "open"
  /\ ~stageExpired[s]
  /\ stagedEntry[s][d] # <<descHead[d], refRev>>
  /\ stagedEntry' = [stagedEntry EXCEPT ![s][d] = <<descHead[d], refRev>>]
  /\ IF StageIsolatedFromCommitted
       THEN /\ UNCHANGED << descEpoch, stageLeaked >>
       ELSE /\ descEpoch' = [descEpoch EXCEPT ![d] =
                               IF @ < MaxEpoch THEN @ + 1 ELSE @]
            /\ stageLeaked' = TRUE
  /\ UNCHANGED << rootEpoch, descPin, descHead, refRev, churnUsed, expireUsed,
                  stageState, stageExpired, stagePromoted, staleCommitted,
                  expiredPromoted, unexpiredSwept >>

(* Concurrent manifest head advance on descendant d (invalidates staged d). *)
ConcurrentAdvanceDescendant(d) ==
  /\ churnUsed < MaxChurn
  /\ descHead[d] < MaxEpoch + MaxChurn
  /\ descHead' = [descHead EXCEPT ![d] = @ + 1]
  /\ churnUsed' = churnUsed + 1
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, refRev, expireUsed,
                  stageState, stageExpired, stagePromoted, stagedEntry,
                  stageLeaked, staleCommitted, expiredPromoted,
                  unexpiredSwept >>

(* Concurrent principalPolicyRefs or referencedUserDeviceHeads advance.    *)
ConcurrentAdvanceRefs ==
  /\ churnUsed < MaxChurn
  /\ refRev < 1 + MaxChurn
  /\ refRev' = refRev + 1
  /\ churnUsed' = churnUsed + 1
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, expireUsed,
                  stageState, stageExpired, stagePromoted, stagedEntry,
                  stageLeaked, staleCommitted, expiredPromoted,
                  unexpiredSwept >>

(* A stage's TTL elapses (bounded by MaxExpire across pre-commit expiry    *)
(* and abandonment so a replacement stage can converge under fairness).    *)
ExpireStage(s) ==
  /\ stageState[s] = "open"
  /\ ~stageExpired[s]
  /\ expireUsed < MaxExpire
  /\ stageExpired' = [stageExpired EXCEPT ![s] = TRUE]
  /\ expireUsed' = expireUsed + 1
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
                  stageState, stagePromoted, stagedEntry, stageLeaked,
                  staleCommitted, expiredPromoted, unexpiredSwept >>

(* Expiry sweep deletes expired uncommitted stage rows and cascades their  *)
(* entries. Never touches committed container or keying state.             *)
SweepExpiredStage(s) ==
  /\ stageState[s] = "open"
  /\ SweepOnlyExpired => stageExpired[s]
  /\ unexpiredSwept' = (unexpiredSwept \/ ~stageExpired[s])
  /\ stageState' = [stageState EXCEPT ![s] = "gone"]
  /\ stagedEntry' = [stagedEntry EXCEPT ![s] = EmptyEntries]
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
                  expireUsed, stageExpired, stagePromoted, stageLeaked,
                  staleCommitted, expiredPromoted >>

(* Explicit client abandon on failure or cancellation. Pre-commit abandons *)
(* share the MaxExpire budget so a fresh stage remains available.          *)
AbandonStage(s) ==
  /\ stageState[s] = "open"
  /\ (rootEpoch > 1 \/ (~stageExpired[s] /\ expireUsed < MaxExpire))
  /\ expireUsed' = IF rootEpoch = 1 THEN expireUsed + 1 ELSE expireUsed
  /\ stageState' = [stageState EXCEPT ![s] = "gone"]
  /\ stagedEntry' = [stagedEntry EXCEPT ![s] = EmptyEntries]
  /\ UNCHANGED << rootEpoch, descEpoch, descPin, descHead, refRev, churnUsed,
                  stageExpired, stagePromoted, stageLeaked, staleCommitted,
                  expiredPromoted, unexpiredSwept >>

----------------------------------------------------------------------------
(* Atomic staged promotion inside the committing rotation transaction.     *)

PromoteRotation(s) ==
  /\ stageState[s] = "open"
  /\ rootEpoch < MaxEpoch
  /\ \A d \in Descendants : descEpoch[d] < MaxEpoch /\ descHead[d] < MaxEpoch + MaxChurn
  /\ RequireUnexpiredOnPromote => ~stageExpired[s]
  /\ IF RequireCompleteClosure
       THEN StageComplete(s)
       ELSE EntryPresent(s, 1)
  /\ CheckStalenessAtPromote =>
       (\A d \in Descendants : EntryPresent(s, d) => EntryCurrent(s, d))
  /\ LET applyTwo == AtomicPromotion /\ EntryPresent(s, 2)
         nextRoot == rootEpoch + 1
         nextD1 == descEpoch[1] + 1
         nextD2 == IF applyTwo THEN descEpoch[2] + 1 ELSE descEpoch[2]
         anyStale == \E d \in Descendants :
                       EntryPresent(s, d) /\ ~EntryCurrent(s, d)
     IN /\ rootEpoch' = nextRoot
        /\ descEpoch' = <<nextD1, nextD2>>
        /\ descPin' = <<nextRoot, IF applyTwo THEN nextD1 ELSE descPin[2]>>
        /\ descHead' = <<descHead[1] + 1,
                         IF applyTwo THEN descHead[2] + 1 ELSE descHead[2]>>
        /\ staleCommitted' = (staleCommitted \/ anyStale)
        /\ expiredPromoted' = (expiredPromoted \/ stageExpired[s])
        /\ stagePromoted' = [stagePromoted EXCEPT ![s] =
                               IF @ < 2 THEN @ + 1 ELSE 2]
        /\ IF DeleteStageOnPromote
             THEN /\ stageState' = [stageState EXCEPT ![s] = "gone"]
                  /\ stagedEntry' = [stagedEntry EXCEPT ![s] = EmptyEntries]
             ELSE UNCHANGED << stageState, stagedEntry >>
  /\ UNCHANGED << refRev, churnUsed, expireUsed, stageExpired, stageLeaked,
                  unexpiredSwept >>

Idle == UNCHANGED vars

Next ==
  \/ \E s \in Stages :
       \/ OpenStage(s)
       \/ ExpireStage(s)
       \/ SweepExpiredStage(s)
       \/ AbandonStage(s)
       \/ PromoteRotation(s)
       \/ \E d \in Descendants : UploadOrResignChunk(s, d)
  \/ \E d \in Descendants : ConcurrentAdvanceDescendant(d)
  \/ ConcurrentAdvanceRefs
  \/ Idle

(* Honest rotator fairness: keeps opening/uploading/re-signing/promoting   *)
(* until the rotation commits, and the expiry sweep keeps reaping expired  *)
(* stages. Concurrent churn and expiry are not forced.                     *)
Fairness ==
  /\ WF_vars(\E s \in Stages : OpenStage(s))
  /\ \A s \in Stages :
       /\ \A d \in Descendants : WF_vars(UploadOrResignChunk(s, d))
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

(* No expired stage is ever promoted.                                      *)
OnlyUnexpiredStagePromotes == ~expiredPromoted

(* Expiry sweep deletes only expired stages.                               *)
SweepOnlyRemovesExpiredStages == ~unexpiredSwept

(* A stage row is consumed atomically on promotion and never replayed.     *)
StageConsumedOnce == \A s \in Stages : stagePromoted[s] <= 1

(* With bounded churn/expiry, the rotator converges via chunking/re-sign.  *)
StagedRotationEventuallyCommits == <>(rootEpoch > 1)

(* Every expired open stage is eventually removed by the expiry sweep.     *)
ExpiredStagesEventuallySwept ==
  \A s \in Stages :
    (stageState[s] = "open" /\ stageExpired[s]) ~> stageState[s] = "gone"

=============================================================================
