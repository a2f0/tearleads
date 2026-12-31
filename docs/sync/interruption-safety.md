# Sync Interruption Safety

Multi-request [document](../glossary/content.md#document),
[container](../glossary/access.md#container), and attachment sync must survive request
failures, lost acknowledgements, local persistence failures, and retries. This
document lines up those [client workflows](./client-sync-ordering.md) with the
server's commit boundaries and names the regression tests that enforce each
guarantee. It covers only the flows listed here; it does not prove every
application workflow interruption-safe.

## Guarantees

### Stage cleanup never deletes promoted attachment bytes

An [attachment bind](../glossary/content.md#attachment-binding) promotes a
[multipart stage](../glossary/content.md#blob-stage) into a
[blob](../glossary/content.md#blob) in a database transaction. Promotion locks
the stage before checking its expiry and holds that lock through commit. Expiry
cleanup first updates each candidate to a durable expired state, which
serializes with that lock and returns no stage if promotion already consumed it;
only then does cleanup touch object storage. Object-store I/O happens after the
cleanup update commits, and a failed cleanup leaves an expired row for a later
sweep. Without this ordering, a cleanup that read a stage mid-promotion could
delete bytes the bind then committed as a live attachment, and no retry could
reconstruct them from the committed metadata.

The PostgreSQL regressions pause a real promotion both after its active-stage
read and after its database writes, and verify that cleanup cannot delete the
promoted bytes.

### Upload identity is durable before it is used

The client saves a new upload identity or resolved stage first and publishes it
in memory only after persistence succeeds and the store generation is still
current. A failed save therefore cannot leave a matching in-memory value that
makes the next attempt skip persistence and upload without the durable identity
needed to recover after a restart. Regression tests inject failures into both
the initial identity save and the later stage save, then verify that retries
persist the required state.

### A lost bind acknowledgement cannot strand an upload

A bind consumes its stage and permanently reserves its blob id. Normal recovery
adopts the matching active binding. If another device detaches or replaces that
binding first, it no longer appears in the
[active-slot](../glossary/content.md#attachment-slot) listing, and the server
rejects the old blob id as already used, even after
[garbage collection](./loro-e2ee-sync-protocol/attachments-and-consistency.md#orphan-blob-detection).

After a definitive stage absence or expiry, the document owner therefore reads
bindings afresh, evicting the API client's cached listing. A matching active
slot retains the identity for normal adoption; an unavailable listing retains
all retry state. An absent or replaced slot causes a durable identity
replacement and a new pass with fresh encryption material and a fresh blob id;
the replacement is persisted before upload. Tests cover the additional lookup
failing, the original binding still being active, the binding being removed,
and resuming from the resulting persisted state.

## Other recovery boundaries

| Flow | Recovery mechanism and practical limit |
| --- | --- |
| Document creation followed by content upload | Stable document ids allow adoption after `409 document_manifest_already_exists`. The client verifies the birth manifest's signer, organization, and birth container against the current or recorded prior create targets (`documents.create_target_container_ids`), so peer moves/deletes/rekeys adopt cleanly and own-device moves queue a peer-link-preserving `document.placement` delta; proven foreign collisions park terminally as `foreign_document_create` without stalling sibling writes, and pending content remains available for submission. |
| Container creation followed by offline moves or edits | Stable container ids allow adoption after `409 container_manifest_already_exists` or prior hydration by verifying epoch-1 `containerManifestHistory` (`signer`, `organizationId`, `systemSlot`). Untouched creates follow the verified remote head parent while offline local moves rebase an owed move onto that head parent; `container_cycle` defers with backoff, proven foreign collisions park terminally as `foreign_container_create`, and `404 container_not_found` widens parent-lane crawls until an atomic `deleted` tombstone settles an unedited birth seed or retains `dormant_container_metadata` for extra offline edits. |
| Document update submission and paginated pulls | Server updates are transactional and update ids are checked against accepted content. Client continuation checkpoints are validated; failed pages do not authorize discarding deferred writes. |
| Content-key rotation and sync | Inline rekeys and their outgoing updates commit together, carrying a writer-signed DEK bridge and keyring instead of re-uploading document history. Lost-response recovery refreshes the writer projection and retries with a fresh signed keyring. Conflicting recovery has a bounded retry budget. |
| Document move via link then unlink | The destination is linked before source links are removed. The durable move intent survives partial success and retries unfinished legs. During an outage the document can remain linked in both places. This is recoverable, but the whole move is not atomic. |
| Attachment staging, part upload, completion, and binding | Upload ids and crypto material survive retry. Ambiguous status failures retain the existing stage. Server completion can recover an assembled object whose completion-row update failed, after revalidating its bytes. |
| Attachment detach | The durable local detach marker remains until remote detach succeeds or a successful listing shows no active binding. |
| Remote document deletion | A coded missing-document response is only a discovery signal. Verified purge proof and local teardown commit together; an unavailable proof leaves local data intact. |

Retries are event-driven: reconnect, startup, further changes, or manual sync.
Permission failures and exhausted conflict-recovery budgets can remain
[parked](./edge-cases/model-and-statuses.md#queue-statuses) until their recovery
signal or a
manual retry. Preserved work does not imply continuous automatic retries during
an outage.

## Regression tests

- [`packages/api/src/services/blobs/multipartStageCleanup.pg.test.ts`](../../packages/api/src/services/blobs/multipartStageCleanup.pg.test.ts)
- [`packages/api-client/src/tests/blobs/ApiClient.attachmentRefresh.test.ts`](../../packages/api-client/src/tests/blobs/ApiClient.attachmentRefresh.test.ts)
- [`packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_upload_tests.rs`](../../packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_upload_tests.rs)
- [`packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_upload_edge_tests.rs`](../../packages/core/crates/tearleads-engine/src/sync/tests/sync_attachments_upload_edge_tests.rs)
- [`packages/core/crates/tearleads-engine/src/sync/steps/step_machine_attach_security_tests.rs`](../../packages/core/crates/tearleads-engine/src/sync/steps/step_machine_attach_security_tests.rs)

The PostgreSQL cleanup tests run in `bun run test:postgres-concurrency`.
