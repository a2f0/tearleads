import Tearleads.Access.LineageFloor

/-!
# Cited ancestor lineage-floor proofs (#2167 / Gate F4 of #2682)

Unbounded proofs for `Tearleads.Access.LineageFloor`: cycle-safe termination,
graph-walk soundness and completeness against `DescendsFrom`, impossibility of
same-epoch ancestor forks, arbitrary-length chain transitivity, served-ancestor
coverage of historical floors, and unbounded F1 no-brick preservation under
honest ancestor advancement.
-/

namespace Tearleads.Access

private theorem lookupNode_mem {memo : List VerifiedNode} {mh : Nat} {n : VerifiedNode}
    (h : lookupNode memo mh = some n) : n ∈ memo ∧ n.manifestHash = mh := by
  unfold lookupNode at h
  have hMem := List.mem_of_find?_eq_some h
  have hPred := List.find?_some h
  exact ⟨hMem, beq_iff_eq.mp hPred⟩

/-- Unconditional anti-rollback: any node with `head.epoch < floor.epoch` can
never satisfy `descendsFromWalk` (even without assuming `VerifiedMemo`). -/
theorem descendsFromWalk_older_false
    (memo : List VerifiedNode) (head floor : VerifiedNode) (fuel : Nat) (seen : List Nat)
    (hOlder : head.epoch < floor.epoch)
    (hDiffHash : head.manifestHash ≠ floor.manifestHash) :
    descendsFromWalk memo floor.manifestHash floor.epoch fuel seen head = false := by
  cases fuel with
  | zero =>
    unfold descendsFromWalk
    exact beq_false_of_ne hDiffHash
  | succ k =>
    unfold descendsFromWalk
    have hBeq : (head.manifestHash == floor.manifestHash) = false := beq_false_of_ne hDiffHash
    have hLt : decide (head.epoch < floor.epoch) = true := decide_eq_true hOlder
    simp [hBeq, hLt]

/-- Unconditional cycle refusal: revisiting a hash already in `seen` (that is
not `floorHash`) terminates immediately with `false`. -/
theorem descendsFromWalk_cycle_false
    (memo : List VerifiedNode) (floorHash floorEpoch fuel : Nat)
    (seen : List Nat) (node : VerifiedNode)
    (hDiff : node.manifestHash ≠ floorHash)
    (hSeen : seen.contains node.manifestHash = true) :
    descendsFromWalk memo floorHash floorEpoch (fuel + 1) seen node = false := by
  simp only [descendsFromWalk]
  have hBeq : (node.manifestHash == floorHash) = false := beq_false_of_ne hDiff
  simp only [hBeq, hSeen, Bool.or_true, Bool.false_eq_true, ↓reduceIte]

