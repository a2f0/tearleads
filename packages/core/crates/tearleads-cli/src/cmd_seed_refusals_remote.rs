//! Remote sync-refusal fixture seeding (owner Trash + Sync Refusals folder +
//! derived read-only collaborator share) for `tearleads seed-sync-refusals`.

use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::deterministic::{
    SYNC_REFUSALS_NAMESPACE, TRASH_CONTAINER_ICON, TRASH_CONTAINER_NAME,
    derive_collaborator_recovery_key, derive_organization_trash_system_slot, derive_seed_uuid,
};
use tearleads_engine::seed::refusals::{
    SeedReadOnlyCollaboratorInput, SeedSyncRefusalsRemoteInput,
    seed_read_only_collaborator_refusal_share, seed_sync_refusals_owner_remote,
};
use tearleads_engine::seed::roster::{
    MemberRegistrar, RegisteredSeedMember, RosterOnlineMutationState, admit_member_to_roster_online,
};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::SyncLanePorts;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;

use crate::cmd_seed_external_shares::{
    ExternalShareOwnerRef, resolve_live_owner_for_external_share,
};
use crate::cmd_seed_roster::{
    PrepareRosterParams, load_roster_recipient_checkpoints, prepare_roster_state,
};
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase};
use crate::online_sync_policy::with_seed_admin_client;
use crate::recovery::{AccountStaleRetry, retry_account_on_stale_seed_state};
use crate::seed_registrar::{CliMemberRegistrar, with_factory_session};
use crate::sync_transfer::{
    PersonalAccountContext, ResolvePersonalAccountParams, resolve_personal_account,
};
use crate::trace::Tracer;
use crate::trace_http::TracingHttpPort;

pub(crate) struct RefusalsSeedTarget {
    pub(crate) organization_id: String,
    pub(crate) root_id: String,
    pub(crate) target_folder_id: String,
    pub(crate) placed_in_root: bool,
}

struct AlreadyRegisteredRegistrar(RegisteredSeedMember);

impl MemberRegistrar for AlreadyRegisteredRegistrar {
    fn register_member(&mut self, _recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        Ok(self.0.clone())
    }
}

pub(crate) fn resolve_skipped_remote_target(
    account: &PersonalAccountContext,
    signing_sk: &[u8],
) -> Result<RefusalsSeedTarget, CliError> {
    let expected_folder_id = derive_seed_uuid(
        signing_sk,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{}/folder/sync-refusals", account.root_id),
    )?;
    let existing = account
        .containers
        .iter()
        .find(|c| c.id == expected_folder_id);
    Ok(RefusalsSeedTarget {
        organization_id: account.author.organization_id.clone(),
        root_id: account.root_id.clone(),
        target_folder_id: existing.map_or_else(|| account.root_id.clone(), |c| c.id.clone()),
        placed_in_root: existing.is_none(),
    })
}

/// Parameters for [`seed_remote_refusal_fixtures`].
#[derive(Clone, Copy)]
pub(crate) struct RemoteRefusalFixturesParams<'a> {
    pub(crate) target_env: TargetName,
    pub(crate) api_origin: &'a str,
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) accept_terms: bool,
    pub(crate) now_iso: &'a str,
    pub(crate) tracer: &'a Tracer,
}

struct CollaboratorIdentity<'a> {
    auth: &'a tearleads_engine::sync::auth::AuthenticatedSession,
    derived: &'a DerivedIdentity,
    member: &'a RegisteredSeedMember,
}

pub(crate) fn seed_remote_refusal_fixtures<F: HttpPortFactory, I: CliIo>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    rng: &mut NativeRng,
    http_factory: &F,
    account: &mut PersonalAccountContext,
    params: &RemoteRefusalFixturesParams<'_>,
    inner_io: &mut I,
) -> Result<RefusalsSeedTarget, CliError> {
    let org_id = account.author.organization_id.clone();
    let root_id = account.root_id.clone();
    let root_projection = account
        .container_projections
        .get(&root_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing verified personal root projection.".to_owned())
        })?;
    let trash_id = find_trash_container_id(account, &org_id)?;
    let trash_projection = account
        .container_projections
        .get(&trash_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing verified Trash container projection.".to_owned())
        })?;
    let crypto = PureRustBulkCrypto;
    let owner_retry_cfg = AccountStaleRetry {
        derived: params.derived,
        resync_org_policy: false,
        stage: "owner refusal seed",
        now_iso: params.now_iso,
        tracer: params.tracer,
    };
    let owner_res = retry_account_on_stale_seed_state(
        store,
        client,
        account,
        &owner_retry_cfg,
        |store, client, account| {
            let known_keks = account.sync.executor.known_container_keks().clone();
            let current_root_proj = account
                .container_projections
                .get(&root_id)
                .cloned()
                .unwrap_or_else(|| root_projection.clone());
            let current_trash_proj = account
                .container_projections
                .get(&trash_id)
                .cloned()
                .unwrap_or_else(|| trash_projection.clone());
            params.tracer.span("seed remote sync refusals", || {
                let mut held_citations = std::mem::take(&mut account.sync.held_citations);
                let trust_scope = account.sync.executor.trust_scope_for_org(Some(&org_id));
                let res = seed_sync_refusals_owner_remote(
                    store.db_mut(),
                    client,
                    &crypto,
                    rng,
                    &mut held_citations,
                    SeedSyncRefusalsRemoteInput {
                        organization_id: &org_id,
                        root_id: &root_id,
                        root_projection: current_root_proj,
                        trash_projection: current_trash_proj,
                        signing_private_key: &params.derived.keys.signing_secret_key,
                        guide_text: None,
                        mutation_ctx: crate::online_sync_keys::mutation_context_for_scope(
                            &account.sync.executor,
                            &trust_scope,
                            params.now_iso,
                        ),
                        known_keks,
                    },
                )
                .map_err(CliError::from);
                drop(trust_scope);
                account.sync.held_citations = held_citations;
                res
            })
        },
    )?;

    let owner = ExternalShareOwnerRef {
        user_id: &account.author.signer_user_id,
        organization_id: &org_id,
        device_id: &account.author.signer_device_id,
        derived: params.derived,
    };
    seed_collaborator_share(http_factory, owner, params, inner_io)?;

    Ok(RefusalsSeedTarget {
        organization_id: org_id,
        root_id,
        target_folder_id: owner_res.sync_refusals_folder_id,
        placed_in_root: false,
    })
}

