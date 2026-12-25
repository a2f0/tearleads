//! What a device knows right after a start, before anything has synced: the policies
//! that it has verified and stored, and the group keys that they open.

use std::collections::HashMap;

use tearleads_proto::engine::v1::{
    OpenGroupNameRequest, OpenGroupNameResponse, SyncCallerUnwrapKeys,
};
use tearleads_proto::v1::ErrorCode;

use super::*;
use crate::commands_remote_org_group_keys::open_missing_group_keys;
use crate::commands_remote_org_policy_persist::persist_committed_policy_bundles;
use crate::tests_child_projection_fixtures::{Reader, build_shared_container_fixture};
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_sync_unwrap::sync_rpc;
use crate::tests_remote_auth_ops::start_app;

#[path = "tests_group_names_read.rs"]
mod names_read;
#[path = "tests_remote_org_removed_members.rs"]
mod removed_members;
#[path = "tests_remote_org_group_restored.rs"]
mod restored_policies;
#[path = "tests_remote_org_group_started_over.rs"]
mod started_over;

/// The app of `user_id`, which has just started on what `host` has stored.
fn started(host: NativeCallbackHost, user_id: &str) -> ProtoHarness {
    let state = start_app(&host, user_id, true);
    ProtoHarness { host, state }
}

/// Another device, which has stored what it read of the organization from `server`.
fn downloaded(server: &Groups) -> Groups {
    with_groups(server, &[ADMIN_GRP, MEMBER_GRP, GROUP_ID])
}

/// Another device, which has read only `groups` and the organization from `server`.
pub(super) fn with_groups(server: &Groups, groups: &[&str]) -> Groups {
    let mut device = Groups::new();
    (device.host, device.state) = setup_sync(true);
    let nobody = gen_keys(0xb1);
    for group in groups {
        let read = load_history(&mut device, &server.host, &nobody, group, &Value::Null);
        assert_eq!(read["ok"], true, "{read}");
    }
    device
}

/// Reads the group's history as the page does, which must not need a request, and
/// returns the request for the name in it.
fn read_group(app: &mut ProtoHarness, alice: &TestKeys, folder: &Value) -> OpenGroupNameRequest {
    for group in [ADMIN_GRP, MEMBER_GRP, GROUP_ID] {
        let mut storage = HostStoragePort::new(&app.host);
        let held = get_current_principal_policy_bundle(&mut storage, "group", group);
        let envelopes = held.unwrap().unwrap().current_member_envelopes_json;
        assert!(envelopes.starts_with('['), "not as the engine writes it");
    }
    let listed = served_policy(&app.host, GROUP_ID)["currentState"]["stateHash"].clone();
    let history = json!({
        "operation": "loadPolicyHistory",
        "organizationId": ORG_ID,
        "principalType": "group",
        "principalId": GROUP_ID,
        "pinnedStateHash": listed,
        "signers": [{
            "userId": USER_ID,
            "signingPublicKeyBase64": encode_canonical_base64(&alice.verify_key),
        }],
    });
    let read = call_ok(&app.host, &mut app.state, "remoteOrgWorkflow", &history);
    assert_eq!(read["activeHttpRequestIds"], json!([]), "{read}");
    assert_eq!(read["lastWorkflowResult"]["ok"], true, "{read}");
    OpenGroupNameRequest {
        organization_id: ORG_ID.to_owned(),
        group_id: GROUP_ID.to_owned(),
        state_hash: listed.as_str().unwrap().to_owned(),
        projection_json: Some(folder.to_string()),
        caller_keys: None,
    }
}

/// The page has no key to send here: the device that Alice enrolled holds hers. It
/// made the group itself, or it has read it from the server.
#[test]
fn a_founder_with_a_device_key_reads_a_group_name_after_a_restart() {
    let mut groups = Groups::live();
    let (author, phone) = groups.enrol_phone();
    let mut change = create(&[&groups.folder]);
    let folder = change["metadataProjection"].clone();
    change["author"] = author;
    let created = groups.commit("createGroup", &change);
    let state = &created.body["initialGroupPolicy"]["state"];
    assert_eq!(state["signerDeviceId"], phone);

    let mut server = Groups::new();
    let _ = server.create();
    let elsewhere = create(&[&server.folder])["metadataProjection"].clone();
    let other = downloaded(&server);
    let _ = other.enrol_phone();
    for (device, folder) in [(groups, folder), (other, elsewhere)] {
        let mut app = started(device.host, USER_ID);
        let request = read_group(&mut app, &device.fx.alice, &folder);
        let opened = app.call::<_, OpenGroupNameResponse>(&sync_rpc("OpenGroupName"), &request);
        assert_eq!(opened.unwrap().name, "Family Care");
    }
}

