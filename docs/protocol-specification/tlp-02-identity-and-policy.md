# TLP-02: Identity, Sessions & Principal Policy

Part of the [protocol specification](../protocol-specification.md)
(`draft-tearleads-protocol-00`). Normative keywords follow `TLP-01`
([tlp-01-foundations.md](./tlp-01-foundations.md#status-and-normative-conventions)).

## Identity And Session Handshake

### Registration Bootstrap (`TLP-02-R01` – `TLP-02-R03`)

Registration is a
[bootstrap protocol](../principals/container-dek-onboarding.md#registration-flow),
not only an account create call.

![The device builds and signs the genesis user device state, policies, root container, root metadata document, and organization containers; one POST /auth/register commits them in a single transaction; the device then pins the identity, persists the enrollment and state, and signs in.](../diagrams/registration-bootstrap.svg)

`POST /auth/register` **MUST** submit:

- `acceptedLegalTermsVersion`, the current Privacy Policy and Terms of Service
  revision agreed to at registration;
- `userId`, `organizationId`, and `rootContainerId`;
- signing and encapsulation public keys in canonical padded base64 (`TLP-01-R04`);
- `initialUserDeviceState`, the root-signed version-1 genesis
  [user device state](../developer/user-device-state.md) carrying the genesis
  device's public keys, epoch-1 user encryption key, and wrapped epoch envelopes;
- the initial reserved
  [`Admins` group](../glossary/principals.md#organization-admins-group) policy
  and direct [member envelope](../glossary/keys.md#member-envelope) wrapped to
  the epoch-1 user encryption key;
- the initial reserved
  [`Members` group](../glossary/principals.md#organization-members-group) policy
  holding the registering user;
- the initial signed [organization](../glossary/principals.md#organization)
  policy state and direct member envelope;
- signed create requests for the [root container](../glossary/access.md#root-container),
  its metadata document, and the organization metadata container;
- optional create requests for the organization profile document, the
  roster-profile container and document, and initial system containers.

- **`TLP-02-R01` (Atomic genesis invariants):** The API **MUST** validate user
  key fingerprints and `initialUserDeviceState`, lock the root and genesis
  device signing keys, and commit the user, `user_device_states`, `user_devices`,
  organization, reserved groups, initial principal policies, containers, KEK
  state, and metadata/profile documents in one transaction before returning a
  login challenge. The initial `Admins` policy **MUST** project the registering
  user as sole admin; `Members` **MUST** project the registering user as admin;
  the initial organization policy **MUST** be version `1`, key epoch `1`,
  signed by the registering user, projecting only the registering user as
  admin, with a version-2 authority descriptor committing the exact initial
  heads of both reserved groups.
- **`TLP-02-R02` (Hash-verified bootstrap seeding):** Registration returns each
  created container and document head acknowledged by hash
  ([`TLP-03`](./tlp-03-container-access.md#acknowledgements-and-conflict-codes)).
  Clients **MUST** verify every acknowledged hash against their signed request
  before pinning a local [checkpoint](../glossary/sync.md#checkpoint).
  Those checkpoints prove the listed roster and profile heads, and founding policy
  heads seed the [saved policy
  histories](../developer/principals/principal-history-recovery.md#what-is-saved),
  avoiding redundant initial fetches. Matching epoch-1 creates seed immutable
  destination roles (creator, metadata document, system slot, fixed parent, path
  root); seeded roles **MUST NOT** authorize anything and their reuse **MUST**
  still recheck the session-root creator, a mismatch **MUST** seed nothing
  (forcing online verification), and a container's writer projection is read on
  first write. Creating an additional organization follows the same rule.
- **`TLP-02-R03` (Reserved authority groups):** `organizations.adminGroupId` is
  the reserved org-admin authority and `organizations.memberGroupId` is the
  reserved [org-membership](../principals/organization-memberships.md)
  authority driving active roster state (disabled
  [roster rows](../glossary/principals.md#organization-roster-entry) may remain
  visible without access). The organization principal policy remains signed
  principal state, not the product role source for org-manager. For the full
  role and key-custody permission matrices, see
  [permissions.md](../permissions.md#organization-roles).

### Challenge-Response, Sessions, And Device Signers (`TLP-02-R04` – `TLP-02-R06`)

Authentication uses origin-bound challenge signing
([`challenge.ts`](../../packages/crypto/src/identity/challenge.ts)):

1. `POST /auth/challenge` stores a single-use 32-byte (64-hex) challenge (60 s
   TTL) for a registered signing-key fingerprint.
2. `POST /auth/verify` verifies the canonical padded base64
   [ML-DSA-87](../cipher-suites.md#ml-dsa-87-signatures) signature over the
   canonical domain frame (`domain: "tearleads.auth.challenge.v2"`,
   `payload: {apiOrigin, challenge, fingerprint}`), then issues a session token
   and its first single-use 60-second websocket ticket (later connects call
   `POST /auth/ws-ticket`).
3. `GET /auth/sessions`, `DELETE /auth/sessions/:sessionId`, and
   `POST /auth/logout` manage authenticated session tokens.
4. Authenticated mutation routes **MUST** require the session user to equal the
   signer embedded in signed access events or write headers, and the signing
   key to be that user's root signing key or an active device's signing key.

- **`TLP-02-R04` (Device signers & pairing):** A sign-in key **MUST** be the
  identity's root signing key or an active device's signing key in the user's
  [device chain](../developer/user-device-state.md). Removing a device from the
  chain **MUST** end its sessions and refuse its key for sign-in, though the
  key that opened a session does not restrict which of that user's active keys
  may sign submissions. A device signing an access event, write header,
  principal policy state, leave request, or replacement authorization **MUST**
  cite `device:<deviceId>:<stateHash>`; the API accepts it only while the
  device is active and was active in that state. Additional seedless installs
  enroll via the five `/auth/device-pairing*` routes
  ([user-device-pairing.md](../developer/user-device-pairing.md)).
  `POST /organizations` **MUST** refuse bootstrap member envelopes targeting an
  older user encryption key epoch than the caller's device-chain head with
  `409 user_key_epoch_stale`. Creating, changing, or deleting a group **MUST**
  be refused with the same code if a new member envelope targets an older epoch
  than the head of that member's device chain. `userIds` names all such members
  of the policy that is refused. A request with several policies can be refused
  again for another one.
- **`TLP-02-R05` (Sign-in device-head checkpointing):** A `POST /auth/verify`
  that issues a session **MUST** report `userDeviceHead` (version and state
  hash, read in the same statement as the user and device); refusals (including
  `two_factor_required`) **MUST** report none. An enrolled install **MUST**
  compare `userDeviceHead` against its stored checkpoint: equal confirms
  enrollment without a read; higher triggers fetch-and-verify; same version
  with another hash **MUST** fail closed as a fork; lower triggers one re-read
  and **MUST** fail closed as a rollback if still behind.
- **`TLP-02-R06` (Transport vs. protocol authority):** Sessions authenticate
  only the transport caller. Signed access events, principal states, and write
  headers are the sole protocol proofs binding mutations and content records to
  cryptographic authority.

### Session And Read-Model Error Codes (`TLP-02-R07`)

Clients **MUST** trigger behavioral actions solely on exact HTTP status plus
normative error code, never by parsing `error` diagnostic text:

| Status & Code | Meaning | Normative Client Action |
| --- | --- | --- |
| `401 session_refresh_required` | Stored session missing, expired, invalid, or recorded organizations no longer match the roster (`TLP-02-R10`) | **MAY** renew session and replay a replayable request; uncoded `401` (missing/malformed bearer) is terminal |
| `403` / `404 organization_presentation_access_denied` | Organization read-model or data-usage access denial / missing org | **MAY** hide and purge requester's local presentation projection; uncoded/unknown failure **MUST** retain last-known-good data |
| `400 organization_read_model_cursor_invalid` | Opaque read-model cursor invalid on warm sync | **MAY** discard cursor and request a fresh snapshot (valid cursor ahead of head converges via `200` snapshot; others get delta); all other `400`/codes retain last-known-good |
| `409 user_key_epoch_stale` | Envelopes of an organization bootstrap or a group change target a superseded user key epoch; nothing was committed | Refresh the device chain, for a group change those of `userIds`, and rebuild request |

## Two-Factor Authentication And Organization Policy

An identity **MAY** enable a second factor under `/auth/two-factor`: a TOTP
authenticator (RFC 6238, SHA-1, six digits, 30-second steps, +/-1 step drift)
with ten single-use recovery codes.

- **`TLP-02-R08` (Root-key enrollment proof & server sealing):** Starting setup
  and enabling two-factor **MUST** verify a signature strictly under the user's
  root signing key (`users.signingPublicKey`, never a paired device key) over
  `tearleads.auth.two-factor-setup.v1` and `tearleads.auth.two-factor-enable.v1`
  ([`rootProof.ts`](../../packages/api/src/workflows/auth/twoFactor/rootProof.ts)).
  The server **MUST** seal the TOTP secret under a key derived from
  non-rotating `TWO_FACTOR_SECRET_KEY` (`userId` AAD) and store recovery codes
  only as user-bound HMAC-SHA-256 hashes. The server **MUST** refuse replayed
  TOTP steps and enforce lockout atomically in the verification statement.
- **`TLP-02-R09` (Sign-in enforcement & session revocation):** While enabled,
  `POST /auth/verify` **MUST** require `twoFactor` (TOTP/recovery code) or a
  valid `twoFactorDeviceToken` (30-day TTL, bound to user and enrollment).
  Enabling keeps the calling session and revokes all other sessions of that
  identity (with a post-sweep reread and activity-check guard against racing
  sign-ins); disabling revokes all sessions.
- **`TLP-02-R10` (Organization-required 2FA):** An organization administrator
  **MAY** require a second factor for a member via
  `PUT /organizations/:organizationId/roster/:userId/two-factor`. Each session
  records whether it passed 2FA and, if not, which organizations required one
  at issuance. Direct-access and sync routes for those organizations **MUST**
  refuse such sessions with `403 organization_two_factor_required` (clients
  **MUST** retain their local copy of the organization). Changing the
  requirement revokes non-2FA sessions; a session whose recorded org list no
  longer matches the roster receives `401 session_refresh_required`. Reads
  authorized solely by a container grant without those organization checks, and
  realtime hints, are not gated by this requirement.

| Status & Code | Trigger |
| --- | --- |
| `401 two_factor_required` | 2FA enabled on user; neither code nor valid remembered-device token supplied |
| `401 two_factor_invalid` | Wrong TOTP or recovery code |
| `429 two_factor_locked` | Five consecutive misses (15-minute lockout) |
| `403 organization_two_factor_required` | Session lacks 2FA for an organization that requires it (keep local org data) |

## Principal Policy Protocol

Groups and organizations are managed by signed principal-state chains framed
under `tearleads.principal-state` (`TLP-01-R08`).

### Atomic Mutations And Hash Acknowledgements (`TLP-02-R11` – `TLP-02-R12`)

- **`TLP-02-R11` (Atomic org-directory coupling):** The generic policy `PUT`
  **MUST** accept organization successors only; standalone group policy writes
  **MUST** fail closed because they cannot advance the signed group directory.
  `PUT /organizations/:organizationId/groups/:groupId/policy-commit` **MUST**
  atomically store the group successor and an organization-policy successor
  whose authority descriptor commits the exact new group head.
  `POST /organizations/:organizationId/groups` **MUST** atomically store the
  group row, initial group policy, and matching organization-policy successor
  (or store none).
- **`TLP-02-R12` (Hash-only acknowledgements & replay receipts):** Group
  creates, policy commits, group deletions, and organization policy `PUT`s
  acknowledge each stored policy by head, server-assigned `createdAt` (state
  and payload), and hash-form container mutation acknowledgements — never
  echoing the signed request. Authors **MUST** refuse any acknowledgement whose
  head differs from their signed state, rebuild the acknowledged current from
  their own signed artifacts, and verify signature and successor rules before
  retaining it
  ([mutation acknowledgements](../principals/principal-history-transport.md#mutation-acknowledgements)).
  An exact replay of a committed request returns the same heads from its
  actor-bound receipt after rechecking organization administrator access.

### State Commitments, Identity Bundles, And Envelopes (`TLP-02-R13`)

Every principal state **MUST** commit to its identity, version/predecessor,
key epoch and ML-KEM-1024 encapsulation key, roots, payload hash, counts,
signer identity, and timestamp. Both API (before atomic persistence) and
clients (before caching or key use) **MUST** enforce:

| Artifact | Normative Rule |
| --- | --- |
| **Signer authority** | Initial signers **MUST** be `admin` in the new projection; successor signers **MUST** be `admin` in the prior projection or (for org-scoped updates) independently proven members of the reserved `Admins` group. |
| **Payload ciphertext** | Travels and persists only as `{ciphertext}` beside its state; both API and readers **MUST** verify `SHA-256(ciphertext) === payloadCiphertextHash`. |
| **Projection & identity bundle** | Every projection member is `{userId, role, identityBundleFingerprint}` (required lowercase SHA-256 of the complete [identity-link bundle](../developer/client-sdk/trusted-user-identity.md#signed-member-identity-commitments) including trust domain and both public keys), committed in `projectionRoot` (`membershipRoot` commits IDs only). Continuing members **MUST** retain the same bundle across role or key changes; missing commitments **MUST** fail closed (never inferred/backfilled). API recomputes from registered keys; clients compare with pinned bundles. |
| **Member envelopes** | `memberEnvelopesRoot` is mandatory; missing root, policy, or envelope material **MUST** fail closed. Envelopes cover the direct projection 1-to-1, binding `userId`, `userDeviceStateHash`, `userKeyEpoch`, `memberKeyFingerprint`, canonical base64 1,568-byte `kemCipherText`, and 3,184-byte `wrappedKey` (`3168` B ML-KEM secret key + `16` B tag). Separate policy validation binds principal and key epoch. |

### Paged And Conditional History Reads (`TLP-02-R14`)

| Endpoint | Purpose & Conditional Optimization | Verification Rule |
| --- | --- | --- |
| `GET /principals/:principalType/:principalId/policy` | Serves one pinned head in pages ([history transport](../principals/principal-history-transport.md)). Unpinned discovery **MAY** send `ifVersion` + `ifStateHash`; if live head matches, replies `{unchanged: true, head}` with no artifacts. | Applies live read authorization and verifies current policy first. `{unchanged: true}` proves freshness only; client **MUST** authenticate the held head from its own verified history and re-read unconditionally on any other reply. |
| `GET /principals/:principalType/:principalId/policy/member-envelopes` | Takes `stateHash` and returns full `envelopes` for any current or historical state of a live principal (`202` while history preparation runs; `404` if state absent). | Caller **MUST** be authorized on live policy; used to verify historical `memberEnvelopesRoot` commitments. |
| `GET /principals/history` | Pages public signed history of a head named by an opaque projection grant. Request **MAY** send `knownStateHash`; on match, every page replies `currentState: null` while keeping projection, grants, and predecessors. | Client **MUST** supply its own stored state matching that exact reference and verify it identically to a served state; omission changes wire bytes only. |

## Security Considerations And Conformance

- **Root-key custody for 2FA:** Because 2FA setup/enable requires a root signing
  key proof (`TLP-02-R08`), a compromised paired-device key cannot hijack 2FA
  enrollment; however, a compromised **root** signing key stolen before the
  owner enrolls 2FA can still enroll an attacker's authenticator and retain the
  recovery codes.
- **First-contact trust & roster vouching:** Identity-link anchors and
  `Members`-chain admission boundaries are documented in
  [first-contact-keys.md](../security-guarantees/first-contact-keys.md).
- **Executable conformance:** Formalized in
  [`DurableIdentityBinding.tla`](../../formal/tla/local-trust/identity/DurableIdentityBinding.tla),
  [`MemberIdentityCommitment.tla`](../../formal/tla/local-trust/MemberIdentityCommitment.tla),
  [`MemberIdentityChain.tla`](../../formal/tla/local-trust/MemberIdentityChain.tla),
  and
  [`OrganizationDirectoryKey.tla`](../../formal/tla/container-keying/OrganizationDirectoryKey.tla).
