//! Identity-pin resolution, root-signer warming, and refusal recording helpers
//! for [`super::PeerChainWarmupStep`].

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_org_observed_identity_pin,
    get_trusted_user_identity_pin, upsert_org_observed_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES};

use crate::sync::SyncError;
use crate::sync::auth::{ExpectedUserIdentityFingerprints, verify_user_identity_response_with_pop};
use crate::sync::device_chain_step::PinScope;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::named_identity::root_signers;
use crate::sync::runner::parse::UnverifiedPeerIdentityResponseWire;
use crate::sync::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use crate::sync::transparency_gate::{
    RootIdentityTransparencyCheck, TapeCapturedTransparency, TransparencyResponseWire,
    enforce_root_identity_transparency_with_tape,
};
use crate::sync::trust::parse::auth_parse::UserIdentityResponseWire;
use crate::sync::vouched_users::of_devices;
use crate::transparency::TransparencyEnforcementOutcome;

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

/// Outcome of verifying a fetched peer identity (including online transparency
/// enforcement when `deps.exec.transparency_manifest()` is configured).
pub(super) enum PeerIdentityTransparencyOutcome {
    /// Identity verified and held in memory (no durable pin write yet).
    Deferred(Box<TrustedUserIdentityPin>),
    /// Identity verified and atomically persisted with monotonic log pins.
    Pinned(Box<TrustedUserIdentityPin>, PinScope),
    /// A concurrent local request advanced durable log pins while in flight.
    ConcurrentPinAdvance(Vec<String>),
}

/// Persists an already-verified `Observed` pin into `organization_observed_identity_pins`
/// (when `organization_id` is non-empty) or `trusted_user_identity_pins` (when `None`).
#[inline(never)]
pub(super) fn store_verified_observed_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: Option<&str>,
    user_id: &str,
    verified: &TrustedUserIdentityPin,
) -> Result<(TrustedUserIdentityPin, PinScope), SyncError> {
    if let Some(org_id) = organization_id.filter(|id| !id.is_empty()) {
        let stored = upsert_org_observed_identity_pin(storage, org_id, verified)?;
        let scope = if get_trusted_user_identity_pin(storage, api_origin, user_id)?.is_some() {
            PinScope::Global
        } else {
            PinScope::Org(org_id.to_owned())
        };
        return Ok((stored, scope));
    }
    let stored = upsert_trusted_user_identity_pin(storage, verified)?;
    Ok((stored, PinScope::Global))
}

/// Verifies a fetched peer identity response (keys, root `PoP`, and online
/// transparency proof when configured), atomically committing the pin with
/// dual transparency log pins when `defer_pin` is `false`.
#[inline(never)]
pub(super) fn enforce_peer_identity_transparency<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    organization_id: Option<&str>,
    user_id: &str,
    response: UnverifiedPeerIdentityResponseWire<'_>,
    captured_pins: Option<&TapeCapturedTransparency>,
    defer_pin: bool,
) -> Result<PeerIdentityTransparencyOutcome, SyncError> {
    let (origin, now_iso) = (deps.env.api_origin, deps.env.now_iso);
    let raw_response = response.as_value();
    let (pin, verified_pop) = verify_user_identity_response_with_pop(
        origin,
        user_id,
        UserIdentityResponseWire::from_wire(raw_response),
        IdentityPinProvenance::Observed,
        now_iso,
        ExpectedUserIdentityFingerprints::default(),
    )?;
    if let Some(manifest) = deps.exec.transparency_manifest().cloned() {
        let captured = captured_pins.ok_or_else(|| {
            SyncError::protocol("peer warmup identity response missing captured transparency pins")
        })?;
        let check = RootIdentityTransparencyCheck {
            manifest: &manifest,
            api_origin: origin,
            organization_id,
            now_iso,
            verified_pop: &verified_pop,
        };
        let outcome = enforce_root_identity_transparency_with_tape(
            deps.storage,
            captured,
            deps.exec.transparency_tape_mut(),
            &check,
            TransparencyResponseWire::from_response(raw_response),
            |tx| {
                if defer_pin {
                    Ok(None)
                } else {
                    store_verified_observed_pin(tx, origin, organization_id, user_id, &pin)
                        .map(Some)
                }
            },
        )?;
        return Ok(match outcome {
            TransparencyEnforcementOutcome::Committed { value: None, .. } => {
                PeerIdentityTransparencyOutcome::Deferred(Box::new(pin))
            }
            TransparencyEnforcementOutcome::Committed {
                value: Some((stored, scope)),
                ..
            } => PeerIdentityTransparencyOutcome::Pinned(Box::new(stored), scope),
            TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids } => {
                PeerIdentityTransparencyOutcome::ConcurrentPinAdvance(moved_log_ids)
            }
        });
    }
    if defer_pin {
        return Ok(PeerIdentityTransparencyOutcome::Deferred(Box::new(pin)));
    }
    let (stored, scope) =
        store_verified_observed_pin(deps.storage, origin, organization_id, user_id, &pin)?;
    Ok(PeerIdentityTransparencyOutcome::Pinned(
        Box::new(stored),
        scope,
    ))
}

