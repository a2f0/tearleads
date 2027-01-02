# @tearleads/bob-and-alice

Multi-party scenarios that establish the keying protocol's working condition
end to end. Each scenario registers real users, gives each one or more
devices, and drives them through the client SDK's public API against the real
API served over HTTP. Nothing reaches past those two surfaces, so a scenario
can only do and observe what a deployed client could.

- [`src/harness/apiServer.ts`](src/harness/apiServer.ts) boots one in-process
  API per test process from `@tearleads/api/test-runtime`, including the
  `/events` realtime WebSocket gateway. The suite runs in four workers with
  `--no-isolate`, so the files a worker runs share its API, database, and
  modules. A scenario registers its own users, asserts nothing about totals
  across the server, and puts back any process-wide state it changes, such as
  the clock.
- [`src/harness/device.ts`](src/harness/device.ts) is one installed client: its
  own SQLite database, blob store, persistent keyring history key, and a full
  `Tearleads` runtime over the Rust engine. `Device.login` is a fresh install
  of an existing identity, with the same keys and an empty database.
  `Device.restart` closes the engine and reopens it over the same database,
  blob store, identity, remembered 2FA device token, and trust pins, and logs
  in again. `Device.reload` rebuilds the runtime over the same database,
  history key, and session context without logging in again, as a page reload
  does. `Device.openDeviceFirst` opens the
  device-first launch handle. `Device.forgeQueuedUpdateSpans` plays a dishonest
  or broken writer: it rewrites the declared spans of the device's own queued
  updates before they are signed. `Device.relayQueuedUpdate` plays a client
  that relays another writer's operations: it queues an update, copied with
  `Device.queuedDocumentUpdates` from another device's outbox, in this
  device's own outbox under a fresh update id. They are the only reaches past
  the SDK's surface; both write only into the device's own outgoing queue, and
  `queuedDocumentUpdates` only reads one.
