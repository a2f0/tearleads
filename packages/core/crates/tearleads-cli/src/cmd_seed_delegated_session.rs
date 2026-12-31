//! Authenticated ephemeral co-admin session execution for delegated grants
//! (`cmd_seed_delegated_grants`).

use std::collections::{BTreeMap, BTreeSet};

use tearleads_core::canonical::StringMap;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantRow, OrgDirectoryUserRow, OrgGroupMemberRow,
};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_read_model::{
    OrgReadModelReconcileOutcome, reconcile_organization_read_model,
};
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, OrganizationAuthorityDescriptor, PrincipalSigner,
    build_projection_member, parse_organization_authority_descriptor,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::roster::{
    RosterProvisioningContext, grant_folder_group_with_policy_commit_online,
    grant_folder_user_online, member_target_to_user_encryption_target,
};
use tearleads_engine::seed::spec::SeedFolderGrantSubject;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{ContainerMutationContext, GroupPrincipalPolicyRef};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use zeroize::Zeroizing;

use crate::cmd_seed_delegated_grants::{
    DelegatedGrantsReport, DelegatedGrantsScope, PendingDelegatedGrant, bootstrap_co_admin_session,
    collect_existing_custom_groups,
};
use crate::cmd_seed_roster::{
    load_roster_recipient_checkpoints, require_policy_snapshot, resolve_existing_member_targets,
    with_seed_admin_client,
};
use crate::error::CliError;
use crate::io_ctx::{DerivedIdentity, HttpPortFactory};
use crate::online_sync_keys::{CliSyncSession, mutation_context_for_scope};
use crate::trace::{Tracer, TracingHttpPort};

struct CoAdminOrgState {
    descriptor: OrganizationAuthorityDescriptor,
    organization_policy: CurrentPrincipalPolicySnapshot,
    admin_group_policy: CurrentPrincipalPolicySnapshot,
    member_group_policy: CurrentPrincipalPolicySnapshot,
    existing_custom_groups: StringMap<CurrentPrincipalPolicySnapshot>,
    directory_users: Vec<OrgDirectoryUserRow>,
    group_members: Vec<OrgGroupMemberRow>,
    existing_grants: Vec<OrgContainerGrantRow>,
    container_projections: BTreeMap<String, Value>,
}

/// Bootstraps a promoted co-admin against the owner's organization, verifies
/// principal policies, decrypts custom group names via `Organization Metadata`,
/// unwraps target folder KEKs, and commits each delegated grant.
#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_co_admin_session<F: HttpPortFactory>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    auth: &tearleads_engine::sync::auth::AuthenticatedSession,
    rng: &mut NativeRng,
    http_factory: &F,
    scope: &DelegatedGrantsScope<'_>,
    admin_derived: &DerivedIdentity,
    tasks: &[PendingDelegatedGrant],
    now_iso: &str,
    tracer: &Tracer,
) -> Result<DelegatedGrantsReport, CliError> {
    let crypto = PureRustBulkCrypto;
    let admin_user_id = auth.session.user_id.clone();
    let mut session = bootstrap_co_admin_session(
        store,
        client,
        rng,
        crypto,
        scope,
        admin_derived,
        &admin_user_id,
        now_iso,
    )?;

    with_seed_admin_client(
        http_factory,
        scope.api_origin,
        &auth.session,
        tracer,
        |admin_client| {
            let state = prepare_co_admin_org_state(
                store,
                client,
                admin_client,
                &mut session,
                crypto,
                scope,
                &admin_user_id,
                tasks,
                now_iso,
            )?;
            apply_co_admin_grant_tasks(
                store,
                client,
                admin_client,
                &mut session,
                crypto,
                rng,
                scope,
                admin_derived,
                &admin_user_id,
                state,
                tasks,
                now_iso,
            )
        },
    )
}

