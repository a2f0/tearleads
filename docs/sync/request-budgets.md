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
| [`OrganizationBootstrapRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/OrganizationBootstrapRequestVolume.test.tsx) | Personal organization bootstrap: registration through Explorer showing Contacts, Trash and You | 15 | The sign-in's `POST /auth/verify` response reports the device chain head, which matches the enrollment stored at registration and so confirms the genesis device state committed (no `GET /auth/device-states/:userId`, `GET /auth/device-state/keys`, or `PUT /auth/device-state`); 3 document syncs (2 measured: founder roster profile read and self contact write, plus 1 headroom for a second root pass), 1 parent-lane query, 3 batched document listings, 1 container projection (root, for Contacts create), 1 organization-policy read, 1 memberships read, and 0 history reads (founding policy history is held locally at registration); no document projection, group-policy read, or WebSocket ticket request; 385,000 request and 27,500 response bytes |
| [`OrganizationBootstrapRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/OrganizationBootstrapRequestVolume.test.tsx) | Create and activate an additional organization | 5 | One `POST /organizations`, one batched listing, one document sync, one billing read, one read-model read; `POST /organizations` primes the new organization's policy locally and reports no commit position; no organization-policy read, document projection or history read; 275,000 request and 15,000 response bytes |
| [`GroupMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/GroupMutationRequestVolume.test.tsx) | Create the first / a later custom group | 4 / 3 | One group create, one organization-policy read, and two container projections for the first create or one for a later one, with no headroom; no `GET /auth/device-states/:userId` read, because the only admin is the creator, whose device chain its registration left in memory; no read-model, group-policy, or history read: the create's response carries the read-model delta from the cursor the SDK held, and locally held policy history eliminates `GET /principals/history`; no preparation response, because each stored Admins head publishes its strict authority progress |
| [`GroupMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/GroupMutationRequestVolume.test.tsx) | Add a new peer to the first / a later custom group | 16 / 4 | One policy commit, whose response carries the read-model delta the SDK applies as its post-commit read, so no add reads the read model or lists the group's members; one `GET /auth/device-states/:userId` read per add, the operation's single check of the peer's device chain head for its active user key epoch; the first add enrolls the peer in Members in the same commit and reuses that read, a later add reuses that roster membership; first-add ceiling keeps one extra document projection for a concurrent policy advance; no `GET /auth/user-identity/:userId` read, because each pane verified the other's identity link at startup; batched container+metadata projection and empty-leaf skip avoid separate child crawls and metadata projections; no `GET /principals/history` reads, no write-bearing syncs, and no create or sync of the organization profile, which provisioning committed |
| [`GroupMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/GroupMutationRequestVolume.test.tsx) | Create plus add, as one pair | 20 / 7 | The sum of the two phases; zero public history reads |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Create a child folder under a warm root | 3 | One create; its metadata rides the create, so no metadata sync; 41,000 request and 2,200 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Link a document into the folder, keeping its root link | 2 | One link; no attachment listing, because the device holds no attachment row for the document; 14,000 request and 760 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Unlink the document from the folder | 2 | One baseline-free unlink (rotating the document DEK with a writer-signed `predecessorBridge` and `sealedKeyring`) and one organization-policy read reused by the durable placement intent's replay; no document projection or sync, because the link's acknowledgement primed the writer projection the unlink signs against; no attachment listing; 19,800 request and 760 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Move the document to Trash | 4 | One link and one baseline-free unlink; the link cites no rewraps without listing and the unlink re-cites what the link committed; the first write into Trash reads its projection, and the unlink leg needs no sync or document projection; 35,500 request and 3,600 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Move the emptied folder to Trash | 4 | One move, one document projection, one sync, one organization-policy read; no read-model read (an ungranted move stamps no grants) and no extra parent/document listings; 18,500 request and 17,500 response bytes |
| [`FolderMutationRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx) | Restore the folder to the root | 5 | One move, one batched container projection query (`knownCitations` in body), one document projection, one sync, one organization-policy read; no read-model read or extra listings; 20,500 request and 21,000 response bytes |
| [`DualPaneProvider.groupsRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.groupsRequestVolume.test.tsx) | Open Org Manager and select Admins | 2 | One two-factor status check and one read-model read; provisioning primed the founder's organization and Admins policies locally |
| [`DualPaneProvider.groupsRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.groupsRequestVolume.test.tsx) | Add a new peer to Admins, including peer convergence | 30, plus each validated preparation response (at most one) | 145,000 request and 585,000 response bytes; 4 organization-policy, 3 group-policy, 1 memberships and 0 history reads; up to 2 device-chain reads (1 measured: the new admin's head, checked once for Members and Admins); no read-model read (the commit's response carries the actor's delta); batched container/metadata projections (`POST /containers/writer-projections/query` up to 7; `POST /documents/writer-projections/query` up to 7, `8` after a real stale-target `409`); read-only pulls batched via `POST /documents/pulls/query` (up to 2) plus up to 7 singular syncs, none write-bearing and none of the organization profile; 2 recitations; 1 policy commit; no standalone share |
| [`DualPaneProvider.sharing.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.sharing.test.tsx) (root grant after attachment writes) | Create a folder and a note with an attachment, share the root with an active roster peer, and settle the peer's discovery; measured after provisioning and roster import | 41 | 146,000 request and 415,000 response bytes; 12 syncs (1-2 write-bearing, at most 10 read-only); batched container/metadata projections (`POST /containers/writer-projections/query` up to 7; `POST /documents/writer-projections/query` up to 8); 5 parent-lane queries (3 when both spaced descendant recitations land before `selectSharedRoot`, 5 when post-share settle finishes inside the recitation spacing window in [`workflows_move_recite.rs`](../../packages/core/crates/tearleads-engine/src/sync/mutations/workflows_move_recite.rs)); 3 listings; no read-model read; 5 organization-policy reads; 3 recitations; 1 share |
| [`DualPaneProvider.recoveredNoteEditing.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.recoveredNoteEditing.test.tsx) | Explorer Refresh after three edits of a recovered device whose hints were lost | 6 | Measured exactly, with no headroom; a quiet Refresh (3), one projection, one batched pull that brings every edit, and a device-chain read to check who signed them; byte ceilings keep about 15% headroom over 4,933 request and 96,116 response bytes. `app_recovery_tests.rs` pins 6 for 51 edits too, with a singular sync instead of the pull |
| [`packages/app/src/mini-apps/explorer/ExplorerUploadRequestVolume.test.tsx`](../../packages/app/src/mini-apps/explorer/ExplorerUploadRequestVolume.test.tsx) | Upload one small image from Explorer | 5 | One document create, one multipart stage, one attachment binding that carries the first content update and acknowledges its KEK targets by hash, and one organization-policy read shared by the create and the bind's sync drain (4 API calls measured, plus 1 optional root container projection when the upload is the first write to need it; part bytes go directly to signed object storage via `PUT /upload-part`, so API part-upload count is 0); no sync, per-part authorization, stage-completion, or document-listing request; 55,500 request and 2,300 response bytes, plus the bytes of that one allowed root projection read when it happens |
| [`DualPaneProvider.activePeerRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/DualPaneProvider.activePeerRequestVolume.test.tsx) | An active peer reconciles an ungranted custom-group change | Exactly 4 | One read-model read, two organization-policy reads and one group-policy read; no container or document request and no Admins-policy read |
| [`DeviceFirstOfflineRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/DeviceFirstOfflineRequestVolume.test.tsx) | Offline folder create, cached note edit, and move to Trash | 0 each | After reconnect the queued create, link and unlink commit |
| [`PaneRestartRequestVolume.test.tsx`](../../packages/app/src/shell/pane/tests/PaneRestartRequestVolume.test.tsx) | Restart on the existing local database, server unchanged: the first restart after local creates / the next one | 5 / 4 | Measured exactly, with no headroom; two user folders; fresh SDK and SQLite worker; no replayed writes; one WebSocket ticket, memberships read, billing read and tree crawl each, and the first restart lists the documents of the folders this device wrote to, once; the interest acknowledgement arrives 300 ms after the declaration, and no document listing or sync is sent before it; no unchanged document (including the self contact) is synced; zero policy or history reads; byte ceilings keep about 15% headroom over 1,870 request and 8,005 response bytes, then 1,448 and 2,716. The simulator pins the engine's share, also with more notes and folders, after an edit, and when a root refresh arrives during the crawl ([restart and reconnect](#restart-and-reconnect)) |
| Same file | Explorer Refresh, then Rebuild Sync State, with nothing changed | 3; 8 | Measured exactly, with no headroom; a Refresh is one tree crawl and the document listings of every folder, and reads no document, ticket, policy or history; the Rebuild then reads every document the device lists, once each, after their write projections; byte ceilings keep about 15% headroom over 3,278 request and 3,756 response bytes, then 5,592 and 181,738. The simulator pins a Refresh that finds something, and a lost hint on an open socket ([Explorer refresh and rebuild](request-budgets/explorer-refresh.md)) |
| [`PaneReconnectMembershipsRevision.test.tsx`](../../packages/app/src/shell/pane/tests/PaneReconnectMembershipsRevision.test.tsx) | Reconnect without pending work | 3 | Measured exactly, with no headroom; disconnect costs zero; one WebSocket ticket, no memberships read (the acknowledgement names the revision of the list the pane holds), one tree crawl and one batched document listing; zero policy or history reads; no write-bearing syncs. The simulator pins the engine's share, and a reconnect after a peer's changes ([restart and reconnect](#restart-and-reconnect)) |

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

How a retried organization creation is counted, and what each retry may
send, is in
[organization creation retries](request-budgets/organization-creation-retries.md).

## Restart and reconnect

The pane fixtures start with one personal organization, two user folders and one
note in each, in addition to its system containers and self contact. Setup and
all writes finish before measurement. The restart slice mounts a new pane and
opens Explorer at the root; the reconnect slice keeps Explorer mounted at the
root. They measure completed HTTP calls, not WebSocket frames or a real socket
server's CPU: the app uses the suite's MSW interest/acknowledgement transport
twin and the real proxied test API.

The restarts and the unchanged reconnect use one pane with the `app` host
profile and shared runtime policy. The peer-create case runs on [the
simulator](./rust-sync-engine-and-simulator.md#the-apps-runtime-on-the-simulator)
(`folder_changes_missed_while_offline_are_recovered` in
[`app_scenario_tests.rs`](../../packages/core/crates/tearleads-sim/src/app_scenario_tests.rs)):
two devices of one user on the app's engine, without its views, start with one
folder of two notes on a simulated server. An open Explorer adds nothing to that
budget: when a peer's folder appears in a connected pane, the app asks the
engine for local reads alone
([`PaneReconnectMembershipsRevision.test.tsx`](../../packages/app/src/shell/pane/tests/PaneReconnectMembershipsRevision.test.tsx)).

The restart closes the SQLite connection, terminates its worker and disposes
the SDK before mounting another instance with the persisted identity/session
and the same SQLite backing file. A local-only SQL sentinel proves the database
was reopened, not rebuilt from server responses. The backing file is in the
test SQLite WASM VFS, not browser OPFS: this covers a pane/runtime restart, not
an operating-system process restart or browser persistence durability.

Reconnect uses Force Offline then Automatic Network, with no offline intents.
It waits for a new acknowledged connection generation and the crawl started by
that acknowledgement; it never calls an extra refresh to make the test
converge. A network-quiet interval alone can end between the crawl's requests.
In the peer case another device adds one folder while the observer is
disconnected, and the observer must discover it.

The counts below are the enforced per-route ceilings, and each is the highest
count measured for its route, so no column has headroom. The ceilings of the
panes are upper bounds, not equality assertions: a reduction passes and should
be remeasured and documented when an optimization changes the baseline. The
simulator's counts are exact, so a reduction fails there until the budget is
lowered.

| Method and route | First restart | Settled restart | Reconnect unchanged | Reconnect after peer create (simulator) |
| --- | ---: | ---: | ---: | ---: |
| `POST /auth/ws-ticket` | 1 | 1 | 1 | 1 |
| `GET /organization-memberships` | 1 | 1 | 0 | 0 |
| `GET /organizations/:organizationId/billing` | 1 | 1 | 0 | 0 |
| `POST /containers/parent-lanes/query` | 1 | 1 | 1 | 1 |
| `POST /containers/documents/query` | 1 | 0 | 1 | 1 |
| `GET /principals/organization/:organizationId/policy` | 0 | 0 | 0 | 0 |
| `GET /principals/group/:groupId/policy` | 0 | 0 | 0 | 0 |
| `GET /principals/history` | 0 | 0 | 0 | 0 |
| `POST /containers/writer-projections/query` | 0 | 0 | 0 | 1 |
| `POST /documents/writer-projections/query` | 0 | 0 | 0 | 0 |
| `POST /documents/:documentId/sync` (all read-only) | 0 | 0 | 0 | 1 |
| **Total** | **5** | **4** | **3** | **5** |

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

No note or unchanged self contact is synced in any column. A listing [covers
each document](./document-listing-coverage.md): its row carries the document's
update count, and a document whose count the device's cursor covers owes no
read. Only the peer case sends a sync: one read of the metadata document of the
folder the peer created, after resolving that folder's container and metadata
writer projections in one `POST /containers/writer-projections/query`. That
folder is empty: one with subfolders costs another tree request, which lists
them. The simulator answers in the API's place there, so the API's own tests pin
the rows it serves.

The first restart is the first launch after the notes were created. Their folders
moved on the server, so the tree crawl is served their rows and the catch-up
lists their documents, once. No listed row's head is read back: each is the head
its create authored, which the create saved to the discovery head cache. The
unchanged reconnect lists those rows too and reads none of their heads; the peer
case lists the new folder and reads one head, of the document that holds its
name.

The settled restart is every launch after the first: the tree crawl is served no
folder's row, so no document is listed at all. The simulator pins the engine's
share of it in
[`app_restart_tests.rs`](../../packages/core/crates/tearleads-sim/src/app_restart_tests.rs):
one ticket, one memberships read and one tree crawl, whether the folder holds
two notes or eight, or the tree two folders or eight. The crawl lists the root
lane and each known folder's child lane, up to 32 parent lanes per request, and
each folder adds about 135 bytes to it. The root lane's second listing, for
membership, takes one of the 32, so a tree of 31 folders or more needs a second
request. The first restart after a local edit is served the edited note's
folder, whose documents are then listed: one more request than a settled
restart
([`app_scenario_tests.rs`](../../packages/core/crates/tearleads-sim/src/app_scenario_tests.rs)).
The note is not synced and its head is not read, because the device's
own accepted update is behind its cursor. If the app closed after a listing named
a changed note or folder and before its read landed, the next start reads that
one, at one head, one sync and one read of its signer's device chain, and later
starts are settled again. A root refresh that arrives while the crawl's answer
is on its way costs one more tree request, and no document listing.

Nothing lists before the acknowledgement, which the pane delays by 300 ms as a
hub's round trip would, and which the simulator withholds. One case differs: a
document listing that an earlier launch left owed is sent while the WebSocket
ticket is still being fetched, because only an open or opening socket counts as
a connect attempt. It costs no extra request: the acknowledgement's catch-up
does not list that folder again
([`app_restart_tests.rs`](../../packages/core/crates/tearleads-sim/src/app_restart_tests.rs)).
The socket's attempt stays pending while its declaration waits for the local
tree to load, bounded by the 15-second acknowledgement deadline.

A connect costs one tree crawl. Going online starts a crawl, and so does the
interest acknowledgement that follows, which must list after the
acknowledgement because hints sent before it are lost. The first crawl
therefore gives way: it does not start while a connect attempt is pending,
and it is neither started nor retried while the crawl of a current
acknowledgement is owed. If the attempt ends without an acknowledgement, the
first crawl lists, and so it does if the acknowledgement is lost before its
own crawl lists: that crawl cannot run again until a new acknowledgement. It
waits without holding the store's hydration slot, so a refresh or a write's
follow-up crawl made meanwhile lists at once. A crawl costs one request for
every 32 lanes; a lane with more children than its share of the 500-row page, 15
in a full batch, continues in a later request, beside the lanes of the children
it was served
([`sync_containers_tests.rs`](../../packages/core/crates/tearleads-engine/src/sync_containers_tests.rs)).

Before listings covered documents, every opened document probed once per
session: the first restart cost 23 requests with two notes and 35 with eight.
The Rust engine has no such probe.

The document reload probe (retired under `#3840`; its results remain in
[`packages/performance/results/`](../../packages/performance/results/README.md))
repeated the restart up to a thousand notes to show which terms grew with an
account's folders or notes.

Each canary also rejects data mutations and non-200 responses, checks for
delayed follow-up traffic before other UI actions, and tears down the pane.

## Checks for stale keys

After a device removal, an install aware of the new key
[checks personal-org groups](../developer/client-sdk/runtime-behavior.md#key-rotation-after-a-removed-device)
once per start. An install with no newer key sends nothing. A clean check costs
two reads (`GET /auth/device-states/:userId` and
`GET /principals/organization/:organizationId/policy`); groups stay local when
the policy matches stored versions
([`deviceRemovalRotationRetry.test.ts`](../../packages/bob-and-alice/src/scenarios/deviceRemovalRotationRetry.test.ts)).

Sign-in reads devices (and then keys) only when the answer names an unstored
state. An unanswered removal or rotation checks devices again at 30s, 60s, up to
two minutes; a check that finds a new key checks once more on reconnect. Checks
run as exclusive workflows, so concurrent user writes wait.

Before a write, an install
[asks the people whom the folder names](request-budgets/questions-before-a-write.md)
for newer keys: one request each, 16 at most, for the first write on a
connection, and usually none after it.

### The daily look at shared organizations

The one idle-start exception: daily, and once the server names a member's new
key, an administrator's install
[reads every member's keys](request-budgets/shared-key-look.md). Until then a
removed device still reads shared groups and folders: up to a day if no key is
named, longer if no administrator is online.

## Explorer refresh and rebuild

Explorer's Refresh lists the folders and their documents, and reads none when
nothing moved; Rebuild Sync State then reads every listed document. Their
pinned counts, and how each scales to 1,000 notes, are in
[Explorer refresh and rebuild](request-budgets/explorer-refresh.md).

A directory without an open [leave
request](../principals/organization-memberships.md#asking-to-leave) costs nothing
more. An open one costs its check, once per Members head: the reads of the
verified Members history, the member's identity if this device has not pinned it,
and one `GET /auth/device-states/:userId` if a device signed the request.

## Notes that leave a folder

[One head query](request-budgets/notes-that-leave-a-folder.md) serves up to 32
notes.

## Design decisions

These choices keep request counts above the minimum on purpose.

### Authoritative reconciliation

Realtime events are [volatile hints](../developer/api/realtime-hints.md). Interest
routes them to the right lanes but grants no access, and a hint can be lost.
Recovery therefore comes from authoritative reconciliation
([`reconciliation.rs`](../../packages/core/crates/tearleads-client/src/sync/reconciliation.rs),
[`coordinator.rs`](../../packages/core/crates/tearleads-engine/src/sync/coordinator.rs)),
not from replaying a durable delta log, which would need its own replay
authorization, atomic event durability, retention, acknowledgements and ordered
local application.

- Initial hydration discovers authorized parent and document lanes.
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
  ([`packages/core/crates/tearleads-engine/src/sync/realtime.rs`](../../packages/core/crates/tearleads-engine/src/sync/realtime.rs)).
  The acknowledgement advances the connection generation, and the SDK then
  re-lists the tree and each document lane whose container that listing was
  served ([which lanes a catch-up lists](./document-listing-coverage.md#which-lanes-a-catch-up-lists)),
  on a first connection as on a reconnect.
  Distinct login sessions of the same identity receive each other's events.
  An organization read-model hint carries the committed cursor instead of a
  session origin, so each client reads only when that cursor is ahead of the
  one its projection applied: the author's echo of its own post-mutation read
  or committed delta costs nothing, and a sibling client still refreshes.
- Rebuild Sync State, and resuming a paused organization, are recovery
  actions that read documents no listing owes. Explorer's Refresh is not: it
  runs a reconnect's catch-up
  ([Explorer refresh and rebuild](request-budgets/explorer-refresh.md)). While the
  scope can sync, the device-first scope opens every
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
another relevant signal, reconnect, startup or Explorer's Refresh, which runs a
reconnect's catch-up on demand and reads no document when nothing moved. Server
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

A new install's sign-in reads its chain and its key envelopes together, and a
database that has verified a chain before reads only the links after it. The
round trips and what each read costs are in
[device chain reads](request-budgets/device-chain-reads.md).

### Current policy before signed mutations

Group creation and membership changes spend most of their requests reading
policy heads. Their
[organization read model](../glossary/principals.md#organization-read-model)
refresh rides the mutation's response as a
[committed delta](./organization-read-model-sync.md#committed-deltas). The
policy reads feed signed compare-and-swap mutations, so reusing stale
authorization state to save them is not an option. Unlinking a document uses a
current writer projection and rotates the content key via a signed DEK bridge
and sealed keyring (fetching `GET /documents/{documentId}/dek-log` only when a
prior keyring cannot be opened). Moving a document to Trash is a
[durable link-then-unlink workflow](../developer/client-sdk/document-links.md):
an outage can briefly leave both links present, and a retry completes the
remaining leg.
