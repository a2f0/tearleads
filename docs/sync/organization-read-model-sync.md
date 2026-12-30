# Organization Read-Model Sync

[Organization](../glossary/principals.md#organization) administration is
server-authoritative but local-first for presentation. The client keeps
normalized SQLite [projections](../glossary/sync.md#projection-row) and reconciles
them from one organization-scoped, cursor-ordered feed.

## Authority boundary

The read model contains display and navigation data. It is not an authorization
or cryptographic input. Signed
[principal policies](../glossary/principals.md#principal-policy-state), verified
[access manifests](../glossary/access.md#access-manifest), wrapped key
[envelopes](../glossary/keys.md#member-envelope), and
[anti-rollback checkpoints](../security-guarantees/boundaries.md#rollback-and-split-view)
remain authoritative.

The signed organization-policy payload carries a version-2 authority descriptor
binding the organization to its immutable reserved `Admins` and `Members`
group IDs and to an exact sorted directory of every current group policy
[head](../glossary/sync.md#head). Provisioning and later organization-policy writes
must match the reserved IDs and authoritative group set. The reserved `Admins`
policy contains direct `admin` users only, so clients can verify its complete
chain without consulting roster or group-catalog projections.

A personal organization belongs to the user whose server-side
`defaultOrganizationId` names it. That user must remain in `Members` and retain
the `admin` role in `Admins`, even when another admin signs the change or the
owner tries to leave. The API rejects violating policy commits with 409 before
writing either signed successor or advancing the read-model cursor. Custom
organizations and ordinary groups carry no such owner constraint.

Directory rows expose `isPersonalOrganizationOwner` for UI affordances,
including when another admin views the owner. It is independent of
requester-relative `isSelf`, required in the response, and persisted as a
non-null boolean in the local directory cache. It does not replace the
server-side membership invariant. Account deletion and organization purge are
separate lifecycle operations from roster removal.

Deleting a group requires a signed organization-policy successor that removes
its directory entry. The durable tombstone prevents the deleted ID from being
recreated, while the directory remains an exact set of active group heads.

Supported group mutations submit the group successor and matching organization
successor to one atomic API operation. Group creation likewise commits the row,
initial group policy, and signed-directory successor in one transaction. Sharing
and key-[rotation](../glossary/keys.md#rotate) probes consume the signed directory,
not the read-model group lane, and reject a current group response whose head
differs from the committed entry.

Every signed principal-state header carries a required `externalAuthority`
field, which verification checks on every state. Directly authorized states use
`null`; externally administered organization groups cite the exact signed Admins
head used to authorize that state. Historical citations are checked against
exact signed Admins history without in-chain rollback. The API requires current
Admins authority at commit; delayed histories remain verifiable after Admins
advances, including on checkpointed devices.

Explorer writes must obtain the exact verified policy and access state needed to
unwrap keys and encrypt content. They must never infer authority from a cached
roster, membership, [grant](../glossary/access.md#grant), or administrator row.
Verified policy data may enrich the UI projection; the UI projection never feeds
keying decisions. Locally, each projected roster binds to a principal-state
hash: member rows carry the hash of their group's membership head, which a
visible group row records next to its policy head and the organization state row
records for the reserved `Members` group, beside the organization policy head.
That binding is a projection-integrity check, not a substitute for verifying the
signed principal policy.

The projection and verified policy tables may share a physical SQLite database,
but they use separate types, persistence modules, and dependency paths.
Requester-relative fields such as `currentUser.isOrgAdmin` and `isSelf` are
session metadata. Clients derive or hold them outside organization-global rows:
with each read of the stored model, the engine answers whether the requester is
in the stored `Admins` group or owns this personal organization.
Every feed response carries `currentUser` at the top level, even when no lane
changed, so one identity advancing the shared cursor cannot strand another
identity's requester state.

A feed request screens the caller with one statement before taking the
organization's shared head lock: the organization must exist, and the user must
appear in the current stored projection of its reserved `Admins` or `Members`
group. Under the lock, the server then verifies the signed `Admins`, `Members`,
and organization policies once; that verification is the authoritative access
decision. A caller without access therefore never holds the lock while signed
policy verification runs.

## Ordering and replay

Every authoritative mutation that changes an
[organization read model](../glossary/principals.md#organization-read-model)
increments its `organization_read_model_heads` cursor and, in the same update,
stamps each lane it changed with the new cursor value (`directory_cursor`, `groups_cursor`,
`group_memberships_cursor`, `grants_cursor`, `organization_policy_cursor`). A
membership change also stamps the changed group's `groups.membership_cursor`,
and a group deletion stamps its tombstone's `deleted_cursor`. All of it happens
in the source mutation's database transaction, so the counter and stamps roll
back with the mutation. The update holds the head row lock until commit, so
same-organization writers are serialized and cursor allocation order is commit
order: no reader can see stamp N committed before stamp N-1. Every group stamp
is written after the head update, under that lock.

The cursor is not a global database sequence: Postgres sequences are
allocation-ordered and do not roll back, so a transaction could reserve cursor
10, another commit cursor 11, and a client could advance past the
later-committing 10. A transactional organization head removes that race.

Mutation workflows stamp only after actual domain transitions. Exact policy
replays and no-op conditional updates advance nothing. A stamp records only that
its lane or group changed after a cursor, never what changed, so a delta
reloads that lane or group's current state. Invalidation is at-least-once:
duplicate invalidations are safe because projection application is idempotent,
and a transition from A to B and back to A still reloads the final state.

A [principal](../glossary/principals.md#principal)'s members are users, never other
principals, so a membership edit invalidates exactly the one principal it names.
This bounds reverse invalidation fanout: no group-in-group edge can propagate an
edit, and no standalone or cross-organization group can widen a change's blast
radius.

Deleted organization group IDs are never reused. Deletion writes a durable,
domain-owned group tombstone in the same transaction as the hard delete and its
read-model stamps. Policy replay and catalog creation consult that tombstone's
existence; the `deleted_cursor` stamp on it is display-sync metadata and never
alters cryptographic or lifecycle decisions. Organization purge tombstones every
remaining group without a stamp because the purged organization's read model is
deleted with it.

Protocol version 6 includes these lanes:

- `directory`: roster and profile-binding rows with each member's signing and
  encapsulation key fingerprints, plus each member's pending signed leave
  request (see [organization
  memberships](../principals/organization-memberships.md)). Rows carry no public
  keys: a client takes keys only from its trusted identity store. A row may name
  the member's [newest key epoch](#newer-member-keys);
- `groups`: visible group catalog rows and state-head summaries;
- `groupMemberships`: state-hash-bound membership projections for individual
  groups, including the reserved `Members` group that is hidden from the group
  catalog. Each member names only its user ID and role;
- `grants`: a whole-lane replacement of [container](../glossary/access.md#container)
  access presentation rows;
- `organizationPolicy`: the current organization policy head used only to
  determine whether separately verified local policy history is current.

Grant lists and group-container views filter the local grants lane. User details
are derived locally from the directory, the complete cycle-safe membership
graph, the visible group catalog, and grants. Hidden groups remain traversal and
grant inputs even though they are omitted from the displayed group list.
The engine names the folder and the group of each grant. The folder's name comes
from local encrypted metadata, and only if the page may show the folder. The
engine also keeps the order in which the server lists the lanes. Data usage
remains a separately refreshed aggregate: one local row per requester, whose
category breakdown is re-validated against the response schema on every read and
purged when it fails. Organization and group policy history may be rendered from
the separately persisted, verified policy bundle only when its principal ID,
state hash, version, key [epoch](../glossary/keys.md#epoch), key fingerprint, and
member count exactly match the corresponding read-model head. Missing or
mismatched policy state triggers one canonical verified-policy request;
projected policy heads, membership, and group metadata never become
cryptographic inputs.

Grant `updatedAt` is access-head time, not the container content timestamp.
The grants lane lists a container only while its current manifest head has
direct grants, so a container mutation stamps the lane only when it can change
a listed row: the previous or the new manifest of the mutated container grants
directly, or a move carries a descendant whose current manifest grants
directly (moves rewrite descendant depth). Re-citing, moving, or deleting an
ungranted container with no granted descendant leaves the lane unstamped and
publishes no hint. Ordinary [document](../glossary/content.md#document) or
[blob](../glossary/content.md#blob) content writes do not invalidate it. This
avoids turning content sync into organization-wide grant fanout.

`directory`, `groups`, `grants`, and `organizationPolicy` deltas replace the
whole lane. The client stores a directory delta by writing only the rows that
differ from its stored lane and deleting users the lane no longer lists. A
`groupMemberships` delta replaces each changed group's state-bound membership
head and deletes each tombstoned group.

### Newer member keys

When a user removes a device, they get a new key, and every group they belong
to still wraps to the old one until an administrator rotates it. The optional
`userKeyEpoch` of a directory row says which key epoch the server's newest
[device state](../developer/user-device-state.md) for that member has. It is a
hint and nothing more. A client that writes in a folder which it may give a new
key [asks the folder's people first](./request-budgets/questions-before-a-write.md),
and does not repeat that with each write. If the hint is newer than the epoch
that the folder names and than what the client has verified, it asks at once, once
for each hinted number. It reads and verifies the member's device chain then, and
never wraps to a key because of the hint. An administrator's client also starts
its [look at the member keys](./request-budgets/shared-key-look.md) at once if
the hint is newer than the epoch that a group is wrapped for, and once as long as
the hint stays the same. A server can leave it out or lie about it, which changes
only when a client asks.

A device state that opens a key epoch stamps the `directory` lane of every
organization its user is an active member of. This is the one stamp outside the
source mutation's transaction: an organization mutation locks its head before
the members' device chains, and a device commit holds its chain, so stamping
inside the commit could deadlock. The stamps follow the commit, one short
transaction per organization, each waiting at most two seconds for a busy head.
One that fails is reported and leaves the device change as it is. The row is
then right in the next directory the client reads for another reason.

## Protocol versioning

Responses and opaque cursors carry version 6. Response validation accepts only
the exact version 6 lane shapes, and the server rejects other cursor versions.
The grants lane contains only same-organization groups and active users. Local
storage contains the current projection schema and is populated through this
snapshot and delta contract.

## Snapshot and delta contract

A client without a cursor requests an atomic full snapshot. A client with a
cursor, which it treats as an opaque string, requests the lanes stamped after
it. Responses include an opaque `nextCursor`, `hasMore`, and unconditional
requester metadata; the client advances its cursor and requester row in the same
local SQLite transaction that applies the page. A concurrent response already
applied at the same cursor may still update its own requester row. A stale
response updates neither.

A snapshot carries a membership head for the reserved `Members` group and for
every stateful visible group, including groups with no members. Each head
contains the complete ordered member list and the exact principal-state hash;
snapshot `deletedGroupIds` is empty. A membership delta is entity-level rather
than a member patch: `groups` contains the complete replacement for each group
whose `membership_cursor` is after the request cursor, while `deletedGroupIds`
removes groups whose tombstone `deleted_cursor` is after it (and any stamped
group row without a current state). Unchanged memberships are omitted.

The client applies group summaries, membership heads, member rows, grants,
requester metadata, and the cursor in one SQLite transaction. Every stateful
visible group must have a membership head whose hash and member count match its
group summary, and the reserved `Members` head must be present. Duplicate grant
identities or a scope/binding mismatch rejects and rolls back the whole page,
including cursor advancement.

Stamps are fixed-size columns on rows that exist anyway, so the feed keeps no
history and needs no retention. Any valid cursor at or below the head therefore
receives a delta, however old. A valid cursor ahead of the head cannot come
from the organization's committed history; it receives reset semantics, and the
client atomically replaces the organization's projection from a new full
snapshot. Applying the same response more than once is a no-op.

### Committed deltas

A group create, a group policy commit, and a share also send the cursor the
client's projection holds, as the `readModelCursor` query parameter. It stays
out of the body, which a stored receipt binds, so a retry holding a newer
cursor still replays. Inside the mutation's transaction, after its last write,
the server serves that request's delta only when the transaction stamped the
organization and the held cursor is the head its first stamp advanced from.
It then runs the feed's own screen, head read (the writer's exclusive head
lock already covers it), verified access decision, and lane reloads, so the
response carries in `readModel` exactly the page a feed read from that cursor
returns once the mutation commits. A group write stamps the head more than
once (a roster enrollment stamps `Members` too), so the delta is built after
the final stamp and its `nextCursor` is that final cursor, the one the
request's hint names. An unreadable cursor or one for
another organization, a cursor behind that head, a replay that stamped
nothing, and an access decision the feed would refuse all leave the field out;
a refusal reaches the client through its own feed read instead. The read runs
in a savepoint and verifies only prepared principal history, so it never walks
cold history under the writer's lock, and any failure in it omits the field
while the mutation commits as before.

The client applies a committed delta through the ordinary apply path, only once
the mutation's acknowledgement verified and only while its projection still
holds the cursor it sent. The acknowledgement validates without the delta: a
malformed delta, one for another organization, or a failed apply is only
forgone. A group create and the membership and revocation commits use it as
their post-commit read. A realtime hint the presented cursor already covers
needs nothing more; otherwise its cursor check waits, for at most ten seconds,
for this device's own mutations in flight in the same session that could be
the commit it names (a share stamps one cursor past the one it sent), and
applies the deltas they carried, so the hint naming such a commit costs no read;
it stops waiting once a delta covers the hint. Each delta applies once:
whichever of the hint check and the mutation's own read claims it first applies
it, and the other shares that outcome while it is still the presented cursor of
the same session, else reads. A refresh
that meets a delta being applied reads the feed after it. A missing,
omitted, or no longer applicable delta leaves today's path: the post-commit or
hint read requests the feed, and a lost response leaves the cursor behind so the
hint still reads.

Network, server, and response-shape failures retain the last-known-good local
snapshot, but reconciliation returns `undefined`, not that cached snapshot.
Local loaders can still present the retained data; a failed pass must not count
as caught up or suppress the UI's post-mutation retry. A `403` or `404` coded
`organization_presentation_access_denied`
purges the organization's projection; an uncoded or unknown failure does not. A
warm client discards its cursor for a fresh snapshot only on
`400 organization_read_model_cursor_invalid`.

At most one pass over an organization's feed is in flight, whether background
sync started it or a user's action did. Two would race on the cursor, and the
older answer could land last. The engine refuses the second until the first
settles (`PerOrgReadModelExclusivity` in
[`SyncHttpSlotConcurrency.tla`](../../formal/tla/document-sync/SyncHttpSlotConcurrency.md)),
and callers in one client share a pass that is already running. Passes over
different organizations may overlap.

## Realtime behavior

WebSocket messages are [content-free hints](../developer/api/realtime-hints.md).
An authenticated client always declares `known_organizations` for its active,
unpaused organization once credentials are installed, carrying its locally held
`readModelCursor` when present. The gateway authorizes the declaration, indexes
the socket, and echoes the organization's current `readModelCursor` in
`known_organizations_ack` whenever the declaration named one. When local and
acknowledged cursors match, the client sends zero
`GET /organizations/:organizationId/read-model` requests; otherwise it enqueues
one delta or snapshot catch-up. A paused active organization is never declared
and sends no organization read-model or background policy requests until
resumed. Foreign organizations stay demand-scoped over HTTP without displacing
the active organization's WebSocket subscription; switching the active
organization declares the new active organization.

After the active organization's read model settles, a low-priority warmer
([`sync_org_policy_warm.rs`](../../packages/core/crates/tearleads-runtime/src/sync/sync_org_policy_warm.rs))
runs once realtime is acknowledged and foreground/rotation work is quiet.
[`is_org_policy_window_warm`](../../packages/core/crates/tearleads-engine/src/admin/policy_history_page_cache.rs)
verifies local SQLite warmth with zero HTTP (organization history, bound
directories for the latest 32-version window, and cited group heads) and warms
only missing entries plus unread custom group names; foreign organizations and
older `beforeVersion` pages stay on-demand.

Explorer presentation loaders read the SQLite projection only. They do not
reconcile as a cold-miss fallback; the active-organization WebSocket
subscription and delta catch-up above are the network owners and repaint
consumers after the atomic projection update.
Roster and attribution display names are joined only from already-persisted
local contact summaries. Roster profiles carry member PII: the
`Roster Profiles` system container stays under the organization root with no
direct grants other than the Admins group at admin (grants placed on the
organization root still inherit down the container tree). Container document
listings serve bound roster profiles only when a caller with container `admin`
access (`effectiveAccessLevel === "admin"`, covering Admins group members and
any direct `admin` grant on the organization root) lists that container itself,
withholding bound profiles from `read`/`write` callers and from every other
container. Writing a roster profile republishes the `Roster Profiles` container
row's `updatedAt` (a coarse write-time signal visible to callers with inherited
root access, while bound profile ids and contents remain withheld from
`read`/`write` callers). Admin devices therefore discover and pull new and
updated roster profiles in the background through normal container-document
sync, while non-admin `read`/`write` callers neither owe document-lane listings
for that container nor treat its empty listing as coverage. If a caller is
later promoted to `admin`, the paired unwatermarked `idsOnly: true`
root-membership sweep propagates `admin` to `Roster Profiles`, resets its
document-lane watermark, and records an owed listing
([`TLP-03-R15`](../protocol-specification/tlp-03-container-access.md#root-membership-access-propagation-and-idsonly-discovery-tlp-03-r15),
[`RootAccessPropagation.tla`](../../formal/tla/document-sync/RootAccessPropagation.tla))
so the container catches up through normal reconciliation (with Org
Manager's missing-profile fallback covering any profile not yet pulled). When
Org Manager mounts for an admin before background sync has persisted every
profile, it still falls back to pulling missing rows (one at a time, at most 32
per roster load), binding each beneath the existing roster-profile container
without provisioning it, and never opens or synchronizes a profile this device
already holds merely to render the roster. Non-admins never read or hydrate
roster profiles. Explorer preserves the local-only behavior for non-admins. For
an organization admin viewing document attribution, Explorer may open and probe
only contributor profile documents already named by the organization projection
and already located beneath the existing roster-profile container; it never
provisions that container. Hydration is
disabled-first, cumulatively capped at a sticky 32 contributors per document
across at most 32 recently viewed documents, attempts each probe at most three
times, and is cancelled when the authenticated organization scope changes.
Until a profile persists locally, attribution falls back to the
contributor's user ID. Opening the selected
profile editor remains an explicit document operation and may synchronize that
one selected profile.

Demand is exact to the authenticated domain, organization, and user scope.
Offline consumers may keep rendering their last-known-good local projection, but
they do not reconcile or declare live interest. Returning online lets the socket
interest declaration own the normal single catch-up pass. The gateway
acknowledges that declaration only after authorization and socket indexing, and
the client starts HTTP catch-up only after the matching acknowledgement. This
ordering prevents a committed feed event from falling between catch-up and live
routing. A denied acknowledgement still drives HTTP reconciliation so its coded
403 or 404 response purges stale local policy and keying material. Declaration
authorization is deadline-bounded and [fails closed](../glossary/access.md#fail-closed)
with that same denied acknowledgement, so one stalled access check cannot strand
catch-up or delay organization events for other connected recipients
indefinitely. If realtime remains unavailable, a bounded HTTP fallback refreshes
the projection; any later socket connection performs a fresh gap-closing pass.
Each sign-in owns its read-model passes and SQLite writes. Signing in again
as the same user retires an active pass, even when both sessions share the
same database. The replacement can immediately request its own feed pass.
Token renewal preserves the active pass and its pending writes. The first
sign-in adopts work created locally before the device authenticated.
Logout, database loss, and identity transitions invalidate presentation from
the previous scope.

The gateway authorizes every organization declaration against direct current
access before indexing the socket. Each internal
`organization_read_model_changed` event also carries the authoritative active
roster audience resolved after commit. The process-local router intersects that
audience with declared interest and reconstructs a minimal client frame naming
the organization and the committed opaque cursor. Recipient IDs and the
authoring session never cross the websocket boundary; the cursor is the value
every recipient already reads as `nextCursor` over HTTP. A malformed event or
one without an audience or cursor fails closed. When a
previously authorized interested user leaves the audience, the socket receives
one `organization_read_model_access_revoked` control and no subsequent mutation
timing while access is absent. HTTP reconciliation then purges the local
projection on the coded 403 or 404. Neither organization frame enters the
container/document event queue; each schedules only organization read-model
reconciliation.

Principal-policy writes publish the container-discovery `shared_with_you` hint
only for users who become newly reachable after the commit, and only when the
changed principal holds a grant in a current container manifest, or an ancestor
*container* of one does. Existing members and ungranted group changes publish no
discovery hint. Container-ancestor traversal surfaces a real access gain without
turning every membership edit into
[root-container](../glossary/access.md#root-container) synchronization.

Every HTTP request that observes one or more read-model cursor advances
retains the highest observed cursor per organization. After the handler
finishes, one batched head and active-roster read verifies which observations
actually committed and resolves their audiences. Each committed organization
publishes at most one hint, carrying that committed cursor, even if a later
post-commit step changed the HTTP status. Rolled-back transactions, no-op
writes, and exact policy replays publish none. Verification and publication are
best-effort: a database or broker failure cannot turn a committed mutation into
a retrying HTTP failure.

Author sockets receive the hint because one auth session can own multiple client
instances and session-wide suppression would strand siblings. The client
compares the hint's cursor with the cursor this requester last applied (stored
on its requester row, and counted only while it is still the projection's
cursor, because another identity on the device can advance the shared rows),
by the cursor's monotone position rather than its encoding, and reads only when
the hint is ahead; a cursor it cannot decode reads. A pass discards a cursor
check that an identity or domain transition overtook. An author's echo of a
change its post-mutation read already applied therefore costs no request, while
a sibling client or another identity on the same device, which has not applied
it, still reads.
A forged low cursor could only suppress a read, which withholding the hint
already can; a lost hint is recovered as before.

While Org Manager itself is mutating, hints for its scope are held and released
when the mutation ends, after its explicit post-mutation reconciliation, which
applies the mutation's [committed delta](#committed-deltas) when it carried one;
the release reads only if the held cursor is still ahead. A synchronous burst
collapses before I/O. Hints arriving during I/O raise one pending maximum
cursor, and the pass runs one sequential follow-up only if that cursor is ahead
of the cursor the read returned. Parallel organization feed requests are never
started for one SDK scope. `organization_read_model_access_revoked` carries no
cursor and always reconciles.

Socket closure or error enters a cancellable exponential-backoff loop with
jitter. Login's one-time websocket ticket serves the first connection; later
attempts mint fresh ones, and a handshake must stay open ten seconds before
resetting backoff. Reconnect re-declares the active unpaused organization with
its `readModelCursor`, skipping HTTP catch-up when cursors match. Denied
declarations remain non-routable until a later audience event rechecks access.
Auth, offline, and local-only transitions stop the loop; `POST /auth/register`
and non-replacement `POST /organizations` return the founding `readModel`
snapshot so bootstrap primes SQLite with zero extra read-model reads.

HTTP remains authoritative after hints, reconnects, explicit refreshes, and
cursor-gap recovery.

Provisioned system-container polling stops when the active organization's signed
slot appears in the tree. It polls only when the tree lacks the slot and the
device is online, and it stops after two root-lane listings that do not show
it, logs the slot, and does not poll for that organization again while the
same container store serves it, normally the rest of the load. Every member
derives the Trash slot from the same organization ID, including when the
folder's display name changes. This is a fresh-data cutover. Organizations with
founder-derived Trash slots require reprovisioning before using this version.
Moving a document requires write access. Moving a folder into Trash changes its
inherited access and requires admin access on the folder and write access on
Trash.

## Organization policy history

`GET /organizations/:organizationId/policy-history` accepts an exact
organization `stateHash` (with optional `beforeVersion` and `afterVersion`
window bounds, requiring `afterVersion < beforeVersion - 1` when both are
supplied) and returns existing organization payloads plus public group
policy snapshots up to that head. When `afterVersion` is given, only directory
payloads strictly newer than `afterVersion` (within the bounded display window)
are returned, and `nextBeforeVersion` becomes `null` once the page reaches
`afterVersion + 1`. Deleted groups retain the signed states
and projections needed for this history, while their encrypted names and key
envelopes remain deleted. Clients verify all evidence, persist verified
directory ciphertexts in `organization_policy_directories` (re-hashing every
cached ciphertext against its signed `payloadCiphertextHash` before reuse), and
derive the differences on every read. Viewing or background-warming the history
stores only verified policy histories and directory payloads that the device did
not hold yet, so later reads ask for less; see
[client behavior](../developer/client-sdk/runtime-behavior.md#organization-policy-history).
The response contains no group or roster display names. Names are resolved
through the same encrypted metadata and roster profiles used elsewhere in Org
Manager.
