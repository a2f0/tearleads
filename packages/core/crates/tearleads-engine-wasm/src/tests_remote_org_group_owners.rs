//! A group belongs to the one organization that this device verified it for.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

use super::*;

/// Alice signs in on a new device, opens a folder and shares it with Bob. The
/// answer to the query has nothing about the group that the folder names.
#[test]
fn a_new_device_shares_a_folder_of_a_group_that_it_has_not_read() {
    let elsewhere = Shared::new();
    let mut groups = Groups::live();
    pin_identity(&groups.host, USER_ID, &groups.fx.alice);
    let query = json!({ "containerIds": [CONTAINER_ID] });
    let asked = call_ok(
        &groups.host,
        &mut groups.state,
        "syncQueryContainerProjections",
        &query,
    );
    let (id, _, url, _) = first_http(&asked);
    assert!(url.ends_with("/writer-projections/query"), "{url}");
    let answer = served(&elsewhere.projection);
    let found = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
    let folder = &found["lastWorkflowResult"]["results"][0]["projection"];
    assert_eq!(folder["containerId"], CONTAINER_ID, "{found}");

    let with_bob =
        json!({ "recipient": { "kind": "user", "userId": BOB_ID, "accessLevel": "read" } });
    let next = groups.ask_container("share", folder, &with_bob);
    assert_ne!(next["effects"], json!([]), "{next}");
    let (_, _, url, _) = first_http(&next);
    assert!(url.ends_with("/share"), "{url}");
}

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
