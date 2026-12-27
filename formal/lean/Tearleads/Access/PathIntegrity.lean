import Tearleads.Access.PathAccess

/-!
# Container path topology integrity algebra (Gate F4 of #2682)

Check-for-check model of `assert_container_path_integrity` and
`require_container_path_user_access` from
`packages/core/crates/tearleads-core/src/keying/container/grants/path.rs` and
`assertContainerPathIntegrity` / `requireContainerPathUserAccess` from
`packages/crypto/src/keying/containerAccess/containerParentAuthority.ts` and
`containerPathAccess.ts`.

Proves root origin, single-organization isolation, acyclicity, parent-ID
contiguity, exact refusal precedence, and unbounded F1 historical ancestor
advancement invariance over arbitrary path lengths.
-/

namespace Tearleads.Access

/-- Refusal codes raised by container path topology and access guards. -/
inductive PathRefusalCode where
  | missingDependency
  | objectMismatch
  | unauthorized
  deriving DecidableEq, Repr

def PathRefusalCode.name : PathRefusalCode → String
  | .missingDependency => "missing_dependency"
  | .objectMismatch => "object_mismatch"
  | .unauthorized => "unauthorized"

/-- Outcome of path topology or required-access verification. -/
inductive PathOutcome where
  | accepted
  | refused (code : PathRefusalCode)
  deriving DecidableEq, Repr

def PathOutcome.name : PathOutcome → String
  | .accepted => "ok"
  | .refused code => code.name

/-- One verified container manifest entry along a root-to-target path. -/
structure PathNode where
  containerId : Nat
  orgId : Nat
  manifestHash : Nat
  parentContainerId : Option Nat
  parentManifestHash : Option Nat
  grants : List DirectGrant
  deriving DecidableEq, Repr

/-- Whether a non-root entry fails to name the immediately preceding container
as its parent. -/
def parentMismatch (prevId : Option Nat) (node : PathNode) : Bool :=
  match prevId with
  | none => false
  | some pid => node.parentContainerId != some pid

/-- Per-entry walk in `assertContainerPathIntegrity` /
`assert_container_path_integrity`: organization check precedes duplicate and
parent-ID contiguity checks on each entry. -/
def walkPathIntegrity (rootOrg : Nat) :
    List Nat → Option Nat → List PathNode → PathOutcome
  | _, _, [] => .accepted
  | seen, prevId, node :: rest =>
    if node.orgId ≠ rootOrg then
      .refused .objectMismatch
    else if seen.contains node.containerId || parentMismatch prevId node then
      .refused .missingDependency
    else
      walkPathIntegrity rootOrg (node.containerId :: seen) (some node.containerId) rest

/-- Check-for-check model of `assertContainerPathIntegrity` /
`assert_container_path_integrity`. Empty paths pass; non-empty paths check root
origin (`parentContainerId = none ∧ parentManifestHash = none`) before the
per-entry walk. -/
def checkPathIntegrity : List PathNode → PathOutcome
  | [] => .accepted
  | root :: tail =>
    if root.parentContainerId ≠ none ∨ root.parentManifestHash ≠ none then
      .refused .missingDependency
    else
      walkPathIntegrity root.orgId [] none (root :: tail)

/-- Check-for-check model of `requireContainerPathUserAccess` /
`require_container_path_user_access`. -/
def requirePathAccess (path : List PathNode) (minimum : Level) : PathOutcome :=
  if path.isEmpty then
    .refused .missingDependency
  else
    match checkPathIntegrity path with
    | .refused code => .refused code
    | .accepted =>
      if meetsMinimum (resolvePathAccess (path.map PathNode.grants)) minimum then
        .accepted
      else
        .refused .unauthorized

/-- Empty paths carry no authority and pass `checkPathIntegrity`. -/
theorem checkPathIntegrity_nil : checkPathIntegrity [] = .accepted := rfl

/-- Non-root start refuses with `missing_dependency` before organization or
contiguity checks on any trailing entries. -/
theorem checkPathIntegrity_nonRoot_refused
    (root : PathNode) (tail : List PathNode)
    (hNonRoot : root.parentContainerId ≠ none ∨ root.parentManifestHash ≠ none) :
    checkPathIntegrity (root :: tail) = .refused .missingDependency := by
  unfold checkPathIntegrity
  simp [hNonRoot]

