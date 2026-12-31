//! Resumable form of [`crate::sync::trust::auth::fetch_and_pin_verified_user_identity`].

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpHeader, HttpPort, StoragePort, TransparencyStepTape};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_org_observed_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_kem1024_is_valid_public_key,
};
use tearleads_core::transparency::{
    TransparencyTrustManifest, VerifiedRootIdentityPop, verify_root_identity_pop,
};

use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::verified_read::{
    VerifiedReadCall, VerifiedReadProgress, VerifiedReadStep, run_verified_read, take_read_response,
};
use crate::sync::trust::auth::{
    ExpectedUserIdentityFingerprints, req_non_empty_str, verify_expected_identity_fingerprints,
};
use crate::sync::trust::transparency_gate::{
    RootIdentityTransparencyCheck, TapeCapturedTransparency, advance_concurrent_pin_retry,
    capture_global_transparency_request_with_tape, enforce_root_identity_transparency_with_tape,
};
use crate::sync::{SyncError, artifact_from_json, hex_lower, validate_path_segment};
use crate::transparency::TransparencyEnforcementOutcome;

const ML_DSA_87_SUITE: &str = "ML-DSA-87";
const ML_KEM_1024_SUITE: &str = "ML-KEM-1024";

pub(crate) fn verify_user_identity_response_with_pop(
    api_origin: &str,
    user_id: &str,
    resp: &Value,
    provenance: IdentityPinProvenance,
    now_iso: &str,
    expected: ExpectedUserIdentityFingerprints<'_>,
) -> Result<(TrustedUserIdentityPin, VerifiedRootIdentityPop), SyncError> {
    let resp = resp
        .as_object()
        .ok_or_else(|| SyncError::protocol("user-identity response must be an object"))?;
    let resp_user_id = req_non_empty_str(resp, "userId")?;
    if resp_user_id != user_id {
        return Err(SyncError::Protocol(format!(
            "user-identity response userId mismatch: expected {user_id}, got {resp_user_id}"
        )));
    }
    let signing_pk_b64 = req_non_empty_str(resp, "signingPublicKey")?;
    let signing_fp = req_non_empty_str(resp, "signingKeyFingerprint")?;
    let enc_pk_b64 = req_non_empty_str(resp, "encapsulationPublicKey")?;
    let enc_fp = req_non_empty_str(resp, "encapsulationKeyFingerprint")?;
    let signing_pk = decode_canonical_base64(&signing_pk_b64)
        .ok_or_else(|| SyncError::crypto("user signingPublicKey is not canonical base64"))?;
    if signing_pk.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(SyncError::Crypto(format!(
            "user signingPublicKey must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes"
        )));
    }
    if hex_lower(&sha256_bytes(&signing_pk)) != signing_fp {
        return Err(SyncError::crypto(
            "user signingKeyFingerprint does not match signingPublicKey",
        ));
    }
    let enc_pk = decode_canonical_base64(&enc_pk_b64)
        .ok_or_else(|| SyncError::crypto("user encapsulationPublicKey is not canonical base64"))?;
    if enc_pk.len() != ML_KEM1024_PUBLIC_KEY_BYTES || !ml_kem1024_is_valid_public_key(&enc_pk) {
        return Err(SyncError::crypto(
            "user encapsulationPublicKey is not a valid ML-KEM-1024 public key",
        ));
    }
    if hex_lower(&sha256_bytes(&enc_pk)) != enc_fp {
        return Err(SyncError::crypto(
            "user encapsulationKeyFingerprint does not match encapsulationPublicKey",
        ));
    }
    verify_expected_identity_fingerprints(
        api_origin,
        user_id,
        &signing_pk,
        &signing_fp,
        &enc_pk,
        &enc_fp,
        expected,
    )?;
    let verified_pop =
        verify_required_root_identity_pop(api_origin, user_id, &signing_pk, &enc_pk, resp)?;
    Ok((
        TrustedUserIdentityPin {
            identity_trust_domain: api_origin.to_owned(),
            user_id: user_id.to_owned(),
            format_version: 1,
            signing_suite: ML_DSA_87_SUITE.to_owned(),
            signing_public_key: signing_pk_b64,
            signing_key_fingerprint: signing_fp,
            encapsulation_suite: ML_KEM_1024_SUITE.to_owned(),
            encapsulation_public_key: enc_pk_b64,
            encapsulation_key_fingerprint: enc_fp,
            first_seen_at: now_iso.to_owned(),
            provenance,
        },
        verified_pop,
    ))
}

