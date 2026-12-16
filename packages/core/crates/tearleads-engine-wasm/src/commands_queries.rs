//! Enriched document summaries and cross-container listing (`listAllDocuments`,
//! `loadDocumentSummary`) for `tearleads-engine-wasm`.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::documents::DocumentProjectionRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

use crate::commands::{opt_bool, opt_limit, opt_str, req_str};
pub(crate) use crate::commands_query_scope::{
    ScopeFilter, opt_offset, parse_opt_str_list, resolve_scope_filter, sql_placeholders,
    sql_raw_str, sql_str, sql_u64,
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
                    r#"SELECT
                         d.local_id,
                         d.effective_access_level,
                         d.access_state_hash,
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
                    r#"SELECT
                         av.local_id, ab.blob_id, ab.storage_key, ab.mime_type, ab.byte_length
                       FROM "document_avatar_projection" av
                       INNER JOIN "document_attachment_blob_projection" ab
                         ON ab.local_id = av.local_id
                        AND ab.slot_id = av.slot_id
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

/// Encodes enriched `EngineWasmDocumentSummary` JSON objects for a slice of
/// `DocumentProjectionRecord` rows.
#[inline(never)]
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
                "localId": d.local_id,
                "documentId": d.document_id,
                "containerId": d.container_id,
                "organizationId": d.organization_id,
                "documentKind": d.document_kind,
                "title": d.title,
                "icon": d.icon,
                "createdAt": created_at,
                "updatedAt": d.updated_at,
                "effectiveAccessLevel": extra.and_then(|e| e.effective_access_level.as_deref()),
                "accessStateHash": extra.and_then(|e| e.access_state_hash.as_deref()),
                "avatar": extra.and_then(|e| e.avatar.as_ref()).map(|av| json!({
                    "blobId": av.blob_id,
                    "storageKey": av.storage_key,
                    "mimeType": av.mime_type,
                    "byteLength": av.byte_length,
                })),
            })
        })
        .collect())
}

/// Encodes enriched Protobuf `DocumentSummary` items for a slice of
/// `DocumentProjectionRecord` rows.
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
pub(crate) fn cmd_list_all_documents<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let container_id = opt_str(params, "containerId")?;
    let document_kind = opt_str(params, "documentKind")?;
    let organization_id = opt_str(params, "organizationId")?;
    let require_hydrated = opt_bool(params, "requireHydrated", false)?;
    let offset = opt_offset(params)?;
    let limit = opt_limit(params, "limit", 200, 2000)?;
    let sort_raw = opt_str(params, "sort")?.unwrap_or("updated_desc");
    let order_sql = match sort_raw {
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
    if let Some(cid) = container_id {
        let idx = bindings.len() + 1;
        clauses.push(format!(
            "(p.container_id = ?{idx} OR EXISTS (SELECT 1 FROM \"document_container_projection\" l \
              WHERE (l.document_id = p.local_id OR (p.document_id IS NOT NULL AND l.document_id = p.document_id)) \
                AND l.container_id = ?{idx}))"
        ));
        bindings.push(SqlValue::Text(cid.to_owned()));
    }
    if let Some(kind) = document_kind {
        let idx = bindings.len() + 1;
        clauses.push(format!("p.document_kind = ?{idx}"));
        bindings.push(SqlValue::Text(kind.to_owned()));
    }
    if let Some(org) = organization_id {
        let idx = bindings.len() + 1;
        clauses.push(format!(
            "(p.organization_id = ?{idx} OR EXISTS (SELECT 1 FROM \"containers\" c \
              WHERE c.id = p.container_id AND c.organization_id = ?{idx}))"
        ));
        bindings.push(SqlValue::Text(org.to_owned()));
    }
    if require_hydrated {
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
                r#"SELECT COUNT(*) AS total
                   FROM "document_projection" p
                   LEFT JOIN "documents" d
                     ON d.app_kind = 'documents' AND d.local_id = p.local_id
                   WHERE {where_sql}"#
            ),
            bindings: bindings.clone(),
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let total_count = count_res.rows.first().map_or(0, |r| sql_u64(r, "total"));

    let lim_idx = bindings.len() + 1;
    let off_idx = bindings.len() + 2;
    bindings.push(SqlValue::Integer(i64::try_from(limit).unwrap_or(i64::MAX)));
    bindings.push(SqlValue::Integer(i64::try_from(offset).unwrap_or(0)));
    let rows_res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT p.local_id, p.document_id, p.container_id, p.organization_id,
                          p.document_kind, p.icon, p.title, p.updated_at
                   FROM "document_projection" p
                   LEFT JOIN "documents" d
                     ON d.app_kind = 'documents' AND d.local_id = p.local_id
                   WHERE {where_sql}
                   ORDER BY {order_sql}
                   LIMIT ?{lim_idx} OFFSET ?{off_idx}"#
            ),
            bindings,
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let projs: Vec<DocumentProjectionRecord> =
        rows_res.rows.iter().filter_map(decode_proj_row).collect();
    let documents = encode_rich_document_summaries(&mut storage, &projs)?;
    Ok(json!({
        "documents": documents,
        "totalCount": total_count,
    }))
}

