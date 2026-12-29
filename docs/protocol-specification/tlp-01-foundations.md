# TLP-01: Foundations, Wire Encoding & Cryptographic Objects

Part of the [protocol specification](../protocol-specification.md)
(`draft-tearleads-protocol-00`).

## Status And Normative Conventions

This document defines the foundational goals, protocol planes, canonical wire
encodings, domain-separated hashing frames, and shared cryptographic objects
referenced by `TLP-02` through `TLP-06`.

The key words "**MUST**", "**MUST NOT**", "**REQUIRED**", "**SHALL**",
"**SHALL NOT**", "**SHOULD**", "**SHOULD NOT**", "**RECOMMENDED**", "**MAY**",
and "**OPTIONAL**" in this specification series are to be interpreted as
described in RFC 2119 and RFC 8174 when, and only when, they appear in all
capitals.

- **`TLP-01-R01` (Fail-closed boundary):** Both the API and client SDK **MUST**
  treat route JSON as untrusted input until shared verifiers produce branded
  verified values. Parsers **MUST NOT** coerce, default, strip, or replace
  signed input. Clients **MUST** verify responses before persisting
  [writer projections](../glossary/sync.md#writer-projection), accepting key
  material, or decrypting content.

## Goals

- Keep document and [blob](../glossary/content.md#blob) plaintext opaque to the
  server.
- Make access and [key-target](../glossary/keys.md#key-target) state
  client-verifiable.
- Bind every encrypted content record to a
  [signed write header](../glossary/content.md#signed-write-header).
- Bind every structural access mutation to a signed
  [access event](../glossary/access.md#access-event) and derived manifest.
- Keep blob attachment state server-indexable without exposing document
  plaintext.
- Let clients [fail closed](../glossary/access.md#fail-closed) when required
  cryptographic policy material is missing, stale, or inconsistent.

## Protocol Planes

The protocol spans three adjacent, coupled planes:

| Plane | Primary Artifacts | Coupling To Adjacent Planes |
| --- | --- | --- |
| [Access plane](../glossary/access.md#access-plane) | Signed [principal policies](../glossary/principals.md#principal-policy-state), [access manifests](../glossary/access.md#access-manifest), [container KEKs](../glossary/keys.md#container-kek), [content-key bundles](../glossary/keys.md#content-key-bundle), and write headers | Authorizes every structural mutation, content write, and key unwrap across the document and attachment planes |
| [Document plane](../glossary/content.md#document-plane) | Encrypted [Loro updates](../glossary/content.md#loro-update) plus server-visible causal metadata (version-vector spans, peer ownership, dependencies) | Writes require verified access proofs, active link-set heads, and exact content-key targets |
| [Attachment plane](../glossary/content.md#attachment-plane) | Multipart [blob staging](../glossary/content.md#blob-stage) plus signed [attachment bind](../glossary/content.md#attachment-binding)/detach metadata and [slots](../glossary/content.md#attachment-slot) | Binds require staged ciphertext, verified document and container access proofs, merged blob KEK targets, a signed blob write header, and a document version precondition |

## Wire Encoding And Canonicalization

All normative serialization and comparison rules are owned by the Rust trust
kernel under
[`packages/core/crates/tearleads-core/src/canonical/`](../../packages/core/crates/tearleads-core/src/canonical/)
and replayed across committed deterministic vectors
([`canonical_json.tsv`](../../packages/core/crates/tearleads-core/src/canonical/vectors/canonical_json.tsv),
[`ordering.tsv`](../../packages/core/crates/tearleads-core/src/canonical/vectors/ordering.tsv),
[`domain_hashes.tsv`](../../packages/core/crates/tearleads-core/src/canonical/vectors/domain_hashes.tsv)).

| Requirement | Rule & Executable Authority |
| --- | --- |
| **`TLP-01-R02` (UTF-16 canonical string ordering)** | Every canonical sort — object keys in canonical JSON and every set covered by a hash or signature — **MUST** order strings by UTF-16 code unit (`compare_canonical_strings` in [`ordering.rs`](../../packages/core/crates/tearleads-core/src/canonical/ordering.rs) and [`canonicalOrdering.ts`](../../packages/crypto/src/primitives/canonicalOrdering.ts)), matching ECMAScript `<`. Implementations **MUST NOT** use UTF-8 byte order (which places supplementary characters above `U+E000..=U+FFFF`) or locale-dependent collation. |
| **`TLP-01-R03` (Canonical JSON)** | Canonical JSON ([`write.rs`](../../packages/core/crates/tearleads-core/src/canonical/write.rs), [`parse.rs`](../../packages/core/crates/tearleads-core/src/canonical/parse.rs)) **MUST** emit no insignificant whitespace, sort object keys in UTF-16 code-unit order, serialize strings using ECMAScript `JSON.stringify` escaping (`"`, `\`, `\b`, `\f`, `\n`, `\r`, `\t`, and `\u00xx` lowercase hex for other controls `< U+0020`; rejecting lone surrogates), and serialize finite IEEE-754 numbers via ECMAScript `Number::toString` (rejecting `-0`, `NaN`, `Infinity`, and `undefined`). Payload nesting depth **MUST NOT** exceed `128` (`MAX_CANONICAL_JSON_DEPTH`; the enclosing domain frame adds one level, so a depth-128 payload still frames). |
| **`TLP-01-R04` (Canonical base64 & hex)** | All binary fields encoded as base64 **MUST** use standard padded canonical base64 whose re-encoding equals the input byte-for-byte ([`canonicalBase64.ts`](../../packages/crypto/src/primitives/canonicalBase64.ts)) and **MUST** decode to the exact fixed byte length required by the primitive (ML-KEM-1024 public key / ciphertext: `1568` B; wrapped ML-KEM-1024 secret key: `3184` B = `3168` B secret + `16` B tag, never sent unencrypted; ML-DSA-87 public key: `2592` B; signature: `4627` B; AES-256-GCM key: `32` B, IV: `12` B, tag: `16` B). All SHA-256 digests and fingerprints **MUST** be 64-character lowercase hexadecimal. |
| **`TLP-01-R05` (Signed timestamps)** | Every signed `signedAt` field **MUST** be canonical UTC ISO-8601 `YYYY-MM-DDTHH:mm:ss.sssZ` (`Date#toISOString()`) with a four-digit year in `1970..=9999` ([`limits.rs`](../../packages/core/crates/tearleads-core/src/keying/limits.rs)). |
| **`TLP-01-R06` (Signed names & signer designators)** | Free-form signed names (such as `signerDeviceId` / `writerDeviceId`) **MUST** be non-empty, at most `128` UTF-16 code units, well-formed Unicode, and free of Unicode control characters (`Cc`, including `U+0000`) ([`signed_name.rs`](../../packages/core/crates/tearleads-core/src/canonical/signed_name.rs)). A device key in the user's device chain **MUST** identify itself as `device:<lowercase-uuid>:<64-hex-stateHash>` ([`artifact_signer.rs`](../../packages/core/crates/tearleads-core/src/canonical/artifact_signer.rs)); any other valid name designates the user's root signing key. |

## Domain-Separated Hashing And Framing

Every cryptographic hash and signature binds an explicit domain tag so bytes
signed or hashed for one purpose **MUST NOT** verify for another. The protocol
uses two distinct JSON framing forms that clean-room implementations **MUST**
distinguish:

### Standard Keying Domain Frame (`TLP-01-R07`)

All 41 `KeyingHashDomain` operations ([`domain.rs`](../../packages/core/crates/tearleads-core/src/canonical/domain.rs))
and auth/HKDF canonical frames serialize as canonical JSON over a two-field
envelope (`"domain"` sorts before `"payload"`):

```json
{"domain":"<domain-string>","payload":<canonical-json-payload>}
```

`keying_domain_hash(domain, payload)` is `SHA-256(UTF-8(frame))` rendered as
64-character lowercase hex. The authoritative `KeyingHashDomain` registry is:

| Scope | Registered `KeyingHashDomain` Strings |
| --- | --- |
| **Access events & manifests** | `tearleads.keying.access-event-body`, `tearleads.keying.access-event-signing`, `tearleads.keying.access-event`, `tearleads.keying.access-manifest`, `tearleads.keying.access-manifest-bundle-citation` |
| **Container access & KEKs** | `tearleads.keying.container-access-direct-grants`, `tearleads.keying.container-access-key-target`, `tearleads.keying.container-access-structural`, `tearleads.keying.container-key-epoch`, `tearleads.keying.container-kek-public-commitment`, `tearleads.keying.container-kek-keyring`, `tearleads.keying.container-kek-level-citation`, `tearleads.keying.container-kek-predecessor-bridge`, `tearleads.keying.container-kek-recipient-targets` |
| **Document link sets & DEKs** | `tearleads.keying.document-link-set-grants`, `tearleads.keying.document-link-set-key-target`, `tearleads.keying.document-link-set-structural`, `tearleads.keying.document-content-key-bundle`, `tearleads.keying.document-content-key-bundle-signing`, `tearleads.keying.document-content-key-keyring`, `tearleads.keying.document-content-key-predecessor-bridge`, `tearleads.keying.document-content-key-targets` |
| **Content records & blobs** | `tearleads.document.content-record-ciphertext`, `tearleads.document.content-record-metadata`, `tearleads.keying.content-record-nonce-domain`, `tearleads.keying.blob-access-manifest`, `tearleads.keying.blob-content-key-targets`, `tearleads.keying.write-header-signing`, `tearleads.keying.write-header` |
| **User device chains** | `tearleads.keying.user-device-state-signing`, `tearleads.keying.user-device-state`, `tearleads.keying.user-key-envelopes`, `tearleads.keying.user-keyring` |
| **Principal history & transparency** | `tearleads.keying.principal-history-leaf`, `tearleads.keying.root-identity-pop`, `tearleads.keying.root-identity-pop-signing`, `tearleads.keying.transparency-attachment-slot`, `tearleads.keying.transparency-checkpoint-signing`, `tearleads.keying.transparency-empty-tree`, `tearleads.keying.transparency-leaf`, `tearleads.keying.transparency-node` |

### Flat Principal-State Frame (`TLP-01-R08`)

Signed principal states (`TLP-02`) do **not** use the nested `payload` wrapper.
[`PrincipalState::frame`](../../packages/core/crates/tearleads-core/src/keying/principal/state.rs)
serializes its fields in **fixed declaration order** starting with
`"domain":"tearleads.principal-state"`: `domain`, `principalType`,
`principalId`, `version`, optional `prevStateHash` (omitted if absent, `null`
at genesis, string otherwise), `keyEpoch`, `encapsulationPublicKey`,
`keyFingerprint`, `membershipMode` (`"projection"`), `membershipRoot`,
`memberEnvelopesRoot`, `projectionRoot`, `grantRoot`, `payloadCiphertextHash`,
`memberCount`, `grantCount`, `externalAuthority`, `signedAt`, `signerDeviceId`,
`signerUserId`, `signerUserKeyFingerprint`.

Principal collection roots (`membershipRoot`, `memberEnvelopesRoot`,
`projectionRoot`, `grantRoot`) hash the UTF-8 JSON array of canonically ordered
items ([`items.rs`](../../packages/core/crates/tearleads-core/src/keying/principal/items.rs),
[`envelope.rs`](../../packages/core/crates/tearleads-core/src/keying/principal/envelope.rs)).

### Cryptographic Envelope Separation (`TLP-01-R09`)

All application public-key primitives are post-quantum only (FIPS 203
ML-KEM-1024 and FIPS 204 ML-DSA-87; see [cipher-suites.md](../cipher-suites.md)).
Where one container ML-KEM-1024 key pair receives both parent-KEK wraps and
document/blob content-key wraps, implementations **MUST** preserve their key
derivation separation ([`dek.rs`](../../packages/core/crates/tearleads-core/src/envelope/dek.rs),
[`content_key.rs`](../../packages/core/crates/tearleads-core/src/envelope/content_key.rs)):

- **Recipient / parent-KEK wraps (`wrap_dek`):** AES-256-GCM directly under the
  32-byte ML-KEM-1024 shared secret, IV = leading 12 bytes of `kemCipherText`,
  empty AAD.
- **Document & blob content-key wraps (`wrap_content_key`):** AES-256-GCM under
  HKDF-SHA-256 (`ikm = sharedSecret`,
  `salt = "tearleads.content-key-kem-wrap.hkdf-salt.v1"`,
  `info = canonicalAAD`), IV = leading 12 bytes of `kemCipherText`, with the
  same canonical AAD passed to AES-256-GCM.

## Common Cryptographic Objects

### Access Event (`AccessEvent`)

Signed access events have this logical shape (hashed/signed under
`tearleads.keying.access-event-signing` / `tearleads.keying.access-event`):

```ts
type AccessEvent = {
  version: 1;
  eventId: string;
  eventType:
    | "attachment.bind"
    | "attachment.detach"
    | "container.create"
    | "container.delete"
    | "container.grant"
    | "container.move"
    | "container.recite"
    | "container.rekey"
    | "container.revoke"
    | "document.link"
    | "document.purge"
    | "document.unlink";
  objectKind: "blob" | "container" | "document";
  objectId: string;
  organizationId: string;
  previousManifestHash: string | null;
  dependencyManifestHashes: string[];
  bodyHash: string;
  signerUserId: string;
  signerDeviceId: string;
  signerKeyFingerprint: string;
  signedAt: string;
  signature: string;
};
```

### Access Manifest (`AccessManifest`)

Access manifests commit deterministically to derived state for a container,
document link set, or blob target set:

```ts
type ReferencedPrincipalHead = {
  principalType: "group" | "organization";
  principalId: string;
  version: number;
  keyEpoch: number;
  stateHash: string;
  keyFingerprint: string;
};

type ReferencedUserDeviceHead = {
  userId: string;
  userDeviceStateHash: string;
  userKeyEpoch: number;
  keyFingerprint: string;
};

type AccessManifest = {
  version: 1;
  objectKind: "blob" | "container" | "document";
  objectId: string;
  organizationId: string;
  epoch: number;
  previousManifestHash: string | null;
  eventHash: string;
  structuralHash: string;
  grantRoot: string;
  referencedPrincipalHeads: ReferencedPrincipalHead[];
  referencedUserDeviceHeads: ReferencedUserDeviceHead[];
  keyTargetHash: string;
};
```

### Signed Write Header (`WriteHeader`)

Write headers commit encrypted content records to the object, access
[head](../glossary/sync.md#head), [key epoch](../glossary/keys.md#epoch),
target set, ciphertext hash, metadata hash, nonce domain, and writer identity:

```ts
type WriteHeader = {
  version: 1;
  organizationId: string;
  objectKind: "blob" | "document";
  objectId: string;
  accessManifestHash: string;
  dependencyManifestHashes: string[];
  contentKeyEpoch: number;
  targetHash: string;
  encryptionSuite: "aes-256-gcm-hkdf-sha256-record-key";
  contentRecordId: string;
  nonceDomainHash: string;
  metadataHash: string;
  ciphertextHash: string;
  writerUserId: string;
  writerDeviceId: string;
  writerKeyFingerprint: string;
  signedAt: string;
  signature: string;
};
```

- **`TLP-01-R10` (Header dependency paths):** `dependencyManifestHashes`
  **MUST** be the sorted (UTF-16 code-unit order), unique union of all manifest
  hashes in the complete
  [authorizing container paths](../glossary/access.md#authorizing-container-path).
  Submissions **MUST** cite verified current paths; historical reads **MUST**
  rebuild those exact signed paths using referenced group membership. The API
  **MUST** retain the dependencies of retained document and blob headers for
  fresh-device verification.

### Encrypted Document Update (`DocumentEncryptedUpdate`)

A document update's `encryptedData` is a JSON envelope whose bytes the header's
`ciphertextHash` covers:

```ts
type DocumentEncryptedUpdate = {
  format: "tearleads.document.loro-update";
  version: 1;
  encryptionSuite: "aes-256-gcm-hkdf-sha256-record-key";
  contentKeyEpoch: number;
  contentRecordId: string;
  nonceDomainHash: string;
  metadataHash: string;
  contentKeyCommitment: string;
  iv: string;
  ciphertext: string;
};
```

- **`TLP-01-R11` (Envelope-header agreement):** `contentKeyEpoch`,
  `contentRecordId`, `nonceDomainHash`, and `metadataHash` **MUST** equal the
  enclosing `WriteHeader`'s fields. `contentKeyCommitment` **MUST** equal the
  [content-key commitment](../glossary/keys.md#content-key-commitment) stored
  for `contentKeyEpoch`.

## Security Considerations

- **Cross-protocol signature replay:** Distinct `KeyingHashDomain` strings and
  the flat `tearleads.principal-state` frame ensure no signed object from one
  protocol plane can verify as another.
- **Canonicalization malleability:** Rejecting non-canonical base64, non-UTC or
  out-of-range timestamps, lone surrogates, `-0`, duplicate keys, and control
  characters prevents storage-layer re-serialization from diverging from signed
  bytes.
- **Key zeroization:** Wrapping and decapsulation shared secrets and derived
  wrapping keys **SHOULD** remain in zeroized native/WASM core memory
  ([`EnvelopeService`](../../packages/core/proto/tearleads/core/v1/envelope.proto))
  without crossing into unmanaged JavaScript heap buffers.
