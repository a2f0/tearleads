# Billing-Purge Recovery

A [billing lapse](./billing-lapse-recovery.md) disables remote sync for the
affected [organization](../../glossary/principals.md#organization). Once its
retention window expires, the server moves billing to `deleting`, rejects sync,
and purges organization-owned remote data. Sync remains blocked after the state
reaches `purged`; a replacement organization is required before it can resume.

[`clearRemoteSyncState(execSql, { organizationId })`](../../../packages/client-sdk/src/workflows/sync/remoteReset.ts)
works while sync is blocked. It clears only that organization's server-derived
rows, cursors, remote identifiers, and queued remote work; durable local Loro
history and attachment sources stay available for republishing. A replacement
reset also accepts a fresh organization id and [root
container](../../glossary/access.md#root-container) id and rebinds the retained
local records to them.

Reset scope comes from local [container](../../glossary/access.md#container)
ownership and [document](../../glossary/content.md#document) projections, including
document-to-container links. Organization and roster profile pointers in the
server read model cannot add documents to that scope. A profile document with a
local projection for the affected organization still resets even when it has no
current container projection.

Reset preserves [principal-policy](../../glossary/principals.md#principal-policy-state)
[checkpoints](../../glossary/sync.md#checkpoint) and their organization ownership,
and [access-manifest](../../glossary/access.md#access-manifest) checkpoints for
containers and documents. Cached policy bundles may be cleared, but later
verification still rejects rollback and forks against those durable
observations. Repeated resets preserve the same anchors. Access checkpoints
include the organization id in their identity, so a fresh replacement
organization can reuse local container ids without erasing the old
organization's trust history. Reset within the same organization cannot make a
conflicting genesis acceptable. These anchors remain until the local database is
fully reset; purged-organization cleanup must not remove them. The discovery
cache compares each signed [head](../../glossary/sync.md#head) against its own
organization's checkpoint, so retaining an old organization's pin does not
disable caching after recovery. The cache is keyed by document and organization,
so their [epoch](../../glossary/keys.md#epoch) counters remain independent; the
schema guard rejects a cache without its organization column with the local-database-reset
error.

Replacement provisioning carries an explicit identity signature under the
`tearleads.organization-replacement.v1` domain. It binds the old organization,
new organization, user, root container, root metadata document, organization
policy genesis hash,
[Admins](../../glossary/principals.md#organization-admins-group) and
[Members](../../glossary/principals.md#organization-members-group) group IDs and
genesis hashes, and root manifest genesis hash. The SDK signs this intent only
for a fresh personal organization whose sole founding authority is the current
user and whose root is private, parentless, and not a system container. An
ordinary signed root is insufficient authority to re-home the corpus.

The API requires `replacementAuthorization` for every replacement request and
checks it against the submitted signed provisioning artifacts before creation,
stored-winner replay, and finalization. Ordinary organization requests omit it;
the response always includes the field, with `null` for ordinary creation. The
SDK verifies a replacement response with its locally held signing public key,
checks every returned destination field, and atomically pins the winning root
and all three principal genesis hashes before adopting IDs or resetting data.
Conflicting genesis or organization ownership aborts the pin transaction; later
observed checkpoints are retained. A losing device trusts the winner's explicit
signature from the same identity, without persisting its own unrelated
bootstrap.

Missing, malformed, foreign-signed, or mismatched proofs stop recovery and leave
the old corpus and checkpoints intact. The durable attempt keeps the exact
original signature and artifacts for retry. Finalization responses are verified
again before clearing that attempt or switching the session. Stored server
replacement and native-restore provisioning responses also carry the field.
Discovery and listing-tombstone verification check each live signed or cached
head against the listed container's current organization, so an old
organization's proof cannot populate reused local IDs after recovery. Missing
organization scope leaves discovery pending.
See [the bounded recovery model](../../../formal/local-trust/PurgeRecovery.md).

Re-shared folders also recover on other members' devices. The client pins
the organization's verified genesis signer and key fingerprint only after
matching them to the verified personal root's creation signer. A separately
signed directory citing genuine group policies cannot nominate a different
founder. The pin survives cache eviction, logout, and backup restore. A
replacement chain must be signed by that original founder, and the destination
folder must be created by the same user. The verified destination's
organization genesis and root genesis must match the proof; its root and
reserved group genesis checkpoints are pinned before adoption. The held-folder
rebind keeps queued edits and resets the remote metadata stream.

`GET /containers/:id/replacement-authorizations/:replacesOrganizationId` serves
the chain only to a current reader of the destination container, so former
members cannot discover replacement IDs merely through the old
[roster](../../glossary/principals.md#organization-roster-entry). A disabled member
can follow when deliberately invited and granted access in the new organization;
no old [grant](../../glossary/access.md#grant) or roster status automatically
grants new access. Missing authority or proof leaves the old binding and queued
edits untouched. Multiple replacements use a continuous signed chain, without a
lifetime cap.

Normal clients should call `session.recoverPurgedOrganization(...)` only after
the server reports `purged`. The session provisions a replacement personal
organization in local-only billing state. Until that replacement has active
billing and the current user has a sync seat, recovery throws
[`PurgedOrganizationRecoveryBillingRequiredError`](../../../packages/client-sdk/src/client/session/sessionRecoveryErrors.ts)
with the stable replacement organization and root-container ids; callers use the
organization id for trial or checkout and retry recovery. The app's Organization
Billing panel performs this handoff automatically. It keeps the purged
organization active locally, targets every replacement billing read and purchase
explicitly, and retries the same durable recovery after billing becomes
sync-eligible. The old organization's local data and the server
default-organization pointer remain bound to the old id during this billing
wait, so re-authentication still opens the retained organization. Once the
replacement is sync-eligible, the session clears the purged organization's
remote state transactionally, then replays the durable provisioning request with
replacement finalization. The server rechecks billing and the current user's
sync seat before moving the default pointer. Only then does the session remove
its durable attempt and resume under the new id. Lost responses and interrupted
resets remain idempotent.

SDK organization billing methods that can initiate a replacement purchase
accept an explicit organization id. While recovery waits, hosts must use
that target rather than temporarily switching the session, which would make a
restart lose the purged source id before local rebind and server finalization.

Only one replacement can win. When two devices race with different candidate
organization ids, the server stores the first complete provisioning response
and returns it to later devices. Losing devices adopt that response and do not
persist their unrelated candidate bootstrap. Their retained local histories
then sync into the same replacement organization, where ordinary Loro frontier
convergence applies; divergent operations that reuse the same peer/counter are
quarantined before live import.

The root package exports
[`RemoteResetInput`](../../../packages/client-sdk/src/workflows/sync/remoteResetScope.ts),
[`RemoteResetReplacement`](../../../packages/client-sdk/src/workflows/sync/remoteResetScope.ts),
[`ClearRemoteSyncStateResult`](../../../packages/client-sdk/src/workflows/sync/remoteReset.ts),
and `PurgedOrganizationRecoveryBillingRequiredError` for hosts that own session
or billing orchestration. Most applications should use the session recovery
method instead of calling the low-level reset directly.

## Stale copies

Each recreated document's seed is the durable history of the device that runs
the recovery. If that device had not pulled everything the server committed,
the recreated document lacks those operations, so its committed frontier starts
lower than before the purge. Before deleting document rows, the purge snapshots
every document's `document_peer_owners` rows and highest committed counters into
`purged_document_peer_owners` (taking `GREATEST` across repeated purges). When
the owner recreates a reserved document id, the server atomically restores each
pre-purge peer's original `owner_user_id` and `restorable_end_counter` (with
`allow_member_restore = false`), so a stale recreation never leaves a pre-purge
peer unowned or hijacks another member's peer. Other devices still hold the lost
operations. The purge deletes container tombstones instead of sending them, so a
member's device keeps its local copy, and a re-shared folder rebinds with its
history and queue.

- Another device of the owner that adopts the replacement queues its whole
  history from counter zero, restoring pre-purge spans up to
  `restorable_end_counter` under their original ids without transferring peer
  ownership.
- A device whose record was not reset, such as a member's, learns of the loss
  only when an edit of its own depends on a lost operation and the server
  refuses it. Because each peer keeps its rightful `owner_user_id`, the member's
  own devices can restore their own lost operations and continue extending their
  peer without rebasing, while other members cannot claim or extend someone
  else's peer ([peer ownership](../../sync/peer-ownership.md#after-a-stale-recreation)).
  No device ever writes a committed operation again under a fresh peer.
- A device with nothing queued sends nothing, so an operation only it holds
  stays off the server until it next edits the document.

Recovering from the owner's most recently synced device keeps this rare. What
remains open is listed with the
[residuals](../../sync/peer-ownership.md#residuals).

## Reserved ids

Recovery recreates the purged organization's folders and documents under their
old ids, including the old root and system folders, which it rebinds beneath
the fresh root. Those ids appear in signed history that members and anyone the
owner shared with hold. So in the same transaction that deletes an
organization's rows, the purge
([`deleteOrganizationRemoteRows`](../../../packages/api/src/workflows/billing/organizationPurgeRows.ts))
records every container id and every document id the organization's rows named
in `purged_object_reservations`. Each row names the user whose default
(personal) organization was purged: the only user
[`assertReplacementReady`](../../../packages/api/src/workflows/organizations/createOrganization.ts)
lets replace it. A shared organization has no such user and cannot be recovered,
so its purge reserves nothing.

Every create path refuses a reserved id to any other user with a plain 409 and
no error code:

| Create | Refusal |
| --- | --- |
| `POST /documents`, including a folder's metadata document | `Document ID is reserved for its purged organization's recovery` |
| `POST /containers/with-metadata-document` | `Container ID is reserved for its purged organization's recovery`, or the document message for its metadata id |
| `POST /organizations` with a reserved root container id | `Root container ID is unavailable` |

The refusal carries neither `document_manifest_already_exists` nor
`container_manifest_already_exists`, so a client never reads it as a lost
response and never tries to adopt it.

Each create reads the reservation in a statement that sees any purge of the id
that committed before it, so no create slips between the purge's delete and
its reservation. The document guard reads the reservation in the same
statement as the id's head, after the document lifecycle lock. A folder create
reads it with its metadata id's evidence, after the statement that found no
head for the folder; a purge still in flight leaves that head visible, and the
create is refused as already existing. Provisioning reads no head for its new
root, so it reads the reservation after inserting the root row: that insert
waits out a purge deleting the same row, and a read before it would see the
pre-purge snapshot and miss the reservation.

The owner's create consumes the reservation in its own transaction: a document
create, a folder create, and binding a folder's metadata id each delete their
row, and the id's new head or binding guards it from then on. Another device of
the owner then gets the ordinary already-exists conflict and adopts that copy.
A purge of the replacement reserves the recreated ids again; an id not yet
recovered keeps its first reservation.

Reservations never expire. An owner device that comes back late must still be
able to recreate what it holds, and an expiry would reopen the race the
reservation closes, leaving that device stuck behind another user's copy.
Retained `document.purge` events already hold a purged document's id forever,
and the purge's own group tombstones likewise outlive their groups. The rows
are bounded by the owner's own unrecovered folders and documents, hold
only opaque ids, and are deleted with the owner's user row.

Because no other user can create a freed id, a foreign copy under one of the
owner's recovery ids can now come only from a dishonest server. The client's
adoption checks
([`assertExpectedAdoptionScope`](../../../packages/client-sdk/src/workflows/documents/create/createAdoption.ts),
[`assertContainerCreateAdoptable`](../../../packages/client-sdk/src/workflows/container-contents/container-state/create/createAdoption.ts))
still refuse such a copy, and the folder lane parks it ([container create
adoption](../../../formal/local-trust/ContainerCreateAdoption.md)).
[`PurgeRecovery`](../../../formal/local-trust/PurgeRecovery.md) checks that no
other user's create can stop the owner's recreation.
