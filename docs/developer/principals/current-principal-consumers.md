# Current principal-policy consumers

Org Manager label hydration and runtime metadata-root verification use paged
current [policies](../../glossary/principals.md#principal-policy-state). Labels
bind to the exact signed directory and group
[heads](../../glossary/sync.md#head). Their current artifacts stay paired with
verified policies; they are never stored as fabricated full bundles.
Directory/Admins admission still checks durable pins. Name reads alone leave
other group [checkpoints](../../glossary/sync.md#checkpoint) unchanged. Metadata
roots select their exact older
[Admins](../../glossary/principals.md#organization-admins-group) and
[Members](../../glossary/principals.md#organization-members-group) citations, so
an honest stale root remains distinguishable from a forged reference. A caller
that names the exact head which is saved as current gets the [saved
history](principal-history-recovery.md#using-a-saved-history-again); any other
is read from the server, and a history that fails a check stays a failure. This
does not discover newer server state or replace live object authorization.
Metadata verification uses the
[organization](../../glossary/principals.md#organization) head supplied by its
live [writer projection](../../glossary/sync.md#writer-projection).

## Groups that sync reads

While sync verifies a [writer
projection](../../glossary/sync.md#writer-projection), it reads each group state
that the projection names at most once
([`step_policy_warmup.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_policy_warmup.rs)).
It uses a policy that the running sync has verified already. A saved one it uses
only after a [new check of its
signatures](principal-history-recovery.md#using-a-saved-history-again). Any
other it reads from the server, with the organization's policy and
[Admins](../../glossary/principals.md#organization-admins-group). The [recovery
reuse model](../../../formal/tla/container-keying/PrincipalRecoveryReuse.md)
covers which reuse is safe.

Once the projection that names the policies has verified, their checkpoints are
stored. Sync stores a policy itself only in three cases
([`step_policy_warmup_pages.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_policy_warmup_pages.rs)):

- Reading it took more than two answers of the server.
- It is an organization's, and a new root folder has to be checked against its
  founder.
- It was read to check the signed proof of a deletion, and a signer of that is
  new to this device.

After a restart, any other policy is read from the server again when it is
needed, unless something else has saved it: a [history
read](principal-history-recovery.md#what-is-saved), the registration, the
creation of the organization, or a change that this device signed.

A caller that holds a verified policy can ask whether it is still the current
one. An `unchanged` reply counts only if it names exactly the head of the local
checkpoint
([`principal_sync_fetch.rs`](../../../packages/core/crates/tearleads-engine/src/sync/trust/principal_sync_fetch.rs)).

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

Group-history views select at most 32 rows of the verified history; Org Manager
offers older pages without fetching a complete group bundle. The immediate
predecessor remains verified for the boundary row's membership diff. Rows end at
the requested reference even when the history had to be read up to a newer head.
Entries that the saved index cannot prove are read from the server again. An
unavailable first history page preserves the independent local member list and
shows the history-unavailable view. Older-page failures remain explicit for
retry; integrity and storage failures still reject the details load.

Organization history selects the same 32-entry windows and compares each
directory payload with the hash in the signed entry of its version, persisting
verified directory ciphertexts in `organization_policy_directories` (always
re-hashed against the signed `payloadCiphertextHash` before reuse). For the
active, unpaused organization, a low-priority background warmer
([`sync_org_policy_warm.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/warm/sync_org_policy_warm.rs))
checks local warmth with zero HTTP once realtime is acknowledged and sync is
quiet, warming only the latest display window and unread custom group names
when missing; foreign organizations and older `beforeVersion` pages remain
strictly on-demand. Roster-scoped public sources recover only the required
group citations, including deleted groups. Each API page rechecks live roster
access. One verified display page per organization is cached in memory; the UI
retains older rows only as requested. The 32-entry bound limits directory
versions, not the number of groups cited by each directory. Evidence bytes and
public recovery work also grow with distinct cited groups; the HTTP fixture
exercises both one and eight ordinary groups.

## Stale heads and document purge

Stale container and inline
[document-rekey](../../sync/document-rekey-and-audit-history.md) errors return
at most 16 compact principal heads. The API verifies current state with bounded
history preparation and discloses heads only for
[principals](../../glossary/principals.md#principal) the requester may read.
Built-in create and sync workflows read the signed evidence in pages, then
refresh the parent projection before rebuilding a container create under its
original lifetime. This keeps public evidence sources current when the retry
admits newer policies. The hints themselves do not advance trust checkpoints.
The wire field is `principalHeads`; API-client failures expose
`stalePrincipalHeads`.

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

The engine takes a purge only if it follows from what the device has verified
itself; see [document purge
verification](../../sync/document-purge-verification.md#what-a-proof-has-to-follow-from).
The 64/128-version HTTP fixtures enforce responses below 90 KB, with no inline
policy chains and no full-history reads; response size can still grow with
distinct cited groups and container or document evidence.

See [durable recovery](principal-history-recovery.md) for paging, checkpoints
and what is saved.

## Request costs

Reading a group takes the organization's policy and Admins as well, unless the
device holds them (see [organizations and
groups](principal-history-recovery.md#organizations-and-groups)). A head that is
saved as current needs no request, and a policy that sync asks for conditionally
is answered with a bare head when the device already holds it. See the
[acceptance
evidence](../../principals/principal-history-acceptance.md#ordinary-workflow-cost)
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
caps a persisted-database pane restart twice: the first restart after local
creates, and the settled restart after it.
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
history or group-policy reads.
