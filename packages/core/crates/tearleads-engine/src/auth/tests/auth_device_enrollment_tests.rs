#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError, RngPort,
};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_pending_personal_org_rotation, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::get_user_device_chain_checkpoint;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use zeroize::Zeroizing;

use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, RootKeyMaterial,
    USER_DEVICE_STATE_CONFLICT_CODE, enroll_user_device,
};
use crate::auth::device_keys::{UserDeviceDescriptor, UserDevicePlatform};
use crate::auth::device_management::{
    DeviceFieldUpdate, DeviceMutationActor, ListUserDevicesInput, RemoveUserDeviceInput,
    RotateUserDeviceKeyEpochInput, UpdateUserDeviceFieldInput, list_user_devices,
    remove_user_device, rotate_user_device_key_epoch, update_user_device_field,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::hex_lower;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) fn gen_root_keys<R: RngPort>(rng: &mut R) -> RootKeyMaterial {
    let (mut s_seed, mut k_seed) = ([0_u8; 32], [0_u8; 64]);
    rng.fill_bytes(&mut s_seed).unwrap();
    rng.fill_bytes(&mut k_seed).unwrap();
    let (signing_public_key, signing_secret_key) = ml_dsa87_keygen(&s_seed).unwrap();
    let (recovery_public_key, recovery_secret_key) = ml_kem1024_keygen(&k_seed).unwrap();
    RootKeyMaterial {
        signing_public_key,
        signing_secret_key: Zeroizing::new(signing_secret_key),
        recovery_public_key,
        recovery_secret_key: Zeroizing::new(recovery_secret_key),
    }
}

/// Stateful in-memory device-chain server for enrollment/management/pairing tests.
#[derive(Clone, Default)]
pub(crate) struct StatefulDeviceChainHttp {
    pub(crate) links: Vec<Value>,
    pub(crate) head: Option<Value>,
    pub(crate) key_envelopes: Value,
    pub(crate) sealed_keyring: Value,
    pub(crate) remaining_put_conflicts: usize,
    pub(crate) put_count: usize,
}

impl StatefulDeviceChainHttp {
    pub(crate) fn new() -> Self {
        Self {
            key_envelopes: Value::Array(Vec::new()),
            ..Self::default()
        }
    }
}

impl HttpPort for StatefulDeviceChainHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if request.method == HttpMethod::Get && request.url.contains("/auth/device-states/") {
            let after: u64 = request
                .url
                .split_once("afterVersion=")
                .and_then(|(_, raw)| raw.parse().ok())
                .unwrap_or(0);
            let slice: Vec<Value> = self
                .links
                .iter()
                .filter(|l| l["state"]["version"].as_u64().unwrap_or(0) > after)
                .cloned()
                .collect();
            return Ok(json_resp(
                200,
                &json!({ "head": self.head, "links": slice }),
            ));
        }
        if request.method == HttpMethod::Get && request.url.ends_with("/auth/device-state/keys") {
            return Ok(json_resp(
                200,
                &json!({
                    "head": self.head,
                    "keyEnvelopes": self.key_envelopes,
                    "sealedUserKeyring": self.sealed_keyring,
                }),
            ));
        }
        if request.method == HttpMethod::Put && request.url.ends_with("/auth/device-state") {
            self.put_count += 1;
            if self.remaining_put_conflicts > 0 {
                self.remaining_put_conflicts -= 1;
                return Ok(json_resp(
                    409,
                    &json!({
                        "code": USER_DEVICE_STATE_CONFLICT_CODE,
                        "error": "Concurrent device state conflict",
                    }),
                ));
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let link = body["link"].clone();
            let state_val = &link["state"];
            let art = crate::sync::artifact_from_json(state_val).unwrap();
            let state_hash = tearleads_core::keying::read_artifact(Some(&art), "state", |v| {
                let (st, _) =
                    tearleads_core::keying::device::state::UserDeviceState::normalize_signed(v)?;
                Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&st.hash()?))
            })
            .unwrap()
            .unwrap();
            let head = json!({
                "userId": state_val["userId"],
                "version": state_val["version"],
                "stateHash": state_hash,
            });
            self.links.push(link);
            self.head = Some(head.clone());
            self.key_envelopes = body["keyEnvelopes"].clone();
            self.sealed_keyring = body["sealedUserKeyring"].clone();
            return Ok(json_resp(200, &json!({ "head": head })));
        }
        Ok(json_resp(404, &json!({ "error": "unhandled route" })))
    }
}

