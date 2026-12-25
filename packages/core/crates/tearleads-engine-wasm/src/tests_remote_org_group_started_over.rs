//! A group change that the engine plans again, because another group has changed.

use super::*;

/// If the page has named no state of the organization, the engine starts over by itself.
#[test]
fn a_share_by_intent_refused_over_another_group_starts_over() {
    let as_before = Shared::new().groups.host;
    let mut shared = Shared::new();
    let folders = [served(&shared.projection), served(&shared.renewed)];
    let share = json!({
        "groupId": MEMBER_GRP, "containerId": CONTAINER_ID, "accessLevel": "read",
        "chosenGroupName": "Members", "organizationStateHash": null,
    });
    let asked = shared.groups.ask("setGrant", &share);
    let (step, _) = shared.groups.serve_policies(&as_before, asked);
    let (id, _, url, _) = first_http(&shared.serve(&folders[0], &step));
    let commit_url = format!("{MEMBER_GRP}/policy-commit");
    assert!(url.ends_with(&commit_url), "{url}");

    let next = shared.refuse_as_stale(id);
    let Shared { groups, server, .. } = &mut shared;
    let (step, _) = groups.serve_policies(server, next);
    let (_, _, url, commit) = first_http(&shared.serve(&folders[1], &step));
    assert!(url.ends_with(&commit_url), "{url}");
    let refs = &commit["groupPolicy"]["containerMutations"][0]["principalPolicyRefs"];
    let mut cited = refs.as_array().unwrap().iter();
    let group = cited.find(|head| head["principalId"] == GROUP_ID);
    assert_eq!(group.unwrap()["version"], 2, "{refs}");
}
