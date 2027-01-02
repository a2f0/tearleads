//! Multi-device pairing approver/responder workflow
//! (`GET /auth/device-pairing/{pairingId}`, `PUT /auth/device-state`,
//! `POST /auth/device-pairing/{pairingId}/complete`).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::device::device_pairing_commitment;
use tearleads_core::keying::device::pairing::{
    device_pairing_approval_tag, device_pairing_request, format_device_pairing_sas_code,
    parse_device_pairing_token,
};
use tearleads_core::keying::{Obligations, read_artifact};
use tearleads_core::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_kem1024_is_valid_public_key,
};
use zeroize::Zeroizing;

use super::device_change::{DeviceListChange, DeviceListEdit};
use super::device_keys::{
    AuthoredDeviceSpec, UserDeviceDescriptor, open_device_pairing_descriptor,
};
use super::{opt_str, req_str};
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, artifact_from_json, hex_lower, verify_obligations};

/// Verified candidate pairing request inspected by an approving device before
/// user confirmation.
#[derive(Clone)]
pub struct DevicePairingCandidate {
    /// 32-hex pairing rendezvous ID.
    pub pairing_id: String,
    /// 32-hex secret pairing nonce parsed from the out-of-band token.
    pub pairing_nonce_hex: Zeroizing<String>,
    /// Verified 64-hex commitment matching the token.
    pub commitment_hex: String,
    /// Human-comparable `XXXX-XXXX` SAS code.
    pub sas_code: String,
    /// New device `UUIDv4`.
    pub device_id: String,
    /// New device ML-DSA-87 signing public key (`2,592` bytes).
    pub signing_public_key: Vec<u8>,
    /// New device ML-KEM-1024 encapsulation public key (`1,568` bytes).
    pub encapsulation_public_key: Vec<u8>,
    /// Decrypted optional platform/OS descriptor (opened under the pairing nonce).
    pub descriptor: Option<UserDeviceDescriptor>,
    /// Server ISO-8601 expiry timestamp.
    pub expires_at: String,
}

tearleads_core::debug_fields! { |it| DevicePairingCandidate {
    pairing_id, pairing_nonce_hex: "[REDACTED]", commitment_hex, sas_code, device_id,
    signing_public_key = format!("[{} bytes]", it.signing_public_key.len()),
    encapsulation_public_key = format!("[{} bytes]", it.encapsulation_public_key.len()), descriptor,
    expires_at
} }

/// Result of [`approve_device_pairing`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovedDevicePairingOutcome {
    /// Completed pairing ID.
    pub pairing_id: String,
    /// Newly enrolled device `UUIDv4`.
    pub device_id: String,
    /// Committed device-chain version.
    pub version: u32,
    /// Committed device-chain state hash (64-hex).
    pub state_hash: String,
    /// 64-hex HMAC-SHA-256 approval tag sent to the server.
    pub approval_tag: String,
}

