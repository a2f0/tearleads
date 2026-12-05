------------------------ MODULE EmptyFrontierUnlink ------------------------
EXTENDS Naturals

(***************************************************************************)
(* Acceptance gates for covering-baseline document unlinks and for links   *)
(* that advance the content-key epoch without a baseline. Baseline-free    *)
(* unlinks are separately modeled by DocumentKeyringReachability under     *)
(* #3588 Option C1 (writer-signed bundle + predecessor bridge + keyring).  *)
(*                                                                         *)
(* A covering-baseline unlink checks its baseline against the committed    *)
(* frontier (assertAtomicRotationBaselineCoversCommittedFrontier) while    *)
(* holding the document manifest-head write lock that sync writers also    *)
(* take exclusively. `LockedUnlink` models that lock discipline. A         *)
(* client's baseline may fall short of the committed frontier, and the     *)
(* server refuses it (CheckBaselineCoversFrontier = FALSE accepts it, and  *)
(* TLC finds the NoDataLoss violation). The baseline's segments commit     *)
(* whole with the unlink, in its transaction (appendAtomicRotationBaseline.*)
(* CommitWholeBaseline = FALSE is a server that could keep only some of    *)
(* them: the rotation then covers less than the gate checked, and TLC      *)
(* finds the NoDataLoss violation.                                         *)
(*                                                                         *)
(* An honest document link carries forward the current epoch via ML-KEM    *)
(* wrap rather than rotating. A link never carries a rotation baseline, so *)
(* a link that advances the content-key epoch must still find no committed *)
(* update to strand (assertLinkKeepsCommittedContentKeyEpoch, #2365        *)
(* finding 28). RequireEmptyFrontierOnLinkAdvance = FALSE is the pre-fix   *)
(* server, which accepted the advance, and TLC finds NoDataLoss.           *)
(*                                                                         *)
(* A rotation baseline covers history only under the epoch it is sealed    *)
(* to, and its segments are committed updates. A later link advance        *)
(* without a new baseline strands it too, so the gate asks whether any     *)
(* update is committed (hasCommittedDocumentUpdate), not whether one is    *)
(* uncovered. FrontierCheck = "uncovered" is a server that checked only    *)
(* the uncovered frontier: after a covering unlink, TLC finds a link       *)
(* advance that strands the baseline.                                      *)
(***************************************************************************)

CONSTANTS MaxUpdates, LockedUnlink, RequireEmptyFrontierOnLinkAdvance,
          FrontierCheck, CheckBaselineCoversFrontier, BaselineFrontier,
          CommitWholeBaseline

ASSUME /\ MaxUpdates \in Nat \ {0}
       /\ LockedUnlink \in BOOLEAN
       /\ CommitWholeBaseline \in BOOLEAN
       /\ RequireEmptyFrontierOnLinkAdvance \in BOOLEAN
       /\ FrontierCheck \in {"committed", "uncovered"}
       /\ CheckBaselineCoversFrontier \in BOOLEAN
       /\ BaselineFrontier \in {"committed", "uncovered"}

VARIABLES uncovered, committed, unlinkPhase, observedEmpty, covered, lost, total

vars == << uncovered, committed, unlinkPhase, observedEmpty, covered, lost, total >>

TypeOK ==
  /\ uncovered \in 0..MaxUpdates
  /\ committed \in BOOLEAN
  /\ unlinkPhase \in {"idle", "covering", "linking"}
  /\ observedEmpty \in BOOLEAN
  /\ covered \in 0..MaxUpdates
  /\ lost \in BOOLEAN
  /\ total \in 0..(MaxUpdates + 1)

Init ==
  /\ uncovered = 0
  /\ committed = FALSE
  /\ unlinkPhase = "idle"
  /\ observedEmpty = FALSE
  /\ covered = 0
  /\ lost = FALSE
  /\ total = 0

(* The emptiness proof used by assertLinkKeepsCommittedContentKeyEpoch. *)
FrontierEmpty ==
  IF FrontierCheck = "committed" THEN ~committed ELSE uncovered = 0

(* Sync writers hold the exclusive manifest-head lock, so with the lock    *)
(* discipline in force they cannot commit while an unlink or link-advance  *)
(* transaction is between its frontier check and its commit.               *)
WriterMayCommit == unlinkPhase = "idle" \/ ~LockedUnlink

Write ==
  /\ WriterMayCommit
  /\ total < MaxUpdates
  /\ uncovered' = uncovered + 1
  /\ total' = total + 1
  /\ committed' = TRUE
  /\ UNCHANGED << unlinkPhase, observedEmpty, covered, lost >>

(* A baseline-carrying unlink under the manifest-head lock. *)
BaselineAccepted(b) ==
  \/ ~CheckBaselineCoversFrontier
  \/ b = total
  \/ BaselineFrontier = "uncovered" /\ uncovered = 0

CheckCoveringUnlink ==
  /\ unlinkPhase = "idle"
  /\ total < MaxUpdates
  /\ \E b \in 0..total :
       /\ BaselineAccepted(b)
       /\ unlinkPhase' = "covering"
       /\ covered' = b
  /\ UNCHANGED << uncovered, committed, observedEmpty, lost, total >>

(* The refusal branch: a short baseline is a conflict and the client       *)
(* retries with a fresh one. Nothing is committed.                         *)
RejectCoveringUnlink ==
  /\ unlinkPhase = "idle"
  /\ \E b \in 0..total : ~BaselineAccepted(b)
  /\ UNCHANGED vars

(* Any update committed after the check is orphaned by the rotation. The   *)
(* baseline's segments are appended as committed updates, every one or     *)
(* none (appendAtomicRotationBaseline).                                    *)
CommitCoveringUnlink ==
  /\ unlinkPhase = "covering"
  /\ unlinkPhase' = "idle"
  /\ \E stored \in 0..covered :
       /\ CommitWholeBaseline => stored = covered
       /\ lost' = (lost \/ total > stored)
  /\ uncovered' = 0
  /\ total' = total + 1
  /\ committed' = TRUE
  /\ UNCHANGED << observedEmpty, covered >>

(* A link advancing the content-key epoch. It carries no baseline and      *)
(* may proceed only over an empty committed frontier.                      *)
BeginLinkAdvance ==
  /\ unlinkPhase = "idle"
  /\ unlinkPhase' = "linking"
  /\ observedEmpty' = FrontierEmpty
  /\ UNCHANGED << uncovered, committed, covered, lost, total >>

LinkAdvancesEpoch ==
  /\ unlinkPhase = "linking"
  /\ ~RequireEmptyFrontierOnLinkAdvance \/ observedEmpty
  /\ unlinkPhase' = "idle"
  /\ lost' = (lost \/ committed)
  /\ UNCHANGED << uncovered, committed, observedEmpty, covered, total >>

(* The emptiness proof failed: the link keeps the current epoch. *)
RejectLinkAdvance ==
  /\ unlinkPhase = "linking"
  /\ RequireEmptyFrontierOnLinkAdvance /\ ~observedEmpty
  /\ unlinkPhase' = "idle"
  /\ UNCHANGED << uncovered, committed, observedEmpty, covered, lost, total >>

Next ==
  \/ Write
  \/ CheckCoveringUnlink
  \/ RejectCoveringUnlink
  \/ CommitCoveringUnlink
  \/ BeginLinkAdvance
  \/ LinkAdvancesEpoch
  \/ RejectLinkAdvance

Spec == Init /\ [][Next]_vars

NoDataLoss == ~lost

(* With the lock held, the emptiness observation stays true through the    *)
(* commit window of a link advance.                                        *)
LinkAdvanceRequiresEmptyFrontier ==
  (unlinkPhase = "linking" /\ observedEmpty /\ LockedUnlink)
    => FrontierEmpty

(* With the lock held, the frontier a covering baseline was checked        *)
(* against is still the committed frontier at commit.                      *)
CoveringUnlinkCoversFrontier ==
  (unlinkPhase = "covering" /\ LockedUnlink /\ CheckBaselineCoversFrontier
     /\ BaselineFrontier = "committed")
    => total = covered

=============================================================================
