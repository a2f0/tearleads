//! Workflows that write local rows at once, while another one replays against them.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};

use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_org_mutations::gen_keys;
use crate::sync::tests_http_slot_races::{import_user, open_replay, with_open_replay};
use crate::sync::tests_http_slots::{Sync, sends_http};
use crate::sync::tests_live_sync::setup_authed_engine;

#[test]
fn raising_a_pin_never_writes_under_an_open_replay() {
    let (host, state, _) = setup_authed_engine(true);
    let mut sync = Sync { host, state };
    for (user, seed) in [("u-bob", 0x31), ("u-eve", 0x32)] {
        gen_keys(seed).pin_as(&sync.host, user, IdentityPinProvenance::Observed);
    }

    let local =
        crate::test_host::remote_org_proto(&sync.host, &mut sync.state, &import_user("u-bob"));
    assert!(
        crate::test_host::find_proto_http(&local).is_none(),
        "{local:?}"
    );
    assert_eq!(
        crate::test_host::parse_workflow_data_json(crate::test_host::last_remote_workflow_result(
            &local
        ))["provenance"],
        "link"
    );

    let (mut sync, _) = open_replay(sync);
    let held =
        crate::test_host::remote_org_proto(&sync.host, &mut sync.state, &import_user("u-eve"));
    assert!(
        crate::test_host::find_proto_http(&held)
            .unwrap()
            .2
            .ends_with("/auth/user-identity/u-eve")
    );
    let pin = get_trusted_user_identity_pin(
        &mut HostStoragePort::new(&sync.host),
        "https://api.example",
        "u-eve",
    );
    assert_eq!(
        pin.unwrap().unwrap().provenance,
        IdentityPinProvenance::Observed
    );
}

/// Asks to recover one attachment whose file is not on this device.
fn recover_attachment(
    sync: &mut Sync,
) -> Result<tearleads_proto::engine::v1::SyncStatus, tearleads_proto::v1::ErrorResponse> {
    crate::test_host::install_blob_key_proto(&sync.host, &mut sync.state, &[0x11; 32], "ns");
    let mut req = tearleads_proto::engine::v1::RemoteContainerMutationRequest::default();
    req.operation =
        tearleads_proto::engine::v1::RemoteContainerMutationOperation::RecoverDetachedAttachments
            as i32;
    req.local_id = Some("l-1".to_owned());
    req.document_id = Some("d-1".to_owned());
    req.attachments = vec![
        tearleads_proto::engine::v1::RemoteDetachedAttachmentTarget {
            slot_id: "slot-1".to_owned(),
            name: "a.txt".to_owned(),
            mime_type: Some("text/plain".to_owned()),
            byte_length: 3,
            content_sha256: "a".repeat(64),
        },
    ];
    crate::test_host::remote_container_mutation_res_proto(&sync.host, &mut sync.state, &req)
}

#[test]
fn recovering_attachments_runs_alone_and_gets_the_next_turn() {
    let (mut sync, replay) = with_open_replay();
    // An invalid call holds nothing back.
    let mut bad_req = tearleads_proto::engine::v1::RemoteContainerMutationRequest::default();
    bad_req.operation =
        tearleads_proto::engine::v1::RemoteContainerMutationOperation::RecoverDetachedAttachments
            as i32;
    bad_req.local_id = Some("l-1".to_owned());
    let invalid = crate::test_host::remote_container_mutation_res_proto(
        &sync.host,
        &mut sync.state,
        &bad_req,
    )
    .unwrap_err();
    assert!(!invalid.message.contains("sync_http_busy"), "{invalid:?}");
    let status = crate::test_host::sync_status_proto(&sync.host, &mut sync.state);
    assert!(status.can_start_foreground_concurrent);

    let refused = recover_attachment(&mut sync).unwrap_err();
    crate::test_host::assert_proto_err_tag(
        &refused,
        tearleads_proto::v1::ErrorCode::InvalidArgument,
        "sync_http_busy",
    );
    // Nothing new starts until the work in flight has drained.
    let mut active = vec![json!(replay)];
    while let Some(request) = active.pop() {
        let drained = sync.deliver(request.as_u64().unwrap(), 500, &json!({ "error": "no" }));
        assert!(!sends_http(&drained), "{drained}");
        active.clone_from(drained["activeHttpRequestIds"].as_array().unwrap());
    }
    let started = recover_attachment(&mut sync).unwrap();
    let request = crate::test_host::find_proto_http(&started).unwrap().0;
    assert_eq!(started.active_http_request_ids, vec![request]);
}

#[test]
fn raising_a_pin_never_writes_while_signing_out() {
    let (mut sync, _) = Sync::with_background_request();
    gen_keys(0x31).pin_as(&sync.host, "u-bob", IdentityPinProvenance::Observed);
    let _ = crate::test_host::auth_op_proto(
        &sync.host,
        &mut sync.state,
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::Logout,
    );

    let refused =
        crate::test_host::remote_org_res_proto(&sync.host, &mut sync.state, &import_user("u-bob"))
            .unwrap_err();
    crate::test_host::assert_proto_err_tag(
        &refused,
        tearleads_proto::v1::ErrorCode::InvalidArgument,
        "sync_http_busy",
    );
    let pin = get_trusted_user_identity_pin(
        &mut HostStoragePort::new(&sync.host),
        "https://api.example",
        "u-bob",
    );
    assert_eq!(
        pin.unwrap().unwrap().provenance,
        IdentityPinProvenance::Observed
    );
}
