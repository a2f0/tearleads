# Security Guarantees: Identity And Policy

Part of [security properties](./properties.md) in the
[security guarantees](../security-guarantees.md).

## Principal Policy Integrity

A [principal signature](../protocol-specification/tlp-02-identity-and-policy.md#principal-policy-protocol)
binds its type/id, version and predecessor, key epoch and encapsulation key,
membership/projection/envelope roots, encrypted payload hash, member count,
signer identity, and timestamp. The server validates this before storage; API
authorization consumers and clients revalidate complete chains before use.

- [Projection rows](../glossary/sync.md#projection-row) are not authority by
  themselves: changing them without a matching signed state causes rejection.
- Every principal-state write, including group creation and provisioning,
  re-verifies the stored chain from rows inside the storing transaction before
  commit.

## Login Challenges Name The API

A [login signature](../protocol-specification/tlp-02-identity-and-policy.md#identity-and-session-handshake)
covers the challenge, the signing-key fingerprint, and the API's canonical
origin. The API checks it against its configured `API_PUBLIC_ORIGIN`, which
production requires as a bare `https` origin, so a challenge relayed by a
malicious API was signed for the relay's origin and never verifies. Outside
production, an unset origin falls back to each request's own origin from its
`Host` header (which a relay controls), and the API warns at startup.

## Signed Timestamps

Every signed `signedAt` is canonical `Date#toISOString()` form with a year in
1970–9999, the only range a `timestamp` column serves back verbatim (0001–0099
hit the two-digit-year pivot; expanded years are rejected). Shared readers
enforce this on both sides, and the API asserts inside the storing transaction
that the written row prints the exact submitted string, so an irreproducible
header never commits. Honest clients sign `Date.now()`, so no honest data is
refused; a failing header is a malformed request, not an unauthorized signer.

## Admin-Signer Authorization

Every signed principal-state header includes `externalAuthority` under the
current signed state contract:

- **Direct authorization (`externalAuthority: null`):** Used when the signer
  is authorized directly by the initial or preceding projection. Organization
  and reserved `Admins` states cannot cite external authority.
- **External authorization (non-null `externalAuthority`):** An externally
  authorized organization-group state commits the exact reserved `Admins`
  policy head. The API accepts only its current exact head and a direct `admin`
  signer.
- **Historical verification rules:** Verification resolves every non-null
  citation to that exact `Admins` history entry and tests its projection rather
  than unioning historical admins. Successors may cite historical heads after
  `Admins` advances, but citations cannot roll back within a chain and policies
  must descend from local checkpoints. Clients refuse only what an honest
  server cannot produce, so accepting honest history never depends on another
  device's cache or write.
- **Authoritative group selection:** The signed organization descriptor selects
  `Admins`; display and read-model projections never authorize policy or
  keying. Root and metadata repairs use verified grants. Sync reads that
  descriptor before it accepts a group that cites an authority, and refuses a
  citation of any other group or of a newer `Admins` head than it names. The
  first state of such a group cites `Admins` or is the organization founder's.
  The app's own reads of a group take `Admins` and the group's state from the
  descriptor too: a state that the server lists only has to be in that history.
  The roster check refuses a `Members` group that the descriptor does not name,
  and a `Members` history without the state that it names. On a device that has
  no policy of the organization yet, nothing but the signatures in it vouches for
  the descriptor itself.
- **Stored false policies:** Earlier app versions let the server's list say
  which group is `Admins` when the app loaded a group, so a device may have
  stored a policy that an admin of another group signed. The app refuses such a
  group when it loads it and records one incident for it. A backup leaves the
  policy out, and its checkpoint in the file refuses nothing, but the device
  keeps its own. So only a new local database ends this.
- **Policies in a backup:** A restore takes no policy from the file, whoever
  wrote it. The device reads them from the server again, checks their signatures
  and compares them with its own checkpoints before it gives anybody a key. The
  checkpoints in the file [refuse
  nothing](../backup-and-restore.md#how-far-the-server-had-got), so a new device
  that restores a file can be shown an older policy.
- **Waiting work in a backup:** This device signs what it sends, so a restore drops
  the moves and links that wait in the file. What it keeps is new, and never moves
  a folder or note that the server already has. The file cannot choose the key of
  an upload, or add an attachment that only this device has: see [what waits in
  the file](../backup-and-restore.md#what-waits-in-the-file). Nor can it change
  these rules by how it defines its tables, as only its rows are taken over.

> **Compromised-server residual:** A removed admin colluding with a compromised
> server can append using historical authority until a current admin's
> successor cites newer authority (which is final for clients that observed
> that advance). The API requires current authority at commit; proving
> currentness without a trusted server remains open inline under Option A
> witnessing and requires Option B org-scoped semantic witnesses or gossip
> ([transparency ADR](../keying-design/transparency-adr.md#guarantees-and-non-overclaiming-boundaries)).

## Principal Payload And Projection Binding

Signed principal states commit to their associated payloads, projections,
envelopes, and grants through exact hash roots; local startup also validates
the required principal-policy columns before using cached policies:

| Signed Field | Committed Data & Verification Rule |
| --- | --- |
| `projectionRoot` | Each member's user ID, role, and required `identityBundleFingerprint` (complete [identity-link bundle commitment](../developer/client-sdk/trusted-user-identity.md#signed-member-identity-commitments)). Must match the supplied projection; continuing members cannot change that bundle. |
| `membershipRoot` | Canonical ID-set commitment for members. |
| `memberCount` | Must equal the supplied projection length. |
| `memberEnvelopesRoot` | Must match the canonical exact direct-member envelope set. |
| `payloadCiphertextHash` | Must match the supplied encrypted payload bytes. |
| `grantRoot` & `grantCount` | Complete canonical set of `{containerId, accessLevel}` grants for that principal, part of signed state hashes. Current and historical policy bundle entries carry these grant projections, and both client and API recompute the commitment before accepting them. |

[Document](../glossary/content.md#document) and attachment events also sign
their full authorization paths, deduplicated. Verification rebuilds paths by
parent id from those citations, never from creation-time pins. Missing
ancestors or two heads of one container are rejected, and runtime readers
verify every signature, hash, and cited path.

### Encrypted Group Names And Organization Metadata Root

- **Custom group names:** Encrypted inside signed policy payloads with
  AES-256-GCM and a domain-separated key derived from the organization metadata
  [container KEK](../glossary/keys.md#container-kek), authenticating group,
  organization, container, and key epoch. All organization members can read
  every group's name, and the verified
  [historical keyring](../glossary/keys.md#container-kek-keyring) preserves
  readability after [rotation](../glossary/keys.md#rotate). The API has no
  group or organization name columns (organization names live in encrypted
  profiles) and refuses names citing other keys. A name that fails to decrypt
  is left blank and skipped for uniqueness without failing the directory.
- **Organization metadata root:** Holds only `Admins`/`admin` and
  `Members`/`read` grants. Both signed group indexes bind its ID, and creation
  verifies its current projection and checkpoint. It never inherits
  personal-root shares or depends on personal-root rotations; `Members`
  rotations update its own KEK while historical names remain readable through
  its authenticated keyring.
- **Reserved group labels:** `Admins` and `Members` labels are client
  constants. Their random group IDs and roles are authenticated by the signed
  organization descriptor (never by server-provided display names), while their
  roles and memberships remain visible to the service.
- **Display-cache isolation:** Before displaying or acting on a name, clients
  verify the group's signed directory binding and decrypt its metadata;
  creation checks name uniqueness against that directory. Membership and grant
  successors retain the ciphertext, and local decrypted display caches never
  enter API requests.

### Client Re-Verification Before Caching

The app repeats these checks on every fetched policy bundle. A bundle with a
tampered projection, payload, state hash, chain link, signer, or checkpoint
raises a typed terminal verification error: it is neither cached nor used for
decryption, and the policy-warming or recovery workflow that received it aborts
instead of reporting success.

## Local Security-Incident Detection

The client records typed keying-verification failures from document sync,
container reconciliation,
[managed-principal](../glossary/principals.md#managed-principal) operations,
the trusted-user identity gateway, and transparency rollback/equivocation
verification before re-throwing the original terminal error:

- An exact error object is recorded only once even if it crosses several
  instrumented boundaries, and a throwing host callback or subscriber cannot
  replace the verification failure.
- Ordinary network and local-database availability failures remain retryable
  operational errors and are not labeled as tampering.
- Recording continues across local identity changes. When an identity's scope
  ends, incidents still waiting for its database are dropped, and until another
  database opens, a late report from that identity's work is written only to a
  database already open, never held for the next one. Work the previous
  identity started can still report into the next identity's ledger once that
  ledger is open.
- An incident proves that received or stored material failed a local
  verification rule; it does not by itself prove the server was malicious,
  since corruption and implementation defects produce the same signal.
- Incident identities hash the evidence set in UTF-16 code-unit key order, so
  the same evidence yields one id on every device and locale and repeat
  observations merge; backup restore recomputes that identity and rejects
  non-canonical text.

## Member Envelope Binding

The signed `memberEnvelopesRoot` commits each direct member's identity,
`userDeviceStateHash`, `userKeyEpoch`, recipient fingerprint, KEM ciphertext,
and wrapped key. The signed state binds the root and key epoch; verification
checks the envelope bundle's state hash and epoch. Principal signatures and
hashes bind `tearleads.principal-state`, exact ML-KEM-1024/AES-GCM formats are
enforced, and state, payload, projection, and envelopes commit atomically so
the server cannot wrap without the principal key.

## Revocation Depends On Principal Key Rotation

`keyEpoch` and the principal key fingerprint are signed and participate in
object references to group policy state, so clients detect mismatches between
an object reference and the policy/key epoch used to decrypt it.

- **Groups:** Validation records and checks key epochs, but membership removal
  only protects subsequent object envelopes when the principal key rotates. If
  a removed member previously learned the old principal secret key and a later
  state keeps that key, the member can still decrypt later envelopes addressed
  to it; strong post-removal confidentiality requires publishing a successor
  policy state with a fresh principal key epoch and fresh member envelopes for
  remaining members.
- **Organization directory key exception:** The organization directory key
  encrypts no data — the organization payload is a plain signed descriptor and
  container grants target only groups or users, so nothing wraps to an
  organization key except the admin envelopes of that key. A directory write
  (group create, group policy commit, group delete) therefore keeps the key,
  epoch, and envelopes while the `Admins` projection is unchanged, wraps it
  only for added admins, and rotates on any removal, which verifiers enforce
  ([model](../../formal/tla/container-keying/OrganizationDirectoryKey.md)).
  Reusing the key (or rotating back to an old one) has no confidentiality
  consequence; any future feature encrypting to it must first restore rotation
  on every write or a no-reuse rule.

## Managed Grants Fail Closed

Group [container grants](../glossary/access.md#grant) require an active signed
group state. If a managed principal grant cannot be resolved to one, recipient
resolution fails rather than degrading to unsigned expanded users, so unsigned
group rows cannot create crypto recipients. Organization policies commit
authority, not container grants.
