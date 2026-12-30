# Sync Engine Edge Cases: Isolation Model And Queue Statuses

Part of [sync engine edge cases](../edge-cases.md).

## The failure-isolation model

The engine is one pump per domain scope. The structural `container-contents`
lane ([container](../../glossary/access.md#container) creates and moves, metadata,
and [document](../../glossary/content.md#document) moves) runs alone and drains
first; then up to four document-phase lanes — `documents:${localId}` (one per
registered document store) plus `reconciliation:documents` — run concurrently
(see [client sync ordering](../client-sync-ordering.md)). Observational `blob`
upload rows also appear in sync snapshots but are not pump-driven. The pump's
blast-radius rules:

| Failure | Blast radius |
| --- | --- |
| A lane's run throws | Confined to that lane: error count and last error recorded, `requested` flag preserved, pump moves on. Repeated identical diagnostic failure reports deduplicate per lane for the session (error count and last error still update on each failure). Other document-phase lanes are unaffected; a failed structural lane that still has a pending request retains the structural phase barrier during its 1s backoff, blocking document-phase lanes until it drains. |
| A lane throws and immediately re-arms itself | Throttled to one run per second (`1,000ms` backoff). |
| A lane hangs | Abandoned by a 120s watchdog; the queue and structural phase barrier are freed while same-lane overlap remains prevented, and the verdict is corrected if the run settles late. |
| Database torn down mid-run | Recorded as a successful no-op; the lane re-runs when the database is ready. |
| Busy SQLite contention (cross-tab transaction lease refusal) | Classified separately from unavailable and failed: does not increment error count or report diagnostics, clears `lastError`, automatically re-requests the lane, and enters the `1,000ms` backoff (holding the structural barrier for structural lanes). `reconciliation:documents` re-queues busy containers on a `1,000ms` backoff without spending per-force automatic retry budgets; document helpers run up to 5 attempts (`100ms` pause) and busy local writes schedule a silent `1,000ms` requeue. |
| A 403/404/409 on one document's submit (or an inaccessible ancestor/re-wrap KEK) | Not a lane failure at all: classified in-pass into a typed [`SyncRefusalCode`](#typed-sync-refusal-taxonomy), recorded in the document row's durable `sync_failure_code` / `sync_failure_message` / `sync_failure_attempted_at` columns (or `local_intents.failure_code`), and surfaced as the write queue's `error` status. Other documents keep syncing. |
| A served update whose payload is not its signed span, that this SDK's decoder cannot read, or whose dependencies no earlier update carries | Not a failure: that one update is a [void update](../../glossary/content.md#void-update). It is recorded in `document_void_updates` and reported once (`Documents: sync update voided`), and every other update applies. The [processed cursor](../../glossary/sync.md#processed-cursor) stops the server serving it again; a newer decoder judges it again. |
| A served page that carries operations under the peer this device writes the document with, past the ones the device holds | Only another holder of that peer commits these: a modified client signed in as the same user, a recreating owner after a billing purge ([residuals](../peer-ownership.md#residuals)), or the device's own operations returning to a copy that lost them. The document store applies the page behind every queued local write and holds the write queue until the page is live ([`document_pull.rs`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull.rs)), so no edit reuses the page's operation ids between the save and the live import, which Loro would refuse. An edit that ran first fails the page before its save, and the next judgement voids the colliding update with a [preemption notice](../peer-ownership.md#preemption-notices). Container metadata edits and syncs on detached copies, so it has no queue to hold: its writer-peer machine (`metadataWriterPeerMachine.ts`) decides in the same synchronous step as the pass's import. When this device wrote an edit the pass's copy lacks, the pass imports and saves nothing of the page and is deferred with a log line; the pass that edit schedules judges the page against a copy that holds the edit and voids the colliding update, with no preemption notice, because the judged copy is not on the writer peer. Otherwise the pass imports the page and the peer ends past it from then on, so an edit whose copy lacks the page writes under a fresh peer, and both land. An edit whose save failed after it was written never reaches the live metadata, so such a page stays deferred for that container until the runtime ends. |
| A served update the Loro runtime fails on (a WebAssembly trap or exhausted memory) | Not a failure, but not yet a void: the update is [unsettled](../advisory-op-spans.md#loro-runtime-failures). The pass applies what came before it, holds it and the rest of that document's page, records no cursor, and leaves the remote-update signal pending, so a later pull judges it again. It is void once three process lifetimes have each failed it. |
| A served update whose import kills the process (an out-of-memory crash, or a renderer crash) | The page's [read window](../../glossary/sync.md#loro-read-window) outlives the process. The next lifetime counts an attempt toward the update when the window held it alone and was that lifetime's only open window, and otherwise pulls that document one update a page until it has passed the window's updates. A lifetime that ended while the app was hidden counts nothing, and neither does one on a host that cannot keep the markers that tell a close from a death. Container metadata and a founding view read in windows of their own; a window the process outlives clears the attempts of the updates it read. A [history verification](../../developer/client-sdk/document-history.md#verifying-history) reads in windows of its own that are the exception to both: a death in one counts toward nothing and isolates nothing, and it clears no attempt. |
| Offline / signed out / no keypair | Each lane's run body returns early as a successful no-op; recovery is edge-triggered when the prerequisite returns. |
| A document's updates were encrypted under older container KEK or content-key epochs | Not a failure: the projection's sealed container KEK keyring and document DEK `sealedKeyring` recover retained historical epochs in O(1), old update epochs decrypt through them, and the document rematerializes cold. A keyring that fails verification parks only reads needing those epochs ([`projections_logs.rs`](../../../packages/core/crates/tearleads-engine/src/sync/proj/projections_logs.rs)); current-epoch reads continue and the bridge logs (`GET /containers/:id/kek-log` and `GET /documents/:id/dek-log`) remain the rebuild paths. |
| The whole engine | Stops only on teardown (app close, `dispose()`, database switch, identity switch, or session boundary such as sign-out or organization switch). There is no global failure state. |

Retry is mostly event-driven: a parked failure waits for a keystroke, a remote
WebSocket event, startup priming, reconnect, session verification, the billing
recovery signal, the Sync Status tray's "Sync now", Explorer's Outgoing /
Incoming / Sync Lanes Refresh, the write queue's "Retry sync" action, or (for
refused document writes) the org-access-restored signal, which is gated on
recorded failure evidence. A folder move the server refused has
[wakes of its own](#waking-a-refused-move). An app restart re-attempts everything
retriable. Bounded timers also run alongside
those triggers, including the `1,000ms` cooldown on failed lane re-arms and busy
SQLite refusals, accepted-move settlement retries, attachment-byte reclaim
deferral, and the `60,000ms` unacknowledged HTTP catch-up timer
([`sync_unacknowledged_catch_up.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_unacknowledged_catch_up.rs);
dedicated `dormant_metadata_sweep_requests` retry disposition is tracked in
[#4687](https://github.com/a2f0/tearleads/issues/4687)).

## Queue statuses

The SDK write queue exposes two operation statuses (`pending`, `blocked`) and
three item-level rollup statuses (`pending`, `blocked`, `error`). Explorer's
**Outgoing** tab renders `pending` as **Queued**, `blocked` as **Blocked**, and
`error` as **Error**.

`pending` — attempted on the next relevant lane pass. May carry a `lastError`
note from the previous attempt (renders as `error` at the item level).

`blocked` — the item cannot proceed for a named structural or hold reason.
Three durable `local_intents` states project to `blocked` in the write queue,
with different replay rules:

- **Structural `blocked`** (missing local document or missing destination
  container): replays on every structural pass like `pending`; the status is a
  diagnosis, not a verdict. A still-blocked intent re-records its reason
  without counting as lane progress, so it cannot hot-loop the pump.
- **Move `unavailable`** (destination container proven deleted on the server
  via coded `404 container_not_found`): excluded from routine structural
  replays and startup sync work until a tombstone cascade retargets it or the
  user re-enqueues the move (row 7).
- **Container create holds (`hold_kind`)**: `awaiting_parent_listing` waits for
  a parent listing whose `checked_at` reaches the hold timestamp (row 24);
  `slot_taken` (row 24, cleared only if a completed parent listing shows no
  synced twin) and `path_too_deep` (row 28) are parked and do not re-post on
  routine passes.

A `pending` move that was refused and is tried again has a `failure_code` and is
projected as `blocked` too. It is tried again with a pause of its own, and other
changes go first (row 38).

`error` (item-level rollup) — some operation has a recorded `lastError` or
durable document failure row. `blocked` outranks `error` in the rollup.

`denied` (internal move `sync_status`) — parked after a `403` permission denial,
or after the verified folders showed that the user may not make the move (row
7). Excluded from routine structural replays; the write queue shows it as
`blocked` with its reason.

### Waking a refused move

A refused folder move goes back to `pending` for one more try on each of these:

- **The access returns.** A folder listing, verified restoration, or warm root
  membership sweep gives the user `admin` on the folder and write access on its
  destination, where they lacked one of them before. Repeating the same levels
  wakes nothing.
- **"Retry sync" on that item.** Clears any retry backoff for that item while
  other refused moves stay parked.
- **An app launch or a sign-in.** A renewed session is neither.

Nothing else wakes a move refused for its access, except an unsigned listing
reporting the folder under a different parent, which wakes one verified
projection check (never cancelling on an unsigned listing). A move refused
because the organization requires two-factor authentication
(`two_factor_required`) also goes back on every new session, a renewed one
included, and on "Sync now". The engine cannot tell whether a session has passed
the second factor, so it tries.

A woken move keeps its refusal code under an explicit `woken_refused_move` hold
until it settles, so the write queue goes on showing it without colliding with
moves put aside on backoff. It is written afresh from newly fetched folders,
never from copies held since the refusal. A second refusal parks it again (and
a permission refusal overwrites any stale refusal code with
`move_access_denied`), so a move that is refused every time adds no requests to
an idle sync.

The newest intention wins. Moving the folder again replaces the refused move.
When the verified folder fetched for a retry shows the folder moved elsewhere
since, the older move is dropped unsent and the folder is placed under its
verified parent (crawling if that parent is not held locally yet). Unsigned
discovery tombstones never delete queued moves (`LocalWorkSurvives`): if the
folder or its destination cannot be reached, the move stays parked with its
reason.

A refused document move has no wake yet, and stays parked until the user moves
the document again or cancels the move.

## Typed sync refusal taxonomy

Durable sync refusals persist a closed 30-code `SyncRefusalCode` (in
`documents.sync_failure_code`, `local_intents.failure_code`, and device-local
`local_sync_notices`) mapped to a 5-category `SyncAttentionCategory` rollup,
owned by Rust [`attention.rs`](../../../packages/core/crates/tearleads-client/src/sync/attention.rs)
and surfaced in TypeScript via
[`syncAttention.ts`](../../../packages/client-sdk/src/data/sync/syncAttention.ts):

| Category (precedence rank) | Wire string | `SyncRefusalCode` values |
| --- | --- | --- |
| `SyncProblem` (0 — highest) | `sync-problem` | `rekey_attempts_exhausted`, `peer_ownership_terminal`, `ancestor_repair_inaccessible`, `revalidation_refused`, `incoming_update_quarantined`, `foreign_container_create`, `foreign_document_create`, `folder_place_changed`, `folder_role_refuted`, `attachment_upload_failed`, `blob_bytes_missing`, `remote_not_found_uncoded`, `server_rejected` |
| `AccessLost` (1) | `access-lost` | `write_access_denied`, `move_access_denied`, `missing_local_container`, `move_partially_applied`, `remotely_purged` |
| `LimitExceeded` (2) | `limit-exceeded` | `request_too_large`, `path_too_deep`, `carried_rekey_limit_reached`, `destination_deleted`, `key_epoch_limit`, `container_cycle` |
| `Waiting` (3) | `waiting` | `awaiting_parent_listing`, `slot_taken`, `parent_not_synced`, `folder_move_refused`, `billing_paused`, `two_factor_required` |
| `Lifecycle` (4 — lowest) | `lifecycle` | Informational lifecycle state (not emitted by `SyncRefusalCode::category`) |

`folder_move_refused` is the one code that is never stored: the pending-writes
query gives it to writes below a folder whose move was refused, and to changes
that put a note or folder there, so it ends when that move is cancelled or settled.

A code always means that something refused the work. A request that never got an
answer has no code: the
[engine](../rust-sync-engine-and-simulator.md#tearleads-enginesyncsyncengine)
retries it and reports no attention.

When an item or organization holds multiple refusals, the lowest numeric
precedence rank wins (`SyncProblem < AccessLost < LimitExceeded < Waiting <
Lifecycle`), preserving first-seen order on ties.
