/-!
# Post-adoption document placement delta algebra

Models `plan_adopted_document_link_delta` in
`packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs`:
non-replace placement deltas emitted when an adopted document moved locally
away from its birth folder while preserving peer-added container links.
-/

namespace Tearleads.Sync

private theorem list_contains_eq_false (xs : List Nat) (x : Nat) :
    xs.contains x = false ↔ x ∉ xs := by
  simp

/-- Order-preserving deduplication helper matching the Rust push-if-absent loops. -/
def dedupAppend (acc : List Nat) : List Nat → List Nat
  | [] => acc
  | x :: xs =>
    if acc.contains x then dedupAppend acc xs else dedupAppend (acc ++ [x]) xs

theorem mem_dedupAppend (acc xs : List Nat) (y : Nat) :
    y ∈ dedupAppend acc xs ↔ y ∈ acc ∨ y ∈ xs := by
  induction xs generalizing acc with
  | nil => simp [dedupAppend]
  | cons x rest ih =>
    unfold dedupAppend
    by_cases hIn : acc.contains x = true
    · simp only [hIn, ↓reduceIte]
      rw [ih]
      have hMem : x ∈ acc := List.contains_iff_mem.mp hIn
      constructor
      · intro h
        rcases h with hAcc | hRest
        · exact Or.inl hAcc
        · exact Or.inr (List.mem_cons_of_mem x hRest)
      · intro h
        rcases h with hAcc | hCons
        · exact Or.inl hAcc
        · rcases List.mem_cons.mp hCons with rfl | hRest
          · exact Or.inl hMem
          · exact Or.inr hRest
    · simp only [hIn, Bool.false_eq_true, ↓reduceIte]
      rw [ih]
      simp only [List.mem_append, List.mem_cons, List.not_mem_nil, or_false]
      constructor
      · intro h
        rcases h with (hAcc | rfl) | hRest
        · exact Or.inl hAcc
        · exact Or.inr (Or.inl rfl)
        · exact Or.inr (Or.inr hRest)
      · intro h
        rcases h with hAcc | (rfl | hRest)
        · exact Or.inl (Or.inl hAcc)
        · exact Or.inl (Or.inr rfl)
        · exact Or.inr hRest

theorem dedupAppend_nil_eq_nil (xs : List Nat) :
    dedupAppend [] xs = [] ↔ xs = [] := by
  cases xs with
  | nil => simp [dedupAppend]
  | cons x rest =>
    constructor
    · intro h
      have hMem : x ∈ dedupAppend [] (x :: rest) := by
        rw [mem_dedupAppend]
        exact Or.inr (List.mem_cons_self ..)
      rw [h] at hMem
      cases hMem
    · intro h
      cases h

/-- Planned non-replace placement delta after adopting a locally moved document. -/
structure AdoptedLinkDelta where
  localLinks : List Nat
  desiredAlreadyLinked : Bool
  unlinkIds : List Nat
  deriving DecidableEq, Repr

/-- Computes the post-adoption link delta preserving peer links outside `birthLinked`.
Mirrors `plan_adopted_document_link_delta`. -/
def planAdoptedLinkDelta
    (birthLinked serverLinked : List Nat) (desired : Nat) : Option AdoptedLinkDelta :=
  let desiredAlreadyLinked := serverLinked.contains desired
  let unlinkIds :=
    dedupAppend [] (birthLinked.filter (fun cid => cid != desired && serverLinked.contains cid))
  if desiredAlreadyLinked && unlinkIds.isEmpty then
    none
  else
    let localLinks :=
      dedupAppend [desired]
        (serverLinked.filter (fun cid => cid != desired && !unlinkIds.contains cid))
    some { localLinks, desiredAlreadyLinked, unlinkIds }

/-- Every emitted placement delta includes `desired` in the local links. -/
theorem planAdoptedLinkDelta_desired_in_local
    (birth server : List Nat) (desired : Nat) (d : AdoptedLinkDelta)
    (hSome : planAdoptedLinkDelta birth server desired = some d) :
    desired ∈ d.localLinks := by
  unfold planAdoptedLinkDelta at hSome
  dsimp only at hSome
  split at hSome
  · cases hSome
  · cases hSome
    rw [mem_dedupAppend]
    exact Or.inl (List.mem_singleton.mpr rfl)

/-- Every container unlinked by the delta was both born on the document and
still linked on the server, and is never `desired`. -/
theorem planAdoptedLinkDelta_unlink_subset
    (birth server : List Nat) (desired u : Nat) (d : AdoptedLinkDelta)
    (hSome : planAdoptedLinkDelta birth server desired = some d)
    (hUnlink : u ∈ d.unlinkIds) :
    u ∈ birth ∧ u ∈ server ∧ u ≠ desired := by
  unfold planAdoptedLinkDelta at hSome
  dsimp only at hSome
  split at hSome
  · cases hSome
  · cases hSome
    rw [mem_dedupAppend] at hUnlink
    rcases hUnlink with hNil | hFilt
    · cases hNil
    · rw [List.mem_filter] at hFilt
      rcases hFilt with ⟨hBirth, hPred⟩
      simp only [Bool.and_eq_true, bne_iff_ne, List.contains_iff_mem] at hPred
      exact ⟨hBirth, hPred.2, hPred.1⟩

