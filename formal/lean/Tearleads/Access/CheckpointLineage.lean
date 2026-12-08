/-!
# Checkpoint monotonicity and KEK lineage algebra (Gate F4 of #2682)

Models local access-manifest checkpoint verification from
`packages/core/crates/tearleads-core/src/keying/container/access/checkpoint.rs`
(`check_access_manifest_local_checkpoint`) and KEK epoch lineage no-reuse from
`packages/core/crates/tearleads-core/src/keying/container/kek/lineage.rs`
(`historical_binding`).
-/

namespace Tearleads.Access

/-- Refusal codes shared with `KeyingVerificationCode`. -/
inductive RefusalCode where
  | objectMismatch
  | rollback
  | equivocation
  | stalePredecessor
  | keyEpochReuse
  deriving DecidableEq, Repr

def RefusalCode.name : RefusalCode → String
  | .objectMismatch => "object_mismatch"
  | .rollback => "rollback"
  | .equivocation => "equivocation"
  | .stalePredecessor => "stale_predecessor"
  | .keyEpochReuse => "key_epoch_reuse"

/-- Outcome of a checkpoint or lineage verifier. -/
inductive Outcome where
  | accepted
  | refused (code : RefusalCode)
  deriving DecidableEq, Repr

def Outcome.name : Outcome → String
  | .accepted => "ok"
  | .refused code => code.name

/-- A locally accepted manifest checkpoint (object, org, epoch, hash). -/
structure Checkpoint where
  objectId : Nat
  orgId : Nat
  epoch : Nat
  manifestHash : Nat
  deriving DecidableEq, Repr

/-- One verified manifest link in a checkpoint predecessor chain. -/
structure ManifestLink where
  objectId : Nat
  orgId : Nat
  epoch : Nat
  manifestHash : Nat
  previousManifestHash : Nat
  deriving DecidableEq, Repr

/-- The checkpoint induced by a verified manifest link. -/
def ManifestLink.asCheckpoint (link : ManifestLink) : Checkpoint :=
  { objectId := link.objectId
    orgId := link.orgId
    epoch := link.epoch
    manifestHash := link.manifestHash }

/-- Walks a predecessor chain starting from `(expectedEpoch, expectedPrevHash)`,
matching the loop in `check_access_manifest_local_checkpoint`. -/
def walkCheckpointChain (cp : Checkpoint) :
    Nat → Nat → List ManifestLink → Outcome
  | _, _, [] => .accepted
  | expectedEpoch, expectedPrevHash, link :: rest =>
    if link.objectId ≠ cp.objectId ∨ link.orgId ≠ cp.orgId then
      .refused .objectMismatch
    else if link.epoch ≠ expectedEpoch ∨ link.previousManifestHash ≠ expectedPrevHash then
      .refused .stalePredecessor
    else
      walkCheckpointChain cp (expectedEpoch + 1) link.manifestHash rest

/-- Check-for-check model of `check_access_manifest_local_checkpoint`. -/
def verifyLocalCheckpoint
    (cp : Checkpoint)
    (predecessors : List ManifestLink)
    (current : ManifestLink) : Outcome :=
  if current.objectId ≠ cp.objectId ∨ current.orgId ≠ cp.orgId then
    .refused .objectMismatch
  else if current.epoch < cp.epoch then
    .refused .rollback
  else if current.epoch = cp.epoch then
    if current.manifestHash ≠ cp.manifestHash then
      .refused .equivocation
    else
      .accepted
  else
    walkCheckpointChain cp (cp.epoch + 1) cp.manifestHash (predecessors ++ [current])

/-- Inductive verified-predecessor descendancy relation (`DescendsFrom a b` means
checkpoint `b` is reached from `a` by zero or more verified single-epoch steps
for the same object and organization). -/
inductive DescendsFrom : Checkpoint → Checkpoint → Prop where
  | refl (cp : Checkpoint) : DescendsFrom cp cp
  | step {base mid : Checkpoint} (link : ManifestLink) :
      DescendsFrom base mid →
      link.objectId = mid.objectId →
      link.orgId = mid.orgId →
      link.epoch = mid.epoch + 1 →
      link.previousManifestHash = mid.manifestHash →
      DescendsFrom base link.asCheckpoint

