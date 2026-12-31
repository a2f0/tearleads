# Co-located browser Rust engine worker

The SDK exports a browser Dedicated Worker runtime that co-locates
`tearleads_engine_wasm.wasm`, `sqlite3.wasm` (`opfs-sahpool` + ChaCha20), and a
synchronous OPFS `FileSystemSyncAccessHandle` dual-pack blob store inside one
worker per database
([`engine-worker/README.md`](../../../packages/client-sdk/src/sqlite/engine-worker/README.md)).

> **Status:** Active user vaults in browser shells (`app-web` and the Capacitor
> browser dev shell) boot through
> [`EngineProvider`](../../../packages/app/src/providers/engine/EngineProvider.tsx)
> over `/engine-worker.js`, while desktop (`app-electrobun`) and native mobile
> (`app-capacitor`) boot native `libtearleads_native` directly. The legacy
> `/worker.js` SQL-proxying worker and `TransactionLease` machinery have been
> retired. Browser OPFS worker behavior is exercised by
> [`rustEngineWorkerFixture.ts`](../../../packages/app-web/e2e/fixtures/rustEngineWorkerFixture.ts).

![Multi-tab browser pages elect one leader via Web Locks and BroadcastChannel keyed by dbName; only the leader spawns /engine-worker.js, which co-locates tearleads_engine_wasm.wasm with synchronous sqlite3.wasm and TLB2 dual-pack OPFS blob storage alongside an async fetch and WebSocket sync effect runner.](../../diagrams/co-located-engine-worker.svg)

## Why co-locate inside one Dedicated Worker

Moving the Rust engine into the same Dedicated Worker that holds the OPFS
`SyncAccessHandle`s eliminates:

- per-statement SQL `postMessage` round trips between the main thread and the
  worker;
- `TransactionLease` contention and `SharedWorker` relays;
- `SharedArrayBuffer` / COOP / COEP cross-origin isolation requirements.

