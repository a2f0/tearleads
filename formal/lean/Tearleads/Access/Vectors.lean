import Tearleads.Access.PathAccess
import Tearleads.Access.CheckpointLineage
import Tearleads.Access.VectorsPathLineage

/-!
# Access-algebra vector export (Gate F4 of #2682)

Generates `formal/lean/vectors/access.json`:
- `pathAccess`, `pathIntegrity`, `checkpoint`, and `lineage` replay through
  Rust `tearleads-core` (`packages/core/crates/tearleads-core/src/keying/container/lean_vectors.rs`)
  and `@tearleads/crypto` (`packages/crypto/src/keying/containerAccess/accessLeanVectors.test.ts`).
- `citedAncestorRegression`, `servedAncestorDescent`, and `documentFloors`
  replay through Rust `tearleads-engine`
  (`packages/core/crates/tearleads-engine/src/sync/mutations/lean_lineage_vectors.rs`).
-/

namespace Tearleads.Access.Vectors

structure PathAccessCase where
  label : String
  path : List (List DirectGrant)

def PathAccessCase.expected (c : PathAccessCase) : Option Level :=
  resolvePathAccess c.path

def pathAccessCases : List PathAccessCase := [
  { label := "empty-path", path := [] },
  { label := "single-no-grants", path := [[]] },
  { label := "single-non-reaching", path := [[{ reaches := false, level := .admin }]] },
  { label := "single-read", path := [[{ reaches := true, level := .read }]] },
  { label := "single-write-over-read",
    path := [[{ reaches := true, level := .read }, { reaches := true, level := .write }]] },
  { label := "single-admin-beats-write",
    path := [[{ reaches := true, level := .write }, { reaches := true, level := .admin },
              { reaches := false, level := .read }]] },
  { label := "inherited-root-admin",
    path := [[{ reaches := true, level := .admin }], [], [{ reaches := true, level := .read }]] },
  { label := "child-elevates-over-root",
    path := [[{ reaches := true, level := .read }], [{ reaches := true, level := .write }], []] },
  { label := "ancestor-revoked-no-descendant-regrant",
    path := [[], [{ reaches := false, level := .write }], []] },
  { label := "ancestor-revoked-descendant-regrants-write",
    path := [[], [{ reaches := true, level := .write }], [{ reaches := true, level := .read }]] },
  { label := "deep-three-level-additive",
    path := [[{ reaches := true, level := .read }],
             [{ reaches := false, level := .admin }, { reaches := true, level := .write }],
             [{ reaches := true, level := .admin }]] }
]

structure CheckpointCase where
  label : String
  checkpoint : Checkpoint
  predecessors : List ManifestLink
  current : ManifestLink

def CheckpointCase.outcome (c : CheckpointCase) : Outcome :=
  verifyLocalCheckpoint c.checkpoint c.predecessors c.current

def cp1 : Checkpoint := { objectId := 1, orgId := 1, epoch := 3, manifestHash := 30 }

def link (obj org ep hash prev : Nat) : ManifestLink :=
  { objectId := obj, orgId := org, epoch := ep, manifestHash := hash, previousManifestHash := prev }

def checkpointCases : List CheckpointCase := [
  { label := "same-epoch-match",
    checkpoint := cp1,
    predecessors := [],
    current := link 1 1 3 30 20 },
  { label := "same-epoch-equivocation",
    checkpoint := cp1,
    predecessors := [],
    current := link 1 1 3 31 20 },
  { label := "rollback-one-epoch",
    checkpoint := cp1,
    predecessors := [],
    current := link 1 1 2 20 10 },
  { label := "current-object-mismatch",
    checkpoint := cp1,
    predecessors := [],
    current := link 2 1 3 30 20 },
  { label := "current-org-mismatch",
    checkpoint := cp1,
    predecessors := [],
    current := link 1 2 3 30 20 },
  { label := "single-step-extension",
    checkpoint := cp1,
    predecessors := [],
    current := link 1 1 4 40 30 },
  { label := "multi-step-extension",
    checkpoint := cp1,
    predecessors := [link 1 1 4 40 30, link 1 1 5 50 40],
    current := link 1 1 6 60 50 },
  { label := "missing-predecessor-gap",
    checkpoint := cp1,
    predecessors := [],
    current := link 1 1 5 50 40 },
  { label := "broken-previous-hash",
    checkpoint := cp1,
    predecessors := [link 1 1 4 40 30],
    current := link 1 1 5 50 41 },
  { label := "same-epoch-fork-in-predecessors",
    checkpoint := cp1,
    predecessors := [link 1 1 4 40 30, link 1 1 4 41 30],
    current := link 1 1 5 50 41 },
  { label := "predecessor-object-mismatch",
    checkpoint := cp1,
    predecessors := [link 2 1 4 40 30],
    current := link 1 1 5 50 40 }
]

