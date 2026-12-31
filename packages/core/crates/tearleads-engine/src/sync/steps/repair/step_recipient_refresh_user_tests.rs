//! A device that was removed from an account keeps the account's key from before.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::tests::admin_group_commit_fixtures::{Organization, SIGNED_AT};
use crate::sync::crypto::derive_user_encryption_key_pair;
use crate::sync::hex_lower;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_at, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{
    assert_refused, folder_in, opened_with,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client,
};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, pin_fixture_root_identity,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use crate::sync::mutations::{
    ContainerShareRecipient, UserEncryptionTarget, rebase_container_writer_projection,
};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    CLOCK, Folder, repair, repair_held_folder, repair_while, stop,
};
use crate::sync::steps::repair::step_recipient_refresh_tests::{
    asks_below, asks_for, needs_a_key_below, needs_a_key_for,
};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::trust::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, sync_user_device_chain,
};

/// What the server says of Dana's devices before and after one was removed.
pub(in crate::sync) fn answer(
    dana: &DeviceChainFixture,
    removed: bool,
    request: &HttpRequest,
) -> Option<HttpResponse> {
    let (_, after) = request.url.split_once("/auth/device-states/")?;
    let known = after.split_once("afterVersion=");
    let known = known.map_or(0, |(_, version)| version.parse().unwrap());
    let (version, hash, links) = if removed {
        (2, &dana.hash2, vec![&dana.link1, &dana.link2])
    } else {
        (1, &dana.hash1, vec![&dana.link1])
    };
    let links: Vec<&Value> = links.into_iter().skip(known).collect();
    let head = json!({ "userId": dana.user_id, "version": version, "stateHash": hash });
    Some(json_resp(200, &json!({ "head": head, "links": links })))
}

/// Dana's devices before or after one was removed, as the page reads them. The lane does
/// not hear of it.
pub(in crate::sync) fn read_on_the_page(
    dana: &DeviceChainFixture,
    removed: bool,
    storage: &mut NativeSqliteConnection,
) -> SyncedUserDeviceChain {
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        answer(dana, removed, request).expect("asks for the devices only")
    });
    sync_user_device_chain(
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
    .unwrap()
}

/// How many container keys in `writes` open with the key that is made from `secret`.
pub(in crate::sync) fn opened(writes: &[RecordedRequest], secret: &[u8; 32]) -> usize {
    let key = derive_user_encryption_key_pair(secret).unwrap();
    let fingerprint = hex_lower(&sha256_bytes(&key.public_key));
    opened_with(writes, &[(&key.secret_key, &fingerprint)])
}

/// Dana with the key and the devices from before she removed one.
pub(in crate::sync) fn target_of(dana: &DeviceChainFixture) -> UserEncryptionTarget {
    target_at(dana, 1, &dana.hash1, &dana.ep1_secret)
}

/// Dana with the key and the devices from after it.
pub(in crate::sync) fn newest_target_of(dana: &DeviceChainFixture) -> UserEncryptionTarget {
    target_at(dana, 2, &dana.hash2, &dana.ep2_secret)
}

fn target_at(
    dana: &DeviceChainFixture,
    user_key_epoch: u32,
    state_hash: &str,
    secret: &[u8; 32],
) -> UserEncryptionTarget {
    let public_key = derive_user_encryption_key_pair(secret).unwrap().public_key;
    UserEncryptionTarget {
        user_id: dana.user_id.to_owned(),
        user_device_state_hash: state_hash.to_owned(),
        user_key_epoch,
        key_fingerprint: hex_lower(&sha256_bytes(&public_key)),
        public_key,
    }
}

/// A folder that Alice shared with Dana before Dana removed a device.
pub(in crate::sync) fn shared_with(dana: &DeviceChainFixture, alice: &UserActor) -> Folder {
    let target = target_of(dana);
    let recipient = ContainerShareRecipient::User {
        target: &target,
        access_level: "write",
    };
    Folder::new(alice, &recipient, "ctr-dana")
}

