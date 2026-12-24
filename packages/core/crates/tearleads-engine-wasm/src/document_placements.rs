//! Which containers hold a document. Every listing, count, and fingerprint
//! that works by container reads the link rows here, so a rule about which
//! links count has one place.

use tearleads_client::repos::tombstone_holds::shown_links_sql;

/// The link rows that count, as a table. A folder that a listing says the
/// document has left does not show it while the signed head is unread.
fn links_sql() -> String {
    format!(
        "(SELECT shown.document_id, shown.container_id
          FROM {} shown WHERE shown.container_id <> '')",
        shown_links_sql()
    )
}

/// Selects the `local_id` of each document that the container bound at
/// `?container` holds: as the place its projection names, or by a link, which
/// names the document by either ID.
fn held_sql(container: usize, document: &str) -> String {
    let links = links_sql();
    format!(
        r#"SELECT q.local_id FROM "document_projection" q
           WHERE q.container_id = ?{container}{document}
           UNION
           SELECT q.local_id FROM {links} l
           JOIN "document_projection" q ON q.document_id = l.document_id
           WHERE l.container_id = ?{container}{document}
           UNION
           SELECT q.local_id FROM {links} l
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
/// document that none holds. `is_link` marks the places that only a link names.
pub(crate) fn every_place_sql() -> String {
    let links = links_sql();
    format!(
        r#"WITH linked AS MATERIALIZED (
             SELECT l.container_id, q.local_id, q.document_id, q.document_kind
             FROM {links} l
             CROSS JOIN "document_projection" q ON q.document_id = l.document_id
             WHERE l.container_id IS NOT q.container_id
             UNION
             SELECT l.container_id, q.local_id, q.document_id, q.document_kind
             FROM {links} l
             CROSS JOIN "document_projection" q ON q.local_id = l.document_id
             WHERE l.container_id IS NOT q.container_id
           ), place AS (
             SELECT NULLIF(q.container_id, '') AS container_id,
                    q.local_id, q.document_id, q.document_kind, 0 AS is_link
             FROM "document_projection" q
             WHERE q.container_id <> ''
                OR NOT EXISTS (SELECT 1 FROM linked k WHERE k.local_id = q.local_id)
             UNION ALL
             SELECT container_id, local_id, document_id, document_kind, 1 FROM linked
           )"#
    )
}

/// The `FROM` and `WHERE` of a query over the documents `d` that no container
/// shows, without those of the kind bound at `?1`.
pub(crate) fn orphaned_documents_from_where() -> String {
    format!(
        r#"FROM "documents" d
LEFT JOIN "document_projection" p ON p.local_id = d.local_id
WHERE d.app_kind = 'documents'
  AND (p.document_kind IS NULL OR p.document_kind <> ?1)
  AND (p.container_id IS NULL OR p.container_id = '')
  AND NOT EXISTS (SELECT 1 FROM {0} l WHERE l.document_id = d.local_id)
  AND NOT EXISTS (SELECT 1 FROM {0} l WHERE l.document_id = d.document_id)"#,
        shown_links_sql()
    )
}
