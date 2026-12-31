use serde_json::json;

use super::{CommittedGroupMutationRequestRef, UnverifiedContainerProjectionWire};

#[test]
fn unverified_projection_extracts_path_container_ids_and_skips_malformed_entries() {
    let projection = json!({
        "path": [
            { "state": { "containerId": "root-1" } },
            { "state": { "containerId": 42 } },
            { "missingState": true },
            { "state": { "containerId": "leaf-2" } }
        ]
    });
    let ids: Vec<&str> = UnverifiedContainerProjectionWire::from_wire(&projection)
        .path_container_ids()
        .collect();
    assert_eq!(ids, vec!["root-1", "leaf-2"]);
    assert_eq!(
        UnverifiedContainerProjectionWire::from_wire(&json!({}))
            .path_container_ids()
            .count(),
        0
    );
}

#[test]
fn committed_group_request_extracts_policies_and_left_out_folders() {
    let request = json!({
        "memberPolicy": {
            "state": { "principalId": "grp-members", "version": 3, "keyEpoch": 2 },
            "grants": [
                { "containerId": "ctr-a" },
                { "containerId": "ctr-b" },
                { "containerId": "ctr-c" }
            ],
            "containerMutations": [
                { "event": { "objectId": "ctr-b" } }
            ]
        },
        "groupPolicy": {
            "state": { "principalId": "grp-custom", "version": 2, "keyEpoch": 1 },
            "grants": [{ "containerId": "ctr-d" }],
            "containerMutations": []
        }
    });
    let policies: Vec<_> = CommittedGroupMutationRequestRef::from_request(&request)
        .policies()
        .collect();
    assert_eq!(policies.len(), 2);
    assert_eq!(
        policies[0].principal_id_and_version(),
        Some(("grp-members", 3))
    );
    assert_eq!(policies[0].key_epoch(), Some(2));
    assert_eq!(policies[0].left_out_container_ids(), vec!["ctr-a", "ctr-c"]);
    assert_eq!(
        policies[1].principal_id_and_version(),
        Some(("grp-custom", 2))
    );
    assert_eq!(policies[1].key_epoch(), Some(1));
    assert_eq!(policies[1].left_out_container_ids(), vec!["ctr-d"]);
}
