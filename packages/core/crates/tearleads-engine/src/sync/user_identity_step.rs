//! Resumable form of [`super::auth::fetch_and_pin_verified_user_identity`].

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_core::identity::user_identity_bundle_fingerprint;

use super::auth::{ExpectedUserIdentityFingerprints, verify_user_identity_response_unpinned};
use super::executor_peer_warmup::decode_pin_public_keys;
use super::recipient_checkpoints::another_identity;
use super::verified_read::{VerifiedReadProgress, VerifiedReadStep, take_read_response};
use super::{SyncError, validate_path_segment};

/// Fetches, checks, and pins one user's root identity.
#[derive(Debug, Clone)]
pub struct UserIdentityReadStep {
    user_id: String,
    provenance: IdentityPinProvenance,
    signing_key_fingerprint: Option<String>,
    encapsulation_key_fingerprint: Option<String>,
    bundle_fingerprint: Option<String>,
    signed_identity: Option<String>,
    requested: bool,
}

impl UserIdentityReadStep {
    /// Prepares a read that refuses an identity other than `expected`.
    #[must_use]
    pub fn new(
        user_id: &str,
        provenance: IdentityPinProvenance,
        expected: ExpectedUserIdentityFingerprints<'_>,
    ) -> Self {
        Self {
            user_id: user_id.to_owned(),
            provenance,
            signing_key_fingerprint: expected.signing_key_fingerprint.map(str::to_owned),
            encapsulation_key_fingerprint: expected
                .encapsulation_key_fingerprint
                .map(str::to_owned),
            bundle_fingerprint: expected.bundle_fingerprint.map(str::to_owned),
            signed_identity: None,
            requested: false,
        }
    }

    /// Prepares a read of a member, whom signed policies name by `signed_identity`. An
    /// identity that is another one is the server's invention.
    #[must_use]
    pub fn of_member(user_id: &str, signed_identity: String) -> Self {
        Self {
            signed_identity: Some(signed_identity),
            ..Self::new(
                user_id,
                IdentityPinProvenance::Observed,
                ExpectedUserIdentityFingerprints::default(),
            )
        }
    }

    /// Whose identity this reads.
    #[must_use]
    pub fn user_id(&self) -> &str {
        &self.user_id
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
            },
        )?;
        if let Some(signed) = &self.signed_identity {
            let (signing, recovery) = decode_pin_public_keys(&pin)?;
            let served =
                user_identity_bundle_fingerprint(api_origin, &self.user_id, &signing, &recovery);
            if served != *signed {
                return Err(another_identity(&self.user_id));
            }
        }
        Ok(VerifiedReadProgress::Done(
            upsert_trusted_user_identity_pin(storage, &pin)?,
        ))
    }
}
