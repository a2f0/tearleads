import Tearleads.Transparency.Proof.Inclusion
import Tearleads.Transparency.Proof.ConsistencySound

/-!
# Checkpoint wrapper theorems

Unbounded completeness, soundness, log-id checks, and size-mismatch refusal
theorems for `verifyInclusionCheckpoint` and `verifyConsistencyCheckpoints`,
extending Gate F3 (`Proof/Inclusion.lean`, `Proof/Consistency.lean`,
`Proof/ConsistencySound.lean`) over checkpoint metadata.
-/

namespace Tearleads.Transparency

/-- Mismatched proof and checkpoint tree sizes are always refused with
`object_mismatch`, before index bounds or audit-path hashing run. -/
theorem inclusionCheckpoint_size_mismatch_refused
    (leafDigest : Digest) (checkpoint : Checkpoint) (proof : InclusionProof)
    (hMismatch : proof.treeSize ≠ checkpoint.treeSize) :
    verifyInclusionCheckpoint leafDigest checkpoint proof = .refused .objectMismatch := by
  unfold verifyInclusionCheckpoint
  simp [hMismatch]

/-- Changing only `checkpoint.logId` never changes the outcome of
`verifyInclusionCheckpoint`, matching Rust `verify_inclusion`. -/
theorem inclusionCheckpoint_logId_independent
    (leafDigest : Digest) (checkpoint : Checkpoint) (proof : InclusionProof)
    (otherLogId : Nat) :
    verifyInclusionCheckpoint leafDigest { checkpoint with logId := otherLogId } proof =
      verifyInclusionCheckpoint leafDigest checkpoint proof := rfl

/-- For every log id, tree size, and valid leaf index, an honest inclusion
proof matching the checkpoint's tree size is accepted. -/
theorem inclusionCheckpoint_complete
    (values : Nat → Nat) (logId size index : Nat) (hIndex : index < size) :
    verifyInclusionCheckpoint (.leaf (values index))
      { logId := logId, treeSize := size, rootDigest := root values size }
      { treeSize := size
        leafIndex := index
        auditPath := (inclusionPath size index).map (Range.digest values) } =
      .accepted := by
  unfold verifyInclusionCheckpoint
  simp only [ne_eq, not_true_eq_false, ite_false]
  exact inclusion_complete values size index hIndex

/-- Against an honest checkpoint root, any accepted inclusion proof has
matching tree size, an in-bounds leaf index, and proves the committed leaf. -/
theorem inclusionCheckpoint_sound
    (values : Nat → Nat) (logId size : Nat) (leafDigest : Digest)
    (proof : InclusionProof)
    (hAccepted :
      verifyInclusionCheckpoint leafDigest
        { logId := logId, treeSize := size, rootDigest := root values size }
        proof = .accepted) :
    proof.treeSize = size ∧ proof.leafIndex < size ∧
      leafDigest = .leaf (values proof.leafIndex) := by
  unfold verifyInclusionCheckpoint at hAccepted
  by_cases hSize : proof.treeSize = size
  · simp only [hSize, ne_eq, not_true_eq_false, ite_false] at hAccepted
    have hBound : proof.leafIndex < size := by
      by_cases hLt : proof.leafIndex < size
      · exact hLt
      · have hInvalid : size = 0 ∨ size ≤ proof.leafIndex := Or.inr (Nat.le_of_not_lt hLt)
        unfold verifyInclusion at hAccepted
        simp [hInvalid] at hAccepted
    exact ⟨hSize, hBound,
      inclusion_sound values size proof.leafIndex leafDigest proof.auditPath hAccepted⟩
  · simp [hSize] at hAccepted

/-- Checkpoints from different logs are always refused with `object_mismatch`,
before size checks, rollback, equivocation, or consistency walk checks. -/
theorem consistencyCheckpoints_logId_mismatch_refused
    (previous current : Checkpoint) (proof : ConsistencyProof)
    (hLog : previous.logId ≠ current.logId) :
    verifyConsistencyCheckpoints previous current proof = .refused .objectMismatch := by
  unfold verifyConsistencyCheckpoints
  simp [hLog]

/-- A consistency proof whose `previousTreeSize` disagrees with
`previous.treeSize` is always refused with `object_mismatch`. -/
theorem consistencyCheckpoints_previous_size_mismatch_refused
    (previous current : Checkpoint) (proof : ConsistencyProof)
    (hPrevSize : proof.previousTreeSize ≠ previous.treeSize) :
    verifyConsistencyCheckpoints previous current proof = .refused .objectMismatch := by
  unfold verifyConsistencyCheckpoints
  by_cases hLog : previous.logId = current.logId
  · simp [hLog, hPrevSize]
  · simp [hLog]

