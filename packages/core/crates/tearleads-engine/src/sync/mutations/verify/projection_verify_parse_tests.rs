use serde_json::json;

use super::doc_parse::{
    ContentKeyTargetsWire, DocumentLinkStepWire, PublicPathEntryWire, PurgeHistoryWire,
    parse_document_link_step,
};
use super::{
    BundleMapWire, ContainerProjectionWire, DeletionProjectionWire, DocumentProjectionWire,
    KekLevelWire, ManifestBundleSliceWire, ManifestBundleWire, SignedArtifactWire,
};
use crate::sync::SyncError;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;

#[test]
fn container_projection_wire_validates_path_and_indexes_keks() {
    let empty_proj = json!({ "path": [] });
    assert!(
        ContainerProjectionWire::from_wire(&empty_proj)
            .require_valid_path()
            .is_err()
    );

    let proj = json!({
        "containerId": "ctr-1",
        "organizationId": "org-1",
        "path": [{ "manifestHash": "mh-leaf" }],
        "containerKeks": [{
            "containerManifestHistory": [{ "manifestHash": "mh-prev" }]
        }]
    });
    let wire = ContainerProjectionWire::from_wire(&proj);
    assert!(wire.keks_match_path_len());
    assert_eq!(wire.container_id(), Some("ctr-1"));
    assert_eq!(wire.organization_id(), Some("org-1"));
    assert_eq!(wire.require_valid_path().unwrap().len(), 1);
    let mut map = BundleMapWire::new();
    wire.index_bundles_into(&mut map);
    assert!(map.contains_key("mh-leaf"));
    assert!(map.contains_key("mh-prev"));
}

#[test]
fn manifest_bundle_wire_extracts_dependencies_and_signed_parts() {
    let bundle = json!({
        "manifestHash": "mh-2",
        "manifest": { "version": 1 },
        "state": { "organizationId": "org-1", "previousManifestHash": "mh-1" },
        "event": {
            "eventHash": "ev-hash",
            "event": {
                "organizationId": "org-1",
                "previousManifestHash": "mh-1",
                "dependencyManifestHashes": ["mh-dep", "mh-1", ""]
            },
            "body": { "parentManifestHash": "mh-parent" }
        }
    });
    let wire = ManifestBundleWire::from_wire(&bundle);
    assert_eq!(
        wire.immediate_dependency_hashes(),
        vec!["mh-1", "mh-parent", "mh-dep"]
    );
    let parts = wire.parse_signed_access_parts("container").unwrap();
    assert_eq!(parts.claimed_hash, "mh-2");
    assert_eq!(parts.claimed_event_hash, "ev-hash");
    assert!(parts.org_and_prev_match_event);
}

#[test]
fn signed_artifact_wire_parses_strict_and_lossy_dependencies() {
    let bad = json!({ "dependencyManifestHashes": ["ok", ""] });
    assert_eq!(
        SignedArtifactWire::from_wire(&bad).dependency_manifest_hashes_lossy(),
        vec!["ok"]
    );
    let err = SignedArtifactWire::from_wire(&bad)
        .require_dependency_manifest_hashes()
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)));

    let missing_parts = json!({ "containerId": "ctr-1" });
    assert!(
        DeletionProjectionWire::from_wire(&missing_parts)
            .parse_deletion_parts()
            .is_err()
    );
}

#[test]
fn document_and_public_path_wire_parsers_reject_missing_fields() {
    let doc_wire = json!({
        "documentId": "doc-1",
        "documentManifest": {
            "manifestHash": "dm-1",
            "state": { "organizationId": "org-1", "linkedContainerIds": ["ctr-1"] },
            "event": {
                "event": { "previousManifestHash": "dm-0" },
                "body": {
                    "eventType": "document.link",
                    "containerId": "ctr-1",
                    "containerManifestHash": "cm-1"
                }
            }
        },
        "documentKekTargets": { "linkSetManifestHash": "dm-1" },
        "contentKeyBundle": {
            "targets": [{
                "containerId": "ctr-1",
                "containerKeyEpochId": "ke-1",
                "containerManifestHash": "cm-1"
            }]
        }
    });
    let doc = DocumentProjectionWire::from_wire(&doc_wire);
    let header = doc.parse_header().unwrap();
    assert_eq!(header.document_id, "doc-1");
    assert_eq!(header.doc_org_id, "org-1");
    assert_eq!(doc.kek_targets_link_set_hash().unwrap(), Some("dm-1"));

    let step = parse_document_link_step(header.doc_manifest).unwrap();
    assert!(matches!(
        step,
        DocumentLinkStepWire::Link {
            container_id: "ctr-1",
            container_manifest_hash: "cm-1",
            previous_manifest_hash: Some("dm-0"),
        }
    ));
    let unlink_manifest = json!({ "event": { "body": { "eventType": "document.unlink" } } });
    assert!(matches!(
        parse_document_link_step(ManifestBundleWire::from_wire(&unlink_manifest)).unwrap(),
        DocumentLinkStepWire::Other
    ));

    let targets = ContentKeyTargetsWire::from_bundle(ContentKeyBundleWire::from_wire(
        &doc_wire["contentKeyBundle"],
    ))
    .unwrap();
    assert_eq!(targets.manifest_hashes().unwrap(), vec!["cm-1"]);
    let lazy_targets = targets.targets();
    assert_eq!(lazy_targets.len(), 1);
    assert_eq!(lazy_targets[0].container_id().unwrap(), "ctr-1");
    assert_eq!(lazy_targets[0].key_epoch_id().unwrap(), "ke-1");

    // Lazy target handles allow callers to read `containerId` without failing eagerly on missing fields.
    let partial_bundle =
        json!({ "targets": [{ "containerId": "ctr-dup" }, { "containerId": "ctr-dup" }] });
    let partial =
        ContentKeyTargetsWire::from_bundle(ContentKeyBundleWire::from_wire(&partial_bundle))
            .unwrap();
    let handles = partial.targets();
    assert_eq!(handles[0].container_id().unwrap(), "ctr-dup");
    assert_eq!(handles[1].container_id().unwrap(), "ctr-dup");
    assert!(handles[0].key_epoch_id().is_err());

    let zero_epoch = json!({
        "containerId": "ctr-1",
        "containerKeyEpoch": 0,
        "path": [{ "manifestHash": "mh-1" }]
    });
    assert!(PublicPathEntryWire::from_wire(&zero_epoch).parse().is_err());

    let bad_kek = json!({ "containerId": "ctr-1" });
    assert!(KekLevelWire::from_wire(&bad_kek).parse_identity().is_err());
    assert!(
        KekLevelWire::from_wire(&bad_kek)
            .parse_wraps("ctr-1")
            .is_err()
    );
}

#[test]
fn purge_history_wire_and_slice_index_helpers() {
    let purge = json!({
        "path": [{ "manifestHash": "mh-1" }],
        "documentManifest": {
            "manifestHash": "dm-1",
            "state": { "documentId": "doc-1", "organizationId": "org-1" }
        }
    });
    let wire = PurgeHistoryWire::from_wire(&purge);
    assert_eq!(wire.path_bundles().len(), 1);
    let head = wire.parse_document_head().unwrap().unwrap();
    assert_eq!(head.document_id, "doc-1");
    assert_eq!(head.organization_id, "org-1");

    let empty = ManifestBundleSliceWire::empty();
    assert!(empty.is_empty());
    assert!(empty.last().is_none());
}
