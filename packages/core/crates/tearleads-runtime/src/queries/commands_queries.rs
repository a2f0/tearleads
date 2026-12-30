//! Enriched document summaries and cross-container listing (`listAllDocuments`,
//! `loadDocumentSummary`, `findDocumentSummary`) for `tearleads-engine-wasm`.

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::documents::DocumentProjectionRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

use crate::documents::commands_document_digests::SHARD_SQL;
use crate::documents::commands_document_summaries::{EXTRA_META_SQL, decode_extra_meta};
use crate::documents::document_placements::{in_container_sql, one_in_container_sql};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
pub(crate) use crate::queries::commands_query_scope::{
    ParsedScopeParams, ScopeFilter, resolve_scope_filter_parsed, sql_placeholders,
    sql_placeholders_from, sql_raw_str, sql_str, sql_u64,
};
use crate::queries::commands_search::SearchResultItemCore;

const DOCUMENT_PROJECTION_SELECT_SQL: &str = r#"SELECT p.local_id, p.document_id, p.container_id, p.organization_id,
                          p.document_kind, p.icon, p.title, p.updated_at
                   FROM "document_projection" p
                   LEFT JOIN "documents" d ON d.app_kind = 'documents' AND d.local_id = p.local_id"#;

#[derive(Clone)]
pub(crate) struct DocAvatarMeta {
    pub(crate) blob_id: Option<String>,
    pub(crate) storage_key: String,
    pub(crate) mime_type: Option<String>,
    pub(crate) byte_length: u64,
}

#[derive(Clone, Default)]
pub(crate) struct DocExtraMeta {
    pub(crate) created_at: Option<String>,
    pub(crate) effective_access_level: Option<String>,
    pub(crate) access_state_hash: Option<String>,
    pub(crate) avatar: Option<DocAvatarMeta>,
}

#[derive(Default)]
pub(crate) struct ListAllDocumentsCoreInput<'a> {
    pub(crate) container_id: Option<&'a str>,
    pub(crate) document_kind: Option<&'a str>,
    pub(crate) organization_id: Option<&'a str>,
    pub(crate) require_hydrated: bool,
    pub(crate) shards: Option<&'a [String]>,
    pub(crate) sort: &'a str,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
}

fn load_doc_extra_meta<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_ids: &[String],
) -> Result<StringMap<DocExtraMeta>, (&'static str, String)> {
    let mut map = StringMap::new();
    for chunk in local_ids.chunks(200) {
        let res = storage
            .exec(&SqlQuery {
                sql: format!(
                    "{EXTRA_META_SQL}p.local_id IN ({})",
                    sql_placeholders(chunk.len())
                ),
                bindings: chunk.iter().map(|s| SqlValue::Text(s.clone())).collect(),
            })
            .map_err(crate::cmd_errors::repo_err)?;
        for row in &res.rows {
            if let Some(lid) = sql_str(row, "local_id") {
                map.insert(lid, decode_extra_meta(row));
            }
        }
    }
    Ok(map)
}

/// Encodes one projected avatar summary into Protobuf.
pub(crate) fn encode_avatar_summary_proto(
    av: DocAvatarMeta,
) -> tearleads_proto::engine::v1::DocumentAvatarSummary {
    tearleads_proto::engine::v1::DocumentAvatarSummary {
        blob_id: av.blob_id,
        storage_key: av.storage_key,
        mime_type: av.mime_type,
        byte_length: av.byte_length,
    }
}

/// Encodes one enriched Protobuf `DocumentSummary`. A document with no
/// recorded history was created when it was last updated.
pub(crate) fn document_summary_proto(
    d: DocumentProjectionRecord,
    extra: DocExtraMeta,
) -> tearleads_proto::engine::v1::DocumentSummary {
    tearleads_proto::engine::v1::DocumentSummary {
        created_at: extra.created_at.unwrap_or_else(|| d.updated_at.clone()),
        local_id: d.local_id,
        document_id: d.document_id,
        container_id: d.container_id,
        organization_id: d.organization_id,
        document_kind: d.document_kind,
        title: d.title,
        icon: d.icon,
        updated_at: d.updated_at,
        effective_access_level: extra.effective_access_level,
        access_state_hash: extra.access_state_hash,
        avatar: extra.avatar.map(encode_avatar_summary_proto),
    }
}

