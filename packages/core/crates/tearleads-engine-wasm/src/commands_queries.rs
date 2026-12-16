//! Enriched document summaries and cross-container listing (`listAllDocuments`,
//! `loadDocumentSummary`) for `tearleads-engine-wasm`.

#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::documents::DocumentProjectionRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

#[cfg(not(target_arch = "wasm32"))]
use crate::commands::{opt_bool, opt_limit, opt_str, req_str};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_query_scope::parse_scope_params;
pub(crate) use crate::commands_query_scope::{
    ParsedScopeParams, ScopeFilter, resolve_scope_filter_parsed, sql_placeholders, sql_raw_str,
    sql_str, sql_u64,
};
#[cfg(not(target_arch = "wasm32"))]
pub(crate) use crate::commands_query_scope::{opt_offset, parse_opt_str_list};
#[cfg(not(target_arch = "wasm32"))]
use crate::commands_search::{
    SearchDocumentsCoreInput, SearchResultItemCore, SearchSortDirCore, SearchSortKeyCore,
    search_documents_core,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

#[derive(Clone)]
struct DocAvatarMeta {
    blob_id: Option<String>,
    storage_key: String,
    mime_type: Option<String>,
    byte_length: u64,
}

struct DocExtraMeta {
    created_at: Option<String>,
    effective_access_level: Option<String>,
    access_state_hash: Option<String>,
    avatar: Option<DocAvatarMeta>,
}

pub(crate) struct ListAllDocumentsCoreInput<'a> {
    pub(crate) container_id: Option<&'a str>,
    pub(crate) document_kind: Option<&'a str>,
    pub(crate) organization_id: Option<&'a str>,
    pub(crate) require_hydrated: bool,
    pub(crate) sort: &'a str,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
}

fn load_doc_extra_meta<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_ids: &[String],
) -> Result<StringMap<DocExtraMeta>, (&'static str, String)> {
    let mut map = StringMap::new();
    if local_ids.is_empty() {
        return Ok(map);
    }
    for chunk in local_ids.chunks(200) {
        let placeholders = sql_placeholders(chunk.len());
        let bindings: Vec<SqlValue> = chunk.iter().map(|s| SqlValue::Text(s.clone())).collect();
        let docs_res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT d.local_id, d.effective_access_level, d.access_state_hash,
                         (SELECT MIN(h.created_at) FROM "document_history_updates" h
                          WHERE h.app_kind = 'documents' AND h.local_id = d.local_id) AS created_at
                       FROM "documents" d
                       WHERE d.app_kind = 'documents' AND d.local_id IN ({placeholders})"#
                ),
                bindings: bindings.clone(),
            })
            .map_err(crate::cmd_errors::repo_err)?;
        for row in &docs_res.rows {
            if let Some(lid) = sql_str(row, "local_id") {
                map.insert(
                    lid,
                    DocExtraMeta {
                        created_at: sql_str(row, "created_at"),
                        effective_access_level: sql_str(row, "effective_access_level"),
                        access_state_hash: sql_str(row, "access_state_hash"),
                        avatar: None,
                    },
                );
            }
        }
        let av_res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT av.local_id, ab.blob_id, ab.storage_key, ab.mime_type, ab.byte_length
                       FROM "document_avatar_projection" av
                       INNER JOIN "document_attachment_blob_projection" ab
                         ON ab.local_id = av.local_id AND ab.slot_id = av.slot_id
                        AND ab.detached_at IS NULL
                       WHERE av.local_id IN ({placeholders})"#
                ),
                bindings,
            })
            .map_err(crate::cmd_errors::repo_err)?;
        for row in &av_res.rows {
            if let (Some(lid), Some(storage_key)) =
                (sql_str(row, "local_id"), sql_str(row, "storage_key"))
            {
                let avatar = DocAvatarMeta {
                    blob_id: sql_str(row, "blob_id"),
                    storage_key,
                    mime_type: sql_str(row, "mime_type"),
                    byte_length: sql_u64(row, "byte_length"),
                };
                if let Some(entry) = map.get_or_insert_with(&lid, || DocExtraMeta {
                    created_at: None,
                    effective_access_level: None,
                    access_state_hash: None,
                    avatar: None,
                }) {
                    entry.avatar = Some(avatar);
                }
            }
        }
    }
    Ok(map)
}

