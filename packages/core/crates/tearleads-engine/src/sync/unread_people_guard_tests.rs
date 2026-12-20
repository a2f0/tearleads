//! Additional security-guard tests for unread-people and unread-signer planning.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::hash::sha256_bytes;

use crate::sync_container_stale_projection_helpers::folder_in;
use crate::sync_container_test_helpers::SplitMixRng;
use crate::sync_device_chain_tests::{
    build_device_chain_fixture, build_device_chain_fixture_of, pin_fixture_root_identity,
    sign_device_state,
};
use crate::sync_transport_tests::json_resp;

use super::super::mutations::UserEncryptionTarget;
use super::super::step_recipient_refresh_fixtures::stop;
use super::super::step_recipient_refresh_identity_tests::{Here, introduce};
use super::super::step_recipient_refresh_user_tests::{answer, read_on_the_page, target_of};
use super::super::{SyncError, hex_lower};
use super::{needs_keys_for, private_folder, shared};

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