fn make_session(user_id: &str) -> SessionContext {
    SessionContext {
        user_id: user_id.to_owned(),
        token: "tok-dev-test".to_owned(),
        issued_at_ms: 1_765_000_000_000,
        login_ws_ticket: None,
    }
}

struct DeviceTestCtx<'a> {
    http: &'a mut StatefulDeviceChainHttp,
    clock: &'a FixedClock,
    rng: &'a mut TestRng,
    origin: &'a str,
    user_id: &'a str,
    root: &'a RootKeyMaterial,
}

#[test]
fn enroll_rename_rotate_remove_and_409_retry_end_to_end() {
    let dir = TempTestDir::new("auth-dev-enroll");
    let mut db_a = open_chacha_db(&dir, "dev-a.db", 0x31);
    let mut db_b = open_chacha_db(&dir, "dev-b.db", 0x32);
    let mut rng = TestRng(5);
    let clock = FixedClock(1_765_000_000_000);
    let root = gen_root_keys(&mut rng);
    let mut http = StatefulDeviceChainHttp::new();
    let mut ctx = DeviceTestCtx {
        http: &mut http,
        clock: &clock,
        rng: &mut rng,
        origin: "https://api.tearleads.test",
        user_id: "11111111-1111-4111-8111-111111111111",
        root: &root,
    };

    let desc_a = UserDeviceDescriptor {
        platform: UserDevicePlatform::Desktop,
        os: Some("macOS".to_owned()),
    };
    let (dev_a_id, dev_a_sign_sk, dev_a_kem_sk) =
        enroll_genesis_device_a(&mut db_a, &mut ctx, &desc_a, "2026-06-01T00:00:00.000Z");
    ctx.http.remaining_put_conflicts = 2;
    let desc_b = UserDeviceDescriptor {
        platform: UserDevicePlatform::Ios,
        os: Some("iOS 19".to_owned()),
    };
    let second_device_id = enroll_second_device_b(&mut db_b, &mut ctx, &desc_b);
    assert_eq!(ctx.http.put_count, 3);
    assert_listed_devices_match(
        &mut db_a,
        &mut ctx,
        &dev_a_id,
        &dev_a_kem_sk,
        &desc_a,
        &second_device_id,
        &desc_b,
    );
    let actor_a = DeviceMutationActor::Device {
        device_id: &dev_a_id,
        signing_secret_key: &dev_a_sign_sk,
        encapsulation_secret_key: &dev_a_kem_sk,
        root_key: None,
    };
    exercise_rename_and_rotate(&mut db_a, &mut ctx, actor_a, &second_device_id);
    exercise_remove_and_scrub(
        &mut db_a,
        &mut db_b,
        &mut ctx,
        actor_a,
        &DeviceAView {
            device_id: &dev_a_id,
            kem_sk: &dev_a_kem_sk,
            descriptor: &desc_a,
        },
        &second_device_id,
    );
}

struct DeviceAView<'a> {
    device_id: &'a str,
    kem_sk: &'a [u8],
    descriptor: &'a UserDeviceDescriptor,
}

fn enroll_genesis_device_a(
    db_a: &mut impl tearleads_client::ports::StoragePort,
    ctx: &mut DeviceTestCtx<'_>,
    desc_a: &UserDeviceDescriptor,
    now: &str,
) -> (String, Vec<u8>, Vec<u8>) {
    let DeviceEnrollmentOutcome::Enrolled {
        enrollment,
        chain_version,
        chain_state_hash,
        key_epoch_secrets,
    } = ctx.http.seed_genesis_for_db(
        db_a,
        ctx.origin,
        ctx.rng,
        &EnrollUserDeviceInput {
            user_id: ctx.user_id,
            root_keys: ctx.root,
            label: Some("MacBook Pro"),
            descriptor: Some(desc_a),
            now_iso: now,
        },
    )
    else {
        panic!("expected Enrolled");
    };
    assert_eq!((chain_version, key_epoch_secrets.len()), (1, 1));
    assert_eq!(enrollment.status, DeviceEnrollmentStatus::Enrolled);
    let cp = get_user_device_chain_checkpoint(
        db_a,
        ctx.origin,
        ctx.user_id,
        &hex_lower(&sha256_bytes(&ctx.root.signing_public_key)),
        &hex_lower(&sha256_bytes(&ctx.root.recovery_public_key)),
    )
    .unwrap()
    .unwrap();
    assert_eq!((cp.version, cp.state_hash), (1, chain_state_hash));
    let sk =
        tearleads_core::keying::base64::decode_canonical_base64(&enrollment.signing_private_key)
            .unwrap();
    let kem = tearleads_core::keying::base64::decode_canonical_base64(
        &enrollment.encapsulation_secret_key,
    )
    .unwrap();
    (enrollment.device_id, sk, kem)
}

