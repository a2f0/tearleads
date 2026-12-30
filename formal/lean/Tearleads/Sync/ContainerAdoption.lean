/-!
# Container birth-manifest lineage trace and create-adoption algebra

Models `trace_create_manifest_bundle` in
`packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile.rs` and
`verify_adoptable_container_identity` / `needs_owed_container_move` in
`packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs`.
-/

namespace Tearleads.Sync

/-- Closed refusal classification for container create-adoption verification. -/
inductive ContainerAdoptError where
  | revalidationRefused
  | foreignContainerCreate
  deriving DecidableEq, Repr

def ContainerAdoptError.code : ContainerAdoptError → String
  | .revalidationRefused => "revalidation_refused"
  | .foreignContainerCreate => "foreign_container_create"

/-- One container access-manifest bundle in a verified projection or history map. -/
structure ContainerBundle where
  manifestHash : Nat
  containerId : Nat
  orgId : Nat
  parentId : Option Nat
  systemSlot : Option Nat
  epoch : Nat
  previousManifestHash : Option Nat
  isCreateEvent : Bool
  signerUserId : Option Nat
  deriving DecidableEq, Repr

/-- Explicit-fuel predecessor walk matching `trace_create_manifest_bundle` in
`local_root_reconcile.rs`. Every corrupt, cyclic, truncated, or non-epoch-1
lineage fails closed with `revalidationRefused` (never `foreignContainerCreate`). -/
def traceContainerBirthFuel
    (fuel : Nat)
    (current : ContainerBundle)
    (visited : List Nat)
    (lookup : Nat → Option ContainerBundle)
    (expectedContainerId : Nat) : Except ContainerAdoptError ContainerBundle :=
  match fuel with
  | 0 => .error .revalidationRefused
  | fuel' + 1 =>
    if visited.contains current.manifestHash then
      .error .revalidationRefused
    else if current.containerId != expectedContainerId then
      .error .revalidationRefused
    else
      match current.previousManifestHash with
      | none =>
        if current.epoch != 1 || !current.isCreateEvent || current.signerUserId.isNone then
          .error .revalidationRefused
        else
          .ok current
      | some prevHash =>
        match lookup prevHash with
        | none => .error .revalidationRefused
        | some prev =>
          traceContainerBirthFuel fuel' prev (current.manifestHash :: visited)
            lookup expectedContainerId

def checkContainerScope
    (b : ContainerBundle) (expectedOrg : Nat) (expectedSlot : Option Nat) :
    Except ContainerAdoptError Nat :=
  if b.orgId != expectedOrg || b.systemSlot != expectedSlot then
    .error .foreignContainerCreate
  else
    match b.parentId with
    | none => .error .foreignContainerCreate
    | some pid => .ok pid

