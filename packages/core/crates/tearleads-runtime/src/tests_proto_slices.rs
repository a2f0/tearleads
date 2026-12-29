use std::collections::BTreeMap;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, replace_document_verified_attribution,
};
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_proto::engine::v1::{
    ApplyDocumentSessionEditRequest, ApplyDocumentSessionEditResponse, ApplySessionEditOperation,
    ContactsSliceParams, DocumentHistorySliceParams, DocumentSessionCommitMode,
    DocumentSessionEdit, DocumentSessionSliceParams, ExplorerSliceParams, GetSliceSnapshotRequest,
    GetSliceSnapshotResponse, InspectDocumentBlameRequest, InspectDocumentBlameResponse,
    InspectDocumentHistoryRequest, InspectDocumentHistoryResponse, ListDocumentAttributionRequest,
    ListDocumentAttributionResponse, ListSliceRevisionsRequest, ListSliceRevisionsResponse,
    MigrateSchemaRequest, MigrateSchemaResponse, NullableStringValue, OpenDocumentSessionRequest,
    OpenDocumentSessionResponse, SaveDocumentRequest, SaveDocumentResponse, SetOrgSyncPauseRequest,
    SetOrgSyncPauseResponse, SetTextSessionEdit, UpsertContainerRequest, UpsertContainerResponse,
    apply_document_session_edit_request, document_session_edit, get_slice_snapshot_request,
    get_slice_snapshot_response,
};

use crate::host_bridge::HostStoragePort;
use crate::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;

fn slice_rev_map(h: &mut ProtoHarness) -> TestRes<BTreeMap<String, u64>> {
    let resp: ListSliceRevisionsResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &ListSliceRevisionsRequest {},
    )?;
    Ok(resp
        .revisions
        .into_iter()
        .map(|entry| (entry.slice, entry.revision))
        .collect())
}

fn assert_bumped_only(
    before: &BTreeMap<String, u64>,
    after: &BTreeMap<String, u64>,
    expected_bumped: &[&str],
) {
    assert_eq!(before.len(), after.len());
    for (slice, &prev) in before {
        let next = after[slice];
        let delta = u64::from(expected_bumped.contains(&slice.as_str()));
        assert_eq!(next, prev + delta, "slice {slice} revision mismatch");
    }
}

fn upsert_slice_folder(h: &mut ProtoHarness) -> TestRes<()> {
    let _: UpsertContainerResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &UpsertContainerRequest {
            id: "ctr-slice-1".to_owned(),
            organization_id: "org-slice-1".to_owned(),
            display_name: Some("Slice Folder".to_owned()),
            ..Default::default()
        },
    )?;
    Ok(())
}

fn save_doc_proto(
    h: &mut ProtoHarness,
    local_id: &str,
    kind: &str,
    text: Option<&str>,
    fields: &[(&str, &str)],
) -> TestRes<()> {
    let fields = fields
        .iter()
        .map(|(k, v)| {
            (
                (*k).to_owned(),
                NullableStringValue {
                    value: Some((*v).to_owned()),
                },
            )
        })
        .collect();
    let mut req = SaveDocumentRequest::default();
    req.local_id = local_id.to_owned();
    req.container_id = Some("ctr-slice-1".to_owned());
    req.document_kind = Some(kind.to_owned());
    req.runtime_peer_seed = "slice-seed-1".to_owned();
    req.text = text.map(str::to_owned);
    req.fields = fields;
    let _: SaveDocumentResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &req,
    )?;
    Ok(())
}

