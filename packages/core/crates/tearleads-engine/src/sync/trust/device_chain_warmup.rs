//! On-demand peer device-chain warmup for container writer projections verified
//! inside remote container mutations and group-policy rematerialization.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    get_org_observed_identity_pin, get_trusted_user_identity_pin,
};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::runner::executor_chains::register_synced_chain_signers;
use crate::sync::runner::executor_peer_warmup::decode_pin_public_keys;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::trust::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, sync_user_device_chain_for_org,
};
pub use crate::sync::trust::parse::device_chain_parse::ProjectionWireSlice;
use crate::sync::{SyncError, WriterKeyMap};

/// Lazily fetches and verifies device chains for any pinned user whose enrolled
/// device signer appears in `projections` and is not yet present in `signers`,
/// or for those in `only` if the caller trusts nobody else's signature.
///
/// Performs zero I/O when every cited device signer is already known. Callers
/// needing the warmed chains (with their org scopes) to register on a live
/// executor after a replay-tape command succeeds should call
/// [`warm_missing_projection_device_signers_for_org`].
///
/// # Errors
/// Propagates storage, HTTP transport/replay-pause, keying, rollback,
/// equivocation, and signature verification errors. Skips only unpinned users, and
/// those whom the server does not know (`404`) if this device has verified no chain
/// of theirs, so that projection verification fails closed.
#[inline]
pub(crate) fn warm_missing_projection_device_signers<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    projections: ProjectionWireSlice<'_>,
    only: Option<&StringSet>,
    signers: &mut WriterKeyMap,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let org_id = projections.first_org_id();
    warm_missing_projection_device_signers_for_org(
        storage,
        client,
        ProjectionSignerWarmup {
            organization_id: org_id,
            only,
            now_iso,
        },
        projections,
        signers,
        None,
    )
}

/// Scope and timestamp for [`warm_missing_projection_device_signers_for_org`].
#[derive(Debug, Clone, Copy)]
pub struct ProjectionSignerWarmup<'a> {
    /// Optional organization scope for organization-observed identity pins.
    pub organization_id: Option<&'a str>,
    /// Optional allow-list restricting which users' device chains are warmed.
    pub only: Option<&'a StringSet>,
    /// Current ISO-8601 wall-clock timestamp.
    pub now_iso: &'a str,
}

/// One warmed peer device chain alongside its optional organization pin scope
/// (`None` for a global pin, `Some(organization_id)` for an org-observed pin).
pub(crate) type WarmedScopedChain = (Option<String>, Vec<u8>, SyncedUserDeviceChain);

/// Like [`warm_missing_projection_device_signers`], honoring organization-scoped
/// observed pins for `scope.organization_id` and recording each warmed chain's scope
/// (`None` for a global pin, `Some(organization_id)` for an org-observed pin) in
/// `warmed_chains` when supplied.
///
/// # Errors
/// As for [`warm_missing_projection_device_signers`].
pub fn warm_missing_projection_device_signers_for_org<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    scope: ProjectionSignerWarmup<'_>,
    projections: ProjectionWireSlice<'_>,
    signers: &mut WriterKeyMap,
    warmed_chains: Option<&mut Vec<WarmedScopedChain>>,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let missing = projections.collect_missing_device_chain_users(signers);
    warm_pinned_users_device_signers_for_org(
        storage,
        client,
        scope,
        missing,
        signers,
        warmed_chains,
    )
}

/// Fetches and verifies device chains for every user in `missing_users` who
/// already has a global trusted pin or org-observed pin in `storage` (filtered
/// by `scope.only` when set) and registers their enrolled device signers in
/// `signers`.
pub(crate) fn warm_pinned_users_device_signers_for_org<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    scope: ProjectionSignerWarmup<'_>,
    mut missing: StringSet,
    signers: &mut WriterKeyMap,
    mut warmed_chains: Option<&mut Vec<WarmedScopedChain>>,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if let Some(trusted) = scope.only {
        missing.retain(|user_id| trusted.contains(user_id));
    }
    if missing.is_empty() {
        return Ok(());
    }
    let org_id = scope.organization_id.filter(|id| !id.is_empty());
    let mut scratch_histories = StringMap::new();
    for uid in missing {
        let (pin, scope_org) =
            if let Some(pin) = get_trusted_user_identity_pin(storage, client.api_origin(), &uid)? {
                (pin, None)
            } else if let Some(org) = org_id
                && let Some(pin) =
                    get_org_observed_identity_pin(storage, client.api_origin(), org, &uid)?
            {
                (pin, Some(org.to_owned()))
            } else {
                continue;
            };
        let Ok((root_sig, root_rec)) = decode_pin_public_keys(&pin) else {
            continue;
        };
        let synced = match sync_user_device_chain_for_org(
            storage,
            client,
            scope_org.as_deref(),
            SyncUserDeviceChainParams {
                user_id: &uid,
                root_signing_public_key: &root_sig,
                root_recovery_public_key: &root_rec,
                starting_chain: None,
                now_iso: scope.now_iso,
            },
        ) {
            Ok(synced) => synced,
            Err(SyncError::HttpStatus(http)) if http.status == 404 => continue,
            Err(err) => return Err(err),
        };
        register_synced_chain_signers(&mut scratch_histories, signers, &root_sig, &synced)?;
        if let Some(out) = warmed_chains.as_deref_mut() {
            out.push((scope_org, root_sig, synced));
        }
    }
    Ok(())
}
