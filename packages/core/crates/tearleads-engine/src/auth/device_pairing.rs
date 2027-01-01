//! Multi-device pairing initiator workflow (`POST /auth/device-pairing`,
//! `GET /auth/device-pairing/{pairingId}/status`,
//! `DELETE /auth/device-pairing/{pairingId}`) driven by
//! [`InitiatorPairingState`], plus re-exports of the approver/responder workflow.

use serde_json::Value;
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpHeader, HttpMethod, HttpPort, RngPort, StoragePort,
};
use tearleads_client::repos::device_enrollments::DeviceEnrollmentStatus;
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::device::device_pairing_commitment;
use tearleads_core::keying::device::pairing::{
    format_device_pairing_sas_code, format_device_pairing_token, verify_device_pairing_approval_tag,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_dsa87_sign,
    ml_kem1024_is_valid_public_key,
};
use zeroize::Zeroizing;

use super::device_chain_read::fetch_optional_verified_device_chain_unpersisted;
use super::device_enrollment::{EnrollmentIdentity, EnrollmentRowSpec, build_enrollment_row};
use super::device_keys::{
    UserDeviceDescriptor, generate_user_device_keys, seal_device_pairing_descriptor,
};
pub use super::device_pairing_approver::{
    ApproveDevicePairingInput, ApprovedDevicePairingOutcome, DevicePairingCandidate,
    approve_device_pairing, inspect_device_pairing,
};
pub use super::device_pairing_replace::{is_unknown_sign_in_key, require_stored_device_unknown};
use super::device_pairing_replace::{lists_stored_device, withdraw_paired_device};
use super::device_pairing_types::JoinedDevice;
pub use super::device_pairing_types::{
    ApprovedPairingPayload, DevicePairingPollOutcome, FinishedDevicePairing, InitiatorPairingEvent,
    InitiatorPairingSession, InitiatorPairingState, PAIRING_STATUS_TOKEN_HEADER,
    transition_initiator_pairing,
};
use super::{
    canonical_domain_bytes, canonical_obj, canonical_u64, copy_zeroized_secrets,
    is_lower_hex_of_len, req_str, send_unauthenticated_json,
};
use crate::sync::auth::{AuthenticateOptions, authenticate_with_signing_key};
use crate::sync::device_chain::fetch_and_open_user_device_keys;
use crate::sync::http::SyncHttpClient;
use crate::sync::{OwnDeviceFault, SyncError, artifact_from_json, hex_lower, is_sha256_hex};

/// Starts a multi-device pairing rendezvous on a new device via unauthenticated
/// `POST /auth/device-pairing`, returning an [`InitiatorPairingSession`] with its
/// out-of-band pairing token and `XXXX-XXXX` SAS code.
///
/// # Errors
/// Returns [`SyncError`] on RNG, signing, descriptor sealing, HTTP, or protocol failure.
pub fn start_device_pairing<H, C>(
    api_origin: &str,
    http: &mut H,
    crypto: &C,
    rng: &mut dyn RngPort,
    descriptor: Option<&UserDeviceDescriptor>,
) -> Result<InitiatorPairingSession, SyncError>
where
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let device_keys = generate_user_device_keys(rng)?;
    let mut nonce_raw = Zeroizing::new([0_u8; 16]);
    rng.fill_bytes(&mut *nonce_raw)?;
    let pairing_nonce_hex = Zeroizing::new(hex_lower(&*nonce_raw));

    let signing_pk_b64 = encode_canonical_base64(&device_keys.signing_public_key);
    let enc_pk_b64 = encode_canonical_base64(&device_keys.encapsulation_public_key);
    let sealed_descriptor = match descriptor {
        Some(desc) => Some(seal_device_pairing_descriptor(
            crypto,
            rng,
            &pairing_nonce_hex,
            &device_keys.device_id,
            desc,
        )?),
        None => None,
    };

    let req_payload = canonical_obj(vec![
        (
            "deviceId",
            CanonicalJson::from(device_keys.device_id.as_str()),
        ),
        (
            "encapsulationPublicKey",
            CanonicalJson::from(enc_pk_b64.as_str()),
        ),
        (
            "signingPublicKey",
            CanonicalJson::from(signing_pk_b64.as_str()),
        ),
        ("version", canonical_u64(1)?),
    ])?;
    let sign_bytes = canonical_domain_bytes("tearleads.device-pairing.request", req_payload)?;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let self_sig = encode_canonical_base64(&ml_dsa87_sign(
        &sign_bytes,
        &device_keys.signing_secret_key,
        &*hedge,
        &[],
        false,
    )?);

    let body = crate::json_obj! {
        "deviceId": &device_keys.device_id,
        "signingPublicKey": &signing_pk_b64,
        "encapsulationPublicKey": &enc_pk_b64,
        "sealedDescriptor": sealed_descriptor,
        "selfSignature": self_sig,
    };
    let resp = send_unauthenticated_json(
        api_origin,
        http,
        HttpMethod::Post,
        "/auth/device-pairing",
        &[],
        Some(&body),
    )?;
    let pairing_id = req_str(&resp, "pairingId", "device-pairing start")?.to_owned();
    let status_token = req_str(&resp, "statusToken", "device-pairing start")?.to_owned();
    let expires_at = req_str(&resp, "expiresAt", "device-pairing start")?.to_owned();
    if !is_lower_hex_of_len(&pairing_id, 32) || !is_sha256_hex(&status_token) {
        return Err(SyncError::protocol(
            "POST /auth/device-pairing returned invalid pairingId or statusToken",
        ));
    }

    let comm_art = artifact_from_json(&crate::json_obj! {
        "pairingId": &pairing_id,
        "deviceId": &device_keys.device_id,
        "signingPublicKey": &signing_pk_b64,
        "encapsulationPublicKey": &enc_pk_b64,
    })?;
    let commitment_hex = hex_lower(&read_artifact(
        Some(&comm_art),
        "pairingCommitment",
        device_pairing_commitment,
    )??);
    let token = format_device_pairing_token(&pairing_id, &pairing_nonce_hex, &commitment_hex)?;
    let sas_code = format_device_pairing_sas_code(&commitment_hex)?;

    Ok(InitiatorPairingSession {
        state: InitiatorPairingState::Pending,
        device_keys,
        pairing_nonce_hex,
        pairing_id,
        status_token: Zeroizing::new(status_token),
        commitment_hex,
        token,
        sas_code,
        expires_at,
    })
}