#[allow(clippy::too_many_arguments)]
fn prepare_co_admin_org_state<
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    session: &mut CliSyncSession,
    crypto: PureRustBulkCrypto,
    scope: &DelegatedGrantsScope<'_>,
    admin_user_id: &str,
    tasks: &[PendingDelegatedGrant],
    now_iso: &str,
) -> Result<CoAdminOrgState, CliError> {
    let org_id = scope.owner.org_id;
    let (directory_users, group_members, existing_grants) = match reconcile_organization_read_model(
        store.db_mut(),
        admin_client,
        org_id,
        admin_user_id,
        now_iso,
    )? {
        OrgReadModelReconcileOutcome::Reconciled { snapshot, .. } => (
            snapshot.directory_users,
            snapshot.group_members,
            snapshot.grants,
        ),
        OrgReadModelReconcileOutcome::AccessDenied => {
            return Err(CliError::Runtime(format!(
                "Co-admin user {admin_user_id} was denied organization admin access on {org_id}."
            )));
        }
    };
    let organization_policy = require_policy_snapshot(
        session,
        "organization",
        org_id,
        "Co-admin missing verified organization policy snapshot.",
    )?;
    let descriptor =
        parse_organization_authority_descriptor(&organization_policy.payload_ciphertext)?;
    let admin_group_policy = require_policy_snapshot(
        session,
        "group",
        &descriptor.admin_group_id,
        "Co-admin missing verified Admins group policy snapshot.",
    )?;
    let member_group_policy = require_policy_snapshot(
        session,
        "group",
        &descriptor.member_group_id,
        "Co-admin missing verified Members group policy snapshot.",
    )?;
    let _ = session.executor.verify_and_unwrap_container(
        store.db_mut(),
        client,
        &crypto,
        &mut session.held_citations,
        tearleads_engine::sync::ContainerUnwrapRequest::with_history(
            scope.org_metadata_container_id,
            now_iso,
        ),
    )?;
    let existing_custom_groups = collect_existing_custom_groups(
        &descriptor,
        org_id,
        scope.org_metadata_container_id,
        session,
    );
    resolve_existing_member_targets(
        session,
        store.db_mut(),
        client,
        org_id,
        admin_user_id,
        &organization_policy,
        &admin_group_policy,
        &member_group_policy,
        &existing_custom_groups,
        now_iso,
    )?;
    let container_projections = unwrap_co_admin_target_containers(
        store,
        client,
        session,
        crypto,
        scope,
        admin_user_id,
        &existing_custom_groups,
        tasks,
        now_iso,
    )?;
    Ok(CoAdminOrgState {
        descriptor,
        organization_policy,
        admin_group_policy,
        member_group_policy,
        existing_custom_groups,
        directory_users,
        group_members,
        existing_grants,
        container_projections,
    })
}

#[allow(clippy::too_many_arguments)]
fn unwrap_co_admin_target_containers<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    session: &mut CliSyncSession,
    crypto: PureRustBulkCrypto,
    scope: &DelegatedGrantsScope<'_>,
    admin_user_id: &str,
    existing_custom_groups: &StringMap<CurrentPrincipalPolicySnapshot>,
    tasks: &[PendingDelegatedGrant],
    now_iso: &str,
) -> Result<BTreeMap<String, Value>, CliError> {
    let org_id = scope.owner.org_id;
    let mut containers_to_unwrap: BTreeSet<String> = BTreeSet::new();
    for task in tasks {
        let _ = containers_to_unwrap.insert(task.folder_id.clone());
        match &task.grant.subject {
            SeedFolderGrantSubject::User(cid) => {
                if let Some(member) = scope.registered_members.get(cid)
                    && member.user_id != admin_user_id
                {
                    session.ensure_user_chain_resolved(
                        store.db_mut(),
                        client,
                        org_id,
                        &member.user_id,
                        now_iso,
                    )?;
                }
            }
            SeedFolderGrantSubject::Group(gname) => {
                if let Some(snap) = existing_custom_groups.get(gname) {
                    for g in &snap.grants {
                        let _ = containers_to_unwrap.insert(g.container_id.clone());
                    }
                }
            }
        }
    }
    let mut container_projections = BTreeMap::new();
    for cid in &containers_to_unwrap {
        let verified = session.executor.verify_and_unwrap_container(
            store.db_mut(),
            client,
            &crypto,
            &mut session.held_citations,
            tearleads_engine::sync::ContainerUnwrapRequest::with_history(cid, now_iso),
        )?;
        let _ = container_projections.insert(cid.clone(), verified.projection);
    }
    Ok(container_projections)
}