fn enroll_second_device_b(
    db_b: &mut impl tearleads_client::ports::StoragePort,
    ctx: &mut DeviceTestCtx<'_>,
    desc_b: &UserDeviceDescriptor,
) -> String {
    let mut client = SyncHttpClient::new(ctx.origin, ctx.http, ctx.clock).unwrap();
    client.set_session(make_session(ctx.user_id)).unwrap();
    let DeviceEnrollmentOutcome::Enrolled {
        enrollment,
        chain_version,
        ..
    } = enroll_user_device(
        db_b,
        &mut client,
        &PureRustBulkCrypto,
        ctx.rng,
        &EnrollUserDeviceInput {
            user_id: ctx.user_id,
            root_keys: ctx.root,
            label: Some("iPhone"),
            descriptor: Some(desc_b),
            now_iso: "2026-06-01T00:01:00.000Z",
        },
    )
    .unwrap()
    else {
        panic!("expected Enrolled");
    };
    assert_eq!(chain_version, 2);
    enrollment.device_id
}

fn assert_listed_devices_match(
    db_a: &mut impl tearleads_client::ports::StoragePort,
    ctx: &mut DeviceTestCtx<'_>,
    dev_a_id: &str,
    dev_a_kem_sk: &[u8],
    desc_a: &UserDeviceDescriptor,
    second_device_id: &str,
    desc_b: &UserDeviceDescriptor,
) {
    let mut client = SyncHttpClient::new(ctx.origin, ctx.http, ctx.clock).unwrap();
    client.set_session(make_session(ctx.user_id)).unwrap();
    let devices = list_user_devices(
        db_a,
        &mut client,
        &PureRustBulkCrypto,
        &ListUserDevicesInput {
            user_id: ctx.user_id,
            root_signing_public_key: &ctx.root.signing_public_key,
            root_recovery_public_key: &ctx.root.recovery_public_key,
            unwrap_secret_key: dev_a_kem_sk,
            current_device_id: Some(dev_a_id),
            now_iso: "2026-06-01T00:02:00.000Z",
        },
    )
    .unwrap();
    assert_eq!(devices.len(), 2);
    let a = devices.iter().find(|d| d.device_id == dev_a_id).unwrap();
    let b = devices
        .iter()
        .find(|d| d.device_id == second_device_id)
        .unwrap();
    assert!(a.is_current_device);
    assert_eq!(a.label.as_deref(), Some("MacBook Pro"));
    assert_eq!(a.descriptor.as_ref(), Some(desc_a));
    assert!(!b.is_current_device);
    assert_eq!(b.label.as_deref(), Some("iPhone"));
    assert_eq!(b.descriptor.as_ref(), Some(desc_b));
}

fn exercise_rename_and_rotate(
    db_a: &mut impl tearleads_client::ports::StoragePort,
    ctx: &mut DeviceTestCtx<'_>,
    actor_a: DeviceMutationActor<'_>,
    second_device_id: &str,
) {
    let crypto = PureRustBulkCrypto;
    ctx.http.remaining_put_conflicts = 1;
    let mut client = SyncHttpClient::new(ctx.origin, ctx.http, ctx.clock).unwrap();
    client.set_session(make_session(ctx.user_id)).unwrap();
    let renamed = update_user_device_field(
        db_a,
        &mut client,
        &crypto,
        ctx.rng,
        UpdateUserDeviceFieldInput {
            user_id: ctx.user_id,
            root_signing_public_key: &ctx.root.signing_public_key,
            root_recovery_public_key: &ctx.root.recovery_public_key,
            actor: actor_a,
            target_device_id: second_device_id,
            update: &DeviceFieldUpdate::Label(Some(" Work iPhone ".to_owned())),
            now_iso: "2026-06-01T00:03:00.000Z",
        },
    )
    .unwrap();
    assert_eq!(
        (renamed.version, renamed.update),
        (3, DeviceFieldUpdate::Label(Some("Work iPhone".to_owned())))
    );
    let rotated = rotate_user_device_key_epoch(
        db_a,
        &mut client,
        &crypto,
        ctx.rng,
        &RotateUserDeviceKeyEpochInput {
            user_id: ctx.user_id,
            root_signing_public_key: &ctx.root.signing_public_key,
            root_recovery_public_key: &ctx.root.recovery_public_key,
            actor: actor_a,
            now_iso: "2026-06-01T00:04:00.000Z",
        },
    )
    .unwrap();
    assert_eq!(
        (
            rotated.version,
            rotated.key_epoch,
            rotated.key_epoch_secrets.len()
        ),
        (4, 2, 2)
    );
    assert_eq!(
        get_pending_personal_org_rotation(db_a, ctx.origin, ctx.user_id).unwrap(),
        Some(2)
    );
}

