# Authenticated purge recovery

[`PurgeRecovery.tla`](./PurgeRecovery.tla) models purge recovery, where an
untrusted API returns a replacement organization/root, potentially a winning
candidate from a second device. Recovery requires this identity's explicit
signed replacement intent before adopting that destination or re-homing the
local corpus.

| Model action or predicate | Production seam |
| --- | --- |
| `ServerReportsPurged` | the unsigned billing status [`recoverEnginePurgedOrganization`](../../../packages/client-sdk/src/engine-workflows/org/enginePurgedOrgRecovery.ts) reads via [`loadEngineBilling`](../../../packages/client-sdk/src/engine-workflows/org/engineOrgBilling.ts) before starting |
| `StartRecovery` / `RequirePersonalOrganization` | [`resolveAutomaticRecoverySignal`](../../../packages/app/src/mini-apps/org-manager/hooks/usePurgedOrganizationRecovery.ts) starts recovery only where [`usePurgedOrganizationRecovery`](../../../packages/app/src/mini-apps/org-manager/hooks/usePurgedOrganizationRecovery.ts) is enabled: for an administrator of the user's own personal organization |
| `Authenticate` / `VerifyReplacement` | [`verify_organization_replacement_response`](../../../packages/core/crates/tearleads-engine/src/admin/org/org_replacement.rs) verifies the identity signature via [`verify_organization_replacement`](../../../packages/core/crates/tearleads-core/src/keying/principal/organization.rs) and binds the old organization, user, returned organization, root, metadata document, and root genesis hash |
| `Provision` / `VerifyProvisioning` | [`validateOrganizationReplacementAuthorization`](../../../packages/api/src/workflows/organizations/provision/organizationReplacementAuthorization.ts) checks the same authorization against the submitted genesis before creation, winner replay, and finalization |
| `freshPrivateGenesis` | [`assertPersonalGenesis`](../../../packages/crypto/src/organization/organizationReplacement.ts) restricts signing to fresh sole-founder policies and a private non-system root |
| `newCheckpoint` | [`pin_organization_replacement_checkpoints`](../../../packages/core/crates/tearleads-engine/src/admin/org/org_replacement.rs) seeds the signed winning genesis founder pin ([`pin_organization_founder`](../../../packages/core/crates/tearleads-client/src/repos/org/org_anchors.rs)) and principal checkpoints ([`advance_principal_policy_checkpoint`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_policy_checkpoints.rs)) before adoption, preserves later pins, and rejects conflicting genesis or ownership atomically |
| `Reset` / `PreserveCheckpoints` | [`resolve_replacement_core`](../../../packages/core/crates/tearleads-runtime/src/remote/commands_remote_reset.rs) refuses a replacement whose founder this device has not pinned as this user; [`clear_remote_sync_state`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset.rs) derives fresh replacement container and document ids ([`build_purge_replacement_id_maps`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_plans.rs) / [`derive_purge_replacement_id`](../../../packages/core/crates/tearleads-client/src/sync/purge_ids.rs)) and re-homes the locally scoped corpus while retaining access and principal checkpoints and principal ownership |
| `Discover` / `ScopeDiscovery` | [`verify_document_writer_projection`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_doc.rs) and [`verify_and_commit_document_purge_proof`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge.rs) scope both discovery and purge evidence to the container's verified organization, and [`save_document_discovery_head`](../../../packages/core/crates/tearleads-client/src/repos/document_discovery_heads.rs) keys cached heads by document and organization |
| `PurgeJob` / `ReserveFreedIds` | [`deleteOrganizationRemoteRows`](../../../packages/api/src/workflows/billing/purge/organizationPurgeRows.ts) deletes the organization's rows and, in the same transaction, [`reservePurgedOrganizationObjects`](../../../packages/api/src/workflows/billing/purge/purgedObjectReservations.ts) writes a `purged_object_reservations` row per freed container and document id, naming the personal organization's owner; a shared organization's purge writes none |
| `OutsiderCreate` / `MemberCreate` / `ReserveForOwner` | another user's create of a copied id: [`assertCreateCanAdvanceDocumentHead`](../../../packages/api/src/workflows/documents/mutations/shared/documentRows.ts), [`assertContainerCreateIdsAvailable`](../../../packages/api/src/workflows/containers/mutations/shared/metadataDocumentReservation.ts) (a folder and its metadata id), and [`createRootContainer`](../../../packages/api/src/workflows/organizations/provision/provisionOrganizationRootRow.ts) refuse a reservation that names another user, whichever organization the create targets |
| `Recreate` / `idHolder` | the owner's queued recovery creates, which consume the reservation in their own transaction; another owner device's create then adopts that copy through [`adopt_conflicted_document_manifest`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_doc_adopt.rs) or [`verify_adoptable_self_authored_create`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/create_adoption_verify.rs) |