#[test]
fn proto_slice_revisions_isolate_container_contact_and_org_mutations() -> TestRes<()> {
    let mut h = ProtoHarness::open()?;

    let r0 = slice_rev_map(&mut h)?;
    assert_eq!(r0.len(), 10);
    assert!(r0.values().all(|&rev| rev == 0));

    let _: MigrateSchemaResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    )?;
    let r1 = slice_rev_map(&mut h)?;
    assert!(r1.values().all(|&rev| rev == 1));

    upsert_slice_folder(&mut h)?;
    let r2 = slice_rev_map(&mut h)?;
    assert_bumped_only(
        &r1,
        &r2,
        &["explorer", "favorites", "org-manager", "system-monitor"],
    );

    save_doc_proto(
        &mut h,
        "contact-slice-1",
        "contact",
        None,
        &[("firstName", "Ada"), ("lastName", "Lovelace")],
    )?;
    let r3 = slice_rev_map(&mut h)?;
    assert_bumped_only(
        &r2,
        &r3,
        &[
            "explorer",
            "document-session",
            "document-history",
            "favorites",
            "sync-queues",
            "system-monitor",
            "contacts",
        ],
    );

    let _: SetOrgSyncPauseResponse = h.call(
        "tearleads.engine.v1.EngineOrgService/SetOrgSyncPause",
        &SetOrgSyncPauseRequest {
            organization_id: "org-slice-1".to_owned(),
            paused: true,
            resume_nonce: None,
        },
    )?;
    let r4 = slice_rev_map(&mut h)?;
    assert_bumped_only(
        &r3,
        &r4,
        &["runtime", "org-manager", "sync-queues", "system-monitor"],
    );

    let contacts_snap: GetSliceSnapshotResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::Contacts(
                ContactsSliceParams {
                    container_id: None,
                    limit: None,
                },
            )),
        },
    )?;
    assert_eq!(contacts_snap.revision, r4["contacts"]);
    assert!(matches!(
        contacts_snap.state,
        Some(get_slice_snapshot_response::State::Contacts(ref state))
            if state.contacts.len() == 1 && state.contacts[0].first_name == "Ada"
    ));
    assert_bumped_only(&r4, &slice_rev_map(&mut h)?, &[]);

    Ok(())
}

#[test]
fn proto_slice_revisions_isolate_stage_only_session_edits_and_snapshots() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    upsert_slice_folder(&mut h)?;
    save_doc_proto(&mut h, "note-slice-1", "note", Some("Initial"), &[])?;

    let mut open_req = OpenDocumentSessionRequest::default();
    open_req.local_id = "note-slice-1".to_owned();
    open_req.runtime_peer_seed = "slice-seed-1".to_owned();
    let _: OpenDocumentSessionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/OpenDocumentSession",
        &open_req,
    )?;
    let before = slice_rev_map(&mut h)?;

    let _: ApplyDocumentSessionEditResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/ApplyDocumentSessionEdit",
        &ApplyDocumentSessionEditRequest {
            local_id: "note-slice-1".to_owned(),
            operation: Some(
                apply_document_session_edit_request::Operation::EditOperation(
                    ApplySessionEditOperation {
                        edit: Some(DocumentSessionEdit {
                            edit: Some(document_session_edit::Edit::SetText(SetTextSessionEdit {
                                text: "Draft edit".to_owned(),
                            })),
                        }),
                        commit_mode: DocumentSessionCommitMode::StageOnly.into(),
                        user_id: Some("user-1".to_owned()),
                        base_version: None,
                    },
                ),
            ),
            encryption: None,
        },
    )?;
    let after = slice_rev_map(&mut h)?;
    assert_bumped_only(&before, &after, &["document-session"]);

    let explorer_snap: GetSliceSnapshotResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::Explorer(
                ExplorerSliceParams {
                    organization_id: None,
                    container_id: Some("ctr-slice-1".to_owned()),
                    search_query: None,
                    limit: None,
                },
            )),
        },
    )?;
    assert_eq!(explorer_snap.revision, after["explorer"]);
    assert!(matches!(
        explorer_snap.state,
        Some(get_slice_snapshot_response::State::Explorer(ref state))
            if state.documents.len() == 1
    ));
    assert_bumped_only(&after, &slice_rev_map(&mut h)?, &[]);

    Ok(())
}

fn seed_alice_note_attribution(h: &ProtoHarness, local_id: &str, peer_id: String) -> TestRes<()> {
    let mut storage = HostStoragePort::new(&h.host);
    replace_document_verified_attribution(
        &mut storage,
        DOCUMENTS_APP_KIND,
        local_id,
        &[IncomingAttributionUpdate {
            update_id: "upd-attr-1".to_owned(),
            writer_user_id: "user-alice".to_owned(),
            writer_device_id: "dev-alice".to_owned(),
            writer_key_fingerprint: "fp-alice".to_owned(),
            authority_kind: AttributionAuthorityKind::Direct,
            signed_at: "2026-04-10T10:00:00Z".to_owned(),
            server_created_at: "2026-04-10T10:00:01Z".to_owned(),
            transparency: TransparencyProofCoords::default(),
            spans: vec![IncomingAttributionSpan {
                peer_id,
                start_counter: 0,
                end_counter: 17,
            }],
        }],
    )?;
    Ok(())
}

