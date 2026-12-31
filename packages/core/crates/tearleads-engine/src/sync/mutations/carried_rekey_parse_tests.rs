//! Unit tests for `carried_rekey_parse` wire boundary parsers, rebasing, and
//! stale citation extraction.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use super::{
    StageStaleCitations, ancestor_projection, any_stale_manifest_head_changed,
    carried_rekey_stage_stale_error_with_citations, extract_stage_stale_citations,
    path_container_ids, place_served_descendant, rebase_container_writer_projection,
};
use crate::sync::SyncError;
use crate::sync::error::HttpStatusError;
use crate::sync::mutations::VerifiedWriterProjection;
use crate::sync::mutations::carried_rekey_stages_policy::PlannedContainerMutation;
use crate::sync::mutations::carried_rekey_stages_wire::{
    parse_carried_rekey_stage_conflict, parse_carried_rekey_stage_status,
    should_stage_policy_mutations,
};
use crate::sync::mutations::wire_types::{
    CODE_CARRIED_REKEY_STAGE_INCOMPLETE, CODE_CARRIED_REKEY_STAGE_STALE, ContainerMutationPlanHead,
    MAX_ROTATION_CONTAINER_REKEYS, MAX_STAGED_CARRIED_REKEYS,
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

fn conflict_http_err(status: u16, code: Option<&str>, body: Option<Value>) -> SyncError {
    SyncError::HttpStatus(Box::new(HttpStatusError {
        status,
        code: code.map(str::to_owned),
        message: "conflict".to_owned(),
        retry_after_ms: None,
        body,
    }))
}

#[test]
fn parse_stage_status_rejects_missing_or_oversized_fields() {
    let valid = json!({
        "stageId": "st-1",
        "expectedContainerIds": ["c-1"],
        "stagedContainerIds": [],
        "missingContainerIds": ["c-1"],
        "staleContainerIds": [],
        "expiresAt": "2026-12-31T00:00:00.000Z"
    });
    assert!(parse_carried_rekey_stage_status(&valid).is_ok());

    for missing in [
        "stageId",
        "expiresAt",
        "expectedContainerIds",
        "stagedContainerIds",
        "missingContainerIds",
        "staleContainerIds",
    ] {
        let mut bad = valid.clone();
        let _ = bad.as_object_mut().unwrap().remove(missing);
        assert!(
            matches!(
                parse_carried_rekey_stage_status(&bad),
                Err(SyncError::Protocol(_))
            ),
            "expected protocol error when omitting {missing}"
        );
    }

    let mut empty_entry = valid.clone();
    empty_entry["expectedContainerIds"] = json!(["c-1", ""]);
    assert!(matches!(
        parse_carried_rekey_stage_status(&empty_entry),
        Err(SyncError::Protocol(_))
    ));

    let mut non_array = valid.clone();
    non_array["missingContainerIds"] = json!("c-1");
    assert!(matches!(
        parse_carried_rekey_stage_status(&non_array),
        Err(SyncError::Protocol(_))
    ));

    let mut over_cap = valid;
    over_cap["expectedContainerIds"] = Value::Array(
        (0..=MAX_STAGED_CARRIED_REKEYS)
            .map(|i| Value::String(format!("c-{i}")))
            .collect(),
    );
    assert!(matches!(
        parse_carried_rekey_stage_status(&over_cap),
        Err(SyncError::ContainerCarriedRekeyLimit)
    ));
}

#[test]
fn parse_stage_conflict_rejects_empty_lists_and_ignores_unrelated_errors() {
    assert_eq!(
        parse_carried_rekey_stage_conflict(&conflict_http_err(
            404,
            Some(CODE_CARRIED_REKEY_STAGE_STALE),
            Some(json!({ "staleContainerIds": ["c-1"] })),
        ))
        .unwrap(),
        None
    );
    assert_eq!(
        parse_carried_rekey_stage_conflict(&conflict_http_err(
            409,
            Some("unrelated_conflict"),
            None,
        ))
        .unwrap(),
        None
    );
    assert!(matches!(
        parse_carried_rekey_stage_conflict(&conflict_http_err(
            409,
            Some(CODE_CARRIED_REKEY_STAGE_INCOMPLETE),
            Some(json!({ "missingContainerIds": [] })),
        )),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        parse_carried_rekey_stage_conflict(&conflict_http_err(
            409,
            Some(CODE_CARRIED_REKEY_STAGE_STALE),
            None,
        )),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn place_served_descendant_enforces_identity_org_and_strict_ancestry() {
    let root_rot = fake_projection("org-1", &["ctr-root"], &["h-root-v2"]);
    let verified_root = VerifiedWriterProjection::from_test_value(root_rot.clone());
    let child = fake_projection("org-1", &["ctr-root", "ctr-child"], &["h-root-v1", "h-ch"]);

    let rebased = place_served_descendant(
        &child,
        "ctr-child",
        "org-1",
        std::slice::from_ref(&verified_root),
    )
    .unwrap();
    assert_eq!(path_container_ids(&rebased), vec!["ctr-root", "ctr-child"]);
    assert_eq!(rebased["path"][0]["manifestHash"], "h-root-v2");
    assert_eq!(
        path_container_ids(&ancestor_projection(&rebased, 0).unwrap()),
        vec!["ctr-root"]
    );

    // Wrong containerId.
    assert!(matches!(
        place_served_descendant(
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
        place_served_descendant(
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
        place_served_descendant(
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
fn should_stage_policy_mutations_checks_empty_and_count_threshold() {
    let make_mutation = |cid: &str| PlannedContainerMutation {
        head: ContainerMutationPlanHead {
            container_id: cid.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: None,
            metadata_document_id: format!("meta-{cid}"),
            system_slot: None,
            epoch: 2,
            event_hash: "a".repeat(64),
            manifest_hash: "b".repeat(64),
            body: json!({}),
            event: json!({}),
            manifest: json!({}),
            state: json!({}),
            key_epoch: None,
            keyring: None,
            previous_keyring: None,
            wraps: Vec::new(),
            effective_access_level: "write".to_owned(),
        },
        request: json!({ "id": cid }),
    };
    let one = [make_mutation("c-0")];
    assert!(!should_stage_policy_mutations(&one, &[]));
    assert!(!should_stage_policy_mutations(
        &one,
        &[("c-0".to_owned(), json!({ "id": "c-0" }))],
    ));
    let over_count: Vec<(String, Value)> = (0..=MAX_ROTATION_CONTAINER_REKEYS)
        .map(|i| (format!("c-{i}"), json!({ "i": i })))
        .collect();
    assert!(should_stage_policy_mutations(&one, &over_count));
}
