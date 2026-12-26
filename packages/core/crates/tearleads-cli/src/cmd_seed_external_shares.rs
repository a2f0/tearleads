//! Schema-v9 inbound external peer-organization share provisioning for
//! `tearleads seed --roster` (`spec.external_shares`).

use std::time::Duration;

use tearleads_client::ports::ClockPort;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::deterministic::derive_member_recovery_key;
use tearleads_engine::seed::external_shares::seed_external_share_folders_online;
use tearleads_engine::seed::roster::{
    MemberRegistrar, RegisteredSeedMember, admit_member_to_roster_online,
};
use tearleads_engine::seed::runner::SeedContinuityOnlineInput;
use tearleads_engine::seed::spec::SeedExternalShare;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::UserEncryptionTarget;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;

use crate::cmd_seed_roster::{load_roster_recipient_checkpoints, prepare_roster_state};
use crate::cmd_seed_v9::{SeedV9Params, SeedV9Report, rename_organization_profile_online};
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase};
use crate::seed_assets::FsSeedAssetSource;
use crate::seed_registrar::{CliMemberRegistrar, with_factory_session};
use crate::sync_transfer::{PersonalAccountContext, resolve_personal_account};
use crate::trace::{Tracer, TracingHttpPort};

/// Provisions every external peer organization in `spec.external_shares`,
/// renames its `organization_profile`, admits the owner to its `Members` group,
/// and seeds + shares each declared folder directly with the owner.
pub(crate) fn provision_external_shares_online<F: HttpPortFactory, I: CliIo>(
    account: &PersonalAccountContext,
    http_factory: &F,
    params: &SeedV9Params<'_>,
    asset_source: &mut FsSeedAssetSource,
    tracer: &Tracer,
    io: &mut I,
    report: &mut SeedV9Report,
) -> Result<(), CliError> {
    let owner_member = build_owner_as_registered_member(account, params.derived)?;
    let owner_target = build_owner_user_encryption_target(&owner_member)?;
    for (share_idx, share) in params.assets.spec.external_shares.iter().enumerate() {
        tracer.span(
            &format!(
                "provision external share \"{}\" ({})",
                share.organization_name, share.owner
            ),
            || {
                let (folders, grants) = provision_one_external_share(
                    http_factory,
                    params,
                    asset_source,
                    share,
                    share_idx,
                    &owner_member,
                    &owner_target,
                    tracer,
                    io,
                )?;
                report.external_share_folders += folders;
                report.external_share_grants += grants;
                Ok::<(), CliError>(())
            },
        )?;
    }
    Ok(())
}

fn build_owner_as_registered_member(
    account: &PersonalAccountContext,
    derived: &DerivedIdentity,
) -> Result<RegisteredSeedMember, CliError> {
    let targets = account
        .sync
        .member_encryption_targets(&account.author.organization_id);
    let own_target = targets.get(&account.author.signer_user_id).ok_or_else(|| {
        CliError::Runtime("Missing owner encryption target for externalShares.".to_owned())
    })?;
    Ok(RegisteredSeedMember {
        created: false,
        user_id: account.author.signer_user_id.clone(),
        organization_id: account.author.organization_id.clone(),
        device_id: account.author.signer_device_id.clone(),
        signing_public_key: derived.keys.signing_public_key.clone(),
        encapsulation_public_key: derived.keys.encapsulation_public_key.clone(),
        user_encryption_public_key: own_target.public_key.clone(),
        user_device_state_hash: own_target.user_device_state_hash.clone(),
        user_key_epoch: own_target.user_key_epoch,
    })
}

fn build_owner_user_encryption_target(
    member: &RegisteredSeedMember,
) -> Result<UserEncryptionTarget, CliError> {
    let user_key_epoch = u32::try_from(member.user_key_epoch)
        .ok()
        .filter(|&epoch| epoch > 0)
        .ok_or_else(|| {
            CliError::Runtime(format!(
                "Invalid owner user_key_epoch {} for externalShares.",
                member.user_key_epoch
            ))
        })?;
    Ok(UserEncryptionTarget {
        user_id: member.user_id.clone(),
        user_device_state_hash: member.user_device_state_hash.clone(),
        user_key_epoch,
        public_key: member.user_encryption_public_key.clone(),
        key_fingerprint: hex_lower(&sha256_bytes(&member.user_encryption_public_key)),
    })
}

