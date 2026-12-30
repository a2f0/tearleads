import Tearleads.Access.CheckpointLineage

/-!
# Cited ancestor lineage-floor definitions (#2167 / Gate F4 of #2682)

Check-for-check model of the lineage-floor and ancestor non-regression rules in
`packages/core/crates/tearleads-engine/src/sync/crawl/cited_paths_floors.rs`
(`descends_from`, `assert_container_heads_descend_from_floors`,
`assert_cited_ancestors_do_not_regress`) and
`packages/core/crates/tearleads-engine/src/sync/mutations/projection_citations.rs`
(`node_descends_from`, `verified_cited_node`,
`assert_cited_ancestors_do_not_regress`,
`assert_served_ancestors_descend_from_citations`).

Unbounded walk soundness, completeness, same-epoch fork impossibility,
chain-wide transitivity, served-ancestor historical floor coverage, and F1
no-brick preservation live in `Tearleads/Access/LineageFloorWalkProofs.lean`;
cited-ancestor, served-ancestor list, and document lineage-floor verifier
soundness live in `Tearleads/Access/LineageFloorProofs.lean`.
-/

namespace Tearleads.Access

/-- Refusal codes raised by lineage-floor verification. -/
inductive FloorRefusalCode where
  | rollback
  | missingDependency
  | duplicateEntry
  deriving DecidableEq, Repr

def FloorRefusalCode.name : FloorRefusalCode → String
  | .rollback => "rollback"
  | .missingDependency => "missing_dependency"
  | .duplicateEntry => "duplicate_entry"

/-- Outcome of lineage-floor and ancestor-citation verification. -/
inductive FloorOutcome where
  | accepted
  | refused (code : FloorRefusalCode)
  deriving DecidableEq, Repr

def FloorOutcome.name : FloorOutcome → String
  | .accepted => "ok"
  | .refused code => code.name

/-- A verified container manifest node in the engine's verification memo. -/
structure VerifiedNode where
  manifestHash : Nat
  containerId : Nat
  orgId : Nat
  epoch : Nat
  previousManifestHash : Option Nat
  parentManifestHash : Option Nat
  dependencyManifestHashes : List Nat
  deriving DecidableEq, Repr

/-- The checkpoint induced by a verified container manifest node. -/
def VerifiedNode.asCheckpoint (n : VerifiedNode) : Checkpoint :=
  { objectId := n.containerId
    orgId := n.orgId
    epoch := n.epoch
    manifestHash := n.manifestHash }

/-- Hash-keyed lookup in the verification memo (`entries_by_hash.get` / `memo.get`). -/
def lookupNode (memo : List VerifiedNode) (mh : Nat) : Option VerifiedNode :=
  memo.find? (fun n => n.manifestHash == mh)

/-- Visited-set predecessor walk matching `node_descends_from` / `descends_from`.
`fuel` is the remaining predecessor-hop budget (`MAX_HISTORY_CHAIN_STEPS - 1`
in production Rust, which stops once `seen.len() >= MAX_HISTORY_CHAIN_STEPS`). -/
def descendsFromWalk (memo : List VerifiedNode) (floorHash floorEpoch : Nat) :
    Nat → List Nat → VerifiedNode → Bool
  | 0, _, node => node.manifestHash == floorHash
  | fuel + 1, seen, node =>
    if node.manifestHash == floorHash then true
    else if node.epoch < floorEpoch || seen.contains node.manifestHash then false
    else
      match node.previousManifestHash with
      | none => false
      | some prevHash =>
        match lookupNode memo prevHash with
        | none => false
        | some prev =>
          descendsFromWalk memo floorHash floorEpoch fuel (node.manifestHash :: seen) prev

/-- Public wrapper: `head` equals `floor` or reaches `floor` through verified
`previousManifestHash` links in `memo` within `maxSteps` predecessor hops
(`maxSteps = MAX_HISTORY_CHAIN_STEPS - 1` in Rust). -/
def descendsFromMemo (memo : List VerifiedNode) (maxSteps : Nat)
    (head floor : VerifiedNode) : Bool :=
  descendsFromWalk memo floor.manifestHash floor.epoch maxSteps [] head

