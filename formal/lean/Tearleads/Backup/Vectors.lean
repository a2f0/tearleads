import Tearleads.Backup.Anchors
import Tearleads.Canonical.Ordering

/-!
# Backup security-anchor and canonical UTF-16 ordering vector export

Generates `formal/lean/vectors/backup_anchors.json`, replayed directly against
`tearleads-client`'s monotonic security-anchor merge functions and
`tearleads-core`'s canonical UTF-16 string comparator.
-/

namespace Tearleads.Backup.Vectors

open Tearleads.Canonical

structure AccessMergeCase where
  label : String
  /-- This device's own row, if it has one. -/
  current : Option AccessCheckpointRow
  restored : AccessCheckpointRow

def accessMergeCases : List AccessMergeCase := [
  { label := "same-epoch-same-hash",
    current := some { epoch := 4, manifestHash := 40 },
    restored := { epoch := 4, manifestHash := 40 } },
  { label := "same-epoch-equivocation",
    current := some { epoch := 4, manifestHash := 40 },
    restored := { epoch := 4, manifestHash := 41 } },
  { label := "file-is-further",
    current := some { epoch := 4, manifestHash := 40 },
    restored := { epoch := 7, manifestHash := 70 } },
  { label := "device-is-further",
    current := some { epoch := 7, manifestHash := 70 },
    restored := { epoch := 3, manifestHash := 30 } },
  { label := "only-the-file-has-one",
    current := none,
    restored := { epoch := 3, manifestHash := 30 } }
]

structure IdentityPinCase where
  label : String
  /-- This device's own row, if it has one. -/
  current : Option IdentityPinRow
  restored : IdentityPinRow

def identityPinCases : List IdentityPinCase := [
  { label := "observed-and-observed",
    current := some { keyFingerprint := 1, provenance := .observed },
    restored := { keyFingerprint := 1, provenance := .observed } },
  { label := "file-does-not-raise-observed-to-link",
    current := some { keyFingerprint := 1, provenance := .observed },
    restored := { keyFingerprint := 1, provenance := .link } },
  { label := "file-does-not-raise-link-to-self",
    current := some { keyFingerprint := 1, provenance := .link },
    restored := { keyFingerprint := 1, provenance := .self } },
  { label := "file-does-not-lower-self",
    current := some { keyFingerprint := 1, provenance := .self },
    restored := { keyFingerprint := 1, provenance := .observed } },
  { label := "file-does-not-lower-link",
    current := some { keyFingerprint := 1, provenance := .link },
    restored := { keyFingerprint := 1, provenance := .observed } },
  { label := "unknown-link-becomes-observed",
    current := none,
    restored := { keyFingerprint := 1, provenance := .link } },
  { label := "unknown-self-becomes-observed",
    current := none,
    restored := { keyFingerprint := 1, provenance := .self } },
  { label := "fingerprint-conflict-refused",
    current := some { keyFingerprint := 1, provenance := .self },
    restored := { keyFingerprint := 2, provenance := .self } },
  { label := "link-supersedes-conflicting-observed",
    current := some { keyFingerprint := 1, provenance := .link },
    restored := { keyFingerprint := 2, provenance := .observed } },
  { label := "self-supersedes-conflicting-observed",
    current := some { keyFingerprint := 1, provenance := .self },
    restored := { keyFingerprint := 2, provenance := .observed } },
  { label := "link-refuses-conflicting-link",
    current := some { keyFingerprint := 1, provenance := .link },
    restored := { keyFingerprint := 2, provenance := .link } },
  { label := "link-refuses-conflicting-self",
    current := some { keyFingerprint := 1, provenance := .link },
    restored := { keyFingerprint := 2, provenance := .self } },
  { label := "self-refuses-conflicting-link",
    current := some { keyFingerprint := 1, provenance := .self },
    restored := { keyFingerprint := 2, provenance := .link } },
  { label := "observed-refuses-conflicting-observed",
    current := some { keyFingerprint := 1, provenance := .observed },
    restored := { keyFingerprint := 2, provenance := .observed } },
  { label := "observed-refuses-conflicting-link",
    current := some { keyFingerprint := 1, provenance := .observed },
    restored := { keyFingerprint := 2, provenance := .link } },
  { label := "observed-refuses-conflicting-self",
    current := some { keyFingerprint := 1, provenance := .observed },
    restored := { keyFingerprint := 2, provenance := .self } }
]

