---------------------- MODULE SignedContainerDeletion ----------------------
EXTENDS Naturals, Sequences

(* A group is granted one leaf folder below one other folder. A device gives *)
(* the group a new key and may leave the leaf out only if it was deleted.    *)
(* "late" is an admin of the leaf through the folder above and may lose that *)
(* access. "other" always keeps it.                                          *)
CONSTANTS MaxPath, MaxLeaf, ServerHonest,
          RequireProof, ServeProofToLaterAdmin,
          BindLeafHead, RefuseCitationRegression,
          RefuseOlderPath, RefuseSignerRevokedSince,
          KeepUnconfirmedGrant, BindDeviceStateHash
ASSUME /\ MaxPath \in Nat \ {0} /\ MaxLeaf \in Nat \ {0}
       /\ {ServerHonest, RequireProof, ServeProofToLaterAdmin, BindLeafHead,
           RefuseCitationRegression, RefuseOlderPath,
           RefuseSignerRevokedSince, KeepUnconfirmedGrant,
           BindDeviceStateHash} \subseteq BOOLEAN

VARIABLES path,         \* newest state of the folder above
          revokedAt,    \* first state of it without "late"; 0 while there is none
          leaf,         \* the state of the folder above that each leaf state cites
          deletion,     \* the committed deletion, or NoProof
          pinnedPath, pinnedLeaf,  \* what the device has verified; 0 is nothing
          readAtDeletion,  \* the device's user could read the leaf when it went
          change,       \* what became of the leaf in the group's key change
          accepted,     \* the proof that the device left the leaf out for
          grantDropped, refusedHonest
vars == <<path, revokedAt, leaf, deletion, pinnedPath, pinnedLeaf,
          readAtDeletion, change, accepted, grantDropped, refusedHonest>>

Signers == {"late", "other"}
NoProof == [signer |-> "none", head |-> 0, cites |-> 0, deviceState |-> "none"]
Proofs == [signer: Signers, head: 1..MaxLeaf, cites: 1..MaxPath,
           deviceState: {"valid", "forged"}]
Live == deletion = NoProof

AdminAt(signer, state) ==
  signer = "other" \/ revokedAt = 0 \/ state < revokedAt

(* A proof that a signature of an admin at the cited state stands behind. *)
Signed(proof) ==
  /\ proof.head <= Len(leaf) /\ proof.cites <= path
  /\ AdminAt(proof.signer, proof.cites)

Init ==
  /\ path = 1 /\ revokedAt = 0 /\ leaf = <<1>> /\ deletion = NoProof
  /\ pinnedPath = 0 /\ pinnedLeaf = 0 /\ readAtDeletion \in BOOLEAN
  /\ change = "pending" /\ accepted = NoProof
  /\ grantDropped = FALSE /\ refusedHonest = FALSE

(* The folder above changes with or without the leaf still being there. *)
AdvancePath ==
  /\ path < MaxPath /\ path' = path + 1
  /\ revokedAt' \in IF revokedAt = 0 THEN {0, path + 1} ELSE {revokedAt}
  /\ UNCHANGED <<leaf, deletion, pinnedPath, pinnedLeaf, readAtDeletion,
                  change, accepted, grantDropped, refusedHonest>>

RewriteLeaf ==
  /\ Live /\ Len(leaf) < MaxLeaf /\ leaf' = Append(leaf, path)
  /\ UNCHANGED <<path, revokedAt, deletion, pinnedPath, pinnedLeaf,
                  readAtDeletion, change, accepted, grantDropped, refusedHonest>>

(* The honest API commits a deletion only against both current states. *)
DeleteLeaf(signer) ==
  /\ Live /\ AdminAt(signer, path)
  /\ deletion' = [signer |-> signer, head |-> Len(leaf), cites |-> path,
                  deviceState |-> "valid"]
  /\ UNCHANGED <<path, revokedAt, leaf, pinnedPath, pinnedLeaf,
                  readAtDeletion, change, accepted, grantDropped, refusedHonest>>

(* No projection of a deleted leaf is left, so its pin stays where it is. *)
HonestSync ==
  /\ ServerHonest /\ change = "pending"
  /\ pinnedPath' = path
  /\ pinnedLeaf' = IF Live THEN Len(leaf) ELSE pinnedLeaf
  /\ UNCHANGED <<path, revokedAt, leaf, deletion, readAtDeletion,
                  change, accepted, grantDropped, refusedHonest>>

DishonestSync ==
  /\ ~ServerHonest /\ change = "pending"
  /\ pinnedPath' \in pinnedPath..path
  /\ pinnedLeaf' \in pinnedLeaf..Len(leaf)
  /\ UNCHANGED <<path, revokedAt, leaf, deletion, readAtDeletion,
                  change, accepted, grantDropped, refusedHonest>>