/// Loads one enriched document summary by `localId`.
#[inline(never)]
pub(crate) fn cmd_load_document_summary<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let require_hydrated = opt_bool(params, "requireHydrated", false)?;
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
                   LEFT JOIN "documents" d
                     ON d.app_kind = 'documents' AND d.local_id = p.local_id
                   WHERE p.local_id = ?1 {hydrated_sql}
                   LIMIT 1"#
            ),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let document = match res.rows.first().and_then(decode_proj_row) {
        Some(proj) => Some(
            encode_rich_document_summaries(&mut storage, std::slice::from_ref(&proj))?
                .into_iter()
                .next()
                .unwrap_or(Value::Null),
        ),
        None => None,
    };
    Ok(json!({ "document": document }))
}

fn escape_sql_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Queries contact & document identity candidates by `userId`, `alias`,
/// `documentId`, or `localIds`.
#[inline(never)]
pub(crate) fn cmd_list_contact_identity_candidates<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let user_id = opt_str(params, "userId")?;
    let alias = opt_str(params, "alias")?;
    let document_id = opt_str(params, "documentId")?;
    let local_ids = parse_opt_str_list(params, "localIds")?;
    let limit = opt_limit(params, "limit", 100, 500)?;
    let lim_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut storage = HostStoragePort::new(host);

    if document_id.is_some() || local_ids.is_some() {
        let mut or_parts = Vec::new();
        let mut bindings = Vec::new();
        if let Some(ref lids) = local_ids
            && !lids.is_empty()
        {
            let ph =
                crate::commands_query_scope::sql_placeholders_from(bindings.len() + 1, lids.len());
            or_parts.push(format!("d.local_id IN ({ph})"));
            for lid in lids {
                bindings.push(SqlValue::Text(lid.clone()));
            }
        }
        if let Some(did) = document_id {
            let idx = bindings.len() + 1;
            or_parts.push(format!(
                "(d.document_id = ?{idx} OR (d.document_id IS NULL AND d.recovery_document_id = ?{idx}))"
            ));
            bindings.push(SqlValue::Text(did.to_owned()));
        }
        if or_parts.is_empty() {
            return Ok(json!({ "candidates": [] }));
        }
        let lim_idx = bindings.len() + 1;
        bindings.push(SqlValue::Integer(lim_i64));
        let res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT d.local_id, d.document_id, d.recovery_document_id,
                              p.container_id, p.updated_at,
                              c.user_id, c.first_name, c.last_name, c.nickname,
                              c.encapsulation_public_key, c.is_self
                       FROM "documents" d
                       LEFT JOIN "document_projection" p ON p.local_id = d.local_id
                       LEFT JOIN "contact_projection" c ON c.local_id = d.local_id
                       WHERE d.app_kind = 'documents' AND ({})
                       ORDER BY p.updated_at DESC, d.local_id DESC
                       LIMIT ?{lim_idx}"#,
                    or_parts.join(" OR ")
                ),
                bindings,
            })
            .map_err(crate::cmd_errors::repo_err)?;
        let candidates = res
            .rows
            .iter()
            .map(encode_identity_candidate_row)
            .collect::<Vec<_>>();
        return Ok(json!({ "candidates": candidates }));
    }

    let mut clauses = Vec::new();
    let mut bindings = Vec::new();
    if let Some(uid) = user_id {
        let idx = bindings.len() + 1;
        clauses.push(format!("c.user_id = ?{idx}"));
        bindings.push(SqlValue::Text(uid.to_owned()));
    }
    if let Some(al) = alias {
        let idx = bindings.len() + 1;
        let pat = format!("%{}%", escape_sql_like(&al.trim().to_lowercase()));
        clauses.push(format!(
            "(lower(c.nickname) LIKE ?{idx} ESCAPE '\\' OR lower(c.first_name) LIKE ?{idx} ESCAPE '\\' OR lower(c.last_name) LIKE ?{idx} ESCAPE '\\')"
        ));
        bindings.push(SqlValue::Text(pat));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let lim_idx = bindings.len() + 1;
    bindings.push(SqlValue::Integer(lim_i64));
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT c.local_id, c.document_id, d.recovery_document_id,
                          c.container_id, c.updated_at, c.user_id, c.first_name,
                          c.last_name, c.nickname, c.encapsulation_public_key, c.is_self
                   FROM "contact_projection" c
                   LEFT JOIN "documents" d
                     ON d.app_kind = 'documents' AND d.local_id = c.local_id
                   {where_sql}
                   ORDER BY c.is_self DESC, c.updated_at DESC, c.local_id ASC
                   LIMIT ?{lim_idx}"#
            ),
            bindings,
        })
        .map_err(crate::cmd_errors::repo_err)?;
    let candidates: Vec<Value> = res.rows.iter().map(encode_identity_candidate_row).collect();
    Ok(json!({ "candidates": candidates }))
}

fn encode_identity_candidate_row(row: &SqlRow) -> Value {
    json!({
        "localId": sql_raw_str(row, "local_id"),
        "documentId": sql_str(row, "document_id"),
        "containerId": sql_str(row, "container_id"),
        "recoveryDocumentId": sql_str(row, "recovery_document_id"),
        "userId": sql_str(row, "user_id"),
        "firstName": sql_str(row, "first_name"),
        "lastName": sql_str(row, "last_name"),
        "nickname": sql_str(row, "nickname"),
        "encapsulationPublicKey": sql_str(row, "encapsulation_public_key"),
        "isSelf": sql_u64(row, "is_self") != 0,
        "updatedAt": sql_str(row, "updated_at"),
    })
}