- [`src/harness/engineDeviceStorage.ts`](src/harness/engineDeviceStorage.ts)
  gives each device its storage and engine host. See
  [engine host](#engine-host).
- [`src/harness/transport.ts`](src/harness/transport.ts) puts a device-local
  HTTP proxy in front of the real API. A scenario can hold a selected request
  before submission or its response after commit, then release or drop it.
  Gates make races reproducible and recorded HTTP statuses prove which
  transaction lost the race. Pass the operation that should reach a gate as
  `gate.wait({ during: operation })`: if it ends first, the scenario fails at
  once and lists what every device sent. A scenario can also rewrite matching
  JSON responses or return synthetic responses with `overrideResponses` (such as
  a bare `404` or `503`) to play a dishonest or failing server at the network
  boundary while the API itself stays honest. It can rewrite matching JSON
  requests too, to play a client that asks for something the SDK asks for only
  in a state a scenario cannot reach, such as the one-update pages of a device
  isolating an update.
- [`src/harness/accessModel.ts`](src/harness/accessModel.ts) is a deliberately
  naive reference for who may
  read and write each document, from parent pointers, grants, and group
  memberships alone.
- [`src/harness/world.ts`](src/harness/world.ts) applies each operation to a
  device and, once the
  device has settled, to the model. A member added to another user's
  organization works inside it from then on, on every device, as a member
  switching to that organization would.
- [`expectAccess`](src/harness/expectations.ts) reads a document on every device
  of every user and compares the result with the model. A current reader must
  see the latest text. Anyone else may see nothing written after they lost
  access. A device whose user may not write may also show the lines of its own
  refused edits of that document, but a reader's device must show them together
  with the latest text, never in its place.
  Restored writers must converge again. While the server answers a reader with
  `202` because it is preparing policy history, the reader comes back a limited
  number of times.
  [`expectNoSecurityIncidents`](src/harness/expectations.ts) requires an honest
  API to trip no device's trust-boundary checks.
- An edit the actor may make must change local text and settle with nothing
  left pending. Reads by the other devices check that it reached the API.
- An operation runs on the actor's first device unless a scenario names
  another. A device acts on a folder only once its own tree holds it, so a
  fresh install first pulls the folder from the API. Cold document reads also
  start from folders in that device's discovered tree.
- `keyEpoch` reads a folder's current key epoch from the API, bypassing the
  reading device's cached projection.

## Engine host

Every device runs the engine in `tearleads-native`, the library
`@tearleads/core` builds into `packages/core/pkg/native`, loaded in-process.
By default, native devices use an in-memory SQLite database and memory blob
store (`openNativeMemoryEngine`), which runs the exact same Rust engine command
bus while skipping per-device ChaCha20 key derivation and disk journal fsyncs.
In-memory devices refuse `restart`/`reload` and raw `DeviceSql` inspection
loudly so scenarios cannot accidentally depend on missing persistence.

Scenarios that restart or reload devices, or inspect or tamper with raw
`DeviceSql`, opt into persistent ChaCha20-encrypted SQLite files and disk blob
directories (`openNativePersistentEngine`) either per device/world via
`{ persistent: true }` or across a file or `describe` block via
`keepPersistentDeviceBacking(reason)`. Each persistent device owns a temporary
directory named for the test process: a restart reopens it, and disposing the
device removes it once its engine has closed. A persistent device no scenario
disposed, or whose engine was still closing when the run ended, leaves its
directory behind, since Bun's test runner ends a process without running its
exit handlers; the next process to open a persistent device removes the
directories of processes that are gone. A device fails to open when the library
is missing; nothing falls back to another host.

The engine holds the only connection the native library opens on a persistent
device's database file. The harness reads what a device stored, and forges or
relays rows in its outgoing queue, through a second native connection that
attaches the same file under the same key
([`engineDeviceNativeStorage.ts`](src/harness/engineDeviceNativeStorage.ts)).
Such a read fails the scenario when its SQL fails; only a device whose
storage is closed reads as empty.

The WASM engine host over `bun:sqlite`, which every device ran on before,
remains for what the native host cannot do. A scenario file opts all of its
devices into it by calling `keepWasmEngineHost` with the reason at the top of
the file:

| Scenario file | Why it keeps the WASM host |
| --- | --- |
| `interruptedImport` | It moves the clock with `setSystemTime` past the time that a document waits for its file. |
| `falseSpanAttribution` | It moves the clock with `setSystemTime` and checks what the engine then dates. The WASM host reads `Date.now()`; the native host reads the operating system's clock, which Bun's test clock does not move. |

[`engineDeviceStorage.test.ts`](src/harness/engineDeviceStorage.test.ts)
checks both hosts, the opt-in, and the missing-library failure. That WASM and
native run the same engine is checked in `@tearleads/core`'s conformance
suites and the web end-to-end suite, not here.

## Scenarios

Scenarios live in [`src/scenarios`](src/scenarios/). Set `HARNESS_TRACE=1` to
print each
operation, each device's read, each scenario's key-epoch series, and every
request the API refuses with its error body.

| Scenario | Establishes |
| --- | --- |
| `overlappingGrants` | A direct grant keeps access after an overlapping group grant goes. The original read-only editor becomes writable after a direct grant; revoked edits are refused. |
| `writeAccessRecovery` | Read/write group overlap, membership and grant downgrades, refused edits, restoration observed in the original device's stored permissions, recovery from a cached projection with old policy evidence, later remote edits, and empty content. |
| `rotationHistory` | A group shrink, a revoke, and a move each rotate the folder key, and each shrink rotates the content key. A fresh install makes the first write after a shrink. A newcomer reads through the folder keyring before any re-wrap. |
| `nestedTree` | A revoke rotates exactly the folder and the level above a deeper direct grant. The grantee repairs its own subtree with its first write, from a device that held the path before the revoke. A move takes a group's access away from the moved subtree. |
| `multiLinkDocument` | A document linked into two folders follows each link's access through a write via either link, a group shrink, and an unlink. |
| `groupPaths` | A member keeps access, and write access, while any of its groups still grants it. Through a group, somebody else moves a note to the owner's Trash and sees nothing above the two shared folders. After the root folder's key was renewed, a new device names a group, and another one reads the name. |
| `groupShrinkCarry` | A group shrink above a deeper direct grant carries the level between in its policy commit. One group granted at two levels of a chain, in either order, re-signs both grants and shrinks in one commit, from fresh admin installs. |
| `groupRevoke` | Unsharing a folder from a group carries the level above a deeper direct grant, whose grantee repairs from the device that held the path. Revoking either of one group's two grants on a chain leaves the member exactly what the other reaches. |
| `heldPathRehydration` | Writers whose devices held a path from before a revoke, a group shrink, and a second revoke all write afterwards, each repairing what it may. |
| `manyRotations` | Eight rounds of a group gaining and losing a member rotate the folder sixteen times, with a confidentiality check after every removal; an idle direct grantee then writes, and a reader admitted last reads. An organization admin who is not one of the group's own admins mints a new group key on every add, and the API re-keys every container granted to a group whose key epoch advances. |
| `createRetryAfterPeerChange` | A document create whose committed response is lost is retried after a restart and adopts the committed document: unchanged, moved to another folder by the author's other device (whether the retry or the device's own listing of the new folder comes first, and when the create's seed already committed so the retry has nothing to send), deleted to Trash, linked into a second folder, or edited by that device, whose edit then shows. The queued edit reaches the API, every install reads it, and the retrying device places the document where the API holds it. |
| `createRetryAfterFolderChange` | The same retry after a peer moved the document's folder or revoked a member of it, which leaves the content-key bundle stale: the adopted record heals it and the revoked member reads nothing new. A member's create that the owner moved out of his reach waits as `write_access_denied` with no failed lane, and settles when it is moved back. A create whose own device moved the unsent document (before retry or while `POST /documents` is in flight) adopts via its recorded create targets and replays a `document.placement` move to settle in the new folder; a refused placement move reconciles local placement from the verified server head even after a skipped listing. |
| `createRetryOnNewDevice` | A group member's new device loads a folder that a colleague shared with the group, creates a note or a folder in it and loses the committed response. The retry adopts what the API holds, though nothing else on that device has read the folder or the group before. |
| `foreignDocumentListing` | A server withholds a note's create until somebody else has created a document under its id, and lists that document in the note's private folder. The note's text never leaves as that document; saved as a copy it syncs under an id of its own, which only its author reads. |
| `movedNotePlace` | A moved note stays in the folder its user chose when another device's edit is read after a move made offline, and stays there once the move arrives. |
| `organizationCreationRetry` | A lost committed organization-create response is discovered and adopted by an identical retry, in the same runtime or after restart. Exact signed replay returns the original organization. |
| `interruptedOrgCreation` | Closing the app while `POST /organizations` is in flight (before or after server commit) replays the pre-committed attempt on restart to create one organization, lets a later deliberate create mint a second, clears the ordinary attempt once memberships or the read model report the organization, and leaves an abandoned committed organization readable with its name and system folders on another device and after restart. |
| `interruptedDeviceEnrollment` | Dropping the committed `PUT /auth/device-state` response during device enrollment or seed-phrase recovery persists the pending keys ahead of the request so restarting adopts the committed device without adding a second one, while a clear `403` refusal erases the pre-committed pending keys. |
| `firstMemberAdd` | Adding an organization's first member from a fresh install, and a later one from the registering install, neither creates nor reads the organization profile that provisioning committed: no `409 document_manifest_already_exists` and no writer-projection read for it. |
| `leaveRequestMembership` | A leave request survives another member's removal, which Alice's device confirms by walking verified Members history to the head the request cites. A dishonest server that serves the request again after its member was removed and added back cannot make Alice's device show it. A new device that has met nobody files a request as well. |
| `offlineRevocation` | An offline outbox survives restart without publishing a revoked writer's edit or disclosing later content; the original database writes again after a regrant. |
| `concurrentFirstWriters` | Two writers race the first content-key repair after revocation. One gets a stale-write refusal, retries, and preserves both edits while the revoked reader stays excluded. |
| `concurrentShareAndRevoke` | In both controlled orderings, a stale share or revoke retries once against the newer path, preserving the concurrent grant and the revocation. |
| `concurrentGroupShareAndRevoke` | A direct share racing a group revocation succeeds in both orderings. The stale group-policy commit rebuilds its container batch once, preserves the new grant, and excludes old and fresh revoked readers. |
| `shareAfterGroupShare` | A user share right after a group share above it lands. One chain forces nothing. On the other, another device shares a folder in between while the user share is on its way, so the API refuses the first attempt. |
| `falseSpanUpdate` | A writer signs an update whose declared op span claims operations its payload does not carry. Each reader, including a fresh install, voids it once, reports it once, and keeps syncing: the other writer's edits settle and reach every device. |
| `falseSpanAttachment` | After a writer signs a false-span update, a reader that voided it attaches a file and then removes it. The bind and the detach both land: each carries the reader's processed cursor, so the API skips the update no version can hold. |
| `falseSpanUnlink` | After a writer signs a false-span update, a reader that voided it unlinks the document (rotating the content key via the sealed DEK keyring). A fresh install replays across both epochs, voids the forged update once, and reads all honest edits. |
| `peerOwnershipRebase` | Another user commits a writer's first queued update as his own, which claims the writer's record peer up to its end. The writer's queue extends that peer past it, so the API refuses it once with `document_sync_peer_owned`; the writer moves its unsent operations onto a fresh peer and the retry lands. Fresh installs read both edits exactly once. |
| `allVoidUnlink` | After a writer signs only false-span updates, a reader that voided all of them holds an empty document and unlinks it across repeated rotations. Fresh installs replay via the sealed DEK keyring, void the forged update once, and converge on honest edits. |
| `failingFirstPage` | A device sends a queued write with a pull whose first page fails continuation validation after the API commits the write. The device fails the page, keeps the write queued, and resends it on each of seven passes. The API refuses each resend with `document_sync_update_id_conflict` and the pass's read-only recovery pull fails on the same page. Once the server serves the page whole, the recovery pull settles the write by content: one commit, nothing sent again. |
| `adminWritesAfterFounderLeft` | In a second organization, an admin removes the founder from Admins, which renews the root's key. The admin can go on creating notes in a folder shared with Members and in one that only Admins reach. The founder, who is still a member, reads the first on an old and a fresh device, and not the second. Then the admin removes her from Members too, although she is its only admin: the folder gets a new key, and she cannot open what is written there afterwards. |
| `adminsGroupRevoke` | Revoking an extra built-in Admins grant on a folder rotates Admins, rekeys the root under its successor, and cites that successor in the folder revoke. |
| `downloadHistory` | A fresh install records the folder and document it downloads in the domain download history without a host watching the queue. |
| `falseSpanAttribution` | Document attribution credits updates accurately, surfaces clock-ahead notices, and refuses to credit uncontained forged spans. |
| `falseSpanMetadata` | A forged false-span rename in folder metadata is voided once per reader and reported once without blocking later metadata sync. |
| `falseSpanMetadataRotation` | A folder whose metadata holds a voided false-span rename still heals its stale content-key bundle cleanly after a revoke via a content-key rotation. |
| `oversizedCreate` | A first write too large for one sync request stays queued with its reason and is refused by the harness rather than treated as a committed create. |
| `interruptedImport` | A document whose import was cut short, outlasted the wait, or could not read its file reaches the user's other device with everything typed into it since. A slow import's file follows, also after a restart. An ordinary import still sends one update, with its file. |
| `typingOverRemoteEdits` | A phone sending the whole note on every key press keeps words another device writes concurrently, both at the other end and at the same place, and both devices converge on the exact same text. |
| `rosterVouchedShare` | A member shares a folder or adds a group member using roster-vouched identities without a direct identity link, while rejecting unvouched users. |
| `attachmentAccess` | Multi-party encrypted attachment upload, byte-accurate download and `downloadHistory` recording, confidentiality after revocation and content-key rotation, removal propagation, and a concurrent attachment bind racing a peer edit (`409 attachment_document_changed`). |
| `documentPurge` | A signed remote document purge removes a peer's clean copy and detaches a copy with unsent offline edits read-only, while a bare `404` removes nothing; a lost purge response completes teardown from the signed purge proof after restart; purging one folder of a multi-link document preserves the surviving link. |
| `containerMoveReplay` | A committed folder move whose response is dropped (`after-response`) survives restart, settles via writer-projection replay with zero duplicate move requests or extra key rotations, and keeps the revoked peer excluded. |
| `moveSharedElsewhere` | A folder moves although this device never read the keys of the person it, or a folder below it, is shared with: another device shared it, or this one did before a restart. A share ends, or a member leaves a group, while folders below are shared with somebody whom the page does not name. A server that hides a person's newer device state gets no request. |
| `folderChangedMeanwhile` | A second device changes a folder's group between the first device's read and its request. The server refuses the move or the new folder as built on an outdated state, and the device reads again and sends it once more. A folder that is shared while another device renames it keeps the name and the share. |
| `takenBackMove` | A note or folder moved into a shared folder, with the response dropped, and then moved back leaves that folder on the server: its reader cannot read the next edit, and both devices show the same folder. A cancelled move sends nothing and shows where the note is. |
| `refusedFolderMove` | Recovery lists refused folder moves; a folder move refused because the mover lost `admin` while offline stays parked, lands once the access is back, and is tried only once per launch while it is still refused. |
| `organizationSyncPause` | Pausing sync on a joined organization holds uploads and downloads across devices while personal organization sync continues normally, then drains held edits and merges peer edits on resume. |
| `twoFactorEnforcement` | Admin 2FA enforcement returns `403 organization_two_factor_required` while holding queued edits; RFC 6238 TOTP setup with `rememberDevice` resumes sync and survives restart; a fresh install requires a second factor (`TwoFactorLoginError`) and signs in with a recovery code. |
| `deviceFirstCatchUp` | A settled device-first reload issues zero document syncs or writer-projection reads; after a peer edit it pulls only the edited document; a cut-short boot leaves a shared folder lane durably owed across reload; without an acknowledged connection, a restart still finds a peer's new document and edit, and lists no documents for a quiet folder. |
| `listingAfterKeyRenewal` | Removing a member renews a note's key under an unchanged access manifest: a restart still reads the edit a peer made meanwhile, once, and follows a peer's move after three renewals. |
| `firstSightOfFolders` | Fresh installs see every folder of their own and of a joined organization, also after a revoke renewed a key, and write to one seen only just now. A folder whose organization's policy read fails with 403 or 503 waits and then appears by itself, with no incident. So does one whose organization wants two factors, once the member has turned them on. |
| `firstSightAfterFounderChanges` | Fresh installs take a joined organization's folders after its founder lost a device, renewed their key, and handed the organization over; a note made then reaches other installs, and a restored backup reads it all. |
| `realtimeHints` | Real WebSocket `/events` ticket auth and `known_containers` authorization (rejecting unreadable folders), live `document_update_created` driving device-first sync, `resync_required` and hint cessation after subtree move or revoke, `shared_with_you` on grant, and socket closure (`1008 Session revoked`) on session destruction. |
| `billingPurgeRecovery` | Scheduled billing purge with owner multi-device convergence onto fresh deterministic replacement ids via `recoverPurgedOrganization` (including stale-offline plus fresh owner devices), re-invited members hydrating recreated folders as fresh shares without local SQLite collision or CRDT rebinding, and re-invited members syncing live via realtime without parking on pre-purge peers. |
| `billingBlocksSync` | A write that the API refuses with 402 names its organization to the billing gate, and goes out by itself once billing is active again. |

The table leaves out some scenarios. The
[coverage map](../../docs/developer/audits/bob-and-alice-coverage.md) lists every
test file, with what only the real API can show and what other suites cover.

Pin a reproducible open issue in a scenario file as a `test.failing` case.
It passes while the bug stands and fails once it is
fixed; convert it into an ordinary scenario then, as the scenarios above did
for [#2646](https://github.com/a2f0/tearleads/issues/2646),
[#2647](https://github.com/a2f0/tearleads/issues/2647),
[#2648](https://github.com/a2f0/tearleads/issues/2648), and
[#2651](https://github.com/a2f0/tearleads/issues/2651).

### Lost organization-create response

[#2893](https://github.com/a2f0/tearleads/issues/2893) is covered by
[`organizationCreationRetry.test.ts`](src/scenarios/organizations/organizationCreationRetry.test.ts),
with retries in the same runtime and after `Device.restart()`. The real
`POST /organizations` commits before the proxy withholds its response and
returns a transport 503. The SDK returns `null` and has not persisted the new
root. Opening the tree and refreshing its root lane discovers that original
organization and root; the same-input retry adopts it without creating another.
An exact resend of the original signed request returns the same successful
receipt. The former expected-failure canaries are now ordinary regressions.

Companion tests check commit, discovery, server membership IDs, local root IDs,
and retention. Setup failures fail the scenario. Server counts
come from this user's membership endpoint, not a global database row count.
Root discovery is not proof of profile/document hydration. Runtime restart
closes the engine and its database connection and reopens the same file; it
does not simulate a process crash. Realtime delivery and response-loss
frequency are untested.

Ordinary creation has its own durable intent/completion lifecycle and a
user/full-request-bound server receipt; it does not reuse native-restore or
replacement billing flags. See [retry semantics](../../docs/sync/request-budgets.md#organization-creation-retries)
for irreversible purge refusal, preserved newer local state and storage limits.

## Limits

- Devices do not connect to the `/events` realtime gateway unless a scenario
  opens a realtime socket (as `realtimeHints` does), so default scenarios learn
  about changes only when they pull. A device that lost write access may keep
  accepting local edits. It shows them, and sends them once its user may write
  again. The harness records those as the device's own refused edits
  ([`RefusedEdits`](src/harness/refusedEdits.ts)) and accepts them on that
  device and document alone while it lacks write access.
- Every device trusts identities on first use through the SDK's own pins. Some
  scenarios rewrite or withhold responses at the device proxy, such as
  `leaveRequestMembership`, whose server replays an old request. None models a
  fully malicious API. Database restores and tampering below the API live in
  [chaos-monkey](../chaos-monkey/README.md).

## Running

```sh
bun run --cwd packages/core build
bun run --filter='@tearleads/client-sdk' build
bun run --cwd packages/bob-and-alice test
```

The engine loads from `packages/core/pkg`, so rebuild `@tearleads/core`
after a Rust edit. `bun run --cwd packages/core build:native` renews only the
native library; the few scenarios on the WASM engine fail with the command to
run if that one is older than its source. The SDK resolves from
`packages/client-sdk/dist`, so rebuild it after an SDK edit. The package's test
preload ([`test/preload.ts`](test/preload.ts)) refuses to start when the
native library or the SDK is missing or older than its source, and omits
`TEARLEADS_TEST_FAST_SIGNATURES` so scenarios always sign with real ML-DSA-87
keys. `bun run check:package @tearleads/bob-and-alice` builds both for you.
