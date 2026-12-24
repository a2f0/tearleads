//! The server answers with devices of the user that this device refuses, while the folder gets
//! the key that it needs before it is shared again.

use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;

use super::*;
use crate::tests_query_ops::slice_rev;
use crate::tests_remote_org_removed_device::enroll_and_remove;
use crate::tests_remote_pairing_fixtures::{MockAuthServer, RootKeys, TEST_USER_ID as CAROL_ID};

/// Carol removed a device on her phone. She has two keys since, and a history with both.
struct Carol {
    server: MockAuthServer,
    root: TestKeys,
    version: i64,
    /// The newer key, and the state of her devices that came with it.
    newest: TestKeys,
}

impl Carol {
    fn new() -> Self {
        let mut server = MockAuthServer::new(CAROL_ID);
        let keys = RootKeys::new();
        let [_, phone] = enroll_and_remove(&mut server, &keys);
        let secrets = decode_key_epoch_secrets(&phone.key_epoch_secrets).unwrap();
        assert_eq!(secrets.len(), 2);
        let newer = derive_user_encryption_key_pair(&secrets[1]).unwrap();
        let root = keys.to_material();
        Self {
            server,
            root: TestKeys {
                signing_fp: hex_lower(&sha256_bytes(&root.signing_public_key)),
                verify_key: root.signing_public_key,
                encap_key: root.recovery_public_key,
                ..gen_keys(0x93)
            },
            version: phone.chain_version,
            newest: TestKeys {
                encap_key: newer.public_key,
                device_hash: phone.chain_state_hash,
                ..gen_keys(0x94)
            },
        }
    }

    /// The page reads who she is, and shares the folder again. Returns the folder, and what
    /// the engine asks for that is about neither her nor the folder.
    fn shared_again(&mut self, groups: &mut Groups, before: &str, after: &str) -> (Value, Value) {
        let folder = shared_with(groups, CAROL_ID, before);
        groups.follow_devices_to(self.version, CAROL_ID, &self.root, &self.newest.device_hash);
        let mut next = ask_to_share(groups, &folder, (CAROL_ID, &self.newest), after);
        while next["activeHttpRequestIds"] != json!([]) {
            let (id, _, url, _) = first_http(&next);
            let answer = if url.contains(&format!("/auth/device-states/{CAROL_ID}")) {
                self.server.handle("GET", &url, &Value::Null).1
            } else if url.ends_with("/writer-projections/query") {
                served(&folder)
            } else {
                break;
            };
            next = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
        }
        (folder, next)
    }
}

/// The code of each recorded incident, whom it is about, and how often it was seen.
fn incidents_of_people(groups: &Groups) -> Vec<(String, Option<String>, i64)> {
    let mut storage = HostStoragePort::new(&groups.host);
    let incidents = list_security_incidents(&mut storage, 10).unwrap();
    let seen = incidents.into_iter();
    seen.map(|it| (it.code, it.object_id, it.occurrence_count))
        .collect()
}

/// Shares the folder at `before` again at `after`, which has to be refused.
fn refused(carol: &mut Carol, groups: &mut Groups, before: &str, after: &str) -> String {
    let (_, ended) = carol.shared_again(groups, before, after);
    let result = &ended["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{ended}");
    assert!(result["errorCode"].is_null(), "{result}");
    result["error"].as_str().unwrap().to_owned()
}

/// Lowers the access, which goes on, and answers it with `status`.
fn lowered(carol: &mut Carol, groups: &mut Groups, status: u16) {
    let (folder, next) = carol.shared_again(groups, "write", "read");
    assert_eq!(incidents_of_people(groups).len(), 1, "before {status}");
    answer_less_access(groups, &folder, &next, status);
}

/// The page has verified one history of Carol's devices, and the engine is shown another. It
/// asks for that before it reads the folder, or after it if it knows Carol's newer key. The
/// step that reads her devices for the folder records the refusal as well.
#[test]
fn a_second_history_is_an_incident_for_more_access_and_for_less() {
    let mut carol = Carol::new();
    carol.newest.device_hash = "c".repeat(64);
    for has_met in [false, true] {
        let forked = |times| {
            let whom = Some(CAROL_ID.to_owned());
            vec![("equivocation".to_owned(), whom, times)]
        };
        let install = || {
            let mut groups = Groups::live();
            if has_met {
                let executor = groups.state.sync.as_mut().unwrap().executor.as_mut();
                executor.unwrap().register_user_target(carol_before());
            }
            groups
        };
        let mut groups = install();
        let why = refused(&mut carol, &mut groups, "read", "write");
        assert!(why.contains("equivocation detected"), "{why}");
        assert_eq!(incidents_of_people(&groups), forked(1), "met: {has_met}");
        for (status, times) in [(200, if has_met { 2 } else { 1 }), (503, 1)] {
            let mut groups = install();
            lowered(&mut carol, &mut groups, status);
            let found = incidents_of_people(&groups);
            assert_eq!(found, forked(times), "met: {has_met}, after {status}");
        }
    }
}

/// Another state of Carol's devices, with a key of hers from after the removal.
fn carol_before() -> UserEncryptionTarget {
    let keys = gen_keys(0x95);
    UserEncryptionTarget {
        user_id: CAROL_ID.to_owned(),
        user_device_state_hash: keys.device_hash,
        user_key_epoch: 2,
        key_fingerprint: hex_lower(&sha256_bytes(&keys.encap_key)),
        public_key: keys.encap_key,
    }
}