/// Bob is in Members alone, so Admins' key is none of his.
#[test]
fn an_ordinary_member_reads_a_group_name_after_a_restart() {
    let mut groups = Groups::new();
    let _ = groups.create();
    let mut join = add_bob();
    join["groupId"] = json!(MEMBER_GRP);
    let _ = groups.commit("addUserToGroup", &join);
    let folder = create(&[&groups.folder])["metadataProjection"].clone();

    let mut app = started(downloaded(&groups).host, BOB_ID);
    let mut request = read_group(&mut app, &groups.fx.alice, &folder);
    request.caller_keys = Some(keys_of_bob(&groups));
    let rpc = sync_rpc("OpenGroupName");
    let opened = app.call::<_, OpenGroupNameResponse>(&rpc, &request);
    assert_eq!(opened.unwrap().name, "Family Care");

    // Somebody who is in neither group does not read it.
    request.caller_keys = None;
    let refused = app.expect_err_message(&rpc, &request, ErrorCode::Internal);
    let message = refused.unwrap();
    assert!(message.contains("KEK target unreachable"), "{message}");
}

fn keys_of_bob(groups: &Groups) -> SyncCallerUnwrapKeys {
    let keys = &groups.fx.bob;
    let fingerprint = hex_lower(&sha256_bytes(&keys.encap_key));
    SyncCallerUnwrapKeys {
        user_secret_keys_by_fingerprint: HashMap::from([(fingerprint, keys.decap_key.clone())]),
        group_secret_keys_by_epoch_id: HashMap::new(),
    }
}

/// The app was closed after it had stored one of the two, or after a sync that noted
/// the organization's newest state without storing it. Then the stored group does not
/// count, though nobody is at fault. The page must learn that a key is missing, and
/// not that the name cannot be read, and its next read of Members brings the name.
#[test]
fn a_name_waits_while_the_stored_group_and_organization_differ() {
    let mut server = Groups::new();
    let _ = server.create();
    let folder = create(&[&server.folder])["metadataProjection"].clone();
    let parts = ["groupPolicy", "organizationPolicy", "checkpoint"];
    let devices = parts.map(|part| (part, downloaded(&server)));
    let mut join = add_bob();
    join["groupId"] = json!(MEMBER_GRP);
    let joined = server.commit("addUserToGroup", &join).body;
    let listed = &served_policy(&server.host, GROUP_ID)["currentState"]["stateHash"];
    let request = OpenGroupNameRequest {
        organization_id: ORG_ID.to_owned(),
        group_id: GROUP_ID.to_owned(),
        state_hash: listed.as_str().unwrap().to_owned(),
        projection_json: Some(folder.to_string()),
        caller_keys: Some(keys_of_bob(&server)),
    };

    for (part, mut device) in devices {
        let mut storage = HostStoragePort::new(&device.host);
        if part == "checkpoint" {
            let head = compute_authored_policy_head(&joined["organizationPolicy"]).unwrap();
            let version = i64::try_from(head.version).unwrap();
            let _ = advance_principal_policy_checkpoint(
                &mut storage,
                "organization",
                ORG_ID,
                ORG_ID,
                version,
                &head.state_hash,
                NOW_ISO,
            )
            .unwrap();
        } else {
            let commit = json!({ part: joined[part] });
            let receipts = receipts_for(&commit);
            let _ =
                persist_committed_policy_bundles(&mut storage, ORG_ID, &commit, &receipts, NOW_ISO);
        }

        let mut app = started(device.host, BOB_ID);
        let rpc = sync_rpc("OpenGroupName");
        let refused = app.expect_err_message(&rpc, &request, ErrorCode::Internal);
        let message = refused.unwrap();
        assert!(
            message.contains("KEK target unreachable"),
            "{part}: {message}"
        );
        assert!(
            !message.contains("group_name_unreadable"),
            "{part}: {message}"
        );

        (device.host, device.state) = (app.host, app.state);
        let nobody = gen_keys(0xb1);
        let read = load_history(&mut device, &server.host, &nobody, MEMBER_GRP, &Value::Null);
        assert_eq!(read["ok"], true, "{part}: {read}");
        let mut app = started(device.host, BOB_ID);
        let opened = app.call::<_, OpenGroupNameResponse>(&rpc, &request);
        assert_eq!(opened.unwrap().name, "Family Care", "{part}");
    }
}

