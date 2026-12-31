import Tearleads.Sync.ContainerAdoption

/-!
# Verified root/system-slot reconciliation and Contacts slot selection algebra

Models the pure local-trust reconciliation and system-slot rules in
`packages/core/crates/tearleads-engine/src/sync/crawl/local_root_reconcile.rs`,
`packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs`, and
`packages/core/crates/tearleads-engine/src/seed/container_metadata.rs`:
- `verify_root_reconciliation_target` and `verify_system_reconciliation_target`
- `is_foldable_local_system_copy` (including `#3954` kept-root pre-auth copies)
- `select_contacts_existing_container` and `validate_online_epoch1_contacts_key`
  (`#3976` / `#3981` epoch-1 ML-KEM-1024 key gate)
-/

namespace Tearleads.Sync

/-- Validates root identity/topology (`parent = none`, `systemSlot = none`).
Mirrors `validate_root_bundle_state` in `local_root_reconcile.rs`. -/
def isValidRootState (b : ContainerBundle) (expectedRootId expectedOrgId : Nat) : Bool :=
  b.containerId == expectedRootId &&
  b.orgId == expectedOrgId &&
  b.parentId.isNone &&
  b.systemSlot.isNone

/-- Verifies a remote root reconciliation target. Mirrors
`verify_root_reconciliation_target`. -/
def verifyRootTarget
    (fuel : Nat)
    (path : List ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (expectedRootId expectedOrgId sessionUserId : Nat) : Bool :=
  match path with
  | [root] =>
    if !isValidRootState root expectedRootId expectedOrgId then
      false
    else
      match traceContainerBirthFuel fuel root [] lookup expectedRootId with
      | .ok birth => birth.signerUserId == some sessionUserId
      | .error _ => false
  | _ => false

/-- Verifies a remote system-container reconciliation target directly under
`expectedRootId`, requiring both the ancestor root and the system leaf to carry
an epoch-1 `container.create` signed by `sessionUserId`. Mirrors
`verify_system_reconciliation_target`. -/
def verifySystemTarget
    (fuel : Nat)
    (path : List ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (expectedContainerId expectedRootId expectedOrgId expectedSlot sessionUserId : Nat) : Bool :=
  match path with
  | [root, leaf] =>
    let leafOk :=
      leaf.containerId == expectedContainerId &&
      leaf.orgId == expectedOrgId &&
      leaf.parentId == some expectedRootId &&
      leaf.systemSlot == some expectedSlot
    if !isValidRootState root expectedRootId expectedOrgId || !leafOk then
      false
    else
      match traceContainerBirthFuel fuel root [] lookup expectedRootId,
            traceContainerBirthFuel fuel leaf [] lookup expectedContainerId with
      | .ok rootBirth, .ok leafBirth =>
        rootBirth.signerUserId == some sessionUserId &&
        leafBirth.signerUserId == some sessionUserId
      | _, _ => false
  | _ => false

/-- Root target verification rejects any path whose length is not 1. -/
theorem verifyRootTarget_wrong_path_len
    (fuel expectedRootId expectedOrgId sessionUserId : Nat)
    (path : List ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (hLen : path.length ≠ 1) :
    verifyRootTarget fuel path lookup expectedRootId expectedOrgId sessionUserId = false := by
  cases path with
  | nil => rfl
  | cons a rest =>
    cases rest with
    | nil => exact absurd rfl hLen
    | cons b tail => rfl

/-- Root target verification rejects any bundle that has a parent or system slot. -/
theorem verifyRootTarget_non_root_refused
    (fuel expectedRootId expectedOrgId sessionUserId : Nat)
    (root : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (hNotRoot : root.parentId.isSome = true ∨ root.systemSlot.isSome = true) :
    verifyRootTarget fuel [root] lookup expectedRootId expectedOrgId sessionUserId = false := by
  unfold verifyRootTarget isValidRootState
  rcases hNotRoot with hP | hS
  · cases h : root.parentId <;> simp [h] at hP ⊢
  · cases h : root.systemSlot <;> simp [h] at hS ⊢

/-- Root target verification refuses any root created by a foreign user. -/
theorem verifyRootTarget_foreign_creator_refused
    (fuel expectedRootId expectedOrgId sessionUserId : Nat)
    (root birth : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (hTrace : traceContainerBirthFuel fuel root [] lookup expectedRootId = .ok birth)
    (hForeign : birth.signerUserId ≠ some sessionUserId) :
    verifyRootTarget fuel [root] lookup expectedRootId expectedOrgId sessionUserId = false := by
  unfold verifyRootTarget
  by_cases hValid : isValidRootState root expectedRootId expectedOrgId = true
  · have hEq : (birth.signerUserId == some sessionUserId) = false := beq_false_of_ne hForeign
    simp [hValid, hTrace, hEq]
  · simp [hValid]

/-- System target verification refuses a foreign ancestor root creator. -/
theorem verifySystemTarget_foreign_root_refused
    (fuel expectedCid expectedRootId expectedOrgId expectedSlot sessionUserId : Nat)
    (root leaf rootBirth : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (hRootTrace : traceContainerBirthFuel fuel root [] lookup expectedRootId = .ok rootBirth)
    (hForeign : rootBirth.signerUserId ≠ some sessionUserId) :
    verifySystemTarget fuel [root, leaf] lookup
      expectedCid expectedRootId expectedOrgId expectedSlot sessionUserId = false := by
  unfold verifySystemTarget
  dsimp only
  split
  · rfl
  · rw [hRootTrace]
    cases traceContainerBirthFuel fuel leaf [] lookup expectedCid with
    | error _ => rfl
    | ok leafBirth =>
      have hEq : (rootBirth.signerUserId == some sessionUserId) = false := beq_false_of_ne hForeign
      simp [hEq]

/-- System target verification refuses a foreign system-leaf creator even when
the session user created the ancestor root. -/
theorem verifySystemTarget_foreign_leaf_refused
    (fuel expectedCid expectedRootId expectedOrgId expectedSlot sessionUserId : Nat)
    (root leaf leafBirth : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (hLeafTrace : traceContainerBirthFuel fuel leaf [] lookup expectedCid = .ok leafBirth)
    (hForeign : leafBirth.signerUserId ≠ some sessionUserId) :
    verifySystemTarget fuel [root, leaf] lookup
      expectedCid expectedRootId expectedOrgId expectedSlot sessionUserId = false := by
  unfold verifySystemTarget
  dsimp only
  split
  · rfl
  · rw [hLeafTrace]
    cases traceContainerBirthFuel fuel root [] lookup expectedRootId with
    | error _ => rfl
    | ok rootBirth =>
      have hEq : (leafBirth.signerUserId == some sessionUserId) = false := beq_false_of_ne hForeign
      simp [hEq]

/-- System target verification refuses any leaf whose slot mismatches `expectedSlot`. -/
theorem verifySystemTarget_wrong_slot_refused
    (fuel expectedCid expectedRootId expectedOrgId expectedSlot sessionUserId : Nat)
    (root leaf : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (hSlot : leaf.systemSlot ≠ some expectedSlot) :
    verifySystemTarget fuel [root, leaf] lookup
      expectedCid expectedRootId expectedOrgId expectedSlot sessionUserId = false := by
  unfold verifySystemTarget
  have hNe : (leaf.systemSlot == some expectedSlot) = false := beq_false_of_ne hSlot
  simp [hNe]

/-- An honest 2-level path whose root and system leaf trace to epoch-1 creates
signed by `sessionUserId` is always accepted. -/
theorem verifySystemTarget_honest_accepts
    (fuel expectedCid expectedRootId expectedOrgId expectedSlot sessionUserId : Nat)
    (root leaf rootBirth leafBirth : ContainerBundle)
    (lookup : Nat → Option ContainerBundle)
    (hRootValid : isValidRootState root expectedRootId expectedOrgId = true)
    (hLeafCid : leaf.containerId = expectedCid)
    (hLeafOrg : leaf.orgId = expectedOrgId)
    (hLeafParent : leaf.parentId = some expectedRootId)
    (hLeafSlot : leaf.systemSlot = some expectedSlot)
    (hRootTrace : traceContainerBirthFuel fuel root [] lookup expectedRootId = .ok rootBirth)
    (hLeafTrace : traceContainerBirthFuel fuel leaf [] lookup expectedCid = .ok leafBirth)
    (hRootSigner : rootBirth.signerUserId = some sessionUserId)
    (hLeafSigner : leafBirth.signerUserId = some sessionUserId) :
    verifySystemTarget fuel [root, leaf] lookup
      expectedCid expectedRootId expectedOrgId expectedSlot sessionUserId = true := by
  unfold verifySystemTarget
  simp [hRootValid, hLeafCid, hLeafOrg, hLeafParent, hLeafSlot,
    hRootTrace, hLeafTrace, hRootSigner, hLeafSigner]

/-! ### Local system-container candidate selection (`#3954` kept-root fold) -/

/-- Projection of one local `containers` row for system-slot fold selection. -/
structure LocalContainerRow where
  id : Nat
  parentId : Option Nat
  orgId : Option Nat
  systemSlot : Option Nat
  hasServerCreatedAt : Bool
  hasMetadataDoc : Bool
  deriving DecidableEq, Repr

/-- Mirrors `is_foldable_local_system_copy` in `adopt_decisions.rs`. -/
def isFoldableLocalSystemCopy
    (localRow : LocalContainerRow)
    (remoteSysId remoteRootId remoteOrgId expectedSlot : Nat) : Bool :=
  localRow.id != remoteSysId &&
  !localRow.hasServerCreatedAt &&
  !localRow.hasMetadataDoc &&
  localRow.systemSlot == some expectedSlot &&
  (localRow.orgId.isNone ||
    (localRow.orgId == some remoteOrgId && localRow.parentId == some remoteRootId))

/-- A pre-auth local copy (`orgId = none`) sitting directly under a kept account
root (`parentId = some remoteRootId`) is foldable (`#3954`). -/
theorem foldable_preauth_under_kept_root
    (localRow : LocalContainerRow)
    (remoteSysId remoteRootId remoteOrgId expectedSlot : Nat)
    (hDiffId : localRow.id ≠ remoteSysId)
    (hUnsynced1 : localRow.hasServerCreatedAt = false)
    (hUnsynced2 : localRow.hasMetadataDoc = false)
    (hSlot : localRow.systemSlot = some expectedSlot)
    (hPreAuth : localRow.orgId = none)
    (_hKeptRoot : localRow.parentId = some remoteRootId) :
    isFoldableLocalSystemCopy localRow remoteSysId remoteRootId remoteOrgId expectedSlot = true := by
  unfold isFoldableLocalSystemCopy
  have hNe : (localRow.id != remoteSysId) = true := bne_iff_ne.mpr hDiffId
  simp [hNe, hUnsynced1, hUnsynced2, hSlot, hPreAuth]

/-- Any pre-auth local copy (`orgId = none`) on the matching slot is foldable
regardless of its parent (missing root, pre-auth root, or kept account root). -/
theorem foldable_preauth_any_parent
    (localRow : LocalContainerRow)
    (remoteSysId remoteRootId remoteOrgId expectedSlot : Nat)
    (hDiffId : localRow.id ≠ remoteSysId)
    (hUnsynced1 : localRow.hasServerCreatedAt = false)
    (hUnsynced2 : localRow.hasMetadataDoc = false)
    (hSlot : localRow.systemSlot = some expectedSlot)
    (hPreAuth : localRow.orgId = none) :
    isFoldableLocalSystemCopy localRow remoteSysId remoteRootId remoteOrgId expectedSlot = true := by
  unfold isFoldableLocalSystemCopy
  have hNe : (localRow.id != remoteSysId) = true := bne_iff_ne.mpr hDiffId
  simp [hNe, hUnsynced1, hUnsynced2, hSlot, hPreAuth]

/-- A post-fold same-org local copy directly under the account root is foldable. -/
theorem foldable_same_org_under_root
    (localRow : LocalContainerRow)
    (remoteSysId remoteRootId remoteOrgId expectedSlot : Nat)
    (hDiffId : localRow.id ≠ remoteSysId)
    (hUnsynced1 : localRow.hasServerCreatedAt = false)
    (hUnsynced2 : localRow.hasMetadataDoc = false)
    (hSlot : localRow.systemSlot = some expectedSlot)
    (hOrg : localRow.orgId = some remoteOrgId)
    (hParent : localRow.parentId = some remoteRootId) :
    isFoldableLocalSystemCopy localRow remoteSysId remoteRootId remoteOrgId expectedSlot = true := by
  unfold isFoldableLocalSystemCopy
  have hNe : (localRow.id != remoteSysId) = true := bne_iff_ne.mpr hDiffId
  simp [hNe, hUnsynced1, hUnsynced2, hSlot, hOrg, hParent]

/-- A remote twin never folds into itself. -/
theorem foldable_never_self
    (localRow : LocalContainerRow)
    (remoteRootId remoteOrgId expectedSlot : Nat) :
    isFoldableLocalSystemCopy localRow localRow.id remoteRootId remoteOrgId expectedSlot = false := by
  simp [isFoldableLocalSystemCopy]

/-- Already-synced containers are never folded. -/
theorem foldable_never_synced
    (localRow : LocalContainerRow)
    (remoteSysId remoteRootId remoteOrgId expectedSlot : Nat)
    (hSynced : localRow.hasServerCreatedAt = true ∨ localRow.hasMetadataDoc = true) :
    isFoldableLocalSystemCopy localRow remoteSysId remoteRootId remoteOrgId expectedSlot = false := by
  unfold isFoldableLocalSystemCopy
  rcases hSynced with h1 | h2
  · simp [h1]
  · simp [h2]

/-- A container attributed to a different organization is never folded. -/
theorem foldable_never_other_org
    (localRow : LocalContainerRow)
    (remoteSysId remoteRootId remoteOrgId expectedSlot otherOrg : Nat)
    (hOrg : localRow.orgId = some otherOrg)
    (hDiff : otherOrg ≠ remoteOrgId) :
    isFoldableLocalSystemCopy localRow remoteSysId remoteRootId remoteOrgId expectedSlot = false := by
  unfold isFoldableLocalSystemCopy
  have hNe : (some otherOrg == some remoteOrgId) = false :=
    beq_false_of_ne (fun h => hDiff (Option.some.inj h))
  simp [hOrg, hNe]

/-- A same-org copy nested under a non-root subfolder is never folded. -/
theorem foldable_never_subfolder
    (localRow : LocalContainerRow)
    (remoteSysId remoteRootId remoteOrgId expectedSlot : Nat)
    (hOrg : localRow.orgId = some remoteOrgId)
    (hSub : localRow.parentId ≠ some remoteRootId) :
    isFoldableLocalSystemCopy localRow remoteSysId remoteRootId remoteOrgId expectedSlot = false := by
  unfold isFoldableLocalSystemCopy
  have hNe : (localRow.parentId == some remoteRootId) = false := beq_false_of_ne hSub
  simp [hOrg, hNe]

/-- A local container on another or absent system slot is never folded. -/
theorem foldable_never_wrong_slot
    (localRow : LocalContainerRow)
    (remoteSysId remoteRootId remoteOrgId expectedSlot : Nat)
    (hSlot : localRow.systemSlot ≠ some expectedSlot) :
    isFoldableLocalSystemCopy localRow remoteSysId remoteRootId remoteOrgId expectedSlot = false := by
  unfold isFoldableLocalSystemCopy
  have hNe : (localRow.systemSlot == some expectedSlot) = false := beq_false_of_ne hSlot
  simp [hNe]

/-! ### Contacts system-slot seed key gate & existing-container selection -/

/-- Exact ML-KEM-1024 secret key length required by online Contacts seeding (`#3976`). -/
def mlKem1024SecretKeyBytes : Nat := 3168

/-- Mirrors `validate_online_epoch1_contacts_key` in `seed/container_metadata.rs`. -/
def validateOnlineContactsKeyLen (keyLen : Nat) : Bool :=
  keyLen == mlKem1024SecretKeyBytes

/-- Mirrors `select_contacts_existing_container` in `adopt_decisions.rs`:
checks current v2 first and falls back to pre-enrollment v1 (`allUserSystemContainerSlots` parity). -/
def selectContactsExisting
    (children : List LocalContainerRow) (v1Slot : Nat) (v2Slot : Option Nat) : Option Nat :=
  match v2Slot.bind (fun s2 => children.find? (fun c => c.systemSlot == some s2)) with
  | some c => some c.id
  | none => (children.find? (fun c => c.systemSlot == some v1Slot)).map (·.id)

/-- Online Contacts seeding accepts only an exact 3168-byte ML-KEM-1024 epoch-1 key. -/
theorem validateOnlineContactsKeyLen_iff (n : Nat) :
    validateOnlineContactsKeyLen n = true ↔ n = mlKem1024SecretKeyBytes := by
  simp [validateOnlineContactsKeyLen]

/-- Missing/empty epoch-1 key is always refused (never silently falls back to v1). -/
theorem validateOnlineContactsKeyLen_zero_refused :
    validateOnlineContactsKeyLen 0 = false := rfl

/-- When a current v2 Contacts folder already exists under the root, it is
selected first even if a pre-enrollment v1 copy also exists. -/
theorem selectContactsExisting_prefers_v2
    (children : List LocalContainerRow) (c2 : LocalContainerRow)
    (v1Slot v2Slot : Nat)
    (hV2 : children.find? (fun c => c.systemSlot == some v2Slot) = some c2) :
    selectContactsExisting children v1Slot (some v2Slot) = some c2.id := by
  simp [selectContactsExisting, hV2]

/-- When no v2 Contacts folder exists (or v2 is absent offline) and a
pre-enrollment v1 folder exists, v1 is selected. -/
theorem selectContactsExisting_falls_back_to_v1
    (children : List LocalContainerRow) (c1 : LocalContainerRow)
    (v1Slot : Nat) (v2Slot : Option Nat)
    (hNoV2 : v2Slot.bind (fun s2 => children.find? (fun c => c.systemSlot == some s2)) = none)
    (hV1 : children.find? (fun c => c.systemSlot == some v1Slot) = some c1) :
    selectContactsExisting children v1Slot v2Slot = some c1.id := by
  simp [selectContactsExisting, hNoV2, hV1]

/-- info: 'Tearleads.Sync.verifyRootTarget_wrong_path_len' depends on axioms: [propext] -/
#guard_msgs in
#print axioms verifyRootTarget_wrong_path_len

/-- info: 'Tearleads.Sync.verifyRootTarget_non_root_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms verifyRootTarget_non_root_refused

/-- info: 'Tearleads.Sync.verifyRootTarget_foreign_creator_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms verifyRootTarget_foreign_creator_refused

/-- info: 'Tearleads.Sync.verifySystemTarget_foreign_root_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms verifySystemTarget_foreign_root_refused

/-- info: 'Tearleads.Sync.verifySystemTarget_foreign_leaf_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms verifySystemTarget_foreign_leaf_refused

/-- info: 'Tearleads.Sync.verifySystemTarget_wrong_slot_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms verifySystemTarget_wrong_slot_refused

/-- info: 'Tearleads.Sync.verifySystemTarget_honest_accepts' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms verifySystemTarget_honest_accepts

/-- info: 'Tearleads.Sync.foldable_preauth_under_kept_root' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms foldable_preauth_under_kept_root

/-- info: 'Tearleads.Sync.foldable_preauth_any_parent' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms foldable_preauth_any_parent

/-- info: 'Tearleads.Sync.foldable_same_org_under_root' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms foldable_same_org_under_root

/-- info: 'Tearleads.Sync.foldable_never_self' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms foldable_never_self

/-- info: 'Tearleads.Sync.foldable_never_synced' depends on axioms: [propext] -/
#guard_msgs in
#print axioms foldable_never_synced

/-- info: 'Tearleads.Sync.foldable_never_other_org' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms foldable_never_other_org

/-- info: 'Tearleads.Sync.foldable_never_subfolder' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms foldable_never_subfolder

/-- info: 'Tearleads.Sync.foldable_never_wrong_slot' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms foldable_never_wrong_slot

/-- info: 'Tearleads.Sync.validateOnlineContactsKeyLen_iff' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms validateOnlineContactsKeyLen_iff

/-- info: 'Tearleads.Sync.validateOnlineContactsKeyLen_zero_refused' does not depend on any axioms -/
#guard_msgs in
#print axioms validateOnlineContactsKeyLen_zero_refused

/-- info: 'Tearleads.Sync.selectContactsExisting_prefers_v2' depends on axioms: [propext] -/
#guard_msgs in
#print axioms selectContactsExisting_prefers_v2

/-- info: 'Tearleads.Sync.selectContactsExisting_falls_back_to_v1' depends on axioms: [propext] -/
#guard_msgs in
#print axioms selectContactsExisting_falls_back_to_v1

end Tearleads.Sync
