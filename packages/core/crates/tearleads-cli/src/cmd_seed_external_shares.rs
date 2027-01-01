//! Schema-v9 inbound external peer-organization share provisioning for
//! `tearleads seed --roster` (`spec.external_shares`).

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::deterministic::derive_member_recovery_key;
use tearleads_engine::seed::external_shares::{
    ExternalShareOnlineTarget, seed_external_share_folders_online,
};
use tearleads_engine::seed::roster::{
    MemberRegistrar, RegisteredSeedMember, RosterOnlineMutationState,
    admit_member_to_roster_online, member_target_to_user_encryption_target,
};
use tearleads_engine::seed::runner::SeedContinuityOnlineInput;
use tearleads_engine::seed::spec::SeedExternalShare;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{SyncLanePorts, UserEncryptionTarget};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;

use crate::cmd_seed_roster::{
    PrepareRosterParams, PreparedRosterState, load_roster_recipient_checkpoints,
    prepare_roster_state,
};
use crate::cmd_seed_v9::{SeedSessionParams, SeedV9Report, rename_organization_profile_online};
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase};
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_policy::{pin_self_identity, with_seed_admin_client};
use crate::recovery::{AccountStaleRetry, retry_account_on_stale_seed_state};
use crate::seed_assets::FsSeedAssetSource;
use crate::seed_registrar::{CliMemberRegistrar, with_factory_session};
use crate::sync_transfer::{
    PersonalAccountContext, ResolvePersonalAccountParams, resolve_personal_account,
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
    params: &SeedSessionParams<'_>,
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
                    ExternalShareTarget {
                        share,
                        share_index: share_idx,
                        owner,
                    },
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

#[derive(Clone, Copy)]
struct ExternalShareTarget<'a> {
    share: &'a SeedExternalShare,
    share_index: usize,
    owner: ExternalShareOwnerRef<'a>,
}

struct PeerExternalShareSession<'a, 'c, F: HttpPortFactory> {
    store: &'a mut NativeAccountStore,
    client: &'a mut SyncHttpClient<'c, TracingHttpPort<F::Port>, NativeClock>,
    auth: &'a tearleads_engine::sync::auth::AuthenticatedSession,
    rng: &'a mut tearleads_host::clock_rng::NativeRng,
    derived: &'a DerivedIdentity,
}

struct PeerFolderSeedClients<'a, 'c, 'a2, H: HttpPort + ?Sized, HA: HttpPort + ?Sized> {
    store: &'a mut NativeAccountStore,
    client: &'a mut SyncHttpClient<'c, H, NativeClock>,
    admin_client: &'a mut AdminHttpClient<'a2, HA, NativeClock>,
    rng: &'a mut tearleads_host::clock_rng::NativeRng,
    account: &'a mut PersonalAccountContext,
    derived: &'a DerivedIdentity,
}

struct PeerFolderSeedContext<'a> {
    prepared_roster: &'a PreparedRosterState,
    peer_org_id: &'a str,
    params: &'a SeedSessionParams<'a>,
    target: ExternalShareTarget<'a>,
    owner_member: &'a RegisteredSeedMember,
    owner_target: &'a UserEncryptionTarget,
}

fn provision_one_external_share<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    params: &SeedSessionParams<'_>,
    asset_source: &mut FsSeedAssetSource,
    target: ExternalShareTarget<'_>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(usize, usize), CliError> {
    let recovery_key =
        derive_member_recovery_key(&params.derived.keys.signing_secret_key, &target.share.owner)?;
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
                &mut PeerExternalShareSession {
                    store: &mut peer_store,
                    client: peer_client,
                    auth: peer_auth,
                    rng: peer_rng,
                    derived: &peer_derived,
                },
                http_factory,
                params,
                asset_source,
                target,
                tracer,
            );
            peer_store.close_now();
            run_res
        },
    )
}

