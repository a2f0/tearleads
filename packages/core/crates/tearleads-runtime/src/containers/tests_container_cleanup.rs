#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_cmd_err_tag, assert_proto_err_tag, call_proto, call_proto_err,
    deliver_http_json_proto, find_send_http_effect, init_sync_session, last_remote_workflow_result,
    save_doc_proto_req, setup_migrated_host, sync_step_proto,
};

#[test]
fn logout_emits_cancelled_workflow_result_and_invalid_limit_rejected() {
    let (host, mut state) = setup_migrated_host();
    let zero_limit = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/ListContacts",
        &pb::ListContactsRequest {
            container_id: None,
            limit: Some(0),
        },
    );
    assert_eq!(zero_limit.code, i32::from(ErrorCode::InvalidArgument));

    init_sync_session(&host, &mut state, "u-1", "d-1", Some("tok-1"));
    let mut list_sessions = pb::RemoteAuthWorkflowRequest::default();
    list_sessions.set_operation(pb::RemoteAuthWorkflowOperation::ListSessions);
    let _: pb::RemoteAuthWorkflowResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &list_sessions,
    )
    .unwrap();
    let logged_out: pb::SyncLogoutResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSyncService/SyncLogout",
        &pb::SyncLogoutRequest {
            revoke_session: None,
        },
    )
    .unwrap();
    let status = logged_out.status.unwrap();
    let wf = last_remote_workflow_result(&status);
    assert_eq!(
        wf.kind,
        i32::from(pb::RemoteWorkflowKind::RemoteAuthWorkflow)
    );
    assert!(!wf.ok);
}

fn assert_inflight_create_guards(
    host: &crate::test_host::NativeCallbackHost,
    state: &mut crate::session_state::WasmEngineState,
    container_id: &str,
    sibling: &str,
) {
    let busy = (ErrorCode::InvalidArgument, "container_create_in_flight");
    assert_proto_cmd_err_tag(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/MoveContainer",
        &pb::MoveContainerRequest {
            container_id: container_id.to_owned(),
            target_parent_id: sibling.to_owned(),
        },
        busy.0,
        busy.1,
    );
    assert_proto_cmd_err_tag(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/DiscardBlockedContainerCreate",
        &pb::DiscardBlockedContainerCreateRequest {
            container_id: container_id.to_owned(),
        },
        busy.0,
        busy.1,
    );
    assert_proto_cmd_err_tag(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/DeleteContainer",
        &pb::DeleteContainerRequest {
            container_id: container_id.to_owned(),
            required_ancestor_id: None,
        },
        busy.0,
        busy.1,
    );
    assert_proto_cmd_err_tag(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/PurgeContainer",
        &pb::PurgeContainerRequest {
            container_id: container_id.to_owned(),
            continuation: None,
        },
        busy.0,
        busy.1,
    );
}

