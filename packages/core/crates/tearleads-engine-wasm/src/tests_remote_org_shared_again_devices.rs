//! The server answers with devices of the user that this device refuses.

use super::*;
use crate::tests_query_ops::slice_rev;

fn about_carol(code: &str, times: i64) -> Vec<(String, Option<String>, i64)> {
    vec![(code.to_owned(), Some(CAROL_ID.to_owned()), times)]
}

/// This device has verified one history of Carol's devices, and the engine is shown another.
/// Nobody knows then which key is hers, whatever access she is to get.
#[test]
fn nothing_is_shared_with_a_second_history() {
    for (before, after) in [("read", "write"), ("write", "read")] {
        let (mut groups, mut carol) = (Groups::live(), Carol::new());
        carol.newest_hash = "c".repeat(64);
        let (_, ended) = carol.shared_again(&mut groups, before, after);
        let (why, code) = refusal(&ended);
        assert!(why.contains("equivocation detected"), "{why}");
        assert!(code.is_null(), "{ended}");
        assert_eq!(incidents(&groups), about_carol("equivocation", 1));
    }
}

/// The folder names a state that Carol's devices never had. The step that reads them records
/// that, and so does the share. Both are one incident.
#[test]
fn devices_that_the_folder_does_not_name_are_one_incident() {
    let mut carol = Carol::new();
    carol.first.user_device_state_hash = "d".repeat(64);
    let mut groups = Groups::live();
    let (_, ended) = carol.shared_again(&mut groups, "read", "write");
    let (why, code) = refusal(&ended);
    assert!(
        why.contains("not the ones that a folder is shared with"),
        "{why}"
    );
    assert!(code.is_null(), "{ended}");
    assert_eq!(incidents(&groups), about_carol("hash_mismatch", 1));
    // What the step records stays only if the server takes the share.
    for (status, times) in [(200, 2), (503, 1)] {
        let mut groups = Groups::live();
        let (folder, next) = carol.shared_again(&mut groups, "write", "read");
        assert_eq!(incidents(&groups).len(), 1, "before {status}");
        answer_less_access(&mut groups, &folder, &next, status);
        let found = incidents(&groups);
        assert_eq!(found, about_carol("hash_mismatch", times), "after {status}");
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
        "rootRecoveryPublicKeyBase64": encode_canonical_base64(&root.recovery_key),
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

/// The page reads somebody's devices itself before it changes a group, and the user's own for
/// the list in Identity Manager. It gets the error that it got before, and the refusal is
/// recorded. If it has the keys of somebody else, that says nothing of the server.
#[test]
fn a_second_history_that_the_page_reads_is_an_incident() {
    let Carol {
        mut server,
        root,
        version,
        newest_hash: newest,
        ..
    } = Carol::new();
    let other = gen_keys(0x96);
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
        assert_eq!(incidents(&groups), recorded, "{operation}: {fault:?}");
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