/-- Soundness of graph-walk descent: in any `VerifiedMemo`, if
`descendsFromWalk` accepts from `head` to `floor`, then `head` descends from
`floor` in the inductive `DescendsFrom` partial order. -/
theorem descendsFromWalk_sound
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (floor : VerifiedNode) (hFloorMem : floor ∈ memo)
    (fuel : Nat) (seen : List Nat) (head : VerifiedNode) (hHeadMem : head ∈ memo)
    (hWalk : descendsFromWalk memo floor.manifestHash floor.epoch fuel seen head = true) :
    DescendsFrom floor.asCheckpoint head.asCheckpoint := by
  induction fuel generalizing seen head with
  | zero =>
    unfold descendsFromWalk at hWalk
    have hHashEq : head.manifestHash = floor.manifestHash := beq_iff_eq.mp hWalk
    have hLookupHead := hMemo.hashUnique head hHeadMem
    have hLookupFloor := hMemo.hashUnique floor hFloorMem
    rw [hHashEq] at hLookupHead
    rw [hLookupFloor] at hLookupHead
    have hEq : floor = head := Option.some.inj hLookupHead
    rw [hEq]
    exact DescendsFrom.refl _
  | succ k ih =>
    unfold descendsFromWalk at hWalk
    by_cases hHit : head.manifestHash = floor.manifestHash
    · have hLookupHead := hMemo.hashUnique head hHeadMem
      have hLookupFloor := hMemo.hashUnique floor hFloorMem
      rw [hHit] at hLookupHead
      rw [hLookupFloor] at hLookupHead
      have hEq : floor = head := Option.some.inj hLookupHead
      rw [hEq]
      exact DescendsFrom.refl _
    · have hBeq : (head.manifestHash == floor.manifestHash) = false := beq_false_of_ne hHit
      simp only [hBeq, Bool.false_eq_true, ↓reduceIte] at hWalk
      split at hWalk
      · cases hWalk
      · cases hPrevHash : head.previousManifestHash with
        | none =>
          simp [hPrevHash] at hWalk
        | some prevHash =>
          simp only [hPrevHash] at hWalk
          cases hLookup : lookupNode memo prevHash with
          | none =>
            simp [hLookup] at hWalk
          | some prev =>
            simp only [hLookup] at hWalk
            have ⟨hPrevMem, hPrevHashEq⟩ := lookupNode_mem hLookup
            have hDescPrev : DescendsFrom floor.asCheckpoint prev.asCheckpoint :=
              ih (head.manifestHash :: seen) prev hPrevMem hWalk
            have ⟨hCid, hOrg, hEpoch⟩ := hMemo.predValid head hHeadMem prevHash prev hPrevHash hLookup
            let link : ManifestLink :=
              { objectId := head.containerId
                orgId := head.orgId
                epoch := head.epoch
                manifestHash := head.manifestHash
                previousManifestHash := prevHash }
            have hStep : DescendsFrom floor.asCheckpoint link.asCheckpoint :=
              DescendsFrom.step link hDescPrev hCid.symm hOrg.symm hEpoch hPrevHashEq.symm
            exact hStep

/-- Public soundness theorem for `descendsFromMemo`. -/
theorem descendsFromMemo_sound
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (maxSteps : Nat) (head floor : VerifiedNode)
    (hHeadMem : head ∈ memo) (hFloorMem : floor ∈ memo)
    (hOk : descendsFromMemo memo maxSteps head floor = true) :
    DescendsFrom floor.asCheckpoint head.asCheckpoint :=
  descendsFromWalk_sound memo hMemo floor hFloorMem maxSteps [] head hHeadMem hOk

