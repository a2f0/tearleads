//! Synchronous transactional SQLite projection materializer uniting
//! [`crate::crdt`], [`crate::projectors`], and [`tearleads_client::repos`]
//! inside one atomic SQLite savepoint over [`StoragePort`].

use loro::LoroDoc;
use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::calendar::{
    DocumentCalendarIndexEntry, DocumentCalendarItem, replace_document_calendar,
};
use tearleads_client::repos::documents::{DocumentProjectionRecord, upsert_document_projection};
use tearleads_client::repos::search::{
    DocumentSearchEntry, delete_document_search_entry, upsert_document_search_entry,
};

use crate::crdt::document_shape::{
    list_document_attachments, list_document_rows, serialize_document_attachment_names,
};
use crate::crdt::encode_version_vector;
use crate::projectors::{
    ContactProjectionRow, DocumentFieldValidationIssue, extract_contact_projection,
    extract_document_calendar_projection, extract_document_search_projection,
    project_loro_document,
};

/// Current document search index schema version (`DOCUMENT_SEARCH_INDEX_VERSION`).
pub const DOCUMENT_SEARCH_INDEX_VERSION: i64 = 1;
/// Current document calendar index schema version (`DOCUMENT_CALENDAR_INDEX_VERSION`).
pub const DOCUMENT_CALENDAR_INDEX_VERSION: i64 = 1;

/// Metadata supplied by the caller when materializing a document's projections.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentMaterializationInput<'a> {
    /// Stable device-local document id.
    pub local_id: &'a str,
    /// Server document id once synced.
    pub document_id: Option<&'a str>,
    /// Primary container id (`None` when orphaned).
    pub container_id: Option<&'a str>,
    /// Owning organization id fallback when orphaned.
    pub organization_id: Option<&'a str>,
    /// Optional custom icon slug (`<pack>:<name>`).
    pub icon: Option<&'a str>,
    /// ISO-8601 projection update timestamp.
    pub updated_at: &'a str,
}

/// Summary returned after atomically materializing all SQLite projections for a document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentMaterializationSummary {
    /// Projected document kind.
    pub document_kind: String,
    /// Projected display title.
    pub title: String,
    /// Base64 Loro oplog version vector stamped onto search & calendar index rows.
    pub snapshot_end_version: String,
    /// Field & row validation issues produced by the projector.
    pub field_validation_issues: Vec<DocumentFieldValidationIssue>,
    /// Whether the document was indexed in `document_search_content` + FTS5.
    pub search_indexed: bool,
    /// Number of normalized items written to `document_calendar_items` + FTS5.
    pub calendar_item_count: usize,
    /// Whether `contact_projection` was populated for this document.
    pub contact_projected: bool,
}

fn opt_text_bind(value: Option<&str>) -> SqlValue {
    match value {
        Some(text) => SqlValue::Text(text.to_owned()),
        None => SqlValue::Null,
    }
}

fn exec_sql<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<(), RepoError> {
    let _ = storage.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })?;
    Ok(())
}

fn rollback_and_release<S: StoragePort + ?Sized>(
    storage: &mut S,
    savepoint: &str,
) -> Result<(), PortError> {
    let rb = storage.exec(&SqlQuery {
        sql: format!("ROLLBACK TO SAVEPOINT {savepoint}"),
        bindings: Vec::new(),
    });
    let rel = storage.exec(&SqlQuery {
        sql: format!("RELEASE SAVEPOINT {savepoint}"),
        bindings: Vec::new(),
    });
    rb.and(rel).map(|_| ())
}

fn with_materializer_savepoint<S, T, F>(
    storage: &mut S,
    savepoint: &str,
    op: F,
) -> Result<T, RepoError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<T, RepoError>,
{
    exec_sql(storage, &format!("SAVEPOINT {savepoint}"), Vec::new())?;
    match op(storage) {
        Ok(val) => {
            if let Err(release_err) = exec_sql(
                storage,
                &format!("RELEASE SAVEPOINT {savepoint}"),
                Vec::new(),
            ) {
                if let Err(rollback) = rollback_and_release(storage, savepoint) {
                    return Err(RepoError::SavepointRollbackFailed {
                        inner: release_err.to_string(),
                        rollback,
                    });
                }
                return Err(release_err);
            }
            Ok(val)
        }
        Err(err) => {
            if let Err(rollback) = rollback_and_release(storage, savepoint) {
                return Err(RepoError::SavepointRollbackFailed {
                    inner: err.to_string(),
                    rollback,
                });
            }
            Err(err)
        }
    }
}