/// Polls `GET /auth/device-pairing/{pairingId}/status` with `X-Pairing-Status-Token`,
/// verifying the constant-time HMAC approval tag and advancing `session.state`
/// from `Pending` to `Approved(payload)` upon completion.
///
/// # Errors
/// Returns [`SyncError`] if the session is in a non-pollable state (`Finishing`,
/// `Finished`, or `Cancelled`), or on HTTP error, invalid root public keys,
/// invalid HMAC approval tag, or malformed status response.
pub fn poll_device_pairing<H: HttpPort + ?Sized>(
    api_origin: &str,
    http: &mut H,
    session: &mut InitiatorPairingSession,
) -> Result<DevicePairingPollOutcome, SyncError> {
    match &session.state {
        InitiatorPairingState::Pending => {}
        InitiatorPairingState::Approved(approved) => {
            return Ok(DevicePairingPollOutcome::Approved(approved.clone()));
        }
        InitiatorPairingState::Expired => {
            return Ok(DevicePairingPollOutcome::Expired);
        }
        other => {
            return Err(SyncError::Protocol(format!(
                "cannot poll pairing session in state {}",
                other.kind_name()
            )));
        }
    }
    let path = format!("/auth/device-pairing/{}/status", session.pairing_id);
    let headers = [HttpHeader {
        name: PAIRING_STATUS_TOKEN_HEADER.to_owned(),
        value: (*session.status_token).clone(),
    }];
    let resp =
        match send_unauthenticated_json(api_origin, http, HttpMethod::Get, &path, &headers, None) {
            Ok(resp) => resp,
            Err(SyncError::HttpStatus(http)) if http.status == 404 => {
                session.state =
                    transition_initiator_pairing(&session.state, InitiatorPairingEvent::Expire)?;
                return Ok(DevicePairingPollOutcome::Expired);
            }
            Err(err) => return Err(err),
        };
    let resp_id = req_str(&resp, "pairingId", "device-pairing status")?;
    if resp_id != session.pairing_id {
        return Err(SyncError::protocol(
            "device-pairing status returned mismatched pairingId",
        ));
    }
    let status = req_str(&resp, "status", "device-pairing status")?;
    let expires_at = req_str(&resp, "expiresAt", "device-pairing status")?.to_owned();
    if status == "pending" {
        session.expires_at.clone_from(&expires_at);
        return Ok(DevicePairingPollOutcome::Pending { expires_at });
    }
    if status != "completed" {
        return Err(SyncError::Protocol(format!(
            "unexpected device-pairing status {status}"
        )));
    }

    let user_id = req_str(&resp, "userId", "device-pairing completed")?.to_owned();
    let root_sign_b64 = req_str(&resp, "rootSigningPublicKey", "device-pairing completed")?;
    let root_rec_b64 = req_str(&resp, "rootRecoveryPublicKey", "device-pairing completed")?;
    let head_state_hash = req_str(&resp, "headStateHash", "device-pairing completed")?.to_owned();
    let approval_tag = req_str(&resp, "approvalTag", "device-pairing completed")?.to_owned();
    if !is_sha256_hex(&head_state_hash) || !is_sha256_hex(&approval_tag) {
        return Err(SyncError::protocol(
            "device-pairing completed returned non-canonical hash or approvalTag",
        ));
    }
    let root_signing_public_key = decode_canonical_base64(root_sign_b64)
        .filter(|b| b.len() == ML_DSA87_PUBLIC_KEY_BYTES)
        .ok_or_else(|| SyncError::crypto("invalid rootSigningPublicKey in pairing status"))?;
    let root_recovery_public_key = decode_canonical_base64(root_rec_b64)
        .filter(|b| b.len() == ML_KEM1024_PUBLIC_KEY_BYTES && ml_kem1024_is_valid_public_key(b))
        .ok_or_else(|| SyncError::crypto("invalid rootRecoveryPublicKey in pairing status"))?;

    let approval_art = artifact_from_json(&crate::json_obj! {
        "pairingId": &session.pairing_id,
        "userId": &user_id,
        "rootSigningPublicKey": root_sign_b64,
        "rootRecoveryPublicKey": root_rec_b64,
        "headStateHash": &head_state_hash,
    })?;
    let valid_tag = read_artifact(Some(&approval_art), "pairingApproval", |val| {
        verify_device_pairing_approval_tag(val, &session.pairing_nonce_hex, &approval_tag)
    })??;
    if !valid_tag {
        return Err(SyncError::crypto(
            "device pairing approvalTag verification failed",
        ));
    }

    let payload = ApprovedPairingPayload {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        head_state_hash,
        approval_tag,
        expires_at,
    };
    session.state = transition_initiator_pairing(
        &session.state,
        InitiatorPairingEvent::ObserveApproved(payload.clone()),
    )?;
    Ok(DevicePairingPollOutcome::Approved(payload))
}

