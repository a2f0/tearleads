/-!
# Monotonic backup security-anchor restore merges

Models the security-anchor restore merge rules implemented in
`packages/core/crates/tearleads-client/src/backup/`:
- `anchors.rs`: `merge_access_manifest_checkpoints`
- `anchors_pins.rs`: `merge_trusted_identity_pins` and `merge_organization_founders`
- `anchors_terminal.rs`: `merge_document_purge_checkpoints`

Proves rollback freedom, equivocation refusal, provenance non-demotion,
immutable key/purge/founder binding, commutativity, and idempotence over all
possible row pairs.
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

/-- Monotonic highest-epoch merge of two `access_manifest_checkpoints` rows
sharing the same scope key. Mirrors `merge_access_manifest_checkpoints`. -/
def mergeAccessCheckpoint
    (current restored : AccessCheckpointRow) : Except AnchorError AccessCheckpointRow :=
  if restored.epoch > current.epoch then
    .ok restored
  else if current.epoch > restored.epoch then
    .ok current
  else if current.manifestHash = restored.manifestHash then
    .ok current
  else
    .error .equivocation

/-- Restoring a backup can never roll back an access-manifest checkpoint epoch. -/
theorem mergeAccess_no_rollback
    (current restored merged : AccessCheckpointRow)
    (hOk : mergeAccessCheckpoint current restored = .ok merged) :
    merged.epoch ≥ current.epoch ∧ merged.epoch ≥ restored.epoch := by
  unfold mergeAccessCheckpoint at hOk
  if h1 : restored.epoch > current.epoch then
    simp only [h1, ↓reduceIte] at hOk
    cases hOk; omega
  else if h2 : current.epoch > restored.epoch then
    simp only [h1, h2, ↓reduceIte] at hOk
    cases hOk; omega
  else if h3 : current.manifestHash = restored.manifestHash then
    simp only [h1, h2, h3, ↓reduceIte] at hOk
    cases hOk; omega
  else
    simp only [h1, h2, h3, ↓reduceIte] at hOk
    cases hOk

/-- Same-epoch differing hashes are always refused as equivocation. -/
theorem mergeAccess_equivocation_refused
    (current restored : AccessCheckpointRow)
    (hEpoch : current.epoch = restored.epoch)
    (hDiff : current.manifestHash ≠ restored.manifestHash) :
    mergeAccessCheckpoint current restored = .error .equivocation := by
  unfold mergeAccessCheckpoint
  have h1 : ¬ (restored.epoch > current.epoch) := by omega
  have h2 : ¬ (current.epoch > restored.epoch) := by omega
  simp only [h1, h2, hDiff, ↓reduceIte]

/-- Access-manifest checkpoint merge is commutative. -/
theorem mergeAccess_comm (a b : AccessCheckpointRow) :
    mergeAccessCheckpoint a b = mergeAccessCheckpoint b a := by
  unfold mergeAccessCheckpoint
  if h1 : b.epoch > a.epoch then
    have h2 : ¬ (a.epoch > b.epoch) := by omega
    simp only [h1, h2, ↓reduceIte]
  else if h2 : a.epoch > b.epoch then
    simp only [h1, h2, ↓reduceIte]
  else
    have hEq : a.epoch = b.epoch := by omega
    if hHash : a.manifestHash = b.manifestHash then
      cases a; cases b
      simp only at hEq hHash
      subst hEq; subst hHash
      simp only [h1, ↓reduceIte]
    else
      have hHashSym : b.manifestHash ≠ a.manifestHash := Ne.symm hHash
      simp only [h1, h2, hHash, hHashSym, ↓reduceIte]

/-- Access-manifest checkpoint merge is idempotent. -/
theorem mergeAccess_idem (a : AccessCheckpointRow) :
    mergeAccessCheckpoint a a = .ok a := by
  unfold mergeAccessCheckpoint
  have hNotGt : ¬ (a.epoch > a.epoch) := Nat.lt_irrefl a.epoch
  simp only [hNotGt, ↓reduceIte]

/-- Trusted identity pin provenance (`observed < link < self`). -/
inductive Provenance where
  | observed
  | link
  | self
  deriving DecidableEq, Repr

def Provenance.rank : Provenance → Nat
  | .observed => 0
  | .link => 1
  | .self => 2

def Provenance.name : Provenance → String
  | .observed => "observed"
  | .link => "link"
  | .self => "self"

def maxProvenance (a b : Provenance) : Provenance :=
  if b.rank > a.rank then b else a

theorem maxProvenance_rank (a b : Provenance) :
    (maxProvenance a b).rank = max a.rank b.rank := by
  cases a <;> cases b <;> rfl

