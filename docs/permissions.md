# Permissions

Tearleads separates authorization into four orthogonal scopes — **container
access grants**, **organization roles**, **identity and key custody**, and
**platform root operators** — backed by signed cryptographic artifacts rather
than mutable server-side ACL rows. See the
[protocol specification](./protocol-specification.md) (`TLP-02` through
`TLP-06`) for normative wire rules and the [access plane](./access-plane.md)
for how manifests and policies are verified.

## Permission Scopes At A Glance

| Scope | Levels / Roles | Source Of Authority | Key Boundary |
| --- | --- | --- | --- |
| **Container access grants** | `read`, `write`, `admin` | Signed [container access manifests](./keying-design/access-manifests.md#container-access-manifests) walked from root to target (`TLP-03`) | Scoped to a container and its subtree; container `admin` is **not** organization-admin or group-admin authority |
| **Organization roles** | `Admins` (org admin), `Members` (org member), personal org owner | Signed reserved `Admins` and `Members` [principal policies](./glossary/principals.md#principal-policy-state) pinned by the organization authority descriptor (`TLP-02-R03`) | `Members` membership alone grants no access to the data root; custom-group `role: "admin"` does not replace `Admins` |
| **Identity & key custody** | Root signing key, active device signing key, authenticated session | Signed [user device state](./developer/user-device-state.md) chain (`TLP-02-R04`, `TLP-02-R08`) | Sessions authenticate transport only; root signing key alone signs genesis, zero-device states, and 2FA setup/enable |
| **Platform root operators** | Root operator (`isRoot`) | `role: "admin"` in the designated `operator_organization` reserved `Admins` group ([root-operator-api.md](./developer/operations/root-operator-api.md)) | Support and maintenance visibility plus identity suspension; cannot decrypt E2EE content; non-admin members hold no root |

## Container Access Grants

[Containers](./glossary/access.md#container) are the sole tree-structured
objects where access control is applied. Direct [grants](./glossary/access.md#grant)
target active users or groups within the container's organization (never an
organization directly).

### Access Levels And Inheritance

Container grants use three ordered levels — `admin` (rank 3), `write` (rank
2), and `read` (rank 1)
([`grant.rs`](../packages/core/crates/tearleads-core/src/keying/container/grants/grant.rs)).

- **Additive path inheritance:** Effective access on a container is the maximum
  direct grant held by the user (directly or through a referenced group head)
  across the container and every ancestor up to the root
  ([`path.rs`](../packages/core/crates/tearleads-core/src/keying/container/grants/path.rs),
  proved in
  [`PathAccess.lean`](../formal/lean/Tearleads/Access/PathAccess.lean),
  [`TLP-03-R15`](./protocol-specification/tlp-03-container-access.md#root-membership-access-propagation-and-idsonly-discovery-tlp-03-r15)).
  Holding `admin` on a folder grants `admin` on every descendant beneath it.
- **Documents:** Documents carry no direct ACLs. Effective access on a document
  is the maximum effective access across its currently linked containers in its
  signed [document link-set manifest](./glossary/access.md#document-link-set-manifest).
- **Blobs:** A blob is readable through any active signed
  [attachment binding](./glossary/content.md#attachment-binding) pointing to a
  readable document.

### Container, Document, And Blob Permission Matrix

Write-side container, document, and blob mutations also enforce the
[sync billing and seat gate](#sync-billing-and-seat-gate) in addition to the
grant levels below.

| Operation | Minimum Level | Signed Event / Route | Notes & Additional Guards |
| --- | --- | --- | --- |
| List containers, read metadata, fetch writer projections, read `kek-log` | `read` | Read queries (`TLP-03-R06`, `TLP-03-R07`) | Writer projections serve KEK material with `read`; write authority is checked at commit time |
| Read documents, pull Loro updates, read attachments and blobs | `read` | Sync pull & blob reads (`TLP-04`, `TLP-05`) | Through at least one currently linked container (for blobs, through any active attachment binding) |
| Read retained document purge proof | `read` (at purge time) | `GET /documents/:documentId/purge` (`TLP-06-R02`) | Caller must have been authorized through the purge-time container path; full history requires recorded head observation |
| Create an ordinary child folder (`systemSlot: null`) | `write` on parent | `container.create` (`TLP-03-R03`) | Enforced in [`transition.rs`](../packages/core/crates/tearleads-core/src/keying/container/grants/transition.rs) |
| Rename a folder, edit folder metadata, set primary document | `write` | Document sync on container metadata document | Folder names and primary-document settings live in the container's metadata CRDT |
| Rotate container KEK | `write` | `container.rekey` (`TLP-03-R03`, `TLP-03-R10`) | Advances KEK epoch only; cannot alter grants, parent edge, or linked objects ([`change.rs`](../packages/core/crates/tearleads-core/src/keying/container/grants/change.rs)) |
| Create a document in a folder | `write` on target | Initial `document.link` (`POST /documents`, `TLP-04-R01`) | Enforced in [`verify.rs`](../packages/core/crates/tearleads-core/src/keying/document/access/verify.rs) |
| Edit / sync a document or rotate document DEK | `write` | Document sync (`TLP-04`) | Through at least one committed linked container target ([`authority.rs`](../packages/core/crates/tearleads-core/src/keying/document/access/authority.rs)) |
| Link a document into another folder | `write` on existing + `write` on target | `document.link` (`TLP-04-R01`) | Requires `write` through at least one current linked container and `write` on the target container; container metadata documents cannot be relinked ([`documentRows.ts`](../packages/api/src/workflows/documents/mutations/shared/documentRows.ts)) and bound organization or roster profile documents must stay solely in their reserved container (`409` otherwise, [`organizationProfileBindingInvariant.ts`](../packages/api/src/workflows/organizations/profiles/organizationProfileBindingInvariant.ts), [`rosterProfileBindingInvariant.ts`](../packages/api/src/workflows/organizations/profiles/rosterProfileBindingInvariant.ts)) |
| Unlink a document from a folder | `write` on unlinked + `write` on remaining | `document.unlink` (`TLP-04-R01`) | Requires `write` on the unlinked container and `write` through at least one remaining container; cannot leave zero links ([`scope.rs`](../packages/core/crates/tearleads-core/src/keying/document/access/scope.rs)); refused (`409`) for container metadata documents or if it would move a bound organization or roster profile document out of its reserved container |
| Bind, replace, or detach a blob attachment | `write` | `attachment.bind` / `attachment.detach` (`TLP-05-R05`) | Requires `write` through at least one linked container; initiating a multipart upload stage also requires direct organization access (`TLP-05-R01`) |
| Grant, change, or revoke a direct **user** grant | `admin` | `container.grant` / `container.revoke` (`TLP-03-R03`) | Every user grant remaining after the mutation must name an active organization roster member; a revoked user need not still be active ([`change.rs`](../packages/core/crates/tearleads-core/src/keying/container/grants/change.rs), [`groupReferences.ts`](../packages/api/src/workflows/containers/mutations/shared/groupReferences.ts)) |
| Grant, change, or revoke a **group** grant | `admin` + **org admin** | `container.grant` / `container.revoke` + group `policy-commit` (`TLP-03-R09`) | Adding, changing, or revoking a group grant updates the group's signed `grantRoot` atomically, which requires org-admin authority; rewrapping an already-indexed grant needs only container `admin` ([principal-current-sharing.md](./developer/principals/principal-current-sharing.md)) |
| Move a folder | `admin` on source + `write` on destination | `container.move` (`TLP-03-R03`) | Root containers and containers with a non-null `systemSlot` cannot move ([`change.rs`](../packages/core/crates/tearleads-core/src/keying/container/grants/change.rs)) |
| Re-cite a container manifest | `admin` | `container.recite` (`TLP-03-R03`) | Advances manifest head without rotating KEK, up to epoch 512 |
| Permanently delete an empty leaf folder | `admin` | `container.delete` (`POST /containers/:containerId/delete`, `TLP-06-R04`) | Terminal; requires effective `admin` on the folder (the event cites the full root-to-leaf path); disallowed on root, system-slot, or non-empty containers ([`delete.rs`](../packages/core/crates/tearleads-core/src/keying/container/grants/delete.rs), [`deleteContainer.ts`](../packages/api/src/workflows/containers/deleteContainer.ts)) |
| Permanently purge a document | `admin` | `document.purge` (`POST /documents/:documentId/purge`, `TLP-06-R01`) | Terminal; requires effective `admin` on the document's **sole** linked container (citing its full root-to-leaf path); multi-linked documents must be unlinked first; container metadata documents and bound organization or roster profile documents cannot be purged (`409`, [`purge.rs`](../packages/core/crates/tearleads-core/src/keying/document/access/purge.rs), [`purgeDocument.ts`](../packages/api/src/workflows/documents/mutations/purgeDocument.ts)) |
| Create a system-slot child container (`systemSlot != null`) | `admin` on data root | `container.create` (`TLP-03-R01`) | Allowed only as a direct child of a data root |
| Create a root container | Self `admin` (verifier) | Registration / org provisioning (`container.create`) | The API rejects standalone parentless `container.create` with `400` except for the reserved independent roots (`Organization Metadata` and `Roster Profiles`) ([`containerStructure.ts`](../packages/api/src/workflows/containers/mutations/shared/containerStructure.ts)); data roots are created only through registration or organization provisioning, and the core verifier requires initial `directGrants` to grant the signer `admin` ([`transition.rs`](../packages/core/crates/tearleads-core/src/keying/container/grants/transition.rs)) |
| List bound roster profile documents | `read` on `Roster Profiles` | `listContainerDocuments` | `Roster Profiles` is an independent root with built-in `Admins: admin` and `Members: read` grants, so any organization member can discover and read bound roster profiles ([`listContainerDocuments.ts`](../packages/api/src/services/containers/listContainerDocuments.ts), [`organizationMetadataRoot.ts`](../packages/api/src/workflows/containers/mutations/shared/organizationMetadataRoot.ts)) |

### Built-In Grants And Reserved Containers

Built-in container grants are derived from organization records, not stored
separately. Container mutations refuse revoking a built-in grant or changing
its level; rotations may rewrap it at the same level
([`builtinGrants.ts`](../packages/api/src/workflows/containers/mutations/shared/builtinGrants.ts),
[`organizationMetadataRoot.ts`](../packages/api/src/workflows/containers/mutations/shared/organizationMetadataRoot.ts)):

| Container | Parent | Built-In / Allowed Grants | Access Effect |
| --- | --- | --- | --- |
| **Organization root** (`rootContainerId`) | None (root) | Built-in `Admins` at `admin`; additional grants allowed | Every `Admins` member inherits `admin` across the organization's container tree |
| **Organization metadata root** (`tearleads.organization-metadata` slot) | None (independent root) | Exactly `Admins` at `admin` and `Members` at `read` (no extra recipients) | All org members can read the organization profile document; only `Admins` can edit it |
| **Roster Profiles** (`tearleads.organization-roster-profiles` slot) | None (independent root) | Exactly `Admins` at `admin` and `Members` at `read` (no extra recipients) | All org members can read bound roster profile documents for local display-name resolution; only `Admins` can edit them |
| **Trash** (`tearleads.organization-trash` slot) | Organization root | Provisioned with `directGrants: []` ([`register_containers.rs`](../packages/core/crates/tearleads-engine/src/auth/register_containers.rs)) | By default only users inheriting from the root (such as `Admins`) have access unless Trash or the root is explicitly shared |

### Trash And Deletion Permissions

Relocating items into Trash is an ordinary reversible signed mutation, not a
terminal delete (`TLP-06`):

- **Moving a document to Trash** (`document.link` + `document.unlink`) requires
  `write` on the source folder and **`write`** on that organization's Trash.
- **Moving a folder to Trash** (`container.move`) requires `admin` on the
  source folder and **`write`** on that organization's Trash.
- **Cross-organization isolation:** Items always target the source container's
  own organization's Trash and never fall back to the viewer's personal Trash
  ([`ExplorerSystemContainers.ts`](../packages/app-domain/src/stores/explorer/ExplorerSystemContainers.ts)).
  Because Trash starts with no direct grants, a user with only an `admin` grant
  on a shared folder (and no grant on the org root or Trash) cannot move items
  to Trash until granted at least `write` on Trash or the root.
- **After moving into a `write`-only Trash:**
  - A document linked solely to Trash inherits only `write`, so the user can
    restore (move) it back out but cannot permanently purge it (`document.purge`
    requires `admin` on Trash) and cannot empty Trash.
  - A folder carrying a **direct** `admin` grant keeps that grant inside Trash,
    so the user can still restore it or permanently delete it and its contents.
  - A subfolder whose `admin` came only by inheritance from an ancestor left
    behind drops to Trash's access level once moved into Trash.

### App-Layer Explorer Rules

Beyond cryptographic and API checks, Explorer enforces additional UI rules in
[`containerRules.ts`](../packages/app/src/mini-apps/explorer/model/containerRules.ts):

- **Folder icon changes** (`canManageContainerIcon`) require `admin` on a
  non-system, non-read-only folder.
- **Delete Forever** (`canPurgeContainerByRules`,
  `canPurgeDocumentFromContainerNode`) and **Empty Trash**
  (`canEmptyTrashContainerByRules`) require `admin` and are offered only for
  items under Trash (local-only unsynced documents require `write`).
- **System-container protections** guard app-managed folders (such as Trash and
  Contacts) from moves, renames, uploads, child folder creation, or deleting
  the viewer's pinned self-contact.

## Organization Roles

Organization authorization is governed by two reserved groups pinned in the
signed organization authority descriptor (`TLP-02-R03`,
[`access.ts`](../packages/api/src/workflows/organizations/access.ts)):

- **`Admins` (`organizations.adminGroupId`):** Every member must hold
  `role: "admin"`, and the group can never be empty
  ([`principalPolicyAuthorityConstraints.ts`](../packages/api/src/workflows/principals/principalPolicyAuthorityConstraints.ts)).
  Membership here is **organization-admin** authority.
- **`Members` (`organizations.memberGroupId`):** Drives active
  [roster entries](./glossary/principals.md#organization-roster-entry). Every
  `Admins` user must remain in `Members`; disabled roster entries may remain
  visible without access.
- **Organization principal policy:** Mirrors the `Admins` projection, holds no
  container grants, and commits the version-2 authority descriptor (reserved
  group IDs plus the exact current head of every organization group). It is not
  a separate product role table.
- **Custom-group `role: "admin"` vs. organization admin:** Standalone group
  policy writes are rejected (`TLP-02-R11`). All group policy mutations go
  through `PUT /organizations/:organizationId/groups/:groupId/policy-commit`,
  which requires **organization-admin** authority
  ([`principalPolicyMutationAuthorization.ts`](../packages/api/src/workflows/principals/principalPolicyMutationAuthorization.ts)).
  Holding `role: "admin"` inside a custom group alone is not sufficient to
  mutate that group through the API.

### Organization Permission Matrix

| Operation | Minimum Role | Enforcement & Notes |
| --- | --- | --- |
| Create an organization (`POST /organizations`) | **Any authenticated user** | Authenticated, non-deleted session user with valid root or active-device signatures; finalizing a replacement as the personal organization (`finalizeReplacement`) also requires sync eligibility (`409` otherwise, [`createOrganization.ts`](../packages/api/src/workflows/organizations/provision/createOrganization.ts)) |
| List own memberships, update own membership preferences, submit/withdraw own leave request | **Self (active member)** | Scoped strictly to caller's rows ([`memberships.ts`](../packages/api/src/routes/organizations/memberships.ts)); a leave request may cite any stored `Members` head if every later state still lists the member ([`leaveRequestMembership.ts`](../packages/api/src/workflows/organizations/leaveRequestMembership.ts)), and is refused (`409`) for a personal organization or for the sole administrator ([`memberships.ts`](../packages/api/src/workflows/organizations/memberships.ts)) |
| Read organization read model (`directory`, `groups`, `groupMemberships`, `grants`, `organizationPolicy`) | **Org member** (`Members` or `Admins`) | Pending `leaveRequest` fields for other members are withheld unless caller is an **org admin** ([`directory.ts`](../packages/api/src/workflows/organizations/directory.ts)) |
| Read organization data usage & bounded policy history | **Org member** | Direct organization access ([`dataUsage.ts`](../packages/api/src/workflows/organizations/dataUsage.ts), [`policyHistory.ts`](../packages/api/src/workflows/organizations/policyHistory.ts)) |
| Read organization billing status & native purchase eligibility | **Org member** | Retained active roster members may also read billing while status is `deleting` or `purged` ([`organizationBilling.ts`](../packages/api/src/workflows/billing/organizationBilling.ts), [`nativePurchaseEligibility.ts`](../packages/api/src/workflows/billing/nativePurchaseEligibility.ts)) |
| Initiate, inspect, or renew a multipart blob upload stage (`/blobs/stages/multipart*`) | **Org member** | Direct organization access plus the sync billing and seat gate ([`stageAccess.ts`](../packages/api/src/workflows/organizations/stageAccess.ts)); inspecting or renewing an existing stage also requires stage ownership (`403` for other members, [`stageAccess.ts`](../packages/api/src/workflows/blobs/stageAccess.ts)); stage is bound immutably to `organizationId` (`TLP-05-R01`, `TLP-05-R03`) |
| Create, read, or upload chunks to a carried-rekey stage (`/containers/carried-rekey-stages*`) | **Org member** + `write` on target container at create (`container_rotation`), or **Org admin** (`principal_policy`) | Create checks direct org access, sync billing and seat gate, and either `write` on `targetContainerId` (`container_rotation`) or org admin (`principal_policy`); status reads and chunk uploads recheck org access (**org admin** for `principal_policy`), stage ownership, and the sync gate (not container `write`) ([`lifecycle.ts`](../packages/api/src/workflows/containers/carriedRekeyStages/lifecycle.ts), [`stageAccess.ts`](../packages/api/src/workflows/organizations/stageAccess.ts)); abandoning (`DELETE`) checks stage ownership only ([`cleanup.ts`](../packages/api/src/workflows/containers/carriedRekeyStages/cleanup.ts)) |
| Update own roster profile document pointer (`PUT .../roster/:userId`) | **Org member (self)** | Profile document must be valid for the caller in `Roster Profiles` ([`rosterMutation.ts`](../packages/api/src/workflows/organizations/rosterMutation.ts)) |
| Read principal policy bundles & member envelopes (`GET /principals/:type/:id/policy*`) | **Org member**, **projection member**, or **grant holder** | Served to active roster members, current projection members, members of any org group (for org/`Admins` bundles), or holders of a verified container grant path referencing the principal ([`principalPolicyReadAuthorization.ts`](../packages/api/src/workflows/principals/reads/principalPolicyReadAuthorization.ts)) |
| Create or delete custom groups (`POST`/`DELETE /organizations/:id/groups`) | **Org admin** | Atomically advances organization authority descriptor (`TLP-02-R11`, [`createGroup.ts`](../packages/api/src/workflows/organizations/groups/createGroup.ts), [`groups.ts`](../packages/api/src/workflows/organizations/groups/groups.ts)) |
| Mutate `Admins`, `Members`, or custom group policies; add/change/revoke group container grants | **Org admin** | Atomic `policy-commit` with container rematerialization (`TLP-02-R11`, `TLP-03-R09`); exact replays recheck org-admin access (`TLP-02-R12`) |
| Update organization profile pointer (`PUT /organizations/:id/profile`) | **Org admin** | Document must be linked solely to the organization metadata root ([`profileMutation.ts`](../packages/api/src/workflows/organizations/profiles/profileMutation.ts)) |
| Update another member's roster profile pointer (`PUT .../roster/:userId`) | **Org admin** | Enforced when `sessionUserId !== userId` ([`rosterMutation.ts`](../packages/api/src/workflows/organizations/rosterMutation.ts)) |
| Require or clear per-member 2FA (`PUT .../roster/:userId/two-factor`) | **Org admin** | Security setting; does not wait on sync billing (`TLP-02-R10`, [`rosterTwoFactor.ts`](../packages/api/src/workflows/organizations/rosterTwoFactor.ts)) |
| Read container deletion proofs for group rotations | **Org admin** | Served only for deleted containers whose last state referenced a group ([`containerDeletionProof.ts`](../packages/api/src/workflows/containers/containerDeletionProof.ts), `TLP-06-R06`) |
| List organization pending blob deletions (`GET /organizations/:id/blobs/pending-deletion`) | **Org admin** | Enforced in [`pendingDeletions.ts`](../packages/api/src/workflows/blobs/pendingDeletions.ts) |
| List accessible pending blob deletions (`GET /organizations/:id/blobs/pending-deletion/accessible`) | **Org member** + `read` on a former binding's live document | Sealed caller/org cursor; enforced in [`accessiblePendingDeletions.ts`](../packages/api/src/workflows/blobs/accessiblePendingDeletions.ts) |
| Manage billing (start trial, billing history, Stripe checkout/plan change/cancel, billing portal, native subscription claim) | **Org admin** | Not gated by paid sync entitlement so admins can subscribe a `local` org ([`organizationBilling.ts`](../packages/api/src/workflows/billing/organizationBilling.ts), [`stripeCheckout.ts`](../packages/api/src/routes/billing/stripeCheckout.ts), [`nativeSubscriptionClaim.ts`](../packages/api/src/workflows/billing/nativeSubscriptionClaim.ts)) |

### Personal Organization Owner Invariants

Each user has a personal organization (`users.defaultOrganizationId`):

- **Non-removable admin and member:** Principal policy constraints refuse any
  `Admins` or `Members` update that removes the personal organization owner or
  demotes them from `role: "admin"` in `Admins`
  ([`principalPolicyAuthorityConstraints.ts`](../packages/api/src/workflows/principals/principalPolicyAuthorityConstraints.ts)).
- **Operator-org exclusion:** A personal organization (or its replacement)
  cannot be designated as the platform operator organization
  ([root-operator-api.md](./developer/operations/root-operator-api.md#root-access)).
- **Account deletion guard:** Self-service account deletion is blocked while
  other non-deleted members remain in the personal organization or while the
  user is the sole admin of a shared organization with other active members or
  active billing
  ([`preflight.ts`](../packages/api/src/workflows/auth/accountDeletion/preflight.ts)).

### Sync Billing And Seat Gate

Even when a caller holds the required container grant or organization role,
write-side sync and collaboration mutations also enforce organization billing
and seat assignment in
[`organizationSyncEligibility.ts`](../packages/api/src/workflows/billing/organizationSyncEligibility.ts):

- **Full sync gate (`402` with `billing_inactive` or `sync_seat_unassigned`):**
  [`assertOrganizationCanSync`](../packages/api/src/workflows/billing/organizationSyncEligibility.ts)
  requires an active sync entitlement (`trialing` or `active`), an assigned
  sync seat for the caller, and satisfied organization 2FA standing. It gates
  container mutations (`container.create` with metadata document, grant,
  revoke, rekey, move, recite, delete), document create/link/unlink/purge and
  writing syncs, blob multipart staging (initiation, stage status lookups, and
  part-upload authorization) and carried-rekey staging (create, status, and
  chunk upload — both via
  [`stageAccess.ts`](../packages/api/src/workflows/organizations/stageAccess.ts),
  which also returns `409 Organization is being purged` once `deleting` or
  `purged`), attachment bind/detach, group create/delete, and organization or
  roster profile pointer updates.
- **Principal policy gate (`402 billing_inactive`, plus seat check for carried
  container mutations):**
  [`assertOrganizationIsSyncEntitled`](../packages/api/src/workflows/billing/organizationSyncEligibility.ts)
  checks the organization's active sync entitlement (without a per-user seat
  check) for the policy write itself
  ([`organizationSync.ts`](../packages/api/src/workflows/principals/organizationSync.ts)),
  while any container grant rematerializations carried by a `policy-commit`
  still run through [`assertOrganizationCanSync`](../packages/api/src/workflows/billing/organizationSyncEligibility.ts)
  and require an assigned seat
  ([`principalContainerRematerialization.ts`](../packages/api/src/workflows/principals/principalContainerRematerialization.ts)),
  as do staged carried-rekey rotations for `principal_policy` at staging time
  ([`lifecycle.ts`](../packages/api/src/workflows/containers/carriedRekeyStages/lifecycle.ts)).
- **Read-only document pull gate (`402 billing_inactive` on purge):**
  [`assertDocumentSyncBillingAllowed`](../packages/api/src/workflows/billing/organizationSyncEligibility.ts)
  (with `requireWriteEntitlement: false`, used by
  [`queryDocumentPullsAuth.ts`](../packages/api/src/workflows/documents/mutations/queryDocumentPullsAuth.ts))
  still admits read-only document sync pulls while an organization is `local`
  or lapsed (`disabled`), refusing only once destructive purge begins
  (`deleting` or `purged`).
- **Exempt operations:** Billing management routes (billing status, history,
  free trial start, Stripe checkout/plan/cancel/portal, native purchase
  eligibility and claim), per-member 2FA requirement updates, organization
  read-model/data-usage/policy-history reads, own membership preferences and
  leave requests, identity/device/2FA/account routes, and `/root/*` operator
  routes are not blocked by `billing_inactive` or `sync_seat_unassigned`.

### Organization-Required Two-Factor Standing

When an organization admin requires 2FA for a member (`TLP-02-R10`), any
session of that user that did not pass 2FA is refused with
`403 organization_two_factor_required` on direct organization access, principal
policy reads and writes, organization sync routes, and `/root/*` routes (when
required by the operator organization). Reads authorized solely by a container
grant without those organization checks, and realtime hints, are not gated.

## Identity, Device Keys, And Self-Service Permissions

Sessions authenticate only the transport caller (`TLP-02-R06`); signed events,
policy states, and write headers bind mutations to cryptographic identity. Every
authenticated mutation requires the session user to match the embedded signer
and the signing key to be that user's root signing key or an active device's
signing key (`TLP-02-R04`).

| Operation | Required Credential / Key | Notes & Restrictions |
| --- | --- | --- |
| Sign in (`POST /auth/verify`), manage own sessions, issue WS tickets | Root signing key or any active device key | Removing a device revokes its sessions and rejects its key; suspended (`403 account_suspended`) and deleted (`403 account_deleted`) accounts cannot sign in |
| Sign access events, write headers, principal policies, leave requests, org replacement authorizations | Root signing key or active device key | Device signer must cite `device:<deviceId>:<stateHash>` and be active both in that state and currently (`TLP-02-R04`) |
| Pair a new device or remove an existing device (`user_device_states` successor) | Root signing key or any currently active device key | A device cannot sign the state that adds it; removing a device rotates the user encryption key epoch ([user-device-state.md](./developer/user-device-state.md#transition-rules)) |
| Sign genesis user device state (v1) or remove the last active device | **Root signing key only** | Derived from the 24-word recovery phrase; paired seedless devices never hold it |
| Begin 2FA setup (`POST /auth/two-factor/setup`) | **Authenticated session + root signing key proof** | Strictly verified against `users.signingPublicKey`; paired device keys are refused (`TLP-02-R08`, [`twoFactor.ts`](../packages/api/src/services/auth/twoFactor.ts)) |
| Enable 2FA (`POST /auth/two-factor/enable`) | **Authenticated session + root signing key proof + TOTP code** | Requires a root signing key proof plus a valid TOTP code from the pending secret; revokes all other sessions (`TLP-02-R08`, `TLP-02-R09`, [`twoFactor.ts`](../packages/api/src/services/auth/twoFactor.ts)) |
| Disable 2FA or regenerate recovery codes | **Authenticated session + TOTP / recovery code** | Disabling revokes all sessions of the user ([`twoFactor.ts`](../packages/api/src/services/auth/twoFactor.ts)) |
| Delete own account (`DELETE /auth/account`) | **Authenticated session (+ fresh TOTP/recovery code if 2FA enabled)** | No remembered-device bypass; refused (`409`) for root operators, while personal/shared org blockers remain, or until an active App Store / Google Play subscription is acknowledged ([`accountDeletion.ts`](../packages/api/src/services/auth/accountDeletion.ts), [`preflight.ts`](../packages/api/src/workflows/auth/accountDeletion/preflight.ts)) |

## Platform Root Operator Permissions

Root operator privileges apply only to internal `/root/*` routes
([root-operator-api.md](./developer/operations/root-operator-api.md)):

- **Source of authority:** An identity holds root (`isRoot`) if and only if it
  holds `role: "admin"` in the current signed `Admins` group of the single
  organization designated in `operator_organization`. Non-admin members of the
  operator organization hold no root privileges; with no designated
  organization, no identity holds root.
- **Enforcement:** Every `/root/*` route runs `requireAuth` then `requireRoot`
  (including the operator organization's per-member 2FA requirement) and records
  a durable `root_audit_events` row before reading or mutating state.
- **Capabilities:**
  - Read-only operational inspection across identities, organizations, rosters,
    data usage, ops health, RevenueCat webhook deliveries, scheduled job runs,
    pending blob deletions, and root audit trails (plaintext names and document
    contents remain end-to-end encrypted and unreadable by the server).
  - Suspend and unsuspend non-root, non-deleted identities
    (`PUT`/`DELETE /root/identities/:userId/suspension`).
  - Grant or revoke root for other staff by committing ordinary signed `Admins`
    group changes on the operator organization (recorded as `root.access.grant`
    and `root.access.revoke`).
- **Out of scope for API callers:** Designating or replacing the operator
  organization itself requires the server-side API CLI
  (`designate-operator-org`).

## Related Documents

- [Protocol specification](./protocol-specification.md)
  ([`TLP-02`](./protocol-specification/tlp-02-identity-and-policy.md),
  [`TLP-03`](./protocol-specification/tlp-03-container-access.md),
  [`TLP-04`](./protocol-specification/tlp-04-document-sync.md),
  [`TLP-05`](./protocol-specification/tlp-05-blobs.md),
  [`TLP-06`](./protocol-specification/tlp-06-delete-and-failure.md))
- [Access plane](./access-plane.md)
- [Keying design: access manifests](./keying-design/access-manifests.md#authorization-rules)
- [Security guarantees](./security-guarantees.md)
- [User device state](./developer/user-device-state.md)
- [Root operator API](./developer/operations/root-operator-api.md)
- [Glossary: access](./glossary/access.md) and
  [principals](./glossary/principals.md)