#[allow(clippy::too_many_arguments)]
fn provision_one_external_share<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    params: &SeedV9Params<'_>,
    asset_source: &mut FsSeedAssetSource,
    share: &SeedExternalShare,
    share_index: usize,
    owner_member: &RegisteredSeedMember,
    owner_target: &UserEncryptionTarget,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(usize, usize), CliError> {
    let recovery_key =
        derive_member_recovery_key(&params.derived.keys.signing_secret_key, &share.owner)?;
    // Ensure the peer account exists even if not listed in any of the owner's groups.
    let mut registrar = CliMemberRegistrar::new(
        http_factory,
        params.target,
        params.api_origin,
        params.accept_terms,
        tracer,
        io,
    );
    let _ = registrar.register_member(&recovery_key).map_err(|err| {
        if let Some(deferred) = registrar.take_deferred_error() {
            deferred
        } else {
            CliError::from(err)
        }
    })?;
    let peer_derived = derive_identity_from_phrase(&recovery_key)?;
    let clock = NativeClock;
    let now_ms = i64::try_from(clock.now_ms()).unwrap_or(i64::MAX);

    with_factory_session(
        http_factory,
        params.api_origin,
        &peer_derived,
        None,
        tracer,
        io,
        |peer_client, peer_auth, peer_rng, _inner_io| {
            let mut peer_store = NativeAccountStore::open_ephemeral(
                params.target,
                &peer_derived.signing_fingerprint,
                now_ms,
            )?;
            let run_res = run_peer_external_share_session(
                &mut peer_store,
                peer_client,
                peer_auth,
                peer_rng,
                &peer_derived,
                http_factory,
                params,
                asset_source,
                share,
                share_index,
                owner_member,
                owner_target,
                tracer,
            );
            peer_store.close_now();
            run_res
        },
    )
}

#[allow(clippy::too_many_arguments)]
fn run_peer_external_share_session<F: HttpPortFactory>(
    peer_store: &mut NativeAccountStore,
    peer_client: &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    peer_auth: &tearleads_engine::sync::auth::AuthenticatedSession,
    peer_rng: &mut tearleads_host::clock_rng::NativeRng,
    peer_derived: &DerivedIdentity,
    http_factory: &F,
    params: &SeedV9Params<'_>,
    asset_source: &mut FsSeedAssetSource,
    share: &SeedExternalShare,
    share_index: usize,
    owner_member: &RegisteredSeedMember,
    owner_target: &UserEncryptionTarget,
    tracer: &Tracer,
) -> Result<(usize, usize), CliError> {
    let mut peer_account = resolve_personal_account(
        peer_store,
        peer_client,
        peer_rng,
        peer_auth,
        peer_derived,
        None,
        "seed",
        params.now_iso,
        tracer,
    )?;
    let _ = rename_organization_profile_online(
        peer_store,
        peer_client,
        peer_rng,
        &mut peer_account,
        &share.organization_name,
        params.now_iso,
    )?;

    let admin_clock = NativeClock;
    let raw_admin_http = http_factory.create(params.api_origin)?;
    let mut admin_http = TracingHttpPort::new(raw_admin_http, params.api_origin, tracer.clone());
    let mut admin_client = AdminHttpClient::new(params.api_origin, &mut admin_http, &admin_clock)?;
    let wait_tracer = tracer.clone();
    admin_client.set_preparation_wait_hook(move |delay_ms| {
        wait_tracer.event(&format!("waiting {delay_ms}ms for server preparation"));
        std::thread::sleep(Duration::from_millis(delay_ms.min(5_000)));
    });
    admin_client.set_session(peer_auth.session.clone())?;

    let peer_org_id = peer_account.author.organization_id.clone();
    let prepared_roster = prepare_roster_state(
        peer_store,
        peer_client,
        &mut admin_client,
        &mut peer_account,
        peer_derived,
        params.api_origin,
        params.now_iso,
        tracer,
    )?;
    peer_account.sync.ensure_user_chain_resolved(
        peer_store.db_mut(),
        peer_client,
        &peer_org_id,
        &owner_member.user_id,
        params.now_iso,
    )?;
    admit_owner_and_seed_peer_folders::<F>(
        peer_store,
        peer_client,
        &mut admin_client,
        peer_rng,
        &mut peer_account,
        peer_derived,
        &prepared_roster,
        &peer_org_id,
        params,
        asset_source,
        share,
        share_index,
        owner_member,
        owner_target,
    )
}

