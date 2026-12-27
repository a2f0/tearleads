import Tearleads.Access.LineageFloorWalkProofs

/-!
# Cited ancestor and document lineage-floor verifier proofs (#2167 / Gate F4 of #2682)

Unbounded verifier-level proofs over `Tearleads.Access.LineageFloor`:
cited-ancestor non-regression soundness, served-ancestor coverage of historical
floors over arbitrary served lists, unbounded F1 no-brick preservation under
honest ancestor advancement, and document lineage-floor refusals.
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

/-- Served-ancestor soundness (arbitrary served list): whenever
`assertServedAncestorsDescendFromCitations` accepts `servedAncestors`, every
`served ∈ servedAncestors` whose container was cited at `cited` descends from
every earlier floor `floor` that `cited` descends from. -/
theorem served_ancestor_covers_historical_floor
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (maxSteps : Nat) (head served cited floor : VerifiedNode)
    (servedAncestors : List VerifiedNode)
    (hServedIn : served ∈ servedAncestors)
    (hServedMem : served ∈ memo) (hCitedMem : cited ∈ memo)
    (hCited : verifiedCitedNode head.dependencyManifestHashes served.containerId memo = .ok (some cited))
    (hFloorDesc : DescendsFrom floor.asCheckpoint cited.asCheckpoint)
    (hServedOk : assertServedAncestorsDescendFromCitations head servedAncestors memo maxSteps = .accepted) :
    DescendsFrom floor.asCheckpoint served.asCheckpoint := by
  induction servedAncestors with
  | nil => cases hServedIn
  | cons s rest ih =>
    unfold assertServedAncestorsDescendFromCitations at hServedOk
    split at hServedOk
    · cases hServedOk
    · rename_i hNone
      simp only [List.mem_cons] at hServedIn
      rcases hServedIn with rfl | hInRest
      · rw [hCited] at hNone; cases hNone
      · exact ih hInRest hServedOk
    · rename_i c hSome
      split at hServedOk
      · cases hServedOk
      · rename_i hNotFalse
        simp only [List.mem_cons] at hServedIn
        rcases hServedIn with rfl | hInRest
        · rw [hCited] at hSome
          have hEq : c = cited := Option.some.inj (Except.ok.inj hSome).symm
          rw [hEq] at hNotFalse
          have hWalk : descendsFromMemo memo maxSteps served cited = true := by
            cases hW : descendsFromMemo memo maxSteps served cited with
            | true => rfl
            | false => exact False.elim (hNotFalse (by simp [hW]))
          have hServedDesc :=
            descendsFromMemo_sound memo hMemo maxSteps served cited hServedMem hCitedMem hWalk
          exact descends_trans hFloorDesc hServedDesc
        · exact ih hInRest hServedOk

/-- Unbounded F1 no-brick preservation (Lean dual of `NoBrickedDevice.tla`
without a `MaxVersion` bound): when an ancestor advances honestly from `oldAnc`
to `newAnc` across any number of verified epochs within `maxSteps`, serving
`newAnc` alongside a descendant still citing `oldAnc` is always accepted. -/
theorem unbounded_f1_honest_ancestor_advancement_accepted
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (maxSteps : Nat) (head oldAnc newAnc : VerifiedNode)
    (hChain : ChainInMemo memo oldAnc newAnc)
    (hBudget : newAnc.epoch - oldAnc.epoch ≤ maxSteps)
    (hCited : verifiedCitedNode head.dependencyManifestHashes newAnc.containerId memo = .ok (some oldAnc)) :
    assertServedAncestorsDescendFromCitations head [newAnc] memo maxSteps = .accepted := by
  unfold assertServedAncestorsDescendFromCitations
  rw [hCited]
  have hWalk := descendsFromMemo_complete memo hMemo hChain maxSteps hBudget
  simp [hWalk, assertServedAncestorsDescendFromCitations]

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

/-- info: 'Tearleads.Access.served_ancestor_covers_historical_floor' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms served_ancestor_covers_historical_floor

/-- info: 'Tearleads.Access.unbounded_f1_honest_ancestor_advancement_accepted' depends on axioms: [propext,
 Classical.choice,
 Quot.sound] -/
#guard_msgs in
#print axioms unbounded_f1_honest_ancestor_advancement_accepted

/-- info: 'Tearleads.Access.document_floor_missing_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms document_floor_missing_refused

/-- info: 'Tearleads.Access.document_floor_older_rollback_refused' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms document_floor_older_rollback_refused

end Tearleads.Access
