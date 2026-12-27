import Tearleads.Access.LineageFloorWalkProofs

/-!
# Cited ancestor and document lineage-floor verifier proofs (#2167 / Gate F4 of #2682)

Unbounded verifier-level proofs over `Tearleads.Access.LineageFloor`:
cited-ancestor non-regression soundness, served-ancestor list soundness, and
document lineage-floor refusals (walk proofs, served-ancestor floor coverage,
and unbounded F1 honest ancestor advancement live in
`Tearleads/Access/LineageFloorWalkProofs.lean`).
-/

namespace Tearleads.Access

/-- Helper: if `checkFloorsAgainst` accepts a list containing `some floor` for
`candidate.containerId`, then `descendsFromMemo` holds for that floor. -/
private theorem checkFloorsAgainst_mem_descends
    (memo : List VerifiedNode) (maxSteps : Nat) (candidate floor : VerifiedNode)
    (floors : List (Option VerifiedNode))
    (hOk : checkFloorsAgainst memo maxSteps candidate floors = .accepted)
    (hMem : some floor ∈ floors)
    (hCid : floor.containerId = candidate.containerId) :
    descendsFromMemo memo maxSteps candidate floor = true := by
  induction floors with
  | nil => cases hMem
  | cons entry rest ih =>
    cases entry with
    | none =>
      simp only [List.mem_cons, reduceCtorEq, false_or] at hMem
      exact ih hOk hMem
    | some f =>
      simp only [checkFloorsAgainst] at hOk
      split at hOk
      · cases hOk
      · rename_i hNotBad
        simp only [List.mem_cons, Option.some.injEq] at hMem
        rcases hMem with rfl | hInRest
        · cases hWalk : descendsFromMemo memo maxSteps candidate floor with
          | true => rfl
          | false => exact False.elim (hNotBad ⟨hCid, by simp [hWalk]⟩)
        · exact ih hOk hInRest

/-- Soundness of `assertCitedAncestorsDoNotRegress`: whenever it accepts a cited
ancestor list under a `VerifiedMemo`, every ancestor `anc` in the list descends
in `DescendsFrom` from any head of `anc.containerId` cited by `previous`. -/
theorem assertCitedAncestors_prev_floor_descends
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo) (maxSteps : Nat)
    (citedAncestors : List VerifiedNode) (previous : Option VerifiedNode)
    (anc floor : VerifiedNode)
    (hAncMem : anc ∈ memo)
    (hInPath : anc ∈ citedAncestors)
    (hPrevCited : verifiedCitedNode
      (match previous with | none => [] | some p => p.dependencyManifestHashes)
      anc.containerId memo = .ok (some floor))
    (hFloorMem : floor ∈ memo)
    (hFloorCid : floor.containerId = anc.containerId)
    (hOk : assertCitedAncestorsDoNotRegress citedAncestors previous memo maxSteps = .accepted) :
    DescendsFrom floor.asCheckpoint anc.asCheckpoint := by
  have hAux : ∀ (prevDeps : List Nat),
      verifiedCitedNode prevDeps anc.containerId memo = .ok (some floor) →
      assertCitedAncestorsAux memo maxSteps prevDeps previous citedAncestors = .accepted →
      DescendsFrom floor.asCheckpoint anc.asCheckpoint := by
    intro prevDeps hCited hA
    clear hOk hPrevCited
    induction citedAncestors with
    | nil => cases hInPath
    | cons head tail ih =>
      simp only [assertCitedAncestorsAux] at hA
      split at hA
      · cases hA
      · rename_i prevFloor hPrevRes
        have hHere : head = anc →
            ∀ (floors : List (Option VerifiedNode)),
              checkFloorsAgainst memo maxSteps head (prevFloor :: floors) = .accepted →
              DescendsFrom floor.asCheckpoint anc.asCheckpoint := by
          intro hEqHead floors hCheckOk
          subst hEqHead
          rw [hCited] at hPrevRes
          have hEq : prevFloor = some floor := (Except.ok.inj hPrevRes).symm
          rw [hEq] at hCheckOk
          have hWalk := checkFloorsAgainst_mem_descends memo maxSteps head floor _ hCheckOk
            List.mem_cons_self hFloorCid
          exact descendsFromMemo_sound memo hMemo maxSteps head floor hAncMem hFloorMem hWalk
        simp only [List.mem_cons] at hInPath
        split at hA
        · split at hA
          · cases hA
          · rename_i hCheckOk
            rcases hInPath with rfl | hInTail
            · exact hHere rfl _ hCheckOk
            · exact ih hInTail hA
        · split at hA
          · cases hA
          · split at hA
            · cases hA
            · rename_i hCheckOk
              rcases hInPath with rfl | hInTail
              · exact hHere rfl _ hCheckOk
              · exact ih hInTail hA
  cases previous with
  | none => exact hAux [] hPrevCited hOk
  | some p => exact hAux p.dependencyManifestHashes hPrevCited hOk

