//! Verified device-chain, principal-policy, and container-projection refresh
//! routines invoked by [`super::retry_on_stale_seed_state`].

use std::collections::BTreeSet;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::policy_types::MemberEncryptionTarget;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::roster::{
    RegisteredSeedMember, member_target_to_user_encryption_target,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::UserEncryptionTarget;
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_orgs::sync_principal_and_unwrap;
use crate::online_sync_policy::{open_own_device_keys, sync_own_device_chain};
use crate::sync_transfer::PersonalAccountContext;
use crate::trace::Tracer;

use super::{SeedStaleRecovery, UserRefreshGate, retry_on_stale_seed_state};

/// Pins a user's locally known authentic root ML-DSA-87 + ML-KEM-1024 public
/// keys (`SelfPin`) so subsequent device-chain verification binds strictly to
/// those root keys rather than trusting an unverified server-served bundle.
pub(crate) fn pin_known_root_identity<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    signing_public_key: &[u8],
    encapsulation_public_key: &[u8],
    now_iso: &str,
) -> Result<String, CliError> {
    let root_sign_fp = hex_lower(&sha256_bytes(signing_public_key));
    let root_enc_fp = hex_lower(&sha256_bytes(encapsulation_public_key));
    let _ = upsert_trusted_user_identity_pin(
        storage,
        &TrustedUserIdentityPin {
            identity_trust_domain: api_origin.to_owned(),
            user_id: user_id.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(signing_public_key),
            signing_key_fingerprint: root_sign_fp,
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(encapsulation_public_key),
            encapsulation_key_fingerprint: root_enc_fp.clone(),
            first_seen_at: now_iso.to_owned(),
            provenance: IdentityPinProvenance::SelfPin,
        },
    )?;
    Ok(root_enc_fp)
}

/// Pins every provisioned roster member's authentic locally-derived root keys
/// (`SelfPin`) into `storage` so co-admin sessions verify live member chains
/// against their authentic roots rather than trusting server-observed bundles.
pub(crate) fn pin_registered_member_identities<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    members: &StringMap<RegisteredSeedMember>,
    now_iso: &str,
) -> Result<(), CliError> {
    for member in members.values() {
        let _ = pin_known_root_identity(
            storage,
            api_origin,
            &member.user_id,
            &member.signing_public_key,
            &member.encapsulation_public_key,
            now_iso,
        )?;
    }
    Ok(())
}

/// Refreshes the authenticated caller's own verified device chain and opened
/// user key epochs after a concurrent device pairing or key-epoch rotation.
pub(crate) fn refresh_own_user_chain<S, H, K, C>(
    sync: &mut CliSyncSession,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    derived: &DerivedIdentity,
    own_user_id: &str,
    now_iso: &str,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let synced = sync_own_device_chain(storage, client, derived, own_user_id, now_iso)?;
    sync.executor
        .register_synced_user_chain(&derived.keys.signing_public_key, &synced)?;
    let opened = open_own_device_keys(
        storage,
        client,
        crypto,
        derived,
        own_user_id,
        &synced,
        &mut sync
            .executor
            .caller_keys_mut()
            .user_secret_keys_by_fingerprint,
    )?;
    if opened.epoch1_secret_key.is_some() {
        sync.own_epoch1_encryption_secret_key = opened.epoch1_secret_key;
    }
    if opened.latest_secret_key.is_some() {
        sync.own_latest_encryption_secret_key = opened.latest_secret_key;
    }
    if let Some(target) = opened.latest_target {
        sync.executor.register_user_target(target);
    }
    Ok(())
}

/// Parameters controlling [`refresh_session_chains_and_policies`].
pub(crate) struct SessionRefreshContext<'a> {
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) own_user_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) resync_org_policy: bool,
    pub(crate) now_iso: &'a str,
}

