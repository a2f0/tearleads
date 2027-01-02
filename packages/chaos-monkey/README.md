# @tearleads/chaos-monkey

Fault and compromise scenarios for the whole fleet: the API's database is
restored, rows are injected or lost, and the scenarios check what every device
does next. It answers the question
[bob-and-alice](../bob-and-alice/README.md) leaves out by design: after the
server misbehaves, or an operator restores it, does every device recover?

The scenarios reuse bob-and-alice's harness (`World`, `Device`, the device
transport, and the access model) through its `./harness/*` exports. They break
two of its rules on purpose:

- A scenario may reach past the SDK and the HTTP API into the API's own
  storage, as an operator restoring a backup or an attacker holding the
  database could.
- A scenario may expect security incidents. bob-and-alice requires an honest
  API to trip none; here a misbehaving or restored API often should.

The operator's view of these results, with what to do before and after a
restore, is [disaster recovery](../../docs/developer/operations/disaster-recovery.md).

## Outcomes

Each fault ends in one of three outcomes, which a scenario asserts per device:

- **Detected:** the device refuses with a typed security incident and accepts
  no plaintext or key from the forged or rolled-back state.
- **Undetectable by design:** a non-guarantee the
  [security guarantees](../../docs/security-guarantees/overview.md) name, such
  as omission or replay to a device without a checkpoint. It must still
  corrupt no local plaintext and disclose nothing a revoked reader may not see.
- **Recovered:** once the server is honest again, every device converges with
  the access model without a fresh enrollment.

## Gaps

A scenario named `gap (#3625): ...` pins a way the fleet does not reach one of
those outcomes today. It asserts today's behavior exactly, so a fix fails it,
and the fixing change rewrites it as the outcome it now reaches. A
`test.failing` pin would also pass when setup breaks or a step times out, which
would hide the regression it exists to catch.

## Harness

[`src/harness/databaseSnapshot.ts`](src/harness/databaseSnapshot.ts) copies
every table of the `public` and `drizzle` schemas, and every sequence position,
into a private schema of the same database; a restore puts them back in one
transaction with triggers and foreign keys held off, and drops that schema
unless asked to keep it. It runs on PGlite and on Postgres alike. Like a
restore of the production database, it leaves the API process, its key-value
store (sessions and tickets), its blob store, and its realtime hub as they
were.

A restore replaces the whole database, so the harness must own it: every
scenario in one file runs in sequence, and Bun runs each file in its own
process with its own in-memory database, so files run in parallel. Against a
shared Postgres database, run one file at a time.

[`src/harness/storageLoss.ts`](src/harness/storageLoss.ts) empties the API's
key-value store (sessions, tickets, and remembered two-factor devices), as
losing the `KeyValueStore` Durable Object would, deletes the bytes of every
blob from its blob store, as losing the R2 bucket's objects would, and
overwrites every blob object in place (optionally rewriting `public.blobs`
size and digest metadata too), as server-side ransomware would, returning a
repair that puts back the original bytes.

[`src/harness/tampering.ts`](src/harness/tampering.ts) changes rows below the
API, as a compromised database or a broken migration would, and returns a
repair that puts them back: it flips a character of the ciphertext inside a
committed update's encrypted envelope, adds a field to the newest stored access
manifest or user device state, flips `membership_root` on the newest principal
policy state, or injects a forged direct grant projection together with an
ML-KEM-1024 container key wrap and a discovery publication bump.

[`src/harness/deviceLifecycle.ts`](src/harness/deviceLifecycle.ts) pairs a
seedless device without root private keys, looks up held document summaries,
and exports or restores encrypted `.tbu` v19 local backups through the public
SDK surface.

[`src/harness/sharedFolder.ts`](src/harness/sharedFolder.ts) sets up the usual
starting point (Alice shares a folder with one document with Bob, who has read
it) and reads each device's incident and refusal codes.

[`src/harness/serverFaults.ts`](src/harness/serverFaults.ts) restarts the API's
realtime gateway (`dropRealtimeHub`), rotates `DOCUMENT_SYNC_CURSOR_HMAC_KEY`
on both the live API runtime and `process.env`, rotates
`drizzle.discovery_cursor_key`, and inspects stored
`access_manifests.verification_mac` markers.

[`src/harness/realtimeClient.ts`](src/harness/realtimeClient.ts) opens
authenticated server-events WebSockets via the SDK's `requestWebSocketTicket`
and `openServerEventsSocket` APIs for hub-loss and reconnect scenarios.

