//! Roster context assembly (`RosterProvisioningContext`) for `tearleads seed --roster`.

use std::collections::BTreeSet;

use tearleads_core::canonical::StringMap;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantRow, OrgDirectoryUserRow, OrgGroupMemberRow,
};
use tearleads_engine::admin::group_metadata::GroupMetadataKey;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_read_model::{
    OrgReadModelReconcileOutcome, reconcile_organization_read_model,
};
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, PrincipalHeadRef,
    PrincipalProjectionEntry, PrincipalSigner, build_projection_member,
    parse_organization_authority_descriptor,
};
use tearleads_engine::auth::derive_organization_system_slot;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::deterministic::derive_organization_roster_profile_system_slot;
use tearleads_engine::seed::roster::RosterProvisioningContext;
use tearleads_engine::seed::runner::{
    SeedContinuityOnlineInput, SeedContinuityOnlineReport, seed_continuity_online_with_progress,
};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::SyncLanePorts;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use zeroize::Zeroizing;

use crate::cmd_seed_delegated_grants::collect_existing_custom_groups;
use crate::cmd_seed_v9::SeedSessionParams;
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory};
use crate::online_sync_keys::CliSyncSession;
use crate::seed_assets::FsSeedAssetSource;
use crate::seed_registrar::CliMemberRegistrar;
use crate::sync_transfer::PersonalAccountContext;
use crate::trace::{Tracer, TracingHttpPort};

pub(crate) const ORG_METADATA_SLOT_NAMESPACE: &str = "tearleads.organization-metadata";

/// Owned roster state prepared before borrowing [`RosterProvisioningContext`].
pub(crate) struct PreparedRosterState {
    pub(crate) owner_projection: PrincipalProjectionEntry,
    pub(crate) owner_encryption_target: MemberEncryptionTarget,
    pub(crate) admin_group_id: String,
    pub(crate) admin_group_head: PrincipalHeadRef,
    pub(crate) admin_group_policy: CurrentPrincipalPolicySnapshot,
    pub(crate) member_group_id: String,
    pub(crate) organization_policy: CurrentPrincipalPolicySnapshot,
    pub(crate) member_group_policy: CurrentPrincipalPolicySnapshot,
    pub(crate) existing_custom_groups: StringMap<CurrentPrincipalPolicySnapshot>,
    pub(crate) directory_users: Vec<OrgDirectoryUserRow>,
    pub(crate) group_members: Vec<OrgGroupMemberRow>,
    pub(crate) existing_grants: Vec<OrgContainerGrantRow>,
    pub(crate) known_member_targets: StringMap<MemberEncryptionTarget>,
    pub(crate) roster_profile_container_id: String,
    pub(crate) group_meta_container_id: String,
    pub(crate) group_meta_epoch_id: String,
    pub(crate) group_meta_kek: Zeroizing<[u8; 32]>,
}

impl PreparedRosterState {
    /// Borrows a [`RosterProvisioningContext`] referencing this state and owner keys.
    pub(crate) fn as_context<'a>(
        &'a self,
        organization_id: &'a str,
        api_origin: &'a str,
        account: &'a PersonalAccountContext,
        derived: &'a DerivedIdentity,
        checkpoints: RecipientCheckpoints,
        now_iso: &'a str,
    ) -> RosterProvisioningContext<'a> {
        RosterProvisioningContext {
            organization_id,
            identity_trust_domain: api_origin,
            signer: PrincipalSigner {
                user_id: &account.author.signer_user_id,
                device_id: &account.author.signer_device_id,
                signing_public_key: &account.author.signer_public_key,
                signing_secret_key: &account.author.signer_secret_key,
                checkpoints,
            },
            owner_signing_private_key: &derived.keys.signing_secret_key,
            owner_encryption_secret_key: account
                .sync
                .own_latest_encryption_secret_key
                .as_deref()
                .map(Vec::as_slice),
            owner_projection: &self.owner_projection,
            owner_encryption_target: &self.owner_encryption_target,
            admin_group_id: &self.admin_group_id,
            admin_group_head: self.admin_group_head.clone(),
            admin_group_policy: self.admin_group_policy.clone(),
            member_group_id: &self.member_group_id,
            organization_policy: self.organization_policy.clone(),
            member_group_policy: self.member_group_policy.clone(),
            existing_custom_groups: self.existing_custom_groups.clone(),
            directory_users: self.directory_users.clone(),
            group_members: self.group_members.clone(),
            known_member_targets: self.known_member_targets.clone(),
            roster_profile_container_id: &self.roster_profile_container_id,
            group_metadata_key: Some(GroupMetadataKey {
                organization_id,
                container_id: &self.group_meta_container_id,
                container_key_epoch_id: &self.group_meta_epoch_id,
                key_material: &self.group_meta_kek,
            }),
            signed_at: now_iso,
        }
    }
}

