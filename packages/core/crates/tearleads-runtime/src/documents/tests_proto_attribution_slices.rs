use std::collections::HashMap;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, record_document_verified_attribution_with_baseline,
    replace_document_verified_attribution,
};
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_engine::sync::document_attribution::read_attribution_baseline_spans;
use tearleads_proto::engine::v1::{
    CloseDocumentSessionRequest, CloseDocumentSessionResponse, DocumentBlameReport,
    DocumentRowInput, DocumentSessionCommitMode, InspectDocumentBlameRequest,
    InspectDocumentBlameResponse, InspectDocumentHistoryRequest, InspectDocumentHistoryResponse,
    ListDocumentAttributionRequest, ListDocumentAttributionResponse, MigrateSchemaRequest,
    MigrateSchemaResponse, NullableStringValue, OpenDocumentSessionRequest,
    OpenDocumentSessionResponse, SaveDocumentRequest, SaveDocumentResponse, SetFieldSessionEdit,
    SetTextSessionEdit, SyncAuthorCredentials, SyncInitRequest, SyncInitResponse,
    SyncInstallCredentialsRequest, SyncInstallCredentialsResponse, SyncLogoutRequest,
    SyncLogoutResponse, SyncSetSessionRequest, SyncSetSessionResponse, document_session_edit,
};

use crate::containers::tests_proto_containers::TestRes;
use crate::documents::tests_proto_sessions::{apply_doc_session_edit, sess_rpc};
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_slices::{
    assert_bumped_only, fetch_document_session_slice, slice_rev_map, upsert_slice_folder,
};

fn save_mixed_contact_doc(
    h: &mut ProtoHarness,
    local_id: &str,
    text: &str,
    include_row: bool,
) -> TestRes<()> {
    let mut fields = HashMap::new();
    let _ = fields.insert(
        "firstName".to_owned(),
        NullableStringValue {
            value: Some("Ada".to_owned()),
        },
    );
    let rows = if include_row {
        let mut row_fields = HashMap::new();
        let _ = row_fields.insert("street".to_owned(), "1 Main".to_owned());
        vec![DocumentRowInput {
            id: "row-1".to_owned(),
            fields: row_fields,
        }]
    } else {
        Vec::new()
    };
    let mut req = SaveDocumentRequest::default();
    req.local_id = local_id.to_owned();
    req.container_id = Some("ctr-slice-1".to_owned());
    req.document_kind = Some("contact".to_owned());
    req.runtime_peer_seed = "mixed-seed-1".to_owned();
    req.text = Some(text.to_owned());
    req.fields = fields;
    req.rows = rows;
    let _: SaveDocumentResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &req,
    )?;
    Ok(())
}