/-- On any entry in the walk, organization mismatch refuses with
`object_mismatch` before duplicate or contiguity checks on that entry. -/
theorem walkPathIntegrity_org_before_contiguity
    (rootOrg : Nat) (seen : List Nat) (prevId : Option Nat)
    (node : PathNode) (rest : List PathNode)
    (hCrossOrg : node.orgId ≠ rootOrg) :
    walkPathIntegrity rootOrg seen prevId (node :: rest) = .refused .objectMismatch := by
  unfold walkPathIntegrity
  simp [hCrossOrg]

private theorem walkPathIntegrity_sound_aux
    (rootOrg : Nat) (seen : List Nat) (prevId : Option Nat) (nodes : List PathNode)
    (hOk : walkPathIntegrity rootOrg seen prevId nodes = .accepted) :
    (∀ (i : Nat) (hi : i < nodes.length),
      nodes[i].orgId = rootOrg ∧ seen.contains nodes[i].containerId = false) ∧
    (∀ (i j : Nat) (hi : i < nodes.length) (hj : j < nodes.length),
      i < j → nodes[i].containerId ≠ nodes[j].containerId) ∧
    (match prevId, nodes with
      | some pid, head :: _ => head.parentContainerId = some pid
      | _, _ => True) ∧
    (∀ (i : Nat) (hNext : i + 1 < nodes.length),
      nodes[i + 1].parentContainerId = some nodes[i].containerId) := by
  induction nodes generalizing seen prevId with
  | nil =>
    refine ⟨?_, ?_, ?_, ?_⟩
    · intro i hi; cases hi
    · intro i j hi; cases hi
    · cases prevId <;> trivial
    · intro i hNext; cases hNext
  | cons head tail ih =>
    simp only [walkPathIntegrity] at hOk
    split at hOk
    · cases hOk
    · rename_i hOrgNotNe
      have hHeadOrg : head.orgId = rootOrg := by
        if h : head.orgId = rootOrg then exact h else exact False.elim (hOrgNotNe h)
      split at hOk
      · cases hOk
      · rename_i hNotBad
        have hFalse : (seen.contains head.containerId || parentMismatch prevId head) = false :=
          Bool.eq_false_iff.mpr hNotBad
        simp only [Bool.or_eq_false_iff] at hFalse
        have hNotSeen : seen.contains head.containerId = false := hFalse.1
        have hParent :
            match prevId with
            | none => True
            | some pid => head.parentContainerId = some pid := by
          cases prevId with
          | none => trivial
          | some pid =>
            have hNeFalse : (head.parentContainerId != some pid) = false := hFalse.2
            simpa [bne_eq_false_iff_eq] using hNeFalse
        have ⟨hTailOrgSeen, hTailDistinct, hTailHeadParent, hTailContig⟩ :=
          ih (head.containerId :: seen) (some head.containerId) hOk
        refine ⟨?_, ?_, ?_, ?_⟩
        · intro i hi
          cases i with
          | zero => exact ⟨hHeadOrg, hNotSeen⟩
          | succ k =>
            have hk : k < tail.length := Nat.lt_of_succ_lt_succ hi
            have ⟨hOrg, hSeenCons⟩ := hTailOrgSeen k hk
            simp only [List.contains_cons, Bool.or_eq_false_iff] at hSeenCons
            exact ⟨hOrg, hSeenCons.2⟩
        · intro i j hi hj hij
          cases i with
          | zero =>
            cases j with
            | zero => omega
            | succ l =>
              have hl : l < tail.length := Nat.lt_of_succ_lt_succ hj
              have ⟨_, hSeenCons⟩ := hTailOrgSeen l hl
              simp only [List.contains_cons, Bool.or_eq_false_iff, beq_eq_false_iff_ne] at hSeenCons
              exact Ne.symm hSeenCons.1
          | succ k =>
            cases j with
            | zero => omega
            | succ l =>
              exact hTailDistinct k l (Nat.lt_of_succ_lt_succ hi)
                (Nat.lt_of_succ_lt_succ hj) (Nat.lt_of_succ_lt_succ hij)
        · cases prevId with
          | none => trivial
          | some pid => exact hParent
        · intro i hNext
          cases i with
          | zero =>
            cases tail with
            | nil => simp at hNext
            | cons second rest => simpa using hTailHeadParent
          | succ k =>
            exact hTailContig k (Nat.lt_of_succ_lt_succ hNext)

