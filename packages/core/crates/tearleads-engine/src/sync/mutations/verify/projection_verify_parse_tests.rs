use serde_json::json;

use super::doc_parse::{
    ContentKeyTargetsWire, DocumentLinkStepWire, PublicPathEntryWire, PurgeHistoryWire,
    parse_document_link_step,
};
use super::{
    BundleMapWire, ContainerProjectionWire, DeletionProjectionWire, DocumentProjectionWire,
    KekLevelWire, ManifestBundleSliceWire, ManifestBundleWire, ProjectionVerifyTrust,
    SignedArtifactWire,
};
use crate::sync::crypto_kek_wrap::compute_container_key_epoch_hash;
use crate::sync::mutations::projection_replay::{VerificationMemo, VerifiedContainerNode};
use crate::sync::mutations::projection_verify::{
    is_missing_projection_signer, verify_kek_level_against_bundle,
    verify_signed_access_bundle_event,
};
use crate::sync::mutations::projection_verify_doc::verify_linked_container_public_path;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::{SyncError, WriterKeyMap};
use tearleads_core::canonical::{StringMap, StringSet};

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
    assert_eq!(parts.claimed_event_hash, Some("ev-hash"));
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
    assert!(
        PublicPathEntryWire::from_wire(&zero_epoch)
            .parse_path_and_epoch()
            .is_err()
    );

    let bad_kek = json!({ "containerId": "ctr-1" });
    assert!(KekLevelWire::from_wire(&bad_kek).parse_identity().is_err());
    assert!(KekLevelWire::from_wire(&bad_kek).wraps("ctr-1").is_err());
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

#[test]
fn missing_signer_precedes_missing_event_hash() {
    let bundle = json!({
        "manifestHash": "mh-1",
        "manifest": { "version": 1 },
        "state": { "organizationId": "org-1", "previousManifestHash": null },
        "event": {
            "event": {
                "signerUserId": "user-missing",
                "signerDeviceId": "dev-1",
                "signerKeyFingerprint": "aa",
                "organizationId": "org-1",
                "previousManifestHash": null
            },
            "body": {}
        }
    });
    let err = verify_signed_access_bundle_event(
        ManifestBundleWire::from_wire(&bundle),
        "container",
        &WriterKeyMap::new(),
    )
    .err()
    .expect("must refuse bundle");
    assert!(
        is_missing_projection_signer(&err),
        "expected missing signer Crypto error before missing eventHash Protocol error, got {err:?}"
    );
}

#[test]
fn kek_wrap_crypto_refusal_precedes_later_malformed_wrap_and_missing_target_hash() {
    let mh = "a".repeat(64);
    let ev = "b".repeat(64);
    let key_epoch = json!({
        "id": "ke-1",
        "containerId": "ctr-1",
        "keyEpoch": 1,
        "accessManifestHash": mh,
        "parentContainerKeyEpochId": null,
        "createdByEventHash": ev,
        "createdByManifestHash": mh
    });
    let ke_hash = compute_container_key_epoch_hash(&key_epoch).unwrap();
    let level = json!({
        "containerId": "ctr-1",
        "containerKeyEpochId": "ke-1",
        "containerKeyEpoch": 1,
        "keyEpoch": key_epoch,
        "keyEpochHash": ke_hash,
        "parentContainerKeyEpochId": null,
        "wraps": [
            {
                "containerKeyEpochId": "ke-wrong",
                "recipientKind": "user",
                "recipientId": "u-1"
            },
            {}
        ]
    });
    let node = VerifiedContainerNode {
        signer_user_id: "u-1".to_owned(),
        container_id: "ctr-1".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: None,
        parent_manifest_hash: None,
        previous_manifest_hash: None,
        dependency_manifest_hashes: Vec::new(),
        epoch: 1,
        manifest_hash: "mh-1".to_owned(),
        state: json!({ "containerKeyEpochId": "ke-1", "directGrants": [] }),
        key_epoch: 1,
        bundle_canonical: String::new(),
    };
    let err = verify_kek_level_against_bundle(&node, KekLevelWire::from_wire(&level)).unwrap_err();
    assert!(
        matches!(&err, SyncError::Crypto(msg) if msg.contains("wrong containerKeyEpochId")),
        "expected Crypto wrong containerKeyEpochId before malformed wrap 1 / missing keyTargetHash, got {err:?}"
    );
}

#[test]
fn duplicate_public_path_container_id_precedes_malformed_epoch_or_path() {
    let dup = json!({
        "containerId": "ctr-dup",
        "containerKeyEpoch": 0,
        "path": []
    });
    let mut seen = StringSet::new();
    let _ = seen.insert("ctr-dup".to_owned());
    let mut cited = StringMap::new();
    let bundles = BundleMapWire::new();
    let keys = WriterKeyMap::new();
    let groups = StringMap::new();
    let trust = ProjectionVerifyTrust {
        signer_public_keys: &keys,
        group_policies: &groups,
    };
    let mut memo = VerificationMemo::new();
    let err = verify_linked_container_public_path(
        PublicPathEntryWire::from_wire(&dup),
        "org-1",
        &mut seen,
        &mut cited,
        &bundles,
        trust,
        &mut memo,
    )
    .unwrap_err();
    assert!(
        matches!(&err, SyncError::Crypto(msg) if msg.contains("duplicates container ctr-dup")),
        "expected Crypto duplicate containerId before malformed epoch/path Protocol error, got {err:?}"
    );
}
