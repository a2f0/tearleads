#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_cmd_err_tag, call_proto, save_doc_proto_req, save_note_proto,
    setup_migrated_host, slice_rev, upsert_container_proto,
};

fn set_primary_doc(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    container_id: &str,
    document_id: Option<&str>,
) -> pb::ProjectionContainerNode {
    let resp: pb::SetContainerPrimaryDocumentResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/SetContainerPrimaryDocument",
        &pb::SetContainerPrimaryDocumentRequest {
            container_id: container_id.to_owned(),
            document_id: document_id.map(str::to_owned),
            runtime_peer_seed: "seed-proj-1".to_owned(),
            user_id: None,
        },
    )
    .unwrap();
    resp.container.unwrap()
}

#[test]
fn set_container_primary_document_and_inspect_blame_work_and_bump_expected_slices() {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-proj", "org-p1", Some("Docs"));
    for (seed, text) in [
        ("seed-proj-1", "First paragraph"),
        ("seed-proj-2", "First paragraph updated"),
    ] {
        let mut req = save_doc_proto_req(
            "doc-primary",
            seed,
            Some("ctr-proj"),
            None,
            None,
            Some(text),
        );
        req.document_id = Some("srv-doc-primary".to_owned());
        let _: pb::SaveDocumentResponse = call_proto(
            &host,
            &mut state,
            "tearleads.engine.v1.EngineDocumentService/SaveDocument",
            &req,
        )
        .unwrap();
    }

    let explorer_before = slice_rev(&host, &mut state, "explorer");
    let contacts_before = slice_rev(&host, &mut state, "contacts");
    let updated_ctr = set_primary_doc(&host, &mut state, "ctr-proj", Some("srv-doc-primary"));
    assert_eq!(updated_ctr.id, "ctr-proj");
    assert_eq!(
        updated_ctr.primary_document_id.as_deref(),
        Some("srv-doc-primary")
    );
    assert_eq!(
        slice_rev(&host, &mut state, "explorer"),
        explorer_before + 1
    );
    assert_eq!(slice_rev(&host, &mut state, "contacts"), contacts_before);

    // Clearing primaryDocumentId sets it back to null.
    let cleared = set_primary_doc(&host, &mut state, "ctr-proj", None);
    assert!(cleared.primary_document_id.is_none());

    // Focused document blame at default latest stop and explicit stopIndex 0.
    let blame_method = "tearleads.engine.v1.EngineDocumentService/InspectDocumentBlame";
    let latest_blame: pb::InspectDocumentBlameResponse = call_proto(
        &host,
        &mut state,
        blame_method,
        &pb::InspectDocumentBlameRequest {
            local_id: "doc-primary".to_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(latest_blame.stop_count >= 2);
    assert_eq!(
        latest_blame.stop_index,
        i64::try_from(latest_blame.stop_count - 1).unwrap()
    );
    let text_blame = latest_blame.blame.unwrap().text_blame.unwrap();
    assert_ne!(text_blame.ranges.len(), 0);
    assert!(text_blame.total_character_count > 0);

    let first_blame: pb::InspectDocumentBlameResponse = call_proto(
        &host,
        &mut state,
        blame_method,
        &pb::InspectDocumentBlameRequest {
            local_id: "doc-primary".to_owned(),
            stop_index: Some(0),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(first_blame.stop_index, 0);

    // Missing document returns not_found.
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        blame_method,
        &pb::InspectDocumentBlameRequest {
            local_id: "no-such-doc".to_owned(),
            ..Default::default()
        },
        ErrorCode::NotFound,
        "not_found",
    );
}

fn seed_recovery_and_pending_fixtures(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    {
        let mut storage = HostStoragePort::new(host);
        storage
            .exec(&SqlQuery {
                sql: r#"INSERT INTO "dormant_container_metadata" (container_id, organization_id, retained_at)
                        VALUES (?1, ?2, ?3)"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text("ctr-dormant".to_owned()),
                    SqlValue::Text("org-rec".to_owned()),
                    SqlValue::Text("2026-04-01T00:00:00.000Z".to_owned()),
                ],
            })
            .unwrap();
    }
    upsert_container_proto(host, state, "ctr-live", "org-rec", Some("Live Folder"));
    save_note_proto(
        host,
        state,
        "doc-cont",
        "ctr-live",
        "seed-dl-1",
        "partial body",
    );
    save_note_proto(
        host,
        state,
        "doc-att",
        "ctr-live",
        "seed-dl-2",
        "hydrated body",
    );
    let mut storage = HostStoragePort::new(host);
    for sql in [
        r#"UPDATE "documents"
           SET document_id = 'srv-cont', pull_continuation = '{"cursor":"c1"}', sync_failure_message = 'retry'
           WHERE app_kind = 'documents' AND local_id = 'doc-cont'"#,
        r#"UPDATE "documents"
           SET document_id = 'srv-att', snapshot_end_version = 'vv-1'
           WHERE app_kind = 'documents' AND local_id = 'doc-att'"#,
        r#"UPDATE "document_projection_text"
           SET attachment_names = '{"slot:slot-1":{"name":"brief.pdf"}}'
           WHERE local_id = 'doc-att'"#,
    ] {
        storage
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }
}

fn explorer_counts(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    org_id: &str,
) -> (u64, u64) {
    let mut explorer_params = pb::ExplorerSliceParams::default();
    explorer_params.organization_id = Some(org_id.to_owned());
    let snap: pb::GetSliceSnapshotResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &pb::GetSliceSnapshotRequest {
            params: Some(pb::get_slice_snapshot_request::Params::Explorer(
                explorer_params,
            )),
        },
    )
    .unwrap();
    let Some(pb::get_slice_snapshot_response::State::Explorer(explorer)) = snap.state else {
        panic!("expected explorer slice state");
    };
    (
        explorer.pending_download_count,
        explorer.recovery_folder_count,
    )
}

#[test]
fn recovery_folders_and_pending_downloads_surface_in_commands_and_slice_snapshots() {
    let (host, mut state) = setup_migrated_host();
    seed_recovery_and_pending_fixtures(&host, &mut state);

    // Verify listPendingDownloads returns both content + attachment items.
    let pending: pb::ListPendingDownloadsResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/ListPendingDownloads",
        &pb::ListPendingDownloadsRequest {},
    )
    .unwrap();
    assert_eq!(pending.items.len(), 2);
    assert!(pending.items.iter().any(|item| matches!(
        &item.item,
        Some(pb::pending_download_item::Item::Content(c)) if c.local_id == "doc-cont"
    )));
    assert!(pending.items.iter().any(|item| matches!(
        &item.item,
        Some(pb::pending_download_item::Item::Attachment(a))
            if a.local_id == "doc-att" && a.file_name == "brief.pdf"
    )));

    // Verify Explorer and SyncQueues slices report exact pendingDownloadCount & recoveryFolderCount.
    assert_eq!(explorer_counts(&host, &mut state, "org-rec"), (2, 1));
    assert_eq!(explorer_counts(&host, &mut state, "org-other"), (0, 0));

    let queues_snap: pb::GetSliceSnapshotResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &pb::GetSliceSnapshotRequest {
            params: Some(pb::get_slice_snapshot_request::Params::SyncQueues(
                pb::SyncQueuesSliceParams::default(),
            )),
        },
    )
    .unwrap();
    let Some(pb::get_slice_snapshot_response::State::SyncQueues(queues)) = queues_snap.state else {
        panic!("expected sync-queues slice state");
    };
    assert_eq!(queues.pending_download_count, 2);
    assert_eq!(queues.recovery_folder_count, 1);

    // List recovery folders for org-rec.
    let folders: pb::ListRecoveryFoldersResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineContainerService/ListRecoveryFolders",
        &pb::ListRecoveryFoldersRequest {
            current_organization_id: Some("org-rec".to_owned()),
            accessible_organizations: None,
        },
    )
    .unwrap();
    assert_eq!(folders.recovery_folders.len(), 1);
    assert_eq!(folders.recovery_folders[0].container_id, "ctr-dormant");
    let revision = folders.recovery_folders[0].revision.clone();

    // Revision mismatch returns discarded: false and does NOT bump slice revisions.
    let explorer_rev = slice_rev(&host, &mut state, "explorer");
    let discard_method = "tearleads.engine.v1.EngineContainerService/DiscardRecoveryFolder";
    let wrong_discard: pb::DiscardRecoveryFolderResponse = call_proto(
        &host,
        &mut state,
        discard_method,
        &pb::DiscardRecoveryFolderRequest {
            container_id: "ctr-dormant".to_owned(),
            organization_id: "org-rec".to_owned(),
            expected_revision: "wrong-revision".to_owned(),
        },
    )
    .unwrap();
    assert!(!wrong_discard.discarded);
    assert_eq!(slice_rev(&host, &mut state, "explorer"), explorer_rev);

    // Matching revision discards the folder, bumps slices, and clears recoveryFolderCount.
    let ok_discard: pb::DiscardRecoveryFolderResponse = call_proto(
        &host,
        &mut state,
        discard_method,
        &pb::DiscardRecoveryFolderRequest {
            container_id: "ctr-dormant".to_owned(),
            organization_id: "org-rec".to_owned(),
            expected_revision: revision,
        },
    )
    .unwrap();
    assert!(ok_discard.discarded);
    assert_eq!(slice_rev(&host, &mut state, "explorer"), explorer_rev + 1);
    assert_eq!(explorer_counts(&host, &mut state, "org-rec").1, 0);
}