pub(crate) fn rewind_doc_to_pre_v36_and_migrate(
    h: &mut ProtoHarness,
    local_id: &str,
    initial_vv: &str,
) -> TestRes<()> {
    {
        let mut storage = HostStoragePort::new(&h.host);
        let _ = storage.exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET document_id = 'srv-mixed-v36', committed_version = ?1 WHERE app_kind = 'documents' AND local_id = ?2"#.to_owned(),
            bindings: vec![
                SqlValue::Text(initial_vv.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })?;
        let _ = storage.exec(&SqlQuery {
            sql: r#"INSERT OR REPLACE INTO "document_sync_progress" (app_kind, local_id, document_id, through_update_id, through_version, attribution_baseline_version) VALUES ('documents', ?1, 'srv-mixed-v36', 'u-pre', ?2, NULL)"#.to_owned(),
            bindings: vec![
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(initial_vv.to_owned()),
            ],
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
    Ok(())
}

fn assert_blame_omits_peer_level_but_keeps_post_v36_spans(
    report: &DocumentBlameReport,
    expected_post_ops: u64,
) -> TestRes<()> {
    assert_eq!(report.contributors.len(), 1);
    assert_eq!(report.contributors[0].writer_user_id, "user-alice");
    assert_eq!(report.contributors[0].op_count, expected_post_ops);

    let first_name = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "firstName")
        .ok_or("missing firstName field blame")?;
    assert!(first_name.writer_user_id.is_none());

    let row = report.row_blame.first().ok_or("missing row-1 blame")?;
    assert_eq!(row.row_id, "row-1");
    assert!(row.created_by.is_none());
    assert!(row.updated_by.is_none());
    assert!(row.field_blame.iter().all(|c| c.writer_user_id.is_none()));

    let tb = report.text_blame.as_ref().ok_or("missing text blame")?;
    assert_eq!(tb.writers.len(), 1);
    assert_eq!(tb.writers[0].writer_user_id, "user-alice");
    assert_eq!(tb.writers[0].character_count, 5);
    assert_eq!(tb.unattributed_character_count, 3);
    Ok(())
}

fn assert_blame_credits_alice_after_backfill(report: &DocumentBlameReport) -> TestRes<()> {
    let first_name = report
        .field_blame
        .iter()
        .find(|f| f.field_key == "firstName")
        .ok_or("missing firstName field blame")?;
    assert_eq!(first_name.writer_user_id.as_deref(), Some("user-alice"));
    let row = report.row_blame.first().ok_or("missing row-1 blame")?;
    assert_eq!(
        row.created_by.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("user-alice")
    );
    assert_eq!(
        row.updated_by.as_ref().map(|w| w.writer_user_id.as_str()),
        Some("user-alice")
    );
    assert!(
        row.field_blame
            .iter()
            .any(|c| c.field_key == "street" && c.writer_user_id.as_deref() == Some("user-alice"))
    );
    Ok(())
}

fn inspect_blame_and_history_reports(
    h: &mut ProtoHarness,
    local_id: &str,
) -> TestRes<(DocumentBlameReport, DocumentBlameReport)> {
    let blame_resp: InspectDocumentBlameResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectDocumentBlame",
        &InspectDocumentBlameRequest {
            local_id: local_id.to_owned(),
            stop_index: None,
            app_kind: None,
            max_characters: None,
        },
    )?;
    let mut hist_req = InspectDocumentHistoryRequest::default();
    hist_req.local_id = local_id.to_owned();
    hist_req.include_blame = Some(true);
    let hist_resp: InspectDocumentHistoryResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/InspectDocumentHistory",
        &hist_req,
    )?;
    Ok((
        blame_resp
            .blame
            .ok_or("missing InspectDocumentBlame report")?,
        hist_resp
            .blame
            .ok_or("missing InspectDocumentHistory blame report")?,
    ))
}

