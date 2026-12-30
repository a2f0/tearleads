//! Identity-pin resolution, root-signer warming, and refusal recording helpers
//! for [`super::PeerChainWarmupStep`].

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_org_observed_identity_pin,
    get_trusted_user_identity_pin, upsert_org_observed_identity_pin,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES};

use crate::sync::SyncError;
use crate::sync::auth::{
    ExpectedUserIdentityFingerprints, verify_and_pin_user_identity_response,
    verify_user_identity_response_unpinned,
};
use crate::sync::device_chain_step::PinScope;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::named_identity::root_signers;
use crate::sync::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::step_projection_checkpoints::record_keying_security_incident;
use crate::sync::vouched_users::of_devices;

/// Resolves an already-stored pin for `(api_origin, organization_id, user_id)`
/// alongside its [`PinScope`].
#[inline(never)]
pub(in crate::sync) fn lookup_stored_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: Option<&str>,
    user_id: &str,
) -> Result<Option<(TrustedUserIdentityPin, PinScope)>, SyncError> {
    if let Some(pin) = get_trusted_user_identity_pin(storage, api_origin, user_id)? {
        return Ok(Some((pin, PinScope::Global)));
    }
    if let Some(org_id) = organization_id.filter(|id| !id.is_empty())
        && let Some(pin) = get_org_observed_identity_pin(storage, api_origin, org_id, user_id)?
    {
        return Ok(Some((pin, PinScope::Org(org_id.to_owned()))));
    }
    Ok(None)
}

/// Verifies and stores a newly fetched `Observed` pin in either
/// `organization_observed_identity_pins` (when `organization_id` is `Some`) or
/// `trusted_user_identity_pins` (when `None`), returning `(pin, PinScope)`.
#[inline(never)]
pub(super) fn store_fetched_observed_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: Option<&str>,
    user_id: &str,
    response: &Value,
    now_iso: &str,
) -> Result<(TrustedUserIdentityPin, PinScope), SyncError> {
    if let Some(org_id) = organization_id.filter(|id| !id.is_empty()) {
        let verified = verify_user_identity_response_unpinned(
            api_origin,
            user_id,
            response,
            IdentityPinProvenance::Observed,
            now_iso,
            ExpectedUserIdentityFingerprints::default(),
        )?;
        let stored = upsert_org_observed_identity_pin(storage, org_id, &verified)?;
        let scope = if get_trusted_user_identity_pin(storage, api_origin, user_id)?.is_some() {
            PinScope::Global
        } else {
            PinScope::Org(org_id.to_owned())
        };
        return Ok((stored, scope));
    }
    let stored = verify_and_pin_user_identity_response(
        storage,
        api_origin,
        user_id,
        response,
        IdentityPinProvenance::Observed,
        now_iso,
    )?;
    Ok((stored, PinScope::Global))
}

/// Records why the devices that the server gave for `user_id` were refused. Whoever records
/// the error that this returns adds to the same incident.
pub(in crate::sync) fn record_refusal<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    user_id: &str,
    err: SyncError,
) -> SyncError {
    let err = of_devices(user_id, err);
    record_keying_security_incident(
        deps.storage,
        Some(deps.env.api_origin),
        "container.recipient.verify",
        "user",
        Some(user_id),
        None,
        &err,
        deps.env.now_iso,
    );
    err
}

/// Pre-registers root ML-DSA-87 signing keys for any candidate `user_id`
/// already pinned globally or in `organization_id`, avoiding an unnecessary
/// `GET /auth/device-states/{userId}` round trip when cited signatures were
/// authored by the user's root key rather than an enrolled device.
pub(in crate::sync) fn warm_pinned_root_signers_from_storage<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    organization_id: Option<&str>,
    candidates: &[String],
) -> Result<(), SyncError> {
    let org_id = organization_id.filter(|id| !id.is_empty());
    for uid in candidates {
        if let Some((pin, pin_scope)) =
            lookup_stored_pin(deps.storage, deps.env.api_origin, org_id, uid)?
            && let Ok((root_sig, _)) = decode_pin_public_keys(&pin)
        {
            let _ = register_root_signer_keys(deps.exec, pin_scope.as_org(), uid, &root_sig);
        }
    }
    Ok(())
}

pub(crate) fn decode_pin_public_keys(
    pin: &TrustedUserIdentityPin,
) -> Result<(Vec<u8>, Vec<u8>), SyncError> {
    let signing_pk = decode_canonical_base64(&pin.signing_public_key)
        .ok_or_else(|| SyncError::crypto("pinned signing_public_key is not canonical base64"))?;
    let recovery_pk = decode_canonical_base64(&pin.encapsulation_public_key).ok_or_else(|| {
        SyncError::crypto("pinned encapsulation_public_key is not canonical base64")
    })?;
    if signing_pk.len() != ML_DSA87_PUBLIC_KEY_BYTES
        || recovery_pk.len() != ML_KEM1024_PUBLIC_KEY_BYTES
    {
        return Err(SyncError::crypto(
            "pinned user identity keys have invalid lengths",
        ));
    }
    Ok((signing_pk, recovery_pk))
}

#[inline(never)]
pub(super) fn register_root_signer_keys(
    exec: &mut DefaultSyncLaneExecutor,
    organization_id: Option<&str>,
    user_id: &str,
    root_signing_pk: &[u8],
) -> Result<(), SyncError> {
    for (id, key) in root_signers(user_id, root_signing_pk) {
        if let Some(org_id) = organization_id {
            exec.register_org_trusted_signer_key(org_id, id, key)?;
        } else {
            exec.register_trusted_signer_key(id, key)?;
        }
    }
    Ok(())
}

pub(super) fn is_skippable_best_effort_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if http.status < 500 && !matches!(http.status, 401 | 408 | 429)
    ) || matches!(
        err,
        SyncError::Keying(_)
            | SyncError::Crypto(_)
            | SyncError::Protocol(_)
            | SyncError::EmptyDeviceChain
            | SyncError::Core(_)
    )
}
