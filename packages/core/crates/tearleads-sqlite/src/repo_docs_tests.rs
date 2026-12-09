#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, StagedAttachmentUpload,
    StagedMultipartUpload, list_attachment_projections_by_storage_key, list_pending_attachments,
    upsert_attachment_blob_projection, upsert_pending_attachment,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, DocumentSyncFailure, REMOTELY_PURGED_REFUSAL_CODE,
    find_document_by_server_id, get_document, list_deferred_tail_document_scopes,
    list_document_projections_in_container, replace_document_container_links,
    set_document_sync_failure, upsert_document, upsert_document_projection,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    SettledTailOrigin, append_history_updates, compact_document_history_cas,
    get_history_checkpoint, list_history_tail_updates, list_queued_history_updates,
    rekey_queued_history_update, save_history_checkpoint_cas, settle_queued_history_update,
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
        sync_failure: DocumentSyncFailure::None,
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
    let transient = DocumentSyncFailure::Failed {
        code: Some("rate_limited".to_owned()),
        message: "slow down".to_owned(),
        attempted_at: "2026-01-01T12:00:00Z".to_owned(),
    };
    assert!(
        set_document_sync_failure(
            &mut conn,
            "documents",
            "loc-1",
            &transient,
            "2026-01-01T12:00:00Z"
        )
        .unwrap()
    );
    assert_eq!(
        get_document(&mut conn, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .sync_failure,
        transient
    );
    assert!(
        set_document_sync_failure(
            &mut conn,
            "documents",
            "loc-1",
            &DocumentSyncFailure::None,
            "2026-01-01T13:00:00Z"
        )
        .unwrap()
    );
    assert_eq!(
        get_document(&mut conn, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .sync_failure,
        DocumentSyncFailure::None
    );

    // Passing `remotely_purged` through the non-terminal `Failed` variant is refused.
    let invalid = DocumentSyncFailure::Failed {
        code: Some(REMOTELY_PURGED_REFUSAL_CODE.to_owned()),
        message: "bad".to_owned(),
        attempted_at: "2026-01-01T14:00:00Z".to_owned(),
    };
    assert!(matches!(
        set_document_sync_failure(&mut conn, "documents", "loc-1", &invalid, "2026-01-01"),
        Err(RepoError::InvalidInput(_))
    ));
}

#[test]
fn document_records_enforce_terminal_purged_guard_and_recovery_fence() {
    let mut conn = open_migrated_db();
    let doc = sample_document();
    assert!(upsert_document(&mut conn, &doc).unwrap());

    let purged = DocumentSyncFailure::RemotelyPurged {
        message: "purged".to_owned(),
        attempted_at: "2026-01-02".to_owned(),
    };
    assert!(
        set_document_sync_failure(&mut conn, "documents", "loc-1", &purged, "2026-01-02").unwrap()
    );
    assert!(
        !set_document_sync_failure(
            &mut conn,
            "documents",
            "loc-1",
            &DocumentSyncFailure::Failed {
                code: Some("network".to_owned()),
                message: "retry err".to_owned(),
                attempted_at: "2026-01-03".to_owned(),
            },
            "2026-01-03"
        )
        .unwrap()
    );
    assert!(
        !set_document_sync_failure(
            &mut conn,
            "documents",
            "loc-1",
            &DocumentSyncFailure::None,
            "2026-01-04"
        )
        .unwrap()
    );

    // Later upsert_document MUST preserve terminal `remotely_purged` and `restored_from_backup`,
    // and a lower `recovery_generation` MUST leave the stored row untouched.
    assert!(
        upsert_document(
            &mut conn,
            &DocumentRecord {
                recovery_generation: 2,
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: "2026-01-05".to_owned(),
                ..doc.clone()
            },
        )
        .unwrap()
    );
    let after_upsert = get_document(&mut conn, "documents", "loc-1")
        .unwrap()
        .unwrap();
    assert_eq!(after_upsert.sync_failure, purged);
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

    let staged = StagedAttachmentUpload {
        blob_id: "b-1".to_owned(),
        content_key: "ck".to_owned(),
        iv: "iv".to_owned(),
        content_key_epoch: 1,
        plaintext_sha256: "abc123".to_owned(),
        multipart: Some(StagedMultipartUpload {
            part_size: 1024,
            stage_id: "stg-1".to_owned(),
        }),
    };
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
            upload: Some(staged.clone()),
        },
    )
    .unwrap();
    let pending = list_pending_attachments(&mut conn, "loc-1").unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].upload, Some(staged));

    // Partially populated staged upload columns must surface CorruptRow on read.
    conn.exec(&SqlQuery {
        sql:
            r#"UPDATE "document_pending_attachments" SET upload_iv = NULL WHERE local_id = 'loc-1'"#
                .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    assert!(matches!(
        list_pending_attachments(&mut conn, "loc-1"),
        Err(RepoError::CorruptRow {
            table: "document_pending_attachments",
            ..
        })
    ));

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

fn make_update(id: &str, data: &str, ts: &str, state: HistoryUpdateState) -> DocumentHistoryUpdate {
    DocumentHistoryUpdate {
        id: id.to_owned(),
        app_kind: "documents".to_owned(),
        local_id: "loc-1".to_owned(),
        update_data: data.to_owned(),
        created_at: ts.to_owned(),
        state,
    }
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
            make_update(
                "row-1",
                "u1",
                "2026-01-01T00:00:01Z",
                HistoryUpdateState::QueuedLocal {
                    update_id: "upd-1".to_owned(),
                    partial: Some(PartialVersionRange {
                        start_version_vector: "vv-1".to_owned(),
                        end_version_vector: "vv-2".to_owned(),
                    }),
                    rekey_count: 0,
                },
            ),
            make_update(
                "row-2",
                "u2",
                "2026-01-01T00:00:02Z",
                HistoryUpdateState::QueuedLocal {
                    update_id: "upd-2".to_owned(),
                    partial: None,
                    rekey_count: 0,
                },
            ),
            make_update(
                "row-outbox",
                "ob",
                "2026-01-01T00:00:03Z",
                HistoryUpdateState::Outbox {
                    update_id: "upd-outbox".to_owned(),
                    partial: None,
                    rekey_count: 0,
                },
            ),
        ],
    )
    .unwrap();
    let tail = list_history_tail_updates(&mut conn, "documents", "loc-1").unwrap();
    let queued_all = list_queued_history_updates(&mut conn, "documents", "loc-1").unwrap();
    assert_eq!((tail.len(), queued_all.len()), (2, 3));

    // Wrong document scope must not settle or rekey another document's queued update.
    assert!(!settle_queued_history_update(&mut conn, "documents", "other", "upd-1").unwrap());
    assert!(
        !rekey_queued_history_update(&mut conn, "documents", "other", "upd-2", "upd-x").unwrap()
    );

    assert!(settle_queued_history_update(&mut conn, "documents", "loc-1", "upd-1").unwrap());
    assert!(settle_queued_history_update(&mut conn, "documents", "loc-1", "upd-outbox").unwrap());
    assert!(
        rekey_queued_history_update(&mut conn, "documents", "loc-1", "upd-2", "upd-2-rekey")
            .unwrap()
    );
    let queued = list_queued_history_updates(&mut conn, "documents", "loc-1").unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(
        queued[0].state,
        HistoryUpdateState::QueuedLocal {
            update_id: "upd-2-rekey".to_owned(),
            partial: None,
            rekey_count: 1,
        }
    );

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

#[test]
fn history_updates_reject_invalid_inputs_and_corrupt_queue_states() {
    let mut conn = open_migrated_db();

    let empty_id = DocumentHistoryUpdate {
        id: "bad-1".to_owned(),
        app_kind: "documents".to_owned(),
        local_id: "loc-bad".to_owned(),
        update_data: "u".to_owned(),
        created_at: "2026-01-01".to_owned(),
        state: HistoryUpdateState::Outbox {
            update_id: String::new(),
            partial: None,
            rekey_count: 0,
        },
    };
    assert!(matches!(
        append_history_updates(&mut conn, &[empty_id]),
        Err(RepoError::InvalidInput(_))
    ));
    let neg_rekey = DocumentHistoryUpdate {
        id: "bad-2".to_owned(),
        app_kind: "documents".to_owned(),
        local_id: "loc-bad".to_owned(),
        update_data: "u".to_owned(),
        created_at: "2026-01-01".to_owned(),
        state: HistoryUpdateState::SettledTail {
            origin: SettledTailOrigin::Remote,
            rekey_count: -1,
        },
    };
    assert!(matches!(
        append_history_updates(&mut conn, &[neg_rekey]),
        Err(RepoError::InvalidInput(_))
    ));

    // A corrupt queued 'remote' row stored directly in SQLite must fail decode with CorruptRow.
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_history_updates"
                (id, app_kind, local_id, update_data, origin, created_at, update_id, rekey_count)
                VALUES ('c-rem', 'documents', 'loc-rem', 'u', 'remote', '2026-01-01', 'uid-rem', 0)"#
            .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    assert!(matches!(
        list_queued_history_updates(&mut conn, "documents", "loc-rem"),
        Err(RepoError::CorruptRow {
            table: "document_history_updates",
            ..
        })
    ));

    // A corrupt orphaned 'outbox' row with NULL update_id cannot be listed as valid history.
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_history_updates"
                (id, app_kind, local_id, update_data, origin, created_at, update_id, rekey_count)
                VALUES ('c-ob', 'documents', 'loc-ob', 'u', 'local', '2026-01-01', NULL, 0)"#
            .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    conn.exec(&SqlQuery {
        sql: r#"UPDATE "document_history_updates"
                SET partial_start_version_vector = 'vv-1' WHERE id = 'c-ob'"#
            .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    assert!(matches!(
        list_history_tail_updates(&mut conn, "documents", "loc-ob"),
        Err(RepoError::CorruptRow {
            table: "document_history_updates",
            ..
        })
    ));
}