fn make_alice_update(
    update_id: &str,
    peer_id: String,
    start_counter: i32,
    end_counter: i32,
) -> IncomingAttributionUpdate {
    IncomingAttributionUpdate {
        update_id: update_id.to_owned(),
        writer_user_id: "user-alice".to_owned(),
        writer_device_id: "dev-alice".to_owned(),
        writer_key_fingerprint: "fp-alice".to_owned(),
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

fn assert_backfilled_alice_on_all_four_rpcs(
    h: &mut ProtoHarness,
    local_id: &str,
    peer_id: &str,
) -> TestRes<()> {
    let session_after = fetch_document_session_slice(h, local_id)?;
    assert_eq!(session_after.attribution_baseline_peers.len(), 0);
    assert_eq!(
        session_after
            .peer_writers
            .get(peer_id)
            .map(|w| w.writer_user_id.as_str()),
        Some("user-alice")
    );
    let listed_after: ListDocumentAttributionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/ListDocumentAttribution",
        &ListDocumentAttributionRequest {
            local_id: local_id.to_owned(),
            app_kind: None,
        },
    )?;
    assert_eq!(
        listed_after
            .peer_writers
            .get(peer_id)
            .map(|w| w.writer_user_id.as_str()),
        Some("user-alice")
    );
    let (blame_after, hist_after) = inspect_blame_and_history_reports(h, local_id)?;
    assert_blame_credits_alice_after_backfill(&blame_after)?;
    assert_blame_credits_alice_after_backfill(&hist_after)?;
    Ok(())
}

fn apply_post_v36_text_and_field_edits(h: &mut ProtoHarness, local_id: &str) -> TestRes<()> {
    let mut open_req = OpenDocumentSessionRequest::default();
    open_req.local_id = local_id.to_owned();
    open_req.runtime_peer_seed = "mixed-seed-1".to_owned();
    let _: OpenDocumentSessionResponse = h.call(&sess_rpc("OpenDocumentSession"), &open_req)?;
    let _ = apply_doc_session_edit(
        h,
        local_id,
        document_session_edit::Edit::SetText(SetTextSessionEdit {
            text: "Pre+Post".to_owned(),
        }),
        DocumentSessionCommitMode::Immediate,
    )?;
    let _ = apply_doc_session_edit(
        h,
        local_id,
        document_session_edit::Edit::SetField(SetFieldSessionEdit {
            key: "lastName".to_owned(),
            value: Some("Lovelace".to_owned()),
        }),
        DocumentSessionCommitMode::Immediate,
    )?;
    let _: CloseDocumentSessionResponse = h.call(
        &sess_rpc("CloseDocumentSession"),
        &CloseDocumentSessionRequest {
            local_id: local_id.to_owned(),
            discard_unsaved: false,
        },
    )?;
    Ok(())
}

#[test]
fn proto_pre_v36_baseline_peer_with_post_v36_span_is_omitted_from_all_peer_level_rpcs()
-> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    upsert_slice_folder(&mut h)?;
    save_mixed_contact_doc(&mut h, "mixed-v36-doc", "Pre", true)?;
    let initial_vv = fetch_document_session_slice(&mut h, "mixed-v36-doc")?
        .document
        .ok_or("missing saved doc")?
        .version_vector
        .clone();
    rewind_doc_to_pre_v36_and_migrate(&mut h, "mixed-v36-doc", &initial_vv)?;
    apply_post_v36_text_and_field_edits(&mut h, "mixed-v36-doc")?;

    let mut hist_req = InspectDocumentHistoryRequest::default();
    hist_req.local_id = "mixed-v36-doc".to_owned();
    let history: InspectDocumentHistoryResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/InspectDocumentHistory",
        &hist_req,
    )?;
    let last_stop = history.stops.last().ok_or("missing post-v36 stop")?;
    let peer_id = last_stop.peer_id.clone();
    let post_end = last_stop.end_counter;

    let pre_end = {
        let mut storage = HostStoragePort::new(&h.host);
        let baseline =
            read_attribution_baseline_spans(&mut storage, DOCUMENTS_APP_KIND, "mixed-v36-doc")?;
        let base_span = baseline
            .iter()
            .find(|s| s.peer_id == peer_id)
            .ok_or("missing baseline span for peer")?;
        let pre_end = base_span.end_counter;
        assert!(post_end > pre_end);
        let _ = record_document_verified_attribution_with_baseline(
            &mut storage,
            DOCUMENTS_APP_KIND,
            "mixed-v36-doc",
            &baseline,
            &[make_alice_update(
                "upd-post-v36",
                peer_id.clone(),
                pre_end,
                post_end,
            )],
        )?;
        pre_end
    };

    let post_ops = u64::try_from(post_end - pre_end)?;
    let session = fetch_document_session_slice(&mut h, "mixed-v36-doc")?;
    assert_eq!(session.attribution_baseline_peers, vec![peer_id.clone()]);
    assert_eq!(session.peer_writers.len(), 0);
    assert_eq!(session.attribution_spans.len(), 1);

    let listed: ListDocumentAttributionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/ListDocumentAttribution",
        &ListDocumentAttributionRequest {
            local_id: "mixed-v36-doc".to_owned(),
            app_kind: None,
        },
    )?;
    assert_eq!(listed.peer_writers.len(), 0);
    assert_eq!(listed.spans.len(), 1);
    assert_eq!(listed.contributors.len(), 1);
    assert_eq!(listed.contributors[0].op_count, post_ops);

    let (blame_report, hist_blame_report) =
        inspect_blame_and_history_reports(&mut h, "mixed-v36-doc")?;
    assert_blame_omits_peer_level_but_keeps_post_v36_spans(&blame_report, post_ops)?;
    assert_blame_omits_peer_level_but_keeps_post_v36_spans(&hist_blame_report, post_ops)?;
    // Counter-exact oplog blame credits the post-v36 field on the same peer while
    // keeping the pre-v36 field and row unattributed!
    let last_name = blame_report
        .field_blame
        .iter()
        .find(|f| f.field_key == "lastName")
        .ok_or("missing lastName field blame")?;
    assert_eq!(last_name.writer_user_id.as_deref(), Some("user-alice"));

    // Full history backfill clears the baseline marker and credits peer P everywhere.
    {
        let mut storage = HostStoragePort::new(&h.host);
        let _ = replace_document_verified_attribution(
            &mut storage,
            DOCUMENTS_APP_KIND,
            "mixed-v36-doc",
            &[make_alice_update(
                "upd-backfill",
                peer_id.clone(),
                0,
                post_end,
            )],
        )?;
    }
    assert_backfilled_alice_on_all_four_rpcs(&mut h, "mixed-v36-doc", &peer_id)
}

