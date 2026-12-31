//! What the server says of the people of an organization.

use tearleads_client::ports::{PortError, RngPort};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_engine::auth::device_enrollment::{
    AuthoredGenesisDevice, RootKeyMaterial, author_genesis_device_state,
};
use tearleads_engine::auth::device_keys::{
    AuthorDeviceStateInput, DevicePublicKeys, DeviceStateSigner, PreviousChainContext,
    author_user_device_state,
};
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
    fn genesis(&self, user_id: &str, epoch_secret: u8) -> AuthoredGenesisDevice {
        let root = RootKeyMaterial {
            signing_public_key: self.verify_key.clone(),
            signing_secret_key: Zeroizing::new(self.sign_key.clone()),
            recovery_public_key: self.recovery_key.clone(),
            recovery_secret_key: Zeroizing::default(),
        };
        let rng = &mut Same(epoch_secret);
        let crypto = &PureRustBulkCrypto;
        author_genesis_device_state(crypto, rng, user_id, &root, None, None, NOW_ISO).unwrap()
    }

    /// The devices of `user_id`, who has these keys, and the hash of their state. The
    /// first device keeps `epoch_secret`.
    pub(crate) fn first_device(&self, user_id: &str, epoch_secret: u8) -> (Value, String) {
        let first = self.genesis(user_id, epoch_secret).bundle;
        let listed = json!({
            "head": { "userId": user_id, "version": 1, "stateHash": first.state_hash },
            "links": [first.bundle_json["link"]],
        });
        (listed, first.state_hash)
    }

    /// What follows [`Self::first_device`] in the list once `user_id` has replaced `epoch_secret`.
    pub(crate) fn renewed_key(&self, user_id: &str, epoch_secret: u8) -> Value {
        let renewed = epoch_secret.wrapping_add(1);
        let first = self.genesis(user_id, epoch_secret);
        let (keys, head) = (first.device_keys, first.bundle.head_state);
        let listed = &head.devices[0];
        let key_fingerprint = &head.user_encryption_key_fingerprint;
        let chain = UserDeviceChain {
            user_id: user_id.to_owned(),
            root_signing_key_fingerprint: head.root_signing_key_fingerprint.clone(),
            root_recovery_key_fingerprint: head.root_recovery_key_fingerprint.clone(),
            head_version: head.version,
            head_key_epoch: head.key_epoch,
            head_user_encryption_key_fingerprint: key_fingerprint.clone(),
            head_state_hash: Some(first.bundle.state_hash),
            devices: vec![ChainDevice {
                device_id: keys.device_id.clone(),
                signing_key_fingerprint: listed.signing_key_fingerprint.clone(),
                encapsulation_key_fingerprint: listed.encapsulation_key_fingerprint.clone(),
                added_at: NOW_ISO.to_owned(),
                active: true,
                signing_public_key: HeldSigningKey::Bytes(keys.signing_public_key.clone()),
            }],
            key_epoch_fingerprints: vec![key_fingerprint.clone()],
        };
        let public_keys = DevicePublicKeys {
            signing_public_key: keys.signing_public_key.clone(),
            encapsulation_public_key: keys.encapsulation_public_key.clone(),
        };
        let next = AuthorDeviceStateInput {
            user_id,
            root_signing_public_key: &self.verify_key,
            root_recovery_public_key: &self.recovery_key,
            previous: Some(PreviousChainContext {
                chain: &chain,
                head_state: &head,
                device_public_keys: &StringMap::from([(keys.device_id.clone(), public_keys)]),
            }),
            add_devices: &[],
            remove_device_ids: &[],
            update_device_labels: &StringMap::new(),
            update_device_descriptors: &StringMap::new(),
            key_epoch_secrets: &[[epoch_secret; 32], [renewed; 32]],
            signer: DeviceStateSigner::Root {
                signing_secret_key: &self.sign_key,
            },
            signed_at: NOW_ISO,
        };
        let rng = &mut Same(renewed);
        let next = author_user_device_state(&PureRustBulkCrypto, rng, &next).unwrap();
        json!({
            "head": { "userId": user_id, "version": 2, "stateHash": next.state_hash },
            "links": [next.bundle_json["link"]],
        })
    }

    /// These keys as those of `user_id`.
    pub(crate) fn identity(&self, user_id: &str) -> Value {
        let pop = crate::sync::tests_http_slot_races::test_root_identity_pop(
            "https://api.example",
            user_id,
            &self.verify_key,
            &self.sign_key,
            &self.recovery_key,
        );
        json!({
            "userId": user_id,
            "signingPublicKey": encode_canonical_base64(&self.verify_key),
            "signingKeyFingerprint": self.signing_fp,
            "encapsulationPublicKey": encode_canonical_base64(&self.recovery_key),
            "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&self.recovery_key)),
            "rootIdentityPop": pop,
        })
    }
}
