//! One device rewrites and clears another's descriptor: the named device's
//! field is sealed afresh, and every other sealed field carries unchanged.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_core::canonical::StringMap;
use tearleads_core::keying::device::progress::UserDeviceChain;
use zeroize::Zeroizing;

use super::auth_device_enrollment_tests::gen_root_keys;
use super::auth_device_security_tests::chain_device_for;
use crate::auth::device_enrollment::RootKeyMaterial;
use crate::auth::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, AuthoredDeviceStateBundle, DevicePublicKeys,
    DeviceStateSigner, GeneratedDeviceKeys, PreviousChainContext, UserDeviceDescriptor,
    UserDevicePlatform, author_user_device_state, generate_user_device_keys,
    open_user_device_descriptor, open_user_device_label,
};
use crate::auth::device_management::DeviceFieldUpdate;
use crate::blobs::PureRustBulkCrypto;
use crate::test_support::TestRng;

const USER_ID: &str = "44444444-4444-4444-8444-444444444444";
const SECRET: [u8; 32] = [0x66; 32];

/// A two-device chain: the laptop signs every change after the root's genesis.
struct Pair {
    root: RootKeyMaterial,
    laptop: GeneratedDeviceKeys,
    phone: GeneratedDeviceKeys,
    keys: StringMap<DevicePublicKeys>,
}

impl Pair {
    fn new(rng: &mut TestRng) -> Self {
        let root = gen_root_keys(rng);
        let (laptop, phone) = (
            generate_user_device_keys(rng).unwrap(),
            generate_user_device_keys(rng).unwrap(),
        );
        let keys = [&laptop, &phone]
            .into_iter()
            .map(|device| {
                (
                    device.device_id.clone(),
                    DevicePublicKeys {
                        signing_public_key: device.signing_public_key.clone(),
                        encapsulation_public_key: device.encapsulation_public_key.clone(),
                    },
                )
            })
            .collect();
        Self {
            root,
            laptop,
            phone,
            keys,
        }
    }

    fn genesis(
        &self,
        rng: &mut TestRng,
        laptop: &UserDeviceDescriptor,
        phone: &UserDeviceDescriptor,
    ) -> AuthoredDeviceStateBundle {
        let specs = [
            device_spec(&self.laptop, "Laptop", laptop),
            device_spec(&self.phone, "Phone", phone),
        ];
        self.author(rng, None, &specs, None)
    }

    /// The laptop rewrites (or, with `None`, clears) the phone's descriptor.
    fn describe_phone(
        &self,
        rng: &mut TestRng,
        head: &AuthoredDeviceStateBundle,
        descriptor: Option<UserDeviceDescriptor>,
    ) -> AuthoredDeviceStateBundle {
        let state = &head.head_state;
        let chain = UserDeviceChain {
            user_id: USER_ID.to_owned(),
            root_signing_key_fingerprint: state.root_signing_key_fingerprint.clone(),
            root_recovery_key_fingerprint: state.root_recovery_key_fingerprint.clone(),
            head_version: f64::from(head.version),
            head_key_epoch: 1.0,
            head_user_encryption_key_fingerprint: state.user_encryption_key_fingerprint.clone(),
            head_state_hash: Some(head.state_hash.clone()),
            devices: vec![
                chain_device_for(head, &self.laptop),
                chain_device_for(head, &self.phone),
            ],
            key_epoch_fingerprints: vec![state.user_encryption_key_fingerprint.clone()],
        };
        let previous = PreviousChainContext {
            chain: &chain,
            head_state: state,
            device_public_keys: &self.keys,
        };
        let update = DeviceFieldUpdate::Descriptor(descriptor);
        self.author(
            rng,
            Some(previous),
            &[],
            Some((&self.phone.device_id, &update)),
        )
    }

