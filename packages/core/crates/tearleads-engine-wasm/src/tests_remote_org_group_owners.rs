//! A group belongs to the one organization that this device verified it for.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

use super::*;

/// The device may have verified the group for another organization first. Then the
/// container that names it is not taken, and the change is not sent.
#[test]
fn a_group_change_gives_no_key_to_a_group_of_another_organization() {
    for (owner, is_sent) in [(ORG_ID, true), (BOB_ID, false)] {
        let mut shared = Shared::new();
        let container = served(&shared.projection);
        let _ = HostStoragePort::new(&shared.groups.host)
            .exec(&SqlQuery {
                sql: "UPDATE principal_policy_checkpoints SET organization_id = ?1 \
                      WHERE principal_id = ?2"
                    .to_owned(),
                bindings: [owner, GROUP_ID]
                    .map(|it| SqlValue::Text(it.to_owned()))
                    .into(),
            })
            .unwrap();
        let grant = json!({
            "groupId": MEMBER_GRP, "containerId": CONTAINER_ID, "accessLevel": "read",
        });
        let asked = shared.groups.ask("setGrant", &grant);
        let next = shared.serve(&container, &asked);
        if is_sent {
            let (_, _, url, _) = first_http(&next);
            assert!(url.ends_with("/policy-commit"), "{url}");
        } else {
            let error = next["lastWorkflowResult"]["error"].as_str().unwrap();
            let reason = format!("group {GROUP_ID} was not verified as one of");
            assert!(error.contains(&reason), "{error}");
            assert_eq!(next["effects"], json!([]));
        }
    }
}
