/-!
# Monotonic backup security-anchor restore merges

Models the security-anchor restore merge rules implemented in
`packages/core/crates/tearleads-client/src/backup/`:
- `anchors.rs`: `merge_access_manifest_checkpoints`
- `anchors_pins.rs`: `merge_trusted_identity_pins` and `merge_organization_founders`
- `anchors_terminal.rs`: `merge_document_purge_checkpoints`

Proves that a restore changes no checkpoint of this device, equivocation refusal,
immutable key/purge/founder binding, and idempotence over all possible row pairs, and
that a file has no say in how a pin was established.
-/

namespace Tearleads.Backup

/-- Refusal outcomes produced by security-anchor restore merges. -/
inductive AnchorError where
  | equivocation
  | pinConflict
  | purgeConflict
  | founderConflict
  deriving DecidableEq, Repr

def AnchorError.name : AnchorError → String
  | .equivocation => "equivocation"
  | .pinConflict => "pin_conflict"
  | .purgeConflict => "purge_conflict"
  | .founderConflict => "founder_conflict"

/-- One `access_manifest_checkpoints` row scoped to `(object_kind, org, id)`. -/
structure AccessCheckpointRow where
  epoch : Nat
  manifestHash : Nat
  deriving DecidableEq, Repr

/-- What a restore makes of one checkpoint of a file. -/
structure MergedCheckpoint where
  /-- This device's own, which is the only one that can refuse a state. -/
  own : Option AccessCheckpointRow
  /-- What the file says beyond it, which is compared with the server later. -/
  fromFile : Option AccessCheckpointRow
  deriving DecidableEq, Repr

/-- Compares a row of the file with this device's own row for the same object, if it
has one. Mirrors `merge_access_manifest_checkpoints`. -/
def mergeAccessCheckpoint
    (current : Option AccessCheckpointRow) (restored : AccessCheckpointRow) :
    Except AnchorError MergedCheckpoint :=
  match current with
  | none => .ok { own := none, fromFile := some restored }
  | some own =>
    if restored.epoch > own.epoch then
      .ok { own := some own, fromFile := some restored }
    else if own.epoch > restored.epoch then
      .ok { own := some own, fromFile := none }
    else if own.manifestHash = restored.manifestHash then
      .ok { own := some own, fromFile := none }
    else
      .error .equivocation

/-- A restore neither moves nor makes a checkpoint of this device. -/
theorem mergeAccess_keeps_own
    (current : Option AccessCheckpointRow) (restored : AccessCheckpointRow)
    (merged : MergedCheckpoint)
    (hOk : mergeAccessCheckpoint current restored = .ok merged) :
    merged.own = current := by
  unfold mergeAccessCheckpoint at hOk
  cases current with
  | none => cases hOk; rfl
  | some own =>
    simp only at hOk
    split at hOk
    · cases hOk; rfl
    · split at hOk
      · cases hOk; rfl
      · split at hOk
        · cases hOk; rfl
        · cases hOk

/-- What is kept of a file is its row, and only one that is further than this device. -/
theorem mergeAccess_from_file_is_further
    (own restored kept : AccessCheckpointRow) (merged : MergedCheckpoint)
    (hOk : mergeAccessCheckpoint (some own) restored = .ok merged)
    (hKept : merged.fromFile = some kept) :
    kept = restored ∧ kept.epoch > own.epoch := by
  unfold mergeAccessCheckpoint at hOk
  simp only at hOk
  split at hOk
  · rename_i hFurther
    cases hOk
    cases hKept
    exact ⟨rfl, hFurther⟩
  · split at hOk
    · cases hOk; cases hKept
    · split at hOk
      · cases hOk; cases hKept
      · cases hOk

