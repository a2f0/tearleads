# Client SDK: Runtime Behavior

Part of the [client SDK guide](../client-sdk.md).

## Sign-in lifetime

A successful explicit login and a host restore through
`session.setContext({ authToken, isAuthenticated: true, ... })` begin a sign-in.
Logout or removing the bearer with `session.setAuthToken(null)` retires it.
A non-null token-only update keeps the established sign-in. Verified token
renewal keeps existing work current, including pending principal write receipts.
The first sign-in adopts unclaimed device work. Later sign-ins receive fresh
workflow scopes over the identity's saved database and attachments.

The Rust engine renews its own session. When the API refuses the token with
`session_refresh_required`, the engine pauses its other requests, signs in again
with the enrolled device key, retries temporary failures with backoff, and then
repeats the interrupted sync work. One engine can serve several tabs, so the
result can be claimed by every host that held the replaced token. A host calls
[`bindEngineSessionRenewal`](../../../packages/client-sdk/src/engine-workflows/auth/engineSessionRenewal.ts)
to collect it. The same binding calls `session.renewExpired()` when the engine
cannot sign in alone, for example without an enrolled device key or when a
two-factor code is needed; that signs the user out if the host cannot renew
either. The engine reports which of these applies as `sessionStanding` in its sync
status. While it is `renewing`, a host request that meets the same refusal waits
for the engine, because a second sign-in would revoke the engine's new token. If
the engine is still retrying after 30 seconds, that request fails and the user
stays signed in. A read that the renewal cut short
[runs once more](./co-located-engine-worker.md#workflow-policies) when the
renewal has ended.

Nobody signs the answer to a sign-in or a renewal, so neither one changes where
new documents go. A host calls
[`bindEngineSessionRoot`](../../../packages/client-sdk/src/engine-workflows/auth/engineSessionRoot.ts)
to follow the root folder that the engine has verified for the selected
organization, and passes `session.documentContainerId` to everything that
creates documents or system folders. A renewal also leaves the user in the
organization they work in.

When a root-key sign-in or renewal fails its initial device enrollment
transiently (for example, offline, `5xx`, or a `409 user_device_state_conflict`),
a host calls
[`bindEngineDeferredEnrollmentRetry`](../../../packages/client-sdk/src/engine-workflows/auth/engineEnrollmentRetry.ts)
to retry enrollment in the same session on a bounded `[5s, 15s, 30s]` backoff
and immediately when connectivity returns. Permanent refusals and removed
devices are never retried, and healthy sign-ins send nothing. The app mounts it
in `CryptoSessionProvider`, and the
[scenarios](../../../packages/bob-and-alice/) mount the same binding.

A host can call `session.captureSignIn()` before asynchronous work and check
the returned predicate before applying its result. Passive restores pass
`"restore"` so an explicit login takes precedence. For confirmed logout,
`session.logoutRemote(onLocalLogout)` runs the optional callback after it clears
the session that initiated the request. The callback receives a predicate for
checking ownership again after each asynchronous cleanup step.

Host implementations of
[`BlobStore`](../../../packages/client-sdk/src/data/blobs/blobContracts.ts)
check the optional `assertCurrent` callback at the commit point for writes and
deletes. Adapters pass it through to their backing store. The SDK's OPFS store
checks before closing the staged file and aborts the write if its owning sign-in
has ended.

## Key rotation after a removed device

Removing a device gives its user a new key, but the groups the user belongs to
stay wrapped to the old one, which the removed device still holds, until an
administrator's install rotates them. A host calls
[`bindEngineKeyRotation`](../../../packages/client-sdk/src/engine-workflows/auth/engineKeyRotation.ts)
once per engine to have this done for the personal organization. The app mounts
it in `CryptoSessionProvider`, and the
[scenarios](../../../packages/bob-and-alice/) mount the same binding.

It looks for stale groups on every acknowledged connection, and after a removal
on this install that failed or whose rotation failed. A check reads local state
first. It sends nothing when this install knows of no new key, or when this host
has already checked the groups against the newest one. Otherwise the engine
reads the groups again and rotates those that are still wrapped to an old key.

The answer to a removal can get lost, or the app can close before it arrives.
The engine therefore stores a marker with the new key's number before it sends
the request; everything else is stored once the answer is there. While a marker
is stored, a check runs although no new key is known. The engine then reads the
user's own devices again:

- The server took the removal: the install gets its new key and rotates.
- The server did not: the marker is dropped two minutes after the request, when
  it can no longer arrive. Until then the check counts as failed and stays due.
- This install was itself removed meanwhile: its keys and the marker go.
- The devices cannot be read: the marker stays, and the check stays due.

An install knows of a new key if it removed the device itself, or if it has
signed in since. The answer to a sign-in names the newest state of the user's
devices. If that is not the state the install has stored, the engine reads the
devices in the same workflow, verifies them, and stores the new key. This
includes the sign-in that the engine does by itself when a session expires, so an
install that stays open hears of the key within 24 hours. A sign-in stands even
if this read fails, and the next one looks again.

A check waits until sync is quiet, for at most 10 seconds, and checks are at
least 30 seconds apart. A failed one stays due; its retries start at 30 seconds
and grow to 30 minutes. What a check costs is in the
[request budgets](../../sync/request-budgets.md#checks-for-stale-keys).

### Shared organizations

The same binding follows every shared organization that the user has not paused.
It asks the engine when the install connects, when an organization changed, after
a removal on this install, and every 10 minutes. Asking costs no request: the
engine decides from local state whether a look is due
([`key_look_schedule.rs`](../../../packages/core/crates/tearleads-engine/src/admin/key_look_schedule.rs)).
It is due once a day, 10 minutes after a change, and at once if the install
already knows of a newer key. It never is for a user who is no administrator.

A look does not start in the first 5 seconds of a connection, and it waits up to
two minutes for sync to become quiet. It reads the device chain of every member
and compares it with the keys that the groups are wrapped for. A group with an
outdated member gets a new key, which is wrapped for everybody's current one, and
its folders get new keys in the same commit. One run sends a limited number of
requests and rotates at most one group. Once no group is outdated, the look goes
on to the folders that are shared with a member by name, which no group's
rotation reaches
([`shared_org_rotation_direct.rs`](../../../packages/core/crates/tearleads-engine/src/admin/shared_org_rotation_direct.rs)).
It reads those of members who have replaced a key, and gives each one that is
still wrapped for an old key a new one, parents first. The engine keeps what it
has read until the look is finished, but drops it when the session ends or the
`Members` group changes, and reads a chain again after 10 minutes.

- **Nobody has to wait for an administrator.** An install that may change such a
  folder, and knows of the member's new key, gives the folder one before it writes
  there
  ([`people_with_newer_keys.rs`](../../../packages/core/crates/tearleads-engine/src/sync/people_with_newer_keys.rs)).
  To know, it first [asks the people whom the folder names](../../sync/request-budgets/questions-before-a-write.md)
  for their devices, at most once for each connection while the server announces
  the changes of that organization. If any of that fails, it writes under the old
  key. If it got no usable answer about somebody, it asks again after 10 minutes;
  if it refused the answer, which is a security incident, it asks again on the
  next connection. It tries a key that failed for a temporary reason, such as a
  busy server, again with the next write, and otherwise once the member has a
  newer key or the app was restarted. If the answer was lost, it reads the folder
  again first, as the server may have taken the key.
- **Sharing again waits for the new key.** Sharing a folder with somebody who is
  in it already names their newest key in the folder's signed state. Afterwards
  no install could tell that a removed device opens the folder's key, so the
  engine gives the folder a new one first
  ([`folder_key_share.rs`](../../../packages/core/crates/tearleads-engine/src/sync/folder_key_share.rs)).
  After a conflict it reads the folder and its people again and tries once more.
  If there is still no new key, nothing is shared. The app says so if a key may
  come later, for example from a busy server. Any other reason is returned as it
  is, and the app shows its general message, as it does before live sync has
  started, when the engine cannot give a new key at all. Only less access than
  before is granted all the same, under the old key; if the engine refused what
  the server said of the folder or its people, it records a security incident
  before it asks for that. Such a folder, and one that was shared again before
  the engine did this, keeps the old key until something else replaces it.
- **A failed read is an error**, not a look that found nothing. It is tried again
  with the pauses above and counts for no day. An answer that breaks off counts
  as a failed read.
- **Every recipient must be known.** A member whom this install has not verified
  itself, through a link, must be vouched for by the signed member lists, as when
  a folder is shared. If nobody does, the groups of this member keep their keys.
  An identity that contradicts the signed list is recorded as a
  `principal.group.rotate` security incident. This includes the other
  administrators: an install that has seen the founder's identity but never
  verified it leaves the rotation to another administrator's install.
- **A refused group does not stop the others.** This also holds for a group
  whose policy or rotation was refused. It is tried again at the next question
  after the organization changed, a newer key became known, or the user verified
  a member through a link: the refused one, or an administrator who vouches for
  them. Without such a sign, it is tried again after 10 minutes, and each further
  refusal doubles the wait, up to a day.
- **A refused folder does not stop the others either.** It keeps its key if one
  of its readers is refused, if this user may not change it, if the install does
  not know who signed its last change, or if other changes overtake it twice. The
  readers of folders above and below that get new keys with it count too. It is
  recorded and tried again like a group, but `getGroupKeyRefusals` and the banner
  name only groups.
- **The member supplies only a public key**, in their own signed device list. The
  installs that look make the new keys of groups and folders. A list that a
  removed device extended is refused, and so is one that leaves out a removal
  that this install has seen. Which folders are shared by name comes from the
  directory, which nobody signs. It only says where to look: the readers come
  from the folder's signed state.
- **A policy that contradicts a pinned user is an incident.** A policy whose
  signer this install has never seen is not: the install cannot check it, so it
  leaves the rotation to another administrator. Nor is a folder whose last change
  the install cannot check for lack of such a group, if the group has access to
  that folder or to one above it. The folder's other groups keep their keys then.
- **So is a list that contradicts an earlier one.** If the server shows an older
  device list or policy than the install has seen, the engine asks once more,
  because a newer answer may have arrived in between. What still contradicts is
  refused like a wrong signature.
- **Leaving ends a look.** So do pausing the organization, signing out, and
  closing the app. What the engine still answers then counts for nothing, and
  the refused groups are no longer listed.
- **The user is told.** `getGroupKeyRefusals` lists the groups that keep their
  keys and the members it is about, also after a restart. The app names both in
  a banner above the taskbar and in the Security tab.
- **Two administrators at once** are no problem. The server accepts the first
  commit. The other install reads the new state and finds nothing left to do.

What it costs, and how long a removed device can still read, is in the
[request budgets](../../sync/request-budgets.md#the-daily-look-at-shared-organizations).

## Request scope

A workflow can pass its `stillCurrent` predicate with a request. Once the
predicate returns false, for example after an organization switch, a new
sign-in, or a store generation change, the request is retired:

- It does not renew the session or replay.
- Its response, even a success, and its reachability diagnostics are dropped.
- A blob download stream delivers no more bytes.

These requests pass it:

- the writer-projection reads of document creates, purges, syncs, link-set
  mutations, and attachment uploads and hydrations, and the read that adopts a
  create whose response was lost
- the projection reads of container creates, shares, moves, revokes, rekeys,
  and purges, including a create's stale-path refetch, a share's repair of a
  stale chain above it, a custom-named group's metadata read, a rotation's
  carried descendant rekeys and rematerialized levels, the probes of a
  document move that cites a vanished container, and a link-set mutation's
  target container
- the projection reads that verify a hydrated destination, and an attachment
  verifier's one proof refresh
- attachment uploads, downloads, relink ciphertext reads, and detaches
- signed container creates, recitations, moves, revokes, rekeys, deletes, and
  user and group shares
- document sync submits, purge requests, and purge proof reads
- organization read-model pages, policy-history pages, public principal-history
  pages, and pending blob deletion listings

Concurrent writer-projection reads still share one fetch and its cached result.
The shared fetch stays current while any of its callers is current. A container
mutation adapter receives the scope as the `stillCurrent` option of
`getContainerWriterProjection`; the built-in API client honors it. A listing
read, which cites the manifests a listing holds, does not also take a scope.

Journaled principal-policy writes do not pass it. These are group policy
commits, including the commit a group share makes when it mints keys, and group
creates and deletes. A retired request reports `cancelled`, and the journal
clears its saved request on that refusal even when the server may have
committed the change. These writes keep their outcome classification and are
bound to the sign-in instead. Principal-policy and policy-history requests use
the principal-history transport, which honors `stillCurrent` like any other
request; document purges and purge proof reads rely on it. Current
principal-policy reads pass no scope: given any option, a principal-policy read
skips the shared deduplicated fetch. Public principal-history pages have no
shared fetch, so each recovery passes its own scope with them.

An attachment upload checks its organization's sync pause before each stage or
part request. A pause stops the upload and returns `null`. A stage created
before the pause can be resumed.

## Document persistence notifications

[`PersistedDocumentListener`](../../../packages/client-sdk/src/stores/documents/types.ts)
supplies a summary and `placementChanged` flag. Creates, identity changes, and
structural relinks set it, including [document links](document-links.md) that
retain the preferred container. Placement changes invalidate in-flight
device-first reads; ordinary content saves allow an initial read before the
trailing refresh.

## Organization policy history

`client.organizations.loadPolicyHistory(beforeVersion?)` returns at most 32 rows,
newest first, each with its signer and what it changed. The Rust engine reads and
verifies them
([`policy_history_page_step.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_page_step.rs))
at the organization state hash of the local read model. Sync may already have
verified a newer head than that one: the history is then read up to the local
[checkpoint](../../glossary/sync.md#checkpoint), and must still contain the head
the read model names. The signed directory of
each version comes from `GET /organizations/:organizationId/policy-history` and
must be the one that version signed. The group versions it names come from the
verified histories this device holds, and otherwise from the server, with
[Admins](../../glossary/principals.md#organization-admins-group) first because
the states of the other groups cite them. This read endpoint is available to
current organization members, including non-admin members.

`OrganizationPolicyHistoryEntry.groupChanges` describes group creation,
deletion, membership, grants, and key rotation; `null` means the server gave no
answer about the groups. The server keeps the own history of a deleted group to
itself. If a page needs it, the `changes` and `grantChanges` of that group are
`null`, and the other groups on the page keep theirs. The exported
[`OrganizationPolicyGroupChange`](../../../packages/client-sdk/src/workflows/organizations/policyHistory/policyHistoryTypes.ts)
and `OrganizationPolicyGrantChange` types describe those details. They are
derived on every read and not persisted; only the verified group histories behind
them are. The app resolves current group names and roster profile names through
local projections; missing or deleted names fall back to identifiers.

Without an answer from the server, the newest page is `null`, or keeps its
verified rows and reports unavailable group details. An older page fails instead,
so that it can be asked for again. A history that fails verification is always an
error. Authoritative access denial purges organization presentation through the
access-revocation path.

## Retained folder recovery

Container document queries expose `listRecoveryFolders` and
`discardRecoveryFolder`. The exported
[`RecoveryFolder`](../../../packages/client-sdk/src/workflows/container-contents/documentQueries/types.ts)
carries a revision token covering the retained metadata and affected placement
intents. Discard commits only while the container remains absent and that
revision is unchanged. Explorer shows these copies alongside local folders whose
parents disappeared; local folder actions can move them to a surviving parent.
Explicit container refresh resets all discovery lanes, allowing fresh verified
state to restore a folder without waiting for a timestamp change or an
access-restoration event.

`ContainerDocumentQueries.listRecoveryFolderMoveIds` lists queued folder moves
whose local destination parent is unavailable. Recovery uses it to distinguish
local work from shared folders with inaccessible parents.

## Durable principal-history recovery

The Rust engine reads and verifies principal histories.
[`PolicyHistoryReadStep`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_step.rs)
verifies one principal's history, and
[`PolicyHistoryPageReadStep`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_page_step.rs)
reads a page of an organization's history together with the groups that its signed
directories name. See [recovery](../principals/principal-history-recovery.md) for
what is saved and how it is used again.

In a terminal [purge verification](../../sync/document-purge-verification.md),
only the complete purge commit admits its public observations together with
local document teardown, under the original lifetime guard. Requests to
`RemoteDocumentService.purgeRemoteDocument` and deletion handlers accept
`warmReferencedPrincipalPolicies` and `stillCurrent` for that purpose. For a
newer local policy pin, purge also calls `resolveReference` with
`preferLocalHistory: true`: reuse authenticated local ancestry, then recover
through ordinary authorized pages if needed. This connection never advances the
recovered newer head or extends the purge grant. Standalone hosts should honor
that preference so retained evidence works after current access is lost.
Attachment detach, hydration, retained-wrap checks and relinking accept the same
private policy warmer and operation-lifetime guard; the document store supplies
both.

[`policy_history_persist.rs`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_persist.rs)
retains exact acknowledged current policies and recovery progress atomically
with their checkpoints. `initialGroup: true` permits an actual version-one group
genesis with a null predecessor, only when the same transaction includes its
exactly binding directory acknowledgement. The runtime verifies the signature,
artifacts and strict Admins authority before publishing either policy; existing
pins and prefix conflicts are preserved. Its predecessor, custody and receipt
requirements are documented in [current
mutations](../principals/principal-current-mutations.md).

Before sending a mutation, the engine captures sealed predecessor evidence from
[`principal_history_stages.rs`](../../../packages/core/crates/tearleads-client/src/repos/principal_history_stages.rs)
and
[`principal_policy_checkpoints.rs`](../../../packages/core/crates/tearleads-client/src/repos/principal_policy_checkpoints.rs)
(null only for a newly created group). A newer authenticated prefix must prove
the exact receipt belongs to its history; its progress and checkpoint remain
monotonic. Concurrent local publication retries retention without resubmitting
the request.

Batch acknowledgement inputs and signed-grant retirements persist through
[`principal_policy_checkpoints.rs`](../../../packages/core/crates/tearleads-client/src/repos/principal_policy_checkpoints.rs)
and
[`principal_history_stages.rs`](../../../packages/core/crates/tearleads-client/src/repos/principal_history_stages.rs).

`client.organizations.loadGroupPresentationDetails(groupId, beforeVersion?)`
returns the group's local members and at most 32 rows of its history, read the
same way as the [organization's](#organization-policy-history). Pass
`policyHistory.nextBeforeVersion` to load the next older page; null marks
genesis. The version before the oldest displayed row makes that row's membership
diff accurate. Without a session or an answer from the server, `policyHistory` is
null and the members stay. They also stay when the history is refused, with the
reason in `policyHistoryError`. Older-page calls return `members: null`, do not
reload the member list, and reject when they fail.

## API Request Counts

`tearleads.apiRequests` records HTTP attempts from client creation, grouped by
operation method/path template and the signing fingerprint at dispatch. Use
`getSnapshot(fingerprint)` and `subscribe(listener)` for current counts, or
`reset(fingerprint)` to start a new measurement. A null fingerprint counts
requests made without an identity. Each retry is a separate attempt; cached
reads and WebSocket messages are excluded. Success/failure describes HTTP and
connection outcomes, not later body parsing or cryptographic verification.
Response headers end the in-flight measurement; bodies are never consumed by
instrumentation. No request URLs, queries, bodies, or tokens are retained.
`getReportedFailures(identity)` separately counts failures that a workflow
surfaced as unrecovered (via `failure.report()` or batched `reportError`),
excluding conflicts and renewals that the SDK handled and retried cleanly.

Rows also time attempts until headers, failure, or cancellation: `duration` has
p50/p95 over the latest 256 plus count, total, and max since reset.
`serverDuration` and `databaseDuration` summarize the API's
[`Server-Timing`](../api/api-request-cost.md) `total` and `db` (I/O wait on Workers),
null until a response reports them.

Hosts can pass an
[`ApiRequestMetrics`](../../../packages/api-client/src/apiRequestMetrics.ts)
instance as `apiRequestMetrics` to keep counts across SDK disposal/recreation;
the app keeps one per API/identity namespace for the page's lifetime, shown in
System Monitor's **API Requests** tab, whose toolbar **Reset request counts**
calls `reset`. Reset discards earlier in-flight completions without affecting
the requests themselves. This telemetry never uses durable storage or a remote
diagnostics service.

**Copy report for support** includes these counts and client/server/database
timings even when another System Monitor tab is active. Its **Environment**
section also includes every workspace package's version from the client
build; these are not live backend package versions. **API Version**
separately identifies the backend response most recently received.

## Explorer hydration and pending downloads

Explorer queries omit remote document shells until content is present, including
paginated counts. Explorer requests direct summaries with
`loadDocumentSummary(id, { requireHydrated: true })`; ordinary identity reads still
include shells. Orphan-route identity checks use the scoped
`loadOrphanedDocumentSummary` read before requesting `requireHydrated: true`
content. `ContainerNode.metadataReady` is false
for remote folders awaiting metadata; consumers can hide these nodes without
removing their sync registrations. Such a folder's name and icon are
placeholders, so `ensureSystemContainer` leaves its icon alone until the
metadata arrives, and its
[icon edit](../../../packages/client-sdk/src/engine-workflows/containers/engineSystemContainerOps.ts)
never writes a name. `containerContents.documentQueries()` exposes
`listPendingDownloads()` and
[`PendingDownloadQueueItem`](../../../packages/client-sdk/src/workflows/container-contents/documentQueries/types.ts)
for known document and folder metadata pulls (initial hydration or remaining
pages), including durable errors. The queue does not estimate undiscovered
objects or on-demand blob reads. The SDK keeps the downloads that finished in
each
[`DomainScope`](../../../packages/client-sdk/src/data/shared/domainScope.ts),
newest first, like the sync coordinator keeps its lanes: in memory, from scope
creation, whether or not any view is watching, and gone on reload. It records
one as
[`CompletedDownloadItem`](../../../packages/client-sdk/src/data/sync/downloadHistory.ts)
when a queued document's pull drains (a key-rotation recovery pull included), a
queued folder's metadata pull drains, or a file slot gets its first local copy.
A one-page sync of already-stored content is not a download; an update that
pages is queued until its last page lands, then recorded like any queued pull. A
row that left the queue because it was deleted, detached, or reset is never
recorded. Each says where to open it: a document's projected `containerId` (null
when orphaned), and a file's `storageKey` and `blobId`. Read it through
[`getDomainDownloadHistorySnapshot`](../../../packages/client-sdk/src/data/sync/downloadHistory.ts)
and
[`subscribeToDomainDownloadHistory`](../../../packages/client-sdk/src/data/sync/downloadHistory.ts),
and drop recorded completions with
[`clearDomainDownloadHistory`](../../../packages/client-sdk/src/data/sync/downloadHistory.ts).
[`getOrCreateDomainDownloadHistory`](../../../packages/client-sdk/src/data/sync/downloadHistory.ts)
returns the scope's history object, mirroring how the Rust engine tracks sync
lanes in
[`coordinator.rs`](../../../packages/core/crates/tearleads-engine/src/sync/coordinator.rs);
its `recordCompleted` exists for host tests, since the SDK records downloads
itself.

## Runtime restart

A Loro runtime failure, such as a WebAssembly trap, can leave the module
unusable for the rest of the page, and only a new page loads a fresh one
([Loro runtime failures](../../sync/advisory-op-spans.md#loro-runtime-failures)).
The update that failed waits for this device's next lifetime, so the SDK asks
its host for a restart. The Loro runtime health state machine
([`subsystems/loro.rs`](../../../packages/core/crates/tearleads-client/src/subsystems/loro.rs))
tracks `healthy`, then `restartRequired` after the first failure, `draining`,
and `ready`.

The SDK never restarts the page itself. When the user asks to, the host drains
active Loro read windows
([`transition_loro_runtime_health`](../../../packages/core/crates/tearleads-client/src/subsystems/loro.rs))
and then reloads at once. It moves to `draining`, admits no new Loro read window
until the open ones close, or until a 10-second wait ends, and resolves at
`ready`. It still admits none for a 5-second hold, so the reload finds no window
open. It never rejects, a second call while one drains joins it, and in a
healthy page it resolves at once. A window still open at the reload ends with
the page hidden, so the next lifetime counts nothing for it. A window asked for
meanwhile waits at most the window gate's 30 seconds and then opens. A host that
keeps the page after `ready`, as a browser does when its user cancels the unload
prompt, admits windows again once the hold ends, and the status returns to
`restartRequired`, so the host may prepare again.

The app shows a notice with a Reload button and reloads only on that press.
It first waits up to 10 seconds for open documents to write their edits to
SQLite
([`hasPendingEngineDocumentWrites`](../../../packages/client-sdk/src/engine-workflows/engineDocumentWritesRegistry.ts),
for every runtime in the page), and looks again once the SDK has drained, since
the user may type meanwhile. Native shells ignore the unload prompt, so if edits
are still unsaved it asks before reloading and losing them. Once its user
chooses to reload anyway, that reload skips the page's own unload prompt in
browsers that dispatch it inside `location.reload()` (Chromium and Firefox;
Safari dispatches it later, so it still asks). A step that throws offers the
press again or a reload anyway. `location.reload()` returns before the page
unloads, so the notice waits on "Reloading…" until the status returns to
`restartRequired`. The notice takes its own row above any billing warning, so
both show. The command line runs one lifetime per command, so its next command
is fresh.
