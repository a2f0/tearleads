#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use super::auth_device_enrollment_tests::{make_session, new_install};
use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
    save_user_device_enrollment,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use super::auth_device_enrollment_tests::StatefulDeviceChainHttp;
use crate::auth::device_change::DeviceListEdit;
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, RootKeyMaterial, enroll_user_device,
    fetch_optional_verified_device_chain, self_pin_root_identity,
};
use crate::auth::device_keys::{
    AuthorDeviceStateInput, author_user_device_state, generate_user_device_keys,
};
use crate::auth::device_management::DeviceMutationActor;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TestRng, device_list_change};

#[test]
fn device_chain_read_refuses_rollback_equivocation_and_server_head_mismatch() {
    let (_dir, mut db, mut rng, clock, root) = new_install("auth-chain-guards", 71);
    let origin = "https://api.tearleads.test";
    let uid = "77777777-7777-4777-8777-777777777777";
    self_pin_root_identity(
        &mut db,
        origin,
        uid,
        &root.signing_public_key,
        &root.recovery_public_key,
        "2026-06-01T00:00:00.000Z",
    )
    .unwrap();
    let (v1_link, v2_link, v2_fork_link, v3_fork_link, v2_head_hash) =
        build_forkable_two_step_chain(&mut rng, uid, &root);

    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({
                "head": { "userId": uid, "version": 2, "stateHash": v2_head_hash },
                "links": [v1_link.clone(), v2_link.clone()],
            }),
        ),
        json_resp(200, &json!({ "head": Value::Null, "links": [] })),
        json_resp(
            200,
            &json!({ "head": Value::Null, "links": [v1_link.clone()] }),
        ),
        json_resp(
            200,
            &json!({ "head": Value::Null, "links": [v1_link.clone(), v2_fork_link, v3_fork_link] }),
        ),
        json_resp(
            200,
            &json!({
                "head": { "userId": uid, "version": 99, "stateHash": v2_head_hash },
                "links": [v1_link.clone(), v2_link.clone()],
            }),
        ),
        json_resp(
            200,
            &json!({
                "head": { "userId": uid, "version": 2, "stateHash": "ff".repeat(32) },
                "links": [v1_link, v2_link],
            }),
        ),
    ]);
    let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
    client.set_session(make_session(uid)).unwrap();
    let fetch = |db: &mut _, client: &mut SyncHttpClient<'_, ScriptedHttp, FixedClock>| {
        fetch_optional_verified_device_chain(
            db,
            client,
            uid,
            &root.signing_public_key,
            &root.recovery_public_key,
            "2026-06-01T00:00:00.000Z",
        )
    };
    assert_eq!(
        fetch(&mut db, &mut client)
            .unwrap()
            .unwrap()
            .checkpoint
            .version,
        2
    );
    // 1. Empty chain after checkpoint v2 -> RollbackDetected (0 < 2).
    assert!(matches!(
        fetch(&mut db, &mut client).unwrap_err(),
        SyncError::Repo(RepoError::RollbackDetected(rb))
            if rb.stored_version == 2 && rb.candidate_version == 0
    ));
    // 2. Shorter chain (v1 after checkpoint v2) -> RollbackDetected (1 < 2).
    assert!(matches!(
        fetch(&mut db, &mut client).unwrap_err(),
        SyncError::Repo(RepoError::RollbackDetected(rb))
            if rb.stored_version == 2 && rb.candidate_version == 1
    ));
    // 3. Longer forked chain (v1 -> v2_fork -> v3_fork after checkpoint v2) -> EquivocationDetected!
    assert!(matches!(
        fetch(&mut db, &mut client).unwrap_err(),
        SyncError::Repo(RepoError::EquivocationDetected(_))
    ));
    // 4. Server head.version and head.stateHash mismatches -> Protocol errors.
    assert!(matches!(
        fetch(&mut db, &mut client).unwrap_err(),
        SyncError::Protocol(_)
    ));
    assert!(matches!(
        fetch(&mut db, &mut client).unwrap_err(),
        SyncError::Protocol(_)
    ));
}

pub(crate) fn chain_device_for(
    bundle: &crate::auth::device_keys::AuthoredDeviceStateBundle,
    dev: &crate::auth::device_keys::GeneratedDeviceKeys,
) -> tearleads_core::keying::device::progress::ChainDevice {
    let entry = bundle
        .head_state
        .devices
        .iter()
        .find(|d| d.device_id == dev.device_id)
        .unwrap();
    tearleads_core::keying::device::progress::ChainDevice {
        device_id: dev.device_id.clone(),
        signing_key_fingerprint: entry.signing_key_fingerprint.clone(),
        encapsulation_key_fingerprint: entry.encapsulation_key_fingerprint.clone(),
        added_at: entry.added_at.clone(),
        active: true,
        signing_public_key: tearleads_core::keying::device::progress::HeldSigningKey::Bytes(
            dev.signing_public_key.clone(),
        ),
    }
}

