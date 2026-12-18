# Loro E2EE Sync Protocol: Attachments And Consistency

Part of [Loro E2EE sync protocol](../loro-e2ee-sync-protocol.md).

## Attachment Semantics

The contract separates encrypted document sync from server-visible signed
attachment binding mutations:

1. `POST /blobs/stages/multipart` to initiate a stage, then upload its parts;
   there is no completion request, because the bind completes the stage
2. `POST /blobs/:blobId/attachment-bindings`
3. `POST /blobs/:blobId/attachment-bindings/:bindingId/detach`
4. `POST /documents/:documentId/sync` for the encrypted Loro update that
   makes the attachment visible in document content

For an existing remote document, clients may probe
`POST /documents/:documentId/sync` with no outgoing updates before
committing a pending local attachment draft. That probe refreshes the current
signed document manifest, content-key bundle, and target state before the
attachment mutation.

Attachment listing returns the blob content-key bundle for each active
binding; bind responses acknowledge by hash. Blob reads return only encrypted
bytes and digest metadata, so clients use the listing bundle plus verified
document/container access material to unwrap the blob content key.

The blob binding route validates:

- signed `attachment.bind` event and body, expected blob/document/slot/previous
  binding ids, current document manifest hash, and `documentVersionVector`
  (plus optional `processedThroughUpdateId` and `documentSync`)
- [authorizing container paths](../../glossary/access.md#authorizing-container-path)
  and referenced principal policy state, plus optional signed
  [container rekeys](../../glossary/keys.md#rekey)
- staged blob ownership/expiry when a staged blob is supplied
- staged encrypted blob bytes carry a fresh per-record AES-GCM IV committed by
  the staged object hash and signed blob write header
- blob content-key submission against the new binding's current derived KEK
  targets, preserving other bindings' stored envelopes under the blob lock
- signed staged blob write header when bytes are promoted

Blob staged bytes and document updates use the
[content-record encryption suite](../../cipher-suites.md#aes-256-gcm-symmetric)
`aes-256-gcm-hkdf-sha256-record-key`. Document and blob content-key targets use
`tearleads.{document,blob}.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek`:
ML-KEM-1024 encapsulated to the container's verified public key plus HKDF-SHA-256
and AES-GCM with canonical AAD binding suite, object, epoch, target, and public
key fingerprint, separate from the HKDF content-record suite.

The blob detach route validates:

- signed `attachment.detach` event and body
- expected blob id, document id, slot id, and binding id
- current document manifest hash and `documentVersionVector` (plus optional
  `processedThroughUpdateId`)
- authorizing container paths and referenced principal policy state
- optional signed container rekeys

If an attachment mutation succeeds:

- staged blobs are promoted to committed blob objects when supplied
- requested binding replacements/detaches are persisted
- when no active binding references a blob, the mutation stamps
  `dereferencedAt` and starts the garbage-collection grace period
- a bind during the grace period revives the blob; otherwise GC locks it (with
  the rest of its batch, in id order) and rechecks it before pruning the live
  row, content-key material, write header, and detached bindings
- `blob_audit_objects` retains the storage key as durable physical-object
  deletion work until maintenance records a successful deletion
- affected blob key targets are recomputed and persisted

Because encrypted Loro updates do not expose `referencedSlotIds[]`, the server
cannot prove that a document update references only active
[attachment slots](../../glossary/content.md#attachment-slot). The authoritative
server-visible attachment state is the signed binding metadata.

### Why `slotId` Instead Of `bindingId`

The API contract intentionally uses opaque stable `slotId` values for Loro
references, not server-generated `bindingId` values.

Reason:

- a new binding id does not exist until the atomic commit lands
- the client can know and reference a stable opaque slot before the server
  generates the replacement binding
- semantic labels such as `front` and `back` remain client-local, while the
  server only sees opaque attachment identities

## Loro And Attachments

The split is:

- Loro sync transports encrypted document updates.
- Attachment sync transports visible document-to-blob reference metadata.

The note editor may store attachment IDs inside Loro content, for example to
render inline placeholders or cards, but the server never parses or indexes
encrypted Loro diffs to answer attachment questions.

Human-meaningful attachment semantics such as `front`, `back`, `cover`, or
`inline` are not server-visible; the visible field is an opaque `slotId`.
Authoritative attach/detach state therefore lives beside Loro, not inside opaque
encrypted diffs; note content may carry a slot reference only for the editor.

Consequently:

- document access derives from linked containers
- blob access derives from active attachment bindings and linked documents

That makes attach and detach part of the access-derivation graph even though
they remain outside encrypted Loro payloads.

## Server Indexing

Loro update spans are indexed for causal sync and attachment metadata for lookup
and GC; neither requires server-side plaintext inspection, so a declared span is
[advisory](../advisory-op-spans.md). Attachment indexes derive from explicit
attachment metadata, never from mining encrypted Loro diffs.

## Orphan Blob Detection

Clients maintain no reference counts. Reachability is server-authoritative: a
committed blob is live while at least one active attachment binding references
it. Documents have no branches or retained snapshots, so active bindings are the
only reachability roots.

Blob states:

- staged only
  - expires and is cleaned up automatically; only a bind promotes it
- attached
  - live and reachable
- detached but still referenced by another active binding
  - not orphaned
- detached and referenced by no active binding
  - GC eligible after the grace period

## Upload / Permission Change Race

Consider a note containing a driver's license with front and back photos. A
client stages encrypted blob bytes and prepares the attachment commit, and
group membership changes before the commit reaches the server.

The commit fails closed:

- the signed bind body commits to the document manifest hash, the authorizing
  container path references to the current container manifest heads, and the
  blob content-key bundle to the derived target hash that the client planned
  against
- the server rejects the commit with `409 attachment_access_state_stale` if any
  cited container head, document link-set head, or blob KEK target set is stale
  (leaving the completed stage intact), or with `403` if the caller no longer
  has write permission

Because staged bytes are encrypted under the blob's random content key rather
than container KEKs, the client evicts the stale writer projection, re-wraps
the same content key to the new container KEK targets, drops any carried
`documentSync` signed against the old access state, re-signs the bind event and
write header, and retries against the kept stage without re-uploading bytes
(bounded by `MAX_ACCESS_STATE_REFRESHES`). Detach performs the same bounded
projection refresh on `409 attachment_access_state_stale`. See
[Access-State Currency And Stage-Reusing Replan](../../protocol-specification/tlp-05-blobs.md#access-state-currency-and-stage-reusing-replan)
and
[`AttachmentBindAccessState.tla`](../../../formal/tla/blob-attachments/AttachmentBindAccessState.tla).

## Read-After-Write Consistency

Loro causal metadata does not, by itself, solve database replication lag.
Document sync carries a consistency token: the client sends its last recorded
`commitLsn` as `minLsn`, and the server refuses (`503`) a read whose database
position has not reached it. Registration returns the `commitLsn` read after its
transaction, recorded for every document it seeded. Attachment metadata routes
carry no consistency token.