/// Refreshes verified user chains and principal policies on `sync` according to
/// `recovery`. Returns `Ok(false)` when `recovery` demanded a known user match
/// or chain advancement that did not occur (failing closed on server-invented
/// stranger IDs or forged missing signers).
pub(crate) fn refresh_session_chains_and_policies<S, H, K>(
    sync: &mut CliSyncSession,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    ctx: &SessionRefreshContext<'_>,
    recovery: &SeedStaleRecovery,
) -> Result<bool, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let crypto = PureRustBulkCrypto;
    let org_opt = (!ctx.organization_id.is_empty()).then_some(ctx.organization_id);
    let filter_to_known = !matches!(recovery.user_gate, UserRefreshGate::Any);
    let require_known_match = matches!(
        recovery.user_gate,
        UserRefreshGate::KnownUserOnly | UserRefreshGate::KnownUserMustAdvance
    );
    let mut users_to_refresh = BTreeSet::new();
    let mut matched_named_user = false;
    for uid in &recovery.user_ids {
        let known = uid == ctx.own_user_id
            || sync.executor.user_target_for_org(org_opt, uid).is_some()
            || sync
                .executor
                .trusted_user_chain_for_org(org_opt, uid)
                .is_some()
            || get_trusted_user_identity_pin(storage, client.api_origin(), uid)?.is_some();
        if known || !filter_to_known {
            matched_named_user = matched_named_user || known;
            let _ = users_to_refresh.insert(uid.clone());
        }
    }
    if require_known_match && !matched_named_user {
        return Ok(false);
    }
    if recovery.refresh_own_chain {
        let _ = users_to_refresh.insert(ctx.own_user_id.to_owned());
    }

    let mut any_chain_advanced = false;
    for uid in &users_to_refresh {
        let before_hash = sync
            .executor
            .user_target_for_org(org_opt, uid)
            .map(|t| t.user_device_state_hash.clone());
        let before_signers = sync.executor.signers_for_org(org_opt).len();
        if uid == ctx.own_user_id {
            refresh_own_user_chain(
                sync,
                storage,
                client,
                &crypto,
                ctx.derived,
                uid,
                ctx.now_iso,
            )?;
        } else {
            sync.refresh_user_chain(storage, client, ctx.organization_id, uid, ctx.now_iso)?;
        }
        let after_hash = sync
            .executor
            .user_target_for_org(org_opt, uid)
            .map(|t| t.user_device_state_hash.clone());
        let after_signers = sync.executor.signers_for_org(org_opt).len();
        if after_hash != before_hash || after_signers > before_signers {
            sync.clear_signer_refresh_gate(ctx.organization_id, uid);
            any_chain_advanced = true;
        }
    }
    if recovery.user_gate == UserRefreshGate::KnownUserMustAdvance && !any_chain_advanced {
        return Ok(false);
    }

    if ctx.resync_org_policy || recovery.refresh_policies {
        sync_principal_and_unwrap(
            sync,
            storage,
            client,
            ctx.organization_id,
            "organization",
            ctx.organization_id,
            ctx.now_iso,
        )?;
    }
    sync.executor.clear_prefetched_doc_caches();
    Ok(true)
}

