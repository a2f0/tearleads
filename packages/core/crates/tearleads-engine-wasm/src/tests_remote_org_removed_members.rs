//! A person whom another admin has just removed from the organization, while this
//! device still lists them. The user adds them to a group.

use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;
use tearleads_client::repos::org_read_model::{
    OrgDirectoryUserStatus, load_org_directory_users, purge_org_read_model_projection,
};

use super::*;

#[path = "tests_remote_org_cross_org_identity.rs"]
mod cross_org_identity;
#[path = "tests_remote_org_invented_members.rs"]
mod invented_members;
#[path = "tests_remote_org_vouched_joins.rs"]
mod vouched_joins;
use vouched_joins::{CUSTOM, MEMBERS};
#[path = "tests_remote_org_vouched_shares.rs"]
mod vouched_shares;

/// Alice's device, and the server with what another admin has done since.
struct Installs {
    device: Groups,
    server: Groups,
    bobs_keys: TestKeys,
    /// What the server lists of Bob's devices.
    bobs_devices: Value,
    /// Whose keys and devices the server passes off as Bob's.
    posing: Option<TestKeys>,
    /// Whether the server lists Bob as active, as disabled, or not at all.
    status: Option<&'static str>,
    /// How often the list has changed.
    changes: u32,
    /// Whether the server fails to send the list.
    is_down: bool,
    /// The last change that was sent to the server, and where to.
    sent: u64,
    sent_to: String,
}

impl Installs {
    /// Bob is in Members if there is a `status`. Alice's device only has the list.
    fn new(status: Option<&'static str>) -> Self {
        let mut founder = Groups::new();
        let _ = founder.create();
        let mut server = downloaded(&founder);
        // The other admin makes other keys than the founder did.
        server.host.start_rng_at(3_000_000);
        let bob = &mut server.fx.bob;
        let mut keys = gen_keys(0x99);
        let (bobs_devices, device_hash) = bob.first_device(BOB_ID, keys.epoch_secret[0]);
        bob.device_hash.clone_from(&device_hash);
        keys.device_hash.clone_from(&device_hash);
        bob.verify_as(&server.host, BOB_ID);
        server.fx.alice.verify_as(&server.host, USER_ID);
        let people = json!([
            target_json(USER_ID, &server.fx.alice),
            target_json(BOB_ID, &keys)
        ]);
        server.install_keys(&people, &json!([]));
        let mut installs = Self {
            device: Groups::new(),
            server,
            bobs_keys: keys,
            bobs_devices,
            posing: None,
            status: None,
            changes: 0,
            is_down: false,
            sent: 0,
            sent_to: String::new(),
        };
        if status.is_some() {
            installs.join_bob();
        }
        installs.device = downloaded(&installs.server);
        let device = &mut installs.device;
        device.fx.bob.device_hash = device_hash;
        device.fx.alice.verify_as(&device.host, USER_ID);
        installs.read_list();
        assert_eq!(installs.listed().is_some(), status.is_some());
        installs
    }

    /// The change that adds Bob to `group`.
    fn with_bob(&self, group: &str) -> Value {
        let mut change = self.server.fx.bob.as_new_member(BOB_ID);
        change["groupId"] = json!(group);
        change
    }

    /// Another admin adds Bob to Members.
    fn join_bob(&mut self) {
        let change = self.with_bob(MEMBER_GRP);
        let _ = self.server.commit("addUserToGroup", &change);
        self.status = Some("active");
        self.changes += 1;
    }

    /// Another admin removes Bob from Members.
    fn remove_bob(&mut self) {
        let change = json!({ "groupId": MEMBER_GRP, "userId": BOB_ID });
        let _ = self.server.commit("removeUserFromGroup", &change);
        self.status = Some("disabled");
        self.changes += 1;
    }

    /// The keys that the server says are Bob's.
    fn served_bob(&self) -> &TestKeys {
        self.posing.as_ref().unwrap_or(&self.server.fx.bob)
    }

    /// Bob gave Alice his identity link.
    fn link_bob(&self) {
        pin_identity(&self.device.host, BOB_ID, &self.device.fx.bob);
    }

