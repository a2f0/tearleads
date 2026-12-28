//! Targeted wakeup tests for outbound attachments
//! (`finish_completed_document_sync` and manual `syncRequestCrawl { resetBackoff: true }`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

use crate::host_bridge::HostStoragePort;
use crate::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, setup_authed_engine};
use crate::tests_live_sync_attach::seed_doc_with_pending_attachment;
use crate::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};

use super::mock_server::SeedSyncServer;
use super::mock_server::docs::mock_doc_sync_response;
use super::pump_until_idle;

fn clear_queued_updates(host: &crate::test_host::NativeCallbackHost, local_id: &str) {
    let mut storage = HostStoragePort::new(host);
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"UPDATE "document_history_updates"
                    SET update_id = NULL,
                        partial_start_version_vector = NULL,
                        partial_end_version_vector = NULL
                    WHERE local_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })
        .unwrap();
}

#[test]
fn completed_document_sync_wakes_pending_attachments_unless_refused() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let _ = seed_doc_with_pending_attachment(
        &host,
        &mut state,
        "local-wake-1",
        b"wake-on-doc-sync-bytes",
        "blob-wake-1",
    );

    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r1, _, url1, _) = find_http_effect(&s1).expect("doc projection");
    assert!(url1.ends_with("/documents/writer-projections/query"));
    let s2 = deliver_http_json(&host, &mut state, r1, 200, &fixture.projection);
    let (r2, _, url2, body2) = find_http_effect(&s2).expect("doc sync");
    assert!(url2.ends_with(&format!("/documents/{DOC_ID}/sync")));
    let committed: Vec<String> = body2["outgoingUpdates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u["id"].as_str().unwrap().to_owned())
        .collect();
    let s3_done = deliver_http_json(
        &host,
        &mut state,
        r2,
        200,
        &mock_doc_sync_response(DOC_ID, "0/1", "tracked", &committed),
    );
    let mut server = SeedSyncServer::new();
    server.register_doc_from_batch(&fixture.projection);
    let mut initial_effects = super::collect_http_effects(&s3_done);
    if initial_effects.is_empty() {
        let s3 = call_ok(&host, &mut state, "syncStep", &json!({}));
        initial_effects = super::collect_http_effects(&s3);
    }
    assert!(
        !initial_effects.is_empty(),
        "finish_completed_document_sync must wake AttachmentSync"
    );
    super::pump_from_effects(&host, &mut state, &mut server, initial_effects);
    assert_eq!(
        server.bound_attachments,
        vec![(DOC_ID.to_owned(), "slot-1".to_owned())]
    );
}

#[test]
fn completed_document_sync_skips_attachment_wake_when_refused() {
    use crate::tests_live_sync_attach::refused::{LOCAL_ID, read_only_refused_device};

    let (host, mut state, fix) = read_only_refused_device("read");
    clear_queued_updates(&host, LOCAL_ID);
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": LOCAL_ID, "documentId": DOC_ID }),
    );
    let r_s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r_id1, _, _, _) = find_http_effect(&r_s1).expect("refused doc projection");
    let r_s2 = deliver_http_json(&host, &mut state, r_id1, 200, &fix.projection);
    let (r_id2, _, _, _) = find_http_effect(&r_s2).expect("refused doc read-only pull");
    let r_done = deliver_http_json(
        &host,
        &mut state,
        r_id2,
        200,
        &mock_doc_sync_response(DOC_ID, "0/1", "tracked", &[]),
    );
    assert!(
        r_done["lastLaneErrors"].as_object().unwrap().is_empty(),
        "DocumentSync must finish cleanly as Synced: {r_done}"
    );
    assert!(
        tearleads_client::repos::documents::get_document(
            &mut HostStoragePort::new(&host),
            "documents",
            LOCAL_ID,
        )
        .unwrap()
        .unwrap()
        .sync_failure
        .is_write_access_denied(),
        "read-only doc with pending attachment must retain write_access_denied"
    );
    assert!(
        find_http_effect(&r_done).is_none(),
        "write_access_denied doc must not immediately wake outbound AttachmentSync: {r_done}"
    );
    let r_s3 = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert!(
        find_http_effect(&r_s3).is_none(),
        "write_access_denied doc must not wake outbound AttachmentSync: {r_s3}"
    );
}

#[test]
fn manual_sync_now_wakes_durable_pending_attachments() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let saved_sync = state.sync.take();
    let _ = seed_doc_with_pending_attachment(
        &host,
        &mut state,
        "local-manual-1",
        b"manual-sync-now-attachment",
        "blob-manual-1",
    );
    state.sync = saved_sync;
    clear_queued_updates(&host, "local-manual-1");

    assert!(find_http_effect(&call_ok(&host, &mut state, "syncStep", &json!({}))).is_none());

    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestCrawl",
        &json!({ "resetBackoff": true }),
    );
    let mut server = SeedSyncServer::new();
    server.register_doc_from_batch(&fixture.projection);
    pump_until_idle(&host, &mut state, &mut server);
    let st = call_ok(&host, &mut state, "syncStatus", &json!({}));
    assert_eq!(
        server.bound_attachments,
        vec![(DOC_ID.to_owned(), "slot-1".to_owned())],
        "status={st}"
    );
    let mut storage = HostStoragePort::new(&host);
    let remaining = storage
        .exec(&SqlQuery {
            sql: r#"SELECT 1 FROM "document_pending_attachments" WHERE local_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text("local-manual-1".to_owned())],
        })
        .unwrap();
    assert_eq!(remaining.rows.len(), 0);
}
