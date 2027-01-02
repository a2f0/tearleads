//! Per-device ML-DSA-87 signing identities for the deterministic simulator.

use tearleads_client::ports::RngPort;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::sync::attachments::AttachmentEventSigner;
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::AccessEventSigner;
use zeroize::Zeroizing;

use crate::error::SimError;
use crate::rng::SimRng;

/// One simulated device's real ML-DSA-87 signing identity.
#[derive(Clone)]
pub struct DeviceIdentityKeys {
    /// Owning user ID.
    pub user_id: String,
    /// Unique device ID.
    pub device_id: String,
    /// Raw ML-DSA-87 public key (`2,592` bytes).
    pub signing_public_key: Vec<u8>,
    /// Raw ML-DSA-87 secret key (`4,896` bytes, zeroized on drop).
    pub signing_secret_key: Zeroizing<Vec<u8>>,
    /// 64-hex SHA-256 fingerprint of `signing_public_key`.
    pub signing_fingerprint: String,
}

tearleads_core::debug_fields! { |it| DeviceIdentityKeys {
    user_id, device_id, signing_fingerprint, signing_public_key_len = it.signing_public_key.len(),
    signing_secret_key: "[REDACTED]", ..
} }

impl DeviceIdentityKeys {
    /// This device as the signer of an access event.
    pub(crate) fn event_signer(&self) -> AccessEventSigner<'_> {
        AccessEventSigner {
            user_id: &self.user_id,
            device_id: &self.device_id,
            key_fingerprint: &self.signing_fingerprint,
            secret_key: &self.signing_secret_key,
        }
    }

    /// Generates a deterministic ML-DSA-87 identity from `rng`.
    ///
    /// # Errors
    /// Returns [`SimError`] if key generation fails.
    pub fn generate(
        rng: &mut SimRng,
        user_id: String,
        device_id: String,
    ) -> Result<Self, SimError> {
        let mut seed = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *seed)?;
        let (pk, sk) = ml_dsa87_keygen(&*seed)
            .map_err(|e| SimError::Internal(format!("ml_dsa87_keygen failed: {e}")))?;
        let fp = hex_lower(&sha256_bytes(&pk));
        Ok(Self {
            user_id,
            device_id,
            signing_public_key: pk,
            signing_secret_key: Zeroizing::new(sk),
            signing_fingerprint: fp,
        })
    }

    /// Returns this device's [`WriterKeyIdentity`] key for verification maps.
    #[must_use]
    pub fn writer_identity(&self) -> WriterKeyIdentity {
        WriterKeyIdentity {
            writer_user_id: self.user_id.clone(),
            writer_device_id: self.device_id.clone(),
            writer_key_fingerprint: self.signing_fingerprint.clone(),
        }
    }

    /// Borrows this device's identity as an [`AttachmentEventSigner`].
    #[must_use]
    pub fn attachment_signer(&self) -> AttachmentEventSigner<'_> {
        AttachmentEventSigner {
            signer_user_id: &self.user_id,
            signer_device_id: &self.device_id,
            signer_public_key: &self.signing_public_key,
            signer_secret_key: &self.signing_secret_key,
        }
    }
}
