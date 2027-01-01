use std::collections::HashMap;

use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, replace_document_verified_attribution,
};
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_proto::engine::v1::{
    CloseDocumentSessionRequest, CloseDocumentSessionResponse, DeleteRowSessionEdit,
    DocumentRowInput, DocumentSessionCommitMode, InspectDeletedRegionsRequest,
    InspectDeletedRegionsResponse, InspectDeletedRowsRequest, InspectDeletedRowsResponse,
    InspectDocumentHistoryRequest, InspectDocumentHistoryResponse, InspectFieldHistoryRequest,
    InspectFieldHistoryResponse, InspectRowHistoryRequest, InspectRowHistoryResponse,
    NullableStringValue, OpenDocumentSessionRequest, OpenDocumentSessionResponse,
    SaveDocumentRequest, SetFieldSessionEdit, SpliceTextSessionEdit, TextSpliceEncoding,
    UpsertRowSessionEdit, document_session_edit,
};

use crate::containers::tests_proto_containers::TestRes;
use crate::documents::tests_proto_sessions::{apply_doc_session_edit, sess_rpc};
use crate::host_bridge::HostStoragePort;
use crate::test_host::save_doc_proto_req;
use crate::tests_proto_calls::user_of;
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_slices::upsert_slice_folder;

fn record_verified_span(
    h: &mut ProtoHarness,
    local_id: &str,
    updates: &[IncomingAttributionUpdate],
) -> TestRes<()> {
    let mut storage = HostStoragePort::new(&h.host);
    let _ =
        replace_document_verified_attribution(&mut storage, DOCUMENTS_APP_KIND, local_id, updates)?;
    Ok(())
}

fn make_update(
    update_id: &str,
    user: &str,
    peer_id: String,
    start_counter: i32,
    end_counter: i32,
) -> IncomingAttributionUpdate {
    IncomingAttributionUpdate {
        update_id: update_id.to_owned(),
        writer_user_id: user.to_owned(),
        writer_device_id: format!("dev-{user}"),
        writer_key_fingerprint: format!("fp-{user}"),
        authority_kind: AttributionAuthorityKind::Direct,
        signed_at: "2026-04-12T10:00:00Z".to_owned(),
        server_created_at: "2026-04-12T10:00:01Z".to_owned(),
        transparency: TransparencyProofCoords::default(),
        spans: vec![IncomingAttributionSpan::plain(
            peer_id,
            start_counter,
            end_counter,
        )],
    }
}

fn seed_oplog_rpc_fixture(h: &mut ProtoHarness) -> TestRes<()> {
    upsert_slice_folder(h)?;

    let mut fields = HashMap::new();
    let _ = fields.insert(
        "firstName".to_owned(),
        NullableStringValue {
            value: Some("Ada".to_owned()),
        },
    );
    let mut row_fields = HashMap::new();
    let _ = row_fields.insert("email".to_owned(), "ada@v1".to_owned());
    let mut save = SaveDocumentRequest::default();
    save.local_id = "oplog-doc-1".to_owned();
    save.container_id = Some("ctr-slice-1".to_owned());
    save.document_kind = Some("contact".to_owned());
    save.runtime_peer_seed = "seed-alice-oplog".to_owned();
    save.text = Some("Hello secret world".to_owned());
    save.fields = fields;
    save.rows = vec![DocumentRowInput {
        id: "row-1".to_owned(),
        fields: row_fields,
    }];
    h.save_document(&save)?;

    let mut open_req = OpenDocumentSessionRequest::default();
    open_req.local_id = "oplog-doc-1".to_owned();
    open_req.runtime_peer_seed = "seed-bob-oplog".to_owned();
    open_req.user_id = Some("user-bob".to_owned());
    let _: OpenDocumentSessionResponse = h.call(&sess_rpc("OpenDocumentSession"), &open_req)?;

    let _ = apply_doc_session_edit(
        h,
        "oplog-doc-1",
        document_session_edit::Edit::SetField(SetFieldSessionEdit {
            key: "firstName".to_owned(),
            value: Some("Grace".to_owned()),
        }),
        DocumentSessionCommitMode::Immediate,
    )?;
    let _ = apply_doc_session_edit(
        h,
        "oplog-doc-1",
        document_session_edit::Edit::UpsertRow(UpsertRowSessionEdit {
            row_id: "row-1".to_owned(),
            fields: HashMap::from([("email".to_owned(), "grace@v2".to_owned())]),
            replace_all_fields: false,
            user_id: Some("user-bob".to_owned()),
            at: None,
        }),
        DocumentSessionCommitMode::Immediate,
    )?;
    let _ = apply_doc_session_edit(
        h,
        "oplog-doc-1",
        document_session_edit::Edit::SpliceText(SpliceTextSessionEdit {
            pos: 6,
            delete_len: 7,
            insert: String::new(),
            encoding: TextSpliceEncoding::Unicode.into(),
        }),
        DocumentSessionCommitMode::Immediate,
    )?;
    let _ = apply_doc_session_edit(
        h,
        "oplog-doc-1",
        document_session_edit::Edit::DeleteRow(DeleteRowSessionEdit {
            row_id: "row-1".to_owned(),
        }),
        DocumentSessionCommitMode::Immediate,
    )?;
    let _: CloseDocumentSessionResponse = h.call(
        &sess_rpc("CloseDocumentSession"),
        &CloseDocumentSessionRequest {
            local_id: "oplog-doc-1".to_owned(),
            discard_unsaved: false,
        },
    )?;

    let mut hist_req = InspectDocumentHistoryRequest::default();
    hist_req.local_id = "oplog-doc-1".to_owned();
    let hist: InspectDocumentHistoryResponse =
        h.call(&sess_rpc("InspectDocumentHistory"), &hist_req)?;
    let alice_peer = hist.stops[0].peer_id.clone();
    let alice_end = hist.stops[0].end_counter;
    let bob_stop = hist.stops.last().ok_or("missing bob stop")?;
    let bob_peer = bob_stop.peer_id.clone();
    let bob_end = bob_stop.end_counter;
    record_verified_span(
        h,
        "oplog-doc-1",
        &[
            make_update("u1", "user-alice", alice_peer, 0, alice_end),
            make_update("u2", "user-bob", bob_peer, 0, bob_end),
        ],
    )
}

