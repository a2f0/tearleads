# Security Guarantees: Boundaries

Part of the [security guarantees](../security-guarantees.md).

## Boundaries

| Boundary | Protocol Defense | Residual Outside Guarantee |
| --- | --- | --- |
| **Compromised server** | Client-side signature, hash-chain, manifest, and target-hash verification fail closed | No universal detection of withholding, omission, split views without witnessing, or unanchored first-contact key substitution |
| **Rollback & split-view** | Local monotonic checkpoints, exact identity pins, atomic org group directory, terminal org/container reservation | Cold-start replay of a self-consistent older org/Admins/group snapshot or user device chain to a client with no checkpoint; split views without gossip or witnessing |
| **First-contact identity trust** | Exact durable full-bundle pins (`self`/`link`), signed `identityBundleFingerprint` in `projectionRoot`, anchored `Members` vouching chains | Observed first-sight pins for signers; careless or malicious vouching admins; unencrypted backup restore trusts backup origin |
| **Projection rows** | Derived targets recomputed from signed manifests and verified principal policies | Clients that trust projection rows directly remain outside the guarantee |
| **Principal shrink atomicity** | Client authors complete container batch; API compares signed `grantRoot` union and rejects incomplete batches atomically | Removed members retain already-learned historical keys |
| **Transparency proofs** | Signed tree heads, inclusion proofs, and consistency proofs in the shared verifier | Clients do not persist transparency tree heads; cold clients need a pinned tree head, witness, or gossip peer |
| **Availability** | Fail-closed refusal, peer-ownership checks, 3-lifetime Loro failure ledger, DEK/KEK wrap backstops | Server withholding/omission, browser shared-process tab crashes, malicious authorized writers signing undecryptable artifacts |

### No Universal Compromised-Server Detection

The server can withhold data, omit newer state, replay valid history, show
split views, return projections inconsistent with signed manifests, or
substitute identity keys on first contact. Validation makes many of these fail
closed, but is not global transparency unless clients pin or witness tree
heads.

### Rollback And Split-View

Principal state hash chains detect inconsistent chains but do not, by
themselves, prove that the returned head is the latest. A server holding older
valid signed states can replay an older valid chain unless the client has an
independent monotonic checkpoint, highest-seen version/hash pin, or
transparency log.