/-- Mirrors `verify_adoptable_container_identity` in `adopt_decisions.rs`.
Returns `(birthParentId, headParentId)` on adoption, or the exact refusal code. -/
def verifyContainerAdoptable
    (fuel : Nat)
    (head : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (expectedContainerId expectedOrg expectedParent expectedSigner : Nat)
    (expectedSlot : Option Nat) : Except ContainerAdoptError (Nat × Nat) :=
  if head.containerId != expectedContainerId then
    .error .revalidationRefused
  else
    match checkContainerScope head expectedOrg expectedSlot with
    | .error e => .error e
    | .ok headParent =>
      match traceContainerBirthFuel fuel head [] lookup expectedContainerId with
      | .error e => .error e
      | .ok birth =>
        match checkContainerScope birth expectedOrg expectedSlot with
        | .error e => .error e
        | .ok birthParent =>
          if expectedSlot.isSome && birthParent != expectedParent then
            .error .foreignContainerCreate
          else if birth.signerUserId != some expectedSigner then
            .error .foreignContainerCreate
          else
            .ok (birthParent, headParent)

/-- Mirrors `needs_owed_container_move` in `adopt_decisions.rs`. -/
def needsOwedContainerMove (birthParent headParent desiredParent : Nat) : Bool :=
  desiredParent != birthParent && desiredParent != headParent

/-- A cyclic predecessor link always fails with `revalidationRefused`. -/
theorem traceContainerBirth_cycle_refused
    (fuel : Nat) (current : ContainerBundle) (visited : List Nat)
    (lookup : Nat → Option ContainerBundle) (expectedCid : Nat)
    (hVis : current.manifestHash ∈ visited) :
    traceContainerBirthFuel fuel current visited lookup expectedCid =
      .error .revalidationRefused := by
  cases fuel with
  | zero => rfl
  | succ f =>
    unfold traceContainerBirthFuel
    have hIn : visited.contains current.manifestHash = true := List.contains_iff_mem.mpr hVis
    simp only [hIn, ↓reduceIte]

/-- A missing predecessor bundle always fails with `revalidationRefused`. -/
theorem traceContainerBirth_missing_pred_refused
    (fuel : Nat) (current : ContainerBundle) (visited : List Nat)
    (lookup : Nat → Option ContainerBundle) (expectedCid prevHash : Nat)
    (hPrev : current.previousManifestHash = some prevHash)
    (hMiss : lookup prevHash = none) :
    traceContainerBirthFuel fuel current visited lookup expectedCid =
      .error .revalidationRefused := by
  cases fuel with
  | zero => rfl
  | succ f =>
    unfold traceContainerBirthFuel
    by_cases hVis : visited.contains current.manifestHash = true
    · simp only [hVis, ↓reduceIte]
    · by_cases hCid : (current.containerId != expectedCid) = true
      · simp only [hVis, hCid, Bool.false_eq_true, ↓reduceIte]
      · simp only [hVis, hCid, Bool.false_eq_true, ↓reduceIte, hPrev, hMiss]

/-- A head organization mismatch is always refused as `foreignContainerCreate`. -/
theorem verifyContainerAdoptable_head_org_mismatch
    (fuel : Nat) (head : ContainerBundle) (lookup : Nat → Option ContainerBundle)
    (expectedCid expectedOrg expectedParent expectedSigner : Nat)
    (expectedSlot : Option Nat)
    (hCid : head.containerId = expectedCid)
    (hOrg : head.orgId ≠ expectedOrg) :
    verifyContainerAdoptable fuel head lookup expectedCid expectedOrg expectedParent
      expectedSigner expectedSlot = .error .foreignContainerCreate := by
  unfold verifyContainerAdoptable checkContainerScope
  have hNe : (head.orgId != expectedOrg) = true := bne_iff_ne.mpr hOrg
  simp [hCid, hNe]

/-- An organization root (`parentId = none`) is never adopted as a child folder. -/
theorem verifyContainerAdoptable_root_refused
    (fuel : Nat) (head : ContainerBundle) (lookup : Nat → Option ContainerBundle)
    (expectedCid expectedOrg expectedParent expectedSigner : Nat)
    (expectedSlot : Option Nat)
    (hCid : head.containerId = expectedCid)
    (hRoot : head.parentId = none) :
    verifyContainerAdoptable fuel head lookup expectedCid expectedOrg expectedParent
      expectedSigner expectedSlot = .error .foreignContainerCreate := by
  unfold verifyContainerAdoptable checkContainerScope
  by_cases hScope : (head.orgId != expectedOrg || head.systemSlot != expectedSlot) = true
  · simp [hCid, hScope]
  · simp [hCid, hScope, hRoot]

/-- When birth lineage traces cleanly, a foreign creator signer is always refused
with `foreignContainerCreate`. -/
theorem verifyContainerAdoptable_foreign_signer
    (fuel : Nat) (head birth : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (expectedCid expectedOrg expectedParent expectedSigner headParent : Nat)
    (expectedSlot : Option Nat)
    (hCid : head.containerId = expectedCid)
    (hHeadScope : checkContainerScope head expectedOrg expectedSlot = .ok headParent)
    (hTrace : traceContainerBirthFuel fuel head [] lookup expectedCid = .ok birth)
    (hForeign : birth.signerUserId ≠ some expectedSigner) :
    verifyContainerAdoptable fuel head lookup expectedCid expectedOrg expectedParent
      expectedSigner expectedSlot = .error .foreignContainerCreate := by
  unfold verifyContainerAdoptable
  simp only [hCid, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte, hHeadScope, hTrace]
  cases hBScope : checkContainerScope birth expectedOrg expectedSlot with
  | error e =>
    unfold checkContainerScope at hBScope
    split at hBScope
    · cases hBScope; rfl
    · split at hBScope <;> cases hBScope; rfl
  | ok birthParent =>
    by_cases hPin : (expectedSlot.isSome && birthParent != expectedParent) = true
    · simp only [hPin, ↓reduceIte]
    · have hNe : (birth.signerUserId != some expectedSigner) = true := bne_iff_ne.mpr hForeign
      simp only [hPin, Bool.false_eq_true, ↓reduceIte, hNe]

/-- Slotted container creates pin the birth parent to `expectedParent`. -/
theorem verifyContainerAdoptable_slot_parent_pinned
    (fuel : Nat) (head birth : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (expectedCid expectedOrg expectedParent expectedSigner headParent birthParent slot : Nat)
    (hCid : head.containerId = expectedCid)
    (hHeadScope : checkContainerScope head expectedOrg (some slot) = .ok headParent)
    (hTrace : traceContainerBirthFuel fuel head [] lookup expectedCid = .ok birth)
    (hBirthScope : checkContainerScope birth expectedOrg (some slot) = .ok birthParent)
    (hDiffParent : birthParent ≠ expectedParent) :
    verifyContainerAdoptable fuel head lookup expectedCid expectedOrg expectedParent
      expectedSigner (some slot) = .error .foreignContainerCreate := by
  unfold verifyContainerAdoptable
  have hNe : (birthParent != expectedParent) = true := bne_iff_ne.mpr hDiffParent
  simp [hCid, hHeadScope, hTrace, hBirthScope, hNe]

/-- A non-system folder whose traced birth matches org and signer adopts cleanly
even when a peer moved or rekeyed it to a different `headParent`. -/
theorem verifyContainerAdoptable_peer_move_tolerant
    (fuel : Nat) (head birth : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (expectedCid expectedOrg expectedParent expectedSigner headParent birthParent : Nat)
    (hCid : head.containerId = expectedCid)
    (hHeadScope : checkContainerScope head expectedOrg none = .ok headParent)
    (hTrace : traceContainerBirthFuel fuel head [] lookup expectedCid = .ok birth)
    (hBirthScope : checkContainerScope birth expectedOrg none = .ok birthParent)
    (hSigner : birth.signerUserId = some expectedSigner) :
    verifyContainerAdoptable fuel head lookup expectedCid expectedOrg expectedParent
      expectedSigner none = .ok (birthParent, headParent) := by
  unfold verifyContainerAdoptable
  simp [hCid, hHeadScope, hTrace, hBirthScope, hSigner]

/-- Returning a container's desired parent to its birth parent never overrides a peer move. -/
theorem needsOwedContainerMove_birth_never_overrides_peer (b h : Nat) :
    needsOwedContainerMove b h b = false := by
  simp [needsOwedContainerMove]

/-- Matching the verified remote head parent never emits a redundant move. -/
theorem needsOwedContainerMove_head_no_redundant_move (b h : Nat) :
    needsOwedContainerMove b h h = false := by
  simp [needsOwedContainerMove]

/-- Moving away locally to a third folder distinct from both birth and head emits an owed move. -/
theorem needsOwedContainerMove_third_folder (b h d : Nat) (hB : d ≠ b) (hH : d ≠ h) :
    needsOwedContainerMove b h d = true := by
  unfold needsOwedContainerMove
  simp [hB, hH]

/-- info: 'Tearleads.Sync.traceContainerBirth_cycle_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms traceContainerBirth_cycle_refused

/-- info: 'Tearleads.Sync.traceContainerBirth_missing_pred_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms traceContainerBirth_missing_pred_refused

/-- info: 'Tearleads.Sync.verifyContainerAdoptable_head_org_mismatch' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms verifyContainerAdoptable_head_org_mismatch

/-- info: 'Tearleads.Sync.verifyContainerAdoptable_root_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms verifyContainerAdoptable_root_refused

/-- info: 'Tearleads.Sync.verifyContainerAdoptable_foreign_signer' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms verifyContainerAdoptable_foreign_signer

/-- info: 'Tearleads.Sync.verifyContainerAdoptable_slot_parent_pinned' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms verifyContainerAdoptable_slot_parent_pinned

/-- info: 'Tearleads.Sync.verifyContainerAdoptable_peer_move_tolerant' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms verifyContainerAdoptable_peer_move_tolerant

/-- info: 'Tearleads.Sync.needsOwedContainerMove_birth_never_overrides_peer' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms needsOwedContainerMove_birth_never_overrides_peer

/-- info: 'Tearleads.Sync.needsOwedContainerMove_head_no_redundant_move' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms needsOwedContainerMove_head_no_redundant_move

/-- info: 'Tearleads.Sync.needsOwedContainerMove_third_folder' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms needsOwedContainerMove_third_folder

end Tearleads.Sync
