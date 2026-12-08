# Document move placement during background sync

[`DocumentMovePlacement.tla`](./DocumentMovePlacement.tla) models the local
placement of one document through two move intents, signed link/unlink replay,
delayed discovery, and delayed local reads. A pending intent owns local
placement; intermediate server membership must not make an optimistically
trashed item reappear in its source folder.

| Model action or predicate | Production seam |
| --- | --- |
| `QueueMove` | [`createDocumentLinkHost`](../../../packages/client-sdk/src/client/containerContents/documentLinks.ts) forwards `commitSideEffect` through [`relinkDocumentStoreWithCommitSideEffect`](../../../packages/client-sdk/src/stores/documents/documentStore/internalRelink.ts); [`moveRemoteDocumentLinkLocally`](../../../packages/client-sdk/src/workflows/container-contents/documentMove/documentMoveIntent.ts) uses it to commit the intent and link projection with the document relink |
| `Link`, `Unlink`, `ProtectPending` | [`filterWritableDocumentPlacements`](../../../packages/client-sdk/src/data/persistence/documents/documentPlacement.ts) prevents [`relinkRemoteContainerDocument`](../../../packages/client-sdk/src/workflows/container-contents/documentLinks/index.ts) from publishing intermediate links while an intent exists |
| `Settle`, `CheckRevision` | [`settleDocumentMoveIntent`](../../../packages/client-sdk/src/workflows/container-contents/documentMove/documentMoveIntentSettlement.ts) checks the exact intent revision and replaces links in the relink transaction; partial replay also checks ownership |
| `LoseResponse`, `CaptureSettledEpoch` | [`containerDocumentAlreadyMovedResult`](../../../packages/client-sdk/src/workflows/container-contents/documentLinks/documentLinksMove.ts) verifies the writer projection and persists its epoch and key state before clearing the intent |
| `ApplyTombstone`, `ProtectPendingTombstones` | [`applyContainerDocumentTombstonesWithExec`](../../../packages/client-sdk/src/data/persistence/documents/internal/containerDocumentTombstones.ts) uses `filterWritableDocumentPlacements` inside the deletion transaction |
| `ApplyListingTombstone`, `TombstonesRequireSignedEvidence`, `CheckTombstoneEvidenceEpoch` | [`settleContainerDocumentTombstones`](../../../packages/client-sdk/src/workflows/container-contents/tombstones/documentTombstoneGate.ts) applies a listing tombstone only with a `verified` verdict from [`createContainerDocumentTombstoneVerifier`](../../../packages/client-sdk/src/workflows/container-contents/tombstones/documentTombstoneEvidence.ts), whose head link set omits the container and whose epoch is not below the local document epoch. The model states only that evidence condition; the visible `refuted` retry and the hidden `unverified` retry by `holdContainerDocumentTombstones` are production behaviour outside the model. [`createDiscoveredDocumentVerifier`](../../../packages/client-sdk/src/workflows/container-contents/documentDiscovery/documentDiscoveryEvidence.ts) also verifies listing-item placements before `replaceDocumentLinksBatch` |
| `PeerPurge` | A different authorized client purges the document; [`createDocumentHeadLinkSetLoader`](../../../packages/client-sdk/src/workflows/container-contents/tombstones/documentTombstoneEvidence.ts) accepts its terminal signed proof through `loadDocumentPurgeCheckpoint`, permitting the later listing tombstone |
| `CapturePage`, `CheckPageSignature` | `createDiscoveredDocumentVerifier` verifies each discovered head's signed link set before discovery uses its placement |
| `ApplyPage`, `CheckEpoch` | [`applyListedContainerDocuments`](../../../packages/client-sdk/src/workflows/container-contents/documentDiscovery/documentDiscoveryApply.ts) (single and batched-lane discovery, which captures every lane's page in one request and applies each later) carries the access epoch into `filterWritableDocumentPlacements`; [`discoveredDocumentPlacement`](../../../packages/client-sdk/src/data/persistence/documents/internal/discoveredDocumentPlacement.ts) preserves newer placement and access state |
| `StartRead`, `FinishRead`, `CheckReadPlacement` | [`saveDocumentRecord`](../../../packages/client-sdk/src/stores/documents/documentStore/persistence.ts) publishes `placementChanged`; [`refreshPersistedDocument`](../../../packages/client-sdk/src/stores/local-projection/localProjectionStore.ts) discards pending reads for structural writes before publication |
| `RefreshReadSummary`, `CheckReadMembership` | [`listContainerContentsDocumentsForContainers`](../../../packages/client-sdk/src/workflows/container-contents/documentQueries/documentSubtreeQueries.ts) filters stale link IDs against the returned summaries and final link map |
| `StablePlacement`, `StableView` | `listContainerContentsDocumentsForContainers` and [`loadContainerSummaries`](../../../packages/client-sdk/src/stores/local-projection/localProjectionStore.ts) expose the chosen local placement throughout replay |

Served evidence is not honest by construction. `signed` holds every link-set
[head](../../../docs/glossary/sync.md#head) the document's signers committed.
`CapturePage` may serve any head, current, older, or made up, and the device
keeps it only when its signature verifies. A listing tombstone carries a head as
evidence instead of reading the server's live state: the gate requires a signed
head that no longer links the container and is no older than the device's own
head.

The bounded model checks safety, with ten negative controls disabling
ownership, epoch, revision, read, response-recovery, page-signature, and
tombstone-evidence guards independently.
`CheckPageSignature = FALSE` applies a made-up page, and
`CheckTombstoneEvidenceEpoch = FALSE` lets an older signed head remove a link a
later move restored; both violate `StablePlacement`. Regression tests cover a refresh
between real signed link/unlink operations, sequential trash moves during
discovery, superseded replay rollback,
first-hydration reads, and a listing tombstone that the verified head still
links being refused while an unverifiable one is held and hidden rather than
applied. A listing tombstone is an environment input, so
`ApplyListingTombstone` can examine any local link. `PeerPurge` permits an
initial purge by another client, so the passing model exercises a successful
signed removal as well as refusal while the head still links the container.
`StablePlacement` and `StableView` allow an empty placement only when the
signed remote link set is empty, which represents terminal purge evidence.
This model excludes new local moves after `PeerPurge`; local writes racing an
unseen purge remain outside its scope. The negative control
still catches an unsigned removal while the remote head links the original
container.

The model abstracts cryptography, content, network failures, and SQL internals.
Its verified evidence also covers the exact-head cache that organization
provisioning and document creation seed for documents the client signed and
the server acknowledged. Each such head is pinned as a verification
[checkpoint](../../../docs/glossary/sync.md#checkpoint) first: provisioning pins
it in the same transaction, and a create's acknowledgement pins it before the
head is seeded. The cache serves a head only while its checkpoint still names
that hash and epoch, so the seeding adds no model action. The local relink
transaction includes intent enqueue or settlement and link writes. The server
still performs link and unlink
separately; waiting in the unlink phase models a failed request awaiting retry.
The two destinations are distinct, and each replay completes before another
begins. Read sets abstract membership while `readSummary` models a separately
loaded preferred placement. Production emits explicit placement metadata for
creates, identity changes, and structural relinks, including those that keep the
same preferred container. Reconciliation reads capture a local write revision in
`loadContainerDelta`; `applyReconciled` refuses a delta if a write or runtime
reset intervened and schedules a fresh local read. This model does not claim
liveness without network recovery or authority, or model arbitrary later moves
by other devices.