fn build_forkable_two_step_chain(
    rng: &mut TestRng,
    uid: &str,
    root: &RootKeyMaterial,
) -> (Value, Value, Value, Value, String) {
    let secret1 = [0x44_u8; 32];
    let (dev1, dev2, dev2_fork, dev3_fork) = (
        generate_user_device_keys(rng).unwrap(),
        generate_user_device_keys(rng).unwrap(),
        generate_user_device_keys(rng).unwrap(),
        generate_user_device_keys(rng).unwrap(),
    );
    let b1 = author_user_device_state(
        &PureRustBulkCrypto,
        rng,
        &AuthorDeviceStateInput {
            add_devices: &[dev1.as_new_device(Some("Dev1"), None)],
            key_epoch_secrets: &[Zeroizing::new(secret1)],
            ..AuthorDeviceStateInput::signed_by_root(uid, root, "2026-06-01T00:00:00.000Z")
        },
    )
    .unwrap();
    let prev_chain = tearleads_core::keying::device::progress::UserDeviceChain {
        user_id: uid.to_owned(),
        root_signing_key_fingerprint: b1.head_state.root_signing_key_fingerprint.clone(),
        root_recovery_key_fingerprint: b1.head_state.root_recovery_key_fingerprint.clone(),
        head_version: 1.0,
        head_key_epoch: 1.0,
        head_user_encryption_key_fingerprint: b1.head_state.user_encryption_key_fingerprint.clone(),
        head_state_hash: Some(b1.state_hash.clone()),
        devices: vec![chain_device_for(&b1, &dev1)],
        key_epoch_fingerprints: vec![b1.head_state.user_encryption_key_fingerprint.clone()],
    };
    let mut pks = StringMap::from([(
        dev1.device_id.clone(),
        crate::auth::device_keys::DevicePublicKeys {
            signing_public_key: dev1.signing_public_key.clone(),
            encapsulation_public_key: dev1.encapsulation_public_key.clone(),
        },
    )]);
    let prev_ctx = crate::auth::device_keys::PreviousChainContext {
        chain: &prev_chain,
        head_state: &b1.head_state,
        device_public_keys: &pks,
    };
    let b2 = author_v2_link(rng, uid, root, &prev_ctx, &secret1, &dev2);
    let b2_fork = author_v2_link(rng, uid, root, &prev_ctx, &secret1, &dev2_fork);
    pks.insert(
        dev2_fork.device_id.clone(),
        crate::auth::device_keys::DevicePublicKeys {
            signing_public_key: dev2_fork.signing_public_key.clone(),
            encapsulation_public_key: dev2_fork.encapsulation_public_key.clone(),
        },
    );
    let mut fork_devices = prev_chain.devices;
    fork_devices.push(chain_device_for(&b2_fork, &dev2_fork));
    let fork_chain = tearleads_core::keying::device::progress::UserDeviceChain {
        head_version: 2.0,
        head_state_hash: Some(b2_fork.state_hash.clone()),
        devices: fork_devices,
        ..prev_chain
    };
    let fork_ctx = crate::auth::device_keys::PreviousChainContext {
        chain: &fork_chain,
        head_state: &b2_fork.head_state,
        device_public_keys: &pks,
    };
    let b3_fork = author_v2_link(rng, uid, root, &fork_ctx, &secret1, &dev3_fork);
    (
        b1.bundle_json["link"].clone(),
        b2.bundle_json["link"].clone(),
        b2_fork.bundle_json["link"].clone(),
        b3_fork.bundle_json["link"].clone(),
        b2.state_hash,
    )
}

fn author_v2_link(
    rng: &mut TestRng,
    uid: &str,
    root: &RootKeyMaterial,
    prev_ctx: &crate::auth::device_keys::PreviousChainContext<'_>,
    secret1: &[u8; 32],
    dev: &crate::auth::device_keys::GeneratedDeviceKeys,
) -> crate::auth::device_keys::AuthoredDeviceStateBundle {
    author_user_device_state(
        &PureRustBulkCrypto,
        rng,
        &AuthorDeviceStateInput {
            previous: Some(crate::auth::device_keys::PreviousChainContext {
                chain: prev_ctx.chain,
                head_state: prev_ctx.head_state,
                device_public_keys: prev_ctx.device_public_keys,
            }),
            add_devices: &[dev.as_new_device(None, None)],
            key_epoch_secrets: &[Zeroizing::new(*secret1)],
            ..AuthorDeviceStateInput::signed_by_root(uid, root, "2026-06-01T00:00:05.000Z")
        },
    )
    .unwrap()
}

