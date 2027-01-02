# Rust sync engine and deterministic simulator

Alongside `@tearleads/client-sdk`'s TypeScript `DomainSyncCoordinator`,
[`packages/core`](../../packages/core/README.md) provides a pure-Rust sync
engine (`tearleads-engine`), a step-driven Sans-I/O WASM wrapper
(`tearleads-engine-wasm`), and a seeded deterministic multi-device and
adversarial-API simulator (`tearleads-sim`).

## `tearleads-engine::sync::SyncEngine`

[`coordinator.rs`](../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator.rs)
and
[`coordinator_lanes.rs`](../../packages/core/crates/tearleads-engine/src/sync/transport/coordinator_lanes.rs)
compose the shared Rust lane admission primitives from
[`tearleads-client/src/sync/lane.rs`](../../packages/core/crates/tearleads-client/src/sync/lane.rs)
(`select_coordinator_lane`, `transition_sync_lane_run`,
`transition_sync_lane_request`, modeled in
[`SyncLaneConcurrency.tla`](../../formal/tla/document-sync/SyncLaneConcurrency.tla)):

- **Three pump-driven phases (`Structural < Document < Blob`):**
  - `Structural`: container parent-lane crawls (`struct:parent:root`,
    `struct:parent:{parent_id}`) and container document-listing crawls
    (`struct:docs:{container_id}`).
  - `Document`: per-document pull, push, and tail settlement
    (`doc:{document_id}`).
  - `Blob`: per-document attachment upload, hydration, and detach
    (`blob:{document_id}`).
