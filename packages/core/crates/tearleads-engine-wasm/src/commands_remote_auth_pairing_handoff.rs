//! Encoding and validated decoding of approved [`InitiatorPairingSession`]
//! handoffs transferred from an ephemeral or previous-identity engine instance
//! into the paired account's persistent `EngineClient` via `claimToken`-gated
//! `takeRemoteWorkflowResult`.

use serde_json::Value;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::device_pairing_commitment;
use tearleads_core::keying::device::pairing::verify_device_pairing_approval_tag;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SECRET_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES,
    ML_KEM1024_SECRET_KEY_BYTES, ml_kem1024_is_valid_public_key,
};
use tearleads_engine::auth::device_keys::GeneratedDeviceKeys;
use tearleads_engine::auth::device_pairing::{
    ApprovedPairingPayload, InitiatorPairingSession, InitiatorPairingState,
};
use tearleads_engine::sync::{SyncError, artifact_from_json, hex_lower};
use zeroize::Zeroizing;

use crate::commands::req_str;
use crate::remote_tape::{req_b64_bytes, req_b64_secret};

pub(crate) fn encode_approved_pairing_handoff(
    session: &InitiatorPairingSession,
) -> Result<Value, SyncError> {
    let InitiatorPairingState::Approved(ref approved) = session.state else {
        return Err(SyncError::Protocol(format!(
            "cannot export pairing session '{}' unless approved",
            session.pairing_id
        )));
    };
    Ok(tearleads_engine::json_obj! {
            "pairingId": &session.pairing_id,
            "deviceId": &session.device_keys.device_id,
            "signingPublicKeyBase64": encode_canonical_base64(&session.device_keys.signing_public_key),
            "signingSecretKeyBase64": encode_canonical_base64(&session.device_keys.signing_secret_key),
            "encapsulationPublicKeyBase64": encode_canonical_base64(&session.device_keys.encapsulation_public_key),
            "encapsulationSecretKeyBase64": encode_canonical_base64(&session.device_keys.encapsulation_secret_key),
            "pairingNonceHex": session.pairing_nonce_hex.as_str(),
            "statusToken": session.status_token.as_str(),
            "commitmentHex": &session.commitment_hex,
            "pairingToken": session.token.as_str(),
            "sasCode": &session.sas_code,
            "expiresAt": &session.expires_at,
            "approved": tearleads_engine::json_obj! {
                "userId": &approved.user_id,
                "rootSigningPublicKeyBase64": encode_canonical_base64(&approved.root_signing_public_key),
                "rootRecoveryPublicKeyBase64": encode_canonical_base64(&approved.root_recovery_public_key),
                "headStateHash": &approved.head_state_hash,
                "approvalTag": &approved.approval_tag,
                "expiresAt": &approved.expires_at,
    },
    })
}

#[inline(never)]
fn parse_handoff_approved(raw: &Value) -> Result<ApprovedPairingPayload, (&'static str, String)> {
    let approved_raw = raw.get("approved").ok_or_else(|| {
        (
            "invalid_params",
            "pairingSessionHandoff missing 'approved'".to_owned(),
        )
    })?;
    let root_signing_public_key = req_b64_bytes(approved_raw, "rootSigningPublicKeyBase64")?;
    let root_recovery_public_key = req_b64_bytes(approved_raw, "rootRecoveryPublicKeyBase64")?;
    if root_signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES
        || root_recovery_public_key.len() != ML_KEM1024_PUBLIC_KEY_BYTES
        || !ml_kem1024_is_valid_public_key(&root_recovery_public_key)
    {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "pairingSessionHandoff.approved contains invalid root public keys",
        ));
    }
    Ok(ApprovedPairingPayload {
        user_id: req_str(approved_raw, "userId")?.to_owned(),
        root_signing_public_key,
        root_recovery_public_key,
        head_state_hash: req_str(approved_raw, "headStateHash")?.to_owned(),
        approval_tag: req_str(approved_raw, "approvalTag")?.to_owned(),
        expires_at: req_str(approved_raw, "expiresAt")?.to_owned(),
    })
}

