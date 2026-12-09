//! Repositories for document sync verdicts (`document_void_updates`,
//! `document_sync_progress`, and `document_peer_preemptions`).
//!
//! Aligned with `formal/tla/document-sync/VoidUpdateProgress.tla` and
//! `formal/tla/document-sync/ContentKeyCommitment.tla`: every verdict is
//! scoped to `(app_kind, local_id)` and tagged with the running `judge`
//! identifier so a decoder/rule upgrade re-judges previously voided updates.

use crate::ports::{SqlValue, StoragePort};

use super::verdicts_types::{CursorTransition, PullPremise, compute_cursor_transition};
pub use super::verdicts_types::{
    DocumentPeerPreemption, DocumentSyncProgress, DocumentSyncVerdictInput,
    DocumentSyncVerdictOutcome, DocumentVoidStage, DocumentVoidVerdict, MAX_LORO_RUNTIME_ATTEMPTS,
    PullPageKind, PullPagePosition, RecordedDocumentVoid,
};
use super::{
    RepoError, exec_sql, opt_i64, opt_i64_bind, opt_text, opt_text_bind, req_text, run_in_savepoint,
};

/// Reads the stored `document_sync_progress` row for `(app_kind, local_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_document_sync_progress<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<DocumentSyncProgress>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT app_kind, local_id, document_id, through_update_id, through_update_count,
                  through_version, judge, pull_judge, pull_sent_cursor
           FROM "document_sync_progress"
           WHERE app_kind = ?1 AND local_id = ?2"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(DocumentSyncProgress {
        app_kind: req_text(row, "document_sync_progress", "app_kind")?,
        local_id: req_text(row, "document_sync_progress", "local_id")?,
        document_id: req_text(row, "document_sync_progress", "document_id")?,
        through_update_id: opt_text(row, "document_sync_progress", "through_update_id")?,
        through_update_count: opt_i64(row, "document_sync_progress", "through_update_count")?,
        through_version: opt_text(row, "document_sync_progress", "through_version")?,
        judge: opt_text(row, "document_sync_progress", "judge")?,
        pull_judge: opt_text(row, "document_sync_progress", "pull_judge")?,
        pull_sent_cursor: opt_text(row, "document_sync_progress", "pull_sent_cursor")?,
    }))
}

/// Reads all recorded import-judge void rows (`loro_import`, `loro_metadata`,
/// `loro_runtime`) for `(app_kind, local_id, judge)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_recorded_import_voids<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    judge: &str,
) -> Result<Vec<RecordedDocumentVoid>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT update_id, stage, attempts
           FROM "document_void_updates"
           WHERE app_kind = ?1 AND local_id = ?2 AND judge = ?3
             AND stage IN ('loro_import', 'loro_metadata', 'loro_runtime')
           ORDER BY update_id ASC"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(judge.to_owned()),
        ],
    )?;
    res.rows
        .iter()
        .map(|row| {
            let raw_stage = req_text(row, "document_void_updates", "stage")?;
            let stage =
                DocumentVoidStage::parse(&raw_stage).ok_or_else(|| RepoError::CorruptRow {
                    table: "document_void_updates",
                    column: "stage",
                    detail: format!("unknown void stage {raw_stage}"),
                })?;
            Ok(RecordedDocumentVoid {
                update_id: req_text(row, "document_void_updates", "update_id")?,
                stage,
                attempts: opt_i64(row, "document_void_updates", "attempts")?,
            })
        })
        .collect()
}

/// Lists all final void update IDs for `document_id` under `judge` across any
/// local scope (unsettled `loro_runtime` attempts below
/// [`MAX_LORO_RUNTIME_ATTEMPTS`] are excluded).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_final_void_update_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    judge: &str,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT DISTINCT update_id
           FROM "document_void_updates"
           WHERE document_id = ?1 AND judge = ?2
             AND (stage <> 'loro_runtime' OR COALESCE(attempts, 0) >= ?3)
           ORDER BY update_id ASC"#,
        vec![
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(judge.to_owned()),
            SqlValue::Integer(MAX_LORO_RUNTIME_ATTEMPTS),
        ],
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "document_void_updates", "update_id"))
        .collect()
}