theorem maxProvenance_comm (a b : Provenance) :
    maxProvenance a b = maxProvenance b a := by
  cases a <;> cases b <;> rfl

theorem maxProvenance_idem (a : Provenance) :
    maxProvenance a a = a := by
  cases a <;> rfl

/-- One `trusted_user_identity_pins` row scoped to `(trust_domain, user_id)`. -/
structure IdentityPinRow where
  keyFingerprint : Nat
  provenance : Provenance
  deriving DecidableEq, Repr

/-- Monotonic merge of two `trusted_user_identity_pins` rows sharing one user
and trust domain. Mirrors `merge_trusted_identity_pins`. -/
def mergeIdentityPin
    (current restored : IdentityPinRow) : Except AnchorError IdentityPinRow :=
  if current.keyFingerprint = restored.keyFingerprint then
    .ok {
      keyFingerprint := current.keyFingerprint
      provenance := maxProvenance current.provenance restored.provenance
    }
  else
    .error .pinConflict

/-- Merging identity pins never demotes provenance. -/
theorem mergeIdentityPin_no_provenance_demotion
    (current restored merged : IdentityPinRow)
    (hOk : mergeIdentityPin current restored = .ok merged) :
    merged.provenance.rank ≥ current.provenance.rank ∧
      merged.provenance.rank ≥ restored.provenance.rank := by
  unfold mergeIdentityPin at hOk
  if hEq : current.keyFingerprint = restored.keyFingerprint then
    simp only [hEq, ↓reduceIte] at hOk
    cases hOk
    simp only [maxProvenance_rank]
    omega
  else
    simp only [hEq, ↓reduceIte] at hOk
    cases hOk

/-- Merging identity pins preserves immutable key fingerprints. -/
theorem mergeIdentityPin_key_immutability
    (current restored merged : IdentityPinRow)
    (hOk : mergeIdentityPin current restored = .ok merged) :
    merged.keyFingerprint = current.keyFingerprint ∧
      current.keyFingerprint = restored.keyFingerprint := by
  unfold mergeIdentityPin at hOk
  if hEq : current.keyFingerprint = restored.keyFingerprint then
    simp only [hEq, ↓reduceIte] at hOk
    cases hOk
    exact ⟨hEq.symm, hEq⟩
  else
    simp only [hEq, ↓reduceIte] at hOk
    cases hOk

/-- Differing pinned key fingerprints are always refused. -/
theorem mergeIdentityPin_conflict_refused
    (current restored : IdentityPinRow)
    (hDiff : current.keyFingerprint ≠ restored.keyFingerprint) :
    mergeIdentityPin current restored = .error .pinConflict := by
  unfold mergeIdentityPin
  simp only [hDiff, ↓reduceIte]

/-- Identity pin merge is commutative. -/
theorem mergeIdentityPin_comm (a b : IdentityPinRow) :
    mergeIdentityPin a b = mergeIdentityPin b a := by
  unfold mergeIdentityPin
  if hEq : a.keyFingerprint = b.keyFingerprint then
    have hSym : b.keyFingerprint = a.keyFingerprint := Eq.symm hEq
    rw [ite_eq_left hEq, ite_eq_left hSym, hEq, maxProvenance_comm]
  else
    have hNe : b.keyFingerprint ≠ a.keyFingerprint := Ne.symm hEq
    rw [ite_eq_right hEq, ite_eq_right hNe]

/-- Identity pin merge is idempotent. -/
theorem mergeIdentityPin_idem (a : IdentityPinRow) :
    mergeIdentityPin a a = .ok a := by
  unfold mergeIdentityPin
  cases a with
  | mk fp prov =>
    simp only [↓reduceIte, maxProvenance_idem]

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

/-- info: 'Tearleads.Backup.mergeAccess_no_rollback' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms mergeAccess_no_rollback

/-- info: 'Tearleads.Backup.mergeAccess_equivocation_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms mergeAccess_equivocation_refused

/-- info: 'Tearleads.Backup.mergeAccess_comm' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms mergeAccess_comm

/-- info: 'Tearleads.Backup.mergeAccess_idem' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mergeAccess_idem

/-- info: 'Tearleads.Backup.mergeIdentityPin_no_provenance_demotion' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms mergeIdentityPin_no_provenance_demotion

/-- info: 'Tearleads.Backup.mergeIdentityPin_key_immutability' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mergeIdentityPin_key_immutability

/-- info: 'Tearleads.Backup.mergeIdentityPin_conflict_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mergeIdentityPin_conflict_refused

/-- info: 'Tearleads.Backup.mergeIdentityPin_comm' does not depend on any axioms -/
#guard_msgs in
#print axioms mergeIdentityPin_comm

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
