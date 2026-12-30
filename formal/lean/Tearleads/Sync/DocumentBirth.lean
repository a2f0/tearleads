/-!
# Document birth-manifest ownership classification

Models `classify_birth_manifest_match` in
`packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs`:
ownership classification of a conflicted server document's birth manifest
relative to this device's current and previously attempted create targets.
-/

namespace Tearleads.Sync

/-- Ownership classification of a conflicted server document's birth manifest. -/
inductive DocBirthMatch where
  | foreign
  | currentTarget (birthLinked : List Nat)
  | priorAttemptedTarget (birthLinked : List Nat)
  deriving DecidableEq, Repr

/-- One document access-manifest entry in a verified document projection. -/
structure DocManifestEntry where
  orgId : Nat
  epoch : Nat
  isCreateEvent : Bool
  signerUserId : Option Nat
  linkedContainerIds : Option (List Nat)
  deriving DecidableEq, Repr

/-- Matches `is_birth_manifest` in `adopt_decisions.rs`. -/
def isDocBirthManifest (entry : DocManifestEntry) : Bool :=
  entry.isCreateEvent || entry.epoch == 1

/-- Selects the birth manifest from `history` first, falling back to `head`. -/
def findDocBirthManifest
    (history : List DocManifestEntry) (head : DocManifestEntry) : Option DocManifestEntry :=
  match history.find? isDocBirthManifest with
  | some birth => some birth
  | none => if isDocBirthManifest head then some head else none

/-- Classifies whether a verified document projection's birth manifest belongs
to this device's pending create (current target or a recorded prior target).
Mirrors `classify_birth_manifest_match`. -/
def classifyDocBirth
    (head : DocManifestEntry)
    (history : List DocManifestEntry)
    (expectedOrg : Nat)
    (currentTarget : Nat)
    (priorTargets : List Nat)
    (authorUser : Nat) : DocBirthMatch :=
  if head.orgId != expectedOrg then
    .foreign
  else
    match findDocBirthManifest history head with
    | none => .foreign
    | some birth =>
      let signerMismatch := match birth.signerUserId with
        | some uid => uid != authorUser
        | none => false
      if birth.orgId != expectedOrg || signerMismatch then
        .foreign
      else
        match birth.linkedContainerIds with
        | none => .foreign
        | some linked =>
          if linked.any (· == currentTarget) then
            .currentTarget linked
          else if linked.any (fun cid => priorTargets.any (· == cid)) then
            .priorAttemptedTarget linked
          else
            .foreign

/-- A head organization mismatch is always refused as foreign. -/
theorem classifyDocBirth_head_org_mismatch
    (head : DocManifestEntry) (history : List DocManifestEntry)
    (expectedOrg currentTarget authorUser : Nat) (priorTargets : List Nat)
    (hOrg : head.orgId ≠ expectedOrg) :
    classifyDocBirth head history expectedOrg currentTarget priorTargets authorUser = .foreign := by
  unfold classifyDocBirth
  have hNe : (head.orgId != expectedOrg) = true := bne_iff_ne.mpr hOrg
  simp only [hNe, ↓reduceIte]

/-- A birth organization mismatch is always refused as foreign. -/
theorem classifyDocBirth_birth_org_mismatch
    (head birth : DocManifestEntry) (history : List DocManifestEntry)
    (expectedOrg currentTarget authorUser : Nat) (priorTargets : List Nat)
    (hFind : findDocBirthManifest history head = some birth)
    (hBirthOrg : birth.orgId ≠ expectedOrg) :
    classifyDocBirth head history expectedOrg currentTarget priorTargets authorUser = .foreign := by
  unfold classifyDocBirth
  by_cases hHead : (head.orgId != expectedOrg) = true
  · simp only [hHead, ↓reduceIte]
  · have hNe : (birth.orgId != expectedOrg) = true := bne_iff_ne.mpr hBirthOrg
    simp only [hHead, Bool.false_eq_true, ↓reduceIte, hFind, hNe, Bool.true_or]