theorem descends_object_eq {a b : Checkpoint} (h : DescendsFrom a b) :
    a.objectId = b.objectId ∧ a.orgId = b.orgId := by
  induction h with
  | refl => exact ⟨rfl, rfl⟩
  | step _ _ hObj hOrg _ _ ih =>
    exact ⟨ih.1.trans hObj.symm, ih.2.trans hOrg.symm⟩

theorem descends_epoch_le {a b : Checkpoint} (h : DescendsFrom a b) :
    a.epoch ≤ b.epoch := by
  induction h with
  | refl => exact Nat.le_refl _
  | step _ _ _ _ hEpoch _ ih =>
    show _ ≤ _
    dsimp [ManifestLink.asCheckpoint]
    omega

/-- Gate F4: `DescendsFrom` is reflexive. -/
theorem descends_refl (cp : Checkpoint) : DescendsFrom cp cp :=
  DescendsFrom.refl cp

/-- Gate F4: `DescendsFrom` is transitive. -/
theorem descends_trans {a b c : Checkpoint}
    (hab : DescendsFrom a b) (hbc : DescendsFrom b c) :
    DescendsFrom a c := by
  induction hbc with
  | refl => exact hab
  | step link _ hObj hOrg hEpoch hPrev ih =>
    exact DescendsFrom.step link ih hObj hOrg hEpoch hPrev

/-- Gate F4: `DescendsFrom` is antisymmetric (making it a partial order). -/
theorem descends_antisymm {a b : Checkpoint}
    (hab : DescendsFrom a b) (hba : DescendsFrom b a) :
    a = b := by
  cases hab with
  | refl => rfl
  | step link hMid _ _ hEpoch _ =>
    have h1 := descends_epoch_le hMid
    have h2 := descends_epoch_le hba
    dsimp [ManifestLink.asCheckpoint] at h2
    omega

/-- Gate F4 (`docs/security-guarantees.md`): any rollback below a device's
local checkpoint is always refused with `.rollback`. -/
theorem rollback_always_refused
    (cp : Checkpoint)
    (predecessors : List ManifestLink)
    (current : ManifestLink)
    (hObj : current.objectId = cp.objectId)
    (hOrg : current.orgId = cp.orgId)
    (hOlder : current.epoch < cp.epoch) :
    verifyLocalCheckpoint cp predecessors current = .refused .rollback := by
  unfold verifyLocalCheckpoint
  have hMatch : ¬(current.objectId ≠ cp.objectId ∨ current.orgId ≠ cp.orgId) := by
    intro h
    rcases h with h | h
    · exact h hObj
    · exact h hOrg
  simp [hMatch, hOlder]

/-- Gate F4 (`docs/security-guarantees.md`): a different manifest hash at the
local checkpoint's epoch is always refused with `.equivocation`. -/
theorem same_epoch_equivocation_refused
    (cp : Checkpoint)
    (predecessors : List ManifestLink)
    (current : ManifestLink)
    (hObj : current.objectId = cp.objectId)
    (hOrg : current.orgId = cp.orgId)
    (hEq : current.epoch = cp.epoch)
    (hDiff : current.manifestHash ≠ cp.manifestHash) :
    verifyLocalCheckpoint cp predecessors current = .refused .equivocation := by
  unfold verifyLocalCheckpoint
  have hMatch : ¬(current.objectId ≠ cp.objectId ∨ current.orgId ≠ cp.orgId) := by
    intro h
    rcases h with h | h
    · exact h hObj
    · exact h hOrg
  simp [hMatch, hEq, hDiff]

/-- Every link accepted by `walkCheckpointChain` sits at `expectedEpoch + i`. -/
theorem walkCheckpointChain_epoch_at
    (cp : Checkpoint)
    (expectedEpoch expectedPrevHash : Nat)
    (links : List ManifestLink)
    (hOk : walkCheckpointChain cp expectedEpoch expectedPrevHash links = .accepted) :
    ∀ (i : Nat) (hLt : i < links.length),
      links[i].epoch = expectedEpoch + i := by
  induction links generalizing expectedEpoch expectedPrevHash with
  | nil =>
    intro i hLt
    cases hLt
  | cons head tail ih =>
    unfold walkCheckpointChain at hOk
    split at hOk
    · cases hOk
    · split at hOk
      · cases hOk
      · rename_i _ hValid
        have hHeadEpoch : head.epoch = expectedEpoch := by
          if h : head.epoch = expectedEpoch then
            exact h
          else
            exact False.elim (hValid (Or.inl h))
        intro i hLt
        cases i with
        | zero =>
          simpa using hHeadEpoch
        | succ k =>
          have hSub := ih (expectedEpoch + 1) head.manifestHash hOk k (Nat.lt_of_succ_lt_succ hLt)
          simpa [Nat.add_assoc, Nat.add_comm, Nat.add_left_comm] using hSub