structure PurgeCase where
  label : String
  current : PurgeCheckpointRow
  restored : PurgeCheckpointRow

def purgeCases : List PurgeCase := [
  { label := "identical-purge-merges",
    current := { orgId := 1, documentManifestHash := 10, purgeEventHash := 20 },
    restored := { orgId := 1, documentManifestHash := 10, purgeEventHash := 20 } },
  { label := "org-mismatch-conflicts",
    current := { orgId := 1, documentManifestHash := 10, purgeEventHash := 20 },
    restored := { orgId := 2, documentManifestHash := 10, purgeEventHash := 20 } },
  { label := "manifest-hash-mismatch-conflicts",
    current := { orgId := 1, documentManifestHash := 10, purgeEventHash := 20 },
    restored := { orgId := 1, documentManifestHash := 11, purgeEventHash := 20 } },
  { label := "purge-event-hash-mismatch-conflicts",
    current := { orgId := 1, documentManifestHash := 10, purgeEventHash := 20 },
    restored := { orgId := 1, documentManifestHash := 10, purgeEventHash := 21 } }
]

structure FounderCase where
  label : String
  current : FounderRow
  restored : FounderRow

def founderCases : List FounderCase := [
  { label := "identical-founder-merges",
    current := { userId := 1, signingKeyFingerprint := 10, genesisStateHash := 20 },
    restored := { userId := 1, signingKeyFingerprint := 10, genesisStateHash := 20 } },
  { label := "user-mismatch-conflicts",
    current := { userId := 1, signingKeyFingerprint := 10, genesisStateHash := 20 },
    restored := { userId := 2, signingKeyFingerprint := 10, genesisStateHash := 20 } },
  { label := "key-mismatch-conflicts",
    current := { userId := 1, signingKeyFingerprint := 10, genesisStateHash := 20 },
    restored := { userId := 1, signingKeyFingerprint := 11, genesisStateHash := 20 } },
  { label := "genesis-mismatch-conflicts",
    current := { userId := 1, signingKeyFingerprint := 10, genesisStateHash := 20 },
    restored := { userId := 1, signingKeyFingerprint := 10, genesisStateHash := 21 } }
]

structure OrderingCase where
  label : String
  leftScalar : Nat
  rightScalar : Nat

def orderingCases : List OrderingCase := [
  { label := "ascii-less", leftScalar := 0x41, rightScalar := 0x61 },
  { label := "ascii-equal", leftScalar := 0x7A, rightScalar := 0x7A },
  { label := "bmp-low-before-supplementary", leftScalar := 0xD7FF, rightScalar := 0x10000 },
  { label := "supplementary-before-bmp-high", leftScalar := 0x1F600, rightScalar := 0xE000 },
  { label := "bmp-high-after-max-supplementary", leftScalar := 0xFFFF, rightScalar := 0x10FFFF },
  { label := "supplementary-internal-order", leftScalar := 0x10000, rightScalar := 0x10FFFF }
]

def orderingName : Ordering → String
  | .lt => "lt"
  | .eq => "eq"
  | .gt => "gt"

def accessRowJson (row : AccessCheckpointRow) : String :=
  s!"\{\"epoch\":{row.epoch},\"manifestHash\":{row.manifestHash}}"

def optionalAccessRowJson : Option AccessCheckpointRow → String
  | some row => accessRowJson row
  | none => "null"

def accessCaseJson (c : AccessMergeCase) : String :=
  let outcome := match mergeAccessCheckpoint c.current c.restored with
    | .ok merged =>
      s!"\{\"status\":\"ok\",\"own\":{optionalAccessRowJson merged.own},\"fromFile\":{optionalAccessRowJson merged.fromFile}}"
    | .error err => s!"\{\"status\":\"error\",\"code\":\"{err.name}\"}"
  s!"\{\"label\":\"{c.label}\"," ++
  s!"\"current\":{optionalAccessRowJson c.current}," ++
  s!"\"restored\":{accessRowJson c.restored}," ++
  s!"\"expect\":{outcome}}"

