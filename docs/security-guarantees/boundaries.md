# Security Guarantees: Boundaries

Part of the [security guarantees](../security-guarantees.md).

## Boundaries

### No Universal Compromised-Server Detection

The server can withhold data, omit newer state, replay valid history, show split
views, return projections inconsistent with signed manifests, or substitute
identity keys on first contact. Validation makes many of these fail closed, but
is not global transparency unless clients pin or witness tree heads.

### Rollback And Split-View

Principal state hash chains detect inconsistent chains but do not, by
themselves, prove that the returned head is the latest.

A server that has older valid signed states can replay an older valid chain
unless the client has an independent monotonic checkpoint, highest-seen
version/hash pin, or transparency log. Production clients persist
[checkpoints](../keying-design/verification.md#transparency-and-checkpointing)
and reject rollbacks or same-version hash conflicts for principal policy and
access manifest heads. Deleted containers retain their metadata-document
reservation, and organization purge is terminal (the organization's mutations
stay refused and a replacement receives a fresh organization id), so a
checkpointed `(kind, organization, id)` is never recreated from version 1.
User identity trust uses an exact durable full-bundle pin: any later change to
either public key, fingerprint, suite, or format is rejected. Logout
and session recreation retain these pins. An intentional fresh-data environment
reset must explicitly recreate the local trust store too; an authentication
response cannot authorize clearing it.

The organization policy also commits an exact sorted directory of current group
heads. Group mutations issued by supported clients advance the group and this
directory atomically. Group share and rotation-staleness workflows verify the
organization policy and require an exact directory match, so replaying only an
old group head is detected even before that group has a local checkpoint.
Policy warming and API-supplied bundle caching also require signed directory
evidence for the requested organization, even for a self-administered group.
The directory must authenticate the full bundle head before it is pinned. A
historical manifest reference may point below that head on the verified group
chain; it need not equal the newest group state. If the cached group trails the
directory, warming fetches its newer chain. Missing or concurrently changing
scope evidence remains a cache miss. Shared create and move verification also
requires every parent-path manifest to belong to the event's organization.
Group directory ordering uses code units, independent of runtime locale.
A server that replays a self-consistent older organization policy, reserved
Admins policy, and group policy to a device with no organization checkpoint is
still exercising the cold-start rollback limit above.

### First-Contact Identity-Key Substitution

Access-event and document-writer signer lookups, and members of verified
policies, pin on first sight (`observed`), which cannot authenticate a
stranger's keys. Policy signers are resolved before signatures are checked, so
a refused policy pins none of them.

An independently exchanged [identity
link](../developer/client-sdk/trusted-user-identity.md#identity-links) binds the
service, user ID, algorithms, and both keys. Adding a contact, enrolling a new
or disabled Members user, and creating a roster profile still require a direct
`self`/`link` pin. Existing Members can also receive group membership or read,
write, and admin shares through [roster
vouching](../developer/client-sdk/trusted-user-identity.md#roster-vouching).

Every group and organization member projection commits the complete bundle in
`identityBundleFingerprint`, covered by the signed `projectionRoot`; the
ID-set `membershipRoot` is unchanged. A continuing member's identity cannot
change, even with role changes or principal-key rotation. The SDK authenticates
roster recipients through strictly earlier Members admissions ending at a
`self`/`link` anchor. Historical signers may have departed. A chain of observed
identities cannot anchor itself, and pin mismatches remain hard failures.

This explicitly trusts every vouching administrator: a careless or malicious
authenticated admin can introduce a false binding that later admissions trust.
Chain admission neither upgrades pin provenance nor enables `resolveVerified`
or `createLinkFor`. It adds no anchor-exchange protocol, cold-start rollback
protection, or fork consistency. Deliver links through an authenticated channel;
neither mechanism proves revocation, freshness, or global consistency. An
unencrypted backup can seed `link` provenance, so restoring one trusts its origin.

### Projection Rows Are Not A Security Boundary

Group and organization policy state is signed. Access grants are represented by
signed access events and derived access manifests in the verifier. Projection
rows such as manifest heads, principal-head projections, document-link
projections, and target caches remain indexing aids only.

If the API process is compromised, it may still return a self-consistent
projection view. Honest clients must derive encryption targets from verified
manifests and verified principal policies, not from projection rows. A client
that accepts projection rows as authority can still be tricked into encrypting
to the wrong recipient set.

### Principal Changes And Their Containers Commit Atomically

Removing a member does not erase learned keys. Group membership shrink rotates
the principal and granted containers, leaving old keys no forward bridge. The
client authors the artifacts; the API atomically rejects incomplete batches. A
client derives the required container set from the verified current and next
signed grant projections, never from the [organization
read-model](../sync/organization-read-model-sync.md) grant lane. The API
independently compares that signed union with current verified container
manifests and requires exactly one matching mutation for every added, changed,
removed, or stale grant. A server omitting one container can therefore cause
only a failed transaction, not a falsely successful rotation. A cold client
needs only current policy and container state. Group grant revoke rotates the
group and its remaining grants; standalone group revokes are rejected, while
grant-level `read`/`write`/`admin` remains unchanged. The API also refuses every
container mutation (including revoke, move, and recite, which carry referenced
group heads forward verbatim) unless those heads equal the group's current
state. That rule is safe only because of the atomicity above: a group change
that would leave a grant stale is refused, so an honest client never holds a
container whose heads it cannot carry forward. A same-id group restarting at
version 1 is refused as a rollback; this is benign because tombstoned groups
cannot be re-granted. Organizations cannot receive container grants. Reserved
groups provide broad access; all grants stay in-organization.

### Transparency Requires A Pinned View Or Witnessing

The shared verifier has signed tree-head, inclusion-proof, and consistency
proof primitives for identity state heads, principal policy heads, and access
manifest heads. These prove that a returned leaf is in a signed log view and
that a newer log view extends a previous pinned tree head.

They do not, by themselves, prevent withholding or first-contact split views. A
client with no prior tree head, witness, gossip peer, or external checkpoint
can still be shown a self-consistent signed log view that differs from another
client's view.

### Availability Is Out Of Scope

The server can always deny service by withholding data, policy bundles,
key-target envelopes, or key lookup responses. The protocol fails closed when
required cryptographic policy material is unavailable.

A document's [processed cursor](../sync/advisory-op-spans.md#the-processed-cursor)
makes one such omission durable. An update the server leaves out of a pull that
completes is not served to that device again while its cursor stands, where a
pull by version alone would serve it on the next pass.

A document writer can also cost other devices availability. The server
refuses a write that extends a peer another user owns
([peer owner](../glossary/sync.md#peer-owner)), so once a device's peer has
committed, another user can preempt its later operations only by recreating
the document from history; the refused device then moves them to a fresh peer
([peer ownership](../sync/peer-ownership.md)). A billing purge of a whole
organization removes its remote rows and reserves each purged container and
document id for the owner
([reserved ids](../developer/billing/billing-purge-recovery.md#reserved-ids)), so
nobody who learned an id from history can squat on it. Owner recovery
(`recoverPurgedOrganization`) derives fresh deterministic replacement container
and document ids per replacement organization using HKDF-SHA256 keyed by the
owner's enrolled epoch-1 user key so the owner's own devices converge under one
user while re-invited non-owner members receive recreated folders as fresh
shares instead of rebinding pre-purge CRDT copies onto the owner's recreated
streams. (Residual: a removed device of the owner retains the epoch-1 secret
from before removal, though its device session is revoked so it cannot read
replacement organization ids or write to the replacement organization.) A purge
of one document is permanent: a create of its id is refused with 409 "Document
was permanently purged". The server also refuses an update that depends on an
operation nobody committed, and readers void one whose payload depends on other
operations than it declares, so another user cannot make a device alone accept
an update by depending on that device's unsent operations
([dependencies](../sync/peer-ownership.md#dependencies)). Where the owner's own
devices recover from copies at different depths and one sees a committed
frontier below what it previously saw committed on a dependency, it relays the
missing operations under their own ids without writing them again under a fresh
peer ([billing purge recovery](../sync/peer-ownership.md#billing-purge-recovery)).
An update whose payload fails the Loro runtime, or ends the reader's process
while the app is visible, holds a reader's sync of that document for up to
three process lifetimes before it is void
([runtime failures](../sync/advisory-op-spans.md#loro-runtime-failures)). In a
browser, tabs can share one process, so a killer one tab reads can also end
another tab's read of an honest update read alone, and spend that update's
attempts on the device until it too is void there. A founding view—and any
rotation page reading updates the device has not yet accepted—opens a `read`
window whose deaths can count toward voiding an update. A rotation page whose
updates the live document already covers opens a `rotation` window instead: its
deaths count toward
[`MAX_ROTATION_DEATHS`](../../packages/client-sdk/src/data/documents/shared/sync/rotationAvailabilityMachine.ts)
on that device's rotation of the document, never toward voiding an update. After
three deaths under one judge it either leaves the crashing update out (up to
`MAX_ROTATION_LEFT_OUT`) or marks that device's rotation of the document
unavailable so unlinks and moves are left to other members while the device
still edits and syncs it ([rotation deaths](../sync/rotation-deaths.md)). A
device that rotates with an older decoder leaves an update a newer decoder reads
out of the baseline, and so out of what new readers start from ([rotations and
unlinks](../sync/advisory-op-spans.md#rotations-and-unlinks)); greenfield
clients are expected to run the current Loro. A writer whose updates are all
void no longer blocks the unlink of its document: the baseline is one empty
segment signing the reader's processed cursor. A rotation judges raw history
with no rebuild budget, so a writer who commits many voids behind a large update
makes each rotation, and so each unlink, of that document rebuild once per void.

The API cannot read a document content-key wrap, predecessor bridge, or sealed
DEK keyring. Every document content-key epoch is signed by the opening device
(`SignedDocumentContentKeyBundle`), preventing a dishonest server from planting
a server-chosen DEK with a matching commitment and attributing each epoch's
commitment, bridge hash, and keyring hash to its signer. A compromised
authorized writer that opens an epoch or carries its key to a new target can
still wrap a non-matching key to some target or sign an undecryptable
bridge/keyring: a reader checks every unwrapped DEK and keyring entry against
the epoch's [content-key commitment](../glossary/keys.md#content-key-commitment),
records no void verdict on mismatch, falls back to retained wraps and
`GET /documents/{documentId}/dek-log` (`WrapBackstop`), and repairs a poisoned
keyring on the next honest rotation. If no retained member can recover an epoch
below a poisoned bridge, those historical epochs remain unavailable to fresh
readers until an authorized holder rotates again.

## Information-Disclosure Scenarios

### Forged Group Or Organization Membership

If the signer identity key is authentic and the client receives the referenced
policy bundle, the server should not be able to add a user to a group or
organization merely by editing database rows. The forged projection would not
match the signed `projectionRoot`, the signed state hash, the chain, or the
admin-signer rule.

Result: detected and fail closed.

### Forged Organization Roster Membership

Org-manager directory lifecycle is stored in `organization_roster_entries`.
Active roster state is synchronized from users reachable through the reserved
`Members` group, and disabled rows may remain visible after access removal.
Group creation and policy writes require every named user to have an active
[roster entry](../glossary/principals.md#organization-roster-entry) in the same
organization, including ordinary groups and `Admins`. A `Members` removal
rechecks all live groups in the same transaction; signed removals from other
groups and direct container grants must precede disabling. Group membership
implies [organization membership](../principals/organization-memberships.md) and
a billed seat. Historical projections remain available for verification after
removal.

If roster or projection rows are edited directly, server-side directory and
listing surfaces can be distorted, but those rows are still not cryptographic
authority. Verified policy consumers must reject forged access unless the
signed `Members` policy state, chain, projection root, and admin-signer rule
also verify.

Result: fail closed for verified policy consumers; mutable directory or
projection rows alone are not authority.

### Tampered Principal Payload

If the encrypted principal payload is changed, the ciphertext hash no longer
matches the signed `payloadCiphertextHash`.

Result: detected and fail closed.

### Tampered Principal Key

If the principal encapsulation public key is changed, the key fingerprint no
longer matches the signed state, or the state signature no longer verifies.

Result: detected and fail closed.

### Replayed Older Principal State

If the replayed state is internally valid, signatures and hash-chain checks can
still pass.

Result: not reliably detected unless the client has remembered a newer
version/hash or checks an external transparency source.

### Forged Object Grant View

If the server changes projection rows and recomputes projection hashes, an
honest client should reject the view unless the signed access manifest, event,
referenced principal policies, predecessor checkpoint, and derived target hash
all verify.

Result: detected and fail closed for clients that require the verifier outputs
before encrypting. Clients that trust projection rows directly remain outside
this guarantee.

### Substituted First-Contact Signer Key

If the client has never pinned or independently verified a user's signing key,
a compromised server can return a fake signing key and a fake policy chain that
is internally consistent with that fake key.

Result: not reliably detected without prior trust in the identity key binding.

### Co-Linked Container Public Manifests

For a document linked into multiple containers across access boundaries, an
authorized writer (`write` or `admin` on at least one linked container) receives
current root-to-leaf signed public access manifests
(`linkedContainerPublicPaths`) together with their signed predecessor history,
cited ancestor heads (in `documentContainerManifestHistory`), and public
principal-policy evidence for co-linked containers outside its own access
paths. Read-only readers do not receive `linkedContainerPublicPaths`, though
`documentContainerManifestHistory` still supplies signed structural container
manifests cited by historical `signedBundle`s so readers can verify
writer-signed content-key bundles (public structural metadata only, never keys
or ciphertext).

This is an intentional structural-metadata trade-off to eliminate cross-boundary
write deadlocks (`#3588` Option 2B): those signed manifests and their
predecessor chains expose both current and historical structural fields
(`containerId`, `parentContainerId`, `parentManifestHash`,
`containerKeyEpochId`, `containerKeyPublicKey`, `metadataDocumentId`,
`directGrants` including past grant/revocation transitions,
`referencedPrincipalHeads`, `referencedUserDeviceHeads`) so the writer can
cryptographically verify signatures, chain lineage from genesis, checkpoints,
lineage floors, and whole-path KEK currency before wrapping content keys under
ML-KEM-1024. No folder cleartext names or content, container KEKs, wrapped
KEKs, sealed keyrings, predecessor bridges, or other documents are disclosed,
and the read-only manifests grant no decryption or manifest/grant mutation
authority over the co-linked container.

## Invariant Summary

- Signed principal policy state is the authority for group and organization
  crypto membership.
- Unsigned group or organization membership rows are not sufficient to create
  managed-principal crypto recipients.
- Organization-scoped group management is authorized through the reserved
  `Admins` group. A direct group admin has no separate server-side management
  authority unless that user is also an organization admin.
- Organization membership is verified from the reserved `Members` group, not
  from mutable roster rows or product roles on the organization principal.
- Principal policy bundles fetched by the app are verified before caching and
  make the receiving workflow fail hard on validation failure. Transport-level
  absence remains a recoverable cache miss, but hostile policy material does
  not degrade to that availability path.
- Principal member envelopes must match the active direct signed projection.
- Group membership and access shrink rotate affected KEKs atomically; stale
  group-grant references and organization successors with stale references are
  rejected.
- Organization policies commit every current group head. Group mutations
  atomically advance group and organization policies; share, membership, and
  rotation checks reject bundles that do not match that directory.
- Signed access manifests are the authority for object grant and document-link
  state used by key derivation.
- Object writes commit to the verified access manifest hash and derived target
  hash.
- Durable full-bundle identity pins detect identity changes after first use;
  local checkpoints detect replayed or conflicting principal policy and access
  manifest heads after a client has seen newer state.
- First-contact key substitution without an independent anchor or authenticated
  Members chain, false bindings vouched for by trusted administrators,
  withholding, and split views without a pinned checkpoint, witness, or gossip
  peer remain outside the guarantee boundary.

## Strengthening The Boundary

Every API response and app workflow that drives encryption should require the
signed manifest, verified referenced principal policies, local checkpoint
comparison, and derived target hash before encrypting or decrypting.

Clients do not persist transparency tree heads. Split-view resistance beyond
the local monotonic checkpoints requires comparing signed tree heads through
device sync, gossip, witnesses, or an independently auditable checkpoint
stream.
