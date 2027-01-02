use serde_json::json;
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use super::ack_parse::{ContainerMutationAckWire, expected_targets_json};
use super::author_wire::ReferencedPrincipalHeadRef;
use super::plan_parse::{parse_kek_keyring_wire, read_projection_leaf};
use super::plan_wire::DirectGrantsWire;
use crate::sync::SyncError;
use crate::sync::document_write::DocumentCreatePlanExpectation;
use crate::sync::mutations::ack_verify::parse_and_verify_container_create_ack;
use crate::sync::mutations::plan_kek_rotate::wrap_for_parent;
use crate::sync::mutations::wire_types::ContainerMutationPlanHead;
use crate::sync::tests::sync_container_test_helpers::{UserActor, make_root_plan};
use crate::test_support::TestRng;

#[test]
fn referenced_principal_head_ref_parses_valid_and_rejects_partial() {
    let valid = json!({
        "principalType": "group",
        "principalId": "grp-1",
        "version": 2,
        "keyEpoch": 3,
        "stateHash": "sh-1",
        "keyFingerprint": "fp-1"
    });
    let parsed = ReferencedPrincipalHeadRef::from_wire(&valid).unwrap();
    assert_eq!(
        parsed,
        ReferencedPrincipalHeadRef {
            principal_type: "group",
            principal_id: "grp-1",
            version: 2,
            key_epoch: 3,
            state_hash: "sh-1",
            key_fingerprint: "fp-1",
        }
    );

    let missing_fp = json!({
        "principalType": "group",
        "principalId": "grp-1",
        "version": 2,
        "keyEpoch": 3,
        "stateHash": "sh-1"
    });
    assert!(ReferencedPrincipalHeadRef::from_wire(&missing_fp).is_none());
}

#[test]
fn ack_wire_refuses_invalid_digest_and_epoch_one_keyring_mismatch() {
    let bad_digest = json!({ "bundleDigest": "not-hex" });
    let err = ContainerMutationAckWire::from_wire(&bad_digest)
        .parse_base("test ack")
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("invalid bundleDigest")));

    let epoch_one_with_keyring = json!({
        "containerKek": {
            "containerKeyEpoch": 1,
            "containerKeyEpochId": "ke-1",
            "keyEpochHash": "kh",
            "keyringHash": "should-be-null",
            "keyTargetHash": "th",
            "parentContainerKeyEpochId": null
        }
    });
    let err = ContainerMutationAckWire::from_wire(&epoch_one_with_keyring)
        .parse_kek()
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("null exactly at epoch 1")));

    let epoch_two_without_keyring = json!({
        "containerKek": {
            "containerKeyEpoch": 2,
            "containerKeyEpochId": "ke-2",
            "keyEpochHash": "kh",
            "keyringHash": null,
            "keyTargetHash": "th",
            "parentContainerKeyEpochId": null
        }
    });
    assert!(
        ContainerMutationAckWire::from_wire(&epoch_two_without_keyring)
            .parse_kek()
            .is_err()
    );
}

#[test]
fn expected_targets_json_sorts_canonically_and_rejects_duplicates() {
    let wraps = vec![
        json!({
            "recipientKind": "user",
            "recipientId": "u-b",
            "recipientKeyEpochId": "ep-1",
            "recipientKeyFingerprint": "fp-b"
        }),
        json!({
            "recipientKind": "group",
            "recipientId": "g-a",
            "recipientKeyEpochId": "ep-2",
            "recipientKeyFingerprint": "fp-a"
        }),
    ];
    let sorted = expected_targets_json(&wraps).unwrap();
    assert_eq!(sorted[0]["recipientKind"], "group");
    assert_eq!(sorted[1]["recipientKind"], "user");

    let dup = vec![wraps[0].clone(), wraps[0].clone()];
    let err = expected_targets_json(&dup).unwrap_err();
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("duplicate wrap target")));
}

