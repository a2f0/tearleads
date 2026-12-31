//! Unit tests for [`super::VerifiedContainerPathRef`].
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;

use super::VerifiedContainerPathRef;
use crate::sync::SyncError;

#[test]
fn verified_container_path_ref_extracts_leaf_and_ancestors() {
    let raw = json!({
        "containerKeks": [
            {
                "containerId": "ctr-root",
                "containerKeyEpochId": "ep-root-1",
                "containerKeyEpoch": 1
            },
            {
                "containerId": "ctr-mid",
                "containerKeyEpochId": "ep-mid-2",
                "containerKeyEpoch": 2
            },
            {
                "containerId": "ctr-leaf",
                "containerKeyEpochId": "ep-leaf-3",
                "containerKeyEpoch": 3,
                "keyring": { "entries": [] }
            }
        ]
    });

    let path = VerifiedContainerPathRef::from_verified(&raw);
    assert_eq!(path.leaf_hint(), (Some("ctr-leaf"), Some(3)));

    let leaf = path.parse_leaf_kek_meta().unwrap();
    assert_eq!(leaf.container_id, "ctr-leaf");
    assert_eq!(leaf.epoch_id, "ep-leaf-3");
    assert_eq!(leaf.epoch, 3);
    assert!(leaf.keyring.is_some());

    let mut ancestors = Vec::new();
    path.for_each_ancestor_kek(|cid, ep_id| ancestors.push((cid, ep_id)));
    assert_eq!(
        ancestors,
        vec![("ctr-root", "ep-root-1"), ("ctr-mid", "ep-mid-2")]
    );
}

#[test]
fn verified_container_path_ref_rejects_missing_or_zero_epoch() {
    let empty = json!({ "containerKeks": [] });
    let empty_ref = VerifiedContainerPathRef::from_verified(&empty);
    assert_eq!(empty_ref.leaf_hint(), (None, None));
    assert!(matches!(
        empty_ref.parse_leaf_kek_meta(),
        Err(SyncError::Protocol(_))
    ));

    let zero_epoch = json!({
        "containerKeks": [{
            "containerId": "ctr-leaf",
            "containerKeyEpochId": "ep-0",
            "containerKeyEpoch": 0
        }]
    });
    assert!(matches!(
        VerifiedContainerPathRef::from_verified(&zero_epoch).parse_leaf_kek_meta(),
        Err(SyncError::Protocol(_))
    ));

    let overflow_epoch = json!({
        "containerKeks": [{
            "containerId": "ctr-leaf",
            "containerKeyEpochId": "ep-overflow",
            "containerKeyEpoch": u64::from(u32::MAX) + 1
        }]
    });
    let overflow_ref = VerifiedContainerPathRef::from_verified(&overflow_epoch);
    assert_eq!(overflow_ref.leaf_hint(), (Some("ctr-leaf"), None));
    assert!(matches!(
        overflow_ref.parse_leaf_kek_meta(),
        Err(SyncError::Protocol(_))
    ));
}
