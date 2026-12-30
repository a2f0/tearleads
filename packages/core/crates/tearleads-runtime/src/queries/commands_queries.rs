//! Enriched document summaries and cross-container listing (`listAllDocuments`,
//! `loadDocumentSummary`, `findDocumentSummary`) for `tearleads-engine-wasm`.

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::documents::DocumentProjectionRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

#[cfg(test)]
use crate::commands::{opt_bool, opt_limit, opt_str, req_str};
use crate::documents::commands_document_digests::SHARD_SQL;
use crate::documents::commands_document_summaries::{EXTRA_META_SQL, decode_extra_meta};
use crate::documents::document_placements::{in_container_sql, one_in_container_sql};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
#[cfg(test)]
use crate::queries::commands_query_scope::parse_scope_params;
pub(crate) use crate::queries::commands_query_scope::{
    ParsedScopeParams, ScopeFilter, resolve_scope_filter_parsed, sql_placeholders,
    sql_placeholders_from, sql_raw_str, sql_str, sql_u64,
};
#[cfg(test)]
pub(crate) use crate::queries::commands_query_scope::{opt_offset, parse_opt_str_list};
use crate::queries::commands_search::SearchResultItemCore;
#[cfg(test)]
use crate::queries::commands_search::{
    SearchDocumentsCoreInput, SearchSortDirCore, SearchSortKeyCore, search_documents_core,
};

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

/// Encodes enriched `EngineWasmDocumentSummary` JSON objects.
#[inline(never)]
#[cfg(test)]
pub(crate) fn encode_rich_document_summaries<S: StoragePort + ?Sized>(
    storage: &mut S,
    docs: &[DocumentProjectionRecord],
) -> Result<Vec<Value>, (&'static str, String)> {
    let ids: Vec<String> = docs.iter().map(|d| d.local_id.clone()).collect();
    let meta = load_doc_extra_meta(storage, &ids)?;
    Ok(docs
        .iter()
        .map(|d| {
            let extra = meta.get(&d.local_id);
            let created_at = extra
                .and_then(|e| e.created_at.as_deref())
                .unwrap_or(d.updated_at.as_str());
            json!({
                "localId": d.local_id, "documentId": d.document_id,
                "containerId": d.container_id, "organizationId": d.organization_id,
                "documentKind": d.document_kind, "title": d.title, "icon": d.icon,
                "createdAt": created_at, "updatedAt": d.updated_at,
                "effectiveAccessLevel": extra.and_then(|e| e.effective_access_level.as_deref()),
                "accessStateHash": extra.and_then(|e| e.access_state_hash.as_deref()),
                "avatar": extra.and_then(|e| e.avatar.as_ref()).map(|av| json!({
                    "blobId": av.blob_id, "storageKey": av.storage_key,
                    "mimeType": av.mime_type, "byteLength": av.byte_length,
                })),
            })
        })
        .collect())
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

#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_list_all_documents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let input = ListAllDocumentsCoreInput {
        container_id: opt_str(params, "containerId")?,
        document_kind: opt_str(params, "documentKind")?,
        organization_id: opt_str(params, "organizationId")?,
        require_hydrated: opt_bool(params, "requireHydrated", false)?,
        shards: None,
        sort: opt_str(params, "sort")?.unwrap_or("updated_desc"),
        offset: opt_offset(params)?,
        limit: opt_limit(params, "limit", 200, 2000)?,
    };
    let (projs, total_count) = list_all_documents_core(host, &input)?;
    let mut storage = HostStoragePort::new(host);
    let documents = encode_rich_document_summaries(&mut storage, &projs)?;
    Ok(json!({ "documents": documents, "totalCount": total_count }))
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