/-- Every server link added by a peer (outside `birth`) is never unlinked and
always survives in the resulting local link set. -/
theorem planAdoptedLinkDelta_preserves_peer_links
    (birth server : List Nat) (desired peer : Nat) (d : AdoptedLinkDelta)
    (hSome : planAdoptedLinkDelta birth server desired = some d)
    (hServer : peer ∈ server)
    (hNotBirth : peer ∉ birth) :
    peer ∉ d.unlinkIds ∧ peer ∈ d.localLinks := by
  have hNotUnlink : peer ∉ d.unlinkIds := by
    intro hU
    exact hNotBirth (planAdoptedLinkDelta_unlink_subset birth server desired peer d hSome hU).1
  refine ⟨hNotUnlink, ?_⟩
  by_cases hEq : peer = desired
  · subst hEq
    exact planAdoptedLinkDelta_desired_in_local birth server peer d hSome
  · unfold planAdoptedLinkDelta at hSome
    dsimp only at hSome
    split at hSome
    · cases hSome
    · cases hSome
      rw [mem_dedupAppend]
      right
      rw [List.mem_filter]
      refine ⟨hServer, ?_⟩
      simp only [Bool.and_eq_true, bne_iff_ne, Bool.not_eq_true', list_contains_eq_false]
      exact ⟨hEq, hNotUnlink⟩

/-- No placement intent is emitted iff `desired` is already linked on the server
and no other birth container remains linked on the server. -/
theorem planAdoptedLinkDelta_none_iff
    (birth server : List Nat) (desired : Nat) :
    planAdoptedLinkDelta birth server desired = none ↔
      desired ∈ server ∧ ∀ c ∈ birth, c ≠ desired → c ∉ server := by
  unfold planAdoptedLinkDelta
  dsimp only
  split
  · rename_i hCond
    simp only [Bool.and_eq_true, List.contains_iff_mem, List.isEmpty_iff,
      dedupAppend_nil_eq_nil] at hCond
    rcases hCond with ⟨hDes, hFiltNil⟩
    constructor
    · intro _
      refine ⟨hDes, ?_⟩
      intro c hBirth hNe hSrv
      have hMem : c ∈ birth.filter (fun cid => cid != desired && server.contains cid) := by
        rw [List.mem_filter]
        exact ⟨hBirth, by simp [hNe, hSrv]⟩
      rw [hFiltNil] at hMem
      cases hMem
    · intro _; rfl
  · rename_i hNotCond
    constructor
    · intro h; cases h
    · intro ⟨hDes, hNoOther⟩
      exfalso
      apply hNotCond
      simp only [Bool.and_eq_true, List.contains_iff_mem, List.isEmpty_iff,
        dedupAppend_nil_eq_nil]
      refine ⟨hDes, ?_⟩
      rw [List.filter_eq_nil_iff]
      intro c hBirth
      simp only [Bool.and_eq_true, bne_iff_ne, List.contains_iff_mem, not_and]
      intro hNe hSrv
      exact hNoOther c hBirth hNe hSrv

/-- Applying the emitted `Keep`/`Link desired` + `Unlink unlinkIds` operations
to `server` yields the exact same link membership set as `d.localLinks`. -/
theorem planAdoptedLinkDelta_replay_equivalence
    (birth server : List Nat) (desired x : Nat) (d : AdoptedLinkDelta)
    (hSome : planAdoptedLinkDelta birth server desired = some d) :
    x ∈ d.localLinks ↔ x = desired ∨ (x ∈ server ∧ x ∉ d.unlinkIds) := by
  unfold planAdoptedLinkDelta at hSome
  dsimp only at hSome
  split at hSome
  · cases hSome
  · cases hSome
    rw [mem_dedupAppend]
    simp only [List.mem_singleton, List.mem_filter, Bool.and_eq_true, bne_iff_ne,
      Bool.not_eq_true', list_contains_eq_false]
    constructor
    · intro h
      rcases h with rfl | ⟨hSrv, _, hNotU⟩
      · exact Or.inl rfl
      · exact Or.inr ⟨hSrv, hNotU⟩
    · intro h
      rcases h with rfl | ⟨hSrv, hNotU⟩
      · exact Or.inl rfl
      · by_cases hEq : x = desired
        · exact Or.inl hEq
        · exact Or.inr ⟨hSrv, hEq, hNotU⟩

/-- info: 'Tearleads.Sync.planAdoptedLinkDelta_desired_in_local' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms planAdoptedLinkDelta_desired_in_local

/-- info: 'Tearleads.Sync.planAdoptedLinkDelta_unlink_subset' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms planAdoptedLinkDelta_unlink_subset

/-- info: 'Tearleads.Sync.planAdoptedLinkDelta_preserves_peer_links' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms planAdoptedLinkDelta_preserves_peer_links

/-- info: 'Tearleads.Sync.planAdoptedLinkDelta_none_iff' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms planAdoptedLinkDelta_none_iff

/-- info: 'Tearleads.Sync.planAdoptedLinkDelta_replay_equivalence' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms planAdoptedLinkDelta_replay_equivalence

end Tearleads.Sync
