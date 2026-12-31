//! Unit tests for projection wire JSON parsers (`projections_logs_parse` and
//! `projections_bundle_parse`).

use serde_json::json;

use crate::sync::keys::crypto_dek::MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH;
use crate::sync::proj::projections_bundle_parse::{
    parse_access_manifest_bundle_parts, parse_document_content_key_bundle_wire,
};
use crate::sync::proj::projections_logs_parse::{
    parse_container_kek_log_epochs, parse_document_dek_log_epochs, parse_document_dek_targets,
    parse_optional_container_kek_keyring, parse_optional_document_dek_keyring,
};

#[test]
fn parse_document_dek_targets_enforces_limit_and_skips_incomplete_entries() {
    let overflow: Vec<_> = (0..=MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH)
        .map(|_| json!({}))
        .collect();
    assert!(parse_document_dek_targets(&overflow).is_err());
    assert!(
        parse_document_dek_log_epochs(&[json!({
            "contentKeyEpoch": 1,
            "contentKeyCommitment": "c1",
            "targets": overflow
        })])
        .is_err()
    );

    let targets = vec![
        json!({ "containerId": "ctr-incomplete" }),
        json!({
            "containerId": "ctr-1",
            "containerKeyEpochId": "ep-1",
            "wrappedKey": "wk",
            "wrappingMetadata": { "kemCipherText": "ct" }
        }),
    ];
    let parsed = parse_document_dek_targets(&targets).ok();
    assert_eq!(parsed.as_ref().map(Vec::len), Some(1));
    assert_eq!(
        parsed
            .as_ref()
            .and_then(|v| v.first())
            .map(|t| t.container_id.as_str()),
        Some("ctr-1")
    );
}

#[test]
fn parse_kek_and_dek_log_epochs_reject_missing_or_overflowing_epoch() {
    assert!(parse_container_kek_log_epochs(&[json!({})]).is_err());
    assert!(
        parse_container_kek_log_epochs(&[json!({ "containerKeyEpoch": u64::from(u32::MAX) + 1 })])
            .is_err()
    );
    assert!(parse_document_dek_log_epochs(&[json!({})]).is_err());
    assert!(
        parse_document_dek_log_epochs(&[json!({ "contentKeyEpoch": u64::from(u32::MAX) + 1 })])
            .is_err()
    );

    let kek_ok = parse_container_kek_log_epochs(&[json!({
        "containerKeyEpoch": 2,
        "containerKeyEpochId": "eid-2",
        "parentContainerKeyEpochId": "peid-1",
        "wraps": [
            { "recipientType": "user", "kemCipherText": "skip", "wrappedKey": "skip" },
            { "recipientType": "parent_container", "kemCipherText": "ct", "wrappedKey": "wk" }
        ],
        "bridge": {
            "predecessorContainerKeyEpochId": "eid-1",
            "iv": "iv-b64",
            "wrappedKey": "bwk"
        }
    })])
    .ok();
    assert_eq!(
        kek_ok
            .as_ref()
            .and_then(|v| v.first())
            .map(|e| e.parent_wraps.len()),
        Some(1)
    );
    assert!(
        kek_ok
            .as_ref()
            .and_then(|v| v.first())
            .and_then(|e| e.bridge.as_ref())
            .is_some()
    );

    let dek_ok = parse_document_dek_log_epochs(&[
        json!({ "contentKeyEpoch": 1, "contentKeyCommitment": "c1" }),
        json!({
            "contentKeyEpoch": 2,
            "contentKeyCommitment": "c2",
            "targets": [],
            "predecessorBridge": { "predecessorCommitment": "c1", "iv": "only-iv" }
        }),
    ])
    .ok();
    assert_eq!(
        dek_ok.as_deref().map(|items| (
            items.first().and_then(|e| e.targets.as_ref()).is_none(),
            items.get(1).and_then(|e| e.targets.as_deref()),
            items
                .get(1)
                .and_then(|e| e.predecessor_bridge.as_ref())
                .is_none(),
        )),
        Some((true, Some(&[][..]), true))
    );
}

#[test]
fn parse_optional_keyrings_ignore_null_and_incomplete_objects() {
    assert!(parse_optional_container_kek_keyring(None).is_none());
    assert!(parse_optional_container_kek_keyring(Some(&json!(null))).is_none());
    assert!(parse_optional_container_kek_keyring(Some(&json!({ "version": 1 }))).is_none());
    assert!(parse_optional_document_dek_keyring(None).is_none());
    assert!(parse_optional_document_dek_keyring(Some(&json!(null))).is_none());
    assert!(parse_optional_document_dek_keyring(Some(&json!({ "iv": "only-iv" }))).is_none());
}

#[test]
fn parse_bundle_parts_and_ckb_wire_reject_missing_fields() {
    assert!(parse_access_manifest_bundle_parts(&json!({}), "container").is_err());
    assert!(parse_document_content_key_bundle_wire(&json!("not-object")).is_err());
    assert!(
        parse_document_content_key_bundle_wire(&json!({
            "documentId": "",
            "contentKeyEpoch": 1,
            "contentKeyCommitment": "c",
            "linkSetManifestHash": "h",
            "signedBundle": {}
        }))
        .is_err()
    );
    assert!(
        parse_document_content_key_bundle_wire(&json!({
            "documentId": "doc-1",
            "contentKeyEpoch": 0,
            "contentKeyCommitment": "c",
            "linkSetManifestHash": "h",
            "signedBundle": {}
        }))
        .is_err()
    );
    let ok_json = json!({
        "documentId": "doc-1",
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "comm",
        "linkSetManifestHash": "hash",
        "signedBundle": { "signature": "sig" }
    });
    let ok = parse_document_content_key_bundle_wire(&ok_json).ok();
    assert_eq!(ok.map(|w| w.document_id.as_str()), Some("doc-1"));
    assert_eq!(ok.map(|w| w.content_key_epoch), Some(2));
}