#[test]
fn a_rekey_reads_a_user_again_whose_devices_have_changed() {
    let dana = build_device_chain_fixture();
    let mut org = Organization::new();
    let alice = org.alice.actor();
    let storage = &mut org.storage;
    let mut lane = lane_of(&alice);
    lane.register_user_target(alice.target.clone());
    pin_fixture_root_identity(storage, &dana);
    let folder = shared_with(&dana, &alice).needs_key;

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

    let after = read_on_the_page(&dana, true, storage);
    assert_eq!(after.checkpoint.state_hash, dana.hash2);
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

/// The server asks for a key of the folder below Dana's as well. Returns how many
/// reads of Dana and how many writes that took, and how many keys in the last write
/// open with her key from before and with the one from after.
fn repair_with_a_folder_below(dana_changes: bool) -> (usize, usize, usize, usize) {
    let dana = build_device_chain_fixture();
    let mut org = Organization::new();
    let alice = org.alice.actor();
    let mut lane = lane_of(&alice);
    lane.register_user_target(alice.target.clone());
    pin_fixture_root_identity(&mut org.storage, &dana);
    let folder = shared_with(&dana, &alice);
    let above = folder.needs_key;
    let below = folder_in(&mut SplitMixRng(9), &folder.current, "ctr-below", &alice);
    let below = rebase_container_writer_projection(&below, &above).unwrap();

    let changed = Cell::new(false);
    let reads = |request: &HttpRequest| {
        if asks_below(request) {
            changed.set(dana_changes);
            return Some(encode_container_query_response(&[&below]));
        }
        answer(&dana, changed.get(), request)
    };
    let storage = &mut org.storage;
    let done = repair_while(
        &mut lane,
        storage,
        &above,
        reads,
        needs_a_key_below,
        |db, _| {
            if changed.get() {
                let _ = read_on_the_page(&dana, true, db);
            }
        },
    );
    let last = std::slice::from_ref(done.writes.last().unwrap());
    let carried = &last[0].body.as_ref().unwrap()["containerRekeys"];
    assert_eq!(carried.as_array().unwrap().len(), 1, "{:?}", done.result);
    let [before, after] = [&dana.ep1_secret, &dana.ep2_secret].map(|key| opened(last, key));
    (done.reads.len(), done.writes.len(), before, after)
}

#[test]
fn a_user_is_read_again_if_their_devices_change_during_a_repair() {
    assert_eq!(repair_with_a_folder_below(false), (1, 2, 1, 0));
    assert_eq!(repair_with_a_folder_below(true), (2, 3, 0, 1));
}

/// The lane of Alice, which knows of the key that Dana has since she removed a device.
fn lane_with_the_newer_key_of(
    dana: &DeviceChainFixture,
    org: &mut Organization,
) -> (UserActor, DefaultSyncLaneExecutor) {
    let alice = org.alice.actor();
    let mut lane = lane_of(&alice);
    lane.register_user_target(alice.target.clone());
    let newest_key = derive_user_encryption_key_pair(&dana.ep2_secret).unwrap();
    lane.register_user_target(UserEncryptionTarget {
        user_device_state_hash: dana.hash2.clone(),
        user_key_epoch: 2,
        key_fingerprint: hex_lower(&sha256_bytes(&newest_key.public_key)),
        public_key: newest_key.public_key.clone(),
        ..target_of(dana)
    });
    pin_fixture_root_identity(&mut org.storage, dana);
    (alice, lane)
}

/// Another lane of Alice verifies the `changed` folder as soon as `has_changed` says so.
fn another_lane_reads(
    changed: &Value,
    has_changed: &Cell<bool>,
    alice: &UserActor,
) -> impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor) {
    |db, lane| {
        if has_changed.get() {
            let signers = lane.signer_public_keys().clone();
            let (author, none) = (&alice.author, StringMap::new());
            accept_container_projection(
                db,
                crate::sync::ServedProjectionRef::from_wire(changed),
                author,
                &signers,
                &none,
                SIGNED_AT,
            )
            .unwrap();
            lane.note_trust_commit();
        }
    }
}