#[test]
fn awaiting_parent_listing_releases_on_empty_parent_page_and_guards_inflight_create() {
    use crate::remote::tests_mutations::ROOT_ID;
    use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
    use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};

    let (host, mut state, _actor) = setup_authed_engine(true);
    let sibling = "20000000-0000-4000-8000-000000000088";
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, sibling, Some(ROOT_ID), "Other", None);

    // #3946 flow: create local-only system folder, then promote with awaitParentListing: true.
    let mut ensure_req = pb::EnsureSystemContainerRequest::default();
    ensure_req.parent_id = ROOT_ID.to_owned();
    ensure_req.organization_id = ORG_ID.to_owned();
    ensure_req.system_slot = "contacts".to_owned();
    ensure_req.name = "Contacts".to_owned();
    ensure_req.defer_remote_sync = true;
    ensure_req.runtime_peer_seed = RUNTIME_SEED.to_owned();
    let ensure_method = "tearleads.engine.v1.EngineContainerService/EnsureSystemContainer";
    let created: pb::EnsureSystemContainerResponse =
        call_proto(&host, &mut state, ensure_method, &ensure_req).unwrap();
    let contacts_id = created.container.unwrap().id;
    ensure_req.defer_remote_sync = false;
    ensure_req.promote_local_only = true;
    ensure_req.await_parent_listing = true;
    let promoted: pb::EnsureSystemContainerResponse =
        call_proto(&host, &mut state, ensure_method, &ensure_req).unwrap();
    assert!(promoted.promoted && promoted.intent_enqueued);

    // awaiting_parent_listing is an active sync wait, NOT a blocked/discardable create.
    let discard_waiting = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineContainerService/DiscardBlockedContainerCreate",
        &pb::DiscardBlockedContainerCreateRequest {
            container_id: contacts_id.clone(),
        },
    );
    assert_proto_err_tag(&discard_waiting, ErrorCode::Internal, "repo_error");
    assert!(
        discard_waiting
            .message
            .contains("is not blocked or errored"),
        "unexpected discard error: {}",
        discard_waiting.message
    );

    // First syncStep must crawl ROOT_ID's parent lane before posting create.
    let step1 = sync_step_proto(&host, &mut state);
    let crawl_http = find_send_http_effect(&step1).expect("parent crawl request");
    assert_eq!(crawl_http.method, i32::from(pb::SyncHttpMethod::Post));
    assert!(
        crawl_http.url.contains("/containers/parent-lanes/query"),
        "unexpected {}",
        crawl_http.url
    );
    let crawl_req = crawl_http.request_id;

    // Advance clock and deliver an EMPTY parent page (nextWatermark: null).
    host.advance_ms(1_000);
    let empty_page = json!({
        "results": [{
            "laneId": format!("parent:{ROOT_ID}"),
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null },
        }],
    });
    let after_empty = deliver_http_json_proto(&host, &mut state, crawl_req, 200, &empty_page);

    // Next HTTP effect must immediately advance to container.create replay
    // (writer-projections query), NOT loop back to /containers/sync/query!
    let next_status = if find_send_http_effect(&after_empty).is_some() {
        after_empty
    } else {
        sync_step_proto(&host, &mut state)
    };
    let replay_http =
        find_send_http_effect(&next_status).expect("expected create replay HTTP request");
    assert!(
        replay_http
            .url
            .contains("/containers/writer-projections/query"),
        "expected intent replay projection fetch after empty parent crawl, got {}",
        replay_http.url
    );

    // While container.create replay is in flight, moving, discarding, deleting,
    // or purging the local folder must refuse so the server never retains an orphan.
    assert_inflight_create_guards(&host, &mut state, &contacts_id, sibling);
}

/// Two synced folders under the root, to move something from one to the other.
fn upsert_source_and_target(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    source: &str,
    target: &str,
) {
    use crate::remote::tests_mutations::ROOT_ID;
    use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;

    upsert_synced_ctr(host, state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(host, state, source, Some(ROOT_ID), "Src", None);
    upsert_synced_ctr(host, state, target, Some(ROOT_ID), "Dst", None);
}

#[test]
fn cancel_container_move_refuses_while_move_intent_replay_is_in_flight() {
    use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
    use crate::sync::tests_live_sync::setup_authed_engine;

    let (host, mut state, _actor) = setup_authed_engine(true);
    let src = "20000000-0000-4000-8000-000000000091";
    let dst = "20000000-0000-4000-8000-000000000092";
    let folder = "20000000-0000-4000-8000-000000000093";
    upsert_source_and_target(&host, &mut state, src, dst);
    upsert_synced_ctr(&host, &mut state, folder, Some(src), "Mover", None);

    let move_method = "tearleads.engine.v1.EngineContainerService/MoveContainer";
    let _: pb::MoveContainerResponse = call_proto(
        &host,
        &mut state,
        move_method,
        &pb::MoveContainerRequest {
            container_id: folder.to_owned(),
            target_parent_id: dst.to_owned(),
        },
    )
    .unwrap();
    let step = sync_step_proto(&host, &mut state);
    assert!(
        find_send_http_effect(&step).is_some(),
        "expected in-flight move replay"
    );

    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineContainerService/CancelContainerMove",
        &pb::CancelContainerMoveRequest {
            container_id: folder.to_owned(),
        },
        ErrorCode::InvalidArgument,
        "container_move_in_flight",
    );
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        move_method,
        &pb::MoveContainerRequest {
            container_id: folder.to_owned(),
            target_parent_id: src.to_owned(),
        },
        ErrorCode::InvalidArgument,
        "container_move_in_flight",
    );
}

