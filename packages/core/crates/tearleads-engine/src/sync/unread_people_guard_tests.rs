//! Additional security-guard tests for unread-people and unread-signer planning.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::hash::sha256_bytes;

use crate::sync_container_stale_projection_helpers::folder_in;
use crate::sync_container_test_helpers::SplitMixRng;
use crate::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    pin_fixture_root_identity, sign_device_state,
};
use crate::sync_transport_tests::json_resp;

use super::super::mutations::UserEncryptionTarget;
use super::super::step_recipient_refresh_fixtures::{CLOCK, stop};
use super::super::step_recipient_refresh_identity_tests::{Here, introduce};
use super::super::step_recipient_refresh_user_tests::{answer, read_on_the_page, target_of};
use super::super::{SyncError, WriterKeyMap, hex_lower};
use super::{at_her_device, needs_keys_for, private_folder, shared};

/// Builds a valid v2 device-state link for `dana` that keeps `keyEpoch = 1` (e.g. enrolling
/// a second device) and returns `(link2_json, state_hash_v2)`.
pub(crate) fn same_epoch_v2_link(dana: &DeviceChainFixture) -> (Value, String) {
    let mut u2 = dana.link2["state"].clone();
    u2["keyEpoch"] = json!(1);
    u2["userEncryptionKeyFingerprint"] =
        dana.link1["state"]["userEncryptionKeyFingerprint"].clone();
    u2["keyEnvelopesHash"] = dana.link1["state"]["keyEnvelopesHash"].clone();
    u2["sealedUserKeyringHash"] = Value::Null;
    let _ = u2.as_object_mut().unwrap().remove("signature");
    let (s2, h2) = sign_device_state(&u2, &dana.dev_sign_priv);
    let l2 = json!({
        "state": s2,
        "addedDeviceKeys": [],
        "userEncryptionPublicKey": Value::Null,
    });
    (l2, h2)
}

/// An identity already held in the executor at the same or a higher key epoch does not match
/// a folder that names another identity's device state.
#[test]
fn an_already_held_mismatched_identity_gets_no_key() {
    let dana = build_device_chain_fixture();
    let invented = build_device_chain_fixture_of(0x50);
    for higher_epoch in [false, true] {
        let mut here = Here::new();
        pin_fixture_root_identity(&mut here.org.storage, &invented);
        let synced = read_on_the_page(&invented, higher_epoch, &mut here.org.storage);
        here.lane
            .register_synced_user_chain(&invented.root_sign_pk, &synced)
            .unwrap();
        let folder = shared(&private_folder(&here.alice), &here.alice, &target_of(&dana));
        let serve = |req: &HttpRequest| {
            let (_, after) = req.url.split_once("/auth/device-states/")?;
            let (ver, hash) = if higher_epoch {
                (2, &invented.hash2)
            } else {
                (1, &invented.hash1)
            };
            let links = if after.contains(&format!("afterVersion={ver}")) {
                vec![]
            } else if higher_epoch {
                vec![&invented.link1, &invented.link2]
            } else {
                vec![&invented.link1]
            };
            let head = json!({ "userId": invented.user_id, "version": ver, "stateHash": hash });
            Some(json_resp(200, &json!({ "head": head, "links": links })))
        };
        let refused = here.send_move(&[&folder], serve, stop);
        assert_eq!(
            refused.writes.len(),
            0,
            "{higher_epoch}: {:?}",
            refused.result
        );
        assert!(
            matches!(refused.result, Err(SyncError::Keying(_))),
            "{higher_epoch}: {:?}",
            refused.result
        );
    }
}

/// A second device enrolled at the same user key epoch advances `userDeviceStateHash`. A
/// move reads the newer state rather than regressing `referencedUserDeviceHeads` to v1.
#[test]
fn a_move_reads_a_newer_same_epoch_device_state() {
    let dana = build_device_chain_fixture();
    let (l2, h2) = same_epoch_v2_link(&dana);
    let mut here = Here::new();
    pin_fixture_root_identity(&mut here.org.storage, &dana);
    let v1 = read_on_the_page(&dana, false, &mut here.org.storage);
    here.lane
        .register_synced_user_chain(&dana.root_sign_pk, &v1)
        .unwrap();
    let tgt = UserEncryptionTarget {
        user_device_state_hash: h2.clone(),
        ..target_of(&dana)
    };
    let folder = shared(&private_folder(&here.alice), &here.alice, &tgt);

    let withheld = here.send_move(&[&folder], |r| answer(&dana, false, r), stop);
    assert_eq!(withheld.writes.len(), 0, "{:?}", withheld.result);
    assert!(matches!(withheld.result, Err(SyncError::Keying(_))));

    let serve_v2 = |req: &HttpRequest| {
        let (_, after) = req.url.split_once("/auth/device-states/")?;
        let links = if after.ends_with("afterVersion=1") {
            vec![&l2]
        } else {
            vec![&dana.link1, &l2]
        };
        let head = json!({ "userId": dana.user_id, "version": 2, "stateHash": h2 });
        Some(json_resp(200, &json!({ "head": head, "links": links })))
    };
    let honest = here.send_move(&[&folder], serve_v2, stop);
    assert_eq!(honest.writes.len(), 1, "{:?}", honest.result);
    assert!(
        honest.writes[0]
            .body
            .as_ref()
            .unwrap()
            .to_string()
            .contains(&h2)
    );
}

