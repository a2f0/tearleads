import Tearleads.Access.PathIntegrity
import Tearleads.Access.LineageFloor

/-!
# Path-integrity and lineage-floor vector cases (Gate F4 of #2682)

Provides the `pathIntegrity`, `citedAncestorRegression`, `servedAncestorDescent`,
and `documentFloors` sections of `formal/lean/vectors/access.json`:
- `pathIntegrity` replays through both Rust `tearleads-core` and TypeScript
  `@tearleads/crypto`.
- `citedAncestorRegression`, `servedAncestorDescent`, and `documentFloors`
  replay through Rust `tearleads-engine` (`projection_citations.rs` and
  `cited_paths_floors.rs`).
-/

namespace Tearleads.Access.Vectors

/-- Helper to construct a `PathNode`. -/
def pnode (cid org mh : Nat) (pid pmh : Option Nat) (grants : List DirectGrant) : PathNode :=
  { containerId := cid
    orgId := org
    manifestHash := mh
    parentContainerId := pid
    parentManifestHash := pmh
    grants := grants }

structure PathIntegrityCase where
  label : String
  path : List PathNode
  minimum : Level

def PathIntegrityCase.expectedIntegrity (c : PathIntegrityCase) : PathOutcome :=
  checkPathIntegrity c.path

def PathIntegrityCase.expectedRequire (c : PathIntegrityCase) : PathOutcome :=
  requirePathAccess c.path c.minimum

def pathIntegrityCases : List PathIntegrityCase := [
  { label := "empty-path",
    path := [],
    minimum := .read },
  { label := "single-root-admin-ok",
    path := [pnode 1 1 10 none none [{ reaches := true, level := .admin }]],
    minimum := .admin },
  { label := "single-root-read-unauthorized-for-write",
    path := [pnode 1 1 10 none none [{ reaches := true, level := .read }]],
    minimum := .write },
  { label := "non-root-start",
    path := [pnode 2 1 20 (some 1) (some 10) [{ reaches := true, level := .admin }]],
    minimum := .read },
  { label := "half-null-parent-id-only",
    path := [pnode 1 1 10 (some 9) none [{ reaches := true, level := .admin }]],
    minimum := .read },
  { label := "half-null-parent-hash-only",
    path := [pnode 1 1 10 none (some 90) [{ reaches := true, level := .admin }]],
    minimum := .read },
  { label := "non-root-precedes-cross-org",
    path := [pnode 2 1 20 (some 1) (some 10) [],
             pnode 3 2 30 (some 2) (some 20) []],
    minimum := .read },
  { label := "cross-org-contiguous",
    path := [pnode 1 1 10 none none [{ reaches := true, level := .admin }],
             pnode 2 2 20 (some 1) (some 10) []],
    minimum := .read },
  { label := "cross-org-precedes-duplicate-and-gap",
    path := [pnode 1 1 10 none none [{ reaches := true, level := .admin }],
             pnode 1 2 20 (some 99) (some 990) []],
    minimum := .read },
  { label := "earlier-gap-precedes-later-cross-org",
    path := [pnode 1 1 10 none none [{ reaches := true, level := .admin }],
             pnode 3 1 30 (some 2) (some 20) [],
             pnode 4 2 40 (some 3) (some 30) []],
    minimum := .read },
  { label := "duplicate-root",
    path := [pnode 1 1 10 none none [{ reaches := true, level := .admin }],
             pnode 1 1 10 none none []],
    minimum := .read },
  { label := "ancestor-cycle-contiguous-parents",
    path := [pnode 1 1 10 none none [{ reaches := true, level := .admin }],
             pnode 2 1 20 (some 1) (some 10) [],
             pnode 1 1 11 (some 2) (some 20) []],
    minimum := .read },
  { label := "swapped-interior-nodes",
    path := [pnode 1 1 10 none none [{ reaches := true, level := .admin }],
             pnode 3 1 30 (some 2) (some 20) [],
             pnode 2 1 20 (some 1) (some 10) []],
    minimum := .read },
  { label := "f1-ancestor-advancement-ok",
    path := [pnode 1 1 11 none none [{ reaches := true, level := .write }],
             pnode 2 1 20 (some 1) (some 10) [],
             pnode 3 1 30 (some 2) (some 20) [{ reaches := true, level := .read }]],
    minimum := .write },
  { label := "valid-path-insufficient-access-unauthorized",
    path := [pnode 1 1 10 none none [{ reaches := true, level := .read }],
             pnode 2 1 20 (some 1) (some 10) [{ reaches := false, level := .admin }]],
    minimum := .write }
]

/-- Helper to construct a `VerifiedNode`. -/
def vnode (mh cid org ep : Nat) (prev pmh : Option Nat) (deps : List Nat) : VerifiedNode :=
  { manifestHash := mh
    containerId := cid
    orgId := org
    epoch := ep
    previousManifestHash := prev
    parentManifestHash := pmh
    dependencyManifestHashes := deps }

