# Co-Located Rust Engine Dedicated Worker

Co-locates `tearleads_engine_wasm.wasm` (Loro CRDT, 93-table schema, 26 document
projectors, FTS5, step-driven sync, encrypted v2 blobs, and `.tbu` v19 backup /
restore), `sqlite3.wasm` (`opfs-sahpool` + ChaCha20), and synchronous OPFS
`FileSystemSyncAccessHandle` encrypted dual-pack blob storage inside one browser
Dedicated Worker per database — with zero per-statement SQL `postMessage`, zero
`TransactionLease`, zero `SharedWorker`, and zero COOP/COEP / `SharedArrayBuffer`.

## Modules

- [`protocol.ts`](protocol.ts): shared open options, structural SQLite handle
  and backend interfaces, and Web Locks resolution.
- [`coLocatedRustEngineProtocol.ts`](protocol/coLocatedRustEngineProtocol.ts),
  [`coLocatedRustEngineExtraProtocol.ts`](protocol/coLocatedRustEngineExtraProtocol.ts),
  [`coLocatedRustEngineValidators.ts`](protocol/coLocatedRustEngineValidators.ts),
  [`coLocatedRustEngineExtraValidators.ts`](protocol/coLocatedRustEngineExtraValidators.ts),
  [`engineMessageTypes.ts`](protocol/engineMessageTypes.ts),
  [`payloadChecks.ts`](protocol/payloadChecks.ts),
  & [`coLocatedRustEngineWorkerMachine.ts`](coLocatedRustEngineWorkerMachine.ts):
  the command and result types of the coordinator (covering domain workflows,
  sync control, and all 10 live ViewModel slices), the shape checks applied to a
  command a follower tab forwards, and the explicit `status`-tagged lifecycle
  state machine for the Rust engine worker host. `payloadChecks.ts` is in the
  worker bundle too, so it holds only the parts that checks are made of.