fn upsert_contact_projection_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    row: &ContactProjectionRow,
) -> Result<(), RepoError> {
    exec_sql(
        tx,
        r#"INSERT INTO "contact_projection" (
             local_id, document_id, container_id, first_name, last_name,
             nickname, birthday, user_id, encapsulation_public_key, is_self, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
           ON CONFLICT (local_id) DO UPDATE SET
             document_id = excluded.document_id,
             container_id = excluded.container_id,
             first_name = excluded.first_name,
             last_name = excluded.last_name,
             nickname = excluded.nickname,
             birthday = excluded.birthday,
             user_id = excluded.user_id,
             encapsulation_public_key = excluded.encapsulation_public_key,
             is_self = excluded.is_self,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(row.local_id.clone()),
            opt_text_bind(row.document_id.as_deref()),
            opt_text_bind(row.container_id.as_deref()),
            SqlValue::Text(row.first_name.clone()),
            SqlValue::Text(row.last_name.clone()),
            SqlValue::Text(row.nickname.clone()),
            SqlValue::Text(row.birthday.clone()),
            opt_text_bind(row.user_id.as_deref()),
            opt_text_bind(row.encapsulation_public_key.as_deref()),
            SqlValue::Integer(i64::from(row.is_self)),
            SqlValue::Text(row.updated_at.clone()),
        ],
    )
}

fn clear_calendar_projection<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    snapshot_end_version: &str,
) -> Result<(), RepoError> {
    replace_document_calendar(
        tx,
        &DocumentCalendarIndexEntry {
            local_id: local_id.to_owned(),
            index_version: DOCUMENT_CALENDAR_INDEX_VERSION,
            snapshot_end_version: snapshot_end_version.to_owned(),
            is_calendar_source: false,
            calendar_color: None,
            calendar_description: None,
            calendar_time_zone: None,
        },
        &[],
    )?;
    exec_sql(
        tx,
        r#"DELETE FROM "document_calendar_index" WHERE local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )
}

fn sync_calendar_projection<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    snapshot_end_version: &str,
    calendar_projection: Option<
        &tearleads_client::persistence::calendar::NormalizedCalendarProjection,
    >,
) -> Result<usize, RepoError> {
    let Some(cal) = calendar_projection else {
        clear_calendar_projection(tx, local_id, snapshot_end_version)?;
        return Ok(0);
    };
    let cal_items: Vec<DocumentCalendarItem> = cal
        .items
        .iter()
        .map(|item| DocumentCalendarItem {
            local_id: local_id.to_owned(),
            item_key: item.item_key.clone(),
            category: item.category.clone(),
            title: item.title.clone(),
            all_day: item.all_day,
            start_date: item.start_date.clone(),
            start_time: item.start_time.clone(),
            end_date: item.end_date.clone(),
            end_time: item.end_time.clone(),
            time_zone: item.time_zone.clone(),
            location: item.location.clone(),
            notes: item.notes.clone(),
            repeat: item.repeat.clone(),
            repeat_interval: i64::from(item.repeat_interval),
            repeat_until: item.repeat_until.clone(),
            exdates: item.exdates.join(","),
            row_id: item.row_id.clone(),
        })
        .collect();
    let count = cal_items.len();
    replace_document_calendar(
        tx,
        &DocumentCalendarIndexEntry {
            local_id: local_id.to_owned(),
            index_version: DOCUMENT_CALENDAR_INDEX_VERSION,
            snapshot_end_version: snapshot_end_version.to_owned(),
            is_calendar_source: cal.source.is_some(),
            calendar_color: cal.source.as_ref().and_then(|s| s.color.clone()),
            calendar_description: cal.source.as_ref().and_then(|s| s.description.clone()),
            calendar_time_zone: cal.source.as_ref().and_then(|s| s.time_zone.clone()),
        },
        &cal_items,
    )?;
    Ok(count)
}