fn assert_note_slices_include_alice_attribution(
    h: &mut ProtoHarness,
    local_id: &str,
    peer_id: &str,
) -> TestRes<()> {
    let session_snap: GetSliceSnapshotResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::DocumentSession(
                DocumentSessionSliceParams {
                    local_id: Some(local_id.to_owned()),
                },
            )),
        },
    )?;
    let Some(get_slice_snapshot_response::State::DocumentSession(session_state)) =
        session_snap.state
    else {
        return Err("expected DocumentSession slice".into());
    };
    assert_eq!(session_state.attribution_spans.len(), 1);
    assert_eq!(
        session_state
            .peer_writers
            .get(peer_id)
            .map(|w| w.writer_user_id.as_str()),
        Some("user-alice")
    );

    let history_after_snap: GetSliceSnapshotResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::DocumentHistory(
                DocumentHistorySliceParams {
                    local_id: Some(local_id.to_owned()),
                    include_payloads: false,
                    limit: Some(10),
                },
            )),
        },
    )?;
    let Some(get_slice_snapshot_response::State::DocumentHistory(history_after)) =
        history_after_snap.state
    else {
        return Err("expected DocumentHistory slice".into());
    };
    assert_eq!(history_after.attribution_spans.len(), 1);
    assert_eq!(
        history_after.attribution_spans[0].server_created_at,
        "2026-04-10T10:00:01Z"
    );
    Ok(())
}

#[test]
fn proto_slices_and_list_document_attribution_read_sqlite_ledger() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    upsert_slice_folder(&mut h)?;
    save_doc_proto(
        &mut h,
        "note-attr-1",
        "note",
        Some("Hello attribution"),
        &[],
    )?;

    let mut hist_req = InspectDocumentHistoryRequest::default();
    hist_req.local_id = "note-attr-1".to_owned();
    let history_before: InspectDocumentHistoryResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/InspectDocumentHistory",
        &hist_req,
    )?;
    let peer_id = history_before
        .stops
        .first()
        .map(|s| s.peer_id.clone())
        .ok_or("missing history stop peer")?;

    let history_slice_before: GetSliceSnapshotResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::DocumentHistory(
                DocumentHistorySliceParams {
                    local_id: Some("note-attr-1".to_owned()),
                    include_payloads: false,
                    limit: Some(10),
                },
            )),
        },
    )?;
    let Some(get_slice_snapshot_response::State::DocumentHistory(slice_before)) =
        history_slice_before.state
    else {
        return Err("expected DocumentHistory slice".into());
    };
    assert_eq!(slice_before.attribution_spans.len(), 0);

    seed_alice_note_attribution(&h, "note-attr-1", peer_id.clone())?;

    let listed: ListDocumentAttributionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/ListDocumentAttribution",
        &ListDocumentAttributionRequest {
            local_id: "note-attr-1".to_owned(),
            app_kind: None,
        },
    )?;
    assert_eq!(listed.local_id, "note-attr-1");
    assert_eq!(listed.spans.len(), 1);
    assert_eq!(listed.spans[0].writer_user_id, "user-alice");
    assert_eq!(listed.spans[0].authority_kind, "direct");
    assert_eq!(listed.spans[0].server_created_at, "2026-04-10T10:00:01Z");
    assert_eq!(listed.contributors.len(), 1);
    assert_eq!(listed.contributors[0].writer_user_id, "user-alice");
    assert_eq!(listed.contributors[0].op_count, 17);
    assert_eq!(
        listed
            .peer_writers
            .get(&peer_id)
            .map(|w| w.writer_user_id.as_str()),
        Some("user-alice")
    );

    let blame: InspectDocumentBlameResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectDocumentBlame",
        &InspectDocumentBlameRequest {
            local_id: "note-attr-1".to_owned(),
            stop_index: None,
            app_kind: None,
            max_characters: None,
        },
    )?;
    let report = blame.blame.ok_or("missing blame report")?;
    assert_eq!(report.contributors.len(), 1);
    assert_eq!(report.contributors[0].writer_user_id, "user-alice");
    let text_blame = report.text_blame.ok_or("missing text blame")?;
    assert_eq!(text_blame.unattributed_character_count, 0);
    assert_eq!(text_blame.writers.len(), 1);
    assert_eq!(text_blame.writers[0].writer_user_id, "user-alice");

    assert_note_slices_include_alice_attribution(&mut h, "note-attr-1", &peer_id)
}

