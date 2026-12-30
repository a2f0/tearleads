//! A folder is shared again with Carol, who has removed a device since. It names the key that
//! the removed device has too, so it needs a new one before she gets more access.

use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::mutations::{ContainerShareRecipient, UserEncryptionTarget};

use super::*;
use crate::auth::tests_remote_org_removed_device::{enroll_and_remove, live_executor};
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID as CAROL_ID,
};
use crate::remote::tests_remote_mutations_fixtures::build_share_ack;

#[path = "tests_remote_org_shared_again_devices.rs"]
mod devices;

/// Carol removed a device on her phone. She has two keys since, and a history with both.
struct Carol {
    server: MockAuthServer,
    root: TestKeys,
    /// Opens the keys that the server holds for her.
    recovery_secret_key: Vec<u8>,
    /// The key that the folder names, with the state of her devices that it came with.
    first: UserEncryptionTarget,
    first_version: i64,
    version: i64,
    /// The state of her devices now.
    newest_hash: String,
}

impl Carol {
    fn new() -> Self {
        let mut server = MockAuthServer::new(CAROL_ID);
        let keys = RootKeys::new();
        let [laptop, phone] = enroll_and_remove(&mut server, &keys);
        let secrets = decode_key_epoch_secrets(&phone.key_epoch_secrets).unwrap();
        assert_eq!(secrets.len(), 2);
        let first = derive_user_encryption_key_pair(&secrets[0]).unwrap();
        let root = keys.to_material();
        Self {
            server,
            root: TestKeys {
                signing_fp: hex_lower(&sha256_bytes(&root.signing_public_key)),
                verify_key: root.signing_public_key,
                recovery_key: root.recovery_public_key,
                ..gen_keys(0x93)
            },
            recovery_secret_key: root.recovery_secret_key.to_vec(),
            first: UserEncryptionTarget {
                user_id: CAROL_ID.to_owned(),
                user_device_state_hash: laptop.chain_state_hash,
                user_key_epoch: 1,
                key_fingerprint: hex_lower(&sha256_bytes(&first.public_key)),
                public_key: first.public_key,
            },
            first_version: laptop.chain_version,
            version: phone.chain_version,
            newest_hash: phone.chain_state_hash,
        }
    }

    /// The folder of `groups`, shared with Carol at `access_level` before she removed the device.
    fn folder(&self, groups: &Groups, access_level: &str) -> Value {
        let folder = create(&[&groups.container])["metadataProjection"].clone();
        let recipient = ContainerShareRecipient::User {
            target: &self.first,
            access_level,
        };
        let alice = live_actor(&groups.fx.alice, ORG_ID);
        groups.share(&folder, &recipient, &StringMap::new(), &alice)
    }

    /// Asks for `folder` to be shared again. Alice knows Carol, and has seen her devices in
    /// the newest state.
    fn share_again(&self, groups: &mut Groups, access_level: &str) -> Value {
        groups.follow_devices_to(self.version, CAROL_ID, &self.root, &self.newest_hash);
        let carol = json!({ "subjectId": CAROL_ID, "accessLevel": access_level });
        groups.ask_access("share", &carol)
    }

    /// Answers what the engine reads about Carol and `folder` from `next` on. Returns its next
    /// request that is about neither, or its result.
    fn answer(&mut self, groups: &mut Groups, folder: &Value, mut next: Value) -> Value {
        while next["activeHttpRequestIds"] != json!([]) {
            let (id, _, url, _) = first_http(&next);
            let answer = if url.contains(&format!("/auth/device-states/{CAROL_ID}")) {
                self.server.handle("GET", &url, &Value::Null).1
            } else if url.ends_with("/writer-projections/query") {
                served(folder)
            } else {
                break;
            };
            next = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
        }
        next
    }

    /// Shares the folder at `before` again at `after`. Returns it, and what [`Self::answer`]
    /// does.
    fn shared_again(&mut self, groups: &mut Groups, before: &str, after: &str) -> (Value, Value) {
        let folder = self.folder(groups, before);
        let asked = self.share_again(groups, after);
        let next = self.answer(groups, &folder, asked);
        (folder, next)
    }
}

