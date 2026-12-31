//! Unit tests for `carried_rekey_stages_wire` stage status/conflict parsing
//! and policy mutation staging thresholds.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use super::{
    parse_carried_rekey_stage_conflict, parse_carried_rekey_stage_status,
    should_stage_policy_mutations,
};
use crate::sync::SyncError;
use crate::sync::error::HttpStatusError;
use crate::sync::mutations::carried_rekey_stages_policy::PlannedContainerMutation;
use crate::sync::mutations::wire_types::{
    CODE_CARRIED_REKEY_STAGE_INCOMPLETE, CODE_CARRIED_REKEY_STAGE_STALE, ContainerMutationPlanHead,
    MAX_ROTATION_CONTAINER_REKEYS, MAX_STAGED_CARRIED_REKEYS,
};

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
fn should_stage_policy_mutations_checks_empty_and_count_threshold() {
    let make_mutation = |cid: &str| {
        PlannedContainerMutation::new(
            ContainerMutationPlanHead {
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
            json!({ "id": cid }),
        )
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
