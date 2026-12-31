//! Unit tests for [`super::ContainerProjectionRef`],
//! [`super::VerifiedContainerProjectionRef`], and [`super::parse_group_head`].
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;

use super::{VerifiedContainerProjectionRef, parse_group_head};
use crate::sync::SyncError;

#[test]
fn verified_container_projection_ref_checks_direct_write_grants_strictly_below_level() {
    let proj = json!({
        "organizationId": "org-1",
        "path": [
            {
                "state": {
                    "containerId": "ctr-root",
                    "organizationId": "org-1",
                    "directGrants": [
                        { "subjectType": "user", "subjectId": "alice", "accessLevel": "admin" }
                    ]
                }
            },
            {
                "state": {
                    "containerId": "ctr-mid",
                    "organizationId": "org-1",
                    "directGrants": [
                        { "subjectType": "group", "subjectId": "team-1", "accessLevel": "admin" },
                        { "subjectType": "user", "subjectId": "bob", "accessLevel": "read" }
                    ]
                }
            },
            {
                "state": {
                    "containerId": "ctr-leaf",
                    "organizationId": "org-1",
                    "directGrants": [
                        { "subjectType": "user", "subjectId": "carol", "accessLevel": "write" },
                        { "subjectType": "group", "subjectId": "team-2", "accessLevel": "write" }
                    ]
                }
            }
        ]
    });

    let view = VerifiedContainerProjectionRef::from_verified(&proj);
    let raw = view.as_projection();
    assert_eq!(view.stale_leaf_org_id().unwrap(), "org-1");
    assert_eq!(
        raw.direct_grant_ids("user").collect::<Vec<_>>(),
        vec!["carol"]
    );
    assert_eq!(
        raw.direct_grant_ids("group").collect::<Vec<_>>(),
        vec!["team-2"]
    );

    // Carol holds a direct write grant strictly below ctr-root and ctr-mid.
    assert!(view.has_direct_write_grant_below("ctr-root", "carol"));
    assert!(view.has_direct_write_grant_below("ctr-mid", "carol"));
    // Nothing exists strictly below ctr-leaf.
    assert!(!view.has_direct_write_grant_below("ctr-leaf", "carol"));
    // Alice's grant is on ctr-root itself, not below ctr-root.
    assert!(!view.has_direct_write_grant_below("ctr-root", "alice"));
    // Read-only user grants and group grants do not qualify.
    assert!(!view.has_direct_write_grant_below("ctr-root", "bob"));
    assert!(!view.has_direct_write_grant_below("ctr-root", "team-1"));
    assert!(!view.has_direct_write_grant_below("ctr-missing", "carol"));

    let depths = |level_id| {
        let mut out = Vec::new();
        view.for_each_prefix_below(level_id, |prefix| {
            out.push(prefix.as_value()["path"].as_array().unwrap().len());
        });
        out
    };
    assert_eq!(depths("ctr-root"), vec![2, 3]);
    // Leaf level has no prefixes strictly below it.
    assert_eq!(depths("ctr-leaf"), Vec::<usize>::new());
    // Missing level falls back to visiting the full path once.
    assert_eq!(depths("ctr-missing"), vec![3]);
}

#[test]
fn stale_leaf_org_id_rejects_missing_state() {
    let bad = json!({ "path": [] });
    let err = VerifiedContainerProjectionRef::from_verified(&bad)
        .stale_leaf_org_id()
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)));
}

#[test]
fn parse_group_head_requires_group_type_and_all_fields() {
    let valid = json!({
        "principalType": "group",
        "principalId": "grp-1",
        "version": 4,
        "keyEpoch": 2,
        "keyFingerprint": "fp-abc",
        "stateHash": "sh-xyz",
    });
    let parsed = parse_group_head(&valid).expect("valid group head must parse");
    assert_eq!(parsed.principal_type, "group");
    assert_eq!(parsed.principal_id, "grp-1");
    assert_eq!(parsed.version, 4);
    assert_eq!(parsed.key_epoch, 2);
    assert_eq!(parsed.key_fingerprint, "fp-abc");
    assert_eq!(parsed.state_hash, "sh-xyz");

    let non_group = json!({
        "principalType": "organization",
        "principalId": "org-1",
        "version": 1,
        "keyEpoch": 1,
        "keyFingerprint": "fp",
        "stateHash": "sh",
    });
    assert!(parse_group_head(&non_group).is_none());

    let missing_hash = json!({
        "principalType": "group",
        "principalId": "grp-1",
        "version": 1,
        "keyEpoch": 1,
        "keyFingerprint": "fp",
    });
    assert!(parse_group_head(&missing_hash).is_none());
}
