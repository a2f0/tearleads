# Durable User Identity Trust

The client SDK [pins](../../glossary/principals.md#identity-pin) complete user identity
bundles. One internal gateway fetches the `/auth/user-identity/:userId`
resource, validates it, and returns canonical
[ML-DSA-87](../../cipher-suites.md#ml-dsa-87-signatures) and
[ML-KEM-1024](../../cipher-suites.md#ml-kem-1024-key-encapsulation) public keys
plus both computed SHA-256 fingerprints. Every signature-verification and
user-recipient encryption workflow uses it; organization directory responses are
never accepted as cryptographic key input.

[Identity links](../../glossary/principals.md#identity-link) establish independent
trust anchors. Adding a contact, enrolling a new or disabled
[roster](../../glossary/principals.md#organization-roster-entry) (organization)
user, and creating a roster profile document require a verified link or this
device's own keys. Existing Members can also be added to groups or receive
read, write, or admin folder shares through [roster vouching](#roster-vouching):
a signed history chain authenticates their complete identity bundle back to a
`self` or `link` anchor. The SDK has no public lookup by user ID that trusts
the server's first answer.

The pinned bundle is the user's root identity. Which devices act for it, and
which user encryption key epoch currently receives wraps for it, are governed by
a separate signed [device chain](../user-device-state.md) verified against that
pin via
[`device_chain.rs`](../../../packages/core/crates/tearleads-engine/src/sync/trust/device_chain.rs)
with durable checkpoints, and [the chain each pins](#stored-device-chains), in
`user_device_chain_checkpoints`
([`device_chain_checkpoints.rs`](../../../packages/core/crates/tearleads-client/src/repos/devices/device_chain_checkpoints.rs)).
Recipient admission, container projection verification, container sharing and
rotation wraps, and principal policy verification all consult peers' verified
device chains.

A caller that wraps to a user's current key epoch resolves the chain with
`refresh`, which asks the server for links past the held head. Inside one
operation
([`device_chain_read.rs`](../../../packages/core/crates/tearleads-engine/src/auth/device_chain_read.rs))
a read of the server answers every later `refresh` of that chain, so adding a
member, which enrolls the target in Members and in the group, checks the
target's head once. A retry is a new operation and reads again. The API refuses
an envelope wrapped to anything but the recipient's current head, so the read
spares a refused commit; it does not decide whether a stale wrap is accepted.
Rotation and revocation paths, which read to detect staleness, are not scoped.

## Stored Device Chains

A checkpoint row also holds the chain it pins. `verified_progress` is the
verified [`UserDeviceChainProgress`](../../../packages/crypto/src/keying/userDeviceState/userDeviceStateTypes.ts)
as JSON: the head state, every version's state hash, every device the chain
has held with its public keys, and every key epoch's public key. The resolver
writes it in the statement that writes the checkpoint, only for a chain it
has verified to that head
([`device_chain_checkpoints.rs`](../../../packages/core/crates/tearleads-client/src/repos/devices/device_chain_checkpoints.rs)).

A process that does not hold a user's chain in memory (a new session, or a
chain the LRU cache evicted) restores the stored one and asks the server for
the links after its version. An unchanged head answers with one page and no
links, about 160 bytes where the whole chain is about 13 KB for each device it
has enrolled, and a head that moved is verified from the links past the stored
chain. The server is always asked: a stored chain is where a read starts,
never its answer, so a first read is as fresh as it was. A process that holds
the chain reads only the checkpoint's version and hash, as before.

A restored chain is not verified again, so chain restoration
([`device_chain_pins.rs`](../../../packages/core/crates/tearleads-engine/src/auth/device_chain_pins.rs))
takes one only when it is the chain its checkpoint pins:

- It has exactly the fields of the type, for the row's user and root
  fingerprints, at the checkpoint's version.
- Its head hashes to the checkpoint's state hash. The hash is recomputed, so
  the head's signed fields cannot differ from the state the checkpoint pins.
- Its active devices and current key epoch are the ones that head names, and
  every public key hashes to its recorded fingerprint.
- Its history has the shape every verified chain has: no more devices,
  versions, or key epochs than a chain may hold, each device id once, each
  device added by a state of the chain and removed only by a later one, no
  state hash at two versions, and key epochs opened in order from genesis.

What decides who may sign the next state is therefore covered by the
checkpoint's hash, and a stored chain authorizes nothing the checkpoint does
not already pin. Devices the chain removed, earlier key epochs, and earlier
versions' hashes are not covered by the head's hash. They rest on the local
database, as the pins and checkpoints beside them do, but the shape rules keep
any of them from standing in front of an entry the head covers: a signer is
looked up by device id and a cited state by its hash, and each names one entry.

A stored chain can only spare work. A value that is absent, unparsable, or
not its checkpoint's is ignored, and one that refuses the links it is asked
to extend (for anything but an unreachable server) is set aside. Either way
the chain is read from genesis and verified from the pinned root, as on a
device that stored nothing; that read's verdict stands and its chain replaces
the stored one. Rollback and equivocation are refused against the checkpoint
exactly as before, and a refused read stores nothing.

The table is device-local, so a [backup](../../backup-and-restore.md) does
not carry stored chains and a restore keeps the install's own. A stored chain
is only usable beside the checkpoint that pins it, which a backup does not
carry either, so a device restored onto a new database reads each chain once
from genesis. The Rust engine's checkpoint writer stores no chain and clears
the column when it advances a checkpoint
([`device_chain_checkpoints.rs`](../../../packages/core/crates/tearleads-client/src/repos/devices/device_chain_checkpoints.rs)).

## Pinning

Verified pins (`self`/`link`) live globally in `trusted_user_identity_pins` by
`(identity_trust_domain, user_id)`, while online unverified `observed` pins
with an organization context live in `organization_observed_identity_pins` by
`(identity_trust_domain, organization_id, user_id)`
([`identity_pins.rs`](../../../packages/core/crates/tearleads-client/src/repos/identities/identity_pins.rs),
[`org_identity_pins.rs`](../../../packages/core/crates/tearleads-client/src/repos/identities/org_identity_pins.rs)).
Global `observed` rows in `trusted_user_identity_pins` (restored from backups,
retained on installs upgraded from before `organization_observed_identity_pins`,
or written when no organization ID is available) take precedence across all
organizations via `get_effective_user_identity_pin`. Exact repeats leave the row
unchanged; verified keys never change and provenance only rises (`observed` <
`link` < `self`). Conflicting `observed` answers or conflicts against a verified
pin hard-fail before key use or mutations, whereas a verified `link`/`self` pin
supersedes any conflicting `observed` row and clears superseded org-observed
rows for that user or signing key. The user's local keypairs seed the global
`self` pin on registration/login.

### Provenance

Each pin records how it was established:

- `self`: this device's own local keys (registration, login, or the signed-in
  user's own identity).
- `link`: a verified identity link.
- `observed`: the server's first answer for a user that signed state already
  references, such as a
  [policy](../../glossary/principals.md#principal-policy-state) signer or a group
  member. Signature verification keeps pinning on first sight so that it never
  [fails closed](../../glossary/access.md#fail-closed) for users the device has
  not met. Policy signers are resolved before signatures are checked, so their
  first answers stay in memory, and resolving them alone pins nothing. A member's
  answer is pinned only if it matches the bundle that the policies of the
  organization at hand commit to.

Only `self` and `link` admit a user, apart from
[roster vouching](#roster-vouching), which never changes a pin. Verifying a
link raises a matching `observed` pin — or supersedes a conflicting unverified
`observed` pin — with a global `link` pin and clears superseded org-observed
rows; provenance never falls back, while a link conflicting with a verified
`link`/`self` pin fails hard unchanged. A database lacking `provenance` is
obsolete and requires a local reset.

The binding also holds in reverse: within a
[trust domain](../../glossary/principals.md#identity-trust-domain) (and per
organization for org-observed rows), a signing key binds at most one user,
backed by unique indexes in
[`identities_and_devices.rs`](../../../packages/core/crates/tearleads-client/src/schema/tables/identities_and_devices.rs),
blocking a server from rebinding this device's key to another account (a
verified `link`/`self` pin may still evict an unverified `observed` holder).

Registration therefore pins only once the server has confirmed the new user,
and before anything is persisted under it. Pinning the requested id first would
leave a pin for an id the server may never accept — after a lost response, or
when a restored key is already registered — and that pin would then refuse the
key's real user at login. Registration also declines, before contacting the
server, when this device already binds the key to a user: the new user's pin
would be refused only after the server had created the account. The caller
falls back to login, as it does when a registration's response is lost.

After an environment reset, a device keeps its trust store while the server
forgets every key, so such a device can neither register nor log in until its
local app data is cleared, as the
[environment reset runbook](../operations/greenfield-reset.md) describes.

### Trust Domain Configuration

The SDK's [trust-domain resolver](../../../packages/client-sdk/src/data/trustedUserIdentity/trustDomain.ts)
defaults to the canonical absolute `apiBaseUrl`, including its base path.
Browser hosts resolve relative API URLs against their location. A non-browser
host with a relative API URL must supply an absolute `identityTrustDomain`;
remote identity resolution fails closed without a stable domain.

The API's [deployment resolver](../../../packages/api/src/apiIdentityTrustDomain.ts)
uses `API_IDENTITY_TRUST_DOMAIN`, falling back to `API_PUBLIC_ORIGIN`. Both API
and SDK domains must match exactly, including a deployment base path. Set the
explicit API domain for path-prefixed deployments: the public origin has no
path. Behind a reverse proxy, configure the client-visible URL, not an internal
listener or a forwarded request header. An SDK `identityTrustDomain` override
must name that same stable domain. Both use the shared
[`canonicalIdentityTrustDomain`](../../../packages/crypto/src/identity/identityTrustDomain.ts)
to remove trailing slashes and reject credentials, queries, and fragments.
The API requires HTTPS in production; only non-production composition may fall
back to a request URL's origin when no domain is configured. Never use that
fallback as a deployment trust anchor.

Local web and native clients sharing one API database must also use the same
canonical domain. The Android development default `http://10.0.2.2:3001`
differs from the web default `http://localhost:3001`; these are not interchangeable
identity scopes. For cross-device development, set every client's API URL
(`BUN_PUBLIC_API_BASE_URL` for web and Electrobun, `VITE_API_BASE_URL` for
Capacitor) and the API's `API_IDENTITY_TRUST_DOMAIN` to one URL reachable from
all of them, before creating identities or policies. Changing only the API's
domain does not change a client's identity scope. Existing commitments are not
rewritten when configuration changes.

## Scope And Lifecycle

Pinning detects
[server substitution](../../security-guarantees/first-contact-keys.md)
after the first accepted sight in this trust store. An `observed` pin does not
authenticate a malicious first response, so it cannot admit anyone;
independently exchanged identity links authenticate the supplied bundle before
it admits a user. A roster chain extends that trust, not the first-sight pin
alone, and relies on every vouching administrator's identity assertions.

Pins survive SDK recreation, ordinary logout, remote-state reset, and backup
restore. Restore merges `trusted_user_identity_pins`,
`organization_observed_identity_pins`, and monotonic `transparency_log_pins`,
keeping device policy [checkpoints](../../glossary/sync.md#checkpoint) and
[access manifest](../../glossary/access.md#access-manifest) checkpoints
([stay as they are](../../backup-and-restore.md#how-far-the-server-had-got)).
A verified local `link`/`self` pin keeps its row, skips conflicting backup
`observed` rows, and drops superseded org-observed rows; other overlapping or
cross-user signing-key conflicts abort restore. Backup-only global rows enter as
global `observed` pins (org-observed rows stay scoped to their org), so a new
device still verifies identity links again and marks its own pin `self` on
sign-in. Older backup formats without provenance are rejected; deliberately
purging or recreating the local database resets this security history and
should be presented to users as a security reset.

Backup restore does not sign in or select the backup author's identity: it opens
the active destination identity's database before reading or writing (keeping
attachments out of the startup memory store), and the user signs in afterward to
resume sync under the restored pins (checkpoint contradictions are recorded and
sync continues). Password-protected backups authenticate with AES-GCM against
the password (not the author's identity); unencrypted restores ("Restore
Unencrypted Backup") lack encryption and integrity protection — anyone with the
file can read or modify it, and a modified file can seed new `observed` pins on
a fresh device (which admit nobody) — so users must trust the backup source in
either format.

## Identity Links

`await tearleads.userIdentities.createLink(appUrl)` creates a public permalink
from the current user's local keys and registered user ID without a remote
lookup; give it to peers through an authenticated channel (it is reusable and
grants no access).
[`createEngineIdentityLinkForUser`](../../../packages/client-sdk/src/engine-workflows/auth/engineIdentityLinks.ts)
re-shares another user's link only from a `link` or `self` pin (`null`
otherwise), so an `observed` key never becomes a link that a recipient would
pin as `link`.

[`verifyEngineIdentityLink`](../../../packages/client-sdk/src/engine-workflows/auth/engineIdentityLinks.ts)
answers locally from a matching cached `link`/`self` pin or fetches through the
identity endpoint, checks both keys and the bundle fingerprint, and then inserts
or raises the global `link` pin (superseding any conflicting unverified
`observed` pin). Foreign services fail before fetching; mismatches against the
link or against an existing verified (`link`/`self`) pin fail without changing
pins.

[`resolveEngineVerifiedIdentity`](../../../packages/client-sdk/src/engine-workflows/auth/engineIdentityLinks.ts)
returns the signed-in user's own keys or an existing peer pin only when its
provenance is `link` or `self`, without an identity-endpoint lookup (`null` for
`observed` or unknown users). In rust-engine mode, these workflows from
`@tearleads/client-sdk/engine-workflows` are the active peer-link surface:
`tearleads.userIdentities.verifyLink` is retired, and
`tearleads.userIdentities.{createLinkFor,resolveVerified}` return `null` for
anyone other than the signed-in user. The admission paths build on them:

- Contacts: Add by Identity Link verifies the link first. Import Into Contacts
  (a roster user's ID sent to Contacts) imports only a link-verified user and
  otherwise opens the identity-link form.
- Roster: Add by Identity Link verifies the link, then adds the user to the
  [Members group](../../glossary/principals.md#organization-members-group).
- Groups: the add-member field takes an identity link, or a roster user that a
  link already verified or a [roster chain](#roster-vouching) authenticates.
  An active directory row selects a candidate; it is not identity evidence.
  New or disabled Members enrollment still requires a direct `self`/`link` pin.
- Explorer: Share with Peer verifies the other pane's published identity link
  when available; otherwise the SDK requires roster-chain admission. A
  folder's New Share to a User accepts either path for read, write, or admin
  access.
- Org Manager: opening a roster user without a profile document creates one
  only for a link-verified user; otherwise it asks for their identity link.

Importing the current user's verified identity targets
[canonical personal Me](../../../packages/app/src/document-types/contact/README.md#personal-me-identity),
not a distinct roster profile or arbitrary same-user contact. The greenfield
contract has no legacy self-contact adoption or automatic history migration.
Peer-contact import remains idempotent within its address book; neither path
turns an identity pin into authority to purge another document.

The SDK enforces the same rule below the app. `organizations.addUserToGroup`
and a container store's `shareWithUser` throw
[`UnverifiedUserIdentityError`](../../../packages/client-sdk/src/data/trustedUserIdentity/admission.ts)
(code `user_identity_unverified`) for a target whose pin is missing or only
`observed`, unless the signed Members chain authenticates the target. Chain
verification may fetch evidence but must finish before the mutation. The demo's
dual panes publish each pane's identity link and verify the peer's if available.

A group commit builds on the newest Members policy and enrolls a target who is
not in it. As another admin may just have removed them,
[the engine](../../../packages/core/crates/tearleads-engine/src/admin/group_commit_enrolment.rs)
enrolls only an identity that this device holds a `self`/`link` pin of, and
nobody whom it still lists as an active member. A former member comes back only
through Members itself, once listed as disabled. Otherwise it sends nothing and
returns the retryable [`MembersChanged`](../../../packages/core/crates/tearleads-engine/src/sync/transport/error.rs),
no demand for another identity link, and reads the list again.

Admission is not head-bound: it authenticates the recipient against the Members
head current when it runs, and no write or retry rechecks that head. The engine
runs it itself, before it reads the devices of whoever gets a folder or joins.

The v1 URL is `/app/contacts/import/<token>`. The token is unpadded canonical
base64url of the UTF-8 JSON array `[1, identityTrustDomain, userId, fingerprint]`.
The fingerprint is lowercase SHA-256 of this UTF-8 `JSON.stringify` result:

```ts
JSON.stringify([
  "tearleads.identity-link.v1", identityTrustDomain, userId,
  "ML-DSA-87", signingPublicKey, "ML-KEM-1024", encapsulationPublicKey
])
```

Public keys use canonical base64. JSON tuple order is fixed. The token carries
the canonical API base URL with its base path; both the engine and
`userIdentities.createLink` hash and compare under its canonical origin.
The web destination is only a launch location: verification uses the configured
API and never switches servers. Algorithm changes require a new link format.

Contacts and Roster accept identity links for manual onboarding (Add by
Identity Link), and a group's add-member field accepts a pasted link for a user
who is not in the roster. The Contacts route retains the token through unlock,
registration, and sign-in; importing requires an explicit Verify and Add
action. Contacts (on your own entry and the compact list), Identity Manager,
and Org Manager expose Copy identity link. Native hosts use the corresponding
production or staging web app; custom deployments may configure
`AppHostConfig.identityLinkWebUrl`, which sharing requires on a native host
with another API. Opening a received link works without it.

A link authenticates the exact identity bundle provided by its owner. It cannot
rotate an existing verified (`link` or `self`) pin; conflicting keys against a
verified pin remain a hard failure (while a verified link supersedes a
conflicting unverified `observed` pin). This format does not prove currentness,
revocation, or policy freshness; Option A
[transparency](../../keying-design/transparency-adr.md)
([#3771](https://github.com/a2f0/tearleads/issues/3771)) bounds rollback and
split-view via witnessed logs while leaving inline currentness open.
Link-verification errors are shown to the user; a mismatched supplied link alone
is not attributed as a server security incident.

## Signed Member Identity Commitments

Every group and organization projection, including genesis, requires a
lowercase 64-character SHA-256 `identityBundleFingerprint` for each member.
It is the complete [identity-link tuple](#identity-links), computed by the
shared [bundle fingerprint helper](../../../packages/crypto/src/identity/userIdentityBundle.ts),
not a signing-key-only or encapsulation-key-only hash.

The
[projection encoder](../../../packages/crypto/src/principalState/principalState.ts)
hashes `userId`, `role`, and `identityBundleFingerprint` into the signed
`projectionRoot`. `membershipRoot` remains an ID-set commitment;
`memberEnvelopesRoot` still commits the encryption envelopes. The
[transition verifier](../../../packages/crypto/src/keying/principalPolicy/principalPolicyTransition.ts)
rejects a changed bundle for any continuing member, even if their role or the
principal's own key epoch changes. This does not introduce identity rotation.

The API [recomputes commitments](../../../packages/api/src/workflows/principals/principalIdentityBundles.ts)
from registered public keys in its configured trust domain and checks envelope
key fingerprints. The Rust core
[checks commitments](../../../packages/core/crates/tearleads-core/src/keying/principal/policy/verify.rs)
against resolved identity bundles during policy verification. These structural
checks do not themselves authenticate an `observed` identity; admission still
needs an independent anchor or the chain below.

Before the Rust engine wraps a new group or organization key,
[`check_member`](../../../packages/core/crates/tearleads-engine/src/sync/trust/recipient_checkpoints.rs)
compares each recipient with their entry in the policy that carries the key: the
device chain that the key goes to must be one that this install has verified from
a pinned root, and that root must hash to the entry's `identityBundleFingerprint`.
The comparison is inside the function that wraps the key, so it covers group
changes, directory successors, and automatic rotations alike. Signers load the
pins with `RecipientCheckpoints::load_with_identities_for_org` (or
`load_with_identities` for global pins only); a signer that loaded only
the checkpoints is refused rather than left unchecked.

Structural verification can use the gateway's scoped
`withPinnedIdentities(ids, verify, { publish })` capability. It reads existing
immutable pins in one transaction, chunking SQL within the bind budget, and
revalidates their key material and fingerprints before checking every
projection commitment. A member without a pin is compared using the identity
endpoint's validated candidate, held in memory. The gateway pins those
candidates as `observed` only when `verify` succeeds and the caller set
`publish`, which it does only after the projection's signed state verified.
Signer collection resolves signers and checks commitments in one such scope
before signatures, so it never publishes: a forged projection, a refused
member, or a refused signer (for example one whose served encapsulation key
contradicts its committed bundle) leaves no pin to block the corrected retry
or the honest identity link. The external-authority refusal classifier
likewise resolves signers without pinning them. Every successful verification
of a collected bundle then pins its signers and committed members, rechecking
each signer's signed fingerprint and committed bundle, and a later substituted
answer conflicts with the verified pin instead of becoming one. Each
publication also runs the calling operation's own lifetime check inside every
pin's write transaction, so a cancelled recovery pins nothing. A refused
scope's answers are evicted from the endpoint cache. An answer a scope
accepted but did not publish stays pending, because the caller's signature
check may still refuse it: only a publishing scope in the same trust store,
account and generation takes it, rechecking it, so publication reads no
endpoint again, while ordinary resolution, identity links and unpublished
scopes first discard it and read the endpoint again, so a corrected retry
sees the correction. A history page
pins nothing, because a page is not yet proven to reach the expected head: a
forged but self-consistent prefix would otherwise pin a substituted identity
that blocks the corrected history. The chain verifier records each accepted
state's signer with the bundle its predecessor committed (a founder with no
predecessor, with the bundle its own signed projection commits) in its sealed
progress, and the finished history returns them; recovery publishes them only
after the whole chain reaches its head. A departed signer that appears in no
selected projection is therefore still pinned, including by a recovery
resumed from progress an earlier run saved. History verification revision 4
makes progress and prefixes saved before these bindings replay rather than
resume. A scope
publishes all of its staged first sights in one write transaction, so a
conflict or cancellation on any of them pins none. Each page's first signer
is authorized only
by user ID against the last accepted state, and a member that state's
successor removes is not rechecked for continuity, so signer collection
requires every signer whose state links to a known predecessor to resolve to
the identity bundle that predecessor's signed projection committed; the chain
verifier's sealed progress carries the last accepted projection across pages
and resumes. Public and private
history selections recheck every projection they return, from fresh pages and
restored prefixes alike, and publish there: a restored prefix reads no page,
so a member substituted after it was verified cannot act under its cached
membership. Cached and freshly verified keying policies likewise recheck
their history's projections, not only the current one. A resolver wrapper,
such as the projection key cache, must forward `withPinnedIdentities`:
without it, a check before signatures falls back to ordinary resolution and
pins an unsigned member on first sight. The current user
always rechecks authoritative local keys. Database, account, or
runtime-generation changes invalidate the operation. The callback's resolver
is not a persistent cache.
Ordinary resolution, including access-event and document-writer signer
lookups, still fetches and compares candidates with durable pins. Inside a
scope, an existing pin is used as stored, so a conflicting served answer cannot
replace it. Neither path promotes an `observed` pin to an admission anchor.

This is a [reset-only format change](../operations/greenfield-reset.md#identity-bound-principal-format),
not a migration or fingerprint backfill. Accepting it does not authorize
resetting a deployed environment.

## Roster Vouching

The [recipient-admission gate](../../../packages/core/crates/tearleads-engine/src/admin/roster_vouching.rs)
first accepts a direct `self`/`link` pin. Otherwise it asks the
[Members-chain verifier](../../../packages/core/crates/tearleads-engine/src/admin/roster_vouching.rs)
to authenticate the target's full bundle. Without a pin, it checks the
identity endpoint's answer staged in memory, and pins it as `observed` only
once the chain authenticates that exact bundle, so a substituted answer leaves
no pin and a corrected retry or the honest link still succeeds. A historical
signer the chain needs but this device never pinned, such as a departed admin
seen only in older Members states, is staged the same way: its answer is
checked against its committed Members bundle and pinned only with the vouched
recipient. The verifier
checks:

1. The verified current Members projection must contain the target's exact
   bundle commitment, and its envelope must name the pinned encapsulation key.
2. Walk verified history back to the start of the target's current, unbroken
   membership. That state must commit the same bundle and be signed by someone
   else. Its served envelopes must match the signed root and member set, with
   the target's pinned encryption-key fingerprint.
3. Bind that signer's signed fingerprint and any committed member bundle to
   their pin. A `self`/`link` signer is an anchor, even without Members history.
   Otherwise find the signer's most recent membership segment strictly before
   the state they signed and authenticate its admitting signer in turn. A
   signer who has since departed can still vouch for an earlier admission.
4. Require the chain to reach an independent anchor. Cycles, self-admission,
   missing evidence, and exhausted bounds cannot authorize a recipient.
   Conflicting bundle commitments or signer fingerprints fail verification;
   roster vouching never replaces a stored pin to trust another bundle.

The [history reader](../../../packages/core/crates/tearleads-engine/src/admin/roster_vouching_history.rs)
shares one backward page scan across the chain: at most 64 pages, each with at
most 32 entries. The chain verifier visits at most 64 distinct non-anchor
identities. These are local admission bounds, not a guarantee of total network
requests or that every valid historical chain fits. Missing or out-of-bounds
evidence calls for a direct identity link, never an override of conflicting pins.

The result permits group adds and read, write, and admin shares for existing
Members. New or disabled Members enrollment still requires the adding device's
direct `self`/`link` pin. Vouching does not persist chain provenance or raise an
`observed` pin: `resolveEngineVerifiedIdentity` and
`createEngineIdentityLinkForUser` remain direct-pin-only and return `null` for
a chain-admitted user without such a pin.

This is transitive trust in administrators, including their mistakes or
malice. An authenticated admin can vouch for a false identity, and later
admins can extend that trust; valid signatures do not prove that each admin
checked the right person. An observed-only chain with no independent anchor
cannot establish trust. No anchor-exchange workflow, cold-start rollback
protection, or fork-consistency guarantee is added: a device that has not seen
a removal may still accept an older, internally valid roster.
