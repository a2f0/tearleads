# Pending container create adoption

[`ContainerCreateAdoption.tla`](./ContainerCreateAdoption.tla) models a
container create that committed while its response was lost, followed by a
listing that carries the container. The pending intent
must be adopted only through the signed epoch-1 create. While it was pending,
the user may have moved the folder locally and another writer may have moved
it remotely. A foreign create under the same id must not stop the rest of the
lane's pass.

| Model action or predicate | Production seam |
| --- | --- |
| `Hydrate` / `hydrated` | [`hasRemoteContainerMetadataState`](../../../packages/client-sdk/src/workflows/container-contents/remoteHydration/reconciliation.ts) routes the intent to [`syncListedContainerCreate`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createAdoption.ts) |
| `listedScope` / `DiscoverContainer` / `VerifyContainerAdoption` | a listing with remote metadata reaches `syncListedContainerCreate` |
| `AdoptContainerCreate` | [`assertContainerCreateAdoptable`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createAdoption.ts) walks the verified projection to its create with [`verifiedContainerCreateManifest`](../../../packages/client-sdk/src/data/keyingProjectionVerification/container/containerCreateManifest.ts) and checks signer and organization |
| `LocalMove` / `desired` / `queuedTo` / `queuedFrom` | before hydration [`saveContainerCreateIntent`](../../../packages/client-sdk/src/data/persistence/container-contents/containerIntentPersistence.ts) re-queues the intent; after it the folder looks remote, and [`saveContainerMoveIntent`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMoveIntentRows.ts) queues a move that keeps its first previous parent |
| `RemoteMove` / `remoteParent` | [`verifyAdoptableProjection`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createAdoption.ts) reads the verified head's `parentContainerId` |
| `OwedMove` / `CiteVerifiedHead` / `PreviousParent` | [`owedCreateMove`](../../../packages/client-sdk/src/data/persistence/container-contents/containerCreateIntentSettlement.ts) queues a move only to a parent other than the created and current ones, citing `supersededMovePreviousParentId` |
| `SettledMove` / `KeepQueuedMove` | [`rebaseQueuedMove`](../../../packages/client-sdk/src/data/persistence/container-contents/containerCreateIntentSettlement.ts) keeps a queued move's destination and cites `supersededMovePreviousParentId` |
| `RefuseForeignCreate` / `ParkForeignCreates` / `parked` | [`ForeignContainerCreateError`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createAdoption.ts) is recorded as [`CONTAINER_CREATE_ADOPTION_REFUSED`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createAdoption.ts), which `syncListedContainerCreate` leaves blocked without a read |
| `SiblingSync` / `LaneHalted` | [`syncPendingContainerCreateIntents`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentSync.ts) continues with the next intent |
| `seedQueued` / `seedCommitted` | the queued first metadata update [`documentCreateSeedCandidate`](../../../packages/client-sdk/src/workflows/documents/sync/initialSync.ts) picks; [`createRemoteContainerWithMetadataDocument`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createWithMetadata.ts) sends it as `initialMetadataSync` |
| `KeepMetadataSeedOnAdoption` / `SyncMetadataSeed` | [`settleRemoteContainerCreate`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentSync.ts) returns early for [`CONTAINER_ALREADY_COMMITTED`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createWithMetadata.ts), leaving the seed for the folder's metadata sync; only `metadataSeed` passes `acceptedPendingUpdateIds` |
| `WriteIntoFolder` / `HoldPendingWrites` / `wroteUnadopted` | [`runContainerContentsStoreSyncIteration`](../../../packages/client-sdk/src/stores/container-contents/syncAgent/syncLaneIteration.ts) passes `isCreatePending` to container and document move replay and skips the folder's metadata sync; `syncPendingContainerCreateIntents` holds child creates and [`isContainerCreatePending`](../../../packages/client-sdk/src/data/persistence/documents/pendingContainerCreate.ts) holds document creates |

The configuration has three parents and two scopes: the device's own create
and a foreign one. The create committed under the first parent. TLC explores
hydration at any point, local moves before and after it, remote moves while
the intent is pending, and both listings.

It checks six properties:

- adoption preserves the verified intended scope;
- the settled move cites the parent the folder sits under now;
- settlement places the folder where the user last put it, or keeps a remote
  move when the user never moved it;
- no folder move, document move, child or document create, or metadata
  edit is written into the folder while its create is pending;
- a later intent in the same pass eventually syncs, under fairness for
  adoption, refusal and that intent;
- the folder's metadata seed leaves the queue only once the server
  holds it: the lost response may have been the seeded create's or a plain
  fallback's, so adoption keeps the seed queued.

Six negative controls remove signed-create verification, current-parent
citation, keeping a queued move, parking, holding writes into a pending
folder, and keeping the metadata seed on adoption. Without the queued-move rule,
the owed move both cites a parent that never committed and takes over the
queued destination; TLC reports the stale citation first.

A foreign create under the device's own id no longer follows from an
organization billing purge: the purge reserves each id it frees for the purged
organization's owner, and the server refuses it to every other user
([reserved ids](../../../docs/developer/billing/billing-purge-recovery.md#reserved-ids)).
Such a create can now come only from a dishonest server, and
`RefuseForeignCreate` with `ParkForeignCreates` remain the defense against it.

Remote deletes are not held, and the model has no delete action. Settlement
compares the desired parent with the created one, so a local move away and
back while another writer moved the folder keeps the remote move. The model
does not prove cryptography or the move replay itself. It also leaves out
settlement's compare-and-set against a revision re-queued mid-pass, which
persistence tests cover. A failed read that is not a foreign create is modeled
as taking no step: it is recorded and retried on a later pass. It starts from
a lost response, so it leaves out the acknowledged seeded create, which settles
the seed and skips the folder's first metadata read; a peer's hint arriving
before that response is the step
[QueuedDocumentCreate](./QueuedDocumentCreate.md) models with
`PeerEditIsPulled`.