/// The code of each recorded incident, whom it is about, and how often it was seen.
fn incidents(groups: &Groups) -> Vec<(String, Option<String>, i64)> {
    let mut storage = HostStoragePort::new(&groups.host);
    let incidents = list_security_incidents(&mut storage, 10).unwrap();
    let seen = incidents.into_iter();
    seen.map(|it| (it.code, it.object_id, it.occurrence_count))
        .collect()
}

/// What `ended` says of a share that was refused.
fn refusal(ended: &Value) -> (&str, &Value) {
    let result = &ended["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{ended}");
    (result["error"].as_str().unwrap(), &result["errorCode"])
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

/// The server denies that Carol exists, whose devices this one has verified. It is not known
/// then which key is hers, whatever access she is to get.
#[test]
fn nothing_is_shared_with_a_history_that_was_taken_back() {
    for (before, after) in [("read", "write"), ("write", "read")] {
        for (status, recorded) in [(404, 1), (503, 0)] {
            let (mut groups, carol) = (Groups::live(), Carol::new());
            let _ = carol.folder(&groups, before);
            let asked = carol.share_again(&mut groups, after);
            let (id, method, url, _) = first_http(&asked);
            assert_eq!(method, "GET", "{url}");
            assert!(url.contains(CAROL_ID), "{url}");
            let answer = json!({ "error": "not her", "code": "refused" });
            let ended = deliver_json(&groups.host, &mut groups.state, id, status, &answer);
            assert_eq!(ended["activeHttpRequestIds"], json!([]), "{ended}");
            let (why, code) = refusal(&ended);
            assert_eq!(code.is_null(), status == 404, "{ended}");
            let rolled_back = "rollback detected for user_device_chain";
            assert_eq!(why.contains(rolled_back), status == 404, "{why}");
            let rollback = ("rollback".to_owned(), Some(CAROL_ID.to_owned()), 1);
            let expected = vec![rollback; recorded];
            assert_eq!(incidents(&groups), expected, "{status}");
        }
    }
}

/// This session holds the key from before Carol removed the device, and has heard nothing of
/// that. It reads her newest key before it shares with her.
#[test]
fn a_key_that_the_session_holds_is_read_again() {
    let (mut groups, mut carol) = (Groups::live(), Carol::new());
    live_executor(&mut groups.state).register_user_target(carol.first.clone());
    carol.version = carol.first_version;
    carol.newest_hash = carol.first.user_device_state_hash.clone();
    let (_, next) = carol.shared_again(&mut groups, "read", "write");
    let (_, _, url, body) = first_http(&next);
    assert!(url.ends_with("/rekey"), "{url}");
    let old = &carol.first.key_fingerprint;
    assert!(!body.to_string().contains(old.as_str()), "{body}");
}

/// The server cannot give the folder a new key now. The app says that it may later.
#[test]
fn a_folder_without_a_new_key_is_shared_only_for_less_access() {
    for (before, after) in [("read", "write"), ("write", "read")] {
        let (mut groups, mut carol) = (Groups::live(), Carol::new());
        let (folder, next) = carol.shared_again(&mut groups, before, after);
        let (id, _, url, body) = first_http(&next);
        assert!(url.ends_with("/rekey"), "{url}");
        let wraps = body["wraps"].as_array().unwrap();
        let old = &carol.first.key_fingerprint;
        assert!(
            wraps
                .iter()
                .all(|it| it["recipientKeyFingerprint"] != *old.as_str())
        );
        let busy = json!({ "error": "not now", "code": "refused" });
        let next = deliver_json(&groups.host, &mut groups.state, id, 503, &busy);
        let next = carol.answer(&mut groups, &folder, next);
        if after == "read" {
            answer_less_access(&mut groups, &folder, &next, 200);
        } else {
            let (why, code) = refusal(&next);
            assert_eq!(code, "folder_key_not_renewed", "{next}");
            assert!(why.contains("not now"), "{why}");
        }
        assert_eq!(incidents(&groups), []);
    }
}