private theorem checkFloorMap_sound
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (citedByCid : List (Nat × VerifiedNode)) (maxSteps : Nat)
    (floorByCid : List (Nat × VerifiedNode))
    (hOk : checkFloorMap citedByCid memo maxSteps floorByCid = .accepted)
    (cid : Nat) (floor cited : VerifiedNode)
    (hIn : (cid, floor) ∈ floorByCid)
    (hCited : lookupByContainer citedByCid cid = some cited)
    (hCitedMem : cited ∈ memo) (hFloorMem : floor ∈ memo) :
    DescendsFrom floor.asCheckpoint cited.asCheckpoint := by
  induction floorByCid with
  | nil => cases hIn
  | cons entry rest ih =>
    rcases entry with ⟨c, f⟩
    simp only [checkFloorMap] at hOk
    simp only [List.mem_cons, Prod.mk.injEq] at hIn
    cases hLookup : lookupByContainer citedByCid c with
    | none =>
      simp only [hLookup] at hOk
      rcases hIn with ⟨rfl, rfl⟩ | hRest
      · rw [hCited] at hLookup; cases hLookup
      · exact ih hOk hRest
    | some node =>
      simp only [hLookup] at hOk
      split at hOk
      · cases hOk
      · rename_i hNotFalse
        rcases hIn with ⟨rfl, rfl⟩ | hRest
        · rw [hCited] at hLookup
          cases Option.some.inj hLookup
          have hWalk : descendsFromMemo memo maxSteps cited floor = true := by
            cases hW : descendsFromMemo memo maxSteps cited floor with
            | true => rfl
            | false => exact False.elim (hNotFalse (by simp [hW]))
          exact descendsFromMemo_sound memo hMemo maxSteps cited floor hCitedMem hFloorMem hWalk
        · exact ih hOk hRest

private theorem checkFloorHashes_sound
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (citedByCid : List (Nat × VerifiedNode)) (maxSteps : Nat)
    (floorHashes : List Nat)
    (hOk : checkFloorHashes citedByCid memo maxSteps floorHashes = .accepted)
    (floorHash : Nat) (hIn : floorHash ∈ floorHashes) :
    ∃ floor ∈ memo, lookupNode memo floorHash = some floor ∧
      ∀ cited ∈ memo, lookupByContainer citedByCid floor.containerId = some cited →
        DescendsFrom floor.asCheckpoint cited.asCheckpoint := by
  induction floorHashes with
  | nil => cases hIn
  | cons fh rest ih =>
    simp only [checkFloorHashes] at hOk
    simp only [List.mem_cons] at hIn
    cases hLook : lookupNode memo fh with
    | none =>
      simp only [hLook] at hOk; cases hOk
    | some floor =>
      simp only [hLook] at hOk
      have hFloorMem : floor ∈ memo := List.mem_of_find?_eq_some hLook
      cases hCit : lookupByContainer citedByCid floor.containerId with
      | none =>
        simp only [hCit] at hOk
        rcases hIn with rfl | hRest
        · exact ⟨floor, hFloorMem, hLook, fun cited _ hC => by rw [hC] at hCit; cases hCit⟩
        · exact ih hOk hRest
      | some node =>
        simp only [hCit] at hOk
        split at hOk
        · cases hOk
        · rename_i hNotFalse
          rcases hIn with rfl | hRest
          · refine ⟨floor, hFloorMem, hLook, fun cited hCitedMem hC => ?_⟩
            rw [hC] at hCit
            have hEq : cited = node := Option.some.inj hCit
            subst hEq
            have hWalk : descendsFromMemo memo maxSteps cited floor = true := by
              cases hW : descendsFromMemo memo maxSteps cited floor with
              | true => rfl
              | false => exact False.elim (hNotFalse (by simp [hW]))
            exact descendsFromMemo_sound memo hMemo maxSteps cited floor hCitedMem hFloorMem hWalk
          · exact ih hOk hRest

