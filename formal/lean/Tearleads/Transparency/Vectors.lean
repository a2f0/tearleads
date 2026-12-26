import Tearleads.Transparency.Generate
import Tearleads.Transparency.Theorems

/-!
# Vector export

Cases for `formal/lean/vectors/transparency.json`, which
`packages/core/crates/tearleads-core/src/transparency/lean_vectors.rs` replays
through the production generator and verifiers, and
`packages/crypto/src/keying/transparency/transparencyLeanVectors.test.ts`
through their TypeScript callers. Every digest is named by the leaf range it
is the root of, so each replay hashes the same ranges with the real domain
hashes and must reach the outcome the model records here.

Honest proofs cover every size pair through `maxHonestSize`; mutations of
them cover every pair through `maxMutationSize`.
-/

namespace Tearleads.Transparency.Vectors

def leafCount : Nat := 64
def maxHonestSize : Nat := 32
def maxMutationSize : Nat := 16

/-- A leaf no tree in the fixture contains. -/
def foreign : Range := ⟨leafCount - 1, 1⟩

/-- The same-sized range one leaf to the right: a different digest. -/
def shifted (range : Range) : Range := ⟨range.lo + 1, range.size⟩

structure ConsistencyCase where
  label : String
  previousTreeSize : Nat
  previousRoot : Range
  treeSize : Nat
  root : Range
  nodes : List Range

def ConsistencyCase.outcome (c : ConsistencyCase) : Outcome :=
  verifyConsistency c.previousTreeSize (c.previousRoot.digest vectorLeaf)
    c.treeSize (c.root.digest vectorLeaf) (c.nodes.map (Range.digest vectorLeaf))

structure InclusionCase where
  label : String
  leaf : Nat
  leafIndex : Nat
  treeSize : Nat
  root : Range
  auditPath : List Range

def InclusionCase.outcome (c : InclusionCase) : Outcome :=
  verifyInclusion (.leaf (vectorLeaf c.leaf)) c.leafIndex c.treeSize
    (c.root.digest vectorLeaf) (c.auditPath.map (Range.digest vectorLeaf))

def replaceAt (ranges : List Range) (index : Nat) : List Range :=
  ranges.modify index shifted

def swapFirstPair : List Range → List Range
  | first :: second :: rest => second :: first :: rest
  | ranges => ranges

def consistencyMutations (honest : ConsistencyCase) : List ConsistencyCase :=
  let nodes := honest.nodes
  let replaced := (List.range nodes.length).map fun index =>
    { honest with label := s!"replaced-node-{index}", nodes := replaceAt nodes index }
  [{ honest with label := "appended-node", nodes := nodes ++ [foreign] }] ++
  (if nodes.isEmpty then []
   else [{ honest with label := "dropped-first-node", nodes := nodes.tail },
         { honest with label := "dropped-last-node", nodes := nodes.dropLast }]) ++
  replaced ++
  (if nodes.length < 2 then []
   else [{ honest with label := "swapped-first-pair", nodes := swapFirstPair nodes }]) ++
  (if honest.previousTreeSize = 0 then []
   else [{ honest with label := "shifted-previous-root",
                       previousRoot := shifted honest.previousRoot }]) ++
  -- The empty tree is a prefix of every tree, so from size 0 any current
  -- root is accepted; the case pins that rule rather than a refusal.
  (if honest.treeSize = 0 then []
   else [{ honest with
           label := if honest.previousTreeSize = 0 then "empty-prefix-any-root"
             else "shifted-root"
           root := shifted honest.root }]) ++
  (if honest.previousTreeSize = honest.treeSize then []
   else [{ honest with
           label := "rollback"
           previousTreeSize := honest.treeSize
           previousRoot := honest.root
           treeSize := honest.previousTreeSize
           root := honest.previousRoot }])

def consistencyCases : List ConsistencyCase :=
  (List.range (maxHonestSize + 1)).flatMap fun size =>
    (List.range (size + 1)).flatMap fun previous =>
      let honest : ConsistencyCase := {
        label := "honest"
        previousTreeSize := previous
        previousRoot := ⟨0, previous⟩
        treeSize := size
        root := ⟨0, size⟩
        nodes := consistencyPath previous size
      }
      honest :: (if size ≤ maxMutationSize then consistencyMutations honest else [])

