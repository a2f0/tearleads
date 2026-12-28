# Soft limits

Bounds the protocol does not enforce: a browser, operating system, or hosting
service sets them, or the code deliberately sets none. Most have no constant
in this repository, change with a browser release or a vendor's plan without a
commit here, and surface as a platform error rather than a coded refusal. The
bounds the code enforces are in [hard limits](./limits-hard.md); several of
those exist to stay under a limit on this page, and the rows here say which.

Soft limits are of three kinds:

- **Platform-set.** The browser, WebView, or operating system decides, per
  device and per release.
- **Plan-set.** A hosting provider sets it for the account's plan or
  configuration. Vendor values were read from the linked vendor pages in
  November 2026; those pages, not this one, are the source of truth.
- **Open.** The code deliberately sets no bound, so the limits beneath it are
  the only ones.

[Not yet handled](#not-yet-handled) collects the soft limits that nothing in
the code detects or works around.

## Browser storage

Browser installs (and Capacitor's non-native browser dev shell) keep local data
in browser origin storage: OPFS for SQLite databases, blobs, and desktop state,
IndexedDB for the local keyring, and localStorage and sessionStorage for
preferences ([storage layout](./storage-layout.md#on-the-device),
[resetting this device](../packages/app/README.md#resetting-this-device)).
Native desktop (Electrobun) and mobile (Capacitor iOS and Android) release
builds ship `libtearleads_native` and store SQLite databases and attachment
blobs in native OS app-data directories outside WebView OPFS quota and eviction,
failing closed on mobile if native storage or the OS keystore is unavailable
([`storageBootRecoveryState.ts`](../packages/app-capacitor/src/native/storageBootRecoveryState.ts)).
On both Capacitor mobile and OS-keychain Electrobun desktop builds, wrapping
keys live in the OS keystore (iOS Keychain, Android Keystore, macOS Keychain,
Windows Credential Manager, or Linux D-Bus Secret Service) and keyring
manifests live in native app storage (`tearleads/keyring/` on mobile,
`Utils.paths.userData/native-keyring/` on desktop) outside WebView origin
storage; headless Linux without D-Bus Secret Service keeps both its
non-extractable Chromium CEF `CryptoKey`s and manifests together in WebView
IndexedDB so origin eviction resets them atomically, and both shells keep
localStorage/sessionStorage preferences in WebView origin storage.
Values follow MDN's
[storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria).

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| Origin quota | Platform-set, per origin and device. Chromium allows up to 60% of the disk; Firefox the smaller of 10% of the disk or 10 GiB for best-effort data, and 50% once persistent; WebKit about 60% per origin and 80% across origins in browser apps. OPFS, IndexedDB, and the service worker's precache share it. | Nothing checks quota before a write. The System Monitor mini-app shows `navigator.storage.estimate()` ([`environmentSources.ts`](../packages/app/src/mini-apps/system-monitor/environment/environmentSources.ts)). When a write fails with `SQLITE_FULL`, `ENOSPC`/`EDQUOT`, or `QuotaExceededError` (including browser `opfs-sahpool` `xWrite` errors captured by [`sqliteVfsError.ts`](../packages/sqlite-worker/src/sqliteVfsError.ts)), Rust and `@tearleads/client-sdk` classify it explicitly (`storage_full` / `ErrorCode::ResourceExhausted` / `isStorageFullError` in [`storageFull.ts`](../packages/client-sdk/src/data/sqlite/availability/storageFull.ts)) so sync defers without mislabeling the lane `server_rejected` and the app shows a recovery banner ([`StorageFullPaneBanner.tsx`](../packages/app/src/shell/layout/StorageFullPaneBanner.tsx)) linking to System Monitor → Environment. | The failing write aborts cleanly (rolling back any savepoint or staged backup blobs), surfaces an actionable storage-full recovery message, and leaves prior committed data intact until the user frees space. |
| Best-effort eviction | Platform-set. Under storage pressure a browser clears whole origins, least recently used first, unless the origin's storage is persistent. | The SDK asks `navigator.storage.persist()` ([`storagePersistence.ts`](../packages/client-sdk/src/data/sqlite/storagePersistence.ts)). The app starts that request on boot without blocking on it, since Firefox leaves it pending until the user answers; Chromium and Safari grant or deny silently, and the outcome is logged ([`appRuntimeLifecycleBootstrap.ts`](../packages/app/src/providers/engine/appRuntimeLifecycleBootstrap.ts), [OPFS local storage](./cipher-suites.md#opfs-local-storage)). | The device starts over as a fresh install: queued writes that never synced are lost, and the recovery phrase signs the identity back in. If only part of the bucket goes, the database fails to open as `SQLITE_NOTADB` ([`error.rs`](../packages/core/crates/tearleads-sqlite/src/error.rs)), and wiping/resetting the identity database recovers a clean store. |
| Safari inactivity deletion | Platform-set. With tracking prevention on, Safari deletes script-written storage of an origin with no user interaction in seven days of use; home-screen web apps are exempt. | The keyring manifest lives in IndexedDB beside its wrapping key, not in localStorage, so the keyring and the OPFS database are evicted together or not at all ([`indexedDbManifestStore.ts`](../packages/client-sdk/src/client/localKeyring/indexedDbManifestStore.ts)). | As for eviction: a fresh device. |
| localStorage and sessionStorage | Platform-set; a few MiB per origin. | Preferences are best-effort and a failed write is ignored ([`storedPreference.ts`](../packages/app/src/utils/storedPreference.ts)). A host without working localStorage opens [read windows](./sync/advisory-op-spans.md#loro-runtime-failures) that count nothing. | The preference reverts on the next load. |
| Private browsing | Platform-set: storage lasts only for the session, often under a smaller quota. | Nothing detects it. | Closing the window resets the device. |
| Secure context | Platform rule: OPFS, `crypto.subtle`, Web Locks, `storage.persist()`, and service workers exist only on HTTPS and loopback origins. | [SQLite setup](./developer/client-sdk/sqlite-setup.md) requires one for OPFS. Without OPFS the automatic policy selects in-memory SQLite, and an explicit `"opfs-sahpool"` request fails. | Served over plain HTTP from a LAN address, the app has no durable storage and no Web Crypto. |
| Storage is per origin | Platform rule: scheme, host, and port together name WebView origin storage. | Electrobun serves the app from a fixed `http://127.0.0.1:3002` ([`index.ts`](../packages/app-electrobun/src/bun/index.ts)); Capacitor fixes `androidScheme` and `iosScheme` to `https` ([`capacitor.config.ts`](../packages/app-capacitor/capacitor.config.ts)). Native SQLite and blob directories, native keyring manifests, and OS wrapping keys live outside WebView origin storage on Capacitor and OS-keychain Electrobun; WebView preferences (and headless Linux CEF `CryptoKey`s plus manifests) still bind to the WebView origin. | A changed origin opens an empty device on browser OPFS (or clears WebView preferences on native shells, and CEF keyring state on headless Linux without Secret Service). |

## Client SQLite and OPFS

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| WebAssembly heap | 2 GiB: the SQLite3MultipleCiphers WASM build that [`buildSqliteMultipleCiphers.sh`](../packages/sqlite-instance/scripts/buildSqliteMultipleCiphers.sh) downloads grows to at most 32,768 pages of 64 KiB; nothing here sets it. Applies only to browser/WebView WASM SQLite, not native Rust `SQLite3MultipleCiphers` on Electrobun, Capacitor, or CLI. | An OPFS database keeps only its page cache in the heap. A `"memory"` database, the fallback without OPFS, lives in it whole. Nothing measures heap use. | SQLite allocations in the worker fail. |
| Access-handle exclusivity | Platform rule: a `SyncAccessHandle` locks its file for the whole origin. The SAHPool VFS holds one per pooled file and reserves 12 (`SAHPOOL_MINIMUM_CAPACITY`, [`loadSqlite3.ts`](../packages/sqlite-worker/src/loadSqlite3.ts)); the co-located browser Rust engine worker holds 3 additional handles per scope for its dual-pack blob store (`opfsSahPoolBlobStore.ts`). | SQLite worker install retries `NoModificationAllowedError` for 3 s, backing off from 150 ms to 600 ms (`openOpfsSahPoolBlobStore` retries up to 12 attempts starting at 25 ms, capped at 250 ms). In the co-located browser Rust engine worker, Web Locks + `BroadcastChannel` elect one leader per `dbName` ([`browserRustEngineCoordinator.ts`](../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts)). | Boot fails and retries on a fresh worker. |
| Android WebView handle pressure | Platform behavior: while an earlier worker still releases its handles, `createSyncAccessHandle` can hang, neither resolving nor rejecting. | Each acquiring step races 8 s (`SAHPOOL_STEP_HANG_TIMEOUT_MS`, [`sahPoolHangTimeout.ts`](../packages/sqlite-worker/src/sahPoolHangTimeout.ts)), below the app's 15 s boot round trip, so the worker fails, is torn down, and boot retries. Bypassed on native Capacitor installs, which use native Rust storage. | Boot takes longer while the origin drains. |
| Back/forward cache | Platform behavior: a navigation can freeze the outgoing page together with its SQLite worker, which keeps its access handles. | Browser OPFS runtimes (including Capacitor's non-native browser dev shell) release their worker on `pagehide` and evict cached pages through a `BroadcastChannel` ([`cachedPageEviction.ts`](../packages/sqlite-worker/src/cachedPageEviction.ts)); native in-process SQLite hosts (`app-electrobun`, native `app-capacitor`) skip `pagehide` teardown (`releaseDatabaseOnPageHide: false`). Every host reloads on a `persisted` `pageshow` ([`useReleaseRuntimeOnPageHide.ts`](../packages/app/src/providers/db/useReleaseRuntimeOnPageHide.ts)) so restored pages reopen fresh handles and current store state. The [native persistence checks](../packages/app-electrobun/README.md#native-persistence-checks) cover CEF restart plus forward and back navigation. | The next OPFS page meets contention until the cache lets go. |
| Main-thread OPFS on WKWebView | Platform-set: iOS and macOS WKWebView expose no `navigator.storage.getDirectory` on the main thread. | Native Rust storage on Electrobun and Capacitor bypasses OPFS completely; both shells still force the persistent storage policy rather than auto-detecting it so main-thread checks do not select `"memory"` ([`capacitorStorageHostOptions.ts`](../packages/app-capacitor/src/native/capacitorStorageHostOptions.ts), [`electrobunHostConfig.ts`](../packages/app-electrobun/src/renderer/electrobunHostConfig.ts)). | Auto-detection would select memory storage. |
| Worker OPFS on WebKitGTK | Platform-set: the Linux system renderer can omit the worker OPFS APIs the SAHPool VFS needs. | Electrobun runs unconditionally on native Rust storage (no WebView OPFS fallback) and bundles CEF on Linux and Windows ([desktop development](../packages/app-electrobun/README.md#development)). | — |
| A second worker in a WebView | Platform behavior: constructing a second dedicated worker fails in WebViews. | Native Rust storage on Electrobun and Capacitor bypasses WebView SQLite workers; on browsers, the co-located Rust engine worker elects one leader per database name ([`browserRustEngineCoordinator.ts`](../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts)). | — |

## Keyring and IndexedDB

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| `CryptoKey` cloning on WKWebView | Platform-set: WKWebView shells cannot structured-clone a `CryptoKey` into IndexedDB. | Native iOS and macOS shells wrap keys in the OS Keychain instead of IndexedDB ([`capacitorNativeKeystore.ts`](../packages/app-capacitor/src/native/capacitorNativeKeystore.ts), [`electrobunNativeKeystore.ts`](../packages/app-electrobun/src/renderer/electrobunNativeKeystore.ts)), reading any pre-existing raw-bytes manifests lazily through `createIndexedDbWrappingKeyKeystore`; [`createWebViewLocalKeyring()`](../packages/client-sdk/src/client/localKeyring/browser.ts) remains exported for raw-bytes WebView hosts, which is weaker at rest ([local keyring](./developer/client-sdk/local-keyring.md)). | — |
| Hung `indexedDB.open()` on WKWebView | Platform behavior: an open can fire no success, error, or blocked event. | Keyring connections are cached and reused, and cipher-key derivation is bounded at 15 s ([`appRuntimeEngineKeys.ts`](../packages/app/src/providers/engine/appRuntimeEngineKeys.ts)). | The unlock fails at the bound rather than hanging. |

## Tabs and page lifecycle

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| Web Locks | Platform-set availability. | Loro read windows, peer seeds, schema migration, and the blob store take Web Locks. A host without them, or whose request is refused, opens no [read window](./sync/advisory-op-spans.md#loro-runtime-failures), and the blob store runs unlocked. | — |
| Frozen background tabs | Platform behavior: a frozen or discarded tab runs no script and cannot unload. | A [device reset](../packages/app/README.md#resetting-this-device) waits for every tab to unload. A frozen tab's open transaction is rolled back once another tab waits on it ([database connections](./limits-hard.md#database-connections)). | A reset times out and reports a failure. |
| Leaving right after a key | Browser behavior, measured in December 2026 with small notes in Playwright's browsers on one Mac, leaving the page 0 to 250 ms after the last key: Firefox lost the last edit in 17 of 49 attempts, Chromium in 16 of 70, WebKit in none of 37. In every loss the page was left within 16 ms of the last key and the browser's "Leave" question was confirmed. A large note or a slow device may need longer than 16 ms. | The app asks before leaving while an edit is not stored yet ([`useWarnBeforeUnloadWithPendingDocumentWrites.ts`](../packages/app/src/providers/db/useWarnBeforeUnloadWithPendingDocumentWrites.ts)), and it had asked before every loss. No edit that the engine had confirmed was lost. | The last typed characters are missing. |

## Mobile and desktop shells

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| App suspension | Platform-set: a suspended iOS app runs nothing and Android restricts background network access except during OS-granted background windows. | Writes and uploads are durable queues that resume on return. Both native Capacitor mobile builds and Electrobun desktop builds run live sync HTTP, WebSocket, and timer effects in-process via `libtearleads_native` (`NativeSyncDriver`), keeping sync off the WebView JS thread. By default (**Settings → Network → Sync in background** off, or whenever PIN lock is enabled), the mobile shell pauses sync immediately when the app leaves the foreground so refused requests raise no sync error. When opted in without a PIN lock, native Capacitor mobile builds grant a bounded 20 s exit-grace drain (`UIApplication.beginBackgroundTask` on iOS; expedited `WorkManager` on Android) before pausing live sync, and schedule periodic headless wakeups (`BGTaskScheduler` on iOS; `WorkManager` on Android). On resume or a network change the socket is replaced, because WKWebView or mobile carriers can leave an `OPEN` WebSocket whose TCP path is gone ([client sync ordering](./sync/client-sync-ordering.md)). | Sync pauses while suspended (or waits for the OS's next background window when opted in). |
| Android `navigator.onLine` | Platform behavior: Android WebViews misreport connectivity. | The Capacitor shell supplies a native network source ([network failures](./developer/api/api-network-failures.md)). | — |
| Cross-origin fetch on WKWebView | Platform behavior: requests from the Capacitor origin fail with "Load failed". | `CapacitorHttp` carries every request ([`capacitor.config.ts`](../packages/app-capacitor/capacitor.config.ts)). | — |
| Native HTTP bridge | Platform-set: the bridge buffers whole bodies and ignores abort. | Upload parts stay at most [32 MiB](./limits-hard.md#blobs). A download without a body stream is buffered whole ([`blobDownloadBody.ts`](../packages/api-client/src/routes/blobs/blobDownloadBody.ts), [blob attachment service](./developer/client-sdk/configuration/services.md#blob-attachment-service)). | Memory grows with the attachment. |
| Downloads and printing | Platform-set: WebViews have no download destination and no print dialog. | Each WebView shell injects a native file saver, since the browser's download-link click does nothing there ([host ports](../packages/client-sdk/src/client/host/README.md)). | — |
| Native cache and native storage wipe | Platform-set: the operating system may reclaim staged cache files, while native SQLite, blobs, and native keyring manifests live in non-cache app data (`Application Support` / `noBackupFilesDir` / `userData`). | Decrypted share and preview copies are staged in the cache directory; on device reset, `clearNativeCache` clears any sealed background sync profile, wipes native engine storage, legacy `sqlite`/`blobs` directories, native keyring manifests, and OS keystore entries (`TearleadsEngine.storageWipe`), staged files, and RevenueCat state on Capacitor ([`clearNativeAppCache.ts`](../packages/app-capacitor/src/files/clearNativeAppCache.ts), [`index.tsx`](../packages/app-capacitor/src/index.tsx)), and wipes `native-engine/`, `native-keyring/` (plus legacy `native-sqlite/` and `native-blobs/`), keystore state files, and tracked OS keychain keys on Electrobun ([`nativeHost.ts`](../packages/app-electrobun/src/bun/nativeHost.ts), [`renderer/index.tsx`](../packages/app-electrobun/src/renderer/index.tsx)). | A reclaimed staged copy is regenerated when next needed; a full device reset leaves native storage empty. |

## Cloudflare Workers

Values follow the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| Isolate memory | 128 MB per isolate, JavaScript heap and WebAssembly together, shared by its concurrent requests. | Response pages are [48 MiB](./limits-hard.md#document-sync) so a page and its JSON copy fit, [body admission](./limits-hard.md#blobs) reserves at most 96 MiB across concurrent requests, and SQL-verified policy/progress caches cap at 2 MiB each ([`principalPolicyArtifactsCache.ts`](../packages/api/src/access/shared/internal/principalPolicyArtifactsCache.ts), [`principalHistoryProgressStore.ts`](../packages/api/src/access/shared/internal/principalHistoryProgressStore.ts)) with LRU eviction. | Admission answers 503 with `Retry-After: 1` first; past it Cloudflare ends the isolate. |
| CPU time | Plan-set: 30 s by default, configurable to 5 minutes on Paid. | The API sets 120 s (`limits.cpu_ms` in [`wrangler.jsonc`](../packages/api/wrangler.jsonc)), because registration issues about a thousand queries in one transaction. The [request-cost log](./developer/api/api-request-cost.md) records CPU per request. | The invocation is cancelled. |
| Outbound connections | Six per invocation waiting for response headers; a seventh waits. A socket opened by one request cannot serve another. | Each request has its own Postgres pool of at most four ([`postgresConfig.ts`](../packages/api-shared/src/adapters/postgresConfig.ts), [database connections](./limits-hard.md#database-connections)). | Acquisition waits, times out after 5 s, and the request returns 503. |
| Subrequests | Plan-set: 10,000 per invocation by default on Paid, 50 on Free. | Nothing counts them. A blob sweep lists at most 1,000 objects to delete or abort per call, 100 by default ([`pendingBlobObjectDeletion.ts`](../packages/api/src/workflows/blobs/gc/pendingBlobObjectDeletion.ts)). | Further `fetch` calls fail. |
| Duration | No wall-clock limit on an HTTP invocation while its client stays connected; `waitUntil` work runs at most 30 s past the response, and a Cron invocation at most 15 minutes. Cloudflare's proxy read timeout, 125 s by default, still bounds a response's headers. | Cold principal recovery [pages its work](./principals/projection-policy-evidence.md#principal-history-length). A placement hint keeps registration's sequential queries near the database ([infrastructure](./developer/infrastructure.md)). A [greenfield reset](./developer/operations/greenfield-reset.md#1-stop-old-writers-in-place) drains for 60 seconds and relies on database and R2 credential replacement to fence longer invocations. | A response later than the proxy timeout fails at the client even when its write commits. |
| Request body | Plan-set: 100 MB on Free and Pro, 200 MB on Business, 500 MB on Enterprise. | Every API route ceiling is at most [32 MiB](./limits-hard.md#blobs), and blob bytes go straight to R2. | Not reached. |
| Script size | Plan-set: 10 MB compressed on Paid, 3 MB on Free. | The bundle carries Loro's WebAssembly, the AWS SDK, and Sentry; nothing compares it with the limit. | The deploy fails. |
| Runtime WebAssembly compilation | Platform rule: a Worker cannot compile WebAssembly at runtime. | `wrangler.jsonc` aliases `loro-crdt` to a build initialized from the module Wrangler compiles. | — |
| Logs | Best-effort delivery under plan-set retention. | Missing events read as unavailable, never as zero ([registration artifact batch](./developer/api/registration-artifact-batch.md)). | — |

## Durable Objects

Values follow the
[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/).

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| One object per name | Platform rule: an object runs one event at a time, with a soft limit of about 1,000 requests a second. Both objects are global singletons: `KeyValueStore` (`default`) holds every session, sign-in challenge, WebSocket ticket, device-pairing rendezvous record, and auth rate-limit bucket, and [`RealtimeHub`](../packages/api/src/worker/realtimeHubObject.ts) (`hub`) owns every socket ([`environment.ts`](../packages/api/src/worker/environment.ts)). | Serial events make each key/value method atomic without locks ([`keyValueStoreObject.ts`](../packages/api/src/worker/keyValueStoreObject.ts)). Nothing shards either object. | Requests queue, then fail as overloaded. |
| Storage per object | Plan-set: 10 GB for a SQLite-backed object on Paid, 1 GB on Free; a stored value at most 2 MB, a socket attachment at most 2 KiB. | The hub stores interest sets in rows of 16 Ki characters ([`hubSocketStore.ts`](../packages/api/src/worker/hubSocketStore.ts)); the key/value store sweeps expired keys hourly. | Writes fail with "database or disk is full". |
| WebSocket message received | 32 MiB. | Client messages are capped at [1,000,000 bytes](./limits-hard.md#realtime), the Bun listener's payload bound. | Not reached. |
| Hibernation and eviction | Platform-set: an idle object hibernates, an evicted one loses its memory, and `waitUntil` holds one for at most 15 minutes. | Socket routing state is stored, so sockets survive hibernation, and the hub keeps no idle timer or pool resident ([hub hibernation](./developer/api/realtime-hints.md#cloudflare-hub-hibernation)). Moved-container memory and pending Sentry counts are accepted as lost. | What an eviction loses is listed in [realtime hints](./developer/api/realtime-hints.md). |
| Alarms | Platform rule: one alarm per object, never run beside another. | Idle hub callbacks share one durable alarm, with a temporary timer while an event awaits I/O so a slow recheck cannot defer a deadline ([`hubAlarmScheduler.ts`](../packages/api/src/worker/hubAlarmScheduler.ts)). | — |

## Postgres and Hyperdrive

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| Hyperdrive origin connections | 20 per tier (`origin_connection_limit` in [`hyperdrive.tf`](../terraform/stacks/prod/postgres/hyperdrive.tf)). Hyperdrive may exceed it during network failures, and Paid plans allow far more per configuration ([Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/)). | Each request's own pool holds at most four connections to Hyperdrive, and PgBouncer shares the PS-5 server pool ([Postgres stack](../terraform/stacks/prod/postgres/README.md)). | Hyperdrive queues work for an origin connection within its service limits. |
| Statement duration | 60 s per statement through Hyperdrive. | Nothing in the API bounds statement time. | Hyperdrive ends the statement. |
| Transaction pooling | Platform rule: Hyperdrive pools in transaction mode, so session state such as `SET`, session advisory locks, and `LISTEN` does not outlast a transaction. | Locks are transaction-scoped (`pg_advisory_xact_lock`, [`principalMutationLock.ts`](../packages/api/src/workflows/principals/principalMutationLock.ts)). | — |
| Bind parameters | 65,535 per statement. | Span and peer-owner rows go in [statements of 8,192 rows](./limits-hard.md#document-sync) ([`documentPeerRowChunks.ts`](../packages/api/src/documents/documentPeerRowChunks.ts)). | Postgres refuses the statement. |
| `text` values | Platform rule: no U+0000 or lone surrogate. | Validators refuse them first ([document sync](./limits-hard.md#document-sync)). | Refusal (400). |

## Object storage

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| Multipart parts | S3 and R2: every part but the last at least 5 MiB, at most 10,000 parts. | Blobs are [5 MiB chunks, at most 10,000](./limits-hard.md#blobs). Every part but the last is the envelope header's length plus one encrypted chunk, so 10,000 chunks fit in 10,000 parts ([object format](./storage-layout.md#object-format)), and part numbers are bounded by the staged size ([API persistence](./developer/api/api-persistence.md)). | Refusal (400) before the store is asked. |
| Presigned URLs | SigV4 allows up to seven days; R2 sends no CORS headers with an expired-URL response. | The API signs for 300 s, never past the stage's life, and the client refreshes once before streaming through the API. | — |
| Checksums | R2 rejects the SDK's flexible checksums (`x-amz-checksum-*`). | Uploads sign `Content-MD5` ([R2 module](../terraform/modules/r2-object-storage/README.md)). | — |
| Incomplete uploads | A lifecycle rule aborts them after seven days ([`main.tf`](../terraform/modules/r2-object-storage/main.tf)). | — | Their parts are deleted. |
| Throttling | Plan-set and unpublished. | Object deletes run 16 at a time ([`blobMaintenance.ts`](../packages/api/src/services/blobs/blobMaintenance.ts)). | — |
| Non-empty buckets | R2 refuses to delete one. | A [greenfield reset](./developer/operations/greenfield-reset.md) relies on it to stop a teardown that a straggler wrote into. | — |

## Third-party services

| Limit | Value | How the code lives with it | Past the limit |
| --- | --- | --- | --- |
| Sentry project quota | Plan-set. | Reports are budgeted locally: five a minute and twenty a page load in a client, five a minute and twenty an hour in each API isolate, never across the service ([Sentry](./developer/operations/sentry.md), [API diagnostics](./developer/operations/api-sentry.md)). | Excess reports drop locally. |
| Stripe timing | Incomplete subscriptions expire after 23 hours; a Checkout Session's `expires_at` must be at least 30 minutes ahead; search is eventually consistent. | Inline attempts rotate at 22 hours, hosted retries rotate with 31 minutes left, and a 429 is a provider failure rather than a refusal ([billing](./developer/billing/revenuecat-billing.md)). | — |
| RevenueCat redelivery | Plan-set retry schedule. | The API answers 503 without claiming an event it cannot resolve yet, and relies on RevenueCat's redelivery ([billing](./developer/billing/revenuecat-billing.md)). | — |
| npm versions | A published version can never be reused. | A package publishes only a version newer than npm's `latest` ([versions](../AGENTS.md#agent-tooling-and-shipping)). | The publish is refused. |

## Open bounds

- **Request rate.** Most session API routes have no per-client rate limit. The
  re-cite pass's attempt cap and HTTP step budget are
  [advisory engine limits](./security-guarantees/access-and-content.md#held-descendant-re-citation);
  only two-factor lockout, [sockets per session](./limits-hard.md#realtime), and
  the [device-state commit and device-pairing creation limits](./limits-hard.md#user-device-chains)
  answer 429.
- **Retained history.** Principal-history tables
  [have no automatic pruning](./principals/principal-history-pages.md#api-verified-progress),
  and retained signed evidence grows with accepted history.
- **Replicas.** The API's worker limits
  [apply per process](./principals/principal-history-acceptance.md), not
  across replicas, and the Sentry budgets per isolate.
- **Cold verification.** Neither the
  [principal-history model nor its numeric domain](./principals/projection-policy-evidence.md#principal-history-length)
  promises bounded cold memory, transfer size, or verification time, and its
  acceptance tests do not run on deployed Cloudflare, so the isolate memory,
  CPU time, and proxy timeout above are its real bounds.

## Not yet handled

- **Pre-write quota estimation.** Storage exhaustion (`SQLITE_FULL`,
  `ENOSPC`/`EDQUOT`, and `QuotaExceededError`) is classified reactively when a
  write fails and surfaces recovery UX, but nothing estimates remaining quota
  before starting a write (`navigator.storage.estimate()` is advisory and
  coarse).
- **Private browsing.** Nothing tells the user that the device will reset when
  the window closes.
- **WebAssembly heap.** Nothing measures the 2 GiB SQLite heap, which bounds a
  `"memory"` database whole.
- **Backup size in WebView shells.** The `.tbu` v19 format streams attachment
  parts in 5 MiB chunks and table rows in 4 MiB batches
  ([`backup/codec.rs`](../packages/core/crates/tearleads-engine/src/backup/codec.rs)),
  and app-shell backup export and restore stream end-to-end in 256 KiB chunks
  up to the 4 GiB streaming ceiling
  ([hard limits](./limits-hard.md#local-backups)): the browser worker and
  Electrobun's native loopback bridge transfer each chunk as binary Protobuf
  (`callRawProto`, zero base64), browser exports stream directly to disk via
  `showSaveFilePicker` (falling back to a multi-part `Blob` where unsupported),
  Electrobun streams chunks to a `.part` file in Downloads before an atomic
  commit ([`saveFileStreamManager.ts`](../packages/app-electrobun/src/saveFileStreamManager.ts)),
  and Capacitor streams chunks to the native cache via `Filesystem.writeFile`
  plus `Filesystem.appendFile`
  ([`capacitorCacheFile.ts`](../packages/app-capacitor/src/files/capacitorCacheFile.ts),
  encoding one 256 KiB chunk at a time across Capacitor's JSON plugin bridge).
  Remaining memory bounds: browser fallback without `showSaveFilePicker` holds
  the multi-part `Blob` chunks until download completes, restore schema/anchor
  validation still holds SQLite table rows in memory, each decompressed chunk
  and single JSON-encoded SQLite row is capped at 32 MiB, and legacy
  single-call engine commands remain capped at 256 MiB.
- **WebView process termination.** Nothing handles the operating system ending
  a WebView's content process under memory pressure.
- **Durable Object singletons.** One `KeyValueStore` and one `RealtimeHub` serve
  every session and socket, under one object's request rate and 10 GB.
- **Statement duration.** Nothing keeps a statement under Hyperdrive's 60 s.
- **Script size.** Nothing compares the Worker bundle with the plan's limit.