#[test]
fn proto_oplog_blame_rpcs_return_field_history_row_history_and_tombstones() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    seed_oplog_rpc_fixture(&mut h)?;

    let fh: InspectFieldHistoryResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectFieldHistory",
        &InspectFieldHistoryRequest {
            local_id: "oplog-doc-1".to_owned(),
            field_key: "firstName".to_owned(),
            app_kind: None,
            stop_index: None,
        },
    )?;
    assert_eq!(fh.entries.len(), 2);
    assert_eq!(fh.entries[0].value.as_deref(), Some("Ada"));
    assert_eq!(user_of(fh.entries[0].writer.as_ref()), Some("user-alice"));
    assert_eq!(fh.entries[1].value.as_deref(), Some("Grace"));
    assert_eq!(user_of(fh.entries[1].writer.as_ref()), Some("user-bob"));

    let rh: InspectRowHistoryResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectRowHistory",
        &InspectRowHistoryRequest {
            local_id: "oplog-doc-1".to_owned(),
            row_id: "row-1".to_owned(),
            app_kind: None,
            stop_index: None,
        },
    )?;
    let actions: Vec<&str> = rh.entries.iter().map(|e| e.action.as_str()).collect();
    assert_eq!(actions, vec!["created", "updated", "deleted"]);

    let dr: InspectDeletedRegionsResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectDeletedRegions",
        &InspectDeletedRegionsRequest {
            local_id: "oplog-doc-1".to_owned(),
            app_kind: None,
            stop_index: None,
        },
    )?;
    assert_eq!(dr.regions.len(), 1);
    assert_eq!(dr.regions[0].text, "secret ");
    assert_eq!(user_of(dr.regions[0].author.as_ref()), Some("user-alice"));
    assert_eq!(user_of(dr.regions[0].deleter.as_ref()), Some("user-bob"));

    let drows: InspectDeletedRowsResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectDeletedRows",
        &InspectDeletedRowsRequest {
            local_id: "oplog-doc-1".to_owned(),
            app_kind: None,
            stop_index: None,
        },
    )?;
    assert_eq!(drows.rows.len(), 1);
    assert_eq!(drows.rows[0].row_id, "row-1");
    assert_eq!(
        drows.rows[0].fields.get("email").map(String::as_str),
        Some("grace@v2")
    );
    assert_eq!(
        user_of(drows.rows[0].created_by.as_ref()),
        Some("user-alice")
    );
    assert_eq!(user_of(drows.rows[0].deleted_by.as_ref()), Some("user-bob"));
    Ok(())
}

/// The document was made at the first stop. All else happened later.
#[test]
fn proto_oplog_blame_rpcs_answer_as_of_the_stop_they_name() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    seed_oplog_rpc_fixture(&mut h)?;
    let local_id = "oplog-doc-1".to_owned();

    let field: InspectFieldHistoryResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectFieldHistory",
        &InspectFieldHistoryRequest {
            local_id: local_id.clone(),
            stop_index: Some(0),
            field_key: "firstName".to_owned(),
            ..Default::default()
        },
    )?;
    let values: Vec<_> = field.entries.iter().map(|e| e.value.as_deref()).collect();
    assert_eq!(
        (field.local_id, values),
        (local_id.clone(), vec![Some("Ada")])
    );

    let row: InspectRowHistoryResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectRowHistory",
        &InspectRowHistoryRequest {
            local_id: local_id.clone(),
            stop_index: Some(0),
            row_id: "row-1".to_owned(),
            ..Default::default()
        },
    )?;
    let actions: Vec<_> = row.entries.iter().map(|e| e.action.as_str()).collect();
    assert_eq!((row.local_id, actions), (local_id.clone(), vec!["created"]));

    let regions: InspectDeletedRegionsResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectDeletedRegions",
        &InspectDeletedRegionsRequest {
            local_id: local_id.clone(),
            stop_index: Some(0),
            ..Default::default()
        },
    )?;
    assert_eq!(
        (regions.local_id, regions.regions),
        (local_id.clone(), vec![])
    );

    let rows: InspectDeletedRowsResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectDeletedRows",
        &InspectDeletedRowsRequest {
            local_id: local_id.clone(),
            stop_index: Some(0),
            ..Default::default()
        },
    )?;
    assert_eq!((rows.local_id, rows.rows), (local_id, vec![]));
    Ok(())
}

#[test]
fn proto_inspect_document_blame_succeeds_above_100k_chars_unbounded() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    upsert_slice_folder(&mut h)?;

    let body = "Long prose line with UTF-8 and emoji 🚀.\n".repeat(2_600);
    let expected_chars = u64::try_from(body.chars().count())?;
    assert!(expected_chars > 100_000);

    h.save_document(&save_doc_proto_req(
        "large-blame-doc",
        "seed-large-1",
        Some("ctr-slice-1"),
        None,
        Some("note"),
        Some(&body),
    ))?;

    let resp = h.inspect_blame("large-blame-doc")?;
    let tb = resp
        .blame
        .ok_or("missing blame")?
        .text_blame
        .ok_or("expected unbounded text blame above 100k chars")?;
    assert_eq!(tb.total_character_count, expected_chars);
    Ok(())
}