/-- Same-epoch differing hashes are always refused as equivocation. -/
theorem mergeAccess_equivocation_refused
    (own restored : AccessCheckpointRow)
    (hEpoch : own.epoch = restored.epoch)
    (hDiff : own.manifestHash ≠ restored.manifestHash) :
    mergeAccessCheckpoint (some own) restored = .error .equivocation := by
  unfold mergeAccessCheckpoint
  have h1 : ¬ (restored.epoch > own.epoch) := by omega
  have h2 : ¬ (own.epoch > restored.epoch) := by omega
  simp only [h1, h2, hDiff, ↓reduceIte]

/-- Restoring the same file again changes nothing. -/
theorem mergeAccess_twice
    (current : Option AccessCheckpointRow) (restored : AccessCheckpointRow)
    (merged : MergedCheckpoint)
    (hOk : mergeAccessCheckpoint current restored = .ok merged) :
    mergeAccessCheckpoint merged.own restored = .ok merged := by
  rw [mergeAccess_keeps_own current restored merged hOk]
  exact hOk

/-- How a device established a trusted identity pin. -/
inductive Provenance where
  | observed
  | link
  | self
  deriving DecidableEq, Repr

def Provenance.name : Provenance → String
  | .observed => "observed"
  | .link => "link"
  | .self => "self"

/-- One `trusted_user_identity_pins` row scoped to `(trust_domain, user_id)`. -/
structure IdentityPinRow where
  keyFingerprint : Nat
  provenance : Provenance
  deriving DecidableEq, Repr

/-- What a restore makes of a row of the file, given this device's own row for the
same user and trust domain, if it has one. Mirrors `merge_trusted_identity_pins`. -/
def mergeIdentityPin
    (current : Option IdentityPinRow) (restored : IdentityPinRow) :
    Except AnchorError IdentityPinRow :=
  match current with
  | none => .ok { keyFingerprint := restored.keyFingerprint, provenance := .observed }
  | some pin =>
    if pin.keyFingerprint = restored.keyFingerprint then .ok pin
    else .error .pinConflict

/-- The provenance that a file claims changes nothing. -/
theorem mergeIdentityPin_ignores_file_provenance
    (current : Option IdentityPinRow) (fp : Nat) (a b : Provenance) :
    mergeIdentityPin current { keyFingerprint := fp, provenance := a } =
      mergeIdentityPin current { keyFingerprint := fp, provenance := b } := by
  cases current <;> rfl

/-- A pin of this device stays as it is, and the file has the same key. -/
theorem mergeIdentityPin_keeps_device_pin
    (pin restored merged : IdentityPinRow)
    (hOk : mergeIdentityPin (some pin) restored = .ok merged) :
    merged = pin ∧ pin.keyFingerprint = restored.keyFingerprint := by
  unfold mergeIdentityPin at hOk
  if hEq : pin.keyFingerprint = restored.keyFingerprint then
    simp only [hEq, ↓reduceIte] at hOk
    cases hOk
    exact ⟨rfl, hEq⟩
  else
    simp only [hEq, ↓reduceIte] at hOk
    cases hOk

/-- A pin that only the file has is one that a server named. -/
theorem mergeIdentityPin_new_is_observed (restored : IdentityPinRow) :
    mergeIdentityPin none restored =
      .ok { keyFingerprint := restored.keyFingerprint, provenance := .observed } := rfl

/-- Differing pinned key fingerprints are always refused. -/
theorem mergeIdentityPin_conflict_refused
    (pin restored : IdentityPinRow)
    (hDiff : pin.keyFingerprint ≠ restored.keyFingerprint) :
    mergeIdentityPin (some pin) restored = .error .pinConflict := by
  unfold mergeIdentityPin
  simp only [hDiff, ↓reduceIte]

/-- Identity pin merge is idempotent. -/
theorem mergeIdentityPin_idem (a : IdentityPinRow) :
    mergeIdentityPin (some a) a = .ok a := by
  unfold mergeIdentityPin
  simp only [↓reduceIte]

