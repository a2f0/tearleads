//! What a device knows right after a start, before anything has synced: the policies
//! that it has verified and stored, and the group keys that they open.

use tearleads_engine::admin::group_metadata::{GroupNameFailure, open_group_name};
use tearleads_engine::admin::policy_history_directory::GroupRole;

use super::*;
use crate::documents::tests_child_projection_fixtures::{Reader, build_shared_container_fixture};
use crate::org::commands_remote_org_policy_persist::persist_committed_policy_bundles;
use crate::org::groups::commands_remote_org_group_keys::{
    open_container_keys, open_missing_group_keys,
};

#[path = "tests_group_names_read.rs"]
mod names_read;
#[path = "tests_remote_org_removed_members.rs"]
mod removed_members;
#[path = "tests_remote_org_group_restored.rs"]
mod restored_policies;

/// Another device, which has stored what it read of the organization from `server`.
fn downloaded(server: &Groups) -> Groups {
    with_groups(server, &[ADMIN_GRP, MEMBER_GRP, GROUP_ID])
}

/// Another device, which has read only `groups` and the organization from `server`.
pub(super) fn with_groups(server: &Groups, groups: &[&str]) -> Groups {
    let mut device = Groups::new();
    (device.host, device.state) = setup_sync(true);
    for group in groups {
        let read = load_history(&mut device, &server.host, group);
        assert_eq!(read["ok"], true, "{read}");
    }
    device
}

/// Reads the group's history as the page does, which must not need a request.
fn read_again(device: &mut Groups) {
    for group in [ADMIN_GRP, MEMBER_GRP, GROUP_ID] {
        let mut storage = HostStoragePort::new(&device.host);
        let held = get_current_principal_policy_bundle(&mut storage, "group", group);
        let envelopes = held.unwrap().unwrap().current_member_envelopes_json;
        assert!(envelopes.starts_with('['), "not as the engine writes it");
    }
    let listed = served_policy(&device.host, GROUP_ID)["currentState"]["stateHash"].clone();
    let read = ask_for_history(device, GROUP_ID, &listed);
    assert_eq!(read["activeHttpRequestIds"], json!([]), "{read}");
    let page = &read["lastWorkflowResult"]["data"];
    assert!(page["entries"].is_array(), "{read}");
}

/// Opens the name of the group that `device` has stored, as sync does once it has read
/// `folder`. The app was given `keys`.
fn stored_name(
    device: &Groups,
    folder: &Value,
    keys: CallerUnwrapKeys,
) -> Result<String, GroupNameFailure> {
    let mut storage = HostStoragePort::new(&device.host);
    let held = cached_group(&device.host, GROUP_ID);
    let policy = load_cached_group_policy(&mut storage, GROUP_ID, &held.state_hash).unwrap();
    let config = device.state.sync.as_ref().unwrap().engine.config();
    let role = GroupRole::Custom;
    open_group_name(&PureRustBulkCrypto, &policy, ORG_ID, role, |_| {
        open_container_keys(&mut storage, Some(config), ORG_ID, folder, keys)
    })
}

/// The key of the container was not found.
fn assert_no_key(opened: &Result<String, GroupNameFailure>, case: &str) {
    let Err(GroupNameFailure::Missing(why)) = opened else {
        panic!("{case}: {opened:?}");
    };
    let why = why.to_string();
    assert!(why.contains("KEK target unreachable"), "{case}: {why}");
}

/// The user's own key, as the app gives it.
fn user_keys(keys: &TestKeys) -> CallerUnwrapKeys {
    let actor = live_actor(keys, ORG_ID);
    let key = (actor.target.key_fingerprint, actor.kem_sk);
    CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: StringMap::from([key]),
        group_secret_keys_by_epoch_id: StringMap::new(),
    }
}

/// The app is given no key here: the device that Alice enrolled holds hers. It made the
/// group itself, or it has read it from the server.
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
    let verify_restarted = |mut device: Groups, folder: Value| {
        device.state = start_app(&device.host, USER_ID, true);
        read_again(&mut device);
        let opened = stored_name(&device, &folder, CallerUnwrapKeys::default());
        assert_eq!(opened.unwrap(), "Family Care");
    };
    verify_restarted(groups, folder);
    verify_restarted(other, elsewhere);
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

    let mut device = downloaded(&groups);
    device.state = start_app(&device.host, BOB_ID, true);
    read_again(&mut device);
    let opened = stored_name(&device, &folder, user_keys(&groups.fx.bob));
    assert_eq!(opened.unwrap(), "Family Care");

    // Somebody who is in neither group does not read it.
    let refused = stored_name(&device, &folder, CallerUnwrapKeys::default());
    assert_no_key(&refused, "no keys");
}