/// Verifies the required `rootIdentityPop` statement returned by
/// `GET /auth/user-identity/:userId` against the verified root public keys,
/// `api_origin`, and `user_id`.
///
/// Refuses fail-closed on missing, `null`, non-object, mismatched, or invalid
/// `rootIdentityPop` statements so a dishonest server cannot strip the proof of
/// possession and substitute an attacker's encapsulation key.
pub(in crate::sync) fn verify_required_root_identity_pop(
    api_origin: &str,
    user_id: &str,
    signing_pk: &[u8],
    enc_pk: &[u8],
    resp: &Map<String, Value>,
) -> Result<VerifiedRootIdentityPop, SyncError> {
    let Some(pop_val) = resp.get("rootIdentityPop") else {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::MissingDependency,
            "user-identity response missing required rootIdentityPop",
        )));
    };
    if !pop_val.is_object() {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "user-identity rootIdentityPop must be a canonical JSON object",
        )));
    }
    let canonical = artifact_from_json(pop_val)?;
    let verified = verify_root_identity_pop(
        &canonical.json,
        signing_pk,
        enc_pk,
        api_origin,
        Some(user_id),
    )?;
    Ok(verified)
}

#[derive(Debug, Clone)]
enum UserIdentityReadPhase {
    Idle,
    AwaitPlain,
    AwaitProof {
        captured: Box<TapeCapturedTransparency>,
        header: HttpHeader,
        retries: u8,
    },
}

/// Fetches, checks, and pins one user's root identity.
#[derive(Debug, Clone)]
pub struct UserIdentityReadStep {
    organization_id: Option<String>,
    user_id: String,
    provenance: IdentityPinProvenance,
    signing_key_fingerprint: Option<String>,
    encapsulation_key_fingerprint: Option<String>,
    bundle_fingerprint: Option<String>,
    signed_bundle_fingerprint: Option<String>,
    transparency_manifest: Option<TransparencyTrustManifest>,
    phase: UserIdentityReadPhase,
}

impl UserIdentityReadStep {
    /// Prepares a global read that refuses an identity other than `expected`.
    #[must_use]
    pub fn new(
        user_id: &str,
        provenance: IdentityPinProvenance,
        expected: ExpectedUserIdentityFingerprints<'_>,
    ) -> Self {
        Self::with_organization(None, user_id, provenance, expected)
    }

    /// Prepares a read scoped to `organization_id` so `Observed` pins write to
    /// `organization_observed_identity_pins` while `Link`/`SelfPin` write globally.
    #[must_use]
    pub fn for_organization(
        organization_id: Option<&str>,
        user_id: &str,
        provenance: IdentityPinProvenance,
        expected: ExpectedUserIdentityFingerprints<'_>,
    ) -> Self {
        Self::with_organization(
            organization_id.filter(|id| !id.is_empty()),
            user_id,
            provenance,
            expected,
        )
    }

    fn with_organization(
        organization_id: Option<&str>,
        user_id: &str,
        provenance: IdentityPinProvenance,
        expected: ExpectedUserIdentityFingerprints<'_>,
    ) -> Self {
        Self {
            organization_id: organization_id.map(str::to_owned),
            user_id: user_id.to_owned(),
            provenance,
            signing_key_fingerprint: expected.signing_key_fingerprint.map(str::to_owned),
            encapsulation_key_fingerprint: expected
                .encapsulation_key_fingerprint
                .map(str::to_owned),
            bundle_fingerprint: expected.bundle_fingerprint.map(str::to_owned),
            signed_bundle_fingerprint: expected.signed_bundle_fingerprint.map(str::to_owned),
            transparency_manifest: None,
            phase: UserIdentityReadPhase::Idle,
        }
    }

    /// Enables online transparency proof verification & dual-pin CAS using
    /// `manifest` before pinning the fetched identity.
    #[must_use]
    pub fn with_transparency_manifest(
        mut self,
        manifest: Option<TransparencyTrustManifest>,
    ) -> Self {
        self.transparency_manifest = manifest;
        self
    }