#[allow(clippy::too_many_arguments)]
fn apply_co_admin_grant_tasks<
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    session: &mut CliSyncSession,
    crypto: PureRustBulkCrypto,
    rng: &mut NativeRng,
    scope: &DelegatedGrantsScope<'_>,
    admin_derived: &DerivedIdentity,
    admin_user_id: &str,
    mut state: CoAdminOrgState,
    tasks: &[PendingDelegatedGrant],
    now_iso: &str,
) -> Result<DelegatedGrantsReport, CliError> {
    let org_id = scope.owner.org_id;
    let admin_projection = build_projection_member(
        scope.api_origin,
        admin_user_id,
        "admin",
        &admin_derived.keys.signing_public_key,
        &admin_derived.keys.encapsulation_public_key,
    )?;
    let known_member_targets = session.member_encryption_targets(org_id);
    let admin_enc_target = known_member_targets
        .get(admin_user_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing co-admin encryption target from device chain.".to_owned())
        })?;
    let checkpoints = load_roster_recipient_checkpoints(store.db_mut(), org_id)?;
    let mut roster_ctx = RosterProvisioningContext {
        organization_id: org_id,
        identity_trust_domain: scope.api_origin,
        signer: PrincipalSigner {
            user_id: admin_user_id,
            device_id: &session.executor.author().signer_device_id,
            signing_public_key: &admin_derived.keys.signing_public_key,
            signing_secret_key: &admin_derived.keys.signing_secret_key,
            checkpoints,
        },
        owner_signing_private_key: &admin_derived.keys.signing_secret_key,
        owner_encryption_secret_key: session
            .own_latest_encryption_secret_key
            .as_deref()
            .map(Vec::as_slice),
        owner_projection: &admin_projection,
        owner_encryption_target: &admin_enc_target,
        admin_group_id: &state.descriptor.admin_group_id,
        admin_group_head: state.admin_group_policy.head.clone(),
        admin_group_policy: state.admin_group_policy,
        member_group_id: &state.descriptor.member_group_id,
        organization_policy: state.organization_policy,
        member_group_policy: state.member_group_policy,
        existing_custom_groups: state.existing_custom_groups,
        directory_users: state.directory_users,
        group_members: state.group_members,
        known_member_targets,
        roster_profile_container_id: scope.roster_profile_container_id,
        group_metadata_key: None,
        signed_at: now_iso,
    };

    let mut held_citations = std::mem::take(&mut session.held_citations);
    let mut known_keks = session.executor.known_container_keks().clone();
    let mut group_policies_by_name = scope.group_policies_by_name.clone();
    let trust_scope = session.executor.trust_scope_for_org(Some(org_id));
    let mutation_ctx = mutation_context_for_scope(&session.executor, &trust_scope, now_iso);
    let mut report = DelegatedGrantsReport::default();
    for task in tasks {
        apply_one_co_admin_grant_task(
            store,
            client,
            admin_client,
            crypto,
            rng,
            scope,
            &mutation_ctx,
            &mut held_citations,
            &mut state.container_projections,
            &mut known_keks,
            &mut group_policies_by_name,
            &state.existing_grants,
            &mut roster_ctx,
            task,
            &mut report,
        )?;
    }
    drop(trust_scope);
    session.held_citations = held_citations;
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
fn apply_one_co_admin_grant_task<
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    crypto: PureRustBulkCrypto,
    rng: &mut NativeRng,
    scope: &DelegatedGrantsScope<'_>,
    mutation_ctx: &ContainerMutationContext<'_>,
    held_citations: &mut HeldProjectionCitations,
    container_projections: &mut BTreeMap<String, Value>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    group_policies_by_name: &mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    existing_grants: &[OrgContainerGrantRow],
    roster_ctx: &mut RosterProvisioningContext<'_>,
    task: &PendingDelegatedGrant,
    report: &mut DelegatedGrantsReport,
) -> Result<(), CliError> {
    let mut folder_proj = container_projections
        .get(&task.folder_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime(format!(
                "Co-admin missing verified projection for folder \"{}\".",
                task.folder_name
            ))
        })?;
    match &task.grant.subject {
        SeedFolderGrantSubject::Group(group_name) => {
            if grant_folder_group_with_policy_commit_online(
                store.db_mut(),
                client,
                admin_client,
                &crypto,
                rng,
                held_citations,
                mutation_ctx,
                container_projections,
                known_keks,
                &task.folder_id,
                &mut folder_proj,
                group_name,
                task.grant.access,
                group_policies_by_name,
                existing_grants,
                roster_ctx,
            )? {
                let _ = container_projections.insert(task.folder_id.clone(), folder_proj);
                report.group_grants += 1;
            }
        }
        SeedFolderGrantSubject::User(contact_id) => {
            let member = scope.registered_members.get(contact_id).ok_or_else(|| {
                CliError::Runtime(format!(
                    "Delegated direct user grant recipient {contact_id} was not provisioned."
                ))
            })?;
            let expected = member.to_encryption_target();
            if let Some(observed) = roster_ctx.known_member_targets.get(&member.user_id)
                && (observed.public_key != expected.public_key
                    || observed.user_device_state_hash != expected.user_device_state_hash
                    || observed.user_key_epoch != expected.user_key_epoch)
            {
                return Err(CliError::Runtime(format!(
                    "Server-observed encryption target for {contact_id} disagreed with provisioned member identity."
                )));
            }
            let recipient = member_target_to_user_encryption_target(&expected)?;
            if grant_folder_user_online(
                store.db_mut(),
                client,
                &crypto,
                rng,
                held_citations,
                &task.folder_id,
                &mut folder_proj,
                &recipient,
                task.grant.access,
                existing_grants,
                mutation_ctx,
                roster_ctx,
                container_projections,
                known_keks,
            )? {
                report.user_grants += 1;
            }
        }
    }
    Ok(())
}