[`src/harness/splitViewProxy.ts`](src/harness/splitViewProxy.ts) rewrites
per-device transport responses to withhold document updates or substitute
captured pre-revocation writer-projection items while preserving wire-schema
validity.

[`src/harness/chaosRun.ts`](src/harness/chaosRun.ts) runs sequences of
access-control mutations, edits, restarts, and recoverable faults against
`AccessModel`. Each step is a
[`ChaosOperation`](src/harness/chaosOperations.ts): plain data that names users,
devices, folders, groups, and notes, never ids. In a seeded run
[`src/harness/seededChoices.ts`](src/harness/seededChoices.ts) chooses the steps;
in a replay they come from a file.

Every user acts, each from their first device: whoever may write to a folder
creates, links, and unlinks notes and folders there, and whoever is its admin
shares, revokes, and moves it. Only Alice manages groups, because she is the only
admin of the organization. [`src/harness/actors.ts`](src/harness/actors.ts) asks
`AccessModel` who may do what, by the rules in
[permissions](../../docs/permissions.md), and a step that nobody may do is never
chosen. An actor first waits until their device shows the folder with the access
that they now have.

An admin also deletes for good: a folder with all that is in it, or a note that
is in one folder only. Every device whose user could read a purged note must then
lose its copy. One that has an unsent edit of it keeps the text, and may never
send it. A run always keeps a note and a folder to go on with.

Writers attach files to the notes and detach them, on any device that is online.
Every current reader must then have just these files, with every byte. Anyone else
may have only files that were there while they could read the note.

Users take a device off their account, from another one or from the device itself.
It keeps running and goes online, as a stolen one would. It must be signed out
then, also after all sessions ended, and may never show anything newer or send
what it still had. The user must have a new key that it did not hold.

Devices also lose their network and get it back, except Alice's first one, which
manages the organization and makes the faults. An offline device can only edit
and restart. Nobody waits for it: a check reads what it still has, and nobody
else has what it edits until it returns. A seeded run brings every device back
before it ends.

Four outcomes are right although no single step asks for them, so the runner
expects them, and only them:

- [`src/harness/restoredEdits.ts`](src/harness/restoredEdits.ts): a device keeps
  a refused edit and sends it once its writer may write again, and an edit made
  offline once it returns. The note must then gain exactly the lines that were
  kept, or the run fails.
- `agreeToMoves` in bob-and-alice: a device asks its user before it sends a
  change to a folder that has moved since. Users agree if the folder is where the
  device says. A question about a move that never was fails the run.
- [`src/harness/expectedIncidents.ts`](src/harness/expectedIncidents.ts): devices
  sync by themselves, so any of them may meet an update while it is damaged, or
  a key that a restore rewound. Its `invalid_shape` or `rollback` is expected
  for that document and that time alone.
- `readPreparedDocument` in bob-and-alice: a server that is rebuilding policy
  history answers `202`, and a reader comes back a limited number of times.

A seed replays the same choices, not the same background timing.

### When a run fails

A failing run saves its steps and the order of every device's requests in
`failures/`, which Git ignores, and prints the full path. With that path, run it
again, or cut it down to the steps that it needs:

```sh
CHAOS_REPLAY=<path> bun run --cwd packages/chaos-monkey replay
CHAOS_REPLAY=<path> bun run --cwd packages/chaos-monkey shrink
```

`shrink` leaves steps out for as long as the run still fails in the same way,
and saves the result in `failures/` as `<name>-small.json`, without the
requests. It tries each candidate three times, because timing can hide a
failure (`CHAOS_ATTEMPTS`), and stops looking after ten minutes
(`CHAOS_MINUTES`).

Fix what the run found, and move the small record to [`replays/`](replays)
under a name that says what it shows. Every test run repeats all of
`replays/`, and fails if a step no longer applies. The request order is there
to be read and compared: a replay does not enforce it.

## Scenarios

