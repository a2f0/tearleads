#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord,
    list_attachment_projections_by_storage_key, list_pending_attachments,
    upsert_attachment_blob_projection, upsert_pending_attachment,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, REMOTELY_PURGED_REFUSAL_CODE,
    clear_document_sync_failure, find_document_by_server_id, get_document,
    list_deferred_tail_document_scopes, list_document_projections_in_container,
    record_document_sync_failure, replace_document_container_links, upsert_document,
    upsert_document_projection,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateOrigin, append_history_updates,
    compact_document_history_cas, get_history_checkpoint, list_history_tail_updates,
    list_queued_history_updates, rekey_queued_history_update, save_history_checkpoint_cas,
    settle_queued_history_update,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

fn open_migrated_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

fn sample_document() -> DocumentRecord {
    DocumentRecord {
        app_kind: "documents".to_owned(),
        local_id: "loc-1".to_owned(),
        document_id: Some("srv-1".to_owned()),
        access_epoch: 1,
        access_state_hash: Some("ash".to_owned()),
        effective_access_level: "write".to_owned(),
        last_commit_lsn: None,
        pending_base_version: Some("v1".to_owned()),
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: "v2".to_owned(),
        restored_from_backup: true,
        sync_failure_code: None,
        sync_failure_message: None,
        sync_failure_attempted_at: None,
        updated_at: "2026-01-01".to_owned(),
    }
}

#[test]
fn document_records_deferred_tail_index_and_clearable_sync_failure() {
    let mut conn = open_migrated_db();
    let doc = sample_document();
    assert!(upsert_document(&mut conn, &doc).unwrap());
    assert_eq!(
        find_document_by_server_id(&mut conn, "documents", "srv-1")
            .unwrap()
            .unwrap()
            .local_id,
        "loc-1"
    );
    assert_eq!(
        list_deferred_tail_document_scopes(&mut conn).unwrap(),
        vec![("documents".to_owned(), "loc-1".to_owned())]
    );

    // Non-terminal sync failures can be recorded and cleared before terminal purge.
    assert!(
        record_document_sync_failure(
            &mut conn,
            "documents",
            "loc-1",
            Some("rate_limited"),
            "slow down",
            "2026-01-01T12:00:00Z"
        )
        .unwrap()
    );
    assert!(
        clear_document_sync_failure(&mut conn, "documents", "loc-1", "2026-01-01T13:00:00Z")
            .unwrap()
    );
    let cleared = get_document(&mut conn, "documents", "loc-1")
        .unwrap()
        .unwrap();
    assert!(cleared.sync_failure_code.is_none());
    assert!(cleared.sync_failure_message.is_none());
    assert!(cleared.sync_failure_attempted_at.is_none());
}