/// Records the processed cursor for a newly created document's committed seed
/// update (`through_update_count = 1`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_committed_seed_progress<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    seed_update_id: &str,
    frontier_version: &str,
    judge: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "record_seed_progress", |tx| {
        let doc_res = exec_sql(
            tx,
            r#"SELECT document_id FROM "documents" WHERE app_kind = ?1 AND local_id = ?2"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        )?;
        if let Some(row) = doc_res.rows.first()
            && let Some(bound_id) = opt_text(row, "documents", "document_id")?
            && bound_id != document_id
        {
            return Err(RepoError::InvalidInput(format!(
                "refusing seed progress for document {document_id} on local row bound to {bound_id}"
            )));
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_sync_progress" (
                 app_kind, local_id, document_id, through_update_id, through_update_count,
                 through_version, judge, pull_judge, pull_sent_cursor
               ) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, NULL, NULL)
               ON CONFLICT (app_kind, local_id) DO UPDATE SET
                 document_id = excluded.document_id,
                 through_update_id = excluded.through_update_id,
                 through_update_count = excluded.through_update_count,
                 through_version = excluded.through_version,
                 judge = excluded.judge,
                 pull_judge = NULL,
                 pull_sent_cursor = NULL"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(document_id.to_owned()),
                SqlValue::Text(seed_update_id.to_owned()),
                SqlValue::Text(frontier_version.to_owned()),
                SqlValue::Text(judge.to_owned()),
            ],
        )?;
        Ok(())
    })
}

/// Atomically records one sync page's accepted updates, void verdicts, peer
/// preemptions, and processed-cursor transition inside a savepoint.
///
/// Mirrors `recordDocumentSyncVerdictsInTransaction`: if the `documents` row
/// was deleted or rebound to a different `document_id`, records nothing.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn record_document_sync_verdicts<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &DocumentSyncVerdictInput<'_>,
) -> Result<DocumentSyncVerdictOutcome, RepoError> {
    run_in_savepoint(storage, "record_doc_verdicts", |tx| {
        let doc_res = exec_sql(
            tx,
            r#"SELECT document_id, snapshot_end_version
               FROM "documents"
               WHERE app_kind = ?1 AND local_id = ?2"#,
            vec![
                SqlValue::Text(input.app_kind.to_owned()),
                SqlValue::Text(input.local_id.to_owned()),
            ],
        )?;
        let Some(doc_row) = doc_res.rows.first() else {
            return Ok(DocumentSyncVerdictOutcome::default());
        };
        if opt_text(doc_row, "documents", "document_id")?.as_deref() != Some(input.document_id) {
            return Ok(DocumentSyncVerdictOutcome::default());
        }
        let frontier = req_text(doc_row, "documents", "snapshot_end_version")?;

        delete_accepted_voids(tx, input)?;
        let newly_voided = upsert_void_rows(tx, input)?;
        let newly_preempted = insert_peer_preemptions(tx, input)?;

        let stored_premise = match input.pull_page {
            Some(page) if matches!(page.kind, PullPageKind::Middle | PullPageKind::Last) => {
                read_pull_premise(tx, input)?
            }
            _ => None,
        };
        let transition =
            compute_cursor_transition(input.judge, input.pull_page, &frontier, stored_premise);
        apply_cursor_transition(tx, input, transition)?;

        Ok(DocumentSyncVerdictOutcome {
            newly_voided_update_ids: newly_voided,
            newly_preempted_update_ids: newly_preempted,
        })
    })
}

fn delete_accepted_voids<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &DocumentSyncVerdictInput<'_>,
) -> Result<(), RepoError> {
    if input.accepted_update_ids.is_empty() {
        return Ok(());
    }
    let batch: Vec<Vec<SqlValue>> = input
        .accepted_update_ids
        .iter()
        .map(|uid| {
            vec![
                SqlValue::Text(input.app_kind.to_owned()),
                SqlValue::Text(input.local_id.to_owned()),
                SqlValue::Text(uid.clone()),
            ]
        })
        .collect();
    let _ = tx.exec_many(
        r#"DELETE FROM "document_void_updates"
           WHERE app_kind = ?1 AND local_id = ?2 AND update_id = ?3"#,
        &batch,
    )?;
    Ok(())
}