/-- A birth manifest signed by another user is always refused as foreign. -/
theorem classifyDocBirth_foreign_signer
    (head birth : DocManifestEntry) (history : List DocManifestEntry)
    (expectedOrg currentTarget authorUser signer : Nat) (priorTargets : List Nat)
    (hFind : findDocBirthManifest history head = some birth)
    (hSigner : birth.signerUserId = some signer)
    (hDiff : signer ≠ authorUser) :
    classifyDocBirth head history expectedOrg currentTarget priorTargets authorUser = .foreign := by
  unfold classifyDocBirth
  by_cases hHead : (head.orgId != expectedOrg) = true
  · simp only [hHead, ↓reduceIte]
  · have hNe : (signer != authorUser) = true := bne_iff_ne.mpr hDiff
    simp only [hHead, Bool.false_eq_true, ↓reduceIte, hFind, hSigner, hNe, Bool.or_true]

/-- A birth manifest whose containers intersect neither the current target nor
any recorded prior target is refused as foreign. -/
theorem classifyDocBirth_unrequested_target
    (head birth : DocManifestEntry) (history : List DocManifestEntry)
    (expectedOrg currentTarget authorUser : Nat)
    (priorTargets linked : List Nat)
    (hFind : findDocBirthManifest history head = some birth)
    (hLinked : birth.linkedContainerIds = some linked)
    (hNoCurr : currentTarget ∉ linked)
    (hNoPrior : ∀ t ∈ priorTargets, t ∉ linked) :
    classifyDocBirth head history expectedOrg currentTarget priorTargets authorUser = .foreign := by
  unfold classifyDocBirth
  by_cases hHead : (head.orgId != expectedOrg) = true
  · simp only [hHead, ↓reduceIte]
  · simp only [hHead, Bool.false_eq_true, ↓reduceIte, hFind]
    by_cases hCond :
        (birth.orgId != expectedOrg ||
          match birth.signerUserId with
          | some uid => uid != authorUser
          | none => false) = true
    · simp only [hCond, ↓reduceIte]
    · simp only [hCond, Bool.false_eq_true, ↓reduceIte, hLinked]
      have hCurrFalse : linked.any (· == currentTarget) = false := by
        rw [List.any_eq_false]
        intro cid hMem
        simp only [beq_iff_eq]
        intro hEq
        exact hNoCurr (hEq ▸ hMem)
      have hPriorFalse : linked.any (fun cid => priorTargets.any (· == cid)) = false := by
        rw [List.any_eq_false]
        intro cid hMem hAny
        rw [List.any_eq_true] at hAny
        rcases hAny with ⟨t, hT, hEq⟩
        exact hNoPrior t hT (beq_iff_eq.mp hEq ▸ hMem)
      simp only [hCurrFalse, hPriorFalse, Bool.false_eq_true, ↓reduceIte]

private theorem list_find?_append_some {α : Type} (p : α → Bool)
    (xs ys : List α) (a : α) (h : xs.find? p = some a) :
    (xs ++ ys).find? p = some a := by
  induction xs with
  | nil => simp at h
  | cons x rest ih =>
    simp only [List.cons_append, List.find?_cons]
    cases hp : p x
    · simp only [List.find?_cons, hp] at h
      exact ih h
    · simp only [List.find?_cons, hp] at h
      exact h

