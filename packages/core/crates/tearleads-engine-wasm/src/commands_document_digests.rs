//! Fingerprints of documents (`digestDocuments`, `digestDocumentFolders`). A
//! caller that holds a list's rows compares them and reads again only what
//! changed, however long the list is. Both run after every change in the
//! engine, so the long texts are not sorted: SQLite hands over the rows of a
//! group in the order of its tables, and another order at worst has rows read
//! once more.

use std::hash::{DefaultHasher, Hasher as _};

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;
use tearleads_proto::engine::v1::{DocumentFolderDigest, DocumentShardDigest};

use crate::commands_queries::{HYDRATED_SQL, sql_raw_str, sql_str, sql_u64};
use crate::document_placements::{every_place_sql, in_container_sql};

/// The group that a document belongs to for good: the end of its local ID,
/// which is random in the IDs that devices and the API make.
pub(crate) const SHARD_SQL: &str = "substr(p.local_id, -2)";

/// Everything a document summary shows, and whether the document's content has
/// arrived, which listings can ask for.
fn content_sql() -> String {
    format!(
        "json_array(p.local_id, p.document_id, p.container_id, p.organization_id, \
         p.document_kind, p.title, p.icon, p.updated_at, d.effective_access_level, \
         d.access_state_hash, (\
           SELECT MIN(h.created_at) FROM \"document_history_updates\" h \
           WHERE h.app_kind = 'documents' AND h.local_id = d.local_id), \
         ab.blob_id, ab.storage_key, ab.mime_type, ab.byte_length, ({HYDRATED_SQL}))"
    )
}

const FROM_SQL: &str = r#"FROM "document_projection" p
LEFT JOIN "documents" d ON d.app_kind = 'documents' AND d.local_id = p.local_id
LEFT JOIN "document_avatar_projection" av ON av.local_id = p.local_id
LEFT JOIN "document_attachment_blob_projection" ab
  ON ab.local_id = av.local_id AND ab.slot_id = av.slot_id AND ab.detached_at IS NULL"#;

/// Hashes columns of a group. A fingerprint is compared only with an earlier
/// one of the same list on the same device, so this needs speed, not strength.
fn digest(row: &SqlRow, columns: &[&str]) -> String {
    let mut hasher = DefaultHasher::new();
    for column in columns {
        hasher.write(sql_raw_str(row, column).as_bytes());
    }
    format!("{:016x}", hasher.finish())
}

/// Fingerprints the documents that a listing with the same filters returns,
/// by shard.
#[inline(never)]
pub(crate) fn digest_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: Option<&str>,
    document_kind: Option<&str>,
) -> Result<Vec<DocumentShardDigest>, (&'static str, String)> {
    let mut clauses = vec!["p.document_kind <> ?1".to_owned()];
    let mut bindings = vec![SqlValue::Text(
        ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
    )];
    if let Some(container_id) = container_id {
        bindings.push(SqlValue::Text(container_id.to_owned()));
        clauses.push(in_container_sql(bindings.len()));
    }
    if let Some(kind) = document_kind {
        bindings.push(SqlValue::Text(kind.to_owned()));
        clauses.push(format!("p.document_kind = ?{}", bindings.len()));
    }
    let filter = clauses.join(" AND ");
    let content = content_sql();
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                "SELECT {SHARD_SQL} AS shard, COUNT(*) AS total, \
                 group_concat({content}) AS content {FROM_SQL} \
                 WHERE {filter} GROUP BY 1 ORDER BY 1"
            ),
            bindings,
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(res
        .rows
        .iter()
        .map(|row| DocumentShardDigest {
            shard: sql_raw_str(row, "shard"),
            document_count: sql_u64(row, "total"),
            content: digest(row, &["content"]),
        })
        .collect())
}

/// Fingerprints which documents every container holds, and which no container
/// does. A linked document counts in each of its containers. Sorted, because a
/// document that moves away and stays linked is still the same member. SQLite
/// keeps the order of a subquery for aggregates that depend on it.
#[inline(never)]
pub(crate) fn digest_document_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<DocumentFolderDigest>, (&'static str, String)> {
    let places = every_place_sql();
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                "{places} SELECT container_id, COUNT(*) AS total, \
                 json_group_array(local_id) AS members, \
                 json_group_array(document_id) AS remote_ids \
                 FROM (SELECT * FROM place ORDER BY container_id, local_id) \
                 WHERE document_kind <> ?1 GROUP BY 1 ORDER BY 1"
            ),
            bindings: vec![SqlValue::Text(
                ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
            )],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(res
        .rows
        .iter()
        .map(|row| DocumentFolderDigest {
            container_id: sql_str(row, "container_id"),
            document_count: sql_u64(row, "total"),
            members: digest(row, &["members"]),
            identities: digest(row, &["members", "remote_ids"]),
        })
        .collect())
}