    /// The list as the server has it now.
    fn list(&self) -> Value {
        let user = |id: &str, status: &str, keys: &TestKeys| {
            json!({
                "userId": id, "status": status,
                "isPersonalOrganizationOwner": id == USER_ID, "isSelf": id == USER_ID,
                "twoFactorRequired": false,
                "signingKeyFingerprint": keys.signing_fp,
                "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&keys.recovery_key)),
                "createdAt": NOW_ISO, "joinedAt": NOW_ISO, "updatedAt": NOW_ISO,
            })
        };
        let fx = &self.server.fx;
        let mut users = vec![user(USER_ID, "active", &fx.alice)];
        users.extend(
            self.status
                .map(|status| user(BOB_ID, status, self.served_bob())),
        );
        let state = |id: &str| {
            let served = served_policy(&self.server.host, id);
            let mut state = served["currentState"].clone();
            state["memberCount"] = json!(served["currentProjection"].as_array().unwrap().len());
            state
        };
        let ids = [ADMIN_GRP, MEMBER_GRP, GROUP_ID];
        let groups = ids.map(|id| {
            json!({
                "groupId": id, "organizationId": ORG_ID, "isBuiltin": id != GROUP_ID,
                "createdAt": NOW_ISO, "currentState": state(id),
            })
        });
        let members = ids.map(|id| {
            let served = served_policy(&self.server.host, id);
            json!({
                "groupId": id, "stateHash": served["currentState"]["stateHash"],
                "members": served["currentProjection"],
            })
        });
        json!({
            "version": 6, "organizationId": ORG_ID, "mode": "snapshot", "hasMore": false,
            "nextCursor": format!("cursor-{}", self.changes),
            "currentUser": { "isOrgAdmin": true },
            "lanes": {
                "directory": {
                    "organizationId": ORG_ID, "profileDocumentId": null, "users": users,
                },
                "groups": {
                    "organizationId": ORG_ID, "memberGroupId": MEMBER_GRP, "groups": groups,
                },
                "groupMemberships": {
                    "organizationId": ORG_ID, "groups": members, "deletedGroupIds": [],
                },
                "grants": { "organizationId": ORG_ID, "grants": [] },
                "organizationPolicy": {
                    "organizationId": ORG_ID, "currentState": state(ORG_ID),
                },
            },
        })
    }

    /// Answers what the device reads. Returns its result, or the change that it sends.
    fn serve(&mut self, mut next: Value) -> Value {
        while next["activeHttpRequestIds"] != json!([]) {
            let (id, _, url, body) = first_http(&next);
            if url.contains("/policy-commit") || url.contains("/share") {
                (self.sent, self.sent_to) = (id, url);
                return body;
            }
            let is_list = url.contains("/read-model");
            let answer = if url.contains("/auth/user-identity/") {
                self.served_bob().identity(BOB_ID)
            } else if url.contains("/auth/device-states/") {
                let made_up = |keys: &TestKeys| keys.first_device(BOB_ID, 0xe5).0;
                let mut devices = self
                    .posing
                    .as_ref()
                    .map_or_else(|| self.bobs_devices.clone(), made_up);
                if url.contains("afterVersion=1") {
                    devices["links"] = json!([]);
                }
                devices
            } else if is_list {
                self.list()
            } else if body["containerIds"] == json!([FOLDER_ID]) {
                projection_batch(ORG_ID, &[&self.device.folder])
            } else if url.ends_with("/writer-projections/query") {
                served(&create(&[&self.device.container])["metadataProjection"])
            } else {
                let mut ids = [ORG_ID, ADMIN_GRP, MEMBER_GRP, GROUP_ID].into_iter();
                let asked = ids.find(|id| url.contains(&format!("/{id}/policy")));
                let asked = asked.unwrap_or_else(|| panic!("{url}"));
                let mut served = served_policy(&self.server.host, asked);
                let after = url
                    .split(['?', '&'])
                    .find_map(|p| p.strip_prefix("afterVersion="))
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(0);
                let prev = served["previousStates"].as_array().unwrap();
                if after > prev.len() {
                    let Groups { host, state, .. } = &mut self.device;
                    next = deliver_json(
                        host,
                        state,
                        id,
                        400,
                        &json!({ "error": "Invalid principal history cursor" }),
                    );
                    continue;
                }
                served["previousStates"] = Value::Array(prev[after..].to_vec());
                served["historyPage"] = json!({ "afterVersion": after, "nextAfterVersion": null });
                served
            };
            let status = if is_list && self.is_down { 503 } else { 200 };
            let Groups { host, state, .. } = &mut self.device;
            next = deliver_json(host, state, id, status, &answer);
        }
        next["lastWorkflowResult"].clone()
    }