The two candidate identities abstract two devices sharing the same signing key.
Signature validity, old-organization binding, and response binding are
independent unconstrained booleans. Cryptography and genesis hash computation
are boundary assumptions, exercised with real signatures by runtime regressions.
The modeled API and client checks are independent: a dishonest API can return a
response without taking the provisioning action. Runtime signing permits only
private personal genesis; an ordinary organization/root signature is not
replacement intent. The domain-separated authorization commits all three
principal genesis hashes and the root manifest hash.

An old [checkpoint](../../../docs/glossary/sync.md#checkpoint) at version two
and a replacement genesis at version one model separate organization namespaces,
including reused local object IDs. Discovery covers live signed
[heads](../../../docs/glossary/sync.md#head); globally terminal signed document
purge evidence is outside this ownership comparison. The enabled-action
invariants ensure either honest device can authenticate and reset without
requiring its own
losing candidate to win. They do not claim progress under unavailable evidence,
billing, network loss, identity changes, or unfair scheduling. Durable attempt
replay, SQLite atomicity, same-epoch conflict rejection, and finalization
response checks are runtime test obligations rather than modeled transaction
internals.

Recovery starts from an active organization. The API's purged status is
unsigned, and a dishonest API may report it for an organization it never
purged. An administrator's device starts recovery on that status only for the
user's own personal organization (`RecoveryOnlyForPersonalOrganization`), so a
shared organization's members are never re-homed on the server's word.
Adoption still needs this identity's signed replacement intent, and
checkpoints survive the reset. The remaining effect of a false status on a
personal organization is that the device re-homes its own corpus into a fresh
personal organization it signed for: the server could equally withhold the
old one, so this is an availability residual, not a trust decision.

One abstract container or document id follows the purge (#3264). The honest
purge job frees it (`PurgeJob`) and reserves the purged id for the owner so no
outsider or re-invited member can squat the freed id in a later organization.
In production, replacement recovery derives fresh HKDF-SHA256 container and
document ids per replacement organization for ordinary recovered objects so the
owner's devices converge under the replacement while re-invited non-owner
members receive recreated folders as fresh shares instead of rebinding archived
pre-purge copies (#3588); the reserved-id path still protects any owner
recreation under a canonical stable id (such as the owner's personal "Me"
contact) as well as defense-in-depth against squatting old ids.
In this model, `Recreate` models an owner recreate under the reserved id after
`Reset`, and `RecreateCanProceed` checks that neither an outsider nor a
re-invited member can disable it: the reservation must exist (`ReserveFreedIds`)
and must name the owner rather than the replacement organization
(`ReserveForOwner`). Derived-id convergence and HKDF secrecy are verified by
runtime tests rather than modeled here. A dishonest API's false purged status
frees nothing, which leaves the id held by the old organization: the existing
withholding residual. Chained purges, where a replacement lapses before every
id is recovered, repeat the same step; the runtime regressions cover them,
along with each create path and the create racing the purge.

Eight negative controls independently remove client authentication, server
validation, checkpoint retention, discovery scope, seeding the winning genesis
before adoption, the personal-organization trigger guard, the reservation of
freed ids, and keying that reservation to the owner. The adversarial runtime
regressions fail when the corresponding implementation guards are removed.