/-- Inductive soundness: walking an accepted chain from `mid` preserves `DescendsFrom`
to the chain's final link. -/
theorem walkCheckpointChain_descends
    (base mid : Checkpoint)
    (pre : List ManifestLink)
    (last : ManifestLink)
    (hBaseMid : DescendsFrom base mid)
    (hOk : walkCheckpointChain base (mid.epoch + 1) mid.manifestHash (pre ++ [last]) = .accepted) :
    DescendsFrom base last.asCheckpoint := by
  induction pre generalizing mid with
  | nil =>
    simp only [List.nil_append, walkCheckpointChain] at hOk
    split at hOk
    · cases hOk
    · split at hOk
      · cases hOk
      · rename_i hId hLink
        have hEqIds := descends_object_eq hBaseMid
        have hObj : last.objectId = mid.objectId := by
          if h : last.objectId = base.objectId then
            exact h.trans hEqIds.1
          else
            exact False.elim (hId (Or.inl h))
        have hOrg : last.orgId = mid.orgId := by
          if h : last.orgId = base.orgId then
            exact h.trans hEqIds.2
          else
            exact False.elim (hId (Or.inr h))
        have hEpoch : last.epoch = mid.epoch + 1 := by
          if h : last.epoch = mid.epoch + 1 then
            exact h
          else
            exact False.elim (hLink (Or.inl h))
        have hPrev : last.previousManifestHash = mid.manifestHash := by
          if h : last.previousManifestHash = mid.manifestHash then
            exact h
          else
            exact False.elim (hLink (Or.inr h))
        exact DescendsFrom.step last hBaseMid hObj hOrg hEpoch hPrev
  | cons head tail ih =>
    simp only [List.cons_append, walkCheckpointChain] at hOk
    split at hOk
    · cases hOk
    · split at hOk
      · cases hOk
      · rename_i hId hLink
        have hEqIds := descends_object_eq hBaseMid
        have hObj : head.objectId = mid.objectId := by
          if h : head.objectId = base.objectId then
            exact h.trans hEqIds.1
          else
            exact False.elim (hId (Or.inl h))
        have hOrg : head.orgId = mid.orgId := by
          if h : head.orgId = base.orgId then
            exact h.trans hEqIds.2
          else
            exact False.elim (hId (Or.inr h))
        have hEpoch : head.epoch = mid.epoch + 1 := by
          if h : head.epoch = mid.epoch + 1 then
            exact h
          else
            exact False.elim (hLink (Or.inl h))
        have hPrev : head.previousManifestHash = mid.manifestHash := by
          if h : head.previousManifestHash = mid.manifestHash then
            exact h
          else
            exact False.elim (hLink (Or.inr h))
        have hStep : DescendsFrom base head.asCheckpoint :=
          DescendsFrom.step head hBaseMid hObj hOrg hEpoch hPrev
        have hOk' :
            walkCheckpointChain base (head.asCheckpoint.epoch + 1)
              head.asCheckpoint.manifestHash (tail ++ [last]) = .accepted := by
          dsimp [ManifestLink.asCheckpoint]
          rw [hEpoch]
          exact hOk
        exact ih head.asCheckpoint hStep hOk'