def inclusionMutations (honest : InclusionCase) : List InclusionCase :=
  let path := honest.auditPath
  let size := honest.treeSize
  let replaced := (List.range path.length).map fun index =>
    { honest with label := s!"replaced-node-{index}", auditPath := replaceAt path index }
  [{ honest with label := "foreign-leaf", leaf := foreign.lo },
   { honest with label := "appended-node", auditPath := path ++ [foreign] },
   { honest with label := "index-out-of-bounds", leafIndex := size }] ++
  (if size < 2 then []
   else [{ honest with label := "neighbor-leaf", leaf := (honest.leaf + 1) % size },
         { honest with label := "neighbor-index", leafIndex := (honest.leafIndex + 1) % size }]) ++
  (if path.isEmpty then []
   else [{ honest with label := "dropped-last-node", auditPath := path.dropLast }]) ++
  replaced

def inclusionCases : List InclusionCase :=
  (List.range (maxHonestSize + 1)).flatMap fun size =>
    (List.range size).flatMap fun index =>
      let honest : InclusionCase := {
        label := "honest"
        leaf := index
        leafIndex := index
        treeSize := size
        root := ⟨0, size⟩
        auditPath := inclusionPath size index
      }
      honest :: (if size ≤ maxMutationSize then inclusionMutations honest else [])

def rangeJson (range : Range) : String := s!"[{range.lo},{range.size}]"

def rangesJson (ranges : List Range) : String :=
  "[" ++ ",".intercalate (ranges.map rangeJson) ++ "]"

def ConsistencyCase.json (c : ConsistencyCase) : String :=
  s!"\{\"label\":\"{c.label}\",\"previousTreeSize\":{c.previousTreeSize}," ++
  s!"\"previousRoot\":{rangeJson c.previousRoot},\"treeSize\":{c.treeSize}," ++
  s!"\"root\":{rangeJson c.root},\"nodes\":{rangesJson c.nodes}," ++
  s!"\"expect\":\"{c.outcome.name}\"}"

def InclusionCase.json (c : InclusionCase) : String :=
  s!"\{\"label\":\"{c.label}\",\"leaf\":{c.leaf},\"leafIndex\":{c.leafIndex}," ++
  s!"\"treeSize\":{c.treeSize},\"root\":{rangeJson c.root}," ++
  s!"\"auditPath\":{rangesJson c.auditPath},\"expect\":\"{c.outcome.name}\"}"

structure CheckpointConsistencyCase where
  label : String
  previousLogId : Nat
  previousTreeSize : Nat
  previousRoot : Range
  currentLogId : Nat
  currentTreeSize : Nat
  currentRoot : Range
  proofPreviousTreeSize : Nat
  proofTreeSize : Nat
  nodes : List Range

def CheckpointConsistencyCase.outcome (c : CheckpointConsistencyCase) : Outcome :=
  verifyConsistencyCheckpoints
    { logId := c.previousLogId
      treeSize := c.previousTreeSize
      rootDigest := c.previousRoot.digest vectorLeaf }
    { logId := c.currentLogId
      treeSize := c.currentTreeSize
      rootDigest := c.currentRoot.digest vectorLeaf }
    { previousTreeSize := c.proofPreviousTreeSize
      treeSize := c.proofTreeSize
      nodes := c.nodes.map (Range.digest vectorLeaf) }

def CheckpointConsistencyCase.json (c : CheckpointConsistencyCase) : String :=
  s!"\{\"label\":\"{c.label}\",\"previousLogId\":{c.previousLogId}," ++
  s!"\"previousTreeSize\":{c.previousTreeSize}," ++
  s!"\"previousRoot\":{rangeJson c.previousRoot}," ++
  s!"\"currentLogId\":{c.currentLogId}," ++
  s!"\"currentTreeSize\":{c.currentTreeSize}," ++
  s!"\"currentRoot\":{rangeJson c.currentRoot}," ++
  s!"\"proofPreviousTreeSize\":{c.proofPreviousTreeSize}," ++
  s!"\"proofTreeSize\":{c.proofTreeSize}," ++
  s!"\"nodes\":{rangesJson c.nodes}," ++
  s!"\"expect\":\"{c.outcome.name}\"}"

structure CheckpointInclusionCase where
  label : String
  logId : Nat
  checkpointTreeSize : Nat
  root : Range
  leaf : Nat
  leafIndex : Nat
  proofTreeSize : Nat
  auditPath : List Range

def CheckpointInclusionCase.outcome (c : CheckpointInclusionCase) : Outcome :=
  verifyInclusionCheckpoint
    (.leaf (vectorLeaf c.leaf))
    { logId := c.logId
      treeSize := c.checkpointTreeSize
      rootDigest := c.root.digest vectorLeaf }
    { treeSize := c.proofTreeSize
      leafIndex := c.leafIndex
      auditPath := c.auditPath.map (Range.digest vectorLeaf) }

