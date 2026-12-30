# Security Guarantees: Overview

Part of the [security guarantees](../security-guarantees.md).

## Short Answer

Given an honest, uncompromised client, the system can detect forged or tampered
signed group and organization
[policy state](../glossary/principals.md#principal-policy-state) when the signer
identity key is authentic and the client receives the referenced policy bundle.

The system does not provide a universal guarantee that an honest client can
detect every compromised-server behavior. A compromised server can still deny
service, omit state, replay older valid state when the client has no
[checkpoint](../glossary/sync.md#checkpoint), show split views to different clients
without gossip or witnessing, or substitute identity keys on first contact
without an independent anchor or an authenticated
[Members chain](../developer/client-sdk/trusted-user-identity.md#roster-vouching).

The confidentiality boundary is:

- The server cannot decrypt encrypted content without recipient private keys
  or unwrapped [DEKs](../glossary/keys.md#dek).
- The server cannot forge a valid signed group or organization policy state
  unless it controls an authorized policy signer key, can substitute the signer
  identity key trusted by the client, or can make the client accept invalid
  policy state.
- The server cannot make an honest client accept object grants or recipient
  targets that are not justified by signed
  [access manifests](../glossary/access.md#access-manifest) and verified
  [principal](../glossary/principals.md#principal) policy [heads](../glossary/sync.md#head).

## Threat Model

The security properties assume:

- The client code is honest and runs the implemented validation paths.
- User signing and encapsulation private keys are not compromised.
- Cryptographic primitives hold.
- Clients do not intentionally ignore policy validation failures.
- Server-side API and database code may be malicious, compromised, stale, or
  inconsistent.

The properties are relative to the authenticity of registered [user identity
keys](../developer/client-sdk/trusted-user-identity.md). The client fetches each
complete user identity through one strict gateway, checks both key fingerprints,
and durably [pins](../glossary/principals.md#identity-pin) the exact bundle:
verified pins (`self` and `link`) globally by
[trust domain](../glossary/principals.md#identity-trust-domain) and `userId`,
and online `observed` pins per `(trust domain, organizationId, userId)` (global
`observed` rows remain from restored backups, pre-upgrade installs, or lookups
without an organization ID). The reverse signing-fingerprint-to-user binding is
unique within each scope and checked in the same durable transaction. A new
session without restored acknowledgments cannot bind a known signing identity to
a different user. Verified (`self`/`link`) pins never change and later
substitutions hard-fail, while `observed` pins reject conflicting `observed`
answers but are superseded by a verified `link` or `self` pin; policy
verification also checks the signing fingerprint in signed state. Verifying
signed state pins a referenced user on first sight (`observed`). An
independently exchanged [identity link](../glossary/principals.md#identity-link)
(`link`) or the device's own keys (`self`) are admission anchors. Existing
Members may also receive group membership and read, write, or admin shares
through signed Members history that commits their complete identity bundle and
reaches such an anchor. New or disabled Members enrollment, contacts, and
roster-profile creation still require direct `self`/`link` trust. Chain
admission trusts the assertions of every vouching admin, including careless or
malicious ones; it does not upgrade pin provenance. Neither mechanism proves
global currentness.

## Root And System Destinations

Directory listing fields cannot establish a Trash, Contacts, or root role.
The SDK verifies the [container](../glossary/access.md#container) projection before
adopting those destinations, then takes the slot and parent edge from its signed
manifest. Local pre-login content merges only into the session's root id in the
expected [organization](../glossary/principals.md#organization), and only if
that root's epoch-1 `container.create` was signed by the session user (the login
response naming it is unsigned; every acknowledged organization was created by
the user). That creator check holds at the reconciliation boundary itself, from
the role remote hydration verified and cached (a local refresh never fetches; an
uncached role leaves the merge pending), so a root this device hydrated earlier
as another user's shared container is refused as a `signer_mismatch` incident and
never merged, whichever path reaches it. The same check decides where new
documents go: the signer must also be the identity this device pinned from its
own keys, and until it holds they stay in a local root. A later login or renewal
that names a different root id is recorded as an incident and changes nothing.
What was written in the local root is sent without a question only if nobody
but the user can read the root it merges into: every grant on its signed path
names the user, or a group whose verified member list, as this device holds it,
names nobody else. Otherwise it waits for the user's consent. The same holds for
the local Contacts folder.
The root of an organization founded by somebody else is taken from the first
projection that verifies, and then kept. The default organization is not bound,
since a purged personal one is legitimately replaced. But it has to be a personal
one: its ID is derived from its root folder's ID, and the IDs of other
organizations are random. So a login cannot name a shared organization that the
user founded, although the user signed that root too. Only a root administrator
may create a signed system slot. Additional grantees are allowed: sharing a
legitimate Trash must not disable deletion. A create acknowledgement persists
the client-signed slot and refuses a differing echo. Every member derives the
Trash slot from the organization ID. For a shared organization, deletion
requires a direct child of its data root with that signed slot. The SDK verifies
the parent in the signed path even when a direct grant leaves it out of
Explorer. Folder names cannot redirect deletion. The server can also identify
each organization's Trash from its slot.

Every folder's metadata document id comes from its signed manifest, never from
the listing. A held folder keeps its organization and metadata document unless
the session user's own signed `container.create` re-homed it; post-purge
recovery derives fresh replacement container and document ids so re-invited
members receive recreated folders as fresh shares instead of rebinding held
copies ([billing purge recovery](../developer/billing/billing-purge-recovery.md)).
An organization a folder left is recorded and
never binds it again. Other conflicts are refused as incidents before pins or
role caching, keeping the row, queued edits and checkpoints; an unbound folder
binds only to its own user's create. Transactions recheck the durable binding.

## Recovery Key Disclosure

The recovery QR (in Identity Manager), like the printed recovery key, contains
the plaintext recovery phrase; the Pair Device system tray app instead uses
mutually authenticated public-key device pairing so paired installs hold only
their own device keys and never receive root private keys or the recovery
phrase. Removed installs never silently fall back to root-key sign-in and
require explicit cold recovery (which enrolls a fresh device and discards the
root private keys) or re-pairing. The recovery QR is generated and decoded
locally, with the same acknowledgement as revealing the phrase. In Identity
Manager, scanning stages a validated phrase for the existing restore/login
flow. During onboarding, a device with no identity has nothing a restore could
replace, so a validated scan restores at once, from the first valid recovery QR
the live camera reads, and the phrase is never shown in a field. Validation
proves the phrase's format and checksum, not its ownership; users must scan
their own backup, since restoring another person's QR selects that person's
identity, and onboarding offers no chance to review the phrase first. Revealed
keys are hidden and staged restore phrases are cleared on page hiding or
backgrounding, but this cannot prevent screenshots or photographs. Every
platform, native shells included, scans live camera frames in memory: each
frame's pixel copy is zeroed after decoding, the scratch canvas is released
when the scan stops, and no photo or temporary file is written. Any retained
image of the QR grants the same identity access as the recovery phrase itself.

## Document Decrypt Verdicts Do Not Depend On The Reader's Key

Each document content-key epoch has one
[content-key commitment](../glossary/keys.md#content-key-commitment), stored by
the API when the epoch opens, and every update's signed envelope names the
commitment of the key it was encrypted under. The API refuses an update or a
bundle whose commitment is not its epoch's. A reader judges an update only under
a key that matches the commitment, and only after the update matches its signed
header and ciphertext hash. Under that key an AES-GCM or plaintext-hash failure
is a [void update](../glossary/content.md#void-update), which every reader
holding the committed key reaches alike. A reader holding any other key, or
whose own runtime fails, records no verdict and keeps the update for a later
pass. A server that edits an envelope's commitment fails the signed ciphertext
hash, so it can withhold an update from a reader but never make one void.
[`ContentKeyCommitment.tla`](../../formal/tla/document-sync/ContentKeyCommitment.tla)
model checks that recorded verdicts depend only on the update.

## Protocol Handshake

The access and policy handshake has these layers:

1. [User
   registration](../principals/container-dek-onboarding.md#registration-flow)
   stores the user's root signing and recovery encapsulation keys, genesis
   [user device state](../developer/user-device-state.md)
   (`initialUserDeviceState`, carrying the genesis device keys and epoch-1 user
   encryption key), personal organization,
   [reserved `Admins`
   group](../glossary/principals.md#organization-admins-group), [reserved
   `Members` group](../glossary/principals.md#organization-members-group), [root
   container](../glossary/access.md#root-container), root metadata state,
   optional roster-profile bootstrap material, and initial signed principal
   policies inside one registration transaction.
2. The initial `Admins` policy must project the registering user as the sole
   admin. The initial `Members` policy must project the registering user as an
   admin. The initial organization policy must be version `1`, must target the
   new organization, must be signed by the registering user, must project only
   the registering user as admin, and its version-2 authority descriptor must
   commit the exact initial `Admins` and `Members` policy heads.
3. Later group and organization policy states are signed principal states. The
   server verifies the signature, state hash, projection and envelope roots,
   encrypted payload hash, member count, previous-state link, and admin-signer
   rule before storage.
4. The signed state commits the exact
   [direct-member envelope](../glossary/keys.md#member-envelope) set. State, payload,
   projection, and envelopes are accepted atomically; the API rejects missing,
   extra, altered, or fingerprint-mismatched envelopes.
5. Access changes are represented as signed
   [access events](../glossary/access.md#access-event) and derived access manifests.
   Manifests bind the object, organization, [epoch](../glossary/keys.md#epoch),
   predecessor hash, event hash, structural hash, grant root, referenced
   principal heads, referenced user device heads, and
   [key-target hash](../glossary/keys.md#target-hash).
6. Clients verify [historical policy proofs](../principals/projection-policy-evidence.md),
   including retained membership/grant metadata for authorized object readers,
   and fetch and cache verified full current policies for key unwrapping.
7. App clients unwrap group or organization addressed object envelopes only
   through verified cached principal policies, valid member envelopes, and signed
   access manifests.
8. Writes commit to the verified access manifest hash and derived recipient
   target hash so stale or forged access views fail verification.
9. Clients persist exact full-bundle identity pins, monotonic checkpoints for
   principal policy heads and access manifest heads, and (when configured with
   a tier trust manifest) `logId`-keyed transparency log pins enforced
   fail-closed via witnessed RFC 9162 inclusion and consistency proofs
   ([transparency ADR](../keying-design/transparency-adr.md)).
10. Terminal trust-boundary verification failures are appended to a local
    security-incident ledger before the workflow rethrows them. The ledger is not
    part of remote-state reset and contains typed codes and object references, not
    exception text or decrypted data.
