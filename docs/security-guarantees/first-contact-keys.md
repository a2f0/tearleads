# Security Guarantees: First-Contact Keys

Part of the
[boundaries](./boundaries.md#first-contact-identity-key-substitution) in the
[security guarantees](../security-guarantees.md).

A client that has not met somebody has only the server's word for their keys.
This is what it checks before it uses such keys, and what stays open.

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
  ([`vouched_users.rs`](../../packages/core/crates/tearleads-engine/src/sync/trust/vouched_users.rs)).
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
  wrong: it may be older than that check, belong to a signer whom the client
  accepted on first sight, or come from a restored backup. The function that
  wraps a group's or an organization's key for its members therefore compares
  the identity behind each member's devices with the bundle that the member's
  signed entry commits to, loading global pins from `trusted_user_identity_pins`
  plus that organization's observed pins
  ([`RecipientCheckpoints`](../../packages/core/crates/tearleads-engine/src/sync/trust/recipient_checkpoints.rs)).
  If they differ, nothing is signed or sent, the error names the user, and the
  app records a security incident. An `observed` pin is never replaced by
  another `observed` answer, so while it stands the client gives that group no
  new key while the user is a member; verifying the user's real [identity
  link](../developer/client-sdk/trusted-user-identity.md#identity-links)
  supersedes a conflicting `observed` pin without resetting local data, whereas
  a verified `link` or `self` pin is never replaced.
- **Per-organization observed pins (and global observed exceptions):**
  Independently verified pins (`self` and `link`) live globally in
  `trusted_user_identity_pins` (keyed by `(identity_trust_domain, user_id)` with
  a unique signing-key index per trust domain) and take precedence across all
  organizations. Unverified `observed` pins established online through an
  organization's signed policies, folder shares, roster vouching, or purge
  proofs are stored separately in `organization_observed_identity_pins`, scoped
  strictly to `(identity_trust_domain, organization_id, user_id)` with a
  per-organization unique signing-key index
  ([`org_identity_pins.rs`](../../packages/core/crates/tearleads-client/src/repos/identities/org_identity_pins.rs),
  [`executor_org_trust.rs`](../../packages/core/crates/tearleads-engine/src/sync/runner/executor_org_trust.rs)).
  A server and an admin of one organization that the user belongs to can still
  get a false identity pinned as `observed` inside that organization — and
  within that organization an existing `observed` pin stays immutable against
  later `observed` answers. That false org-scoped pin does not leak into or
  block other organizations: groups, shares, and sync in every other
  organization resolve, verify, and wrap keys for the user's real identity
  independently, and refuse cross-organization forgeries signed by the false
  key. Global `observed` rows in `trusted_user_identity_pins` remain an
  exception: restoring a backup writes backup-only global rows as `observed`
  ([`anchors_pins.rs`](../../packages/core/crates/tearleads-client/src/backup/anchors_pins.rs)),
  an install upgraded from before `organization_observed_identity_pins` retains
  any global `observed` rows it learned earlier (no migration moves or clears
  them;
  [`migrations_registry.rs`](../../packages/core/crates/tearleads-client/src/schema/migrations_registry.rs)),
  and observed-pin storage falls back to the global table when no organization
  ID is available
  ([`executor_peer_warmup_pins.rs`](../../packages/core/crates/tearleads-engine/src/sync/runner/executor_peer_warmup_pins.rs)).
  Because `get_effective_user_identity_pin` and `RecipientCheckpoints` give
  global rows precedence across every organization, a false global `observed`
  pin from any of those sources can still block the real identity in every
  organization until superseded. Checking the user's real [identity
  link](../developer/client-sdk/trusted-user-identity.md#identity-links) writes
  a global `link` pin in `trusted_user_identity_pins`, supersedes any
  conflicting unverified global `observed` row, deletes all superseded
  `organization_observed_identity_pins` rows for that user or signing key
  ([`identity_pins.rs`](../../packages/core/crates/tearleads-client/src/repos/identities/identity_pins.rs)),
  and evicts live org-scoped observed trust so the false identity is refused
  even in the rogue organization without a local data reset.
- **Folders shared with a user directly:** The signed folder state cites a state
  of the user's devices. Before the sync renews a folder's key, it compares that
  state with the devices it has read for the user, also if the identity is pinned
  already
  ([`named_identity.rs`](../../packages/core/crates/tearleads-engine/src/sync/trust/named_identity.rs)).
  If the devices never had that state, no key is made, an identity that is not
  pinned yet stays unpinned, and a security incident names the user. Shares,
  moves, and other changes that wrap a folder's key do not make this comparison
  yet.
- **Explicit trust boundaries:** Roster vouching trusts every vouching
  administrator — a careless or malicious authenticated admin can introduce a
  false binding that later admissions trust. Chain admission neither upgrades
  pin provenance nor enables `resolveEngineVerifiedIdentity` or
  `createEngineIdentityLinkForUser`, and adds no anchor-exchange protocol,
  cold-start rollback protection, or fork consistency. Deliver links through an
  authenticated channel; neither mechanism proves revocation, freshness, or
  global consistency. A backup can bring identities that this device has not
  seen, but only as `observed` ones, which admit nobody.
