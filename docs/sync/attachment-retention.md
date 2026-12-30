# Attachment Retention

This document defines attachment/blob retention semantics for the
[access plane](../access-plane.md).

For shared protocol terminology, see [glossary.md](../glossary.md). The
objects a blob occupies, and when they are deleted, are in
[storage layout](../storage-layout.md#in-the-object-store).

## Retention Model

Attachment/blob retention is live-only.

The server retains attachment [blob](../glossary/content.md#blob) bytes,
[blob content-key](../glossary/keys.md#blob-content-key-bundle) epochs, and blob
content-key target rows only while at least one active `attachment_bindings` row
references that blob, plus the garbage-collection grace period after the last
one is removed.

When a signed attachment mutation deactivates an
[attachment binding](../glossary/content.md#attachment-binding) through
`attachment.detach` or a [same-slot](../glossary/content.md#attachment-slot)
`attachment.bind` replacement:

- the old binding is marked detached during the atomic mutation
- if another active binding still references the old blob, the blob and its
  content-key material remain live
- if no active binding references the old blob, the same transaction stamps
  `blobs.dereferencedAt`, starting the garbage-collection grace period
- after the grace period, GC locks a batch of up to 500 candidate blobs in id
  order (the order every blob-row lock follows) and then rechecks active
  reachability; a rebind revives a blob, otherwise GC records minimal
  verifiable document provenance in `blob_deletion_document_provenance` for any
  detached bindings still pointing to live documents in the blob's organization
  and then prunes the blob row, blob content-key epochs, blob content-key target
  rows, [write headers](../glossary/content.md#signed-write-header), and
  detached binding rows for the whole batch in one transaction
- a blob whose registry metadata does not match its live row is left in place
  without blocking the rest of its batch; when a batch transaction fails, GC
  retries each of its candidates in its own transaction
- a failed live-state reclaim records `blobs.reclaimAttemptedAt`; maintenance
  reserves capacity for new work and retries without changing the original
  `dereferencedAt` lifecycle timestamp
- the blob registry (`blob_audit_objects`) permanently retains the blob
  generation's `organizationId`, so pruned ids remain concealed from every
  other [organization](../glossary/principals.md#organization)
- pruning retains `blob_audit_objects.liveStorageKey` as durable
  physical-deletion work; maintenance records `objectDeleteAttemptedAt` before
  each try, reserves batch capacity for both new work and retries, and then
  clears the storage key, records `objectDeletedAt`, and atomically deletes the
  blob's transient `blob_deletion_document_provenance` rows after deletion
  succeeds (document purge and organization purge also clear affected
  provenance rows)
- object deletion or acknowledgement failures keep the durable row retryable
  and make the maintenance command fail after independent
  [stage](../glossary/content.md#blob-stage) cleanup finishes

![A bind promotes a multipart stage into a live blob, and an unbound stage expires. Removing the last active binding dereferences the blob; a rebind revives it, and otherwise GC prunes it after the grace period while the registry keeps its organization and drives deletion of the stored bytes.](../diagrams/blob-lifecycle.svg)

Detached attachment bindings are transient replacement metadata kept only until
garbage collection prunes their blobs after the retention grace period. While
the underlying blob still survives on the server (either dereferenced in the
24-hour grace period or still retained by another active binding), a writer with
current write access to the document can recover it through the document-scoped
recovery endpoints (`GET /documents/:documentId/attachments/recoverable`,
`GET /documents/:documentId/attachments/recoverable/:blobId/download`, and
`GET /documents/:documentId/attachments/recoverable/:blobId/bytes`) and
re-attach it with a fresh DEK wrapped to current container KEKs. Once GC prunes
the blob after the grace period, no historical attachment log or recovery index
remains.

## Product Semantics

The system guarantees live [document](../glossary/content.md#document) state and
live attachment availability, not durable attachment history.

Consequences:

- current document attachments remain downloadable while active bindings
  reference their blobs
- replacing or detaching an attachment removes it from active listing and
  live-only `GET /blobs/:blobId/(download|bytes)` immediately; while the
  dereferenced blob remains in the 24-hour GC grace period, writers on the
  document (never read-only or revoked users) can recover and re-attach it via
  `DocumentStore.restoreContent` and the document-scoped
  `/documents/:documentId/attachments/recoverable` routes before physical object
  deletion runs
- after the GC grace period, historical document updates may still contain
  encrypted metadata that once referenced an old attachment slot, but the system
  does not guarantee that old blob bytes remain fetchable beyond the grace
  period
- retained clients may still have local blob bytes in their local cache, but
  that is not a server retention guarantee
- fresh-client bootstrap replays retained document updates and live attachments,
  not every historical attachment version

### Pending deletion visibility

Root operators can inspect the read-only **Pending deletion** report under
**Root → Reports**. Organization admins and ordinary members have a
**Pending deletion** tab under **Org Manager → Usage**, restricted to their
organization:

- **Root operators** (`GET /root/blobs/pending-deletion`, audited) and
  **current organization admins**
  (`GET /organizations/:organizationId/blobs/pending-deletion`) see every
  pending deletion in scope, including lifecycle metadata for containers they
  cannot read; organization administration does not grant access to encrypted
  content.
- **Ordinary organization members**
  (`GET /organizations/:organizationId/blobs/pending-deletion/accessible`) see
  only a server-authorized subset. Visibility requires **both** current
  verified direct organization membership (`Members` or `Admins`) **and**
  current verified `read` access to at least one live document in the same
  organization holding either a detached `attachment_bindings` row (for
  `grace-period` and `eligible` blobs) or a `blob_deletion_document_provenance`
  row (for `deletion-pending` blobs). Organization attribution alone never
  authorizes a member, and knowledge of a blob ID grants no visibility.

Rules for the member-scoped view:

- **Multiple former bindings:** A blob previously bound to several documents is
  visible once if any former binding's live document is currently readable;
  unrelated documents and containers are never disclosed.
- **New grants, revocation, and departure:** Visibility tracks current signed
  container access and organization membership on every page. A newly granted
  read path exposes existing grace-period, eligible, or provenance-backed
  `deletion-pending` blobs on that document; revoking container access or
  purging the document omits them on subsequent pages; leaving or being removed
  from the organization refuses subsequent pages with `403`.
- **Bound roster profiles:** Because `Roster Profiles` is an independent
  organization root granted `Admins: admin` and `Members: read`, every active
  organization member holds verified `read` access on bound roster profile
  documents and sees their accessible pending blob deletions through the same
  live-document read check as every other readable document.
- **Lifecycle phase coverage and fail-closed provenance:** The member view
  covers `grace-period`, `eligible`, and `deletion-pending` blobs backed by
  verifiable live-document provenance. Live-state GC copies distinct
  `(blob_id, organization_id, document_id)` rows into
  `blob_deletion_document_provenance` atomically before deleting detached
  bindings, and clears them atomically when physical object deletion completes
  (and on document or organization purge). Legacy pruned rows written before
  provenance retention and blobs orphaned by `document.purge` have no live
  provenance rows and fail closed for non-admin members rather than treating
  organization ownership as member authorization.
- **Sealed cursors:** Member continuation cursors are AES-256-GCM sealed with a
  server secret and bound to `(userId, organizationId)` as AAD, so plaintext
  blob IDs and internal scan positions are never exposed and forged,
  cross-user, or cross-organization cursors are rejected. Authority is
  rechecked on every page before opening a cursor.

The queue reports encrypted byte sizes and lifecycle metadata, not file
contents, decryption keys, or object-store locations. It distinguishes the grace
period, eligibility for collection, and physical object deletion still pending
after live-state pruning. Reclaim and object-deletion attempt timestamps help
identify work that maintenance has retried.

The normal grace period is 24 hours from the last active reference being
removed. **Eligible after** is not a deletion deadline: hourly maintenance,
batch limits, retries, and rebinding can change the outcome. Refresh reads the
current server state; a reattached or physically deleted blob leaves the queue.
After live-state pruning, the original dereference time is no longer retained
and is not shown. The queue does not extend retention or provide recovery.

The metadata endpoints are
`GET /organizations/:organizationId/blobs/pending-deletion` (organization admin),
`GET /organizations/:organizationId/blobs/pending-deletion/accessible`
(permission-scoped organization member), and `GET /root/blobs/pending-deletion`
(audited root operator). All three are paginated; the root endpoint also accepts
an organization ID filter.

#### SDK queries

`tearleads.root.listPendingBlobDeletions(query?)` reads the operator queue,
optionally filtered by `organizationId`. From
`@tearleads/client-sdk/engine-workflows`, `listEnginePendingBlobDeletions`
reads the organization admin queue and
`listEngineAccessiblePendingBlobDeletions` reads the permission-scoped member
queue; the API verifies current authority on every page. All accept `cursor`
and `limit` (default 50, maximum 100) and return the public
`RootRequestOutcome<PendingBlobDeletionsPage>` type: `{ ok: true, data }` or
`{ ok: false, status, message }`. Local session/access changes suppress
in-flight outcomes with a null status.

The root entry point exports
[`PendingBlobDeletion`](../../packages/validators/src/response/pendingBlobDeletions.ts)
and
[`PendingBlobDeletionsPage`](../../packages/client-sdk/src/workflows/root/pendingBlobDeletions.ts).
Pages contain `blobs` and `nextAfterId`; pass that opaque continuation as
`cursor`, or stop when it is null. Snapshots are not cached. Status is
`grace-period`, `eligible`, or `deletion-pending`; eligibility is not a
guaranteed deletion time. This read-only surface exposes no content, storage
keys, download URLs, restore, or immediate deletion operation. Blob IDs accept
UUID versions 1–5, matching the existing blob route contract.

## Rationale

Keeping detached blobs as "history" would create the appearance of durable audit
retention without the properties an audit feature needs.

Useful historical attachment retention requires deciding:

- retention period and deletion policy
- signed or hash-linked manifests
- tombstones for removed attachments
- whether retained-but-revoked users can keep reading old attachment versions
- how historical attachment records relate to document update history and
  content-key rotations

The [container KEK keyring](../glossary/keys.md#container-kek-keyring) partly
answers how historical blob bytes are keyed after access shrink, and the
consequence is container-wide: retained blob ciphertext whose
[content key](../glossary/keys.md#content-key) is wrapped under a recoverable old
[container KEK](../glossary/keys.md#container-kek) is decryptable to every current
member through the sealed keyring — access shrink
[rotates](../glossary/keys.md#rotate) keys forward, it does not re-encrypt or orphan
history.
Pruned blob bytes remain unavailable for the opposite reason: the bytes no
longer exist, regardless of key reachability.

Those choices are larger than blob reachability GC, so detached binding rows are
not kept indefinitely as an implicit answer to them.

## Non-Goals

This retention model does not provide:

- durable old attachment bytes after replacement or detach
- server-side historical attachment replay
- detached binding retention as a history log
- signed attachment tombstones or manifests
- retroactive recovery of pruned blobs from the server

## Attachment History

The server keeps no separate attachment audit ledger. Each bind and detach is a
signed [access event](../glossary/access.md#access-event), persisted with its signed
body in `access_events`, and each staged blob carries a signed write header, so
a binding's authorship stays verifiable. Attach, replace, and detach register
every referenced blob generation in `blob_audit_objects` before live pruning can
remove its row; the registry records which generations existed and who owns
them, not when they were bound.

See [document-rekey-and-audit-history.md](./document-rekey-and-audit-history.md)
for what signed write headers do and do not detect.

## Operations

The API Worker's hourly Cron Trigger (`0 * * * *` in
[`packages/api/wrangler.jsonc`](../../packages/api/wrangler.jsonc)) runs blob
maintenance through
[`packages/api/src/worker/maintenance.ts`](../../packages/api/src/worker/maintenance.ts);
the trigger deploys with the Worker, so there is no separate timer to verify.
Each tier keeps its `BLOB_GC_HEALTHCHECK_URL` in
`.secrets/<tier>/healthchecks.env`; the API deploy refuses to run without an
`https` URL and syncs it as a Worker secret. Only the ping URL is deployed, not
a Healthchecks management API key.
[`packages/api/src/worker/healthchecks.ts`](../../packages/api/src/worker/healthchecks.ts)
sends the start, success, and failure pings around each run. A run that throws
sends the failure signal; a missing success signal also detects a disabled
trigger or a terminated run. Healthchecks requests are best-effort, so an
unavailable monitoring provider cannot prevent reclamation, and they carry no
blob identifiers or application data.

A failed run is reported as a background failure to the API's error reporting
and rejects, so the Cron run is recorded as failed. Object-store cleanup
failures, including expired multipart stages, stay durable for a later run but
fail the current run rather than sending a false success ping.

To run the same maintenance on demand:

```sh
API_DATABASE=postgres bun packages/api/scripts/blobGc.ts [--grace-ms <n>] [--limit <n>]
```
