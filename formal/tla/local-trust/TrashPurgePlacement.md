# Single-document Trash purge placement

[`TrashPurgePlacement.tla`](./TrashPurgePlacement.tla) models single-document
"Delete forever" started from an Explorer Trash context menu while another
device restores the note from Trash, moves it to another Trash or sibling
folder, multi-links it into a live folder, or moves an enclosing subfolder out
of Trash. It separates the folder and Trash bound to the context menu from
hydrated local state, the verified signed head, the pre-submit local check, and
the server's locked commit checks, verifying the #4105 Trash-purge placement
guards (`BindMenuFolder` and `BindMenuTrash`).

| Model action or predicate | Production seam |
| --- | --- |
| `ClickDeleteForever`, `BindMenuFolder`, `BindMenuTrash` | [`useExplorerDocumentTrashActions`](../../../packages/app/src/mini-apps/explorer/hooks/useExplorerContainerTrashActions.ts) rechecks Trash ancestry and forwards both the menu folder and resolved Trash ID to [`usePurgeDocumentAction`](../../../packages/app/src/mini-apps/explorer/hooks/useSelectedDocumentActions.ts), which verifies the folder via `resolveExplorerActionDocument` and pins `expectedContainerId` and `expectedTrashId` on `PurgeDocumentInput` for [`purgeEngineDocument`](../../../packages/client-sdk/src/engine-workflows/containers/engineDocumentLinks.ts); [`purge_document_core`](../../../packages/core/crates/tearleads-runtime/src/containers/commands_document_purge.rs) passes them to [`ExpectedPurgePlacement.document_in`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge_placement.rs) (and [`ExpectedPurgePlacement.local_document_matches`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge_placement.rs) for local-only notes) instead of re-reading hydrated SQLite links |
| `SyncHydrate` | [`store_links_of_head`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_purge.rs) updates SQLite's local link rows from verified remote heads and [`upsert_hydrated_container_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) updates container parent edges from hydrated container listings before `ExpectedPurgePlacement.document_in` reads SQLite |
| `ListingHideOrLocalMove` | [`hold_listed_tombstones`](../../../packages/core/crates/tearleads-engine/src/sync/placements/held_placements_listing.rs) hides a document in a folder or a local user move relinks it out of Trash before submission |
| `FetchHead` | [`DefaultSyncLaneExecutor.purge_document`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_workflows.rs) fetches and verifies the document's current signed writer projection before signing |
| `SignAndSubmit`, `RecheckShownBeforeSubmit`, `CheckSignedHeadPlacement` | `DefaultSyncLaneExecutor.purge_document` calls [`ExpectedPurgePlacement.of_document_at`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge_placement.rs) right before submission, and [`submit_and_commit_document_purge`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_purge.rs) checks [`ExpectedPurgePlacement.split_links`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge_placement.rs) so no purge is signed unless the sole signed link still lies inside the expected folder and signed Trash |
| `ServerCommit`, `ServerChecksExactHead`, `RequireSoleContainer` | [`runPurgeDocumentWorkflow`](../../../packages/api/src/workflows/documents/mutations/purgeDocument.ts) locks the organization and document heads, enforces sole-container cardinality via `resolveSolePurgeContainerId`, and verifies exact document and container-path manifest heads via [`verifyDocumentPurgeRequest`](../../../packages/api/src/workflows/documents/mutations/shared/purgeVerification.ts) and [`verify_document_purge_event`](../../../packages/core/crates/tearleads-core/src/keying/document/access/purge.rs) |

## Protocol preconditions (#4105)

`BindMenuFolder = TRUE` and `BindMenuTrash = TRUE` are enforced end-to-end to
close the #4105 "Delete forever" vs. Trash-restore race.
When the user clicks "Delete forever",
[`useExplorerDocumentTrashActions`](../../../packages/app/src/mini-apps/explorer/hooks/useExplorerContainerTrashActions.ts)
checks that the menu folder is under Trash in React state and passes both
`currentContainerId` and `trashContainerId` to
[`usePurgeDocumentAction`](../../../packages/app/src/mini-apps/explorer/hooks/useSelectedDocumentActions.ts),
which re-queries the document in that folder via
`resolveExplorerActionDocument` and sets `expectedContainerId` and
`expectedTrashId` on
[`PurgeDocumentInput`](../../../packages/client-sdk/src/client/containerContents/types.ts).
[`purgeEngineDocument`](../../../packages/client-sdk/src/engine-workflows/containers/engineDocumentLinks.ts)
forwards both fields on `PurgeDocumentRequest` into
[`purge_document_core`](../../../packages/core/crates/tearleads-runtime/src/containers/commands_document_purge.rs),
and
[`ExpectedPurgePlacement.document_in`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge_placement.rs)
pins the menu folder and Trash root instead of reading hydrated SQLite links or
`enclosing_trash`. If background sync hydrates a remote restore of the note (or
moves its enclosing Trash subfolder `sub` out of Trash) in the window between
the app checks and `purge_document_core`, both the pre-submit `of_document_at`
recheck and the signed-head `split_links` check keep the document instead of
signing a purge. Local-only notes check the same menu folder and Trash bindings
through `ExpectedPurgePlacement.local_document_matches`.

## Bounds and abstractions

The model bounds one document starting in `trash` or in subfolder `sub` under
`trash`, four folders (`trash`, `sub`, `trashB`, `work`), at most one peer
remote mutation (restoring the note to `work`, moving it to `trashB` or the
other Trash folder, multi-linking it into `work`, or moving `sub` out of
`trash`), one background hydration before `ExpectedPurgePlacement.document_in`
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
[`protocolTrashPurgePlacementNegativeControls.ts`](../../../scripts/protocol/negative-controls/protocolTrashPurgePlacementNegativeControls.ts)
disable one or both guards and check that TLC reports the exact expected
violation:

- `trash-purge-unbinds-menu-folder` (`BindMenuFolder = FALSE`) purges after a
  move between `trash` and `sub` inside the same Trash and violates
  `PurgeOnlyFromMenuTrash`.
- `trash-purge-unbinds-menu-trash` (`BindMenuTrash = FALSE`) reproduces the
  enclosing-subfolder restore (`sub` moved out of Trash) and violates
  `PurgeOnlyFromMenuTrash`.
- `trash-purge-unbinds-menu-placement` (`BindMenuFolder = FALSE`,
  `BindMenuTrash = FALSE`) reproduces the pre-fix #4105 loss of a note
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