def CheckpointInclusionCase.json (c : CheckpointInclusionCase) : String :=
  s!"\{\"label\":\"{c.label}\",\"logId\":{c.logId}," ++
  s!"\"checkpointTreeSize\":{c.checkpointTreeSize}," ++
  s!"\"root\":{rangeJson c.root}," ++
  s!"\"leaf\":{c.leaf},\"leafIndex\":{c.leafIndex}," ++
  s!"\"proofTreeSize\":{c.proofTreeSize}," ++
  s!"\"auditPath\":{rangesJson c.auditPath}," ++
  s!"\"expect\":\"{c.outcome.name}\"}"

def checkpointConsistencyCases : List CheckpointConsistencyCase :=
  let path56 := consistencyPath 5 6
  [ { label := "honest-empty-to-empty"
      previousLogId := 0, previousTreeSize := 0, previousRoot := ⟨0, 0⟩
      currentLogId := 0, currentTreeSize := 0, currentRoot := ⟨0, 0⟩
      proofPreviousTreeSize := 0, proofTreeSize := 0, nodes := [] },
    { label := "honest-empty-to-growth"
      previousLogId := 0, previousTreeSize := 0, previousRoot := ⟨0, 0⟩
      currentLogId := 0, currentTreeSize := 5, currentRoot := ⟨0, 5⟩
      proofPreviousTreeSize := 0, proofTreeSize := 5, nodes := [] },
    { label := "honest-same-size"
      previousLogId := 1, previousTreeSize := 5, previousRoot := ⟨0, 5⟩
      currentLogId := 1, currentTreeSize := 5, currentRoot := ⟨0, 5⟩
      proofPreviousTreeSize := 5, proofTreeSize := 5, nodes := [] },
    { label := "honest-growth-5-to-6"
      previousLogId := 0, previousTreeSize := 5, previousRoot := ⟨0, 5⟩
      currentLogId := 0, currentTreeSize := 6, currentRoot := ⟨0, 6⟩
      proofPreviousTreeSize := 5, proofTreeSize := 6, nodes := path56 },
    { label := "log-id-mismatch"
      previousLogId := 0, previousTreeSize := 5, previousRoot := ⟨0, 5⟩
      currentLogId := 1, currentTreeSize := 6, currentRoot := ⟨0, 6⟩
      proofPreviousTreeSize := 5, proofTreeSize := 6, nodes := path56 },
    { label := "log-id-mismatch-precedes-rollback"
      previousLogId := 0, previousTreeSize := 6, previousRoot := ⟨0, 6⟩
      currentLogId := 1, currentTreeSize := 5, currentRoot := ⟨0, 5⟩
      proofPreviousTreeSize := 6, proofTreeSize := 5, nodes := [] },
    { label := "log-id-mismatch-precedes-equivocation"
      previousLogId := 0, previousTreeSize := 5, previousRoot := ⟨0, 5⟩
      currentLogId := 1, currentTreeSize := 5, currentRoot := ⟨1, 5⟩
      proofPreviousTreeSize := 5, proofTreeSize := 5, nodes := [] },
    { label := "previous-size-mismatch"
      previousLogId := 0, previousTreeSize := 5, previousRoot := ⟨0, 5⟩
      currentLogId := 0, currentTreeSize := 6, currentRoot := ⟨0, 6⟩
      proofPreviousTreeSize := 4, proofTreeSize := 6, nodes := path56 },
    { label := "previous-size-mismatch-precedes-rollback"
      previousLogId := 0, previousTreeSize := 6, previousRoot := ⟨0, 6⟩
      currentLogId := 0, currentTreeSize := 5, currentRoot := ⟨0, 5⟩
      proofPreviousTreeSize := 4, proofTreeSize := 5, nodes := [] },
    { label := "tree-size-mismatch"
      previousLogId := 0, previousTreeSize := 5, previousRoot := ⟨0, 5⟩
      currentLogId := 0, currentTreeSize := 6, currentRoot := ⟨0, 6⟩
      proofPreviousTreeSize := 5, proofTreeSize := 7, nodes := path56 },
    { label := "tree-size-mismatch-precedes-rollback"
      previousLogId := 0, previousTreeSize := 6, previousRoot := ⟨0, 6⟩
      currentLogId := 0, currentTreeSize := 5, currentRoot := ⟨0, 5⟩
      proofPreviousTreeSize := 6, proofTreeSize := 7, nodes := [] },
    { label := "rollback-matching-checkpoints"
      previousLogId := 0, previousTreeSize := 6, previousRoot := ⟨0, 6⟩
      currentLogId := 0, currentTreeSize := 5, currentRoot := ⟨0, 5⟩
      proofPreviousTreeSize := 6, proofTreeSize := 5, nodes := [] },
    { label := "equivocation-matching-checkpoints"
      previousLogId := 0, previousTreeSize := 5, previousRoot := ⟨0, 5⟩
      currentLogId := 0, currentTreeSize := 5, currentRoot := ⟨1, 5⟩
      proofPreviousTreeSize := 5, proofTreeSize := 5, nodes := [] },
    { label := "empty-proof-non-empty-nodes"
      previousLogId := 0, previousTreeSize := 0, previousRoot := ⟨0, 0⟩
      currentLogId := 0, currentTreeSize := 5, currentRoot := ⟨0, 5⟩
      proofPreviousTreeSize := 0, proofTreeSize := 5, nodes := [foreign] },
    { label := "empty-checkpoint-wrong-root"
      previousLogId := 0, previousTreeSize := 0, previousRoot := ⟨0, 1⟩
      currentLogId := 0, currentTreeSize := 5, currentRoot := ⟨0, 5⟩
      proofPreviousTreeSize := 0, proofTreeSize := 5, nodes := [] } ]