#[test]
fn projection_leaf_and_keyring_parsers_reject_overflow_and_missing_fields() {
    let empty_path = json!({ "path": [], "containerKeks": [] });
    assert!(read_projection_leaf(&empty_path).is_err());

    let overflow_epoch = json!({
        "path": [{
            "manifestHash": "mh-1",
            "state": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "metadataDocumentId": "doc-1",
                "epoch": 1,
                "containerKeyPublicKey": "pk-1"
            }
        }],
        "containerKeks": [{
            "containerKeyEpoch": u64::from(u32::MAX) + 1,
            "containerKeyEpochId": "ke-1"
        }]
    });
    let err = read_projection_leaf(&overflow_epoch)
        .err()
        .expect("must reject u32 overflow");
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("exceeds u32")));

    let bad_keyring = json!({
        "version": u64::from(u32::MAX) + 1,
        "sealingSuite": "aes-256-gcm",
        "containerId": "ctr-1",
        "containerKeyEpochId": "ke-1",
        "iv": "iv",
        "sealed": "ct"
    });
    let err = parse_kek_keyring_wire(&bad_keyring).unwrap_err();
    assert!(matches!(err, SyncError::Protocol(msg) if msg.contains("exceeds u32")));

    let grants = [
        json!({ "subjectType": "user", "subjectId": "u-1" }),
        json!({ "subjectType": "group", "subjectId": "g-1" }),
    ];
    assert_eq!(
        DirectGrantsWire::from_slice(&grants)
            .user_grant_ids()
            .unwrap(),
        vec!["u-1"]
    );
}

#[test]
fn create_ack_checks_container_crypto_before_metadata_fields() {
    let hex64 = "a".repeat(64);
    let plan = ContainerMutationPlanHead {
        container_id: "ctr-expected".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: None,
        metadata_document_id: "doc-1".to_owned(),
        system_slot: None,
        epoch: 1,
        event_hash: hex64.clone(),
        manifest_hash: hex64.clone(),
        body: json!({}),
        event: json!({}),
        manifest: json!({}),
        state: json!({}),
        key_epoch: None,
        keyring: None,
        previous_keyring: None,
        wraps: Vec::new(),
        effective_access_level: "admin".to_owned(),
    };
    let meta_expected = DocumentCreatePlanExpectation {
        expected_document_id: "doc-1",
        expected_content_key_epoch: 1,
        expected_bundle_digest: &hex64,
        expected_event_hash: &hex64,
        expected_manifest_hash: &hex64,
        expected_target_hash: &hex64,
        expected_seed_update_id: None,
    };
    let ack = json!({
        "container": {
            "bundleDigest": &hex64,
            "containerId": "ctr-wrong",
            "organizationId": "org-1",
            "parentId": null,
            "systemSlot": null,
            "manifestHead": { "epoch": 1, "manifestHash": &hex64 },
            "eventHash": &hex64,
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        },
        "metadataDocument": {}
    });
    let err = parse_and_verify_container_create_ack(
        &plan,
        &meta_expected,
        ContainerMutationAckWire::from_wire(&ack),
    )
    .unwrap_err();
    assert!(
        matches!(&err, SyncError::Crypto(msg) if msg.contains("identity or systemSlot mismatch")),
        "container Crypto mismatch must take precedence over malformed metadataDocument fields, got {err:?}"
    );
}

#[test]
fn wraps_parse_enforces_path_kek_match_and_state_array_preserves_non_arrays() {
    use crate::sync::mutations::{ContainerProjectionWire, DocumentProjectionWire};

    let mismatched = json!({ "path": [{}], "containerKeks": [{}, {}] });
    assert!(
        ContainerProjectionWire::from_wire(&mismatched)
            .parse_kek_path_pairs()
            .is_err()
    );
    let missing_auth = json!({});
    assert!(
        DocumentProjectionWire::from_wire(&missing_auth)
            .authorizing_container_paths()
            .is_err()
    );
    let adopt_missing = json!({ "metadataDocument": { "documentManifest": {} } });
    assert!(
        ContainerProjectionWire::from_wire(&adopt_missing)
            .parse_adoptable_metadata()
            .is_err()
    );
    let non_array_grants = json!({
        "path": [{
            "manifestHash": "mh-1",
            "state": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "metadataDocumentId": "doc-1",
                "epoch": 1,
                "containerKeyPublicKey": "pk-1",
                "directGrants": "not-an-array"
            }
        }],
        "containerKeks": [{
            "containerKeyEpoch": 1,
            "containerKeyEpochId": "ke-1"
        }]
    });
    let leaf = read_projection_leaf(&non_array_grants).unwrap();
    assert_eq!(
        leaf.state_field_or_empty_array("directGrants"),
        json!("not-an-array")
    );
    assert_eq!(
        leaf.state_field_or_empty_array("referencedPrincipalHeads"),
        json!([])
    );
}