/// Alice reaches both folders through Admins alone. One is her own, and its first
/// state is valid only because Admins has her. Bob made the other, below a folder of
/// hers. Sharing one with a person or a group must not fail until the first sync.
#[test]
fn a_folder_that_only_admins_open_is_shared_after_a_restart() {
    let mut groups = Groups::live();
    let _ = groups.create();
    let [admins, team] = [ADMIN_GRP, GROUP_ID].map(|id| cached_group(&groups.host, id));
    let mut bob = live_actor(&groups.fx.bob, ORG_ID);
    BOB_ID.clone_into(&mut bob.author.signer_user_id);
    BOB_ID.clone_into(&mut bob.target.user_id);
    let alice = live_actor(&groups.fx.alice, ORG_ID);
    let by_admins = Reader::Group(&admins, "admin");
    let and_bob = [Reader::Admin(&bob.target), by_admins];
    let rng = &mut HostRng::new(&groups.host);
    let mut build = |id, parent, author, readers: &[Reader<'_>]| {
        build_shared_container_fixture(rng, ORG_ID, id, parent, None, author, readers)
    };
    let own = build(CONTAINER_ID, None, &alice.author, &[by_admins]);
    let above_id = "abababab-abab-4bab-8bab-abababababab";
    let above = build(above_id, None, &alice.author, &and_bob);
    let parent = Some((above_id, &above));
    let bobs = build(CONTAINER_ID, parent, &bob.author, &and_bob);
    let folders = [vec![&own], vec![&above, &bobs]];
    let folders = folders.map(|path| create(&path)["metadataProjection"].clone());
    let with_team = json!({
        "recipient": { "kind": "group", "principalId": GROUP_ID, "accessLevel": "read" },
        "groupPolicies": [{
            "principalId": team.principal_id,
            "version": team.version,
            "keyEpoch": team.key_epoch,
            "stateHash": team.state_hash,
            "keyFingerprint": team.key_fingerprint,
            "encapsulationPublicKeyBase64": team.encapsulation_public_key_b64,
            "memberUserIds": team.member_user_ids,
        }],
    });
    let with_bob =
        json!({ "recipient": { "kind": "user", "userId": BOB_ID, "accessLevel": "read" } });
    let signers = [(USER_ID, &alice), (BOB_ID, &bob)].map(|(user_id, actor)| {
        json!({
            "userId": user_id,
            "deviceId": actor.author.signer_device_id,
            "keyFingerprint": actor.signer_fp,
            "publicKeyBase64": encode_canonical_base64(&actor.author.signer_public_key),
        })
    });

    let mut other = downloaded(&groups);
    let server = downloaded(&groups).host;
    for device in [&mut groups, &mut other] {
        pin_identity(&device.host, USER_ID, &device.fx.alice);
        pin_identity(&device.host, BOB_ID, &device.fx.bob);
        for folder in &folders {
            for mut share in [with_bob.clone(), with_team.clone()] {
                share["signerPublicKeys"] = json!(signers);
                device.state = start_app(&device.host, USER_ID, true);
                device.install_credentials();
                let mut asked = device.ask_container("share", folder, &share);
                // The folder names policies that this device may have to read first.
                while !first_http(&asked).2.ends_with("/share") {
                    let before = asked["activeHttpRequestIds"].clone();
                    asked = device.serve_policies(&server, asked).0;
                    asked = device.serve_bob_and(folder, asked);
                    assert_ne!(asked["activeHttpRequestIds"], before, "{asked}");
                }
                assert_eq!(first_http(&asked).1, "POST");
            }
        }
    }
}

/// Earlier versions stored policies that nobody in the organization had signed.
#[test]
fn a_stored_group_counts_only_if_the_organization_names_its_state() {
    let mut groups = Groups::live();
    let _ = groups.create();
    let actor = live_actor(&groups.fx.alice, ORG_ID);
    let folder = groups.shared_with(&cached_group(&groups.host, MEMBER_GRP), &actor);
    let stored = |groups: &Groups, organization_id: &str| {
        let mut keys = CallerUnwrapKeys {
            user_secret_keys_by_fingerprint: StringMap::from([(
                actor.target.key_fingerprint.clone(),
                actor.kem_sk.clone(),
            )]),
            group_secret_keys_by_epoch_id: StringMap::new(),
        };
        let mut storage = HostStoragePort::new(&groups.host);
        let named = open_missing_group_keys(&mut storage, organization_id, &folder, &mut keys);
        let is_opened = !keys.group_secret_keys_by_epoch_id.is_empty();
        (is_opened, named.get(MEMBER_GRP).map(|it| it.version))
    };
    assert_eq!(stored(&groups, ORG_ID), (true, Some(1)));
    assert_eq!(stored(&groups, BOB_ID), (false, None));

    // A state that the organization's policy, as this device has it, does not name.
    let mut join = add_bob();
    join["groupId"] = json!(MEMBER_GRP);
    let (_, _, _, joined) = first_http(&groups.ask("addUserToGroup", &join));
    cache_policy(&groups.host, &joined["groupPolicy"]);
    assert_eq!(stored(&groups, ORG_ID), (false, None));
}

