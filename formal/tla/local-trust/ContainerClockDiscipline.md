# Container clock discipline

[`ContainerClockDiscipline.tla`](./ContainerClockDiscipline.tla) models one
container row's durable `local_updated_at` and `server_updated_at` clocks under
interleaved local edits, server acknowledgements (share, create settlement,
move settlement, and remote hydration), metadata sync settlement, and conflict
or create-adoption settlement.

The write queue includes a fallback branch (`PENDING_WRITE_SOURCE_SQL`) that
surfaces any container row whose `local_updated_at > server_updated_at` when no
other queued update or intent covers it. The structural sync lane inspects
`local_intents` and `document_history_updates`, never timestamp drift, so any
clean server acknowledgement that stamps client wall clock or stale pre-scan
timestamps leaves a stuck phantom pending write until a later remote listing
re-hydrates the container. Conversely, while real local work survives, a server
acknowledgement must not overwrite a newer local edit clock.

| Model action or predicate | Production seam |
| --- | --- |
| `HasPendingWork` | [`hasPendingContainerMetadataUpdates`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) and [`hasPendingContainerStructuralIntent`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) |
| `ResolveServerAckClock` | [`resolveServerAcknowledgedLocalUpdatedAt`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) inside [`prepareContainerMutationWrite`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) |
| `CommitShare` / `ResolveShareClockInTx` | [`persistSharedContainerState`](../../../packages/client-sdk/src/workflows/container-contents/container-state/share/sharePersistence.ts) and [`persistDuplicateContainerShare`](../../../packages/client-sdk/src/workflows/container-contents/container-state/share/sharePersistence.ts) committing through [`prepareContainerMutationWrite`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) |
| `CommitCreate` / `SettleCreateBeforeClockCheck` | [`persistCreatedRemoteContainerStateFromIntent`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createIntentSync.ts) settling via [`settleMetadataStructuralIntents`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMetadataMutationPersistence.ts) before [`prepareContainerMutationWrite`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) inside [`commitStoredMetadataMutation`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMetadataMutationPersistence.ts) |
| `CommitMove` | [`persistAcceptedMoveIntent`](../../../packages/client-sdk/src/workflows/container-contents/container-state/move/moveIntentSync.ts) committing through [`commitStoredMetadataMutation`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMetadataMutationPersistence.ts) |
| `BeginHydrate` / `CommitHydrate` / `ClampStalePreScanInTx` / `ProtectNewEditFromPreScanInTx` | [`resolveRemoteContainerHydrationLocalUpdatedAt`](../../../packages/client-sdk/src/workflows/container-contents/remoteHydration/remoteContainers/remoteContainerTimestamps.ts) re-verified atomically by [`prepareContainerMutationWrite`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) inside the SQLite transaction |
| `CommitMetadataSync` | [`prepareContainerMutationWrite`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) settling outgoing metadata updates without inventing a server container timestamp |
| `SettleMetadataOnConflict` / `ClampOnConflictSettlement` | [`rejectMetadataMutationConflict`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMetadataMutationPersistence.ts) and [`settleStoredMetadataPendingUpdates`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMetadataMutationPersistence.ts) calling [`clampSettledContainerLocalUpdatedAt`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) |
| `AdoptListedCreate` | [`markCreateIntentRevisionSynced`](../../../packages/client-sdk/src/data/persistence/container-contents/containerIntentPersistence.ts) calling [`clampSettledContainerLocalUpdatedAtById`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) after settling a pending create |
| `AbandonMove` | [`abandonStoredMoveIntentRevision`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMoveAbandonPersistence.ts) calling [`clampSettledContainerLocalUpdatedAtById`](../../../packages/client-sdk/src/data/persistence/container-contents/containerMutationClock.ts) after dropping a structurally refused move |
| `NoPhantomPendingWrite` | the `local_updated_at` and `server_updated_at` drift fallback branch of [`PENDING_WRITE_SOURCE_SQL`](../../../packages/client-sdk/src/workflows/container-contents/pendingWrites/sources.ts) |

Five registered negative controls each disable one guard:

- `ResolveShareClockInTx = FALSE` stamps the post-response client wall clock on
  a share acknowledgement, violating `NoPhantomPendingWrite`.
- `SettleCreateBeforeClockCheck = FALSE` checks pending structural intents
  before settling the create intent, keeping a faster client clock after a
  clean seeded create and violating `NoPhantomPendingWrite`.
- `ClampStalePreScanInTx = FALSE` trusts a pre-transaction hydration scan after
  pending local work already settled, violating `NoPhantomPendingWrite`.
- `ProtectNewEditFromPreScanInTx = FALSE` trusts a clean pre-transaction
  hydration scan after a concurrent local edit landed, violating
  `PendingWorkPreservesClock`.
- `ClampOnConflictSettlement = FALSE` settles the last pending update, adopted
  create, or abandoned move without clamping `local_updated_at`, violating
  `NoPhantomPendingWrite`.

The bounded configuration (`MaxClock = 3`, `MaxPendingMeta = 2`, `MaxOps = 3`)
explores 10,389 generated states (1,122 distinct states, depth 7). The model
abstracts wall-clock and server timestamps as bounded naturals (`1..MaxClock`)
with unconstrained skew between client and server clocks, assumes local edits
(`LocalRename` and `LocalMove`) observe a monotonic client wall clock
(`w >= localClock`), and omits verified backwards-clock placement overrides
(which replace both clocks together after checking the signed checkpoint) and
multi-container interactions.
