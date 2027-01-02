#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_client::repos::verdicts::{
    DocumentVoidStage, get_document_sync_progress, list_final_void_update_ids,
    list_recorded_import_voids,
};

use tearleads_sqlite::NativeSqliteConnection;

use super::written_document::{WrittenDocument, authorizations, first_dek};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::sync::SyncError;
use crate::sync::containers::{DocumentLaneCrawlOutcome, crawl_container_document_lane};
use crate::sync::document_pull::{
    ApplyPulledPageInput, DOCUMENT_VERDICT_JUDGE, judge_and_apply_pulled_document_page,
};
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::http::SyncHttpClient;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) fn make_note_update_bytes(peer_id: u64, text: &str) -> Vec<u8> {
    let doc = create_document_with_peer_id(peer_id).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, text).unwrap();
    export_updates_since(&doc, None).unwrap()
}

pub(crate) fn make_valid_note_update_bytes() -> Vec<u8> {
    make_note_update_bytes(303, "Valid survivor")
}

pub(crate) fn test_pull_frontier(
    document_id: &str,
    content_key_epoch: u32,
    manifest_ch: &str,
    target_ch: &str,
) -> DocumentPullFrontier {
    DocumentPullFrontier {
        document_id: document_id.to_owned(),
        content_key_epoch,
        expected_link_set_manifest_hash: manifest_ch.repeat(64),
        expected_target_hash: target_ch.repeat(64),
        ..DocumentPullFrontier::default()
    }
}

pub(crate) fn seed_note_history_update(
    db: &mut NativeSqliteConnection,
    id: &str,
    local_id: &str,
    (peer_id, text): (u64, &str),
    created_at: &str,
    state: HistoryUpdateState,
) {
    let bytes = make_note_update_bytes(peer_id, text);
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: id.to_owned(),
            app_kind: "notes".to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&bytes),
            created_at: created_at.to_owned(),
            state,
        }],
    )
    .unwrap();
}

/// Reads the list of the notes in `folder`, at `now`.
pub(crate) fn crawl_notes(
    db: &mut NativeSqliteConnection,
    client: &mut SyncHttpClient<'_, impl HttpPort, FixedClock>,
    folder: &str,
    now: &str,
) -> Result<DocumentLaneCrawlOutcome, SyncError> {
    crawl_container_document_lane(db, &mut TestRng(7), client, folder, "notes", None, now)
}

/// The server answer to one request, with an entry for each lane asked for.
pub(crate) fn lane_results(lanes: &[Value]) -> Value {
    json!({ "results": lanes })
}

/// The last page of one lane, and where a later crawl resumes.
pub(crate) fn lane_page(
    lane_id: &str,
    items: &Value,
    tombstones: &Value,
    next_watermark: &Value,
) -> Value {
    json!({
        "laneId": lane_id,
        "page": {
            "items": items,
            "tombstones": tombstones,
            "hasMore": false,
            "nextWatermark": next_watermark,
        },
    })
}

pub(crate) fn test_lane_page_resp(lane_id: &str, items: &Value, tombstones: &Value) -> Value {
    lane_results(&[lane_page(lane_id, items, tombstones, &Value::Null)])
}

pub(crate) fn test_doc_lane_item(
    id: &str,
    epoch: i64,
    hash_ch: &str,
    access_level: &str,
    links: &[&str],
    updated_at: &str,
) -> Value {
    json!({
        "id": id,
        "currentAccessEpoch": epoch,
        "currentAccessStateHash": hash_ch.repeat(64),
        "effectiveAccessLevel": access_level,
        "linkedContainerIds": links,
        "updateCount": 1,
        "createdAt": "2026-04-01T00:00:00Z",
        "updatedAt": updated_at,
    })
}

