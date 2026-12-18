//! `has_queued_history_updates` answers the question the edit path used to
//! answer by listing every queued row with its payload.

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, SettledTailOrigin,
    append_history_updates, has_queued_history_updates, list_queued_history_updates,
    settle_queued_history_update,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
    OpenDocumentSessionOptions, TextSpliceEncoding,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const SCOPES: [(&str, &str); 4] = [
    ("documents", "doc-a"),
    ("documents", "doc-b"),
    ("container-metadata", "doc-a"),
    ("container-metadata", "doc-b"),
];

/// Records every statement that reaches the connection.
struct Recording<'a> {
    inner: &'a mut NativeSqliteConnection,
    seen: Vec<SqlQuery>,
}

impl StoragePort for Recording<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.seen.push(query.clone());
        self.inner.exec(query)
    }

    fn exec_many(&mut self, sql: &str, batch: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.seen.push(SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        });
        self.inner.exec_many(sql, batch)
    }
}

fn row(
    id: &str,
    app_kind: &str,
    local_id: &str,
    state: HistoryUpdateState,
) -> DocumentHistoryUpdate {
    DocumentHistoryUpdate {
        id: id.to_owned(),
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        update_data: "cGF5bG9hZA==".to_owned(),
        created_at: "2026-04-01T00:00:00Z".to_owned(),
        state,
    }
}

/// The existence query and the listing must agree on every scope.
fn assert_agrees(conn: &mut NativeSqliteConnection, expect_queued: &[(&str, &str)]) -> TestResult {
    for (app_kind, local_id) in SCOPES {
        let listed = !list_queued_history_updates(conn, app_kind, local_id)?.is_empty();
        let exists = has_queued_history_updates(conn, app_kind, local_id)?;
        assert_eq!(exists, listed, "{app_kind}/{local_id}");
        assert_eq!(
            exists,
            expect_queued.contains(&(app_kind, local_id)),
            "{app_kind}/{local_id}"
        );
    }
    Ok(())
}

#[test]
fn queued_existence_agrees_with_the_listing_for_every_row_state() -> TestResult {
    let dir = TempTestDir::new("queue-exists-states");
    let mut conn = open_chacha_db(&dir, "states.db", 0x31);
    assert_agrees(&mut conn, &[])?;

    // Settled tail rows of either origin are history, not queue.
    let settled = |origin| HistoryUpdateState::SettledTail {
        origin,
        rekey_count: 0,
    };
    append_history_updates(
        &mut conn,
        &[
            row(
                "tail-local",
                "documents",
                "doc-a",
                settled(SettledTailOrigin::Local),
            ),
            row(
                "tail-remote",
                "documents",
                "doc-a",
                settled(SettledTailOrigin::Remote),
            ),
        ],
    )?;
    assert_agrees(&mut conn, &[])?;

    // Another document in the same lane, then the same id in another lane.
    let queued_local = |update_id: &str, partial| HistoryUpdateState::QueuedLocal {
        update_id: update_id.to_owned(),
        partial,
        rekey_count: 0,
    };
    append_history_updates(
        &mut conn,
        &[row(
            "q-b",
            "documents",
            "doc-b",
            queued_local("upd-b", None),
        )],
    )?;
    assert_agrees(&mut conn, &[("documents", "doc-b")])?;
    append_history_updates(
        &mut conn,
        &[row(
            "q-meta-a",
            "container-metadata",
            "doc-a",
            HistoryUpdateState::Outbox {
                update_id: "upd-meta-a".to_owned(),
                partial: None,
                rekey_count: 2,
            },
        )],
    )?;
    let others = [("documents", "doc-b"), ("container-metadata", "doc-a")];
    assert_agrees(&mut conn, &others)?;

    // Each queued state on the scope itself, alone.
    let partial = Some(PartialVersionRange {
        start_version_vector: "vv-0".to_owned(),
        end_version_vector: "vv-1".to_owned(),
    });
    let outbox = HistoryUpdateState::Outbox {
        update_id: "upd-a".to_owned(),
        partial: partial.clone(),
        rekey_count: 0,
    };
    for state in [
        queued_local("upd-a", None),
        queued_local("upd-a", partial),
        outbox,
    ] {
        append_history_updates(&mut conn, &[row("q-a", "documents", "doc-a", state)])?;
        let mut with_a = others.to_vec();
        with_a.push(("documents", "doc-a"));
        assert_agrees(&mut conn, &with_a)?;
        assert!(settle_queued_history_update(
            &mut conn,
            "documents",
            "doc-a",
            "upd-a"
        )?);
        assert_agrees(&mut conn, &others)?;
        let _ = conn.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_history_updates" WHERE id = 'q-a'"#.to_owned(),
            bindings: Vec::new(),
        })?;
    }
    Ok(())
}

