//! Somebody joins a group by a request that names the two, and the name by which the user
//! chose the group. The engine asks the organization who they are before it reads their
//! devices.

use tearleads_client::repos::incidents::list_security_incidents;

use super::*;

const CUSTOM: (&str, &str) = (GROUP_ID, "Family Care");
const MEMBERS: (&str, &str) = (MEMBER_GRP, "Members");

impl Installs {
    /// Asks for Bob to join `group`, which the user chose by the name `chosen`. The page has
    /// read nothing.
    fn ask_to_join(&mut self, (group, chosen): (&str, &str)) -> Value {
        self.device.sign_in();
        let joining = json!({
            "groupId": group, "userId": BOB_ID, "chosenGroupName": chosen,
            "organizationStateHash": null, "userTargets": [], "signerPublicKeys": [],
        });
        self.device.ask("addUserToGroup", &joining)
    }

    /// Lets Bob into the group while the page shows the lists up to `shown`. Returns whether
    /// they are complete after the answer, which `brings` what is new or does not.
    fn completes_the_lists(&mut self, shown: &str, brings: bool) -> Value {
        self.device.sign_in();
        let (group, chosen) = CUSTOM;
        let joining = json!({
            "groupId": group, "userId": BOB_ID, "chosenGroupName": chosen,
            "organizationStateHash": null, "userTargets": [], "signerPublicKeys": [],
            "readModelCursor": shown,
        });
        let asked = self.device.ask("addUserToGroup", &joining);
        let commit = self.serve(asked);
        let mut answer = json!({});
        for name in ["organizationPolicy", "groupPolicy"] {
            answer[name] = receipt(&commit[name]);
        }
        if brings {
            answer["readModel"] = json!({
                "version": 6, "organizationId": ORG_ID, "mode": "delta", "hasMore": false,
                "nextCursor": "cursor-2", "currentUser": { "isOrgAdmin": true }, "lanes": {},
            });
        }
        let Groups { host, state, .. } = &mut self.device;
        let done = deliver_json(host, state, self.sent, 200, &answer);
        let data = &done["lastWorkflowResult"]["data"];
        assert_eq!(data["outcome"], "committed", "{done}");
        data["readModelApplied"].clone()
    }

    /// The change that lets Bob in, or why there is none.
    fn join(&mut self, group: (&str, &str)) -> Value {
        let asked = self.ask_to_join(group);
        self.serve(asked)
    }

    /// For what an incident was recorded.
    fn reported(&self) -> Vec<String> {
        let storage = &mut HostStoragePort::new(&self.device.host);
        let incidents = list_security_incidents(storage, 10).unwrap();
        incidents.into_iter().map(|it| it.operation).collect()
    }
}

#[test]
fn a_member_whom_the_others_vouch_for_joins_a_group() {
    let mut installs = Installs::new(Some("active"));
    let commit = installs.join(CUSTOM);
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID]);
    assert_eq!(commit["memberPolicy"], Value::Null, "{commit}");
    let given = &commit["groupPolicy"]["memberEnvelopes"][0];
    assert_eq!(given["userId"], BOB_ID, "{commit}");
    assert_eq!(installs.reported(), [""; 0]);
}

/// Then the page need not read them again.
#[test]
fn a_change_says_whether_its_answer_completed_the_lists() {
    for (shown, brings, completes) in [
        ("cursor-1", true, true),
        ("cursor-1", false, false),
        // Something else had changed before, and the answer does not have that.
        ("cursor-0", true, false),
    ] {
        let mut installs = Installs::new(Some("active"));
        assert_eq!(installs.changes, 1);
        let is_complete = installs.completes_the_lists(shown, brings);
        assert_eq!(is_complete, completes, "{shown} {brings}");
    }
}

/// Bob gave Alice his identity link. He joins Members with the same change, whose key goes to
/// everybody in it.
#[test]
fn somebody_new_joins_the_organization_with_the_group() {
    let mut installs = Installs::new(None);
    installs.link_bob();
    let commit = installs.join(CUSTOM);
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID]);
    assert_eq!(members(&commit, "memberPolicy"), [BOB_ID, USER_ID]);
}

#[test]
fn nobody_vouches_for_a_stranger() {
    for group in [CUSTOM, MEMBERS] {
        let mut installs = Installs::new(None);
        let asked = installs.ask_to_join(group);
        let (answer, incidents) = installs.refused(asked);
        assert_eq!(answer, json!({ "status": "unvouched" }));
        assert_eq!(incidents, []);
    }
}

/// The members signed for Bob's keys, and the server sends others.
#[test]
fn made_up_keys_join_no_group_and_are_recorded() {
    let mut installs = Installs::new(Some("active"));
    installs.posing = Some(gen_keys(0xe1));
    let asked = installs.ask_to_join(CUSTOM);
    let (answer, incidents) = installs.refused(asked);
    assert_eq!(answer["status"], "refused", "{answer}");
    let code = answer["code"].as_str().unwrap().to_owned();
    assert_eq!(
        incidents,
        [(code, "organization.group.add_user".to_owned())]
    );
}

/// Another admin has removed Bob, and this device still lists him.
#[test]
fn a_removed_member_does_not_come_back_by_intent() {
    for group in [CUSTOM, MEMBERS] {
        let mut installs = Installs::new(Some("active"));
        installs.link_bob();
        installs.remove_bob();
        let answer = installs.join(group);
        let data = &answer["data"];
        assert_eq!(data["outcome"], "initial_refusal", "{answer}");
        let error = data["error"].as_str().unwrap();
        assert!(error.contains("members have changed"), "{error}");
        let listed = installs.listed().map(OrgDirectoryUserStatus::as_str);
        assert_eq!(listed, Some("disabled"));
    }
}

#[test]
fn whoever_is_in_the_group_already_is_not_added_again() {
    let mut installs = Installs::new(Some("active"));
    let answer = installs.join(MEMBERS);
    assert_eq!(answer["data"]["outcome"], "already_so", "{answer}");
}

#[test]
fn nobody_joins_a_group_of_another_name() {
    for (group, chosen) in [(GROUP_ID, "Executives"), (GROUP_ID, "Admins")] {
        let mut installs = Installs::new(Some("active"));
        let answer = installs.join((group, chosen));
        assert_eq!(answer["data"]["outcome"], "other_group_name", "{answer}");
        assert_eq!(installs.reported(), ["organization.group.add_user"]);
    }
}
