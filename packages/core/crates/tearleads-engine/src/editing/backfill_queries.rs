//! SQL scan helpers for bounded FTS5 search, calendar, and container-search
//! lazy backfill coordination.

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::search::CONTAINER_SEARCH_TYPE_TEXT;

use crate::materializer::{DOCUMENT_CALENDAR_INDEX_VERSION, DOCUMENT_SEARCH_INDEX_VERSION};
use crate::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

/// All 14 registered document kinds that participate in `document_calendar_index`.
pub const CALENDAR_INDEXABLE_DOCUMENT_KINDS: &[&str] = &[
    "contact",
    "birth_certificate",
    "credit_card",
    "drivers_license",
    "passport",
    "insurance_policy",
    "license",
    "passcode",
    "eyeglass_prescription",
    "tool",
    "appliance",
    "vehicle",
    "todo_list",
    "calendar",
];

pub(super) const CALENDAR_KINDS_SQL: &str = "'contact', 'birth_certificate', 'credit_card', \
    'drivers_license', 'passport', 'insurance_policy', 'license', 'passcode', \
    'eyeglass_prescription', 'tool', 'appliance', 'vehicle', 'todo_list', 'calendar'";

pub(super) const RESOLVED_CONTAINER_NAME_SQL: &str =
    "COALESCE(c.display_name, CASE WHEN c.parent_id IS NULL THEN '/' ELSE 'Untitled' END)";

/// Snapshot of search, calendar, and container index coverage and orphan counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct IndexBackfillProgress {
    /// Hydrated indexable documents currently fresh in `document_search_content`.
    pub search_indexed: usize,
    /// Total hydrated indexable documents.
    pub search_total: usize,
    /// Orphan rows in `document_search_content` no longer backed by an indexable doc.
    pub search_orphans: usize,
    /// Hydrated calendar-indexable documents fresh in `document_calendar_index`.
    pub calendar_indexed: usize,
    /// Total hydrated calendar-indexable documents.
    pub calendar_total: usize,
    /// Orphan rows in `document_calendar_index`.
    pub calendar_orphans: usize,
    /// Containers currently fresh in `container_search_content`.
    pub containers_indexed: usize,
    /// Total rows in `containers`.
    pub containers_total: usize,
    /// Orphan rows in `container_search_content`.
    pub container_orphans: usize,
}

pub(super) struct StaleDocumentCandidate {
    pub local_id: String,
    pub document_kind: String,
    pub snapshot_end_version: String,
    pub needs_search: bool,
    pub needs_calendar: bool,
}

pub(super) fn query_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<Vec<SqlRow>, RepoError> {
    let res = storage.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })?;
    Ok(res.rows)
}

pub(super) fn row_usize(row: &SqlRow, col: &str) -> usize {
    match row.columns.get(col) {
        Some(SqlValue::Integer(n)) if *n > 0 => usize::try_from(*n).unwrap_or(usize::MAX),
        _ => 0,
    }
}

pub(super) fn row_text(row: &SqlRow, col: &str) -> Option<String> {
    match row.columns.get(col) {
        Some(SqlValue::Text(s)) => Some(s.clone()),
        _ => None,
    }
}

/// Returns `true` when `kind` participates in `document_calendar_index`.
#[must_use]
pub fn is_calendar_indexable_kind(kind: &str) -> bool {
    CALENDAR_INDEXABLE_DOCUMENT_KINDS.contains(&kind)
}

