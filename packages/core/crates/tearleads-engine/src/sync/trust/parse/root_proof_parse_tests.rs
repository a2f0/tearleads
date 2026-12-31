//! Unit tests for `root_proof_parse` wire boundary extractors.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;

use super::{CreateEventAndBodyWire, extract_root_birth_from_projection};
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;

#[test]
fn create_event_and_body_wire_requires_event_and_body_and_extracts_signer() {
    let missing_body = json!({ "event": { "signerUserId": "u-1" } });
    assert!(CreateEventAndBodyWire::from_request_json(&missing_body).is_none());

    let missing_event = json!({ "body": { "eventType": "container.create" } });
    assert!(CreateEventAndBodyWire::from_request_json(&missing_event).is_none());

    let empty_signer = json!({
        "event": { "signerUserId": "" },
        "body": { "eventType": "container.create" }
    });
    let empty_wire = CreateEventAndBodyWire::from_request_json(&empty_signer).unwrap();
    assert_eq!(empty_wire.signer_user_id(), None);

    let ok = json!({
        "event": { "signerUserId": "u-owner" },
        "body": { "eventType": "container.create" }
    });
    let wire = CreateEventAndBodyWire::from_request_json(&ok).unwrap();
    assert_eq!(wire.signer_user_id(), Some("u-owner"));
    let (ev_json, body_json) = wire.serialize_pair().unwrap();
    assert!(ev_json.contains("u-owner"));
    assert!(body_json.contains("container.create"));
}

#[test]
fn extract_root_birth_from_projection_rejects_multi_level_untraceable_and_missing_fields() {
    let valid_birth_bundle = json!({
        "manifestHash": "h-1",
        "state": { "containerId": "ctr-root", "epoch": 1 },
        "event": {
            "event": { "eventType": "container.create", "signerUserId": "u-owner" },
            "body": { "eventType": "container.create" }
        }
    });

    let multi_level = json!({
        "path": [
            valid_birth_bundle,
            { "manifestHash": "h-child", "state": { "containerId": "ctr-child", "epoch": 1 } }
        ]
    });
    assert!(
        extract_root_birth_from_projection(
            VerifiedContainerProjectionRef::from_verified(&multi_level),
            "ctr-root",
        )
        .is_none()
    );

    let untraceable = json!({
        "path": [{
            "manifestHash": "h-2",
            "state": {
                "containerId": "ctr-root",
                "epoch": 2,
                "previousManifestHash": "h-missing"
            }
        }]
    });
    assert!(
        extract_root_birth_from_projection(
            VerifiedContainerProjectionRef::from_verified(&untraceable),
            "ctr-root",
        )
        .is_none()
    );

    for incomplete_event in [
        json!({ "body": { "eventType": "container.create" } }),
        json!({ "event": { "eventType": "container.create", "signerUserId": "u-1" } }),
    ] {
        let proj = json!({
            "path": [{
                "manifestHash": "h-1",
                "state": { "containerId": "ctr-root", "epoch": 1 },
                "event": incomplete_event
            }]
        });
        assert!(
            extract_root_birth_from_projection(
                VerifiedContainerProjectionRef::from_verified(&proj),
                "ctr-root",
            )
            .is_none()
        );
    }

    let valid = json!({ "path": [valid_birth_bundle] });
    let extracted = extract_root_birth_from_projection(
        VerifiedContainerProjectionRef::from_verified(&valid),
        "ctr-root",
    )
    .unwrap();
    assert_eq!(extracted.signer_user_id(), Some("u-owner"));
}
