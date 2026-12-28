# Keying Design: Content Keys

Part of the [keying design](../keying-design.md).

## Document Content Keys

A document has one canonical
[content-key bundle](../glossary/keys.md#content-key-bundle) per document key
epoch. Document write targets are the current KEK epochs of every linked
container:

```ts
type DocumentContentKeyTarget = {
  containerId: string;
  containerManifestHash: string;
  containerKeyEpochId: string;
  containerKeyEpoch: number;
};
```

For a content write, the client:

1. verifies the document manifest and linked container manifests;
2. verifies all referenced principal policies and identity keys;
3. derives the sorted target list;
4. computes `documentKeyTargetHash`;
5. verifies that the current canonical document content-key bundle commits to
   that exact [target hash](../glossary/keys.md#target-hash);
6. signs the encrypted write header over object id, document epoch, manifest
   hash, target hash, update metadata, and ciphertext hash.

The API rejects writes when submitted targets do not exactly match current
verified targets. Readers verify the signed write header before trusting target
metadata.

### Cross-Boundary Multi-Linked Wrapping

Write authorization requires one linked write path. Creating, linking,
unlinking, healing, or attaching a blob to a document wraps the content key to
every linked container's verified ML-KEM-1024 wrapping public key
(`containerKeyPublicKey`) committed in its signed manifest, without requiring
that container's secret KEK.

For co-linked containers outside an authorized writer's own access boundary
(`authorizingContainerPaths`), the writer projection supplies read-only
verification evidence so any authorized writer can heal or rotate a
multi-linked document independently without a spanning member:

| Surface | Served To | Disclosed For Verification | Never Disclosed |
| --- | --- | --- | --- |
| `linkedContainerPublicPaths` (alongside public principal-policy evidence) | Authorized writers only (omitted for read-only readers) | Current root-to-leaf signed access manifests (`containerId`, `parentContainerId`, `parentManifestHash`, `containerKeyEpochId`, `containerKeyPublicKey`, `metadataDocumentId`, `directGrants`, `referencedPrincipalHeads`, `referencedUserDeviceHeads`) plus public principal-policy evidence | Folder cleartext names/metadata, container KEKs, wrapped KEKs, sealed keyrings, predecessor bridges, other document or blob ciphertext, or decryption/mutation authority |
| `documentContainerManifestHistory` | Authorized writers (full co-linked chain); read-only readers (historical `signedBundle` citations only) | For writers: signed predecessor history and cited ancestor heads needed to verify chains from genesis, checkpoints, lineage floors, and whole-path KEK currency. For read-only readers: signed structural container manifests cited by historical `signedBundle`s so readers can verify writer-signed content-key bundles | Same secrecy boundary — public structural manifests only |

A device treats `authorizingContainerPaths` and `linkedContainerPublicPaths`
alike. Before it wraps a key or records anything, each container in them must be
one that the document's signed manifest links to, and must not be older than the
state this device has recorded for it or than one that the document's own signed
history or current content-key bundle cites. An older state is refused as a
rollback, and the edit stays queued. If another operation of the device moved
the recorded state while the answer was on its way, the device asks once more
first.

A device can only compare with what it has recorded. A container that was merely
displayed is not recorded: its read is not verified until sync or a write reads
the container. An older state than the displayed one can still be accepted until
then, unless the document's history or current content-key bundle cites a newer
one.

Combined with carried rekeys for multi-linked containers and their ancestors,
writers verify that each child's pinned parent manifest carries the current
parent's `containerKeyEpochId` before wrapping. If a co-linked or ancestor path
is still stale under an un-carried rotation, the SDK refuses to wrap to the
stale key, keeps queued writes, and parks under
`document_ancestor_repair_inaccessible` until repaired; losing all linked write
access remains an authorization refusal.

### Content Write Authorization

A content write-header signature proves which device produced the ciphertext
metadata, but not by itself that the device was allowed to write the object.
Because any reader with the current content key can usually produce fresh
ciphertext under that key, write verification treats write authorization as
part of the signed-header proof.

[`verifyWriteHeader`](../../packages/crypto/src/keying/writeHeader/writeHeader.ts)
verifies that:

- the signer identity/device key is trusted for the signed identity state
  referenced by the header;
- the header commits to the object id, organization id, object kind,
  content-key epoch, access manifest hash, key target hash, encryption suite,
  nonce or subkey derivation inputs, update metadata, and ciphertext hash;
- the committed access manifest and referenced principal policy heads verify;
- the signer had write access under the committed manifest state, not merely
  read access and not merely a mutable API-authenticated session;
- the committed key targets exactly match the verified graph for that manifest
  state.

Historical writes are verified against the manifest state they commit to, while
new writes must also satisfy the latest-state and local-checkpoint rules before
the API accepts them. For documents linked to multiple containers, write access
through at least one active linked container authorizes a document content
write, which is then encrypted to the full verified target set for all active
linked containers.

### AEAD Nonce And Subkey Discipline

Documents and blobs are multi-writer objects. Multiple devices may encrypt
different ciphertext records under the same content key epoch, including while
offline, so they must not rely on local counters or implicit library defaults
for nonce uniqueness. Every encrypted content record uses the suite
`aes-256-gcm-hkdf-sha256-record-key` under a verifier-enforced encryption
domain:

1. assign a globally unique UUIDv4 `contentRecordId` (122 CSPRNG random bits)
   for each encrypted update, blob version, or replacement object;
2. derive a per-record AEAD key with domain-separated HKDF inputs that include
   protocol version, organization id, object kind, object id, content-key
   epoch, encryption suite, and `contentRecordId`;
3. generate a fresh 96-bit AES-GCM IV for every encryption attempt and commit
   it in the encrypted record bytes covered by the signed `ciphertextHash`;
4. include the derivation-domain fields as AEAD additional authenticated data;
5. commit the suite and `nonceDomainHash` (over the derivation-domain fields)
   in the signed write header;
6. enforce uniqueness for both `contentRecordId` and `nonceDomainHash` within
   the same object/content-key epoch at storage time.

The random IV keeps accidental same-domain re-encryption from reusing an AEAD
key/nonce pair before a duplicate write reaches storage, maintaining the fixed
invariant that honest concurrent writers cannot reuse the same AEAD key/nonce
pair for two different plaintexts.

- **Plaintext-hash commitment:** For document updates, the header's signed
  `metadataHash` also commits a domain-separated HMAC of the plaintext update
  bytes keyed by HKDF from the document content key and record domain. This
  lets authorized readers verify plaintext integrity before importing into
  [Loro](../sync/loro-e2ee-sync-protocol.md) without giving the server an
  offline plaintext-confirmation oracle (it binds against server or storage
  substitution, not against a malicious authorized reader). Retained history
  thereby keeps a keyed identity for an authored plaintext while retaining its
  ciphertext, provided the signed header, original content-record id and epoch,
  and corresponding content key remain available.
- **Additive vs. shrinking target changes:** For additive changes, the document
  content key may be reused and wrapped to a new target if the target set only
  grows. For shrink or stale-bundle heal, subsequent writes open a new document
  content-key epoch carrying a writer-signed `SignedDocumentContentKeyBundle`
  (binding `openingContainerManifestHashes` and `authorizingManifestHashes`),
  an immutable
  [predecessor bridge](../glossary/keys.md#document-dek-predecessor-bridge),
  and a fixed-width [sealed keyring](../glossary/keys.md#document-dek-keyring)
  covering all prior epochs (`1 .. e - 1`); no rotation baseline is required.
  Revocation remains forward-only unless old ciphertext is re-encrypted.

### Content-Key Commitment

AES-GCM does not commit to its key: a ciphertext can be crafted to open under
two keys, and any ciphertext fails under a key its writer did not use. From a
failure alone, a reader cannot tell a bad update from a key that is not the
writer's. Each document content-key epoch therefore commits to its key (#3194):
a 32-byte lowercase-hex HKDF-SHA-256 output under salt
`tearleads.document.content-record-hkdf-salt` in info domain
`tearleads.document.content-key-commitment` with the document id and epoch. It
derives no record or plaintext-hash key, and two keys with one commitment would
be a SHA-256 collision.

- **Epoch registration:** The bundle that opens an epoch declares its
  `contentKeyCommitment`, and the API stores it once with the epoch. Any bundle
  resubmitted at a stored epoch (such as a link carrying the key to a new
  target) must declare the stored value; the API refuses (`400`) any other.
- **Update binding:** Every document update's encrypted envelope names the
  commitment of the key it was encrypted under, covered by the signed
  `ciphertextHash`. The API refuses (`400`) an update whose commitment does not
  match its epoch's, so every update of an epoch commits to one key.
- **Deterministic reader verdicts:** A reader checks each unwrapped key against
  its epoch's commitment and refuses a mismatch. Before decrypting an update
  (and only after verifying its signed header and ciphertext hash), it compares
  the envelope's commitment with its key; a mismatch is an availability failure
  recording no verdict. Under the committed key, AES-GCM authentication failure
  is a [void update](../glossary/content.md#void-update) at stage `decrypt`
  (and plaintext-hash mismatch at `plaintext_integrity`), so every reader
  reaches the same verdict. Because some engines report backend faults as
  `OperationError`, a decrypt refusal counts only when the record fails twice
  and a plaintext-sized canary round-trips under the record's key and AAD
  before and after the second refusal; any other failure (including a failed
  canary) records no verdict (`decrypt_runtime`).

> **Scope and availability:** Because the API cannot read a wrap, a member
> opening or carrying an epoch can still wrap a non-matching key to some
> target; readers of that target fail the commitment check until a member
> holding the committed key opens a new epoch (see
> [Availability Is Out Of Scope](../security-guarantees/boundaries.md#availability-is-out-of-scope);
> model-checked in
> [`ContentKeyCommitment.tla`](../../formal/tla/document-sync/ContentKeyCommitment.tla)).
> Blob content keys carry no key commitment: although ML-KEM-1024 wrapping does
> not authenticate the wrapper, the writer-signed `WriteHeader`
> (`ciphertextHash`) and AES-256-GCM chunk decryption reject both authentic
> ciphertext under a wrong key and server-re-encrypted ciphertext, keeping
> forged blob wraps strictly an availability fault.

### Document DEK Predecessor Bridge And Keyring

![Document DEK epoch artifacts: ML-KEM-1024 target wraps, HKDF-isolated seal keys, write-once predecessor bridge, fixed-width sealed keyring, signed bundle, and dek-log recovery.](../diagrams/document-dek-keyring.svg)

Epochs persist in `document_content_key_epochs`
([`documentContentKeys.ts`](../../packages/api-shared/src/schema/documentContentKeys.ts))
with a write-once ML-DSA-87 `signed_bundle` and, for every epoch `>= 2`, both
`predecessor_bridge` and `sealed_keyring` (`null` at epoch 1; check constraint
`document_content_key_epochs_rotation_artifacts_complete`). Rotations past
[`MAX_DOCUMENT_CONTENT_KEY_EPOCH`](../../packages/validators/src/util/documentContentKeyWire.ts)
(65,536) fail with `400` (`key_epoch_limit`), while retained history stays
readable.

To keep raw DEKs separate from record encryption keys,
[`deriveDocumentContentKeyArtifactSealKey`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyCommitment.ts)
derives 32-byte AES-256-GCM seal keys via HKDF-SHA-256 under salt
`tearleads.document.content-record-hkdf-salt` with canonical JSON info
(`version: 1`, `objectKind: "document"`, `objectId`, `contentKeyEpoch`) in
separate info domains:

| Artifact | Seal Key / Signing Domain | Payload & Exact Shape | Verification & Recovery Role |
| --- | --- | --- | --- |
| [**Predecessor bridge**](../glossary/keys.md#document-dek-predecessor-bridge) ([`documentContentKeyPredecessor.ts`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyPredecessor.ts)) | HKDF info `tearleads.document-content-key-predecessor-bridge.seal-key`; hash domain `tearleads.keying.document-content-key-predecessor-bridge` | Write-once `DocumentContentKeyPredecessorBridge` (`version: 1`, suite, `documentId`, consecutive epochs, distinct commitments, 12-byte canonical base64 `iv`, 48-byte `wrappedKey`); AAD domain `tearleads.document-content-key-predecessor-bridge.aad` | Seals epoch `e - 1`'s DEK under epoch `e`'s bridge seal key; writers verify commitments and round-trip decrypt on creation; readers check unwrapped DEKs against bridge and stored commitments |
| [**Sealed DEK keyring**](../glossary/keys.md#document-dek-keyring) ([`documentContentKeyKeyring.ts`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts)) | HKDF info `tearleads.document-content-key-keyring.seal-key`; hash domain `tearleads.keying.document-content-key-keyring` | `DocumentContentKeyKeyring`: 8-byte header (`u32 BE` version `1`, `u32 BE` count `e - 1`) + 64 bytes/epoch (32-byte commitment + 32-byte DEK); exact ciphertext `8 + (e - 1) * 64 + 16` bytes ([`expectedSealedDocumentContentKeyKeyringBytes`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts)); AAD domain `tearleads.document-content-key-keyring.aad` | `O(1)` cold-device history read for epochs `1 .. e - 1`; readers verify every entry against stored and derived commitments, and rotations re-seal only verified entries |
| **Signed bundle** (`SignedDocumentContentKeyBundle`, [`documentContentKeyBundle.ts`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyBundle.ts)) | ML-DSA-87 (`signDocumentContentKeyBundle` / `verifyDocumentContentKeyBundle`) | Commits to document/organization id, opening `linkSetManifestHash`, `openingContainerManifestHashes`, `authorizingManifestHashes`, `contentKeyEpoch`, `contentKeyCommitment`, `predecessorBridgeHash`, and `sealedKeyringHash` | Clients verify signature, opening KEK-epoch bindings (allowing same-KEK `container.grant` descendants), lineage floors, and signer write/admin authority before unwrapping or encrypting, blocking server-planted DEKs |

Because the server verifies signature, shape, hashes, and exact keyring length
rather than plaintext, a compromised writer can poison a keyring or bridge.
Readers recover via `GET /documents/{documentId}/dek-log` (up to 256
epochs/page: retained wraps for authorizing containers, write-once bridges, and
one optional `keyringForEpoch` keyring; `WrapBackstop`) and repair the keyring
on the next honest rotation
([`DocumentKeyringReachability.tla`](../../formal/tla/document-sync/DocumentKeyringReachability.tla)).

## Content-Key And KEK Wrapping Suites

Content-key and KEK wraps do not use the content-record HKDF suite (document
DEK bridges and keyrings share its salt but isolate keys through `*.seal-key`
info domains). All wrapping [suite identifiers](../cipher-suites.md) are:

| Suite Identifier | Purpose | Mechanism & Binding |
| --- | --- | --- |
| `tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek` | Document DEK to container public key | ML-KEM-1024 + HKDF-SHA-256 (salt `tearleads.content-key-kem-wrap.hkdf-salt.v1`) + AES-256-GCM; 12-byte IV = leading bytes of 1,568-byte `kemCipherText`; info/AAD binds suite, object id, epoch, container id, container key epoch id, and public-key fingerprint |
| `tearleads.blob.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek` | Blob DEK to container public key | Same ML-KEM-1024 + HKDF-SHA-256 + AES-256-GCM construction and canonical AAD binding |
| `tearleads.container-kek-wrap.ml-kem-1024-aes-256-gcm` | Container KEK to user or managed-principal key | ML-KEM-1024 + AES-256-GCM; selected by `recipientKind` (`"user"` / `"group"`), no suite field on row |
| `tearleads.container-kek-wrap.ml-kem-1024-aes-256-gcm-parent-kek` | Container KEK to parent-container KEK | ML-KEM-1024 + AES-256-GCM to parent derived public key; selected by `recipientKind: "container"` |
| `tearleads.container-kek-wrap.aes-256-gcm-predecessor-kek` | Predecessor container KEK to successor KEK | AES-256-GCM; suite and version persisted per bridge row |
| `tearleads.container-kek-keyring.aes-256-gcm-current-kek` | Container KEK history keyring under current KEK | AES-256-GCM over fixed-width `8 + (n - 1) * 64` byte plaintext |
| `tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek` | Predecessor document DEK to successor DEK | AES-256-GCM under HKDF bridge seal key derived from successor DEK |
| `tearleads.document.content-key-keyring.aes-256-gcm-current-dek` | Document DEK history keyring under current DEK | AES-256-GCM under HKDF keyring seal key derived from current DEK |

Document and blob content-key target envelopes carry `wrappingMetadata.suite`
and a canonical 1,568-byte `kemCipherText` encapsulated to the target
container's signed `containerKeyPublicKey`. Container KEK wraps carry no suite
field: `recipientKind` selects the user/managed-principal ML-KEM path or the
parent-container ML-KEM path.

### Derived Parent Wrapping Key Pair

Every keyed container signs `containerKeyPublicKey` (canonical base64 of the
1,568-byte ML-KEM-1024 public key, validated against FIPS 203 section 7.2
length and coefficient checks) in its access event and manifest key-target
commitment. Grant and recitation events preserve it with the KEK epoch;
creation, rekey, revoke, and move events bind the replacement public key.
Unkeyed states carry `null` for both the KEK epoch and public key.

- **Deterministic derivation:** The parent wrapping key pair is derived from
  its 32-byte KEK via HKDF-SHA-256 (64 output bytes, UTF-8 salt
  `tearleads.container-kek.parent-wrapping.ml-kem-1024.v1`, UTF-8 container ID
  as info) seeding ML-KEM-1024 key generation. Readers check the derived public
  key against the signed current state; retained historical KEKs derive the
  matching historical decapsulation keys.
- **Public-only parent wraps:** All authors and readers use public parent wraps
  (1,568-byte KEM ciphertext, 1,568-byte signed public key before base64);
  there is no symmetric parent-wrap path. A child-only writer can wrap a new
  child KEK to the verified parent public key without learning its secret.
  Public keys add public metadata, not access to ancestor keys.
- **Exact parent-pin verification:** The parent recipient fingerprint is the
  signed epoch-record hash. A child epoch's parent pin must equal the parent
  epoch named by its signed creation event's verified dependency citation, even
  when naming the current parent — a self-consistent epoch record and wrap
  target cannot substitute another parent epoch, and a later grant or
  recitation cannot stand in for the first signed manifest of that key epoch.
  Historical parent resolution is enabled only for read/recovery; write
  verification always requires the current parent epoch.

### Carried Descendant Rekeys And Inaccessible Intermediates

Whole-path write-currency checks remain necessary even with public parent
wrapping: a stale intermediate key can still be known to a revoked ancestor
holder, so descendants must not wrap future keys to it. Public wrapping enables
independent repair immediately below a current parent, but a writer whose only
grant sits below a stale intermediate cannot repair that intermediate:

- A rekey is authorized over the root-to-target path, so a grant further down
  never counts.
- The writer is never given the intermediate's key: besides being reachable by
  the revoked holder, it opens the intermediate's other children outside that
  grant.

Because no device may wait on another device's write, that stranded state is
never committed. The invariant is that **every proper ancestor of a directly
granted container — and every container holding a multi-linked document
(`>= 2` linked containers) along with its proper ancestors — always has a
current parent edge**.

![Carried descendant rekeys: when Root rotates, Mid above a directly granted Leaf and any multi-linked container plus its proper ancestors rotate atomically in the same transaction up to the 1,024-node structural cap (256 inline or up to 1,024 staged), while unshared branches repair lazily.](../diagrams/carried-rekey-hierarchy.svg)

| Rule | Enforcement & Behavior |
| --- | --- |
| **Atomic carried closure** | Any `rekey`, `revoke`, or `move` must carry, in its own transaction, the rekeys of every owed descendant strictly below it; the API refuses incomplete rotations and names the missing levels. |
| **Self-revoker guard** | A self-revoker losing write access on owed levels is refused with `container_descendant_rekeys_inaccessible`; another authorized member must complete that revoke. Retained access inherits downward. |
| **First direct grant** | A container's first direct grant requires the chain above it to be current; the sharer repairs a lazily stale path first (not necessarily atomically, since repairs never strand anyone). A container that already carries a grant owes nothing more for another grant. |
| **Inline document/blob repairs** | Checked against the same rule; under the invariant a stale container is never above a granted or multi-linked container, so honest inline repairs cannot trip it. |
| **Group rematerialization** | Held to the same rule: a rekey or revoke among a policy's containers carries what it owes parent-first under the rotation it rides; a level stranded between two of its containers is carried unnamed; each entry cites heads left by earlier entries, grants included. |
| **Lazy unshared branches** | Containers with no grant or multi-linked document beneath them still repair lazily (first writer wins), keeping rotation cost proportional to shared/multi-linked structure rather than total subtree size. |
| **Structural 1,024-node cap** | The org's non-root structural carry-node count is capped at `1,024` (`MAX_STAGED_CARRIED_REKEYS`): `share` (including group policy grant additions and creates with direct grants), subtree `move` under a non-root parent, and multi-container document `link` refuse atomically with `409 container_carried_rekey_limit_reached`, while `revoke`, `rekey`, `unlink`, and `purge` are never refused. Closures up to `256` (`MAX_ROTATION_CONTAINER_REKEYS`) travel inline in one request, and larger closures up to `1,024` upload in 64-entry chunks to an uncommitted carried-rekey stage and promote atomically in the committing transaction with no lazy remainder (see [limits-hard.md](../limits-hard.md#container-keying)). |

The
[inaccessible-intermediate repair model](../../formal/tla/container-keying/InaccessibleIntermediateRepair.md)
and
[staged carried-rekey model](../../formal/tla/container-keying/StagedCarriedRekeys.md)
cover this rule, staged promotion, and the rejected alternatives.

## Blob Content Keys

Blob targets derive from the union of active signed attachment bindings. For
each active binding:

1. verify the attachment event signature;
2. verify the referenced document manifest;
3. derive the document's linked container KEK targets.

### Target Union And Lock-Scoped Merging

The blob content key is wrapped to the union of those container KEK targets:

- **Scoped submission & merge:** A bind submits only its new binding's targets
  and target hash. The API holds the blob row lock, checks that exact scope,
  carries every other stored binding's envelopes byte for byte (including
  retained historical epochs), and recomputes the merged stored hash. Read
  access to an existing blob never permits replacing another binding's key
  material.
- **Retired-target restoration:** A retired blob target that re-enters a bundle
  is the one case where what lands is not what was submitted — the server
  discards the resubmitted wrap and writes back the authentic stored one so
  active key material cannot be replaced.
- **Fresh destination indexing:** For fresh link-set attachment envelopes, the
  SDK indexes KEKs by the full container, manifest, epoch identity, and epoch
  number derived from verified current paths. Historical keyring keys can
  authenticate existing content but cannot serve as fresh destinations chosen
  by unsigned target rows; existing authenticated envelopes for an inaccessible
  linked container remain reusable.
- **Completeness:** Clients and the API reject blob writes or attachment
  commits that omit targets for other active bindings.

### Envelope Shape And Validation Order

Document and blob content-key envelopes share one public format check with no
legacy-suite or alternate-encoding paths: the object-kind-specific ML-KEM-1024
suite, a canonical base64 1,568-byte `kemCipherText`, and a canonical base64
48-byte wrapped 32-byte key plus authentication tag.

- **Strict write vs. tolerant read:** On newly submitted material, the API
  additionally requires `wrappingMetadata` to carry *exactly* `suite` and
  `kemCipherText`, rejecting failures before persistence. Every submitted
  envelope is held to this strict shape — including retained wraps that link,
  unlink, bind, [rewrap](../glossary/keys.md#rewrap), and sync writes resubmit
  verbatim (there is no retained-envelope exemption). Clients apply the same
  check when reading stored envelopes minus that exact-key requirement, so an
  unrecognized metadata key never makes a decryptable envelope unreadable;
  stored projection reads remain available for diagnostics, though malformed
  stored material cannot be resubmitted unchanged.
- **Validation precedence:** When a bundle submission is both malformed and
  stale, staleness usually wins:
  1. target hash and current-target checks run first;
  2. envelope shape checks run next;
  3. target-set comparison runs after envelope shape checks.
- **Blob rewrap precedence:** A blob rewrap has no preceding target-hash check
  (it recomputes the hash afterward), so its epoch and coverage checks run
  first before envelope shape checks.
- **Availability boundary:** These checks validate structure only; only a
  recipient holding the KEK can authenticate the ciphertext and recover the
  key. An authorized writer can still submit well-shaped, undecryptable
  material.

### Encrypted Blob Separation And Framing

Blob encrypted bytes and blob key packages are separate records:

- The **encrypted blob record** carries the encrypted payload and metadata:
  blob id, byte length, content-key epoch, content record id, nonce-domain
  hash, metadata hash, IV, suite, and ciphertext.
- The [**blob content-key bundle**](../glossary/keys.md#blob-content-key-bundle)
  lives in `blob_content_key_epochs` and `blob_content_key_targets`. Attachment
  listing responses return that bundle alongside server-visible binding
  metadata (bind responses acknowledge by hash).

Before promotion, the API hashes the [staged](../glossary/content.md#blob-stage)
object stream and validates it with the same binary-envelope parser SDK readers
use — magic, bounded canonical JSON header (64 KiB plus fixed prefix), exact
fields, suite/version, chunk layout, canonical 12-byte IV, and total encrypted
length — sharing the existing hashing pass. The transaction binds the parsed
blob id, content-key epoch, record id, metadata hash, and nonce domain to the
signed write header; rejection rolls back promotion and binding. As with wraps,
framing checks cannot prevent an authorized writer from submitting well-shaped
ciphertext that fails authentication or contains unwanted content.

### Rewrap Versus Re-Encryption

Separating key packages from encrypted bytes lets wraps evolve without
restaging immutable blob bytes:

| Scenario | Key Epoch | Encrypted Bytes | Behavior |
| --- | --- | --- | --- |
| **Active bindings grow** | Same epoch | Unchanged | Wrap the existing blob content key to the expanded target set |
| **Container KEK rotates (bindings unchanged)** | Same epoch | Unchanged | Rewrap the existing blob content key to the new current container KEK targets; the latest stored bundle remains source material for any retained authorized client that can unwrap one target |
| **Access shrink where future use should not depend on the old blob key** | New epoch on replaced or re-encrypted bytes | Replace or re-encrypt | Do not silently rotate the content-key epoch on immutable bytes; replace or re-encrypt the blob so the encrypted record and write header remain bound to the key epoch that decrypts them |

## Local-First Create Intents

Local-first creation queues local intents, not fake access hashes. The SDK's
durable outbox (`local_intents`) holds container creates, container moves, and
document placements, one intent per lane and subject,
[replayed in creation order](../sync/client-sync-ordering/structural-phase.md#structural-phase).
An intent records its target, sync status, and, once a create is accepted, the
remote container id and metadata access-state hash.

Replay signs each access event against the latest verified remote manifests. A
child under a local-only parent waits until the parent's create is accepted:

1. submit parent create against the latest verified remote parent manifest;
2. receive authoritative parent manifest and KEK target state;
3. submit child create signed against that authoritative parent result.

Documents created in a pending folder likewise wait for the folder's create.
The API accepts only server manifest hashes as access preconditions. If the
remote parent changed while offline, the client verifies the new parent
manifest and re-signs the pending create against it.