/// Dana's folder needs no key, but she has a newer one. While her devices are read, another
/// lane reads that Alice has changed the folder. It gets its key all the same, in the state
/// that it has then. If her devices or the folder cannot be read, the copy is not used either.
#[test]
fn a_folder_that_changes_while_a_user_is_read_still_gets_a_key_for_them() {
    for unread in [None, Some("devices"), Some("folder")] {
        let dana = build_device_chain_fixture();
        let mut org = Organization::new();
        let (alice, mut lane) = lane_with_the_newer_key_of(&dana, &mut org);
        let folder = shared_with(&dana, &alice).current;
        let recipient = ContainerShareRecipient::User {
            target: &target_of(&dana),
            access_level: "read",
        };
        let rng = &mut SplitMixRng(12);
        let (changed, _) = share_container_to(rng, &folder, &alice, &recipient, SIGNED_AT);

        let (has_changed, folder_reads) = (Cell::new(false), Cell::new(0));
        let reads = |request: &HttpRequest| {
            let busy = || Some(json_resp(503, &json!({ "error": "busy" })));
            if let Some(devices) = answer(&dana, true, request) {
                has_changed.set(true);
                return unread.map_or(Some(devices), |_| busy());
            }
            if !request
                .url
                .ends_with("/containers/writer-projections/query")
            {
                return None;
            }
            folder_reads.set(folder_reads.get() + 1);
            if unread == Some("folder") && !has_changed.replace(true) {
                return busy();
            }
            has_changed
                .get()
                .then(|| encode_container_query_response(&[&changed]))
        };
        let another_lane = another_lane_reads(&changed, &has_changed, &alice);
        let storage = &mut org.storage;
        let done = repair_held_folder((&mut lane, storage), &folder, reads, stop, another_lane);
        let label = format!("{unread:?}: {:?}", done.result);
        // The held copy is read again first, and then the changed folder.
        assert!(folder_reads.get() >= 2, "{label}");
        if unread.is_some() {
            assert_eq!((folder_reads.get(), done.writes.len()), (2, 0), "{label}");
            assert!(done.result.is_ok(), "{label}");
            continue;
        }
        assert_eq!(done.writes.len(), 1, "{label}");
        let written = done.writes[0].body.as_ref().unwrap().to_string();
        let state_of = |folder: &Value| {
            let last = folder["path"].as_array().unwrap().last().unwrap().clone();
            last["manifestHash"].as_str().unwrap().to_owned()
        };
        assert!(written.contains(&state_of(&changed)));
        assert!(!written.contains(&state_of(&folder)));
        let [old, new] = [&dana.ep1_secret, &dana.ep2_secret].map(|key| opened(&done.writes, key));
        assert_eq!((old, new), (0, 1));
    }
}

/// Dana's folder could get a key for her newer one, for which the server wants one of the
/// folder beside as well. While her devices or that folder are read, another lane reads that
/// the folder below is shared with Erin now, who cannot be verified. That folder could not
/// follow, and nobody could write in it, so Dana's keeps its key.
#[test]
fn a_folder_below_that_changes_during_a_repair_is_looked_at_again() {
    for (changes_with, writes) in [("", 2), ("devices", 0), ("beside", 1)] {
        let dana = build_device_chain_fixture();
        let mut org = Organization::new();
        let (alice, mut lane) = lane_with_the_newer_key_of(&dana, &mut org);
        let above = shared_with(&dana, &alice).current;
        let below = folder_in(&mut SplitMixRng(9), &above, "ctr-below", &alice);
        let beside = folder_in(&mut SplitMixRng(10), &above, "ctr-beside", &alice);
        let erin = UserActor::new(&mut TestRng(61), "org-1", "erin", "dev-e");
        let rng = &mut SplitMixRng(12);
        let (changed, _) = share_container_at(rng, &below, &alice, &erin, "read", SIGNED_AT);

        let has_changed = Cell::new(false);
        let reads = |request: &HttpRequest| {
            if request
                .url
                .ends_with("/containers/writer-projections/query")
            {
                if asks_for("ctr-beside", request) {
                    has_changed.set(changes_with == "beside");
                    return Some(encode_container_query_response(&[&beside]));
                }
                let shown = if has_changed.get() { &changed } else { &below };
                let folder = if asks_below(request) { shown } else { &above };
                return Some(encode_container_query_response(&[folder]));
            }
            if request.body.is_empty() && !request.url.contains(dana.user_id) {
                return Some(json_resp(404, &json!({ "error": "unknown" })));
            }
            let devices = answer(&dana, true, request)?;
            has_changed.set(changes_with == "devices");
            Some(devices)
        };
        let another_lane = another_lane_reads(&changed, &has_changed, &alice);
        let storage = &mut org.storage;
        let answer_write = |body: &Value| needs_a_key_for("ctr-beside", body);
        let done = repair_held_folder(
            (&mut lane, storage),
            &below,
            reads,
            answer_write,
            another_lane,
        );
        let label = format!("changes with {changes_with:?}: {:?}", done.result);
        assert!(done.result.is_ok(), "{label}");
        assert_eq!(done.writes.len(), writes, "{label}");
    }
}
