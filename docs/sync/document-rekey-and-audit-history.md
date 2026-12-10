# Document Rekey, Content-Key Rotation, And Write History

This document defines document [rekey](../glossary/keys.md#rekey), content-key
rotation via sealed DEK keyrings, offline merge handling, and how accepted
document write history is authenticated.

For shared protocol terminology, see [glossary.md](../glossary.md).

It is separate from the signed group / organization
[policy-state](../glossary/principals.md#principal-policy-state) design, which
protects who should have access. This document covers how document content and
history behave when [access epochs](../glossary/access.md#access-epoch) change.

## Behavior

### Document Updates Are Epoch-Bound

- each encrypted [Loro update](../glossary/content.md#loro-update) records the
  link-set `accessEpoch` under which it was accepted, while its signed
  `writeHeader` names the `contentKeyEpoch` of the document
  [DEK](../glossary/keys.md#dek) that encrypted it
- each encrypted Loro update is encrypted with the document DEK for its
  `writeHeader.contentKeyEpoch`
- a client decrypts each update only with the verified DEK for its
  `writeHeader.contentKeyEpoch` (from the current bundle or historical
  `contentKeyBundles[]` served alongside older updates)

So a client does not replay arbitrary mixed-epoch document history with a
single key. Once a document DEK [rotates](../glossary/keys.md#rotate), subsequent
updates are expected to use the new content-key epoch's DEK.

### Rewrap Reuses The Active DEK

When a target change is additive, the client can keep using the prior
document DEK, materialize a current-epoch
[content-key bundle](../glossary/keys.md#content-key-bundle) for the expanded target
set, and retry any local pending Loro updates under the new epoch.

This
[additive-access path](../keying-design/container-keks.md#additive-versus-subtractive-changes)
keeps the active DEK and does not advance the content-key epoch.

### Rotate Seals Historical DEKs For Later Writes

When access shrinks (such as an unlink) or a linked container KEK rotates, the
client does not reuse the previous epoch's document DEK for later writes.
Instead, a retained writer generates a fresh DEK at the next content-key epoch,
seals a write-once
[predecessor bridge](../glossary/keys.md#document-dek-predecessor-bridge)
(`predecessorBridge`) and fixed-width
[sealed keyring](../glossary/keys.md#document-dek-keyring) (`sealedKeyring`)
over prior DEKs (`1 .. e - 1`), wraps the new DEK to every remaining linked
container's current KEK public key, and signs the
`SignedDocumentContentKeyBundle`.

Distinction:

- old ciphertext remains valid under its original epoch's DEK
- later writes move to the new epoch's DEK
- the `predecessorBridge` and `sealedKeyring` give authorized readers O(1)
  cold-device access to prior epoch DEKs without rebuilding or uploading a
  rotation baseline

![Document DEK rotation and cold-device recovery: each epoch-advancing rotation seals a write-once predecessorBridge and fixed-width sealedKeyring under HKDF seal keys derived from the new DEK. Readers recover historical DEKs in O(1) from the current bundle's sealedKeyring, falling back to per-epoch container KEK wraps or paged GET /documents/:documentId/dek-log.](../diagrams/document-dek-keyring.svg)

### Blob History Is Live-Only

[Blob](../glossary/content.md#blob) GC is based on active attachment
reachability, not historical document replay. If a blob is no longer referenced
by any active `attachment_bindings`, attachment bind/detach cleanup stamps `dereferencedAt`
and starts a grace period. A bind during that window revives the blob. After the
grace period, GC locks and rechecks reachability before pruning the blob row,
blob content-key epochs, blob content-key target rows, write header, and
detached binding rows. The blob registry (`blob_audit_objects`) retains durable
physical-deletion work. If another
[active binding](../glossary/content.md#attachment-binding) still references the
blob, the live rows remain until the final active binding is deactivated.

Historical attachment bytes are therefore not durable. Detached bindings are
transient replacement metadata, not an attachment history log. Document update
history and attachment/blob history thus have different retention properties.

The attachment/blob retention policy is defined in
[attachment-retention.md](./attachment-retention.md).

### Signed Write Headers Authenticate History

Every retained document update and every attachment blob carries the writer
device's [signed write header](../glossary/content.md#signed-write-header), and
clients verify it on every synced record (see [Write
Integrity](#write-integrity)). Integrity of accepted history therefore does not
rest on server bookkeeping. The server keeps no separate audit ledger for
document updates, while `blob_audit_objects` registers every blob generation an
attachment binding referenced.

## Content-Key Rotation Model

### Any Retained Authorized Client Can Win

If access changes force a rotate (an unlink or a stale content-key bundle on
sync), any still-authorized writer that can unwrap the prior epoch's DEK can:

1. unwrap the previous epoch's DEK (and historical DEKs from the prior
   `sealedKeyring` or `GET /documents/{documentId}/dek-log` when needed)
2. generate a fresh document DEK for the next epoch
3. seal the write-once `predecessorBridge` and fixed-width `sealedKeyring`
4. wrap the new DEK to every remaining linked container's verified current KEK
   public key and submit the writer-signed `contentKeyBundle`

The first valid writer for the new epoch becomes the canonical bundle winner
for that epoch.

### Retained History And Verification

The server retains every original encrypted document update in
`document_updates`; there is no document-payload GC or pruner, and no rotation
baseline replaces earlier ciphertext. Every reader replays the retained updates
in commit order, unwrapping historical epoch DEKs through the current bundle's
`sealedKeyring` (or `GET /documents/{documentId}/dek-log` via retained wraps
and `predecessorBridge`s if a keyring is damaged).

Any authorized writer may author a content-key rotation, keeping lazy healing
independent of an administrator or original creator. A reader that wants to
check its local durable history against the server's retained signed updates
can run
[history verification](../developer/client-sdk/document-history.md#verifying-history)
(`documents.verifyHistory`), which pulls the full stream from a null version,
verifies every write header, hash, commitment, and decoded Loro span, and
compares the rebuild operation-for-operation with local history. It has these
limits:

- it needs every historical epoch key reachable; otherwise it reports the epoch
  it could not reach
- a server that withholds updates is
  [not detected](#what-signed-headers-do-not-detect)

### There Must Be Only One Canonical Bundle Per Epoch

Once a current-epoch document bundle exists, later writes for that same epoch
should not be allowed to replace it with a different DEK for the same recipient
set.

Rule:

- if no current-epoch bundle exists yet, one client may seed it
- if a current-epoch bundle already exists and another client proposes a
  different bundle for that same epoch, do not accept updates encrypted under
  the proposed bundle; sync rejects with `409 document_sync_state_stale` (or
  `400` if a carry submission changes the epoch's `contentKeyCommitment`)
  without echoing the active bundle, and non-sync commit paths reject with `409`
- the losing client refetches the writer projection to adopt the canonical
  current-epoch bundle, replans, and re-emits from local state if needed

Without this rule, multiple clients can seed different DEKs for the same epoch
and strand accepted updates behind the losing DEK.

## Offline Clients And Pending Edits

### Still-Authorized Offline Clients

If a client remains authorized but was offline during the rotate:

- already-uploaded edits are recoverable from the server's encrypted update
  stream using the current bundle's `sealedKeyring` and retained epoch bundles
- local-only edits remain in the client's durable CRDT queue and history

The recovery path is:

1. keep the local CRDT state and queued updates
2. sync and adopt the canonical current-epoch content-key bundle
3. merge any remote updates with local state
4. encrypt and submit the queued local updates under the canonical
   current-epoch DEK

Local durable-history compaction does not flatten the CRDT. It periodically
exports a full-history Loro snapshot as a checkpoint and deletes only covered
tail rows that sync has settled. The checkpoint still carries the complete
operation history needed for merging, rotation, and recovery.

### Revoked Offline Clients

If a client lost write access before reconnecting, later writes should be
rejected when it comes back online — not because the edits are
unrepresentable, but because they come from a
[principal](../glossary/principals.md#principal) that is no longer authorized.

If desired, revoked offline edits can be preserved as local drafts or forks,
but they should not be accepted as canonical writes after revocation.

## Historical Replay And Fresh-Client Bootstrap

Two kinds of client differ:

- a retained client that already has prior document state and old key material
- a fresh client that has access now but has never downloaded the older epochs

Fresh-client bootstrap is the supported recovery path: a pristine client unwraps
the current container KEK from its recipient wrap, opens the container's sealed
keyring for any needed historical KEKs, unwraps the current document DEK and
opens its `sealedKeyring` to recover every prior content-key epoch in O(1),
and replays the retained update stream with no local copy and no other client
online.

## Write Integrity

Signed policy state protects authorization inputs:

- signed group / organization snapshots
- hash-chained policy-state versions
- signed [access manifests](../glossary/access.md#access-manifest) that reference
  those policy states

Document content history is protected separately, by a per-device signed write
header on every content record.

### Signed Write Headers

Every accepted document update stores the writer's signed write header in
`document_content_write_headers`; attachment blobs store theirs in
`blob_content_write_headers`. The header commits to:

- the organization, object, content-key epoch, encryption suite, and content
  record id
- the access manifest hash and [key-target hash](../glossary/keys.md#target-hash)
  the write was authorized under, plus the dependency manifest hashes it cites
- `ciphertextHash` over the encrypted record
- `metadataHash` over the update id, the partial and dependency version
  vectors, and the record-key-derived plaintext HMAC
- the writer's user id, device id, and signing-key fingerprint, and `signedAt`

The API verifies the header before it accepts an update. Every client verifies
it again on every synced update: it recomputes the ciphertext hash and the
metadata hash from the served record and checks the writer's signature
([`packages/client-sdk/src/data/documents/shared/sync/syncResponses.ts`](../../packages/client-sdk/src/data/documents/shared/sync/syncResponses.ts)).
A tampered ciphertext, version vector, or plaintext HMAC therefore
[fails closed](../glossary/access.md#fail-closed) on the client.

Signatures are per device, matching how CRDT authorship behaves: several
devices of one user author concurrently and each signs with its own key.

### Change Times

Every change in the encrypted Loro state records when it was committed. Each
authoring document is created with Loro timestamp recording on
([`changeTimestamps.ts`](../../packages/loro/src/changeTimestamps.ts)), so a
change carries the writer's Unix time in seconds, and a writer's consecutive
commits share one change only while they fall within
`DOCUMENT_CHANGE_MERGE_INTERVAL_SECONDS` of its timestamp. These times are:

- inside the ciphertext, so the server learns nothing it could not already
  infer from upload times
- part of the operation log, so they survive upload merging and local
  checkpoint compaction, and
  [history verification](../developer/client-sdk/document-history.md#verifying-history)
  covers them
- self-reported by the writing device, and never earlier than the newest time
  the document already holds, so one device whose clock runs ahead moves every
  later change forward with it

A signed write header's `signedAt` and the update's server `createdAt` are the
independent upper bounds on when a change was made. Each
[attribution range](../api-architecture.md) carries both for the upload that
first delivered it: `createdAt` is the server's own clock, and `signedAt` is
the writer's, authenticated but self-reported like the change time itself. A
reader that shows a change's time can therefore show the lesser of that time
and the `createdAt` of the upload that delivered the change's first operation,
which bounds a clock that ran ahead; a clock that ran behind has no such
bound.

### What Signed Headers Do Not Detect

Signed headers authenticate each record. They do not prove that the server
served every record. Tail deletion (the server dropping the newest updates) and
a database restored from backup are not detectable by a fresh device, which has
no earlier view to compare against. A retained device keeps its local history.

Detecting either needs a
[transparency log](../security-guarantees/boundaries.md#transparency-requires-a-pinned-view-or-witnessing)
whose signed tree heads clients pin. The server keeps no unsigned per-document
hash chain: a chain the server computes, stores, and never serves is no stronger
than the rows it covers, and a restored backup carries a self-consistent chain.

## Storage Decomposition

The persistence seams are:

- encrypted document updates in `document_updates`
- causal sync indexing in `document_update_spans`
- signed write headers in `document_content_write_headers` and
  `blob_content_write_headers`
- live blob reachability in `attachment_bindings`
- the blob registry in `blob_audit_objects`
- [access-plane](../access-plane.md) material in signed access manifest
  [heads](../glossary/sync.md#head) and key-target tables
- live blob metadata and object-store keys in `blobs`

The server retains every original encrypted document update in
`document_updates`.

### `blob_audit_objects`

The blob registry: one row per blob generation an attachment binding has
referenced.

Columns:

- `blob_id UUID PRIMARY KEY`
- `organization_id UUID NOT NULL`
- `sha256 TEXT NOT NULL`
- `byte_length BIGINT NOT NULL`
- `live_storage_key TEXT`
- `retention_mode TEXT NOT NULL`
- `historical_bytes_retained BOOLEAN NOT NULL`
- `pruned_at TIMESTAMP`
- `object_delete_attempted_at TIMESTAMP`
- `object_deleted_at TIMESTAMP`
- `created_at TIMESTAMP NOT NULL DEFAULT now()`

The only supported values are `retention_mode = 'live_only'` and
`historical_bytes_retained = false`.

The registry keeps blob metadata, not old bytes. After `pruned_at`, the key is
pending work. `object_delete_attempted_at` rotates retries; success clears the
key and records `object_deleted_at`. Blob GC, blob authorization (a registered
id is never promoted again and is concealed from other organizations), and
organization purge read it.

### Wrapped-Key Material

The server keeps no history-side wrapped-key or key-target tables. Each signed
write header names the access manifest hash and key-target hash its write was
authorized under.

### Historical Replay Scope

The server does **not** promise:

- historical blob download after a blob has been pruned from the live `blobs`
  table
- wrapped-DEK or key-target retention for pruned blobs (by contrast, document
  `document_content_key_epochs` and `document_content_key_targets` remain
  retained until document purge for fresh-client replay and history
  verification)
- a history of attachment bind, replace, and detach events; detached bindings
  are transient replacement metadata, and the registry records which blob
  generations existed, not when they were bound

The server promises:

- every accepted document update is retained with its signed write header
- every blob generation an attachment referenced stays registered to its
  organization after live pruning

### Write-Path Boundaries

Write headers, update rows, and registry rows are written inside the same
transactions as the live writes.

#### `POST /documents/:documentId/sync`

When new active-epoch updates are accepted, the transaction:

- verifies and stores each update's signed write header in
  `document_content_write_headers`
- writes `document_updates` and `document_update_spans`

Only updates the transaction inserts are written, so a retried sync stays
idempotent.

#### blob attachment bind/detach

When structural attachment changes are accepted through
`POST /blobs/:blobId/attachment-bindings` or
`POST /blobs/:blobId/attachment-bindings/:bindingId/detach`, the transaction:

- mutates `attachment_bindings`, blob content-key rows, and live blobs
- registers, before live pruning can delete the rows the registry copies from,
  a `blob_audit_objects` row for each newly referenced blob (the bound blob
  and, on replace, the previous one)

Live GC never deletes registry rows; pruning stamps them and keeps the storage
key as deletion work.
