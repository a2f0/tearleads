# Storage layout

The API keeps bytes in its Postgres database and in an S3-compatible object
store beside it (Cloudflare R2 in production). Each device keeps an encrypted
SQLite database and encrypted local attachment files — in the browser's origin
private file system (OPFS) for web browsers (and the non-native Capacitor
browser dev shell), in native OS app-data directories through
`libtearleads_native` on Electrobun desktop and native Capacitor iOS and Android
builds, or in a per-target OS app-data directory on the CLI — alongside browser
IndexedDB keyrings on web, OS keychain/keystore wrapping keys plus native
keyring manifest files (`tearleads/keyring/` on Capacitor mobile,
`<userData>/native-keyring/` on Electrobun desktop), or the CLI's native OS
keychain. Every table in the two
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
database and blob-directory names on native desktop/mobile shells (confirmable
by anyone who knows the database name; individual `.blob` files inside each
native engine `.blobs/` directory and on the CLI use keyed HMAC-SHA-256
filenames), the device's keyring manifests (in IndexedDB on web, native
`<userData>/native-keyring/<scopeHash>.json` on Electrobun desktop, or native
`tearleads/keyring/<scopeHash>.json` on Capacitor mobile), Electrobun's
keystore tracking files (`native-keystore-keys.json` and, on Linux,
`native-keystore-mode.json`), local and session storage preferences, and the
public desktop installers, checksums, update archives, and release manifests in
the downloads bucket.

## On the device

![Five local storage topologies across the browser co-located Rust engine worker, Electrobun native Rust host, Capacitor iOS native Rust plugin, Capacitor Android native Rust plugin, and standalone CLI host, all using ChaCha20 SQLite and AES-256-GCM v2 encrypted blobs.](diagrams/device-storage-hosts.svg)

Each identity on a device gets its own encrypted SQLite database and its own
encrypted blob store. Where those files live depends on the host shell:

| Host topology | SQLite location | Blob location | Key custody |
| --- | --- | --- | --- |
| Browser (web app & Capacitor browser dev shell — co-located Rust engine worker) | OPFS `/tearleads-sqlite/app-identity-<fingerprint>.db/` | OPFS `/tearleads-blobs/scope-<sha256-40hex>/{blobs.active,blobs-{0,1}.pack}` (standalone SDK per-key store uses `/tearleads/<fingerprint>/<uri-encoded-key>.blob`) | IndexedDB local keyring (non-extractable Web Crypto `CryptoKey`, PIN supported) + IndexedDB manifests (`localStorage` fallback) |
| Electrobun desktop (native Rust host; aborts startup if unavailable) | `<userData>/native-engine/<sha256(dbName)>.sqlite3` | `<userData>/native-engine/<sha256(dbName)>.blobs/<hmacSha256>.blob` | Native OS Keychain / Windows Credential Manager / Linux D-Bus Secret Service (`electrobun-os-keychain`, raw keys stay in Bun main process, PIN supported) + native manifests in `<userData>/native-keyring/<scopeHash>.json` (lazy migration from WebView IndexedDB); headless Linux without Secret Service pins Chromium CEF IndexedDB non-extractable `CryptoKey` (`tearleads-local-keyring-cryptokey`) + IndexedDB manifests so both reset together on origin clear |
| Capacitor iOS (native Rust plugin linking `TearleadsNative.xcframework`; fails closed if unavailable) | `<Application Support>/tearleads/engine/<sha256(dbName)>.sqlite3` | `<Application Support>/tearleads/engine/<sha256(dbName)>.blobs/<hmacSha256>.blob` | iOS Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, non-synchronizable) + CryptoKit AES-256-GCM (`ios-keychain`, PIN supported), native manifests in `<Application Support>/tearleads/keyring/<scopeHash>.json` (lazy migration from WebView IndexedDB), and opt-in sealed background sync profile in `<Application Support>/tearleads/bg-sync/profile.sealed` |
| Capacitor Android (native Rust plugin bundling `jniLibs/`; fails closed if unavailable) | `<noBackupFilesDir>/tearleads/engine/<sha256(dbName)>.sqlite3` | `<noBackupFilesDir>/tearleads/engine/<sha256(dbName)>.blobs/<hmacSha256>.blob` | Android Keystore non-extractable AES-256-GCM (`android-keystore`, hardware-backed where supported, PIN supported), native manifests in `<noBackupFilesDir>/tearleads/keyring/<scopeHash>.json` (lazy migration from WebView IndexedDB), and opt-in sealed background sync profile in `<noBackupFilesDir>/tearleads/bg-sync/profile.sealed` |
| CLI (native Rust `tearleads-cli`) | `<dataDir>/<target>/<fingerprint>/state.db` (+ `lock`) | `<dataDir>/<target>/<fingerprint>/blobs/<hmacSha256>.blob` | Native OS keychain (`com.tearleads.cli.{recovery-key,identities}` on macOS / Linux); local SQLite, blob, and blob-name keys via HKDF-SHA-256 from identity signing key |

