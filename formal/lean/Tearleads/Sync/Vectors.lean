import Tearleads.Sync.SystemSlotFold
import Tearleads.Sync.VectorsAdoption

/-!
# Sync create-adoption and system-slot fold vector export

Generates `formal/lean/vectors/sync_adoption.json`, replayed directly against
`tearleads-engine`'s pure create-adoption, link-delta, reconciliation-target,
system-slot fold, and Contacts slot selection functions under `cargo test`.
-/

namespace Tearleads.Sync.Vectors

private def localContainerRowJson (r : LocalContainerRow) : String :=
  s!"\{\"id\":{r.id},\"parentId\":{jsonOptNat r.parentId},\"orgId\":{jsonOptNat r.orgId}," ++
  s!"\"systemSlot\":{jsonOptNat r.systemSlot}," ++
  s!"\"hasServerCreatedAt\":{jsonBool r.hasServerCreatedAt}," ++
  s!"\"hasMetadataDoc\":{jsonBool r.hasMetadataDoc}}"

structure ReconcileTargetCase where
  label : String
  kind : String
  path : List ContainerBundle
  history : List ContainerBundle
  expectedContainerId : Nat
  expectedRootId : Nat
  expectedOrgId : Nat
  expectedSlot : Option Nat
  sessionUserId : Nat

private def honestRoot (signer : Nat) : ContainerBundle :=
  mkBundle 1 100 1 none none 1 none true (some signer)

private def honestSys (signer : Nat) (parent slot : Nat) : ContainerBundle :=
  mkBundle 2 200 1 (some parent) (some slot) 1 none true (some signer)

def reconcileTargetCases : List ReconcileTargetCase := [
  { label := "root-honest-epoch2-chain", kind := "root",
    path := [mkBundle 2 100 1 none none 2 (some 1) false (some 20)],
    history := [honestRoot 10],
    expectedContainerId := 100, expectedRootId := 100, expectedOrgId := 1,
    expectedSlot := none, sessionUserId := 10 },
  { label := "root-foreign-creator", kind := "root",
    path := [honestRoot 99], history := [],
    expectedContainerId := 100, expectedRootId := 100, expectedOrgId := 1,
    expectedSlot := none, sessionUserId := 10 },
  { label := "root-with-parent-refused", kind := "root",
    path := [mkBundle 1 100 1 (some 99) none 1 none true (some 10)], history := [],
    expectedContainerId := 100, expectedRootId := 100, expectedOrgId := 1,
    expectedSlot := none, sessionUserId := 10 },
  { label := "root-with-slot-refused", kind := "root",
    path := [mkBundle 1 100 1 none (some 7) 1 none true (some 10)], history := [],
    expectedContainerId := 100, expectedRootId := 100, expectedOrgId := 1,
    expectedSlot := none, sessionUserId := 10 },
  { label := "system-honest-2level", kind := "system",
    path := [honestRoot 10, honestSys 10 100 7], history := [],
    expectedContainerId := 200, expectedRootId := 100, expectedOrgId := 1,
    expectedSlot := some 7, sessionUserId := 10 },
  { label := "system-foreign-root-refused", kind := "system",
    path := [honestRoot 99, honestSys 10 100 7], history := [],
    expectedContainerId := 200, expectedRootId := 100, expectedOrgId := 1,
    expectedSlot := some 7, sessionUserId := 10 },
  { label := "system-foreign-leaf-refused", kind := "system",
    path := [honestRoot 10, honestSys 99 100 7], history := [],
    expectedContainerId := 200, expectedRootId := 100, expectedOrgId := 1,
    expectedSlot := some 7, sessionUserId := 10 },
  { label := "system-wrong-slot-refused", kind := "system",
    path := [honestRoot 10, honestSys 10 100 8], history := [],
    expectedContainerId := 200, expectedRootId := 100, expectedOrgId := 1,
    expectedSlot := some 7, sessionUserId := 10 },
  { label := "system-wrong-parent-refused", kind := "system",
    path := [honestRoot 10, honestSys 10 101 7], history := [],
    expectedContainerId := 200, expectedRootId := 100, expectedOrgId := 1,
    expectedSlot := some 7, sessionUserId := 10 }
]

