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
| `Init` / `signer` / `birth` | [`derive_stable_document_id`](../../../packages/core/crates/tearleads-engine/src/auth/mod.rs) gives the retry the id the lost create committed under; the API answers `document_manifest_already_exists`, which [`promote_local_document_in_container`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_promote.rs) routes to [`adopt_conflicted_document_manifest`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs) |
| `PeerMove` / `PeerLink` / `PeerUnlink` / `links` | another device's [`mutate_document_link_set`](../../../packages/core/crates/tearleads-engine/src/sync/document_link_set.rs) commits `DocumentLinkSetOp.Link` and `DocumentLinkSetOp.Unlink` events, which become the document's head |
| `PeerRekeyFolder` / `stale` | a folder move or revoke rotates the folder key; [`is_content_key_bundle_stale`](../../../packages/core/crates/tearleads-engine/src/sync/document_stale_heal.rs) detects the stale content-key bundle on the document's writer projection |
| `Retry` / `OwnCreate` / `AdoptByBirth` / `InTarget` | `adopt_conflicted_document_manifest` verifies the served projection via [`fetch_and_verify_document_projection`](../../../packages/core/crates/tearleads-engine/src/sync/executor_trust.rs), then [`birth_manifest_matches_create`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs) walks the verified manifest history back to its birth entry (`is_birth_manifest`) and compares the current and birth organization and birth container with the pending create's target |
| `CheckCreateSigner` / `Genuine` / `adopted` | `birth_manifest_matches_create` refuses a create signed by anyone other than the active author's user id |
| `Adoptable` / `AcceptStaleBundle` | [`verify_document_writer_projection`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_doc.rs) accepts a verified content-key bundle whose link-set manifest hash appears anywhere in the verified document manifest chain, as document sync does |
| `Readable` / `ReportRefusedRead` / `accessLost` / `outcome` | `adopt_conflicted_document_manifest` reads through `fetch_and_verify_document_projection`, records `write_access_denied` via [`set_document_sync_failure`](../../../packages/core/crates/tearleads-client/src/repos/documents.rs) on HTTP 403, and returns `LocalDocumentPromoteOutcome.AccessDenied` without failing the lane |
| `ListLanes` / `listingOwed` / `placed` | [`apply_document_lane_page`](../../../packages/core/crates/tearleads-engine/src/sync/containers_docs.rs) resolves each listed document via [`resolve_discovered_doc_record`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs) and [`adopt_local_only_document_on_discovery`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs), placing it with [`replace_document_container_links`](../../../packages/core/crates/tearleads-client/src/repos/document_projections.rs) and [`update_document_projection_container`](../../../packages/core/crates/tearleads-client/src/repos/document_projections.rs) |
| `deferred` / `KeepDeferredListing` | [`stage_pending_document_discoveries`](../../../packages/core/crates/tearleads-client/src/repos/document_discovery.rs) stages discovery candidates under a monotonic generation fence (`begin_discovery_generation`), and [`defer_pending_discovery`](../../../packages/core/crates/tearleads-client/src/repos/document_discovery.rs) backs off unacknowledged candidates instead of calling `acknowledge_pending_discoveries` while a create is pending |
| `Retry` releasing `deferred` | [`persist_promoted_local_document`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_promote.rs) and `adopt_conflicted_document_manifest` assign the remote id and refresh links via [`update_local_document_projection_and_links`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs) inside a savepoint, and [`apply_intent_replay_success`](../../../packages/core/crates/tearleads-engine-wasm/src/sync_intent_lanes.rs) requests follow-up sync or a container document-lane crawl (`request_document_lane_crawl`) |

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
the birth-manifest check itself lives in
[`executor_doc_adopt.rs`](../../../packages/core/crates/tearleads-engine/src/sync/executor_doc_adopt.rs).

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