### Browser OPFS storage

![Browser origin storage keeps SQLite in a SAHPool under tearleads-sqlite and the web app's encrypted blobs in a TLB2 dual-pack SAHPool under tearleads-blobs alongside the local keyring in IndexedDB; standalone SDK per-key .blob files and legacy thumbnails live under tearleads.](diagrams/opfs-layout.svg)

The web app (and the non-native Capacitor browser dev shell) runs the
co-located Rust engine Dedicated Worker (`/engine-worker.js`, or a
content-hashed worker URL in production builds), keeping SQLite and encrypted
blobs in the origin private file system:

| Path | What it holds | Written by |
| --- | --- | --- |
| `/tearleads-sqlite/app-identity-<fingerprint>.db/` | The identity's SQLite database, in a pool of slot files | [`sahPoolStorage.ts`](../packages/sqlite-worker/src/sahPoolStorage.ts), [`sqliteDbName.ts`](../packages/app/src/providers/db/sqliteDbName.ts) |
| `/tearleads-blobs/scope-<sha256-40hex>/` | The web app's co-located Rust engine worker dual-pack SAHPool blob store (attachments, thumbnails, and window layout) | [`opfsSahPoolBlobStore.ts`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts) |
| `/tearleads/<fingerprint>/` | Standalone SDK per-key blob namespace (one `.blob` file per storage key; legacy directories are also cleaned on identity purge) | [`opfsBlobStore.ts`](../packages/client-sdk/src/data/blobs/opfsBlobStore.ts) |
| `/tearleads/<fingerprint>.thumbnails/` | Legacy browser thumbnail namespace (still cleaned on identity purge; the Rust engine writes thumbnails into the identity's main blob store) | [`blobThumbnails.ts`](../packages/client-sdk/src/data/blobs/blobThumbnails.ts), [`purgeIdentityBlobStores.ts`](../packages/app/src/providers/identity/purgeIdentityBlobStores.ts) |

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

A connection holds its SQLite file lock from its first read until it closes
(`locking_mode=EXCLUSIVE`,
[`persistentLocking.ts`](../packages/sqlite-worker/src/persistentLocking.ts)).
The pool already keeps every other worker and tab away from the directory, so
the lock costs nothing, and holding it spares SQLite from re-reading the first
page and the file size through the access handle before each statement. While
the connection is open the rollback journal keeps its slot: a transaction ends
by zeroing the journal's header, not by deleting the file, and what stays is
cut to 1 MiB (`PERSISTENT_JOURNAL_SIZE_LIMIT_BYTES`). The journal's pages are
ciphertext like the database's. Closing the connection deletes the journal. A
worker that dies mid-transaction leaves a journal with a live header, which the
next connection replays before it reads anything.

### The blob namespace

Attachment bytes, derived thumbnails, and the desktop window layout are stored
under logical storage keys in the identity's encrypted blob store (inside the
co-located Rust engine worker's dual-pack OPFS store on web, or as HMAC-named
files inside `<sha256(dbName)>.blobs/` on native shells). Standalone SDK
callers using `createBlobStore` write one URI-encoded `.blob` file per key
under `/tearleads/<fingerprint>/`:

| Storage key | Standalone OPFS file | What it is |
| --- | --- | --- |
| `<localId>-<slotId>-<uuid>` | `<localId>-<slotId>-<uuid>.blob` | An attachment added on this device; each new version of a slot gets a fresh key ([`session_ops.rs`](../packages/core/crates/tearleads-engine/src/editing/session_ops.rs)) |
| `blob-<blobId>` | `blob-<blobId>.blob` | An attachment downloaded from the server, named by its [blob](./glossary/content.md#blob) ([`hydrate.rs`](../packages/core/crates/tearleads-engine/src/sync/attachments/hydrate.rs)) |
| `shell/desktop-state.json` | `shell%2Fdesktop-state.json.blob` | The app's window layout ([`usePaneDesktopStateStorage.ts`](../packages/app/src/shell/pane/shell/usePaneDesktopStateStorage.ts)) |

The document rows that point at these keys are in the SQLite reference. In the
standalone per-key OPFS store, writes to one key are serialized by a Web Lock
named for the namespace and key, and a write lands through a writable stream
that OPFS commits only when it closes, so a failed write leaves the previous
file or none
([`opfsBlobFile.ts`](../packages/client-sdk/src/data/blobs/opfsBlobFile.ts)).

Each encrypted payload uses the local encrypted blob format, version 2
([`envelope.rs`](../packages/core/crates/tearleads-engine/src/blobs/envelope.rs),
[`encryptedBlobEnvelope.ts`](../packages/client-sdk/src/data/blobs/encryptedBlobEnvelope.ts)):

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
The app derives the 32-byte blob key from the local keyring's blob-store scope
for the purpose `blob-store:<scopeKey>`
([`appRuntimeEngineKeys.ts`](../packages/app/src/providers/engine/appRuntimeEngineKeys.ts)).

### Thumbnail storage

While the device's **Generate thumbnails** setting is on (the default), the
app draws two thumbnails of each image or PDF attachment (an image's pixels or
a PDF's first page). In the Rust engine, thumbnails are encrypted and stored
under derived keys in the identity's main blob store alongside attachments
(legacy browser installs used a sibling `/tearleads/<fingerprint>.thumbnails/`
namespace, still cleaned on identity purge). Thumbnails are never synced:
every device draws its own from the bytes it holds.

| Storage key | What it is |
| --- | --- |
| `<source key>@small` | Fits a 192-pixel square, for lists and avatars |
| `<source key>@large` | Fits a 640-pixel square, for tiles and previews |

The source key is the attachment's storage key in the identity's blob store.
Because derived thumbnail keys are written beside attachment blobs in the same
encrypted store, `list_blobs_needing_thumbnails` selects only from attachment
tables so thumbnail blobs are never queued as thumbnail sources.

The device-local `blob_thumbnails` table records, per source key, whether its
thumbnails are `ready` (with their encoding), `retryable` (a transient failure
with `attempt_count` and cooldown `next_retry_at_ms`, promoted to
`unrenderable` after three attempts), or `unrenderable` (refused by the
renderer or retries exhausted under `renderer_version`). `ready` entries stay
cached until cleared, and `unrenderable` entries wait until `renderer_version`
bumps or the cache is cleared. Backups skip the table and thumbnails; committing
a backup restore clears `blob_thumbnails` and removes prior thumbnail files so
restored attachments are redrawn fresh. Reclaiming an orphaned source or
purging a document's unreferenced blobs removes its thumbnail files and row
([`blob_thumbnails.rs`](../packages/core/crates/tearleads-client/src/repos/blob_thumbnails.rs)).
Nothing else refers to them, so clearing the cache loses no data and the next
backfill draws them again. Hosts without a renderer, such as the CLI, draw
none.

### Co-located Rust engine worker dual-pack blobs

Web browsers (and the non-native Capacitor browser dev shell) run the
co-located Rust engine Dedicated Worker (`engine-worker.js` +
`tearleads_engine_wasm.wasm` + `sqlite3.wasm`, wired through
[`webEngineClient.ts`](../packages/app-web/src/webEngineClient.ts) and
[`browserRustEngineCoordinator.ts`](../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts))
and keep encrypted v2 blob envelopes inside a synchronous OPFS
`FileSystemSyncAccessHandle` dual-pack store under
`/tearleads-blobs/scope-<first-40-hex-of-sha256(scopeKey)>/`
([`opfsSahPoolBlobStore.ts`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts)).
Each scope directory holds three pre-opened handles: `blobs.active` (5 bytes:
`TLB2` plus active slot `0` or `1`), `blobs-0.pack`, and `blobs-1.pack`. Each
pack record starts with a 21-byte `TLB2` header carrying split header and body
CRC-32 checksums, followed by the UTF-8 storage key (raw engine keys, or
`r/<key>` / `n/<encoded-ns>/<key>` via
[`coLocatedRustBlobStore.ts`](../packages/client-sdk/src/data/blobs/coLocatedRustBlobStore.ts)),
the encrypted blob v2 bytes, and a 4-byte `PBLT` tail
([`opfsSahPoolBlobFrame.ts`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobFrame.ts),
[`opfsSahPoolBlobPack.ts`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobPack.ts)).
Reads and ping-pong compactions check body CRCs, recover cleanly from torn
tails, and fail closed on corruption.

### Native desktop and mobile storage

Native shells bypass WebView OPFS for SQLite and attachment bytes by delegating
both to `libtearleads_native` (`SQLite3MultipleCiphers` ChaCha20) and atomic
on-disk encrypted v2 blob files named `<hmacSha256(nameKey, storageKey)>.blob`
(where `nameKey` is derived via HKDF-SHA-256 from the 32-byte blob store key
with info `tearleads-native-engine-blob-name-v1`, written with `0600` mode,
symlink refusal, and crash-safe rename;
[`engine_blobs.rs`](../packages/core/crates/tearleads-native/src/engine_blobs.rs)):

- **Electrobun desktop:** the Bun main process hosts the native Rust engine
  unconditionally under `Utils.paths.userData`:
  `<userData>/native-engine/<sha256(dbName)>.sqlite3` and
  `<userData>/native-engine/<sha256(dbName)>.blobs/<hmacSha256>.blob`
  ([`nativeHost.ts`](../packages/app-electrobun/src/bun/nativeHost.ts),
  [`nativeEngineManager.ts`](../packages/app-electrobun/src/nativeEngineManager.ts)).
  Any native library load failure aborts startup (and a missing bridge config
  fails closed in the renderer) rather than falling back to WebView OPFS.
  Pre-cutover `native-sqlite/` and `native-blobs/` directories are removed on
  device reset.
- **Capacitor iOS and Android:** native mobile builds link
  `TearleadsNative.xcframework` (`build:mobile:ios`) or package
  `libtearleads_native.so` and `libtearleads_native_jni.so` in Android
  `jniLibs/` (`build:mobile:android`), and the `TearleadsEngine` plugin stores
  encrypted SQLite (`<sha256(dbName)>.sqlite3`) and HMAC-named encrypted disk
  blobs (`<sha256(dbName)>.blobs/<hmacSha256>.blob`) under
  `<Application Support>/tearleads/engine/` on iOS (excluded from iCloud
  backup, `0700`/`0600` permissions, with
  `completeUntilFirstUserAuthentication`) and
  `<noBackupFilesDir>/tearleads/engine/` on Android
  ([`TearleadsEnginePlugin.swift`](../packages/app-capacitor/ios/App/App/TearleadsEnginePlugin.swift),
  [`TearleadsNativeEngineManager.swift`](../packages/app-capacitor/ios/App/TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeEngineManager.swift),
  [`TearleadsEnginePlugin.kt`](../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsEnginePlugin.kt),
  [`TearleadsNativeEngineManager.kt`](../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsNativeEngineManager.kt)).
  Native iOS and Android boots require `nativeEngine: true` and
  `nativeKeystore: true` and surface
  [`StorageBootRecovery`](../packages/app-capacitor/src/native/capacitorStorageBoot.tsx)
  fail-closed if unavailable, instead of falling back to WebView OPFS or
  `raw-bytes` keys. Pre-cutover `tearleads/sqlite/` and `tearleads/blobs/`
  directories are removed on `storageWipe`.

### CLI storage

The standalone native Rust [`tearleads-cli`](../packages/core/crates/tearleads-cli/README.md)
uses an on-disk layout rooted at `TEARLEADS_DATA_DIR` (or
`~/Library/Application Support/tearleads/cli` on macOS and
`${XDG_DATA_HOME:-~/.local/share}/tearleads/cli` on Linux;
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
Service;
[`keychain.rs`](../packages/core/crates/tearleads-host/src/keychain.rs)). Local
SQLite, blob, and blob-name keys are derived via HKDF-SHA-256 from the
identity's signing private key.

### Outside OPFS

| Storage | Name | What it holds |
| --- | --- | --- |
| IndexedDB | `tearleads-local-keyring` (and `tearleads-local-keyring-cryptokey` on headless Linux Electrobun), store `wrappingKeys` | Non-extractable Web Crypto `CryptoKey` wrapping keys on web and headless Linux desktop; legacy `raw-bytes` entries from pre-upgrade native installs are lazily migrated onto the OS keystore (or headless `CryptoKey`) and deleted ([soft limits](./limits-soft.md#keyring-and-indexeddb)) |
| IndexedDB | `tearleads-local-keyring-manifests`, store `manifests` | Keyring manifests on web (`localStorage` fallback where IndexedDB is unavailable) and headless Linux Electrobun without Secret Service; lazily migrated to native files on Capacitor mobile and OS-keychain Electrobun desktop |
| Native app storage (Electrobun) | `<userData>/native-keyring/<scopeHash>.json`, `<userData>/native-keystore-keys.json`, `<userData>/native-keystore-mode.json` | Encrypted local keyring manifests stored with `0700`/`0600` permissions ([`nativeManifestManager.ts`](../packages/app-electrobun/src/nativeManifestManager.ts)), tracked OS keychain key IDs for clean device reset, and (on Linux) the pinned keystore mode (`os-keychain` or headless `browser-indexeddb`) ([`nativeKeystoreStateFile.ts`](../packages/app-electrobun/src/nativeKeystoreStateFile.ts)) |
| Native app storage (Capacitor iOS/Android) | `tearleads/keyring/<scopeHash>.json` | Encrypted local keyring manifests stored with `0700`/`0600` permissions and excluded from backups (`Application Support/tearleads/keyring/` on iOS, `noBackupFilesDir/tearleads/keyring/` on Android) |
| Native app storage (Capacitor iOS/Android) | `tearleads/bg-sync/profile.sealed` | Opt-in (disabled by default, blocked while PIN lock is enabled) AES-256-GCM sealed background sync profile (vault keys, auth token, and enrolled-device sync credentials) wrapped by a dedicated OS keystore key (iOS Keychain `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` or Android Keystore `android-keystore`, scope `sha256("tearleads.bg-sync.profile.v1")`), stored with `0700`/`0600` permissions and backup exclusion under `Application Support/tearleads/bg-sync/` (iOS) or `noBackupFilesDir/tearleads/bg-sync/` (Android); wiped immediately on opt-out, PIN lock, sign-out, identity switch, `sign_in_required`, or device reset |
| localStorage and sessionStorage | Many keys | Preferences, UI state, and encrypted identity registry — no user content |
| Native OS keychain / keystore (CLI / native shells) | `com.tearleads.cli.{recovery-key,identities}`, `com.tearleads.app[.staging\|.dev].local-keyring` (and Windows Credential Manager `tearleads:v1:...`), `<bundleId>.local-keyring` (iOS), `tearleads.local-keyring.v1.<scopeHash>` (Android Keystore) | CLI recovery credentials/identity index and native shell AES-256-GCM wrapping keys |

The [local keyring](./developer/client-sdk/local-keyring.md) describes the
key hierarchy, and [soft limits](./limits-soft.md#browser-storage) gives each
platform's quota and eviction rules. In browser OPFS mode, the keyring and OPFS
files share an origin so browser eviction removes both together; on Capacitor
mobile and OS-keychain Electrobun desktop shells, SQLite, blobs, wrapping keys,
and keyring manifests all live in native app storage outside WebView origin
storage (headless Linux desktop without Secret Service keeps both its Chromium
CEF `CryptoKey`s and manifests together in IndexedDB so origin eviction resets
them atomically).

### When it is removed

| Event | What goes |
| --- | --- |
| Log out | When local data is not kept: the identity's SQLite database and blob store — OPFS SQLite pool and `/tearleads-blobs/scope-<sha256-40hex>/` dual-pack directory on web (plus any legacy `/tearleads/<fingerprint>/` and `.thumbnails/` namespaces via [`purgeIdentityBlobStores.ts`](../packages/app/src/providers/identity/purgeIdentityBlobStores.ts)), or native `<sha256(dbName)>.sqlite3` plus `-journal`/`-wal`/`-shm` sidecars and `<sha256(dbName)>.blobs/` on Electrobun and Capacitor ([`nativeEngineManager.ts`](../packages/app-electrobun/src/nativeEngineManager.ts), [`TearleadsNativeEngineManager.swift`](../packages/app-capacitor/ios/App/TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeEngineManager.swift), [`TearleadsNativeEngineManager.kt`](../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsNativeEngineManager.kt)) |
| Destroy an identity on this device | The same as logout, then the identity's saved keys |
| Reset this device | Every entry in the OPFS root, IndexedDB databases, local/session storage, and — via `clearNativeCache` — native engine storage, native keyring manifests, legacy `sqlite`/`blobs` directories, and OS keystore keys on Electrobun (`wipeStorage`, including `native-keyring/`, `native-keystore-keys.json`, and `native-keystore-mode.json`) and Capacitor (`TearleadsEngine.storageWipe`, which also deletes native keyring manifests under `tearleads/keyring/`, any sealed background sync profile under `tearleads/bg-sync/`, and OS keystore keys, plus staged files and RevenueCat state in [`clearNativeAppCache.ts`](../packages/app-capacitor/src/files/clearNativeAppCache.ts); [resetting this device](../packages/app/README.md#resetting-this-device)); Capacitor's `StorageBootRecovery` wipe performs the same native + WebView reset |
| An unreadable database | Fails to open (`SQLITE_NOTADB`); wiping the identity database or running device reset removes that database's OPFS pool and dual-pack blobs or native `<sha256(dbName)>.sqlite3` plus `-journal`/`-wal`/`-shm` sidecars and `<sha256(dbName)>.blobs/` so it is recreated empty ([`useEngineProviderActions.ts`](../packages/app/src/providers/engine/useEngineProviderActions.ts)) |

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
([`crypto_blobs.rs`](../packages/core/crates/tearleads-engine/src/sync/keys/crypto_blobs.rs)).
The object's length is
the header's plus the plaintext's plus 16 bytes per chunk; `blobs.byte_length`
records it, and `blobs.sha256` is the SHA-256 of the whole object.

A client uploads the object as a multipart upload. Every part but the last is
the length of the header plus one encrypted chunk, because R2 needs equal
nonfinal parts and that size keeps even a 10,000-chunk object within 10,000
parts. Part 1 is therefore exactly the header and chunk 0, and each later part
is an equal slice of the rest, crossing chunk boundaries
([`parts.rs`](../packages/core/crates/tearleads-engine/src/sync/attachments/parts.rs)).
The [blob protocol](./protocol-specification/tlp-05-blobs.md) gives the upload,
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
