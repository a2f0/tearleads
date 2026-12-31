//! Authenticated ephemeral co-admin session execution for delegated grants
//! (`cmd_seed_delegated_grants`).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::org_read_model::{
    OrgContainerGrantRow, OrgDirectoryUserRow, OrgGroupMemberRow,
};
use tearleads_core::canonical::StringMap;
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
    FolderGroupPolicyCommitRequest, RosterOnlineMutationState, RosterProvisioningContext,
    grant_folder_group_with_policy_commit_online, grant_folder_user_online,
};
use tearleads_engine::seed::spec::SeedFolderGrantSubject;
use tearleads_engine::sync::ContainerUnwrapRequest;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{GroupPrincipalPolicyRef, SyncLanePorts};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};

use crate::cmd_seed_delegated_grants::{
    self as delegated, CoAdminIdentity, DelegatedGrantsReport, DelegatedGrantsScope,
    PendingDelegatedGrant,
};
use crate::cmd_seed_roster::{
    RosterMemberPolicies, load_roster_recipient_checkpoints, require_policy_snapshot,
    resolve_existing_member_targets,
};
use crate::error::CliError;
use crate::io_ctx::{DerivedIdentity, HttpPortFactory};
use crate::online_sync_keys::{CliSyncSession, mutation_context_for_scope};
use crate::online_sync_policy::with_seed_admin_client;
use crate::recovery::{
    SessionRefreshContext, refresh_session_chains_and_policies,
    resolve_delegated_user_grant_recipient, retry_on_stale_seed_state,
};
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

pub(crate) struct CoAdminSessionInput<'a> {
    pub(crate) auth: &'a tearleads_engine::sync::auth::AuthenticatedSession,
    pub(crate) scope: &'a DelegatedGrantsScope<'a>,
    pub(crate) admin_derived: &'a DerivedIdentity,
    pub(crate) tasks: &'a [PendingDelegatedGrant],
    pub(crate) now_iso: &'a str,
    pub(crate) tracer: &'a Tracer,
}

struct CoAdminClients<
    'a,
    'b,
    'c,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
> {
    store: &'a mut NativeAccountStore,
    client: &'a mut SyncHttpClient<'b, H, K>,
    admin_client: &'a mut AdminHttpClient<'c, HA, K>,
    session: &'a mut CliSyncSession,
}

impl<H: HttpPort + ?Sized, HA: HttpPort + ?Sized, K: ClockPort + ?Sized>
    CoAdminClients<'_, '_, '_, H, HA, K>
{
    fn unwrap_container(&mut self, container_id: &str, now_iso: &str) -> Result<Value, CliError> {
        let verified = self.session.executor.verify_and_unwrap_container(
            self.store.db_mut(),
            self.client,
            &PureRustBulkCrypto,
            &mut self.session.held_citations,
            ContainerUnwrapRequest::with_history(container_id, now_iso),
        )?;
        Ok(verified.projection)
    }
}

struct CoAdminGrantPorts<
    'a,
    'b,
    'c,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
> {
    store: &'a mut NativeAccountStore,
    client: &'a mut SyncHttpClient<'b, H, K>,
    admin_client: &'a mut AdminHttpClient<'c, HA, K>,
    rng: &'a mut NativeRng,
}

struct CoAdminGrantState<'a> {
    mutation: RosterOnlineMutationState<'a>,
    held_citations: &'a mut HeldProjectionCitations,
    group_policies_by_name: &'a mut StringMap<GroupPrincipalPolicyRef>,
    existing_grants: &'a [OrgContainerGrantRow],
    roster_ctx: &'a mut RosterProvisioningContext<'a>,
}

/// Bootstraps a promoted co-admin against the owner's organization, verifies
/// principal policies, decrypts custom group names via `Organization Metadata`,
/// unwraps target folder KEKs, and commits each delegated grant.
pub(crate) fn execute_co_admin_session<F: HttpPortFactory>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    rng: &mut NativeRng,
    http_factory: &F,
    input: &CoAdminSessionInput<'_>,
) -> Result<DelegatedGrantsReport, CliError> {
    let admin = CoAdminIdentity {
        derived: input.admin_derived,
        user_id: &input.auth.session.user_id,
    };
    let mut session = delegated::bootstrap_co_admin_session(
        store,
        client,
        rng,
        input.scope,
        admin,
        input.now_iso,
    )?;

    with_seed_admin_client(
        http_factory,
        input.scope.api_origin,
        &input.auth.session,
        input.tracer,
        |admin_client| {
            let mut report = DelegatedGrantsReport::default();
            let mut clients = CoAdminClients {
                store,
                client,
                admin_client,
                session: &mut session,
            };
            let mut retry_ctx = (&mut clients, rng, &mut report);
            retry_on_stale_seed_state(
                &mut retry_ctx,
                |(clients, rng, rep)| {
                    let state = prepare_co_admin_org_state(clients, input, admin.user_id)?;
                    apply_co_admin_grant_tasks(clients, rng, input, admin, state, rep)
                },
                |(clients, _, _), recovery, attempt| {
                    input.tracer.event(&format!(
                        "recovering from {} during delegated grants (attempt {attempt})",
                        recovery.reason
                    ));
                    let ctx = SessionRefreshContext {
                        derived: admin.derived,
                        own_user_id: admin.user_id,
                        organization_id: input.scope.owner.org_id,
                        resync_org_policy: true,
                        now_iso: input.now_iso,
                    };
                    refresh_session_chains_and_policies(
                        clients.session,
                        clients.store.db_mut(),
                        clients.client,
                        &ctx,
                        recovery,
                    )
                },
            )?;
            Ok(report)
        },
    )
}

