//! A folder is shared again with Bob, who has removed a device since. The page has read his
//! new key, and the live executor has not.

use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_engine::sync::mutations::{ContainerShareRecipient, UserEncryptionTarget};

use super::*;
use crate::tests_remote_mutations_fixtures::build_share_ack;

#[path = "tests_remote_org_shared_again_devices.rs"]
mod devices;

/// The folder of `groups`, shared with Bob at `access_level` before he removed the device.
fn shared_with_bob(groups: &Groups, access_level: &str) -> Value {
    shared_with(groups, BOB_ID, access_level)
}

/// The folder of `groups`, shared with `user_id`, who has Bob's key.
fn shared_with(groups: &Groups, user_id: &str, access_level: &str) -> Value {
    let folder = create(&[&groups.container])["metadataProjection"].clone();
    let target = UserEncryptionTarget {
        user_id: user_id.to_owned(),
        ..live_actor(&groups.fx.bob, ORG_ID).target
    };
    let recipient = ContainerShareRecipient::User {
        target: &target,
        access_level,
    };
    let alice = live_actor(&groups.fx.alice, ORG_ID);
    groups.share(&folder, &recipient, &StringMap::new(), &alice)
}

/// Asks for `folder` to be shared with Bob, whose newer key the page has read.
fn share_again(groups: &mut Groups, folder: &Value, access_level: &str) -> Value {
    let bobs_newer_keys = gen_keys(0x92);
    // Reading them recorded which state of his devices is the newest.
    groups.follow_devices(BOB_ID, &groups.fx.bob, &bobs_newer_keys.device_hash);
    ask_to_share(groups, folder, (BOB_ID, &bobs_newer_keys), access_level)
}

/// The page asks for `folder` to be shared with the second key of a user.
fn ask_to_share(
    groups: &mut Groups,
    folder: &Value,
    (user_id, newer_keys): (&str, &TestKeys),
    access_level: &str,
) -> Value {
    let mut newer = target_json(user_id, newer_keys);
    newer["userKeyEpoch"] = json!(2);
    let change = json!({
        "recipient": { "kind": "user", "userId": user_id, "accessLevel": access_level },
        "userTargets": [target_json(USER_ID, &groups.fx.alice), newer],
    });
    groups.ask_container("share", folder, &change)
}

/// Shares the folder again. It has to get a new key first, so the engine asks who Bob is now,
/// and the server answers with an error. Returns the folder and what the engine does then.
fn share_without_a_key(before: &str, after: &str, status: u16) -> (Groups, Value, Value) {
    let mut groups = Groups::live();
    let folder = shared_with_bob(&groups, before);
    let asked = share_again(&mut groups, &folder, after);
    let (id, method, url, _) = first_http(&asked);
    assert_eq!(method, "GET", "{url}");
    assert!(url.contains(BOB_ID), "{url}");
    let answer = json!({ "error": "not him", "code": "refused" });
    let next = deliver_json(&groups.host, &mut groups.state, id, status, &answer);
    (groups, folder, next)
}

/// The code of each recorded incident, and how often it was seen.
fn incidents(groups: &Groups) -> Vec<(String, i64)> {
    let mut storage = HostStoragePort::new(&groups.host);
    let incidents = list_security_incidents(&mut storage, 10).unwrap();
    let seen = incidents.into_iter();
    seen.map(|it| (it.code, it.occurrence_count)).collect()
}

fn one_rollback() -> Vec<(String, i64)> {
    vec![("rollback".to_owned(), 1)]
}

