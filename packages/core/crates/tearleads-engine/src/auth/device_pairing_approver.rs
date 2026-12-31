//! Multi-device pairing approver/responder workflow
//! (`GET /auth/device-pairing/{pairingId}`, `PUT /auth/device-state`,
//! `POST /auth/device-pairing/{pairingId}/complete`).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::hash::sha256_bytes;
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

use super::device_enrollment::{
    MAX_DEVICE_STATE_CONFLICT_ATTEMPTS, commit_device_state_bundle, is_device_state_conflict,
};
use super::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, UserDeviceDescriptor, author_user_device_state,
    open_device_pairing_descriptor,
};
use super::device_management::{
    DeviceMutationActor, persist_chain_head_and_enrollment, recover_secrets_for_mutation,
    require_chain,
};
use super::{copy_zeroized_secrets, opt_str, req_str};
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

impl std::fmt::Debug for DevicePairingCandidate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DevicePairingCandidate")
            .field("pairing_id", &self.pairing_id)
            .field("pairing_nonce_hex", &"[REDACTED]")
            .field("commitment_hex", &self.commitment_hex)
            .field("sas_code", &self.sas_code)
            .field("device_id", &self.device_id)
            .field(
                "signing_public_key",
                &format!("[{} bytes]", self.signing_public_key.len()),
            )
            .field(
                "encapsulation_public_key",
                &format!("[{} bytes]", self.encapsulation_public_key.len()),
            )
            .field("descriptor", &self.descriptor)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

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

/// Inputs for [`approve_device_pairing`].
#[derive(Clone, Copy)]
pub struct ApproveDevicePairingInput<'a> {
    /// Target user identifier.
    pub user_id: &'a str,
    /// Verified pairing candidate to enroll.
    pub candidate: &'a DevicePairingCandidate,
    /// Optional human-readable label for the newly paired device.
    pub label: Option<&'a str>,
    /// Signing and unwrapping actor authorizing the pairing approval.
    pub actor: DeviceMutationActor<'a>,
    /// Root ML-DSA-87 signing public key bytes.
    pub root_signing_public_key: &'a [u8],
    /// Root ML-KEM-1024 recovery public key bytes.
    pub root_recovery_public_key: &'a [u8],
    /// ISO-8601 timestamp for signing and local persistence.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for ApproveDevicePairingInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "ApproveDevicePairingInput {{ user_id: {:?}, pairing_id: {:?}, device_id: {:?}, now_iso: {:?}, .. }}",
            self.user_id, self.candidate.pairing_id, self.candidate.device_id, self.now_iso
        )
    }
}

/// Approves a verified [`DevicePairingCandidate`] by enrolling its public keys
/// into the user's device chain (`PUT /auth/device-state` with 3-attempt `409`
/// conflict retry and ML-KEM-1024 user key wrapping) and posting the HMAC-SHA-256
/// approval tag to `POST /auth/device-pairing/{pairingId}/complete`.
///
/// # Errors
/// Returns [`SyncError`] on headroom refusal, conflict exhaustion, HTTP failure,
/// crypto failure, or storage error.
pub fn approve_device_pairing<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    input: &ApproveDevicePairingInput<'_>,
) -> Result<ApprovedDevicePairingOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let committed = commit_pairing_device_state(storage, client, crypto, rng, input)?;

    let _ = persist_chain_head_and_enrollment(
        storage,
        &super::device_management::ChainHeadPersistInput {
            api_origin: client.api_origin(),
            user_id: input.user_id,
            root_signing_fp: &committed.root_signing_fp,
            root_recovery_fp: &committed.root_recovery_fp,
            version: committed.version,
            state_hash: &committed.state_hash,
            key_epoch_secrets: &committed.raw_secrets,
            removed_device_id: None,
            now_iso: input.now_iso,
        },
    )?;

    let root_sign_b64 = encode_canonical_base64(input.root_signing_public_key);
    let root_rec_b64 = encode_canonical_base64(input.root_recovery_public_key);
    let approval_art = artifact_from_json(&crate::json_obj! {
        "pairingId": &input.candidate.pairing_id,
        "userId": input.user_id,
        "rootSigningPublicKey": &root_sign_b64,
        "rootRecoveryPublicKey": &root_rec_b64,
        "headStateHash": &committed.state_hash,
    })?;
    let tag_bytes = read_artifact(Some(&approval_art), "pairingApproval", |val| {
        device_pairing_approval_tag(val, &input.candidate.pairing_nonce_hex)
    })??;
    let approval_tag = hex_lower(&*tag_bytes);

    let complete_path = format!(
        "/auth/device-pairing/{}/complete",
        input.candidate.pairing_id
    );
    let complete_body = crate::json_obj! {
        "userId": input.user_id,
        "rootSigningPublicKey": root_sign_b64,
        "rootRecoveryPublicKey": root_rec_b64,
        "headStateHash": &committed.state_hash,
        "approvalTag": &approval_tag,
    };
    let resp = client.post_json(&complete_path, Some(&complete_body), true)?;
    if resp.get("status").and_then(Value::as_str) != Some("completed") {
        return Err(SyncError::protocol(
            "POST /auth/device-pairing/{id}/complete did not return status: completed",
        ));
    }

    Ok(ApprovedDevicePairingOutcome {
        pairing_id: input.candidate.pairing_id.clone(),
        device_id: input.candidate.device_id.clone(),
        version: committed.version,
        state_hash: committed.state_hash,
        approval_tag,
    })
}

