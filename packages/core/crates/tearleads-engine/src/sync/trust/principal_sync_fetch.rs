//! HTTP fetch, conditional `unchanged` validation, and checkpoint advancement
//! helpers backing [`crate::sync::trust::principal_sync::sync_principal_policy`] and
//! [`sync_principal_policy_with_resolver`].

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyCheckpoint, PrincipalPolicyPin, advance_principal_policy_checkpoint_along,
    pin_principal_policy_owner,
};
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;
use tearleads_client::repos::restored_checkpoints::VerifiedState;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::transport::http::SyncHttpClient;
use crate::sync::trust::organization_admins::{
    OrganizationAdmins, expected_bundle_signer_identities,
};
use crate::sync::trust::principal_sync::{
    ExpectedPrincipalHead, PrincipalPolicySignerKey, PrincipalPolicySyncOutcome,
    verify_principal_policy_bundle_json,
};
use crate::sync::{SyncError, is_sha256_hex, validate_path_segment};

#[cfg(test)]
#[path = "principal_sync_authority_tests.rs"]
mod authority_tests;

/// Parameters for [`sync_principal_policy_with_resolver`].
#[derive(Debug, Clone, Copy)]
pub struct PrincipalPolicyResolveSyncRequest<'a> {
    /// Owning organization ID pinned to `(principal_type, principal_id)`.
    pub organization_id: &'a str,
    /// `"organization"` or `"group"`.
    pub principal_type: &'a str,
    /// Principal identifier.
    pub principal_id: &'a str,
    /// Optional expected head reference that the fetched policy chain must satisfy.
    pub expected_reference: Option<&'a ExpectedPrincipalHead>,
    /// When `true`, skips conditional `ifVersion`/`ifStateHash` headers and
    /// refuses `{ unchanged: true }` so callers without a local cached bundle
    /// always hydrate the full verified bundle.
    pub force_unconditional: bool,
    /// Current ISO-8601 timestamp for checkpoint persistence.
    pub now_iso: &'a str,
}

/// Synchronizes a principal policy bundle via `GET /principals/{type}/{id}/policy`,
/// invoking `resolve_signers` on the fetched bundle BEFORE verifying ML-DSA-87
/// signatures and advancing `principal_policy_checkpoints`.
///
/// Enables single-pass peer device-chain warming plus strict per-state
/// [`crate::sync::runner::executor_principal_signers::resolve_policy_signers_for_bundle`]
/// enforcement without checkpointing any unverified policy bundle.
///
/// # Errors
/// Returns [`SyncError`] (or the caller error `E` via `From<SyncError>`) on HTTP
/// failure, signer resolution/binding refusal, keying/signature refusal,
/// ownership conflict, rollback, or equivocation.
pub fn sync_principal_policy_with_resolver<S, H, K, E, F>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    req: &PrincipalPolicyResolveSyncRequest<'_>,
    resolve_signers: F,
) -> Result<PrincipalPolicySyncOutcome, E>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    E: From<SyncError>,
    F: FnMut(
        &mut S,
        &mut SyncHttpClient<'_, H, K>,
        &Value,
    ) -> Result<Vec<PrincipalPolicySignerKey>, E>,
{
    sync_principal_policy_inner(storage, client, req, None, false, resolve_signers)
}

/// Variant of [`sync_principal_policy_with_resolver`] that accepts an optional
/// verified [`OrganizationAdmins`] authority so custom and reserved non-admin
/// groups updated via `externalAuthority` (for example by an organization
/// co-admin) verify against the organization's verified `Admins` history, and
/// requires every policy signer's pinned identity to match the
/// `identityBundleFingerprint` committed in its authorizing projection before
/// advancing the checkpoint.
///
/// # Errors
/// Returns [`SyncError`] (or the caller error `E` via `From<SyncError>`) on HTTP
/// failure, citation/authority mismatch, signer resolution/binding refusal,
/// signer identity mismatch, keying/signature refusal, ownership conflict,
/// rollback, or equivocation.
pub fn sync_principal_policy_with_authority_and_resolver<S, H, K, E, F>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    req: &PrincipalPolicyResolveSyncRequest<'_>,
    external_authority: Option<&OrganizationAdmins>,
    resolve_signers: F,
) -> Result<PrincipalPolicySyncOutcome, E>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    E: From<SyncError>,
    F: FnMut(
        &mut S,
        &mut SyncHttpClient<'_, H, K>,
        &Value,
    ) -> Result<Vec<PrincipalPolicySignerKey>, E>,
{
    sync_principal_policy_inner(
        storage,
        client,
        req,
        external_authority,
        true,
        resolve_signers,
    )
}

