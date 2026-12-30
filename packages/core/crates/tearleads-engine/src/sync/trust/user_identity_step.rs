//! Resumable form of [`crate::sync::trust::auth::fetch_and_pin_verified_user_identity`].

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_org_observed_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::verify_root_identity_pop;

use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::verified_read::{
    VerifiedReadProgress, VerifiedReadStep, run_verified_read, take_read_response,
};
use crate::sync::trust::auth::{
    ExpectedUserIdentityFingerprints, verify_user_identity_response_unpinned,
};
use crate::sync::{SyncError, artifact_from_json, validate_path_segment};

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
    resp: &Value,
) -> Result<(), SyncError> {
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
    let _ = verify_root_identity_pop(
        &canonical.json,
        signing_pk,
        enc_pk,
        api_origin,
        Some(user_id),
    )?;
    Ok(())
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
    requested: bool,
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
            requested: false,
        }
    }
}

impl VerifiedReadStep for UserIdentityReadStep {
    type Output = TrustedUserIdentityPin;

    fn step<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        incoming: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError> {
        if !std::mem::replace(&mut self.requested, true) {
            validate_path_segment(&self.user_id, "userId")?;
            return Ok(VerifiedReadProgress::Get(format!(
                "/auth/user-identity/{}",
                self.user_id
            )));
        }
        let pin = verify_user_identity_response_unpinned(
            api_origin,
            &self.user_id,
            &take_read_response(incoming)?,
            self.provenance,
            now_iso,
            ExpectedUserIdentityFingerprints {
                signing_key_fingerprint: self.signing_key_fingerprint.as_deref(),
                encapsulation_key_fingerprint: self.encapsulation_key_fingerprint.as_deref(),
                bundle_fingerprint: self.bundle_fingerprint.as_deref(),
                signed_bundle_fingerprint: self.signed_bundle_fingerprint.as_deref(),
            },
        )?;
        let stored = if self.provenance == IdentityPinProvenance::Observed
            && let Some(org_id) = self.organization_id.as_deref()
        {
            upsert_org_observed_identity_pin(storage, org_id, &pin)?
        } else {
            upsert_trusted_user_identity_pin(storage, &pin)?
        };
        Ok(VerifiedReadProgress::Done(stored))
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
    );
    run_verified_read(&mut step, storage, client, now_iso)
}