/// Finishes an approved pairing session on the new device: logs in with the new
/// device's ML-DSA-87 signing key, verifies the device chain and `headStateHash`,
/// unwraps all user key epoch secrets via ML-KEM-1024 + sealed keyring opening,
/// and atomically persists the root identity pin, chain checkpoint, and
/// `Enrolled` row inside one SQLite `SAVEPOINT`.
///
/// Transitions `Approved -> Finishing -> Finished` on success, or reverts
/// `Finishing -> Approved` on failure (leaving SQLite untouched).
///
/// # Errors
/// Returns [`SyncError`] if the session is not `Approved`, or if auth, chain
/// verification, ML-KEM unwrap, or storage fails.
pub fn finish_device_pairing<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut dyn RngPort,
    session: &mut InitiatorPairingSession,
    auth_options: &AuthenticateOptions<'_>,
    now_iso: &str,
) -> Result<FinishedDevicePairing, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let next_state =
        transition_initiator_pairing(&session.state, InitiatorPairingEvent::BeginFinish)?;
    let approved = match &next_state {
        InitiatorPairingState::Finishing(payload) => payload.clone(),
        _ => {
            return Err(SyncError::protocol(
                "pairing session did not enter Finishing state",
            ));
        }
    };
    session.state = next_state;

    let res = finish_pairing_inner(
        storage,
        client,
        crypto,
        rng,
        &PairingFinishInput {
            session,
            approved: &approved,
            auth_options,
            now_iso,
        },
    );
    match &res {
        Ok(_) => {
            session.state = transition_initiator_pairing(
                &session.state,
                InitiatorPairingEvent::FinishSucceeded,
            )?;
        }
        Err(_) => {
            if let Ok(reverted) =
                transition_initiator_pairing(&session.state, InitiatorPairingEvent::FinishFailed)
            {
                session.state = reverted;
            }
        }
    }
    res
}

struct PairingFinishInput<'a> {
    session: &'a InitiatorPairingSession,
    approved: &'a ApprovedPairingPayload,
    auth_options: &'a AuthenticateOptions<'a>,
    now_iso: &'a str,
}

