//! Which containers hold a document. Every listing, count, and fingerprint
//! that works by container reads the link rows here, so a rule about which
//! links count has one place.

/// Selects one `(local_id, container_id)` row for each container that holds a
/// document: the place its projection names, and every link. `?container`
/// limits it to one container, which lets SQLite start from that container's
/// index instead of walking every document.
pub(crate) fn placements_sql(container: Option<usize>) -> String {
    placements_where(container, "")
}

fn placements_where(container: Option<usize>, document: &str) -> String {
    let only = |column: &str| {
        container.map_or_else(
            || format!("{column} <> ''"),
            |idx| format!("{column} = ?{idx}"),
        )
    };
    let place = only("q.container_id");
    let link = only("l.container_id");
    format!(
        r#"SELECT q.local_id, q.container_id FROM "document_projection" q WHERE {place}{document}
           UNION
           SELECT q.local_id, l.container_id FROM "document_container_projection" l
           JOIN "document_projection" q ON q.document_id = l.document_id WHERE {link}{document}
           UNION
           SELECT q.local_id, l.container_id FROM "document_container_projection" l
           JOIN "document_projection" q ON q.local_id = l.document_id WHERE {link}{document}"#
    )
}

/// Matches a document `p` that the container bound at `?container` holds.
pub(crate) fn in_container_sql(container: usize) -> String {
    format!(
        "p.local_id IN (SELECT held.local_id FROM ({}) held)",
        placements_sql(Some(container))
    )
}

/// The same for a query that looks for one document: it reads only the links of
/// that document, not everything that the container holds.
pub(crate) fn one_in_container_sql(container: usize) -> String {
    format!(
        "EXISTS ({})",
        placements_where(Some(container), " AND q.local_id = p.local_id")
    )
}
