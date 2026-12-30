//! What a document summary carries besides its `document_projection` row
//! (access level, creation time, avatar), read in the same statement as the
//! row, and `listDocuments` on top of it. What only the page of one document
//! shows is read by a statement of its own.

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::documents::decode_document_projection_row;
use tearleads_proto::engine::v1::{DocumentSecurity, DocumentSummary, LoadDocumentSummaryResponse};

use crate::queries::commands_queries::{
    DocAvatarMeta, DocExtraMeta, document_summary_proto, sql_str, sql_u64,
};

macro_rules! mime_essence_sql {
    () => {
        "lower(trim(substr(COALESCE(a.mime_type, ''), 1, \
         instr(COALESCE(a.mime_type, '') || ';', ';') - 1)))"
    };
}

/// Shared `FROM ... LEFT JOIN ...` clause for document summaries and shard
/// digests. Every joined table is matched on its primary key, so a projection
/// row stays one row. Photo-gallery kinds resolve their chosen slot from
/// `document_avatar_projection`; file-backed `image` and `pdf` documents carry
/// one file attachment and have no gallery projection, so they resolve their
/// non-detached thumbnail-capable attachment directly (`updated_at DESC,
/// slot_id DESC` as a deterministic tie-breaker if multiple rows ever exist) so
/// Explorer, Search, Favorites, and Document Info can display cached thumbnails
/// without opening documents.
macro_rules! summary_from_sql {
    () => {
        concat!(
            r#"FROM "document_projection" p
LEFT JOIN "documents" d
  ON d.app_kind = 'documents' AND d.local_id = p.local_id
LEFT JOIN "document_avatar_projection" av ON av.local_id = p.local_id
LEFT JOIN "document_attachment_blob_projection" ab
  ON ab.local_id = p.local_id
 AND ab.detached_at IS NULL
 AND ab.slot_id = COALESCE(
       av.slot_id,
       CASE
         WHEN p.document_kind IN ('image', 'pdf') THEN (
           SELECT a.slot_id
           FROM "document_attachment_blob_projection" a
           WHERE a.local_id = p.local_id
             AND a.detached_at IS NULL
             AND a.storage_key <> ''
             AND (
               (p.document_kind = 'image' AND "#,
            mime_essence_sql!(),
            r#" LIKE 'image/%' AND "#,
            mime_essence_sql!(),
            r#" <> 'image/svg+xml')
               OR (p.document_kind = 'pdf' AND "#,
            mime_essence_sql!(),
            r#" = 'application/pdf')
             )
           ORDER BY a.updated_at DESC, a.slot_id DESC
           LIMIT 1
         )
         ELSE NULL
       END
     )"#
        )
    };
}

/// Shared `FROM` clause reused by `digest_documents` so shard digests track
/// the exact same summary columns as `list_summaries` and `EXTRA_META_SQL`.
pub(crate) const SUMMARY_FROM_SQL: &str = summary_from_sql!();

/// Selects `$columns` of `document_projection p` and the extra columns of
/// each row, up to a `WHERE` the caller completes. Every joined table is
/// matched on its primary key, so a projection row stays one row. A document
/// with no `documents` row has no creation time: the subquery sees a `NULL`
/// `d.local_id`.
macro_rules! summaries_sql {
    ($columns:literal) => {
        concat!(
            "SELECT ",
            $columns,
            r#", d.effective_access_level, d.access_state_hash,
       (SELECT MIN(h.created_at) FROM "document_history_updates" h
        WHERE h.app_kind = 'documents' AND h.local_id = d.local_id) AS created_at,
       ab.blob_id, ab.storage_key, ab.mime_type, ab.byte_length
"#,
            summary_from_sql!(),
            "\nWHERE "
        )
    };
}

/// The extra columns of the projection rows named by a `p.local_id` filter.
pub(crate) const EXTRA_META_SQL: &str = summaries_sql!("p.local_id");

/// Whole summaries, for [`list_summaries`].
const SUMMARIES_SQL: &str = summaries_sql!(
    "p.local_id, p.document_id, p.container_id, p.organization_id, \
     p.document_kind, p.icon, p.title, p.updated_at"
);

/// An empty hash is no hash, as in [`decode_extra_meta`]. The position `0/0` is none: a
/// server that keeps no track of commits says it, and the answer to a create is stored
/// without a look at that.
const SECURITY_SQL: &str = r#"SELECT
       CASE WHEN d.access_state_hash <> '' THEN d.access_epoch END AS access_epoch,
       NULLIF(d.last_commit_lsn, '0/0') AS last_commit_lsn,
       (SELECT COUNT(*) FROM "document_peer_preemptions" n
        WHERE n.app_kind = d.app_kind AND n.local_id = d.local_id) AS peer_preemption_count
FROM "documents" d WHERE d.app_kind = 'documents' AND d.local_id = ?1"#;

/// Answers for one document, with what this device knows of its signed state and its sync.
/// A document that has no `documents` row has none of these values.
#[inline(never)]
pub(crate) fn with_security<S: StoragePort + ?Sized>(
    storage: &mut S,
    document: Option<DocumentSummary>,
) -> Result<LoadDocumentSummaryResponse, (&'static str, String)> {
    let Some(found) = &document else {
        return Ok(LoadDocumentSummaryResponse::default());
    };
    let res = storage
        .exec(&SqlQuery {
            sql: SECURITY_SQL.to_owned(),
            bindings: vec![SqlValue::Text(found.local_id.clone())],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let security = res.rows.first().map(|row| DocumentSecurity {
        access_epoch: Some(sql_u64(row, "access_epoch")).filter(|epoch| *epoch > 0),
        last_commit_lsn: sql_str(row, "last_commit_lsn"),
        peer_preemption_count: sql_u64(row, "peer_preemption_count"),
    });
    Ok(LoadDocumentSummaryResponse {
        document,
        security: Some(security.unwrap_or_default()),
    })
}

/// Decodes the projected avatar columns of a row that left-joined
/// `document_attachment_blob_projection`.
pub(crate) fn decode_avatar_meta(row: &SqlRow) -> Option<DocAvatarMeta> {
    sql_str(row, "storage_key").map(|storage_key| DocAvatarMeta {
        blob_id: sql_str(row, "blob_id"),
        storage_key,
        mime_type: sql_str(row, "mime_type"),
        byte_length: sql_u64(row, "byte_length"),
    })
}

/// Decodes the extra columns of one [`summaries_sql`] row.
#[inline(never)]
pub(crate) fn decode_extra_meta(row: &SqlRow) -> DocExtraMeta {
    DocExtraMeta {
        created_at: sql_str(row, "created_at"),
        effective_access_level: sql_str(row, "effective_access_level"),
        access_state_hash: sql_str(row, "access_state_hash"),
        avatar: decode_avatar_meta(row),
    }
}

/// Lists the enriched summaries of the documents whose primary container is
/// `container_id`, newest first.
#[inline(never)]
pub(crate) fn list_container_document_summaries_proto<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Vec<DocumentSummary>, (&'static str, String)> {
    let which = "p.container_id = ?1 ORDER BY p.updated_at DESC, p.local_id ASC";
    list_summaries(storage, which, container_id)
}

/// The enriched summaries of the documents that `which` selects, which reads `value` as `?1`.
#[inline(never)]
pub(crate) fn list_summaries<S: StoragePort + ?Sized>(
    storage: &mut S,
    which: &str,
    value: &str,
) -> Result<Vec<DocumentSummary>, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: [SUMMARIES_SQL, which].concat(),
            bindings: vec![SqlValue::Text(value.to_owned())],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    res.rows
        .iter()
        .map(|row| {
            let doc = decode_document_projection_row(row).map_err(crate::cmd_errors::repo_err)?;
            Ok(document_summary_proto(doc, decode_extra_meta(row)))
        })
        .collect()
}
