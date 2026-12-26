# Identity And Organizations

## Identity Link

A public permalink that names one user's exact identity keys. It encodes the
identity trust domain (the API service), the user ID, and a SHA-256
fingerprint over a versioned, domain-separated tuple of both values plus the
user's ML-DSA-87 signing and ML-KEM-1024 encapsulation public keys. It holds no
secret and grants no access, so it can be shared and reused.

Verifying a link fetches the user's keys from the server, validates them, and
accepts them only if they hash to the link's fingerprint, before anything is
pinned. A server that substitutes keys therefore fails verification instead of
being trusted on first use. The link is only as trustworthy as the channel that
delivered it: exchange it through one you already trust (in person, or a
messenger whose contact you know). Once verified, the keys are recorded as a global
[identity pin](#identity-pin) with `link` provenance, superseding any
conflicting unverified `observed` pin (global or organization-scoped). A link
that disagrees with an existing verified (`link` or `self`) pin fails and
changes nothing, and a link for another service is refused before any fetch.

A `link` or `self` pin directly admits a user. Existing Members can also be
added to groups or receive read, write, or admin shares through a [roster
chain](../developer/client-sdk/trusted-user-identity.md#roster-vouching) rooted
in such a pin. New or disabled Members enrollment still needs direct trust.
Copying another user's link requires a direct `link`/`self` pin, never an
`observed` one or chain admission alone.

Related docs:

- [trusted-user-identity.md](../developer/client-sdk/trusted-user-identity.md#identity-links)
- [security-guarantees.md](../security-guarantees.md)

## Identity Pin

The durable, local record binding one user to their signing and encapsulation
public keys. Verified pins (`self`, this device's own keys, and `link`, a
verified [identity link](#identity-link)) live globally in
`trusted_user_identity_pins` keyed by `(identityTrustDomain, userId)`: they are
never deleted, their keys never change, and any later conflict is a hard
failure before key use. Unverified `observed` pins (the server's first answer
for a user that signed state already references) learned online with an
organization context live in `organization_observed_identity_pins` keyed by
`(identityTrustDomain, organizationId, userId)` (global `observed` rows in
`trusted_user_identity_pins` still exist from restored backups, pre-upgrade
installs, or lookups without an organization ID). An `observed` pin rejects
conflicting `observed` answers, while a verified `link` or `self` pin raises or
supersedes it and clears superseded organization-observed rows. Provenance only
rises. Within a trust domain (and per organization for organization-observed
rows), a signing key is pinned to at most one user. Admission through signed
Members history authenticates the full bundle for that operation but does not
change the pin's provenance.

Related docs:

- [trusted-user-identity.md](../developer/client-sdk/trusted-user-identity.md#pinning)
- [trusted-user-identity.md](../developer/client-sdk/trusted-user-identity.md#provenance)

## Identity Trust Domain

The API service a user identity belongs to, written `identityTrustDomain`. It
defaults to the canonical absolute `apiBaseUrl`, including its base path; a
non-browser host with a relative API URL must supply an absolute
`identityTrustDomain`, and remote identity resolution
[fails closed](./access.md#fail-closed) when no stable, host-controlled trust
domain can be established. Global [identity pins](#identity-pin) are keyed by
`(identityTrustDomain, userId)` (and organization-scoped observed pins by
`(identityTrustDomain, organizationId, userId)`), and within one scope a
signing key is pinned to at most one user. An [identity link](#identity-link)
encodes its trust domain; verification always uses the configured API, and a
link for another service is refused before any fetch. Signed member bundle
commitments use the same domain. The API's `API_IDENTITY_TRUST_DOMAIN` (falling
back to `API_PUBLIC_ORIGIN`) must match the SDK's resolved domain, including
base paths; see [deployment configuration](../developer/client-sdk/trusted-user-identity.md#trust-domain-configuration).

Related docs:

- [trusted-user-identity.md](../developer/client-sdk/trusted-user-identity.md#pinning)
- [trusted-user-identity.md](../developer/client-sdk/trusted-user-identity.md#identity-links)
- [sdk-initialization.md](../developer/client-sdk/sdk-initialization.md#blob-storage-and-non-browser-hosts)

## Managed Principal

A group or [organization](#organization) whose membership and key epoch are
represented by a [signed principal policy chain](#principal-policy-state).
Managed-principal grants [fail closed](./access.md#fail-closed) when the policy
state or [member envelopes](./keys.md#member-envelope) needed for verification
are missing or stale.

Related docs:

- [access-plane.md](../access-plane.md#principals)
- [security-guarantees.md](../security-guarantees/identity-and-policy.md#managed-grants-fail-closed)

## Organization

The top-level ownership and policy boundary for user data. Registration creates
a default organization, reserved `Admins` and `Members` groups, and a
[root container](./access.md#root-container). The organization row stores `adminGroupId`
and `memberGroupId`. Reachability through `Admins` is org-admin authority.
Reachability through `Members` is organization membership. Org-manager directory
lifecycle is stored in [organization roster entries](#organization-roster-entry)
so disabled users can remain visible after access removal. Organization policy
commits authority, not [container grants](./access.md#grant); org-manager
product roles come from the reserved groups.

Related docs:

- [container-dek-onboarding.md](../principals/container-dek-onboarding.md)
- [protocol-specification.md](../protocol-specification/tlp-02-identity-and-policy.md#identity-and-session-handshake)

## Organization Admins Group

The reserved organization-scoped `Admins` group. Reachable users have
organization-admin authority, including admin-only org-manager mutations and
org-scoped [principal policy](#principal-policy-state) successor signing when
the API verifies that authority.

Related docs:

- [access-plane.md](../access-plane.md#principals)
- [security-guarantees.md](../security-guarantees/identity-and-policy.md#admin-signer-authorization)

## Organization Members Group

The reserved organization-scoped `Members` group. Reachable users belong to the
organization. Active [roster entries](#organization-roster-entry) are
synchronized from this group's signed reachability, but disabled roster entries
may remain visible without granting access. `Admins` is not nested into
`Members` — principals contain only users — so the policy write instead rejects
any [managed principal](#managed-principal) naming a user who is not an active
roster entry, which keeps every admin an organization member.

Related docs:

- [organization-memberships.md](../principals/organization-memberships.md)
- [access-plane.md](../access-plane.md#principals)

## Organization Read Model

The organization-scoped display and navigation data that the client keeps as
normalized SQLite [projections](./sync.md#projection-row) and reconciles from one
cursor-ordered feed, `GET /organizations/:organizationId/read-model`. Every
authoritative mutation that changes it advances the
[organization's](#organization) `organization_read_model_heads` cursor and, in
the same transaction, stamps each changed lane (directory, groups, group
memberships, grants, organization policy). A client without a cursor requests
an atomic snapshot; one with a cursor requests the lanes stamped after it. The
read model is not an authorization or cryptographic input: signed
[principal policies](#principal-policy-state), verified
[access manifests](./access.md#access-manifest), and
[checkpoints](./sync.md#checkpoint) remain authoritative. Sharing and
key-rotation probes therefore consume the organization policy's signed directory
of current group [heads](./sync.md#head), not the read model's group lane.

Related docs:

- [organization-read-model-sync.md](../sync/organization-read-model-sync.md#authority-boundary)
- [organization-read-model-sync.md](../sync/organization-read-model-sync.md#ordering-and-replay)
- [organization-read-model-sync.md](../sync/organization-read-model-sync.md#snapshot-and-delta-contract)

## Organization Roster Entry

An organization-scoped product row that records directory lifecycle state for a
user. It stores server-visible routing/status metadata such as `status`,
`joinedAt`, `disabledAt`, `disabledByUserId`, and optional `profileDocumentId`.
It does not store plaintext profile fields such as email, first name, or last
name; those belong in [encrypted documents](./content.md#document).

Related docs:

- [access-plane.md](../access-plane.md#principals)
- [container-dek-onboarding.md](../principals/container-dek-onboarding.md#adding-users-to-an-organization)

## Principal

An entity that can receive access or key material. Users are principals with
registered root signing and recovery encapsulation keys plus a signed
[user device state](../developer/user-device-state.md) chain whose active
encryption key epoch receives member envelopes and direct-user container wraps;
groups and organizations are [managed principals](#managed-principal) with
[signed policy state](#principal-policy-state).

Related docs:

- [access-plane.md](../access-plane.md#principals)
- [keying-design.md](../keying-design/overview.md#identity-and-principal-policy)

## Principal Policy State

The signed state chain for a [managed principal](#managed-principal). It commits
to membership, projection roots, [key epoch](./keys.md#epoch), encrypted payload
hash, signer, and predecessor state so clients can verify group or organization
authority. Each member's required `identityBundleFingerprint` commits the
complete identity-link bundle through `projectionRoot`; `membershipRoot`
remains an ID-set commitment. Continuing members cannot change that identity,
including during role changes or principal-key rotation.

Related docs:

- [protocol-specification.md](../protocol-specification/tlp-02-identity-and-policy.md#principal-policy-protocol)
- [security-guarantees.md](../security-guarantees/identity-and-policy.md#principal-policy-integrity)