#[test]
fn build_container_recite_plan_rejects_non_array_state_fields() {
    use tearleads_core::canonical::StringMap;

    use crate::sync::mutations::plan_move_recite::build_container_recite_plan;
    use crate::sync::mutations::projection_verify::ContainerProjectionWire;
    use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
    use crate::sync::tests::sync_container_test_helpers::{UserActor, make_root_plan};
    use crate::test_support::TestRng;

    let mut rng = TestRng(191);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let base_child = folder_in(&mut rng, &root.writer_projection, "ctr-child", &alice);
    for field in [
        "directGrants",
        "referencedPrincipalHeads",
        "referencedUserDeviceHeads",
    ] {
        let mut child = base_child.clone();
        child["path"][1]["state"][field] = json!("not-an-array");
        let Err(err) = build_container_recite_plan(
            &mut rng,
            ContainerProjectionWire::from_wire(&child),
            &alice.author,
            &StringMap::new(),
            "2026-04-01T00:00:00.000Z",
        ) else {
            panic!("non-array {field} must be rejected");
        };
        assert!(
            matches!(err, SyncError::Keying(_) | SyncError::Protocol(_)),
            "expected Keying/Protocol error for non-array {field}, got {err:?}"
        );
    }
}

#[test]
fn workflows_parse_and_wraps_keyring_reject_malformed_inputs() {
    use super::workflows_parse::{PinnedManifestBundle, build_synth_recite_projection};
    use crate::sync::mutations::projection_verify::ContainerProjectionWire;

    let empty_keyring_proj = json!({
        "path": [{ "state": { "containerId": "ctr-1", "containerKeyEpochId": "ke-2", "containerKeyPublicKey": "pk" } }],
        "containerKeks": [{
            "containerId": "ctr-1",
            "containerKeyEpochId": "ke-2",
            "containerKeyEpoch": 2,
            "keyring": {
                "version": 1,
                "sealingSuite": "",
                "containerId": "ctr-1",
                "containerKeyEpochId": "ke-2",
                "iv": "iv",
                "sealed": "sealed"
            }
        }]
    });
    let pair = ContainerProjectionWire::from_wire(&empty_keyring_proj)
        .parse_kek_path_pairs()
        .unwrap()
        .iter()
        .next()
        .unwrap()
        .parse_level()
        .unwrap();
    assert!(
        pair.parse_optional_keyring().is_err(),
        "empty sealingSuite in keyring must be rejected"
    );

    let cited_root = PinnedManifestBundle::from_complete_bundle(json!({
        "manifestHash": "mh-root",
        "state": { "containerId": "ctr-root", "containerKeyEpochId": "ke-1" }
    }));
    let cited_child = PinnedManifestBundle::from_complete_bundle(json!({
        "manifestHash": "mh-child",
        "state": {
            "containerId": "ctr-child",
            "parentContainerId": "ctr-root",
            "containerKeyEpochId": "ke-2"
        },
        "event": { "event": { "dependencyManifestHashes": ["mh-root"] } }
    }));
    assert!(
        build_synth_recite_projection("org-1", "ctr-child", vec![cited_root, cited_child])
            .is_none(),
        "already-cited path should return None"
    );

    let uncited_root = PinnedManifestBundle::from_complete_bundle(json!({
        "manifestHash": "mh-root-new",
        "state": { "containerId": "ctr-root", "containerKeyEpochId": "ke-1" }
    }));
    let uncited_child = PinnedManifestBundle::from_complete_bundle(json!({
        "manifestHash": "mh-child",
        "state": {
            "containerId": "ctr-child",
            "parentContainerId": "ctr-root",
            "containerKeyEpochId": "ke-2"
        },
        "event": { "event": { "dependencyManifestHashes": ["mh-root-old"] } }
    }));
    let synth =
        build_synth_recite_projection("org-1", "ctr-child", vec![uncited_root, uncited_child])
            .expect("stale citation should produce synthetic recite projection");
    let synth_wire = ContainerProjectionWire::from_wire(&synth);
    assert_eq!(synth_wire.path_depth_and_id().unwrap(), (2, "ctr-child"));
    assert!(synth_wire.path_contains_any(|cid| cid == "ctr-root"));
    assert!(!synth_wire.path_contains_any(|cid| cid == "ctr-other"));
}

#[test]
fn a_folder_key_is_not_wrapped_for_a_parent_key_other_than_the_held_one() {
    let mut rng = TestRng(61);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let leaf = read_projection_leaf(&root.writer_projection).unwrap();
    let parent = leaf.as_parent().unwrap();
    let key = (
        root.container_key_epoch_id.as_str(),
        root.head.manifest_hash.as_str(),
    );
    let mut wrap_if_held = |held: [u8; 32]| {
        let held = StringMap::from([(root.container_key_epoch_id.clone(), Zeroizing::new(held))]);
        wrap_for_parent(&mut rng, &parent, key, &[7; 32], &held)
    };
    wrap_if_held(*root.container_kek).unwrap();
    assert!(matches!(wrap_if_held([9; 32]), Err(SyncError::Crypto(_))));
}