#[test]
fn queued_existence_reads_the_partial_index_and_no_payload() -> TestResult {
    let dir = TempTestDir::new("queue-exists-plan");
    let mut conn = open_chacha_db(&dir, "plan.db", 0x32);
    let mut recording = Recording {
        inner: &mut conn,
        seen: Vec::new(),
    };
    assert!(!has_queued_history_updates(
        &mut recording,
        "documents",
        "doc-a"
    )?);
    let [query] = recording.seen.as_slice() else {
        return Err("expected exactly one statement".into());
    };
    assert!(!query.sql.contains("update_data"));
    let plan = conn.exec(&SqlQuery {
        sql: format!("EXPLAIN QUERY PLAN {}", query.sql),
        bindings: query.bindings.clone(),
    })?;
    let plan = format!("{plan:?}");
    assert!(
        plan.contains(
            "INDEX document_history_updates_queued_scope_idx (app_kind=? AND local_id=?)"
        ),
        "{plan}"
    );
    Ok(())
}

/// A row the listing refuses to decode still counts as queued: every caller
/// treats "queued" as the answer that withholds its cleanup or shortcut.
#[test]
fn queued_existence_counts_a_row_the_listing_rejects() -> TestResult {
    let dir = TempTestDir::new("queue-exists-corrupt");
    let mut conn = open_chacha_db(&dir, "corrupt.db", 0x33);
    let _ = conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_history_updates"
                  (id, app_kind, local_id, update_data, origin, created_at, update_id)
                VALUES ('bad', 'documents', 'doc-a', '', 'remote', '2026-04-01T00:00:00Z', 'u')"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    assert!(list_queued_history_updates(&mut conn, "documents", "doc-a").is_err());
    assert!(has_queued_history_updates(&mut conn, "documents", "doc-a")?);
    Ok(())
}

fn splice(pos: usize) -> DocumentSessionEdit {
    DocumentSessionEdit::SpliceText {
        pos,
        delete_len: 0,
        insert: "x".to_owned(),
        encoding: TextSpliceEncoding::Utf16,
    }
}

/// A keystroke on a document with unsynced edits must not load them: before
/// this the commit read every queued `update_data`, twice.
#[test]
fn committed_keystroke_reads_no_queued_payloads() -> TestResult {
    let dir = TempTestDir::new("queue-exists-keystroke");
    let mut conn = open_chacha_db(&dir, "keystroke.db", 0x34);
    let mut rng = TestRng(11);
    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-note", 42, "2026-04-01T00:00:00Z");
    opts.create_if_missing = true;
    opts.initial_text = Some("hello".to_owned());
    let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
    for pos in 0..3 {
        let _ = mgr.apply_edit(
            &mut conn,
            &mut rng,
            "doc-note",
            &splice(pos),
            DocumentSessionCommitMode::Immediate,
            "2026-04-01T00:00:01Z",
        )?;
    }
    let queued_before = list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-note")?;
    assert_eq!(queued_before.len(), 4);

    let mut recording = Recording {
        inner: &mut conn,
        seen: Vec::new(),
    };
    let snapshot = mgr.apply_edit(
        &mut recording,
        &mut rng,
        "doc-note",
        &splice(3),
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:02Z",
    )?;
    assert!(snapshot.queued_update_id.is_some());
    assert!(snapshot.has_pending_local_writes);

    let history: Vec<&str> = recording
        .seen
        .iter()
        .map(|q| q.sql.trim_start())
        .filter(|sql| sql.contains(r#""document_history_updates""#))
        .collect();
    let reads: Vec<&&str> = history
        .iter()
        .filter(|sql| sql.starts_with("SELECT"))
        .collect();
    assert_eq!(reads.len(), 2, "{history:?}");
    assert!(
        reads.iter().all(|sql| !sql.contains("update_data")),
        "{history:?}"
    );
    assert_eq!(
        history
            .iter()
            .filter(|sql| sql.starts_with("INSERT"))
            .count(),
        1,
        "{history:?}"
    );
    assert_eq!(
        list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-note")?.len(),
        5
    );
    Ok(())
}
