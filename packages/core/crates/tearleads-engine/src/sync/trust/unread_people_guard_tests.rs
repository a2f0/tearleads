//! Additional security-guard tests for unread-people and unread-signer planning.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::hash::sha256_bytes;

use crate::sync::tests::fixtures::served_folder::leaf_bundle;
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    pin_fixture_root_identity, sign_device_state,
};
use crate::sync::tests::sync_transport_tests::json_resp;

use super::{at_her_device, needs_keys_for, private_folder, shared};
use crate::sync::mutations::UserEncryptionTarget;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{CLOCK, stop};
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::{Here, introduce};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{
    answer, read_on_the_page, target_of,
};
use crate::sync::{SyncError, WriterKeyMap, hex_lower};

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
    let mut stray = leaf_bundle(&broken).clone();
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
    use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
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

/// An extra dropped from `container_batch` falls back to a single fetch even when a stale
/// cached projection still matches the local checkpoint.
#[test]
fn batch_fetch_falls_back_when_stale_cached_extra_is_omitted() {
    use crate::admin::tests::admin_group_commit_fixtures::SIGNED_AT;
    use crate::sync::executor_trust::{
        fetch_and_verify_container_projection, fetch_and_verify_container_projections_batch,
    };
    use crate::sync::mutations::ContainerShareRecipient;
    use crate::sync::projections_wire::HeldProjectionCitations;
    use crate::sync::tests::sync_container_query_helpers::{
        encode_container_query_response, share_container_to,
    };
    use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};

    let dana = build_device_chain_fixture();
    let mut here = Here::new();
    let moved = private_folder(&here.alice);
    let child_a = folder_in(&mut SplitMixRng(9), &moved, "ctr-a", &here.alice);
    let child_b_old = folder_in(&mut SplitMixRng(10), &moved, "ctr-b", &here.alice);
    let dana_target = target_of(&dana);
    let dana_admin = ContainerShareRecipient::User {
        target: &dana_target,
        access_level: "admin",
    };
    let child_b_shared = share_container_to(
        &mut SplitMixRng(11),
        &child_b_old,
        &here.alice,
        &dana_admin,
        SIGNED_AT,
    )
    .0;
    let eve = build_device_chain_fixture_of(0x70);
    let child_b_by_dana = shared(&child_b_shared, &at_her_device(&dana), &target_of(&eve));

    let mut held = HeldProjectionCitations::default();
    let old_b = child_b_old.clone();
    let mut prime_http =
        DynamicMockHttp::new(move |_: &HttpRequest| encode_container_query_response(&[&old_b]));
    let _ = fetch_and_verify_container_projection(
        &mut here.lane,
        &mut here.org.storage,
        &mut authed_mock_client(&mut prime_http, &CLOCK),
        &mut held,
        "ctr-b",
        "2026-06-02T00:00:00.000Z",
    )
    .unwrap();
    here.lane
        .prime_verified_container_projection("ctr-b".to_owned(), child_b_old);

    let single_b_queries = std::cell::Cell::new(0_usize);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if let Some(resp) = introduce(&dana, req) {
            return resp;
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let ids: Vec<&str> = body["containerIds"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        if ids.len() > 1 {
            let resp = encode_container_query_response(&[&child_a]);
            let mut val: Value = serde_json::from_slice(&resp.body).unwrap();
            val["results"].as_array_mut().unwrap().push(json!({
                "containerId": "ctr-b",
                "failure": { "status": 409, "error": "stale" },
            }));
            json_resp(200, &val)
        } else {
            assert_eq!(ids, vec!["ctr-b"]);
            single_b_queries.set(single_b_queries.get() + 1);
            encode_container_query_response(&[&child_b_by_dana])
        }
    });
    fetch_and_verify_container_projections_batch(
        &mut here.lane,
        &mut here.org.storage,
        &mut authed_mock_client(&mut http, &CLOCK),
        &mut held,
        &["ctr-a".to_owned(), "ctr-b".to_owned()],
        "2026-06-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(single_b_queries.get(), 1);
    assert!(
        here.lane
            .signers_for_org(Some(&here.alice.author.organization_id))
            .iter()
            .any(|(k, _)| k.writer_user_id == dana.user_id),
    );
    assert!(
        !here
            .lane
            .signer_public_keys()
            .iter()
            .any(|(k, _)| k.writer_user_id == dana.user_id),
        "org-observed signer must stay out of global signer_public_keys"
    );
}

/// Mid-chunk 64-entry cache eviction does not trigger redundant 1-by-1 refetches.
#[test]
fn batch_fetch_skips_refetch_after_mid_chunk_cache_eviction() {
    use crate::sync::executor_trust::fetch_and_verify_container_projections_batch;
    use crate::sync::projections_wire::HeldProjectionCitations;
    use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
    use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};

    let mut here = Here::new();
    let moved = private_folder(&here.alice);
    for i in 0..62_usize {
        here.lane
            .prime_verified_container_projection(format!("ctr-pad-{i}"), moved.clone());
    }
    let cap_folders: Vec<Value> = (0..4_u64)
        .map(|i| {
            folder_in(
                &mut SplitMixRng(200 + i),
                &moved,
                &format!("ctr-cap-{i}"),
                &here.alice,
            )
        })
        .collect();
    let cap_ids: Vec<String> = (0..4).map(|i| format!("ctr-cap-{i}")).collect();
    let cap_queries = std::cell::Cell::new(0_usize);
    let mut cap_http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.url.ends_with("/query") {
            cap_queries.set(cap_queries.get() + 1);
        }
        let refs: Vec<&Value> = cap_folders.iter().collect();
        encode_container_query_response(&refs)
    });
    let mut held = HeldProjectionCitations::default();
    fetch_and_verify_container_projections_batch(
        &mut here.lane,
        &mut here.org.storage,
        &mut authed_mock_client(&mut cap_http, &CLOCK),
        &mut held,
        &cap_ids,
        "2026-06-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(cap_queries.get(), 1);
}