const SYNC_CRED_SLICE_NAMES: &[&str] = &[
    "runtime",
    "sync-queues",
    "system-monitor",
    "document-session",
    "document-history",
];

fn call_sync_init(h: &mut ProtoHarness, user_id: &str, device_id: &str) -> TestRes<()> {
    let _: SyncInitResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: "https://api.example".to_owned(),
            app_kind: Some("documents".to_owned()),
            user_id: user_id.to_owned(),
            device_id: device_id.to_owned(),
            transparency_trust_manifest_json: None,
            loro_lifetime: None,
        },
    )?;
    Ok(())
}

fn call_sync_session(
    h: &mut ProtoHarness,
    user_id: &str,
    token: &str,
    issued_at_ms: u64,
) -> TestRes<()> {
    let _: SyncSetSessionResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &SyncSetSessionRequest {
            user_id: user_id.to_owned(),
            token: token.to_owned(),
            issued_at_ms,
            login_ws_ticket: None,
        },
    )?;
    Ok(())
}

fn call_install_user1(h: &mut ProtoHarness, peer_seed: &str) -> TestRes<()> {
    let mut install_req = SyncInstallCredentialsRequest::default();
    install_req.author = Some(SyncAuthorCredentials {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-1".to_owned(),
        signer_device_id: Some("dev-1".to_owned()),
        signer_public_key: Some(vec![1u8; 2592]),
        signer_secret_key: Some(vec![2u8; 4896]),
        use_enrolled_device_signer: false,
        use_open_root_identity: false,
        root_signing_key_fingerprint: None,
    });
    install_req.runtime_peer_seed = peer_seed.to_owned();
    let _: SyncInstallCredentialsResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInstallCredentials",
        &install_req,
    )?;
    Ok(())
}

#[test]
fn proto_sync_install_credentials_and_logout_bump_document_slices() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    call_sync_init(&mut h, "user-1", "dev-1")?;
    call_sync_session(&mut h, "user-1", "tok-1", 1_775_044_800_000)?;

    let before_install = slice_rev_map(&mut h)?;
    call_install_user1(&mut h, "seed-1")?;
    let after_install = slice_rev_map(&mut h)?;
    assert_bumped_only(&before_install, &after_install, SYNC_CRED_SLICE_NAMES);

    let _: SyncLogoutResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncLogout",
        &SyncLogoutRequest {
            revoke_session: Some(false),
        },
    )?;
    let after_logout = slice_rev_map(&mut h)?;
    assert_bumped_only(&after_install, &after_logout, SYNC_CRED_SLICE_NAMES);
    Ok(())
}

#[test]
fn proto_sync_init_and_user_switch_bump_document_slices_and_clear_local_author() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    upsert_slice_folder(&mut h)?;
    save_mixed_contact_doc(&mut h, "unsynced-switch-1", "Draft", false)?;
    call_sync_init(&mut h, "user-1", "dev-1")?;
    call_sync_session(&mut h, "user-1", "tok-1", 1_775_044_800_000)?;
    call_install_user1(&mut h, "mixed-seed-1")?;

    let with_user1 = fetch_document_session_slice(&mut h, "unsynced-switch-1")?;
    assert_eq!(with_user1.attribution_spans.len(), 1);
    assert_eq!(with_user1.attribution_spans[0].writer_user_id, "user-1");

    // Re-initializing sync for another user drops the installed executor; both
    // document slices bump and stop attributing uncommitted edits to user-1.
    let before_reinit = slice_rev_map(&mut h)?;
    call_sync_init(&mut h, "user-2", "dev-2")?;
    let after_reinit = slice_rev_map(&mut h)?;
    assert_bumped_only(&before_reinit, &after_reinit, SYNC_CRED_SLICE_NAMES);
    let after_reinit_slice = fetch_document_session_slice(&mut h, "unsynced-switch-1")?;
    assert_eq!(after_reinit_slice.attribution_spans.len(), 0);

    // Updating the session for user-2 also bumps both document slices.
    call_sync_session(&mut h, "user-2", "tok-2", 1_775_044_801_000)?;
    let after_session = slice_rev_map(&mut h)?;
    assert_bumped_only(&after_reinit, &after_session, SYNC_CRED_SLICE_NAMES);
    Ok(())
}
