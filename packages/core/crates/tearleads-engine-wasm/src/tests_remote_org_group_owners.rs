//! A group belongs to the one organization that this device verified it for.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::principal_policy::PrincipalPolicyBundle;
use tearleads_engine::admin::policy_mutations::{
    AddGroupMemberInput, CurrentPrincipalPolicySnapshot, GroupPolicyUpdateContext,
    build_add_group_member_policy,
};

use super::super::names::cached_group;
use super::*;

#[path = "tests_remote_org_group_missing.rs"]
mod missing;
#[path = "tests_remote_org_group_restart.rs"]
mod restart;

const EVE_ID: &str = "88888888-8888-4888-8888-888888888888";
/// A group of Eve's, which the server lists as Admins.
const FOREIGN: &str = "66666666-6666-4666-8666-666666666666";

/// What the server sends of Members and of `FOREIGN`, once it has appended a
/// state to Members that Eve signed as the admin of `FOREIGN`.
fn forged_policies(groups: &Groups, eve: &TestKeys) -> NativeCallbackHost {
    let (server, _) = setup_sync(true);
    let fx = &groups.fx;
    for policy in [&fx.admins, &fx.directory, &fx.members.request_json] {
        cache_policy(&server, policy);
    }
    fx.alice.verify_as(&server, USER_ID);
    eve.verify_as(&server, EVE_ID);
    let mut storage = HostStoragePort::new(&server);
    let signer = PrincipalSigner {
        user_id: EVE_ID,
        device_id: "root",
        signing_public_key: &eve.verify_key,
        signing_secret_key: &eve.sign_key,
        checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
    };
    let (eve_entry, eve_target) = eve.group_member(EVE_ID, "admin");
    let foreign = build_initial_group_policy(
        &mut HostRng::new(&groups.host),
        &signer,
        &InitialGroupPolicyInput {
            group_id: FOREIGN,
            payload_ciphertext: "ct-sys",
            initial_projection: std::slice::from_ref(&eve_entry),
            initial_member_targets: std::slice::from_ref(&eve_target),
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let members = &fx.members.request_json;
    let (alice_entry, alice_target) = fx.alice.group_member(USER_ID, "admin");
    let members = CurrentPrincipalPolicySnapshot {
        head: fx.members.head.clone(),
        encapsulation_public_key: text(&members["state"]["encapsulationPublicKey"]),
        payload_ciphertext: text(&members["encryptedPayload"]["ciphertext"]),
        projection: vec![alice_entry],
        grants: Vec::new(),
        member_envelopes: Vec::new(),
    };
    let forged = build_add_group_member_policy(
        &mut HostRng::new(&groups.host),
        &signer,
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &members,
                external_authority: Some(&foreign.head),
                signed_at: NOW_ISO,
                container_mutations: None,
            },
            target_member: &eve_entry,
            target_encryption: &eve_target,
            current_member_targets: &[alice_target],
            signer_encryption_secret_key: None,
        },
    )
    .unwrap();
    cache_policy(&server, &foreign.request_json);
    cache_policy(&server, &forged.request_json);
    server
}

/// Loads a group's history as the page does, at the state that `server` lists.
fn load_history(
    groups: &mut Groups,
    server: &NativeCallbackHost,
    eve: &TestKeys,
    group_id: &str,
    authority: &Value,
) -> Value {
    let signers = [(USER_ID, &groups.fx.alice), (EVE_ID, eve)].map(|(user_id, keys)| {
        json!({
            "userId": user_id,
            "signingPublicKeyBase64": encode_canonical_base64(&keys.verify_key),
        })
    });
    let listed = served_policy(server, group_id)["currentState"]["stateHash"].clone();
    let request = json!({
        "operation": "loadPolicyHistory",
        "organizationId": ORG_ID,
        "principalType": "group",
        "principalId": group_id,
        "pinnedStateHash": listed,
        "signers": signers,
        "externalAuthority": authority,
    });
    let Groups { host, state, .. } = groups;
    let mut next = call_ok(host, state, "remoteOrgWorkflow", &request);
    while next["activeHttpRequestIds"] != json!([]) {
        let (id, _, url, _) = first_http(&next);
        let asked = [ORG_ID, ADMIN_GRP, MEMBER_GRP, GROUP_ID, FOREIGN];
        let asked = asked
            .into_iter()
            .find(|id| url.contains(&format!("/{id}/policy")));
        let answer = served_policy(server, asked.unwrap_or_else(|| panic!("{url}")));
        next = deliver_json(host, state, id, 200, &answer);
    }
    next["lastWorkflowResult"].clone()
}