struct CrashAfterPutHttp {
    inner: StatefulDeviceChainHttp,
    fail_next_put_after_commit: bool,
}

impl HttpPort for CrashAfterPutHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if self.fail_next_put_after_commit
            && request.method == HttpMethod::Put
            && request.url.ends_with("/auth/device-state")
        {
            self.fail_next_put_after_commit = false;
            // Server commits the PUT, then network drops before client gets 200!
            let _ = self.inner.send(request)?;
            return Err(PortError::Io(
                "simulated crash/drop after PUT commit".to_owned(),
            ));
        }
        self.inner.send(request)
    }
}

#[test]
fn device_enrollment_crash_recovery_from_pending_and_removed() {
    let (_dir, mut db, mut rng, clock, root) = new_install("auth-enroll-crash", 72);
    let origin = "https://api.tearleads.test";
    let uid = "88888888-8888-4888-8888-888888888888";
    let mut inner = StatefulDeviceChainHttp::new();
    let _ = inner.seed_genesis(
        uid,
        &root,
        &mut rng,
        Some("Genesis"),
        None,
        "2026-06-01T00:00:00.000Z",
    );
    let mut http = CrashAfterPutHttp {
        inner,
        fail_next_put_after_commit: true,
    };

    // 1. First attempt commits on server then crashes -> local SQLite holds `Pending` row.
    {
        let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
        client.set_session(make_session(uid)).unwrap();
        assert!(
            enroll_user_device(
                &mut db,
                &mut client,
                &PureRustBulkCrypto,
                &mut rng,
                &EnrollUserDeviceInput {
                    user_id: uid,
                    root_keys: &root,
                    label: Some("CrashMac"),
                    descriptor: None,
                    now_iso: "2026-06-01T00:00:00.000Z",
                },
            )
            .is_err()
        );
    }
    let pending_row = get_user_device_enrollment(&mut db, origin, uid)
        .unwrap()
        .unwrap();
    assert_eq!(pending_row.status, DeviceEnrollmentStatus::Pending);
    assert_eq!(http.inner.put_count, 1);

    // 2. Resuming `enroll_user_device` adopts active device from chain with ZERO extra PUTs!
    {
        let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
        client.set_session(make_session(uid)).unwrap();
        let DeviceEnrollmentOutcome::Enrolled {
            enrollment,
            chain_version,
            ..
        } = enroll_user_device(
            &mut db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &EnrollUserDeviceInput {
                user_id: uid,
                root_keys: &root,
                label: Some("CrashMac"),
                descriptor: None,
                now_iso: "2026-06-01T00:00:05.000Z",
            },
        )
        .unwrap()
        else {
            panic!("expected Enrolled");
        };
        assert_eq!(chain_version, 2);
        assert_eq!(enrollment.device_id, pending_row.device_id);
        assert_eq!(enrollment.status, DeviceEnrollmentStatus::Enrolled);
        assert_eq!(http.inner.put_count, 1);
    }

    assert_removed_pending_resume_succeeds(
        &mut db, &mut http, &clock, &mut rng, origin, uid, &root,
    );
}

