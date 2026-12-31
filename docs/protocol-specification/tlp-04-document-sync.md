# TLP-04: Document Link-Set & E2EE Sync Protocol

Part of the [protocol specification](../protocol-specification.md)
(`draft-tearleads-protocol-00`). Normative keywords follow `TLP-01`
([tlp-01-foundations.md](./tlp-01-foundations.md#status-and-normative-conventions)).
Extended client sync scheduling and implementation notes live in
[document-link-and-sync-protocol.md](../sync/document-link-and-sync-protocol.md).

## Document Link-Set Mutations

[Documents](../glossary/content.md#document) do not own direct ACLs: a
[document link-set manifest](../glossary/access.md#document-link-set-manifest)
names the [containers](../glossary/access.md#container) linked to the document.
For the full document link, unlink, sync, and purge permission matrix, see
[permissions.md](../permissions.md#container-document-and-blob-permission-matrix).

| Route | Request Schema | Role & Keying Semantics |
| --- | --- | --- |
| `POST /documents` | [`DocumentCreateRequest`](../../packages/validators/src/request/document.ts) | Signs initial `document.link` event, empty `blobRewraps`, writer-signed `signedBundle`, and optional `initialSync` birth seed |
| `POST /documents/:documentId/link` | [`DocumentLinkSetMutationRequest`](../../packages/validators/src/request/document.ts) | Additive link at current `contentKeyEpoch` (omitting `signedBundle` when `contentKeyRotated` is `false`), or heals stale bundle by advancing epoch +1; enforces 1,024 carried-rekey cap under org lock when link leaves `>= 2` containers |
| `POST /documents/:documentId/unlink` | `DocumentLinkSetMutationRequest` | Subtractive unlink; **MUST** advance `contentKeyEpoch` by +1 with writer-signed `signedBundle`, `predecessorBridge`, and `sealedKeyring`; never refused by carry cap |

- **`TLP-04-R01` (Link-set request artifacts):** Every create or link-set
  mutation request **MUST** carry a signed `event` and typed `body`,
  `expectedManifestHash` (never the manifest itself — the API derives it and
  refuses mismatches), target and authorizing container path refs
  (`{containerId, manifestHash}` citations of stored manifests; the API
  resolves any prior link-set manifest from its own store), optional
  `containerRekeys[]`, and a document
  [content-key bundle](../glossary/keys.md#content-key-bundle) declaring its
  epoch's [content-key commitment](../glossary/keys.md#content-key-commitment)
  (stored once for a new epoch and repeated verbatim at a stored epoch).
- **`TLP-04-R02` (Server verification & carry ceiling):** The API **MUST**
  verify the event, active
  [container path](../glossary/access.md#authorizing-container-path)
  [heads](../glossary/sync.md#head), referenced
  [principal policies](../glossary/principals.md#principal-policy-state),
  derived link-set manifest, and content-key bundle against derived document
  [KEK targets](../glossary/keys.md#key-target). When a `document.link` leaves
  a document linked to `>= 2` containers, the API **MUST** enforce the
  organization-wide 1,024 carried-rekey cap under the organization lock
  ([`assertOrganizationCarriedRekeyCap`](../../packages/api/src/workflows/containers/mutations/shared/carriedRekeyCap.ts)).

## Birth Seed And Lost-Response Adoption

- **`TLP-04-R03` (`initialSync` birth seed):** `POST /documents` **MAY** carry
  an `initialSync` seed containing exactly one outgoing
  [Loro update](../glossary/content.md#loro-update) whose start frontier is
  empty and no other sync fields (such as `minLsn`). The API rebuilds the
  enclosing sync from the create's bundle, hashes, epoch, and target path, and
  commits it in the same transaction under all standalone sync checks (write
  header, target, and billing); any sync refusal rolls back the entire create.
  The response's `initialSync` returns the accepted update id and commit
  position, and the route emits an update
  [realtime hint](../developer/api/realtime-hints.md).
- **`TLP-04-R04` (Fallback & lost-response adoption):** A refused seed falls
  back once to a plain create so the queued row syncs normally. A stable-id
  create retry **MAY** adopt a committed remote document solely on exact
  `409 document_manifest_already_exists` (never by parsing `error` text).
  Because adoption cannot tell whether a seed committed, any queued seed row
  syncs normally; if the seed had committed, re-encryption produces a
  ciphertext mismatch returning `409 document_sync_update_id_conflict`, and the
  client recovers by pulling with its version lowered to the row's start,
  settling on matching content or re-keying onto a fresh update id (idempotent
  CRDT import).
- **`TLP-04-R14` (Adoption scope):** A create retry **MUST** adopt the
  committed document only when its birth manifest — the link-set manifest with
  no predecessor from which the served [head](../glossary/sync.md#head)
  descends — was signed by the retrying user in the intended organization and
  linked the document into either the container the retry currently targets or a
  prior create target recorded durably in
  `documents.create_target_container_ids` before a prior `POST /documents`
  attempt. The client **MUST** verify the served projection and its full
  manifest history before advancing checkpoints
  ([`classify_birth_manifest_match`](../../packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs),
  proved in
  [`DocumentBirth.lean`](../../formal/lean/Tearleads/Sync/DocumentBirth.lean)).
  It **MUST NOT** require the head's link set to equal the retry's target:
  another honest device may have moved the document, deleted it (a move to
  Trash), or linked or unlinked it since the create committed, and a device's
  writes must never wait on what another honest device did. The adopted record
  takes the head as served — including a content-key bundle a container rekey
  left stale, which the record's next write heals — and clears
  `create_target_container_ids`. When adoption recognizes a prior create target
  (or an in-flight own-device move) whose desired local container differs from
  the birth container, the client **MUST** preserve peer-added links alongside
  `desired` and queue a non-replace `document.placement` intent linking or
  keeping `desired` while unlinking only still-linked birth containers
  ([`plan_adopted_document_link_delta`](../../packages/core/crates/tearleads-engine/src/sync/documents/adopt_decisions.rs),
  proved in
  [`DocumentLinkDelta.lean`](../../formal/lean/Tearleads/Sync/DocumentLinkDelta.lean));
  if that placement move is later refused while the document remains readable,
  parking **MUST** reconcile local links from the verified head. A listing is
  unsigned, so one that names a document whose create is pending **MUST NOT**
  bind the record to it: a server that withholds the create could let somebody
  else take the id, list that document in the record's folder, and receive the
  queued text sealed to that person's key. The listing **MUST** remain
  staged/owed (and lane watermarks **MUST** hold when it or a replayable
  placement intent skips items or tombstones), because a create whose seed
  already committed publishes nothing that would list it again, and the adopted
  record **MUST** be read once, because others may have edited the document
  since. For the same reason a client **MUST NOT** send text or attachments of
  a document made on its device to a document whose birth manifest another user
  signed, and **MUST NOT** change that document's folders for it. Except for the
  metadata documents of containers, a client **MUST** keep every document that
  another user created under the server's id as its local id, also in a temporary
  store: a local id from which the server's id follows says that the document was
  made on the device. Earlier
  clients bound records from listings, so before each push and each queued move
  the client frees such a record from that document, queues its whole text and
  its attachments again, as a part may already have gone to that document,
  parks them as `foreign_document_create`, and records a security incident
  ([`leave_foreign_document`](../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt_cleanup.rs)).
  If the user moves such a record, its create is refused and parked again while
  the server holds the other document under that id. A copy of the record gets an
  id of its own and syncs.
  Profiles of an organization, which any of its admins may create, are exempt.
  A read of
  the committed document that the server refuses (`403`) **MUST** be recorded on
  the queued create as lost access (`write_access_denied`), not retried unseen;
  any other transient read failure leaves the create queued for a later retry.
  Any other document under the id (another signer, another organization, or a
  birth container outside the current and recorded prior create targets) is a
  foreign collision: the client **MUST NOT** adopt it and **MUST** park the
  local create terminally as `foreign_document_create`, clearing
  `create_target_container_ids`, settling `LocalIntents` so sibling writes keep
  draining, and keeping the refusal across crawl recovery and discovery until
  the user moves the local copy to another folder or discards it
  ([`adopt_conflicted_document_manifest`](../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs),
  [`DocumentCreateAdoption.tla`](../../formal/tla/local-trust/authoring/DocumentCreateAdoption.md)).

## Atomic Link-Set Blob Rewraps

- **`TLP-04-R05` (`blobRewraps` frontier & retention):** Every `document.link`
  and `document.unlink` body **MUST** include `blobRewraps` (empty on create):
  one entry per [blob](../glossary/content.md#blob) actively bound to the
  document carrying `blobId`, immutable `contentKeyEpoch`, and wrapped
  `targets` for every active binding and resulting linked container, covered
  inline by the event signature. Clients **MUST** authenticate existing blob
  ciphertext (streaming bounded chunks and verifying signed `ciphertextHash`)
  before [rewrapping](../glossary/keys.md#rewrap) its key for new destination
  KEKs. Under the document-head lock and sorted blob locks, the API **MUST**
  check active bindings, refuse mismatches with
  `409 document_link_attachments_changed` (leaving moved-epoch re-cite
  conflicts uncoded), preserve other documents' envelopes, and substitute
  retained envelopes when returning to a retired target so active key material
  is never overwritten.
- **`TLP-04-R06` (Optimistic empty listing):** A client whose local view holds
  the document and no attachment rows (no copy, queued detach, or pending
  upload) **MAY** sign an empty `blobRewraps` without listing, or re-cite
  envelopes committed by a prior move/Trash leg. On
  `409 document_link_attachments_changed` (or uncoded epoch conflict), the
  client **MUST** list afresh bypassing caches and retry at most once while
  the operation remains current.

## Document DEK Rotation And Same-Epoch Links

![Document DEK epoch artifacts: ML-KEM-1024 target wraps, HKDF-isolated seal keys, write-once predecessor bridge, fixed-width sealed keyring, signed bundle, and dek-log recovery.](../diagrams/document-dek-keyring.svg)

- **`TLP-04-R07` (Epoch-advance rules):**
  - `document.unlink` **MUST** advance `contentKeyEpoch` by `1` and submit a
    writer-signed `signedBundle`, write-once
    [predecessor bridge](../glossary/keys.md#document-dek-predecessor-bridge),
    fixed-width [sealed keyring](../glossary/keys.md#document-dek-keyring)
    covering epochs `1 .. e - 1`, and ML-KEM-1024 wraps to every remaining
    linked container's verified current `containerKeyPublicKey` (no rotation
    baseline or empty-frontier proof required).
  - `document.link` **MUST** keep `contentKeyEpoch` unchanged when stored
    targets are current; the API **MUST** refuse (`409`) a `document.link`
    advancing `contentKeyEpoch` against current targets. When an existing
    linked container's KEK rotated (`contentKeyBundleStale: true`),
    `document.link` heals the bundle in flight by advancing `contentKeyEpoch`
    by `1` with the same signed rotation artifacts.

## Encrypted Loro Sync Protocol

![One sync round trip: the client seals and sends its pending updates with the head it expects; the server checks that head, appends the updates with their version-vector spans in one transaction, and returns the updates the client lacks, which the client verifies, decrypts, and imports.](../diagrams/document-sync-round-trip.svg)

Encrypted [Loro sync](../sync/loro-e2ee-sync-protocol.md) uses
`POST /documents/:documentId/sync`
([`DocumentSyncRequestSchema`](../../packages/validators/src/request/documentSyncSchema.ts)).

- **`TLP-04-R08` (Request contract & inline rekeys):** Every sync request
  carries `contentKeyEpoch`, `expectedLinkSetManifestHash`,
  `expectedTargetHash`, `localVersionVector`, `supportsPullPagination: true`,
  `outgoingUpdates[]`, and optional `contentKeyBundle`, `containerRekeys[]`,
  `authorizingContainerPathRefs`, `minLsn`, `pullCursor`, `maxPageUpdates`,
  `processedThroughUpdateId`, and `recoveryRepublish`. `inlineRekeyCommitId`
  **MUST** be present if and only if `containerRekeys[]` is non-empty, making
  the rekey and write replay-safe in one transaction. Writes **MUST** supply
  active `authorizingContainerPathRefs`; read-only pulls **MAY** omit refs and
  carry no rekeys, bundle, or `recoveryRepublish: true`. When
  `recoveryRepublish: true` is set (on `/sync` or on a create's `initialSync` /
  `initialMetadataSync`), the API **MUST** verify that the caller is the
  personal owner of a billing-purge replacement organization (before or after
  `users.defaultOrganizationId` advances from the purged org to its
  replacement) and refuse any other caller or organization with `403`;
  authorized requests claim unowned pre-purge peers under
  `owner_device_id = "user-recovery"` without overriding existing live
  device-owned peers.
- **`TLP-04-R09` (Server write-verification checklist):** For every accepted
  write, the API **MUST** verify:
  1. session user and key fingerprint match the write-header signer;
  2. document manifest and authorizing paths are active heads;
  3. caller has write access through at least one linked container path;
  4. content-key targets match the active document KEK target hash;
  5. write header matches document id, organization id, manifest hash, target
     hash, `contentKeyEpoch`, `metadataHash`, and `ciphertextHash`;
  6. encrypted envelope names the `contentKeyCommitment` stored for its epoch;
  7. duplicate update ids are idempotent only when encrypted content and write
     header match the stored update byte-for-byte.
- **`TLP-04-R10` (Response omission & older-epoch bundles):** Sync responses
  return accepted outgoing ids, `commitLsn` + `commitLsnMode`, older-epoch
  `contentKeyBundles` (never the active epoch, each older epoch at most once,
  `sealedKeyring` omitted per page), missing encrypted updates, and `pullPage`.
  The response **MUST NOT** echo the active content-key bundle or KEK targets:
  clients retain their planned bundle and targets. A served update **MAY** omit
  `authorizationTargets` only when its header's `targetHash` equals the
  request's `expectedTargetHash` (clients refill from their planned bundle and
  re-hash; omission under any other hash **MUST** fail closed). Response
  validators and client merges **MUST** reject repeated epochs or epochs newer
  than the synced epoch.

## Mandatory Pull Pagination And Checkpoints

- **`TLP-04-R11` (Bounded frozen-snapshot pagination):** Every sync request
  **MUST** set `supportsPullPagination: true`, and every successful response
  **MUST** return `pullPage` where `pullPage.nextCursor` is present if and only
  if `pullPage.hasMore` is `true` (no unbounded mode exists). One page carries
  [at most 64 updates and 48 MiB](../limits-hard.md#document-sync). Update
  inserts and watermark capture serialize on the document manifest head. The
  opaque cursor **MUST** authenticate document id, `contentKeyEpoch`, link-set
  hash, target hash, last returned update, and original upper bound with a
  deployment HMAC key; it is not an authorization capability (every page
  reauthorizes the document; tampered or key-rotated cursors reject as stale).
  Continuation requests **MUST** be read-only (no outgoing updates, rekeys,
  bundle, path refs, or `recoveryRepublish: true`), preserve key identity and
  `commitLsnMode`, and satisfy the prior page's `commitLsn`.
- **`TLP-04-R12` (Loro isolation, history replay, & checkpoints):** Clients
  **MAY** lower `maxPageUpdates` (sending `1` when isolating an update after an
  unattributed process death; see [Loro read window](../glossary/sync.md#loro-read-window)).
  Full [history verification](../developer/client-sdk/document-history.md#verifying-history)
  pulls from a `null` `localVersionVector` with no `processedThroughUpdateId`.
  Tracked checkpoints **MUST** satisfy any requested `minLsn`; the Postgres API
  always reports `commitLsnMode: "tracked"`, while a backend without a portable
  WAL position reports `"untracked"` with `"0/0"` so clients replace tracked
  checkpoints explicitly.

## Conflict, Projection, And Peer-Ownership Codes

Clients **MUST** key retry, rebase, adoption, and deletion solely on exact HTTP
status plus normative code (from
[`documentSyncError.ts`](../../packages/validators/src/response/documentSyncError.ts)
and
[`documentMutationError.ts`](../../packages/validators/src/response/documents/documentMutationError.ts));
missing or unknown codes **MUST** fail closed as terminal errors (`TLP-04-R13`):

| Status & Code | Meaning | Normative Client Action |
| --- | --- | --- |
| `409 document_sync_state_stale` | Stale manifest, target, or inline rekey policy (`principalHeads[]` carries at most `16` readable heads) | Recover cited policy heads via [paged history](../principals/principal-history-pages.md) (error hints never admit checkpoints), refetch writer projection, and replan |
| `409 document_sync_descendant_rekeys_required` | Inline container rekey would strand an owed descendant | Commit container rekeys standalone (carrying owed descendants), then retry |
| `409 document_sync_peer_owned` | Write extends a Loro peer owned by another device (`peerFrontiers[]` names at most `64` peers in canonical order; takes precedence if both peer-owned and dependency-uncommitted apply) | Keep counters below `committedEndCounter`, rebase unsent ops past it onto a fresh peer, and resubmit |
| `409 document_sync_dependency_uncommitted` | Update declares a [dependency frontier](../glossary/sync.md#dependency-frontier) past committed frontier (`peerFrontiers[]` up to `64`) | Rebase unsent ops onto a fresh peer; if `committedEndCounter` is below what the client previously saw committed on that peer, relay missing ops under their original peers without rewriting ([billing purge recovery](../sync/peer-ownership.md#billing-purge-recovery)) |
| `409 document_sync_update_id_conflict` | Reused update id mismatches stored ciphertext/header | Run pending-update id recovery (`TLP-04-R04`) |
| `409 document_sync_conflict` | Unrecoverable sync conflict | Report terminal conflict; **MUST NOT** retry |
| `400 document_sync_content_key_epoch_ahead` | Bundle epoch ahead of server's latest stored epoch | Refresh projection once; retry only if server reports an older epoch |
| `409 document_manifest_already_exists` | Stable-id create retry hit committed document | Adopt only for stable-id create retry, within the adoption scope (`TLP-04-R14`); terminal for other callers |
| `409 document_link_attachments_changed` | `blobRewraps` does not match exact active bindings | List attachments afresh bypassing caches and retry once (`TLP-04-R06`) |
| `409 container_carried_rekey_limit_reached` | Multi-container link would push org past 1,024 carry nodes | Terminal structural refusal |
| `409 container_unavailable` | Cited container path element has no live row | Terminal refusal |
| `404 document_not_found` | Positive document-absence proof (never inferred from bare `404`) | Permitted to run destructive local teardown / fetch purge proof (`TLP-06`) |
| `409 document_projection_*` (`container_conflict`, `container_unavailable`, `content_key_bundle_missing`, `head_missing`, `kek_targets_unavailable`, `state_invalid`) | Document writer-projection dependency failures (deliberately remapped from `404` to `409` so dependency misses never trigger document teardown) | Report specific dependency failure without tearing down the local document |

## Security Considerations And Conformance

- **Update decrypt verdicts:** Key commitment (`contentKeyCommitment`) ensures
  every reader holding the committed DEK reaches the same void/valid verdict
  independently of wrap tampering (`ContentKeyCommitment.tla`).
- **DEK poisoning recovery:** Compromised writers can sign undecryptable DEK
  bridges/keyrings; `GET /documents/{documentId}/dek-log` (`WrapBackstop`)
  preserves recovery for retained members and repairs on the next honest
  rotation (`DocumentKeyringReachability.tla`).
- **Formal models & proofs:** Covered by
  [`ContentKeyCommitment.tla`](../../formal/tla/document-sync/ContentKeyCommitment.tla),
  [`ContentWriteAuthority.tla`](../../formal/tla/document-sync/ContentWriteAuthority.tla),
  [`DocumentKeyringReachability.tla`](../../formal/tla/document-sync/DocumentKeyringReachability.tla),
  [`PeerOwnership.tla`](../../formal/tla/document-sync/PeerOwnership.tla),
  [`RestartProbeConvergence.tla`](../../formal/tla/document-sync/RestartProbeConvergence.tla),
  [`VoidUpdateProgress.tla`](../../formal/tla/document-sync/VoidUpdateProgress.tla),
  [`DeferredTailSettlement.tla`](../../formal/tla/document-sync/DeferredTailSettlement.tla),
  and, for lost-response adoption,
  [`QueuedDocumentCreate.tla`](../../formal/tla/local-trust/authoring/QueuedDocumentCreate.tla),
  [`DocumentCreateAdoption.tla`](../../formal/tla/local-trust/authoring/DocumentCreateAdoption.tla),
  and the Lean 4 sync-adoption proofs
  ([`DocumentBirth.lean`](../../formal/lean/Tearleads/Sync/DocumentBirth.lean),
  [`DocumentLinkDelta.lean`](../../formal/lean/Tearleads/Sync/DocumentLinkDelta.lean),
  [`formal/lean/vectors/sync_adoption.json`](../../formal/lean/vectors/sync_adoption.json)).