#[test]
fn a_group_that_the_page_loads_brings_the_sync_no_state_from_outside() {
    let eve = gen_keys(0xa1);
    let mut groups = Groups::live();
    let server = forged_policies(&groups, &eve);

    let admins = load_history(&mut groups, &server, &eve, FOREIGN, &Value::Null);
    let authority = &admins["data"]["externalAuthority"];
    let members = load_history(&mut groups, &server, &eve, MEMBER_GRP, authority);

    let sync = groups.state.sync.as_ref().unwrap();
    let known = sync.executor.as_ref().unwrap().group_policies();
    let version = known.get(MEMBER_GRP).map(|policy| policy.version);
    assert_ne!(version, Some(2), "the sync has the forged state; {members}");
    assert_eq!(members["ok"], false, "{members}");
}

/// The device has verified `bundle` as the newest state of its group.
fn accept(host: &NativeCallbackHost, bundle: &PrincipalPolicyBundle, version: i64) {
    let storage = &mut HostStoragePort::new(host);
    let saved = save_current_principal_policy_bundle(storage, bundle, version, None, None, &[]);
    assert!(saved.unwrap());
    let (id, hash) = (&bundle.principal_id, &bundle.state_hash);
    let _ =
        advance_principal_policy_checkpoint(storage, "group", id, ORG_ID, version, hash, NOW_ISO)
            .unwrap();
}

/// There is one incident, about a false policy of `group`.
fn assert_reported(host: &NativeCallbackHost, group: &str) {
    let incidents = list_security_incidents(&mut HostStoragePort::new(host), 10).unwrap();
    let [incident] = incidents.as_slice() else {
        panic!("expected one incident: {incidents:?}");
    };
    assert_eq!(incident.operation, "group.accepted");
    assert_eq!(incident.code, "unauthorized");
    assert_eq!(incident.object_id.as_deref(), Some(group));
    assert_eq!(incident.organization_id.as_deref(), Some(ORG_ID));
}

/// An earlier version let the server say which group is Admins, and stored this.
#[test]
fn a_stored_state_from_outside_is_reported_once_for_its_group() {
    let eve = gen_keys(0xa1);
    let mut groups = Groups::live();
    let server = forged_policies(&groups, &eve);
    let forged = &mut HostStoragePort::new(&server);
    let forged = get_current_principal_policy_bundle(forged, "group", MEMBER_GRP);
    let forged = forged.unwrap().unwrap();
    accept(&groups.host, &forged, 2);

    for _ in 0..2 {
        let refused = load_history(&mut groups, &server, &eve, MEMBER_GRP, &Value::Null);
        assert_eq!(refused["ok"], false, "{refused}");
    }
    let sync = groups.state.sync.as_ref().unwrap();
    let known = sync.executor.as_ref().unwrap().group_policies();
    assert!(
        known
            .get(MEMBER_GRP)
            .is_none_or(|policy| policy.version == 1)
    );
    assert_reported(&groups.host, MEMBER_GRP);
}

/// The organization with a group that Alice created, and a server that has it all.
fn with_a_custom_group() -> (Groups, NativeCallbackHost) {
    let mut groups = Groups::live();
    let created = groups.create();
    let (server, _) = setup_sync(true);
    for policy in [
        &groups.fx.admins,
        &groups.fx.members.request_json,
        &groups.fx.directory,
        &created.body["organizationPolicy"],
        &created.body["initialGroupPolicy"],
    ] {
        cache_policy(&server, policy);
    }
    (groups, server)
}

/// Stores the newest state of `group` on `host`, and after it one from outside.
fn accept_from_outside(host: &NativeCallbackHost, server: &NativeCallbackHost, group: &str) {
    let storage = &mut HostStoragePort::new(server);
    let stored = get_current_principal_policy_bundle(storage, "group", group);
    let mut stored = stored.unwrap().unwrap();
    let parse = |raw: &str| serde_json::from_str::<Value>(raw).unwrap();
    let mut state = parse(&stored.current_state_json);
    let mut before = parse(&stored.previous_states_json);
    before.as_array_mut().unwrap().push(json!({
        "state": state,
        "projection": parse(&stored.current_projection_json),
        "grants": parse(&stored.current_grants_json),
    }));
    let version = state["version"].as_i64().unwrap() + 1;
    stored.state_hash = "f".repeat(64);
    state["version"] = json!(version);
    state["stateHash"] = json!(stored.state_hash);
    state["externalAuthority"] = json!({
        "principalType": "group", "principalId": FOREIGN, "version": 1, "keyEpoch": 1,
        "stateHash": "e".repeat(64), "keyFingerprint": "d".repeat(64),
    });
    stored.current_state_json = state.to_string();
    stored.previous_states_json = before.to_string();
    accept(host, &stored, version);
}