fn seed_collaborator_share<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    owner: ExternalShareOwnerRef<'_>,
    params: &RemoteRefusalFixturesParams<'_>,
    io: &mut I,
) -> Result<(), CliError> {
    let collab_recovery_key =
        derive_collaborator_recovery_key(&owner.derived.keys.signing_secret_key)?;
    let collab_member = {
        let mut registrar = CliMemberRegistrar::new(
            http_factory,
            params.target_env,
            params.api_origin,
            params.accept_terms,
            params.tracer,
            io,
        );
        match registrar.ensure_registered(&collab_recovery_key) {
            Ok(m) => m,
            Err(err) => return Err(registrar.take_deferred_error().unwrap_or(err)),
        }
    };
    let collab_derived = derive_identity_from_phrase(&collab_recovery_key)?;
    let clock = NativeClock;
    let now_ms = i64::try_from(clock.now_ms()).unwrap_or(i64::MAX);

    with_factory_session(
        http_factory,
        params.api_origin,
        &collab_derived,
        Some(&collab_member.user_id),
        params.tracer,
        io,
        |collab_client, collab_auth, rng, _io| {
            let mut collab_store = NativeAccountStore::open_ephemeral(
                params.target_env,
                &collab_derived.signing_fingerprint,
                now_ms,
            )?;
            let res = run_collaborator_admit_and_share(
                http_factory,
                &mut collab_store,
                collab_client,
                rng,
                owner,
                &CollaboratorIdentity {
                    auth: collab_auth,
                    derived: &collab_derived,
                    member: &collab_member,
                },
                params,
            );
            collab_store.close_now();
            res
        },
    )
}

fn run_collaborator_admit_and_share<F, H, R>(
    http_factory: &F,
    collab_store: &mut NativeAccountStore,
    collab_client: &mut SyncHttpClient<'_, H, NativeClock>,
    rng: &mut R,
    owner: ExternalShareOwnerRef<'_>,
    collab: &CollaboratorIdentity<'_>,
    params: &RemoteRefusalFixturesParams<'_>,
) -> Result<(), CliError>
where
    F: HttpPortFactory,
    H: HttpPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut collab_account = resolve_personal_account(
        collab_store,
        collab_client,
        rng,
        ResolvePersonalAccountParams::new(
            collab.auth,
            collab.derived,
            None,
            "seed-sync-refusals",
            params.now_iso,
        ),
        params.tracer,
    )?;
    let collab_org_id = collab_account.author.organization_id.clone();
    with_seed_admin_client(
        http_factory,
        params.api_origin,
        &collab.auth.session,
        params.tracer,
        |admin_client| {
            let retry_cfg = AccountStaleRetry {
                derived: collab.derived,
                resync_org_policy: true,
                stage: "refusal share",
                now_iso: params.now_iso,
                tracer: params.tracer,
            };
            retry_account_on_stale_seed_state(
                collab_store,
                collab_client,
                &mut collab_account,
                &retry_cfg,
                |collab_store, collab_client, collab_account| {
                    let prepared_roster = prepare_roster_state(
                        collab_store,
                        collab_client,
                        admin_client,
                        collab_account,
                        PrepareRosterParams {
                            derived: collab.derived,
                            api_origin: params.api_origin,
                            now_iso: params.now_iso,
                        },
                        params.tracer,
                    )?;
                    let (owner_member, owner_target) = resolve_live_owner_for_external_share(
                        collab_store.db_mut(),
                        collab_client,
                        &mut collab_account.sync,
                        &collab_org_id,
                        owner,
                        params.now_iso,
                    )?;
                    let attempt_ctx = CollaboratorRefusalAttempt {
                        prepared_roster: &prepared_roster,
                        collab_org_id: &collab_org_id,
                        api_origin: params.api_origin,
                        owner,
                        owner_member: &owner_member,
                        owner_target: &owner_target,
                        collab_derived: collab.derived,
                        collab_member: collab.member,
                        now_iso: params.now_iso,
                        tracer: params.tracer,
                    };
                    admit_and_seed_collaborator_once(
                        collab_store,
                        collab_client,
                        admin_client,
                        rng,
                        collab_account,
                        &attempt_ctx,
                    )
                },
            )
        },
    )
}