    fn prepare_request<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        tape: Option<&mut TransparencyStepTape>,
        retries: u8,
    ) -> Result<VerifiedReadProgress<TrustedUserIdentityPin>, SyncError> {
        validate_path_segment(&self.user_id, "userId")?;
        let path = format!("/auth/user-identity/{}", self.user_id);
        if let Some(ref manifest) = self.transparency_manifest {
            let (captured, header) =
                capture_global_transparency_request_with_tape(storage, manifest, &path, tape)?;
            self.phase = UserIdentityReadPhase::AwaitProof {
                captured: Box::new(captured),
                header,
                retries,
            };
        } else {
            self.phase = UserIdentityReadPhase::AwaitPlain;
        }
        Ok(VerifiedReadProgress::Get(path))
    }

    fn store_pin<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        pin: &TrustedUserIdentityPin,
    ) -> Result<TrustedUserIdentityPin, SyncError> {
        let stored = if self.provenance == IdentityPinProvenance::Observed
            && let Some(org_id) = self.organization_id.as_deref()
        {
            upsert_org_observed_identity_pin(storage, org_id, pin)?
        } else {
            upsert_trusted_user_identity_pin(storage, pin)?
        };
        Ok(stored)
    }

    fn verify_response(
        &self,
        api_origin: &str,
        now_iso: &str,
        resp: &Value,
    ) -> Result<
        (
            TrustedUserIdentityPin,
            tearleads_core::transparency::VerifiedRootIdentityPop,
        ),
        SyncError,
    > {
        verify_user_identity_response_with_pop(
            api_origin,
            &self.user_id,
            resp,
            self.provenance,
            now_iso,
            ExpectedUserIdentityFingerprints {
                signing_key_fingerprint: self.signing_key_fingerprint.as_deref(),
                encapsulation_key_fingerprint: self.encapsulation_key_fingerprint.as_deref(),
                bundle_fingerprint: self.bundle_fingerprint.as_deref(),
                signed_bundle_fingerprint: self.signed_bundle_fingerprint.as_deref(),
            },
        )
    }
}

impl VerifiedReadStep for UserIdentityReadStep {
    type Output = TrustedUserIdentityPin;

    fn request_headers(&self) -> Vec<HttpHeader> {
        match &self.phase {
            UserIdentityReadPhase::AwaitProof { header, .. } => vec![header.clone()],
            UserIdentityReadPhase::Idle | UserIdentityReadPhase::AwaitPlain => Vec::new(),
        }
    }

    fn manages_own_savepoint(&self) -> bool {
        self.transparency_manifest.is_some()
    }

    fn step_with_tape<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        call: VerifiedReadCall<'_>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError> {
        let VerifiedReadCall {
            api_origin,
            now_iso,
            incoming,
            mut tape,
        } = call;
        let phase = std::mem::replace(&mut self.phase, UserIdentityReadPhase::Idle);
        match phase {
            UserIdentityReadPhase::Idle => self.prepare_request(storage, tape, 0),
            UserIdentityReadPhase::AwaitPlain => {
                let resp = take_read_response(incoming)?;
                let (pin, _) = self.verify_response(api_origin, now_iso, &resp)?;
                Ok(VerifiedReadProgress::Done(self.store_pin(storage, &pin)?))
            }
            UserIdentityReadPhase::AwaitProof {
                captured,
                mut retries,
                ..
            } => {
                let resp = take_read_response(incoming)?;
                let (pin, verified_pop) = self.verify_response(api_origin, now_iso, &resp)?;
                let manifest = self.transparency_manifest.as_ref().ok_or_else(|| {
                    SyncError::protocol("user-identity proof phase missing manifest")
                })?;
                let check = RootIdentityTransparencyCheck {
                    manifest,
                    api_origin,
                    organization_id: self.organization_id.as_deref(),
                    now_iso,
                    verified_pop: &verified_pop,
                };
                let outcome = enforce_root_identity_transparency_with_tape(
                    storage,
                    &captured,
                    tape.as_deref_mut(),
                    &check,
                    &resp,
                    |tx| self.store_pin(tx, &pin),
                )?;
                match outcome {
                    TransparencyEnforcementOutcome::Committed { value, .. } => {
                        Ok(VerifiedReadProgress::Done(value))
                    }
                    TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids } => {
                        advance_concurrent_pin_retry(
                            "auth.user_identity",
                            &mut retries,
                            &moved_log_ids,
                        )?;
                        self.prepare_request(storage, tape, retries)
                    }
                }
            }
        }
    }
}

/// Organization-scoped variant of [`crate::sync::trust::auth::fetch_and_pin_user_identity`]:
/// stores `Observed` pins in `organization_observed_identity_pins` when
/// `organization_id` is non-empty, and `Link`/`SelfPin` pins globally.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, invalid keys, or pin equivocation.
pub fn fetch_and_pin_user_identity_for_org<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: Option<&str>,
    user_id: &str,
    provenance: IdentityPinProvenance,
    now_iso: &str,
) -> Result<TrustedUserIdentityPin, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut step = UserIdentityReadStep::for_organization(
        organization_id,
        user_id,
        provenance,
        ExpectedUserIdentityFingerprints::default(),
    )
    .with_transparency_manifest(client.transparency_manifest().cloned());
    run_verified_read(&mut step, storage, client, now_iso)
}