fn sync_principal_policy_inner<S, H, K, E, F>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    req: &PrincipalPolicyResolveSyncRequest<'_>,
    external_authority: Option<&OrganizationAdmins>,
    verify_signer_identities: bool,
    mut resolve_signers: F,
) -> Result<PrincipalPolicySyncOutcome, E>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    E: From<SyncError>,
    F: FnMut(
        &mut S,
        &mut SyncHttpClient<'_, H, K>,
        &Value,
    ) -> Result<Vec<PrincipalPolicySignerKey>, E>,
{
    if req.principal_type != "organization" && req.principal_type != "group" {
        return Err(SyncError::Protocol(format!(
            "unsupported principal_type: {}",
            req.principal_type
        ))
        .into());
    }
    validate_path_segment(req.principal_id, "principalId")?;
    let existing_cp = pin_principal_policy_owner(
        storage,
        req.principal_type,
        req.principal_id,
        req.organization_id,
    )
    .map_err(SyncError::from)?;
    let (path, sent_conditional) = build_policy_fetch_path(req, &existing_cp.pin)?;
    let bundle = client.get_json_verified(storage, &path, true)?;
    if bundle.get("unchanged").and_then(Value::as_bool) == Some(true) {
        verify_unchanged_policy_response(&bundle, &existing_cp.pin, sent_conditional)?;
        if let PrincipalPolicyPin::Pinned {
            version,
            state_hash,
            ..
        } = &existing_cp.pin
        {
            // Any state of a file that comes before this one was compared when it was read.
            let _ = advance_to_newest(storage, req, *version, state_hash, &[])?;
        }
        return Ok(PrincipalPolicySyncOutcome::Unchanged {
            checkpoint: existing_cp,
        });
    }
    let effective_admins = external_authority.filter(|admins| {
        req.principal_type == "group"
            && req.principal_id != admins.directory().admins_head().principal_id
    });
    if let Some(admins) = effective_admins {
        admins.check_group_bundle_citation(req.principal_id, &bundle)?;
    }
    let signers = resolve_signers(storage, client, &bundle)?;
    let head = verify_principal_policy_bundle_json(
        &bundle,
        &signers,
        effective_admins,
        req.expected_reference,
        &existing_cp,
    )?;
    if verify_signer_identities {
        verify_pinned_policy_signer_identities(
            storage,
            client.api_origin(),
            req.organization_id,
            &bundle,
            effective_admins,
        )?;
    }
    let ver_i64 = i64::try_from(head.version)
        .map_err(|_| SyncError::protocol("principal policy version exceeds i64"))?;
    let earlier = earlier_states(&bundle);
    let checkpoint = advance_to_newest(storage, req, ver_i64, &head.state_hash, &earlier)?;
    Ok(PrincipalPolicySyncOutcome::Updated {
        head,
        checkpoint,
        bundle,
    })
}

/// The version and the hash of each state before the current one of `policy`, which is
/// verified. The state after each of them names it.
///
/// A verified history is whole, so the place of a state is its version. What the server
/// wrote there can be `3.0`, which is the same number to the signature.
pub(in crate::sync) fn earlier_states(policy: &Value) -> Vec<(i64, String)> {
    let previous = policy.get("previousStates").and_then(Value::as_array);
    let previous = previous.into_iter().flatten();
    let states = previous.map(|entry| entry.get("state"));
    let states = states.chain([policy.get("currentState")]);
    (0..)
        .zip(states)
        .filter_map(|(version, state)| {
            let before = state?.get("prevStateHash")?.as_str()?;
            Some((version, before.to_owned()))
        })
        .collect()
}

/// The hash that `earlier` has for `version`.
pub(in crate::sync) fn hash_among(earlier: &[(i64, String)], version: i64) -> Option<String> {
    let state = earlier.iter().find(|state| state.0 == version)?;
    Some(state.1.clone())
}

