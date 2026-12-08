# Container listing removals and recovery

[`ContainerTombstoneRecovery.tla`](./ContainerTombstoneRecovery.tla) models a
parent listing that withdraws a cached subtree after its child has moved
elsewhere. The listing is unsigned, including its deletion reason and timestamp.
It cannot authorize erasing local work or declaring every cached descendant
terminally deleted.

| Model action or predicate | Production seam |
| --- | --- |
| `ObserveHint` | [`applyContainerTombstones`](../../../packages/client-sdk/src/workflows/container-contents/remoteHydration/tombstoneApplication.ts), [`deleteStoredContainers`](../../../packages/client-sdk/src/data/persistence/container-contents/containerDeletionPersistence.ts) quarantine listings while retaining metadata and structural intents |
| `LateProofNeverRestores` | [`recordContainerHydrationTombstones`](../../../packages/client-sdk/src/data/persistence/container-contents/containerHydrationPersistence.ts) fences every removed descendant; an earlier fetch cannot make it visible |
| `Fetch` | [`fetchContainerParentLaneBatch`](../../../packages/client-sdk/src/workflows/container-contents/remoteHydration/lanes/parentLaneFetch.ts), [`verifyRemoteContainerDestination`](../../../packages/client-sdk/src/workflows/container-contents/remoteHydration/destination/verifiedDestination.ts) observe local generations before verifying restoration evidence |
| `Restore` / `LateProofNeverRestores` | [`commitStoredHydratedContainer`](../../../packages/client-sdk/src/data/persistence/container-contents/containerHydrationPersistence.ts) compares the observed generation and metadata before committing; cleared fences retain their counters |
| `LocalWorkSurvives` | [`completeRestorationSweeps`](../../../packages/client-sdk/src/stores/container-contents/accessRestorationSweep.ts) retains unavailable metadata instead of purging it from an unsigned 404 |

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