#[inline(never)]
fn verify_handoff_commitment_and_tag(
    pairing_id: &str,
    device_keys: &GeneratedDeviceKeys,
    approved: &ApprovedPairingPayload,
    pairing_nonce_hex: &str,
    commitment_hex: &str,
) -> Result<(), (&'static str, String)> {
    // Cryptographically re-verify commitment & HMAC approval tag so a handoff
    // cannot substitute root public keys or device keys across engine boundaries.
    let comm_art = artifact_from_json(&tearleads_engine::json_obj! {
        "pairingId": pairing_id,
        "deviceId": &device_keys.device_id,
        "signingPublicKey": encode_canonical_base64(&device_keys.signing_public_key),
        "encapsulationPublicKey": encode_canonical_base64(&device_keys.encapsulation_public_key),
})
    .map_err(|e| ("invalid_params", format!("invalid pairing commitment: {e}")))?;
    let expected_comm = read_artifact(
        Some(&comm_art),
        "pairingCommitment",
        device_pairing_commitment,
    )
    .map_err(|e| ("invalid_params", format!("invalid pairing commitment: {e}")))?
    .map_err(|e| ("invalid_params", format!("invalid pairing commitment: {e}")))?;
    if hex_lower(&expected_comm) != commitment_hex {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "pairingSessionHandoff commitmentHex mismatch",
        ));
    }
    let approval_art = artifact_from_json(&tearleads_engine::json_obj! {
            "pairingId": pairing_id,
            "userId": &approved.user_id,
            "rootSigningPublicKey": encode_canonical_base64(&approved.root_signing_public_key),
            "rootRecoveryPublicKey": encode_canonical_base64(&approved.root_recovery_public_key),
            "headStateHash": &approved.head_state_hash,
    })
    .map_err(|e| {
        (
            "invalid_params",
            format!("invalid pairing approval payload: {e}"),
        )
    })?;
    let valid_tag = read_artifact(Some(&approval_art), "pairingApproval", |val| {
        verify_device_pairing_approval_tag(val, pairing_nonce_hex, &approved.approval_tag)
    })
    .map_err(|e| {
        (
            "invalid_params",
            format!("invalid pairing approvalTag: {e}"),
        )
    })?
    .map_err(|e| {
        (
            "invalid_params",
            format!("invalid pairing approvalTag: {e}"),
        )
    })?;
    if !valid_tag {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "pairingSessionHandoff approvalTag verification failed",
        ));
    }
    Ok(())
}

#[inline(never)]
pub(crate) fn parse_pairing_handoff_value(
    raw: &Value,
    expected_pairing_id: &str,
) -> Result<InitiatorPairingSession, (&'static str, String)> {
    let pairing_id = req_str(raw, "pairingId")?.to_owned();
    if pairing_id != expected_pairing_id {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "pairingSessionHandoff.pairingId does not match pairingId",
        ));
    }
    let signing_public_key = req_b64_bytes(raw, "signingPublicKeyBase64")?;
    let signing_secret_key = req_b64_secret(raw, "signingSecretKeyBase64")?;
    let encapsulation_public_key = req_b64_bytes(raw, "encapsulationPublicKeyBase64")?;
    let encapsulation_secret_key = req_b64_secret(raw, "encapsulationSecretKeyBase64")?;
    if signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES
        || signing_secret_key.len() != ML_DSA87_SECRET_KEY_BYTES
        || encapsulation_public_key.len() != ML_KEM1024_PUBLIC_KEY_BYTES
        || encapsulation_secret_key.len() != ML_KEM1024_SECRET_KEY_BYTES
        || !ml_kem1024_is_valid_public_key(&encapsulation_public_key)
    {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "pairingSessionHandoff contains invalid device key material",
        ));
    }
    let approved = parse_handoff_approved(raw)?;
    let device_keys = GeneratedDeviceKeys {
        device_id: req_str(raw, "deviceId")?.to_owned(),
        signing_public_key,
        signing_secret_key,
        encapsulation_public_key,
        encapsulation_secret_key,
    };
    let pairing_nonce_hex = Zeroizing::new(req_str(raw, "pairingNonceHex")?.to_owned());
    let commitment_hex = req_str(raw, "commitmentHex")?.to_owned();
    verify_handoff_commitment_and_tag(
        &pairing_id,
        &device_keys,
        &approved,
        &pairing_nonce_hex,
        &commitment_hex,
    )?;

    Ok(InitiatorPairingSession {
        state: InitiatorPairingState::Approved(approved),
        device_keys,
        pairing_nonce_hex,
        pairing_id,
        status_token: Zeroizing::new(req_str(raw, "statusToken")?.to_owned()),
        commitment_hex,
        token: Zeroizing::new(req_str(raw, "pairingToken")?.to_owned()),
        sas_code: req_str(raw, "sasCode")?.to_owned(),
        expires_at: req_str(raw, "expiresAt")?.to_owned(),
    })
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_optional_pairing_handoff(
    params: &Value,
    expected_pairing_id: &str,
) -> Result<Option<InitiatorPairingSession>, (&'static str, String)> {
    let Some(raw) = params.get("pairingSessionHandoff").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    parse_pairing_handoff_value(raw, expected_pairing_id).map(Some)
}
