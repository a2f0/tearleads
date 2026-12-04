# Document Sync Models

The [model index](../models.md) entries for the models in this directory. Each
entry summarizes what the model checks and links its mapping document, which
names the production seams, bounds, and negative controls.

## Sync Lane Concurrency

[`SyncLaneConcurrency.tla`](./SyncLaneConcurrency.tla)
checks worker bounds, structural ordering, exclusivity, trailing requests, and
backoff. See the [mapping](./SyncLaneConcurrency.md).

## Document Keyring Reachability And Cross-Boundary Wrapping

[`DocumentKeyringReachability.tla`](./DocumentKeyringReachability.tla) specifies
the target `#3588` protocol for document content-key rotation via predecessor
bridges and sealed DEK keyrings with ML-KEM-1024 cross-boundary target wrapping
([#3588](https://github.com/a2f0/tearleads/issues/3588)): single-folder writers
rotate across linked folders without a spanning member, ancestor revocations
carry multi-linked folders and path-currency checks block wrapping to stale
KEKs, readers verify every unwrapped DEK against its epoch commitment, and
retained members recover past poisoned bridges or keyrings via historical wraps
(`UseWrapBackstop`). Two registered configurations and five single-rule
negative controls verify the invariants ahead of the API/SDK wire cutover. See
the [mapping, controls, and boundaries](./DocumentKeyringReachability.md).

## Document Baseline Dominance

[`BaselineDominance.tla`](./BaselineDominance.tla)
models the no-data-loss gate for document sync baseline redirection: a
normal-mode read may omit an older-epoch update only when a readable
current-epoch baseline provably dominates it, and raw mode always serves the
complete retained missing frontier. A baseline is a group of segments, and
only a whole group is readable. `NoDataLoss` is stated against what the
stored segments actually carry, and five controls show that the vector
coverage check, the whole-group rule, coverage read from spans, raw-mode
completeness, and keeping current-epoch updates each carry an invariant.
Because the other invariants
share the `Dominated`/`Older` operators with the serve action, TLC alone cannot
check the dominance definition itself; the registered
[`BaselineDominanceTraceExport.tla`](./BaselineDominanceTraceExport.tla)
closes that blind spot by exporting every served behavior into the committed
fixture
[`BaselineDominanceTraces.json`](./BaselineDominanceTraces.json)
(`bun run generate:protocol-traces`, drift-checked by
`bun run check:protocol-traces`), which the TypeScript replay suite drives
through the real dominance/redirect kernels and an independent
componentwise-counter oracle on every push. See the
[production mapping, trace bridge, bounds, and assumptions](./BaselineDominance.md).

## Deferred Document-Tail Settlement

[`DeferredTailSettlement.tla`](./DeferredTailSettlement.tla)
models the [device-first](../../docs/developer/client-sdk/device-first.md) outgoing-delta
marker across local edits, durable queue writes, restarts, sync preparation,
server acceptance, incoming updates, reset/reinitialize, relink, and deletion,
and requires that persisted coverage never outruns accepted or durably queued
work and that a stale completion can never publish into a replacement
generation. See the
[production mapping, explored orderings, invariants, and bounds](./DeferredTailSettlement.md).

## Outgoing Queue Merge

[`OutgoingQueueMerge.tla`](./OutgoingQueueMerge.tla)
models two runtimes sharing one durable outgoing queue while a sync pass
replaces a run of consecutive queued local rows with one row holding exactly
their operations, alongside edits, full-state rows, submission, acceptance,
lost acknowledgements, settlement by id, conflict re-keying, and restarts. It
requires that no local operation is lost, that an update id never names two
contents, and that a merged row keeps its first member's queue position. See
the [production mapping, negative controls, and bounds](./OutgoingQueueMerge.md).

## Void Update Progress

[`VoidUpdateProgress.tla`](./VoidUpdateProgress.tla)
models readers of a document whose server log can hold an update with a false
op span. Each reader judges served updates in server order, voids the ones it
can never apply, and records a processed cursor the server pulls after; a
decoder upgrade or an older replaced state withholds the cursor so the device
judges again. A Loro runtime failure leaves its update unsettled until enough
process lifetimes have each failed it, and the user's reload, which the app
asks for after a failure, starts the next one. A key rotation's rebuild of accepted
history charges a death to the rotation, never an update, and a window the
process outlives clears the attempts of the updates it read. It requires that
no void update's operations are applied, that devices that processed the same
log with the same judge and final voids agree, that a runtime failure voids no
update before its bounded attempts with no clean read between them, that a
rotation's death spends no update's attempts, and that every device eventually
holds what a fresh reader on its decoder holds. See the
[production mapping, negative controls, and bounds](./VoidUpdateProgress.md).

## Content-Key Commitment

[`ContentKeyCommitment.tla`](./ContentKeyCommitment.tla)
models readers of a document across its content-key epochs. Each epoch commits
to its key, the API refuses an update that commits to another, and a reader
judges an update only under the committed key: an AES-GCM or plaintext-hash
failure under it is a void, and holding another key leaves the update
unavailable without moving the cursor. Openers may wrap another key to some
targets, and a reader may be handed a stale key. It requires that every
recorded verdict is the one the committed key gives, so readers agree, and that
a reader whose wraps hold the committed keys eventually judges the whole log.
See the [production mapping, negative controls, and bounds](./ContentKeyCommitment.md).

## Rotation Baselines Past a False Op Span

[`BaselineCursorCoverage.tla`](./BaselineCursorCoverage.tla)
models the server's coverage checks for a rotation baseline over a log that
can hold an overclaimed op span. A baseline signs its author's processed
cursor only when the history it carries holds the frontier the cursor was
recorded with, and the gate and the redirect weigh only updates committed
after it. It
requires that no accepted baseline lacks a truthful operation, that an author
that judged the whole log is never refused, and that a new reader starts at
the latest accepted baseline. See the
[production mapping, negative controls, and bounds](./BaselineCursorCoverage.md).

## Document Peer Ownership

[`PeerOwnership.tla`](./PeerOwnership.tla)
models the server's peer-ownership rule. A span past a peer's committed
frontier claims an unowned peer, passes on its writer's own, and refuses the
request on another user's, while a re-assertion within the frontier is open to
every writer. Peers stay secret until their first commit. A dishonest member
commits forged spans on peers it has seen, and a republisher may recreate a
document from its full committed history. A device refused on a peer the
recreation claimed rebases its unsent operations onto a fresh secret peer. Each
update also declares the op ids it depends on: the server refuses one past a
peer's committed frontier, and readers void an update that depends on other ops
than it declares, so the dishonest member cannot depend on a device's unsent
ops. After a personal-organization billing purge, a stale owner device may
recreate a replacement from a strict prefix of committed history while a
fresher owner device relays the omitted operations under their original op ids
(never duplicating them onto a fresh peer) and re-invited non-owner members
receive recreated folders as fresh shares on fresh secret peers instead of
rebinding pre-purge copies, so write liveness holds unconditionally. It
requires that no reader voids an honest update, that no other user occupies a
device's counters past what it committed, that an honest request is refused
only for another user's peer past its frontier or for a dependency a stale
owner recreation omitted, that no device accepts an update a fresh reader
voids, that no reader holds one honest edit under two op ids, that an owner's
full restoration is never refused, and that every queued honest edit is
unconditionally committed. See the
[production mapping, negative controls, and bounds](./PeerOwnership.md).

## Opened-Document Recovery Probes

[Raw-history reconstruction](../../docs/sync/raw-document-history-recovery.md) before
key rotation is covered separately by
[RawHistoryRecovery](./RawHistoryRecovery.md), including install
ownership, checkpoint retirement, waiting writers, and fair worker termination.

[`RestartProbeConvergence.tla`](./RestartProbeConvergence.tla)
models startup and acknowledged-reconnect probes, peer writes during the
handshake or an in-flight pull, and signal-sequence coalescing for encrypted
Loro body and [attachment-slot](../../docs/glossary/content.md#attachment-slot)
state. See the
[production mapping and model boundary](./RestartProbeConvergence.md)
for the action seams, fairness assumptions, and excluded blob-hydration layer.

## Container Metadata Under Lost Hints

[`DiscoveryPublication.tla`](./DiscoveryPublication.tla)
checks commit-ordered discovery with concurrent live and removal writers.
Every committed change remains available above a page's saved watermark
until the client observes it.

[`DiscoveryLaneResumption.tla`](./DiscoveryLaneResumption.tla) models the
document lanes a device lists at sign-in and across later peer writes while a
reload can stop it anywhere between the batched listing and each lane's apply.
A lane settles only with an applied listing that left nothing staged, and a
lane still missing documents stays durably owed. A start that is connecting
leaves the owed lanes to the acknowledged connection's catch-up; otherwise, or
when the attempt ends without an acknowledgement, it runs a watermarked tree
crawl and resumes every owed lane itself, followed by periodic watermarked
catch-up while the session stays online without an acknowledged connection. The
device converges however many reloads land, and the catch-up of an attempt
pending at the start never re-lists lanes that start's resume listed; a
connection made after the resume ran may list any lane again. See the
[production mapping and negative controls](./DiscoveryLaneResumption.md).

[`MetadataListingConvergence.tla`](./MetadataListingConvergence.tla)
models a client holding a container metadata document while a peer's edit hint
is lost: offline, closed, or before its interest is acknowledged. Each
acknowledged connection re-lists the client's lanes from their watermarks, and
a listed metadata version the local copy does not cover owes a read, in memory
and durably, before the watermark passes the row. TLC checks that some evidence
of an unread edit always survives, through crashes and reads in flight, and
that the client eventually holds the server's version. See the
[production mapping and negative controls](./MetadataListingConvergence.md).

## Ordinary Documents Under Lost Hints

[`DocumentListingConvergence.tla`](./DocumentListingConvergence.tla)
models a client holding an ordinary document that it no longer probes on every
restart and reconnect. Each acknowledged connection re-lists the client's lanes
from their watermarks, a device-first hint also forces a lane listing, and a
listed update count the client's processed cursor does not cover owes the
document a read, durably, before the watermark passes the row (never lowering
an existing debt). So does a listed access head that is not the one the
record's key bundle was issued under, before the row is applied. A failed or
paused listing leaves the watermark behind and retries. A store that opens
later reads the debt, probes when its record holds no key bundle or its cursor
is withheld, and reads remembered closed-store hints. TLC checks that some
evidence of an unread edit or an unread access head always survives, through
crashes, failed listings, and reads in flight, that evidence also survives a
read a lagging replica serves, and that the client eventually holds the
server's version and settles debts and withheld cursors. Once a launch, the
initial probe lists the lane from no watermark and owes reads the same way, and
asks the open store to make them. See the
[production mapping and negative controls](./DocumentListingConvergence.md).

[`DocumentLanePolling.tla`](./DocumentLanePolling.tla) models the step
before that listing: which lanes a catch-up lists. Every server write that
changes what a container's document lane returns republishes the container's
row, so the tree crawl that follows an acknowledged connection is served the
row and owes the lane a listing, durably, before the serving lane's watermark
passes it. Tree listings outside a catch-up owe the lane the same way with no
sweep behind them. The catch-up lists the owed lanes alone, and a listing
settles only the request it read before it was sent, and only when the listing
succeeds. TLC checks that an unlisted change always leaves something to oblige
a listing, through crashes, failed listings, and listings in flight, that the
client eventually lists every change, and that owed listings settle by the next
acknowledged connection. See the
[production mapping and negative controls](./DocumentLanePolling.md).

[`CatchUpCoordination.tla`](./CatchUpCoordination.tla) models the catch-up
state machine (`catchUpMachine.ts`) that defers unforced document-lane listings
while a reconnect crawl or sweep turn is pending, bounds the turn wait with an
overdue transition, ignores late completions from superseded waits, and fences
incomplete-crawl fallback vouching against shared acknowledgements and
per-container pending discovery retries. See the
[production mapping and negative controls](./CatchUpCoordination.md).

[`SharedDatabaseListing.tla`](./SharedDatabaseListing.tla) adds a second
runtime on the same database, such as a second browser tab. The two share the
lane watermark, the debt and the saved record, and each keeps its own copy of
the open document. One runtime's listing consumes the row for both and its
pull settles the debt for both, so a catch-up also asks a store for a pull
when the saved record holds content its copy lacks, and a failed catch-up
listing leaves the lane uncovered while still running the ask. TLC checks that
a connected runtime's stale copy always has something of its own left to oblige
a read, and that every runtime's copy converges. See the
[production mapping and negative controls](./SharedDatabaseListing.md).

## Epoch Advances Without a Covering Baseline

[`EmptyFrontierUnlink.tla`](./EmptyFrontierUnlink.tla)
models the acceptance gates for the two
[content-key](../../docs/glossary/keys.md#content-key) epoch advances that carry
no [rotation baseline](../../docs/glossary/keys.md#rotation-baseline): a
document unlink submitted without one, and a link that advances the epoch. Both
require a committed frontier proved empty under the document manifest-head
write lock, and a covering unlink's baseline is refused when it falls short of
the committed frontier and commits whole or not at all. See the
[mapping, negative controls, and bounds](./EmptyFrontierUnlink.md).

## Staged Baseline Commit

[`StagedBaselineCommit.tla`](./StagedBaselineCommit.tla)
models a rotation baseline uploaded ahead of time and committed by reference:
a stage that takes segments in index order, the commit that places them ahead
of an inline final segment under the manifest-head write lock, the sweep of
expired stages, and a reader redirected to the latest whole group. TLC checks
that no staged segment is served before its commit, that a committed group is
whole and covers the committed frontier, that no delete removes a committed
segment's payload, that a reader paging one baseline loses nothing when a
newer one commits, and that a rotator eventually commits under bounded writes.
See the
[mapping, negative controls, and bounds](./StagedBaselineCommit.md).

## Attachment Key Reachability

Attachment key availability across links, unlinks, and container rotations is
modeled in [AttachmentKeyReachability](./AttachmentKeyReachability.md).
This includes attachment cache invalidation between the link and unlink steps
of a single-device move.

## Attachment Envelope Authority

[BlobEnvelopeAuthority](./BlobEnvelopeAuthority.md) checks that a
[binding](../../docs/glossary/content.md#attachment-binding) writer preserves other
active bindings’ envelopes and that fresh wraps use verified current container heads.

## Attachment Content Identity

[`AttachmentContentIdentity.tla`](./AttachmentContentIdentity.tla)
models authenticated attachment intent and concurrent hydration. See the
[mapping and boundaries](./AttachmentContentIdentity.md).
[SharedCopyReclaim](./SharedCopyReclaim.md) checks that deleting
one slot's row keeps a hydrated copy another slot still holds.

## Historical Write Authority

[ContentWriteAuthority](./ContentWriteAuthority.md) checks delayed
reads across ancestor grants, group removal, and leaf advancement, including a
reader on another link of the document after the writer's container is
unlinked and deleted, and that carried rekeys precede the head lock.
