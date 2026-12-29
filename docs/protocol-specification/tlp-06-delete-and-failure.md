# TLP-06: Deletion, Failure Semantics & Conformance

Part of the [protocol specification](../protocol-specification.md)
(`draft-tearleads-protocol-00`). Normative keywords follow `TLP-01`
([tlp-01-foundations.md](./tlp-01-foundations.md#status-and-normative-conventions)).

## Delete And Purge Semantics

Removal is terminal and structural. Link, unlink, share, revoke, rekey, move,
document purge, and container delete carry signed access events. For the full
Trash, move, delete, and purge permission requirements, see
[permissions.md](../permissions.md#trash-and-deletion-permissions).

| Operation | Route & Signed Artifact | Reversible? | Preconditions | Peer Signal & Blob Effect |
| --- | --- | --- | --- | --- |
| **Trash relocation** | `document.link` + `document.unlink` or `container.move` under Trash system slot | Yes (ordinary signed relocation) | Trash is a `systemSlot` container and cannot be deleted or purged; move guards only the moved container's own slot | Normal manifest/link updates; no purge tombstone; blobs stay bound |
| **Document purge** | `POST /documents/:documentId/purge` (signed `document.purge` event) | No (terminal) | Admin on sole linked container path; document linked to **exactly 1** container (unlink multi-links first); not a container metadata document | Retains signed manifest chain + authorization path + redacted group snapshots at `GET /documents/:documentId/purge`; sole-reference blobs stamped with `dereferencedAt` for GC grace period (revivable by bind during grace; multi-bound blobs untouched) |
| **Leaf container delete** | `POST /containers/:containerId/delete` (signed `container.delete` event) | No (terminal) | Admin; empty, non-root, non-system leaf container (no child containers or linked user documents; own metadata document excluded from guard) | Single transaction keeps the signed event, writes per-recipient `deleted` sync tombstone (sole peer signal), deletes container row, tears down metadata document and orphaned blobs (stamped using DB wall clock after row locks so lock waits never consume GC grace) |

### Signed Document Purge And Retained Proofs (`TLP-06-R01` – `TLP-06-R02`)

- **`TLP-06-R01` (Server purge verification & teardown):**
  `POST /documents/:documentId/purge` **MUST** verify the signed
  `document.purge` event (binding current document manifest, sole linked
  container, and every manifest hash in the exact current root-to-leaf
  authorizing path), exact heads, root completeness, path contiguity,
  organization scope, signer admin access, single-container link count, and
  non-metadata-document status (returning `404` for unknown document ids). It
  stores the terminal event, removes the mutable document row, content keys,
  encrypted updates (with spans and
  [peer owners](../glossary/sync.md#peer-owner)), attachments, and live-head
  pointer, stamps `dereferencedAt` on newly unreferenced blobs (preserving any
  existing stamp; detached bindings never keep a blob live), and returns
  `purgedAt`.
- **`TLP-06-R02` (Retained purge proof, proof scoping & redacted snapshots):**
  The API **MUST** retain the signed document manifest chain, the exact signed
  authorization path, and redacted principal-policy snapshots (signed public
  state chain and committed membership/grant projections, with **no** encrypted
  payload, epoch-key row, or member envelope) for every referenced group head
  at `GET /documents/:documentId/purge` ([proof contract](../sync/document-purge-verification.md)).
  The API **MUST** enforce caller-scoped proof authorization: callers
  authorized through the purge-time path receive a terminal snapshot (users
  whose only access came through a path unlinked earlier **MUST** be refused);
  serving full manifest history **MUST** require that caller's recorded
  observation of a signed document head, and serving from an explicit earlier
  checkpoint **MUST** require that caller's recorded observation of that exact
  head (history includes cited public container/policy evidence, never keys).
  Group deletion can therefore erase recoverable key material without making
  earlier purges unverifiable.

### Client Purge-Proof Verification (`TLP-06-R03`)

Clients **MUST** take the expected organization, document head, and folder path
from their local pins (verified manifest checkpoints), never from the proof,
verify the proof from the single response without refetching (checking redacted
group signatures/commitments before using historical membership), and apply
this exact decision matrix. The one further read it allows is of a folder on the
path, to judge a later checkpoint of it. A person first met in a proof **MUST NOT**
be pinned unless a verified group or container state commits to that person's key:

| Local Checkpoint State vs. Purge Proof | Normative Client Action |
| --- | --- |
| Exact local document pin or signed transitions from pin/genesis | Commit terminal purge checkpoint and delete local document row + side state in one SQLite transaction (stale generation, identity replacement, cleanup failure, or interruption rolls back both for safe retry) |
| Missing history with no local checkpoint | Defer deletion without recording a security incident |
| Conflicting document checkpoint, container checkpoint, organization, or committed key | Keep the document and record a security incident; snapshots **MUST NOT** advance a conflicting checkpoint |
| No checkpoint of the root container on the authorizing path, or an unknown group or signer that no verified state commits to | Defer deletion without recording a security incident |
| Newer checkpoint on the authorizing path (ancestors included) that changed a container's place, or under which the signer may no longer delete | Withhold deletion without incidents or retry loops (ancestry cannot order the purge signature) |
| Newer checkpoint on the authorizing path that changed only members, keys, or names, and under which the signer may still delete, shown by one current read of the lowest such container | Commit the deletion as in the first row |
| Lost `POST /purge` response followed by coded `404 document_not_found` | Fetch and verify the retained proof from `GET /documents/:documentId/purge` |

Before signing `document.purge` or `document.unlink` for a folder deletion or an
emptied Trash, clients **MUST** check the document's [verified
placement](../sync/document-purge-verification.md#before-a-purge-is-signed)
against the selection. They **MUST NOT** sign on the unsigned listing alone.

### Leaf Container Teardown (`TLP-06-R04`)

Tearing down a non-empty folder is a client-orchestrated leaf-first cascade of
`POST /documents/:documentId/purge` and `POST /containers/:containerId/delete`.
A container's metadata document receives no purge tombstone because it is
withheld from client discovery; any guard failure on a container delete **MUST**
roll back the entire transaction, the stored event included.

The `container.delete` event names every manifest hash of the container's current
root-to-leaf path. The API **MUST** verify its signature and the signer's admin
access through that path, and answer `409 container_mutation_state_stale` if a
hash is no longer current. It keeps the event as the proof of the deletion; see
[signed folder deletion](../keying-design/signed-container-deletion.md).

### Deleted Folders In A Group Change (`TLP-06-R06`)

A group's signed policy still grants a folder after it was deleted. A client that
changes the group **MUST** ask for the [signed
deletion](../keying-design/signed-container-deletion.md) of each granted folder
that the server reports as `404 container_not_found`:

| Proof | Normative Client Action |
| --- | --- |
| Valid: the signer was an admin of the folder through the signed path, which has the last state of the folder that the client has verified or a later one | Leave the folder out of the change. A later state of a folder above it **MUST NOT** stop the change, unless it does not follow from the one in the proof |
| Missing, malformed, or without the states that connect its path | Stop the change. Nothing shows a false signature, so a security incident is not required |
| Not signed by an admin of the folder, from another organization than the group's, for an older state of the folder, or with a state of a folder on its path that is not older than the one the client has verified and does not follow from it | Stop the change and record a security incident |

If the group gets a new key, the client drops the grant of a folder that it left
out, but only if all of this holds for the signer:

- They are in the Members group of the organization.
- They are an admin of the folder through the signed path, with each group on it
  at its state in the current directory of the organization.
- If the client has verified a later state of a folder above, they are an admin
  through the present states of these folders as well.

The current directory is the one before the change. If one of these does not
hold, or the client cannot tell, it **MUST** keep the grant and tell the user,
because the folder keeps its old key.

A change without a new key keeps every grant. If somebody joins the Members group
in the same change, Members keeps its grants, also with a new key: the next key
change of its own drops them.

Accepting a proof **MUST NOT** advance the checkpoint of a folder. The policies
of the groups that its path names are stored as for a folder that is still there.
A client **MUST** also stop the change if the server still serves a folder inside
the deleted one.

## Failure Semantics

The protocol is strictly [fail-closed](../glossary/access.md#fail-closed).
[Projection tables](../glossary/sync.md#projection-row) are caches and indexes
only, never authority for encryption targets or access proofs (`TLP-06-R05`):

| Failure Class | Wire Signal | Normative Handling |
| --- | --- | --- |
| **Schema / syntax error** | Uncoded `400` validation error | Reject before persistence; clients **MUST NOT** infer recovery from uncoded `error` text |
| **Coded semantic `400`** | Exact `400 organization_read_model_cursor_invalid` or `400 document_sync_content_key_epoch_ahead` | Follow exact coded recovery: restart cursor pagination (`TLP-02-R07`) or refresh projection once (`TLP-04-R13`); unknown `400` codes are terminal |
| **Auth / authority refusal** | `401` (`session_refresh_required`, `two_factor_required`, `two_factor_invalid`), `429` (`two_factor_locked`), `403` (`organization_two_factor_required` or signer/session mismatch), or `403`/`404` (`organization_presentation_access_denied`) | Fail closed; refresh session only on exact `401 session_refresh_required`; keep local org copy on `403 organization_two_factor_required`; hide/purge local presentation projection only on exact `403`/`404 organization_presentation_access_denied` ([`TLP-02-R07`](./tlp-02-identity-and-policy.md#session-and-read-model-error-codes-tlp-02-r07)) |
| **Coded permanent absence** | Exact `404 container_not_found`, `404 document_not_found`, or `404 multipart_blob_stage_not_found` | Sole authority for anti-resurrection fences, local teardown / purge-proof fetch, or stage replacement; bare `404` **MUST** fail closed without destructive action |
| **Coded conflict** | Exact `409` codes in `TLP-02` – `TLP-05` (stale state, carried rekeys, peer ownership, uncommitted dependencies, version preconditions, expired stage) | Follow exact coded recovery (replan, rebase onto fresh peer or relay missing ops per [peer ownership](../sync/peer-ownership.md#billing-purge-recovery), adopt on exact `*_manifest_already_exists`); missing or unknown codes are terminal |
| **Cryptographic / checkpoint failure** | Local `KeyingVerificationError` (tampered signature, hash, chain, rollback, fork, or mismatched acknowledgement) | Refuse material, do not cache or decrypt, and append typed code + object refs to local security-incident ledger |
| **Unavailable material** | Network timeout, `5xx`, missing policy/key/blob/document material | Availability failure only — **MUST NOT** degrade to bypassing verification or accepting unsigned rows |

## Conformance, Vectors, And Formal Verification

Independent clients and clean-room verifiers implementing `TLP-01` through
`TLP-06` **SHOULD** validate against all four executable conformance suites
([formal/README.md](../../formal/README.md)):

| Suite | Command / Path | What It Proves |
| --- | --- | --- |
| **Canonical & keying vectors** | [`packages/core/crates/tearleads-core/src/canonical/vectors/`](../../packages/core/crates/tearleads-core/src/canonical/vectors/) and `*Vectors.test.ts` in [`packages/crypto/src/keying/`](../../packages/crypto/src/keying/) | Byte-exact canonical JSON, UTF-16 ordering, all 41 domain hashes, nonce domains, user device chains, and write headers |
| **Lean 4 proofs & replayed vectors** | [`formal/lean/vectors/`](../../formal/lean/vectors/) (`transparency.json`, `access.json`, `backup_anchors.json`, `sync_adoption.json`, `sync_http_slots.json`) + `bun run check:protocol-proofs` | Unbounded soundness/completeness of transparency Merkle proofs (Gate F3), container path-access/checkpoint/KEK-lineage algebra (Gate F4), UTF-16 ordering, `.tbu` v19 backup anchors, sync create-adoption / system-slot fold algebra, and HTTP slot admission |
| **TLA+ models & trace bridges** | [`formal/tla/protocol-models.txt`](../../formal/tla/protocol-models.txt) + `bun run check:protocol-models`, `check:protocol-negative-controls`, `check:no-brick-projection`, `check:member-identity-projection` | Exhaustive bounded state-space safety/liveness across keying, sync, attachments, local trust, realtime, and backup restore, plus fault-injected trace projections |
| **Kani, Bolero, & property conformance** | `bun run test:protocol-conformance` + [`packages/core/crates/tearleads-fuzz/`](../../packages/core/crates/tearleads-fuzz/) | Randomized signed-graph mutation properties (`fast-check`), CBMC `#[kani::proof]` harnesses on production Rust functions, and nightly `libFuzzer` |

## Security Considerations

Across `TLP-01` through `TLP-06`, the protocol enforces end-to-end content
confidentiality and client-verifiable access transitions against an untrusted
server while explicitly documenting its remaining boundaries (detailed in
[security-guarantees/boundaries.md](../security-guarantees/boundaries.md)):

- **Metadata visibility:** Container topology, document link sets, group
  memberships, rotation counts (`sealed_keyring` length), and co-linked
  structural manifests (`linkedContainerPublicPaths`) are server- or
  writer-visible by design; plaintext content and secret keys stay opaque.
- **First-contact identity & global freshness:** Durable full-bundle pins and
  monotonic local checkpoints block post-observation key substitution,
  rollback, and same-epoch forks; detecting cold-start rollback or split views
  across isolated devices requires out-of-band identity links, gossip, or
  external transparency witnessing.
- **Availability & malicious authorized writers:** Server withholding, durable
  processed-cursor omissions, and authorized writers signing well-formed but
  undecryptable wraps/bridges/keyrings are bounded availability faults (with
  `kek-log` / `dek-log` wrap backstops) rather than confidentiality bypasses.
- **Forward-only revocation:** Revoking access rotates keys for future writes
  while keeping retained history readable to current members; already-learned
  keys or plaintext remain in the hands of prior holders.