/// The app was closed after it had stored one of the two, or after a sync that noted
/// the organization's newest state without storing it. Then the stored group does not
/// count, though nobody is at fault. A key is missing then, which is not to say that the
/// name cannot be read, and the next read of Members brings it.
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

        device.state = start_app(&device.host, BOB_ID, true);
        let refused = stored_name(&device, &folder, user_keys(&server.fx.bob));
        assert_no_key(&refused, part);

        let read = load_history(&mut device, &server.host, MEMBER_GRP);
        assert_eq!(read["ok"], true, "{part}: {read}");
        device.state = start_app(&device.host, BOB_ID, true);
        let opened = stored_name(&device, &folder, user_keys(&server.fx.bob));
        assert_eq!(opened.unwrap(), "Family Care", "{part}");
    }
}

/// Alice reaches both folders through Admins alone. One is her own, and its first
/// state is valid only because Admins has her. Bob made the other, below a folder of
/// hers. Sharing one with a person must not fail until the first sync.
#[test]
fn a_folder_that_only_admins_open_is_shared_after_a_restart() {
    let mut groups = Groups::live();
    let _ = groups.create();
    let admins = cached_group(&groups.host, ADMIN_GRP);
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
    let with_bob = json!({ "subjectId": BOB_ID, "accessLevel": "read" });

    let mut other = downloaded(&groups);
    let server = downloaded(&groups).host;
    for device in [&mut groups, &mut other] {
        pin_identity(&device.host, USER_ID, &device.fx.alice);
        pin_identity(&device.host, BOB_ID, &device.fx.bob);
        for folder in &folders {
            device.state = start_app(&device.host, USER_ID, true);
            device.install_credentials();
            let mut asked = device.ask_container("share", folder, &with_bob);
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

/// Earlier versions stored policies that nobody in the organization had signed.
#[test]
fn a_stored_group_counts_only_if_the_organization_names_its_state() {
    let mut groups = Groups::new();
    let _ = groups.create();
    let actor = live_actor(&groups.fx.alice, ORG_ID);
    let folder = groups.shared_with(&cached_group(&groups.host, MEMBER_GRP), &actor);
    let stored = |groups: &Groups, organization_id: &str| {
        let mut keys = user_keys(&groups.fx.alice);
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
    read_again(&mut groups);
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

/// Local commits append to the Merkle-indexed `principal_history_*` tables and
/// persist each new signed `organization_policy_directories` version atomically.
#[test]
fn local_commits_extend_v2_history_index_and_organization_directories() {
    use tearleads_client::repos::principal_history::{
        get_principal_history_prefix, max_cached_organization_directory_version,
        read_organization_policy_directories_range,
    };
    use tearleads_engine::admin::policy_history::principal_history_scope_id;

    let mut groups = Groups::new();
    let created = groups.create().body;
    let added = groups.commit("addUserToGroup", &add_bob()).body;

    let mut storage = HostStoragePort::new(&groups.host);
    for (kind, id, expected_ver) in [("organization", ORG_ID, 3_i64), ("group", GROUP_ID, 2_i64)] {
        let scope = principal_history_scope_id(kind, id);
        let prefix = get_principal_history_prefix(&mut storage, &scope)
            .unwrap()
            .unwrap_or_else(|| panic!("missing prefix for {scope}"));
        assert_eq!(prefix.version, expected_ver);
        let parsed: Value = serde_json::from_str(&prefix.progress).unwrap();
        assert_eq!(parsed["format"], 2);
        assert_eq!(parsed["version"], expected_ver);
    }
    assert_eq!(
        max_cached_organization_directory_version(&mut storage, ORG_ID).unwrap(),
        Some(3)
    );
    let dirs = read_organization_policy_directories_range(&mut storage, ORG_ID, 1, 10).unwrap();
    let versions: Vec<i64> = dirs.iter().map(|r| r.version).collect();
    assert!(versions.contains(&2), "{versions:?}");
    assert!(versions.contains(&3), "{versions:?}");
    let _ = (created, added);
}
