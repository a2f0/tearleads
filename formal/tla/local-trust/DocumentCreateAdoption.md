# Retried document create adoption

[`DocumentCreateAdoption.tla`](./DocumentCreateAdoption.tla) models a document
create that committed while its response was lost. The document's id is
derived from its local id, so the retry is refused as already existing and
adopts the committed document. Between the commit and the retry, honest peers
may move the document, delete it (a move to Trash), link it into another
folder or unlink it, rekey its folder, or move it where its author cannot
read it. None of that may leave the retrying device failing every pass: a
device's writes must not wait on what another honest device did.

| Model action or predicate | Production seam |
| --- | --- |
| `Init` / `signer` / `birth` | [`deriveStableDocumentId`](../../../packages/client-sdk/src/data/documents/shared/stableDocumentId.ts) gives the retry the id the lost create committed under; the API answers `manifestAlreadyExists`, which [`isDocumentManifestAlreadyExistsConflict`](../../../packages/client-sdk/src/workflows/documents/syncFailures/syncFailureClassification.ts) routes to [`adoptExistingRemoteDocument`](../../../packages/client-sdk/src/workflows/documents/create/createAdoption.ts) |
| `PeerMove` / `PeerLink` / `PeerUnlink` / `links` | another device's [`moveRemoteContainerDocument`](../../../packages/client-sdk/src/workflows/container-contents/documentLinks/documentLinksMove.ts) commits link and unlink events, which become the document's head |
| `PeerRekeyFolder` / `stale` | a folder move or revoke rotates the folder key; the API then serves `contentKeyBundleStale` on the document's writer projection |
| `Retry` / `OwnCreate` / `AdoptByBirth` / `InTarget` | [`readServedDocumentCreate`](../../../packages/client-sdk/src/data/documents/shared/projection/documentCreateSigner.ts) walks the served head back to its create; `assertOwnCreate` compares the create's own link set and organization, and the head's, with the pending create's target, first as served (`servedCreateScope`) and again from verified manifests (`verifiedCreateScope`) |
| `CheckCreateSigner` / `Genuine` / `adopted` | `assertOwnCreate` refuses a create signed by anyone but `expectedSignerUserId` |
| `Adoptable` / `AcceptStaleBundle` | `adoptExistingRemoteDocument` passes `allowStaleContentKeyBundle` to [`assertDocumentWriterProjectionConsistent`](../../../packages/client-sdk/src/data/documents/shared/projection/index.ts), as document sync does |
| `Readable` / `ReportRefusedRead` / `accessLost` / `outcome` | the adoption reads through `getDocumentWriterProjectionResult` and hands a refused read to `onTerminalSubmitFailure`, which [`documentTerminalSubmitFailureHandler`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/syncShared.ts) records with [`classifySyncSubmitRefusal`](../../../packages/client-sdk/src/data/sync/syncAttention.ts) |
| `seedQueued` / `KeepSeedOnAdoption` | an adoption returns no create response, so [`persistCreatedRemoteDocument`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/createdDocumentPersistence.ts) leaves the create's seed queued |
| `SyncQueuedRow` / `listingOwed` | the queued row syncs through `syncRemoteDocument`, which heals a stale bundle with [`buildRotatedDocumentContentKeyBundle`](../../../packages/client-sdk/src/data/documents/shared/projection/projectionContentKeys.ts); the API's [`touchAcceptedSyncTargets`](../../../packages/api/src/workflows/documents/mutations/syncWriteCommit.ts) publishes the accepted update to the document's lanes |
| `ListLanes` / `placed` | [`upsertDiscoveredDocumentsInTransaction`](../../../packages/client-sdk/src/data/persistence/documents/internal/discoveredDocumentUpsert.ts) defers a listed document that [`mapPendingCreateLocalIds`](../../../packages/client-sdk/src/data/persistence/documents/internal/pendingCreateAdoption.ts) maps to a pending create, and places a held one with [`discoveredDocumentPlacement`](../../../packages/client-sdk/src/data/persistence/documents/internal/discoveredDocumentPlacement.ts) and `replaceDocumentLinksBatch` |

The configuration has the folder the create targeted, another readable
folder, one the author cannot read, and two signers. The document under the
derived id starts as any of them made it in any folder, so it is either this
device's own create or a foreign one. Peers make up to three changes and get
no fairness; only the retry is fair.

It checks four safety properties and one liveness property:

- `AdoptedCreateIsOwn`: the device adopts only a document this user created,
  in the folder the create targets or now linked into exactly that folder;
- `UnreadableCreateIsReported`: a retry whose read the server refuses leaves
  the lost access recorded on the queued write;
- `PlacementFollowsHead`: once the adopted record's queued row committed and
  the device listed its lanes, the record sits where the verified head links
  the document;
- `OwnCreateSettles`: this device's own create is eventually and for good
  either adopted, or waiting for access it lost with that recorded. It is
  never left refused on every pass.

Five negative controls restore the current-placement check and refuse a stale
bundle (both break `OwnCreateSettles`), adopt any signer's create
(`AdoptedCreateIsOwn`), drop the refused read (`UnreadableCreateIsReported`),
and drop the seed on adoption (`PlacementFollowsHead`). The last one shows
what placement rests on: discovery leaves a pending create alone and its
watermark passes the listed document, so the adopted record is placed only
because its queued row commits and the lanes list the document again.

The scenarios are in
[`createRetryAfterPeerChange.test.ts`](../../../packages/bob-and-alice/src/scenarios/createRetryAfterPeerChange.test.ts)
and
[`createRetryAfterFolderChange.test.ts`](../../../packages/bob-and-alice/src/scenarios/createRetryAfterFolderChange.test.ts);
the adoption's unit tests are in
[`createAdoptionBirth.test.ts`](../../../packages/client-sdk/src/workflows/documents/create/createAdoptionBirth.test.ts).

The model leaves three things out. A foreign document under the id is refused
on every pass and the lane stays failed: an honest server commits only this
user's create under a derived id, and parking the refusal, as
[ContainerCreateAdoption](./ContainerCreateAdoption.md) does for folders, is
not modeled. The device's target is fixed: if its own user moves the unsent
document before the retry, the retry targets the new folder, the committed
document was born in the old one, and the adoption refuses it, which the
`gap:` scenario in `createRetryAfterFolderChange.test.ts` pins. Signatures,
checkpoints and the seed's settlement are abstracted; the seed's own rules
are in [QueuedDocumentCreate](./QueuedDocumentCreate.md).