/// Projects `doc` through all 26 Tearleads document projectors and atomically
/// updates every dependent SQLite projection table inside one `SAVEPOINT`:
/// - `document_projection` & `document_projection_text` (including attachment names JSON),
/// - `document_search_content` + FTS5 `word` & `trigram` (or deletes stale search rows for hidden kinds),
/// - `document_calendar_index` + `document_calendar_items` + FTS5 `word` & `trigram`,
/// - `contact_projection` (upserted for `contact`, deleted for all other kinds).
///
/// # Errors
/// Returns [`RepoError`] if any SQLite statement fails (rolling back the entire savepoint).
pub fn materialize_document_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &LoroDoc,
    input: &DocumentMaterializationInput<'_>,
) -> Result<DocumentMaterializationSummary, RepoError> {
    let state = project_loro_document(doc);
    let rows = list_document_rows(doc);
    let attachments = list_document_attachments(doc);
    let attachment_names: Vec<String> = attachments.iter().map(|a| a.name.clone()).collect();
    let attachment_names_json = if attachments.is_empty() {
        None
    } else {
        Some(serialize_document_attachment_names(doc))
    };
    let snapshot_end_version = encode_version_vector(doc);
    let search_projection = extract_document_search_projection(&state, &attachment_names, &rows);
    let calendar_projection = extract_document_calendar_projection(&state, &rows);

    with_materializer_savepoint(storage, "materialize_doc_proj", |tx| {
        upsert_document_projection(
            tx,
            &DocumentProjectionRecord {
                local_id: input.local_id.to_owned(),
                document_id: input.document_id.map(str::to_owned),
                container_id: input.container_id.map(str::to_owned),
                organization_id: input.organization_id.map(str::to_owned),
                document_kind: state.document_kind.clone(),
                icon: input.icon.map(str::to_owned),
                title: state.title.clone(),
                updated_at: input.updated_at.to_owned(),
            },
            &state.text,
            attachment_names_json.as_deref(),
        )?;

        let search_indexed = if let Some(proj) = &search_projection {
            let _ = upsert_document_search_entry(
                tx,
                &DocumentSearchEntry {
                    local_id: input.local_id.to_owned(),
                    title: proj.title.clone(),
                    structured_text: proj.structured_text.clone(),
                    attachment_text: proj.attachment_text.clone(),
                    body_text: proj.body_text.clone(),
                    index_version: DOCUMENT_SEARCH_INDEX_VERSION,
                    snapshot_end_version: snapshot_end_version.clone(),
                },
            )?;
            true
        } else {
            let _ = delete_document_search_entry(tx, input.local_id)?;
            false
        };

        let calendar_item_count = sync_calendar_projection(
            tx,
            input.local_id,
            &snapshot_end_version,
            calendar_projection.as_ref(),
        )?;

        let contact_projected = if state.document_kind == "contact" {
            let contact_row = extract_contact_projection(
                input.local_id,
                input.document_id,
                input.container_id,
                input.updated_at,
                &state.structured_fields,
            );
            upsert_contact_projection_row(tx, &contact_row)?;
            true
        } else {
            exec_sql(
                tx,
                r#"DELETE FROM "contact_projection" WHERE local_id = ?1"#,
                vec![SqlValue::Text(input.local_id.to_owned())],
            )?;
            false
        };

        Ok(DocumentMaterializationSummary {
            document_kind: state.document_kind,
            title: state.title,
            snapshot_end_version,
            field_validation_issues: state.field_validation_issues,
            search_indexed,
            calendar_item_count,
            contact_projected,
        })
    })
}

/// Atomically deletes every SQLite projection row for `local_id` across
/// `document_projection`, `document_projection_text`, `document_search_content`
/// (+ FTS5), `document_calendar_*` (+ FTS5), and `contact_projection`.
///
/// # Errors
/// Returns [`RepoError`] if any SQLite statement fails.
pub fn delete_document_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    with_materializer_savepoint(storage, "delete_doc_proj", |tx| {
        let _ = delete_document_search_entry(tx, local_id)?;
        clear_calendar_projection(tx, local_id, "")?;
        exec_sql(
            tx,
            r#"DELETE FROM "contact_projection" WHERE local_id = ?1"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?;
        exec_sql(
            tx,
            r#"DELETE FROM "document_projection_text" WHERE local_id = ?1"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?;
        exec_sql(
            tx,
            r#"DELETE FROM "document_projection" WHERE local_id = ?1"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?;
        Ok(())
    })
}