#[test]
fn relink_document_refuses_while_placement_intent_replay_is_in_flight() {
    use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};

    let (host, mut state, _actor) = setup_authed_engine(true);
    let src = "20000000-0000-4000-8000-000000000094";
    let dst = "20000000-0000-4000-8000-000000000095";
    let doc_id = "30000000-0000-4000-8000-000000000096";
    upsert_source_and_target(&host, &mut state, src, dst);
    let saved_sync = state.sync.take();
    let mut save_req = save_doc_proto_req(
        "doc-relink-busy",
        RUNTIME_SEED,
        Some(src),
        Some(ORG_ID),
        None,
        Some("hello"),
    );
    save_req.document_id = Some(doc_id.to_owned());
    let _: pb::SaveDocumentResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_req,
    )
    .unwrap();
    state.sync = saved_sync;
    let relink_method = "tearleads.engine.v1.EngineDocumentService/RelinkDocument";
    let _: pb::RelinkDocumentResponse = call_proto(
        &host,
        &mut state,
        relink_method,
        &pb::RelinkDocumentRequest {
            local_id: Some("doc-relink-busy".to_owned()),
            add_container_ids: vec![dst.to_owned()],
            ..Default::default()
        },
    )
    .unwrap();
    let step = sync_step_proto(&host, &mut state);
    assert!(
        find_send_http_effect(&step).is_some(),
        "expected in-flight document.placement replay"
    );
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        relink_method,
        &pb::RelinkDocumentRequest {
            local_id: Some("doc-relink-busy".to_owned()),
            remove_container_ids: vec![dst.to_owned()],
            ..Default::default()
        },
        ErrorCode::InvalidArgument,
        "document_relink_in_flight",
    );
}

#[test]
fn bare_404_without_code_is_not_already_gone_and_noop_restore_keeps_slice_revisions() {
    use tearleads_engine::sync::SyncError;
    use tearleads_engine::sync::mutations::wire_types::{
        is_already_deleted_container_error, is_already_purged_or_missing_doc_error,
    };

    let bare_404 = SyncError::http_status(404, None, "gateway not found".to_owned(), None, None);
    assert!(!is_already_purged_or_missing_doc_error(&bare_404));
    assert!(!is_already_deleted_container_error(&bare_404));
    let explicit_doc_404 = SyncError::http_status(
        404,
        Some("document_purged".to_owned()),
        "purged".to_owned(),
        None,
        None,
    );
    assert!(is_already_purged_or_missing_doc_error(&explicit_doc_404));
    let explicit_ctr_404 = SyncError::http_status(
        404,
        Some("container_not_found".to_owned()),
        "missing".to_owned(),
        None,
        None,
    );
    assert!(is_already_deleted_container_error(&explicit_ctr_404));

    let (host, mut state) = crate::remote::tests_mutations::setup_local_root();
    let _: pb::SaveDocumentResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_doc_proto_req(
            "doc-noop",
            "seed-1",
            Some(crate::remote::tests_mutations::ROOT_ID),
            Some("org-1"),
            None,
            Some("Same text"),
        ),
    )
    .unwrap();
    let rev_method = "tearleads.engine.v1.EngineSliceService/ListSliceRevisions";
    let revs_before: pb::ListSliceRevisionsResponse = call_proto(
        &host,
        &mut state,
        rev_method,
        &pb::ListSliceRevisionsRequest {},
    )
    .unwrap();
    let mut restore_payload = pb::RestoreDocumentPayload::default();
    restore_payload.text = "Same text".to_owned();
    let noop: pb::RestoreDocumentContentResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/RestoreDocumentContent",
        &pb::RestoreDocumentContentRequest {
            local_id: "doc-noop".to_owned(),
            source: Some(pb::restore_document_content_request::Source::Content(
                restore_payload,
            )),
            runtime_peer_seed: "seed-1".to_owned(),
            user_id: None,
            author_user_id: None,
        },
    )
    .unwrap();
    assert!(!noop.changed);
    let revs_after: pb::ListSliceRevisionsResponse = call_proto(
        &host,
        &mut state,
        rev_method,
        &pb::ListSliceRevisionsRequest {},
    )
    .unwrap();
    assert_eq!(revs_before.revisions, revs_after.revisions);
}
