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
    SeedSyncRefusalsRemoteInput, seed_read_only_collaborator_refusal_share,
    seed_sync_refusals_owner_remote,
};
use tearleads_engine::seed::roster::{
    MemberRegistrar, RegisteredSeedMember, admit_member_to_roster_online,
};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{ContainerMutationContext, UserEncryptionTarget};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;

use crate::cmd_seed_roster::prepare_roster_state;
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase};
use crate::seed_registrar::{CliMemberRegistrar, with_factory_session};
use crate::sync_transfer::{PersonalAccountContext, resolve_personal_account};
use crate::sync_transfer_folders::{
    caller_unwrap_keys_from_sync, group_policy_refs_from_sync, user_encryption_targets_from_sync,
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

#[allow(clippy::too_many_arguments)]
pub(crate) fn seed_remote_refusal_fixtures<F: HttpPortFactory, I: CliIo>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    rng: &mut NativeRng,
    http_factory: &F,
    target_env: TargetName,
    api_origin: &str,
    account: &mut PersonalAccountContext,
    derived: &DerivedIdentity,
    accept_terms: bool,
    now_iso: &str,
    tracer: &Tracer,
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
    let caller_keys = caller_unwrap_keys_from_sync(&account.keys);
    let user_targets = user_encryption_targets_from_sync(&account.keys);
    let group_policies = group_policy_refs_from_sync(&account.keys);
    let known_keks = account.keys.flat_container_keks();
    let owner_target = user_targets
        .get(&account.author.signer_user_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing owner user encryption target from device chain.".to_owned())
        })?;
    let crypto = PureRustBulkCrypto;
    let owner_res = tracer.span("seed remote sync refusals", || {
        seed_sync_refusals_owner_remote(
            store.db_mut(),
            client,
            &crypto,
            rng,
            &mut account.keys.held_citations,
            SeedSyncRefusalsRemoteInput {
                organization_id: &org_id,
                root_id: &root_id,
                root_projection,
                trash_projection,
                signing_private_key: &derived.keys.signing_secret_key,
                guide_text: None,
                mutation_ctx: ContainerMutationContext {
                    author: &account.author,
                    caller_keys: &caller_keys,
                    user_targets: &user_targets,
                    group_policies: &group_policies,
                    signer_public_keys: &account.keys.writer_public_keys,
                    now_iso,
                },
                known_keks,
            },
        )
        .map_err(CliError::from)
    })?;

    let owner_member = RegisteredSeedMember {
        created: false,
        user_id: account.author.signer_user_id.clone(),
        organization_id: org_id.clone(),
        device_id: account.author.signer_device_id.clone(),
        signing_public_key: derived.keys.signing_public_key.clone(),
        encapsulation_public_key: derived.keys.encapsulation_public_key.clone(),
        user_encryption_public_key: owner_target.public_key.clone(),
        user_device_state_hash: owner_target.user_device_state_hash.clone(),
        user_key_epoch: u64::from(owner_target.user_key_epoch),
    };
    seed_collaborator_share(
        http_factory,
        target_env,
        api_origin,
        derived,
        &owner_member,
        &owner_target,
        accept_terms,
        now_iso,
        tracer,
        inner_io,
    )?;

    Ok(RefusalsSeedTarget {
        organization_id: org_id,
        root_id,
        target_folder_id: owner_res.sync_refusals_folder_id,
        placed_in_root: false,
    })
}