structure LineageCase where
  label : String
  epochs : List (Option Nat)

def LineageCase.outcome (c : LineageCase) : Outcome :=
  checkLineageEpochs c.epochs

def lineageCases : List LineageCase := [
  { label := "single-epoch", epochs := [some 0] },
  { label := "strictly-fresh-epochs", epochs := [some 0, some 1, some 2] },
  { label := "consecutive-same-epoch", epochs := [some 0, some 0, some 1, some 1] },
  { label := "keyless-gap-then-same-latest", epochs := [some 0, none, some 0, some 1] },
  { label := "reuse-earlier-epoch", epochs := [some 0, some 1, some 0] },
  { label := "reuse-across-keyless-gap", epochs := [some 0, some 1, none, some 0] },
  { label := "consecutive-repeat-then-reuse",
    epochs := [some 0, some 0, some 1, some 1, some 0] }
]

def grantJson (g : DirectGrant) : String :=
  s!"\{\"reaches\":{g.reaches},\"level\":\"{g.level.name}\"}"

def grantsJson (gs : List DirectGrant) : String :=
  "[" ++ ",".intercalate (gs.map grantJson) ++ "]"

def optLevelJson : Option Level → String
  | none => "null"
  | some level => s!"\"{level.name}\""

def PathAccessCase.json (c : PathAccessCase) : String :=
  let pathStr := "[" ++ ",".intercalate (c.path.map grantsJson) ++ "]"
  s!"\{\"label\":\"{c.label}\",\"path\":{pathStr},\"expect\":{optLevelJson c.expected}}"

def checkpointJson (cp : Checkpoint) : String :=
  s!"\{\"objectId\":{cp.objectId},\"orgId\":{cp.orgId}," ++
  s!"\"epoch\":{cp.epoch},\"manifestHash\":{cp.manifestHash}}"

def linkJson (l : ManifestLink) : String :=
  s!"\{\"objectId\":{l.objectId},\"orgId\":{l.orgId},\"epoch\":{l.epoch}," ++
  s!"\"manifestHash\":{l.manifestHash},\"previousManifestHash\":{l.previousManifestHash}}"

def CheckpointCase.json (c : CheckpointCase) : String :=
  let predsStr := "[" ++ ",".intercalate (c.predecessors.map linkJson) ++ "]"
  s!"\{\"label\":\"{c.label}\",\"checkpoint\":{checkpointJson c.checkpoint}," ++
  s!"\"predecessors\":{predsStr},\"current\":{linkJson c.current}," ++
  s!"\"expect\":\"{c.outcome.name}\"}"

def optNatJson : Option Nat → String
  | none => "null"
  | some n => toString n

def LineageCase.json (c : LineageCase) : String :=
  let epochsStr := "[" ++ ",".intercalate (c.epochs.map optNatJson) ++ "]"
  s!"\{\"label\":\"{c.label}\",\"epochs\":{epochsStr},\"expect\":\"{c.outcome.name}\"}"

def rowsJson (rows : List String) : String :=
  "[\n    " ++ ",\n    ".intercalate rows ++ "\n  ]"

def fixture : String :=
  "{\n" ++
  "  \"$generated\": \"Generated by scripts/protocol/generateProtocolProofVectors.ts " ++
  "from formal/lean (lake exe access-vectors); do not edit.\",\n" ++
  s!"  \"lean\": \"{Lean.versionString}\",\n" ++
  s!"  \"pathAccess\": {rowsJson (pathAccessCases.map PathAccessCase.json)},\n" ++
  s!"  \"pathIntegrity\": {rowsJson (pathIntegrityCases.map PathIntegrityCase.json)},\n" ++
  s!"  \"checkpoint\": {rowsJson (checkpointCases.map CheckpointCase.json)},\n" ++
  s!"  \"lineage\": {rowsJson (lineageCases.map LineageCase.json)},\n" ++
  s!"  \"floorGraph\": \{\n    \"nodes\": {rowsJson (floorMemo.map verifiedNodeJson)}\n  },\n" ++
  s!"  \"citedAncestorRegression\": {rowsJson (citedRegressionCases.map CitedRegressionCase.json)},\n" ++
  s!"  \"servedAncestorDescent\": {rowsJson (servedDescentCases.map ServedDescentCase.json)},\n" ++
  s!"  \"documentFloors\": {rowsJson (documentFloorCases.map DocumentFloorCase.json)}\n" ++
  "}\n"

end Tearleads.Access.Vectors
