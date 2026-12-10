# Request budgets

App tests pin the [HTTP cost](../developer/api/api-request-cost.md) of each
user-visible operation: a total request ceiling, per-endpoint ceilings, the
exact number of committed mutations, and for the larger sharing fixtures,
request and response body bytes. The tests drive the real application, SDK and
test API, and each ceiling includes the background convergence that follows a
successful operation.

The ceilings are healthy-network fixture budgets. Most equal the measured
count. Concurrent tasks run in a different order on a slower CI runner than on
a fast machine, so some ceilings sit above the usual count: each keeps a
request for an ordering that this page or the test's own comment names, and
the two dual-pane sharing fixtures keep a few requests of scheduling
headroom. They are not retry limits or outage caps, and they do not
claim that larger organizations, paginated listings, larger attachments or
failures cost the same. Separate tests cover
[failure convergence](./interruption-safety.md) and bounded retry.

## Measurement

`measureWorkflowRequests`
([`packages/app/test/helpers/workflowRequestBudget.ts`](../../packages/app/test/helpers/workflowRequestBudget.ts))
waits for the pane runtime to settle, runs the operation, waits until every
expected mutation has committed with status 200, settles again, and then checks
the budget. [Local-first actions](../developer/client-sdk/device-first.md) can
return before their durable queue registers with the sync coordinator, so idle
alone does not prove a mutation completed. A `202` [principal-history
preparation](../principals/principal-history-transport.md) response is excluded
from the count only when it validates and an identical request later commits,
and only up to the mutation's `maxPreparations` allowance.

`expectProxiedApiRequestBudget`
([`packages/app/test/helpers/proxiedApiRequestBudget.ts`](../../packages/app/test/helpers/proxiedApiRequestBudget.ts))
compares the recorded requests with a `ProxiedApiRequestBudget`: a `total`,
`byRequest` ceilings keyed by method and route template (`POST
/documents/:documentId/sync`), and optional `bodyBytes` ceilings. The recorder
counts completed proxied HTTP calls and exact uncompressed body bytes, and
classifies each document sync as read-only or write-bearing from its
`outgoingUpdates`. Headers, WebSocket traffic, TLS, compression, network latency
and database CPU are outside the measurement.

To print per-phase profiles, build the SDK at the repository root with
`bun run --filter='@tearleads/client-sdk' build`, then run a budget test from
[`packages/app`](../../packages/app/) with `DUAL_PANE_REQUEST_PROFILE=1`:

```sh
DUAL_PANE_REQUEST_PROFILE=1 DUAL_PANE_REQUEST_PROFILE_DETAIL=1 \
  bun test src/shell/pane/tests/DualPaneProvider.groupsRequestVolume.test.tsx
```

Each `[dual-pane-request-metrics]` line is JSON with the phase label, request
total, body bytes, sync intents, and per-endpoint counts and bytes.
`DUAL_PANE_REQUEST_PROFILE_DETAIL=1` also lists repeated exact paths. Byte
counts vary between runs with generated IDs, signatures, ciphertext and
timing-dependent projection paths, so profile several runs before changing a
ceiling.

## Operation budgets

Tests live in
[`packages/app/src/shell/pane/tests/`](../../packages/app/src/shell/pane/tests/)
unless noted.