/-- Acceptance soundness of `assertContainerHeadsDescendFromFloors`: whenever
it accepts under a `VerifiedMemo`, every applicable container floor in
`floorByCid` and every hash in `floorManifestHashes` is materialized in `memo`
and descended from by the corresponding cited container head in `DescendsFrom`. -/
theorem assertContainerHeadsDescendFromFloors_sound
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (citedByCid floorByCid : List (Nat × VerifiedNode))
    (floorManifestHashes : List Nat) (maxSteps : Nat)
    (hOk : assertContainerHeadsDescendFromFloors citedByCid floorByCid
      floorManifestHashes memo maxSteps = .accepted) :
    (∀ cid floor cited, (cid, floor) ∈ floorByCid →
      lookupByContainer citedByCid cid = some cited →
      cited ∈ memo → floor ∈ memo →
      DescendsFrom floor.asCheckpoint cited.asCheckpoint) ∧
    (∀ floorHash ∈ floorManifestHashes,
      ∃ floor ∈ memo, lookupNode memo floorHash = some floor ∧
        ∀ cited ∈ memo, lookupByContainer citedByCid floor.containerId = some cited →
          DescendsFrom floor.asCheckpoint cited.asCheckpoint) := by
  unfold assertContainerHeadsDescendFromFloors at hOk
  cases hMap : checkFloorMap citedByCid memo maxSteps floorByCid with
  | refused _ => simp only [hMap] at hOk; cases hOk
  | accepted =>
    simp only [hMap] at hOk
    exact ⟨fun cid floor cited hIn hCit hCM hFM =>
        checkFloorMap_sound memo hMemo citedByCid maxSteps floorByCid hMap cid floor cited hIn hCit hCM hFM,
      fun fh hIn =>
        checkFloorHashes_sound memo hMemo citedByCid maxSteps floorManifestHashes hOk fh hIn⟩

/-- Soundness of `assertCitedAncestorsDoNotRegress` for all three floor sources
(`previous` citations, cited child's `parentManifestHash` pin, and cited
child's own citations): when `assertCitedAncestorsAux` accepts `anc :: rest`,
`anc` descends in `DescendsFrom` from every established floor for its container. -/
theorem assertCitedAncestors_step_all_floors_descend
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo) (maxSteps : Nat)
    (prevDeps : List Nat) (previous : Option VerifiedNode)
    (anc : VerifiedNode) (rest : List VerifiedNode)
    (hAncMem : anc ∈ memo)
    (hOk : assertCitedAncestorsAux memo maxSteps prevDeps previous (anc :: rest) = .accepted) :
    let citedChild := match rest with | next :: _ => some next | [] => previous
    (∀ f ∈ memo, f.containerId = anc.containerId →
      verifiedCitedNode prevDeps anc.containerId memo = .ok (some f) →
      DescendsFrom f.asCheckpoint anc.asCheckpoint) ∧
    (∀ f ∈ memo, f.containerId = anc.containerId →
      (citedChild >>= VerifiedNode.parentManifestHash >>= lookupNode memo) = some f →
      DescendsFrom f.asCheckpoint anc.asCheckpoint) ∧
    (∀ child f, citedChild = some child → f ∈ memo → f.containerId = anc.containerId →
      verifiedCitedNode child.dependencyManifestHashes anc.containerId memo = .ok (some f) →
      DescendsFrom f.asCheckpoint anc.asCheckpoint) := by
  have hFromCheck : ∀ (floors : List (Option VerifiedNode)),
      checkFloorsAgainst memo maxSteps anc floors = .accepted →
      ∀ f ∈ memo, f.containerId = anc.containerId → some f ∈ floors →
      DescendsFrom f.asCheckpoint anc.asCheckpoint := by
    intro floors hCheck f hFMem hFCid hIn
    have hWalk := checkFloorsAgainst_mem_descends memo maxSteps anc f floors hCheck hIn hFCid
    exact descendsFromMemo_sound memo hMemo maxSteps anc f hAncMem hFMem hWalk
  have hSolveChild : ∀ (child : VerifiedNode) (prevFloor : Option VerifiedNode),
      verifiedCitedNode prevDeps anc.containerId memo = .ok prevFloor →
      (match verifiedCitedNode child.dependencyManifestHashes anc.containerId memo with
        | .error code => FloorOutcome.refused code
        | .ok childCitedFloor =>
          match checkFloorsAgainst memo maxSteps anc
            [prevFloor,
              match (some child >>= VerifiedNode.parentManifestHash >>= lookupNode memo) with
              | some pin => if pin.containerId = anc.containerId then some pin else none
              | none => none,
              childCitedFloor] with
          | .refused code => FloorOutcome.refused code
          | .accepted => assertCitedAncestorsAux memo maxSteps prevDeps previous rest) = .accepted →
      (∀ f ∈ memo, f.containerId = anc.containerId →
        verifiedCitedNode prevDeps anc.containerId memo = .ok (some f) →
        DescendsFrom f.asCheckpoint anc.asCheckpoint) ∧
      (∀ f ∈ memo, f.containerId = anc.containerId →
        (some child >>= VerifiedNode.parentManifestHash >>= lookupNode memo) = some f →
        DescendsFrom f.asCheckpoint anc.asCheckpoint) ∧
      (∀ c f, some child = some c → f ∈ memo → f.containerId = anc.containerId →
        verifiedCitedNode c.dependencyManifestHashes anc.containerId memo = .ok (some f) →
        DescendsFrom f.asCheckpoint anc.asCheckpoint) := by
    intro child prevFloor hPrevRes hStep
    split at hStep
    · cases hStep
    · rename_i childCitedFloor hChildRes
      split at hStep
      · cases hStep
      · rename_i hCheck
        refine ⟨?_, ?_, ?_⟩
        · intro f hFMem hFCid hCited
          rw [hCited] at hPrevRes
          have hEq : prevFloor = some f := (Except.ok.inj hPrevRes).symm
          exact hFromCheck _ hCheck f hFMem hFCid (by simp [hEq])
        · intro f hFMem hFCid hPin
          exact hFromCheck _ hCheck f hFMem hFCid (by rw [hPin]; simp [hFCid])
        · intro c f hEqC hFMem hFCid hCited
          cases Option.some.inj hEqC
          rw [hCited] at hChildRes
          have hEq : childCitedFloor = some f := (Except.ok.inj hChildRes).symm
          exact hFromCheck _ hCheck f hFMem hFCid (by simp [hEq])
  cases rest with
  | cons next tail =>
    simp only [assertCitedAncestorsAux] at hOk
    split at hOk
    · cases hOk
    · rename_i prevFloor hPrevRes
      exact hSolveChild next prevFloor hPrevRes hOk
  | nil =>
    cases previous with
    | none =>
      simp only [assertCitedAncestorsAux] at hOk
      split at hOk
      · cases hOk
      · rename_i prevFloor hPrevRes
        split at hOk
        · cases hOk
        · rename_i hCheck
          refine ⟨?_, ?_, ?_⟩
          · intro f hFMem hFCid hCited
            rw [hCited] at hPrevRes
            have hEq : prevFloor = some f := (Except.ok.inj hPrevRes).symm
            exact hFromCheck _ hCheck f hFMem hFCid (by simp [hEq])
          · intro _ _ _ hPin; simp at hPin
          · intro _ _ hEq; cases hEq
    | some p =>
      simp only [assertCitedAncestorsAux] at hOk
      split at hOk
      · cases hOk
      · rename_i prevFloor hPrevRes
        exact hSolveChild p prevFloor hPrevRes hOk