/// Each kind of group can have been stored with a state from outside.
#[test]
fn a_false_state_is_found_in_every_group() {
    for group in [ADMIN_GRP, MEMBER_GRP, GROUP_ID] {
        let (mut groups, server) = with_a_custom_group();
        accept_from_outside(&groups.host, &server, group);

        let nobody = gen_keys(0xa1);
        let refused = load_history(&mut groups, &server, &nobody, group, &Value::Null);
        assert_eq!(
            refused["errorCode"], "false_group_policy",
            "{group}: {refused}"
        );
        assert_reported(&groups.host, group);
    }
}

/// The page shows Admins and Members under these names, and any other group only
/// under the name that was signed for it.
#[test]
fn a_loaded_group_has_the_role_that_the_organization_signed() {
    let (mut groups, server) = with_a_custom_group();
    let nobody = gen_keys(0xa1);
    for (group, role) in [
        (ADMIN_GRP, "admins"),
        (MEMBER_GRP, "members"),
        (GROUP_ID, "custom"),
    ] {
        let loaded = load_history(&mut groups, &server, &nobody, group, &Value::Null);
        assert_eq!(loaded["data"]["groupRole"], role, "{}", loaded["error"]);
    }
    let incidents = list_security_incidents(&mut HostStoragePort::new(&groups.host), 10).unwrap();
    assert!(incidents.is_empty(), "{incidents:?}");
}

/// Changes what this device has recorded.
fn record(host: &NativeCallbackHost, sql: &str, values: [&str; 2]) {
    let _ = HostStoragePort::new(host)
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: values.map(|it| SqlValue::Text(it.to_owned())).into(),
        })
        .unwrap();
}

fn record_owner(host: &NativeCallbackHost, organization_id: &str) {
    let sql = "UPDATE principal_policy_checkpoints SET organization_id = ?1 \
               WHERE principal_id = ?2";
    record(host, sql, [organization_id, GROUP_ID]);
}

/// Alice signs in on a new device, opens a folder and shares it with Bob. The
/// answer to the query has nothing about the group that the folder names, so the share
/// reads that first.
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
    let asked = groups.ask_container("share", folder, &with_bob);
    let (next, read) = groups.serve_policies(&elsewhere.server, asked);
    assert!(read.contains(&GROUP_ID.to_owned()), "{read:?}");
    let next = groups.serve_bob_and(folder, next);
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
        record_owner(&shared.groups.host, owner);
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

impl Groups {
    /// Another device has added Bob and Alice to the group, and shared the container
    /// with it. Returns the container as the server answers a request for it.
    fn with_members_and_a_container(&mut self) -> Value {
        let _ = self.create();
        let _ = self.commit("addUserToGroup", &add_bob());
        let add_alice = self.fx.alice.as_new_member(USER_ID);
        let _ = self.commit("addUserToGroup", &add_alice);
        let (id, _, _, body) = first_http(&self.ask_for_grant());
        let refused = json!({ "error": "kept what it was sent", "code": "forbidden" });
        let _ = deliver_json(&self.host, &mut self.state, id, 403, &refused);
        for policy in ["groupPolicy", "organizationPolicy"] {
            cache_policy(&self.host, &body[policy]);
        }
        let directory = compute_authored_policy_head(&body["organizationPolicy"]);
        self.directory_hash = directory.unwrap().state_hash;
        let actor = live_actor(&self.fx.alice, ORG_ID);
        served(&self.shared_with(&cached_group(&self.host, GROUP_ID), &actor))
    }
}

