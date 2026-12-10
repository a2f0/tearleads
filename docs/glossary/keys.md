# Glossary: Keys And Rotation

Part of the [glossary](../glossary.md).

## Blob Content-Key Bundle

The wrapped [blob content key](#content-key) plus the derived
[container KEK](#container-kek) target envelopes for the blob's active
[attachment bindings](./content.md#attachment-binding). The bundle is persisted
in blob content-key epoch and target rows, returned by attachment listing
responses (bind responses acknowledge by hash only), and is not embedded in
committed blob encrypted bytes.

Related docs:

- [keying-design.md](../keying-design/content-keys.md#blob-content-keys)
- [protocol-specification.md](../protocol-specification/blobs.md#blob-read-protocol)

## Container KEK

A container key-encryption key. Container KEKs deliver document and blob
[content keys](#content-key) to [authorized targets](#key-target) without
exposing plaintext content keys to the server. Each container has a current KEK
epoch, and child containers may inherit through parent KEK edges.

Related docs:

- [keying-design.md](../keying-design/container-keks.md#container-kek-hierarchy)
- [container-dek-onboarding.md](../principals/container-dek-onboarding.md)

## Container KEK Keyring

The container's complete predecessor KEK history sealed under the current
epoch's KEK — the snapshot read path for history-inclusive access. One decrypt
yields every retained historical KEK; each entry is verified against its
material-committing epoch id, and the sealed length is an exact function of the
epoch number. Rewritten at every rotation by re-sealing the previous entries
plus the retiring key. Distinct from the [Local Keyring](#local-keyring), which
wraps a device's root key material.

Related docs:

- [keying-design.md](../keying-design/container-keks.md#container-key-epoch-database-row)

## Container KEK Predecessor Bridge

The write-once append-only log entry a rotation stores alongside the
[keyring](#container-kek-keyring): the retiring KEK encrypted under the new KEK,
hash-committed by the signed rotation event. Never rewritten by later rotations,
which makes the bridge log ground truth for rebuilding a damaged keyring via
`GET /containers/:id/kek-log`.

Related docs:

- [keying-design.md](../keying-design/container-keks.md#container-key-epoch-database-row)
- [security-guarantees.md](../security-guarantees/access-and-content.md#content-confidentiality)

## Content Key

The symmetric key used to encrypt a
[document update stream](./content.md#loro-update) or
[blob record](./content.md#blob). It is wrapped to the current
[verified target set](#key-target) rather than stored in plaintext server-side.

Related docs:

- [keying-design.md](../keying-design/content-keys.md#document-content-keys)
- [keying-design.md](../keying-design/content-keys.md#blob-content-keys)

## Content-Key Bundle

The collection of wrapped [content-key material](#content-key) for one document
or blob content key epoch. A bundle must match the [target hash](#target-hash)
derived from verified access state before the API or app accepts it. A document
bundle also declares its epoch's
[content-key commitment](#content-key-commitment), carries a writer-signed
`SignedDocumentContentKeyBundle`, and for rotated epochs (`>= 2`) persists a
[document DEK predecessor bridge](#document-dek-predecessor-bridge) and
[document DEK keyring](#document-dek-keyring).

Related docs:

- [protocol-specification.md](../protocol-specification/container-access.md#document-link-and-sync-protocol)
- [loro-e2ee-sync-protocol.md](../sync/loro-e2ee-sync-protocol/protocol-and-planes.md#protocol-shape)

## Content-Key Commitment

A one-way commitment to a document's [content key](#content-key) for one
[epoch](#epoch), derived by HKDF in its own domain. The API stores it when the
epoch opens and refuses any update or bundle of that epoch that names another.
Every update's signed envelope names it, so a reader holding the committed key
judges each update as its writer's readers do, and a reader holding another key
records no verdict.

Related docs:

- [keying-design.md](../keying-design/content-keys.md#content-key-commitment)
- [advisory-op-spans.md](../sync/advisory-op-spans.md#void-updates)

## DEK

Data-encryption key. In these docs, DEK usually means the plaintext symmetric
[content key](#content-key) for a document epoch or blob record. The server
stores ciphertext and wrapped keys, not plaintext DEKs.

Related docs:

- [document-rekey-and-audit-history.md](../sync/document-rekey-and-audit-history.md)
- [security-guarantees.md](../security-guarantees/overview.md#short-answer)

## Document DEK Keyring

The document's complete predecessor [content-key](#content-key) ([DEK](#dek))
history (`1 .. e - 1`) sealed under an HKDF-SHA-256 key derived from the current
epoch's DEK — the snapshot read path for cold-device replay without rotation
baselines. One decrypt yields every retained historical DEK; each entry is
verified against its epoch's [content-key commitment](#content-key-commitment),
and the sealed length is an exact function of the epoch number. Rewritten at
every rotation by re-sealing the previous entries plus the retiring DEK and
committed by `sealedKeyringHash` in the writer-signed
[content-key bundle](#content-key-bundle). Distinct from the
[Container KEK Keyring](#container-kek-keyring) and
[Local Keyring](#local-keyring).

Related docs:

- [keying-design.md](../keying-design/content-keys.md#document-dek-predecessor-bridge-and-keyring)
- [document-rekey-and-audit-history.md](../sync/document-rekey-and-audit-history.md#rotate-seals-historical-deks-for-later-writes)

## Document DEK Predecessor Bridge

The write-once append-only rotation artifact a document [DEK](#dek) rotation
(`epoch >= 2`) stores alongside the
[document DEK keyring](#document-dek-keyring): the immediately preceding
epoch's DEK (`e - 1`) encrypted under an HKDF-SHA-256 seal key derived from
epoch `e`'s DEK, with both epochs and their
[content-key commitments](#content-key-commitment) bound as AES-GCM additional
data and committed by `predecessorBridgeHash` in the writer-signed
[content-key bundle](#content-key-bundle). Never rewritten by later rotations,
making the bridge log and retained container wraps served by
`GET /documents/:documentId/dek-log` the recovery path for rebuilding a damaged
document DEK keyring.

Related docs:

- [keying-design.md](../keying-design/content-keys.md#document-dek-predecessor-bridge-and-keyring)
- [security-guarantees.md](../security-guarantees/access-and-content.md#content-confidentiality)

## Epoch

A monotonically increasing version for access state or key material. Epochs let
clients distinguish current state from historical state and reject stale,
conflicting, or unsafe key reuse.

Related docs:

- [keying-design.md](../keying-design/verification.md#transparency-and-checkpointing)
- [document-rekey-and-audit-history.md](../sync/document-rekey-and-audit-history.md)

## Key Target

One recipient target for wrapped key material: a user's current encryption key
epoch (from their signed [user device state](../developer/user-device-state.md)),
a [group principal key](./principals.md#managed-principal), or a
[container KEK](#container-kek). The [target hash](#target-hash) commits to the
sorted derived target set.

Related docs:

- [keying-design.md](../keying-design/content-keys.md#document-content-keys)
- [keying-design.md](../keying-design/content-keys.md#blob-content-keys)

## Local Keyring

The SDK helper that wraps one account-root secret with a host-provided wrapping
key keystore, persists a manifest through a host-provided manifest store, and
derives local SQLite, blob-store, identity-persistence, or custom-purpose keys
from that root.

Related docs:

- [developer/client-sdk.md](../developer/client-sdk/local-keyring.md#local-keyring)
- [security-guarantees.md](../security-guarantees/access-and-content.md#local-at-rest-key-wrapping)

## Member Envelope

Encrypted key material that delivers a [managed principal's](./principals.md#managed-principal)
[active key epoch](#epoch) to one direct member. Member envelopes must match the
active direct membership projection and recipient key fingerprints.

Related docs:

- [protocol-specification.md](../protocol-specification/identity-and-policy.md#principal-policy-protocol)
- [security-guarantees.md](../security-guarantees/identity-and-policy.md#member-envelope-binding)

## Rekey

Advancing key material to a [new epoch](#epoch). Container rekeys rotate
[container KEKs](#container-kek); document or blob rekeys advance
[content-key material](#content-key) for later writes.

Related docs:

- [keying-design.md](../keying-design/container-keks.md#additive-versus-subtractive-changes)
- [document-rekey-and-audit-history.md](../sync/document-rekey-and-audit-history.md#content-key-rotation-model)

## Rewrap

An additive-access operation that keeps the same
[plaintext content key](#content-key) but adds or updates wrapped key material
for a [changed target set](#key-target). Rewrap does not by itself require
re-encrypting document content.

Related docs:

- [document-rekey-and-audit-history.md](../sync/document-rekey-and-audit-history.md#rewrap-reuses-the-active-dek)
- [loro-e2ee-sync-protocol.md](../sync/loro-e2ee-sync-protocol/protocol-and-planes.md#protocol-shape)

## Rotate

A subtractive-access operation that stops using prior plaintext key material for
future writes. For documents, rotate advances the content-key epoch to a
[fresh DEK](#dek) and seals prior DEKs in a write-once
[predecessor bridge](#document-dek-predecessor-bridge) and
[sealed keyring](#document-dek-keyring) so authorized readers recover history
in O(1) without a rotation baseline.

Related docs:

- [document-rekey-and-audit-history.md](../sync/document-rekey-and-audit-history.md#rotate-seals-historical-deks-for-later-writes)
- [keying-design.md](../keying-design/container-keks.md#additive-versus-subtractive-changes)

## Target Hash

The digest of the sorted derived [key target set](#key-target) for a document,
blob, or manifest state. A submitted [content-key bundle](#content-key-bundle)
or [write header](./content.md#signed-write-header) must match the expected
target hash before it is accepted.

Related docs:

- [protocol-specification.md](../protocol-specification/container-access.md#document-link-and-sync-protocol)
- [keying-design.md](../keying-design/content-keys.md#document-content-keys)
