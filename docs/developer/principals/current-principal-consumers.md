# Current principal-policy consumers

Org Manager label hydration and runtime metadata-root verification use paged
current [policies](../../glossary/principals.md#principal-policy-state) and
require [private history custody](principal-history-recovery.md#key-custody).
Labels bind to the exact signed directory and group
[heads](../../glossary/sync.md#head). Their current artifacts stay paired with
verified policies; they are never stored as fabricated full bundles.
Directory/Admins admission still checks durable pins. Name reads alone leave
other group [checkpoints](../../glossary/sync.md#checkpoint) unchanged. Metadata
roots select their exact older
[Admins](../../glossary/principals.md#organization-admins-group) and
[Members](../../glossary/principals.md#organization-members-group) citations, so
an honest stale root remains distinguishable from a forged reference. These
paths retain offline recovery and operation-lifetime checks. A caller that
selected an exact current head can first recover matching authenticated local
artifacts, rechecking their history proofs, dependencies, lease and durable
pins. Missing evidence or a different cached current head uses the bounded
online reader; other verification failures remain failures. This does not
discover newer server state or replace live object authorization. Metadata
verification uses the [organization](../../glossary/principals.md#organization)
head supplied by its live [writer
projection](../../glossary/sync.md#writer-projection).

## Operation recovery batch

Directory discovery and cited recovery share one caller's batch. Batches belong
to the database's principal-policy coordinator, keyed by an operation token. A
reconciliation pass (remote [container](../../glossary/access.md#container) hydration,
[document](../../glossary/content.md#document) discovery), a sync coordinator drain
(the pump hands every lane run it starts one pass token, which document,
attachment and container-metadata syncs use as their operation), or a user
workflow (a document move's link and unlink legs) mints one token at its root,
and every warmer it
creates with `runtime.principalPolicies.createWarmer({ operation })`
shares one batch, so the pass discovers the directory once. A warmer created
without a token is its own operation. A batch entry is reused only while its
producing lease is live, no
[organization read-model](../../sync/organization-read-model-sync.md) hint has been
applied since its reads began (a citation derived from a reused entry keeps that
entry's epoch), and no durable pin has moved past or forked from a head it
names; otherwise it is evicted and the later caller recovers again under its own
lease. The batch dies with its token at the end of the pass or workflow. It is
the only reuse of scoped evidence: a caller's policy cache keeps bare verified
policies and resolves every scoped citation through the batch, so a cache shared
across operations cannot skip a later operation's discovery or bypass the
batch's hint and pin rules. Evidence handed out from the batch keeps its
producer's lifetime alongside the consumer's until it is used: projection
admission rechecks that composite and cancels a use whose producer has expired.
Local attempts use a separate offline key in that batch. The
[recovery reuse model](../../../formal/tla/container-keying/PrincipalRecoveryReuse.md)
checks these reuse bindings.

Discovery names the head of the device's completed verified directory prefix. An
`unchanged` reply naming exactly that head reuses the prefix, which recovery
authenticates and checks against the reloaded checkpoint like any completed
stage; any other reply, or a prefix that cannot be loaded, reads the first page
unconditionally. The model's `ConditionalDiscovery` action checks that rule:
trusting any `unchanged` reply breaks per-operation freshness. The discovery
page passes through ordinary signature verification; continuation reads remain
bound to its exact current artifacts.
Additional historical directory or Admins citations use local proofs for the
selected head, retaining the source lifetime even when another batch advances
the private prefix. An unrelated server directory advance does not replace that
batch's selected view; every group dependency must still match it exactly. The
next operation discovers the advance, and mutations remain subject to the
server's exact predecessor CAS.

Group-name hydration supplies this same selected authority to metadata-root
verification, preserving its directory binding and lifetime instead of starting
an independent authority recovery for the name reader. Metadata-key unwrapping
also tries exact authenticated local citations before online recovery,
preserving checkpoint, dependency and caller-lifetime checks.

## Group mutations and history views

Built-in member addition/removal and [group-grant](../../glossary/access.md#grant)
revocation also use current evidence and exact receipts; see [current
mutations](principal-current-mutations.md). Built-in group shares use current
evidence for planning and grant minting; see
[sharing](principal-current-sharing.md). Built-in group creation walks signed
directory names through current policies one at a time and publishes the
authenticated group genesis and directory successor together. Recovery already
serializes each organization; the name walk keeps only one group current in
flight, so its latency grows with group count. Creation/deletion outcomes share
the durable operation journal.

Group-history views select at most 32 rows from privately verified index proofs;
Org Manager offers older pages without fetching a complete group bundle. The
immediate predecessor remains verified for the boundary row's membership diff.
Rows end at the requested reference even when recovery reuses a newer local
head. The internal recovery result keeps that head's current artifacts and
policy. Missing or corrupted disposable page evidence can replay signed pages
once online; offline reads fail without changing durable pins. A pin change
while a page is being read invalidates the display result as a recovery race. An
unavailable first history page preserves the independent local member list and
shows the history-unavailable view. Older-page failures remain explicit for
retry; integrity and storage failures still reject the details load.

Organization history selects the same 32-entry windows and authenticates
directory payloads against those exact private proofs. Roster-scoped public
sources recover only the required group citations, including deleted groups.
Each API page rechecks live roster access. One verified display page per
organization is cached in memory; the UI retains older rows only as requested.
Organization history requires the host's private paged resolver. The 32-entry
bound limits directory versions, not the number of groups cited by each
directory. Evidence bytes and public recovery work also grow with distinct cited
groups; the HTTP fixture exercises both one and eight ordinary groups.

## Stale heads and document purge

Stale container and inline
[document-rekey](../../sync/document-rekey-and-audit-history.md) errors return
at most 16 compact principal heads. The API verifies current state with bounded
history preparation and discloses heads only for
[principals](../../glossary/principals.md#principal) the requester may read.
Built-in create and sync workflows recover the signed evidence with the private
paged resolver, then refresh the parent projection before rebuilding a container
create under its original lifetime. This keeps public evidence sources current
when the retry admits newer policies. The hints themselves do not advance trust
checkpoints. Hosts without a paged resolver cannot consume these hints through a
full-history fallback. The wire field is `principalHeads`; API-client failures
expose `stalePrincipalHeads`.

Terminal [document purge](../../sync/document-purge-verification.md) responses
also use `policyEvidence`. Each source ends at the cited group head or the first
signed directory binding needed to authenticate it. Recovery never selects the
latest directory merely because it exists. Every page reauthorizes the signed
[purge path](../../glossary/access.md#authorizing-container-path) and binds the
original reader, document and organization; a reader who had access at purge
time may recover the proof after later revocation or group/container deletion.
No later membership is disclosed through that grant.

Both purge endpoints use bounded server preparation. A cold POST or proof GET
returns a validated `202` only after its transaction rolls back; durable
verification then advances by at most 32 signed entries per response. The client
repeats the identical request until it receives the terminal proof. It does not
retry network failures, ambiguous acknowledgements or `503` refusals as though
they were successful preparation. A coded preparation-unavailable `503` with
`committed: false` certifies rollback. Real HTTP tests clear all verification
hints at 64 and 128 versions, require preparation responses for both endpoints,
and check that each POST continuation leaves the document and purge event
unmodified.

The SDK authenticates paged public history and all terminal artifacts before
checking their currency. Baseline verification and page recovery do not advance
pins. The final purge commit admits the authenticated observations atomically
with document teardown, rechecks forks and local currency, and keeps its private
lease guard active through the outer SQLite commit. Unavailable proof
connections to newer durable pins trigger bounded private ancestry recovery:
reuse authenticated local history first, then use the ordinary authorized page
endpoint when needed. This cannot extend a terminal grant or admit the recovered
newer heads. If neither source is available, deletion is deferred. The
64/128-version HTTP fixtures enforce responses below 90 KB, with no inline
policy chains and no full-history reads; response size can still grow with
distinct cited groups and container or document evidence. Standalone purge/sync
hosts must provide the private paged resolver; there is no full-history wire
fallback.

See [durable recovery](principal-history-recovery.md) for the underlying paging,
private custody, and checkpoint contracts.

## Request costs

The private paged runtime adds directory and group reads for metadata authority
and [scoped projection recovery](principal-history-recovery.md#scoped-recovery).
Signed entries in a bare policy cache do not carry organization, dependency and
operation-lifetime bindings; they cannot replace that recovery. A completed
local stage of an exact pinned head needs no confirmation read, and one pass or
workflow operation discovers the directory once, so the remaining policy reads
are one discovery read per operation, answered with a bare head when the device
already holds it, and first reads of heads new to the device. See the
[acceptance evidence](../../principals/principal-history-acceptance.md#ordinary-workflow-cost)
for the security tradeoff.

The app's request-volume tests enforce the [budgets](../../sync/request-budgets.md)
below, together with per-route limits and mutation-count assertions. They are
local fixed-cardinality measurements, not production benchmarks.

[`OrganizationBootstrapRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/OrganizationBootstrapRequestVolume.test.tsx)
caps personal bootstrap and the creation and activation of another
organization; both ceilings are in the
[budget table](../../sync/request-budgets.md#operation-budgets). Bootstrap is
capped at two organization-policy reads and the additional organization at
none, and neither reads public history. Provisioning seeds discovery
evidence for the profile documents it signed, the destination roles of the
containers it created, and recovery of the founding policy heads, so neither
flow fetches those documents' writer projections, verifies the provisioned
containers through their projections, or reads group policy history for the
founding heads. A provisioned container's projection is read on its first
write instead.

A cold Org Manager open uses three requests: one read-model read, one
organization-policy read and one Admins-policy read
([`DualPaneProvider.groupsRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/DualPaneProvider.groupsRequestVolume.test.tsx)).
An active peer reconciles an ungranted group change with four policy/read-model
requests and no container or document fanout; its unchanged Admins stage needs
no read
([`DualPaneProvider.activePeerRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/DualPaneProvider.activePeerRequestVolume.test.tsx)).

[`PaneRestartRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/PaneRestartRequestVolume.test.tsx)
caps a persisted-database pane restart in three cases: the first restart
after local creates, a settled restart (also when a root refresh arrives
before the tree crawl answers), and the first restart after a local edit.
[`PaneReconnectMembershipsRevision.test.tsx`](../../../packages/app/src/shell/pane/tests/PaneReconnectMembershipsRevision.test.tsx)
caps an unchanged reconnect, and the simulator's
[`app_scenario_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_scenario_tests.rs)
the discovery of one peer-created folder.
Every one of these cases pins organization-policy, group-policy and public
history reads at zero. Each reconnect makes one WebSocket ticket request and
no memberships read, since the acknowledgement names the revision of the list
the pane holds. The ceilings of the panes are upper bounds, not required
minimum counts, and the simulator's counts are exact; they and the per-route
table are in
[restart and reconnect](../../sync/request-budgets.md#restart-and-reconnect),
with the persistence boundary. The two pane fixtures contain two user folders
and two notes and exclude pending mutations. The reconnect awaits the crawl of
the real acknowledgement; restart uses the initial connection and checks for
late requests after network quiet. The peer-create reconnect runs on a fixture
of its own, so the totals are not an incremental cost comparison.

[`GroupMutationRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/GroupMutationRequestVolume.test.tsx)
caps creating the first group and a later one, adding a peer to each, and
each creation/addition pair; the ceilings are in the
[budget table](../../sync/request-budgets.md#operation-budgets). No phase
reads the read model or public history: the create's and the commit's
responses carry the read-model delta, the hint naming the post-mutation cursor
costs none, and locally held policy history replaces `GET /principals/history`.
A create is capped at one organization-policy read; the first create also
reads the roster profile container's projection, which bootstrap no longer
reads. The first addition, which enrolls the peer in Members in the same
commit, is capped at 4 organization-policy and 2 group-policy reads, and a
later addition at 2 organization-policy reads and no group-policy read.
Creation receives no rollback preparation response:
registration and each Admins successor publish the stored Admins head's strict
authority progress, which the first create used to prepare through a 202 round
that resent its 27.8 KB body. Policy writes acknowledge
heads rather than echoing policies, so a group create receives about 0.8 KB
(17–18 KB before) and a group policy commit 0.7–1.9 KB (36–60 KB before): the
first creation/addition pair then received 372 KB (452 KB before) and a later
pair 37 KB (90 KB before). Later changes brought them to about 212 KB and
18 KB.

The Admins enrollment fixture in
[`DualPaneProvider.groupsRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/DualPaneProvider.groupsRequestVolume.test.tsx)
permits 41 completed requests, plus explicitly counted validated preparation
continuations. It caps organization-policy reads at 7, group-policy reads at
3 and public history reads at 0, with body ceilings of 132,000 request bytes
and 475,000 response bytes (about 0.47 MB measured, including the roster
profile projection read that bootstrap no longer makes).
The root attachment-sharing fixture in
[`DualPaneProvider.sharing.test.tsx`](../../../packages/app/src/shell/pane/tests/DualPaneProvider.sharing.test.tsx)
permits 46 requests, with body ceilings of 104,700 request bytes and 345,000
response bytes (about 0.32 MB measured). Container mutation
acknowledgements carry hashes and policy acknowledgements carry heads rather
than echoes, which keeps the Admins policy commit at about 3.5 KB (73 KB with
echoed policies). Container mutations cite stored
[manifests](../../glossary/access.md#access-manifest) by
`{containerId, manifestHash}` and principal policies by head rather than echoing
path bundles or policies.

[`ExplorerUploadRequestVolume.test.tsx`](../../../packages/app/src/mini-apps/explorer/ExplorerUploadRequestVolume.test.tsx)
measures 5 calls and 2.1 KB received for a small Explorer upload and permits 6
calls and 2,300 response bytes; its
[blob stage](../../glossary/content.md#blob-stage) costs three calls (initiate with
the first part's upload source, the part bytes, and the
[attachment bind](../../glossary/content.md#attachment-binding) that completes the
stage, carries the document's first content update, and acknowledges its KEK
targets by hash).

[`FolderMutationRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/FolderMutationRequestVolume.test.tsx)
sets these ceilings, which include private current-policy reads:

| Operation | Request ceiling |
| --- | ---: |
| Create folder | 3 |
| Link document | 2 |
| Unlink document | 2 |
| Trash document | 4 |
| Trash folder | 4 |
| Restore folder | 5 |

The folder workflows, whose heads are all completed locally, permit no public
history or group-policy reads. Sharing discovery reads across passes would need
the same organization, dependency, checkpoint and lifetime checks as scoped
recovery, plus a freshness argument the per-pass read supplies. Document syncs
that a pass schedules through document stores run in a coordinator drain and
share its operation, so a drain discovers once rather than once per sync.