/-- Soundness of `checkPathIntegrity`: every accepted non-empty path starts at
a root, stays in one organization, is acyclic (pairwise-distinct container IDs),
and has parent-ID contiguity at every edge. -/
theorem checkPathIntegrity_sound
    (root : PathNode) (tail : List PathNode)
    (hOk : checkPathIntegrity (root :: tail) = .accepted) :
    root.parentContainerId = none ∧
    root.parentManifestHash = none ∧
    (∀ (i : Nat) (hi : i < (root :: tail).length),
      (root :: tail)[i].orgId = root.orgId) ∧
    (∀ (i j : Nat) (hi : i < (root :: tail).length) (hj : j < (root :: tail).length),
      i ≠ j → (root :: tail)[i].containerId ≠ (root :: tail)[j].containerId) ∧
    (∀ (i : Nat) (hNext : i + 1 < (root :: tail).length),
      (root :: tail)[i + 1].parentContainerId = some (root :: tail)[i].containerId) := by
  simp only [checkPathIntegrity] at hOk
  split at hOk
  · cases hOk
  · rename_i hRootOk
    have hRootParent : root.parentContainerId = none := by
      if h : root.parentContainerId = none then exact h
      else exact False.elim (hRootOk (Or.inl h))
    have hRootHash : root.parentManifestHash = none := by
      if h : root.parentManifestHash = none then exact h
      else exact False.elim (hRootOk (Or.inr h))
    have ⟨hOrgSeen, hLtDistinct, _, hContig⟩ :=
      walkPathIntegrity_sound_aux root.orgId [] none (root :: tail) hOk
    refine ⟨hRootParent, hRootHash, ?_, ?_, hContig⟩
    · intro i hi
      exact (hOrgSeen i hi).1
    · intro i j hi hj hNe
      if hLt : i < j then
        exact hLtDistinct i j hi hj hLt
      else
        have hGt : j < i := by omega
        exact Ne.symm (hLtDistinct j i hj hi hGt)

private theorem walkPathIntegrity_complete_aux
    (rootOrg : Nat) (seen : List Nat) (prevId : Option Nat) (nodes : List PathNode)
    (hOrg : ∀ (i : Nat) (hi : i < nodes.length), nodes[i].orgId = rootOrg)
    (hSeen : ∀ (i : Nat) (hi : i < nodes.length), seen.contains nodes[i].containerId = false)
    (hDistinct : ∀ (i j : Nat) (hi : i < nodes.length) (hj : j < nodes.length),
      i < j → nodes[i].containerId ≠ nodes[j].containerId)
    (hFirst : match prevId, nodes with
      | some pid, head :: _ => head.parentContainerId = some pid
      | _, _ => True)
    (hContig : ∀ (i : Nat) (hNext : i + 1 < nodes.length),
      nodes[i + 1].parentContainerId = some nodes[i].containerId) :
    walkPathIntegrity rootOrg seen prevId nodes = .accepted := by
  induction nodes generalizing seen prevId with
  | nil => rfl
  | cons head tail ih =>
    simp only [walkPathIntegrity]
    have hHeadOrg : head.orgId = rootOrg := hOrg 0 (Nat.zero_lt_succ _)
    have hHeadSeen : seen.contains head.containerId = false := hSeen 0 (Nat.zero_lt_succ _)
    have hCond1 : ¬(head.orgId ≠ rootOrg) := fun h => h hHeadOrg
    have hParFalse : parentMismatch prevId head = false := by
      cases prevId with
      | none => rfl
      | some pid =>
        simpa [parentMismatch, bne_eq_false_iff_eq] using hFirst
    simp only [hCond1, hHeadSeen, hParFalse, Bool.or_self, Bool.false_eq_true, ↓reduceIte]
    apply ih (head.containerId :: seen) (some head.containerId)
    · intro i hi
      exact hOrg (i + 1) (Nat.succ_lt_succ hi)
    · intro i hi
      have hNe : head.containerId ≠ tail[i].containerId :=
        hDistinct 0 (i + 1) (Nat.zero_lt_succ _) (Nat.succ_lt_succ hi) (Nat.zero_lt_succ _)
      have hOld := hSeen (i + 1) (Nat.succ_lt_succ hi)
      simp only [List.contains_cons, Bool.or_eq_false_iff, beq_eq_false_iff_ne]
      exact ⟨Ne.symm hNe, hOld⟩
    · intro i j hi hj hij
      exact hDistinct (i + 1) (j + 1) (Nat.succ_lt_succ hi) (Nat.succ_lt_succ hj)
        (Nat.succ_lt_succ hij)
    · cases tail with
      | nil => trivial
      | cons second rest =>
        exact hContig 0 (Nat.succ_lt_succ (Nat.zero_lt_succ _))
    · intro i hNext
      exact hContig (i + 1) (Nat.succ_lt_succ hNext)