/// Encodes enriched `EngineWasmDocumentSummary` JSON objects.
#[inline(never)]
#[cfg(not(target_arch = "wasm32"))]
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
            let extra = meta.get(&d.local_id);
            let created_at = extra
                .and_then(|e| e.created_at.as_deref())
                .unwrap_or(d.updated_at.as_str())
                .to_owned();
            tearleads_proto::engine::v1::DocumentSummary {
                local_id: d.local_id.clone(),
                document_id: d.document_id.clone(),
                container_id: d.container_id.clone(),
                organization_id: d.organization_id.clone(),
                document_kind: d.document_kind.clone(),
                title: d.title.clone(),
                icon: d.icon.clone(),
                created_at,
                updated_at: d.updated_at.clone(),
                effective_access_level: extra.and_then(|e| e.effective_access_level.clone()),
                access_state_hash: extra.and_then(|e| e.access_state_hash.clone()),
                avatar: extra.and_then(|e| e.avatar.as_ref()).map(|av| {
                    tearleads_proto::engine::v1::DocumentAvatarSummary {
                        blob_id: av.blob_id.clone(),
                        storage_key: av.storage_key.clone(),
                        mime_type: av.mime_type.clone(),
                        byte_length: av.byte_length,
                    }
                }),
            }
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

    let mut clauses = vec!["p.document_kind <> ?1".to_owned()];
    let mut bindings = vec![SqlValue::Text(
        ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
    )];
    if let Some(cid) = input.container_id {
        let idx = bindings.len() + 1;
        clauses.push(format!(
            "(p.container_id = ?{idx} OR EXISTS (SELECT 1 FROM \"document_container_projection\" l \
              WHERE (l.document_id = p.local_id OR (p.document_id IS NOT NULL AND l.document_id = p.document_id)) \
                AND l.container_id = ?{idx}))"
        ));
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
    if input.require_hydrated {
        clauses.push(
            "NOT (d.document_id IS NOT NULL AND COALESCE(d.snapshot_end_version, '') = '')"
                .to_owned(),
        );
    }
    let where_sql = clauses.join(" AND ");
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
                r#"SELECT p.local_id, p.document_id, p.container_id, p.organization_id,
                          p.document_kind, p.icon, p.title, p.updated_at
                   FROM "document_projection" p
                   LEFT JOIN "documents" d ON d.app_kind = 'documents' AND d.local_id = p.local_id
                   WHERE {where_sql} ORDER BY {order_sql}
                   LIMIT ?{lim_idx} OFFSET ?{off_idx}"#
            ),
            bindings,
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let projs: Vec<DocumentProjectionRecord> =
        rows_res.rows.iter().filter_map(decode_proj_row).collect();
    Ok((projs, total_count))
}

#[cfg(not(target_arch = "wasm32"))]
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
    let mut storage = HostStoragePort::new(host);
    let hydrated_sql = if require_hydrated {
        "AND NOT (d.document_id IS NOT NULL AND COALESCE(d.snapshot_end_version, '') = '')"
    } else {
        ""
    };
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT p.local_id, p.document_id, p.container_id, p.organization_id,
                          p.document_kind, p.icon, p.title, p.updated_at
                   FROM "document_projection" p
                   LEFT JOIN "documents" d ON d.app_kind = 'documents' AND d.local_id = p.local_id
                   WHERE p.local_id = ?1 {hydrated_sql} LIMIT 1"#
            ),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(res.rows.first().and_then(decode_proj_row))
}

#[cfg(not(target_arch = "wasm32"))]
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

#[cfg(not(target_arch = "wasm32"))]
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

/// Backward-compatible structured search (`searchDocuments`) used by JSON and slices.
#[cfg(not(target_arch = "wasm32"))]
#[inline(never)]
pub(crate) fn cmd_search_documents<H: EngineHostCallbacks>(
    host: &H,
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
    let doc_projs: Vec<DocumentProjectionRecord> = res
        .items
        .iter()
        .filter_map(|item| match item {
            SearchResultItemCore::Document(p) => Some(p.clone()),
            SearchResultItemCore::Container(_) => None,
        })
        .collect();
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