/-- Shared verified manifest history graph for lineage-floor vectors:
- Root container 1: `mh 11` (ep 1) → `mh 12` (ep 2) → `mh 13` (ep 3), plus same-epoch fork `mh 120` (ep 2).
- Family container 2 (child of 1): `mh 21` (ep 1, pin 11) → `mh 22` (ep 2, pin 11, cites 12) → `mh 23` (ep 3, pin 11, cites 13), plus same-epoch fork `mh 220` (ep 2).
- Health container 3 (child of 2):
  - `mh 31` (ep 1, pin 22, cites 12, 22)
  - `mh 32` (ep 2, pin 22, cites 12, 21 — isolates `child_pin_floor` over `prev_floor` / `child_cited_floor`)
  - `mh 33` (ep 2, duplicate root citations 11 & 12)
  - `mh 34` (ep 1, pin 22, cites only 22 — leaves root uncited so `child_cited_floor` on 22 is isolated in both verifiers)
- Unrelated container 4: `mh 41` (ep 1).
- Cyclic pair for container 1: `mh 90` (ep 5 → prev 91) ↔ `mh 91` (ep 4 → prev 90). -/
def floorMemo : List VerifiedNode := [
  vnode 11 1 1 1 none none [],
  vnode 12 1 1 2 (some 11) none [],
  vnode 13 1 1 3 (some 12) none [],
  vnode 120 1 1 2 (some 11) none [],
  vnode 21 2 1 1 none (some 11) [11],
  vnode 22 2 1 2 (some 21) (some 11) [12],
  vnode 23 2 1 3 (some 22) (some 11) [13],
  vnode 220 2 1 2 (some 21) (some 11) [11],
  vnode 31 3 1 1 none (some 22) [12, 22],
  vnode 32 3 1 2 (some 31) (some 22) [12, 21],
  vnode 33 3 1 2 (some 31) (some 21) [11, 12, 21],
  vnode 34 3 1 1 none (some 22) [22],
  vnode 41 4 1 1 none none [],
  vnode 90 1 1 5 (some 91) none [],
  vnode 91 1 1 4 (some 90) none []
]

def lookupFloor (mh : Nat) : VerifiedNode :=
  match lookupNode floorMemo mh with
  | some n => n
  | none => vnode mh 0 1 0 none none []