/// Takes over the state that the server has just given as its newest one. `earlier` are
/// states before it, see [`earlier_states`].
fn advance_to_newest<S: StoragePort + ?Sized>(
    storage: &mut S,
    req: &PrincipalPolicyResolveSyncRequest<'_>,
    version: i64,
    state_hash: &str,
    earlier: &[(i64, String)],
) -> Result<PrincipalPolicyCheckpoint, SyncError> {
    let newest = VerifiedState {
        object_kind: req.principal_type,
        object_id: req.principal_id,
        organization_id: req.organization_id,
        position: version,
        hash: state_hash,
        is_newest: true,
        now_iso: req.now_iso,
    };
    Ok(advance_principal_policy_checkpoint_along(
        storage,
        &newest,
        &|version| hash_among(earlier, version),
    )?)
}

fn build_policy_fetch_path(
    req: &PrincipalPolicyResolveSyncRequest<'_>,
    pin: &PrincipalPolicyPin,
) -> Result<(String, bool), SyncError> {
    if !req.force_unconditional
        && req.expected_reference.is_none()
        && let PrincipalPolicyPin::Pinned {
            version,
            state_hash,
            ..
        } = pin
    {
        if !is_sha256_hex(state_hash) {
            return Err(SyncError::protocol(
                "stored principal policy checkpoint state_hash is invalid hex",
            ));
        }
        return Ok((
            format!(
                "/principals/{}/{}/policy?ifVersion={version}&ifStateHash={state_hash}",
                req.principal_type, req.principal_id
            ),
            true,
        ));
    }
    Ok((
        format!(
            "/principals/{}/{}/policy",
            req.principal_type, req.principal_id
        ),
        false,
    ))
}

fn verify_unchanged_policy_response(
    bundle: &Value,
    pin: &PrincipalPolicyPin,
    sent_conditional: bool,
) -> Result<(), SyncError> {
    if !sent_conditional {
        return Err(SyncError::protocol(
            "server returned unchanged: true for an unconditional policy request",
        ));
    }
    let PrincipalPolicyPin::Pinned {
        version,
        state_hash,
        ..
    } = pin
    else {
        return Err(SyncError::protocol(
            "server returned unchanged: true without an existing local policy pin",
        ));
    };
    let head = bundle
        .get("head")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("unchanged policy response missing head"))?;
    let srv_ver = head.get("version").and_then(Value::as_u64);
    let srv_hash = head.get("stateHash").and_then(Value::as_str);
    if srv_ver != u64::try_from(*version).ok() || srv_hash != Some(state_hash.as_str()) {
        return Err(SyncError::protocol(
            "unchanged policy response head disagreed with local checkpoint",
        ));
    }
    Ok(())
}

fn identity_mismatch(uid: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        format!(
            "the identity served for policy signer {uid} does not match the authorizing policy"
        ),
    ))
}

/// Verifies every policy signer's pinned root identity against the
/// `identityBundleFingerprint` committed in the authorizing projection (the
/// cited `Admins` state or the prior group/organization state) before any
/// checkpoint is advanced. Fails closed if any signer lacks a matching pinned
/// identity in local storage.
fn verify_pinned_policy_signer_identities<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    organization_id: &str,
    bundle: &Value,
    effective_admins: Option<&OrganizationAdmins>,
) -> Result<(), SyncError> {
    for (state, uid, expected_fp) in expected_bundle_signer_identities(bundle, effective_admins) {
        let Some(pin) = get_effective_user_identity_pin(
            storage,
            identity_trust_domain,
            Some(organization_id),
            uid,
        )?
        else {
            return Err(identity_mismatch(uid));
        };
        let (Some(signing_pk), Some(enc_pk)) = (
            decode_canonical_base64(&pin.signing_public_key),
            decode_canonical_base64(&pin.encapsulation_public_key),
        ) else {
            return Err(identity_mismatch(uid));
        };
        let actual_fp =
            user_identity_bundle_fingerprint(identity_trust_domain, uid, &signing_pk, &enc_pk);
        if expected_fp != Some(actual_fp.as_str()) {
            return Err(identity_mismatch(uid));
        }
        if state
            .get("signerDeviceId")
            .and_then(Value::as_str)
            .is_some_and(|did| matches!(parse_artifact_signer(did), ArtifactSigner::Root))
            && state
                .get("signerUserKeyFingerprint")
                .and_then(Value::as_str)
                != Some(pin.signing_key_fingerprint.as_str())
        {
            return Err(identity_mismatch(uid));
        }
    }
    Ok(())
}
