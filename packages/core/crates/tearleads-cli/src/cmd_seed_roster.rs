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
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use zeroize::Zeroizing;

use crate::cmd_seed::SeedSessionParams;
use crate::cmd_seed_delegated_grants::collect_existing_custom_groups;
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

/// Reconciles organization read-model lanes, extracts verified principal policy
/// snapshots, resolves the Organization Metadata KEK, and decrypts existing
/// custom group names for `seed --roster`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_roster_state<H, HA, K>(
    store: &mut NativeAccountStore,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    account: &mut PersonalAccountContext,
    derived: &DerivedIdentity,
    api_origin: &str,
    now_iso: &str,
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
            now_iso,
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

    let organization_policy = require_policy_snapshot(
        &account.sync,
        "organization",
        &organization_id,
        "Missing verified personal organization policy snapshot.",
    )?;
    let descriptor =
        parse_organization_authority_descriptor(&organization_policy.payload_ciphertext)?;

    let admin_snap = require_policy_snapshot(
        &account.sync,
        "group",
        &descriptor.admin_group_id,
        "Missing verified Admins group policy snapshot.",
    )?;
    let member_group_policy = require_policy_snapshot(
        &account.sync,
        "group",
        &descriptor.member_group_id,
        "Missing verified Members group policy snapshot.",
    )?;

    let (group_meta_container_id, group_meta_epoch_id, group_meta_kek) =
        resolve_org_metadata_kek(store, sync_client, account, &organization_id, now_iso)?;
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
            &organization_policy,
            &admin_snap,
            &member_group_policy,
            &existing_custom_groups,
            now_iso,
        )
    })?;

    let owner_projection = build_projection_member(
        api_origin,
        &owner_user_id,
        "admin",
        &derived.keys.signing_public_key,
        &derived.keys.encapsulation_public_key,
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

#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_existing_member_targets<S, H, K>(
    sync: &mut CliSyncSession,
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    owner_user_id: &str,
    organization_policy: &CurrentPrincipalPolicySnapshot,
    admin_group_policy: &CurrentPrincipalPolicySnapshot,
    member_group_policy: &CurrentPrincipalPolicySnapshot,
    existing_custom_groups: &StringMap<CurrentPrincipalPolicySnapshot>,
    now_iso: &str,
) -> Result<(), CliError>
where
    S: tearleads_client::ports::StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut member_ids_to_resolve = BTreeSet::new();
    for entry in organization_policy
        .projection
        .iter()
        .chain(admin_group_policy.projection.iter())
        .chain(member_group_policy.projection.iter())
        .chain(
            existing_custom_groups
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

#[allow(clippy::too_many_arguments)]
pub(crate) fn invoke_seed_online_engine<F: HttpPortFactory, I: CliIo>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    admin_client: &mut AdminHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    admin_clock: NativeClock,
    rng: &mut NativeRng,
    asset_source: &mut FsSeedAssetSource,
    held_citations: &mut HeldProjectionCitations,
    online_input: SeedContinuityOnlineInput<'_>,
    prepared_roster: Option<&PreparedRosterState>,
    account: &PersonalAccountContext,
    params: &SeedSessionParams<'_>,
    http_factory: &F,
    tracer: &Tracer,
    inner_io: &mut I,
) -> Result<SeedContinuityOnlineReport, CliError> {
    let crypto = PureRustBulkCrypto;
    let mut registrar = CliMemberRegistrar::new(
        http_factory,
        params.target,
        params.api_origin,
        params.accept_terms,
        tracer,
        inner_io,
    );
    let seed_result = tracer.span("seed Continuity dataset", || {
        let (db, blobs) = store.split_mut();
        let mut on_progress = |message: &str| tracer.event(message);
        if let Some(prepared) = prepared_roster {
            let mut roster_ctx = prepared.as_context(
                &account.author.organization_id,
                params.api_origin,
                account,
                params.derived,
                load_roster_recipient_checkpoints(db, &account.author.organization_id)?,
                params.now_iso,
            );
            seed_continuity_online_with_progress(
                db,
                blobs,
                client,
                &crypto,
                rng,
                &admin_clock,
                asset_source,
                held_citations,
                online_input,
                Some((admin_client, &mut registrar, &mut roster_ctx)),
                &mut on_progress,
            )
        } else {
            type NoRoster<'r, F2, I2> = (
                &'r mut AdminHttpClient<
                    'r,
                    TracingHttpPort<<F2 as HttpPortFactory>::Port>,
                    NativeClock,
                >,
                &'r mut CliMemberRegistrar<'r, F2, I2>,
                &'r mut RosterProvisioningContext<'r>,
            );
            seed_continuity_online_with_progress(
                db,
                blobs,
                client,
                &crypto,
                rng,
                &admin_clock,
                asset_source,
                held_citations,
                online_input,
                None::<NoRoster<'_, F, I>>,
                &mut on_progress,
            )
        }
    });
    registrar.pin_registered_identities(store.db_mut(), params.now_iso)?;
    match seed_result {
        Ok(r) => Ok(r),
        Err(err) => Err(registrar
            .take_deferred_error()
            .unwrap_or_else(|| CliError::from(err))),
    }
}

pub(crate) fn with_seed_admin_client<F, T, W>(
    http_factory: &F,
    api_origin: &str,
    auth_session: &SessionContext,
    tracer: &Tracer,
    work: W,
) -> Result<T, CliError>
where
    F: HttpPortFactory,
    W: FnOnce(
        &mut AdminHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    ) -> Result<T, CliError>,
{
    let admin_clock = NativeClock;
    let raw_admin_http = http_factory.create(api_origin)?;
    let mut admin_http = TracingHttpPort::new(raw_admin_http, api_origin, tracer.clone());
    let mut admin_client = crate::online_sync_policy::new_seed_admin_client_with_manifest(
        api_origin,
        &mut admin_http,
        &admin_clock,
        auth_session,
        tracer,
        crate::io_ctx::load_env_transparency_manifest()?,
    )?;
    work(&mut admin_client)
}
