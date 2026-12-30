//! Schema-v9 inbound external peer-organization share provisioning for
//! `tearleads seed --roster` (`spec.external_shares`).

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::deterministic::derive_member_recovery_key;
use tearleads_engine::seed::external_shares::seed_external_share_folders_online;
use tearleads_engine::seed::roster::{
    MemberRegistrar, RegisteredSeedMember, admit_member_to_roster_online,
    member_target_to_user_encryption_target,
};
use tearleads_engine::seed::runner::SeedContinuityOnlineInput;
use tearleads_engine::seed::spec::SeedExternalShare;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::UserEncryptionTarget;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;

use crate::cmd_seed_roster::{
    load_roster_recipient_checkpoints, prepare_roster_state, with_seed_admin_client,
};
use crate::cmd_seed_v9::{SeedV9Params, SeedV9Report, rename_organization_profile_online};
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase};
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_policy::pin_self_identity;
use crate::seed_assets::FsSeedAssetSource;
use crate::seed_registrar::{CliMemberRegistrar, with_factory_session};
use crate::sync_transfer::{
    MAX_STALE_USER_RETRIES, PersonalAccountContext, refresh_stale_seed_user,
    resolve_personal_account, stale_recipient_user_id,
};
use crate::trace::{Tracer, TracingHttpPort};

/// Immutable owner account coordinates + locally derived root identity used
/// to verify the owner's live device chain freshly inside peer sessions.
#[derive(Clone, Copy)]
pub(crate) struct ExternalShareOwnerRef<'a> {
    pub(crate) user_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) device_id: &'a str,
    pub(crate) derived: &'a DerivedIdentity,
}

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
    let owner = ExternalShareOwnerRef {
        user_id: &account.author.signer_user_id,
        organization_id: &account.author.organization_id,
        device_id: &account.author.signer_device_id,
        derived: params.derived,
    };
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
                    owner,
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

/// Pins the owner's authentic root identity (`owner.derived`) in `storage`,
/// fetches and cryptographically verifies the owner's live device chain into
/// `peer_sync`, and builds fresh roster/share targets matching the peer store's checkpoints.
pub(crate) fn resolve_live_owner_for_external_share<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    peer_sync: &mut CliSyncSession,
    peer_org_id: &str,
    owner: ExternalShareOwnerRef<'_>,
    now_iso: &str,
) -> Result<(RegisteredSeedMember, UserEncryptionTarget), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let _ = pin_self_identity(
        storage,
        client.api_origin(),
        owner.user_id,
        owner.derived,
        now_iso,
    )?;
    peer_sync.refresh_user_chain(storage, client, peer_org_id, owner.user_id, now_iso)?;
    let targets = peer_sync.member_encryption_targets(peer_org_id);
    let own_target = targets.get(owner.user_id).ok_or_else(|| {
        CliError::Runtime("Missing verified owner encryption target for externalShares.".to_owned())
    })?;
    let member = RegisteredSeedMember {
        created: false,
        user_id: owner.user_id.to_owned(),
        organization_id: owner.organization_id.to_owned(),
        device_id: owner.device_id.to_owned(),
        signing_public_key: owner.derived.keys.signing_public_key.clone(),
        encapsulation_public_key: owner.derived.keys.encapsulation_public_key.clone(),
        user_encryption_public_key: own_target.public_key.clone(),
        user_device_state_hash: own_target.user_device_state_hash.clone(),
        user_key_epoch: own_target.user_key_epoch,
    };
    let target = build_owner_user_encryption_target(&member)?;
    Ok((member, target))
}

fn build_owner_user_encryption_target(
    member: &RegisteredSeedMember,
) -> Result<UserEncryptionTarget, CliError> {
    member_target_to_user_encryption_target(&member.to_encryption_target())
        .map_err(|err| CliError::Runtime(err.to_string()))
}

#[allow(clippy::too_many_arguments)]
fn provision_one_external_share<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    params: &SeedV9Params<'_>,
    asset_source: &mut FsSeedAssetSource,
    share: &SeedExternalShare,
    share_index: usize,
    owner: ExternalShareOwnerRef<'_>,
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
                owner,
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
    owner: ExternalShareOwnerRef<'_>,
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

    let peer_org_id = peer_account.author.organization_id.clone();
    with_seed_admin_client(
        http_factory,
        params.api_origin,
        &peer_auth.session,
        tracer,
        |admin_client| {
            for attempt in 0..=MAX_STALE_USER_RETRIES {
                let prepared_roster = prepare_roster_state(
                    peer_store,
                    peer_client,
                    admin_client,
                    &mut peer_account,
                    peer_derived,
                    params.api_origin,
                    params.now_iso,
                    tracer,
                )?;
                let (owner_member, owner_target) = resolve_live_owner_for_external_share(
                    peer_store.db_mut(),
                    peer_client,
                    &mut peer_account.sync,
                    &peer_org_id,
                    owner,
                    params.now_iso,
                )?;
                match admit_owner_and_seed_peer_folders::<F>(
                    peer_store,
                    peer_client,
                    admin_client,
                    peer_rng,
                    &mut peer_account,
                    peer_derived,
                    &prepared_roster,
                    &peer_org_id,
                    params,
                    asset_source,
                    share,
                    share_index,
                    &owner_member,
                    &owner_target,
                ) {
                    Ok(counts) => return Ok(counts),
                    Err(err) if attempt < MAX_STALE_USER_RETRIES => {
                        let stale_uid = stale_recipient_user_id(&err).ok_or(err)?;
                        tracer.event(&format!(
                            "refreshing stale device state for user {stale_uid} during external share"
                        ));
                        refresh_stale_seed_user(
                            peer_store,
                            peer_client,
                            &mut peer_account,
                            peer_derived,
                            &stale_uid,
                            true,
                            params.now_iso,
                        )?;
                    }
                    Err(err) => return Err(err),
                }
            }
            unreachable!("loop always returns on the final attempt")
        },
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

    let step_res = (|| -> Result<(usize, usize), CliError> {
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
                CliError::Runtime(
                    "Missing peer personal root projection for externalShare.".to_owned(),
                )
            })?;
        let epoch1_key = peer_account
            .sync
            .own_epoch1_encryption_secret_key
            .clone()
            .ok_or_else(|| {
                CliError::Runtime(
                    "Missing peer epoch-1 encryption key for externalShare.".to_owned(),
                )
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
        Ok((share_report.folders_created, share_report.grants_created))
    })();
    drop(trust_scope);
    peer_account.sync.held_citations = held_citations;
    step_res
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use tearleads_core::hash::sha256_bytes;
    use tearleads_engine::sync::hex_lower;

    pub(crate) fn sample_member(user_key_epoch: u64) -> RegisteredSeedMember {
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