fn assert_removed_pending_resume_succeeds(
    db: &mut impl tearleads_client::ports::StoragePort,
    http: &mut CrashAfterPutHttp,
    clock: &FixedClock,
    rng: &mut TestRng,
    origin: &str,
    uid: &str,
    root: &RootKeyMaterial,
) {
    let mut removed_row = get_user_device_enrollment(db, origin, uid)
        .unwrap()
        .unwrap();
    removed_row.status = DeviceEnrollmentStatus::Removed;
    let _ = save_user_device_enrollment(db, &removed_row, false).unwrap();

    let fresh_keys = generate_user_device_keys(rng).unwrap();
    let replacement_pending = UserDeviceEnrollment {
        identity_trust_domain: origin.to_owned(),
        user_id: uid.to_owned(),
        status: DeviceEnrollmentStatus::Pending,
        device_id: fresh_keys.device_id.clone(),
        signing_public_key: encode_canonical_base64(&fresh_keys.signing_public_key),
        signing_private_key: encode_canonical_base64(&fresh_keys.signing_secret_key),
        encapsulation_public_key: encode_canonical_base64(&fresh_keys.encapsulation_public_key),
        encapsulation_secret_key: encode_canonical_base64(&fresh_keys.encapsulation_secret_key),
        key_epoch_secrets: "[]".to_owned(),
        chain_version: 2,
        chain_state_hash: removed_row.chain_state_hash,
        updated_at: "2026-06-01T00:01:00.000Z".to_owned(),
    };
    let _ = save_user_device_enrollment(db, &replacement_pending, true).unwrap();

    let mut client = SyncHttpClient::new(origin, http, clock).unwrap();
    client.set_session(make_session(uid)).unwrap();
    let DeviceEnrollmentOutcome::Enrolled {
        enrollment,
        chain_version,
        ..
    } = enroll_user_device(
        db,
        &mut client,
        &PureRustBulkCrypto,
        rng,
        &EnrollUserDeviceInput {
            user_id: uid,
            root_keys: root,
            label: Some("RecoveredMac"),
            descriptor: None,
            now_iso: "2026-06-01T00:01:05.000Z",
        },
    )
    .unwrap()
    else {
        panic!("expected Enrolled");
    };
    assert_eq!(chain_version, 3);
    assert_eq!(enrollment.device_id, fresh_keys.device_id);
    assert_eq!(enrollment.status, DeviceEnrollmentStatus::Enrolled);
}

#[test]
fn device_enrollment_non_conflict_409_is_not_retried() {
    let (_dir, mut db, mut rng, clock, root) = new_install("auth-enroll-409-noretry", 73);
    let origin = "https://api.tearleads.test";
    let uid = "88888888-8888-4888-8888-888888888888";
    let mut seeded = StatefulDeviceChainHttp::new();
    let _ = seeded.seed_genesis(uid, &root, &mut rng, None, None, "2026-06-01T00:00:00.000Z");
    let mut raw_409_http = ScriptedHttp::new(vec![
        json_resp(200, &json!({ "head": seeded.head, "links": seeded.links })),
        json_resp(200, &seeded.keys_response_json()),
        json_resp(409, &json!({ "error": "unrelated conflict" })),
    ]);
    let mut client = SyncHttpClient::new(origin, &mut raw_409_http, &clock).unwrap();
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
            now_iso: "2026-06-01T00:02:00.000Z",
        },
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 409));
    assert_eq!(client.http().seen.len(), 3); // 1 GET states + 1 GET keys + 1 PUT (NO retry!)
}

/// A new device cannot come in under an id that the list has, or had before.
#[test]
fn a_new_device_cannot_take_the_id_of_another() {
    const NOW: &str = "2026-06-01T00:00:00.000Z";
    let (_dir, mut db, mut rng, clock, root) = new_install("auth-device-id-taken", 74);
    let origin = "https://api.tearleads.test";
    let uid = "99999999-9999-4999-8999-999999999999";
    let mut http = StatefulDeviceChainHttp::new();
    let input = EnrollUserDeviceInput {
        user_id: uid,
        root_keys: &root,
        label: None,
        descriptor: None,
        now_iso: NOW,
    };
    let DeviceEnrollmentOutcome::Enrolled { enrollment, .. } =
        http.seed_genesis_for_db(&mut db, origin, &mut rng, &input)
    else {
        panic!("expected Enrolled");
    };
    let mut client = SyncHttpClient::new(origin, &mut http, &clock).unwrap();
    client.set_session(make_session(uid)).unwrap();
    let change = device_list_change(uid, &root, DeviceMutationActor::Root(&root), NOW);
    let [second, mut third] = [(); 2].map(|()| generate_user_device_keys(&mut rng).unwrap());
    for edit in [
        DeviceListEdit::Add(second.as_new_device(None, None)),
        DeviceListEdit::Remove {
            device_id: &second.device_id,
            owes_org_rotation: false,
        },
    ] {
        change
            .commit(&mut db, &mut client, &PureRustBulkCrypto, &mut rng, &edit)
            .unwrap();
    }
    let sent = client.http().put_count;

    for (taken, reason) in [
        (&enrollment.device_id, "mismatched key fingerprints"),
        (&second.device_id, "already removed"),
    ] {
        third.device_id.clone_from(taken);
        let edit = DeviceListEdit::Add(third.as_new_device(None, None));
        let refused = change.commit(&mut db, &mut client, &PureRustBulkCrypto, &mut rng, &edit);
        let message = refused.err().unwrap().to_string();
        assert!(message.contains(reason), "{message}");
    }
    assert_eq!(client.http().put_count, sent);
}