fn finish_pairing_inner<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut dyn RngPort,
    input: &PairingFinishInput<'_>,
) -> Result<FinishedDevicePairing, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let (session, approved, now_iso) = (input.session, input.approved, input.now_iso);
    let api_origin = client.api_origin().to_owned();
    let mut opts = input.auth_options.clone();
    opts.user_id = Some(approved.user_id.as_str());
    let authenticated = authenticate_with_signing_key(
        client,
        rng,
        &session.device_keys.signing_public_key,
        &session.device_keys.signing_secret_key,
        &opts,
    )?;

    // Verify chain read-only before any SQLite mutation so failed finish leaves
    // zero pin, checkpoint, or enrollment writes behind.
    let Some(snap) = fetch_optional_verified_device_chain_unpersisted(
        storage,
        client,
        &approved.user_id,
        &approved.root_signing_public_key,
        &approved.root_recovery_public_key,
        now_iso,
    )?
    else {
        return Err(SyncError::protocol(
            "paired device expected non-empty device chain",
        ));
    };
    if !snap
        .state_hashes
        .iter()
        .any(|h| h == &approved.head_state_hash)
    {
        return Err(SyncError::crypto(
            "verified device chain does not contain pairing approval headStateHash",
        ));
    }
    let active = snap
        .chain
        .devices
        .iter()
        .any(|d| d.device_id == session.device_keys.device_id && d.active);
    if !active {
        return Err(SyncError::protocol(
            "paired device is not active in the verified device chain",
        ));
    }
    let paired_id = &session.device_keys.device_id;
    let user_id = &approved.user_id;
    if lists_stored_device(storage, &api_origin, user_id, paired_id, &snap.chain)? {
        let withdrawn =
            withdraw_paired_device(storage, client, crypto, rng, session, approved, now_iso);
        if withdrawn.is_err() {
            // The device stays on the list then, but nobody is signed in as it.
            client.revoke_token_best_effort(&authenticated.session.token);
        }
        return Err(OwnDeviceFault::StillRegistered.into());
    }
    let recovered = fetch_and_open_user_device_keys(
        storage,
        client,
        crypto,
        &snap.chain,
        &snap.head_state,
        &session.device_keys.encapsulation_secret_key,
    )?;
    let secrets: Vec<Zeroizing<[u8; 32]>> = recovered.secrets_by_epoch.into_values().collect();
    let raw = copy_zeroized_secrets(&secrets);
    let version = u32::try_from(snap.checkpoint.version)
        .map_err(|_| SyncError::protocol("checkpoint version out of u32 range"))?;
    let row = build_enrollment_row(&EnrollmentRowSpec::at_checkpoint(
        EnrollmentIdentity {
            api_origin: &api_origin,
            user_id: &approved.user_id,
        },
        DeviceEnrollmentStatus::Enrolled,
        &session.device_keys,
        &raw,
        &snap.checkpoint,
        now_iso,
    ))?;

    let joined = JoinedDevice {
        root_signing_public_key: &approved.root_signing_public_key,
        root_recovery_public_key: &approved.root_recovery_public_key,
        checkpoint: &snap.checkpoint,
        row: &row,
    };
    let enrollment = joined.persist(storage, "finish_device_pairing", |tx| {
        joined.retire_previous(tx)
    })?;
    Ok(FinishedDevicePairing {
        authenticated,
        enrollment,
        chain_version: version,
        chain_state_hash: snap.checkpoint.state_hash,
        key_epoch_secrets: secrets,
    })
}

/// Cancels an active (`Pending` or `Approved`) pairing rendezvous via
/// unauthenticated `DELETE /auth/device-pairing/{pairingId}` with
/// `X-Pairing-Status-Token`, transitioning `session.state` to `Cancelled`.
///
/// # Errors
/// Returns [`SyncError`] if the session cannot be cancelled (`Finishing`,
/// `Finished`, or already `Cancelled`), on HTTP failure (other than `404`,
/// which transitions to `Cancelled` and returns `Ok(false)`), or if the
/// server omits the boolean `cancelled` response field.
pub fn cancel_device_pairing<H: HttpPort + ?Sized>(
    api_origin: &str,
    http: &mut H,
    session: &mut InitiatorPairingSession,
) -> Result<bool, SyncError> {
    let next_state = transition_initiator_pairing(&session.state, InitiatorPairingEvent::Cancel)?;
    let path = format!("/auth/device-pairing/{}", session.pairing_id);
    let headers = [HttpHeader {
        name: PAIRING_STATUS_TOKEN_HEADER.to_owned(),
        value: (*session.status_token).clone(),
    }];
    match send_unauthenticated_json(api_origin, http, HttpMethod::Delete, &path, &headers, None) {
        Ok(resp) => {
            let cancelled = resp
                .get("cancelled")
                .and_then(Value::as_bool)
                .ok_or_else(|| {
                    SyncError::protocol(
                        "DELETE /auth/device-pairing missing boolean cancelled field",
                    )
                })?;
            session.state = next_state;
            Ok(cancelled)
        }
        Err(SyncError::HttpStatus(http)) if http.status == 404 => {
            session.state = next_state;
            Ok(false)
        }
        Err(err) => Err(err),
    }
}