/-- Step budget for vector generation. All vector chains have length ≤ 3 (well
below production's `MAX_HISTORY_CHAIN_STEPS`), so the depth cutoff itself is
not exercised by vector replay. -/
def floorBudget : Nat := 64

structure CitedRegressionCase where
  label : String
  citedAncestors : List Nat
  previous : Option Nat

def CitedRegressionCase.outcome (c : CitedRegressionCase) : FloorOutcome :=
  assertCitedAncestorsDoNotRegress
    (c.citedAncestors.map lookupFloor)
    (c.previous.map lookupFloor)
    floorMemo floorBudget

def citedRegressionCases : List CitedRegressionCase := [
  { label := "honest-root-advance",
    citedAncestors := [12],
    previous := some 21 },
  { label := "honest-unchanged-ancestor",
    citedAncestors := [11],
    previous := some 21 },
  { label := "regressed-below-previous-citation",
    citedAncestors := [11],
    previous := some 22 },
  { label := "regressed-below-previous-leaf-citation-only",
    citedAncestors := [11, 21],
    previous := some 31 },
  { label := "same-epoch-fork-at-ancestor",
    citedAncestors := [120],
    previous := some 22 },
  { label := "regressed-below-child-parent-pin",
    citedAncestors := [12, 21],
    previous := some 32 },
  { label := "regressed-below-child-citation",
    citedAncestors := [11, 22],
    previous := none },
  { label := "regressed-below-child-citation-with-leaf",
    citedAncestors := [11, 22],
    previous := some 34 },
  { label := "duplicate-cited-heads-in-previous",
    citedAncestors := [12, 21],
    previous := some 33 },
  { label := "cyclic-memo-refused",
    citedAncestors := [90],
    previous := some 21 }
]

structure ServedDescentCase where
  label : String
  head : Nat
  servedAncestors : List Nat

def ServedDescentCase.outcome (c : ServedDescentCase) : FloorOutcome :=
  assertServedAncestorsDescendFromCitations
    (lookupFloor c.head)
    (c.servedAncestors.map lookupFloor)
    floorMemo floorBudget

def servedDescentCases : List ServedDescentCase := [
  { label := "served-matches-cited",
    head := 21,
    servedAncestors := [11] },
  { label := "served-f1-advanced-multi-epoch",
    head := 21,
    servedAncestors := [13] },
  { label := "served-rolled-back-below-cited",
    head := 22,
    servedAncestors := [11] },
  { label := "served-same-epoch-fork",
    head := 22,
    servedAncestors := [120] },
  { label := "served-uncited-ancestor-ignored",
    head := 21,
    servedAncestors := [41] },
  { label := "head-duplicate-cited-ancestor",
    head := 33,
    servedAncestors := [12] }
]

structure DocumentFloorCase where
  label : String
  citedByCid : List (Nat × Nat)
  floorByCid : List (Nat × Nat)
  floorManifestHashes : List Nat

def DocumentFloorCase.outcome (c : DocumentFloorCase) : FloorOutcome :=
  assertContainerHeadsDescendFromFloors
    (c.citedByCid.map (fun (cid, mh) => (cid, lookupFloor mh)))
    (c.floorByCid.map (fun (cid, mh) => (cid, lookupFloor mh)))
    c.floorManifestHashes
    floorMemo floorBudget

def documentFloorCases : List DocumentFloorCase := [
  { label := "doc-floor-advanced-ok",
    citedByCid := [(1, 13), (2, 23)],
    floorByCid := [(2, 21)],
    floorManifestHashes := [12, 22] },
  { label := "doc-floor-map-rollback",
    citedByCid := [(2, 21)],
    floorByCid := [(2, 22)],
    floorManifestHashes := [] },
  { label := "doc-floor-hash-rollback",
    citedByCid := [(2, 21)],
    floorByCid := [],
    floorManifestHashes := [22] },
  { label := "doc-floor-same-epoch-fork",
    citedByCid := [(2, 220)],
    floorByCid := [],
    floorManifestHashes := [22] },
  { label := "doc-floor-missing-hash",
    citedByCid := [(2, 22)],
    floorByCid := [],
    floorManifestHashes := [999] }
]

def natListJson (xs : List Nat) : String :=
  "[" ++ ",".intercalate (xs.map toString) ++ "]"

def optNatValJson : Option Nat → String
  | none => "null"
  | some n => toString n

def grantItemJson (g : DirectGrant) : String :=
  s!"\{\"reaches\":{g.reaches},\"level\":\"{g.level.name}\"}"

def pathNodeJson (n : PathNode) : String :=
  let gs := "[" ++ ",".intercalate (n.grants.map grantItemJson) ++ "]"
  s!"\{\"containerId\":{n.containerId},\"orgId\":{n.orgId}," ++
  s!"\"manifestHash\":{n.manifestHash}," ++
  s!"\"parentContainerId\":{optNatValJson n.parentContainerId}," ++
  s!"\"parentManifestHash\":{optNatValJson n.parentManifestHash}," ++
  s!"\"grants\":{gs}}"

def PathIntegrityCase.json (c : PathIntegrityCase) : String :=
  let nodes := "[" ++ ",".intercalate (c.path.map pathNodeJson) ++ "]"
  s!"\{\"label\":\"{c.label}\",\"path\":{nodes},\"minimum\":\"{c.minimum.name}\"," ++
  s!"\"expectIntegrity\":\"{c.expectedIntegrity.name}\"," ++
  s!"\"expectRequire\":\"{c.expectedRequire.name}\"}"

def verifiedNodeJson (n : VerifiedNode) : String :=
  s!"\{\"manifestHash\":{n.manifestHash},\"containerId\":{n.containerId}," ++
  s!"\"orgId\":{n.orgId},\"epoch\":{n.epoch}," ++
  s!"\"previousManifestHash\":{optNatValJson n.previousManifestHash}," ++
  s!"\"parentManifestHash\":{optNatValJson n.parentManifestHash}," ++
  s!"\"dependencyManifestHashes\":{natListJson n.dependencyManifestHashes}}"

def CitedRegressionCase.json (c : CitedRegressionCase) : String :=
  s!"\{\"label\":\"{c.label}\",\"citedAncestors\":{natListJson c.citedAncestors}," ++
  s!"\"previous\":{optNatValJson c.previous},\"expect\":\"{c.outcome.name}\"}"

def ServedDescentCase.json (c : ServedDescentCase) : String :=
  s!"\{\"label\":\"{c.label}\",\"head\":{c.head}," ++
  s!"\"servedAncestors\":{natListJson c.servedAncestors},\"expect\":\"{c.outcome.name}\"}"

def cidPairJson (p : Nat × Nat) : String :=
  s!"[{p.1},{p.2}]"

def cidPairsJson (ps : List (Nat × Nat)) : String :=
  "[" ++ ",".intercalate (ps.map cidPairJson) ++ "]"

def DocumentFloorCase.json (c : DocumentFloorCase) : String :=
  s!"\{\"label\":\"{c.label}\",\"citedByCid\":{cidPairsJson c.citedByCid}," ++
  s!"\"floorByCid\":{cidPairsJson c.floorByCid}," ++
  s!"\"floorManifestHashes\":{natListJson c.floorManifestHashes}," ++
  s!"\"expect\":\"{c.outcome.name}\"}"

end Tearleads.Access.Vectors
