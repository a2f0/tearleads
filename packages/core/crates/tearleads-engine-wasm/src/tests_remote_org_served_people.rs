//! What the server says of the people of an organization.

use tearleads_client::ports::{PortError, RngPort};
use tearleads_engine::auth::device_enrollment::{RootKeyMaterial, author_genesis_device_state};
use tearleads_engine::blobs::PureRustBulkCrypto;
use zeroize::Zeroizing;

use super::*;

/// Repeats one byte, so that a chain of devices starts with the key in [`TestKeys`].
struct Same(u8);

impl RngPort for Same {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        dest.fill(self.0);
        Ok(())
    }
}

impl TestKeys {
    /// The devices of `user_id`, who has these keys, and the hash of their state. The
    /// first device keeps `epoch_secret`.
    pub(crate) fn first_device(&self, user_id: &str, epoch_secret: u8) -> (Value, String) {
        let root = RootKeyMaterial {
            signing_public_key: self.verify_key.clone(),
            signing_secret_key: Zeroizing::new(self.sign_key.clone()),
            recovery_public_key: self.encap_key.clone(),
            recovery_secret_key: Zeroizing::new(self.decap_key.clone()),
        };
        let rng = &mut Same(epoch_secret);
        let crypto = &PureRustBulkCrypto;
        let first = author_genesis_device_state(crypto, rng, user_id, &root, None, None, NOW_ISO);
        let first = first.unwrap().bundle;
        let listed = json!({
            "head": { "userId": user_id, "version": 1, "stateHash": first.state_hash },
            "links": [first.bundle_json["link"]],
        });
        (listed, first.state_hash)
    }

    /// These keys as those of `user_id`.
    pub(crate) fn identity(&self, user_id: &str) -> Value {
        json!({
            "userId": user_id,
            "signingPublicKey": encode_canonical_base64(&self.verify_key),
            "signingKeyFingerprint": self.signing_fp,
            "encapsulationPublicKey": encode_canonical_base64(&self.encap_key),
            "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&self.encap_key)),
        })
    }
}
