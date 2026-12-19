//! Fingerprints of documents (`digestDocuments`, `digestDocumentFolders`). A
//! caller that holds a list's rows compares them and reads again only what
//! changed, however long the list is.

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;
use tearleads_proto::engine::v1::{DocumentFolderDigest, DocumentShardDigest};

use crate::commands_queries::{HYDRATED_SQL, sql_raw_str, sql_str, sql_u64};
use crate::document_placements::{in_container_sql, placements_sql};

/// The group that a document belongs to for good: the end of its local ID,
/// which is random in the IDs that devices and the API make.
pub(crate) const SHARD_SQL: &str = "substr(p.local_id, -2)";

/// Everything a document summary shows, and whether the document's content has
/// arrived, which listings can ask for. `quote` keeps a value from running into
/// the next one, and tells `NULL` from an empty string.
fn content_sql() -> String {
    format!(
        "quote(p.local_id) || ',' || quote(p.document_id) || ',' || \
         quote(p.container_id) || ',' || quote(p.organization_id) || ',' || \
         quote(p.document_kind) || ',' || quote(p.title) || ',' || quote(p.icon) || ',' || \
         quote(p.updated_at) || ',' || quote(d.effective_access_level) || ',' || \
         quote(d.access_state_hash) || ',' || quote((\
           SELECT MIN(h.created_at) FROM \"document_history_updates\" h \
           WHERE h.app_kind = 'documents' AND h.local_id = d.local_id)) || ',' || \
         quote(ab.blob_id) || ',' || quote(ab.storage_key) || ',' || \
         quote(ab.mime_type) || ',' || quote(ab.byte_length) || ',' || ({HYDRATED_SQL})"
    )
}

const FROM_SQL: &str = r#"FROM "document_projection" p
LEFT JOIN "documents" d ON d.app_kind = 'documents' AND d.local_id = p.local_id
LEFT JOIN "document_avatar_projection" av ON av.local_id = p.local_id
LEFT JOIN "document_attachment_blob_projection" ab
  ON ab.local_id = av.local_id AND ab.slot_id = av.slot_id AND ab.detached_at IS NULL"#;

/// What of each document waits to sync, and what failed: the parts of its sync
/// badge. Starts from the waiting writes, which are few, not from the documents.
const WAITING_SQL: &str = r#"
LEFT JOIN (
  SELECT local_id, COUNT(*) AS updates FROM "document_history_updates"
  WHERE app_kind = 'documents' AND update_id IS NOT NULL GROUP BY local_id
) up ON up.local_id = p.local_id
LEFT JOIN (
  SELECT local_id, COUNT(*) || ',' || SUM(byte_length) AS files
  FROM "document_pending_attachments" GROUP BY local_id
) att ON att.local_id = p.local_id
LEFT JOIN (
  SELECT local_id, group_concat(state, ';' ORDER BY state) AS intents FROM (
    SELECT q.local_id, quote(i.id) || ',' || quote(i.sync_status) || ',' ||
      quote(i.failure_code) || ',' || quote(i.last_error) AS state
    FROM "local_intents" i
    JOIN "document_projection" q ON q.local_id = i.local_id
    WHERE i.sync_status <> 'synced'
    UNION
    SELECT q.local_id, quote(i.id) || ',' || quote(i.sync_status) || ',' ||
      quote(i.failure_code) || ',' || quote(i.last_error)
    FROM "local_intents" i
    JOIN "document_projection" q ON q.document_id = i.subject_id
    WHERE i.sync_status <> 'synced'
  ) GROUP BY local_id
) work ON work.local_id = p.local_id"#;

/// `NULL`, which `group_concat` leaves out, for a document with nothing to say.
const SYNC_SQL: &str = "CASE WHEN COALESCE(up.updates, att.files, work.intents, \
     d.sync_failure_code, d.sync_failure_message) IS NOT NULL THEN \
     quote(p.local_id) || ',' || quote(up.updates) || ',' || quote(att.files) || ',' || \
     quote(work.intents) || ',' || quote(d.sync_failure_code) || ',' || \
     quote(d.sync_failure_message) END";

/// What a row of a container shows besides the container's own name, icon and
/// local times: the server's times, queued metadata updates, and waiting work.
const CONTAINER_DIGEST_SQL: &str = r#"
SELECT group_concat(state, ';' ORDER BY state) AS container_digest FROM (
  SELECT quote(c.id) || ',' || quote(c.server_created_at) || ',' ||
    quote(c.server_updated_at) AS state
  FROM "containers" c
  UNION ALL
  SELECT quote(u.local_id) || ',' || COUNT(*) || ',' || quote(d.sync_failure_code) || ',' ||
    quote(d.sync_failure_message)
  FROM "document_history_updates" u
  LEFT JOIN "documents" d ON d.app_kind = u.app_kind AND d.local_id = u.local_id
  WHERE u.app_kind = 'container-metadata' AND u.update_id IS NOT NULL
  GROUP BY u.local_id
  UNION ALL
  SELECT quote(i.id) || ',' || quote(i.subject_id) || ',' || quote(i.sync_status) || ',' ||
    quote(i.failure_code) || ',' || quote(i.last_error)
  FROM "local_intents" i
  JOIN "containers" c ON c.id = i.subject_id
  WHERE i.sync_status <> 'synced'
)"#;

/// Joins a group's rows in one order, so that the same rows always hash alike.
fn joined_sql(row: &str, name: &str) -> String {
    format!("group_concat({row}, ';' ORDER BY p.local_id) AS {name}")
}

fn digest(row: &SqlRow, name: &str) -> String {
    let hash = sha256_bytes(sql_raw_str(row, name).as_bytes());
    encode_lower_hex(hash.get(..16).unwrap_or(&hash))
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
    let content = joined_sql(&content_sql(), "content");
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                "SELECT {SHARD_SQL} AS shard, COUNT(*) AS total, {content} {FROM_SQL} \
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
            content: digest(row, "content"),
        })
        .collect())
}

/// Fingerprints the containers themselves. See [`CONTAINER_DIGEST_SQL`].
#[inline(never)]
pub(crate) fn digest_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<String, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: CONTAINER_DIGEST_SQL.to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(res
        .rows
        .first()
        .map(|row| digest(row, "container_digest"))
        .unwrap_or_default())
}

/// Fingerprints every container that holds documents, and the documents that
/// no container holds. A linked document counts in each of its containers.
#[inline(never)]
pub(crate) fn digest_document_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<DocumentFolderDigest>, (&'static str, String)> {
    let places = placements_sql(None);
    let members = joined_sql("quote(p.local_id)", "members");
    let identities = joined_sql(
        "quote(p.local_id) || ',' || quote(p.document_id) || ',' || quote(p.container_id)",
        "identities",
    );
    let content = joined_sql(&content_sql(), "content");
    let sync = joined_sql(SYNC_SQL, "sync");
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                "SELECT place.container_id AS container_id, COUNT(*) AS total, \
                 {members}, {identities}, {content}, {sync} {FROM_SQL} {WAITING_SQL} \
                 LEFT JOIN ({places}) place ON place.local_id = p.local_id \
                 WHERE p.document_kind <> ?1 GROUP BY 1 ORDER BY 1"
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
            members: digest(row, "members"),
            identities: digest(row, "identities"),
            content: digest(row, "content"),
            sync: digest(row, "sync"),
        })
        .collect())
}