def identityPinJson (row : IdentityPinRow) : String :=
  s!"\{\"keyFingerprint\":{row.keyFingerprint},\"provenance\":\"{row.provenance.name}\"}"

def identityPinCaseJson (c : IdentityPinCase) : String :=
  let outcome := match mergeIdentityPin c.current c.restored with
    | .ok row =>
      s!"\{\"status\":\"ok\",\"keyFingerprint\":{row.keyFingerprint},\"provenance\":\"{row.provenance.name}\"}"
    | .error err => s!"\{\"status\":\"error\",\"code\":\"{err.name}\"}"
  let current := match c.current with
    | some row => identityPinJson row
    | none => "null"
  s!"\{\"label\":\"{c.label}\"," ++
  s!"\"current\":{current}," ++
  s!"\"restored\":{identityPinJson c.restored}," ++
  s!"\"expect\":{outcome}}"

def purgeCaseJson (c : PurgeCase) : String :=
  let outcome := match mergePurgeCheckpoint c.current c.restored with
    | .ok _ => "\"ok\""
    | .error err => s!"\"{err.name}\""
  s!"\{\"label\":\"{c.label}\"," ++
  s!"\"current\":\{\"orgId\":{c.current.orgId},\"documentManifestHash\":{c.current.documentManifestHash},\"purgeEventHash\":{c.current.purgeEventHash}}," ++
  s!"\"restored\":\{\"orgId\":{c.restored.orgId},\"documentManifestHash\":{c.restored.documentManifestHash},\"purgeEventHash\":{c.restored.purgeEventHash}}," ++
  s!"\"expect\":{outcome}}"

def founderCaseJson (c : FounderCase) : String :=
  let outcome := match mergeFounder c.current c.restored with
    | .ok _ => "\"ok\""
    | .error err => s!"\"{err.name}\""
  s!"\{\"label\":\"{c.label}\"," ++
  s!"\"current\":\{\"userId\":{c.current.userId},\"signingKeyFingerprint\":{c.current.signingKeyFingerprint},\"genesisStateHash\":{c.current.genesisStateHash}}," ++
  s!"\"restored\":\{\"userId\":{c.restored.userId},\"signingKeyFingerprint\":{c.restored.signingKeyFingerprint},\"genesisStateHash\":{c.restored.genesisStateHash}}," ++
  s!"\"expect\":{outcome}}"

def orderingCaseJson (c : OrderingCase) : String :=
  let cmp := orderingName (compareScalarUtf16 c.leftScalar c.rightScalar)
  s!"\{\"label\":\"{c.label}\",\"leftScalar\":{c.leftScalar},\"rightScalar\":{c.rightScalar},\"expect\":\"{cmp}\"}"

def rowsJson (rows : List String) : String :=
  "[\n    " ++ ",\n    ".intercalate rows ++ "\n  ]"

def fixture : String :=
  "{\n" ++
  "  \"$generated\": \"Generated by scripts/protocol/generateProtocolProofVectors.ts " ++
  "from formal/lean (lake exe backup-anchor-vectors); do not edit.\",\n" ++
  s!"  \"lean\": \"{Lean.versionString}\",\n" ++
  s!"  \"accessCheckpoints\": {rowsJson (accessMergeCases.map accessCaseJson)},\n" ++
  s!"  \"identityPins\": {rowsJson (identityPinCases.map identityPinCaseJson)},\n" ++
  s!"  \"purgeCheckpoints\": {rowsJson (purgeCases.map purgeCaseJson)},\n" ++
  s!"  \"founders\": {rowsJson (founderCases.map founderCaseJson)},\n" ++
  s!"  \"canonicalOrdering\": {rowsJson (orderingCases.map orderingCaseJson)}\n" ++
  "}\n"

end Tearleads.Backup.Vectors
