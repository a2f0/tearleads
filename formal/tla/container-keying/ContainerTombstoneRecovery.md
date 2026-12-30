# Container listing removals and recovery

[`ContainerTombstoneRecovery.tla`](./ContainerTombstoneRecovery.tla) models a
parent listing that withdraws a cached subtree after its child has moved
elsewhere. The listing is unsigned, including its deletion reason and timestamp.
It cannot authorize erasing local work or declaring every cached descendant
terminally deleted. A listing that names a removed container again is unsigned
too. It only raises the question, and the signed state answers it.

| Model action or predicate | Production seam |
| --- | --- |
| `ObserveHint` | [`apply_parent_lane_page`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs), [`quarantine_containers_discovery_preserving`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) quarantine listings while retaining local intents and document metadata |
| `LateProofNeverRestores` | [`record_container_tombstone`](../../../packages/core/crates/tearleads-client/src/repos/containers.rs) and [`quarantine_containers_discovery_preserving`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs) fence every removed descendant; an earlier fetch cannot make it visible |
| `List` | [`owe_listed_container`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_fence.rs) stores the question with [`owe_container_restoration`](../../../packages/core/crates/tearleads-client/src/repos/container_restorations.rs); no mark in a listing shows a container |
| `Fetch` / `ChangeAccess` | [`ContainerRestorationStep`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/step_container_restore.rs) reads the signed states of the containers asked for, and works out the access that they give |
| `Restore` / `LateProofNeverRestores` / `OnlyAVerifiedGrantShows` | [`show_restored_container`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_restore.rs) and [`clear_container_tombstone_if_generation`](../../../packages/core/crates/tearleads-client/src/repos/containers.rs) compare the observed generation before [`apply_parent_lane_items_in_tx`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers_apply.rs) commits; cleared fences retain their counters |
| `LocalWorkSurvives` | [`quarantine_containers_discovery_preserving`](../../../packages/core/crates/tearleads-client/src/repos/containers_removal.rs), [`retain_dormant_container_metadata`](../../../packages/core/crates/tearleads-client/src/repos/dormant_metadata.rs), and [`apply_parent_lane_batch_result`](../../../packages/core/crates/tearleads-engine/src/sync/crawl/containers.rs) retain local intents and unavailable metadata instead of purging them from an unsigned 404 |

The bound contains a parent, a child, three kinds of local work, and two
removal generations. A second device can move the child and delete its old
parent. A dishonest server can also invent a removal while both remain live.
A fresh verified response has an older server clock than the removal hint.
Independent removal and request revisions track what becomes visible. The moved
child can recover after its old parent is deleted. Restoration clears an active
fence while retaining its generation, so remove, restore, and remove again
cannot reuse the observation held by an older request. The user's access goes
and comes back at any time, and the server lists a hidden container whenever it
likes. The container appears only after a read that found the access, and a
returned one can always be asked for and read. Six negative controls erase local
work, omit descendant fences, trust unsigned clocks, ignore a concurrent
generation change, reuse a cleared generation, or let a listing lift the fence,
respectively.

The model abstracts signatures, database transactions, metadata records, and
individual intent bytes. Runtime tests cover those boundaries, persistence
across reloads, canonical timestamp parsing, and signed-placement rollback.
The read refuses a state older than the one this device has verified, and a
parent other than the signed one. Runtime tests cover both rather than this
removal-generation model, which also lets a read see the access of that moment
only: a server can still answer with a state from before a removal that the
device never verified. Recovery is enabled after verified live evidence; no
guarantee is made that a dishonest server supplies that evidence. How often a
listing may start a read is left to the runtime too. Explicit user deletion
remains a separate authorized operation.