pub(crate) fn query_doc_container_links(db: &mut impl StoragePort, doc_id: &str) -> Vec<String> {
    let res = db
        .exec(&SqlQuery {
            sql: r#"SELECT container_id FROM "document_container_projection"
                    WHERE document_id = ?1 ORDER BY container_id ASC"#
                .to_owned(),
            bindings: vec![SqlValue::Text(doc_id.to_owned())],
        })
        .unwrap();
    res.rows
        .iter()
        .filter_map(|r| match r.columns.get("container_id") {
            Some(SqlValue::Text(s)) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn commitment_mismatch_never_voids_while_corrupt_ciphertext_voids_without_stalling() {
    let dir = TempTestDir::new("voids-commitment");
    let mut db = open_chacha_db(&dir, "voids.db", 0x54);
    let mut doc = WrittenDocument::new("doc-v", 0x63);
    let valid_bytes = make_valid_note_update_bytes();
    let u_bad_ct = doc.seal_corrupt("44444444-4444-4444-8444-444444444444", &valid_bytes);
    let u_good = doc.seal("55555555-5555-4555-8555-555555555555", &valid_bytes);
    let resp = doc.page("0/1", vec![u_bad_ct.clone(), u_good.clone()]);

    // 1. ContentKeyCommitment.tla: wrong DEK MUST error out and NEVER record a void!
    doc.deks = first_dek([0x99_u8; 32]);
    let err = doc
        .pull(&mut db, &resp, "loc-v", "2026-04-01T00:00:00Z")
        .unwrap_err();
    assert!(matches!(err, SyncError::Crypto(_)));
    assert_eq!(
        list_final_void_update_ids(&mut db, "doc-v", DOCUMENT_VERDICT_JUDGE)
            .unwrap()
            .len(),
        0,
        "wrong DEK must NEVER record a void verdict"
    );

    // 2. Real DEK: corrupt ciphertext voids (Decrypt), does NOT stall u_good, advances cursor!
    doc.deks = first_dek(WrittenDocument::DEK);
    let out = doc
        .pull(&mut db, &resp, "loc-v", "2026-04-01T00:00:01Z")
        .unwrap();
    assert_eq!(out.voided_update_ids, vec![u_bad_ct.id.clone()]);
    assert_eq!(out.accepted_update_ids, vec![u_good.id.clone()]);
    assert_eq!(
        list_final_void_update_ids(&mut db, "doc-v", DOCUMENT_VERDICT_JUDGE).unwrap(),
        vec![u_bad_ct.id]
    );
}

pub(crate) fn seed_own_peer_tail(db: &mut tearleads_sqlite::NativeSqliteConnection) {
    seed_note_history_update(
        db,
        "hist-own-1",
        "loc-b",
        (999, "own local original"),
        "2026-04-01T00:00:00Z",
        HistoryUpdateState::SettledTail {
            origin: SettledTailOrigin::Local,
            rekey_count: 0,
        },
    );
}

#[test]
fn scratch_rebuild_budget_exhaustion_defers_remaining_updates_and_holds_cursor() {
    let dir = TempTestDir::new("voids-budget");
    let mut db = open_chacha_db(&dir, "budget.db", 0x57);
    seed_own_peer_tail(&mut db);
    let mut doc = WrittenDocument::new("doc-b", 0x65);
    let u_before = doc.seal(
        "55555555-5555-4555-8555-555555555555",
        &make_note_update_bytes(202, "accepted before bad"),
    );
    let u_bad_loro = doc.seal(
        "66666666-6666-4666-8666-666666666666",
        &make_note_update_bytes(999, "EVIL FORGED REUSE OF PEER 999"),
    );
    let u_after_bad = doc.seal(
        "77777777-7777-4777-8777-777777777777",
        &make_valid_note_update_bytes(),
    );
    let updates = vec![u_before.clone(), u_bad_loro.clone(), u_after_bad.clone()];
    let resp_budget = doc.page("0/2", updates);
    doc.authorizations = authorizations("doc-b", "admin");

    let out_budget = judge_and_apply_pulled_document_page(
        &mut db,
        &PureRustBulkCrypto,
        &resp_budget,
        &ApplyPulledPageInput {
            rebuild_budget_bytes: Some(0),
            ..doc.input("loc-b", "2026-04-01T00:00:02Z")
        },
    )
    .unwrap();
    assert_eq!(out_budget.accepted_update_ids, vec![u_before.id.clone()]);
    assert_eq!(out_budget.voided_update_ids, vec![u_bad_loro.id.clone()]);
    assert_eq!(out_budget.preempted_update_ids, vec![u_bad_loro.id.clone()]);
    assert_eq!(out_budget.deferred_update_ids, vec![u_after_bad.id.clone()]);
    assert!(out_budget.has_more);
    // Cursor MUST NOT advance past deferred updates (no progress row or None cursor)!
    let prog_cursor = get_document_sync_progress(&mut db, "notes", "loc-b")
        .unwrap()
        .and_then(|p| p.through_update_id);
    assert!(prog_cursor.is_none());
    let all_voids =
        list_recorded_import_voids(&mut db, "notes", "loc-b", DOCUMENT_VERDICT_JUDGE).unwrap();
    assert!(
        all_voids
            .iter()
            .any(|v| v.update_id == u_bad_loro.id && v.stage == DocumentVoidStage::LoroImport)
    );

    // Re-pulling the exact same page after deferral MUST succeed idempotently
    // without a PK collision on `remote:{u_before.id}`, skip the known void,
    // accept `u_after_bad`, and advance the processed cursor!
    let out_retry = doc
        .pull(&mut db, &resp_budget, "loc-b", "2026-04-01T00:00:03Z")
        .unwrap();
    assert_eq!(
        out_retry.accepted_update_ids,
        vec![u_before.id, u_after_bad.id.clone()]
    );
    assert_eq!(out_retry.deferred_update_ids.len(), 0);
    assert!(!out_retry.has_more);
    let prog_after = get_document_sync_progress(&mut db, "notes", "loc-b")
        .unwrap()
        .unwrap();
    assert_eq!(
        prog_after.through_update_id.as_deref(),
        Some(u_after_bad.id.as_str())
    );
}

/// Builds a single Loro update blob whose `partial_start_vv` is empty, containing
/// valid ops from peer 777 (no missing deps) PLUS ops from peer 888 depending on
/// an absent peer 887. `LoroDoc::import` applies peer 777's text into `scratch`
/// before returning `pending` (`UnresolvedDependencies`).
pub(crate) fn build_partial_taint_loro_blob() -> Vec<u8> {
    let forged = create_document_with_peer_id(887).unwrap();
    initialize_document_kind(&forged, "note").unwrap();
    set_document_text(&forged, "missing dep").unwrap();
    forged.commit();
    let vv_missing = encode_version_vector(&forged);

    let taint = create_document_with_peer_id(777).unwrap();
    initialize_document_kind(&taint, "note").unwrap();
    set_document_text(&taint, "FORGED TEXT MUST NEVER RENDER").unwrap();
    taint.commit();
    forged
        .import(&export_updates_since(&taint, None).unwrap())
        .unwrap();
    forged.set_peer_id(888).unwrap();
    set_document_text(&forged, "depends on missing 887").unwrap();
    forged.commit();
    export_updates_since(&forged, Some(&vv_missing)).unwrap()
}