/-- Gate F4 (#2167): no same-epoch ancestor fork passes the lineage-floor rule.
If `head` and `floor` share an epoch and `descendsFromMemo` accepts, they have
the exact same `manifestHash`. -/
theorem lineage_same_epoch_fork_impossible
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (maxSteps : Nat) (head floor : VerifiedNode)
    (hHeadMem : head ∈ memo) (hFloorMem : floor ∈ memo)
    (hSameEpoch : head.epoch = floor.epoch)
    (hOk : descendsFromMemo memo maxSteps head floor = true) :
    head.manifestHash = floor.manifestHash := by
  have hDesc := descendsFromMemo_sound memo hMemo maxSteps head floor hHeadMem hFloorMem hOk
  have hAux : ∀ {a b : Checkpoint}, DescendsFrom a b → b.epoch = a.epoch →
      b.manifestHash = a.manifestHash := by
    intro a b h hEp
    cases h with
    | refl => rfl
    | step link hMid _ _ hEpoch _ =>
      have hLe := descends_epoch_le hMid
      dsimp [ManifestLink.asCheckpoint] at hEp
      omega
  exact hAux hDesc hSameEpoch

theorem chainInMemo_mem {memo : List VerifiedNode} {floor head : VerifiedNode}
    (h : ChainInMemo memo floor head) : floor ∈ memo ∧ head ∈ memo := by
  induction h with
  | refl hMem => exact ⟨hMem, hMem⟩
  | step _ hHead _ ih => exact ⟨ih.1, hHead⟩

theorem chainInMemo_epoch_le {memo : List VerifiedNode} (hMemo : VerifiedMemo memo)
    {floor head : VerifiedNode} (h : ChainInMemo memo floor head) :
    floor.epoch ≤ head.epoch := by
  induction h with
  | refl _ => exact Nat.le_refl _
  | step hMid hHead hPrev ih =>
    have ⟨_, hMidMem⟩ := chainInMemo_mem hMid
    have hLookup := hMemo.hashUnique _ hMidMem
    have ⟨_, _, hEpoch⟩ := hMemo.predValid _ hHead _ _ hPrev hLookup
    omega

private theorem descendsFromWalk_complete_aux
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    {floor head : VerifiedNode} (hChain : ChainInMemo memo floor head)
    (fuel : Nat) (seen : List Nat)
    (hFuel : head.epoch - floor.epoch ≤ fuel)
    (hSeenAbove : ∀ mh, seen.contains mh = true →
      ∀ n ∈ memo, n.manifestHash = mh → head.epoch < n.epoch) :
    descendsFromWalk memo floor.manifestHash floor.epoch fuel seen head = true := by
  induction hChain generalizing fuel seen with
  | refl _ =>
    cases fuel <;> simp [descendsFromWalk]
  | @step mid head hMidChain hHeadMem hPrev ih =>
    have ⟨_, hMidMem⟩ := chainInMemo_mem hMidChain
    have hLookup := hMemo.hashUnique mid hMidMem
    have ⟨_, _, hHeadEpoch⟩ := hMemo.predValid head hHeadMem mid.manifestHash mid hPrev hLookup
    have hFloorLeMid := chainInMemo_epoch_le hMemo hMidChain
    have hHeadNotFloor : head.manifestHash ≠ floor.manifestHash := by
      intro hEq
      have hLookupHead := hMemo.hashUnique head hHeadMem
      have ⟨hFloorMem, _⟩ := chainInMemo_mem hMidChain
      have hLookupFloor := hMemo.hashUnique floor hFloorMem
      rw [hEq, hLookupFloor] at hLookupHead
      have hNodeEq : floor = head := Option.some.inj hLookupHead
      rw [hNodeEq] at hFloorLeMid
      omega
    cases fuel with
    | zero => omega
    | succ k =>
      unfold descendsFromWalk
      have hBeq : (head.manifestHash == floor.manifestHash) = false :=
        beq_false_of_ne hHeadNotFloor
      have hNotLt : decide (head.epoch < floor.epoch) = false := decide_eq_false (by omega)
      have hNotSeen : seen.contains head.manifestHash = false := by
        cases hC : seen.contains head.manifestHash with
        | false => rfl
        | true =>
          have hStrict := hSeenAbove head.manifestHash hC head hHeadMem rfl
          omega
      simp only [hBeq, hNotLt, hNotSeen, Bool.false_or, Bool.false_eq_true, ↓reduceIte,
        hPrev, hLookup]
      apply ih k (head.manifestHash :: seen) (by omega)
      intro mh hIn n hNMem hNHash
      simp only [List.contains_cons, Bool.or_eq_true, beq_iff_eq] at hIn
      rcases hIn with hEqMh | hOld
      · have hLookupN := hMemo.hashUnique n hNMem
        have hLookupHead := hMemo.hashUnique head hHeadMem
        rw [hNHash, hEqMh, hLookupHead] at hLookupN
        have hEqNode : head = n := Option.some.inj hLookupN
        rw [← hEqNode]
        omega
      · have hAboveHead := hSeenAbove mh hOld n hNMem hNHash
        omega

/-- Completeness of `descendsFromMemo`: every verified predecessor chain
materialized in `memo` is accepted whenever `maxSteps ≥ head.epoch - floor.epoch`
(corresponding to `head.epoch - floor.epoch < MAX_HISTORY_CHAIN_STEPS` in Rust).
Because epochs strictly increase along verified predecessor links, the visited
set never triggers a false cycle refusal on an honest chain. -/
theorem descendsFromMemo_complete
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    {floor head : VerifiedNode} (hChain : ChainInMemo memo floor head)
    (maxSteps : Nat) (hBudget : head.epoch - floor.epoch ≤ maxSteps) :
    descendsFromMemo memo maxSteps head floor = true :=
  descendsFromWalk_complete_aux memo hMemo hChain maxSteps [] hBudget
    (fun _ h => by cases h)

/-- Gate F4 (#2167): chain-wide transitive monotonicity over arbitrary history
lengths. If every consecutive step passes `descendsFromMemo`, then every later
cited head at index `j ≥ i` descends from every earlier cited head at `i`. -/
theorem lineage_floor_chain_transitivity
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (maxSteps : Nat) (chain : List VerifiedNode)
    (hNonReg : ChainNonRegressing memo maxSteps chain)
    (i j : Nat) (hi : i < chain.length) (hj : j < chain.length) (hLe : i ≤ j) :
    DescendsFrom chain[i].asCheckpoint chain[j].asCheckpoint := by
  have hInd : ∀ d, (hd : i + d < chain.length) →
      DescendsFrom chain[i].asCheckpoint chain[i + d].asCheckpoint := by
    intro d
    induction d with
    | zero =>
      intro _
      exact DescendsFrom.refl _
    | succ k ih =>
      intro hNext
      have hPrev : i + k < chain.length := by omega
      have hStep := hNonReg.2 (i + k) hNext
      have hStepDesc := descendsFromMemo_sound memo hMemo maxSteps
        chain[i + k + 1] chain[i + k]
        (hNonReg.1 (i + k + 1) hNext) (hNonReg.1 (i + k) hPrev) hStep
      exact descends_trans (ih hPrev) hStepDesc
  have hSub : i + (j - i) = j := Nat.add_sub_of_le hLe
  have hRes := hInd (j - i) (by omega)
  simpa [hSub] using hRes

/-- Served-ancestor soundness: when `assertServedAncestorsDescendFromCitations`
accepts a served ancestor head `served` whose container was cited at `cited` by
`head`, and `cited` descends from any earlier floor `floor`, then `served`
descends from `floor` too. -/
theorem served_ancestor_covers_historical_floor
    (memo : List VerifiedNode) (hMemo : VerifiedMemo memo)
    (maxSteps : Nat) (head served cited floor : VerifiedNode)
    (hServedMem : served ∈ memo) (hCitedMem : cited ∈ memo)
    (hCited : verifiedCitedNode head.dependencyManifestHashes served.containerId memo = .ok (some cited))
    (hFloorDesc : DescendsFrom floor.asCheckpoint cited.asCheckpoint)
    (hServedOk : assertServedAncestorsDescendFromCitations head [served] memo maxSteps = .accepted) :
    DescendsFrom floor.asCheckpoint served.asCheckpoint := by
  unfold assertServedAncestorsDescendFromCitations at hServedOk
  rw [hCited] at hServedOk
  cases hWalk : descendsFromMemo memo maxSteps served cited with
  | false =>
    simp [hWalk] at hServedOk
  | true =>
    have hServedDesc :=
      descendsFromMemo_sound memo hMemo maxSteps served cited hServedMem hCitedMem hWalk
    exact descends_trans hFloorDesc hServedDesc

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

/-- Document lineage-floor missing-dependency check: an unmaterialized floor
hash is always refused with `missing_dependency`. -/
theorem document_floor_missing_refused
    (citedByCid : List (Nat × VerifiedNode)) (memo : List VerifiedNode)
    (maxSteps floorHash : Nat) (rest : List Nat)
    (hMissing : lookupNode memo floorHash = none) :
    checkFloorHashes citedByCid memo maxSteps (floorHash :: rest) = .refused .missingDependency := by
  unfold checkFloorHashes
  simp [hMissing]

/-- Document lineage-floor rollback check: a cited container head older than an
established floor in `floorByCid` is always refused with `rollback`. -/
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

/-- info: 'Tearleads.Access.descendsFromWalk_older_false' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms descendsFromWalk_older_false

/-- info: 'Tearleads.Access.descendsFromWalk_cycle_false' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms descendsFromWalk_cycle_false

/-- info: 'Tearleads.Access.descendsFromWalk_sound' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms descendsFromWalk_sound

/-- info: 'Tearleads.Access.descendsFromMemo_sound' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms descendsFromMemo_sound

/-- info: 'Tearleads.Access.lineage_same_epoch_fork_impossible' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms lineage_same_epoch_fork_impossible

/-- info: 'Tearleads.Access.chainInMemo_mem' does not depend on any axioms -/
#guard_msgs in
#print axioms chainInMemo_mem

/-- info: 'Tearleads.Access.chainInMemo_epoch_le' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms chainInMemo_epoch_le

/-- info: 'Tearleads.Access.descendsFromMemo_complete' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms descendsFromMemo_complete

/-- info: 'Tearleads.Access.lineage_floor_chain_transitivity' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms lineage_floor_chain_transitivity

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