/// Loads recipient checkpoints scoped to `organization_id` so org-observed
/// existing members can be re-wrapped when a roster mutation rotates a group key.
pub(crate) fn load_roster_recipient_checkpoints<
    S: tearleads_client::ports::StoragePort + ?Sized,
>(
    storage: &mut S,
    organization_id: &str,
) -> Result<RecipientCheckpoints, tearleads_engine::sync::SyncError> {
    RecipientCheckpoints::load_with_identities_for_org(storage, organization_id)
}

pub(crate) fn require_policy_snapshot(
    sync: &CliSyncSession,
    kind: &str,
    id: &str,
    missing_msg: &str,
) -> Result<CurrentPrincipalPolicySnapshot, CliError> {
    sync.principal_policy_snapshots
        .get(&(kind.to_owned(), id.to_owned()))
        .cloned()
        .ok_or_else(|| CliError::Runtime(missing_msg.to_owned()))
}

/// Parameters for [`prepare_roster_state`].
#[derive(Clone, Copy)]
pub(crate) struct PrepareRosterParams<'a> {
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) api_origin: &'a str,
    pub(crate) now_iso: &'a str,
}

/// Verified principal policy snapshots whose member device chains must be resolved.
pub(crate) struct RosterMemberPolicies<'a> {
    pub(crate) organization: &'a CurrentPrincipalPolicySnapshot,
    pub(crate) admin_group: &'a CurrentPrincipalPolicySnapshot,
    pub(crate) member_group: &'a CurrentPrincipalPolicySnapshot,
    pub(crate) custom_groups: &'a StringMap<CurrentPrincipalPolicySnapshot>,
}

/// Reconciles organization read-model lanes, extracts verified principal policy
/// snapshots, resolves the Organization Metadata KEK, and decrypts existing
/// custom group names for `seed --roster`.
pub(crate) fn prepare_roster_state<H, HA, K>(
    store: &mut NativeAccountStore,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    account: &mut PersonalAccountContext,
    params: PrepareRosterParams<'_>,
    tracer: &Tracer,
) -> Result<PreparedRosterState, CliError>
where
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let organization_id = account.author.organization_id.clone();
    let owner_user_id = account.author.signer_user_id.clone();
    let (directory_users, group_members, existing_grants) = tracer.span(
        "sync org read model",
        || match reconcile_organization_read_model(
            store.db_mut(),
            admin_client,
            &organization_id,
            &owner_user_id,
            params.now_iso,
        )? {
            OrgReadModelReconcileOutcome::Reconciled { snapshot, .. } => Ok((
                snapshot.directory_users,
                snapshot.group_members,
                snapshot.grants,
            )),
            OrgReadModelReconcileOutcome::AccessDenied => Err(CliError::Runtime(
                "seed --roster requires organization admin access to the personal organization."
                    .to_owned(),
            )),
        },
    )?;

    let (organization_policy, descriptor, admin_snap, member_group_policy) =
        load_roster_policy_snapshots(&account.sync, &organization_id)?;

    let (group_meta_container_id, group_meta_epoch_id, group_meta_kek) = resolve_org_metadata_kek(
        store,
        sync_client,
        account,
        &organization_id,
        params.now_iso,
    )?;
    let existing_custom_groups = collect_existing_custom_groups(
        &descriptor,
        &organization_id,
        &group_meta_container_id,
        &account.sync,
    );
    tracer.span("resolve existing member keys", || {
        resolve_existing_member_targets(
            &mut account.sync,
            store.db_mut(),
            sync_client,
            &organization_id,
            &owner_user_id,
            &RosterMemberPolicies {
                organization: &organization_policy,
                admin_group: &admin_snap,
                member_group: &member_group_policy,
                custom_groups: &existing_custom_groups,
            },
            params.now_iso,
        )
    })?;

    let owner_projection = build_projection_member(
        params.api_origin,
        &owner_user_id,
        "admin",
        &params.derived.keys.signing_public_key,
        &params.derived.keys.encapsulation_public_key,
    )?;
    let known_member_targets = account.sync.member_encryption_targets(&organization_id);
    let owner_encryption_target = known_member_targets
        .get(&owner_user_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing owner user encryption target from device chain.".to_owned())
        })?;

    Ok(PreparedRosterState {
        owner_projection,
        owner_encryption_target,
        admin_group_id: descriptor.admin_group_id,
        admin_group_head: admin_snap.head.clone(),
        admin_group_policy: admin_snap,
        member_group_id: descriptor.member_group_id,
        organization_policy,
        member_group_policy,
        existing_custom_groups,
        directory_users,
        group_members,
        existing_grants,
        known_member_targets,
        roster_profile_container_id: find_roster_profile_container(account, &organization_id)?,
        group_meta_container_id,
        group_meta_epoch_id,
        group_meta_kek,
    })
}