fn run_peer_external_share_session<F: HttpPortFactory>(
    peer: &mut PeerExternalShareSession<'_, '_, F>,
    http_factory: &F,
    params: &SeedSessionParams<'_>,
    asset_source: &mut FsSeedAssetSource,
    target: ExternalShareTarget<'_>,
    tracer: &Tracer,
) -> Result<(usize, usize), CliError> {
    let mut peer_account = resolve_personal_account(
        peer.store,
        peer.client,
        peer.rng,
        ResolvePersonalAccountParams::new(peer.auth, peer.derived, None, "seed", params.now_iso),
        tracer,
    )?;
    let _ = rename_organization_profile_online(
        peer.store,
        peer.client,
        peer.rng,
        &mut peer_account,
        &target.share.organization_name,
        params.now_iso,
    )?;

    let peer_org_id = peer_account.author.organization_id.clone();
    let peer_derived = peer.derived;
    with_seed_admin_client(
        http_factory,
        params.api_origin,
        &peer.auth.session,
        tracer,
        |admin_client| {
            let retry_cfg = AccountStaleRetry {
                derived: peer_derived,
                resync_org_policy: true,
                stage: "external share",
                now_iso: params.now_iso,
                tracer,
            };
            retry_account_on_stale_seed_state(
                peer.store,
                peer.client,
                &mut peer_account,
                &retry_cfg,
                |peer_store, peer_client, peer_account| {
                    let prepared_roster = prepare_roster_state(
                        peer_store,
                        peer_client,
                        admin_client,
                        peer_account,
                        PrepareRosterParams {
                            derived: peer_derived,
                            api_origin: params.api_origin,
                            now_iso: params.now_iso,
                        },
                        tracer,
                    )?;
                    let (owner_member, owner_target) = resolve_live_owner_for_external_share(
                        peer_store.db_mut(),
                        peer_client,
                        &mut peer_account.sync,
                        &peer_org_id,
                        target.owner,
                        params.now_iso,
                    )?;
                    let mut clients = PeerFolderSeedClients {
                        store: peer_store,
                        client: peer_client,
                        admin_client,
                        rng: peer.rng,
                        account: peer_account,
                        derived: peer_derived,
                    };
                    let ctx = PeerFolderSeedContext {
                        prepared_roster: &prepared_roster,
                        peer_org_id: &peer_org_id,
                        params,
                        target,
                        owner_member: &owner_member,
                        owner_target: &owner_target,
                    };
                    admit_owner_and_seed_peer_folders(&mut clients, asset_source, &ctx)
                },
            )
        },
    )
}

fn admit_owner_and_seed_peer_folders<H: HttpPort + ?Sized, HA: HttpPort + ?Sized>(
    clients: &mut PeerFolderSeedClients<'_, '_, '_, H, HA>,
    asset_source: &mut FsSeedAssetSource,
    ctx: &PeerFolderSeedContext<'_>,
) -> Result<(usize, usize), CliError> {
    let crypto = PureRustBulkCrypto;
    let mut held_citations = std::mem::take(&mut clients.account.sync.held_citations);
    let mut known_keks = clients.account.sync.executor.known_container_keks().clone();
    let mut container_projections = clients.account.container_projections.clone();
    let trust_scope = clients
        .account
        .sync
        .executor
        .trust_scope_for_org(Some(ctx.peer_org_id));
    let mutation_ctx = crate::online_sync_keys::mutation_context_for_scope(
        &clients.account.sync.executor,
        &trust_scope,
        ctx.params.now_iso,
    );

    let step_res = (|| -> Result<(usize, usize), CliError> {
        let (db, blobs) = clients.store.split_mut();
        let mut lane = SyncLanePorts::new(
            db,
            clients.client,
            &crypto,
            clients.rng,
            &mut held_citations,
        );
        {
            let checkpoints = load_roster_recipient_checkpoints(lane.storage, ctx.peer_org_id)?;
            let mut roster_ctx = ctx.prepared_roster.as_context(
                ctx.peer_org_id,
                ctx.params.api_origin,
                clients.account,
                clients.derived,
                checkpoints,
                ctx.params.now_iso,
            );
            let mut mutation_state = RosterOnlineMutationState {
                mutation_ctx: &mutation_ctx,
                container_projections: &mut container_projections,
                known_keks: &mut known_keks,
            };
            let _ = admit_member_to_roster_online(
                &mut lane,
                clients.admin_client,
                &mut mutation_state,
                ctx.owner_member,
                &mut roster_ctx,
            )?;
        }

        let root_projection = container_projections
            .get(&clients.account.root_id)
            .cloned()
            .ok_or_else(|| {
                CliError::Runtime(
                    "Missing peer personal root projection for externalShare.".to_owned(),
                )
            })?;
        let epoch1_key = clients
            .account
            .sync
            .own_epoch1_encryption_secret_key
            .clone()
            .ok_or_else(|| {
                CliError::Runtime(
                    "Missing peer epoch-1 encryption key for externalShare.".to_owned(),
                )
            })?;
        let mut peer_input = SeedContinuityOnlineInput {
            organization_id: ctx.peer_org_id,
            root_id: &clients.account.root_id,
            root_projection,
            signing_private_key: &clients.derived.keys.signing_secret_key,
            epoch1_user_encryption_secret_key: epoch1_key.as_slice(),
            mutation_ctx,
            container_projections,
            known_keks,
            existing_grants: ctx.prepared_roster.existing_grants.clone(),
            reference_date: Some(ctx.params.reference_date),
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        };
        let target = ExternalShareOnlineTarget {
            assets: ctx.params.assets,
            share: ctx.target.share,
            share_index: ctx.target.share_index,
            recipient: ctx.owner_target,
            reference_date: ctx.params.reference_date,
        };
        let share_report = seed_external_share_folders_online(
            &mut lane,
            blobs,
            asset_source,
            &target,
            &mut peer_input,
        )?;
        Ok((share_report.folders_created, share_report.grants_created))
    })();
    drop(trust_scope);
    clients.account.sync.held_citations = held_citations;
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