/// Refreshes stale verified user chains, principal policies, and cached
/// container projections on `account` before retrying an idempotent seed stage.
pub(crate) fn refresh_stale_seed_state<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    account: &mut PersonalAccountContext,
    derived: &DerivedIdentity,
    recovery: &SeedStaleRecovery,
    resync_org_policy: bool,
    now_iso: &str,
) -> Result<bool, CliError> {
    let org_id = account.author.organization_id.clone();
    let own_uid = account.author.signer_user_id.clone();
    let progressed = refresh_session_chains_and_policies(
        &mut account.sync,
        store.db_mut(),
        client,
        &SessionRefreshContext {
            derived,
            own_user_id: &own_uid,
            organization_id: &org_id,
            resync_org_policy,
            now_iso,
        },
        recovery,
    )?;
    if !progressed {
        return Ok(false);
    }
    let crypto = PureRustBulkCrypto;
    account.containers = list_all_containers(store.db_mut())?
        .into_iter()
        .filter(|c| c.organization_id == org_id)
        .collect();
    account.container_projections.clear();
    let mut refresh_ids: Vec<String> = account
        .containers
        .iter()
        .filter(|c| c.id == account.root_id || c.system_slot.is_some())
        .map(|c| c.id.clone())
        .collect();
    if !refresh_ids.iter().any(|id| id == &account.root_id) {
        refresh_ids.push(account.root_id.clone());
    }
    for cid in refresh_ids {
        let verified = account.sync.executor.verify_and_unwrap_container(
            store.db_mut(),
            client,
            &crypto,
            &mut account.sync.held_citations,
            tearleads_engine::sync::ContainerUnwrapRequest::with_history(&cid, now_iso),
        )?;
        let _ = account
            .container_projections
            .insert(cid, verified.projection);
    }
    Ok(true)
}

/// Configuration for [`retry_account_on_stale_seed_state`].
pub(crate) struct AccountStaleRetry<'a> {
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) resync_org_policy: bool,
    pub(crate) stage: &'a str,
    pub(crate) now_iso: &'a str,
    pub(crate) tracer: &'a Tracer,
}

/// Runs `op` on `(store, client, account)` retrying on stale recipient, policy,
/// or container errors via [`refresh_stale_seed_state`].
pub(crate) fn retry_account_on_stale_seed_state<H, K, T, F>(
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    account: &mut PersonalAccountContext,
    cfg: &AccountStaleRetry<'_>,
    mut op: F,
) -> Result<T, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    F: FnMut(
        &mut NativeAccountStore,
        &mut SyncHttpClient<'_, H, K>,
        &mut PersonalAccountContext,
    ) -> Result<T, CliError>,
{
    let mut state = (store, client, account);
    retry_on_stale_seed_state(
        &mut state,
        |(s, c, a)| op(s, c, a),
        |(s, c, a), recovery, attempt| {
            cfg.tracer.event(&format!(
                "recovering from {} during {} (attempt {attempt})",
                recovery.reason, cfg.stage
            ));
            refresh_stale_seed_state(
                s,
                c,
                a,
                cfg.derived,
                recovery,
                cfg.resync_org_policy,
                cfg.now_iso,
            )
        },
    )
}

/// Validates and selects the current encryption target for a delegated direct
/// user grant after the member's authentic root keys were pinned as `SelfPin`:
/// - Rejects any epoch downgrade (`observed.user_key_epoch < expected.user_key_epoch`).
/// - Rejects any same-epoch ML-KEM public key mismatch (`observed.public_key != expected.public_key`).
/// - Prefers the freshly verified `observed` target when the member onboarded
///   a new device or rotated to a newer key epoch signed by their pinned root key.
pub(crate) fn resolve_delegated_user_grant_recipient(
    contact_id: &str,
    member: &RegisteredSeedMember,
    known_member_targets: &StringMap<MemberEncryptionTarget>,
) -> Result<UserEncryptionTarget, CliError> {
    let expected = member.to_encryption_target();
    let chosen = match known_member_targets.get(&member.user_id) {
        Some(observed) => {
            if observed.user_key_epoch < expected.user_key_epoch {
                return Err(CliError::Runtime(format!(
                    "Server-observed encryption target for {contact_id} regressed user key epoch ({} < {}).",
                    observed.user_key_epoch, expected.user_key_epoch
                )));
            }
            if observed.user_key_epoch == expected.user_key_epoch
                && observed.public_key != expected.public_key
            {
                return Err(CliError::Runtime(format!(
                    "Server-observed encryption target for {contact_id} disagreed with provisioned member identity."
                )));
            }
            observed
        }
        None => &expected,
    };
    Ok(member_target_to_user_encryption_target(chosen)?)
}
