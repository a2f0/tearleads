# Cipher Suites

This reference maps Tearleads' cryptographic primitives to where they are
used. For how they fit together see [keying-design.md](./keying-design.md) and
[security-guarantees.md](./security-guarantees.md); for terms see
[glossary.md](./glossary.md).

Public-key operations in the application E2EE / keying protocol are post-quantum
only (NIST FIPS 203 / 204): no X25519, Ed25519, RSA, ECDH, or NaCl. This covers
the client and API keying path, not deployment tooling, which uses conventional
SSH host keys (Ed25519, and RSA/ECDSA in the Terraform stacks). One narrowly
scoped protocol-boundary exception from the
[transparency architecture ADR](./keying-design/transparency-adr.md) is
implemented across `tearleads-core` (`ed25519-dalek`), API log publication and
witnessing, Rust client enforcement, and app/SDK/desktop/mobile host manifest
wiring (staging/production manifest and external witness rollout remain
pending): Option A uses auxiliary Ed25519 C2SP `signed-note`
and `cosignature/v1` signatures strictly to interoperate with stock external
hash-only C2SP witnesses, while authoritative log checkpoints, E2EE
confidentiality, and all keying/manifest signatures remain ML-KEM-1024 /
ML-DSA-87 (and Option B organization-operated witnesses use ML-DSA-87).

## Primitives

| Primitive | Standard / level | Role |
| --- | --- | --- |
| ML-KEM-1024 (Kyber) | FIPS 203, NIST L5 | Key encapsulation (wrap keys to recipients) |
| ML-DSA-87 (Dilithium) | FIPS 204, NIST L5 | Signatures |
| Ed25519 | RFC 8032 (`ed25519-dalek` strict) | Scoped C2SP external transparency witness interop only (`0x01` auxiliary note signature, `0x04` witness `cosignature/v1`; never replaces ML-DSA-87) |
| AES-256-GCM | NIST SP 800-38D AEAD | Application payload encryption and key wrapping |
| HKDF-SHA-256 | RFC 5869 | Per-record and per-purpose key derivation |
| PBKDF2-SHA-256 | Password KDF | PIN, passphrase, and backup key derivation |
| SHA-256 | Hash | Fingerprints, canonical hashes, integrity |
| SHA-1 | Legacy hash | Bare SHA-1 for deterministic v5-style ids only (non-security) |
| MD5 | Legacy hash (RFC 1321) | In-repo non-security hash for S3/R2 multipart `Content-MD5` headers on already-encrypted parts |
| HMAC-SHA-1 | MAC | RFC 6238 TOTP codes for two-factor authentication |
| HMAC-SHA-256 | MAC | Deterministic slot ids, opaque CLI blob filenames, cursors, verification markers, 2FA recovery codes, and Stripe webhook verification |
| BIP39 (24-word) | 256-bit mnemonic | Identity seed phrase |
| ChaCha20 | SQLite3MultipleCiphers | At-rest database file encryption (active codec) |

## Where each is used

### ML-KEM-1024 (key encapsulation)