/-- Completeness of `checkPathIntegrity`: every non-empty path starting at a
root, staying in one organization, with pairwise-distinct container IDs and
contiguous parent IDs is accepted. -/
theorem checkPathIntegrity_complete
    (root : PathNode) (tail : List PathNode)
    (hRootParent : root.parentContainerId = none)
    (hRootHash : root.parentManifestHash = none)
    (hOrg : ∀ (i : Nat) (hi : i < (root :: tail).length),
      (root :: tail)[i].orgId = root.orgId)
    (hDistinct : ∀ (i j : Nat) (hi : i < (root :: tail).length) (hj : j < (root :: tail).length),
      i < j → (root :: tail)[i].containerId ≠ (root :: tail)[j].containerId)
    (hContig : ∀ (i : Nat) (hNext : i + 1 < (root :: tail).length),
      (root :: tail)[i + 1].parentContainerId = some (root :: tail)[i].containerId) :
    checkPathIntegrity (root :: tail) = .accepted := by
  unfold checkPathIntegrity
  have hRootOk : ¬(root.parentContainerId ≠ none ∨ root.parentManifestHash ≠ none) := by
    intro h
    rcases h with h | h
    · exact h hRootParent
    · exact h hRootHash
  simp only [hRootOk, ↓reduceIte]
  exact walkPathIntegrity_complete_aux root.orgId [] none (root :: tail)
    hOrg (fun _ _ => rfl) hDistinct trivial hContig

private theorem walkPathIntegrity_map_invariant
    (f : PathNode → PathNode)
    (hCid : ∀ n, (f n).containerId = n.containerId)
    (hOrg : ∀ n, (f n).orgId = n.orgId)
    (hParent : ∀ n, (f n).parentContainerId = n.parentContainerId)
    (rootOrg : Nat) (seen : List Nat) (prevId : Option Nat) (nodes : List PathNode) :
    walkPathIntegrity rootOrg seen prevId (nodes.map f) =
      walkPathIntegrity rootOrg seen prevId nodes := by
  induction nodes generalizing seen prevId with
  | nil => rfl
  | cons head tail ih =>
    have hPM : parentMismatch prevId (f head) = parentMismatch prevId head := by
      cases prevId <;> simp [parentMismatch, hParent]
    simp only [List.map_cons, walkPathIntegrity, hOrg, hCid, hPM]
    split
    · rfl
    · split
      · rfl
      · exact ih (head.containerId :: seen) (some head.containerId)