/-- One `document_purge_checkpoints` row scoped to `document_id`. -/
structure PurgeCheckpointRow where
  orgId : Nat
  documentManifestHash : Nat
  purgeEventHash : Nat
  deriving DecidableEq, Repr

/-- Terminal merge of two `document_purge_checkpoints` rows for one document.
Mirrors `merge_document_purge_checkpoints`. -/
def mergePurgeCheckpoint
    (current restored : PurgeCheckpointRow) : Except AnchorError PurgeCheckpointRow :=
  if current = restored then
    .ok current
  else
    .error .purgeConflict

/-- A purge checkpoint merge succeeds iff all immutable columns match. -/
theorem mergePurge_ok_iff_equal (a b : PurgeCheckpointRow) :
    mergePurgeCheckpoint a b = .ok a ↔ a = b := by
  unfold mergePurgeCheckpoint
  if h : a = b then
    simp only [h, ↓reduceIte]
  else
    simp only [h, ↓reduceIte, reduceCtorEq]

/-- Any disagreement on a terminal purge checkpoint is refused with `purgeConflict`. -/
theorem mergePurge_conflict_refused (a b : PurgeCheckpointRow) (hDiff : a ≠ b) :
    mergePurgeCheckpoint a b = .error .purgeConflict := by
  unfold mergePurgeCheckpoint
  simp only [hDiff, ↓reduceIte]

/-- One `organization_founders` row scoped to `organization_id`. -/
structure FounderRow where
  userId : Nat
  signingKeyFingerprint : Nat
  genesisStateHash : Nat
  deriving DecidableEq, Repr

/-- Immutable merge of two `organization_founders` rows for one organization.
Mirrors `merge_organization_founders`. -/
def mergeFounder (current restored : FounderRow) : Except AnchorError FounderRow :=
  if current = restored then
    .ok current
  else
    .error .founderConflict

/-- A founder merge succeeds iff all immutable genesis bindings match. -/
theorem mergeFounder_ok_iff_equal (a b : FounderRow) :
    mergeFounder a b = .ok a ↔ a = b := by
  unfold mergeFounder
  if h : a = b then
    simp only [h, ↓reduceIte]
  else
    simp only [h, ↓reduceIte, reduceCtorEq]

/-- info: 'Tearleads.Backup.mergeAccess_keeps_own' does not depend on any axioms -/
#guard_msgs in
#print axioms mergeAccess_keeps_own

/-- info: 'Tearleads.Backup.mergeAccess_from_file_is_further' does not depend on any axioms -/
#guard_msgs in
#print axioms mergeAccess_from_file_is_further

/-- info: 'Tearleads.Backup.mergeAccess_equivocation_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms mergeAccess_equivocation_refused

/-- info: 'Tearleads.Backup.mergeAccess_twice' does not depend on any axioms -/
#guard_msgs in
#print axioms mergeAccess_twice

/-- info: 'Tearleads.Backup.mergeIdentityPin_ignores_file_provenance' does not depend on any axioms -/
#guard_msgs in
#print axioms mergeIdentityPin_ignores_file_provenance

/-- info: 'Tearleads.Backup.mergeIdentityPin_keeps_device_pin' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mergeIdentityPin_keeps_device_pin

/-- info: 'Tearleads.Backup.mergeIdentityPin_new_is_observed' does not depend on any axioms -/
#guard_msgs in
#print axioms mergeIdentityPin_new_is_observed

/-- info: 'Tearleads.Backup.mergeIdentityPin_conflict_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mergeIdentityPin_conflict_refused

/-- info: 'Tearleads.Backup.mergeIdentityPin_idem' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mergeIdentityPin_idem

/-- info: 'Tearleads.Backup.mergePurge_ok_iff_equal' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mergePurge_ok_iff_equal

/-- info: 'Tearleads.Backup.mergePurge_conflict_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mergePurge_conflict_refused

/-- info: 'Tearleads.Backup.mergeFounder_ok_iff_equal' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mergeFounder_ok_iff_equal

end Tearleads.Backup