/-- Finds the unique verified manifest in `memo` for `containerId` among
`citedHashes`, matching `verified_cited_node` / `verified_cited_head`. -/
def verifiedCitedNodeAux (memo : List VerifiedNode) (containerId : Nat) :
    Option VerifiedNode → List Nat → Except FloorRefusalCode (Option VerifiedNode)
  | found, [] => .ok found
  | found, mh :: rest =>
    match lookupNode memo mh with
    | none => verifiedCitedNodeAux memo containerId found rest
    | some node =>
      if node.containerId ≠ containerId then
        verifiedCitedNodeAux memo containerId found rest
      else
        match found with
        | some prev =>
          if prev.manifestHash ≠ node.manifestHash then
            .error .duplicateEntry
          else
            verifiedCitedNodeAux memo containerId (some node) rest
        | none =>
          verifiedCitedNodeAux memo containerId (some node) rest

def verifiedCitedNode (citedHashes : List Nat) (containerId : Nat)
    (memo : List VerifiedNode) : Except FloorRefusalCode (Option VerifiedNode) :=
  verifiedCitedNodeAux memo containerId none citedHashes

/-- Checks a list of optional floors against a candidate node. -/
def checkFloorsAgainst (memo : List VerifiedNode) (maxSteps : Nat)
    (candidate : VerifiedNode) : List (Option VerifiedNode) → FloorOutcome
  | [] => .accepted
  | none :: rest => checkFloorsAgainst memo maxSteps candidate rest
  | some floor :: rest =>
    if floor.containerId = candidate.containerId ∧
        !descendsFromMemo memo maxSteps candidate floor then
      .refused .rollback
    else
      checkFloorsAgainst memo maxSteps candidate rest

/-- Check-for-check model of `assert_cited_ancestors_do_not_regress` in
`projection_citations.rs`. Each cited ancestor must descend from any head of
that container established by `previous`'s citations, by its cited child's
`parentManifestHash`, or by that cited child's citations. -/
def assertCitedAncestorsAux (memo : List VerifiedNode) (maxSteps : Nat)
    (prevDeps : List Nat) (previous : Option VerifiedNode) :
    List VerifiedNode → FloorOutcome
  | [] => .accepted
  | ancestor :: rest =>
    let ancCid := ancestor.containerId
    let citedChild := match rest with
      | next :: _ => some next
      | [] => previous
    match verifiedCitedNode prevDeps ancCid memo with
    | .error code => .refused code
    | .ok prevFloor =>
      let childPinFloor :=
        match citedChild >>= VerifiedNode.parentManifestHash >>= lookupNode memo with
        | some pin => if pin.containerId = ancCid then some pin else none
        | none => none
      match citedChild with
      | none =>
        match checkFloorsAgainst memo maxSteps ancestor [prevFloor, childPinFloor] with
        | .refused code => .refused code
        | .accepted => assertCitedAncestorsAux memo maxSteps prevDeps previous rest
      | some child =>
        match verifiedCitedNode child.dependencyManifestHashes ancCid memo with
        | .error code => .refused code
        | .ok childCitedFloor =>
          match checkFloorsAgainst memo maxSteps ancestor [prevFloor, childPinFloor, childCitedFloor] with
          | .refused code => .refused code
          | .accepted => assertCitedAncestorsAux memo maxSteps prevDeps previous rest

def assertCitedAncestorsDoNotRegress (citedAncestors : List VerifiedNode)
    (previous : Option VerifiedNode) (memo : List VerifiedNode) (maxSteps : Nat) :
    FloorOutcome :=
  let prevDeps := match previous with
    | none => []
    | some p => p.dependencyManifestHashes
  assertCitedAncestorsAux memo maxSteps prevDeps previous citedAncestors

/-- Check-for-check model of `assert_served_ancestors_descend_from_citations` in
`projection_citations.rs`. -/
def assertServedAncestorsDescendFromCitations (head : VerifiedNode)
    (servedAncestors : List VerifiedNode) (memo : List VerifiedNode) (maxSteps : Nat) :
    FloorOutcome :=
  match servedAncestors with
  | [] => .accepted
  | served :: rest =>
    match verifiedCitedNode head.dependencyManifestHashes served.containerId memo with
    | .error code => .refused code
    | .ok none => assertServedAncestorsDescendFromCitations head rest memo maxSteps
    | .ok (some cited) =>
      if !descendsFromMemo memo maxSteps served cited then
        .refused .rollback
      else
        assertServedAncestorsDescendFromCitations head rest memo maxSteps

