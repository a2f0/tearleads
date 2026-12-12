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
| `ListLanes` / `listingOwed` / `placed` | [`upsertDiscoveredDocumentsInTransaction`](../../../packages/client-sdk/src/data/persistence/documents/internal/discoveredDocumentUpsert.ts) defers a listed document that [`mapPendingCreateLocalIds`](../../../packages/client-sdk/src/data/persistence/documents/internal/pendingCreateAdoption.ts) maps to a pending create, and places a held one with [`discoveredDocumentPlacement`](../../../packages/client-sdk/src/data/persistence/documents/internal/discoveredDocumentPlacement.ts) and `replaceDocumentLinksBatch` |
| `deferred` / `KeepDeferredListing` | [`createDiscoveredDocumentVerifier`](../../../packages/client-sdk/src/workflows/container-contents/documentDiscovery/documentDiscoveryEvidence.ts) does not acknowledge a deferred document's staged candidates: `commit` backs them off with `defer` while [`isDocumentCreatePending`](../../../packages/client-sdk/src/data/persistence/documents/deferredDocumentDiscoveries.ts) holds, so the lane stays owed ([`documentLaneDiscoveryState`](../../../packages/client-sdk/src/workflows/container-contents/documentDiscovery/documentLaneDiscovery.ts)) |
| `Retry` releasing `deferred` | [`persistCreatedRemoteDocument`](../../../packages/client-sdk/src/stores/documents/documentStore/sync/createdDocumentPersistence.ts) calls [`releaseDeferredDocumentDiscoveries`](../../../packages/client-sdk/src/data/persistence/documents/deferredDocumentDiscoveries.ts) in the transaction that assigns the record its remote id, which makes the staged candidates due; [`emitReleasedDocumentListings`](../../../packages/client-sdk/src/workflows/documents/create/releasedListings.ts) then has a device-first reconciler list those lanes at once |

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
- `PlacementFollowsHead`: an adopted record with no listing owed sits where
  the verified head links the document, whether or not the retry had anything
  to send;
- `OwnCreateSettles`: this device's own create is eventually and for good
  either adopted, or waiting for access it lost with that recorded. It is
  never left refused on every pass.

Five negative controls restore the current-placement check and refuse a stale
bundle (both break `OwnCreateSettles`), adopt any signer's create
(`AdoptedCreateIsOwn`), drop the refused read (`UnreadableCreateIsReported`),
and acknowledge a pending create's listing (`PlacementFollowsHead`). The last
one shows what placement rests on. Discovery cannot bind a pending create to
a listed document, and the lane's watermark passes it. The adopted record's
queued row cannot be relied on to have the lanes list the document again: a
create whose seed already committed settles that row by content, and the API
publishes nothing. So the listing stays staged and becomes due when the
record takes its id.

The scenarios are in
[`createRetryAfterPeerChange.test.ts`](../../../packages/bob-and-alice/src/scenarios/createRetryAfterPeerChange.test.ts)
and
[`createRetryAfterFolderChange.test.ts`](../../../packages/bob-and-alice/src/scenarios/createRetryAfterFolderChange.test.ts);
the adoption's unit tests are in
[`createAdoptionBirth.test.ts`](../../../packages/client-sdk/src/workflows/documents/create/createAdoptionBirth.test.ts).

The model leaves four things out. A foreign document under the id is refused
on every pass and the lane stays failed: an honest server commits only this
user's create under a derived id, and parking the refusal, as
[ContainerCreateAdoption](./ContainerCreateAdoption.md) does for folders, is
not modeled. The staged listing's backoff is abstracted: the model treats a
released listing as owed at once, which is what the release and the
reconciler's wake give a device-first host; a host with no reconciler applies
it at its next listing of that folder. The device's target is fixed: if its own
user moves the unsent
document before the retry, the retry targets the new folder, the committed
document was born in the old one, and the adoption refuses it, which the
`gap:` scenario in `createRetryAfterFolderChange.test.ts` pins. Signatures,
checkpoints, the stale bundle's healing and the seed's settlement are
abstracted; the seed's own rules are in
[QueuedDocumentCreate](./QueuedDocumentCreate.md).