#[allow(clippy::too_many_arguments)]
fn admit_owner_and_seed_peer_folders<F: HttpPortFactory>(
    peer_store: &mut NativeAccountStore,
    peer_client: &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    admin_client: &mut AdminHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
    peer_rng: &mut tearleads_host::clock_rng::NativeRng,
    peer_account: &mut PersonalAccountContext,
    peer_derived: &DerivedIdentity,
    prepared_roster: &crate::cmd_seed_roster::PreparedRosterState,
    peer_org_id: &str,
    params: &SeedV9Params<'_>,
    asset_source: &mut FsSeedAssetSource,
    share: &SeedExternalShare,
    share_index: usize,
    owner_member: &RegisteredSeedMember,
    owner_target: &UserEncryptionTarget,
) -> Result<(usize, usize), CliError> {
    let crypto = PureRustBulkCrypto;
    let mut held_citations = std::mem::take(&mut peer_account.sync.held_citations);
    let mut known_keks = peer_account.sync.executor.known_container_keks().clone();
    let mut container_projections = peer_account.container_projections.clone();
    let trust_scope = peer_account
        .sync
        .executor
        .trust_scope_for_org(Some(peer_org_id));
    let mutation_ctx = crate::online_sync_keys::mutation_context_for_scope(
        &peer_account.sync.executor,
        &trust_scope,
        params.now_iso,
    );

    {
        let checkpoints = load_roster_recipient_checkpoints(peer_store.db_mut(), peer_org_id)?;
        let mut roster_ctx = prepared_roster.as_context(
            peer_org_id,
            params.api_origin,
            peer_account,
            peer_derived,
            checkpoints,
            params.now_iso,
        );
        let _ = admit_member_to_roster_online(
            peer_store.db_mut(),
            peer_client,
            admin_client,
            &crypto,
            peer_rng,
            &mut held_citations,
            &mutation_ctx,
            &mut container_projections,
            &mut known_keks,
            owner_member,
            &mut roster_ctx,
        )?;
    }

    let root_projection = container_projections
        .get(&peer_account.root_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing peer personal root projection for externalShare.".to_owned())
        })?;
    let epoch1_key = peer_account
        .sync
        .own_epoch1_encryption_secret_key
        .clone()
        .ok_or_else(|| {
            CliError::Runtime("Missing peer epoch-1 encryption key for externalShare.".to_owned())
        })?;
    let mut peer_input = SeedContinuityOnlineInput {
        organization_id: peer_org_id,
        root_id: &peer_account.root_id,
        root_projection,
        signing_private_key: &peer_derived.keys.signing_secret_key,
        epoch1_user_encryption_secret_key: epoch1_key.as_slice(),
        mutation_ctx,
        container_projections,
        known_keks,
        existing_grants: prepared_roster.existing_grants.clone(),
        reference_date: Some(params.reference_date),
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
    };
    let (db, blobs) = peer_store.split_mut();
    let share_report = seed_external_share_folders_online(
        db,
        blobs,
        peer_client,
        &crypto,
        peer_rng,
        asset_source,
        &mut held_citations,
        params.assets,
        share,
        share_index,
        owner_target,
        params.reference_date,
        &mut peer_input,
    )?;
    drop(trust_scope);
    peer_account.sync.held_citations = held_citations;
    Ok((share_report.folders_created, share_report.grants_created))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_member(user_key_epoch: u64) -> RegisteredSeedMember {
        RegisteredSeedMember {
            created: false,
            user_id: "user-maya".to_owned(),
            organization_id: "org-1".to_owned(),
            device_id: "dev-1".to_owned(),
            signing_public_key: vec![1; 32],
            encapsulation_public_key: vec![2; 32],
            user_encryption_public_key: vec![3; 64],
            user_device_state_hash: "a".repeat(64),
            user_key_epoch,
        }
    }

    #[test]
    fn build_owner_user_encryption_target_validates_epoch_and_computes_fingerprint() {
        assert!(build_owner_user_encryption_target(&sample_member(0)).is_err());
        assert!(
            build_owner_user_encryption_target(&sample_member(u64::from(u32::MAX) + 1)).is_err()
        );
        let ok = build_owner_user_encryption_target(&sample_member(2)).unwrap();
        assert_eq!(ok.user_id, "user-maya");
        assert_eq!(ok.user_key_epoch, 2);
        assert_eq!(ok.key_fingerprint, hex_lower(&sha256_bytes(&[3; 64])));
    }
}