/-- Shared inclusion checkpoint vectors keep `proofTreeSize ≥ 1` plus `(0, 0)`,
because TypeScript input normalization rejects `proof.treeSize = 0` with
`invalid_shape` before calling Rust. -/
def checkpointInclusionCases : List CheckpointInclusionCase :=
  let path63 := inclusionPath 6 3
  let path53 := inclusionPath 5 3
  [ { label := "honest-log-0"
      logId := 0, checkpointTreeSize := 6, root := ⟨0, 6⟩
      leaf := 3, leafIndex := 3, proofTreeSize := 6, auditPath := path63 },
    { label := "honest-different-log-id"
      logId := 7, checkpointTreeSize := 6, root := ⟨0, 6⟩
      leaf := 3, leafIndex := 3, proofTreeSize := 6, auditPath := path63 },
    { label := "proof-size-larger-than-checkpoint"
      logId := 0, checkpointTreeSize := 5, root := ⟨0, 5⟩
      leaf := 3, leafIndex := 3, proofTreeSize := 6, auditPath := path63 },
    { label := "proof-size-smaller-than-checkpoint"
      logId := 0, checkpointTreeSize := 6, root := ⟨0, 6⟩
      leaf := 3, leafIndex := 3, proofTreeSize := 5, auditPath := path53 },
    { label := "size-mismatch-precedes-out-of-bounds"
      logId := 0, checkpointTreeSize := 5, root := ⟨0, 5⟩
      leaf := 0, leafIndex := 9, proofTreeSize := 6, auditPath := [] },
    { label := "size-mismatch-empty-checkpoint-nonzero-proof"
      logId := 0, checkpointTreeSize := 0, root := ⟨0, 0⟩
      leaf := 0, leafIndex := 0, proofTreeSize := 1, auditPath := [] },
    { label := "empty-checkpoint-and-empty-proof"
      logId := 0, checkpointTreeSize := 0, root := ⟨0, 0⟩
      leaf := 0, leafIndex := 0, proofTreeSize := 0, auditPath := [] },
    { label := "index-out-of-bounds-matching-size"
      logId := 0, checkpointTreeSize := 6, root := ⟨0, 6⟩
      leaf := 0, leafIndex := 6, proofTreeSize := 6, auditPath := [] },
    { label := "wrong-leaf-matching-size"
      logId := 0, checkpointTreeSize := 6, root := ⟨0, 6⟩
      leaf := foreign.lo, leafIndex := 3, proofTreeSize := 6, auditPath := path63 } ]

def rowsJson (rows : List String) : String :=
  "[\n    " ++ ",\n    ".intercalate rows ++ "\n  ]"

def fixture : String :=
  "{\n" ++
  "  \"$generated\": \"Generated by scripts/protocol/generateProtocolProofVectors.ts " ++
  "from formal/lean (lake exe transparency-vectors); do not edit.\",\n" ++
  s!"  \"lean\": \"{Lean.versionString}\",\n" ++
  s!"  \"bounds\": \{\"leafCount\": {leafCount}, \"maxHonestSize\": {maxHonestSize}, " ++
  s!"\"maxMutationSize\": {maxMutationSize}},\n" ++
  s!"  \"consistency\": {rowsJson (consistencyCases.map ConsistencyCase.json)},\n" ++
  s!"  \"inclusion\": {rowsJson (inclusionCases.map InclusionCase.json)},\n" ++
  s!"  \"checkpointConsistency\": {rowsJson (checkpointConsistencyCases.map CheckpointConsistencyCase.json)},\n" ++
  s!"  \"checkpointInclusion\": {rowsJson (checkpointInclusionCases.map CheckpointInclusionCase.json)}\n" ++
  "}\n"

end Tearleads.Transparency.Vectors