/-- Document lineage-floor missing-dependency check: an unmaterialized floor
hash at the head of the checked list is refused with `missing_dependency`. -/
theorem document_floor_missing_refused
    (citedByCid : List (Nat × VerifiedNode)) (memo : List VerifiedNode)
    (maxSteps floorHash : Nat) (rest : List Nat)
    (hMissing : lookupNode memo floorHash = none) :
    checkFloorHashes citedByCid memo maxSteps (floorHash :: rest) = .refused .missingDependency := by
  unfold checkFloorHashes
  simp [hMissing]

/-- Document lineage-floor rollback check: a cited container head older than an
established floor at the head of `floorByCid` is refused with `rollback`. -/
theorem document_floor_older_rollback_refused
    (citedByCid : List (Nat × VerifiedNode)) (memo : List VerifiedNode)
    (maxSteps cid : Nat) (cited floor : VerifiedNode) (rest : List (Nat × VerifiedNode))
    (hCited : lookupByContainer citedByCid cid = some cited)
    (hOlder : cited.epoch < floor.epoch)
    (hDiffHash : cited.manifestHash ≠ floor.manifestHash) :
    checkFloorMap citedByCid memo maxSteps ((cid, floor) :: rest) = .refused .rollback := by
  unfold checkFloorMap
  rw [hCited]
  have hFalse := descendsFromWalk_older_false memo cited floor maxSteps [] hOlder hDiffHash
  simp [descendsFromMemo, hFalse]

/-- info: 'Tearleads.Access.assertCitedAncestors_prev_floor_descends' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms assertCitedAncestors_prev_floor_descends

/-- info: 'Tearleads.Access.assertCitedAncestors_step_all_floors_descend' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms assertCitedAncestors_step_all_floors_descend

/-- info: 'Tearleads.Access.assertContainerHeadsDescendFromFloors_sound' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms assertContainerHeadsDescendFromFloors_sound

/-- info: 'Tearleads.Access.document_floor_missing_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms document_floor_missing_refused

/-- info: 'Tearleads.Access.document_floor_older_rollback_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms document_floor_older_rollback_refused

end Tearleads.Access
