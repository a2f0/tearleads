# Advisory Op Spans

Each [encrypted document update](../glossary/content.md#loro-update) declares, in
visible [version-vector](../glossary/content.md#version-vector) spans its writer
signs, the operations it carries. The server indexes and filters pulls by those
spans (see [the Loro sync protocol](./loro-e2ee-sync-protocol/protocol-and-planes.md#protocol-shape)),
but only a reader can check them against the payload. This page describes what
readers and the server do when a span is false (#3135).

## What the Server Checks

The server refuses (400) a span that is empty or inverted, an encrypted
envelope whose record id, content-key epoch, metadata hash, or nonce domain
differs from its signed write header, and an envelope that does not name its
epoch's [content-key commitment](../glossary/keys.md#content-key-commitment). No
honest client sends any of them. It stores any other span as declared.

It also ties each peer to the signing device that may extend it (#3194, #4643).
A peer's committed frontier is the highest declared span end on it. Under the
document lock, the server walks a request's new updates in request order,
raising each frontier as it goes. A span ending at or below the frontier
re-asserts committed counters, which any writer may do. A span past it claims
an unowned peer for the writer's signing device
`(owner_user_id, owner_device_id, owner_key_fingerprint)` — or
`owner_device_id = "user-recovery"` when `recoveryRepublish: true` is
authorized for the personal owner of a billing-purge replacement organization —
who becomes its [peer owner](../glossary/sync.md#peer-owner); passes on a peer
that exact signing device owns (or any device of `owner_user_id` for a
`"user-recovery"` peer); and is refused on a peer another user or same-user
sibling device owns. A refusal rolls the whole request back with 409
`document_sync_peer_owned`, whose `peerFrontiers` name at most 64 refused peers
in canonical order, each with the frontier committed before the request. Update
ids the document already holds are retries and are not judged again. A purge
deletes the owner rows with the spans. Peers committed before per-device
ownership were backfilled from their earliest update's write header, or to
empty device/fingerprint strings (failing closed) when that update has no
matching header. The rule is modeled in
[`PeerOwnership.tla`](../../formal/tla/document-sync/PeerOwnership.md).

Each update also signs, as `dependencyVersionVector`, the operations its
payload depends on: its Loro start frontiers, each written as one past the
operation's counter. In the same walk, before an update's spans, the server
checks each of its [dependency frontiers](../glossary/sync.md#dependency-frontier)
against the frontier the walk has reached, which counts earlier updates of the
request. One past it rolls the request back with 409
`document_sync_dependency_uncommitted`, whose `peerFrontiers` name the peers
the same way. A peer another device owns outranks it, so a request refused for
both carries `document_sync_peer_owned`. A dependency vector that does not
decode is refused with 400
([dependencies](./peer-ownership.md#dependencies)).

## Void Updates

A reader judges each served update in server order. It checks the envelope
against the signed header, then that the content key it holds is the one the
envelope commits to, decrypts the update, and checks the plaintext hash; then
its import judge, the only code that reads a payload with Loro, decodes the Loro
metadata and imports the update into its history plus every update it accepted
before. An update is a [void update](../glossary/content.md#void-update) when
AES-GCM or the plaintext hash fails under the committed key, its decoded span is
not its declared one, its decoded dependencies are not its declared ones, its
payload is not an update blob, its decoder cannot read it, its dependencies are
on no earlier accepted update, or it carries other operations under ids the
reader already holds. That comparison reads both copies of the operations in one
canonical form, so the runs and changes an import split them into never make an
honest update void. The reader records it in `document_void_updates`, reports it
once as `Documents: sync update voided`, and goes on. A void never fails the
pass or sets the document's sync failure. A reader whose key is not the
committed one records no verdict for the update: that is an availability
failure, and the pass fails as an unwrap failure does. So is a failure of its
own runtime while it derives keys or decrypts, including an AES-GCM refusal when
the reader cannot round-trip a canary of the record's size under the same key
(stage `decrypt_runtime`). A sync pass whose judge (`validateIncomingUpdates`)
returns no verdicts fails, rather than applying updates nobody judged.

A void whose import changed the scratch history the reader judges against
forces it to rebuild that history before the next update. Each page may spend
at most 32 MiB of rebuilt snapshot and update bytes; once the budget is spent,
the reader leaves the page's remaining updates unapplied, reports the pull
incomplete, and drops the page's continuation, so its next pull serves them
again. Voids that change nothing (a counter gap read from the update's
metadata, a collision with operations already held, an undecodable payload)
cost no rebuild. An update this device already voided at a stage the import
judge decides, under the same judge, stays void without another Loro call, so
every pass judges at least one update the last one did not.

## Loro Runtime Failures

A WebAssembly trap (a Rust panic, or an allocation that aborted) or a
`RangeError` while the import judge reads a payload is no verdict about the
update: an honest update can exhaust memory, and a trap can leave the module
unusable for the rest of the process. Such an update is unsettled. The reader
records it at stage `loro_runtime` with an attempt count, in its own
transaction before anything else touches Loro, and holds it and every update
after it on the page: the pass applies what came before, records no cursor,
keeps the remote-update signal pending, and does not pull again at once. A
later pull judges the update again; like a parked sync failure, it waits for
the next edit, remote hint, reconnect, start, or refresh rather than a timer.
In the same process it waits out a retry delay (one minute, doubling to an
hour) and is not read in the meantime. A founding view and history verification
judge without recording attempts: a runtime failure there fails the operation,
counts toward no update, and still marks the process as failed.
So does a runtime failure while the judge builds the reader's own history
(the page is held whole) or while a judged page is applied to the live
document.

Only the first runtime failure in a process counts as an attempt, because a
later one may be the module's state, not the update. Once three process
lifetimes have each failed the update, it is a final void like the others, is
reported as such, and is never read again under that judge. A new decoder
judges it from zero. An update that imports on a retry joins. The app asks its
user to reload after a page's first failure and reloads only on that press,
once
[`transition_loro_runtime_health`](../../packages/core/crates/tearleads-client/src/subsystems/loro.rs)
lets the read windows close; each reload counts the update once more ([runtime
restart](../developer/client-sdk/runtime-behavior.md#runtime-restart)).

A payload can also kill the process outright (an out-of-memory crash, or a
renderer crash) rather than throw. Document sync reads a page inside a durable
read window (`document_loro_windows`, managed by
[`document_loro_isolation.rs`](../../packages/core/crates/tearleads-engine/src/sync/documents/document_loro_isolation.rs)
and
[`document_loro_lifetime.rs`](../../packages/core/crates/tearleads-engine/src/sync/documents/document_loro_lifetime.rs)):
a local row naming the page's unsettled updates, committed once the reader's
history is built, before the first update is read, and deleted atomically by
the page's save. Each executor runs under a `LoroWindowPolicy` matching what
its host can distinguish:

- `LoroWindowPolicy::Disabled`: CLI runs (`tearleads-cli`) open no read or
  history windows and claim no orphans. Ephemeral (`--ephemeral`) CLI runs use
  an in-memory database whose windows die with the process; persistent CLI runs
  store encrypted `state.db` on disk behind an exclusive process lock
  (`StoreLock` in
  [`store_lock.rs`](../../packages/core/crates/tearleads-host/src/store_lock.rs))
  with no interactive hidden-exit distinction, so CLI runs open no read windows
  regardless of the store lock.
- `LoroWindowPolicy::IsolateOnly` (the default for persistent hosts without
  positive visibility-marker attribution): opens read windows with
  `counts = false` and never charges foreign rows on claim (even if a prior
  `CountVisibleDeaths` session left `counts = true`), so an unexpected process
  death isolates the page's updates into `document_loro_isolation` and pulls
  one update per page (`maxPageUpdates: 1`, up to 4,096 single-update pages per
  sync) without charging `loro_runtime` attempts when a user hides or closes
  the app (`HiddenKill`).
- `LoroWindowPolicy::CountVisibleDeaths`: for hosts that supply positive
  visibility markers (`confirmed_visible_lifetimes`) reconciled atomically on
  `SyncInit`. Under this policy, any foreign window whose lifetime lacks a
  positive visibility marker is discarded without counting or isolating; a
  confirmed visible read window that held one update and was its lifetime's
  only open window counts one `loro_runtime` attempt toward that update,
  voiding a killing payload after three deaths; and a window holding multiple
  updates or opened beside another window isolates its updates instead of
  counting.

Documents sync in parallel, so a window counts only while it is its lifetime's
only open one: opening a second stops every open window of that lifetime
counting (`mark_loro_windows_not_counting`), and a death then isolates them
all. Each sync pass holds a window of its own and CAS-deletes only that row, so
a stale pass cannot close another pass's window. Container metadata pulls read
inside the same read windows. A history verifier's window (`history`, in
[`step_doc_verify.rs`](../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_verify.rs))
claims foreign orphans first, returns `unavailable` (`unsettled`) on an
isolating scope, skips final `loro_runtime` voids already recorded under the
running judge without decrypting or importing them, charges a death to nothing,
never clobbers a concurrent `read` window, and closes even on error
([window kinds](../limits-hard.md#loro-runtime)). A read window the process
outlives clears the `loro_runtime` attempts of accepted updates on save
(`delete_accepted_voids`): the process read them and lived, so deaths months
apart never add up to a void. A window whose page failed clears none. A final
void stands. Persistent browser (`CoLocatedRustEngineCoordinator`), Electrobun
(`electrobunNativeEngineClient.ts`), and Capacitor
(`capacitorNativeEngineClient.ts`) shells attach positive host visibility
markers (`createLoroHostLifetimeTracker` in
[`loroHostLifetime.ts`](../../packages/client-sdk/src/sqlite/engine-worker/loro-lifetime/loroHostLifetime.ts))
via `SyncInitRequest.loro_lifetime` (`SyncLoroLifetimeConfig`), enabling
`LoroWindowPolicy::CountVisibleDeaths` whenever synchronous `localStorage` and
page visibility (`visibilitychange` / `pagehide`) are available and failing
closed to `LoroWindowPolicy::IsolateOnly` otherwise (while CLI runs stay
`LoroWindowPolicy::Disabled`). Markers are written only once sync initializes
and only while visible, removed on hide, `pagehide`, or clean exit, and cleared
on database delete; because marker absence always means "do not count", quota
or storage failures fail closed rather than charging a hidden death (a browser
process killed immediately after hiding before `localStorage` flushes the
removal to disk could leave a stale marker and count that single lifetime, which
still requires three separate lifetime deaths before voiding). When a browser
worker catches `EngineWasmTrappedError`, command errors return `trapped: true`
on the response (preserving the trap error for the failing caller while
atomically marking the worker crashed before tearing down other pending calls),
and background sync-callback traps post an `engineTrapped` push event so the
coordinator detaches visibility listeners without removing the positive marker
before teardown or reload. On `SyncInit`,
[`sync_loro_lifetime.rs`](../../packages/core/crates/tearleads-runtime/src/sync/recovery/sync_loro_lifetime.rs)
atomically discards `document_loro_windows` rows for any foreign lifetime not
present in `confirmed_visible_lifetimes` and returns
`retained_loro_visible_lifetimes` for confirmed rows that still await claiming.
On native handles, `release-native` builds inherit `panic = "abort"` (so a
panic terminates immediately, leaving SQLite rows and the positive visibility
marker intact), while `tearleads_native_engine_close`
([`engine_abi.rs`](../../packages/core/crates/tearleads-native/src/engine_abi.rs))
clears the handle's own open windows on a clean close and skips clearing when
poisoned by an unwind in unwinding builds (where `remoteEngineTransport.ts`
also detaches the visibility marker on poisoned-lock errors).

Four residuals remain. Under `CountVisibleDeaths`, an honest update that fails
the runtime, or ends the process while the app is visible, in three separate
process lifetimes on one device, with no read of it the process outlived
between them, is void on that device. A window opens once the reader's history
is built and closes with the page's save, which imports the update, so a
visible death inside it counts toward the update whatever caused it: Loro work
on local or accepted data the process runs meanwhile (the editor, a live apply,
another document's reader history being built), the document's own size while
saving, or a killer read by another tab that shares the browser process. A
claim counts at most one attempt per update, so tabs that die together in one
browser process count one. While an update is unsettled, the device applies
nothing served after it on that document and cannot bind attachments to it (for
up to three visible process lifetimes under `CountVisibleDeaths`, or without a
lifetime bound on hosts that fail closed to `IsolateOnly` until the decoder or
data changes); its own writes still push and settle. The live apply after a
page's save opens no window, so a payload that kills the process there records
no attempt. Founding views do not open read windows in the Rust engine.

## Peer Ownership

Past a peer's committed frontier only its
[peer owner](../glossary/sync.md#peer-owner) may write, and an update may depend
only on committed operations ([what the server checks](#what-the-server-checks)).
[Peer ownership](./peer-ownership.md) covers why, how a refused device
recovers (a rebase onto a fresh peer, or relaying missing dependencies), the
residuals, and preemption notices.

## The Processed Cursor

Every page returns `pullPage.throughUpdateId`, the last update committed when
the pull began, and `pullPage.throughUpdateCount`, how many updates the
document held through it (0 exactly when the id is null). After the last page,
the reader stores both as its
[processed cursor](../glossary/sync.md#processed-cursor), with the frontier it
reached and its judge (the void-rules version and the Loro decoder version).
The count includes the updates the reader voided, so a container listing's
`metadataUpdateCount` at or below it owes no read
([container metadata under lost hints](./client-sync-ordering/structural-phase.md#container-metadata-under-lost-hints)).
A create or registration that commits a container's metadata seed stores the
cursor that seed stands for
([`record_committed_seed_progress`](../../packages/core/crates/tearleads-client/src/repos/verdicts.rs)):
the seed is its new document's one update, so the cursor names it with a count
of 1, and a listing of a container this device created owes it no read. Its next
pull sends the cursor as `processedThroughUpdateId`. The server then starts the
pull after the cursor's commit position, never past the pull's upper bound, so a
void update is served once instead of on every pull. An id that is not an update
of this document is ignored. A cursor needs a non-null `localVersionVector`, so
a history-verification pull from a null version carries none.

The reader withholds its cursor, and the next pull judges everything its
frontier does not cover again, when:

- its judge changed, so a newer decoder reads what an older one voided;
- its frontier no longer covers the one recorded with the cursor, as after its
  state is replaced.

The content key the reader holds is not among them. Every verdict behind a
cursor was reached under the key its update's envelope commits to, and every
reader holding that key reaches the same one. A cursor recorded before readers
checked the commitment carries an older judge, so it is withheld. Neither a
void row nor a cursor records a key, and a later pass holding another key for
an epoch leaves both as they are: it cannot judge the updates behind the
cursor differently, only fail on that epoch's later ones.
[`ContentKeyCommitment`](../../formal/tla/document-sync/ContentKeyCommitment.md)
checks this, since its key changes leave every reader's cursor where it is.

A pull of several pages advances the cursor only if every page after the first
went out under the judge and the cursor its first page was sent with. The
server keeps serving after the continuation, so a pull whose later pages ran
under a newer decoder, or after its cursor was dropped, never judged what that
cursor skipped. Such a pull leaves the cursor as it was, and the next pull goes
by version alone.

A cursor also makes a server's omission durable: an update left out of a
completed pull is not served to that device again until its cursor is
withheld. Before the cursor, the next version pull served it.
[Withholding](../security-guarantees/boundaries.md#availability-is-out-of-scope)
is outside the guarantees either way.

Rebinding or deleting the local record drops its cursor, void rows, and
preemption notices.
A founding view whose first update is void shows no founding update.
Container metadata documents void and keep a cursor the same way. A metadata
pass records its verdicts and cursor in the transaction that saves the
folder's metadata, and a save a concurrent one superseded records neither, so
the next pull judges that page again. A folder listing whose advertised
version an overclaim left uncovered still keeps that folder marked as behind.
[`VoidUpdateProgress`](../../formal/tla/document-sync/VoidUpdateProgress.md) checks
that no void update is applied, that readers agree, that a reader stays
current, and that a runtime failure voids an update the decoder can read only
after the bounded attempts.

## Attachment Binds and Detaches

An attachment bind or detach names the document version its client checked
the slot at, and the API refuses it while a committed update holds an op that
version lacks ([document version
precondition](../protocol-specification/tlp-05-blobs.md#document-version-precondition)).
An overclaim's ops are in no version, so on its own that check would refuse
every later bind and detach on the document. Each request therefore also
carries `processedThroughUpdateId`, and the API weighs only updates committed
after it. A detach also waits while the version its binding was bound at
names an op no committed update declares; an overclaim's declared span counts
as committed there, so a bind version naming its ops never holds the
binding. The SDK sends a cursor only with a version that covers the frontier
recorded with it, so the version holds every update the cursor's pull imported
and the pull voided the rest; a version read before that pull finished goes
without one. Any local record of the same server document may supply the
cursor, because what it judged is the server's history, not the record's.

While an update is unsettled after a runtime failure, the cursor stays before
it, so a bind or detach on that document is refused until the update imports
or is voided: at most
[`MAX_LORO_RUNTIME_ATTEMPTS`](../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs)
process lifetimes, never a wait on another device.
[`AttachmentBindDocumentVersion`](../../formal/tla/blob-attachments/AttachmentBindDocumentVersion.md)
and
[`AttachmentRemovedSlotDetach`](../../formal/tla/blob-attachments/AttachmentRemovedSlotDetach.md)
model an overclaim and the cursor.

## Rotations and Unlinks

Content-key rotations and unlinks seal historical DEKs in a writer-signed
predecessor bridge and `sealedKeyring`
([DocumentKeyringReachability](../../formal/tla/document-sync/DocumentKeyringReachability.md))
rather than replacing history with a rotation baseline. An overclaimed or voided
update therefore never blocks a rotation, stale-bundle heal, or unlink. Because
unlinks no longer replace history with a baseline, fresh installs replay the
retained update stream directly and void and report any forged update on their
own under their running judge.

## Edit Attribution

Each client maintains its own verified attribution ledger in SQLite
(`document_verified_attribution`) during pull settlement and push
acknowledgement. A void update's false declared span never enters the ledger:
when a valid update later arrives carrying those operations, the earliest-span
reducer automatically credits that valid update and bounds History's upload
time by its real server timestamp. Info's contributors and blame, row writers,
Explorer's edit ranges, and History's upload-time bound all read from this
local SQLite ledger via Rust ViewModel slices without HTTP attribution calls.