| Test | Operation | Request ceiling | Other pinned limits |
| --- | --- | ---: | --- |
| [`OrganizationBootstrapRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/OrganizationBootstrapRequestVolume.test.tsx) | Personal organization bootstrap: registration through Explorer showing Contacts, Trash and You | 15 | The sign-in's `POST /auth/verify` response reports the device chain head, which matches the enrollment stored at registration and so confirms the genesis device state committed (no `GET /auth/device-states/:userId`, `GET /auth/device-state/keys`, or `PUT /auth/device-state`); 3 document syncs (2 measured: founder roster profile read and self contact write, plus 1 headroom for a second root pass), 1 parent-lane query, 3 batched document listings, 1 container projection (root, for Contacts create), 1 organization-policy read, 1 memberships read, and 0 history reads (founding policy history is held locally at registration); no document projection, group-policy read, or WebSocket ticket request; 385,000 request and 30,000 response bytes |
| [`OrganizationBootstrapRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/OrganizationBootstrapRequestVolume.test.tsx) | Create and activate an additional organization | 5 | One `POST /organizations`, one batched listing, one document sync, one billing read, one read-model read; `POST /organizations` primes the new organization's policy locally and reports no commit position; no organization-policy read, document projection or history read; 275,000 request and 15,000 response bytes |
| [`GroupMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/GroupMutationRequestVolume.test.tsx) | Create the first / a later custom group | 5 / 4 | One group create, one organization-policy read, one `GET /auth/device-states/:userId` read to target the admin's active user key epoch, and two container projections for the first create or one for a later one, with no headroom; no read-model, group-policy, or history read: the create's response carries the read-model delta from the cursor the SDK held, and locally held policy history eliminates `GET /principals/history`; no preparation response, because each stored Admins head publishes its strict authority progress |
| [`GroupMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/GroupMutationRequestVolume.test.tsx) | Add a new peer to the first / a later custom group | 18 / 4 | One policy commit, whose response carries the read-model delta the SDK applies as its post-commit read, so no add reads the read model or lists the group's members; one `GET /auth/device-states/:userId` read per add, the operation's single check of the peer's device chain head for its active user key epoch; the first add enrolls the peer in Members in the same commit and reuses that read, a later add reuses that roster membership; first-add ceiling keeps one extra document projection for a concurrent policy advance; batched container+metadata projection and empty-leaf skip avoid separate child crawls and metadata projections; no `GET /principals/history` reads, no write-bearing syncs, and no create or sync of the organization profile, which provisioning committed |
| [`GroupMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/GroupMutationRequestVolume.test.tsx) | Create plus add, as one pair | 23 / 8 | The sum of the two phases; zero public history reads |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Create a child folder under a warm root | 3 | One create; its metadata rides the create, so no metadata sync; 41,000 request and 2,200 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Link a document into the folder, keeping its root link | 2 | One link; no attachment listing, because the device holds no attachment row for the document; 14,000 request and 760 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Unlink the document from the folder | 4 | One baseline-free unlink (rotating the document DEK with a writer-signed `predecessorBridge` and `sealedKeyring`), one document projection, one sync, and one organization-policy read reused by the durable placement intent's replay; no attachment listing; 31,000 request and 29,000 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Move the document to Trash | 4 | One link and one baseline-free unlink; the link cites no rewraps without listing and the unlink re-cites what the link committed; the first write into Trash reads its projection, and the unlink leg needs no extra sync or document projection while the document is unchanged; 44,500 request and 3,600 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Move the emptied folder to Trash | 4 | One move, one document projection, one sync, one organization-policy read; no read-model read (an ungranted move stamps no grants) and no extra parent/document listings; 18,500 request and 17,500 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Restore the folder to the root | 5 | One move, one batched container projection query (`knownCitations` in body), one document projection, one sync, one organization-policy read; no read-model read or extra listings; 20,500 request and 21,000 response bytes |
| [`DualPaneProvider.groupsRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.groupsRequestVolume.test.tsx) | Open Org Manager and select Admins | 2 | One two-factor status check and one read-model read; provisioning primed the founder's organization and Admins policies locally |
| [`DualPaneProvider.groupsRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.groupsRequestVolume.test.tsx) | Add a new peer to Admins, including peer convergence | 32, plus each validated preparation response (at most one) | 145,000 request and 585,000 response bytes; 4 organization-policy, 3 group-policy, 1 memberships and 0 history reads; up to 2 device-chain reads (1 measured: the new admin's head, checked once for Members and Admins); no read-model read (the commit's response carries the actor's delta); batched container/metadata projections (`POST /containers/writer-projections/query` up to 7; `POST /documents/writer-projections/query` up to 7, `8` after a real stale-target `409`); read-only pulls batched via `POST /documents/pulls/query` (up to 2) plus up to 7 singular syncs, none write-bearing and none of the organization profile; 2 recitations; 1 policy commit; no standalone share |
| [`DualPaneProvider.sharing.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.sharing.test.tsx) (root grant after attachment writes) | Create a folder and a note with an attachment, share the root with an active roster peer, and settle the peer's discovery; measured after provisioning and roster import | 41 | 146,000 request and 415,000 response bytes; 12 syncs (1-2 write-bearing, at most 10 read-only); batched container/metadata projections (`POST /containers/writer-projections/query` up to 7; `POST /documents/writer-projections/query` up to 8); 5 parent-lane queries (3 when both spaced descendant recitations land before `selectSharedRoot`, 5 when post-share settle finishes inside [`RECITE_SPACING_MS`](../../packages/client-sdk/src/workflows/containers/child/recite.ts)); 3 listings; no read-model read; 5 organization-policy reads; 3 recitations; 1 share |
| [`packages/app/src/mini-apps/explorer/ExplorerUploadRequestVolume.test.tsx`](../../packages/app/src/mini-apps/explorer/ExplorerUploadRequestVolume.test.tsx) | Upload one small image from Explorer | 5 | One document create, one multipart stage, one attachment binding that carries the first content update and acknowledges its KEK targets by hash, and one organization-policy read shared by the create and the bind's sync drain (4 API calls measured, plus 1 optional root container projection when the upload is the first write to need it; part bytes go directly to signed object storage via `PUT /upload-part`, so API part-upload count is 0); no sync, per-part authorization, stage-completion, or document-listing request; 55,500 request and 2,300 response bytes, plus the bytes of that one allowed root projection read when it happens |
| [`DualPaneProvider.activePeerRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.activePeerRequestVolume.test.tsx) | An active peer reconciles an ungranted custom-group change | Exactly 4 | One read-model read, two organization-policy reads and one group-policy read; no container or document request and no Admins-policy read |
| [`DeviceFirstOfflineRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/DeviceFirstOfflineRequestVolume.test.tsx) | Offline folder create, cached note edit, and move to Trash | 0 each | After reconnect the queued create, link and unlink commit |
| [`PaneRestartRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/PaneRestartRequestVolume.test.tsx) | Restart on the existing local database, server unchanged: the first restart after local creates / a later one / the first after a local edit | 8 / 6 / 7 | Two user folders; fresh SDK and SQLite worker; no replayed writes; the interest acknowledgement arrives 300 ms after the declaration, and no document listing or sync is sent before it; each ceiling includes one listing that a restart sends only when Explorer opens ahead of the probe, and the restart costs one less (7 / 5 / 6) when Explorer opens after the probe settles; no unchanged document (including the self contact) is synced; the later restart costs at most 6 with two notes, with eight notes, and with eight folders; a root refresh requested before the tree crawl answers adds one tree request and leaves the probe as the one document listing (6); the probe lists heads only, and the later restart's bytes are pinned: measured 1,980 request and 4,830 response bytes with two notes (ceilings 2,363 and 5,845), 5,892 response bytes with eight (8,827), and 3,269 and 8,087 with eight folders (3,652 and 9,102), where each ceiling adds the one request the count allows beyond the measured five, a second one-lane listing in full rows, and full rows measure 7,335, 11,175 and 13,304 response bytes; read-path policy warmers and locally held history eliminate policy and history reads across all restart cases |
| [`PaneReconnectRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/PaneReconnectRequestVolume.test.tsx) | Reconnect without pending work / after one peer folder create | 3 / 6 | Measured exactly, with no headroom; disconnect costs zero; one WebSocket ticket, no memberships read (the acknowledgement names the revision of the list the pane holds), one tree crawl (two when discovering a new folder's child lane) and one batched document listing each; batched container+metadata projection query (`includeMetadataDocument: true`) saves a separate document projection read; zero policy or history reads; no write-bearing syncs |

[`DualPaneProvider.sidebarReloadBudget.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.sidebarReloadBudget.test.tsx)
bounds document link projection changes during cold bootstrap.

Most policy reads in these budgets come from private metadata-root authority:
each workflow operation reads the server-current [organization
policy](../glossary/principals.md#principal-policy-state) once, and a
[head](../glossary/sync.md#head) new to the device needs its first read. See
[current-policy request
costs](../developer/principals/current-principal-consumers.md#request-costs) and
[principal-history acceptance](../principals/principal-history-acceptance.md)
for that security tradeoff.

## Organization creation retries

An ordinary create persists its signed request before sending `POST /organizations`.
After a lost response, identical user and creation inputs resume that request,
including after SQLite reopens. A matching server receipt adopts the original
organization instead of creating another. Local acknowledgement completes the
attempt atomically with bootstrap; a later identical create is then a new operation.

Discovery can expose the root before acknowledgement. That does not complete
or abandon the attempt: the next identical create is still a retry and must
preserve newer local state. A later HTTP rejection cannot disprove an earlier
commit, so attempts do not expire automatically. Generic 400/409 failures,
disabled or removed membership, missing billing and scheduled deletion retain
the attempt: those states do not prove irreversible loss.

Only a validated `410 organization_creation_purged` or a post-replay
`409 user_key_epoch_stale` releases the exact pending attempt. For `410`, the
server first verifies the current signer and the stored user and full-request
hash, then certifies irreversible purge; the SDK returns failure without sending
another POST so the next deliberate create can start a fresh operation. For
`409 user_key_epoch_stale`, replay checks run first so an already-committed
create still replays; when no replay exists, the server certifies non-commit
and the SDK refreshes its device chain and rebuilds the request with the new
user key epoch. Purge discards the retained bootstrap response, keeping its
binding metadata for that refusal. See the
[terminal-replay regression](../../packages/api/src/routes/organizations/createOrganization.terminalReplay.test.ts).

The intent includes identity keys, names and system-container specifications.
Changed inputs start a different intent, not a retry; a host upgrade changing
those inputs can leave the previous attempt pending. Other permanently unusable
artifacts can also remain pending; no public cancellation or expiry is provided.
Prechange local tables and API databases require the greenfield reset; the
`.tbu` backup format (version 19, rejecting all pre-v19 archives) refuses
backups that could restore the obsolete provisioning table.
See the
[lost-response regression](../../packages/api/src/routes/organizations/createOrganization.lostResponse.test.ts).

## Restart and reconnect

These fixtures start with one personal organization, two user folders and one
note in each, in addition to its system containers and self contact. Setup and
all writes finish before measurement. The restart slice mounts a new pane and
opens Explorer at the root; the reconnect slices keep Explorer mounted at the
root. They measure completed HTTP calls, not WebSocket frames or a real socket
server's CPU: the app uses the suite's MSW interest/acknowledgement transport
twin and the real proxied test API.

The restart and unchanged reconnect use one pane with the `app` host profile
and shared runtime policy. The peer-create case uses two panes with the `demo`
profile, isolated runtimes and peer-sharing features enabled, but no demo
identity seeding. These are distinct fixtures: the difference between 3 and
6 is not a measured incremental cost of creating one folder.

The restart closes the SQLite connection, terminates its worker and disposes
the SDK before mounting another instance with the persisted identity/session
and the same SQLite backing file. A local-only SQL sentinel proves the database
was reopened, not rebuilt from server responses. The backing file is in the
test SQLite WASM VFS, not browser OPFS: this covers a pane/runtime restart, not
an operating-system process restart or browser persistence durability.

Reconnect uses Force Offline then Automatic Network, with no offline intents.
It waits for a new acknowledged connection generation and the actual
reconciliation promise started by that acknowledgement; it never calls an
extra refresh to make the test converge. A network-quiet interval alone can end
between the sweep's requests. The peer case creates one folder in another pane
using a distinct session of the same identity and an independent local database
while the observer is disconnected. The create and peer convergence are outside
the measured window; every request inside it belongs to the observer, which
must discover the previously absent folder.

The counts below are the enforced per-route ceilings, and each is the highest
count measured for its route. A reconnect has one ordering, so its columns
have no headroom. A restart has two. Usually Explorer opens after the initial
probe has listed its lane. When Explorer opens first, its lane is listed on
its own and the probe lists the rest: the first restart then sends 3 listings
instead of 2, and a settled restart 2 instead of 1. That extra listing is the
last request each restart ceiling allows. The ceilings are upper bounds, not
equality assertions: a reduction passes and should be remeasured and
documented when an optimization changes the baseline.

| Method and route | First restart | Settled restart | Reconnect unchanged | Reconnect after peer create |
| --- | ---: | ---: | ---: | ---: |
| `POST /auth/ws-ticket` | 1 | 1 | 1 | 1 |
| `GET /organization-memberships` | 1 | 1 | 0 | 0 |
| `GET /organizations/:organizationId/billing` | 1 | 1 | 0 | 0 |
| `POST /containers/parent-lanes/query` | 1 | 1 | 1 | 2 |
| `POST /containers/documents/query` | 3 | 2 | 1 | 1 |
| `GET /principals/organization/:organizationId/policy` | 0 | 0 | 0 | 0 |
| `GET /principals/group/:groupId/policy` | 0 | 0 | 0 | 0 |
| `GET /principals/history` | 0 | 0 | 0 | 0 |
| `POST /containers/writer-projections/query` | 1 | 0 | 0 | 1 |
| `POST /documents/writer-projections/query` | 0 | 0 | 0 | 0 |
| `POST /documents/:documentId/sync` (all read-only) | 0 | 0 | 0 | 1 |
| **Total** | **8** | **6** | **3** | **6** |

A reconnect reads the membership list only when it changed. The pane keeps
the list it last applied under the `revision` the read returned, names that
revision on its interest declaration, and the acknowledgement answers with
the user's current one
([membership list revision](../developer/api/realtime-hints.md#membership-list-revision)).
Equal revisions mean equal rows, so the pane applies the list it holds
instead of reading it; the gateway's one statement for the revision replaces
the list route's one statement. A restart holds no list, because the list is
kept in memory, so both restart columns still read it once.
[`PaneReconnectMembershipsRevision.test.tsx`](../../packages/app/src/shell/pane/tests/PaneReconnectMembershipsRevision.test.tsx)
covers the other case: a choice made on another device while the pane was
disconnected, whose hint the pane never received, costs the reconnect its one
read.

No note or unchanged self contact is synced in any column. A listing
[covers each document](./document-listing-coverage.md): its row carries the
document's update count, and a document whose count the device's cursor covers
owes no read. Only the peer case sends a sync: one read of the metadata
document of the folder the peer created, after resolving that folder's
container and metadata writer projections in one
`POST /containers/writer-projections/query`. The first restart's container
projection is the Contacts container's.

The initial probe, the one listing every restart makes from no watermark,
asks for [heads only](./document-listing-coverage.md): about 180 response
bytes for each document, where a full row is about 640. The settled restart's
responses total 4,830 bytes with two notes and 5,892 with eight (7,335 and
11,175 with full rows), and its API statements fall from 53 to 48. The
reconnects list from their watermarks and apply the rows they are served, so
they keep full rows and their bytes are unchanged.

The first restart is the first launch after the notes were created. Their
lanes list the rows those creates published, and no listed row's head is read
back: each is the head its create authored, which the create saved to the
discovery head cache once the server's acknowledgement matched it, as
provisioning does for the documents it seeds. The reconnects list those rows
too and read none of their heads; the peer case reads one head, of a document
the peer created. The settled restart is every launch after that: the tree
crawl is served no folder's row, so the catch-up after the acknowledgement
lists no document lane at all, and the cost is the same with two
notes and with eight, which the canary runs at both sizes. Nothing lists before
the acknowledgement, which the canary delays by 300 ms as a hub's round trip
would: the known lanes a regain queues wait for the connect attempt in flight,
and so do the startup probes of the documents the restart opens, and the
acknowledgement's catch-up then covers both. The socket's attempt stays pending
while its declaration waits for the local tree to load, bounded by the 15-second
acknowledgement deadline. Up to two listing requests cover the lane Explorer
opens (if it opens ahead of the probe) and one unwatermarked batch for the
initial document probe, which reads up to 32 lanes per request. The two
orderings cost nearly the same bytes, because the lane Explorer lists leaves
the probe's batch: the settled restart with eight notes sent 816 request and
3,517 response bytes in one listing, and 813 and 3,521 in two. A settled
restart sends no sync. Before
they waited, queued lanes and startup probes ran ahead of the catch-up, and
with the acknowledgement 300 ms late a settled restart cost 14 to 16 requests.
A third size, eight folders of one note each, costs no more: the tree crawl
lists the root lane and each known folder's child lane, up to 32 parent lanes
per request, so it is one request here too. The root lane's second listing, for
membership, takes one of the 32, so a tree of 31 folders or more needs a second
request. The first restart after a local edit is served the edited note's
folder, whose lane the catch-up then lists: one more listing than a settled
restart; the note is not synced and its head is not read, because the device's
own accepted update is behind its cursor.

A connect costs one tree crawl. Going online starts a crawl, and so does the
interest acknowledgement that follows, which must list after the
acknowledgement because hints sent before it are lost. The first crawl
therefore gives way: it does not start while a connect attempt is pending,
and it is neither started nor retried while the crawl of a current
acknowledgement is owed. If the attempt ends without an acknowledgement, the
first crawl lists, and so it does if the acknowledgement is lost before its
own crawl lists: that crawl cannot run again until a new acknowledgement. It
waits without holding the store's hydration slot, so a refresh or a write's
follow-up crawl made meanwhile lists at once. Before, a reconnect listed the
tree twice. A crawl costs one request for every 32
lanes; a lane with more children than its share of the 500-row page, 15 in a
full batch, continues in a later request, beside the lanes of the children it
was served
([`parentLaneBudget.test.ts`](../../packages/client-sdk/src/workflows/container-contents/remoteHydration/lanes/parentLaneBudget.test.ts)).

Before listings covered documents, every opened document probed once per
session: the first restart cost 23 requests with two notes and 35 with eight,
one sync and one document writer-projection read for each extra note.

The [document reload probe](../../packages/performance/README.md#document-reload)
repeats the restart through the SDK alone, with up to a thousand notes, to
show which of these terms grow with an account's folders or notes.

Each canary also rejects data mutations and non-200 responses, checks for
delayed follow-up traffic before other UI actions, and tears down the pane.
These are baselines, not claimed optimizations or outage/retry limits.

## Design decisions

These choices keep request counts above the minimum on purpose.

### Authoritative reconciliation

Realtime events are [volatile hints](../developer/api/realtime-hints.md). Interest
routes them to the right lanes but grants no access, and a hint can be lost.
Recovery therefore comes from authoritative reconciliation
([`packages/client-sdk/src/sync/reconciliation/`](../../packages/client-sdk/src/sync/reconciliation/)),
not from replaying a durable delta log, which would need its own replay
authorization, atomic event durability, retention, acknowledgements and ordered
local application.

- Initial hydration discovers authorized parent and document lanes. The initial
  missing-document probe reuses a completed unwatermarked discovery listing
  only after every page and its local persistence succeed, for the same probe
  generation and container; incremental, partial or earlier-lifecycle listings
  cannot substitute for it.
- A start whose connection is never acknowledged lists only the document lanes
  an earlier boot left [owed](../developer/client-sdk/device-first/architecture.md#owed-document-lanes):
  never settled by an applied listing, holding staged candidates, or named by a
  request a tree listing recorded. The resume lists up to four lanes per
  batched request, so a reload that cuts discovery short costs one listing per
  four owed lanes at the next start, and a settled lane costs nothing. A start
  whose connect attempt is still pending at hydration does not resume: if the
  attempt is acknowledged, the catch-up below lists every owed lane, and the
  resume never runs. The resume runs when no attempt is pending at hydration,
  or when the attempt ends without an acknowledgement (the socket opens before
  the tree can declare its interest, or no acknowledgement arrives within 15
  seconds) or is replaced by a new one. A connection that starts or is
  acknowledged after that, the replacement included, is a new catch-up: it
  lists the lanes still owed and the lanes its tree crawl is served.
- Upgrading costs at least one full listing. Devices that ran earlier
  releases have no settled mark on any document lane, so every known lane
  starts owed, and the first start after the upgrade lists all of them, in
  the resume (four lanes per request) or the catch-up (32), or in both when a
  connection is acknowledged after the resume ran. That listing also repairs
  devices whose sign-in boot was cut short. A lane the server refuses never
  settles, so it stays owed and is listed again on every start. The release
  that made the catch-up list only the lanes its tree crawl showed moved
  costs one more: a local migration marks every document lane unsettled once,
  because an earlier catch-up listed every lane and recorded none as owed.
- Scoped hints force the affected lanes, including the parent lane needed to
  remove a nested revoked or deleted child. Newer force generations survive
  older completions, and temporary failures keep the force with bounded
  automatic retries.
- A reconnect drops cached
  [writer projections](../glossary/sync.md#writer-projection) and installs and
  acknowledges the current interest set
  ([`packages/app/src/providers/sdk/serverEventsBinding.ts`](../../packages/app/src/providers/sdk/serverEventsBinding.ts)).
  The acknowledgement advances the connection generation, and the SDK then
  re-lists the tree and each document lane whose container that listing was
  served ([which lanes a catch-up lists](./document-listing-coverage.md#which-lanes-a-catch-up-lists)),
  on a first connection as on a reconnect.
  Distinct login sessions of the same identity receive each other's events.
  An organization read-model hint carries the committed cursor instead of a
  session origin, so each client reads only when that cursor is ahead of the
  one its projection applied: the author's echo of its own post-mutation read
  or committed delta costs nothing, and a sibling client still refreshes.
- Explicit Refresh or Sync is a recovery signal and probes every registered
  document. While the scope can sync, the device-first scope opens every
  discovered document of an unpaused organization in the background. An
  opened document probes on startup or acknowledged reconnect only when no
  listing covers it; otherwise the listing after the acknowledgement owes a
  read to each document whose update count the device's cursor does not
  cover ([document listing coverage](./document-listing-coverage.md)). System
  projections are eager.
- A held container whose listed metadata update count this device's
  processed cursor does not cover owes its metadata document one read, so a
  lost metadata hint is
  recovered at the next reconnect, restart or refresh
  ([container metadata under lost hints](./client-sync-ordering/structural-phase.md#container-metadata-under-lost-hints)).
  A listing whose metadata nobody else edited owes none, nor does one whose
  only new updates this device voided, so the budgets below are unchanged.

There is no periodic full-tree sweep on a healthy socket: a lost hint waits for
another relevant signal, reconnect, startup or explicit refresh. Server
authorization and cryptographic checks stay authoritative meanwhile; a cached
view is not proof of continuing remote write access.

### Singular write sync, batched pulls and listings

Write-bearing document sync (`POST /documents/:documentId/sync` with
`outgoingUpdates`) stays one bounded request per document, with independent
authorization, structural ordering, and per-document `409` and retry behavior.
Read-only pulls batch up to 32 unique documents onto `POST /documents/pulls/query`
([`MAX_DOCUMENT_PULL_BATCH_ITEMS`](../../packages/validators/src/request/documentPullQuery.ts)),
sharing one request-scoped `REPEATABLE READ` snapshot, verified policy cache,
and batched head/KEK/bundle/page SQL reads while preserving per-document status
codes and `pullPage` cursors (`hasMore`, `nextCursor`, `throughUpdateCount`,
`throughUpdateId`). The batch reads each document's head and links once,
before it locks the heads; the rows the shared lock returns then stand for
the read that used to follow it, and only a document whose head moved while
the batch waited is read again. Listing is batched as well:
`POST /containers/documents/query` lists up to 32
[container](../glossary/access.md#container) lanes
([`MAX_CONTAINER_DOCUMENT_LANES`](../../packages/validators/src/containerReadSchemas.ts))
per request, each through the singular listing with its own readable-container
gate, access resolver, watermark and page bound. The lanes share one
request-scoped cache of verified principal policies by reference, and a lane's
linked containers reuse the policies its gate loaded, so batching also saves
statements; every
[container path](../glossary/access.md#authorizing-container-path) is still
verified. A lane listed with `headsOnly` returns each document's id, access head
and update count only: it passes the same gate and serves the same rows, and
reads neither the rows' link sets nor their linked containers' access.
`POST /containers/parent-lanes/query` accepts 32 parent lanes
([`MAX_CONTAINER_PARENT_LANES`](../../packages/validators/src/containerReadSchemas.ts))
on the same terms; each returned row includes `hasChildContainers` so initial
hydration skips empty leaves without spending a child-lane round trip, while the
root lane counts twice when a crawl also lists it for membership. Both routes
list four lanes at a time, the size of the request's
[database pool](../limits-hard.md#database-connections), so a larger batch does
not hold more database work at once than four singular listings did. A document
listing pinned to a parent page (`afterParentPage`) lists one lane at a time,
inside one read-only transaction.

### Separate projection reads

Container and document writer projections stay separate, independently
verified reads rather than being inlined into listings. Listing rows and access
resolution do not share a transaction snapshot, and inlining would need new
snapshot, response-size, verification and cache-race rules and would duplicate
signed paths. Concurrent projection reads instead coalesce onto
`POST /containers/writer-projections/query` (with optional
`includeMetadataDocument: true` so a folder's container and metadata projections
share one ancestor-path walk) and `POST /documents/writer-projections/query`
(up to 32 unique targets each), citing up to 512 held
[manifest](../glossary/access.md#access-manifest)/KEK digests and 64 directory
digests in the request body; see [the incremental evidence
contract](../principals/projection-policy-evidence.md#cost-and-retained-history-tradeoff).

Both routes read each kind of row once for the whole batch: the key epochs,
wraps and retained lineage of every verified path, the documents' heads with
their links and the requester's observations of them (one read, so a served
manifest and its KEK targets describe the same head), those heads' manifest
bundles, the current KEK targets, the latest content-key bundles and the
content-write dependencies. Newly served heads are recorded by one insert. A
batch of 32 targets therefore issues the statements of a batch of one
([`batchProjectionStatementSlope.test.ts`](../../packages/api/src/workflows/containers/batchProjectionStatementSlope.test.ts)).
Each target's own walk still verifies everything it serves and takes a row the
batch read only where that read found one, so a target that cannot be served
is refused alone, with the status and code its own request returns
([`batchProjectionSetReadIsolation.test.ts`](../../packages/api/src/workflows/containers/batchProjectionSetReadIsolation.test.ts)).
The document route reads content keys only for the documents the requester is
authorized to read.

### Provisioned system container poll

A load polls for the system containers born with its organization (Trash)
only when its tree lacks one, as a fallback for a store that was not ready when
registration persisted them. Each poll lists the root lane and the root's child
lane in one `POST /containers/parent-lanes/query`, one listing at a time and
only while the device is online. It stops after two listings that do not show
the slot, logs the slot, and does not poll for that organization again while
the same container store serves it, which is normally the rest of the load
([`provisionedPullMachine.ts`](../../packages/app/src/providers/system-bootstrap/provisionedPullMachine.ts)).
The restart and reconnect fixtures above send no poll, because their trees hold
Trash. An organization registered without Trash (by the CLI's `register`,
before it provisioned the app's system containers) used to spend the poll's
whole budget on every load: 40 requests over ten seconds.

### Device chain reads

An enrolled install's sign-in reads nothing about its device chain while the
head `POST /auth/verify` reports is its checkpoint. An install that is not
enrolled and signs in with the root keys needs the whole chain, to extend it,
and the head's key envelopes, to recover the key epochs, before it can commit
the state that adds it. It sends `GET /auth/device-states/:userId` and
`GET /auth/device-state/keys` together, so a new device's sign-in is five
requests in four round trips: challenge, verify, the two reads, and
`PUT /auth/device-state`. The envelopes are judged only after the chain is
verified, and a head that moved between the two answers reads both again
([`deviceEnrollment.ts`](../../packages/client-sdk/src/client/session/deviceEnrollment.ts)).
The cold-pull probe (`bun run perf:hydration`) counts the round trips as its
serial requests.

The first time a process needs a user's chain it reads the server, and so
does every `refresh`. What that read costs depends on what the device holds.
A database that has verified the chain before keeps it
[beside its checkpoint](../developer/client-sdk/trusted-user-identity.md#stored-device-chains),
so the read asks for the links after the stored version: one page with no
links (about 160 bytes) while the head is unchanged, and only the new links
when it moved. A database that has not verified the chain reads all of it,
about 13 KB for each device the chain has enrolled. The request count is the
same either way; the saving is in bytes and in signatures verified. The
session's own readers of the user's chain (a moved head at sign-in, device
management, pairing, and the key self-refresh) still read from genesis.

### Current policy before signed mutations

Group creation and membership changes spend most of their requests reading
policy heads. Their
[organization read model](../glossary/principals.md#organization-read-model)
refresh rides the mutation's response as a
[committed delta](./organization-read-model-sync.md#committed-deltas). The
policy reads feed signed compare-and-swap mutations, so reusing stale
authorization state to save them is not an option. Unlinking a document reads a
current writer projection and rotates the content key via a signed DEK bridge
and sealed keyring (fetching `GET /documents/{documentId}/dek-log` only when a
prior keyring cannot be opened). Moving a document to Trash is a
[durable link-then-unlink workflow](../developer/client-sdk/document-links.md):
an outage can briefly leave both links present, and a retry completes the
remaining leg.