/-- Once the birth manifest is present in `history`, arbitrary later peer moves,
links, unlinks, or rekeys (`postBirth` appended, head replaced in the same org)
leave birth classification completely unchanged. -/
theorem classifyDocBirth_peer_update_invariant
    (head head' birth : DocManifestEntry)
    (history postBirth : List DocManifestEntry)
    (expectedOrg currentTarget authorUser : Nat) (priorTargets : List Nat)
    (hHistBirth : history.find? isDocBirthManifest = some birth)
    (hHeadOrg : head.orgId = expectedOrg)
    (hHeadOrg' : head'.orgId = expectedOrg) :
    classifyDocBirth head' (history ++ postBirth) expectedOrg currentTarget priorTargets authorUser =
      classifyDocBirth head history expectedOrg currentTarget priorTargets authorUser := by
  unfold classifyDocBirth findDocBirthManifest
  have h1 : (head.orgId != expectedOrg) = false := by simp [hHeadOrg]
  have h2 : (head'.orgId != expectedOrg) = false := by simp [hHeadOrg']
  have hApp : (history ++ postBirth).find? isDocBirthManifest = some birth :=
    list_find?_append_some isDocBirthManifest history postBirth birth hHistBirth
  simp only [h1, h2, hHistBirth, hApp, Bool.false_eq_true, ↓reduceIte]

/-- Current target takes priority over prior attempted targets when both match. -/
theorem classifyDocBirth_current_beats_prior
    (head birth : DocManifestEntry) (history : List DocManifestEntry)
    (expectedOrg currentTarget authorUser : Nat)
    (priorTargets linked : List Nat)
    (hHeadOrg : head.orgId = expectedOrg)
    (hFind : findDocBirthManifest history head = some birth)
    (hBirthOrg : birth.orgId = expectedOrg)
    (hSigner : birth.signerUserId = some authorUser)
    (hLinked : birth.linkedContainerIds = some linked)
    (hCurr : currentTarget ∈ linked) :
    classifyDocBirth head history expectedOrg currentTarget priorTargets authorUser =
      .currentTarget linked := by
  unfold classifyDocBirth
  have hCurrTrue : linked.any (· == currentTarget) = true := by
    rw [List.any_eq_true]
    exact ⟨currentTarget, hCurr, by simp⟩
  simp [hHeadOrg, hFind, hBirthOrg, hSigner, hLinked, hCurrTrue]

/-- When an own-device move moved the unsynced document away from its birth
folder, recording the prior attempted target adopts cleanly. -/
theorem classifyDocBirth_prior_target_adopts
    (head birth : DocManifestEntry) (history : List DocManifestEntry)
    (expectedOrg currentTarget prior authorUser : Nat)
    (priorTargets linked : List Nat)
    (hHeadOrg : head.orgId = expectedOrg)
    (hFind : findDocBirthManifest history head = some birth)
    (hBirthOrg : birth.orgId = expectedOrg)
    (hSigner : birth.signerUserId = some authorUser)
    (hLinked : birth.linkedContainerIds = some linked)
    (hNoCurr : currentTarget ∉ linked)
    (hPriorInTargets : prior ∈ priorTargets)
    (hPriorInBirth : prior ∈ linked) :
    classifyDocBirth head history expectedOrg currentTarget priorTargets authorUser =
      .priorAttemptedTarget linked := by
  unfold classifyDocBirth
  have hCurrFalse : linked.any (· == currentTarget) = false := by
    rw [List.any_eq_false]
    intro cid hMem
    simp only [beq_iff_eq]
    intro hEq
    exact hNoCurr (hEq ▸ hMem)
  have hPriorTrue : linked.any (fun cid => priorTargets.any (· == cid)) = true := by
    rw [List.any_eq_true]
    refine ⟨prior, hPriorInBirth, ?_⟩
    rw [List.any_eq_true]
    exact ⟨prior, hPriorInTargets, by simp⟩
  simp [hHeadOrg, hFind, hBirthOrg, hSigner, hLinked, hCurrFalse, hPriorTrue]

/-- info: 'Tearleads.Sync.classifyDocBirth_head_org_mismatch' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms classifyDocBirth_head_org_mismatch

/-- info: 'Tearleads.Sync.classifyDocBirth_birth_org_mismatch' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms classifyDocBirth_birth_org_mismatch

/-- info: 'Tearleads.Sync.classifyDocBirth_foreign_signer' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms classifyDocBirth_foreign_signer

/-- info: 'Tearleads.Sync.classifyDocBirth_unrequested_target' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms classifyDocBirth_unrequested_target

/-- info: 'Tearleads.Sync.classifyDocBirth_peer_update_invariant' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms classifyDocBirth_peer_update_invariant

/-- info: 'Tearleads.Sync.classifyDocBirth_current_beats_prior' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms classifyDocBirth_current_beats_prior

/-- info: 'Tearleads.Sync.classifyDocBirth_prior_target_adopts' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms classifyDocBirth_prior_target_adopts

end Tearleads.Sync
