# Single-document Trash purge placement

[`TrashPurgePlacement.tla`](./TrashPurgePlacement.tla) models single-document
"Delete forever" started from an Explorer Trash context menu while another
device restores the note from Trash, moves it to another Trash or sibling
folder, multi-links it into a live folder, or moves an enclosing subfolder out
of Trash. It separates the folder and Trash bound to the context menu from
hydrated local state, the verified signed head, the pre-submit local check, and
the server's locked commit checks, and reproduces the open #4105 Trash-purge
race when `BindMenuFolder` and `BindMenuTrash` are disabled.

| Model action or predicate | Production seam |
| --- | --- |
| `ClickDeleteForever`, `BindMenuFolder`, `BindMenuTrash` | [`useExplorerDocumentTrashActions`](../../../packages/app/src/mini-apps/explorer/hooks/useExplorerContainerTrashActions.ts) rechecks Trash ancestry and calls [`usePurgeDocumentAction`](../../../packages/app/src/mini-apps/explorer/hooks/useSelectedDocumentActions.ts), which verifies the folder via `resolveExplorerActionDocument` and drops it when building `PurgeDocumentInput` for [`purgeEngineDocument`](../../../packages/client-sdk/src/engine-workflows/containers/engineDocumentLinks.ts); [`purge_document_core`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_document_purge.rs) then calls [`ExpectedPurgePlacement.document`](../../../packages/core/crates/tearleads-engine/src/sync/purge_placement.rs) with `enclosing_trash`. Widening `PurgeDocumentInput` and pinning the menu's folder and Trash root is the required fix for #4105 |
| `SyncHydrate` | [`store_links_of_head`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_purge.rs) updates SQLite's local link rows from verified remote heads and [`upsert_hydrated_container_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/containers_apply.rs) updates container parent edges from hydrated container listings before `ExpectedPurgePlacement.document` reads SQLite |
| `ListingHideOrLocalMove` | [`hold_listed_tombstones`](../../../packages/core/crates/tearleads-engine/src/sync/held_placements_listing.rs) hides a document in a folder or a local user move relinks it out of Trash before submission |
| `FetchHead` | [`DefaultSyncLaneExecutor.purge_document`](../../../packages/core/crates/tearleads-engine/src/sync/executor_workflows.rs) fetches and verifies the document's current signed writer projection before signing |
| `SignAndSubmit`, `RecheckShownBeforeSubmit`, `CheckSignedHeadPlacement` | `DefaultSyncLaneExecutor.purge_document` calls [`ExpectedPurgePlacement.of_document_at`](../../../packages/core/crates/tearleads-engine/src/sync/purge_placement.rs) right before submission, and [`submit_and_commit_document_purge`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_purge.rs) checks [`ExpectedPurgePlacement.split_links`](../../../packages/core/crates/tearleads-engine/src/sync/purge_placement.rs) so no purge is signed unless the sole signed link still lies inside the expected folder and signed Trash |
| `ServerCommit`, `ServerChecksExactHead`, `RequireSoleContainer` | [`runPurgeDocumentWorkflow`](../../../packages/api/src/workflows/documents/mutations/purgeDocument.ts) locks the organization and document heads, enforces sole-container cardinality via `resolveSolePurgeContainerId`, and verifies exact document and container-path manifest heads via [`verifyDocumentPurgeRequest`](../../../packages/api/src/workflows/documents/mutations/shared/purgeVerification.ts) and [`verify_document_purge_event`](../../../packages/core/crates/tearleads-core/src/keying/document/access/purge.rs) |

## Open protocol requirement (#4105)

