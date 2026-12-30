# TLP-05: Blobs & Attachments Protocol

Part of the [protocol specification](../protocol-specification.md)
(`draft-tearleads-protocol-00`). Normative keywords follow `TLP-01`
([tlp-01-foundations.md](./tlp-01-foundations.md#status-and-normative-conventions)).
A blob's object key and binary chunk layout are specified in
[storage layout](../storage-layout.md#in-the-object-store).

## Blob Stage Protocol

Blob bytes **MUST** be staged in object storage before attachment binding (see
[permissions.md](../permissions.md#container-document-and-blob-permission-matrix)
for staging, bind, detach, and read authorization) via:

- `POST /blobs/stages/multipart`
- `GET /blobs/stages/multipart/:stageId`
- `POST /blobs/stages/multipart/:stageId/parts/:partNumber/upload`

![A bind promotes a multipart stage into a live blob, and an unbound stage expires. Removing the last active binding dereferences the blob; a rebind revives it, and otherwise GC prunes it after the grace period while the registry keeps its organization and drives deletion of the stored bytes.](../diagrams/blob-lifecycle.svg)

### Multipart Initiation And Upload Sources (`TLP-05-R01`)

[`InitiateMultipartBlobStageRequest`](../../packages/validators/src/request/blob.ts)
declares the completed encrypted object's `organizationId`, `byteLength`,
`sha256`, and `firstParts` (1–4 parts matching upload concurrency, each with
part number, exact byte length, and base64 `Content-MD5`).

- Callers **MUST** hold direct organization access. Before creating an upload,
  the API **MUST** refuse `firstParts` that repeat a number, exceed the
  declared object alone or together, or name a part number unreachable with
  5 MiB parts.
- The response's `partUploads` returns one five-minute signed `UploadPart` URL
  per first part (scoped to key, upload id, part number, checksum, and exact
  byte length); later parts and expired-URL renewals authorize one at a time.
  Clients send `application/octet-stream` directly to object storage and
  confirm the returned ETag. URL expiry **MUST NOT** invalidate uploaded parts
  or extend the one-hour stage.

### Idempotent Bind-Time Assembly (`TLP-05-R02`)

There is no standalone completion route; attachment binding completes the
stage before opening its commit transaction:

- The API assembles contiguous parts `1..k` whose stored lengths sum to exact
  `byteLength` (stray parts numbered past `k` are excluded) and verifies object
  length and SHA-256 against the stage, deleting mismatched objects and
  refusing with `409`.
- Missing parts, gaps (the `409` names the first missing part), or wrong total
  length **MUST** refuse before consuming the multipart upload so missing parts
  can still be uploaded.
- Completion is idempotent: already-complete stages are reused, objects
  assembled before a lost state flip are re-verified before adoption, and a
  bind finding the upload consumed re-reads the stage to adopt a concurrent
  bind's completion. The stage is marked complete once the digest matches
  (before envelope-header checks), so malformed envelopes fail (`400`) with the
  stage left complete.

### Object Keys, Organization Scope, And Stage Replacement (`TLP-05-R03` – `TLP-05-R04`)

- **`TLP-05-R03` (Organization-bound keys & GC):** The API stores only
  multipart metadata in `blob_stages` (never JSON-encoding encrypted payload
  bytes into Postgres). Staged objects **MUST NOT** be readable as committed
  blobs until promoted by a successful bind; expired or incomplete stages fail
  closed. Object keys are
  `organizations/<organizationId>/blob-stages/<stageId>` and stay unchanged
  after promotion. The stage's immutable `organizationId` **MUST** match the
  destination document's verified organization (even when the uploader belongs
  to both); clients **MUST** check `organizationId` on initiation/status
  responses before resuming. Stage persistence rechecks organization access
  under the organization row lock after object-store initiation, aborting the
  upload if a purge won the race. GC retains full key and organization, checks
  their agreement before deletion, and drains org stages before finalizing org
  purge.
- **`TLP-05-R04` (Positive replacement proofs):** Clients replacing a persisted
  resumable stage **MUST** require exact status-and-code proof from
  `GET /blobs/stages/multipart/:stageId`; uncoded, malformed, unknown,
  cross-status, proxy, or unrelated errors are terminal:

| Status & Code | Meaning | Normative Client Action |
| --- | --- | --- |
| `404 multipart_blob_stage_not_found` | Stage row, multipart upload, or completed staged object absent (after checking for lost completion flip and converging surviving objects) | **MAY** open a fresh stage |
| `409 multipart_blob_stage_expired` | One-hour stage lifetime elapsed | **MAY** open a fresh stage |

## Attachment Bind, Replace, Detach, And Slots

Attachment slots are opaque stable identifiers (`slotId`) inside a document; a
slot has at most one active binding. Same-slot replacement signs a new
`attachment.bind` event whose `expectedBindingId` names the active binding
being replaced.

![Attachment bind access-state and document-version preconditions: POST /blobs/:blobId/attachment-bindings completes the stage, checks write authority and access-state currency (409 attachment_access_state_stale triggers up to 3 stage-reusing replans), checks documentVersionVector after processedThroughUpdateId (409 attachment_document_changed triggers pull and slot re-check), then promotes the stage and acknowledges by hash.](../diagrams/attachment-version-precondition.svg)

### Bind Request, Verification, And Hash Acknowledgement (`TLP-05-R05` – `TLP-05-R06`)

Binding uses `POST /blobs/:blobId/attachment-bindings`
([`BlobAttachmentBindRequest`](../../packages/validators/src/request/blob.ts)),
carrying:

- signed `attachment.bind` event (`objectKind: "blob"`, dependency manifest
  hashes for the document and linked container heads) and body committing
  `bindingId`, `blobId`, `documentId`, `slotId`, `expectedBindingId`, and
  `documentManifestHash`;
- `authorizingContainerPathRefs` (API resolves the document manifest from its
  own store) and optional `containerRekeys[]`;
- [blob content-key bundle](../glossary/keys.md#blob-content-key-bundle) and
  optional `stagedBlob` (`stageId` + signed blob write header);
- required `documentVersionVector` (Loro version vector checked against the
  slot) and optional `processedThroughUpdateId` (sent only when
  `documentVersionVector` covers every update imported through that
  [processed cursor](../sync/advisory-op-spans.md#the-processed-cursor));
- optional `documentSync` (deferred first update from an empty start, no
  container rekeys, within sync request limits).

Normative bind verification and acknowledgement rules:

- **`TLP-05-R05` (Bind verification & atomic commit):** The API **MUST** verify
  signer/session agreement, active document manifest and authorizing paths,
  referenced principal policies, `expectedBindingId`, the
  [document version precondition](#document-version-precondition), staged blob
  ownership/expiry (or existing blob presence), exact new-binding KEK target
  scope (refusing any other binding in the submission), and write-header
  agreement (`blobId`, blob access manifest hash, `contentKeyEpoch`,
  [target hash](../glossary/keys.md#target-hash), `ciphertextHash === stage
  sha256`, writer identity). On pass, it promotes staged bytes, detaches any
  replaced slot binding, persists merged blob targets (preserving all other
  bindings' envelopes byte-for-byte under the blob row lock) and recomputed
  target hash, stores the write header, registers `blob_audit_objects`, and
  touches the document and linked containers.
- **`TLP-05-R06` (Hash acknowledgement & carried `documentSync`):**
  [`BlobAttachmentBindResponse`](../../packages/validators/src/response/blob.ts)
  acknowledges by hash (`bindingId`, `previousBindingId`,
  `documentManifestHash`, `eventHash`, `contentKeyEpoch`, `writeHeaderHash`,
  `blobKeyTargetHash`, `blobAccessManifestHash`); clients **MUST** compare
  every hash against what they signed, and the bind's
  [realtime hint](../developer/api/realtime-hints.md) names the resolved target
  containers. When `documentSync` is present, the API locks the document head
  `FOR UPDATE` (instead of `FOR SHARE`) and the update's authorizing container
  heads before any blob row to preserve global lock order
  (`container head -> document head -> blob row`), committing the update under
  full sync checks (`TLP-04-R09`) or rolling back the entire bind (`409` if the
  update requires a head the bind did not lock). The response's `documentSync`
  acknowledges the accepted update ids, the post-commit position, and its mode
  (matching `initialSync`), and the realtime hint also names those update ids.
  Explorer import uses this for single-attachment creations; clients settle
  their queued row only when acknowledged (a lost response leaves the row
  queued, with slot adoption and update-id recovery unchanged), retrying once
  without `documentSync` on `400`/`403`/`404`/`409` refusals other than
  `attachment_document_changed` or `attachment_access_state_stale`.

### Access-State Currency And Stage-Reusing Replan

- **`TLP-05-R07` (Stage-reusing replan):** Under its transaction locks, if a
  concurrent container recitation, group policy commit, KEK rotation, or
  document link change advanced a container manifest head, document link-set
  head, or derived blob KEK targets, the API **MUST** refuse bind or detach
  with `409 attachment_access_state_stale` without consuming or deleting the
  completed stage. Stale KEK parent edges needing a container rekey, malformed
  dependencies, slot-generation conflicts, and already-existing blob IDs remain
  uncoded `409`s (cited deleted path rows return `409 container_unavailable`;
  see [`blobMutationError.ts`](../../packages/validators/src/response/blobMutationError.ts)).
- Because staged ciphertext is encrypted under the blob's random 32-byte
  content key rather than container KEKs, the attachment upload workflow
  ([`upload.rs`](../../packages/core/crates/tearleads-engine/src/sync/attachments/upload.rs),
  [`step_attach_upload.rs`](../../packages/core/crates/tearleads-engine/src/sync/steps/attach/step_attach_upload.rs))
  **MUST NOT** re-encrypt or re-upload bytes on
  `409 attachment_access_state_stale`: it evicts the cached projection,
  verifies a fresh projection (refusing organization changes with
  `KeyingVerificationError`), re-wraps the same key, drops any carried
  `documentSync` (so it syncs independently), re-signs against the kept
  `stageId`, and retries up to
  [`MAX_ACCESS_STATE_REFRESHES`](../../packages/core/crates/tearleads-engine/src/sync/attachments/upload.rs)
  (`3`) times per call (detach performs the same bounded refresh).

### Document Version Precondition

Because `expectedBindingId` cannot see encrypted document edits that remove or
replace a slot, binds and detaches carry `documentVersionVector` (and optional
`processedThroughUpdateId`):

- **`TLP-05-R08` (Bind version check & peer-ownership guard):** Only after
  signed bind verification, write authority, and `expectedBindingId` pass
  (preventing an unauthorized update oracle), and while holding the document
  head lock, the API **MUST** run the two version checks in order
  ([`documentVersionPrecondition.ts`](../../packages/api/src/workflows/blobs/mutations/documentVersionPrecondition.ts)):
  first, refuse with `409 attachment_document_changed` if any committed update
  after `processedThroughUpdateId` (or any committed update when
  absent/unknown) declares a span containing an op missing from
  `documentVersionVector` (an update with no span is ignored; a version ahead
  of the server with the uploader's unsent ops still binds); second, refuse
  with a terminal `400` if `documentVersionVector` extends a peer owned by
  another device past its committed frontier
  ([`extendsPeerOwnedByOthers`](../../packages/api/src/documents/documentPeerOwners.ts)).
  Because every document update write locks the same document head `FOR UPDATE`
  first, no update can commit between this check and the binding row, so an
  edit committed before the bind always wins.
- **`TLP-05-R09` (Client retry & voided-span progress):** On
  `409 attachment_document_changed`, the uploader retains its completed stage,
  signed event, and wrapped keys, pulls the document, re-checks the slot, and
  retries at the newer version or abandons if the slot no longer asks for the
  bytes (bounded to `3` immediate re-checks per upload call plus `3` consecutive
  re-armed document-store passes before marking stuck until a later sync
  signal). Because the API trusts the spans each update declares without
  checking them against ciphertext, sending `processedThroughUpdateId` is what
  keeps updates with false spans (voided by readers, or held at most
  [`MAX_LORO_RUNTIME_ATTEMPTS`](../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs)
  process lifetimes on runtime failure) from refusing binds indefinitely; the
  cursor guards only the uploader's own race, so a writer sending a false
  cursor gains nothing (it could already bind at a current version). The API
  never refuses a document update because of a binding.

### Detach, Removed-Slot Reconciliation, And Plaintext Digest (`TLP-05-R10` – `TLP-05-R11`)

- **`TLP-05-R10` (Detach preconditions & reconciliation):** Detach uses
  `POST /blobs/:blobId/attachment-bindings/:bindingId/detach`
  ([`BlobAttachmentDetachRequest`](../../packages/validators/src/request/blob.ts)),
  carrying signed `attachment.detach` event/body,
  `authorizingContainerPathRefs`, optional `containerRekeys[]`,
  `documentVersionVector` (holding none of the detacher's unsent ops), and
  optional `processedThroughUpdateId`. Under the document head lock, after
  checking `409 attachment_access_state_stale`, the API runs the committed-op
  check (not the `400` foreign-peer bind check) and **MUST** refuse with
  `409 attachment_document_changed` if any committed update holds an op missing
  from `documentVersionVector` **or** if the binding's stored
  `bind_document_version` holds an op no committed update declares (protecting
  an uploader who bound before pushing its slot-recording update; once that
  update commits or is voided, ordinary checks govern, so a bind version naming
  ops every reader voided never holds its binding, and one naming a counter no
  update ever commits holds only its own binding, whose bytes stay reachable
  through it alone). Once a client's synced document holds no entry for a
  listed binding's slot (readable or not), a device that held the bytes settles
  its removal marker first, and any device with write access that durably
  recorded seeing the slot and now reads it removed — including one that
  removed the slot before the bind arrived — detaches the binding (persisting
  observed slots in local SQLite across restarts, dropping them on record
  delete/rebind). After a refusal, the client requests one pull and retries
  only at a newer version still lacking the slot; that wait is held in memory,
  so a restart sends the refused detach once more.
- **`TLP-05-R11` (Plaintext `contentSha256` & guarded hydration):** Every
  encrypted Loro attachment entry **MUST** carry `slotId` and required
  lowercase SHA-256 `contentSha256` of intended plaintext. Resumable uploads
  verify their source against it, and hydration verifies the signed binding,
  ciphertext, and decrypted plaintext against the current authenticated
  document entry before committing inside a guarded SQLite transaction (while
  document intent is current and the durable slot still names the observed
  copy; the replaced file is deleted unless another row names it). An older valid
  binding with different content **MUST** remain unavailable and **MUST NOT** replace
  bytes already held locally; a digest mismatch alone is not tampering evidence
  because a newer document edit may arrive before its blob upload.

| Blob Mutation Code ([`blobMutationError.ts`](../../packages/validators/src/response/blobMutationError.ts)) | Trigger & Client Action |
| --- | --- |
| `409 attachment_access_state_stale` | Cited container/document head or blob KEK targets advanced; evict projection, re-wrap same content key keeping stage, re-sign, retry (max `3`) |
| `409 attachment_document_changed` | Missing committed op (bind/detach) or uncommitted op in `bind_document_version` (detach); keep stage, pull, re-check slot, retry or abandon |
| `409 container_unavailable` | Cited container path element has no live row; terminal refusal |

## Blob Read Protocol

Blob reads use:

- `GET /documents/:documentId/attachments`
- `GET /blobs/:blobId/download`
- `GET /blobs/:blobId/bytes`
- `POST /blobs/:blobId/report-missing`

- **`TLP-05-R12` (Attachment listing & target omission):** Attachment listing
  requires document read access through a linked container path and returns one
  row per active binding (`bindingId`, `blobId`, `slotId`, signed binding
  event, blob write header and authorization, KEK targets, and
  `contentKeyBundle` from blob key-package tables, plus optional
  `bytesMissing: true` when the API has verified that the committed blob's
  object-store bytes are absent). Write authorization **MAY**
  omit `targets` only when its `blobKeyTargetHash` equals the row's current
  `blobKekTargets.blobKeyTargetHash` (readers refill from
  `blobKekTargets.targets` and verify both hashes; omission under any other
  hash **MUST** fail closed).
- **`TLP-05-R13` (Blob download & retained historical wraps):** Blob reads
  require read access through at least one active binding's document.
  `/download` returns `blobId`, `byteLength`, `sha256`, and `source` (five-minute
  signed object-store URL or `kind: "api"` when signing is unavailable);
  `/bytes` streams committed `application/octet-stream` with digest headers.
  When a committed `blobs` row exists in Postgres but its encrypted bytes are
  absent from object storage, `/bytes` (and recoverable attachment `/bytes`)
  returns `409 Conflict` with
  `{ "code": "blob_bytes_missing", "error": "Blob bytes not found" }`.
  For active bindings, verifying absence on `/bytes` or
  `POST /blobs/:blobId/report-missing` (which checks read access and confirms
  object-store absence before mutating state) records `blobs.bytes_missing_at`,
  advances discovery order on affected documents and containers so offline
  holders observe `hasMissingBlobBytes: true` on reconnect, and broadcasts a
  throttled `document_update_created` hint with `attachmentRepair: true` to
  online subscribers. Observing the bytes present again clears
  `bytes_missing_at`.
  Container rotation does not rotate immutable blob ciphertext: cold readers
  **MAY** use retained KEKs from the verified current keyring to open older
  envelopes, resolving each envelope's container manifest and KEK identity
  through signed history while verifying blob write authority and binding
  history separately. The API retains prior envelope sets by target hash and
  **MUST NOT** delete issued historical wraps when updating the latest set. For
  installing destination wraps atomically during document link/unlink
  (`blobRewraps` and `409 document_link_attachments_changed` fresh-list retry),
  see `TLP-04-R05`–`TLP-04-R06`
  ([tlp-04-document-sync.md](./tlp-04-document-sync.md#atomic-link-set-blob-rewraps)).
- **`TLP-05-R14` (Hydration failure isolation & holder-side repair):**
  Attachment hydration **MUST** isolate individual download and verification
  failures so one invalid or unavailable binding cannot suppress unrelated
  attachments. On `409 blob_bytes_missing` (or object-store `404` on a
  signed-URL download exceeding the unranged API fallback cap, which also sends
  a best-effort `POST /blobs/:blobId/report-missing`), clients **MUST** skip
  that `(slotId, bindingId, contentSha256)` tuple for the remainder of the
  session, continue hydrating healthy sibling attachments, record
  `blob_bytes_missing` without blocking outbound document edits, and retry
  automatically if a replacement `bindingId` is bound or in a new session.
  When woken by `attachmentRepair: true` or `hasMissingBlobBytes: true`, a
  device that holds local plaintext whose SHA-256 matches the document's
  `slot.content_sha256` and holds verified write access **MAY** upload freshly
  encrypted bytes under current container KEKs and bind a replacement
  `bindingId` citing the broken binding as `previousBindingId` (at most one
  settled attempt per `(slotId, bindingId, contentSha256)` per session, keeping
  transient/2FA/billing failures retryable; read-only holders skip
  without recording a refusal, and losing a concurrent repair race on `409`
  settles cleanly). Typed verification failures report to the security
  reporter; database closure and projection-generation cancellation still abort
  the hydration pass.

## Security Considerations And Conformance

- **No unauthorized update oracle:** Running `TLP-05-R08` only after signed
  bind verification, write authority, and `expectedBindingId` prevents callers
  without write access from probing document update history.
- **Formal models:** Covered by
  [`AttachmentBindAccessState.tla`](../../formal/tla/blob-attachments/AttachmentBindAccessState.tla),
  [`AttachmentBindDocumentVersion.tla`](../../formal/tla/blob-attachments/AttachmentBindDocumentVersion.tla),
  [`AttachmentRemovedSlotDetach.tla`](../../formal/tla/blob-attachments/AttachmentRemovedSlotDetach.tla),
  and
  [`AttachmentKeyReachability.tla`](../../formal/tla/document-sync/AttachmentKeyReachability.tla).