| Use | Location |
| --- | --- |
| KEM envelope primitive: encapsulate, then AES-GCM-wrap a DEK to a recipient key | [`packages/crypto/src/encapsulation/wrapDek.ts`](../packages/crypto/src/encapsulation/wrapDek.ts), [`packages/crypto/src/encapsulation/unwrapDek.ts`](../packages/crypto/src/encapsulation/unwrapDek.ts), [`packages/crypto/src/encapsulation/decryptAsRecipient.ts`](../packages/crypto/src/encapsulation/decryptAsRecipient.ts) |
| Wrap container KEK to a parent derived public key | `tearleads.container-kek-wrap.ml-kem-1024-aes-256-gcm-parent-kek` — [`packages/crypto/src/keying/containerKek/containerKekWrapping.ts`](../packages/crypto/src/keying/containerKek/containerKekWrapping.ts), [`packages/core/crates/tearleads-engine/src/sync/mutations/wraps.rs`](../packages/core/crates/tearleads-engine/src/sync/mutations/wraps.rs) |
| Wrap document/blob content key to a container derived public key | `tearleads.{document,blob}.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek` — [`packages/crypto/src/envelopes/mlKemContentKeyEnvelope.ts`](../packages/crypto/src/envelopes/mlKemContentKeyEnvelope.ts) (HKDF-SHA-256 over the KEM shared secret with canonical AAD binding suite, object id, content-key epoch, container id, container key epoch id, and container public key fingerprint) |
| Wrap container KEK to a user or managed principal | [`packages/core/crates/tearleads-engine/src/sync/mutations/wraps.rs`](../packages/core/crates/tearleads-engine/src/sync/mutations/wraps.rs), [`packages/core/crates/tearleads-engine/src/sync/keys/crypto_kek_wrap.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_kek_wrap.rs) |
| Wrap principal (group/org) secret keys to members | [`packages/core/crates/tearleads-engine/src/admin/policy_member_keys.rs`](../packages/core/crates/tearleads-engine/src/admin/policy_member_keys.rs) |
| Wrap a user key epoch secret to each device and the recovery key | [`packages/crypto/src/keying/userDeviceState/userKeyEnvelopes.ts`](../packages/crypto/src/keying/userDeviceState/userKeyEnvelopes.ts) |
| Identity key-package probe envelope | [`packages/client-sdk/src/client/identity/keyPackage.ts`](../packages/client-sdk/src/client/identity/keyPackage.ts) |
| Identity keypair generation | [`packages/crypto/src/encapsulation/generateKeyPair.ts`](../packages/crypto/src/encapsulation/generateKeyPair.ts) |

Each wrap and unwrap is one call into the Rust core's
[`EnvelopeService`](../packages/core/proto/tearleads/core/v1/envelope.proto):
ML-KEM-1024 encapsulation or decapsulation, the SHA-256 public-key fingerprint,
and AES-256-GCM over the key (after HKDF-SHA-256 for a content-key wrap). The
shared secret and the derived wrapping key stay in zeroized core memory and
never reach JavaScript. The host supplies the encapsulation seed from its
CSPRNG, and the AES-GCM IV is the first 12 bytes of the KEM ciphertext.

Container-KEK-to-principal wrap suite: `tearleads.container-kek-wrap.ml-kem-1024-aes-256-gcm`.
Document and blob [content keys](./glossary/keys.md#content-key) are never
ML-KEM-wrapped directly to users: they ML-KEM-wrap to each linked container's
derived ML-KEM-1024 public key (`containerKeyPublicKey`), while container KEKs
are ML-KEM-wrapped to users, [principals](./glossary/principals.md#principal),
and parent containers. Container wrapping key pairs derive from their KEKs via
a domain-separated HKDF-SHA-256 seed; signed container events and
[manifests](./glossary/access.md#access-manifest) commit their public keys.

### ML-DSA-87 (signatures)

| Use | Location |
| --- | --- |
| Sign principal (group/org) policy state | [`packages/crypto/src/principalState/principalState.ts`](../packages/crypto/src/principalState/principalState.ts) |
| Sign document/blob write headers | [`packages/crypto/src/keying/writeHeader/writeHeader.ts`](../packages/crypto/src/keying/writeHeader/writeHeader.ts) |
| Sign document content-key bundles | [`packages/crypto/src/keying/documentContentKey/documentContentKeyBundle.ts`](../packages/crypto/src/keying/documentContentKey/documentContentKeyBundle.ts) |
| Sign access events (grant, revoke, link, bind, ...) | [`packages/crypto/src/keying/access/accessEvent.ts`](../packages/crypto/src/keying/access/accessEvent.ts) |
| Sign [user device states](./developer/user-device-state.md) | [`packages/crypto/src/keying/userDeviceState/userDeviceState.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceState.ts) |
| Sign root identity proof of possession | [`packages/core/crates/tearleads-core/src/transparency/root_identity_pop.rs`](../packages/core/crates/tearleads-core/src/transparency/root_identity_pop.rs) |
| Sign auth challenges | [`packages/crypto/src/identity/challenge.ts`](../packages/crypto/src/identity/challenge.ts) |
| Sign / verify primitives | [`packages/crypto/src/signing/sign.ts`](../packages/crypto/src/signing/sign.ts), [`packages/crypto/src/signing/verify.ts`](../packages/crypto/src/signing/verify.ts) |

### AES-256-GCM (symmetric)