/// The server denies that Bob exists, whose devices this one has verified. That is not a key
/// that may come later.
#[test]
fn more_access_is_refused_for_a_history_that_was_taken_back() {
    let (groups, _, ended) = share_without_a_key("read", "write", 404);
    let result = &ended["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{ended}");
    assert!(result["errorCode"].is_null(), "{result}");
    let why = result["error"].as_str().unwrap();
    let rolled_back = "rollback detected for user_device_chain";
    assert!(why.contains(rolled_back), "{why}");
    assert_eq!(incidents(&groups), one_rollback());
    // The page shows the folder no longer as one that was checked.
    let effects = ended["effects"].as_array().unwrap();
    let hides_folders = effects.iter().any(|effect| {
        let slices = effect["sliceKeys"].as_array();
        effect["type"] == "invalidateSlices"
            && slices.is_some_and(|slices| slices.contains(&json!("containers")))
    });
    assert!(hides_folders, "{ended}");
}

/// Bob gets less access all the same. The incident is recorded once, before the server is
/// asked for that, so it stays whatever the server answers.
#[test]
fn less_access_goes_on_and_a_history_that_was_taken_back_is_recorded() {
    for status in [200, 409, 503] {
        let (mut groups, folder, next) = share_without_a_key("write", "read", 404);
        assert_eq!(incidents(&groups), one_rollback(), "before {status}");
        answer_less_access(&mut groups, &folder, &next, status);
        assert_eq!(incidents(&groups), one_rollback(), "after {status}");
    }
}

/// Answers with `status` the request in `next`, which shares `folder` for reading only.
fn answer_less_access(groups: &mut Groups, folder: &Value, next: &Value, status: u16) {
    let (id, _, url, body) = first_http(next);
    assert!(url.ends_with("/share"), "{url}");
    assert_eq!(body["body"]["grant"]["accessLevel"], "read");
    let answer = if status == 200 {
        build_share_ack(&body, &folder["path"][0]["state"])
    } else {
        json!({ "error": "not now", "code": "refused" })
    };
    let ended = deliver_json(&groups.host, &mut groups.state, id, status, &answer);
    let result = &ended["lastWorkflowResult"];
    assert_eq!(result["ok"], status == 200, "{ended}");
}

/// A busy server is no reason for an incident, and the app says that a key may come later.
#[test]
fn a_busy_server_refuses_only_more_access() {
    let (groups, _, ended) = share_without_a_key("read", "write", 503);
    let result = &ended["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{ended}");
    assert_eq!(result["errorCode"], "folder_key_not_renewed", "{result}");
    assert!(result["error"].as_str().unwrap().contains("not him"));
    assert_eq!(incidents(&groups), []);

    let (groups, _, next) = share_without_a_key("write", "read", 503);
    let (_, _, url, body) = first_http(&next);
    assert!(url.ends_with("/share"), "{url}");
    assert_eq!(body["body"]["grant"]["accessLevel"], "read");
    assert_eq!(incidents(&groups), []);
}

/// Before live sync has started, the engine cannot give the folder a key. It refuses more
/// access without a request then, and does what it can once live sync has started.
#[test]
fn without_live_sync_a_folder_is_shared_again_only_with_less_access() {
    let mut groups = Groups::new();
    let folder = shared_with_bob(&groups, "write");
    let lowered = share_again(&mut groups, &folder, "read");
    assert!(first_http(&lowered).2.ends_with("/share"), "{lowered}");

    let mut groups = Groups::new();
    let folder = shared_with_bob(&groups, "read");
    let refused = share_again(&mut groups, &folder, "write");
    let sends = |status: &Value| {
        let mut effects = status["effects"].as_array().unwrap().iter();
        effects.any(|effect| effect["type"] == "sendHttp")
    };
    assert!(!sends(&refused), "{refused}");
    let ended = &refused["lastWorkflowResult"];
    assert_eq!(ended["ok"], false, "{refused}");
    assert!(ended["errorCode"].is_null(), "{ended}");
    let why =
        format!("container {CONTAINER_ID} needs a new key before anything is encrypted for it");
    assert_eq!(ended["error"], why);

    groups.sign_in();
    let asked = share_again(&mut groups, &folder, "write");
    let (_, method, url, _) = first_http(&asked);
    assert_eq!(method, "GET", "{url}");
    assert!(url.contains(BOB_ID), "{url}");
}
