#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::calendar::{
    DocumentCalendarIndexEntry, DocumentCalendarItem, delete_document_calendar,
    query_calendar_items_overlapping, replace_document_calendar,
};
use tearleads_client::repos::search::{
    DocumentSearchEntry, delete_container_search_entry, delete_document_search_entry,
    search_containers_hybrid, search_documents_hybrid, upsert_container_search_entry,
    upsert_document_search_entry,
};
use tearleads_client::schema::{
    CANONICAL_LOCAL_SCHEMA_MIGRATIONS, ensure_full_database_schema, migrate_local_schema_subset,
};

use crate::NativeSqliteConnection;

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let dir = std::env::temp_dir().join(format!(
        "tearleads-sqlite-repo-search-{prefix}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn exercise_document_search(conn: &mut NativeSqliteConnection) {
    let doc1 = DocumentSearchEntry {
        local_id: "doc-1".to_owned(),
        title: "Résumé Roadmap".to_owned(),
        structured_text: "cryptography post-quantum".to_owned(),
        attachment_text: "architecture.pdf".to_owned(),
        body_text: "Co-located worker design".to_owned(),
        type_text: "note notes".to_owned(),
        index_version: 2,
        snapshot_end_version: "vv-1".to_owned(),
    };
    let doc2 = DocumentSearchEntry {
        local_id: "doc-2".to_owned(),
        title: "Grocery List".to_owned(),
        structured_text: String::new(),
        attachment_text: String::new(),
        body_text: "Espresso beans".to_owned(),
        type_text: "to-do list todo list todos lists".to_owned(),
        index_version: 2,
        snapshot_end_version: "vv-1".to_owned(),
    };
    let r1 = upsert_document_search_entry(conn, &doc1).unwrap();
    let _ = upsert_document_search_entry(conn, &doc2).unwrap();

    assert_eq!(
        search_documents_hybrid(conn, "resume", 10).unwrap(),
        vec!["doc-1"]
    );
    assert_eq!(
        search_documents_hybrid(conn, "graph", 10).unwrap(),
        vec!["doc-1"]
    );
    assert_eq!(
        search_documents_hybrid(conn, "todo", 10).unwrap(),
        vec!["doc-2"]
    );
    assert_eq!(
        search_documents_hybrid(conn, "todo espresso", 10).unwrap(),
        vec!["doc-2"]
    );
    // Trigram substring inside `type_text` ("odo" in "todo") must not match.
    assert_eq!(search_documents_hybrid(conn, "odo", 10).unwrap().len(), 0);

    let r1_updated = upsert_document_search_entry(
        conn,
        &DocumentSearchEntry {
            title: "Final Blueprint".to_owned(),
            body_text: "Rust native storage".to_owned(),
            ..doc1
        },
    )
    .unwrap();
    assert_eq!(r1_updated, r1);
    assert_eq!(
        search_documents_hybrid(conn, "resume", 10).unwrap().len(),
        0
    );
    assert_eq!(
        search_documents_hybrid(conn, "bluepr", 10).unwrap(),
        vec!["doc-1"]
    );
    // Insert a second matching document to exercise word+trigram dedupe and `limit` truncation.
    let doc3 = DocumentSearchEntry {
        local_id: "doc-3".to_owned(),
        title: "Blueprint Notes".to_owned(),
        structured_text: String::new(),
        attachment_text: String::new(),
        body_text: "Secondary blueprint draft".to_owned(),
        type_text: "note notes".to_owned(),
        index_version: 2,
        snapshot_end_version: "vv-1".to_owned(),
    };
    let _ = upsert_document_search_entry(conn, &doc3).unwrap();
    assert_eq!(
        search_documents_hybrid(conn, "blueprint", 10)
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        search_documents_hybrid(conn, "blueprint", 1).unwrap().len(),
        1
    );
    assert!(delete_document_search_entry(conn, "doc-3").unwrap());

    assert!(delete_document_search_entry(conn, "doc-2").unwrap());
    assert_eq!(
        search_documents_hybrid(conn, "espresso", 10).unwrap().len(),
        0
    );
}

fn exercise_container_search(conn: &mut NativeSqliteConnection) {
    upsert_container_search_entry(conn, "ctr-1", "Taxes 2026", "Taxes 2026").unwrap();
    upsert_container_search_entry(conn, "ctr-2", "Temporary", "Temporary").unwrap();
    assert_eq!(
        search_containers_hybrid(conn, "axes", 10).unwrap(),
        vec!["ctr-1"]
    );
    upsert_container_search_entry(conn, "ctr-1", "Receipts", "Receipts").unwrap();
    assert_eq!(
        search_containers_hybrid(conn, "taxes", 10).unwrap().len(),
        0
    );
    assert_eq!(
        search_containers_hybrid(conn, "ceipt", 10).unwrap(),
        vec!["ctr-1"]
    );
    assert_eq!(
        search_containers_hybrid(conn, "folder", 10).unwrap(),
        vec!["ctr-1", "ctr-2"]
    );
    assert_eq!(
        search_containers_hybrid(conn, "folder receipts", 10).unwrap(),
        vec!["ctr-1"]
    );
    // Trigram substring inside `type_text` ("old" in "folder") must not match.
    assert_eq!(search_containers_hybrid(conn, "old", 10).unwrap().len(), 0);
    assert!(delete_container_search_entry(conn, "ctr-2").unwrap());
    assert_eq!(search_containers_hybrid(conn, "temp", 10).unwrap().len(), 0);
}

fn exercise_calendar_and_vacuum_integrity(conn: &mut NativeSqliteConnection) {
    let cal_index = DocumentCalendarIndexEntry {
        local_id: "cal-1".to_owned(),
        index_version: 1,
        snapshot_end_version: "vv-1".to_owned(),
        is_calendar_source: true,
        calendar_color: Some("blue".to_owned()),
        calendar_description: Some("Team releases".to_owned()),
        calendar_time_zone: Some("UTC".to_owned()),
    };
    let event1 = DocumentCalendarItem {
        local_id: "cal-1".to_owned(),
        item_key: "event:1".to_owned(),
        category: "event".to_owned(),
        title: "Launch Review".to_owned(),
        all_day: false,
        start_date: "2026-06-10".to_owned(),
        start_time: Some("10:00".to_owned()),
        end_date: "2026-06-10".to_owned(),
        end_time: Some("11:00".to_owned()),
        time_zone: Some("UTC".to_owned()),
        location: "Room A".to_owned(),
        notes: "Check FTS5".to_owned(),
        repeat: String::new(),
        repeat_interval: 1,
        repeat_until: None,
        exdates: String::new(),
        row_id: Some("1".to_owned()),
    };
    let recurring = DocumentCalendarItem {
        item_key: "event:2".to_owned(),
        title: "Weekly Standup".to_owned(),
        start_date: "2026-05-01".to_owned(),
        end_date: "2026-05-01".to_owned(),
        repeat: "weekly".to_owned(),
        repeat_until: None,
        ..event1.clone()
    };
    let expired_recurring = DocumentCalendarItem {
        item_key: "event:3".to_owned(),
        title: "Ended Sprint".to_owned(),
        start_date: "2026-01-01".to_owned(),
        end_date: "2026-01-01".to_owned(),
        repeat: "weekly".to_owned(),
        repeat_until: Some("2026-05-31".to_owned()),
        ..event1.clone()
    };
    replace_document_calendar(
        conn,
        &cal_index,
        &[event1.clone(), recurring, expired_recurring],
    )
    .unwrap();
    // June query includes event1 + open-ended recurring (`repeat_until IS NULL`)
    // and excludes `expired_recurring` (`repeat_until = 2026-05-31 < 2026-06-01`).
    let hits = query_calendar_items_overlapping(conn, "2026-06-01", "2026-06-30").unwrap();
    assert_eq!(hits.len(), 2);
    // May query includes `expired_recurring` because `repeat_until >= 2026-05-01`.
    let may_hits = query_calendar_items_overlapping(conn, "2026-05-01", "2026-05-31").unwrap();
    assert_eq!(may_hits.len(), 2);

    // Second replace exercises the external-content FTS5 'delete' path before re-inserting.
    let updated_event = DocumentCalendarItem {
        title: "Ship Milestone".to_owned(),
        notes: "Updated release plan".to_owned(),
        ..event1
    };
    // Mismatched item.local_id must be rejected with InvalidInput rather than silently reassigned.
    let wrong_local = DocumentCalendarItem {
        local_id: "other-doc".to_owned(),
        ..updated_event.clone()
    };
    assert!(matches!(
        replace_document_calendar(conn, &cal_index, &[wrong_local]),
        Err(tearleads_client::repos::RepoError::InvalidInput(_))
    ));

    replace_document_calendar(conn, &cal_index, &[updated_event]).unwrap();
    let hits_after = query_calendar_items_overlapping(conn, "2026-06-01", "2026-06-30").unwrap();
    assert_eq!(hits_after.len(), 1);
    assert_eq!(hits_after[0].title, "Ship Milestone");

    let old_fts = conn
        .exec(&SqlQuery {
            sql: r#"SELECT rowid FROM "document_calendar_items_fts_word" WHERE "document_calendar_items_fts_word" MATCH 'Launch'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(old_fts.rows.len(), 0);
    let new_fts = conn
        .exec(&SqlQuery {
            sql: r#"SELECT rowid FROM "document_calendar_items_fts_trigram" WHERE "document_calendar_items_fts_trigram" MATCH '"ilest"'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(new_fts.rows.len(), 1);
    verify_fts5_integrity_after_vacuum(conn);
}

fn assert_calendar_deleted(conn: &mut NativeSqliteConnection, local_id: &str) {
    delete_document_calendar(conn, local_id).unwrap();
    assert_eq!(
        query_calendar_items_overlapping(conn, "2026-01-01", "2026-12-31")
            .unwrap()
            .len(),
        0
    );
    let idx_after = conn
        .exec(&SqlQuery {
            sql: r#"SELECT 1 FROM "document_calendar_index" WHERE local_id = ?1"#.to_owned(),
            bindings: vec![tearleads_client::ports::SqlValue::Text(local_id.to_owned())],
        })
        .unwrap();
    assert_eq!(idx_after.rows.len(), 0);
    for fts in [
        "document_calendar_items_fts_word",
        "document_calendar_items_fts_trigram",
    ] {
        let fts_after = conn
            .exec(&SqlQuery {
                sql: format!(r#"SELECT rowid FROM "{fts}" WHERE "{fts}" MATCH 'Milestone'"#),
                bindings: Vec::new(),
            })
            .unwrap();
        assert_eq!(
            fts_after.rows.len(),
            0,
            "{fts} should be empty after delete"
        );
    }
}

fn verify_fts5_integrity_after_vacuum(conn: &mut NativeSqliteConnection) {
    conn.exec(&SqlQuery {
        sql: "VACUUM".to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    for fts in [
        "document_search_fts_word",
        "document_search_fts_trigram",
        "container_search_fts_word",
        "container_search_fts_trigram",
        "document_calendar_items_fts_word",
        "document_calendar_items_fts_trigram",
    ] {
        conn.exec(&SqlQuery {
            sql: format!(r#"INSERT INTO "{fts}" ("{fts}") VALUES ('integrity-check')"#),
            bindings: Vec::new(),
        })
        .unwrap();
    }
}

#[test]
fn fts5_search_and_calendar_repositories_stay_synced_across_updates_deletes_vacuum_and_reopen() {
    let dir = temp_dir("fts5-repos");
    let db_path = dir.join("search.db");
    let path_str = db_path.to_str().unwrap();
    let key = [0x33_u8; 32];

    {
        let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
        exercise_document_search(&mut conn);
        exercise_container_search(&mut conn);
        exercise_calendar_and_vacuum_integrity(&mut conn);
    }

    {
        let mut reopened = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        assert_eq!(
            search_documents_hybrid(&mut reopened, "blueprint", 10).unwrap(),
            vec!["doc-1"]
        );
        assert_eq!(
            search_containers_hybrid(&mut reopened, "receipts", 10).unwrap(),
            vec!["ctr-1"]
        );
        assert_eq!(
            query_calendar_items_overlapping(&mut reopened, "2026-06-10", "2026-06-10")
                .unwrap()
                .len(),
            1
        );
        assert_calendar_deleted(&mut reopened, "cal-1");
        verify_fts5_integrity_after_vacuum(&mut reopened);
    }

    let _ = fs::remove_dir_all(&dir);
}

fn seed_v25_search_database(conn: &mut NativeSqliteConnection, include_word_fts: bool) {
    let prefix_v25 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..24];
    migrate_local_schema_subset(conn, prefix_v25, 1_000, |_| Ok(())).unwrap();
    for sql in [
        r#"CREATE TABLE "document_search_content" (
            "search_rowid" INTEGER PRIMARY KEY,
            "local_id" TEXT NOT NULL UNIQUE,
            "title" TEXT NOT NULL DEFAULT '',
            "structured_text" TEXT NOT NULL DEFAULT '',
            "attachment_text" TEXT NOT NULL DEFAULT '',
            "body_text" TEXT NOT NULL DEFAULT '',
            "index_version" INTEGER NOT NULL DEFAULT 1,
            "snapshot_end_version" TEXT NOT NULL DEFAULT ''
        )"#,
        r#"CREATE TABLE "container_search_content" (
            "search_rowid" INTEGER PRIMARY KEY,
            "container_id" TEXT NOT NULL UNIQUE,
            "source_name" TEXT NOT NULL DEFAULT '',
            "name" TEXT NOT NULL DEFAULT ''
        )"#,
        r#"INSERT INTO "document_search_content" (local_id, title, body_text, index_version, snapshot_end_version)
           VALUES ('doc-v25', 'Weekend Errands', 'Buy milk', 1, 'vv-1')"#,
        r#"INSERT INTO "container_search_content" (container_id, source_name, name)
           VALUES ('ctr-v25', 'Receipts', 'Receipts')"#,
    ] {
        conn.exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    }
    if include_word_fts {
        for sql in [
            r#"CREATE VIRTUAL TABLE "document_search_fts_word" USING fts5(
                title, structured_text, attachment_text, body_text,
                content='document_search_content', content_rowid='search_rowid',
                tokenize='unicode61 remove_diacritics 2'
            )"#,
            r#"INSERT INTO "document_search_fts_word"("document_search_fts_word") VALUES('rebuild')"#,
            r#"CREATE VIRTUAL TABLE "container_search_fts_word" USING fts5(
                name,
                content='container_search_content', content_rowid='search_rowid',
                tokenize='unicode61 remove_diacritics 2'
            )"#,
            r#"INSERT INTO "container_search_fts_word"("container_search_fts_word") VALUES('rebuild')"#,
        ] {
            conn.exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
        }
    }
}

#[test]
fn rust_ensure_full_schema_rebuilds_search_fts_after_v25_upgrade_and_backup_restore() {
    for include_word_fts in [true, false] {
        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        seed_v25_search_database(&mut conn, include_word_fts);
        ensure_full_database_schema(&mut conn, 2_000).unwrap();

        // Existing rows must already be searchable in word FTS5 before any rewrite.
        assert_eq!(
            search_documents_hybrid(&mut conn, "weekend", 10).unwrap(),
            vec!["doc-v25"]
        );
        assert_eq!(
            search_containers_hybrid(&mut conn, "receipts", 10).unwrap(),
            vec!["ctr-v25"]
        );

        // Upserting v2 document and reconciling container must delete old FTS entries
        // cleanly without corrupting external-content FTS5 tables.
        let _ = upsert_document_search_entry(
            &mut conn,
            &DocumentSearchEntry {
                local_id: "doc-v25".to_owned(),
                title: "Weekend Errands".to_owned(),
                structured_text: String::new(),
                attachment_text: String::new(),
                body_text: "Buy milk".to_owned(),
                type_text: "to-do list todo list todos lists".to_owned(),
                index_version: 2,
                snapshot_end_version: "vv-1".to_owned(),
            },
        )
        .unwrap();
        let _ =
            upsert_container_search_entry(&mut conn, "ctr-v25", "Receipts", "Receipts").unwrap();

        assert_eq!(
            search_documents_hybrid(&mut conn, "todo", 10).unwrap(),
            vec!["doc-v25"]
        );
        assert_eq!(
            search_containers_hybrid(&mut conn, "folder", 10).unwrap(),
            vec!["ctr-v25"]
        );
        verify_fts5_integrity_after_vacuum(&mut conn);
    }
}