| Use | Suite / location |
| --- | --- |
| Document & blob content records (per-record HKDF key) | `aes-256-gcm-hkdf-sha256-record-key` — [`packages/core/crates/tearleads-engine/src/sync/keys/crypto_records.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_records.rs), [`packages/core/crates/tearleads-engine/src/sync/attachments/envelope.rs`](../packages/core/crates/tearleads-engine/src/sync/attachments/envelope.rs) |
| Wrap predecessor container KEK to successor KEK | `tearleads.container-kek-wrap.aes-256-gcm-predecessor-kek` — [`packages/crypto/src/keying/containerKek/containerKekPredecessor.ts`](../packages/crypto/src/keying/containerKek/containerKekPredecessor.ts); suite and version are persisted per bridge row |
| Seal container KEK history keyring under current KEK | `tearleads.container-kek-keyring.aes-256-gcm-current-kek` — [`packages/crypto/src/keying/containerKek/containerKekKeyring.ts`](../packages/crypto/src/keying/containerKek/containerKekKeyring.ts); fixed-width plaintext (8-byte header + 64 bytes per predecessor epoch) makes the sealed length an equality in the epoch number |
| Wrap predecessor document DEK to successor DEK | `tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek` — [`packages/crypto/src/keying/documentContentKey/documentContentKeyPredecessor.ts`](../packages/crypto/src/keying/documentContentKey/documentContentKeyPredecessor.ts); uses a domain-separated HKDF-SHA-256 seal key derived from the successor DEK |
| Seal document DEK history keyring under current DEK | `tearleads.document.content-key-keyring.aes-256-gcm-current-dek` — [`packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts`](../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts); fixed-width plaintext (8-byte header + 64 bytes per predecessor epoch) sealed under a domain-separated HKDF-SHA-256 seal key derived from the current DEK |
| Seal a user's earlier key epoch secrets, and device labels and descriptors, under the current key epoch | `tearleads.user-keyring.aes-256-gcm.v1` — [`packages/crypto/src/keying/userDeviceState/userKeyring.ts`](../packages/crypto/src/keying/userDeviceState/userKeyring.ts), [`userDeviceLabel.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceLabel.ts), [`userDeviceDescriptor.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceDescriptor.ts); the keyring's AAD binds the user, key epoch and user encryption key, a label's or descriptor's the user and device |
| Seal a new device's descriptor into the pairing rendezvous | AES-256-GCM under an HKDF-SHA-256 key from the out-of-band pairing nonce (`tearleads.device-pairing.descriptor.aes-256-gcm.v1`) — [`devicePairingDescriptor.ts`](../packages/crypto/src/keying/userDeviceState/devicePairingDescriptor.ts); AAD binds the device |
| DEK wrapping under a KEM shared secret (in the Rust core) | [`packages/crypto/src/encapsulation/wrapDek.ts`](../packages/crypto/src/encapsulation/wrapDek.ts), [`packages/core/crates/tearleads-core/src/envelope/dek.rs`](../packages/core/crates/tearleads-core/src/envelope/dek.rs) |
| Local keyring root-key wrapping (`account-root` envelope) | [`packages/client-sdk/src/client/localKeyring/aesGcmWrapping.ts`](../packages/client-sdk/src/client/localKeyring/aesGcmWrapping.ts) |
| Local identity package at rest | [`packages/app/src/providers/identity/localIdentityPackageCrypto.ts`](../packages/app/src/providers/identity/localIdentityPackageCrypto.ts) |
| Local encrypted blob store at rest (authenticated 5 MiB chunks) | WebCrypto ([`packages/client-sdk/src/data/blobs/encryptedBlobStore.ts`](../packages/client-sdk/src/data/blobs/encryptedBlobStore.ts), [`encryptedBlobByteSource.ts`](../packages/client-sdk/src/data/blobs/encryptedBlobByteSource.ts)) and `tearleads-engine` (`PureRustBulkCrypto` in [`blobs/mod.rs`](../packages/core/crates/tearleads-engine/src/blobs/mod.rs)) |
| Password-protected local `.tbu` backup (authenticated chunks; header + chunk header AAD) | [`packages/client-sdk/src/data/backup/backupCrypto.ts`](../packages/client-sdk/src/data/backup/backupCrypto.ts) and `tearleads-engine` ([`backup/codec.rs`](../packages/core/crates/tearleads-engine/src/backup/codec.rs)) |
| The API server's verified principal-policy history progress (`v3.<iv>.<ciphertext>`) | [`packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryProgressProtection.ts`](../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryProgressProtection.ts) |
| Server-stored TOTP secret sealing (`userId` AAD) | [`packages/api/src/workflows/auth/twoFactor/secretSeal.ts`](../packages/api/src/workflows/auth/twoFactor/secretSeal.ts) |

Core helpers:
[`packages/crypto/src/primitives/symmetric.ts`](../packages/crypto/src/primitives/symmetric.ts)
(32-byte key, 12-byte IV, 16-byte tag).

#### Where AES-256-GCM runs

Three implementations produce the same bytes:

1. **WebCrypto (`crypto.subtle`)** handles browser, WebView, and API JavaScript
   payload encryption at every size (document updates, R2 blob chunks, keyring
   and predecessor-key seals, standalone SDK per-key OPFS blobs, and JS
   `.tbu` backup helpers).
2. **Native Rust hardware-accelerated `aes-gcm`** (`libtearleads_native` /
   `NativeBulkCrypto` built with `release-native` at `opt-level = 3`, using
   AES-NI / ARMv8 Crypto;
   [`native_crypto.rs`](../packages/core/crates/tearleads-ffi/src/native_crypto.rs),
   [`core_abi.rs`](../packages/core/crates/tearleads-native/src/core_abi.rs))
   handles Electrobun OS-keychain wrapping AEAD (`nativeAes256GcmSeal` /
   `nativeAes256GcmOpen`).
3. **Pure-Rust `tearleads-engine` (`PureRustBulkCrypto`)** runs `aes-gcm` for
   local encrypted v2 blobs, `.tbu` v19 backup/restore, and Rust sync document
   and blob records
   ([`blobs/mod.rs`](../packages/core/crates/tearleads-engine/src/blobs/mod.rs),
   [`backup/codec.rs`](../packages/core/crates/tearleads-engine/src/backup/codec.rs),
   [`crypto_records.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_records.rs))
   — natively in Electrobun desktop, Capacitor iOS and Android, and standalone
   Rust `tearleads-cli`, and compiled to WebAssembly in the co-located browser
   engine worker
   ([`tearleads-engine-wasm`](../packages/core/crates/tearleads-runtime/src/session_state.rs)).
   Inside the smaller `tearleads-wasm` core, portable WASM `aes-gcm` runs only
   inside [ML-KEM key wraps](#ml-kem-1024-key-encapsulation), where the 32-byte
   key is already inside the core for the same call.

In any `wasm32` build (`tearleads-wasm` and `tearleads-engine-wasm` alike),
Rust `aes-gcm` runs portable code without hardware AES or carry-less multiply,
topping out near 36 MiB/s. The table gives the median microseconds to seal one
payload on WebCrypto versus calling across the JS boundary into `tearleads-wasm`
(Apple M2 Pro):

| Payload | Bun 1.4 | Chromium 156 | WebKit 27.2 |
| --- | ---: | ---: | ---: |
| 32 B | 18.7 / 6.9 | 4.3 / 9.4 | 33.3 / 7.3 |
| 256 B | 17.6 / 13.2 | 4.1 / 14.9 | 34.0 / 13.3 |
| 1 KiB | 15.1 / 35.6 | 4.7 / 37.1 | 33.3 / 36.0 |
| 4 KiB | 17.7 / 122 | 6.6 / 126 | 40.0 / 121 |
| 64 KiB | 43.9 / 1,809 | 30.0 / 1,862 | 83.3 / 1,850 |
| 1 MiB | 350 / 29,140 | 550 / 29,417 | 667 / 28,833 |
| 5 MiB (one blob chunk) | 1,325 / 152,460 | 2,667 / 147,483 | 2,500 / 141,833 |

At a blob chunk, calling into `tearleads-wasm` is 55 to 115 times slower to seal
and up to 121 times slower to open, so TypeScript browser/API paths keep
document, blob, keyring, and predecessor-key seals on WebCrypto.

Blob and document envelope framing likewise stays in TypeScript for the JS SDK
and API paths (where crossing into WASM costs 3.3 µs vs 2.3 µs to encode a blob
header and 16 µs vs 5 µs to parse a 4 KiB document update), while
`tearleads-engine` maintains a byte-identical Rust implementation for its own
blobs and sync records
([`blobs/envelope.rs`](../packages/core/crates/tearleads-engine/src/blobs/envelope.rs),
[`crypto_blobs.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_blobs.rs),
[`crypto_records.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_records.rs)).
By contrast, `.tbu` v19 56-byte file header encoding/parsing and chunk IV/AAD
derivation are shared directly from Rust
([`backup/header.rs`](../packages/core/crates/tearleads-client/src/backup/header.rs)),
called by the TS SDK through
[`backupFileHeader.ts`](../packages/client-sdk/src/data/backup/backupFileHeader.ts)
and [`backupCrypto.ts`](../packages/client-sdk/src/data/backup/backupCrypto.ts).

The [principal policy](./glossary/principals.md#principal-policy-state) payload
is only its ciphertext, with no suite label, and the payload itself is base64
JSON the server can read. The
[organization](./glossary/principals.md#organization) authority descriptor and
the built-in `Admins`/`Members` role markers are plaintext; only a custom
group's name is AES-256-GCM-encrypted inside it, under an HKDF-SHA-256 key
derived from the organization metadata container KEK
([`packages/crypto/src/organization/groupMetadata.ts`](../packages/crypto/src/organization/groupMetadata.ts)).

### Key derivation

| KDF | Use | Location |
| --- | --- | --- |
| HKDF-SHA-256 | Identity signing/KEM seeds from BIP39 entropy | [`packages/core/crates/tearleads-core/src/identity.rs`](../packages/core/crates/tearleads-core/src/identity.rs), called through [`packages/crypto/src/identity/identitySeedPhrase.ts`](../packages/crypto/src/identity/identitySeedPhrase.ts) |
| HKDF-SHA-256 | User encryption key seed, keyring seal key, device-label key, and device-descriptor key from a user key epoch secret; the pairing descriptor key from a pairing nonce | [`packages/crypto/src/keying/userDeviceState/userKeyEpoch.ts`](../packages/crypto/src/keying/userDeviceState/userKeyEpoch.ts), [`devicePairingDescriptor.ts`](../packages/crypto/src/keying/userDeviceState/devicePairingDescriptor.ts) |
| HKDF-SHA-256 | Per-purpose local keys (sqlite, blob-store, identity-persistence) from the random root | [`packages/client-sdk/src/client/localKeyring/rootKey.ts`](../packages/client-sdk/src/client/localKeyring/rootKey.ts) |
| HKDF-SHA-256 | CLI local storage keys (`sqlite`, `blobs`, `blob-names`) from the identity signing private key | [`packages/core/crates/tearleads-host/src/identity_index.rs`](../packages/core/crates/tearleads-host/src/identity_index.rs) |
| HKDF-SHA-256 | Co-located browser Rust engine worker per-scope blob key (`tearleads.engine-worker.local-blob-key.v1:<scopeKey>`) | [`packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineDispatch.ts`](../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineDispatch.ts) |
| HKDF-SHA-256 | Per-context seal key of the API server's verified principal-policy history progress | [`packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryProgressProtection.ts`](../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryProgressProtection.ts) |
| HKDF-SHA-256 | Per-content-record AES-GCM keys | [`packages/core/crates/tearleads-engine/src/sync/keys/crypto_records.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_records.rs), [`packages/core/crates/tearleads-engine/src/sync/keys/crypto_blobs.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_blobs.rs) |
| HKDF-SHA-256 | Document [content-key commitments](./glossary/keys.md#content-key-commitment) | [`packages/crypto/src/keying/documentContentKey/documentContentKeyCommitment.ts`](../packages/crypto/src/keying/documentContentKey/documentContentKeyCommitment.ts), [`packages/core/crates/tearleads-engine/src/sync/keys/crypto_dek.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_dek.rs) |
| HKDF-SHA-256 | Document DEK [predecessor-bridge](./glossary/keys.md#document-dek-predecessor-bridge) and [sealed-keyring](./glossary/keys.md#document-dek-keyring) AES-256-GCM seal keys from a document DEK | [`deriveDocumentContentKeyArtifactSealKey`](../packages/crypto/src/keying/documentContentKey/documentContentKeyCommitment.ts) |
| HKDF-SHA-256 | Server-secret domain keys (TOTP secret sealing, 2FA recovery-code hashing, stored principal history protection) | [`packages/api/src/workflows/auth/twoFactor/secretSeal.ts`](../packages/api/src/workflows/auth/twoFactor/secretSeal.ts), [`recoveryCodes.ts`](../packages/api/src/workflows/auth/twoFactor/recoveryCodes.ts), [`principalHistoryProtection.ts`](../packages/api/src/workflows/principals/history/principalHistoryProtection.ts) |
| PBKDF2-SHA-256 | PIN-code wrapping key (310k iters) | [`packages/client-sdk/src/client/localKeyring/localKeyringPinCodeSupport.ts`](../packages/client-sdk/src/client/localKeyring/localKeyringPinCodeSupport.ts) |
| PBKDF2-SHA-256 | Local blob-store key from passphrase (310k iters) | [`packages/client-sdk/src/data/blobs/encryptedBlobStore.ts`](../packages/client-sdk/src/data/blobs/encryptedBlobStore.ts), pure-Rust [`packages/core/crates/tearleads-engine/src/blobs/mod.rs`](../packages/core/crates/tearleads-engine/src/blobs/mod.rs) |
| PBKDF2-SHA-256 | Password-protected local `.tbu` backup key (600k iters) | [`packages/client-sdk/src/data/backup/backupCrypto.ts`](../packages/client-sdk/src/data/backup/backupCrypto.ts), pure-Rust [`packages/core/crates/tearleads-engine/src/backup/codec.rs`](../packages/core/crates/tearleads-engine/src/backup/codec.rs) |

PIN-code wrap suite: `pin-code-pbkdf2-sha256-aes-256-gcm`.

### Hashing / MAC

| Primitive | Use | Location |
| --- | --- | --- |
| SHA-256 | Public-key fingerprints, canonical keying hashes | [`packages/crypto/src/primitives/fingerprint.ts`](../packages/crypto/src/primitives/fingerprint.ts), [`packages/crypto/src/keying/core/canonical.ts`](../packages/crypto/src/keying/core/canonical.ts) over the Rust core's [`canonical/domain.rs`](../packages/core/crates/tearleads-core/src/canonical/domain.rs) |
| SHA-256 | Streamed blob ciphertext integrity | [`packages/crypto/src/primitives/incrementalSha256.ts`](../packages/crypto/src/primitives/incrementalSha256.ts), [`packages/api/src/utils/sha256.ts`](../packages/api/src/utils/sha256.ts) |
| SHA-256 | Native engine vault path hashing and OPFS SAHPool blob scope directory naming | [`nativeEngineManager.ts`](../packages/app-electrobun/src/nativeEngineManager.ts), [`TearleadsNativeEngineBackend.swift`](../packages/app-capacitor/ios/App/TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeEngineBackend.swift), [`TearleadsNativeStorageSupport.kt`](../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsNativeStorageSupport.kt), [`opfsSahPoolBlobStore.ts`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts) |
| SHA-256 + `timingSafeEqual` | RevenueCat webhook shared-secret compare (constant-time, not HMAC) | [`packages/api/src/routes/billing/revenuecatWebhook.ts`](../packages/api/src/routes/billing/revenuecatWebhook.ts) |
| SHA-1 | Bare SHA-1 for deterministic v5-style document / child-container ids (non-security) | [`packages/client-sdk/src/data/keying/stableUuid.ts`](../packages/client-sdk/src/data/keying/stableUuid.ts) |
| MD5 (RFC 1321) | S3/R2 multipart `Content-MD5` headers on already-encrypted upload parts (non-security, in-repo) | [`packages/api-client/src/routes/blobs/contentMd5.ts`](../packages/api-client/src/routes/blobs/contentMd5.ts), [`packages/core/crates/tearleads-engine/src/sync/keys/crypto_blobs.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_blobs.rs) |
| HMAC-SHA-1 | RFC 6238 6-digit TOTP codes for two-factor authentication | [`packages/api/src/workflows/auth/twoFactor/totp.ts`](../packages/api/src/workflows/auth/twoFactor/totp.ts) |
| HMAC-SHA-256 | Deterministic container system-slot ids, document plaintext HMAC, container KEK cache tokens, and opaque native engine and CLI local blob filenames | [`packages/client-sdk/src/workflows/container-contents/systemSlot.ts`](../packages/client-sdk/src/workflows/container-contents/systemSlot.ts), [`packages/crypto/src/keying/core/canonical.ts`](../packages/crypto/src/keying/core/canonical.ts), [`containerKekCacheToken.ts`](../packages/crypto/src/keying/containerKek/containerKekCacheToken.ts), [`engine_blobs.rs`](../packages/core/crates/tearleads-native/src/engine_blobs.rs), [`packages/core/crates/tearleads-host/src/disk_blobs.rs`](../packages/core/crates/tearleads-host/src/disk_blobs.rs) |
| HMAC-SHA-256 | Signed server pagination cursors, stored manifest verification markers, projection policy history grants, 2FA recovery-code hashes, and Stripe webhook verification | [`packages/api/src/workflows/documents/mutations/syncPullPagination.ts`](../packages/api/src/workflows/documents/mutations/syncPullPagination.ts), [`discoveryCursor.ts`](../packages/api/src/services/containers/discoveryCursor.ts), [`verificationMarkers.ts`](../packages/api/src/workflows/containers/writerProjection/verificationMarkers.ts), [`projectionPolicyHistoryGrant.ts`](../packages/api/src/workflows/principals/projection/projectionPolicyHistoryGrant.ts), [`recoveryCodes.ts`](../packages/api/src/workflows/auth/twoFactor/recoveryCodes.ts), [`stripeWebhook.ts`](../packages/api/src/billing/stripeWebhook.ts) |

### At-rest database

| Primitive | Use | Location |
| --- | --- | --- |
| ChaCha20 (active — browser WASM) | Browser SQLite3MultipleCiphers file encryption; the co-located browser engine worker always boots with `cipher: "chacha20"` | [`packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts`](../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts) |
| ChaCha20 (active — native Rust) | Native `SQLite3MultipleCiphers` (`sqlite3mc-src` 208.0, hardcoded `PRAGMA cipher='chacha20'` + `sqlite3_key_v2`) used by Electrobun, Capacitor iOS/Android, and standalone Rust `tearleads-cli` | [`packages/core/crates/tearleads-sqlite/src/lib.rs`](../packages/core/crates/tearleads-sqlite/src/lib.rs), [`packages/core/crates/tearleads-host/src/account_store.rs`](../packages/core/crates/tearleads-host/src/account_store.rs) |
| SQLCipher / AES-CBC / Ascon-128 (supported, unused) | Alternate codecs the lower-level browser worker API accepts but the app does not select | [`packages/sqlite-worker/src/types.ts`](../packages/sqlite-worker/src/types.ts), [`packages/sqlite-worker/src/loadSqlite3.ts`](../packages/sqlite-worker/src/loadSqlite3.ts) |

In browser, desktop, and mobile app shells the SQLite cipher key is HKDF-derived
from the [local keyring](./glossary/keys.md#local-keyring) (`sqliteKey`); in the
CLI it is HKDF-derived from the identity's signing private key
([`identity_index.rs`](../packages/core/crates/tearleads-host/src/identity_index.rs)).

### OPFS local storage

OPFS (the Origin Private File System) is a browser storage backend, not a
cipher suite. Tearleads encrypts what it writes there; OPFS adds no
application-managed encryption layer. Native desktop (Electrobun), mobile
(Capacitor), and CLI hosts write the same ChaCha20 SQLite and encrypted blob v2
formats onto native OS disk directories instead of OPFS
([storage layout](./storage-layout.md#on-the-device)).

| Local data | Protection | Location |
| --- | --- | --- |
| SQLite database | SQLite3MultipleCiphers with the active ChaCha20 codec; key is the HKDF-derived `sqlite` local-keyring key (or CLI identity HKDF key) | [`packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts`](../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts), [`packages/app/src/providers/engine/runtime/appRuntimeEngineKeys.ts`](../packages/app/src/providers/engine/runtime/appRuntimeEngineKeys.ts), [`packages/client-sdk/src/client/localKeyring/session.ts`](../packages/client-sdk/src/client/localKeyring/session.ts), [`packages/core/crates/tearleads-sqlite/src/lib.rs`](../packages/core/crates/tearleads-sqlite/src/lib.rs) |
| Blob files | Encrypted-blob-store v2: AES-256-GCM in authenticated 5 MiB chunks, with the namespace, storage key, chunk index, and serialized envelope bound as additional authenticated data | [`packages/client-sdk/src/data/blobs/encryptedBlobStore.ts`](../packages/client-sdk/src/data/blobs/encryptedBlobStore.ts), [`encryptedBlobEnvelope.ts`](../packages/client-sdk/src/data/blobs/encryptedBlobEnvelope.ts), [`encryptedBlobByteSource.ts`](../packages/client-sdk/src/data/blobs/encryptedBlobByteSource.ts), [`packages/core/crates/tearleads-engine/src/blobs/mod.rs`](../packages/core/crates/tearleads-engine/src/blobs/mod.rs) |

Each encrypted blob has a fresh 96-bit base IV. Chunk IVs are derived from that
base IV and the chunk index, and each ciphertext chunk includes the 16-byte
GCM authentication tag. The persisted envelope records the format, version,
chunk shape, base IV, and (when a string passphrase is used) a
PBKDF2-SHA-256 salt and iteration count. Raw 32-byte/AES-GCM keys, including
the production local-keyring-derived blob key, do not use this PBKDF2 envelope.

On browsers, [SQLite](./developer/client-sdk/sqlite-setup.md) uses the OPFS
SyncAccessHandle Pool VFS and the web app stores blobs in the co-located Rust
engine worker's dual-pack SAHPool under `/tearleads-blobs/scope-<sha256-40hex>/`
(while standalone SDK callers can store per-key files under
`/tearleads/<fingerprint>/`;
[storage layout](./storage-layout.md#browser-opfs-storage)). The app requests
durable browser storage before the first persistent database write; a browser
can still deny it ([soft limits](./limits-soft.md#browser-storage) gives quotas
and eviction). Without OPFS the automatic storage policy selects in-memory
SQLite; an explicitly requested persistent SQLite backend hard-fails instead.
Encrypted OPFS blob-store factories likewise
[fail closed](./glossary/access.md#fail-closed) rather than silently writing
unencrypted files elsewhere.

## Libraries

| Library | Provides |
| --- | --- |
| `@tearleads/core` (`tearleads-wasm` — `fips203`, `fips204`, RustCrypto `sha2`, `hmac`, `hkdf`, `aes-gcm`, in-crate BIP39) | ML-KEM-1024, ML-DSA-87, synchronous SHA-256 / HMAC-SHA-256 / HKDF-SHA-256 ([`hashClient.ts`](../packages/crypto/src/primitives/hashClient.ts)), AES-256-GCM inside ML-KEM wraps, 24-word mnemonics, and identity fingerprints ([`identity.rs`](../packages/core/crates/tearleads-core/src/identity.rs)) |
| `@tearleads/core/native` (`libtearleads_native`, `TearleadsNative.xcframework`, `libtearleads_native_jni.so`) | Native C ABI build (`release-native`): native `SQLite3MultipleCiphers` (`sqlite3mc-src`) for Electrobun, iOS, and Android, plus hardware-accelerated bulk AES-256-GCM (`NativeBulkCrypto`, used for Electrobun OS-keychain wrapping AEAD) and Electrobun OS keychain access (`security-framework` on macOS, Windows Credential Manager, `secret-service` on Linux) |
| `tearleads-host` & `tearleads-sqlite` (standalone Rust `tearleads-cli`) | Native `SQLite3MultipleCiphers` (`sqlite3mc-src`) and CLI OS keychain access (`security-framework` on macOS, `secret-service` on Linux; other platforms return unsupported in [`keychain.rs`](../packages/core/crates/tearleads-host/src/keychain.rs)) |
| `tearleads-engine` & `tearleads-engine-wasm` | Pure-Rust bulk AES-256-GCM (`PureRustBulkCrypto`), PBKDF2-HMAC-SHA-256, RFC 1321 MD5, blob/record envelope framing, and `.tbu` v19 backup/restore for Electrobun desktop, Capacitor iOS and Android, standalone Rust `tearleads-cli`, and the co-located browser engine worker |
| WebCrypto (`crypto.subtle`) | AES-GCM, HKDF, PBKDF2, HMAC, SHA-256, SHA-1 (client and server JS runtimes) |
| `node:crypto` | SHA-256, HKDF (`hkdfSync`), HMAC, `randomBytes`, `timingSafeEqual` (server) |
| In-repo RFC 1321 MD5 | Non-security `Content-MD5` hashing for R2/S3 uploads ([`contentMd5.ts`](../packages/api-client/src/routes/blobs/contentMd5.ts), [`crypto_blobs.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_blobs.rs)) |
| SQLite3MultipleCiphers (`@tearleads/sqlite-instance` WASM & `sqlite3mc-src` native) | At-rest ChaCha20 database encryption codec |
