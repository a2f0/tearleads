//! Which containers hold a document. Every listing, count, and fingerprint
//! that works by container reads the link rows here, so a rule about which
//! links count has one place.

/// The link rows that count, as a table.
const LINKS_SQL: &str = r#"(SELECT document_id, container_id
  FROM "document_container_projection" WHERE container_id <> '')"#;

/// Selects the `local_id` of each document that the container bound at
/// `?container` holds: as the place its projection names, or by a link, which
/// names the document by either ID.
fn held_sql(container: usize, document: &str) -> String {
    format!(
        r#"SELECT q.local_id FROM "document_projection" q
           WHERE q.container_id = ?{container}{document}
           UNION
           SELECT q.local_id FROM {LINKS_SQL} l
           JOIN "document_projection" q ON q.document_id = l.document_id
           WHERE l.container_id = ?{container}{document}
           UNION
           SELECT q.local_id FROM {LINKS_SQL} l
           JOIN "document_projection" q ON q.local_id = l.document_id
           WHERE l.container_id = ?{container}{document}"#
    )
}

/// Matches a document `p` that the container bound at `?container` holds.
pub(crate) fn in_container_sql(container: usize) -> String {
    format!("p.local_id IN ({})", held_sql(container, ""))
}

/// The same for a query that looks for one document: it reads only the links of
/// that document, not everything that the container holds.
pub(crate) fn one_in_container_sql(container: usize) -> String {
    format!(
        "EXISTS ({})",
        held_sql(container, " AND q.local_id = p.local_id")
    )
}

/// A `WITH` clause for a query over all containers. `place` has one row for
/// each container that holds a document, and one with a `NULL` container for a
/// document that none holds. Most links repeat the place that the document's own
/// row names, so only the few others are looked up.
pub(crate) fn every_place_sql() -> String {
    format!(
        r#"WITH other_link AS MATERIALIZED (
             SELECT document_id, container_id FROM {LINKS_SQL}
             EXCEPT
             SELECT document_id, container_id FROM "document_projection"
             WHERE document_id IS NOT NULL
           ), linked AS MATERIALIZED (
             SELECT l.container_id, q.local_id, q.document_id, q.document_kind
             FROM other_link l
             CROSS JOIN "document_projection" q ON q.document_id = l.document_id
             WHERE l.container_id IS NOT q.container_id
             UNION
             SELECT l.container_id, q.local_id, q.document_id, q.document_kind
             FROM other_link l
             CROSS JOIN "document_projection" q ON q.local_id = l.document_id
             WHERE l.container_id IS NOT q.container_id
           ), place AS (
             SELECT NULLIF(q.container_id, '') AS container_id,
                    q.local_id, q.document_id, q.document_kind
             FROM "document_projection" q
             WHERE q.container_id <> ''
                OR NOT EXISTS (SELECT 1 FROM linked k WHERE k.local_id = q.local_id)
             UNION ALL
             SELECT container_id, local_id, document_id, document_kind FROM linked
           )"#
    )
}
