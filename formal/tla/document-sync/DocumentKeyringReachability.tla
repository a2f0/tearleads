---------------- MODULE DocumentKeyringReachability ----------------
EXTENDS FiniteSets, Naturals

(* Document content-key bridge, sealed DEK keyring, and cross-boundary      *)
(* ML-KEM-1024 content-key wrapping (#3588 C1 + 2B).                        *)
(*                                                                          *)
(* A document linked across two access-isolated folders A and B rotates its *)
(* content key (DEK) without building a rotation baseline. Each new epoch   *)
(* e >= 2 publishes:                                                        *)
(*   1. per-folder ML-KEM-1024 wraps to each linked folder's verified       *)
(*      current `containerKeyPublicKey` (`wrapOk[e][f]`),                   *)
(*   2. an immutable predecessor bridge sealing DEK(e - 1) under DEK(e)     *)
(*      (`bridgeIntact[e]`), and                                            *)
(*   3. a sealed DEK keyring of all prior epochs 1..(e - 1) under DEK(e)    *)
(*      (`keyringHonest[e]`), each checked against that epoch's immutable   *)
(*      `contentKeyCommitment`.                                             *)
(*                                                                          *)
(* Neither Alice (Folder A only) nor Bob (Folder B only) spans both folders *)
(* or holds the other folder's secret KEK. Wrapping to each folder's        *)
(* verified current `containerKeyPublicKey` lets either member rotate the   *)
(* document independently once both folders' KEK paths stay current         *)
(* (carried by ancestor revocations under #3588 B1). Retained members       *)
(* recover past poisoned bridges/keyrings via historical wraps              *)
(* (`UseWrapBackstop`) and heal the keyring on their next honest rotation.  *)

CONSTANTS MaxEpoch,
          AllowPublicKeyCrossLinkWrap,
          CarryMultiLinkedFolders,
          RequireFolderPathCurrent,
          CheckCommitment,
          UseWrapBackstop

ASSUME /\ MaxEpoch \in Nat \ {0, 1}
       /\ AllowPublicKeyCrossLinkWrap \in BOOLEAN
       /\ CarryMultiLinkedFolders \in BOOLEAN
       /\ RequireFolderPathCurrent \in BOOLEAN
       /\ CheckCommitment \in BOOLEAN
       /\ UseWrapBackstop \in BOOLEAN

Folders == {"A", "B"}
Members == {"alice", "bob"}
Epochs == 1..MaxEpoch
RotatedEpochs == 2..MaxEpoch

MemberFolder(m) == IF m = "alice" THEN "A" ELSE "B"

VARIABLES epoch,          \* current document content-key epoch
          folderCurrent,  \* f -> linked folder f has a current KEK parent path
          needsRotation,  \* TRUE after a linked folder rotated its KEK epoch
          bridgeIntact,   \* e -> predecessor bridge e -> e-1 matches commitment
          keyringHonest,  \* e -> sealed DEK keyring at e matches commitments
          wrapOk,         \* e -> f -> folder f's wrap at e matches commitment
          memberJoinedAt, \* m -> earliest epoch whose wraps member m can open
          revokedLeak,    \* a rotation wrapped a fresh DEK to a stale folder
          badKeyAccepted  \* a reader accepted key material failing commitment

vars == << epoch, folderCurrent, needsRotation, bridgeIntact, keyringHonest,
           wrapOk, memberJoinedAt, revokedLeak, badKeyAccepted >>

TypeOK ==
  /\ epoch \in Epochs
  /\ folderCurrent \in [Folders -> BOOLEAN]
  /\ needsRotation \in BOOLEAN
  /\ bridgeIntact \in [RotatedEpochs -> BOOLEAN]
  /\ keyringHonest \in [RotatedEpochs -> BOOLEAN]
  /\ wrapOk \in [Epochs -> [Folders -> BOOLEAN]]
  /\ memberJoinedAt \in [Members -> Epochs]
  /\ revokedLeak \in BOOLEAN
  /\ badKeyAccepted \in BOOLEAN

HeldFromWraps(m) ==
  IF UseWrapBackstop
  THEN { e \in memberJoinedAt[m]..epoch : wrapOk[e][MemberFolder(m)] }
  ELSE IF wrapOk[epoch][MemberFolder(m)] THEN {epoch} ELSE {}

Expand(S) ==
  S \cup { e - 1 : e \in { x \in S \cap (2..epoch) : bridgeIntact[x] } }
    \cup UNION { 1..(e - 1) : e \in { x \in S \cap (2..epoch) : keyringHonest[x] } }

RECURSIVE Iterate(_, _)
Iterate(S, n) == IF n = 0 THEN S ELSE Iterate(Expand(S), n - 1)

Closure(S) == Iterate(S, MaxEpoch)

Recoverable(m) == Closure(HeldFromWraps(m))

FullHistory == 1..epoch

CanWrapTarget(rotator, f) ==
  AllowPublicKeyCrossLinkWrap \/ (MemberFolder(rotator) = f)

Init ==
  /\ epoch = 1
  /\ folderCurrent = [f \in Folders |-> TRUE]
  /\ needsRotation = FALSE
  /\ bridgeIntact = [e \in RotatedEpochs |-> TRUE]
  /\ keyringHonest = [e \in RotatedEpochs |-> TRUE]
  /\ wrapOk = [e \in Epochs |-> [f \in Folders |-> TRUE]]
  /\ memberJoinedAt = [m \in Members |-> 1]
  /\ revokedLeak = FALSE
  /\ badKeyAccepted = FALSE

(* An ancestor revocation above multi-linked folder f. Under #3588 B1, the  *)
(* ancestor rotation carries f's rekey atomically (`CarryMultiLinkedFolders *)
(* = TRUE`) so f stays current. Without it, f stays pinned to a retired     *)
(* ancestor epoch known to the revoked member.                              *)
FolderAncestorRevoke(f) ==
  /\ folderCurrent' = [folderCurrent EXCEPT ![f] = CarryMultiLinkedFolders]
  /\ needsRotation' = TRUE
  /\ UNCHANGED << epoch, bridgeIntact, keyringHonest, wrapOk,
                  memberJoinedAt, revokedLeak, badKeyAccepted >>

(* A writer granted only on one folder rotates the document DEK to epoch+1, *)
(* wrapping via ML-KEM-1024 to every linked folder's current public key.    *)
(* An honest keyring requires the rotator to personally recover 1..epoch;   *)
(* a dishonest rotator may poison the bridge, keyring, or other folder wrap.*)
CrossBoundaryRotate(rotator, honestBridge, honestKeyring, equivocateOther) ==
  /\ epoch < MaxEpoch
  /\ wrapOk[epoch][MemberFolder(rotator)]
  /\ \A f \in Folders : CanWrapTarget(rotator, f)
  /\ RequireFolderPathCurrent => (\A f \in Folders : folderCurrent[f])
  /\ honestKeyring => (Recoverable(rotator) = FullHistory)
  /\ epoch' = epoch + 1
  /\ bridgeIntact' = [bridgeIntact EXCEPT ![epoch + 1] = honestBridge]
  /\ keyringHonest' = [keyringHonest EXCEPT ![epoch + 1] = honestKeyring]
  /\ wrapOk' =
       [wrapOk EXCEPT ![epoch + 1] =
         [f \in Folders |->
           IF f = MemberFolder(rotator) THEN TRUE ELSE ~equivocateOther]]
  /\ revokedLeak' = (revokedLeak \/ (\E f \in Folders : ~folderCurrent[f]))
  /\ needsRotation' = FALSE
  /\ UNCHANGED << folderCurrent, memberJoinedAt, badKeyAccepted >>

(* A brand-new member joins folder MemberFolder(m) at the current epoch and *)
(* therefore holds no wraps from strictly older epochs.                     *)
MemberJoinFresh(m) ==
  /\ memberJoinedAt[m] < epoch
  /\ memberJoinedAt' = [memberJoinedAt EXCEPT ![m] = epoch]
  /\ UNCHANGED << epoch, folderCurrent, needsRotation, bridgeIntact,
                  keyringHonest, wrapOk, revokedLeak, badKeyAccepted >>

(* Candidate key honesty values reader `m` can observe for epoch `e` from   *)
(* its folder wrap, an incoming predecessor bridge, or a later keyring.     *)
ObservableCandidateHonesty(m, e) ==
  (IF e \in memberJoinedAt[m]..epoch THEN {wrapOk[e][MemberFolder(m)]} ELSE {})
    \cup (IF e < epoch /\ (e + 1) \in Recoverable(m) THEN {bridgeIntact[e + 1]} ELSE {})
    \cup { keyringHonest[k] : k \in { x \in Recoverable(m) : x > e } }

(* Reader commitment gate: an honest reader accepts a candidate key only    *)
(* when it matches the immutable stored commitment for epoch `e`.           *)
AcceptsCandidate(candOk) == IF CheckCommitment THEN candOk ELSE TRUE

(* Reader opens epoch `e` from an observed wrap, bridge, or keyring and     *)
(* accepts the candidate key iff `AcceptsCandidate(candOk)` holds.          *)
ReaderOpen(m, e, candOk) ==
  /\ e \in 1..epoch
  /\ candOk \in ObservableCandidateHonesty(m, e)
  /\ AcceptsCandidate(candOk)
  /\ badKeyAccepted' = (badKeyAccepted \/ ~candOk)
  /\ UNCHANGED << epoch, folderCurrent, needsRotation, bridgeIntact,
                  keyringHonest, wrapOk, memberJoinedAt, revokedLeak >>

Next ==
  \/ \E f \in Folders : FolderAncestorRevoke(f)
  \/ \E m \in Members :
       \E hb, hk, eq \in BOOLEAN :
         CrossBoundaryRotate(m, hb, hk, eq)
  \/ \E m \in Members : MemberJoinFresh(m)
  \/ \E m \in Members :
       \E e \in 1..epoch :
         \E candOk \in ObservableCandidateHonesty(m, e) :
           ReaderOpen(m, e, candOk)

Spec == Init /\ [][Next]_vars

(* Safety: never wrap a fresh DEK to a stale co-linked folder.              *)
NoRevokedLeak == ~revokedLeak

(* Safety: never accept key material that fails its epoch commitment.       *)
NoBadKeyAccepted == ~badKeyAccepted

(* Structural: multi-linked folders stay current across ancestor revokes.   *)
MultiLinkedFoldersStayCurrent == \A f \in Folders : folderCurrent[f]

(* Liveness/Availability: when a single-folder member holds the current DEK *)
(* and full history and linked folders are current, an honest cross-boundary*)
(* rotation by that single-folder writer is enabled without waiting on a    *)
(* spanning member.                                                         *)
SingleFolderWriterCanRotate ==
  \A m \in Members :
    (needsRotation /\ epoch < MaxEpoch /\ wrapOk[epoch][MemberFolder(m)]
      /\ Recoverable(m) = FullHistory /\ MultiLinkedFoldersStayCurrent)
      => ENABLED CrossBoundaryRotate(m, TRUE, TRUE, FALSE)

(* Cold-reader reachability: an honest current keyring unlocks all history  *)
(* for any current reader, including a fresh joiner at `epoch`.             *)
HonestSnapshotComplete ==
  \A m \in Members :
    (epoch >= 2 /\ keyringHonest[epoch] /\ wrapOk[epoch][MemberFolder(m)])
      => Recoverable(m) = FullHistory

(* Retained-member resilience: historical wraps keep every covered epoch    *)
(* recoverable regardless of later poisoned bridges or keyrings.            *)
WrapBackstopPreservesRetainedRecovery ==
  \A m \in Members :
    \A e \in memberJoinedAt[m]..epoch :
      wrapOk[e][MemberFolder(m)] => e \in Recoverable(m)

====================================================================