/// When Alice leaves the group, it and its container get a new key each. The group's
/// goes only to the identity that its policy names for Bob, who stays, and the
/// container's only to a group of the organization. Neither check stands in for the
/// other.
#[test]
fn a_removal_checks_the_members_and_the_owner_of_the_group() {
    for (is_member_known, is_owner_known) in [(true, true), (false, true), (true, false)] {
        let mut groups = Groups::new();
        let container = groups.with_members_and_a_container();
        let before = cached_group(&groups.host, GROUP_ID);
        if !is_member_known {
            let another = encode_canonical_base64(&groups.fx.alice.encap_key);
            let sql = "UPDATE trusted_user_identity_pins SET encapsulation_public_key = ?1 \
                       WHERE user_id = ?2";
            record(&groups.host, sql, [&another, BOB_ID]);
        }
        if !is_owner_known {
            record_owner(&groups.host, BOB_ID);
        }

        let mut step = groups.ask("removeUserFromGroup", &json!({ "userId": USER_ID }));
        if is_member_known {
            let (id, _, url, _) = first_http(&step);
            assert!(url.ends_with("/writer-projections/query"), "{url}");
            step = deliver_json(&groups.host, &mut groups.state, id, 200, &container);
        }
        if is_member_known && is_owner_known {
            let (_, _, url, commit) = first_http(&step);
            assert!(url.ends_with("/policy-commit"), "{url}");
            let policy = &commit["groupPolicy"];
            assert_eq!(policy["state"]["keyEpoch"], before.key_epoch + 1);
            let envelopes = policy["memberEnvelopes"].as_array().unwrap();
            let given = envelopes.iter().map(|envelope| &envelope["userId"]);
            assert_eq!(given.collect::<Vec<_>>(), [BOB_ID]);
            let rewritten = policy["containerMutations"].as_array().unwrap();
            assert_eq!(rewritten.len(), 1);
            assert_eq!(rewritten[0]["body"]["eventType"], "container.rekey");
            continue;
        }
        let reason = if is_member_known {
            format!("group {GROUP_ID} was not verified as one of")
        } else {
            format!("the keys held for user {BOB_ID} are not the ones")
        };
        let error = step["lastWorkflowResult"]["error"].as_str().unwrap();
        assert!(error.contains(&reason), "{error}");
        assert_eq!(step["effects"], json!([]), "{step}");
    }
}

/// A group is given a container that another group may open already. Whoever changed
/// that one changed the organization's policy as well, which this commit follows. So
/// the engine reads both, and the page asks once more.
#[test]
fn a_group_change_refused_over_another_group_is_sent_again_with_its_newer_state() {
    for enrolled in [false, true] {
        grant_refused_over_another_group(enrolled);
    }
}

fn grant_refused_over_another_group(enrolled: bool) {
    let mut shared = Shared::new();
    let folders = [served(&shared.projection), served(&shared.renewed)];
    let mut grant = json!({
        "groupId": MEMBER_GRP, "containerId": CONTAINER_ID, "accessLevel": "read",
    });
    let mut signer = "root".to_owned();
    if enrolled {
        (grant["author"], signer) = shared.groups.enrol_phone();
    }
    let mut step = shared.groups.ask("setGrant", &grant);
    for (version, container) in (1..).zip(&folders) {
        step = shared.serve(container, &step);
        let (id, _, url, commit) = first_http(&step);
        assert!(
            url.ends_with(&format!("{MEMBER_GRP}/policy-commit")),
            "{url}"
        );
        let refs = &commit["groupPolicy"]["containerMutations"][0]["principalPolicyRefs"];
        let cited = refs
            .as_array()
            .unwrap()
            .iter()
            .find(|head| head["principalId"] == GROUP_ID);
        assert_eq!(cited.unwrap()["version"], version, "{refs}");
        let state = &commit["groupPolicy"]["state"];
        assert_eq!(state["signerDeviceId"], signer, "{state}");
        if version == 1 {
            let refused = shared.refuse(id);
            let error = refused["lastWorkflowResult"]["error"].as_str().unwrap();
            assert!(error.ends_with(&format!("{ORG_ID} is stale")), "{error}");
            let Shared { groups, server, .. } = &mut shared;
            let nobody = gen_keys(0xa1);
            for group in [GROUP_ID, MEMBER_GRP] {
                let read = load_history(groups, server, &nobody, group, &Value::Null);
                assert_eq!(read["ok"], true, "{read}");
            }
            let newer = &served_policy(server, ORG_ID)["currentState"]["stateHash"];
            newer
                .as_str()
                .unwrap()
                .clone_into(&mut groups.directory_hash);
            step = groups.ask("setGrant", &grant);
        }
    }
}