/// Encodes enriched Protobuf `DocumentSummary` items.
#[inline(never)]
pub(crate) fn encode_rich_document_summaries_proto<S: StoragePort + ?Sized>(
    storage: &mut S,
    docs: &[DocumentProjectionRecord],
) -> Result<Vec<tearleads_proto::engine::v1::DocumentSummary>, (&'static str, String)> {
    let ids: Vec<String> = docs.iter().map(|d| d.local_id.clone()).collect();
    let meta = load_doc_extra_meta(storage, &ids)?;
    Ok(docs
        .iter()
        .map(|d| {
            document_summary_proto(
                d.clone(),
                meta.get(&d.local_id).cloned().unwrap_or_default(),
            )
        })
        .collect())
}

pub(crate) fn decode_proj_row(row: &SqlRow) -> Option<DocumentProjectionRecord> {
    Some(DocumentProjectionRecord {
        local_id: sql_str(row, "local_id")?,
        document_id: sql_str(row, "document_id"),
        container_id: sql_str(row, "container_id"),
        organization_id: sql_str(row, "organization_id"),
        document_kind: sql_str(row, "document_kind").unwrap_or_else(|| "note".to_owned()),
        icon: sql_str(row, "icon"),
        title: sql_raw_str(row, "title"),
        updated_at: sql_raw_str(row, "updated_at"),
    })
}

pub(crate) const HYDRATED_SQL: &str =
    "NOT (d.document_id IS NOT NULL AND COALESCE(d.snapshot_end_version, '') = '')";

/// Selects the documents that match, as `p` with its `documents` row `d`.
pub(crate) fn all_documents_filter(
    input: &ListAllDocumentsCoreInput<'_>,
) -> (String, Vec<SqlValue>) {
    let mut clauses = vec!["p.document_kind <> ?1".to_owned()];
    let mut bindings = vec![SqlValue::Text(
        ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
    )];
    if let Some(cid) = input.container_id {
        let idx = bindings.len() + 1;
        clauses.push(in_container_sql(idx));
        bindings.push(SqlValue::Text(cid.to_owned()));
    }
    if let Some(kind) = input.document_kind {
        let idx = bindings.len() + 1;
        clauses.push(format!("p.document_kind = ?{idx}"));
        bindings.push(SqlValue::Text(kind.to_owned()));
    }
    if let Some(org) = input.organization_id {
        let idx = bindings.len() + 1;
        clauses.push(format!(
            "(p.organization_id = ?{idx} OR EXISTS (SELECT 1 FROM \"containers\" c \
              WHERE c.id = p.container_id AND c.organization_id = ?{idx}))"
        ));
        bindings.push(SqlValue::Text(org.to_owned()));
    }
    if let Some(shards) = input.shards {
        let places = sql_placeholders_from(bindings.len() + 1, shards.len());
        clauses.push(format!("{SHARD_SQL} IN ({places})"));
        bindings.extend(shards.iter().cloned().map(SqlValue::Text));
    }
    if input.require_hydrated {
        clauses.push(HYDRATED_SQL.to_owned());
    }
    (clauses.join(" AND "), bindings)
}