- **Exponential lane backoff:** failed lanes back off locally starting at
  `DEFAULT_LANE_BACKOFF_MS = 2,000 ms` up to `MAX_LANE_BACKOFF_MS = 60,000 ms`
  without stalling unrelated lanes. After a 202 they start at the
  [shorter pause the server asks for](../principals/principal-history-transport.md#preparation-continuations).
- **Transport failures are not refusals:** a request that gets no answer
  (`PortError::Network`) backs its lane off without a
  [refusal code](./edge-cases/model-and-statuses.md#typed-sync-refusal-taxonomy),
  so an outage shows as sync still working rather than as an error. A refusal
  recorded earlier on the same lane stays until the lane next succeeds. A
  response the host discards for breaking its size limit is not a transport
  failure: it needs attention, because every retry would end the same way.
- **Reconnect retries failures first:** going offline releases the requests in
  flight without counting them as failures. Coming back online clears every
  backoff and runs the failed lanes ahead of others of their phase and priority.
- **Organization sync pauses and citations:** honors fail-closed per-organization
  sync pause rules (requesting a root crawl upon resume), tracks held
  `knownCitations`, runs the paired unwatermarked `idsOnly: true`
  `RootMembershipSweep` to propagate policy-driven container and document
  effective access below the root
  ([`RootAccessPropagation.tla`](../../formal/tla/document-sync/sharing/RootAccessPropagation.tla)),
  and integrates `RealtimeController` for `/events` WebSocket ticket resolution
  and invalidation hints.

## Step-driven Sans-I/O `WasmSyncRuntime`

Inside the browser Dedicated Worker
([co-located browser Rust engine worker](../developer/client-sdk/co-located-engine-worker.md)),
[`sync_runtime.rs`](../../packages/core/crates/tearleads-runtime/src/sync/sync_runtime.rs)
and
[`sync_effects.rs`](../../packages/core/crates/tearleads-runtime/src/sync/sync_effects.rs)
wrap `SyncEngine` in a step-driven Sans-I/O state machine (`WasmSyncRuntime`):

1. Commands and completions advance `SyncEngine` synchronously against the
   in-worker `sqlite3.wasm` and `opfsSahPoolBlobStore` handles via the 5
   `tearleads_host` imports.
2. Any network or timer work is returned as typed `HostEffect` records (HTTP
   `fetch`, WebSocket `/events` frames, timers, and slice invalidations).
3. [`coLocatedRustSyncRunner.ts`](../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncRunner.ts)
   executes those `HostEffect`s asynchronously on the worker event loop and
   feeds results back into `WasmSyncRuntime`, keeping local SQLite UI queries
   non-blocking with zero `SharedArrayBuffer` or COOP/COEP requirement.

`SyncEngine` picks the next background pass. Whether any request, background or
foreground, may start now is decided below it, by the slot rules in
[`http_slots.rs`](../../packages/core/crates/tearleads-client/src/sync/http_slots.rs):
one background pass at a time (or one discovery crawl beside one local-intent
replay), up to four foreground reads beside it, and exclusive workflows, session
renewals, and sign-outs alone. Every remote workflow declares in
[`remote_operations.rs`](../../packages/core/crates/tearleads-runtime/src/remote/remote_operations.rs)
which of these it is
([workflow policies](../developer/client-sdk/co-located-engine-worker.md#workflow-policies)).

A workflow that replays its requests against local rows would diverge if
anything else changed them, so it holds a slot type that lets nothing run beside
it. Local and concurrent workflows never replay by position. The
[answered-workflow runner](../../packages/core/crates/tearleads-runtime/src/remote/commands_answered_workflow.rs)
finds each answer by the request it belongs to.

A realtime message can make the device forget a folder or document at any time,
also while a workflow waits for an answer. Folder deletes, purges, and the replay
of a queued local change therefore go by the copies that the device held when they
began, and forget what the message named once they are done
([`PinnedProjections`](../../packages/core/crates/tearleads-engine/src/sync/runner/executor_cache_eviction.rs)).
Going by an older copy is safe, because the server refuses a change that cites
what is out of date.

[`SyncHttpSlotConcurrency.tla`](../../formal/tla/document-sync/SyncHttpSlotConcurrency.md)
checks that every waiting caller gets its turn while background demand never
ends, and
[`HttpSlotAdmission.lean`](../../formal/lean/Tearleads/Sync/HttpSlotAdmission.lean)
and
[`WorkflowPolicy.lean`](../../formal/lean/Tearleads/Sync/WorkflowPolicy.lean)
prove the admission rules for any number of requests.

## Deterministic simulator (`tearleads-sim`)

[`packages/core/crates/tearleads-sim`](../../packages/core/crates/tearleads-sim/src/lib.rs)
(`bun run --cwd packages/core test:sim`, also included in `test:rust`) drives
real `SyncEngine`, `tearleads-sqlite` ChaCha20 databases, and `loro` documents
in a deterministic seeded multi-device cluster:

- **`SimCluster` & `SimDevice`** (`cluster.rs`, `device.rs`): deterministic
  `SimClock` and `SimRng` over temporary encrypted stores (`TempSimDir`),
  exercising concurrent edits, rebases, attachment syncs, restarts, and
  recoveries.
- **`SimServer` & `FaultSchedule`** (`server_types.rs`, `server_http*.rs`,
  `server_ws.rs`): in-process HTTP, R2 blob, and WebSocket server twin with
  injectable partitions, crashes, clock skew, dropped/reordered WebSocket hints,
  and dishonest-API faults. Like the API, its discovery lanes
  (`server_discovery.rs`) page, resume from a watermark that only their own lane
  reads, and list a folder again after an upload to a document in it. It accepts
  an update ID again only with the same content and write header, and otherwise
  answers with the API's two `409` codes. Its hints go to peers that declared the
  document's folder or one above it.
- **`SimRequestLog` & `RequestBudget`** (`request_log.rs`): every request the
  devices send, and budgets over them: an exact or highest count per route, and
  a cap on request bytes. A request that the budget does not name fails it.
  Routes have the names that the app's
  [`proxiedApiRequestBudget.ts`](../../packages/app/test/helpers/proxiedApiRequestBudget.ts)
  gives them.
- **TLA+ safety assertions & Bolero fuzzing** (`invariants.rs`,
  `bolero_tests.rs`, `bolero_multiuser_tests.rs`, `adversarial_tests.rs`,
  `adversarial_realtime_tests.rs`, `convergence_tests.rs`):
  `assert_all_invariants` and `assert_cluster_converged` check protocol safety
  invariants and convergence directly against production Rust engine crates
  across fuzzed schedules, and `bolero_multiuser_tests.rs` fuzzes multi-user
  `AppWorld` sharing/revocation, mutations, HTTP reordering, and cold crashes
  interleaved at individual HTTP delivery steps (`deliver_one_step`).
  `cargo test` runs only the schedules committed in `bolero_seeds_tests.rs`. The
  nightly simulator job in
  [`kani-and-fuzz.yml`](../../.github/workflows/kani-and-fuzz.yml) gives each
  fuzzer 20 minutes of new random ones. A schedule that fails there is added to
  the committed list with its fix. To search locally, in
  [`packages/core`](../../packages/core/):

  ```sh
  BOLERO_RANDOM_ITERATIONS=200 cargo test --profile fuzz \
    -p tearleads-sim bolero_ -- --nocapture
  ```

### The app's runtime on the simulator

`SimCluster` steps `SyncEngine` itself, with keys its devices already hold, so
it suits protocol safety. `AppWorld` (`app_world.rs`) runs what the app runs:
each `AppDevice` is an enrolled device of one user whose engine sits behind
`dispatch_engine_proto_with_state`, the dispatcher that the WASM and native
builds call, and whose host effects are executed by the rules of
[`coLocatedRustSyncRunner.ts`](../../packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncRunner.ts).
A scenario asserts what a view would render and what it cost:

```rust
let mut world = AppWorld::new(seed, &["laptop", "phone"])?;
let folder = world.add_folder("Plans")?;
let note = world.add_note(&folder, "Groceries")?;
world.start_all()?;

let mark = world.mark_requests()?;
world.device("laptop")?.write_text(&note, "Market")?;
world.settle()?;
let budget = RequestBudget::none()
    .exactly("POST /documents/writer-projections/query", 1)
    .exactly("POST /documents/:documentId/sync", 1);
world.check_requests("phone", mark, "a peer's edit", &budget)?;
let session = world.device("phone")?.slice(pb::DocumentSessionSliceParams {
    local_id: Some(note),
})?;
```

`AppWorld::recover_device` adds a device later: it enrolls from the user's root
keys, which is what a recovery key restores, and reads what the others wrote
once `AppDevice::start_sync` runs. `AppWorld::add_member_user` enrolls an
additional user (such as Bob) into the founder's organization with signed
`Members` and `Organization` policy successors so multi-user roster vouching
and folder sharing verify end-to-end. `AppDevice` exposes client-initiated
mutation RPCs (`create_folder`, `create_note`, `move_folder`, `move_document`,
`share_folder`, `revoke_folder_access`, `remove_device`, `attach_file`,
`read_file`, `rename_folder`) that drive the production engine commands and
remote workflows. `AppWorld::refresh` sends the commands of Explorer's Refresh
button, each at the point where the app sends it, and settles.
`AppWorld::deliver_until_sent` stops while the answer to a given request is on its
way, `AppWorld::deliver_one_step` advances one arrival at a time for mid-HTTP
crash testing, and `withheld_ack_devices` in the server's faults keeps a
connected device waiting for its acknowledgement until `release_acknowledgements`.

`AppDevice::slice` reads any of the ten slices through
`EngineSliceService/GetSliceSnapshot` and returns the decoded state with its
revision. `settle` delivers everything on its way in a fixed order on the
simulated clock, so a seed always gives the same run.

### Where the simulator differs from the API

A budget holds only for what the simulator shares with the API.
[`live_server_parity.rs`](../../packages/core/crates/tearleads-sim/tests/live_server_parity.rs)
checks that. It registers a user, runs the same seeded actions on their two
devices against `SimServer` and against the real API, and compares after every
action:

- each request with its status, and its code if it was refused,
- the folders and notes that each change listing names, and the lanes that it
  refuses,
- what both devices show, with the contents of files, and what they could not
  sync.

It also sends requests that an app does not send: for things that do not exist,
with an empty body, and with its own session, none, or an unknown one. Both have
to refuse them alike. `SimServer` names a `code` only where the API does, so an
app that waits for a code that never comes fails here too.

`bun run test:rust-live-api` runs it. `AppWorld::register` makes such a world,
with `AppApi::simulated()` or `AppApi::at(origin, …)`. Its devices have no
WebSocket, so both APIs give the same order of requests. Paths of the object
store are not compared, because each store lays out its own.

A difference is a fault of the simulator until shown otherwise. Fix it there and
keep a test in
[`app_register_tests.rs`](../../packages/core/crates/tearleads-sim/src/app_register_tests.rs),
and never teach the comparison to ignore it.

The simulator does not share:

- **Checking a body.** On the routes that
  [`server_refusals.rs`](../../packages/core/crates/tearleads-sim/src/server/server_refusals.rs)
  lists, `SimServer` refuses a body that lacks a required field at the top,
  before it looks anything up. A test compares the list with the
  [API description](../../generated/openapi.json), and `AppWorld::settle` fails
  if an app ever sent such a body. What is in the fields it checks only where it
  reads them, and then an error text may differ from the API's.
- **Requests that TypeScript sends.** A device sends what the engine asks for.
  The app adds the billing read, a root listing when Explorer opens or system
  folders are set up, and every workflow outside sync, so the budgets of the
  app's request-volume tests are higher.
- **Creating, moving, sharing, and device removal.** `SimServer` serves
  `POST /auth/register`, where it verifies the folder and document events but
  takes the identity proof, the device state, and the group policies as given.
  It also serves verified `POST /containers/with-metadata-document`, `POST /documents`,
  `POST /documents/:id/link`, `POST /documents/:id/unlink`,
  `GET /documents/:id/dek-log`, `GET /containers/:id/kek-log`,
  `POST /containers/:id/{move,share,rekey,revoke,recite}` (including `409
  container_descendant_rekeys_required` carried descendant rekeys), and
  `PUT /organizations/:id/groups/:gid/policy-commit` alongside
  `PUT /auth/device-state` (which revokes removed devices' signing keys and
  active sessions). `AppWorld::add_folder` and `AppWorld::add_note` remain
  available as silent server-side seeding helpers for request-budget scenarios.
- **Authorization.** `SimServer` verifies ML-DSA-87 `/auth/challenge` +
  `/auth/verify` signatures, models session expiry and `401
  session_refresh_required` renewal, enforces per-user access scoping on
  discovery lanes, writer projections, DEK logs, and attachment/blob routes
  (resolving both direct user grants and group grants against the simulated
  organization read model), verifies ML-DSA-87 `AccessEvent` signatures and
  container write/admin grants on mutation routes, and verifies container write
  grants and `WriteHeader` ML-DSA-87 signatures/hashes on
  `POST /documents/:documentId/sync` when signing keys are registered (default
  in `AppWorld` and `SimCluster`). Full server-side principal-policy signature
  chain verification, mandatory complete-set group-grant container
  rematerialization, and policy-commit carried-rekey ancestry/owed-closure
  enforcement still belong to the real API.
- **Hints.** `SimServer` broadcasts `document_update_created` (for edits,
  attachment binds, and attachment detaches) and exposes emitters for
  `container_mutation_created`, `container_children_changed`,
  `container_path_changed`, `document_mutation_created`, `shared_with_you`,
  `organization_memberships_changed`, `organization_read_model_changed`,
  `organization_read_model_access_revoked`, and `user_key_epoch_changed`.
  Seeding helpers on `AppWorld` (`add_folder`, `add_note`) remain silent unless
  the test emits the corresponding hint.
- **Pull pages.** A page ends at 64 updates, never at a byte limit, and starts
  after `processedThroughUpdateId` without looking at version vectors.
- **Projections.** Every manifest bundle is served in full, even one that the
  device says it holds, so response sizes mean nothing.
- **Timing.** By default the server handles requests on send and delivers
  answers in FIFO order (`HttpDeliveryMode::Fifo`), one simulated millisecond
  per delivery. Tests can opt into `HttpDeliveryMode::ReverseResponses`,
  `HttpDeliveryMode::SeededShuffle`, pre-execution request holds
  (`hold_http_matching` / `release_held_http*`), and simulated replica lag
  (`replica_lsn_ceiling` / `replica_lag_responses_remaining` enforcing
  `minLsn`). There is still no HTTP rate limit.