struct CollaboratorRefusalAttempt<'a> {
    prepared_roster: &'a crate::cmd_seed_roster::PreparedRosterState,
    collab_org_id: &'a str,
    api_origin: &'a str,
    owner: ExternalShareOwnerRef<'a>,
    owner_member: &'a RegisteredSeedMember,
    owner_target: &'a tearleads_engine::sync::mutations::UserEncryptionTarget,
    collab_derived: &'a DerivedIdentity,
    collab_member: &'a RegisteredSeedMember,
    now_iso: &'a str,
    tracer: &'a Tracer,
}

fn admit_and_seed_collaborator_once<H, HA, R>(
    collab_store: &mut NativeAccountStore,
    collab_client: &mut SyncHttpClient<'_, H, NativeClock>,
    admin_client: &mut AdminHttpClient<'_, HA, NativeClock>,
    rng: &mut R,
    collab_account: &mut PersonalAccountContext,
    ctx: &CollaboratorRefusalAttempt<'_>,
) -> Result<(), CliError>
where
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    R: RngPort + ?Sized,
{
    let crypto = PureRustBulkCrypto;
    let mut known_keks = collab_account.sync.executor.known_container_keks().clone();
    let mut collab_projs = collab_account.container_projections.clone();
    let mut held_citations = std::mem::take(&mut collab_account.sync.held_citations);
    let collab_scope = collab_account
        .sync
        .executor
        .trust_scope_for_org(Some(ctx.collab_org_id));
    let mutation_ctx = crate::online_sync_keys::mutation_context_for_scope(
        &collab_account.sync.executor,
        &collab_scope,
        ctx.now_iso,
    );
    let step_res = (|| -> Result<(), CliError> {
        let mut roster_ctx = ctx.prepared_roster.as_context(
            ctx.collab_org_id,
            ctx.api_origin,
            collab_account,
            ctx.collab_derived,
            load_roster_recipient_checkpoints(collab_store.db_mut(), ctx.collab_org_id)?,
            ctx.now_iso,
        );
        let _ = ctx
            .tracer
            .span("admit owner to collaborator organization", || {
                let mut lane = SyncLanePorts::new(
                    collab_store.db_mut(),
                    collab_client,
                    &crypto,
                    rng,
                    &mut held_citations,
                );
                let mut mutation_state = RosterOnlineMutationState {
                    mutation_ctx: &mutation_ctx,
                    container_projections: &mut collab_projs,
                    known_keks: &mut known_keks,
                };
                admit_member_to_roster_online(
                    &mut lane,
                    admin_client,
                    &mut mutation_state,
                    ctx.owner_member,
                    &mut roster_ctx,
                )
                .map_err(CliError::from)
            })?;
        let collab_root_proj = collab_projs
            .get(&collab_account.root_id)
            .cloned()
            .ok_or_else(|| {
                CliError::Runtime("Missing collaborator personal root projection.".to_owned())
            })?;
        let mut already = AlreadyRegisteredRegistrar(ctx.collab_member.clone());
        let mut collab_lane = SyncLanePorts::new(
            collab_store.db_mut(),
            collab_client,
            &crypto,
            rng,
            &mut held_citations,
        );
        let collab_input = SeedReadOnlyCollaboratorInput {
            owner_signing_private_key: &ctx.owner.derived.keys.signing_secret_key,
            owner_target: ctx.owner_target,
            collab_root_id: &collab_account.root_id,
            collab_root_projection: &collab_root_proj,
            collab_signing_private_key: &ctx.collab_derived.keys.signing_secret_key,
            collab_mutation_ctx: &mutation_ctx,
        };
        let _ = seed_read_only_collaborator_refusal_share(
            &mut collab_lane,
            &mut already,
            &collab_input,
            &mut known_keks,
        )?;
        Ok(())
    })();
    drop(collab_scope);
    collab_account.sync.held_citations = held_citations;
    step_res
}

fn find_trash_container_id(
    account: &PersonalAccountContext,
    organization_id: &str,
) -> Result<String, CliError> {
    let expected_slot = derive_organization_trash_system_slot(organization_id);
    account
        .containers
        .iter()
        .find(|c| {
            c.parent_id.as_deref() == Some(account.root_id.as_str())
                && c.organization_id == organization_id
                && c.system_slot.as_deref() == Some(expected_slot.as_str())
                && c.display_name.as_deref() == Some(TRASH_CONTAINER_NAME)
                && c.icon.as_deref().is_none_or(|i| i == TRASH_CONTAINER_ICON)
        })
        .map(|c| c.id.clone())
        .ok_or_else(|| {
            CliError::Runtime("Could not find the personal organization's Trash folder.".to_owned())
        })
}
