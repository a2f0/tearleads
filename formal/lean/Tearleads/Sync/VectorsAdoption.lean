import Tearleads.Sync.DocumentBirth
import Tearleads.Sync.DocumentLinkDelta
import Tearleads.Sync.ContainerAdoption

/-!
# Create-adoption vector cases and shared JSON serialization helpers

Shared by `Tearleads.Sync.Vectors` to emit `formal/lean/vectors/sync_adoption.json`.
-/

namespace Tearleads.Sync.Vectors

def jsonBool (b : Bool) : String :=
  if b then "true" else "false"

def jsonOptNat : Option Nat → String
  | none => "null"
  | some n => toString n

def jsonNatList (xs : List Nat) : String :=
  "[" ++ ",".intercalate (xs.map toString) ++ "]"

def rowsJson (rows : List String) : String :=
  "[\n    " ++ ",\n    ".intercalate rows ++ "\n  ]"

def docEntryJson (e : DocManifestEntry) : String :=
  let linked := match e.linkedContainerIds with
    | none => "null"
    | some xs => jsonNatList xs
  s!"\{\"orgId\":{e.orgId},\"epoch\":{e.epoch},\"isCreateEvent\":{jsonBool e.isCreateEvent}," ++
  s!"\"signerUserId\":{jsonOptNat e.signerUserId},\"linkedContainerIds\":{linked}}"

def containerBundleJson (b : ContainerBundle) : String :=
  s!"\{\"manifestHash\":{b.manifestHash},\"containerId\":{b.containerId},\"orgId\":{b.orgId}," ++
  s!"\"parentId\":{jsonOptNat b.parentId},\"systemSlot\":{jsonOptNat b.systemSlot}," ++
  s!"\"epoch\":{b.epoch},\"previousManifestHash\":{jsonOptNat b.previousManifestHash}," ++
  s!"\"isCreateEvent\":{jsonBool b.isCreateEvent},\"signerUserId\":{jsonOptNat b.signerUserId}}"

def lookupFromList (bundles : List ContainerBundle) (h : Nat) : Option ContainerBundle :=
  bundles.find? (fun b => b.manifestHash == h)

def mkBundle (mh cid org : Nat) (parent slot : Option Nat) (epoch : Nat)
    (prev : Option Nat) (isCreate : Bool) (signer : Option Nat) : ContainerBundle :=
  { manifestHash := mh, containerId := cid, orgId := org, parentId := parent,
    systemSlot := slot, epoch, previousManifestHash := prev,
    isCreateEvent := isCreate, signerUserId := signer }

structure DocBirthCase where
  label : String
  head : DocManifestEntry
  history : List DocManifestEntry
  expectedOrg : Nat
  currentTarget : Nat
  priorTargets : List Nat
  authorUser : Nat

private def docBirthEntry (org epoch : Nat) (isCreate : Bool) (signer : Option Nat)
    (linked : Option (List Nat)) : DocManifestEntry :=
  { orgId := org, epoch, isCreateEvent := isCreate, signerUserId := signer,
    linkedContainerIds := linked }

def docBirthCases : List DocBirthCase := [
  { label := "honest-current-target-epoch1",
    head := docBirthEntry 1 1 true (some 10) (some [100]),
    history := [], expectedOrg := 1, currentTarget := 100, priorTargets := [], authorUser := 10 },
  { label := "honest-current-after-peer-move-rekey",
    head := docBirthEntry 1 3 false (some 20) (some [200, 300]),
    history := [docBirthEntry 1 1 true (some 10) (some [100]),
                docBirthEntry 1 2 false (some 20) (some [200])],
    expectedOrg := 1, currentTarget := 100, priorTargets := [], authorUser := 10 },
  { label := "own-device-move-prior-target-adopts",
    head := docBirthEntry 1 2 false (some 20) (some [200]),
    history := [docBirthEntry 1 1 true (some 10) (some [100])],
    expectedOrg := 1, currentTarget := 150, priorTargets := [100, 120], authorUser := 10 },
  { label := "current-target-beats-prior-target",
    head := docBirthEntry 1 1 true (some 10) (some [100, 150]),
    history := [], expectedOrg := 1, currentTarget := 150, priorTargets := [100], authorUser := 10 },
  { label := "head-org-mismatch-foreign",
    head := docBirthEntry 2 1 true (some 10) (some [100]),
    history := [docBirthEntry 1 1 true (some 10) (some [100])],
    expectedOrg := 1, currentTarget := 100, priorTargets := [], authorUser := 10 },
  { label := "birth-org-mismatch-foreign",
    head := docBirthEntry 1 2 false (some 10) (some [100]),
    history := [docBirthEntry 2 1 true (some 10) (some [100])],
    expectedOrg := 1, currentTarget := 100, priorTargets := [], authorUser := 10 },
  { label := "foreign-signer-refused",
    head := docBirthEntry 1 1 true (some 99) (some [100]),
    history := [], expectedOrg := 1, currentTarget := 100, priorTargets := [], authorUser := 10 },
  { label := "unrequested-container-foreign",
    head := docBirthEntry 1 1 true (some 10) (some [999]),
    history := [], expectedOrg := 1, currentTarget := 100, priorTargets := [120], authorUser := 10 },
  { label := "missing-birth-manifest-foreign",
    head := docBirthEntry 1 2 false (some 10) (some [100]),
    history := [docBirthEntry 1 2 false (some 10) (some [100])],
    expectedOrg := 1, currentTarget := 100, priorTargets := [], authorUser := 10 },
  { label := "missing-linked-containers-foreign",
    head := docBirthEntry 1 1 true (some 10) none,
    history := [], expectedOrg := 1, currentTarget := 100, priorTargets := [], authorUser := 10 },
  { label := "missing-signer-adopts-on-verified-projection",
    head := docBirthEntry 1 1 true none (some [100]),
    history := [], expectedOrg := 1, currentTarget := 100, priorTargets := [], authorUser := 10 }
]

