#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{ContainerMutationAuthor, UserEncryptionTarget};
use zeroize::Zeroizing;

use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_org_mutations::{API, NOW_ISO, TestKeys, USER_ID};
use crate::sync::tests_live_sync_fixtures::LiveActor;
use crate::test_host::NativeCallbackHost;

impl TestKeys {
    /// The change that adds the holder of these keys to a group.
    pub(crate) fn as_new_member(&self, user_id: &str) -> Value {
        let (entry, _) = self.group_member(user_id, "member");
        json!({
            "userId": user_id,
            "identityBundleFingerprint": entry.identity_bundle_fingerprint,
        })
    }

    /// The install has checked the identity link of `user_id`, and followed their devices.
    pub(crate) fn verify_as(&self, host: &NativeCallbackHost, user_id: &str) {
        self.pin_as(host, user_id, IdentityPinProvenance::Link);
    }

    /// The install has pinned `user_id` by these keys, and followed their devices.
    pub(crate) fn pin_as(
        &self,
        host: &NativeCallbackHost,
        user_id: &str,
        provenance: IdentityPinProvenance,
    ) {
        self.pin_in(API, host, user_id, provenance);
    }

    /// The same as [`Self::pin_as`], for the server at `trust_domain`.
    pub(crate) fn pin_in(
        &self,
        trust_domain: &str,
        host: &NativeCallbackHost,
        user_id: &str,
        provenance: IdentityPinProvenance,
    ) {
        let recovery_fp = hex_lower(&sha256_bytes(&self.recovery_key));
        let pin = TrustedUserIdentityPin {
            identity_trust_domain: trust_domain.to_owned(),
            user_id: user_id.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&self.verify_key),
            signing_key_fingerprint: self.signing_fp.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&self.recovery_key),
            encapsulation_key_fingerprint: recovery_fp.clone(),
            first_seen_at: NOW_ISO.to_owned(),
            provenance,
        };
        let checkpoint = UserDeviceChainCheckpoint {
            identity_trust_domain: trust_domain.to_owned(),
            user_id: user_id.to_owned(),
            root_signing_key_fingerprint: self.signing_fp.clone(),
            root_recovery_key_fingerprint: recovery_fp,
            version: 1,
            state_hash: self.device_hash.clone(),
            updated_at: NOW_ISO.to_owned(),
        };
        let mut storage = HostStoragePort::new(host);
        let _ = upsert_trusted_user_identity_pin(&mut storage, &pin).unwrap();
        let _ = advance_user_device_chain_checkpoint(&mut storage, &checkpoint).unwrap();
    }
}

/// `keys`, signing as Alice for `organization_id` and reading with Alice's key.
pub(crate) fn live_actor(keys: &TestKeys, organization_id: &str) -> LiveActor {
    LiveActor {
        author: ContainerMutationAuthor {
            organization_id: organization_id.to_owned(),
            signer_user_id: USER_ID.to_owned(),
            signer_device_id: format!("signing-key:{}", keys.signing_fp),
            signer_public_key: keys.verify_key.clone(),
            signer_secret_key: Zeroizing::new(keys.sign_key.clone()),
        },
        target: UserEncryptionTarget {
            user_id: USER_ID.to_owned(),
            user_device_state_hash: keys.device_hash.clone(),
            user_key_epoch: 1,
            key_fingerprint: hex_lower(&sha256_bytes(&keys.encap_key)),
            public_key: keys.encap_key.clone(),
        },
        kem_sk: Zeroizing::new(keys.decap_key.clone()),
        signer_fp: keys.signing_fp.clone(),
    }
}
