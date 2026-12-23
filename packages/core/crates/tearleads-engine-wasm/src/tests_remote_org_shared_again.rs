//! A folder is shared again with Bob, who has removed a device since. The page has read his
//! new key, and the live executor has not.

use tearleads_core::canonical::StringMap;
use tearleads_engine::sync::mutations::{ContainerShareRecipient, UserEncryptionTarget};

use super::*;

/// The folder of `groups`, shared with Bob at `access_level` before he removed the device.
fn shared_with_bob(groups: &Groups, access_level: &str) -> Value {
    let folder = create(&[&groups.container])["metadataProjection"].clone();
    let bob = UserEncryptionTarget {
        user_id: BOB_ID.to_owned(),
        ..live_actor(&groups.fx.bob, ORG_ID).target
    };
    let recipient = ContainerShareRecipient::User {
        target: &bob,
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
    let mut newer = target_json(BOB_ID, &bobs_newer_keys);
    newer["userKeyEpoch"] = json!(2);
    let change = json!({
        "recipient": { "kind": "user", "userId": BOB_ID, "accessLevel": access_level },
        "userTargets": [target_json(USER_ID, &groups.fx.alice), newer],
    });
    groups.ask_container("share", folder, &change)
}

/// The folder has to get a new key first, so the engine asks who Bob is now. The server
/// denies that he exists, which the engine does not believe. He may still get less access
/// then, and no more.
#[test]
fn a_folder_that_gets_no_new_key_is_shared_again_only_with_less_access() {
    for (before, after, is_shared) in [("read", "write", false), ("write", "read", true)] {
        let mut groups = Groups::live();
        let folder = shared_with_bob(&groups, before);
        let asked = share_again(&mut groups, &folder, after);
        let (id, method, url, _) = first_http(&asked);
        assert_eq!(method, "GET", "{url}");
        assert!(url.contains(BOB_ID), "{url}");

        let unknown = json!({ "error": "User not found", "code": "user_not_found" });
        let next = deliver_json(&groups.host, &mut groups.state, id, 404, &unknown);
        if is_shared {
            let (_, _, url, body) = first_http(&next);
            assert!(url.ends_with("/share"), "{url}");
            assert_eq!(body["body"]["grant"]["accessLevel"], after);
        } else {
            let ended = &next["lastWorkflowResult"];
            assert_eq!(ended["ok"], false, "{next}");
            assert_eq!(ended["errorCode"], "folder_key_not_renewed", "{ended}");
            let why = ended["error"].as_str().unwrap();
            assert!(
                why.contains("rollback detected for user_device_chain"),
                "{why}"
            );
        }
    }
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