pub(super) fn read_progress_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<IndexBackfillProgress, RepoError> {
    let search_rows = query_rows(
        storage,
        r#"SELECT
             COUNT(*) AS total_count,
             COALESCE(SUM(CASE
               WHEN s.index_version = ?1 AND s.snapshot_end_version = doc.snapshot_end_version
               THEN 1 ELSE 0 END), 0) AS indexed_count,
             (SELECT COUNT(*) FROM "document_search_content") - COUNT(s.local_id) AS orphan_count
           FROM "document_projection" d
           INNER JOIN "documents" doc
             ON doc.app_kind = 'documents' AND doc.local_id = d.local_id
           LEFT JOIN "document_search_content" s
             ON s.local_id = d.local_id
           WHERE d.document_kind <> ?2
             AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')"#,
        vec![
            SqlValue::Integer(DOCUMENT_SEARCH_INDEX_VERSION),
            SqlValue::Text(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned()),
        ],
    )?;

    let cal_rows = query_rows(
        storage,
        &format!(
            r#"SELECT
                 COUNT(*) AS total_count,
                 COALESCE(SUM(CASE
                   WHEN ci.index_version = ?1 AND ci.snapshot_end_version = doc.snapshot_end_version
                   THEN 1 ELSE 0 END), 0) AS indexed_count,
                 (SELECT COUNT(*) FROM "document_calendar_index") - COUNT(ci.local_id) AS orphan_count
               FROM "document_projection" d
               INNER JOIN "documents" doc
                 ON doc.app_kind = 'documents' AND doc.local_id = d.local_id
               LEFT JOIN "document_calendar_index" ci
                 ON ci.local_id = d.local_id
               WHERE d.document_kind IN ({CALENDAR_KINDS_SQL})
                 AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')"#
        ),
        vec![SqlValue::Integer(DOCUMENT_CALENDAR_INDEX_VERSION)],
    )?;

    let ctr_rows = query_rows(
        storage,
        &format!(
            r#"SELECT
                 COUNT(*) AS total_count,
                 COALESCE(SUM(CASE
                   WHEN cs.container_id IS NOT NULL
                    AND cs.source_name = {RESOLVED_CONTAINER_NAME_SQL}
                    AND cs.type_text = ?1
                   THEN 1 ELSE 0 END), 0) AS indexed_count,
                 (SELECT COUNT(*) FROM "container_search_content") - COUNT(cs.container_id) AS orphan_count
               FROM "containers" c
               LEFT JOIN "container_search_content" cs
                 ON cs.container_id = c.id"#
        ),
        vec![SqlValue::Text(CONTAINER_SEARCH_TYPE_TEXT.to_owned())],
    )?;

    let mut progress = IndexBackfillProgress::default();
    if let Some(r) = search_rows.first() {
        progress.search_total = row_usize(r, "total_count");
        progress.search_indexed = row_usize(r, "indexed_count");
        progress.search_orphans = row_usize(r, "orphan_count");
    }
    if let Some(r) = cal_rows.first() {
        progress.calendar_total = row_usize(r, "total_count");
        progress.calendar_indexed = row_usize(r, "indexed_count");
        progress.calendar_orphans = row_usize(r, "orphan_count");
    }
    if let Some(r) = ctr_rows.first() {
        progress.containers_total = row_usize(r, "total_count");
        progress.containers_indexed = row_usize(r, "indexed_count");
        progress.container_orphans = row_usize(r, "orphan_count");
    }
    Ok(progress)
}

pub(super) fn count_remaining_stale_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    after_local_id: Option<&str>,
) -> Result<usize, RepoError> {
    let mut bindings = vec![
        SqlValue::Text(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned()),
        SqlValue::Integer(DOCUMENT_SEARCH_INDEX_VERSION),
        SqlValue::Integer(DOCUMENT_CALENDAR_INDEX_VERSION),
    ];
    let cursor_sql = if let Some(cursor) = after_local_id {
        bindings.push(SqlValue::Text(cursor.to_owned()));
        "AND d.local_id > ?4"
    } else {
        ""
    };
    let stale_docs = query_rows(
        storage,
        &format!(
            r#"SELECT COUNT(*) AS cnt
               FROM "document_projection" d
               INNER JOIN "documents" doc
                 ON doc.app_kind = 'documents' AND doc.local_id = d.local_id
               LEFT JOIN "document_search_content" s
                 ON s.local_id = d.local_id
               LEFT JOIN "document_calendar_index" ci
                 ON ci.local_id = d.local_id
               WHERE d.document_kind <> ?1
                 AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')
                 {cursor_sql}
                 AND (
                   s.local_id IS NULL
                   OR s.index_version <> ?2
                   OR s.snapshot_end_version <> doc.snapshot_end_version
                   OR (
                     d.document_kind IN ({CALENDAR_KINDS_SQL})
                     AND (
                       ci.local_id IS NULL
                       OR ci.index_version <> ?3
                       OR ci.snapshot_end_version <> doc.snapshot_end_version
                     )
                   )
                 )"#
        ),
        bindings,
    )?;
    let search_orphans = query_rows(
        storage,
        r#"SELECT COUNT(*) AS cnt
           FROM "document_search_content" s
           WHERE NOT EXISTS (
             SELECT 1
             FROM "document_projection" d
             INNER JOIN "documents" doc
               ON doc.app_kind = 'documents' AND doc.local_id = d.local_id
             WHERE d.local_id = s.local_id
               AND d.document_kind <> ?1
               AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')
           )"#,
        vec![SqlValue::Text(
            ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
        )],
    )?;
    let cal_orphans = query_rows(
        storage,
        &format!(
            r#"SELECT COUNT(*) AS cnt
               FROM "document_calendar_index" ci
               WHERE NOT EXISTS (
                 SELECT 1
                 FROM "document_projection" d
                 INNER JOIN "documents" doc
                   ON doc.app_kind = 'documents' AND doc.local_id = d.local_id
                 WHERE d.local_id = ci.local_id
                   AND d.document_kind IN ({CALENDAR_KINDS_SQL})
                   AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')
               )"#
        ),
        Vec::new(),
    )?;

    let a = stale_docs.first().map_or(0, |r| row_usize(r, "cnt"));
    let b = search_orphans.first().map_or(0, |r| row_usize(r, "cnt"));
    let c = cal_orphans.first().map_or(0, |r| row_usize(r, "cnt"));
    Ok(a.saturating_add(b).saturating_add(c))
}