    fn author(
        &self,
        rng: &mut TestRng,
        previous: Option<PreviousChainContext<'_>>,
        add_devices: &[AuthoredDeviceSpec<'_>],
        update_field: Option<(&str, &DeviceFieldUpdate)>,
    ) -> AuthoredDeviceStateBundle {
        let signer = if previous.is_some() {
            DeviceStateSigner::Device {
                device_id: &self.laptop.device_id,
                signing_secret_key: &self.laptop.signing_secret_key,
            }
        } else {
            DeviceStateSigner::Root {
                signing_secret_key: &self.root.signing_secret_key,
            }
        };
        author_user_device_state(
            &PureRustBulkCrypto,
            rng,
            &AuthorDeviceStateInput {
                user_id: USER_ID,
                root_signing_public_key: &self.root.signing_public_key,
                root_recovery_public_key: &self.root.recovery_public_key,
                previous,
                add_devices,
                remove_device_ids: &[],
                update_field,
                key_epoch_secrets: &[Zeroizing::new(SECRET)],
                signer,
                signed_at: "2026-06-01T00:00:00.000Z",
            },
        )
        .unwrap()
    }
}

fn device_spec<'a>(
    device: &'a GeneratedDeviceKeys,
    label: &'a str,
    descriptor: &'a UserDeviceDescriptor,
) -> AuthoredDeviceSpec<'a> {
    AuthoredDeviceSpec {
        device_id: &device.device_id,
        signing_public_key: &device.signing_public_key,
        encapsulation_public_key: &device.encapsulation_public_key,
        label: Some(label),
        descriptor: Some(descriptor),
    }
}

/// A device's sealed label and descriptor as the state holds them.
fn sealed_fields(
    bundle: &AuthoredDeviceStateBundle,
    device: &GeneratedDeviceKeys,
) -> (Option<String>, Option<String>) {
    let entry = bundle
        .head_state
        .devices
        .iter()
        .find(|entry| entry.device_id == device.device_id)
        .unwrap();
    (
        entry.encrypted_label.clone(),
        entry.encrypted_descriptor.clone(),
    )
}

/// A device's label and descriptor, opened under the chain's one key epoch.
fn opened_fields(
    bundle: &AuthoredDeviceStateBundle,
    device: &GeneratedDeviceKeys,
) -> (String, Option<UserDeviceDescriptor>) {
    let (label, descriptor) = sealed_fields(bundle, device);
    let id = &device.device_id;
    (
        open_user_device_label(&PureRustBulkCrypto, &SECRET, USER_ID, id, &label.unwrap()).unwrap(),
        descriptor.map(|sealed| {
            open_user_device_descriptor(&PureRustBulkCrypto, &SECRET, USER_ID, id, &sealed).unwrap()
        }),
    )
}

#[test]
fn one_device_rewrites_and_clears_anothers_descriptor_and_the_rest_carries() {
    let mut rng = TestRng(17);
    let pair = Pair::new(&mut rng);
    let laptop = UserDeviceDescriptor {
        platform: UserDevicePlatform::Desktop,
        os: Some("macOS 26".to_owned()),
    };
    // Safari on the phone registered as a Mac; the laptop corrects it.
    let misread = UserDeviceDescriptor {
        platform: UserDevicePlatform::Web,
        os: Some("macOS".to_owned()),
    };
    let corrected = UserDeviceDescriptor {
        platform: UserDevicePlatform::Ios,
        os: Some("iOS 19".to_owned()),
    };
    let genesis = pair.genesis(&mut rng, &laptop, &misread);

    let rewritten = pair.describe_phone(&mut rng, &genesis, Some(corrected.clone()));
    assert_eq!(rewritten.version, 2);
    assert_eq!(
        opened_fields(&rewritten, &pair.phone),
        ("Phone".to_owned(), Some(corrected))
    );
    assert_ne!(
        sealed_fields(&rewritten, &pair.phone).1,
        sealed_fields(&genesis, &pair.phone).1
    );
    // The writer's own fields, and the phone's label, carry as sealed.
    assert_eq!(
        sealed_fields(&rewritten, &pair.laptop),
        sealed_fields(&genesis, &pair.laptop)
    );
    assert_eq!(
        sealed_fields(&rewritten, &pair.phone).0,
        sealed_fields(&genesis, &pair.phone).0
    );
    assert_eq!(
        opened_fields(&rewritten, &pair.laptop),
        ("Laptop".to_owned(), Some(laptop.clone()))
    );

    let cleared = pair.describe_phone(&mut rng, &rewritten, None);
    assert_eq!(cleared.version, 3);
    assert_eq!(
        opened_fields(&cleared, &pair.phone),
        ("Phone".to_owned(), None)
    );
    assert_eq!(
        sealed_fields(&cleared, &pair.laptop),
        sealed_fields(&genesis, &pair.laptop)
    );
    assert_eq!(
        opened_fields(&cleared, &pair.laptop),
        ("Laptop".to_owned(), Some(laptop))
    );
}
