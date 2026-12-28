# Access Plane

## Summary

The [access plane](./glossary/access.md#access-plane) is driven by signed
[access events](./glossary/access.md#access-event) and derived
[access manifests](./glossary/access.md#access-manifest). The server stores and
indexes those manifests, but the authorization state itself is
client-verifiable.

For shared protocol terminology, see [glossary.md](./glossary.md). For the
complete system permission matrix across container grants, organization roles,
key custody, and root operators, see [permissions.md](./permissions.md).

Protected objects are:

- [containers](./glossary/access.md#container)
- [documents](./glossary/content.md#document)
- [blobs](./glossary/content.md#blob)

Container manifests carry direct [grants](./glossary/access.md#grant) and parent
links. [Document manifests](./glossary/access.md#document-link-set-manifest) carry
linked container ids. Blob access is derived from active signed
[attachment bindings](./glossary/content.md#attachment-binding) and the linked document
manifests.

![Access lookup and keying across principals, containers, documents, Loro
updates, and blobs](./diagrams/access-and-keying.svg)

The diagram traces one read decision up from a blob to the principals that
authorize it, and the key chain down from a user key to the content it opens.

## Authority

The authority chain is:

1. A user signs an access event.
2. The event body deterministically derives the next object manifest state.
3. The manifest hash becomes the stored object [head](./glossary/sync.md#head).
4. [Key-target](./glossary/keys.md#key-target) tables store the wrapped material
   that matches that manifest.

The durable tables are:

- `access_events`
- `access_manifests` (its `verification_mac` column holds the MAC'd
  stored-history verification marker)
- `access_manifest_heads`
- `access_manifest_container_grant_projection`
- `access_manifest_principal_head_projection`
- `access_manifest_document_link_projection`
- `container_key_epochs`
- `container_key_wraps`
- `document_content_key_epochs`
- `document_content_key_targets`
- `document_content_write_headers`
- `blob_content_key_epochs`
- `blob_content_key_targets`
- `blob_content_write_headers`

The list/read services authorize from `access_manifest_heads` plus the signed
manifest path. They do not maintain a parallel mutable grant or epoch table.

## Principals

Users have registered root signing and recovery encapsulation keys plus a
signed [user device state](./developer/user-device-state.md) chain
(`user_device_states` and `user_devices`) that carries per-device keys and the
rotating user encryption key epoch targeted by direct-user container wraps and
principal member envelopes. Groups and
[organizations](./glossary/principals.md#organization) are
[managed principals](./glossary/principals.md#managed-principal) with signed
[policy state](./glossary/principals.md#principal-policy-state):

- `principal_states` (its `container_grants` column holds each state's
  committed container-grant set, checked against the signed `grantRoot`)
- `principal_state_payloads`
- `principal_membership_projection`
- `principal_member_envelopes`

Group container grants require referenced signed group-policy heads.
Managed-principal access [fails closed](./glossary/access.md#fail-closed) when the
referenced policy state or [member envelopes](./glossary/keys.md#member-envelope)
are missing or stale.

The API re-verifies stored policy bundles before returning them or using their
projections for container and direct organization authorization. This includes
the signed history, signer identity fingerprints, projection and membership
roots, current payload and member-envelope commitments, transition rules, and
any exact reserved-`Admins` authority citations. Direct edits to permission
[projection rows](./glossary/sync.md#projection-row) therefore fail with an
integrity conflict, even when the API process is honest but its database was
altered.
Direct organization authorization also verifies the signed organization
authority descriptor before trusting the database's reserved `Admins` and
`Members` identifiers, so repointing either identifier to another valid group
fails closed.

The organization authority descriptor (version 2; verification rejects other
versions) also commits the exact current head of every organization group.
Clients pair every group successor with an organization-policy successor
through one atomic policy commit. Before
using a group for sharing or rotation-staleness decisions, a client verifies
the organization policy and reserved `Admins` head, then requires the served
group bundle to match the directory's exact head. Serving an older, otherwise
valid group policy therefore fails closed even on a device with no prior
[checkpoint](./glossary/sync.md#checkpoint) for that group. Group deletion
requires a signed organization-policy successor that removes the deleted group
from the directory; the API rejects directory entries for groups that are not active
organization rows.

The generic principal-policy write route rejects group updates; they go through
`PUT /organizations/:organizationId/groups/:groupId/policy-commit`. Group creation
atomically stores the new row and initial policy with the matching signed
organization-directory successor, so a failed second artifact cannot leave an
active but undiscoverable group.

Container authorization likewise re-verifies every stored manifest on the
historical authorization path. The API verifies the event signature and signer
identity, derives the transition from the signed event body, recomputes the
manifest hash, checks dependency paths and referenced principal policies, and
binds current manifests back to the container hierarchy rows. A database edit
that forges a direct user grant, parent edge, or transition artifact therefore
produces an integrity conflict instead of server-side access. Verified
content-addressed manifests are retained in a bounded process cache keyed by
both the claimed hash and stored source fingerprint, amortizing signature-chain
verification without accepting an in-place edit under an existing hash.
Stored document link-set manifests receive the same treatment before document
or blob authorization: the API reconstructs the signed link/unlink history and
its verified container paths rather than trusting mutable `linkedContainerIds`
or document-link projection rows.

Repointing a database head to a genuine older signed manifest is a replay, not
a forgery, and the API has no independent checkpoint outside that database from
which to detect it. A client that has persisted a newer checkpoint rejects the
rollback. [Cold-client rollback](./security-guarantees/boundaries.md#rollback-and-split-view)
and truncation require an external transparency source, witness, or gossip peer
to detect reliably.

Container grants accept active users and groups from the container's
organization only. Cross-organization sharing first adds the recipient user to
the owning organization's reserved `Members` group; a container can then grant
that user directly or grant one of that organization's groups. The grant's
`read`, `write`, or `admin` level is separate from authority to manage the group
itself.

Each signed group policy commits its complete container-grant projection with
`grantRoot` and `grantCount`. Membership and key rotations enumerate the
verified signed projection, while the API verifies the exact required container
batch against current signed manifests before committing either side.

Organizations also carry two reserved group pointers:

- `adminGroupId` points to the
 [reserved `Admins` group](./glossary/principals.md#organization-admins-group).
 Users reachable through this group have organization-admin authority.
- `memberGroupId` points to the
 [reserved `Members` group](./glossary/principals.md#organization-members-group).
 Users reachable through this group belong to the organization.

A managed principal's recipient key is the key of its current signed state. No
per-epoch key table backs it: the policy transition rule refuses a key change
without a new epoch and a new epoch without new key material, and each state
must succeed the current one by exactly one version, so every epoch keeps one
key.

Built-in container grants are derived, not stored. The organization row also
records `rootContainerId`, and a grant is built-in exactly when it is `Admins`
at `admin` on that root, or `Admins` at `admin` or `Members` at `read` on the
organization metadata container (the derived system slot). Container
mutations refuse revoking a built-in grant or changing its level, but
[rotation](./glossary/keys.md#rotate) may [rewrap](./glossary/keys.md#rewrap) it
at the same level.

Registration creates both groups atomically, seeding each with the single
registering user, and commits both initial heads in the organization policy.
Principals contain only users; policy writes enforce that managed principals
name active [roster entries](./glossary/principals.md#organization-roster-entry)
and that every Admins user remains a Members user.
Org-manager keeps separate roster rows for directory lifecycle state. Active
roster entries are synchronized from users reachable through `Members`, while
disabled roster entries can remain visible after access removal. The roster is
not access authority; signed groups and container grants remain authoritative.
Optional roster profile details are bound by `profileDocumentId` and live in
encrypted documents, not in plaintext directory responses. The organization
profile pointer may name only a document whose current links place it solely in
the organization metadata container. Org-manager hides both reserved groups from
the normal group list. The organization principal policy is signed
managed-principal state, but org-manager does not expose
`directory.users[].role` or treat organization-principal roles as product
authorization.

## Containers

Containers form a tree. A
[container access manifest](./keying-design/access-manifests.md#container-access-manifests)
includes:

- `containerId`
- `organizationId`
- `epoch`
- `previousManifestHash`
- `eventHash`
- `parentContainerId`
- `parentManifestHash`
- `metadataDocumentId`
- `systemSlot`
- `containerKeyEpochId`
- `containerKeyPublicKey`
- `directGrants`
- `referencedPrincipalHeads`
- `referencedUserDeviceHeads`

[Effective access](./glossary/access.md#effective-access) is resolved across the
manifest path from root to target. Grants are additive along that path. A read
grant authorizes listing and reading objects under the container.
[Writer projections](./glossary/sync.md#writer-projection), which carry the
[KEK](./glossary/keys.md#container-kek) material a client needs to prepare writes,
are served with current read access; write authorization is checked when the
write commits.

## Documents

Documents do not own direct ACLs. A
[document link-set manifest](./keying-design/access-manifests.md#document-link-set-manifests)
includes:

- `documentId`
- `organizationId`
- `epoch`
- `previousManifestHash`
- `linkedContainerIds`

A user can read a document when at least one linked container path grants read
or stronger access. The document `accessEpoch` exposed by list/sync surfaces is
the document manifest [epoch](./glossary/access.md#access-epoch). The document
access-state hash exposed by list surfaces is the document manifest hash.

The server maintains `access_manifest_document_link_projection` from the signed
document manifest so container document listings can be indexed without parsing
encrypted document content.

## Blobs

Blob bytes are stored separately from signed attachment state. A blob is
readable when at least one active attachment binding points to a readable
document.

Blob encrypted bytes are also stored apart from
[blob content-key bundles](./glossary/keys.md#blob-content-key-bundle).
The encrypted payload record commits to the blob id, content-key epoch,
content-record id, metadata hash, nonce-domain hash, IV, suite, and ciphertext.
The key package lives in blob content-key epoch/target rows and is returned by
attachment listing responses for authorized document readers (bind responses
acknowledge by hash).

Attachment bind and detach mutations store signed access events and update the
live `attachment_bindings` projection. Detached bindings are transient live
metadata; the signed bind and detach events stay in `access_events`, and there is
no separate
[attachment audit ledger](./sync/attachment-retention.md#attachment-history).

## Write Flow

[Document writes](./sync/document-link-and-sync-protocol.md) submit:

- `contentKeyEpoch`
- `expectedLinkSetManifestHash`
- `expectedTargetHash`
- optional `contentKeyBundle`
- optional signed `containerRekeys[]`
- [signed write headers](./glossary/content.md#signed-write-header) for outgoing
  updates

The server accepts writes only when the submitted manifest hash and
[target hash](./glossary/keys.md#target-hash) match the stored heads and derived
key-target material.

Blob bind writes submit:

- signed attachment event and body (the server resolves the current document
  link-set manifest from its own store)
- `authorizingContainerPathRefs`
  ([authorizing container paths](./glossary/access.md#authorizing-container-path)
  cited by `{containerId, manifestHash}`)
- optional signed `containerRekeys[]`
- blob content-key bundle
- `documentVersionVector`, plus optional `processedThroughUpdateId` and
  `documentSync`
- optional staged blob write header

[Blob stages](./glossary/content.md#blob-stage) are created through the
[multipart staging routes](./protocol-specification/tlp-05-blobs.md#blob-stage-protocol).
Each encrypted
part receives an S3/R2 upload URL that lasts at most five minutes and never
outlives the stage, issued after stage-owner and identity checks: the parts sent
first in the stage initiation response, later parts just before they are sent.
URLs renew independently between chunks without changing the upload ID or
earlier part ETags. The bind path treats a stage as a temporary encrypted
upload owned by the authenticated user: it assembles the uploaded parts,
verifies the assembled length and SHA-256, and promotes only that verified,
unexpired stage.

## Read Surfaces

Read/list routes use the same signed manifest state:

- `POST /containers/parent-lanes/query`
  - lists containers reachable from manifest direct grants and managed-principal
    projections, one bounded page per requested parent lane
  - lists up to 32 parent lanes per request, each with its own watermark and
    page limit (500 rows in total), four lanes at a time
- `POST /containers/documents/query`
  - lists up to 32 container lanes per request, each with its own watermark
    and page limit (500 rows in total)
  - each lane requires read access to its container manifest path and lists
    documents whose current link-set manifest projects into that container
  - a lane that fails its access check, or whose documents cite a linked
    container in conflict, reports that failure alone; the other lanes still
    list. Only the lane container's own absence carries `container_not_found`
  - a lane may ask for `headsOnly: true`: its page then carries each listed
    document's id, access epoch, access head and update count in `heads`, and
    an empty `items`. The gate, the rows, their order, the cursor, the page
    bound and the tombstones are those of the full page, so a document is
    listed by one shape if and only if it is listed by the other. A head
    names no linked container and no principal, so the lane reads neither,
    and a conflict on a linked container cannot fail it. The API client
    refuses a whole response in which any lane's page is not in the shape
    that lane asked for, so one mismatched lane makes every lane of that
    request unavailable to the caller
- `GET /documents/:documentId/attachments`
  - requires read access through at least one linked container path
- `GET /blobs/:blobId/download`
  - requires read access through at least one active binding's document
  - returns committed blob metadata and either an API byte source or a
    signed object-store URL
- `GET /blobs/:blobId/bytes`
  - requires read access through at least one active binding's document
  - streams committed encrypted blob bytes with digest headers

## Write Attribution

Each stored content record keeps its signed write header, which names the
access manifest hash and key-target hash the write was accepted under and the
writer device that signed it. Clients verify that header on every synced
record, so attribution needs no separate server ledger. Live tables such as
`document_updates`, `attachment_bindings`, `blobs`, and key-target tables remain
optimized for sync and present-time access decisions. See
[document-rekey-and-audit-history.md](./sync/document-rekey-and-audit-history.md#write-integrity).

## Non-Goals

- Retroactive revocation of bytes already received by a former recipient.
- Zanzibar-style relationship algebra.
- Branch-specific access semantics.
- Replacing signed client authorization with server-authored ACL state.
