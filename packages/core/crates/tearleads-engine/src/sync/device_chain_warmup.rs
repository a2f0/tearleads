//! On-demand peer device-chain warmup for container writer projections verified
//! inside remote container mutations and group-policy rematerialization.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    get_org_observed_identity_pin, get_trusted_user_identity_pin,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES};

use super::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, sync_user_device_chain_for_org,
};
use super::executor::projection_org_id;
use super::executor_chains::register_synced_chain_signers;
use super::executor_peer_collect::collect_missing_projection_device_chain_users;
use super::http::SyncHttpClient;
use super::{SyncError, WriterKeyMap};

/// Lazily fetches and verifies device chains for any pinned user whose enrolled
/// device signer appears in `projections` and is not yet present in `signers`,
/// or for those in `only` if the caller trusts nobody else's signature.
///
/// Performs zero I/O when every cited device signer is already known. Any newly
/// synced `(root_signing_public_key, SyncedUserDeviceChain)` pairs are appended
/// to `warmed_chains` so callers running under a replay-tape HTTP port can
/// register them on the live executor only after the whole command succeeds.
///
/// # Errors
/// Propagates storage, HTTP transport/replay-pause, keying, rollback,
/// equivocation, and signature verification errors. Skips only unpinned users, and
/// those whom the server does not know (`404`) if this device has verified no chain
/// of theirs, so that projection verification fails closed.
#[inline]
pub fn warm_missing_projection_device_signers<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    projections: &[&Value],
    only: Option<&StringSet>,
    signers: &mut WriterKeyMap,
    warmed_chains: &mut Vec<(Vec<u8>, SyncedUserDeviceChain)>,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut scoped = Vec::new();
    let org_id = projections.iter().find_map(|p| projection_org_id(p));
    warm_missing_projection_device_signers_for_org(
        storage,
        client,
        org_id,
        projections,
        only,
        signers,
        &mut scoped,
        now_iso,
    )?;
    for (_, root_sig, synced) in scoped {
        warmed_chains.push((root_sig, synced));
    }
    Ok(())
}

/// Like [`warm_missing_projection_device_signers`], honoring organization-scoped
/// observed pins for `organization_id` and recording each warmed chain's scope
/// (`None` for a global pin, `Some(organization_id)` for an org-observed pin).
///
/// # Errors
/// As for [`warm_missing_projection_device_signers`].
#[allow(clippy::too_many_arguments)]
pub fn warm_missing_projection_device_signers_for_org<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: Option<&str>,
    projections: &[&Value],
    only: Option<&StringSet>,
    signers: &mut WriterKeyMap,
    warmed_chains: &mut Vec<(Option<String>, Vec<u8>, SyncedUserDeviceChain)>,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut missing = StringSet::new();
    for proj in projections {
        missing.extend(collect_missing_projection_device_chain_users(proj, signers));
    }
    if let Some(trusted) = only {
        missing.retain(|user_id| trusted.contains(user_id));
    }
    if missing.is_empty() {
        return Ok(());
    }
    let org_id = organization_id.filter(|id| !id.is_empty());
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
        let (Some(root_sig), Some(root_rec)) = (
            decode_canonical_base64(&pin.signing_public_key),
            decode_canonical_base64(&pin.encapsulation_public_key),
        ) else {
            continue;
        };
        if root_sig.len() != ML_DSA87_PUBLIC_KEY_BYTES
            || root_rec.len() != ML_KEM1024_PUBLIC_KEY_BYTES
        {
            continue;
        }
        let synced = match sync_user_device_chain_for_org(
            storage,
            client,
            scope_org.as_deref(),
            SyncUserDeviceChainParams {
                user_id: &uid,
                root_signing_public_key: &root_sig,
                root_recovery_public_key: &root_rec,
                starting_chain: None,
                now_iso,
            },
        ) {
            Ok(synced) => synced,
            Err(SyncError::HttpStatus { status: 404, .. }) => continue,
            Err(err) => return Err(err),
        };
        register_synced_chain_signers(&mut scratch_histories, signers, &root_sig, &synced)?;
        warmed_chains.push((scope_org, root_sig, synced));
    }
    Ok(())
}