fn load_roster_policy_snapshots(
    sync: &CliSyncSession,
    organization_id: &str,
) -> Result<
    (
        CurrentPrincipalPolicySnapshot,
        tearleads_engine::admin::policy_types::OrganizationAuthorityDescriptor,
        CurrentPrincipalPolicySnapshot,
        CurrentPrincipalPolicySnapshot,
    ),
    CliError,
> {
    let org = require_policy_snapshot(
        sync,
        "organization",
        organization_id,
        "Missing verified personal organization policy snapshot.",
    )?;
    let desc = parse_organization_authority_descriptor(&org.payload_ciphertext)?;
    let admin = require_policy_snapshot(
        sync,
        "group",
        &desc.admin_group_id,
        "Missing verified Admins group policy snapshot.",
    )?;
    let member = require_policy_snapshot(
        sync,
        "group",
        &desc.member_group_id,
        "Missing verified Members group policy snapshot.",
    )?;
    Ok((org, desc, admin, member))
}

fn find_roster_profile_container(
    account: &PersonalAccountContext,
    organization_id: &str,
) -> Result<String, CliError> {
    find_organization_system_container(
        account,
        organization_id,
        &derive_organization_roster_profile_system_slot(organization_id),
        "Roster Profiles",
    )
}

fn find_organization_system_container(
    account: &PersonalAccountContext,
    organization_id: &str,
    slot: &str,
    name: &str,
) -> Result<String, CliError> {
    account
        .containers
        .iter()
        .find(|c| c.organization_id == organization_id && c.system_slot.as_deref() == Some(slot))
        .map(|c| c.id.clone())
        .ok_or_else(|| CliError::Runtime(format!("Missing {name} system container.")))
}

fn resolve_org_metadata_kek<H, K>(
    store: &mut NativeAccountStore,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    account: &mut PersonalAccountContext,
    organization_id: &str,
    now_iso: &str,
) -> Result<(String, String, Zeroizing<[u8; 32]>), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let slot = derive_organization_system_slot(ORG_METADATA_SLOT_NAMESPACE, organization_id)?;
    let meta_ctr_id = find_organization_system_container(
        account,
        organization_id,
        &slot,
        "Organization Metadata",
    )?;
    let proj = account
        .container_projections
        .get(&meta_ctr_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing Organization Metadata container projection.".to_owned())
        })?;
    let epoch_id = proj
        .get("path")
        .and_then(Value::as_array)
        .and_then(|p| p.last())
        .and_then(|b| b.pointer("/state/containerKeyEpochId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CliError::Runtime(
                "Organization Metadata projection missing containerKeyEpochId.".to_owned(),
            )
        })?
        .to_owned();
    account.sync.ensure_container_kek_history(
        store.db_mut(),
        sync_client,
        &PureRustBulkCrypto,
        &meta_ctr_id,
        &proj,
        now_iso,
    )?;
    let kek = account
        .sync
        .executor
        .known_container_keks()
        .get(&epoch_id)
        .ok_or_else(|| {
            CliError::Runtime("Organization Metadata container KEK was not unwrapped.".to_owned())
        })?;
    Ok((meta_ctr_id, epoch_id, kek.clone()))
}

