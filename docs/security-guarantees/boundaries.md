# Security Guarantees: Boundaries

Part of the [security guarantees](../security-guarantees.md).

## Boundaries

| Boundary | Protocol Defense | Residual Outside Guarantee |
| --- | --- | --- |
| **Compromised server** | Client-side signature, hash-chain, manifest, and target-hash verification fail closed | No universal detection of withholding, omission, split views without witnessing, or unanchored first-contact key substitution |
| **Rollback & split-view** | Local monotonic checkpoints, exact identity pins, atomic org group directory, terminal org/container reservation | Cold-start replay of a self-consistent older org/Admins/group snapshot or user device chain to a client with no checkpoint, such as a new device, also if it [restores a backup](../backup-and-restore.md#how-far-the-server-had-got); split views without gossip or witnessing |
| **First-contact identity trust** | Exact durable full-bundle pins (`self`/`link`), signed `identityBundleFingerprint` in `projectionRoot`, anchored `Members` vouching chains | Observed first-sight pins for signers; careless or malicious vouching admins; a restored backup, which adds identities only as `observed` pins, but whose [waiting work](../backup-and-restore.md#restore-a-backup) the device signs and sends (a password keeps out changes by anybody who does not know it, but shows only that the writer of the file knew it) |
| **Projection rows** | Derived targets recomputed from signed manifests and verified principal policies | Clients that trust projection rows directly remain outside the guarantee |
| **Principal shrink atomicity** | Client authors complete container batch; API compares signed `grantRoot` union and rejects incomplete batches atomically | Removed members retain already-learned historical keys |
| **Transparency proofs** | RFC 6962 inclusion/consistency proofs, canonical `v1` leaves (including `document_content_head`), lineage checks, C2SP checkpoints, witness quorum/freshness, and trust-manifest routing in `tearleads-core`, required end-to-end `root_identity_pop` registration/verification, Gate 2 API log publication/sequencing/witnessing, Gate 3 Rust client `transparency_log_pins`, `.tbu` anchor merge, fail-closed engine enforcement across sync/auth/admin routes (verified in witnessed live-API parity and `tearleads-sim` threat matrix), host trust-manifest wiring across `@tearleads/client-sdk`, [`packages/app`](../../packages/app/), web, Electrobun, and Capacitor foreground/headless-mobile sync, and strict-witnessed offline `.tlproof` v1 export/verification (`#4643`) | Active only when a deployment supplies its tier trust manifest (`BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON` / `VITE_TRANSPARENCY_TRUST_MANIFEST_JSON`; staging/production manifest publication and external witness rollout remain pending); classical Ed25519 external witness boundary, `24h + 5m` skew unwitnessed bound, cold-start witness expiry, and withholding remain per the transparency ADR |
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
  [`accept_container_projection`](../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_projection_checkpoints.rs)
  compares every container on its path with the checkpoints. The sync lane does
  the same for everything it caches, and drops a cached container or document
  once a container it names has moved on. A copy that the client itself held for
  too long is fetched again first; a served state that is older, or of another
  history, is refused, and the app records a security incident. One that came
  beside the answer to another query is only left out, and judged when it is
  asked for by itself. Co-linked folders that this user cannot open
  (`linkedContainerPublicPaths`) are compared the same way before a document's
  content key is wrapped (see [content keys](../keying-design/content-keys.md)
  and [`linked_folder_state_tests.rs`](../../packages/core/crates/tearleads-engine/src/sync/steps/policy/linked_folder_state_tests.rs)).
- **Recipients are compared before a key is wrapped for them:** A user who
  removed a device and a group that lost a member have a new key, while whoever
  was removed keeps the old one. The functions that wrap a key for a user or a
  group compare that state with
  [`RecipientCheckpoints`](../../packages/core/crates/tearleads-engine/src/sync/trust/recipient_checkpoints.rs),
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
- **Durable identity pins:** User identity trust uses exact durable full-bundle
  pins. Verified global pins (`self` and `link` in `trusted_user_identity_pins`)
  are immutable: any later change to either public key, fingerprint, suite, or
  format is rejected. Unverified `observed` pins learned online with an
  organization context are scoped per organization
  (`organization_observed_identity_pins`) and reject conflicting `observed`
  answers within that organization; global `observed` rows in
  `trusted_user_identity_pins` (restored from a backup, retained from an
  earlier pre-upgrade install, or stored when no organization ID is available)
  still take precedence across all organizations. A verified `link` or `self`
  pin supersedes a conflicting unverified `observed` pin. Logout and session
  recreation retain these pins. An intentional fresh-data environment reset
  must explicitly recreate the local trust store too; an authentication
  response cannot authorize clearing it.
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

A server can name false keys for somebody whom a client has not met. The client
accepts some identities on first sight. It checks the others against what people
and organizations have signed, or against an identity link that the user got
from the person. Online observed pins with an organization context are scoped
per organization, whereas global observed rows in `trusted_user_identity_pins`
(from restored backups, pre-upgrade installs, or lookups without an
organization ID) apply across all organizations; an observed pin is never
replaced by another observed answer, though a verified identity link supersedes
it, and a verified pin is never replaced.
[First-contact keys](./first-contact-keys.md) lists each check and its limits.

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

### Deleting A Folder Takes An Admin's Signature

A group's signed policy still grants a folder after it was deleted. A key change
has to leave such a folder out, or nobody could leave the group any more. The
device does that only if the server shows the [signed
deletion](../keying-design/signed-container-deletion.md): somebody who was an
admin of the folder has to have signed that it is deleted in the state that the
device has verified, or in a later one. Without a valid proof the change stops,
and so it does if the server still serves a folder inside the deleted one. A
proof that is false is recorded as a security incident. The grant goes away with
the key change if the signer is still an admin of the folder as far as the device
can tell. Otherwise it stays, and the user sees which folder was left out.

- **What a dishonest server cannot do alone:** hide a live folder during a
  removal, so that it keeps the key the removed member has. A deletion signed in
  another organization, which the server could have founded itself, is refused.
- **What it can still do:** hold back a proof, and with it the change. It can also
  refuse every change outright. Or it can withhold the group's new state from a
  device, which then keeps writing under the key that the removed member has.
- **What it can do with the help of others:** a current admin can sign a deletion
  that the server does not carry out, and could give the key away as well. A
  former admin can sign one with an old date. A device refuses that one only if
  it has verified a state of the deleted folder itself from after the signer lost
  their access. A later state of a folder above it is not enough. And an admin of
  any other folder in the organization can make one there with the ID of the live
  folder, and sign that it is deleted. A device that has verified the live folder
  refuses this. One that has never read it cannot tell, because the group's
  grant names only the ID.
- **What this does not cover:** folders that are shared with a person directly.
  When their keys are renewed, it is still the server's word that one is gone. A
  proof would add nothing there: the list of these folders is not signed, so the
  server can leave one out of it, as said above for folders shared by name.
- **If a folder comes back** that was left out, a device that knows the group's
  new key first gives the folder a new key, which needs access to it, and
  records a security incident. A folder that an honest server lost and restored
  from a backup becomes usable again the same way.

### Transparency Requires A Pinned View Or Witnessing

The shared verifier provides RFC 6962 inclusion-proof, consistency-proof,
canonical `v1` leaf (including `document_content_head`), lineage-validation,
`root_identity_pop`, C2SP signed checkpoint, witness cosignature
quorum/freshness, bounded unwitnessed queue, versioned trust-manifest, and
strict-witnessed offline `.tlproof` v1 export/verification primitives in
`tearleads-core` and `tearleads-engine`. The API implements Gate 2 log storage,
read/proof/monitor routes, sequencing, checkpoint signing, external C2SP
witnessing, `root_identity_pop` registration/readback, and business-route
pending-leaf writers, and Gate 3 adds client `transparency_log_pins`, `.tbu`
anchor merge, and fail-closed verification across sync, auth, and admin routes,
plus host trust-manifest wiring across `@tearleads/client-sdk`, web,
Electrobun, and Capacitor foreground/headless sync (staging/production tier
manifest publication and external witness rollout remain pending). Even with an
active trust manifest, Merkle proofs prove inclusion in a logged view and
consistency with a prior pin; they do not prevent withholding or first-contact
split views without a prior checkpoint, witness quorum, or gossip peer. See the
[transparency architecture ADR](../keying-design/transparency-adr.md).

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
  extending a peer another device (other user or same-user sibling device) owns
  ([peer owner](../glossary/sync.md#peer-owner)), so once a live peer commits,
  another device can preempt later ops only by recreating the document from
  history; the refused device moves its unsent ops to a fresh peer
  ([peer ownership](../sync/peer-ownership.md)). The server also refuses
  updates depending on uncommitted operations, and readers void updates whose
  payload depends on undeclared operations, preventing another writer from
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

The app's Get Info shows both folders and documents by the same rule: the engine
checks the folder and each one above it, and for a document checks its signed
manifest, authorizing paths, content-key bundle, local checkpoints, and every
active attachment binding's signature and write authorization before the page
gets a single field. A tampered or rolled-back answer is refused, Get Info shows
an error, and keying or attachment-verification refusals are recorded in the
engine's local security-incident ledger. Edit attribution shown on Document
Info's Attribution tab, inline blame, and History views is derived locally in
Rust from `document_verified_attribution` (verified write-header signatures,
hashes, decoded Loro spans, and ML-DSA-87 `PeerClaim` peer-key bindings verified
against `UserDeviceState` chains; blame, contributors, and history stops credit
the verified `WriteHeader` uploader while `"relayed"` spans surface the claimed
peer holder separately because `PeerClaim` binds the peer key rather than
signing individual relayed operations); when a tier trust manifest is
configured, verified transparency coordinates persist on
`document_verified_attribution`, while withholding newer updates or serving
split `UserDeviceState` heads without an active pinned manifest and witnessing
remains bounded per [#3771](https://github.com/a2f0/tearleads/issues/3771) and
[above](#rollback-and-split-view).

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
  absence remains a recoverable cache miss, but hostile policy material does not
  degrade to that availability path. A bundle that is saved is used again
  [without a new check of its
  signatures](../developer/principals/principal-history-recovery.md#using-a-saved-history-again),
  except in sync.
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

Durable per-`logId` transparency pins and fail-closed engine proof enforcement
are implemented per the
[transparency architecture ADR](../keying-design/transparency-adr.md)
([#3771](https://github.com/a2f0/tearleads/issues/3771)), verified in
witnessed live-API parity and `tearleads-sim`, and wired across app, SDK,
Electrobun, and Capacitor foreground/headless hosts; activating them in shipped
apps requires deploying pinned tier manifests and external C2SP witnesses, with
cross-device checkpoint gossip remaining optional.