/// Parses an out-of-band `tearleads-pair:v1:...` token, fetches the candidate
/// request from authenticated `GET /auth/device-pairing/{pairingId}`, verifies
/// the device's ML-DSA-87 self-signature AND out-of-band commitment (blocking
/// server key substitution), and decrypts any sealed descriptor.
///
/// # Errors
/// Returns [`SyncError`] on invalid token, HTTP failure, commitment mismatch,
/// invalid self-signature, invalid public keys, or descriptor tampering.
pub fn inspect_device_pairing<H, K, C>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    raw_token: &str,
) -> Result<DevicePairingCandidate, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let parsed = parse_device_pairing_token(raw_token)
        .ok_or_else(|| SyncError::protocol("invalid device pairing token format"))?;
    let path = format!("/auth/device-pairing/{}", *parsed.pairing_id);
    let resp = client.get_json(&path, true)?;
    let resp_id = req_str(&resp, "pairingId", "device-pairing inspect")?;
    if resp_id != *parsed.pairing_id {
        return Err(SyncError::protocol(
            "GET /auth/device-pairing returned mismatched pairingId",
        ));
    }
    let device_id = req_str(&resp, "deviceId", "device-pairing inspect")?.to_owned();
    let signing_pk_b64 = req_str(&resp, "signingPublicKey", "device-pairing inspect")?;
    let enc_pk_b64 = req_str(&resp, "encapsulationPublicKey", "device-pairing inspect")?;
    let self_sig_b64 = req_str(&resp, "selfSignature", "device-pairing inspect")?;
    let expires_at = req_str(&resp, "expiresAt", "device-pairing inspect")?.to_owned();

    // Verify ML-DSA-87 self-signature via tearleads-core + verify_obligations.
    let req_art = artifact_from_json(&crate::json_obj! {
        "deviceId": &device_id,
        "signingPublicKey": signing_pk_b64,
        "encapsulationPublicKey": enc_pk_b64,
        "selfSignature": self_sig_b64,
    })?;
    let mut obligations = Obligations::new();
    let shape_ok = read_artifact(Some(&req_art), "devicePairingRequest", |val| {
        device_pairing_request(val, &mut obligations)
    })??;
    if !shape_ok {
        return Err(SyncError::crypto(
            "device pairing request keys or signature failed validation",
        ));
    }
    verify_obligations(&obligations)?;

    // Verify out-of-band commitment against the server-supplied keys.
    let comm_art = artifact_from_json(&crate::json_obj! {
        "pairingId": &*parsed.pairing_id,
        "deviceId": &device_id,
        "signingPublicKey": signing_pk_b64,
        "encapsulationPublicKey": enc_pk_b64,
    })?;
    let computed_commitment = hex_lower(&read_artifact(
        Some(&comm_art),
        "pairingCommitment",
        device_pairing_commitment,
    )??);
    if computed_commitment != *parsed.commitment_hex {
        return Err(SyncError::crypto(
            "device pairing server keys do not match out-of-band token commitment",
        ));
    }

    let signing_public_key = decode_canonical_base64(signing_pk_b64)
        .filter(|b| b.len() == ML_DSA87_PUBLIC_KEY_BYTES)
        .ok_or_else(|| SyncError::crypto("invalid pairing device signingPublicKey"))?;
    let encapsulation_public_key = decode_canonical_base64(enc_pk_b64)
        .filter(|b| b.len() == ML_KEM1024_PUBLIC_KEY_BYTES && ml_kem1024_is_valid_public_key(b))
        .ok_or_else(|| SyncError::crypto("invalid pairing device encapsulationPublicKey"))?;

    let descriptor = match opt_str(&resp, "sealedDescriptor") {
        Some(sealed) => Some(open_device_pairing_descriptor(
            crypto,
            &parsed.pairing_nonce_hex,
            &device_id,
            &sealed,
        )?),
        None => None,
    };
    let sas_code = format_device_pairing_sas_code(&computed_commitment)?;

    Ok(DevicePairingCandidate {
        pairing_id: (*parsed.pairing_id).clone(),
        pairing_nonce_hex: parsed.pairing_nonce_hex,
        commitment_hex: computed_commitment,
        sas_code,
        device_id,
        signing_public_key,
        encapsulation_public_key,
        descriptor,
        expires_at,
    })
}

/// Approves a verified [`DevicePairingCandidate`] by enrolling its public keys
/// into the user's device chain (`PUT /auth/device-state` with 3-attempt `409`
/// conflict retry and ML-KEM-1024 user key wrapping) and posting the HMAC-SHA-256
/// approval tag to `POST /auth/device-pairing/{pairingId}/complete`.
///
/// # Errors
/// Returns [`SyncError`] on headroom refusal, conflict exhaustion, HTTP failure,
/// crypto failure, or storage error.
pub fn approve_device_pairing<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut dyn RngPort,
    change: &DeviceListChange<'_>,
    candidate: &DevicePairingCandidate,
    label: Option<&str>,
) -> Result<ApprovedDevicePairingOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let edit = DeviceListEdit {
        adds: Some(AuthoredDeviceSpec {
            device_id: &candidate.device_id,
            signing_public_key: &candidate.signing_public_key,
            encapsulation_public_key: &candidate.encapsulation_public_key,
            label,
            descriptor: candidate.descriptor.as_ref(),
        }),
        ..DeviceListEdit::default()
    };
    let list = change.commit(storage, client, crypto, rng, &edit)?;

    let root_sign_b64 = encode_canonical_base64(change.root_signing_public_key);
    let root_rec_b64 = encode_canonical_base64(change.root_recovery_public_key);
    let approval_art = artifact_from_json(&crate::json_obj! {
        "pairingId": &candidate.pairing_id,
        "userId": change.user_id,
        "rootSigningPublicKey": &root_sign_b64,
        "rootRecoveryPublicKey": &root_rec_b64,
        "headStateHash": &list.state_hash,
    })?;
    let tag_bytes = read_artifact(Some(&approval_art), "pairingApproval", |val| {
        device_pairing_approval_tag(val, &candidate.pairing_nonce_hex)
    })??;
    let approval_tag = hex_lower(&*tag_bytes);

    let complete_path = format!("/auth/device-pairing/{}/complete", candidate.pairing_id);
    let complete_body = crate::json_obj! {
        "userId": change.user_id,
        "rootSigningPublicKey": root_sign_b64,
        "rootRecoveryPublicKey": root_rec_b64,
        "headStateHash": &list.state_hash,
        "approvalTag": &approval_tag,
    };
    let resp = client.post_json(&complete_path, Some(&complete_body), true)?;
    if resp.get("status").and_then(Value::as_str) != Some("completed") {
        return Err(SyncError::protocol(
            "POST /auth/device-pairing/{id}/complete did not return status: completed",
        ));
    }

    Ok(ApprovedDevicePairingOutcome {
        pairing_id: candidate.pairing_id.clone(),
        device_id: candidate.device_id.clone(),
        version: list.version,
        state_hash: list.state_hash,
        approval_tag,
    })
}