KnownRevokedSince(proof) == ~AdminAt(proof.signer, pinnedPath)

Acceptable(proof) ==
  /\ proof # NoProof
  /\ BindLeafHead => proof.head >= pinnedLeaf
  /\ RefuseCitationRegression => proof.cites >= leaf[proof.head]
  /\ RefuseOlderPath => proof.cites >= pinnedPath
  /\ RefuseSignerRevokedSince => ~KnownRevokedSince(proof)
  /\ BindDeviceStateHash => proof.deviceState = "valid"

LeaveOut(proof) ==
  /\ change' = "leftOut" /\ accepted' = proof
  /\ grantDropped' =
       (proof # NoProof /\ (KeepUnconfirmedGrant => ~KnownRevokedSince(proof)))
  /\ UNCHANGED <<path, revokedAt, leaf, deletion, pinnedPath, pinnedLeaf,
                  readAtDeletion, refusedHonest>>

RewriteInChange ==
  /\ change = "pending" /\ Live /\ change' = "rewritten"
  /\ UNCHANGED <<path, revokedAt, leaf, deletion, pinnedPath, pinnedLeaf,
                  readAtDeletion, accepted, grantDropped, refusedHonest>>

ServedDeletion ==
  IF readAtDeletion \/ ServeProofToLaterAdmin THEN deletion ELSE NoProof

HonestLeaveOut ==
  /\ ServerHonest /\ change = "pending" /\ ~Live
  /\ (~RequireProof \/ Acceptable(ServedDeletion))
  /\ LeaveOut(ServedDeletion)

HonestRefusal ==
  /\ ServerHonest /\ change = "pending" /\ ~Live /\ ~refusedHonest
  /\ RequireProof /\ ~Acceptable(ServedDeletion)
  /\ refusedHonest' = TRUE
  /\ UNCHANGED <<path, revokedAt, leaf, deletion, pinnedPath, pinnedLeaf,
                  readAtDeletion, change, accepted, grantDropped>>

(* The server hides the leaf, live or not, with any proof that "late" could *)
(* have signed, or with none.                                               *)
DishonestLeaveOut ==
  /\ ~ServerHonest /\ change = "pending"
  /\ \/ /\ ~RequireProof /\ LeaveOut(NoProof)
     \/ \E proof \in Proofs:
          /\ proof.signer = "late" /\ Signed(proof)
          /\ Acceptable(proof) /\ LeaveOut(proof)

Next == AdvancePath \/ RewriteLeaf \/ (\E signer \in Signers: DeleteLeaf(signer))
        \/ HonestSync \/ DishonestSync \/ RewriteInChange
        \/ HonestLeaveOut \/ HonestRefusal \/ DishonestLeaveOut
        \/ UNCHANGED vars

(* Only what this device and an honest server do is fair. No other device   *)
(* ever has to act.                                                         *)
Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(RewriteInChange) /\ WF_vars(HonestLeaveOut)

TypeOK ==
  /\ path \in 1..MaxPath /\ revokedAt \in 0..MaxPath
  /\ leaf \in Seq(1..MaxPath) /\ Len(leaf) \in 1..MaxLeaf
  /\ deletion \in Proofs \cup {NoProof} /\ accepted \in Proofs \cup {NoProof}
  /\ pinnedPath \in 0..path /\ pinnedLeaf \in 0..Len(leaf)
  /\ change \in {"pending", "rewritten", "leftOut"}
  /\ {readAtDeletion, grantDropped, refusedHonest} \subseteq BOOLEAN

HonestServerNeverRefused == ~refusedHonest

(* The server alone cannot make a device leave out a folder. *)
LeftOutOnlyByAnAdmin ==
  change = "leftOut" => (accepted # NoProof /\ Signed(accepted))

(* Somebody who has lost access can only hide a folder of which this device *)
(* has seen no state from after that.                                       *)
RevokedSignerNeedsUnseenLeaf ==
  (change = "leftOut" /\ accepted.signer = "late" /\ revokedAt # 0)
    => \A state \in 1..pinnedLeaf: leaf[state] < revokedAt

(* A device that knows of the revocation keeps the grant and says so. *)
DroppedGrantNeedsUnseenRevocation ==
  (grantDropped /\ accepted.signer = "late" /\ revokedAt # 0)
    => pinnedPath < revokedAt

(* An accepted deletion proof binds the signer device to a valid state_hash *)
(* rather than falling back to a bare device_id key.                        *)
AcceptedProofBindsDeviceState ==
  change = "leftOut" => accepted.deviceState = "valid"

(* No deletion and no later change of the folder above stops the change. *)
ChangeCompletes == <>(change # "pending")
=============================================================================