#[test]
fn document_records_enforce_terminal_purged_guard_and_recovery_fence() {
    let mut conn = open_migrated_db();
    let doc = sample_document();
    assert!(upsert_document(&mut conn, &doc).unwrap());

    assert!(
        record_document_sync_failure(
            &mut conn,
            "documents",
            "loc-1",
            Some(REMOTELY_PURGED_REFUSAL_CODE),
            "purged",
            "2026-01-02"
        )
        .unwrap()
    );
    assert!(
        !record_document_sync_failure(
            &mut conn,
            "documents",
            "loc-1",
            Some("network"),
            "retry err",
            "2026-01-03"
        )
        .unwrap()
    );
    assert!(!clear_document_sync_failure(&mut conn, "documents", "loc-1", "2026-01-04").unwrap());

    // A later upsert_document MUST NOT clear terminal `remotely_purged` or `restored_from_backup`,
    // and a lower `recovery_generation` MUST leave the stored row untouched.
    assert!(
        upsert_document(
            &mut conn,
            &DocumentRecord {
                recovery_generation: 2,
                restored_from_backup: false,
                sync_failure_code: None,
                sync_failure_message: None,
                sync_failure_attempted_at: None,
                updated_at: "2026-01-05".to_owned(),
                ..doc.clone()
            },
        )
        .unwrap()
    );
    let after_upsert = get_document(&mut conn, "documents", "loc-1")
        .unwrap()
        .unwrap();
    assert_eq!(
        after_upsert.sync_failure_code.as_deref(),
        Some(REMOTELY_PURGED_REFUSAL_CODE)
    );
    assert_eq!(after_upsert.sync_failure_message.as_deref(), Some("purged"));
    assert!(after_upsert.restored_from_backup);
    assert_eq!(after_upsert.recovery_generation, 2);

    assert!(
        !upsert_document(
            &mut conn,
            &DocumentRecord {
                recovery_generation: 1,
                snapshot_end_version: "stale-vv".to_owned(),
                ..doc
            },
        )
        .unwrap()
    );
    assert_eq!(
        get_document(&mut conn, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .snapshot_end_version,
        "v2"
    );
}

#[test]
fn document_projections_container_links_and_attachments_round_trip() {
    let mut conn = open_migrated_db();

    upsert_document_projection(
        &mut conn,
        &DocumentProjectionRecord {
            local_id: "loc-1".to_owned(),
            document_id: Some("srv-1".to_owned()),
            container_id: Some("c-1".to_owned()),
            organization_id: Some("org-1".to_owned()),
            document_kind: "note".to_owned(),
            icon: Some("lucide:file-text".to_owned()),
            title: "Plan".to_owned(),
            updated_at: "2026-01-05".to_owned(),
        },
        "Plan body",
        None,
    )
    .unwrap();
    replace_document_container_links(&mut conn, "srv-1", &["c-1", "c-2"], "2026-01-05").unwrap();
    assert_eq!(
        list_document_projections_in_container(&mut conn, "c-1")
            .unwrap()
            .len(),
        1
    );

    upsert_pending_attachment(
        &mut conn,
        &PendingAttachmentRecord {
            local_id: "loc-1".to_owned(),
            slot_id: "slot-1".to_owned(),
            name: "spec.pdf".to_owned(),
            mime_type: Some("application/pdf".to_owned()),
            storage_key: "blob-k1".to_owned(),
            byte_length: 4096,
            content_sha256: "abc123".to_owned(),
            created_at: "2026-01-05".to_owned(),
            requeued: false,
            upload_blob_id: None,
            upload_content_key: None,
            upload_iv: None,
            upload_content_key_epoch: None,
            upload_part_size: None,
            upload_plaintext_sha256: None,
            upload_stage_id: None,
        },
    )
    .unwrap();
    assert_eq!(
        list_pending_attachments(&mut conn, "loc-1").unwrap().len(),
        1
    );

    upsert_attachment_blob_projection(
        &mut conn,
        &AttachmentBlobProjectionRecord {
            local_id: "loc-1".to_owned(),
            slot_id: "slot-1".to_owned(),
            blob_id: Some("b-1".to_owned()),
            storage_key: "blob-k1".to_owned(),
            mime_type: Some("application/pdf".to_owned()),
            byte_length: 4096,
            content_sha256: "abc123".to_owned(),
            updated_at: "2026-01-05".to_owned(),
            detached_at: None,
        },
    )
    .unwrap();
    assert_eq!(
        list_attachment_projections_by_storage_key(&mut conn, "blob-k1")
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn history_checkpoint_cas_settlement_rekey_and_compaction_preserve_queued_rows() {
    let mut conn = open_migrated_db();

    let cp1 = DocumentHistoryCheckpoint {
        app_kind: "documents".to_owned(),
        local_id: "loc-1".to_owned(),
        snapshot: "snap-1".to_owned(),
        end_version_vector: "vv-1".to_owned(),
        revision: "rev-a".to_owned(),
        updated_at: "2026-01-01".to_owned(),
    };
    assert!(save_history_checkpoint_cas(&mut conn, &cp1, None).unwrap());
    assert!(!save_history_checkpoint_cas(&mut conn, &cp1, None).unwrap());
    assert_eq!(
        get_history_checkpoint(&mut conn, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .revision,
        "rev-a"
    );

    append_history_updates(
        &mut conn,
        &[
            DocumentHistoryUpdate {
                id: "row-1".to_owned(),
                app_kind: "documents".to_owned(),
                local_id: "loc-1".to_owned(),
                update_data: "u1".to_owned(),
                origin: HistoryUpdateOrigin::Local,
                created_at: "2026-01-01T00:00:01Z".to_owned(),
                update_id: Some("upd-1".to_owned()),
                partial_start_version_vector: Some("vv-1".to_owned()),
                partial_end_version_vector: Some("vv-2".to_owned()),
                rekey_count: 0,
            },
            DocumentHistoryUpdate {
                id: "row-2".to_owned(),
                app_kind: "documents".to_owned(),
                local_id: "loc-1".to_owned(),
                update_data: "u2".to_owned(),
                origin: HistoryUpdateOrigin::Local,
                created_at: "2026-01-01T00:00:02Z".to_owned(),
                update_id: Some("upd-2".to_owned()),
                partial_start_version_vector: None,
                partial_end_version_vector: None,
                rekey_count: 0,
            },
            DocumentHistoryUpdate {
                id: "row-outbox".to_owned(),
                app_kind: "documents".to_owned(),
                local_id: "loc-1".to_owned(),
                update_data: "ob".to_owned(),
                origin: HistoryUpdateOrigin::Outbox,
                created_at: "2026-01-01T00:00:03Z".to_owned(),
                update_id: Some("upd-outbox".to_owned()),
                partial_start_version_vector: None,
                partial_end_version_vector: None,
                rekey_count: 0,
            },
        ],
    )
    .unwrap();
    assert_eq!(
        list_history_tail_updates(&mut conn, "documents", "loc-1")
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        list_queued_history_updates(&mut conn, "documents", "loc-1")
            .unwrap()
            .len(),
        3
    );

    assert!(settle_queued_history_update(&mut conn, "upd-1").unwrap());
    assert!(settle_queued_history_update(&mut conn, "upd-outbox").unwrap());
    assert!(rekey_queued_history_update(&mut conn, "upd-2", "upd-2-rekey").unwrap());
    let queued = list_queued_history_updates(&mut conn, "documents", "loc-1").unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].update_id.as_deref(), Some("upd-2-rekey"));
    assert_eq!(queued[0].rekey_count, 1);

    let cp2 = DocumentHistoryCheckpoint {
        snapshot: "snap-2".to_owned(),
        end_version_vector: "vv-2".to_owned(),
        revision: "rev-b".to_owned(),
        ..cp1
    };
    assert!(
        compact_document_history_cas(&mut conn, &cp2, Some("rev-a"), &["row-1", "row-2"]).unwrap()
    );
    let tail_after = list_history_tail_updates(&mut conn, "documents", "loc-1").unwrap();
    assert_eq!(tail_after.len(), 1);
    assert_eq!(tail_after[0].id, "row-2");
}
