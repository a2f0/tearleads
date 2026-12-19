//! When an enrolled device may sign: at the newest state of its user's device
//! chain that this install knows, and not after it was removed.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::KeyingVerificationCode;

use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, RootKeyMaterial, decode_enrollment_keys, enroll_user_device,
};
use crate::auth::device_management::{DeviceMutationActor, remove_user_device};
use crate::auth::enrolled_signer::{EnrolledSigner, enrolled_user_keys, load_enrolled_signer};
use crate::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const ORIGIN: &str = "https://api.tearleads.test";
const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW_ISO: &str = "2026-04-02T12:00:00.000Z";

/// A server that can answer with an older device list than it holds.
struct Server {
    chain: StatefulDeviceChainHttp,
    old: Option<(Vec<Value>, Option<Value>)>,
    old_answers: usize,
    asked: usize,
}

impl Server {
    fn swap_old(&mut self) {
        if let Some((links, head)) = &mut self.old {
            std::mem::swap(links, &mut self.chain.links);
            std::mem::swap(head, &mut self.chain.head);
        }
    }
}

impl HttpPort for Server {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.asked += 1;
        if self.old_answers == 0 {
            return self.chain.send(request);
        }
        self.old_answers -= 1;
        self.swap_old();
        let answer = self.chain.send(request);
        self.swap_old();
        answer
    }
}

struct Device {
    _dir: TempTestDir,
    db: tearleads_sqlite::NativeSqliteConnection,
    id: String,
}

struct World {
    rng: TestRng,
    root: RootKeyMaterial,
    server: Server,
}

impl World {
    fn new() -> Self {
        let mut rng = TestRng(91);
        let root = gen_root_keys(&mut rng);
        Self {
            rng,
            root,
            server: Server {
                chain: StatefulDeviceChainHttp::new(),
                old: None,
                old_answers: 0,
                asked: 0,
            },
        }
    }

    /// Runs `call` with a client of Alice's session.
    fn with_client<T>(
        &mut self,
        call: impl FnOnce(
            &mut SyncHttpClient<'_, Server, FixedClock>,
            &RootKeyMaterial,
            &mut TestRng,
        ) -> T,
    ) -> T {
        let clock = FixedClock(1_775_100_000_000);
        let mut client = SyncHttpClient::new(ORIGIN, &mut self.server, &clock).unwrap();
        client
            .set_session(SessionContext {
                user_id: ALICE.to_owned(),
                token: "tok".to_owned(),
                issued_at_ms: clock.0,
                login_ws_ticket: None,
            })
            .unwrap();
        call(&mut client, &self.root, &mut self.rng)
    }

    fn enroll(&mut self, label: &str) -> Device {
        let dir = TempTestDir::new(label);
        let mut db = open_chacha_db(&dir, "d.db", 0x51);
        let outcome = self
            .with_client(|client, root, rng| {
                enroll_user_device(
                    &mut db,
                    client,
                    &PureRustBulkCrypto,
                    rng,
                    ALICE,
                    root,
                    Some(label),
                    None,
                    NOW_ISO,
                )
            })
            .unwrap();
        let DeviceEnrollmentOutcome::Enrolled { enrollment, .. } = outcome else {
            panic!("expected an enrolled device");
        };
        Device {
            _dir: dir,
            db,
            id: enrollment.device_id,
        }
    }

    fn remove(&mut self, by: &mut Device, removed: &Device) {
        let keys = decode_enrollment_keys(&row(by)).unwrap();
        let _ = self
            .with_client(|client, root, rng| {
                remove_user_device(
                    &mut by.db,
                    client,
                    &PureRustBulkCrypto,
                    rng,
                    ALICE,
                    &root.signing_public_key,
                    &root.recovery_public_key,
                    DeviceMutationActor::Device {
                        device_id: &keys.device_id,
                        signing_secret_key: &keys.signing_secret_key,
                        encapsulation_secret_key: &keys.encapsulation_secret_key,
                    },
                    &removed.id,
                    NOW_ISO,
                )
            })
            .unwrap();
    }

    /// Moves the device's checkpoint to the server's head, as any other verified
    /// read of the device list does, and leaves its enrollment row behind.
    fn see_head(&self, device: &mut Device) {
        let head = self.server.chain.head.as_ref().unwrap();
        let _ = advance_user_device_chain_checkpoint(
            &mut device.db,
            &UserDeviceChainCheckpoint {
                identity_trust_domain: ORIGIN.to_owned(),
                user_id: ALICE.to_owned(),
                root_signing_key_fingerprint: hex_lower(&sha256_bytes(
                    &self.root.signing_public_key,
                )),
                root_recovery_key_fingerprint: hex_lower(&sha256_bytes(
                    &self.root.recovery_public_key,
                )),
                version: head["version"].as_i64().unwrap(),
                state_hash: head["stateHash"].as_str().unwrap().to_owned(),
                updated_at: NOW_ISO.to_owned(),
            },
        )
        .unwrap();
    }

    /// Makes the next `answers` of the server show the list as it is now.
    fn answer_with_this_list(&mut self) {
        let chain = &self.server.chain;
        self.server.old = Some((chain.links.clone(), chain.head.clone()));
    }