/// The folder names a state that Carol's devices never had. The step that reads them records
/// that, and so does the share. Both are one incident.
#[test]
fn devices_that_the_folder_does_not_name_are_one_incident() {
    let mut carol = Carol::new();
    let about_carol = |times| {
        let whom = Some(CAROL_ID.to_owned());
        vec![("hash_mismatch".to_owned(), whom, times)]
    };
    let mut groups = Groups::live();
    let why = refused(&mut carol, &mut groups, "read", "write");
    assert!(
        why.contains("not the ones that a folder is shared with"),
        "{why}"
    );
    assert_eq!(incidents_of_people(&groups), about_carol(1));
    // What the step records stays only if the server takes the share.
    for (status, times) in [(200, 2), (503, 1)] {
        let mut groups = Groups::live();
        lowered(&mut carol, &mut groups, status);
        assert_eq!(
            incidents_of_people(&groups),
            about_carol(times),
            "after {status}"
        );
    }
}

/// What the page gets when `operation` reads Carol's devices, whom it knows by `root`. The
/// server answers with `withheld` instead of her devices, if that is given. After each answer
/// the page looks for incidents again.
fn read_by_the_page(
    server: &mut MockAuthServer,
    groups: &mut Groups,
    root: &TestKeys,
    operation: &str,
    withheld: Option<&(u16, Value)>,
) -> Value {
    let Groups { host, state, .. } = groups;
    let read = json!({
        "operation": operation,
        "userId": CAROL_ID,
        "rootSigningPublicKeyBase64": encode_canonical_base64(&root.verify_key),
        "rootRecoveryPublicKeyBase64": encode_canonical_base64(&root.encap_key),
        // Only the list asks for it, and not before it knows the devices.
        "unwrapSecretKeyBase64": encode_canonical_base64(&[7; 32]),
    });
    let mut next = call_ok(host, state, "remoteAuthWorkflow", &read);
    while next["activeHttpRequestIds"] != json!([]) {
        let (id, _, url, _) = first_http(&next);
        let (status, answer) = withheld.cloned().unwrap_or_else(|| {
            let (_, answer) = server.handle("GET", &url, &Value::Null);
            (200, answer)
        });
        let looked_at = slice_rev(host, state, "system-monitor");
        next = deliver_json(host, state, id, status, &answer);
        assert!(slice_rev(host, state, "system-monitor") > looked_at);
    }
    next["lastWorkflowResult"].clone()
}

/// The page reads somebody's devices itself before it changes a group, takes back a grant or
/// shares a folder, and the user's own for the list in Identity Manager. It gets the error that
/// it got before, and the refusal is recorded. If it has the keys of somebody else, that says
/// nothing of the server.
#[test]
fn a_second_history_that_the_page_reads_is_an_incident() {
    let Carol {
        mut server,
        root,
        version,
        newest,
    } = Carol::new();
    let (newest, other) = (newest.device_hash, gen_keys(0x96));
    let forked = ("equivocation".to_owned(), Some(CAROL_ID.to_owned()), 1);
    let (state, chain) = ("deviceStateRead", Some("user_device_chain"));
    let pins = Some("trusted_user_identity_pins");
    let unknown = "c".repeat(64);
    for (operation, known, keys, fault, recorded) in [
        (state, &newest, &root, None, vec![]),
        (state, &unknown, &root, chain, vec![forked.clone()]),
        (state, &newest, &other, pins, vec![]),
        ("listDevices", &unknown, &root, chain, vec![forked]),
        ("listDevices", &newest, &other, pins, vec![]),
    ] {
        let mut groups = Groups::live();
        groups.follow_devices_to(version, CAROL_ID, &root, known);
        let result = read_by_the_page(&mut server, &mut groups, keys, operation, None);
        assert_eq!(result["ok"], fault.is_none(), "{result}");
        if let Some(fault) = fault {
            let why = result["error"].as_str().unwrap();
            assert!(
                why.starts_with(&format!("equivocation detected for {fault}")),
                "{why}"
            );
            assert!(result["errorCode"].is_null(), "{result}");
        }
        let found = incidents_of_people(&groups);
        assert_eq!(found, recorded, "{operation}: {fault:?}");
    }
}

/// The server never drops a list of devices, so it hides one that this device has verified.
#[test]
fn a_withheld_history_that_the_page_reads_is_an_incident() {
    let nothing = (200, json!({ "head": null, "links": [] }));
    let unknown = (404, json!({ "error": "not found" }));
    for operation in ["deviceStateRead", "listDevices"] {
        for withheld in [&nothing, &unknown] {
            let mut carol = Carol::new();
            let mut groups = Groups::live();
            let newest = &carol.newest.device_hash;
            groups.follow_devices_to(carol.version, CAROL_ID, &carol.root, newest);
            let server = &mut carol.server;
            let result =
                read_by_the_page(server, &mut groups, &carol.root, operation, Some(withheld));
            assert_eq!(result["ok"], false, "{result}");
            assert_eq!(
                incidents_of_people(&groups),
                [("rollback".to_owned(), Some(CAROL_ID.to_owned()), 1)],
                "{operation}: {}",
                withheld.0
            );
        }
    }
}
