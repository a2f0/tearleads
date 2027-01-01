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

    let mut edit = |edit| {
        apply_doc_session_edit(h, "oplog-doc-1", edit, DocumentSessionCommitMode::Immediate)
            .map(|_| ())
    };
    edit(document_session_edit::Edit::SetField(SetFieldSessionEdit {
        key: "firstName".to_owned(),
        value: Some("Grace".to_owned()),
    }))?;
    edit(document_session_edit::Edit::UpsertRow(
        UpsertRowSessionEdit {
            row_id: "row-1".to_owned(),
            fields: HashMap::from([("email".to_owned(), "grace@v2".to_owned())]),
            replace_all_fields: false,
            user_id: Some("user-bob".to_owned()),
            at: None,
        },
    ))?;
    edit(document_session_edit::Edit::SpliceText(
        SpliceTextSessionEdit {
            pos: 6,
            delete_len: 7,
            insert: String::new(),
            encoding: TextSpliceEncoding::Unicode.into(),
        },
    ))?;
    edit(document_session_edit::Edit::DeleteRow(
        DeleteRowSessionEdit {
            row_id: "row-1".to_owned(),
        },
    ))?;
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

/// What the four inspections answer about the fixture's document, as of `stop_index`.
struct Inspected {
    field: InspectFieldHistoryResponse,
    row: InspectRowHistoryResponse,
    regions: InspectDeletedRegionsResponse,
    rows: InspectDeletedRowsResponse,
}

fn inspect_fixture(stop_index: Option<i64>) -> TestRes<Inspected> {
    let mut h = ProtoHarness::open_migrated()?;
    seed_oplog_rpc_fixture(&mut h)?;
    let local_id = "oplog-doc-1".to_owned();
    let rpc = |op: &str| format!("tearleads.engine.v1.EngineDocumentService/{op}");
    let inspected = Inspected {
        field: h.call(
            &rpc("InspectFieldHistory"),
            &InspectFieldHistoryRequest {
                local_id: local_id.clone(),
                field_key: "firstName".to_owned(),
                app_kind: None,
                stop_index,
            },
        )?,
        row: h.call(
            &rpc("InspectRowHistory"),
            &InspectRowHistoryRequest {
                local_id: local_id.clone(),
                row_id: "row-1".to_owned(),
                app_kind: None,
                stop_index,
            },
        )?,
        regions: h.call(
            &rpc("InspectDeletedRegions"),
            &InspectDeletedRegionsRequest {
                local_id: local_id.clone(),
                app_kind: None,
                stop_index,
            },
        )?,
        rows: h.call(
            &rpc("InspectDeletedRows"),
            &InspectDeletedRowsRequest {
                local_id: local_id.clone(),
                app_kind: None,
                stop_index,
            },
        )?,
    };
    for answered in [
        &inspected.field.local_id,
        &inspected.row.local_id,
        &inspected.regions.local_id,
        &inspected.rows.local_id,
    ] {
        assert_eq!(answered, &local_id);
    }
    assert_eq!(inspected.field.field_key, "firstName");
    assert_eq!(inspected.row.row_id, "row-1");
    Ok(inspected)
}

#[test]
fn proto_oplog_blame_rpcs_return_field_history_row_history_and_tombstones() -> TestRes<()> {
    let found = inspect_fixture(None)?;

    let fields = &found.field.entries;
    assert_eq!(fields.len(), 2);
    assert_eq!(fields[0].value.as_deref(), Some("Ada"));
    assert_eq!(user_of(fields[0].writer.as_ref()), Some("user-alice"));
    assert_eq!(fields[1].value.as_deref(), Some("Grace"));
    assert_eq!(user_of(fields[1].writer.as_ref()), Some("user-bob"));

    assert_eq!(actions(&found.row), ["created", "updated", "deleted"]);

    let regions = &found.regions.regions;
    assert_eq!(regions.len(), 1);
    assert_eq!(regions[0].text, "secret ");
    assert_eq!(user_of(regions[0].author.as_ref()), Some("user-alice"));
    assert_eq!(user_of(regions[0].deleter.as_ref()), Some("user-bob"));

    let rows = &found.rows.rows;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].row_id, "row-1");
    assert_eq!(
        rows[0].fields.get("email").map(String::as_str),
        Some("grace@v2")
    );
    assert_eq!(user_of(rows[0].created_by.as_ref()), Some("user-alice"));
    assert_eq!(user_of(rows[0].deleted_by.as_ref()), Some("user-bob"));
    Ok(())
}

fn actions(row: &InspectRowHistoryResponse) -> Vec<&str> {
    row.entries.iter().map(|e| e.action.as_str()).collect()
}

/// The document was made at the first stop. All else happened later.
#[test]
fn proto_oplog_blame_rpcs_answer_as_of_the_stop_they_name() -> TestRes<()> {
    let found = inspect_fixture(Some(0))?;
    let values: Vec<_> = (found.field.entries.iter())
        .map(|e| e.value.as_deref())
        .collect();
    assert_eq!(values, [Some("Ada")]);
    assert_eq!(actions(&found.row), ["created"]);
    assert_eq!(found.regions.regions, []);
    assert_eq!(found.rows.rows, []);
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
