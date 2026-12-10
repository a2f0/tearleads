# Keying Design: Content Keys

Part of the [keying design](../keying-design.md).

## Document Content Keys

A document has one canonical
[content-key bundle](../glossary/keys.md#content-key-bundle) per document key epoch.

Document write targets are the current KEK epochs of every linked container:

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

Write authorization requires one linked write path. Creating, linking,
unlinking, healing, or attaching a blob to a document wraps the content key to
every linked container's verified ML-KEM-1024 wrapping public key
(`containerKeyPublicKey`) committed in its signed manifest, without requiring
that container's secret KEK. For co-linked containers outside an authorized
writer's own access boundary (`authorizingContainerPaths`), the writer
projection serves their current root-to-leaf signed access manifest paths
(`linkedContainerPublicPaths`), the signed predecessor history and cited
ancestor heads needed to verify each chain from genesis (in
`documentContainerManifestHistory`), and public principal-policy evidence;
read-only readers do not receive `linkedContainerPublicPaths`, though
`documentContainerManifestHistory` still carries signed structural container
manifests cited by historical `signedBundle`s so readers can verify
writer-signed content-key bundles (public structural metadata only, never keys
or ciphertext). This
intentionally discloses current and historical structural signed manifest
fields for those co-linked containers (`containerId`, `parentContainerId`,
`parentManifestHash`, `containerKeyEpochId`, `containerKeyPublicKey`,
`metadataDocumentId`, `directGrants`, `referencedPrincipalHeads`,
`referencedUserDeviceHeads`) so the caller can cryptographically verify
signatures, chain authority from genesis, checkpoints, document lineage floors,
and whole-path KEK currency (confirming each child's pinned parent manifest
carries the current parent's `containerKeyEpochId`) before wrapping. It never
discloses folder cleartext names/metadata, container KEKs, wrapped KEKs, sealed
keyrings, predecessor bridges, or any other document or blob ciphertext, and
the served manifests are read-only verification inputs that confer no
decryption or manifest/grant mutation authority over the co-linked container.
Combined with carried rekeys for multi-linked containers and their ancestors,
any authorized writer can heal or rotate a multi-linked document independently
without a spanning member. If a co-linked or ancestor path is still stale under
an un-carried rotation, the SDK refuses to wrap to the stale key, keeps queued
writes, and parks under `document_ancestor_repair_inaccessible` until repaired;
losing all linked write access remains an authorization refusal.

### Content Write Authorization

A content write-header signature proves which device produced the ciphertext
metadata, but not by itself that the device was allowed to write the object.
Because any reader with the current content key can usually produce fresh
ciphertext under that key, write verification must treat write authorization as
part of the signed-header proof.

[`verifyWriteHeader`](../../packages/crypto/src/keying/writeHeader/writeHeader.ts)
must verify that:

- the signer identity/device key is trusted for the signed identity state
 referenced by the header;
- the header commits to the object id, organization id, object kind, content-key
 epoch, access manifest hash, key target hash, encryption suite, nonce or
 subkey derivation inputs, update metadata, and ciphertext hash;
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
offline, so must not rely on local counters or implicit library defaults for
nonce uniqueness. Every encrypted content record needs a verifier-enforced
encryption domain:

1. assign a globally unique, high-entropy `contentRecordId` for each encrypted
 update, baseline, blob version, or replacement object, such as a UUIDv4 or
 another identifier with at least 128 bits of CSPRNG randomness;
2. derive a per-record AEAD key with domain-separated HKDF inputs that include
 protocol version, organization id, object kind, object id, content-key epoch,
 encryption suite, and `contentRecordId`;
3. generate a fresh 96-bit AES-GCM IV for every encryption attempt and commit
 it in the encrypted record bytes covered by the signed `ciphertextHash`;
4. include the derivation-domain fields as AEAD additional authenticated data;
5. commit those fields in the signed write header;
6. reject duplicate `contentRecordId` or duplicate derived nonce domains for the
 same object/content-key epoch.

For document updates, the header's signed `metadataHash` also commits a
domain-separated HMAC of the plaintext update bytes. Its key is derived by HKDF
from the document content key and record domain, so authorized readers can
verify it without exposing an offline plaintext-confirmation oracle to the
server. A content-key holder can also generate a commitment for arbitrary
plaintext, so this binds the record against server or storage substitution, not
against a malicious authorized reader. Readers authenticate the metadata,
decrypt the record, and reject a plaintext-hash mismatch before importing it
into [Loro](../sync/loro-e2ee-sync-protocol.md). Retained history thereby keeps
a keyed identity for an authored plaintext while retaining its ciphertext,
provided the signed header, original content-record id and epoch, and
corresponding content key remain available. A full-history rotation snapshot's
commitment is not comparable to its constituent per-update commitments, so this
is weaker than per-update re-encryption with inner author signatures, which the
protocol does not implement.

The content-record suite is `aes-256-gcm-hkdf-sha256-record-key`. A content
writer supplies a UUIDv4 `contentRecordId`, commits the suite in the signed
write header, and commits a `nonceDomainHash` over the protocol version,
organization id, object kind, object id, content-key epoch, suite, and
`contentRecordId`. The content record domain is the input to per-record key
derivation, and the encrypted record carries a fresh random AES-GCM IV.
Storage enforces uniqueness for both `contentRecordId` and `nonceDomainHash`
within the same object/content-key epoch, while the random IV keeps accidental
same-domain re-encryption from reusing the same AEAD key/nonce pair before the
duplicate write reaches server storage. The invariant is fixed: honest
concurrent writers must be unable to reuse the same AEAD key/nonce pair for two
different plaintexts.

For additive changes, the document content key may be reused and wrapped to a
new target if the target set only grows. For shrink or stale-bundle heal,
subsequent writes open a new document content-key epoch carrying a
writer-signed `SignedDocumentContentKeyBundle` (binding
`openingContainerManifestHashes` and `authorizingManifestHashes`), an immutable
[predecessor bridge](../glossary/keys.md#document-dek-predecessor-bridge), and
a fixed-width [sealed keyring](../glossary/keys.md#document-dek-keyring)
covering all prior epochs (`1 .. e - 1`); a rotation baseline is not required.
Revocation remains forward-only unless old ciphertext is re-encrypted.

### Content-Key Commitment

AES-GCM does not commit to its key: a ciphertext can be crafted to open under
two keys, and any ciphertext fails under a key its writer did not use. From a
failure alone, a reader cannot tell a bad update from a key that is not the
writer's. Each document content-key epoch therefore commits to its key (#3194).
The commitment is an HKDF-SHA-256 output of the content key under the
content-record salt, in the domain `tearleads.document.content-key-commitment`
with the document id and epoch: 32 bytes, written as lowercase hex. It derives
no record or plaintext-hash key, and two keys with one commitment would be a
SHA-256 collision.

- The bundle that opens an epoch declares its `contentKeyCommitment`, and the
  API stores it once with the epoch. A bundle submitted again at a stored
  epoch, such as a link that carries the key to a new target, must declare the
  stored value; the API refuses (400) any other.
- Every document update's encrypted envelope names the commitment of the key
  it was encrypted under, and the signed `ciphertextHash` covers the envelope.
  The API refuses (400) an update whose commitment is not its epoch's, so every
  update of an epoch commits to one key.
- A reader checks each key it unwraps against its epoch's commitment and
  refuses one that does not match. Before decrypting an update, and only after
  the update matches its signed header and ciphertext hash, it compares the
  envelope's commitment with its key. A mismatch is an availability failure
  that records no verdict. Under the committed key, an AES-GCM authentication
  failure is a [void update](../glossary/content.md#void-update) at stage
  `decrypt`, as a plaintext-hash mismatch is at `plaintext_integrity`, so every
  reader that judges an update reaches the same verdict. Some engines report a
  backend fault as the same `OperationError`, so a refusal counts only when the
  record is refused twice and a canary as large as its plaintext, sealed and
  opened under the record's key and associated data, round-trips before and
  after the second refusal. Any other failure while deriving keys or
  decrypting, a failed canary included, is the reader's own runtime, not a
  verdict: stage `decrypt_runtime`.

The API cannot read a wrap, so a member that opens an epoch or carries its key
to a new target can still wrap another key to some target. A reader of that
target fails the epoch's commitment and cannot read the epoch until a member
holding the committed key opens a new one; see [Availability Is Out Of
Scope](../security-guarantees/boundaries.md#availability-is-out-of-scope).
[`ContentKeyCommitment.tla`](../../formal/tla/document-sync/ContentKeyCommitment.tla)
model checks these rules. Blob content keys and records carry no key commitment;
because ML-KEM-1024 public-key wrapping does not authenticate the wrapper, a
dishonest server holding a container's signed `containerKeyPublicKey` can
substitute a valid wrap for an arbitrary key, but the writer-signed
`WriteHeader` (`ciphertextHash`) and AES-256-GCM chunk decryption reject both
the authentic ciphertext under the wrong key and any server-re-encrypted
ciphertext, keeping forged blob wraps strictly an availability fault rather
than a plaintext forgery.

### Document DEK Predecessor Bridge And Keyring

Epochs persist in `document_content_key_epochs`
([`documentContentKeys.ts`](../../packages/api-shared/src/schema/documentContentKeys.ts))
with a write-once ML-DSA-87 `signed_bundle` and, for every epoch `>= 2`, both
`predecessor_bridge` and `sealed_keyring` (`null` at epoch 1; check constraint
`document_content_key_epochs_rotation_artifacts_complete`). Rotations past
[`MAX_DOCUMENT_CONTENT_KEY_EPOCH`](../../packages/validators/src/util/documentContentKeyWire.ts)
(65,536) fail with `400`, which clients surface as `key_epoch_limit`; retained
history stays readable. To keep raw DEKs separate from record encryption keys,
[`deriveDocumentContentKeyArtifactSealKey`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyCommitment.ts)
derives a 32-byte AES-256-GCM seal key via HKDF-SHA-256 under the shared salt
`tearleads.document.content-record-hkdf-salt`, isolated by canonical JSON info
(`version: 1`, `objectKind: "document"`, `objectId`, `contentKeyEpoch`) in
domain `tearleads.document-content-key-predecessor-bridge.seal-key` or
`tearleads.document-content-key-keyring.seal-key`.

The write-once
[**predecessor bridge**](../glossary/keys.md#document-dek-predecessor-bridge)
(`DocumentContentKeyPredecessorBridge`: `version: 1`, `wrappingSuite`,
`documentId`, `predecessorEpoch`, `predecessorCommitment`, `successorEpoch`,
`successorCommitment`, 12-byte canonical base64 `iv`, 48-byte `wrappedKey`)
seals epoch `e - 1`'s DEK under epoch `e`'s bridge seal key
([`documentContentKeyPredecessor.ts`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyPredecessor.ts)).
AES-GCM AAD is canonical JSON in domain
`tearleads.document-content-key-predecessor-bridge.aad` binding version, suite,
document id, consecutive epochs, and distinct commitments; its hash under
`tearleads.keying.document-content-key-predecessor-bridge` is signed as
`predecessorBridgeHash`. Writers verify both commitments and round-trip decrypt
on creation; readers check the unwrapped DEK against bridge and stored
commitments.

The fixed-width [**sealed keyring**](../glossary/keys.md#document-dek-keyring)
(`DocumentContentKeyKeyring`: `version: 1`, `sealingSuite`, `documentId`,
`contentKeyEpoch`, `contentKeyCommitment`, 12-byte `iv`, `sealed`) seals prior
DEKs `1 .. e - 1` under epoch `e`'s keyring seal key. Plaintext is an 8-byte
header (`u32 BE` version `1`, `u32 BE` count `e - 1`) plus 64 bytes per
ascending predecessor (32-byte raw commitment + 32-byte DEK), giving exact
ciphertext length `8 + (e - 1) * 64 + 16` bytes enforced server- and client-side
([`expectedSealedDocumentContentKeyKeyringBytes`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts)).
AAD binds version, suite, document id, epoch, and commitment in domain
`tearleads.document-content-key-keyring.aad`; its hash under
`tearleads.keying.document-content-key-keyring` is signed as
`sealedKeyringHash`. Readers verify each entry against stored and derived
commitments, and rotations re-seal only verified entries.

Each epoch opens with a writer-signed `SignedDocumentContentKeyBundle`
([`documentContentKeyBundle.ts`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyBundle.ts):
`signDocumentContentKeyBundle` / `verifyDocumentContentKeyBundle`) committing to
document/organization id, opening `linkSetManifestHash`,
`openingContainerManifestHashes`, `authorizingManifestHashes`,
`contentKeyEpoch`, `contentKeyCommitment`, `predecessorBridgeHash`, and
`sealedKeyringHash`. On every untrusted projection and historical bundle,
clients verify the ML-DSA-87 signature, opening KEK-epoch bindings (allowing
same-KEK `container.grant` descendants), lineage floors, and signer write/admin
authority before unwrapping or encrypting, preventing a dishonest server holding
`containerKeyPublicKey` from planting a DEK of its choosing. Cold devices open
prior DEKs in O(1) from `sealedKeyring`. Since the server checks signature,
shape, hashes, and exact keyring length rather than plaintext, a compromised
writer can poison a keyring or bridge; readers recover via
`GET /documents/{documentId}/dek-log` (up to 256 epochs/page: retained wraps for
authorizing containers, write-once bridges, and one optional `keyringForEpoch`
keyring; `WrapBackstop`) and repair the keyring on the next honest rotation
([`DocumentKeyringReachability.tla`](../../formal/tla/document-sync/DocumentKeyringReachability.tla)).

### Content-Key And KEK Wrapping Suites

Content-key and KEK wraps do not use the content-record HKDF suite (document DEK
bridges and keyrings share its salt but separate keys via `*.seal-key` info
domains). Their [suite identifiers](../cipher-suites.md) are:

- document content-key to container public key (ML-KEM-1024 + HKDF-SHA-256 + AES-256-GCM):
  `tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek`
- blob content-key to container public key (ML-KEM-1024 + HKDF-SHA-256 + AES-256-GCM):
  `tearleads.blob.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek`
- container KEK to user or managed-principal key:
  `tearleads.container-kek-wrap.ml-kem-1024-aes-256-gcm`
- container KEK to parent-container KEK:
  `tearleads.container-kek-wrap.ml-kem-1024-aes-256-gcm-parent-kek`
- successor container KEK to predecessor container KEK:
  `tearleads.container-kek-wrap.aes-256-gcm-predecessor-kek`
- predecessor keyring sealed under the current container KEK:
  `tearleads.container-kek-keyring.aes-256-gcm-current-kek`
- predecessor document DEK sealed under successor DEK (via HKDF seal key):
  `tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek`
- predecessor document DEK keyring sealed under current DEK (via HKDF seal key):
  `tearleads.document.content-key-keyring.aes-256-gcm-current-dek`

Document and blob content-key target envelopes carry `wrappingMetadata.suite`
and a canonical 1,568-byte `kemCipherText` encapsulated to the target
container's signed `containerKeyPublicKey`. Wrapping derives the AES-256-GCM
key from the ML-KEM-1024 shared secret via HKDF-SHA-256 (salt
`tearleads.content-key-kem-wrap.hkdf-salt.v1`, info/AAD binding suite, object
id, content-key epoch, container id, container key epoch id, and container
public key fingerprint) and takes the 12-byte IV from the leading bytes of
`kemCipherText`. Container KEK wraps carry no suite field: `recipientKind`
selects the user/managed-principal ML-KEM wrap path or the parent-container
ML-KEM wrap path.

Every keyed container signs `containerKeyPublicKey` in its access event and
manifest key-target commitment. Grant and recitation events preserve it with
the KEK epoch. Creation, rekey, revoke, and move events bind the replacement
public key. The encoding is canonical base64, with the ML-KEM-1024 length and
coefficient checks from FIPS 203 section 7.2. Unkeyed states carry null for both
the KEK epoch and public key.

The parent wrapping key pair is derived from its 32-byte KEK using HKDF-SHA-256:
64 output bytes, UTF-8 salt
`tearleads.container-kek.parent-wrapping.ml-kem-1024.v1`, and UTF-8 container ID
as info. Those bytes seed ML-KEM-1024 key generation. Readers check the derived
public key against the signed current state; retained historical KEKs derive
the matching historical decapsulation keys. A child-only writer can wrap
a new child KEK to the verified parent public key without learning its secret.
The parent recipient fingerprint is the signed epoch-record hash. The child
epoch's parent pin must equal the parent epoch named by its signed creation
event's verified dependency citation, even when the pin names the current
parent. A self-consistent epoch record and wrap target cannot substitute
another parent epoch. A later grant or recitation cannot stand in for the first
signed manifest of that key epoch. Historical parent resolution is enabled only
for read/recovery; write verification still requires the current parent epoch.

All authors and readers use public parent wraps; there is no symmetric
parent-wrap path. Each parent KEM ciphertext is 1568 bytes, and each signed
public key is 1568 bytes before base64 encoding. Public keys add public
metadata, not access to ancestor keys.
Whole-path write-currency checks remain necessary: a stale intermediate key
can be known to a revoked ancestor holder, so descendants must not wrap future
keys to it. Public wrapping enables independent repair immediately below a
current parent; it does not reach further up.

A writer whose only grant sits below a stale intermediate therefore cannot
restore currency itself. A rekey is authorized over the root-to-target path, so
a grant further down never counts, and the writer is never given the
intermediate's key: besides being reachable by the revoked holder, it opens the
intermediate's other children, which that grant does not cover.

No device may wait on another device's write, so that state is never committed.
The invariant is that every proper ancestor of a directly granted container —
and every container holding a multi-linked document (`>= 2` linked containers)
along with its proper ancestors — has a current parent edge. A rekey, revoke,
or move must carry, in its own transaction, the rekeys of every owed descendant
strictly below it; the API refuses it otherwise and names them. A self-revoker
losing write access on owed levels is refused with
`container_descendant_rekeys_inaccessible`; another authorized member must
complete that revoke. Retained access inherits downward. A container's first
direct grant requires the chain above it to be current, and the sharer repairs
a lazily stale path first; those repairs need not be atomic, since a repair
never strands anyone. A container that already carries a grant owes nothing
more for a further one. Inline repairs inside document and blob writes are
checked against the same rule, though under it a stale container is never above
a granted one or a multi-linked container, so an honest inline repair cannot
trip it. With those levels current, a grantee repairs its own subtree
independently, and multi-linked documents wrap across access boundaries using
each co-linked container's verified public wrapping key as described above.

Containers with no grant or multi-linked document beneath them still repair
lazily, first writer wins, which keeps a rotation's cost proportional to what
is shared or multi-linked below it rather than to the subtree. A child
container carries no direct grant unless shared, so the carried set is usually
empty. The organization's non-root structural carry-node count is capped
structurally at 256 (`MAX_ROTATION_CONTAINER_REKEYS`): `share` (including group
policy grant additions and creates with direct grants), subtree `move` under a
non-root parent, and multi-container document `link` refuse atomically with
`409 container_carried_rekey_limit_reached` before growing past 256, while
`revoke`, `rekey`, `unlink`, and `purge` are never refused. Every reachable
tree therefore fits the single-rotation cap with no lazy remainder (staged
scale-up past 256 is tracked in
[#3602](https://github.com/a2f0/tearleads/issues/3602); see
[limits-hard.md](../limits-hard.md#container-keying)). Group rematerialization
is held to the same rule: a
rekey or revoke among a policy's containers carries what it owes in its batch,
parent-first under the rotation it rides; a level its rotations strand between
two of its containers is carried unnamed; and each entry cites the heads
earlier entries leave, grants included.
The [inaccessible-intermediate repair model](../../formal/tla/container-keying/InaccessibleIntermediateRepair.md)
covers the rule and the alternatives it rejects.

## Blob Content Keys

Blob targets derive from the union of active signed attachment bindings.

For each active binding:

1. verify the attachment event signature;
2. verify the referenced document manifest;
3. derive the document's linked container KEK targets.

The blob content key is wrapped to the union of those container KEK targets.
A bind submits only its new binding's targets and target hash. The API holds the
blob row lock, checks that exact scope, carries every other stored binding's
envelopes byte for byte (including retained historical epochs), and recomputes
the merged stored hash. Read access to an existing blob never permits replacing
another binding's key material.

For fresh link-set attachment envelopes, the SDK indexes KEKs by the full
container, manifest, epoch identity, and epoch number derived from verified
current paths. Historical keyring keys can authenticate existing content but
cannot serve as fresh destinations chosen by unsigned target rows. Existing
authenticated envelopes for an inaccessible linked container remain reusable.

Document and blob content-key envelopes share one public format check: the
object-kind-specific ML-KEM-1024 suite, a canonical base64 1,568-byte
`kemCipherText`, and a canonical base64 48-byte wrapped 32-byte key plus
authentication tag. The API applies it to newly wrapped material, additionally
requiring the wrapping metadata to carry exactly `suite` and `kemCipherText`,
and rejects a failing submission before persistence. Clients apply the same
check when reading a stored envelope, minus that exact-key requirement, so an
unrecognized metadata key can never make a decryptable envelope unreadable.
Every submitted envelope is held to the strict submission shape, including
retained wraps that link, unlink, bind, [rewrap](../glossary/keys.md#rewrap),
and sync writes resubmit verbatim; there is no retained-envelope exemption.
Stored projection reads remain available for diagnostics, but malformed stored
material cannot be resubmitted unchanged. When a bundle submission is both
malformed and stale, staleness usually wins: the target hash and current-target
checks run first, and only the target-set comparison is ordered after the
envelope shape check. A blob rewrap has no preceding target-hash check — it
recomputes the hash afterward — but its epoch and coverage checks still run
first.

A retired blob target that re-enters a bundle is the one case where what lands
is not what was submitted: the server discards the resubmitted wrap and writes
back the authentic stored one, because active key material cannot be replaced.

There are no legacy-suite or alternate-encoding paths. These checks validate
structure; only a recipient with the KEK can authenticate the ciphertext and
establish the recovered key. An authorized writer can still submit
well-shaped, undecryptable material.

Clients and the API reject blob writes or attachment commits that omit targets
for other active bindings.

Blob encrypted bytes and blob key packages are separate records. The encrypted
blob record carries the encrypted payload and its metadata: blob id, byte
length, content-key epoch, content record id, nonce-domain hash, metadata hash,
IV, suite, and ciphertext. The
[blob content-key bundle](../glossary/keys.md#blob-content-key-bundle) lives in
`blob_content_key_epochs` and `blob_content_key_targets`, and attachment
listing responses return that bundle alongside server-visible binding metadata
(bind responses acknowledge by hash).

Before promotion, the API hashes the [staged](../glossary/content.md#blob-stage)
object stream and validates it with the same binary-envelope parser SDK readers
use: magic, bounded canonical JSON header, exact fields, suite/version, chunk layout,
canonical 12-byte IV, and total encrypted length. The header buffer is bounded
by 64 KiB plus the fixed prefix, and validation shares the existing hashing
pass. The transaction also binds the parsed blob id, content-key epoch, record
id, metadata hash, and nonce domain to the signed write header. Rejection rolls
back promotion and binding. These checks reject malformed framing; an authorized
writer can still submit well-shaped ciphertext that fails authentication or
contains unwanted content.

This separation lets key packages change without restaging immutable blob
bytes. If active bindings grow, the same blob content key can be wrapped to the
expanded target set. If a container KEK rotates for an otherwise unchanged
active binding set, the blob content key can be rewrapped to the new current
container KEK targets. The latest stored bundle remains useful source material
when a retained authorized client can still unwrap one of its targets and
repair stale blob key packages.

Immutable blob bytes should keep one content-key epoch. A same-epoch rewrap is
metadata maintenance; changing the blob content-key epoch requires replacing or
re-encrypting the blob bytes so the encrypted record and write header remain
bound to the key epoch that can decrypt them.

If, after an access shrink, future use should not depend on the old blob key,
replace the blob or re-encrypt its content rather than silently rotating its
content-key epoch.

## Local-First Create Intents

Local-first creation queues local intents, not fake access hashes. The SDK's
durable outbox (`local_intents`) holds container creates, container moves, and
document placements, one intent per lane and subject, [replayed in creation
order](../sync/client-sync-ordering/structural-phase.md#structural-phase). An
intent records its
target, sync status, and, once a create is accepted, the remote container id and
metadata access-state hash.

Replay signs each access event against the latest verified remote manifests.
A child under a local-only parent waits until the parent's create is accepted:

1. submit parent create against the latest verified remote parent manifest;
2. receive authoritative parent manifest and KEK target state;
3. submit child create signed against that authoritative parent result.

Documents created in a pending folder likewise wait for the folder's create.
The API accepts only server manifest hashes as access preconditions.

If the remote parent changed while offline, the client verifies the new parent
manifest and re-signs the pending create against it.