def reconcileTargetCaseJson (c : ReconcileTargetCase) : String :=
  let lookup := lookupFromList (c.path ++ c.history)
  let ok := if c.kind == "root" then
      verifyRootTarget 16 c.path lookup c.expectedRootId c.expectedOrgId c.sessionUserId
    else
      verifySystemTarget 16 c.path lookup c.expectedContainerId c.expectedRootId c.expectedOrgId
        (c.expectedSlot.getD 0) c.sessionUserId
  let pathJson := "[" ++ ",".intercalate (c.path.map containerBundleJson) ++ "]"
  let histJson := "[" ++ ",".intercalate (c.history.map containerBundleJson) ++ "]"
  s!"\{\"label\":\"{c.label}\",\"kind\":\"{c.kind}\",\"path\":{pathJson},\"history\":{histJson}," ++
  s!"\"expectedContainerId\":{c.expectedContainerId},\"expectedRootId\":{c.expectedRootId}," ++
  s!"\"expectedOrgId\":{c.expectedOrgId},\"expectedSlot\":{jsonOptNat c.expectedSlot}," ++
  s!"\"sessionUserId\":{c.sessionUserId},\"expect\":{jsonBool ok}}"

structure FoldableCase where
  label : String
  localRow : LocalContainerRow
  remoteSysId : Nat
  remoteRootId : Nat
  remoteOrgId : Nat
  expectedSlot : Nat

