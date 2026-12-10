# Hard limits

Every bound the protocol enforces, what enforces it, and what happens on the
far side of it. Bounds that browsers, devices, and hosting services set, which
no constant here enforces, are in [soft limits](./limits-soft.md). Most limits
are of two kinds:

- **Refusal.** The request is rejected and the client must change what it
  sends. These are wire-contract bounds against hostile or runaway input, or
  structural bounds enforced when growing a tree so later revocations stay
  bounded.
- **Pagination.** The work continues on the next request or the next sync
  pass; nothing is refused.

The [Loro runtime](#loro-runtime) bounds are counts and waits inside the SDK,
not wire bounds. No limit here trades away write liveness;
[the last section](#limits-that-trade-write-liveness) summarizes why the
no-bricked-device invariant holds under an honest server.
For shared terminology, see [glossary.md](./glossary.md).

Values are quoted from the constants named in each table; the constants, not
the tables, are the source of truth.

## Container hierarchy

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Container path length | 100 containers, including root and leaf ([`MAX_CONTAINER_PATH_LENGTH`](../packages/validators/src/util/containerLimits.ts)); depths zero through 99 | API: create and subtree-move checks in [`workflows/containers/mutations/shared/containerDepth.ts`](../packages/api/src/workflows/containers/mutations/shared/containerDepth.ts), under the organization lock; the CTE in [`access/shared/internal/containerKekTargetClosure.ts`](../packages/api/src/access/shared/internal/containerKekTargetClosure.ts) and writer/stored path loaders; container mutation and recitation request schemas bound every cited path (`*ContainerPathRefs`) to the same 100 references. SDK: local create/move refused before queuing ([`workflows/container-contents/container-state/localPathDepth.ts`](../packages/client-sdk/src/workflows/container-contents/container-state/localPathDepth.ts)), plan-time destination prechecks, and [`data/keyingProjectionVerification/document/documentDependencyPaths.ts`](../packages/client-sdk/src/data/keyingProjectionVerification/document/documentDependencyPaths.ts). | Final refusal (409 `container_path_too_deep`) before creating an unreadable path. A subtree move checks the deepest descendant, including descendants the caller cannot discover; a queued move refused for that reason is abandoned and its previous placement restored in the same local transaction. |
| Cited manifest history per container mutation | 4,096 references (`MAX_CONTAINER_MANIFEST_HISTORY_REFS`, [`validators/src/util/containerLimits.ts`](../packages/validators/src/util/containerLimits.ts)) | Validators: [`request/containerManifestRef.ts`](../packages/validators/src/request/containerManifestRef.ts) bounds `containerManifestHistoryRefs`. API: [`workflows/containers/mutations/shared/storedManifestArtifacts.ts`](../packages/api/src/workflows/containers/mutations/shared/storedManifestArtifacts.ts) refuses a repeated citation or one naming another container before any read, then loads the container's lineage in one bulk query. | Refusal (400). Inline bundles of 8-14 KiB fit about this many under the 32 MiB request ceiling, so the reference form keeps that capacity rather than letting a small body cite ~50x more. |
| Cited principal policy heads per container mutation | 4,096 references (`MAX_CONTAINER_PRINCIPAL_POLICY_REFS`, [`validators/src/util/containerLimits.ts`](../packages/validators/src/util/containerLimits.ts)) | Validators: [`request/principalPolicyRef.ts`](../packages/validators/src/request/principalPolicyRef.ts) bounds `principalPolicyRefs`. API: [`workflows/containers/mutations/shared/principalPolicies.ts`](../packages/api/src/workflows/containers/mutations/shared/principalPolicies.ts) collapses exact repeats, then loads every cited principal's current head in one query per principal type. | Refusal (400). Each head makes the API verify that principal's stored policy. Inline signed policies (about 9.8 KiB each) fit about this many under the 32 MiB request ceiling, so a ~170-byte reference keeps that capacity rather than multiplying it. |

Each cited reference is a stored
[manifest](./glossary/access.md#access-manifest) the API re-verifies, so the
history bound is also a CPU bound. A verification marker
(`access_manifests.verification_mac`) reduces a marked manifest to one HMAC over
its stored bytes. On PGlite a reference costs about 90 µs with a marker and 2 ms
without: at the bound, roughly 0.4 s, or 8 s after a rotated secret or rule
revision drops the markers. That pass records markers for later requests.

Create and move preserve the reader's structural bound. Policy
[rotations](./glossary/keys.md#rotate) and revocations do not change structure and
do not run these depth guards. The
bounded [container depth model](../formal/tla/container-keying/ContainerDepth.md)
checks the create and move guards. Readers also refuse
malformed paths; the ancestor CTE accepts at most 100
[containers](./glossary/access.md#container) and rejects an unclosed parent at the
boundary rather than silently truncating it.
A queued create whose local path is already too deep waits without a request
until a local move re-arms it; one a stale local view lets through keeps
retrying like other permanent server refusals.

## Container keying

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Carried descendant rekeys per rotation | 256 (`MAX_ROTATION_CONTAINER_REKEYS`, [`validators/src/util/containerKekKeyringWire.ts`](../packages/validators/src/util/containerKekKeyringWire.ts)) | API: [`carriedRekeyCap.ts`](../packages/api/src/workflows/containers/mutations/shared/carriedRekeyCap.ts) caps non-root carry nodes (proper ancestors of granted containers, plus multi-linked document containers and their proper ancestors) under the org lock on `share`, non-root `move`, and multi-container `link` (never `revoke`, `rekey`, `unlink`, or `purge`); [`grantedPathCurrency.ts`](../packages/api/src/workflows/containers/mutations/shared/grantedPathCurrency.ts) requires the full closure; request schema caps `containerRekeys`. | Refusal (`409 container_carried_rekey_limit_reached`) on `share`, `move`, or `link` (including the transient multi-linked `document.link` leg of a two-step document move). Queued container moves abandon; queued document moves park. Every reachable tree fits 256 with no lazy remainder; staged scale-up is tracked in [#3602](https://github.com/a2f0/tearleads/issues/3602). |
| Inline container rekeys per document or blob write | 16 ([`MAX_INLINE_CONTAINER_REKEYS`](../packages/validators/src/util/containerKekKeyringWire.ts)) | Validators: [`request/document.ts`](../packages/validators/src/request/document.ts), [`request/blob.ts`](../packages/validators/src/request/blob.ts). | Pagination. The sync pass commits the surplus as standalone rekeys before the write, within the per-pass budget below. |
| Ancestor repairs committed per sync pass | 100 (reuses `MAX_CONTAINER_PATH_LENGTH`) | SDK: [`workflows/documents/syncRekeys/syncContainerRekeyPreparation.ts`](../packages/client-sdk/src/workflows/documents/syncRekeys/syncContainerRekeyPreparation.ts). | The pass abandons with the `depth-budget` trace reason; writes stay queued and the next pass continues. |
| Rekeys attempted per queued update row | 5 (`MAX_PENDING_UPDATE_REKEYS`) | SDK: [`data/persistence/documents/records/documentPendingUpdatePersistence.ts`](../packages/client-sdk/src/data/persistence/documents/records/documentPendingUpdatePersistence.ts), persisted in the queued `document_history_updates` row so it survives restarts. A merged row takes the largest count among the rows it replaces. | The row is left untouched and reported as no progress, so a poisoned update cannot re-key forever. |
| Consecutive rekey-only sync passes | 3 (`MAX_CONSECUTIVE_REKEY_ONLY_PASSES`) | SDK: [`data/sync/outgoingUpdateSettlement.ts`](../packages/client-sdk/src/data/sync/outgoingUpdateSettlement.ts). | The lane goes idle; a later mutation or sync signal retries the pending work. Guards against a server that under-settles without conflicting. |
| Container key epoch | 65,536 ([`MAX_CONTAINER_KEY_EPOCH`](../packages/validators/src/util/containerKekKeyringWire.ts)) | API at rotation time; response guards on every layer before cryptographic work. | Refusal of the rotation only. Never applied to existing data, so retained ciphertext stays readable. A runaway-rotation backstop, not a use case. |
| Document content key epoch | 65,536 ([`MAX_DOCUMENT_CONTENT_KEY_EPOCH`](../packages/validators/src/util/documentContentKeyWire.ts)) | Validators, crypto, SDK DEK-log recovery, and API content-key epoch planner ([`documentContentKeyEpochPlan.ts`](../packages/api/src/access/shared/internal/documentContentKeyEpochPlan.ts)). | Refusal (400) of the rotation only, surfaced as `key_epoch_limit`. Retained history remains readable. |
| Container recitation epoch | 512 (`MAX_CONTAINER_RECITATION_EPOCH`, [`crypto/src/keying/containerAccess/containerAccessReciteBody.ts`](../packages/crypto/src/keying/containerAccess/containerAccessReciteBody.ts)) | Crypto: [`containerAccess.ts`](../packages/crypto/src/keying/containerAccess/containerAccess.ts); the SDK skips signing at the boundary and the API rejects independently. | Refusal. The ceiling is absolute and does not reset on rekey, reserving half of the same-epoch history budget below for ordinary mutations. |
| Same-epoch manifest history per container | 1,024 (`MAX_SAME_EPOCH_MANIFEST_HISTORY`, [`api/src/access/shared/internal/containerManifestBindingHistory.ts`](../packages/api/src/access/shared/internal/containerManifestBindingHistory.ts)) | API: the SQL walk that validates key bindings on document and blob writes, with one overflow sentinel. | Refusal (409). Fails closed and requires a rekey, which starts a new same-epoch chain. |
| KEK-log page | 256 epochs ([`CONTAINER_KEK_LOG_PAGE_LIMIT`](../packages/validators/src/util/containerKekKeyringWire.ts)) | API: [`workflows/containers/kekLog.ts`](../packages/api/src/workflows/containers/kekLog.ts). | Pagination. Recovery walks from the newest page backward, so page size, not lifetime rotation count, bounds a response. |

Lifetime container and document manifest history has no depth refusal. The API
verifies retained dependencies iteratively, including ancestor lineage, and
marks each accepted manifest in its row's `access_manifests.verification_mac`,
which loads with the row, so checking a marker costs no query of its own. A
container mutation marks the manifest it stores, with any unmarked history it
depends on, under its organization lock; a document mutation marks only its
document's history. A container or document projection read that verified
unmarked history writes those markers back after its transaction commits, one
autocommit update per marker; every read path also keeps the markers it
computed in a bounded per-process cache, so no path re-verifies a history on
each request. A marker's MAC, keyed from the server-held
`DOCUMENT_SYNC_CURSOR_HMAC_KEY` (or a per-process key when none is configured),
binds the manifest hash, a digest of that manifest's complete stored bundle,
its signer's stored public key, and the crypto and API rule revisions.
Verification stops at the first valid marker, so each manifest is
signature-checked about once in its lifetime. A row whose bytes changed, a
changed signer key or a forged marker makes that manifest verify in full
wherever the server verifies it; a rotated secret or new rule revision
re-verifies each object's history once, on its next projection read or
mutation. Serving a
[writer projection](./glossary/sync.md#writer-projection) still loads every retained
manifest its key history cites, in a few batched queries, and carries each
distinct manifest bundle once however many paths and histories cite it. A
query may cite in `knownCitations` up to 512 manifest bundles and 512
[container KEK](./glossary/keys.md#container-kek) levels held verified plus up
to 64 organization directory payloads held in verified policy bundles; their
bytes are then omitted, and the device keeps at most 1,024 manifest and level
rows, one level per container. Neither bound limits
the history a reader receives; see
[the incremental evidence contract](./principals/projection-policy-evidence.md#cost-and-retained-history-tradeoff).
For N ancestor
manifests, the request-local lineage index uses O(N log N) work and space, with
O(log N) per lineage query; see
[the availability model](../formal/tla/container-keying/ManifestHistory.md).

The sealed [keyring](./glossary/keys.md#container-kek-keyring) is 64 bytes per
retained epoch and is never truncated, so at the epoch cap it is about 4 MB;
that is why the KEK log serves at most one historical keyring per request. See
[keying-design.md](./keying-design/container-keks.md#additive-versus-subtractive-changes)
for the cost model and
[protocol-specification.md](./protocol-specification/container-access.md#container-access-and-kek-protocol)
for the exact-length rule.

## Document sync

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Sync request body | 16 MiB (`MAX_DOCUMENT_SYNC_REQUEST_BYTES`, [`validators/src/util/documentSyncLimits.ts`](../packages/validators/src/util/documentSyncLimits.ts)) | SDK applies the exact serialized-byte ceiling after encryption and trims the batch; the Worker entry bounds the stream at this ceiling before the route buffers it; API rejects. | Pagination for a batch. A single update that cannot fit is never sent: one edit of more than about 12 MiB of plaintext (16 MiB once base64) stays queued with `document_sync_request_too_large` until its user discards it, and a document whose first write is that large is created empty. |
| Outgoing updates per request | 64 ([`MAX_DOCUMENT_SYNC_OUTGOING_UPDATES`](../packages/validators/src/util/documentSyncLimits.ts)) | SDK: [`data/documents/shared/sync/documentSyncOutgoingBatch.ts`](../packages/client-sdk/src/data/documents/shared/sync/documentSyncOutgoingBatch.ts). | Pagination. |
| One update | 16 MiB serialized ([`MAX_DOCUMENT_SYNC_REQUEST_BYTES`](../packages/validators/src/util/documentSyncLimits.ts)), weighed whole | Validators: [`DocumentSyncOutgoingUpdateSchema`](../packages/validators/src/request/documentSyncSchema.ts) bounds each string of an update. | Refusal (400). A response page's 32 MiB share for updates then holds any accepted update with its header and the fields it is served with. |
| Canonical JSON nesting | 128 levels of arrays and objects (`MAX_CANONICAL_JSON_DEPTH`, [`canonical/parse.rs`](../packages/core/crates/tearleads-core/src/canonical/parse.rs) in the Rust core, mirrored in [`crypto/src/keying/core/canonical.ts`](../packages/crypto/src/keying/core/canonical.ts)) | Crypto, wherever a value is hashed or signed as canonical JSON. Signed artifacts nest fewer than twenty levels; the bound also ends the walk of a value that contains itself. | Refusal (`invalid_shape`). |
| Write header size | A document header cites at most 6,400 container manifests ([`MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS`](../packages/validators/src/util/documentSyncLimits.ts)); any header names its device in at most 128 characters ([`MAX_WRITE_HEADER_WRITER_DEVICE_ID_LENGTH`](../packages/validators/src/util/documentSyncLimits.ts)), well-formed Unicode with no control character, and carries its signature in canonical base64 | Core: [`header/write_header.rs`](../packages/core/crates/tearleads-core/src/keying/document/header/write_header.rs), [`signed_name.rs`](../packages/core/crates/tearleads-core/src/keying/signed_name.rs), and the verifier, wherever a header is signed or verified. Its other fields are fixed-size or must match the document. Control characters and lone surrogates are refused because a header is stored as it was signed and Postgres takes neither U+0000 nor lone surrogates in `jsonb`. A blob header's citations are bounded by its own request. | Refusal (400; 403 for the signature). A committed header is then at most about 430 KiB, so an update with its header serializes to under 17 MiB and fits a response page's 32 MiB update share. |
| Access event names | An event's `eventId` and `signerDeviceId` are each at most 128 characters ([`MAX_ACCESS_EVENT_NAME_LENGTH`](../packages/validators/src/util/protocol.ts)), well-formed Unicode with no control character | Core: [`signed_name.rs`](../packages/core/crates/tearleads-core/src/keying/signed_name.rs), wherever an access event is signed or verified. They are the two strings of an event header its signer chooses freely; an event is stored as it was signed, and Postgres takes neither U+0000 nor lone surrogates in `text`. An event's body is not bounded here. | Refusal (400). |
| Merged queued update size | 8 MiB of base64 `updateData` (`QUEUED_UPDATE_MERGE_MAX_DATA_CHARACTERS`, half of `MAX_DOCUMENT_SYNC_REQUEST_BYTES`) | SDK: [`stores/documents/documentStore/sync/syncQueueMergePlan.ts`](../packages/client-sdk/src/stores/documents/documentStore/sync/syncQueueMergePlan.ts) plans within it and [`syncQueueMerge.ts`](../packages/client-sdk/src/stores/documents/documentStore/sync/syncQueueMerge.ts) rechecks the exported blob. | The run is cut there; rows past the cap start a new merge or go out unmerged. A merged update always fits a request. |
| Queued rows inspected for merging per sync pass | 256 (`QUEUED_UPDATE_MERGE_MAX_ROWS_PER_PASS`) | SDK: [`stores/documents/documentStore/sync/syncQueueMergePlan.ts`](../packages/client-sdk/src/stores/documents/documentStore/sync/syncQueueMergePlan.ts) proves and plans only the first 256 queued rows (the front of the queue, sent first), whether or not they merge, so this bounds the proofs and export done while the SQL lock is held. | Rows past the bound are sent unmerged; a later pass inspects whatever is still queued. |
| Authorization paths per request | 64 ([`MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS`](../packages/validators/src/util/documentSyncLimits.ts)), each at most 100 deep, so 6,400 path refs (`MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS`) | Validators; derived from the structural limits so every valid link set stays syncable after later moves deepen its paths. | Refusal. |
| Content-key targets per document | 64 ([`MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS`](../packages/validators/src/util/documentSyncLimits.ts)) | API create and link validation; SDK link preflight in [`workflows/documents/linkSet/`](../packages/client-sdk/src/workflows/documents/linkSet/). | Refusal at link time, so no document can be created that does not fit the sync contract. |
| Response page | 48 MiB ([`MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES`](../packages/validators/src/util/documentSyncLimits.ts)), of which 16 MiB is envelope ([`MAX_DOCUMENT_SYNC_RESPONSE_ENVELOPE_BYTES`](../packages/validators/src/util/documentSyncLimits.ts)) | API. Sized so the page and its serialized copy both fit the [128 MB Workers isolate](./limits-soft.md#cloudflare-workers). A page is sized from stored byte lengths before it loads, so it holds at most the 32 MiB update share plus 64 entries' fixed-size fields. | Pagination. |
| Read-only document pull batch | 32 unique documents ([`MAX_DOCUMENT_PULL_BATCH_ITEMS`](../packages/validators/src/request/documentPullQuery.ts)), sharing one 16 MiB request ceiling (`MAX_DOCUMENT_SYNC_REQUEST_BYTES`), one 32 MiB update share ([`MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES`](../packages/validators/src/util/documentSyncLimits.ts)), and one 48 MiB response ceiling (`MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES`) | Validators bound `items` to 32 unique document ids; API: [`queryDocumentPulls.ts`](../packages/api/src/workflows/documents/mutations/queryDocumentPulls.ts) and [`documentUpdateBatchReads.ts`](../packages/api/src/documents/documentUpdateBatchReads.ts) deduct each admitted document's byte floors and serialized response from the shared batch budget before loading payloads. | Items past the shared batch byte budget (or whose `minLsn` lags while siblings are ready) return `{ deferred: true }`, and [`documentPullBatchCoalescer.ts`](../packages/api-client/src/client/documentPullBatchCoalescer.ts) pulls them singly on `POST /documents/:documentId/sync` with bounded 4-way fallback concurrency. |
| Updates per response page | 64 ([`MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES`](../packages/validators/src/util/documentSyncLimits.ts)); a request's `maxPageUpdates`, 1 to 64, lowers it but never raises it | Validators bound `maxPageUpdates`; API: [`workflows/documents/mutations/syncResponseUpdates.ts`](../packages/api/src/workflows/documents/mutations/syncResponseUpdates.ts) serves the smaller. The SDK asks for 1 while it [isolates](#loro-runtime) updates a death left unattributed. | Pagination via the pull cursor. |
| Pull cursor length | 512 ([`MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH`](../packages/validators/src/util/documentSyncLimits.ts)) | Validators. | Refusal. |
| Refused peers named per refusal | 64 (`MAX_DOCUMENT_PEER_FRONTIERS`, [`validators/src/response/documentSyncError.ts`](../packages/validators/src/response/documentSyncError.ts)) in the `peerFrontiers` of a 409 `document_sync_peer_owned` or `document_sync_dependency_uncommitted` | API: `judgeDocumentPeerSpans` in [`validators/src/documentPeerSpans.ts`](../packages/validators/src/documentPeerSpans.ts), called from [`documents/documentPeerOwners.ts`](../packages/api/src/documents/documentPeerOwners.ts), names the first 64 refused peers in canonical order, each with the frontier committed before the request; the response schema bounds the list. | Pagination. The client [recovers](./sync/peer-ownership.md#rebasing-onto-a-fresh-peer) on the named peers, by a rebase onto a fresh peer or a relay, and its retry draws a refusal naming the rest. |
| Span and peer-owner rows per insert statement | 8,192 (`DOCUMENT_PEER_ROWS_PER_INSERT`, [`api/src/documents/documentPeerRowChunks.ts`](../packages/api/src/documents/documentPeerRowChunks.ts)) | API: [`documents/documentUpdateSpans.ts`](../packages/api/src/documents/documentUpdateSpans.ts) inserts one span row per peer of each new update's declared span, and [`documents/documentPeerOwners.ts`](../packages/api/src/documents/documentPeerOwners.ts) one owner row per peer the write claims, in statements of at most this many rows inside the write's transaction. Postgres [binds at most 65,535 parameters](./limits-soft.md#postgres-and-hyperdrive) to one statement, and a span row binds five. | More statements in the same transaction; nothing is refused, so a write's rows are bounded only by its request body. |

## Loro runtime

These bounds are the SDK's own. They decide what a WebAssembly trap or a process
death while reading served updates with Loro counts toward, and how long the
[read windows](./glossary/sync.md#loro-read-window) that tell one from the other
wait. [Loro runtime failures](./sync/advisory-op-spans.md#loro-runtime-failures)
describes the windows.

A window's kind (`LoroWindowKind` in
[`loroWindowMachine.ts`](../packages/client-sdk/src/data/documents/shared/sync/loroWindowMachine.ts))
decides what a death inside it is charged to:

| Kind | Opened by | A death inside it | A window the process outlives |
| --- | --- | --- | --- |
| `read` | A sync pass, a container metadata pull, and a founding view. | Counts one attempt toward the update, when the window held it alone and was its lifetime's only open one. Otherwise it isolates the page's updates. | Clears the attempts earlier deaths counted toward the updates it read. |
| `history` | Each page of a [history verification](./developer/client-sdk/document-history.md#verifying-history). | Counts toward nothing: no attempt, no isolation. The next claim on the scope deletes the row. Its row never replaces the row another window of the lifetime holds on the scope, so a death beside a sync pass's window still isolates that page's updates. | Clears no attempt. Verification writes nothing but its window rows. |

A verification rebuilds a whole history for a viewer, so its death is
likeliest the rebuild's size, and a viewer must not cost an update. Its window
still follows the one rule every window shares: while it is open, no other
window of the lifetime counts a death. A scope already isolating suspects is not
read at all, and the verification ends `unsettled`.

No limit here bounds the time a reader spends importing one served update. The
sync request ceiling bounds the update's size, and the exactly pinned Loro
version imports one large text insert in bounded time: 512 KiB in under a
second, which the
[runtime contract](../packages/loro/src/runtimeContract.test.ts) checks. Loro
1.16.4 took time quadratic in the insert's size, about a minute for 2 MiB
([#3196](https://github.com/a2f0/tearleads/issues/3196)). Moving the pin
follows [dependency maintenance](./dependency-upgrades.md#current-constraints).

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Runtime attempts that void an update | 3 process lifetimes (`MAX_LORO_RUNTIME_ATTEMPTS`, [`data/documents/shared/sync/loroRuntimeFailureLedger.ts`](../packages/client-sdk/src/data/documents/shared/sync/loroRuntimeFailureLedger.ts)) | SDK: a process's first runtime failure while sync judges the update counts one attempt toward it, and so does a death in a read window that held the update alone, which the next lifetime claims ([`workflows/documents/sync/loroWindows.ts`](../packages/client-sdk/src/workflows/documents/sync/loroWindows.ts)). Attempts persist at stage `loro_runtime` in `document_void_updates`. | The update is a final void under that judge, reported, and never read again; a new judge (a decoder or void-rules change) judges it from zero. Below the limit it is unsettled: it holds every later update of its page, and in the same process it waits out a retry delay of one minute, doubling to an hour. |
| Updates per pull while isolating | 1 (`maxPageUpdates: 1`, from `loroIsolationPageLimit` in [`data/documents/shared/sync/loroWindowMachine.ts`](../packages/client-sdk/src/data/documents/shared/sync/loroWindowMachine.ts)) | SDK: after a death that names no single update, the document's sync and container-metadata pulls ask for one update a page ([`claimThenReadDocumentSyncPageLimit`](../packages/client-sdk/src/workflows/documents/sync/loroWindows.ts)), so a later death names one update. | Pagination. Sync keeps to one update a page until its pages have passed every suspect or a pull completes. |
| Window gate wait | 30 s (`GATE_WAIT_MS`, [`data/documents/shared/sync/loroLifetime.ts`](../packages/client-sdk/src/data/documents/shared/sync/loroLifetime.ts)) | SDK: a window isolating suspects waits to be its lifetime's only open one, and other windows wait while it reads ([`loroWindowGate.ts`](../packages/client-sdk/src/data/documents/shared/sync/loroWindowGate.ts)). | The window opens outside the gate. Opening beside another window stops every window of the lifetime counting a death, so the wait costs isolation progress, never accuracy. |
| Lifetime lock wait | 10 s ([`LOCK_WAIT_MS`](../packages/client-sdk/src/data/documents/shared/sync/loroLifetime.ts), `loroLifetime.ts`) | SDK: each lifetime holds a Web Lock named after it, so the next lifetime can tell a dead lifetime's windows from a live tab's. | The lifetime opens no read window for the rest of its life, as on a host without Web Locks, so its deaths count toward nothing. Sync still reads. |
| Restart drain wait | 10 s (`DRAIN_WAIT_MS`, [`loroRuntimeHealth.ts`](../packages/client-sdk/src/data/documents/shared/sync/loroRuntimeHealth.ts)) | SDK: [`prepareRuntimeRestart()`](../packages/client-sdk/src/workflows/documents/sync/runtimeRestart.ts) admits no new read window until the open ones close. | It resolves anyway. A window still open at the reload ends with the page hidden, so the next lifetime counts nothing for it. |
| Restart hold | 5 s (`RESTART_HOLD_MS`, [`loroWindowDrain.ts`](../packages/client-sdk/src/data/documents/shared/sync/loroWindowDrain.ts)) | SDK: after the drain the page still admits no window, so a reload that follows at once finds none open. A window asked for meanwhile waits, at most the gate's 30 s. | In a page its host kept, held windows open again and the runtime health returns to `restartRequired` ([runtime restart](./developer/client-sdk/runtime-behavior.md#runtime-restart)). |
| Text write diff | 100 ms for the character diff, then 100 ms for the line diff (`TEXT_DIFF_BUDGET_MS`, [`loro/src/textUpdate.ts`](../packages/loro/src/textUpdate.ts)) | SDK: `updateText`, which the document store's text write calls. Both diffs run in one synchronous WebAssembly call and take time quadratic in how much of the text differs: unbounded, replacing a 64 KB note with unrelated text took 8 s. | Never a refusal. The write is expressed more coarsely: by the lines that differ, then by replacing the whole text. A concurrent edit then merges with less of its surroundings ([text writes](../packages/loro/README.md#text-writes)). |
| Updates in a history one device verifies | 20,000 (`MAX_VERIFIED_HISTORY_UPDATES`, [`workflows/documents/history/documentHistoryRawPull.ts`](../packages/client-sdk/src/workflows/documents/history/documentHistoryRawPull.ts)), held equal to the attribution reader's `MAX_RANGES` | SDK: [`verifyDocumentHistory`](../packages/client-sdk/src/workflows/documents/history/documentHistoryVerification.ts) reads the count the first raw page reports (`pullPage.throughUpdateCount`), and counts the updates it is served, so a server that understates the count is bounded too. | The verification ends `unavailable` with reason `too_large`, before it imports anything of that page. Nothing is recorded, and sync, editing, and rotation are unaffected. The number is not measured: it bounds the pages a viewer asks for, not the memory a rebuild needs. |
| Scratch rebuild budget per sync page | 32 MiB (`MAX_SCRATCH_REBUILD_BYTES`, [`data/documents/shared/sync/documentSyncImportVerdicts.ts`](../packages/client-sdk/src/data/documents/shared/sync/documentSyncImportVerdicts.ts)) | SDK: caps scratch-document rebuild bytes after a void import mutates the scratch doc on an ordinary sync page. | Remaining updates on the page are deferred to a later pull rather than rebuilt in the same pass. |

## Edit attribution

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Compact attribution segments | 2,000 (`MAX_COMPACT_ATTRIBUTION_SEGMENTS`, [`api/src/workflows/documents/documentEditAttribution.ts`](../packages/api/src/workflows/documents/documentEditAttribution.ts)) | API: `GET /documents/{documentId}/attribution` merges adjacent ranges under one authority up to the limit. SDK: a device holding a void update of the document builds the list itself from the ranges without the void ones, to the same limit (`MAX_COMPACT_SEGMENTS`, [`workflows/container-contents/attribution/attributionVoids.ts`](../packages/client-sdk/src/workflows/container-contents/attribution/attributionVoids.ts)). | The list stops at the limit with `truncated: true`. Info then reports attribution as `truncated` and computes no blame, and row writers use no segments. |
| Attribution range page | 500 ranges; 100 when the request names no limit (`MAX_ATTRIBUTION_RANGE_LIMIT`, [`api/src/workflows/documents/documentEditAttributionPagination.ts`](../packages/api/src/workflows/documents/documentEditAttributionPagination.ts)) | Validators and API, for `GET /documents/{documentId}/attribution/ranges`. The SDK and the app page at 500 (`RANGE_PAGE_LIMIT`). | Refusal (400). |
| Ranges one reader pages through | 20,000 (`MAX_RANGES`, `attributionVoids.ts`) | SDK: building compact segments without void updates. App: the History panel's upload times read to the same bound ([`stores/documents/useDocumentAttributionRanges.ts`](../packages/app/src/stores/documents/useDocumentAttributionRanges.ts)). | The SDK stops paging and returns the segments built so far with `truncated: true`. The app reads the document as having no ranges, since part of the list would date a change from whichever uploads were on the pages read. |

## Database connections

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Worker request Postgres pool | 4 connections, 30 s idle timeout | [`packages/api/wrangler.jsonc`](../packages/api/wrangler.jsonc) and [`api-shared/src/adapters/postgresConfig.ts`](../packages/api-shared/src/adapters/postgresConfig.ts); the pool closes when the request finishes. Connections use the Hyperdrive binding. | Wait for a free client; connection acquisition times out after 5 s. |
| Hyperdrive origin connections | [Soft limit](./limits-soft.md#postgres-and-hyperdrive) of 20 per tier | `terraform/stacks/<tier>/postgres/hyperdrive.tf`; TLS connections use the runtime login through PlanetScale PgBouncer on port 6432. | Hyperdrive queues connection acquisition within its service limits. |
| Hyperdrive query cache | Disabled | Terraform `caching.disabled = true`. Sync cursors, access epochs, and session revocation require fresh reads after writes. | Every query reaches the database. |
| SQLite worker transaction lease wait | 5 s | `TRANSACTION_LEASE_WAIT_MS` in [`transactionLeaseMachine.ts`](../packages/sqlite-worker/src/transactionLeaseMachine.ts) (`@tearleads/sqlite-worker`, the default web worker; native Rust SQLite and the opt-in co-located browser Rust engine worker do not use `TransactionLease`); a statement waits while another tab's connection holds a transaction on the same database. | The statement is refused unrun with [`DATABASE_TRANSACTION_BUSY_MESSAGE`](../packages/sqlite-worker/src/types.ts); callers retry it. |
| SQLite worker transaction lease idle | 3 s | [`TRANSACTION_LEASE_IDLE_MS`](../packages/sqlite-worker/src/transactionLeaseMachine.ts) in the same file; counted from the later of the holder's last statement arriving and settling, and enforced once another connection's statement waits. | The holder's transaction is rolled back, at once if it was already idle that long, and its connection retired; its client fails as lost and the host reopens it. |
| Native SQLite in-memory connections | 16 (`MAX_MEMORY_CONNECTIONS`) | Electrobun [`nativeSqliteManager.ts`](../packages/app-electrobun/src/nativeSqliteManager.ts), Capacitor Android [`TearleadsNativeSqliteManager.kt`](../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsNativeSqliteManager.kt), and Capacitor iOS [`TearleadsNativeSqliteManager.swift`](../packages/app-capacitor/ios/App/TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeSqliteManager.swift). | Capacitor refuses until an existing in-memory connection closes; Electrobun silently evicts and closes the oldest in-memory connection. |

[Hyperdrive](./developer/infrastructure.md#infrastructure-lifecycle) holds
origin connections across requests; Worker sockets remain request-scoped.
`POSTGRES_POOL_MAX_USES=1` only retires clients in the fallback pool used by
Durable Object timers; request pools reuse clients until the request ends. The
migration login connects directly from the deploy host and is never bound to
the Worker. The Worker carries an `aws:us-east-1` placement hint.

## Blobs

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Request body on the unauthenticated surface (`/`, `/auth/*`, `/billing/*`) | 2 MiB (`MAX_UNAUTHENTICATED_REQUEST_BYTES`, [`packages/api/src/worker/requestBody.ts`](../packages/api/src/worker/requestBody.ts)) | The Worker entry, before any route runs; every session route keeps the ceiling below, since container rotations and document payloads legitimately carry megabytes of keyrings and updates. | Refusal. Bounds what a client without a session can make the isolate buffer or parse. |
| Request memory per isolate | 96 MiB across concurrent requests (`BODY_ADMISSION_BYTES`, [`packages/api/src/worker/bodyAdmission.ts`](../packages/api/src/worker/bodyAdmission.ts)) | Before reading a body or opening a database pool, the Worker reserves the declared length (or route ceiling when undeclared), plus a 48 MiB response page only for document sync POSTs. Syncs run one at a time per isolate. Reservations last through route/response cleanup; preflights reserve no sync page. | Wait in a queue of at most 32 requests for up to 30 seconds, then return 503 (`Server busy, please retry`) with `Retry-After: 1`. Requests of at most 2 MiB can use spare capacity ahead of queued syncs. |
| Request body and multipart part | 32 MiB ([`MAX_MULTIPART_BLOB_PART_BYTES`](../packages/validators/src/util/blob.ts), [`MAX_UPLOAD_PART_BYTES`](../packages/api/src/adapters/blobObjectStore.ts)) | Signed upload authorization and the client enforce the part ceiling. S3/R2 and the local S3 loopback server receive parts directly; the bound keeps client hashing, [native bridges](./limits-soft.md#mobile-and-desktop-shells), and Worker/Bun request ceilings bounded. | Refusal. This is the route ceiling every other request-size limit sits under. |
| Chunk size | 5 MiB, fixed (`BLOB_CHUNK_SIZE_BYTES`, [`crypto/src/envelopes/blobEnvelopeV2.ts`](../packages/crypto/src/envelopes/blobEnvelopeV2.ts)) | Crypto envelope format. | Not a tunable. |
| Chunks per blob | 10,000 ([`MAX_BLOB_CHUNK_COUNT`](../packages/crypto/src/envelopes/blobEnvelopeV2.ts)): ~48.8 GiB plaintext, 52,429,025,563 encrypted bytes ([`MAX_BLOB_ENCRYPTED_BYTES`](../packages/validators/src/util/blob.ts)) | Crypto parser, SDK [`multipartUpload.ts`](../packages/client-sdk/src/workflows/blobs/upload/multipartUpload.ts), API validator ([`request/blob.ts`](../packages/validators/src/request/blob.ts)), and PostgreSQL `bigint` checks on `blob_stages`, `blobs`, and `blob_audit_objects`. | Refusal (400 at stage initiation). |
| Envelope header | 64 KiB (`MAX_BLOB_ENVELOPE_HEADER_BYTES`, [`crypto/src/envelopes/blobEnvelopeReader.ts`](../packages/crypto/src/envelopes/blobEnvelopeReader.ts)) | Crypto reader, before parsing. | Refusal. |
| Recoverable detached attachment page | 100 rows per page (`MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS_PAGE_SIZE`, [`validators/src/operation/recoverableAttachments.ts`](../packages/validators/src/operation/recoverableAttachments.ts)); SDK walks up to 50 pages (5,000 rows) per slot | API `GET /documents/{documentId}/attachments/recoverable` with `slotId`, `afterBindingId`, `beforeDetachedAt`, and `limit` (1-100), ordered newest detachment first. | Pagination; invalid `limit` returns 400. |
| OPFS SAHPool blob record key and payload | 1,024 UTF-8 bytes (`MAX_KEY_BYTES`), 256 MiB value ([`MAX_BLOB_BYTES`](../packages/client-sdk/src/sqlite/engine-worker/opfsSahPoolBlobFrame.ts)) | Co-located browser Rust engine worker's `TLB2` dual-pack store (`opfsSahPoolBlobFrame.ts`). | Refusal before writing to the pack file. |
| Native disk blob store reads and uploads | 16 concurrent uploads (`MAX_ACTIVE_UPLOADS`), 16 MiB single read (`MAX_NATIVE_BLOB_READ_BYTES` on Electrobun, `MAX_READ_BYTES` on Android, `maxReadBytes` on iOS), 512 MiB upload (`DEFAULT_MAX_UPLOAD_BYTES`), 5 min upload idle timeout (`DEFAULT_UPLOAD_IDLE_TIMEOUT_MS`) | Electrobun [`nativeBlobManager.ts`](../packages/app-electrobun/src/nativeBlobManager.ts), Capacitor Android [`TearleadsNativeBlobStore.kt`](../packages/app-capacitor/android/app/src/main/java/com/tearleads/app/TearleadsNativeBlobStore.kt), and Capacitor iOS [`TearleadsNativeBlobStore.swift`](../packages/app-capacitor/ios/App/TearleadsEngineState/Sources/TearleadsEngineState/TearleadsNativeBlobStore.swift). | Refusal or automatic cleanup of stalled staging uploads; larger reads use chunked reads. |

## Local backups

See [backup-and-restore.md](./backup-and-restore.md) for the `.tbu` v19 binary
container format.

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Backup KDF iterations | 1,000 to 2,000,000 ([`BACKUP_KDF_MIN_ITERATIONS`](../packages/client-sdk/src/data/backup/backupConstants.ts), [`BACKUP_KDF_MAX_ITERATIONS`](../packages/client-sdk/src/data/backup/backupConstants.ts); default 600,000) | Rust [`tearleads-client/src/backup/header.rs`](../packages/core/crates/tearleads-client/src/backup/header.rs), called by the SDK through [`backupFileHeader.ts`](../packages/client-sdk/src/data/backup/backupFileHeader.ts) when encoding or parsing the 56-byte file header. | Refusal before key derivation. |
| Backup decompressed chunk | 32 MiB ([`MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES`](../packages/client-sdk/src/data/backup/backupConstants.ts)) | SDK stream encoder/decoder and `tearleads-engine` backup codec; also bounds any single JSON-encoded SQLite table row. | Refusal before allocating unbounded decompression output. |
| In-memory Rust/WASM backup archive | 256 MiB (`MAX_ARCHIVE_BYTES` in [`cmd_backup.rs`](../packages/core/crates/tearleads-cli/src/cmd_backup.rs), `MAX_BACKUP_ARCHIVE_BYTES` in [`commands_backup.rs`](../packages/core/crates/tearleads-engine-wasm/src/commands_backup.rs)) | Standalone Rust `tearleads-cli` and `tearleads-engine-wasm` (browser SDK and TypeScript `@tearleads/cli` stream chunk by chunk). | Refusal before writing or returning the archive. |

## Realtime

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| WebSocket client message | 1,000,000 bytes (`MAX_WS_CLIENT_MESSAGE_BYTES`, [`validators/src/realtime/wsClientDeclarations.ts`](../packages/validators/src/realtime/wsClientDeclarations.ts)) | Transport payload bound and a pre-parse length check. | Refusal before JSON parsing. |
| Pending frames per socket | 32 frames or 4,000,000 bytes (`DEFAULT_SOCKET_QUEUE_LIMITS`, [`packages/api/src/worker/socketQueue.ts`](../packages/api/src/worker/socketQueue.ts)) | The realtime hub queues each socket's frames behind its authorization. | The socket closes with 1013 and its queue is discarded. |
| Pending bytes per hub | 32 MiB across every socket (`HUB_QUEUE_BUDGET_BYTES`, [`packages/api/src/worker/hubConnections.ts`](../packages/api/src/worker/hubConnections.ts)) | The hub's shared queue budget, so many flooding sockets cannot exhaust its isolate. | The socket that would overrun the budget closes with 1013; the others continue. |
| Sockets per session | 8 ([`MAX_SOCKETS_PER_SESSION`](../packages/api/src/worker/realtimeHubObject.ts)) | The hub counts open sockets per session at upgrade. | Refusal with 429 until one closes. |
| Interest container ids per declaration | 256 ([`MAX_WS_INTEREST_CONTAINER_IDS`](../packages/validators/src/realtime/wsClientDeclarations.ts)) | Validators. | Refusal. Clients declare subtree roots only; interest is an invalidation subscription, not an authorization grant. |
| Installed interest roots per socket | 256 (`MAX_INSTALLED_CONTAINER_IDS`, [`packages/api/src/realtime/containerInterestAuthorization.ts`](../packages/api/src/realtime/containerInterestAuthorization.ts)) | Gateway authorizer across `replace` and `add` frames. | Excess roots are refused and omitted from `known_containers_ack`. |
| Pending container ids per socket | 512 (`MAX_PENDING_CONTAINER_IDS`, [`packages/api/src/realtime/containerInterestAuthorization.ts`](../packages/api/src/realtime/containerInterestAuthorization.ts)) | Gateway authorizer queue. | The socket closes with 1013 and pending work is discarded. |
| Path containers per authorization pass | 1,024 ([`MAX_PATH_CONTAINERS_PER_AUTHORIZATION`](../packages/api/src/realtime/containerInterestTypes.ts), [`packages/api/src/realtime/containerInterestAccess.ts`](../packages/api/src/realtime/containerInterestAccess.ts)) | Gateway access pre-check on `SUM(depth + 1)` in declaration order, within a flat 10 s authorization deadline. | Excess roots are refused without loading their manifests. |

## Principals

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Principal state version | Positive exact JavaScript integer, through `Number.MAX_SAFE_INTEGER` (9,007,199,254,740,991) | Request/response validators; crypto [`principalState.ts`](../packages/crypto/src/principalState/principalState.ts); PostgreSQL `bigint` and SQLite `INTEGER`, with range checks on state/head projection columns. | Representation/overflow refusal only; there is no lifetime history budget. Cold verification walks the complete chain. |
| Principal key epoch | Positive exact JavaScript integer through `Number.MAX_SAFE_INTEGER`; genesis 1, rotation advances exactly one | Crypto, wire schemas, SDK records, and range-checked PostgreSQL `bigint` / SQLite `INTEGER` columns for states, member envelopes, verified progress and manifest heads. | Invalid epochs and jumps are refused before commit; unchanged keys retain their epoch. |
| Principal crypto history page | 128 entries, 128 signer keys, 129 external-authority states; 128 retained reference requests per verifier (`PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT`, [`crypto/src/keying/principalPolicyHistory/principalPolicyHistoryTypes.ts`](../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryTypes.ts)) | [`principalPolicyHistoryPage.ts`](../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryPage.ts), [`principalPolicyHistoryChecks.ts`](../packages/crypto/src/keying/principalPolicyHistory/principalPolicyHistoryChecks.ts) | Split work across pages/verifiers. This component does not bound individual projection bytes; see [the verifier contract](principals/principal-history-pages.md). |
| Principal GET history page | 32 historical entries ([`PRINCIPAL_POLICY_HISTORY_PAGE_LIMIT`](../packages/validators/src/util/principalHistoryWire.ts)) plus the pinned head's current artifacts | Response validators and API [`principalPolicyPage.ts`](../packages/api/src/workflows/principals/principalPolicyPage.ts). | Continue with the same head hash and returned cursor. This bounds history depth per response, not projection bytes or total SDK memory; see [the transport contract](principals/principal-history-transport.md). |

Cold verification still grows with total signed history, across resumable
requests. Preparation runs outside the final mutation transaction; each final
commit rechecks current authorization and exact
[heads](./glossary/sync.md#head). The [HTTP acceptance
evidence](principals/principal-history-acceptance.md) exercises revocation and
cold historical decryption through version 16,385 with a 15-second deadline per
response, on SQLite and networked PostgreSQL. Those fixed-cardinality tests do
not bound arbitrary [policy](./glossary/principals.md#principal-policy-state)
size or aggregate load across API replicas.

## User device chains

See [user-device-state.md](./developer/user-device-state.md) for the signed
device-chain format, enrollment, and recovery flow.

| Limit | Value | Where enforced | Past the limit |
| --- | --- | --- | --- |
| Active devices per user | 32 ([`MAX_USER_DEVICES`](../packages/validators/src/util/userDeviceStateWire.ts)) | Validators: [`SignedUserDeviceStateSchema`](../packages/validators/src/userDeviceStateSchemas.ts). Crypto: [`userDeviceState.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceState.ts). | Refusal (400). Remove an inactive device before pairing another. |
| Device chain lifetime states | 8,192 total ([`MAX_USER_DEVICE_STATE_VERSION`](../packages/validators/src/util/userDeviceStateWire.ts)); 7,168 device-signed ([`MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION`](../packages/validators/src/util/userDeviceStateWire.ts)), reserving 1,024 versions exclusively for root-signed recovery | Validators bound the wire ceiling to 8,192. Crypto: [`userDeviceState.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceState.ts) and [`userDeviceStateTransition.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceStateTransition.ts) refuse device-signed states past 7,168 as `unauthorized` (`device_cap_requires_root`) and all states past 8,192 as `invalid_shape`. SDK: [`deviceMutationSigner.ts`](../packages/client-sdk/src/client/session/deviceMutationSigner.ts). | Past 7,168, device-signed commits return 403 (`user_device_state_unauthorized`) and seedless SDK calls return `unavailable`, while root-signed recovery continues through 8,192. Active devices keep signing in and syncing. Past 8,192, all commits return 400; history-preserving compaction is tracked in [#3621](https://github.com/a2f0/tearleads/issues/3621). |
| Lifetime devices per chain | 1,024 total ([`MAX_USER_LIFETIME_DEVICES`](../packages/validators/src/util/userDeviceStateWire.ts)); 896 device-signed ([`MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES`](../packages/validators/src/util/userDeviceStateWire.ts)), reserving 128 lifetime devices exclusively for root-signed recovery | Crypto: [`userDeviceStateTransition.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceStateTransition.ts) enforces both ceilings when adding devices; removals and renames that add no device remain device-signable while version and key epoch stay below their device-signed caps. SDK: [`deviceMutationSigner.ts`](../packages/client-sdk/src/client/session/deviceMutationSigner.ts). | Past 896, device-signed additions return 403 (`user_device_state_unauthorized`) while root-signed recovery continues through 1,024. Past 1,024, all additions return 400 (`device_lifetime_limit`). |
| User key epochs | 4,096 total ([`MAX_USER_KEY_EPOCH`](../packages/validators/src/util/userDeviceStateWire.ts)); 3,584 device-signed ([`MAX_DEVICE_SIGNED_USER_KEY_EPOCH`](../packages/validators/src/util/userDeviceStateWire.ts)), reserving 512 epochs exclusively for root-signed recovery | Validators bound `keyEpoch` and `SealedUserKeyringSchema` to 4,096. Crypto: [`userDeviceState.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceState.ts), [`userDeviceStateTransition.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceStateTransition.ts), and [`userKeyring.ts`](../packages/crypto/src/keying/userDeviceState/userKeyring.ts). SDK: [`deviceMutationSigner.ts`](../packages/client-sdk/src/client/session/deviceMutationSigner.ts). | Past 3,584, all device-signed states (including pairings, renames, rotations, and removals) return 403 (`user_device_state_unauthorized`) while root-signed recovery continues through 4,096. Past 4,096, all rotations return 400. |
| Device label | 128 UTF-8 bytes before sealing ([`MAX_USER_DEVICE_LABEL_BYTES`](../packages/validators/src/util/userDeviceStateWire.ts)) | Validators, crypto [`userDeviceLabel.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceLabel.ts), and SDK [`deviceRename.ts`](../packages/client-sdk/src/client/session/deviceRename.ts). | Refusal (400; SDK returns `unavailable` before signing). |
| Device descriptor | 128 UTF-8 bytes of canonical JSON before sealing ([`MAX_USER_DEVICE_DESCRIPTOR_BYTES`](../packages/validators/src/util/userDeviceStateWire.ts)), with an operating system name of at most 64 ([`MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES`](../packages/validators/src/util/userDeviceStateWire.ts)) | Validators bound the sealed entry and the pairing request's `sealedDescriptor`; crypto [`userDeviceDescriptor.ts`](../packages/crypto/src/keying/userDeviceState/userDeviceDescriptor.ts); SDK [`deviceDescriptorInput.ts`](../packages/client-sdk/src/client/session/deviceDescriptorInput.ts). | Refusal (400; SDK returns `unavailable` before signing or creating a pairing). |
| Device chain page | 64 links ([`USER_DEVICE_CHAIN_PAGE_LIMIT`](../packages/validators/src/util/userDeviceStateWire.ts)) | API: `GET /auth/device-states/{userId}` ([`services/auth/userDeviceState.ts`](../packages/api/src/services/auth/userDeviceState.ts)); SDK readers bound a chain fetch to 256 pages (`MAX_CHAIN_PAGES`). | Pagination via `afterVersion`. |
| Device-state commit rate limit | 30 requests per 60 s per lane ([`USER_DEVICE_STATE_COMMIT_RATE_LIMIT_MAX_REQUESTS`](../packages/api/src/services/auth/userDeviceState.ts)) | API: `PUT /auth/device-state` ([`services/auth/userDeviceState.ts`](../packages/api/src/services/auth/userDeviceState.ts)), counted atomically via `KeyValueStore.incrementWindow`. Each device session gets its own per-device bucket (`user-device-state:rate:device:<userId>:<sessionDeviceId>`), root-session (`deviceId === null`) root-signed commits use `user-device-state:rate:root:<userId>`, and device-signed commits on a root session share `user-device-state:rate:device-via-root:<userId>`. | Refusal with 429 until the 60 s window resets. A compromised device exhausting its own bucket cannot rate-limit-starve either an honest active device revoking it or a root-session recovery commit. |
| Device pairing rendezvous creation rate limit | 30 requests per 60 s per client IP ([`DEVICE_PAIRING_RATE_LIMIT_MAX_REQUESTS`](../packages/api/src/services/auth/devicePairing.ts)) | API: `POST /auth/device-pairing` ([`services/auth/devicePairing.ts`](../packages/api/src/services/auth/devicePairing.ts)), counted atomically via `KeyValueStore.incrementWindow`; unattributed requests share a fail-closed fallback bucket. | Refusal with 429 until the 60 s window resets. |

## Limits that trade write liveness

The no-bricked-device invariant says no device may be unable to read or write
because another device must write first. **Under an honest server, no
write-liveness exceptions remain.** No limit above makes a reader or writer
wait on another device: a reader resolves a retired parent pin through retained
history, and an update the reader's own Loro runtime cannot read holds back
later updates only until the reader's own retries and restarts settle it
([runtime attempts](#loro-runtime)).

Against an honest server, the invariant holds across every mechanism in the
protocol:

- **Carried descendant rekeys.** Every reachable organization tree fits the
  carried-rekey bound structurally. For single-path carried descendant rekeys,
  [InaccessibleIntermediateRepair.md](../formal/tla/container-keying/InaccessibleIntermediateRepair.md)
  proves the writer is eventually unblocked with fairness only on its own step.
  Its `rotation-without-descendant-repairs-bricks-leaf-writer` negative control
  models a buggy or dishonest server committing a rotation without its carried
  repairs, violating liveness.
- **Cross-boundary ML-KEM multi-linking.** For cross-boundary multi-linked
  documents, authorized writers wrap content keys under each co-linked
  container's verified ML-KEM-1024 public key (`linkedContainerPublicPaths`,
  served only to authorized writers with signed public manifests and zero
  secret KEKs or cleartext metadata; tested in `crossBoundaryMultiLink.test.ts`
  and `linkedContainerPublicPaths.test.ts`).
- **Document peer ownership.** Modeled in
  [PeerOwnership.md](../formal/tla/document-sync/PeerOwnership.md), where write
  liveness holds unconditionally: after a personal-organization billing purge,
  re-invited non-owner members receive recreated folders as fresh shares under
  newly derived ids instead of rebinding pre-purge local copies.
- **Baseline-free DEK-keyring content-key rotation.** Content-key rotations
  seal historical DEKs in a fixed-width `sealedKeyring` with write-once
  `predecessorBridge`s and cross-epoch wrap backstops
  ([DocumentKeyringReachability.md](../formal/tla/document-sync/DocumentKeyringReachability.md)).
  No rotation baseline, staging upload, or history-size bound ever blocks an
  unlink, rotation, or stale-bundle heal.

See [NoBrickedDevice.md](../formal/tla/container-keying/NoBrickedDevice.md) for
the invariant and
[client-sdk.md](./developer/client-sdk/public-api.md#public-api-entry-points)
for how the SDK surfaces sync state.