/-- Gate F4 / F1 unbounded invariance: advancing any ancestor's `manifestHash`
or `grants` (or changing any non-root's creation-time `parentManifestHash`)
preserves `checkPathIntegrity` identically for arbitrary path depth, so honest
ancestor advancement never breaks path topology checks. -/
theorem checkPathIntegrity_f1_ancestor_advancement
    (f : PathNode → PathNode)
    (hCid : ∀ n, (f n).containerId = n.containerId)
    (hOrg : ∀ n, (f n).orgId = n.orgId)
    (hParent : ∀ n, (f n).parentContainerId = n.parentContainerId)
    (hRootHashNone : ∀ n, n.parentManifestHash = none ↔ (f n).parentManifestHash = none)
    (path : List PathNode) :
    checkPathIntegrity (path.map f) = checkPathIntegrity path := by
  cases path with
  | nil => rfl
  | cons root tail =>
    simp only [List.map_cons, checkPathIntegrity, hParent, hOrg]
    have hEquiv :
        ((root.parentContainerId ≠ none ∨ (f root).parentManifestHash ≠ none) ↔
         (root.parentContainerId ≠ none ∨ root.parentManifestHash ≠ none)) := by
      constructor
      · intro h
        rcases h with h | h
        · exact Or.inl h
        · exact Or.inr (fun hNone => h ((hRootHashNone root).mp hNone))
      · intro h
        rcases h with h | h
        · exact Or.inl h
        · exact Or.inr (fun hNone => h ((hRootHashNone root).mpr hNone))
    by_cases hNonRoot : root.parentContainerId ≠ none ∨ root.parentManifestHash ≠ none
    · have hNonRoot' : root.parentContainerId ≠ none ∨ (f root).parentManifestHash ≠ none :=
        hEquiv.mpr hNonRoot
      simp [hNonRoot, hNonRoot']
    · have hNonRoot' : ¬(root.parentContainerId ≠ none ∨ (f root).parentManifestHash ≠ none) :=
        fun h => hNonRoot (hEquiv.mp h)
      simp only [hNonRoot, hNonRoot', ↓reduceIte]
      have hMap := walkPathIntegrity_map_invariant f hCid hOrg hParent root.orgId [] none (root :: tail)
      simpa [List.map_cons, hOrg] using hMap

/-- `requirePathAccess` refuses empty paths with `missing_dependency`. -/
theorem requirePathAccess_empty_refused (minimum : Level) :
    requirePathAccess [] minimum = .refused .missingDependency := rfl

/-- In `requirePathAccess`, any path topology failure on a non-empty path
precedes the `unauthorized` access-level check. -/
theorem requirePathAccess_topology_precedes_unauthorized
    (root : PathNode) (tail : List PathNode) (minimum : Level) (code : PathRefusalCode)
    (hBad : checkPathIntegrity (root :: tail) = .refused code) :
    requirePathAccess (root :: tail) minimum = .refused code := by
  unfold requirePathAccess
  simp [hBad]

/-- Characterization of `requirePathAccess`: accepted iff non-empty,
topologically sound, and granting at least `minimum`. -/
theorem requirePathAccess_accepted_iff (path : List PathNode) (minimum : Level) :
    requirePathAccess path minimum = .accepted ↔
      path ≠ [] ∧
      checkPathIntegrity path = .accepted ∧
      optionRank (resolvePathAccess (path.map PathNode.grants)) ≥ minimum.rank := by
  cases path with
  | nil =>
    simp [requirePathAccess]
  | cons root tail =>
    unfold requirePathAccess
    simp only [List.isEmpty_cons, Bool.false_eq_true, ↓reduceIte, ne_eq, reduceCtorEq,
      not_false_eq_true, true_and]
    cases hTop : checkPathIntegrity (root :: tail) with
    | refused code =>
      simp
    | accepted =>
      simp only [true_and, meetsMinimum]
      by_cases hMin : optionRank (resolvePathAccess ((root :: tail).map PathNode.grants)) ≥ minimum.rank
      · simp only [hMin, decide_true, ↓reduceIte]
      · simp only [hMin, decide_false, Bool.false_eq_true, ↓reduceIte, reduceCtorEq]

/-- info: 'Tearleads.Access.checkPathIntegrity_nil' does not depend on any axioms -/
#guard_msgs in
#print axioms checkPathIntegrity_nil

/-- info: 'Tearleads.Access.checkPathIntegrity_nonRoot_refused' depends on axioms: [propext] -/
#guard_msgs in
#print axioms checkPathIntegrity_nonRoot_refused

/-- info: 'Tearleads.Access.walkPathIntegrity_org_before_contiguity' depends on axioms: [propext] -/
#guard_msgs in
#print axioms walkPathIntegrity_org_before_contiguity

/-- info: 'Tearleads.Access.checkPathIntegrity_sound' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms checkPathIntegrity_sound

/-- info: 'Tearleads.Access.checkPathIntegrity_complete' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms checkPathIntegrity_complete

/-- info: 'Tearleads.Access.checkPathIntegrity_f1_ancestor_advancement' depends on axioms: [propext] -/
#guard_msgs in
#print axioms checkPathIntegrity_f1_ancestor_advancement

/-- info: 'Tearleads.Access.requirePathAccess_empty_refused' does not depend on any axioms -/
#guard_msgs in
#print axioms requirePathAccess_empty_refused

/-- info: 'Tearleads.Access.requirePathAccess_topology_precedes_unauthorized' depends on axioms: [propext] -/
#guard_msgs in
#print axioms requirePathAccess_topology_precedes_unauthorized

/-- info: 'Tearleads.Access.requirePathAccess_accepted_iff' depends on axioms: [propext] -/
#guard_msgs in
#print axioms requirePathAccess_accepted_iff

end Tearleads.Access
