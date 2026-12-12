# Storage layout

The API keeps bytes in its Postgres database and in an S3-compatible object
store beside it (Cloudflare R2 in production). Each device keeps an encrypted
SQLite database and encrypted local attachment files — in the browser's origin
private file system (OPFS) for web, shipped Capacitor mobile builds (which do
not yet link the mobile native library), and Electrobun WebView fallback
installs, in native OS app-data directories on Electrobun desktop and Capacitor
builds that link `libtearleads_native`, or in a per-target directory on the CLI
— alongside either a WebView IndexedDB keyring
and preferences or the CLI's native OS keychain. Every table in the two
databases is in the [Postgres](../generated/database/postgres.json) and
[SQLite](../generated/database/sqlite.json) schema references. This page
covers the rest: which files and objects exist, how they are named, and the
bytes inside them.

No user content here is readable by a server. Object-store blobs are encrypted
on the device under keys the server never sees, and local database pages and
blob files are encrypted under keys from the device's
[local keyring](./glossary/keys.md#local-keyring) (or, in the CLI, HKDF keys
derived from the identity's signing key).
[Cipher suites](./cipher-suites.md#opfs-local-storage) gives the primitives.
What stays in plaintext is structure and public release artifacts: object keys,
envelope headers, each OPFS pool slot's 4096-byte header, unkeyed SHA-256
filenames on native desktop/mobile shells (confirmable by anyone who knows the
database name, namespace, or storage key; CLI filenames use a keyed HMAC), the
device's IndexedDB keyring manifests (and raw wrapping keys on desktop/mobile
WebViews) plus local and session storage preferences, and the public desktop
installers, checksums, update archives, and release manifests in the downloads
bucket.

## On the device

![Five local storage topologies across browser default OPFS, opt-in co-located Rust engine worker, Electrobun native Rust host, Capacitor native Rust plugin, and CLI hosts, all using ChaCha20 SQLite and AES-256-GCM v2 encrypted blobs.](diagrams/device-storage-hosts.svg)

Each identity on a device gets its own encrypted SQLite database and its own
encrypted blob store. Where those files live depends on the host shell:

| Host topology | SQLite location | Blob location | Key custody |
| --- | --- | --- | --- |
| Browser (default web app / WebView fallback) | OPFS `/tearleads-sqlite/app-identity-<fingerprint>.db/` | OPFS `/tearleads/<fingerprint>/<uri-encoded-key>.blob` | IndexedDB local keyring (`CryptoKey` on web; `raw-bytes` on legacy `"webview"`-pinned mobile / dev WebView fallback) |
| Browser (co-located Rust engine worker via `createEngineClient`; not opened by shipped app flows yet) | OPFS `/tearleads-sqlite/<segment>/` | OPFS `/tearleads-blobs/scope-<sha256-40hex>/{blobs.active,blobs-{0,1}.pack}` | IndexedDB local keyring + HKDF scope blob key |
| Electrobun desktop (native Rust host) | `<userData>/native-sqlite/<sha256(dbName)>.sqlite3` (plus `native-engine/` when engine opens) | `<userData>/native-blobs/<sha256(namespace)>/<sha256(key)>.blob` (plus `native-engine/<sha256(dbName)>.blobs/` when engine opens) | Native OS Keychain / Credential Manager / Secret Service (`electrobun-os-keychain`, PIN supported; Chromium `CryptoKey` fallback on headless Linux without Secret Service) |
| Capacitor iOS (release builds link `TearleadsNative.xcframework`) | `<Application Support>/tearleads/sqlite/<sha256(dbName)>.sqlite3` (plus `engine/` when engine opens) | `<Application Support>/tearleads/blobs/<sha256(ns)>/<sha256(key)>.blob` (plus `engine/<sha256(dbName)>.blobs/` when engine opens) | iOS Keychain + CryptoKit AES-256-GCM (`ios-keychain`, PIN supported; legacy `"webview"`-pinned installs retain `raw-bytes` until reset) |
| Capacitor Android (release builds bundle `jniLibs/`) | `<noBackupFilesDir>/tearleads/sqlite/<sha256(dbName)>.sqlite3` (plus `engine/` when engine opens) | `<noBackupFilesDir>/tearleads/blobs/<sha256(ns)>/<sha256(key)>.blob` (plus `engine/<sha256(dbName)>.blobs/` when engine opens) | Android Keystore non-extractable AES-256-GCM (`android-keystore`, PIN supported; legacy `"webview"`-pinned installs retain `raw-bytes` until reset) |
| CLI (`@tearleads/cli` & Rust `tearleads-cli`) | `<dataDir>/<target>/<fingerprint>/state.db` (+ `lock`) | `<dataDir>/<target>/<fingerprint>/blobs/<hmacSha256>.blob` | Native OS keychain (`com.tearleads.cli.{recovery-key,identities}`) |

### Browser OPFS storage

![Browser origin storage uses up to three OPFS trees plus the local keyring in IndexedDB: a SQLite SAHPool under tearleads-sqlite, default per-key .blob files under tearleads, and the opt-in co-located Rust engine worker's TLB2 dual-pack SAHPool under tearleads-blobs.](diagrams/opfs-layout.svg)

The web app (and any WebView install pinned to WebView storage) keeps its
database and blobs in the origin private file system:

| Path | What it holds | Written by |
| --- | --- | --- |
| `/tearleads-sqlite/app-identity-<fingerprint>.db/` | The identity's SQLite database, in a pool of slot files | [`sahPoolStorage.ts`](../packages/sqlite-worker/src/sahPoolStorage.ts), [`sqliteDbName.ts`](../packages/app/src/providers/db/sqliteDbName.ts) |
| `/tearleads/<fingerprint>/` | Default per-key blob namespace: one `.blob` file per storage key | [`opfsBlobStore.ts`](../packages/client-sdk/src/data/blobs/opfsBlobStore.ts) |
| `/tearleads/<fingerprint>.thumbnails/` | Thumbnails this device drew for image and PDF attachments, in the same per-key format | [`blobThumbnails.ts`](../packages/client-sdk/src/data/blobs/blobThumbnails.ts), [`attachmentThumbnails.ts`](../packages/client-sdk/src/workflows/documents/attachments/attachmentThumbnails.ts) |
| `/tearleads-blobs/scope-<sha256-40hex>/` | Opt-in co-located Rust engine worker's dual-pack SAHPool blob store | [`opfsSahPoolBlobStore.ts`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts) |

### The SQLite pool

The SQLite worker opens each database through SQLite's
[SyncAccessHandle Pool VFS](https://sqlite.org/wasm/doc/trunk/persistence.md#vfs-opfs-sahpool),
registered as `tearleads-opfs-sahpool-<segment>` over the directory
`/tearleads-sqlite/<segment>`. The segment is the database's file name with
surrounding whitespace and its leading `/` removed, each run of characters other
than letters, digits, `.`, `_`, and `-` replaced by one `_`, and underscores
trimmed from both ends; a name that leaves nothing, `.`, or `..` uses `default`
([`sahPoolStorage.ts`](../packages/sqlite-worker/src/sahPoolStorage.ts)).
A separate pool per database lets separate workers open separate databases
without contending for the same access handles
([SQLite setup](./developer/client-sdk/sqlite-setup.md)).

The VFS does not store files under their own names. It keeps a fixed set of
slot files with random names in the pool's `.opaque/` directory, at least 12
(`SAHPOOL_MINIMUM_CAPACITY`), holds a `SyncAccessHandle` open on each, and maps
each file SQLite opens (the database and its rollback journal) onto a free
slot. Each slot starts with a 4096-byte header:

| Bytes | Field |
| --- | --- |
| 0–511 | The SQLite file name the slot holds, such as `/app-identity-<fingerprint>.db`; empty when the slot is free |
| 512–515 | The flags SQLite opened the file with |
| 516–523 | A digest of bytes 0–515, checked when the pool is loaded |
| 4096 onward | The file's bytes |

The database's pages are encrypted by SQLite3MultipleCiphers with the ChaCha20
codec, under a key derived from the local keyring
([at-rest database](./cipher-suites.md#at-rest-database)), so a slot file holds
a plaintext slot header and ciphertext pages.

### The blob namespace

Attachment bytes and a few app files live as one file each under
`/tearleads/<fingerprint>/`, named by the storage key, URI-encoded, with
`.blob` appended:

| Storage key | File | What it is |
| --- | --- | --- |
| `<localId>-<slotId>-<uuid>` | `<localId>-<slotId>-<uuid>.blob` | An attachment added on this device; each new version of a slot gets a fresh key ([`attachments/index.ts`](../packages/client-sdk/src/stores/documents/documentStore/attachments/index.ts)) |
| `blob-<blobId>` | `blob-<blobId>.blob` | An attachment downloaded from the server, named by its [blob](./glossary/content.md#blob) ([`hydrate.ts`](../packages/client-sdk/src/workflows/blobs/hydration/hydrate.ts)) |
| `shell/desktop-state.json` | `shell%2Fdesktop-state.json.blob` | The app's window layout ([`usePaneDesktopStateStorage.ts`](../packages/app/src/shell/pane/shell/usePaneDesktopStateStorage.ts)) |

The document rows that point at these keys are in the SQLite reference. Writes
to one key are serialized by a Web Lock named for the namespace and key, and a
write lands through a writable stream that OPFS commits only when it closes, so
a failed write leaves the previous file or none
([`opfsBlobFile.ts`](../packages/client-sdk/src/data/blobs/opfsBlobFile.ts)).

Each file is in the local encrypted blob format, version 2
([`encryptedBlobEnvelope.ts`](../packages/client-sdk/src/data/blobs/encryptedBlobEnvelope.ts)):

1. The 39-byte magic `tearleads.local-blob-store.encrypted.v2`.
2. The JSON header's length, a 4-byte big-endian integer, at most 64 KiB.
3. The JSON header: `format`, `version`, `cipher` (`aes-256-gcm`),
   `chunkSize`, `chunkCount`, `plaintextByteLength`, the base `iv`, and
   `keyDerivation`, which is `null` for the keyring-derived keys the app uses.
4. The chunks: the plaintext in 5 MiB pieces (the last shorter), each
   encrypted with AES-256-GCM and followed by its 16-byte tag.

A chunk's IV is the base IV combined with the chunk index, and its additional
data binds the namespace, the storage key, the chunk index, and the header, so
a file moved to another key, or a chunk moved within a file, fails to decrypt.
The key is derived from the local keyring for the purpose
`blob-store:<fingerprint>`, one per namespace.

### The thumbnail namespace

While the device's **Generate thumbnails** setting is on (the default), the
SDK draws two thumbnails of each image or PDF attachment (an image's pixels or
a PDF's first page) and keeps them in a sibling namespace,
`/tearleads/<fingerprint>.thumbnails/`. Thumbnails are never synced: every
device draws its own from the bytes it holds.

| Storage key | File | What it is |
| --- | --- | --- |
| `<source key>@small` | `<source key>%40small.blob` | Fits a 192-pixel square, for lists and avatars |
| `<source key>@large` | `<source key>%40large.blob` | Fits a 640-pixel square, for tiles and previews |

The source key is the attachment's storage key in the blob namespace. The files
use the same encrypted format under the namespace's own key
(`blob-store:<fingerprint>.thumbnails`). Native shells hash the namespace like
any other, so thumbnails get their own `<sha256(namespace)>` directory.

The device-local `blob_thumbnails` table records, per source key, whether its
thumbnails are `ready` (with their encoding) or the source is `unrenderable`
(too large, of a type that gets none, or the host could not draw it), so
neither is drawn again. Backups skip the table and the namespace. The SDK
queues thumbnails when it commits an upload or a download and draws them in
the background. A backfill pass draws
every held source without a row when a database opens or the setting is turned
on. Turning the setting off stops drawing and keeps what was drawn. Reclaiming
an orphaned source deletes its thumbnails and row under the same per-blob lock
([`orphanBlobReclaims.ts`](../packages/client-sdk/src/workflows/documents/attachments/orphanBlobReclaims.ts)).
Nothing else refers to them, so deleting the namespace and the table's rows
clears the cache without losing data, and the next backfill draws it again.
Hosts without a renderer, such as the CLI, draw none.

### Co-located Rust engine worker dual-pack blobs

Hosts that opt into the co-located browser Rust engine Dedicated Worker
(`/engine-worker.js` + `/tearleads_engine_wasm.wasm`, via
`createBrowserRustEngineCoordinator` and
[`coLocatedRustBlobStore.ts`](../packages/client-sdk/src/data/blobs/coLocatedRustBlobStore.ts))
keep encrypted v2 blob envelopes inside a synchronous OPFS
`FileSystemSyncAccessHandle` dual-pack store under
`/tearleads-blobs/scope-<first-40-hex-of-sha256(scopeKey)>/`
([`opfsSahPoolBlobStore.ts`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts)).
Each scope directory holds three pre-opened handles: `blobs.active` (5 bytes:
`TLB2` plus active slot `0` or `1`), `blobs-0.pack`, and `blobs-1.pack`. Each
pack record starts with a 21-byte `TLB2` header carrying split header and body
CRC-32 checksums, followed by the scoped key (`r/<key>` or
`n/<encoded-ns>/<key>`), the encrypted blob v2 bytes, and a 4-byte `PBLT` tail
([`opfsSahPoolBlobFrame.ts`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobFrame.ts),
[`opfsSahPoolBlobPack.ts`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobPack.ts)).
Reads and ping-pong compactions check body CRCs, recover cleanly from torn
tails, and fail closed on corruption.

### Native desktop and mobile storage

Native shells bypass WebView OPFS for SQLite and attachment bytes by delegating
both to `libtearleads_native` (`SQLite3MultipleCiphers` ChaCha20) and atomic
on-disk encrypted v2 blob files:

- **Electrobun desktop:** the Bun main process hosts native storage under
  `Utils.paths.userData` (`<userData>/native-sqlite/<sha256(dbName)>.sqlite3`,
  `<userData>/native-blobs/<sha256(namespace)>/<sha256(key)>.blob`, and
  `<userData>/native-engine/<sha256(dbName)>.{sqlite3,blobs/}`) unless
  the optional WebView fallback path is selected on a build without native
  storage ([`nativeHost.ts`](../packages/app-electrobun/src/bun/nativeHost.ts),
  [`nativeSqliteManager.ts`](../packages/app-electrobun/src/nativeSqliteManager.ts),
  [`nativeEngineManager.ts`](../packages/app-electrobun/src/nativeEngineManager.ts),
  [`nativeBlobManager.ts`](../packages/app-electrobun/src/nativeBlobManager.ts)).
  When native storage is required or native directories already exist on disk, a
  load failure aborts startup rather than silently opening an empty OPFS copy.
- **Capacitor iOS and Android:** when a mobile build compiles and links the
  Rust native library (`TearleadsNative.xcframework` via `build:mobile:ios` or
  Android `jniLibs/` via `build:mobile:android`), the `TearleadsEngine` plugin
  writes encrypted SQLite, blobs, and native engine state under
  `<Application Support>/tearleads/{sqlite,blobs,engine}/` on iOS (excluded
  from iCloud backup, with `completeUntilFirstUserAuthentication`) and
  `<noBackupFilesDir>/tearleads/{sqlite,blobs,engine}/` on Android
  ([`TearleadsEnginePlugin.swift`](../packages/app-capacitor/ios/App/App/TearleadsEnginePlugin.swift),
  [`TearleadsNativeEngineManager.swift`](../packages/app-capacitor/ios/App/TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeEngineManager.swift),
  [`TearleadsEnginePlugin.kt`](../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsEnginePlugin.kt),
  [`TearleadsNativeEngineManager.kt`](../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsNativeEngineManager.kt)).
  Fastlane store release builds compile, bundle, and verify those native
  libraries, so fresh installs on release builds detect `nativeSqlite: true` and
  pin `"native"` (while local/CI builds without the Rust mobile library probe
  `nativeSqlite: false` and pin `"webview"`). Boot pins the chosen backend
  fail-closed in `localStorage["tearleads:capacitor:storage-backend"]`
  (`"native"` or `"webview"`, keeping pre-existing WebView installs on
  `"webview"`), and surfaces
  [`StorageBootRecovery`](../packages/app-capacitor/src/native/capacitorStorageBoot.tsx)
  on boot failure instead of silently switching backends.

### CLI storage

Both [`@tearleads/cli`](../packages/cli/README.md) and the standalone Rust
`tearleads-cli` share one on-disk layout rooted at `TEARLEADS_DATA_DIR` (or
`~/Library/Application Support/tearleads/cli` on macOS and
`${XDG_DATA_HOME:-~/.local/share}/tearleads/cli` on Linux;
[`storagePaths.ts`](../packages/cli/src/storage/storagePaths.ts),
[`disk_paths.rs`](../packages/core/crates/tearleads-host/src/disk_paths.rs)):

```text
<dataDir>/<target>/<signingFingerprint>/
  state.db                      # ChaCha20 SQLite3MultipleCiphers database
  lock                          # Single-writer process lock
  blobs/<hmacSha256(key)>.blob  # Encrypted blob v2 files with opaque names
```

Recovery credentials and identity index entries live in the native OS keychain
under services `com.tearleads.cli.recovery-key` and
`com.tearleads.cli.identities` (macOS `Security.framework` or Linux D-Bus Secret
Service; [`recoveryKeyStore.ts`](../packages/cli/src/recoveryKeyStore.ts),
[`keychain.rs`](../packages/core/crates/tearleads-host/src/keychain.rs)). Local
SQLite, blob, blob-name, and principal-history keys are derived via HKDF-SHA-256
from the identity's signing private key.

### Outside OPFS

| Storage | Name | What it holds |
| --- | --- | --- |
| IndexedDB | `tearleads-local-keyring`, store `wrappingKeys` | Non-extractable wrapping keys on web; raw AES-256 key bytes on desktop/mobile WebViews ([soft limits](./limits-soft.md#keyring-and-indexeddb)) |
| IndexedDB | `tearleads-local-keyring-manifests`, store `manifests` | Keyring manifests, by scope: each scope's root key wrapped by a wrapping key; in localStorage where IndexedDB is unavailable |
| localStorage and sessionStorage | Many keys | Preferences, UI state, encrypted identity registry, and Capacitor's storage-backend pin — no user content |
| Native OS keychain (CLI only) | `com.tearleads.cli.recovery-key`, `com.tearleads.cli.identities` | CLI saved recovery credentials and identity index |

The [local keyring](./developer/client-sdk/local-keyring.md) describes the
key hierarchy, and [soft limits](./limits-soft.md#browser-storage) gives each
platform's quota and eviction rules. In browser OPFS mode, the keyring and OPFS
files share an origin so browser eviction removes both together; on native
desktop and mobile shells, SQLite and blobs live outside WebView origin storage
while the IndexedDB keyring remains bound to the WebView origin.

### When it is removed

| Event | What goes |
| --- | --- |
| Log out | The identity's SQLite database (OPFS pool or native `.sqlite3` + sidecars) and its OPFS blob and thumbnail namespaces ([`purgeIdentityBlobStores.ts`](../packages/app/src/providers/identity/purgeIdentityBlobStores.ts); on native Electrobun/Capacitor shells, per-identity native disk blobs are cleared on a full device reset rather than individual logout) |
| Destroy an identity on this device | The same as logout, then the identity's saved keys |
| Reset this device | Every entry in the OPFS root, IndexedDB databases, local/session storage, and — via `clearNativeCache` — native SQLite, native engine directories, and native disk blobs on Electrobun (`wipeStorage`) and Capacitor (`TearleadsEngine.storageWipe`, backend pin in [`index.tsx`](../packages/app-capacitor/src/index.tsx), staged files, and RevenueCat state in [`clearNativeAppCache.ts`](../packages/app-capacitor/src/files/clearNativeAppCache.ts); [resetting this device](../packages/app/README.md#resetting-this-device)); Capacitor's `StorageBootRecovery` wipe performs the same native + WebView reset |
| An unreadable database | That database's OPFS pool or native `<sha256(dbName)>.sqlite3` plus `-journal`/`-wal`/`-shm` sidecars, recreated empty ([`useUnreadableDatabaseRecovery.ts`](../packages/app/src/providers/db/useUnreadableDatabaseRecovery.ts)) |

## In the object store

The API keeps attachment bytes in an S3-compatible bucket and never reads them:
clients upload and download through presigned URLs, and the API keeps the rows
that say which objects exist and who may read them (`blob_stages`, `blobs`, and
`blob_audit_objects` in the [Postgres reference](../generated/database/postgres.json)).

| Bucket | What it holds | Defined in |
| --- | --- | --- |
| `tearleads-blobs-<tier>` | Encrypted attachment bytes, one object per blob | [`stacks/prod/storage`](../terraform/stacks/prod/storage/main.tf), [`r2-object-storage`](../terraform/modules/r2-object-storage/README.md) |
| `tearleads-downloads-<tier>` | Desktop installers, update archives, and their manifests (public) | [`stacks/prod/downloads`](../terraform/stacks/prod/downloads/main.tf) |

Locally the API uses an in-process S3 server in memory, or LocalStack
([blob object store](./developer/api/api-persistence.md#blob-object-store)).

### Blob keys

![A blob is one object keyed by organization and stage. The object is a magic, a header length, a canonical JSON header, and AES-256-GCM chunks of 5 MiB. Multipart part 1 is exactly the header and chunk 0; later parts are equal slices of the rest.](diagrams/blob-object-layout.svg)

A blob's object key is

```text
organizations/<organization id>/blob-stages/<stage id>
```

with both ids URI-encoded
([`storageKeys.ts`](../packages/api/src/workflows/blobs/storageKeys.ts)). The
API chooses it when a client opens a [blob stage](./glossary/content.md#blob-stage)
and records it in `blob_stages.storage_key`; the bind that promotes the stage to
a blob copies the same key to `blobs.storage_key`, so the object is never
copied or renamed. Before it opens a stage's upload or deletes an object, the
API checks that the key lies under the stage's organization. An
`s3` store can wrap every key in a `BLOB_OBJECT_STORE_S3_KEY_PREFIX`; the
deployed tiers set none.

### Object format

An object is the blob envelope, version 2
([`blobEnvelopeV2.ts`](../packages/crypto/src/envelopes/blobEnvelopeV2.ts)):

1. The 23-byte magic `tearleads.blob.bytes.v2`.
2. The header's length, a 4-byte big-endian integer, at most 64 KiB.
3. The header, canonical JSON: `blobId`, `byteLength` (the plaintext's),
   `chunkCount`, `chunkSize`, `contentKeyEpoch`, `contentRecordId`,
   `encryptionSuite`, `format`, the base `iv`, `metadataHash`,
   `nonceDomainHash`, and `version`.
4. The chunks: the plaintext in 5 MiB pieces, at most 10,000, each encrypted
   with AES-256-GCM and followed by its 16-byte tag.

Each chunk is encrypted under a record key derived from the blob's
[content key](./keying-design/content-keys.md) for the organization, blob,
content record, and key epoch. Its IV is the base IV with the chunk index
XORed into the last four bytes. Its additional data binds those names, the
chunk's index and length, the chunk size and count, the plaintext length, and
the header's metadata and nonce-domain hashes
([`chunkedBlobCrypto.ts`](../packages/client-sdk/src/data/blobs/attachments/chunkedBlobCrypto.ts)).
The object's length is
the header's plus the plaintext's plus 16 bytes per chunk; `blobs.byte_length`
records it, and `blobs.sha256` is the SHA-256 of the whole object.

A client uploads the object as a multipart upload. Every part but the last is
the length of the header plus one encrypted chunk, because R2 needs equal
nonfinal parts and that size keeps even a 10,000-chunk object within 10,000
parts. Part 1 is therefore exactly the header and chunk 0, and each later part
is an equal slice of the rest, crossing chunk boundaries
([`encryptedUploadParts.ts`](../packages/client-sdk/src/data/blobs/attachments/encryptedUploadParts.ts)).
The [blob protocol](./protocol-specification/blobs.md) gives the upload,
completion, and read rules, and [hard limits](./limits-hard.md#blobs) the
bounds.

### Object lifecycle

| Stage | Object |
| --- | --- |
| Stage opened | A multipart upload begins at the stage's key; the stage expires an hour later. |
| Stage expired or abandoned | Cleanup aborts the upload and deletes the key, in case the parts were already assembled. R2 also aborts any upload still incomplete after seven days. |
| Bound | The stage becomes a blob at the same key. |
| Dereferenced | Detach, replacement, or purge leaves the blob unbound; after a 24-hour grace period the collector deletes the object and records the deletion in `blob_audit_objects`. |

[Attachment retention](./sync/attachment-retention.md) explains when a blob
stops being referenced and how long history keeps it.

### Download keys

The downloads bucket is public and flat. Each desktop release writes, per
channel (`stable` or `canary`) and target (such as `macos-arm64`):

| Key | Contents | Overwritten |
| --- | --- | --- |
| `<channel>-<target>-<sha256>-<app>.dmg`, `-Setup.zip`, or `-Setup.tar.gz` | The installer, named by its own SHA-256 | Never: the name changes with the bytes |
| `<installer key>.sha256` | The installer's checksum line | Never |
| `<channel>-<target>-<sha256>-<app>.app.tar.zst` or `.tar.zst` | The update archive, named by its own SHA-256 | Never |
| `<channel>-<target>-update.json` | The updater's manifest, naming the current archive | Each release |
| `<channel>-<target>-download.json` | The download page's manifest, naming the current installer | Each release |

A release uploads the content-addressed files first, then switches the two
manifests ([`publishDesktopRelease.ts`](../packages/app-electrobun/scripts/publishDesktopRelease.ts)).