/// Lists documents across containers with optional filters.
#[inline(never)]
pub(crate) fn list_all_documents_core<H: EngineHostCallbacks>(
    host: &H,
    input: &ListAllDocumentsCoreInput<'_>,
) -> Result<(Vec<DocumentProjectionRecord>, u64), (&'static str, String)> {
    let order_sql = match input.sort {
        "updated_desc" | "modified_desc" => "p.updated_at DESC, p.local_id ASC",
        "updated_asc" | "modified_asc" => "p.updated_at ASC, p.local_id ASC",
        "title_asc" | "name_asc" => "lower(p.title) ASC, p.local_id ASC",
        "title_desc" | "name_desc" => "lower(p.title) DESC, p.local_id ASC",
        "kind_asc" | "type_asc" => "p.document_kind ASC, lower(p.title) ASC, p.local_id ASC",
        other => {
            return Err((
                "invalid_params",
                format!("unsupported document sort '{other}'"),
            ));
        }
    };

    let (where_sql, mut bindings) = all_documents_filter(input);
    let mut storage = HostStoragePort::new(host);

    let count_res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT COUNT(*) AS total FROM "document_projection" p
                   LEFT JOIN "documents" d ON d.app_kind = 'documents' AND d.local_id = p.local_id
                   WHERE {where_sql}"#
            ),
            bindings: bindings.clone(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let total_count = count_res.rows.first().map_or(0, |r| sql_u64(r, "total"));

    let lim_idx = bindings.len() + 1;
    let off_idx = bindings.len() + 2;
    bindings.push(SqlValue::Integer(
        i64::try_from(input.limit).unwrap_or(i64::MAX),
    ));
    bindings.push(SqlValue::Integer(i64::try_from(input.offset).unwrap_or(0)));
    let rows_res = storage
        .exec(&SqlQuery {
            sql: format!(
                "{DOCUMENT_PROJECTION_SELECT_SQL}\n                   WHERE {where_sql} ORDER BY {order_sql}\n                   LIMIT ?{lim_idx} OFFSET ?{off_idx}"
            ),
            bindings,
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let projs: Vec<DocumentProjectionRecord> =
        rows_res.rows.iter().filter_map(decode_proj_row).collect();
    Ok((projs, total_count))
}

/// Loads one document projection row by `localId`.
#[inline(never)]
pub(crate) fn load_document_summary_core<H: EngineHostCallbacks>(
    host: &H,
    local_id: &str,
    require_hydrated: bool,
) -> Result<Option<DocumentProjectionRecord>, (&'static str, String)> {
    let mut matching = "p.local_id = ?1".to_owned();
    if require_hydrated {
        matching.push_str(" AND ");
        matching.push_str(HYDRATED_SQL);
    }
    first_projection_row(host, &matching, vec![SqlValue::Text(local_id.to_owned())])
}

/// Finds the local row of one remote document, whatever its kind. Every device
/// but the one that made a document holds it under its remote ID, so a caller
/// that knows a document by that ID cannot guess its local one.
#[inline(never)]
pub(crate) fn find_document_summary_core<H: EngineHostCallbacks>(
    host: &H,
    document_id: &str,
    container_id: Option<&str>,
    require_hydrated: bool,
) -> Result<Option<DocumentProjectionRecord>, (&'static str, String)> {
    let mut matching =
        "(p.document_id = ?1 OR (p.local_id = ?1 AND p.document_id IS NULL))".to_owned();
    let mut bindings = vec![SqlValue::Text(document_id.to_owned())];
    if let Some(container_id) = container_id {
        matching.push_str(" AND ");
        matching.push_str(&one_in_container_sql(2));
        bindings.push(SqlValue::Text(container_id.to_owned()));
    }
    if require_hydrated {
        matching.push_str(" AND ");
        matching.push_str(HYDRATED_SQL);
    }
    first_projection_row(host, &matching, bindings)
}

/// The first row that `matching` accepts, one with a remote ID before one
/// without.
fn first_projection_row<H: EngineHostCallbacks>(
    host: &H,
    matching: &str,
    bindings: Vec<SqlValue>,
) -> Result<Option<DocumentProjectionRecord>, (&'static str, String)> {
    let res = HostStoragePort::new(host)
        .exec(&SqlQuery {
            sql: format!(
                "{DOCUMENT_PROJECTION_SELECT_SQL}\n                   WHERE {matching}\n                   ORDER BY p.document_id IS NULL, p.local_id LIMIT 1"
            ),
            bindings,
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(res.rows.first().and_then(decode_proj_row))
}

pub(crate) fn extract_search_document_projections(
    items: &[SearchResultItemCore],
) -> Vec<DocumentProjectionRecord> {
    items
        .iter()
        .filter_map(|item| match item {
            SearchResultItemCore::Document(p) => Some(p.clone()),
            SearchResultItemCore::Container(_) => None,
        })
        .collect()
}
