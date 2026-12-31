# Billing-Purge Recovery

A [billing lapse](./billing-lapse-recovery.md) disables remote sync for the
affected [organization](../../glossary/principals.md#organization). Once its
retention window expires, the server moves billing to `deleting`, rejects sync,
and purges organization-owned remote data. Sync remains blocked after the state
reaches `purged`; a replacement organization is required before it can resume.

[`clear_remote_sync_state`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset.rs)
works while sync is blocked. It clears only that organization's server-derived
rows, cursors, remote identifiers, and queued remote work; durable local Loro
history and attachment sources stay available for republishing. A replacement
reset also requires a fresh organization id, [root
container](../../glossary/access.md#root-container) id, and non-empty owner
derivation secret (`idDerivationSecret`, populated from the owner's enrolled
epoch-1 user key by `session.recoverPurgedOrganization`, failing closed when
no enrolled key is available). It deterministically derives fresh replacement
container and document ids per replacement organization using HKDF-SHA256
([`derive_purge_replacement_id`](../../../packages/core/crates/tearleads-client/src/sync/purge_ids.rs))
and rebinds the retained local records to them.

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
organization never erases the old organization's trust history. Reset within
the same organization cannot make a conflicting genesis acceptable. These
anchors remain until the local database is fully reset; purged-organization
cleanup must not remove them. The discovery cache compares each signed
[head](../../glossary/sync.md#head) against its own organization's checkpoint,
so retaining an old organization's pin does not disable caching after recovery.
The cache is keyed by document and organization, so their
[epoch](../../glossary/keys.md#epoch) counters remain independent; the schema
guard rejects a cache without its organization column with the
local-database-reset error.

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
organization's proof cannot populate replacement rows after recovery. Missing
organization scope leaves discovery pending.
See [the bounded recovery model](../../../formal/tla/local-trust/PurgeRecovery.md).

## Re-invited members receive fresh shares

Non-owner members do not rebind pre-purge local copies across a personal
organization's billing purge. Because the owner's replacement recovery derives
fresh container and document ids for the replacement organization (using the
owner's shared epoch-1 user-key secret and the replacement organization id),
when the owner re-invites a member and shares a recreated folder:

- The member's device keeps its archived pre-purge local rows under their old
  ids and old organization untouched, with no SQLite primary-key or unique-index
  collisions and no cross-organization container rebind. Any unsynced pre-purge
  local edits the member had queued remain in that archived copy and are never
  merged or relayed into the replacement share.
- The re-shared folder and its documents hydrate as fresh shares under the new
  ids, with fresh per-record Loro writer peers. The member's edits land
  immediately without replaying pre-purge CRDT streams or colliding on
  pre-purge peer ownership.
- No old [grant](../../glossary/access.md#grant) or
  [roster](../../glossary/principals.md#organization-roster-entry) status
  automatically grants access in the replacement organization; a former member
  only sees recreated folders after being invited and explicitly granted access.
- Switching recovery from same-id rebind to HKDF-derived replacement ids and
  removing cross-purge member rebind is a flag-day contract change (part of
  [#3588](https://github.com/a2f0/tearleads/issues/3588)): owners and members
  must run the updated SDK and API together rather than mixing old same-id
  recreation with clients that refuse foreign cross-organization rebinds.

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

`tearleads-engine` defines
[`RemoteResetInput`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_scope.rs),
[`RemoteResetReplacement`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_scope.rs),
and
[`ClearRemoteSyncStateResult`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_scope.rs),
while `@tearleads/client-sdk` exports
`PurgedOrganizationRecoveryBillingRequiredError` and orchestrates session
recovery through
[`enginePurgedOrgRecovery.ts`](../../../packages/client-sdk/src/engine-workflows/org/enginePurgedOrgRecovery.ts).
Most applications should use the session recovery method instead of calling the
low-level reset directly.

## Owner multi-device convergence and stale copies

Each recreated document's initial seed is the durable history of the first
owner device that recovers. Because every enrolled device of the personal
organization's owner holds the same epoch-1 user-key secret and learns the same
winning replacement organization id, every owner device derives the exact same
replacement container and document ids:

- When a stale owner device recovers first and republishes only the history it
  held, `clear_remote_sync_state` rotates `documents.peer_salt` (so every
  post-purge live edit uses a fresh device-owned peer) and tags the queued
  pre-purge republish outbox row so the sync / initial-seed request sends
  `recoveryRepublish: true`. The server verifies that the caller is the
  personal owner of that purged organization's replacement and records newly
  claimed unowned pre-purge peers with `owner_device_id = "user-recovery"`
  (never overriding existing live device-owned peers).
- Fresher owner devices adopting the same replacement organization derive the
  same replacement ids, adopt the recreated containers and documents (folding
  into already-hydrated replacement rows if they synced the replacement before
  running local recovery), rotate their own `peer_salt`, and queue their whole
  pre-purge history with `recoveryRepublish: true`. Because pre-purge peers are
  claimed as `user-recovery` for that owner user, three or more owner devices
  converge partially seen pre-purge peers (including pre-purge member edits)
  under their original op ids with zero `document_sync_peer_owned` conflicts,
  zero rebases, and zero duplication, while all post-purge live edits keep
  strict per-device peer ownership.
- Re-invited non-owner members receive the recreated folder as a fresh share
  under its new ids and never park behind operations missing from a stale owner
  copy ([peer ownership](../../sync/peer-ownership.md#billing-purge-recovery)).

Recovering from the owner's most recently synced device ensures the recreated
stream immediately contains the latest pre-purge history.

## Reserved ids

In the same transaction that deletes a purged personal organization's rows, the
purge
([`deleteOrganizationRemoteRows`](../../../packages/api/src/workflows/billing/purge/organizationPurgeRows.ts))
records every container id and every document id the organization's rows named
in `purged_object_reservations`. Each row names the user whose default
(personal) organization was purged: the only user
[`assertReplacementReady`](../../../packages/api/src/workflows/organizations/provision/createOrganization.ts)
lets replace it. A shared organization has no such user and cannot be recovered,
so its purge reserves nothing. While replacement recovery now derives fresh
replacement ids per replacement organization, keeping
`purged_object_reservations` provides defense-in-depth so no other user who
learned an old id from signed history can recreate or squat a purged id in
another organization.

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

If the owner later creates an object under one of their own reserved ids (for
example, their canonical personal "Me" contact in the replacement
organization's fresh `Contacts` folder, while the archived pre-purge copy moves
off `self_contact_v1_*` onto its derived replacement id), that create consumes
the reservation in its own transaction and the new head or binding guards it
from then on. Ordinary folders and documents instead derive fresh HKDF-SHA256
replacement ids per replacement organization (protected by secrecy of the
owner's enrolled epoch-1 key rather than by server-side reservation rows).

Reservations never expire. Because ordinary recovery derives fresh replacement
ids, most `purged_object_reservations` rows are not consumed and accumulate per
purged personal organization as anti-squatting defense-in-depth on the old ids,
holding only opaque ids until the owner's user row is deleted. Retained
`document.purge` events already hold a purged document's id forever, and the
purge's own group tombstones likewise outlive their groups.

Because no other user can create a freed id, and outsiders cannot predict the
owner's HKDF-derived replacement ids, a foreign copy under either an old
reserved id or a derived replacement id can come only from a dishonest server.
The client's adoption checks
([`adopt_conflicted_document_manifest`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs),
[`replay_container_create_intent`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption.rs))
still refuse such a copy, and the folder lane parks it ([container create
adoption](../../../formal/tla/local-trust/ContainerCreateAdoption.md)).
[`PurgeRecovery`](../../../formal/tla/local-trust/PurgeRecovery.md) checks that
no other user's create can stop the owner's recreation of a reserved id.