/-- Lookup a container's cited head in an association list. -/
def lookupByContainer (entries : List (Nat × VerifiedNode)) (cid : Nat) : Option VerifiedNode :=
  (entries.find? (fun p => p.1 == cid)).map Prod.snd

/-- Check-for-check model of `assert_container_heads_descend_from_floors` in
`cited_paths_floors.rs`. -/
def checkFloorMap (citedByCid : List (Nat × VerifiedNode)) (memo : List VerifiedNode)
    (maxSteps : Nat) : List (Nat × VerifiedNode) → FloorOutcome
  | [] => .accepted
  | (cid, floor) :: rest =>
    match lookupByContainer citedByCid cid with
    | some cited =>
      if !descendsFromMemo memo maxSteps cited floor then
        .refused .rollback
      else
        checkFloorMap citedByCid memo maxSteps rest
    | none => checkFloorMap citedByCid memo maxSteps rest

def checkFloorHashes (citedByCid : List (Nat × VerifiedNode)) (memo : List VerifiedNode)
    (maxSteps : Nat) : List Nat → FloorOutcome
  | [] => .accepted
  | floorHash :: rest =>
    match lookupNode memo floorHash with
    | none => .refused .missingDependency
    | some floor =>
      match lookupByContainer citedByCid floor.containerId with
      | some cited =>
        if !descendsFromMemo memo maxSteps cited floor then
          .refused .rollback
        else
          checkFloorHashes citedByCid memo maxSteps rest
      | none => checkFloorHashes citedByCid memo maxSteps rest

def assertContainerHeadsDescendFromFloors
    (citedByCid : List (Nat × VerifiedNode))
    (floorByCid : List (Nat × VerifiedNode))
    (floorManifestHashes : List Nat)
    (memo : List VerifiedNode) (maxSteps : Nat) : FloorOutcome :=
  match checkFloorMap citedByCid memo maxSteps floorByCid with
  | .refused code => .refused code
  | .accepted => checkFloorHashes citedByCid memo maxSteps floorManifestHashes

/-- Well-formedness of a verified manifest memo:
1. Every node in `memo` is uniquely addressable by `manifestHash`.
2. Every predecessor link stored in `memo` preserves `(containerId, orgId)` and
   advances `epoch` by exactly `+1`. -/
structure VerifiedMemo (memo : List VerifiedNode) : Prop where
  hashUnique : ∀ n ∈ memo, lookupNode memo n.manifestHash = some n
  predValid : ∀ n ∈ memo, ∀ prevHash prev,
    n.previousManifestHash = some prevHash →
    lookupNode memo prevHash = some prev →
      prev.containerId = n.containerId ∧
      prev.orgId = n.orgId ∧
      n.epoch = prev.epoch + 1

/-- Witness that every verified predecessor link from `floor` to `head` is
materialized in `memo`. -/
inductive ChainInMemo (memo : List VerifiedNode) (floor : VerifiedNode) :
    VerifiedNode → Prop where
  | refl (hMem : floor ∈ memo) : ChainInMemo memo floor floor
  | step {mid head : VerifiedNode} :
      ChainInMemo memo floor mid →
      head ∈ memo →
      head.previousManifestHash = some mid.manifestHash →
      ChainInMemo memo floor head

/-- Step-by-step lineage non-regression across an arbitrary sequence of cited
ancestor heads. -/
def ChainNonRegressing (memo : List VerifiedNode) (maxSteps : Nat)
    (chain : List VerifiedNode) : Prop :=
  (∀ (i : Nat) (hi : i < chain.length), chain[i] ∈ memo) ∧
  (∀ (i : Nat) (hNext : i + 1 < chain.length),
    descendsFromMemo memo maxSteps chain[i + 1] chain[i] = true)

end Tearleads.Access