    fn call(&mut self, request: &Value) -> Value {
        let Groups { host, state, .. } = &mut self.device;
        let started = call_ok(host, state, "remoteOrgWorkflow", request);
        self.serve(started)
    }

    /// Alice's device reads the list.
    fn read_list(&mut self) {
        let read = self.call(&json!({
            "operation": "syncReadModel", "organizationId": ORG_ID, "requesterUserId": USER_ID,
        }));
        assert_eq!(read["ok"], true, "{read}");
    }

    fn forget_list(&self) {
        let storage = &mut HostStoragePort::new(&self.device.host);
        purge_org_read_model_projection(storage, ORG_ID).unwrap();
    }

    /// How Alice's device lists Bob.
    fn listed(&self) -> Option<OrgDirectoryUserStatus> {
        let storage = &mut HostStoragePort::new(&self.device.host);
        let users = load_org_directory_users(storage, ORG_ID).unwrap();
        let bob = users.iter().find(|user| user.user_id == BOB_ID);
        bob.map(|user| user.status)
    }

    /// As long as Bob is a member, he may join a group, and the device knows him from then
    /// on. The server does not take the change.
    fn meet_bob(&mut self) {
        let commit = self.add_bob(GROUP_ID);
        assert_eq!(members(&commit, "groupPolicy"), [BOB_ID]);
        let refusal = json!({ "error": "not now", "code": "forbidden" });
        let Groups { host, state, .. } = &mut self.device;
        let refused = deliver_json(host, state, self.sent, 403, &refusal);
        let outcome = &refused["lastWorkflowResult"]["data"]["outcome"];
        assert_eq!(outcome, "initial_refusal", "{refused}");
        let known = get_effective_user_identity_pin(
            &mut HostStoragePort::new(host),
            API,
            Some(ORG_ID),
            BOB_ID,
        );
        assert!(known.unwrap().is_some());
    }

    /// Loads the newest policies.
    fn load_policies(&mut self) {
        for id in [ADMIN_GRP, GROUP_ID, MEMBER_GRP] {
            let server = &self.server.host;
            let read = load_history(&mut self.device, server, id);
            assert_eq!(read["ok"], true, "{read}");
        }
        assert_eq!(newest(&self.device, ORG_ID), newest(&self.server, ORG_ID));
    }

    /// Asks to add Bob to `group`.
    fn add_bob(&mut self, group: &str) -> Value {
        self.join(if group == MEMBER_GRP { MEMBERS } else { CUSTOM })
    }

    /// The device sends no commit that adds Bob to `group`. It says that the members
    /// have changed, and lists him as the server does.
    fn assert_refused(&mut self, group: &str) {
        let answer = self.add_bob(group);
        let data = &answer["data"];
        assert_eq!(data["outcome"], "initial_refusal", "{group}: {answer}");
        let error = data["error"].as_str().unwrap();
        assert!(error.contains("members have changed"), "{error}");
        let listed = self.listed().map(OrgDirectoryUserStatus::as_str);
        assert_eq!(listed, self.status, "{group}");
    }
}

fn newest(groups: &Groups, id: &str) -> String {
    let served = served_policy(&groups.host, id);
    let hash = served["currentState"]["stateHash"].as_str();
    hash.unwrap().to_owned()
}

/// Whom a policy in `commit` lists.
fn members(commit: &Value, policy: &str) -> Vec<String> {
    let listed = commit[policy]["projection"].as_array();
    let listed = listed.unwrap_or_else(|| panic!("no {policy}: {commit}"));
    let ids = listed.iter().map(|it| it["userId"].as_str().unwrap());
    ids.map(str::to_owned).collect()
}