- [`coLocatedRustWorkerProtocol.ts`](coLocatedRustWorkerProtocol.ts),
  [`coLocatedRustWorkerValidators.ts`](protocol/coLocatedRustWorkerValidators.ts),
  [`coLocatedRustRawRpcPolicy.ts`](coLocatedRustRawRpcPolicy.ts), &
  [`coLocatedRustWorkerCommandRunner.ts`](coLocatedRustWorkerCommandRunner.ts):
  what crosses the worker boundary. The worker reads lifecycle and sync control
  messages as structured values; every other engine call is an encoded
  `RpcRequest` frame that the leader tab's command runner encodes, the worker
  hands to the engine after checking the method it names, and the tab decodes
  ([worker protocol](../../../../../docs/developer/client-sdk/co-located-engine-worker.md#worker-protocol)).
- [`coLocatedRustPushHub.ts`](coLocatedRustPushHub.ts) &
  [`localEngineBlobKey.ts`](sqlite/localEngineBlobKey.ts): slice-invalidation
  push hub and shared HKDF-SHA-256 per-scope blob key derivation
  (`deriveLocalEngineBlobKey`, which the native shells use through
  [`remoteEngineOpenParams.ts`](../../engine/remoteEngineOpenParams.ts)).
- [`coLocatedRustSyncRunner.ts`](coLocatedRustSyncRunner.ts) &
  [`coLocatedRustSyncHttp.ts`](sync/coLocatedRustSyncHttp.ts): async `fetch`,
  `WebSocket`, and timer effect runner driving `tearleads-engine-wasm`'s
  step-driven `WasmSyncRuntime` without blocking local SQLite UI commands.
  [`coLocatedRustPaymentRequired.ts`](sync/coLocatedRustPaymentRequired.ts) reads
  from each response which organizations cannot sync for lack of payment.
- [`coLocatedRustEngineWorker.ts`](coLocatedRustEngineWorker.ts) &
  [`coLocatedRustEngineDispatch.ts`](coLocatedRustEngineDispatch.ts):
  worker-side host co-locating `@tearleads/core/engine-wasm` directly with
  `sqlite3.wasm` (`opfs-sahpool` + ChaCha20) and synchronous blob storage.
  [`coLocatedRustAsyncDispatch.ts`](dispatch/coLocatedRustAsyncDispatch.ts) and
  the async dispatchers beside it run commands over any synchronous or async
  engine host; the worker bundle only includes
  [`coLocatedRustAsyncSyncDispatch.ts`](dispatch/coLocatedRustAsyncSyncDispatch.ts)
  for sync control, with the helpers in
  [`commandAnswers.ts`](dispatch/commandAnswers.ts).
  `tearleads-engine-wasm`
  installs the 32-byte blob encryption key once on open (zeroized on `dispose()`)
  and wraps `EngineWasmBlobStore` inside Tearleads' v2 chunked AES-256-GCM
  `EncryptedBlobStore` bound to `(scopeKey, storageKey)` so plaintext bytes never
  reach durable blob storage. `open` requires explicit `persistence` (`"memory"`
  or `"opfs-sahpool"`), and persistent opens require an explicit `blobs`
  store/factory, `deleteBlobs` (or a clearable static store), and
  `runtimePeerSeed`. The tab stamps the seed from its open options into the
  writes it encodes, so pass the seed there rather than only to the worker
  host. `deleteBlobs(scopeKey, persistence)` also runs for explicit
  `delete({ options })` targets (after any active database and blob handles close).
- [`coLocatedSqliteWasmBackend.ts`](sqlite/coLocatedSqliteWasmBackend.ts),
  [`sqliteStatementCache.ts`](sqlite/sqliteStatementCache.ts), &
  [`sqliteRowStream.ts`](sqlite/sqliteRowStream.ts): the production
  `sqlite3.wasm` backend. Single data statements (`SELECT`, `INSERT`,
  `UPDATE`, `DELETE`, `REPLACE`, `WITH`) run on a bounded
  least-recently-used cache of 64 prepared statements; each is reset with its
  bindings cleared before it is kept, and finalized if it fails. Transaction
  control runs uncached, and anything else (DDL, `PRAGMA`, `ROLLBACK`, several
  statements) first finalizes the whole cache, as does closing or deleting
  the database.
  A cached statement's rows go to the engine as they are stepped
  (`execInto`): each cell is read where SQLite holds it and written straight
  into the `host_sql_exec` response frame, without an `oo1` row array.
- [`opfsSahPoolBlobFrame.ts`](opfsSahPoolBlobFrame.ts),
  [`opfsSahPoolBlobPack.ts`](opfsSahPoolBlobPack.ts), &
  [`opfsSahPoolBlobStore.ts`](opfsSahPoolBlobStore.ts): synchronous, crash-safe
  versioned (`TLB2`) dual-pack OPFS `FileSystemSyncAccessHandle` encrypted blob
  store scoped by SHA-256 `scopeKey` digest, with O(metadata) open-time header
  CRC-32 verification, read/compaction body CRC-32 verification, torn-tail
  recovery, fail-closed corruption rejection, and best-effort atomic compaction.
- [`engineWorkerEntrypoint.ts`](engineWorkerEntrypoint.ts): self-contained
  Dedicated Worker bundle entrypoint (`/engine-worker.js`) uniting
  `tearleads_engine_wasm.wasm`, `sqlite3.wasm` (`opfs-sahpool` + ChaCha20),
  synchronous OPFS blob storage, and push event forwarding.
- [`engineWorkerLeaderMachine.ts`](engineWorkerLeaderMachine.ts) with its
  states in [`engineWorkerLeaderState.ts`](engineWorkerLeaderState.ts),
  [`coLocatedRustRetryScheduler.ts`](sync/coLocatedRustRetryScheduler.ts),
  [`engineWorkerLoader.ts`](engineWorkerLoader.ts),
  [`coLocatedRustWorkerClient.ts`](coLocatedRustWorkerClient.ts),
  [`coLocatedRustCrossTab.ts`](coLocatedRustCrossTab.ts),
  [`coLocatedRustCoordinatorTypes.ts`](coLocatedRustCoordinatorTypes.ts), &
  [`coLocatedRustEngineCoordinator.ts`](coLocatedRustEngineCoordinator.ts):
  explicit `status`-tagged multi-tab Web Locks + `BroadcastChannel` coordinator
  serialized by `dbName` (matching `opfs-sahpool` SQLite isolation) with
  cross-scope conflict rejection, leader-failover notifications (`onLeaderChange`),
  and channel-boundary rejection of forged lifecycle commands. A tab does not use
  a leader whose engine differs from the one it would start itself.
- [`engineLobby.ts`](engineLobby.ts): the one channel that tabs of all releases
  share. It carries only who leads, and with which engine.
- [`engineWaitNotice.ts`](engineWaitNotice.ts): tells the host why a tab has no
  engine (`busy`, `other-version`, `stopped`).
- [`browserRustEngineCoordinator.ts`](browserRustEngineCoordinator.ts),
  [`coLocatedRustBlobStore.ts`](../../data/blobs/coLocatedRustBlobStore.ts), &
  [`engineClient.ts`](../../engine/engineClient.ts): browser entrypoint
  targeting `/engine-worker.js`, SDK `BlobStore` adapter backed by the worker's
  synchronous OPFS `FileSystemSyncAccessHandle` dual-pack store, and the
  host-agnostic reactive `EngineClient` over worker, direct, and remote
  native-bridge transports.

## Calls without a database

The first three calls of `EngineIdentityService` (`CreateIdentity`,
`DeriveIdentity`, `CheckIdentity`) create an identity, derive one from a seed
phrase, and check saved keys. The app needs them before it knows which database
to open, so the worker answers them in any state but `disposed`
([`coLocatedRustDatabaseFreeCalls.ts`](coLocatedRustDatabaseFreeCalls.ts)). Each
one gets an engine instance of its own, without a database, stored files, or a
session, whose memory is wiped after the answer. The engine of an open database
never sees the call.

The other two calls (`OpenIdentity`, `CloseIdentity`) are forwarded to the open
engine instance so it holds the active identity's root key pairs in memory
(zeroized on `CloseIdentity`, `ClearSession`, or disposal) while auth workflows
name that identity by fingerprint instead of carrying root secret keys.
