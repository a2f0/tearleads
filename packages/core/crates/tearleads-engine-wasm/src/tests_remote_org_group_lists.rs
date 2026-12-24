//! The answer to a group change brings what is new in the lists of the organization.

use super::*;
use crate::tests_http_slot_races::read_model_page;

/// Bob joins, and the page shows the lists up to `shown`. Returns whether they are complete
/// after the answer, which may bring what came after `cursor-1`.
fn lists_are_complete(shown: &str, answer_brings_them: bool) -> Value {
    let mut groups = Groups::new();
    let _ = groups.create();
    let read = groups.ask("syncReadModel", &json!({ "requesterUserId": USER_ID }));
    let (id, ..) = first_http(&read);
    let page = read_model_page(ORG_ID);
    let _ = deliver_json(&groups.host, &mut groups.state, id, 200, &page);

    let mut change = add_bob();
    change["readModelCursor"] = json!(shown);
    let (id, _, _, body) = first_http(&groups.ask("addUserToGroup", &change));
    let mut answer = json!({});
    for name in ["organizationPolicy", "memberPolicy", "groupPolicy"] {
        answer[name] = receipt(&body[name]);
    }
    if answer_brings_them {
        answer["readModel"] = json!({
            "version": 6, "organizationId": ORG_ID, "mode": "delta", "hasMore": false,
            "nextCursor": "cursor-2", "currentUser": { "isOrgAdmin": true }, "lanes": {},
        });
    }
    let done = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(data["outcome"], "committed", "{done}");
    data["readModelApplied"].clone()
}

/// Then the page need not read them again.
#[test]
fn a_change_says_whether_its_answer_completed_the_lists() {
    assert_eq!(lists_are_complete("cursor-1", true), true);
    assert_eq!(lists_are_complete("cursor-1", false), false);
    // Something else had changed before, and the answer does not have that.
    assert_eq!(lists_are_complete("cursor-0", true), false);
}
