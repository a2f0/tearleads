# Document Peer Ownership

[`PeerOwnership.tla`](./PeerOwnership.tla) models the server's peer-ownership
rule for document sync (#3194, part B1b; #3588), which closes
[preempted operations](../../../docs/sync/peer-ownership.md), and how a device
recovers when the server refuses it under that rule.
A Loro operation id is a peer and a counter, and each committed update
declares a span (peer, start, end) for every peer it carries. The server keeps
the committed frontier F, the highest span end on each peer. Readers apply
updates in server order and void one that reuses an op id they already hold
with other content, so the earliest carrier wins. Before this rule, a member
who read a device's peer from history could commit that peer's next counters
before the device's own update landed, and every reader then voided the
device's update.

The server walks a request's spans under the document lock. A span ending
at or below F re-asserts committed counters, which any writer may do. A span
past F claims an unowned peer for its writer's signing device
`(owner_user_id, owner_device_id, owner_key_fingerprint)`, passes on a peer
that exact signing device owns (preserving ownership across `UserDeviceState`
state-hash rotations because `owner_device_id` stores the canonical device
UUID or `"root"`), and refuses the whole request on a peer another user or
same-user sibling device owns, naming the refused peers with their frontiers.
Peers are secret per record (part B1a), so nobody can name an honest device's
peer before that peer's first commit, and that first commit claims it.

If a full copy of a document's history is recreated under another user, that
recreation claims every peer the copy carries for the republisher. A device
still holding unsent operations on such a peer is refused, forks at
A = min(live, F) on each refused peer, moves to a fresh secret peer, writes
everything past A again on it (the content stays, the attribution does not),
and resubmits. Nobody knows the fresh peer, so the resubmission claims it, and
everything else it carries is within F.

After a personal-organization billing purge, the owner's recovery derives fresh
replacement container and document ids per replacement organization so the
owner's own devices converge under one user while re-invited non-owner members
receive recreated folders as fresh shares instead of rebinding pre-purge local
CRDT copies onto the owner's recreated streams
([billing purge recovery](../../../docs/developer/billing/billing-purge-recovery.md)).
No non-owner member therefore encounters a stale recreation on a peer another
user owns, and write liveness holds unconditionally without parking (#3588).

Each update also depends on op ids its payload builds on, and a reader that
lacks one voids it (part B2). Before the rule below, a member who had read a
device's peer could commit an update on its own peer that depends on the
device's next counter. Its spans name only its own peer, so ownership passed
it. The device held that op unsent and accepted the update, while every other
reader voided it, and then every later update the device built on it. Each
update now declares its dependencies under its signature. The server refuses
a declared dependency past F, naming its peer with F, and every reader voids
an update whose payload depends on other op ids than it declares. Every reader
then judges dependencies against committed ops, so all of them void the
forged update.

## Actors

- Two honest devices (`<< "u1", "d1" >>` and `<< "u2", "d2" >>`) edit at the
  next counter of their current peer (`Edit`, at most `MaxEdits` each). They
  submit their queue, alone or with everything they hold (`Submit`). Carrying
  everything stands for a lagging delta or a republished history that
  re-asserts every peer from counter 0, and one the server refuses stays
  queued. They import the committed log (`Pull`) and record what they saw
  committed (`known`).
- A refused device forks at `ForkPoint` and rebases its unsent operations onto
  a fresh secret peer (`Rebase`) when the refusal's frontiers cover what it saw
  committed (`SeenCommitted`), or relays the missing committed operations under
  their original op ids (`Relay`) when a stale owner recreation lowered a
  peer's frontier below `SeenCommitted` on a dependency refusal.
- Two attackers — another user (`Dishonest = << "x", "dx" >>`) and a
  compromised sibling device of Device 1's own user
  (`SiblingDishonest = << "u1", "d_evil" >>`) — commit forged content at one
  counter of a peer they can name (`Forge`): a re-assertion below F, or the
  peer's next counter. `Dishonest` can also commit an op on its own peer whose
  payload depends on a nameable peer's next counter, declaring that dependency
  or none (`ForgeDependent`). Attackers can name peers in the committed log,
  and with `PublicPeers` every device's current peer (`Nameable`).
- A republisher recreates the document from its full committed history
  (`Recreate`), claiming every peer in that history without losing committed
  operations, or a stale sibling device of owner `u1`
  (`OwnerStaleSibling = << "u1", "d1_stale" >>`) recreates the document after a
  personal-organization billing purge from a strict per-peer prefix of committed
  history (`OwnerStaleRecreate`, bounded together with `Recreate` by
  `MaxRecreations`). `OwnerStaleRecreate` claims pre-purge peers as
  `RecoveryOwner("u1") = << "u1", "user-recovery" >>` (unless
  `NoRecoverySharing = TRUE`) and resets non-owner device `2` (`u2`) to join as
  a fresh share on a fresh secret peer. A third owner
  sibling holding the full pre-purge history
  (`OwnerFreshSibling = << "u1", "d1_fresh" >>`) republishes it under
  `RecoveryOwner("u1")` (`OwnerRestore`).
- Readers judge the committed log in server order (`Reader`, `JudgeFrom`): an
  entry is void when it reuses a held op id with other content, depends on an
  op id they do not hold, or depends on other op ids than it declares
  (`Unreadable`). A device judges from what it holds, unsent ops included.

A request is one update here, and the device's request and the server's
locked processing are one step. The owner row is the writer of the first
committed entry carrying a peer, because that entry is past F = 0 and claims
it. Every writer declares exactly the operations it carries. An honest update
depends on every op the device holds that it does not carry, and declares
exactly that; a recreation's full history depends on nothing. A refusal names
the peers another user owns when there are any, and otherwise the peers of the
uncommitted dependencies.

## Production Mapping

| Model action or predicate | Production implementation |
| --- | --- |
| `Submit` / `Refuses` / `Preempting` / `Uncommitted` | [`claimDocumentPeers`](../../../packages/api/src/documents/documentPeerOwners.ts), called from [`appendDocumentUpdates`](../../../packages/api/src/workflows/documents/mutations/appendOutgoingUpdates.ts) with the request's newly verified updates and verified signer identity while the document head lock is held; its pure Rust core [`judge_document_peer_spans`](../../../packages/core/crates/tearleads-core/src/keying/document/peer_spans.rs) (exposed via [`judgeDocumentPeerSpans`](../../../packages/crypto/src/keying/documentAccess/documentPeerSpans.ts)) canonicalizes the signer device via [`parse_artifact_signer`](../../../packages/core/crates/tearleads-core/src/canonical/artifact_signer.rs), walks each update's declared dependencies, then its spans, in request order, and raises each frontier as it goes |
| `Owner` | a `document_peer_owners` row ([`documentPeerOwners`](../../../packages/api-shared/src/schema/documentPeerOwners.ts)) keyed by `document_id` and `peer_id` and storing `owner_user_id`, `owner_device_id`, and `owner_key_fingerprint`; `claimDocumentPeers` inserts a claim for each unowned peer carrying a span past its committed frontier |
| `Frontier` | [`readCommittedDocumentPeers`](../../../packages/api/src/documents/documentPeerOwners.ts), which reads each named peer's highest committed span end with its owner row |
| `RefusedPeers` / `refusal` | the 409 `document_sync_peer_owned`, or `document_sync_dependency_uncommitted` when no span is refused, whose `peerFrontiers` name at most [`MAX_DOCUMENT_PEER_FRONTIERS`](../../../packages/validators/src/response/documentSyncError.ts) refused peers with the frontier committed before the request, which rolls back |
| `deps` and an entry's declared set | the `dependencyVersionVector` that [`encrypt_document_loro_update`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_records.rs) reads from the payload with [`get_import_blob_metadata`](../../../packages/core/crates/tearleads-engine/src/crdt/version_vectors.rs) (mirroring [`getImportBlobMetadata`](../../../packages/loro/src/importMetadata.ts)) and signs in [`computeDocumentContentRecordMetadataHash`](../../../packages/crypto/src/keying/core/canonical.ts); the server stores it in `documentUpdates.dependencyVersionVector` and serves it |
| `Rebase` / `ForkPoint` / `Renumber` / `Relay` / `Regressed` / `Lost` | [`plan_peer_refusal_recovery`](../../../packages/core/crates/tearleads-engine/src/sync/documents/peer_rebase.rs) returns [`PeerRefusalRecovery.Rebase`](../../../packages/core/crates/tearleads-engine/src/sync/documents/peer_rebase.rs) cutting each refused peer at min(live, F) when frontiers cover committed history, keeping every other peer whole and writing cut operations' net effect under a fresh peer; when a `document_sync_dependency_uncommitted` refusal names a frontier below committed history, `plan_peer_refusal_recovery` plans [`PeerRefusalRecovery.Relay`](../../../packages/core/crates/tearleads-engine/src/sync/documents/peer_rebase.rs) queuing the missing operations under their own ids without rebasing (and returns [`PeerRefusalRecovery.NothingToCut`](../../../packages/core/crates/tearleads-engine/src/sync/documents/peer_rebase.rs) on a regressed `document_sync_peer_owned` refusal). [`handle_push_refusal_or_retry`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_settle.rs) hands the refusal to [`apply_peer_refusal_recovery`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_pull.rs) and the pass resubmits |
| `known` / `SeenCommitted` | the [`DocumentRecord`](../../../packages/core/crates/tearleads-client/src/repos/documents.rs) committed-version frontier, which [`settle_push_success`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_push.rs) and [`build_updated_document_row`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs) raise with the spans a sync response showed (acknowledged outgoing updates and accepted served updates) and [`commit_peer_recovery_cas`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_pull.rs) raises with what recovery knew; [`compute_known_committed`](../../../packages/core/crates/tearleads-engine/src/sync/documents/peer_rebase.rs) reads it no further than the live document |
| `CurrentPeer` / `Nameable` | [`getRuntimePeerSeed`](../../../packages/client-sdk/src/data/sync/crdtPeerSeed.ts) and [`derive_record_peer_id`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_pull.rs), which derive a record's peer from a device-local secret seed |
| `Recreate` / `OwnerStaleRecreate` / `OwnerRestore` | full-history recreation under another user claims every peer in the republished history so a lagging writer rebases unsent operations onto a fresh secret peer; same-user multi-device billing-purge recovery runs through [`deleteOrganizationRemoteRows`](../../../packages/api/src/workflows/billing/purge/organizationPurgeRows.ts) (which deletes old rows and reserves old ids) and [`clear_remote_sync_state`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset.rs), which derives fresh deterministic replacement ids ([`build_purge_replacement_id_maps`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_plans.rs), [`derive_purge_replacement_id`](../../../packages/core/crates/tearleads-client/src/sync/purge_ids.rs)) and pins checkpoints ([`pin_organization_replacement_checkpoints`](../../../packages/core/crates/tearleads-engine/src/admin/org/org_replacement.rs)) so the owner's fresher devices relay or republish onto the replacement under one user while re-invited non-owner members hydrate as fresh shares on fresh secret peers; a single-document purge ([`runPurgeDocumentWorkflow`](../../../packages/api/src/workflows/documents/mutations/purgeDocument.ts)) keeps its signed purge event so its id cannot be recreated |
| `Reader` / `JudgeFrom` / `Pull` | [`judge_pulled_updates_on_scratch`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs), which voids the later carrier of a reused op id and an update whose dependencies it lacks |
| `Unreadable` | [`judge_decrypted_update_on_scratch`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs), which voids at stage `loro_metadata` ([`DocumentVoidStage.LoroMetadata`](../../../packages/core/crates/tearleads-client/src/repos/verdicts_types.rs)) an update whose decoded dependencies differ from its declared ones |
| `Forge` / `ForgeDependent` | a modified client's request, judged by the same `claimDocumentPeers` |

The server rule is `judge_document_peer_spans` in
[`peer_spans.rs`](../../../packages/core/crates/tearleads-core/src/keying/document/peer_spans.rs),
wrapped by
[`documentPeerSpans.ts`](../../../packages/crypto/src/keying/documentAccess/documentPeerSpans.ts).
[`documentPeerOwners.ts`](../../../packages/api/src/documents/documentPeerOwners.ts)
reads the committed peers for it and writes the claims, called from
[`appendOutgoingUpdates.ts`](../../../packages/api/src/workflows/documents/mutations/appendOutgoingUpdates.ts).
The owner table is
[`documentPeerOwners.ts`](../../../packages/api-shared/src/schema/documentPeerOwners.ts),
and the organization purge in
[`organizationPurgeRows.ts`](../../../packages/api/src/workflows/billing/purge/organizationPurgeRows.ts)
deletes its rows through
[`purgeDocumentRows.ts`](../../../packages/api/src/workflows/documents/mutations/purgeDocumentRows.ts).
The owner's recovery pins replacement checkpoints in
[`org_replacement.rs`](../../../packages/core/crates/tearleads-engine/src/admin/org/org_replacement.rs),
and its remote reset derives fresh replacement ids and queues the republish in
[`remote_reset.rs`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset.rs)
and
[`remote_reset_plans.rs`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_plans.rs).
The single-document purge in
[`purgeDocument.ts`](../../../packages/api/src/workflows/documents/mutations/purgeDocument.ts)
keeps its purge event, which
[`documentRows.ts`](../../../packages/api/src/workflows/documents/mutations/shared/documentRows.ts)
reads to refuse a create of the purged id.
The refusals are declared in
[`documentSyncError.ts`](../../../packages/validators/src/response/documentSyncError.ts),
and the reader's dependency check is in
[`document_pull_judge.rs`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_pull_judge.rs).
The device side is
[`peer_rebase.rs`](../../../packages/core/crates/tearleads-engine/src/sync/documents/peer_rebase.rs),
the pass's handling in
[`step_doc_settle.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_settle.rs),
the install in
[`executor_doc_pull.rs`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_pull.rs),
and the secret peers in
[`crdtPeerSeed.ts`](../../../packages/client-sdk/src/data/sync/crdtPeerSeed.ts).

## Invariants

The checked configuration sets every switch to its safe value and requires
that:

- no reader voids a committed honest update, a device's or the republisher's
  (`HonestUpdatesAccepted`);
- no committed update by another user occupies a device's counters past what
  that device has had committed (`NoPreemption`). A ghost (`ownerEnd`)
  records that end across a recreation, so the republisher's copy of what the
  device committed passes, and the invariant does not depend on the server's
  own owner rows;
- an honest request is refused only for a span past F on a peer another user
  owns, or for a dependency a stale owner recreation omitted: never for a
  re-assertion within F, nor for a committed dependency
  (`ReassertionsNeverRefused`);
- a device is refused only after a recreation and rebases at most once for each
  (`RebaseCannotLoop`);
- no reader, fresh or a device, holds one honest edit under two op ids
  (`NoDuplication`): no honest device writes again, under another peer, an
  operation that was committed;
- after a stale owner recreation, another owner device republishing the full
  pre-purge history is never refused by peer ownership
  (`RestoreNeverRefused`);
- no device accepts a committed update that a fresh reader voids
  (`ReadersAgree`), so nothing a device builds on is void for the other
  readers. A device voiding what a fresh reader accepts is a preemption of its
  unsent operations, which `NoPreemption` excludes.

A refusal here names every refused peer, so `MAX_DOCUMENT_PEER_FRONTIERS`
never binds. A request refused on more peers than the server names keeps the
unnamed ones whole and is refused again for them. Each such refusal costs
another rebase, which the model does not exercise.

## Liveness and Fairness

`HonestWorkEventuallyCommitted` requires unconditionally that every queued
honest edit's content is eventually committed and accepted by readers,
possibly under a rebased peer.

Only a device's own steps are fair: `Submit`, `Rebase`, `Relay`, and `Pull`.
Edits are not, and the property speaks only of edits queued. The dishonest
member, recreations, and `OwnerRestore` have no fairness. Every honest device
recovers with its own steps alone without waiting on another user or device.

## Negative Controls

Each control flips one switch and the negative-control check asserts the
named violation on every run:

| Switch | Expected violation |
| --- | --- |
| `NoOwnership = TRUE` | `NoPreemption`: after a device's first commit, an attacker commits its next counter and the server stores it |
| `UserScopedOwnership = TRUE` | `NoPreemption`: after Device 1's first commit, a same-user sibling device (`SiblingDishonest = << "u1", "d_evil" >>`) commits Device 1's next counter and the server stores it because ownership checked only `user_id` |
| `NoRecoverySharing = TRUE` | `RestoreNeverRefused`: `OwnerStaleSibling` claims pre-purge peers device-exclusively during billing-purge recovery, so `OwnerFreshSibling` is refused when republishing the full pre-purge history |
| `RefuseForeignSpans = TRUE` | `ReassertionsNeverRefused`: a device that pulled another device's operation is refused for re-asserting it within F alongside its own first edit |
| `NoRebase = TRUE` | `HonestWorkEventuallyCommitted`: a recreation claims a device's peer, and the device's unsent edit is refused on every retry |
| `PublicPeers = TRUE` | `HonestUpdatesAccepted`: the dishonest member claims a device's peer at counter 0 before its first commit, so the device's update is a re-assertion within F that every reader voids |
| `NoDependencyCheck = TRUE` | `ReadersAgree`: after a device's first commit, while it holds its next counter unsent, the dishonest member commits an op depending on that counter; the device accepts it and a fresh reader voids it |
| `NoDeclaredJudge = TRUE` | `ReadersAgree`: the same forged op declares no dependency, so the server's dependency rule passes it, and only the device accepts it |
| `NoRelay = TRUE` | `NoDuplication`: after `OwnerStaleRecreate` omits a committed op, the owner's fresher device forks at the regressed frontier and rewrites the committed op onto a fresh peer, so `Reader` holds both copies once `OwnerRestore` republishes the original |

## Outside the Model

- The causal closure `plan_peer_refusal_recovery` takes before it cuts: an
  operation on an unnamed peer that depends on a cut one is cut too. `Rebase`
  here keeps every unnamed peer whole.
- A remote reset's `known` clearance and re-queued full history:
  `clear_remote_sync_state` clears `committed_version` on the recovering owner
  device and queues its whole history from counter zero; the model keeps
  `known` on owner device 1 across `OwnerStaleRecreate` so `Relay` and
  `NoDuplication` are exercised directly on dependency refusals against a stale
  sibling's seed.
- Dependencies as Loro records them: the frontier of the ops a change was made
  on. An honest update here depends on everything the device holds that it
  does not carry, which is that frontier's closure.
- Overclaims on one's own peer, which
  [VoidUpdateProgress](./VoidUpdateProgress.md) covers.
- Pre-purge recovery peer sharing: pre-purge peers seeded with
  `recoveryRepublish: true` carry `owner_device_id = "user-recovery"` so all
  devices of the personal owner can converge partially seen pre-purge history
  without duplicating ops. `SiblingDishonest` is therefore restricted in
  `Forge` to non-`purged` (live pre-purge and rotated post-purge) peers; another
  user (`Dishonest`) is still checked against all peers including `purged`.
  In production, `clear_remote_sync_state` also rotates `documents.peer_salt`
  (so post-purge live edits use fresh strictly device-owned peers) and clears
  `committed_version` on recovering owner devices; the model keeps `gen[1]`
  and `known[1]` across `OwnerStaleRecreate` so `Rebase` (under `NoRelay`) and
  `Relay`/`NoDuplication` are checked directly within `MaxRecreations = 1`.
- The in-order walk across several updates of one request, in which an
  update may depend on an earlier one, which the collapse into one update
  leaves out.
- A remote reset and a discard, which clear what a device saw committed. A
  device here keeps `known` for good.
- Lost acknowledgements. In production, pull settlement closes
  `committed_version` over the causal dependencies of accepted pulled updates
  (`build_updated_document_row`), so pulling any dependent operation proves
  the unacknowledged operation was committed.

## Bounds

The configuration bounds two edits per device, one recreation (either a
full-history `Recreate` or a same-user stale `OwnerStaleRecreate`), and one
forgery by either another user (`Dishonest`) or a compromised same-user sibling
device (`SiblingDishonest`) (1,157,822 generated and 299,882 distinct states at
depth 19). Within these bounds, per-device peer ownership prevents preemption by
both other users and sibling devices, secret peers prevent pre-commit squatting,
signed dependency declarations keep all readers aligned, a full-history
recreation followed by `Rebase` and a stale owner billing-purge recreation
followed by `Relay` both land every queued edit without duplicating committed
operations, `OwnerRestore` is never refused, and write liveness holds
unconditionally. This is exhaustive bounded model checking, not an unbounded
proof.