/// An unrelated `SyncError::Crypto` error on a descendant (such as a tampered `eventHash`)
/// is not masked as `SignersUnread` even when its history carries a stray unread signer.
#[test]
fn a_bad_signature_with_a_stray_signer_reads_nobody() {
    let dana = build_device_chain_fixture();
    let mut here = Here::new();
    let moved = private_folder(&here.alice);
    let mut broken = folder_in(&mut SplitMixRng(9), &moved, "ctr-broken", &here.alice);
    let mut stray = broken["path"].as_array().unwrap().last().unwrap().clone();
    stray["manifestHash"] = json!("e".repeat(64));
    stray["event"]["event"]["signerUserId"] = json!(dana.user_id);
    stray["event"]["event"]["signerDeviceId"] = json!("root");
    stray["event"]["event"]["signerKeyFingerprint"] =
        json!(hex_lower(&sha256_bytes(&dana.root_sign_pk)));
    let keks = broken["containerKeks"].as_array_mut().unwrap();
    keks.last_mut().unwrap()["containerManifestHistory"]
        .as_array_mut()
        .unwrap()
        .push(stray);
    broken["path"].as_array_mut().unwrap().last_mut().unwrap()["event"]["eventHash"] =
        json!("f".repeat(64));

    let refused = here.send_move(
        &[&moved, &broken],
        |r| introduce(&dana, r),
        needs_keys_for(&["ctr-broken"]),
    );
    assert_eq!((refused.writes.len(), refused.reads.len()), (1, 0));
    assert!(
        matches!(&refused.result, Err(SyncError::Crypto(msg)) if msg.contains("eventHash")),
        "{:?}",
        refused.result
    );
    here.assert_knows_nothing_of(dana.user_id, "stray");
}

/// `target_has_named_state` requires the target's own hash to be verified in the history at
/// `version >= named_version` and never treats a missing `named_epoch` as older than the target.
#[test]
fn target_has_named_state_checks_chain_version_order_and_missing_epoch() {
    use crate::sync::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain};
    use crate::sync::recipient_checkpoints::RecipientCheckpoints;
    use crate::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
    use tearleads_core::canonical::StringMap;

    let dana = build_device_chain_fixture();
    let (l2, h2) = same_epoch_v2_link(&dana);
    let mut here = Here::new();
    pin_fixture_root_identity(&mut here.org.storage, &dana);
    let body = json!({
        "head": { "userId": dana.user_id, "version": 2, "stateHash": h2 },
        "links": [dana.link1, l2],
    });
    let mut http = DynamicMockHttp::new(move |_: &HttpRequest| json_resp(200, &body));
    let synced = sync_user_device_chain(
        &mut here.org.storage,
        &mut authed_mock_client(&mut http, &CLOCK),
        SyncUserDeviceChainParams {
            user_id: dana.user_id,
            root_signing_public_key: &dana.root_sign_pk,
            root_recovery_public_key: &dana.root_rec_pk,
            starting_chain: None,
            now_iso: "2026-06-02T00:00:00.000Z",
        },
    )
    .unwrap();
    let mut histories = StringMap::new();
    let mut signers = WriterKeyMap::new();
    crate::sync::register_synced_chain_signers(
        &mut histories,
        &mut signers,
        &dana.root_sign_pk,
        &synced,
    )
    .unwrap();
    let cp = RecipientCheckpoints::none().with_user_histories(&histories);
    let v1_target = target_of(&dana);
    let v2_target = UserEncryptionTarget {
        user_device_state_hash: h2.clone(),
        ..v1_target.clone()
    };
    let unverified_target = UserEncryptionTarget {
        user_device_state_hash: "0".repeat(64),
        ..v1_target.clone()
    };

    // v2 target includes v1 ancestor (ver 2 >= ver 1) -> accepted.
    assert!(cp.target_has_named_state(
        dana.user_id,
        "alice",
        &v2_target,
        Some(1),
        Some(&dana.hash1)
    ));
    // Stale v1 target does NOT satisfy v2 named hash (ver 1 < ver 2) -> rejected.
    assert!(!cp.target_has_named_state(dana.user_id, "alice", &v1_target, Some(1), Some(&h2)));
    // Unverified target hash absent from history -> rejected.
    assert!(!cp.target_has_named_state(
        dana.user_id,
        "alice",
        &unverified_target,
        Some(1),
        Some(&dana.hash1)
    ));
    // Without histories, missing named_epoch (None) must NOT pass via None < Some(_).
    assert!(!RecipientCheckpoints::none().target_has_named_state(
        dana.user_id,
        "alice",
        &v2_target,
        None,
        Some(&dana.hash1)
    ));
}

/// More than `MAX_WRITER_PROJECTION_BATCH_ITEMS` (32) unread-signer folders are fetched in
/// chunked projection batches without exceeding the batch limit.
#[test]
fn more_than_one_projection_batch_of_unread_signers_is_chunked() {
    let dana = build_device_chain_fixture();
    let mut here = Here::new();
    let moved = private_folder(&here.alice);
    let shared_below = folder_in(&mut SplitMixRng(9), &moved, "ctr-shared", &here.alice);
    let shared_below = shared(&shared_below, &here.alice, &target_of(&dana));
    let dana_actor = at_her_device(&dana);
    let ids: Vec<String> = (0..33_u64).map(|i| format!("ctr-d-{i}")).collect();
    let children: Vec<Value> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| {
            folder_in(
                &mut SplitMixRng(100 + i as u64),
                &shared_below,
                id,
                &dana_actor,
            )
        })
        .collect();
    let mut folders: Vec<&Value> = vec![&moved, &shared_below];
    folders.extend(children.iter());
    let mut required: Vec<&str> = vec!["ctr-shared"];
    required.extend(ids.iter().map(String::as_str));

    let honest = here.send_move(
        &folders,
        |req| introduce(&dana, req),
        needs_keys_for(&required),
    );
    assert_eq!(honest.writes.len(), 3, "{:?}", honest.result);
    let carried = honest.writes[2].body.as_ref().unwrap()["containerRekeys"].as_array();
    assert_eq!(carried.unwrap().len(), 34);
}
