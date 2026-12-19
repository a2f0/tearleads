//! A device that was removed from an account keeps the account's key from before.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin_group_commit_fixtures::{Organization, SIGNED_AT};
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::hex_lower;
use crate::sync_container_stale_projection_helpers::{assert_refused, opened_with};
use crate::sync_container_test_helpers::{DynamicMockHttp, RecordedRequest, authed_mock_client};
use crate::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, pin_fixture_root_identity,
};
use crate::sync_transport_tests::json_resp;

use super::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain};
use super::mutations::{ContainerShareRecipient, UserEncryptionTarget};
use super::step_recipient_refresh_fixtures::{CLOCK, Folder, repair, stop};
use super::step_repair_stale_tests::lane_of;

/// What the server says of Dana's devices before and after one was removed.
fn answer(dana: &DeviceChainFixture, removed: bool, request: &HttpRequest) -> Option<HttpResponse> {
    let (_, after) = request.url.split_once("/auth/device-states/")?;
    let known = usize::from(after.ends_with("afterVersion=1"));
    let (version, hash, links) = if removed {
        (2, &dana.hash2, vec![&dana.link1, &dana.link2])
    } else {
        (1, &dana.hash1, vec![&dana.link1])
    };
    let links: Vec<&Value> = links.into_iter().skip(known).collect();
    let head = json!({ "userId": dana.user_id, "version": version, "stateHash": hash });
    Some(json_resp(200, &json!({ "head": head, "links": links })))
}

/// The page reads Dana's devices, which the lane does not hear of.
fn read_on_the_page(dana: &DeviceChainFixture, storage: &mut NativeSqliteConnection) {
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        answer(dana, true, request).expect("asks for the devices only")
    });
    let synced = sync_user_device_chain(
        storage,
        &mut authed_mock_client(&mut http, &CLOCK),
        SyncUserDeviceChainParams {
            user_id: dana.user_id,
            root_signing_public_key: &dana.root_sign_pk,
            root_recovery_public_key: &dana.root_rec_pk,
            starting_chain: None,
            now_iso: SIGNED_AT,
        },
    )
    .unwrap();
    assert_eq!(synced.checkpoint.state_hash, dana.hash2);
}

/// How many container keys in `writes` open with the key that is made from `secret`.
fn opened(writes: &[RecordedRequest], secret: &[u8; 32]) -> usize {
    let key = derive_user_encryption_key_pair(secret).unwrap();
    let fingerprint = hex_lower(&sha256_bytes(&key.public_key));
    opened_with(writes, &[(&key.secret_key, &fingerprint)])
}

#[test]
fn a_rekey_reads_a_user_again_whose_devices_have_changed() {
    let dana = build_device_chain_fixture();
    let first_key = derive_user_encryption_key_pair(&dana.ep1_secret)
        .unwrap()
        .public_key;
    let mut org = Organization::new();
    let alice = org.alice.actor();
    let storage = &mut org.storage;
    let mut lane = lane_of(&alice);
    lane.register_user_target(alice.target.clone());
    pin_fixture_root_identity(storage, &dana);
    let target = UserEncryptionTarget {
        user_id: dana.user_id.to_owned(),
        user_device_state_hash: dana.hash1.clone(),
        user_key_epoch: 1,
        key_fingerprint: hex_lower(&sha256_bytes(&first_key)),
        public_key: first_key,
    };
    let recipient = ContainerShareRecipient::User {
        target: &target,
        access_level: "write",
    };
    let folder = Folder::new(&alice, &recipient, "ctr-dana").needs_key;

    // The lane meets Dana for the first time.
    let before = |request: &HttpRequest| answer(&dana, false, request);
    let unaware = repair(&mut lane, storage, &folder, before, stop);
    assert_eq!(
        (unaware.reads.len(), unaware.writes.len()),
        (1, 1),
        "{:?}",
        unaware.result
    );
    assert_eq!(opened(&unaware.writes, &dana.ep1_secret), 1);

    read_on_the_page(&dana, storage);
    let withheld = repair(&mut lane, storage, &folder, before, stop);
    assert_eq!((withheld.reads.len(), withheld.writes.len()), (1, 0));
    assert_refused("devices", withheld.result, KeyingVerificationCode::Rollback);

    // The server never drops a user's devices, whether the lane holds them or,
    // after a restart, has them only as a checkpoint.
    let empty = json!({ "head": null, "links": [] });
    for (status, body) in [(404, json!({ "error": "User not found" })), (200, empty)] {
        for restarted in [false, true] {
            let mut lane = if restarted {
                lane_of(&alice)
            } else {
                lane.clone()
            };
            lane.register_user_target(alice.target.clone());
            let gone = |request: &HttpRequest| {
                let asked = request.url.contains("/auth/device-states/");
                asked.then(|| json_resp(status, &body))
            };
            let gone = repair(&mut lane, storage, &folder, gone, stop);
            let case = format!("{status}, restarted: {restarted}");
            assert_eq!((gone.reads.len(), gone.writes.len()), (1, 0), "{case}");
            assert_refused(&case, gone.result, KeyingVerificationCode::Rollback);
        }
    }

    let after = |request: &HttpRequest| answer(&dana, true, request);
    let aware = repair(&mut lane, storage, &folder, after, stop);
    assert_eq!(
        (aware.reads.len(), aware.writes.len()),
        (1, 1),
        "{:?}",
        aware.result
    );
    assert_eq!(opened(&aware.writes, &dana.ep1_secret), 0);
    assert_eq!(opened(&aware.writes, &dana.ep2_secret), 1);

    let again = repair(&mut lane, storage, &folder, after, stop);
    assert_eq!((again.reads.len(), again.writes.len()), (0, 1));
}