fn fetch_document_session_slice(
    h: &mut ProtoHarness,
    local_id: &str,
) -> TestRes<tearleads_proto::engine::v1::DocumentSessionSliceState> {
    let snap: GetSliceSnapshotResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::DocumentSession(
                DocumentSessionSliceParams {
                    local_id: Some(local_id.to_owned()),
                },
            )),
        },
    )?;
    match snap.state {
        Some(get_slice_snapshot_response::State::DocumentSession(state)) => Ok(state),
        _ => Err("expected DocumentSession slice".into()),
    }
}

#[test]
fn proto_document_session_slice_exposes_pre_v36_attribution_baseline_peers() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    upsert_slice_folder(&mut h)?;
    save_doc_proto(&mut h, "pre-v36-doc", "note", Some("Pre-v36 note"), &[])?;
    let initial_vv = fetch_document_session_slice(&mut h, "pre-v36-doc")?
        .document
        .ok_or("missing saved doc")?
        .version_vector
        .clone();
    let mut hist_req = InspectDocumentHistoryRequest::default();
    hist_req.local_id = "pre-v36-doc".to_owned();
    let history: InspectDocumentHistoryResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/InspectDocumentHistory",
        &hist_req,
    )?;
    let peer_id = history
        .stops
        .first()
        .map(|s| s.peer_id.clone())
        .ok_or("missing history stop peer")?;

    // Rewind the DB to pre-v36 synced state and re-run `MigrateSchema` so the
    // real v36 migration populates `attribution_baseline_version`.
    {
        let mut storage = HostStoragePort::new(&h.host);
        let _ = storage.exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET document_id = 'srv-pre-v36', committed_version = ?1 WHERE app_kind = 'documents' AND local_id = 'pre-v36-doc'"#.to_owned(),
            bindings: vec![SqlValue::Text(initial_vv.clone())],
        })?;
        let _ = storage.exec(&SqlQuery {
            sql: r#"INSERT OR REPLACE INTO "document_sync_progress" (app_kind, local_id, document_id, through_update_id, through_version, attribution_baseline_version) VALUES ('documents', 'pre-v36-doc', 'srv-pre-v36', 'u-pre', ?1, NULL)"#.to_owned(),
            bindings: vec![SqlValue::Text(initial_vv)],
        })?;
        let _ = storage.exec(&SqlQuery {
            sql: r#"DROP TABLE "document_verified_attribution""#.to_owned(),
            bindings: Vec::new(),
        })?;
        let _ = storage.exec(&SqlQuery {
            sql: r#"DELETE FROM "local_schema_migrations" WHERE version >= 36"#.to_owned(),
            bindings: Vec::new(),
        })?;
    }

    let _: MigrateSchemaResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    )?;

    let upgraded = fetch_document_session_slice(&mut h, "pre-v36-doc")?;
    assert_eq!(upgraded.attribution_baseline_peers, vec![peer_id.clone()]);
    assert_eq!(upgraded.peer_writers.len(), 0);

    seed_alice_note_attribution(&h, "pre-v36-doc", peer_id.clone())?;
    let backfilled = fetch_document_session_slice(&mut h, "pre-v36-doc")?;
    assert_eq!(backfilled.attribution_baseline_peers.len(), 0);
    assert_eq!(
        backfilled
            .peer_writers
            .get(&peer_id)
            .map(|w| w.writer_user_id.as_str()),
        Some("user-alice")
    );
    Ok(())
}
