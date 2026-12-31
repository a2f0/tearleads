//! A member of a shared organization who removes a device.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::device_enrollments::get_user_device_enrollment;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::{KeyingRefusal, read_artifact};
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::admin_roster_vouching_fixtures::{
    CAROL, DAVE, MEMBER_GRP, NOW_ISO, ORIGIN, RosterDevice, RosterUser, authed_chain_client,
};
use super::admin_shared_org_rotation_fixtures::{Member, SharedOrg};
use super::admin_shared_org_rotation_folder_fixtures::actor;
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, decode_enrollment_keys, enroll_user_device,
};
use crate::auth::device_management::{
    DeviceMutationActor, RemoveUserDeviceInput, remove_user_device,
};
use crate::auth::tests::auth_device_enrollment_tests::StatefulDeviceChainHttp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_test_helpers::UserActor;
use crate::sync::{artifact_from_json, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

/// Carol's devices before and after she adds a tablet, and the tablet, which makes folders
/// for her first key.
pub(crate) fn add_a_tablet(
    rng: &mut TestRng,
    carol: &RosterUser,
    chain: &mut StatefulDeviceChainHttp,
) -> ([StatefulDeviceChainHttp; 2], UserActor) {
    let before = chain.clone();
    let mut tablet = CarolWithTwoDevices::enroll(rng, carol, chain, "tablet");
    let (device_id, public_key, secret_key, _) = CarolWithTwoDevices::keys_of(&mut tablet);
    let mut on_the_tablet = actor(carol);
    let author = &mut on_the_tablet.author;
    let state_hash = chain.head.as_ref().unwrap()["stateHash"].as_str().unwrap();
    author.signer_device_id = device_signer_name(&device_id, state_hash).unwrap();
    author.signer_public_key = public_key;
    author.signer_secret_key = Zeroizing::new(secret_key);
    ([before, chain.clone()], on_the_tablet)
}

/// Carol, who has a phone and a laptop and removes the phone.
pub(crate) struct CarolWithTwoDevices {
    pub(crate) carol: RosterUser,
    /// It saw her devices last before it was removed.
    phone: RosterDevice,
    laptop: RosterDevice,
}

impl CarolWithTwoDevices {
    pub(crate) fn create(rng: &mut TestRng) -> Self {
        let (carol, mut phone) = RosterUser::create_with_device(rng, CAROL);
        let laptop = Self::enroll(rng, &carol, &mut phone.chain, "laptop");
        Self {
            carol,
            phone,
            laptop,
        }
    }

    fn enroll(
        rng: &mut TestRng,
        carol: &RosterUser,
        chain: &mut StatefulDeviceChainHttp,
        name: &str,
    ) -> RosterDevice {
        let dir = TempTestDir::new(name);
        let mut db = open_chacha_db(&dir, "client.db", 0x12);
        let clock = FixedClock(1_775_000_000_000);
        let count_before = chain.links.len();
        let enrolled = enroll_user_device(
            &mut db,
            &mut authed_chain_client(chain, &clock, CAROL),
            &PureRustBulkCrypto,
            rng,
            &EnrollUserDeviceInput {
                user_id: CAROL,
                root_keys: &carol.root,
                label: Some(name),
                descriptor: None,
                now_iso: NOW_ISO,
            },
        )
        .unwrap();
        assert!(matches!(enrolled, DeviceEnrollmentOutcome::Enrolled { .. }));
        // `TestRng` soon repeats itself, and then this is a device that she already has.
        assert_eq!(chain.links.len(), count_before + 1, "use another seed");
        RosterDevice {
            _dir: dir,
            db,
            chain: chain.clone(),
        }
    }

    /// [`add_a_tablet`] with the devices that she has now.
    pub(crate) fn add_a_tablet(
        &mut self,
        rng: &mut TestRng,
    ) -> ([StatefulDeviceChainHttp; 2], UserActor) {
        add_a_tablet(rng, &self.carol, &mut self.laptop.chain)
    }

    /// An organization that she is in. Bob's install has verified her through a link.
    pub(crate) fn organization(&self, rng: &mut TestRng) -> SharedOrg {
        let member = Member {
            user: &self.carol,
            pin: Some(IdentityPinProvenance::Link),
        };
        let mut org = SharedOrg::create(rng, &[member]);
        org.http.show_devices(CAROL, &self.laptop.chain);
        org
    }

    fn keys_of(device: &mut RosterDevice) -> (String, Vec<u8>, Vec<u8>, Vec<u8>) {
        let row = get_user_device_enrollment(&mut device.db, ORIGIN, CAROL).unwrap();
        let keys = decode_enrollment_keys(&row.unwrap()).unwrap();
        (
            keys.device_id,
            keys.signing_public_key,
            keys.signing_secret_key.to_vec(),
            keys.encapsulation_secret_key.to_vec(),
        )
    }

    /// The laptop removes the phone, which gives Carol a new key.
    pub(crate) fn remove_phone(&mut self, rng: &mut TestRng) -> StatefulDeviceChainHttp {
        let (phone_id, ..) = Self::keys_of(&mut self.phone);
        let (device_id, _, signing_key, decryption_key) = Self::keys_of(&mut self.laptop);
        let clock = FixedClock(1_775_000_000_000);
        let mut client = authed_chain_client(&mut self.laptop.chain, &clock, CAROL);
        let removed = remove_user_device(
            &mut self.laptop.db,
            &mut client,
            &PureRustBulkCrypto,
            rng,
            &RemoveUserDeviceInput {
                user_id: CAROL,
                root_signing_public_key: &self.carol.root.signing_public_key,
                root_recovery_public_key: &self.carol.root.recovery_public_key,
                actor: DeviceMutationActor::Device {
                    device_id: &device_id,
                    signing_secret_key: &signing_key,
                    encapsulation_secret_key: &decryption_key,
                    root_key: None,
                },
                target_device_id: &phone_id,
                now_iso: NOW_ISO,
            },
        )
        .unwrap();
        assert_eq!(removed.key_epoch, 2);
        self.laptop.chain.clone()
    }

    /// Her devices after the laptop gave her another new key.
    pub(crate) fn next_key_of_the_laptop(&mut self, rng: &mut TestRng) -> StatefulDeviceChainHttp {
        self.carol.renew_key(rng, &mut self.laptop);
        self.laptop.chain.clone()
    }

    /// The same devices, but the phone signed the last state, after its removal.
    pub(crate) fn signed_by_the_phone(
        &mut self,
        chain: &StatefulDeviceChainHttp,
    ) -> StatefulDeviceChainHttp {
        let (phone_id, public_key, secret_key, _) = Self::keys_of(&mut self.phone);
        let mut chain = chain.clone();
        let state = &mut chain.links.last_mut().unwrap()["state"];
        state["signerKind"] = json!("device");
        state["signerDeviceId"] = json!(phone_id);
        state["signerKeyFingerprint"] = json!(hex_lower(&sha256_bytes(&public_key)));
        let artifact = artifact_from_json(state).unwrap();
        let (hash, signed_bytes) = read_artifact(Some(&artifact), "state", |value| {
            let (state, _) = UserDeviceState::normalize_signed(value)?;
            Ok::<_, KeyingRefusal>((state.hash()?, state.signing_bytes()?))
        })
        .unwrap()
        .unwrap();
        let signature = ml_dsa87_sign(&signed_bytes, &secret_key, &[7; 32], &[], false).unwrap();
        state["signature"] = json!(encode_canonical_base64(&signature));
        chain.head.as_mut().unwrap()["stateHash"] = json!(hex_lower(&hash));
        chain
    }

    /// Her devices as if the phone had not been removed. It signs `new_keys` new keys on
    /// top of the state before that.
    pub(crate) fn branch_of_the_phone(
        &mut self,
        rng: &mut TestRng,
        new_keys: usize,
    ) -> StatefulDeviceChainHttp {
        for _ in 0..new_keys {
            self.carol.renew_key(rng, &mut self.phone);
        }
        self.phone.chain.clone()
    }
}

/// Carol has removed her phone, and nobody has looked since.
pub(crate) fn after_a_removal(
    rng: &mut TestRng,
    folders: &[&str],
) -> (CarolWithTwoDevices, SharedOrg) {
    let mut carol = CarolWithTwoDevices::create(rng);
    let mut org = carol.organization(rng);
    for id in folders {
        org.add_direct_folder(rng, id, &[&carol.carol]);
    }
    let devices = carol.remove_phone(rng);
    org.http.show_devices(CAROL, &devices);
    (carol, org)
}

/// The same with Dave, whom Bob's install knows only by what the server showed first. The
/// groups are current, so nothing else looks at who he is.
pub(crate) fn after_a_removal_with_dave(
    rng: &mut TestRng,
) -> (CarolWithTwoDevices, RosterUser, SharedOrg) {
    let mut carol = CarolWithTwoDevices::create(rng);
    let dave = RosterUser::create(rng, DAVE);
    let by_link = Some(IdentityPinProvenance::Link);
    let by_sight = Some(IdentityPinProvenance::Observed);
    let members = [(&carol.carol, by_link), (&dave, by_sight)];
    let mut org = SharedOrg::create(rng, &members.map(|(user, pin)| Member { user, pin }));
    let devices = carol.remove_phone(rng);
    org.http.show_devices(CAROL, &devices);
    assert_eq!(org.rotate_all(rng), [MEMBER_GRP]);
    (carol, dave, org)
}