- **Local checkpoints & non-recreation:** Production clients persist
  [checkpoints](../keying-design/verification.md#transparency-and-checkpointing)
  and reject rollbacks or same-version hash conflicts for principal policy and
  access manifest heads. Deleted containers retain their metadata-document
  reservation, and organization purge is terminal (mutations stay refused and a
  replacement receives a fresh organization id), so a checkpointed
  `(kind, organization, id)` is never recreated from version 1.
- **Containers are compared before their keys are used:** An older container
  state is signed too. It still lists members who were removed and names a key
  they hold, so a key wrapped from it would reach them. Before the client opens,
  wraps, or rotates a key of a served container,
  [`accept_container_projection`](../../packages/core/crates/tearleads-engine/src/sync/step_projection_checkpoints.rs)
  compares every container on its path with the checkpoints. The sync lane does
  the same for everything it caches, and drops a cached container or document
  once a container it names has moved on. A copy that the client itself held for
  too long is fetched again first; a served state that is older, or of another
  history, is refused, and the app records a security incident. One that came
  beside the answer to another query is only left out, and judged when it is
  asked for by itself. Not compared yet are folders that a document is linked to
  and this user cannot open: the document's key is wrapped to the state of them
  that the server names.
- **Recipients are compared before a key is wrapped for them:** A user who
  removed a device and a group that lost a member have a new key, while whoever
  was removed keeps the old one. The functions that wrap a key for a user or a
  group compare that state with
  [`RecipientCheckpoints`](../../packages/core/crates/tearleads-engine/src/sync/recipient_checkpoints.rs),
  and a policy is signed only on top of the newest state that this device has
  verified. Adding a member to a group keeps the group's key only if every
  member still has the key that it was wrapped for; otherwise the group gets a
  new one. A removed device of a member can open the group's key until then,
  also while this device has not heard of the removal. Sharing a folder with the
  group does not look at the members' keys yet, and keeps the group's key.
  Nothing is sent for a recipient that is behind. The client reads it again, at
  most twice for one operation, also when the server refuses a request because
  it cites an older group. A server that goes on serving the older state is
  refused, and the app records a security incident. The same happens if the
  organization's directory names a group older than its checkpoint, since both
  change in one commit. A new organization is wrapped for the user's own newest
  key in the same way, and a device that finds out that it was itself removed
  creates and rotates nothing. A rotation does not save what it found out, so a
  server that then takes the removal back is believed until the device reads its
  own devices elsewhere.
- **Folders shared by name:** After a member removes a device, an
  administrator's install gives the folders that are shared with this member by
  name [new keys](../developer/client-sdk/runtime-behavior.md#shared-organizations).
  It finds them through the organization's directory, which is not signed. A
  server can leave a folder out, and that folder then keeps a key that the
  removed device can open. A false entry gives nobody a key, because the readers
  come from the folder's signed state.
- **Containers a device has not seen:** With no checkpoint there is nothing to
  compare. The server can then serve an older state of a container, or a
  different root with the same id signed by anyone whose identity the device has
  pinned, and the client wraps keys for it. Only a signed statement of the
  current state would close this.
- **Durable identity pins:** User identity trust uses an exact durable
  full-bundle pin: any later change to either public key, fingerprint, suite,
  or format is rejected. Logout and session recreation retain these pins. An
  intentional fresh-data environment reset must explicitly recreate the local
  trust store too; an authentication response cannot authorize clearing it.
- **Organization group directory:** The organization policy commits an exact
  sorted directory of current group heads (ordered by UTF-16 code units,
  independent of runtime locale). Group mutations advance the group and this
  directory atomically:
  - Group share and rotation-staleness workflows verify the organization policy
    and require an exact directory match, detecting single-group replay before
    a group has a local checkpoint.
  - Policy warming and API-supplied bundle caching require signed directory
    evidence for the requested organization (even for self-administered groups)
    that authenticates the full bundle head before pinning. A historical
    manifest reference may point below that head on the verified group chain;
    if a cached group trails the directory, warming fetches its newer chain,
    while missing or concurrently changing scope evidence remains a cache miss.
  - Shared create and move verification also requires every parent-path
    manifest to belong to the event's organization.
- **Cold-start limit:** A server replaying a self-consistent older organization
  policy, reserved `Admins` policy, and group policy to a device with no
  organization checkpoint still exercises the cold-start rollback limit above.
- **Fresh-install device chain:** Without a local device-chain checkpoint, a
  root-key sign-in or seed-phrase recovery cannot tell a replayed older device
  chain from the current head. Extending that older head leaves a device
  removed after it listed under a key it still holds, so keys wrapped to the
  user from this install remain readable to a server cooperating with that
  device. Pairing avoids this because the approving device binds the expected
  state hash under the pairing nonce. Recovery with `removeOtherDevices` opens
  a fresh user key epoch wrapped only to this install, though groups still need
  to rotate. An empty device chain is always refused rather than signed as a
  second version 1.

### First-Contact Identity-Key Substitution

- **Observed vs. anchored pins:** Access-event and document-writer signer
  lookups, and members of verified policies, pin on first sight (`observed`),
  which cannot authenticate a stranger's keys. Policy signers are held in
  memory until their policy is verified and retained alongside an accepted
  projection or recipient refresh, so a refused or unreferenced policy pins
  none of them. Unpinned policy signers are compared against the
  `identityBundleFingerprint` committed in the authorizing prior policy state
  or cited `Admins` projection before the policy is accepted. The sync also
  pins the signers of a folder or document projection only once it has accepted
  the projection, and only those whose signatures that took.
- **No invented signer under a known name:** Before the sync pins a signer of a
  folder or document projection, it compares the identity with everything that
  others have signed about that user in the folder states that the projection
  rests on: the state of their devices if a folder is shared with them, and the
  `identityBundleFingerprint` of their member entry if it is shared with their
  group
  ([`vouched_users.rs`](../../packages/core/crates/tearleads-engine/src/sync/vouched_users.rs)).
  If something differs, or nobody names the signer, the projection is refused, no
  identity is pinned, and no key or text is sent. Nobody can have named whoever
  made a root folder before that. The sync accepts that identity on first sight,
  unless a later state of somebody else contradicts it.
- **Identity links & roster vouching:** An independently exchanged
  [identity link](../developer/client-sdk/trusted-user-identity.md#identity-links)
  binds the service, user ID, algorithms, and both keys. Adding a contact,
  enrolling a new or disabled `Members` user, and creating a roster profile
  still require a direct `self`/`link` pin. Existing `Members` can also receive
  group membership or read, write, and admin shares through
  [roster vouching](../developer/client-sdk/trusted-user-identity.md#roster-vouching).
- **Immutable bundle commitments:** Every group and organization member
  projection commits the complete bundle in `identityBundleFingerprint`
  (covered by signed `projectionRoot`; ID-set `membershipRoot` is unchanged). A
  continuing member's identity cannot change across role changes or
  principal-key rotation. The SDK authenticates roster recipients through
  strictly earlier `Members` admissions ending at a `self`/`link` anchor
  (historical signers may have departed; chains of observed identities cannot
  anchor themselves; pin mismatches hard-fail).
- **No pin for an invented member:** Before an admin's change wraps a key for a
  member whom the client has not met, the client asks the server who they are.
  It asks only about somebody whom the organization of that change names, and
  pins the answer only if it is the identity that this organization's groups
  commit to. The organization's newest verified policy says which groups count,
  and in which state
  ([`group_commit_directory.rs`](../../packages/core/crates/tearleads-engine/src/admin/group_commit_directory.rs)).
  What another organization's admins sign about the member does not count here.
  Any other answer pins nothing and records a security incident. The change
  works again as soon as the server answers truthfully. Somebody whom only a
  shared folder names is checked by what the folder says, see below.
- **No group key for an invented identity:** An `observed` pin can still be
  wrong: it may be older than that check, or belong to a signer whom the client
  accepted on first sight. The function that wraps a group's or an organization's
  key for its members therefore compares the identity behind each member's
  devices with the bundle that the member's signed entry commits to
  ([`RecipientCheckpoints`](../../packages/core/crates/tearleads-engine/src/sync/recipient_checkpoints.rs)).
  If they differ, nothing is signed or sent, the error names the user, and the app
  records a security incident. A wrong pin is never replaced: until the local data
  is reset, the client gives that group no new key while the user is a member.
- **One pin for all organizations:** A pin holds for the whole service. The server
  and an admin of an organization that the user belongs to can together get a
  false identity pinned for somebody whom the client has not met. The admin names
  it in a signed policy. The client pins it when its user changes a group there
  that the person is in, or only reads a policy there that the false identity
  signed. Groups of other organizations give it no key, because their policies
  name the real one. But the client then refuses the real one too, so it cannot
  change those groups until the local data is reset. An [identity
  link](../developer/client-sdk/trusted-user-identity.md#identity-links) that the
  user has checked before prevents this.
- **Folders shared with a user directly:** The signed folder state cites a state
  of the user's devices. Before the sync renews a folder's key, it compares that
  state with the devices it has read for the user, also if the identity is pinned
  already
  ([`named_identity.rs`](../../packages/core/crates/tearleads-engine/src/sync/named_identity.rs)).
  If the devices never had that state, no key is made, an identity that is not
  pinned yet stays unpinned, and a security incident names the user. Shares,
  moves, and other changes that wrap a folder's key do not make this comparison
  yet.
- **Explicit trust boundaries:** Roster vouching trusts every vouching
  administrator — a careless or malicious authenticated admin can introduce a
  false binding that later admissions trust. Chain admission neither upgrades
  pin provenance nor enables `resolveVerified` or `createLinkFor`, and adds no
  anchor-exchange protocol, cold-start rollback protection, or fork
  consistency. Deliver links through an authenticated channel; neither
  mechanism proves revocation, freshness, or global consistency. An unencrypted
  backup can seed `link` provenance, so restoring one trusts its origin.

### Projection Rows Are Not A Security Boundary

Group and organization policy state is signed, and access grants are
represented by signed access events and derived access manifests in the
verifier. Projection rows (manifest heads, principal-head projections,
document-link projections, target caches) remain indexing aids only.

If the API process is compromised, it may still return a self-consistent
projection view. Honest clients must derive encryption targets from verified
manifests and verified principal policies, not from projection rows; a client
trusting projection rows directly can be tricked into encrypting to the wrong
recipient set.

### Principal Changes And Their Containers Commit Atomically

Removing a member does not erase learned keys. Group membership shrink rotates
the principal and granted containers, leaving old keys no forward bridge:

- **Signed completeness check:** The client authors the artifacts and derives
  the required container set from verified current and next signed grant
  projections — never from the
  [organization read-model](../sync/organization-read-model-sync.md) grant
  lane. The API independently compares that signed union with current verified
  container manifests and requires exactly one matching mutation for every
  added, changed, removed, or stale grant, so a server omitting a container
  causes a failed transaction rather than a falsely successful rotation. A cold
  client needs only current policy and container state.
- **Strict current-head rule:** Group grant revoke rotates the group and its
  remaining grants; standalone group revokes are rejected while grant-level
  `read`/`write`/`admin` stays unchanged. The API refuses every container
  mutation (including revoke, move, and recite, which carry referenced group
  heads forward verbatim) unless those heads equal the group's current state —
  safe only because the atomicity rule above prevents honest clients from
  holding stale group heads.
- **Scope & tombstone rules:** A same-id group restarting at version 1 is
  refused as a rollback (benign because tombstoned groups cannot be
  re-granted). Organizations cannot receive container grants, reserved groups
  provide broad access, and all grants stay in-organization.

### A Deleted Folder Is The Server's Word

Deleting a folder is not a signed event, and a group's signed policy keeps the
grant of a deleted folder. A key change leaves out a granted folder that the
server reports as `container_not_found`, or nobody could leave the group any
more. Any other failure stops the change, and so does a folder that the server
still serves inside the deleted one. The user sees which folders were left out.
An honest API refuses a commit that leaves out a folder it still has.

- **What a dishonest server can do:** hide a live folder during a removal, so
  that it keeps the key the removed member has, and show it again later. The
  removed member can then read what is written there by a device that has not
  heard of the group's new key. The server can also cause that by withholding the
  group's new state.
- **What it cannot do:** have a device write there that knows the group's new
  key. That device first gives the folder a new key, which needs access to it, and
  records a security incident. A folder that an honest server lost and restored
  from a backup becomes usable again the same way.

A [signed deletion](../keying-design/signed-container-deletion.md) is proposed to
close the first of these for a server that acts alone.

### Transparency Requires A Pinned View Or Witnessing

The shared verifier has signed tree-head, inclusion-proof, and consistency
proof primitives for identity state heads, principal policy heads, and access
manifest heads. These prove that a returned leaf is in a signed log view and
that a newer log view extends a previous pinned tree head. They do not, by
themselves, prevent withholding or first-contact split views: a client with no
prior tree head, witness, gossip peer, or external checkpoint can still be
shown a self-consistent signed log view differing from another client's view.

### Availability Is Out Of Scope

The server can always deny service by withholding data, policy bundles,
key-target envelopes, or key lookup responses; the protocol fails closed when
required cryptographic policy material is unavailable. Several specific
availability boundaries are documented below:

- **Processed-cursor omission:** A document's
  [processed cursor](../sync/advisory-op-spans.md#the-processed-cursor) makes a
  server omission durable: an update left out of a completed pull is not served
  to that device again while its cursor stands, whereas a version-only pull
  would serve it on the next pass.
- **Peer ownership & dependency squatting:** The server refuses writes
  extending a peer another user owns
  ([peer owner](../glossary/sync.md#peer-owner)), so once a peer commits,
  another user can preempt later ops only by recreating the document from
  history; the refused device moves its unsent ops to a fresh peer
  ([peer ownership](../sync/peer-ownership.md)). The server also refuses
  updates depending on uncommitted operations, and readers void updates whose
  payload depends on undeclared operations, preventing another user from
  forcing a device alone to accept an update depending on that device's unsent
  ops ([dependencies](../sync/peer-ownership.md#dependencies)).
- **Billing-purge recovery & reserved IDs:** A whole-organization billing purge
  removes remote rows and reserves each purged container and document id for
  the owner
  ([reserved ids](../developer/billing/billing-purge-recovery.md#reserved-ids)),
  preventing squatting. `recoverPurgedOrganization` derives fresh deterministic
  replacement container and document ids per replacement organization via
  HKDF-SHA256 keyed by the owner's enrolled epoch-1 user key so the owner's
  devices converge under one user while re-invited non-owner members receive
  recreated folders as fresh shares instead of rebinding pre-purge CRDT copies
  (residual: a removed owner device retains the epoch-1 secret from before
  removal, though its session is revoked so it cannot read replacement org ids
  or write to the replacement org). When an owner's devices recover at
  different depths and one sees a committed dependency frontier below what it
  previously saw committed, it relays the missing operations under their own
  ids without rewriting them under a fresh peer
  ([billing purge recovery](../sync/peer-ownership.md#billing-purge-recovery)).
  A single-document purge is permanent (`409 "Document was permanently
  purged"`).
- **Loro runtime failures & shared browser processes:** An update whose payload
  fails the Loro runtime or terminates the reader's process while visible holds
  sync of that document for up to three process lifetimes before being voided
  ([runtime failures](../sync/advisory-op-spans.md#loro-runtime-failures)).
  Because browser tabs can share one process, a killer update in one tab can
  terminate another tab's read of an honest update read alone and spend its
  attempts until it too is voided there; a founding view opens a `read` window
  whose deaths count toward voiding. Content-key rotations and unlinks are
  baseline-free (sealing historical DEKs in `sealedKeyring`), so they neither
  rebuild raw history nor track per-document rotation deaths.
- **Poisoned DEK wraps, bridges, or keyrings:** The API cannot read a document
  content-key wrap, predecessor bridge, or sealed DEK keyring. Every document
  content-key epoch is signed by the opening device
  (`SignedDocumentContentKeyBundle`), and clients use a key only if its signer
  could write to the document at the container states the bundle cites. This
  blocks a dishonest server from planting a server-chosen DEK with a matching
  commitment and attributes each epoch's commitment, bridge hash, and keyring
  hash to its signer. Signers of older epochs read from the DEK log are not
  checked; such keys only open history and never encrypt an edit. A compromised
  authorized writer can still wrap a non-matching key or sign an undecryptable
  bridge/keyring: readers check every unwrapped DEK and keyring entry against
  its [content-key commitment](../glossary/keys.md#content-key-commitment),
  record no void verdict on mismatch, fall back to retained wraps and
  `GET /documents/{documentId}/dek-log` (`WrapBackstop`), and repair a poisoned
  keyring on the next honest rotation. If no retained member can recover an
  epoch below a poisoned bridge, those historical epochs remain unavailable to
  fresh readers until an authorized holder rotates again.

## Information-Disclosure Scenarios

| Attack Scenario | Outcome |
| --- | --- |
| Forged group or organization membership | Detected and fail closed |
| Forged organization roster membership | Fail closed for verified policy consumers (mutable roster rows are not authority) |
| Tampered principal payload | Detected and fail closed |
| Tampered principal key | Detected and fail closed |
| Replayed older principal state | Not reliably detected without a newer local checkpoint or external transparency |
| Forged object grant view | Detected and fail closed for clients requiring verifier outputs before encrypting |
| Substituted first-contact signer key | Not reliably detected without prior trust in the identity key binding |
| Co-linked container public manifests | Intentional structural-metadata disclosure (no cleartext names, keys, or mutation authority) |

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
implies [organization membership](../principals/organization-memberships.md)
and a billed seat. Historical projections remain available for verification
after removal.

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
is internally consistent with that fake key. For the signers of folders and
documents, the sync detects this if an authentic folder state that somebody else
signed names the user.

Result: otherwise not reliably detected without prior trust in the identity key
binding.

### Co-Linked Container Public Manifests

For a document linked into multiple containers across access boundaries, an
authorized writer (`write` or `admin` on at least one linked container)
receives current root-to-leaf signed public access manifests
(`linkedContainerPublicPaths`) together with their signed predecessor history,
cited ancestor heads (in `documentContainerManifestHistory`), and public
principal-policy evidence for co-linked containers outside its own access
paths. Read-only readers do not receive `linkedContainerPublicPaths`, though
`documentContainerManifestHistory` still supplies signed structural container
manifests cited by historical `signedBundle`s so readers can verify
writer-signed content-key bundles (public structural metadata only, never keys
or ciphertext).

This is an intentional structural-metadata trade-off to eliminate
cross-boundary write deadlocks (`#3588` Option 2B): those signed manifests and
their predecessor chains expose both current and historical structural fields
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
  `Members` chain, false bindings vouched for by trusted administrators,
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
