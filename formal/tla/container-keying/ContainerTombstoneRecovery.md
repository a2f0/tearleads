# Container listing removals and recovery

[`ContainerTombstoneRecovery.tla`](./ContainerTombstoneRecovery.tla) models a
parent listing that withdraws a cached subtree after its child has moved
elsewhere. The listing is unsigned, including its deletion reason and timestamp.
It cannot authorize erasing local work or declaring every cached descendant
terminally deleted.

| Model action or predicate | Production seam |
| --- | --- |
| `ObserveHint` | [`apply_parent_lane_page`](../../../packages/core/crates/tearleads-engine/src/sync/containers_apply.rs), [`quarantine_containers_discovery_preserving`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) quarantine listings while retaining local intents, document metadata, and restoration receipts |
| `LateProofNeverRestores` | [`record_container_tombstone`](../../../packages/core/crates/tearleads-client/src/repos/containers.rs) and [`record_quarantine_tombstones_and_markers`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) fence every removed descendant; an earlier fetch cannot make it visible |
| `Fetch` | [`step_container_parent_lanes_batch`](../../../packages/core/crates/tearleads-engine/src/sync/containers.rs), [`verify_container_restoration_destination`](../../../packages/core/crates/tearleads-engine/src/sync/coordinator_exec.rs) fetch parent lanes and verify signed restoration evidence |
| `Restore` / `LateProofNeverRestores` | [`apply_container_fence_transition`](../../../packages/core/crates/tearleads-engine/src/sync/containers_fence.rs) and [`clear_container_tombstone_if_generation`](../../../packages/core/crates/tearleads-client/src/repos/containers.rs) compare the observed generation and receipt before [`apply_parent_lane_items_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/containers_apply.rs) commits; cleared fences retain their counters |
| `LocalWorkSurvives` | [`quarantine_containers_discovery_preserving`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs), [`retain_dormant_container_metadata`](../../../packages/core/crates/tearleads-client/src/repos/dormant_metadata.rs), and [`apply_parent_lane_batch_result`](../../../packages/core/crates/tearleads-engine/src/sync/containers.rs) retain local intents and unavailable metadata instead of purging them from an unsigned 404 |

The bound contains a parent, a child, three kinds of local work, and two
removal generations. A second device can move the child and delete its old
parent. A dishonest server can also invent a removal while both remain live.
A fresh verified response has an older server clock than the removal hint.
Independent removal and request revisions track what becomes visible. The moved
child can recover after its old parent is deleted. Restoration clears an active
fence while retaining its generation, so remove, restore, and remove again
cannot reuse the observation held by an older request. Five negative controls
erase local work, omit descendant fences, trust unsigned clocks, ignore a
concurrent generation change, or reuse a cleared generation, respectively.

The model abstracts signatures, database transactions, metadata records, and
individual intent bytes. Runtime tests cover those boundaries, persistence
across reloads, canonical timestamp parsing, and signed-placement rollback.
Recovery checks and pins current writer projections after destination-role
validation, then compares the leaf pin in the insertion transaction. A newer
move pinned during verification or before insertion cannot restore an older
parent. These checkpoint races are covered by runtime tests rather than this
removal-generation model. Recovery is enabled after verified live evidence; no
guarantee is made that a dishonest server supplies that evidence. Explicit user
deletion remains a separate authorized operation.
