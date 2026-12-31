use serde_json::json;
use tearleads_client::repos::group_change_notices::GroupChangeKind;
use tearleads_client::repos::principal_policy::PrincipalPolicyBundle;

use super::{AuthoredGroupPolicyRef, StoredGroupPolicyBundle};

fn stored_bundle(
    current_hash: &str,
    prev_hash: &str,
    prev_projection: &serde_json::Value,
    prev_grants: &serde_json::Value,
) -> PrincipalPolicyBundle {
    PrincipalPolicyBundle {
        principal_type: "group".to_owned(),
        principal_id: "grp-1".to_owned(),
        state_hash: current_hash.to_owned(),
        is_current: true,
        identity_bundle_format: 1,
        current_state_json: json!({ "stateHash": current_hash, "version": 2 }).to_string(),
        current_projection_json: json!([{ "userId": "u-1" }]).to_string(),
        current_grants_json: json!([{ "containerId": "c-1", "accessLevel": "read" }]).to_string(),
        current_payload_json: "null".to_owned(),
        current_member_envelopes_json: "[]".to_string(),
        previous_states_json: json!([
            {
                "state": { "stateHash": prev_hash, "version": 1 },
                "projection": prev_projection,
                "grants": prev_grants,
            }
        ])
        .to_string(),
        updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
    }
}

#[test]
fn finds_predecessor_from_current_or_previous_states_and_diffs_changes() {
    let held = stored_bundle(
        "hash-2",
        "hash-1",
        &json!([{ "userId": "u-1" }]),
        &json!([{ "containerId": "c-1", "accessLevel": "read" }]),
    );

    let add_req = json!({
        "groupPolicy": {
            "state": { "prevStateHash": "hash-1" },
            "projection": [{ "userId": "u-1" }, { "userId": "u-2" }],
            "grants": [{ "containerId": "c-1", "accessLevel": "read" }]
        }
    });
    let add_policy = AuthoredGroupPolicyRef::from_compound_request(&add_req);
    let before = StoredGroupPolicyBundle::find_predecessor(&held, add_policy.prev_state_hash())
        .expect("previous state matched");
    assert_eq!(
        before.changed_to(add_policy),
        Some((GroupChangeKind::AddPerson, "u-2"))
    );

    let upgrade_grant_req = json!({
        "groupPolicy": {
            "state": { "prevStateHash": "hash-2" },
            "projection": [{ "userId": "u-1" }],
            "grants": [{ "containerId": "c-1", "accessLevel": "write" }]
        }
    });
    let upgrade_policy = AuthoredGroupPolicyRef::from_compound_request(&upgrade_grant_req);
    let before_cur =
        StoredGroupPolicyBundle::find_predecessor(&held, upgrade_policy.prev_state_hash())
            .expect("current state matched");
    assert_eq!(
        before_cur.changed_to(upgrade_policy),
        Some((GroupChangeKind::ShareFolder, "c-1"))
    );

    let rotate_only_req = json!({
        "groupPolicy": {
            "state": { "prevStateHash": "hash-2" },
            "projection": [{ "userId": "u-1" }],
            "grants": [{ "containerId": "c-1", "accessLevel": "read" }]
        }
    });
    let rotate_policy = AuthoredGroupPolicyRef::from_compound_request(&rotate_only_req);
    assert_eq!(before_cur.changed_to(rotate_policy), None);

    let missing_req = json!({ "groupPolicy": { "state": {} } });
    let missing_policy = AuthoredGroupPolicyRef::from_compound_request(&missing_req);
    assert!(
        StoredGroupPolicyBundle::find_predecessor(&held, missing_policy.prev_state_hash())
            .is_none()
    );
}
