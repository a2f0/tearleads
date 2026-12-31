#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::device_enrollments::{
    get_user_device_enrollment, save_user_device_enrollment,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_core::keying::limits;

use super::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, RootKeyMaterial, enroll_user_device,
};
use crate::auth::device_keys::{DeviceStateSigner, UserDeviceDescriptor, UserDevicePlatform};
use crate::auth::device_management::{
    DeviceFieldUpdate, DeviceMutationActor, ListUserDevicesInput, RotateUserDeviceKeyEpochInput,
    UpdateUserDeviceFieldInput, UserDeviceSummary, list_user_devices, rotate_user_device_key_epoch,
    update_user_device_field,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::{OwnDeviceFault, SyncError};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const ORIGIN: &str = "https://api.tearleads.test";
const USER_ID: &str = "22222222-2222-4222-8222-222222222222";
const NOW: &str = "2026-06-01T00:05:00.000Z";

struct Install {
    device_id: String,
    signing_secret_key: Vec<u8>,
    encapsulation_secret_key: Vec<u8>,
}

impl Install {
    fn actor(&self) -> DeviceMutationActor<'_> {
        DeviceMutationActor::Device {
            device_id: &self.device_id,
            signing_secret_key: &self.signing_secret_key,
            encapsulation_secret_key: &self.encapsulation_secret_key,
            root_key: None,
        }
    }
}