#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_load_document_summary<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let require_hydrated = opt_bool(params, "requireHydrated", false)?;
    let document = match load_document_summary_core(host, local_id, require_hydrated)? {
        Some(proj) => {
            let mut storage = HostStoragePort::new(host);
            Some(
                encode_rich_document_summaries(&mut storage, std::slice::from_ref(&proj))?
                    .into_iter()
                    .next()
                    .unwrap_or(Value::Null),
            )
        }
        None => None,
    };
    Ok(json!({ "document": document }))
}

#[cfg(test)]
fn parse_search_sort(params: &Value) -> (SearchSortKeyCore, SearchSortDirCore) {
    let sort_obj = params.get("sort").filter(|v| v.is_object());
    let key_raw = sort_obj
        .and_then(|s| s.get("key"))
        .and_then(Value::as_str)
        .or_else(|| params.get("sort").and_then(Value::as_str));
    let key = match key_raw {
        Some("modified") => SearchSortKeyCore::Modified,
        Some("name") => SearchSortKeyCore::Name,
        Some("type") => SearchSortKeyCore::Type,
        _ => SearchSortKeyCore::Relevance,
    };
    let dir = if sort_obj
        .and_then(|s| s.get("direction"))
        .and_then(Value::as_str)
        == Some("asc")
    {
        SearchSortDirCore::Asc
    } else {
        SearchSortDirCore::Desc
    };
    (key, dir)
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

/// Backward-compatible structured search (`searchDocuments`) used by JSON and slices.
#[cfg(test)]
#[inline(never)]
pub(crate) fn cmd_search_documents<H: EngineHostCallbacks>(
    host: &H,
    state: &mut crate::session_state::WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let limit = opt_limit(params, "limit", 50, 500)?;
    let offset = opt_offset(params)?;
    let allow_empty_query = opt_bool(params, "allowEmptyQuery", false)?;
    let document_kinds = parse_opt_str_list(params, "documentKinds")?;
    let item_kinds = parse_opt_str_list(params, "itemKinds")?;
    let include_docs = item_kinds
        .as_ref()
        .is_none_or(|ks| ks.iter().any(|k| k == "document"));
    let include_containers = match &item_kinds {
        Some(ks) => ks.iter().any(|k| k == "container"),
        None => document_kinds.is_none() && (params.get("scope").is_some() || allow_empty_query),
    };
    let (sort_key, sort_dir) = parse_search_sort(params);
    let scope = parse_scope_params(params)?;
    if include_docs && !query.trim().is_empty() {
        let _ = crate::documents::commands_sessions_history::flush_deferred_search_indexes_core(
            host,
            &mut state.editing_sessions,
        );
    }
    let res = search_documents_core(
        host,
        &SearchDocumentsCoreInput {
            query,
            limit,
            offset,
            allow_empty_query,
            document_kinds: document_kinds.as_deref(),
            include_docs,
            include_containers,
            sort_key,
            sort_dir,
            scope,
        },
    )?;
    let doc_projs = extract_search_document_projections(&res.items);
    let mut storage = HostStoragePort::new(host);
    let mut rich_docs = encode_rich_document_summaries(&mut storage, &doc_projs)?.into_iter();
    let (mut local_ids, mut page) = (Vec::new(), Vec::with_capacity(res.items.len()));
    for item in res.items {
        match item {
            SearchResultItemCore::Document(p) => {
                local_ids.push(p.local_id);
                if let Some(mut obj) = rich_docs.next() {
                    if let Some(m) = obj.as_object_mut() {
                        m.insert("itemKind".to_owned(), Value::String("document".to_owned()));
                    }
                    page.push(obj);
                }
            }
            SearchResultItemCore::Container(c) => page.push(json!({
                "itemKind": "container", "id": c.id, "parentId": c.parent_id,
                "organizationId": c.organization_id, "title": c.title,
                "icon": c.icon, "updatedAt": c.updated_at,
            })),
        }
    }
    Ok(json!({
        "localIds": local_ids, "items": page,
        "totalCount": res.total_count, "unhydratedDocumentCount": res.unhydrated_count,
    }))
}