/// What the server answers when it has stored every policy in `commit`.
fn receipts_for(commit: &Value) -> Value {
    let mut receipts = json!({});
    for name in ["memberPolicy", "groupPolicy", "organizationPolicy"] {
        if commit[name].is_object() {
            receipts[name] = receipt(&commit[name]);
        }
    }
    if commit["initialGroupPolicy"].is_object() {
        let head = head_json(&commit["initialGroupPolicy"]);
        receipts["group"] = json!({ "currentState": { "stateHash": head["stateHash"] } });
    }
    receipts
}

/// The state of the group and of the organization that `host` has stored.
fn stored(host: &NativeCallbackHost) -> [Option<String>; 2] {
    [("group", GROUP_ID), ("organization", ORG_ID)].map(|(kind, id)| {
        let mut storage = HostStoragePort::new(host);
        let held = get_current_principal_policy_bundle(&mut storage, kind, id);
        held.unwrap().map(|held| held.state_hash)
    })
}

fn signed(commit: &Value) -> [Option<String>; 2] {
    ["initialGroupPolicy", "organizationPolicy"].map(|name| {
        head_json(&commit[name])["stateHash"]
            .as_str()
            .map(str::to_owned)
    })
}

/// The device knows what it has just signed, so the page's next read is free.
#[test]
fn a_commit_is_read_again_without_a_request() {
    let mut groups = Groups::live();
    let created = groups.create();
    assert_eq!(stored(&groups.host), signed(&created.body));
    let folder = create(&[&groups.folder])["metadataProjection"].clone();
    let mut app = ProtoHarness {
        host: groups.host,
        state: groups.state,
    };
    let _ = read_group(&mut app, &groups.fx.alice, &folder);
}

/// Whatever part of a commit the server answers differently, none of it counts.
#[test]
fn a_commit_is_stored_only_as_the_server_acknowledged_it() {
    let created = Groups::new().create().body;
    let receipts = receipts_for(&created);
    let other = json!("e".repeat(64));
    for (path, is_stored) in [
        ("", true),
        ("/group/currentState/stateHash", false),
        ("/organizationPolicy/head/stateHash", false),
    ] {
        let device = Groups::new();
        let before = stored(&device.host);
        let mut answer = receipts.clone();
        if !is_stored {
            *answer.pointer_mut(path).unwrap() = other.clone();
        }
        let mut storage = HostStoragePort::new(&device.host);
        let groups =
            persist_committed_policy_bundles(&mut storage, ORG_ID, &created, &answer, NOW_ISO);
        let expected = if is_stored { signed(&created) } else { before };
        assert_eq!(stored(&device.host), expected, "{path}");
        assert_eq!(groups.len(), usize::from(is_stored), "{path}");
    }
}

/// The organization's policy names the states of its groups. Stored without one of
/// them, it would make an older state of that group look like the newest.
#[test]
fn the_directory_is_not_stored_without_its_group() {
    let mut groups = Groups::new();
    let created = groups.create().body;
    let mut added = groups.commit("addUserToGroup", &add_bob()).body;
    let removed = groups.commit("removeUserFromGroup", &json!({ "userId": BOB_ID }));

    let device = Groups::new();
    let keep = |commit: &Value| {
        let receipts = receipts_for(commit);
        let mut storage = HostStoragePort::new(&device.host);
        persist_committed_policy_bundles(&mut storage, ORG_ID, commit, &receipts, NOW_ISO).len()
    };
    assert_eq!(keep(&created), 1);
    // The state of the group that the removal builds on does not reach this device.
    for group in ["memberPolicy", "groupPolicy"] {
        added[group] = Value::Null;
    }
    assert_eq!(keep(&added), 0);
    let before = stored(&device.host);
    assert_eq!(keep(&removed.body), 0);
    assert_eq!(stored(&device.host), before);
}