/// Records why the devices that the server gave for `user_id` were refused. Whoever records
/// the error that this returns adds to the same incident.
pub(in crate::sync) fn record_refusal<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    user_id: &str,
    err: SyncError,
) -> SyncError {
    let err = of_devices(user_id, err);
    let subject = KeyingIncidentSubject {
        trust_domain: Some(deps.env.api_origin),
        operation: "container.recipient.verify",
        object_kind: "user",
        object_id: Some(user_id),
        organization_id: None,
    };
    record_keying_security_incident(deps.storage, &subject, &err, deps.env.now_iso);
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
            // Missing/unwitnessed proofs for an unverified PeerClaim author are
            // skipped, while TransparencySecurityViolation propagates fail-closed.
            | SyncError::TransparencyProofRefused(_)
            | SyncError::Crypto(_)
            | SyncError::Protocol(_)
            | SyncError::EmptyDeviceChain
            | SyncError::Core(_)
    )
}

/// Verified device-chain snapshot stored strictly in `scope` alongside its
/// history (never falling back from global to org-observed scope).
#[must_use]
pub(in crate::sync) fn trusted_user_chain_in_scope<'a>(
    exec: &'a DefaultSyncLaneExecutor,
    scope: &PinScope,
    user_id: &str,
) -> Option<&'a tearleads_core::keying::device::progress::UserDeviceChain> {
    exec.trusted_user_chain_in_exact_scope(scope.as_org(), user_id)
}

pub(in crate::sync) fn chain_matches_in_scope(
    exec: &DefaultSyncLaneExecutor,
    scope: &PinScope,
    user_id: &str,
    start: &tearleads_core::keying::device::progress::UserDeviceChain,
) -> bool {
    trusted_user_chain_in_scope(exec, scope, user_id).is_some_and(|chain| {
        crate::sync::f64_to_u64(chain.head_version).ok()
            == crate::sync::f64_to_u64(start.head_version).ok()
            && chain.head_state_hash == start.head_state_hash
    })
}

pub(super) fn new_pinned_device_chain_step(
    exec: &mut DefaultSyncLaneExecutor,
    organization_id: Option<String>,
    pin_scope: &PinScope,
    user_id: String,
    pin: &TrustedUserIdentityPin,
    register_root: bool,
) -> Result<Box<crate::sync::trust::device_chain_step::DeviceChainSyncStep>, SyncError> {
    let (root_signing_pk, root_recovery_pk) = decode_pin_public_keys(pin)?;
    if register_root {
        register_root_signer_keys(exec, pin_scope.as_org(), &user_id, &root_signing_pk)?;
    }
    let starting_chain = trusted_user_chain_in_scope(exec, pin_scope, &user_id).cloned();
    Ok(Box::new(
        crate::sync::trust::device_chain_step::DeviceChainSyncStep::new(
            crate::sync::trust::device_chain_step::DeviceChainTarget {
                organization_id,
                user_id,
                root_signing_public_key: root_signing_pk,
                root_recovery_public_key: root_recovery_pk,
                starting_chain,
            },
        ),
    ))
}