def docBirthCaseJson (c : DocBirthCase) : String :=
  let outcome := match classifyDocBirth c.head c.history c.expectedOrg c.currentTarget
      c.priorTargets c.authorUser with
    | .foreign => "{\"kind\":\"foreign\"}"
    | .currentTarget ids => s!"\{\"kind\":\"current_target\",\"birthLinked\":{jsonNatList ids}}"
    | .priorAttemptedTarget ids =>
      s!"\{\"kind\":\"prior_attempted_target\",\"birthLinked\":{jsonNatList ids}}"
  let hist := "[" ++ ",".intercalate (c.history.map docEntryJson) ++ "]"
  s!"\{\"label\":\"{c.label}\",\"head\":{docEntryJson c.head},\"history\":{hist}," ++
  s!"\"expectedOrg\":{c.expectedOrg},\"currentTarget\":{c.currentTarget}," ++
  s!"\"priorTargets\":{jsonNatList c.priorTargets},\"authorUser\":{c.authorUser}," ++
  s!"\"expect\":{outcome}}"

structure LinkDeltaCase where
  label : String
  birthLinked : List Nat
  serverLinked : List Nat
  desired : Nat

def linkDeltaCases : List LinkDeltaCase := [
  { label := "move-from-birth-preserves-peer-link",
    birthLinked := [1], serverLinked := [1, 9], desired := 2 },
  { label := "desired-already-linked-still-unlinks-birth",
    birthLinked := [1], serverLinked := [1, 2, 9], desired := 2 },
  { label := "already-at-desired-no-birth-left-noop",
    birthLinked := [1], serverLinked := [2, 9], desired := 2 },
  { label := "peer-already-unlinked-birth-link-only",
    birthLinked := [1], serverLinked := [9], desired := 2 },
  { label := "multi-birth-dedups-unlinks",
    birthLinked := [1, 1, 3], serverLinked := [1, 3, 8], desired := 2 },
  { label := "move-back-to-one-of-birth-links",
    birthLinked := [1, 3], serverLinked := [1, 3, 8], desired := 1 }
]

def linkDeltaCaseJson (c : LinkDeltaCase) : String :=
  let outcome := match planAdoptedLinkDelta c.birthLinked c.serverLinked c.desired with
    | none => "null"
    | some d =>
      s!"\{\"localLinks\":{jsonNatList d.localLinks}," ++
      s!"\"desiredAlreadyLinked\":{jsonBool d.desiredAlreadyLinked}," ++
      s!"\"unlinkIds\":{jsonNatList d.unlinkIds}}"
  s!"\{\"label\":\"{c.label}\",\"birthLinked\":{jsonNatList c.birthLinked}," ++
  s!"\"serverLinked\":{jsonNatList c.serverLinked},\"desired\":{c.desired},\"expect\":{outcome}}"

structure ContainerAdoptCase where
  label : String
  head : ContainerBundle
  history : List ContainerBundle
  expectedContainerId : Nat
  expectedOrg : Nat
  expectedParent : Nat
  expectedSigner : Nat
  expectedSlot : Option Nat

