//! An attachment that is restored while the runtime waits for the server's list
//! of attachments. The server has no binding for it at that moment, so the
//! removal counts as settled and the slot is forgotten. The answer to the
//! restore's own document sync records the slot again.
//!
//! That sync comes after the listing, because both share one background slot. If
//! they ever run side by side, the slot can stay forgotten, and the detach step
//! has to read the document again before it settles a removal.

use serde_json::json;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_proto::engine::v1 as pb;

use crate::host_bridge::HostStoragePort;
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_authed_engine, start_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{build_doc_projection_fixture, call_ok};
use crate::test_host::restore_document_content_proto;
use crate::tests::test_blob_key_b64;

use super::{
    drive_attachment_sync_http, drive_attachment_sync_with, seed_removable_attachment_doc,
};

const LOCAL_ID: &str = "local-rm-1";
const SLOT: &str = "slot-restored";

#[test]
fn a_file_restored_during_the_listing_is_asked_for_after_a_restart() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    seed_removable_attachment_doc(&host, &mut state, &[SLOT]);
    let _ = drive_attachment_sync_http(&host, &mut state, &fixture.projection);

    let opened = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({ "appKind": "documents", "localId": LOCAL_ID, "runtimePeerSeed": RUNTIME_SEED }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": LOCAL_ID,
            "commitMode": "immediate",
            "edit": { "kind": "removeAttachments", "slotIds": [SLOT] },
        }),
    );
    let mut restored = false;
    let _ = drive_attachment_sync_with(&host, &mut state, &fixture.projection, |state| {
        if !std::mem::replace(&mut restored, true) {
            let attachments = opened["attachments"]
                .as_array()
                .unwrap()
                .iter()
                .map(|att| pb::RestoreDocumentAttachmentInput {
                    slot_id: att["slotId"].as_str().unwrap().to_owned(),
                    content_sha256: att["contentSha256"].as_str().unwrap().to_owned(),
                    name: att["name"].as_str().unwrap().to_owned(),
                    byte_length: att["byteLength"].as_u64().unwrap(),
                    mime_type: att["mimeType"].as_str().map(str::to_owned),
                })
                .collect();
            let mut payload = pb::RestoreDocumentPayload::default();
            payload.text = "Initial".to_owned();
            payload.attachments_list = Some(pb::RestoreAttachmentsList { attachments });
            let mut req = pb::RestoreDocumentContentRequest::default();
            req.local_id = LOCAL_ID.to_owned();
            req.runtime_peer_seed = RUNTIME_SEED.to_owned();
            req.source = Some(pb::restore_document_content_request::Source::Content(
                payload,
            ));
            let answer = restore_document_content_proto(&host, state, &req).unwrap();
            assert!(answer.changed);
        }
    });
    assert!(restored, "the removal asked for no list of attachments");
    // The note names the file again, and this device has no copy of it.
    let rows =
        list_attachment_blob_projections(&mut HostStoragePort::new(&host), LOCAL_ID).unwrap();
    assert!(rows.iter().all(|row| row.detached_at.is_some()), "{rows:?}");

    let mut state = start_authed_engine(&host, &actor, true);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "ns-attach-rm" }),
    );
    // What the runtime does when its realtime session is acknowledged.
    state
        .sync
        .as_mut()
        .unwrap()
        .enqueue_unhydrated_attachments(&mut HostStoragePort::new(&host), "documents");
    let (trace, _) = drive_attachment_sync_http(&host, &mut state, &fixture.projection);
    assert!(
        trace.seen_steps.contains(&"list_attachments"),
        "the restarted device does not look for the file: {:?}",
        trace.seen_steps
    );
}