/-- Gate F4: every manifest accepted by `verifyLocalCheckpoint` descends from the
local checkpoint in the `DescendsFrom` partial order. -/
theorem verifyLocalCheckpoint_accepted_descends
    (cp : Checkpoint)
    (predecessors : List ManifestLink)
    (current : ManifestLink)
    (hOk : verifyLocalCheckpoint cp predecessors current = .accepted) :
    DescendsFrom cp current.asCheckpoint := by
  unfold verifyLocalCheckpoint at hOk
  split at hOk
  · cases hOk
  · rename_i hId
    split at hOk
    · cases hOk
    · split at hOk
      · rename_i hEq
        split at hOk
        · cases hOk
        · rename_i hHash
          have hObj : current.objectId = cp.objectId := by
            if h : current.objectId = cp.objectId then exact h
            else exact False.elim (hId (Or.inl h))
          have hOrg : current.orgId = cp.orgId := by
            if h : current.orgId = cp.orgId then exact h
            else exact False.elim (hId (Or.inr h))
          have hHashEq : current.manifestHash = cp.manifestHash := by
            if h : current.manifestHash = cp.manifestHash then exact h
            else exact False.elim (hHash h)
          have hSame : current.asCheckpoint = cp := by
            cases cp
            simp [ManifestLink.asCheckpoint, hObj, hOrg, hEq, hHashEq]
          rw [hSame]
          exact DescendsFrom.refl _
      · exact walkCheckpointChain_descends cp cp predecessors current (DescendsFrom.refl cp) hOk

/-- Gate F4 (`docs/security-guarantees.md`): no same-epoch fork passes the
verified checkpoint chain rule — two indices in an accepted chain have equal
epochs iff they are the same index. -/
theorem no_same_epoch_fork
    (cp : Checkpoint)
    (expectedEpoch expectedPrevHash : Nat)
    (links : List ManifestLink)
    (hOk : walkCheckpointChain cp expectedEpoch expectedPrevHash links = .accepted)
    (i j : Nat) (hi : i < links.length) (hj : j < links.length)
    (hSameEpoch : links[i].epoch = links[j].epoch) :
    i = j := by
  have hiEpoch := walkCheckpointChain_epoch_at cp expectedEpoch expectedPrevHash links hOk i hi
  have hjEpoch := walkCheckpointChain_epoch_at cp expectedEpoch expectedPrevHash links hOk j hj
  omega

/-- Models KEK lineage epoch-reuse checking from `kek/lineage.rs`:
`none` marks a keyless manifest; `some id` marks a manifest at KEK epoch `id`.
Returning to any previously seen epoch other than `latest` is refused with
`key_epoch_reuse`. -/
def checkLineageEpochsAux (seen : List Nat) (latest : Option Nat) :
    List (Option Nat) → Outcome
  | [] => .accepted
  | none :: rest => checkLineageEpochsAux seen latest rest
  | some id :: rest =>
    if seen.contains id then
      if latest = some id then checkLineageEpochsAux seen latest rest
      else .refused .keyEpochReuse
    else
      checkLineageEpochsAux (id :: seen) (some id) rest

def checkLineageEpochs (epochs : List (Option Nat)) : Outcome :=
  checkLineageEpochsAux [] none epochs

/-- Gate F4: returning to any previously seen epoch that is no longer `latest`
is always refused with `.keyEpochReuse`. -/
theorem lineage_non_latest_reuse_refused
    (seen : List Nat)
    (latest : Option Nat)
    (reused : Nat)
    (rest : List (Option Nat))
    (hSeen : seen.contains reused = true)
    (hNotLatest : latest ≠ some reused) :
    checkLineageEpochsAux seen latest (some reused :: rest) = .refused .keyEpochReuse := by
  rw [checkLineageEpochsAux, hSeen]
  simp [hNotLatest]

/-- info: 'Tearleads.Access.descends_trans' does not depend on any axioms -/
#guard_msgs in
#print axioms descends_trans

/-- info: 'Tearleads.Access.descends_antisymm' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms descends_antisymm

/-- info: 'Tearleads.Access.verifyLocalCheckpoint_accepted_descends' depends on axioms: [propext] -/
#guard_msgs in
#print axioms verifyLocalCheckpoint_accepted_descends

/-- info: 'Tearleads.Access.rollback_always_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms rollback_always_refused

/-- info: 'Tearleads.Access.same_epoch_equivocation_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms same_epoch_equivocation_refused

/-- info: 'Tearleads.Access.no_same_epoch_fork' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms no_same_epoch_fork

/-- info: 'Tearleads.Access.lineage_non_latest_reuse_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms lineage_non_latest_reuse_refused

end Tearleads.Access