#[allow(clippy::too_many_arguments)]
fn seed_collaborator_share<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    target: TargetName,
    api_origin: &str,
    owner_derived: &DerivedIdentity,
    owner_member: &RegisteredSeedMember,
    owner_target: &UserEncryptionTarget,
    accept_terms: bool,
    now_iso: &str,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let collab_recovery_key =
        derive_collaborator_recovery_key(&owner_derived.keys.signing_secret_key)?;
    let collab_member = {
        let mut registrar =
            CliMemberRegistrar::new(http_factory, target, api_origin, accept_terms, tracer, io);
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
        api_origin,
        &collab_derived,
        Some(&collab_member.user_id),
        tracer,
        io,
        |collab_client, collab_auth, rng, _io| {
            let mut collab_store = NativeAccountStore::open_ephemeral(
                target,
                &collab_derived.signing_fingerprint,
                now_ms,
            )?;
            let res = run_collaborator_admit_and_share(
                http_factory,
                &mut collab_store,
                collab_client,
                collab_auth,
                rng,
                api_origin,
                owner_derived,
                owner_member,
                owner_target,
                &collab_derived,
                &collab_member,
                now_iso,
                tracer,
            );
            collab_store.close_now();
            res
        },
    )
}

#[allow(clippy::too_many_arguments)]
fn run_collaborator_admit_and_share<F, H, R>(
    http_factory: &F,
    collab_store: &mut NativeAccountStore,
    collab_client: &mut SyncHttpClient<'_, H, NativeClock>,
    collab_auth: &tearleads_engine::sync::auth::AuthenticatedSession,
    rng: &mut R,
    api_origin: &str,
    owner_derived: &DerivedIdentity,
    owner_member: &RegisteredSeedMember,
    owner_target: &UserEncryptionTarget,
    collab_derived: &DerivedIdentity,
    collab_member: &RegisteredSeedMember,
    now_iso: &str,
    tracer: &Tracer,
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
        collab_auth,
        collab_derived,
        None,
        "seed-sync-refusals",
        now_iso,
        tracer,
    )?;
    let admin_clock = NativeClock;
    let raw_admin_http = http_factory.create(api_origin)?;
    let mut admin_http = TracingHttpPort::new(raw_admin_http, api_origin, tracer.clone());
    let mut admin_client = AdminHttpClient::new(api_origin, &mut admin_http, &admin_clock)?;
    admin_client.set_session(collab_auth.session.clone())?;
    let prepared_roster = prepare_roster_state(
        collab_store,
        collab_client,
        &mut admin_client,
        &mut collab_account,
        collab_derived,
        api_origin,
        now_iso,
        tracer,
    )?;
    let caller_keys = caller_unwrap_keys_from_sync(&collab_account.keys);
    let mut user_targets = user_encryption_targets_from_sync(&collab_account.keys);
    let _ = user_targets.insert(owner_target.user_id.clone(), owner_target.clone());
    let group_policies = group_policy_refs_from_sync(&collab_account.keys);
    let mut known_keks = collab_account.keys.flat_container_keks();
    let mut collab_projs = collab_account.container_projections.clone();
    let mut held_citations = std::mem::take(&mut collab_account.keys.held_citations);
    let mutation_ctx = ContainerMutationContext {
        author: &collab_account.author,
        caller_keys: &caller_keys,
        user_targets: &user_targets,
        group_policies: &group_policies,
        signer_public_keys: &collab_account.keys.writer_public_keys,
        now_iso,
    };
    let crypto = PureRustBulkCrypto;
    let mut roster_ctx = prepared_roster.as_context(
        &collab_account.author.organization_id,
        api_origin,
        &collab_account,
        collab_derived,
        now_iso,
    );
    let _ = tracer.span("admit owner to collaborator organization", || {
        admit_member_to_roster_online(
            collab_store.db_mut(),
            collab_client,
            &mut admin_client,
            &crypto,
            rng,
            &mut held_citations,
            &mutation_ctx,
            &mut collab_projs,
            &mut known_keks,
            owner_member,
            "refusal-inspector",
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
    let mut already = AlreadyRegisteredRegistrar(collab_member.clone());
    let _ = seed_read_only_collaborator_refusal_share(
        collab_store.db_mut(),
        collab_client,
        &crypto,
        rng,
        &mut already,
        &mut held_citations,
        &owner_derived.keys.signing_secret_key,
        owner_target,
        &collab_account.root_id,
        &collab_root_proj,
        &collab_derived.keys.signing_secret_key,
        &mutation_ctx,
        &mut known_keks,
    )?;
    collab_account.keys.held_citations = held_citations;
    Ok(())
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