/-- A consistency proof whose `treeSize` disagrees with `current.treeSize` is
always refused with `object_mismatch`. -/
theorem consistencyCheckpoints_tree_size_mismatch_refused
    (previous current : Checkpoint) (proof : ConsistencyProof)
    (hTreeSize : proof.treeSize ≠ current.treeSize) :
    verifyConsistencyCheckpoints previous current proof = .refused .objectMismatch := by
  unfold verifyConsistencyCheckpoints
  by_cases hLog : previous.logId = current.logId
  · by_cases hPrev : proof.previousTreeSize = previous.treeSize
    · simp [hLog, hPrev, hTreeSize]
    · simp [hLog, hPrev]
  · simp [hLog]

/-- For every log id and `previous ≤ size`, an honest consistency proof
between honest same-log checkpoints is accepted. -/
theorem consistencyCheckpoints_complete
    (values : Nat → Nat) (logId previous size : Nat) (hLe : previous ≤ size) :
    verifyConsistencyCheckpoints
      { logId := logId, treeSize := previous, rootDigest := root values previous }
      { logId := logId, treeSize := size, rootDigest := root values size }
      { previousTreeSize := previous
        treeSize := size
        nodes := (consistencyPath previous size).map (Range.digest values) } =
      .accepted := by
  unfold verifyConsistencyCheckpoints
  simp only [ne_eq, not_true_eq_false, ite_false]
  exact consistency_complete values previous size hLe

/-- Against an honest current checkpoint, any accepted consistency proof
forces matching log ids, matching proof/checkpoint sizes, monotone tree
growth, and pins `previous.rootDigest` to the honest prefix root. -/
theorem consistencyCheckpoints_sound
    (values : Nat → Nat) (logId size : Nat)
    (previous : Checkpoint) (proof : ConsistencyProof)
    (hAccepted :
      verifyConsistencyCheckpoints previous
        { logId := logId, treeSize := size, rootDigest := root values size }
        proof = .accepted) :
    previous.logId = logId ∧
    proof.previousTreeSize = previous.treeSize ∧
    proof.treeSize = size ∧
    previous.treeSize ≤ size ∧
    previous.rootDigest = root values previous.treeSize := by
  unfold verifyConsistencyCheckpoints at hAccepted
  by_cases hLog : previous.logId = logId
  · simp only [hLog, ne_eq, not_true_eq_false, ite_false] at hAccepted
    by_cases hPrev : proof.previousTreeSize = previous.treeSize
    · simp only [hPrev, not_true_eq_false, ite_false] at hAccepted
      by_cases hSize : proof.treeSize = size
      · simp only [hSize, not_true_eq_false, ite_false] at hAccepted
        have hLe : previous.treeSize ≤ size := by
          by_cases hOrd : previous.treeSize ≤ size
          · exact hOrd
          · have hLt : size < previous.treeSize := Nat.lt_of_not_ge hOrd
            unfold verifyConsistency at hAccepted
            simp [hLt] at hAccepted
        exact ⟨hLog, hPrev, hSize, hLe,
          consistency_sound values previous.treeSize size previous.rootDigest proof.nodes hAccepted⟩
      · simp [hSize] at hAccepted
    · simp [hPrev] at hAccepted
  · simp [hLog] at hAccepted

/-- info: 'Tearleads.Transparency.inclusionCheckpoint_size_mismatch_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms inclusionCheckpoint_size_mismatch_refused

/-- info: 'Tearleads.Transparency.inclusionCheckpoint_logId_independent' does not depend on any axioms -/
#guard_msgs in
#print axioms inclusionCheckpoint_logId_independent

/-- info: 'Tearleads.Transparency.inclusionCheckpoint_complete' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inclusionCheckpoint_complete

/-- info: 'Tearleads.Transparency.inclusionCheckpoint_sound' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inclusionCheckpoint_sound

/-- info: 'Tearleads.Transparency.consistencyCheckpoints_logId_mismatch_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms consistencyCheckpoints_logId_mismatch_refused

/-- info: 'Tearleads.Transparency.consistencyCheckpoints_previous_size_mismatch_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms consistencyCheckpoints_previous_size_mismatch_refused

/-- info: 'Tearleads.Transparency.consistencyCheckpoints_tree_size_mismatch_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms consistencyCheckpoints_tree_size_mismatch_refused

/-- info: 'Tearleads.Transparency.consistencyCheckpoints_complete' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms consistencyCheckpoints_complete

/-- info: 'Tearleads.Transparency.consistencyCheckpoints_sound' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms consistencyCheckpoints_sound

end Tearleads.Transparency
