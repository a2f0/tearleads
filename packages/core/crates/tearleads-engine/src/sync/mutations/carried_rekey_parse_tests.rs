//! Unit tests for `carried_rekey_parse` wire placement checks, rebasing, and
//! stale citation extraction.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use super::{
    StageStaleCitations, ancestor_projection, any_stale_manifest_head_changed,
    carried_rekey_stage_stale_error_with_citations, check_resign_round,
    check_served_descendant_placement, extract_stage_stale_citations, path_container_ids,
    rebase_container_writer_projection,
};
use crate::sync::SyncError;
use crate::sync::mutations::VerifiedWriterProjection;
use crate::sync::mutations::author::build_container_key_epoch_json;
use crate::sync::mutations::wire_types::{
    CODE_CARRIED_REKEY_STAGE_STALE, ContainerMutationPlanHead,
};

fn fake_projection(org_id: &str, ids: &[&str], hashes: &[&str]) -> Value {
    let path: Vec<Value> = ids
        .iter()
        .zip(hashes.iter())
        .map(|(cid, hash)| {
            json!({
                "manifestHash": hash,
                "state": {
                    "containerId": cid,
                    "organizationId": org_id,
                    "metadataDocumentId": format!("meta-{cid}"),
                    "containerKeyPublicKey": "pk-test",
                    "epoch": 1,
                }
            })
        })
        .collect();
    let keks: Vec<Value> = ids
        .iter()
        .map(|cid| {
            json!({
                "containerId": cid,
                "containerKeyEpoch": 1,
                "containerKeyEpochId": format!("ep-{cid}")
            })
        })
        .collect();
    json!({
        "containerId": ids.last().copied().unwrap_or(""),
        "path": path,
        "containerKeks": keks,
    })
}

#[test]
fn check_served_descendant_placement_and_place_descendant_enforce_identity_org_and_ancestry() {
    let root_rot = fake_projection("org-1", &["ctr-root"], &["h-root-v2"]);
    let verified_root = VerifiedWriterProjection::from_test_value(root_rot.clone());
    let child = fake_projection("org-1", &["ctr-root", "ctr-child"], &["h-root-v1", "h-ch"]);

    check_served_descendant_placement(
        &child,
        "ctr-child",
        "org-1",
        std::slice::from_ref(&verified_root),
    )
    .unwrap();
    let verified_child = VerifiedWriterProjection::from_test_value(child.clone());
    let rebased = verified_child
        .place_descendant("ctr-child", "org-1", std::slice::from_ref(&verified_root))
        .unwrap();
    assert_eq!(rebased.path_container_ids(), vec!["ctr-root", "ctr-child"]);
    assert_eq!(rebased.as_value()["path"][0]["manifestHash"], "h-root-v2");
    assert_eq!(
        path_container_ids(&ancestor_projection(rebased.as_value(), 0).unwrap()),
        vec!["ctr-root"]
    );

    // Wrong containerId.
    assert!(matches!(
        check_served_descendant_placement(
            &child,
            "ctr-other",
            "org-1",
            std::slice::from_ref(&verified_root),
        ),
        Err(SyncError::Protocol(ref msg)) if msg.contains("disagreed with requested ctr-other")
    ));
    // Cross-organization descendant.
    let foreign = fake_projection("org-2", &["ctr-root", "ctr-child"], &["h-root-v1", "h-ch"]);
    assert!(matches!(
        check_served_descendant_placement(
            &foreign,
            "ctr-child",
            "org-1",
            std::slice::from_ref(&verified_root),
        ),
        Err(SyncError::Protocol(ref msg)) if msg.contains("belongs to organization org-2")
    ));
    // Self or unrelated path (not strictly below rotated).
    assert!(rebase_container_writer_projection(&root_rot, &root_rot).is_none());
    let unrelated = fake_projection("org-1", &["ctr-else"], &["h-else"]);
    assert!(matches!(
        check_served_descendant_placement(
            &unrelated,
            "ctr-else",
            "org-1",
            std::slice::from_ref(&verified_root),
        ),
        Err(SyncError::Protocol(ref msg)) if msg.contains("does not sit below")
    ));
}