`BindMenuFolder = TRUE` and `BindMenuTrash = TRUE` specify the protocol fix
required to close the open #4105 "Delete forever" vs. Trash-restore race.
When the user clicks "Delete forever",
[`useExplorerDocumentTrashActions`](../../../packages/app/src/mini-apps/explorer/hooks/useExplorerContainerTrashActions.ts)
checks that the menu folder is under Trash in React state, and
[`usePurgeDocumentAction`](../../../packages/app/src/mini-apps/explorer/hooks/useSelectedDocumentActions.ts)
re-queries the document in that folder via `resolveExplorerActionDocument`
(refusing if hydration already moved the document before the click). However,
[`PurgeDocumentInput`](../../../packages/client-sdk/src/client/containerContents/types.ts)
carries only `note`, so `usePurgeDocumentAction` drops `sourceContainerId` and
the resolved Trash container ID before calling
[`purgeEngineDocument`](../../../packages/client-sdk/src/engine-workflows/containers/engineDocumentLinks.ts)
and
[`purge_document_core`](../../../packages/core/crates/tearleads-engine-wasm/src/commands_document_purge.rs).
If background sync hydrates a remote restore of the note (or moves its
enclosing Trash subfolder `sub` out of Trash) in the window between those app
checks and
[`ExpectedPurgePlacement.document`](../../../packages/core/crates/tearleads-engine/src/sync/purge_placement.rs),
`ExpectedPurgePlacement.document` reads SQLite's newly hydrated placement and
`enclosing_trash` returns `None`, so the workflow signs and commits a permanent
purge of the restored live note. Widening `PurgeDocumentInput` and forwarding
both the menu's folder and Trash root into `ExpectedPurgePlacement` closes both
halves of the race.

## Bounds and abstractions

The model bounds one document starting in `trash` or in subfolder `sub` under
`trash`, four folders (`trash`, `sub`, `trashB`, `work`), at most one peer
remote mutation (restoring the note to `work`, moving it to `trashB` or the
other Trash folder, multi-linking it into `work`, or moving `sub` out of
`trash`), one background hydration before `ExpectedPurgePlacement.document`
captures placement, and one pre-submit local hide or move. The pre-dispatch
React/app rechecks (`useExplorerDocumentTrashActions` and
`resolveExplorerActionDocument`) are abstracted out so `SyncHydrate` before
`ClickDeleteForever` directly models the post-app-check hydration window before
WASM builds `ExpectedPurgePlacement`. Cryptographic signature verification is
abstracted as an exact version check on the verified document head and
authorizing container path. `HiddenOrMovedKept` covers hides and moves
occurring before the pre-submit `of_document_at` check; a local move queued
after the HTTP purge request is already in flight is outside that window.

## Negative controls

Eight negative controls in
[`protocolTrashPurgePlacementNegativeControls.ts`](../../../scripts/protocol/protocolTrashPurgePlacementNegativeControls.ts)
disable one or both guards and check that TLC reports the exact expected
violation:

- `trash-purge-unbinds-menu-folder` (`BindMenuFolder = FALSE`) purges after a
  move between `trash` and `sub` inside the same Trash and violates
  `PurgeOnlyFromMenuTrash`.
- `trash-purge-unbinds-menu-trash` (`BindMenuTrash = FALSE`) reproduces the
  enclosing-subfolder restore (`sub` moved out of Trash) and violates
  `PurgeOnlyFromMenuTrash`.
- `trash-purge-unbinds-menu-placement` (`BindMenuFolder = FALSE`,
  `BindMenuTrash = FALSE`) reproduces the full current #4105 loss of a note
  restored to `work` (or moved to `trashB`) and violates
  `NeverPurgeOutsideMenuTrash`.
- `trash-purge-skips-head-placement` (`CheckSignedHeadPlacement = FALSE`)
  violates `PurgeOnlyFromMenuTrash`.
- `trash-purge-skips-pre-submit-shown-recheck`
  (`RecheckShownBeforeSubmit = FALSE`) violates `HiddenOrMovedKept`.
- `trash-purge-skips-server-exact-head` (`ServerChecksExactHead = FALSE`)
  violates `PurgeOnlyFromMenuTrash`.
- `trash-purge-allows-multi-linked` (`RequireSoleContainer = FALSE`) violates
  `PurgeOnlyFromMenuTrash`.
- `trash-purge-over-strict-refusal` (`RefuseAllPurges = TRUE`, no production
  seam) violates `HonestQuiescentPurgeSucceeds`, ensuring safety is not
  satisfied by refusing every purge.