fn prepare_co_admin_org_state<
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    clients: &mut CoAdminClients<'_, '_, '_, H, HA, K>,
    input: &CoAdminSessionInput<'_>,
    admin_user_id: &str,
) -> Result<CoAdminOrgState, CliError> {
    let (scope, now_iso) = (input.scope, input.now_iso);
    let org_id = scope.owner.org_id;
    let OrgReadModelReconcileOutcome::Reconciled { snapshot, .. } =
        reconcile_organization_read_model(
            clients.store.db_mut(),
            clients.admin_client,
            org_id,
            admin_user_id,
            now_iso,
        )?
    else {
        return Err(CliError::Runtime(format!(
            "Co-admin user {admin_user_id} was denied organization admin access on {org_id}."
        )));
    };
    let organization_policy = require_policy_snapshot(
        clients.session,
        "organization",
        org_id,
        "Co-admin missing verified organization policy snapshot.",
    )?;
    let descriptor =
        parse_organization_authority_descriptor(&organization_policy.payload_ciphertext)?;
    let admin_group_policy = require_policy_snapshot(
        clients.session,
        "group",
        &descriptor.admin_group_id,
        "Co-admin missing verified Admins group policy snapshot.",
    )?;
    let member_group_policy = require_policy_snapshot(
        clients.session,
        "group",
        &descriptor.member_group_id,
        "Co-admin missing verified Members group policy snapshot.",
    )?;
    let _ = clients.unwrap_container(scope.org_metadata_container_id, now_iso)?;
    let existing_custom_groups = delegated::collect_existing_custom_groups(
        &descriptor,
        org_id,
        scope.org_metadata_container_id,
        clients.session,
    );
    resolve_existing_member_targets(
        clients.session,
        clients.store.db_mut(),
        clients.client,
        org_id,
        admin_user_id,
        &RosterMemberPolicies {
            organization: &organization_policy,
            admin_group: &admin_group_policy,
            member_group: &member_group_policy,
            custom_groups: &existing_custom_groups,
        },
        now_iso,
    )?;
    let container_projections =
        unwrap_co_admin_target_containers(clients, input, admin_user_id, &existing_custom_groups)?;
    Ok(CoAdminOrgState {
        descriptor,
        organization_policy,
        admin_group_policy,
        member_group_policy,
        existing_custom_groups,
        directory_users: snapshot.directory_users,
        group_members: snapshot.group_members,
        existing_grants: snapshot.grants,
        container_projections,
    })
}