def foldableCases : List FoldableCase := [
  { label := "kept-root-preauth-copy-folds",
    localRow := { id := 1, parentId := some 100, orgId := none, systemSlot := some 7,
                  hasServerCreatedAt := false, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "missing-root-preauth-copy-folds",
    localRow := { id := 1, parentId := some 999, orgId := none, systemSlot := some 7,
                  hasServerCreatedAt := false, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "separate-local-root-preauth-copy-folds",
    localRow := { id := 1, parentId := some 50, orgId := none, systemSlot := some 7,
                  hasServerCreatedAt := false, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "same-org-under-root-folds",
    localRow := { id := 1, parentId := some 100, orgId := some 1, systemSlot := some 7,
                  hasServerCreatedAt := false, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "self-id-never-folds",
    localRow := { id := 2, parentId := some 100, orgId := none, systemSlot := some 7,
                  hasServerCreatedAt := false, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "server-created-at-never-folds",
    localRow := { id := 1, parentId := some 100, orgId := some 1, systemSlot := some 7,
                  hasServerCreatedAt := true, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "metadata-doc-never-folds",
    localRow := { id := 1, parentId := some 100, orgId := some 1, systemSlot := some 7,
                  hasServerCreatedAt := false, hasMetadataDoc := true },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "wrong-slot-never-folds",
    localRow := { id := 1, parentId := some 100, orgId := none, systemSlot := some 9,
                  hasServerCreatedAt := false, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "null-slot-never-folds",
    localRow := { id := 1, parentId := some 100, orgId := none, systemSlot := none,
                  hasServerCreatedAt := false, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "other-org-never-folds",
    localRow := { id := 1, parentId := some 100, orgId := some 2, systemSlot := some 7,
                  hasServerCreatedAt := false, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 },
  { label := "same-org-subfolder-never-folds",
    localRow := { id := 1, parentId := some 300, orgId := some 1, systemSlot := some 7,
                  hasServerCreatedAt := false, hasMetadataDoc := false },
    remoteSysId := 2, remoteRootId := 100, remoteOrgId := 1, expectedSlot := 7 }
]

def foldableCaseJson (c : FoldableCase) : String :=
  let ok := isFoldableLocalSystemCopy c.localRow c.remoteSysId c.remoteRootId c.remoteOrgId
    c.expectedSlot
  s!"\{\"label\":\"{c.label}\",\"local\":{localContainerRowJson c.localRow}," ++
  s!"\"remoteSysId\":{c.remoteSysId},\"remoteRootId\":{c.remoteRootId}," ++
  s!"\"remoteOrgId\":{c.remoteOrgId},\"expectedSlot\":{c.expectedSlot},\"expect\":{jsonBool ok}}"

structure OnlineKeyCase where
  label : String
  keyLen : Nat

def onlineKeyCases : List OnlineKeyCase := [
  { label := "online-key-valid-3168", keyLen := 3168 },
  { label := "online-key-empty-refused", keyLen := 0 },
  { label := "online-key-short-refused", keyLen := 32 }
]

def onlineKeyCaseJson (c : OnlineKeyCase) : String :=
  s!"\{\"label\":\"{c.label}\",\"keyLen\":{c.keyLen}," ++
  s!"\"expect\":{jsonBool (validateOnlineContactsKeyLen c.keyLen)}}"

structure ContactsSelectCase where
  label : String
  children : List LocalContainerRow
  v1Slot : Nat
  v2Slot : Option Nat

private def childWithSlot (id : Nat) (slot : Option Nat) : LocalContainerRow :=
  { id, parentId := some 100, orgId := some 1, systemSlot := slot,
    hasServerCreatedAt := true, hasMetadataDoc := true }

def contactsSelectCases : List ContactsSelectCase := [
  { label := "existing-prefers-v2-over-v1",
    children := [childWithSlot 11 (some 1), childWithSlot 10 (some 2)],
    v1Slot := 1, v2Slot := some 2 },
  { label := "existing-falls-back-to-v1-when-no-v2",
    children := [childWithSlot 10 none, childWithSlot 11 (some 1)],
    v1Slot := 1, v2Slot := some 2 },
  { label := "existing-none-when-neither",
    children := [childWithSlot 10 none, childWithSlot 13 (some 9)],
    v1Slot := 1, v2Slot := some 2 }
]

def contactsSelectCaseJson (c : ContactsSelectCase) : String :=
  let kids := "[" ++ ",".intercalate (c.children.map localContainerRowJson) ++ "]"
  let selected := selectContactsExisting c.children c.v1Slot c.v2Slot
  s!"\{\"label\":\"{c.label}\",\"children\":{kids},\"v1Slot\":{c.v1Slot}," ++
  s!"\"v2Slot\":{jsonOptNat c.v2Slot},\"expect\":{jsonOptNat selected}}"

def fixture : String :=
  "{\n" ++
  "  \"$generated\": \"Generated by scripts/protocol/generateProtocolProofVectors.ts " ++
  "from formal/lean (lake exe sync-adoption-vectors); do not edit.\",\n" ++
  s!"  \"lean\": \"{Lean.versionString}\",\n" ++
  s!"  \"docBirthMatch\": {rowsJson (docBirthCases.map docBirthCaseJson)},\n" ++
  s!"  \"docAdoptedLinkDelta\": {rowsJson (linkDeltaCases.map linkDeltaCaseJson)},\n" ++
  s!"  \"containerAdoption\": {rowsJson (containerAdoptCases.map containerAdoptCaseJson)},\n" ++
  s!"  \"containerOwedMove\": {rowsJson (owedMoveCases.map owedMoveCaseJson)},\n" ++
  s!"  \"reconciliationTargets\": {rowsJson (reconcileTargetCases.map reconcileTargetCaseJson)},\n" ++
  s!"  \"systemSlotFoldable\": {rowsJson (foldableCases.map foldableCaseJson)},\n" ++
  s!"  \"onlineContactsKey\": {rowsJson (onlineKeyCases.map onlineKeyCaseJson)},\n" ++
  s!"  \"contactsSlotSelection\": {rowsJson (contactsSelectCases.map contactsSelectCaseJson)}\n" ++
  "}\n"

end Tearleads.Sync.Vectors