pub(crate) fn resolve_existing_member_targets<S, H, K>(
    sync: &mut CliSyncSession,
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    owner_user_id: &str,
    policies: &RosterMemberPolicies<'_>,
    now_iso: &str,
) -> Result<(), CliError>
where
    S: tearleads_client::ports::StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut member_ids_to_resolve = BTreeSet::new();
    for entry in policies
        .organization
        .projection
        .iter()
        .chain(policies.admin_group.projection.iter())
        .chain(policies.member_group.projection.iter())
        .chain(
            policies
                .custom_groups
                .values()
                .flat_map(|s| s.projection.iter()),
        )
    {
        if entry.user_id != owner_user_id {
            let _ = member_ids_to_resolve.insert(entry.user_id.clone());
        }
    }
    for uid in member_ids_to_resolve {
        sync.ensure_user_chain_resolved(storage, sync_client, organization_id, &uid, now_iso)?;
    }
    Ok(())
}

/// Mutable store, HTTP clients, RNG, and asset source for [`invoke_seed_online_engine`].
pub(crate) struct SeedOnlineEngineClients<'a, 'b, 'c, F: HttpPortFactory> {
    pub(crate) store: &'a mut NativeAccountStore,
    pub(crate) client: &'a mut SyncHttpClient<'b, TracingHttpPort<F::Port>, NativeClock>,
    pub(crate) admin_client: &'a mut AdminHttpClient<'c, TracingHttpPort<F::Port>, NativeClock>,
    pub(crate) rng: &'a mut NativeRng,
    pub(crate) asset_source: &'a mut FsSeedAssetSource,
}

/// Borrowed run context for [`invoke_seed_online_engine`].
pub(crate) struct SeedOnlineEngineRun<'a, F: HttpPortFactory> {
    pub(crate) prepared_roster: Option<&'a PreparedRosterState>,
    pub(crate) account: &'a PersonalAccountContext,
    pub(crate) params: &'a SeedSessionParams<'a>,
    pub(crate) http_factory: &'a F,
    pub(crate) tracer: &'a Tracer,
}

pub(crate) fn invoke_seed_online_engine<F: HttpPortFactory, I: CliIo>(
    clients: &mut SeedOnlineEngineClients<'_, '_, '_, F>,
    held_citations: &mut HeldProjectionCitations,
    online_input: SeedContinuityOnlineInput<'_>,
    run: &SeedOnlineEngineRun<'_, F>,
    inner_io: &mut I,
) -> Result<SeedContinuityOnlineReport, CliError> {
    let crypto = PureRustBulkCrypto;
    let admin_clock = NativeClock;
    let mut registrar = CliMemberRegistrar::new(
        run.http_factory,
        run.params.target,
        run.params.api_origin,
        run.params.accept_terms,
        run.tracer,
        inner_io,
    );
    let seed_result = run.tracer.span("seed Continuity dataset", || {
        let (db, blobs) = clients.store.split_mut();
        let mut on_progress = |message: &str| run.tracer.event(message);
        let mut roster_ctx = run
            .prepared_roster
            .map(|prepared| {
                Ok::<_, CliError>(prepared.as_context(
                    &run.account.author.organization_id,
                    run.params.api_origin,
                    run.account,
                    run.params.derived,
                    load_roster_recipient_checkpoints(db, &run.account.author.organization_id)?,
                    run.params.now_iso,
                ))
            })
            .transpose()?;
        let roster = roster_ctx
            .as_mut()
            .map(|ctx| (&mut *clients.admin_client, &mut registrar, ctx));
        let mut lane = SyncLanePorts::new(db, clients.client, &crypto, clients.rng, held_citations);
        seed_continuity_online_with_progress(
            &mut lane,
            blobs,
            &admin_clock,
            clients.asset_source,
            online_input,
            roster,
            &mut on_progress,
        )
        .map_err(CliError::from)
    });
    crate::seed_registrar::finalize_seed_engine_result(
        &mut registrar,
        clients.store.db_mut(),
        run.params.now_iso,
        run.tracer,
        seed_result,
    )
}