fn unwrap_co_admin_target_containers<
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    clients: &mut CoAdminClients<'_, '_, '_, H, HA, K>,
    input: &CoAdminSessionInput<'_>,
    admin_user_id: &str,
    existing_custom_groups: &StringMap<CurrentPrincipalPolicySnapshot>,
) -> Result<BTreeMap<String, Value>, CliError> {
    let (scope, tasks, now_iso) = (input.scope, input.tasks, input.now_iso);
    let org_id = scope.owner.org_id;
    let mut containers_to_unwrap: BTreeSet<String> = BTreeSet::new();
    for task in tasks {
        let _ = containers_to_unwrap.insert(task.folder_id.clone());
        match &task.grant.subject {
            SeedFolderGrantSubject::User(cid) => {
                if let Some(member) = scope.registered_members.get(cid)
                    && member.user_id != admin_user_id
                {
                    clients.session.ensure_user_chain_resolved(
                        clients.store.db_mut(),
                        clients.client,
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
        let proj = clients.unwrap_container(cid, now_iso)?;
        let _ = container_projections.insert(cid.clone(), proj);
    }
    Ok(container_projections)
}

fn apply_co_admin_grant_tasks<
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    clients: &mut CoAdminClients<'_, '_, '_, H, HA, K>,
    rng: &mut NativeRng,
    input: &CoAdminSessionInput<'_>,
    admin: CoAdminIdentity<'_>,
    mut state: CoAdminOrgState,
    report: &mut DelegatedGrantsReport,
) -> Result<(), CliError> {
    let (scope, tasks, now_iso) = (input.scope, input.tasks, input.now_iso);
    let org_id = scope.owner.org_id;
    let admin_projection = build_projection_member(
        scope.api_origin,
        admin.user_id,
        "admin",
        &admin.derived.keys.signing_public_key,
        &admin.derived.keys.encapsulation_public_key,
    )?;
    let known_member_targets = clients.session.member_encryption_targets(org_id);
    let admin_enc_target = known_member_targets
        .get(admin.user_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing co-admin encryption target from device chain.".to_owned())
        })?;
    let checkpoints = load_roster_recipient_checkpoints(clients.store.db_mut(), org_id)?;
    let mut roster_ctx = RosterProvisioningContext {
        organization_id: org_id,
        identity_trust_domain: scope.api_origin,
        signer: PrincipalSigner {
            user_id: admin.user_id,
            device_id: &clients.session.executor.author().signer_device_id,
            signing_public_key: &admin.derived.keys.signing_public_key,
            signing_secret_key: &admin.derived.keys.signing_secret_key,
            checkpoints,
        },
        owner_signing_private_key: &admin.derived.keys.signing_secret_key,
        owner_encryption_secret_key: clients
            .session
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

    let mut held_citations = std::mem::take(&mut clients.session.held_citations);
    let mut known_keks = clients.session.executor.known_container_keks().clone();
    let mut group_policies_by_name = scope.group_policies_by_name.clone();
    let trust_scope = clients.session.executor.trust_scope_for_org(Some(org_id));
    let mutation_ctx = mutation_context_for_scope(&clients.session.executor, &trust_scope, now_iso);
    let apply_res = {
        let mut ports = CoAdminGrantPorts {
            store: clients.store,
            client: clients.client,
            admin_client: clients.admin_client,
            rng,
        };
        let mut grant_state = CoAdminGrantState {
            mutation: RosterOnlineMutationState {
                mutation_ctx: &mutation_ctx,
                container_projections: &mut state.container_projections,
                known_keks: &mut known_keks,
            },
            held_citations: &mut held_citations,
            group_policies_by_name: &mut group_policies_by_name,
            existing_grants: &state.existing_grants,
            roster_ctx: &mut roster_ctx,
        };
        tasks.iter().try_for_each(|task| {
            apply_one_co_admin_grant_task(&mut ports, scope, &mut grant_state, task, report)
        })
    };
    drop(trust_scope);
    clients.session.held_citations = held_citations;
    apply_res
}

fn apply_one_co_admin_grant_task<
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    ports: &mut CoAdminGrantPorts<'_, '_, '_, H, HA, K>,
    scope: &DelegatedGrantsScope<'_>,
    state: &mut CoAdminGrantState<'_>,
    task: &PendingDelegatedGrant,
    report: &mut DelegatedGrantsReport,
) -> Result<(), CliError> {
    let crypto = PureRustBulkCrypto;
    let mut folder_proj = state
        .mutation
        .container_projections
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
            let mut lane = SyncLanePorts::new(
                ports.store.db_mut(),
                ports.client,
                &crypto,
                ports.rng,
                state.held_citations,
            );
            let request = FolderGroupPolicyCommitRequest {
                folder_id: &task.folder_id,
                group_name,
                access: task.grant.access,
                existing_grants: state.existing_grants,
            };
            if grant_folder_group_with_policy_commit_online(
                &mut lane,
                ports.admin_client,
                &mut state.mutation,
                &request,
                &mut folder_proj,
                state.group_policies_by_name,
                state.roster_ctx,
            )? {
                let _ = state
                    .mutation
                    .container_projections
                    .insert(task.folder_id.clone(), folder_proj);
                report.group_grants += 1;
            }
        }
        SeedFolderGrantSubject::User(contact_id) => {
            let member = scope.registered_members.get(contact_id).ok_or_else(|| {
                CliError::Runtime(format!(
                    "Delegated direct user grant recipient {contact_id} was not provisioned."
                ))
            })?;
            let recipient = resolve_delegated_user_grant_recipient(
                contact_id,
                member,
                &state.roster_ctx.known_member_targets,
            )?;
            if grant_folder_user_online(
                ports.store.db_mut(),
                ports.client,
                &crypto,
                ports.rng,
                state.held_citations,
                &task.folder_id,
                &mut folder_proj,
                &recipient,
                task.grant.access,
                state.existing_grants,
                state.mutation.mutation_ctx,
                state.roster_ctx,
                state.mutation.container_projections,
                state.mutation.known_keks,
            )? {
                report.user_grants += 1;
            }
        }
    }
    Ok(())
}