Instead, each engine call crosses the worker boundary once, as the encoded
Protobuf request the engine reads and the encoded response it writes
([worker protocol](#worker-protocol)), and the worker pushes sync events back.

## Worker protocol

The leader tab encodes a command into `tearleads.core.v1.RpcRequest` frames
and decodes the `RpcResponse` frames, with the same generated clients and
mappers the native bridges use
([`coLocatedRustWorkerCommandRunner.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustWorkerCommandRunner.ts)).
The worker passes a frame to `tearleads_engine_proto_call` and posts the
answer back without decoding either, so it does not bundle those clients and
mappers, and no message is encoded or decoded twice. Both buffers are
transferred, not copied.

The worker reads only these messages as structured values
([`coLocatedRustWorkerProtocol.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustWorkerProtocol.ts)):

| Message | Why the worker handles it |
| --- | --- |
| `open`, `close`, `delete` | It owns the SQLite connection, the blob store, and the engine instance, and installs the blob key. |
| `syncStart`, `syncSetSession`, `syncInstallCredentials`, `syncNow`, `syncStatus`, `syncLogout`, `syncSetOnline` | Its effect runner takes part: it remembers the active configuration and session, and aborts requests before a sign-out or going offline. |
| `syncKick` | Steps sync after a local write, when sync is running. The tab sends it after the write's frame and does not wait for the answer. |
| `rawProto` | One encoded request for the engine. All but [three calls](../../../packages/client-sdk/src/sqlite/engine-worker/README.md#calls-without-a-database) need an open database. |

The worker decodes one thing in a frame's answer: the `SyncStatus` of a call
whose effects its runner must carry out (a sync step, a remote workflow, a
delete or purge that went remote). It reads that one field and leaves the rest
of the message to the tab. The tab decodes the same status for its caller, so
those calls, each of which starts a network request, are the one place a
message is decoded on both sides.

### What a frame cannot do

The engine's lifecycle and its sync runtime stay with the worker. Before a
frame reaches the engine, the worker reads the method it names and refuses
some of them
([`coLocatedRustRawRpcPolicy.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustRawRpcPolicy.ts)):

- `InstallBlobKey` and `ClearSession`, which only `open` and `close` call;
- the sync control calls (`SyncInit`, `SyncSetSession`,
  `SyncInstallCredentials`, `SyncRequestCrawl`, `SyncSetOnline`,
  `SyncLogout`), which would leave the effect runner out of step with the
  engine;
- the effect answers (`SyncDeliverHttpResponse`, `SyncDeliverHttpError`,
  `SyncOnWsOpen`, `SyncOnWsFrame`, `SyncOnWsClose`, `SyncOnTimer`), which
  only the runner's own `fetch`, `WebSocket`, and timers may produce;
- any other method of the identity, sync, system, remote workflow, or
  billing service that has no rule, so a call added to one of them later is
  refused until it is given one;
- the local seed calls, unless the worker was started with
  `allowLocalSeeding`. The engine file in the SDK's package has none of them and
  answers "unimplemented" even then;
- a frame that is not exactly one method followed by at most one payload.
  Protobuf keeps the last of two `method` fields, so any other form could
  name one method to the worker and run another in the engine.

A frame can therefore do nothing a structured command could not.

### Frames and secrets

A frame can hold key material, so neither side keeps one:

- The tab transfers each request to the worker and zeroes any it could only
  copy or could not post. The worker zeroes the request once the engine has
  run it, or once it has refused it.
- The worker transfers each answer to the tab and zeroes any it could only
  copy or could not post. The tab zeroes the answer once it is decoded, and
  zeroes one that arrives after its call timed out.

## Static assets to serve

Serve these three files side by side from the app origin (copied from
`@tearleads/client-sdk/sqlite/*`). The web build puts them into
`/engine/<hash>/`, named by their content
([`engineAsset.ts`](../../../packages/app-web/scripts/engineAsset.ts)), so that
[a page starts the engine it was built with](../../../packages/app-web/README.md#the-engine).
They are precached in the service worker by
[`buildServiceWorker.ts`](../../../packages/app-web/scripts/buildServiceWorker.ts)
and served as immutable by
[`deployAppWeb.sh`](../../../packages/app-web/scripts/deployAppWeb.sh). The fixed
names below are used by the development servers
([`serverConfig.ts`](../../../packages/app-web/src/servers/serverConfig.ts))
and by [`packages/app-electrobun`](../../../packages/app-electrobun/) in
[`packageElectrobunAssets.ts`](../../../packages/app-electrobun/scripts/packageElectrobunAssets.ts)):

| Asset | Package export | Role |
| --- | --- | --- |
| `/engine-worker.js` | `@tearleads/client-sdk/sqlite/engine-worker.js` | Dedicated Worker bundle entrypoint ([`engineWorkerEntrypoint.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/engineWorkerEntrypoint.ts)) |
| `/tearleads_engine_wasm.wasm` | `@tearleads/client-sdk/sqlite/tearleads_engine_wasm.wasm` | `tearleads-engine-wasm` `wasm32-wasip1` binary (≤ 2,512,000 B gzip) |
| `/sqlite3.wasm` | `@tearleads/client-sdk/sqlite/sqlite3.wasm` | SQLite3MultipleCiphers WebAssembly loaded beside the worker |

## Host imports and WASM ABI

[`wasm_abi.rs`](../../../packages/core/crates/tearleads-engine-wasm/src/wasm_abi.rs)
exposes 6 C exports (`tearleads_engine_alloc`, `tearleads_engine_free`,
`tearleads_engine_proto_call`, `tearleads_engine_result_len`,
`tearleads_engine_version_ptr`, `tearleads_engine_version_len`) and imports 5
synchronous functions from `tearleads_host` (`host_sql_exec`, `host_blob_op`,
`host_last_len`, `host_now_ms`, `host_random_bytes`), with zero `wasm-bindgen`
glue. SQL statements and blobs cross `host_sql_exec` and `host_blob_op` as the
versioned binary
[host import frames](../core-host-runtime-contract.md#host-import-frames-host_sql_exec-host_blob_op).

## Multi-tab leader election and failover

[`coLocatedRustEngineCoordinator.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineCoordinator.ts),
[`coLocatedRustCrossTab.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustCrossTab.ts),
and
[`engineWorkerLeaderMachine.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/engineWorkerLeaderMachine.ts)
(exposed to browser hosts through
[`createBrowserRustEngineCoordinator`](../../../packages/client-sdk/src/sqlite/engine-worker/browserRustEngineCoordinator.ts))
coordinate tabs on the same origin:

- Tabs contend for a Web Lock named after `dbName` (matching `opfs-sahpool`
  isolation). Only the lock holder spawns `/engine-worker.js`.
- Follower tabs proxy commands to the leader over `BroadcastChannel` as
  structured values, never as frames; the channel boundary validates each
  command's shape and scope and rejects forged lifecycle commands or
  cross-scope conflicts. Only the leader's own page can reach its worker, so
  the leader encodes a follower's command after that check, and the
  [frame rules](#what-a-frame-cannot-do) then apply to it as to the leader's
  own.
- The leader passes on to its followers which slices changed, the sync status,
  and which organization the API refused a request for with HTTP 402. HTTP
  timings, sync errors, and traces stay in the leader tab.
- When the leader tab closes, the next waiting tab acquires the lock, spawns a
  fresh worker, and fires `onLeaderChange`.
- The worker's first message, `workerStarted`, says that its script runs. It
  comes before the worker loads any WASM, and the leader sends nothing before
  it. A browser can lose the request for the script without reporting an error,
  for example when the old tab closes while one service worker takes over from
  another. So if the worker stays silent for five seconds, the leader asks for a
  second one, once, and keeps the first: on a slow connection that one may still
  win
  ([`engineWorkerLoader.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/engineWorkerLoader.ts)).
  The first worker that reports gets the `open` message, and the other one is
  terminated before that. A worker opens the database only when it gets this
  message, so two never open it.
- Every engine, named by its worker URL, has a channel of its own for commands,
  replies, and pushes. So a tab can neither use nor serve another release's
  engine. The lock has one name for all of them: two engines never open the same
  database. A host must put the content's hash in the URL for this to tell
  releases apart.
- The channel that all releases share is only a lobby
  ([`engineLobby.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/engineLobby.ts)):
  a tab asks there who leads, and a leader answers with its engine. A tab that
  finds another engine (`status: "other-engine"`) keeps its commands without a
  time limit, because some are edits, and runs them on its own engine once it
  gets the lock.
- `onEngineWait`
  ([`engineWaitNotice.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/engineWaitNotice.ts))
  tells the host why a tab has no engine: `busy`, `other-version`, or `stopped`
  after three failures. A start that fails counts, and so does a crash within
  ten seconds after a start.

### What a new engine does not know

An engine that takes over, in another tab or after a crash, has the database and
the stored blobs. It does not have what the one before held in memory: the open
document sessions, the sync configuration, the session token and the
credentials. Every tab hears of it through
[`EngineClient.onEngineRestart`](../../../packages/client-sdk/src/engine/engineClientTypes.ts),
before any command that was waiting reaches the new engine:

- **Views** are read again.
- **Live sync** starts again with the current session and credentials
  ([`restartLiveSync`](../../../packages/app/src/providers/engine/sync/engineLiveSyncEffects.ts)).
- **Open documents** are opened again, and never created again: a document that
  was deleted meanwhile stays deleted.
- **Edits** that were waiting are refused instead of being sent to an engine that
  does not have their document open, and the document store decides about each
  ([`engineDocumentWrites.ts`](../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentWrites.ts)).
- **Requests to the server** that were waiting for an answer end at once, with
  `serverMayHaveCommitted`. The new engine numbers its requests from 1 again, so
  a wait that went on could take the result of another request
  ([`engineWorkflowDispatch.ts`](../../../packages/client-sdk/src/engine-workflows/engineWorkflowDispatch.ts)).

A command that loses its engine fails with
[`EngineLostError`](../../../packages/client-sdk/src/sqlite/engine-worker/engineLostError.ts).
Nobody knows whether it was carried out, so an edit is never simply sent again.
The store compares the document it opened again with the edit and sends what is
missing. For typed text it knows the versions that the engine may hold, takes the
one closest to what it finds, and merges the typing made since then into the
text, so that nothing appears twice and a change from another device stays
([`engineDocumentTypedText.ts`](../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentTypedText.ts),
[`textMerge.ts`](../../../packages/client-sdk/src/engine-workflows/documents/textMerge.ts)).

Text and field values that cannot be stored stay in view and go along with the
next edit
([`engineDocumentTypedFields.ts`](../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentTypedFields.ts)).
`DocumentSnapshot.unsaved` says why: `refused`, `read-only`, or `deleted`.
`subscribeEngineUnsavedDocuments` tells the same for all open documents
together, also when a write has been waiting for an engine for three seconds.

### Documents that are stored with the first write

A missing document is created when it is opened, or with `createOnFirstWrite`
when something is written into it. Until then it is shown empty and writable
([`engineUnstoredDocument.ts`](../../../packages/client-sdk/src/engine-workflows/documents/engineUnstoredDocument.ts)).
Notes uses this, so a blank page stores nothing, and the address of a note that
has not reached this device makes no empty note in its place. Typed text goes
along in the request that creates the document, and is merged as above if
another tab was faster. A document that was open before and is missing now was
deleted, so no write creates it again.

### Edits made for an older version

The page learns of a change from another device or tab a moment after the engine
has it. The editor sends the whole text at each key press, so a text made without
that change would remove it. An edit can therefore name the version it was made
for (`baseVersion`, the `versionVector` of a snapshot). If the document has moved
on, the engine edits nothing and answers with the document as it is now, marked
`overtaken`. The store merges the typing into that and sends it again. No extra
request is sent: both steps stay between the page and the engine.

The same version tells what became of an edit without an answer. If the
document is still at the version the edit was made for, the edit was not stored.

Only an edit that replaces a whole text needs this. Fields, rows and attachments
name what they change, so they leave the rest alone. Two devices that change the
same field at the same time keep the later value, also when it is a long text.

## SQLite locking

The worker owns the only connection to its database, and that connection holds
its SQLite file lock for as long as it is open
([`persistentLocking.ts`](../../../packages/sqlite-worker/src/persistentLocking.ts)).
Three things keep it the only one:

- only the tab that holds the `dbName` Web Lock starts a worker;
- the `opfs-sahpool` VFS holds an exclusive `SyncAccessHandle` on every file
  of the database's directory, so a second worker cannot install the pool,
  whichever tab started it (it retries, then fails to open);
- inside the worker, the pool refuses a second connection that would read
  behind a writer or write behind a reader (`SQLITE_BUSY`).

With the lock held, SQLite trusts its page cache: a read of cached pages makes
no access-handle call, where before every statement outside a transaction read
the first page twice and the file size once. The rollback journal stays in its
pool slot between transactions
([the SQLite pool](../../storage-layout.md#the-sqlite-pool)). A worker that is
terminated without closing, as when its tab is closed, leaves at worst a
journal that the next leader's worker replays on its first read. Backup,
restore, and schema migration run on this same connection; deleting a database
closes it first, and deleting an unopened one takes the Web Lock.

## Encrypted dual-pack OPFS blobs and step-driven sync

- **Blob storage:** On `open`, `coLocatedRustEngineDispatch` derives a per-scope
  32-byte blob key via HKDF-SHA-256 and installs it once inside
  `tearleads-engine-wasm` (zeroized on `dispose()`). Encrypted blob v2 payloads
  are stored in
  [`opfsSahPoolBlobStore.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobStore.ts)
  under `/tearleads-blobs/scope-<sha256-40hex>/{blobs.active,blobs-{0,1}.pack}`
  (`TLB2` records with split header/body CRC-32, `PBLT` tail, atomic ping-pong
  compaction; see
  [storage layout](../../storage-layout.md#co-located-rust-engine-worker-dual-pack-blobs)).
  SDK callers can wrap this store with
  [`createCoLocatedRustBlobStore`](../../../packages/client-sdk/src/data/blobs/coLocatedRustBlobStore.ts).
- **Async sync runner & live step-driven sync lanes:**
  [`coLocatedRustSyncRunner.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncRunner.ts)
  executes `fetch`, `WebSocket`, and timer effects emitted by the Sans-I/O
  `WasmSyncRuntime` without blocking synchronous local SQLite UI commands.
  Calling `syncInstallCredentials` installs the authenticated author keys,
  unwrap keys, and trust maps (flipping `EngineWasmSyncStatus.credentialsInstalled`
  to `true`) so `WasmSyncRuntime` drives live `DocumentSync` and
  `AttachmentSync` step-phase state machines directly over worker `fetch()` turns
  (with 64 MiB binary GET and 8 MiB `Range` chunked downloads, failing closed
  unless a blob encryption key is installed via `installBlobKey`). Before
  credentials are installed, `DocumentSync` and `AttachmentSync` requests buffer
  in `pendingDocumentSyncs` / `pendingAttachmentSyncs` and drain automatically
  once `syncInstallCredentials` runs.

## Reactive ViewModel slices and `EngineClient`

Both `tearleads-engine-wasm` and `tearleads-native` serve `listSliceRevisions`
and `getSliceSnapshot` across all 10 canonical ViewModel slices (`runtime`,
`explorer`, `document-session`, `document-history`, `calendar`, `sync-queues`,
`org-manager`, `favorites`, `contacts`, `system-monitor`; see
[`proto_slices.rs`](../../../packages/core/crates/tearleads-runtime/src/proto_slices.rs)).

- [`createEngineClient`](../../../packages/client-sdk/src/engine/engineClient.ts)
  provides a host-agnostic `useSyncExternalStore`-compatible cache with explicit
  slice-fetch and client lifecycle state machines
  ([`engineClientMachine.ts`](../../../packages/client-sdk/src/engine/engineClientMachine.ts)),
  canonical parameter deduplication, global LRU eviction, targeted push
  invalidations ([`coLocatedRustPushHub.ts`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustPushHub.ts)),
  and an optional `deleteDatabase?(): Promise<void>` teardown hook wired by the
  worker, direct, and remote transports to drain in-flight work, close the host,
  and purge local vault storage cleanly.
- Three transports feed the same `EngineClient` contract:
  - [`createWorkerEngineTransport`](../../../packages/client-sdk/src/engine/workerEngineTransport.ts)
    for `/engine-worker.js` via `createBrowserRustEngineCoordinator`, which
    sends the worker the same binary Protobuf frames
    ([worker protocol](#worker-protocol)).
  - [`createDirectEngineTransport`](../../../packages/client-sdk/src/engine/directEngineTransport.ts)
    for in-process `NativeEngineHost` or `EngineWasmHost` handles.
  - [`createRemoteEngineTransport`](../../../packages/client-sdk/src/engine/remoteEngineTransport.ts)
    for WebView-to-native bridges in Electrobun
    ([`electrobunNativeEngineClient.ts`](../../../packages/app-electrobun/src/renderer/electrobunNativeEngineClient.ts))
    and Capacitor
    ([`capacitorNativeEngineClient.ts`](../../../packages/app-capacitor/src/native/capacitorNativeEngineClient.ts)),
    both routing all stateful `tearleads.engine.*` RPCs over binary Protobuf
    via `callRawProto`.
- [`EngineProvider`](../../../packages/app/src/providers/engine/EngineProvider.tsx),
  [`useEngineSliceSnapshot`](../../../packages/app/src/providers/sdk/useTearleadsSubscription.ts),
  [`useOptionalEngineSlice`](../../../packages/app/src/providers/engine/useEngineSlice.ts),
  and [`useEngineSyncStatus`](../../../packages/app/src/providers/engine/useEngineSlice.ts)
  connect the active host client into `AppRuntimeProvider` and System Monitor
  Environment.

## Engine workflow command bus

[`CoLocatedRustEngineWorkflowCommand`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineWorkflowProtocol.ts)
extends the unified WASM and native `EngineClient` command bus with three
workflow families:

- **Chunked streaming `.tbu` v19 backups** (`beginBackupExport`,
  `readBackupExportChunk`, `finishBackupExport`, `beginBackupRestore`,
  `appendBackupRestoreChunk`, `finishBackupRestore`, `abortBackupSession`):
  lifts the single-envelope 256 MiB base64 limit with bounded 4 MiB chunks, a
  4 GiB restore cap, idempotent previous-chunk re-read, and crash-orphan
  sweeping via `tearleads-backup-stream:index` on `migrateSchema`.
- **Local projection, recovery, blame, and policy-journal commands**
  (`setContainerPrimaryDocument`, `listRecoveryFolders`,
  `discardRecoveryFolder`, `listPendingDownloads`, `inspectDocumentBlame`,
  `inspectFieldHistory`, `inspectRowHistory`, `inspectDeletedRegions`,
  `inspectDeletedRows`, `measureOrgDeviceDataUsage`, `getPolicyJournalStatus`,
  `abandonPolicyJournal`, `discardUnreadablePolicyJournal`): backed directly by
  `tearleads-engine` SQLite/Loro pipelines and surfaced on `explorer` and
  `sync-queues` slice snapshots.
- **Interactive document sessions, history, and bounded index backfill**
  (`openDocumentSession`, `applyDocumentSessionEdit`, `closeDocumentSession`,
  `inspectDocumentHistory`, `runIndexBackfillBatch`): keep live Loro CRDT
  editing sessions in-engine (`commitMode`: `immediate`, `stageOnly`,
  `deferRemoteSync`, plus `flush`, `settleDeferredInitialUpdate`, and
  `markRelinkedElsewhere`), auto-enqueueing `DocumentSync` and durable
  `AttachmentSync` work on commit/flush, while exposing read-only history stops
  and bounded FTS5/calendar/container index backfill batches over the same
  `EngineClient` command bus.
- **Step-driven remote workflows** (`remoteContainerMutation`,
  `remoteAuthWorkflow`, `remoteOrgWorkflow`, `remoteRootAdmin`,
  `takeRemoteWorkflowResult` on OSS `EngineRemoteWorkflowService`, plus
  commercial `remoteBillingWorkflow` and `remoteRootBillingAdmin` on
  `EngineBillingService` via `@tearleads/core/engine-billing`): run as their
  [policy](#workflow-policies) allows, preserve a stable workflow ID across
  multi-step exchanges, verify canonical request digests on replay (reporting
  `replay_diverged_outcome_unknown` with `serverMayHaveCommitted: true` if a
  mutating request already succeeded or returned an ambiguous status), and
  redact secret outputs (`secret`, `otpauthUri`, `recoveryCodes`,
  `deviceToken`) from
  broadcast `syncStatus.lastWorkflowResult` for one-shot retrieval via
  `takeRemoteWorkflowResult`, requiring an initiator-supplied `claimToken` nonce
  (16–256 chars, verified in constant time) up front on every secret-returning
  operation before any HTTP request is emitted. See
  [Core host runtime & binary ABI contract](../core-host-runtime-contract.md)
  for the full binary ABI and 7-effect driver rules.

## Workflow policies

Every remote workflow declares how it may run beside background sync and other
workflows. The engine keeps the list in
[`remote_operations.rs`](../../../packages/core/crates/tearleads-runtime/src/remote/remote_operations.rs):

| Policy | Workflows | Waits for |
| --- | --- | --- |
| Local | Exporting a pairing, rewrapping envelopes | Nothing |
| Concurrent | Reads: who can open a folder, a document's access and attachments, document pages, history checks, device and session lists, read models, billing and root lookups, and starting or polling a device pairing | A free read slot (four at once), an exclusive workflow, and a session renewal if it sends the session |
| Exclusive | Everything that changes state or replays its requests | All requests in flight |
| Preempt | Signing out | Nothing, and it cancels the rest |

A concurrent workflow takes a slot only once it has a request to send. One that
finds a verified answer on the device never waits. A workflow that cannot start
is refused with `sync_http_busy`, and the SDK tries again as soon as the status
says it could start (`canStartForegroundConcurrent`, `canStartExclusive`). A
refused exclusive workflow holds new work back for two seconds, so it gets its
turn after at most one more background request.

One read model is read by one request at a time. A read refused for that reason
is told so (`... for the same read model`), because the status goes on saying
that reads can start. The SDK then tries again only after a status in which a
request has ended, or after 25 ms without one.

A session renewal ends the reads it cuts short, and the read whose refusal began
it, with `session_refresh_required`. The SDK runs such a read once more when the
renewal leaves a usable session, as long as the caller's timeout allows and
nothing the read sent can have changed the server. It does not repeat an
exclusive workflow, and it reports the failure at once when the session needs the
host to sign in.

Several requests can be in flight, so `pendingHttpRequestId` names only the first.
`activeHttpRequestIds` has them all, and `activeForegroundWorkflowIds` has the
workflows that callers wait for. Going offline or signing out answers each of
those callers through `cancelledWorkflowResults`.

In the SDK, only exclusive workflows queue behind each other. Work that would cut
off requests in flight runs between workflows instead:

- [`enqueueClientWorkflow`](../../../packages/client-sdk/src/engine-workflows/engineRemoteWorkflow.ts)
  waits for the queue and for reads in flight. Going offline and reconnecting use
  it.
- [`runEngineSyncStart`](../../../packages/client-sdk/src/engine-workflows/engineForegroundWork.ts)
  waits only for workflows in flight, not for callers that are still trying.
  `syncStart` uses it, because a start with another configuration replaces the
  running engine.

From the moment either gets its turn until it ends, new workflows wait, so steady
reads cannot hold it off and nothing starts only to be cut off. A workflow counts
as in flight until its secret result, such as a session token, has been claimed.
A sign-out waits only for such work that has begun, not for work that still waits
for requests to end, because the sign-out ends them itself. The worker aborts
the `fetch` of every request a sign-out cancels before it sends
`POST /auth/logout`, so none of them holds a connection that request needs.
`syncLogout` does so as it begins. The `logout` workflow does so once the
engine has accepted it, since the engine can still refuse that one.

### Adding a workflow

1. Add a row with its policy in `remote_operations.rs` and map its spec to the
   row. Either one alone does not compile.
2. Write the shared table with
   `UPDATE_WORKFLOW_POLICIES=1 cargo test -p tearleads-runtime policy_file`.
3. Add the operation to
   [`ENGINE_WORKFLOW_POLICIES`](../../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustEngineWorkflowPolicies.ts).
   A missing operation does not compile, and a test compares it with the shared
   table.
4. For a concurrent workflow, add a request to the matrix in
   [`tests_remote_operations.rs`](../../../packages/core/crates/tearleads-runtime/src/remote/tests_remote_operations.rs),
   which runs each one while background sync has a request in flight.

Choose concurrent only for a workflow that tolerates local rows changing between
its requests. One that replays its requests must be exclusive, and the engine has
no way to express anything else.

## Cross-browser benchmarks

Run the browser benchmark of `/engine-worker.js` across Chromium, Firefox, and
WebKit (using a temporary persistent WebKit profile so OPFS `SyncAccessHandle`
is enabled):

```sh
bun run --filter='@tearleads/client-sdk' build
bun run perf:engine-worker
# Regenerate the committed baseline from the repository root:
bun run perf:engine-worker -- \
  --out-json packages/performance/results/engine-worker/cross-browser-baseline.json \
  --out-md packages/performance/results/engine-worker/cross-browser-baseline.md
```

The harness
([`benchmarkEngineWorker.ts`](../../../packages/app-web/scripts/benchmark/benchmarkEngineWorker.ts))
measures fresh-profile cold-init (`open` + schema migration), warm reads
(`getContainer`, `listDocuments`, `searchDocuments`, `readDocument`),
multi-statement document save transactions, post-workload WASM linear memory
and Chromium JS heap usage, and raw/gzip bundle sizes. The committed baseline
lives in
[`cross-browser-baseline.md`](../../../packages/performance/results/engine-worker/cross-browser-baseline.md)
and
[`cross-browser-baseline.json`](../../../packages/performance/results/engine-worker/cross-browser-baseline.json).
Later runs append checkpoints, with per-crate WASM size attribution, to the
[engine-worker ledger](../../../packages/performance/results/engine-worker/README.md)
(`bun run perf:engine-worker:record`) that the metrics site charts.
To inspect `tearleads_engine_wasm.wasm` section and symbol attribution (built
under the 2,512,000 B gzip ceiling in
[`buildEngineWasm.sh`](../../../packages/core/scripts/buildEngineWasm.sh), which
the inspector in
[`wasmBinaryInspect.ts`](../../../packages/core/scripts/wasmBinaryInspect.ts)
defaults to),
run `bun run perf:wasm-size -- --engine [--symbols]`.