/// The members do not vouch for him any more, whether or not Alice has read their list since.
#[test]
fn a_removed_member_does_not_come_back() {
    for (group, has_read) in [(GROUP_ID, false), (MEMBER_GRP, false), (MEMBER_GRP, true)] {
        let mut installs = Installs::new(Some("active"));
        installs.meet_bob();
        installs.remove_bob();
        if has_read {
            installs.read_list();
        }
        let answer = installs.add_bob(group);
        assert_eq!(answer["data"], json!({ "status": "unvouched" }), "{group}");
    }
}

/// An identity link says who Bob is, and not that he belongs here. Once Alice sees that
/// he was removed, she can add him to the organization, but not by way of a group.
#[test]
fn a_link_brings_a_removed_member_back_only_on_purpose() {
    for group in [GROUP_ID, MEMBER_GRP] {
        let mut installs = Installs::new(Some("active"));
        installs.link_bob();
        installs.meet_bob();
        installs.remove_bob();
        installs.assert_refused(group);

        installs.assert_refused(GROUP_ID);
        let commit = installs.add_bob(MEMBER_GRP);
        assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
    }
}

/// The page saw Bob as a member, and a sync stores that he is gone before it commits.
#[test]
fn a_sync_before_the_commit_does_not_bring_a_removed_member_back() {
    let mut installs = Installs::new(Some("active"));
    installs.link_bob();
    installs.remove_bob();
    installs.read_list();
    installs.assert_refused(GROUP_ID);
}

/// Bob came and went since Alice's device last read the list, or it has none. She may
/// not know that he was removed, so she is told before she can add him.
#[test]
fn a_member_who_left_unnoticed_is_not_taken_for_somebody_new() {
    for (group, has_list) in [(GROUP_ID, true), (MEMBER_GRP, true), (MEMBER_GRP, false)] {
        let mut installs = Installs::new(None);
        installs.link_bob();
        installs.join_bob();
        installs.remove_bob();
        if !has_list {
            installs.forget_list();
        }
        installs.assert_refused(group);
        let commit = installs.add_bob(MEMBER_GRP);
        assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
    }
}

#[test]
fn somebody_new_is_enrolled_with_their_group() {
    for has_list in [true, false] {
        let mut installs = Installs::new(None);
        installs.link_bob();
        if !has_list {
            installs.forget_list();
        }
        let commit = installs.add_bob(GROUP_ID);
        assert_eq!(members(&commit, "memberPolicy"), [BOB_ID, USER_ID]);
        assert_eq!(members(&commit, "groupPolicy"), [BOB_ID]);
    }
}

/// Without the newest list, Alice still sees Bob as a member. So she stays refused.
#[test]
fn a_refusal_stands_until_the_list_is_read() {
    let mut installs = Installs::new(Some("active"));
    installs.link_bob();
    installs.remove_bob();
    installs.is_down = true;
    for _ in 0..2 {
        let failed = installs.add_bob(MEMBER_GRP);
        assert_eq!(failed["ok"], false, "{failed}");
        assert_eq!(installs.listed(), Some(OrgDirectoryUserStatus::Active));
    }
    installs.is_down = false;
    installs.assert_refused(MEMBER_GRP);
    let commit = installs.add_bob(MEMBER_GRP);
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
}

/// The commit that enrolled Bob stands, but its answer was lost. When it is sent again,
/// the list has him as a member already.
#[test]
fn an_enrolment_without_an_answer_is_sent_again() {
    let mut installs = Installs::new(None);
    installs.link_bob();
    let commit = installs.add_bob(GROUP_ID);
    let lost = json!({ "error": "unavailable" });
    let Groups { host, state, .. } = &mut installs.device;
    let unknown = deliver_json(host, state, installs.sent, 503, &lost);
    let outcome = &unknown["lastWorkflowResult"]["data"]["outcome"];
    assert_eq!(outcome, "outcome_unknown", "{unknown}");
    for policy in ["memberPolicy", "groupPolicy", "organizationPolicy"] {
        cache_policy(&installs.server.host, &commit[policy]);
    }
    installs.status = Some("active");
    installs.changes += 1;
    installs.read_list();
    assert_eq!(installs.listed(), Some(OrgDirectoryUserStatus::Active));

    let key = encode_canonical_base64(&installs.device.fx.alice.verify_key);
    let recover = json!({ "signingPublicKeyBase64": key });
    let again = installs.device.ask("policyJournalRecover", &recover);
    assert_eq!(first_http(&again).3, commit);
}