    /// Loads the signer, and counts the requests that took.
    fn load(&mut self, device: &mut Device) -> (Result<Option<EnrolledSigner>, SyncError>, usize) {
        let before = self.server.asked;
        let loaded = self.with_client(|client, _, _| {
            load_enrolled_signer(&mut device.db, client, &PureRustBulkCrypto, ALICE, NOW_ISO)
        });
        (loaded, self.server.asked - before)
    }

    fn name_at_head(&self, device: &Device) -> String {
        let head = self.server.chain.head.as_ref().unwrap();
        device_signer_name(&device.id, head["stateHash"].as_str().unwrap()).unwrap()
    }
}

fn row(device: &mut Device) -> UserDeviceEnrollment {
    get_user_device_enrollment(&mut device.db, ORIGIN, ALICE)
        .unwrap()
        .unwrap()
}

#[test]
fn a_current_enrollment_signs_without_asking_the_server() {
    let mut world = World::new();
    let mut phone = world.enroll("signer-current");
    let (signer, asked) = world.load(&mut phone);
    let signer = signer.unwrap().unwrap();
    let keys = decode_enrollment_keys(&row(&mut phone)).unwrap();
    assert_eq!(signer.signer_name, world.name_at_head(&phone));
    assert_eq!(signer.signing_secret_key, keys.signing_secret_key);
    assert_eq!(signer.user_secret_keys_by_fingerprint.len(), 1);
    assert_eq!(asked, 0);
    assert!(!format!("{signer:?}").contains("secret"));
}

#[test]
fn an_enrollment_behind_the_checkpoint_is_read_again_before_it_signs() {
    let mut world = World::new();
    let mut phone = world.enroll("signer-stale-phone");
    let mut laptop = world.enroll("signer-stale-laptop");
    let tablet = world.enroll("signer-stale-tablet");
    let written_at = row(&mut phone).chain_version;
    world.remove(&mut laptop, &tablet);
    world.see_head(&mut phone);

    let (signer, _) = world.load(&mut phone);
    let signer = signer.unwrap().unwrap();
    assert_eq!(signer.signer_name, world.name_at_head(&phone));
    // The removal started a new key epoch, which the old row did not have.
    assert_eq!(signer.user_secret_keys_by_fingerprint.len(), 2);
    assert!(row(&mut phone).chain_version > written_at);
    assert_eq!(world.load(&mut phone).1, 0, "the row is current now");
}

#[test]
fn a_removed_device_gets_no_signer_and_loses_its_keys() {
    let mut world = World::new();
    let mut phone = world.enroll("signer-removed-phone");
    let mut laptop = world.enroll("signer-removed-laptop");
    world.remove(&mut laptop, &phone);
    world.see_head(&mut phone);

    assert!(world.load(&mut phone).0.unwrap().is_none());
    let scrubbed = row(&mut phone);
    assert_eq!(scrubbed.status, DeviceEnrollmentStatus::Removed);
    let keys = decode_enrollment_keys(&scrubbed).unwrap();
    assert!(keys.signing_secret_key.is_empty() && keys.encapsulation_secret_key.is_empty());
    assert!(enrolled_user_keys(&scrubbed).unwrap().is_empty());
    let (again, asked) = world.load(&mut phone);
    assert!(again.unwrap().is_none());
    assert_eq!(asked, 0, "a removed device stays removed");
}

#[test]
fn an_old_device_list_is_refused_and_only_a_second_one_is_evidence() {
    let mut world = World::new();
    let mut phone = world.enroll("signer-old-phone");
    world.answer_with_this_list();
    let _laptop = world.enroll("signer-old-laptop");
    world.see_head(&mut phone);

    // The first answer may have been on its way when the checkpoint moved.
    world.server.old_answers = 1;
    let signer = world.load(&mut phone).0.unwrap().unwrap();
    assert_eq!(signer.signer_name, world.name_at_head(&phone));

    let _tablet = world.enroll("signer-old-tablet");
    world.see_head(&mut phone);
    world.server.old_answers = usize::MAX;
    let (refused, asked) = world.load(&mut phone);
    let Err(SyncError::Keying(refusal)) = refused else {
        panic!("expected a refusal that is recorded, got {refused:?}");
    };
    assert_eq!(
        refusal.verification_code(),
        Some(KeyingVerificationCode::Rollback)
    );
    assert_eq!(asked, 2);
}

#[test]
fn an_unreachable_server_leaves_an_old_enrollment_unsigned() {
    let mut world = World::new();
    let mut phone = world.enroll("signer-offline-phone");
    let _laptop = world.enroll("signer-offline-laptop");
    world.see_head(&mut phone);
    let chain = std::mem::take(&mut world.server.chain);
    world.server.chain.head = None;
    assert!(world.load(&mut phone).0.is_err());
    world.server.chain = chain;
    assert!(world.load(&mut phone).0.unwrap().is_some());
}

#[test]
fn an_install_without_an_enrolled_device_has_no_signer() {
    let mut world = World::new();
    let dir = TempTestDir::new("signer-none");
    let mut none = Device {
        db: open_chacha_db(&dir, "d.db", 0x51),
        _dir: dir,
        id: String::new(),
    };
    let (refused, asked) = world.load(&mut none);
    assert!(matches!(refused, Err(SyncError::Protocol(_))));
    assert_eq!(asked, 0);
}