#[test]
fn stale_citations_and_manifest_head_change_detection() {
    let req_a = json!({
        "event": { "previousManifestHash": "hash-a1" },
        "principalPolicyRefs": [
            { "principalType": "group", "principalId": "grp-1", "version": 2 },
            { "principalType": "organization", "principalId": "org-1", "version": 1 },
            { "principalType": "group", "principalId": "grp-1", "version": 3 }
        ],
        "userRecipientKeys": [{ "userId": "u-1" }, { "userId": "" }],
        "body": { "referencedUserDeviceHeads": [{ "userId": "u-1" }, { "userId": "u-2" }] }
    });
    let citations = extract_stage_stale_citations([&req_a]);
    assert_eq!(citations.principal_heads.len(), 1);
    assert_eq!(citations.principal_heads[0]["principalId"], "grp-1");
    assert_eq!(citations.user_ids, vec!["u-1", "u-2"]);
    assert!(!citations.is_empty());

    let err =
        carried_rekey_stage_stale_error_with_citations("stale", &["ctr-a".to_owned()], &citations);
    let SyncError::HttpStatus(http) = err else {
        panic!("expected HttpStatus");
    };
    let body = http.body.unwrap();
    assert_eq!(body["staleContainerIds"], json!(["ctr-a"]));
    assert_eq!(body["userIds"], json!(["u-1", "u-2"]));
    assert_eq!(body["principalHeads"].as_array().unwrap().len(), 1);
    assert!(StageStaleCitations::default().is_empty());

    let same_proj = fake_projection("org-1", &["ctr-a"], &["hash-a1"]);
    let moved_proj = fake_projection("org-1", &["ctr-a"], &["hash-a2"]);
    let ids = ["ctr-a".to_owned()];
    assert!(!any_stale_manifest_head_changed(
        &ids,
        |cid| (cid == "ctr-a").then_some(&req_a),
        |cid| (cid == "ctr-a").then_some(&same_proj),
    ));
    assert!(any_stale_manifest_head_changed(
        &ids,
        |cid| (cid == "ctr-a").then_some(&req_a),
        |cid| (cid == "ctr-a").then_some(&moved_proj),
    ));
    assert!(any_stale_manifest_head_changed(
        &ids,
        |_| None,
        |cid| (cid == "ctr-a").then_some(&same_proj),
    ));
}

#[test]
fn verified_projection_with_share_applied_preserves_kek_epoch_and_keyring_and_rejects_bad_leaf() {
    let base = VerifiedWriterProjection::from_test_value(fake_projection(
        "org-1",
        &["ctr-root"],
        &["h-1"],
    ));
    let head = ContainerMutationPlanHead {
        container_id: "ctr-root".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: None,
        metadata_document_id: "meta-ctr-root".to_owned(),
        system_slot: None,
        epoch: 2,
        event_hash: "a".repeat(64),
        manifest_hash: "b".repeat(64),
        body: json!({}),
        event: json!({}),
        manifest: json!({ "epoch": 2 }),
        state: json!({
            "containerId": "ctr-root",
            "organizationId": "org-1",
            "metadataDocumentId": "meta-ctr-root",
            "containerKeyPublicKey": "pk-test",
            "previousManifestHash": "h-1",
            "epoch": 2,
        }),
        key_epoch: Some(build_container_key_epoch_json(
            "ctr-root",
            "ep-ctr-root",
            1,
            &"b".repeat(64),
            &"a".repeat(64),
            None,
        )),
        keyring: None,
        previous_keyring: Some(json!([{ "epoch": 1 }])),
        wraps: Vec::new(),
        effective_access_level: "write".to_owned(),
    };
    let updated = base.with_share_applied(&head).unwrap();
    let leaf_kek = updated.as_value()["containerKeks"]
        .as_array()
        .unwrap()
        .last()
        .unwrap();
    assert_eq!(leaf_kek["containerKeyEpoch"], 1);
    assert_eq!(leaf_kek["containerKeyEpochId"], "ep-ctr-root");
    assert_eq!(leaf_kek["keyring"], json!([{ "epoch": 1 }]));

    let mut overflow = fake_projection("org-1", &["ctr-root"], &["h-1"]);
    overflow["containerKeks"][0]["containerKeyEpoch"] = json!(u64::from(u32::MAX) + 1);
    assert!(matches!(
        VerifiedWriterProjection::from_test_value(overflow).with_share_applied(&head),
        Err(SyncError::Protocol(ref msg)) if msg.contains("exceeds u32")
    ));

    for bad in [
        json!({ "containerId": "ctr-root", "path": [], "containerKeks": [] }),
        json!({ "containerId": "ctr-root", "path": [], "containerKeks": [{ "containerId": "ctr-root" }] }),
        json!({
            "containerId": "ctr-root",
            "path": [],
            "containerKeks": [{ "containerId": "ctr-root", "containerKeyEpoch": 1 }]
        }),
    ] {
        let bad_proj = VerifiedWriterProjection::from_test_value(bad);
        assert!(matches!(
            bad_proj.with_share_applied(&head),
            Err(SyncError::Protocol(_))
        ));
    }
}

#[test]
fn an_outdated_stage_is_signed_again_three_times_at_most() {
    let stale = ["folder-a".to_owned()];
    for round in 0..3 {
        check_resign_round(round, &stale).unwrap();
    }
    let SyncError::HttpStatus(refusal) = check_resign_round(3, &stale).unwrap_err() else {
        panic!("expected a conflict");
    };
    assert_eq!(refusal.status, 409);
    assert_eq!(
        refusal.code.as_deref(),
        Some(CODE_CARRIED_REKEY_STAGE_STALE)
    );
    assert_eq!(refusal.body.unwrap()["staleContainerIds"], json!(stale));
}