fn client<'a>(
    http: &'a mut StatefulDeviceChainHttp,
    clock: &'a FixedClock,
) -> SyncHttpClient<'a, StatefulDeviceChainHttp, FixedClock> {
    let mut client = SyncHttpClient::new(ORIGIN, http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: USER_ID.to_owned(),
            token: "tok-field-update".to_owned(),
            issued_at_ms: 1_765_000_000_000,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

fn enroll(
    db: &mut impl StoragePort,
    http: &mut StatefulDeviceChainHttp,
    rng: &mut TestRng,
    root: &RootKeyMaterial,
) -> Install {
    let descriptor = UserDeviceDescriptor {
        platform: UserDevicePlatform::Web,
        os: Some("macOS".to_owned()),
    };
    let enroll_input = EnrollUserDeviceInput {
        user_id: USER_ID,
        root_keys: root,
        label: Some("Tablet"),
        descriptor: Some(&descriptor),
        now_iso: "2026-06-01T00:00:00.000Z",
    };
    let outcome = if http.links.is_empty() {
        http.seed_genesis_for_db(db, ORIGIN, rng, &enroll_input)
    } else {
        let clock = FixedClock(1_765_000_000_000);
        enroll_user_device(
            db,
            &mut client(http, &clock),
            &PureRustBulkCrypto,
            rng,
            &enroll_input,
        )
        .unwrap()
    };
    let DeviceEnrollmentOutcome::Enrolled { enrollment, .. } = outcome else {
        panic!("expected Enrolled");
    };
    Install {
        device_id: enrollment.device_id,
        signing_secret_key: decode_canonical_base64(&enrollment.signing_private_key).unwrap(),
        encapsulation_secret_key: decode_canonical_base64(&enrollment.encapsulation_secret_key)
            .unwrap(),
    }
}

fn listed(
    db: &mut impl StoragePort,
    http: &mut StatefulDeviceChainHttp,
    root: &RootKeyMaterial,
    install: &Install,
) -> UserDeviceSummary {
    let clock = FixedClock(1_765_000_000_000);
    let mut devices = list_user_devices(
        db,
        &mut client(http, &clock),
        &PureRustBulkCrypto,
        &ListUserDevicesInput {
            user_id: USER_ID,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            unwrap_secret_key: &install.encapsulation_secret_key,
            current_device_id: Some(&install.device_id),
            now_iso: NOW,
        },
    )
    .unwrap();
    assert_eq!(devices.len(), 1);
    devices.pop().unwrap()
}

fn update(
    db: &mut impl StoragePort,
    http: &mut StatefulDeviceChainHttp,
    rng: &mut TestRng,
    root: &RootKeyMaterial,
    install: &Install,
    target: &str,
    field: &DeviceFieldUpdate,
) -> Result<(u32, DeviceFieldUpdate), SyncError> {
    let clock = FixedClock(1_765_000_000_000);
    update_user_device_field(
        db,
        &mut client(http, &clock),
        &PureRustBulkCrypto,
        rng,
        UpdateUserDeviceFieldInput {
            user_id: USER_ID,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            actor: install.actor(),
            target_device_id: target,
            update: field,
            now_iso: NOW,
        },
    )
    .map(|outcome| (outcome.version, outcome.update))
}

#[test]
fn a_descriptor_update_seals_under_the_current_epoch_and_keeps_the_label() {
    let dir = TempTestDir::new("auth-dev-field-update");
    let mut db = open_chacha_db(&dir, "dev.db", 0x41);
    let mut rng = TestRng(9);
    let root = gen_root_keys(&mut rng);
    let mut http = StatefulDeviceChainHttp::new();
    let install = enroll(&mut db, &mut http, &mut rng, &root);

    // Rotate first, so the update must seal under epoch 2 for the list to open it.
    let clock = FixedClock(1_765_000_000_000);
    let rotated = rotate_user_device_key_epoch(
        &mut db,
        &mut client(&mut http, &clock),
        &PureRustBulkCrypto,
        &mut rng,
        &RotateUserDeviceKeyEpochInput {
            user_id: USER_ID,
            root_signing_public_key: &root.signing_public_key,
            root_recovery_public_key: &root.recovery_public_key,
            actor: install.actor(),
            now_iso: NOW,
        },
    )
    .unwrap();
    assert_eq!((rotated.version, rotated.key_epoch), (2, 2));

    // Safari on an iPad registered as a Mac; the user corrects it.
    let corrected = UserDeviceDescriptor {
        platform: UserDevicePlatform::Ios,
        os: Some("iPadOS 19".to_owned()),
    };
    let (version, committed) = update(
        &mut db,
        &mut http,
        &mut rng,
        &root,
        &install,
        &install.device_id,
        &DeviceFieldUpdate::Descriptor(Some(UserDeviceDescriptor {
            platform: UserDevicePlatform::Ios,
            os: Some("  iPadOS 19 ".to_owned()),
        })),
    )
    .unwrap();
    assert_eq!(
        (version, committed),
        (3, DeviceFieldUpdate::Descriptor(Some(corrected.clone())))
    );
    let summary = listed(&mut db, &mut http, &root, &install);
    assert_eq!(summary.descriptor, Some(corrected));
    assert_eq!(summary.label.as_deref(), Some("Tablet"));

    // An empty operating system reads as unknown; None clears the descriptor.
    let platform_only = DeviceFieldUpdate::Descriptor(Some(UserDeviceDescriptor {
        platform: UserDevicePlatform::Cli,
        os: Some("   ".to_owned()),
    }));
    let (_, committed) = update(
        &mut db,
        &mut http,
        &mut rng,
        &root,
        &install,
        &install.device_id,
        &platform_only,
    )
    .unwrap();
    assert_eq!(
        committed,
        DeviceFieldUpdate::Descriptor(Some(UserDeviceDescriptor {
            platform: UserDevicePlatform::Cli,
            os: None,
        }))
    );
    let cleared = DeviceFieldUpdate::Descriptor(None);
    let (version, _) = update(
        &mut db,
        &mut http,
        &mut rng,
        &root,
        &install,
        &install.device_id,
        &cleared,
    )
    .unwrap();
    assert_eq!(version, 5);
    let summary = listed(&mut db, &mut http, &root, &install);
    assert_eq!(summary.descriptor, None);
    assert_eq!(summary.label.as_deref(), Some("Tablet"));
}

#[test]
fn a_descriptor_update_refuses_before_committing() {
    let dir = TempTestDir::new("auth-dev-field-refuse");
    let mut db = open_chacha_db(&dir, "dev.db", 0x42);
    let mut rng = TestRng(11);
    let root = gen_root_keys(&mut rng);
    let mut http = StatefulDeviceChainHttp::new();
    let install = enroll(&mut db, &mut http, &mut rng, &root);
    let puts = http.put_count;

    let unsealable = DeviceFieldUpdate::Descriptor(Some(UserDeviceDescriptor {
        platform: UserDevicePlatform::Desktop,
        os: Some("mac\u{202e}OS".to_owned()),
    }));
    assert!(matches!(
        update(
            &mut db,
            &mut http,
            &mut rng,
            &root,
            &install,
            &install.device_id,
            &unsealable
        ),
        Err(SyncError::Protocol(_))
    ));
    let stranger = DeviceFieldUpdate::Descriptor(None);
    let err = update(
        &mut db,
        &mut http,
        &mut rng,
        &root,
        &install,
        "33333333-3333-4333-8333-333333333333",
        &stranger,
    )
    .unwrap_err();
    assert!(
        err.to_string()
            .contains("device descriptor update may target only a kept active device"),
        "{err}"
    );
    assert_eq!(http.put_count, puts);
}

#[test]
fn a_field_update_trims_as_the_sdk_does_and_refuses_what_cannot_seal() {
    let label = |text: &str| DeviceFieldUpdate::Label(Some(text.to_owned())).normalized();
    let os = |text: &str| {
        DeviceFieldUpdate::Descriptor(Some(UserDeviceDescriptor {
            platform: UserDevicePlatform::Desktop,
            os: Some(text.to_owned()),
        }))
        .normalized()
    };
    let os_of = |update: DeviceFieldUpdate| match update {
        DeviceFieldUpdate::Descriptor(Some(descriptor)) => descriptor.os,
        other => panic!("expected a descriptor, got {other:?}"),
    };

    assert_eq!(
        label("  Work Phone\n").unwrap(),
        DeviceFieldUpdate::Label(Some("Work Phone".to_owned()))
    );
    assert_eq!(label(" \t ").unwrap(), DeviceFieldUpdate::Label(None));
    assert!(label(&"x".repeat(128)).is_ok());
    assert!(matches!(
        label(&"x".repeat(129)),
        Err(SyncError::Protocol(_))
    ));

    // JavaScript's trim strips U+FEFF and keeps U+0085; so does this one.
    assert_eq!(
        os_of(os("\u{feff}iPadOS\u{3000}").unwrap()),
        Some("iPadOS".to_owned())
    );
    assert_eq!(os_of(os("\u{feff} ").unwrap()), None);
    assert!(matches!(os("\u{85}macOS"), Err(SyncError::Protocol(_))));
    assert!(matches!(os("mac\u{202e}OS"), Err(SyncError::Protocol(_))));
    assert!(matches!(os(&"x".repeat(65)), Err(SyncError::Protocol(_))));
}

/// Each limit is reached by itself: the versions, the key epochs and the devices of a
/// chain so far, whether the change opens a key epoch, and whether it adds a device.
#[test]
fn a_device_signs_up_to_each_limit_and_the_root_key_after_it() {
    let versions = limits::MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION;
    let key_epochs = limits::MAX_DEVICE_SIGNED_USER_KEY_EPOCH;
    let lifetime_devices =
        usize::try_from(limits::MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES).unwrap();
    let last_for_a_device = [
        (versions - 1, 1, 1, false, false),
        (1, key_epochs - 1, 1, true, false),
        (1, key_epochs, 1, false, false),
        (1, 1, lifetime_devices - 1, false, true),
        (1, 1, lifetime_devices, false, false),
    ];
    let first_for_the_root_key = [
        (versions, 1, 1, false, false),
        (1, key_epochs, 1, true, false),
        (1, 1, lifetime_devices, false, true),
        (1, 1, lifetime_devices + 1, false, false),
    ];
    let root = gen_root_keys(&mut TestRng(5));
    let device = |root_key| DeviceMutationActor::Device {
        device_id: "laptop",
        signing_secret_key: b"signing",
        encapsulation_secret_key: b"encapsulation",
        root_key,
    };
    let sign = |actor: DeviceMutationActor<'_>, (version, key_epoch, devices, rotates, adds)| {
        let listed = ChainDevice {
            device_id: "laptop".to_owned(),
            signing_key_fingerprint: String::new(),
            encapsulation_key_fingerprint: String::new(),
            added_at: NOW.to_owned(),
            active: true,
            signing_public_key: HeldSigningKey::Bytes(Vec::new()),
        };
        let chain = UserDeviceChain {
            user_id: USER_ID.to_owned(),
            root_signing_key_fingerprint: String::new(),
            root_recovery_key_fingerprint: String::new(),
            head_version: f64::from(version),
            head_key_epoch: f64::from(key_epoch),
            head_user_encryption_key_fingerprint: String::new(),
            head_state_hash: None,
            devices: vec![listed; devices],
            key_epoch_fingerprints: Vec::new(),
        };
        let signer = actor.state_signer(&chain, rotates, adds)?;
        Ok::<_, SyncError>(matches!(signer, DeviceStateSigner::Root { .. }))
    };
    for change in last_for_a_device {
        assert!(!sign(device(Some(&root)), change).unwrap(), "{change:?}");
        assert!(!sign(device(None), change).unwrap(), "{change:?}");
    }
    for change in first_for_the_root_key {
        assert!(sign(device(Some(&root)), change).unwrap(), "{change:?}");
        let refused = sign(device(None), change).unwrap_err().to_string();
        assert!(
            refused.contains("requires the root identity key"),
            "{refused}"
        );
        assert!(sign(DeviceMutationActor::Root(&root), change).unwrap());
    }
}

