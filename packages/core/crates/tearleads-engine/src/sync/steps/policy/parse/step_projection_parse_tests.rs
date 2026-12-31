//! Unit tests for `step_projection_parse` wire boundary parsers and refusals.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;

use super::{
    ContainerPathSliceWire, attach_authorizing_container_path,
    parse_container_path_checkpoint_entries, parse_container_path_currency,
    parse_document_checkpoint_wire, parse_document_manifest_currency,
};
use crate::sync::SyncError;
use crate::sync::trust::served_organization::ServedProjectionRef;

#[test]
fn attach_authorizing_container_path_rejects_mismatched_doc_ids_and_moves_policy_evidence() {
    let container = json!({
        "path": [{
            "state": {
                "containerId": "ctr-1",
                "metadataDocumentId": "doc-meta"
            }
        }],
        "policyEvidence": { "groups": ["grp-1"] }
    });
    let container_ref = ServedProjectionRef::from_wire(&container);

    assert!(matches!(
        attach_authorizing_container_path(
            Some(json!("not-obj")),
            "ctr-1",
            "doc-meta",
            container_ref
        ),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        attach_authorizing_container_path(
            Some(json!({ "documentId": "doc-other" })),
            "ctr-1",
            "doc-meta",
            container_ref
        ),
        Err(SyncError::Crypto(ref msg)) if msg.contains("documentId disagrees")
    ));
    assert!(matches!(
        attach_authorizing_container_path(
            Some(json!({ "documentId": "doc-wrong" })),
            "ctr-1",
            "doc-wrong",
            container_ref
        ),
        Err(SyncError::Crypto(ref msg)) if msg.contains("names another metadata document")
    ));

    let attached = attach_authorizing_container_path(
        Some(json!({ "documentId": "doc-meta" })),
        "ctr-1",
        "doc-meta",
        container_ref,
    )
    .unwrap()
    .unwrap();
    assert_eq!(attached["policyEvidence"], json!({ "groups": ["grp-1"] }));
    let auth_path = &attached["authorizingContainerPaths"][0];
    assert!(auth_path.get("policyEvidence").is_none());
}

#[test]
fn checkpoint_and_currency_parsers_refuse_missing_required_state_fields() {
    let bad_path = vec![json!({
        "manifestHash": "h-1",
        "state": { "containerId": "ctr-1", "organizationId": "org-1" }
    })];
    let err =
        parse_container_path_checkpoint_entries(ContainerPathSliceWire::from_wire(&bad_path), None)
            .next()
            .unwrap()
            .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(ref msg) if msg.contains("integer epoch")));

    let missing_doc = json!({});
    assert!(matches!(
        parse_document_checkpoint_wire(ServedProjectionRef::from_wire(&missing_doc)),
        Err(SyncError::Protocol(_))
    ));

    let bad_currency = json!({
        "path": [{ "state": { "organizationId": "org-1" } }]
    });
    let err = parse_container_path_currency(ServedProjectionRef::from_wire(&bad_currency))
        .next()
        .unwrap()
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)));

    let ok_doc = json!({
        "documentManifest": {
            "manifestHash": "h-doc",
            "state": { "documentId": "doc-1", "organizationId": "org-1", "epoch": 3 }
        }
    });
    let cur = parse_document_manifest_currency(ServedProjectionRef::from_wire(&ok_doc))
        .unwrap()
        .unwrap();
    assert_eq!(cur.object_kind, "document");
    assert_eq!(cur.object_id, "doc-1");
    assert_eq!(cur.organization_id, "org-1");
    assert_eq!(cur.epoch, Some(3));
}

#[test]
fn parse_document_checkpoint_wire_collects_doc_and_linked_container_lineage() {
    let doc = json!({
        "documentManifest": {
            "manifestHash": "doc-h2",
            "state": {
                "documentId": "doc-1",
                "organizationId": "org-1",
                "epoch": 2,
                "previousManifestHash": "doc-h1"
            }
        },
        "documentManifestHistory": [{
            "manifestHash": "doc-h1",
            "state": { "documentId": "doc-1", "organizationId": "org-1", "epoch": 1 }
        }],
        "documentContainerManifestHistory": [{
            "manifestHash": "ctr-h0",
            "state": { "containerId": "ctr-open", "organizationId": "org-1", "epoch": 1 }
        }],
        "authorizingContainerPaths": [{
            "path": [{
                "manifestHash": "ctr-h1",
                "state": {
                    "containerId": "ctr-open",
                    "organizationId": "org-1",
                    "epoch": 2,
                    "previousManifestHash": "ctr-h0"
                }
            }]
        }],
        "linkedContainerPublicPaths": [{
            "path": [{
                "manifestHash": "ctr-pub-h1",
                "state": { "containerId": "ctr-pub", "organizationId": "org-1", "epoch": 1 }
            }]
        }]
    });
    let parsed = parse_document_checkpoint_wire(ServedProjectionRef::from_wire(&doc)).unwrap();
    assert_eq!(parsed.doc_entry.manifest_hash, "doc-h2");
    assert_eq!(parsed.doc_entry.object_id, "doc-1");
    assert_eq!(parsed.doc_entry.organization_id, "org-1");
    assert_eq!(parsed.doc_entry.epoch, 2);
    assert_eq!(
        parsed.doc_links.get("doc-h2"),
        Some(&(Some("doc-h1".to_owned()), 2))
    );
    assert_eq!(parsed.doc_links.get("doc-h1"), Some(&(None, 1)));
    assert_eq!(
        parsed.ctr_links.get("ctr-h1"),
        Some(&(Some("ctr-h0".to_owned()), 2))
    );
    assert_eq!(parsed.ctr_links.get("ctr-h0"), Some(&(None, 1)));
    assert_eq!(parsed.ctr_links.get("ctr-pub-h1"), Some(&(None, 1)));
    assert_eq!(parsed.linked_paths.len(), 2);
}