fn upsert_void_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &DocumentSyncVerdictInput<'_>,
) -> Result<Vec<String>, RepoError> {
    let mut newly_voided = Vec::new();
    for voided in input.voids {
        let existed = exec_sql(
            tx,
            r#"SELECT 1 FROM "document_void_updates"
               WHERE app_kind = ?1 AND local_id = ?2 AND update_id = ?3 AND judge = ?4"#,
            vec![
                SqlValue::Text(input.app_kind.to_owned()),
                SqlValue::Text(input.local_id.to_owned()),
                SqlValue::Text(voided.update_id.clone()),
                SqlValue::Text(input.judge.to_owned()),
            ],
        )?;
        if existed.rows.is_empty() {
            newly_voided.push(voided.update_id.clone());
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_void_updates" (
                 app_kind, local_id, document_id, update_id, stage, message,
                 attempts, judge, voided_at
               ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
               ON CONFLICT (app_kind, local_id, update_id) DO UPDATE SET
                 document_id = excluded.document_id,
                 attempts = CASE
                   WHEN document_void_updates.judge = excluded.judge
                   THEN COALESCE(excluded.attempts, document_void_updates.attempts)
                   ELSE excluded.attempts
                 END,
                 judge = excluded.judge,
                 message = CASE
                   WHEN document_void_updates.stage = excluded.stage
                     AND document_void_updates.judge = excluded.judge
                   THEN document_void_updates.message
                   ELSE excluded.message
                 END,
                 stage = excluded.stage"#,
            vec![
                SqlValue::Text(input.app_kind.to_owned()),
                SqlValue::Text(input.local_id.to_owned()),
                SqlValue::Text(input.document_id.to_owned()),
                SqlValue::Text(voided.update_id.clone()),
                SqlValue::Text(voided.stage.as_str().to_owned()),
                SqlValue::Text(voided.message.clone()),
                opt_i64_bind(voided.attempts),
                SqlValue::Text(input.judge.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
    }
    Ok(newly_voided)
}

fn insert_peer_preemptions<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &DocumentSyncVerdictInput<'_>,
) -> Result<Vec<String>, RepoError> {
    let mut newly = Vec::new();
    for p in input.preemptions {
        let res = exec_sql(
            tx,
            r#"INSERT OR IGNORE INTO "document_peer_preemptions" (
                 app_kind, local_id, document_id, update_id, peer_id,
                 writer_user_id, author_fingerprint, noticed_at
               ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#,
            vec![
                SqlValue::Text(input.app_kind.to_owned()),
                SqlValue::Text(input.local_id.to_owned()),
                SqlValue::Text(input.document_id.to_owned()),
                SqlValue::Text(p.update_id.clone()),
                SqlValue::Text(p.peer_id.clone()),
                opt_text_bind(p.writer_user_id.as_deref()),
                opt_text_bind(p.author_fingerprint.as_deref()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        if res.rows_affected > 0 {
            newly.push(p.update_id.clone());
        }
    }
    Ok(newly)
}

fn read_pull_premise<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &DocumentSyncVerdictInput<'_>,
) -> Result<Option<PullPremise>, RepoError> {
    let Some(progress) = get_document_sync_progress(tx, input.app_kind, input.local_id)? else {
        return Ok(None);
    };
    if progress.document_id != input.document_id {
        return Ok(None);
    }
    Ok(progress.pull_judge.map(|judge| PullPremise {
        judge,
        sent_cursor: progress.pull_sent_cursor,
    }))
}

fn apply_cursor_transition<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &DocumentSyncVerdictInput<'_>,
    transition: CursorTransition,
) -> Result<(), RepoError> {
    match transition {
        CursorTransition::Unchanged => Ok(()),
        CursorTransition::Pulling(premise) => {
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "document_sync_progress" (
                     app_kind, local_id, document_id, pull_judge, pull_sent_cursor
                   ) VALUES (?1, ?2, ?3, ?4, ?5)
                   ON CONFLICT (app_kind, local_id) DO UPDATE SET
                     through_update_id = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN document_sync_progress.through_update_id ELSE NULL END,
                     through_update_count = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN document_sync_progress.through_update_count ELSE NULL END,
                     through_version = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN document_sync_progress.through_version ELSE NULL END,
                     judge = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN document_sync_progress.judge ELSE NULL END,
                     document_id = excluded.document_id,
                     pull_judge = excluded.pull_judge,
                     pull_sent_cursor = excluded.pull_sent_cursor"#,
                vec![
                    SqlValue::Text(input.app_kind.to_owned()),
                    SqlValue::Text(input.local_id.to_owned()),
                    SqlValue::Text(input.document_id.to_owned()),
                    SqlValue::Text(premise.judge),
                    opt_text_bind(premise.sent_cursor.as_deref()),
                ],
            )?;
            Ok(())
        }
        CursorTransition::Abandoned => {
            let _ = exec_sql(
                tx,
                r#"UPDATE "document_sync_progress"
                   SET through_update_id = CASE WHEN document_id = ?3 THEN through_update_id ELSE NULL END,
                       through_update_count = CASE WHEN document_id = ?3 THEN through_update_count ELSE NULL END,
                       through_version = CASE WHEN document_id = ?3 THEN through_version ELSE NULL END,
                       judge = CASE WHEN document_id = ?3 THEN judge ELSE NULL END,
                       document_id = ?3,
                       pull_judge = NULL,
                       pull_sent_cursor = NULL
                   WHERE app_kind = ?1 AND local_id = ?2"#,
                vec![
                    SqlValue::Text(input.app_kind.to_owned()),
                    SqlValue::Text(input.local_id.to_owned()),
                    SqlValue::Text(input.document_id.to_owned()),
                ],
            )?;
            Ok(())
        }
        CursorTransition::Advanced {
            drops_other_judges,
            through,
        } => apply_advanced_transition(tx, input, drops_other_judges, through),
    }
}

fn apply_advanced_transition<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &DocumentSyncVerdictInput<'_>,
    drops_other_judges: bool,
    through: Option<(String, i64, String)>,
) -> Result<(), RepoError> {
    if drops_other_judges {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_void_updates"
               WHERE app_kind = ?1 AND local_id = ?2 AND judge <> ?3"#,
            vec![
                SqlValue::Text(input.app_kind.to_owned()),
                SqlValue::Text(input.local_id.to_owned()),
                SqlValue::Text(input.judge.to_owned()),
            ],
        )?;
    }
    let (uid, count, ver, judge_val) = match through {
        Some((u, c, v)) => (Some(u), Some(c), Some(v), Some(input.judge)),
        None => (None, None, None, None),
    };
    let _ = exec_sql(
        tx,
        r#"INSERT INTO "document_sync_progress" (
             app_kind, local_id, document_id, through_update_id,
             through_update_count, through_version, judge,
             pull_judge, pull_sent_cursor
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL)
           ON CONFLICT (app_kind, local_id) DO UPDATE SET
             through_update_id = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN COALESCE(excluded.through_update_id, document_sync_progress.through_update_id) ELSE excluded.through_update_id END,
             through_update_count = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN COALESCE(excluded.through_update_count, document_sync_progress.through_update_count) ELSE excluded.through_update_count END,
             through_version = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN COALESCE(excluded.through_version, document_sync_progress.through_version) ELSE excluded.through_version END,
             judge = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN COALESCE(excluded.judge, document_sync_progress.judge) ELSE excluded.judge END,
             document_id = excluded.document_id,
             pull_judge = NULL,
             pull_sent_cursor = NULL"#,
        vec![
            SqlValue::Text(input.app_kind.to_owned()),
            SqlValue::Text(input.local_id.to_owned()),
            SqlValue::Text(input.document_id.to_owned()),
            opt_text_bind(uid.as_deref()),
            opt_i64_bind(count),
            opt_text_bind(ver.as_deref()),
            opt_text_bind(judge_val),
        ],
    )?;
    Ok(())
}