| Scenario | Establishes |
| --- | --- |
| `restoreLostWrite` | A restore that drops a committed edit (including a content-key-rotating first edit after a revocation, whether preceded by a read-only sync, edited directly from an already-open document store, or edited after restarting the writer): syncing the document on a restarted writer (or running background startup discovery after rotating `drizzle.discovery_cursor_key` when the restored update count is strictly lower) detects the server update-log regression or missing cursor (`processedCursorMissing`), durably marks `reconcile_lost_ops`, inspects the server's committed frontier, and automatically relays the writer's missing own-peer operations without a manual edit; direct edits before pulling also relay on `document_sync_dependency_uncommitted`. When a content-key rotation was dropped, the writer refreshes its rewound projection, audits the confirmed epoch rewind as a non-blocking `rollback` (`document.content_key_rewind`) incident, re-heals the content-key epoch (`1 -> 2`), updates its local bundle on commit, and relays the lost operations while container access-manifest checkpoints still prevent writing under any pre-revocation key. Peers that already pulled a restore-dropped epoch-2 edit before the restore verify the writer's authority on the newly signed replacement bundle (`SignedDocumentContentKeyBundle`), refresh to the re-healed epoch-2 key (including offline peers pushing cached edits on reconnect), and converge with zero quarantine or false incidents. While the original writer's device stays offline, collaborators who read the lost edit are still refused with `document_sync_peer_owned` (`PeerOwnership.tla` `NoPreemption`), can recover safely by saving a copy into a new document if that device is permanently gone, and unblock automatically as soon as the original writer's device syncs again. |
| `restoreLostWriteReconcile` | Durable restore-lost-op reconciliation edges: detects missing `processedThroughUpdateId` (`processedCursorMissing: true`) even when later commits push `throughUpdateCount` above the writer's pre-restore baseline, survives a failed raw frontier pull (`503`) and restart via durable `reconcile_lost_ops`, and converges interleaved two-writer losses (`a2 -> b3 -> a4`) in topological order regardless of which writer syncs first. |
| `restoreLinkSetPin` | Post-restore link/unlink rotations (`1 -> 2'`) audit `document.content_key_rewind` (even when the HTTP response is dropped across a rolled-back wasm savepoint) and let both the writer and peers that held the dropped epoch-2 key converge on follow-up unlinks and edits. |
| `restoreRevocation` | Gaps: a restore that undoes a revocation leaves the revoking device with `rollback` incidents, unable to write the folder or revoke again; any device that never saw the revocation writes to the restored grant, and the revoked reader reads it. Undoing a group removal leaves the removing device unable to load its organization's groups. A fresh install can re-apply either the direct revocation or the group removal (excluding the revoked reader again), after which the original device records `equivocation` (on folder writes, and on group mutations for group removal) and stays stranded. |
| `restoreDiscovery` | Gaps: discovery positions rewind with the database, so an existing reader never lists documents published at positions it already passed, even after a restart; a document created after the backup point is gone, and its creator cannot write it back without a signed purge proof. |
| `restoreAccount` | Gap: an account registered after the backup point cannot sign in again. |
| `keyValueStoreLoss` | Every session is gone: each device's next request is refused with `session_refresh_required`, and the device signs in again with its own keys and continues, with no incident. Remembered two-factor devices are gone too, so a two-factor user is signed out (`two_factor_required`) until they enter a code; edits made meanwhile land once they do. |
| `blobLoss` | When R2 loses blob bytes while Postgres rows and bindings survive, fresh installs hit `409 blob_bytes_missing`, record that refusal once without starving healthy sibling attachments or text sync, and read-only online holders skip repair without `write_access_denied`. Once any writable holder with verified local plaintext matching `slot.content_sha256` is online (woken by `attachmentRepair: true`) or reconnects (discovering `hasMissingBlobBytes: true` on incremental container discovery), it automatically uploads freshly encrypted bytes under current KEKs and rebinds the slot (absorbing concurrent holder repair races cleanly), so fresh installs hydrate and clear `blob_bytes_missing` with zero security incidents. |
| `rowTampering` | A corrupted update's ciphertext or a tampered access manifest: devices that already hold the content are unaffected; a fresh install records `invalid_shape` or `hash_mismatch`, shows none of the damaged state, and converges without a restart once the row is repaired. |
| `ransomwareAccountHostage` | Turning two-factor on requires cryptographic proof of possession of the user's root signing key on both setup and enable: a compromised seedless paired device is refused (`403 two_factor_root_key_required`) by both the SDK and raw API calls, cannot lock out an in-flight setup, and cannot block cold recovery with the 24-word recovery phrase. When the user already enabled their own two-factor from a seed-backed device, the stolen device cannot disable it or rotate recovery codes, and root recovery with that second factor evicts the stolen device even after it removes honest devices. |
| `ransomwareMassPurge` | Permanent document purge (`POST /documents/{id}/purge` and `verifyDocumentPurgeEvent`) requires `admin` access on the sole linked container, so a compromised `write` collaborator is refused and cannot issue purge proofs against shared folders. When an admin does purge a document, offline dirty copies still detach read-only into Recovery (`remotely_purged`), and restoring a pre-purge `.tbu` backup onto either a fresh online device or a device holding immutable `document_purge_checkpoints` preserves the purged copy read-only in Recovery while living documents continue syncing normally. |
| `ransomwareCryptoLocker` | When a compromised writer overwrites shared documents with ransom notes and detaches attachments, revoking the writer and restoring pre-attack history stops (`openHistory` + `restoreContent`) converges every honest device on both text and detached attachments within the 24-hour GC grace period (even from a fresh install that never cached the files locally, re-uploading them under fresh post-revocation DEKs), attributes the attack via `verifyHistory`, keeps `GET /blobs/{blobId}/download` live-only (`404`), and refuses revoked writers (`403`) on `/documents/{id}/attachments/recoverable`. |
| `ransomwareStorageAndTampering` | Overwritten R2 blob objects fail closed on fresh installs (at the transfer digest check with no incident for R2-only overwrites, or with `hash_mismatch hydrate_attachment` when `public.blobs` metadata is also rewritten) and converge without a restart on repair. A tampered principal policy state fails closed at the API (`409 Principal policy failed integrity verification`); a tampered user device state trips `invalid_shape` on fresh readers; both converge on repair. A forged direct grant with discovery publication and a fake ML-KEM wrap fails closed at both the API (`403` to the target, `409 container_projection_state_invalid` to the owner) and the client (`invalid_shape document.sync` on write). |
| `realtimeHubLoss` | Dropping `RealtimeHub` closes every open WebSocket (`1012`) and wipes interest state: devices keep syncing by pull while offline, and both the API/SDK surface and the live sync engine's automatic reconnect loop (`WasmSyncRuntime` + `CoLocatedRustSyncEffectRunner`) observe `1012`, back off across transient `POST /auth/ws-ticket` `503` failures, mint a fresh ticket, reconnect, re-declare interest (dropping folders revoked during the outage with no post-reconnect sync requests for them), and resume live-hint-driven pulls with no incident. Combined with a key-value store wipe, the reconnect loop hits `session_refresh_required`, transparently renews the session with device keys, reconnects, and resumes live hints. |
| `cursorHmacRotation` | Rotating `DOCUMENT_SYNC_CURSOR_HMAC_KEY` mid-pull fails the next page with `409 document_sync_state_stale`, restarts pagination under the new key without a restart or incident, and transparently re-verifies and re-stamps `access_manifests.verification_mac` markers. Rotating `drizzle.discovery_cursor_key` right after a database restore recovers existing readers from discovery rewind without fresh installs. |
| `splitView` | Per-device update omission corrupts no local plaintext, records no false incident, and converges on CRDT merge once honest serving resumes. Per-device pre-revocation manifest replay is caught with `rollback` by a checkpointed device (refusing to write to the rolled-back grant and recovering without a restart once honest); an uncheckpointed fresh install cannot detect replay by design, corrupts nothing, and converges once honest. |
| `staleLinkAfterRevoke` | Linking (or unlinking/moving) an unedited document — with or without active attachments — after a revocation rotated its folder's KEK heals the stale content-key bundle (`epoch 1 -> 2`) cleanly during `document.link` with zero security incidents, shares both text and attachments into the newly linked folder, and excludes the revoked user from post-heal edits. |
| `seededFaultRunner` | Deterministic seeded fuzzer in which every user acts, interleaving random shares, revokes, groups, folder moves, links, purges, edits, restarts, offline periods, and recoverable faults (KV wipe, cursor HMAC rotation, hub restart, update tampering + repair, lost-edit DB restore) against `AccessModel`. |
| `replays` | Every committed record in `replays/` still ends with every device showing what the access model says: a refused edit that is sent once its writer has access again, a live device that meets an update while it is damaged, a link into a folder that changes while the server answers, an unlink of a note that is also in a folder its writer cannot see, and a new folder in one that somebody else has just moved. |

## Running

```sh
bun run check:package @tearleads/chaos-monkey
```

The SDK resolves from `packages/client-sdk/dist` and devices run on the native
`@tearleads/core` library (`packages/core/pkg/native`); `check:package` builds
both first, and the test preload ([`test/preload.ts`](test/preload.ts)) refuses
to start when either artifact is missing or older than its source. After a
build, `bun run --cwd packages/chaos-monkey test` runs the scenarios alone. Set
`HARNESS_TRACE=1` to print each operation and every request the API refuses, as
in bob-and-alice.

To replay or widen a specific seeded chaos run:

```sh
CHAOS_SEED=4242 CHAOS_STEPS=20 bun run --cwd packages/chaos-monkey fuzz
```