/// An install that stored the removal of its device does not wait for the list to say
/// so. Here the list still has that device as active.
#[test]
fn the_root_key_does_not_sign_past_a_removal_that_is_stored() {
    let dir = TempTestDir::new("auth-dev-stored-removal");
    let mut db = open_chacha_db(&dir, "dev.db", 0x42);
    let mut rng = TestRng(9);
    let root = gen_root_keys(&mut rng);
    let mut http = StatefulDeviceChainHttp::new();
    let install = enroll(&mut db, &mut http, &mut rng, &root);
    for (label, is_removed) in [("Phone", false), ("Laptop", true)] {
        if is_removed {
            let stored = get_user_device_enrollment(&mut db, ORIGIN, USER_ID).unwrap();
            let mut row = stored.unwrap();
            row.mark_removed(NOW);
            let _ = save_user_device_enrollment(&mut db, &row, false).unwrap();
        }
        let puts = http.put_count;
        let clock = FixedClock(1_765_000_000_000);
        let renamed = update_user_device_field(
            &mut db,
            &mut client(&mut http, &clock),
            &PureRustBulkCrypto,
            &mut rng,
            UpdateUserDeviceFieldInput {
                user_id: USER_ID,
                root_signing_public_key: &root.signing_public_key,
                root_recovery_public_key: &root.recovery_public_key,
                actor: DeviceMutationActor::Root(&root),
                target_device_id: &install.device_id,
                update: &DeviceFieldUpdate::Label(Some(label.to_owned())),
                now_iso: NOW,
            },
        );
        assert_eq!(http.put_count, puts + usize::from(!is_removed));
        if is_removed {
            let refused = renamed.unwrap_err();
            let fault = matches!(
                refused,
                SyncError::OwnDevice(OwnDeviceFault::Removed { .. })
            );
            assert!(fault, "{refused}");
        } else {
            assert_eq!(renamed.unwrap().version, 2);
        }
    }
}
