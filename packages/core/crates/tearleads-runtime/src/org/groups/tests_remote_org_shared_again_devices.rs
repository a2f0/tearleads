//! The server answers with devices of the user that this device refuses.

use super::*;
use crate::test_host::slice_rev;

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

/// What the page gets when it lists Carol's devices, whom it knows by `root`. Her recovery
/// key `opens` the list. The server answers with `withheld` instead of her devices, if that is
/// given. After each answer the page looks for incidents again.
fn listed_by_the_page(
    server: &mut MockAuthServer,
    groups: &mut Groups,
    root: &TestKeys,
    opens: &[u8],
    withheld: Option<&(u16, Value)>,
) -> tearleads_proto::engine::v1::RemoteWorkflowResult {
    let Groups { host, state, .. } = groups;
    let fp = crate::test_host::open_identity_proto(
        host,
        state,
        &root.verify_key,
        &root.sign_key,
        &root.recovery_key,
        opens,
    )
    .signing_fingerprint;
    let mut req = crate::test_host::auth_device_req(
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::ListDevices,
        CAROL_ID,
        (&root.verify_key, &root.recovery_key),
    );
    req.use_open_root_identity = true;
    req.root_signing_key_fingerprint = Some(fp);
    let mut next = crate::test_host::remote_auth_proto(host, state, &req);
    while !next.active_http_request_ids.is_empty() {
        let (id, _, url, _) = crate::test_host::find_proto_http(&next).unwrap();
        let (status, answer) = withheld.cloned().unwrap_or_else(|| {
            let (_, answer) = server.handle("GET", &url, &Value::Null);
            (200, answer)
        });
        let looked_at = slice_rev(host, state, "system-monitor");
        next =
            crate::test_host::deliver_http_json_proto(host, state, id, u32::from(status), &answer);
        assert!(slice_rev(host, state, "system-monitor") > looked_at);
    }
    crate::test_host::last_remote_workflow_result(&next).clone()
}

/// The page lists devices in Identity Manager. It gets the error that it got before, and the
/// refusal is recorded. If it has the keys of somebody else, that says nothing of the server.
#[test]
fn a_second_history_that_the_page_reads_is_an_incident() {
    let Carol {
        mut server,
        root,
        recovery_secret_key: opens,
        version,
        newest_hash: newest,
        ..
    } = Carol::new();
    let other = gen_keys(0x96);
    let (_, other_opens) = tearleads_core::pqc::ml_kem1024_keygen(&[0x96; 64]).unwrap();
    let forked = ("equivocation".to_owned(), Some(CAROL_ID.to_owned()), 1);
    let chain = Some("user_device_chain");
    let pins = Some("trusted_user_identity_pins");
    let unknown = "c".repeat(64);
    for (known, keys, opens_key, fault, recorded) in [
        (&newest, &root, opens.as_slice(), None, vec![]),
        (&unknown, &root, opens.as_slice(), chain, vec![forked]),
        (&newest, &other, other_opens.as_slice(), pins, vec![]),
    ] {
        let mut groups = Groups::live();
        groups.follow_devices_to(version, CAROL_ID, &root, known);
        let result = listed_by_the_page(&mut server, &mut groups, keys, opens_key, None);
        assert_eq!(result.ok, fault.is_none(), "{result:?}");
        if let Some(fault) = fault {
            let why = result.error.as_deref().unwrap();
            assert!(
                why.starts_with(&format!("equivocation detected for {fault}")),
                "{why}"
            );
            assert_eq!(result.error_code, None, "{result:?}");
        }
        assert_eq!(incidents(&groups), recorded, "{fault:?}");
    }
}

/// The server never drops a list of devices, so it hides one that this device has verified.
#[test]
fn a_withheld_history_that_the_page_reads_is_an_incident() {
    let nothing = (200, json!({ "head": null, "links": [] }));
    let unknown = (404, json!({ "error": "not found" }));
    for withheld in [&nothing, &unknown] {
        let mut carol = Carol::new();
        let mut groups = Groups::live();
        groups.follow_devices_to(carol.version, CAROL_ID, &carol.root, &carol.newest_hash);
        let opens = carol.recovery_secret_key.as_slice();
        let server = &mut carol.server;
        let result = listed_by_the_page(server, &mut groups, &carol.root, opens, Some(withheld));
        assert!(!result.ok, "{result:?}");
        let recorded = about_carol("rollback", 1);
        assert_eq!(incidents(&groups), recorded, "{}", withheld.0);
    }
}
