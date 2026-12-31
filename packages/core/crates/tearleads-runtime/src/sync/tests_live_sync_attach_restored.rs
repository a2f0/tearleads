//! An attachment that is restored while the runtime waits for the server's list
//! of attachments. The server has no binding for it at that moment, so the
//! removal counts as settled and the slot is forgotten. The answer to the
//! restore's own document sync records the slot again.
//!
//! That sync comes after the listing, because both share one background slot. If
//! they ever run side by side, the slot can stay forgotten, and the detach step
//! has to read the document again before it settles a removal.

use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_proto::engine::v1 as pb;

use crate::host_bridge::HostStoragePort;
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_authed_engine, start_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::build_doc_projection_fixture;
use crate::test_host::{
    apply_session_edit_proto, open_session_proto, open_session_req, remove_attachments_edit,
    restore_document_content_proto,
};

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

    let opened = open_session_proto(
        &host,
        &mut state,
        &open_session_req(LOCAL_ID, RUNTIME_SEED, None, false),
    );
    let _ = apply_session_edit_proto(
        &host,
        &mut state,
        LOCAL_ID,
        remove_attachments_edit(&[SLOT]),
        pb::DocumentSessionCommitMode::Immediate,
    );
    let mut restored = false;
    let _ = drive_attachment_sync_with(&host, &mut state, &fixture.projection, |state| {
        if !std::mem::replace(&mut restored, true) {
            let attachments = opened
                .attachments
                .iter()
                .map(|att| pb::RestoreDocumentAttachmentInput {
                    slot_id: att.slot_id.clone(),
                    content_sha256: att.content_sha256.clone(),
                    name: att.name.clone(),
                    byte_length: att.byte_length,
                    mime_type: att.mime_type.clone(),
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
    crate::test_host::install_blob_key_proto(&host, &mut state, &[0x42_u8; 32], "ns-attach-rm");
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
