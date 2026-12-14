use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::calendar::query_calendar_items_overlapping;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::search::{
    DocumentSearchEntry, delete_document_search_entry, search_containers_hybrid,
    search_documents_hybrid, upsert_container_search_entry, upsert_document_search_entry,
};
use tearleads_core::canonical::StringMap;

use crate::editing::{
    CALENDAR_INDEXABLE_DOCUMENT_KINDS, DOCUMENTS_APP_KIND, DocumentSessionManager,
    OpenDocumentSessionOptions, is_calendar_indexable_kind, read_index_backfill_progress,
    run_index_backfill_batch, run_index_backfill_batch_with_cursor,
};
use crate::projectors::{
    ALL_REGISTERED_DOCUMENT_KINDS, RawFieldValue, extract_document_calendar_projection,
    project_document_state,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

fn insert_container(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    id: &str,
    name: &str,
    access: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    upsert_container(
        conn,
        &ContainerRecord {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: None,
            metadata_document_id: None,
            system_slot: None,
            display_name: Some(name.to_owned()),
            icon: None,
            effective_access_level: access.to_owned(),
            root_lane_member: true,
            local_created_at: "2026-04-01T00:00:00Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(())
}

#[test]
fn calendar_indexable_kinds_match_all_26_projectors() {
    let sample_fields = StringMap::from([
        (
            "birthday".to_owned(),
            RawFieldValue::String("1990-05-15".to_owned()),
        ),
        (
            "birthDate".to_owned(),
            RawFieldValue::String("1990-05-15".to_owned()),
        ),
        (
            "expirationDate".to_owned(),
            RawFieldValue::String("2028-05-15".to_owned()),
        ),
        (
            "expiration".to_owned(),
            RawFieldValue::String("2028-05".to_owned()),
        ),
        (
            "renewalDate".to_owned(),
            RawFieldValue::String("2028-05-15".to_owned()),
        ),
        (
            "purchaseDate".to_owned(),
            RawFieldValue::String("2026-01-15".to_owned()),
        ),
        (
            "warrantyExpiration".to_owned(),
            RawFieldValue::String("2029-01-15".to_owned()),
        ),
        (
            "registrationExpiration".to_owned(),
            RawFieldValue::String("2028-06-15".to_owned()),
        ),
        (
            "passwordUpdatedAt".to_owned(),
            RawFieldValue::String("2026-01-15".to_owned()),
        ),
        (
            "prescribedDate".to_owned(),
            RawFieldValue::String("2026-01-15".to_owned()),
        ),
    ]);
    for &kind in ALL_REGISTERED_DOCUMENT_KINDS {
        let projected = project_document_state(kind, "", &sample_fields, &[]);
        if let Some(cal) = extract_document_calendar_projection(&projected, &[])
            && !cal.items.is_empty()
        {
            assert!(
                is_calendar_indexable_kind(kind),
                "kind '{kind}' emitted calendar items but is missing from CALENDAR_INDEXABLE_DOCUMENT_KINDS"
            );
        }
    }
    assert_eq!(CALENDAR_INDEXABLE_DOCUMENT_KINDS.len(), 14);
}

#[test]
fn incremental_backfill_converges_across_batches_without_reindexing_fresh_rows()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-backfill");
    let mut conn = open_chacha_db(&dir, "backfill.db", 0x31);
    let mut rng = TestRng(5);
    insert_container(&mut conn, "c-alpha", "Alpha Folder", "admin")?;
    insert_container(&mut conn, "c-beta", "Beta Folder", "admin")?;
    insert_container(&mut conn, "c-gamma", "Gamma Folder", "admin")?;

    let mut mgr = DocumentSessionManager::new();
    for i in 0..5_usize {
        let lid = format!("doc-{i}");
        let mut opts = OpenDocumentSessionOptions::new(
            lid.clone(),
            500 + u64::try_from(i).unwrap_or(0),
            "2026-04-01T00:00:00Z",
        );
        opts.document_kind = if i % 2 == 0 { "contact" } else { "note" }.to_owned();
        opts.container_id = Some("c-alpha".to_owned());
        opts.create_if_missing = true;
        opts.initial_text = Some(format!("UniqueToken{i}"));
        if i == 0 {
            opts.initial_fields
                .insert("firstName".to_owned(), "Ada".to_owned());
            opts.initial_fields
                .insert("birthday".to_owned(), "1990-06-15".to_owned());
        } else if i == 2 {
            // Contact with NO birthday -> exercises empty calendar ledger stamp!
            opts.initial_fields
                .insert("firstName".to_owned(), "Grace".to_owned());
        }
        let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
    }

    // Leave doc-4 fresh, mark doc-0..doc-3 stale in search & calendar, and insert orphan rows.
    for lid in ["doc-0", "doc-1", "doc-2", "doc-3"] {
        let _ = delete_document_search_entry(&mut conn, lid)?;
    }
    let _ = conn.exec(&SqlQuery {
        sql: r#"DELETE FROM "document_calendar_index" WHERE local_id IN ('doc-0','doc-2')"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    let _ = upsert_document_search_entry(
        &mut conn,
        &DocumentSearchEntry {
            local_id: "doc-ghost".to_owned(),
            title: "ghost".to_owned(),
            structured_text: String::new(),
            attachment_text: String::new(),
            body_text: String::new(),
            type_text: "note".to_owned(),
            index_version: 1,
            snapshot_end_version: "vv".to_owned(),
        },
    )?;
    let _ = upsert_container_search_entry(&mut conn, "c-ghost", "Ghost", "ghost")?;

    let before_prog = read_index_backfill_progress(&mut conn)?;
    assert_eq!(before_prog.search_indexed, 1); // only doc-4 is fresh
    assert_eq!(before_prog.search_total, 5);
    assert_eq!(before_prog.search_orphans, 1);
    assert_eq!(before_prog.container_orphans, 1);

    // Run bounded batches of size 2 until converged!
    let b1 = run_index_backfill_batch(&mut conn, 2)?;
    assert_eq!(b1.processed_documents, 2);
    assert_eq!(b1.processed_containers, 2);
    assert_eq!(b1.pruned_document_orphans, 1);
    assert_eq!(b1.pruned_container_orphans, 1);
    assert!(!b1.done);

    let b2 = run_index_backfill_batch(&mut conn, 2)?;
    assert_eq!(b2.processed_documents, 2);
    assert_eq!(b2.processed_containers, 1);
    assert!(b2.done);
    assert_eq!(b2.remaining_documents, 0);
    assert_eq!(b2.remaining_containers, 0);

    // Converged follow-up pass does ZERO work (never re-indexes fresh rows or 0-item calendar docs!).
    let b3 = run_index_backfill_batch(&mut conn, 10)?;
    assert_eq!(b3.processed_documents, 0);
    assert_eq!(b3.processed_containers, 0);
    assert!(b3.done);

    // Verify rebuilt FTS5 document search, container search, and calendar items work.
    assert_eq!(
        search_documents_hybrid(&mut conn, "UniqueToken0", 10)?,
        vec!["doc-0"]
    );
    assert_eq!(
        search_containers_hybrid(&mut conn, "Gamma", 10)?,
        vec!["c-gamma"]
    );
    let cal = query_calendar_items_overlapping(&mut conn, "2026-06-01", "2026-06-30")?;
    assert!(cal.iter().any(|item| item.local_id == "doc-0"));
    Ok(())
}

#[test]
fn backfill_skips_corrupt_document_and_converges_across_cursor_batches()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-backfill-corrupt");
    let mut conn = open_chacha_db(&dir, "corrupt.db", 0x35);
    let mut rng = TestRng(17);
    insert_container(&mut conn, "c-1", "Folder", "admin")?;

    let mut mgr = DocumentSessionManager::new();
    for (lid, token) in [
        ("doc-a", "TokenAlpha"),
        ("doc-b", "TokenBravo"),
        ("doc-c", "TokenCharlie"),
        ("doc-d", "TokenDelta"),
    ] {
        let mut opts = OpenDocumentSessionOptions::new(lid, 550, "2026-04-01T00:00:00Z");
        opts.container_id = Some("c-1".to_owned());
        opts.create_if_missing = true;
        opts.initial_text = Some(token.to_owned());
        let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
    }

    // Corrupt doc-a's history payload and clear all search entries so all 4 are stale.
    let _ = conn.exec(&SqlQuery {
        sql: r#"UPDATE "document_history_updates" SET update_data = '!!!not-valid-base64!!!' WHERE app_kind = 'documents' AND local_id = 'doc-a'"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    for lid in ["doc-a", "doc-b", "doc-c", "doc-d"] {
        let _ = delete_document_search_entry(&mut conn, lid)?;
    }
    let _ = DOCUMENTS_APP_KIND;

    // Batch 1 (limit 2): doc-a fails and is skipped; doc-b is indexed; cursor advances to doc-b.
    let b1 = run_index_backfill_batch_with_cursor(&mut conn, 2, None)?;
    assert_eq!(b1.failed_documents, 1);
    assert_eq!(b1.processed_documents, 1);
    assert_eq!(b1.next_document_cursor.as_deref(), Some("doc-b"));
    assert!(!b1.done);

    // Batch 2 (resuming after doc-b): doc-c and doc-d are indexed and pass converges cleanly!
    let b2 =
        run_index_backfill_batch_with_cursor(&mut conn, 2, b1.next_document_cursor.as_deref())?;
    assert_eq!(b2.failed_documents, 0);
    assert_eq!(b2.processed_documents, 2);
    assert!(b2.next_document_cursor.is_none());
    assert!(b2.done);

    // All three healthy documents are searchable despite doc-a's corruption.
    assert_eq!(
        search_documents_hybrid(&mut conn, "TokenBravo", 10)?,
        vec!["doc-b"]
    );
    assert_eq!(
        search_documents_hybrid(&mut conn, "TokenCharlie", 10)?,
        vec!["doc-c"]
    );
    assert_eq!(
        search_documents_hybrid(&mut conn, "TokenDelta", 10)?,
        vec!["doc-d"]
    );
    Ok(())
}

struct FailOnDocReadStorage<'a, S: tearleads_client::ports::StoragePort> {
    inner: &'a mut S,
}

impl<S: tearleads_client::ports::StoragePort> tearleads_client::ports::StoragePort
    for FailOnDocReadStorage<'_, S>
{
    fn exec(
        &mut self,
        query: &SqlQuery,
    ) -> Result<tearleads_client::ports::SqlQueryResult, tearleads_client::ports::PortError> {
        if query.sql.contains("document_history_checkpoints") {
            return Err(tearleads_client::ports::PortError::Busy(
                "simulated SQLITE_BUSY".to_owned(),
            ));
        }
        self.inner.exec(query)
    }

    fn exec_many(
        &mut self,
        sql: &str,
        rows: &[Vec<tearleads_client::ports::SqlValue>],
    ) -> Result<u64, tearleads_client::ports::PortError> {
        self.inner.exec_many(sql, rows)
    }
}

#[test]
fn backfill_propagates_storage_errors_instead_of_counting_as_failed_documents()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-backfill-io-err");
    let mut conn = open_chacha_db(&dir, "io.db", 0x36);
    let mut rng = TestRng(19);
    insert_container(&mut conn, "c-1", "Folder", "admin")?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-io", 560, "2026-04-01T00:00:00Z");
    opts.container_id = Some("c-1".to_owned());
    opts.create_if_missing = true;
    opts.initial_text = Some("Healthy document".to_owned());
    let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
    let _ = delete_document_search_entry(&mut conn, "doc-io")?;

    let mut failing = FailOnDocReadStorage { inner: &mut conn };
    let err = run_index_backfill_batch_with_cursor(&mut failing, 4, None);
    assert!(
        err.is_err(),
        "transient SQLite storage error must propagate instead of advancing cursor"
    );
    Ok(())
}