fn exercise_remove_and_scrub(
    db_a: &mut impl tearleads_client::ports::StoragePort,
    db_b: &mut impl tearleads_client::ports::StoragePort,
    ctx: &mut DeviceTestCtx<'_>,
    actor_a: DeviceMutationActor<'_>,
    dev_a: &DeviceAView<'_>,
    second_device_id: &str,
) {
    let crypto = PureRustBulkCrypto;
    let mut client = SyncHttpClient::new(ctx.origin, ctx.http, ctx.clock).unwrap();
    client.set_session(make_session(ctx.user_id)).unwrap();
    let removed = remove_user_device(
        db_a,
        &mut client,
        &crypto,
        ctx.rng,
        &RemoveUserDeviceInput {
            user_id: ctx.user_id,
            root_signing_public_key: &ctx.root.signing_public_key,
            root_recovery_public_key: &ctx.root.recovery_public_key,
            actor: actor_a,
            target_device_id: second_device_id,
            now_iso: "2026-06-01T00:05:00.000Z",
        },
    )
    .unwrap();
    assert_eq!(
        (
            removed.version,
            removed.key_epoch,
            removed.removed_current_device
        ),
        (5, 3, false)
    );
    assert_eq!(
        get_pending_personal_org_rotation(db_a, ctx.origin, ctx.user_id).unwrap(),
        Some(3)
    );
    let remaining = list_user_devices(
        db_a,
        &mut client,
        &crypto,
        &ListUserDevicesInput {
            user_id: ctx.user_id,
            root_signing_public_key: &ctx.root.signing_public_key,
            root_recovery_public_key: &ctx.root.recovery_public_key,
            unwrap_secret_key: dev_a.kem_sk,
            current_device_id: Some(dev_a.device_id),
            now_iso: "2026-06-01T00:06:00.000Z",
        },
    )
    .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].label.as_deref(), Some("MacBook Pro"));
    assert_eq!(remaining[0].descriptor.as_ref(), Some(dev_a.descriptor));

    let outcome = enroll_user_device(
        db_b,
        &mut client,
        &crypto,
        ctx.rng,
        &EnrollUserDeviceInput {
            user_id: ctx.user_id,
            root_keys: ctx.root,
            label: None,
            descriptor: None,
            now_iso: "2026-06-01T00:07:00.000Z",
        },
    )
    .unwrap();
    assert!(matches!(outcome, DeviceEnrollmentOutcome::Removed { .. }));
    let row = get_user_device_enrollment(db_b, ctx.origin, ctx.user_id)
        .unwrap()
        .unwrap();
    assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(row.signing_private_key, "");
    assert_eq!(row.encapsulation_secret_key, "");
    assert_eq!(row.key_epoch_secrets, "[]");
}

#[test]
fn device_enrollment_fails_after_three_409_conflicts() {
    let dir = TempTestDir::new("auth-dev-409");
    let (mut db, mut rng, clock) = (
        open_chacha_db(&dir, "dev.db", 0x41),
        TestRng(9),
        FixedClock(1_765_000_000_000),
    );
    let root = gen_root_keys(&mut rng);
    let uid = "22222222-2222-4222-8222-222222222222";
    let mut http = StatefulDeviceChainHttp::new();
    let _ = http.seed_genesis(uid, &root, &mut rng, None, None, "2026-06-01T00:00:00.000Z");
    http.remaining_put_conflicts = 3;
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client.set_session(make_session(uid)).unwrap();
    let err = enroll_user_device(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &EnrollUserDeviceInput {
            user_id: uid,
            root_keys: &root,
            label: None,
            descriptor: None,
            now_iso: "2026-06-01T00:00:00.000Z",
        },
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 409));
    assert_eq!(http.put_count, 3);
}