struct CommittedPairingHead {
    version: u32,
    state_hash: String,
    raw_secrets: Zeroizing<Vec<[u8; 32]>>,
    root_signing_fp: String,
    root_recovery_fp: String,
}

fn commit_pairing_device_state<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    input: &ApproveDevicePairingInput<'_>,
) -> Result<CommittedPairingHead, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let candidate = input.candidate;
    for attempt in 0..MAX_DEVICE_STATE_CONFLICT_ATTEMPTS {
        let snap = require_chain(
            storage,
            client,
            input.user_id,
            input.root_signing_public_key,
            input.root_recovery_public_key,
            input.actor,
            input.now_iso,
        )?;
        // Idempotent retry: if a prior attempt already committed this candidate's
        // device keys to the chain (e.g. `/complete` failed transiently), verify
        // exact fingerprint equality and resume directly to `/complete` without
        // authoring a duplicate `PUT /auth/device-state`.
        if let Some(existing) = snap
            .chain
            .devices
            .iter()
            .find(|d| d.device_id == candidate.device_id)
        {
            if !existing.active {
                return Err(SyncError::protocol(
                    "pairing candidate device was already removed from device chain",
                ));
            }
            let expected_sign_fp = hex_lower(&sha256_bytes(&candidate.signing_public_key));
            let expected_enc_fp = hex_lower(&sha256_bytes(&candidate.encapsulation_public_key));
            if existing.signing_key_fingerprint != expected_sign_fp
                || existing.encapsulation_key_fingerprint != expected_enc_fp
            {
                return Err(SyncError::Crypto(
                    "pairing candidate deviceId already active with mismatched key fingerprints"
                        .to_owned(),
                ));
            }
            let Some(secrets) =
                recover_secrets_for_mutation(storage, client, crypto, &snap, input.actor, attempt)?
            else {
                continue;
            };
            let raw = copy_zeroized_secrets(&secrets);
            let version = u32::try_from(snap.checkpoint.version).map_err(|_| {
                SyncError::protocol("device chain checkpoint version out of u32 range")
            })?;
            return Ok(CommittedPairingHead {
                version,
                state_hash: snap.checkpoint.state_hash,
                raw_secrets: raw,
                root_signing_fp: snap.head_state.root_signing_key_fingerprint,
                root_recovery_fp: snap.head_state.root_recovery_key_fingerprint,
            });
        }
        let signer = input.actor.state_signer(&snap.chain, false, true)?;
        let Some(secrets) =
            recover_secrets_for_mutation(storage, client, crypto, &snap, input.actor, attempt)?
        else {
            continue;
        };
        let raw = copy_zeroized_secrets(&secrets);
        let add_spec = AuthoredDeviceSpec {
            device_id: &candidate.device_id,
            signing_public_key: &candidate.signing_public_key,
            encapsulation_public_key: &candidate.encapsulation_public_key,
            label: input.label,
            descriptor: candidate.descriptor.as_ref(),
        };
        let empty_labels = tearleads_core::canonical::StringMap::new();
        let authored = author_user_device_state(
            crypto,
            rng,
            &AuthorDeviceStateInput {
                user_id: input.user_id,
                root_signing_public_key: input.root_signing_public_key,
                root_recovery_public_key: input.root_recovery_public_key,
                previous: Some(snap.as_previous_context()),
                add_devices: &[add_spec],
                remove_device_ids: &[],
                update_device_labels: &empty_labels,
                update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
                key_epoch_secrets: &raw,
                signer,
                signed_at: input.now_iso,
            },
        )?;
        match commit_device_state_bundle(storage, client, &authored) {
            Ok(()) => {
                return Ok(CommittedPairingHead {
                    version: authored.version,
                    state_hash: authored.state_hash,
                    raw_secrets: raw,
                    root_signing_fp: authored.head_state.root_signing_key_fingerprint,
                    root_recovery_fp: authored.head_state.root_recovery_key_fingerprint,
                });
            }
            Err(err)
                if is_device_state_conflict(&err)
                    && attempt + 1 < MAX_DEVICE_STATE_CONFLICT_ATTEMPTS => {}
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::protocol(
        "approve device pairing exceeded maximum conflict retry attempts",
    ))
}
