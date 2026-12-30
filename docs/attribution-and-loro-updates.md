# Attribution and Loro updates

Tearleads syncs encrypted [Loro updates](glossary/content.md#loro-update) while
keeping the server plaintext-blind. Edit attribution connects the server's
signed upload record with the decrypted CRDT history on your device so you can
see who uploaded each edit, which characters in a note came from whom, who last
edited a structured field or row, and when a history stop reached the server.

## How Loro updates carry operations

Every local edit appends CRDT operations to the document's Loro operation log.
Each operation carries a unique `(peerId, counter)` pair, and each change
records a self-reported commit timestamp inside the encrypted log
([change timestamps](../packages/loro/src/changeTimestamps.ts)).

Each enrolled device derives a cryptographically key-bound 64-bit numeric
`peerId` per document via HKDF-SHA-256 over its ML-DSA-87 signing public key,
the deterministic `documentId`, and a CSPRNG per-document
[random salt](sync/peer-ownership.md) (`documents.peer_salt`), and embeds an
ML-DSA-87 signed `PeerClaim` (`metadata["peerClaim:<peerId>"]`, domain
`tearleads.keying.document-peer-claim-signing`) inside the document's encrypted
Loro metadata before committing edits
([peer claim keying](../packages/core/crates/tearleads-core/src/keying/document/peer_claim.rs),
[engine peer claims](../packages/core/crates/tearleads-engine/src/sync/documents/peer_claim.rs)).
When no enrolled signing key is available (such as signed-out local drafts or
pre-upgrade records), the writer falls back to deriving a peer ID from the
device-local runtime seed, user ID, record ID, and optional salt
([peer seed derivation](../packages/client-sdk/src/data/sync/crdtPeerSeed.ts),
[peer ID hashing](../packages/loro/src/document.ts)). An exclusive Web Lock
prevents two browser tabs from sharing a device seed; a second tab uses a
per-tab seed so concurrent tabs never emit colliding counters.

Before uploading, the engine can coalesce consecutive local queued updates whose
per-peer counter spans connect (up to 256 queued rows or 8 MiB of base64 data
per pass;
[queue merge planning](../packages/core/crates/tearleads-engine/src/sync/documents/document_queue_merge.rs)).
Because several local saves can merge into one upload, attribution is
**per upload**, not per keystroke.

When the client syncs through `POST /documents/{documentId}/sync`, it splits
each outgoing update into an encrypted payload and visible signed metadata
([update encryption](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_records.rs)):

- **Encrypted payload**: the Loro update bytes, encrypted with
  [AES-256-GCM](cipher-suites.md#aes-256-gcm-symmetric) under a per-record
  HKDF-SHA-256 key derived from the document's
  [content key](glossary/keys.md#content-key) for `contentKeyEpoch`, with a
  fresh 12-byte IV and a `contentKeyCommitment`. The server never decrypts it.
- **Visible signed metadata**: `partialStartVersionVector`,
  `partialEndVersionVector`, `dependencyVersionVector`, a per-record keyed
  `plaintextHash`, and a device-signed `writeHeader` committing to the
  `contentKeyEpoch`, ciphertext hash, metadata hash, access manifest hash,
  key-target hash, writer user ID, device ID, signing-key fingerprint, and
  `signedAt`.

![A local edit produces Loro operations tagged with peer ID and counter. The client encrypts the update bytes under a per-record key derived from the document DEK and signs a write header over the ciphertext hash, version-vector spans, dependency vector, and writer identity. The server verifies signatures, peer ownership, and dependencies without decrypting, and commits the ciphertext, spans, and signed header in one Postgres transaction.](diagrams/loro-update-envelope.svg)

## Server indexing and peer ownership

Because the server cannot inspect encrypted payloads, it relies on each
update's signed version vectors for causal filtering and attribution. Under the
document lock, the server validates the write header signature and
authorization, rejects empty or inverted spans, and checks two causal rules
before committing ([peer ownership](sync/peer-ownership.md)):

- **Committed dependencies**: every counter in `dependencyVersionVector` must
  already be committed (or carried by an earlier update in the same request);
  otherwise the request rolls back with `409 document_sync_dependency_uncommitted`.
- **Peer ownership**: the first committed update that extends an unowned peer
  claims that peer in `document_peer_owners` for the writer's signing device
  (`(owner_user_id, owner_device_id, owner_key_fingerprint)`, stripping any
  `UserDeviceState` state hash so chain rotations preserve ownership). Any
  writer may re-assert already-committed counters (for example during
  full-history recovery or relay), but extending past a peer's committed
  frontier is reserved for its [peer owner](glossary/sync.md#peer-owner)
  (`409 document_sync_peer_owned`), refusing both other users and sibling
  devices of the same user.

Accepted updates commit atomically to `document_updates` (which assigns a
monotonic receive `sequence` and server `createdAt`), `document_update_spans`
(one `[startCounter, endCounter)` row per peer per update), and
`document_content_write_headers`, bumping the document's `attributionRevision`.

Declared spans remain **advisory** because only a reader with the document DEK
can verify them against the decrypted Loro bytes
([advisory op spans](sync/advisory-op-spans.md)). During sync, each reader checks
the write header, key commitment, AES-GCM tag, `plaintextHash`, decoded Loro
spans and dependencies, and operation-ID collisions
([import verdicts](../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs)).
An update that fails decryption under its committed key, lies about its span or
dependencies, fails to decode, or reuses already-held operation IDs with
different content is recorded locally as a
[void update](glossary/content.md#void-update) and skipped without halting
sync.

## Resolving edit attribution locally

Multiple updates can declare overlapping spans for the same `(peerId, counter)`:
for example, when a member relays or re-publishes already-committed history
after a remote reset, or when a dishonest writer uploads an overclaiming update
that readers locally void. Crediting the latest or widest update would let a
re-uploader take credit for earlier writers' work, and trusting an unverified
server attribution endpoint would let a dishonest API forge credit.

Instead, every client computes and persists earliest-accepted attribution
locally in SQLite (`document_verified_attribution`) during pull settlement and
push acknowledgement
([earliest-span reducer](../packages/core/crates/tearleads-client/src/repos/document_attribution_reducer.rs),
[pull judge](../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs),
[push settlement](../packages/core/crates/tearleads-engine/src/sync/documents/document_push.rs)).
Only updates whose signed write header, key commitment, decryption, and decoded
Loro spans pass local verification enter the ledger; voided overclaims never
enter, so any later valid update covering those counters is automatically
credited.

Each resolved span carries:

- `authorityKind: "authored"` when a verified server-committed upload carries a
  valid `PeerClaim` in the decrypted Loro document whose HKDF-bound `peerId`,
  `documentId`, and signing identity match the `WriteHeader` uploader (treating
  `UserDeviceState` state-hash rotations of the same physical device UUID as
  the same authoring device).
- `authorityKind: "relayed"` when a verified server-committed upload delivers
  operations for a peer carrying a valid `PeerClaim` signed by a different
  device or user (for example, offline merged history). The span records both
  the verified `WriteHeader` uploader (`writerUserId`, `writerDeviceId`,
  `writerKeyFingerprint`) and the peer-claim holder (`authorUserId`,
  `authorDeviceId`, `authorKeyFingerprint`). Because `PeerClaim` binds the
  peer key to the document rather than signing individual relayed operations,
  blame, contributors, peer writers, and history stops continue to credit the
  verified `WriteHeader` uploader while edit-range details surface the claimed
  peer author alongside `authorityKind: "relayed"`.
- `authorityKind: "direct"` for verified server-committed uploads on peers
  without a verified `PeerClaim` (for example, pre-`PeerClaim` historical
  updates, unsigned local drafts uploaded later, or a newly created local
  folder's initial birth metadata update created before the server assigns its
  `metadataDocumentId`).
- `authorityKind: "local_uncommitted"` synthesized dynamically for unsynced
  edits authored under this signed-in device's own peer ID(s).

To prevent a malicious collaborator from erasing or overwriting another peer's
`metadata["peerClaim:<peerId>"]` LWW entry, claim verification falls back to
scanning the Loro oplog for peer `P`'s own `MapSet` operation whenever the
current LWW value is missing or invalid
([peer claim extraction](../packages/core/crates/tearleads-engine/src/sync/documents/peer_claim.rs)).
Claim signatures are verified against the author's verified
`UserDeviceState` chain history (warmed on demand during pull and
`verifyHistory`), requiring the cited `device:<deviceId>:<stateHash>` head to
fall within the device's `[added_version, removed_version)` chain activity
window (refusing pre-enrollment citations, post-removal citations, and
cross-document replay). Because `PeerClaim.signedAt` has no external timestamp
without an active tier trust manifest and live witness rollout, back-citing an
active historical state hash is bounded by the `WriteHeader` uploader's
authorization, which is why relayed spans continue to credit the verified
uploader for blame and contributors. For the signed-in user's own devices,
decrypted labels
from `UserDeviceState` are cached in device-local SQLite (`own_device_labels`)
and attached to attribution spans as `authorDeviceLabel` and
`writerDeviceLabel`
([own device labels](../packages/core/crates/tearleads-client/src/repos/devices/own_device_labels.rs)).

The Rust runtime serves attribution directly from SQLite via
`ListDocumentAttribution`, `InspectDocumentBlame`, and the
`document-session` / `document-history` ViewModel slices
([runtime attribution](../packages/core/crates/tearleads-runtime/src/documents/proto_documents_attribution.rs)).
There are no HTTP `/attribution` endpoints, no 2,000-segment or 20,000-range
truncation caps, and attribution remains available offline.

![Three updates arrive in receive order: Alice uploads counters 0 to 7 and 7 to 14 on peer P1, then Bob uploads a recovery update re-asserting 0 to 14 on P1 and introducing 0 to 6 on peer P2. Earliest-covering-span resolution keeps P1 0 to 14 credited to Alice and credits Bob only for P2 0 to 6.](diagrams/attribution-earliest-span.svg)

## Joining attribution with local Loro state

Your device holds both the locally verified attribution ledger in SQLite and
the decrypted Loro document. All contributor summaries, blame views, peer-writer
maps, and history annotations are computed locally in Rust.

![On the device, the Rust engine joins the local SQLite verified attribution ledger (or on-demand verifyHistory ranges) with the decrypted full-history Loro snapshot. Note text walks LoroText leaf chunks against attribution spans with no character cap; structured fields, rows, and tombstones resolve counter-exact winning op IDs from the Loro oplog (matching live rows by ContainerID); history stops match upload spans so server upload times bound self-reported change times.](diagrams/attribution-client-blame.svg)

Each view reads Loro metadata at the granularity that container provides:

- **Contributor op counts**: sums `endCounter - startCounter` per signing
  identity (`writerUserId` and `writerKeyFingerprint`) in Rust
  ([blame engine](../packages/core/crates/tearleads-engine/src/editing/blame.rs)).
  Because op totals count historical operations, a contributor remains listed
  even if all of their text was later deleted.
- **Note text character blame and highlights**: walks `LoroText::iter` leaf
  chunks directly in `O(chunks + intervals)` time with boundary cursor
  verification and interval splitting — with no artificial character cap
  ([span text blame](../packages/core/crates/tearleads-engine/src/editing/blame_text.rs),
  [blame engine](../packages/core/crates/tearleads-engine/src/editing/blame.rs)).
  This yields live character counts for surviving text and contiguous
  highlighted prose runs in both Document Info and inline editor blame mode.
- **Structured fields, repeated rows, and oplog history**: contacts, calendars,
  cards, licenses, and row-based trackers resolve counter-exact LWW winning
  `(peerId, counter)` op IDs directly from the full Loro oplog
  ([oplog blame](../packages/core/crates/tearleads-engine/src/editing/blame_oplog.rs),
  [tombstone recovery](../packages/core/crates/tearleads-engine/src/editing/blame_tombstones.rs),
  [blame engine](../packages/core/crates/tearleads-engine/src/editing/blame.rs)),
  disambiguating reused peers and mixed pre-/post-v36 histories per exact op
  counter while matching live rows by `ContainerID` even across row
  delete-and-recreate. The same oplog layer exposes chronological field history,
  row history, deleted text regions (author and deleter), and deleted row
  tombstones. For fast live row summaries, the Rust `document-session`
  ViewModel slice also exposes peer-level `peerWriters`
  ([row storage](../packages/core/crates/tearleads-engine/src/editing/session_ops.rs),
  [row writers](../packages/app/src/stores/documents/useDocumentRowWriters.ts)):
  - **Proven**: every verified (or `local_uncommitted`) span for the peer names
    the same signing identity. The page shows that writer.
  - **Not known yet**: the Rust slice is still loading or lagging behind the
    settled version, changes are still syncing to or from the server, or the
    peer holds pre-v36 upgraded baseline operations (`attributionBaselinePeers`)
    recorded before the local attribution ledger existed. The page shows only
    the time.
  - **Not proven**: the local copy is synced with the server and its ledger was
    read, and the peer is not a pre-v36 baseline peer, but the peer has no
    verified spans or spans multiple signing identities. The page says that the
    writer is not verified.
- **Document history stops**: `documents.openHistory` replays the durable local
  oplog as ordered stops, each carrying its `peerId`, counter range, and
  self-reported `committedAt`
  ([document history](developer/client-sdk/document-history.md)). Matching a
  stop's `startCounter` against the local SQLite attribution spans resolves the
  uploading identity and bounds `committedAt` from above with the server's
  `serverCreatedAt`, because an edit cannot have occurred after the server
  stored it.

## Limits, incomplete states, and verification

Attribution degrades cleanly rather than blocking document info or guessing
writers when bounds are reached (see
[edit-attribution limits](limits-hard.md#edit-attribution)):

| Bound | Limit | Behavior past the limit |
| --- | --- | --- |
| Verified raw history | 20,000 updates ([`DEFAULT_MAX_VERIFY_HISTORY_UPDATES`](../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_verify.rs), [`step_doc_verify.rs`](../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_verify.rs)) | `verifyHistory` streams across pages until completion and returns `too_large` past the update cap (or `rejected` if the server repeats a pagination cursor). |

When attribution is incomplete, the UI distinguishes two cases:

- **Unattributed**: signed-out local edits, pre-v36 upgraded baseline
  operations before a full `verifyHistory` backfill, operations whose carrying
  update was locally voided without a valid replacement, or map fields whose
  peer spans conflicting signing identities.
- **Unavailable**: documents whose local attribution snapshot could not be read
  keep the rest of Document Info readable.

### Verifying provenance on demand

Every pull and push-ack already verifies write headers before writing
`document_verified_attribution`. Calling `documents.verifyHistory` independently
pulls the document's full update stream from a null version, re-verifies every
write header signature, hash, key commitment, and decoded Loro span from
scratch, rebuilds the document, compares it operation-for-operation against
local history, and produces locally verified per-upload ranges
([history provenance](../packages/core/crates/tearleads-engine/src/editing/history_verify.rs),
[raw history verification](../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_verify.rs),
[history verification](developer/client-sdk/document-history.md#verifying-history)).

### Transparency content heads and offline `.tlproof` bundles

When the transparency log is active, every committed `POST /documents` seed
update and `POST /documents/{documentId}/sync` update atomically enqueues a
`document_content_head` transparency leaf under
`content:<organizationId>:<documentId>`, committing the update's `sequence`,
`prevHash` (prior `writeHeaderHash`), `writeHeaderHash`, and
`committedVersionVectorHash` (domain
`tearleads.keying.transparency-content-version-vector` over the sorted
cumulative committed `(peerId, counter)` frontier;
[content-head writer](../packages/api/src/workflows/transparency/contentHeadLeaf.ts),
[leaf framing](../packages/core/crates/tearleads-core/src/transparency/leaf.rs)).
Create and sync responses return additive `contentHead` coordinates alongside
`document_content_head` inclusion proofs inside the response's transparency
proof envelope, and `tearleads-client` atomically backfills
`(transparency_log_id, transparency_tree_size, transparency_leaf_index)` onto
existing `document_verified_attribution` rows
([attribution repository](../packages/core/crates/tearleads-client/src/repos/document_attribution.rs)).

For portable third-party audit, authorized readers can export a
self-contained, strict-witnessed `.tlproof` v1 provenance bundle via the app's
Document History panel (`Export .tlproof`) or `tearleads provenance export`
([export step machine](../packages/core/crates/tearleads-engine/src/provenance/export.rs)).
Export fails closed unless every cited `root_identity_pop`,
`user_device_state_head`, `principal_policy_head`, `access_manifest_head`,
`document_content_key_bundle`, and `document_content_head` leaf is already
included directly inside a witness-cosigned `witnessedCheckpoint` (zero
unwitnessed-suffix risk), and self-verifies the assembled bundle before saving.
Anyone holding the bundle and a pinned transparency trust manifest can verify
it completely offline — with zero network, keychain, or local store access —
via `tearleads provenance verify` or the app's `Verify .tlproof` control
([core verifier](../packages/core/crates/tearleads-core/src/provenance/verify.rs),
[offline replay verifier](../packages/core/crates/tearleads-engine/src/provenance/verify.rs)):

- Authenticates every cited principal policy chain, container and document
  `AccessManifest` chain (requiring every cited `referencedPrincipalHead`,
  `previousManifestHash`, `dependencyManifestHash`, `linkSetManifestHash`,
  `authorizingManifestHash`, and `openingContainerManifestHash` to be present
  and verified), and every unwrapped 32-byte document DEK in `contentKeys`
  against its witnessed `SignedDocumentContentKeyBundle.contentKeyCommitment`
  before checking every update's keyed HMAC-SHA-256 `plaintextHash` and
  ML-DSA-87 `WriteHeader` signature against the verified `UserDeviceState`
  revocation window. Offline verification reports `writerAclEvaluated: false`
  because it proves cryptographic and transparency closure without re-evaluating
  container grant ACL membership (online `verifyHistory` checks live container
  write authorization).
- Replays the Loro updates in ascending `sequence` order, recomputes each step's
  cumulative `committedVersionVectorHash`, checks every `PeerClaim` signature
  and HKDF peer binding strictly, and checks every RFC 9162 inclusion proof and
  optional historical checkpoint consistency proof against the witness quorum.
- Reports each update's authenticated **witnessed upper-bound timestamp**
  (`created <= T_witnessed`, taken from the earliest verified witnessed
  checkpoint covering that leaf) alongside its authenticated **causal
  dependency partial order** (`causalDependencyUpdateIds`), without overclaiming
  a wall-clock lower bound across witness lag.

### Non-repudiable provenance versus plausible deniability

Tearleads deliberately chooses **non-repudiable cryptographic provenance** over
plausible deniability. Unlike off-the-record messaging protocols that rely on
ephemeral Diffie–Hellman shared secrets and symmetric MACs so participants can
deny past transcripts, Tearleads signs `RootIdentityPop`, `UserDeviceState`,
`PrincipalPolicyState`, `AccessEvent`, `SignedDocumentContentKeyBundle`,
`WriteHeader`, and `PeerClaim` artifacts with durable ML-DSA-87 keys and logs
their commitments in a witness-cosigned RFC 9162 transparency log. Once an
authorized reader exports a `.tlproof` v1 bundle (which includes the decrypted
Loro update stream and `contentKeys` bound to `contentKeyCommitment`), any
third party holding the pinned transparency trust manifest can independently
verify that the cited signing keys produced those artifacts and that the log
witnesses cosigned their inclusion by `T_witnessed`. Users and organizations
requiring plausible deniability should treat Tearleads' signed document history
and `.tlproof` export as incompatible with deniable authoring by design.

### What attribution proves and does not prove

- **Proves**: which signing key signed the upload that first delivered a range
  of `(peerId, counter)` operations among the updates the server served in
  commit order, and — whenever a verified `PeerClaim` is present (`"authored"`
  or `"relayed"`) — which enrolled device signing key cryptographically bound
  that `peerId` to this `documentId` within its valid `UserDeviceState`
  revocation window (authenticated client-side on pull, push-ack,
  `verifyHistory`, and offline `.tlproof` verification, subject to the
  server-omission and transparency limits below). On `"authored"` spans, the
  verified `WriteHeader` uploader and the verified `PeerClaim` holder are the
  same device; on `"relayed"` spans, `PeerClaim` does not sign individual
  relayed operations, so blame, contributors, and history stops credit the
  verified `WriteHeader` uploader while surfacing the peer-claim holder
  separately.
- **Legacy unclaimed peers (`"direct"`)**: for pre-`PeerClaim` historical
  updates or drafts created without an enrolled signing key, attribution proves
  only which authorized key uploaded the batch, not who typed every embedded
  operation.
- **Does not detect server omission or trailing truncation**: offline
  `.tlproof` bundles require direct inclusion in a witness-cosigned checkpoint
  (closing log split views within the external C2SP Ed25519 witness quorum
  bound for every included leaf), but dropping trailing updates after sequence
  `N` still verifies cleanly — a `.tlproof` bundle proves a verified **prefix**
  of history (complete only through the highest exported update sequence), not
  the absence of newer or omitted trailing updates. Gate 3 online transparency
  enforcement (`transparency_log_pins` and fail-closed proof verification in
  Rust, plus the standalone `tearleads transparency audit` monitor) is
  implemented and activates as pinned tier trust manifests and external C2SP
  witnesses roll out; online sync reads without an active trust manifest remain
  bounded by local checkpoints
  ([security boundaries](security-guarantees/boundaries.md#availability-is-out-of-scope)).
- **Does not verify timestamps from below**: `signedAt` and Loro change times
  are self-reported by the writing device, and `createdAt` is the server's
  unsigned clock; `createdAt` and the Byzantine-fault-tolerant witnessed upper
  bound (`T_witnessed` in `.tlproof` reports, computed as the
  `(maxColludingFaults + 1)`-th smallest distinct verified witness timestamp
  across the main and consistent historical checkpoints so `<= f` colluding
  witnesses cannot backdate it) bound creation time from **above** only
  (`created <= T_witnessed`), paired with causal partial ordering via
  `dependencyVersionVector`.

For deeper protocol details, see the
[Loro E2EE sync protocol](sync/loro-e2ee-sync-protocol.md),
[advisory op spans](sync/advisory-op-spans.md),
[peer ownership](sync/peer-ownership.md),
[document rekey and write history](sync/document-rekey-and-audit-history.md), and
[document history](developer/client-sdk/document-history.md).
