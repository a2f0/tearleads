# Root-Membership Access Propagation Mapping

[`RootAccessPropagation.tla`](./RootAccessPropagation.tla) models how the Rust
sync engine propagates policy-driven container and linked-document effective
access changes below the root on warm catch-up
([#3898](https://github.com/a2f0/tearleads/issues/3898)), without republishing
descendant container rows or linked documents on the API.
[DocumentLanePolling](./DocumentLanePolling.md) models which document lanes a
catch-up lists for content writes; this model covers the paired unwatermarked
`idsOnly: true` root-membership sweep that keeps local effective access levels
and `Roster Profiles` admin visibility current across principal-policy changes.

On warm root crawls, the client pairs the watermarked `"root"` delta lane with
an unwatermarked `idsOnly: true` `"root:membership"` lane in the same
`POST /containers/parent-lanes/query` batch. Once all pages drain cleanly, a
single SQLite savepoint derives each non-paused synced container's
`effective_access_level` and `root_lane_member` via the additive path-access
law (`max(direct grant, server-accepted parent)`, proved in
[`PathAccess.lean`](../../lean/Tearleads/Access/PathAccess.lean)), recomputes
ordinary synced documents from their server-accepted container links, and
resets an organization's `Roster Profiles` document-lane watermark (recording
an owed listing) when it transitions from non-`admin` to `admin`. Incomplete or
failed sweeps abort without reconciling; pending local container moves anchor
access derivation to `source_container_id` (updated atomically on remote
reparent); pending document placements (including `replace_linked_containers`
Trash moves and chained relinks) reconstruct server-accepted links from
`document_intent_link_targets` (`Link`, `Unlink`, `Keep`); and paused
organizations defer access writes until resume requests a fresh root crawl.

| Model action or predicate | Production seam |
| --- | --- |
| `QueueContainerMove` | [`move_container`](../../../packages/core/crates/tearleads-engine/src/editing/container_move.rs) recording an optimistic local move with server-accepted `source_container_id` |
| `ApplyDeltaSub` | [`apply_parent_lane_items_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) preserving optimistic local parent while calling [`update_unsynced_container_move_source`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) |
| `CancelContainerMove` | [`cancel_container_move`](../../../packages/core/crates/tearleads-engine/src/editing/container_move.rs) restoring `source_container_id` via `abandon_container_move_intent_cas` |
| `QueueDocMove`, `QueueDocTrashReplace`, `QueueDocReplaceKeep` | [`relink_document`](../../../packages/core/crates/tearleads-engine/src/editing/document_relink.rs) and [`coalesce_placement_targets`](../../../packages/core/crates/tearleads-engine/src/editing/document_relink.rs) recording `Link`, `Unlink`, and `Keep` targets |
| `PauseOrg`, `ResumeOrg` | [`cmd_set_org_sync_pause`](../../../packages/core/crates/tearleads-runtime/src/org/commands_org.rs) pausing organization sync and calling `request_container_crawl` on resume |
| `StartSweep`, `SweepPage2`, `FailSweepPage2`, `AbortFailedSweep` | [`RootMembershipSweep`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_membership.rs), [`transition_root_membership_sweep`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_membership.rs), [`step_root_membership_lane_page`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_root_crawl.rs), and [`WasmSweepLifecycle`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_root_membership.rs) |
| `ReconcileSweep`, `DerivedDocLinks`, `DeriveNextContainerLevels` | [`reconcile_root_membership_and_effective_access`](../../../packages/core/crates/tearleads-client/src/repos/container_access.rs), [`list_unsynced_container_move_sources`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs), and [`recompute_documents_effective_access_for_server_ids`](../../../packages/core/crates/tearleads-client/src/repos/container_access_docs.rs) |

Five safety invariants and one temporal liveness property are checked:

- `NoPartialSweepDemotion`: an incomplete or failed root-membership sweep never
  demotes unseen live roots from later pages.
- `PausedOrgUnmodified`: while an organization is paused, neither sweeps nor
  delta pages mutate its containers' or documents' effective access levels.
- `CancelledMoveRestoresServerParent`: cancelling a pending local container
  move after remote discovery saw a concurrent reparent restores the newer
  server parent instead of the stale original source.
- `RosterAdminOwesListing`: transitioning `Roster Profiles` to `admin` always
  resets its watermark and records an owed document-lane listing.
- `QuiescentAccessMatchesServer`: once unpaused with no pending crawl or delta
  and an idle sweep, local container and document effective access match server
  truth regardless of pending container moves or document relinks/replaces.
- `Converges`: under weak fairness of client sweep, resume, and delta steps
  once policy changes and pauses stop, local container and document access
  levels converge to server-accepted truth.

Seven guard parameters carry registered negative controls in
[`protocolRootAccessPropagationNegativeControls.ts`](../../../scripts/protocol/protocolRootAccessPropagationNegativeControls.ts):

- `RequireCompleteSweep = FALSE` lets a failed sweep reconcile page 1 alone,
  violating `NoPartialSweepDemotion`.
- `DeriveDocFromServerLinks = FALSE` derives document access from optimistic
  `document_container_projection`, violating `QuiescentAccessMatchesServer`.
- `PreserveUnlinksOnReplace = FALSE` drops server-accepted `Unlink` and `Keep`
  targets on `replace_linked_containers`, violating
  `QuiescentAccessMatchesServer`.
- `UpdateMoveSourceOnRemoteMove = FALSE` drops concurrent server reparents on
  a pending container move, violating `CancelledMoveRestoresServerParent`.
- `DeferPausedOrg = FALSE` mutates access while paused, violating
  `PausedOrgUnmodified`.
- `CrawlOnOrgResume = FALSE` resumes an organization without requesting a root
  crawl, violating `Converges`.
- `ResetRosterOnAdminPromotion = FALSE` promotes `Roster Profiles` to `admin`
  without recording an owed listing, violating `RosterAdminOwesListing`.

[`RootAccessPropagation.cfg`](./RootAccessPropagation.cfg) bounds the model to
three roots (`r1`, `r2`, `r3`), one inherited child (`sub`), one
`Roster Profiles` child (`roster`), one ordinary synced document, one policy
change, one org pause/resume cycle, one local edit sequence, and one mid-sweep
page failure. TLC explores 9,027 generated states, 2,728 distinct states, and
depth 17.

The model abstracts `MembershipFull` fallback paging, generation-bound
`AccessRevoked` fence caching, citation eviction, SQLite savepoint atomicity,
and multi-linked document settlement replay; those seams are verified by Rust
unit and live-API parity tests (`live_api_07_catchup_propagates_access_below_root`)
and the Lean 4 path-access algebra in
[`PathAccess.lean`](../../lean/Tearleads/Access/PathAccess.lean).