pub(super) fn count_remaining_stale_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<usize, RepoError> {
    let stale = query_rows(
        storage,
        &format!(
            r#"SELECT COUNT(*) AS cnt
               FROM "containers" c
               LEFT JOIN "container_search_content" cs
                 ON cs.container_id = c.id
               WHERE cs.container_id IS NULL
                  OR cs.source_name <> {RESOLVED_CONTAINER_NAME_SQL}
                  OR cs.type_text <> ?1"#
        ),
        vec![SqlValue::Text(CONTAINER_SEARCH_TYPE_TEXT.to_owned())],
    )?;
    let orphans = query_rows(
        storage,
        r#"SELECT COUNT(*) AS cnt
           FROM "container_search_content" cs
           WHERE NOT EXISTS (SELECT 1 FROM "containers" c WHERE c.id = cs.container_id)"#,
        Vec::new(),
    )?;
    let a = stale.first().map_or(0, |r| row_usize(r, "cnt"));
    let b = orphans.first().map_or(0, |r| row_usize(r, "cnt"));
    Ok(a.saturating_add(b))
}

pub(super) fn list_stale_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    limit: usize,
    after_local_id: Option<&str>,
) -> Result<Vec<StaleDocumentCandidate>, RepoError> {
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut bindings = vec![
        SqlValue::Text(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned()),
        SqlValue::Integer(DOCUMENT_SEARCH_INDEX_VERSION),
        SqlValue::Integer(DOCUMENT_CALENDAR_INDEX_VERSION),
        SqlValue::Integer(limit_i64),
    ];
    let cursor_sql = if let Some(cursor) = after_local_id {
        bindings.push(SqlValue::Text(cursor.to_owned()));
        "AND d.local_id > ?5"
    } else {
        ""
    };
    let rows = query_rows(
        storage,
        &format!(
            r#"SELECT
                 d.local_id AS local_id,
                 d.document_kind AS document_kind,
                 doc.snapshot_end_version AS snapshot_end_version,
                 CASE
                   WHEN s.local_id IS NULL
                     OR s.index_version <> ?2
                     OR s.snapshot_end_version <> doc.snapshot_end_version
                   THEN 1 ELSE 0
                 END AS needs_search,
                 CASE
                   WHEN d.document_kind IN ({CALENDAR_KINDS_SQL})
                     AND (
                       ci.local_id IS NULL
                       OR ci.index_version <> ?3
                       OR ci.snapshot_end_version <> doc.snapshot_end_version
                     )
                   THEN 1 ELSE 0
                 END AS needs_calendar
               FROM "document_projection" d
               INNER JOIN "documents" doc
                 ON doc.app_kind = 'documents' AND doc.local_id = d.local_id
               LEFT JOIN "document_search_content" s
                 ON s.local_id = d.local_id
               LEFT JOIN "document_calendar_index" ci
                 ON ci.local_id = d.local_id
               WHERE d.document_kind <> ?1
                 AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')
                 {cursor_sql}
                 AND (
                   s.local_id IS NULL
                   OR s.index_version <> ?2
                   OR s.snapshot_end_version <> doc.snapshot_end_version
                   OR (
                     d.document_kind IN ({CALENDAR_KINDS_SQL})
                     AND (
                       ci.local_id IS NULL
                       OR ci.index_version <> ?3
                       OR ci.snapshot_end_version <> doc.snapshot_end_version
                     )
                   )
                 )
               ORDER BY d.local_id ASC
               LIMIT ?4"#
        ),
        bindings,
    )?;

    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let Some(local_id) = row_text(row, "local_id") else {
            continue;
        };
        out.push(StaleDocumentCandidate {
            local_id,
            document_kind: row_text(row, "document_kind").unwrap_or_default(),
            snapshot_end_version: row_text(row, "snapshot_end_version").unwrap_or_default(),
            needs_search: row_usize(row, "needs_search") > 0,
            needs_calendar: row_usize(row, "needs_calendar") > 0,
        });
    }
    Ok(out)
}