def containerAdoptCases : List ContainerAdoptCase := [
  { label := "honest-epoch1-child",
    head := mkBundle 10 50 1 (some 5) none 1 none true (some 10),
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "honest-peer-moved-and-rekeyed-epoch3",
    head := mkBundle 13 50 1 (some 8) none 3 (some 12) false (some 20),
    history := [mkBundle 12 50 1 (some 7) none 2 (some 11) false (some 20),
                mkBundle 11 50 1 (some 5) none 1 none true (some 10)],
    expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "foreign-signer-refused",
    head := mkBundle 10 50 1 (some 5) none 1 none true (some 99),
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "head-org-mismatch-foreign",
    head := mkBundle 10 50 2 (some 5) none 1 none true (some 10),
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "birth-org-mismatch-foreign",
    head := mkBundle 12 50 1 (some 6) none 2 (some 11) false (some 10),
    history := [mkBundle 11 50 2 (some 5) none 1 none true (some 10)],
    expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "slot-mismatch-foreign",
    head := mkBundle 10 50 1 (some 5) (some 7) 1 none true (some 10),
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := some 8 },
  { label := "root-container-refused",
    head := mkBundle 10 50 1 none none 1 none true (some 10),
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "slotted-birth-parent-mismatch-foreign",
    head := mkBundle 10 50 1 (some 6) (some 7) 1 none true (some 10),
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := some 7 },
  { label := "cyclic-lineage-revalidation-refused",
    head := mkBundle 12 50 1 (some 5) none 2 (some 11) false (some 10),
    history := [mkBundle 11 50 1 (some 5) none 1 (some 12) true (some 10)],
    expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "missing-predecessor-revalidation-refused",
    head := mkBundle 12 50 1 (some 5) none 2 (some 99) false (some 10),
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "non-epoch1-root-bundle-revalidation-refused",
    head := mkBundle 12 50 1 (some 5) none 2 none true (some 10),
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "head-container-id-mismatch-revalidation-refused",
    head := mkBundle 10 51 1 (some 5) none 1 none true (some 10),
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "pred-container-id-mismatch-revalidation-refused",
    head := mkBundle 12 50 1 (some 5) none 2 (some 11) false (some 10),
    history := [mkBundle 11 51 1 (some 5) none 1 none true (some 10)],
    expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none },
  { label := "missing-birth-signer-revalidation-refused",
    head := mkBundle 10 50 1 (some 5) none 1 none true none,
    history := [], expectedContainerId := 50, expectedOrg := 1, expectedParent := 5,
    expectedSigner := 10, expectedSlot := none }
]

def containerAdoptCaseJson (c : ContainerAdoptCase) : String :=
  let lookup := lookupFromList (c.head :: c.history)
  let outcome := match verifyContainerAdoptable 16 c.head lookup c.expectedContainerId
      c.expectedOrg c.expectedParent c.expectedSigner c.expectedSlot with
    | .ok (birthParent, headParent) =>
      s!"\{\"status\":\"ok\",\"birthParentId\":{birthParent},\"headParentId\":{headParent}}"
    | .error err => s!"\{\"status\":\"error\",\"code\":\"{err.code}\"}"
  let hist := "[" ++ ",".intercalate (c.history.map containerBundleJson) ++ "]"
  s!"\{\"label\":\"{c.label}\",\"head\":{containerBundleJson c.head},\"history\":{hist}," ++
  s!"\"expectedContainerId\":{c.expectedContainerId},\"expectedOrg\":{c.expectedOrg}," ++
  s!"\"expectedParent\":{c.expectedParent},\"expectedSigner\":{c.expectedSigner}," ++
  s!"\"expectedSlot\":{jsonOptNat c.expectedSlot},\"expect\":{outcome}}"

structure OwedMoveCase where
  label : String
  birthParent : Nat
  headParent : Nat
  desiredParent : Nat

def owedMoveCases : List OwedMoveCase := [
  { label := "same-as-birth-never-overrides-peer", birthParent := 1, headParent := 2, desiredParent := 1 },
  { label := "same-as-head-no-redundant-move", birthParent := 1, headParent := 2, desiredParent := 2 },
  { label := "third-folder-emits-owed-move", birthParent := 1, headParent := 2, desiredParent := 3 },
  { label := "unmoved-desired-matches-both", birthParent := 1, headParent := 1, desiredParent := 1 }
]

def owedMoveCaseJson (c : OwedMoveCase) : String :=
  let res := needsOwedContainerMove c.birthParent c.headParent c.desiredParent
  s!"\{\"label\":\"{c.label}\",\"birthParent\":{c.birthParent},\"headParent\":{c.headParent}," ++
  s!"\"desiredParent\":{c.desiredParent},\"expect\":{jsonBool res}}"

end Tearleads.Sync.Vectors
